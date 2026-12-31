// A refusal carries its meta (the operation to use) and an approval link, so the CLI can
// print where the person approves the change or which operation asks them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JobHuntClient, JobHuntError } from '../client/src/index.ts';
const origin = 'https://jobhunt.app';
const credential = { origin, token: 'jsk_test_synthetic_not_a_real_key' };
const fetcher = (fn: () => Promise<Response>) => (async () => fn()) as typeof fetch;

test('a REST refusal keeps the operation that asks for approval (JSON:API meta)', async () => {
  const client = new JobHuntClient({ credential, fetchImpl: fetcher(async () => Response.json({
    errors: [{ code: 'approval_operation_required', detail: 'private words', meta: { operation: 'delete_application_v2', nested: { x: 1 } } }],
    meta: { request_id: 'req-1' } }, { status: 403 })) });
  await assert.rejects(client.deleteApplication('example-engineer'), (error: unknown) => {
    assert.ok(error instanceof JobHuntError);
    assert.equal(error.code, 'approval_operation_required');
    assert.deepEqual(error.meta, { operation: 'delete_application_v2' });
    assert.equal(error.approval, undefined);
    assert.ok(!JSON.stringify(error).includes('private words'));
    return true;
  });
});

test('an operation refusal keeps the jobhunt.app approval link, and only a jobhunt.app one', async () => {
  const approval = { id: 'abc123_-XYZ', url: 'https://jobhunt.app/app/approvals/abc123_-XYZ', status: 'pending',
    expires_at: '2026-12-01T10:00:00Z', what: 'Delete the job Engineer at Example.' };
  const asked = new JobHuntClient({ credential, fetchImpl: fetcher(async () =>
    Response.json({ ok: false, code: 'approval_required', approval }, { status: 403 })) });
  await assert.rejects(asked.request('/api/v1/journey/delete_application_v2', { method: 'POST', body: {} }), (error: unknown) => {
    assert.ok(error instanceof JobHuntError);
    assert.equal(error.code, 'approval_required');
    assert.deepEqual(error.approval, { id: 'abc123_-XYZ', url: approval.url, status: 'pending',
      expiresAt: '2026-12-01T10:00:00Z', what: 'Delete the job Engineer at Example.' });
    return true;
  });
  for (const url of ['https://evil.example/app/approvals/abc123_-XYZ', 'https://jobhunt.app/app/approvals/other', 'javascript:x']) {
    const spoofed = new JobHuntClient({ credential, fetchImpl: fetcher(async () =>
      Response.json({ ok: false, code: 'approval_required', approval: { ...approval, url } }, { status: 403 })) });
    await assert.rejects(spoofed.request('/api/v1/journey/delete_application_v2', { method: 'POST', body: {} }),
      (error: unknown) => error instanceof JobHuntError && error.approval === undefined);
  }
});

test('an error without either keeps the existing shape', () => {
  const error = new JobHuntError('rate_limited', 429, 'req', 3);
  assert.equal(error.meta, undefined); assert.equal(error.approval, undefined);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'detail', 'name', 'requestId', 'retryAfterSeconds', 'status']);
});
