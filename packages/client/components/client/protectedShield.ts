/**
 * Protected channel shield, notices and hidden actions (W4 lane A2).
 *
 * Pure (no Solid, livekit or lingui) so `node --test` can load it. Copy is
 * not here: this module returns kinds and ids, and `protectedCopy.ts` (C0)
 * maps each kind to a lingui string.
 *
 * - `computeShieldState` / `explainShield`: design 9.1, first match wins,
 *   steps 1-9 including 6c, 6d and 6e, plus S2's 3c (client outdated) and
 *   5b (`capacity`). GREEN (`protected`) comes only from
 *   step 8, which needs the native verdict `ok`; it is never derived from a
 *   server field, and never shown while any leaf is off the signed list or
 *   locally removed. A step 3 owner change also says whether Review is
 *   offered (`reviewOffered`, S2 OR-10); that never changes the state.
 * - `shieldPresentation`: plan D14 glyph, hue variable, name tint, composer
 *   mode and default notice per state.
 * - `protectedNoticeForError`: plan D17, total over every text-plane native
 *   tag (a `Record` keyed by `TextNativeErrorTag`, so a new tag fails tsc),
 *   every design 7.6 server type and the D17 extras; anything else fails
 *   closed (red marker for a message, `unverified` otherwise).
 * - `protectedActionsBlocked`: plan D11.
 * - S4: an `unknown_epoch` row answers `removed_self` or asks for the history
 *   walk (`walk: true`); `historyFloorNotice`, `historyOwnerNotice` and
 *   `rowNotes` route the walk's stop, the owner's history failures and the
 *   per-row notes (design 9.2 / 9.3 "S4").
 * - S3 (channel files): the `upload` and `download` ops and a send with
 *   `files: true` read the file rules first (`fileRule`); the `attachments`
 *   action is hidden unless the caller's `canAttach` said yes.
 * - S5b (Prot tanks): `tankStage` drives step 3d (`frozen`) and the step 8
 *   `grace` split; `effectiveTankStage` adds the `ProtTankFrozen` refusal
 *   latch (contracts 22.1 item 3).
 *
 * - Protected servers: `ShieldInputs.server` is given only for a channel of a
 *   server this device holds as Protected. It can take green (or grace) away
 *   and says why (`cause`); without it nothing here changes, but for a
 *   channel that native ties to such a server (`server_bound`).
 *
 * Nothing here holds key material or message text.
 */
import type { ProtTankStage } from "stoat.js";

import type {
  ProtectedAttachmentFailureCode,
  ProtectedAttachmentRefusedReason,
} from "./protectedAttachmentBridge";
import { isProtectedSendError } from "./protectedSendError.ts";
import type {
  ProtectedServerGrantState,
  ServerSnapshot,
} from "./protectedServerTypes.ts";
import { snapshotFresh } from "./protectedServerTypes.ts";
import { holdsCurrentGroup } from "./protectedTextPolicy.ts";
import type {
  HistoryStop,
  NativeErrorTag,
  ProtectedChannelView,
  ProtectedMarkerKind,
  ProtectedTextGroupResponse,
  ProtectedToastKind,
  TextChannelState,
  TextNativeErrorTag,
  ViewErrorTag,
} from "./protectedTextTypes";
import { NATIVE_ERROR_TAGS } from "./protectedTextTypes.ts";

/** Defined by lane A1; re-exported, never redefined (W4a-1 ruling 3). */
export type { ProtectedMarkerKind } from "./protectedTextTypes";

// ---------------------------------------------------------------------------
// Shield state (design 9.1)
// ---------------------------------------------------------------------------

export const PROTECTED_SHIELD_STATES = [
  "protected",
  "resecuring",
  "not_seated",
  "capacity",
  "not_available",
  "unverified",
  "grace",
  "frozen",
] as const;

/**
 * `grace` and `frozen` come only from the S5b tank stage (`tankStage`):
 * `frozen` from step 3d, `grace` from step 8 (green prerequisites). Without
 * a tank stage they are never produced (S1 behaviour). `capacity` (S2 D35)
 * is read-only and not alarming.
 */
export type ProtectedShieldState = (typeof PROTECTED_SHIELD_STATES)[number];

/** Grace window for `native.verdict == "roster_mismatch"` (9.1 step 6). */
export const ROSTER_MISMATCH_UNVERIFIED_MS = 60_000;

/** The join-retry budget for `SignerLeafMissing` (9.1 step 6c). */
export const SIGNER_LEAF_MISSING_UNVERIFIED_RETRIES = 3;

/** Step 3: a `seatListError` in this set is `unverified`. */
export const SHIELD_LOUD_SEAT_LIST_ERRORS = [
  "bad_sig",
  "signer_gone",
  "owner_changed",
  "seat_list_rollback",
  "seat_list_equivocation",
  "seat_list_invalid",
] as const satisfies readonly NativeErrorTag[];

/**
 * Step 3: a `groupError` in this set is `unverified`. The design 9.1 list
 * plus S2's `seat_list_rollback` (the commit-AD pre-check, 3.12.3 "S2").
 */
export const SHIELD_LOUD_GROUP_ERRORS = [
  "channel_mismatch",
  "roster_mismatch",
  "mls_leaf_rejected",
  "owner_changed",
  "seat_list_equivocation",
  "wrong_group_kind",
  "bad_sig",
  "signer_gone",
  "seat_list_invalid",
  "text_group_full",
  "not_owner",
  "commit_declaration_mismatch",
  "duplicate_leaf",
  "replayed_rejoin_intent",
  "seat_list_rollback",
] as const satisfies readonly NativeErrorTag[];

/** Step 6e: never `unverified` by themselves; they fall through. */
export const SHIELD_FALL_THROUGH_GROUP_ERRORS = [
  "own_commit_mismatch",
  "already_member",
  "unexpected_mls_content",
] as const satisfies readonly NativeErrorTag[];

/**
 * Step 3b (fail closed, design 9.2 catch-all and plan D17): a `groupError`
 * outside step 3, step 6e and this set is `unverified`. These are the tags
 * design 9.2 / plan D24 map to `resecuring` or "unchanged" for a
 * channel-level call; the later steps decide from the native verdict.
 */
export const SHIELD_BENIGN_GROUP_ERRORS = [
  ...SHIELD_FALL_THROUGH_GROUP_ERRORS,
  "unknown_epoch",
  "not_seated",
  "signer_leaf_missing",
  "update_required",
  "mls_group_not_found",
  "mls_epoch_gap",
  "mls_poisoned_epoch",
  "mls_unsolicited_welcome",
  "seat_list_behind",
  "declined",
  // S2: the bridge marks the group left and rejoins (design 9.2).
  "catch_up_leaf_unresolvable",
] as const satisfies readonly NativeErrorTag[];

/**
 * Step 3b for `seatListError` (D24: gap refetch, join path, behind).
 * `seat_list_behind` is not loud, but step 7 holds it at `resecuring`.
 */
export const SHIELD_BENIGN_SEAT_LIST_ERRORS = [
  "not_seated",
  "mls_epoch_gap",
  "mls_group_not_found",
  "seat_list_behind",
  "declined",
] as const satisfies readonly NativeErrorTag[];

/**
 * S5b step 3d: tank stages that stop text traffic (the server refuses
 * sends with `ProtTankFrozen`). `Launching`, `Active` and `Grace` send.
 */
export const PROT_TANK_STOPPED_STAGES = [
  "Frozen",
  "Settling",
  "Deleted",
  "Terminated",
] as const satisfies readonly ProtTankStage[];

/** S5b: the tank stages that keep text traffic (D14 for `Grace`). */
export const PROT_TANK_SENDING_STAGES = [
  "Launching",
  "Active",
  "Grace",
] as const satisfies readonly ProtTankStage[];

/**
 * Step 3d's test. A stage outside `PROT_TANK_SENDING_STAGES` stops the
 * channel: the stopped stages, and (fail closed) any value this client
 * does not recognise, e.g. a stage a newer server added. Null, undefined
 * and the empty string are "no tank".
 */
function tankStopsText(stage: unknown): boolean {
  if (stage === null || stage === undefined || stage === "") return false;
  return !(
    typeof stage === "string" &&
    (PROT_TANK_SENDING_STAGES as readonly string[]).includes(stage)
  );
}

/**
 * Why a channel of a Protected server is not shown as checked. Keys for the
 * screens' words; the state itself is `resecuring`, `unverified` for
 * `conflict`, and `frozen` or `grace` for the ones of the whole server.
 */
export const SHIELD_SERVER_CAUSES = [
  // The whole server's state. No message is taken in the first four
  "server_terminated",
  "server_expired",
  "server_frozen",
  /** A state this app does not know: nothing may be read as fine. */
  "server_unknown",
  /** Messages were refused, and the server has not said why yet. */
  "server_stopped",
  /**
   * Being deleted. Its channels stay as they were, so whether messages are
   * taken shows only when one is refused.
   */
  "server_ending",
  "server_grace",
  /** This device holds the channel elsewhere, or under another owner. */
  "conflict",
  /** The list was signed by an owner device that was removed since. */
  "signer_removed",
  /** The owner's signing device is gone. */
  "signer_lost",
  "pending_device_removal",
  "pending_removal",
  /** Left too often: only a person's "Retry" joins again. */
  "rejoin_stopped",
  /** Left too often: it joins again by itself later. */
  "rejoin_waiting",
  /** The server says this person has no seat; this device still holds one. */
  "seat_unconfirmed",
  /** The server names a newer group, epoch or list. */
  "behind",
  /** Native doesn't know the owner device that signed the list. */
  "signer_unknown",
  /** The server could not read the channel: nothing is known about it. */
  "unreadable",
  /** No snapshot, one from before the last connect, or too old a one. */
  "snapshot_stale",
  /** The snapshot does not say enough about this channel. */
  "not_compared",
  /** The list of Protected servers of this device is still being read. */
  "list_checking",
] as const;

export type ShieldServerCause = (typeof SHIELD_SERVER_CAUSES)[number];

/** What a caller adds for a channel of a Protected server. */
export interface ShieldServerFlags {
  channelId: string;
  /** `snapshotOf(serverId)` of the snapshot reader. */
  snapshot: ServerSnapshot | undefined;
  /**
   * What this device holds of its Protected servers, or of this one, is not
   * read yet.
   */
  checking: boolean;
  /**
   * This app ties channels to their server, so one that is not tied yet has
   * not been compared. Absent: an app that can't, where that says nothing.
   */
  canBind?: boolean;
  /**
   * The owner this device's own list of Protected servers holds for the
   * server, never the server's word. Absent: that list names none.
   */
  boundOwner?: string;
}

export interface ShieldServerInputs extends ShieldServerFlags {
  /** The clock the snapshot's age is measured with. */
  nowMs: number;
  rejoin?: ProtectedChannelView["rejoin"];
}

/** The design 9.1 inputs plus `capable` per plan D3. */
export interface ShieldInputs {
  /**
   * `ProtectedRecoveryView.signerGone` (the owner's own devices only).
   * Changes the words of an `unverified` state, never the state.
   */
  signerGone?: boolean;
  /**
   * `ProtectedChannelView.recoveryOpen`: this device's own recovery is not
   * finished. Holds what would be green at `resecuring` (step 8) and gives
   * step 7 its words. Never changes any other state.
   */
  recoveryOpen?: boolean;
  serverProtected: boolean;
  /** The SDK's one-way local pin (`client.protectedPins`). */
  locallyPinned: boolean;
  /**
   * Plan D3 `protectedTextCapable()`: Tauri transport, not a popout or
   * overlay window, E2EE provisioned and enabled, store and device owned by
   * this account. Anything but `true` is `not_available`.
   */
  capable: boolean;
  seatListError: ViewErrorTag | null;
  groupError: ViewErrorTag | null;
  native: TextChannelState | null;
  serverGroup: ProtectedTextGroupResponse | null;
  /** How long the verdict has been `roster_mismatch` (0 otherwise). */
  rosterMismatchAgeMs: number;
  signerLeafMissingRetries: number;
  welcomeRetriesExhausted: boolean;
  /**
   * S2 D35: this device's own join or Add was refused for capacity (the
   * bridge's recorded `joinRefusal`, OR-11); null otherwise. The ONLY source
   * of the `capacity` state.
   */
  capacity: ProtectedChannelView["capacity"];
  /** S2 OR-4: `ProtectedClientOutdated.min` from the server; null otherwise. */
  clientOutdated: number | null;
  /** Notice only (never the state): D3 `enable_e2ee` vs `not_available`. */
  tauriE2eeOff?: boolean;
  /** Notice only (never the state): D15 "Review owner change" is offered. */
  ownerChangePending?: boolean;
  /**
   * Notice only (never the state), S2 OR-10: the manager's
   * `view.ownerChangeUnlisted`. A same-user owner change this device already
   * confirmed stayed unsettled, so it shows `owner_changed_unlisted` and
   * Review is not offered. Absent = false.
   */
  ownerChangeUnlisted?: boolean;
  /**
   * S5b: the channel's Prot tank stage (`effectiveTankStage`); null or
   * absent when there is no tank. Never makes a shield green: it only
   * stops (step 3d; an unrecognised stage stops too) or splits green into
   * `grace` (step 8).
   */
  tankStage?: ProtTankStage | null;
  /**
   * Given for a channel of a Protected server, and only there: it never
   * raises a state. A channel with `server_bound` and without it is not green.
   */
  server?: ShieldServerInputs;
}

/**
 * Which design 9.1 step decided (`3b` is the fail-closed error catch-all,
 * `3c` S2's outdated client, `3d` the S5b stopped tank, `8s` what a
 * Protected server adds).
 */
export type ShieldStep =
  | "1"
  | "2"
  | "3"
  | "3b"
  | "3c"
  | "3d"
  | "4"
  | "5"
  | "5b"
  | "6"
  | "6c"
  | "6d"
  | "7"
  | "8"
  | "8s"
  | "9";

export interface ShieldExplanation {
  state: ProtectedShieldState;
  step: ShieldStep;
  /** The most specific notice for this state; null only for `protected`. */
  notice: ProtectedNoticeKind | null;
  /**
   * Presentation only (S2 OR-10): whether the UI may offer "Review owner
   * change". Set only on a step 3 owner change and true exactly when the
   * notice is `owner_changed_review`; absent anywhere else, so read it as
   * `=== true`. It can only withhold: the pill keeps its own D15
   * precondition (`pillOwnerChangeReviewable`) and ANDs this in.
   */
  reviewOffered?: boolean;
  /** Only for a channel of a Protected server, and only when one applies. */
  cause?: ShieldServerCause;
}

const has = (list: readonly string[], tag: string | null): boolean =>
  tag !== null && list.includes(tag);

/**
 * Green additionally needs a self-consistent native state (defence in
 * depth over the verdict): an `ok` verdict that disagrees with its own
 * members, seat or pin fields is step 9, never green.
 */
function nativeConsistentlyOk(n: TextChannelState): boolean {
  return (
    n.verdict === "ok" &&
    n.state === "active" &&
    n.self_seated === true &&
    n.roster_matches_list === true &&
    n.owner_pin?.status !== "changed" &&
    Array.isArray(n.members) &&
    n.members.every(
      (m) => m.on_signed_list === true && m.removed_locally !== true,
    )
  );
}

/** Step 7's server-side terms; malformed or non-finite values count. */
function serverSaysResecuring(
  n: TextChannelState,
  g: ProtectedTextGroupResponse | null,
): boolean {
  if (!g) return false;
  if (!Array.isArray(g.pending_removals) || g.pending_removals.length > 0) {
    return true;
  }
  if (n.group_id !== g.group_id) return true;
  // `!(a >= b)` so a null or NaN epoch counts as behind.
  return !((n.epoch ?? Number.NaN) >= g.current_epoch);
}

/**
 * Step 5b's gate (audit LOW-1): this device holds the server's CURRENT text
 * group, i.e. `holdsCurrentGroup` (OR-8) and, once the server's group is
 * known, the same group id. A group the server has moved on from is not it.
 */
function holdsServerCurrentGroup(
  n: TextChannelState,
  g: ProtectedTextGroupResponse | null,
): boolean {
  return holdsCurrentGroup(n) && (g === null || n.group_id === g.group_id);
}

/**
 * Whether this device holds the channel under another owner than the server
 * it counts as. Both are its own records; one that is missing says nothing.
 */
export function ownerMismatch(
  n: Pick<TextChannelState, "owner_pin"> | null,
  boundOwner: string | undefined,
): boolean {
  const pinned = n?.owner_pin?.owner_user_id ?? null;
  return boundOwner !== undefined && pinned !== null && pinned !== boundOwner;
}

/**
 * Whether this device's own store holds the channel under another server or
 * owner or as an ordinary server's, or the whole server under another owner.
 * The store's answer comes after the first snapshot; the channel's own
 * binding is known before it.
 */
function serverConflict(
  n: TextChannelState | null,
  { channelId, snapshot, boundOwner }: ShieldServerInputs,
): boolean {
  if (ownerMismatch(n, boundOwner)) return true;
  if (snapshot === undefined) return false;
  return (
    snapshot.owner_conflict === true ||
    snapshot.conflicts.has(channelId) ||
    n?.server_ordinary === true ||
    (n?.server_bound !== undefined && n.server_bound !== snapshot.server_id)
  );
}

const some = (list: readonly unknown[] | null | undefined): boolean =>
  (list?.length ?? 0) > 0;

const SERVER_STATE_CAUSE: Record<
  ProtectedServerGrantState,
  ShieldServerCause | null
> = {
  active: null,
  grace: "server_grace",
  frozen: "server_frozen",
  expired: "server_expired",
  terminated: "server_terminated",
  ending: "server_ending",
};

/** What the server's own state says about its channels; null: all works. */
function serverStateCause(
  snapshot: ServerSnapshot | undefined,
): ShieldServerCause | null {
  if (snapshot === undefined) return null;
  if (snapshot.unknown_state) return "server_unknown";
  return snapshot.state === null ? null : SERVER_STATE_CAUSE[snapshot.state];
}

/** The server refuses every message in these, whatever a channel says. */
const stopsMessages = (cause: ShieldServerCause | null): boolean =>
  cause === "server_terminated" ||
  cause === "server_expired" ||
  cause === "server_frozen" ||
  cause === "server_unknown";

/**
 * What keeps a channel of a Protected server from green although this
 * device finds it in order; null when nothing does. Asked after every other
 * step, so it only ever takes green away. What is known of an unreadable
 * channel is from an earlier answer and still counts against it.
 */
function serverCause(
  n: TextChannelState,
  g: ProtectedTextGroupResponse | null,
  s: ShieldServerInputs,
): ShieldServerCause | null {
  const c = s.snapshot?.channels.get(s.channelId);
  if (n.owner_signer === "removed") return "signer_removed";
  if ((c?.signer_lost ?? null) !== null || (g?.signer_lost ?? null) !== null) {
    return "signer_lost";
  }
  if (some(c?.pending_device_removals) || some(g?.pending_device_removals)) {
    return "pending_device_removal";
  }
  if (some(c?.pending_removals)) return "pending_removal";
  if (s.rejoin !== undefined) return rejoinCause(s.rejoin);
  if (c !== undefined) {
    if (c.self_seated !== true) return "seat_unconfirmed";
    const newer =
      (c.group_id !== null && c.group_id !== n.group_id) ||
      (c.epoch !== null && !((n.epoch ?? Number.NaN) >= c.epoch)) ||
      (c.list_version !== null &&
        !((n.seat_list?.version ?? Number.NaN) >= c.list_version));
    if (newer) return "behind";
  }
  // A bound channel always has an answer; one without it is not "known"
  if (
    n.owner_signer === "unknown" ||
    (n.server_bound !== undefined && n.owner_signer !== "known")
  ) {
    return "signer_unknown";
  }
  if (s.snapshot?.unreadable.has(s.channelId)) return "unreadable";
  if (!snapshotFresh(s.snapshot, s.nowMs)) return "snapshot_stale";
  // Not told is not "none"
  if (
    c === undefined ||
    c.group_id === null ||
    c.epoch === null ||
    c.list_version === null ||
    c.pending_removals === null ||
    c.pending_device_removals === null
  ) {
    return "not_compared";
  }
  if (s.canBind === true && n.server_bound === undefined) return "not_compared";
  return s.checking === false ? null : "list_checking";
}

const rejoinCause = (
  rejoin: NonNullable<ProtectedChannelView["rejoin"]>,
): ShieldServerCause =>
  rejoin.state === "waiting" ? "rejoin_waiting" : "rejoin_stopped";

function ownerChangeNotice(i: ShieldInputs): ProtectedNoticeKind {
  const signer = i.native?.owner_pin?.pending_signer ?? null;
  if (i.ownerChangePending === true || signer?.same_user === true) {
    // OR-10: the signer is not on the carried authority's owner devices,
    // so another confirm can't settle it. Same user only; the state stays.
    return i.ownerChangeUnlisted === true && signer?.same_user === true
      ? "owner_changed_unlisted"
      : "owner_changed_review";
  }
  if (signer !== null && signer.same_user === false) {
    return "owner_changed_locked";
  }
  return "unverified";
}

const ownerChanged = (i: ShieldInputs): boolean =>
  i.seatListError === "owner_changed" ||
  i.groupError === "owner_changed" ||
  i.native?.verdict === "owner_changed";

/** The step 3 notice: the most specific cause, seat list first. */
function loudNotice(i: ShieldInputs): ProtectedNoticeKind {
  const s = i.seatListError;
  const g = i.groupError;
  if (ownerChanged(i)) return ownerChangeNotice(i);
  // The signer's device was removed. Its own words only while nothing else
  // is wrong: any other loud error is shown instead.
  if (
    (s === "signer_gone" || !has(SHIELD_LOUD_SEAT_LIST_ERRORS, s)) &&
    (g === "signer_gone" || !has(SHIELD_LOUD_GROUP_ERRORS, g))
  ) {
    return "signer_gone";
  }
  if (has(SHIELD_LOUD_SEAT_LIST_ERRORS, s) && s !== "signer_gone") {
    return "seat_list_failed";
  }
  switch (g) {
    case "bad_sig":
    case "seat_list_invalid":
    case "seat_list_equivocation":
    case "seat_list_rollback":
      return "seat_list_failed";
    case "channel_mismatch":
    case "wrong_group_kind":
      return "security_check_failed";
    case "replayed_rejoin_intent":
      return "replayed_change";
    default:
      return "invalid_change";
  }
}

/**
 * Design 9.1 with the step that decided and the notice to show. Returns
 * null for a channel that is neither server-protected nor pinned (no
 * shield).
 */
export function explainShield(i: ShieldInputs): ShieldExplanation | null {
  const serverProtected = i.serverProtected === true;
  const pinned = i.locallyPinned === true;
  if (!serverProtected && !pinned) return null;

  // 1. The server stripped a flag this device saw.
  if (pinned && !serverProtected) {
    return { state: "unverified", step: "1", notice: "flag_stripped" };
  }
  // 2. No usable native text plane here (plan D3). For a server that Sloga
  // closed another app would show nothing either, so that is what is said.
  if (i.capable !== true) {
    return {
      state: "not_available",
      step: "2",
      notice: i.tauriE2eeOff === true ? "enable_e2ee" : "not_available",
      ...(serverStateCause(i.server?.snapshot) === "server_terminated"
        ? { cause: "server_terminated" as const }
        : {}),
    };
  }
  // 3. Verification failed or the server contradicted a pin.
  if (
    has(SHIELD_LOUD_SEAT_LIST_ERRORS, i.seatListError) ||
    has(SHIELD_LOUD_GROUP_ERRORS, i.groupError) ||
    i.native?.verdict === "owner_changed"
  ) {
    const notice = loudNotice(i);
    if (!ownerChanged(i)) return { state: "unverified", step: "3", notice };
    // The Review offer is derived from the notice, so they never disagree.
    const reviewOffered = notice === "owner_changed_review";
    return { state: "unverified", step: "3", notice, reviewOffered };
  }
  // 3b. Any other error tag (incl. "unknown") fails closed.
  if (
    (i.seatListError !== null &&
      !has(SHIELD_BENIGN_SEAT_LIST_ERRORS, i.seatListError)) ||
    (i.groupError !== null && !has(SHIELD_BENIGN_GROUP_ERRORS, i.groupError))
  ) {
    // The owner's own device, with no key for a signer that is no longer in
    // their device list: the state is the same, the words say what to do.
    const gone =
      i.signerGone === true &&
      i.seatListError === "identity_pin_required" &&
      (i.groupError === null || has(SHIELD_BENIGN_GROUP_ERRORS, i.groupError));
    return {
      state: "unverified",
      step: "3b",
      notice: gone ? "signer_gone" : "unverified",
    };
  }
  // A channel this device's own store does not count as that server's.
  if (i.server !== undefined && serverConflict(i.native, i.server)) {
    return {
      state: "unverified",
      step: "8s",
      notice: "unverified",
      cause: "conflict",
    };
  }
  // 3c. S2 OR-4: the server refused this client's text protocol; nothing
  // here can join until Sloga is updated. After 3 / 3b on purpose: it
  // comes only from a server 4xx, so it never masks a verified red.
  if ((i.clientOutdated ?? null) !== null) {
    return { state: "not_available", step: "3c", notice: "client_outdated" };
  }
  // 3d. S5b: a stopped tank. After 1-3c, so a security alert (or the
  // "update Sloga" notice) is never hidden; before 4-9, so a stopped
  // channel never reads as sendable. An unrecognised stage stops too
  // (fail closed) and reads as frozen.
  // In a Protected server its own state stops every channel, and gives the
  // words also where a refused message was the first to show it.
  const tank = i.tankStage ?? null;
  const says = serverStateCause(i.server?.snapshot);
  if (stopsMessages(says) || tankStopsText(tank)) {
    // Never for a server Sloga closed: when its messages go is its own word
    const deleted =
      says !== "server_terminated" &&
      (says === "server_expired" ||
        tank === "Deleted" ||
        tank === "Terminated");
    return {
      state: "frozen",
      step: "3d",
      notice: deleted ? "tank_deleted" : "tank_frozen",
      ...(i.server === undefined
        ? {}
        : {
            cause:
              says === null || says === "server_grace"
                ? "server_stopped"
                : says,
          }),
    };
  }
  const n = i.native;
  // 4. Still loading.
  if (!n) {
    return { state: "resecuring", step: "4", notice: "resecuring" };
  }
  // 5.
  if (n.verdict === "not_seated") {
    // Nothing is known about a channel the server could not read: not that
    // there is no seat either.
    if (i.server?.snapshot?.unreadable.has(i.server.channelId)) {
      return {
        state: "resecuring",
        step: "8s",
        notice: "resecuring",
        cause: "unreadable",
      };
    }
    return { state: "not_seated", step: "5", notice: "not_seated" };
  }
  // 5b. S2 D35: this device's own join was refused for capacity. Only
  // from `i.capacity` (the recorded refusal), never from a server field.
  // Only while this device does not hold the server's current group
  // (audit LOW-1): a device that holds it never shows "At capacity" and
  // falls through to steps 6-9. Deliberate (design 9.1 S2 precedence):
  // otherwise it outranks the step 6 off-list red past 60 s, the 6c red
  // and the step 9 fail-closed red.
  const cap = i.capacity ?? null;
  if (cap !== null && !holdsServerCurrentGroup(n, i.serverGroup)) {
    return {
      state: "capacity",
      step: "5b",
      notice:
        cap.reason === "group_full"
          ? "capacity_group_full"
          : "capacity_device_cap",
    };
  }
  // 6. An off-list leaf: brief during a legitimate unseat, hostile after.
  if (n.verdict === "roster_mismatch") {
    return i.rosterMismatchAgeMs < ROSTER_MISMATCH_UNVERIFIED_MS
      ? { state: "resecuring", step: "6", notice: "resecuring" }
      : { state: "unverified", step: "6", notice: "off_list_member" };
  }
  // 6c. `!(x < budget)` so a non-finite count fails closed.
  if (!(i.signerLeafMissingRetries < SIGNER_LEAF_MISSING_UNVERIFIED_RETRIES)) {
    return { state: "unverified", step: "6c", notice: "join_stalled" };
  }
  // 6d. S2 replaces S1's red: with async join (design 6.3) a missing
  // Welcome is silence, not a verified failure; the joiner keeps
  // re-broadcasting. `unverified` comes only from a VERIFIED failure.
  if (i.welcomeRetriesExhausted === true) {
    return { state: "resecuring", step: "6d", notice: "waiting_for_member" };
  }
  // 6e. `own_commit_mismatch`, `already_member`, `unexpected_mls_content`
  // fell through step 3 / 3b on purpose (SHIELD_BENIGN_GROUP_ERRORS).
  // 7. Plus `seat_list_behind`: the held list is older than the server's,
  // so the held state is kept but never green (plan D24).
  if (
    n.verdict === "no_group" ||
    n.verdict === "joining" ||
    n.verdict === "poisoned" ||
    n.verdict === "no_seat_list" ||
    i.seatListError === "seat_list_behind" ||
    i.groupError === "seat_list_behind" ||
    serverSaysResecuring(n, i.serverGroup)
  ) {
    return {
      state: "resecuring",
      step: "7",
      notice: i.recoveryOpen === true ? "recovering" : "resecuring",
      ...(i.server?.rejoin === undefined
        ? {}
        : { cause: rejoinCause(i.server.rejoin) }),
    };
  }
  // 8. The ONLY source of green, and of `grace` (S5b D14: Grace keeps
  // sending, encrypted as ever; only new members wait).
  if (nativeConsistentlyOk(n)) {
    // Native encrypts nothing for a group that is being replaced.
    if (i.recoveryOpen === true) {
      return { state: "resecuring", step: "8", notice: "recovering" };
    }
    // What the Protected server adds: it can only take green away. A channel
    // this device ties to one that the page doesn't know was compared with
    // nothing.
    const cause =
      i.server !== undefined
        ? serverCause(n, i.serverGroup, i.server)
        : n.server_bound !== undefined
          ? "not_compared"
          : null;
    if (cause !== null) {
      return {
        state: "resecuring",
        step: "8s",
        notice: cause === "signer_lost" ? "owner_device_lost" : "resecuring",
        cause,
      };
    }
    // Grace or being deleted: messages still go
    if (says !== null) {
      return { state: "grace", step: "8s", notice: "tank_grace", cause: says };
    }
    return i.tankStage === "Grace"
      ? { state: "grace", step: "8", notice: "tank_grace" }
      : { state: "protected", step: "8", notice: null };
  }
  // 9. Fail closed.
  return { state: "unverified", step: "9", notice: "unverified" };
}

/** Design 9.1 state; null when the channel has no shield. */
export function computeShieldState(
  i: ShieldInputs,
): ProtectedShieldState | null {
  return explainShield(i)?.state ?? null;
}

/**
 * Builds `ShieldInputs` from the manager's view (plan D22) and the
 * SDK/bridge flags. `rosterMismatchSinceMs` becomes an age at `nowMs`; a
 * clock that went backwards reads as age 0. A null view is "loading".
 */
export function shieldInputsFromView(
  view: ProtectedChannelView | null | undefined,
  flags: {
    serverProtected: boolean;
    locallyPinned: boolean;
    capable: boolean;
    tauriE2eeOff?: boolean;
    /** S5b: `effectiveTankStage(...)`; null or absent without a tank. */
    tankStage?: ProtTankStage | null;
    /**
     * For every channel of a server this device holds as Protected (its
     * snapshot may be missing); absent for any other channel.
     */
    server?: ShieldServerFlags;
  },
  nowMs: number,
): ShieldInputs {
  const since = view?.rosterMismatchSinceMs ?? null;
  return {
    serverProtected: flags.serverProtected,
    locallyPinned: flags.locallyPinned,
    capable: flags.capable,
    tauriE2eeOff: flags.tauriE2eeOff,
    seatListError: view?.seatListError ?? null,
    groupError: view?.groupError ?? null,
    native: view?.native ?? null,
    serverGroup: view?.serverGroup ?? null,
    rosterMismatchAgeMs: since === null ? 0 : Math.max(0, nowMs - since),
    signerLeafMissingRetries: view?.signerLeafMissingRetries ?? 0,
    welcomeRetriesExhausted: view?.welcomeRetriesExhausted ?? false,
    capacity: view?.capacity ?? null,
    clientOutdated: view?.clientOutdated ?? null,
    ownerChangePending: view?.ownerChangePending ?? false,
    ownerChangeUnlisted: view?.ownerChangeUnlisted === true,
    ...(view?.recovery?.signerGone === true ? { signerGone: true } : {}),
    ...(view?.recoveryOpen === true ? { recoveryOpen: true } : {}),
    tankStage: flags.tankStage ?? null,
    ...(flags.server === undefined
      ? {}
      : {
          server: {
            ...flags.server,
            nowMs,
            ...(view?.rejoin === undefined ? {} : { rejoin: view.rejoin }),
          },
        }),
  };
}

// ---------------------------------------------------------------------------
// Presentation (plan D14)
// ---------------------------------------------------------------------------

/** Material symbols (0.36) names. */
export type ProtectedShieldGlyph =
  | "verified_user"
  | "shield"
  | "remove_moderator"
  | "gpp_bad";

/** CSS custom properties defined once in `LoadTheme.tsx` (lane C14). */
export type ProtectedHueVar =
  | "--sloga-protected-ok"
  | "--sloga-protected-resecuring"
  | "--sloga-protected-alert"
  | "--sloga-protected-unavailable"
  | "--sloga-protected-grace"
  | "--sloga-protected-frozen";

/** `enabled` only in `protected` (design 9.1) and S5b `grace` (D14). */
export type ProtectedComposerMode = "enabled" | "disabled" | "hidden";

export interface ShieldPresentation {
  glyph: ProtectedShieldGlyph;
  /** The variable NAME; render as `var(<hueVar>)`. */
  hueVar: ProtectedHueVar;
  /**
   * The state allows tinting the channel NAME. The caller also requires
   * attention `normal` (D14, F9: resecuring never tints).
   */
  tintName: boolean;
  composer: ProtectedComposerMode;
  /** The state's default notice; `explainShield` may be more specific. */
  notice: ProtectedNoticeKind | null;
}

export function shieldPresentation(
  state: ProtectedShieldState,
  opts: { tauriE2eeOff?: boolean } = {},
): ShieldPresentation {
  switch (state) {
    case "protected":
      return {
        glyph: "verified_user",
        hueVar: "--sloga-protected-ok",
        tintName: true,
        composer: "enabled",
        notice: null,
      };
    case "resecuring":
      return {
        glyph: "shield",
        hueVar: "--sloga-protected-resecuring",
        tintName: false,
        composer: "disabled",
        notice: "resecuring",
      };
    case "not_seated":
      return {
        glyph: "shield",
        hueVar: "--sloga-protected-unavailable",
        tintName: false,
        composer: "hidden",
        notice: "not_seated",
      };
    // S2 D35: read-only, neutral hue, no tint. `explainShield` names the
    // reason; the default copy holds for either.
    case "capacity":
      return {
        glyph: "shield",
        hueVar: "--sloga-protected-unavailable",
        tintName: false,
        composer: "hidden",
        notice: "capacity_device_cap",
      };
    case "not_available":
      return {
        glyph: "remove_moderator",
        hueVar: "--sloga-protected-unavailable",
        tintName: true,
        composer: "hidden",
        notice: opts.tauriE2eeOff === true ? "enable_e2ee" : "not_available",
      };
    case "unverified":
      return {
        glyph: "gpp_bad",
        hueVar: "--sloga-protected-alert",
        tintName: true,
        composer: "hidden",
        notice: "unverified",
      };
    // S5b D14: Grace sends work (only from step 8, so still encrypted and
    // verified); new members wait for a top-up.
    case "grace":
      return {
        glyph: "verified_user",
        hueVar: "--sloga-protected-grace",
        tintName: false,
        composer: "enabled",
        notice: "tank_grace",
      };
    // S5b step 3d: read-only; the server refuses sends (`ProtTankFrozen`).
    case "frozen":
      return {
        glyph: "shield",
        hueVar: "--sloga-protected-frozen",
        tintName: false,
        composer: "hidden",
        notice: "tank_frozen",
      };
    default: {
      const _x: never = state;
      throw new Error(`unknown protected shield state ${String(_x)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Notices and error mapping (design 9.2, plan D17)
// ---------------------------------------------------------------------------

/** Every channel-level notice C0 must give copy to. */
export const PROTECTED_NOTICE_KINDS = [
  // shield states
  "resecuring",
  "not_seated",
  "not_available",
  "enable_e2ee",
  "unverified",
  // S2 shield causes (D35, OR-4, 6d)
  "capacity_device_cap",
  "capacity_group_full",
  "client_outdated",
  "waiting_for_member",
  // S2 owner signing device (9.2; `owner_device_dropped` is the alert)
  "owner_device_lost",
  "owner_account_unavailable",
  "owner_device_dropped",
  "owner_changed_unlisted",
  "revoked_owner_devices",
  // The device that signed the newest list was removed from its account.
  "signer_gone",
  // specific `unverified` causes
  "flag_stripped",
  "seat_list_failed",
  "off_list_member",
  "invalid_change",
  "replayed_change",
  "security_check_failed",
  "owner_changed_review",
  "owner_changed_locked",
  "join_stalled",
  // S5b Prot tank (step 3d, step 8 grace, `ProtTankFrozen`)
  "tank_grace",
  "tank_frozen",
  "tank_deleted",
  // flows
  "channel_full",
  "seat_cap_reached",
  "device_cap_reached",
  "not_owner",
  "seat_list_behind",
  "seat_list_names_removed_users",
  "protect_failed",
  "channel_protected",
  "ownership_transfer_blocked",
  "encryption_unavailable",
  "protected_channels_unavailable",
  "send_refused",
  "maybe_unsent",
  "network_error",
  // S2 flows
  "removal_reason_required",
  "resecured_too_often",
  "handover_target_not_joined",
  // S2 client failure reasons (`PROTECTED_CLIENT_REASONS`, audit LOW-3)
  "recovery_unavailable",
  // The served list can't be recovered from on this device.
  "recovery_refused",
  // This device's own recovery is open: sending waits for it.
  "recovering",
  "publish_in_flight",
  // History can't be shown again before the hiding of it is through.
  "history_hide_pending",
  "invalid_reason",
  "create_predecessor_unknown",
  // S3 channel files (design 7.7.14)
  "files_send_failed",
  "files_too_long",
  "files_unavailable",
  "files_not_on_device",
  "files_too_many",
  "files_not_permitted",
  "files_retry_later",
  "downloads_used_up",
  "storage_full",
  "storage_share_full",
  "file_too_large",
  "file_empty",
  "upload_stopped",
  "uploads_frozen",
  "downloads_frozen",
  "file_unavailable",
  "file_limit_today",
  "file_load_failed",
] as const;

export type ProtectedNoticeKind = (typeof PROTECTED_NOTICE_KINDS)[number];

/**
 * Where the failure surfaced:
 * - `message`: decrypting a row (answers with a marker);
 * - `channel`: join / process / verify / state (channel-level);
 * - `send`: `_encrypt` or the protected POST;
 * - `owner`: protect, seats, owner-change confirm, re-create;
 * - `action`: a server action refused on a protected channel;
 * - `transfer`: a server ownership-transfer request;
 * - `upload`: preparing, uploading or attaching a channel file (S3);
 * - `download`: fetching, opening or saving a channel file (S3).
 */
export type ProtectedErrorOp =
  | "message"
  | "channel"
  | "send"
  | "owner"
  | "action"
  | "transfer"
  | "upload"
  | "download";

export interface ProtectedErrorContext {
  op: ProtectedErrorOp;
  /** `message` + `unknown_epoch` ahead of `current`: one catch-up ran. */
  catchUpDone?: boolean;
  /** S3, `send` only: the message carried files. */
  files?: boolean;
}

/**
 * - `notice`: show this notice (`max` fills `{max}`, null when absent; it is
 *   bytes on `file_too_large` and seconds on `files_retry_later` and
 *   `downloads_used_up`);
 * - `marker`: render this marker instead of the message body. S4: `walk`
 *   is present (and true) only on an `unknown_epoch` row the history walk may
 *   still open; the marker is what the row shows until the walk imports its
 *   epoch, and what it keeps when the walk does not;
 * - `toast`: raise this toast;
 * - `none`: no UI; the bridge handles it (retry, catch-up, ack + drop) or
 *   the user cancelled a native dialog.
 * `tag` is the matched native tag / server type, or `"unknown"` for the
 * catch-all; for logs (ids only).
 */
export type ProtectedErrorUi =
  | {
      kind: "notice";
      notice: ProtectedNoticeKind;
      max: number | null;
      tag: string;
      /**
       * Only on `seat_list_names_removed_users`: the user ids the server
       * reported (validated, deduplicated, capped). For the caller to
       * resolve to display names; never rendered as ids.
       */
      users?: readonly string[];
    }
  | { kind: "marker"; marker: ProtectedMarkerKind; tag: string; walk?: true }
  | { kind: "toast"; toast: ProtectedToastKind; tag: string }
  | { kind: "none"; tag: string };

type Fields = Readonly<Record<string, unknown>>;
type Rule = (f: Fields, ctx: ProtectedErrorContext) => ProtectedErrorUi;

const notice = (
  n: ProtectedNoticeKind,
  tag: string,
  max: number | null = null,
): ProtectedErrorUi => ({ kind: "notice", notice: n, max, tag });
const marker = (m: ProtectedMarkerKind, tag: string): ProtectedErrorUi => ({
  kind: "marker",
  marker: m,
  tag,
});
const none = (tag: string): ProtectedErrorUi => ({ kind: "none", tag });

/** A non-negative safe integer, else null. */
function count(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/**
 * At most this many reported user ids are kept: the Text group leaf cap
 * (design 7.6), so a hostile body can't make the caller resolve more.
 */
export const REMOVED_USERS_MAX = 100;

/**
 * `SeatListNamesRemovedUsers.users`: the non-empty string ids, deduplicated,
 * in server order, capped at `REMOVED_USERS_MAX`. Anything malformed is
 * dropped (an empty result still gets the generic copy).
 */
function userIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const id of v) {
    if (out.length >= REMOVED_USERS_MAX) break;
    if (typeof id === "string" && id.length > 0 && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

/** The fail-closed answer for anything unmapped. */
function catchAll(ctx: ProtectedErrorContext): ProtectedErrorUi {
  switch (ctx.op) {
    case "message":
      return marker("error", "unknown");
    // A file that failed says nothing about the channel's verification.
    case "upload":
      return notice("files_send_failed", "unknown");
    case "download":
      return notice("file_load_failed", "unknown");
    default:
      return notice("unverified", "unknown");
  }
}

/**
 * `UnknownEpoch.current`: native sends -1 for a group it holds no epoch of
 * (design 3.9 "S4", as built), so -1 is a value here and not a malformed one.
 */
function currentEpoch(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= -1 ? v : null;
}

/**
 * Message rows: everything not listed is the red `error` marker.
 *
 * `unknown_epoch` (design 3.9 "S4" step 4, first match wins):
 * 1. `removed_self === true`: the gray `removed_self` marker and no walk,
 *    whatever the epochs say. An older shell sends no key, which is false.
 * 2. `epoch > current`: the S1 path, one catch-up and one retry.
 * 3. `epoch < current`: the row may be opened by the history walk. It shows
 *    `sent_before_join` meanwhile and carries `walk: true`. `oldest_held` is
 *    not read: a key can be missing below it or inside the held run, and
 *    null only means nothing is held.
 * 4. `epoch === current`, or an epoch this cannot read: red, no walk.
 * This cannot see the group, so a closed or `left` group's rows above its
 * last held epoch are the caller's (`walkTrigger` in protectedHistoryWalk).
 */
function onMessage(
  tag: TextNativeErrorTag,
  f: Fields,
  ctx: ProtectedErrorContext,
): ProtectedErrorUi {
  switch (tag) {
    case "unknown_epoch": {
      if (f.removed_self === true) return marker("removed_self", tag);
      const epoch = count(f.epoch);
      const current = currentEpoch(f.current);
      if (epoch === null || current === null) {
        return marker("decrypt_failed", tag);
      }
      if (epoch > current) {
        return ctx.catchUpDone === true
          ? marker("decrypt_failed", tag)
          : none(tag);
      }
      if (epoch < current) {
        return {
          kind: "marker",
          marker: "sent_before_join",
          tag,
          walk: true,
        };
      }
      return marker("decrypt_failed", tag);
    }
    case "unknown_sender":
    case "bad_sig":
    case "signer_gone":
      return marker("unverified_sender", tag);
    case "removed_sender":
      return marker("removed_sender", tag);
    case "replay":
      return marker("replay", tag);
    case "malformed_text_payload":
      return marker("malformed", tag);
    // S3-N0 (OR-19): a newer envelope format. Grey, never the red
    // `malformed`; `v` is never shown.
    case "unsupported_envelope_version":
      return marker("unsupported_version", tag);
    case "mls_group_not_found":
      return marker("unknown_key", tag);
    default:
      return marker("error", tag);
  }
}

const resecuring: Rule = () => notice("resecuring", "");

/**
 * Plan D17 over every text-plane native tag, for every op but `message`.
 * Keyed by `TextNativeErrorTag`: a tag added to A1 without a rule here
 * fails tsc.
 */
const NATIVE_RULES: Record<TextNativeErrorTag, Rule> = {
  unknown_epoch: resecuring,
  unknown_sender: () => notice("unverified", ""),
  bad_sig: () => notice("seat_list_failed", ""),
  not_seated: () => notice("not_seated", ""),
  roster_mismatch: (_f, c) =>
    notice(c.op === "send" ? "resecuring" : "invalid_change", ""),
  // A malformed `same_user` claims neither dialog: generic, fail closed.
  owner_changed: (f) =>
    notice(
      f.same_user === true
        ? "owner_changed_review"
        : f.same_user === false
          ? "owner_changed_locked"
          : "unverified",
      "",
    ),
  signer_leaf_missing: resecuring,
  commit_declaration_mismatch: () => notice("invalid_change", ""),
  not_owner: (_f, c) =>
    notice(c.op === "channel" ? "invalid_change" : "not_owner", ""),
  seat_list_rollback: () => notice("seat_list_failed", ""),
  seat_list_equivocation: () => notice("seat_list_failed", ""),
  seat_list_behind: () => notice("seat_list_behind", ""),
  seat_list_invalid: () => notice("seat_list_failed", ""),
  removed_sender: () => notice("unverified", ""),
  replay: () => notice("unverified", ""),
  channel_mismatch: () => notice("security_check_failed", ""),
  already_member: () => none(""),
  own_commit_mismatch: resecuring,
  duplicate_leaf: () => notice("invalid_change", ""),
  replayed_rejoin_intent: () => notice("replayed_change", ""),
  unexpected_mls_content: () => none(""),
  // Transparent (the bridge commits `_update` and retries once); a send
  // that still fails keeps its draft under the re-securing notice.
  update_required: (_f, c) =>
    c.op === "send" ? notice("resecuring", "") : none(""),
  text_group_full: (f) => notice("channel_full", "", count(f.max)),
  malformed_text_payload: (_f, c) =>
    notice(c.op === "send" ? "send_refused" : "unverified", ""),
  wrong_group_kind: () => notice("security_check_failed", ""),
  // Retried once after a pin (D18); a second one is a bounded failure.
  identity_pin_required: () => notice("unverified", ""),
  // S2-D42 "Move ownership key" (owner op): the target holds no leaf in
  // the active group yet (the page has ruled out self and another user).
  // Any other op never expects it, so it fails closed. A notice only.
  handover_target_invalid: (_f, c) =>
    notice(c.op === "owner" ? "handover_target_not_joined" : "unverified", ""),
  // S2: the bridge marks the group left and rejoins (design 9.2).
  catch_up_leaf_unresolvable: resecuring,
  // A decrypt error: rows get the grey marker in `onMessage`. Any other
  // op never expects it, so it fails closed.
  unsupported_envelope_version: () => notice("unverified", ""),
  mls_group_not_found: resecuring,
  mls_unsolicited_welcome: () => ({
    kind: "toast",
    toast: "unsolicited_welcome",
    tag: "",
  }),
  mls_leaf_rejected: () => notice("invalid_change", ""),
  mls_epoch_gap: resecuring,
  mls_poisoned_epoch: resecuring,
  declined: () => none(""),
  signer_gone: () => notice("signer_gone", ""),
  // It passes by itself. An owner's own action waits for it, as for any
  // other change that is still being published; a message or a file waits
  // and is sent afterwards.
  recovery_pending: (_f, c) =>
    c.op === "owner"
      ? notice("publish_in_flight", "")
      : c.op === "send" || c.op === "upload"
        ? notice("recovering", "")
        : none(""),
  recovery_not_needed: () => none(""),
  // The recovery flow names the device itself; this is the answer without it.
  recovery_blocked_by_device: () => notice("recovery_refused", ""),
  recovery_refused_rollback: () => notice("recovery_refused", ""),
  recovery_refused_changed: () => notice("recovery_refused", ""),
  recovery_list_invalid: () => notice("recovery_refused", ""),
  recovery_refused_bounds: () => notice("recovery_refused", ""),
  // Another list won: it is read next.
  recovery_superseded: () => notice("seat_list_behind", ""),
};

/** Design 7.6 server types plus the D17 extras (PascalCase on the wire). */
export const PROTECTED_SERVER_ERROR_TYPES = [
  "ProtectedChannelResecuring",
  "NotSeated",
  "SeatCapReached",
  "ChannelProtected",
  "ProtectedFieldRefused",
  "DeviceCapReached",
  "DuplicateNonce",
  "FeatureDisabled",
  "MlsCallFull",
  "SeatListNamesRemovedUsers",
  "RemovalReasonRequired",
  "ProtectedClientOutdated",
  "InSlowmode",
  // S4 (design 9.2). `FeatureDisabled` stays the general type above: its
  // history meaning is in `feature`, which the link write policy reads.
  "ProtectHistoryMoved",
  "HistoryLinkExists",
  // S5b: send / react / pin refused while the tank is stopped
  "ProtTankFrozen",
  // S3 (design 7.6). Protected-only types; the generic types the file routes
  // also answer (`MissingPermission`, `FileTooLarge`, ...) are in `fileRule`,
  // never here: Overview reads this list for its own refusals.
  "ProtectedBlobInvalid",
  "ProtectedStorageFull",
  "ProtectedStorageShareFull",
] as const;

export type ProtectedServerErrorType =
  (typeof PROTECTED_SERVER_ERROR_TYPES)[number];

const SERVER_RULES: Record<ProtectedServerErrorType, Rule> = {
  // S2: the owner's signing device was signed out (`signer_lost`).
  ProtectedChannelResecuring: (f) =>
    notice(
      f.reason === "owner_device_lost" ? "owner_device_lost" : "resecuring",
      "",
    ),
  NotSeated: () => notice("not_seated", ""),
  SeatCapReached: (f) => notice("seat_cap_reached", "", count(f.max)),
  ChannelProtected: (_f, c) =>
    notice(
      c.op === "transfer" ? "ownership_transfer_blocked" : "channel_protected",
      "",
    ),
  ProtectedFieldRefused: () => notice("send_refused", ""),
  DeviceCapReached: (f) => notice("device_cap_reached", "", count(f.max)),
  // Possibly delivered: the bridge refetch-confirms first (D10); reaching
  // the UI means that stayed unresolved. Never re-encrypted, never plain.
  DuplicateNonce: () => notice("maybe_unsent", ""),
  FeatureDisabled: (f, c) => {
    if (f.feature === "e2ee") return notice("encryption_unavailable", "");
    if (f.feature === "protected_channels") {
      return notice("protected_channels_unavailable", "");
    }
    // S3 (7.1): the channel keeps its text; only the file plane is off.
    if (f.feature === "protected_attachments") {
      return notice("files_unavailable", "");
    }
    return catchAll(c);
  },
  // Reused by the server for the Text 100-leaf cap (design 7.6).
  // `DeviceCapReached` and `MlsCallFull` come from the seat PUT and, since
  // W2c, from the commit transaction too: same copy in every context.
  MlsCallFull: (f) => notice("channel_full", "", count(f.max)),
  // W2 C1: a seat PUT still naming users the server force-released (kick,
  // ban, leave, account deletion). Owner UI only; the shield is unchanged.
  // The publish loop never re-sends or re-signs it (protectedTextOwner).
  SeatListNamesRemovedUsers: (f) => ({
    ...notice("seat_list_names_removed_users", ""),
    users: userIds(f.users),
  }),
  // S2 D40: kick, ban or unseat of a protected member needs a reason.
  RemovalReasonRequired: () => notice("removal_reason_required", ""),
  // S2 OR-4: the copy has no number, so `min` is never read here.
  ProtectedClientOutdated: () => notice("client_outdated", ""),
  // OR-21: a generic server type. Protected copy only on the owner's
  // successor create; any other op keeps the catch-all it had before.
  InSlowmode: (_f, c) =>
    c.op === "owner" ? notice("resecured_too_often", "") : catchAll(c),
  // S4: the boundary moved under a protect. The bridge re-signs and retries
  // (at most 5) and then reports the client reason `protect_busy`
  // (`historyOwnerNotice`), so a raw one reaching the owner UI is a protect
  // that did not land. Any other op never expects it and fails closed.
  ProtectHistoryMoved: (_f, c) =>
    c.op === "owner" ? notice("protect_failed", "") : catchAll(c),
  // S4: this user's history link already stands, or the slots are taken.
  // Done, logged by the bridge and never retried: nothing to show on the two
  // ops that write links. Any other op never expects it and fails closed.
  HistoryLinkExists: (_f, c) =>
    c.op === "channel" || c.op === "owner" ? none("") : catchAll(c),
  // S5b: the shield follows through `noteProtTankRefusal` (the latch).
  ProtTankFrozen: () => notice("tank_frozen", ""),
  // S3: nothing was stored when it answers a FIRST attempt; whether it did is
  // the bridge's to know (9.2). After a lost answer the bridge reports
  // `maybe_unsent` instead and this is never reached.
  ProtectedBlobInvalid: () => notice("files_send_failed", ""),
  ProtectedStorageFull: () => notice("storage_full", ""),
  ProtectedStorageShareFull: () => notice("storage_share_full", ""),
};

// ---------------------------------------------------------------------------
// S3 channel files (design 7.7.14)
// ---------------------------------------------------------------------------

/** No retry hint longer than this is believed (a fetch waits a day at most). */
const RETRY_AFTER_MAX_MS = 7 * 86_400_000;

/**
 * How long a 429 says to wait, in milliseconds; null when it does not say.
 * The unit is the answer's own: `InSlowmode` is in SECONDS, the rate
 * limiter's body (no `type`) in MILLISECONDS (design 4.9, 7.7.14). Takes a
 * `ProtectedSendError`, a server `TextFlowFailure` or a bare body.
 */
export function protectedRetryAfterMs(err: unknown): number | null {
  const cause = isProtectedSendError(err) ? err.failure : err;
  if (!isRecord(cause)) return null;
  if (cause.source !== undefined && cause.source !== "server") return null;
  const body =
    cause.source === undefined ? cause : isRecord(cause.body) ? cause.body : {};
  const type = cause.type ?? body.type ?? null;
  if (type !== null && type !== "InSlowmode") return null;
  const after = body.retry_after;
  if (typeof after !== "number" || !Number.isFinite(after) || after <= 0) {
    return null;
  }
  const ms = Math.ceil(type === "InSlowmode" ? after * 1000 : after);
  return ms <= RETRY_AFTER_MAX_MS ? ms : null;
}

/** Whole seconds, rounded up: never sooner than the server said. */
function retryNotice(
  err: unknown,
  tag: string,
  kind: "files_retry_later" | "downloads_used_up" = "files_retry_later",
): ProtectedErrorUi {
  const ms = protectedRetryAfterMs(err);
  return notice(kind, tag, ms === null ? null : Math.ceil(ms / 1000));
}

const isFileOp = (c: ProtectedErrorContext): boolean =>
  c.op === "upload" ||
  c.op === "download" ||
  (c.op === "send" && c.files === true);

/**
 * The native attachment errors, as they cross IPC. They are outside the text
 * plane on purpose: off a file op they stay on the fail-closed catch-all.
 */
const NATIVE_FILE_TAGS: readonly string[] = [
  "attachment_budget_exceeded",
  "attachment_scope_mismatch",
  "attachment_busy",
  "attachment_refetch_limit",
  "attachment_unavailable",
  "attachment_digest_mismatch",
];

/** A native error while a file moves; null leaves it to the general rules. */
function nativeFileRule(
  tag: unknown,
  c: ProtectedErrorContext,
): ProtectedErrorUi | null {
  if (typeof tag !== "string" || !NATIVE_FILE_TAGS.includes(tag)) return null;
  if (c.op === "download") {
    return notice(
      tag === "attachment_refetch_limit"
        ? "file_limit_today"
        : "file_load_failed",
      tag,
    );
  }
  return notice(
    tag === "attachment_budget_exceeded"
      ? "files_too_long"
      : "files_send_failed",
    tag,
  );
}

/**
 * The server answers that mean something else (or only mean something) while
 * a file moves; null leaves the error to the general rules.
 */
function serverFileRule(
  type: unknown,
  f: Fields,
  err: Fields,
  c: ProtectedErrorContext,
): ProtectedErrorUi | null {
  const down = c.op === "download";
  // The rate limiter's own 429 has no type.
  if (typeof type !== "string") {
    if (type !== null && type !== undefined) return null;
    return err.status === 429 || protectedRetryAfterMs(err) !== null
      ? retryNotice(err, "429")
      : null;
  }
  switch (type) {
    case "InSlowmode":
      // To a download only a day's limit answers this
      return retryNotice(
        err,
        type,
        down ? "downloads_used_up" : "files_retry_later",
      );
    case "MissingPermission":
      return c.op === "upload" && f.permission === "SendMessage"
        ? notice("files_not_permitted", type)
        : null;
    case "ProtTankFrozen":
      // A refused send keeps the general line: text can't go either.
      if (c.op === "send") return null;
      return notice(down ? "downloads_frozen" : "uploads_frozen", type);
    case "NotFound":
      // Any access miss is the same 404, so nothing here says which.
      return down ? notice("file_unavailable", type) : null;
    case "FileTooLarge":
      return c.op === "upload"
        ? notice("file_too_large", type, count(f.max))
        : null;
    case "FileTooSmall":
      return c.op === "upload" ? notice("file_empty", type) : null;
    default:
      return null;
  }
}

/** A notice per direction: an upload (or a send), a download. */
type FilePair = readonly [up: ProtectedNoticeKind, down: ProtectedNoticeKind];
type FileFailureRule =
  | FilePair
  | ((f: Fields, c: ProtectedErrorContext) => ProtectedErrorUi);

const FAILED: FilePair = ["files_send_failed", "file_load_failed"];

/**
 * The bridge's `ProtectedAttachmentError` codes. `Record`: a code added
 * there without a rule here fails tsc.
 */
const FILE_FAILURE_RULES: Record<
  ProtectedAttachmentFailureCode,
  FileFailureRule
> = {
  storage_full: ["storage_full", "file_load_failed"],
  share_full: ["storage_share_full", "file_load_failed"],
  frozen: ["uploads_frozen", "downloads_frozen"],
  not_found: ["files_send_failed", "file_unavailable"],
  rate_limited: (f, c) => {
    const ms = f.retryAfterMs;
    const known = typeof ms === "number" && ms > 0 && ms <= RETRY_AFTER_MAX_MS;
    return notice(
      f.daily === true && c.op === "download"
        ? "downloads_used_up"
        : "files_retry_later",
      "",
      known ? Math.ceil(ms / 1000) : null,
    );
  },
  feature_disabled: (f) =>
    notice(
      f.feature === "e2ee" ? "encryption_unavailable" : "files_unavailable",
      "",
    ),
  missing_permission: ["files_not_permitted", "file_load_failed"],
  resecuring: (f) =>
    notice(
      f.reason === "owner_device_lost" ? "owner_device_lost" : "resecuring",
      "",
    ),
  too_small: ["file_empty", "file_load_failed"],
  too_large: (f, c) =>
    c.op === "download"
      ? notice("file_load_failed", "")
      : notice("file_too_large", "", count(f.max)),
  blob_invalid: FAILED,
  not_authenticated: FAILED,
  server: FAILED,
  refused: FAILED,
  network: ["network_error", "network_error"],
  // Stopped by the user or by leaving; a download just stays where it was.
  aborted: (_f, c) =>
    c.op === "download" ? none("") : notice("upload_stopped", ""),
  not_available: ["files_not_on_device", "files_not_on_device"],
  budget_exceeded: ["files_too_long", "file_load_failed"],
  busy: FAILED,
  // The day's count, not an answer about the file: never "no longer there".
  refetch_limit: ["files_send_failed", "file_limit_today"],
  digest_mismatch: FAILED,
  wrong_state: FAILED,
  native: FAILED,
  // Nothing was asked of native or the server. A row shows the file state
  // `not_ready` instead of this line.
  not_ready: ["resecuring", "resecuring"],
};

/** `ProtectedAttachmentRefused`: nothing was read and nothing was sent. */
const FILE_REFUSED_NOTICES: Record<
  ProtectedAttachmentRefusedReason,
  ProtectedNoticeKind
> = {
  not_protected: "files_send_failed",
  flag_stripped: "flag_stripped",
  not_available: "files_not_on_device",
  too_many: "files_too_many",
  unverified: "unverified",
  flag_off: "files_unavailable",
  frozen: "uploads_frozen",
  not_seated: "not_seated",
  capacity: "capacity_device_cap",
  resecuring: "resecuring",
  not_permitted: "files_not_permitted",
};

/**
 * The bridge's two file errors, by name (across realms, as
 * `isProtectedSendError`); null for anything else. An unknown code or reason
 * is the direction's plain failure.
 */
function bridgeFileRule(
  err: Fields,
  c: ProtectedErrorContext,
): ProtectedErrorUi | null {
  const down = c.op === "download";
  const plain = notice(FAILED[down ? 1 : 0], "unknown");
  if (err.name === "ProtectedAttachmentRefused") {
    const reason = err.reason;
    return typeof reason === "string" && own(FILE_REFUSED_NOTICES, reason)
      ? notice(FILE_REFUSED_NOTICES[reason], reason)
      : plain;
  }
  if (err.name !== "ProtectedAttachmentError") return null;
  const f = isRecord(err.failure) ? err.failure : {};
  const code = f.code;
  if (typeof code !== "string" || !own(FILE_FAILURE_RULES, code)) return plain;
  const rule = FILE_FAILURE_RULES[code];
  return typeof rule === "function"
    ? withTag(rule(f, c), code)
    : notice(rule[down ? 1 : 0], code);
}

/** The bridge's client refusals of a send's file list. */
const FILE_CLIENT_REASONS: readonly unknown[] = [
  "invalid_files",
  "files_not_uploaded",
  "files_unknown",
];

/** The file rules over any accepted error shape; null = the general rules. */
function fileRule(
  err: Fields,
  ctx: ProtectedErrorContext,
): ProtectedErrorUi | null {
  if (ctx.op === "message") return null;
  const bridge = bridgeFileRule(err, ctx);
  if (bridge !== null) return bridge;
  if (
    ctx.op === "send" &&
    err.source === "client" &&
    FILE_CLIENT_REASONS.includes(err.reason)
  ) {
    return notice("files_send_failed", "client");
  }
  // The user stopped it and nothing was sent: there is nothing to report.
  if (
    ctx.op === "send" &&
    err.source === "client" &&
    err.reason === "send_stopped"
  ) {
    return none("client");
  }
  const server = err.source === "server" || err.source === undefined;
  if (server) {
    const body =
      err.source === undefined ? err : isRecord(err.body) ? err.body : {};
    const type = err.type ?? body.type;
    // Only a send with files needs `UploadFiles` (7.3), so it names files
    // even when the caller did not say the send had any.
    if (
      type === "MissingPermission" &&
      body.permission === "UploadFiles" &&
      (ctx.op === "send" || ctx.op === "upload")
    ) {
      return notice("files_not_permitted", type);
    }
    // A send that must wait says how long, with files or without: the flow
    // hands a 429 up only when the wait is too long to sit out.
    if (
      ctx.op === "send" &&
      err.status === 429 &&
      (type === "InSlowmode" || type === null || type === undefined)
    ) {
      return retryNotice(err, typeof type === "string" ? type : "429");
    }
    if (!isFileOp(ctx)) return null;
    const ui = serverFileRule(type, body, err, ctx);
    if (ui !== null) return ui;
  }
  if (!isFileOp(ctx)) return null;
  // A bare native error has no `source`.
  if (err.source === undefined) return nativeFileRule(err.type, ctx);
  return err.source === "native" && isRecord(err.error)
    ? nativeFileRule(err.error.type, ctx)
    : null;
}

/**
 * `TextFlowFailure.source === "client"` reasons that carry a notice of the
 * same name. S2 (audit LOW-3): the manager's own refusals, so the owner UI
 * names the cause instead of the catch-all; `client_outdated` is the S4
 * floor's refusal and reuses the step 3c notice.
 */
export const PROTECTED_CLIENT_REASONS = [
  "protect_failed",
  "maybe_unsent",
  "recovery_unavailable",
  "publish_in_flight",
  "history_hide_pending",
  "client_outdated",
  "invalid_reason",
  "create_predecessor_unknown",
  // S3: the bridge's own file failures
  "files_send_failed",
  "upload_stopped",
] as const satisfies readonly ProtectedNoticeKind[];

const isRecord = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const own = <T extends string>(
  table: Readonly<Record<T, unknown>>,
  k: string,
): k is T => Object.prototype.hasOwnProperty.call(table, k);

const isNativeTag = (t: unknown): t is NativeErrorTag =>
  typeof t === "string" && (NATIVE_ERROR_TAGS as readonly string[]).includes(t);

function withTag(ui: ProtectedErrorUi, tag: string): ProtectedErrorUi {
  return ui.tag === "" ? { ...ui, tag } : ui;
}

function mapNative(e: Fields, ctx: ProtectedErrorContext): ProtectedErrorUi {
  const tag = e.type;
  if (!isNativeTag(tag) || !own(NATIVE_RULES, tag)) return catchAll(ctx);
  if (ctx.op === "message") return onMessage(tag, e, ctx);
  return withTag(NATIVE_RULES[tag](e, ctx), tag);
}

function mapServer(
  type: unknown,
  f: Fields,
  ctx: ProtectedErrorContext,
): ProtectedErrorUi {
  if (typeof type !== "string" || !own(SERVER_RULES, type)) {
    return catchAll(ctx);
  }
  if (ctx.op === "message") return marker("error", type);
  return withTag(SERVER_RULES[type](f, ctx), type);
}

/**
 * Plan D17, total. Accepts a `TextFlowFailure`, a bare native error
 * (`{type: <snake_case tag>, ...}`) or a bare server error body
 * (`{type: <PascalCase type>, ...}`), and S3's `ProtectedAttachmentError` /
 * `ProtectedAttachmentRefused`. Anything else, any tag outside the
 * text plane (e.g. `busy`, `storage`) and any unlisted server type fails
 * closed: red `error` marker for `message`, `unverified` otherwise.
 */
export function protectedNoticeForError(
  err: unknown,
  ctx: ProtectedErrorContext,
): ProtectedErrorUi {
  if (!isRecord(err)) return catchAll(ctx);
  const file = fileRule(err, ctx);
  if (file !== null) return file;
  switch (err.source) {
    case "native":
      return isRecord(err.error) ? mapNative(err.error, ctx) : catchAll(ctx);
    case "server": {
      const body = isRecord(err.body) ? err.body : {};
      return mapServer(err.type ?? body.type, body, ctx);
    }
    case "transport":
      return ctx.op === "message"
        ? marker("error", "transport")
        : notice("network_error", "transport");
    case "client": {
      const reason = err.reason;
      // The channel waits for the owner's repair, as its shield says
      if (reason === "signer_removed" && ctx.op !== "message") {
        return notice("resecuring", "client");
      }
      if (
        ctx.op !== "message" &&
        typeof reason === "string" &&
        (PROTECTED_CLIENT_REASONS as readonly string[]).includes(reason)
      ) {
        return notice(reason as ProtectedNoticeKind, "client");
      }
      return catchAll(ctx);
    }
    case undefined:
      break;
    default:
      return catchAll(ctx);
  }
  if (typeof err.type !== "string") return catchAll(ctx);
  return isNativeTag(err.type)
    ? mapNative(err, ctx)
    : mapServer(err.type, err, ctx);
}

// ---------------------------------------------------------------------------
// S4 history: the walk's floor, owner failures, row notes (design 9.2, 9.3)
// ---------------------------------------------------------------------------

/**
 * How the `history_floor` timeline marker reads. `gray` and `before_join`
 * are quiet lines (`before_join` reuses the S1 "Sent before this device
 * joined." wording); `loud` names which of the three 9.2 notices to show.
 */
export type HistoryFloorNotice =
  | { tone: "gray"; loud: null }
  | { tone: "before_join"; loud: null }
  | {
      tone: "loud";
      loud: "history_invalid" | "history_anchor" | "history_conflict";
    };

/**
 * Where the history walk stopped, as the floor marker's tone. A stop this
 * build does not know (a newer shell) is loud: earlier history was not
 * loaded and that is never shown as an ordinary "before you joined" line.
 */
export function historyFloorNotice(stop: HistoryStop): HistoryFloorNotice {
  switch (stop) {
    case "hidden":
      return { tone: "gray", loud: null };
    case "missing":
    case "genesis":
      return { tone: "before_join", loud: null };
    case "invalid":
      return { tone: "loud", loud: "history_invalid" };
    case "anchor_mismatch":
    case "unanchored":
      return { tone: "loud", loud: "history_anchor" };
    case "conflict":
      return { tone: "loud", loud: "history_conflict" };
    default: {
      const _x: never = stop;
      return { tone: "loud", loud: "history_invalid" };
    }
  }
}

/** The owner's S4 history failures (design 9.2 "S4" owner rows). */
export type HistoryOwnerNoticeKind =
  | "protect_busy"
  | "wipe_refused"
  | "clock_behind"
  | "history_mismatch"
  | "history_too_large";

/**
 * Where an owner history failure shows. `protect_busy` (five
 * `ProtectHistoryMoved` in a row), `wipe_refused` (a plain
 * `InvalidOperation` on the wipe route: a legal hold, or not the owner) and
 * `clock_behind` (`seat_list_invalid{reason: future_boundary}`) answer an
 * action in the channel's protected settings, so they are inline errors
 * there. The other two come from background link work and are toasts. A
 * kind this build does not know stays an inline error: never a toast it has
 * no copy for, never nothing.
 */
export function historyOwnerNotice(
  kind: HistoryOwnerNoticeKind,
): ProtectedToastKind | "inline" {
  switch (kind) {
    case "protect_busy":
    case "wipe_refused":
    case "clock_behind":
      return "inline";
    case "history_mismatch":
      return "history_mismatch";
    case "history_too_large":
      return "history_too_large";
    default: {
      const _x: never = kind;
      return "inline";
    }
  }
}

/** A note under a decrypted row, in display order. */
export type RowNote =
  | "sender_unverified"
  | "sender_unverified_history"
  | "timing_unverified"
  | "below_boundary";

/**
 * The notes a decrypted row carries, in display order.
 *
 * - The sender note shows unless `sender_verified` is literally true. It is
 *   the "(history)" variant when the row's epoch came from this session's
 *   history walk (`fromHistory`) or native says `timing_unverified`; a live
 *   unverified sender keeps the S1 note. Native reports no provenance, so
 *   this is the closest the bridge can tell.
 * - `timing_unverified`: only a literal true (an older shell sends no key).
 * - `below_boundary`: an encrypted row listed at or below the boundary.
 */
export function rowNotes(
  d: { sender_verified: boolean; timing_unverified: boolean },
  ctx: { belowBoundary: boolean; fromHistory: boolean },
): RowNote[] {
  const notes: RowNote[] = [];
  const timing = d.timing_unverified === true;
  if (d.sender_verified !== true) {
    notes.push(
      ctx.fromHistory === true || timing
        ? "sender_unverified_history"
        : "sender_unverified",
    );
  }
  if (timing) notes.push("timing_unverified");
  if (ctx.belowBoundary === true) notes.push("below_boundary");
  return notes;
}

// ---------------------------------------------------------------------------
// Prot tank stage (S5b BR3, contracts 22.1 item 3)
// ---------------------------------------------------------------------------

/**
 * Whether `err` is the server's `ProtTankFrozen` refusal: a
 * `ProtectedSendError` wrapping it, a server `TextFlowFailure`
 * (`type`, else `body.type`) or a bare server body. A native or transport
 * failure never is.
 */
export function isProtTankFrozenRefusal(err: unknown): boolean {
  const cause = isProtectedSendError(err) ? err.failure : err;
  if (!isRecord(cause)) return false;
  if (cause.source !== undefined && cause.source !== "server") return false;
  const body = isRecord(cause.body) ? cause.body : {};
  return (cause.type ?? body.type) === "ProtTankFrozen";
}

/**
 * A `ProtTankFrozen` refusal held until the next tank read (22.1 item 3:
 * with no fresh summary the shield would stay green on a frozen channel).
 */
export interface ProtTankRefusalLatch {
  /**
   * `client.protTanks.get(channelId)` when the refusal landed (null when
   * absent). Any later read or `ProtTankUpdate` stores a new object, which
   * ends the latch.
   */
  summary: unknown;
  /** When the refusal landed. */
  atMs: number;
}

/**
 * Upper bound of a latch: a `NotFound` re-read changes nothing observable,
 * so the latch also ends after one tank poll period (`ProtBanner`, 5 min).
 * The next refused send latches again; the server refuses either way.
 */
export const PROT_TANK_REFUSAL_LATCH_MS = 5 * 60_000;

/** Whether `latch` still holds for the summary now stored. */
export function protTankRefusalLatched(
  latch: ProtTankRefusalLatch | null | undefined,
  summary: unknown,
  nowMs: number,
): boolean {
  if (!latch || latch.summary !== (summary ?? null)) return false;
  // A clock that went backwards reads as age 0 (still latched).
  return Math.max(0, nowMs - latch.atMs) < PROT_TANK_REFUSAL_LATCH_MS;
}

/** Milliseconds until a holding latch ends, or null when none holds. */
export function protTankRefusalRecheckInMs(
  latch: ProtTankRefusalLatch | null | undefined,
  summary: unknown,
  nowMs: number,
): number | null {
  if (!latch || !protTankRefusalLatched(latch, summary, nowMs)) return null;
  return Math.max(1, latch.atMs + PROT_TANK_REFUSAL_LATCH_MS - nowMs);
}

/**
 * The `tankStage` shield input: the stored summary's stage (null without
 * a tank), or `Frozen` while a refusal latch holds. A stored stopped stage
 * always wins (its notice is more specific).
 */
export function effectiveTankStage(
  summary: { stage: ProtTankStage } | null | undefined,
  latch: ProtTankRefusalLatch | null | undefined,
  nowMs: number,
): ProtTankStage | null {
  const stored = summary?.stage ?? null;
  if (has(PROT_TANK_STOPPED_STAGES, stored)) return stored;
  return protTankRefusalLatched(latch, summary, nowMs) ? "Frozen" : stored;
}

// ---------------------------------------------------------------------------
// Hidden actions (plan D11, D9c)
// ---------------------------------------------------------------------------

/** Hidden on protected or pinned channels. */
export const PROTECTED_HIDDEN_ACTIONS = [
  "edit",
  "forward",
  "publish",
  "create_thread",
  "report",
  "poll",
  "schedule",
  "roll",
  "softres",
  "game_lookup",
  "webhooks",
  "slash_commands",
  "stickers",
  "gif",
  "dice",
  "attachments",
  "camera",
  "voice_message",
  "disappearing_timer",
  "timelock",
  "channel_type_toggles",
] as const;

/** Kept: they act on real ids or stay inside the ciphertext. */
export const PROTECTED_KEPT_ACTIONS = [
  "reply",
  "react",
  "pin",
  "delete",
  "copy",
  "mark_unread",
] as const;

export type ProtectedAction =
  | (typeof PROTECTED_HIDDEN_ACTIONS)[number]
  | (typeof PROTECTED_KEPT_ACTIONS)[number];

/** The hidden actions a caller's own policy may open (S3: files only). */
export interface ProtectedActionAllowance {
  /** `canAttach(...).ok` (`protectedAttachmentPolicy.ts`), computed now. */
  attachments?: boolean;
}

/**
 * Whether `action` is hidden. On a protected or pinned channel only the
 * kept list is allowed; an unrecognised action (untyped caller) is hidden.
 *
 * S3: `attachments` is the one hidden action `allow` opens, and only with a
 * literal true. A caller that passes nothing (row menus, settings) keeps it
 * hidden. Camera, voice message, GIF and the rest put plaintext on the
 * server or are not carried by the envelope: never opened here.
 *
 * Composer: `protectedActionsBlocked(protectedChannel(), action,
 * { attachments: canAttach({...}).ok })`, the same answer for the button,
 * paste, drop and the folder pick. Call `canAttach` without `files` for the
 * control (so a full draft keeps it) and with the whole list before adding
 * or sending; its refusal's text is `attachRefusalCopy(decision)`.
 */
export function protectedActionsBlocked(
  isProtectedOrPinned: boolean,
  action: ProtectedAction,
  allow: ProtectedActionAllowance = {},
): boolean {
  if (isProtectedOrPinned !== true) return false;
  if (action === "attachments" && allow.attachments === true) return false;
  return !(PROTECTED_KEPT_ACTIONS as readonly string[]).includes(action);
}
