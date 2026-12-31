// The last check before `jobhunt` goes to npm. It reads the packed file itself, the same bytes
// the Publish workflow publishes, and refuses anything that is not exactly what the package should hold.
// Usage: node scripts/check-publish.mjs FILE.tgz [--registry]
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const ALLOWED = ['LICENSE', 'README.md', 'dist/jobhunt.js', 'package.json'];
const REPOSITORY = 'git+https://github.com/chrisstroud/jobhunt-cli.git'; // npm matches it with the publishing repository.
const REGISTRY = 'https://registry.npmjs.org/jobhunt';
const FORBIDDEN = {
  'a source map': /[#@]\s*sourceMappingURL=|"sourcesContent"\s*:/u,
  'a private path': /\/(?:home|Users)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\+Users\\+|\/root\/\./u,
  'a private key': /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*(?:\\n)?[A-Za-z0-9+/=]{16}/u,
  'a token': /\b(?:npm_[A-Za-z0-9]{36}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40}|(?:sk|rk)_live_[A-Za-z0-9]{16}|whsec_[A-Za-z0-9+/]{24}|jsk_live_[a-f0-9]{32}|sk-(?:ant|or|proj)-[A-Za-z0-9_-]{20}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[abprs]-[A-Za-z0-9-]{20})/u,
  'a signed token': /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u,
  'a database address with a password': /\b(?:postgres(?:ql)?|mysql|redis|mongodb)(?:\+\w+)?:\/\/[^\s"'`:@/]+:[^\s"'`@/]+@/u,
};
const refuse = message => { throw new Error(message); };

function unpack(bytes) {
  const tar = gunzipSync(bytes);
  const files = new Map();
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const text = (from, length) => tar.toString('utf8', at + from, at + from + length).replace(/\0.*$/su, '');
    const name = [text(345, 155), text(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(text(124, 12), 8);
    // npm packs plain files only: a link, folder or extended header is not something to guess about.
    if (!['0', ''].includes(text(156, 1)) || !Number.isSafeInteger(size)) refuse(`Unexpected entry in the package: ${name}`);
    if (!name.startsWith('package/') || files.has(name.slice(8))) refuse(`Unexpected path in the package: ${name}`);
    files.set(name.slice(8), tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function check(files) {
  const names = [...files.keys()].sort();
  if (JSON.stringify(names) !== JSON.stringify(ALLOWED)) refuse(`The package holds ${names.join(', ')}; allowed is exactly ${ALLOWED.join(', ')}.`);
  for (const [name, bytes] of files) {
    // Name the kind and the file, never the match: this output goes to a log.
    for (const [kind, pattern] of Object.entries(FORBIDDEN)) if (pattern.test(bytes.toString('utf8'))) refuse(`${name} contains ${kind}.`);
  }
  const manifest = JSON.parse(files.get('package.json').toString('utf8'));
  if (manifest.name !== 'jobhunt') refuse('The package is not jobhunt.');
  if (!/^\d+\.\d+\.\d+$/u.test(manifest.version)) refuse('The version is not X.Y.Z.');
  if (manifest.private || manifest.scripts) refuse('The package is private or runs scripts on install.');
  if (manifest.repository?.url !== REPOSITORY) refuse(`repository.url must be ${REPOSITORY}, or npm refuses the publish.`);
  return manifest.version;
}

async function checkRegistry(version) {
  const response = await fetch(REGISTRY, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) refuse(`npm answered ${response.status}. Without its list of versions nothing is published.`);
  const { time, 'dist-tags': tags } = await response.json();
  // `time` also lists versions that were unpublished; npm never accepts one of those again.
  if (Object.hasOwn(time, version)) refuse(`npm already has jobhunt ${version}. Raise the version in packages/cli/package.json.`);
  const [next, latest] = [version, tags.latest].map(value => value.split('.').map(Number));
  const first = next.findIndex((part, index) => part !== latest[index]);
  if (next[first] < latest[first]) refuse(`jobhunt ${version} is older than ${tags.latest}, the latest on npm.`);
}

try {
  const [file, flag] = process.argv.slice(2);
  if (!file || (flag && flag !== '--registry')) refuse('Usage: check-publish.mjs FILE.tgz [--registry]');
  const bytes = await readFile(file);
  const files = unpack(bytes);
  const version = check(files);
  if (flag) await checkRegistry(version);
  process.stdout.write(`${JSON.stringify({ version, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, files: [...files.keys()].sort() })}\n`);
} catch (error) {
  process.stderr.write(`Refused: ${error.message}\n`);
  process.exitCode = 1;
}
