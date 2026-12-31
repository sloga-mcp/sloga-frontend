/**
 * Protected channels: the text-plane manager (W4 lane B1, plan 4.3).
 *
 * `ProtectedTextManager` drives every S1 flow of design 6.3 for the text
 * plane, separate from the call session: a channel registry, a FIFO lane per
 * channel (every native mutation of a channel's groups runs in it, in
 * order), start/dispose, envelope processing, admission, removal, update
 * cadence, commit-outcome recovery (D20), gap refetch, successor and genesis
 * create (D21), own-device pins (D18), the seat-list verify answers (D24),
 * the start-time first-sight verify of unopened channels (D26) and the
 * start-time resolution of orphaned protected sends (D10, RC NEW-6).
 *
 * It owns no UI: it publishes `onView` / `onMessageView` / `onTimelineMarker`
 * and the bridge (B5) maps them into ReactiveMaps. The owner flows (B2) and
 * message flows (B4) arrive injected as `deps` and drive the manager back
 * through the narrow `GroupOps` surface; this file never imports the flows
 * (S4: only B4's three pure row helpers, `newWalkBatch`, `plainRowInput` and
 * `redecide`).
 *
 * S4 history (W4 lane L2m; design 3.14.6 to 3.14.8, 8.3 "S4", 8.5): the
 * committer's, the successor creator's and the other members' link PUTs,
 * the owner's contest check, the walk behind `HistoryOps.requestWalk`, the
 * history policy callback and the backup refresh count.
 *
 * The server's `history_setting` advert (`port.historySetting()`) gates the
 * WRITES and new activity only (R-W4-31): no link PUT or GET, no walk, no
 * history owner call, no own Update for a setting change and no backup
 * refresh request while it is not true. It never gates the read side: the
 * history policy callback and the row decisions follow the owner-signed
 * state native verified, whatever the advert says, so a reveal is withdrawn
 * and a cached plain row is decided again also while the advert reads off
 * (it reads off after a failed fetch). The advert itself reports nothing:
 * only a native state read does.
 *
 * Rules held everywhere:
 * - Native is authoritative. Nothing here makes a state more trusted; server
 *   answers can only make the manager retry, refetch, refuse or rejoin.
 * - An outcome that is unknown (transport, 5xx, lost response) is never read
 *   as refused or absent (policy A3 decides; this file runs the effects).
 * - Never ack a `text-synth:` id; ack only after durable processing or for
 *   a verdict the policy marks ackable. `toWireEnvelope` before `_process`.
 * - `groupError` never records a message-level tag or `busy`.
 * - Logs carry ids and error tags only (D16), never text, ciphertext or keys.
 * - S7 C9: a native `protector` refusal never reaches a flow. Every text
 *   command, the owner and message flows' included, passes the protector
 *   gate (`#gatedInvoke`, policy `protectorGateStep`); a refused command is
 *   held and re-issued after the back-off, so it is never read as a
 *   failure, a leave or a wipe.
 *
 * Lane rule (no deadlock): a task running in a channel's lane never awaits
 * another task of the same lane. Long waits (submit retries, join windows,
 * staggers) run OUTSIDE the lane and enqueue each native step.
 *
 * Pure module: type-only imports from A1 / e2ee, runtime imports from the
 * pure A3 / A4 / A5 modules. No Solid, livekit, lingui or SDK.
 */
import type {
  MlsClaimedKeyPackage,
  MlsJoinRequest,
  MlsMemberDevice,
  MlsPublishKeyPackages,
  MlsRemovedReason,
} from "./e2ee";
import {
  buildAnswer,
  catchUpDuty,
  classifyLinkPut,
  linkPutPath,
  memberDuty,
} from "./protectedHistoryLinkPolicy.ts";
import {
  type ProbeSource,
  type WalkEnd,
  type WalkPorts,
  type WalkResult,
  isMissingCommandError,
  keepNewest,
  runWalk,
} from "./protectedHistoryWalk.ts";
import { TEXT_PROTOCOL } from "./protectedPlatform.ts";
import { validReason } from "./protectedRemovalReasonPolicy.ts";
import {
  isSynthTextEnvelopeId,
  removedReason,
  TEXT_SYNTH_ID_PREFIX,
  textEnvelopeFromCommitInfo,
  toWireEnvelope,
} from "./protectedRouter.ts";
import { nativeHistoryInput, ulidTimeMs } from "./protectedRowPolicy.ts";
import {
  type ForcedLeaves,
  type UnknownOwner,
  CLAIM_TARGETS_MAX,
  ClaimBudget,
  RequestPacer,
  forcedLeave,
  forcedLeaveJoined,
  forcedLeaveRetry,
  parseForcedLeaves,
  rejoinStep,
  snapshotWork,
} from "./protectedServerPolicy.ts";
import type { ServerSnapshot } from "./protectedServerTypes.ts";
import { KeyedQueue } from "./protectedServers.ts";
import {
  type HistoryOwnerNoticeKind,
  type ShieldServerFlags,
  computeShieldState,
  explainShield,
  historyFloorNotice,
  historyOwnerNotice,
  SHIELD_LOUD_GROUP_ERRORS,
  SHIELD_LOUD_SEAT_LIST_ERRORS,
  shieldInputsFromView,
} from "./protectedShield.ts";
import { TextIdIndex, textGroupId } from "./protectedTextIds.ts";
import {
  type HeldInDoubt,
  type RowOps,
  type WalkAnswer,
  type WalkBatch,
  blobListKey,
  hasStoredSend,
  newWalkBatch,
  parseStoredBlobIds,
  plainRowInput,
  protectedFileStates,
  redecide,
  viewAskedAt,
  withFiles,
} from "./protectedTextMessages.ts";
import {
  type LeafMissingBinding,
  type PinOutcome,
  type ProtectorAnswer,
  type ProtectorGate,
  type RefusalPace,
  type RefusalPaceEntry,
  type SendAction,
  type SendContext,
  type SendTrigger,
  type StoredJoinRequest,
  type StoredWelcome,
  type SubmitAction,
  type SubmitContext,
  type TextEnvelopeVerdict,
  type WelcomeRefusal,
  ADMIT_REFUSED_CAP,
  admitRefusalKey,
  admitHasRoom,
  admitRefusedByNative,
  classifySendAnswer,
  classifySubmit,
  classifyTextEnvelopeError,
  coalescedRefreshReason,
  commitPage,
  errorTypeOf,
  holdsCurrentGroup,
  isCatchUpDesync,
  isProtectorError,
  JOIN_RETRIES,
  joinEventResetAllowed,
  joinIntentHeldByOwnerChange,
  joinRebroadcastDelayMs,
  joinRefusal,
  leafMissingApplies,
  leafMissingSigner,
  leafMissingSpent,
  leafStaggerMs,
  mergeRefusalPaceEntry,
  olderStageOutcome,
  ownAddedEntry,
  parkedReplay,
  parseCommitInfo,
  parseRefusalPaces,
  pinFailureOutcome,
  pinRetryAllowed,
  pinRetryKey,
  PROTECTOR_GATE_OPEN,
  protectorGateAfter,
  protectorGateStep,
  publishBackoffMs,
  REFRESH_INTERVAL_MS,
  REFUSAL_PACE_ENTRIES_MAX,
  refusalPaceAfterGrant,
  refusalRetryable,
  retryAfterMs,
  STORED_ADMIT_REASONS,
  storedJoinRequests,
  WELCOME_FETCH_AFTER_MS,
  welcomeFetchStep,
  welcomeParkedFor,
  welcomePending,
  welcomeRefusalOf,
  welcomeRefusalRejoin,
  wonErrorCounts,
} from "./protectedTextPolicy.ts";
import type {
  CancelPendingSeatsResult,
  GroupOps,
  HistoryEpochRef,
  HistoryLinkBuilt,
  HistoryLinkWire,
  HistoryStop,
  ManagerState,
  NativeError,
  NativeErrorTag,
  OwnerDeviceNotice,
  PendingSeats,
  ProtectedChannelView,
  ProtectedMarkerKind,
  ProtectedMessageRow,
  ProtectedMessageView,
  ProtectedRecoveryPort,
  ProtectedRecoveryView,
  ProtectedSeatsResponse,
  ProtectedSendFiles,
  ProtectedSendOptions,
  ProtectedSendOutcome,
  ProtectedTextGroupResponse,
  ProtectedTextManagerApi,
  ProtectedTextManagerCallbacks,
  ProtectedTextManagerDeps,
  ProtectedTextPort,
  RecoveryNotice,
  RecoveryOwnDevice,
  RecoveryResult,
  RecoveryReviewer,
  RecoverySettled,
  RemoveDevicesOptions,
  SignedAuthority,
  TextApiMethod,
  TextApiResponse,
  TextChannelState,
  TextCommand,
  TextCommandArgs,
  TextCommandResult,
  TextCommitInfo,
  TextCreateGroupBody,
  TextEnvelope,
  TextFlowFailure,
  TextGroupCreated,
  TextJoinIntentBody,
  TextLogIds,
  TextProcessOutcome,
  TextRefreshReason,
  TextSubmitCommitPayload,
  TextWireEnvelope,
  ViewErrorTag,
} from "./protectedTextTypes";
import { NATIVE_ERROR_TAGS } from "./protectedTextTypes.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** D26: first-sight verifies of unopened channels, spacing and rate. */
export const FIRST_SIGHT_STAGGER_MS = 500;
export const FIRST_SIGHT_PER_MINUTE = 20;
/** Requests `readGroupOnly` makes for one channel before it gives up. */
export const GROUP_READ_TRIES = 4;
/** The wait before the second one; it doubles from there. */
export const GROUP_READ_RETRY_MS = 5_000;

/**
 * Binding note (W4b addendum): a FIRST-submit 403 on a commit refetch is
 * never a desync (policy retries it), so it must not retry forever. After
 * this many consecutive 403s the commit is PARKED (its native stage is kept,
 * its outcome stays unknown) and resumed on the next D8 refresh.
 */
export const REFETCH_403_PARK_BUDGET = 3;

/** Retries of a held envelope (`hold` verdict) before it is left unacked. */
export const HOLD_RETRY_BUDGET = 5;

/** Gap-refetch pages per catch-up call. */
export const CATCH_UP_ROUND_BUDGET = 16;

/** Retries of `POST /mls/groups` after a 429/5xx/transport answer. */
export const CREATE_RETRY_BUDGET = 8;

/**
 * 429 answers to one join KeyPackage `PUT /mls/key_packages` waited out
 * before that join attempt counts as failed (then a fresh `_join`).
 */
export const KEY_PACKAGE_PUT_429_BUDGET = 5;

/**
 * Reads of the stored row after a plain 2xx `Won` before the commit is
 * parked (stage kept, `_commit_won` not called) until the next refresh.
 */
export const WON_ROW_READ_BUDGET = 8;

/** Orphan confirm retries (confirm_later) before it waits for next start. */
export const ORPHAN_CONFIRM_BUDGET = 5;

/** `limit` of the orphan confirm query; passed to the policy as pageLimit. */
export const CONFIRM_PAGE_LIMIT = 100;

/** D10 storage key prefix of a stored protected send. */
export const PROTECTED_SEND_KEY_PREFIX = "protected-send:";

/**
 * W4d N1: storage key prefix (`<prefix><userId>:<groupId>`) of the FULL
 * submit body (commit, welcome, added/removed declarations) of this
 * device's staged own commit, written before the POST and dropped once
 * the stage is resolved. Handshake bytes only, never message plaintext.
 */
export const PROTECTED_STAGE_KEY_PREFIX = "protected-stage:";

/**
 * FXT M1: storage key prefix (`<prefix><userId>:<channelId>`) of the users
 * a recovery PUT was refused for (`SeatListNamesRemovedUsers.users`), keyed
 * to the served list version the refused bytes were signed over. Ids only.
 */
export const PROTECTED_RECOVERY_REFUSED_KEY_PREFIX =
  "protected-recovery-refused:";

/**
 * Storage key prefix (`<prefix><userId>:<channelId>`) of the open groups
 * whose lost mark names this device and which it has answered: `replaced`,
 * where it had no place and made a replacement; `published`, where it has
 * its place and published its keys.
 */
export const PROTECTED_REPLACED_KEY_PREFIX = "protected-replaced:";

/** The first pause before a pending recovery is read back again. */
export const RECOVERY_WATCH_START_MS = 5_000;
/** The longest one; the pauses double up to it. */
export const RECOVERY_WATCH_MAX_MS = 15 * 60_000;
/** Definite refusals about the group held, which are asked about again. */
const RECOVERY_SLOW_REFUSALS: readonly ViewErrorTag[] = [
  "channel_mismatch",
  "seat_list_behind",
];
/**
 * The groups this device creates by itself for one channel in a session, and
 * the key publications it tries for one, failed ones included: a server that
 * names a new open group each time gets no further answers.
 */
export const REPLACED_GROUPS_MAX = 3;

/**
 * S4 (B6): storage key prefix (`<prefix><userId>:<channelId>`) of the
 * `history` line an owner device saw the channel's current epoch begin
 * under: `{ g: group id, s: "visible" | "hidden" }`. It outlives a restart,
 * so a setting change that landed just before one is still followed by
 * this device's Update. Ids and the setting only; written when either
 * changes. Deleted by `forgetChannel` (one channel) and by
 * `forgetHistoryLines` (every channel of this user, for a sign-out).
 */
export const PROTECTED_HISTORY_EPOCH_KEY_PREFIX = "protected-history-epoch:";

/**
 * FXP F-L6 (M1a): storage key prefix (`<prefix><userId>:<channelId>`) of
 * the pace of refused-Welcome rejoins per (group, refused device), so a
 * reload or a manager rebuild never restarts it. Ids and times only.
 */
export const PROTECTED_REFUSAL_PACE_KEY_PREFIX =
  "protected-welcome-refusal-pace:";

/**
 * Storage key prefix (`<prefix><userId>:<channelId>`) of how often a channel
 * made this device leave and join again, so neither a reload nor a manager
 * rebuild starts the count over. Counts and times only.
 */
export const PROTECTED_FORCED_LEAVE_KEY_PREFIX = "protected-forced-leaves:";
/**
 * Since when a channel's owner device is not known here:
 * `protected-owner-unknown:<user>:<channel>`. Kept, or every restart would
 * begin the wait before the confirmation again.
 */
export const PROTECTED_OWNER_UNKNOWN_KEY_PREFIX = "protected-owner-unknown:";

/** How soon, and at last how often, a first list's server is asked about. */
export const SERVER_KNOWN_ASK_MS = 1_000;
export const SERVER_KNOWN_ASK_MAX_MS = 10_000;

/** Join requests that arrive within this long are served together. */
export const ADMIT_COLLECT_MS = 250;

/** Between two channels of one place in a server's queue. */
export const SERVER_PASS_GAP_MS = 750;

/** After news about a server's owner devices, its channels are read again. */
export const SERVER_REREAD_COALESCE_MS = 250;

/**
 * FXP F-L6 (MJ-1): the e2ee bridge caches the own-device listing this long
 * (`#protectedOwnListing`) and serves the cached one when a refresh fails;
 * an entry older than this was served after a failed fetch.
 */
const OWN_LISTING_FRESH_MS = 60_000;

/**
 * FXP F-L6 (m-b, MJ-1): the refreshes on which a refused Welcome's join
 * block may lift (every grant paced by the persisted window): an open, the
 * user's `retryNow`, a commit and a `ProtectedChannelChanged`.
 */
const REFUSAL_GRANT_REASONS: readonly TextRefreshReason[] = [
  "open",
  "manual",
  "commit",
  "event",
];

/**
 * F-L13: after this device's join intent went out (or its stored intent was
 * first seen), a member may be admitting it for this long. A join run sends
 * no intent of its own meanwhile (`joinIntentHeld`): an intent created
 * after the Add of this device lands reads as a rejoin, members evict the
 * fresh leaf citing it, and native poisons the group on this device.
 */
export const JOIN_ADMIT_WINDOW_MS = 60_000;

/** Times native is asked for the state before a message POST. */
export const POST_READ_TRIES = 5;

/** How often native, never the server, is asked again while sends wait. */
export const SEND_WAIT_READ_MS = 60_000;

/** The most a send waits for the removals of the list it waited for. */
export const REMOVAL_WAIT_MS = 120_000;

/** Decrypted views remembered for cache-restore re-requests. */
const VIEW_CACHE_MAX = 5_000;

/** Envelope ids remembered as processed (dedup). */
const SEEN_MAX = 4_096;

/**
 * Tags that describe ONE message (or a sign/encrypt-only refusal), never the
 * channel. Binding note: never recorded as `groupError` (design 9.1:
 * message-level errors never change the shield). Unexpected from `_process`;
 * the envelope is held and logged.
 */
export const MESSAGE_LEVEL_TAGS: readonly NativeErrorTag[] = [
  "unknown_epoch",
  "unknown_sender",
  "removed_sender",
  "replay",
  "malformed_text_payload",
  "update_required",
  "not_seated",
  "seat_list_behind",
  "handover_target_invalid",
];

/**
 * W4d X#1: loud poisoned-path `groupError` tags are STICKY per group. They
 * are the design 9.1 step-3 `groupError` list (the commit-AD pre-check and
 * the step-6 commit checks of 3.12.3), which carries `seat_list_rollback`
 * since S2 (the same AD pre-check). A benign tag (`mls_poisoned_epoch`
 * from the next envelope of the poisoned group, a dropped duplicate) never
 * overwrites one and a processed `duplicate` / `commit_applied` never
 * clears one; only joining a HIGHER generation of the channel does (a
 * `welcome_joined` into the successor, or this device's own successor
 * create accepted by the server, D21). `owner_changed` is not sticky: it
 * has its own defined reset (the D15 owner-change confirm), and native's
 * `owner_changed` verdict keeps step 3 loud until then.
 */
export const STICKY_GROUP_ERRORS: readonly NativeErrorTag[] =
  SHIELD_LOUD_GROUP_ERRORS.filter((t) => t !== "owner_changed");

/**
 * S2 (g): `ProtectedChannelChanged` events for one channel inside this
 * window cost ONE refresh (a seat PUT emits seats and text_group changes
 * back to back).
 */
export const CHANNEL_CHANGED_COALESCE_MS = 250;

/**
 * Re-sends (and re-reads) of the recovery seat list after a 429 / 5xx /
 * transport, per `recoverOwnership` call. Past it the call rejects and the
 * stored list stays for the next call (FX-R, 4.9).
 */
export const RECOVERY_PUT_RETRY_BUDGET = 8;

/**
 * W4d X#3: re-GETs of `.../seats` when the snapshot under verify is older
 * than the held group epoch and native answers `seat_list_rollback` (the
 * snapshot is stale, never a rollback). Past this the answer is dropped.
 */
export const STALE_SEATS_REFETCH_BUDGET = 2;

/** S4: `limit` of a history link page for the walk (the server's maximum). */
export const HISTORY_LINK_PAGE = 200;

/**
 * S4: `limit` when one holder's candidates are wanted. The server's minimum;
 * it never splits an epoch, so the newest holder below `before` is whole.
 */
export const HISTORY_LINK_PAGE_ONE = 5;

/**
 * A walk can end where no link is stored yet: the member who writes it waits
 * its turn, or is offline. The server announces no stored link, so an open
 * channel asks for it again after these waits, then every
 * `LINK_ASK_SLOW_MS`, and also when it is opened or its history changes.
 */
export const LINK_ASK_MS: readonly number[] = [
  2_000,
  5_000,
  15_000,
  60_000,
  4 * 60_000,
];

/** From then on, as long as the channel is open: 10 to 14.5 minutes. */
export const LINK_ASK_SLOW_MS = 10 * 60_000;

/** Between two such asks when the channel is opened again and again. */
export const LINK_ASK_GAP_MS = 15_000;

/** A changed history reaches every device at once: they ask within this time. */
export const LINK_ASK_SPREAD_MS = 5_000;

/** S4 owner contest check: the newest holders with stored links it opens. */
export const OWNER_CHECK_HOLDERS = 5;

/**
 * S4 (design 8.5 "Refresh"): new epoch rows (imported by a walk, or a
 * processed commit or Welcome) between two backup refresh requests.
 */
export const BACKUP_REFRESH_EPOCHS = 20;

/** S4: stored commit rows asked for at once while a walk goes down. */
const WALK_COMMIT_WINDOW = 8;

/**
 * S4: stored commit rows kept per channel, so that a walk made again does not
 * ask for them again. A little more than the 2,000 holders of one walk.
 */
const WALK_COMMITS_KEPT = 2_100;

/**
 * S4: a walk made for one more row (`#walkForAuthor`) that brought nothing:
 * the next one waits this long, twice as long each time, up to the maximum.
 */
export const PROOF_WALK_WAIT_MS = 15_000;
export const PROOF_WALK_WAIT_MAX_MS = 10 * 60_000;

/**
 * S4: how long a walk waits out a 429 of the server. Told to wait longer, it
 * ends and is taken up later: the rows and other walks wait for it meanwhile.
 */
export const WALK_LIMITED_WAIT_MAX_MS = 15_000;

/**
 * Markers of a row native stopped at for want of its key, before any check
 * that only a live message gets.
 */
const NO_KEY_MARKERS: readonly ProtectedMarkerKind[] = [
  "sent_before_join",
  "unknown_key",
  "decrypt_failed",
];

/** S4: walks of other requests one walk request sits out before it defers. */
const WALK_JOIN_ROUNDS = 8;

/** S4: epochs remembered as imported by this session's walks. */
const WALKED_MAX = 20_000;

/** S4 (A4): groups of one channel whose `oldest_held` is remembered. */
const OLDEST_HELD_MAX = 16;

/**
 * S4 (R-W4-41): own Updates one session starts for one
 * `group:epoch:setting` of a channel: the first and two retries, each on a
 * later state read.
 */
export const HISTORY_UPDATE_TRIES = 3;

/** S4 (R-W4-41): states of one channel whose own Updates are counted. */
const HISTORY_UPDATE_STATES_MAX = 64;

/**
 * The slow calls of `#freeFirstGroup` are spread over this long, by channel:
 * an owner of many does not ask for all of them at once.
 */
export const FREE_FIRST_GROUP_SPREAD_MS = 2 * 60_000;

/** Calls of `#freeFirstGroup` per group before it slows down. */
export const FREE_FIRST_GROUP_TRIES = 3;

/** Between two of its calls from then on, while there is no answer. */
export const FREE_FIRST_GROUP_SLOW_MS = 15 * 60_000;

/** Own Updates one `landHiddenHistory` starts before it gives up. */
export const HIDDEN_HISTORY_TRIES = 3;

/** The longest it takes, whatever the server or another commit does. */
export const HIDDEN_HISTORY_WAIT_MS = 30_000;

/** Between two looks at a group another commit flow is busy with. */
const HIDDEN_HISTORY_BUSY_MS = 500;

/**
 * S4 (design 9.2 "S4"): the owner flow's client reasons that L1s
 * `historyOwnerNotice` places (today: inline in the settings page).
 */
const OWNER_HISTORY_REASONS: readonly HistoryOwnerNoticeKind[] = [
  "protect_busy",
  "wipe_refused",
  "clock_behind",
];

// ---------------------------------------------------------------------------
// Optional bridge extensions (B5 supplies them; read by feature detection)
// ---------------------------------------------------------------------------

/**
 * Port extras the manager needs for the D10 orphan scan. A1's port has no
 * key enumeration and no view of the Draft outbox, so B5 adds these to the
 * port object it passes. Without `storeKeys` the orphan scan cannot run and
 * the manager logs an error at start.
 */
export interface ProtectedTextPortExtensions {
  /** Every stored key starting with `prefix` (localStorage scan). */
  storeKeys(prefix: string): string[];
  /** Outbox keys owned by a live Draft outbox entry (never orphans). */
  liveOutboxKeys(): ReadonlySet<string>;
}

/**
 * Callback extras (optional): D12 replenish after this device's Welcome;
 * S2 (h) every group id native or the server reported for a channel, so
 * the bridge's routing index holds it before any join or process for it
 * (called only after the manager's own index accepted it).
 */
export interface ProtectedTextManagerExtraCallbacks {
  onWelcomeJoined(channelId: string, groupId: string): void;
  onGroupReported(channelId: string, groupId: string, generation: number): void;
  /** The channel's `history_floor` marker stands no more: earlier rows opened. */
  onHistoryFloorGone(channelId: string): void;
}

/**
 * S4 deps the bridge may pass beside `ProtectedTextManagerDeps` (read by
 * feature detection). `pinHistory`: the local pin's history record, null
 * when none. `preHistoryState`: the SDK's conflict and wipe latches of the
 * channel's pre-protect rows; without it they are unknown, so every row
 * without `encrypted` stays red (R-W4-26).
 */
export interface ProtectedTextHistoryDeps {
  pinHistory(channelId: string): { boundary: string; wiped: boolean } | null;
  preHistoryState(channelId: string): { conflicted: boolean; wiped: boolean };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

function is4xx(status: number): boolean {
  return status >= 400 && status < 500;
}

const FAILURE_SOURCES = ["native", "server", "transport", "client"];

function isFlowFailure(e: unknown): e is TextFlowFailure {
  return (
    isRecord(e) &&
    typeof e.source === "string" &&
    FAILURE_SOURCES.includes(e.source)
  );
}

/** The typed native error inside `err` (raw or wrapped), or null. */
function nativeErrorOf(err: unknown): NativeError | null {
  if (!isRecord(err)) return null;
  if (err.source === "native") return nativeErrorOf(err.error);
  return typeof err.type === "string" ? (err as unknown as NativeError) : null;
}

/**
 * What ends a stage of an older group without the server's word on it, once
 * it is seen again (`#settleOlderStage`).
 */
type OlderStageEnd = "won_refused" | "group_refused";

/** At least this long after it was first seen. */
const OLDER_STAGE_END_MS = 5_000;

/** The view tag of an error: a known native tag, else "unknown". */
function viewTagOf(err: unknown): ViewErrorTag {
  const t = nativeErrorOf(err)?.type;
  return typeof t === "string" &&
    (NATIVE_ERROR_TAGS as readonly string[]).includes(t)
    ? (t as NativeErrorTag)
    : "unknown";
}

function clientFailure(reason: string): TextFlowFailure {
  return { source: "client", reason };
}

/** One device's place in one group, as a claim names it. */
function claimKey(r: {
  group_id: string;
  user_id: string;
  device_id: string;
}): string {
  return `${r.group_id}:${r.user_id}:${r.device_id}`;
}

/**
 * S7 C9: `port` with only `invoke` replaced, for the owner and message
 * flows, so their commands (the per-message decrypt included) pass the
 * manager's protector gate. The recovery commands have an `invoke` of their
 * own, replaced the same way. Every other member, the optional extensions
 * included, is read from `port` itself and called on it.
 */
function withInvoke(
  port: ProtectedTextPort,
  invoke: ProtectedTextPort["invoke"],
  gate: <T>(cmd: string, call: () => Promise<T>) => Promise<T>,
): ProtectedTextPort {
  const base = port.recovery;
  const recovery: ProtectedRecoveryPort | undefined =
    base === undefined
      ? undefined
      : {
          invoke: (cmd, args) => gate(cmd, () => base.invoke(cmd, args)),
          cancel: () => base.cancel(),
          offered: () => base.offered(),
          ask: () => base.ask(),
          advertised: () => base.advertised(),
          sessionId: () => base.sessionId(),
          publishKeys: () => base.publishKeys(),
        };
  return new Proxy(port, {
    get(target, prop) {
      if (prop === "invoke") return invoke;
      if (prop === "recovery") return recovery;
      const v: unknown = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The rows of this account's listing the owner's screens need. */
function ownDevicesOf(listing: readonly unknown[]): RecoveryOwnDevice[] | null {
  const out: RecoveryOwnDevice[] = [];
  for (const row of listing) {
    // One unreadable row could be the very device that is asked about.
    if (!isRecord(row) || !str(row.device_id)) return null;
    out.push({
      deviceId: row.device_id,
      name:
        str(row.session_name) && row.session_name !== ""
          ? row.session_name
          : null,
      ...(str(row.ed25519_key) ? { key: row.ed25519_key } : {}),
    });
  }
  return out;
}

const DISPOSED: TextFlowFailure = { source: "client", reason: "disposed" };
/** An earlier try may have been delivered: "may not have been sent". */
const OUTCOME_UNKNOWN: HeldInDoubt = {
  source: "client",
  reason: "maybe_unsent",
  inDoubt: true,
};
/** Has the send flow look for a message and never post it. */
const LOOK_ONLY = new AbortController();
LOOK_ONLY.abort();

/** The `error` of every `signerPending`, which tells it from native's own. */
const signerPendings = new WeakSet<object>();

/**
 * Nothing was sent, as the list's owner device isn't known here yet: the
 * answer a channel being recovered gives, so the message or file waits.
 */
function signerPending(channelId: string): TextFlowFailure {
  const error = { type: "recovery_pending", channel_id: channelId } as const;
  signerPendings.add(error);
  return { source: "native", error };
}

function isClientReason(err: unknown, reason: string): boolean {
  return isFlowFailure(err) && err.source === "client" && err.reason === reason;
}

function isRecovering(err: unknown): boolean {
  return nativeErrorOf(err)?.type === "recovery_pending";
}

function isSignerPending(err: unknown): boolean {
  return isRecord(err) && isRecord(err.error) && signerPendings.has(err.error);
}

function isDisposed(e: unknown): boolean {
  return isFlowFailure(e) && e.source === "client" && e.reason === "disposed";
}

function toFailure(err: unknown): TextFlowFailure {
  if (isFlowFailure(err)) return err;
  const n = nativeErrorOf(err);
  if (n) return { source: "native", error: n };
  return clientFailure("unexpected");
}

function serverFailure(r: TextApiResponse): TextFlowFailure {
  return {
    source: "server",
    status: r.status,
    type: errorTypeOf(r.body),
    body: r.body,
  };
}

/** A channel's part of `FREE_FIRST_GROUP_SPREAD_MS`: always the same. */
export function firstGroupSpreadMs(channelId: string): number {
  let n = 0;
  for (const c of channelId) n = (n * 31 + c.charCodeAt(0)) % 1_000_003;
  return n % FREE_FIRST_GROUP_SPREAD_MS;
}

/**
 * The server's own word that there is no such thing. A 404 without it, e.g.
 * one a proxy gave, says nothing.
 */
function saysNotFound(r: TextApiResponse | null): boolean {
  return r !== null && r.status === 404 && errorTypeOf(r.body) === "NotFound";
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function str(v: unknown): v is string {
  return typeof v === "string";
}

function int(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Whether the served list is one whose group ids carry a salt. */
function servedFormat2(seats: ProtectedSeatsResponse | null): boolean {
  return seats?.list?.body.split("\n", 1)[0] === "sloga-seat-list-v2";
}

/** `GET .../seats` body, shape-checked (never trusted for anything else). */
function parseSeats(body: unknown): ProtectedSeatsResponse | null {
  if (!isRecord(body) || !Array.isArray(body.seats)) return null;
  const l = body.list;
  if (l !== null) {
    if (
      !isRecord(l) ||
      !str(l.body) ||
      !str(l.signature) ||
      !str(l.signer_user_id) ||
      !str(l.signer_device_id) ||
      !int(l.version)
    ) {
      return null;
    }
  }
  if (body.as_of_epoch !== null && !int(body.as_of_epoch)) return null;
  if (body.as_of_group_id !== null && !str(body.as_of_group_id)) return null;
  const gen = body.as_of_generation;
  if (gen !== undefined && gen !== null && !int(gen)) return null;
  return body as unknown as ProtectedSeatsResponse;
}

/**
 * F-L4b: a served list's `authority` by the owner flow's rule
 * (`parseAuthority` in protectedTextOwner.ts, not exported, mirrored):
 * absent or null = none, `{ body, signature }` strings = those two fields
 * copied, anything else = malformed (undefined). Never the served object.
 */
function servedAuthority(v: unknown): SignedAuthority | null | undefined {
  if (v === undefined || v === null) return null;
  if (isRecord(v) && str(v.body) && str(v.signature)) {
    return { body: v.body, signature: v.signature };
  }
  return undefined;
}

/**
 * F-L4 + FXT M1 (W4d N3, `serverRemovedSeatIds`): the recovery list's
 * seats, in the held order. A held user is left off ONLY on positive
 * evidence that the server released them: released and cooling (in
 * `cooling[]`, not in `seats[]`), or named by a `SeatListNamesRemovedUsers`
 * refusal of a recovery PUT signed over this same served list version
 * (`refused`). Mere absence from `seats[]` never drops anyone: a server
 * could omit a member from this read alone and have the owner sign them
 * away behind a dialog that never names them. `self` is always kept, and a
 * user the held list does not name is never added. null when `seated` or
 * `cooling` is not well-formed (nothing is guessed from it).
 */
export function recoverySeats(
  held: readonly string[],
  snapshot: { seats?: unknown; cooling?: unknown },
  self: string,
  refused: readonly string[],
): string[] | null {
  const seated = snapshot.seats;
  if (!Array.isArray(seated)) return null;
  const active = new Set<string>();
  for (const s of seated) {
    if (!isRecord(s) || !str(s.user_id)) return null;
    active.add(s.user_id);
  }
  const cooling = new Set<string>();
  const rows = snapshot.cooling ?? [];
  if (!Array.isArray(rows)) return null;
  for (const c of rows) {
    if (!isRecord(c) || !str(c.user_id)) return null;
    cooling.add(c.user_id);
  }
  const released = (u: string) =>
    (cooling.has(u) && !active.has(u)) || refused.includes(u);
  return held.filter((u) => u === self || !released(u));
}

/**
 * FXT M1: the users of a recovery PUT refused with 400
 * `SeatListNamesRemovedUsers { users }`, or null for any other failure. A
 * malformed `users` is null (nothing is recorded from it).
 */
function removedUsersRefusal(err: unknown): string[] | null {
  if (
    !isRecord(err) ||
    err.source !== "server" ||
    err.status !== 400 ||
    err.type !== "SeatListNamesRemovedUsers" ||
    !isRecord(err.body)
  ) {
    return null;
  }
  const users = err.body.users;
  if (!Array.isArray(users) || users.length === 0) return null;
  if (!users.every((u) => str(u))) return null;
  return users as string[];
}

/**
 * F-L13: whether a join run may send an intent now. Held while this
 * device's own intent is stored on the server (`ownIntentStored`) and was
 * sent or first seen less than `JOIN_ADMIT_WINDOW_MS` ago (`sinceMs`): a
 * member may be admitting it right now. Released once the window passes
 * with no Add. A clock that is not finite or reads before `sinceMs` does
 * not hold (never a join that waits for good). An Add that already landed
 * is the run's Welcome path, not a hold (FXT2: `addPending` dropped, no
 * caller ever set it).
 */
export function joinIntentHeld(i: {
  ownIntentStored: boolean;
  sinceMs: number | null;
  nowMs: number;
}): boolean {
  if (!i.ownIntentStored || i.sinceMs === null) return false;
  const age = i.nowMs - i.sinceMs;
  return Number.isFinite(age) && age >= 0 && age < JOIN_ADMIT_WINDOW_MS;
}

/**
 * F-L13: the `key_package_ref` of this device's own stored intent in
 * `text_group.join_requests`, or null (none, or not readable).
 */
function ownStoredIntentRef(
  g: { join_requests?: unknown } | null,
  userId: string,
  deviceId: string,
): string | null {
  const raw = g?.join_requests;
  if (!Array.isArray(raw)) return null;
  for (const r of raw) {
    if (
      isRecord(r) &&
      r.user_id === userId &&
      r.device_id === deviceId &&
      str(r.key_package_ref)
    ) {
      return r.key_package_ref;
    }
  }
  return null;
}

/**
 * A stored row's `removed_reasons` by the router's rule (`removedReason`):
 * absent or null is the DS's empty vector; anything malformed is null
 * (never defaulted to `[]`, OR-5).
 */
function labelsOf(v: unknown): MlsRemovedReason[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out: MlsRemovedReason[] = [];
  for (const e of v) {
    const label = removedReason(e);
    if (label === null) return null;
    out.push(label);
  }
  return out;
}

const OWNER_NOTICE_KINDS: readonly string[] = [
  "dropped_this_device",
  "changed_by_other",
  "seated_by_other",
];

/** An `owner_notice` as native reports it, or null (absent / malformed). */
function ownerNoticeOf(v: unknown): OwnerDeviceNotice | null {
  if (
    !isRecord(v) ||
    !str(v.kind) ||
    !OWNER_NOTICE_KINDS.includes(v.kind) ||
    !str(v.device_id) ||
    !Array.isArray(v.seated) ||
    !v.seated.every(str)
  ) {
    return null;
  }
  return {
    kind: v.kind as OwnerDeviceNotice["kind"],
    device_id: v.device_id,
    seated: [...v.seated],
  };
}

/**
 * S2 rule 3a (b): the server's `pending_device_removals` of `g`, minus this
 * device and minus the held list's signer device (rule g; native re-checks
 * both and that each target holds a leaf). Malformed entries are skipped.
 */
function pendingDeviceTargetsOf(
  g: ProtectedTextGroupResponse | null,
  n: TextChannelState,
  selfUserId: string,
  selfDeviceId: string,
): MlsMemberDevice[] {
  const raw: unknown = g?.pending_device_removals;
  if (!Array.isArray(raw)) return [];
  const signer = n.seat_list;
  const out: MlsMemberDevice[] = [];
  for (const p of raw) {
    if (!isRecord(p) || !str(p.user_id) || !str(p.device_id)) continue;
    if (p.user_id === selfUserId && p.device_id === selfDeviceId) continue;
    if (
      signer !== null &&
      p.user_id === signer.signer_user_id &&
      p.device_id === signer.signer_device_id
    ) {
      continue;
    }
    out.push({ user_id: p.user_id, device_id: p.device_id });
  }
  return out;
}

/** `GET /mls/channels/:id/text_group` body, shape-checked. */
function parseTextGroup(body: unknown): ProtectedTextGroupResponse | null {
  if (
    !isRecord(body) ||
    !str(body.group_id) ||
    !int(body.generation) ||
    !int(body.current_epoch) ||
    !Array.isArray(body.members) ||
    !Array.isArray(body.pending_removals) ||
    !Array.isArray(body.member_added)
  ) {
    return null;
  }
  return body as unknown as ProtectedTextGroupResponse;
}

/** `ResponseFetchMlsCommits.commits`, or null when malformed. */
function parseCommitRows(body: unknown): TextCommitInfo[] | null {
  if (!isRecord(body) || !Array.isArray(body.commits)) return null;
  const rows: TextCommitInfo[] = [];
  for (const r of body.commits) {
    if (
      !isRecord(r) ||
      !str(r.group_id) ||
      !int(r.epoch) ||
      !str(r.commit) ||
      !isRecord(r.committer)
    ) {
      return null;
    }
    rows.push(r as unknown as TextCommitInfo);
  }
  return rows;
}

/**
 * W4d X#5: a send refused with `ProtectedChannelResecuring { reason:
 * "not_member" }` (the DS holds no leaf of this device in the group).
 */
function isNotMemberRefusal(err: unknown): boolean {
  return (
    isFlowFailure(err) &&
    err.source === "server" &&
    err.type === "ProtectedChannelResecuring" &&
    isRecord(err.body) &&
    err.body.reason === "not_member"
  );
}

/**
 * W4d X#4: the delivered own send as a row for ONE native decrypt, built
 * from the server row itself and only when it names this channel, this
 * user, the send's id and cid, and carries `encrypted` (B4 already checked
 * that payload equals the bytes sent). Null otherwise: no view is made.
 */
function ownRowOf(
  out: ProtectedSendOutcome,
  channelId: string,
  selfUserId: string,
): ProtectedMessageRow | null {
  const raw = out.raw;
  if (
    !isRecord(raw) ||
    raw._id !== out.messageId ||
    raw.channel !== channelId ||
    raw.author !== selfUserId ||
    raw.nonce !== out.cid ||
    !isRecord(raw.encrypted)
  ) {
    return null;
  }
  return {
    id: out.messageId,
    channelId,
    authorId: selfUserId,
    nonce: out.cid,
    encrypted: raw.encrypted as unknown as ProtectedMessageRow["encrypted"],
    blobIds: isStrings(raw.blob_ids) ? [...raw.blob_ids] : [],
  };
}

function isStrings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * This device's position in the held roster, used as its leaf index for the
 * D19 stagger. GUESS (W3 cross-check): `TextChannelState.members` is
 * reported in leaf order; native exposes no leaf index.
 */
function ownLeafIndex(n: TextChannelState, user: string, dev: string): number {
  const i = n.members.findIndex(
    (m) => m.user_id === user && m.device_id === dev,
  );
  return i < 0 ? 0 : i;
}

// ---------------------------------------------------------------------------
// Per-channel record
// ---------------------------------------------------------------------------

interface JoinState {
  promise: Promise<void>;
  welcome: Deferred;
  cancelled: boolean;
  /**
   * S2-D28: the channel's ONE join timer (`#joinWait`), aborted on every
   * exit of the wait, on dispose and by a backoff reset.
   */
  wait: AbortController | null;
  /** Set by a backoff reset while `wait` is armed (it re-arms shorter). */
  reset: boolean;
  /** Re-broadcast waits since the join started or was reset. */
  backoff: number;
}

/**
 * What the S2-D29 stored-Welcome path did. "held": native was busy and the
 * synthetic Welcome is never retried by `#hold`. "parked" (FXF): it waits
 * behind an owner change (D15), never "processed".
 */
type StoredWelcomeResult =
  | "joined"
  | "rejoin"
  | "processed"
  | "held"
  | "parked"
  | "unavailable";

/** A sticky loud `groupError` (W4d X#1) and the group it poisoned. */
interface StickyGroupError {
  tag: ViewErrorTag;
  groupId: string;
  /** Generation of `groupId`; Infinity when unknown (never cleared). */
  generation: number;
}

/** A link that was not stored when the last walk came to its holder. */
interface LinkAsk {
  /** The holder without a link. */
  groupId: string;
  epoch: number;
  /** The walk's floor. A new walk starts there: native holds that epoch. */
  floor: { groupId: string; epoch: number };
  /** How many of the timed asks were made. */
  asked: number;
  /** When it was last asked; the walk counts too. */
  atMs: number;
  /** When to ask because of an opening or a changed history; null: not. */
  dueMs: number | null;
  /** Ends the asks that go on now. */
  wait: AbortController | null;
}

/** What one history walk came to. */
interface WalkSeen {
  /** `group:epoch` of every holder it asked about, in its order: downwards. */
  epochs: Set<string>;
  /**
   * `group:epoch:user`: whose messages of that epoch can prove nothing new.
   * It had one of them, or that user wrote a link to the epoch.
   */
  known: Set<string>;
}

/** What one walk learned about the stored commit rows. */
interface WalkCommits {
  /** By `group:epoch`; null = none stored. */
  rows: Map<string, unknown>;
  /** Per group: no row is stored below this epoch. */
  lowest: Map<string, number>;
}

/** The stops that only say how far a walk came; every other one is final. */
function plainStop(stop: HistoryStop): boolean {
  return stop === "missing" || stop === "genesis";
}

interface ChannelRec {
  id: string;
  seatListError: ViewErrorTag | null;
  groupError: ViewErrorTag | null;
  /** Set while `groupError` is a sticky loud tag (W4d X#1). */
  stickyGroupError: StickyGroupError | null;
  native: TextChannelState | null;
  serverGroup: ProtectedTextGroupResponse | null;
  /** The last text_group GET answered a definitive 404. */
  serverGroupMissing: boolean;
  /**
   * Whether the latest refresh read the open group (`serverGroup`). A 404 is
   * no such answer: it covers a channel this device can't see right now too.
   */
  openGroupRead: boolean;
  seats: ProtectedSeatsResponse | null;
  rosterMismatchSinceMs: number | null;
  signerLeafMissingRetries: number;
  /**
   * FXF: the group and held signer `signerLeafMissingRetries` counts for
   * (null: nothing counted). Another server group or signer resets it.
   */
  signerLeafMissingOn: LeafMissingBinding | null;
  welcomeRetriesExhausted: boolean;
  ownerChangePending: boolean;
  recreateAvailable: boolean;
  publishInFlight: boolean;
  /** That publish is `setHistoryVisible`'s. */
  savingHistory: boolean;
  maybeUnsent: boolean;
  /** The server stripped the flag of this pinned channel (D1). */
  stripped: boolean;
  /** Envelopes parked behind an owner change, in arrival order (D15). */
  parked: TextWireEnvelope[];
  /**
   * FXP F-L7: the parked envelopes each running confirm took out of
   * `parked` and is replaying (by confirm token; n4), so the join still
   * sees its Welcome as parked while a replay runs.
   */
  replaying: Map<number, TextWireEnvelope[]>;
  /**
   * FXP F-L6 (M2): the last Welcome native refused (`mls_leaf_rejected`),
   * for (group, refused device). The loud alarm: the view shows it red
   * (`#view`) until native accepts a Welcome or commit for that group,
   * whatever a rejoin grant unblocks. Never blocks a join by itself.
   */
  welcomeRefusal: WelcomeRefusal | null;
  /**
   * FXP F-L7 (m3): the Welcome (group, epoch) native last discarded with
   * `signer_leaf_missing` for the server's current group.
   */
  slmSeen: { groupId: string; epoch: number } | null;
  /**
   * FXP F-L7 (MJ-3, m3-1, residual 3): envelopes were parked while native
   * held a same-user pending signer (an `owner_changed` commit, a
   * `signer_leaf_missing` Welcome, and whatever queued behind them). When a
   * state read then shows that signer gone without a confirm (a list
   * adopted), the parked queue is replayed (`#replayIfSettled`).
   */
  parkedUnderPending: boolean;
  /** FXP F-L7: a confirm is re-verifying (its own replay follows). */
  confirmInFlight: boolean;
  /** FXP F-L7 (MJ-3): a replay after a settled owner change is running. */
  settledReplay: boolean;
  /**
   * FXP F-L6 (MJ-2): the newer Add (`ownAddedEntry().key`) a `newer_add`
   * lifted the refusal's join block for, and that block.
   */
  refusalLift: { addKey: string; sticky: StickyGroupError } | null;
  /** FXP F-L6 (MJ-2): the newer Add whose Welcome path was tried. */
  newerAddTried: string | null;
  openCtl: AbortController | null;
  join: JoinState | null;
  /** `text_group.current_epoch` when this device last sent a join intent. */
  joinFromEpoch: number | null;
  refreshing: Promise<void> | null;
  /** Refreshes started, so a slower read can tell that one passed it. */
  refreshes: number;
  refreshAgain: boolean;
  /** FX-J2 NEW-5: the strongest reason of the calls coalesced meanwhile. */
  refreshAgainReason: TextRefreshReason | null;
  removalRun: Promise<void> | null;
  /** The in-flight Update; later callers await it (W4b audit M1). */
  updating: Promise<void> | null;
  successorInFlight: boolean;
  /** The in-flight re-run of an unaccepted create (D21 crash recovery). */
  recreating: Promise<void> | null;
  seeded: boolean;
  /**
   * S2 (f): this device's own join intent was refused for capacity
   * (`joinRefusal`, OR-11). Cleared by an accepted intent, a Welcome or a
   * `ProtectedChannelChanged`; while set, refreshes do not re-join on
   * their own (only an open or the event does).
   */
  capacity: ProtectedChannelView["capacity"];
  /**
   * S4 floor (a): `ProtectedClientOutdated.min`. While set, no join intent
   * and no create is sent for the channel (until reload).
   */
  clientOutdated: number | null;
  /** S2 (i): the last one-shot owner notice. */
  ownerNotice: OwnerDeviceNotice | null;
  /** S2-D36: when the shield entered `resecuring` (see `#emit`). */
  resecuringSinceMs: number | null;
  /** OR-10: the same-user signer device this device just confirmed. */
  confirmedSigner: string | null;
  /** OR-10: Review withheld for `deviceId` while `key` is unchanged. */
  ownerChangeUnlisted: { deviceId: string; key: string } | null;
  /** S2 (g): a coalesced `ProtectedChannelChanged` refresh is pending. */
  changePending: boolean;
  /** S2: a `retryNow` refresh was asked for and has not settled. */
  manualPending: boolean;
  /**
   * S2-D29: the `member_added` observation (`ownAddedEntry().key`) whose
   * ONE stored-Welcome path ran (a 404, a Welcome native processed without
   * a join, a busy hold, or nothing usable). That Add is never fetched
   * again; the join re-broadcasts its intent on the backoff (FX-J2 NEW-1).
   */
  welcomeDone: string | null;
  /** FX-J2 NEW-2: when an event last restarted the join backoff. */
  joinEventResetAtMs: number | null;
  /** S2-D29: the stored-Welcome fetch in flight (one per channel). */
  welcomeFetch: Promise<StoredWelcomeResult> | null;
  /** S2-D28: the admission pass over stored `join_requests` in flight. */
  storedAdmit: Promise<void> | null;
  /** The pass over the stages of older groups in flight. */
  settlingOlder: Promise<void> | null;
  /** F-L13: `port.now()` when this device's last join intent was taken. */
  lastIntentAtMs: number | null;
  /** F-L13: the KeyPackage ref of that intent (FXT2: its exact window). */
  lastIntentRef: string | null;
  /**
   * F-L13: this device's own stored intent (`join_requests`) by its
   * KeyPackage ref, and when this manager first saw it; null when none.
   */
  ownIntentSeen: { ref: string; atMs: number } | null;
  /**
   * FXT M1: the served list version the current `recoverOwnership` call
   * signed its recovery list over; null outside a call or before the sign.
   */
  recoverySignedOver: number | null;
  /**
   * S4: ends this channel's history waits (duty staggers, link PUT
   * backoffs) and its walk. Aborted on dispose and when the channel leaves
   * the protected set (`flagStripped`), which also arms a fresh one.
   */
  historyCtl: AbortController;
  /** S4: the channel's ONE running history walk; requests join it. */
  walk: Promise<WalkEnd> | null;
  /** S4: `ProtectedChannelView.historyWalk`. */
  historyWalk: ProtectedChannelView["historyWalk"];
  /**
   * S4: where a walk of this session stopped. A missing epoch below it is
   * answered without another walk, until `walkHistory` asks again.
   */
  walkFloor: { groupId: string; epoch: number } | null;
  /** The link the last walk found missing, while it is asked for again. */
  linkAsk: LinkAsk | null;
  /**
   * What the last walk came to (`#walkForAuthor`). Null unless it stopped at
   * the channel's start or at a missing link.
   */
  walkSeen: WalkSeen | null;
  /**
   * Stored commit rows the walks of this channel found, by `group:epoch`,
   * at most `WALK_COMMITS_KEPT`. That none is stored is never kept.
   */
  walkCommits: Map<string, unknown>;
  /** The last wait after a walk for a row brought nothing; 0: none. */
  proofWaitMs: number;
  /** No walk for one more row before this. */
  proofAtMs: number;
  /** A row waits for that moment. */
  proofTimer: boolean;
  /** The floor marker the timeline shows now; null: none. */
  floorShown: { atMs: number; stop: HistoryStop } | null;
  /**
   * S4: the channel's `history_floor` marker. `atMs` is where it was last
   * raised (R-W4-32); null while no loaded row places it, and then it was
   * not raised yet.
   */
  floorMarker: {
    groupId: string;
    epoch: number;
    stop: HistoryStop;
    atMs: number | null;
  } | null;
  /**
   * S4 (A4): per group, `oldest_held` of the last `unknown_epoch` a row
   * decrypt of this channel answered: the first epoch of this device's
   * current membership run there, where a walk for a lower epoch starts.
   */
  oldestHeld: Map<string, number>;
  /**
   * S4 (C4): where the walk that last ended `retry_later` started. A
   * `walkHistory` in that state starts there again.
   */
  walkRetry: { groupId: string; holderEpoch: number } | null;
  /**
   * S4 (B6): the `history` line the held list carried when this device
   * first read the current epoch (`setting` null: no line known). A later
   * read of the same epoch with another line means the epoch began under
   * the old setting.
   */
  historyEpoch: {
    groupId: string;
    epoch: number;
    setting: string | null;
  } | null;
  /**
   * S4 (B6): `group:setting` of the line this session knows to be in the
   * store for this channel; null while none is, or it is not known.
   */
  historyLineKept: string | null;
  /**
   * S4 (R-W4-41): own Updates started this session, by the state they were
   * for (`group:epoch:setting`); never more than `HISTORY_UPDATE_TRIES`.
   */
  historyUpdateTries: Map<string, number>;
  /** State reads native answered; a failed one keeps the state before it. */
  stateReads: number;
  /** The next state read, for the sends that wait on one. */
  stateWait: Deferred | null;
  /** The one refresh of a wait for the owner device was asked for. */
  signerAsked: boolean;
  /** Sends that may have been delivered and were not found yet, by key. */
  lookFirst: Set<string>;
  /** S4 (R-W4-41): an own Update of `#historyUpdateOwed` is running. */
  historyUpdateBusy: boolean;
  /**
   * An epoch this session's own Update began under a list that hides
   * history, and that list's version. Null while none is known: nothing
   * else tells whether the held epoch is hidden.
   */
  hiddenEpoch: { groupId: string; epoch: number; version: number } | null;
  /**
   * S4 (R-W4-39): the ULID time of the oldest row of this channel native
   * decrypted this session; the floor marker is never raised above it.
   */
  oldestOkMs: number | null;
  /** S4: the history policy last reported through `onHistoryPolicy`. */
  policySent: string | null;
  /** S4: the row policy inputs the cached plain / checking views rest on. */
  rowInputs: string | null;
  /** S4: member duties waiting or running, by `group:epoch`. */
  duties: Set<string>;
  /** S4: the holders a running catch-up applied (one duty pass after it). */
  caughtUp: { groupId: string; from: number; to: number } | null;
  /** S4: an owner contest check is running. */
  ownerCheck: boolean;
  /** `recoverChannel` runs. */
  recovering: boolean;
  /** The native pages of a recovery are open (see `#recoveryGuarded`). */
  recoverySigning: boolean;
  /** The read-back timer of a guarded channel runs (`#watchRecovery`). */
  recoveryWatch: boolean;
  /** What the last recovery left to say; `key` null: until it changes. */
  recoveryNotice: {
    notice: RecoveryNotice;
    key: string | null;
    /** The channel was seen out of order since (`#endSuperseded`). */
    broken?: true;
  } | null;
  /** `ProtectedRecoveryView.ownDevices`; never from a cached listing. */
  ownDevices: RecoveryOwnDevice[] | null;
  /** That listing is being read. */
  ownDevicesRead: boolean;
  /** `#answerReplacedGroup` runs. */
  replacing: boolean;
  /** This session's copy of the stored answers to a lost mark. */
  markAnswers: { replaced: string; published: string } | null;
  /** How many of each this session made (`REPLACED_GROUPS_MAX`). */
  markCounts: { creates: number; publishes: number };
  /**
   * What native definitely refused to follow (`#recoveryStuckKey`).
   * `askAt`: when the same answer may be asked about once more; null for
   * never.
   */
  recoveryStuck: { key: string; askAt: number | null } | null;
  /** `readGroupOnly` has it queued, or waits to queue it again. */
  groupReadPending: boolean;
  /** Its reads in a row that got no answer. */
  groupReadTries: number;
  /** Live join requests of a Protected server's channel, not served yet. */
  admitWaiting: StoredJoinRequest[];
  admitCollecting: boolean;
  /** Leaves the server's data caused (`#noteForcedLeave`); null: none. */
  forcedLeaves: ForcedLeaves | null;
  /** The timer that joins again after such a wait runs. */
  rejoinTimer: boolean;
  /**
   * Since when the channel's owner device is one this device does not know
   * as an owner of the server; null while it is known.
   */
  ownerUnknownSinceMs: number | null;
  /**
   * That time is from before this start, and no list was judged since: it
   * neither ends nor counts until one is.
   */
  ownerUnknownStored: boolean;
  /** Native said that device was removed. */
  ownerRemoved: boolean;
}

type ProcessResult = "ok" | "held" | "parked" | "dropped";

/** S4: where an outcome came from (decides the history link duty). */
type OutcomeOrigin = "live" | "catch_up" | "won";

/**
 * What native was asked about a first group it is in the way of
 * (`#freeFirstGroup`). `kept`: it keeps the group, which stands for the
 * session; else asked again from `askAtMs` on.
 */
interface FirstGroupAsk {
  tries: number;
  askAtMs: number;
  running: boolean;
  kept: boolean;
  /** `#watchFirstGroup` runs for it. */
  watched: boolean;
}

type SubmitResult =
  | "won"
  | "lost"
  | "restage"
  | "await_removal"
  | "left"
  | "parked";

// ---------------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------------

export class ProtectedTextManager implements GroupOps, ProtectedTextManagerApi {
  readonly #port: ProtectedTextPort;
  readonly #cb: ProtectedTextManagerCallbacks;
  readonly #deps: ProtectedTextManagerDeps;
  readonly #abort = new AbortController();
  readonly #index = new TextIdIndex();
  readonly #channels = new Map<string, ChannelRec>();
  readonly #lanes = new Map<string, Promise<void>>();
  /** Envelope ids processed or acked (dedup), insertion-ordered. */
  readonly #seen = new Set<string>();
  /** Envelope ids queued, held or parked (dedup of redeliveries). */
  readonly #queued = new Set<string>();
  readonly #holds = new Map<string, number>();
  readonly #admitting = new Set<string>();
  /**
   * FX-J2 NEW-3: join requests native `_admit` refused this session
   * (`admitRefusalKey`), insertion-ordered. The stored-intent sweep never
   * claims for them again (each claim burns a KeyPackage of the target).
   */
  readonly #admitRefused = new Set<string>();
  /**
   * FXT M1: the in-memory copy of each channel's recovery refusal record
   * (used when the store write failed; the store copy wins when readable).
   */
  readonly #recoveryRefusedMem = new Map<
    string,
    { version: number; users: string[] }
  >();
  /**
   * FXP F-L6 (M1a): the in-memory copy of each channel's refused-Welcome
   * pace (used when the store write failed; merged with the store copy).
   */
  readonly #refusalPaceMem = new Map<string, RefusalPaceEntry[]>();
  /** FXP F-L7 (n4): the last confirm replay token. */
  #replayTokens = 0;
  /** In-flight decrypts keyed by `id:live` (W4b audit L2). */
  readonly #decrypting = new Set<string>();
  /** Final message views (cache restore re-requests re-emit these). */
  readonly #views = new Map<string, ProtectedMessageView>();
  /**
   * Ids whose cached view came from a LIVE decrypt or from the one native
   * decrypt of an own delivered send (W4d X#4: never the typed plaintext).
   */
  readonly #viewLive = new Set<string>();
  /** S3: the blob list each cached view with files was decrypted with. */
  readonly #viewBlobs = new Map<string, string>();
  /** S3: takes `protectedFileStates.recheck` away from this manager. */
  readonly #unbindRecheck: () => void;
  /**
   * W4d X#2: commit flows (stage + submit loop, or a resumed stage) in
   * progress per group id. A persisted stage is resumed only while none is.
   */
  readonly #commitBusy = new Map<string, number>();
  /**
   * The full submit body of the last stage per group (welcome and
   * declarations included), kept while its outcome is unresolved. Used by a
   * resume ONLY when it equals native's persisted stage; native's
   * `_pending_commit` is the authority, so a restart still resumes.
   */
  readonly #stagedPayloads = new Map<string, TextSubmitCommitPayload>();
  /** W4d N4: the resume in flight per group; staging flows await it. */
  readonly #resuming = new Map<string, Promise<boolean>>();
  /** `#settleOlder`, per group: when it is asked for again. */
  readonly #olderStageRetry = new Map<
    string,
    {
      channelId: string;
      epoch: number;
      failures: number;
      atMs: number;
      /** What has happened already, and when it was first seen. */
      seen: ReadonlyMap<OlderStageEnd, number>;
    }
  >();
  /** Deleted message ids (`forget`): a late decrypt never re-adds them. */
  readonly #forgotten = new Set<string>();
  /** Group ids whose create this manager POSTed or re-ran (D21 retry). */
  readonly #createPosted = new Set<string>();
  /** What `#freeFirstGroup` was answered, per group. */
  readonly #firstGroupAsks = new Map<string, FirstGroupAsk>();
  /**
   * Inherited L1s: a `key_packages/claim` answered `InSlowmode` (429) holds
   * admissions into that group until its `retry_after` (never a notice).
   */
  readonly #claimHold = new Map<string, number>();
  /** Claims of Protected servers' channels, under the login's one limit. */
  readonly #claimPacer = new RequestPacer();
  /** The same claims, counted per device and per person. */
  readonly #claimBudget = new ClaimBudget();
  /** Devices the server allows no claim for yet (`claimKey`), until when. */
  readonly #targetHold = new Map<string, number>();
  /** Channels whose first list waits for `seatListServer` to be known. */
  readonly #serverWaiting = new Set<string>();
  #serverWaitRuns = false;
  /** Since when the server says it can't read a channel, per server. */
  readonly #unreadable = new Map<string, ReadonlyMap<string, number>>();
  /** What a batch claimed for the admission about to run; null: refused. */
  readonly #claimedEarly = new Map<string, MlsClaimedKeyPackage | null>();
  readonly #firstSightQueue: { rec: ChannelRec; groupOnly: boolean }[] = [];
  #firstSightRunning = false;
  #firstSightWindowStart = 0;
  #firstSightWindowCount = 0;
  #ownPinsHash: string | null = null;
  #orphanScan: Promise<void> | null = null;
  #orphanScanAgain = false;
  #started = false;
  #disposed = false;
  /** S7 C9: the protector gate every text command passes. */
  #protector: ProtectorGate = PROTECTOR_GATE_OPEN;
  /** Settles when the one command let through a closed gate is answered. */
  #protectorProbe: Promise<void> | null = null;
  /** The port the owner and message flows get: its `invoke` is gated. */
  readonly #flowPort: ProtectedTextPort;
  /**
   * S4: what `decryptRow` gets: `GroupOps` plus B4's `HistoryOps`,
   * whatever the history flag says (R-W4-31: the row policy is read-side).
   * Only `requestWalk` looks at the flag: off, it starts no walk.
   */
  readonly #rowOps: RowOps;
  /** S4: a link PUT answered `disabled` / `outdated`: no more this session. */
  #linksOff = false;
  /** S4: `group:epoch` of every epoch this session's walks imported. */
  readonly #walked = new Set<string>();
  /** S4: per channel, the groups a walk of this session reached below it. */
  readonly #predecessors = new Map<string, Set<string>>();
  /** S4: rows seen (probes, re-runs, the floor marker), newest last. */
  readonly #rows = new Map<string, ProtectedMessageRow>();
  /**
   * S4 (R-W4-39): by message id, the group and epoch NATIVE named when it
   * refused that row's decrypt for a key it does not hold (`unknown_epoch`;
   * `mls_group_not_found` names no epoch). Only these rows place the floor
   * marker. Dropped when the row decrypts or is forgotten.
   */
  readonly #floorRefused = new Map<
    string,
    { groupId: string; epoch: number | null }
  >();
  /** RA5: `forgetHistoryLines` ran; no history line is stored after it. */
  #historyLinesOff = false;
  /** S4: rows a walk left `pending`; re-run when a walk result arrives. */
  readonly #walkPending = new Map<
    string,
    { row: ProtectedMessageRow; live: boolean }
  >();
  /** Servers whose channels are about to be read again. */
  readonly #serverRereads = new Set<string>();
  readonly #serverQueue = new KeyedQueue(2, (id) => this.#serverPass(id));
  /** S4: owner toasts raised this session (`kind:channel:holder`). */
  readonly #ownerToasted = new Set<string>();
  /** S4: new epoch rows since the last backup refresh request. */
  #epochsSinceBackup = 0;
  /** S4: the missing `preHistoryState` dep was logged. */
  #preStateMissingLogged = false;
  /**
   * S4 (R-W4-33): this shell answered a history command as missing. No
   * walk and no link build for the rest of the session; a row that waits
   * for a walk is answered `floor`.
   */
  #noHistoryCommands = false;

  constructor(
    port: ProtectedTextPort,
    cb: ProtectedTextManagerCallbacks,
    deps: ProtectedTextManagerDeps,
  ) {
    this.#port = port;
    this.#cb = cb;
    this.#deps = deps;
    this.#flowPort = withInvoke(
      port,
      <C extends TextCommand>(cmd: C, args: TextCommandArgs[C]) => {
        if (cmd === "e2ee_text_encrypt") {
          // Also here: a send waits (for a join, an Update, its files)
          // between its first check and this.
          return this.#encryptUnlessRecovering(cmd, args);
        }
        const run = this.#gatedInvoke(cmd, args);
        if (cmd === "e2ee_text_decrypt") {
          // A4: registered before the flow's own handlers, so a refusal's
          // `oldest_held` is on record when the flow asks for the walk.
          // The flow gets `run` itself: nothing about its answer changes.
          // R-W4-39: the same goes for what the floor marker is placed by,
          // native's answer for this row and never the row's own claim.
          const { channelId, messageId } =
            args as TextCommandArgs["e2ee_text_decrypt"];
          void run.then(
            () => this.#noteDecrypted(channelId, messageId),
            (err: unknown) => {
              this.#noteOldestHeld(channelId, err);
              this.#noteRefused(messageId, err);
            },
          );
        }
        return run;
      },
      (cmd, call) => this.#gated(cmd, call),
    );
    this.#rowOps = {
      ensureJoined: (channelId) => this.ensureJoined(channelId),
      createGroup: (channelId, supersedes) =>
        this.createGroup(channelId, supersedes),
      removeDevices: (channelId, targets, opts) =>
        this.removeDevices(channelId, targets, opts),
      catchUp: (channelId, toEpoch, groupId) =>
        this.catchUp(channelId, toEpoch, groupId),
      refresh: (channelId, reason) => this.refresh(channelId, reason),
      landHiddenHistory: (channelId, openGroupId) =>
        this.landHiddenHistory(channelId, openGroupId),
      settleOlderStages: (channelId) => this.settleOlderStages(channelId),
      stateOf: (channelId) => this.stateOf(channelId),
      pinHistory: (channelId) => this.#pinHistory(channelId),
      nativeState: (channelId) => this.#channels.get(channelId)?.native ?? null,
      seatListError: (channelId) =>
        this.#channels.get(channelId)?.seatListError ?? null,
      preHistoryState: (channelId) => this.#preHistoryState(channelId),
      epochFromWalk: (groupId, epoch) =>
        this.#walked.has(`${groupId}:${epoch}`),
      knownPredecessor: (channelId, groupId) =>
        this.#predecessors.get(channelId)?.has(groupId) === true,
      requestWalk: (channelId, groupId, epoch) =>
        this.#requestWalk(channelId, groupId, epoch),
    };
    this.#unbindRecheck = protectedFileStates.bindRecheck(
      (channelId, messageId) => this.#recheckFiles(channelId, messageId),
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * D18 own pins, D26 state read (+ first-sight verify for channels without
   * a local group) for every registered channel, and the D10 orphan scan.
   * B5 registers channels (`channelProtected`) before or after start.
   */
  async start(): Promise<void> {
    if (this.#started || this.#disposed) return;
    this.#started = true;
    this.#askRecoveryCapability();
    await this.#ensureOwnPins(false);
    await Promise.allSettled(
      [...this.#channels.values()].map((rec) => this.#seed(rec)),
    );
    this.#background(this.rescanOrphans());
  }

  /**
   * Re-run the D10 orphan scan (B5 calls it once the Draft outbox keys are
   * known; a scan while the outbox accessor throws is skipped). Serialized:
   * a call during a scan runs ONE more pass after it, never a parallel one,
   * so an orphan is confirmed once. No-op after dispose.
   */
  rescanOrphans(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#orphanScan) {
      this.#orphanScanAgain = true;
      return this.#orphanScan;
    }
    const run = (async () => {
      try {
        do {
          this.#orphanScanAgain = false;
          await this.#resolveOrphans();
        } while (this.#orphanScanAgain && !this.#disposed);
      } catch (err) {
        if (!isDisposed(err)) {
          this.#log("warn", "orphan scan failed", { type: viewTagOf(err) });
        }
      } finally {
        this.#orphanScan = null;
      }
    })();
    this.#orphanScan = run;
    return run;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    // The run that asked is over: its pages must not sign for nobody.
    if ([...this.#channels.values()].some((r) => r.recoverySigning)) {
      this.#port.recovery?.cancel();
    }
    this.#abort.abort();
    for (const rec of this.#channels.values()) {
      rec.openCtl?.abort();
      rec.openCtl = null;
      if (rec.join) {
        rec.join.cancelled = true;
        rec.join.wait?.abort();
      }
      // S4: duty staggers, link PUT backoffs and the walk end here.
      rec.historyCtl.abort();
      rec.linkAsk?.wait?.abort();
      rec.walkCommits.clear();
      // B6: no own Update is owed or remembered past this manager.
      rec.historyEpoch = null;
      rec.historyUpdateTries.clear();
    }
    this.#firstSightQueue.length = 0;
    this.#serverQueue.close();
    this.#walkPending.clear();
    this.#rows.clear();
    this.#floorRefused.clear();
    this.#viewBlobs.clear();
    this.#unbindRecheck();
    protectedFileStates.clear();
  }

  /**
   * RA5: the channel is gone for this user (deleted, left): its stored
   * history line (`PROTECTED_HISTORY_EPOCH_KEY_PREFIX`) is deleted, whether
   * or not this manager holds the channel. A channel that is still there
   * gets its line back from the next state read that may store one.
   */
  forgetChannel(channelId: string): void {
    const rec = this.#channels.get(channelId);
    if (rec) {
      rec.historyEpoch = null;
      rec.historyLineKept = null;
      this.#endStateWait(rec);
    }
    this.#dropHistoryLines([this.#historyEpochKeyOf(channelId)]);
  }

  /**
   * RA5: sign-out. Every stored history line of THIS user is deleted (the
   * port's key scan; without one, the lines of the channels held), and
   * this manager stores none after it. Call it before `dispose`; safe at
   * any time, also after it. Another user's lines are not touched.
   */
  forgetHistoryLines(): void {
    this.#historyLinesOff = true;
    const keys = new Set<string>();
    for (const rec of this.#channels.values()) {
      rec.historyEpoch = null;
      rec.historyLineKept = null;
      keys.add(this.#historyEpochKeyOf(rec.id));
    }
    const mine = `${PROTECTED_HISTORY_EPOCH_KEY_PREFIX}${this.#port.selfUserId}:`;
    try {
      for (const key of this.#port.storeKeys?.(mine) ?? []) {
        if (str(key) && key.startsWith(mine)) keys.add(key);
      }
    } catch {
      this.#log("warn", "history lines not listed", {});
    }
    this.#dropHistoryLines([...keys]);
  }

  #dropHistoryLines(keys: readonly string[]): void {
    for (const key of keys) {
      try {
        this.#port.store.delete(key);
      } catch {
        this.#log("warn", "history line not deleted", {});
      }
    }
  }

  // -------------------------------------------------------------------------
  // Registry
  // -------------------------------------------------------------------------

  /**
   * A channel became known as protected or pinned (deduped). For a channel
   * whose strip this manager holds it is the un-strip (W4d F#3: the bridge
   * forwards it once the SDK latch is clear): the latch is cleared and the
   * channel re-seeded and refreshed, so sends and admissions run again.
   */
  channelProtected(channelId: string): void {
    this.#background(
      this.#register(channelId).then((rec) => {
        let restored = false;
        if (rec.stripped) {
          rec.stripped = false;
          rec.seeded = false;
          restored = true;
          this.#log("info", "flag restored", { channelId });
          this.#emit(rec);
          this.#askForLink(rec, "open");
        }
        if (!this.#started) return undefined;
        const seeded = this.#seed(rec);
        // W4e O1: a channel that is OPEN when it becomes protected takes the
        // open path now (seats + verify + text_group + `_state`, then the
        // join when wanted), not at the next re-open or 60 s tick. Idempotent
        // with an open in flight: concurrent refreshes coalesce, and
        // `ensureJoined` joins once.
        const isOpen = rec.openCtl !== null;
        if (!restored && !isOpen) return seeded;
        return seeded.then(() =>
          this.refresh(rec.id, isOpen ? "open" : "commit"),
        );
      }),
    );
  }

  /** The server stripped a pinned channel's flag (D1): sends refused. */
  flagStripped(channelId: string): void {
    this.#background(
      this.#register(channelId).then((rec) => {
        if (!rec.stripped) {
          rec.stripped = true;
          this.#log("warn", "flag stripped", { channelId });
        }
        // A waiting send is refused now
        this.#endStateWait(rec);
        // S4: the channel left the protected set: its pending link duties,
        // PUT retries and walk stop. A restored flag starts from new ones.
        rec.historyCtl.abort();
        rec.historyCtl = new AbortController();
        rec.linkAsk?.wait?.abort();
        rec.walkFloor = null;
        rec.walkCommits.clear();
        this.#emit(rec);
      }),
    );
  }

  /** Channel open (D8): refresh now and every 60 s until `close`. */
  async open(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    if (rec.openCtl === null) {
      const ctl = new AbortController();
      rec.openCtl = ctl;
      this.#serverQueue.first(channelId);
      this.#background(this.#intervalLoop(rec, ctl.signal));
    }
    this.#askForLink(rec, "open");
    this.#walkForAuthor(rec);
    // Opening is the manual retry of a stalled join (design 9.1 6d); the
    // re-broadcast backoff restarts with it (S2-D28). FXF: so is the 6c
    // red ("try opening the channel again"): its budget starts over.
    rec.welcomeRetriesExhausted = false;
    this.#resetLeafMissing(rec, "open");
    // F-L13: not while this device's intent may be being admitted: the
    // reset would only bring the next re-broadcast forward into that admit
    // ("Try again" on the capacity screen is an open). A run started by
    // this open holds its intents the same way (`#runJoin`).
    const g = rec.serverGroup;
    if (g !== null && this.#joinHoldMs(rec, g) > 0) {
      this.#log("info", "open: join backoff kept, an admit may be landing", {
        channelId,
      });
    } else {
      this.#resetJoinBackoff(rec, "open");
    }
    await this.refresh(channelId, "open");
  }

  /**
   * Channel closed, or hidden by a synthetic ChannelDelete (design 7.5):
   * only the in-memory timer goes; native state, pins and views stay.
   */
  close(channelId: string): void {
    const rec = this.#channels.get(channelId);
    if (!rec) return;
    rec.openCtl?.abort();
    rec.openCtl = null;
    if (rec.linkAsk !== null) {
      rec.linkAsk.wait?.abort();
      rec.linkAsk.dueMs = null;
    }
    if (this.#gone(rec)) this.#endStateWait(rec);
  }

  stateOf(channelId: string): ManagerState | null {
    const rec = this.#channels.get(channelId);
    if (!rec) return null;
    return {
      channelId,
      native: rec.native,
      seats: rec.seats,
      serverGroup: rec.serverGroup,
      publishInFlight: rec.publishInFlight,
      ownerChangePending: rec.ownerChangePending,
    };
  }

  // -------------------------------------------------------------------------
  // Owner and message flows (B2 / B4 injected)
  // -------------------------------------------------------------------------

  /**
   * `opts` (S4, R-W4-11): a protect over existing messages, with or without
   * the wipe. Refused before anything else while the history flag is off;
   * the opts are handed to the owner flow as given (only the caller asks
   * for a wipe). Without history opts this is the S2 protect, unchanged.
   */
  async protect(
    channelId: string,
    seats: string[],
    deviceCap: number,
    opts?: { withHistory: boolean; wipe: boolean },
  ): Promise<void> {
    const history = opts?.withHistory === true || opts?.wipe === true;
    if (history) this.#requireHistory(channelId);
    // PA#11f: the id index holds the channel before any `_group_create`.
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      if (history) {
        await this.#deps.owner.protect(
          this,
          this.#flowPort,
          channelId,
          seats,
          deviceCap,
          opts,
        );
      } else {
        await this.#deps.owner.protect(
          this,
          this.#flowPort,
          channelId,
          seats,
          deviceCap,
        );
      }
    } catch (err) {
      if (history) this.#ownerHistoryFailed(rec, err);
      throw err;
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      // S4: a boundary protect can reject after its genesis landed (the
      // members' list failed), and a change that failed held back whatever
      // group this device owed (`#createSuccessor`), so the state is re-read
      // whatever happened.
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  /**
   * S4 (design 6.3 "History setting"): the owner flow signs and publishes
   * the list with the new `history` line (hidden -> visible behind native's
   * growth dialog). The state is re-read whatever the outcome, and that
   * read (`#historyUpdateOwed`, B6) commits this device's self-Update when
   * the held list's line no longer is the one the current epoch began
   * under, so the first epoch under the new setting starts with that
   * commit (3.14.3). The same read covers a flow that rejected after its
   * list landed, a stored publish that lands later and a restart.
   *
   * Showing history again waits for such an Update that is still owed for
   * the hiding, and is refused where it can't be made (`landHiddenHistory`,
   * called by the flow over the list it has just read).
   */
  async setHistoryVisible(channelId: string, visible: boolean): Promise<void> {
    this.#requireHistory(channelId);
    const flow = this.#deps.owner.setHistory;
    if (typeof flow !== "function") throw clientFailure("history_unavailable");
    const rec = await this.#register(channelId);
    // B6: the line the current epoch began under is on record before the
    // flow can change the list.
    if (rec.native === null) await this.#readState(rec);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    rec.savingHistory = true;
    this.#emit(rec);
    try {
      await flow(this, this.#flowPort, channelId, visible);
    } catch (err) {
      this.#ownerHistoryFailed(rec, err);
      throw err;
    } finally {
      rec.publishInFlight = false;
      rec.savingHistory = false;
      this.#emit(rec);
      this.#background(
        this.refresh(channelId, "commit").then(() => this.#readState(rec)),
      );
    }
  }

  /**
   * S4 (design 4.9 "S4"): the owner flow signs the one-change wipe list
   * behind native's dialog and POSTs it. The only caller of
   * `OwnerFlows.wipeHistory`: no other path of this manager starts a wipe.
   * The state is re-read whatever the outcome.
   */
  async wipeHistory(channelId: string): Promise<void> {
    this.#requireHistory(channelId);
    const flow = this.#deps.owner.wipeHistory;
    if (typeof flow !== "function") throw clientFailure("history_unavailable");
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      await flow(this, this.#flowPort, channelId);
    } catch (err) {
      this.#ownerHistoryFailed(rec, err);
      throw err;
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  /**
   * S4 (UI): start the channel's history walk, or do nothing while one
   * runs (it is joined by the rows that wait for it). A user's retry, so a
   * stop found earlier in this session is asked of native again. After a
   * walk that ended `retry_later` it starts where that walk started (C4:
   * the gap a row asked for, A4), which need not be the floor; otherwise
   * from the floor native reports. Nothing while the history flag is off
   * or the shell has no history commands.
   */
  walkHistory(channelId: string): void {
    if (this.#disposed || !this.#historyRuns()) return;
    const rec = this.#channels.get(channelId);
    if (!rec || rec.walk !== null) return;
    this.#background(
      (async () => {
        if (rec.native === null) await this.#readState(rec);
        const n = rec.native;
        if (n === null || rec.walk !== null) return;
        let start = rec.historyWalk === "retry_later" ? rec.walkRetry : null;
        if (start === null) {
          const floor = this.#floorOf(n);
          if (floor === null) return;
          start = { groupId: floor.groupId, holderEpoch: floor.epoch };
        }
        rec.walkFloor = null;
        await this.#startWalk(rec, start);
      })(),
    );
  }

  /**
   * `reason` (D40): the unseat reason. Checked again here with the header
   * rule (`validReason`); an invalid one is refused before anything is
   * signed, never sent. The owner flow sends the sanitized value as
   * `X-Audit-Log-Reason` on the PUT of the stored bytes.
   */
  async setSeats(
    channelId: string,
    seats: string[],
    deviceCap: number,
    reason?: string,
  ): Promise<void> {
    let header: string | undefined;
    if (reason !== undefined) {
      const checked = validReason(reason, "header");
      if (!checked.ok) throw clientFailure("invalid_reason");
      header = checked.reason;
    }
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      const owner = this.#deps.owner;
      await (header === undefined
        ? owner.setSeats(this, this.#flowPort, channelId, seats, deviceCap)
        : owner.setSeats(
            this,
            this.#flowPort,
            channelId,
            seats,
            deviceCap,
            header,
          ));
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      // A failed change too: see `protect`.
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  /** S2: the owner flow re-signs the authority, then the list carrying it. */
  async authoritySign(
    channelId: string,
    ownerDevices: string[],
  ): Promise<void> {
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      await this.#deps.owner.signOwnerDevices(
        this,
        this.#flowPort,
        channelId,
        ownerDevices,
      );
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      // A failed change too: see `protect`.
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  /**
   * S2-D42: the owner flow hands the owner key to another device of this
   * user, then publishes the list carrying the statement. Only from this
   * call (the UI's "Move ownership key"), never automatic.
   */
  async moveOwnerKey(channelId: string, toDeviceId: string): Promise<void> {
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      await this.#deps.owner.moveOwnerKey(
        this,
        this.#flowPort,
        channelId,
        toDeviceId,
      );
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      // A failed change too: see `protect`.
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  /** S2 F3: `OwnerFlows.pendingSeats` (the D7c store only). */
  pendingSeats(channelId: string): PendingSeats | null {
    return this.#deps.owner.pendingSeats(this.#flowPort, channelId);
  }

  /**
   * S2 F3: `OwnerFlows.cancelPendingSeats`. A discard re-emits the view, so
   * a UI reading `pendingSeats` through the view map reads it again.
   * A stored recovery is ended by native first, so only it is a promise.
   */
  cancelPendingSeats(
    channelId: string,
  ): CancelPendingSeatsResult | Promise<CancelPendingSeatsResult> {
    if (this.#storedKind(channelId) === "recovery") {
      return this.#discardRecovery(channelId);
    }
    const result = this.#deps.owner.cancelPendingSeats(
      this.#flowPort,
      channelId,
    );
    const rec = this.#channels.get(channelId);
    if (result.discarded && rec) this.#emit(rec);
    return result;
  }

  /**
   * S2 (d), design 6.3 "Owner signing device lost" (S2-D17d, S2-D22, #213):
   * on ANOTHER device of the `signer_lost` user, and only from this call
   * (never automatic). Order per #213: the recovery list is signed FIRST
   * (its native dialog runs before anything is created or sent), then,
   * when this device holds no leaf in the open group, the recovery
   * successor `g + 1` is created, and only then the list is PUT (the
   * server's 4.3 step 5b checks the leaf against that successor).
   *
   * FX-R (4.9, D7c): the owner flow stores the signed list before the
   * first PUT and every later call resumes those bytes (read back first)
   * until they resolve, so a failure part-way never asks for a second
   * signature. The refresh after the call runs whatever the outcome.
   */
  async recoverOwnership(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    if (rec.stripped) throw clientFailure("flag_stripped");
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      await this.refresh(channelId, "commit");
      await this.#recover(rec);
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      this.#background(this.refresh(channelId, "commit"));
    }
  }

  // -------------------------------------------------------------------------
  // Owner recovery on shells and servers that have its flow
  // -------------------------------------------------------------------------

  /**
   * Owner recovery on this device, or the resume of one this session signed
   * (`protectedTextOwner.ts` `recoverChannel`). Only from the owner's click:
   * nothing else in this manager signs, sends or creates for a recovery; it
   * only reads back (`#settleRecovery`). The refresh after the call runs
   * whatever the outcome, and lets members in once the list has landed.
   */
  async recoverChannel(
    channelId: string,
    review: RecoveryReviewer,
  ): Promise<RecoveryResult> {
    const flows = this.#deps.owner.recovery;
    if (flows === undefined || this.#port.recovery === undefined) {
      throw clientFailure("recovery_unavailable");
    }
    const rec = await this.#register(channelId);
    if (rec.stripped) throw clientFailure("flag_stripped");
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    rec.recovering = true;
    this.#emit(rec);
    try {
      await this.refresh(channelId, "commit");
      const result = await flows.run(this, this.#flowPort, channelId, {
        signal: this.#abort.signal,
        retryBudget: RECOVERY_PUT_RETRY_BUDGET,
        review,
        released: (seats, snapshot, version) => {
          const kept = recoverySeats(
            seats,
            snapshot,
            this.#port.selfUserId,
            this.#recoveryRefusedFor(rec, version),
          );
          // An unreadable answer is no evidence: nobody is unticked for it.
          return kept === null ? [] : seats.filter((u) => !kept.includes(u));
        },
        noteReleased: (version, users) => {
          if (users.length > 0) this.#noteRecoveryRefused(rec, version, users);
        },
        createGroup: async (supersedes, generation) => {
          await this.#createGroup(rec, supersedes, true, generation, true);
        },
        signing: (on) => {
          rec.recoverySigning = on;
          this.#emit(rec);
        },
      });
      this.#checkAlive();
      this.#noteRecoveryResult(rec, result);
      return result;
    } finally {
      rec.recoverySigning = false;
      rec.recovering = false;
      rec.publishInFlight = false;
      rec.recoveryStuck = null;
      if (!this.#disposed) {
        this.#emit(rec);
        this.#background(this.refresh(channelId, "manual"));
      }
    }
  }

  /**
   * The owner's "Check again" on a stored protect or history wipe that is in
   * the way of a recovery. Signs nothing (`RecoveryFlows.settleOther`). The
   * state is read again whatever the outcome.
   */
  async settleStoredChange(channelId: string): Promise<void> {
    const flows = this.#deps.owner.recovery;
    if (flows === undefined) throw clientFailure("recovery_unavailable");
    const rec = await this.#register(channelId);
    if (rec.publishInFlight) throw clientFailure("publish_in_flight");
    rec.publishInFlight = true;
    this.#emit(rec);
    try {
      await flows.settleOther(
        this,
        this.#flowPort,
        channelId,
        RECOVERY_PUT_RETRY_BUDGET,
      );
    } finally {
      rec.publishInFlight = false;
      this.#emit(rec);
      this.#background(this.refresh(channelId, "manual"));
    }
  }

  async #discardRecovery(channelId: string): Promise<CancelPendingSeatsResult> {
    const flows = this.#deps.owner.recovery;
    const rec = await this.#register(channelId);
    if (flows === undefined) return { discarded: false, why: "none" };
    if (rec.publishInFlight) return { discarded: false, why: "busy" };
    const result = await flows.discard(this, this.#flowPort, channelId);
    this.#background(this.refresh(channelId, "manual"));
    return result;
  }

  /** What an ended run leaves on the owner's screens. */
  #noteRecoveryResult(rec: ChannelRec, result: RecoveryResult): void {
    if (result.kind === "done" || result.kind === "no_group") {
      this.#clearRecoveryRefused(rec);
    }
    switch (result.kind) {
      case "superseded":
        rec.recoveryNotice = { notice: { kind: "superseded" }, key: null };
        return;
      case "other_device":
        rec.recoveryNotice = {
          notice: { kind: "other_device", deviceIds: [...result.deviceIds] },
          key: this.#recoveryNoticeKey(rec),
        };
        return;
      case "wait_until_tomorrow":
        this.#noteDailyLimit(rec, result.retryAfterMs);
        return;
      case "pending":
        rec.recoveryNotice =
          result.why === "handovers_changed"
            ? { notice: { kind: "handovers_changed" }, key: null }
            : null;
        return;
      default:
        rec.recoveryNotice = null;
    }
  }

  #noteDailyLimit(rec: ChannelRec, retryAfterMs: number | null): void {
    rec.recoveryNotice = {
      notice: {
        kind: "wait_until_tomorrow",
        retryAtMs:
          retryAfterMs === null ? null : this.#port.now() + retryAfterMs,
      },
      key: null,
    };
  }

  /** What "another device manages this channel" was said about. */
  #recoveryNoticeKey(rec: ChannelRec): string {
    return JSON.stringify([
      rec.serverGroup?.group_id ?? null,
      rec.serverGroup?.signer_lost?.device_id ?? null,
      rec.seats?.list?.version ?? null,
      rec.seats?.list?.signature ?? null,
    ]);
  }

  /** The notice while it still holds. */
  #recoveryNoticeOf(rec: ChannelRec): RecoveryNotice | null {
    const held = rec.recoveryNotice;
    if (held === null) return null;
    const { notice } = held;
    if (notice.kind === "wait_until_tomorrow") {
      return notice.retryAtMs !== null && this.#port.now() >= notice.retryAtMs
        ? null
        : notice;
    }
    if (notice.kind !== "other_device") return notice;
    if (held.key !== this.#recoveryNoticeKey(rec)) return null;
    // The owner removed every device it named from the account.
    const own = rec.ownDevices;
    const gone =
      own !== null &&
      notice.deviceIds.length > 0 &&
      !notice.deviceIds.some((id) => own.some((d) => d.deviceId === id));
    return gone ? null : notice;
  }

  /** What is stored for the channel; `none` without the recovery flow. */
  #storedKind(channelId: string): "none" | "recovery" | "other" {
    const flows = this.#deps.owner.recovery;
    if (flows === undefined) return "none";
    try {
      return flows.stored(this.#flowPort, channelId).kind;
    } catch {
      return "none";
    }
  }

  /**
   * A recovery is being signed, or is signed and not read back. Until then
   * nobody is let into the channel, nothing is committed in its group and no
   * group is created by itself. Native refuses the commits as well; this
   * keeps the app from claiming a member's KeyPackage for one.
   */
  #recoveryGuarded(rec: ChannelRec): boolean {
    return (
      rec.recoverySigning ||
      rec.native?.recovery_pending === true ||
      this.#storedKind(rec.id) === "recovery"
    );
  }

  /**
   * Reads back a recovery that is not confirmed, over the `seats` answer of
   * the running refresh. `verify`: whether that answer may be verified as
   * usual now; `settled`: a definite answer lifted the guard in this call.
   */
  async #settleRecovery(
    rec: ChannelRec,
    body: unknown,
  ): Promise<{ verify: boolean; settled: boolean }> {
    const go = { verify: true, settled: false };
    const flows = this.#deps.owner.recovery;
    if (flows === undefined || !this.#recoveryGuarded(rec)) {
      rec.recoveryStuck = null;
      return go;
    }
    // Refused over this very answer: not asked again until the server says
    // something else, the owner acts, or `askAt`.
    const stuck = rec.recoveryStuck;
    if (
      stuck !== null &&
      stuck.key === this.#recoveryStuckKey(rec) &&
      (stuck.askAt === null || this.#port.now() < stuck.askAt)
    ) {
      return { verify: false, settled: false };
    }
    rec.recoveryStuck = null;
    let s: RecoverySettled;
    try {
      s = await flows.settle(this, this.#flowPort, rec.id, body);
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "recovery read-back failed", {
        channelId: rec.id,
        type: viewTagOf(err),
      });
      return { verify: false, settled: false };
    }
    switch (s.kind) {
      case "waiting":
        // Not on the server: only the owner sends it again.
        return go;
      case "refused":
        rec.recoveryStuck = {
          key: this.#recoveryStuckKey(rec),
          askAt: RECOVERY_SLOW_REFUSALS.includes(viewTagOf(s.error))
            ? this.#port.now() + RECOVERY_WATCH_MAX_MS
            : null,
        };
        this.#log("warn", "recovery read-back refused", {
          channelId: rec.id,
          type: viewTagOf(s.error),
        });
        return { verify: false, settled: false };
      case "running":
      case "retry":
        if (s.kind === "retry" && s.why === "handovers_changed") {
          rec.recoveryNotice = {
            notice: { kind: "handovers_changed" },
            key: null,
          };
        }
        return { verify: false, settled: false };
      default:
        if (rec.recoveryNotice?.notice.kind === "handovers_changed") {
          rec.recoveryNotice = null;
        }
        if (s.kind === "landed") this.#clearRecoveryRefused(rec);
        if (s.kind === "superseded") this.#noteSuperseded(rec);
        return { verify: true, settled: s.kind !== "none" };
    }
  }

  /**
   * Another list won over this device's own while no run was there to say
   * so. Said once, and kept on the owner's screens until the next run.
   */
  #noteSuperseded(rec: ChannelRec): void {
    if (rec.recoveryNotice?.notice.kind === "superseded") return;
    rec.recoveryNotice = { notice: { kind: "superseded" }, key: null };
    this.#emit(rec);
    try {
      this.#port.notify("recovery_superseded");
    } catch {
      this.#log("error", "notify threw", { channelId: rec.id });
    }
  }

  /**
   * Marks that notice as over once a channel that was out of order works
   * again: it then goes by itself, but not before the owner has seen it,
   * since the toast names no channel (`ProtectedRecoveryCard`). Where the
   * channel never was, only the owner takes it off.
   */
  #endSuperseded(rec: ChannelRec): void {
    const held = rec.recoveryNotice;
    if (held?.notice.kind !== "superseded") return;
    const n = rec.native;
    const g = rec.serverGroup;
    const works =
      n !== null &&
      g !== null &&
      holdsCurrentGroup(n) &&
      n.group_id === g.group_id &&
      n.verdict === "ok" &&
      (g.signer_lost ?? null) === null &&
      rec.seatListError === null &&
      !this.#recoveryGuarded(rec);
    // `recovery_superseded` is the answer the notice came with.
    if (!works && rec.seatListError !== "recovery_superseded") {
      held.broken = true;
    }
    const over = works && held.broken === true;
    if (over === (held.notice.over === true)) return;
    held.notice = { kind: "superseded", ...(over && { over: true as const }) };
  }

  /** `ProtectedUiApi.dismissRecoveryNotice`. */
  dismissRecoveryNotice(channelId: string): void {
    const rec = this.#channels.get(channelId);
    if (rec?.recoveryNotice?.notice.kind !== "superseded") return;
    rec.recoveryNotice = null;
    this.#emit(rec);
  }

  /** The server's answer a definite refusal was given over. */
  #recoveryStuckKey(rec: ChannelRec): string {
    return JSON.stringify([
      this.#recoveryNoticeKey(rec),
      rec.seats?.as_of_group_id ?? null,
      rec.seats?.as_of_epoch ?? null,
      rec.seats?.as_of_generation ?? null,
    ]);
  }

  /**
   * Refreshes a guarded channel until its recovery is settled, open or not:
   * a channel nobody opens has no other timer. One loop per channel. After a
   * definite refusal it ends, or goes on at its longest step for the few
   * that may pass (`RECOVERY_SLOW_REFUSALS`).
   */
  #watchRecovery(rec: ChannelRec): void {
    if (rec.recoveryWatch || this.#disposed || rec.stripped) return;
    if (rec.recoveryStuck?.askAt === null) return;
    if (this.#deps.owner.recovery === undefined) return;
    if (!this.#recoveryGuarded(rec)) return;
    rec.recoveryWatch = true;
    this.#background(
      (async () => {
        try {
          for (let n = 0; ; n++) {
            await this.#sleep(
              rec.recoveryStuck !== null
                ? RECOVERY_WATCH_MAX_MS
                : Math.min(
                    RECOVERY_WATCH_START_MS * 2 ** Math.min(n, 16),
                    RECOVERY_WATCH_MAX_MS,
                  ),
            );
            if (rec.stripped || !this.#recoveryGuarded(rec)) return;
            if (rec.publishInFlight) continue;
            await this.refresh(rec.id, "start");
            if (!this.#recoveryGuarded(rec)) return;
            if (rec.recoveryStuck?.askAt === null) return;
          }
        } finally {
          rec.recoveryWatch = false;
        }
      })(),
    );
  }

  /** The shell's answer arrives after the first views were sent. */
  #askRecoveryCapability(): void {
    const recovery = this.#port.recovery;
    if (recovery === undefined) return;
    this.#background(
      recovery.ask().then((offered) => {
        if (!offered || this.#disposed) return;
        for (const rec of this.#channels.values()) {
          if (this.#ownsServer(rec)) this.#emit(rec);
        }
      }),
    );
  }

  #ownsServer(rec: ChannelRec): boolean {
    return (
      this.#port.channelInfo(rec.id)?.serverOwnerId === this.#port.selfUserId
    );
  }

  /**
   * Whether the owner's screens need this account's devices for the channel:
   * the list's signer is another device of this account, and the server or
   * native says something is wrong with it, or there is no group to say so.
   */
  #wantsOwnDevices(rec: ChannelRec): boolean {
    if (this.#port.recovery === undefined || !this.#ownsServer(rec)) {
      return false;
    }
    const self = this.#port.selfUserId;
    const lost = rec.serverGroup?.signer_lost ?? null;
    if (lost !== null) return lost.user_id === self;
    const l = rec.seats?.list ?? null;
    if (l === null || l.signer_user_id !== self) return false;
    if (l.signer_device_id === this.#port.selfDeviceId) return false;
    return rec.serverGroupMissing || rec.seatListError === "signer_gone";
  }

  /** Reads them for the view. A cached or failed answer is no answer. */
  #refreshOwnDevices(rec: ChannelRec): void {
    if (!this.#wantsOwnDevices(rec)) {
      rec.ownDevices = null;
      return;
    }
    if (rec.ownDevicesRead) return;
    rec.ownDevicesRead = true;
    this.#background(
      (async () => {
        let next: RecoveryOwnDevice[] | null = null;
        try {
          const own = await this.#port.ownDeviceListing({ force: true });
          if ((own as { stale?: unknown }).stale !== true) {
            next = ownDevicesOf(own.listing);
          }
        } catch {
          next = null;
        } finally {
          rec.ownDevicesRead = false;
        }
        this.#checkAlive();
        if (JSON.stringify(next) === JSON.stringify(rec.ownDevices)) return;
        rec.ownDevices = next;
        this.#emit(rec);
      })(),
    );
  }

  /** `ProtectedChannelView.recovery`; undefined for anyone but the owner. */
  #recoveryView(rec: ChannelRec): ProtectedRecoveryView | undefined {
    const flows = this.#deps.owner.recovery;
    const port = this.#port.recovery;
    if (flows === undefined || port === undefined || !this.#ownsServer(rec)) {
      return undefined;
    }
    const stored = flows.stored(this.#flowPort, rec.id);
    const l = rec.seats?.list ?? null;
    const own = rec.ownDevices;
    const self = this.#port.selfUserId;
    const lost = rec.serverGroup?.signer_lost?.user_id === self;
    const unknownGone =
      rec.seatListError === "identity_pin_required" &&
      l !== null &&
      l.signer_user_id === self &&
      own !== null &&
      !own.some((d) => d.deviceId === l.signer_device_id) &&
      (lost || rec.serverGroupMissing);
    // Nothing but the owner's click moves a refused one, also one whose
    // stored list is gone or was signed in another session.
    const stuck = rec.recoveryStuck !== null;
    return {
      available: port.offered(),
      running: rec.recovering,
      busy: rec.publishInFlight && !rec.recovering,
      stored: stuck && stored.kind === "none" ? "recovery" : stored.kind,
      seatChange: stored.kind === "other" && this.pendingSeats(rec.id) !== null,
      resume:
        (stuck || (stored.kind === "recovery" && stored.sameSession)) &&
        rec.native?.recovery_pending === true,
      discardable: stored.discardable,
      noGroup: rec.serverGroup === null && rec.serverGroupMissing,
      firstGroup: port.advertised() ? this.#firstGroupView(rec) : null,
      signerGone:
        unknownGone ||
        (rec.seatListError === "signer_gone" && l?.signer_user_id === self),
      ownDevices: own,
      notice: this.#recoveryNoticeOf(rec),
    };
  }

  /** `ProtectedRecoveryView.firstGroup`. */
  #firstGroupView(rec: ChannelRec): "waiting" | "blocked" | null {
    if (!this.#firstGroupLeft(rec)) return null;
    const ask = this.#firstGroupAsks.get(rec.native?.group_id ?? "");
    return ask?.kept === true ? "blocked" : "waiting";
  }

  /**
   * This device manages a channel without a group and left the first one it
   * made, from the last reads alone.
   */
  #firstGroupLeft(rec: ChannelRec): boolean {
    return (
      rec.serverGroup === null &&
      rec.serverGroupMissing &&
      rec.native?.state === "left" &&
      rec.native.recovery_pending !== true &&
      this.#isSigner(rec) &&
      // A list another device signed since is not followed here yet.
      ((rec.seats?.list ?? null) === null || this.#servesOwnList(rec))
    );
  }

  /**
   * The open group whose lost mark names THIS device for a removal that was
   * undone by signing in again, and whether it still has its place there. A
   * mark a seat release left is another matter and never starts anything.
   */
  #markOnSelf(
    rec: ChannelRec,
  ): { group: ProtectedTextGroupResponse; placed: boolean } | null {
    const g = rec.serverGroup;
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    if (
      g === null ||
      g.signer_lost?.cause !== "device_revoked" ||
      g.signer_lost.user_id !== self ||
      g.signer_lost.device_id !== dev
    ) {
      return null;
    }
    const placed = g.members.some(
      (m) => m.user_id === self && m.device_id === dev,
    );
    return { group: g, placed };
  }

  #markAnswersKey(rec: ChannelRec): string {
    return `${PROTECTED_REPLACED_KEY_PREFIX}${this.#port.selfUserId}:${rec.id}`;
  }

  /** The groups already answered for; empty ids for none. */
  #markAnswers(rec: ChannelRec): { replaced: string; published: string } {
    if (rec.markAnswers !== null) return rec.markAnswers;
    let v: unknown = null;
    try {
      v = JSON.parse(this.#port.store.get(this.#markAnswersKey(rec)) ?? "null");
    } catch {
      v = null;
    }
    const id = (x: unknown) => (str(x) ? x : "");
    return isRecord(v)
      ? { replaced: id(v.replaced), published: id(v.published) }
      : { replaced: "", published: "" };
  }

  #noteMarkAnswer(
    rec: ChannelRec,
    over: Partial<{ replaced: string; published: string }>,
  ): void {
    rec.markAnswers = { ...this.#markAnswers(rec), ...over };
    if (
      !this.#port.store.set(
        this.#markAnswersKey(rec),
        JSON.stringify(rec.markAnswers),
      )
    ) {
      this.#log("warn", "answer to a lost mark not recorded", {
        channelId: rec.id,
      });
    }
  }

  /** The group this device has its place in and still owes its keys for. */
  #keysOwed(rec: ChannelRec): string | null {
    const mark = this.#markOnSelf(rec);
    return mark !== null &&
      mark.placed &&
      this.#markAnswers(rec).published !== mark.group.group_id &&
      rec.markCounts.publishes < REPLACED_GROUPS_MAX
      ? mark.group.group_id
      : null;
  }

  /**
   * The group to replace: another device of the owner put a replacement in
   * the way and stopped, so this device has no place in it. It signed the
   * stored list, so it creates its own replacement, once per group.
   */
  #replaceDue(rec: ChannelRec): ProtectedTextGroupResponse | null {
    const mark = this.#markOnSelf(rec);
    return mark !== null &&
      !mark.placed &&
      this.#servesOwnList(rec) &&
      this.#isSigner(rec) &&
      this.#markAnswers(rec).replaced !== mark.group.group_id &&
      rec.markCounts.creates < REPLACED_GROUPS_MAX &&
      this.#recoveryNoticeOf(rec)?.kind !== "wait_until_tomorrow"
      ? mark.group
      : null;
  }

  /**
   * Answers a lost mark that names this device: where it has its place it
   * publishes its keys, which is what the server clears the mark on; where
   * it has none it makes its own group first.
   */
  #answerMark(rec: ChannelRec): void {
    const recovery = this.#port.recovery;
    if (recovery === undefined || !recovery.advertised()) return;
    if (rec.replacing || rec.publishInFlight) return;
    const create = this.#replaceDue(rec);
    if (create === null && this.#keysOwed(rec) === null) return;
    rec.replacing = true;
    this.#background(
      (async () => {
        try {
          if (create !== null) await this.#replaceMarkedGroup(rec, create);
          const groupId = this.#keysOwed(rec);
          if (groupId === null) return;
          // Counted before the call: a try the server never took may have
          // changed this device's fallback key all the same.
          rec.markCounts.publishes += 1;
          await recovery.publishKeys();
          this.#checkAlive();
          this.#noteMarkAnswer(rec, { published: groupId });
          await this.refresh(rec.id, "commit");
        } finally {
          rec.replacing = false;
        }
      })(),
    );
  }

  async #replaceMarkedGroup(
    rec: ChannelRec,
    g: ProtectedTextGroupResponse,
  ): Promise<void> {
    // Recorded first: a stop during the create never makes a second one.
    this.#noteMarkAnswer(rec, { replaced: g.group_id });
    rec.markCounts.creates += 1;
    try {
      await this.#createGroup(rec, g.group_id, false, g.generation, true);
    } catch (err) {
      if (isDisposed(err)) throw err;
      const server = isFlowFailure(err) && err.source === "server" ? err : null;
      // A definite no: this group is not tried again.
      if (server !== null && is4xx(server.status) && server.status !== 429) {
        throw err;
      }
      // Nothing was created: a later refresh tries this group again.
      this.#noteMarkAnswer(rec, { replaced: "" });
      if (server?.type === "InSlowmode") {
        const s = isRecord(server.body) ? server.body.retry_after : null;
        this.#noteDailyLimit(rec, typeof s === "number" ? s * 1000 : null);
        this.#emit(rec);
      }
      throw err;
    }
  }

  /**
   * For a list of the owner's channels: reads the group of one that is not
   * open, at the pace of the first-sight checks and in their queue. A read
   * that gets no answer is queued again, up to `GROUP_READ_TRIES` in all.
   */
  readGroupOnly(channelId: string): void {
    if (this.#disposed) return;
    this.#background(
      this.#register(channelId).then((rec) => {
        if (rec.openCtl !== null || rec.stripped || rec.groupReadPending) {
          return undefined;
        }
        rec.groupReadPending = true;
        this.#firstSightQueue.push({ rec, groupOnly: true });
        return this.#firstSightWorker();
      }),
    );
  }

  /** One queued read, and after it the wait for the next one if it failed. */
  async #groupOnlyStep(rec: ChannelRec): Promise<void> {
    let again = false;
    try {
      again = await this.#readGroup(rec);
      rec.groupReadTries = again ? rec.groupReadTries + 1 : 0;
      if (rec.groupReadTries >= GROUP_READ_TRIES) again = false;
    } finally {
      if (!again) {
        rec.groupReadPending = false;
        rec.groupReadTries = 0;
      }
    }
    if (!again) return;
    // Beside the queue: other channels do not wait for this one.
    this.#background(
      this.#sleep(GROUP_READ_RETRY_MS * 2 ** (rec.groupReadTries - 1)).then(
        () => {
          this.#firstSightQueue.push({ rec, groupOnly: true });
          return this.#firstSightWorker();
        },
      ),
    );
  }

  /** True: no answer that says anything, so it is worth asking again. */
  async #readGroup(rec: ChannelRec): Promise<boolean> {
    // An opened or refreshed channel reads its own group.
    if (rec.refreshing || rec.openCtl !== null || rec.stripped) return false;
    const { refreshes, serverGroup } = rec;
    const r = await this.#api("GET", `/mls/channels/${rec.id}/text_group`);
    // Something newer was read or created meanwhile: this answer is older.
    // Asked again only if that left nothing on record.
    if (rec.refreshes !== refreshes || rec.serverGroup !== serverGroup) {
      return rec.serverGroup === null && !rec.serverGroupMissing;
    }
    if (r !== null && is2xx(r.status)) {
      const g = parseTextGroup(r.body);
      if (!g) return false;
      this.#report(rec.id, g.group_id, g.generation, "text_group");
      rec.serverGroup = g;
      rec.serverGroupMissing = false;
    } else if (saysNotFound(r)) {
      rec.serverGroup = null;
      rec.serverGroupMissing = true;
    } else {
      return (
        r === null || r.status === 404 || r.status === 429 || r.status >= 500
      );
    }
    this.#refreshOwnDevices(rec);
    this.#emit(rec);
    return false;
  }

  async #recover(rec: ChannelRec): Promise<void> {
    if (await this.#recoverOrReview(rec)) {
      // FXT M2: the native owner-change dialog (the consent) runs in the
      // background behind a fresh refresh, so after this call resolved; a
      // cancel leaves "Review owner change" as it was.
      this.#background(this.#confirmOwnRecovery(rec));
    }
  }

  /**
   * True when the recovery landed and native now asks the 4.7 review of
   * this device's own key (FXT M2): the owner flow's re-verify answered
   * `owner_changed { same_user, signer_device_id: this device }` after the
   * PUT, while the served list is this device's. Native holds the lost
   * device's pin and refuses a recovery device its held authority lists
   * (`seat_list.rs` `authority_acceptance`), so this is the designed answer,
   * not a failure: the call resolves, and `#confirmOwnRecovery` runs the
   * step the owner flow's `finishSeats` skipped after its verify threw.
   */
  async #recoverOrReview(rec: ChannelRec): Promise<boolean> {
    // Set by `#signRecovery` only: a refusal is recorded only for a
    // recovery list this call signed (never another flow's resumed bytes).
    rec.recoverySignedOver = null;
    try {
      await this.#deps.owner.recoverOwnership(this, this.#flowPort, rec.id, {
        retryBudget: RECOVERY_PUT_RETRY_BUDGET,
        sign: () => this.#signRecovery(rec),
        ensureLeaf: () => this.#ensureRecoveryLeaf(rec),
      });
    } catch (err) {
      const refused = removedUsersRefusal(err);
      if (refused !== null && rec.recoverySignedOver !== null) {
        this.#noteRecoveryRefused(rec, rec.recoverySignedOver, refused);
      }
      if (!(await this.#ownRecoveryLanded(rec, err))) throw err;
      this.#log("info", "ownership recovered: own owner change to confirm", {
        channelId: rec.id,
      });
      this.#clearRecoveryRefused(rec);
      return true;
    } finally {
      rec.recoverySignedOver = null;
    }
    this.#clearRecoveryRefused(rec);
    this.#log("info", "ownership recovered on this device", {
      channelId: rec.id,
    });
    return false;
  }

  /**
   * FXT M2: `err` is native's `owner_changed` naming this device as the
   * same-user signer, and a fresh `GET .../seats` serves a list this device
   * signed (only this device signs one), so the recovery PUT landed.
   */
  async #ownRecoveryLanded(rec: ChannelRec, err: unknown): Promise<boolean> {
    // A server or client failure is never native's verdict.
    const n = isFlowFailure(err)
      ? err.source === "native"
        ? err.error
        : null
      : nativeErrorOf(err);
    if (
      n?.type !== "owner_changed" ||
      n.same_user !== true ||
      n.signer_user_id !== this.#port.selfUserId ||
      n.signer_device_id !== this.#port.selfDeviceId
    ) {
      return false;
    }
    await this.refresh(rec.id, "commit");
    return this.#servesOwnList(rec);
  }

  /** The served list is signed by this device (FXT M2). */
  #servesOwnList(rec: ChannelRec): boolean {
    const l = rec.seats?.list ?? null;
    return (
      l !== null &&
      l.signer_user_id === this.#port.selfUserId &&
      l.signer_device_id === this.#port.selfDeviceId
    );
  }

  /**
   * FXT M2 (planner ruling), after a landed recovery:
   * 1. In place of `finishSeats`' skipped leaf step: the routine
   *    pending-removal commit `#maintain` also runs
   *    (`#commitPendingRemovals`). The users the recovery list left off are
   *    pending removals (the server released them); it adds no authority,
   *    and does nothing when this device holds no leaf in the open group
   *    (e.g. a fresh recovery successor).
   * 2. Native's owner-change confirm for this device's own key: the NATIVE
   *    dialog is the consent, nothing is confirmed from the webview. Only
   *    while the served list is still this device's and the verify still
   *    waits for the review; a cancel (or any refusal) leaves the review.
   */
  async #confirmOwnRecovery(rec: ChannelRec): Promise<void> {
    await this.refresh(rec.id, "commit");
    await this.#commitPendingRemovals(rec);
    if (!rec.ownerChangePending || !this.#servesOwnList(rec)) return;
    try {
      await this.confirmOwnerChange(rec.id);
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("info", "own owner change left for review", {
        channelId: rec.id,
        type: viewTagOf(err),
      });
    }
  }

  #recoveryRefusedKey(rec: ChannelRec): string {
    return `${PROTECTED_RECOVERY_REFUSED_KEY_PREFIX}${this.#port.selfUserId}:${rec.id}`;
  }

  /**
   * FXT M1: remember who a recovery PUT signed over served list `version`
   * was refused for (persisted, ids only). A later refusal over the same
   * version adds to it; another version replaces it.
   */
  #noteRecoveryRefused(
    rec: ChannelRec,
    version: number,
    users: readonly string[],
  ): void {
    const prior = this.#recoveryRefusedFor(rec, version);
    const all = [...prior];
    for (const u of users) if (!all.includes(u)) all.push(u);
    let ok = false;
    try {
      ok = this.#port.store.set(
        this.#recoveryRefusedKey(rec),
        JSON.stringify({ v: 1, version, users: all }),
      );
    } catch {
      ok = false;
    }
    this.#recoveryRefusedMem.set(rec.id, { version, users: all });
    this.#log(ok ? "info" : "warn", "recovery refused for released users", {
      channelId: rec.id,
      count: users.length,
      persisted: ok,
    });
  }

  /**
   * FXT M1: the users a recovery PUT over served list `version` was refused
   * for; empty for any other version or an unreadable record.
   */
  #recoveryRefusedFor(rec: ChannelRec, version: number): string[] {
    let stored: unknown = null;
    try {
      stored = JSON.parse(
        this.#port.store.get(this.#recoveryRefusedKey(rec)) ?? "null",
      );
    } catch {
      stored = null;
    }
    const mem = this.#recoveryRefusedMem.get(rec.id) ?? null;
    for (const r of [stored, mem]) {
      if (
        isRecord(r) &&
        r.version === version &&
        Array.isArray(r.users) &&
        r.users.every((u) => str(u))
      ) {
        return r.users as string[];
      }
    }
    return [];
  }

  /** FXT M1: a recovery resolved: its refusal record is spent. */
  #clearRecoveryRefused(rec: ChannelRec): void {
    this.#recoveryRefusedMem.delete(rec.id);
    try {
      this.#port.store.delete(this.#recoveryRefusedKey(rec));
    } catch {
      // nothing else to do: a stale record only ever names released users
    }
  }

  /**
   * The recovery list's `_seat_list_sign(recovery: true)`, only on another
   * device of the `signer_lost` user, over the held list's seats and cap.
   * The owner flow validates the answer (shape, this device, version + 1).
   */
  async #signRecovery(
    rec: ChannelRec,
  ): Promise<{ signed: unknown; serverVersion: number }> {
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    const g = rec.serverGroup;
    const n = rec.native;
    const list = rec.seats?.list ?? null;
    const lost = g?.signer_lost ?? null;
    if (
      g === null ||
      lost === null ||
      lost.user_id !== self ||
      lost.device_id === dev ||
      !n?.seat_list ||
      list === null
    ) {
      throw clientFailure("recovery_unavailable");
    }
    const held = n.seat_list;
    // F-L4 + FXT M1: the server refuses a list still naming a user it
    // released since the stored list (`SeatListNamesRemovedUsers`) and
    // nothing re-signs the held list after a release, so a held user is
    // left off on POSITIVE evidence only: cooling and not seated in the
    // snapshot of the refresh `recoverOwnership` ran first, or named by a
    // refusal of a recovery over this same served version. This user
    // always; never a user the held list does not name.
    rec.recoverySignedOver = list.version;
    const seats = recoverySeats(
      held.seats,
      rec.seats ?? {},
      self,
      this.#recoveryRefusedFor(rec, list.version),
    );
    if (seats === null) throw clientFailure("recovery_unavailable");
    if (seats.length !== held.seats.length) {
      this.#log("info", "recovery list leaves released users off", {
        channelId: rec.id,
        count: held.seats.length - seats.length,
      });
    }
    const info = this.#port.channelInfo(rec.id);
    let signed: unknown;
    try {
      // A dialog: never inside the lane (it waits on the user).
      signed = await this.#invoke("e2ee_text_seat_list_sign", {
        channelId: rec.id,
        userId: self,
        seats,
        deviceCap: held.device_cap,
        serverList: { version: list.version, body: list.body },
        format: null,
        authority: null,
        recovery: true,
        // S4 (R-W4-2): always sent; a recovery list never carries them.
        history: null,
        historyBoundary: null,
        preHistory: null,
        wipeCount: null,
        channelName: info?.name ?? null,
        displayNames: this.#port.displayNames(seats),
      });
    } catch (err) {
      throw toFailure(err);
    }
    return { signed, serverVersion: list.version };
  }

  /**
   * Before a recovery PUT: create the successor when this device holds no
   * leaf in the server's open group (#213). Read at the PUT, so a resumed
   * publish whose successor already exists creates nothing.
   */
  async #ensureRecoveryLeaf(rec: ChannelRec): Promise<void> {
    const g = rec.serverGroup;
    if (g === null) throw clientFailure("recovery_unavailable");
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    if (g.members.some((m) => m.user_id === self && m.device_id === dev)) {
      return;
    }
    await this.#createGroup(rec, g.group_id, true, g.generation);
  }

  /**
   * S2 (g), design 7.5: a `ProtectedChannelChanged` refetch hint for a
   * channel this manager holds. Unknown scope items are ignored; never a
   * security input. A burst costs ONE `refresh(id, "event")` after
   * `CHANNEL_CHANGED_COALESCE_MS`. It also ends a recorded capacity
   * refusal (f): the refresh then joins again.
   *
   * S4: scope `history` (a link was contested) runs the owner's contest
   * check while the history flag is on, and an open channel asks for the link
   * its walk missed; with the flag off it is ignored like any unknown item.
   */
  onChannelChanged(channelId: string, scope: readonly string[]): void {
    if (this.#disposed) return;
    const rec = this.#channels.get(channelId);
    if (!rec) return;
    if (!Array.isArray(scope)) return;
    if (scope.some((s) => s === "history") && this.#historyRuns()) {
      this.#ownerHistoryCheck(rec);
      this.#askForLink(rec, "changed");
    }
    if (!scope.some((s) => s === "seats" || s === "text_group")) return;
    if (rec.capacity !== null) {
      rec.capacity = null;
      this.#emit(rec);
    }
    if (rec.changePending) return;
    rec.changePending = true;
    this.#background(
      (async () => {
        try {
          await this.#sleep(CHANNEL_CHANGED_COALESCE_MS);
        } finally {
          rec.changePending = false;
        }
        // S2-D28: a change restarts the re-broadcast backoff (once a burst,
        // and at most once per JOIN_EVENT_RESET_GAP_MS: FX-J2 NEW-2).
        this.#resetJoinBackoff(rec, "event");
        await this.refresh(channelId, "event");
      })(),
    );
  }

  /**
   * S2: the UI's one-off retry ("Retry removal", "Rejoin", "Finish now"):
   * ONE `refresh(id, "manual")` for a channel this manager holds. It never
   * starts the open interval (`open` does), and it is dropped while a
   * refresh of the channel, or an earlier `retryNow`, has not settled
   * (that refresh re-reads the same state). Never a security input: a
   * refresh only re-reads server state and lets the existing flows act. A
   * "manual" refresh is not an open: it neither retries a capacity-refused
   * join (f) nor resets the Welcome retry budget. FXF: it is a user's
   * retry, so the 6c budget starts over (the refresh then joins again); a
   * dropped call resets nothing.
   *
   * C6: a channel this manager does not hold yet (the settings of a
   * channel nothing handed over this session) is registered first, when
   * the client cache knows it as protected or pinned, and gets the same
   * ONE manual refresh. No new trust: the refresh is the normal seat
   * list verify and state read. Any other id is still dropped.
   */
  retryNow(channelId: string): void {
    if (this.#disposed) return;
    const rec = this.#channels.get(channelId);
    if (!rec) {
      this.#retryUnheld(channelId);
      return;
    }
    // A person's retry also ends a wait after forced leaves. The refresh then
    // runs even beside one that has already passed the join.
    const granted = this.#grantRejoin(rec);
    if ((rec.refreshing || rec.manualPending) && !granted) return;
    this.#resetLeafMissing(rec, "manual");
    rec.manualPending = true;
    this.#background(
      this.refresh(channelId, "manual").finally(() => {
        rec.manualPending = false;
      }),
    );
  }

  /** C6: `retryNow` for a channel not held; see there. */
  #retryUnheld(channelId: string): void {
    const info = this.#port.channelInfo(channelId);
    if (info === null) return;
    if (!info.serverProtected && !info.locallyPinned) return;
    this.#background(
      this.#register(channelId).then((rec) => {
        // A double click, or a refresh something else started meanwhile.
        if (rec.refreshing || rec.manualPending) return undefined;
        rec.manualPending = true;
        return this.refresh(channelId, "manual").finally(() => {
          rec.manualPending = false;
        });
      }),
    );
  }

  /**
   * S3: `send` encrypts `files` into the envelope and posts their ids.
   * `opts.signal` stops it (`encryptAndSend`): nothing is encrypted or posted
   * after it fires; after a post of unknown outcome the send is confirmed.
   *
   * While the list's owner device isn't known here the send waits and goes on
   * by itself. Stopped meanwhile, it goes to the flow, which ends it. One that
   * an earlier try may have delivered is only looked for after a wait: it may
   * have been deleted since, and a second POST would bring it back.
   */
  readonly sendsFiles = true as const;

  async send(
    channelId: string,
    text: string,
    replies: string[],
    silent: boolean,
    key: string,
    files?: ProtectedSendFiles,
    opts?: ProtectedSendOptions,
  ): Promise<ProtectedSendOutcome> {
    const rec = await this.#register(channelId);
    let rest: [ProtectedSendFiles?, ProtectedSendOptions?] = [];
    if (opts !== undefined) rest = [files, opts];
    else if (files !== undefined) rest = [files];
    let out: ProtectedSendOutcome;
    // An earlier try may have been delivered: its bytes are stored, and "not
    // sent" is never said of it.
    let inDoubt =
      this.#hasOwnerSigner(rec) && hasStoredSend(this.#port, channelId, key);
    if (inDoubt && rec.native === null) {
      await this.#readState(rec);
      inDoubt = this.#hasOwnerSigner(rec);
    }
    let held = false;
    let waited = false;
    const resumed = rec.lookFirst.delete(key);
    for (;;) {
      const stopped = opts?.signal?.aborted === true;
      let asked = false;
      let look = false;
      try {
        if (rec.stripped) throw clientFailure("flag_stripped");
        this.#refuseWhileRecovering(rec);
        this.#refuseSignerRemoved(rec);
        this.#refuseServerConflict(rec);
        const waits = !stopped && (held || this.#signerUnknown(rec));
        if ((waits || waited) && this.#gone(rec)) {
          throw clientFailure("invalid_channel");
        }
        if (waits) {
          held = false;
          waited = true;
          await this.#sendsAgain(rec, opts?.signal);
          continue;
        }
        if (waited && !stopped) this.#refuseAfterWait(rec);
        look = inDoubt && (waited || resumed || !this.#sendable(rec));
        if (look) rest = [files, { ...opts, signal: LOOK_ONLY.signal }];
        asked = true;
        out = await this.#deps.messages.encryptAndSend(
          this,
          this.#flowPort,
          channelId,
          text,
          replies,
          silent,
          key,
          ...rest,
        );
        break;
      } catch (err) {
        if (asked && !look) inDoubt = isRecord(err) && err.inDoubt === true;
        // Held back by `postRefusal` or before the encrypt
        if (isSignerPending(err)) {
          held = true;
          continue;
        }
        if (inDoubt && !isClientReason(err, "maybe_unsent")) {
          rec.lookFirst.add(key);
          // Tried again by itself when the recovery is over
          if (!asked && !waited && isRecovering(err)) throw err;
          if (isClientReason(err, "signer_removed")) {
            throw { ...(err as TextFlowFailure), inDoubt } as HeldInDoubt;
          }
          throw OUTCOME_UNKNOWN;
        }
        // W4d X#5: the DS holds no leaf of this device: wipe and rejoin.
        if (isNotMemberRefusal(err)) {
          this.#background(this.#leaveNotMember(rec));
        }
        throw err;
      }
    }
    // W4d X#4 (replaces the D22 typed-plaintext shortcut): the own view
    // comes from ONE native decrypt of the delivered row (live: false),
    // which binds cid → message id in native's `mls_text_seen`. An id that
    // already has a view keeps it (the cached view is re-emitted, never
    // replaced); the live echo of the same id is served from the cache.
    const row = ownRowOf(out, channelId, this.#port.selfUserId);
    if (row === null) {
      this.#log("error", "own send row unbound", {
        channelId,
        messageId: out.messageId,
      });
    } else {
      try {
        await this.#decryptOne(row, false, true);
      } catch (err) {
        if (!isDisposed(err)) {
          this.#log("warn", "own send decrypt failed", {
            messageId: row.id,
            type: viewTagOf(err),
          });
        }
      }
    }
    // D19: after a send, commit an Update when native says one is due.
    this.#background(this.#afterSend(rec));
    return out;
  }

  /**
   * `SendOps`: a send that ends "possibly delivered" was answered
   * `not_member` last. The channel is left and rejoined like after a plain
   * `not_member` refusal (W4d X#5); the send is not sent again.
   */
  sendNotMember(channelId: string): void {
    const rec = this.#channels.get(channelId);
    if (rec && !this.#disposed) this.#background(this.#leaveNotMember(rec));
  }

  /** Live or fetched row: decrypt through B4, publish the view (D22). */
  onMessage(row: ProtectedMessageRow, live: boolean): void {
    this.#background(this.#decryptOne(row, live));
  }

  decryptHistory(channelId: string, rows: ProtectedMessageRow[]): void {
    // S4: the rows of one call share one walk request per missing epoch.
    const batch = newWalkBatch();
    // The page is on record first: a walk one of its rows starts finds
    // the others as probes.
    if (!this.#disposed) {
      for (const row of rows) {
        if (row.channelId !== channelId || this.#forgotten.has(row.id)) {
          continue;
        }
        this.#noteRow(row);
      }
    }
    this.#background(
      (async () => {
        for (const row of rows) {
          if (row.channelId !== channelId) continue;
          await this.#decryptOne(row, false, false, batch, false);
        }
        // R-W4-32 / R-W4-39: the floor marker is placed (or moved) once
        // for the whole page, after native answered for each of its rows.
        const rec = this.#channels.get(channelId);
        if (rec && !this.#disposed) {
          this.#placeFloor(rec);
          this.#walkForAuthor(rec);
        }
      })(),
    );
  }

  /**
   * `own`: the delivered row of this device's own send (X#4). Its native
   * decrypt runs with `live: false`; a successful result also answers the
   * live echo of that id, so the echo costs no second decrypt.
   * `place: false` when the caller places the floor marker itself, once
   * for many rows.
   */
  async #decryptOne(
    row: ProtectedMessageRow,
    live: boolean,
    own = false,
    batch: WalkBatch | null = null,
    place = true,
  ): Promise<void> {
    if (this.#disposed) return;
    if (this.#forgotten.has(row.id)) return;
    // S4 (R-W4-31): the row policy decides every row, whatever the history
    // flag says; the flag only keeps `requestWalk` from starting a walk.
    let cached = this.#views.get(row.id);
    row = this.#noteRow(row);
    // A cached view the row policy no longer gives is computed again.
    if (cached) cached = this.#currentView(row, cached) ?? undefined;
    // A history (non-live) result never answers a live request: native
    // runs its live-only checks (replay, skew) on the live decrypt.
    if (cached && (!live || this.#viewLive.has(row.id))) {
      this.#cb.onMessageView(row.id, cached);
      this.#refreshLateFiles(row.id);
      return;
    }
    const key = `${row.id}:${live}`;
    if (this.#decrypting.has(key)) return;
    this.#decrypting.add(key);
    this.#cb.onMessageView(row.id, { status: "pending" });
    let view: ProtectedMessageView;
    try {
      view = await this.#deps.messages.decryptRow(
        this.#rowOps,
        this.#flowPort,
        row,
        live,
        batch === null ? undefined : { batch },
      );
    } catch (err) {
      let kind: ProtectedMarkerKind;
      try {
        kind = this.#deps.messages.markerForError(err);
      } catch {
        kind = "error";
      }
      view = { status: "marker", kind };
    } finally {
      this.#decrypting.delete(key);
    }
    if (this.#disposed) return;
    if (this.#forgotten.has(row.id)) return;
    // R-W4-39: native has answered for the row; it may place the marker.
    if (place) {
      const rec = this.#channels.get(row.channelId);
      if (rec && rec.floorMarker !== null) this.#placeFloor(rec, row);
      if (rec) this.#walkForAuthor(rec, row);
    }
    // A late history result never overwrites a live one, unless that one only
    // lacked the key and this one opened the row.
    if (!live && this.#viewLive.has(row.id)) {
      if (view.status !== "ok" || !this.#lacksKey(this.#views.get(row.id))) {
        return;
      }
      this.#viewLive.delete(row.id);
    }
    if (live || (own && view.status === "ok")) this.#viewLive.add(row.id);
    // S4: a row the walk could not settle is never a final view; it is
    // decrypted again when a walk result arrives (`#rerunPending`).
    if (view.status === "pending") {
      this.#walkPending.delete(row.id);
      this.#walkPending.set(row.id, { row, live });
      if (this.#walkPending.size > VIEW_CACHE_MAX) {
        const oldest = this.#walkPending.keys().next().value;
        if (oldest !== undefined) this.#walkPending.delete(oldest);
      }
    } else {
      this.#walkPending.delete(row.id);
    }
    if (view.status === "ok") view = this.#noteFiles(row, view);
    this.#setMessageView(row.id, view);
    this.#refreshLateFiles(row.id);
  }

  // -------------------------------------------------------------------------
  // S3: the files of a view
  // -------------------------------------------------------------------------

  /** Record the files a decrypt of `row` reported, as they stand now. */
  #noteFiles(
    row: ProtectedMessageRow,
    view: Extract<ProtectedMessageView, { status: "ok" }>,
  ): ProtectedMessageView {
    this.#viewBlobs.set(row.id, blobListKey(row.blobIds));
    const files = protectedFileStates.decrypted(
      row.channelId,
      row.id,
      view.files ?? [],
      row.blobIds,
      viewAskedAt(view),
    );
    return withFiles(view, files);
  }

  /**
   * The row's blob list changed after its view was decrypted (only ever a
   * late hydrate): ask for the files again.
   */
  #refreshLateFiles(id: string): void {
    const view = this.#views.get(id);
    const row = this.#rows.get(id);
    if (!row || view?.status !== "ok" || !view.files) return;
    const list = blobListKey(row.blobIds);
    if (list === "" || list === this.#viewBlobs.get(id)) return;
    this.#background(this.#refreshFiles(row));
  }

  #recheckFiles(channelId: string, messageId: string): void {
    const row = this.#rows.get(messageId);
    if (row?.channelId === channelId) this.#background(this.#refreshFiles(row));
  }

  /**
   * One more decrypt of a row shown `ok`, for its files alone: the text, the
   * notes and the live state of the view stay, and any other result changes
   * nothing. `live: false`: native ran its live-only checks on the first.
   */
  async #refreshFiles(row: ProtectedMessageRow): Promise<void> {
    const key = `${row.id}:files`;
    if (this.#disposed || this.#decrypting.has(key)) return;
    this.#decrypting.add(key);
    let fresh: ProtectedMessageView;
    try {
      fresh = await this.#deps.messages.decryptRow(
        this.#rowOps,
        this.#flowPort,
        row,
        false,
      );
    } finally {
      this.#decrypting.delete(key);
    }
    if (this.#disposed || this.#forgotten.has(row.id)) return;
    const shown = this.#views.get(row.id);
    if (fresh.status !== "ok" || shown?.status !== "ok") return;
    if (fresh.cid !== shown.cid) return;
    const noted = this.#noteFiles(row, fresh);
    const files = noted.status === "ok" ? (noted.files ?? []) : [];
    this.#setMessageView(row.id, withFiles(shown, files));
    this.#refreshLateFiles(row.id);
  }

  /**
   * Deleted messages (MessageDelete / BulkDelete, wired by B5): drop their
   * views and dedupe state. A decrypt still in flight for one of them is
   * discarded when it settles.
   */
  forget(ids: string[]): void {
    for (const id of ids) {
      this.#views.delete(id);
      this.#viewLive.delete(id);
      this.#viewBlobs.delete(id);
      protectedFileStates.forget(id);
      this.#rows.delete(id);
      this.#floorRefused.delete(id);
      this.#walkPending.delete(id);
      this.#forgotten.add(id);
    }
    while (this.#forgotten.size > SEEN_MAX) {
      const oldest = this.#forgotten.values().next().value;
      if (oldest === undefined) break;
      this.#forgotten.delete(oldest);
    }
  }

  #setMessageView(id: string, v: ProtectedMessageView): void {
    if (v.status !== "pending") {
      this.#views.delete(id);
      this.#views.set(id, v);
      if (this.#views.size > VIEW_CACHE_MAX) {
        const oldest = this.#views.keys().next().value;
        if (oldest !== undefined) {
          this.#views.delete(oldest);
          this.#viewLive.delete(oldest);
          this.#viewBlobs.delete(oldest);
        }
      }
    }
    try {
      this.#cb.onMessageView(id, v);
    } catch {
      this.#log("error", "onMessageView threw", { messageId: id });
    }
  }

  /**
   * W4d X#5: a send answered `not_member`: `_mark_left(group,
   * "not_member")` in the lane (native still reports the group active, so
   * a refresh alone would never rejoin), then the rejoin path. Not while
   * this device's own recovery of the channel is open.
   */
  async #leaveNotMember(rec: ChannelRec): Promise<void> {
    await this.#enqueue(rec.id, async () => {
      const n = await this.#readStateDirect(rec);
      if (!n || n.state !== "active" || n.group_id === null) return;
      // The answer was about the group a recovery replaces, and the one held
      // now may be its replacement. A send after it asks again.
      if (this.#recoveryGuarded(rec)) return;
      const groupId = n.group_id;
      try {
        await this.#invoke("e2ee_text_mark_left", {
          groupId,
          reason: "not_member",
        });
        this.#log("warn", "group left", { groupId, reason: "not_member" });
      } catch (err) {
        if (isDisposed(err)) throw err;
        this.#log("warn", "mark_left failed", {
          groupId,
          type: viewTagOf(err),
        });
      }
      await this.#readStateDirect(rec);
    });
    this.#emit(rec);
    this.#background(this.ensureJoined(rec.id));
  }

  async #afterSend(rec: ChannelRec): Promise<void> {
    await this.#readState(rec);
    const n = rec.native;
    if (n && holdsCurrentGroup(n) && (n.update_due || n.update_required)) {
      await this.#commitUpdate(rec, false);
    }
  }

  // -------------------------------------------------------------------------
  // GroupOps
  // -------------------------------------------------------------------------

  /**
   * Resolves once this device holds an active leaf in the channel's open
   * group (and has committed a required Update, so a B4 retry after
   * `update_required` can call it again). Rejects with `TextFlowFailure`.
   */
  async ensureJoined(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    if (rec.stripped) throw clientFailure("flag_stripped");
    // S4 floor (a): no join intent until reload.
    if (rec.clientOutdated !== null) throw clientFailure("client_outdated");
    this.#refuseWhileRecovering(rec);
    if (rec.join) return rec.join.promise;
    await this.#readState(rec);
    const n = rec.native;
    // S2 (c): a superseded group is still `active` natively (verdict
    // `no_group`): it is never "joined"; the join path takes the successor.
    if (
      n &&
      holdsCurrentGroup(n) &&
      (rec.serverGroup === null || rec.serverGroup.group_id === n.group_id)
    ) {
      if (n.update_required) {
        await this.#commitUpdate(rec, true);
        await this.#readState(rec);
        // Never report "joined" while native still refuses to encrypt.
        if (rec.native?.update_required) {
          throw clientFailure("update_pending");
        }
      }
      return;
    }
    if (rec.join) return (rec.join as JoinState).promise;
    if (!this.#mayRejoin(rec)) throw clientFailure("rejoin_held");
    const js: JoinState = {
      promise: Promise.resolve(),
      welcome: deferred(),
      cancelled: false,
      wait: null,
      reset: false,
      backoff: 0,
    };
    rec.join = js;
    js.promise = this.#runJoin(rec, js).finally(() => {
      js.cancelled = true;
      if (rec.join === js) rec.join = null;
    });
    return js.promise;
  }

  /**
   * D21: `_group_create` + `POST /mls/groups`. A 409 Conflict naming the
   * group native derived is "created" (a retry that already landed).
   */
  async createGroup(
    channelId: string,
    supersedes: string | null,
  ): Promise<TextGroupCreated> {
    const rec = await this.#register(channelId);
    return this.#createGroup(rec, supersedes, false, null);
  }

  /**
   * The answer native gives a commit of a guarded channel, given before
   * anything is asked for: it passes by itself, so callers try again later.
   */
  #refuseWhileRecovering(rec: ChannelRec): void {
    if (!this.#recoveryGuarded(rec)) return;
    throw {
      source: "native",
      error: { type: "recovery_pending", channel_id: rec.id },
    } satisfies TextFlowFailure;
  }

  /**
   * The same for a message's files, before one is encrypted or uploaded. A
   * channel this manager does not know yet has no recovery it knows of.
   */
  refuseWhileRecovering(channelId: string): void {
    const rec = this.#channels.get(channelId);
    if (rec === undefined) return;
    this.#refuseWhileRecovering(rec);
    this.#refuseSignerRemoved(rec);
    if (this.#signerUnknown(rec)) {
      this.#askForSigner(rec);
      throw signerPending(channelId);
    }
  }

  /**
   * The channel's list was signed by an owner device that was removed since:
   * nothing is sent there until the owner repaired it. Reading, catching up
   * and letting devices in go on, which the repair may need.
   */
  #refuseSignerRemoved(rec: ChannelRec): void {
    if (rec.native?.owner_signer === "removed") {
      throw clientFailure("signer_removed");
    }
  }

  /**
   * The owner's new device is confirmed and its list isn't in yet. The new
   * list may leave out people the old one names, so nothing new is sent until
   * it is here. Everything that brings it goes on.
   */
  #signerUnknown(rec: ChannelRec): boolean {
    return rec.native?.owner_signer === "unknown";
  }

  /**
   * Whether that can be so at all: only in a channel of a Protected server,
   * or in one not read yet that may be.
   */
  #hasOwnerSigner(rec: ChannelRec): boolean {
    if (rec.native !== null) return rec.native.owner_signer !== undefined;
    return (
      this.#inProtectedServer(rec.id) ||
      this.#port.seatListServer?.(rec.id) === "not_yet"
    );
  }

  /** What native takes a message for, as last read. */
  #sendable(rec: ChannelRec): boolean {
    return rec.native?.verdict === "ok" && rec.native.self_seated;
  }

  /** The channel was deleted, or this person is no longer shown it. */
  #gone(rec: ChannelRec): boolean {
    return this.#port.channelInfo(rec.id) === null;
  }

  /**
   * Two servers claim the channel, or this device holds it or its server
   * otherwise than the server says, so whose people are in it isn't known.
   * That closes the message box, and "Retry" on a failed message must not get
   * round it.
   */
  #refuseServerConflict(rec: ChannelRec): void {
    if (this.#serverConflict(rec.id) || this.#shieldConflict(rec)) {
      throw this.#redRefusal(rec);
    }
  }

  /**
   * Whether the channel's shield is red for that reason. Only in a Protected
   * server: elsewhere there is nothing to compare, and nothing is asked.
   */
  #shieldConflict(rec: ChannelRec): boolean {
    try {
      const server = this.#port.shieldServer?.(rec.id);
      if (server === undefined) return false;
      const why = explainShield(this.#shieldInputs(rec, server));
      return why?.cause === "conflict";
    } catch {
      return this.#inProtectedServer(rec.id);
    }
  }

  /**
   * What closes the message box refuses a message that waited, too: a list
   * that failed its check. A person left in the group is native's to refuse.
   */
  #refuseAfterWait(rec: ChannelRec): void {
    const shield = this.#shieldOf(rec);
    const red =
      shield === null ||
      (shield === "unverified" && rec.native?.verdict !== "roster_mismatch");
    if (red) throw this.#redRefusal(rec);
  }

  #redRefusal(rec: ChannelRec): TextFlowFailure {
    const loud: readonly string[] = [
      ...SHIELD_LOUD_SEAT_LIST_ERRORS,
      ...SHIELD_LOUD_GROUP_ERRORS,
    ];
    const type = [rec.seatListError, this.#shownGroupError(rec)].find(
      (tag) => tag !== null && loud.includes(tag),
    );
    return type
      ? toFailure({ type, channel_id: rec.id })
      : clientFailure("not_allowed");
  }

  /** One refresh for a whole wait; later ones come with the usual reads. */
  #askForSigner(rec: ChannelRec): void {
    if (rec.signerAsked) return;
    rec.signerAsked = true;
    this.#background(this.refresh(rec.id, "send_refused"));
  }

  /**
   * The next state read, whoever makes it; one of its own when none comes for
   * a while, so that no wait hangs on a missed event.
   */
  #nextState(rec: ChannelRec): Promise<void> {
    if (rec.stateWait !== null) return rec.stateWait.promise;
    const next = deferred();
    rec.stateWait = next;
    this.#background(
      this.#sleep(SEND_WAIT_READ_MS).then(async () => {
        if (rec.stateWait !== next) return;
        if (!this.#gone(rec)) await this.#readState(rec);
        // A read that failed ends this turn as well
        if (rec.stateWait === next) this.#endStateWait(rec);
        this.#emit(rec);
      }),
    );
    return next.promise;
  }

  #endStateWait(rec: ChannelRec): void {
    rec.stateWait?.resolve();
    rec.stateWait = null;
  }

  /**
   * Until waiting sends can go on, or have to be refused, or `stop` fires.
   * The new list may leave people out: native takes nothing before they are
   * out of the group, so that is waited for too, a limited time.
   */
  async #sendsAgain(rec: ChannelRec, stop?: AbortSignal): Promise<void> {
    if (this.#signerUnknown(rec)) this.#askForSigner(rec);
    const over = deferred();
    const ends = [this.#abort.signal, ...(stop ? [stop] : [])];
    for (const s of ends) s.addEventListener("abort", over.resolve);
    let removal: Promise<void> | null = null;
    let late = false;
    try {
      while (!late && !ends.some((s) => s.aborted)) {
        if (rec.stripped || this.#gone(rec)) break;
        if (!this.#signerUnknown(rec)) {
          if (rec.native?.verdict !== "roster_mismatch") break;
          if (rec.native.owner_signer === "removed") break;
          removal ??= this.#sleep(REMOVAL_WAIT_MS).then(
            () => {
              late = true;
            },
            () => undefined,
          );
        }
        await Promise.race([
          this.#nextState(rec),
          over.promise,
          ...(removal ? [removal] : []),
        ]);
      }
    } finally {
      for (const s of ends) s.removeEventListener("abort", over.resolve);
    }
    this.#checkAlive();
  }

  /**
   * `SendOps`: asked right before every message POST, so a first one, a
   * repeated one and one stored before a reload alike. Native is asked anew:
   * a confirmation or a removal changes its answer at once, the state held
   * here only with the next read. Asked a few times; an answer that does not
   * come refuses. Servers that disagree about the channel refuse as well.
   */
  async postRefusal(channelId: string): Promise<TextFlowFailure | null> {
    const rec = this.#channels.get(channelId);
    if (rec === undefined) return null;
    try {
      this.#refuseServerConflict(rec);
      if (!this.#hasOwnerSigner(rec)) return null;
      const read = () =>
        this.#enqueue(rec.id, async () => {
          const before = rec.stateReads;
          await this.#readStateDirect(rec);
          return rec.stateReads !== before;
        });
      for (let tries = 1; !(await read()); tries++) {
        if (tries >= POST_READ_TRIES) throw clientFailure("state_unavailable");
        await this.#sleep(publishBackoffMs(tries - 1));
      }
      this.#checkAlive();
      this.#refuseServerConflict(rec);
      const unknown = this.#signerUnknown(rec);
      if (!unknown && rec.native?.owner_signer !== "removed") return null;
      this.#emit(rec);
      this.#refuseSignerRemoved(rec);
      this.#askForSigner(rec);
      return signerPending(channelId);
    } catch (err) {
      return toFailure(err);
    }
  }

  /**
   * `e2ee_text_encrypt` for the message flows. Native gives the same answer
   * when it knows of a recovery this manager does not: the state is read
   * again then, so the composer says it too.
   */
  async #encryptUnlessRecovering<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    const { channelId } = args as TextCommandArgs["e2ee_text_encrypt"];
    this.refuseWhileRecovering(channelId);
    try {
      // Asked again whenever it is issued: a recovery can begin while the
      // command waits its turn.
      return await this.#gated(
        cmd,
        () => this.#port.invoke(cmd, args),
        () => this.refuseWhileRecovering(channelId),
      );
    } catch (err) {
      const rec = this.#channels.get(channelId);
      if (viewTagOf(err) === "recovery_pending" && rec !== undefined) {
        this.#background(this.#readState(rec).then(() => this.#emit(rec)));
      }
      throw err;
    }
  }

  /**
   * `createGroup`, plus the S2 recovery successor (`recovery: true` with
   * the superseded generation, design 6.3; only `#recover` and
   * `recoverChannel` pass it). `limitIsFinal`: the server's daily limit is
   * the caller's to report, not waited out here.
   */
  async #createGroup(
    rec: ChannelRec,
    supersedes: string | null,
    recovery: boolean,
    supersedesGeneration: number | null,
    limitIsFinal = false,
  ): Promise<TextGroupCreated> {
    const channelId = rec.id;
    // S4 floor (a): no create until reload.
    if (rec.clientOutdated !== null) throw clientFailure("client_outdated");
    let created: TextGroupCreated;
    try {
      created = await this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_group_create", {
          channelId,
          userId: this.#port.selfUserId,
          supersedes,
          recovery,
          supersedesGeneration,
        }),
      );
    } catch (err) {
      throw toFailure(err);
    }
    // (h) Indexed before the server (or any envelope) can name it.
    this.#report(channelId, created.group_id, created.generation, "create");
    // (a, OR-3) native's payload as received, plus the shell protocol.
    const body: TextCreateGroupBody = {
      ...created.payload,
      protocol: TEXT_PROTOCOL,
    };
    for (let failures = 0; ; failures++) {
      const r = await this.#api("POST", "/mls/groups", body);
      if (r !== null && is2xx(r.status)) break;
      const refusal = r !== null ? joinRefusal(r) : null;
      if (r !== null && refusal?.kind === "outdated") {
        this.#markOutdated(rec, refusal.min);
        throw serverFailure(r);
      }
      if (r !== null && r.status === 409) {
        const b = r.body;
        if (
          isRecord(b) &&
          b.result === "Conflict" &&
          b.open_group_id === created.group_id
        ) {
          break;
        }
        this.#background(this.refresh(channelId, "commit"));
        throw serverFailure(r);
      }
      if (r !== null && is4xx(r.status) && r.status !== 429) {
        throw serverFailure(r);
      }
      if (
        limitIsFinal &&
        r !== null &&
        r.status === 429 &&
        errorTypeOf(r.body) === "InSlowmode"
      ) {
        throw serverFailure(r);
      }
      if (failures >= CREATE_RETRY_BUDGET) {
        throw r === null
          ? ({ source: "transport" } as const)
          : serverFailure(r);
      }
      await this.#sleep(
        (r !== null ? retryAfterMs(r) : null) ?? publishBackoffMs(failures),
      );
    }
    this.#createPosted.add(created.group_id);
    // X#1: this device's successor (a higher generation) is accepted: the
    // poisoned group's sticky loud tag is reset (D21).
    this.#clearStickyBelow(rec, created.generation);
    this.#log("info", "text group created", {
      channelId,
      groupId: created.group_id,
      generation: created.generation,
    });
    // S4 (3.14.6 step 1): the creator of a successor writes the bridge
    // link, holder (G', 0) with no candidates. Never in the create's way.
    if (supersedes !== null && this.#linksOn()) {
      this.#background(
        this.#buildLink(rec, created.group_id, 0, [], rec.historyCtl.signal),
      );
    }
    await this.refresh(channelId, "commit");
    return created;
  }

  /** `_remove` + submit (owner unseat, rejoin rule 6, pending removals). */
  async removeDevices(
    channelId: string,
    targets: MlsMemberDevice[],
    opts: RemoveDevicesOptions,
  ): Promise<void> {
    const rec = await this.#register(channelId);
    await this.#removeInner(rec, targets, opts.rejoinIntent);
  }

  /** Gap-refetch and process commits until `toEpoch` (or rejects). */
  async catchUp(
    channelId: string,
    toEpoch: number,
    groupId: string,
  ): Promise<void> {
    const rec = await this.#register(channelId);
    const ok = await this.#enqueue(rec.id, () =>
      this.#catchUpInner(rec, toEpoch, groupId),
    );
    if (!ok) throw clientFailure("catch_up_incomplete");
  }

  /**
   * D8 refresh; concurrent calls coalesce. Never rejects (logs). FX-J2
   * NEW-5: the pass re-run for coalesced calls takes the strongest reason
   * seen (`coalescedRefreshReason`), so a stored-admit reason is never
   * absorbed by a running pass that does not admit.
   */
  refresh(channelId: string, reason: TextRefreshReason): Promise<void> {
    return this.#register(channelId).then((rec) => {
      if (rec.refreshing) {
        rec.refreshAgain = true;
        rec.refreshAgainReason =
          rec.refreshAgainReason === null
            ? reason
            : coalescedRefreshReason(rec.refreshAgainReason, reason);
        return rec.refreshing;
      }
      rec.refreshes += 1;
      let pass = reason;
      const run = (async () => {
        try {
          for (;;) {
            rec.refreshAgain = false;
            rec.refreshAgainReason = null;
            await this.#refreshOnce(rec, pass);
            if (!rec.refreshAgain || this.#disposed) break;
            pass = coalescedRefreshReason(pass, rec.refreshAgainReason ?? pass);
          }
        } catch (err) {
          if (!isDisposed(err)) {
            this.#log("warn", "refresh failed", {
              channelId,
              reason: pass,
              type: viewTagOf(err),
            });
          }
        } finally {
          rec.refreshing = null;
        }
      })();
      rec.refreshing = run;
      return run;
    });
  }

  // -------------------------------------------------------------------------
  // Owner change (D15) and recreate (D21)
  // -------------------------------------------------------------------------

  async confirmOwnerChange(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    const info = this.#port.channelInfo(channelId);
    const signer = rec.native?.owner_pin?.pending_signer ?? null;
    try {
      await this.#invoke("e2ee_text_owner_confirm_change", {
        channelId,
        channelName: info?.name ?? null,
        displayNames: this.#port.displayNames(signer ? [signer.user_id] : []),
      });
    } catch (err) {
      // Declined: nothing changed. OwnerChanged{same_user:false}: final in
      // S1. Either way the parked envelopes stay parked.
      this.#emit(rec);
      throw toFailure(err);
    }
    rec.ownerChangePending = false;
    // OR-10: the next verify tells whether this confirm settled it.
    rec.confirmedSigner = signer?.same_user === true ? signer.device_id : null;
    // D15: re-run GET .../seats + _seat_list_verify, then reprocess. FXF:
    // of the parked Welcomes only the latest for the server's current
    // group is; the rest are acked and dropped, never replayed.
    rec.confirmInFlight = true;
    try {
      await this.refresh(channelId, "owner_confirmed");
    } finally {
      rec.confirmInFlight = false;
    }
    await this.#replayParked(rec);
    // FXF: a join waiting on a parked Welcome looks again within a step.
    this.#resetJoinBackoff(rec, "confirm");
    this.#emit(rec);
  }

  /**
   * D15 replay of the parked envelopes: a confirm's, or (FXP MJ-3) an owner
   * change native settled without one (`#replayIfSettled`).
   */
  async #replayParked(rec: ChannelRec): Promise<boolean> {
    rec.parkedUnderPending = false;
    let reparked = false;
    const { replay: parked, dropped } = parkedReplay(
      rec.parked.splice(0),
      rec.serverGroup?.group_id ?? null,
    );
    // FXP F-L7: until the replay settles the join reads its Welcome as
    // still parked (no intent races the Welcome being replayed).
    const token = ++this.#replayTokens;
    rec.replaying.set(token, parked);
    await this.#enqueue(rec.id, async () => {
      if (dropped.length > 0) {
        this.#log("info", "stale parked welcomes dropped", {
          channelId: rec.id,
          count: dropped.length,
        });
        await this.#ack(dropped.map((p) => p.id));
        for (const p of dropped) this.#markSeen(p.id);
      }
      for (let i = 0; i < parked.length; i++) {
        const r = await this.#processWire(rec, parked[i], 0);
        if (r === "parked") {
          // Re-parked (a later owner change): keep the rest behind it.
          rec.parked.push(...parked.slice(i + 1));
          reparked = true;
          return;
        }
      }
    }).finally(() => {
      rec.replaying.delete(token);
    });
    return reparked;
  }

  async recreateGroup(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    this.#refuseWhileRecovering(rec);
    const supersedes =
      rec.serverGroup?.group_id ?? rec.native?.group_id ?? null;
    await this.createGroup(channelId, supersedes);
    rec.welcomeRetriesExhausted = false;
    rec.recreateAvailable = false;
    this.#resetLeafMissing(rec, "recreate");
    this.#emit(rec);
  }

  // -------------------------------------------------------------------------
  // Inbound: envelopes and join requests
  // -------------------------------------------------------------------------

  /** A routed text envelope (B5 after `routeMls` → `text`). */
  onEnvelope(env: TextEnvelope): void {
    if (this.#disposed) return;
    if (this.#seen.has(env.id) || this.#queued.has(env.id)) return;
    this.#queued.add(env.id);
    // Routing metadata never reaches native (A1 ruling 6).
    const wire = toWireEnvelope(env);
    const rec = this.#recForGroup(wire.group_id);
    if (rec && rec.parked.length > 0) {
      // An owner change is pending: keep order behind the parked envelope.
      rec.parked.push(wire);
      return;
    }
    this.#background(this.#enqueueEnvelope(rec, wire));
  }

  #enqueueEnvelope(rec: ChannelRec | null, wire: TextWireEnvelope) {
    return this.#enqueue(rec ? rec.id : `group:${wire.group_id}`, () =>
      this.#processWire(rec, wire, 0),
    );
  }

  /** A join request for an indexed group (D19 admission). */
  onJoinRequest(req: MlsJoinRequest, rejoin: boolean): void {
    const rec = this.#channels.get(req.channel_id);
    if (rec !== undefined && this.#inProtectedServer(req.channel_id)) {
      this.#collectAdmission(rec, { request: req, rejoin });
      return;
    }
    this.#background(this.#admit(req, rejoin));
  }

  // -------------------------------------------------------------------------
  // Envelope processing (runs INSIDE the channel lane)
  // -------------------------------------------------------------------------

  /**
   * `catchUpTip` (b): the server's current epoch while `#catchUpInner`
   * pages commits; null for a live envelope (native's S1 path).
   * `caughtUp` (S4): the envelope is a row of a catch-up page (the tip may
   * be null there too), so its link duty is the batched pass, not a live
   * one.
   */
  async #processWire(
    laneRec: ChannelRec | null,
    wire: TextWireEnvelope,
    depth: number,
    catchUpTip: number | null = null,
    caughtUp = false,
  ): Promise<ProcessResult> {
    const synth = isSynthTextEnvelopeId(wire.id);
    const ids = { groupId: wire.group_id, envelopeId: wire.id };
    if (depth === 0 && laneRec && laneRec.parked.length > 0) {
      // D15: an owner change is pending; keep order behind it.
      laneRec.parked.push(wire);
      return "parked";
    }
    // D4: native stays authoritative. A commit for an indexed id that
    // native knows as a CALL group (M9 squat) is refused loudly, unacked.
    if (wire.content_type === "mls_commit") {
      let kind: TextCommandResult["e2ee_mls_group_kind"] = null;
      try {
        kind = await this.#invoke("e2ee_mls_group_kind", {
          groupId: wire.group_id,
        });
      } catch (err) {
        if (viewTagOf(err) === "busy") return this.#hold(laneRec, wire);
        this.#log("warn", "group kind query failed", {
          ...ids,
          type: viewTagOf(err),
        });
      }
      if (kind === "call") {
        this.#log("error", "wrong group kind", ids);
        const rec = laneRec ?? this.#recForGroup(wire.group_id);
        if (rec) this.#setGroupError(rec, "wrong_group_kind", wire.group_id);
        this.#queued.delete(wire.id);
        return "dropped";
      }
    }
    // FX-R: a second copy of a Welcome this device already processed (the
    // S2-D29 fetched copy, then the mailbox copy, or the reverse) would be
    // refused as unsolicited and raise the D22 toast: acked and dropped.
    if (wire.content_type === "mls_welcome") {
      const rec = laneRec ?? this.#recForGroup(wire.group_id);
      if (rec && (await this.#welcomeAlreadyHeld(rec, wire))) {
        this.#log("info", "duplicate welcome dropped", ids);
        if (!synth) await this.#ack([wire.id]);
        this.#markSeen(wire.id);
        return "dropped";
      }
    }
    await this.#ensureOwnPins(false);
    // Devices pinned in this pass (`pinRetryKey`), and whether a refused
    // Welcome was already processed once more after its pin (MJ-1).
    const pinned = new Set<string>();
    let rerun = false;
    for (;;) {
      let out: TextProcessOutcome;
      try {
        out = await this.#invoke("e2ee_text_process", {
          envelope: wire,
          userId: this.#port.selfUserId,
          catchUpTip,
        });
      } catch (err) {
        let verdict = classifyTextEnvelopeError(err);
        const native = nativeErrorOf(err);
        if (
          verdict.action === "pin_identities_retry" &&
          native?.type === "identity_pin_required" &&
          pinRetryAllowed(wire.content_type, pinned, native)
        ) {
          // D18: pin that user's listing and retry: a commit ONCE (D28), a
          // Welcome once per device native names (FXP F-L6: one unpinned
          // leaf per refusal; a device named twice ends the pass).
          pinned.add(pinRetryKey(native));
          await this.#pinFor(native.user_id, [native.device_id]);
          continue;
        }
        const rec = laneRec ?? this.#recForGroup(wire.group_id);
        // FXP F-L7: a Welcome for the server's current group whose list
        // signer holds no leaf, while native holds a pending signer, waits
        // for that confirm (native's step 8 reads the HELD list; the pending
        // signer's leaf is the one the roster holds). Parked, unacked and
        // not counted toward 6c: a discard would rejoin, and members would
        // evict and re-add this device for a Welcome the confirm admits.
        // Native's state is re-read here (in the lane), never assumed. MJ-3:
        // only a same-user pending signer parks it (the one a confirm can
        // settle); another user's keeps the S1 handling (6c, locked notice).
        if (
          rec &&
          verdict.action === "signer_leaf_missing_retry" &&
          wire.content_type === "mls_welcome" &&
          rec.serverGroup?.group_id === wire.group_id
        ) {
          rec.slmSeen = { groupId: wire.group_id, epoch: wire.epoch };
          await this.#readStateDirect(rec);
          if (this.#ownerChangePending(rec)) {
            this.#log("info", "welcome waits for the owner change", ids);
            verdict = { ack: false, action: "park_owner_change" };
            rec.parkedUnderPending = true;
          }
        }
        // FXP F-L6 (MJ-1): `unknown_identity` is native's spent pin budget
        // for this (group, epoch, device), never a verdict on the device.
        // The refused device is pinned once now; when its listing answered
        // (pinned, already pinned or not listed: the pin call does not say
        // which), `_process` runs once more in this pass and native decides.
        const refused = welcomeRefusalOf(err, wire);
        if (
          refused !== null &&
          refused.reason === "unknown_identity" &&
          !rerun &&
          (await this.#pinFor(refused.userId, [refused.deviceId])) ===
            "answered"
        ) {
          rerun = true;
          this.#log("info", "refused welcome processed once more", ids);
          continue;
        }
        // FXP F-L6: a refused Welcome is the loud alarm (M2) and the source
        // of its paced rejoin (M1), persisted with its pace (m-a).
        if (rec && refused) {
          this.#noteRefusal(rec, {
            ...refused,
            retryable: refusalRetryable(refused.reason),
          });
        }
        if (
          rec &&
          verdict.action === "park_owner_change" &&
          native?.type === "owner_changed" &&
          native.same_user
        ) {
          rec.parkedUnderPending = true;
        }
        const tag = viewTagOf(err);
        this.#log("warn", "process failed", { ...ids, type: tag });
        this.#recordGroupError(rec, verdict.groupError, tag, wire.group_id);
        if (verdict.ack) {
          await this.#ack([wire.id]);
          this.#markSeen(wire.id);
        }
        return this.#envelopeAction(rec, wire, verdict, depth);
      }
      if (!synth) await this.#ack([wire.id]);
      this.#markSeen(wire.id);
      await this.#onOutcome(out, caughtUp ? "catch_up" : "live");
      return "ok";
    }
  }

  /**
   * FX-R: native's `_state` holds `wire`'s group, active, at or past the
   * Welcome's epoch. Native state only (never server data), re-read before
   * a drop is decided. Any other Welcome (another group, a later epoch,
   * a group not held) goes to native as before, refusal and toast included.
   */
  async #welcomeAlreadyHeld(
    rec: ChannelRec,
    wire: TextWireEnvelope,
  ): Promise<boolean> {
    const holds = (n: TextChannelState | null) =>
      n !== null &&
      n.state === "active" &&
      n.group_id === wire.group_id &&
      n.epoch !== null &&
      n.epoch >= wire.epoch;
    if (!holds(rec.native)) return false;
    return holds(await this.#readStateDirect(rec));
  }

  /** Runs inside the channel lane (`#processWire`'s caller holds it). */
  async #envelopeAction(
    rec: ChannelRec | null,
    wire: TextWireEnvelope,
    verdict: TextEnvelopeVerdict,
    depth: number,
  ): Promise<ProcessResult> {
    const ids = { groupId: wire.group_id, envelopeId: wire.id };
    switch (verdict.action) {
      case "catch_up": {
        // Never skip ahead: gap-refetch to this envelope's epoch, then
        // reprocess it once (a duplicate is acked as processed).
        if (rec && depth === 0) {
          const ok = await this.#catchUpInner(rec, wire.epoch, wire.group_id);
          if (ok || rec.native?.group_id === wire.group_id) {
            return this.#processWire(rec, wire, depth + 1);
          }
        }
        return this.#hold(rec, wire);
      }
      case "park_owner_change":
        if (!rec) return this.#hold(rec, wire);
        // W4d X#9: a catch-up re-reads the same commit on every refresh;
        // park it once per (group, epoch) and per id.
        if (
          rec.parked.some(
            (p) =>
              p.id === wire.id ||
              (p.content_type === "mls_commit" &&
                wire.content_type === "mls_commit" &&
                p.group_id === wire.group_id &&
                p.epoch === wire.epoch),
          )
        ) {
          this.#queued.delete(wire.id);
        } else {
          rec.parked.push(wire);
        }
        rec.ownerChangePending = true;
        this.#emit(rec);
        return "parked";
      case "rejoin":
      case "join":
        if (!rec) return "dropped";
        // (e) S2-D31 `catch_up_leaf_unresolvable`: native rolled back and
        // did NOT move the group to `left`; `_mark_left` FIRST (in this
        // lane), or the rejoin would find the group still active.
        if (verdict.action === "rejoin" && verdict.markLeft !== undefined) {
          const reason = verdict.markLeft;
          try {
            await this.#invoke("e2ee_text_mark_left", {
              groupId: wire.group_id,
              reason,
            });
            this.#log("warn", "group left", { groupId: wire.group_id, reason });
          } catch (err) {
            if (isDisposed(err)) throw err;
            this.#log("warn", "mark_left failed", {
              ...ids,
              type: viewTagOf(err),
            });
          }
          this.#noteForcedLeave(rec);
          await this.#readStateDirect(rec);
          this.#emit(rec);
          if (!this.#mayRejoin(rec)) return "dropped";
        }
        this.#background(this.ensureJoined(rec.id));
        return "dropped";
      case "signer_leaf_missing_retry":
        // The joiner discards the Welcome; its join loop retries the intent.
        // FXF: counted only toward the budget of that Welcome's group, the
        // server's current one, under the list signer held now.
        if (rec && !this.#bindLeafMissing(rec, wire.group_id)) {
          return "dropped";
        }
        if (rec) {
          rec.signerLeafMissingRetries += 1;
          this.#emit(rec);
        }
        return "dropped";
      case "await_successor":
        if (rec && this.#isSigner(rec)) {
          this.#background(this.#createSuccessor(rec));
        }
        return "dropped";
      case "drop":
        return "dropped";
      case "drop_unexpected_content":
        this.#log("error", "unexpected content", ids);
        return "dropped";
      case "drop_unsolicited_welcome":
        this.#log("warn", "unsolicited welcome", ids);
        try {
          this.#port.notify("unsolicited_welcome");
        } catch {
          this.#log("error", "notify threw", ids);
        }
        return "dropped";
      case "refuse_wrong_kind":
        this.#log("error", "wrong group kind", ids);
        this.#queued.delete(wire.id);
        return "dropped";
      case "pin_identities_retry":
      case "hold":
        return this.#hold(rec, wire);
    }
  }

  /**
   * Not acked; retried after a backoff, at most `HOLD_RETRY_BUDGET` times.
   * Then it is left unacked (the server keeps it for the next drain).
   */
  #hold(rec: ChannelRec | null, wire: TextWireEnvelope): ProcessResult {
    if (isSynthTextEnvelopeId(wire.id)) return "held";
    const n = this.#holds.get(wire.id) ?? 0;
    if (n >= HOLD_RETRY_BUDGET) {
      this.#holds.delete(wire.id);
      this.#queued.delete(wire.id);
      this.#log("warn", "envelope left unacked", {
        groupId: wire.group_id,
        envelopeId: wire.id,
      });
      return "held";
    }
    this.#holds.set(wire.id, n + 1);
    this.#background(
      this.#sleep(publishBackoffMs(n)).then(() =>
        this.#enqueueEnvelope(rec ?? this.#recForGroup(wire.group_id), wire),
      ),
    );
    return "held";
  }

  /** Handle a successful `_process` / `_commit_won` (inside the lane). */
  async #onOutcome(
    out: TextProcessOutcome,
    origin: OutcomeOrigin = "live",
  ): Promise<void> {
    // LOW-2: native names the channel. One this manager has not registered
    // is dropped, never routed by the outcome's group id instead.
    const rec = this.#channels.get(out.channel_id);
    if (!rec) {
      this.#log("warn", "outcome for an unregistered channel dropped", {
        channelId: out.channel_id,
        groupId: out.group_id,
      });
      return;
    }
    const now = this.#port.now();
    for (const d of out.new_devices) {
      this.#marker(rec, {
        kind: "new_device",
        channelId: rec.id,
        groupId: out.group_id,
        epoch: out.epoch,
        userId: d.user_id,
        deviceId: d.device_id,
        atMs: now,
      });
    }
    // Forced-removal marker: a removed user the server listed as a pending
    // removal while still on the held seat list (owner unseats take the
    // user off the list first). GUESS: native reports no "forced" flag.
    const pending = new Set(
      (rec.serverGroup?.group_id === out.group_id
        ? rec.serverGroup.pending_removals
        : []
      ).map((p) => p.user_id),
    );
    const listed = new Set(rec.native?.seat_list?.seats ?? []);
    const forced = new Set<string>();
    for (const d of out.removed) {
      if (pending.has(d.user_id) && listed.has(d.user_id))
        forced.add(d.user_id);
    }
    for (const userId of forced) {
      this.#marker(rec, {
        kind: "forced_removal",
        channelId: rec.id,
        groupId: out.group_id,
        epoch: out.epoch,
        userId,
        atMs: now,
      });
    }
    // FXP F-L6 (M2): native joined a group by Welcome, or accepted a
    // Welcome or commit of the refused group: the refusal alarm is over.
    // For the refused group the join block its sticky tag held ends too (it
    // came from a Welcome, never from a group held; another group's sticky
    // tag keeps the X#1 rule).
    const refusal = rec.welcomeRefusal;
    if (
      refusal !== null &&
      (out.kind === "welcome_joined" || refusal.groupId === out.group_id)
    ) {
      rec.welcomeRefusal = null;
      const sticky = rec.stickyGroupError;
      if (
        sticky !== null &&
        sticky.tag === "mls_leaf_rejected" &&
        sticky.groupId === out.group_id
      ) {
        rec.stickyGroupError = null;
      }
    }
    if (out.kind === "welcome_joined") {
      this.#resetLeafMissing(rec, "joined");
      rec.welcomeRetriesExhausted = false;
      rec.recreateAvailable = false;
      rec.slmSeen = null;
      rec.refusalLift = null;
      rec.newerAddTried = null;
      // FXP F-L6 (m-c): the refused devices' pace of that group starts over.
      if (this.#refusalPaces(rec).some((p) => p.groupId === out.group_id)) {
        this.#writePaces(rec, null, out.group_id);
      }
      // (f) Joined: a recorded capacity refusal is over.
      rec.capacity = null;
      this.#keepForcedLeaves(
        rec,
        forcedLeaveJoined(rec.forcedLeaves, this.#port.now()),
      );
      const js = rec.join;
      if (js) {
        // Eviction-loop guard: a processed Welcome cancels every retry.
        js.cancelled = true;
        js.welcome.resolve();
      }
      const extra = this.#cb as Partial<ProtectedTextManagerExtraCallbacks>;
      try {
        extra.onWelcomeJoined?.(rec.id, out.group_id);
      } catch {
        this.#log("error", "onWelcomeJoined threw", { channelId: rec.id });
      }
    }
    // D26: `_state` after each processed envelope.
    await this.#readStateDirect(rec);
    // X#1, after the state read so native's generation of a joined group
    // decides a sticky clear (LOW-2).
    this.#clearGroupError(rec, out);
    this.#emit(rec);
    // S4: the history link this device may owe for the new epoch.
    this.#historyAfterOutcome(rec, out, origin);
    // (i) An adoption from the commit's embedded list told this owner.
    this.#noteOwnerNotice(rec, out.owner_notice);
    if (out.removed_self) this.#background(this.ensureJoined(rec.id));
    // W4-3: a fresh leaf commits its Update promptly.
    if (out.kind === "welcome_joined") {
      this.#background(this.#commitUpdate(rec, true));
      // Rows decrypted before this Welcome named a group not held yet.
      this.#redecryptJoined(rec, out.group_id);
    }
    // D8: refresh after every processed commit.
    if (out.kind !== "duplicate") {
      this.#background(this.refresh(rec.id, "commit"));
    }
  }

  // -------------------------------------------------------------------------
  // Refresh (D8, D24, D26)
  // -------------------------------------------------------------------------

  async #refreshOnce(rec: ChannelRec, reason: TextRefreshReason) {
    await this.#ensureOwnPins(false);
    const [seatsRes, groupRes] = await Promise.all([
      this.#api("GET", `/channels/${rec.id}/seats`),
      this.#api("GET", `/mls/channels/${rec.id}/text_group`),
    ]);
    // W4d X#3: only a snapshot fetched in THIS pass is verified; after a
    // failed GET the older snapshot is kept for display, never re-verified
    // (native may have adopted a newer list since: a false rollback).
    let fresh: ProtectedSeatsResponse | null = null;
    if (seatsRes !== null && is2xx(seatsRes.status)) {
      fresh = parseSeats(seatsRes.body);
      if (fresh) {
        this.#reportSeats(rec, fresh);
        rec.seats = fresh;
      }
    }
    rec.openGroupRead = false;
    if (groupRes !== null && is2xx(groupRes.status)) {
      const g = parseTextGroup(groupRes.body);
      if (g) {
        rec.openGroupRead = true;
        // (h) A create's 409 names `open_group_id` without a generation
        // (v0/mls.rs `Conflict`); it is indexed here, by the refresh that
        // path runs before any join.
        this.#report(rec.id, g.group_id, g.generation, "text_group");
        rec.serverGroup = g;
        rec.serverGroupMissing = false;
        this.#noteOwnIntent(rec, g);
      }
    } else if (saysNotFound(groupRes)) {
      rec.serverGroup = null;
      rec.serverGroupMissing = true;
    }
    const held =
      fresh === null
        ? { verify: true, settled: false }
        : await this.#settleRecovery(rec, seatsRes?.body);
    if (fresh?.list && held.verify) await this.#verifySeats(rec, fresh, true);
    await this.#readState(rec);
    this.#endSuperseded(rec);
    this.#refreshOwnDevices(rec);
    this.#emit(rec);
    this.#watchRecovery(rec);
    // The guard turned every request away without a retry of its own, so the
    // pass that lifts it lets the waiting members in.
    this.#afterRefresh(rec, held.settled ? "manual" : reason);
  }

  /**
   * `_seat_list_verify` with the server's `as_of_*` (D24; `withAsOf` false
   * only for the D26 first-sight verify of a channel with no local group).
   * Records `seatListError`; null after a success.
   */
  async #verifySeats(
    rec: ChannelRec,
    seats: ProtectedSeatsResponse,
    withAsOf: boolean,
    retried = false,
    staleRefetches = 0,
  ): Promise<void> {
    const list = seats.list;
    if (!list) return;
    const owner = this.#port.channelInfo(rec.id)?.serverOwnerId ?? null;
    if (owner === null) {
      this.#log("warn", "verify skipped: server owner unknown", {
        channelId: rec.id,
      });
      return;
    }
    if (this.#serverConflict(rec.id)) {
      this.#log("warn", "verify skipped: servers disagree about the channel", {
        channelId: rec.id,
      });
      return;
    }
    const server = this.#port.seatListServer?.(rec.id) ?? null;
    const held =
      server === "not_yet"
        ? (rec.native ?? (await this.#readState(rec)))
        : null;
    if (server === "not_yet" && (held?.seat_list ?? null) === null) {
      // The first list decides which owner device native takes as known.
      // Nothing is shown or sent here meanwhile: no list is held.
      this.#awaitServer(rec.id);
      return;
    }
    // F-L4b: the server's `list.authority` rides along whatever the signer
    // (the owner flow's `withAuthority` rule): a body naming an authority
    // verifies only with it, so a recovery list reaches the 4.7 owner-change
    // review. A malformed one is omitted, never passed: native then refuses
    // a body naming an authority (authority_invalid, loud).
    const authority = servedAuthority(list.authority);
    if (authority === undefined) {
      this.#log("warn", "seat list authority malformed: omitted", {
        channelId: rec.id,
      });
    }
    const args: TextCommandArgs["e2ee_text_seat_list_verify"] = {
      channelId: rec.id,
      list: {
        body: list.body,
        signature: list.signature,
        signer_user_id: list.signer_user_id,
        signer_device_id: list.signer_device_id,
        ...(authority ? { authority } : {}),
      },
      handovers: Array.isArray(list.handovers) ? list.handovers : [],
      serverOwnerId: owner,
      asOfEpoch: withAsOf ? seats.as_of_epoch : null,
      asOfGroupId: withAsOf ? seats.as_of_group_id : null,
      asOfGeneration: withAsOf ? (seats.as_of_generation ?? null) : null,
      ...(server === "not_yet" ? null : server),
    };
    // OR-10: only the verify right after a confirm can show it unsettled.
    const confirmed = rec.confirmedSigner;
    rec.confirmedSigner = null;
    try {
      const verdict = await this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_seat_list_verify", args),
      );
      rec.seatListError = null;
      rec.ownerChangeUnlisted = null;
      rec.ownerRemoved = false;
      rec.ownerUnknownStored = false;
      this.#noteOwnerNotice(rec, verdict.owner_notice);
      return;
    } catch (err) {
      if (isDisposed(err)) throw err;
      const tag = viewTagOf(err);
      const native = nativeErrorOf(err);
      this.#log("warn", "seat list verify failed", {
        channelId: rec.id,
        type: tag,
      });
      switch (tag) {
        // recovery_pending: this device's own recovery is not read back yet.
        // It passes by itself and says nothing about the served list.
        case "busy":
        case "recovery_pending":
          return;
        case "recovery_superseded":
          // Another list won and native dropped its own: this one is now
          // read as any served list.
          this.#noteSuperseded(rec);
          if (!retried) {
            rec.confirmedSigner = confirmed;
            return this.#verifySeats(
              rec,
              seats,
              withAsOf,
              true,
              staleRefetches,
            );
          }
          break;
        case "mls_epoch_gap":
          // D24: catch up to as_of_epoch, re-verify ONCE.
          if (
            !retried &&
            seats.as_of_epoch !== null &&
            seats.as_of_group_id !== null
          ) {
            const groupId = seats.as_of_group_id;
            const to = seats.as_of_epoch;
            await this.#enqueue(rec.id, () =>
              this.#catchUpInner(rec, to, groupId),
            );
            rec.confirmedSigner = confirmed;
            return this.#verifySeats(
              rec,
              seats,
              withAsOf,
              true,
              staleRefetches,
            );
          }
          break;
        case "identity_pin_required":
          if (!retried && native?.type === "identity_pin_required") {
            await this.#pinFor(native.user_id, [native.device_id]);
            rec.confirmedSigner = confirmed;
            return this.#verifySeats(
              rec,
              seats,
              withAsOf,
              true,
              staleRefetches,
            );
          }
          break;
        case "seat_list_rollback":
          // W4d X#3: a snapshot older than the held group epoch is stale,
          // not a rollback: re-GET (bounded), never record the loud tag.
          // Nothing is adopted from the older list (native refused it).
          if (withAsOf && (await this.#staleSnapshot(rec, seats))) {
            if (staleRefetches < STALE_SEATS_REFETCH_BUDGET) {
              const r = await this.#api("GET", `/channels/${rec.id}/seats`);
              const next =
                r !== null && is2xx(r.status) ? parseSeats(r.body) : null;
              if (next) {
                this.#reportSeats(rec, next);
                rec.seats = next;
              }
              if (next?.list) {
                rec.confirmedSigner = confirmed;
                return this.#verifySeats(
                  rec,
                  next,
                  withAsOf,
                  retried,
                  staleRefetches + 1,
                );
              }
            }
            this.#log("warn", "stale seat snapshot: rollback not recorded", {
              channelId: rec.id,
            });
            return;
          }
          break;
        case "owner_changed":
          rec.ownerChangePending = true;
          // OR-10 (4.7, FX2-D): the confirm resolved, yet the same-user
          // signer device is again unsettled: it is not on the carried
          // authority's owner devices. Review is withheld for it until the
          // list or the pin changes (`#ownerKey`).
          if (
            native?.type === "owner_changed" &&
            native.same_user &&
            confirmed !== null &&
            native.signer_device_id === confirmed
          ) {
            await this.#readState(rec);
            rec.ownerChangeUnlisted = {
              deviceId: confirmed,
              key: this.#ownerKey(rec),
            };
            this.#log("warn", "owner change unsettled after confirm", {
              channelId: rec.id,
            });
          }
          break;
        case "mls_group_not_found":
          // D24: a newer generation exists; take the join path.
          this.#background(this.ensureJoined(rec.id));
          break;
        case "server_owner_mismatch":
          // Tried again after the server's other channels caught up: every
          // snapshot and every `server_changed` refreshes this one too.
          this.#noteOwnerUnknown(rec);
          rec.ownerRemoved =
            native?.type === "server_owner_mismatch" && native.removed;
          break;
        default:
          // seat_list_behind keeps the held state (resecuring);
          // channel_mismatch and the loud tags turn the shield unverified.
          break;
      }
      rec.seatListError = tag;
    }
  }

  /**
   * X#3: the snapshot names the group native holds at an OLDER epoch than
   * native's (read fresh), so a newer list may have been adopted since.
   */
  async #staleSnapshot(
    rec: ChannelRec,
    seats: ProtectedSeatsResponse,
  ): Promise<boolean> {
    const n = await this.#readState(rec);
    return (
      n !== null &&
      seats.as_of_group_id !== null &&
      seats.as_of_epoch !== null &&
      n.group_id === seats.as_of_group_id &&
      n.epoch !== null &&
      seats.as_of_epoch < n.epoch
    );
  }

  /** Maintenance a refresh can reveal (fire-and-forget, errors logged). */
  #afterRefresh(rec: ChannelRec, reason: TextRefreshReason): void {
    if (this.#disposed || rec.stripped) return;
    const n = rec.native;
    const g = rec.serverGroup;
    if (!n) return;
    const self = this.#port.selfUserId;
    // W4d X#2: a stage native persisted (a crash, a restart, a parked
    // commit) is resumed first when no commit flow runs for its group; the
    // routine commits (`#maintain`) run only when there was none.
    if (
      n.state === "active" &&
      n.group_id !== null &&
      !this.#busy(n.group_id)
    ) {
      this.#background(
        this.#resumeStage(rec).then((resumed) => {
          if (!resumed) this.#maintain(rec);
        }),
      );
    } else if (n.group_id === null || !this.#busy(n.group_id)) {
      // W4d N4: never while a commit flow (e.g. a resume) holds the group:
      // a routine Update would re-stage over the pending stage.
      this.#maintain(rec);
    }
    this.#background(this.#settleOlder(rec));
    // Nothing is created, joined or admitted for a channel whose recovery
    // is not read back; the pass that settles it does all of it.
    if (this.#recoveryGuarded(rec)) return;
    // S4 floor (a): an outdated client creates and joins nothing here.
    const outdated = rec.clientOutdated !== null;
    if (!outdated) this.#answerMark(rec);
    // D21 successor: native poisoned, this device signed the current list,
    // and the server still names the poisoned group as open.
    if (
      !outdated &&
      n.state === "poisoned" &&
      g &&
      g.group_id === n.group_id &&
      this.#isSigner(rec)
    ) {
      this.#background(this.#createSuccessor(rec));
    }
    // D21 crash recovery: protected, no open text group, this device is
    // the current list signer → create generation 0.
    if (
      !outdated &&
      !g &&
      rec.serverGroupMissing &&
      n.group_id === null &&
      this.#isSigner(rec)
    ) {
      this.#background(this.#createSuccessor(rec));
    }
    // D21 crash recovery AFTER the local create: re-run the idempotent
    // create once per group per session (a refusal never loops).
    const unaccepted = this.#unacceptedCreate(rec);
    if (
      !outdated &&
      // `#createSuccessor` says why.
      !rec.publishInFlight &&
      unaccepted &&
      !rec.successorInFlight &&
      !rec.recreating &&
      !rec.replacing &&
      // The server said when: asked again then, not before.
      this.#recoveryNoticeOf(rec)?.kind !== "wait_until_tomorrow" &&
      !this.#createPosted.has(unaccepted.groupId)
    ) {
      this.#createPosted.add(unaccepted.groupId);
      const run = this.#recreateUnaccepted(rec, unaccepted).finally(() => {
        if (rec.recreating === run) rec.recreating = null;
      });
      rec.recreating = run;
      this.#background(run);
    }
    if (!outdated && this.#firstGroupLeft(rec)) {
      this.#background(this.#freeFirstGroup(rec));
    }
    // S2 (c): a superseded group (`active`, verdict `no_group`) is not held.
    const holds =
      g !== null &&
      n.group_id === g.group_id &&
      (holdsCurrentGroup(n) || n.state === "poisoned");
    // FXT2 MAJOR-1: holding the server's group, this device's latest Add
    // is handled (whichever Welcome joined it): a later wipe or rollback
    // never takes that Add's stored-Welcome path again.
    if (g !== null && holdsCurrentGroup(n) && n.group_id === g.group_id) {
      const own = ownAddedEntry(g, self, this.#port.selfDeviceId);
      if (own !== null) rec.welcomeDone = own.key;
    }
    // S2-D28: a member admits from the server's stored intents.
    if (
      g !== null &&
      holdsCurrentGroup(n) &&
      n.group_id === g.group_id &&
      STORED_ADMIT_REASONS.includes(reason)
    ) {
      this.#admitStored(rec, g);
    }
    const seated = n.self_seated && n.seat_list?.seats.includes(self) === true;
    // FXP F-L6: the alarm survives a reload (m-a); an open, a retryNow, a
    // commit or an event refresh may lift a refused Welcome's join block
    // (m-b, MJ-1), every grant under the persisted pace.
    this.#restoreRefusal(rec);
    if (REFUSAL_GRANT_REASONS.includes(reason)) {
      this.#refusalRejoin(rec, reason);
    }
    // Joining the server's older group would only answer ChannelMismatch.
    // S2 (f): after a capacity refusal only an open or a
    // `ProtectedChannelChanged` (which clears it) joins again. S2-D28:
    // `welcomeRetriesExhausted` no longer stops a join (silence never
    // does); a verified failure on the server's group does.
    const wantsJoin =
      g !== null &&
      !this.#joinFailedVerified(rec, g.group_id) &&
      seated &&
      !holds &&
      unaccepted === null &&
      // The group it would join is being replaced by this device's own.
      !rec.replacing &&
      !outdated &&
      (rec.capacity === null || reason === "open") &&
      (reason !== "start" || n.state === "left");
    if (wantsJoin && !rec.join && this.#mayRejoin(rec)) {
      this.#background(this.ensureJoined(rec.id));
    }
  }

  /**
   * S2-D28: admit from the server's stored `join_requests` (the refreshes
   * in `STORED_ADMIT_REASONS`). Every entry goes through `#admit`, the live
   * `MlsJoinRequested` handler: the same seat check, claim hold, leaf-index
   * stagger, dedupe against an admission in flight and against a device
   * already in the group; native verifies the signature and refuses an
   * off-list user. A malformed entry is dropped whole (OR-6). One pass per
   * channel at a time, entries in order.
   */
  #admitStored(rec: ChannelRec, g: ProtectedTextGroupResponse): void {
    if (rec.storedAdmit || this.#recoveryGuarded(rec)) return;
    const { requests, dropped } = storedJoinRequests(
      g.join_requests,
      g.group_id,
      rec.id,
    );
    if (dropped > 0) {
      this.#log("warn", "malformed stored join requests dropped", {
        channelId: rec.id,
        groupId: g.group_id,
        count: dropped,
      });
    }
    // FX-J2 NEW-3: a request native refused this session is never claimed
    // for again from the stored list (a live intent with a new
    // KeyPackage ref is a new request).
    const fresh = requests.filter(
      ({ request }) => !this.#admitRefused.has(admitRefusalKey(request)),
    );
    if (fresh.length < requests.length) {
      this.#log("debug", "refused stored join requests skipped", {
        channelId: rec.id,
        groupId: g.group_id,
        count: requests.length - fresh.length,
      });
    }
    if (fresh.length === 0) return;
    const run = (
      this.#inProtectedServer(rec.id)
        ? this.#admitBatch(rec, fresh)
        : (async () => {
            for (const { request, rejoin } of fresh) {
              if (this.#disposed) return;
              await this.#admit(request, rejoin);
            }
          })()
    ).finally(() => {
      if (rec.storedAdmit === run) rec.storedAdmit = null;
    });
    rec.storedAdmit = run;
    this.#background(run);
  }

  /** Whether someone the server released still has a place in the group. */
  #removalsDue(rec: ChannelRec): boolean {
    const n = rec.native;
    const g = rec.serverGroup;
    if (!n || !g || !holdsCurrentGroup(n) || n.group_id !== g.group_id) {
      return false;
    }
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    return (
      g.pending_removals.length > 0 ||
      pendingDeviceTargetsOf(g, n, self, dev).some((d) =>
        n.members.some(
          (m) => m.user_id === d.user_id && m.device_id === d.device_id,
        ),
      )
    );
  }

  /** The routine commits a refresh can reveal, for the group both hold. */
  #maintain(rec: ChannelRec): void {
    if (this.#disposed || rec.stripped || this.#recoveryGuarded(rec)) return;
    const n = rec.native;
    const g = rec.serverGroup;
    if (!n || !g || !holdsCurrentGroup(n) || n.group_id !== g.group_id) return;
    if (this.#removalsDue(rec)) {
      this.#background(this.#commitPendingRemovals(rec));
    } else if (n.epoch !== null && n.epoch < g.current_epoch) {
      // W4d X#9: not while an owner change is parked; the catch-up would
      // only re-read (and re-park) the same commit on every refresh.
      if (rec.parked.length === 0) {
        this.#background(this.catchUp(rec.id, g.current_epoch, g.group_id));
      }
    } else if (n.update_due || n.update_required) {
      this.#background(this.#commitUpdate(rec, false));
    }
  }

  async #intervalLoop(rec: ChannelRec, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.#disposed) {
      try {
        await this.#port.sleep(REFRESH_INTERVAL_MS, signal);
      } catch {
        return;
      }
      if (signal.aborted || this.#disposed) return;
      await this.refresh(rec.id, "interval");
    }
  }

  // -------------------------------------------------------------------------
  // D26: state at start + first-sight verify for unopened channels
  // -------------------------------------------------------------------------

  async #seed(rec: ChannelRec): Promise<void> {
    if (rec.seeded || this.#disposed) return;
    rec.seeded = true;
    await this.#readState(rec);
    this.#emit(rec);
    // W4d X#2: a commit stage persisted before a restart (or a manager
    // rebuild) is resumed at once, not left to wedge sends.
    if (rec.native?.state === "active" && rec.native.group_id !== null) {
      this.#background(this.#resumeStage(rec));
    }
    if (this.#recoveryGuarded(rec)) {
      // A recovery was signed before this start. It is read back now, and
      // again on its own timer, whether or not the channel is ever opened.
      this.#watchRecovery(rec);
      this.#background(this.refresh(rec.id, "start"));
    } else if (rec.native === null || rec.native.group_id === null) {
      this.#firstSightQueue.push({ rec, groupOnly: false });
      this.#background(this.#firstSightWorker());
    } else if (rec.native.state === "left") {
      // A device that lost its leaf rejoins without waiting for an open.
      this.#background(this.refresh(rec.id, "start"));
    } else if (rec.native.staged_groups !== undefined) {
      // Which of the groups is the open one is for the server to say.
      this.#background(this.refresh(rec.id, "start"));
    }
  }

  async #firstSightWorker(): Promise<void> {
    if (this.#firstSightRunning) return;
    this.#firstSightRunning = true;
    try {
      while (this.#firstSightQueue.length > 0 && !this.#disposed) {
        if (this.#firstSightWindowCount >= FIRST_SIGHT_PER_MINUTE) {
          const wait = this.#firstSightWindowStart + 60_000 - this.#port.now();
          if (wait > 0) await this.#sleep(wait);
          this.#firstSightWindowCount = 0;
        }
        if (this.#firstSightWindowCount === 0) {
          this.#firstSightWindowStart = this.#port.now();
        }
        this.#firstSightWindowCount += 1;
        const { rec, groupOnly } = this.#firstSightQueue.shift()!;
        try {
          if (groupOnly) await this.#groupOnlyStep(rec);
          else await this.#firstSightVerify(rec);
        } catch (err) {
          if (isDisposed(err)) return;
          this.#log("warn", "first-sight verify failed", {
            channelId: rec.id,
            type: viewTagOf(err),
          });
        }
        if (this.#firstSightQueue.length > 0) {
          await this.#sleep(FIRST_SIGHT_STAGGER_MS);
        }
      }
    } finally {
      this.#firstSightRunning = false;
    }
  }

  /** GET .../seats + `_seat_list_verify` without `as_of_*` (no group). */
  async #firstSightVerify(rec: ChannelRec): Promise<void> {
    if (rec.native !== null && rec.native.group_id !== null) return;
    const r = await this.#api("GET", `/channels/${rec.id}/seats`);
    if (r === null || !is2xx(r.status)) return;
    const seats = parseSeats(r.body);
    if (!seats) return;
    this.#reportSeats(rec, seats);
    rec.seats = seats;
    await this.#verifySeats(rec, seats, false);
    await this.#readState(rec);
    this.#emit(rec);
  }

  // -------------------------------------------------------------------------
  // Join (design 6.3, D19, 9.1 6c/6d)
  // -------------------------------------------------------------------------

  /**
   * S2-D28: the join runs until this device holds the server's current
   * group. The intent is re-broadcast with backoff (10 s doubling, held at
   * 15 min); past `JOIN_RETRIES` unanswered intents the shield reads
   * "waiting for a member" (6d) while it keeps going. It stops on a held
   * group, unseated, a capacity refusal, an outdated client, a verified
   * failure, a strip or dispose; silence never stops it.
   */
  async #runJoin(rec: ChannelRec, js: JoinState): Promise<void> {
    await this.refresh(rec.id, "commit");
    this.#refuseWhileRecovering(rec);
    const n = rec.native;
    let g = rec.serverGroup;
    if (!n) throw clientFailure("state_unavailable");
    if (holdsCurrentGroup(n) && g && n.group_id === g.group_id) return;
    if (n.verdict === "not_seated" || !n.self_seated) {
      throw {
        source: "native",
        error: { type: "not_seated", channel_id: rec.id },
      } satisfies TextFlowFailure;
    }
    const unaccepted = this.#unacceptedCreate(rec);
    const missing = !g && rec.serverGroupMissing && this.#isSigner(rec);
    // As in `#afterRefresh`: the group is made after the list change.
    if (rec.publishInFlight && (unaccepted !== null || missing)) {
      throw clientFailure("publish_in_flight");
    }
    if (unaccepted) {
      // D21: re-run the create instead (joining would be ChannelMismatch).
      await (rec.recreating ?? this.#recreateUnaccepted(rec, unaccepted));
      return;
    }
    if (!g) {
      if (missing) {
        await this.createGroup(rec.id, null);
        return;
      }
      throw clientFailure("no_group");
    }
    if (n.group_id === g.group_id && n.state === "poisoned") {
      throw clientFailure("poisoned");
    }
    if (this.#parkUnsettleable(rec, g.group_id)) {
      throw this.#endUnsettleableJoin(rec, g.group_id);
    }
    if (this.#joinFailedVerified(rec, g.group_id)) {
      throw clientFailure("join_failed");
    }
    // Intents this run sent (the 6d signal) and consecutive KeyPackage
    // publish failures (a server failure, bounded; never silence).
    let sent = 0;
    let unpublishedRuns = 0;
    // FX-J2 NEW-2: a Welcome path ran since the last intent. A newer Add
    // right behind it waits a backoff step first (no fetch per refresh).
    let pathRan = false;
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    for (;;) {
      if (js.cancelled) return;
      this.#checkAlive();
      this.#refuseWhileRecovering(rec);
      if (this.#serverConflict(rec.id)) throw clientFailure("server_conflict");
      // FXF: a Welcome for the server's group waits, parked, for the
      // owner-change confirm (D15). Its Add is pending: no re-broadcast and
      // no rejoin (members would evict and re-add this device each time)
      // until the confirm resolves it or the server's group moves on.
      // FXP m3-1: only while that owner change can still settle it (a
      // same-user pending signer) or a replay of it runs. FXP m4-1: with
      // neither, nothing this device can do settles the park, and an intent
      // would only have members evict and re-add it for a Welcome that
      // parks behind the same head: the join ends loudly instead.
      if (welcomeParkedFor(rec.parked, g.group_id)) {
        if (this.#ownerChangePending(rec) || rec.replaying.size > 0) {
          if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
            return;
          }
          if (js.cancelled) return;
          const next = await this.#joinRecheck(rec);
          if (next === null) return;
          g = next;
          continue;
        }
        if (this.#parkUnsettleable(rec, g.group_id)) {
          throw this.#endUnsettleableJoin(rec, g.group_id);
        }
      }
      // W4d X#6 / S2-D29, before EVERY `_join`: re-Added at/after our last
      // intent means a Welcome is due, and another intent would read as a
      // rejoin and evict that fresh leaf. Wait for it, then fetch the
      // stored one (`#welcomeDue`): ONE path per Add. FX-J2 NEW-1: short of
      // a join (a 404, a Welcome native processed without a join, e.g. a
      // `signer_leaf_missing` counted toward 6c, a busy hold, nothing
      // usable) the Add is done and the intent is re-broadcast on the
      // backoff below; that Add is never fetched again.
      const added = ownAddedEntry(g, self, dev);
      // F-L13: with no intent sent this session, an Add of this device not
      // handled yet is due too, but ONLY while native is `joining`: native
      // `_join` set it, so an intent of this device (an earlier session's,
      // or one stored before a reload) is still outstanding and only it
      // makes a stored Welcome processable. The server keeps `member_added`
      // for every member device, so a `left` or `none` device (a wiped or
      // rolled-back leaf) skips this and sends its rejoin intent at once
      // (FXT2 MAJOR-1: its old Welcome would only be refused as unsolicited).
      const joining = rec.native?.state === "joining";
      const fromEpoch =
        rec.joinFromEpoch ?? (joining ? (added?.epoch ?? null) : null);
      if (added !== null && welcomePending(added, fromEpoch, rec.welcomeDone)) {
        if (pathRan) {
          pathRan = false;
          if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
            return;
          }
        } else {
          const step = await this.#welcomeDue(rec, js, g.group_id);
          if (step === "joined" || js.cancelled) return;
          rec.welcomeDone = added.key;
          pathRan = true;
          // FXP F-L6 (MJ-2): a newer Add's path ended without a join.
          this.#endNewerAdd(rec, added.key);
          // FXP F-L6: native refused that stored Welcome (e.g. on a reload):
          // its one rejoin per open may start here (`#refusalRejoin`), else
          // the recheck below ends the join on the sticky refusal.
          this.#refusalRejoin(rec, "stored");
          // FXF: a parked Welcome is that Add's path too; the wait above
          // holds the rejoin until the confirm resolves it.
          this.#log(
            "info",
            step === "parked"
              ? "stored welcome parked: join waits for the owner change"
              : "stored welcome path done: rejoin intent",
            { channelId: rec.id, groupId: g.group_id, why: step },
          );
        }
        if (js.cancelled) return;
        // A held group or a verified failure (the 6c budget) ends it here.
        const next = await this.#joinRecheck(rec);
        if (next === null) return;
        g = next;
        continue;
      }
      // FXP F-L7: this device's Welcome waits on an owner change (parked or
      // being replayed by a confirm, or an Add of this device while the
      // change is pending and an intent of this device is outstanding): no
      // intent, which members would answer by evicting and re-adding this
      // device. It ends when the confirm resolves it, or the server's group
      // moves on; while the user declines, the join waits on the backoff.
      if (this.#ownerChangeHoldsIntent(rec, g)) {
        pathRan = false;
        this.#log("info", "join intent held: an owner change is pending", {
          channelId: rec.id,
          groupId: g.group_id,
        });
        if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
          return;
        }
        if (js.cancelled) return;
        const next = await this.#joinRecheck(rec);
        if (next === null) return;
        g = next;
        continue;
      }
      // F-L13: EVERY intent (a run's first one and its re-broadcasts, FXT2
      // MAJOR-2 b) waits while this device's previous intent may be being
      // admitted (`joinIntentHeld`): a fresh intent racing that admit lands
      // after the Add, reads as a rejoin and poisons this device. While the
      // server lists the own intent, the S2-D28 pace is therefore at least
      // one `JOIN_ADMIT_WINDOW_MS` per intent.
      const hold = this.#joinHoldMs(rec, g);
      if (hold > 0) {
        pathRan = false;
        this.#log("info", "join intent held: an admit may be landing", {
          channelId: rec.id,
          groupId: g.group_id,
          waitMs: hold,
        });
        if (await this.#joinWait(js, hold)) return;
        if (js.cancelled) return;
        const next = await this.#joinRecheck(rec);
        if (next === null) return;
        g = next;
        continue;
      }
      // FXP MJ-2b: no intent ever leaves under a newer-Add lift: its path
      // did not run here, so the block is back and that Add is judged under
      // the refused device's pace (a grant is counted, else join_failed).
      if (rec.refusalLift !== null) {
        this.#endNewerAdd(rec, rec.refusalLift.addKey);
        const next = await this.#joinRecheck(rec);
        if (next === null) return;
        g = next;
        continue;
      }
      pathRan = false;
      rec.joinFromEpoch = g.current_epoch;
      // Every attempt is a fresh `_join`: native mints a new one-time
      // KeyPackage per intent (W3 2026-10-25).
      let joined: TextCommandResult["e2ee_text_join"];
      const gid = g.group_id;
      const generation = g.generation;
      try {
        joined = await this.#enqueue(rec.id, () =>
          this.#invoke("e2ee_text_join", {
            groupId: gid,
            channelId: rec.id,
            generation,
            userId: this.#port.selfUserId,
          }),
        );
      } catch (err) {
        const tag = viewTagOf(err);
        if (tag === "already_member") {
          // The device already holds a leaf: nothing to join.
          await this.#readState(rec);
          return;
        }
        if (tag !== "busy") this.#recordGroupError(rec, tag, tag, gid);
        throw toFailure(err);
      }
      // Publish the intent's KeyPackage FIRST (an admitter claims that very
      // package), then post the intent alone. A refused PUT throws here and
      // the intent is never posted.
      const unpublished = await this.#putJoinKeyPackage(
        gid,
        joined.key_packages,
      );
      if (unpublished !== null) {
        // 5xx / transport / 429 past its budget: back off and retry with a
        // fresh `_join`; `JOIN_RETRIES` consecutive failures end the join.
        unpublishedRuns += 1;
        if (unpublishedRuns > JOIN_RETRIES) throw unpublished;
        await this.#sleep(publishBackoffMs(unpublishedRuns));
        continue;
      }
      unpublishedRuns = 0;
      if (js.cancelled) return;
      // F-L13 (FXT2 MAJOR-2 a): re-read right before the POST. The minted
      // KeyPackage stays unclaimed when the intent is not posted (harmless).
      const pre = await this.#beforeIntentPost(
        rec,
        gid,
        ownAddedEntry(g, self, dev)?.key ?? null,
      );
      if (pre === "joined") return;
      if (pre === "held") {
        // FXP F-L7: the Welcome parked (or the owner change became pending)
        // while this intent was minted: not posted; a backoff step, then
        // the loop's hold takes over (never a tight re-mint).
        this.#log(
          "info",
          "join intent not posted: an owner change is pending",
          { channelId: rec.id, groupId: gid },
        );
        if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
          return;
        }
        if (js.cancelled) return;
        const again = await this.#joinRecheck(rec);
        if (again === null) return;
        g = again;
        continue;
      }
      if (pre !== "post" && pre !== "unknown") {
        // An Add of this device appeared: its Welcome path, not an intent.
        this.#log("info", "join intent not posted: an Add landed", {
          channelId: rec.id,
          groupId: gid,
        });
        g = pre;
        continue;
      }
      if (pre === "unknown") {
        this.#log("info", "join intent not posted: text_group unread", {
          channelId: rec.id,
          groupId: gid,
        });
        if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
          return;
        }
        if (js.cancelled) return;
        const again = await this.#joinRecheck(rec);
        if (again === null) return;
        g = again;
        continue;
      }
      // S4 floor (a, OR-3): the verified shell protocol, unsigned, beside
      // native's signed intent (sent as received, never rebuilt).
      const body: TextJoinIntentBody = {
        ...joined.intent,
        protocol: TEXT_PROTOCOL,
      };
      const r = await this.#api("POST", `/mls/groups/${gid}/join_intent`, body);
      sent += 1;
      if (r !== null && is2xx(r.status)) {
        // F-L13: a member may admit it from now on.
        rec.lastIntentAtMs = this.#port.now();
        rec.lastIntentRef = joined.intent.key_package_ref;
        // (f) The server took the intent: no longer over a cap.
        if (rec.capacity !== null) {
          rec.capacity = null;
          this.#emit(rec);
        }
      } else if (r !== null && r.status === 404) {
        await this.refresh(rec.id, "commit");
        if (!rec.serverGroup) throw clientFailure("no_group");
      } else if (r !== null && r.status === 429) {
        // `InSlowmode` included: its `retry_after` is honoured, never a
        // notice (inherited L1s).
        await this.#sleep(retryAfterMs(r) ?? publishBackoffMs(sent));
      } else if (r !== null && is4xx(r.status)) {
        // (a)(f) `joinRefusal` BEFORE the generic refusal. Neither is a
        // Welcome retry: the join stops here (never counted toward 6d).
        const refusal = joinRefusal(r);
        if (refusal?.kind === "outdated") {
          this.#markOutdated(rec, refusal.min);
        } else if (refusal?.kind === "capacity") {
          rec.capacity = { reason: refusal.reason };
          this.#log("warn", "join refused for capacity", {
            channelId: rec.id,
            reason: refusal.reason,
          });
          this.#emit(rec);
        }
        throw serverFailure(r);
      }
      // S2-D28: re-broadcast after the backoff wait; never a give-up.
      if (await this.#joinWait(js, joinRebroadcastDelayMs(js.backoff++))) {
        return;
      }
      if (js.cancelled) return;
      const next = await this.#joinRecheck(rec);
      if (next === null) return;
      g = next;
      // design 7.2 member_added: a re-Add at/after our intent is handled at
      // the top of the loop (its ONE Welcome path, then the re-broadcast).
      if (
        sent > JOIN_RETRIES &&
        !welcomePending(
          ownAddedEntry(g, self, dev),
          rec.joinFromEpoch,
          rec.welcomeDone,
        )
      ) {
        this.#markJoinStalled(rec);
      }
    }
  }

  /**
   * F-L13 (FXT2 MAJOR-2 a): right before an intent POST. Native state is
   * read FIRST (any wait in the channel's queue happens here, before the
   * server read), then a fresh `text_group`; nothing awaits between that
   * GET's answer and the caller's POST. "joined": this device holds `gid`.
   * A group: an Add of this device appeared since `addedKey` (the Add the
   * run last read), so the intent would read as a rejoin. "unknown": the
   * GET failed (no POST this round: a skipped intent costs a backoff step,
   * a racing one can poison the device). "held" (FXP F-L7): this device's
   * Welcome now waits on an owner change (`#ownerChangeHoldsIntent`, read
   * on the fresh state and group). "post": send it.
   */
  async #beforeIntentPost(
    rec: ChannelRec,
    gid: string,
    addedKey: string | null,
  ): Promise<
    "joined" | "post" | "unknown" | "held" | ProtectedTextGroupResponse
  > {
    const n = await this.#readState(rec);
    if (n && holdsCurrentGroup(n) && n.group_id === gid) return "joined";
    const r = await this.#api("GET", `/mls/channels/${rec.id}/text_group`);
    const g = r !== null && is2xx(r.status) ? parseTextGroup(r.body) : null;
    if (g === null) return "unknown";
    this.#report(rec.id, g.group_id, g.generation, "text_group");
    rec.serverGroup = g;
    this.#noteOwnIntent(rec, g);
    if (
      this.#ownerChangeHoldsIntent(rec, g) ||
      this.#parkUnsettleable(rec, g.group_id)
    ) {
      return "held";
    }
    const added = ownAddedEntry(
      g,
      this.#port.selfUserId,
      this.#port.selfDeviceId,
    );
    return added !== null && added.key !== addedKey ? g : "post";
  }

  /**
   * S2-D28: THE join timer of a channel (one at a time). True once a
   * Welcome is processed; false when `ms` elapse. A backoff reset
   * (`#resetJoinBackoff`) re-arms it for at most the first backoff step
   * from now. The timer is cleared on every exit, so a Welcome or a
   * dispose leaves none behind.
   */
  async #joinWait(js: JoinState, ms: number): Promise<boolean> {
    let until = this.#port.now() + ms;
    const life = this.#abort.signal;
    for (;;) {
      this.#checkAlive();
      js.wait?.abort();
      const ctl = new AbortController();
      js.wait = ctl;
      js.reset = false;
      const stop = () => ctl.abort();
      life.addEventListener("abort", stop, { once: true });
      let welcomed: boolean;
      try {
        welcomed = await Promise.race([
          js.welcome.promise.then(() => true),
          this.#port
            .sleep(Math.max(0, until - this.#port.now()), ctl.signal)
            .then(
              () => false,
              () => false,
            ),
        ]);
      } finally {
        ctl.abort();
        life.removeEventListener("abort", stop);
        if (js.wait === ctl) js.wait = null;
      }
      this.#checkAlive();
      if (welcomed || !js.reset) return welcomed;
      until = Math.min(until, this.#port.now() + joinRebroadcastDelayMs(0));
    }
  }

  /**
   * S2-D28 (open, `ProtectedChannelChanged`): the backoff restarts at its
   * first step, and a pending join wait ends at most that step from now.
   * Never an extra intent at once (an open joins the running join). FX-J2
   * NEW-2: an event restarts it at most once per `JOIN_EVENT_RESET_GAP_MS`
   * (`joinEventResetAllowed`); an open always does, and so does an owner
   * change the user confirmed (FXF: a parked Welcome was replayed) or that
   * native settled without a confirm (FXP MJ-3, `settled`).
   */
  #resetJoinBackoff(
    rec: ChannelRec,
    why: "open" | "event" | "confirm" | "settled",
  ): void {
    const js = rec.join;
    if (!js) return;
    if (why === "event") {
      const now = this.#port.now();
      if (!joinEventResetAllowed(rec.joinEventResetAtMs, now)) return;
      rec.joinEventResetAtMs = now;
    }
    js.backoff = 0;
    if (js.wait) {
      js.reset = true;
      js.wait.abort();
    }
  }

  /**
   * F-L13: how long a join run's next intent still waits (0 = send now):
   * this device's own intent is stored on the server (`g.join_requests`)
   * and went out or was first seen less than `JOIN_ADMIT_WINDOW_MS` ago.
   * The later of the two starts the window. A liveness aid only (server
   * data never decides trust here). Each new own-intent ref (this device's
   * own re-broadcast, another window of this device, or a server rotating
   * refs) starts the window again, so a server can keep a join waiting; it
   * could withhold the Add anyway.
   */
  #joinHoldMs(rec: ChannelRec, g: ProtectedTextGroupResponse): number {
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    const ref = ownStoredIntentRef(g, self, dev);
    const seen = rec.ownIntentSeen?.ref === ref ? rec.ownIntentSeen : null;
    // FXT2: the stored row IS this manager's last intent: its window runs
    // from that POST (first sight is a refresh later). Any other ref (an
    // earlier session's, another window's) runs from first sight.
    const sinceMs =
      ref !== null && ref === rec.lastIntentRef
        ? rec.lastIntentAtMs
        : (seen?.atMs ?? null);
    const nowMs = this.#port.now();
    const held = joinIntentHeld({
      ownIntentStored: ref !== null,
      sinceMs,
      nowMs,
    });
    return held && sinceMs !== null
      ? sinceMs + JOIN_ADMIT_WINDOW_MS - nowMs
      : 0;
  }

  /**
   * F-L13: track this device's own stored intent by its KeyPackage ref (a
   * re-broadcast mints a new one): first seen now, kept while unchanged,
   * cleared once the server lists none.
   */
  #noteOwnIntent(rec: ChannelRec, g: ProtectedTextGroupResponse): void {
    const ref = ownStoredIntentRef(
      g,
      this.#port.selfUserId,
      this.#port.selfDeviceId,
    );
    if (ref === null) {
      rec.ownIntentSeen = null;
    } else if (rec.ownIntentSeen?.ref !== ref) {
      rec.ownIntentSeen = { ref, atMs: this.#port.now() };
    }
  }

  /** 6d: past the first retries; the shield reads "waiting for a member". */
  #markJoinStalled(rec: ChannelRec): void {
    if (rec.welcomeRetriesExhausted) return;
    rec.welcomeRetriesExhausted = true;
    rec.recreateAvailable = this.#isSigner(rec);
    this.#emit(rec);
  }

  /**
   * After a join wait: re-read the server group and native state. Null once
   * this device holds the server's current group; throws on every S2-D28
   * stop (no open group, unseated, outdated, stripped, poisoned, a verified
   * failure: a sticky loud error on that group or the 6c budget spent).
   */
  async #joinRecheck(
    rec: ChannelRec,
  ): Promise<ProtectedTextGroupResponse | null> {
    await this.refresh(rec.id, "commit");
    const n = rec.native;
    const g = rec.serverGroup;
    if (n && g && holdsCurrentGroup(n) && n.group_id === g.group_id) {
      return null;
    }
    if (!g) throw clientFailure("no_group");
    if (rec.stripped) throw clientFailure("flag_stripped");
    if (rec.clientOutdated !== null) throw clientFailure("client_outdated");
    if (n && (n.verdict === "not_seated" || !n.self_seated)) {
      throw {
        source: "native",
        error: { type: "not_seated", channel_id: rec.id },
      } satisfies TextFlowFailure;
    }
    if (n && n.group_id === g.group_id && n.state === "poisoned") {
      throw clientFailure("poisoned");
    }
    if (this.#parkUnsettleable(rec, g.group_id)) {
      throw this.#endUnsettleableJoin(rec, g.group_id);
    }
    if (this.#joinFailedVerified(rec, g.group_id)) {
      throw clientFailure("join_failed");
    }
    return g;
  }

  /**
   * S2-D28: a VERIFIED failure ends the join into `groupId` (and keeps a
   * refresh from restarting it): a sticky loud error recorded for that
   * group (X#1), or the 6c `signer_leaf_missing` budget spent on that group
   * under the list signer held now (`leafMissingSpent`). FXF: that budget
   * starts over on a successor group, a list from another signer, an open
   * or a `retryNow` (`#rebindLeafMissing`, `#resetLeafMissing`); never on
   * a background refresh. Silence is never a failure.
   */
  #joinFailedVerified(rec: ChannelRec, groupId: string): boolean {
    return (
      rec.stickyGroupError?.groupId === groupId ||
      this.#parkUnsettleable(rec, groupId) ||
      leafMissingSpent(
        rec.signerLeafMissingRetries,
        rec.signerLeafMissingOn,
        groupId,
        leafMissingSigner(rec.native),
      )
    );
  }

  /**
   * FXP F-L7: an owner change awaits this device's confirm (D15): native
   * holds a SAME-USER pending signer (`owner_pin.pending_signer`, read
   * after every verify; MJ-3: another user's is never confirmable, so it
   * neither parks nor holds). Native's record, never `rec.ownerChangePending`:
   * native clears it on the confirm AND on any list it adopts, while only a
   * confirm clears the manager's flag.
   */
  #ownerChangePending(rec: ChannelRec): boolean {
    return rec.native?.owner_pin?.pending_signer?.same_user === true;
  }

  /**
   * FXP m4-1: this device's Welcome for `groupId` is parked behind a park
   * nothing here can settle: no same-user pending signer (a confirm's or
   * an adopted list's replay would need one, MJ-3), no replay running and
   * no confirm under way. Only an owner-change park starts the parked
   * queue, so this is another user's owner change (never an honest
   * handover: that one records no pending signer). A verified failure
   * (`#joinFailedVerified`) while it lasts; a reload, or a same-user owner
   * change the user confirms, ends it.
   */
  #parkUnsettleable(rec: ChannelRec, groupId: string): boolean {
    return (
      welcomeParkedFor(rec.parked, groupId) &&
      !this.#ownerChangePending(rec) &&
      rec.replaying.size === 0 &&
      !rec.confirmInFlight
    );
  }

  /**
   * FXP m4-1: the join into `groupId` ends with no intent sent: the
   * owner-change notice (the existing D15 copy) is shown and the join
   * failure is verified.
   */
  #endUnsettleableJoin(rec: ChannelRec, groupId: string): TextFlowFailure {
    this.#setGroupError(rec, "owner_changed", groupId);
    this.#log("error", "join ended: welcome parked behind an owner change", {
      channelId: rec.id,
      groupId,
    });
    return clientFailure("join_failed");
  }

  /**
   * FXP F-L7 (`joinIntentHeldByOwnerChange`, m3, MJ-3): no intent into `g`
   * now. The `signer_leaf_missing` must be of the Welcome of this device's
   * LATEST Add in `g` (a Welcome's epoch is its Add's epoch).
   */
  #ownerChangeHoldsIntent(
    rec: ChannelRec,
    g: ProtectedTextGroupResponse,
  ): boolean {
    const added = ownAddedEntry(
      g,
      this.#port.selfUserId,
      this.#port.selfDeviceId,
    );
    const slm = rec.slmSeen;
    return joinIntentHeldByOwnerChange({
      welcomeReplaying: [...rec.replaying.values()].some((l) =>
        welcomeParkedFor(l, g.group_id),
      ),
      welcomeParked: welcomeParkedFor(rec.parked, g.group_id),
      slmForAdd:
        slm !== null &&
        added !== null &&
        slm.groupId === g.group_id &&
        slm.epoch === added.epoch,
      ownerChangePending: this.#ownerChangePending(rec),
    });
  }

  /**
   * FXP F-L7 (MJ-3, m3-1, residual 3): native shows no same-user pending
   * signer any more (a list was adopted without a confirm) while envelopes
   * parked under one still wait (`parkedUnderPending`: a Welcome parked for
   * `signer_leaf_missing`, a commit parked for a same-user `owner_changed`,
   * or anything parked while a state read showed that signer): the whole
   * parked queue is replayed as a confirm would (`#replayParked`, minus the
   * native confirm) and the manager's owner-change flag is cleared. A
   * confirm's own replay is left to the confirm (`confirmInFlight`). Runs
   * from every state read.
   */
  #replayIfSettled(rec: ChannelRec): void {
    if (rec.parked.length === 0) return;
    if (this.#ownerChangePending(rec)) {
      rec.parkedUnderPending = true;
      return;
    }
    if (rec.settledReplay || rec.confirmInFlight || !rec.parkedUnderPending) {
      return;
    }
    rec.settledReplay = true;
    rec.ownerChangePending = false;
    this.#log("info", "owner change settled without a confirm: replayed", {
      channelId: rec.id,
    });
    // m4-5: a replay that re-parked (the owner change pending again)
    // leaves the join backoff as it was, so a flapping signer cannot
    // restart it on every state read.
    let reparked = true;
    this.#background(
      this.#replayParked(rec)
        .then((r) => {
          reparked = r;
        })
        .finally(() => {
          rec.settledReplay = false;
          if (!reparked) this.#resetJoinBackoff(rec, "settled");
          this.#emit(rec);
        }),
    );
  }

  /**
   * FXP F-L6: a Welcome native refused (`mls_leaf_rejected`, sticky on its
   * group) blocked the join. On an open, a `retryNow`, a commit or event
   * refresh, or the Add's stored-Welcome path, `welcomeRefusalRejoin`
   * decides (m-b; every grant is paced, M1a).
   * - `newer_add` (MJ-2, MJ-2b): only when that newer Add's Welcome path
   *   will run, the block lifts for that path only (no intent);
   *   `#endNewerAdd` restores it if the path ends without a join (or the
   *   run reaches `_join` with the lift still set), and that Add is then
   *   judged under the same pace.
   * - `rejoin`: the block lifts, the refused Add is done (its Welcome never
   *   fetched again) and the run sends ONE rejoin intent; the grant is
   *   recorded in the persisted pace.
   * Neither clears the alarm (M2: `rec.welcomeRefusal` stays until native
   * accepts that group). True when the block lifted.
   */
  #refusalRejoin(rec: ChannelRec, why: string): boolean {
    const g = rec.serverGroup;
    const n = rec.native;
    const sticky = rec.stickyGroupError;
    const refusal = rec.welcomeRefusal;
    if (
      g === null ||
      n === null ||
      sticky === null ||
      sticky.tag !== "mls_leaf_rejected" ||
      sticky.groupId !== g.group_id ||
      refusal === null
    ) {
      return false;
    }
    // n1, defensive: never while native holds that group (an accepted
    // Welcome or commit of it already cleared the refusal, `#onOutcome`).
    if (
      n.group_id === g.group_id &&
      (n.state === "active" || n.state === "poisoned")
    ) {
      return false;
    }
    const own = ownAddedEntry(
      g,
      this.#port.selfUserId,
      this.#port.selfDeviceId,
    );
    const pace = this.#refusalPace(rec, refusal);
    // MJ-2b: that Add's Welcome path runs exactly as the join loop reads it.
    const fromEpoch =
      rec.joinFromEpoch ?? (n.state === "joining" && own ? own.epoch : null);
    const step = welcomeRefusalRejoin({
      refusal,
      group: g,
      ownAddEpoch: own?.epoch ?? null,
      newerAddTried: own !== null && rec.newerAddTried === own.key,
      newerAddPathRuns:
        own !== null && welcomePending(own, fromEpoch, rec.welcomeDone),
      pace,
      nowMs: this.#port.now(),
    });
    // A newer Add judged here (its path cannot run) is tried.
    if (own !== null && own.epoch > refusal.epoch && step !== "newer_add") {
      rec.newerAddTried = own.key;
    }
    if (step === "none") return false;
    // The join block lifts; the red stays from the alarm (`#shownGroupError`).
    rec.stickyGroupError = null;
    rec.groupError = null;
    if (step === "newer_add" && own) {
      rec.newerAddTried = own.key;
      rec.refusalLift = { addKey: own.key, sticky };
    }
    if (step === "rejoin") {
      this.#notePaceGrant(rec, refusal, pace);
      // The refused Add is done: its Welcome is never fetched again.
      if (own) rec.welcomeDone = own.key;
    }
    this.#log("warn", "refused welcome: join unblocked", {
      channelId: rec.id,
      groupId: g.group_id,
      why,
      step,
      retryable: refusal.retryable,
    });
    this.#emit(rec);
    return true;
  }

  /**
   * FXP F-L6 (MJ-2): the Welcome path of the newer Add `addKey` that a
   * `newer_add` lifted the block for ended without a join: the block is
   * back (unless that path's own refusal set a new one), and the same
   * Add is judged now under the refused device's pace.
   */
  #endNewerAdd(rec: ChannelRec, addKey: string): void {
    const lift = rec.refusalLift;
    if (lift === null || lift.addKey !== addKey) return;
    rec.refusalLift = null;
    if (rec.stickyGroupError === null) {
      rec.stickyGroupError = lift.sticky;
      rec.groupError = lift.sticky.tag;
    }
    this.#refusalRejoin(rec, "newer_add_ended");
  }

  /**
   * FXP F-L6 (m-a): after a reload the alarm is rebuilt from the persisted
   * refusal of the server's current group (native holds no group of it),
   * and the join block with it (m4-3: whatever Add of this device the
   * server shows, newer, missing or older); `#refusalRejoin` then judges
   * it under the group's pace, never letting it through unblocked.
   */
  #restoreRefusal(rec: ChannelRec): void {
    const g = rec.serverGroup;
    const n = rec.native;
    if (rec.welcomeRefusal !== null || g === null || n === null) return;
    if (holdsCurrentGroup(n) && n.group_id === g.group_id) return;
    const e = [...this.#refusalPaces(rec)]
      .reverse()
      .find((p) => p.groupId === g.group_id);
    if (!e) return;
    rec.welcomeRefusal = {
      groupId: e.groupId,
      epoch: e.epoch,
      userId: e.userId,
      deviceId: e.deviceId,
      reason: e.reason,
      retryable: refusalRetryable(e.reason),
    };
    if (rec.stickyGroupError === null) {
      this.#setGroupError(rec, "mls_leaf_rejected", g.group_id);
    }
    this.#log("info", "refused welcome alarm restored", {
      channelId: rec.id,
      groupId: g.group_id,
    });
    this.#emit(rec);
  }

  #refusalPaceKey(rec: ChannelRec): string {
    return `${PROTECTED_REFUSAL_PACE_KEY_PREFIX}${this.#port.selfUserId}:${rec.id}`;
  }

  /**
   * FXP F-L6 (M1a, m-d): the channel's pace entries, the stored copy merged
   * with the in-memory one (m4-2: the larger grant count and the later
   * grant, separately, `mergeRefusalPaceEntry`).
   */
  #refusalPaces(rec: ChannelRec): RefusalPaceEntry[] {
    let stored: RefusalPaceEntry[] = [];
    try {
      stored = parseRefusalPaces(
        this.#port.store.get(this.#refusalPaceKey(rec)),
      );
    } catch {
      stored = [];
    }
    const out = [...stored];
    for (const m of this.#refusalPaceMem.get(rec.id) ?? []) {
      const i = out.findIndex(
        (e) =>
          e.groupId === m.groupId &&
          e.userId === m.userId &&
          e.deviceId === m.deviceId,
      );
      if (i < 0) out.push(m);
      else out[i] = mergeRefusalPaceEntry(out[i], m);
    }
    return out.slice(-REFUSAL_PACE_ENTRIES_MAX);
  }

  /**
   * FXP F-L6 (m4-2): the pace of `refusal`'s GROUP, one per group: the most
   * grants and the latest grant of its entries, taken separately, so never
   * laxer than any refused device's own (a server alternating which
   * listing it withholds buys no grant per device). Null when none. A grant
   * stamped in the future (a clock that ran back) is clamped to now and
   * stored so (m-c): the window runs from now, never from that time.
   */
  #refusalPace(rec: ChannelRec, refusal: WelcomeRefusal): RefusalPace | null {
    const now = this.#port.now();
    let found = false;
    let grants = 0;
    let atMs = 0;
    for (const e of this.#refusalPaces(rec)) {
      if (e.groupId !== refusal.groupId) continue;
      let at = e.atMs;
      if (at > now && Number.isFinite(now)) {
        this.#writePaces(rec, { ...e, atMs: now });
        at = now;
      }
      found = true;
      grants = Math.max(grants, e.grants);
      atMs = Math.max(atMs, at);
    }
    return found ? { grants, atMs } : null;
  }

  /**
   * FXP F-L6: write `entry` in place of the same (group, device) one, or
   * drop every entry of `dropGroup` (m-c); store first, memory always.
   */
  #writePaces(
    rec: ChannelRec,
    entry: RefusalPaceEntry | null,
    dropGroup: string | null = null,
  ): void {
    const entries = this.#refusalPaces(rec).filter(
      (p) =>
        p.groupId !== dropGroup &&
        !(
          entry !== null &&
          p.groupId === entry.groupId &&
          p.userId === entry.userId &&
          p.deviceId === entry.deviceId
        ),
    );
    if (entry !== null) entries.push(entry);
    const kept = entries.slice(-REFUSAL_PACE_ENTRIES_MAX);
    let ok = false;
    try {
      ok = this.#port.store.set(
        this.#refusalPaceKey(rec),
        JSON.stringify({ v: 2, entries: kept }),
      );
    } catch {
      ok = false;
    }
    this.#refusalPaceMem.set(rec.id, kept);
    if (!ok) {
      this.#log("warn", "refused welcome pace not persisted", {
        channelId: rec.id,
      });
    }
  }

  /**
   * FXP F-L6: record a refusal (the alarm) and persist it (m-a). m3-2,
   * m4-2: the entry carries the group's pace (`#refusalPace`), so a newly
   * refused device never buys a free grant.
   */
  #noteRefusal(rec: ChannelRec, refusal: WelcomeRefusal): void {
    rec.welcomeRefusal = refusal;
    const prior = this.#refusalPace(rec, refusal);
    this.#writePaces(rec, {
      groupId: refusal.groupId,
      userId: refusal.userId,
      deviceId: refusal.deviceId,
      epoch: refusal.epoch,
      reason: refusal.reason,
      grants: prior?.grants ?? 0,
      atMs: prior?.atMs ?? 0,
    });
  }

  /** FXP F-L6: record a grant (M1a). */
  #notePaceGrant(
    rec: ChannelRec,
    refusal: WelcomeRefusal,
    prior: RefusalPace | null,
  ): void {
    this.#writePaces(rec, {
      groupId: refusal.groupId,
      userId: refusal.userId,
      deviceId: refusal.deviceId,
      epoch: refusal.epoch,
      reason: refusal.reason,
      ...refusalPaceAfterGrant(prior, this.#port.now()),
    });
  }

  /**
   * FXF: the 6c budget starts over: a user's open or `retryNow`, a joined
   * Welcome, a recreate, or (`#rebindLeafMissing`) a new group or signer.
   */
  #resetLeafMissing(rec: ChannelRec, why: string): void {
    if (
      rec.signerLeafMissingRetries === 0 &&
      rec.signerLeafMissingOn === null
    ) {
      return;
    }
    rec.signerLeafMissingRetries = 0;
    rec.signerLeafMissingOn = null;
    this.#log("info", "join stall budget reset", { channelId: rec.id, why });
  }

  /**
   * FXF: binds the 6c budget to a discarded Welcome for `groupId` before it
   * is counted: a budget spent on another group or signer starts over.
   * False (not counted) when the server's current group is known and is
   * another one: that Welcome says nothing about the join.
   */
  #bindLeafMissing(rec: ChannelRec, groupId: string): boolean {
    const current = rec.serverGroup?.group_id ?? null;
    if (current !== null && current !== groupId) {
      this.#log("info", "signer_leaf_missing for an old group not counted", {
        channelId: rec.id,
        groupId,
      });
      return false;
    }
    const signer = leafMissingSigner(rec.native);
    if (!leafMissingApplies(rec.signerLeafMissingOn, groupId, signer)) {
      this.#resetLeafMissing(rec, "rebound");
    }
    rec.signerLeafMissingOn = { groupId, signer };
    return true;
  }

  /**
   * FXF: the budget does not apply once the server names another current
   * group (a successor: owner recovery, D21) or native holds a list from
   * another signer (an owner change confirmed, a recovery list adopted).
   * An unknown or absent server group keeps it. Runs before every view.
   */
  #rebindLeafMissing(rec: ChannelRec): void {
    const on = rec.signerLeafMissingOn;
    if (on === null) return;
    const groupId = rec.serverGroup?.group_id ?? on.groupId;
    if (!leafMissingApplies(on, groupId, leafMissingSigner(rec.native))) {
      this.#resetLeafMissing(rec, "moved_on");
    }
  }

  /**
   * S2-D29: `member_added` shows this device and no Welcome came: wait
   * `WELCOME_FETCH_AFTER_MS`, then fetch the stored Welcome of the server's
   * CURRENT group (re-read here). "rejoin" only for the route's 404.
   */
  async #welcomeDue(
    rec: ChannelRec,
    js: JoinState,
    groupId: string,
  ): Promise<StoredWelcomeResult> {
    if (await this.#joinWait(js, WELCOME_FETCH_AFTER_MS)) return "joined";
    if (js.cancelled) return "unavailable";
    await this.refresh(rec.id, "commit");
    const n = rec.native;
    if (n && holdsCurrentGroup(n) && n.group_id === groupId) return "joined";
    if (rec.serverGroup?.group_id !== groupId) return "unavailable";
    // FXF: a Welcome for this group already waits behind an owner change.
    if (welcomeParkedFor(rec.parked, groupId)) return "parked";
    return this.#fetchStoredWelcome(rec, groupId);
  }

  /** S2-D29: one stored-Welcome fetch in flight per channel. */
  #fetchStoredWelcome(
    rec: ChannelRec,
    groupId: string,
  ): Promise<StoredWelcomeResult> {
    if (rec.welcomeFetch) return rec.welcomeFetch;
    const run = this.#fetchStoredWelcomeOnce(rec, groupId).finally(() => {
      if (rec.welcomeFetch === run) rec.welcomeFetch = null;
    });
    rec.welcomeFetch = run;
    return run;
  }

  /**
   * `GET /mls/groups/:id/welcome?device_id=<this device>` with the answer
   * read by `welcomeFetchStep`: 429 / 5xx / transport retried (bounded), a
   * 404 is "rejoin", a usable 2xx goes to native, anything else gives up.
   */
  async #fetchStoredWelcomeOnce(
    rec: ChannelRec,
    groupId: string,
  ): Promise<StoredWelcomeResult> {
    const device = encodeURIComponent(this.#port.selfDeviceId);
    const path = `/mls/groups/${groupId}/welcome?device_id=${device}`;
    const ids = { channelId: rec.id, groupId };
    for (let failures = 0; ; failures++) {
      const r = await this.#api("GET", path);
      const step = welcomeFetchStep(
        r === null
          ? { kind: "transport_error" }
          : { kind: "response", response: r },
        { groupId, failures },
      );
      switch (step.kind) {
        case "retry":
          await this.#sleep(step.delayMs);
          break;
        case "rejoin":
          this.#log("warn", "stored welcome not found", ids);
          return "rejoin";
        case "give_up":
          this.#log("warn", "stored welcome unavailable", {
            ...ids,
            why: step.why,
          });
          return "unavailable";
        case "process":
          return this.#processStoredWelcome(rec, step.welcome);
      }
    }
  }

  /**
   * S2-D29: a fetched Welcome takes the envelope path (`#processWire`):
   * `_process` decides exactly as for a mailbox Welcome, no other trust
   * path. Its synthetic id is never acked. Skipped when this device
   * already holds the group (a mailbox Welcome won the race; a second one
   * would only be refused as unsolicited). FXF: one parked behind an owner
   * change is "parked": its Add stays pending until the confirm.
   */
  async #processStoredWelcome(
    rec: ChannelRec,
    w: StoredWelcome,
  ): Promise<StoredWelcomeResult> {
    const ref = this.#index.get(w.group_id);
    if (!ref || ref.channelId !== rec.id) {
      this.#log("warn", "stored welcome for another channel", {
        channelId: rec.id,
      });
      return "unavailable";
    }
    const wire: TextWireEnvelope = {
      id: `${TEXT_SYNTH_ID_PREFIX}welcome:${w.group_id}:${w.epoch}`,
      content_type: "mls_welcome",
      group_id: w.group_id,
      epoch: w.epoch,
      ciphertext: w.welcome,
    };
    let held = false;
    await this.#enqueue(rec.id, async () => {
      const n = await this.#readStateDirect(rec);
      if (n && holdsCurrentGroup(n) && n.group_id === w.group_id) return;
      held = (await this.#processWire(rec, wire, 0)) === "held";
    });
    const n = rec.native;
    if (n && holdsCurrentGroup(n) && n.group_id === w.group_id) {
      return "joined";
    }
    if (welcomeParkedFor(rec.parked, w.group_id)) return "parked";
    return held ? "held" : "processed";
  }

  /**
   * `PUT /mls/key_packages` with the one-time KeyPackage `_join` minted for
   * its intent, through this manager's courier. Resolves null once
   * published. A 429 is waited out and the same body re-PUT (up to
   * `KEY_PACKAGE_PUT_429_BUDGET`); past that, and on a 5xx or a transport
   * failure, resolves the failure (the caller retries the attempt). Any
   * other 4xx THROWS `serverFailure`: the intent is never posted.
   */
  async #putJoinKeyPackage(
    groupId: string,
    body: MlsPublishKeyPackages,
  ): Promise<TextFlowFailure | null> {
    for (let limited = 0; ; limited++) {
      const r = await this.#api("PUT", "/mls/key_packages", body);
      if (r !== null && is2xx(r.status)) return null;
      const ids = { groupId, status: r === null ? null : r.status };
      if (r !== null && r.status === 429) {
        if (limited < KEY_PACKAGE_PUT_429_BUDGET) {
          await this.#sleep(retryAfterMs(r) ?? publishBackoffMs(limited));
          continue;
        }
      } else if (r !== null && is4xx(r.status)) {
        this.#log("warn", "join key package refused", ids);
        throw serverFailure(r);
      }
      this.#log("warn", "join key package not published", ids);
      return r === null ? { source: "transport" } : serverFailure(r);
    }
  }

  // -------------------------------------------------------------------------
  // Admission (D19)
  // -------------------------------------------------------------------------

  /** `ProtectedTextPort.inProtectedServer`; every other channel is as before. */
  #inProtectedServer(channelId: string): boolean {
    return this.#port.inProtectedServer?.(channelId) === true;
  }

  /**
   * A Protected server lets one person into many channels at once, and every
   * member's app hears of it. Requests that arrive together are collected,
   * so their keys are claimed in one request, and served one after another:
   * two commits of one group at a time would only refuse each other.
   */
  #collectAdmission(rec: ChannelRec, one: StoredJoinRequest): void {
    rec.admitWaiting.push(one);
    if (rec.admitCollecting) return;
    rec.admitCollecting = true;
    this.#background(
      (async () => {
        try {
          while (rec.admitWaiting.length > 0) {
            await this.#sleep(ADMIT_COLLECT_MS);
            // Beside the stored ones it would stage over their commit
            while (rec.storedAdmit) {
              await rec.storedAdmit.catch(() => undefined);
            }
            const run = this.#admitBatch(rec, rec.admitWaiting.splice(0));
            rec.storedAdmit = run;
            try {
              await run;
            } finally {
              if (rec.storedAdmit === run) rec.storedAdmit = null;
            }
          }
        } finally {
          rec.admitCollecting = false;
        }
      })(),
    );
  }

  /** One stagger and one claim for all of them, then each in order. */
  async #admitBatch(
    rec: ChannelRec,
    requests: readonly StoredJoinRequest[],
  ): Promise<void> {
    if (this.#serverConflict(rec.id)) return;
    const keys: string[] = [];
    try {
      const self = this.#port.selfUserId;
      const dev = this.#port.selfDeviceId;
      const before = await this.#readState(rec);
      if (!before || !holdsCurrentGroup(before)) return;
      if (this.#removalsDue(rec)) {
        // Who was let go goes first, or the new ones would be let in beside
        // them. A stage from before a restart is settled before either.
        const { group_id: groupId } = before;
        if (groupId !== null && !this.#busy(groupId)) {
          await this.#resumeStage(rec);
        }
        await this.#commitPendingRemovals(rec);
      }
      await this.#sleep(leafStaggerMs(ownLeafIndex(before, self, dev)));
      const n = await this.#readState(rec);
      if (!n || !holdsCurrentGroup(n) || this.#recoveryGuarded(rec)) return;
      if (!rec.seats) await this.refresh(rec.id, "commit");
      const asked = new Set<string>();
      const wanted = requests.filter(
        ({ request: r, rejoin }) =>
          !rejoin &&
          !asked.has(claimKey(r)) &&
          asked.add(claimKey(r)) &&
          r.group_id === n.group_id &&
          !(r.user_id === self && r.device_id === dev) &&
          rec.seats?.seats.some((s) => s.user_id === r.user_id) === true &&
          !n.members.some(
            (m) => m.user_id === r.user_id && m.device_id === r.device_id,
          ) &&
          (n.seat_list === null ||
            admitHasRoom(n.members, r.user_id, n.seat_list.device_cap)),
      );
      const held = this.#claimHold.get(n.group_id ?? "");
      if (
        n.group_id !== null &&
        !(held !== undefined && this.#port.now() < held)
      ) {
        for (let i = 0; i < wanted.length; i += CLAIM_TARGETS_MAX) {
          const part = wanted.slice(i, i + CLAIM_TARGETS_MAX);
          const got = await this.#claimTargets(
            n.group_id,
            part.map(({ request: r }) => ({
              user_id: r.user_id,
              device_id: r.device_id,
            })),
          );
          for (const { request: r } of part) {
            const key = claimKey(r);
            keys.push(key);
            this.#claimedEarly.set(key, got.get(claimKey(r)) ?? null);
          }
        }
      }
      for (const { request, rejoin } of requests) {
        if (this.#disposed) return;
        await this.#admit(request, rejoin, true);
      }
    } finally {
      for (const key of keys) this.#claimedEarly.delete(key);
    }
  }

  async #admit(
    req: MlsJoinRequest,
    rejoin: boolean,
    staggered = false,
  ): Promise<void> {
    const ref = this.#index.get(req.group_id);
    if (!ref || ref.channelId !== req.channel_id) {
      this.#log("warn", "join request for an unknown channel", {
        groupId: req.group_id,
      });
      return;
    }
    const rec = this.#channels.get(ref.channelId);
    if (!rec || rec.stripped || this.#recoveryGuarded(rec)) return;
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    if (req.user_id === self && req.device_id === dev) return;
    const key = `${req.group_id}:${req.user_id}:${req.device_id}:${rejoin}`;
    if (this.#admitting.has(key)) return;
    this.#admitting.add(key);
    try {
      await this.#readState(rec);
      let n = rec.native;
      // S2 (c): never admit into a superseded group.
      if (!n || !holdsCurrentGroup(n) || n.group_id !== req.group_id) return;
      const held = this.#claimHold.get(req.group_id);
      if (held !== undefined && this.#port.now() < held) {
        this.#log("debug", "admission held: claims rate limited", {
          groupId: req.group_id,
        });
        return;
      }
      if (!rejoin) {
        if (!rec.seats) await this.refresh(rec.id, "commit");
        const seated = rec.seats?.seats.some((s) => s.user_id === req.user_id);
        if (!seated) {
          this.#log("info", "join request from an unseated user", {
            groupId: req.group_id,
          });
          return;
        }
      }
      if (!staggered) {
        await this.#sleep(leafStaggerMs(ownLeafIndex(n, self, dev)));
      }
      await this.#readState(rec);
      n = rec.native;
      if (!n || !holdsCurrentGroup(n) || n.group_id !== req.group_id) return;
      const present = n.members.some(
        (m) => m.user_id === req.user_id && m.device_id === req.device_id,
      );
      if (!rejoin && present) return; // another member admitted it
      if (rejoin && !present) return; // the stale leaf is already gone
      await this.#ensureOwnPins(false);
      await this.#pinFor(req.user_id, [req.device_id]);
      // A recovery may have begun while this waited.
      if (this.#recoveryGuarded(rec)) return;
      if (rejoin) {
        // Rule 6 (incl. the owner-device rule 2): remove the stale leaf.
        const target = { user_id: req.user_id, device_id: req.device_id };
        await this.#removeInner(rec, [target], req);
        return;
      }
      for (let stage = 0; stage < 2; stage++) {
        // Before the claim: it uses up a KeyPackage of the joiner, and the
        // commit it is for would be refused.
        if (this.#recoveryGuarded(rec)) return;
        // Nor for a device that has no room. Not remembered as refused: a
        // later sweep admits the same request once a device has left.
        const now = rec.native;
        if (
          now?.group_id === req.group_id &&
          now.seat_list &&
          !admitHasRoom(now.members, req.user_id, now.seat_list.device_cap)
        ) {
          this.#log("info", "join request without room", {
            groupId: req.group_id,
          });
          return;
        }
        const claimed = await this.#claim(req);
        if (!claimed) return;
        const r = await this.#staged(rec, req.group_id, () =>
          this.#stageAdmit(rec, req, claimed),
        );
        if (r !== "restage") return;
      }
    } catch (err) {
      if (!isDisposed(err)) {
        // A server refusal (e.g. the W2c cap refusals) logs its error type.
        const type =
          isFlowFailure(err) && err.source === "server" && err.type !== null
            ? err.type
            : viewTagOf(err);
        this.#log("warn", "admission failed", { groupId: req.group_id, type });
      }
    } finally {
      this.#admitting.delete(key);
    }
  }

  async #stageAdmit(
    rec: ChannelRec,
    request: MlsJoinRequest,
    claimed: MlsClaimedKeyPackage,
  ): Promise<TextSubmitCommitPayload> {
    for (let pinned = false; ; pinned = true) {
      try {
        return await this.#enqueue(rec.id, () =>
          this.#invoke("e2ee_text_admit", { request, claimed }),
        );
      } catch (err) {
        const native = nativeErrorOf(err);
        if (!pinned && native?.type === "identity_pin_required") {
          await this.#pinFor(native.user_id, [native.device_id]);
          continue;
        }
        if (admitRefusedByNative(err)) this.#noteAdmitRefused(request);
        throw err;
      }
    }
  }

  /** FX-J2 NEW-3: remember a refused request (bounded, oldest first out). */
  #noteAdmitRefused(request: MlsJoinRequest): void {
    const key = admitRefusalKey(request);
    this.#admitRefused.delete(key);
    this.#admitRefused.add(key);
    while (this.#admitRefused.size > ADMIT_REFUSED_CAP) {
      const oldest = this.#admitRefused.values().next().value;
      if (oldest === undefined) break;
      this.#admitRefused.delete(oldest);
    }
  }

  async #claim(req: MlsJoinRequest): Promise<MlsClaimedKeyPackage | null> {
    const key = claimKey(req);
    const early = this.#claimedEarly.get(key);
    if (early !== undefined) {
      this.#claimedEarly.delete(key);
      return early;
    }
    const targets = [{ user_id: req.user_id, device_id: req.device_id }];
    const got = this.#inProtectedServer(req.channel_id)
      ? await this.#claimTargets(req.group_id, targets)
      : await this.#postClaim(req.group_id, targets);
    return got === "too_many" ? null : (got.get(key) ?? null);
  }

  /**
   * The same for many devices of one group, in the shared pace. The server
   * counts per device and per person, and refuses a whole request for one
   * device over its count, with the keys of those before it used up: such a
   * device is left out here, and after a refusal each is asked for alone.
   */
  async #claimTargets(
    groupId: string,
    targets: MlsMemberDevice[],
  ): Promise<Map<string, MlsClaimedKeyPackage>> {
    const out = new Map<string, MlsClaimedKeyPackage>();
    const ask = async (some: MlsMemberDevice[]): Promise<boolean> => {
      const now = this.#port.now();
      const due = some.filter((t) => {
        const held = this.#targetHold.get(
          claimKey({ group_id: groupId, ...t }),
        );
        return (
          !(held !== undefined && now < held) &&
          this.#claimBudget.take(groupId, t, now)
        );
      });
      if (due.length < some.length) {
        this.#log("debug", "claims held back", {
          groupId,
          count: some.length - due.length,
        });
      }
      if (due.length === 0) return true;
      await this.#sleep(this.#claimPacer.take(now));
      const got = await this.#postClaim(groupId, due, due.length === 1);
      if (got === "too_many") return false;
      for (const [key, claimed] of got) out.set(key, claimed);
      return true;
    };
    if (targets.length > 0 && !(await ask(targets)) && targets.length > 1) {
      for (const target of targets) await ask([target]);
    }
    return out;
  }

  /**
   * `alone`, in a Protected server: whether `targets` is one device, for
   * which "too many claims" then holds; for several it only says that.
   */
  async #postClaim(
    groupId: string,
    targets: MlsMemberDevice[],
    alone?: boolean,
  ): Promise<Map<string, MlsClaimedKeyPackage> | "too_many"> {
    const out = new Map<string, MlsClaimedKeyPackage>();
    const r = await this.#api("POST", "/mls/key_packages/claim", {
      device_id: this.#port.selfDeviceId,
      group_id: groupId,
      targets,
    });
    if (r !== null && r.status === 429) {
      // Inherited L1s: `InSlowmode` (or the limiter) on a claim: no claim
      // into this group before its `retry_after`; the joiner's intent is
      // admitted after it. Never a notice.
      const wait = retryAfterMs(r) ?? publishBackoffMs(0);
      const counted = isRecord(r.body) && r.body.type === "InSlowmode";
      if (alone !== undefined && counted) {
        if (alone) {
          this.#targetHold.set(
            claimKey({ group_id: groupId, ...targets[0] }),
            this.#port.now() + wait,
          );
        }
        this.#log("info", "claim over a device's limit", {
          groupId,
          count: targets.length,
        });
        return "too_many";
      }
      this.#claimHold.set(groupId, this.#port.now() + wait);
      this.#log("info", "claim rate limited", { groupId });
      return out;
    }
    if (r === null || !is2xx(r.status) || !isRecord(r.body)) return out;
    const results = r.body.results;
    // One entry per target, in their order; one that names another is none
    targets.forEach((t, i) => {
      const c = Array.isArray(results) ? results[i] : null;
      if (
        !isRecord(c) ||
        c.status !== "Claimed" ||
        c.user_id !== t.user_id ||
        c.device_id !== t.device_id
      ) {
        return;
      }
      out.set(claimKey({ group_id: groupId, ...t }), {
        user_id: c.user_id as string,
        device_id: c.device_id as string,
        key_package_ref: c.key_package_ref as string,
        key_package: c.key_package as string,
        mls_signature_key: c.mls_signature_key as string,
        binding_signature: c.binding_signature as string,
        reused: c.reused === true,
      });
    });
    return out;
  }

  // -------------------------------------------------------------------------
  // Removal and update
  // -------------------------------------------------------------------------

  async #removeInner(
    rec: ChannelRec,
    targets: MlsMemberDevice[],
    rejoinIntent: MlsJoinRequest | null,
  ): Promise<void> {
    for (let stage = 0; stage < 2; stage++) {
      await this.#readState(rec);
      const n = rec.native;
      if (!n || !holdsCurrentGroup(n) || n.group_id === null) {
        throw clientFailure("no_group");
      }
      const groupId = n.group_id;
      // D24 / W3 D13: pending_removal_users from GET .../text_group; S2
      // rule 3a: pending_device_removals minus self and the signer device.
      const g = rec.serverGroup?.group_id === groupId ? rec.serverGroup : null;
      const pendingRemovalUsers = g
        ? g.pending_removals.map((p) => p.user_id)
        : [];
      const pendingDeviceTargets = pendingDeviceTargetsOf(
        g,
        n,
        this.#port.selfUserId,
        this.#port.selfDeviceId,
      );
      const r = await this.#staged(rec, groupId, async () => {
        try {
          return await this.#enqueue(rec.id, () =>
            this.#invoke("e2ee_text_remove", {
              groupId,
              targets,
              rejoinIntent,
              pendingRemovalUsers,
              pendingDeviceTargets,
            }),
          );
        } catch (err) {
          throw toFailure(err);
        }
      });
      if (r === "won") return;
      if (r !== "restage") throw clientFailure(`commit_${r}`);
    }
    throw clientFailure("commit_restage_exhausted");
  }

  /**
   * Rule 4a: any member device removes every device of pending users; S2
   * rule 3a: and every pending device the server reports that holds a
   * leaf (never this device or the held list's signer device).
   */
  async #commitPendingRemovals(rec: ChannelRec): Promise<void> {
    rec.removalRun ??= this.#runPendingRemovals(rec).finally(() => {
      rec.removalRun = null;
    });
    await rec.removalRun;
  }

  async #runPendingRemovals(rec: ChannelRec): Promise<void> {
    try {
      const self = this.#port.selfUserId;
      const dev = this.#port.selfDeviceId;
      const n0 = rec.native;
      if (!n0) return;
      await this.#sleep(leafStaggerMs(ownLeafIndex(n0, self, dev)));
      // Re-read: another member may have committed it meanwhile.
      const r = await this.#api("GET", `/mls/channels/${rec.id}/text_group`);
      if (r !== null && is2xx(r.status)) {
        const g = parseTextGroup(r.body);
        if (g) {
          this.#report(rec.id, g.group_id, g.generation, "text_group");
          rec.serverGroup = g;
        }
      }
      await this.#readState(rec);
      const n = rec.native;
      const g = rec.serverGroup;
      if (!n || !g || !holdsCurrentGroup(n) || n.group_id !== g.group_id) {
        return;
      }
      const users = new Set(g.pending_removals.map((p) => p.user_id));
      const devices = pendingDeviceTargetsOf(g, n, self, dev);
      const targets = n.members
        .filter(
          (m) =>
            (users.has(m.user_id) ||
              devices.some(
                (d) => d.user_id === m.user_id && d.device_id === m.device_id,
              )) &&
            !(m.user_id === self && m.device_id === dev),
        )
        .map((m) => ({ user_id: m.user_id, device_id: m.device_id }));
      if (targets.length === 0 || this.#recoveryGuarded(rec)) return;
      await this.#removeInner(rec, targets, null);
    } catch (err) {
      if (!isDisposed(err)) {
        this.#log("warn", "pending removal commit failed", {
          channelId: rec.id,
          type: viewTagOf(err),
        });
      }
    }
  }

  /**
   * D19 / W4-3: `_update` + submit (re-staged once on stale_seat_list).
   * A caller arriving while an Update is in flight AWAITS it, then commits
   * another only if native still reports one due (W4b audit M1: so
   * `ensureJoined` really waits for the Update before B4 retries).
   */
  async #commitUpdate(rec: ChannelRec, force: boolean): Promise<void> {
    while (rec.updating) {
      await rec.updating;
      await this.#readState(rec);
      const n = rec.native;
      if (!n || (!n.update_due && !n.update_required)) return;
      force = false;
    }
    const run = this.#runUpdate(rec, force);
    rec.updating = run;
    try {
      await run;
    } finally {
      if (rec.updating === run) rec.updating = null;
    }
  }

  /** One Update attempt (never rejects; failures are logged). */
  async #runUpdate(rec: ChannelRec, force: boolean): Promise<void> {
    try {
      for (let stage = 0; stage < 2; stage++) {
        await this.#readState(rec);
        const n = rec.native;
        if (!n || !holdsCurrentGroup(n) || n.group_id === null) return;
        if (!force && !n.update_due && !n.update_required) return;
        if (this.#recoveryGuarded(rec)) return;
        const r = await this.#ownUpdate(rec, n, n.group_id);
        if (r !== "restage") return;
        force = true;
      }
    } catch (err) {
      if (!isDisposed(err)) {
        this.#log("warn", "update commit failed", {
          channelId: rec.id,
          type: viewTagOf(err),
        });
      }
    }
  }

  /**
   * Stages one self-Update of the group `before` holds and submits it. The
   * epoch it begins is hidden when the list it carried hides history: the
   * held list only ever moves up, so one version before and after is that
   * list.
   */
  async #ownUpdate(
    rec: ChannelRec,
    before: TextChannelState,
    groupId: string,
  ): Promise<SubmitResult> {
    const r = await this.#staged(rec, groupId, () =>
      this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_update", { groupId }),
      ),
    );
    const version = before.seat_list?.version;
    if (r !== "won" || before.history_setting !== "hidden") return r;
    const after = await this.#readState(rec);
    if (
      after !== null &&
      after.group_id === groupId &&
      int(after.epoch) &&
      int(before.epoch) &&
      after.epoch > before.epoch &&
      int(version) &&
      after.seat_list?.version === version
    ) {
      rec.hiddenEpoch = { groupId, epoch: after.epoch, version };
    }
    return r;
  }

  /**
   * `GroupOps.landHiddenHistory`. Bounded: what does not land in time is
   * refused, and a commit still on its way then goes on by itself.
   */
  async landHiddenHistory(
    channelId: string,
    openGroupId: string,
  ): Promise<void> {
    const rec = await this.#register(channelId);
    let late = false;
    const landed = await Promise.race([
      this.#hiddenHistoryLanded(rec, openGroupId, () => late),
      this.#sleep(HIDDEN_HISTORY_WAIT_MS).then(() => false),
    ]);
    late = true;
    if (!landed) {
      this.#log("warn", "hidden history not landed", { channelId });
      throw clientFailure("history_hide_pending");
    }
  }

  /**
   * True once no message sent while history was hidden is left in an epoch
   * that is not: this device's own Update began an epoch under the hiding
   * list, whoever hid it and whichever session. A commit of another device
   * is no proof here, so one that lost to it is followed by another.
   */
  async #hiddenHistoryLanded(
    rec: ChannelRec,
    groupId: string,
    late: () => boolean,
  ): Promise<boolean> {
    for (let tries = 0; tries < HIDDEN_HISTORY_TRIES; ) {
      while (rec.updating !== null) await rec.updating;
      if (late()) return false;
      this.#refuseWhileRecovering(rec);
      const reads = rec.stateReads;
      const n = await this.#readState(rec);
      if (late() || n === null || rec.stateReads === reads) return false;
      this.#refuseWhileRecovering(rec);
      if (rec.updating !== null) continue;
      // Shown already, or a list from before the setting: nothing sent under
      // one is ever handed on.
      if (n.history_setting !== "hidden") return true;
      if (!holdsCurrentGroup(n) || n.group_id !== groupId) return false;
      if (this.#epochHidden(rec, n)) return true;
      if (this.#busy(groupId)) {
        await this.#sleep(HIDDEN_HISTORY_BUSY_MS);
        continue;
      }
      tries += 1;
      const run = this.#hiddenUpdate(rec, n, groupId);
      rec.updating = run;
      try {
        await run;
      } finally {
        if (rec.updating === run) rec.updating = null;
      }
    }
    const n = await this.#readState(rec);
    return n !== null && this.#epochHidden(rec, n);
  }

  /** One of its Updates (never rejects), after a stage left from before. */
  async #hiddenUpdate(
    rec: ChannelRec,
    n: TextChannelState,
    groupId: string,
  ): Promise<void> {
    try {
      if (await this.#resumeStage(rec)) return;
      await this.#ownUpdate(rec, n, groupId);
    } catch (err) {
      if (isDisposed(err)) return;
      this.#log("warn", "update commit failed", {
        channelId: rec.id,
        type: viewTagOf(err),
      });
    }
  }

  /**
   * Whether the held epoch is known to be hidden: it is the one an own
   * Update began (`#ownUpdate`), or a later one under the same list.
   */
  #epochHidden(rec: ChannelRec, n: TextChannelState): boolean {
    const h = rec.hiddenEpoch;
    return (
      h !== null &&
      n.history_setting === "hidden" &&
      h.groupId === n.group_id &&
      int(n.epoch) &&
      (n.epoch === h.epoch ||
        (n.epoch > h.epoch && n.seat_list?.version === h.version))
    );
  }

  /**
   * D21 crash between `_group_create` and the server accepting it: the
   * newest group native holds looks exactly as the create left it (active,
   * epoch 0, this device's leaf alone; `#recreateUnaccepted` checks nothing
   * is staged and native re-checks the rest) while the server does not
   * have it (definitively no open group, or an older generation), and this
   * device signed the held list. Null when any of that does not hold; an
   * unknown server answer is never read as absent.
   */
  #unacceptedCreate(
    rec: ChannelRec,
  ): { groupId: string; generation: number } | null {
    const n = rec.native;
    const g = rec.serverGroup;
    if (!n || n.group_id === null || n.generation === null) return null;
    if (n.state !== "active" || n.epoch !== 0 || n.members.length !== 1) {
      return null;
    }
    const leaf = n.members[0];
    if (
      leaf.user_id !== this.#port.selfUserId ||
      leaf.device_id !== this.#port.selfDeviceId
    ) {
      return null;
    }
    const serverBehind =
      g === null ? rec.serverGroupMissing : g.generation < n.generation;
    if (!serverBehind || !this.#isSigner(rec)) return null;
    return { groupId: n.group_id, generation: n.generation };
  }

  /**
   * Re-run the create of an unaccepted group (W3: `_group_create` answers
   * the same payload for an untouched group, and refuses anything else),
   * then `POST /mls/groups`; a 409 Conflict naming that id is "created".
   */
  async #recreateUnaccepted(
    rec: ChannelRec,
    c: { groupId: string; generation: number },
  ): Promise<void> {
    const ids = { channelId: rec.id, groupId: c.groupId };
    let pending: TextCommandResult["e2ee_text_pending_commit"];
    try {
      pending = await this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_pending_commit", { groupId: c.groupId }),
      );
    } catch (err) {
      throw toFailure(err);
    }
    if (pending !== null) {
      this.#log("warn", "unaccepted group has a staged commit", ids);
      throw clientFailure("create_staged");
    }
    // S2 (c, OR-7/8): the re-run names the SAME predecessor the first
    // create did, never a re-derived id (v1 derivation stops at g 63 and
    // a v2 id cannot be derived here). That predecessor is the open group
    // the server still holds at generation - 1; native accepts the re-run
    // only when that row's `superseded_by` is this group. Anything else
    // is unknown: nothing is re-run.
    const g = rec.serverGroup;
    let supersedes: string | null = null;
    if (c.generation > 0) {
      if (g === null || g.generation !== c.generation - 1) {
        this.#log("warn", "unaccepted group: predecessor unknown", ids);
        throw clientFailure("create_predecessor_unknown");
      }
      supersedes = g.group_id;
    }
    // Its id follows from an earlier format of the list: native would refuse
    // the re-run, and the server that id.
    if (
      this.#deps.owner.recovery !== undefined &&
      c.generation === 0 &&
      servedFormat2(rec.seats) &&
      (await textGroupId(rec.id, 0)) === c.groupId
    ) {
      this.#createPosted.delete(c.groupId);
      if (await this.#freeFirstGroup(rec)) return;
      throw clientFailure("no_group");
    }
    this.#log("info", "re-running an unaccepted group create", ids);
    const created = await this.createGroup(rec.id, supersedes);
    if (created.group_id !== c.groupId) {
      this.#log("warn", "re-run create named another group", ids);
    }
  }

  /**
   * The channel's first group was made under an earlier format of its list,
   * the server never got it and makes none of that id any more: native may
   * remove it (`RecoveryFlows.freeFirstGroup`), and the first group is made
   * again. A group it keeps is not asked about again in this session. While
   * there is no answer it is asked a few times in a row and then slowly.
   * True once the new group is on the server.
   */
  async #freeFirstGroup(rec: ChannelRec): Promise<boolean> {
    const flows = this.#deps.owner.recovery;
    const groupId = rec.native?.group_id ?? null;
    if (flows === undefined || groupId === null || rec.publishInFlight) {
      return false;
    }
    const ask = this.#firstGroupAsks.get(groupId) ?? {
      tries: 0,
      askAtMs: 0,
      running: false,
      kept: false,
      watched: false,
    };
    if (ask.kept || ask.running || this.#port.now() < ask.askAtMs) return false;
    this.#firstGroupAsks.set(groupId, ask);
    ask.running = true;
    const asked = this.#port.now();
    let answer: "freed" | "kept" | "retry";
    try {
      answer = await flows.freeFirstGroup(this, this.#flowPort, rec.id);
    } finally {
      ask.running = false;
    }
    this.#checkAlive();
    if (answer === "retry") {
      ask.tries += 1;
      if (ask.tries >= FREE_FIRST_GROUP_TRIES) {
        ask.askAtMs = asked + FREE_FIRST_GROUP_SLOW_MS;
      }
      this.#watchFirstGroup(rec, groupId, ask);
      return false;
    }
    if (answer === "kept") {
      ask.kept = true;
      this.#emit(rec);
      return false;
    }
    this.#firstGroupAsks.delete(groupId);
    this.#log("info", "first group freed", { channelId: rec.id, groupId });
    await this.#readState(rec);
    await this.createGroup(rec.id, null);
    return true;
  }

  /**
   * Refreshes the channel at the slow pace until that is answered: one that
   * nobody opens has no other timer. Ends with the session, the channel, the
   * group, and this device's part in it.
   */
  #watchFirstGroup(
    rec: ChannelRec,
    groupId: string,
    ask: FirstGroupAsk,
  ): void {
    if (ask.watched) return;
    ask.watched = true;
    this.#background(
      (async () => {
        try {
          for (;;) {
            await this.#sleep(
              FREE_FIRST_GROUP_SLOW_MS + firstGroupSpreadMs(rec.id),
            );
            if (rec.stripped || ask.kept || rec.serverGroup !== null) return;
            if (rec.native?.group_id !== groupId || !this.#isSigner(rec)) {
              return;
            }
            if (this.#port.channelInfo(rec.id) === null) return;
            await this.refresh(rec.id, "start");
          }
        } finally {
          ask.watched = false;
        }
      })(),
    );
  }

  async #createSuccessor(rec: ChannelRec): Promise<void> {
    // A list change of this device is on its way: a group made now would
    // start under the list it replaces. The refresh after it makes it.
    if (rec.successorInFlight || rec.publishInFlight) return;
    rec.successorInFlight = true;
    try {
      // The held (poisoned) group's own id, never a derivation.
      const n = rec.native;
      const supersedes = n && n.state === "poisoned" ? n.group_id : null;
      await this.createGroup(rec.id, supersedes);
    } catch (err) {
      if (!isDisposed(err)) {
        this.#log("warn", "group create failed", {
          channelId: rec.id,
          type: viewTagOf(err),
        });
      }
    } finally {
      rec.successorInFlight = false;
    }
  }

  // -------------------------------------------------------------------------
  // Commit submit and outcome recovery (D20)
  // -------------------------------------------------------------------------

  /**
   * One commit flow: stage (native, in the lane) + submit loop, counted in
   * `#commitBusy` from BEFORE the stage until the loop settles, so a
   * concurrent resume never submits the same stage twice (W4d X#2). It is a
   * count, not a lock: two flows of one group can overlap, and only native
   * keeps the second from staging, as long as the first one's stage is there.
   */
  async #staged(
    rec: ChannelRec,
    groupId: string,
    stage: () => Promise<TextSubmitCommitPayload>,
  ): Promise<SubmitResult> {
    // W4d N4: never stage over a persisted stage a resume is resolving
    // (the resumed `_commit_won` would then hit own_commit_mismatch).
    const resuming = this.#resuming.get(groupId);
    if (resuming) await resuming.catch(() => false);
    this.#busyEnter(groupId);
    try {
      const payload = await stage();
      return await this.#submit(rec, groupId, payload);
    } finally {
      this.#busyLeave(groupId);
    }
  }

  #busy(groupId: string): boolean {
    return (this.#commitBusy.get(groupId) ?? 0) > 0;
  }

  #busyEnter(groupId: string): void {
    this.#commitBusy.set(groupId, (this.#commitBusy.get(groupId) ?? 0) + 1);
  }

  #busyLeave(groupId: string): void {
    const n = (this.#commitBusy.get(groupId) ?? 1) - 1;
    if (n > 0) this.#commitBusy.set(groupId, n);
    else this.#commitBusy.delete(groupId);
  }

  async #submit(
    rec: ChannelRec,
    groupId: string,
    payload: TextSubmitCommitPayload,
  ): Promise<SubmitResult> {
    const ctx: SubmitContext = this.#submitCtx(
      groupId,
      payload,
      false,
      payload.removed ?? [],
    );
    this.#persistStage(groupId, payload);
    const r = await this.#api(
      "POST",
      `/mls/groups/${groupId}/commits`,
      payload,
    );
    const first = classifySubmit(
      r !== null
        ? { kind: "submit", response: r }
        : { kind: "submit_transport_error" },
      ctx,
    );
    return this.#runSubmitLoop(rec, payload, ctx, first, true, r);
  }

  /**
   * `#submitLoop`, keeping the stage's full body as the resume hint while
   * its outcome is unresolved (parked, or a non-server failure thrown) and
   * dropping it once the loop resolved the stage (incl. a typed refusal).
   */
  async #runSubmitLoop(
    rec: ChannelRec,
    payload: TextSubmitCommitPayload,
    ctx: SubmitContext,
    first: SubmitAction,
    fromSubmit: boolean,
    firstResponse: TextApiResponse | null = null,
    resubmitAllowed = true,
  ): Promise<SubmitResult> {
    let settled = false;
    try {
      const r = await this.#submitLoop(
        rec,
        payload,
        ctx,
        first,
        fromSubmit,
        firstResponse,
        resubmitAllowed,
      );
      settled = r !== "parked";
      return r;
    } catch (err) {
      settled = isFlowFailure(err) && err.source === "server";
      throw err;
    } finally {
      if (settled) this.#dropStage(ctx.groupId, payload);
    }
  }

  /**
   * `ownRemoved` (OR-5): the submitted body's `removed` (`[]` when it has
   * none); null when the body is unknown (a resume without the stored full
   * body), so a plain 2xx then reads the stored row for its labels.
   */
  #submitCtx(
    groupId: string,
    payload: TextSubmitCommitPayload,
    resubmit: boolean,
    ownRemoved: readonly MlsMemberDevice[] | null,
  ): SubmitContext {
    return {
      groupId,
      epoch: payload.epoch,
      selfUserId: this.#port.selfUserId,
      selfDeviceId: this.#port.selfDeviceId,
      ownCommitB64: payload.commit,
      resubmit,
      failures: 0,
      ownRemoved,
    };
  }

  /**
   * After a plain 2xx `Won` (a bare answer, no commit info): read the
   * stored `{group}:{epoch}` row through this manager's courier and apply
   * the committer rule to it. Own committer: `won` with the DS's stored
   * string and its `rejoin_intents ?? []`. Another committer: `lost` and
   * process that winner. Transport / 429 / 5xx, a refusal, a malformed
   * answer and a missing row (a DS defect after a 2xx) are retried with
   * backoff, never read as lost and never resubmitted; null once
   * `WON_ROW_READ_BUDGET` reads failed (the caller parks the commit).
   */
  async #readWonRow(ctx: SubmitContext): Promise<SubmitAction | null> {
    const { groupId, epoch } = ctx;
    for (let failures = 0; failures < WON_ROW_READ_BUDGET; failures++) {
      const r = await this.#api(
        "GET",
        `/mls/groups/${groupId}/commits?from_epoch=${epoch}`,
      );
      let wait = publishBackoffMs(failures);
      if (r !== null && is2xx(r.status)) {
        const row = parseCommitRows(r.body)?.find(
          (c) =>
            c.epoch === epoch &&
            c.group_id === groupId &&
            str(c.committer.user_id) &&
            str(c.committer.device_id),
        );
        // OR-5: the stored row's labels, by the router's rule; a malformed
        // vector is read again (never defaulted to `[]`).
        const labels = row ? labelsOf(row.removed_reasons) : null;
        if (row && labels !== null) {
          const own =
            row.committer.user_id === this.#port.selfUserId &&
            row.committer.device_id === this.#port.selfDeviceId;
          return own
            ? {
                kind: "won",
                storedCommitB64: row.commit,
                rejoinIntents: Array.isArray(row.rejoin_intents)
                  ? row.rejoin_intents
                  : [],
                removedReasons: labels,
              }
            : { kind: "lost", winner: row, then: "process_winner" };
        }
        if (row) {
          this.#log("warn", "won row labels malformed", { groupId, epoch });
        } else {
          this.#log("warn", "won row missing", { groupId, epoch });
        }
      } else if (r !== null && r.status === 429) {
        wait = retryAfterMs(r) ?? wait;
      } else if (r !== null && r.status < 500) {
        this.#log("warn", "won row read refused", {
          groupId,
          epoch,
          status: r.status,
        });
      }
      await this.#sleep(wait);
    }
    return null;
  }

  /**
   * `_commit_lost` for the one commit that lost, inside the channel lane.
   * Native drops whatever the group has staged, and that can be a newer
   * commit: once the winner is applied from its envelope another flow may
   * stage, while the loop that lost has not got here yet. So the stage has to
   * be the lost one, by epoch and bytes. Answers the stage that is left
   * there, null when there is none. Rejects when native does not say, and
   * nothing is dropped then: a refresh resumes what is still staged.
   */
  async #dropLost(
    groupId: string,
    epoch: number,
    commitB64: string,
  ): Promise<TextCommandResult["e2ee_text_pending_commit"]> {
    const staged = await this.#invoke("e2ee_text_pending_commit", { groupId });
    if (staged?.epoch === epoch && staged.commit_b64 === commitB64) {
      await this.#invoke("e2ee_text_commit_lost", { groupId });
      return null;
    }
    this.#log("info", "lost commit not staged any more", {
      groupId,
      epoch,
      staged: staged?.epoch ?? null,
    });
    return staged;
  }

  /**
   * `fromSubmit`: `first` classifies a commit POST answer (not a refetch).
   * Tracked per action, so a `won` knows whether it is a plain 2xx.
   * `firstResponse`: that POST answer (null after a transport failure);
   * the latest POST answer is what a typed refusal (`refused`) rethrows.
   */
  async #submitLoop(
    rec: ChannelRec,
    payload: TextSubmitCommitPayload,
    ctx: SubmitContext,
    first: SubmitAction,
    fromSubmit: boolean,
    firstResponse: TextApiResponse | null = null,
    resubmitAllowed = true,
  ): Promise<SubmitResult> {
    const { groupId } = ctx;
    const ids = { groupId, epoch: ctx.epoch };
    let action = first;
    let plain = fromSubmit;
    let refetch403 = 0;
    let lastPost = firstResponse;
    for (;;) {
      this.#checkAlive();
      switch (action.kind) {
        case "won": {
          // RC NEW-5: on a refetch path `storedCommitB64` is the DS's
          // stored string; native merges equal bytes and answers
          // own_commit_mismatch (→ left → rejoin) for different ones.
          // W3 2026-10-25: `_commit_won` ALWAYS gets the stored row's
          // `rejoin_intents` (the DS fills them from its own intent rows).
          // A plain 2xx is a bare `Won`, so read the row first and take the
          // committer rule on it; `_commit_won` waits until it is read.
          if (plain) {
            const read = await this.#readWonRow(ctx);
            if (read === null) {
              // Parked: native keeps the stage; the next refresh resumes it
              // from `_pending_commit` (W4d X#2), reading the row first.
              this.#log("warn", "won row unread, commit parked", ids);
              return "parked";
            }
            action = read;
            plain = false;
            break;
          }
          const won = action;
          const rejoinIntents: MlsJoinRequest[] = won.rejoinIntents;
          try {
            await this.#enqueue(rec.id, async () => {
              const out = await this.#invoke("e2ee_text_commit_won", {
                groupId,
                wonEpoch: ctx.epoch,
                storedCommitB64: won.storedCommitB64,
                rejoinIntents,
                // OR-5: the stored row's labels (`#readWonRow` / policy).
                removedReasons: won.removedReasons,
              });
              await this.#onOutcome(out, "won");
              // S4: the committer's link, after the outcome is handled.
              // Not awaited: it can neither hold up nor fail the commit.
              this.#putWonLink(rec, out);
            });
          } catch (err) {
            if (viewTagOf(err) === "own_commit_mismatch") {
              this.#log("warn", "own commit mismatch", ids);
              this.#background(this.ensureJoined(rec.id));
              return "left";
            }
            throw toFailure(err);
          }
          return "won";
        }
        case "lost": {
          const lost = action;
          let kept = false;
          await this.#enqueue(rec.id, async () => {
            try {
              await this.#dropLost(groupId, ctx.epoch, payload.commit);
            } catch (err) {
              kept = true;
              this.#log("warn", "commit_lost failed", {
                ...ids,
                type: viewTagOf(err),
              });
            }
            if (lost.then === "process_winner" && lost.winner) {
              const wire = textEnvelopeFromCommitInfo(lost.winner);
              if (wire) await this.#processWire(rec, wire, 0);
            }
          });
          // What could not be dropped is resumed by the refresh. A resume that
          // could not drop it either leaves it to a later one: asked for at
          // once, one would follow the other without an end.
          const refresh = () => {
            if (kept && !fromSubmit) return;
            this.#background(this.refresh(rec.id, "commit"));
          };
          switch (lost.then) {
            case "reverify_restage":
              if (kept) {
                // Native takes no other stage over it. The refresh that
                // resumes it has to come after this flow, not inside it.
                refresh();
                return "lost";
              }
              await this.refresh(rec.id, "commit");
              return "restage";
            case "await_removal":
              refresh();
              return "await_removal";
            case "process_winner":
            case "refresh":
              refresh();
              return "lost";
            case "refused":
              // W2c cap refusal (DeviceCapReached / MlsCallFull): the stage
              // is dropped and the SAME Add never retried; the typed refusal
              // goes to the caller (its cap notice), never a `groupError`.
              this.#log("warn", "commit refused", {
                ...ids,
                type: lastPost ? errorTypeOf(lastPost.body) : null,
              });
              refresh();
              throw lastPost !== null
                ? serverFailure(lastPost)
                : clientFailure("commit_refused");
          }
          break;
        }
        case "refetch": {
          const purpose = action.purpose;
          if (purpose.kind === "labels") {
            // OR-5: a plain 2xx that may have removed devices. The commit
            // WON; `#readWonRow` owns the read budget, the park and the
            // log, and returns the stored row's labels.
            await this.#sleep(action.delayMs);
            const read = await this.#readWonRow(ctx);
            if (read === null) {
              this.#log("warn", "won row unread, commit parked", ids);
              return "parked";
            }
            action = read;
            plain = false;
            break;
          }
          await this.#sleep(action.delayMs);
          const r = await this.#api(
            "GET",
            `/mls/groups/${groupId}/commits?from_epoch=${ctx.epoch}`,
          );
          refetch403 =
            r !== null && r.status === 403 && !ctx.resubmit
              ? refetch403 + 1
              : 0;
          ctx.failures += 1;
          action = classifySubmit(
            r !== null
              ? { kind: "refetch", purpose, response: r }
              : { kind: "refetch_transport_error", purpose },
            ctx,
          );
          plain = false;
          if (
            refetch403 >= REFETCH_403_PARK_BUDGET &&
            action.kind === "refetch"
          ) {
            // Binding note: park; the stage stays, the outcome unknown. The
            // next refresh resumes it from `_pending_commit` (W4d X#2).
            this.#log("warn", "commit parked after 403s", ids);
            return "parked";
          }
          break;
        }
        case "resubmit": {
          if (!resubmitAllowed) {
            // W4d N1: no full body for this stage (restart / rebuild): the
            // row is absent, so drop the stage and let the normal flows
            // re-derive it. A bare body is NEVER POSTed.
            this.#log("warn", "stage without its full body dropped", ids);
            let kept = false;
            await this.#enqueue(rec.id, async () => {
              try {
                await this.#dropLost(groupId, ctx.epoch, payload.commit);
              } catch (err) {
                kept = true;
                this.#log("warn", "commit_lost failed", {
                  ...ids,
                  type: viewTagOf(err),
                });
              }
            });
            // Kept: a later refresh, as for a lost one.
            if (!kept) this.#background(this.refresh(rec.id, "commit"));
            return "lost";
          }
          await this.#sleep(action.delayMs);
          ctx.resubmit = action.asResubmit;
          ctx.failures += 1;
          let pending: TextCommandResult["e2ee_text_pending_commit"] = null;
          try {
            pending = await this.#enqueue(rec.id, () =>
              this.#invoke("e2ee_text_pending_commit", { groupId }),
            );
          } catch (err) {
            if (viewTagOf(err) === "busy") break;
            throw toFailure(err);
          }
          if (
            pending === null ||
            pending.epoch !== ctx.epoch ||
            pending.commit_b64 !== payload.commit
          ) {
            // The stage is gone (another commit merged) or differs: it can
            // no longer be resubmitted with identical bytes.
            this.#log("warn", "stage gone before resubmit", ids);
            this.#background(this.refresh(rec.id, "commit"));
            return "lost";
          }
          const r = await this.#api(
            "POST",
            `/mls/groups/${groupId}/commits`,
            payload,
          );
          lastPost = r;
          action = classifySubmit(
            r !== null
              ? { kind: "submit", response: r }
              : { kind: "submit_transport_error" },
            ctx,
          );
          plain = true;
          break;
        }
        case "mark_left": {
          const reason = action.reason;
          await this.#enqueue(rec.id, async () => {
            try {
              await this.#invoke("e2ee_text_mark_left", { groupId, reason });
            } catch (err) {
              this.#log("warn", "mark_left failed", {
                ...ids,
                type: viewTagOf(err),
              });
            }
          });
          this.#log("warn", "group left", { ...ids, reason });
          if (reason === "catch_up_failed") {
            this.#noteForcedLeave(rec);
            if (!this.#mayRejoin(rec)) return "left";
          }
          this.#background(this.ensureJoined(rec.id));
          return "left";
        }
      }
    }
  }

  /**
   * W4d X#2: resume the own commit stage native persisted for the held
   * group (`_pending_commit`), when no commit flow runs for that group: a
   * crash or restart between stage and outcome, a manager rebuild, or a
   * parked commit. Its outcome is unknown, so it re-enters the submit loop
   * at `{refetch, unknown_outcome}`: the `{group}:{epoch}` row is fetched
   * FIRST (own committer → won with the DS's stored string and the row's
   * `rejoin_intents`; another → lost; absent → the IDENTICAL persisted
   * bytes are resubmitted, never a re-stage). Resolves true when a stage
   * was found (the caller's routine commits then wait for the next
   * refresh), false otherwise. Never rejects except on dispose.
   *
   * W4d N1: a resubmit needs the FULL submit body (welcome and the
   * added/removed declarations): the DS cannot see inside the commit and
   * reads absent declarations as empty, so a bare `{epoch, commit}` of an
   * Add/Remove would be ACCEPTED and poison every other member
   * (`commit_declaration_mismatch`) while the joiner never gets a Welcome.
   * Native persists only `{epoch, commit}` and cannot say whether the
   * stage is an Update, so the full body this manager persisted at stage
   * time (`PROTECTED_STAGE_KEY_PREFIX`, matched on epoch AND bytes) is the
   * only body ever resubmitted. Without it the resume only REFETCHES: own
   * row → won; another → lost; absent → `_commit_lost` and a refresh (the
   * normal flows re-derive the Add/Remove/Update from server state).
   */
  #resumeStage(rec: ChannelRec): Promise<boolean> {
    const n = rec.native;
    if (n?.staged_groups?.some((s) => s.group_id === n.group_id)) {
      // Only in the group the server names as open. Until it has said so,
      // and where it names another one (`#settleOlder`), the stage stays.
      const open = this.#openGroup(rec)?.group_id;
      return open !== undefined && open === n.group_id
        ? this.#resumeStageOf(rec, open)
        : Promise.resolve(true);
    }
    if (
      !n ||
      n.state !== "active" ||
      n.group_id === null ||
      // D21: an unaccepted create's stage is the re-run's to refuse.
      this.#unacceptedCreate(rec) !== null
    ) {
      return Promise.resolve(false);
    }
    return this.#resumeStageOf(rec, n.group_id);
  }

  /** `#resumeStage` for `groupId`, which native holds as `active`. */
  #resumeStageOf(rec: ChannelRec, groupId: string): Promise<boolean> {
    if (this.#disposed || rec.stripped || this.#busy(groupId)) {
      return Promise.resolve(false);
    }
    // Counted synchronously, before any await: one resume per group.
    this.#busyEnter(groupId);
    const run = this.#resumeStageInner(rec, groupId).finally(() => {
      this.#busyLeave(groupId);
      if (this.#resuming.get(groupId) === run) this.#resuming.delete(groupId);
    });
    // N4: a staging flow arriving meanwhile waits for this resume.
    this.#resuming.set(groupId, run);
    return run;
  }

  /**
   * `GroupOps.settleOlderStages`: a refresh where native names a group that
   * may be an older one and is due, for the server has to say which is open;
   * then the end of the pass it began, or of one under way.
   */
  async settleOlderStages(channelId: string): Promise<void> {
    const rec = await this.#register(channelId);
    const n = await this.#readState(rec);
    const due = (n?.staged_groups ?? []).some(
      ({ group_id: id }) =>
        (id !== n?.group_id || id !== rec.serverGroup?.group_id) &&
        !this.#busy(id) &&
        this.#olderStageDue(id),
    );
    if (due) await this.refresh(channelId, "commit");
    if (rec.settlingOlder !== null) await rec.settlingOlder;
  }

  /**
   * The channel's open group, as the latest refresh read it. The server says
   * which it is, not the local generation: the newest group held may be a
   * create it never took. Null when that refresh did not learn it: nothing
   * can be told apart as older then, and nothing is resumed or ended.
   */
  #openGroup(rec: ChannelRec): ProtectedTextGroupResponse | null {
    return rec.openGroupRead ? rec.serverGroup : null;
  }

  /**
   * Ends the commits this device left staged in groups that are not open any
   * more. A device that joins a newer group keeps the older one `active` with
   * its stage, and native signs no recovery while there is one. Only what
   * native names is looked at: a stage in a `poisoned` group is not named and
   * holds nothing up. The open group's own stage is resumed as ever, also
   * where a newer one is held here. One pass per channel at a time, one
   * question per group; a group with a commit flow or a resume of its own is
   * left to that. Never rejects except on dispose.
   */
  #settleOlder(rec: ChannelRec): Promise<void> {
    if (rec.settlingOlder !== null) return rec.settlingOlder;
    const open = this.#openGroup(rec);
    if (this.#disposed || rec.stripped || open === null) {
      return Promise.resolve();
    }
    const staged = rec.native?.staged_groups ?? [];
    const older = staged.filter((s) => s.group_id !== open.group_id);
    if (
      open.group_id !== rec.native?.group_id &&
      older.length < staged.length
    ) {
      this.#background(this.#resumeStageOf(rec, open.group_id));
    }
    if (older.length === 0) return Promise.resolve();
    const run = (async () => {
      // Asked at most once, and only after a refusal (`#settleOlderStage`).
      let shown: Promise<boolean> | null = null;
      const openShown = () => (shown ??= this.#showsCommits(open));
      let settled = false;
      for (const { group_id: groupId, epoch } of older) {
        if (this.#busy(groupId) || !this.#olderStageDue(groupId)) continue;
        this.#busyEnter(groupId);
        const one = this.#settleOlderStage(
          rec,
          groupId,
          epoch,
          openShown,
        ).finally(() => {
          this.#busyLeave(groupId);
          this.#resuming.delete(groupId);
        });
        // N4, as in `#resumeStageOf`.
        this.#resuming.set(groupId, one);
        if (await one) settled = true;
      }
      if (!settled) return;
      await this.#readState(rec);
      this.#emit(rec);
    })().finally(() => {
      rec.settlingOlder = null;
    });
    rec.settlingOlder = run;
    return run;
  }

  /** Whether the server serves this device the open group's commits now. */
  async #showsCommits(open: ProtectedTextGroupResponse): Promise<boolean> {
    const r = await this.#api(
      "GET",
      `/mls/groups/${open.group_id}/commits?from_epoch=${open.current_epoch}`,
    );
    return r !== null && is2xx(r.status) && commitPage(r.body) !== null;
  }

  /**
   * One of them: the server's row for its epoch decides. Its bytes are never
   * POSTed. Of a won commit nothing but the committer's link is used, its
   * roster is nobody's any more. True once native no longer holds this one;
   * otherwise it is asked for again, backed off.
   *
   * Two ends so that it does not hold a recovery up for good: a group the
   * server refuses while it serves the open one (`openShown`) is gone, and a
   * won commit whose merge can never succeed is no use. Either is given up
   * when it is seen again, at least `OLDER_STAGE_END_MS` after the first time.
   *
   * `epoch` is from the state last read, which a failed read leaves behind:
   * where native has another commit staged by now, nothing is asked or ended
   * for this one, and the state is read again.
   */
  async #settleOlderStage(
    rec: ChannelRec,
    groupId: string,
    epoch: number,
    openShown: () => Promise<boolean>,
  ): Promise<boolean> {
    const again = (why: OlderStageEnd) => {
      const first = this.#olderStageRetry.get(groupId)?.seen.get(why);
      return (
        first !== undefined && this.#port.now() - first >= OLDER_STAGE_END_MS
      );
    };
    const retry = (waitMs: number | null) => {
      const last = this.#olderStageRetry.get(groupId);
      const failures = last?.failures ?? 0;
      const seen = new Map(last?.seen);
      if (end !== null && !seen.has(end)) seen.set(end, this.#port.now());
      this.#olderStageRetry.set(groupId, {
        channelId: rec.id,
        epoch,
        failures: failures + 1,
        atMs: this.#port.now() + (waitMs ?? publishBackoffMs(failures)),
        seen,
      });
      return false;
    };
    let end: OlderStageEnd | null = null;
    try {
      const pending = await this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_pending_commit", { groupId }),
      );
      if (pending !== null && pending.epoch !== epoch) return true;
      let another = false;
      if (pending !== null) {
        const r = await this.#api(
          "GET",
          `/mls/groups/${groupId}/commits?from_epoch=${epoch}`,
        );
        const outcome = olderStageOutcome(
          r,
          this.#submitCtx(
            groupId,
            {
              device_id: this.#port.selfDeviceId,
              epoch,
              commit: pending.commit_b64,
            },
            false,
            null,
          ),
        );
        this.#log("info", "commit staged in an older group", {
          groupId,
          epoch,
          outcome: outcome.kind,
        });
        if (outcome.kind === "refused" && (await openShown())) {
          end = "group_refused";
        }
        if (
          outcome.kind === "unknown" ||
          (outcome.kind === "refused" && (end === null || !again(end)))
        ) {
          return retry(r === null ? null : retryAfterMs(r));
        }
        await this.#enqueue(rec.id, async () => {
          if (outcome.kind === "won") {
            try {
              const out = await this.#invoke("e2ee_text_commit_won", {
                groupId,
                wonEpoch: epoch,
                storedCommitB64: outcome.storedCommitB64,
                rejoinIntents: outcome.rejoinIntents,
                removedReasons: outcome.removedReasons,
              });
              this.#putWonLink(rec, out);
              return;
            } catch (err) {
              const tag = viewTagOf(err);
              // With these two native has moved the group on.
              if (
                tag === "own_commit_mismatch" ||
                tag === "replayed_rejoin_intent"
              ) {
                return;
              }
              if (!wonErrorCounts(err)) throw err;
              end = "won_refused";
              if (!again(end)) throw err;
            }
          }
          const left = await this.#dropLost(groupId, epoch, pending.commit_b64);
          another = left !== null;
        });
      }
      // The state read that follows names it, and it gets its own answer.
      if (another) return true;
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "older group's stage not settled", {
        groupId,
        type: viewTagOf(err),
      });
      return retry(null);
    }
    this.#olderStageRetry.delete(groupId);
    this.#stagedPayloads.delete(groupId);
    this.#port.store.delete(this.#stageKey(groupId));
    return true;
  }

  #olderStageDue(groupId: string): boolean {
    const retry = this.#olderStageRetry.get(groupId);
    return retry === undefined || this.#port.now() >= retry.atMs;
  }

  /** What was noted for a stage ends with it. */
  #dropOlderStageRetries(rec: ChannelRec, n: TextChannelState): void {
    for (const [groupId, retry] of this.#olderStageRetry) {
      if (
        retry.channelId === rec.id &&
        !n.staged_groups?.some(
          (s) => s.group_id === groupId && s.epoch === retry.epoch,
        )
      ) {
        this.#olderStageRetry.delete(groupId);
      }
    }
  }

  /** N1: the persisted full body of this stage, or null (never guessed). */
  #fullStageBody(
    groupId: string,
    pending: { epoch: number; commit_b64: string },
  ): TextSubmitCommitPayload | null {
    const matches = (b: unknown): b is TextSubmitCommitPayload =>
      isRecord(b) &&
      b.device_id === this.#port.selfDeviceId &&
      b.epoch === pending.epoch &&
      b.commit === pending.commit_b64;
    let stored: unknown = null;
    try {
      const raw = this.#port.store.get(this.#stageKey(groupId));
      stored = JSON.parse(raw ?? "null");
    } catch {
      stored = null;
    }
    if (matches(stored)) return stored;
    const hint = this.#stagedPayloads.get(groupId);
    return matches(hint) ? hint : null;
  }

  #stageKey(groupId: string): string {
    return `${PROTECTED_STAGE_KEY_PREFIX}${this.#port.selfUserId}:${groupId}`;
  }

  /** N1: persist the full submit body BEFORE it is POSTed. */
  #persistStage(groupId: string, payload: TextSubmitCommitPayload): void {
    this.#stagedPayloads.set(groupId, payload);
    let ok = false;
    try {
      const raw = JSON.stringify(payload);
      ok = this.#port.store.set(this.#stageKey(groupId), raw);
    } catch {
      ok = false;
    }
    if (!ok) {
      this.#log("warn", "stage body not persisted", {
        groupId,
        epoch: payload.epoch,
      });
    }
  }

  /** The stage is resolved: drop its persisted body (only that one). */
  #dropStage(groupId: string, payload: TextSubmitCommitPayload): void {
    if (this.#stagedPayloads.get(groupId) === payload) {
      this.#stagedPayloads.delete(groupId);
    }
    const key = this.#stageKey(groupId);
    try {
      const stored: unknown = JSON.parse(this.#port.store.get(key) ?? "null");
      if (
        stored === null ||
        (isRecord(stored) &&
          stored.epoch === payload.epoch &&
          stored.commit === payload.commit)
      ) {
        this.#port.store.delete(key);
      }
    } catch {
      this.#port.store.delete(key);
    }
  }

  async #resumeStageInner(rec: ChannelRec, groupId: string): Promise<boolean> {
    let pending: TextCommandResult["e2ee_text_pending_commit"];
    try {
      pending = await this.#enqueue(rec.id, () =>
        this.#invoke("e2ee_text_pending_commit", { groupId }),
      );
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "pending commit read failed", {
        groupId,
        type: viewTagOf(err),
      });
      return false;
    }
    if (pending === null) return false;
    // A commit flow started meanwhile: it owns the group's stage now.
    if ((this.#commitBusy.get(groupId) ?? 0) > 1) return true;
    const ids = { groupId, epoch: pending.epoch };
    const full = this.#fullStageBody(groupId, pending);
    // Without the full body this payload is only the refetch context and
    // the `_commit_won` byte compare; it is NEVER POSTed (N1).
    const payload: TextSubmitCommitPayload = full ?? {
      device_id: this.#port.selfDeviceId,
      epoch: pending.epoch,
      commit: pending.commit_b64,
    };
    this.#log("info", "resuming a staged commit", {
      ...ids,
      fullBody: full !== null,
    });
    try {
      const ctx = this.#submitCtx(
        groupId,
        payload,
        false,
        full === null ? null : (full.removed ?? []),
      );
      const first: SubmitAction = {
        kind: "refetch",
        purpose: { kind: "unknown_outcome" },
        delayMs: 0,
      };
      await this.#runSubmitLoop(
        rec,
        payload,
        ctx,
        first,
        false,
        null,
        full !== null,
      );
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "staged commit resume failed", {
        ...ids,
        type: viewTagOf(err),
      });
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Gap refetch (runs INSIDE the channel lane)
  // -------------------------------------------------------------------------

  async #catchUpInner(
    rec: ChannelRec,
    toEpoch: number,
    groupId: string,
  ): Promise<boolean> {
    try {
      return await this.#catchUpRounds(rec, toEpoch, groupId);
    } finally {
      // S4 (R-W4-8): ONE link duty pass over what this catch-up applied.
      this.#dutyAfterCatchUp(rec);
    }
  }

  async #catchUpRounds(
    rec: ChannelRec,
    toEpoch: number,
    groupId: string,
  ): Promise<boolean> {
    let failures = 0;
    for (let round = 0; round < CATCH_UP_ROUND_BUDGET; round++) {
      const n = await this.#readStateDirect(rec);
      if (!n || n.group_id !== groupId || n.state !== "active") return false;
      const current = n.epoch ?? 0;
      if (current >= toEpoch) return true;
      const from = current + 1;
      const ids = { groupId, fromEpoch: from };
      const r = await this.#api(
        "GET",
        `/mls/groups/${groupId}/commits?from_epoch=${from}`,
      );
      if (r === null || r.status === 429 || r.status >= 500) {
        await this.#sleep(
          (r !== null ? retryAfterMs(r) : null) ?? publishBackoffMs(failures),
        );
        failures += 1;
        continue;
      }
      if (!is2xx(r.status)) {
        // 403/404 here never wipes (design 7.5); the refresh decides.
        this.#log("warn", "catch-up refused", { ...ids, status: r.status });
        return false;
      }
      const rows = parseCommitRows(r.body);
      if (rows === null) {
        this.#log("warn", "catch-up answer malformed", ids);
        return false;
      }
      // (b) The server tip of THIS page (`ResponseFetchMlsCommits`); only
      // ever passed to `_process` for rows fetched here. Absent: null.
      const tip =
        isRecord(r.body) && int(r.body.current_epoch)
          ? r.body.current_epoch
          : null;
      if (rows.length === 0) return false;
      if (this.#neverLanded(n, rows[0])) {
        // The server's group of this id is another device's; feeding its
        // commits to the one held here would only break that one.
        this.#log("warn", "held group is not the server's", ids);
        if (this.#recoveryGuarded(rec)) return false;
        return this.#leaveAndRejoin(rec, ids);
      }
      if (
        isCatchUpDesync(from, rows) ||
        rows.some((row) => row.group_id !== groupId)
      ) {
        // M5: pruned past retention → wipe and rejoin.
        this.#log("warn", "catch-up desync", ids);
        return this.#leaveAndRejoin(rec, ids);
      }
      for (const row of rows) {
        const wire = textEnvelopeFromCommitInfo(row);
        if (!wire) {
          this.#log("warn", "catch-up row malformed", {
            groupId,
            epoch: row.epoch,
          });
          return false;
        }
        const res = await this.#processWire(rec, wire, 1, tip, true);
        if (res !== "ok") return false;
      }
    }
    return false;
  }

  /**
   * The held group is this device alone at epoch 0 and somebody else made
   * the next commit of that id. Only a member can, so the server's group is
   * another one: this device's create never arrived, and another device of
   * the owner made the group of that generation, whose id is the same (it
   * follows from the channel, the generation and the salt).
   */
  #neverLanded(n: TextChannelState, next: TextCommitInfo): boolean {
    const self = this.#port.selfUserId;
    const dev = this.#port.selfDeviceId;
    const own = (d: MlsMemberDevice) =>
      d.user_id === self && d.device_id === dev;
    return (
      n.epoch === 0 &&
      next.epoch === 1 &&
      n.members.length === 1 &&
      own(n.members[0]) &&
      !own(next.committer)
    );
  }

  /** The held copy cannot be brought up to date: a new place is asked for. */
  async #leaveAndRejoin(
    rec: ChannelRec,
    ids: { groupId: string; fromEpoch: number },
  ): Promise<false> {
    try {
      await this.#invoke("e2ee_text_mark_left", {
        groupId: ids.groupId,
        reason: "catch_up_failed",
      });
    } catch (err) {
      this.#log("warn", "mark_left failed", {
        ...ids,
        type: viewTagOf(err),
      });
    }
    this.#noteForcedLeave(rec);
    if (this.#mayRejoin(rec)) this.#background(this.ensureJoined(rec.id));
    return false;
  }

  // -------------------------------------------------------------------------
  // Leaves the server's data causes
  // -------------------------------------------------------------------------

  #forcedLeaveKey(channelId: string): string {
    return `${PROTECTED_FORCED_LEAVE_KEY_PREFIX}${this.#port.selfUserId}:${channelId}`;
  }

  #keepForcedLeaves(rec: ChannelRec, next: ForcedLeaves | null): void {
    if (next === null) return;
    rec.forcedLeaves = next;
    // A write that fails leaves the count to this session
    this.#port.store.set(this.#forcedLeaveKey(rec.id), JSON.stringify(next));
  }

  /**
   * What the server delivered made this device give up its place. It could
   * do so again and again, and every round is a join for the other members
   * and a gap in what is read here: each one waits longer, and after a few
   * the channel says so and tries once an hour, or when the person asks.
   */
  #noteForcedLeave(rec: ChannelRec): void {
    this.#keepForcedLeaves(
      rec,
      forcedLeave(rec.forcedLeaves, this.#port.now()),
    );
    if (rejoinStep(rec.forcedLeaves, this.#port.now()).kind === "stopped") {
      this.#log("warn", "left too often: joining again in an hour", {
        channelId: rec.id,
        count: rec.forcedLeaves?.count ?? 0,
      });
    }
  }

  /** Whether a place may be asked for now; starts the timer of a wait. */
  #mayRejoin(rec: ChannelRec): boolean {
    if (this.#serverConflict(rec.id)) return false;
    const step = rejoinStep(rec.forcedLeaves, this.#port.now());
    if (step.kind === "join") return true;
    if (!rec.rejoinTimer) {
      rec.rejoinTimer = true;
      this.#background(
        this.#sleep(step.atMs - this.#port.now())
          .finally(() => {
            rec.rejoinTimer = false;
          })
          .then(() => this.refresh(rec.id, "commit")),
      );
    }
    return false;
  }

  /** The person's "Retry"; whether there was a wait to end. */
  #grantRejoin(rec: ChannelRec): boolean {
    const now = this.#port.now();
    if (rejoinStep(rec.forcedLeaves, now).kind === "join") return false;
    this.#keepForcedLeaves(rec, forcedLeaveRetry(rec.forcedLeaves, now));
    this.#emit(rec);
    return true;
  }

  #rejoinView(rec: ChannelRec): Pick<ProtectedChannelView, "rejoin"> {
    if (rec.native?.state === "active") return {};
    const step = rejoinStep(rec.forcedLeaves, this.#port.now());
    switch (step.kind) {
      case "join":
        return {};
      case "wait":
        return { rejoin: { state: "waiting", retryAtMs: step.atMs } };
      case "stopped":
        return { rejoin: { state: "stopped", retryAtMs: step.atMs } };
    }
  }

  // -------------------------------------------------------------------------
  // Protected servers
  // -------------------------------------------------------------------------

  /** Since when the held list's owner device is not known here. */
  #trackOwnerSigner(rec: ChannelRec, n: TextChannelState): void {
    const unknown =
      n.owner_signer === "unknown" ||
      n.owner_signer === "removed" ||
      (n.server_bound !== undefined &&
        n.owner_pin?.pending_signer?.same_user === true);
    if (unknown) this.#noteOwnerUnknown(rec);
    else if (
      rec.ownerUnknownSinceMs !== null &&
      !rec.ownerUnknownStored &&
      rec.seatListError !== "server_owner_mismatch"
    ) {
      rec.ownerUnknownSinceMs = null;
      this.#port.store.delete(this.#ownerUnknownKey(rec.id));
    }
  }

  #noteOwnerUnknown(rec: ChannelRec): void {
    rec.ownerUnknownStored = false;
    if (rec.ownerUnknownSinceMs !== null) return;
    rec.ownerUnknownSinceMs = this.#port.now();
    // A write that fails leaves the time to this session
    this.#port.store.set(
      this.#ownerUnknownKey(rec.id),
      String(rec.ownerUnknownSinceMs),
    );
  }

  #ownerUnknownKey(channelId: string): string {
    return `${PROTECTED_OWNER_UNKNOWN_KEY_PREFIX}${this.#port.selfUserId}:${channelId}`;
  }

  #storedOwnerUnknown(channelId: string): number | null {
    const raw = this.#port.store.get(this.#ownerUnknownKey(channelId));
    if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
    // Ahead of a clock that was set back: it counts from now
    return Math.min(Number(raw), this.#port.now());
  }

  /**
   * A first list came while nobody could say which server it is for. Every
   * reason for that ends by itself (`seatListServerFor`); the answer is this
   * app's own, so asking it again costs nothing.
   */
  #awaitServer(channelId: string): void {
    this.#serverWaiting.add(channelId);
    if (this.#serverWaitRuns) return;
    this.#serverWaitRuns = true;
    this.#background(
      (async () => {
        try {
          for (
            let ms = SERVER_KNOWN_ASK_MS;
            this.#serverWaiting.size > 0 && !this.#disposed;
            ms = Math.min(ms * 2, SERVER_KNOWN_ASK_MAX_MS)
          ) {
            await this.#sleep(ms);
            this.serverKnown();
          }
        } finally {
          this.#serverWaitRuns = false;
        }
      })(),
    );
  }

  /** Something `seatListServer` goes by has changed: who waits is read. */
  serverKnown(): void {
    if (this.#disposed) return;
    const known = [...this.#serverWaiting].filter(
      (id) => this.#port.seatListServer?.(id) !== "not_yet",
    );
    for (const id of known) this.#serverWaiting.delete(id);
    const open = (id: string) =>
      (this.#channels.get(id)?.openCtl ?? null) !== null;
    this.#serverQueue.add([
      ...known.filter(open),
      ...known.filter((id) => !open(id)),
    ]);
  }

  /** Whether nothing may be judged, joined or claimed for the channel. */
  #serverConflict(channelId: string): boolean {
    return this.#port.serverConflict?.(channelId) === true;
  }

  /** The server a held channel belongs to, as far as this device knows. */
  #serverOf(rec: ChannelRec): string | null {
    return (
      rec.native?.server_bound ??
      this.#port.channelInfo(rec.id)?.serverId ??
      null
    );
  }

  /**
   * An answer of native named a server whose owner devices changed: every
   * channel of it held here is read again, or one would stay green after
   * news that came with another.
   */
  #noteServerChanged(answer: unknown): void {
    if (!isRecord(answer) || !str(answer.server_changed)) return;
    this.serverChanged(answer.server_changed);
  }

  /** The same for an answer that did not come through this manager. */
  serverChanged(serverId: string): void {
    if (this.#disposed || this.#serverRereads.has(serverId)) return;
    this.#serverRereads.add(serverId);
    this.#background(
      this.#sleep(SERVER_REREAD_COALESCE_MS)
        .finally(() => this.#serverRereads.delete(serverId))
        .then(() => {
          const ids = [...this.#channels.values()]
            .filter((rec) => !rec.stripped && this.#serverOf(rec) === serverId)
            .map((rec) => rec.id);
          this.#serverQueue.add(ids);
        }),
    );
  }

  /**
   * The work a snapshot of a Protected server shows: two channels at a time,
   * the open ones first. Each is one ordinary refresh, which joins, lets
   * others in and removes as it does for an open channel.
   */
  onServerSnapshot(snapshot: ServerSnapshot): void {
    if (this.#disposed || !this.#started) return;
    const before = this.#unreadable.get(snapshot.server_id);
    this.#unreadable.set(
      snapshot.server_id,
      new Map(
        [...snapshot.unreadable].map((id) => [
          id,
          before?.get(id) ?? this.#port.now(),
        ]),
      ),
    );
    for (const rec of this.#channels.values()) {
      if (this.#serverOf(rec) !== snapshot.server_id) continue;
      // Since when a channel is being re-secured is part of its view
      const since = rec.resecuringSinceMs;
      this.#trackResecuring(rec);
      if (rec.resecuringSinceMs !== since) this.#emit(rec);
    }
    this.#serverQueue.add(
      snapshotWork(snapshot, (channelId) => {
        const rec = this.#channels.get(channelId);
        return rec === undefined
          ? null
          : { native: rec.native, open: rec.openCtl !== null };
      }),
    );
  }

  async #serverPass(channelId: string): Promise<void> {
    // Not one this app handles as protected (its row is not loaded, or it
    // was only named by the server): nothing is done for it.
    const info = this.#port.channelInfo(channelId);
    const known =
      info?.serverProtected === true || info?.locallyPinned === true;
    if (!this.#channels.has(channelId) && !known) return;
    await this.refresh(channelId, "background");
    // What the refresh started (a join, an admission) gets a head start
    // before the next channel's, so a hundred of them do not come at once.
    await this.#sleep(SERVER_PASS_GAP_MS);
  }

  /**
   * The port the owner's work on a whole server uses: this manager's own, so
   * what native answers there is followed as for a single channel.
   */
  get serverPort(): ProtectedTextPort {
    return this.#flowPort;
  }

  /** Reads channels again, in turn with what a snapshot gives to do. */
  readInTurn(channelIds: readonly string[]): void {
    if (!this.#disposed) this.#serverQueue.add(channelIds);
  }

  /** Channels of a server whose owner device this device does not know. */
  unknownOwners(serverId: string): UnknownOwner[] {
    const out: UnknownOwner[] = [];
    for (const rec of this.#channels.values()) {
      if (rec.ownerUnknownSinceMs === null || rec.ownerUnknownStored) continue;
      if (this.#serverOf(rec) !== serverId) continue;
      out.push({
        channelId: rec.id,
        sinceMs: rec.ownerUnknownSinceMs,
        removed: rec.ownerRemoved || rec.native?.owner_signer === "removed",
        held: (rec.native?.seat_list ?? null) !== null,
      });
    }
    return out;
  }

  /** Since when each channel of a server can't be read there. */
  unreadableSince(serverId: string): ReadonlyMap<string, number> {
    return this.#unreadable.get(serverId) ?? new Map();
  }

  // -------------------------------------------------------------------------
  // D10 orphans (RC NEW-6)
  // -------------------------------------------------------------------------

  async #resolveOrphans(): Promise<void> {
    const ext = this.#port as Partial<ProtectedTextPortExtensions>;
    if (typeof ext.storeKeys !== "function") {
      this.#log("error", "orphan scan unavailable: port lacks storeKeys", {});
      return;
    }
    const prefix = `${PROTECTED_SEND_KEY_PREFIX}${this.#port.selfUserId}:`;
    let keys: string[];
    let live: ReadonlySet<string>;
    try {
      keys = ext.storeKeys(prefix);
      live = ext.liveOutboxKeys?.() ?? new Set<string>();
    } catch {
      // The outbox is not loaded yet (C5's accessor throws until it is):
      // skip; B5 calls rescanOrphans once it is set (W4b audit M4).
      this.#log("warn", "orphan scan deferred: outbox not loaded", {});
      return;
    }
    for (const key of keys) {
      if (this.#disposed) return;
      const rest = key.slice(prefix.length);
      const sep = rest.indexOf(":");
      if (sep <= 0) continue;
      const channelId = rest.slice(0, sep);
      const outboxKey = rest.slice(sep + 1);
      if (live.has(outboxKey)) continue; // the Draft outbox owns it
      let cid: string | null = null;
      let encrypted: unknown = null;
      let blobIds: string[] = [];
      try {
        const v: unknown = JSON.parse(this.#port.store.get(key) ?? "null");
        const ids = isRecord(v) ? parseStoredBlobIds(v.blobIds) : null;
        if (isRecord(v) && str(v.nonce) && ids !== null) {
          cid = v.nonce;
          encrypted = v.encrypted ?? null;
          blobIds = ids;
        }
      } catch {
        cid = null;
      }
      try {
        await this.#confirmOrphan(channelId, key, cid, encrypted, blobIds);
      } catch (err) {
        if (isDisposed(err)) return;
        this.#log("warn", "orphan confirm failed", { channelId });
      }
    }
  }

  /**
   * Refetch-confirm one stored send (never re-sent: one retry only through
   * the outbox). Found → delete. Absent → delete + `maybeUnsent`. Unknown
   * after the budget → kept for the next start.
   */
  async #confirmOrphan(
    channelId: string,
    key: string,
    cid: string | null,
    encrypted: unknown,
    blobIds: readonly string[],
  ) {
    const rec = await this.#register(channelId);
    const absent = () => {
      this.#port.store.delete(key);
      rec.maybeUnsent = true;
      this.#log("warn", "orphan send not found", { channelId });
      this.#emit(rec);
    };
    if (cid === null) return absent();
    // An orphan's outcome is unknown: confirm as "possibly delivered".
    const trigger: SendTrigger = {
      status: 409,
      type: "DuplicateNonce",
      reason: null,
      retryAfterMs: null,
    };
    // X#4: only a row bound to the stored bytes confirms the send.
    const ctx: SendContext = {
      selfUserId: this.#port.selfUserId,
      channelId,
      cid,
      encrypted,
      blobIds,
      priorUnknown: true,
      resecureRetried: true,
      filesRetried: true,
      claimMissed: false,
      failures: 0,
    };
    const start = (): SendAction =>
      classifySendAnswer(
        {
          kind: "response",
          response: {
            status: 409,
            resetAfterMs: null,
            body: { type: "DuplicateNonce" },
          },
        },
        ctx,
      );
    let action = start();
    for (;;) {
      switch (action.kind) {
        case "confirm": {
          const before = action.before ? `&before=${action.before}` : "";
          const r = await this.#api(
            "GET",
            `/channels/${channelId}/messages?after=${action.after}` +
              `&sort=Latest&limit=${CONFIRM_PAGE_LIMIT}${before}`,
          );
          action = classifySendAnswer(
            r !== null
              ? {
                  kind: "confirm",
                  trigger,
                  response: r,
                  pageLimit: CONFIRM_PAGE_LIMIT,
                }
              : { kind: "confirm_transport_error", trigger },
            ctx,
          );
          break;
        }
        case "confirm_later":
          ctx.failures += 1;
          if (ctx.failures > ORPHAN_CONFIRM_BUDGET) {
            this.#log("warn", "orphan send unresolved", { channelId });
            return;
          }
          await this.#sleep(action.delayMs);
          action = start();
          break;
        case "delivered":
          this.#port.store.delete(key);
          return;
        default:
          return absent();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  async #register(channelId: string): Promise<ChannelRec> {
    this.#checkAlive();
    try {
      await this.#index.addChannel(channelId);
    } catch {
      throw clientFailure("invalid_channel");
    }
    let rec = this.#channels.get(channelId);
    if (!rec) {
      rec = {
        id: channelId,
        seatListError: null,
        groupError: null,
        stickyGroupError: null,
        native: null,
        serverGroup: null,
        serverGroupMissing: false,
        openGroupRead: false,
        seats: null,
        rosterMismatchSinceMs: null,
        signerLeafMissingRetries: 0,
        signerLeafMissingOn: null,
        welcomeRetriesExhausted: false,
        ownerChangePending: false,
        recreateAvailable: false,
        publishInFlight: false,
        savingHistory: false,
        maybeUnsent: false,
        stripped: false,
        parked: [],
        replaying: new Map(),
        welcomeRefusal: null,
        slmSeen: null,
        parkedUnderPending: false,
        confirmInFlight: false,
        settledReplay: false,
        refusalLift: null,
        newerAddTried: null,
        openCtl: null,
        join: null,
        joinFromEpoch: null,
        refreshing: null,
        refreshes: 0,
        refreshAgain: false,
        refreshAgainReason: null,
        removalRun: null,
        updating: null,
        successorInFlight: false,
        recreating: null,
        seeded: false,
        capacity: null,
        clientOutdated: null,
        ownerNotice: null,
        resecuringSinceMs: null,
        confirmedSigner: null,
        ownerChangeUnlisted: null,
        changePending: false,
        manualPending: false,
        welcomeDone: null,
        joinEventResetAtMs: null,
        welcomeFetch: null,
        storedAdmit: null,
        settlingOlder: null,
        lastIntentAtMs: null,
        lastIntentRef: null,
        ownIntentSeen: null,
        recoverySignedOver: null,
        historyCtl: new AbortController(),
        walk: null,
        historyWalk: "idle",
        walkFloor: null,
        linkAsk: null,
        walkSeen: null,
        walkCommits: new Map(),
        proofWaitMs: 0,
        proofAtMs: 0,
        proofTimer: false,
        floorShown: null,
        floorMarker: null,
        oldestHeld: new Map(),
        walkRetry: null,
        historyEpoch: null,
        historyLineKept: null,
        historyUpdateTries: new Map(),
        stateReads: 0,
        stateWait: null,
        signerAsked: false,
        lookFirst: new Set(),
        historyUpdateBusy: false,
        hiddenEpoch: null,
        oldestOkMs: null,
        policySent: null,
        rowInputs: null,
        duties: new Set(),
        caughtUp: null,
        ownerCheck: false,
        recovering: false,
        recoverySigning: false,
        recoveryWatch: false,
        recoveryNotice: null,
        ownDevices: null,
        ownDevicesRead: false,
        replacing: false,
        markAnswers: null,
        markCounts: { creates: 0, publishes: 0 },
        recoveryStuck: null,
        groupReadPending: false,
        groupReadTries: 0,
        admitWaiting: [],
        admitCollecting: false,
        forcedLeaves: parseForcedLeaves(
          this.#port.store.get(this.#forcedLeaveKey(channelId)),
        ),
        rejoinTimer: false,
        ownerUnknownSinceMs: this.#storedOwnerUnknown(channelId),
        ownerUnknownStored: true,
        ownerRemoved: false,
      };
      this.#channels.set(channelId, rec);
    }
    return rec;
  }

  #recForGroup(groupId: string): ChannelRec | null {
    const ref = this.#index.get(groupId);
    return ref ? (this.#channels.get(ref.channelId) ?? null) : null;
  }

  #isSigner(rec: ChannelRec): boolean {
    const l = rec.native?.seat_list ?? null;
    return (
      l !== null &&
      l.signer_user_id === this.#port.selfUserId &&
      l.signer_device_id === this.#port.selfDeviceId
    );
  }

  /** Binding note: never a message-level tag or `busy`. */
  #recordGroupError(
    rec: ChannelRec | null,
    verdictTag: ViewErrorTag | undefined,
    tag: ViewErrorTag,
    groupId: string,
  ): void {
    if (!rec || verdictTag === undefined || tag === "busy") return;
    if ((MESSAGE_LEVEL_TAGS as readonly string[]).includes(tag)) return;
    this.#setGroupError(rec, verdictTag, groupId);
  }

  /**
   * W4d X#1: a sticky loud tag (`STICKY_GROUP_ERRORS`) is recorded with the
   * group it came from; while one is held, any other tag is ignored (a
   * newer loud tag replaces it).
   */
  #setGroupError(rec: ChannelRec, tag: ViewErrorTag, groupId: string): void {
    if ((STICKY_GROUP_ERRORS as readonly string[]).includes(tag)) {
      rec.stickyGroupError = {
        tag,
        groupId,
        generation:
          this.#index.get(groupId)?.generation ?? Number.POSITIVE_INFINITY,
      };
      rec.groupError = tag;
    } else if (rec.stickyGroupError === null) {
      rec.groupError = tag;
    } else {
      this.#log("info", "group error kept over a benign tag", {
        channelId: rec.id,
        kept: rec.stickyGroupError.tag,
        type: tag,
      });
    }
    this.#emit(rec);
  }

  /**
   * A processed outcome clears `groupError`, except a sticky one, which
   * only a `welcome_joined` into a HIGHER generation of the channel than
   * the poisoned group clears (X#1). LOW-2: the generation is native's
   * (`_state`, read after the outcome, naming the joined group); the
   * index, whose first reporter may be the server, only when native does
   * not name it.
   */
  #clearGroupError(rec: ChannelRec, out: TextProcessOutcome): void {
    const sticky = rec.stickyGroupError;
    if (sticky !== null) {
      if (out.kind !== "welcome_joined") return;
      const ref = this.#index.get(out.group_id);
      if (!ref || ref.channelId !== rec.id) return;
      const n = rec.native;
      const generation =
        n !== null &&
        n.group_id === out.group_id &&
        typeof n.generation === "number"
          ? n.generation
          : ref.generation;
      if (generation <= sticky.generation) return;
      rec.stickyGroupError = null;
      this.#log("info", "sticky group error cleared by a successor", {
        channelId: rec.id,
        groupId: out.group_id,
      });
    }
    rec.groupError = null;
  }

  /** D21: this device's own create of `generation` was accepted (X#1). */
  #clearStickyBelow(rec: ChannelRec, generation: number): void {
    const sticky = rec.stickyGroupError;
    if (sticky === null || generation <= sticky.generation) return;
    rec.stickyGroupError = null;
    rec.groupError = null;
    this.#log("info", "sticky group error cleared by own successor", {
      channelId: rec.id,
    });
    this.#emit(rec);
  }

  async #readState(rec: ChannelRec): Promise<TextChannelState | null> {
    return this.#enqueue(rec.id, () => this.#readStateDirect(rec));
  }

  /** `_state` without the lane (call only from inside the lane). */
  async #readStateDirect(rec: ChannelRec): Promise<TextChannelState | null> {
    try {
      const n = await this.#invoke("e2ee_text_state", { channelId: rec.id });
      this.#report(rec.id, n.group_id, n.generation, "state");
      if (rec.native?.group_id !== n.group_id) rec.walkCommits.clear();
      const was = rec.native;
      rec.native = n;
      this.#redecryptReached(rec, was);
      rec.stateReads += 1;
      if (!this.#signerUnknown(rec)) rec.signerAsked = false;
      this.#endStateWait(rec);
      if (n.verdict === "roster_mismatch") {
        rec.rosterMismatchSinceMs ??= this.#port.now();
      } else {
        rec.rosterMismatchSinceMs = null;
      }
      this.#trackOwnerSigner(rec, n);
      this.#dropOlderStageRetries(rec, n);
      this.#replayIfSettled(rec);
      // S4: only here, on a state native just answered; a failed read
      // (below) reports no history policy at all.
      this.#syncHistory(rec);
      this.#historyUpdateOwed(rec);
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "state read failed", {
        channelId: rec.id,
        type: viewTagOf(err),
      });
    }
    return rec.native;
  }

  /**
   * D18: own devices pinned with the COMPLETE listing when it changes.
   * FXP F-L6 (MJ-1): resolves how it went; callers that ignore it behave as
   * before (a failure is logged, never thrown). A listing the bridge served
   * from its cache past its freshness (its `at`, read only if present) came
   * after a failed fetch: `transport`, though it is still pinned as before.
   * F-R8: `force` (a pin native asked for) also asks the bridge for a fresh
   * listing, and `want` names the devices it must list: a cached listing
   * from before a new own device registered cannot pin it. The bridge
   * marks the listing it fell back to for such a request (`stale`, read
   * only if present) when the fresh fetch failed: `transport` too, however
   * young its `at`.
   */
  async #ensureOwnPins(
    force: boolean,
    want?: readonly string[],
  ): Promise<PinOutcome> {
    try {
      const own = await this.#port.ownDeviceListing({ force, want });
      const { hash, listing } = own;
      if (!force && hash === this.#ownPinsHash) return "answered";
      await this.#invoke("e2ee_text_pin_own_devices", {
        userId: this.#port.selfUserId,
        devices: listing,
      });
      this.#ownPinsHash = hash;
      const at: unknown = (own as { at?: unknown }).at;
      if ((own as { stale?: unknown }).stale === true) return "transport";
      return typeof at === "number" &&
        this.#port.now() - at >= OWN_LISTING_FRESH_MS
        ? "transport"
        : "answered";
    } catch (err) {
      if (isDisposed(err)) throw err;
      this.#log("warn", "own device pin failed", { type: viewTagOf(err) });
      return pinFailureOutcome(err);
    }
  }

  /**
   * D18: pin a user's devices (own user: the own-device listing). FXP F-L6
   * (MJ-1): resolves how it went: `answered` once the listing reached
   * native (the call returns only NEW pins, so "already pinned" and "not
   * listed" look alike; only a `_process` re-run tells), else
   * `pinFailureOutcome`. Callers that ignore it behave as before.
   */
  async #pinFor(userId: string, deviceIds: string[]): Promise<PinOutcome> {
    if (userId === this.#port.selfUserId) {
      return this.#ensureOwnPins(true, deviceIds);
    }
    try {
      await this.#port.pinCallIdentities(userId, deviceIds);
      return "answered";
    } catch (err) {
      this.#log("warn", "identity pin failed", { type: viewTagOf(err) });
      return pinFailureOutcome(err);
    }
  }

  #marker(
    rec: ChannelRec,
    m: Parameters<ProtectedTextManagerCallbacks["onTimelineMarker"]>[1],
  ): void {
    try {
      this.#cb.onTimelineMarker(rec.id, m);
    } catch {
      this.#log("error", "onTimelineMarker threw", { channelId: rec.id });
    }
  }

  /**
   * FXP F-L6 (M2): the view's `groupError`. A refused Welcome's alarm
   * (`rec.welcomeRefusal`) shows as the loud `mls_leaf_rejected` until
   * native accepts that group, even after a rejoin grant cleared the join
   * block; only another sticky loud tag (the X#1 record) is shown instead.
   */
  #shownGroupError(rec: ChannelRec): ViewErrorTag | null {
    if (rec.welcomeRefusal === null || rec.stickyGroupError !== null) {
      return rec.groupError;
    }
    return "mls_leaf_rejected";
  }

  #view(rec: ChannelRec): ProtectedChannelView {
    const recovery = this.#recoveryView(rec);
    return {
      channelId: rec.id,
      seatListError: rec.seatListError,
      groupError: this.#shownGroupError(rec),
      native: rec.native,
      serverGroup: rec.serverGroup,
      seats: rec.seats,
      rosterMismatchSinceMs: rec.rosterMismatchSinceMs,
      signerLeafMissingRetries: rec.signerLeafMissingRetries,
      welcomeRetriesExhausted: rec.welcomeRetriesExhausted,
      ownerChangePending: rec.ownerChangePending,
      recreateAvailable: rec.recreateAvailable,
      publishInFlight: rec.publishInFlight,
      ...(rec.savingHistory ? { savingHistory: true as const } : {}),
      maybeUnsent: rec.maybeUnsent,
      capacity: rec.capacity,
      clientOutdated: rec.clientOutdated,
      ownerNotice: rec.ownerNotice,
      resecuringSinceMs: rec.resecuringSinceMs,
      ownerChangeUnlisted:
        rec.ownerChangeUnlisted !== null &&
        rec.native?.owner_pin?.pending_signer?.device_id ===
          rec.ownerChangeUnlisted.deviceId,
      historyWalk: rec.historyWalk,
      ...(recovery === undefined ? {} : { recovery }),
      ...(this.#recoveryGuarded(rec) ? { recoveryOpen: true as const } : {}),
      ...this.#rejoinView(rec),
      ...(rec.native?.owner_signer === "removed"
        ? { signerRemoved: true as const }
        : {}),
    };
  }

  #emit(rec: ChannelRec): void {
    if (this.#disposed) return;
    // OR-10: a new list or pin state offers Review again.
    if (
      rec.ownerChangeUnlisted !== null &&
      rec.ownerChangeUnlisted.key !== this.#ownerKey(rec)
    ) {
      rec.ownerChangeUnlisted = null;
    }
    // FXF: the 6c count shown is only ever the current group's.
    this.#rebindLeafMissing(rec);
    this.#trackResecuring(rec);
    try {
      this.#cb.onView(rec.id, this.#view(rec));
    } catch {
      this.#log("error", "onView threw", { channelId: rec.id });
    }
  }

  /**
   * S2-D36 input: the shield this view yields (flags from the client cache;
   * this manager only runs where the text plane is capable). Entering
   * `resecuring` stamps `port.now()`, leaving it clears the stamp. Never a
   * security input: it only times the amber escalation.
   */
  #trackResecuring(rec: ChannelRec): void {
    const state = this.#shieldOf(rec);
    if (state === "resecuring") {
      rec.resecuringSinceMs ??= this.#port.now();
    } else {
      rec.resecuringSinceMs = null;
    }
  }

  /** The channel's shield as the views have it; null when it can't be told. */
  #shieldOf(rec: ChannelRec): string | null {
    try {
      const server = this.#port.shieldServer?.(rec.id);
      return computeShieldState(this.#shieldInputs(rec, server));
    } catch {
      return null;
    }
  }

  #shieldInputs(rec: ChannelRec, server: ShieldServerFlags | undefined) {
    const info = this.#port.channelInfo(rec.id);
    return shieldInputsFromView(
      this.#view(rec),
      {
        serverProtected: info ? info.serverProtected : !rec.stripped,
        locallyPinned: info ? info.locallyPinned : true,
        capable: true,
        server,
      },
      this.#port.now(),
    );
  }

  /** OR-10: the list and pin state a withheld Review is bound to. */
  #ownerKey(rec: ChannelRec): string {
    const l = rec.seats?.list ?? null;
    const pin = rec.native?.owner_pin ?? null;
    return JSON.stringify([
      l?.version ?? null,
      l?.signature ?? null,
      pin?.status ?? null,
      pin?.owner_device_id ?? null,
      pin?.pending_signer?.device_id ?? null,
    ]);
  }

  /**
   * S2 (h): index a group id native or the server reported for `channelId`
   * (both indexes: this manager's, then the bridge's through
   * `onGroupReported`), BEFORE any join or process for it. A malformed id
   * or generation (`RangeError`) is logged and skipped; one that maps
   * elsewhere is logged without ids and never re-routed.
   */
  #report(
    channelId: string,
    groupId: unknown,
    generation: unknown,
    source: string,
  ): void {
    if (groupId === null || groupId === undefined) return;
    if (generation === null || generation === undefined) return;
    try {
      this.#index.addReported(
        groupId as string,
        channelId,
        generation as number,
      );
    } catch (err) {
      if (err instanceof RangeError) {
        this.#log("warn", "reported group id malformed", { channelId, source });
      } else {
        this.#log("warn", "reported group id conflict", { source });
      }
      return;
    }
    const extra = this.#cb as Partial<ProtectedTextManagerExtraCallbacks>;
    try {
      extra.onGroupReported?.(
        channelId,
        groupId as string,
        generation as number,
      );
    } catch {
      this.#log("error", "onGroupReported threw", { channelId });
    }
  }

  /** (h) The `as_of_*` group of a seats snapshot (skipped without both). */
  #reportSeats(rec: ChannelRec, seats: ProtectedSeatsResponse): void {
    this.#report(rec.id, seats.as_of_group_id, seats.as_of_generation, "seats");
  }

  /**
   * S2 (i): an `owner_notice` of a verify verdict or a process outcome:
   * the view keeps the latest, and ONE `owner_notice` toast is raised.
   * Neither changes the shield.
   */
  #noteOwnerNotice(rec: ChannelRec, raw: unknown): void {
    if (raw === undefined || raw === null) return;
    const notice = ownerNoticeOf(raw);
    if (notice === null) {
      this.#log("warn", "owner notice malformed", { channelId: rec.id });
      return;
    }
    rec.ownerNotice = notice;
    this.#log("info", "owner notice", { channelId: rec.id, kind: notice.kind });
    this.#emit(rec);
    try {
      this.#port.notify("owner_notice");
    } catch {
      this.#log("error", "notify threw", { channelId: rec.id });
    }
  }

  /**
   * S4 floor (a): the server refused this client's text protocol. Join and
   * create stop for the channel until reload (no retry loop). Ids only.
   */
  #markOutdated(rec: ChannelRec, min: number): void {
    rec.clientOutdated = min;
    this.#log("warn", "client outdated for this channel", {
      channelId: rec.id,
    });
    this.#emit(rec);
  }

  // -------------------------------------------------------------------------
  // S4 history: the flag, links out, the duty, the owner check (L2m)
  // -------------------------------------------------------------------------

  /**
   * The server's `history_setting` advert as the bridge holds it, read at
   * call time (R-W4-9). Anything but a literal true is off, and so is a
   * port that has no such member or throws. It gates writes and new
   * activity only (R-W4-31), never the policy callback or a row decision.
   */
  #historyOn(): boolean {
    try {
      return this.#port.historySetting?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * History activity that needs the S4 native commands (the walk, a link
   * build): the flag on, and no such command found missing (R-W4-33).
   */
  #historyRuns(): boolean {
    return !this.#noHistoryCommands && this.#historyOn();
  }

  /** Link writes: `#historyRuns`, and no PUT answered `disabled` / `outdated`. */
  #linksOn(): boolean {
    return !this.#linksOff && this.#historyRuns();
  }

  /**
   * R-W4-33: an S2-era shell answered a history command as missing
   * (`isMissingCommandError`). History is off for the session: no walk, no
   * link build. Rows a walk left pending are decided again and get the S2
   * markers (`#requestWalk` answers `floor`).
   */
  #latchNoHistoryCommands(command: TextCommand): void {
    if (this.#noHistoryCommands) return;
    this.#noHistoryCommands = true;
    this.#log("error", "history command missing: history off this session", {
      command,
    });
    for (const rec of this.#channels.values()) this.#rerunPending(rec);
  }

  /** Refuse a history owner call while the flag is off, before anything. */
  #requireHistory(channelId: string): void {
    if (this.#historyOn()) return;
    this.#log("error", "history call with history_setting off", { channelId });
    throw clientFailure("history_setting_off");
  }

  /**
   * A wait of the history plane (a duty stagger, a link PUT backoff) on the
   * channel's own signal. False when it was cut short or the manager is
   * gone: the caller stops there.
   */
  async #historyWait(signal: AbortSignal, ms: number): Promise<boolean> {
    if (this.#disposed || signal.aborted) return false;
    if (ms > 0) {
      try {
        await this.#port.sleep(ms, signal);
      } catch {
        return false;
      }
    }
    return !this.#disposed && !signal.aborted;
  }

  /** This device is one of the user native pinned as the channel's owner. */
  #ownerDevice(rec: ChannelRec): boolean {
    const owner = rec.native?.owner_pin?.owner_user_id ?? null;
    return owner !== null && owner === this.#port.selfUserId;
  }

  /** This device's leaf position in `groupId`, null when it is not known. */
  #ownLeaf(rec: ChannelRec, groupId: string): number | null {
    const n = rec.native;
    if (n === null || n.group_id !== groupId) return null;
    const i = n.members.findIndex(
      (m) =>
        m.user_id === this.#port.selfUserId &&
        m.device_id === this.#port.selfDeviceId,
    );
    return i < 0 ? null : i;
  }

  /** A link duty is still owed: `groupId` is the group held and current. */
  #dutyOwed(rec: ChannelRec, groupId: string): boolean {
    const n = rec.native;
    return n !== null && n.group_id === groupId && holdsCurrentGroup(n);
  }

  /**
   * S4 (design 8.5 "Refresh", OPEN 3): count new epoch rows and ask the
   * bridge for a backup refresh every `BACKUP_REFRESH_EPOCHS` of them.
   * Callers check the flag.
   */
  #countEpochs(n: number): void {
    this.#epochsSinceBackup += n;
    if (this.#epochsSinceBackup < BACKUP_REFRESH_EPOCHS) return;
    this.#epochsSinceBackup = 0;
    try {
      this.#deps.requestBackupRefresh();
    } catch {
      this.#log("warn", "backup refresh request threw", {});
    }
  }

  /**
   * After a processed outcome: the epoch count, and the link this device
   * may owe for the new epoch (R-W4-8). A committer writes its own link
   * from `_commit_won` (`#putWonLink`); a catch-up row is noted for the one
   * pass after the catch-up; a live commit is `memberDuty`'s to decide.
   */
  #historyAfterOutcome(
    rec: ChannelRec,
    out: TextProcessOutcome,
    origin: OutcomeOrigin,
  ): void {
    if (!this.#historyOn()) return;
    if (out.kind !== "duplicate") this.#countEpochs(1);
    // A device the commit removed holds no key of the new epoch: no link.
    if (out.removed_self === true) return;
    if (origin === "won") return;
    if (origin === "catch_up") {
      if (out.kind !== "commit_applied" || !int(out.epoch)) return;
      const span = rec.caughtUp;
      if (span === null || span.groupId !== out.group_id) {
        rec.caughtUp = {
          groupId: out.group_id,
          from: out.epoch,
          to: out.epoch,
        };
      } else {
        span.from = Math.min(span.from, out.epoch);
        span.to = Math.max(span.to, out.epoch);
      }
      return;
    }
    const duty = memberDuty({
      outcomeKind: out.kind,
      historySetting: this.#historyOn(),
      sessionDisabled: this.#linksOff || this.#noHistoryCommands,
      groupId: out.group_id,
      epoch: out.epoch,
      ownLeaf: this.#ownLeaf(rec, out.group_id),
    });
    if (!duty.run) return;
    this.#background(
      this.#runDuty(rec, duty.holder.groupId, duty.holder.epoch, duty.delayMs),
    );
  }

  /**
   * One member duty (design 3.14.6 step 2): after the leaf stagger, the
   * stored candidates of the holder, native's build over them, then the
   * PUT it asks for. Dropped when the wait was cut short or the group was
   * left or superseded meanwhile.
   */
  async #runDuty(
    rec: ChannelRec,
    groupId: string,
    epoch: number,
    delayMs: number,
  ): Promise<void> {
    const key = `${groupId}:${epoch}`;
    if (rec.duties.has(key)) return;
    rec.duties.add(key);
    const signal = rec.historyCtl.signal;
    try {
      if (!(await this.#historyWait(signal, delayMs))) return;
      // A8: the flag is read again after the wait, before the link GET.
      if (!this.#linksOn()) return;
      if (!this.#dutyOwed(rec, groupId)) {
        this.#log("info", "history duty dropped: group left or superseded", {
          channelId: rec.id,
          groupId,
          epoch,
        });
        return;
      }
      const candidates = await this.#candidatesOf(groupId, epoch);
      if (candidates === null) return;
      await this.#buildLink(rec, groupId, epoch, candidates, signal);
    } finally {
      rec.duties.delete(key);
    }
  }

  /** After `#catchUpInner`: the one batched duty pass (R-W4-8). */
  #dutyAfterCatchUp(rec: ChannelRec): void {
    const span = rec.caughtUp;
    rec.caughtUp = null;
    if (span === null || !this.#linksOn()) return;
    this.#background(this.#runCatchUpDuty(rec, span));
  }

  /**
   * The holders a catch-up applied, newest first, at most
   * `DUTY_BATCH_MAX` (`catchUpDuty`); the older ones are left to other
   * members. One leaf stagger before the pass, then holder by holder, the
   * link pages shared between them.
   */
  async #runCatchUpDuty(
    rec: ChannelRec,
    span: { groupId: string; from: number; to: number },
  ): Promise<void> {
    const { groupId } = span;
    const { holders, skipped } = catchUpDuty(
      { groupId, fromEpoch: span.from, toEpoch: span.to },
      this.#linksOn(),
    );
    if (holders.length === 0) return;
    const leaf = this.#ownLeaf(rec, groupId);
    if (leaf === null) return;
    if (skipped > 0) {
      this.#log("info", "history duty: older holders left to other members", {
        channelId: rec.id,
        groupId,
        count: skipped,
      });
    }
    const signal = rec.historyCtl.signal;
    if (!(await this.#historyWait(signal, leafStaggerMs(leaf)))) return;
    let before = holders[0] + 1;
    let ended = false;
    const byEpoch = new Map<number, HistoryLinkWire[]>();
    for (const epoch of holders) {
      if (!this.#linksOn() || signal.aborted) return;
      if (!this.#dutyOwed(rec, groupId)) {
        this.#log("info", "history duty dropped: group left or superseded", {
          channelId: rec.id,
          groupId,
          epoch,
        });
        return;
      }
      while (!ended && epoch < before) {
        const top = before;
        const page = await this.#linkPage(groupId, top, HISTORY_LINK_PAGE);
        if (page === "failed") return;
        if (page === "end") {
          ended = true;
          break;
        }
        for (const link of page) {
          const l: unknown = link;
          if (
            !isRecord(l) ||
            l.group_id !== groupId ||
            !int(l.epoch) ||
            l.epoch >= top
          ) {
            continue;
          }
          const bucket = byEpoch.get(l.epoch);
          if (bucket) bucket.push(link);
          else byEpoch.set(l.epoch, [link]);
          if (l.epoch < before) before = l.epoch;
        }
        // A page that brought nothing below `top` is the end of the list.
        if (before === top) ended = true;
      }
      await this.#buildLink(
        rec,
        groupId,
        epoch,
        byEpoch.get(epoch) ?? [],
        signal,
      );
      byEpoch.delete(epoch);
    }
  }

  /**
   * One page of `GET /mls/groups/:id/history_links`: the links whose holder
   * epoch is below `before`, newest holder first. `"end"` is an EMPTY page,
   * the only end there is; `"failed"` is every answer that is not a
   * readable 2xx. The rows are handed on as the server sent them. `walk`:
   * the signal of the walk that asks (`#walkGet`).
   */
  async #linkPage(
    groupId: string,
    before: number | null,
    limit: number,
    walk?: AbortSignal,
  ): Promise<HistoryLinkWire[] | "end" | "failed"> {
    const query =
      before === null ? `limit=${limit}` : `before=${before}&limit=${limit}`;
    const path = `/mls/groups/${encodeURIComponent(groupId)}/history_links?${query}`;
    const r = walk
      ? await this.#walkGet(walk, path)
      : await this.#api("GET", path);
    const links: unknown =
      r !== null && is2xx(r.status) && isRecord(r.body) ? r.body.links : null;
    if (!Array.isArray(links)) {
      this.#log("warn", "history links unread", {
        groupId,
        status: r === null ? null : r.status,
      });
      return "failed";
    }
    return links.length === 0 ? "end" : (links as HistoryLinkWire[]);
  }

  /** The stored candidates of ONE holder; null when they could not be read. */
  async #candidatesOf(
    groupId: string,
    epoch: number,
  ): Promise<HistoryLinkWire[] | null> {
    const page = await this.#linkPage(
      groupId,
      epoch + 1,
      HISTORY_LINK_PAGE_ONE,
    );
    if (page === "failed") return null;
    if (page === "end") return [];
    return page.filter((link) => {
      const l: unknown = link;
      return isRecord(l) && l.group_id === groupId && l.epoch === epoch;
    });
  }

  /**
   * `_history_link_build` for one holder, then what L1k's `buildAnswer`
   * makes of it: a PUT, a log line, an owner toast, or nothing. A link
   * native refused is never sent, and the writer ids native lists stay
   * inside `buildAnswer`. Never rejects except on dispose.
   */
  async #buildLink(
    rec: ChannelRec,
    groupId: string,
    epoch: number,
    candidates: HistoryLinkWire[],
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#linksOn() || signal.aborted) return;
    const ids = { channelId: rec.id, groupId, epoch };
    let built: HistoryLinkBuilt;
    try {
      built = await this.#invoke("e2ee_text_history_link_build", {
        groupId,
        epoch,
        candidates,
      });
    } catch (err) {
      if (isDisposed(err)) throw err;
      if (isMissingCommandError(err)) {
        this.#latchNoHistoryCommands("e2ee_text_history_link_build");
        return;
      }
      this.#log("warn", "history link build failed", {
        ...ids,
        type: viewTagOf(err),
      });
      return;
    }
    const answer = buildAnswer(built);
    const holder = `${groupId}:${epoch}`;
    if (answer.log === "too_large") {
      this.#log("error", "history link not built: too large", ids);
      this.#ownerToast(rec, "history_too_large", [holder]);
    } else if (answer.log === "hidden") {
      this.#log("debug", "history link not built: hidden", ids);
    } else if (answer.log === "not_derived") {
      // A stored candidate that already carries this device's keys answers
      // no link and no reason (3.14.6 step 2): the duty is done, not failed.
      const discharged =
        isRecord(built) &&
        built.link === null &&
        built.refused === null &&
        candidates.length > 0;
      this.#log(
        discharged ? "debug" : "error",
        discharged
          ? "history link already stored"
          : "history link not built: not derived",
        ids,
      );
    }
    if (answer.ownerNotice) this.#ownerToast(rec, "history_mismatch", [holder]);
    if (answer.put === null) return;
    await this.#putLink(rec, answer.put.link, answer.put.contest, signal);
  }

  /**
   * PUT one history link (design 3.14.6; L1k `classifyLinkPut`). `link` is
   * the object native returned: it is the body of every attempt, never
   * rebuilt. 204 and `HistoryLinkExists` end it; `disabled` / `outdated`
   * end every link write of this session; 5xx, 429 and no answer wait and
   * send the same object again; anything else drops this link. Never
   * rejects except on dispose.
   */
  async #putLink(
    rec: ChannelRec,
    link: HistoryLinkWire,
    contest: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const path = linkPutPath(link, contest);
    const ids = {
      channelId: rec.id,
      groupId: link.group_id,
      epoch: link.epoch,
    };
    // Design 3.14.6 step 3: the contesting bridge says so loudly, ids only.
    if (contest) this.#log("error", "history link contested", ids);
    for (let attempt = 1; ; attempt++) {
      if (!this.#linksOn() || signal.aborted) return;
      const r = await this.#api("PUT", path, link);
      const answer = classifyLinkPut(
        r === null
          ? "transport"
          : {
              status: r.status,
              errorType: errorTypeOf(r.body),
              feature:
                isRecord(r.body) && str(r.body.feature) ? r.body.feature : null,
            },
        attempt,
      );
      switch (answer.kind) {
        case "done":
        case "exists":
          return;
        case "disabled":
        case "outdated":
          this.#linksOff = true;
          this.#log(
            answer.kind === "outdated" ? "error" : "warn",
            "history links stopped for this session",
            { ...ids, reason: answer.kind },
          );
          return;
        case "retry":
          if (!(await this.#historyWait(signal, answer.afterMs))) return;
          break;
        case "refused":
          this.#log("error", "history link PUT refused", {
            ...ids,
            status: r === null ? null : r.status,
            attempts: attempt,
          });
          return;
        default: {
          const _x: never = answer;
          return;
        }
      }
    }
  }

  /**
   * The committer's link (design 3.14.6 step 1): `history_link` of a
   * `_commit_won` answer, a `duplicate` one included, PUT as native
   * returned it. Called after the outcome was handled; the PUT is not
   * awaited and nothing here can fail the won commit.
   */
  #putWonLink(rec: ChannelRec, out: TextProcessOutcome): void {
    try {
      if (!this.#linksOn() || out.removed_self === true) return;
      const link: unknown = out.history_link;
      if (link === undefined || link === null) return;
      // The same shape check a built link gets before it can address a PUT.
      const answer = buildAnswer({
        link: link as HistoryLinkWire,
        contest: false,
        mismatched_writers: [],
        refused: null,
      });
      if (answer.put === null) {
        this.#log("error", "won commit: history link unreadable", {
          channelId: rec.id,
          groupId: out.group_id,
          epoch: out.epoch,
        });
        return;
      }
      this.#background(
        this.#putLink(rec, answer.put.link, false, rec.historyCtl.signal),
      );
    } catch {
      this.#log("error", "won commit: history link not sent", {
        channelId: rec.id,
      });
    }
  }

  /**
   * An owner history notice (L1s `historyOwnerNotice`): only on a device of
   * the user native pinned as the owner, and once per session for a holder.
   * It names no writer, channel or time.
   */
  #ownerToast(
    rec: ChannelRec,
    kind: "history_mismatch" | "history_too_large",
    holders: readonly string[],
  ): void {
    if (!this.#ownerDevice(rec)) return;
    const fresh = holders
      .map((holder) => `${kind}:${rec.id}:${holder}`)
      .filter((key) => !this.#ownerToasted.has(key));
    if (fresh.length === 0) return;
    for (const key of fresh) this.#ownerToasted.add(key);
    const where = historyOwnerNotice(kind);
    if (where === "inline") return;
    try {
      this.#port.notify(where);
    } catch {
      this.#log("error", "notify threw", { channelId: rec.id });
    }
  }

  /**
   * A failed history owner call. The three client reasons of design 9.2
   * "S4" are placed by L1s `historyOwnerNotice`: all three are inline
   * errors of the settings page, so the rejection the caller gets is the
   * notice and nothing is raised here; a kind L1s places as a toast would
   * be. The failure itself is passed on unchanged by the caller.
   */
  #ownerHistoryFailed(rec: ChannelRec, err: unknown): void {
    if (!isFlowFailure(err) || err.source !== "client") return;
    const kind = OWNER_HISTORY_REASONS.find((k) => k === err.reason);
    if (kind === undefined) return;
    this.#log("warn", "history owner call failed", {
      channelId: rec.id,
      reason: kind,
    });
    const where = historyOwnerNotice(kind);
    if (where === "inline") return;
    try {
      this.#port.notify(where);
    } catch {
      this.#log("error", "notify threw", { channelId: rec.id });
    }
  }

  /**
   * The owner's contest check (design 3.14.6 step 3), on a
   * `ProtectedChannelChanged` naming `history`: re-read the native state,
   * then, on an owner-user device only, open the stored candidates of the
   * newest holders (at most `OWNER_CHECK_HOLDERS`) with native's build. A
   * signed mismatch raises ONE `history_mismatch` toast, `too_large` one
   * `history_too_large`. Nothing is PUT from here and no writer is named.
   */
  #ownerHistoryCheck(rec: ChannelRec): void {
    if (rec.ownerCheck) return;
    rec.ownerCheck = true;
    this.#background(
      (async () => {
        try {
          const n = await this.#readState(rec);
          // A8: the flag is read again after the wait, before the link GET.
          if (!this.#historyRuns()) return;
          if (n === null || !this.#ownerDevice(rec)) return;
          if (n.group_id === null || !int(n.epoch)) return;
          const groupId = n.group_id;
          const page = await this.#linkPage(
            groupId,
            n.epoch + 1,
            OWNER_CHECK_HOLDERS * HISTORY_LINK_PAGE_ONE,
          );
          if (!Array.isArray(page)) return;
          const byEpoch = new Map<number, HistoryLinkWire[]>();
          for (const link of page) {
            const l: unknown = link;
            if (!isRecord(l) || l.group_id !== groupId || !int(l.epoch)) {
              continue;
            }
            const bucket = byEpoch.get(l.epoch);
            if (bucket) bucket.push(link);
            else byEpoch.set(l.epoch, [link]);
          }
          const holders = [...byEpoch.keys()]
            .sort((a, b) => b - a)
            .slice(0, OWNER_CHECK_HOLDERS);
          const mismatched: string[] = [];
          const tooLarge: string[] = [];
          for (const epoch of holders) {
            if (!this.#historyRuns()) return;
            let built: HistoryLinkBuilt;
            try {
              built = await this.#invoke("e2ee_text_history_link_build", {
                groupId,
                epoch,
                candidates: byEpoch.get(epoch) ?? [],
              });
            } catch (err) {
              if (isDisposed(err)) throw err;
              if (isMissingCommandError(err)) {
                this.#latchNoHistoryCommands("e2ee_text_history_link_build");
                return;
              }
              this.#log("warn", "history owner check: build failed", {
                channelId: rec.id,
                groupId,
                epoch,
                type: viewTagOf(err),
              });
              continue;
            }
            const answer = buildAnswer(built);
            if (answer.ownerNotice) mismatched.push(`${groupId}:${epoch}`);
            if (answer.log === "too_large") {
              tooLarge.push(`${groupId}:${epoch}`);
            }
          }
          if (mismatched.length > 0) {
            this.#log("error", "history links differ from this device's", {
              channelId: rec.id,
              groupId,
              count: mismatched.length,
            });
            this.#ownerToast(rec, "history_mismatch", mismatched);
          }
          if (tooLarge.length > 0) {
            this.#ownerToast(rec, "history_too_large", tooLarge);
          }
        } finally {
          rec.ownerCheck = false;
        }
      })(),
    );
  }

  // -------------------------------------------------------------------------
  // S4 history: the walk (design 3.14.8; L1w `runWalk`)
  // -------------------------------------------------------------------------

  /** `TextChannelState.history_floor`, shape-checked; null when none. */
  #floorOf(
    n: TextChannelState,
  ): { groupId: string; epoch: number; stopped: string | null } | null {
    const f: unknown = n.history_floor;
    if (!isRecord(f) || !str(f.group_id) || f.group_id === "") return null;
    if (!int(f.epoch)) return null;
    return {
      groupId: f.group_id,
      epoch: f.epoch,
      stopped: str(f.stopped) ? f.stopped : null,
    };
  }

  /**
   * A4: remember `oldest_held` of an `unknown_epoch` a row decrypt of
   * `channelId` answered (native `message.rs` `unknown_epoch`: the first
   * epoch of this device's current membership run in that group; null
   * when it holds none). `#walkStart` reads it. Never throws.
   */
  #noteOldestHeld(channelId: unknown, err: unknown): void {
    try {
      const e = nativeErrorOf(err) as Record<string, unknown> | null;
      if (e === null || e.type !== "unknown_epoch") return;
      if (!str(channelId) || !str(e.group_id) || e.group_id === "") return;
      const rec = this.#channels.get(channelId);
      if (!rec) return;
      rec.oldestHeld.delete(e.group_id);
      if (!int(e.oldest_held)) return;
      rec.oldestHeld.set(e.group_id, e.oldest_held);
      if (rec.oldestHeld.size > OLDEST_HELD_MAX) {
        const first = rec.oldestHeld.keys().next().value;
        if (first !== undefined) rec.oldestHeld.delete(first);
      }
    } catch {
      // a refusal this cannot read starts no walk differently
    }
  }

  /**
   * R-W4-39: native refused the decrypt of `messageId` for a key it does
   * not hold. The group and epoch on record are the ones NATIVE named
   * (`unknown_epoch`; `mls_group_not_found` names a group only), never the
   * row's own `encrypted`. Any other answer, and a row sent after this
   * device's removal (`removed_self`), leaves no record. Never throws.
   */
  #noteRefused(messageId: unknown, err: unknown): void {
    try {
      if (!str(messageId) || messageId === "") return;
      this.#floorRefused.delete(messageId);
      const e = nativeErrorOf(err) as Record<string, unknown> | null;
      if (e === null || !str(e.group_id) || e.group_id === "") return;
      let epoch: number | null = null;
      if (e.type === "unknown_epoch") {
        if (e.removed_self === true || !int(e.epoch)) return;
        epoch = e.epoch;
      } else if (e.type !== "mls_group_not_found") {
        return;
      }
      this.#floorRefused.set(messageId, { groupId: e.group_id, epoch });
      if (this.#floorRefused.size > VIEW_CACHE_MAX) {
        const first = this.#floorRefused.keys().next().value;
        if (first !== undefined) this.#floorRefused.delete(first);
      }
    } catch {
      // a refusal this cannot read places no marker
    }
  }

  /**
   * R-W4-39: native decrypted `messageId`. It is no floor row any more,
   * and the floor marker may not stand above the oldest such row: one
   * raised above it is placed again, lower, when a row is there to place
   * it by. A row that stood below the marker until now may have been the
   * last one it was there for. Never throws.
   */
  #noteDecrypted(channelId: unknown, messageId: unknown): void {
    try {
      if (!str(channelId) || !str(messageId)) return;
      const refused = this.#floorRefused.delete(messageId);
      const rec = this.#channels.get(channelId);
      const at = ulidTimeMs(messageId);
      if (!rec || at === null) return;
      const oldest = rec.oldestOkMs === null || at < rec.oldestOkMs;
      if (oldest) rec.oldestOkMs = at;
      const raised = rec.floorShown?.atMs ?? null;
      if (raised === null || this.#disposed) return;
      if (refused || (oldest && raised > at)) this.#placeFloor(rec);
    } catch {
      // nothing is placed by an answer this cannot read
    }
  }

  /**
   * Where the walk for a missing epoch starts: the lowest held epoch above
   * it. A miss below the floor native reports (the bottom of the run an
   * earlier walk ended in), or in a group that is neither the floor's nor
   * the held one (reached through the chain only), starts AT the floor.
   * Any other miss below `oldest_held` of its group starts AT `oldest_held`
   * (A4: the first epoch of this device's current membership run, which
   * native named in the row's `unknown_epoch`): there is no floor before
   * the first walk, and a floor may be an older run below the gap. Only a
   * hole inside the held run is left to a guess, one above it, which
   * `runWalk` steps up while native refuses it. `"unknown"`: no state yet.
   * `"none"`: nothing to start from.
   */
  #walkStart(
    rec: ChannelRec,
    groupId: string,
    epoch: number,
  ): { groupId: string; holderEpoch: number } | "none" | "unknown" {
    const n = rec.native;
    if (n === null) return "unknown";
    const floor = this.#floorOf(n);
    if (floor !== null) {
      const below =
        groupId === floor.groupId
          ? epoch < floor.epoch
          : groupId !== n.group_id;
      if (below) return { groupId: floor.groupId, holderEpoch: floor.epoch };
    } else if (groupId !== n.group_id) {
      return "none";
    }
    const oldest = rec.oldestHeld.get(groupId);
    if (oldest !== undefined && epoch < oldest) {
      return { groupId, holderEpoch: oldest };
    }
    return { groupId, holderEpoch: epoch + 1 };
  }

  /** `epoch` of `groupId` lies below the stop a walk of this session found. */
  #belowFloor(rec: ChannelRec, groupId: string, epoch: number): boolean {
    const floor = rec.walkFloor;
    if (floor === null) return false;
    return groupId === floor.groupId
      ? epoch < floor.epoch
      : groupId !== (rec.native?.group_id ?? null);
  }

  /**
   * B4's `HistoryOps.requestWalk`: run (or join) the channel's history walk
   * for a missing epoch and answer only once a walk ENDED or has to be
   * retried later. One walk per channel at a time: a request that finds one
   * running waits for it, and starts its own only when that walk neither
   * brought its epoch nor stopped above it. `imported`: the key is there
   * now. `floor`: a walk ended without it, or none may run (the history
   * flag is off, R-W4-31: the row then gets its S2 marker instead of
   * waiting; the shell has no history commands, R-W4-33). `retry_later`:
   * nothing final.
   */
  async #requestWalk(
    channelId: string,
    groupId: string,
    epoch: number,
  ): Promise<WalkAnswer> {
    const rec = this.#channels.get(channelId);
    if (this.#disposed) return "retry_later";
    if (!this.#historyRuns()) return "floor";
    if (!rec) return "retry_later";
    const key = `${groupId}:${epoch}`;
    for (let round = 0; round < WALK_JOIN_ROUNDS; round++) {
      if (this.#noHistoryCommands) return "floor";
      if (this.#walked.has(key)) return "imported";
      if (this.#belowFloor(rec, groupId, epoch)) return "floor";
      let walk = rec.walk;
      let own = false;
      if (walk === null) {
        if (rec.native === null) await this.#readState(rec);
        // Another request may have started one while the state was read.
        walk = rec.walk;
        if (walk === null) {
          const start = this.#walkStart(rec, groupId, epoch);
          if (start === "unknown") return "retry_later";
          if (start === "none") return "floor";
          walk = this.#startWalk(rec, start);
          own = true;
        }
      }
      const end = await walk;
      if (end.kind === "unsupported") return "floor";
      if (end.kind === "retry_later") return "retry_later";
      if (this.#walked.has(key)) return "imported";
      if (own) return "floor";
    }
    return "retry_later";
  }

  /**
   * Start the channel's walk (callers checked none is running). The
   * promise never rejects; it settles after the result was applied.
   * `forRow`: it is made again for one more row (`#walkForAuthor`).
   */
  #startWalk(
    rec: ChannelRec,
    start: { groupId: string; holderEpoch: number },
    forRow = false,
  ): Promise<WalkEnd> {
    rec.historyWalk = "running";
    this.#emit(rec);
    const signal = rec.historyCtl.signal;
    const seen: WalkSeen = { epochs: new Set(), known: new Set() };
    const run = (async (): Promise<WalkEnd> => {
      let result: WalkResult;
      try {
        result = await runWalk(this.#walkPorts(rec, signal, seen), start);
      } catch {
        // `runWalk` never rejects; nothing is read into it if it does.
        result = {
          end: { kind: "retry_later", reason: "transport" },
          imported: [],
          refused: [],
        };
      }
      // C4: `walkHistory` takes a walk that could not finish up from here.
      rec.walkRetry = result.end.kind === "retry_later" ? start : null;
      try {
        await this.#afterWalk(rec, result, seen, forRow);
      } catch (err) {
        if (!isDisposed(err)) {
          this.#log("warn", "history walk result not applied", {
            channelId: rec.id,
            type: viewTagOf(err),
          });
        }
      }
      return result.end;
    })();
    const done = run.finally(() => {
      if (rec.walk === done) rec.walk = null;
    });
    rec.walk = done;
    // Rows an earlier walk left pending are decided by this result.
    void done.then((end) => {
      if (end.kind !== "retry_later") this.#rerunPending(rec);
      // One that was loaded while this walk ran
      this.#walkForAuthor(rec);
    });
    return done;
  }

  /** L1w's ports over the real courier, native and listing pin. */
  #walkPorts(rec: ChannelRec, signal: AbortSignal, seen: WalkSeen): WalkPorts {
    const commits: WalkCommits = { rows: new Map(), lowest: new Map() };
    const alive = () => {
      if (signal.aborted) throw clientFailure("history_stopped");
    };
    return {
      links: async (groupId, before) => {
        if (signal.aborted) return "failed";
        return this.#linkPage(groupId, before, HISTORY_LINK_PAGE, signal);
      },
      commit: async (groupId, epoch) => {
        alive();
        return this.#walkCommit(rec, signal, commits, groupId, epoch);
      },
      probeRows: async (groupId, epoch) => {
        const rows = this.#probeRows(rec, groupId, epoch);
        seen.epochs.add(`${groupId}:${epoch}`);
        for (const row of rows) {
          seen.known.add(`${groupId}:${epoch}:${row.authorId}`);
        }
        return rows;
      },
      importSteps: (groupId, session, steps) => {
        alive();
        for (const link of steps.flatMap((step) => step.candidates)) {
          seen.known.add(
            `${link.prev_group_id}:${link.prev_epoch}:${link.writer_user_id}`,
          );
        }
        return this.#enqueue(rec.id, () =>
          this.#invoke("e2ee_text_history_import", {
            groupId,
            session,
            steps,
          }),
        );
      },
      pin: async (userId, deviceId) =>
        (await this.#pinFor(userId, [deviceId])) === "answered",
      log: (level, msg, ids) => this.#log(level, msg, ids),
    };
  }

  /**
   * A GET of a walk. The server's limit is shared with this person's own
   * commits, so a 429 is waited out, once. A second one ends the walk, and so
   * does a wait longer than `WALK_LIMITED_WAIT_MAX_MS`.
   */
  async #walkGet(
    signal: AbortSignal,
    path: string,
  ): Promise<TextApiResponse | null> {
    const r = await this.#api("GET", path);
    if (r === null || r.status !== 429) return r;
    const wait = retryAfterMs(r) ?? publishBackoffMs(0);
    if (wait > WALK_LIMITED_WAIT_MAX_MS) return r;
    return (await this.#historyWait(signal, wait)) ? this.#api("GET", path) : r;
  }

  /**
   * The stored commit row of `epoch` for the walk, or null when the server
   * holds none (pruned). The walk goes down and asks for h, then h - 1, so
   * a miss reads a window ending at `epoch` and keeps every row of it.
   * Each row passes `parseCommitInfo` (R-W4-7: a `created_at` that is not
   * a safe integer is left out, logged here); `runWalk` checks it again.
   * Rejects when the request failed: the walk then retries later.
   *
   * Rows found by an earlier walk of the channel are not asked for again.
   * Where a whole window has none, the oldest stored row is asked for once:
   * below it nothing is stored, and nothing more is asked in this walk.
   */
  async #walkCommit(
    rec: ChannelRec,
    signal: AbortSignal,
    commits: WalkCommits,
    groupId: string,
    epoch: number,
  ): Promise<unknown> {
    const cache = commits.rows;
    const key = (e: number) => `${groupId}:${e}`;
    if (cache.has(key(epoch))) return cache.get(key(epoch)) ?? null;
    const kept = rec.walkCommits.get(key(epoch));
    if (kept !== undefined) return kept;
    if (epoch < (commits.lowest.get(groupId) ?? 0)) return null;
    /** The rows from epoch `from` on; the lowest epoch and the highest. */
    const read = async (from: number) => {
      const r = await this.#walkGet(
        signal,
        `/mls/groups/${encodeURIComponent(groupId)}/commits?from_epoch=${from}`,
      );
      if (r === null) throw { source: "transport" } satisfies TextFlowFailure;
      if (!is2xx(r.status)) throw serverFailure(r);
      const rows: unknown = isRecord(r.body) ? r.body.commits : null;
      if (!Array.isArray(rows)) throw clientFailure("history_commits_unread");
      let top = -1;
      let low = Infinity;
      for (const raw of rows) {
        const parsed = parseCommitInfo(raw);
        if (parsed === null || parsed.row.group_id !== groupId) {
          this.#log("error", "history walk: stored commit unreadable", {
            groupId,
          });
          low = 0;
          continue;
        }
        if (parsed.droppedCreatedAt) {
          this.#log("error", "history walk: commit created_at dropped", {
            groupId,
            epoch: parsed.row.epoch,
          });
        }
        cache.set(key(parsed.row.epoch), parsed.row);
        // A walk only goes down: a row above it is of no use to the next
        if (parsed.row.epoch <= epoch && !signal.aborted) {
          keepNewest(
            rec.walkCommits,
            key(parsed.row.epoch),
            parsed.row,
            WALK_COMMITS_KEPT,
          );
        }
        top = Math.max(top, parsed.row.epoch);
        low = Math.min(low, parsed.row.epoch);
      }
      return { empty: rows.length === 0, top, low };
    };
    const window = Math.max(0, epoch - (WALK_COMMIT_WINDOW - 1));
    for (const from of window === epoch ? [epoch] : [window, epoch]) {
      const { empty, top, low } = await read(from);
      // The page ascends from `from`. Once it reached `epoch` (or is
      // empty), an epoch it passed without a row has none stored.
      if (empty || top >= epoch) {
        for (let e = from; e <= epoch; e++) {
          if (!cache.has(key(e))) cache.set(key(e), null);
        }
        if (from > 0 && low > epoch && !commits.lowest.has(groupId)) {
          commits.lowest.set(groupId, (await read(0)).low);
        }
        break;
      }
    }
    return cache.get(key(epoch)) ?? null;
  }

  /**
   * Probe candidates of one walk step: the encrypted rows of that group and
   * epoch among the rows this channel has loaded (no extra message fetch in
   * S4a). L1w picks at most 3, from distinct authors, none a writer of the
   * step above; fewer or none is fine.
   */
  #probeRows(rec: ChannelRec, groupId: string, epoch: number): ProbeSource[] {
    const out: ProbeSource[] = [];
    for (const row of this.#rows.values()) {
      const e = row.encrypted;
      if (row.channelId !== rec.id || e === null) continue;
      if (e.group_id !== groupId || e.epoch !== epoch) continue;
      out.push({
        id: row.id,
        authorId: row.authorId,
        nonce: row.nonce,
        encrypted: e,
      });
    }
    return out;
  }

  /**
   * Apply a walk result: remember what was imported, re-read the native
   * state (its floor, and the policy if it moved), raise the floor marker
   * of a stop, publish `historyWalk`, and decrypt again the rows whose
   * epochs arrived.
   */
  async #afterWalk(
    rec: ChannelRec,
    result: WalkResult,
    seen: WalkSeen,
    forRow: boolean,
  ): Promise<void> {
    if (result.imported.length > 0) {
      rec.proofWaitMs = 0;
      rec.proofAtMs = 0;
    } else if (forRow) {
      rec.proofWaitMs = Math.min(
        Math.max(rec.proofWaitMs * 2, PROOF_WALK_WAIT_MS),
        PROOF_WALK_WAIT_MAX_MS,
      );
      rec.proofAtMs = this.#port.now() + rec.proofWaitMs;
    }
    const held = rec.native?.group_id ?? null;
    for (const ref of result.imported) {
      this.#noteWalked(rec, ref.group_id, ref.epoch, held);
    }
    if (result.imported.length > 0 && this.#historyOn()) {
      this.#countEpochs(result.imported.length);
    }
    await this.#readState(rec);
    const end = result.end;
    if (end.kind === "unsupported") {
      // R-W4-33: nothing to retry in this shell; no floor marker either
      // (nothing was walked), the rows get their S2 markers.
      rec.historyWalk = "idle";
      this.#latchNoHistoryCommands("e2ee_text_history_import");
    } else if (end.kind === "retry_later") {
      // Retried only by the next `walkHistory` or the next paging that
      // needs it: no timer.
      rec.historyWalk = "retry_later";
      this.#log("info", "history walk to be retried", {
        channelId: rec.id,
        reason: end.reason,
      });
    } else {
      rec.historyWalk = "idle";
      if (end.kind === "stopped") {
        rec.walkSeen = plainStop(end.stop) ? seen : null;
        this.#noteFloor(
          rec,
          end.stop,
          end.floor === null
            ? null
            : { groupId: end.floor.group_id, epoch: end.floor.epoch },
          seen,
        );
      }
    }
    if (end.kind !== "retry_later") {
      this.#noteMissingLink(
        rec,
        end.kind === "stopped" && end.stop === "missing" ? end.holder : null,
      );
    }
    // Rows that ended in a refusal are read again by the next walk
    if (
      (end.kind === "stopped" && !plainStop(end.stop)) ||
      (end.kind === "retry_later" && end.reason === "argument")
    ) {
      rec.walkCommits.clear();
    }
    // The channel left the protected set meanwhile: as in `flagStripped`
    if (rec.stripped) rec.walkFloor = null;
    this.#emit(rec);
    if (result.imported.length > 0) {
      this.#redecryptImported(rec, result.imported);
    }
  }

  /**
   * A walk ended. Stopped at a `holder` with no link stored (`missing`), it
   * may only have been early: the member who writes the link waits its turn,
   * or is offline. The rows say "sent before this device joined" meanwhile,
   * which is true, and open once the link is there. Any other stop is not
   * asked about; a walk that could not finish (`retry_later`) leaves the asks
   * as they are.
   */
  #noteMissingLink(rec: ChannelRec, holder: HistoryEpochRef | null): void {
    const floor = rec.walkFloor;
    const ask = rec.linkAsk;
    if (
      holder !== null &&
      floor !== null &&
      ask !== null &&
      ask.groupId === holder.group_id &&
      ask.epoch === holder.epoch
    ) {
      ask.floor = floor;
      return;
    }
    ask?.wait?.abort();
    rec.linkAsk =
      holder === null || floor === null
        ? null
        : {
            groupId: holder.group_id,
            epoch: holder.epoch,
            floor,
            asked: 0,
            atMs: this.#port.now(),
            dueMs: null,
            wait: null,
          };
    this.#askForLink(rec, null);
  }

  /**
   * Ask again for the link the last walk found missing, while the channel is
   * open: after the waits of `LINK_ASK_MS`, then every `LINK_ASK_SLOW_MS`,
   * each one ask of the server, and another walk only when it has the link.
   * `why`: the channel was opened, or its history changed. That is one ask
   * more, now or `LINK_ASK_GAP_MS` after the last one; it does not count
   * among the timed ones. A change is told to every device at once, so each
   * asks a little later than the others.
   */
  #askForLink(rec: ChannelRec, why: "open" | "changed" | null): void {
    const ask = rec.linkAsk;
    if (ask === null || rec.openCtl === null || rec.stripped) return;
    if (this.#disposed || !this.#historyRuns()) return;
    if (why !== null) {
      const now = this.#port.now();
      let due = Math.max(now, ask.atMs + LINK_ASK_GAP_MS);
      if (why === "changed") {
        const { slot, fine } = this.#askSpread(rec, ask.groupId);
        due += ((slot + fine) / 10) * LINK_ASK_SPREAD_MS;
      }
      ask.dueMs = Math.min(ask.dueMs ?? Infinity, due);
    }
    ask.wait?.abort();
    const ctl = new AbortController();
    ask.wait = ctl;
    this.#background(this.#linkAskLoop(rec, ask, ctl.signal));
  }

  /**
   * This device's place among the devices of the group: `slot` 0 to 9 by its
   * leaf, or by its device id while the leaf is not known, and `fine` (0 up
   * to 1) by its device id.
   */
  #askSpread(rec: ChannelRec, groupId: string): { slot: number; fine: number } {
    let id = 0;
    for (const c of this.#port.selfDeviceId) {
      id = (id * 31 + (c.codePointAt(0) ?? 0)) % 10_007;
    }
    const leaf = this.#ownLeaf(rec, groupId);
    return { slot: (leaf ?? id) % 10, fine: (id % 1_000) / 1_000 };
  }

  async #linkAskLoop(
    rec: ChannelRec,
    ask: LinkAsk,
    signal: AbortSignal,
  ): Promise<void> {
    // Devices let in together do not ask together
    const spread = 1 + this.#askSpread(rec, ask.groupId).slot / 20;
    for (;;) {
      const timed = (LINK_ASK_MS[ask.asked] ?? LINK_ASK_SLOW_MS) * spread;
      const due =
        ask.dueMs === null
          ? Infinity
          : Math.max(0, ask.dueMs - this.#port.now());
      if (!(await this.#historyWait(signal, Math.min(timed, due)))) return;
      if (!this.#historyRuns()) return;
      if (timed <= due) ask.asked++;
      ask.dueMs = null;
      ask.atMs = this.#port.now();
      const links = await this.#candidatesOf(ask.groupId, ask.epoch);
      if (signal.aborted) return;
      // One walk at a time; another one may have answered it already
      while (rec.walk !== null) await rec.walk;
      if (signal.aborted || rec.linkAsk !== ask) return;
      if (links === null || links.length === 0) continue;
      rec.walkFloor = null;
      await this.#startWalk(rec, {
        groupId: ask.floor.groupId,
        holderEpoch: ask.floor.epoch,
      });
      if (signal.aborted || rec.linkAsk !== ask) return;
    }
  }

  /**
   * Native keeps the keys a walk brought only once a message proves them, by
   * an author who did not write the link to its epoch. A walk that came to
   * the channel's start (or to a missing link) kept nothing below the last
   * such message, however far it went. So when a row is loaded there that can
   * be the proof, walk once more: older pages open that way, one after the
   * other. After a walk that brought nothing the next one waits, longer each
   * time (`PROOF_WALK_WAIT_MS`); the row is found again when that is over.
   * Only while the channel is open: opening it looks again. `only`: look at
   * this one row.
   */
  #walkForAuthor(rec: ChannelRec, only?: ProtectedMessageRow): void {
    const seen = rec.walkSeen;
    const floor = rec.walkFloor;
    if (seen === null || floor === null || rec.walk !== null) return;
    if (rec.openCtl === null) return;
    if (this.#disposed || rec.stripped || !this.#historyRuns()) return;
    for (const row of only ? [only] : this.#rows.values()) {
      const e = row.encrypted;
      if (row.channelId !== rec.id || e === null) continue;
      // The row's own words pick the epoch: native proves it, or not
      if (!this.#floorRefused.has(row.id)) continue;
      const at = `${e.group_id}:${e.epoch}`;
      if (!seen.epochs.has(at)) continue;
      if (seen.known.has(`${at}:${row.authorId}`)) continue;
      if (this.#walked.has(at)) continue;
      const wait = rec.proofAtMs - this.#port.now();
      this.#background(
        wait > 0 ? this.#rowWaits(rec, wait) : this.#walkAgainFrom(rec, floor),
      );
      return;
    }
  }

  /** `#walkForAuthor` found a row too early: look again after `ms`. */
  async #rowWaits(rec: ChannelRec, ms: number): Promise<void> {
    if (rec.proofTimer) return;
    rec.proofTimer = true;
    const go = await this.#historyWait(rec.historyCtl.signal, ms);
    rec.proofTimer = false;
    if (go) this.#walkForAuthor(rec);
  }

  async #walkAgainFrom(
    rec: ChannelRec,
    floor: { groupId: string; epoch: number },
  ): Promise<void> {
    rec.walkFloor = null;
    const start = { groupId: floor.groupId, holderEpoch: floor.epoch };
    const end = await this.#startWalk(rec, start, true);
    if (end.kind !== "retry_later" || rec.stripped) return;
    if (rec.walk !== null || rec.walkFloor !== null) return;
    // Broken off: the floor stands, and the row waits for the next try
    rec.walkFloor = floor;
    this.#walkForAuthor(rec);
  }

  #noteWalked(
    rec: ChannelRec,
    groupId: string,
    epoch: number,
    held: string | null,
  ): void {
    this.#walked.add(`${groupId}:${epoch}`);
    if (this.#walked.size > WALKED_MAX) {
      const oldest = this.#walked.values().next().value;
      if (oldest !== undefined) this.#walked.delete(oldest);
    }
    if (groupId !== held) this.#notePredecessor(rec, groupId);
  }

  /** A group native reached below the held one in a walk of this channel. */
  #notePredecessor(rec: ChannelRec, groupId: string): void {
    const known = this.#predecessors.get(rec.id);
    if (known) known.add(groupId);
    else this.#predecessors.set(rec.id, new Set([groupId]));
  }

  /**
   * A walk stopped: remember the floor and raise the `history_floor`
   * timeline marker. There is one per channel; a later stop replaces it
   * only when it is lower (another group, or a lower epoch of the same
   * one) or gives another reason for the same floor. A loud one is replaced
   * by one that is not loud only when that walk passed it on its way down:
   * the server could otherwise take the link it was caught with away again,
   * and a walk that started below knows nothing about it. A stop this build
   * does not know is passed on as it came and reads loud (L1s
   * `historyFloorNotice`). Where and when the marker is raised is
   * `#placeFloor`'s (R-W4-32).
   */
  #noteFloor(
    rec: ChannelRec,
    stop: HistoryStop,
    reported: { groupId: string; epoch: number } | null,
    seen: WalkSeen,
  ): void {
    const native = rec.native === null ? null : this.#floorOf(rec.native);
    const floor =
      reported ??
      (native === null
        ? null
        : { groupId: native.groupId, epoch: native.epoch });
    const loud = historyFloorNotice(stop).tone === "loud";
    if (floor === null) {
      this.#log("error", "history walk stopped without a floor", {
        channelId: rec.id,
      });
      return;
    }
    this.#log(loud ? "error" : "info", "history walk stopped", {
      channelId: rec.id,
      groupId: floor.groupId,
      epoch: floor.epoch,
      loud,
    });
    rec.walkFloor = floor;
    if (floor.groupId !== (rec.native?.group_id ?? null)) {
      this.#notePredecessor(rec, floor.groupId);
    }
    const last = rec.floorMarker;
    if (
      last !== null &&
      last.groupId === floor.groupId &&
      (floor.epoch > last.epoch ||
        (floor.epoch === last.epoch && last.stop === stop))
    ) {
      return;
    }
    if (
      last !== null &&
      !loud &&
      historyFloorNotice(last.stop).tone === "loud" &&
      !this.#passed(seen, last, floor)
    ) {
      return;
    }
    rec.floorMarker = { ...floor, stop, atMs: null };
    this.#placeFloor(rec);
  }

  /** A walk came through the floor `from` and ended at the lower one `to`. */
  #passed(
    seen: WalkSeen,
    from: { groupId: string; epoch: number },
    to: { groupId: string; epoch: number },
  ): boolean {
    const path = [...seen.epochs];
    const at = path.indexOf(`${from.groupId}:${from.epoch}`);
    return at >= 0 && path.indexOf(`${to.groupId}:${to.epoch}`) > at;
  }

  /**
   * The keys native refused a row for lie at or below the floor `m` of
   * `rec` (R-W4-32). `epoch` null: native named the group only.
   */
  #atOrBelowFloor(
    rec: ChannelRec,
    m: { groupId: string; epoch: number },
    groupId: string,
    epoch: number | null,
  ): boolean {
    if (groupId === m.groupId) return int(epoch) && epoch <= m.epoch;
    // Another group: the held one and the ones a walk passed on its way
    // down are above the floor; one no walk reached is below it.
    if (groupId === (rec.native?.group_id ?? null)) return false;
    return this.#predecessors.get(rec.id)?.has(groupId) !== true;
  }

  /**
   * R-W4-32: raise the channel's `history_floor` marker where the list can
   * place it: `atMs` is the ULID time of the newest loaded row at or below
   * the floor epoch, plus 1 ms, so the marker sorts directly after that
   * row. While no such row is loaded the marker is not raised; it is when
   * one arrives (`#decryptOne`, `decryptHistory`), and it is raised again,
   * later, when a newer such row is loaded (the list places the latest
   * floor marker only). Never the wall clock: that would sort it under the
   * newest message. `only`: look at this one row instead of every row.
   *
   * R-W4-39: a row counts only by what NATIVE answered for it: its decrypt
   * was refused for a key native does not hold, and the group and epoch
   * native named lie at or below the floor (`#floorRefused`). The row's
   * own `encrypted` is the server's claim and places nothing: one made-up
   * row with a late id would pin the marker under the newest messages. An
   * epoch a walk brought since is no floor row either. And the marker
   * never stands above the oldest row native decrypted (`oldestOkMs`): a
   * row at or after it is not counted, and a marker raised above it
   * earlier is placed again, lower.
   *
   * It is taken away only when it no longer says anything true: it stands
   * for a missing link or the channel's start, rows below it are readable
   * now, and native refuses no row at or below the floor any more, wherever
   * that row stands. A loud one stays: the server can hand out a readable
   * row under an old id.
   */
  #placeFloor(rec: ChannelRec, only?: ProtectedMessageRow): void {
    const m = rec.floorMarker;
    if (m === null) return;
    const cap = rec.oldestOkMs;
    let newest: number | null = null;
    let holds = false;
    for (const row of only ? [only] : this.#rows.values()) {
      if (row.channelId !== rec.id) continue;
      const refused = this.#floorRefused.get(row.id);
      if (refused === undefined) continue;
      if (!this.#atOrBelowFloor(rec, m, refused.groupId, refused.epoch)) {
        continue;
      }
      // Also one whose key is there now, until native opened it
      holds = true;
      if (this.#walked.has(`${refused.groupId}:${refused.epoch}`)) continue;
      const at = ulidTimeMs(row.id);
      if (at === null || (cap !== null && at >= cap)) continue;
      if (newest === null || at > newest) newest = at;
    }
    if (newest === null) {
      const shown = rec.floorShown;
      if (
        !only &&
        !holds &&
        shown !== null &&
        plainStop(shown.stop) &&
        plainStop(m.stop) &&
        cap !== null &&
        shown.atMs > cap
      ) {
        rec.floorShown = null;
        m.atMs = null;
        this.#floorGone(rec);
      }
      return;
    }
    const atMs = newest + 1;
    // Moved up by a newer row; moved down only from above the cap.
    const tooHigh = m.atMs !== null && cap !== null && m.atMs > cap;
    if (m.atMs !== null && atMs <= m.atMs && !tooHigh) return;
    if (atMs === m.atMs) return;
    m.atMs = atMs;
    rec.floorShown = { atMs, stop: m.stop };
    this.#marker(rec, {
      kind: "history_floor",
      channelId: rec.id,
      groupId: m.groupId,
      epoch: m.epoch,
      stop: m.stop,
      atMs,
    });
  }

  /** Take the floor marker out of the timeline. */
  #floorGone(rec: ChannelRec): void {
    const extra = this.#cb as Partial<ProtectedTextManagerExtraCallbacks>;
    try {
      extra.onHistoryFloorGone?.(rec.id);
    } catch {
      this.#log("error", "onHistoryFloorGone threw", { channelId: rec.id });
    }
  }

  #lacksKey(view: ProtectedMessageView | undefined): boolean {
    return view?.status === "marker" && NO_KEY_MARKERS.includes(view.kind);
  }

  /**
   * Rows whose view is a marker for a key that was missing, and whose
   * epoch a walk just imported: decrypt them again, as rows of the history.
   * Of the live views only those that lacked the key: native's live-only
   * checks (a replay, a removed sender) ran on every other one, and what they
   * said stands.
   */
  #redecryptImported(
    rec: ChannelRec,
    imported: readonly { group_id: string; epoch: number }[],
  ): void {
    const got = new Set(imported.map((r) => `${r.group_id}:${r.epoch}`));
    const batch = newWalkBatch();
    for (const [id, view] of [...this.#views]) {
      if (view.status !== "marker") continue;
      if (this.#viewLive.has(id) && !this.#lacksKey(view)) continue;
      const row = this.#rows.get(id);
      const e = row?.encrypted ?? null;
      if (!row || row.channelId !== rec.id || e === null) continue;
      if (!got.has(`${e.group_id}:${e.epoch}`)) continue;
      this.#views.delete(id);
      this.#viewLive.delete(id);
      this.#background(this.#decryptOne(row, false, false, batch));
    }
  }

  /**
   * Rows of `rec` shown as `unknown_key` ("Sent with a key this device
   * never had": native held no row for their group) whose group a Welcome
   * just brought: decrypt them again. A row from before the join then gets
   * the before-join line or opens through a walk, and a row sent after the
   * join opens. Its first decrypt stopped at the group lookup, before any
   * live-only check, so a live view is decrypted again as live.
   */
  #redecryptJoined(rec: ChannelRec, groupId: string): void {
    const batch = newWalkBatch();
    for (const [id, view] of [...this.#views]) {
      if (view.status !== "marker" || view.kind !== "unknown_key") continue;
      const row = this.#rows.get(id);
      if (!row || row.channelId !== rec.id) continue;
      if (row.encrypted?.group_id !== groupId) continue;
      this.#views.delete(id);
      const live = this.#viewLive.has(id);
      this.#background(this.#decryptOne(row, live, false, batch));
    }
  }

  /**
   * Rows of `rec` shown as `decrypt_failed` because their epoch was ahead and
   * the catch-up did not get there: a commit waits for the person's yes to
   * the owner's new device, or the server did not answer. Once native stands
   * at the epoch, by whatever way, they are decrypted again, once. Native
   * stopped at the missing key then, before any live-only check, so a live
   * row is decrypted again as live. `was`: native's state before this one.
   */
  #redecryptReached(rec: ChannelRec, was: TextChannelState | null): void {
    const top = (n: TextChannelState | null, groupId: string) =>
      n?.state === "active" && n.group_id === groupId ? (n.epoch ?? -1) : -1;
    const groupId = rec.native?.group_id ?? null;
    if (groupId === null) return;
    const from = top(was, groupId);
    const to = top(rec.native, groupId);
    if (to <= from) return;
    const batch = newWalkBatch();
    for (const [id, view] of [...this.#views]) {
      if (view.status !== "marker" || view.kind !== "decrypt_failed") continue;
      const row = this.#rows.get(id);
      const e = row?.encrypted ?? null;
      if (!row || row.channelId !== rec.id || e === null) continue;
      if (e.group_id !== groupId || e.epoch <= from || e.epoch > to) continue;
      this.#views.delete(id);
      const live = this.#viewLive.has(id);
      this.#background(this.#decryptOne(row, live, false, batch));
    }
  }

  /** Decrypt again the rows of `rec` a walk left pending. */
  #rerunPending(rec: ChannelRec): void {
    if (this.#disposed) return;
    const batch = newWalkBatch();
    for (const [id, entry] of [...this.#walkPending]) {
      if (entry.row.channelId !== rec.id) continue;
      this.#walkPending.delete(id);
      this.#background(this.#decryptOne(entry.row, entry.live, false, batch));
    }
  }

  // -------------------------------------------------------------------------
  // S4 history: the policy callback and the row views (design 9.5)
  // -------------------------------------------------------------------------

  /** The local pin's history record, as the bridge's dep answers it. */
  #pinHistory(channelId: string): { boundary: string; wiped: boolean } | null {
    const deps = this.#deps as Partial<ProtectedTextHistoryDeps>;
    if (typeof deps.pinHistory !== "function") return null;
    // Handed on unchecked: B4's `plainRowInput` refuses a malformed answer.
    return deps.pinHistory(channelId) ?? null;
  }

  /**
   * The SDK's conflict and wipe latches for the channel. Without the dep
   * they are unknown, which is answered as conflicted: every row without
   * `encrypted` then stays red (R-W4-26).
   */
  #preHistoryState(channelId: string): { conflicted: boolean; wiped: boolean } {
    const deps = this.#deps as Partial<ProtectedTextHistoryDeps>;
    if (typeof deps.preHistoryState !== "function") {
      if (!this.#preStateMissingLogged) {
        this.#preStateMissingLogged = true;
        this.#log("error", "pre-history state unavailable: rows stay red", {});
      }
      return { conflicted: true, wiped: false };
    }
    return deps.preHistoryState(channelId);
  }

  /**
   * The state native just answered is NOT verified, for a reason native
   * itself gave: its verdict is `owner_changed`, or the last list verify
   * was one of the loud refusals. Every other way to be "not verified" (no
   * list held yet or any more, as while joining or rejoining; a verify that
   * could not run; a list that is only behind; a verdict this build does
   * not know) is not known to be one.
   */
  #knownUnverified(rec: ChannelRec, n: TextChannelState): boolean {
    if (n.verdict === "owner_changed") return true;
    const error = rec.seatListError;
    return (
      error !== null &&
      (SHIELD_LOUD_SEAT_LIST_ERRORS as readonly string[]).includes(error)
    );
  }

  /**
   * After a native state read that succeeded (the only caller is
   * `#readStateDirect`'s success path): report the history policy when it
   * changed, then have the row views that rest on it decided again.
   *
   * The policy is `nativeHistoryInput` of exactly what the row policy
   * reads, so the two cannot disagree. `verified: false` goes out ONLY
   * when native is known not to be verified (`#knownUnverified`): after a
   * reveal the bridge answers it by stripping the channel for the session,
   * so a state that is merely not usable right now reports nothing and the
   * last report stands.
   *
   * R-W4-31: the server's history flag is NOT read here. It is server
   * controlled and reads off after a failed fetch; gating this on it would
   * keep a reveal and the cached plain views alive after native withdrew
   * what they rest on (owner changed, a loud verify failure, a wipe). The
   * flag also never reports by itself: only a state read gets here.
   */
  #syncHistory(rec: ChannelRec): void {
    const n = rec.native;
    const input = nativeHistoryInput(n, { seatListError: rec.seatListError });
    if (n === null || input === null) return;
    if (input.verified || this.#knownUnverified(rec, n)) {
      const policy = {
        verified: input.verified,
        boundary: input.boundary,
        preHistory: input.preHistory,
        timeLimit: input.timeLimit,
      };
      const sent = JSON.stringify(policy);
      if (sent !== rec.policySent) {
        rec.policySent = sent;
        try {
          this.#cb.onHistoryPolicy(rec.id, policy);
        } catch {
          this.#log("error", "onHistoryPolicy threw", { channelId: rec.id });
        }
      }
    }
    // After the callback: the bridge may just have moved the pin or the
    // SDK's latches, and the rows are decided on what holds now.
    let pin: unknown = null;
    let pre: unknown = null;
    try {
      pin = this.#pinHistory(rec.id);
      pre = this.#preHistoryState(rec.id);
    } catch {
      pin = "unread";
    }
    const inputs = JSON.stringify([input, pin, pre]);
    if (inputs === rec.rowInputs) return;
    rec.rowInputs = inputs;
    this.#redecideRows(rec);
  }

  #historyEpochKey(rec: ChannelRec): string {
    return this.#historyEpochKeyOf(rec.id);
  }

  #historyEpochKeyOf(channelId: string): string {
    return `${PROTECTED_HISTORY_EPOCH_KEY_PREFIX}${this.#port.selfUserId}:${channelId}`;
  }

  /** The stored line of `groupId` (B6), null when none or unreadable. */
  #storedHistoryLine(rec: ChannelRec, groupId: string): string | null {
    try {
      const v: unknown = JSON.parse(
        this.#port.store.get(this.#historyEpochKey(rec)) ?? "null",
      );
      if (!isRecord(v) || v.g !== groupId) return null;
      return v.s === "visible" || v.s === "hidden" ? v.s : null;
    } catch {
      return null;
    }
  }

  /**
   * B6 (design 6.3, 3.14.3), after a native state read that succeeded: the
   * held list's `history` line differs from the one the current epoch
   * began under, so this device commits ONE self-Update and the next epoch
   * starts under the new setting. It covers every way the list can change
   * under this device: `setHistoryVisible`, a flow that rejected after its
   * list landed, a stored publish another owner action finished, and (the
   * line is stored) a change that landed just before a restart.
   *
   * Only on a device of the owner user, only for a list THIS device
   * signed (one committer, not one per owner device), and only while the
   * history flag is on (an Update is a write, R-W4-31).
   *
   * R-W4-41. The line an epoch began under goes on record (in memory)
   * BEFORE those gates: a read while the flag reads off, or before the
   * owner pin is there, would otherwise leave the epoch to be first seen
   * under the new line, and the Update would be skipped. The stored copy
   * is a write and stays behind the flag and the owner gate; it is written
   * whenever the store does not hold this group and line (a new group
   * too). An Update that failed is started again on a later state read, at
   * most `HISTORY_UPDATE_TRIES` times per `group:epoch:setting` in a
   * session, and never while another Update of the channel is in flight
   * (that one would swallow it). Never a loop: an Update's own state reads
   * start none, the Update it commits moves the epoch, and the new epoch
   * is on record under the new line. Called inside the channel's lane, so
   * the Update runs in the background.
   */
  #historyUpdateOwed(rec: ChannelRec): void {
    const n = rec.native;
    if (n === null || n.group_id === null || !int(n.epoch)) return;
    const groupId = n.group_id;
    const setting =
      n.history_setting === "visible" || n.history_setting === "hidden"
        ? n.history_setting
        : null;
    let seen = rec.historyEpoch;
    if (seen === null || seen.groupId !== groupId || seen.epoch !== n.epoch) {
      // A new epoch began under the list held now. The first read of a
      // session cannot tell, so it takes the line an earlier one stored.
      const first = seen === null;
      const stored = first ? this.#storedHistoryLine(rec, groupId) : null;
      if (stored !== null) rec.historyLineKept = `${groupId}:${stored}`;
      seen = { groupId, epoch: n.epoch, setting: stored ?? setting };
      rec.historyEpoch = seen;
    } else if (seen.setting === null && setting !== null) {
      seen.setting = setting;
    }
    if (!this.#historyOn() || !this.#ownerDevice(rec)) return;
    const began = seen.setting;
    if (began !== null) this.#keepHistoryLine(rec, groupId, began);
    if (n.seat_list === null) return;
    if (setting === null || seen.setting === null) return;
    if (seen.setting === setting) return;
    const list = n.seat_list;
    if (
      list.signer_user_id !== this.#port.selfUserId ||
      list.signer_device_id !== this.#port.selfDeviceId
    ) {
      return;
    }
    if (!holdsCurrentGroup(n)) return;
    // Not counted and not started behind another Update or its own, nor
    // while a recovery holds every commit back.
    if (rec.historyUpdateBusy || rec.updating !== null) return;
    if (this.#recoveryGuarded(rec)) return;
    const key = `${groupId}:${n.epoch}:${setting}`;
    const tried = rec.historyUpdateTries.get(key) ?? 0;
    if (tried >= HISTORY_UPDATE_TRIES) return;
    rec.historyUpdateTries.delete(key);
    rec.historyUpdateTries.set(key, tried + 1);
    if (rec.historyUpdateTries.size > HISTORY_UPDATE_STATES_MAX) {
      const first = rec.historyUpdateTries.keys().next().value;
      if (first !== undefined) rec.historyUpdateTries.delete(first);
    }
    this.#log(
      tried + 1 < HISTORY_UPDATE_TRIES ? "info" : "warn",
      "history setting changed: own update",
      { channelId: rec.id, attempt: tried + 1 },
    );
    rec.historyUpdateBusy = true;
    this.#background(
      this.#commitUpdate(rec, true).finally(() => {
        rec.historyUpdateBusy = false;
      }),
    );
  }

  /** Store the line of `groupId` unless the store is known to hold it. */
  #keepHistoryLine(rec: ChannelRec, groupId: string, line: string): void {
    const kept = `${groupId}:${line}`;
    if (rec.historyLineKept === kept || this.#historyLinesOff) return;
    const ok = this.#port.store.set(
      this.#historyEpochKey(rec),
      JSON.stringify({ g: groupId, s: line }),
    );
    if (ok) {
      rec.historyLineKept = kept;
    } else {
      this.#log("warn", "history line not stored", { channelId: rec.id });
    }
  }

  /**
   * Remember a row (probes, pending re-runs, re-decided views, the floor
   * marker's place once native answered for it). S3: a row seen again
   * without its blob list keeps the one it had (no edit changes it); returns
   * the row as remembered.
   */
  #noteRow(seen: ProtectedMessageRow): ProtectedMessageRow {
    const held = this.#rows.get(seen.id)?.blobIds;
    const row =
      held?.length && !seen.blobIds?.length ? { ...seen, blobIds: held } : seen;
    this.#rows.delete(row.id);
    this.#rows.set(row.id, row);
    if (this.#rows.size > VIEW_CACHE_MAX) {
      const oldest = this.#rows.keys().next().value;
      if (oldest !== undefined) this.#rows.delete(oldest);
    }
    return row;
  }

  /**
   * The cached view of a row as it holds now (B4 `redecide` over
   * `plainRowInput` read now): the view itself, the `ok` view with the
   * below-boundary note added (that note is only ever added, so the row is
   * not decrypted again for it), or null when the row has to go through
   * `decryptRow` again.
   */
  #currentView(
    row: ProtectedMessageRow,
    view: ProtectedMessageView,
  ): ProtectedMessageView | null {
    const input = plainRowInput(this.#rowOps, row.channelId, row.id);
    if (!redecide(view, input)) return view;
    if (view.status !== "ok") {
      this.#views.delete(row.id);
      return null;
    }
    const noted: ProtectedMessageView = { ...view, belowBoundary: true };
    this.#views.set(row.id, noted);
    return noted;
  }

  /**
   * The native state, the pin or the SDK's latches of `rec` changed: every
   * cached view of its rows that no longer holds is decided again. A row
   * without `encrypted` costs no native call.
   */
  #redecideRows(rec: ChannelRec): void {
    for (const [id, view] of [...this.#views]) {
      const row = this.#rows.get(id);
      if (!row || row.channelId !== rec.id) continue;
      const next = this.#currentView(row, view);
      if (next === view) continue;
      if (next !== null) {
        this.#setMessageView(id, next);
        continue;
      }
      this.#background(this.#decryptOne(row, this.#viewLive.has(id)));
    }
  }

  #enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#lanes.get(key) ?? Promise.resolve();
    const run = prev.then(() => {
      this.#checkAlive();
      return fn();
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#lanes.set(key, tail);
    void tail.then(() => {
      if (this.#lanes.get(key) === tail) this.#lanes.delete(key);
    });
    return run;
  }

  #invoke<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    this.#checkAlive();
    return this.#gatedInvoke(cmd, args);
  }

  /**
   * S7 C9 (EL-F7 / AND-F13): one native text command through the protector
   * gate. While the gate is open this is `port.invoke`. After a `protector`
   * refusal nothing is issued until the back-off window ends; then ONE
   * waiting command probes and the others wait for its answer. A refused
   * command is never surfaced: native refuses at the store open, before the
   * command runs, so it waits and is re-issued (a decrypt stays pending,
   * an envelope stays queued unacked). Waits end on dispose.
   */
  #gatedInvoke<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    return this.#gated(cmd, () => this.#port.invoke(cmd, args));
  }

  /** `refuse` throws where the call must not be issued any more. */
  async #gated<T>(
    cmd: string,
    call: () => Promise<T>,
    refuse?: () => void,
  ): Promise<T> {
    for (;;) {
      const step = protectorGateStep(
        this.#protector,
        this.#port.now(),
        this.#protectorProbe !== null,
      );
      if (step.kind === "wait_probe") {
        await this.#protectorProbe;
        this.#checkAlive();
        continue;
      }
      if (step.kind === "wait") {
        await this.#sleep(step.waitMs);
        continue;
      }
      refuse?.();
      const issued = this.#protector.failures;
      const probe = step.probe ? deferred() : null;
      if (probe) this.#protectorProbe = probe.promise;
      try {
        const out = await call();
        this.#protectorAnswer("ok", issued, cmd);
        this.#noteServerChanged(out);
        return out;
      } catch (err) {
        if (!isProtectorError(err)) {
          this.#protectorAnswer("other", issued, cmd);
          throw err;
        }
        this.#protectorAnswer("protector", issued, cmd);
      } finally {
        if (probe) {
          this.#protectorProbe = null;
          probe.resolve();
        }
      }
    }
  }

  /** Apply one answer to the gate; logs only when the gate changes. */
  #protectorAnswer(
    answer: ProtectorAnswer,
    issued: number,
    cmd: string,
  ): void {
    const before = this.#protector.failures;
    const now = this.#port.now();
    this.#protector = protectorGateAfter(this.#protector, answer, issued, now);
    const after = this.#protector.failures;
    if (after > before) {
      this.#log("warn", "protector refused, text commands held", {
        command: cmd,
        failures: after,
        waitMs: this.#protector.untilMs - now,
      });
    } else if (before > 0 && after === 0) {
      this.#log("info", "protector back-off cleared", { command: cmd });
    }
  }

  /** The courier answer, or null on a transport failure (never thrown). */
  async #api(
    method: TextApiMethod,
    path: string,
    body?: unknown,
  ): Promise<TextApiResponse | null> {
    this.#checkAlive();
    let r: TextApiResponse;
    try {
      r =
        body === undefined
          ? await this.#port.api(method, path)
          : await this.#port.api(method, path, body);
    } catch {
      this.#checkAlive();
      return null;
    }
    this.#checkAlive();
    return r;
  }

  async #ack(ids: string[]): Promise<void> {
    const real = ids.filter((id) => !isSynthTextEnvelopeId(id));
    if (real.length === 0) return;
    try {
      await this.#port.ack(real);
    } catch {
      this.#log("warn", "ack failed", { count: real.length });
    }
  }

  #markSeen(id: string): void {
    this.#queued.delete(id);
    this.#holds.delete(id);
    if (isSynthTextEnvelopeId(id)) return;
    this.#seen.add(id);
    if (this.#seen.size > SEEN_MAX) {
      const oldest = this.#seen.values().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
  }

  async #sleep(ms: number): Promise<void> {
    this.#checkAlive();
    if (ms > 0) {
      try {
        await this.#port.sleep(ms, this.#abort.signal);
      } catch {
        // aborted: reported by the alive check below
      }
    }
    this.#checkAlive();
  }

  #checkAlive(): void {
    if (this.#disposed) throw DISPOSED;
  }

  #log(
    level: "debug" | "info" | "warn" | "error",
    msg: string,
    ids: TextLogIds,
  ): void {
    try {
      this.#port.log(level, `[protected] ${msg}`, ids);
    } catch {
      // logging must never break a flow
    }
  }

  /** Fire-and-forget with logged failures (disposal is silent). */
  #background(p: Promise<unknown>): void {
    p.catch((err: unknown) => {
      if (isDisposed(err)) return;
      this.#log("warn", "background task failed", { type: viewTagOf(err) });
    });
  }
}
