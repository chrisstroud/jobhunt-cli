import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { runCLI } from '../cli/src/cli.ts';
import type { IO } from '../cli/src/cli.ts';
import { OPERATIONS } from '../cli/src/operations.generated.ts';

const token = 'jsk_test_synthetic_automation_only';
type Seen = { url: URL; method: string; body?: string };
function io(reply: (seen: Seen) => Response, input = '') {
  const seen: Seen[] = []; let stdout = '', stderr = '';
  const value: IO = { env: { JOBHUNT_TOKEN: token }, stdin: Readable.from([input]),
    fetchImpl: async (url, init) => {
      const call = { url: new URL(String(url)), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined };
      seen.push(call); return reply(call);
    },
    stdout: new Writable({ write(chunk, _encoding, next) { stdout += chunk; next(); } }),
    stderr: new Writable({ write(chunk, _encoding, next) { stderr += chunk; next(); } }) };
  return { value, seen, result: () => ({ stdout, stderr }) };
}
const never = () => { throw Error('must not request'); };

test('call reads with GET and prints the result exactly', async () => {
  const result = { ok: true, data: { items: [{ id: 'task-1', title: 'Follow up', revision: 2 }], has_more: false } };
  const run = io(() => Response.json(result));
  assert.equal(await runCLI(['call', 'list_tasks_v2', '--args', '{"page":1,"is_active":true}', '--json'], run.value, 'test'), 0);
  assert.equal(run.seen.length, 1);
  assert.equal(run.seen[0].method, 'GET');
  assert.equal(run.seen[0].url.pathname, '/api/v1/journey/list_tasks_v2');
  assert.deepEqual(JSON.parse(run.seen[0].url.searchParams.get('arguments')!), { page: 1, is_active: true });
  assert.deepEqual(JSON.parse(run.result().stdout), result);
  assert.equal(run.result().stderr, '');
});

test('call without arguments sends no query', async () => {
  const run = io(() => Response.json({ ok: true, data: {} }));
  assert.equal(await runCLI(['call', 'get_pipeline_configuration_v2', '--json'], run.value, 'test'), 0);
  assert.equal(run.seen[0].url.search, '');
});

test('call writes with POST from a file or stdin', async () => {
  const args = { title: 'Send a thank-you note', request_id: '7d0b6c7e-2f43-4b8e-9a51-0e8f3c1d2a44' };
  const directory = await mkdtemp(join(tmpdir(), 'jobhunt-call-'));
  try {
    const file = join(directory, 'task.json'); await writeFile(file, JSON.stringify(args));
    for (const [flag, input] of [['@' + file, ''], ['-', JSON.stringify(args)]]) {
      const run = io(() => Response.json({ ok: true, data: { id: 'task-1' } }), input);
      assert.equal(await runCLI(['call', 'create_task_v2', '--args', flag, '--json'], run.value, 'test'), 0);
      assert.equal(run.seen[0].method, 'POST');
      assert.equal(run.seen[0].url.pathname, '/api/v1/journey/create_task_v2');
      assert.deepEqual(JSON.parse(run.seen[0].body!), args);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the service refusal keeps the existing exit codes', async () => {
  for (const [status, code, exit] of [[403, 'insufficient_scope', 4], [429, 'rate_limited', 6], [422, 'invalid_input', 2], [409, 'revision_conflict', 5], [401, 'authentication_required', 3]] as const) {
    const run = io(() => Response.json({ errors: [{ code, detail: token }] }, { status }));
    assert.equal(await runCLI(['call', 'list_tasks_v2', '--json'], run.value, 'test'), exit);
    assert.equal(run.result().stdout, '');
    assert.equal(JSON.parse(run.result().stderr).error.code, code);
    assert.ok(!run.result().stderr.includes(token));
  }
});

test('credential operations are refused before anything is sent for an OAuth sign-in, and allowed with an API key', async () => {
  const message = 'A JobHunt sign-in cannot create or hand over API keys, extension connections or webhooks. Create them on the website, or call this operation with an API key in JOBHUNT_TOKEN.';
  for (const name of ['issue_api_key_record', 'review_webhook_creation', 'get_extension_delivery']) {
    const run = io(never);
    run.value.env = { JOBHUNT_TOKEN: 'jho_at_synthetic_oauth_access_token' };
    assert.equal(await runCLI(['call', name, '--json'], run.value, 'test'), 4);
    assert.equal(run.seen.length, 0);
    const error = JSON.parse(run.result().stderr).error;
    assert.deepEqual([error.code, error.message], ['token_not_valid_here', message]);
  }
  // A saved sign-in is OAuth: refused before the credential store is opened.
  const signedOut = io(never);
  signedOut.value.env = {};
  signedOut.value.storeFactory = () => { throw Error('must not open the credential store'); };
  assert.equal(await runCLI(['call', 'issue_api_key_record', '--json'], signedOut.value, 'test'), 4);
  // An API key may call them; the service decides.
  const key = io(() => Response.json({ ok: true, data: { review: 'synthetic' } }));
  assert.equal(await runCLI(['call', 'review_webhook_creation', '--args', '{}', '--json'], key.value, 'test'), 0);
  assert.equal(key.seen.length, 1);
});

test('arguments are read and checked before the credential store is opened', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jobhunt-call-'));
  try {
    const bad = join(directory, 'bad.json'); await writeFile(bad, '{"title": ');
    for (const args of [['--args', '@' + join(directory, 'missing.json')], ['--args', '@' + bad], ['--args', '{nope'], ['--args', '-']]) {
      const run = io(never, args[1] === '-' ? 'not json' : '');
      run.value.env = {};
      run.value.storeFactory = () => { throw Error('must not open the credential store'); };
      assert.equal(await runCLI(['call', 'create_task_v2', ...args, '--json'], run.value, 'test'), 2, args.join(' '));
      assert.equal(run.seen.length, 0);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a read refuses more than 8 KB of arguments in the URL', async () => {
  const run = io(never);
  run.value.storeFactory = () => { throw Error('must not open the credential store'); };
  run.value.env = {};
  const args = JSON.stringify({ search: 'x'.repeat(9000) });
  assert.equal(await runCLI(['call', 'search_workspace_v2', '--args', args, '--json'], run.value, 'test'), 2);
  const error = JSON.parse(run.result().stderr).error;
  assert.equal(error.code, 'arguments_too_large');
  assert.match(error.message, /at most 8192 bytes/u);
  const small = io(() => Response.json({ ok: true, data: {} }));
  assert.equal(await runCLI(['call', 'search_workspace_v2', '--args', JSON.stringify({ query: 'x'.repeat(7000) }), '--json'], small.value, 'test'), 0);
  // A write sends its arguments in the body, so the URL cap does not apply.
  const write = io(() => Response.json({ ok: true, data: {} }));
  assert.equal(await runCLI(['call', 'create_task_v2', '--args', JSON.stringify({ title: 'x'.repeat(9000) }), '--json'], write.value, 'test'), 0);
});

test('unknown operations, bad names and bad arguments fail before any request', async () => {
  const secret = '{"note":"private words"';
  for (const args of [['call', 'not_an_operation'], ['call', 'List-Tasks'], ['call'], ['call', 'list_tasks_v2', 'extra'],
    ['call', 'list_tasks_v2', '--args', secret], ['call', 'list_tasks_v2', '--args', '[1,2]'], ['call', 'list_tasks_v2', '--args', '@/no/such/file.json']]) {
    const run = io(never);
    assert.equal(await runCLI([...args, '--json'], run.value, 'test'), 2, args.join(' '));
    assert.equal(run.seen.length, 0);
    assert.ok(!run.result().stderr.includes('private words'));
  }
  const run = io(never, token + '\n');
  assert.equal(await runCLI(['call', 'list_tasks_v2', '--args', '-', '--token-stdin', '--json'], run.value, 'test'), 2);
});

test('operations list is offline and names stability, scopes and method', async () => {
  const run = io(never);
  run.value.env = {};
  assert.equal(await runCLI(['operations', 'list', '--json'], run.value, 'test'), 0);
  const listed = JSON.parse(run.result().stdout);
  assert.equal(listed.length, OPERATIONS.length);
  assert.deepEqual(listed.find((row: { name: string }) => row.name === 'list_tasks_v2'),
    { name: 'list_tasks_v2', stability: 'stable', scopes: ['read:tasks', 'read:applications'], read_only: true, method: 'GET' });
  const stable = io(never);
  assert.equal(await runCLI(['operations', 'list', '--stability', 'stable', '--json'], stable.value, 'test'), 0);
  const rows = JSON.parse(stable.result().stdout);
  assert.ok(rows.length > 0 && rows.every((row: { stability: string }) => row.stability === 'stable'));
  assert.equal(await runCLI(['operations', 'list', '--stability', 'legacy', '--json'], io(never).value, 'test'), 2);
});

test('the generated operation list is well formed', () => {
  const names = OPERATIONS.map(operation => operation.name);
  assert.equal(new Set(names).size, names.length);
  for (const operation of OPERATIONS) {
    assert.match(operation.name, /^[a-z][a-z0-9_]{0,95}$/u);
    assert.ok(['GET', 'POST'].includes(operation.method));
    assert.ok(['stable', 'preview'].includes(operation.stability));
    assert.ok(!(operation.credential && operation.stability === 'stable'));
  }
});
