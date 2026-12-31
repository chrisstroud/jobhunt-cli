/** Shared public transport values; no product policy or server imports. */
export type JsonObject = { [key: string]: unknown };
/** A change waiting for the person's approval on jobhunt.app: its code and the link to open. */
export type ApprovalLink = { id: string; url: string; status: string; expiresAt?: string; what?: string };
/** What a refusal adds: the error's ``meta`` (for example the ``operation`` that asks for approval) and an approval. */
export type JobHuntErrorExtra = { meta?: JsonObject; approval?: ApprovalLink };
export class JobHuntError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;
  /** A short sentence the service wrote for a person, set only for a refused tool call. Never a credential or the request. */
  readonly detail?: string;
  /** The refusal's plain values, e.g. ``{ operation: 'delete_application_v2' }`` for ``approval_operation_required``. */
  declare readonly meta?: JsonObject;
  /** Set for ``approval_required``: the jobhunt.app link where the person approves the change. */
  declare readonly approval?: ApprovalLink;
  constructor(code: string, status = 0, requestId?: string, retryAfterSeconds?: number, detail?: string, extra: JobHuntErrorExtra = {}) {
    super(code); this.name = 'JobHuntError'; this.code = code; this.status = status;
    this.requestId = requestId; this.retryAfterSeconds = retryAfterSeconds; this.detail = detail;
    if (extra.meta) this.meta = extra.meta;
    if (extra.approval) this.approval = extra.approval;
  }
}

const APPROVAL_URL = /^https:\/\/jobhunt\.app\/app\/approvals\/[A-Za-z0-9_-]{1,32}$/u;
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max
  ? value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ') : undefined;

/** A refusal's ``meta``, kept only as short plain values; anything else is left out. */
export function errorMeta(value: unknown): JsonObject | undefined {
  if (!record(value)) return undefined;
  const kept: JsonObject = {};
  for (const [key, item] of Object.entries(value).slice(0, 20)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/u.test(key)) continue;
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) kept[key] = item;
    else if (text(item, 200) !== undefined) kept[key] = text(item, 200);
  }
  return Object.keys(kept).length ? kept : undefined;
}

/** An approval link, only when it is a jobhunt.app approval page. */
export function approvalLink(value: unknown): ApprovalLink | undefined {
  if (!record(value) || typeof value.url !== 'string' || !APPROVAL_URL.test(value.url)) return undefined;
  const id = text(value.id, 32); const status = text(value.status, 20);
  if (!id || !status || !value.url.endsWith('/' + id)) return undefined;
  const expiresAt = text(value.expires_at, 40); const what = text(value.what, 300);
  return { id, url: value.url, status, ...(expiresAt ? { expiresAt } : {}), ...(what ? { what } : {}) };
}

export function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
