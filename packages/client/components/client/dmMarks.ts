/**
 * Encrypted direct message marks: which direct messages of the signed-in
 * account the server has recorded as encrypted ("marked").
 *
 * The server refuses a plain write into a marked direct message from a
 * session that is not bound to one of the author's devices. The app reads
 * the same list so it never sends plain text there silently: the policy
 * (`encryptedOnlyPolicy.ts`) takes `markedFor(...)` as its `dmMarked` fact.
 * The list never says a conversation is NOT encrypted: a direct message
 * missing from it is only "not marked", and the app's own encrypted state
 * still decides how a message is sent.
 *
 * Source: `GET /e2ee/dm_marks` through stoat.js `fetchEncryptedDmMarks`
 * (backend `crates/delta/src/routes/e2ee/dm_marks.rs`).
 *
 * Three states:
 * - `unknown` until a load has answered (and again after `reset`). A direct
 *   message counts as marked when the server refused a plain write there,
 *   or when the caller says it is likely encrypted. The encryption bridge's
 *   send decision says so, and so do the plain write guard and the screens
 *   for a forward, a poll, an upload or a scheduled message (content that
 *   has no encrypted form); for everything else they pass false, so a node
 *   with the marks switched off shows nothing new while the first answer
 *   is pending or failing.
 * - `off` when the server answered `FeatureDisabled` (`e2ee_dm_mark`): the
 *   marks are switched off on this node, nothing is marked. The app's
 *   store reads a server without the route (404) the same way for this
 *   session only: that answer is never stored.
 * - `on` when the server answered with a list: exactly those are marked,
 *   plus what this app learned since (an encrypted send that carried the
 *   mark, a server refusal).
 * Any other failure (network, a server error, a body that is not a list)
 * changes nothing, so a store that never loaded stays `unknown`.
 *
 * Loads: forced on every connect (reconnects too), and when a direct message
 * opens. `refreshIfStale()` is what a send awaits before deciding: it asks
 * again only when the last answer is older than `DM_MARKS_TTL_MS`, waits at
 * most `DM_MARKS_WAIT_MS`, and never waits while the state is `off` (so the
 * switched-off node adds no awaited request to a send). One request at a
 * time; a request still pending after `DM_MARKS_ATTEMPT_MS` is given up and
 * its late answer dropped, so one stalled request cannot hold the slot.
 * Only an answer starts the TTL: after a request that failed or was given
 * up, `refreshIfStale` asks again once `DM_MARKS_RETRY_MS` has passed (one
 * step per failure in a row, then the TTL).
 *
 * An `off` counts as fresh only when this session's own answer said so
 * within the TTL (`offFresh`). An `off` read from storage, an older one, or
 * one a server refusal for the mark has since contradicted is not: a send
 * that is about to go out unencrypted in a chat that looks encrypted waits
 * for an answer first (`confirmOff`, bounded like `refreshIfStale`, and
 * not asking inside the retry delay after a request without an answer),
 * and decides with `markedForSend`, which reads such an `off` like
 * `unknown`. A forward, a poll, an upload and a scheduled message decide
 * with `markedForSend` as well: their screens ask on open (`confirmOff`)
 * and again before they send, and `version` changes with every answer, so
 * an open screen reads an answer that left the state as it was. Every
 * other screen keeps `markedFor` and never waits.
 *
 * A chat the server refused a plain write in for the mark stays marked for
 * `markedForSend` until a list answer, `noteCleared` or `reset`: an answer
 * that the marks are switched off does not take it back.
 *
 * What this app learns while a request is pending (a mark noted, a mark
 * cleared) is applied again on top of that request's answer, so an answer
 * that left the server before the change cannot undo it.
 *
 * The last answer "off" is kept per signed-in account in storage (only the
 * state, never a channel id; only the server's `FeatureDisabled`, never a
 * missing route), so an account on a node with the marks
 * switched off starts as `off` after a reload instead of `unknown`, and its
 * first send in a chat that does not look encrypted waits for nothing. It
 * is only a starting point: every connect still loads, a list answer or
 * `reset()` removes it, and a server refusal for the mark shows the marks
 * are on after all and removes it too.
 *
 * Imports only `solid-js`, the import-free `apiErrorType.ts` and
 * `encryptedOnlyLatch.ts` (for the signed-in account), loadable by
 * `node --test`. Signals are made inside `createDmMarks`, never while the
 * module loads (specs that bundle `e2ee.ts` stub `solid-js` without
 * `createSignal`).
 */
import { type Accessor, createSignal } from "solid-js";

import {
  ENCRYPTED_ONLY_BLOCKED_ERROR_NAME,
  ENCRYPTION_REQUIRED_ERROR_TYPE,
  apiErrorType,
  encryptionRequiredSide,
} from "./apiErrorType.ts";
import { latchAccountId } from "./encryptedOnlyLatch.ts";

/** How old the last answer may be before `refreshIfStale` asks again (ms) */
export const DM_MARKS_TTL_MS = 60_000;

/** The longest `refreshIfStale` waits for an answer (ms) */
export const DM_MARKS_WAIT_MS = 3_000;

/** How long one request may stay pending before it is given up (ms) */
export const DM_MARKS_ATTEMPT_MS = 15_000;

/**
 * After requests that ended without an answer (failed or given up), how
 * long `refreshIfStale` waits before asking again: one entry per failure in
 * a row, and `DM_MARKS_TTL_MS` after the last entry (ms)
 */
export const DM_MARKS_RETRY_MS: readonly number[] = [5_000, 15_000];

export type DmMarkState = "unknown" | "off" | "on";

/** What the stored answer holds: the only state ever stored */
export const DM_MARKS_STORED_OFF = "off";

/**
 * Storage key of the last answer "off" for one account.
 * @param userId Signed-in account
 * @returns Key
 */
export function dmMarksOffKey(userId: string): string {
  return `e2ee-dm-marks-off:${userId}`;
}

/** The part of `Storage` the store uses */
export type DmMarksStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

/** What the store needs from the outside world */
export interface DmMarksDeps {
  /** stoat.js `client.fetchEncryptedDmMarks`: channel ids of marked DMs */
  fetchMarks: () => Promise<string[]>;
  /** Whether a load error is the server's `FeatureDisabled` for the marks */
  isFeatureDisabled: (error: unknown) => boolean;
  /**
   * Whether a load error says the server has no marks route. Read as `off`
   * for this session only: never stored.
   */
  isRouteMissing?: (error: unknown) => boolean;
  /** Current time in ms (tests) */
  now?: () => number;
  /**
   * The signed-in account, which the stored "off" belongs to. Without it
   * (or without an account) nothing is read or written.
   */
  accountId?: () => string | undefined;
  /** Where the last "off" is kept; none (or a throwing one) keeps nothing */
  storage?: () => DmMarksStorage | null | undefined;
}

/** One store of the marked direct messages and its loader */
export interface DmMarks {
  /**
   * The store's state. Reactive. Before any answer this session it is
   * `off` when the account's last answer was "off" (kept in storage), else
   * `unknown`.
   */
  state: Accessor<DmMarkState>;
  /**
   * Whether this direct message counts as marked. Reactive.
   * - `on`: the server listed it, or this app learned it since
   * - `off`: never
   * - `unknown`: `likelyEncrypted`, or the server refused a plain write
   *   there
   * @param channelId Direct message channel id
   * @param likelyEncrypted Whether this device thinks the conversation is
   * encrypted (the peer advertises encryption, or a native record exists)
   */
  markedFor(channelId: string, likelyEncrypted: boolean): boolean;
  /**
   * `markedFor` for a send about to go out unencrypted: an `off` that is
   * not fresh (`offFresh`) is read like `unknown`, and a chat the server
   * refused a plain write in for the mark is marked whatever the state
   * (until a list answer, `noteCleared` or `reset`). Reactive in the same
   * signals as `markedFor` and in `version`; the age of an `off` is read,
   * not tracked.
   * @param channelId Direct message channel id
   * @param likelyEncrypted As for `markedFor`
   */
  markedForSend(channelId: string, likelyEncrypted: boolean): boolean;
  /**
   * Changes with every answer (a list, or the marks switched off, also
   * when the state stays as it was), with a server refusal for the mark
   * and with `reset`. Reactive.
   */
  version: Accessor<number>;
  /**
   * Whether the state is `off` from this session's own answer, given
   * within the TTL, and no server refusal for the mark came since. Not
   * reactive.
   */
  offFresh(): boolean;
  /**
   * Ask again when the last answer is older than the TTL (or there is
   * none), unless a request that got no answer ended less than its retry
   * delay ago (`DM_MARKS_RETRY_MS`). Never rejects. Resolves within
   * `DM_MARKS_WAIT_MS` even if the request hangs (the request keeps
   * going), and at once while the state is `off` (a stale `off` still
   * asks, without waiting).
   */
  refreshIfStale(): Promise<void>;
  /**
   * For a send about to go out unencrypted in a chat that looks encrypted:
   * when the state is `off` but not fresh (`offFresh`), ask now (joining a
   * request already pending) and wait for its answer, at most
   * `DM_MARKS_WAIT_MS`. Inside the retry delay after a request without an
   * answer (`DM_MARKS_RETRY_MS`) it asks nothing and resolves at once: the
   * `off` stays not fresh, so the send still reads it like `unknown`.
   * Otherwise resolves at once. Never rejects.
   */
  confirmOff(): Promise<void>;
  /**
   * Ask now, whatever the TTL says. Never rejects. Joins a request already
   * pending. Not meant to be awaited on render.
   */
  load(): Promise<void>;
  /**
   * An encrypted send that carried the mark succeeded: the server marked
   * this direct message. Applies only while the state is `on`.
   */
  noteSendMarked(channelId: string): void;
  /**
   * The server refused a plain write here because the direct message is
   * marked. Applies while the state is `on` or `unknown`; the state stays
   * as it is. An `off` read only from storage is taken back first: the
   * refusal shows the marks are on. While this session's state is `off`
   * the refusal contradicts it: the chat is recorded as marked (read by
   * `markedForSend`), that `off` is no longer fresh, a request still
   * pending is dropped (it may have been sent before the refusal), and the
   * store asks again at once. Whatever the state, `markedForSend` counts
   * the chat as marked until a list answer, `noteCleared` or `reset`.
   */
  noteServerRefusedDm(channelId: string): void;
  /** The mark was taken off this direct message. */
  noteCleared(channelId: string): void;
  /**
   * Sign-out or another account: back to `unknown` with nothing marked,
   * and the stored "off" of the account signed in until now removed. A
   * request still pending is dropped, its answer never lands.
   */
  reset(): void;
}

/** A change this app learned, kept to apply over a pending answer */
interface Note {
  channelId: string;
  marked: boolean;
}

/** One request, and what was learned while it was pending */
interface Attempt {
  promise: Promise<void>;
  notes: Note[];
  done: boolean;
}

/**
 * Whether a load error is the server switching the marks off: the parsed
 * API error body `{ type: "FeatureDisabled", feature: "e2ee_dm_mark" }`
 * that stoat.js rejects with. A `FeatureDisabled` for anything else is an
 * ordinary failure and changes nothing.
 * @param error What `fetchEncryptedDmMarks` rejected with
 * @returns True for the marks' own `FeatureDisabled`
 */
export function isDmMarkFeatureDisabled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === "FeatureDisabled" &&
    (error as { feature?: unknown }).feature === "e2ee_dm_mark"
  );
}

/**
 * Whether a load error says this server has no marks route at all: a
 * server without it answers 404 for `GET /e2ee/dm_marks`. stoat.js keeps
 * only the body, so the 404 is read from it: a `NotFound` error body, the
 * JSON of the web framework's default 404 (`{ error: { code: 404 } }`), or
 * a text page that says "404" and "not found". The marks route itself
 * never answers `NotFound`.
 * @param error What `fetchEncryptedDmMarks` rejected with
 * @returns True for a missing route
 */
export function isDmMarksRouteMissing(error: unknown): boolean {
  if (typeof error === "string") {
    return /\b404\b/.test(error) && /not found/i.test(error);
  }
  if (typeof error !== "object" || error === null) return false;
  if ((error as { type?: unknown }).type === "NotFound") return true;
  const inner = (error as { error?: unknown }).error;
  return (
    typeof inner === "object" &&
    inner !== null &&
    (inner as { code?: unknown }).code === 404
  );
}

/**
 * Whether the server refused a plain write because the direct message
 * carries its encrypted mark: its `EncryptionRequired` body with side
 * `dm`, which a send that fails passes to `noteServerRefusedDm`. The app's
 * own guard refusing with the same reason is not the server's answer and
 * does not count.
 * @param error What the write rejected with
 * @returns True for the server's refusal
 */
export function serverRefusedDm(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === ENCRYPTED_ONLY_BLOCKED_ERROR_NAME
  ) {
    return false;
  }
  return (
    apiErrorType(error) === ENCRYPTION_REQUIRED_ERROR_TYPE &&
    encryptionRequiredSide(error) === "dm"
  );
}

/**
 * A fresh store. The app uses the single instance from `dmMarks()` below;
 * specs build their own.
 * @param deps Loader, error check and clock
 * @returns The store
 */
export function createDmMarks(deps: DmMarksDeps): DmMarks {
  // Read through `Date` at each call, so a clock swapped in later counts
  const now = deps.now ?? (() => Date.now());

  /** What this session's answers say; `unknown` until one lands */
  const [known, setKnown] = createSignal<DmMarkState>("unknown");
  const [marks, setMarks] = createSignal<ReadonlySet<string>>(new Set());
  /** Bumped whenever a stored "off" is written or removed */
  const [storedVersion, setStoredVersion] = createSignal(0);
  /** Bumped by every answer, a server refusal for the mark and `reset` */
  const [version, setVersion] = createSignal(0);
  const bump = () => setVersion((value) => value + 1);
  /**
   * Chats the server refused a plain write in for the mark, since the last
   * list answer: an answer that the marks are off keeps them
   */
  const [refused, setRefused] = createSignal<ReadonlySet<string>>(new Set());
  let refusedNow: ReadonlySet<string> = new Set();

  function setRefusedNow(next: ReadonlySet<string>) {
    if (next === refusedNow) return;
    refusedNow = next;
    setRefused(next);
  }

  // Plain copies for the store's own decisions, so nothing here subscribes
  // a caller's computation to the signals. Written only by `commit`.
  let stateNow: DmMarkState = "unknown";
  let marksNow: ReadonlySet<string> = new Set();

  /**
   * Bumped by `reset`, and by a server refusal while `off`: an answer from
   * before it is dropped
   */
  let generation = 0;
  /** The request in flight, if any */
  let pending: Attempt | undefined;
  /**
   * When the last answer landed (a list, or the marks switched off). A
   * request that failed or was given up is no answer and leaves it.
   */
  let lastAnswered: number | undefined;
  /** Requests in a row that ended without an answer */
  let failures = 0;
  /** After a request without an answer: `refreshIfStale` waits until then */
  let retryAt: number | undefined;

  /** Per account: whether its stored answer is "off". Read once each. */
  const storedOff = new Map<string, boolean>();

  function account(): string | undefined {
    try {
      return deps.accountId?.() || undefined;
    } catch {
      return undefined;
    }
  }

  function storage(): DmMarksStorage | undefined {
    try {
      return deps.storage?.() ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether the account's last answer, as stored, was "off" */
  function readStoredOff(userId: string | undefined): boolean {
    if (!userId) return false;
    let off = storedOff.get(userId);
    if (off === undefined) {
      try {
        off = storage()?.getItem(dmMarksOffKey(userId)) === DM_MARKS_STORED_OFF;
      } catch {
        off = false;
      }
      storedOff.set(userId, off);
    }
    return off;
  }

  /** Store the answer "off" for the account, or remove it */
  function writeStoredOff(userId: string | undefined, off: boolean) {
    if (!userId || readStoredOff(userId) === off) return;
    storedOff.set(userId, off);
    try {
      const store = storage();
      if (off) store?.setItem(dmMarksOffKey(userId), DM_MARKS_STORED_OFF);
      else store?.removeItem(dmMarksOffKey(userId));
    } catch {
      // Storage that refuses keeps this page's copy only.
    }
    setStoredVersion((value) => value + 1);
  }

  /** An `unknown` session reads as `off` when the account stored "off" */
  function withStored(
    session: DmMarkState,
    userId: string | undefined,
  ): DmMarkState {
    return session === "unknown" && readStoredOff(userId) ? "off" : session;
  }

  function state(): DmMarkState {
    storedVersion();
    return withStored(known(), account());
  }

  /** The state for the store's own decisions */
  function stateAtOnce(): DmMarkState {
    return withStored(stateNow, account());
  }

  function commit(next: DmMarkState, nextMarks: ReadonlySet<string>) {
    stateNow = next;
    marksNow = nextMarks;
    setKnown(next);
    setMarks(nextMarks);
  }

  function withMark(
    base: ReadonlySet<string>,
    channelId: string,
    marked: boolean,
  ): ReadonlySet<string> {
    if (base.has(channelId) === marked) return base;
    const next = new Set(base);
    if (marked) next.add(channelId);
    else next.delete(channelId);
    return next;
  }

  /** Record a change, and keep it for the pending answer */
  function note(channelId: string, marked: boolean) {
    commit(stateNow, withMark(marksNow, channelId, marked));
    pending?.notes.push({ channelId, marked });
  }

  function start(): Attempt {
    const startedIn = generation;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const attempt: Attempt = {
      promise: Promise.resolve(),
      notes: [],
      done: false,
    };

    /** Whether this attempt may still change the store */
    const live = () => !attempt.done && generation === startedIn;

    /**
     * End the attempt; free the slot. An answer starts the TTL; no answer
     * only sets when to ask again.
     */
    const finish = (answered: boolean) => {
      attempt.done = true;
      clearTimeout(timer);
      if (pending === attempt) pending = undefined;
      if (generation !== startedIn) return;
      const at = now();
      if (answered) {
        lastAnswered = at;
        failures = 0;
        retryAt = undefined;
      } else {
        failures++;
        retryAt = at + (DM_MARKS_RETRY_MS[failures - 1] ?? DM_MARKS_TTL_MS);
      }
    };

    const giveUp = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        // Given up: the request may still answer, and that answer is
        // dropped.
        if (live()) finish(false);
        resolve();
      }, DM_MARKS_ATTEMPT_MS);
    });

    const request = Promise.resolve()
      .then(() => deps.fetchMarks())
      .then(
        (channels) => {
          if (!live()) return;
          if (
            !Array.isArray(channels) ||
            !channels.every((id) => typeof id === "string")
          ) {
            // Not a list: no answer, nothing changes.
            finish(false);
            return;
          }
          let next: ReadonlySet<string> = new Set(channels);
          for (const change of attempt.notes) {
            next = withMark(next, change.channelId, change.marked);
          }
          finish(true);
          commit("on", next);
          // The list decides now; a refusal noted meanwhile is in `next`
          if (refusedNow.size > 0) setRefusedNow(new Set());
          writeStoredOff(account(), false);
          bump();
        },
        (error: unknown) => {
          if (!live()) return;
          let disabled = false;
          let missing = false;
          try {
            disabled = deps.isFeatureDisabled(error);
          } catch {
            // An error check that throws answers "not switched off".
          }
          if (!disabled) {
            try {
              missing = deps.isRouteMissing?.(error) === true;
            } catch {
              // As above: not a missing route.
            }
          }
          finish(disabled || missing);
          if (disabled || missing) {
            // The chats the server refused for the mark stay marked for a
            // send (`refused`)
            commit("off", new Set());
            // Only the server's own answer is kept: a missing route counts
            // for this session and leaves what is stored as it is.
            if (disabled) writeStoredOff(account(), true);
            bump();
          }
          // Any other failure keeps what is known, and what is stored.
        },
      )
      .catch(() => {
        // Never rejects.
      });

    attempt.promise = Promise.race([request, giveUp]).then(() => {
      clearTimeout(timer);
    });
    pending = attempt;
    return attempt;
  }

  function load(): Promise<void> {
    return (pending ?? start()).promise;
  }

  /** Whether the last answer is younger than the TTL */
  function answerFresh(at: number): boolean {
    return lastAnswered !== undefined && at - lastAnswered < DM_MARKS_TTL_MS;
  }

  /** Wait for a request, at most `DM_MARKS_WAIT_MS` */
  async function waitBounded(attempt: Attempt): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DM_MARKS_WAIT_MS);
    });
    try {
      await Promise.race([attempt.promise, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshIfStale(): Promise<void> {
    const at = now();
    if (answerFresh(at)) return;
    let attempt = pending;
    if (!attempt) {
      // The last request got no answer: ask again only after its delay
      if (retryAt !== undefined && at < retryAt) return;
      attempt = start();
    }
    // Switched off (this session, or as stored): ask, but never make a send
    // wait for it.
    if (stateAtOnce() === "off") return;
    await waitBounded(attempt);
  }

  function offFresh(): boolean {
    return stateNow === "off" && answerFresh(now());
  }

  async function confirmOff(): Promise<void> {
    if (stateAtOnce() !== "off" || offFresh()) return;
    let attempt = pending;
    if (!attempt) {
      // Inside the retry delay: no request, and the off stays not fresh
      if (retryAt !== undefined && now() < retryAt) return;
      attempt = start();
    }
    await waitBounded(attempt);
  }

  function markedFor(channelId: string, likelyEncrypted: boolean): boolean {
    switch (state()) {
      case "on":
        return marks().has(channelId);
      case "off":
        return false;
      case "unknown":
        return marks().has(channelId) || likelyEncrypted;
    }
  }

  function markedForSend(channelId: string, likelyEncrypted: boolean): boolean {
    // Re-read on every answer, even one that leaves the state as it was:
    // it can make an `off` fresh
    version();
    if (refused().has(channelId)) return true;
    if (state() === "off" && !offFresh()) {
      return marks().has(channelId) || likelyEncrypted;
    }
    return markedFor(channelId, likelyEncrypted);
  }

  function noteSendMarked(channelId: string) {
    if (stateNow !== "on") return;
    note(channelId, true);
  }

  function noteServerRefusedDm(channelId: string) {
    // The server refused for the mark: the marks are on, whatever the
    // account's last stored answer said.
    writeStoredOff(account(), false);
    if (stateNow === "off") {
      // This session's answer said off: no longer trusted. A request still
      // pending may have been sent before the refusal, so its answer (an
      // off that would be fresh again) is dropped, and a new one asks.
      lastAnswered = undefined;
      generation++;
      pending = undefined;
      start();
    }
    // Kept over the new request's answer too
    note(channelId, true);
    // And over an answer that the marks are off, until a list answer
    setRefusedNow(withMark(refusedNow, channelId, true));
    bump();
  }

  function noteCleared(channelId: string) {
    note(channelId, false);
    setRefusedNow(withMark(refusedNow, channelId, false));
  }

  function reset() {
    // The account signed in until now: its stored "off" goes with it
    writeStoredOff(account(), false);
    generation++;
    pending = undefined;
    lastAnswered = undefined;
    failures = 0;
    retryAt = undefined;
    commit("unknown", new Set());
    if (refusedNow.size > 0) setRefusedNow(new Set());
    bump();
  }

  return {
    state,
    markedFor,
    markedForSend,
    version,
    offFresh,
    refreshIfStale,
    confirmOff,
    load,
    noteSendMarked,
    noteServerRefusedDm,
    noteCleared,
    reset,
  };
}

/** Where the app's store loads from: the current client's request */
let source: (() => Promise<string[]>) | undefined;

/**
 * Point the app's store at the current client. The controller calls this
 * whenever it makes a new client, then resets the store.
 * @param fetchMarks The new client's `fetchEncryptedDmMarks`, or undefined
 */
export function bindDmMarksSource(
  fetchMarks: (() => Promise<string[]>) | undefined,
): void {
  source = fetchMarks;
}

/**
 * The app's single store, made on first use rather than at import: specs
 * that bundle a module importing this one stub `solid-js` without
 * `createSignal`, so nothing here may run while the module loads.
 */
let store: DmMarks | undefined;

/**
 * The app's store of encrypted direct message marks, for the signed-in
 * account. A server without the marks route counts as switched off, the
 * same as its `FeatureDisabled`: it keeps no marks. Only for this session,
 * though: only `FeatureDisabled` is kept in storage. The signed-in account
 * is the stored session's (`bindLatchAccount`, bound at sign-in before the
 * client connects, unbound after sign-out), and its last "off" is kept in
 * localStorage.
 * @returns The store
 */
export function dmMarks(): DmMarks {
  return (store ??= createDmMarks({
    fetchMarks: () =>
      source
        ? source()
        : Promise.reject(new Error("No client to load the DM marks")),
    isFeatureDisabled: isDmMarkFeatureDisabled,
    isRouteMissing: isDmMarksRouteMissing,
    accountId: () => latchAccountId(undefined),
    storage: () => globalThis.localStorage,
  }));
}
