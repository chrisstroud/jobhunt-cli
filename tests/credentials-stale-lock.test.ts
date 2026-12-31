import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { CredentialStore } from '../cli/src/credentials.ts';
import type { Session, Vault } from '../cli/src/credentials.ts';

const ORIGIN = 'https://jobhunt.app';
const PROFILE = 'default';
const ELEVEN_MINUTES_MS = 11 * 60 * 1000;

const session: Session = {
  version: 1,
  origin: ORIGIN,
  profile: PROFILE,
  kind: 'oauth',
  accessToken: 'jho_at_synthetic_access_only',
  refreshToken: 'jho_rt_synthetic_refresh_only',
  clientId: 'dyn_synthetic',
  expiresAt: Date.now() + 3600000,
  scopes: ['read:applications'],
};

function memory() {
  const values = new Map<string, string>();
  return {
    values,
    factory: async (key: string): Promise<Vault> => ({
      get: async () => values.get(key) ?? null,
      set: async value => { values.set(key, value); },
      remove: async () => { values.delete(key); },
    }),
  };
}

function credentialPath(directory: string, origin = ORIGIN, profile = PROFILE): string {
  const key = createHash('sha256').update(`${origin}\0${profile}`).digest('hex');
  return path.join(directory, `${key}.json`);
}

function lockPath(directory: string, origin = ORIGIN, profile = PROFILE): string {
  return `${credentialPath(directory, origin, profile)}.lock`;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  assert.ok(typeof pid === 'number' && pid > 0, 'spawned child must have a pid');
  await once(child, 'exit');
  return pid;
}

test('stale lock with dead pid on this host is taken over and the operation runs', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });

  const result = await store.locked(async () => 'ran');
  assert.equal(result, 'ran');
  assert.deepEqual(await readdir(directory), []);
});

test('live lock with current process pid and fresh started stays busy', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  await writeFile(lockPath(directory), `${JSON.stringify({ pid: process.pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });

  await assert.rejects(store.locked(async () => 'should not run'), /credential_busy/);
});

test('lock with live pid but started and mtime 11 minutes old is taken over', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const oldTimeMs = Date.now() - ELEVEN_MINUTES_MS;
  const lock = lockPath(directory);
  await writeFile(lock, `${JSON.stringify({ pid: process.pid, host: hostname(), started: oldTimeMs })}\n`, { mode: 0o600 });
  const oldDate = new Date(oldTimeMs);
  await utimes(lock, oldDate, oldDate);

  const result = await store.locked(async () => 'recovered');
  assert.equal(result, 'recovered');
  assert.deepEqual(await readdir(directory), []);
});

test('empty lock stays busy when fresh and is taken over when mtime is 11 minutes old', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const lock = lockPath(directory);
  await writeFile(lock, '', { mode: 0o600 });

  await assert.rejects(store.locked(async () => 'should not run'), /credential_busy/);

  const oldDate = new Date(Date.now() - ELEVEN_MINUTES_MS);
  await utimes(lock, oldDate, oldDate);
  const result = await store.locked(async () => 'recovered-empty');
  assert.equal(result, 'recovered-empty');
  assert.deepEqual(await readdir(directory), []);
});

test('lock from another host with fresh started stays busy', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: `${hostname()}.other-host`, started: Date.now() })}\n`, { mode: 0o600 });

  await assert.rejects(store.locked(async () => 'should not run'), /credential_busy/);
});

test('takeover leaves no stale file behind and preserves the credential json file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  await store.locked(() => store.save(session));
  const credFile = credentialPath(directory);
  const before = await readFile(credFile, 'utf8');

  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });

  await store.locked(async () => {
    assert.deepEqual(await store.load(), session);
  });

  const entries = await readdir(directory);
  assert.ok(!entries.some(name => name.includes('.stale-')));
  assert.deepEqual(entries, [path.basename(credFile)]);
  assert.equal(await readFile(credFile, 'utf8'), before);
});

test('two stores racing for one stale lock let exactly one run and reject the other as credential_busy', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const storeA = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const storeB = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });

  let runs = 0;
  const hold = () => new Promise<string>(resolve => {
    runs += 1;
    setTimeout(() => resolve('winner'), 50);
  });

  const results = await Promise.allSettled([storeA.locked(hold), storeB.locked(hold)]);
  const fulfilled = results.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled');
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

  assert.equal(runs, 1);
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason), /credential_busy/);
  assert.deepEqual(await readdir(directory), []);
});

test('symlink at the lock path is never followed or removed', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const target = path.join(directory, 'unrelated-target');
  await writeFile(target, '', { mode: 0o600 });
  const oldDate = new Date(Date.now() - ELEVEN_MINUTES_MS);
  await utimes(target, oldDate, oldDate);

  const lock = lockPath(directory);
  await symlink(target, lock);

  await assert.rejects(store.locked(async () => 'should not run'), /credential_busy/);
  assert.ok((await lstat(lock)).isSymbolicLink());
  assert.equal(await readFile(target, 'utf8'), '');
});

test('many stores racing for one stale lock never run their operations at the same time', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });

  let active = 0;
  let most = 0;
  let runs = 0;
  const hold = async () => {
    active += 1; runs += 1; most = Math.max(most, active);
    await new Promise(resolve => setTimeout(resolve, 30));
    active -= 1;
    return 'ran';
  };
  const stores = Array.from({ length: 12 }, () => new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory }));
  // Staggered starts: a later store can inspect the stale lock before an earlier one replaces it, and rename after.
  const later = (ticks: number) => new Promise<void>(resolve => {
    const step = (left: number) => (left <= 0 ? resolve() : setImmediate(() => step(left - 1)));
    step(ticks);
  });
  const results = await Promise.allSettled(stores.map(async (store, index) => { await later(index); return store.locked(hold); }));

  assert.ok(runs >= 1, 'one store takes over the stale lock');
  assert.equal(most, 1, 'a takeover never moves another store\'s live lock aside');
  for (const result of results) {
    if (result.status === 'rejected') assert.match(String(result.reason), /credential_busy/);
  }
  assert.deepEqual((await readdir(directory)).filter(name => name.includes('.stale-')), []);
});

test('a takeover file left by a hard kill blocks while fresh and ages out like a lock', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobhunt-stale-lock-test-'));
  const native = memory();
  const store = new CredentialStore(ORIGIN, PROFILE, { directory, vaultFactory: native.factory });
  const pid = await deadPid();
  await writeFile(lockPath(directory), `${JSON.stringify({ pid, host: hostname(), started: Date.now() })}\n`, { mode: 0o600 });
  const takeover = `${lockPath(directory)}.takeover`;
  await writeFile(takeover, '', { mode: 0o600 });

  await assert.rejects(store.locked(async () => 'should not run'), /credential_busy/);

  const oldDate = new Date(Date.now() - ELEVEN_MINUTES_MS);
  await utimes(takeover, oldDate, oldDate);
  assert.equal(await store.locked(async () => 'ran'), 'ran');
  assert.deepEqual(await readdir(directory), []);
});
