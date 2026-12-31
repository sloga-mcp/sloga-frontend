/**
 * Protected servers: what the server says about each of them, read for the
 * shields and for the work it shows (`GET /servers/:id/protected_state`).
 *
 * - Read when a connection is ready (spread over 10 s, so a restart of the
 *   server does not bring every device at once), after an event (grouped),
 *   and every 8 minutes; only for servers `servers()` names.
 * - One request per server at a time. A reading asked for meanwhile runs
 *   once after it.
 * - It counts for 12 minutes by the clock (`snapshotFresh`), also while
 *   every request fails: `now()` moves on its own timer.
 * - A channel the server could not read keeps what was known of it and is
 *   named in `unreadable`: neither fine nor "no place".
 *
 * Everything here is the server's word. It can lower what is shown or start
 * work, and nothing else.
 *
 * Pure: no Solid or SDK import, loadable by `node --test`.
 */
import {
  type ProtectedServerGrantState,
  type ServerPinConflictReason,
  type ServerSnapshot,
  type ServerSnapshotReader,
  type SnapshotChannel,
  type SnapshotProblem,
  PROTECTED_SERVER_GRANT_STATES,
  PROTECTED_SERVER_MESSAGES,
} from "./protectedServerTypes.ts";
import type { ProtectedJoinRequestInfo } from "./protectedTextTypes.ts";

export type {
  ServerSnapshot,
  SnapshotChannel,
  SnapshotProblem,
} from "./protectedServerTypes.ts";

export const SNAPSHOT_POLL_MS = 8 * 60_000;
export const SNAPSHOT_CONNECT_SPREAD_MS = 10_000;
/** Events about one server within this long cost one request. */
export const SNAPSHOT_EVENT_GROUP_MS = 2_000;
/**
 * After an event the last reading stays in force while the next one is asked
 * for, or every change of one seat would stop everyone's writing for a moment.
 * It counts for nothing any more once that reading fails, or this long after
 * the first event it does not know.
 */
export const SNAPSHOT_EVENT_LIMIT_MS = 10_000;
/** A change of a server's protection reaches every member at once. */
export const SNAPSHOT_CHANGE_SPREAD_MS = 5_000;
/** After a failure: 30 s, doubling, held at the ordinary pace. */
export const SNAPSHOT_RETRY_MS = 30_000;
/** How often `now()` moves. */
export const SNAPSHOT_TICK_MS = 30_000;
/** One request may take this long; then it counts as failed. */
export const SNAPSHOT_TIMEOUT_MS = 30_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** Entries of a list, or undefined when it is there and not readable. */
function entries<T>(
  v: unknown,
  read: (e: Record<string, unknown>) => T | null,
): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: T[] = [];
  for (const e of v) {
    const one = isRecord(e) ? read(e) : null;
    if (one === null) return undefined;
    out.push(one);
  }
  return out;
}

/** A list told only to some: absent is null, broken is undefined. */
function told<T>(
  v: unknown,
  read: (e: Record<string, unknown>) => T | null,
): T[] | null | undefined {
  return v === undefined || v === null ? null : entries(v, read);
}

const removal = (e: Record<string, unknown>) =>
  isId(e.user_id)
    ? { user_id: e.user_id, created_at: String(e.created_at ?? "") }
    : null;

const deviceRemoval = (e: Record<string, unknown>) =>
  isId(e.user_id) && isId(e.device_id)
    ? {
        user_id: e.user_id,
        device_id: e.device_id,
        created_at: String(e.created_at ?? ""),
      }
    : null;

/** Kept as it came: whoever serves it checks every field again. */
const joinRequest = (e: Record<string, unknown>) =>
  isId(e.user_id) && isId(e.device_id)
    ? (e as unknown as ProtectedJoinRequestInfo)
    : null;

function signerLost(v: unknown): SnapshotChannel["signer_lost"] | undefined {
  if (v === undefined || v === null) return null;
  if (!isRecord(v) || !isId(v.user_id) || !isId(v.device_id)) return undefined;
  return {
    user_id: v.user_id,
    device_id: v.device_id,
    // Two causes are known; any other still means that it is lost
    cause:
      v.cause === "account_unavailable"
        ? "account_unavailable"
        : "device_revoked",
    at: String(v.at ?? ""),
  };
}

/** One channel, or null when anything in it can't be read. */
function parseChannel(v: Record<string, unknown>): SnapshotChannel | null {
  if (!isId(v.channel_id) || typeof v.self_seated !== "boolean") return null;
  const removals = told(v.pending_removals, removal);
  const devices = told(v.pending_device_removals, deviceRemoval);
  const requests = told(v.join_requests, joinRequest);
  const lost = signerLost(v.signer_lost);
  if (
    removals === undefined ||
    devices === undefined ||
    requests === undefined ||
    lost === undefined
  ) {
    return null;
  }
  return {
    channel_id: v.channel_id,
    group_id: isId(v.group_id) ? v.group_id : null,
    generation: count(v.generation),
    epoch: count(v.epoch),
    list_version: count(v.list_version),
    self_seated: v.self_seated,
    pending_removals: removals,
    pending_device_removals: devices,
    signer_lost: lost,
    join_requests: requests,
  };
}

/**
 * An answer as a snapshot, or null when it is none. A channel entry that
 * can't be read counts as unreadable, as if the server had said so; it is
 * never dropped quietly. `last` gives what an unreadable channel keeps.
 */
export function parseSnapshot(
  serverId: string,
  body: unknown,
  fetchedAt: number,
  last?: ServerSnapshot,
): ServerSnapshot | null {
  if (!isRecord(body) || body.server_id !== serverId) return null;
  if (body.mode !== "ordinary" && body.mode !== "protected") return null;
  if (typeof body.self_seated !== "boolean") return null;
  const listed = body.channels ?? [];
  const named = body.unreadable_channels ?? [];
  if (!Array.isArray(listed) || !Array.isArray(named)) return null;

  const channels = new Map<string, SnapshotChannel>();
  const unreadable = new Set<string>();
  for (const id of named) {
    if (!isId(id)) return null;
    unreadable.add(id);
  }
  for (const v of listed) {
    if (!isRecord(v) || !isId(v.channel_id)) return null;
    const c = parseChannel(v);
    if (c === null) unreadable.add(v.channel_id);
    else if (!unreadable.has(c.channel_id)) channels.set(c.channel_id, c);
  }
  for (const id of unreadable) {
    channels.delete(id);
    const kept = last?.channels.get(id);
    if (kept !== undefined) channels.set(id, kept);
  }

  const known = (PROTECTED_SERVER_GRANT_STATES as readonly unknown[]).includes(
    body.state,
  );
  const said = body.state !== undefined && body.state !== null;
  const over = body.state === "expired" || body.state === "terminated";
  const messages = PROTECTED_SERVER_MESSAGES.find((m) => m === body.messages);
  return {
    server_id: serverId,
    mode: body.mode,
    state: known ? (body.state as ProtectedServerGrantState) : null,
    unknown_state: said && !known,
    ...(over && messages !== undefined ? { messages } : {}),
    slot_cap: count(body.slot_cap),
    slots_used: count(body.slots_used),
    device_cap: count(body.device_cap),
    self_seated: body.self_seated,
    ...(typeof body.owner_staff === "boolean"
      ? { owner_staff: body.owner_staff }
      : {}),
    channels,
    unreadable,
    conflicts: last?.conflicts ?? new Map(),
    ...(last?.owner_conflict === true ? { owner_conflict: true } : {}),
    fetchedAt,
    outdated: false,
  };
}

/** The wait after the `failures`-th failure in a row (1 = first). */
export function snapshotRetryMs(failures: number): number {
  let ms = SNAPSHOT_RETRY_MS;
  for (let i = 1; i < failures && ms < SNAPSHOT_POLL_MS; i++) ms *= 2;
  return Math.min(ms, SNAPSHOT_POLL_MS);
}

/**
 * The same while an event asked for the reading: until one succeeds nothing
 * of the server is shown as checked, so it is not left at that for long.
 */
export function snapshotEventRetryMs(failures: number): number {
  return Math.min(SNAPSHOT_EVENT_GROUP_MS * 2 ** (failures - 1), 60_000);
}

type Timer = unknown;

export interface ServerSnapshotDeps {
  /** One `GET`; rejects when there was no answer. */
  fetch(serverId: string): Promise<{ status: number; body: unknown }>;
  /**
   * The servers worth asking about: those held as Protected here and those
   * with a protected channel, as long as this person is in them.
   */
  servers(): Iterable<string>;
  now(): number;
  /** 0 to 1. */
  random(): number;
  setTimer(fn: () => void, ms: number): Timer;
  clearTimer(timer: Timer): void;
  /** Counts and kinds only. */
  log(msg: string, info: Record<string, string | number>): void;
}

/** What this device's own store says of a server's channels. */
export interface ServerPinFacts {
  conflicts: ReadonlyMap<string, ServerPinConflictReason>;
  ownerConflict: boolean;
}

function withFacts(
  { owner_conflict: _, ...s }: ServerSnapshot,
  f: ServerPinFacts | undefined,
): ServerSnapshot {
  if (f === undefined) return s;
  return {
    ...s,
    conflicts: f.conflicts,
    ...(f.ownerConflict ? { owner_conflict: true as const } : {}),
  };
}

interface Entry {
  snapshot: ServerSnapshot | undefined;
  problem: SnapshotProblem | undefined;
  timer: Timer | null;
  /** When `timer` fires. */
  dueAt: number;
  running: boolean;
  /** Asked for while a request ran. */
  again: boolean;
  /**
   * When the first event came that no reading begun since has answered; null
   * for none.
   */
  changedAt: number | null;
  /** Ends what is held, `SNAPSHOT_EVENT_LIMIT_MS` after such an event. */
  limit: Timer | null;
  failures: number;
}

export class ServerSnapshotStore implements ServerSnapshotReader {
  readonly #deps: ServerSnapshotDeps;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<(serverId: string | null) => void>();
  /** Kept apart from the entries: neither a snapshot nor `forget` ends it. */
  readonly #facts = new Map<string, ServerPinFacts>();
  #tick: Timer | null = null;
  #now: number;
  #connected = false;
  #disposed = false;
  /** Answers of an earlier connection are not taken as this one's. */
  #connection = 0;
  /** The server on screen. */
  #open: string | null = null;
  /** The servers asked about on this connection. */
  readonly #asked = new Set<string>();

  constructor(deps: ServerSnapshotDeps) {
    this.#deps = deps;
    this.#now = deps.now();
  }

  snapshotOf(serverId: string): ServerSnapshot | undefined {
    return this.#entries.get(serverId)?.snapshot;
  }

  /**
   * Whether something changed since the reading that is held, which may still
   * be in force. What an owner signs or accepts waits for the next one.
   */
  changing(serverId: string): boolean {
    const e = this.#entries.get(serverId);
    return e !== undefined && (e.limit !== null || e.changedAt !== null);
  }

  /** The servers whose last reading names the channel as theirs. */
  naming(channelId: string): string[] {
    return [...this.#entries]
      .filter(
        ([, { snapshot }]) =>
          snapshot?.channels.has(channelId) === true ||
          snapshot?.unreadable.has(channelId) === true,
      )
      .map(([id]) => id);
  }

  problemOf(serverId: string): SnapshotProblem | undefined {
    return this.#entries.get(serverId)?.problem;
  }

  now(): number {
    return this.#now;
  }

  /** Told the server whose reading changed, or null when the clock moved. */
  subscribe(listener: (serverId: string | null) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * The server on screen, null for none. Its first reading on a connection
   * does not wait for the spread: what can be written there does.
   */
  opened(serverId: string | null): void {
    this.#open = serverId;
    if (serverId === null || !this.#connected) return;
    if (!this.#asked.has(serverId) && this.#wanted(serverId)) {
      this.#schedule(serverId, 0);
    }
  }

  /**
   * A connection is ready: the server on screen is read now, every other
   * one within the spread.
   */
  connected(): void {
    if (this.#disposed) return;
    this.#connected = true;
    this.#connection += 1;
    this.#asked.clear();
    this.#arm();
    for (const id of new Set(this.#deps.servers())) {
      this.#schedule(
        id,
        id === this.#open
          ? 0
          : this.#deps.random() * SNAPSHOT_CONNECT_SPREAD_MS,
      );
    }
  }

  /** The connection is gone: what it said may be missing changes since. */
  disconnected(): void {
    this.#connected = false;
    this.#connection += 1;
    for (const [id, e] of this.#entries) {
      this.#clear(e);
      e.again = false;
      this.#endLimit(e);
      this.#outdate(id, e);
    }
  }

  /** Something about a channel or the seats of this server changed. */
  changed(serverId: string): void {
    this.#event(serverId, SNAPSHOT_EVENT_GROUP_MS);
  }

  /** `ServerProtectionChanged`: read again after a random 0 to 5 s. */
  protectionChanged(serverId: string): void {
    this.#event(serverId, this.#deps.random() * SNAPSHOT_CHANGE_SPREAD_MS);
  }

  /** Whether this device's store has answered for the server yet. */
  pinAnswered(serverId: string): boolean {
    return this.#facts.has(serverId);
  }

  /** What this device's store answered about the server's channels. */
  setPinFacts(serverId: string, facts: ServerPinFacts): void {
    if (this.#disposed) return;
    this.#facts.set(serverId, facts);
    const e = this.#entries.get(serverId);
    if (e?.snapshot === undefined) return;
    e.snapshot = withFacts(e.snapshot, facts);
    this.#tell(serverId);
  }

  /** Read now (a person's "Retry", a write that needs a fresh one). */
  readNow(serverId: string): void {
    if (this.#connected) this.#schedule(serverId, 0);
  }

  /** The person left the server, or it is gone. */
  forget(serverId: string): void {
    const e = this.#entries.get(serverId);
    if (!e) return;
    this.#clear(e);
    this.#endLimit(e);
    this.#entries.delete(serverId);
    this.#tell(serverId);
  }

  dispose(): void {
    this.#disposed = true;
    this.#connected = false;
    this.#connection += 1;
    for (const e of this.#entries.values()) {
      this.#clear(e);
      this.#endLimit(e);
    }
    if (this.#tick !== null) this.#deps.clearTimer(this.#tick);
    this.#tick = null;
    this.#facts.clear();
    this.#listeners.clear();
  }

  #event(serverId: string, ms: number): void {
    if (!this.#connected || !this.#wanted(serverId)) return;
    const e = this.#entry(serverId);
    e.changedAt ??= this.#deps.now();
    // The first one counts: a run of events moves nothing
    if (e.limit === null) this.#limit(serverId, e, SNAPSHOT_EVENT_LIMIT_MS);
    this.#schedule(serverId, ms);
  }

  /** What is held counts for `ms` more, unless a reading ends that. */
  #limit(serverId: string, e: Entry, ms: number): void {
    if (e.snapshot === undefined || e.snapshot.outdated) return;
    e.limit = this.#deps.setTimer(() => {
      e.limit = null;
      this.#outdate(serverId, e);
    }, ms);
  }

  #endLimit(e: Entry): void {
    if (e.limit !== null) this.#deps.clearTimer(e.limit);
    e.limit = null;
  }

  #wanted(serverId: string): boolean {
    for (const id of this.#deps.servers()) if (id === serverId) return true;
    return false;
  }

  #entry(serverId: string): Entry {
    let e = this.#entries.get(serverId);
    if (!e) {
      e = {
        snapshot: undefined,
        problem: undefined,
        timer: null,
        dueAt: 0,
        running: false,
        again: false,
        changedAt: null,
        limit: null,
        failures: 0,
      };
      this.#entries.set(serverId, e);
    }
    return e;
  }

  #clear(e: Entry): void {
    if (e.timer !== null) this.#deps.clearTimer(e.timer);
    e.timer = null;
  }

  #outdate(serverId: string, e: Entry): void {
    if (e.snapshot === undefined || e.snapshot.outdated) return;
    e.snapshot = { ...e.snapshot, outdated: true };
    this.#tell(serverId);
  }

  /** Read in `ms`, or at the earlier time already planned. */
  #schedule(serverId: string, ms: number): void {
    if (this.#disposed) return;
    const e = this.#entry(serverId);
    if (e.running) {
      e.again = true;
      return;
    }
    const now = this.#deps.now();
    let dueAt = now + ms;
    if (e.timer !== null && e.dueAt <= dueAt) {
      if (e.dueAt > now) return;
      // Overdue: the device slept, and the timer still has the rest to run
      dueAt = now;
      ms = 0;
    }
    this.#clear(e);
    e.dueAt = dueAt;
    e.timer = this.#deps.setTimer(() => {
      e.timer = null;
      void this.#read(serverId, e);
    }, ms);
  }

  async #read(serverId: string, e: Entry): Promise<void> {
    if (e.running || !this.#connected) return;
    if (!this.#wanted(serverId)) {
      this.forget(serverId);
      return;
    }
    e.running = true;
    const changedAt = e.changedAt;
    e.changedAt = null;
    this.#asked.add(serverId);
    const connection = this.#connection;
    const sentAt = this.#deps.now();
    const answer = await this.#ask(serverId);
    e.running = false;
    if (this.#disposed || this.#entries.get(serverId) !== e) return;
    const meanwhile = e.changedAt;
    e.changedAt = changedAt ?? meanwhile;
    // An event during the request may tell of something after the answer: it is
    // read once more
    const again = e.again;
    e.again = false;
    if (connection !== this.#connection) {
      if (this.#connected) this.#schedule(serverId, 0);
      return;
    }

    let problem: SnapshotProblem | undefined;
    if (answer === null) problem = "failed";
    else if (answer.status === 404) problem = "not_found";
    else if (answer.status < 200 || answer.status > 299) problem = "failed";
    else {
      const next = parseSnapshot(serverId, answer.body, sentAt, e.snapshot);
      if (next === null) problem = "malformed";
      else {
        const left =
          meanwhile === null
            ? null
            : Math.min(
                meanwhile + SNAPSHOT_EVENT_LIMIT_MS - this.#deps.now(),
                // A clock set back makes nothing last longer
                SNAPSHOT_EVENT_LIMIT_MS,
              );
        e.changedAt = meanwhile;
        e.snapshot = {
          ...withFacts(next, this.#facts.get(serverId)),
          outdated: left !== null && left <= 0,
        };
        this.#endLimit(e);
        if (left !== null) this.#limit(serverId, e, left);
      }
    }
    if (problem !== undefined && e.changedAt !== null) {
      this.#endLimit(e);
      this.#outdate(serverId, e);
    }
    e.problem = problem;
    e.failures = problem === undefined ? 0 : e.failures + 1;
    if (problem !== undefined) {
      // What was known stays, and gets older by the clock
      this.#deps.log("protected state not read", {
        problem,
        failures: e.failures,
      });
    }
    this.#tell(serverId);
    this.#schedule(
      serverId,
      again
        ? SNAPSHOT_EVENT_GROUP_MS
        : problem !== undefined &&
            e.changedAt !== null &&
            e.snapshot !== undefined
          ? snapshotEventRetryMs(e.failures)
          : // Neither a missing route nor a broken answer gets better quickly
            problem === "failed"
            ? snapshotRetryMs(e.failures)
            : SNAPSHOT_POLL_MS,
    );
  }

  /** One request with an end: a hanging one must not stop the polling. */
  #ask(serverId: string): Promise<{ status: number; body: unknown } | null> {
    return new Promise((resolve) => {
      const timer = this.#deps.setTimer(
        () => resolve(null),
        SNAPSHOT_TIMEOUT_MS,
      );
      const end = (a: { status: number; body: unknown } | null) => {
        this.#deps.clearTimer(timer);
        resolve(a);
      };
      this.#deps.fetch(serverId).then(end, () => end(null));
    });
  }

  /** The clock the shields use, and servers that became Protected. */
  #arm(): void {
    if (this.#tick !== null || this.#disposed) return;
    this.#tick = this.#deps.setTimer(() => {
      this.#tick = null;
      this.#now = this.#deps.now();
      if (this.#connected) {
        for (const id of new Set(this.#deps.servers())) {
          const e = this.#entry(id);
          if (e.timer === null && !e.running) this.#schedule(id, 0);
        }
      }
      this.#tell(null);
      this.#arm();
    }, SNAPSHOT_TICK_MS);
  }

  #tell(serverId: string | null): void {
    this.#now = this.#deps.now();
    for (const listener of this.#listeners) {
      try {
        listener(serverId);
      } catch {
        this.#deps.log("protected state listener failed", {});
      }
    }
  }
}

/**
 * Runs at most `width` jobs at a time, each key once: a key asked for while
 * it waits is not queued again, one asked for while it runs runs once more.
 * `first` jumps the queue.
 */
export class KeyedQueue {
  readonly #width: number;
  readonly #run: (key: string) => Promise<void>;
  #waiting: string[] = [];
  readonly #running = new Set<string>();
  readonly #again = new Set<string>();
  #closed = false;

  constructor(width: number, run: (key: string) => Promise<void>) {
    this.#width = width;
    this.#run = run;
  }

  add(keys: readonly string[]): void {
    for (const key of keys) {
      if (this.#running.has(key)) this.#again.add(key);
      else if (!this.#waiting.includes(key)) this.#waiting.push(key);
    }
    this.#next();
  }

  first(key: string): void {
    if (!this.#waiting.includes(key)) return;
    this.#waiting = [key, ...this.#waiting.filter((k) => k !== key)];
  }

  close(): void {
    this.#closed = true;
    this.#waiting = [];
    this.#again.clear();
  }

  #next(): void {
    while (!this.#closed && this.#running.size < this.#width) {
      const key = this.#waiting.shift();
      if (key === undefined) return;
      this.#running.add(key);
      this.#run(key)
        .catch(() => undefined)
        .then(() => {
          this.#running.delete(key);
          if (this.#again.delete(key)) this.add([key]);
          else this.#next();
        });
    }
  }
}
