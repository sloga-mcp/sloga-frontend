/**
 * Protected servers: the native list of them, and what is told to native.
 *
 * The desktop and Android stores remember which servers this device has seen
 * as Protected, so that clearing the browser part of the app loses nothing.
 * The list is read before the app connects. Until it was read once nothing
 * unencrypted is written into any server (`ProtectedServerPins.gate`), and no
 * call is joined there. That wait always ends:
 *
 * - a shell without the command, or whose capability bits lack it: an older
 *   app, there is no list;
 * - a definite refusal: another account's store, no store, a locked or a
 *   damaged one. It is asked again now and then;
 * - everything else, an answer that never comes included, is reported and
 *   asked again, and holds servers back for `SERVER_LIST_WAIT_MS` at most.
 *
 * After that, ordinary servers work without the list. A server that the
 * app's own list has, or that its own data calls protected, stays refused
 * whatever native says, and the list counts from the moment it can be read.
 *
 * Pure: no Solid, SDK or bridge import, loadable by `node --test`.
 */
import type { Client } from "stoat.js";

import { isTypedError, isUnknownCommand } from "./e2eeEphemeral.ts";
import { nativeErrorIn } from "./protectedServerPolicy.ts";
import type { ServerPinFacts } from "./protectedServers.ts";
import {
  type ServerMapAnswer,
  type ServerPinConflictReason,
  type ServerPinInput,
  type ServerPinned,
  SERVER_CAP_BINDING,
  SERVER_CAP_PIN,
} from "./protectedServerTypes.ts";
import type { SeatListServer } from "./protectedTextTypes.ts";

/** The part of the SDK's `ProtectedServerPins` used here. */
export interface NativeListTarget {
  readonly gate: "checking" | "open";
  setNative(
    answer:
      | {
          serverIds: string[];
          channels: [channelId: string, serverId: string][];
        }
      | "unavailable",
  ): void;
}

/** Why the list is not read yet. */
export type NativeListProblem =
  /** The store is another account's: asked again once the servers are known. */
  | "needs_servers"
  /** The shell says it has the command, and does not. */
  | "missing"
  /** No answer, or an error that says nothing definite. */
  | "failed";

/** Refusals that say there is no list to read here for this account. */
const DEFINITE_REFUSALS: readonly unknown[] = [
  "mls_store_owned_by_another_account",
  "not_enabled",
  "protector",
  "protector_locked",
  // Damaged, or written by a newer version of the app
  "store_corrupt",
  "restore_incomplete",
];

export type NativeListFailure = "unavailable" | "missing" | "failed";

/**
 * After a definite refusal the list is asked for again this often: the store
 * may be unlocked, or set up, or its account may sign in. Until then the
 * app's own list covers what native would add.
 */
export const NATIVE_LIST_AGAIN_MS = 60_000;

/**
 * Whether an error says that the shell does not have a server command. Only
 * a shell's own words for that count: any other failure says nothing, and
 * the list is asked for again.
 */
export function serverCommandMissing(command: string, err: unknown): boolean {
  if (isUnknownCommand(command, err)) return true;
  // Electron answers this for the first command it does not have
  return (
    command === "e2ee_text_server_capability" &&
    typeof err === "object" &&
    err !== null &&
    (err as { type?: unknown }).type === "unavailable"
  );
}

/** A command every shell has had from the start, and that changes nothing. */
export const SHELL_PROBE_COMMAND = "e2ee_status";

/**
 * The same, made sure of. Electron and Windows refuse a call from the wrong
 * window or sender in the very words they use for a command they don't have.
 * That is a fault, not an older app: then the shell refuses `probe`
 * (`SHELL_PROBE_COMMAND`) too. Any answer of the engine to it, an error
 * included, shows that this window is heard.
 */
export async function serverCommandAbsent(
  command: string,
  err: unknown,
  probe: () => Promise<unknown>,
): Promise<boolean> {
  if (!serverCommandMissing(command, err)) return false;
  const text =
    typeof err === "string" ? err : (err as { message?: unknown }).message;
  const either =
    (err as { field?: unknown }).field === "command" ||
    (typeof text === "string" && /not allowed/i.test(text));
  if (!either) return true;
  try {
    await probe();
    return true;
  } catch (e) {
    return isTypedError(e) && !isUnknownCommand(SHELL_PROBE_COMMAND, e);
  }
}

/**
 * What a failed list read means. `pinBit`: the shell said that it has the
 * command; a missing one is then a fault, never "an older app".
 */
export function nativeListFailure(
  err: unknown,
  missing: boolean,
  pinBit: boolean,
): NativeListFailure {
  if (missing) return pinBit ? "missing" : "unavailable";
  // The bits are a constant of the shell; no state of the store refuses them
  if (!pinBit) return "failed";
  return DEFINITE_REFUSALS.includes(nativeErrorIn(err)?.type)
    ? "unavailable"
    : "failed";
}

function isAnswer(v: unknown): v is ServerMapAnswer {
  if (typeof v !== "object" || v === null) return false;
  const a = v as Partial<ServerMapAnswer>;
  return (
    (a.account === "this" || a.account === "other" || a.account === "none") &&
    Array.isArray(a.servers) &&
    a.servers.every(
      (s) =>
        typeof s === "object" &&
        s !== null &&
        typeof s.server_id === "string" &&
        typeof s.pinned === "boolean" &&
        Array.isArray(s.channel_ids) &&
        s.channel_ids.every((c) => typeof c === "string"),
    )
  );
}

/** The pinned servers of an answer, as `setNative` takes them. */
export function nativeListOf(answer: ServerMapAnswer): {
  serverIds: string[];
  channels: [string, string][];
} {
  const pinned = answer.servers.filter((s) => s.pinned);
  return {
    serverIds: pinned.map((s) => s.server_id),
    channels: pinned.flatMap((s) =>
      s.channel_ids.map((c): [string, string] => [c, s.server_id]),
    ),
  };
}

/** Whose each pinned server of an answer is, where native says so. */
export function nativeOwnersOf(answer: ServerMapAnswer): Map<string, string> {
  return new Map(
    answer.servers.flatMap((s): [string, string][] =>
      s.pinned && typeof s.owner_user_id === "string" && s.owner_user_id !== ""
        ? [[s.server_id, s.owner_user_id]]
        : [],
    ),
  );
}

/** The wait before asking again: 2 s, doubling, at most a minute. */
export function nativeListRetryMs(failures: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.min(10, Math.max(0, failures - 1)));
}

/**
 * How long one question to the shell waits. Past that it counts as failed and
 * is asked again; what comes later is not taken any more.
 */
export const SHELL_ANSWER_MS = 30_000;

/**
 * How long servers are held back in all while the list can't be read, over
 * every question and every retry. Long enough for a slow start and one more
 * try after a first failure; the connect waits for three seconds of it.
 */
export const SERVER_LIST_WAIT_MS = 5_000;

export interface NativeServerListDeps {
  target: NativeListTarget;
  capability(): Promise<number>;
  map(userId: string, serverIds: string[]): Promise<ServerMapAnswer>;
  /** `serverCommandAbsent`. */
  missing(command: string, err: unknown): Promise<boolean>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  /** Kinds only. null: read, or known not to exist. */
  report(problem: NativeListProblem | null): void;
}

export class NativeServerList {
  readonly #deps: NativeServerListDeps;
  #bits: number | null = null;
  #userId: string | null = null;
  /** The servers to ask about; null until the account's are known. */
  #serverIds: string[] | null = null;
  /**
   * The store is another account's, or does not know its own yet: it names
   * only what it is asked about, and this is what it was asked about. null
   * when it is this account's, or there is none.
   */
  #asked: Set<string> | null = null;
  /** The list was read, or the shell has none: not only waited for. */
  #known = false;
  /** Ends the wait for the list. */
  #limit: unknown = null;
  /** Ends the wait for one server; null once it has ended. */
  readonly #waits = new Map<string, unknown>();
  #owners: ReadonlyMap<string, string> = new Map();
  #reads = 0;
  #failures = 0;
  #timer: unknown = null;
  #closed = false;
  #problem: NativeListProblem | null = null;

  constructor(deps: NativeServerListDeps) {
    this.#deps = deps;
  }

  /** The shell's capability bits; 0 until it answered. */
  get bits(): number {
    return this.#bits ?? 0;
  }

  /** Whether the shell said what it can do; "nothing" is an answer. */
  get answered(): boolean {
    return this.#bits !== null;
  }

  /**
   * Whether what the list says of this server is certain: it was read, and
   * native names the server or was asked about it. The gate alone does not
   * say so, since it also opens when the wait was too long.
   */
  sure(serverId: string): boolean {
    return this.#known && !this.#unasked(serverId);
  }

  /** Whether the list was read, or the shell is known to have none. */
  get known(): boolean {
    return this.#known;
  }

  /**
   * Whether this one server waits, because native was not asked about it yet
   * and names only what it is asked about. Until it was, the server may be a
   * Protected one. Asks if nobody did, and ends with the answer or after
   * `SERVER_LIST_WAIT_MS`.
   */
  checking(serverId: string): boolean {
    if (!this.#unasked(serverId)) return false;
    if (this.#waits.has(serverId)) return this.#waits.get(serverId) !== null;
    if (this.#closed) return true;
    this.#waits.set(
      serverId,
      this.#deps.setTimer(() => {
        this.#waits.set(serverId, null);
        // Whoever reads `checking` reads it again
        this.#deps.report(this.#problem);
      }, SERVER_LIST_WAIT_MS),
    );
    // Not in here: this may be read while a screen is drawn
    void Promise.resolve().then(() => this.ask(serverId));
    return true;
  }

  #unasked(serverId: string): boolean {
    return this.#asked !== null && !this.#asked.has(serverId);
  }

  /** Whether `checking` can say so of any server at all. */
  get partial(): boolean {
    return this.#asked !== null;
  }

  /** The owner native holds for a server; undefined: the list names none. */
  ownerOf(serverId: string): string | undefined {
    return this.#owners.get(serverId);
  }

  /** A server first seen now is asked about, if native would not name it. */
  ask(serverId: string): void {
    if (this.#serverIds === null || this.#serverIds.includes(serverId)) return;
    this.#serverIds = [...this.#serverIds, serverId];
    if (this.#asked !== null && this.#userId !== null) {
      void this.read(this.#userId);
    }
  }

  get problem(): NativeListProblem | null {
    return this.#problem;
  }

  /**
   * Reads the list for `userId`. `serverIds`: those the account is in, once
   * known; another account's store names only what it is asked about.
   * Resolves when this read has settled; never rejects.
   */
  async read(userId: string, serverIds?: readonly string[]): Promise<void> {
    if (this.#closed) return;
    if (userId !== this.#userId) {
      this.#serverIds = null;
      this.#asked = null;
      this.#known = false;
      this.#owners = new Map();
      this.#endLimit();
      this.#endWaits();
    }
    this.#userId = userId;
    if (serverIds !== undefined) this.#serverIds = [...new Set(serverIds)];
    this.#clear();
    this.#startLimit();
    // Each read runs by itself, so one that hangs does not hold up a later
    // one. Only the latest counts: it has asked about every server known.
    const read = ++this.#reads;
    const asked = this.#serverIds;
    try {
      const bits = this.#bits ?? (await this.#capability());
      if (read !== this.#reads) return;
      this.#bits = bits;
      if ((this.#bits & SERVER_CAP_PIN) === 0) {
        this.#settle(userId, "unavailable", null);
        return;
      }
      const answer: unknown = await this.#answer(
        this.#deps.map(userId, asked ?? []),
      );
      if (read !== this.#reads) return;
      if (!isAnswer(answer)) {
        this.#fail(read, "failed");
        return;
      }
      if (answer.account === "other" && asked === null) {
        // Not a failure: the shell answers, and `read` comes again with the
        // servers. Until the app has connected nothing can be sent anyway.
        this.#endLimit();
        this.#note("needs_servers");
        return;
      }
      this.#settle(
        userId,
        nativeListOf(answer),
        answer.account === "other" ? asked : null,
        nativeOwnersOf(answer),
      );
    } catch (err) {
      const pinBit = ((this.#bits ?? 0) & SERVER_CAP_PIN) !== 0;
      const command = pinBit
        ? "e2ee_text_server_map"
        : "e2ee_text_server_capability";
      let missing: boolean;
      try {
        missing = await this.#answer(this.#deps.missing(command, err));
      } catch {
        this.#fail(read, "failed");
        return;
      }
      if (read !== this.#reads) return;
      const why = nativeListFailure(err, missing, pinBit);
      if (why !== "unavailable") {
        this.#fail(read, why);
        return;
      }
      if (missing) this.#bits = 0;
      this.#settle(userId, why, null, new Map(), missing);
      // An older app stays one; a refusal by a store that is there may end
      if (pinBit) this.#later(read, NATIVE_LIST_AGAIN_MS);
    }
  }

  /** The person's "Retry". */
  retry(): Promise<void> {
    this.#failures = 0;
    return this.#userId === null ? Promise.resolve() : this.read(this.#userId);
  }

  close(): void {
    this.#closed = true;
    this.#clear();
    this.#endLimit();
    this.#endWaits();
  }

  /** From the first question on; a retry does not start it again. */
  #startLimit(): void {
    if (this.#limit !== null || this.#deps.target.gate === "open") return;
    this.#limit = this.#deps.setTimer(() => {
      this.#limit = null;
      this.#deps.target.setNative("unavailable");
      // The settings page says so, and offers to try again
      this.#note(this.#problem ?? "failed");
    }, SERVER_LIST_WAIT_MS);
  }

  #endLimit(): void {
    if (this.#limit !== null) this.#deps.clearTimer(this.#limit);
    this.#limit = null;
  }

  #endWaits(): void {
    for (const timer of this.#waits.values()) {
      if (timer !== null) this.#deps.clearTimer(timer);
    }
    this.#waits.clear();
  }

  async #capability(): Promise<number> {
    const bits: unknown = await this.#answer(this.#deps.capability());
    // Anything but a number is no answer, and no "older app" either
    if (typeof bits !== "number" || !Number.isSafeInteger(bits) || bits < 0) {
      throw new Error("no capability answer");
    }
    return bits;
  }

  /** What `asked` answers, or a rejection after `SHELL_ANSWER_MS`. */
  #answer<T>(asked: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = this.#deps.setTimer(
        () => reject(new Error("no answer in time")),
        SHELL_ANSWER_MS,
      );
      asked.finally(() => this.#deps.clearTimer(timer)).then(resolve, reject);
    });
  }

  #settle(
    userId: string,
    answer: Parameters<NativeListTarget["setNative"]>[0],
    asked: readonly string[] | null,
    owners: ReadonlyMap<string, string> = new Map(),
    known = true,
  ): void {
    // A late answer about an account that is no longer the one signed in
    if (this.#closed || userId !== this.#userId) return;
    this.#failures = 0;
    this.#clear();
    this.#endLimit();
    // A list that was read stays read, also when the store is locked later
    this.#known ||= known;
    this.#owners = owners;
    this.#asked =
      asked === null ? null : new Set([...(this.#asked ?? []), ...asked]);
    for (const [id, timer] of [...this.#waits]) {
      if (this.#unasked(id)) continue;
      if (timer !== null) this.#deps.clearTimer(timer);
      this.#waits.delete(id);
    }
    this.#deps.target.setNative(answer);
    this.#note(null);
    // One that was first seen while this read was on its way
    if ((this.#serverIds ?? []).some((id) => this.#unasked(id))) {
      void this.read(userId);
    }
  }

  #fail(read: number, problem: "missing" | "failed"): void {
    if (this.#closed || read !== this.#reads) return;
    this.#failures += 1;
    this.#note(problem);
    this.#later(read, nativeListRetryMs(this.#failures));
  }

  #later(read: number, ms: number): void {
    if (this.#closed || read !== this.#reads) return;
    this.#clear();
    this.#timer = this.#deps.setTimer(() => {
      this.#timer = null;
      if (this.#userId !== null) void this.read(this.#userId);
    }, ms);
  }

  #note(problem: NativeListProblem | null): void {
    this.#problem = problem;
    this.#deps.report(problem);
  }

  #clear(): void {
    if (this.#timer !== null) this.#deps.clearTimer(this.#timer);
    this.#timer = null;
  }
}

/**
 * Has the client refuse plain writes into a server native was not asked
 * about yet, beside what its guards refuse already. The client's own gate
 * is for all servers at once; this is for that one, and for a channel that
 * anything ties to it: its object alone may name another. `refuse` throws.
 */
export function holdUnaskedWrites(
  client: Pick<Client, "plainWriteGuard" | "plainServerWriteGuard">,
  unasked: {
    protectedServerUnasked(serverId: string): boolean;
    protectedChannelUnasked(channelId: string): boolean;
  },
  refuse: () => never,
): void {
  const { plainWriteGuard: write, plainServerWriteGuard: serverWrite } = client;
  client.plainWriteGuard = (channel, kind) => {
    if (unasked.protectedChannelUnasked(channel.id)) refuse();
    write?.(channel, kind);
  };
  client.plainServerWriteGuard = (serverId, kind) => {
    if (unasked.protectedServerUnasked(serverId)) refuse();
    serverWrite?.(serverId, kind);
  };
}

/**
 * What a seat list is verified for. An ordinary server is named only when
 * that is certain: native then marks the channel for good, and a mark
 * written by mistake keeps the real channel out. null: this shell does not
 * take it. "not_yet": nobody can say so far. Each of those ends:
 * - the bits: the list is read on every connect, and again after a wait
 *   until the shell answers;
 * - the gate, or a list that is not certain of this server: the same reads;
 * - the server's own row: Ready, or the event that brings the server.
 */
export function seatListServerFor(i: {
  /** The shell's capability bits; null until it answered. */
  bits: number | null;
  /** The server this device remembers for the channel, else its row's. */
  serverId: string | null;
  /** Held as Protected on this device. */
  pinned: boolean;
  /** "open" only where the list is certain (`NativeServerList.sure`). */
  gate: "checking" | "open";
  /** The server's own row is loaded, whole. */
  rowLoaded: boolean;
  /** What that row says. */
  wireProtected: boolean;
}): SeatListServer | "not_yet" | null {
  if (i.bits === null) return "not_yet";
  if ((i.bits & SERVER_CAP_BINDING) === 0) return null;
  if (i.serverId === null || !i.rowLoaded) return "not_yet";
  if (i.pinned) return { serverId: i.serverId };
  return i.gate === "open" && !i.wireProtected ? { ordinary: true } : "not_yet";
}

/** The input of the pin call: every channel listed and every one remembered. */
export function serverPinInput(i: {
  serverId: string;
  ownerId: string | null;
  userId: string | null;
  channels: readonly Iterable<string>[];
}): ServerPinInput | null {
  if (!i.ownerId || !i.userId) return null;
  const ids = new Set<string>();
  for (const list of i.channels) for (const id of list) ids.add(id);
  return {
    server_id: i.serverId,
    owner_user_id: i.ownerId,
    channel_ids: [...ids].sort(),
    user_id: i.userId,
  };
}

/** What came of telling native about a server. */
export type PinOutcome =
  | "stored"
  /**
   * The store does not know its account yet: it learns it with the first
   * published key packages. Never final; told again then.
   */
  | "no_account"
  /** The server names another owner than the stored one. */
  | "other_owner"
  /** Nothing definite; told again with the next connect or snapshot. */
  | "failed";

export function pinOutcomeOf(err: unknown): Exclude<PinOutcome, "stored"> {
  const e = nativeErrorIn(err);
  if (e?.type === "owner_of_record_unknown") return "no_account";
  return e?.type === "invalid_argument" && e.field === "owner_user_id"
    ? "other_owner"
    : "failed";
}

export interface ServerPinnerDeps {
  /**
   * The account native would be told for now; null: not possible yet, or not
   * a pinned one. Asked more often than `input`, which looks at every channel.
   */
  account(serverId: string): string | null;
  /** What to tell native now; null like `account`. Once per call. */
  input(serverId: string): PinCall | null;
  /** The servers to tell native about. */
  servers(): Iterable<string>;
  send(input: ServerPinInput): Promise<ServerPinned>;
  facts(serverId: string, facts: ServerPinFacts): void;
  /** Owner devices changed: every held channel of the server is read again. */
  serverChanged(serverId: string): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  /** Kinds and counts only. */
  log(outcome: PinOutcome, conflicts: number): void;
}

export interface PinCall {
  input: ServerPinInput;
  /**
   * Channels the server names as its own that count as another one's. Native
   * is not told about them, a channel stays with the server it was first told
   * for; they are a conflict, whatever native answers.
   */
  mislabelled: readonly string[];
}

type PinReply = { answer: ServerPinned } | { error: unknown };

/**
 * Tells native about Protected servers: on every connect, with every
 * snapshot, and once more when this device's key packages were published.
 * One call per server at a time; one asked for meanwhile runs after it, with
 * what is known then.
 *
 * A call without an answer after `SHELL_ANSWER_MS` has failed. Until the shell
 * answers anything again, every server waits, and one at a time is tried, less
 * and less often: calls that hang must not pile up.
 */
export class ServerPinner {
  readonly #deps: ServerPinnerDeps;
  readonly #running = new Map<string, Promise<PinOutcome>>();
  readonly #again = new Set<string>();
  /** Told again once the shell answers. */
  readonly #late = new Set<string>();
  /** The number of the last call for each server, and of the last one taken. */
  readonly #sent = new Map<string, number>();
  readonly #taken = new Map<string, number>();
  /** The shell let a call hang, and has answered none since. */
  #silent = false;
  #timeouts = 0;
  #timer: unknown = null;

  constructor(deps: ServerPinnerDeps) {
    this.#deps = deps;
  }

  /** Never rejects. */
  tell(serverId: string): Promise<PinOutcome> {
    const running = this.#running.get(serverId);
    if (running !== undefined) {
      this.#again.add(serverId);
      return running;
    }
    if (this.#silent) {
      this.#again.add(serverId);
      this.#late.add(serverId);
      return Promise.resolve("failed");
    }
    return this.#start(serverId);
  }

  #start(serverId: string): Promise<PinOutcome> {
    const run = this.#loop(serverId).finally(() =>
      this.#running.delete(serverId),
    );
    this.#running.set(serverId, run);
    return run;
  }

  /**
   * On every connect, and after key packages were published: the store knows
   * its account from then on, and it may be a new store that knows nothing.
   */
  tellAll(): void {
    for (const id of new Set(this.#deps.servers())) void this.tell(id);
  }

  async #loop(serverId: string): Promise<PinOutcome> {
    let outcome: PinOutcome;
    do {
      this.#again.delete(serverId);
      outcome = await this.#once(serverId);
    } while (this.#again.has(serverId) && !this.#late.has(serverId));
    return outcome;
  }

  async #once(serverId: string): Promise<PinOutcome> {
    const next = this.#deps.input(serverId);
    if (next === null) return "failed";
    const { input, mislabelled } = next;
    const call = (this.#sent.get(serverId) ?? 0) + 1;
    this.#sent.set(serverId, call);
    let late = false;
    const send = async () => this.#deps.send(input);
    const taken = send()
      .then(
        (answer): PinReply => ({ answer }),
        (error: unknown): PinReply => ({ error }),
      )
      .then((reply) => {
        // An answer that came late has told native all the same
        if ("answer" in reply && !this.#again.has(serverId)) {
          this.#late.delete(serverId);
        }
        this.#heard();
        // The account may be another one by now
        const user = late ? this.#deps.account(serverId) : input.user_id;
        if (user !== input.user_id) return "failed";
        // Nor does it say more than one that was asked for later
        if (call < (this.#taken.get(serverId) ?? 0)) return "failed";
        this.#taken.set(serverId, call);
        return this.#take(serverId, reply, mislabelled);
      })
      .catch((): PinOutcome => "failed");
    const outcome = await new Promise<PinOutcome | null>((resolve) => {
      const timer = this.#deps.setTimer(() => {
        late = true;
        resolve(null);
      }, SHELL_ANSWER_MS);
      void taken.then((o) => {
        this.#deps.clearTimer(timer);
        resolve(o);
      });
    });
    if (outcome !== null) return outcome;
    this.#hold(serverId);
    this.#deps.log("failed", 0);
    return "failed";
  }

  /** A call had no answer: that server is told again, after a wait. */
  #hold(serverId: string): void {
    this.#silent = true;
    this.#late.add(serverId);
    // Many that hang together are one failure
    if (this.#timer !== null) return;
    this.#timeouts += 1;
    this.#timer = this.#deps.setTimer(
      () => this.#tryOne(),
      nativeListRetryMs(this.#timeouts),
    );
  }

  /** Tries the one that has waited longest; the others wait for its answer. */
  #tryOne(): void {
    this.#timer = null;
    for (const id of [...this.#late]) {
      this.#late.delete(id);
      // Signed out, or no Protected server any more
      if (this.#deps.account(id) === null) continue;
      void this.#start(id);
      return;
    }
    this.#heard();
  }

  /** The shell answers: whoever waited is told now. */
  #heard(): void {
    if (!this.#silent) return;
    this.#silent = false;
    this.#timeouts = 0;
    if (this.#timer !== null) this.#deps.clearTimer(this.#timer);
    this.#timer = null;
    const ids = [...this.#late];
    this.#late.clear();
    for (const id of ids) void this.tell(id);
  }

  #take(
    serverId: string,
    reply: PinReply,
    mislabelled: readonly string[],
  ): PinOutcome {
    let outcome: PinOutcome = "stored";
    let conflicts = 0;
    const foreign = mislabelled.map((id): [string, ServerPinConflictReason] => [
      id,
      "other_server",
    ]);
    if ("answer" in reply) {
      const { answer } = reply;
      const map = new Map([
        ...answer.conflicts.map((c): [string, ServerPinConflictReason] => [
          c.channel_id,
          c.reason,
        ]),
        ...foreign,
      ]);
      conflicts = map.size;
      this.#deps.facts(serverId, { conflicts: map, ownerConflict: false });
      if (answer.server_changed) {
        this.#deps.serverChanged(answer.server_changed);
      }
    } else {
      outcome = pinOutcomeOf(reply.error);
      // Any other failure says nothing of the channels: what is known stays
      if (outcome === "other_owner") {
        this.#deps.facts(serverId, {
          conflicts: new Map(foreign),
          ownerConflict: true,
        });
      }
    }
    if (outcome !== "stored" || conflicts > 0) {
      this.#deps.log(outcome, conflicts);
    }
    return outcome;
  }
}
