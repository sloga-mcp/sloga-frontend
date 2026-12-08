// Test-only support for the session-level `MlsCallSession` specs
// (`mlsCallSession.heal.test.ts`, `mlsCallSession.joinrace.test.ts`). Nothing
// in the app imports this file.
//
// The world drives the REAL join ladder, rotation seam and reconcile against a
// fake bridge, installer and media binding under fake timers: a Proxy bridge
// that throws on any method a path touches without a stub, an installer that
// posts entries and awaits between them (and can raise in that gap), and a
// binding that records every media-plane state change.
//
// Its roster is N members, not two. The 2-party world could not express the
// failure the 2026-09-07 legs found: the member that SERVES a membership
// change commits and installs first, so it is structurally never behind — only
// a NON-SERVING bystander races, and with two members the rejoiner and the
// only remote are the same device, which collapses the two roles into one.
//
// A world is also ONE DEVICE: its own identity (`me`), its own native store
// and its own page. `newWorld` gives it a private delivery service that
// answers every submit `Won` and fans nothing out, so every envelope a spec
// wants is one it scripts. `newFleet` seats several worlds on ONE shared
// delivery service (`Ds`) instead: the DS arbitrates their submits, fans
// their commits, Welcomes and join intents to each other and answers their
// refetches, so the order a membership change reaches each seat EMERGES from
// the real ladders rather than being placed by hand.
//
// Two pieces of the bridge are the REAL modules, not stubs of them: each page's
// pre-sink hold is an `MlsInboundBuffer` fed through `mlsHoldVerdict`, and its
// kept-group registry, claims, recency records and resume prefetch are
// `mlsResumeKeep.ts` (plan R-W2-1). The DS keeps a mailbox per seat device
// that only an ack empties, and a page's WS connect drains it, so what a seat
// sees after a reload or a reconnect is what bonfire would hand it.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";

import type {
  E2EEBridge,
  EnvelopeDisposition,
  MlsCallCreated,
  MlsCallState,
  MlsClaimResult,
  MlsCommitInfo,
  MlsEnvelope,
  MlsFrameKey,
  MlsFrameKeys,
  MlsHttpResult,
  MlsJoinIntentPayload,
  MlsJoinRequest,
  MlsMemberDevice,
  MlsProcessOutcome,
  MlsSessionSink,
  MlsSinkEvent,
  MlsSubmitCommit,
  ResponseCreateMlsGroup,
  ResponseSubmitMlsCommit,
} from "@revolt/client";

import { classifyEnvelopeError } from "../client/mlsEnvelopeClassify.ts";
import {
  mlsHoldVerdict,
  MlsInboundBuffer,
} from "../client/mlsInboundBuffer.ts";
import {
  type ResumeStorage,
  clearResumeRecord,
  KeptLocalGroups,
  prefetchResume,
  writeResumeRecord,
} from "../client/mlsResumeKeep.ts";
import { chipStateFrom } from "./chipInputs.ts";
import {
  type LocalPublicationEncryption,
  ENCRYPTION_TYPE_GCM,
} from "./localPublicationEncryption.ts";
import {
  type ChipLatch,
  type ChipState,
  type DecodeWitness,
  type LoudLatchMeta,
  callBanner,
  DECODE_WITNESS_UNAVAILABLE,
  summarizeDecodeWitness,
} from "./mlsCallModePolicy.ts";
import type {
  KeyInstaller,
  MediaEncryptionState,
  MlsCallSession,
  MlsCallSessionDeps,
  MlsMediaBinding,
  PublishGateReason,
} from "./mlsCallSession.ts";
import { welcomeVerdict } from "./mlsRejoinPolicy.ts";

// The session imports its siblings without extensions (Vite resolves them);
// Node's ESM loader does not, so a bare relative specifier gets `.ts`
// appended before the default resolution runs. Type-only imports (the
// `@revolt/client` alias) are stripped and never reach the loader.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        // Not a `.ts` sibling — let the default resolution report it.
      }
    }
    return nextResolve(specifier, context);
  },
});

const { MlsCallSession: Session, lagAction } =
  await import("./mlsCallSession.ts");

// ---- The cast ---------------------------------------------------------------

export const SELF: MlsMemberDevice = { user_id: "alice", device_id: "devA" };
export const PEER: MlsMemberDevice = { user_id: "bob", device_id: "devB" };
/** The third member — the BYSTANDER seat, which only a 3+ party call has. */
export const THIRD: MlsMemberDevice = { user_id: "carol", device_id: "devC" };
export const GROUP = "group-1";
/** The heal settle (`LOUD_HEAL_SETTLE_MS` = `RESECURE_ESCALATE_MS`). */
export const HEAL_SETTLE_MS = 10_000;
/** The join-race hold's bound (`JOIN_RACE_DEFER_MS` = `MEMBERSHIP_OBSERVED_MS`). */
export const JOIN_RACE_DEFER_MS = 20_000;
/** `LEAVE_GRACE_MS` — after this the grace entry is DELETED and the Remove runs. */
export const LEAVE_GRACE_MS = 10_000;
/**
 * `SUBMIT_TIMEOUT_MS`: `#stageAndSubmit` races `mlsSubmitCommit` against its
 * own timer for this long. A submit held past it (`holdSubmit`) rejects into
 * the timeout arm; releasing the hold afterwards changes nothing.
 */
export const SUBMIT_TIMEOUT_MS = 10_000;
/**
 * `LAG_DESYNC_THRESHOLD` (native `keys.rs`): a gap refetch that finds the
 * group this many epochs past the one it asked from makes `#gapRefetchInline`
 * schedule `#rejoinFresh`. `receiverLag` checks it against the session's own
 * `lagAction`.
 */
const LAG_DESYNC_THRESHOLD = 12;

export const identityOf = (m: MlsMemberDevice) => `${m.user_id}:${m.device_id}`;
export const SELF_ID = identityOf(SELF);
export const PEER_ID = identityOf(PEER);
export const THIRD_ID = identityOf(THIRD);

/** A seat's identity: the type of `SELF`, `PEER` and `THIRD`. */
export type Identity = MlsMemberDevice;

type BridgeStubs = { [K in keyof E2EEBridge]?: E2EEBridge[K] };
type FetchCommitsResult = Awaited<ReturnType<E2EEBridge["mlsFetchCommits"]>>;
type SubmitCommitResult = Awaited<ReturnType<E2EEBridge["mlsSubmitCommit"]>>;
type CreateGroupResult = Awaited<ReturnType<E2EEBridge["mlsCreateGroup"]>>;
/** `MlsCtlPayload` — not re-exported by `@revolt/client`, so read off the bridge. */
type CtlPayload = Awaited<ReturnType<E2EEBridge["callAnnounce"]>>;

/** The host's `resumePrefetch` session dep (`state.tsx` starts it per connect). */
export type ResumePrefetchDep = NonNullable<
  MlsCallSessionDeps["resumePrefetch"]
>;

/** The host's `abortResumePrefetch` dep: aborts THAT prefetch (W2R-M1). */
export type AbortResumePrefetchDep = NonNullable<
  MlsCallSessionDeps["abortResumePrefetch"]
>;

/**
 * What the host hands a new session (`World.boot` / `World.connect`): the
 * spec's own `resumePrefetch` / `abortResumePrefetch`, each only when given,
 * or `prefetchFromBridge` for one started on the live page's bridge under a
 * controller of the harness's, as `state.tsx` starts one per connect.
 */
export interface ConnectOptions {
  resumePrefetch?: ResumePrefetchDep;
  abortResumePrefetch?: AbortResumePrefetchDep;
  prefetchFromBridge?: boolean;
  /**
   * The session's `confirmFallbackAllowed` dep for this connect. Absent ⇒
   * the world's `confirmFallbackAllowed` (`true` unless a spec says
   * otherwise: every shell but iOS, today's routing, passed explicitly).
   */
  confirmFallbackAllowed?: boolean;
  /**
   * The session's `plaintextForbidden` dep for this connect. Absent ⇒ the
   * world's `plaintextForbidden` (`false` unless a spec says otherwise: an
   * Automatic or Open call, every call before the setting existed).
   */
  plaintextForbidden?: boolean;
}

/**
 * One webview page's lifetime. A page death (`Fleet.reload`) marks it dead,
 * and from then on its bridge and media binding answer nothing: the session
 * that ran on it can no longer reach native state, the DS or the UI.
 */
interface Page {
  dead: boolean;
  /** The page's `startupWipeTokens`: module state, so fresh per page. */
  readonly tokens: Set<string>;
  /** The bridge's pre-sink hold (`#mlsBuffer`): the real buffer, per page. */
  readonly buffer: MlsInboundBuffer;
  /**
   * The bridge's kept-group registry: the real one, per page. Its entries
   * and timers are page memory, so a page death takes them (`timers`); the
   * rows it kept are native and stay, and the next page can reach them only
   * through the seat's recency records.
   */
  readonly kept: KeptLocalGroups;
  /** Every keep timer this page armed that has neither fired nor been cleared. */
  readonly timers: Set<unknown>;
  /**
   * The live connect's prefetch controller (`prefetchFromBridge`), as
   * `state.tsx` holds one per connect attempt: aborted by a hang-up and by
   * the page's death, so a prefetch the page abandoned can never run its
   * `giveUp` afterwards. `null` when the connect started none.
   */
  prefetchAbort: AbortController | null;
}

/** A bridge that throws on any method the ladder touches without a stub. */
function fakeBridge(stubs: BridgeStubs, page: Page): E2EEBridge {
  return new Proxy({} as E2EEBridge, {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (page.dead) return deadRoute(prop);
      const stub = stubs[prop as keyof E2EEBridge];
      if (!stub) throw new Error(`bridge.${String(prop)} is not stubbed`);
      return stub;
    },
  });
}

/**
 * What a dead page's bridge answers: nothing, ever. An async method never
 * settles (the continuation that awaited it died with the page), and the
 * synchronous ones do nothing (a claim finds nothing, a release frees
 * nothing to adopt, a keep keeps nothing, so no recency record may follow
 * it). Nothing is recorded: the page made no call.
 */
function deadRoute(prop: string): unknown {
  switch (prop) {
    case "ackEnvelopes":
    case "touchResumeRecord":
    case "clearResumeRecord":
      return () => {};
    case "claimKeptLocalGroup":
      return () => null;
    case "keepLocalGroup":
    case "releaseKeptGroup":
      return () => false;
    case "registerMlsSink":
      return () => () => {};
    default:
      return () => new Promise<never>(() => {});
  }
}

/**
 * Native's `MlsGroupNotFound`: the group is not in the local store. Exported
 * for `rejections`: `mls_call_process` answers it for any envelope of a group
 * a leave-clean wiped (`load_group`), such as the one `#rebaseInline`
 * synthesizes from a stale `Lost` (see `answerSubmitOnce`).
 */
export function groupNotFound(groupId: string): Error {
  return Object.assign(new Error("mls_group_not_found"), {
    type: "mls_group_not_found",
    group_id: groupId,
  });
}

/**
 * Native's `declined`: the user cancelled the BLOCKING downgrade dialog
 * (`e2ee_call_confirm_downgrade`). Crosses IPC as `{ type: "declined" }`;
 * raised here as an `Error` carrying it, as every native failure in this
 * world is. The session discriminates on `type` only.
 */
export function declined(): Error {
  return Object.assign(new Error("declined"), { type: "declined" });
}

/** Native's `Error::Mls { code }` (e2ee-core `mls_err`). */
function mlsCode(code: string): Error {
  return Object.assign(new Error(`mls: ${code}`), { type: "mls", code });
}

/**
 * Native's `MlsEpochGap`: `process_commit` got a commit past `last_epoch + 1`
 * and applies nothing (invariant 10).
 */
function epochGap(groupId: string, expected: number, got: number): Error {
  return Object.assign(new Error("mls_epoch_gap"), {
    type: "mls_epoch_gap",
    group_id: groupId,
    expected,
    got,
  });
}

/**
 * Native's `MlsPoisonedEpoch`: the WINNING commit for `epoch` failed to
 * apply, so the row is `poisoned` and every later commit reports it too.
 */
function poisonedEpoch(groupId: string, epoch: number): Error {
  return Object.assign(new Error("mls_poisoned_epoch"), {
    type: "mls_poisoned_epoch",
    group_id: groupId,
    epoch,
  });
}

/**
 * A seat's pin for a peer device, as native's `verify_leaf_credential`
 * (`mls/credential.rs`) reads it: `active` verifies; `revoked` (the peer's
 * status is not Active, as `revoke_peer_device` leaves it) is refused
 * `identity_changed`; `unpinned` (no `peers` row) is refused
 * `unknown_identity`.
 */
export type PinState = "active" | "revoked" | "unpinned";

/**
 * Native's `MlsLeafRejected`, in the shape every shell hands a `catch`: a
 * PLAIN object, not an `Error` (Tauri's serde-tagged error, Electron's napi
 * and Android's uniffi JSON all deliver the fields as they are). Only the
 * two reasons `PinState` produces are modelled.
 */
export interface LeafRejected {
  type: "mls_leaf_rejected";
  user_id: string;
  device_id: string;
  reason: "identity_changed" | "unknown_identity";
}

/** The `LeafRejected` native raises for `device` under the pin `state`. */
export function leafRejected(
  device: MlsMemberDevice,
  state: Exclude<PinState, "active">,
): LeafRejected {
  return {
    type: "mls_leaf_rejected",
    user_id: device.user_id,
    device_id: device.device_id,
    reason: state === "revoked" ? "identity_changed" : "unknown_identity",
  };
}

/** Native's `MlsUnsolicitedWelcome`: no own join intent for the group. */
function unsolicitedWelcome(groupId: string): Error {
  return Object.assign(new Error("mls_unsolicited_welcome"), {
    type: "mls_unsolicited_welcome",
    group_id: groupId,
  });
}

/**
 * Native's `MlsNotConfirmed`: `mls_call_announce` for a channel whose
 * downgrade the user never confirmed in the native dialog (fold ME-12).
 */
function notConfirmed(groupId: string): Error {
  return Object.assign(new Error("mls_not_confirmed"), {
    type: "mls_not_confirmed",
    group_id: groupId,
  });
}

/** A non-2xx the bridge's `#apiMls` does not map to an outcome: it throws. */
function dsFailure(method: string, path: string, status: string): Error {
  return new Error(`E2EE MLS ${method} ${path} failed: ${status}`);
}

/**
 * `wait`, unless `signal` aborts first: then an `AbortError`, as the
 * transport's fetch rejects on its signal (already aborted: at once).
 */
function abortable(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  const aborted = () =>
    new DOMException("This operation was aborted", "AbortError");
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    void wait.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * A stub assertion that fails the RUNNING spec even when the session catches
 * what the stub throws. The stubs used to `assert` inside the session's own
 * promise chain, which failed a spec only because the rejection escaped the
 * drain (`#pump`); once the drain catches a step's throw, that assertion
 * would go silent and an unscripted call would read as a handled one.
 *
 * So the failure is ALSO raised as a detached `Promise.reject`: an unhandled
 * rejection node:test charges to the test that is running (`fail` > 0). A
 * `queueMicrotask` throw does NOT do that (measured, node 24.18): the test
 * passes and the file gets its own "asynchronous activity after the test
 * ended" failure, an extra test in the counts, which the mutation runner
 * scores as a PROBLEM rather than a red. The stub still throws the same error,
 * so the session sees the failed call it always saw.
 */
function specFailure(message: string): Error {
  const error = new assert.AssertionError({ message });
  void Promise.reject(error);
  return error;
}

// ---- The delivery service and each seat's native store ----------------------

/** The DS's `REJOIN_OUTSTANDING_WINDOW_SECONDS`, in ms. */
const REJOIN_OUTSTANDING_WINDOW_MS = 30_000;

const sameDevice = (a: MlsMemberDevice, b: MlsMemberDevice) =>
  a.user_id === b.user_id && a.device_id === b.device_id;

/**
 * A leaf array's members in leaf order, blank leaves skipped — the order
 * OpenMLS `members()` yields and `mls_call_state` reports, so a member's
 * index here is the one the admit stagger reads. With no blank leaf it is the
 * array itself, so a roster a spec assigned reads back as the same object.
 */
function membersOf(
  leaves: readonly (MlsMemberDevice | null)[],
): MlsMemberDevice[] {
  return leaves.includes(null)
    ? leaves.filter((m): m is MlsMemberDevice => m !== null)
    : (leaves as MlsMemberDevice[]);
}

/**
 * RFC 9420 tree maintenance, as OpenMLS applies it: a Remove blanks the
 * member's leaf, an Add fills the LEFTMOST blank leaf (or extends the tree),
 * and trailing blank leaves are truncated. So a device removed and re-added
 * comes back at its old index when nothing filled it, which moves every
 * later member's admit stagger back with it.
 */
function applyToLeaves(
  leaves: readonly (MlsMemberDevice | null)[],
  removed: readonly MlsMemberDevice[],
  added: readonly MlsMemberDevice[],
  cast: (m: MlsMemberDevice) => MlsMemberDevice,
): (MlsMemberDevice | null)[] {
  const next = leaves.map((m) =>
    m && removed.some((r) => sameDevice(r, m)) ? null : m,
  );
  for (const member of added) {
    const blank = next.indexOf(null);
    if (blank < 0) next.push(cast(member));
    else next[blank] = cast(member);
  }
  while (next.length > 0 && next[next.length - 1] === null) next.pop();
  return next;
}

/** One group row in a device's native store (`mls_groups` + OpenMLS state). */
export interface NativeGroup {
  channelId: string;
  epoch: number;
  /** Leaf order, `null` for a blank leaf. */
  leaves: (MlsMemberDevice | null)[];
  /** `poisoned` once a winning commit failed to apply (`MlsPoisonedEpoch`). */
  state: "active" | "poisoned";
}

/**
 * A device's native store: everything that lives in the shell, not the
 * webview, and so survives a page death (`Fleet.reload`). Kept apart from
 * the DS's facts, so a seat can lag the DS, or hold a group the DS closed.
 */
export class SeatNative {
  /**
   * Every group row, by id: what `callLocalGroups` lists. Fleet seats only;
   * a one-seat world keeps its GROUP view outside it, and its
   * `callLocalGroups` answers `[]` as it always has.
   */
  readonly localGroups = new Map<string, NativeGroup>();
  /** The row `World.roster` / `World.epoch` read: last created or joined. */
  current: string | null = null;
  /**
   * The commit native holds staged, per group, as `callAdmit` (or, in a
   * fleet, `callRemove`) staged it. `callCommitLost` drops it, and
   * `callLeaveCleanup` marks it `"left"`, because the wipe takes the group
   * (and its pending commit) with it. A leave-clean that FAILS
   * (`failLeaveCleanupOnce`) leaves it staged. `callCommitWon` answers from
   * this as `mls_call_commit_won` does, and deletes it when it merges.
   */
  readonly stagedCommits = new Map<string, MlsSubmitCommit | "left">();
  /**
   * Groups native holds EVICTED. A processed commit that removed this device
   * (`removed_self`) is merged all the same: OpenMLS's `merge_staged_commit`
   * sets the group `Inactive`, and the row stays `active`. Every stage on it
   * then fails `is_operational` with `UseAfterEviction`, which native reports
   * as `Error::Mls` (`add-members` from `mls_call_admit`, `remove-members`
   * from `mls_call_remove`). Only the leave-clean ends it, by wiping the
   * group.
   */
  readonly evicted = new Set<string>();
  /** Groups this device signed a join intent for (`mls_join_intents`). */
  readonly intents = new Set<string>();
  /** Envelope ids native marked processed (`processed_envelopes`). */
  readonly processed = new Set<string>();
  /** The keys the previous install answered with (`previous` of the next). */
  lastKeys: MlsFrameKey[] | null = null;
  /**
   * This device's pins for OTHER devices (the `peers` rows), by
   * `user:device`, holding only the ones that are NOT an Active, verified
   * pin. Empty by default: every peer device is pinned Active, so no leaf is
   * ever rejected and every native read answers as it did before pins were
   * modelled. A row here is set by `World.revokePin` / `World.unpinPeer`;
   * see `pinRejection` for what each one makes native refuse. Native store,
   * so it outlives every page.
   */
  readonly pins = new Map<string, Exclude<PinState, "active">>();
  /**
   * `mls_downgrade_confirmed`: the channels whose whole-call plaintext
   * downgrade the user confirmed in the native dialog. Engine MEMORY, not a
   * table, but the engine is the shell's, so it outlives every page: a
   * Ctrl+R keeps it (W2-M3). Keyed by CHANNEL, so a successor group of the
   * same call inherits it. A confirmed `callConfirmDowngrade` marks it;
   * `callClearDowngrade` removes it, and so does the leave-clean of the
   * channel's last group (`mod.rs` `mls_call_leave_cleanup`). `callAnnounce`
   * is refused `mls_not_confirmed` without it.
   */
  readonly #downgradeConfirmed = new Set<string>();

  /** Whether native holds the downgrade grant for `channelId`. */
  downgradeConfirmed(channelId: string): boolean {
    return this.#downgradeConfirmed.has(channelId);
  }

  /** `mls_call_mark_downgrade_confirmed`, by the group's channel. */
  markDowngradeConfirmed(channelId: string): void {
    this.#downgradeConfirmed.add(channelId);
  }

  /** `mls_call_clear_downgrade_confirmed`, by the group's channel. */
  clearDowngradeConfirmed(channelId: string): void {
    this.#downgradeConfirmed.delete(channelId);
  }
}

/**
 * The tab's `sessionStorage`, as the resume records use it: one per SEAT,
 * because it survives a page reload (Ctrl+R keeps the tab's storage) while
 * every page-memory structure dies.
 */
export class MemoryResumeStorage implements ResumeStorage {
  #items = new Map<string, string>();

  getItem(k: string): string | null {
    return this.#items.get(k) ?? null;
  }

  setItem(k: string, v: string): void {
    this.#items.set(k, String(v));
  }

  removeItem(k: string): void {
    this.#items.delete(k);
  }

  key(i: number): string | null {
    return [...this.#items.keys()][i] ?? null;
  }

  get length(): number {
    return this.#items.size;
  }
}

/** The SFU room: ONE per call, so every seat of a fleet shares it. */
export interface SfuRoom {
  participants: string[];
  /** Each participant's track SIDs. */
  sids: Map<string, string[]>;
}

/** What a submit was, by its fan-out lists (the DS never sees inside it). */
export type DsSubmitKind = "create" | "admit" | "remove" | "update";

/** One submit the DS arbitrated: the first per `(groupId, epoch)` wins. */
export interface DsSubmit {
  /** The submitting seat's identity (`user:device`). */
  seat: string;
  kind: DsSubmitKind;
  groupId: string;
  epoch: number;
  outcome: "won" | "lost";
}

interface DsGroup {
  channelId: string;
  open: boolean;
  epoch: number;
  leaves: (MlsMemberDevice | null)[];
  log: MlsCommitInfo[];
  /** The leaves after each epoch's commit: what that epoch's Welcome seats. */
  leavesAt: Map<number, (MlsMemberDevice | null)[]>;
  /** `mls_join_intents`: when each device (`user:device`) last sent one. */
  intents: Map<string, number>;
}

const copyInfo = (info: MlsCommitInfo): MlsCommitInfo => ({
  ...info,
  added: [...info.added],
  removed: [...info.removed],
});

/**
 * The delivery service: the facts every seat of a fleet shares. It holds
 * the channel's open group, each group's epoch and roster (in leaf order),
 * the commit log with each commit's committer, and every submit it
 * arbitrated, and it pushes what the real routes push:
 *   - a won commit to the group's members BEFORE it, less the committer
 *     (`commits_submit.rs`), and its Welcome to each added device;
 *   - a join intent, as `MlsJoinRequested`, to every seat whose USER is a
 *     member (`.private(member_user)` — the requester's own user included),
 *     flagged `rejoin` when the device is already a member, with the solo,
 *     all-rejoining and sole-stale-sibling closes of `join_intent.rs`.
 *
 * A `newWorld` gets a private one that does none of this: it `arbitrates`
 * nothing, answers every submit `Won` and applies nothing, so a one-seat
 * spec runs exactly as it did before the DS existed.
 *
 * Every pushed envelope is first queued in the recipient device's MAILBOX,
 * as bonfire queues each MLS envelope before pushing it live, and stays
 * there until that device acks it (`ackEnvelopes` → `ack`). A page's WS
 * connect re-delivers the whole mailbox in order (`World.drainMailbox`), so
 * an envelope a dead page never acked reaches the next page again.
 *
 * Not modelled: the roster ceiling (`MAX_MLS_GROUP_MEMBERS`), join-intent
 * slowmode (`MIN_JOIN_INTENT_INTERVAL_SECONDS` — a seat may re-intent at any
 * pace), queue budgets and the drain's envelope cap.
 */
export class Ds {
  readonly channelId: string;
  /** False for a `newWorld`'s private DS: every submit is `Won`. */
  readonly arbitrates: boolean;
  /** Every submit this DS arbitrated, in order. */
  readonly submits: DsSubmit[] = [];
  #groups = new Map<string, DsGroup>();
  #open = new Map<string, string>();
  #latest: string | null = null;
  #seats: World[] = [];
  /** Each seat device's unacked envelopes (`user:device` → in queue order). */
  #mailboxes = new Map<string, MlsEnvelope[]>();
  #minted = 0;
  #envelopes = 0;

  constructor(channelId: string, { arbitrates = false } = {}) {
    this.channelId = channelId;
    this.arbitrates = arbitrates;
  }

  /** The channel's latest group, open or closed; `epoch`/`members`/`log` read it. */
  get groupId(): string | null {
    return this.#latest;
  }

  /** The latest group's epoch, or -1 before any group exists. */
  get epoch(): number {
    return this.#latestGroup()?.epoch ?? -1;
  }

  /** The latest group's roster, in leaf order. */
  get members(): MlsMemberDevice[] {
    const group = this.#latestGroup();
    return group ? [...membersOf(group.leaves)] : [];
  }

  /** The latest group's commit log, ascending by epoch. */
  get log(): MlsCommitInfo[] {
    return this.#latestGroup()?.log.map(copyInfo) ?? [];
  }

  /** `GET /mls/channels/<id>/open_group`: the open group's id, if any. */
  openGroup(channelId: string): string | null {
    return this.#open.get(channelId) ?? null;
  }

  /** The channel of every `requestOpenGroup`, in order, held ones included. */
  readonly openGroupRequests: string[] = [];
  #openGroupFailure: { error: unknown } | null = null;
  #openGroupGate: Promise<void> | null = null;

  /**
   * The same route as a device's bridge requests it (`mlsOpenGroup`), which
   * the resume prefetch reads: `openGroup`'s answer, or `null` for none, as
   * the bridge maps a 404. Recorded in `openGroupRequests` before it waits
   * on `holdOpenGroup`; a scripted `failOpenGroupOnce` rejects it past the
   * hold. With neither it settles as a bare `async` return does.
   *
   * `openGroup` itself stays a plain read of the DS's facts, for specs.
   */
  async requestOpenGroup(
    channelId: string,
    signal?: AbortSignal,
  ): Promise<{ group_id: string } | null> {
    this.openGroupRequests.push(channelId);
    const gate = this.#openGroupGate;
    if (gate) await abortable(gate, signal);
    const failure = this.#openGroupFailure;
    if (failure) {
      this.#openGroupFailure = null;
      throw failure.error;
    }
    const groupId = this.openGroup(channelId);
    return groupId === null ? null : { group_id: groupId };
  }

  /**
   * The next `requestOpenGroup` (any seat's) rejects with `error`, AFTER any
   * open hold is released; later ones answer. The default is what the bridge
   * throws for a non-2xx it does not map (`#apiMls`): `mlsOpenGroup` answers
   * `null` only for a 404 or a 400 `FeatureDisabled` (W2-n3). Scripting a
   * second one before the first is spent fails the spec.
   */
  failOpenGroupOnce(error?: unknown): void {
    assert.equal(
      this.#openGroupFailure,
      null,
      "an open_group failure is already scripted",
    );
    this.#openGroupFailure = {
      error:
        error ??
        dsFailure("GET", `/mls/channels/${this.channelId}/open_group`, "500"),
    };
  }

  /**
   * Suspend every `requestOpenGroup` until the returned function runs: a DS
   * that never answers (W2-n3). One release resumes them all, and each then
   * reads the DS as it is at release; later requests run straight through.
   * A held request whose `signal` aborts rejects with an `AbortError` at
   * once, as the bridge's transport does, and is not resumed.
   */
  holdOpenGroup(): () => void {
    assert.equal(this.#openGroupGate, null, "open_group is already held");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.#openGroupGate = gate;
    return () => {
      // Idempotent, and never clears a LATER hold's gate.
      if (this.#openGroupGate === gate) this.#openGroupGate = null;
      release();
    };
  }

  /**
   * `GET /mls/groups/<id>/commits?from_epoch=`. `userId`, when given, is the
   * caller: the route needs GROUP membership, and answers 404 otherwise.
   */
  fetchCommits(
    groupId: string,
    fromEpoch: number,
    userId?: string,
  ): FetchCommitsResult {
    const group = this.#groups.get(groupId);
    if (
      !group ||
      (userId !== undefined &&
        !membersOf(group.leaves).some((m) => m.user_id === userId))
    ) {
      return { kind: "not_found" };
    }
    return {
      kind: "ok",
      body: {
        commits: group.log.filter((c) => c.epoch >= fromEpoch).map(copyInfo),
        current_epoch: group.epoch,
      },
    };
  }

  /** Every `requestFetchCommits`, in order, held ones included. */
  readonly fetchCommitsRequests: { groupId: string; fromEpoch: number }[] = [];
  #fetchCommitsFailure: { error: unknown } | null = null;
  #fetchCommitsGate: Promise<void> | null = null;

  /**
   * The same route as the resume PREFETCH requests it through a device's
   * bridge (`mlsFetchCommits` on the prefetch's signal): `fetchCommits`'s
   * answer for the caller `userId`, and its `not_found` thrown as the 404
   * `#apiMls` throws (this route maps no outcome). Recorded in
   * `fetchCommitsRequests` before it waits on `holdFetchCommits`; a
   * scripted `failFetchCommitsOnce` rejects it past the hold. With neither
   * it settles as a bare `async` return does.
   *
   * The PREFETCH family (`failFetchCommitsOnce` / `holdFetchCommits` /
   * `fetchCommitsRequests`). Only the prefetch takes this route. Every
   * commits fetch the SESSION makes — the gap refetch, the Welcome currency
   * check and the resume tail — goes through the bridge's `mlsFetchCommits`
   * stub instead, the `World` family (`fetchCommitsAnswer`,
   * `holdGapRefetch`, `failGapRefetchOnce`, the currency default), and in a
   * fleet reads `fetchCommits` there. Neither family reaches the other's
   * fetches.
   */
  async requestFetchCommits(
    groupId: string,
    fromEpoch: number,
    userId: string,
    signal?: AbortSignal,
  ): Promise<FetchCommitsResult> {
    this.fetchCommitsRequests.push({ groupId, fromEpoch });
    const gate = this.#fetchCommitsGate;
    if (gate) await abortable(gate, signal);
    const path = `/mls/groups/${groupId}/commits?from_epoch=${fromEpoch}`;
    const failure = this.#fetchCommitsFailure;
    if (failure) {
      this.#fetchCommitsFailure = null;
      throw failure.error === undefined
        ? dsFailure("GET", path, "500")
        : failure.error;
    }
    const result = this.fetchCommits(groupId, fromEpoch, userId);
    if (result.kind !== "not_found") return result;
    throw dsFailure("GET", path, "404");
  }

  /**
   * The next `requestFetchCommits` (any seat's) rejects with `error`, AFTER
   * any commits hold is released; later ones answer. The default is what
   * the bridge throws for a non-2xx (`#apiMls`), built for the request it
   * fails. The prefetch counts it a failure and deletes its candidate
   * unless its own signal has aborted (W2R-M1). Scripting a second one
   * before the first is spent fails the spec.
   */
  failFetchCommitsOnce(error?: unknown): void {
    assert.equal(
      this.#fetchCommitsFailure,
      null,
      "a commits fetch failure is already scripted",
    );
    this.#fetchCommitsFailure = { error };
  }

  /**
   * Suspend every `requestFetchCommits` until the returned function runs: a
   * DS that never answers the prefetch's last read (W2R-M1). One release
   * resumes them all, and each then reads the DS as it is at release; later
   * requests run straight through. A held request whose `signal` aborts
   * rejects with an `AbortError` at once, as the bridge's transport does,
   * and is not resumed.
   */
  holdFetchCommits(): () => void {
    assert.equal(this.#fetchCommitsGate, null, "commits fetch is already held");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.#fetchCommitsGate = gate;
    return () => {
      // Idempotent, and never clears a LATER hold's gate.
      if (this.#fetchCommitsGate === gate) this.#fetchCommitsGate = null;
      release();
    };
  }

  /**
   * Push one envelope to every seat (or only those in `to`), each copy
   * addressed to that seat's device and queued in its mailbox first. A seat
   * with no sink registered holds it in its pre-sink buffer until one is.
   * An id already in a device's mailbox is not queued twice.
   */
  deliver(envelope: MlsEnvelope, to?: readonly MlsMemberDevice[]): void {
    for (const seat of this.#seats) {
      if (to && !to.some((m) => sameDevice(m, seat.me))) continue;
      const key = identityOf(seat.me);
      const queue = this.#mailboxes.get(key) ?? [];
      if (!queue.some((e) => e.id === envelope.id)) {
        queue.push({ ...envelope });
      }
      this.#mailboxes.set(key, queue);
      seat.receive({
        kind: "envelope",
        envelope: { ...envelope },
        recipientDeviceId: seat.me.device_id,
      });
    }
  }

  /** `device`'s unacked envelopes, in queue order (copies). */
  mailbox(device: MlsMemberDevice): MlsEnvelope[] {
    return (this.#mailboxes.get(identityOf(device)) ?? []).map((e) => ({
      ...e,
    }));
  }

  /** `E2EEAck` from `device`: its copies of `ids` leave its mailbox. */
  ack(device: MlsMemberDevice, ids: readonly string[]): void {
    const key = identityOf(device);
    const queue = this.#mailboxes.get(key);
    if (!queue) return;
    this.#mailboxes.set(
      key,
      queue.filter((e) => !ids.includes(e.id)),
    );
  }

  // ---- The routes a fleet seat's bridge calls ------------------------------

  /** Seat a world on this DS (`newFleet`). */
  attach(seat: World): void {
    this.#seats.push(seat);
  }

  /**
   * A fresh group id for `callCreate`: `GROUP` for the first one minted, so
   * a fleet's group reads like every other spec's, and unique after that.
   */
  mint(device: MlsMemberDevice): string {
    return this.#minted++ === 0
      ? GROUP
      : `group-${this.#minted}-${device.device_id}`;
  }

  /** The object a spec seated for a device, so reference compares still hold. */
  cast = (m: MlsMemberDevice): MlsMemberDevice =>
    [SELF, PEER, THIRD, ...this.#seats.map((s) => s.me)].find((c) =>
      sameDevice(c, m),
    ) ?? m;

  /** `POST /mls/groups` (arbitrated): the first open group per channel wins. */
  create(seat: World, payload: MlsCallCreated["payload"]): CreateGroupResult {
    const open = this.#open.get(payload.channel_id);
    if (open !== undefined && open !== payload.supersedes) {
      this.#record(seat, "create", payload.group_id, 0, "lost");
      return {
        kind: "conflict",
        body: {
          result: "Conflict",
          open_group_id: open,
          channel_id: payload.channel_id,
        },
      };
    }
    // A successor's create closes the group it supersedes, atomically.
    if (open !== undefined) this.#close(open);
    const leaves = [seat.me];
    this.#groups.set(payload.group_id, {
      channelId: payload.channel_id,
      open: true,
      epoch: 0,
      leaves,
      log: [],
      leavesAt: new Map([[0, [...leaves]]]),
      intents: new Map(),
    });
    this.#open.set(payload.channel_id, payload.group_id);
    this.#latest = payload.group_id;
    this.#record(seat, "create", payload.group_id, 0, "won");
    return { kind: "ok", body: { result: "Created" } };
  }

  #siblingClose = true;
  #sfuOracle: (() => readonly string[] | null) | null = null;

  /**
   * `features.mls_sibling_close`, the kill switch on `joinIntent`'s sibling
   * close. On by default, as delta's embedded `Revolt.toml` ships it; off,
   * every sibling intent gets the 400 it always got.
   */
  setSiblingClose(on: boolean): void {
    this.#siblingClose = on;
  }

  /**
   * What delta's SFU listing of the call room answers when `joinIntent`
   * weighs a sibling close (`list_participants_if_present`): the room's
   * identities as LiveKit reports them, legs included, or `null` for an SFU
   * that did not answer. Called once per sibling intent, and only when the
   * switch is on and the sibling is the sole member, as delta lists only
   * then. Unset (the default) or `null` is no listing: the sibling 400, so a
   * spec that never sets one runs exactly as before the close existed.
   */
  setSfuOracle(oracle: (() => readonly string[] | null) | null): void {
    this.#sfuOracle = oracle;
  }

  /**
   * `POST /mls/groups/<id>/join_intent`. A sibling intent (another device
   * of a member's user) is refused with the 400, or meets the sibling close.
   */
  joinIntent(
    seat: World,
    groupId: string,
    payload: MlsJoinIntentPayload,
  ): MlsHttpResult<void> {
    const group = this.#groups.get(groupId);
    if (!group || !group.open) return { kind: "not_found" };
    const members = membersOf(group.leaves);
    const existing = members.find((m) => m.user_id === seat.me.user_id);
    let rejoin = false;
    if (existing) {
      if (existing.device_id !== payload.device_id) {
        // Mirrors delta's `call_join_intent` sibling close (the
        // mls-call-sibling-device-wedge plan): the group's ONLY leaf is this
        // user's other device and the SFU listing answered without it, so no
        // member is left to admit anyone. Closed, and answered 404 so the
        // joiner CREATEs at once. The match is exact `user:device` equality,
        // so a leg (`user:device:screen`) is not the sibling's seat. No
        // listing, a live sibling, another member, or the switch off: the 400.
        if (this.#siblingClose && members.length === 1) {
          const live = this.#sfuOracle?.() ?? null;
          if (live !== null && !live.includes(identityOf(existing))) {
            this.#close(groupId);
            return { kind: "not_found" };
          }
        }
        throw dsFailure(
          "POST",
          `/mls/groups/${groupId}/join_intent`,
          "400 FailedValidation",
        );
      }
      if (members.length === 1) {
        this.#close(groupId);
        return { kind: "ok", body: undefined };
      }
      rejoin = true;
    }
    const now = Date.now();
    group.intents.set(identityOf(seat.me), now);
    if (
      rejoin &&
      members.every((m) => {
        const at = group.intents.get(identityOf(m));
        return at !== undefined && now - at <= REJOIN_OUTSTANDING_WINDOW_MS;
      })
    ) {
      this.#close(groupId);
      return { kind: "ok", body: undefined };
    }
    const request: MlsJoinRequest = {
      group_id: groupId,
      channel_id: group.channelId,
      user_id: seat.me.user_id,
      device_id: payload.device_id,
      key_package_ref: payload.key_package_ref,
      signature: payload.signature,
    };
    const users = new Set(members.map((m) => m.user_id));
    for (const member of this.#seats) {
      if (!users.has(member.me.user_id)) continue;
      member.receive({ kind: "join_request", request: { ...request }, rejoin });
    }
    return { kind: "ok", body: undefined };
  }

  /**
   * `POST /mls/groups/<id>/commits` (arbitrated). A private DS answers
   * `Won` and applies nothing. A fleet's applies `insert_mls_commit`: a
   * commit at an epoch already decided LOSES to the stored winner; the next
   * epoch WINS, is logged and fanned out; anything else is refused.
   */
  submit(
    seat: World,
    groupId: string,
    commit: MlsSubmitCommit,
  ): SubmitCommitResult {
    const added = commit.added ?? [];
    const removed = commit.removed ?? [];
    const kind: DsSubmitKind =
      added.length > 0 ? "admit" : removed.length > 0 ? "remove" : "update";
    if (!this.arbitrates) {
      this.#record(seat, kind, groupId, commit.epoch, "won");
      return { kind: "ok", body: { result: "Won" } };
    }
    const path = `/mls/groups/${groupId}/commits`;
    const committer = { user_id: seat.me.user_id, device_id: commit.device_id };
    const group = this.#groups.get(groupId);
    if (!group) throw dsFailure("POST", path, "404");
    if (!group.open) throw dsFailure("POST", path, "400 FailedValidation");
    const before = membersOf(group.leaves);
    if (!before.some((m) => sameDevice(m, committer))) {
      throw dsFailure("POST", path, "404");
    }
    if (commit.epoch <= group.epoch) {
      const winning = group.log.find((c) => c.epoch === commit.epoch);
      if (!winning) throw dsFailure("POST", path, "404");
      this.#record(seat, kind, groupId, commit.epoch, "lost");
      return {
        kind: "conflict",
        body: { result: "Lost", winning: copyInfo(winning) },
      };
    }
    if (
      commit.epoch !== group.epoch + 1 ||
      added.some((a) => before.some((m) => m.user_id === a.user_id))
    ) {
      throw dsFailure("POST", path, "400 FailedValidation");
    }
    const info: MlsCommitInfo = {
      group_id: groupId,
      epoch: commit.epoch,
      committer,
      commit: commit.commit,
      added: added.map(this.cast),
      removed: removed.map(this.cast),
    };
    group.leaves = applyToLeaves(group.leaves, removed, added, this.cast);
    group.epoch = commit.epoch;
    group.log.push(info);
    group.leavesAt.set(commit.epoch, [...group.leaves]);
    this.#record(seat, kind, groupId, commit.epoch, "won");
    for (const recipient of before) {
      if (sameDevice(recipient, committer)) continue;
      this.#push("mls_commit", info, commit.commit, recipient);
    }
    for (const recipient of added) {
      this.#push("mls_welcome", info, commit.welcome ?? "", recipient);
    }
    return { kind: "ok", body: { result: "Won" } };
  }

  /** The stored commit at `epoch`: what a seat's native store decrypts. */
  commitAt(groupId: string, epoch: number): MlsCommitInfo | undefined {
    return this.#groups.get(groupId)?.log.find((c) => c.epoch === epoch);
  }

  /** What a Welcome for `epoch` seats the joiner with: channel and leaves. */
  welcomeAt(
    groupId: string,
    epoch: number,
  ): { channelId: string; leaves: (MlsMemberDevice | null)[] } | undefined {
    const group = this.#groups.get(groupId);
    const leaves = group?.leavesAt.get(epoch);
    return group && leaves
      ? { channelId: group.channelId, leaves: [...leaves] }
      : undefined;
  }

  #latestGroup(): DsGroup | undefined {
    return this.#latest === null ? undefined : this.#groups.get(this.#latest);
  }

  #close(groupId: string): void {
    const group = this.#groups.get(groupId);
    if (!group) return;
    group.open = false;
    if (this.#open.get(group.channelId) === groupId) {
      this.#open.delete(group.channelId);
    }
  }

  #push(
    contentType: "mls_commit" | "mls_welcome",
    info: MlsCommitInfo,
    ciphertext: string,
    recipient: MlsMemberDevice,
  ): void {
    this.deliver(
      {
        id: `ds-env-${++this.#envelopes}`,
        content_type: contentType,
        group_id: info.group_id,
        epoch: info.epoch,
        ciphertext,
      },
      [recipient],
    );
  }

  #record(
    seat: World,
    kind: DsSubmitKind,
    groupId: string,
    epoch: number,
    outcome: DsSubmit["outcome"],
  ): void {
    this.submits.push({
      seat: identityOf(seat.me),
      kind,
      groupId,
      epoch,
      outcome,
    });
  }
}

/**
 * What rides every `"loud"` emission (`LoudLatchMeta`), plus the error a
 * media→control UPGRADE names as the one it supersedes. `"clear"` and
 * `"resecuring"` carry none.
 */
export type EncryptionStateMeta = LoudLatchMeta & { replaces?: unknown };

export interface EncryptionStateCall {
  state: MediaEncryptionState;
  error: unknown;
  /** Present exactly when the session passed one (never an `undefined` key). */
  meta?: EncryptionStateMeta;
}

/**
 * `state.tsx`'s `callEncryptionLatch`, as `#replay` rebuilds it: the latched
 * error plus whatever meta rode the emission that latched it. `origin` is
 * absent for a latch the session did not stamp (the two direct `state.tsx`
 * writers have no counterpart here, so in this world only a pre-meta emission
 * produces one).
 */
export interface ReplayedLatch extends Partial<EncryptionStateMeta> {
  error: unknown;
}

/** Who a world is, and what it shares with other worlds (`newFleet`). */
export interface WorldOptions {
  /** This seat's device. `SELF` by default. */
  me?: Identity;
  /** The DS it is seated on. Absent: a private one that answers `Won`. */
  ds?: Ds;
  /** The SFU room. Absent: a private one holding `SELF` and `PEER`. */
  room?: SfuRoom;
}

/**
 * The mutable call the session runs against: the MLS roster, the SFU set,
 * each participant's track SIDs, the group epoch, and the envelope outcomes
 * the fake `processEnvelope` answers with.
 *
 * `roster` and `epoch` are THIS seat's native view. In a one-seat world that
 * is GROUP, which exists before any row does, starts as `[SELF, PEER]` at
 * epoch 0, and is only ever moved by the spec, the drivers and
 * `callCommitWon`. In a fleet it is the seat's own row (`SeatNative`), moved
 * only by what that seat's native store applied, so it can lag the DS; with
 * no row it reads `[]` and -1. `sfu` and `sids` are the room's, which every
 * seat of a fleet shares.
 */
export class World {
  /** The MLS roster in this seat's native view, in leaf order. */
  get roster(): MlsMemberDevice[] {
    const group = this.#view();
    return group ? membersOf(group.leaves) : [];
  }
  set roster(members: MlsMemberDevice[]) {
    this.#viewOrFail("roster").leaves = members;
  }
  /** The group epoch in this seat's native view (-1: a fleet seat with no row). */
  get epoch(): number {
    return this.#view()?.epoch ?? -1;
  }
  set epoch(epoch: number) {
    this.#viewOrFail("epoch").epoch = epoch;
  }
  /** The SFU participant set (shared by every seat of a fleet). */
  get sfu(): string[] {
    return this.#room.participants;
  }
  set sfu(identities: string[]) {
    this.#room.participants = identities;
  }
  /** Each participant's track SIDs (shared by every seat of a fleet). */
  get sids(): Map<string, string[]> {
    return this.#room.sids;
  }
  set sids(sids: Map<string, string[]>) {
    this.#room.sids = sids;
  }
  /** The native store's group rows (a fleet seat's; see `SeatNative`). */
  get localGroups(): Map<string, NativeGroup> {
    return this.native.localGroups;
  }
  /** `epoch`, named for what it is: the NATIVE epoch, not the DS's. */
  get localEpoch(): number {
    return this.epoch;
  }
  /** `roster`, named for what it is: the NATIVE roster, not the DS's. */
  get localRoster(): MlsMemberDevice[] {
    return this.roster;
  }
  /** Native's pending commit per group (see `SeatNative.stagedCommits`). */
  get stagedCommits(): Map<string, MlsSubmitCommit | "left"> {
    return this.native.stagedCommits;
  }
  /** Groups native holds evicted (see `SeatNative.evicted`). */
  get evicted(): Set<string> {
    return this.native.evicted;
  }
  /** The live page's `startupWipeTokens` (a fresh Set per page). */
  get startupWipeTokens(): Set<string> {
    return this.#page.tokens;
  }
  /**
   * Envelopes the live page holds for a sink not yet registered, in order.
   * `MlsInboundBuffer` has no peek, so this drains it and pushes every entry
   * back: same order, same ids.
   */
  get preSinkBuffer(): readonly MlsSinkEvent[] {
    const held = this.#page.buffer.drain();
    for (const event of held) this.#page.buffer.push(event);
    return held;
  }
  /** The live page's kept-group registry (`mlsResumeKeep.ts`). */
  get kept(): KeptLocalGroups {
    return this.#page.kept;
  }
  /** This device's DS mailbox: every envelope pushed to it and not yet acked. */
  get mailbox(): readonly MlsEnvelope[] {
    return this.ds.mailbox(this.me);
  }
  sink: MlsSessionSink | null = null;
  outcomes = new Map<string, MlsProcessOutcome>();
  /**
   * Native rejections, by envelope id, answered in place of an outcome. The
   * fake `processEnvelope` classifies them with the real
   * `classifyEnvelopeError`, as the bridge does, so a spec can only script a
   * disposition that some native error produces. Kept after use: native
   * rejects the same envelope the same way every time.
   */
  rejections = new Map<string, unknown>();
  states: EncryptionStateCall[] = [];
  /** Every `onMediaHold` edge, in order — the chip's amber while a hold is open. */
  holds: boolean[] = [];
  /**
   * The media-plane state changes and the amber edges INTERLEAVED, in the
   * order the session emitted them. `state.tsx` writes `callEncryptionLatch`
   * (the one composite signal; `callEncryptionError` is a memo over it) and
   * `callMediaHold` in separate, unbatched Solid setters, so the order
   * matters: between dropping the amber and reporting loud the chip has
   * neither and computes a green, which an effect or a live-leg sampler can
   * read even though no paint happens between them.
   */
  events: string[] = [];
  /** The same stream WITH payloads, for `chip()`. */
  journal: (
    | {
        kind: "state";
        state: MediaEncryptionState;
        error: unknown;
        meta?: EncryptionStateMeta;
      }
    | { kind: "hold"; active: boolean }
  )[] = [];
  modes: string[] = [];
  /**
   * The reason of every `autoLeave` the session asked the media binding for
   * (`state.tsx` disconnects the Voice on it), in order. The fake only
   * records it: the session, the SFU room and the gate stay as they are.
   */
  autoLeaves: string[] = [];
  /**
   * `state.tsx`'s publish gate — a REASON SET, not a boolean: publishing flows
   * only while it is EMPTY, and it is SEEDED with the `negotiating` reason
   * `connect()` adds before `room.connect`. Without that seed a spec starts
   * from a state the app never has (publishing open through the negotiation
   * window) and every pause/release edge afterwards reads one step off.
   *
   * The binding used to leave `pausePublishing` unimplemented and stub
   * `resumePublishing` as a no-op, so the gate was invisible to every
   * session-level spec — which is how the ME-10 banner's central promise
   * ("your audio and video stay paused" — the then-unhedged copy) went six
   * review rounds without one assertion behind it.
   */
  gate = new Set<PublishGateReason>(["negotiating"]);
  /** Every gate edge in order (`+reason` / `-reason`) — kept out of `events`. */
  gateLog: string[] = [];
  bridgeCalls: string[] = [];
  /** Injected by the fake installer between its two awaits, once. */
  midInstallError: Error | null = null;
  /**
   * What the next `applyLocalKey` throws INSTEAD of installing, once. Set by
   * `failLocalKeyOnce`; the installer nulls it as it takes it, so a spec
   * asserts `null` afterwards to know the throw fired (as the heal spec does
   * for `midInstallError`).
   */
  localKeyFailure: Error | null = null;
  /**
   * A scripted error the next HELD local install throws once its hold is
   * released (`failHeldLocalKeyOnce`); the installer nulls it as it takes it.
   */
  heldLocalKeyFailure: Error | null = null;
  /** The Room's `Connected` state as the binding reports it. */
  connected = true;
  /**
   * Local publications as the SFU has them on record — the LOCAL-DECLARATION
   * seam (`#assertLocalDeclarations`). Without it that whole path is vacuous,
   * so no spec could arm a `control` escalation, which is exactly how a
   * control-token defect reached a fourth review unnoticed.
   */
  localPublications: LocalPublicationEncryption[] = [];
  /** Track SIDs the session asked to be republished, in order. */
  republished: string[][] = [];
  /**
   * When set, the fake republish awaits this before flipping to GCM — the
   * window in which a `control` escalation is PENDING, which is where the
   * escalation's cancel token has to hold.
   */
  republishGate: Promise<void> | null = null;
  /** Open that window; the returned function closes it. */
  holdRepublish(): () => void {
    let release!: () => void;
    this.republishGate = new Promise<void>((r) => (release = r));
    return () => {
      this.republishGate = null;
      release();
    };
  }
  /**
   * When set, the `mlsJoinIntent` stub awaits this AFTER `record` has counted
   * the call — the join ladder suspended inside its intent broadcast, which is
   * where a Welcome can land that the ladder never looks for.
   */
  joinIntentGate: Promise<void> | null = null;
  /** The same window for the `callJoinIntent` stub (the native signing call). */
  callJoinIntentGate: Promise<void> | null = null;
  /**
   * The same window for the `mlsReplenish` stub: `start()` suspended in its
   * KeyPackage enrolment, BEFORE the first establish — `#establishGeneration`
   * is still 0 and `callCreate` has not run.
   */
  replenishGate: Promise<void> | null = null;
  /**
   * The same window for the `reconcileCallRoster` stub: a joiner suspended in
   * `#joinPath`'s pre-join roster pin, BEFORE its first intent.
   */
  reconcileRosterGate: Promise<void> | null = null;
  /**
   * One scripted rejection, taken by the first `callJoinIntent` to get PAST
   * its hold (or to enter, when none is open). Boxed so that an `undefined`
   * error still counts as set.
   */
  callJoinIntentFailure: { error: unknown } | null = null;
  /**
   * One scripted DS answer, taken by the first `mlsJoinIntent` to get PAST its
   * hold (or to enter, when none is open) in place of `ok`.
   */
  joinIntentAnswer: MlsHttpResult<void> | null = null;
  /**
   * The same window for the `mlsSubmitCommit` stub: `#stageAndSubmit`
   * suspended on the DS round trip, holding the per-group lock, with its own
   * `SUBMIT_TIMEOUT_MS` race running.
   */
  submitGate: Promise<void> | null = null;
  /**
   * One scripted rejection, taken by the first `mlsSubmitCommit` to get PAST
   * its hold (or to enter, when none is open). Boxed like
   * `callJoinIntentFailure`.
   */
  submitFailure: { error: unknown } | null = null;
  /**
   * One scripted DS answer, taken by the first `mlsSubmitCommit` to get PAST
   * its hold (or to enter, when none is open) in place of `Won`.
   */
  submitAnswer: SubmitCommitResult | null = null;
  /**
   * One scripted DS answer to the session's commits fetch
   * (`mlsFetchCommits`), for the group and from-epoch it was written for;
   * `receiverLag` sets it. It answers the FIRST session fetch of exactly
   * that range, whichever it is — gap refetch, Welcome currency check or
   * resume tail — ahead of the fleet's DS and the currency default. A
   * one-seat world with none scripted answers only the Welcome currency
   * check (`welcomeCurrencyEpoch`); any other fetch fails the spec, as the
   * unstubbed method did. The resume prefetch never reads it
   * (`Ds.requestFetchCommits`).
   *
   * With `gapRefetchGate`, `gapRefetchFailure` and `welcomeCurrencyEpoch`
   * this is the SESSION-fetch family; the prefetch has its own on `Ds`.
   */
  fetchCommitsAnswer: {
    groupId: string;
    fromEpoch: number;
    result: FetchCommitsResult;
  } | null = null;
  /**
   * A one-seat world's pending Welcome currency check: the epoch of the last
   * GROUP Welcome the SESSION adopted, until the session asks for it. Armed
   * by the `processEnvelope` stub as it answers a scripted `welcome_joined`
   * outcome, and only when the real `welcomeVerdict` adopts it against the
   * session's live group (`groupId()`): a Welcome the session refuses runs
   * no check, so arming it would leave a default answer waiting for some
   * later, unscripted fetch of the same range. The session's first
   * `mlsFetchCommits` after the adopt, of GROUP from `epoch + 1`, is that
   * check; with no scripted answer for exactly that range, the stub answers
   * it with the pinned default, `{ commits: [], current_epoch: world.epoch }`
   * (the DS is where the Welcome put us). Any fetch the stub ANSWERS clears
   * it, so a later refetch of the same range is unscripted again; any fetch
   * of another range clears it too, as the first fetch after the adopt was
   * then not the check. So does the next `processEnvelope`: the drain runs
   * the check under its lock before it takes another envelope, so a Welcome
   * whose check has not been asked for by then never will be. So does a
   * `callState`, unless a fetch that entered with it armed is still held
   * (`holdGapRefetch`): the check asks the DS before any native read, and
   * the resume tail reads native's epoch first, then asks for the very
   * range a Welcome at that epoch arms here — never answered by this
   * default. A
   * `failGapRefetchOnce` failure leaves it set: the retry is the same check.
   * A fleet never sets it (the shared DS answers every refetch), and a
   * foreign group's Welcome does not (this world models GROUP only).
   */
  welcomeCurrencyEpoch: number | null = null;
  /**
   * The same window as `processGate` for the `mlsFetchCommits` stub: the gap
   * refetch (or the Welcome currency check, or the resume tail) suspended on
   * the DS round trip. Set by `holdGapRefetch`.
   */
  gapRefetchGate: Promise<void> | null = null;
  /**
   * One scripted rejection, taken by the first `mlsFetchCommits` to get PAST
   * its hold (or to enter, when none is open), in a one-seat world or a
   * fleet alike. Boxed like `callJoinIntentFailure`. Set by
   * `failGapRefetchOnce`.
   */
  gapRefetchFailure: { error: unknown } | null = null;
  /**
   * The same window for the fake installer: a key install (`applyKeys`,
   * `applyRemoteKeys`, `applyLocalKey`) suspended BEFORE it posts its first
   * entry, the old key still the one installed. Set by `holdKeyInstall`.
   */
  keyInstallGate: Promise<void> | null = null;
  /**
   * The frame-key fetch (`callFrameKeys`) suspended before native answers.
   * Set by `holdFrameKeys`; `frameKeysFailure` is the error the next held
   * fetch throws as it leaves the hold (`failHeldFrameKeysOnce`).
   */
  frameKeysGate: Promise<void> | null = null;
  frameKeysFailure: Error | null = null;
  /**
   * Every key install a live page's installer ENTERED, in order, held ones
   * included: the installer method and the epoch of the frame keys it was
   * handed. A spec holding an install reads it to know the install is
   * actually pending, not yet to come.
   */
  keyInstalls: {
    method: "applyKeys" | "applyRemoteKeys" | "applyLocalKey";
    epoch: number;
  }[] = [];
  /**
   * One-shot hooks by bridge method, run as that method's next call ENTERS
   * (after `record` counts it, before its stub answers). Set by
   * `beforeNextCall`.
   */
  nextCallHooks = new Map<string, (...args: unknown[]) => void>();
  /**
   * The same window for the `processEnvelope` stub: the drain suspended in
   * native processing, HOLDING the per-group lock. A `#stageAndSubmit` that
   * starts meanwhile has captured `#groupId` and waits on that lock, so a
   * group action the held envelope schedules runs only after the submit is
   * in flight: the order a drain-scheduled `#rejoinFresh` (drain
   * `rejoin_fresh`, `escalate_desync`, park overflow, receiver lag) needs to
   * replace a group under a submit. `receiverLag` is the one this world
   * drives. Removed-self and successor cannot: native refuses to stage on an
   * evicted group (`add-members`) or a poisoned row (`MlsPoisonedEpoch`).
   */
  processGate: Promise<void> | null = null;
  /**
   * The same window for the `callLeaveCleanup` stub: the native local wipe,
   * which crosses IPC with NO deadline of its own. `#rejoinFresh` and
   * `#onRemovedSelf` await it inside their group action BEFORE the establish
   * that follows starts, so while it is held `#establishInFlight` is false
   * and only `#groupActionPending` marks the transition as owned.
   *
   * Both run the leave BEFORE their own `#toResecuring`, so the hold sits
   * inside a re-securing backstop window only when an EARLIER `#toResecuring`
   * armed it: the submit catch's hand-off (`#toResecuring`, then
   * `#scheduleReestablish` → `#rejoinFresh`). `#onRemovedSelf`'s leave runs
   * while the session is still `active`, with no backstop armed.
   */
  leaveCleanupGate: Promise<void> | null = null;
  /**
   * One scripted leave-clean rejection, for ONE group: taken by the first
   * `callLeaveCleanup` of `groupId` to get PAST its hold (or to enter, when
   * none is open). A leave-clean of any other group neither takes it nor
   * fails. Set by `failLeaveCleanupOnce`.
   */
  leaveCleanupFailure: { groupId: string; error: unknown } | null = null;
  /**
   * One scripted `callCommitWon` rejection, taken by the next call before it
   * reads anything. Boxed like `callJoinIntentFailure`. Set by
   * `failCommitWonOnce`.
   */
  commitWonFailure: { error: unknown } | null = null;
  /** Set by `createNextGroupOnce`: the next establish mints and creates it. */
  nextGroup: string | null = null;
  /**
   * What the next `callConfirmDowngrade` does INSTEAD of resolving (the
   * user pressed Ok): `declined` rejects with native's `{ type: "declined" }`
   * (the user cancelled); `error` rejects with anything else (the dialog
   * could not be shown — no window, a dead plugin). Taken by the first call;
   * later calls resolve. Set by `declineDowngradeOnce` /
   * `failConfirmDowngradeOnce`.
   */
  confirmDowngradeOutcome:
    | { kind: "declined" }
    | { kind: "error"; error: unknown }
    | null = null;
  /**
   * Every `callConfirmDowngrade` — the native BLOCKING dialog — with the
   * arguments the session passed, in order. A spec asserting "exactly one
   * dialog" / "no dialog" reads `confirmDowngrades()`.
   */
  confirmDowngradeCalls: {
    groupId: string;
    sfuParticipants: string[];
    displayNames: Record<string, string>;
  }[] = [];
  /** The group of every `callClearDowngrade` (the T6 re-upgrade), in order. */
  clearDowngradeCalls: string[] = [];
  /**
   * Every §3.4 ctl payload `mlsSendCtl` DELIVERED to the DS, in order. Only
   * an announce native built gets here, so only one over a group whose
   * channel holds the downgrade grant (`callAnnounce`); `bridgeCalls` counts
   * every attempt, refused ones included (W2R-m2).
   */
  sentCtl: CtlPayload[] = [];
  /** The group of every `callCommitLost`, in order. */
  commitLosts: string[] = [];
  /** The group of every `callLeaveCleanup` that WIPED, in order. */
  leaveCleanups: string[] = [];
  /**
   * The group of every `callLeaveCleanup` that REJECTED, in order
   * (`failLeaveCleanupOnce`). Such a call never reaches `leaveCleanups`,
   * `stagedCommits` or `evicted`: native wiped nothing.
   */
  failedLeaveCleanups: string[] = [];
  /**
   * Suspend every `mlsJoinIntent` until the returned function runs. Each call
   * is recorded in `bridgeCalls` BEFORE it waits, so `joinIntents()` already
   * counts a suspended broadcast. Every call made while held waits on the same
   * gate; one release resumes them all, and later calls run straight through.
   */
  holdJoinIntent(): () => void {
    return this.#openGate("joinIntentGate");
  }
  /** `holdJoinIntent`, for the `callJoinIntent` stub. */
  holdCallJoinIntent(): () => void {
    return this.#openGate("callJoinIntentGate");
  }
  /**
   * `holdJoinIntent`, for the `mlsReplenish` stub. Its answer stays `null`
   * (above the low-water mark), so the hold delays the enrolment and publishes
   * nothing when released.
   */
  holdReplenish(): () => void {
    return this.#openGate("replenishGate");
  }
  /**
   * `holdJoinIntent`, for the `reconcileCallRoster` stub. EVERY caller waits,
   * not only the pre-join pin: the admit and rejoin-serve reconciles and the
   * `fetch_identity` re-drive go through the same stub. The pin reaches it only
   * when the SFU set holds someone other than SELF (`#reconcileRoster` returns
   * early on an empty set).
   */
  holdReconcileRoster(): () => void {
    return this.#openGate("reconcileRosterGate");
  }
  /**
   * `holdJoinIntent`, for the `mlsSubmitCommit` stub. The submit is counted
   * (`submits()`) before it waits. Advancing the clock `SUBMIT_TIMEOUT_MS`
   * while held fires the session's own race: the timeout arm. Releasing it
   * after that settles a promise nothing awaits any more (and spends a
   * scripted `failSubmitOnce` on it).
   */
  holdSubmit(): () => void {
    return this.#openGate("submitGate");
  }
  /**
   * `holdJoinIntent`, for the `processEnvelope` stub: every envelope the
   * drain processes while held waits, holding the per-group lock. Envelopes
   * are counted in `bridgeCalls` before they wait.
   */
  holdProcessEnvelope(): () => void {
    return this.#openGate("processGate");
  }
  /**
   * `holdJoinIntent`, for the `callLeaveCleanup` stub. EVERY leave-clean
   * waits, not only the group actions': `#startupWipe`'s direct call, the
   * orphan leave-cleans inside `#establish` and `dispose`'s un-awaited
   * teardown go through the same stub. A held call is counted in
   * `bridgeCalls` before it waits, but reaches `leaveCleanups` (and marks
   * its group's staged commit `"left"`) only once released — the wipe has
   * not happened while native is still running it. A `failLeaveCleanupOnce`
   * for its group rejects it only once released, too.
   */
  holdLeaveCleanup(): () => void {
    return this.#openGate("leaveCleanupGate");
  }
  /**
   * `holdJoinIntent`, for the `mlsFetchCommits` stub: every gap refetch,
   * Welcome currency check and resume tail waits, still holding whatever
   * lock its caller holds (the drain's, the submit's for `#rebaseInline`,
   * or `#catchUp`'s). The resume prefetch is not held (`holdFetchCommits`
   * on `Ds` is its hold). A held call is
   * counted in `bridgeCalls` before it waits; what answers it (a scripted
   * failure or answer, the fleet's DS, the currency default) is decided only
   * once released.
   */
  holdGapRefetch(): () => void {
    return this.#openGate("gapRefetchGate");
  }
  /**
   * The next `mlsFetchCommits` rejects with `error`, AFTER any open hold is
   * released, in a one-seat world or a fleet alike — whichever session fetch
   * that is (gap refetch, currency check or resume tail; never the
   * prefetch, which `failFetchCommitsOnce` on `Ds` fails). The call is still
   * counted by `record` first. It spends no scripted `fetchCommitsAnswer`
   * and leaves a pending Welcome currency check pending, so a retry of the
   * same request is answered as it would have been. Later calls answer
   * normally. Scripting a second one before the first is spent fails the
   * spec.
   *
   * What the real bridge throws here (`mlsFetchCommits` passes no route
   * options, so every non-2xx but a 400 `FeatureDisabled` throws from
   * `#apiMls`): a plain `Error` in `dsFailure`'s shape
   * (`E2EE MLS GET <path> failed: <status>`) for a 404, 403 or 5xx; the
   * transport's `E2EERateLimitError` past the 429 bound or
   * `E2EERequestTimeoutError` at its deadline; or the call's abort.
   */
  failGapRefetchOnce(error: unknown): void {
    assert.equal(
      this.gapRefetchFailure,
      null,
      "an mlsFetchCommits failure is already scripted",
    );
    this.gapRefetchFailure = { error };
  }
  /**
   * `holdJoinIntent`, for the fake installer: every key install a live page
   * starts while held waits before it posts anything, so the key installed
   * before it is still the one media is sent under. Each is recorded in
   * `keyInstalls` before it waits. A scripted `failLocalKeyOnce` still
   * throws at entry, without waiting, as the real installer throws before
   * its first await. A dead page's install neither waits nor is recorded.
   *
   * The Welcome currency check's catch-up install (`#installCaughtUpKeys`)
   * is `applyKeys`: held, the order "the install is pending, the session is
   * still not active, the gate is still held" is observable.
   *
   *   const release = world.holdKeyInstall();
   *   // … drive the catch-up …
   *   assert.deepEqual(world.keyInstalls.at(-1), { method: "applyKeys", epoch: 4 });
   *   assert.notEqual(world.session.state(), "active");
   *   assert.equal(world.publishing(), false);
   *   release();
   */
  holdKeyInstall(): () => void {
    return this.#openGate("keyInstallGate");
  }
  /**
   * Suspend every `callFrameKeys` until the returned release: a keys-changed
   * push parked on its fetch, before it takes the installer. Calls made while
   * the hold is open all wait on it.
   */
  holdFrameKeys(): () => void {
    return this.#openGate("frameKeysGate");
  }
  /** The next HELD `callFrameKeys` throws `error` as its hold is released. */
  failHeldFrameKeysOnce(error: Error): void {
    assert.equal(
      this.frameKeysFailure,
      null,
      "a held callFrameKeys failure is already scripted",
    );
    this.frameKeysFailure = error;
  }
  /**
   * Native's keys-changed push for `epoch`, delivered NOW: the session's
   * rotation seam (`onLocalKeysChanged`) runs synchronously up to its first
   * await, and its promise is returned, as `state.tsx` drives it
   * fire-and-forget. A dead page receives none. The fleet's native fires
   * the same push itself one `setImmediate` after the call that caused it
   * (`keysChanged`); this is that push at a moment the spec picks, e.g.
   * from a `beforeNextCall` hook, or while `holdKeyInstall` is open.
   */
  pushKeysChanged(epoch: number, groupId: string = GROUP): Promise<void> {
    if (this.#page.dead) return Promise.resolve();
    return this.session.onLocalKeysChanged(groupId, epoch);
  }
  /**
   * Run `hook` once, as the next call to bridge method `name` ENTERS: after
   * `record` counts it, before its stub (or its hold) answers, with the
   * call's arguments. Later calls run as before. A hook that throws fails
   * the spec (`specFailure`) and the call goes on unchanged. Arming a second
   * hook for `name` before the first ran fails the spec.
   *
   * The moment right after the Welcome currency check's catch-up applied its
   * LAST commit is the native state read that follows it, `callState`:
   *
   *   world.beforeNextCall("callState", () => void world.pushKeysChanged(4));
   */
  beforeNextCall(
    name: keyof E2EEBridge,
    hook: (...args: unknown[]) => void,
  ): void {
    assert.equal(
      this.nextCallHooks.has(name),
      false,
      `a beforeNextCall hook for ${name} is already armed`,
    );
    this.nextCallHooks.set(name, hook);
  }
  #openGate(
    field:
      | "joinIntentGate"
      | "callJoinIntentGate"
      | "replenishGate"
      | "reconcileRosterGate"
      | "submitGate"
      | "processGate"
      | "leaveCleanupGate"
      | "gapRefetchGate"
      | "keyInstallGate"
      | "frameKeysGate",
  ): () => void {
    assert.equal(this[field], null, `${field} is already held`);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this[field] = gate;
    return () => {
      // Idempotent, and never clears a LATER hold's gate.
      if (this[field] === gate) this[field] = null;
      release();
    };
  }
  /**
   * The next `callJoinIntent` rejects with `error` — AFTER any open hold is
   * released, so "hold, deliver the Welcome, fail once, release" rejects a
   * call whose Welcome was already adopted. Later calls answer normally.
   */
  failCallJoinIntentOnce(error: unknown): void {
    assert.equal(
      this.callJoinIntentFailure,
      null,
      "a callJoinIntent failure is already scripted",
    );
    this.callJoinIntentFailure = { error };
  }
  /**
   * The next `mlsJoinIntent` answers `result` instead of `ok` — AFTER any open
   * hold is released, so "hold, deliver the Welcome, answer once, release"
   * hands a `not_found` / `call_full` / `feature_disabled` / other non-ok to a
   * ladder whose Welcome was already adopted. The call is still counted by
   * `record` first. Later calls answer `ok`.
   */
  answerJoinIntentOnce(result: MlsHttpResult<void>): void {
    assert.equal(
      this.joinIntentAnswer,
      null,
      "an mlsJoinIntent answer is already scripted",
    );
    this.joinIntentAnswer = result;
  }
  /** Every `mlsJoinIntent` recorded so far, suspended ones included. */
  joinIntents(): number {
    return this.bridgeCalls.filter((n) => n === "mlsJoinIntent").length;
  }
  /**
   * The next `mlsSubmitCommit` rejects with `error`, AFTER any open hold is
   * released. A rejected submit lands in the SAME catch as the timeout
   * (`#withTimeout` races the request itself), never in the post-submit
   * one. The real bridge rejects there on any non-2xx other than a 409 or a
   * 400 `FeatureDisabled` (`#apiMls`), on a 429 past its bound, on the 45 s
   * transport deadline and on the call's abort. Later calls answer `Won`.
   */
  failSubmitOnce(error: unknown): void {
    assert.equal(
      this.submitFailure,
      null,
      "an mlsSubmitCommit failure is already scripted",
    );
    assert.equal(
      this.submitAnswer,
      null,
      "an mlsSubmitCommit answer is already scripted",
    );
    this.submitFailure = { error };
  }
  /**
   * The next `mlsSubmitCommit` answers `result` instead of `Won`, AFTER any
   * open hold is released. The call is still counted by `record` first.
   * Later calls answer `Won`. Scripting it while an answer or a
   * `failSubmitOnce` is still unspent fails the spec: either would decide
   * the same call.
   *
   * What the real route can return (`mlsSubmitCommit` is `#apiMls` with
   * `arbitrated` only):
   *   - `ok` (2xx): an honest DS sends `{ result: "Won" }`;
   *   - `conflict` (409): an honest DS sends `{ result: "Lost", winning }`;
   *   - `feature_disabled` (400 `FeatureDisabled`): the plaintext arm;
   *   - a throw, for anything else: `failSubmitOnce`.
   * `mfa_required`, `not_found` and `call_full` need route options this one
   * never passes, so the bridge cannot return them, and scripting one fails
   * the spec. The BODY is the DS's to choose, and the bridge passes it
   * through unchecked, so `conflict` + `Won` (`classifyArbitration`:
   * `failed`) and `ok` + `Lost` (`lost`) stay scriptable as a hostile DS.
   *
   * An honest `Lost` names the commit the DS stored at the SUBMITTED epoch,
   * not at its current one: `insert_mls_commit` answers any
   * `commit.epoch <= current_epoch` with the row `{group_id}:{commit.epoch}`.
   * After `receiverLag` an admit staged on GROUP submits `epoch + 1`, and
   * the DS holds `receiverLag`'s own first commit there: epoch 1 from a
   * fresh `bringUpCreator`, as below.
   *
   *   world.answerSubmitOnce({
   *     kind: "conflict",
   *     body: {
   *       result: "Lost",
   *       winning: { group_id: GROUP, epoch: 1, committer: PEER,
   *                  commit: "commit-1", added: [], removed: [] },
   *     },
   *   });
   *
   * Whenever the session's `lost` arm runs, it calls `callCommitLost` on the
   * LIVE `#groupId` (not the submitted group), feeds `winning` to
   * `processEnvelope` (id `mls-synth:<group>:<epoch>`) and gap-refetches
   * the LIVE group from `winning.epoch + 1`. Neither of those two has a
   * default answer here, and each stub fails the spec unscripted even where
   * the post-submit catch swallows its throw (`specFailure`), so a spec in
   * which the arm can run scripts both as native and the DS would answer.
   * For a submit whose GROUP was leave-cleaned and replaced by the
   * `createNextGroupOnce` group (live at epoch 0):
   *
   *   world.rejections.set(`mls-synth:${GROUP}:1`, groupNotFound(GROUP));
   *   world.fetchCommitsAnswer = {
   *     groupId: "group-2",
   *     fromEpoch: 2,
   *     result: { kind: "ok", body: { commits: [], current_epoch: 0 } },
   *   };
   */
  answerSubmitOnce(result: SubmitCommitResult): void {
    assert.equal(
      this.submitAnswer,
      null,
      "an mlsSubmitCommit answer is already scripted",
    );
    assert.equal(
      this.submitFailure,
      null,
      "an mlsSubmitCommit failure is already scripted",
    );
    assert.ok(
      result.kind === "ok" ||
        result.kind === "conflict" ||
        result.kind === "feature_disabled",
      `mlsSubmitCommit can never answer ${result.kind}`,
    );
    this.submitAnswer = result;
  }
  /** Every `mlsSubmitCommit` recorded so far, suspended ones included. */
  submits(): number {
    return this.bridgeCalls.filter((n) => n === "mlsSubmitCommit").length;
  }
  /**
   * The next `callConfirmDowngrade` rejects as native does when the user
   * CANCELS the blocking dialog (`declined()`), instead of resolving. The
   * call is still recorded first. Later calls resolve. Scripting it while
   * an outcome is unspent fails the spec: both would decide the same call.
   */
  declineDowngradeOnce(): void {
    assert.equal(
      this.confirmDowngradeOutcome,
      null,
      "a callConfirmDowngrade outcome is already scripted",
    );
    this.confirmDowngradeOutcome = { kind: "declined" };
  }
  /**
   * The next `callConfirmDowngrade` rejects with `error` — anything BUT a
   * decline: the dialog never showed. The session must not read it as the
   * user's answer. The call is still recorded first. Later calls resolve.
   */
  failConfirmDowngradeOnce(error: unknown): void {
    assert.equal(
      this.confirmDowngradeOutcome,
      null,
      "a callConfirmDowngrade outcome is already scripted",
    );
    this.confirmDowngradeOutcome = { kind: "error", error };
  }
  /**
   * The next `applyLocalKey` throws `error` before installing anything; later
   * calls install. Scripting it while one is still unspent fails the spec:
   * both would decide the same call.
   *
   * The one control-origin site this world could not otherwise reach: the
   * real installer throws `MissingLocalFrameKeyError` from `applyLocalKey`
   * when the egress carries no entry for this device (`mlsCallKeys.ts`), and
   * the session routes that class — and ONLY that class — past the media
   * debounce to `#onRotationError` → `#dropModeToNegotiating` +
   * `#latchLoud(error, "control")`. The real installer switches the local
   * send key on BOTH rotation paths — inside `applyKeys` on the immediate
   * (Remove-driven) path, through `applyLocalKey` on the Add-grace path
   * (`#scheduleGraceLocal`) — and can throw that class from either, so the
   * fake's `applyKeys` IS its `applyLocalKey` (the one-shot check, then the
   * install): the scripted throw fires on whichever path the session drives
   * next. A Remove-driven epoch reaches it on the immediate path with no
   * timer; a plain Add commit on a device that already holds a key defers it
   * to the grace:
   *
   *   world.failLocalKeyOnce(new MissingLocalFrameKeyError(GROUP, 1));
   *   await world.commit(1);        // Add-grace: remotes now, local deferred
   *   await advance(t, 2_000);      // ADD_GRACE_MS — the fenced timer fires
   *
   * Any other class handed here reaches `#onMediaError` (the media debounce)
   * instead, which is the session's routing to assert, not a harness fact.
   */
  failLocalKeyOnce(error: Error): void {
    assert.equal(
      this.localKeyFailure,
      null,
      "an applyLocalKey failure is already scripted",
    );
    this.localKeyFailure = error;
  }

  /**
   * Script ONE `applyLocalKey` / `applyKeys` failure that fires AFTER the
   * install's `holdKeyInstall` wait instead of at its entry: an install that
   * was already importing when something else happened (a group reset) and
   * then failed, as a real import or ack wait can. Only a held install on a
   * live page takes it.
   */
  failHeldLocalKeyOnce(error: Error): void {
    assert.equal(
      this.heldLocalKeyFailure,
      null,
      "a held applyLocalKey failure is already scripted",
    );
    this.heldLocalKeyFailure = error;
  }
  /** Every `callConfirmDowngrade` (native dialog) recorded so far. */
  confirmDowngrades(): number {
    return this.confirmDowngradeCalls.length;
  }
  /** Every `callClearDowngrade` recorded so far. */
  clearDowngrades(): number {
    return this.clearDowngradeCalls.length;
  }
  /**
   * The next `callLeaveCleanup` of `groupId` rejects with `error`, AFTER any
   * open hold is released. The call is still counted by `record` first. It
   * wipes nothing: `groupId` stays out of `leaveCleanups` (it is pushed to
   * `failedLeaveCleanups` instead), its staged commit is NOT marked
   * `"left"`, and an eviction is NOT cleared. A leave-clean of any other
   * group runs normally and leaves this one scripted; later calls for
   * `groupId` wipe normally. Scripting a second one before the first is
   * spent fails the spec.
   *
   * The default is the error native returns with its rows intact.
   * `mls_call_leave_cleanup` runs the whole wipe (the OpenMLS delete, the
   * group-scope DELETE, the `mls_groups` and `mls_join_intents` rows) in
   * ONE transaction, and a failed group-scope DELETE is `mls_err("wipe")`,
   * returned before `tx.commit()`: the transaction rolls back, so the
   * group, its pending commit and its eviction all survive. (A SQLite
   * failure is `Error::Storage { code }` and rolls back the same way.)
   *
   * The session sees none of this: `#safeLeave` logs
   * `[mls] leave-cleanup failed` and carries on, so the group a
   * `#rejoinFresh` or `#onRemovedSelf` abandoned is still MERGEABLE, and a
   * `callCommitWon` for its staged commit takes the merge path.
   */
  failLeaveCleanupOnce(
    groupId: string,
    error: unknown = mlsCode("wipe"),
  ): void {
    assert.equal(
      this.leaveCleanupFailure,
      null,
      "a callLeaveCleanup failure is already scripted",
    );
    this.leaveCleanupFailure = { groupId, error };
  }
  /**
   * The next `callCommitWon` rejects with `error`, whatever the group and
   * epoch, before it checks or merges anything: the staged commit, the row
   * and the epoch are left exactly as they were. The call is still counted
   * by `record` first. Later calls answer normally. Scripting a second one
   * before the first is spent fails the spec.
   *
   * It stands for `mls_call_commit_won` refusing the merge; which native
   * error it refused with is the spec's to choose.
   */
  failCommitWonOnce(error: unknown): void {
    assert.equal(
      this.commitWonFailure,
      null,
      "a callCommitWon failure is already scripted",
    );
    this.commitWonFailure = { error };
  }
  /**
   * The next establish mints `groupId` (`callCreate`) and the DS answers
   * `Created` for it (`mlsCreateGroup`), whatever the world's role: the DS
   * held no open group for the channel any more. The group then differs from
   * `GROUP`, which is what `#submitSuperseded` compares. The group id is
   * consumed by the `mlsCreateGroup` that answers for it.
   *
   * The world still models GROUP only: `callState`, `frameKeys` and the
   * envelope drivers keep answering for it.
   */
  createNextGroupOnce(groupId: string): void {
    assert.equal(this.nextGroup, null, "a next group is already scripted");
    assert.notEqual(groupId, GROUP, "the next group must not be GROUP");
    this.nextGroup = groupId;
  }
  /**
   * A peer's join intent fans out to this device (the `MlsJoinRequested`
   * event, as the bridge hands it to the sink). A joined session that is
   * `active` reconciles the requester's listing and schedules the admit on
   * its leaf stagger: `leafStaggerDelayMs(leaf)`, 0 ms for SELF at roster
   * index 0, so `advance(t, 1)` runs it. The admit then claims a KeyPackage,
   * stages the Add (`callAdmit`) and submits it (`mlsSubmitCommit`).
   *
   * `member` must NOT already be in `roster`, or the admit stops as
   * `already_member`. `rejoin: true` routes to the rejoin serve instead,
   * which acts only on a `member` that IS in `roster`: a Remove of its leaf,
   * which the default `callRemove` answers `mls_group_not_found` (a benign
   * no-op).
   */
  async joinRequest(
    member: MlsMemberDevice,
    {
      rejoin = false,
      groupId = GROUP,
    }: { rejoin?: boolean; groupId?: string } = {},
  ): Promise<void> {
    assert.ok(this.sink, "the session registered no sink");
    this.sink({
      kind: "join_request",
      request: {
        group_id: groupId,
        channel_id: this.channelId,
        user_id: member.user_id,
        device_id: member.device_id,
        key_package_ref: `kp-ref-${member.device_id}`,
        signature: `sig-${member.device_id}`,
      },
      rejoin,
    });
    await flush();
  }
  /**
   * This seat's native now holds `device`'s pin as REVOKED, as
   * `revoke_peer_device` (an `E2EEDeviceDelete` it saw) or a listing that
   * dropped the device leaves it. From now on, while any group this seat
   * reads holds a leaf for `device`, native's whole-roster verify refuses
   * it with `leafRejected(device, "revoked")` (`identity_changed`):
   *   - `callState` (and the resume prefetch's state read), `callFrameKeys`
   *     and `callConfirmDowngrade` (its non-enrolled roster) throw it;
   *   - `callAdmit` throws it, whoever the joiner is, and so does
   *     `callVerifyJoinIntent` for an intent FROM `device`;
   *   - a Welcome seating `device` is refused with it (nothing joined);
   *   - an inbound commit whose resulting roster still holds `device`
   *     POISONS the row (`mls_poisoned_epoch` at the commit's epoch), and
   *     every later `callRemove` on it throws `mls_poisoned_epoch` at the
   *     row's epoch. A commit that removes the leaf applies normally.
   * `callRemove` of the leaf itself still stages (no verify on the remove
   * path); once that Remove is merged the roster verifies again. A
   * one-seat world stages it on GROUP too, where every other target still
   * answers `mls_group_not_found`. `callRosterIdentities` keeps answering
   * the unverified roster. A reconcile never restores a revoked pin (native
   * pins insert-if-absent only).
   *
   * Never this seat's own device: native never pins itself. An own
   * revocation reaches the session as `emitDeviceRevoked(…, true)`.
   */
  revokePin(device: MlsMemberDevice): void {
    this.#assertPeer(device, "revokePin");
    this.native.pins.set(identityOf(device), "revoked");
  }
  /**
   * This seat's native holds NO pin for `device` (an identity it never
   * learned): every refusal `revokePin` lists, with reason
   * `unknown_identity`, until this seat's `reconcileCallRoster` is called
   * with an entry for `device`'s user that lists `device`, which pins it
   * Active (as `pin_call_identities` does from the signed listing). A
   * reconcile of this seat's OWN user pins nothing, as native refuses it.
   */
  unpinPeer(device: MlsMemberDevice): void {
    this.#assertPeer(device, "unpinPeer");
    this.native.pins.set(identityOf(device), "unpinned");
  }
  /** This seat's native pin for `device` (`active` unless set otherwise). */
  pinOf(device: MlsMemberDevice): PinState {
    return this.native.pins.get(identityOf(device)) ?? "active";
  }
  #assertPeer(device: MlsMemberDevice, method: string): void {
    assert.ok(
      !sameDevice(device, this.me),
      `${method}(${identityOf(device)}): a device never pins itself`,
    );
  }
  /**
   * The bridge's `device_revoked` sink event (an `E2EEDeviceDelete` it
   * took), delivered NOW, the way `join_request` arrives: to the registered
   * sink, or nowhere when none is (it is never held). It touches no pin:
   * the bridge revokes natively before it emits, so a spec modelling a peer
   * revocation calls `revokePin` first.
   */
  emitDeviceRevoked(userId: string, deviceId: string, own: boolean): void {
    this.receive({ kind: "device_revoked", userId, deviceId, own });
  }
  /** Declare one local publication to the SFU as NONE (the unmute shape). */
  declarePlaintext(trackSid = "TR_local"): void {
    this.localPublications = [{ trackSid, encryption: 0 }];
  }
  /**
   * Whether the binding implements `onMediaHold` — the chip's amber. A
   * binding without it must never get a deferred verdict: the amber is the
   * only thing separating a deferral from an invisible green.
   */
  holdsSupported = true;
  /**
   * What `state.tsx` passes the session as `confirmFallbackAllowed`: `true`
   * on every shell but iOS. A spec modelling iOS sets it `false` (through
   * `newWorld`'s options or here, before the seat boots); one modelling a
   * caller that omits it sets it `undefined`, which the session must read as
   * a refusal. `ConnectOptions.confirmFallbackAllowed` overrides it for one
   * connect.
   */
  confirmFallbackAllowed = true;
  /**
   * What `state.tsx` passes the session as `plaintextForbidden`: `false` for
   * an Automatic or Open call. A spec modelling an Encrypted only voice
   * channel sets it `true` (through `newWorld`'s options or here, before the
   * seat boots); one modelling a caller that omits it sets it `undefined`,
   * which the session must read as forbidden.
   */
  plaintextForbidden = false;

  /**
   * Gate (d) — the senders whose frames the worker is currently DROPPING at an
   * index this device silenced. Empty by default: an ordinary healthy call has
   * nothing being discarded, and a spec that wants gate (d) to bite says so
   * with `dropFrames()`.
   *
   * The opposite default to `observedEncrypted`, which is modelled all-true
   * because it is the SFU's DECLARATION and structurally cannot witness this
   * class. The decode witness is a LOCAL measurement of frames that actually
   * arrived, so for a healthy call it genuinely holds.
   */
  #dropping: string[] = [];
  /** Whether the worker's heartbeat is arriving at all (fail-closed when not). */
  witnessAvailable = true;

  /** The worker is dropping these senders' frames at a silenced index. */
  dropFrames(...identities: string[]): void {
    for (const identity of identities) {
      // The witness is built from the SFU set, so naming somebody who is not
      // in it would silently model NO drops — a spec that reads green for the
      // wrong reason.
      assert.ok(
        this.sfu.includes(identity),
        `dropFrames(${identity}): not in the SFU set, so it owes no witness`,
      );
    }
    this.#dropping = identities;
  }

  /** The worker's heartbeat stopped — the patch is missing, or the worker died. */
  loseWitness(): void {
    this.witnessAvailable = false;
  }

  /**
   * Gate (d)'s input, built by handing a modelled worker window to the REAL
   * `summarizeDecodeWitness`.
   *
   * 🔴 It used to hand-build the `DecodeWitness` result instead, which meant
   * the reducer every one of these specs depends on was never exercised by
   * them — a second implementation of the thing under test, agreeing with
   * itself. Same shape as the chip assembly below.
   */
  decodeWitness(): DecodeWitness {
    if (!this.witnessAvailable) return DECODE_WITNESS_UNAVAILABLE;
    const self = identityOf(this.me);
    const remotes = this.sfu.filter((id) => id !== self);
    return summarizeDecodeWitness(
      remotes.map((identity) => {
        const dropped = this.#dropping.includes(identity) ? 10 : 0;
        return { identity, indexes: [{ keyIndex: 1, seen: 10, dropped }] };
      }),
    );
  }

  /**
   * Roster members this device has NOT verified (gate c). Empty by default:
   * the ladders these specs drive are about the media plane, and an
   * unverified member is a separate axis. It exists so the axis is
   * EXPRESSIBLE — the harness used to hardcode every member verified, so no
   * spec could state a gate-(c) hold even if it wanted one.
   */
  unverified = new Set<string>();

  /** Mark roster members unverified for gate (c). */
  markUnverified(...identities: string[]): void {
    for (const identity of identities) this.unverified.add(identity);
  }

  /**
   * Participants LiveKit has reported no encryption status for (gate b).
   *
   * 🔴 Empty by default, and `observedEncryption` otherwise answers TRUE for
   * everyone, because that is the SFU's DECLARATION and a peer whose frames
   * this device cannot decrypt still reports encrypted — which is exactly why
   * gate (b) cannot see the media plane and gate (d) exists.
   *
   * It is an axis at all because routing the harness through the real
   * assembly was only half the fix: the assembly now includes SELF in
   * `publishingIdentities` as production does, but with every identity
   * hardcoded observed-true, "our own publication is not observed encrypted"
   * — the desktop 0.57.0 defect — was still inexpressible here.
   */
  unobserved = new Set<string>();

  /** LiveKit has vouched for nothing about these identities. */
  markUnobserved(...identities: string[]): void {
    for (const identity of identities) this.unobserved.add(identity);
  }
  session!: MlsCallSession;

  readonly role: "creator" | "joiner";
  readonly channelId: string;
  /** This seat's device: the session's user and device, and its SFU identity. */
  readonly me: Identity;
  /** The DS this seat submits to (a private, non-arbitrating one by default). */
  readonly ds: Ds;
  /** This device's native store, which outlives every page (`Fleet.reload`). */
  readonly native = new SeatNative();
  /** The tab's `sessionStorage` (resume records), which outlives every page. */
  readonly sessionStorage: ResumeStorage = new MemoryResumeStorage();
  /** Seated on a shared, arbitrating DS (`newFleet`). */
  readonly fleet: boolean;
  #room: SfuRoom;
  /** A one-seat world's GROUP view; null in a fleet, which reads its rows. */
  #single: NativeGroup | null;
  #page: Page;
  #bridge: E2EEBridge | null = null;
  /** Claim tokens minted by every page of this seat, for unique tokens. */
  #claims = 0;
  /**
   * The `resumePrefetch` dep the live page's session was built with
   * (`undefined`: none). What the session does with it is its own business;
   * this is what the host handed over.
   */
  resumePrefetch: ResumePrefetchDep | undefined = undefined;
  /**
   * The `abortResumePrefetch` dep the live page's session was built with
   * (`undefined`: none), beside `resumePrefetch`. Calling it is what the
   * session would do; a spec may call it to play that part.
   */
  abortResumePrefetch: AbortResumePrefetchDep | undefined = undefined;
  /**
   * The signal of the live connect's prefetch, when the harness started it
   * (`prefetchFromBridge`); `undefined` otherwise. Aborted by the session's
   * `abortResumePrefetch`, by a hang-up and by the page's death alike.
   */
  resumePrefetchSignal: AbortSignal | undefined = undefined;
  /**
   * How many times the `abortResumePrefetch` the harness handed over
   * (`prefetchFromBridge`) was called, over every connect of this seat: by
   * the session, or by a spec playing it. The host's own aborts (a hang-up,
   * a page death) abort the controller directly and are not counted.
   */
  prefetchAborts = 0;

  /**
   * The live page's bridge, for a spec playing the HOST (`state.tsx`): a
   * keep, a claim, a prefetch, a discard. Calls through it are recorded in
   * `bridgeCalls` like the session's.
   */
  get bridge(): E2EEBridge {
    assert.ok(this.#bridge, `${identityOf(this.me)} has not booted a page`);
    return this.#bridge;
  }

  constructor(
    role: "creator" | "joiner",
    channelId: string,
    { me = SELF, ds, room }: WorldOptions = {},
  ) {
    this.role = role;
    this.channelId = channelId;
    this.me = me;
    this.ds = ds ?? new Ds(channelId);
    this.fleet = this.ds.arbitrates;
    this.#room = room ?? {
      participants: [SELF_ID, PEER_ID],
      sids: new Map<string, string[]>([[PEER_ID, ["TR_old"]]]),
    };
    this.#single = this.fleet
      ? null
      : { channelId, epoch: 0, leaves: [SELF, PEER], state: "active" };
    this.#page = this.#newPage();
  }

  /**
   * A fresh page: its tokens, its pre-sink hold and its kept-group registry.
   * The registry runs on the mock clock through page-scoped timers (a page
   * death cancels every one it armed; the mock clock is global), deletes
   * through the seat's native leave-clean, and keeps its records in the
   * seat's `sessionStorage`. A dead page's registry reaches native no more:
   * a delete it starts after its death never lands.
   */
  #newPage(): Page {
    const timers = new Set<unknown>();
    const page: Page = {
      dead: false,
      tokens: new Set<string>(),
      buffer: new MlsInboundBuffer(),
      timers,
      prefetchAbort: null,
      kept: new KeptLocalGroups({
        now: () => Date.now(),
        setTimer: (fn, ms) => {
          if (page.dead) return null;
          const handle = setTimeout(() => {
            timers.delete(handle);
            fn();
          }, ms);
          timers.add(handle);
          return handle;
        },
        clearTimer: (handle) => {
          if (!timers.delete(handle)) return;
          clearTimeout(handle as ReturnType<typeof setTimeout>);
        },
        deleteLocal: (groupId) =>
          page.dead
            ? new Promise<never>(() => {})
            : nativeLeaveCleanup(this, groupId),
        storage: this.sessionStorage,
        newToken: () => `claim-${this.me.device_id}-${++this.#claims}`,
      }),
    };
    return page;
  }

  #view(): NativeGroup | undefined {
    if (this.#single) return this.#single;
    const { current } = this.native;
    return current === null ? undefined : this.native.localGroups.get(current);
  }

  #viewOrFail(field: string): NativeGroup {
    const group = this.#view();
    assert.ok(
      group,
      `${identityOf(this.me)} holds no group to set ${field} on`,
    );
    return group;
  }

  /**
   * Start a page: a fresh `Session` for this device, on its own bridge and
   * with its own `startupWipeTokens`, bound to the media fakes. The native
   * store is the device's, so a page started after a page death finds every
   * row and pending commit the dead one left.
   *
   * The page's WS connects before any call does, so its mailbox drain lands
   * first (`drainMailbox`) and waits in the pre-sink hold for the session's
   * `start()`. Then the host's connect: `resumePrefetch` and
   * `abortResumePrefetch` are handed to the session as its deps;
   * `prefetchFromBridge` instead starts one on this page's bridge under a
   * fresh `AbortController` and hands over an abort of THAT controller, as
   * `state.tsx` does per connect attempt. With neither the session gets no
   * dep, as before resume existed.
   */
  boot(opts: ConnectOptions = {}): void {
    const page = this.#newPage();
    this.#page = page;
    this.drainMailbox();
    this.#bridge = bridgeFor(this, page);
    this.#newSession(opts);
  }

  /**
   * A new call on the SAME page (`state.tsx`'s next `connect()` after a
   * `hangUp`): a fresh `Session` on the live page's bridge, so it finds the
   * page's kept-group registry, claims and pending deletes as the hang-up
   * left them, and shares the page's `startupWipeTokens`. No WS reconnect,
   * so no mailbox drain. The publish gate is re-seeded with `negotiating`
   * and the chip's latch starts empty, as `connect()` leaves them. The deps
   * are `boot`'s; a same-page rejoin in the app runs its prefetch, so a
   * spec modeling one passes `prefetchFromBridge: true` (`Fleet.rejoin`).
   * Not started: the spec calls `start()`.
   */
  connect(opts: ConnectOptions = {}): void {
    assert.equal(this.#page.dead, false, "the page is dead: boot a new one");
    assert.equal(
      this.session.state(),
      "closed",
      "the previous call is still up: hang up first",
    );
    this.gate = new Set<PublishGateReason>(["negotiating"]);
    this.journal = [];
    this.localPublications = [];
    this.#newSession(opts);
  }

  /**
   * `state.tsx`'s `disconnect(opts)` for the live call, page kept: the
   * connect's prefetch is aborted FIRST (a claim it holds goes back to its
   * keep timer), then, on sign-out (`discardMls`), the bridge's
   * `discardKeptLocalGroups` runs ahead of the dispose, and the session is
   * disposed with `{ discard: discardMls }` — by default it KEEPS its group
   * (resume plan "Dispose / keep"). The gate, the chip's latch and hold and
   * the local publications are cleared, as the disconnect clears them: with
   * no room, `publishing()` means nothing until the next `connect`. The SFU
   * room is left as it is (a spec drives `onParticipantLeft` on the peers).
   */
  hangUp({ discardMls = false }: { discardMls?: boolean } = {}): void {
    const page = this.#page;
    page.prefetchAbort?.abort();
    page.prefetchAbort = null;
    if (discardMls) void this.bridge.discardKeptLocalGroups();
    this.session.dispose({ discard: discardMls });
    this.gate = new Set<PublishGateReason>();
    this.journal = [];
    this.localPublications = [];
  }

  /** A session on the live page with `opts`' deps, bound to its media fakes. */
  #newSession({
    resumePrefetch,
    abortResumePrefetch,
    prefetchFromBridge = false,
    confirmFallbackAllowed = this.confirmFallbackAllowed,
    plaintextForbidden = this.plaintextForbidden,
  }: ConnectOptions): void {
    const page = this.#page;
    const bridge = this.bridge;
    let prefetch = resumePrefetch;
    let abort = abortResumePrefetch;
    page.prefetchAbort = null;
    this.resumePrefetchSignal = undefined;
    if (prefetchFromBridge) {
      const controller = new AbortController();
      page.prefetchAbort = controller;
      this.resumePrefetchSignal = controller.signal;
      prefetch = bridge.prefetchResume(this.channelId, controller.signal);
      abort = () => {
        this.prefetchAborts++;
        controller.abort();
      };
    }
    this.resumePrefetch = prefetch;
    this.abortResumePrefetch = abort;
    this.session = new Session({
      bridge,
      userId: this.me.user_id,
      deviceId: this.me.device_id,
      channelId: this.channelId,
      startupWipeTokens: page.tokens,
      confirmFallbackAllowed,
      plaintextForbidden,
      ...(prefetch ? { resumePrefetch: prefetch } : {}),
      ...(abort ? { abortResumePrefetch: abort } : {}),
    });
    this.session.bindMedia(fakeMedia(this, page));
  }

  /**
   * PAGE DEATH: the webview is gone, the shell is not. The session is
   * disposed WITHOUT native teardown — its bridge is dead first, so its
   * leave-clean (and every continuation still in flight) reaches nothing —
   * and what lived in the page goes with it: the sink, the pre-sink buffer,
   * the kept-group registry and its timers, the live connect's prefetch
   * (aborted, so a held DS read released later never runs the dead page's
   * `giveUp`, whose recency clear would reach the tab's storage), the
   * publish gate, the chip's latch journal and the local publications. The
   * native store, the tab's `sessionStorage`, the DS (and its mailboxes)
   * and the SFU room are untouched, and so are the append-only logs a spec
   * reads (`states`, `events`, `bridgeCalls`, …).
   */
  pageDeath(): void {
    const page = this.#page;
    page.dead = true;
    page.prefetchAbort?.abort();
    page.prefetchAbort = null;
    for (const handle of page.timers) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    }
    page.timers.clear();
    this.session.dispose();
    this.sink = null;
    page.buffer.clear();
    this.gate = new Set<PublishGateReason>(["negotiating"]);
    this.journal = [];
    this.localPublications = [];
  }

  /**
   * A DS push to this device, as the bridge takes it. An envelope goes where
   * the real `mlsHoldVerdict` sends it: the registered sink, the page's
   * pre-sink hold, or nowhere (another device's copy). This bridge is never
   * disabled. A join request with no sink is dropped — it is broadcast-only,
   * and a late replay could admit a device that has since left.
   */
  receive(event: MlsSinkEvent): void {
    const sink = this.sink;
    if (event.kind !== "envelope") {
      sink?.(event);
      return;
    }
    const verdict = mlsHoldVerdict({
      sinkPresent: sink !== null,
      enabled: true,
      ownDeviceId: this.me.device_id,
      recipientDeviceId: event.recipientDeviceId,
    });
    if (verdict === "sink") sink?.(event);
    else if (verdict === "hold") this.#page.buffer.push(event);
  }

  /**
   * The WS connect's claim result and mailbox drain, as bonfire sends them
   * and the bridge takes them: the accepted claim clears the pre-sink hold,
   * then every envelope still in this device's mailbox arrives again, in
   * queue order (`receive`) — into the live sink if one is registered.
   */
  drainMailbox(): void {
    this.#page.buffer.clear();
    for (const envelope of this.ds.mailbox(this.me)) {
      this.receive({
        kind: "envelope",
        envelope,
        recipientDeviceId: this.me.device_id,
      });
    }
  }

  /** Empty the pre-sink buffer, in order (the flush at `registerMlsSink`). */
  takePreSink(): MlsSinkEvent[] {
    return this.#page.buffer.drain();
  }

  /** Seat a third member: the bystander role a 2-party world cannot express. */
  withThird(sids: string[] = ["TR_c_old"]): this {
    this.roster = [...this.roster, THIRD];
    this.sfu = [...this.sfu, THIRD_ID];
    this.sids.set(THIRD_ID, sids);
    return this;
  }

  frameKeys(): MlsFrameKeys {
    const keys = this.roster.map((m) => ({
      livekit_identity: identityOf(m),
      user_id: m.user_id,
      device_id: m.device_id,
      key_index: this.epoch % 16,
      epoch: this.epoch,
      frame_key_b64: `key-${this.epoch}`,
    }));
    const previous = this.native.lastKeys ?? [];
    this.native.lastKeys = keys;
    return { group_id: GROUP, epoch: this.epoch, keys, previous };
  }

  /**
   * GROUP's row as this world holds it, UNVERIFIED: the bridge's
   * `callState` verifies it against the pins first (`verifiedCallState`).
   */
  callState(): MlsCallState {
    return {
      group_id: GROUP,
      channel_id: this.channelId,
      epoch: this.epoch,
      state: "active",
      members: this.roster.map((m) => ({ ...m, user_verified: true })),
    };
  }

  /** Hand the session one inbound envelope with a scripted native outcome. */
  #deliver(
    contentType: string,
    kind: MlsProcessOutcome["kind"],
    epoch: number,
    removed: MlsMemberDevice[],
    {
      removedSelf = false,
      groupId = GROUP,
    }: { removedSelf?: boolean; groupId?: string } = {},
  ): void {
    // The default id is unchanged. Another group's envelope and a removed-self
    // one get their own, so the session's `#seen` dedup never skips them
    // against (and `outcomes` never overwrites) a same-epoch GROUP envelope.
    let id = `env-${kind}-${epoch}`;
    if (groupId !== GROUP) id += `@${groupId}`;
    if (removedSelf) id += "-removed-self";
    const envelope: MlsEnvelope = {
      id,
      content_type: contentType,
      group_id: groupId,
      epoch,
      ciphertext: "",
    };
    this.outcomes.set(envelope.id, {
      group_id: groupId,
      kind,
      epoch,
      removed_self: removedSelf,
      removed,
    });
    // `epoch` is GROUP's; another group's envelope does not move it.
    if (groupId === GROUP) this.epoch = epoch;
    assert.ok(this.sink, "the session registered no sink");
    this.sink({
      kind: "envelope",
      envelope,
      recipientDeviceId: this.me.device_id,
    });
  }

  /**
   * The admitter's Welcome lands (the joiner's ladder resolves on it). Safe at
   * any moment, including while the ladder is suspended in a held
   * `callJoinIntent` / `mlsJoinIntent`: the drain does not wait on the ladder,
   * so it reaches the session as a Welcome arriving mid-broadcast would. A
   * `groupId` other than `GROUP` is ANOTHER group's Welcome.
   */
  async welcome(epoch: number, groupId: string = GROUP): Promise<void> {
    this.#deliver("mls_welcome", "welcome_joined", epoch, [], { groupId });
    await flush();
  }

  /**
   * A commit for `epoch` that removed THIS device lands: its outcome carries
   * `removed_self: true`, so the drain takes `ack_removed_self` and schedules
   * `#onRemovedSelf` as a group action. That action runs on a `setTimeout(0)`
   * under the fake clock, so `advance(t, 1)` before asserting on it; and the
   * session drops it while another group action (an establish, a join
   * ladder) is still in flight. `sfu` and `roster` stay as the spec seated
   * them — `#onRemovedSelf` branches on whether SELF is still in the SFU.
   *
   * Processing it EVICTS GROUP (`evicted`) until that action's leave-clean:
   * an admit built on GROUP in between (one waiting on the lock behind a
   * held `processEnvelope`) is refused `add-members`, and `#stageAndSubmit`
   * goes loud without submitting. So this can never leave a submit in
   * flight under a group swap; `receiverLag` can.
   */
  async removedSelf(epoch: number): Promise<void> {
    this.#deliver("mls_commit", "commit_applied", epoch, [this.me], {
      removedSelf: true,
    });
    await flush();
  }

  /**
   * A GROUP commit lands `LAG_DESYNC_THRESHOLD` epochs ahead, and the gap
   * refetch finds GROUP that far past us: the drain's receiver-lag desync,
   * the smallest faithful way to make the DRAIN schedule `#rejoinFresh` on a
   * group that is still buildable.
   *   1. Native `process_commit` rejects the commit with `MlsEpochGap`
   *      (`envelope.epoch > last_epoch + 1`) and applies nothing, so GROUP
   *      stays operational and `epoch` does not move.
   *   2. `classifyEnvelopeError` makes that `park`, and `drainAction` a
   *      `gap_refetch` from `epoch + 1` (the park bound is not reached).
   *   3. `#gapRefetchInline` fetches while still HOLDING the lock. The DS
   *      answers every commit from `epoch + 1` up to the envelope's, which is
   *      its current epoch; `lagAction` reads that as `desync` and schedules
   *      `#rejoinFresh` (`rejoin_fresh:receiver_lag`) as a 0 ms group action.
   *
   * The envelope is neither acked nor re-queued. The rejoin leave-cleans
   * GROUP only when it RUNS, so `advance(t, 1)` before asserting on it. An
   * admit built on GROUP in between (one waiting on the lock behind a held
   * `processEnvelope`) is accepted, and its submit is in flight when the
   * group is replaced.
   *
   * That DS is `LAG_DESYNC_THRESHOLD` epochs past the admit's epoch, so an
   * honest one answers its submit `Lost`. The stub's default `Won` after
   * this driver is a DS whose two answers disagree; `answerSubmitOnce`
   * carries the honest `Lost` and the answers its arm needs next.
   */
  async receiverLag(): Promise<void> {
    const expected = this.epoch + 1;
    const current = expected + LAG_DESYNC_THRESHOLD;
    // The session's own threshold: one epoch less must not desync.
    assert.equal(lagAction(current, expected).do, "desync");
    assert.notEqual(lagAction(current - 1, expected).do, "desync");
    assert.equal(
      this.fetchCommitsAnswer,
      null,
      "a gap refetch answer is already scripted",
    );
    const envelope: MlsEnvelope = {
      id: `env-lag-${current}`,
      content_type: "mls_commit",
      group_id: GROUP,
      epoch: current,
      ciphertext: "",
    };
    this.rejections.set(envelope.id, epochGap(GROUP, expected, current));
    const commits: MlsCommitInfo[] = [];
    for (let epoch = expected; epoch <= current; epoch++) {
      commits.push({
        group_id: GROUP,
        epoch,
        committer: PEER,
        commit: `commit-${epoch}`,
        added: [],
        removed: [],
      });
    }
    this.fetchCommitsAnswer = {
      groupId: GROUP,
      fromEpoch: expected,
      result: { kind: "ok", body: { commits, current_epoch: current } },
    };
    assert.ok(this.sink, "the session registered no sink");
    this.sink({
      kind: "envelope",
      envelope,
      recipientDeviceId: this.me.device_id,
    });
    await flush();
  }

  /**
   * A commit for `epoch` lands and native fires keys-changed for it: the
   * drain records the inbound memo, then the rotation seam installs.
   */
  async commit(epoch: number, removed: MlsMemberDevice[] = []): Promise<void> {
    this.#deliver("mls_commit", "commit_applied", epoch, removed);
    await flush();
    await this.session.onLocalKeysChanged(GROUP, epoch);
    await flush();
  }

  /**
   * The chip the USER reads — `state.tsx`'s latch protocol replayed over the
   * media-plane callbacks, then the real `chipState`.
   *
   * Every other accessor here reports what the session SAID. Five of the six
   * defects six review rounds found lived in the gap between that and what the
   * chip shows, and none of them was visible to a spec asserting on the
   * callback stream: `state.tsx` latches first-wins (a `loud` under an
   * existing latch is a no-op unless its meta names the latched error as the
   * one it `replaces`) and clears on object IDENTITY, so a `clear` of a
   * superseded error that was never replaced wipes the signal outright.
   *
   * `observedEncryption` is modelled as ALL TRUE on purpose. It is the SFU's
   * declaration, not a decrypt: a peer whose frames this device cannot decrypt
   * still reports encrypted, which is exactly why gate (b) cannot see any of
   * this and why the media plane has to.
   *
   * 🔴 It goes through the REAL `chipStateFrom`. It used to hand-build the
   * `ChipInputs` literal, and that copy had drifted: it excluded SELF from
   * `publishingIdentities` entirely, where production includes the local
   * participant and excludes only our OWN screen leg — so no spec here could
   * express "our own publication is not observed encrypted", and every gate-(b)
   * assertion in these suites was evidence about a second implementation. The
   * whole point of the `chipInputs` extraction was that there be exactly one.
   */
  /**
   * Whether the session is HOLDING the publish gate — literally
   * `gate.size === 0`, and nothing more.
   *
   * 🔴 Not "whether media can leave this device". During the 2026-09-08 legs
   * the reason set was non-empty and the wire was not quiet, so no assertion
   * over this model can fail for the leg's reason; whether a held gate reaches
   * the wire is `publishGate.test.ts`'s job, against a fake of livekit's own
   * bookkeeping. Read this as "the session kept its side of the promise".
   */
  publishing(): boolean {
    return this.gate.size === 0;
  }

  /**
   * The product's banner rule (`callBanner(...).kind`) reduced to "a
   * latched-loud banner is up": `terminal_loud` or `cannot_verify` — the two
   * kinds `redBannerKind` raises off a latched loud chip, and with them the
   * hedged sentence "Your audio and video should stay paused". Not a second
   * rule: `state.tsx`'s `callBanner()` feeds the same policy, and every input
   * it declares is passed here at the value a session-level ladder has for
   * it — readiness `ready` and a session (a session exists at all only on a
   * ready device), the chip and mode live, the latch from the replayed
   * protocol, and no pause disproof (no witness episode runs in these
   * ladders; `publishGateEpisode.test.ts` owns that axis).
   */
  terminalLoud(): boolean {
    const kind = callBanner({
      chip: this.chip(),
      mode: this.session.callMode(),
      latchedError: this.#replay().latch !== undefined,
      readiness: "ready",
      hasSession: true,
      pauseDisproved: false,
      pauseDisproofConfirmed: false,
    }).kind;
    return kind === "terminal_loud" || kind === "cannot_verify";
  }

  /**
   * `state.tsx`'s latch protocol over the media-plane callbacks, replayed —
   * VERBATIM its `onEncryptionState` binding over `callEncryptionLatch`:
   *
   *   "loud"  → latch === undefined || latch.error === meta?.replaces
   *               ? { error, ...meta } : latch
   *   "clear" → latch?.error === error ? undefined : latch
   *
   * First-wins, except that an emission naming the latched error as the one
   * it `replaces` (the media→control upgrade) takes over in ONE write; the
   * clear is identity-matched on `.error`. A bare `"clear"` (no error) touches
   * nothing, as the binding's does. Without this mirror every session spec
   * would measure the harness instead of the product.
   */
  #replay(): { latch: ReplayedLatch | undefined; mediaHold: boolean } {
    let latch: ReplayedLatch | undefined;
    let mediaHold = false;
    for (const entry of this.journal) {
      if (entry.kind === "hold") {
        mediaHold = entry.active;
      } else if (entry.state === "loud" && entry.error !== undefined) {
        latch =
          latch === undefined || latch.error === entry.meta?.replaces
            ? { error: entry.error, ...(entry.meta ?? {}) }
            : latch;
      } else if (entry.state === "clear" && entry.error !== undefined) {
        latch = latch?.error === entry.error ? undefined : latch;
      }
    }
    return { latch, mediaHold };
  }

  /**
   * `overrides` replace inputs this world otherwise holds fixed: a device
   * running a session has one (`hasSession`), its channel has an open group,
   * it needs no setup, and gate (d) reads the modelled worker window through
   * the real `summarizeDecodeWitness` (`decodeWitness()`). A spec overriding
   * `decodeWitness` hands the chip a verdict the modelled window did not
   * produce, so it is for driving the chip's ARMS, not for evidence about the
   * witness.
   */
  chip(
    overrides: Partial<{
      hasSession: boolean;
      channelHasOpenGroup: boolean;
      deviceNeedsSetup: boolean;
      decodeWitness: DecodeWitness;
      pausedByServer: boolean;
    }> = {},
  ): ChipState {
    const { latch, mediaHold } = this.#replay();
    const mode = this.session.callMode();
    const sessionState = this.session.state();
    const {
      hasSession = true,
      channelHasOpenGroup = true,
      deviceNeedsSetup = false,
      decodeWitness = this.decodeWitness(),
      // The iOS server switch (`iosCallSwitch`): off only where a spec says.
      pausedByServer = false,
    } = overrides;
    return chipStateFrom({
      hasSession: () => hasSession,
      pausedByServer: () => pausedByServer,
      sessionState: () => sessionState,
      mode: () => mode,
      mediaHold: () => mediaHold,
      // The `ChipLatch` shape `state.tsx` feeds: origin and keyed-ness only,
      // never the error or what it replaced.
      latch: (): ChipLatch | undefined =>
        latch && {
          origin: latch.origin,
          mediaKeyed: latch.mediaKeyed ?? false,
        },
      rosterVerified: () =>
        this.roster.map((m) => !this.unverified.has(identityOf(m))),
      channelHasOpenGroup: () => channelHasOpenGroup,
      // Both read only on the no-session path; a device running a session
      // is enrolled, and its peers are the ones publishing.
      deviceNeedsSetup: () => deviceNeedsSetup,
      peerCouldEncrypt: () => this.sfu.some((id) => id !== identityOf(this.me)),
      decodeWitness: () => decodeWitness,
      observedEncryption: (identity) =>
        this.unobserved.has(identity) ? undefined : true,
      // Every SFU participant publishes one track, INCLUDING self. The
      // production assembly excludes only our own screen leg, and these
      // ladders have none.
      room: () => ({
        localIdentity: identityOf(this.me),
        participants: this.sfu.map((identity) => ({
          identity,
          publicationCount: 1,
        })),
        localPublications: [...this.localPublications],
      }),
    });
  }

  /**
   * The `(state, error)` PROJECTION of every `"clear"` since `index` — which
   * error was named, and when. `meta` is deliberately not in it: a `"clear"`
   * never carries one, and `loudSince` below is the same projection so the
   * two read alike. The meta a `"loud"` carried is asserted on `states`
   * itself (`latchLoud`) or read through `chip()`.
   */
  clearsSince(index: number): EncryptionStateCall[] {
    return this.#project(index, "clear");
  }

  /**
   * The `(state, error)` projection of every `"loud"` since `index`: WHICH
   * error latched and WHEN. The meta that rode it is not in the projection —
   * see `clearsSince`.
   */
  loudSince(index: number): EncryptionStateCall[] {
    return this.#project(index, "loud");
  }

  #project(index: number, state: MediaEncryptionState): EncryptionStateCall[] {
    return this.states
      .slice(index)
      .filter((s) => s.state === state)
      .map((s) => ({ state: s.state, error: s.error }));
  }

  /** The key index a sender publishes at for `epoch` (`epoch mod 16`). */
  indexAt(epoch: number): number {
    return epoch % 16;
  }

  /** The worker's decode-path missing key: the one shape that names its pair. */
  missingKey(identity: string, epoch: number): Error {
    return new Error(
      `MissingKey: missing key at index ${this.indexAt(epoch)} for participant ${identity}`,
    );
  }
}

/**
 * An installer that, like `MlsKeyProvider.#install`, posts entries and awaits
 * between them — and can raise an InvalidKey in that gap, exactly once. Its
 * `applyLocalKey` can instead THROW a scripted error (`failLocalKeyOnce`)
 * before posting anything, where the real one throws
 * `MissingLocalFrameKeyError` — ahead of its first await, so the rejection
 * reaches the caller's `catch` with no microtask gap, as the real one does.
 * `applyKeys` is that same function: the real installer switches the local
 * send key inside its immediate-path install too, so a scripted local-key
 * failure must be reachable from the immediate path as well as the grace.
 * Only `applyRemoteKeys` bypasses the check — it installs no local key.
 * A dead page's install raises nothing (its worker is gone).
 *
 * A live page's install is recorded in `keyInstalls` as it enters (after
 * the scripted-failure check) and, only while `holdKeyInstall` is open,
 * waits there before posting anything. With no hold open it adds no await:
 * every install settles on exactly the microtask it always did. A held
 * local install can throw a scripted error as it leaves the hold
 * (`failHeldLocalKeyOnce`).
 */
function fakeInstaller(world: World, page: Page): KeyInstaller {
  type Method = World["keyInstalls"][number]["method"];
  /** Record the entry; the open hold, if any (a dead page: neither). */
  const enter = (method: Method, frameKeys: MlsFrameKeys) => {
    if (page.dead) return null;
    world.keyInstalls.push({ method, epoch: frameKeys.epoch });
    return world.keyInstallGate;
  };
  const install = async () => {
    await Promise.resolve(); // first entry posted, awaiting importKey
    const error = world.midInstallError;
    if (error && !page.dead) {
      world.midInstallError = null;
      world.session.noteEncryptionError(error);
    }
    await Promise.resolve(); // second entry
  };
  const local = (method: Method) => async (frameKeys: MlsFrameKeys) => {
    const failure = world.localKeyFailure;
    if (failure && !page.dead) {
      world.localKeyFailure = null;
      throw failure;
    }
    const held = enter(method, frameKeys);
    if (held) {
      await held;
      const late = world.heldLocalKeyFailure;
      if (late && !page.dead) {
        world.heldLocalKeyFailure = null;
        throw late;
      }
    }
    await install();
  };
  return {
    applyKeys: local("applyKeys"),
    applyRemoteKeys: (frameKeys) => {
      const held = enter("applyRemoteKeys", frameKeys);
      return held ? held.then(install) : install();
    },
    applyLocalKey: local("applyLocalKey"),
    resetForGroup: () => {},
  };
}

/**
 * The media binding. Every write a dead page's session could still make
 * (a continuation that was not waiting on the bridge) is dropped: that UI is
 * gone, and the next page's gate and latch must not inherit it.
 */
function fakeMedia(world: World, page: Page): MlsMediaBinding {
  return {
    installer: fakeInstaller(world, page),
    localIdentity: () => identityOf(world.me),
    sfuParticipants: () => [...world.sfu],
    participantTrackSids: (identity) => world.sids.get(identity) ?? [],
    sfuConnected: () => world.connected,
    localPublications: () => [...world.localPublications],
    republishLocalPublications: async (trackSids) => {
      if (page.dead) return;
      world.republished.push([...trackSids]);
      if (world.republishGate) await world.republishGate;
      if (page.dead) return;
      // The republish comes up GCM, as the real seam's does.
      world.localPublications = world.localPublications.map((p) =>
        trackSids.includes(p.trackSid)
          ? { ...p, encryption: ENCRYPTION_TYPE_GCM }
          : p,
      );
    },
    pausePublishing: async (reason) => {
      if (page.dead) return;
      world.gate.add(reason);
      world.gateLog.push(`+${reason}`);
    },
    resumePublishing: async (reason) => {
      if (page.dead) return;
      world.gate.delete(reason);
      world.gateLog.push(`-${reason}`);
    },
    onEncryptionState: (state, error, meta) => {
      if (page.dead) return;
      // `meta` is added as a key only when the session passed one: a strict
      // deepEqual treats `{ meta: undefined }` and `{}` as different objects,
      // and every exact-shape `"clear"` assertion is written without it.
      const call: EncryptionStateCall =
        meta === undefined ? { state, error } : { state, error, meta };
      world.states.push(call);
      world.events.push(`state:${state}`);
      world.journal.push({ kind: "state", ...call });
    },
    ...(world.holdsSupported
      ? {
          onMediaHold: (active: boolean) => {
            if (page.dead) return;
            world.holds.push(active);
            world.events.push(`hold:${active}`);
            world.journal.push({ kind: "hold", active });
          },
        }
      : {}),
    onCallModeChanged: (mode) => {
      if (!page.dead) world.modes.push(mode.kind);
    },
    autoLeave: (reason) => {
      if (!page.dead) world.autoLeaves.push(reason);
    },
    setEncryptionEnabled: async () => {},
  };
}

type Recorder = <A extends unknown[], R>(
  name: string,
  fn: (...args: A) => R,
) => (...args: A) => R;

/** Every bridge method the join ladder + rotation seam + reconcile need. */
function bridgeFor(world: World, page: Page): E2EEBridge {
  const record: Recorder =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      world.bridgeCalls.push(name);
      const hook = world.nextCallHooks.get(name);
      if (hook) {
        world.nextCallHooks.delete(name);
        try {
          hook(...args);
        } catch (error) {
          specFailure(`the beforeNextCall hook for ${name} threw: ${error}`);
        }
      }
      return fn(...args);
    };
  // Session fetches that ENTERED with a Welcome currency default armed and
  // are still held (`holdGapRefetch`): the check itself, in flight. A
  // `callState` meanwhile (a reconcile under the hold) must not take the
  // default from it. Page memory, as a dead page's held fetch never ends.
  let heldCurrencyFetches = 0;
  const stubs: BridgeStubs = {
    registerMlsSink: record("registerMlsSink", (sink) => {
      world.sink = sink;
      return () => {
        world.sink = null;
      };
    }),
    // Above the low-water mark: nothing to publish, no MFA prompt. Counted by
    // `record` BEFORE it waits on `holdReplenish`; with no hold open it
    // settles exactly as a bare `async` return does.
    mlsReplenish: record("mlsReplenish", async () => {
      if (world.replenishGate) await world.replenishGate;
      return null;
    }),
    callCreate: record(
      "callCreate",
      async (channelId, _userId): Promise<MlsCallCreated> => {
        const group_id =
          world.nextGroup ?? (world.role === "creator" ? GROUP : "orphan-0");
        return {
          group_id,
          payload: {
            group_id,
            channel_id: channelId,
            device_id: world.me.device_id,
          },
        };
      },
    ),
    mlsCreateGroup: record(
      "mlsCreateGroup",
      async (payload): Promise<MlsHttpResult<ResponseCreateMlsGroup>> => {
        if (world.nextGroup !== null && payload.group_id === world.nextGroup) {
          world.nextGroup = null;
          return { kind: "ok", body: { result: "Created" } };
        }
        return world.role === "creator"
          ? { kind: "ok", body: { result: "Created" } }
          : {
              kind: "conflict",
              body: {
                result: "Conflict",
                open_group_id: GROUP,
                channel_id: world.channelId,
              },
            };
      },
    ),
    callLocalGroups: record("callLocalGroups", async () => []),
    // Through the page's registry, as the bridge's is (R-W2-2): the group is
    // marked in flight, loses any keep entry and every recency record naming
    // it, all before the native delete (`nativeLeaveCleanup`) is awaited.
    // Counted by `record` BEFORE it waits on `holdLeaveCleanup`.
    callLeaveCleanup: record("callLeaveCleanup", (groupId) =>
      page.kept.cleanup(groupId),
    ),
    // A native state read also expires a pending Welcome currency default
    // (`welcomeCurrencyEpoch`) that no held fetch entered with: the check's
    // fetch is the first DS call after the adopting envelope, while the
    // resume tail (`#catchUpTail`) reads native's epoch here first and then
    // asks exactly the range a Welcome at that epoch would arm, so a default
    // still armed would answer the tail.
    // Both verify the roster against this seat's pins first (`SeatNative.
    // pins`), as `mls_call_state` and `mls_call_frame_keys` do; with no pin
    // set that is a no-op.
    callState: record("callState", async () => {
      if (heldCurrencyFetches === 0) world.welcomeCurrencyEpoch = null;
      return verifiedCallState(world, GROUP);
    }),
    callFrameKeys: record("callFrameKeys", async () => {
      const held = world.frameKeysGate;
      if (held) {
        await held;
        const failure = world.frameKeysFailure;
        if (failure) {
          world.frameKeysFailure = null;
          throw failure;
        }
      }
      const rejected = rosterRejection(world, world.roster);
      if (rejected) throw rejected;
      return world.frameKeys();
    }),
    // Joiner pre-pin: no local group before the Welcome (the session
    // tolerates the throw and pins from the SFU set).
    callRosterIdentities: record("callRosterIdentities", async () => {
      throw new Error("mls_group_not_found");
    }),
    // Counted by `record` BEFORE it waits on `holdReconcileRoster`. Past the
    // hold the listing has arrived: every UNPINNED device it was asked for
    // is pinned Active (`pin_call_identities`, insert-if-absent: a revoked
    // pin stays revoked, and this seat's own user is never pinned). A page
    // that died under the hold pins nothing.
    reconcileCallRoster: record("reconcileCallRoster", async (roster) => {
      if (world.reconcileRosterGate) await world.reconcileRosterGate;
      if (!page.dead) pinFromListing(world, roster);
      return [];
    }),
    // Both intent stubs are counted by `record` BEFORE they wait on a hold
    // (`holdCallJoinIntent` / `holdJoinIntent`). With no hold open and nothing
    // scripted (`failCallJoinIntentOnce` / `answerJoinIntentOnce`) they settle
    // exactly as a bare `async` return does.
    // In a fleet the signed intent is also a native row (`mls_join_intents`),
    // the one a Welcome needs to be accepted, and the broadcast goes to the
    // DS, which fans it out.
    callJoinIntent: record(
      "callJoinIntent",
      async ({ groupId }): Promise<MlsJoinIntentPayload> => {
        if (world.callJoinIntentGate) await world.callJoinIntentGate;
        const failure = world.callJoinIntentFailure;
        if (failure) {
          world.callJoinIntentFailure = null;
          throw failure.error;
        }
        if (world.fleet) {
          world.native.intents.add(groupId);
          return {
            device_id: world.me.device_id,
            key_package_ref: `kp-ref-${world.me.device_id}`,
            signature: `sig-${world.me.device_id}`,
          };
        }
        return {
          device_id: world.me.device_id,
          key_package_ref: "kp-ref",
          signature: "sig",
        };
      },
    ),
    mlsJoinIntent: record(
      "mlsJoinIntent",
      async (groupId, payload): Promise<MlsHttpResult<void>> => {
        if (world.joinIntentGate) await world.joinIntentGate;
        const answer = world.joinIntentAnswer;
        if (answer) {
          world.joinIntentAnswer = null;
          return answer;
        }
        if (world.fleet) return world.ds.joinIntent(world, groupId, payload);
        return { kind: "ok", body: undefined };
      },
    ),
    // Counted by `record` BEFORE it waits on `holdProcessEnvelope`. A native
    // rejection answers as the bridge's `processEnvelope` does. A scripted
    // rejection or outcome wins in a fleet too; with neither, the seat's
    // native store processes the envelope (`processNatively`). A one-seat
    // world with neither fails the spec (`specFailure`). A GROUP Welcome the
    // session adopts arms the currency check's default answer; any envelope
    // taken after it expires one still armed (see `welcomeCurrencyEpoch`).
    processEnvelope: record(
      "processEnvelope",
      async (envelope): Promise<EnvelopeDisposition> => {
        world.welcomeCurrencyEpoch = null;
        if (world.processGate) await world.processGate;
        if (world.rejections.has(envelope.id)) {
          return classifyEnvelopeError(world.rejections.get(envelope.id));
        }
        const outcome = world.outcomes.get(envelope.id);
        if (!outcome && world.fleet) {
          return processNatively(world, page, envelope);
        }
        if (!outcome) {
          throw specFailure(`no scripted outcome for envelope ${envelope.id}`);
        }
        if (outcome.removed_self) world.evicted.add(outcome.group_id);
        // The session's own adopt rule, against its live group as it stands
        // now: a Welcome it will refuse must not arm a default answer.
        if (
          !world.fleet &&
          outcome.kind === "welcome_joined" &&
          outcome.group_id === GROUP &&
          welcomeVerdict({
            welcomeGroupId: outcome.group_id,
            liveGroupId: world.session.groupId(),
            waitGeneration: null,
            liveGeneration: 0,
          }).adopt
        ) {
          world.welcomeCurrencyEpoch = outcome.epoch;
        }
        return { kind: "processed", outcome, ack: true };
      },
    ),
    // `E2EEAck`: the ids leave this device's DS mailbox, so no later drain
    // re-delivers them.
    ackEnvelopes: record("ackEnvelopes", (ids) => world.ds.ack(world.me, ids)),
    // `GET /mls/groups/<id>/commits?from_epoch=` as the SESSION asks it: the
    // gap refetch (`#gapRefetchInline`), the Welcome currency check
    // (`#fetchWelcomeCurrency`) and the resume tail (`#catchUpTail`) alike —
    // the stub cannot tell them apart, so every injector below reaches all
    // three. The resume PREFETCH never comes here: it reads the DS route
    // (`Ds.requestFetchCommits`, the `failFetchCommitsOnce` /
    // `holdFetchCommits` family), and nothing here reaches it.
    //
    // Counted by `record` BEFORE it waits on `holdGapRefetch`; past the hold
    // a `failGapRefetchOnce` rejects first. Then it answers what
    // `receiverLag` (or a spec) scripted in `fetchCommitsAnswer`, for the
    // range it scripted. In a fleet, with nothing scripted, the DS answers —
    // and a caller whose user is not a member gets the route's 404, which the
    // bridge throws. A one-seat world answers the pending currency check
    // (`welcomeCurrencyEpoch`) with the pinned default, and only after any
    // scripted answer had its turn; any other fetch fails the spec
    // (`specFailure`).
    mlsFetchCommits: record(
      "mlsFetchCommits",
      async (groupId, fromEpoch): Promise<FetchCommitsResult> => {
        const gate = world.gapRefetchGate;
        if (gate) {
          const check = world.welcomeCurrencyEpoch !== null;
          if (check) heldCurrencyFetches++;
          try {
            await gate;
          } finally {
            if (check) heldCurrencyFetches--;
          }
        }
        const failure = world.gapRefetchFailure;
        if (failure) {
          world.gapRefetchFailure = null;
          throw failure.error;
        }
        const currency = world.welcomeCurrencyEpoch;
        world.welcomeCurrencyEpoch = null;
        const answer = world.fetchCommitsAnswer;
        if (
          answer &&
          answer.groupId === groupId &&
          answer.fromEpoch === fromEpoch
        ) {
          world.fetchCommitsAnswer = null;
          return answer.result;
        }
        if (!answer && world.fleet) {
          const result = world.ds.fetchCommits(
            groupId,
            fromEpoch,
            world.me.user_id,
          );
          if (result.kind !== "not_found") return result;
          throw dsFailure(
            "GET",
            `/mls/groups/${groupId}/commits?from_epoch=${fromEpoch}`,
            "404",
          );
        }
        if (
          !world.fleet &&
          currency !== null &&
          groupId === GROUP &&
          fromEpoch === currency + 1
        ) {
          return {
            kind: "ok",
            body: { commits: [], current_epoch: world.epoch },
          };
        }
        throw specFailure(
          answer
            ? `the gap refetch asked for another range: ${groupId} from ` +
                `${fromEpoch}, scripted ${answer.groupId} from ${answer.fromEpoch}`
            : `no scripted gap refetch of ${groupId} from ${fromEpoch}`,
        );
      },
    ),
    // The ghost-divergence timer fires 30 s after a member is seen in the MLS
    // roster but not in the SFU set, and stages a Remove. Specs that run past
    // that (a suspended hold outliving its bound) would otherwise die on an
    // unstubbed method. `mls_group_not_found` is the shape the session already
    // treats as a benign no-op — another member's Remove won the race — so the
    // ghost path runs to completion without deciding anything.
    //
    // An EVICTED group is the exception. `mls_call_remove` finds the target
    // leaf before `remove_members`, so a vanished target is still
    // `mls_group_not_found` there, but a member the group still holds reaches
    // `remove_members` and is refused `remove-members` (`UseAfterEviction`).
    //
    // In a fleet a held target is REMOVED: the Remove is staged for the next
    // epoch on the seat's own row, and submitted like any commit. A
    // poisoned row refuses first, at its own epoch (`MlsPoisonedEpoch`).
    //
    // No roster verify on this path (`mls_call_remove` locates the leaf by
    // its unverified credential), so a leaf this seat's pins refuse is
    // still removable. A one-seat world stages that Remove on GROUP as a
    // fleet would; every other target there still answers
    // `mls_group_not_found`.
    callRemove: record("callRemove", async (groupId, userId, deviceId) => {
      const target = `${userId}:${deviceId}`;
      const self = identityOf(world.me);
      const local = world.fleet ? world.native.localGroups.get(groupId) : null;
      if (local && local.state !== "active") {
        throw poisonedEpoch(groupId, local.epoch);
      }
      const roster = local ? membersOf(local.leaves) : world.roster;
      const held = roster.some(
        (m) => identityOf(m) === target && identityOf(m) !== self,
      );
      if (world.evicted.has(groupId) && held) throw mlsCode("remove-members");
      const refused =
        !world.fleet && groupId === GROUP && world.native.pins.has(target);
      if ((local || refused) && held) {
        const epoch = (local ? local.epoch : world.epoch) + 1;
        const commit: MlsSubmitCommit = {
          device_id: world.me.device_id,
          epoch,
          commit: `commit-remove-${epoch}-${world.me.device_id}`,
          added: [],
          removed: [{ user_id: userId, device_id: deviceId }],
        };
        world.stagedCommits.set(groupId, commit);
        return commit;
      }
      throw Object.assign(new Error("mls_group_not_found"), {
        type: "mls_group_not_found",
      });
    }),
    // ---- The admit path: verify, claim, stage, submit, merge ----
    //
    // When these were added (at bf8278e4) no session spec touched any of
    // them: an instrumented Proxy logged no unstubbed access across the four
    // specs. Shapes follow `components/client/e2ee.ts`. Native failures cross
    // IPC as `{ type: "<snake_case>", … }` (e2ee-core `Error`,
    // `#[serde(tag = "type")]`); the session reads only `type`, so they are
    // raised here as an `Error` carrying it, as `callRemove`'s is.
    //
    // Read-only native pin check: resolves, or rejects on an unpinned leaf.
    // The requester's pin is the one read (`verify_join_intent`): a revoked
    // or unpinned requester is refused as `pinRejection` says.
    callVerifyJoinIntent: record("callVerifyJoinIntent", async (request) => {
      const rejected = pinRejection(world, request);
      if (rejected) throw rejected;
    }),
    // `POST /mls/key_packages/claim`: one `Claimed` result per target.
    mlsClaimKeyPackage: record(
      "mlsClaimKeyPackage",
      async (body): Promise<MlsHttpResult<{ results: MlsClaimResult[] }>> => ({
        kind: "ok",
        body: {
          results: body.targets.map((target) => ({
            user_id: target.user_id,
            device_id: target.device_id,
            status: "Claimed" as const,
            key_package_ref: `kp-ref-${target.device_id}`,
            key_package: `kp-${target.device_id}`,
            mls_signature_key: `sig-key-${target.device_id}`,
            binding_signature: `binding-${target.device_id}`,
            reused: false,
          })),
        },
      }),
    ),
    // `mls_call_admit`: stages an Add + Welcome for the NEXT epoch and
    // applies nothing until the DS answers. On an evicted group
    // `add_members` fails `UseAfterEviction`: `add-members`. In a fleet the
    // next epoch is the seat's own row's, and a group it does not hold is
    // `mls_group_not_found`; the commit and Welcome name their committer, so
    // two seats' commits at one epoch never read as the same commit. Before
    // any of it, the pins (`admitRejection`): native verifies the
    // requester's intent and then the whole roster before `add_members`.
    callAdmit: record(
      "callAdmit",
      async (request): Promise<MlsSubmitCommit> => {
        const rejected = admitRejection(world, request);
        if (rejected) throw rejected;
        if (world.evicted.has(request.group_id)) throw mlsCode("add-members");
        let epoch = world.epoch + 1;
        let suffix = "";
        if (world.fleet) {
          const local = world.native.localGroups.get(request.group_id);
          if (!local) throw groupNotFound(request.group_id);
          epoch = local.epoch + 1;
          suffix = `-${world.me.device_id}`;
        }
        const commit: MlsSubmitCommit = {
          device_id: world.me.device_id,
          epoch,
          commit: `commit-add-${epoch}${suffix}`,
          welcome: `welcome-${epoch}${suffix}`,
          added: [{ user_id: request.user_id, device_id: request.device_id }],
          removed: [],
        };
        world.stagedCommits.set(request.group_id, commit);
        return commit;
      },
    ),
    // `POST /mls/groups/<id>/commits`. Counted by `record` BEFORE it waits
    // on `holdSubmit`; with no hold open and nothing scripted
    // (`failSubmitOnce` / `answerSubmitOnce`) the DS decides, and settles as
    // a bare `async` return does: `Won` from a `newWorld`'s private DS, the
    // first-submit-wins arbitration from a fleet's. A scripted answer is a
    // hostile DS's and is not in `ds.submits`.
    mlsSubmitCommit: record(
      "mlsSubmitCommit",
      async (
        groupId,
        commit,
      ): Promise<MlsHttpResult<ResponseSubmitMlsCommit>> => {
        if (world.submitGate) await world.submitGate;
        const failure = world.submitFailure;
        if (failure) {
          world.submitFailure = null;
          throw failure.error;
        }
        const answer = world.submitAnswer;
        if (answer) {
          world.submitAnswer = null;
          return answer;
        }
        return world.ds.submit(world, groupId, commit);
      },
    ),
    // `mls_call_commit_won`: merges the staged commit, or refuses. A group
    // wiped under its commit is `mls_group_not_found` (`load_group`); no
    // pending commit or a different epoch is an `mls` code. A merge deletes
    // the staged commit, and on GROUP moves `epoch` to the won epoch (one
    // past the epoch it was staged at) and seats `added` in `roster`;
    // keys-changed stays the spec's to fire, as for `commit()`. Of the group
    // replacements this world drives, only one whose leave-clean failed
    // (`failLeaveCleanupOnce`) leaves the replaced group's commit mergeable.
    //
    // Native checks `won_epoch` against `group.epoch + 1`, this against the
    // staged commit's own epoch. They agree while GROUP's `epoch` has not
    // moved since `callAdmit`; a spec that moves it in between (`commit()`,
    // `welcome()`) is past what this stub models.
    //
    // A fleet seat checks both, merges into its own row with the tree rules
    // (`applyToLeaves`), and fires keys-changed for the won epoch itself, as
    // native does.
    //
    // A scripted `failCommitWonOnce` rejects before any of it.
    callCommitWon: record(
      "callCommitWon",
      async (groupId, wonEpoch): Promise<MlsProcessOutcome> => {
        const failure = world.commitWonFailure;
        if (failure) {
          world.commitWonFailure = null;
          throw failure.error;
        }
        const staged = world.stagedCommits.get(groupId);
        if (staged === "left") throw groupNotFound(groupId);
        if (staged === undefined) throw mlsCode("no-pending-commit");
        if (staged.epoch !== wonEpoch) throw mlsCode("commit-epoch-mismatch");
        const local = world.fleet
          ? world.native.localGroups.get(groupId)
          : undefined;
        if (world.fleet && local?.epoch !== wonEpoch - 1) {
          throw local
            ? mlsCode("commit-epoch-mismatch")
            : groupNotFound(groupId);
        }
        world.stagedCommits.delete(groupId);
        if (local) {
          local.leaves = applyToLeaves(
            local.leaves,
            staged.removed ?? [],
            staged.added ?? [],
            world.ds.cast,
          );
          local.epoch = wonEpoch;
          keysChanged(world, page, groupId, wonEpoch);
        } else if (groupId === GROUP) {
          const ids = (list: MlsMemberDevice[] = []) => list.map(identityOf);
          const removed = ids(staged.removed);
          // An added member is seated as its cast constant when it has one,
          // so the reference-comparing drivers (`peerLeaves`) still find it.
          const added = (staged.added ?? []).map(
            (m) =>
              [SELF, PEER, THIRD].find(
                (c) => identityOf(c) === identityOf(m),
              ) ?? m,
          );
          world.epoch = wonEpoch;
          world.roster = [
            ...world.roster.filter((m) => !removed.includes(identityOf(m))),
            ...added,
          ];
        }
        return {
          group_id: groupId,
          kind: "commit_applied",
          epoch: wonEpoch,
          removed_self: false,
          removed: [],
        };
      },
    ),
    // `mls_call_commit_lost`: clears the pending commit. A wiped group is
    // `mls_group_not_found`, which the session swallows.
    callCommitLost: record("callCommitLost", async (groupId) => {
      world.commitLosts.push(groupId);
      if (world.stagedCommits.get(groupId) === "left") {
        throw groupNotFound(groupId);
      }
      world.stagedCommits.delete(groupId);
    }),
    // ---- The plaintext escape: the native BLOCKING confirm dialog ----
    //
    // `e2ee_call_confirm_downgrade`: resolves on Ok, rejects `declined` on
    // cancel, and rejects with anything else when the dialog could not be
    // shown at all. Recorded (with its arguments) BEFORE the scripted
    // outcome is taken, so a declined or failed dialog still counts as one
    // the session asked for. With nothing scripted it resolves: Ok, and
    // marks the native grant for the group's channel (`SeatNative`), as
    // `call_confirm_downgrade` does after the prompt. The group is loaded
    // before the dialog (the native non-enrolled roster), so a group the
    // store does not hold is `MlsGroupNotFound`, with no dialog outcome
    // taken and nothing marked.
    callConfirmDowngrade: record(
      "callConfirmDowngrade",
      async (groupId, sfuParticipants, displayNames) => {
        world.confirmDowngradeCalls.push({
          groupId,
          sfuParticipants: [...sfuParticipants],
          displayNames: { ...displayNames },
        });
        // The non-enrolled roster is VERIFIED (`mls_call_non_enrolled`), so
        // a leaf the pins refuse fails it before any dialog, as a missing
        // group does.
        const { channel_id } = verifiedCallState(world, groupId);
        const outcome = world.confirmDowngradeOutcome;
        if (outcome) {
          world.confirmDowngradeOutcome = null;
          throw outcome.kind === "declined" ? declined() : outcome.error;
        }
        world.native.markDowngradeConfirmed(channel_id);
      },
    ),
    // `e2ee_call_clear_downgrade`: the T6 re-upgrade after a confirmed
    // interlude clears the native grant, best-effort (the session swallows a
    // rejection). Recorded by group, then the grant for the group's channel
    // is removed; a group the store does not hold is `MlsGroupNotFound`
    // (`load_group`) and clears nothing.
    callClearDowngrade: record("callClearDowngrade", async (groupId) => {
      world.clearDowngradeCalls.push(groupId);
      const { channel_id } = localCallState(world, groupId);
      world.native.clearDowngradeConfirmed(channel_id);
    }),
    // ---- The §3.4 mode announce (ME-4 / ME-12), best-effort ----
    //
    // `e2ee_call_announce` builds the group-encrypted ctl payload natively and
    // `mlsSendCtl` relays it; `#announceDowngrade` calls them in that order
    // inside one try. Both resolve, so the announce completes without its
    // catch: an announce ATTEMPT is counted by the "callAnnounce" entry in
    // `bridgeCalls` (the escape suite's `watchAnnounces`), and a DELIVERED
    // one by `sentCtl` (`watchDeliveries`), not by the warn the
    // catch emitted while these were unstubbed — that warn was the Proxy's
    // "not stubbed" throw being swallowed, so it counted attempts that never
    // reached the wire. Stubbing one without the other leaves it firing from
    // the other. The ciphertext is opaque to the session (never parsed on
    // the send side), so any string is a well-formed payload.
    //
    // CONFIRM-GATED as `mls_call_announce` is (fold ME-12): a group the store
    // does not hold is `MlsGroupNotFound`, a channel without the native grant
    // is `MlsNotConfirmed`, and a poisoned row is `MlsPoisonedEpoch`, each
    // counted all the same (recorded first).
    callAnnounce: record(
      "callAnnounce",
      async (groupId, _userId): Promise<CtlPayload> => {
        const state = localCallState(world, groupId);
        if (!world.native.downgradeConfirmed(state.channel_id)) {
          throw notConfirmed(groupId);
        }
        if (state.state !== "active") {
          throw poisonedEpoch(groupId, state.epoch);
        }
        return {
          group_id: groupId,
          ciphertext: "b3BhcXVlLWN0bC1hbm5vdW5jZQ",
        };
      },
    ),
    // The DS relays it: kept in `sentCtl`, the delivery an announce witness
    // reads, where `bridgeCalls` also counts the refused attempts.
    mlsSendCtl: record(
      "mlsSendCtl",
      async (payload): Promise<MlsHttpResult<void>> => {
        world.sentCtl.push({ ...payload });
        return { kind: "ok", body: undefined };
      },
    ),
    // ---- The resume keep (plan R-W2-1): the REAL registry, per page ----
    //
    // Each is the bridge method's body over `mlsResumeKeep.ts`, with the
    // page's registry and the seat's `sessionStorage`. This bridge is never
    // disabled and never latched, so no keep is refused until
    // `discardKeptLocalGroups` (sticky for the page, as for the bridge).
    keepLocalGroup: record("keepLocalGroup", (groupId, channelId, ms) =>
      page.kept.keep(groupId, channelId, ms),
    ),
    claimKeptLocalGroup: record("claimKeptLocalGroup", (channelId) =>
      page.kept.claim(channelId),
    ),
    // The registry's answer: `false` while the group's cleanup is in flight
    // (W2-m2), and the entry is dropped either way.
    releaseKeptGroup: record("releaseKeptGroup", (groupId) =>
      page.kept.release(groupId),
    ),
    touchResumeRecord: record(
      "touchResumeRecord",
      (channelId, groupId, epoch) =>
        writeResumeRecord(world.sessionStorage, channelId, {
          groupId,
          epoch,
          at: Date.now(),
        }),
    ),
    clearResumeRecord: record("clearResumeRecord", (channelId) =>
      clearResumeRecord(world.sessionStorage, channelId),
    ),
    discardKeptLocalGroups: record("discardKeptLocalGroups", () => {
      page.kept.setKeepsRefused(true);
      return page.kept.discardAll();
    }),
    // W2-m1: the channel's kept groups (claimed or not) and its record's
    // group, deleted before a startup join. Keeps stay allowed.
    discardKeptForChannel: record("discardKeptForChannel", (channelId) =>
      page.kept.discardChannel(channelId),
    ),
    // `e2ee_call_pending_commit_epoch`: read-only, from the seat's store.
    callPendingCommitEpoch: record("callPendingCommitEpoch", async (groupId) =>
      pendingCommitEpoch(world, groupId),
    ),
    // The REAL `prefetchResume`, reading the seat's native store and the DS
    // directly (the bridge's reads are not bridge methods either): recorded
    // once, as the one call the host makes. Its open-group and commits
    // reads are the DS routes (`requestOpenGroup`, `requestFetchCommits`),
    // so `failOpenGroupOnce` / `holdOpenGroup` and `failFetchCommitsOnce` /
    // `holdFetchCommits` reach it, and a held one rejects on the prefetch's
    // own signal.
    prefetchResume: record("prefetchResume", (channelId, signal) =>
      prefetchResume(
        {
          kept: page.kept,
          storage: world.sessionStorage,
          now: () => Date.now(),
          self: { userId: world.me.user_id, deviceId: world.me.device_id },
          openGroup: (channel, s) => world.ds.requestOpenGroup(channel, s),
          callState: async (groupId) => verifiedCallState(world, groupId),
          pendingCommitEpoch: async (groupId) =>
            pendingCommitEpoch(world, groupId),
          fetchCommits: (groupId, fromEpoch, s) =>
            world.ds.requestFetchCommits(
              groupId,
              fromEpoch,
              world.me.user_id,
              s,
            ),
        },
        channelId,
        signal,
      ),
    ),
  };
  if (world.fleet) Object.assign(stubs, fleetStubs(world, record));
  return fakeBridge(stubs, page);
}

/**
 * `mls_call_leave_cleanup` on the seat's native store: the raw delete the
 * page's registry calls (`KeptGroupsDeps.deleteLocal`), for a bridge
 * `callLeaveCleanup` and for a keep that expired alike.
 *
 * The wipe takes the group's staged commit with it: a `callCommitWon` for
 * that group afterwards is refused, as native's `load_group` is. It waits on
 * `holdLeaveCleanup`. A scripted `failLeaveCleanupOnce` for this group
 * rejects past the hold, having wiped nothing (native's transaction rolled
 * back). In a fleet it also deletes the row and its join intent, as the one
 * transaction does.
 *
 * After the wipe the channel's downgrade grant goes too, iff no row of that
 * channel is left (W2-M3): a successor created before this cleanup keeps it,
 * a plain call end clears it. A one-seat world models GROUP as its channel's
 * only row, so GROUP's leave-clean clears it and no other group's touches it.
 */
async function nativeLeaveCleanup(
  world: World,
  groupId: string,
): Promise<void> {
  if (world.leaveCleanupGate) await world.leaveCleanupGate;
  const failure = world.leaveCleanupFailure;
  if (failure && failure.groupId === groupId) {
    world.leaveCleanupFailure = null;
    world.failedLeaveCleanups.push(groupId);
    throw failure.error;
  }
  // Resolved BEFORE the row goes, as native reads it.
  const leavingChannel = world.fleet
    ? (world.native.localGroups.get(groupId)?.channelId ?? null)
    : groupId === GROUP
      ? world.channelId
      : null;
  world.evicted.delete(groupId);
  world.leaveCleanups.push(groupId);
  if (world.stagedCommits.has(groupId)) {
    world.stagedCommits.set(groupId, "left");
  }
  if (world.fleet) {
    world.native.localGroups.delete(groupId);
    world.native.intents.delete(groupId);
    if (world.native.current === groupId) world.native.current = null;
  }
  if (
    leavingChannel !== null &&
    ![...world.native.localGroups.values()].some(
      (group) => group.channelId === leavingChannel,
    )
  ) {
    world.native.clearDowngradeConfirmed(leavingChannel);
  }
}

/**
 * `mls_call_state` for `groupId`, read without a bridge call: a fleet seat's
 * row (`MlsGroupNotFound` without one); a one-seat world's GROUP view, the
 * only group it models.
 */
function localCallState(world: World, groupId: string): MlsCallState {
  if (!world.fleet) {
    if (groupId !== GROUP) throw groupNotFound(groupId);
    return world.callState();
  }
  const group = world.native.localGroups.get(groupId);
  if (!group) throw groupNotFound(groupId);
  return {
    group_id: groupId,
    channel_id: group.channelId,
    epoch: group.epoch,
    state: group.state,
    members: membersOf(group.leaves).map((m) => ({
      ...m,
      user_verified: true,
    })),
  };
}

/**
 * `mls_call_state` as the bridge answers it: `localCallState`, then the
 * whole-roster verify (`verify_roster`), which throws the FIRST leaf in
 * leaf order whose pin this seat refuses. Native reads the row's state
 * after the verify, so a poisoned row with a refused leaf throws the leaf.
 */
function verifiedCallState(world: World, groupId: string): MlsCallState {
  const state = localCallState(world, groupId);
  const rejected = rosterRejection(world, state.members);
  if (rejected) throw rejected;
  return state;
}

/**
 * Native's pin lookup for one leaf or intent (`verify_leaf_credential` /
 * `verify_join_intent`): the refusal for a device this seat holds revoked
 * or unpinned, or `null`. This seat's own device is never refused here
 * (native checks its own leaf against its own identity, never a pin).
 */
function pinRejection(
  world: World,
  device: MlsMemberDevice,
): LeafRejected | null {
  if (sameDevice(device, world.me)) return null;
  const state = world.native.pins.get(identityOf(device));
  return state === undefined ? null : leafRejected(device, state);
}

/**
 * `verify_roster`: every leaf of `members` (leaf order) checked, stopping
 * at the first refused one. `null` at once with no pin set, so a seat no
 * spec touched verifies exactly as before.
 */
function rosterRejection(
  world: World,
  members: readonly MlsMemberDevice[],
): LeafRejected | null {
  if (world.native.pins.size === 0) return null;
  for (const member of members) {
    const rejected = pinRejection(world, member);
    if (rejected) return rejected;
  }
  return null;
}

/**
 * `mls_call_admit`'s refusals before `add_members`, in its order: the
 * requester's intent against its pin, then the whole roster. On a POISONED
 * fleet row native refuses `MlsPoisonedEpoch` before either, so a refusal
 * there is reported as that. `null` when the pins refuse nothing; the
 * admit then runs exactly as before (a group the fleet seat does not hold
 * is left to its own `mls_group_not_found`).
 */
function admitRejection(world: World, request: MlsJoinRequest): unknown {
  if (world.native.pins.size === 0) return null;
  const local = world.fleet
    ? world.native.localGroups.get(request.group_id)
    : undefined;
  if (world.fleet && !local) return null;
  const rejected =
    pinRejection(world, request) ??
    rosterRejection(world, local ? membersOf(local.leaves) : world.roster);
  if (rejected && local && local.state !== "active") {
    return poisonedEpoch(request.group_id, local.epoch);
  }
  return rejected;
}

/**
 * `pin_call_identities` for each listing the reconcile fetched: a device
 * this seat holds UNPINNED and the entry asks for is pinned Active. A
 * revoked pin is left revoked (insert-if-absent), and this seat's own user
 * is never pinned from a listing.
 */
function pinFromListing(
  world: World,
  roster: readonly { userId: string; deviceIds: readonly string[] }[],
): void {
  for (const { userId, deviceIds } of roster) {
    if (userId === world.me.user_id) continue;
    for (const deviceId of deviceIds) {
      const key = `${userId}:${deviceId}`;
      if (world.native.pins.get(key) === "unpinned") {
        world.native.pins.delete(key);
      }
    }
  }
}

/**
 * `mls_call_pending_commit_epoch`: `load_group` first (a group the store
 * does not hold is `MlsGroupNotFound`), then the epoch the staged own commit
 * would establish — the group's epoch + 1 — or `null` with none staged.
 */
function pendingCommitEpoch(world: World, groupId: string): number | null {
  const staged = world.stagedCommits.get(groupId);
  if (!world.fleet) {
    if (groupId !== GROUP || staged === "left") throw groupNotFound(groupId);
    return staged === undefined ? null : world.epoch + 1;
  }
  const group = world.native.localGroups.get(groupId);
  if (!group) throw groupNotFound(groupId);
  return staged === undefined || staged === "left" ? null : group.epoch + 1;
}

/**
 * The routes a fleet seat answers from its own native store and the shared
 * DS instead of from the one-seat script: creation, the sink, and every
 * read of a group's state.
 */
function fleetStubs(world: World, record: Recorder): BridgeStubs {
  const native = world.native;
  const row = (groupId: string): NativeGroup => {
    const group = native.localGroups.get(groupId);
    if (!group) throw groupNotFound(groupId);
    return group;
  };
  return {
    // The bridge's pre-sink buffer drains into the new sink synchronously,
    // in order, before registration returns. As the bridge's flush, one
    // envelope the session throws on does not cost it the rest.
    registerMlsSink: record("registerMlsSink", (sink) => {
      world.sink = sink;
      for (const event of world.takePreSink()) {
        try {
          sink(event);
        } catch (error) {
          console.error("[mls] held envelope flush failed", error);
        }
      }
      return () => {
        if (world.sink === sink) world.sink = null;
      };
    }),
    // Native mints a local epoch-0 group with this device as its only leaf.
    // Its keys-changed(0) is not fired: the create path installs epoch 0
    // explicitly, and a join path's orphan is leave-cleaned.
    callCreate: record(
      "callCreate",
      async (channelId, _userId, supersedes): Promise<MlsCallCreated> => {
        const group_id = world.nextGroup ?? world.ds.mint(world.me);
        native.localGroups.set(group_id, {
          channelId,
          epoch: 0,
          leaves: [world.me],
          state: "active",
        });
        native.current = group_id;
        return {
          group_id,
          payload: {
            group_id,
            channel_id: channelId,
            device_id: world.me.device_id,
            ...(supersedes ? { supersedes } : {}),
          },
        };
      },
    ),
    // `createNextGroupOnce` only names the group minted; the DS decides.
    mlsCreateGroup: record(
      "mlsCreateGroup",
      async (payload): Promise<CreateGroupResult> => {
        if (payload.group_id === world.nextGroup) world.nextGroup = null;
        return world.ds.create(world, payload);
      },
    ),
    callLocalGroups: record("callLocalGroups", async (channelId) =>
      [...native.localGroups]
        .filter(([, group]) => group.channelId === channelId)
        .map(([groupId]) => groupId),
    ),
    callState: record(
      "callState",
      async (groupId): Promise<MlsCallState> =>
        verifiedCallState(world, groupId),
    ),
    // `mls_call_frame_keys` refuses a poisoned row before it verifies, so a
    // refused leaf on a poisoned row reads as the poison.
    callFrameKeys: record(
      "callFrameKeys",
      async (groupId): Promise<MlsFrameKeys> => {
        const group = row(groupId);
        const rejected = rosterRejection(world, membersOf(group.leaves));
        if (rejected) {
          if (group.state !== "active") {
            throw poisonedEpoch(groupId, group.epoch);
          }
          throw rejected;
        }
        const keys = membersOf(group.leaves).map((m) => ({
          livekit_identity: identityOf(m),
          user_id: m.user_id,
          device_id: m.device_id,
          key_index: group.epoch % 16,
          epoch: group.epoch,
          frame_key_b64: `key-${groupId}-${group.epoch}`,
        }));
        const previous = native.lastKeys ?? [];
        native.lastKeys = keys;
        return { group_id: groupId, epoch: group.epoch, keys, previous };
      },
    ),
    // UNVERIFIED (`mls_call_roster_identities`): it never reads the pins,
    // so it still names a leaf every verified read refuses.
    callRosterIdentities: record("callRosterIdentities", async (groupId) =>
      membersOf(row(groupId).leaves).map(identityOf),
    ),
  };
}

/**
 * Native's keys-changed event for `epoch`, as `state.tsx` routes it: to the
 * session's rotation seam, AFTER the call that caused it has returned (the
 * event crosses IPC on its own), so the session has recorded the outcome
 * first. A dead page receives none.
 */
function keysChanged(
  world: World,
  page: Page,
  groupId: string,
  epoch: number,
): void {
  setImmediate(() => {
    if (!page.dead) void world.session.onLocalKeysChanged(groupId, epoch);
  });
}

/**
 * `mls_call_process` on a fleet seat's native store, answered as the
 * bridge's `processEnvelope` answers it (a rejection classified by the real
 * `classifyEnvelopeError`). The ciphertext is opaque here, so what a commit
 * or Welcome CONTAINS is read from the DS's log for its group and epoch:
 *   - a Welcome needs an own join intent for its group (else
 *     `MlsUnsolicitedWelcome`) and a group the store does NOT hold: over a
 *     held row OpenMLS's `into_group` fails `GroupAlreadyExists`, which
 *     native reports as `mls_err("welcome-join")` with its transaction
 *     rolled back (row and intent kept). Accepted, it seats the roster the
 *     DS held at its epoch;
 *   - a commit needs the row (else `MlsGroupNotFound`); a past epoch is a
 *     `duplicate`; a gap is `MlsEpochGap`, applying nothing; a commit that
 *     is not the DS's winner at its epoch, or one landing on the epoch this
 *     device still holds a staged commit for, POISONS the row — the H1
 *     clear is the session's job, and this is what skipping it costs. So
 *     does one whose resulting roster holds a leaf this seat's pins refuse
 *     (`World.revokePin` / `World.unpinPeer`); a Welcome seating such a
 *     leaf is refused with the `mls_leaf_rejected` itself.
 * Envelope-id replay dedup (`processed_envelopes`) answers `duplicate`.
 */
function processNatively(
  world: World,
  page: Page,
  envelope: MlsEnvelope,
): EnvelopeDisposition {
  const native = world.native;
  const groupId = envelope.group_id;
  const processed = (
    kind: MlsProcessOutcome["kind"],
    epoch: number,
    removed: MlsMemberDevice[] = [],
    removedSelf = false,
  ): EnvelopeDisposition => ({
    kind: "processed",
    outcome: {
      group_id: groupId,
      kind,
      epoch,
      removed_self: removedSelf,
      removed,
    },
    ack: true,
  });
  try {
    if (native.processed.has(envelope.id)) {
      return processed(
        "duplicate",
        native.localGroups.get(groupId)?.epoch ?? 0,
      );
    }
    if (envelope.content_type === "mls_welcome") {
      if (!native.intents.has(groupId)) throw unsolicitedWelcome(groupId);
      const welcome = world.ds.welcomeAt(groupId, envelope.epoch);
      if (!welcome) throw mlsCode("welcome");
      if (native.localGroups.has(groupId)) throw mlsCode("welcome-join");
      // Every leaf verified before the group counts as joined; a refusal
      // rolls the join back (no row, the intent kept).
      const refused = rosterRejection(world, membersOf(welcome.leaves));
      if (refused) throw refused;
      native.localGroups.set(groupId, {
        channelId: welcome.channelId,
        epoch: envelope.epoch,
        leaves: welcome.leaves,
        state: "active",
      });
      native.current = groupId;
      native.intents.delete(groupId);
      native.stagedCommits.delete(groupId);
      native.evicted.delete(groupId);
      native.processed.add(envelope.id);
      keysChanged(world, page, groupId, envelope.epoch);
      return processed("welcome_joined", envelope.epoch);
    }
    if (envelope.content_type !== "mls_commit") {
      throw mlsCode(`unmodelled-${envelope.content_type}`);
    }
    const group = native.localGroups.get(groupId);
    if (!group) throw groupNotFound(groupId);
    if (group.state !== "active") throw poisonedEpoch(groupId, group.epoch);
    if (envelope.epoch <= group.epoch) {
      return processed("duplicate", group.epoch);
    }
    if (envelope.epoch !== group.epoch + 1) {
      throw epochGap(groupId, group.epoch + 1, envelope.epoch);
    }
    const info = world.ds.commitAt(groupId, envelope.epoch);
    const staged = native.stagedCommits.get(groupId);
    if (
      !info ||
      info.commit !== envelope.ciphertext ||
      (staged !== undefined &&
        staged !== "left" &&
        staged.epoch === envelope.epoch)
    ) {
      group.state = "poisoned";
      throw poisonedEpoch(groupId, envelope.epoch);
    }
    const leaves = applyToLeaves(
      group.leaves,
      info.removed,
      info.added,
      world.ds.cast,
    );
    // The post-merge roster is verified whole: a leaf the pins refuse that
    // this commit did not remove (or one it added) fails the WINNING
    // commit, which poisons the row at this epoch and applies nothing.
    if (rosterRejection(world, membersOf(leaves))) {
      group.state = "poisoned";
      throw poisonedEpoch(groupId, envelope.epoch);
    }
    const removedSelf = info.removed.some((m) => sameDevice(m, world.me));
    group.leaves = leaves;
    group.epoch = envelope.epoch;
    native.processed.add(envelope.id);
    if (removedSelf) native.evicted.add(groupId);
    keysChanged(world, page, groupId, envelope.epoch);
    return processed(
      "commit_applied",
      envelope.epoch,
      [...info.removed],
      removedSelf,
    );
  } catch (error) {
    return classifyEnvelopeError(error);
  }
}

// ---- Clock + scheduling helpers ---------------------------------------------

/** Drain every settled promise chain (setImmediate is left real). */
export async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Advance the fake clock in small steps, draining continuations between. */
export async function advance(t: TestContext, ms: number): Promise<void> {
  const step = 250;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    t.mock.timers.tick(Math.min(step, ms - elapsed));
    await flush();
  }
}

/**
 * Fake timers do not move `performance.now()`, which stamps both the heal
 * probe's install reference and the error ledger. A counter that advances on
 * every read gives the two a strict order without depending on the real
 * clock's resolution.
 */
function fakePerformanceNow(t: TestContext): void {
  const original = performance.now;
  // Tracks the FAKE timer clock (which mocks `Date`), plus a strictly
  // increasing sub-millisecond tiebreaker so two reads in one tick still
  // order — the ledger's install reference depends on that. Returning a bare
  // counter instead would make every elapsed-time measurement read as zero,
  // and the hold's banked budget is one.
  const base = Date.now();
  let tick = 0;
  Object.defineProperty(performance, "now", {
    value: () => Date.now() - base + ++tick * 1e-6,
    configurable: true,
    writable: true,
  });
  t.after(() => {
    Object.defineProperty(performance, "now", {
      value: original,
      configurable: true,
      writable: true,
    });
  });
}

const clocked = new WeakSet<TestContext>();

/**
 * The fake clock for one test: mock timers (with `Date`) and the
 * `performance.now()` that tracks them. Idempotent — a second call in the
 * same test is a no-op — so every seat of a fleet runs on the ONE clock
 * `advance` ticks.
 */
export function installClock(t: TestContext): void {
  if (clocked.has(t)) return;
  clocked.add(t);
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 1_000_000,
  });
  fakePerformanceNow(t);
}

// ---- Scenario drivers --------------------------------------------------------

/**
 * A one-seat world for `SELF`, on a private DS that answers every submit
 * `Won`. `opts.resumePrefetch` and `opts.abortResumePrefetch` are handed to
 * the session as its deps, each only when given; absent, the session gets
 * none, as before resume existed.
 */
export function newWorld(
  t: TestContext,
  role: "creator" | "joiner",
  channelId: string,
  seat?: (world: World) => void,
  opts: {
    resumePrefetch?: ResumePrefetchDep;
    abortResumePrefetch?: AbortResumePrefetchDep;
    /** Sets `World.confirmFallbackAllowed` for every connect of this seat. */
    confirmFallbackAllowed?: boolean;
    /** Sets `World.plaintextForbidden` for every connect of this seat. */
    plaintextForbidden?: boolean;
  } = {},
): World {
  installClock(t);
  const world = new World(role, channelId);
  if (opts.confirmFallbackAllowed !== undefined) {
    world.confirmFallbackAllowed = opts.confirmFallbackAllowed;
  }
  if (opts.plaintextForbidden !== undefined) {
    world.plaintextForbidden = opts.plaintextForbidden;
  }
  seat?.(world); // seat extra members BEFORE the ladder reads the roster
  world.boot({
    resumePrefetch: opts.resumePrefetch,
    abortResumePrefetch: opts.abortResumePrefetch,
  });
  t.after(() => world.session.dispose());
  return world;
}

/** How long `bringUp` waits for one seat to go active before failing. */
const BRING_UP_BOUND_MS = 10_000;

/** Several devices in one call, on one DS, one SFU room and one clock. */
export interface Fleet {
  readonly ds: Ds;
  /** Every seat, in the order `newFleet` was given them. */
  readonly seats: readonly World[];
  /** The seat for an identity (or its `user:device` string). */
  seat(id: Identity | string): World;
  /**
   * Bring the call up through the REAL ladders: the first seat creates the
   * group (leaf 0), then each other seat, in order, connects to the SFU
   * (every seat already in the call sees `onParticipantJoined`), starts,
   * and joins through the intent → admit → Welcome path the DS fans out.
   * Fails unless every seat goes `active` and every seat's native epoch and
   * roster equal the DS's.
   */
  bringUp(): Promise<void>;
  /**
   * PAGE DEATH and a new page on the SAME device (`World.pageDeath`, then
   * `World.boot`), started: native rows, pending commits, the tab's
   * `sessionStorage` and the DS mailbox kept; bridge state, sink, pre-sink
   * buffer and kept-group registry (with its timers) lost; a fresh
   * `startupWipeTokens` Set. The new page's WS connect clears its hold and
   * re-delivers every unacked envelope in order into it, flushed when the
   * session registers its sink. The host then starts a resume prefetch on
   * the new page's bridge (`prefetchResume(channelId, signal)`, under a
   * controller made for this reload) and hands it to the session as its
   * `resumePrefetch` dep, with `abortResumePrefetch` aborting that
   * controller and no other (W2R-M1).
   * The SFU room is left as it is: a spec modelling the Room's disconnect
   * and reconnect drives `onParticipantLeft` / `onParticipantJoined` itself.
   * Resolves once the new session's `start()` has run to its first await;
   * its establish runs on the next `advance`. With a held group on disk and
   * a DS that confirms it, that establish RESUMES it (no wipe of it, no
   * intent); a spec about today's wipe-and-rejoin uses `wipeRejoin`.
   */
  reload(id: Identity | string): Promise<World>;
  /**
   * Today's path for a device whose page restarts: the same page death,
   * mailbox re-delivery and new page as `reload`, whose startup wipe (a
   * fresh token) leave-cleans the surviving rows and whose ladder
   * re-intents, flagged `rejoin` by the DS while the device's stale leaf is
   * still in the roster. It hands the session NO `resumePrefetch` (and so no
   * `abortResumePrefetch`), so it can never resume: the stagger proofs built
   * on it keep their meaning whatever `reload` learns (W1-n4).
   */
  wipeRejoin(id: Identity | string): Promise<World>;
  /**
   * A WS reconnect WITHOUT a page death: the same page, session and sink.
   * The accepted claim clears the pre-sink hold, and the mailbox drain
   * re-delivers every unacked envelope in order — into the LIVE sink, which
   * has seen some of them already. Resolves after a `flush`.
   */
  reconnect(id: Identity | string): Promise<World>;
  /**
   * A hang-up and a rejoin on the SAME page (`World.hangUp`, then
   * `World.connect` with a prefetch on the page's bridge), started: the
   * disposed session keeps its group in the page's registry (resume plan
   * "Dispose / keep"), and the new one's prefetch can claim it. No page
   * death, no WS reconnect, no mailbox drain. The SFU room is left as it
   * is, as for `reload`. Resolves once the new session's `start()` has run
   * to its first await.
   */
  rejoin(id: Identity | string): Promise<World>;
}

/**
 * A fleet of `seats` (at least one, distinct devices) in `channelId`, not
 * yet started: `bringUp` starts them. Each seat is a `World` with its own
 * identity, native store, page and logs; they share the DS, the SFU room
 * and the clock.
 */
export function newFleet(
  t: TestContext,
  seats: readonly Identity[],
  channelId: string,
): Fleet {
  assert.ok(seats.length > 0, "a fleet needs at least one seat");
  assert.equal(
    new Set(seats.map(identityOf)).size,
    seats.length,
    "every seat must be a distinct device",
  );
  installClock(t);
  const ds = new Ds(channelId, { arbitrates: true });
  const room: SfuRoom = { participants: [], sids: new Map() };
  const worlds = seats.map((me, index) => {
    const world = new World(index === 0 ? "creator" : "joiner", channelId, {
      me,
      ds,
      room,
    });
    ds.attach(world);
    world.boot();
    return world;
  });
  t.after(() => {
    for (const world of worlds) world.session.dispose();
  });
  const seat = (id: Identity | string): World => {
    const key = typeof id === "string" ? id : identityOf(id);
    const world = worlds.find((w) => identityOf(w.me) === key);
    assert.ok(world, `no seat ${key} in this fleet`);
    return world;
  };
  const newPage = async (
    id: Identity | string,
    prefetchFromBridge: boolean,
  ): Promise<World> => {
    const world = seat(id);
    world.pageDeath();
    world.boot({ prefetchFromBridge });
    void world.session.start();
    await flush();
    return world;
  };
  return {
    ds,
    seats: worlds,
    seat,
    async bringUp() {
      for (const [index, world] of worlds.entries()) {
        const id = identityOf(world.me);
        if (!room.participants.includes(id)) {
          room.participants = [...room.participants, id];
        }
        room.sids.set(id, [`TR_${world.me.device_id}`]);
        for (const earlier of worlds.slice(0, index)) {
          earlier.session.onParticipantJoined(id);
        }
        void world.session.start();
        await flush();
        await advance(t, 1); // the detached establish (group action) runs
        for (
          let waited = 0;
          world.session.state() !== "active" && waited < BRING_UP_BOUND_MS;
          waited += 250
        ) {
          await advance(t, 250);
        }
        assert.equal(
          world.session.state(),
          "active",
          `${id} never went active (${index === 0 ? "create" : "join"})`,
        );
      }
      await flush();
      const members = ds.members.map(identityOf);
      for (const world of worlds) {
        const id = identityOf(world.me);
        assert.equal(world.epoch, ds.epoch, `${id}'s native epoch`);
        assert.deepEqual(
          world.roster.map(identityOf),
          members,
          `${id}'s native roster`,
        );
      }
    },
    reload: (id) => newPage(id, true),
    // NO `resumePrefetch`, deliberately (W1-n4): this is the wipe-and-rejoin
    // path the stagger proofs are written against, and a resume would change
    // what they prove without failing any of them.
    wipeRejoin: (id) => newPage(id, false),
    async reconnect(id) {
      const world = seat(id);
      world.drainMailbox();
      await flush();
      return world;
    },
    async rejoin(id) {
      const world = seat(id);
      world.hangUp();
      world.connect({ prefetchFromBridge: true });
      void world.session.start();
      await flush();
      return world;
    },
  };
}

/** Creator: create → active → epoch 0 installed → enabled → `e2ee`. */
export async function bringUpCreator(
  t: TestContext,
  world: World,
): Promise<void> {
  void world.session.start();
  await flush();
  await advance(t, 1); // the detached establish (group action) runs
  assert.equal(world.session.state(), "active");
  assert.equal(world.session.callMode().kind, "e2ee");
}

/**
 * Joiner: create-race 409 → join intent → (optionally a pre-Welcome error)
 * → Welcome at `epoch` → first install at `epoch` with `previous: []` →
 * enabled → `e2ee`.
 */
export async function bringUpJoiner(
  t: TestContext,
  world: World,
  epoch: number,
  beforeWelcome?: () => void,
): Promise<void> {
  void world.session.start();
  await flush();
  await advance(t, 1); // the establish runs up to the Welcome wait
  assert.equal(world.session.state(), "starting");
  assert.ok(world.bridgeCalls.includes("mlsJoinIntent"), "no intent broadcast");
  beforeWelcome?.();
  await world.welcome(epoch);
  assert.equal(world.session.state(), "active");
  await world.session.onLocalKeysChanged(GROUP, epoch);
  await flush();
  assert.equal(world.session.callMode().kind, "e2ee");
}

/**
 * An InvalidKey outside every rotation window: the media latch goes loud.
 *
 * The emission's meta is pinned exactly. `origin: "media"` — the path is
 * `noteEncryptionError` → `#latchLoud(error, "media")`, never the control
 * default. `mediaKeyed: true` — the snapshot `#latchLoud` takes BEFORE
 * `loudModeFallback` reads `#e2eeEnabled && #hasLocalKey &&
 * !#localDeclarationPlain && !(error instanceof MissingLocalFrameKeyError)`,
 * and on this path every conjunct holds: the bring-up enabled E2EE and
 * installed a local key, nothing declared plaintext, and the error is a
 * bare `Error`. A media latch says the RECEIVE side failed; the send-side
 * witness is a separate fact, and the chip's media arm ignores it either
 * way (`origin === "media"` reads `not_encrypted` regardless).
 */
export async function latchLoud(t: TestContext, world: World): Promise<Error> {
  await advance(t, 3_000); // past the immediate-install rotation settle (2 s)
  const before = world.states.length;
  const error = new Error("InvalidKey: Decryption failed: x");
  world.session.noteEncryptionError(error);
  await flush();
  assert.deepEqual(world.states.slice(before), [
    { state: "loud", error, meta: { origin: "media", mediaKeyed: true } },
  ]);
  assert.equal(world.session.callMode().kind, "negotiating");
  return error;
}

/** The peer leaves the SFU and the group: a Remove epoch installs. */
export async function peerLeaves(world: World, epoch: number): Promise<void> {
  world.sfu = world.sfu.filter((id) => id !== PEER_ID);
  world.roster = world.roster.filter((m) => m !== PEER);
  world.sids.delete(PEER_ID);
  await world.commit(epoch, [PEER]);
  await world.session.reconcileNow(); // the roster diff observes the removal
  await flush();
}

/** The peer re-adds with all-new tracks: an Add epoch installs. */
export async function peerRejoins(
  world: World,
  epoch: number,
  sids: string[],
): Promise<void> {
  if (!world.sfu.includes(PEER_ID)) world.sfu = [...world.sfu, PEER_ID];
  if (!world.roster.includes(PEER)) world.roster = [...world.roster, PEER];
  world.sids.set(PEER_ID, sids);
  await world.commit(epoch);
  await world.session.reconcileNow(); // the roster diff observes the re-Add
  await flush();
}
