/**
 * Message flows for Protected channels (text plane), W4 lane B4.
 *
 * - `encryptAndSend` (plan D10): native `_encrypt` mints the cid; the
 *   `{nonce, encrypted}` bytes (S3: with their `blobIds`) persist per outbox
 *   key (`protected-send:<userId>:<channelId>:<key>`) BEFORE the POST and are
 *   re-sent byte for byte while the outcome is unknown. After an unknown
 *   outcome every refusal is confirmed by refetch (`classifySendAnswer`) and
 *   the message is never sent again here; `DuplicateNonce` is never
 *   re-encrypted; the one Resecuring retry, and S3's one retry after
 *   `ProtectedBlobInvalid`, re-encrypt only when the earlier attempt is KNOWN
 *   not to have been stored, and give its files back natively first. Nothing
 *   is posted before a 429's `retry_after` is over, and nothing is encrypted,
 *   uploaded, released or posted after the caller's abort.
 * - `decryptRow` (plan D22): a row without `encrypted` is a loud marker and
 *   never reaches native; `UnknownEpoch` ahead of `current` catches up and
 *   retries once. Never rejects: every failure is a marker. S3: an `ok` view
 *   carries its files as the decrypt reported them; `protectedFileStates`
 *   holds each file's current state (a fetch replaces one).
 * - `markerForError`: D17's message mapping (A2), fail closed.
 * - S4 (design 9.5): a row without `encrypted` goes through the row policy
 *   (`decidePlainRow`). It is `plain` only from a natively verified state
 *   with every lookup present; anything else is `checking` or the red
 *   marker, and none of it reaches native. A missing epoch may be opened by
 *   the history walk (`HistoryOps.requestWalk`), asked once per row per call.
 *
 * Never plaintext: the typed text goes to `e2ee_text_encrypt` and nowhere
 * else (no request, no storage, no log). Logs carry ids only (D16).
 * Pure of Solid / livekit / lingui; tested over a fake port.
 */
import { isPlainId, PROTECTED_MAX_FILES } from "./protectedAttachmentBridge.ts";
import { type WalkGroupView, walkTrigger } from "./protectedHistoryWalk.ts";
import { nativeHistoryInput, rowPolicy } from "./protectedRowPolicy.ts";
import { isProtectedSendError } from "./protectedSendError.ts";
import {
  type RowNote,
  protectedNoticeForError,
  rowNotes,
} from "./protectedShield.ts";
import {
  type SendAnswer,
  type SendContext,
  type SendTrigger,
  classifySendAnswer,
  confirmAfterId,
  errorTypeOf,
  ownSendRowBinds,
  publishBackoffMs,
  RETRY_AFTER_MAX_MS,
  statedWaitMs,
} from "./protectedTextPolicy.ts";
import type {
  EncryptedPayload,
  FileMeta,
  GroupOps,
  NativeError,
  ProtectedMarkerKind,
  ProtectedMessageRow,
  ProtectedMessageView,
  ProtectedSendFiles,
  ProtectedSendOptions,
  ProtectedSendOutcome,
  ProtectedTextPort,
  TextApiResponse,
  TextChannelState,
  TextDecrypted,
  TextEncrypted,
  TextFlowFailure,
} from "./protectedTextTypes";

// ---------------------------------------------------------------------------
// Constants and storage (D10)
// ---------------------------------------------------------------------------

export const SEND_STORE_PREFIX = "protected-send:";

/** `limit` of every confirm page; also the `pageLimit` the policy gets. */
export const CONFIRM_PAGE_LIMIT = 100;

/** Confirm pages fetched per call before giving up for now. */
export const CONFIRM_PAGES_PER_CALL = 10;

/**
 * POST attempts per `encryptAndSend` call. Exhausting them rejects with the
 * stored entry KEPT, so the outbox retry with the same key re-sends the
 * same bytes (and confirms first, the outcome being unknown).
 */
export const SEND_ATTEMPTS_PER_CALL = 5;

/** D10 storage key of one outbox send. */
export function sendStoreKey(
  userId: string,
  channelId: string,
  key: string,
): string {
  return `${SEND_STORE_PREFIX}${userId}:${channelId}:${key}`;
}

/** Inverse of `sendStoreKey` for this user (B5 lists keys at start). */
export function parseSendStoreKey(
  storageKey: string,
  userId: string,
): { channelId: string; key: string } | null {
  const prefix = `${SEND_STORE_PREFIX}${userId}:`;
  if (!storageKey.startsWith(prefix)) return null;
  const rest = storageKey.slice(prefix.length);
  const i = rest.indexOf(":");
  if (i <= 0 || i === rest.length - 1) return null;
  return { channelId: rest.slice(0, i), key: rest.slice(i + 1) };
}

/** In-memory copy, so a failed storage write still reuses the bytes. */
const memo = new Map<string, string>();

/** Until when the server takes no send, by user and channel (429 answers). */
const holds = new Map<string, { until: number; type: string | null }>();

/** In-flight decrypts by message id (own row: POST answer + live event). */
const inflight = new Map<string, Promise<ProtectedMessageView>>();

/** What a walk request came to; `failed` is a rejected or unreadable answer. */
type WalkOutcome = WalkAnswer | "failed";

/** Walk requests in flight per ops object, by channel, group and epoch. */
let walksInFlight = new WeakMap<object, Map<string, Promise<WalkOutcome>>>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const clientFailure = (reason: string): TextFlowFailure => ({
  source: "client",
  reason,
});

const TRANSPORT: TextFlowFailure = { source: "transport" };

/** The caller's abort, with nothing sent and nothing that ever will be. */
const SEND_STOPPED: TextFlowFailure = clientFailure("send_stopped");

const FAILURE_SOURCES = ["native", "server", "transport", "client"];

function toFailure(e: unknown): TextFlowFailure {
  if (isRecord(e) && FAILURE_SOURCES.includes(e.source as string)) {
    return e as unknown as TextFlowFailure;
  }
  if (isRecord(e) && typeof e.type === "string") {
    return { source: "native", error: e as unknown as NativeError };
  }
  return clientFailure("unexpected_error");
}

function nativeErrorOf(e: unknown): Record<string, unknown> | null {
  if (!isRecord(e)) return null;
  if (e.source === "native") return isRecord(e.error) ? e.error : null;
  if (e.source !== undefined) return null;
  return typeof e.type === "string" ? e : null;
}

/** One send as persisted: the exact bytes, and the blob ids they go with. */
interface StoredSend extends TextEncrypted {
  /** In `protectedFiles` order; empty = no files. */
  blobIds: string[];
}

/**
 * A stored entry's `blobIds`: absent = none (an entry from before S3),
 * anything but a list the server could take = null.
 */
export function parseStoredBlobIds(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (
    !Array.isArray(v) ||
    v.length > PROTECTED_MAX_FILES ||
    !v.every(isPlainId) ||
    new Set(v).size !== v.length
  ) {
    return null;
  }
  return [...(v as string[])];
}

function parseEntry(raw: string | null): StoredSend | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (
      !isRecord(v) ||
      typeof v.nonce !== "string" ||
      confirmAfterId(v.nonce) === null ||
      !isRecord(v.encrypted)
    ) {
      return null;
    }
    const blobIds = parseStoredBlobIds(v.blobIds);
    if (blobIds === null) return null;
    return {
      nonce: v.nonce,
      encrypted: v.encrypted as unknown as EncryptedPayload,
      blobIds,
    };
  } catch {
    return null;
  }
}

/** The stored send; `lostFiles`: a dropped entry that named files. */
function readEntry(
  port: ProtectedTextPort,
  k: string,
): { entry: StoredSend | null; lostFiles: boolean } {
  const raw = port.store.get(k) ?? memo.get(k) ?? null;
  const entry = parseEntry(raw);
  if (raw === null || entry !== null) return { entry, lostFiles: false };
  deleteEntry(port, k);
  port.log("warn", "[protected] corrupt stored send dropped", {});
  return { entry, lostFiles: raw.includes('"blobIds"') };
}

/** Whether an earlier try under this key left its bytes: it may be delivered. */
export function hasStoredSend(
  port: ProtectedTextPort,
  channelId: string,
  key: string,
): boolean {
  const k = sendStoreKey(port.selfUserId, channelId, key);
  return parseEntry(port.store.get(k) ?? memo.get(k) ?? null) !== null;
}

function saveEntry(port: ProtectedTextPort, k: string, e: StoredSend) {
  const raw = JSON.stringify({
    nonce: e.nonce,
    ...(e.blobIds.length > 0 && { blobIds: e.blobIds }),
    encrypted: e.encrypted,
  });
  memo.set(k, raw);
  if (!port.store.set(k, raw)) {
    port.log("warn", "[protected] send not persisted", { cid: e.nonce });
  }
}

function deleteEntry(port: ProtectedTextPort, k: string) {
  memo.delete(k);
  port.store.delete(k);
}

/** The POST body: the protected allowlist only (design 7.3). */
function sendBody(e: StoredSend, silent: boolean) {
  return {
    nonce: e.nonce,
    encrypted: e.encrypted,
    ...(silent && { flags: 1 }),
    ...(e.blobIds.length > 0 && { blob_ids: e.blobIds }),
  };
}

/**
 * The delivered outcome, only for a row bound to this send (W4d X#4: this
 * channel, this author, nonce === cid, `encrypted` equal to what was sent).
 * The policy already refuses an unbound row; this re-check keeps a policy
 * change from ever handing the manager another message's id.
 */
function outcomeOf(
  raw: unknown,
  ctx: SendContext,
): ProtectedSendOutcome | null {
  if (!ownSendRowBinds(raw, ctx) || !isRecord(raw)) return null;
  return { messageId: raw._id as string, cid: ctx.cid, raw };
}

const bodyType = (body: unknown): unknown =>
  isRecord(body) ? body.type : undefined;

const isNotMember = (body: unknown): boolean =>
  bodyType(body) === "ProtectedChannelResecuring" &&
  (body as Record<string, unknown>).reason === "not_member";

/** The answer a confirm is run for when there is no refusal to name. */
const POSSIBLY_DELIVERED: SendTrigger = {
  status: 409,
  type: "DuplicateNonce",
  reason: null,
  retryAfterMs: null,
};

function serverFailure(
  status: number,
  type: string | null,
  body: unknown,
): TextFlowFailure {
  return { source: "server", status, type, body };
}

// ---------------------------------------------------------------------------
// 429 (7.7.14: never again before `retry_after`)
// ---------------------------------------------------------------------------

const holdKey = (port: ProtectedTextPort, channelId: string): string =>
  `${port.selfUserId}:${channelId}`;

/** Remember a 429's wait for every send of the channel. */
function noteRateLimit(
  port: ProtectedTextPort,
  channelId: string,
  response: TextApiResponse,
) {
  const ms = statedWaitMs(response);
  if (ms === null) return;
  const key = holdKey(port, channelId);
  const until = port.now() + ms;
  const held = holds.get(key);
  if (held !== undefined && held.until >= until) return;
  holds.set(key, { until, type: errorTypeOf(response.body) });
}

/** The wait the channel's sends are still under; null when none. */
function rateLimitLeft(
  port: ProtectedTextPort,
  channelId: string,
): { ms: number; until: number; type: string | null } | null {
  const key = holdKey(port, channelId);
  const held = holds.get(key);
  if (held === undefined) return null;
  const ms = held.until - port.now();
  if (ms > 0) return { ms, ...held };
  holds.delete(key);
  return null;
}

/** A 429 of the send, its wait in the unit of its type. */
function rateLimited(type: string | null, ms: number) {
  const slow = type === "InSlowmode";
  const body = slow
    ? { type, retry_after: Math.ceil(ms / 1000) }
    : { retry_after: Math.ceil(ms) };
  return { status: 429, type: slow ? type : null, body };
}

const rateLimitedFailure = (
  type: string | null,
  ms: number,
): TextFlowFailure => ({
  source: "server",
  ...rateLimited(type, ms),
});

// ---------------------------------------------------------------------------
// Encrypt
// ---------------------------------------------------------------------------

function checkEncrypted(v: TextEncrypted): TextEncrypted {
  if (
    !isRecord(v) ||
    typeof v.nonce !== "string" ||
    confirmAfterId(v.nonce) === null ||
    !isRecord(v.encrypted)
  ) {
    throw clientFailure("malformed_encrypt");
  }
  return { nonce: v.nonce, encrypted: v.encrypted };
}

/** Native tags after which the manager should refresh (remove / join). */
const REFRESH_AFTER = new Set([
  "roster_mismatch",
  "mls_group_not_found",
  "not_seated",
]);

/**
 * `_encrypt`. `update_required` → `ops.ensureJoined`, which AWAITS the
 * manager's `_update` commit (D19; `refresh` only schedules it), then the
 * encrypt is retried ONCE. `check` throws once the send was aborted.
 */
async function encrypt(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  text: string,
  replies: string[],
  files: ProtectedSendFiles,
  check: () => void,
): Promise<StoredSend> {
  const args = {
    channelId,
    userId: port.selfUserId,
    text,
    replies,
    attachments: [...files.localIds],
  };
  const { blobIds } = files;
  try {
    check();
    try {
      const out = await port.invoke("e2ee_text_encrypt", args);
      return { ...checkEncrypted(out), blobIds: [...blobIds] };
    } catch (e) {
      const err = nativeErrorOf(e);
      if (err?.type !== "update_required") throw e;
      await ops.ensureJoined(channelId);
      check();
      const out = await port.invoke("e2ee_text_encrypt", args);
      return { ...checkEncrypted(out), blobIds: [...blobIds] };
    }
  } catch (e) {
    const err = nativeErrorOf(e);
    if (typeof err?.type === "string" && REFRESH_AFTER.has(err.type)) {
      ops.refresh(channelId, "send_refused").catch(() => undefined);
    }
    throw toFailure(e);
  }
}

// ---------------------------------------------------------------------------
// Files of a send (S3)
// ---------------------------------------------------------------------------

const NO_FILES: ProtectedSendFiles = { localIds: [], blobIds: [] };

/** "These files couldn't be sent. Try again.": nothing was stored. */
const FILES_REFUSED: TextFlowFailure = {
  source: "server",
  status: 400,
  type: "ProtectedBlobInvalid",
  body: { type: "ProtectedBlobInvalid" },
};

/**
 * Where the files of a send stand after its automatic re-upload was refused,
 * by local id, in send order; every file is in exactly one list. They are
 * released and nothing was stored, so the next send repeats only this.
 */
export interface SendFilesLeft {
  /** Uploaded again by the refused retry: usable as they are. */
  uploaded: string[];
  /** Encrypted and known: the SAME bytes are uploaded again. */
  uploadAgain: string[];
  /** Not known to the bridge any more: prepared again. */
  prepareAgain: string[];
}

/** What `encryptAndSend` rejects with. */
export type SendFailure = TextFlowFailure & { files?: SendFilesLeft };

/** The `files` of a failed send (or its `ProtectedSendError`), or null. */
export function filesLeftOf(error: unknown): SendFilesLeft | null {
  if (!isRecord(error)) return null;
  const failure = isRecord(error.failure) ? error.failure : error;
  const files = failure.files;
  if (
    !isRecord(files) ||
    ![files.uploaded, files.uploadAgain, files.prepareAgain].every(
      (l) => Array.isArray(l) && l.every((id) => typeof id === "string"),
    )
  ) {
    return null;
  }
  return files as unknown as SendFilesLeft;
}

/**
 * Before the encrypt of a send with no stored entry. Files that only a stored
 * entry could have sent (an empty `files`, or a dropped entry that named
 * some) refuse the send: the text never goes without its files.
 */
function checkSend(
  text: string,
  files: ProtectedSendFiles | undefined,
  lostFiles: boolean,
): ProtectedSendFiles {
  if (files === undefined) {
    if (lostFiles) throw clientFailure("files_unknown");
    if (text.trim() === "") throw clientFailure("empty_message");
    return NO_FILES;
  }
  const { localIds, blobIds } = files;
  if (localIds.length === 0) throw clientFailure("files_unknown");
  if (
    localIds.length !== blobIds.length ||
    parseStoredBlobIds([...blobIds]) === null
  ) {
    throw clientFailure("invalid_files");
  }
  return files;
}

/** Native refused the release: a message already carries this cid. */
function isCidBound(e: unknown): boolean {
  if (!isRecord(e)) return false;
  const native = isRecord(e.failure) ? e.failure : nativeErrorOf(e);
  return native?.type === "invalid_argument" && native.field === "cid";
}

/**
 * Make the files of the send `cid` unsent again. Only for a cid whose answers
 * were all received and which stored nothing. `bound`: native holds a message
 * under it, so it was delivered after all.
 */
async function releaseFiles(
  port: ProtectedTextPort,
  channelId: string,
  cid: string,
): Promise<"released" | "bound" | "failed"> {
  try {
    if (port.attachments === undefined) return "failed";
    await port.attachments.release(channelId, cid);
    return "released";
  } catch (e) {
    if (isCidBound(e)) return "bound";
    port.log("warn", "[protected] files not released", { channelId, cid });
    return "failed";
  }
}

/**
 * Release a refused send's files, if any; true = it was delivered after all.
 * The policy refuses a send only on an answer that proves nothing was stored
 * (never on one without a `type`), so there is nothing to decide here.
 */
async function foundBound(
  port: ProtectedTextPort,
  channelId: string,
  e: StoredSend,
): Promise<boolean> {
  if (e.blobIds.length === 0) return false;
  return (await releaseFiles(port, channelId, e.nonce)) === "bound";
}

/**
 * Release the files of the send `cid` for a new envelope; null when it was
 * delivered after all. Rejects with `failure` when they stay with it.
 */
async function takeBackFiles(
  port: ProtectedTextPort,
  channelId: string,
  cid: string,
  files: ProtectedSendFiles,
  failure: TextFlowFailure,
): Promise<ProtectedSendFiles | null> {
  // Never an envelope without the files of the one it replaces.
  if (files.localIds.length === 0) throw failure;
  const given = await releaseFiles(port, channelId, cid);
  if (given === "bound") return null;
  if (given === "failed") throw failure;
  return files;
}

/**
 * `SendFilesLeft` after a refused re-upload. `before` are the files with the
 * blob ids of the refused send: an id that is still the old one was not
 * uploaded again. `unknown` are the ids the bridge named as not known; null =
 * it named none, and each file without a blob id counts as not known.
 */
function filesLeft(
  port: ProtectedTextPort,
  channelId: string,
  before: ProtectedSendFiles,
  unknown: readonly string[] | null,
): SendFilesLeft {
  const left: SendFilesLeft = {
    uploaded: [],
    uploadAgain: [],
    prepareAgain: [],
  };
  before.localIds.forEach((id, i) => {
    let now: string | null = null;
    try {
      now = port.attachments?.blobIds(channelId, [id])?.[0] ?? null;
    } catch {
      // not readable: uploaded again
    }
    const lost = unknown === null ? now === null : unknown.includes(id);
    const old = now === null || now === before.blobIds[i];
    if (lost) left.prepareAgain.push(id);
    else if (old) left.uploadAgain.push(id);
    else left.uploaded.push(id);
  });
  return left;
}

/**
 * Upload the released files again: the server does not say which one it
 * misses. The same encrypted bytes, so nothing is encrypted twice. A refusal
 * of the upload is the send's (e.g. the channel's storage is full), and so is
 * a file the bridge does not know; each failure says where the files stand.
 */
async function uploadFilesAgain(
  port: ProtectedTextPort,
  channelId: string,
  files: ProtectedSendFiles,
  signal: AbortSignal | undefined,
): Promise<ProtectedSendFiles> {
  const { localIds } = files;
  const failure = (
    flow: TextFlowFailure,
    unknown: readonly string[] | null = [],
  ): SendFailure => ({
    ...flow,
    files: filesLeft(port, channelId, files, unknown),
  });
  let blobIds: string[] | undefined;
  try {
    blobIds = await port.attachments?.reupload(channelId, localIds, signal);
  } catch (e) {
    // The bridge's own answer to a send, e.g. that the channel is being
    // recovered: it stays that answer.
    if (isProtectedSendError(e) && isRecord(e.failure)) {
      const cause = e.failure as unknown as TextFlowFailure;
      if (typeof cause.source === "string") throw failure(cause);
    }
    const flow = isRecord(e) && isRecord(e.flow) ? e.flow : e;
    if (isRecord(flow) && flow.source === "server") {
      throw failure(flow as unknown as TextFlowFailure);
    }
    if (isRecord(flow) && flow.reason === "files_unknown") {
      const named = flow.localIds;
      throw failure(
        clientFailure("files_unknown"),
        Array.isArray(named) ? (named as string[]) : null,
      );
    }
    throw failure(FILES_REFUSED);
  }
  if (
    blobIds === undefined ||
    blobIds.length !== localIds.length ||
    parseStoredBlobIds(blobIds) === null
  ) {
    throw failure(FILES_REFUSED);
  }
  return { localIds, blobIds };
}

/** A send that was held back while an earlier try may have been delivered. */
export type HeldInDoubt = TextFlowFailure & { inDoubt: true };

/** What a send may tell the manager beside `GroupOps`. */
export interface SendOps {
  /** A send whose outcome stays unknown was answered `not_member`. */
  sendNotMember(channelId: string): void;
  /** Why no message may be posted now, asked before every POST. Never rejects. */
  postRefusal(channelId: string): Promise<TextFlowFailure | null>;
}

// ---------------------------------------------------------------------------
// Confirm refetch (D10)
// ---------------------------------------------------------------------------

function confirmPath(channelId: string, after: string, before: string | null) {
  const q = `after=${after}&sort=Latest&limit=${CONFIRM_PAGE_LIMIT}`;
  return `/channels/${channelId}/messages?${q}${
    before === null ? "" : `&before=${before}`
  }`;
}

async function confirmPage(
  port: ProtectedTextPort,
  channelId: string,
  trigger: SendTrigger,
  after: string,
  before: string | null,
): Promise<SendAnswer> {
  try {
    const response = await port.api(
      "GET",
      confirmPath(channelId, after, before),
    );
    return {
      kind: "confirm",
      trigger,
      response,
      pageLimit: CONFIRM_PAGE_LIMIT,
    };
  } catch {
    return { kind: "confirm_transport_error", trigger };
  }
}

// ---------------------------------------------------------------------------
// encryptAndSend (A1 `MessageFlows`)
// ---------------------------------------------------------------------------

/**
 * Encrypt (or reuse the stored bytes for `key`) and POST to a protected
 * channel. Resolves with the delivered server row (`raw`, for the SDK's
 * `getOrCreate(row, true)` + `noteOwnMessage`); rejects with a
 * `TextFlowFailure`. The stored entry is deleted on delivery or a
 * definitive refusal and KEPT whenever the outcome is still unknown.
 *
 * S3: `files` are the send's files, uploaded and attached. A stored entry is
 * re-sent as stored, its blob ids included, whatever is passed; an empty
 * `files` says the message has files only a stored entry can still send. A
 * message may be files alone (`text` empty).
 *
 * `opts.signal` stops the send: nothing is encrypted, uploaded, released or
 * posted after it fires. With nothing posted, or only posts known not stored,
 * it rejects `send_stopped` and leaves no entry. An abort after a post whose
 * outcome is unknown is too late: the send is confirmed by refetch and ends
 * as it would without the abort, except that it is never posted again.
 */
export async function encryptAndSend(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  text: string,
  replies: string[],
  silent: boolean,
  key: string,
  files?: ProtectedSendFiles,
  opts?: ProtectedSendOptions,
): Promise<ProtectedSendOutcome> {
  const k = sendStoreKey(port.selfUserId, channelId, key);
  const never = new AbortController().signal;
  const aborted = (): boolean => opts?.signal?.aborted === true;
  const check = () => {
    if (aborted()) throw SEND_STOPPED;
  };
  const stored = readEntry(port, k);
  let entry = stored.entry;
  // A stored entry means an earlier attempt never resolved: unknown.
  let priorUnknown = entry !== null;
  let sent = files ?? NO_FILES;
  if (entry === null) {
    check();
    const held = rateLimitLeft(port, channelId);
    if (held !== null && held.ms > RETRY_AFTER_MAX_MS) {
      throw rateLimitedFailure(held.type, held.ms);
    }
    sent = checkSend(text, files, stored.lostFiles);
    try {
      entry = await encrypt(ops, port, channelId, text, replies, sent, check);
      check();
    } catch (e) {
      throw aborted() ? SEND_STOPPED : e; // never stored, never posted
    }
    saveEntry(port, k, entry);
  }
  let resecureRetried = false;
  let filesRetried = false;
  let claimMissed = false;
  let failures = 0;
  let posts = 0;
  let pages = 0;
  let lastBody: unknown = null;

  const current = (): StoredSend => entry as StoredSend;
  const notMember = () => {
    if (isNotMember(lastBody)) {
      (ops as Partial<SendOps>).sendNotMember?.(channelId);
    }
  };
  /** Find a possibly delivered send; it is not posted again. */
  const confirmNow = (): Promise<SendAnswer> => {
    const after = confirmAfterId(current().nonce) as string;
    return confirmPage(port, channelId, POSSIBLY_DELIVERED, after, null);
  };
  /** Aborted before a post: with one of unknown outcome, it is too late. */
  const stop = async (): Promise<SendAnswer> => {
    if (priorUnknown) return confirmNow();
    deleteEntry(port, k);
    notMember();
    throw SEND_STOPPED;
  };
  const pause = async (ms: number, until: AbortSignal) => {
    try {
      await port.sleep(ms, until);
    } catch {
      if (until.aborted) return;
      throw TRANSPORT; // disposed; the entry stays for the next attempt
    }
  };
  /**
   * A POST the manager refused was not made, so nothing new is known of the
   * send: bytes that may have been delivered stay stored. Any other are
   * dropped and their files released, and a later try encrypts anew.
   */
  const heldBack = async (refusal: TextFlowFailure): Promise<SendAnswer> => {
    if (priorUnknown) {
      throw { ...refusal, inDoubt: true } satisfies HeldInDoubt;
    }
    deleteEntry(port, k);
    if (await foundBound(port, channelId, current())) return confirmBound();
    throw aborted() ? SEND_STOPPED : refusal;
  };
  /** The manager's answer, or null as soon as the send is stopped. */
  const refusalNow = async (): Promise<TextFlowFailure | null> => {
    const ask = (ops as Partial<SendOps>).postRefusal?.(channelId);
    const signal = opts?.signal;
    if (ask === undefined || signal === undefined) return (await ask) ?? null;
    let stopped: () => void = () => undefined;
    const stopping = new Promise<null>((r) => (stopped = () => r(null)));
    signal.addEventListener("abort", stopped);
    try {
      return await Promise.race([ask, stopping]);
    } finally {
      signal.removeEventListener("abort", stopped);
    }
  };
  /** POST the entry after `delayMs`, and not before a 429's wait is over. */
  const post = async (delayMs = 0): Promise<SendAnswer> => {
    let ms = delayMs;
    let waited = 0;
    let asked = false;
    for (;;) {
      if (aborted()) return stop();
      const held = rateLimitLeft(port, channelId);
      if (held !== null && held.until > waited) {
        if (held.ms > RETRY_AFTER_MAX_MS) {
          if (priorUnknown) throw TRANSPORT; // not now; the entry stays
          const { status, body } = rateLimited(held.type, held.ms);
          lastBody = body;
          posts++; // the budget bounds this answer too
          return {
            kind: "response",
            response: { status, body, resetAfterMs: null },
          };
        }
        waited = held.until;
        ms = Math.max(ms, held.ms);
      }
      if (ms <= 0) {
        if (asked) break;
        // Asked after the last wait, and what came meanwhile is looked at
        const refusal = await refusalNow();
        asked = true;
        if (refusal && !aborted()) return heldBack(refusal);
        continue;
      }
      await pause(ms, opts?.signal ?? never);
      ms = 0;
      asked = false;
    }
    posts++;
    try {
      const response: TextApiResponse = await port.api(
        "POST",
        `/channels/${channelId}/messages`,
        sendBody(current(), silent),
      );
      lastBody = response.body;
      noteRateLimit(port, channelId, response);
      if (!priorUnknown && bodyType(lastBody) === "ProtectedBlobInvalid") {
        claimMissed = true;
      }
      return { kind: "response", response };
    } catch {
      return { kind: "transport_error" };
    }
  };
  /** Re-send the SAME bytes after `ms`, within this call's budget. */
  const resend = async (ms: number): Promise<SendAnswer> => {
    failures++;
    if (aborted()) return stop();
    if (posts >= SEND_ATTEMPTS_PER_CALL) throw TRANSPORT;
    return post(ms);
  };
  /** Native holds a message under this cid: find it, never send again. */
  const confirmBound = (): Promise<SendAnswer> => {
    priorUnknown = true;
    saveEntry(port, k, current()); // as long as it is not found
    return confirmNow();
  };
  /** A new envelope replaces the entry; every answer so far was received. */
  const replaceEntry = (next: StoredSend): Promise<SendAnswer> => {
    entry = next;
    saveEntry(port, k, next);
    priorUnknown = false;
    claimMissed = false;
    failures = 0;
    return post();
  };

  let answer = await post();
  for (;;) {
    const ctx: SendContext = {
      selfUserId: port.selfUserId,
      channelId,
      cid: current().nonce,
      encrypted: current().encrypted,
      blobIds: current().blobIds,
      priorUnknown,
      resecureRetried,
      filesRetried,
      claimMissed,
      failures,
    };
    const action = classifySendAnswer(answer, ctx);
    switch (action.kind) {
      case "delivered": {
        const outcome = outcomeOf(action.raw, ctx);
        if (outcome !== null) {
          deleteEntry(port, k);
          return outcome;
        }
        // A 2xx we cannot read: the row exists but is unknown to us.
        priorUnknown = true;
        answer = await resend(publishBackoffMs(failures));
        continue;
      }
      case "unknown":
        priorUnknown = true;
        answer = await resend(action.delayMs);
        continue;
      case "retry_same":
        answer = await resend(action.delayMs);
        continue;
      case "confirm":
        if (pages++ >= CONFIRM_PAGES_PER_CALL) throw TRANSPORT;
        answer = await confirmPage(
          port,
          channelId,
          action.trigger,
          action.after,
          action.before,
        );
        continue;
      case "confirm_later": {
        failures++;
        if (pages++ >= CONFIRM_PAGES_PER_CALL) throw TRANSPORT;
        await pause(action.delayMs, never);
        const after = confirmAfterId(current().nonce) as string;
        answer = await confirmPage(
          port,
          channelId,
          action.trigger,
          after,
          null,
        );
        continue;
      }
      case "resecure_retry": {
        // The earlier attempt is KNOWN to have failed: give its files back,
        // refresh (catch up / commit the pending Remove), then ONE
        // re-encrypt under a new cid.
        resecureRetried = true;
        let next: StoredSend | null = null;
        try {
          const failed = serverFailure(
            409,
            "ProtectedChannelResecuring",
            lastBody,
          );
          const cid = current().nonce;
          check();
          const back =
            current().blobIds.length === 0
              ? sent
              : await takeBackFiles(port, channelId, cid, sent, failed);
          if (back !== null) {
            check();
            await ops.refresh(channelId, "resecuring");
            next = await encrypt(
              ops,
              port,
              channelId,
              text,
              replies,
              back,
              check,
            );
            check();
          }
        } catch (e) {
          deleteEntry(port, k);
          throw toFailure(aborted() ? SEND_STOPPED : e);
        }
        answer = await (next === null ? confirmBound() : replaceEntry(next));
        continue;
      }
      case "files_retry": {
        // Nothing was stored and the cid is used up, so its entry goes at
        // once: a re-send of it would be answered `DuplicateNonce`.
        filesRetried = true;
        deleteEntry(port, k);
        if (action.clientDefect) {
          port.log("error", "[protected] used-up cid sent again", {
            channelId,
          });
        }
        let next: StoredSend | null = null;
        try {
          const cid = current().nonce;
          check();
          const back = await takeBackFiles(
            port,
            channelId,
            cid,
            sent,
            FILES_REFUSED,
          );
          if (back !== null) {
            check();
            sent = await uploadFilesAgain(port, channelId, back, opts?.signal);
            next = await encrypt(
              ops,
              port,
              channelId,
              text,
              replies,
              sent,
              check,
            );
            check();
          }
        } catch (e) {
          deleteEntry(port, k);
          throw toFailure(aborted() ? SEND_STOPPED : e);
        }
        answer = await (next === null ? confirmBound() : replaceEntry(next));
        continue;
      }
      case "rate_limited":
      case "refused": {
        if (action.kind === "refused" && action.clientDefect) {
          port.log("error", "[protected] protected send field refused", {
            channelId,
            type: action.type,
          });
        }
        deleteEntry(port, k);
        if (aborted()) {
          answer = await stop();
          continue;
        }
        // Nothing was stored: its files may go into another send.
        if (await foundBound(port, channelId, current())) {
          answer = await confirmBound();
          continue;
        }
        throw action.kind === "rate_limited"
          ? rateLimitedFailure(action.type, action.waitMs)
          : serverFailure(action.status, action.type, lastBody);
      }
      case "unresolved":
        // Not the server's answer, and the row is not there: still unknown,
        // so the entry and its files stay for a retry with the same key.
        port.log("warn", "[protected] send unresolved", { channelId });
        throw TRANSPORT;
      case "maybe_unsent":
        // Possibly delivered but not visible: never sent again here, and its
        // files stay with it (never released after a lost answer).
        deleteEntry(port, k);
        notMember();
        throw clientFailure("maybe_unsent");
    }
  }
}

// ---------------------------------------------------------------------------
// Decrypt (D22)
// ---------------------------------------------------------------------------

/**
 * D17 message mapping (A2), with the one catch-up already spent and no
 * history walk left to run: the row's final marker. Delegates to the shield:
 * `unsupported_envelope_version` is the grey `unsupported_version` (OR-19,
 * `v` never shown), never `error`/`malformed`.
 *
 * S4: the shield answers `sent_before_join` for every `unknown_epoch` below
 * `current`, as the line a row may show while the walk can still open it.
 * As a final state that line is kept only when the epoch is below the oldest
 * one this device holds. A key missing inside the held run, or with nothing
 * readable about the run, was not "sent before this device joined": that
 * row is the red `decrypt_failed`.
 */
export function markerForError(err: unknown): ProtectedMarkerKind {
  const ui = protectedNoticeForError(err, { op: "message", catchUpDone: true });
  if (ui.kind !== "marker") return "error";
  if (ui.marker === "sent_before_join" && !belowHeldRun(nativeErrorOf(err))) {
    return "decrypt_failed";
  }
  return ui.marker;
}

const marker = (kind: ProtectedMarkerKind): ProtectedMessageView => ({
  status: "marker",
  kind,
});

/**
 * The `ok` view this module builds. `files` (S3) are the message's files as
 * the decrypt reported them, absent when there are none; `filesUnsupported`
 * counts those this build cannot open (`failed` / `unsupported`, grey).
 */
export type ProtectedOkView = Extract<
  ProtectedMessageView,
  { status: "ok" }
> & {
  filesUnsupported: number;
};

const isCount = (v: unknown): boolean =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** `unknown_epoch` names an epoch below the oldest one this device holds. */
function belowHeldRun(err: Record<string, unknown> | null): boolean {
  return (
    err !== null &&
    isCount(err.epoch) &&
    isCount(err.oldest_held) &&
    (err.epoch as number) < (err.oldest_held as number)
  );
}

/**
 * `unknown_epoch` for a group this device holds no epoch of and was not
 * removed from: native sends `oldest_held: null` and `current: -1`.
 */
function neverHeld(err: Record<string, unknown> | null): boolean {
  return (
    err !== null &&
    err.type === "unknown_epoch" &&
    err.removed_self !== true &&
    isCount(err.epoch) &&
    err.oldest_held === null &&
    err.current === -1
  );
}

/**
 * The marker of a row whose key is still missing after the history walk
 * ended. A group this device never held anything of is a predecessor it
 * joined after, so its rows are "sent before this device joined"; the rest
 * is `markerForError`.
 */
function markerAfterWalk(e: unknown): ProtectedMarkerKind {
  return neverHeld(nativeErrorOf(e)) ? "sent_before_join" : markerForError(e);
}

/** Native `FileMeta` (mls/text/types.rs); `fail_reason` absent or a string. */
function isFileMeta(f: unknown): f is FileMeta {
  return (
    isRecord(f) &&
    isCount(f.idx) &&
    typeof f.name === "string" &&
    typeof f.mime === "string" &&
    isCount(f.size) &&
    typeof f.state === "string" &&
    (f.fail_reason === undefined || typeof f.fail_reason === "string")
  );
}

/** A copy with the known fields only. */
function copyMeta(f: FileMeta): FileMeta {
  const { idx, name, mime, size, state } = f;
  const out: FileMeta = { idx, name, mime, size, state };
  if (f.fail_reason !== undefined) out.fail_reason = f.fail_reason;
  return out;
}

const unsupportedFiles = (files: readonly FileMeta[]): number =>
  files.filter((f) => f.state === "failed" && f.fail_reason === "unsupported")
    .length;

/** The view with another file list (none = no `files` key). */
export function withFiles<V extends ProtectedMessageView>(
  view: V,
  files: readonly FileMeta[],
): V {
  if (view.status !== "ok" || (files.length === 0 && !view.files)) return view;
  const next = { ...view, filesUnsupported: unsupportedFiles(files), files };
  if (files.length === 0) delete (next as { files?: unknown }).files;
  return next;
}

// ---------------------------------------------------------------------------
// S3: the current state of each file
// ---------------------------------------------------------------------------

/** Messages whose file states are kept (the manager keeps as many views). */
const FILE_STATES_MAX = 5_000;

/** When (store order) the native decrypt of an ok view was asked. */
const decryptAskedAt = new WeakMap<object, number>();

/** One key of a blob list (ids hold no comma). */
export const blobListKey = (ids: readonly string[] | undefined): string =>
  (ids ?? []).join(",");

interface FileSlot {
  meta: FileMeta;
  /** The blob list of the decrypt the file was last set by. */
  under: string;
  /** Store order of the last fetch result; 0 = none. */
  fetchedAt: number;
}

/**
 * The state of every file of the decrypted messages, by channel, message and
 * position. A decrypt result sets a message's files; a fetch result replaces
 * one file's state. Nothing else does (never `_meta`). Kept apart from the
 * views, so a cached view shown again never undoes a fetch.
 */
export class ProtectedFileStates {
  readonly #messages = new Map<string, Map<number, FileSlot>>();
  readonly #listeners = new Map<string, Set<() => void>>();
  #clock = 0;
  #recheck: ((channelId: string, messageId: string) => void) | null = null;

  #key(channelId: string, messageId: string): string {
    return `${channelId}/${messageId}`;
  }

  /** A point in store order: a fetch that ends later is newer. */
  mark(): number {
    return ++this.#clock;
  }

  get(channelId: string, messageId: string, idx: number): FileMeta | undefined {
    return this.#messages.get(this.#key(channelId, messageId))?.get(idx)?.meta;
  }

  /**
   * The files a decrypt reported; returns them as they stand now. Two things
   * outlive a decrypt: a fetch that ended after it was asked, and a `ready`
   * file reported unavailable only because this decrypt ran with another
   * blob list than the one the file became ready under (a late hydrate).
   */
  decrypted(
    channelId: string,
    messageId: string,
    files: readonly FileMeta[],
    blobIds: readonly string[] | undefined,
    askedAt: number,
  ): readonly FileMeta[] {
    const key = this.#key(channelId, messageId);
    const held = this.#messages.get(key);
    const under = blobListKey(blobIds);
    const next = new Map<number, FileSlot>();
    for (const f of files) {
      const slot = held?.get(f.idx);
      const same =
        slot !== undefined &&
        slot.meta.name === f.name &&
        slot.meta.mime === f.mime &&
        slot.meta.size === f.size;
      const keep =
        same &&
        (slot.fetchedAt > askedAt ||
          (slot.meta.state === "ready" &&
            slot.under !== under &&
            f.state === "failed" &&
            f.fail_reason === "unavailable"));
      next.set(f.idx, keep ? slot : { meta: copyMeta(f), under, fetchedAt: 0 });
    }
    this.#messages.delete(key);
    if (next.size > 0) this.#messages.set(key, next);
    if (this.#messages.size > FILE_STATES_MAX) {
      const oldest = this.#messages.keys().next().value;
      if (oldest !== undefined) this.#messages.delete(oldest);
    }
    if (held !== undefined || next.size > 0) this.#emit(key);
    return [...next.values()].map((slot) => slot.meta);
  }

  /**
   * What `fetchProtectedAttachment` resolved with: the file's state after the
   * fetch. Only the state is taken; a message or a file no decrypt reported
   * is ignored.
   */
  fetched(channelId: string, messageId: string, meta: FileMeta): void {
    if (!isFileMeta(meta)) return;
    const key = this.#key(channelId, messageId);
    const slot = this.#messages.get(key)?.get(meta.idx);
    if (slot === undefined) return;
    const { idx, name, mime, size } = slot.meta;
    const { state, fail_reason } = meta;
    slot.meta = copyMeta({ idx, name, mime, size, state, fail_reason });
    slot.fetchedAt = this.mark();
    this.#emit(key);
  }

  /** `fn` after any file of the message changed; returns the unsubscribe. */
  subscribe(channelId: string, messageId: string, fn: () => void): () => void {
    const key = this.#key(channelId, messageId);
    let set = this.#listeners.get(key);
    if (set === undefined) this.#listeners.set(key, (set = new Set()));
    const mine = set;
    mine.add(fn);
    return () => {
      mine.delete(fn);
      if (mine.size === 0 && this.#listeners.get(key) === mine) {
        this.#listeners.delete(key);
      }
    };
  }

  /** Ask the manager for one more decrypt of the message's files. */
  recheck(channelId: string, messageId: string): void {
    this.#recheck?.(channelId, messageId);
  }

  /** The manager's side of `recheck`; returns the unbind. */
  bindRecheck(fn: (channelId: string, messageId: string) => void): () => void {
    this.#recheck = fn;
    return () => {
      if (this.#recheck === fn) this.#recheck = null;
    };
  }

  forget(messageId: string): void {
    for (const key of [...this.#messages.keys()]) {
      if (!key.endsWith(`/${messageId}`)) continue;
      this.#messages.delete(key);
      this.#emit(key);
    }
  }

  clear(): void {
    const keys = [...this.#messages.keys()];
    this.#messages.clear();
    for (const key of keys) this.#emit(key);
  }

  #emit(key: string): void {
    for (const fn of [...(this.#listeners.get(key) ?? [])]) {
      try {
        fn();
      } catch {
        // one reader must not keep the others from re-reading
      }
    }
  }
}

export const protectedFileStates = new ProtectedFileStates();

/** When the decrypt behind `view` was asked; a view made elsewhere is new. */
export function viewAskedAt(view: ProtectedMessageView): number {
  return decryptAskedAt.get(view) ?? Infinity;
}

// ---------------------------------------------------------------------------
// S4: history ports and the row policy (design 9.5)
// ---------------------------------------------------------------------------

/**
 * What `requestWalk` answers: `imported` (the walk ended and brought keys,
 * retry the decrypt), `floor` (the walk ended without this epoch),
 * `retry_later` (it could not run or finish now; the row stays pending).
 */
export type WalkAnswer = "imported" | "floor" | "retry_later";

/**
 * The S4 members the manager adds beside `GroupOps`. The four lookups are
 * read-only and cost no native call per row. Every one of them is needed
 * for a row without `encrypted` to be anything but the red marker.
 */
export interface HistoryOps {
  /** The local pin's history record (`ProtectedPinSet.historyOf`). */
  pinHistory(channelId: string): { boundary: string; wiped: boolean } | null;
  /** The manager's copy of native `e2ee_text_state`; null until loaded. */
  nativeState(channelId: string): TextChannelState | null;
  /** The last seat list verify failure of the channel; null when none. */
  seatListError(channelId: string): string | null;
  /**
   * The SDK's session view of the pre-protect rows:
   * `client.protectedHistory.isConflicted` / `isWiped`. Either one turns
   * every row without `encrypted` red, whatever native says.
   */
  preHistoryState(channelId: string): { conflicted: boolean; wiped: boolean };
  /** The epoch's keys came from this session's history walk. */
  epochFromWalk(groupId: string, epoch: number): boolean;
  /**
   * True only when the manager KNOWS the group is a predecessor of the
   * channel's group (it followed the chain itself). Optional even with the
   * rest present: without it only the group of `history_floor` counts.
   */
  knownPredecessor?(channelId: string, groupId: string): boolean;
  /** Run (or join) the history walk for a missing epoch. */
  requestWalk(
    channelId: string,
    groupId: string,
    epoch: number,
  ): Promise<WalkAnswer>;
}

/** `GroupOps` plus whatever of `HistoryOps` the caller has. */
export type RowOps = GroupOps & Partial<HistoryOps>;

/**
 * One `decryptHistory` batch. Rows of the batch that miss the same epoch
 * share one walk request and its answer.
 */
export interface WalkBatch {
  readonly answers: Map<string, Promise<WalkOutcome>>;
}

export function newWalkBatch(): WalkBatch {
  return { answers: new Map() };
}

/** What the policy reads for a row without `encrypted`. */
export interface PlainRowInput {
  /** Message id (a ULID). */
  id: string;
  pin: { boundary: string; wiped: boolean } | null;
  native: TextChannelState | null;
  seatListError: string | null;
  conflicted: boolean;
  wiped: boolean;
}

export type PlainRowDecision = "plain" | "checking" | "red";

/**
 * Read the policy inputs of a row without `encrypted`. Null when a lookup
 * is missing, throws or answers something unreadable: the row is then red.
 */
export function plainRowInput(
  ops: RowOps,
  channelId: string,
  id: string,
): PlainRowInput | null {
  if (
    typeof ops.pinHistory !== "function" ||
    typeof ops.nativeState !== "function" ||
    typeof ops.seatListError !== "function" ||
    typeof ops.preHistoryState !== "function"
  ) {
    return null;
  }
  try {
    const pin: unknown = ops.pinHistory(channelId);
    const native: unknown = ops.nativeState(channelId);
    const seatListError: unknown = ops.seatListError(channelId);
    const pre: unknown = ops.preHistoryState(channelId);
    if (
      pin !== null &&
      !(
        isRecord(pin) &&
        typeof pin.boundary === "string" &&
        typeof pin.wiped === "boolean"
      )
    ) {
      return null;
    }
    if (native !== null && !isRecord(native)) return null;
    if (seatListError !== null && typeof seatListError !== "string") {
      return null;
    }
    if (
      !isRecord(pre) ||
      typeof pre.conflicted !== "boolean" ||
      typeof pre.wiped !== "boolean"
    ) {
      return null;
    }
    return {
      id,
      pin: pin === null ? null : { boundary: pin.boundary, wiped: pin.wiped },
      native: native as TextChannelState | null,
      seatListError,
      conflicted: pre.conflicted,
      wiped: pre.wiped,
    } as PlainRowInput;
  } catch {
    return null;
  }
}

/**
 * Design 9.5 for a row without `encrypted`. `plain` is the row policy's
 * arm 3 over `nativeHistoryInput` and nothing else. A channel whose reveal
 * conflicted or whose pre-protect rows the server says were wiped is red
 * before the policy is asked, also while the state is still loading.
 */
export function decidePlainRow(i: PlainRowInput | null): PlainRowDecision {
  if (i === null) return "red";
  if (i.conflicted !== false || i.wiped !== false) return "red";
  try {
    const result = rowPolicy({
      hasEncrypted: false,
      id: i.id,
      pin: i.pin,
      native: nativeHistoryInput(i.native, { seatListError: i.seatListError }),
    });
    switch (result.kind) {
      case "plain":
        return "plain";
      case "checking":
        return "checking";
      case "red":
        return "red";
      // an encrypted row's arm for a row known to carry none: refuse
      case "decrypt":
        return "red";
      default: {
        const _x: never = result;
        return "red";
      }
    }
  } catch {
    return "red";
  }
}

/**
 * Whether a `plain` row carries the caption that this device could not check
 * the date messages were shared from. Asked of a row `decidePlainRow` let
 * through; it decides no colour.
 */
function plainDateUnchecked(i: PlainRowInput | null): boolean {
  return i?.native?.boundary_unchecked === true;
}

/** An encrypted row's id is at or below the verified boundary. */
function belowBoundaryFrom(
  native: TextChannelState | null,
  seatListError: string | null,
  id: string,
): boolean {
  try {
    const result = rowPolicy({
      hasEncrypted: true,
      id,
      pin: null,
      native: nativeHistoryInput(native, { seatListError }),
    });
    return result.kind === "decrypt" && result.belowBoundary === true;
  } catch {
    return false;
  }
}

function belowBoundaryOf(ops: RowOps, row: ProtectedMessageRow): boolean {
  if (
    typeof ops.nativeState !== "function" ||
    typeof ops.seatListError !== "function"
  ) {
    return false;
  }
  try {
    const native: unknown = ops.nativeState(row.channelId);
    const seatListError: unknown = ops.seatListError(row.channelId);
    if (native !== null && !isRecord(native)) return false;
    if (seatListError !== null && typeof seatListError !== "string") {
      return false;
    }
    return belowBoundaryFrom(
      native as TextChannelState | null,
      seatListError,
      row.id,
    );
  } catch {
    return false;
  }
}

/**
 * Whether a cached view has to be computed again (through `decryptRow`)
 * now that the native state, the pin or the SDK's pre-protect state
 * changed. `input` is `plainRowInput` of the SAME row, read now.
 *
 * - `checking`: as soon as the decision is `plain` or red;
 * - `plain`: as soon as it is anything else (a wipe, a conflict, a state
 *   that is no longer verified), or its caption changed;
 * - the red `unencrypted_row`: only when the decision is `plain`, which the
 *   policy gives from a verified state alone; it never goes back to
 *   `checking`;
 * - `ok`: when the row turns out to sit at or below the boundary and the
 *   view does not say so yet (the note is only ever added);
 * - anything else: never.
 */
export function redecide(
  view: ProtectedMessageView,
  input: PlainRowInput | null,
): boolean {
  switch (view.status) {
    case "checking":
      return decidePlainRow(input) !== "checking";
    case "plain":
      return (
        decidePlainRow(input) !== "plain" ||
        (view.dateUnchecked === true) !== plainDateUnchecked(input)
      );
    case "marker":
      return (
        view.kind === "unencrypted_row" && decidePlainRow(input) === "plain"
      );
    case "ok":
      return (
        view.belowBoundary !== true &&
        input !== null &&
        belowBoundaryFrom(input.native, input.seatListError, input.id)
      );
    default:
      return false;
  }
}

/** The notes under an `ok` view, in display order (shield `rowNotes`). */
export function okViewNotes(
  view: Extract<ProtectedMessageView, { status: "ok" }>,
): RowNote[] {
  return rowNotes(
    {
      sender_verified: view.senderVerified === true,
      timing_unverified: view.timingUnverified === true,
    },
    {
      belowBoundary: view.belowBoundary === true,
      fromHistory: view.historySender === true,
    },
  );
}

/** The decrypted epoch's keys came from this session's history walk. */
function fromWalkOf(ops: RowOps, d: TextDecrypted): boolean {
  if (typeof ops.epochFromWalk !== "function") return false;
  if (typeof d.group_id !== "string" || !isCount(d.epoch)) return false;
  try {
    return ops.epochFromWalk(d.group_id, d.epoch) === true;
  } catch {
    return false;
  }
}

/**
 * Native's result, checked against the row. `files` is always serialized
 * (876c034): absent, not an array or any element not FileMeta-shaped is a
 * mismatch, never dropped to a count of 0. So is a position named twice.
 *
 * S4: `timing_unverified` is absent from an older shell, so only a literal
 * true counts. `historySender` follows the shield's rule for the
 * "(history)" sender note: the epoch came from this session's walk, or
 * native says the timing is unverified.
 */
function okView(
  row: ProtectedMessageRow,
  d: TextDecrypted,
  ctx: { belowBoundary: boolean; fromWalk: boolean },
): ProtectedOkView | null {
  if (
    !isRecord(d) ||
    d.message_id !== row.id ||
    d.channel_id !== row.channelId ||
    d.author_user_id !== row.authorId ||
    d.cid !== row.nonce ||
    typeof d.text !== "string" ||
    !Array.isArray(d.replies) ||
    !d.replies.every((r) => typeof r === "string") ||
    !Array.isArray(d.files) ||
    !d.files.every((f) => isFileMeta(f)) ||
    new Set(d.files.map((f) => f.idx)).size !== d.files.length
  ) {
    return null;
  }
  const files = d.files.map(copyMeta);
  const timingUnverified = d.timing_unverified === true;
  const view: ProtectedOkView = {
    status: "ok",
    text: d.text,
    replies: [...d.replies],
    senderVerified: d.sender_verified === true,
    tsSkew: d.ts_skew === true,
    cid: d.cid,
    filesUnsupported: unsupportedFiles(files),
    timingUnverified,
    belowBoundary: ctx.belowBoundary === true,
    historySender: ctx.fromWalk === true || timingUnverified,
  };
  if (files.length > 0) view.files = files;
  return view;
}

function aheadOfCurrent(err: Record<string, unknown>): boolean {
  return (
    typeof err.epoch === "number" &&
    typeof err.current === "number" &&
    typeof err.group_id === "string" &&
    err.epoch > err.current
  );
}

/**
 * The channel as `walkTrigger` wants it. Without a loaded state nothing is
 * known about the group, which leaves only the routes that need no group.
 * A predecessor is the group of the native `history_floor` when that is not
 * the channel's own group, or one the manager vouches for; never a group
 * taken from the row alone.
 */
function groupViewOf(
  ops: RowOps,
  row: ProtectedMessageRow,
  err: Record<string, unknown>,
): WalkGroupView {
  const rowEpoch =
    row.encrypted !== null && isCount(row.encrypted.epoch)
      ? row.encrypted.epoch
      : null;
  const unknown: WalkGroupView = {
    state: "",
    verdict: "",
    groupId: null,
    epoch: null,
    predecessor: false,
    rowEpoch,
  };
  if (typeof ops.nativeState !== "function") return unknown;
  try {
    const n: unknown = ops.nativeState(row.channelId);
    if (!isRecord(n)) return unknown;
    const groupId = typeof n.group_id === "string" ? n.group_id : null;
    const errGroup = err.group_id;
    let predecessor = false;
    if (typeof errGroup === "string" && errGroup !== groupId) {
      const floor = n.history_floor;
      predecessor =
        (isRecord(floor) && floor.group_id === errGroup) ||
        (typeof ops.knownPredecessor === "function" &&
          ops.knownPredecessor(row.channelId, errGroup) === true);
    }
    return {
      state: typeof n.state === "string" ? n.state : "",
      verdict: typeof n.verdict === "string" ? n.verdict : "",
      groupId,
      epoch: isCount(n.epoch) ? (n.epoch as number) : null,
      predecessor,
      rowEpoch,
    };
  } catch {
    return unknown;
  }
}

/**
 * Ask for the history walk of one missing epoch. A request already in
 * flight for the same channel, group and epoch is joined, and inside a
 * batch the first answer serves every later row. Never rejects.
 */
function requestWalkOnce(
  ops: RowOps,
  port: ProtectedTextPort,
  channelId: string,
  groupId: string,
  epoch: number,
  batch: WalkBatch | null,
): Promise<WalkOutcome> {
  const key = `${channelId}:${groupId}:${epoch}`;
  let flying = walksInFlight.get(ops);
  if (flying === undefined) {
    flying = new Map();
    walksInFlight.set(ops, flying);
  }
  const prior = batch?.answers.get(key) ?? flying.get(key);
  if (prior !== undefined) return prior;
  const mine = flying;
  const p = (async (): Promise<WalkOutcome> => {
    try {
      const answer: unknown = await (ops as HistoryOps).requestWalk(
        channelId,
        groupId,
        epoch,
      );
      if (
        answer === "imported" ||
        answer === "floor" ||
        answer === "retry_later"
      ) {
        return answer;
      }
    } catch {
      // logged below with the unreadable answers
    }
    port.log("error", "[protected] history walk request failed", {
      channelId,
    });
    return "failed";
  })().finally(() => mine.delete(key));
  flying.set(key, p);
  batch?.answers.set(key, p);
  return p;
}

async function decryptOnce(
  ops: RowOps,
  port: ProtectedTextPort,
  row: ProtectedMessageRow,
  live: boolean,
  batch: WalkBatch | null,
): Promise<ProtectedMessageView> {
  const ids = { messageId: row.id, channelId: row.channelId };
  // Design 3.9 step 1 and 9.5: never a native call, never the server's
  // content. Only the row policy lets such a row be anything but red.
  if (row.encrypted === null) {
    const input = plainRowInput(ops, row.channelId, row.id);
    const decision = decidePlainRow(input);
    if (decision === "plain") {
      return plainDateUnchecked(input)
        ? { status: "plain", dateUnchecked: true }
        : { status: "plain" };
    }
    if (decision === "checking") return { status: "checking" };
    return marker("unencrypted_row");
  }
  if (row.nonce === null) return marker("malformed");
  const args = {
    channelId: row.channelId,
    messageId: row.id,
    authorUserId: row.authorId,
    nonce: row.nonce,
    encrypted: row.encrypted,
    live,
    blobIds: [...(row.blobIds ?? [])],
  };
  const attempt = async (): Promise<ProtectedMessageView> => {
    const askedAt = protectedFileStates.mark();
    const d = await port.invoke("e2ee_text_decrypt", args);
    const view = okView(row, d, {
      belowBoundary: belowBoundaryOf(ops, row),
      fromWalk: fromWalkOf(ops, d),
    });
    if (view !== null) {
      decryptAskedAt.set(view, askedAt);
      return view;
    }
    port.log("error", "[protected] decrypt result mismatch", ids);
    return marker("error");
  };
  const failed = (e: unknown, kind: ProtectedMarkerKind) => {
    port.log("warn", "[protected] decrypt failed", { ...ids, tag: tagOf(e) });
    return marker(kind);
  };
  try {
    return await attempt();
  } catch (e) {
    const err = nativeErrorOf(e);
    const trigger =
      err === null
        ? null
        : walkTrigger(
            err as unknown as NativeError,
            groupViewOf(ops, row, err),
          );
    // Sent after this device was removed: no key will ever come. No walk,
    // no catch-up, no retry.
    if (trigger?.kind === "removed_self") return failed(e, "removed_self");
    if (trigger?.kind === "walk" && typeof ops.requestWalk === "function") {
      // One request per row per call, and at most one retry after it.
      const answer = await requestWalkOnce(
        ops,
        port,
        row.channelId,
        trigger.groupId,
        trigger.missingEpoch,
        batch,
      );
      switch (answer) {
        case "retry_later":
          // Decided by a later walk result, so not a marker yet.
          return { status: "pending" };
        case "imported":
          try {
            return await attempt();
          } catch (e2) {
            return failed(e2, markerAfterWalk(e2));
          }
        case "floor":
          return failed(e, markerAfterWalk(e));
        default:
          return failed(e, "error");
      }
    }
    if (err?.type === "unknown_epoch" && aheadOfCurrent(err)) {
      try {
        await ops.catchUp(
          row.channelId,
          err.epoch as number,
          err.group_id as string,
        );
      } catch {
        port.log("warn", "[protected] catch-up for decrypt failed", ids);
        return marker("decrypt_failed");
      }
      try {
        return await attempt();
      } catch (e2) {
        return failed(e2, markerForError(e2));
      }
    }
    return failed(e, markerForError(e));
  }
}

function tagOf(e: unknown): string {
  const t = nativeErrorOf(e)?.type;
  return typeof t === "string" ? t : "unknown";
}

/**
 * Decrypt one protected row into its view. Concurrent calls for the same
 * message id (and the same `live`) share one native decrypt: an own send
 * arrives as the POST answer AND as the live event. `live` is part of the
 * key so a history decrypt never swallows the live-only removed-sender
 * check (design 3.9 step 9), and so is the row's blob list (S3): a row whose
 * list arrived late never gets the answer for the earlier one. Never rejects.
 *
 * `opts.batch` (S4): the `WalkBatch` of the `decryptHistory` call the row
 * belongs to, so its rows share one walk request per missing epoch.
 */
export function decryptRow(
  ops: RowOps,
  port: ProtectedTextPort,
  row: ProtectedMessageRow,
  live: boolean,
  opts?: { batch?: WalkBatch },
): Promise<ProtectedMessageView> {
  const key = `${row.id}:${live ? "live" : "history"}:${blobListKey(row.blobIds)}`;
  const prior = inflight.get(key);
  if (prior !== undefined) return prior;
  const p = decryptOnce(ops, port, row, live, opts?.batch ?? null)
    .catch(() => marker("error"))
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Test hook: forget in-memory state (never called by the app). */
export function _resetMessageFlowsForTest(): void {
  memo.clear();
  holds.clear();
  inflight.clear();
  walksInFlight = new WeakMap();
  protectedFileStates.clear();
}
