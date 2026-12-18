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
//   then automatic downloads). Native has one slot for downloads and saves,
//   so a save waits behind a running download, and its file shows that.
//   `transfer_busy` puts the job back at the front and waits, doubling up to
//   30 s, at most `BUSY_TRIES_MAX` times.
// - Progress is kept by local id, apart from the row metadata. An event is
//   taken only for a local id with a job of this page that has not answered.
//   What a card shows about a save (waiting, saving, why it did not happen)
//   and whether the user pressed anything are kept here too, so a card that
//   is mounted again shows the same.
// - Automatic downloads: direct messages and groups only, never above the
//   confirm maximum, never on a metered or unknown network, and at most the
//   confirm maximum per sender per UTC day, each file charged once a day.
//   They never say `confirmed`.
// - A press is remembered per local id, so a paused download resumes
//   without a second press: one timer queues it again when its wait is over
//   (at most `RESUMES_MAX` times per press). A spent server budget goes back
//   to idle at the next UTC day.
// - A direct message answered `pending` (the first digest mismatch) is
//   tried once more by itself. Channel files never are.
// - No refusal ends in a bare idle: a busy give-up, an unknown answer and
//   any other rejection each leave a view that says so.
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

/** Why a save did not happen, for the short note on the card. */
export type ChunkedSaveNote = "busy" | "disk" | "failed";

export type ChunkedView =
  | {
      status: "idle";
      autoSkipped: null | "metered" | "over_confirm" | "budget" | "channel";
      /** `busy`: the download gave up after `BUSY_TRIES_MAX` busy answers. */
      note?: "busy";
    }
  | {
      status: "queued";
      /** `busy`: native's one slot is taken; this one runs after it. */
      note?: "busy";
    }
  | {
      status: "running";
      phase: "rehash" | "fetch" | "verify";
      done: number;
      total: number;
    }
  | {
      status: "paused";
      reason: TransferPauseReason;
      retryAfterSecs: number;
      /**
       * When (ms since the epoch) a retry may help; null or absent: no known
       * time. The queue always sets it.
       */
      retryAt?: number | null;
    }
  | { status: "ready"; saveNote?: ChunkedSaveNote }
  /** A save waits for native's one slot (a download is running). */
  | { status: "save_queued" }
  | { status: "saving"; done: number; total: number }
  | { status: "failed"; reason: TransferFailReason }
  | {
      status: "unavailable";
      why: "no_shell" | "main_window_only" | "bad_base" | "not_on_device";
    };

export type ChunkedUnavailable =
  | "no_shell"
  | "main_window_only"
  | "not_on_device";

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
  /**
   * Views by target key, for a file whose local id is not known (a channel
   * file whose id is being looked up, or whose lookup was refused). A Solid
   * `ReactiveMap` in the app.
   */
  targetViews?: Map<string, ChunkedView>;
  /** Target keys the user pressed something for. A `ReactiveMap` in the app. */
  asked?: Map<string, true>;
  /** The signed-in account, which keys the daily budget; null: none. */
  account?: () => string | null;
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
/** The daily budget's storage key, followed by `:` and the account id. */
export const BUDGET_KEY = "sloga.chunkedAutoBudget";
/** Senders one day's budget keeps; a new one past it gets no download. */
export const BUDGET_PEERS_MAX = 500;
/** Files one day's budget remembers as charged. */
export const BUDGET_IDS_MAX = 2_000;
/** Automatic resumes of a pressed download before it waits for a press. */
export const RESUMES_MAX = 10;
/** The wait before a resume when native names none (a network pause). */
export const RESUME_DEFAULT_SECS = 60;
/** Longest wait native's `retry_after_secs` is taken for. */
const RETRY_AFTER_MAX_SECS = 86_400;
/** Longest the resume timer is armed for at once; it re-arms after. */
const RESUME_TIMER_MAX_MS = 6 * 3_600_000;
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

/** The message id inside a `chunkedTargetKey`. */
function messageOfKey(key: string): string {
  const parts = key.split("/");
  return (parts[0] === "dm" ? parts[1] : parts[2]) ?? "";
}

/** The target kind of a `chunkedTargetKey`. */
function kindOfKey(key: string): ChunkedTarget["kind"] {
  return key.startsWith("dm/") ? "dm" : "channel";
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

/** The next 00:00 UTC after `nowMs`, in ms. */
export function nextUtcDayMs(nowMs: number): number {
  const now = new Date(nowMs);
  return Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
}

/**
 * When a pause may end, or null when no time is known: a spent budget at
 * native's wait (up to a day) or else the next UTC day; a rate or network
 * pause after native's wait, or `RESUME_DEFAULT_SECS` without one. The
 * other pauses wait for a press.
 */
export function pauseRetryAt(
  reason: TransferPauseReason,
  retryAfterSecs: number,
  nowMs: number,
): number | null {
  const known =
    Number.isSafeInteger(retryAfterSecs) &&
    retryAfterSecs > 0 &&
    retryAfterSecs <= RETRY_AFTER_MAX_SECS;
  switch (reason) {
    case "budget":
      return known ? nowMs + retryAfterSecs * 1000 : nextUtcDayMs(nowMs);
    case "rate":
    case "network":
      return nowMs + (known ? retryAfterSecs : RESUME_DEFAULT_SECS) * 1000;
    default:
      return null;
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

/** Reads a save rejection's tag only; its text is never shown. */
export function chunkedSaveNote(error: unknown): ChunkedSaveNote {
  let value: unknown = error;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return "failed";
    }
  }
  if (!isRecord(value)) return "failed";
  if (value.type === "busy" || value.type === "transfer_busy") return "busy";
  if (value.type === "transfer_paused" && value.reason === "disk") {
    return "disk";
  }
  return "failed";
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
  /** The file showed `ready` when the save was asked. */
  wasReady: boolean;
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

type BudgetRecord = {
  day: string;
  spent: Record<string, number>;
  /** Local ids charged this day: each file is charged once. */
  ids: string[];
};

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** A paused download the resume timer looks at. */
type Paused = {
  target: ChunkedTarget;
  at: number;
  /** `budget`: back to idle; `resume`: queued again. */
  then: "budget" | "resume";
};

export class ChunkedQueue {
  readonly #deps: ChunkedDeps;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #targetViews: Map<string, ChunkedView>;
  readonly #asked: Map<string, true>;

  #queue: Job[] = [];
  #running: Job | null = null;
  /** The backoff after `transfer_busy`: nothing starts while it is set. */
  #hold: unknown = null;
  #holding = false;
  /** The timer that ends pauses (`#paused`). */
  #resumeTimer: unknown = null;
  #resumeArmed = false;
  /** Bumped by `clear`: an answer of an older generation writes nothing. */
  #generation = 0;
  /** Bumped per kind by `forgetKind`, like `#generation` for one kind. */
  readonly #epochs: Record<ChunkedTarget["kind"], number> = {
    dm: 0,
    channel: 0,
  };
  #stopped = false;
  #ackQueued = false;
  #unlisten: Promise<(() => void) | null> | null = null;
  /** Local ids offered for an automatic download, once each. */
  readonly #autoOffered = new Set<string>();
  /** Local ids a press confirmed. */
  readonly #tapped = new Set<string>();
  /** Automatic resumes since the last press, by local id. */
  readonly #resumes = new Map<string, number>();
  /** Paused downloads with a known end, by local id. */
  readonly #paused = new Map<string, Paused>();
  /** Local ids whose row left: nothing is started for them again. */
  readonly #gone = new Set<string>();
  readonly #resolving = new Map<string, Promise<string>>();
  #metered: { at: number; value: boolean } | null = null;
  #meteredAsk: Promise<boolean> | null = null;
  #memBudget: { key: string; record: BudgetRecord } | null = null;

  constructor(deps: ChunkedDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#setTimer =
      deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.#clearTimer =
      deps.clearTimer ??
      ((handle: unknown) =>
        clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#targetViews = deps.targetViews ?? new Map();
    this.#asked = deps.asked ?? new Map();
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
    return (
      held ??
      this.#targetViews.get(chunkedTargetKey(target)) ??
      baseView(target.kind, row)
    );
  }

  /** Whether the user pressed anything for `target`. Reactive. */
  asked(target: ChunkedTarget): boolean {
    return validTarget(target) && this.#asked.has(chunkedTargetKey(target));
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
    this.#markAsked(target);
    // A new press replaces what an earlier lookup refusal showed
    const key = chunkedTargetKey(target);
    if (this.#targetViews.get(key)?.status !== "save_queued") {
      this.#targetViews.delete(key);
    }
    const confirmed = opts?.confirmed === true;
    const generation = this.#generation;
    const epoch = this.#epochs[target.kind];
    const start = (localId: string) => {
      if (!this.#current(generation, target.kind, epoch)) return;
      if (this.#gone.has(localId)) return;
      if (!this.#fetchAllowed(target)) return;
      const now = this.#deps.views.get(localId)?.status;
      if (now === "ready" || now === "saving" || now === "save_queued") {
        return;
      }
      if (confirmed) {
        this.#tapped.add(localId);
        this.#resumes.delete(localId);
      }
      this.#enqueueFetch(target, localId, false);
    };
    if (target.kind === "dm") {
      const localId = this.#deps.row(target)?.localId;
      if (localId) start(localId);
      return;
    }
    this.#resolveLocalId(target).then(start, (error) =>
      this.#lookupRefused(target, generation, epoch, error),
    );
  }

  /**
   * A press on Cancel: a download goes back to idle; a save that waits or
   * runs ends as `"dismissed"` and the file shows ready again.
   */
  cancel(target: ChunkedTarget): void {
    if (this.#stopped || !validTarget(target)) return;
    this.#markAsked(target);
    const key = chunkedTargetKey(target);
    const localId = this.#knownLocalId(target, this.#deps.row(target));
    if (localId !== undefined) {
      this.#tapped.delete(localId);
      this.#resumes.delete(localId);
      this.#paused.delete(localId);
    }
    const mine = (job: FetchJob | SaveJob) =>
      chunkedTargetKey(job.target) === key ||
      (localId !== undefined && job.localId === localId);
    let fetchQueued = false;
    const saves: SaveJob[] = [];
    this.#queue = this.#queue.filter((job) => {
      if (job.kind === "ack" || !mine(job)) return true;
      if (job.kind === "save") saves.push(job);
      else fetchQueued = true;
      return false;
    });
    for (const job of saves) {
      job.resolve("dismissed");
      this.#saveEnded(job, null);
    }
    const running = this.#running;
    if (running && running.kind !== "ack" && mine(running)) {
      running.stop = "user";
      if (running.localId !== null) this.#cancelNative(running.localId);
      return;
    }
    if (localId !== undefined) {
      const view = this.#deps.views.get(localId);
      if (fetchQueued || view?.status === "paused") {
        this.#deps.views.set(localId, { status: "idle", autoSkipped: null });
      }
    }
    this.#armResume();
    // A save that held the line while its id was looked up may be gone
    this.#pump();
  }

  /**
   * Save a fetched file where the user picks. Resolves `"saved"` or
   * `"dismissed"`; rejects with the scrubbed native error, or `busy` while
   * another save of this page waits or runs. Never retried by itself. The
   * file shows the save waiting and running, and why it did not happen.
   */
  save(target: ChunkedTarget): Promise<"saved" | "dismissed"> {
    if (this.#stopped || !validTarget(target)) {
      return Promise.reject({ type: "unavailable" });
    }
    if (this.#deps.unavailable(target)) {
      return Promise.reject({ type: "unavailable" });
    }
    this.#markAsked(target);
    const key = chunkedTargetKey(target);
    const busy =
      this.#running?.kind === "save" ||
      this.#queue.some((job) => job.kind === "save");
    if (busy) {
      const mine = (job: Job | null) =>
        job?.kind === "save" && chunkedTargetKey(job.target) === key;
      if (!mine(this.#running) && !this.#queue.some(mine)) {
        this.#noteSave(target, "busy");
      }
      return Promise.reject({ type: "busy" });
    }
    const generation = this.#generation;
    const epoch = this.#epochs[target.kind];
    const wasReady = this.view(target).status === "ready";
    return new Promise((resolve, reject) => {
      const job: SaveJob = {
        kind: "save",
        target,
        localId: null,
        resolving: true,
        wasReady,
        stop: null,
        resolve,
        reject,
      };
      // Queued from here, so a second save while the id resolves is busy
      this.#insert(job);
      const known = this.#knownLocalId(target, this.#deps.row(target));
      if (known === undefined) {
        this.#targetViews.set(key, { status: "save_queued" });
      } else {
        this.#deps.views.set(known, { status: "save_queued" });
      }
      const go = (localId: string | null) => {
        if (!this.#queue.includes(job)) return; // cancelled or dropped
        if (!this.#current(generation, target.kind, epoch)) {
          this.#queue = this.#queue.filter((j) => j !== job);
          reject(DELETED);
          return;
        }
        job.localId = localId;
        job.resolving = false;
        if (localId !== null) {
          this.#targetViews.delete(key);
          this.#deps.views.set(localId, { status: "save_queued" });
        }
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
        const scrubbed = scrubError(error);
        reject(scrubbed);
        if (this.#current(generation, target.kind, epoch)) {
          this.#saveEnded(job, chunkedSaveNote(scrubbed));
        }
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
    const epoch = this.#epochs.dm;
    void this.#isMetered().then((metered) => {
      if (!this.#current(generation, "dm", epoch)) return;
      if (this.#gone.has(localId)) return;
      if (this.#deps.row(target)?.state !== "pending") return;
      const now = this.#deps.views.get(localId);
      if (now && now.status !== "idle") return; // a press got there first
      if (metered) {
        this.#skip(localId, "metered");
        return;
      }
      if (!this.#charge(peer, size, localId)) {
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
      if (messages.has(messageOfKey(key))) {
        ids.add(localId);
        this.#deps.localIds.delete(key);
      }
    }
    for (const map of [this.#targetViews, this.#asked]) {
      for (const key of [...map.keys()]) {
        if (messages.has(messageOfKey(key))) map.delete(key);
      }
    }
    const hit = (job: Job): boolean =>
      job.kind !== "ack" &&
      ((job.localId !== null && ids.has(job.localId)) ||
        messages.has(job.target.messageId));
    this.#drop(hit, ids);
    for (const id of ids) {
      if (this.#gone.size >= GONE_MAX) {
        const oldest = this.#gone.values().next().value;
        if (oldest !== undefined) this.#gone.delete(oldest);
      }
      this.#gone.add(id);
    }
  }

  /**
   * Every file of one kind leaves the page (the channel file plane was
   * reset): their jobs stop as in `forget`, their views and looked-up ids
   * go, and an answer already on its way writes nothing. Not remembered as
   * gone: the files may come back with the next file plane.
   */
  forgetKind(kind: ChunkedTarget["kind"]): void {
    this.#epochs[kind]++;
    const ids = new Set<string>();
    if (kind === "channel") {
      for (const localId of this.#deps.localIds.values()) ids.add(localId);
      this.#deps.localIds.clear();
      this.#resolving.clear();
    }
    for (const map of [this.#targetViews, this.#asked]) {
      for (const key of [...map.keys()]) {
        if (kindOfKey(key) === kind) map.delete(key);
      }
    }
    for (const [id, paused] of this.#paused) {
      if (paused.target.kind === kind) ids.add(id);
    }
    this.#drop((job) => job.kind !== "ack" && job.target.kind === kind, ids);
  }

  /** The page's jobs and views are reset; the daily budget is kept. */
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
    if (this.#resumeArmed) this.#clearTimer(this.#resumeTimer);
    this.#resumeTimer = null;
    this.#resumeArmed = false;
    this.#deps.views.clear();
    this.#deps.localIds.clear();
    this.#targetViews.clear();
    this.#asked.clear();
    this.#resolving.clear();
    this.#autoOffered.clear();
    this.#tapped.clear();
    this.#resumes.clear();
    this.#paused.clear();
    this.#gone.clear();
    this.#metered = null;
    this.#meteredAsk = null;
  }

  /**
   * The store was wiped: `clear`, and the daily budget of `account` (else
   * the signed-in one) goes too.
   */
  wipe(account?: string | null): void {
    this.clear();
    this.#memBudget = null;
    const key =
      typeof account === "string" && account !== ""
        ? `${BUDGET_KEY}:${account}`
        : this.#budgetKey();
    if (key === null) return;
    try {
      this.#deps.storage?.()?.removeItem(key);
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
    void unlisten?.then((stop) => stop?.()).catch(() => {});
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

  #current(
    generation: number,
    kind: ChunkedTarget["kind"],
    epoch: number,
  ): boolean {
    return (
      !this.#stopped &&
      generation === this.#generation &&
      epoch === this.#epochs[kind]
    );
  }

  #knownLocalId(
    target: ChunkedTarget,
    row: ChunkedRow | undefined,
  ): string | undefined {
    return target.kind === "dm"
      ? row?.localId
      : this.#deps.localIds.get(chunkedTargetKey(target));
  }

  #markAsked(target: ChunkedTarget): void {
    const key = chunkedTargetKey(target);
    if (!this.#asked.has(key)) this.#asked.set(key, true);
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

  /**
   * Stops every job `hit` names and forgets the views of `ids` (to which
   * the stopped jobs' ids are added): queued saves reject as deleted, a
   * running job is cancelled natively and its answer writes nothing.
   */
  #drop(hit: (job: Job) => boolean, ids: Set<string>): void {
    this.#queue = this.#queue.filter((job) => {
      if (job.kind === "ack" || !hit(job)) return true;
      if (job.kind === "save") {
        job.reject(DELETED);
        if (job.localId !== null) ids.add(job.localId);
      } else {
        ids.add(job.localId);
      }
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
      this.#resumes.delete(id);
      this.#paused.delete(id);
      this.#autoOffered.delete(id);
    }
    this.#armResume();
    this.#pump();
  }

  #resolveLocalId(target: ChunkedTarget): Promise<string> {
    if (target.kind !== "channel") return Promise.reject(DELETED);
    const key = chunkedTargetKey(target);
    const known = this.#deps.localIds.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const asked = this.#resolving.get(key);
    if (asked) return asked;
    const generation = this.#generation;
    const epoch = this.#epochs.channel;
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
        if (
          !this.#current(generation, "channel", epoch) ||
          this.#gone.has(value)
        ) {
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

  /**
   * A press's channel id lookup was refused. The file says why: a shell
   * without the channel commands (Android's legacy bridge answers
   * `unavailable`) cannot download it here; anything else is an error a
   * press may try again. A row that left, or a reset, shows nothing.
   */
  #lookupRefused(
    target: ChunkedTarget,
    generation: number,
    epoch: number,
    error: unknown,
  ): void {
    if (error === DELETED) return;
    if (!this.#current(generation, target.kind, epoch)) return;
    const key = chunkedTargetKey(target);
    if (this.#targetViews.get(key)?.status === "save_queued") return;
    const shell = isRecord(error) && error.type === "unavailable";
    this.#targetViews.set(
      key,
      shell
        ? { status: "unavailable", why: "not_on_device" }
        : { status: "failed", reason: "protocol" },
    );
  }

  #enqueueFetch(target: ChunkedTarget, localId: string, auto: boolean): void {
    this.#paused.delete(localId);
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
    if (head.kind === "save") {
      // The picker opens now; save progress follows it
      this.#saveView(head, { status: "saving", done: 0, total: 0 });
    }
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

  /** Where a save's view is kept: its local id, else its target. */
  #saveView(job: SaveJob, view: ChunkedView | null): void {
    const key = chunkedTargetKey(job.target);
    if (job.localId !== null) {
      this.#targetViews.delete(key);
      if (view) this.#deps.views.set(job.localId, view);
      else this.#deps.views.delete(job.localId);
    } else if (view) {
      this.#targetViews.set(key, view);
    } else {
      this.#targetViews.delete(key);
    }
  }

  /**
   * A save ended: a file that was ready shows ready again, with `note`
   * when the save did not happen (none when it saved or was dismissed);
   * any other file shows what its row says.
   */
  #saveEnded(job: SaveJob, note: ChunkedSaveNote | null): void {
    this.#saveView(
      job,
      job.wasReady
        ? note === null
          ? { status: "ready" }
          : { status: "ready", saveNote: note }
        : null,
    );
  }

  /** `note` on a ready file that has no save of its own going. */
  #noteSave(target: ChunkedTarget, note: ChunkedSaveNote): void {
    if (this.view(target).status !== "ready") return;
    const localId = this.#knownLocalId(target, this.#deps.row(target));
    const view: ChunkedView = { status: "ready", saveNote: note };
    if (localId === undefined) {
      this.#targetViews.set(chunkedTargetKey(target), view);
    } else {
      this.#deps.views.set(localId, view);
    }
  }

  #settleSave(
    job: SaveJob,
    current: boolean,
    ok: boolean,
    value: unknown,
  ): void {
    if (job.stop === "drop") {
      job.reject(DELETED);
      return;
    }
    let note: ChunkedSaveNote | null = null;
    if (ok) {
      if (value === "saved" || value === "dismissed") {
        job.resolve(value);
      } else {
        job.reject({ type: "unavailable" });
        note = "failed";
      }
    } else {
      const parsed = parseTransferError(value);
      const cancelled =
        parsed?.tag === "transfer_paused" && parsed.reason === "cancelled";
      if (cancelled && job.stop === "user") {
        job.resolve("dismissed");
      } else {
        const scrubbed = scrubError(value);
        job.reject(scrubbed);
        note = chunkedSaveNote(scrubbed);
      }
    }
    if (current) this.#saveEnded(job, note);
  }

  #settleFetch(job: FetchJob, ok: boolean, value: unknown): void {
    if (job.stop === "drop") return;
    const id = job.localId;
    const dm = job.target.kind === "dm";
    const set = (view: ChunkedView) => this.#deps.views.set(id, view);
    const idle = () => set({ status: "idle", autoSkipped: null });
    // An answer or error this build does not know: a press may try again
    const error = () => set({ status: "failed", reason: "protocol" });
    if (ok) {
      switch (value) {
        case "ready":
          this.#resumes.delete(id);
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
          error();
          return;
      }
    }
    const parsed = parseTransferError(value);
    if (parsed?.tag === "transfer_busy") {
      if (job.stop !== null) {
        idle();
        return;
      }
      if (job.busyTries >= BUSY_TRIES_MAX) {
        set({ status: "idle", autoSkipped: null, note: "busy" });
        return;
      }
      job.busyTries++;
      this.#insert(job, true);
      set({ status: "queued", note: "busy" });
      this.#holdFor(busyBackoffMs(job.busyTries));
      return;
    }
    if (parsed?.tag === "transfer_paused") {
      if (parsed.reason === "cancelled" && job.stop === "user") {
        idle();
        return;
      }
      this.#pause(job, parsed.reason, parsed.retryAfterSecs);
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
        error();
      }
      return;
    }
    if (type === "unavailable") {
      set({ status: "unavailable", why: "not_on_device" });
      return;
    }
    error();
  }

  /**
   * A paused download. With a known end, a spent budget goes back to idle
   * then, and a pressed download is queued again (`RESUMES_MAX` times).
   */
  #pause(job: FetchJob, reason: TransferPauseReason, secs: number): void {
    const id = job.localId;
    const retryAt = pauseRetryAt(reason, secs, this.#now());
    this.#deps.views.set(id, {
      status: "paused",
      reason,
      retryAfterSecs: secs,
      retryAt,
    });
    this.#paused.delete(id);
    if (retryAt !== null) {
      if (reason === "budget") {
        this.#paused.set(id, {
          target: job.target,
          at: retryAt,
          then: "budget",
        });
      } else if (
        this.#tapped.has(id) &&
        (this.#resumes.get(id) ?? 0) < RESUMES_MAX
      ) {
        this.#paused.set(id, {
          target: job.target,
          at: retryAt,
          then: "resume",
        });
      }
    }
    this.#armResume();
  }

  /** One timer, at the earliest end in `#paused`. */
  #armResume(): void {
    if (this.#resumeArmed) this.#clearTimer(this.#resumeTimer);
    this.#resumeTimer = null;
    this.#resumeArmed = false;
    if (this.#stopped || this.#paused.size === 0) return;
    let at = Infinity;
    for (const paused of this.#paused.values()) at = Math.min(at, paused.at);
    const wait = Math.min(RESUME_TIMER_MAX_MS, Math.max(0, at - this.#now()));
    const generation = this.#generation;
    this.#resumeArmed = true;
    this.#resumeTimer = this.#setTimer(() => {
      if (generation !== this.#generation) return;
      this.#resumeArmed = false;
      this.#resumeTimer = null;
      this.#resumeDue();
    }, wait);
  }

  #resumeDue(): void {
    if (this.#stopped) return;
    const now = this.#now();
    for (const [id, paused] of [...this.#paused]) {
      if (paused.at > now) continue;
      this.#paused.delete(id);
      // Something else (a press, a cancel) moved it on already
      if (this.#deps.views.get(id)?.status !== "paused") continue;
      if (paused.then === "budget") {
        this.#deps.views.set(id, { status: "idle", autoSkipped: null });
        continue;
      }
      const target = paused.target;
      if (this.#gone.has(id) || this.#deps.unavailable(target)) continue;
      if (!this.#fetchAllowed(target)) continue;
      this.#resumes.set(id, (this.#resumes.get(id) ?? 0) + 1);
      this.#enqueueFetch(target, id, false);
    }
    this.#armResume();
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

  /** The signed-in account's budget key; null without an account. */
  #budgetKey(): string | null {
    let account: unknown = null;
    try {
      account = this.#deps.account?.() ?? null;
    } catch {
      account = null;
    }
    return typeof account === "string" && account !== ""
      ? `${BUDGET_KEY}:${account}`
      : null;
  }

  /**
   * Take `size` from today's budget of `peer`; false when it does not fit.
   * A file already charged today is not charged again (a reload offers it
   * once more). Without an account there is no budget to take from.
   */
  #charge(peer: string, size: number, localId: string): boolean {
    const key = this.#budgetKey();
    if (key === null) return false;
    const day = utcDay(this.#now());
    const record = this.#readBudget(key, day);
    if (record.ids.includes(localId)) return true;
    const spent = record.spent[peer] ?? 0;
    if (!(spent + size <= this.#deps.confirmMax)) return false;
    if (
      record.spent[peer] === undefined &&
      Object.keys(record.spent).length >= BUDGET_PEERS_MAX
    ) {
      return false;
    }
    record.spent[peer] = spent + size;
    record.ids.push(localId);
    if (record.ids.length > BUDGET_IDS_MAX) {
      record.ids.splice(0, record.ids.length - BUDGET_IDS_MAX);
    }
    this.#writeBudget(key, record);
    return true;
  }

  #readBudget(key: string, day: string): BudgetRecord {
    let stored: unknown = null;
    try {
      const raw = this.#deps.storage?.()?.getItem(key);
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
      const ids = Array.isArray(v.ids)
        ? v.ids.filter((id): id is string => typeof id === "string")
        : [];
      return { day, spent, ids };
    };
    const mem = this.#memBudget;
    const memory = mem && mem.key === key ? pick(mem.record) : null;
    const disk = pick(stored);
    if (!memory) return disk ?? { day, spent: {}, ids: [] };
    if (!disk) return memory;
    // The larger count of either wins, so neither copy undoes a charge
    for (const [peer, n] of Object.entries(disk.spent)) {
      memory.spent[peer] = Math.max(memory.spent[peer] ?? 0, n);
    }
    for (const id of disk.ids) {
      if (!memory.ids.includes(id)) memory.ids.push(id);
    }
    return memory;
  }

  #writeBudget(key: string, record: BudgetRecord): void {
    this.#memBudget = { key, record };
    try {
      this.#deps.storage?.()?.setItem(key, JSON.stringify(record));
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
