// The large-file queue of one page: encrypted files above the chunked floor
// are downloaded, verified and saved by native code, one transfer at a time,
// and this module decides what to ask for and what each file shows.
//
// Pure apart from the port it is given, so `e2eeChunkedQueue.test.ts` runs
// it under Node. `e2ee.ts` builds the port per shell and owns the wiring
// (which rows reach here, cancels on delete, the ack flush after sign-in).
//
// Rules held here:
// - One job runs at a time (saves first, then the ack flush, then presses,
//   then automatic downloads). `transfer_busy` puts the job back at the
//   front and waits, doubling up to 30 s, at most `BUSY_TRIES_MAX` times.
// - Progress is kept by local id, apart from the row metadata. An event is
//   taken only for a local id with a job of this page that has not answered.
// - Automatic downloads: direct messages and groups only, never above the
//   confirm maximum, never on a metered or unknown network, and at most the
//   confirm maximum per sender per UTC day. They never say `confirmed`.
// - A press is remembered per local id, so a paused download resumes
//   without a second press.
// - A direct message answered `pending` (the first digest mismatch) is
//   tried once more by itself. Channel files never are.
// - Nothing here logs, and nothing it rejects with carries more than closed
//   words and a number.
import {
  type TransferFailReason,
  type TransferPauseReason,
  parseTransferError,
  TRANSFER_FAIL_REASONS,
} from "./protectedTextTypes.ts";

export type ChunkedTarget =
  | { kind: "dm"; messageId: string; idx: number }
  | { kind: "channel"; channelId: string; messageId: string; idx: number };

export type ChunkedView =
  | {
      status: "idle";
      autoSkipped: null | "metered" | "over_confirm" | "budget" | "channel";
    }
  | { status: "queued" }
  | {
      status: "running";
      phase: "rehash" | "fetch" | "verify";
      done: number;
      total: number;
    }
  | { status: "paused"; reason: TransferPauseReason; retryAfterSecs: number }
  | { status: "ready" }
  | { status: "saving"; done: number; total: number }
  | { status: "failed"; reason: TransferFailReason }
  | {
      status: "unavailable";
      why: "no_shell" | "main_window_only" | "bad_base";
    };

export type ChunkedUnavailable = "no_shell" | "main_window_only";

type AutoSkip = Extract<ChunkedView, { status: "idle" }>["autoSkipped"];

/** What the page knows of a file's row without asking native. */
export interface ChunkedRow {
  /** Native state word: `pending`, `ready`, `failed` or `expired`. */
  state: string;
  failReason?: string | null;
  /** Direct messages only; a channel file's id comes from native. */
  localId?: string;
}

/**
 * The native calls, bound to one shell. Each answers what the shell
 * answered (parsed JSON) or rejects with the shell's error as it came.
 */
export interface ChunkedPort {
  fetchDm(localId: string, confirmed: boolean): Promise<unknown>;
  fetchChannel(
    channelId: string,
    localId: string,
    confirmed: boolean,
  ): Promise<unknown>;
  channelLocalId(
    channelId: string,
    messageId: string,
    idx: number,
  ): Promise<unknown>;
  cancel(localId: string): Promise<unknown>;
  ackFlush(): Promise<unknown>;
  saveDm(messageId: string, idx: number): Promise<unknown>;
  saveChannel(
    channelId: string,
    messageId: string,
    idx: number,
  ): Promise<unknown>;
  metered(): Promise<unknown>;
  /** Subscribe to `e2ee-attachment-progress`; resolves the unsubscribe. */
  listen(onProgress: (payload: unknown) => void): Promise<() => void>;
}

/** The part of `Storage` the daily budget uses. */
export interface BudgetStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ChunkedDeps {
  port: ChunkedPort;
  /** This platform's confirm maximum (`e2eeSizes.ts`). */
  confirmMax: number;
  /** Why this page cannot transfer `target` at all, or null. */
  unavailable(target: ChunkedTarget): ChunkedUnavailable | null;
  row(target: ChunkedTarget): ChunkedRow | undefined;
  /**
   * Whether a download of `target` may start now (a channel file: the
   * channel's fetch permission, which a hold takes away). Asked at the
   * press and again when the queue starts the job. Absent: always.
   */
  fetchAllowed?(target: ChunkedTarget): boolean;
  /** Views by local id. A Solid `ReactiveMap` in the app. */
  views: Map<string, ChunkedView>;
  /** Channel target key to local id. A Solid `ReactiveMap` in the app. */
  localIds: Map<string, string>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Where the daily budget is kept; null keeps it in memory. */
  storage?: () => BudgetStorage | null;
}

/** Waits after `transfer_busy`: 1 s, doubling, at most 30 s. */
export const BUSY_BACKOFF_FIRST_MS = 1_000;
export const BUSY_BACKOFF_MAX_MS = 30_000;
/** How many `transfer_busy` answers one job takes before it gives up. */
export const BUSY_TRIES_MAX = 8;
/** How long one metered answer is used. */
export const METERED_TTL_MS = 30_000;
/** The daily budget's storage key. */
export const BUDGET_KEY = "sloga.chunkedAutoBudget";
/** Senders one day's budget keeps; a new one past it gets no download. */
export const BUDGET_PEERS_MAX = 500;
/** Local ids remembered as gone. */
const GONE_MAX = 5_000;

const PHASES = new Set(["rehash", "fetch", "verify", "save"]);

/** The fail reasons a stored row may carry as they are. */
const FAIL_REASONS: ReadonlySet<string> = new Set(TRANSFER_FAIL_REASONS);

export function busyBackoffMs(tries: number): number {
  const n = Math.max(1, Math.min(tries, 16));
  return Math.min(BUSY_BACKOFF_MAX_MS, BUSY_BACKOFF_FIRST_MS * 2 ** (n - 1));
}

export function chunkedTargetKey(target: ChunkedTarget): string {
  return target.kind === "dm"
    ? `dm/${target.messageId}/${target.idx}`
    : `ch/${target.channelId}/${target.messageId}/${target.idx}`;
}

/** A target with the shape the native commands take. */
export function validTarget(target: unknown): target is ChunkedTarget {
  if (!isRecord(target)) return false;
  const id = (v: unknown) => typeof v === "string" && v.length > 0;
  const idx = target.idx;
  if (!(typeof idx === "number" && Number.isSafeInteger(idx) && idx >= 0)) {
    return false;
  }
  if (!id(target.messageId)) return false;
  if (target.kind === "dm") return true;
  return target.kind === "channel" && id(target.channelId);
}

/**
 * Why a stored `failed` row failed. A direct message's digest failure is
 * stored with no reason (the second mismatch); a reason native writes that
 * is a transfer fail reason is kept; anything else (a channel file's
 * `unavailable` re-fetch limit, a word this build does not know) is
 * `protocol`, which a press may try again.
 */
export function storedFailReason(
  kind: ChunkedTarget["kind"],
  failReason: string | null | undefined,
): TransferFailReason {
  if (typeof failReason === "string" && FAIL_REASONS.has(failReason)) {
    return failReason as TransferFailReason;
  }
  if (kind === "dm" && (failReason === null || failReason === undefined)) {
    return "digest";
  }
  return "protocol";
}

/** What a row shows before this page has asked anything about it. */
export function baseView(
  kind: ChunkedTarget["kind"],
  row: ChunkedRow | undefined,
): ChunkedView {
  switch (row?.state) {
    case "ready":
      return { status: "ready" };
    case "expired":
      return { status: "failed", reason: "gone" };
    case "failed":
      return {
        status: "failed",
        reason: storedFailReason(kind, row.failReason),
      };
    default:
      return {
        status: "idle",
        autoSkipped: kind === "channel" ? "channel" : null,
      };
  }
}

const WORD = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * A native error reduced to closed words and one count: its `type`, and
 * `reason`, `state`, `field`, `code` and `retry_after_secs` when each is
 * such a word (or a whole number). Anything else (a message, a path, a URL,
 * a token) is dropped. Not an error object: `{type: "unavailable"}`.
 */
export function scrubError(error: unknown): Record<string, string | number> {
  let value = error;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { type: "unavailable" };
    }
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    return { type: "unavailable" };
  }
  if (!WORD.test(value.type)) return { type: "unavailable" };
  const out: Record<string, string | number> = { type: value.type };
  for (const key of ["reason", "state", "field", "code"]) {
    const v = value[key];
    if (typeof v === "string" && WORD.test(v)) out[key] = v;
  }
  const after = value.retry_after_secs;
  if (typeof after === "number" && Number.isSafeInteger(after) && after >= 0) {
    out.retry_after_secs = after;
  }
  return out;
}

type Stop = null | "user" | "drop";

type FetchJob = {
  kind: "fetch";
  target: ChunkedTarget;
  localId: string;
  auto: boolean;
  retried: boolean;
  busyTries: number;
  stop: Stop;
};

type SaveJob = {
  kind: "save";
  target: ChunkedTarget;
  localId: string | null;
  /** The channel file's local id is still being looked up. */
  resolving: boolean;
  stop: Stop;
  resolve: (answer: "saved" | "dismissed") => void;
  reject: (error: unknown) => void;
};

type AckJob = { kind: "ack"; busyTries: number };

type Job = FetchJob | SaveJob | AckJob;

function priority(job: Job): number {
  if (job.kind === "save") return 0;
  if (job.kind === "ack") return 1;
  return job.auto ? 3 : 2;
}

const DELETED = { type: "attachment_unavailable", state: "deleted" };

type BudgetRecord = { day: string; spent: Record<string, number> };

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class ChunkedQueue {
  readonly #deps: ChunkedDeps;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;

  #queue: Job[] = [];
  #running: Job | null = null;
  /** The backoff after `transfer_busy`: nothing starts while it is set. */
  #hold: unknown = null;
  #holding = false;
  /** Bumped by `clear`: an answer of an older generation writes nothing. */
  #generation = 0;
  #stopped = false;
  #ackQueued = false;
  #unlisten: Promise<(() => void) | null> | null = null;
  /** Local ids offered for an automatic download, once each. */
  readonly #autoOffered = new Set<string>();
  /** Local ids a press confirmed. */
  readonly #tapped = new Set<string>();
  /** Local ids whose row left: nothing is started for them again. */
  readonly #gone = new Set<string>();
  readonly #resolving = new Map<string, Promise<string>>();
  #metered: { at: number; value: boolean } | null = null;
  #meteredAsk: Promise<boolean> | null = null;
  #memBudget: BudgetRecord | null = null;

  constructor(deps: ChunkedDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#setTimer =
      deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.#clearTimer =
      deps.clearTimer ??
      ((handle: unknown) =>
        clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  // ---- Reads ---------------------------------------------------------------

  /** What `target` shows now. Reactive through the maps it reads. */
  view(target: ChunkedTarget): ChunkedView {
    if (!validTarget(target)) return { status: "idle", autoSkipped: null };
    const why = this.#deps.unavailable(target);
    if (why) return { status: "unavailable", why };
    const row = this.#deps.row(target);
    const localId = this.#knownLocalId(target, row);
    const held =
      localId === undefined ? undefined : this.#deps.views.get(localId);
    return held ?? baseView(target.kind, row);
  }

  // ---- What the page asks --------------------------------------------------

  /**
   * A press on Download (or retry). `confirmed` is true only for a press:
   * it lets native begin a file above the confirm maximum.
   */
  download(target: ChunkedTarget, opts: { confirmed: boolean }): void {
    if (this.#stopped || !validTarget(target)) return;
    if (this.#deps.unavailable(target)) return;
    // A held channel: no native call at all, not even the id lookup
    if (!this.#fetchAllowed(target)) return;
    const confirmed = opts?.confirmed === true;
    const generation = this.#generation;
    const start = (localId: string) => {
      if (this.#stopped || generation !== this.#generation) return;
      if (this.#gone.has(localId)) return;
      if (!this.#fetchAllowed(target)) return;
      const now = this.#deps.views.get(localId)?.status;
      if (now === "ready" || now === "saving") return;
      if (confirmed) this.#tapped.add(localId);
      this.#enqueueFetch(target, localId, false);
    };
    if (target.kind === "dm") {
      const localId = this.#deps.row(target)?.localId;
      if (localId) start(localId);
      return;
    }
    this.#resolveLocalId(target).then(start, () => {});
  }

  /** A press on Cancel: the file goes back to idle. */
  cancel(target: ChunkedTarget): void {
    if (this.#stopped || !validTarget(target)) return;
    const localId = this.#knownLocalId(target, this.#deps.row(target));
    if (localId === undefined) return;
    this.#tapped.delete(localId);
    let queued = false;
    this.#queue = this.#queue.filter((job) => {
      if (job.kind === "ack" || job.localId !== localId) return true;
      queued = true;
      if (job.kind === "save") job.resolve("dismissed");
      return false;
    });
    const running = this.#running;
    if (running && running.kind !== "ack" && running.localId === localId) {
      running.stop = "user";
      this.#cancelNative(localId);
      return;
    }
    const view = this.#deps.views.get(localId);
    if (queued || view?.status === "paused") {
      this.#deps.views.set(localId, { status: "idle", autoSkipped: null });
    }
  }

  /**
   * Save a fetched file where the user picks. Resolves `"saved"` or
   * `"dismissed"`; rejects with the scrubbed native error, or `busy` while
   * another save of this page waits or runs. Never retried by itself.
   */
  save(target: ChunkedTarget): Promise<"saved" | "dismissed"> {
    if (this.#stopped || !validTarget(target)) {
      return Promise.reject({ type: "unavailable" });
    }
    if (this.#deps.unavailable(target)) {
      return Promise.reject({ type: "unavailable" });
    }
    const busy =
      this.#running?.kind === "save" ||
      this.#queue.some((job) => job.kind === "save");
    if (busy) return Promise.reject({ type: "busy" });
    const generation = this.#generation;
    return new Promise((resolve, reject) => {
      const job: SaveJob = {
        kind: "save",
        target,
        localId: null,
        resolving: true,
        stop: null,
        resolve,
        reject,
      };
      // Queued from here, so a second save while the id resolves is busy
      this.#insert(job);
      const go = (localId: string | null) => {
        if (!this.#queue.includes(job)) return; // cancelled or dropped
        if (this.#stopped || generation !== this.#generation) {
          this.#queue = this.#queue.filter((j) => j !== job);
          reject(DELETED);
          return;
        }
        job.localId = localId;
        job.resolving = false;
        this.#listen();
        this.#pump();
      };
      if (target.kind === "dm") {
        go(this.#deps.row(target)?.localId ?? null);
        return;
      }
      this.#resolveLocalId(target).then(go, (error) => {
        if (!this.#queue.includes(job)) return;
        this.#queue = this.#queue.filter((j) => j !== job);
        reject(scrubError(error));
        this.#pump();
      });
    });
  }

  /**
   * An encrypted direct message or group row with a chunked file arrived or
   * was read back. Starts its download when every automatic rule allows it.
   */
  offerAuto(offer: {
    target: ChunkedTarget;
    localId: string;
    size: number;
    peer: string;
  }): void {
    const { target, localId, size, peer } = offer;
    if (this.#stopped || target.kind !== "dm" || !validTarget(target)) return;
    if (this.#deps.unavailable(target)) return;
    if (!localId || this.#gone.has(localId)) return;
    if (this.#autoOffered.has(localId)) return;
    this.#autoOffered.add(localId);
    if (!(size <= this.#deps.confirmMax)) {
      this.#skip(localId, "over_confirm");
      return;
    }
    const generation = this.#generation;
    void this.#isMetered().then((metered) => {
      if (this.#stopped || generation !== this.#generation) return;
      if (this.#gone.has(localId)) return;
      if (this.#deps.row(target)?.state !== "pending") return;
      const now = this.#deps.views.get(localId);
      if (now && now.status !== "idle") return; // a press got there first
      if (metered) {
        this.#skip(localId, "metered");
        return;
      }
      if (!this.#charge(peer, size)) {
        this.#skip(localId, "budget");
        return;
      }
      this.#enqueueFetch(target, localId, true);
    });
  }

  /** Queue the flush of owed acks, once for this page. */
  ackFlushOnce(): void {
    if (this.#stopped || this.#ackQueued) return;
    this.#ackQueued = true;
    this.#insert({ kind: "ack", busyTries: 0 });
    this.#pump();
  }

  /**
   * Rows that left the page (deleted, expired, removed). Their jobs stop
   * here: queued ones are dropped, a running one is cancelled natively, and
   * nothing is started for them again. `messageIds` also reaches channel
   * files, whose local ids the page may not know.
   */
  forget(
    localIds: readonly string[],
    messageIds: readonly string[] = [],
  ): void {
    const ids = new Set(localIds.filter((id) => typeof id === "string"));
    const messages = new Set(messageIds);
    for (const [key, localId] of [...this.#deps.localIds]) {
      if (messages.has(key.split("/")[2] ?? "")) {
        ids.add(localId);
        this.#deps.localIds.delete(key);
      }
    }
    const hit = (job: Job): boolean =>
      job.kind !== "ack" &&
      ((job.localId !== null && ids.has(job.localId)) ||
        messages.has(job.target.messageId));
    this.#queue = this.#queue.filter((job) => {
      if (job.kind === "ack" || !hit(job)) return true;
      if (job.kind === "save") job.reject(DELETED);
      else ids.add(job.localId);
      return false;
    });
    const running = this.#running;
    if (running && running.kind !== "ack" && hit(running)) {
      running.stop = "drop";
      if (running.localId !== null) {
        ids.add(running.localId);
        this.#cancelNative(running.localId);
      }
    }
    for (const id of ids) {
      this.#deps.views.delete(id);
      this.#tapped.delete(id);
      this.#autoOffered.delete(id);
      if (this.#gone.size >= GONE_MAX) {
        const oldest = this.#gone.values().next().value;
        if (oldest !== undefined) this.#gone.delete(oldest);
      }
      this.#gone.add(id);
    }
  }

  /** The store was wiped: everything of it goes, and the running job stops. */
  clear(): void {
    this.#generation++;
    for (const job of this.#queue) {
      if (job.kind === "save") job.reject(DELETED);
    }
    this.#queue = [];
    const running = this.#running;
    if (running && running.kind !== "ack") {
      running.stop = "drop";
      if (running.localId !== null) this.#cancelNative(running.localId);
    }
    if (this.#holding) this.#clearTimer(this.#hold);
    this.#hold = null;
    this.#holding = false;
    this.#deps.views.clear();
    this.#deps.localIds.clear();
    this.#resolving.clear();
    this.#autoOffered.clear();
    this.#tapped.clear();
    this.#gone.clear();
    this.#metered = null;
    this.#meteredAsk = null;
    this.#memBudget = null;
    try {
      this.#deps.storage?.()?.removeItem(BUDGET_KEY);
    } catch {
      // storage refused: the record ends with the day
    }
  }

  /** The page's bridge is going away: `clear`, then nothing more. */
  stop(): void {
    this.clear();
    this.#stopped = true;
    const unlisten = this.#unlisten;
    this.#unlisten = null;
    void unlisten?.then((stop) => stop?.());
  }

  /** One `e2ee-attachment-progress` payload. */
  onProgress(payload: unknown): void {
    if (this.#stopped || !isRecord(payload)) return;
    const { local_id: id, done, total, phase } = payload;
    if (typeof id !== "string" || typeof phase !== "string") return;
    if (!PHASES.has(phase)) return;
    if (!count(done) || !count(total)) return;
    const job = this.#liveJob(id);
    if (!job) return;
    if (job.kind === "fetch" && phase !== "save") {
      this.#deps.views.set(id, {
        status: "running",
        phase: phase as "rehash" | "fetch" | "verify",
        done,
        total,
      });
    } else if (job.kind === "save" && phase === "save") {
      this.#deps.views.set(id, { status: "saving", done, total });
    }
  }

  // ---- Inside ---------------------------------------------------------------

  #knownLocalId(
    target: ChunkedTarget,
    row: ChunkedRow | undefined,
  ): string | undefined {
    return target.kind === "dm"
      ? row?.localId
      : this.#deps.localIds.get(chunkedTargetKey(target));
  }

  /**
   * The job of this page for `localId` that has not answered: the running
   * one, or a queued download (a download another page of this app left
   * running reports under it; m9).
   */
  #liveJob(localId: string): FetchJob | SaveJob | null {
    const running = this.#running;
    if (running && running.kind !== "ack" && running.localId === localId) {
      return running.stop === null ? running : null;
    }
    for (const job of this.#queue) {
      if (job.kind === "fetch" && job.localId === localId) return job;
    }
    return null;
  }

  #fetchAllowed(target: ChunkedTarget): boolean {
    const check = this.#deps.fetchAllowed;
    if (!check) return true;
    try {
      return check(target) === true;
    } catch {
      return false;
    }
  }

  #skip(localId: string, why: AutoSkip): void {
    if (this.#deps.views.has(localId)) return;
    this.#deps.views.set(localId, { status: "idle", autoSkipped: why });
  }

  #resolveLocalId(target: ChunkedTarget): Promise<string> {
    if (target.kind !== "channel") return Promise.reject(DELETED);
    const key = chunkedTargetKey(target);
    const known = this.#deps.localIds.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const asked = this.#resolving.get(key);
    if (asked) return asked;
    const generation = this.#generation;
    let call: Promise<unknown>;
    try {
      call = this.#deps.port.channelLocalId(
        target.channelId,
        target.messageId,
        target.idx,
      );
    } catch (error) {
      call = Promise.reject(error);
    }
    const ask = call
      .then((value) => {
        if (typeof value !== "string" || value.length === 0) {
          throw { type: "invalid_argument", field: "local_id" };
        }
        if (generation !== this.#generation || this.#gone.has(value)) {
          throw DELETED;
        }
        this.#deps.localIds.set(key, value);
        return value;
      })
      .finally(() => {
        if (this.#resolving.get(key) === ask) this.#resolving.delete(key);
      });
    this.#resolving.set(key, ask);
    return ask;
  }

  #enqueueFetch(target: ChunkedTarget, localId: string, auto: boolean): void {
    const running = this.#running;
    if (running && running.kind !== "ack" && running.localId === localId) {
      return;
    }
    const queued = this.#queue.find(
      (job): job is FetchJob => job.kind === "fetch" && job.localId === localId,
    );
    if (queued) {
      if (!auto && queued.auto) {
        // A press moves an automatic download ahead of the others
        this.#queue = this.#queue.filter((job) => job !== queued);
        queued.auto = false;
        this.#insert(queued);
      }
      return;
    }
    this.#insert({
      kind: "fetch",
      target,
      localId,
      auto,
      retried: false,
      busyTries: 0,
      stop: null,
    });
    this.#deps.views.set(localId, { status: "queued" });
    this.#listen();
    this.#pump();
  }

  /**
   * Into the queue behind every job of a higher or the same priority, or,
   * with `front`, ahead of the ones of the same priority.
   */
  #insert(job: Job, front = false): void {
    const rank = priority(job);
    const at = this.#queue.findIndex((other) =>
      front ? priority(other) >= rank : priority(other) > rank,
    );
    if (at === -1) this.#queue.push(job);
    else this.#queue.splice(at, 0, job);
  }

  #listen(): void {
    if (this.#unlisten || this.#stopped) return;
    let call: Promise<() => void>;
    try {
      call = this.#deps.port.listen((payload) => this.onProgress(payload));
    } catch (error) {
      call = Promise.reject(error);
    }
    this.#unlisten = call.then(
      (stop) => {
        if (this.#stopped) {
          stop();
          return null;
        }
        return stop;
      },
      () => null,
    );
  }

  #cancelNative(localId: string): void {
    try {
      void this.#deps.port.cancel(localId).catch(() => {});
    } catch {
      // no cancel on this shell: the engine's own liveness check stops it
    }
  }

  #pump(): void {
    if (this.#stopped || this.#running || this.#holding) return;
    const head = this.#queue[0];
    // A save whose local id is still being looked up holds the line
    if (!head || (head.kind === "save" && head.resolving)) return;
    this.#queue.shift();
    if (head.kind === "fetch" && !this.#fetchAllowed(head.target)) {
      // A hold began after the press: the job ends unstarted, never sent
      this.#deps.views.set(head.localId, { status: "idle", autoSkipped: null });
      this.#pump();
      return;
    }
    this.#running = head;
    const generation = this.#generation;
    let call: Promise<unknown>;
    try {
      call = this.#dispatch(head);
    } catch (error) {
      call = Promise.reject(error);
    }
    call.then(
      (value) => this.#settle(head, generation, true, value),
      (error) => this.#settle(head, generation, false, error),
    );
  }

  #dispatch(job: Job): Promise<unknown> {
    const port = this.#deps.port;
    if (job.kind === "ack") return port.ackFlush();
    const t = job.target;
    if (job.kind === "save") {
      return t.kind === "dm"
        ? port.saveDm(t.messageId, t.idx)
        : port.saveChannel(t.channelId, t.messageId, t.idx);
    }
    // Only a press ever puts a local id here (`download`)
    const confirmed = this.#tapped.has(job.localId);
    return t.kind === "dm"
      ? port.fetchDm(job.localId, confirmed)
      : port.fetchChannel(t.channelId, job.localId, confirmed);
  }

  #settle(job: Job, generation: number, ok: boolean, value: unknown): void {
    if (this.#running === job) this.#running = null;
    const current = !this.#stopped && generation === this.#generation;
    if (job.kind === "save") this.#settleSave(job, current, ok, value);
    else if (current && job.kind === "fetch") this.#settleFetch(job, ok, value);
    else if (current && job.kind === "ack") this.#settleAck(job, ok, value);
    this.#pump();
  }

  #settleSave(
    job: SaveJob,
    current: boolean,
    ok: boolean,
    value: unknown,
  ): void {
    if (job.stop === "drop") {
      job.reject(DELETED);
    } else if (ok) {
      if (value === "saved" || value === "dismissed") job.resolve(value);
      else job.reject({ type: "unavailable" });
    } else {
      const parsed = parseTransferError(value);
      const cancelled =
        parsed?.tag === "transfer_paused" && parsed.reason === "cancelled";
      if (cancelled && job.stop === "user") job.resolve("dismissed");
      else job.reject(scrubError(value));
    }
    const id = job.localId;
    if (current && id !== null && job.stop !== "drop") {
      if (this.#deps.views.get(id)?.status === "saving") {
        this.#deps.views.set(id, { status: "ready" });
      }
    }
  }

  #settleFetch(job: FetchJob, ok: boolean, value: unknown): void {
    if (job.stop === "drop") return;
    const id = job.localId;
    const dm = job.target.kind === "dm";
    const set = (view: ChunkedView) => this.#deps.views.set(id, view);
    const idle = () => set({ status: "idle", autoSkipped: null });
    if (ok) {
      switch (value) {
        case "ready":
          set({ status: "ready" });
          return;
        case "pending":
          // The first digest mismatch of a direct message: once more
          if (dm && !job.retried && job.stop === null) {
            job.retried = true;
            job.busyTries = 0;
            this.#insert(job);
            set({ status: "queued" });
            return;
          }
          idle();
          return;
        case "failed":
          // A direct message fails on its second mismatch; a channel file
          // on its re-fetch limit for the day
          set({ status: "failed", reason: dm ? "digest" : "protocol" });
          return;
        case "expired":
          set({ status: "failed", reason: "gone" });
          return;
        default:
          idle();
          return;
      }
    }
    const parsed = parseTransferError(value);
    if (parsed?.tag === "transfer_busy") {
      if (job.stop !== null || job.busyTries >= BUSY_TRIES_MAX) {
        idle();
        return;
      }
      job.busyTries++;
      this.#insert(job, true);
      set({ status: "queued" });
      this.#holdFor(busyBackoffMs(job.busyTries));
      return;
    }
    if (parsed?.tag === "transfer_paused") {
      if (parsed.reason === "cancelled" && job.stop === "user") {
        idle();
        return;
      }
      set({
        status: "paused",
        reason: parsed.reason,
        retryAfterSecs: parsed.retryAfterSecs,
      });
      return;
    }
    if (parsed?.tag === "transfer_failed") {
      if (parsed.reason === "bad_base") {
        set({ status: "unavailable", why: "bad_base" });
      } else {
        set({ status: "failed", reason: parsed.reason });
      }
      return;
    }
    // The shell's own tag only: a bare `Error` (Electron's fixed rejection)
    // is not a shell without the command
    const type = isRecord(value) ? value.type : undefined;
    if (type === "attachment_unavailable") {
      const state = isRecord(value) ? value.state : undefined;
      if (state === "ready" || state === "expired" || state === "failed") {
        set(baseView(job.target.kind, { state }));
      } else {
        idle();
      }
      return;
    }
    if (type === "unavailable") {
      set({ status: "unavailable", why: "no_shell" });
      return;
    }
    idle();
  }

  #settleAck(job: AckJob, ok: boolean, value: unknown): void {
    if (ok || parseTransferError(value)?.tag !== "transfer_busy") return;
    if (job.busyTries >= BUSY_TRIES_MAX) return;
    job.busyTries++;
    this.#insert(job, true);
    this.#holdFor(busyBackoffMs(job.busyTries));
  }

  #holdFor(ms: number): void {
    if (this.#holding) this.#clearTimer(this.#hold);
    this.#holding = true;
    const generation = this.#generation;
    this.#hold = this.#setTimer(() => {
      if (generation !== this.#generation) return;
      this.#hold = null;
      this.#holding = false;
      this.#pump();
    }, ms);
  }

  /** Whether the network is metered; anything but a plain `false` is. */
  #isMetered(): Promise<boolean> {
    const known = this.#metered;
    if (known && this.#now() - known.at < METERED_TTL_MS) {
      return Promise.resolve(known.value);
    }
    if (this.#meteredAsk) return this.#meteredAsk;
    let ask: Promise<unknown>;
    try {
      ask = this.#deps.port.metered();
    } catch (error) {
      ask = Promise.reject(error);
    }
    const generation = this.#generation;
    const answer = ask
      .then(
        (value) => value !== false,
        () => true,
      )
      .then((value) => {
        if (generation === this.#generation) {
          this.#metered = { at: this.#now(), value };
          this.#meteredAsk = null;
        }
        return value;
      });
    this.#meteredAsk = answer;
    return answer;
  }

  /** Take `size` from today's budget of `peer`; false when it does not fit. */
  #charge(peer: string, size: number): boolean {
    const day = utcDay(this.#now());
    const record = this.#readBudget(day);
    const spent = record.spent[peer] ?? 0;
    if (!(spent + size <= this.#deps.confirmMax)) return false;
    if (
      record.spent[peer] === undefined &&
      Object.keys(record.spent).length >= BUDGET_PEERS_MAX
    ) {
      return false;
    }
    record.spent[peer] = spent + size;
    this.#writeBudget(record);
    return true;
  }

  #readBudget(day: string): BudgetRecord {
    let stored: unknown = null;
    try {
      const raw = this.#deps.storage?.()?.getItem(BUDGET_KEY);
      if (typeof raw === "string") stored = JSON.parse(raw);
    } catch {
      stored = null;
    }
    const pick = (v: unknown): BudgetRecord | null => {
      if (!isRecord(v) || v.day !== day || !isRecord(v.spent)) return null;
      const spent: Record<string, number> = {};
      for (const [peer, n] of Object.entries(v.spent)) {
        if (count(n)) spent[peer] = n;
      }
      return { day, spent };
    };
    const memory = pick(this.#memBudget);
    const disk = pick(stored);
    if (!memory) return disk ?? { day, spent: {} };
    if (!disk) return memory;
    // The larger count of either wins, so neither copy undoes a charge
    for (const [peer, n] of Object.entries(disk.spent)) {
      memory.spent[peer] = Math.max(memory.spent[peer] ?? 0, n);
    }
    return memory;
  }

  #writeBudget(record: BudgetRecord): void {
    this.#memBudget = record;
    try {
      this.#deps.storage?.()?.setItem(BUDGET_KEY, JSON.stringify(record));
    } catch {
      // storage refused: the copy in memory still counts
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function count(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
