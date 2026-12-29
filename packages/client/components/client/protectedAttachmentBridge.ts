/**
 * Protected channel files (S3): the bridge logic that needs no Solid, native
 * bridge or stoat.js, so `node --test` can load it. `e2ee.ts` supplies the
 * native calls and the fetch; the rules live here:
 *
 * - every upload and fetch answer becomes one typed failure (design 7.7.14);
 * - an upload re-sends the SAME encrypted bytes (once after
 *   `ProtectedBlobInvalid`, a bounded number of times after a lost answer)
 *   and is never encrypted again here: nothing in this file can encrypt;
 * - a 429 is never retried, and nothing is sent before its `retry_after`;
 * - a fetch buffers at most the signed file's ciphertext length; a longer
 *   answer, like a 404 or 410, is reported to native as unavailable;
 * - at most two fetches are in flight, one per file, one attempt per call;
 * - nothing is fetched, and no 404 is reported, while the channel's shield is
 *   not `protected` or `grace`: an access miss would cost the file's daily
 *   re-fetches (design 9.2);
 * - nothing is encrypted or uploaded unless `canAttach` says yes here too;
 * - every transfer has an idle limit and a total one.
 *
 * Nothing here holds a key, a file reference or a digest. Failures carry no
 * names, no content and no display copy.
 */
import type { CanAttachResult } from "./protectedAttachmentPolicy.ts";
import type { ShellTransportKind } from "./protectedPlatform.ts";
import type {
  FileMeta,
  NativeError,
  ProtectedSendFiles,
  TextAttachmentCommandArgs,
  TextFlowFailure,
  TransferError,
} from "./protectedTextTypes.ts";
import { parseTransferError } from "./protectedTextTypes.ts";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** One file's plaintext cap in S3a (20 MiB; native enforces it too). */
export const PROTECTED_MAX_PLAINTEXT = 20_971_520;
/** Its AE2A ciphertext length, the server's cap (design 7.7.3 step 7). */
export const PROTECTED_MAX_CIPHERTEXT = 20_971_852;
/** Files in one message (core `MAX_FILES_PER_PROTECTED_MESSAGE`). */
export const PROTECTED_MAX_FILES = 5;
/** Fetches in flight (core `CHANNEL_FETCH_CONCURRENCY`). */
export const PROTECTED_FETCHES_IN_FLIGHT = 2;
/** Uploads in flight; each holds one ciphertext in memory. */
export const PROTECTED_UPLOADS_IN_FLIGHT = 2;
/** Same-bytes re-sends after `ProtectedBlobInvalid`. */
export const PROTECTED_INVALID_RESENDS = 1;
/** Same-bytes re-sends after a lost answer, and the waits before them. */
export const PROTECTED_NETWORK_RESENDS_MS: readonly number[] = [1_000, 4_000];
/** One upload attempt; longer than the server's own 10 min deadline. */
export const PROTECTED_UPLOAD_TIMEOUT_MS = 11 * 60_000;
/** An upload with bytes still to go that sends none for this long is lost. */
export const PROTECTED_UPLOAD_IDLE_MS = 2 * 60_000;
/** One upload with all its re-sends: two full attempts. */
export const PROTECTED_UPLOAD_TOTAL_MS = 2 * PROTECTED_UPLOAD_TIMEOUT_MS;
/** A fetch that gets no byte for this long is a network failure. */
export const PROTECTED_FETCH_IDLE_MS = 60_000;
/** One fetch, request to last byte; as long as the server gives an upload. */
export const PROTECTED_FETCH_TOTAL_MS = 10 * 60_000;
/** The same for a fetch the shell does (its own limit ends it first). */
export const PROTECTED_NATIVE_FETCH_TOTAL_MS = 11 * 60_000;
/** The most of an error answer that is read. */
export const PROTECTED_ERROR_BODY_MAX = 64 * 1024;
/** A 429 that does not say how long. */
export const PROTECTED_DEFAULT_RETRY_MS = 60_000;

const BLOB_LENGTH_HEADER = "x-blob-length";

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/** Why a file operation failed. The UI maps it to copy. */
export type ProtectedAttachmentFailure =
  /** The channel is over its allowance (bytes; null when not given). */
  | { code: "storage_full"; used: number | null; allowance: number | null }
  /** This member is over their share of the allowance. */
  | { code: "share_full"; used: number | null; maxShare: number | null }
  /** `ProtTankFrozen`. */
  | { code: "frozen" }
  /** No access, no channel, no blob (one answer, by design). */
  | { code: "not_found" }
  /**
   * The channel's shield is not `protected` or `grace`: nothing was asked of
   * native or reported to it, nothing counted. Later is fine.
   */
  | { code: "not_ready" }
  /**
   * Never sent again before `retryAfterMs`, whatever asks for it. `daily`: a
   * day's download limit is used up, not the pace of the requests.
   */
  | { code: "rate_limited"; retryAfterMs: number; daily?: true }
  | { code: "feature_disabled"; feature: string | null }
  | { code: "missing_permission"; permission: string | null }
  | { code: "resecuring"; reason: string | null }
  | { code: "too_small" }
  | { code: "too_large"; max: number | null }
  /** `ProtectedBlobInvalid` again, after the one same-bytes re-send. */
  | { code: "blob_invalid" }
  | { code: "not_authenticated" }
  /** The server failed; later is fine (an upload sends the same bytes). */
  | { code: "server"; status: number }
  /** Any other answer; never retried. */
  | { code: "refused"; status: number; type: string | null }
  | { code: "network" }
  | { code: "aborted" }
  /** This shell or this session has no file plane. */
  | { code: "not_available" }
  /** The files do not fit one message. */
  | { code: "budget_exceeded" }
  /** Native has its own transfers in flight; later is fine. */
  | { code: "busy" }
  /** Native fetched this file as often as one day allows. */
  | { code: "refetch_limit" }
  /** The fetched bytes were not the signed file; nothing was kept. */
  | { code: "digest_mismatch" }
  /** Native has no such pending file (e.g. it is `ready` already). */
  | { code: "wrong_state"; state: string | null }
  /**
   * Any other native refusal, by tag. A chunked transfer error carries its
   * parsed reason in `transfer` (absent for every other tag, and for a
   * transfer tag whose reason this build does not know).
   */
  | {
      code: "native";
      type: string;
      field: string | null;
      transfer?: TransferError;
    };

export type ProtectedAttachmentFailureCode = ProtectedAttachmentFailure["code"];

/** What the file routes answer when a day's download limit is used up. */
const DAILY_LIMIT = "InSlowmode";

const isDaily = (body: unknown): boolean =>
  isRecord(body) && body.type === DAILY_LIMIT;

/** The failure as the notice rules read it, where no answer is at hand. */
function flowOf(failure: ProtectedAttachmentFailure): TextFlowFailure {
  switch (failure.code) {
    case "network":
      return { source: "transport" };
    case "rate_limited":
      // the server's own two bodies: a day's limit is typed and in seconds,
      // the rate limiter's is neither
      return failure.daily
        ? {
            source: "server",
            status: 429,
            type: DAILY_LIMIT,
            body: {
              type: DAILY_LIMIT,
              retry_after: Math.ceil(failure.retryAfterMs / 1000),
            },
          }
        : {
            source: "server",
            status: 429,
            type: null,
            body: { retry_after: failure.retryAfterMs },
          };
    case "aborted":
      return { source: "client", reason: "upload_stopped" };
    default:
      return { source: "client", reason: failure.code };
  }
}

/**
 * Every file operation rejects with this; `.message` is never copy.
 * `failure` is the typed code; `flow` is the same failure in the shape
 * `protectedNoticeForError` takes (the answer's own type and body, or the
 * native error as it crossed IPC).
 */
export class ProtectedAttachmentError extends Error {
  readonly failure: ProtectedAttachmentFailure;
  readonly flow: TextFlowFailure;

  constructor(
    failure: ProtectedAttachmentFailure,
    flow: TextFlowFailure = flowOf(failure),
  ) {
    super("ProtectedAttachmentError");
    this.name = "ProtectedAttachmentError";
    this.failure = failure;
    this.flow = flow;
  }

  /** The failure's code. */
  get reason(): ProtectedAttachmentFailureCode {
    return this.failure.code;
  }
}

/** Why a prepare or an upload took nothing. */
export type ProtectedAttachmentRefusedReason =
  /** Not a protected channel: these files never go through this path. */
  | "not_protected"
  /** Pinned as protected here, but the server says otherwise now. */
  | "flag_stripped"
  | "not_available"
  | "too_many"
  // `canAttach`'s own refusals
  | "unverified"
  | "flag_off"
  | "frozen"
  | "not_seated"
  | "capacity"
  | "resecuring"
  /** No `UploadFiles` permission here. */
  | "not_permitted";

/** Refused before any byte was read. Never a reason to send in plaintext. */
export class ProtectedAttachmentRefused extends Error {
  readonly reason: ProtectedAttachmentRefusedReason;

  constructor(reason: ProtectedAttachmentRefusedReason) {
    super("ProtectedAttachmentRefused");
    this.name = "ProtectedAttachmentRefused";
    this.reason = reason;
  }
}

const fail = (failure: ProtectedAttachmentFailure, flow?: TextFlowFailure) =>
  new ProtectedAttachmentError(failure, flow);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const size = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** A rejected native command (or anything else thrown) as one failure. */
export function toAttachmentError(error: unknown): ProtectedAttachmentError {
  if (error instanceof ProtectedAttachmentError) return error;
  const e = isRecord(error) ? error : {};
  if (e.name === "AbortError") return fail({ code: "aborted" });
  // The bridge's own refusal: not capable, or not a listed command.
  if (e.source === "client") return fail({ code: "not_available" });
  const type = str(e.type);
  if (type === null) {
    return fail({ code: "native", type: "unknown", field: null });
  }
  return fail(nativeFailure(type, e), {
    source: "native",
    error: e as unknown as NativeError,
  });
}

function nativeFailure(
  type: string,
  e: Record<string, unknown>,
): ProtectedAttachmentFailure {
  switch (type) {
    case "unavailable":
      return { code: "not_available" };
    case "attachment_budget_exceeded":
      return { code: "budget_exceeded" };
    case "attachment_busy":
      return { code: "busy" };
    case "attachment_refetch_limit":
      return { code: "refetch_limit" };
    case "attachment_digest_mismatch":
      return { code: "digest_mismatch" };
    case "attachment_unavailable":
      return { code: "wrong_state", state: str(e.state) };
    case "transfer_paused":
    case "transfer_failed":
    case "transfer_busy": {
      // An unknown reason stays a plain native refusal (no `transfer`).
      const transfer = parseTransferError(e);
      return transfer === null
        ? { code: "native", type, field: null }
        : { code: "native", type, field: null, transfer };
    }
    default:
      return { code: "native", type, field: str(e.field) };
  }
}

// ---------------------------------------------------------------------------
// Gates (design 9.2)
// ---------------------------------------------------------------------------

/** The shield states a file may be fetched in; anything else is not ready. */
export function fetchAllowedIn(state: string | null | undefined): boolean {
  return state === "protected" || state === "grace";
}

/** What the attach gate asks, at the moment it is asked. */
export interface AttachGate {
  /** `canAttach` over this channel's shield, strip state and advert. */
  decide(): CanAttachResult;
  /** The user's `UploadFiles` permission in the channel. */
  permitted(): boolean;
}

/**
 * The limits files may be prepared and uploaded under, or throws
 * `ProtectedAttachmentRefused`. The composer asks `canAttach` first; this is
 * the same question asked where the bytes move, so a retry, a draft kept from
 * before or any other caller cannot get around it.
 */
export function requireAttach(gate: AttachGate): {
  maxSize: number;
  maxCount: number;
} {
  const d = gate.decide();
  if (!d.ok) throw new ProtectedAttachmentRefused(refusedReason(d.reason));
  if (gate.permitted() !== true) {
    throw new ProtectedAttachmentRefused("not_permitted");
  }
  return { maxSize: d.maxSize, maxCount: d.maxCount };
}

function refusedReason(
  reason: Extract<CanAttachResult, { ok: false }>["reason"],
): ProtectedAttachmentRefusedReason {
  switch (reason) {
    case "flag_stripped":
    case "unverified":
    case "flag_off":
    case "frozen":
    case "not_seated":
    case "capacity":
    case "resecuring":
    case "not_available":
    case "too_many":
      return reason;
    // The device's own answer, or about files this gate does not pass.
    case "capability_missing":
    case "capability_unknown":
    case "empty":
    case "too_big":
    case "storage_full":
    case "share_full":
      return "not_available";
    default: {
      const _exhaustive: never = reason;
      return "not_available";
    }
  }
}

// ---------------------------------------------------------------------------
// Answers (design 7.7.14)
// ---------------------------------------------------------------------------

/** One HTTP answer; `status` 0 means there was none. `body` is parsed JSON. */
export interface BlobAnswer {
  status: number;
  body: unknown;
}

/** JSON of an answer body, or null. */
export function parseBody(text: string | null | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * A 429's wait, in ms. The rate limiter's own body counts in milliseconds,
 * `InSlowmode` in seconds. An unreadable wait is the default, never zero.
 */
export function retryAfterMs(body: unknown): number {
  if (!isRecord(body)) return PROTECTED_DEFAULT_RETRY_MS;
  const n = body.retry_after;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
    return PROTECTED_DEFAULT_RETRY_MS;
  }
  return Math.ceil(isDaily(body) ? n * 1000 : n);
}

const rateLimited = (
  retryAfterMs: number,
  daily: boolean,
): ProtectedAttachmentFailure => ({
  code: "rate_limited",
  retryAfterMs,
  ...(daily ? { daily } : {}),
});

/** The refusals both routes share. Never called for a success. */
export function classifyRefusal(a: BlobAnswer): ProtectedAttachmentFailure {
  const { status } = a;
  const body = isRecord(a.body) ? a.body : {};
  const type = str(body.type);
  if (status === 0) return { code: "network" };
  if (status === 429) {
    return rateLimited(retryAfterMs(a.body), isDaily(a.body));
  }
  switch (type) {
    case "ProtectedStorageFull":
      return {
        code: "storage_full",
        used: size(body.used),
        allowance: size(body.allowance),
      };
    case "ProtectedStorageShareFull":
      return {
        code: "share_full",
        used: size(body.used),
        maxShare: size(body.max_share),
      };
    case "ProtTankFrozen":
      return { code: "frozen" };
    case "FeatureDisabled":
      return { code: "feature_disabled", feature: str(body.feature) };
    case "MissingPermission":
      return { code: "missing_permission", permission: str(body.permission) };
    case "ProtectedChannelResecuring":
      return { code: "resecuring", reason: str(body.reason) };
    case "FileTooSmall":
      return { code: "too_small" };
    case "FileTooLarge":
      return { code: "too_large", max: size(body.max) };
    case "ProtectedBlobInvalid":
      return { code: "blob_invalid" };
    case "NotAuthenticated":
      return { code: "not_authenticated" };
  }
  if (status === 404) return { code: "not_found" };
  if (status === 401) return { code: "not_authenticated" };
  if (status >= 500) return { code: "server", status };
  return { code: "refused", status, type };
}

/** An answer's refusal as the error to throw. */
function refusal(a: BlobAnswer): ProtectedAttachmentError {
  const type = isRecord(a.body) ? str(a.body.type) : null;
  return fail(
    classifyRefusal(a),
    a.status === 0
      ? { source: "transport" }
      : { source: "server", status: a.status, type, body: a.body },
  );
}

// ---------------------------------------------------------------------------
// 429 gate
// ---------------------------------------------------------------------------

/**
 * Holds every later call back until a 429's `retry_after` is over, so no
 * button, retry or second file can send sooner. The request bucket is per
 * user and route; `InSlowmode` is a day's download limit, held per channel.
 */
export class RetryAfterGate {
  readonly #until = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /** Throws `rate_limited` while `route` (or `channelId` on it) must wait. */
  check(route: "upload" | "fetch", channelId: string): void {
    const now = this.#now();
    const left = (key: string) => {
      const until = this.#until.get(key);
      if (until === undefined) return 0;
      if (until <= now) this.#until.delete(key);
      return Math.max(0, until - now);
    };
    // The longer of the two is what ends the wait, so it gives the reason
    const bucket = left(route);
    const day = left(`${route}:${channelId}`);
    if (bucket > 0 || day > 0) {
      throw fail(rateLimited(Math.max(bucket, day), day >= bucket));
    }
  }

  /** Remember a 429; anything else changes nothing. */
  note(route: "upload" | "fetch", channelId: string, a: BlobAnswer): void {
    if (a.status !== 429) return;
    const key = isDaily(a.body) ? `${route}:${channelId}` : route;
    const until = this.#now() + retryAfterMs(a.body);
    this.#until.set(key, Math.max(until, this.#until.get(key) ?? 0));
  }
}

// ---------------------------------------------------------------------------
// Ids, headers, URLs
// ---------------------------------------------------------------------------

/** Core's id rule: 1 to 32 ASCII alphanumerics. */
const ID = /^[A-Za-z0-9]{1,32}$/;

export const isPlainId = (v: unknown): v is string =>
  typeof v === "string" && ID.test(v);

const isFileIdx = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 999_999_999;

/** `<autumn>/protected/<channel>/blobs`, the upload URL and the fetch base. */
export function protectedBlobsUrl(autumn: string, channelId: string): string {
  if (!isPlainId(channelId)) {
    throw fail({ code: "native", type: "invalid_argument", field: "channel" });
  }
  return `${autumn.replace(/\/+$/, "")}/protected/${channelId}/blobs`;
}

/**
 * The headers of one upload. `x-blob-length` is the exact ciphertext length:
 * the server reserves that many bytes and takes no other length.
 */
export function uploadHeaders(
  authHeader: string,
  authValue: string,
  byteLength: number,
): Record<string, string> {
  return {
    [authHeader]: authValue,
    [BLOB_LENGTH_HEADER]: String(byteLength),
  };
}

/** Percent-encoded header value (a lone surrogate becomes U+FFFD). */
export function headerValue(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    const lone = code >= 0xd800 && code <= 0xdfff;
    out += lone ? "%EF%BF%BD" : encodeURIComponent(ch);
  }
  return out;
}

/** The headers of a raw-body `_prepare`. */
export function prepareHeaders(
  a: TextAttachmentCommandArgs["e2ee_text_attachment_prepare"],
): Record<string, string> {
  return {
    "x-channel-id": headerValue(a.channelId),
    "x-name": headerValue(a.name),
    "x-mime": headerValue(a.mime),
  };
}

/** The headers of a raw-body `_store`. */
export function storeHeaders(
  a: TextAttachmentCommandArgs["e2ee_text_attachment_store"],
): Record<string, string> {
  return {
    "x-channel-id": headerValue(a.channelId),
    "x-message-id": headerValue(a.messageId),
    "x-idx": String(a.idx),
  };
}

const header = (headers: Record<string, string> | undefined, name: string) =>
  decodeURIComponent(headers?.[name] ?? "");

/** A raw-body `_prepare`'s headers as named arguments (Electron, Android). */
export function prepareArgsOf(headers: Record<string, string> | undefined) {
  return {
    channelId: header(headers, "x-channel-id"),
    name: header(headers, "x-name"),
    mime: header(headers, "x-mime"),
  };
}

/** A raw-body `_store`'s headers as named arguments (Electron). */
export function storeArgsOf(headers: Record<string, string> | undefined) {
  return {
    channelId: header(headers, "x-channel-id"),
    messageId: header(headers, "x-message-id"),
    idx: Number(header(headers, "x-idx") || "NaN"),
  };
}

/**
 * The URL a READY file renders from, per shell; undefined where there is
 * none (web, iOS) or an id is not a plain id. The shell decrypts per
 * request; the URL carries no key. The channel form has one segment more
 * than the DM form, so neither can name the other's rows.
 *
 * A popped-out chat window on Tauri gets a 404 for it: channel files are
 * served to the main window only. That is the shell's rule and is not
 * worked around here.
 */
export function protectedFileUrl(
  transport: ShellTransportKind,
  platform: string,
  channelId: string,
  messageId: string,
  idx: number,
): string | undefined {
  if (!isPlainId(channelId) || !isPlainId(messageId) || !isFileIdx(idx)) {
    return undefined;
  }
  const path = `c/${channelId}/${messageId}/${idx}`;
  switch (transport) {
    case "tauri":
      return `https://e2ee-att.localhost/${path}`;
    case "electron":
      return `e2ee-att://${path}`;
    case "capacitor":
      return platform === "android" ? `/_e2ee-att/${path}` : undefined;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Abort helpers
// ---------------------------------------------------------------------------

const aborted = () => fail({ code: "aborted" });

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

/** `work`, or `aborted` as soon as `signal` fires. */
export function orAborted<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const done = () => signal.removeEventListener("abort", onAbort);
    work.then(
      (v) => {
        done();
        resolve(v);
      },
      (e: unknown) => {
        done();
        reject(e);
      },
    );
  });
}

/** A signal that fires with any of `signals`; `stop` unhooks it. */
export function anySignal(...signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  stop(): void;
} {
  const out = new AbortController();
  const onAbort = () => out.abort();
  for (const s of signals) {
    if (s?.aborted) out.abort();
    else s?.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: out.signal,
    stop: () => {
      for (const s of signals) s?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * `work` under a signal that also fires after `ms`. Past it the work is a
 * network failure, also where it does not listen to its signal.
 */
export async function withDeadline<T>(
  ms: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ms);
  const any = anySignal(signal, deadline.signal);
  try {
    return await orAborted(work(any.signal), any.signal);
  } catch (error) {
    if (deadline.signal.aborted && signal?.aborted !== true) {
      const own = error instanceof ProtectedAttachmentError;
      if (!own || error.failure.code === "aborted") {
        throw fail({ code: "network" });
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    any.stop();
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slept = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return orAborted(slept, signal).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// In-flight limiter
// ---------------------------------------------------------------------------

interface LimiterJob {
  promise: Promise<unknown>;
  /** Callers that still want it. */
  waiting: number;
  start(): void;
  drop(): void;
}

/**
 * At most `limit` jobs at once, first come first served, and one job per
 * key: a second call for a key in flight (or queued) gets the same promise.
 * `clear()` aborts the running jobs and refuses the queued ones.
 *
 * A caller's `signal` stops that caller's wait; a job still queued that no
 * caller waits for any more is dropped. A running job goes on to its end.
 */
export class TransferLimiter {
  readonly #limit: number;
  readonly #jobs = new Map<string, LimiterJob>();
  #queue: LimiterJob[] = [];
  #running = 0;
  #life = new AbortController();

  constructor(limit: number) {
    this.#limit = limit;
  }

  get running(): number {
    return this.#running;
  }

  run<T>(
    key: string,
    job: (life: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(aborted());
    const held = this.#jobs.get(key) ?? this.#add(key, job);
    const promise = held.promise as Promise<T>;
    held.waiting++;
    this.#next();
    if (!signal) return promise;
    const left = () => {
      if (--held.waiting === 0) this.#dropQueued(key, held);
    };
    signal.addEventListener("abort", left, { once: true });
    const done = () => signal.removeEventListener("abort", left);
    promise.then(done, done);
    return orAborted(promise, signal);
  }

  #add<T>(key: string, job: (life: AbortSignal) => Promise<T>): LimiterJob {
    const life = this.#life.signal;
    let start = () => undefined as void;
    let drop = () => undefined as void;
    const promise: Promise<T> = new Promise<T>((resolve, reject) => {
      start = () => {
        this.#running++;
        // `job` may throw before its first await
        Promise.resolve()
          .then(() => job(life))
          .then(resolve, reject)
          .finally(() => {
            this.#running--;
            this.#next();
          });
      };
      drop = () => reject(aborted());
    }).finally(() => {
      if (this.#jobs.get(key) === added) this.#jobs.delete(key);
    });
    const added: LimiterJob = { promise, waiting: 0, start, drop };
    this.#queue.push(added);
    this.#jobs.set(key, added);
    return added;
  }

  #dropQueued(key: string, job: LimiterJob): void {
    const at = this.#queue.indexOf(job);
    if (at < 0) return;
    this.#queue.splice(at, 1);
    if (this.#jobs.get(key) === job) this.#jobs.delete(key);
    job.drop();
  }

  /** Let the next call for `key` start its own job (this one goes on). */
  forget(key: string): void {
    this.#jobs.delete(key);
  }

  clear(): void {
    const queued = this.#queue;
    this.#queue = [];
    this.#jobs.clear();
    this.#life.abort();
    this.#life = new AbortController();
    for (const q of queued) q.drop();
  }

  #next(): void {
    while (this.#running < this.#limit) {
      const q = this.#queue.shift();
      if (!q) return;
      q.start();
    }
  }
}

/**
 * Runs the calls of one key one after another, each only once the one before
 * has SETTLED, also when nobody waits for it any more. An aborted upload's
 * native call can still attach its blob id (Android); the next upload of the
 * file starts after that, so the later id always lands last.
 */
export class SerialCalls {
  readonly #tails = new Map<string, Promise<void>>();

  run<T>(key: string, call: () => Promise<T>): Promise<T> {
    const before = this.#tails.get(key) ?? Promise.resolve();
    const result = before.then(call);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return result;
  }

  /** Keys with a call that has not settled. */
  get size(): number {
    return this.#tails.size;
  }
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/** What one upload attempt came to. */
export type UploadVerdict =
  | { kind: "uploaded"; blobId: string }
  | { kind: "resend"; why: "invalid" | "network" }
  | { kind: "failed"; failure: ProtectedAttachmentFailure };

export function classifyUpload(a: BlobAnswer): UploadVerdict {
  if (a.status === 201) {
    const id = isRecord(a.body) ? a.body.id : undefined;
    return isPlainId(id)
      ? { kind: "uploaded", blobId: id }
      : { kind: "failed", failure: { code: "server", status: 201 } };
  }
  const failure = classifyRefusal(a);
  if (failure.code === "network") return { kind: "resend", why: "network" };
  if (failure.code === "blob_invalid") {
    return { kind: "resend", why: "invalid" };
  }
  return { kind: "failed", failure };
}

/**
 * Send one prepared file until it is uploaded or refused. `post` is ONE
 * attempt and always sends the same bytes; this loop never prepares or
 * encrypts anything. Resolves with the blob id the server gave.
 */
export async function uploadSameBytes(p: {
  post(): Promise<BlobAnswer>;
  gate: RetryAfterGate;
  channelId: string;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<string> {
  const sleep = p.sleep ?? wait;
  let invalid = 0;
  let network = 0;
  for (;;) {
    throwIfAborted(p.signal);
    p.gate.check("upload", p.channelId);
    // Noted when it lands, also after an abort nobody waits behind.
    const posted = p.post().then((answer) => {
      p.gate.note("upload", p.channelId, answer);
      return answer;
    });
    const answer = await orAborted(posted, p.signal);
    const verdict = classifyUpload(answer);
    if (verdict.kind === "uploaded") return verdict.blobId;
    if (verdict.kind === "failed") {
      throw answer.status === 201 ? fail(verdict.failure) : refusal(answer);
    }
    if (verdict.why === "invalid") {
      if (invalid >= PROTECTED_INVALID_RESENDS) throw refusal(answer);
      invalid++;
    } else {
      if (network >= PROTECTED_NETWORK_RESENDS_MS.length) {
        throw fail({ code: "network" });
      }
      await sleep(PROTECTED_NETWORK_RESENDS_MS[network], p.signal);
      network++;
    }
  }
}

/** Native's ciphertext, refused unless it is the length `_prepare` named. */
export function checkCiphertext(
  bytes: unknown,
  ciphertextSize: number,
): ArrayBuffer {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== ciphertextSize) {
    throw fail({ code: "native", type: "invalid_ciphertext", field: null });
  }
  return bytes;
}

/** The part of `XMLHttpRequest` the upload uses. */
export interface UploadXhr {
  upload: {
    addEventListener(
      type: "progress",
      listener: (event: {
        lengthComputable: boolean;
        loaded: number;
        total: number;
      }) => void,
    ): void;
  };
  readonly status: number;
  readonly responseText: string;
  /** Where the answer came from, after any redirect. */
  readonly responseURL?: string;
  timeout: number;
  addEventListener(type: "loadend", listener: () => void): void;
  open(method: string, url: string, async: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body: FormData): void;
  abort(): void;
}

/**
 * One multipart POST of `bytes`: field `file`, file name `blob`, an opaque
 * type (nothing about the file leaves the envelope). Never rejects; no
 * answer at all is status 0. XHR because fetch reports no upload progress.
 *
 * XHR cannot refuse a redirect, only notice one: an answer from another URL
 * is not the file service's and never counts (status 308, not re-sent).
 *
 * Idle: while bytes are still to go, `idleMs` without one sent ends it. Once
 * all are sent only the attempt's own limit is left, for the server's answer.
 */
export function postBlob(p: {
  url: string;
  authHeader: string;
  authValue: string;
  bytes: ArrayBuffer;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  xhr?: () => UploadXhr;
  idleMs?: number;
}): Promise<BlobAnswer> {
  if (p.signal?.aborted) return Promise.resolve({ status: 0, body: null });
  const body = new FormData();
  body.set(
    "file",
    new Blob([p.bytes], { type: "application/octet-stream" }),
    "blob",
  );
  return new Promise<BlobAnswer>((resolve) => {
    const xhr = p.xhr?.() ?? (new XMLHttpRequest() as unknown as UploadXhr);
    const onAbort = () => xhr.abort();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const restart = () => {
      clearTimeout(idle);
      idle = setTimeout(onAbort, p.idleMs ?? PROTECTED_UPLOAD_IDLE_MS);
    };
    let sent = 0;
    xhr.upload.addEventListener("progress", (event) => {
      if (event.loaded > sent) {
        sent = event.loaded;
        restart();
      }
      if (event.lengthComputable && event.total > 0) {
        if (event.loaded >= event.total) clearTimeout(idle);
        p.onProgress?.(event.loaded / event.total);
      }
    });
    xhr.addEventListener("loadend", () => {
      clearTimeout(idle);
      p.signal?.removeEventListener("abort", onAbort);
      const status = xhr.status;
      if (status !== 0 && wasRedirected(p.url, xhr.responseURL)) {
        resolve({ status: 308, body: null });
        return;
      }
      resolve({
        status,
        body: status === 0 ? null : parseBody(xhr.responseText),
      });
    });
    xhr.open("POST", p.url, true);
    xhr.timeout = PROTECTED_UPLOAD_TIMEOUT_MS;
    const headers = uploadHeaders(
      p.authHeader,
      p.authValue,
      p.bytes.byteLength,
    );
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }
    p.signal?.addEventListener("abort", onAbort, { once: true });
    restart();
    xhr.send(body);
  });
}

/** Whether the answer came from another URL than the one asked. */
function wasRedirected(asked: string, answered: string | undefined): boolean {
  if (!answered) return false;
  try {
    return new URL(asked).href !== new URL(answered).href;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Bounded fetch
// ---------------------------------------------------------------------------

/** The part of a `Response` the fetch reads. */
export interface BlobResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}

export type BoundedRead =
  | { kind: "ok"; bytes: Uint8Array<ArrayBuffer> }
  /** The answer is longer than `max`; it was dropped, not kept. */
  | { kind: "over" };

/**
 * Read at most `max` bytes. A longer body is cancelled at the first chunk
 * that would pass `max`, and that chunk is not kept. A body that breaks, or
 * sends nothing for `idleMs` (an empty chunk is nothing), rejects `network`.
 */
export async function readBounded(
  response: Pick<BlobResponse, "headers" | "body">,
  max: number,
  opts: { signal?: AbortSignal; idleMs?: number } = {},
): Promise<BoundedRead> {
  const idleMs = opts.idleMs ?? PROTECTED_FETCH_IDLE_MS;
  const { body } = response;
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    body?.cancel().catch(() => undefined);
    return { kind: "over" };
  }
  if (!body) throw fail({ code: "network" });
  const reader = body.getReader();
  const out = new Uint8Array(max);
  let length = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let stall = (_error: unknown) => undefined as void;
  const stalled = new Promise<never>((_resolve, reject) => {
    stall = reject;
  });
  stalled.catch(() => undefined);
  const restart = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stall(fail({ code: "network" })), idleMs);
  };
  restart();
  try {
    for (;;) {
      const chunk = await orAborted(
        Promise.race([reader.read(), stalled]),
        opts.signal,
      );
      if (chunk.done) {
        return {
          kind: "ok",
          bytes: length === max ? out : out.slice(0, length),
        };
      }
      if (length + chunk.value.byteLength > max) {
        reader.cancel().catch(() => undefined);
        return { kind: "over" };
      }
      if (chunk.value.byteLength === 0) continue;
      out.set(chunk.value, length);
      length += chunk.value.byteLength;
      restart();
    }
  } catch (error) {
    reader.cancel().catch(() => undefined);
    throw error instanceof ProtectedAttachmentError
      ? error
      : fail({ code: "network" });
  } finally {
    clearTimeout(idle);
  }
}

/** Native's ciphertext length for one file, or a refusal to fetch it. */
export function fetchLimit(expected: unknown): number {
  if (
    typeof expected !== "number" ||
    !Number.isSafeInteger(expected) ||
    expected <= 0 ||
    expected > PROTECTED_MAX_CIPHERTEXT
  ) {
    throw fail({ code: "native", type: "invalid_length", field: null });
  }
  return expected;
}

/**
 * Fetch one pending file's ciphertext and hand it to native, which checks
 * the length and the digest before anything is kept. ONE attempt. The result
 * is native's view of the file after it:
 * - 200 within the length -> `store`;
 * - longer than the length, 404 or 410 -> `unavailable` (native counts it
 *   against the day's limit, or a lying server is asked without end);
 * - a 404 or 410 while the channel is not ready -> `not_ready`, nothing
 *   counted: any access miss answers 404, so it says nothing of the file;
 * - anything else rejects and the file stays pending.
 *
 * `ready` is the channel's shield; not ready asks native and the server for
 * nothing. The request and its body have `totalMs`; native's own work has no
 * limit here.
 */
export async function fetchToNative(p: {
  target(): Promise<string>;
  expectedLen(): Promise<number>;
  get(blobId: string, signal?: AbortSignal): Promise<BlobResponse>;
  store(bytes: Uint8Array<ArrayBuffer>): Promise<FileMeta>;
  unavailable(): Promise<FileMeta>;
  ready(): boolean;
  gate: RetryAfterGate;
  channelId: string;
  signal?: AbortSignal;
  idleMs?: number;
  totalMs?: number;
}): Promise<FileMeta> {
  throwIfAborted(p.signal);
  requireReady(p.ready);
  p.gate.check("fetch", p.channelId);
  const blobId = await p.target();
  if (!isPlainId(blobId)) {
    throw fail({ code: "native", type: "invalid_target", field: null });
  }
  const max = fetchLimit(await p.expectedLen());
  throwIfAborted(p.signal);
  requireReady(p.ready);
  const got = await withDeadline(
    p.totalMs ?? PROTECTED_FETCH_TOTAL_MS,
    p.signal,
    (signal) => getBounded(p.get, blobId, max, { signal, idleMs: p.idleMs }),
  );
  throwIfAborted(p.signal);
  if (got.kind === "ok") return p.store(got.bytes);
  if (got.kind === "over") return p.unavailable();
  const { answer } = got;
  if (answer.status === 404 || answer.status === 410) {
    requireReady(p.ready);
    return p.unavailable();
  }
  p.gate.note("fetch", p.channelId, answer);
  throw refusal(answer);
}

/** Throws `not_ready` while the channel's shield does not allow a fetch. */
export function requireReady(ready: () => boolean): void {
  if (ready() !== true) throw fail({ code: "not_ready" });
}

/** The request of one fetch: its bytes, or any other answer. */
async function getBounded(
  get: (blobId: string, signal?: AbortSignal) => Promise<BlobResponse>,
  blobId: string,
  max: number,
  opts: { signal: AbortSignal; idleMs?: number },
): Promise<BoundedRead | { kind: "answer"; answer: BlobAnswer }> {
  // No head within the idle time is no byte either; also ends the request.
  const head = new AbortController();
  const any = anySignal(opts.signal, head.signal);
  const idle = setTimeout(
    () => head.abort(),
    opts.idleMs ?? PROTECTED_FETCH_IDLE_MS,
  );
  let response: BlobResponse;
  try {
    response = await orAborted(get(blobId, any.signal), any.signal);
  } catch (error) {
    any.stop();
    if (opts.signal.aborted) throw aborted();
    if (head.signal.aborted) throw fail({ code: "network" });
    throw error instanceof ProtectedAttachmentError
      ? error
      : fail({ code: "network" });
  } finally {
    clearTimeout(idle);
  }
  // `any` stays hooked to the caller's signal until the body is read.
  try {
    const { status } = response;
    if (status === 200) return await readBounded(response, max, opts);
    if (status === 404 || status === 410) {
      response.body?.cancel().catch(() => undefined);
      return { kind: "answer", answer: { status, body: null } };
    }
    const body = await readErrorBody(response, opts);
    return { kind: "answer", answer: { status, body } };
  } finally {
    any.stop();
  }
}

/** An error answer's JSON, at most `PROTECTED_ERROR_BODY_MAX` of it. */
async function readErrorBody(
  response: BlobResponse,
  opts: { signal?: AbortSignal; idleMs?: number },
): Promise<unknown> {
  if (!response.body) return null;
  try {
    const read = await readBounded(response, PROTECTED_ERROR_BODY_MAX, opts);
    return read.kind === "ok"
      ? parseBody(new TextDecoder().decode(read.bytes))
      : null;
  } catch {
    // Unreadable: the status alone decides.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Android: the transfer is native, the classification is not
// ---------------------------------------------------------------------------

/** `protectedAttachmentUpload` (Kotlin): one attempt, attached on 201. */
export interface NativeUploadAnswer {
  /** 0 = no HTTP answer. */
  status: number;
  body: string | null;
  /** Set only after native attached it. */
  blobId: string | null;
}

/** `protectedAttachmentFetch` (Kotlin): one attempt, bounded natively. */
export interface NativeFetchAnswer {
  status: number;
  body: string | null;
  /** Native's view of the file after a 200, 404, 410 or over-length answer. */
  file: FileMeta | null;
}

export function nativeUploadAnswer(a: NativeUploadAnswer): BlobAnswer {
  return a.status === 201
    ? { status: 201, body: { id: a.blobId } }
    : { status: a.status, body: parseBody(a.body) };
}

/** Native's fetch answer as the file's state, or the typed refusal. */
export function nativeFetchResult(
  a: NativeFetchAnswer,
  gate: RetryAfterGate,
  channelId: string,
): FileMeta {
  if (a.file) return a.file;
  const answer: BlobAnswer = { status: a.status, body: parseBody(a.body) };
  gate.note("fetch", channelId, answer);
  // A 200, 404 or 410 always has a file; without one the shell broke its
  // contract, and the file stays pending.
  if (a.status === 200 || a.status === 404 || a.status === 410) {
    throw fail({ code: "native", type: "invalid_answer", field: null });
  }
  throw refusal(answer);
}

// ---------------------------------------------------------------------------
// Files of one composer session
// ---------------------------------------------------------------------------

/** One encrypted, not yet sent file (`prepareProtectedAttachments`). */
export interface PreparedProtectedFile {
  localId: string;
  /** Plaintext bytes. */
  size: number;
  /** Bytes to upload. */
  ciphertextSize: number;
  name: string;
  mime: string;
}

/** Native's `_prepare` answer, checked. */
export function checkPrepared(
  v: unknown,
  name: string,
  mime: string,
): PreparedProtectedFile {
  const ciphertextSize = isRecord(v) ? size(v.ciphertextSize) : null;
  const plain = isRecord(v) ? size(v.size) : null;
  if (
    !isRecord(v) ||
    typeof v.localId !== "string" ||
    v.localId === "" ||
    plain === null ||
    ciphertextSize === null ||
    ciphertextSize === 0
  ) {
    throw fail({ code: "native", type: "invalid_prepared", field: null });
  }
  return { localId: v.localId, size: plain, ciphertextSize, name, mime };
}

/**
 * Refuse a file by its size before one byte of it is read. `max` is the
 * advert's limit; nothing raises it past native's own.
 */
export function checkPlaintextSize(
  bytes: number,
  max: number = PROTECTED_MAX_PLAINTEXT,
): void {
  const limit = Math.min(max, PROTECTED_MAX_PLAINTEXT);
  if (!(bytes > 0)) throw fail({ code: "too_small" });
  if (!(bytes <= limit)) throw fail({ code: "too_large", max: limit });
}

/** Why a send's `protectedFiles` cannot go. */
export type SendFilesRefusal =
  /** Not an array of distinct, non-empty strings, or more than 5. */
  | "invalid_files"
  /** A file this session did not prepare for this channel: prepare it again. */
  | "files_unknown"
  /**
   * A file that is prepared here but not uploaded, or being uploaded again:
   * the same bytes can be uploaded.
   */
  | "files_not_uploaded";

export type SendFiles =
  | { ok: true; files: ProtectedSendFiles | null }
  | { ok: false; reason: SendFilesRefusal };

/**
 * The prepared files of this session, by native local id, and the blob id
 * each was last attached under. In memory only: a reload forgets them (a
 * stored send keeps its own bytes and blob ids). Bounded, oldest first.
 *
 * A blob id is known only while it is the one native holds: an upload makes
 * it unknown when it begins, and only that upload, ended and still the
 * newest, sets it again. So a send never names an id that an aborted upload,
 * or one still running, may replace natively.
 */
export class ProtectedFileTracker {
  readonly #max: number;
  readonly #rows = new Map<
    string,
    {
      channelId: string;
      file: PreparedProtectedFile;
      blobId: string | null;
      /** The newest upload of it; 0 = none began. */
      upload: number;
    }
  >();
  #uploads = 0;

  constructor(max = 256) {
    this.#max = max;
  }

  prepared(channelId: string, file: PreparedProtectedFile): void {
    const row = { channelId, file, blobId: null, upload: 0 };
    this.#rows.set(file.localId, row);
    for (const id of this.#rows.keys()) {
      if (this.#rows.size <= this.#max) break;
      this.#rows.delete(id);
    }
  }

  /** The file as native prepared it here, only for its own channel. */
  get(channelId: string, localId: string): PreparedProtectedFile | null {
    const row = this.#rows.get(localId);
    return row && row.channelId === channelId ? row.file : null;
  }

  /**
   * An upload of the file begins: its blob id is unknown until that upload
   * ends. null for a file this session did not prepare for the channel.
   */
  uploading(channelId: string, localId: string): number | null {
    const row = this.#rows.get(localId);
    if (!row || row.channelId !== channelId) return null;
    row.blobId = null;
    row.upload = ++this.#uploads;
    return row.upload;
  }

  /** Whether `upload` is still the file's newest; false once forgotten. */
  isCurrent(channelId: string, localId: string, upload: number): boolean {
    const row = this.#rows.get(localId);
    return (
      row !== undefined && row.channelId === channelId && row.upload === upload
    );
  }

  /** Native attached `blobId`; only the newest upload's counts. */
  attached(
    channelId: string,
    localId: string,
    blobId: string,
    upload: number,
  ): void {
    if (!this.isCurrent(channelId, localId, upload)) return;
    const row = this.#rows.get(localId);
    if (row) row.blobId = blobId;
  }

  forget(localIds: readonly string[]): void {
    for (const id of localIds) this.#rows.delete(id);
  }

  clear(): void {
    this.#rows.clear();
  }

  /** The blob ids of `localIds`, in that order; null when one is missing. */
  blobIds(channelId: string, localIds: readonly string[]): string[] | null {
    const out: string[] = [];
    for (const id of localIds) {
      const row = this.#rows.get(id);
      if (!row || row.channelId !== channelId || row.blobId === null) {
        return null;
      }
      out.push(row.blobId);
    }
    return out;
  }

  /** A send's `protectedFiles`, checked; order kept. Absent or `[]` = none. */
  sendFiles(channelId: string, value: unknown): SendFiles {
    if (value === undefined || value === null) return { ok: true, files: null };
    if (
      !Array.isArray(value) ||
      value.length > PROTECTED_MAX_FILES ||
      value.some((id) => typeof id !== "string" || id === "") ||
      new Set(value).size !== value.length
    ) {
      return { ok: false, reason: "invalid_files" };
    }
    const localIds = value as string[];
    if (localIds.length === 0) return { ok: true, files: null };
    if (localIds.some((id) => this.get(channelId, id) === null)) {
      return { ok: false, reason: "files_unknown" };
    }
    const blobIds = this.blobIds(channelId, localIds);
    return blobIds === null
      ? { ok: false, reason: "files_not_uploaded" }
      : { ok: true, files: { localIds: [...localIds], blobIds } };
  }
}

/**
 * The manager, only if its send carries files (`sendsFiles`); else null. A
 * manager that does not would drop the files and send the text alone.
 */
export function filesManagerOf<M extends { readonly sendsFiles?: true }>(
  manager: M | null,
): M | null {
  return manager !== null && manager.sendsFiles === true ? manager : null;
}

/**
 * The one capability question of a session. A shell without the command
 * rejects, which is "no", like any other error and any answer but 1.
 */
export async function askCapability(
  ask: () => Promise<unknown>,
): Promise<boolean> {
  try {
    return (await ask()) === 1;
  } catch {
    return false;
  }
}
