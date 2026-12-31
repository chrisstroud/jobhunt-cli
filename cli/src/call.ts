import type { Readable } from 'node:stream';
import { JobHuntError, record } from '../../client/src/protocol.ts';
import type { JsonObject } from '../../client/src/protocol.ts';
import type { JobHuntClient } from '../../client/src/index.ts';
import { inputBytes } from './input.ts';
import { OPERATIONS } from './operations.generated.ts';
import type { Operation } from './operations.generated.ts';

/** `jobhunt call <operation>` and `jobhunt operations list`: any public operation, like `gh api`. */
export const callOptions: Record<string, string[]> = { call: ['args'], 'operations list': ['stability'] };

// The journey route accepts a JSON body up to 512 KB; refuse larger arguments before sending anything.
const MAX_ARGUMENTS = 512 * 1024;
const NAME = /^[a-z][a-z0-9_]{0,95}$/u;
const byName = new Map<string, Operation>(OPERATIONS.map(operation => [operation.name, operation]));

/** The operations this release knows, with the stability and scopes each needs. Offline; no credential. */
export function listOperations(stability?: string) {
  if (stability !== undefined && !['stable', 'preview'].includes(stability)) throw new JobHuntError('invalid_input');
  return OPERATIONS.filter(operation => stability === undefined || operation.stability === stability)
    .map(({ name, method, scopes, readOnly, stability: label }) => ({ name, stability: label, scopes, read_only: readOnly, method }));
}

// Reads send their arguments in the URL; keep it well under common URL limits.
export const MAX_QUERY_ARGUMENTS = 8 * 1024;

/**
 * The operation to call. A credential operation (API keys, extension connections, webhooks) is refused
 * here, before anything is sent, when the caller signs in with OAuth: the service refuses those to OAuth
 * tokens. An API key (`jsk_…` in JOBHUNT_TOKEN or --token-stdin) may call them, as the service allows.
 */
export function operationFor(name: string | undefined, apiKey: boolean): Operation {
  if (typeof name !== 'string' || !NAME.test(name)) throw new JobHuntError('invalid_input');
  const operation = byName.get(name);
  if (!operation) throw new JobHuntError('unknown_operation', 0, undefined, undefined,
    'This version of jobhunt does not know that operation. Run jobhunt operations list, or update jobhunt.');
  if (operation.credential && !apiKey) throw new JobHuntError('token_not_valid_here', 403, undefined, undefined,
    'A JobHunt sign-in cannot create or hand over API keys, extension connections or webhooks. Create them on the website, or call this operation with an API key in JOBHUNT_TOKEN.');
  return operation;
}

/** A read's arguments travel in the URL: refuse more than 8 KB there with a clear message. */
export function queryFor(operation: Operation, args: JsonObject): string {
  if (operation.method !== 'GET' || !Object.keys(args).length) return '';
  const query = new URLSearchParams({ arguments: JSON.stringify(args) }).toString();
  if (query.length > MAX_QUERY_ARGUMENTS) throw new JobHuntError('arguments_too_large', 0, undefined, undefined,
    `This operation is a read, so its arguments go in the URL, which allows at most ${MAX_QUERY_ARGUMENTS} bytes. Send fewer or shorter arguments.`);
  return '?' + query;
}

/** `--args '{"…"}'`, `--args @file.json` or `--args -` (stdin). One JSON object; nothing in errors echoes it. */
export async function callArguments(value: string | boolean | undefined, stdin: Readable): Promise<JsonObject> {
  if (value === undefined) return {};
  if (typeof value !== 'string') throw new JobHuntError('invalid_input');
  let text: string;
  if (value === '-' || value.startsWith('@')) text = (await inputBytes(value === '-' ? '-' : value.slice(1), stdin, MAX_ARGUMENTS)).toString('utf8');
  else if (Buffer.byteLength(value) > MAX_ARGUMENTS) throw new JobHuntError('invalid_input');
  else text = value;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new JobHuntError('invalid_input'); }
  if (!record(parsed)) throw new JobHuntError('invalid_input');
  return parsed;
}

/** One request to /api/v1/journey/<operation>; returns the service's result exactly. Never retries. */
export async function callOperation(client: JobHuntClient, operation: Operation, args: JsonObject): Promise<unknown> {
  const path = `/api/v1/journey/${operation.name}`;
  if (operation.method === 'GET') return client.request(path + queryFor(operation, args));
  return client.request(path, { method: 'POST', body: args });
}
