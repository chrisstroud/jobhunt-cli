import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../scripts/check-publish.mjs', import.meta.url));
const manifest = { name: 'jobhunt', version: '9.8.7', repository: { type: 'git', url: 'git+https://github.com/chrisstroud/jobhunt-cli.git' } };
const good = { LICENSE: 'MIT', 'README.md': '# jobhunt', 'dist/jobhunt.js': 'console.log("ok");', 'package.json': JSON.stringify(manifest) };

function entry(name: string, body: string, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(`package/${name}`, 0);
  header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  const padded = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  padded.write(body);
  return Buffer.concat([header, padded]);
}

async function check(files: Record<string, string>, type?: string) {
  const folder = await mkdtemp(path.join(tmpdir(), 'check-publish-'));
  try {
    const file = path.join(folder, 'jobhunt.tgz');
    await writeFile(file, gzipSync(Buffer.concat([...Object.entries(files).map(([name, body]) => entry(name, body, type)), Buffer.alloc(1024)])));
    return spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
  } finally { await rm(folder, { recursive: true, force: true }); }
}

test('the exact four files pass and report the version and checksum', async () => {
  const result = await check(good);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.version, '9.8.7');
  assert.match(report.integrity, /^sha512-/u);
  assert.deepEqual(report.files, Object.keys(good).sort());
});

test('an extra file, a missing file or a link is refused', async () => {
  assert.match((await check({ ...good, 'dist/jobhunt.js.map': '{}' })).stderr, /allowed is exactly/u);
  const { LICENSE: _, ...missing } = good;
  assert.match((await check(missing)).stderr, /allowed is exactly/u);
  assert.match((await check(good, '2')).stderr, /Unexpected entry/u);
});

test('secrets, private paths and source maps are refused without printing them', async () => {
  const token = `npm_${'a1'.repeat(18)}`;
  for (const [text, kind] of [
    [token, 'a token'], [`jsk_live_${'0a'.repeat(16)}`, 'a token'],
    ['/home/someone/project/file.ts', 'a private path'], ['C:\\Users\\someone\\x', 'a private path'],
    ['//# sourceMappingURL=jobhunt.js.map', 'a source map'],
    [`postgresql://user:${'pw'}@db.example/jobs`, 'a database address with a password'],
    [`-----BEGIN ${'PRIVATE'} KEY-----\n${'A'.repeat(64)}`, 'a private key'],
  ] as const) {
    const result = await check({ ...good, 'dist/jobhunt.js': `const x = 1; // ${text}` });
    assert.equal(result.status, 1, kind);
    assert.equal(result.stderr, `Refused: dist/jobhunt.js contains ${kind}.\n`);
    assert.equal(result.stdout, '');
  }
});

test('another name, a prerelease, install scripts or another repository is refused', async () => {
  for (const change of [{ name: 'other' }, { version: '1.0.0-rc.1' }, { scripts: { postinstall: 'x' } },
    { repository: { url: 'git+https://github.com/someone/fork.git' } }]) {
    const result = await check({ ...good, 'package.json': JSON.stringify({ ...manifest, ...change }) });
    assert.equal(result.status, 1, JSON.stringify(change));
  }
});
