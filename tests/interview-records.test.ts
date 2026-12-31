import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobHuntClient } from '../client/src/index.ts';
import { runCLI } from '../cli/src/cli.ts';
import { fieldsInput } from '../client/src/interview-record-contracts.ts';

const id = '11111111-1111-4111-8111-111111111111';
const app = '22222222-2222-4222-8222-222222222222';
const value = { id, application_id: app, search_id: null, revision: 1, fingerprint: 'a'.repeat(64),
  interview: { id, application_id: app, title: 'Synthetic interview', interviewer_ids: [], notes: 'Complete notes', tags: ['Synthetic'], scheduled_end_at: null } };
const operation = { id, status: 'succeeded', kind: 'create_interview_record', resource: { id, kind: 'interview', label: 'Synthetic interview', revision: 1 },
  retry_after_seconds: 0, retry_expires_at: '2026-10-23T00:00:00Z' };
const ready = (data: unknown) => ({ outcome: 'ready', data, next_action: { kind: 'none', label: '' } });
const client = (fetchImpl: typeof fetch) => new JobHuntClient({ credential: { origin: 'https://jobhunt.app', token: 'synthetic_interview_credential' }, fetchImpl });

test('complete interview writes preserve omission, explicit clears, dates and reviewed identity without retries', async () => {
  const args = { request_id: id, interview_id: id, application_id: app, expected_revision: 1, expected_fingerprint: value.fingerprint,
    fields: { scheduled_end_at: null, tags: [], completed_at: '2026-10-21T17:30:00-07:00', interviewer_ids: [] } };
  let calls = 0;
  const api = client(async (url, init) => {
    calls++; assert.ok(String(url).endsWith('/update_interview_record')); assert.deepEqual(JSON.parse(String(init?.body)), args);
    return Response.json({ ...ready(value), operation });
  });
  assert.deepEqual((await api.updateInterviewRecord(args)).data, value);
  await assert.rejects(client(async () => { calls++; throw new Error('private diagnostics'); }).updateInterviewRecord(args), /network_error|request_failed/);
  assert.equal(calls, 2);
  await assert.rejects(api.updateInterviewRecord({ ...args, fields: {} }), /invalid_input/);
  await assert.rejects(api.updateInterviewRecord({ ...args, fields: { user_id: app } } as never), /invalid_input/);
  await assert.rejects(api.updateInterviewRecord({ ...args, fields: { title: null } } as never), /invalid_input/);
});

test('complete interview responses cannot switch application or disclose unsanctioned contact/user projections', async () => {
  const args = { interview_id: id, expected_application_id: app };
  assert.deepEqual((await client(async () => Response.json(ready(value))).getInterviewRecord(args)).data, value);
  for (const interview of [{ ...value.interview, user_id: app }, { ...value.interview, interviewers: [{ id: app, name: 'Unreviewed source' }] }]) {
    await assert.rejects(client(async () => Response.json(ready({ ...value, interview }))).getInterviewRecord(args), /invalid_response/);
  }
  await assert.rejects(client(async () => Response.json(ready({ ...value, application_id: id, interview: { ...value.interview, application_id: id } }))).getInterviewRecord(args), /invalid_response/);
  await assert.rejects(client(async () => Response.json({ ...ready(value), operation: { ...operation, resource: { ...operation.resource, id: app } } })).createInterviewRecord({ request_id: id, application_id: app, fields: { title: 'Synthetic' } }), /invalid_response/);
});

test('interview CLI deletion requires exact confirmation before HTTP and reports calendar cleanup separately', async () => {
  const args = { request_id: id, interview_id: id, application_id: app, expected_revision: 1, expected_fingerprint: value.fingerprint };
  let calls = 0; let stdout = ''; let stderr = '';
  const run = async (confirm?: string) => runCLI(['interviews', 'delete', '--file', '-', '--json', '--non-interactive', ...(confirm ? ['--confirm', confirm] : [])], {
    env: { JOBHUNT_TOKEN: 'synthetic_interview_credential' }, stdin: Readable.from([JSON.stringify(args)]),
    fetchImpl: async () => { calls++; return Response.json(ready({ id, application_id: app, deleted: true, calendar_cleanup: 'pending' })); },
    stdout: new Writable({ write(chunk, _, done) { stdout += chunk.toString(); done(); } }),
    stderr: new Writable({ write(chunk, _, done) { stderr += chunk.toString(); done(); } }),
  }, 'test');
  assert.equal(await run(), 2); assert.equal(JSON.parse(stderr).error.code, 'confirmation_required'); assert.equal(calls, 0);
  stderr = ''; assert.equal(await run(id), 0); assert.equal(calls, 1); assert.equal(JSON.parse(stdout).data.calendar_cleanup, 'pending');
});

const transcriptArgs = (file: string, stdin?: string, extra: string[] = []) => ['interviews', 'transcript', 'save', id, '--file', file, '--json', '--non-interactive', ...extra];
async function saveTranscript(args: string[], stdin: string, fetchImpl: typeof fetch) {
  let stdout = ''; let stderr = '';
  const code = await runCLI(args, { env: { JOBHUNT_TOKEN: 'synthetic_interview_credential' }, stdin: Readable.from([stdin]), fetchImpl,
    stdout: new Writable({ write(chunk, _, done) { stdout += chunk.toString(); done(); } }),
    stderr: new Writable({ write(chunk, _, done) { stderr += chunk.toString(); done(); } }) }, 'test');
  return { code, stdout, stderr };
}
const secret = 'SYNTHETIC-TRANSCRIPT-SECRET';

test('interviews transcript save reads the record, then sends one reviewed update with only the transcript', async () => {
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const saved = { ...value, revision: 2, interview: { ...value.interview } };
  const result = await saveTranscript(transcriptArgs('-', undefined, ['--request-id', app]), JSON.stringify({ text: secret, source: 'example-recorder', recorded_at: '2026-12-23T10:00:00Z' }),
    async (url, init) => {
      requests.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return String(url).includes('/get_interview_record') ? Response.json(ready(value)) : Response.json({ ...ready(saved), operation });
    });
  assert.equal(result.code, 0); assert.equal(result.stderr, '');
  assert.equal(requests.length, 2); assert.ok(requests[0].url.includes('/get_interview_record')); assert.ok(requests[1].url.endsWith('/update_interview_record'));
  assert.deepEqual(requests[1].body, { request_id: app, interview_id: id, application_id: app, expected_revision: 1, expected_fingerprint: value.fingerprint,
    fields: { transcript: { text: secret, source: 'example-recorder', recorded_at: '2026-12-23T10:00:00Z' } } });
  const out = JSON.parse(result.stdout); assert.equal(out.data.revision, 2); assert.equal(out.data.id, id); assert.equal(out.operation.id, id);
});

test('interviews transcript save accepts text_parts and a file, and rejects a bad id before any request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jh-transcript-')); const file = join(dir, 't.json');
  try {
    await writeFile(file, JSON.stringify({ text_parts: [secret, secret] }));
    let calls = 0;
    const ok = await saveTranscript(transcriptArgs(file), '', async url => { calls++; return String(url).includes('/get_') ? Response.json(ready(value)) : Response.json({ ...ready(value), operation }); });
    assert.equal(ok.code, 0); assert.equal(calls, 2);
    calls = 0;
    const bad = await saveTranscript(['interviews', 'transcript', 'save', 'not-an-id', '--file', file, '--json', '--non-interactive'], '', async () => { calls++; return Response.json(ready(value)); });
    assert.equal(bad.code, 2); assert.equal(JSON.parse(bad.stderr).error.code, 'invalid_input'); assert.equal(calls, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('interviews transcript save fails clearly, without echoing the text, for missing, oversized and malformed input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jh-transcript-')); let calls = 0;
  const never = async () => { calls++; return Response.json(ready(value)); };
  try {
    const big = join(dir, 'big.json'); await writeFile(big, JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }));
    const cases: Array<[string, string]> = [[join(dir, 'missing.json'), ''], [big, ''], ['-', '{not json ' + secret], ['-', JSON.stringify({ text: secret, text_parts: [secret] })],
      ['-', JSON.stringify({ text: '' })], ['-', JSON.stringify({ text: 'x'.repeat(100001) })], ['-', JSON.stringify({ text_parts: [secret, secret, secret] })],
      ['-', JSON.stringify({ text: secret, extra: 1 })], ['-', JSON.stringify({ source: 'only' })], ['-', JSON.stringify([secret])]];
    for (const [file, stdin] of cases) {
      const result = await saveTranscript(transcriptArgs(file), stdin, never);
      assert.equal(result.code, 2, file); assert.equal(JSON.parse(result.stderr).error.code, 'invalid_input');
      assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret) && !result.stderr.includes(dir));
    }
    assert.equal(calls, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('interviews transcript save reports a server refusal safely and does not retry', async () => {
  let calls = 0;
  const result = await saveTranscript(transcriptArgs('-'), JSON.stringify({ text: secret }), async url => {
    calls++;
    return String(url).includes('/get_') ? Response.json(ready(value)) : Response.json({ error: { code: 'revision_conflict' } }, { status: 409 });
  });
  assert.notEqual(result.code, 0);
  assert.equal(calls, 2); assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret) && !result.stderr.includes('synthetic_interview_credential'));
  assert.ok(JSON.parse(result.stderr).error.code);
});

test('interview field contract accepts a transcript and still bounds it', () => {
  assert.deepEqual(fieldsInput({ transcript: { text: 'a' } }), { transcript: { text: 'a' } });
  for (const transcript of [{}, { text: 'a', text_parts: ['b'] }, { text_parts: [] }, { text: 'a', speaker: 'x' }, { text: 'a', source: 's'.repeat(61) }]) {
    assert.throws(() => fieldsInput({ transcript }), /invalid_input/);
  }
});
