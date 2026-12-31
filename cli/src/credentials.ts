import { createHash, randomUUID } from 'node:crypto';
import { constants, unlinkSync } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { JobHuntError, record, validToken } from '../../client/src/index.ts';
import { processVault } from './native-vault-process.ts';

export type Session = {
  version: 1; origin: string; profile: string; kind: 'oauth';
  accessToken: string; refreshToken: string; clientId: string; expiresAt: number; scopes: string[];
};
export type Vault = { get(): Promise<string | null>; set(value: string): Promise<void>; remove(): Promise<void> };
type Metadata = { version: 1; backend: 'keyring' | 'file'; origin: string; profile: string; session?: Session };

export function configDirectory(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'JobHunt', 'cli');
  if (platform === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'JobHunt', 'cli');
  const base = env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  if (!path.isAbsolute(base)) throw new JobHuntError('invalid_config_directory');
  return path.join(base, 'jobhunt', 'cli');
}
export function validateSession(value: unknown, origin: string, profile: string): Session {
  if (!record(value) || value.version !== 1 || value.kind !== 'oauth' || value.origin !== origin || value.profile !== profile ||
      !validToken(value.accessToken) || !validToken(value.refreshToken) || typeof value.clientId !== 'string' ||
      !/^[A-Za-z0-9._-]{1,255}$/u.test(value.clientId) || !Number.isSafeInteger(value.expiresAt) || Number(value.expiresAt) < 0 ||
      !Array.isArray(value.scopes) || value.scopes.some(s => typeof s !== 'string' || !/^[a-z]+:[a-z-]+$/u.test(s))) {
    throw new JobHuntError('invalid_saved_credential');
  }
  return value as unknown as Session;
}
async function nativeVault(key: string): Promise<Vault> {
  if (process.platform === 'darwin') return processVault(key);
  const { AsyncEntry } = await import('@napi-rs/keyring');
  const entry = new AsyncEntry('jobhunt-cli', key, { linux: { store: 'secret-service' } });
  return { get: () => entry.getPassword(AbortSignal.timeout(5000)),
    set: value => entry.setPassword(value, AbortSignal.timeout(5000)),
    remove: async () => { await entry.deleteCredential(AbortSignal.timeout(5000)); } };
}
/** The credential store failed: say which step, plus the platform's own short reason. It never holds a secret. */
function storeProblem(step: string, error: unknown): JobHuntError {
  const reason = error instanceof Error ? error.message.replace(/[^\x20-\x7e]/gu, ' ').trim().slice(0, 140) : '';
  return new JobHuntError('credential_store_unavailable', 0, undefined, undefined, `${step}${reason ? ` (${reason})` : ''}.`);
}
function isMissing(error: unknown) { return record(error) && error.code === 'ENOENT'; }
function isErrorCode(error: unknown, code: string): boolean { return record(error) && error.code === code; }

const STALE_LOCK_MS = 10 * 60 * 1000;
const MAX_LOCK_BYTES = 1024;

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isErrorCode(error, 'ESRCH');
  }
}

async function createLock(lockPath: string): Promise<FileHandle> {
  const handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, host: hostname(), started: Date.now() })}\n`, 'utf8');
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
}

async function isStaleLock(lockPath: string, platform: string): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return false;
    if (platform !== 'win32' && process.getuid && info.uid !== process.getuid()) return false;
    const buffer = Buffer.allocUnsafe(MAX_LOCK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_LOCK_BYTES, 0);
    const raw = buffer.subarray(0, bytesRead).toString('utf8');
    let parsed: { pid: number; host: string; started: number } | null = null;
    if (raw.trim().length > 0) {
      try {
        const value: unknown = JSON.parse(raw);
        if (
          record(value) &&
          typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0 &&
          typeof value.host === 'string' && value.host.length > 0 &&
          typeof value.started === 'number' && Number.isFinite(value.started)
        ) {
          parsed = { pid: value.pid, host: value.host, started: value.started };
        }
      } catch {
        parsed = null;
      }
    }
    if (parsed && parsed.host === hostname() && isProcessGone(parsed.pid)) return true;
    const lastSeen = parsed ? Math.max(parsed.started, info.mtimeMs) : info.mtimeMs;
    return Date.now() - lastSeen > STALE_LOCK_MS;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Replace a stale lock with our own, or throw credential_busy.
 *
 * Only the holder of `<lock>.takeover` (an exclusive create) may move a stale lock aside, and it inspects
 * the lock again while holding it. Without that, a process that judged the old lock stale could rename
 * the fresh lock another process had just created in its place, and both would run. A takeover file
 * left by a hard kill in that short window ages out like a lock.
 */
async function takeOverStaleLock(lockPath: string, platform: string): Promise<FileHandle> {
  const takeoverPath = `${lockPath}.takeover`;
  const claim = () => open(takeoverPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let takeover: FileHandle;
  try {
    takeover = await claim();
  } catch (error) {
    const info = isErrorCode(error, 'EEXIST') ? await lstat(takeoverPath).catch(() => null) : null;
    if (!info?.isFile() || Date.now() - info.mtimeMs <= STALE_LOCK_MS) throw new JobHuntError('credential_busy');
    await unlink(takeoverPath).catch(() => {});
    try { takeover = await claim(); } catch { throw new JobHuntError('credential_busy'); }
  }
  try {
    if (!await isStaleLock(lockPath, platform)) throw new JobHuntError('credential_busy');
    const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}`;
    await rename(lockPath, stalePath);
    await unlink(stalePath).catch(unlinkError => { if (!isMissing(unlinkError)) throw unlinkError; });
    return await createLock(lockPath);
  } catch {
    throw new JobHuntError('credential_busy');
  } finally {
    await takeover.close().catch(() => {});
    await unlink(takeoverPath).catch(() => {});
  }
}

/** Every caller holds this store's lock across load/refresh/save or logout. */
export class CredentialStore {
  private readonly root: string;
  private readonly file: string;
  private readonly key: string;
  private readonly origin: string;
  private readonly profile: string;
  private readonly platform: string;
  private readonly factory: (key: string) => Promise<Vault>;
  constructor(origin: string, profile = 'default', options: {
    directory?: string; vaultFactory?: (key: string) => Promise<Vault>; platform?: string;
  } = {}) {
    if (!/^[A-Za-z0-9_-]{1,48}$/u.test(profile)) throw new JobHuntError('invalid_profile');
    this.origin = origin; this.profile = profile; this.root = options.directory ?? configDirectory();
    this.platform = options.platform ?? process.platform; this.factory = options.vaultFactory ?? nativeVault;
    this.key = createHash('sha256').update(`${origin}\0${profile}`).digest('hex');
    this.file = path.join(this.root, `${this.key}.json`);
  }
  private async directory() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (this.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))) throw new JobHuntError('unsafe_credential_permissions');
  }
  async locked<T>(operation: () => Promise<T>): Promise<T> {
    await this.directory();
    const lockPath = `${this.file}.lock`;
    let lock: FileHandle;
    try {
      lock = await createLock(lockPath);
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST') || !await isStaleLock(lockPath, this.platform)) {
        throw new JobHuntError('credential_busy');
      }
      lock = await takeOverStaleLock(lockPath, this.platform);
    }
    // Normal interruption must not strand the refresh lock. A lock left behind
    // by a hard kill is taken over once its owner process is gone or it ages out.
    const cleanup = () => { try { unlinkSync(lockPath); } catch { /* Best effort at process exit. */ } };
    const interrupt = () => process.exit(130);
    const terminate = () => process.exit(143);
    process.once('exit', cleanup); process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
    try { return await operation(); }
    finally {
      process.removeListener('exit', cleanup); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
      await lock.close(); await unlink(lockPath);
    }
  }
  private async metadata(): Promise<Metadata | null> {
    let handle;
    try { handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (isMissing(error)) return null; throw new JobHuntError('credential_store_unavailable'); }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 32768 || (this.platform !== 'win32' &&
          ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))) throw new JobHuntError('unsafe_credential_permissions');
      const value: unknown = JSON.parse(await handle.readFile('utf8'));
      if (!record(value) || value.version !== 1 || value.origin !== this.origin || value.profile !== this.profile ||
          !['keyring', 'file'].includes(String(value.backend))) throw new JobHuntError('invalid_saved_credential');
      return value as unknown as Metadata;
    } catch (error) { if (error instanceof JobHuntError) throw error; throw new JobHuntError('invalid_saved_credential'); }
    finally { await handle.close(); }
  }
  async load(): Promise<Session | null> {
    const metadata = await this.metadata(); if (!metadata) return null;
    if (metadata.backend === 'file') {
      if (this.platform === 'win32') throw new JobHuntError('credential_store_unavailable');
      return validateSession(metadata.session, this.origin, this.profile);
    }
    try {
      const raw = await (await this.factory(this.key)).get();
      if (!raw) throw new JobHuntError('saved_credential_missing');
      return validateSession(JSON.parse(raw), this.origin, this.profile);
    } catch (error) { if (error instanceof JobHuntError) throw error; throw new JobHuntError('credential_store_unavailable'); }
  }
  async save(session: Session): Promise<'keyring' | 'file'> {
    validateSession(session, this.origin, this.profile);
    const previous = await this.metadata();
    let backend: 'keyring' | 'file' = previous?.backend ?? 'keyring';
    if (backend === 'keyring') {
      let vault: Vault | undefined;
      try {
        vault = await this.factory(this.key);
        await vault.get(); // Establish availability before writing any secret.
      } catch (error) {
        if (previous || this.platform === 'win32') throw storeProblem('the operating system credential store could not be opened', error);
        backend = 'file'; vault = undefined;
      }
      if (vault) {
        try {
          await vault.set(JSON.stringify(session));
          if (await vault.get() !== JSON.stringify(session)) throw new Error('Credential readback mismatch');
        } catch (error) {
          if (!previous) await vault.remove().catch(() => {});
          // Never create a second secret copy after a possibly successful write.
          throw storeProblem(error instanceof Error && error.message === 'Credential readback mismatch'
            ? 'the credential store did not return what was written' : 'the credential store refused the write', error);
        }
      }
    }
    const metadata: Metadata = { version: 1, backend, origin: this.origin, profile: this.profile,
      ...(backend === 'file' ? { session } : {}) };
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(JSON.stringify(metadata)); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, this.file);
    }
    finally { await unlink(temporary).catch(error => { if (!isMissing(error)) throw error; }); }
    return backend;
  }
  async remove(): Promise<void> {
    const metadata = await this.metadata(); if (!metadata) return;
    if (metadata.backend === 'keyring') {
      try { await (await this.factory(this.key)).remove(); }
      catch { throw new JobHuntError('credential_store_unavailable'); }
    }
    await unlink(this.file);
  }
}
