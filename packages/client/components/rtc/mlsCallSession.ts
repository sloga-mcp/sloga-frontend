/**
 * MlsCallSession — MLS call control plane (media E2EE, slice 6.4 steps 3-4).
 *
 * Drives the MLS Delivery Service control plane the 6.3 plumbing left inert:
 * one session per active call, owning create-or-join, the admit scheduler,
 * commit submit/arbitrate + rebase, and the per-group mailbox drain (step 3).
 *
 * Step 4 adds the ROTATION SEAM — the session's first contact with the media
 * plane, via an optional `bindMedia({installer, localIdentity, …})` binding (a
 * narrow `KeyInstaller` structural interface the `MlsKeyProvider` satisfies, so
 * the seam is auditable without a real Room). It becomes the SOLE `applyKeys`
 * driver (NEW-3): `state.tsx`'s keys-changed loop routes each local epoch
 * advance into `onLocalKeysChanged`, which classifies the epoch (own-won from
 * the staged-commit KIND, inbound from `MlsProcessOutcome.removed`, first-key,
 * fail-safe) and times the local-last send-key install — Remove-immediate vs a
 * ≤2 s epoch-fenced Add-grace (C1 + NEW-1). It also owns lag warn/desync and
 * the §4.4 loud-state debounce. The remaining Room-facing pieces stay out of
 * scope:
 *   - roster reconciliation + leave-grace — step 5;
 *   - `setE2EEEnabled(true)` + the plaintext-until-first-key guard + heartbeat
 *     + re-upgrade hysteresis + caps, and the actual `state.tsx` construction +
 *     wiring of this session (incl. replacing the 6.3 auto-loop with
 *     `onLocalKeysChanged`) — step 6.
 * Until step 6 constructs + binds it, this module is consumed only by its own
 * exported helpers (auditable in isolation, the house no-vitest split).
 *
 * Security-critical invariants folded from the media-e2ee-reviewer plan audit
 * (see `stoatchat/docs/e2ee-media-slice-6.4-breakdown.md`):
 *   - **H1 / NEW-2:** outbound submit and inbound drain share ONE per-group
 *     mutex spanning the submit round-trip; an inbound commit at the epoch our
 *     own commit is staged for clears the pending commit BEFORE processing (so
 *     native never poisons the group on a benign lost race); rebase +
 *     gap-refetch run INLINE within the current lock hold (a direct
 *     `processEnvelope` loop), never re-dispatched through the mutex-guarded
 *     queue (that would self-deadlock).
 *   - **M4 / carried item 4:** park/gap-refetch is bounded (→ rejoin-fresh),
 *     per-envelope error retry is bounded (→ ack+drop-as-poison), submit has a
 *     bounded timeout, and re-establish is bounded — nothing spins forever.
 *   - **L1:** a create-race loser leave-cleans its orphan epoch-0 group first.
 *   - **L2:** a 409-Lost / gap-refetch `MlsCommitInfo` is fed through the drain
 *     as a synthesized envelope (native dedups by epoch, not id).
 *   - **L4:** `feature_disabled` is "not an E2EE call" (quiet plaintext), never
 *     a loud failure.
 *   - **L5:** an inbound commit that removed US tears down + suppresses the
 *     keys-changed handling for the group.
 *   - **C1 (recorded here, consumed in step 4):** the staged-commit KIND of an
 *     own-won epoch is remembered so step 4 can classify Add-grace vs
 *     Remove-immediate — `commit_won` returns `removed: []` unconditionally, so
 *     the outcome alone would mis-classify an own-won Remove as Add-driven.
 *   - **NEW-6 (superseded):** teardown never blocks on the per-group mutex.
 *     The original best-effort self-`callRemove` was REMOVED — OpenMLS
 *     forbids self-removal (CannotRemoveSelf), so it could never execute;
 *     roster cleanup is peers' leave-grace removal / the DS rejoin
 *     affordance (see #teardownGroup).
 *   - **C1 / NEW-1 (step 4):** own-won epochs classify from the staged-commit
 *     KIND (`commit_won` returns `removed: []` unconditionally, so the outcome
 *     alone mis-reads an own-won Remove as Add-driven); unknown ⇒ fail-safe
 *     Remove-immediate; the deferred Add-grace local install is epoch-fenced
 *     and cancelled by any newer epoch / Remove-immediate, so a stale timer can
 *     never regress the send index back onto a removed-member-readable epoch.
 */
import type {
  E2EEBridge,
  MlsClaimResult,
  MlsClaimedKeyPackage,
  MlsCommitInfo,
  MlsEnvelope,
  MlsFrameKey,
  MlsFrameKeys,
  MlsHttpResult,
  MlsJoinRequest,
  MlsProcessOutcome,
  MlsSinkEvent,
  MlsSubmitCommit,
  ResponseCreateMlsGroup,
  ResponseSubmitMlsCommit,
} from "@revolt/client";

import { isRateLimited } from "../client/e2eeRatelimitPolicy";
import {
  isScreenLeg,
  stripLeg,
} from "../ui/components/features/voice/participantIdentity";
import {
  type LocalPublicationEncryption,
  unencryptedLocalPublications,
} from "./localPublicationEncryption";
import {
  admitGraceLedgerResets,
  admitGraceWindow,
  billAdmitGrace,
  legOwnerPresent,
  rearmAdmitGraceExpiry,
  settleAdmitGrace,
  shouldRearmAdmitGrace,
} from "./mlsAdmitGracePolicy";
import {
  type AdmitAbort,
  admitAbortIsBenign,
  admitAbortIsRetryable,
  enrolmentVerdict,
  isAdmitTargetRefusal,
} from "./mlsAdmitPolicy";
import { LocalKeyAckError, MissingLocalFrameKeyError } from "./mlsCallKeys";
import {
  type CallMode,
  type CallModeEvent,
  type LoudLatchMeta,
  type LoudLatchOrigin,
  type ResecureReason,
  type RotationWindowOpener,
  MediaErrorLedger,
  callModeTransition,
  classifyEncryptionError,
  classifyMediaError,
  interludeStickyAcrossResecure,
  joinWindowMissPredatesEpoch,
  latestPresentAddedAt,
  loudHealVerdict,
  loudModeFallback,
  mixDetectedAction,
  modeSendsUnencrypted,
  modeUnderLoudLatch,
  parseCtlPayload,
  rotationWindowMs,
} from "./mlsCallModePolicy";
import {
  type DrainAction,
  drainAction,
  shouldParkForPendingFetch,
  spliceParkedAfterWelcome,
} from "./mlsDrainPolicy";
import { joinRequestAction } from "./mlsJoinRequestPolicy";
import { type JoinTimelineSummary, JoinTimeline } from "./mlsJoinTimeline";
import { classifyLeafRejection } from "./mlsLeafRejectionPolicy";
import {
  type NegotiatingFailsafeInput,
  negotiatingFailsafeAction,
  negotiatingFailsafeReason,
} from "./mlsNegotiatingFailsafe";
import {
  WELCOME_CURRENCY_BACKOFF_MS,
  classifyRefetchFailure,
  welcomeCurrencyVerdict,
} from "./mlsRefetchPolicy";
import {
  type ResumeCommitRef,
  type ResumePrefetch,
  LOCAL_GROUP_KEEP_MS,
  RESUME_MAX_LAG,
  admitInProgressVerdict,
  rejoinReintentWindowMs,
  rejoinServeAction,
  resumeDecision,
  serveTargetStillStale,
  startupWipeTargets,
  welcomeVerdict,
} from "./mlsRejoinPolicy";
import {
  type RosterLegInputs,
  type RosterReconcileResult,
  isDeviceQualified,
  reconcileRoster,
} from "./mlsRosterPolicy";

// ---- Timings + bounds (plan §1.4 / §3.3; all bounded — nothing spins) -------

/** Admit stagger per leaf index (plan §1.4 step 2): `leafIndex · 2 s`. */
const ADMIT_STAGGER_MS = 2_000;
/** Joiner re-broadcast interval waiting for a Welcome (plan §1.4). */
const JOINER_RETRY_MS = 10_000;
/** Joiner re-broadcasts before giving up loudly (never plaintext). */
const MAX_JOINER_RETRIES = 3;
/** Bound on the whole locked submit critical section (H1) — no hung wedge. */
const SUBMIT_TIMEOUT_MS = 10_000;
/**
 * Bound on the whole Welcome currency check (LDP-M3): the fetch, every
 * `WELCOME_CURRENCY_BACKOFF_MS` retry and the catch-up. Keeping
 * `#joinedGeneration` at the adopt disarms the enrolment backstop for the
 * join, so this deadline is what bounds a check the DS never answers.
 */
const WELCOME_CURRENCY_DEADLINE_MS = SUBMIT_TIMEOUT_MS;
/**
 * The curated error every late-drain latch carries (LDP-n2). Never the raw
 * transport error: its message names the group id.
 */
const ENCRYPTION_UNCONFIRMED = "This call's encryption could not be confirmed";
/**
 * The server answered that this call is not encrypted, in a voice channel
 * that only allows encrypted calls. Shown to the user as the call's error.
 */
export const ENCRYPTED_ONLY_NOT_ENCRYPTED =
  "This channel only allows encrypted calls, and this call could not be encrypted";
/** Park/gap-refetch attempts before escalating to desync → rejoin (M4). */
const MAX_PARK_ATTEMPTS = 8;
/** Per-envelope transient-error retries before ack+drop-as-poison (item 4). */
const MAX_ENVELOPE_RETRIES = 5;
/** Backoff before re-draining a transiently-failed envelope. */
const RETRY_DELAY_MS = 500;
/**
 * D10: the cap on the re-feed delay of an envelope held on a locked store.
 * The delay starts at `RETRY_DELAY_MS` and doubles per hold, so a phone that
 * stays locked is asked at most every 5 s; any processed envelope resets it.
 */
const LOCKED_RETRY_MAX_MS = 5_000;
/** Bound on successive rejoin/successor re-establishes before failing loud. */
const MAX_REESTABLISH = 3;
/**
 * Fail-safe (T0d): if the session has NO Delivery-Service verdict within this
 * window (no create/join response yet — slow, rate limited, or unreachable),
 * hold the `negotiating` publish gate and go amber RE-SECURING so the delayed
 * start is visible. The gate is NEVER released without a DS verdict: the R2-6
 * availability escape that released it to plaintext when the channel had no
 * known open group was withdrawn 2026-09-06 (user decision — its premise was
 * not provable from the client, and the chip was wrong for as long as the DS
 * took to answer). The hold is bounded by the transport's per-request
 * deadline (`MLS_REQUEST_DEADLINE_MS`, 45 s, 429 waits included — a create
 * the DS never answers throws into the group-action catch → `#onLoud`) plus
 * the existing loud ladder (the join loop's bounded broadcasts and Welcome
 * waits, `MAX_REESTABLISH`), after which the session goes LOUD; the 240 s
 * `SELF_ENROLMENT_DEADLINE_MS` is only the backstop for a path that reaches
 * neither. The rule itself lives in `mlsNegotiatingFailsafe.ts` so it can be
 * tested.
 */
const NEGOTIATING_FAILSAFE_MS = 5_000;
/**
 * Backoff before an admitter re-drives a join request whose attempt aborted
 * transiently. The joiner re-broadcasts only `MAX_JOINER_RETRIES` times over
 * ~40 s and then stops, so past that window the admitter is the ONLY side that
 * can still close the gap — see `admitAbortIsRetryable`.
 */
const ADMIT_RETRY_MS = 5_000;
/** Bounded re-drives of one join request before the admitter gives up (loud
 *  via the roster reconcile, which keeps reporting the non-enrolled peer). */
const MAX_ADMIT_RETRIES = 6;
/**
 * Backstop deadline for the joiner's "am I actually in the group?" assertion
 * (`#assertSelfEnrolled`). Generous on purpose: it must PROVABLY outlast the
 * whole bounded ladder (rejoin plan F3) — up to `1 + MAX_REESTABLISH` = 4
 * establishes, each waiting `(MAX_JOINER_RETRIES + 1) × JOINER_RETRY_MS` =
 * 40 s for a Welcome, plus stale-leaf-remove staggers and retry backoffs:
 * ~160 s of honest work before real exhaustion. 240 s bounds that with slack;
 * the precise give-up points latch sooner, this only catches a path that
 * reaches neither — and it is additionally suppressed while an establish is
 * actually in flight (`enrolmentVerdict`'s `establishInFlight`), so a slow
 * but live ladder can never false-alarm.
 *
 * That suppression is safe because an in-flight establish is itself bounded,
 * request by request: every delivery-service wait (and the join path's
 * roster listing) rides the transport's per-request deadline
 * (`MLS_REQUEST_DEADLINE_MS`, 45 s, 429 waits included), every Welcome wait
 * is a timer, and every loop has a cap. So the real bound on a hung start
 * is the deadline plus the ladder — a create the DS never answers throws at
 * 45 s into the group-action catch → `#onLoud`; a joiner whose intents are
 * never answered spends `(MAX_JOINER_RETRIES + 1) × (45 s + JOINER_RETRY_MS)`
 * ≈ 220 s per establish (+ 45 s for the listing pin), up to `1 +
 * MAX_REESTABLISH` establishes, then asserts exhaustion loud — and this
 * deadline never has to fire for any of that. It is NOT what bounds the T0d
 * hold; the request deadline is.
 */
const SELF_ENROLMENT_DEADLINE_MS = 240_000;
/** Re-check interval for the self-enrolment assertion while still pending. */
const SELF_ENROLMENT_RECHECK_MS = 10_000;

// ---- Rotation seam (step 4; plan §1.5 / §4.4) ------------------------------

/**
 * Add-grace: on an Add-driven epoch the sender keeps publishing on the OLD
 * local key for up to this long (plan §1.5, v1: 2 s) so lagging receivers
 * advance to the new epoch before the send-key switch. Remove-driven epochs
 * switch IMMEDIATELY (epoch hygiene beats continuity).
 */
const ADD_GRACE_MS = 2_000;
/**
 * How long a rotation window stays "known" for the §4.4 loud-state debounce,
 * beyond the Add-grace: covers commit propagation (R-1 p95 < 2 s) so a receiver
 * that eats one missing-key frame mid-rotation reads as RE-SECURING, not loud.
 */
const ROTATION_SETTLE_MS = 2_000;
/**
 * A RE-SECURING (missing key inside a known rotation window) escalates to a
 * loud NOT-ENCRYPTED state if it does not resolve within this bound (plan
 * §4.4, v1: 10 s).
 */
const RESECURE_ESCALATE_MS = 10_000;
/** Receiver-lag warn threshold (plan §1.5; pinned to native keys.rs:42). */
const LAG_WARN_THRESHOLD = 8;
/**
 * Receiver-lag desync threshold (plan §1.5; pinned to native keys.rs:44 —
 * strictly < the 16-slot keyring wrap). At/above this the local group state is
 * discarded and we rejoin fresh, never plaintext. One source with the resume
 * policy's lag bound: a lag the live session calls desync is never one a
 * resume may catch up (R-W2-5).
 */
const LAG_DESYNC_THRESHOLD = RESUME_MAX_LAG;

// ---- Roster reconciliation (step 5; plan §1.4 / §3.4) ----------------------

/**
 * Leave-grace (plan §1.4): a participant that disconnects is not removed from
 * the MLS group for this long, so a transient reconnect does not churn a
 * remove+rejoin. Must be < `GHOST_DIVERGENCE_MS` (the fast path for a clean
 * disconnect vs the slow backstop for an unexplained ghost leaf). One source
 * with how long a hung-up call's local group is kept (resume plan D1): for
 * that long the peers keep this device's leaf anyway (R-W2-5).
 */
const LEAVE_GRACE_MS = LOCAL_GROUP_KEEP_MS;
/**
 * How long a call-membership change this device OBSERVED counts as possibly
 * still landing (`#membershipChangeObserved`): the leave-grace every member
 * waits out before staging a Remove, plus one submit round trip — the longest
 * a departure this device watched can legitimately take to reach it as a
 * commit it applies.
 *
 * The window only decides whether a decode missing key gets a DEFERRED
 * verdict or an immediate loud one; it suppresses nothing by itself, because
 * the hold it gates carries its own deadline and ends loud. Breadth is
 * therefore the safe direction: an over-open window costs at most one
 * `JOIN_RACE_DEFER_MS` of amber before an honest red, while one that closes
 * too early costs a permanently red chip on a call that is fine (leg 3a).
 */
const MEMBERSHIP_OBSERVED_MS = LEAVE_GRACE_MS + SUBMIT_TIMEOUT_MS;
/**
 * The bound on a join-race hold: how long a decode missing key raised during
 * an observed membership change may wait for the install that answers it
 * before it latches loud after all.
 *
 * Same length as the rotation-window escalation — both bound "a re-securing
 * that must resolve or go loud" — but a SEPARATE, dedicated timer per pair,
 * because `#resecureTimer` is not a bound at all: `noteEncryptionRecovered()`
 * (wired to ANY participant's `participantEncryptionStatusChanged`, an
 * SFU-declared echo, which fired 97 ms after the error in the leg-3a trace)
 * and `#onLocalKeyInstalled()` both cancel it unconditionally. A hold is
 * answered ONLY by local evidence — see `#resolveJoinRaceHolds`.
 *
 * Sized to the observation window, not to the escalation: the window's own
 * argument is that a departure this device watched can take a leave-grace
 * plus a submit round trip to reach it as a commit, and a hold that expired
 * sooner would latch loud on a slow-but-legitimate Remove chain — a red whose
 * only witness is the bystander that raised the error, which never churns
 * (media-E2EE review, 2026-09-08).
 */
const JOIN_RACE_DEFER_MS = MEMBERSHIP_OBSERVED_MS;
/**
 * Admit-grace — the JOIN-direction mirror of the leave-grace. A participant we
 * watched join the SFU counts as `pending` (not non-enrolled) for its grace
 * window, so a mid-call join does not instantly flip the call to `mixed` —
 * which pauses the mic and one-way STOPS an Android screen leg (§0.4) while
 * the admit is still in flight. The window is `base + primaries · stagger`,
 * bounded by the ceiling: the Add is issued by an existing member at
 * `leafIndex · ADMIT_STAGGER_MS`, and the EFFECTIVE admitter can be a high
 * leaf when lower ones are wedged, so a window sized only to the best-case
 * (low-leaf, sub-second) admit would expire mid-admit in larger or laggier
 * calls and reproduce the very leg-stop it exists to prevent. The primary
 * count approximates the highest live leaf index (churn can push indices
 * higher — the ceiling bounds that error). Fail-closed on expiry: a joiner
 * still absent from the MLS roster when the window closes becomes
 * non-enrolled and the loud path fires as before — delayed, never hidden.
 * Pending is NOT consistent — enable/resume keep waiting for it to drain
 * (`rosterConsistent`, `#evaluateEnable`) — and the grace is armed only by a
 * live `participantConnected`, never for the initial SFU set, so the
 * enable-time T-15 backstop is unchanged.
 */
const ADMIT_GRACE_BASE_MS = 10_000;
/**
 * Absolute ceiling on ONE joiner's total pending time, measured from the
 * first arm. The window REFRESHES while the joiner is observably still
 * enrolling (each seen join request / own admit attempt re-arms up to
 * `ADMIT_GRACE_BASE_MS`, never past this deadline) — admits can legitimately
 * take tens of seconds on slow devices once the stagger, the joiner's 10 s
 * re-broadcast cadence, and the admitter re-drives stack up. The ceiling is
 * what keeps the suppression bounded: a joiner that spams join requests
 * forever (or never enrolls at all) still goes loud, at the latest here.
 */
const ADMIT_GRACE_MAX_MS = 60_000;
/**
 * Ghost-leaf divergence timeout (plan §1.4): an MLS leaf with NO SFU
 * participant that we did not see leave is removed after this long by any
 * member (arbitration dedups the herd).
 */
const GHOST_DIVERGENCE_MS = 30_000;
/** Periodic reconciliation tick — a safety net over the event-driven path. */
const RECONCILE_INTERVAL_MS = 5_000;
/**
 * Removes of one leaf this device's pins reject (`#onRemovableLeaf`) that may
 * leave it in the group before the group is replaced instead.
 */
const MAX_LEAF_REMOVE_FAILURES = 2;
/**
 * Periodic reconcile ticks (`#startReconcile`) an unpinned leaf may stay
 * unpinned after a listing reconcile for it first succeeded before the group
 * is replaced instead (`#onRepinLeaf`).
 */
const REPIN_PERSIST_TICKS = 2;

/**
 * An unpinned leaf's repair (`#onRepinLeaf`): whether a listing reconcile for
 * it is in flight, the `#reconcileTicks` value at which one first SUCCEEDED
 * (null until one has; the persistence clock starts there), and the value at
 * which the last one started (at most one per tick).
 */
interface LeafRepin {
  inFlight: boolean;
  reconciledAtTick: number | null;
  startedAtTick: number | null;
}
/** Why the call ends when this device itself is removed from encryption. */
const OWN_DEVICE_REVOKED_REASON =
  "This device was removed from encryption, so it left the call.";

// ---- Resume (join-latency phase 2; resume plan "The resume path") ---------

/**
 * How long the startup establish waits for the host's resume prefetch before
 * it stops waiting and joins (W2-n3, W2R-M1). Tied to the join budget, not to
 * the transport's 45 s request deadline: a hung DS read must never make a
 * rejoin slower than the join it replaces by more than this.
 *
 * Must stay below `NEGOTIATING_FAILSAFE_MS`. The fail-safe reads only
 * `#dsVerdictSeen`, which a resume sets on its decision, and the wait is the
 * first thing the startup establish does (it no longer waits for KeyPackage
 * enrolment first), so the wait always ends — in a decision or in the join
 * path — before the fail-safe can read a healthy resume as a silent DS.
 *
 * That guarantee covers the RESUME path only. A startup that joins without a
 * "resume" decision has no DS verdict until its create answers (step 6 has
 * one: the decision set it), and after a full 3 s wait the kept-group
 * discard (up to `KEPT_DISCARD_WAIT_MS`), the KeyPackage enrolment and the
 * create share the ~2 s left before the fail-safe fires. Missing that shows
 * amber at 5 s and fails closed: the fail-safe only holds the gate, and the
 * establish still in flight is an owner (`#resecuringHasOwner`), so the
 * re-securing backstop does not go loud while the join finishes.
 */
const RESUME_PREFETCH_WAIT_MS = 3_000;
/**
 * Bound on each delete the join path awaits before its first request: the
 * failed candidate's cleanup and the channel's kept-group discard (Wave-3
 * folds (b)). A native delete can hang, and the discard waits on every delete
 * pending anywhere (W2R-m1). Past the bound the establish fails LOUD and never
 * falls through into the ladder: the ladder may re-enter the very group id
 * whose delete is still running, and lose the group it joins.
 */
const KEPT_DISCARD_WAIT_MS = 5_000;

// ---- Enable + lifecycle (step 6; plan §1.4 / §3.4) -------------------------

/**
 * Re-upgrade hysteresis (plan §3.4): after the last non-enrolled participant
 * leaves, wait this long before resuming encrypted publishing, so a bouncing
 * non-enrolled participant cannot alternate pause/resume storms.
 */
const REUPGRADE_HYSTERESIS_MS = 15_000;
/** Heartbeat interval (plan §1.4): the lowest online leaf self-updates the
 *  group on a stable roster to bound stable-roster exposure. */
const HEARTBEAT_MS = 10 * 60 * 1_000;
/** Product cap (plan A3): the call stays E2EE and the 101st joiner is refused
 *  media-key admission (the "call full for E2EE" refusal; UX polish is 6.5). */
const MAX_E2EE_CALL_MEMBERS = 100;

// ---- Metrics R-1/R-2 (step 8; plan §7.3) — acceptance thresholds -----------

/** R-1 Add-driven receive-gap p95 bound (remotes install before the sender
 *  switches, so this should be small). */
const ADD_RECEIVE_GAP_P95_MS = 250;
/** R-1 Remove-driven receive-gap p95 bound (accepted + documented dropout). */
const REMOVE_RECEIVE_GAP_P95_MS = 1_000;
/** R-1 commit-propagation p95 bound: if a commit routinely takes longer than
 *  the Add-grace, the grace can't hide the gap (§7.3). */
const COMMIT_PROPAGATION_P95_MS = 2_000;
/** R-2 server per-recipient queue budgets (commits_submit.rs) — the server
 *  silently skips over these; we measure our own pressure against them. */
const MAX_QUEUE_DEPTH = 512;
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;

// ============================================================================
// Pure decision helpers — session-independent, exported for audit (the house
// no-vitest split: unit-tested in isolation, no session/Room needed).
// ============================================================================

/** Admit-schedule delay for a member at `leafIndex` (0-based roster order). */
export function leafStaggerDelayMs(leafIndex: number): number {
  return Math.max(0, leafIndex) * ADMIT_STAGGER_MS;
}

/**
 * How long after a CONNECTED device lost its MLS leaf (a served rejoin) its
 * re-Add is still expected, so its admit-grace re-arms instead of lapsing
 * into non-enrolled: the rejoiner's next broadcast + one submit + the settle
 * (`rejoinReintentWindowMs`). Liveness bound only — the window's budget
 * deadline still caps it.
 */
const REJOIN_REINTENT_WINDOW_MS = rejoinReintentWindowMs({
  joinerRetryMs: JOINER_RETRY_MS,
  submitTimeoutMs: SUBMIT_TIMEOUT_MS,
  settleMs: ROTATION_SETTLE_MS,
});

/**
 * How long after a new local key install under a MEDIA loud latch the heal
 * probe waits before judging (`loudHealVerdict`) — the same bound the design
 * gives a re-securing to resolve before it goes loud. The worker re-emits a
 * persisting failure once per freshly installed key index, so a failure that
 * survives the re-key surfaces inside this window and holds the latch.
 */
const LOUD_HEAL_SETTLE_MS = RESECURE_ESCALATE_MS;

/**
 * The participant a LiveKit encryption error names, if any. The worker
 * re-wraps its `CryptorError` into a plain `Error` before posting it
 * (`setupCryptorErrorEvents`: `${reason}: ${message}`), so the class's
 * `participantIdentity` never reaches the main thread; only the MissingKey
 * messages embed it (`… missing key at index N for participant <id>`, `key set
 * not found for <id> at index N`, `valid key missing for participant <id>`),
 * while a decoy/withheld key fails as `InvalidKey: Decryption failed: …` with
 * no identity. A property is honored too, should a later worker forward it.
 */
/**
 * The entries an install pushes to the worker, mirroring the installer
 * (`remoteInstallEntries` + `localInstallEntries` in mlsCallKeys.ts): every
 * remote's previous + current entry, plus this device's CURRENT entry on the
 * immediate path only (the Add-grace path defers the local send key; the
 * local previous entry is never re-installed). The heal ledger supersedes
 * missing-key errors for exactly these senders.
 */
function installEntries(
  frameKeys: MlsFrameKeys,
  localIdentity: string,
  includeLocal: boolean,
): MlsFrameKey[] {
  const remotes = [...(frameKeys.previous ?? []), ...frameKeys.keys].filter(
    (k) => k.livekit_identity !== localIdentity,
  );
  return includeLocal
    ? [
        ...remotes,
        ...frameKeys.keys.filter((k) => k.livekit_identity === localIdentity),
      ]
    : remotes;
}

/**
 * The key index half of a `keyPairId` (`<identity>@<index>`); NaN when the
 * pair has no index, which `joinWindowMissPredatesEpoch` counts (fails
 * closed).
 */
function pairKeyIndex(pair: string): number {
  const index = /@(\d+)$/.exec(pair);
  return index ? Number(index[1]) : Number.NaN;
}

function cryptorErrorParticipant(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const identity = (error as { participantIdentity?: unknown })
    .participantIdentity;
  if (typeof identity === "string" && identity !== "") return identity;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") return undefined;
  const named =
    /for participant (\S+)/.exec(message) ??
    /key set not found for (\S+) at index/.exec(message);
  return named?.[1];
}

/** Where a `POST /mls/groups` response routes the caller. */
export type CreateOrJoinDecision =
  | { action: "created" }
  | { action: "join"; openGroupId: string; dsChannelId: string }
  | { action: "plaintext" }
  | { action: "failed"; reason: string };

/**
 * Route a create response to create-vs-join (§1.2). `ok` + `Created` ⇒ we own
 * epoch 0; `conflict` (409) ⇒ another open group exists — take the join path
 * with the DS-asserted `channel_id` (the honest-DS T-15 leg). `feature_disabled`
 * ⇒ not an E2EE call (quiet plaintext, L4).
 */
export function routeCreateOrJoin(
  res: MlsHttpResult<ResponseCreateMlsGroup>,
): CreateOrJoinDecision {
  if (res.kind === "feature_disabled") return { action: "plaintext" };
  // `mfa_required` (publish route) and `not_found` (join-intent route) can
  // never come from a create (contract guards — keep the union exhaustive).
  if (res.kind === "mfa_required")
    return { action: "failed", reason: "unexpected mfa_required on create" };
  if (res.kind === "not_found")
    return { action: "failed", reason: "unexpected not_found on create" };
  if (res.kind === "call_full")
    return { action: "failed", reason: "unexpected call_full on create" };
  // A conflict body (from either a 409 OR a defensive 200-Conflict) means join.
  if (res.body.result === "Conflict") {
    return {
      action: "join",
      openGroupId: res.body.open_group_id,
      dsChannelId: res.body.channel_id,
    };
  }
  if (res.kind === "conflict") {
    // 409 without a Conflict body is a server-contract violation.
    return { action: "failed", reason: "409 create without an open group" };
  }
  return { action: "created" };
}

/** Outcome of a `POST /mls/groups/<id>/commits` arbitration. */
export type ArbitrationOutcome =
  | { outcome: "won" }
  | { outcome: "lost"; winning: MlsCommitInfo }
  | { outcome: "plaintext" }
  | { outcome: "failed"; reason: string };

/**
 * Classify a commit submission (§2.2.3). `ok` + `Won` ⇒ merge our staged
 * commit; `conflict` (409) + `Lost` ⇒ discard + rebase onto `winning`;
 * `feature_disabled` ⇒ quiet plaintext (L4).
 */
export function classifyArbitration(
  res: MlsHttpResult<ResponseSubmitMlsCommit>,
): ArbitrationOutcome {
  if (res.kind === "feature_disabled") return { outcome: "plaintext" };
  // `mfa_required` (publish route) and `not_found` (join-intent route) can
  // never come from a commit submit (contract guards — keep the union
  // exhaustive).
  if (res.kind === "mfa_required")
    return { outcome: "failed", reason: "unexpected mfa_required on commit" };
  if (res.kind === "not_found")
    return { outcome: "failed", reason: "unexpected not_found on commit" };
  if (res.kind === "call_full")
    return { outcome: "failed", reason: "unexpected call_full on commit" };
  if (res.body.result === "Lost")
    return { outcome: "lost", winning: res.body.winning };
  if (res.kind === "conflict") {
    return { outcome: "failed", reason: "409 commit without a winner" };
  }
  return { outcome: "won" };
}

/**
 * Flatten a `Claimed` KeyPackage-claim result into the `callAdmit` input, or
 * null on `Exhausted` / `NotFound` (admission then fails loudly — the joiner
 * republishes and retries, never a weak admit).
 */
export function claimedFromResult(
  result: MlsClaimResult | undefined,
): MlsClaimedKeyPackage | null {
  if (!result || result.status !== "Claimed") return null;
  return {
    user_id: result.user_id,
    device_id: result.device_id,
    key_package_ref: result.key_package_ref,
    key_package: result.key_package,
    mls_signature_key: result.mls_signature_key,
    binding_signature: result.binding_signature,
    reused: result.reused,
  };
}

// ---- Rotation-seam decision helpers (step 4) --------------------------------

/** The kind of a staged own commit — drives own-won rotation classification. */
export type StagedCommitKind = "admit" | "heartbeat" | "remove";

/**
 * Memory of the most recent OWN-WON epoch (C1). `mls_call_commit_won` returns
 * `removed: []` unconditionally, so an own-won epoch's Remove-vs-Add nature is
 * NOT in the outcome — it is only in what we staged. Recorded on win, read by
 * the rotation classifier.
 */
export interface OwnWonMemo {
  epoch: number;
  kind: StagedCommitKind;
}

/**
 * Memory of the most recent INBOUND epoch advance. `MlsProcessOutcome.removed`
 * IS trustworthy on the inbound path (it is read from the StagedCommit), so a
 * non-empty `removed` marks the epoch Remove-driven.
 */
export interface InboundMemo {
  epoch: number;
  removed: boolean;
}

/**
 * When to install the LOCAL send key for an epoch (§1.5 rotation seam):
 *  - `immediate` — install the local key at once (Remove-driven: lock the
 *    removed member out now; first key of a group; the fail-safe on an
 *    unclassifiable epoch — a spurious immediate switch costs at most one
 *    receiver gap, a wrong grace breaks invariant 7);
 *  - `grace` — install remotes now, defer the local send-key switch behind the
 *    ≤2 s Add-grace so lagging receivers catch up first (Add-driven only).
 */
export type LocalKeyInstall = "immediate" | "grace";

/**
 * Classify how to time an epoch's local send-key install (C1). Own-won epochs
 * classify from the staged-commit KIND memory (NOT the empty `commit_won`
 * outcome); inbound epochs from the recorded `removed` flag; the very first key
 * of a group installs immediately (nothing to keep decrypting, and we must be
 * able to send); anything unclassifiable is the **fail-safe: Remove-immediate**.
 */
export function classifyLocalKeyInstall(
  epoch: number,
  ownWon: OwnWonMemo | null,
  inbound: InboundMemo | null,
  hasInstalledLocal: boolean,
): LocalKeyInstall {
  if (!hasInstalledLocal) return "immediate"; // first key for the group
  if (ownWon && ownWon.epoch === epoch)
    return ownWon.kind === "remove" ? "immediate" : "grace";
  if (inbound && inbound.epoch === epoch)
    return inbound.removed ? "immediate" : "grace";
  return "immediate"; // fail-safe (C1): unknown ⇒ never delay the send-key
}

// `joinWindowMissPredatesEpoch` (the Welcome-window false-red guard) lives in
// `mlsCallModePolicy.ts`, its one source of truth: `MediaErrorLedger` applies
// the same rule to the heal's `unfilledPairs`, and that module cannot import
// this one back.

/** What a receiver-lag reading calls for (plan §1.5 wraparound). */
export type LagAction =
  | { do: "ok" }
  | { do: "warn"; lag: number }
  | { do: "desync"; lag: number };

/**
 * Map the gap between the group's current epoch and ours to a lag action
 * (§1.5): warn at 8, desync at 12 (both pinned to the native keyring bound), so
 * a member never lags 16 epochs and the key-index wrap stays safe. Desync ⇒
 * discard local state + rejoin fresh (never plaintext).
 */
export function lagAction(currentEpoch: number, ourEpoch: number): LagAction {
  const lag = currentEpoch - ourEpoch;
  if (lag >= LAG_DESYNC_THRESHOLD) return { do: "desync", lag };
  if (lag >= LAG_WARN_THRESHOLD) return { do: "warn", lag };
  return { do: "ok" };
}

// `classifyEncryptionError` (the §4.4 loud-state debounce classifier) lives in
// `mlsCallModePolicy.ts` with the other pure, unit-tested call policies.

// ---- Roster reconciliation (step 5; plan §1.4 / §3.4, carried item 5) --------

// The roster diff itself is a pure policy and lives in `mlsRosterPolicy.ts`
// with the other unit-tested call policies — the screen-leg rules there are
// asymmetric and fail in opposite directions, so they carry their own spec
// (`rosterReconcile.test.ts`). Re-exported here because this module is where
// every existing consumer imports it from.
export { reconcileRoster };
export type { RosterLegInputs, RosterReconcileResult };

// ---- Metrics decision helpers (step 8) --------------------------------------

/** Summary of one metric distribution. */
export interface Percentiles {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

/** Nearest-rank percentile of a sample set (`p` in 0..100). NaN when empty. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}

/** Reduce a sample set to `{count, p50, p95, max}` (0s when empty). */
export function summarize(samples: readonly number[]): Percentiles {
  if (samples.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  return {
    count: samples.length,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: Math.max(...samples),
  };
}

// ---- Media binding (step 4) -------------------------------------------------

/**
 * The narrow key-install surface the rotation seam drives — structurally
 * satisfied by `MlsKeyProvider` (rtc/mlsCallKeys.ts). Kept as an interface so
 * the session's rotation logic is auditable against a fake, no Room needed.
 */
export interface KeyInstaller {
  /** Install everything incl. the local send key now (immediate / reconnect). */
  applyKeys(frameKeys: MlsFrameKeys, localIdentity: string): Promise<void>;
  /** Install previous+remote keys now; leave the send index untouched. */
  applyRemoteKeys(
    frameKeys: MlsFrameKeys,
    localIdentity: string,
  ): Promise<void>;
  /** Install the local send key — the deferred Add-grace switch. */
  applyLocalKey(frameKeys: MlsFrameKeys, localIdentity: string): Promise<void>;
  /** Drop every key held for the group being REPLACED. */
  resetForGroup(): void;
}

/** The media-plane loud-state the session surfaces for the 6.5 chip. */
export type MediaEncryptionState = "clear" | "resecuring" | "loud";

/**
 * The Room/provider binding the session needs to drive rotations. Injected via
 * `bindMedia` when `state.tsx` constructs the session (step 6); absent until
 * then, so the step-3 control plane still runs Room-free.
 */
export interface MlsMediaBinding {
  /** The frame-key installer (the `MlsKeyProvider`). */
  installer: KeyInstaller;
  /** The LiveKit local participant identity `{userId}:{deviceId}`, or
   *  undefined before the Room mints it (then we cannot match local-last). */
  localIdentity(): string | undefined;
  /**
   * Device-qualified identities of ALL current SFU participants (local +
   * remote), for roster reconciliation (step 5). Read live from the Room.
   *
   * 🔴 RAW — screen legs INCLUDED, exactly as the SFU reports them (Android
   * plan §5.3 rule 3). `reconcileRoster` owns the canonicalization and needs
   * the raw set to apply it; `#removeMember`'s rejoin check needs an exact
   * match; and the §3.4 downgrade dialog passes this straight to native, which
   * runs its own copy of the rule. Folding legs here instead would push the
   * decision into three places that must not disagree.
   */
  sfuParticipants(): string[];
  /**
   * Screen-leg identities whose EVERY publication declares `encryption !==
   * NONE` — rule 2(b) of §5.3. Absent (or an empty list) means no leg may be
   * folded onto its owner in `e2ee` mode, which is the fail-closed direction:
   * an unwitnessed leg over-warns rather than borrowing its owner's trust.
   */
  encryptedLegs?(): string[];
  /**
   * Screen-leg identities with ZERO publications — the join→publish window.
   * The roster policy grants these the admit-grace (owner present) instead of
   * the rule-2(b) instant over-warn, because §0.4 turns that over-warn into a
   * one-way stop of the just-connected leg. Inert by construction: such a leg
   * sends nothing and its token cannot subscribe.
   */
  unpublishedLegs?(): string[];
  /**
   * The track SIDs `identity` currently publishes (empty when absent). Read
   * at a media loud latch and again by the heal probe: a peer that re-added
   * after the latch and publishes ONLY new tracks decrypts at the freshly
   * installed key index, which is the one shape a persisting failure cannot
   * hide in (the worker re-emits once per fresh index).
   */
  participantTrackSids?(identity: string): string[];
  /**
   * Whether the SFU signalling is CONNECTED right now (not reconnecting).
   * During a full LiveKit reconnect the Room drops every remote participant
   * before the new join response, so `sfuParticipants()` reads everyone as
   * absent; the heal probe refuses to judge in that window instead of
   * reading "every witness left" (re-review of de4879c2, M2). Absent
   * accessor ⇒ assumed connected (the pre-existing behavior).
   */
  sfuConnected?(): boolean;
  /**
   * Surface the media-plane state for the 6.5 chip / callEncryptionLatch.
   * `"loud"` carries the error to latch; `"clear"` WITH an error asks the UI
   * to forget exactly that latched object (heal / re-establish), `"clear"`
   * without one only ends a transient re-securing.
   *
   * Every `"loud"` rides with `meta`: the latch's `origin` and `mediaKeyed`,
   * the session's own send-side witness snapshotted AT the latch (was this
   * device holding a usable frame key under an enabled, encrypted-declared
   * publication?) — the chip's only ground for "can't verify" over "not
   * encrypted". A media→control upgrade carries `replaces`: the previously
   * latched object the UI must swap out in the SAME write, so the
   * identity-matched clear protocol never sees a `clear` + `loud` pair.
   */
  onEncryptionState?(
    state: MediaEncryptionState,
    error?: unknown,
    meta?: LoudLatchMeta & { replaces?: unknown },
  ): void;
  /**
   * Whether a join-race hold is open — a decode missing key whose verdict is
   * DEFERRED while the install that would answer it is still expected
   * (`#holdJoinRace`). The §4.4 chip must read AMBER for as long as this is
   * true: a hold means this device cannot currently vouch for one peer's
   * frames, and the chip's own `resecuring` input is wired to the session
   * LIFECYCLE state only, so a media-plane re-securing never reached it. A
   * deferred verdict that read green would be the silent-green posture this
   * feature cannot take.
   */
  onMediaHold?(active: boolean): void;
  /**
   * Surface the latest roster reconciliation (step 5). `state.tsx` renders the
   * mixed-call loud state + drives pause-publish (step 6) from `nonEnrolled`,
   * and the divergent-leaf roster panel (6.5) from `ghosts`.
   */
  onRosterReconciled?(result: RosterReconcileResult): void;
  /**
   * Surface the §3.4 call mode for the UI (6.5): the chip, the downgrade
   * banner, and the roster panel all render from this. `detail` carries the
   * non-enrolled set + (for a remote announce, T4) the announcing user.
   */
  onCallModeChanged?(mode: CallMode, detail: CallModeDetail): void;
  /**
   * Surface the full VERIFIED MLS roster + the divergent ghost leaves (6.5)
   * so the roster panel renders from crypto truth (not just LiveKit tracks).
   */
  onRosterState?(
    members: readonly MlsRosterMember[],
    ghosts: readonly string[],
  ): void;
  /**
   * Auto-leave the SFU call (A3 `call_full`, ME-10 terminal-loud): a refused /
   * failed joiner must not linger as a non-enrolled participant. The session
   * NEVER calls this synchronously from inside its own callback — `state.tsx`
   * defers `disconnect()` via `queueMicrotask` (FE-9b).
   */
  autoLeave?(reason: string): void;
  /**
   * Toggle LiveKit E2EE mode on the Room (`room.setE2EEEnabled`). `true` = the
   * enable driver (step 6). `false` = the §3.4 confirmed-plaintext downgrade
   * (6.5, T3/T5) — reached ONLY after the native confirm dialog returns Ok.
   */
  setEncryptionEnabled?(enabled: boolean): Promise<void>;
  /**
   * The SFU's record of every LOCAL publication — sid, source and
   * `trackInfo.encryption` exactly as the server answered our AddTrack.
   * This is the declaration every receiver arms its cryptor from, and it
   * is NOT what `setEncryptionEnabled(true)` guarantees: livekit stamps the
   * type when it builds the request and republishes only what is
   * registered when the flip runs, so a publish in flight across the flip
   * lands declared NONE with E2EE mode on. Read live from the Room.
   */
  localPublications?(): LocalPublicationEncryption[];
  /**
   * Unpublish + publish the named local publications so they are
   * re-declared under the participant's CURRENT encryption type. Called
   * only with E2EE mode on and the publish gate held (the caller pauses
   * around it), so the republished tracks come up paused and GCM.
   */
  republishLocalPublications?(trackSids: readonly string[]): Promise<void>;
  /**
   * Pause / resume local upstream publishing under a NAMED reason (R2-7): the
   * gate owner (state.tsx) is a reason-SET, so `negotiating`/`enable-window`/
   * `mixed` pauses can't collapse or double-count, and a resume only lifts its
   * own reason. Publishing flows only when the set is empty — the
   * plaintext-until-first-key guard + the mix fail-closed pause (§1.5/§3.4).
   */
  pausePublishing?(reason: PublishGateReason): Promise<void>;
  resumePublishing?(reason: PublishGateReason): Promise<void>;
}

/** A publish-gate reason (R2-7) — the session's contribution to state.tsx's set. */
export type PublishGateReason = "negotiating" | "enable-window" | "mixed";

/** One verified MLS roster member for the 6.5 roster panel. */
export interface MlsRosterMember {
  user_id: string;
  device_id: string;
  user_verified: boolean;
}

/** Detail accompanying a call-mode change (6.5 UI). */
export interface CallModeDetail {
  /** Device-qualified non-enrolled SFU identities (drives the banner names). */
  nonEnrolled: readonly string[];
  /** For a remote announce (T4): the user who announced plaintext. */
  announcedBy?: string;
}

// ============================================================================
// Async mutex — the H1 per-group lock (one per session; a session owns one
// group at a time). Non-reentrant with direct ownership hand-off, plus a
// non-blocking `tryAcquire` for the NEW-6 teardown path.
// ============================================================================

class Mutex {
  #locked = false;
  #waiters: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.#locked) {
      this.#locked = true;
      return () => this.#release();
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
    // Ownership was handed to us — `#locked` stayed true across the hand-off.
    return () => this.#release();
  }

  /** Grab the lock only if free; else return null (never blocks). */
  tryAcquire(): (() => void) | null {
    if (this.#locked) return null;
    this.#locked = true;
    return () => this.#release();
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next) {
      // Hand ownership straight to the next waiter — never drop `#locked`
      // between, or a synchronous `acquire()` could double-hold.
      next();
    } else {
      this.#locked = false;
    }
  }
}

// ============================================================================
// Metrics recorder (step 8, plan §7.3). Off the correctness path — cheap
// pushes/counters only. The blocking numeric acceptance (R-1/R-2) is read from
// `summary()` by the live two-desktop proof (step 9); it is NOT a substitute
// for the T-03-at-the-remover correctness assertion (audit M3): a C1
// mis-classification would SHRINK the measured Remove gap, so R-1 can show
// green while invariant 7 is broken.
// ============================================================================

/** The R-1/R-2 session summary (asserted against the §7.3 thresholds). */
export interface MlsMetricsSummary {
  rotations: number;
  /** R-1 receive-gap `keys-changed → remote keys installed`, by rotation kind. */
  receiveGapAddMs: Percentiles;
  receiveGapRemoveMs: Percentiles;
  /** R-1 own-commit propagation `submit → Won`. */
  commitPropagationMs: Percentiles;
  /** R-2 mailbox pressure vs the server's 512 / 32 MiB per-recipient budgets. */
  mailbox: {
    peakQueueDepth: number;
    peakQueueBytes: number;
    dedupSkips: number;
    parks: number;
    gapRefetches: number;
    retries: number;
    desyncEscalations: number;
  };
  pass: boolean;
  /** Human-readable threshold breaches (empty ⇒ pass). */
  failures: string[];
  /** Slice 0: this device's own bring-up timeline (joiner or creator). */
  joinTimeline?: JoinTimelineSummary;
  /** Slice 0: admits this member completed — the newest 8, oldest first. */
  admitTimelines?: JoinTimelineSummary[];
}

class MlsMetrics {
  // R-1
  #receiveGapAdd: number[] = [];
  #receiveGapRemove: number[] = [];
  #commitPropagation: number[] = [];
  // R-2
  #peakQueueDepth = 0;
  #peakQueueBytes = 0;
  #dedupSkips = 0;
  #parks = 0;
  #gapRefetches = 0;
  #retries = 0;
  #desyncEscalations = 0;

  recordReceiveGap(isRemove: boolean, ms: number): void {
    (isRemove ? this.#receiveGapRemove : this.#receiveGapAdd).push(ms);
  }
  recordCommitPropagation(ms: number): void {
    this.#commitPropagation.push(ms);
  }
  recordEnqueue(depth: number, bytes: number): void {
    if (depth > this.#peakQueueDepth) this.#peakQueueDepth = depth;
    if (bytes > this.#peakQueueBytes) this.#peakQueueBytes = bytes;
  }
  recordDedupSkip(): void {
    this.#dedupSkips++;
  }
  recordPark(): void {
    this.#parks++;
  }
  recordGapRefetch(): void {
    this.#gapRefetches++;
  }
  recordRetry(): void {
    this.#retries++;
  }
  recordDesyncEscalation(): void {
    this.#desyncEscalations++;
  }

  summary(): MlsMetricsSummary {
    const receiveGapAddMs = summarize(this.#receiveGapAdd);
    const receiveGapRemoveMs = summarize(this.#receiveGapRemove);
    const commitPropagationMs = summarize(this.#commitPropagation);
    const failures: string[] = [];
    // Only assert a distribution once it has samples (an empty call passes).
    if (receiveGapAddMs.count && receiveGapAddMs.p95 > ADD_RECEIVE_GAP_P95_MS) {
      failures.push(
        `Add receive-gap p95 ${receiveGapAddMs.p95.toFixed(0)}ms > ${ADD_RECEIVE_GAP_P95_MS}ms`,
      );
    }
    if (
      receiveGapRemoveMs.count &&
      receiveGapRemoveMs.p95 > REMOVE_RECEIVE_GAP_P95_MS
    ) {
      failures.push(
        `Remove receive-gap p95 ${receiveGapRemoveMs.p95.toFixed(0)}ms > ${REMOVE_RECEIVE_GAP_P95_MS}ms`,
      );
    }
    if (
      commitPropagationMs.count &&
      commitPropagationMs.p95 > COMMIT_PROPAGATION_P95_MS
    ) {
      failures.push(
        `commit-propagation p95 ${commitPropagationMs.p95.toFixed(0)}ms > ${COMMIT_PROPAGATION_P95_MS}ms`,
      );
    }
    if (this.#peakQueueDepth > MAX_QUEUE_DEPTH) {
      failures.push(
        `peak queue depth ${this.#peakQueueDepth} > ${MAX_QUEUE_DEPTH}`,
      );
    }
    if (this.#peakQueueBytes > MAX_QUEUE_BYTES) {
      failures.push(
        `peak queue bytes ${this.#peakQueueBytes} > ${MAX_QUEUE_BYTES}`,
      );
    }
    return {
      rotations: receiveGapAddMs.count + receiveGapRemoveMs.count,
      receiveGapAddMs,
      receiveGapRemoveMs,
      commitPropagationMs,
      mailbox: {
        peakQueueDepth: this.#peakQueueDepth,
        peakQueueBytes: this.#peakQueueBytes,
        dedupSkips: this.#dedupSkips,
        parks: this.#parks,
        gapRefetches: this.#gapRefetches,
        retries: this.#retries,
        desyncEscalations: this.#desyncEscalations,
      },
      pass: failures.length === 0,
      failures,
    };
  }
}

/** Base64 ciphertext → decoded byte length (for R-2 queue-byte accounting). */
function envelopeBytes(envelope: MlsEnvelope): number {
  return Math.ceil(((envelope.ciphertext?.length ?? 0) * 3) / 4);
}

// ============================================================================

/** Public session lifecycle state. */
export type MlsSessionState =
  | "starting"
  | "active" // group established, driving the control plane
  | "plaintext" // feature off — not an E2EE call (quiet, L4)
  | "resecuring" // recovering: join timeout / park-exceeded / desync / poisoned
  | "failed" // loud terminal error
  | "closed";

export interface MlsCallSessionDeps {
  bridge: E2EEBridge;
  /** Our user id. */
  userId: string;
  /** Our E2EE device id (the LiveKit identity is `{userId}:{deviceId}`). */
  deviceId: string;
  /** The channel the user actually chose to join (route/UI truth — T-15). */
  channelId: string;
  /** Optional lifecycle-state observer (step 6 wires the call UI to it). */
  onStateChange?: (state: MlsSessionState) => void;
  /**
   * Mint an MFA ticket for the device's FIRST MLS KeyPackage publish (the
   * server MFA-gates it, mirroring the text-E2EE first key publish). Resolves to
   * the ticket token, or undefined if the user declines / no UI is bound. Wired
   * from the RTC layer to the app's `mfaFlow` (a native password prompt — the
   * password never reaches the session). Absent ⇒ enrol stays best-effort and a
   * fresh device simply fails admission loudly until provisioned.
   */
  requestMfaTicket?: () => Promise<string | undefined>;
  /**
   * The channel's open-group probe state (media-gate LOW-2). Read by the
   * T0d fail-safe, which since 2026-09-06 holds the gate for EVERY value —
   * the R2-6 availability escape that released it on `"none"` is withdrawn.
   * The value only names the hold in the console
   * (`negotiatingFailsafeReason`).
   */
  channelHasOpenGroup?: () => "open" | "none" | "pending" | "ratelimited";
  /**
   * The per-channel §4.1 startup-wipe tokens this session reads and spends.
   * Absent ⇒ the module-level page-lifetime set (`startupWipedChannels`),
   * which is what production uses. A spec that models a page reload passes
   * a fresh set per page, because the module set outlives the page it
   * stands for.
   */
  startupWipeTokens?: Set<string>;
  /**
   * The host's resume prefetch for this channel, started before the room
   * connects and never awaited there (plan: "The resume path"). Only the
   * startup establish reads it, for at most `RESUME_PREFETCH_WAIT_MS`
   * (`#startupResume`). Present, `start()` enrolls KeyPackages beside the
   * establish instead of before it, and a startup that does not resume
   * discards the channel's kept groups before it joins. Absent ⇒ no resume
   * is ever attempted and the startup runs today's ladder unchanged.
   */
  resumePrefetch?: Promise<ResumePrefetch<
    MlsCommitInfo & ResumeCommitRef
  > | null>;
  /**
   * Aborts THIS attempt's resume prefetch (W2R-M1). The session calls it
   * first, synchronously, on every join path the startup establish takes
   * while the prefetch may still be running (its bounded wait timing out, a
   * `"join"` decision, the step-6 fallback), and never reads the prefetch
   * again after. Aborting makes `prefetchResume` hand its claim back and
   * skip `giveUp`'s cleanup, so an abandoned prefetch can never delete the
   * group the fallback just joined under the same DS group id. Absent ⇒ no
   * prefetch was started.
   */
  abortResumePrefetch?: () => void;
  /**
   * Whether `confirmPlaintext` may fall back to the in-app
   * `confirmLocalPlaintext()` when the native confirm dialog cannot answer:
   * no usable group to compute its roster against, or a rejection other than
   * `declined`. `false` on iOS (W3 MUST 3): nothing there can arm the native
   * announce gate without that dialog, and a `declined` there also covers a
   * dialog that could not be shown at all (busy, its deadline, navigation).
   * With `false` every such case keeps the gate paused, and every case but a
   * decline latches loud (`#refuseConfirmFallback`).
   *
   * Required, so every typed construction site states it, and read as
   * `=== true`: anything but an explicit `true` (an untyped caller that omits
   * it) refuses the fallback. Fails closed.
   */
  confirmFallbackAllowed: boolean;
  /**
   * This call may never send unencrypted media from this app: the server
   * answered the join as an Encrypted only voice channel (or the mode is not
   * known; `plaintextForbidden` in `voiceCallModePolicy.ts`). The server
   * admitted this app to such a call because it claims to have no way to do
   * that, so with this set:
   *
   * - the Delivery Service answering "encryption is off" is a loud failure
   *   with the gate held, never the quiet plaintext call (`#toPlaintext`);
   * - no plaintext confirmation is reachable (`confirmReachable`);
   * - the mode can never become `off` or a confirmed interlude, `call_full`
   *   never releases the `negotiating` gate (`#setMode`), and the send path
   *   is never switched to unencrypted (`#applyMode`).
   *
   * Enforced at those four places and not at their callers, so a path added
   * later is covered too. Required, and read as `!== false`: anything but an
   * explicit `false` forbids. Fails closed.
   */
  plaintextForbidden: boolean;
}

/** What the resume prefetch hands the session: commits carry their bodies. */
type SessionResumePrefetch = ResumePrefetch<MlsCommitInfo & ResumeCommitRef>;

/**
 * Why a startup establish did not resume, named by its one
 * `[mls] startup establish: no resume` line (FA-m3). `superseded`: the
 * session closed or a newer establish took over. `loud_during_adopt`: the
 * session went `failed` or latched loud inside the adopt window, and stays
 * loud (MWA-n1). Both stop; every other cause falls back to the join ladder
 * (`#joinWithoutResume`).
 */
type ResumeMissCause =
  | "superseded"
  | "prefetch_none"
  | "prefetch_failed"
  | "prefetch_timeout"
  | "not_startup"
  | "prefetch_stale"
  | "open_group_mismatch"
  | "channel_mismatch"
  | "held_group_unusable"
  | "own_commit_pending"
  | "own_commit_fetched"
  | "lag_out_of_range"
  | "commits_mismatch"
  | "policy_join"
  | "candidate_being_deleted"
  | "grant_clear_failed"
  | "catch_up_stopped"
  | "loud_foreign_drop"
  | "native_unconfirmed"
  | "catch_up_threw"
  | "tail_failed"
  | "install_check_failed"
  | "resecure_during_adopt"
  | "loud_during_adopt";

/** A resume that did not happen: the cause, with numbers and ids only. */
type ResumeMiss = {
  cause: ResumeMissCause;
  detail?: Record<string, string | number | boolean | null>;
  /**
   * The loud latch was first raised by this miss's own work: the resume's
   * key install (`#catchUp`), e.g. a removed leaf's missing frame key
   * (`#onRotationError`). That latch is the abandoned candidate's, so the
   * fallback's fresh join may clear it; every other latch vetoes (MFR-m1).
   */
  ownLatch?: boolean;
};

/**
 * The first `resumeDecision` rule `p` fails, for the fallback-cause line
 * (FA-m3). A log reader only: the decision stays `resumeDecision`'s, and
 * this walks its rules in the same order so the line names the one that
 * decided. `policy_join` means no mirrored rule failed, so the policy
 * gained a rule this mirror lacks.
 */
function resumeJoinCause(
  p: SessionResumePrefetch,
  intendedChannelId: string,
  isStartup: boolean,
  nowMs: number,
): ResumeMiss {
  const ageMs = nowMs - p.fetchedAtMs;
  const lag = p.currentEpoch - p.localEpoch;
  const numbers = {
    ageMs,
    localEpoch: p.localEpoch,
    dsEpoch: p.currentEpoch,
    fetched: p.commits.length,
  };
  if (!isStartup) return { cause: "not_startup", detail: numbers };
  if (!(ageMs >= 0 && ageMs <= LOCAL_GROUP_KEEP_MS)) {
    return { cause: "prefetch_stale", detail: numbers };
  }
  if (!(p.openGroupId !== null && p.openGroupId === p.groupId)) {
    return {
      cause: "open_group_mismatch",
      detail: { ...numbers, openGroupId: p.openGroupId },
    };
  }
  if (
    p.queriedChannelId !== intendedChannelId ||
    p.localChannelId !== intendedChannelId
  ) {
    return {
      cause: "channel_mismatch",
      detail: {
        ...numbers,
        queriedChannelId: p.queriedChannelId,
        localChannelId: p.localChannelId,
      },
    };
  }
  if (!(p.localState === "active" && p.selfInLocalRoster)) {
    return {
      cause: "held_group_unusable",
      detail: {
        ...numbers,
        localState: p.localState,
        selfInLocalRoster: p.selfInLocalRoster,
      },
    };
  }
  if (p.pendingCommit !== null) {
    return {
      cause: "own_commit_pending",
      detail: { ...numbers, pendingCommit: p.pendingCommit },
    };
  }
  if (p.commits.some((c) => c.committerIsSelf)) {
    return { cause: "own_commit_fetched", detail: numbers };
  }
  if (!(lag >= 0 && lag < RESUME_MAX_LAG)) {
    return { cause: "lag_out_of_range", detail: { ...numbers, lag } };
  }
  if (
    p.commits.length !== lag ||
    p.commits.some((c, i) => c.epoch !== p.localEpoch + 1 + i)
  ) {
    return { cause: "commits_mismatch", detail: { ...numbers, lag } };
  }
  return { cause: "policy_join", detail: numbers };
}

/**
 * What `#consume` did with one envelope. Only the resume catch-up reads it
 * (audit M4); every other caller awaits and ignores it. `applied` and
 * `duplicate` are the clean outcomes. `seen` is the in-session dedup skip,
 * `foreign` another group's envelope (group scoping), `dropped` a terminal
 * drop native acked; the rest name the drain action that was taken.
 */
type ConsumeResult =
  | "seen"
  | "foreign"
  | "applied"
  | "duplicate"
  | "dropped"
  | Exclude<DrainAction["do"], "ack">;

/** One staged own commit awaiting arbitration (native pending mirror). */
interface StagedCommit {
  epoch: number;
  kind: StagedCommitKind;
}

/** A Welcome adopted at `epoch`, awaiting its DS currency check (W2-M2). */
interface WelcomeCurrencyPending {
  groupId: string;
  epoch: number;
  generation: number;
}

/** One run of the Welcome currency check. */
interface WelcomeCurrencyCheck {
  pending: WelcomeCurrencyPending;
  /**
   * Set by the check's deadline or by a re-secure raised while it runs:
   * every continuation after it acts on nothing.
   */
  expired: boolean;
  /** Cuts a backoff wait short (the deadline fired). */
  wake: (() => void) | null;
}

/**
 * Once-per-page-lifetime-PER-CHANNEL tokens for the §4.1 startup
 * fresh-rejoin wipe. State surviving from before this page (a reload /
 * crash) is exactly what the wipe exists to clear; within a page the
 * session manages its groups coherently, and a second sweep could only
 * destroy a legitimately-established group mid-flight. Per CHANNEL (the
 * implementation audit's refinement of the plan's page-lifetime token): the
 * token protects groups THIS page's sessions established, and a session
 * only ever manages its own channel's groups — a global token would let one
 * channel's spent wipe strand another channel's crash remnants. Spent ONLY
 * on a fully successful wipe (M6) — a failing wipe degrades to the
 * already-member ladder, which §4.3 then catches loudly.
 */
const startupWipedChannels = new Set<string>();

export class MlsCallSession {
  #deps: MlsCallSessionDeps;

  #state: MlsSessionState = "starting";
  #lastError: unknown;

  /** The current group id, once create/join resolves; null before/after. */
  #groupId: string | null = null;

  /** Sink unregister fn (bridge → this session's inbound events). */
  #unregisterSink: (() => void) | null = null;

  // --- Submit/drain serialization (H1) ---
  #lock = new Mutex();
  /** Inbound MLS envelopes awaiting the drain (queued while the lock is held). */
  #inbound: MlsEnvelope[] = [];
  /** Single-flight guard for the drain pump. */
  #pumping = false;
  /** ULID dedup for the drain-vs-live-push race (invariant: never process 2×). */
  #seen = new Set<string>();
  /** Per-envelope transient-error retry counter (bounded, item 4). */
  #retries = new Map<string, number>();
  /** D10: the next re-feed delay for a `hold_locked` envelope (backs off). */
  #lockedRetryDelayMs = RETRY_DELAY_MS;
  /** Consecutive park/gap-refetch attempts (bounded → rejoin, M4). */
  #parkAttempts = 0;
  /**
   * User-ids already device-reconciled via the reactive leaf-verify path for
   * the CURRENT group (progress detection, audit HIGH-2/MED-1): a reconcile is
   * deterministic per listing, so a user appearing here again means no
   * progress → rejoin fresh, never re-fetch. Cleared on group re-establish.
   */
  #identityFetches = new Set<string>();
  /**
   * Group id whose `fetch_identity` reconcile is in flight (D10 / 6.4 gate
   * MED-2). While set, same-group envelopes dequeued by the pump are PARKED
   * (not drained into a `group_not_found` ack+drop before the Welcome applies).
   * Single group per session → at most one pending fetch. Cleared when the
   * fetch resolves or on group re-establish.
   */
  #pendingIdentityFetch: string | null = null;
  /** Same-group envelopes held while `#pendingIdentityFetch` is set; re-fed
   * AFTER the Welcome once the fetch resolves (Welcome-before-parked, D10). */
  #parkedDuringFetch: MlsEnvelope[] = [];
  /**
   * Generation token for the in-flight identity-fetch (D10, audit final LOW).
   * Bumped when a fetch is scheduled, and again whenever that fetch is
   * SUPERSEDED — a park-overflow escalate, or a group re-establish. The
   * detached fetch timer captures its generation and NO-OPs its re-feed if the
   * generation advanced, so an escalate→rejoin_fresh can't race a stale-Welcome
   * re-feed from the timer it outran.
   */
  #identityFetchGen = 0;

  /** Our currently-staged own commit, kept in sync under the lock (H1 / C1). */
  #staged: StagedCommit | null = null;
  /**
   * The kind of the most recent OWN-WON epoch (C1). `commit_won` returns
   * `removed: []` unconditionally, so the rotation classifier must read
   * Add-grace vs Remove-immediate from THIS, not the outcome.
   */
  #lastOwnWon: OwnWonMemo | null = null;
  /**
   * The most recent INBOUND epoch advance + whether it was Remove-driven (its
   * outcome carried removed devices — trustworthy on the inbound path). Keyed
   * by epoch so the rotation classifier matches the exact keys-changed epoch.
   */
  #lastInbound: InboundMemo | null = null;

  // --- Timers + scheduled work (all cleared on dispose) ---
  #timers = new Set<ReturnType<typeof setTimeout>>();
  /** Admit timers keyed by `{user}:{device}` so we never double-schedule. */
  // `null` = reserved-before-await (a rejoin serve holds its dedup key
  // across its verify/reconcile round-trips before the timer exists).
  #scheduledAdmits = new Map<string, ReturnType<typeof setTimeout> | null>();
  /**
   * The joiner's pending Welcome wait, GENERATION-KEYED (§4.2): only the live
   * establish generation's join loop may install one, and only a Welcome
   * arriving while that generation is still live resolves it — a superseded
   * loop's wait can never be cross-resolved by a newer establish's Welcome.
   */
  #welcomeWait:
    | { generation: number; resolve: (joined: boolean) => void }
    | undefined;
  /** At most one group-level transition (rejoin/successor/removed) in flight. */
  #groupActionPending = false;
  /** Bound on successive re-establishes (rejoin/successor). */
  #reestablishes = 0;
  /**
   * Monotonic establish generation (§4.2), bumped by EVERY `#establish` entry
   * — `start()`'s, `#rejoinFresh`'s, `#poisonedSuccessor`'s. Scheduled group
   * work and the Welcome wait capture it and abort when stale, so a
   * superseded join loop broadcasts nothing and proves nothing.
   */
  #establishGeneration = 0;
  /**
   * The generation whose `welcome_joined` (or own create) proved this
   * device's enrolment; -1 = never. Enrolment is proven per GENERATION (F2):
   * roster presence surviving a reload must not read as proof, and a
   * stale-generation Welcome must not re-prove it.
   */
  #joinedGeneration = -1;
  /** Whether `#establish` is currently running (suppresses the F3 alarm). */
  #establishInFlight = false;
  /**
   * The startup establish's window (resume plan audit M6 / R2-m7): set by
   * `start()`, before the sink registers, and cleared when the establish
   * `start()` scheduled finishes. Only that establish may resume; the
   * rejoin-fresh, successor and re-upgrade establishes share the 409 route
   * and must never adopt held state. `start()` names its establish
   * explicitly (`#establish(…, true)`), because a re-establish the startup
   * ladder runs itself (`#rejoinFresh` on a closed group) runs INSIDE this
   * window.
   */
  #startupEstablish = false;
  /**
   * Groups a loud-classified drop destroyed an envelope of while it was still
   * "another group" during the startup window (W1-m1). An unrepeatable
   * envelope of the resume candidate lost before adoption leaves the held
   * state unprovable, so the resume is vetoed (→ step 6). Cleared with the
   * window.
   */
  #loudForeignDrops = new Set<string>();
  /**
   * Groups an envelope of which took a NON-terminal foreign disposition (a
   * gap, an identity fetch, a transient error) during the startup window
   * (FA-M1). Such an envelope stays unacked in the mailbox and nothing
   * redelivers it before a reconnect, so for the resume candidate it is a
   * commit the prefetch may have missed: its catch-up then fetches once
   * more from native's epoch (`#catchUpTail`). Cleared on every exit of the
   * resume path and with the window.
   */
  #resumeForeignDrops = new Set<string>();
  /**
   * The highest epoch native applied for each group during the startup
   * window, read from every processed outcome `#consume` sees (another
   * group's included): the epochs native can still push keys-changed for on
   * this page. The stale-keys fence's floor, read when a push lands
   * (`#staleKeysFence`), so a fenced group's entry outlives the window;
   * every other entry is cleared with it.
   */
  #startupAppliedEpochs = new Map<string, number>();
  /**
   * Groups a startup delete removed (FA-S2, FAR-m2): every group
   * `#startupWipe` sweeps, fenced before its delete is awaited, and, on the
   * resume's fallback (`#joinWithoutResume`), every group this page applied
   * commits to (the candidate and the kept groups the discard deletes),
   * fenced before the ladder runs. The ladder may re-enter the SAME DS group
   * id while native's pushes for commits the old incarnation applied are
   * still in flight: with `#installEpoch` reset, the group-id and epoch
   * checks both pass, and the frame-key read hits the deleted row
   * (re-securing, then loud). A push for a fenced group at or below its
   * floor, `#startupAppliedEpochs` read when the push lands (an envelope
   * native applied during the delete await raises it), is dropped. A push
   * of the new incarnation is always above it: the DS's epochs for one group
   * id only rise, a Welcome into it comes after everything this device
   * applied there, and nothing native applies for the group once it is live
   * again raises the floor
   * (`#noteStartupApplied`). Unfenced by the new incarnation's first
   * install, which moves `#installEpoch` past the floor so the monotonic
   * check covers the rest.
   */
  #staleKeysFence = new Set<string>();
  /**
   * Set while `#catchUp` holds the lock: every `#consume` then is the resume
   * catch-up's, or nested under it. Read by the drain's `retry` arm, which
   * never re-queues such a synthetic (LD note 8).
   */
  #resumeCatchingUp = false;
  /**
   * Every gap refetch that failed (`#gapRefetchFailed`), counted before a
   * synthetic's failure is rethrown: the resume catch-up tells a failed
   * refetch under one of its commits from any other throw by it.
   */
  #gapRefetchFailures = 0;
  /**
   * The group a startup resume has adopted and not yet finished with (set
   * with the adoption, cleared on every exit of `#startupResume` after it).
   * A Welcome for it arms no currency check: the resume confirms currency
   * itself (the prefetch's DS epoch, then native's) and only its verdict may
   * go active (MS2 item 2).
   */
  #resumeAdopting: string | null = null;
  /**
   * `start()`'s KeyPackage enrolment when it runs beside a resume (R2-m4):
   * the resume needs none, and a startup that joins awaits this before its
   * first intent. Null when `start()` awaited enrolment itself.
   */
  #keyPackagesPending: Promise<void> | null = null;
  /**
   * A `removed_self` whose `#onRemovedSelf` was DROPPED because another group
   * action was running (resume plan step 4): the group it named and the
   * establish generation then live. Acted on when the running action ends,
   * and then only if that group is still ours and native says this device is
   * out of it — never replayed blind. Forgotten on any leave or cleanup of
   * that group (R2-M3), so a join that re-enters the same DS group id is
   * never torn down by it.
   */
  #removedSelfRecord: { groupId: string; generation: number } | null = null;
  /**
   * A Welcome adopted but not yet confirmed current by the DS (W2-M2). Set
   * by `#onEpochAdvanced`'s welcome arm in place of `#toActive`; `#pump`
   * runs the check under the lock right after the `#consume` that set it,
   * and clears it when the check settles. Until then the session stays
   * non-active, which is what holds the publish gate.
   */
  #welcomeCurrency: WelcomeCurrencyPending | null = null;
  /**
   * The currency check in flight: set for exactly the lifetime of its
   * promise, cleared in a `finally`. An OWNER for the re-securing backstop
   * (`#resecuringHasOwner`) — a pending record alone is not.
   */
  #welcomeCurrencyCheck: WelcomeCurrencyCheck | null = null;
  /**
   * When each identity (`user:device`) was last observed being ADDED to the
   * MLS roster — our own admit reaching the DS, a racing admitter's win, or a
   * reconcile watching it appear. Read by the §4.8 rejoin-serve staleness
   * gate: a rejoin intent arriving within `REJOIN_SERVE_SUPPRESS_MS` of the
   * add is a stale re-broadcast/replay and must not remove the fresh leaf.
   */
  #recentAdds = new Map<string, number>();
  /**
   * The HIGHEST epoch at which a commit of the live group removed each
   * identity (`user:device`): every inbound commit (`#onEpochAdvanced`) and
   * every Remove of our own that won (`#stageAndSubmit`). Read by the rejoin
   * serve at fire time: a target removed at an epoch after the serve was
   * scheduled and present again was re-added, so its leaf is fresh.
   * `#recentAdds` cannot say that on a member that did not admit it — the
   * roster diff that stamps it runs every `RECONCILE_INTERVAL_MS`, and a
   * serve at leaf 6 or above fires inside that blind window.
   *
   * Max-merge only, and cleared ONLY in `#resetGroupBuffers` together with
   * every scheduled serve. A serve that has already FIRED is not cleared
   * there and can outlive the reset; the in-lock checks in
   * `#removeStaleLeaf` refuse it, by establish generation (any re-entry,
   * the same group id included) and by group id (a group change). Never
   * deleted by a leave, an admit, a reconcile or any roster diff: the guard
   * is sound only because the fact is monotonic.
   */
  #removedAtEpoch = new Map<string, number>();
  /** The previous reconcile's MLS roster (diffed to observe inbound Adds). */
  #lastRosterIdentities = new Set<string>();

  /** Last server-reported KeyPackage count (drives low-water replenish). */
  #serverKeyPackages = 0;

  // --- Rotation seam (step 4) — null until state.tsx binds the Room/provider --
  #media: MlsMediaBinding | null = null;
  /** Highest epoch we have begun installing keys for (the grace fence value). */
  #installEpoch = -1;
  /** Whether a LOCAL send key is installed for the CURRENT group yet (first-key). */
  #hasLocalKey = false;
  /** Outstanding epoch-fenced Add-grace local-install timer (NEW-1). */
  #graceTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The epoch of the LOCAL send key actually installed for the current group
   * (-1: none). Set only once an install that switches it resolved — the
   * immediate path's `applyKeys`, the Add-grace fire's `applyLocalKey` — and
   * only while that epoch is still `#installEpoch`, so a group reset or a
   * newer push during the await leaves it lower, never higher. A fact, where
   * `#graceTimer` is only an intent (LDA-M1).
   */
  #ownSendKeyEpoch = -1;
  /**
   * Moves on every `#resetRotationState`: the group the key state stands for
   * was replaced. A keys-changed push takes it before its frame-key fetch
   * and, if it moved across the fetch or the install, claims nothing
   * (`#replacedSince`). Epochs cannot say this: they
   * restart per group, and a group can be re-established under the same id.
   */
  #rotationResetGeneration = 0;
  /** True while a rotation is "known" for the §4.4 loud-state debounce. */
  #rotationWindow = false;
  #rotationWindowTimer: ReturnType<typeof setTimeout> | null = null;
  /** RE-SECURING → loud escalation timer (armed on the first in-window error). */
  /**
   * Pending re-securing escalations, ONE PER REASON.
   *
   * There used to be a single timer for the whole media plane. Making its
   * cancel token immutable was not enough: the reuse guard sat in FRONT of the
   * token assignment, so which token an escalation carried was decided by
   * whichever arm fired first. A routine unmute arms `control` and awaits its
   * republish; a peer's decrypt failure landing in that window got no
   * escalation of its own and inherited the weakest token in the system, which
   * the republish then cancelled — the reverted attempt's silent green,
   * through an ordinary unmute. The mirror ordering was as bad: a control arm
   * landing on a pending media escalation re-badged its ORIGIN, so the media
   * error latched as `control` and `loudHealVerdict` refused to ever heal it.
   *
   * Separate escalations cannot be traded for each other: each carries its own
   * error and origin, ends on its own evidence, and is cancelled only by a
   * clearer naming its reason (media-E2EE review, 2026-09-08).
   */
  #resecure = new Map<
    ResecureReason,
    {
      timer: ReturnType<typeof setTimeout>;
      error: unknown;
      origin: LoudLatchOrigin;
    }
  >();
  /** Loud NOT-ENCRYPTED latched (terminal for the media chip until re-establish). */
  #loudLatched = false;
  /**
   * Errors latched through `noteFatalMediaError`: read un-keyed by
   * `#latchLoud` (this device's own media path failed), like the two key
   * classes it excludes by type.
   */
  #fatalMediaErrors = new WeakSet<object>();
  /**
   * `noteFatalMediaError` ran in this session, latching or not (it does not
   * re-latch over an existing control latch). While it holds, a re-establish
   * keeps the latch (`#resetRotationState`). Never reset: it ends with the
   * session object.
   */
  #fatalNoted = false;
  /** What raised the latch: only a `media` latch can heal (`loudHealVerdict`). */
  #loudOrigin: LoudLatchOrigin = "control";
  /** The latched error object — the UI clears exactly this one on heal/re-establish. */
  #loudError: unknown;
  /**
   * The devices the failure could have come from, with the track SIDs each
   * published at latch time: the device the error named when the worker's
   * message carried one, else every remote device in the call.
   */
  #loudPeers = new Map<string, Set<string>>();
  #loudLatchedAt = 0;
  /** `#installSeq` at latch time — a strictly larger value means a new epoch's keys. */
  #loudLatchedInstallSeq = -1;
  /**
   * Monotonic count of epochs whose keys were APPLIED on the receive side
   * (`#onEpochKeysApplied`; epochs restart across groups, this does not), and
   * when the latest install STARTED (`performance.now()`, the same monotonic
   * clock the error ledger stamps with) — the heal probe's "since the re-key"
   * reference, taken before the installer ran so that an error landing
   * between its per-entry awaits counts as since the install.
   */
  #installSeq = 0;
  #lastInstallAt = 0;
  /**
   * Media-plane errors by kind (stamped even under the latch), judged by the
   * heal probe against `#lastInstallAt` — see `MediaErrorLedger`.
   */
  #mediaErrors = new MediaErrorLedger();
  /**
   * Call-membership changes this device OBSERVED ITSELF — an SFU
   * connect/disconnect, a Remove it staged, a verified roster transition —
   * stamped by key on the MONOTONIC clock. Read only by
   * `#membershipChangeObserved`, which prunes lapsed entries.
   *
   * Keyed on the observed event rather than on `#leaveGrace` /
   * `#scheduledAdmits` / `#rejoinServed` (rejoin plan §8): the leave-grace
   * timer DELETES its entry before calling `#removeMember`, so the whole
   * Remove — stage, submit, propagate, apply — used to run with that flag
   * already gone, and `#rejoinServed` is stamped from the LOCAL roster diff,
   * i.e. only once this device has applied the very commit it is behind on.
   * Neither covers the seat that actually races.
   *
   * Deliberately NOT cleared when an epoch's keys apply: a 3+ party call can
   * hold a second departure behind the first, and closing the window on the
   * first commit is the same too-narrow predicate this map replaces. Entries
   * lapse on their own.
   */
  #membershipObserved = new Map<string, number>();
  /**
   * Deferred verdicts on decode missing-key errors raised during an observed
   * membership change, by key pair (`identity@index`) — see `#holdJoinRace`.
   * Each entry owns a private deadline that latches loud.
   */
  /**
   * Decode missing keys raised while this device held NO key of the group, by
   * key pair. They are NOT a verdict — every index is missing before the first
   * install, by construction — but they are not nothing either, and the
   * `joiner` escalation must not swallow them: it is cancelled by
   * `#onLocalKeyInstalled`, which is evidence about OUR send key and says
   * nothing about a REMOTE peer's ring slot. That is the same un-evidenced
   * cancel this branch removed from `media`, surviving under the one token
   * nobody attacked (media-E2EE review, 2026-09-08).
   *
   * 🔴 They are counted once the window closes (`#reviewJoinerWindowMisses`,
   * Wave J). They used to be logged and dropped: giving every one a bounded
   * verdict at the first install turns the ordinary Welcome — a sender that
   * has since moved on from a stale index nothing will ever re-fill — into a
   * guaranteed false red, and exempting every one hid a live invalid index
   * when the sender advanced while we were joining and its commit was
   * withheld (amber, then green, over silent drops). The two are told apart
   * by the INDEX, relative to the epoch this device first held: an index one
   * of the epochs before it used predates our admission and is exempt
   * (`joinWindowMissPredatesEpoch`); any other unfilled index gets the
   * join-race hold and its deadline. The aliasing residual is documented
   * there.
   */
  #joinerWindowMisses = new Map<string, { identity: string; error: unknown }>();
  /**
   * This call has completed one establish. `#resetRotationState` sets
   * `#hasLocalKey = false` and wipes the error ledger, so without this the
   * pre-first-key exemption (`#surfaceError`) re-opened on EVERY group
   * replacement — and `#rejoinFresh` is DS-drivable, which made an exemption
   * meant to cover one join window into an on-demand primitive: force a
   * re-establish and every missing key raised in the resulting window is
   * exempt from every verdict. Deliberately NOT reset by
   * `#resetRotationState` (media-E2EE review, 2026-09-08).
   */
  #firstEstablishDone = false;
  #joinRaceHolds = new Map<
    string,
    {
      identity: string;
      error: unknown;
      /** Null while SUSPENDED — the sender is gone, so no frame is at risk. */
      timer: ReturnType<typeof setTimeout> | null;
      /** Budget left on the ORIGINAL bound; banked whenever the hold suspends. */
      remainingMs: number;
      /** When the live deadline was (re-)armed, to bank against on suspend. */
      armedAt: number;
    }
  >();
  /**
   * The key pair the CURRENT loud latch's originating error named, when that
   * error was a decode missing key — the heal's `originatingPairRefilled`
   * witness (`loudHealVerdict`).
   */
  #loudOriginatingPair: { identity: string; pair: string } | null = null;
  /** Whether the binding has been told a hold is open (edge-triggered). */
  #mediaHoldSurfaced = false;
  /**
   * When each DEVICE was last observed ADDED to the MLS roster by the roster
   * diff of `#reconcileOnce` — a transition in natively verified group state
   * (a leaf appears only through a commit this device verified). The heal
   * witness reads THIS, never `#recentAdds`: that map is also stamped by
   * `#tryAdmit`'s already-member short-circuit BEFORE the intent is verified,
   * so a DS-relayed join request naming a current member could mint a
   * "re-add" that never happened and heal a latch over dead air.
   */
  #healAdds = new Map<string, number>();
  /** The one-shot heal probe armed by a new install under a media latch. */
  #healTimer: ReturnType<typeof setTimeout> | null = null;
  #healGeneration = 0;
  /** A probe that could not judge (no fresh roster) gets ONE re-arm per install. */
  #healRetried = false;
  /**
   * When the live probe was armed. A witness re-Add observed AFTER that
   * moment has not had its settle yet (the roster diff re-arms on it — see
   * `#reconcileOnce`); one observed at or before it has, because the timer
   * itself is the settle. Immune to wall-clock jitter, unlike a `Date.now()`
   * delta against the same clock the timer runs on.
   */
  #healArmedAt = 0;

  // --- Roster reconciliation (step 5) ----------------------------------------
  /** Pending 10 s leave-grace removals, keyed by device-qualified identity. */
  #leaveGrace = new Map<string, ReturnType<typeof setTimeout>>();
  /** Open admit-grace windows for freshly-joined SFU participants, keyed by
   *  identity (the join-direction mirror of `#leaveGrace`). `deadline` is the
   *  refresh ceiling for THIS window (arm time + whatever budget remained);
   *  `pendingSince` stamps when the identity was last observed REPORTED
   *  pending (null while the window is inert — identity enrolled, folded, or
   *  absent), and is what closing/settling bills against `#admitGraceUsed`:
   *  only time the window actually suppressed a verdict costs budget (see
   *  `settleAdmitGrace`). */
  #admitGrace = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      deadline: number;
      /** When `timer` fires — a re-arm may only move this LATER. */
      expiresAt: number;
      pendingSince: number | null;
    }
  >();
  /**
   * When this member watched a CONNECTED device lose its MLS leaf — a served
   * rejoin (the stale leaf removed so the device can be re-added), observed
   * either as our own `#removeStaleLeaf` or, on every other member, as the
   * roster diff in `#reconcileOnce`. Until the device's re-Add lands (or
   * `REJOIN_REINTENT_WINDOW_MS` passes) its admit-grace re-arms
   * (`admitInProgressVerdict`): nothing else ledgers the phase between the
   * Remove and the rejoiner's next intent broadcast, and the window lapsing
   * there is the 2026-09-07 rejoin beat — chip Not encrypted + the downgrade
   * banner with Turn off encryption for ~12 s on every quick rejoin. Cleared
   * when the identity is observed added, on leave, and with the group. Bound:
   * the window it keeps alive can outlast the served arm by one base re-arm
   * (≤ 22 s + 10 s), always billed against the identity's per-call budget.
   */
  #rejoinServed = new Map<string, number>();
  /**
   * Admit-grace milliseconds already CONSUMED by each identity in this call —
   * a decaying budget, capped at `ADMIT_GRACE_MAX_MS` for the call's life.
   *
   * 🔴 The ceiling used to be per-ARM, so it was reset by churn: a leave
   * cleared the entry and the next join minted a brand-new 60 s window.
   * A peer cycling every ~30 s (a flapping network does it by accident, a
   * hostile SFU on purpose, since it controls the connect/disconnect events)
   * could hold `pending` forever and the mix warning would never fire. It
   * also suppressed re-upgrade, because `#evaluateEnable` early-returns while
   * anything is pending. A screen leg's entry is forgiven only once the leg
   * is seen published (`admitGraceLedgerResets`), so a churned leg that never
   * publishes still runs out of this budget.
   *
   * Billing TIME USED rather than stamping an absolute per-call deadline is
   * what keeps a legitimate rejoin working: a participant that spent 3 s in
   * grace an hour ago still has 57 s for a genuine later admit, while one
   * that has burned the full budget gets no window at all and goes loud on
   * sight — which is the correct answer for something that has already had a
   * full minute to enroll and has not.
   */
  #admitGraceUsed = new Map<string, number>();
  /** Pending 30 s ghost-divergence removals, keyed by identity. */
  #ghostTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Repairs of a leaf a `callState` refusal named (`#callStateClassified`),
   * each keyed `${groupId}|${user}:${device}`. `#leafRemovals` holds a Remove
   * that is scheduled or in flight (a slot whose timer is null while the
   * roster read runs); `#leafRemoveFailures` counts Removes that left the
   * leaf in place; `#leafRepins` tracks an unpinned leaf's listing
   * reconcile (`LeafRepin`). The failure and repin records end on a clean
   * `callState` of the group; all three end with the group
   * (`#resetGroupBuffers`).
   */
  #leafRemovals = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null }
  >();
  #leafRemoveFailures = new Map<string, number>();
  #leafRepins = new Map<string, LeafRepin>();
  /**
   * Periodic reconcile ticks fired so far: the repin persistence clock. Only
   * the timer in `#startReconcile` advances it, never an event-driven
   * reconcile. Those arrive in bursts (`participantConnected` per joiner,
   * `trackPublished` per publication), and counted they would run the clock
   * out in well under one interval. A wall-clock bound is not used either:
   * it counts time the page spent suspended, when nothing ran, so the first
   * refusal after a resume would replace the group with no retry made. Each
   * tick here is a roster read this device really made, and with it one
   * more chance to fetch the leaf's listing (`#onRepinLeaf`).
   */
  #reconcileTicks = 0;
  /** Last-computed non-enrolled identities (step 6 reads this synchronously). */
  #nonEnrolled: string[] = [];
  /** Periodic reconcile tick (safety net over the event-driven path). */
  #reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  /** Gate on the self-rescheduling reconcile loop (stops the finally re-arm). */
  #reconcileEnabled = false;
  /** The reconcile currently running, if any (single-flight). */
  #reconcileInFlight: Promise<RosterReconcileResult | null> | null = null;
  /** The ONE follow-up run every caller arriving mid-flight shares. */
  #reconcileNext: Promise<RosterReconcileResult | null> | null = null;

  // --- Enable + lifecycle (step 6) -------------------------------------------
  /** Whether LiveKit E2EE mode is currently ON (`setEncryptionEnabled(true)`). */
  #e2eeEnabled = false;
  /**
   * The in-flight local-declaration check (`#assertLocalDeclarations`) and
   * whether a publication landed while it ran (coalesced trailing re-run).
   * `#localDeclarationPlain` is set while a NONE-declared local publication
   * is being re-declared, so the recovery clears only an escalation this
   * path armed.
   */
  #localDeclarationCheck: Promise<boolean> | null = null;
  #localDeclarationRecheck = false;
  #localDeclarationPlain = false;
  /** Whether local publishing is paused for a mixed (non-enrolled) call. */
  #mixPaused = false;
  /** Pending re-upgrade hysteresis timer (mix cleared → resume after 15 s). */
  #reupgradeTimer: ReturnType<typeof setTimeout> | null = null;

  // --- §3.4 call mode (slice 6.5) --------------------------------------------
  /** The §3.4 downgrade state machine's current mode — drives the 6.5 UI. */
  #callMode: CallMode = { kind: "negotiating" };
  /** For a remote announce (T4): the user who announced plaintext. */
  #announcedBy: string | undefined;
  /**
   * 🔴 Has the DS answered our create/join at all?
   *
   * The T0d fail-safe below is specified for ONE condition — "the session
   * produces NO verdict within this window (DS unreachable)" — but it was
   * implemented as a bare timer that only re-checked `negotiating`. Those are
   * not the same thing: a 409 conflict IS a verdict, and the join it sends us
   * to is bounded by `MAX_JOINER_RETRIES * JOINER_RETRY_MS` (30 s), six times
   * this window. So on every conflicted join — i.e. every joiner, on every
   * call where a group already exists — the fail-safe fired mid-join on a
   * healthy session and latched loud RE-SECURING with the publish gate held.
   *
   * Reported from the field as "sometimes it works great and other times it is
   * a troubleshooting", which is exactly the shape: the CREATOR never
   * conflicts and never trips it; the JOINER always does.
   */
  #dsVerdictSeen = false;
  /**
   * The DS answered a 429 to some `/mls/` request of this bring-up — latched
   * from the bridge's first-429 notifier (`registerMlsSink`), read by the
   * fail-safe as `transportRatelimited`. The transport's wait (up to three
   * of ~10 s) otherwise leaves every other term quiet: `#ensureKeyPackages`
   * returns best-effort, the create has not answered, nothing is latched,
   * and the probe may already read "none" — which, until 2026-09-06, was
   * the release arm: plaintext to the SFU under no chip until the delayed
   * create landed. The gate now holds regardless; this term names the wait
   * in the RE-SECURING reason so the delayed start is attributable.
   */
  #dsRatelimited = false;
  /** Cuts every call-plane request and its 429 wait on `dispose()`. */
  #abort = new AbortController();
  /** Serializes §3.4 mode transitions + their awaited media effects (F8). */
  #modeChain: Promise<void> = Promise.resolve();
  /** Self-rescheduling heartbeat tick + its enabled gate. */
  #heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  #heartbeatEnabled = false;

  /** R-1/R-2 metrics recorder (step 8) — off the correctness path. */
  #metrics = new MlsMetrics();
  /**
   * Slice-0 join instrumentation (measurement only — nothing reads it back
   * into a decision). The joiner timeline follows the establish generation;
   * admit timelines are keyed `user:device` and close on our won Add.
   */
  #joinTimeline: JoinTimeline | null = null;
  #admitTimelines = new Map<string, JoinTimeline>();
  /** Closed admit timelines, the newest 8, oldest first (`metrics()`). */
  #admitSummaries: JoinTimelineSummary[] = [];
  /**
   * The `user:device` whose admit or rejoin serve is about to be staged, so
   * `#stageAndSubmit`'s won arm stamps the right admit timeline. Consumed
   * synchronously at that method's entry, before its lock wait, so neither a
   * racing admit nor a heartbeat queuing behind it can inherit the key.
   */
  #stagingFor: string | null = null;

  // --- Admit re-drive + joiner self-enrolment assertion ----------------------
  /**
   * Join requests this member accepted but has not yet turned into a committed
   * Add, keyed `user_id:device_id`. Populated whenever an admit attempt aborts
   * transiently, drained by `#redriveAdmits`. Exists because the joiner stops
   * re-broadcasting after `MAX_JOINER_RETRIES` — without this the FIRST
   * transient abort strands the joiner outside the group for the whole call.
   */
  #pendingAdmits = new Map<
    string,
    {
      request: MlsJoinRequest;
      attempts: number;
      /**
       * The intent was DS-flagged `rejoin` (a same-device member wiping and
       * re-entering). A re-drive must keep the flag: re-driven as a normal
       * admit, `#tryAdmit` found the STALE leaf, stamped `#recentAdds`, and
       * the rejoiner's next real intent was refused by the §4.8 gate for 15 s
       * — one transient listing failure on the serve widened the Remove→Add
       * gap past every bound and brought the rejoin beat back.
       */
      rejoin: boolean;
      /**
       * When the entry was first ledgered. A `rejoin` entry whose device was
       * observed ADDED after this is stale — its serve completed — and is
       * retired instead of re-driven: re-driving it would remove a LIVE leaf
       * (the §4.8 gate covers only 15 s and the intent has no freshness).
       */
      ledgeredAt: number;
    }
  >();
  /** Self-rescheduling re-drive tick for `#pendingAdmits` (null when idle). */
  #admitRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set once our OWN device was seen in a group's VERIFIED roster. */
  #enrolmentProven = false;
  /** Whether the self-enrolment alarm has already fired (latch once). */
  #enrolmentAlarmed = false;
  /** Deadline after which an unproven enrolment is reported (see below). */
  #enrolmentDeadline = 0;
  /** The single in-flight enrolment re-check tick (null when idle). */
  #enrolmentTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The lifecycle re-securing backstop (`#armResecuringDeadline`): armed by
   * the first `#toResecuring` of an episode, cancelled only by `#setState`
   * leaving `resecuring` and by `dispose` (through `#timers`). Deliberately
   * NOT a `#resecure` entry: those drive the media hold and a re-establish
   * force-clears them, which is exactly when this bound must keep running.
   */
  #resecuringDeadline: ReturnType<typeof setTimeout> | null = null;
  /** The `#toResecuring` reason the backstop was armed with (named in its loud). */
  #resecuringDeadlineReason: string | null = null;

  constructor(deps: MlsCallSessionDeps) {
    this.#deps = deps;
  }

  // ---- Public surface -------------------------------------------------------

  state(): MlsSessionState {
    return this.#state;
  }

  /** The §3.4 call mode (slice 6.5) — the 6.5 UI reads this. */
  callMode(): CallMode {
    return this.#callMode;
  }

  groupId(): string | null {
    return this.#groupId;
  }

  lastError(): unknown {
    return this.#lastError;
  }

  /** The R-1/R-2 metrics summary (§7.3) — the numeric input to the step-9
   *  proof; also logged on dispose. NOT a substitute for the T-03-at-the-remover
   *  correctness assertion (audit M3). */
  metrics(): MlsMetricsSummary {
    return this.#foldTimelines(this.#metrics.summary());
  }

  /** Fold the slice-0 join and admit timelines into a metrics summary. */
  #foldTimelines(summary: MlsMetricsSummary): MlsMetricsSummary {
    if (this.#joinTimeline) summary.joinTimeline = this.#joinTimeline.summary();
    if (this.#admitSummaries.length) {
      summary.admitTimelines = [...this.#admitSummaries];
    }
    return summary;
  }

  /**
   * Bind the Room/provider for the rotation seam (step 4). Called by `state.tsx`
   * when it constructs the session (step 6); until then the step-3 control
   * plane runs Room-free and `onLocalKeysChanged` is a no-op.
   */
  bindMedia(media: MlsMediaBinding): void {
    this.#media = media;
  }

  /**
   * Begin the control plane: register the inbound sink, enrol KeyPackages, then
   * create-or-join the call's MLS group. Safe to call once.
   */
  async start(): Promise<void> {
    if (this.#state !== "starting") return;
    // The window opens before the sink does: the drain flushed at
    // registration can already carry the resume candidate's envelopes.
    this.#startupEstablish = true;
    this.#unregisterSink = this.#deps.bridge.registerMlsSink(this.#onSink, {
      signal: this.#abort.signal,
      onRatelimited: () => {
        this.#dsRatelimited = true;
      },
    });
    this.#armNegotiatingFailsafe();
    this.#armEnrolmentAssertion();
    // Slice-0 timeline t0: enrolment is the first serial round trip of a
    // fresh join, so it sits inside the measurement rather than before it.
    const timeline = new JoinTimeline("joiner");
    this.#joinTimeline = timeline;
    timeline.stamp("start");
    if (this.#deps.resumePrefetch !== undefined) {
      // R2-m4: a resume sends no intent and needs no KeyPackage, so the
      // enrolment round trip runs beside the establish instead of ahead of
      // it. A startup that joins awaits it before its first intent, which
      // is where a rate-limited publish still fails loud, as below.
      const pending = this.#ensureKeyPackages().then(() => {
        timeline.stamp("keyPackagesPut");
      });
      pending.catch((error: unknown) => {
        console.warn(
          "[mls] KeyPackage enrolment beside a resume failed",
          error,
        );
      });
      this.#keyPackagesPending = pending;
    } else {
      try {
        await this.#ensureKeyPackages();
        timeline.stamp("keyPackagesPut");
        if (this.#terminal()) return;
      } catch (error) {
        this.#onLoud(error);
        return;
      }
    }
    // §4.1 M2: the startup establish runs INSIDE the group-action
    // single-flight. The sink is already registered above, so a live-pushed
    // envelope draining into surviving local state mid-establish could
    // schedule `#onRemovedSelf` — single-flight (plus the §4.2 generation
    // guard) keeps that from starting a second concurrent establish.
    this.#scheduleGroupAction(
      () => this.#establish(undefined, true),
      "establish",
    );
  }

  /**
   * T0d fail-safe, fail-closed (user decision 2026-09-06): if we are STILL
   * negotiating after the window with NO Delivery-Service verdict (no
   * create/join response yet — slow, rate limited, or unreachable), hold the
   * publish gate and go amber RE-SECURING so the delayed start is visible
   * (`#toResecuring` → `onStateChange` → the chip, reactively). Whatever the
   * open-group probe says: the R2-6 availability escape — "no verdict AND
   * probe says no open group ⇒ DS unreachable ⇒ release the gate, keep
   * negotiating quietly" — is WITHDRAWN. Its premise was never provable
   * from here: a slow create, a transport waiting out a 429 and a probe
   * whose own budget was spent all looked like unreachability at 5 s, and
   * each released plaintext to the SFU under NO chip (a `starting` session
   * renders as nothing) for as long as the DS took to answer.
   *
   * The hold ends one of two ways, neither of them here:
   *  - the DS answers (`#dsVerdictSeen`): create/join routes as normal and
   *    `#toActive`, the join ladder, or a loud failure takes over; or
   *  - the bounded ladder ends: the create the DS never answers is cut by
   *    the transport's per-request deadline (`MLS_REQUEST_DEADLINE_MS`,
   *    45 s, 429 waits included) and throws into the group-action catch →
   *    `#onLoud`; a joiner's unanswered intents count against its bounded
   *    broadcasts and the join ladder's terminal asserts exhaustion; the
   *    240 s `SELF_ENROLMENT_DEADLINE_MS` backstop catches a path that
   *    reaches neither. Each goes LOUD through `#latchLoud` — the
   *    NOT-ENCRYPTED chip + the Leave / Stay-unencrypted banner, where
   *    "Stay" is the user's explicit consent to plaintext.
   *
   * "ignore" is the only other outcome: a verdict exists (the routed path
   * carries its own bound and terminal), or a loud verdict is already
   * LATCHED (that path holds the gate and owns the only escape). Nothing
   * here ever calls `resumePublishing`.
   */
  #armNegotiatingFailsafe(): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#terminal() || this.#callMode.kind !== "negotiating") return;
      const input: NegotiatingFailsafeInput = {
        dsVerdictSeen: this.#dsVerdictSeen,
        probe: this.#deps.channelHasOpenGroup?.() ?? "none",
        loudLatched: this.#loudLatched,
        transportRatelimited: this.#dsRatelimited,
      };
      if (negotiatingFailsafeAction(input) === "ignore") return;
      this.#toResecuring(negotiatingFailsafeReason(input));
    }, NEGOTIATING_FAILSAFE_MS);
    this.#timers.add(timer);
  }

  // ---- Joiner self-enrolment assertion --------------------------------------

  /**
   * "Am I actually in the group?" — the JOINER-side check.
   *
   * The member that owns a group already detects the failure: its roster
   * reconcile finds a participant present in the SFU but absent from the MLS
   * roster and raises the mixed-call banner. A joiner had no equivalent, and
   * the asymmetry was silent in the dangerous direction:
   *
   *  - `#startReconcile` (which computes the non-enrolled set) is started ONLY
   *    by `#toActive`, and a joiner reaches `#toActive` ONLY via a Welcome. A
   *    join that never completes therefore never even computes the banner.
   *  - The lifecycle states that DO record the failure (`resecuring`, `failed`)
   *    reach the UI through `#deps.onStateChange`, which `state.tsx` never
   *    passes, and through `chipState`'s NON-reactive `session.state()` read,
   *    which nothing re-runs. Both are dead ends.
   *
   * So a user who let the other party start the call was shown no banner, no
   * chip and no log while media was NOT end-to-end encrypted. This assertion
   * closes that: positive proof of our own leaf in a natively-VERIFIED roster,
   * or a loud report through `#latchLoud` — the ONE failure channel `state.tsx`
   * actually observes (`onEncryptionState` → `callEncryptionLatch` →
   * `chipState({ latch })` → loud (`not_encrypted` / `cannot_verify`)).
   */
  #armEnrolmentAssertion(): void {
    this.#enrolmentDeadline = Date.now() + SELF_ENROLMENT_DEADLINE_MS;
    this.#scheduleEnrolmentCheck();
  }

  /** Single-flight: a re-establish re-arms the assertion, never stacks it. */
  #scheduleEnrolmentCheck(): void {
    if (this.#enrolmentTimer) {
      clearTimeout(this.#enrolmentTimer);
      this.#timers.delete(this.#enrolmentTimer);
      this.#enrolmentTimer = null;
    }
    if (this.#enrolmentProven || this.#enrolmentAlarmed || this.#terminal()) {
      return;
    }
    const timer = setTimeout(() => {
      this.#enrolmentTimer = null;
      this.#timers.delete(timer);
      void this.#assertSelfEnrolled(false);
    }, SELF_ENROLMENT_RECHECK_MS);
    this.#enrolmentTimer = timer;
    this.#timers.add(timer);
  }

  /**
   * Run one enrolment check. `ladderExhausted` is asserted by the callers that
   * KNOW waiting is over (join retries spent, re-establish cap reached); the
   * periodic tick passes false and lets the deadline decide.
   */
  async #assertSelfEnrolled(ladderExhausted: boolean): Promise<void> {
    if (this.#enrolmentProven || this.#enrolmentAlarmed) return;
    if (this.#state === "closed") return;

    const selfInRoster = await this.#selfInRoster();
    const verdict = enrolmentVerdict({
      selfInRoster,
      // F2: roster presence alone is NOT proof — after a reload the surviving
      // native store lists our leaf while the fresh page never joined (the
      // 08-16 silent pass). Proof needs a THIS-generation Welcome/create.
      joinedThisGeneration:
        this.#joinedGeneration === this.#establishGeneration,
      // F3: the wall-clock backstop never fires while an establish is
      // actually running — but a caller-asserted give-up (`ladderExhausted`)
      // is never deferred by it: `#joinPath` asserts exhaustion from INSIDE
      // the establish, and deferring that latch to the 240 s deadline would
      // re-create the parked-muted-behind-an-amber-chip state (§4.3/§4.4).
      // The suppression is safe because a live establish is bounded on its
      // own: every delivery-service request it awaits rides the transport's
      // per-request deadline (`MLS_REQUEST_DEADLINE_MS`), so a create or
      // intent the DS never answers throws — into the group-action catch
      // (loud) or the join loop's bounded broadcasts — instead of keeping
      // this flag up for good. (Between 2026-09-06 and that deadline the
      // flag was narrowed to `&& #dsVerdictSeen` to bound a hung first
      // create; the deadline bounds it at the transport, where it belongs.)
      establishInFlight: this.#establishInFlight,
      ladderExhausted,
      deadlineLapsed: Date.now() >= this.#enrolmentDeadline,
      // A plain voice call (feature off) and a cap-refused joiner are BOTH
      // states where having no group is correct and already reported by their
      // own path — never raise a second, wrong alarm for them.
      terminal:
        this.#terminal() ||
        this.#callMode.kind === "off" ||
        this.#callMode.kind === "call_full",
    });

    if (verdict === "enrolled") {
      if (selfInRoster) this.#enrolmentProven = true;
      return;
    }
    if (verdict === "pending") {
      this.#scheduleEnrolmentCheck();
      return;
    }

    this.#enrolmentAlarmed = true;
    const error = new Error(
      `MLS call join never completed: this device (${this.#deps.deviceId}) is ` +
        `not in the call's encryption group${
          this.#groupId ? ` (${this.#groupId})` : ""
        } — media is NOT end-to-end encrypted.`,
    );
    console.error("[mls] self-enrolment assertion failed", error);
    // Loud through the channel state.tsx observes — NOT #setState alone.
    this.#latchLoud(error);
    this.#toResecuring("self-enrolment assertion failed");
  }

  /** Whether OUR OWN device sits in `#groupId`'s natively-verified roster. */
  async #selfInRoster(): Promise<boolean> {
    const groupId = this.#groupId;
    if (!groupId) return false;
    try {
      const state = await this.#callStateClassified(groupId);
      return state.members.some(
        (m) =>
          m.user_id === this.#deps.userId &&
          m.device_id === this.#deps.deviceId,
      );
    } catch {
      // Unreadable native state is NOT proof of enrolment — fail closed and
      // let the caller treat it as still-unproven.
      return false;
    }
  }

  /**
   * Tear the session down (call end): timers, sink, and the local group.
   * There is NO self-Remove — RFC 9420/OpenMLS forbid removing one's own
   * leaf (CannotRemoveSelf); peers' SFU-departure leave-grace removal (or
   * the DS rejoin affordance, for a still-connected device) clears our
   * roster entry.
   *
   * The local group a hang-up leaves is KEPT for `LOCAL_GROUP_KEEP_MS` so a
   * quick rejoin can resume it (resume plan D1), not deleted: its native
   * downgrade grant is cleared first (R2-M1 — a kept row would keep it
   * alive for the channel's next call), then the bridge keeps it, and only
   * a keep the bridge accepted is recorded as recent (Wave-3 folds (c)). A
   * group this establish never joined (a join still waiting for its
   * Welcome, a resume not yet caught up, a create not yet routed) has
   * nothing to resume and is deleted as before. `discard: true` (sign-out)
   * deletes the group at once and clears the channel's recency record.
   */
  dispose(opts?: { discard?: boolean }): void {
    if (this.#state === "closed") return;
    // Emit the R-1/R-2 session summary (§7.3) before tearing down.
    const summary = this.#foldTimelines(this.#metrics.summary());
    // A join timeline is worth printing on its own: a solo or short call has
    // no rotations, and its bring-up cost is exactly what slice 0 measures.
    if (
      summary.rotations ||
      summary.mailbox.gapRefetches ||
      summary.joinTimeline
    ) {
      const log = summary.pass ? console.info : console.warn;
      log("[mls] call metrics summary", summary);
    }
    this.#setState("closed"); // set first so every guard short-circuits
    this.#unregisterSink?.();
    this.#unregisterSink = null;
    // Cut every in-flight call-plane request and 429 wait: a retry ladder
    // must not outlive the call it was started for.
    this.#abort.abort();

    this.#stopReconcile(); // gate off the self-rescheduling reconcile loop
    // The real end of the call, and the only correct place to forget how much
    // admit-grace each identity has spent: the ledger must survive every
    // group re-establish within a call, or a forced re-establish becomes a
    // budget reset.
    this.#admitGraceUsed.clear();
    this.#stopHeartbeat();
    this.#cancelReupgrade();
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    // LDA-n1: a Welcome currency check in a backoff wait just lost its timer.
    // Wake it, or its pump continuation never settles; it then sees the
    // closed session and acts on nothing.
    this.#welcomeCurrencyCheck?.wake?.();
    for (const timer of this.#scheduledAdmits.values())
      if (timer) clearTimeout(timer);
    this.#scheduledAdmits.clear();
    this.#welcomeWait?.resolve(false);
    this.#welcomeWait = undefined;
    this.#inbound = [];
    // Every hold timer is in `#timers`, already cleared above; drop the
    // bookkeeping so a disposed session surfaces no hold.
    this.#joinRaceHolds.clear();
    this.#joinerWindowMisses.clear();
    this.#resecure.clear();
    this.#membershipObserved.clear();
    this.#refreshMediaHold();

    const groupId = this.#groupId;
    this.#groupId = null;
    if (opts?.discard) {
      this.#deps.bridge.clearResumeRecord(this.#deps.channelId);
      if (groupId) void this.#teardownGroup(groupId);
      return;
    }
    if (!groupId) return;
    if (this.#joinedGeneration !== this.#establishGeneration) {
      void this.#teardownGroup(groupId);
      return;
    }
    void this.#deps.bridge
      .callClearDowngrade(groupId)
      .catch((error: unknown) => {
        console.warn("[mls] downgrade grant clear at hang-up failed", error);
      });
    const kept = this.#deps.bridge.keepLocalGroup(
      groupId,
      this.#deps.channelId,
      LOCAL_GROUP_KEEP_MS,
    );
    // A refused keep has already been deleted by the bridge: record nothing.
    if (kept) {
      this.#deps.bridge.touchResumeRecord(
        this.#deps.channelId,
        groupId,
        Math.max(0, this.#installEpoch),
      );
    }
  }

  async #teardownGroup(groupId: string): Promise<void> {
    // Local wipe ONLY. A self-Remove can never work — RFC 9420 / OpenMLS
    // forbid a committer removing its own leaf (CannotRemoveSelf) — so
    // call-end roster cleanup is the PEERS' job: our SFU departure arms
    // their leave-grace ghost-remove (#removeMember), and a device that
    // wiped state while STILL connected converges via the DS rejoin
    // affordance (flagged intent → members remove the stale leaf).
    await this.#safeLeave(groupId);
  }

  // ---- Enrol ----------------------------------------------------------------

  async #ensureKeyPackages(): Promise<void> {
    // Low-water replenish so admitters can claim our KeyPackage to add us.
    // Idempotent (rides the existing enrollment); a fresh device publishes its
    // first batch. Feature-off is tolerated quietly.
    let payload;
    try {
      payload = await this.#deps.bridge.mlsReplenish(
        this.#deps.userId,
        this.#serverKeyPackages,
      );
    } catch (error) {
      console.error("[mls] native KeyPackage replenish failed", error);
      return;
    }
    if (!payload) return; // above the watermark — nothing to publish

    try {
      // No MFA on any publish against an upgraded server (publish-UX plan
      // §3.1): the device-bound session + server-verified credential binding
      // is the credential, so a first E2EE call join never prompts for the
      // account password (DAVE-parity UX). The `mfa_required` arm below is a
      // LEGACY-SERVER fallback only (plan §3.3, remove after rollout) —
      // prompt for a ticket ONCE and retry. A declined / absent prompt
      // leaves us unpublished: admission then fails LOUDLY (Exhausted),
      // never a weak or plaintext admit.
      let res = await this.#deps.bridge.mlsPutKeyPackages(payload);
      if (res.kind === "mfa_required" && this.#deps.requestMfaTicket) {
        const ticket = await this.#deps.requestMfaTicket();
        if (this.#terminal()) return;
        if (ticket) {
          res = await this.#deps.bridge.mlsPutKeyPackages(payload, ticket);
        }
      }
      if (res.kind === "feature_disabled") {
        this.#toPlaintext();
        return;
      }
      if (res.kind === "ok") {
        this.#serverKeyPackages = res.body.key_package_count;
      } else {
        // mfa_required with no ticket minted (declined / no UI bound): enrol
        // stays best-effort. A joiner whose KeyPackages aren't published fails
        // admission LOUDLY (Exhausted) — the correct fail-closed signal.
        console.warn(
          "[mls] KeyPackage publish not completed (MFA ticket unavailable);",
          "admission will fail loudly until this device is provisioned",
        );
      }
    } catch (error) {
      if (this.#terminal()) return; // disposed mid-wait: the abort is ours
      // A 429 past the transport's bounded retries is NOT best-effort: the
      // DS is up and refusing us, and staying quiet here left the session
      // with no verdict, no latch and a "none" chip while the create behind
      // it waited too. Rethrow, so `start()` fails it LOUD (`#onLoud`).
      if (isRateLimited(error)) throw error;
      console.error(
        "[mls] KeyPackage publish failed (enrol best-effort)",
        error,
      );
    }
  }

  // ---- Create-or-join -------------------------------------------------------

  /**
   * Register (or, on a create-race, join) the call's MLS group. `startup` is
   * passed by `start()` alone: only that establish may resume.
   */
  async #establish(supersedes?: string, startup = false): Promise<void> {
    if (this.#terminal()) return;
    // §4.2: every establish entry point gets a fresh generation. Everything
    // scheduled by THIS establish (the join loop, the Welcome wait) captures
    // it and aborts when superseded, so a stale loop broadcasts nothing and
    // never touches the live establish's shared state.
    const generation = ++this.#establishGeneration;
    // A re-establish is a fresh join for latency purposes: its stamps start
    // over at this generation's t0 (`start()` opened the first generation's).
    if (!this.#joinTimeline) this.#joinTimeline = new JoinTimeline("joiner");
    else if (generation > 1) this.#joinTimeline.restart();
    this.#joinTimeline.stamp("start");
    this.#establishInFlight = true;
    try {
      await this.#establishWithGeneration(generation, supersedes, startup);
    } finally {
      // Only the LIVE establish clears the flag — a superseded outer
      // establish returning late must not un-suppress the F3 alarm while the
      // inner (newer) one is still running.
      if (generation === this.#establishGeneration) {
        this.#establishInFlight = false;
      }
      if (startup) {
        this.#startupEstablish = false;
        this.#loudForeignDrops.clear();
        this.#resumeForeignDrops.clear();
        // A fenced group's floor outlives the window (FAR-m2).
        for (const groupId of this.#startupAppliedEpochs.keys()) {
          if (!this.#staleKeysFence.has(groupId)) {
            this.#startupAppliedEpochs.delete(groupId);
          }
        }
      }
    }
  }

  async #establishWithGeneration(
    generation: number,
    supersedes: string | undefined,
    startup: boolean,
  ): Promise<void> {
    // The resume branch sits BEFORE `callCreate`: a resume mints no group,
    // sends no intent and no commit (resume plan D2, D6). Anything short of
    // a resume comes back here and runs today's ladder from the top.
    if (startup && this.#deps.resumePrefetch !== undefined) {
      if ((await this.#startupResume(generation)) !== "join") return;
    }
    // Native mints a local epoch-0 group + fires keys-changed(0). On a create
    // race (or a plaintext/feature-off verdict) we leave-clean this orphan.
    const created = await this.#deps.bridge.callCreate(
      this.#deps.channelId,
      this.#deps.userId,
      supersedes,
    );
    const orphanId = created.payload.group_id;
    if (this.#terminal() || generation !== this.#establishGeneration) {
      // Superseded during the mint — clean our orphan, touch nothing shared.
      await this.#safeLeave(orphanId);
      return;
    }
    // Adopt the freshly-minted group id NOW, before the arbitration round-trip
    // (step 6): callCreate ALREADY fired keys-changed(0), and that event can
    // reach `onLocalKeysChanged` before `mlsCreateGroup` resolves — without
    // #groupId set the rotation seam would drop it and our first local send-key
    // would never install (a solo creator would then never encrypt). On a
    // 409-join we re-point to the winner (resetting the rotation state so the
    // winner's first key is treated as first-key-immediate); plaintext/failed
    // clear it.
    this.#groupId = orphanId;
    const res = await this.#deps.bridge.mlsCreateGroup(created.payload);
    // 🔴 A response — ANY response, 409 included — is the verdict the T0d
    // fail-safe was written to wait for. Set it before routing, not per
    // branch: the point is that the DS answered, not what it said. An
    // unreachable DS throws instead and leaves this false, which is the case
    // the fail-safe actually exists for.
    this.#dsVerdictSeen = true;
    if (this.#terminal() || generation !== this.#establishGeneration) {
      await this.#safeLeave(orphanId);
      return;
    }
    const decision = routeCreateOrJoin(res);
    this.#joinTimeline?.stamp("createRouted");

    switch (decision.action) {
      case "created":
        // §4.1/M9 (the solo case): the server held NO open group, but this
        // channel's native store may still hold stale rows from before a
        // reload — e.g. the group the server solo-closed while we were gone.
        // Sweep them (never the orphan we just minted) so no surviving state
        // can collide with this call's envelopes.
        await this.#startupWipe(orphanId);
        this.#joinTimeline?.stamp("wipeDone");
        if (this.#terminal() || generation !== this.#establishGeneration)
          return;
        this.#joinedGeneration = generation; // our own create IS enrolment (F2)
        this.#toActive();
        // First-key install (race fix): `callCreate` already fired
        // keys-changed(0), but that event can reach `onLocalKeysChanged` BEFORE
        // `#groupId` was adopted above (during the `callCreate` await) and be
        // dropped by the group-id guard — leaving a solo creator's first local
        // send-key uninstalled (it would then never encrypt, despite E2EE being
        // requested). Now that `#groupId` is set, (re-)install epoch 0
        // explicitly; idempotent with the event when it wasn't dropped (an
        // equal-epoch re-assert is allowed).
        void this.onLocalKeysChanged(orphanId, 0);
        return;
      case "join":
        // L1: leave-cleanup our orphan epoch-0 group BEFORE joining the winner.
        await this.#safeLeave(orphanId);
        this.#groupId = null;
        this.#resetRotationState();
        // §4.1 F1: verify the T-15 channel binding BEFORE any destructive
        // step. The wipe itself is keyed on the USER-intended channel (never
        // the server-supplied group id), but a DS response that already fails
        // the binding must abort the whole establish loudly here — the same
        // check `callJoinIntent` re-runs as defense in depth.
        if (decision.dsChannelId !== this.#deps.channelId) {
          this.#onLoud(
            new Error(
              `MLS call join refused: the delivery service returned channel ` +
                `${decision.dsChannelId} for group ${decision.openGroupId}, ` +
                `but the channel being joined is ${this.#deps.channelId} ` +
                `(group↔channel binding mismatch — T-15).`,
            ),
          );
          return;
        }
        // §4.1 (core): wipe this channel's surviving local group state — the
        // reload shape — so the join below runs against a fresh store: the
        // roster read turns honest, no Welcome can collide with surviving
        // state, and native's fresh-intent gate sees a clean row. MUST run
        // before the first `callJoinIntent` writes the fresh local intent row
        // the wipe would otherwise delete.
        await this.#startupWipe(null);
        this.#joinTimeline?.stamp("wipeDone");
        if (this.#terminal() || generation !== this.#establishGeneration)
          return;
        await this.#joinPath(
          decision.openGroupId,
          decision.dsChannelId,
          generation,
        );
        return;
      case "plaintext":
        this.#groupId = null;
        await this.#safeLeave(orphanId);
        this.#toPlaintext();
        return;
      case "failed":
        this.#groupId = null;
        await this.#safeLeave(orphanId);
        this.#onLoud(new Error(decision.reason));
        return;
    }
  }

  /**
   * The §4.1 startup fresh-rejoin wipe: leave-clean every surviving LOCAL
   * group scoped to the intended channel. Existence is tested by existence
   * (the dedicated `callLocalGroups` listing, F5) — never by readability,
   * because the corrupt post-crash group is precisely the one that most needs
   * the wipe. Failure is LOUD-logged and degrades safely (M6): the
   * page-lifetime token is spent only on a fully successful wipe, the ladder
   * proceeds as today, and §4.3's honest self-enrolment check catches a
   * broken store loudly. Never burns `MAX_REESTABLISH`. A startup RESUME
   * spares the group it is adopting (`spareGroupId`); every other group of
   * the channel is wiped as before.
   */
  async #startupWipe(
    orphanGroupId: string | null,
    spareGroupId: string | null = null,
  ): Promise<void> {
    const tokens = this.#deps.startupWipeTokens ?? startupWipedChannels;
    if (tokens.has(this.#deps.channelId)) return;
    let localGroupIds: string[];
    try {
      localGroupIds = await this.#deps.bridge.callLocalGroups(
        this.#deps.channelId,
      );
    } catch (error) {
      // Older shells lack the probe op — degrade to today's ladder quietly
      // (warn once per page via the console; nothing here is destructive).
      console.warn(
        "[mls] local-group probe unavailable — startup wipe skipped",
        error,
      );
      return;
    }
    const targets = startupWipeTargets({
      localGroupIds,
      orphanGroupId,
      tokenSpent: tokens.has(this.#deps.channelId),
      spareGroupId,
    });
    if (targets.length === 0) return;
    try {
      for (const groupId of targets) {
        this.#forgetRemovedSelf(groupId);
        // FAR-m2: the ladder may re-enter this group id. Fenced before the
        // delete is awaited; an envelope of it native applies meanwhile
        // still raises the floor (`#noteStartupApplied`).
        this.#staleKeysFence.add(groupId);
        // Direct — NOT `#safeLeave` (M6: a swallowed wipe failure would spend
        // nothing but also tell nobody; this path must degrade loudly).
        await this.#deps.bridge.callLeaveCleanup(groupId);
      }
      tokens.add(this.#deps.channelId); // spent ONLY on full success
      console.warn(
        "[mls] startup fresh-rejoin: wiped surviving local call-group state",
        targets,
      );
    } catch (error) {
      console.error(
        "[mls] startup wipe FAILED — continuing on the already-member " +
          "ladder; the self-enrolment assertion reports a broken store loudly",
        error,
      );
    }
  }

  // ---- Resume (join-latency phase 2; resume plan "Session" steps 1–6) -------

  /**
   * The startup establish's resume branch. `"resumed"`: the held group was
   * adopted and caught up. `"join"`: run today's create ladder from the top;
   * every join-path precondition is already met (`#joinWithoutResume`).
   * `"stop"`: the session closed or was superseded meanwhile.
   *
   *  1. The host's prefetch, bounded by `RESUME_PREFETCH_WAIT_MS`, feeds
   *     `resumeDecision`; past the bound it reads as no prefetch.
   *  2. On `"resume"` the open-group GET is the DS verdict (D2); the startup
   *     wipe spares the candidate; the bridge stops tracking it, and it is
   *     adopted only if its delete is not already running (W2-m2); its
   *     native downgrade grant is cleared before anything can enable (W2-M3:
   *     a reload never ran `dispose`, and native outlived the page).
   *  3. The fetched commits are applied, once more from native's epoch if
   *     an envelope of the group was dropped as another group's meanwhile
   *     (FA-M1), native confirms, and the confirmed epoch's keys, our send
   *     key included, are installed before anything can go active (FA-B1,
   *     `#catchUp`).
   *  5. Caught up and installed: enrolment is proven for this generation
   *     (F2), the session goes active and recency is refreshed. From here
   *     the unchanged fail-closed path enables: `rosterConsistent`, then
   *     `#evaluateEnable`, then `#enable`.
   *  6. Anything else abandons the candidate and joins.
   *
   * Every exit other than a resume logs its cause once (FA-m3, `#noResume`,
   * `#resumeStopped`).
   *
   * No join intent, no create and no commit on this branch, ever: a resume
   * that cannot be completed is abandoned, never repaired.
   */
  async #startupResume(
    generation: number,
  ): Promise<"resumed" | "join" | "stop"> {
    const waited = await this.#awaitResumePrefetch();
    this.#joinTimeline?.stamp("prefetchDone");
    if (this.#terminal() || generation !== this.#establishGeneration) {
      this.#deps.abortResumePrefetch?.();
      return this.#resumeStopped(null);
    }
    const prefetch = "cause" in waited ? null : waited;
    const nowMs = Date.now();
    const decision = resumeDecision(
      prefetch,
      this.#deps.channelId,
      this.#startupEstablish,
      nowMs,
    );
    if (prefetch === null || decision !== "resume") {
      return this.#noResume(
        generation,
        prefetch?.groupId ?? null,
        prefetch === null
          ? "cause" in waited
            ? waited
            : { cause: "prefetch_none" }
          : resumeJoinCause(
              prefetch,
              this.#deps.channelId,
              this.#startupEstablish,
              nowMs,
            ),
      );
    }
    const groupId = prefetch.groupId;
    // The GET named this group for the chosen channel: a DS answer exactly
    // as a create's 409 is, and what the T0d fail-safe waits for (D2).
    this.#dsVerdictSeen = true;
    await this.#startupWipe(null, groupId);
    if (this.#terminal() || generation !== this.#establishGeneration) {
      this.#deps.abortResumePrefetch?.();
      return this.#resumeStopped(groupId);
    }
    // No await between the release and the adoption: once released, no
    // bridge timer can touch the group, and from the adoption on a close
    // deletes it (`dispose` keeps only a joined group).
    if (!this.#deps.bridge.releaseKeptGroup(groupId)) {
      console.warn("[mls] resume candidate is being deleted", { groupId });
      return this.#noResume(generation, groupId, {
        cause: "candidate_being_deleted",
      });
    }
    // FA-n1: the one `#groupId` change that skips `#resetGroupBuffers`, and
    // safe only here. This session has held no group before (the startup
    // establish), so the reset has no previous group's state to clear: the
    // rotation state is untouched (`onLocalKeysChanged` ignores a group that
    // is not `#groupId`), nothing staged, no admits or identity fetches of a
    // group. What the buffers do hold was gathered while no group was live
    // and must survive: `#inbound` can carry this group's queued live
    // envelopes, and `#seen` only acked foreign ULIDs.
    this.#groupId = groupId;
    this.#resumeAdopting = groupId;
    try {
      return await this.#resumeAdopt(generation, prefetch);
    } finally {
      // MFR-n2: every exit closes the adopt window, a throw included. The
      // exits keep their own resets, which run first; a throw skips them.
      this.#resumeAdopting = null;
    }
  }

  /**
   * The adopt window of `#startupResume` (steps 2–6 from the adoption on):
   * `#resumeAdopting` names the candidate throughout, and the caller's
   * `finally` clears it on every exit (MFR-n2).
   *
   * MFR-m1: a loud verdict raised inside the window wins over every miss.
   * Each miss out of it (the grant clear, the catch-up, its tail, the
   * install check) asks `#loudVeto` first and falls back only when it
   * declines, because the fallback's reset would clear the latch. The one
   * latch that does not veto is a miss's own (`ResumeMiss.ownLatch`): the
   * resume's key install raising it is that install failing, and the
   * fallback's fresh join is its recovery. The install runs under the
   * catch-up's lock, so no envelope's verdict can land inside it.
   */
  async #resumeAdopt(
    generation: number,
    prefetch: SessionResumePrefetch,
  ): Promise<"resumed" | "join" | "stop"> {
    const groupId = prefetch.groupId;
    try {
      await this.#deps.bridge.callClearDowngrade(groupId);
    } catch (error) {
      console.warn("[mls] resume: downgrade grant clear failed", error);
      const miss: ResumeMiss = { cause: "grant_clear_failed" };
      return (
        this.#loudVeto(groupId, miss) ??
        this.#noResume(generation, groupId, miss)
      );
    }
    if (this.#terminal() || generation !== this.#establishGeneration) {
      return this.#resumeStopped(groupId);
    }
    const outcome = await this.#catchUp(prefetch, generation);
    this.#joinTimeline?.stamp("catchUpDone");
    if (this.#terminal() || generation !== this.#establishGeneration) {
      return this.#resumeStopped(groupId);
    }
    if ("cause" in outcome) {
      const vetoed = outcome.ownLatch ? null : this.#loudVeto(groupId, outcome);
      return vetoed ?? this.#noResume(generation, groupId, outcome);
    }
    // MWA-n1: a clean catch-up is vetoed too, ahead of the re-secure check.
    const vetoed = this.#loudVeto(groupId, null);
    if (vetoed !== null) return vetoed;
    // LDA-n3: the drain shares this window. A DS 404 on a gap refetch of
    // the adopted group re-secures the session and asks for a fresh rejoin
    // (`#resecureAndRejoin`), which the single-flight drops while this
    // establish runs; anything else that leaves the session re-securing is
    // as unresolved. `#toActive` over it would enable a group the DS may no
    // longer list this device in: vetoed, and the join path runs.
    if (this.#state === "resecuring") {
      console.warn("[mls] resume vetoed: re-secured during the adoption", {
        groupId,
      });
      return this.#noResume(generation, groupId, {
        cause: "resecure_during_adopt",
      });
    }
    // FAR-n1: only now, the install check and the veto passed, so a
    // `resumed` stamp is a resume that happened and its time includes the
    // install.
    this.#joinTimeline?.stamp("resumed");
    const epoch = outcome.epoch;
    this.#joinedGeneration = generation; // enrolment proof, as a Welcome's
    this.#toActive();
    // The keys installed before `active`, so the reconcile their install
    // kicked was refused by `#evaluateEnable` (not active).
    if (this.#hasLocalKey && !this.#e2eeEnabled) void this.reconcileNow();
    this.#resumeForeignDrops.clear();
    this.#resumeAdopting = null;
    this.#touchResumeRecord(groupId, epoch);
    console.info("[mls] resumed the held call group", {
      groupId,
      fromEpoch: prefetch.localEpoch,
      epoch,
    });
    return "resumed";
  }

  /**
   * MWA-n1, MFR-m1: a loud verdict raised inside the adopt window, `failed`
   * (`#onLoud`) or any latch (`#latchLoud`), vetoes the resume, whether the
   * catch-up was clean or `miss` names why it was not. It stops instead of
   * falling back: `#noResume`'s fallback resets the group
   * (`#resetGroupBuffers`), and that reset clears the latch. So the session
   * stays where the verdict put it, loud with the gate held, and never
   * `#toActive`. The candidate stays adopted but not joined, so a close
   * deletes it. Null when nothing is loud: the caller goes on.
   */
  #loudVeto(groupId: string, miss: ResumeMiss | null): "stop" | null {
    if (this.#state !== "failed" && !this.#loudLatched) return null;
    const detail = { state: this.#state, miss: miss?.cause ?? null };
    console.warn("[mls] resume vetoed: went loud during the adoption", {
      groupId,
      ...detail,
    });
    return this.#resumeStopped(groupId, { cause: "loud_during_adopt", detail });
  }

  /**
   * A startup establish that falls back to the join ladder: its one cause
   * line (FA-m3; numbers and ids only, never key material), then
   * `#joinWithoutResume`.
   */
  #noResume(
    generation: number,
    candidate: string | null,
    miss: ResumeMiss,
  ): Promise<"join" | "stop"> {
    console.info("[mls] startup establish: no resume", {
      cause: miss.cause,
      candidate,
      ...miss.detail,
    });
    this.#resumeForeignDrops.clear();
    this.#resumeAdopting = null;
    return this.#joinWithoutResume(generation, candidate);
  }

  /**
   * A startup resume that ends without the join ladder: the session's close
   * or a newer establish ended it (`superseded`), or it went loud inside the
   * adopt window (`loud_during_adopt`, MWA-n1).
   */
  #resumeStopped(
    candidate: string | null,
    miss: ResumeMiss = { cause: "superseded" },
  ): "stop" {
    console.info("[mls] startup establish: no resume", {
      cause: miss.cause,
      candidate,
      ...miss.detail,
    });
    this.#resumeForeignDrops.clear();
    this.#resumeAdopting = null;
    return "stop";
  }

  /**
   * The host's prefetch, or why there is none (FA-m3): it resolved null (no
   * candidate, or the host's prefetch gave up and logged why), it rejected,
   * `RESUME_PREFETCH_WAIT_MS` passed first, or the session closed first.
   * Whatever it resolves to after that is never read: the join path aborts
   * it (W2S-n1).
   */
  async #awaitResumePrefetch(): Promise<SessionResumePrefetch | ResumeMiss> {
    const prefetch = this.#deps.resumePrefetch;
    if (prefetch === undefined) return { cause: "prefetch_none" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const bound = new Promise<ResumeMiss>((resolve) => {
      timer = setTimeout(() => {
        console.warn("[mls] resume prefetch not back in time — joining", {
          waitedMs: RESUME_PREFETCH_WAIT_MS,
        });
        resolve({
          cause: "prefetch_timeout",
          detail: { waitedMs: RESUME_PREFETCH_WAIT_MS },
        });
      }, RESUME_PREFETCH_WAIT_MS);
      this.#timers.add(timer);
      onAbort = () => resolve({ cause: "superseded" });
      this.#abort.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        prefetch.then(
          (p): SessionResumePrefetch | ResumeMiss =>
            p ?? { cause: "prefetch_none" },
          (error: unknown): ResumeMiss => {
            console.warn("[mls] resume prefetch failed", error);
            return { cause: "prefetch_failed" };
          },
        ),
        bound,
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#timers.delete(timer);
      }
      if (onAbort) this.#abort.signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Resume step 3 (audit M4, R2-m6), under the lock so no live envelope of
   * the group interleaves. Each fetched commit goes through `#consume` in
   * order; only `applied` or `duplicate` (a drained copy may have applied it
   * first) lets the next one run. Then no envelope of the group may have been
   * destroyed by a loud drop before its adoption (W1-m1), and native must
   * show this device in the group, active, at the DS's current epoch — the
   * check that catches a removal applied before the adoption, when the
   * drained `removed_self` was still "another group" and only acked. If an
   * envelope of the group took a non-terminal drop as another group's before
   * the adoption, one tail fetch from native's epoch runs first and the DS
   * epoch to confirm is the tail's (FA-M1, `#catchUpTail`). A gap refetch
   * that failed under a fetched commit stops the catch-up like any other
   * unclean result (`#consumeCatchUp`); any other throw is a failure too.
   *
   * Then, still under the lock, the confirmed epoch's keys are installed,
   * our send key included, IMMEDIATELY (FA-B1): a keys-changed push for an
   * intermediate epoch may already have installed an older send key, and
   * the explicit install would otherwise classify as the last commit's
   * Add-grace and leave that key in place, held by a member a Remove in the
   * catch-up took out. Resolves to the confirmed epoch only once that
   * install is a fact (`#installCaughtUpKeys`); the caller goes active only
   * then. `catchUpDone` is stamped before the install; `resumed` only once
   * the resume stands (`#startupResume`, FAR-n1).
   */
  async #catchUp(
    p: SessionResumePrefetch,
    generation: number,
  ): Promise<{ epoch: number } | ResumeMiss> {
    const groupId = p.groupId;
    const stale = () =>
      this.#terminal() ||
      generation !== this.#establishGeneration ||
      this.#groupId !== groupId;
    const stopped: ResumeMiss = {
      cause: "catch_up_stopped",
      detail: { stale: true },
    };
    const release = await this.#lock.acquire();
    this.#resumeCatchingUp = true;
    try {
      for (const info of p.commits) {
        if (stale()) return stopped;
        const result = await this.#consumeCatchUp(info);
        if (result !== "applied" && result !== "duplicate") {
          console.warn("[mls] resume catch-up stopped", {
            groupId,
            epoch: info.epoch,
            result,
          });
          return {
            cause: "catch_up_stopped",
            detail: { epoch: info.epoch, result },
          };
        }
      }
      if (stale()) return stopped;
      if (this.#loudForeignDrops.has(groupId)) {
        console.warn(
          "[mls] resume vetoed: a loud drop destroyed an envelope of the group",
          { groupId },
        );
        return { cause: "loud_foreign_drop" };
      }
      let confirmed = p.currentEpoch;
      if (this.#resumeForeignDrops.has(groupId)) {
        const tail = await this.#catchUpTail(p, stale);
        if ("cause" in tail) return tail;
        confirmed = tail.epoch;
      }
      const state = await this.#callStateClassified(groupId);
      const selfPresent = state.members.some(
        (m) =>
          m.user_id === this.#deps.userId &&
          m.device_id === this.#deps.deviceId,
      );
      if (
        !selfPresent ||
        state.epoch !== confirmed ||
        state.state !== "active"
      ) {
        console.warn("[mls] resume catch-up not confirmed by native state", {
          groupId,
          selfPresent,
          epoch: state.epoch,
          dsEpoch: confirmed,
          state: state.state,
        });
        return {
          cause: "native_unconfirmed",
          detail: {
            selfPresent,
            epoch: state.epoch,
            dsEpoch: confirmed,
            state: state.state,
          },
        };
      }
      if (stale()) return stopped;
      this.#joinTimeline?.stamp("catchUpDone");
      const latchedBefore = this.#loudLatched;
      const installed = await this.#installCaughtUpKeys(groupId, confirmed);
      if (stale()) return stopped;
      if (!installed) {
        console.warn("[mls] resume: the caught-up keys did not install", {
          groupId,
          epoch: confirmed,
          installEpoch: this.#installEpoch,
          ownSendKeyEpoch: this.#ownSendKeyEpoch,
        });
        return {
          cause: "install_check_failed",
          detail: {
            epoch: confirmed,
            installEpoch: this.#installEpoch,
            ownSendKeyEpoch: this.#ownSendKeyEpoch,
          },
          ownLatch: !latchedBefore && this.#loudLatched,
        };
      }
      return { epoch: confirmed };
    } catch (error) {
      console.warn("[mls] resume catch-up failed", error);
      return { cause: "catch_up_threw" };
    } finally {
      this.#resumeCatchingUp = false;
      release();
    }
  }

  /**
   * One fetched commit of a resume catch-up (`#catchUp`, `#catchUpTail`),
   * through `#consume`. A gap refetch that failed under it is a RESULT,
   * `gap_refetch_failed`, never counted clean: `#gapRefetchFailed` rethrows
   * a synthetic's failure to its inline caller, and this caller turns it
   * into the stop the catch-up's rules already make of every result but
   * `applied` and `duplicate` (LDA-n3). Any other throw propagates.
   */
  async #consumeCatchUp(
    info: MlsCommitInfo,
  ): Promise<ConsumeResult | "gap_refetch_failed"> {
    const failures = this.#gapRefetchFailures;
    try {
      return await this.#consume(this.#synthEnvelope(info));
    } catch (error) {
      if (this.#gapRefetchFailures === failures) throw error;
      console.warn("[mls] resume catch-up: a gap refetch failed", error);
      return "gap_refetch_failed";
    }
  }

  /**
   * FA-M1: the tail of a resume catch-up, run under `#catchUp`'s lock when
   * an envelope of the candidate took a non-terminal foreign drop before the
   * adoption. Such a commit is not in the prefetch when it landed after the
   * GET, and it is never redelivered before a reconnect, so without this the
   * seat would go active an epoch behind the DS. ONE fetch from native's
   * epoch, held to the rules the prefetch's own commits were (lag within
   * `RESUME_MAX_LAG` of the held epoch, exactly the missing epochs in order,
   * none of them ours), then applied through the same `#consume` path.
   * Resolves to the tail's `current_epoch`, which native must then show.
   * Any failure falls back to the join: never active behind.
   */
  async #catchUpTail(
    p: SessionResumePrefetch,
    stale: () => boolean,
  ): Promise<{ epoch: number } | ResumeMiss> {
    const groupId = p.groupId;
    const failed = (
      reason: string,
      numbers: Record<string, number> = {},
    ): ResumeMiss => {
      console.warn("[mls] resume tail fetch failed", {
        groupId,
        reason,
        ...numbers,
      });
      return { cause: "tail_failed", detail: { reason, ...numbers } };
    };
    const stopped: ResumeMiss = {
      cause: "catch_up_stopped",
      detail: { stale: true },
    };
    let from: number;
    let res: Awaited<ReturnType<E2EEBridge["mlsFetchCommits"]>>;
    try {
      from = (await this.#callStateClassified(groupId)).epoch;
      if (stale()) return stopped;
      res = await this.#deps.bridge.mlsFetchCommits(groupId, from + 1);
    } catch (error) {
      console.warn("[mls] resume tail fetch threw", error);
      return { cause: "tail_failed", detail: { reason: "threw" } };
    }
    if (stale()) return stopped;
    if (res.kind !== "ok") return failed(res.kind, { from });
    const { commits, current_epoch: current } = res.body;
    const lag = current - from;
    if (!(lag >= 0 && current - p.localEpoch < RESUME_MAX_LAG)) {
      return failed("lag", { from, current });
    }
    if (
      commits.length !== lag ||
      commits.some((c, i) => c.epoch !== from + 1 + i)
    ) {
      return failed("short", { from, current, fetched: commits.length });
    }
    if (
      commits.some(
        (c) =>
          c.committer.user_id === this.#deps.userId &&
          c.committer.device_id === this.#deps.deviceId,
      )
    ) {
      return failed("own_commit", { from, current });
    }
    for (const info of commits) {
      const result = await this.#consumeCatchUp(info);
      if (stale()) return stopped;
      if (result !== "applied" && result !== "duplicate") {
        return failed(
          result === "gap_refetch_failed" ? result : "not_applied",
          { from, current, epoch: info.epoch },
        );
      }
    }
    console.info("[mls] resume tail applied", {
      groupId,
      from,
      epoch: current,
    });
    return { epoch: current };
  }

  /**
   * The join path of a startup establish that does not resume, in the
   * binding order (Wave-3 folds), all before the ladder's first request:
   *  (1) the prefetch is aborted, synchronously and first: a claim handed
   *      back after the discard below would re-arm a timer that can delete
   *      the group the join re-enters, and nothing it resolves to is read;
   *  (2) step 6, when there was a candidate: the bridge stops tracking it,
   *      the session lets go of it through the group reset (the wave-1.5 map
   *      invariant), and its recency record is cleared and its delete marked
   *      in flight before the delete is awaited — never an intent before
   *      that delete completes;
   *  (3) the channel's kept groups are discarded: a null prefetch can still
   *      leave one on disk (W2-m1);
   *  (4) KeyPackage enrolment, when it ran beside the resume.
   * (2) and (3) are bounded, and go LOUD past the bound or on a failed
   * delete, never into the ladder (`KEPT_DISCARD_WAIT_MS`).
   */
  async #joinWithoutResume(
    generation: number,
    candidate: string | null,
  ): Promise<"join" | "stop"> {
    this.#deps.abortResumePrefetch?.();
    const live = () =>
      !this.#terminal() && generation === this.#establishGeneration;
    if (candidate !== null) {
      this.#deps.bridge.releaseKeptGroup(candidate);
      if (this.#groupId === candidate) {
        this.#groupId = null;
        this.#resetGroupBuffers();
      }
      this.#deps.bridge.clearResumeRecord(this.#deps.channelId);
      this.#forgetRemovedSelf(candidate);
      await this.#awaitJoinPathDelete(
        this.#deps.bridge.callLeaveCleanup(candidate),
        `the resume candidate ${candidate}`,
      );
      this.#forgetRemovedSelf(candidate);
      if (this.#pendingIdentityFetch === candidate) {
        this.#pendingIdentityFetch = null;
        this.#parkedDuringFetch = [];
        this.#identityFetchGen++;
      }
      if (!live()) return "stop";
    }
    // FA-S2 / FAR-m2: after the reset (which zeroes `#installEpoch`), every
    // group this page applied commits to is fenced, so no old incarnation's
    // in-flight keys-changed reaches a new one: the candidate deleted above
    // and the channel's kept groups the discard deletes, whose ids only the
    // bridge knows. None is live here, and no floor is frozen here.
    for (const groupId of this.#startupAppliedEpochs.keys()) {
      this.#staleKeysFence.add(groupId);
    }
    await this.#awaitJoinPathDelete(
      this.#deps.bridge.discardKeptForChannel(this.#deps.channelId),
      "the channel's kept local groups",
    );
    if (!live()) return "stop";
    if (this.#keyPackagesPending) await this.#keyPackagesPending;
    return live() ? "join" : "stop";
  }

  /** A delete the join path must see finish first: bounded, LOUD otherwise. */
  async #awaitJoinPathDelete(
    pending: Promise<void>,
    what: string,
  ): Promise<void> {
    try {
      await this.#withTimeout(pending, KEPT_DISCARD_WAIT_MS);
    } catch (error) {
      console.error("[mls] join path: a local delete did not finish", {
        what,
        error,
      });
      throw new Error(
        `MLS call join refused: deleting ${what} did not finish — joining ` +
          `now could re-enter a group whose local delete is still running.`,
      );
    }
  }

  /**
   * Whether `generation`'s join already completed. Sound as a stop condition
   * because `#joinedGeneration` is written only by a natively processed
   * Welcome for the live group (`#onEpochAdvanced`), by our own DS-`Created`
   * group, or by a startup resume as it goes active. A Welcome processed
   * inside the resume's adopt window writes nothing (MWA-m1).
   */
  #joinedIn(generation: number): boolean {
    return this.#joinedGeneration === generation;
  }

  /**
   * The join ladder recognising its own success. A Welcome adopted while the
   * ladder sits in an await (signing or broadcasting an intent) resolves no
   * wait — `welcomeVerdict` resolves only an INSTALLED one — so without this
   * check the loop kept broadcasting intents AS A MEMBER and, once its
   * retries ran out, ended in `join timed out after retries`: amber with no
   * owner, because `#assertSelfEnrolled` then found enrolment proven and
   * latched nothing. Returns true (and logs) when the ladder must stop: no
   * broadcast, no re-securing, no enrolment assertion, no verdict.
   */
  #ladderJoined(generation: number, at: string): boolean {
    if (!this.#joinedIn(generation)) return false;
    console.info(
      "[mls] join ladder: joined in generation",
      generation,
      "— no further intents",
      { at },
    );
    return true;
  }

  async #joinPath(
    groupId: string,
    dsChannelId: string,
    generation: number,
  ): Promise<void> {
    // Accept this group's inbound envelopes while we wait for the Welcome.
    this.#groupId = groupId;

    // Audit H2/H3: pin the current SFU roster's device identities up-front so
    // the admitter's (and any existing member's) leaf passes
    // verify_leaf_credential on the FIRST Welcome pass — instead of a
    // reject → reconcile → reprocess round-trip and a retry-window key gap.
    try {
      await this.#reconcileRoster();
    } catch (error) {
      // The pre-pin is an optimization, not the gate. A listing that did not
      // arrive (a 429 past the transport's bounded retries, offline) leaves
      // the Welcome's own leaf verification to re-drive the reconcile through
      // `fetch_identity`, and the bounded join ladder below still ends loud
      // if the pin never lands. Never plaintext; not loud on its own.
      console.warn(
        "[mls] pre-join roster pin skipped — listing unavailable",
        error,
      );
    }
    this.#joinTimeline?.stamp("reconcileDone");

    for (let attempt = 0; attempt <= MAX_JOINER_RETRIES; attempt++) {
      // §4.2: a superseded join loop broadcasts NOTHING — every re-broadcast
      // it made would re-trigger a peer's rejoin serve against the leaf the
      // LIVE loop is re-adding (the §1.5 oscillation).
      if (this.#terminal() || generation !== this.#establishGeneration) return;
      // Joined during the previous Welcome wait's timer, or before the first
      // broadcast: nothing is left to ask for.
      if (this.#ladderJoined(generation, "loop head")) return;

      // The T-15 guard lives in callJoinIntent: it refuses (throws) unless the
      // DS-asserted channel equals the channel the user chose, and signs the
      // user-intended channel — never a server echo.
      let intent;
      try {
        intent = await this.#deps.bridge.callJoinIntent({
          groupId,
          intendedChannelId: this.#deps.channelId,
          dsResponseChannelId: dsChannelId,
          userId: this.#deps.userId,
        });
      } catch (error) {
        // A member's failed intent signing is moot — never a false red.
        if (this.#ladderJoined(generation, "intent signing threw")) return;
        this.#onLoud(error); // T-15 mismatch or native error — loud, never plaintext
        return;
      }
      // Joined while the intent was being signed: broadcast nothing.
      if (this.#ladderJoined(generation, "intent signed")) return;

      let res: MlsHttpResult<void> | undefined;
      try {
        res = await this.#deps.bridge.mlsJoinIntent(groupId, intent);
      } catch (error) {
        // A transient network error on the broadcast is not terminal, and the
        // Welcome we need may already be in flight — fall through to the wait
        // instead of throwing. (NOT because "the server 400s an already-member
        // device": it never does — a same-device member intent fans out
        // flagged `rejoin`; the only 400s are another device of the same
        // user, slowmode, or a bad signature — `join_intent.rs`, pinned by
        // the DS tests.) The bounded attempt loop (→ loud RE-SECURING below)
        // is the backstop; never plaintext.
        console.warn(
          "[mls] join intent broadcast failed — awaiting Welcome",
          error,
        );
      }
      // Joined while the broadcast was in flight: whatever the DS answered is
      // moot for a member, and acting on it would false-red (a 400 or
      // slowmode), tear down the group just joined (`not_found`), refuse a
      // member (`call_full`) or drop to plaintext (`feature_disabled` —
      // ignoring it keeps the call encrypted, which fails closed).
      if (this.#ladderJoined(generation, "intent answered")) return;
      if (res !== undefined) {
        if (res.kind === "feature_disabled") {
          this.#toPlaintext();
          return;
        }
        if (res.kind === "not_found") {
          // The DS closed the group (solo-stale rejoin close, plan §3.1, or
          // the call's group ended). Re-establish: routeCreateOrJoin either
          // CREATES fresh — the solo-stale recovery — or conflicts onto the
          // successor. Direct #rejoinFresh (bounded by MAX_REESTABLISH): a
          // re-establish already runs inside the single-flight group action,
          // where a nested #scheduleReestablish would be dropped.
          await this.#rejoinFresh("group closed during join");
          return;
        }
        if (res.kind === "call_full") {
          // A3 (6.5): the roster is at the ceiling and we are a NEW joiner —
          // the call stays E2EE and we are refused. Terminal `call_full`
          // mode + auto-leave the SFU (a lingering refused joiner would be
          // non-enrolled and trip everyone's downgrade banner).
          this.#onCallFull();
          return;
        }
        if (res.kind !== "ok") {
          this.#onLoud(new Error("join intent rejected"));
          return;
        }
        this.#joinTimeline?.stamp("intentAccepted");
      }

      // The admitter's winning Add fans a Welcome to us; the drain processes it
      // and resolves this wait via #onEpochAdvanced(welcome_joined).
      const welcomed = await this.#waitForWelcome(JOINER_RETRY_MS, generation);
      if (welcomed) return;
    }
    if (generation !== this.#establishGeneration) return; // superseded — not ours to report
    // Joined during the last attempt: the ladder succeeded, it did not run out.
    if (this.#ladderJoined(generation, "retries spent")) return;

    // Retries exhausted — loud RE-SECURING, never plaintext (§1.4). The
    // ladder is now definitively spent, so run the self-enrolment assertion
    // immediately rather than waiting out the backstop deadline: this is the
    // precise moment we know the join did not happen.
    this.#toResecuring("join timed out after retries");
    await this.#assertSelfEnrolled(true);
  }

  #waitForWelcome(timeoutMs: number, generation: number): Promise<boolean> {
    // §4.2: only the live generation's join loop may install a wait, and the
    // installed wait carries its generation so a Welcome can never resolve a
    // superseded loop (see `welcomeVerdict`).
    if (generation !== this.#establishGeneration) {
      return Promise.resolve(false);
    }
    // Release any superseded wait (false → its loop re-checks its generation
    // and exits) rather than stranding its suspended frame forever.
    this.#welcomeWait?.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        if (this.#welcomeWait?.generation === generation) {
          this.#welcomeWait = undefined;
          resolve(false);
        }
      }, timeoutMs);
      this.#timers.add(timer);
      this.#welcomeWait = {
        generation,
        resolve: (joined) => {
          clearTimeout(timer);
          this.#timers.delete(timer);
          this.#welcomeWait = undefined;
          resolve(joined);
        },
      };
    });
  }

  /**
   * Proactively verify the current SFU roster's device identities (audit
   * H2/H3): reconcile each distinct participant user-id's signed device listing
   * so their MLS leaves pass `verify_leaf_credential` on the first Welcome /
   * commit pass. Used by the joiner before waiting for the Welcome, and by
   * every member on a join request before admit / before the Add fans out. Our
   * own leaf is self-authority (`verify_own_leaf`), so self is skipped.
   * Fail-closed: a user we can't verify has its leaf refused later.
   */
  async #reconcileRoster(
    extra: { userId: string; deviceId: string }[] = [],
  ): Promise<void> {
    const byUser = new Map<string, Set<string>>();
    const add = (userId: string, deviceId?: string) => {
      if (!userId || userId === this.#deps.userId) return;
      const devices = byUser.get(userId) ?? new Set<string>();
      if (deviceId) devices.add(deviceId);
      byUser.set(userId, devices);
    };

    for (const entry of extra) add(entry.userId, entry.deviceId);
    // SFU identities are `user:device`. The device half used to be dropped
    // here; it is what lets the pin be scoped to the devices actually in
    // this call rather than everything the server lists for that user.
    for (const identity of this.#media?.sfuParticipants() ?? []) {
      const [userId, deviceId] = identity.split(":");
      add(userId, deviceId);
    }

    // The SFU roster is NOT the group roster, and acceptance is whole-roster:
    // one unpinned leaf makes the whole verify fail. A leaf whose SFU
    // connection dropped lingers in the group for up to the ghost-divergence
    // window, and a member LiveKit has not surfaced yet is missing from the
    // SFU set entirely — either is enough to make a Welcome unprocessable.
    // These claims are unverified by construction and are used ONLY to decide
    // which signed listings to fetch; the pin itself is separately gated.
    if (this.#groupId) {
      try {
        for (const identity of await this.#deps.bridge.callRosterIdentities(
          this.#groupId,
        )) {
          const [userId, deviceId] = identity.split(":");
          add(userId, deviceId);
        }
      } catch {
        // No group yet (joiner before its Welcome) or unreadable — the SFU
        // set still covers the common case. Fail open here is safe: this
        // only ever WIDENS the set of listings we reconcile.
      }
    }

    if (!byUser.size) return;
    await this.#deps.bridge.reconcileCallRoster(
      [...byUser].map(([userId, deviceIds]) => ({
        userId,
        deviceIds: [...deviceIds],
      })),
    );
  }

  // ---- Admit scheduler (existing member admitting a joiner) -----------------

  async #onJoinRequest(
    request: MlsJoinRequest,
    rejoin: boolean,
  ): Promise<void> {
    // Classify FIRST (the policy is pure and needs no session state): our own
    // fan-out echo must never enter the retry ledger below, and a rejoin serve
    // has its own path. Only a real `schedule_admit` is ledgered.
    const action = joinRequestAction({
      rejoin,
      isSelf: request.user_id === this.#deps.userId,
    });
    if (action === "ignore") return;

    const key = `${request.user_id}:${request.device_id}`;
    this.#admitTimeline(key).stamp("joinRequestSeen");
    // The joiner is observably still enrolling — keep its admit-grace open
    // (bounded; see #refreshAdmitGrace) so the roster reconcile does not
    // declare it mixed while this very admit is in flight.
    this.#refreshAdmitGrace(key);

    // These two used to drop the request outright. Both are transient — the
    // session may still be establishing, or a re-establish may be swapping the
    // group underneath us — and the joiner's own retries expire long before a
    // slow ladder finishes, so route them through the retry ledger instead.
    // Ledger a rejoin's early aborts under the `rejoin:` namespace so the
    // re-drive serves it as a rejoin: re-driven as a normal admit it found the
    // STALE leaf, stamped `#recentAdds`, and the §4.8 gate then refused the
    // device's real rejoin intent for 15 s.
    const ledgerKey = action === "serve_rejoin" ? `rejoin:${key}` : key;
    if (this.#state !== "active") {
      return this.#abortAdmit(ledgerKey, request, "not_active");
    }
    if (request.group_id !== this.#groupId) {
      return this.#abortAdmit(ledgerKey, request, "other_group");
    }

    if (action === "serve_rejoin") return this.#serveRejoin(request);

    if (this.#scheduledAdmits.has(key)) return; // already scheduled
    // D11 (6.4 gate LOW-1): RESERVE the dedup key BEFORE the awaits (mirrors
    // #serveRejoin) so a duplicate join request arriving during the reconcile
    // round-trip is deduped — otherwise both pass the .has() guard and schedule
    // two reconciles + two admit timers (wasted KeyPackage claim). Cleared on
    // every early-return below and replaced with the real timer when scheduled.
    this.#scheduledAdmits.set(key, null);

    // Audit H3: verify the joiner's signed device listing BEFORE admit and
    // before the Add commit fans out, so this member accepts the joiner's leaf
    // instead of failing loud (admitter) / poisoning (existing member). Wrap
    // so a rejected reconcile doesn't ORPHAN the reserved key (audit final LOW).
    // A listing that did not arrive now THROWS (it used to be swallowed, and
    // the admit went on to spend a claim against a pin it did not hold):
    // ledger it, and let the re-drive fetch it in the next window.
    try {
      await this.#reconcileRoster([
        { userId: request.user_id, deviceId: request.device_id },
      ]);
    } catch (error) {
      return this.#abortAdmit(key, request, "listing_unavailable", error);
    }
    this.#admitTimelineFor(request)?.stamp("reconcileDone");
    if (this.#state !== "active") {
      return this.#abortAdmit(key, request, "not_active");
    }
    if (request.group_id !== this.#groupId) {
      return this.#abortAdmit(key, request, "other_group");
    }

    // Stagger by our leaf index (roster order): the low leaf admits first, the
    // higher leaves are liveness failover if it's wedged. Correctness never
    // depends on the heuristic — DS arbitration is total.
    let leaf: number;
    try {
      const state = await this.#callStateClassified(this.#groupId);
      leaf = state.members.findIndex(
        (m) =>
          m.user_id === this.#deps.userId &&
          m.device_id === this.#deps.deviceId,
      );
    } catch (error) {
      return this.#abortAdmit(key, request, "state_unavailable", error);
    }
    if (leaf < 0) {
      // We are not in this group's roster, so we cannot issue an Add. Retryable
      // (a Welcome may still be in flight) — never a silent drop.
      return this.#abortAdmit(key, request, "not_a_member");
    }

    const timer = setTimeout(() => {
      this.#scheduledAdmits.delete(key);
      this.#timers.delete(timer);
      this.#admitTimelineFor(request)?.stamp("staggerFired");
      void this.#tryAdmit(request);
    }, leafStaggerDelayMs(leaf));
    this.#scheduledAdmits.set(key, timer);
    this.#timers.add(timer);
  }

  /**
   * Record why one admit attempt stopped, and re-drive it if it can still
   * succeed.
   *
   * Every exit on this path used to be a bare `return`: no log, no retry, no
   * state change. That is how a call sat at epoch 0 with a pending join intent
   * for an hour while both clients believed the group was fine. The joiner
   * stops re-broadcasting after ~40 s, so a transient abort past that window
   * can only be recovered from HERE.
   */
  #abortAdmit(
    key: string,
    request: MlsJoinRequest,
    abort: AdmitAbort,
    error?: unknown,
  ): void {
    this.#scheduledAdmits.delete(key);
    // A claim or listing cut by `dispose()` lands here as a thrown request;
    // the call is over, so there is nothing to ledger or re-drive.
    if (this.#state === "closed") return;

    if (!admitAbortIsRetryable(abort)) {
      this.#pendingAdmits.delete(key);
      // Slice 0: `already_member` is this attempt's terminal end — a racing
      // admitter's Add carried the joiner in, so no won Add of ours will ever
      // close its timeline. Retire it here, or the recorder's first-wins t0
      // makes this device's NEXT join request report a row spanning both.
      if (abort === "already_member") {
        this.#admitTimelines.delete(`${request.user_id}:${request.device_id}`);
      }
      if (!admitAbortIsBenign(abort)) {
        console.warn(
          `[mls] admit of ${key} abandoned (${abort}) — that participant is ` +
            `NOT in the encryption group`,
          error,
        );
      }
      return;
    }

    const entry = this.#pendingAdmits.get(key) ?? {
      request,
      attempts: 0,
      // The dedup key namespace IS the flag (`#serveRejoin` reserves `rejoin:`,
      // and `#onJoinRequest` ledgers a rejoin's early aborts under it too).
      rejoin: key.startsWith("rejoin:"),
      ledgeredAt: Date.now(),
    };
    entry.request = request; // freshest intent wins (a re-broadcast supersedes)
    entry.attempts++;
    if (entry.attempts > MAX_ADMIT_RETRIES) {
      this.#pendingAdmits.delete(key);
      console.error(
        `[mls] admit of ${key} gave up after ${MAX_ADMIT_RETRIES} attempts ` +
          `(last: ${abort}) — that participant is NOT in the encryption group`,
        error,
      );
      // No downgrade is raised here: the roster reconcile already reports this
      // peer as non-enrolled every tick, which is the honest, live signal.
      return;
    }

    this.#pendingAdmits.set(key, entry);
    console.warn(
      `[mls] admit of ${key} aborted (${abort}), retry ` +
        `${entry.attempts}/${MAX_ADMIT_RETRIES} in ${ADMIT_RETRY_MS}ms`,
      error,
    );
    this.#scheduleAdmitRedrive();
  }

  /** Single-flight tick that re-drives every pending admit. */
  #scheduleAdmitRedrive(): void {
    if (this.#admitRetryTimer || this.#terminal()) return;
    const timer = setTimeout(() => {
      this.#admitRetryTimer = null;
      this.#timers.delete(timer);
      if (this.#terminal()) return;
      // The ledger is NOT cleared here: an entry survives until the admit
      // completes (`#tryAdmit` deletes it) or the cap is hit, so `attempts`
      // keeps counting across re-drives and the bound is real. A re-drive that
      // aborts again lands back in `#abortAdmit`, which schedules the next tick.
      for (const [key, entry] of [...this.#pendingAdmits]) {
        // A ledgered rejoin serve for a device this group has EVER observed
        // added is retired, not re-driven: the serve it asked for either
        // completed (the Add is that observation) or the intent is a late or
        // replayed one that postdates the Add — and past the 15 s §4.8 window
        // a re-drive would remove the LIVE leaf (intents carry no freshness).
        // A device that genuinely wiped again re-broadcasts every 10 s and is
        // served directly, never through this ledger.
        if (entry.rejoin) {
          const device = `${entry.request.user_id}:${entry.request.device_id}`;
          if (this.#recentAdds.has(device)) {
            this.#pendingAdmits.delete(key);
            continue;
          }
        }
        void this.#onJoinRequest(entry.request, entry.rejoin);
      }
    }, ADMIT_RETRY_MS);
    this.#admitRetryTimer = timer;
    this.#timers.add(timer);
  }

  /**
   * Serve a REJOIN (rejoin-affordance plan §3.4): the requesting device is
   * already a group member but wiped its local state (rejoin-fresh) — it can
   * never remove itself (CannotRemoveSelf), so a verifying member removes
   * the stale leaf; the device's next normal intent then rides the unchanged
   * admit path. No Add is staged here.
   */
  async #serveRejoin(request: MlsJoinRequest): Promise<void> {
    // Distinct key namespace so this timer can never collide with (or block)
    // the SAME device's subsequent normal admit. Reserved BEFORE the awaits.
    const key = `rejoin:${request.user_id}:${request.device_id}`;
    if (this.#scheduledAdmits.has(key)) return;
    this.#scheduledAdmits.set(key, null);

    // Pin-then-verify (audit H3 analog): an unpinned-but-honest rejoiner
    // verifies after a reconcile; a forged relay never does. NEVER stage a
    // Remove on the server relay alone. Wrap the reconcile so a rejected IPC
    // round-trip doesn't ORPHAN the reserved key (audit final LOW).
    // Both failures used to drop the key and return with no ledger, no retry
    // and no log — so one transient listing fetch meant the stale leaf was
    // never removed and the rejoining device could NEVER re-enter the group,
    // silently and permanently. Both are retryable, and they are distinct: a
    // reconcile can fail for network reasons, whereas an intent that will not
    // verify may simply be missing the pin the reconcile just created.
    try {
      await this.#reconcileRoster([
        { userId: request.user_id, deviceId: request.device_id },
      ]);
    } catch (error) {
      return this.#abortAdmit(key, request, "listing_unavailable", error);
    }
    this.#admitTimelineFor(request)?.stamp("reconcileDone");
    try {
      await this.#deps.bridge.callVerifyJoinIntent(request);
    } catch (error) {
      // Fail closed — we still refuse to serve THIS attempt — but ledger it
      // so a later attempt can succeed once the identity is pinned.
      return this.#abortAdmit(key, request, "leaf_unverifiable", error);
    }
    if (this.#state !== "active" || request.group_id !== this.#groupId) {
      this.#retireRejoinServe(key);
      return;
    }

    // §4.8 (prerequisite, F4): refuse to serve a rejoin intent for a leaf we
    // watched being (re-)added moments ago — such an intent predates the Add
    // that satisfied it (a stale re-broadcast or a replay), and serving it
    // removes a freshly re-added LIVE member. Repeated, that manufactures
    // the victim's re-establish exhaustion → the loud "Stay unencrypted"
    // pressure this gate exists to close. A device that genuinely wiped
    // again keeps re-broadcasting and is served past the window.
    if (
      rejoinServeAction({
        addedAtMs:
          this.#recentAdds.get(`${request.user_id}:${request.device_id}`) ??
          null,
        nowMs: Date.now(),
      }) === "refuse_recent_add"
    ) {
      console.warn(
        `[mls] refusing a rejoin serve for a freshly added leaf: ` +
          `${request.user_id}:${request.device_id}`,
      );
      this.#retireRejoinServe(key);
      return;
    }

    // Stale leaf still present? Another member's Remove may already have
    // won (idempotence — the roster check discriminates perfectly). Also
    // derive our leaf index for the same liveness stagger admits use.
    // The epoch that showed the stale leaf present anchors the serve: a
    // Remove of it at any LATER epoch means the leaf found at fire time is
    // a re-added, fresh one (`#removeStaleLeaf`). The establish generation
    // anchors it too, read here, in the same turn as the live-group check
    // above: a re-establish, even into the same group id, clears the facts
    // that epoch is compared against, so a serve outliving one must refuse.
    let leaf: number;
    let scheduledAtEpoch: number;
    const scheduledGeneration = this.#establishGeneration;
    try {
      const state = await this.#callStateClassified(this.#groupId);
      if (this.#serveOutlivedRead(request, scheduledGeneration)) return;
      if (
        !state.members.some(
          (m) =>
            m.user_id === request.user_id && m.device_id === request.device_id,
        )
      ) {
        this.#retireRejoinServe(key);
        return; // already served
      }
      scheduledAtEpoch = state.epoch;
      leaf = state.members.findIndex(
        (m) =>
          m.user_id === this.#deps.userId &&
          m.device_id === this.#deps.deviceId,
      );
    } catch {
      if (this.#serveOutlivedRead(request, scheduledGeneration)) return;
      this.#retireRejoinServe(key);
      return;
    }
    if (leaf < 0) {
      this.#retireRejoinServe(key);
      return; // we are not a member of this group
    }

    // The serve is now owned by the stagger timer: retire any re-drive ledger
    // entry for it, or a later tick (scheduled by ANY other abort) would serve
    // this same intent again after the device has been re-added — and remove
    // a live leaf (the §4.8 gate covers 15 s; the intent has no freshness).
    this.#pendingAdmits.delete(key);
    const timer = setTimeout(() => {
      this.#scheduledAdmits.delete(key);
      this.#timers.delete(timer);
      this.#admitTimelineFor(request)?.stamp("staggerFired");
      void this.#removeStaleLeaf(
        request,
        scheduledAtEpoch,
        scheduledGeneration,
      );
    }, leafStaggerDelayMs(leaf));
    this.#scheduledAdmits.set(key, timer);
    this.#timers.add(timer);
  }

  /**
   * W15R-m1: whether a rejoin serve's schedule-time roster read straddled a
   * re-establish or a group change. Every such change ran
   * `#resetGroupBuffers`, which already dropped this serve's reserved key
   * with the old group's maps; the maps now belong to the live group, where
   * the same key can name a newer serve's reservation or ledger entry. So the
   * serve ends here and touches neither `#scheduledAdmits` nor the ledger —
   * neither to retire itself nor to schedule a timer against a roster read
   * of a group it no longer serves.
   */
  #serveOutlivedRead(
    request: MlsJoinRequest,
    scheduledGeneration: number,
  ): boolean {
    if (
      scheduledGeneration === this.#establishGeneration &&
      request.group_id === this.#groupId
    ) {
      return false;
    }
    console.info("[mls] rejoin serve outlived its group during the read", {
      target: `${request.user_id}:${request.device_id}`,
      group: request.group_id,
      liveGroup: this.#groupId,
      scheduledGeneration,
      liveGeneration: this.#establishGeneration,
    });
    return true;
  }

  /** A rejoin serve reached a terminal exit: drop its dedup key AND its ledger entry. */
  #retireRejoinServe(key: string): void {
    this.#scheduledAdmits.delete(key);
    this.#pendingAdmits.delete(key);
  }

  /** The admit timeline for `user:device`, opened on its first join request. */
  #admitTimeline(key: string): JoinTimeline {
    let timeline = this.#admitTimelines.get(key);
    if (!timeline) {
      timeline = new JoinTimeline("admitter");
      this.#admitTimelines.set(key, timeline);
    }
    return timeline;
  }

  /** The open admit timeline for the device behind `request`, if any. */
  #admitTimelineFor(request: MlsJoinRequest): JoinTimeline | undefined {
    return this.#admitTimelines.get(`${request.user_id}:${request.device_id}`);
  }

  /**
   * Our commit for `key`'s join won: stamp its admit timeline and, once the
   * Add itself is in, report the row and retire the entry (newest 8 kept).
   */
  #closeAdmitTimeline(key: string, kind: StagedCommit["kind"]): void {
    const timeline = this.#admitTimelines.get(key);
    if (!timeline) return;
    timeline.stamp("commitWon");
    if (kind !== "admit") return;
    const summary = timeline.summary();
    // `p` is the absolute `performance.now()` of the print, the same clock
    // `[gate-trace]` carries, so a leg anchors the row at t0 = p − totalMs.
    console.info("[mls] admit timeline", { p: performance.now(), ...summary });
    this.#admitSummaries.push(summary);
    if (this.#admitSummaries.length > 8) this.#admitSummaries.shift();
    this.#admitTimelines.delete(key);
  }

  async #removeStaleLeaf(
    request: MlsJoinRequest,
    scheduledAtEpoch: number,
    scheduledGeneration: number,
  ): Promise<void> {
    // Belt for the ledger: this serve is being acted on, nothing may re-drive it.
    this.#pendingAdmits.delete(
      `rejoin:${request.user_id}:${request.device_id}`,
    );
    this.#noteMembershipObserved(`${request.user_id}:${request.device_id}`);
    if (
      this.#terminal() ||
      this.#state !== "active" ||
      request.group_id !== this.#groupId
    )
      return;
    // §4.8 re-check at FIRE time (the stagger can outlast the schedule-time
    // check): a re-add that landed during our delay makes this serve stale.
    if (
      rejoinServeAction({
        addedAtMs:
          this.#recentAdds.get(`${request.user_id}:${request.device_id}`) ??
          null,
        nowMs: Date.now(),
      }) === "refuse_recent_add"
    ) {
      return;
    }
    // Early exit only: the check that decides runs under the lock, below.
    if (this.#serveTargetFresh(request, scheduledAtEpoch)) return;
    // Re-check under FRESH state at fire time: the lowest leaf usually wins
    // during our stagger delay, making this a clean no-op.
    try {
      const state = await this.#callStateClassified(this.#groupId);
      if (
        !state.members.some(
          (m) =>
            m.user_id === request.user_id && m.device_id === request.device_id,
        )
      ) {
        return; // another member's Remove won
      }
    } catch {
      return;
    }
    this.#stagingFor = `${request.user_id}:${request.device_id}`;
    try {
      await this.#stageAndSubmit(async () => {
        // The serve must still be for the live establish. A reset clears
        // only SCHEDULED serves (and `#removedAtEpoch` with them); one that
        // has already fired can be waiting here across it, and `callRemove`
        // acts on whatever group is live now. Every re-entry runs a new
        // `#establish`, which bumps the generation before it adopts a group,
        // so this refuses a re-entry into the SAME group id too, where the
        // cleared facts would read the old leaf's replacement as stale.
        if (scheduledGeneration !== this.#establishGeneration) {
          console.info("[mls] serve was scheduled for an earlier establish", {
            target: `${request.user_id}:${request.device_id}`,
            scheduledGeneration,
            liveGeneration: this.#establishGeneration,
          });
          throw Object.assign(new Error("mls_serve_target_fresh"), {
            type: "mls_serve_target_fresh",
          });
        }
        // The group itself changed under the serve. Between a reset and the
        // next establish's bump (a leave-clean still running, or no
        // establish at all past the re-establish cap) the generation has not
        // moved but `#groupId` has: only this check refuses there.
        if (request.group_id !== this.#groupId) {
          console.info("[mls] serve was scheduled for another group", {
            target: `${request.user_id}:${request.device_id}`,
            group: request.group_id,
            liveGroup: this.#groupId,
          });
          throw Object.assign(new Error("mls_serve_target_fresh"), {
            type: "mls_serve_target_fresh",
          });
        }
        // The check that decides, UNDER the lock, immediately before the
        // stage. Outside it the pump can apply the target's Remove AND its
        // re-Add while we wait, and native `callRemove` resolves the target
        // by identity, so it would remove the fresh leaf. Under the lock no
        // commit applies concurrently: a present target was either never
        // removed (stale, serve it) or re-added after a Remove that was
        // applied, and recorded, first.
        if (this.#serveTargetFresh(request, scheduledAtEpoch)) {
          throw Object.assign(new Error("mls_serve_target_fresh"), {
            type: "mls_serve_target_fresh",
          });
        }
        // From here the device is CONNECTED and about to be MLS-absent until
        // its next intent lands an Add: keep it pending across that gap (the
        // other members learn the same thing from the roster diff in
        // `#reconcileOnce`). Only a serve that goes on to stage notes it: a
        // refused one removes nothing, so it must extend no admit-grace.
        this.#noteRejoinServed(
          `${request.user_id}:${request.device_id}`,
          Date.now(),
        );
        console.warn(
          `[mls] removing stale leaf for rejoin: ${request.user_id}:${request.device_id}`,
        );
        return this.#deps.bridge.callRemove(
          this.#groupId!,
          request.user_id,
          request.device_id,
        );
      }, "remove");
    } finally {
      this.#stagingFor = null;
    }
  }

  /**
   * Whether a rejoin serve anchored at `scheduledAtEpoch` must refuse: its
   * target was removed at a later epoch, so a leaf present now is a re-added
   * one. Logs the refusal.
   */
  #serveTargetFresh(
    request: MlsJoinRequest,
    scheduledAtEpoch: number,
  ): boolean {
    const target = `${request.user_id}:${request.device_id}`;
    const removedAtEpoch = this.#removedAtEpoch.get(target) ?? null;
    if (serveTargetStillStale({ scheduledAtEpoch, removedAtEpoch })) {
      return false;
    }
    console.info(
      "[mls] serve target was removed after scheduling; the present leaf is fresh",
      { target, scheduledAtEpoch, removedAtEpoch },
    );
    return true;
  }

  async #tryAdmit(request: MlsJoinRequest): Promise<void> {
    const key = `${request.user_id}:${request.device_id}`;
    // An attempt is in flight for this joiner — keep its admit-grace open.
    // This also covers the re-drive ladder, which keeps trying after the
    // joiner's own ~40 s of re-broadcasts have stopped.
    this.#refreshAdmitGrace(key);
    if (this.#state !== "active") {
      return this.#abortAdmit(key, request, "not_active");
    }
    if (request.group_id !== this.#groupId) {
      return this.#abortAdmit(key, request, "other_group");
    }

    // Still outstanding? A racing admitter's Add may have already won. Also the
    // cap gate: the call stays E2EE and the overflow joiner is refused
    // media-key admission (plan A3; the "call full for E2EE" refusal — its UX
    // is 6.5, this is the refusal itself).
    try {
      const state = await this.#callStateClassified(this.#groupId);
      if (
        state.members.some(
          (m) =>
            m.user_id === request.user_id && m.device_id === request.device_id,
        )
      ) {
        // Already admitted — terminal and benign; clears the ledger. Also an
        // observed Add (§4.8): a racing admitter's win put this leaf in the
        // roster, so stale rejoin re-broadcasts for it must not be served.
        this.#recentAdds.set(key, Date.now());
        this.#rejoinServed.delete(key);
        this.#pendingAdmits.delete(`rejoin:${key}`);
        return this.#abortAdmit(key, request, "already_member");
      }
      if (state.members.length >= MAX_E2EE_CALL_MEMBERS) {
        console.warn(
          `[mls] refusing admission: E2EE call at cap ${MAX_E2EE_CALL_MEMBERS}`,
        );
        return this.#abortAdmit(key, request, "call_full");
      }
    } catch (error) {
      return this.#abortAdmit(key, request, "state_unavailable", error);
    }

    // Pre-verify the joiner against OUR pins BEFORE spending anything on it.
    // `callVerifyJoinIntent` is read-only native and checks the very pin
    // (`peer_identities`) whose absence makes `callAdmit` throw
    // `mls_leaf_rejected/unknown_identity` — the production failure. Doing it
    // here means an unpinned device costs us no one-time KeyPackage and no
    // claim-ratelimit slot, so the bounded re-drive is genuinely cheap and can
    // pick the joiner up the moment a pin lands.
    try {
      await this.#deps.bridge.callVerifyJoinIntent(request);
    } catch (error) {
      return this.#abortAdmit(key, request, "leaf_unverifiable", error);
    }

    let claimRes;
    try {
      claimRes = await this.#deps.bridge.mlsClaimKeyPackage({
        device_id: this.#deps.deviceId,
        group_id: this.#groupId,
        targets: [{ user_id: request.user_id, device_id: request.device_id }],
      });
    } catch (error) {
      // A throwing claim (network, ratelimit, closed group) previously
      // propagated out of the un-awaited `#tryAdmit` as an unhandled rejection
      // and the joiner was never retried.
      return this.#abortAdmit(key, request, "claim_failed", error);
    }
    if (claimRes.kind === "feature_disabled") {
      this.#abortAdmit(key, request, "feature_disabled");
      this.#toPlaintext();
      return;
    }
    if (claimRes.kind !== "ok") {
      return this.#abortAdmit(key, request, "claim_failed", claimRes.kind);
    }

    const claimed = claimedFromResult(claimRes.body.results[0]);
    if (!claimed) {
      // Exhausted / NotFound → the joiner republishes; re-drive so we notice.
      return this.#abortAdmit(
        key,
        request,
        "claim_failed",
        claimRes.body.results[0]?.status,
      );
    }
    this.#admitTimelineFor(request)?.stamp("claimDone");

    // The attempt now owns a consumed KeyPackage and reaches the DS. Whatever
    // `#stageAndSubmit` decides (won / lost-and-rebased / loud) is reported by
    // its own paths, so the ledger entry is retired here rather than spending
    // another one-time KeyPackage on a blind re-drive.
    this.#pendingAdmits.delete(key);

    // callAdmit re-verifies the binding signature natively and stages the Add
    // (with Welcome). Submit it under the H1 lock. `onTargetRefused` keeps a
    // leaf we cannot verify from failing OUR session — the pre-check above
    // catches the common case, this covers a refusal that only the claimed
    // KeyPackage's own credential can reveal.
    this.#stagingFor = key;
    try {
      await this.#stageAndSubmit(
        () => this.#deps.bridge.callAdmit(request, claimed),
        "admit",
        (error) => this.#abortAdmit(key, request, "leaf_unverifiable", error),
      );
    } finally {
      this.#stagingFor = null;
    }
    // §4.8: record the Add observation (ours, or on a Lost the racing winner's
    // — either way the leaf is fresh) so a stale rejoin re-broadcast landing
    // after it cannot re-remove the member it was already served by.
    this.#recentAdds.set(key, Date.now());
    this.#rejoinServed.delete(key);
    this.#pendingAdmits.delete(`rejoin:${key}`);
  }

  // ---- Submit + arbitrate (the H1 / NEW-2 critical section) -----------------

  /**
   * Stage a commit (`build` calls the native admit/heartbeat/remove, which
   * stages the pending commit) and submit it — the ENTIRE round-trip under the
   * per-group lock, so no inbound envelope for this group can be processed
   * while our commit is staged (H1). On Lost, rebase INLINE within the same
   * hold (NEW-2 — never re-dispatch through the mutex-guarded queue).
   */
  async #stageAndSubmit(
    build: () => Promise<MlsSubmitCommit>,
    kind: StagedCommit["kind"],
    /**
     * Admit path only: handle a refusal of the admit TARGET (a leaf we cannot
     * verify) instead of failing this session. Without it, `#onLoud` sets the
     * state to `failed` and the `#state !== "active"` guard then drops every
     * later join request — one unverifiable device disabling E2EE admission
     * for the whole call, which is the production wedge this closes.
     */
    onTargetRefused?: (error: unknown) => void,
  ): Promise<void> {
    // Consume the caller's attribution FIRST, before any await or early
    // return: it was set synchronously just before this call, and a heartbeat
    // or ghost Remove queuing behind us on the lock must not inherit it.
    const stagingFor = this.#stagingFor;
    this.#stagingFor = null;
    if (!this.#groupId || this.#terminal()) return;
    const groupId = this.#groupId;

    const release = await this.#lock.acquire();
    try {
      let commit: MlsSubmitCommit;
      try {
        commit = await build();
      } catch (error) {
        // A Remove whose target already vanished (another member's Remove won
        // between our fresh-state re-check and the stage — the stagger design
        // makes this race LIKELY for rejoin serves, AUD-MED-1) reports as
        // native `mls_group_not_found`: a benign no-op, never a session
        // failure. Same for the group itself being gone (we left). Covers
        // #serveRejoin AND the pre-existing #removeMember ghost path. A serve
        // whose target turned out fresh (`#removeStaleLeaf`) refuses the same
        // way: nothing was staged, and nothing is wrong with the session.
        const buildError = (error as { type?: string } | null)?.type;
        if (
          kind === "remove" &&
          (buildError === "mls_group_not_found" ||
            buildError === "mls_serve_target_fresh")
        ) {
          return;
        }
        // Native admit-cap backstop (6.6, audit ME-LOW-1): a compromised webview
        // that bypassed #tryAdmit's cap can still trip native `mls_call_full`.
        // Refusing to admit an OVERFLOW joiner must NOT downgrade the admitter's
        // own (still fully-E2EE) call — treat it as a benign no-op. The call
        // stays E2EE; the overflow joiner is refused by the server too (A3).
        if (
          kind === "admit" &&
          (error as { type?: string } | null)?.type === "mls_call_full"
        ) {
          return;
        }
        // A leaf we cannot verify refuses THAT joiner, not our session. Our own
        // media stays fully E2EE; the unadmitted peer keeps surfacing through
        // the roster reconcile as non-enrolled, which is the honest signal.
        if (onTargetRefused && isAdmitTargetRefusal(error)) {
          console.error(
            "[mls] refusing to admit: the joiner's leaf failed verification " +
              "against our pinned identity for that device",
            error,
          );
          onTargetRefused(error);
          return;
        }
        // A poisoned epoch is not a session failure, it is a group that must
        // be replaced. Native reports it for any commit built against a
        // poisoned row, and a scheduled ghost-remove or heartbeat can easily
        // fire between the drain poisoning the group and the successor
        // transition running. Failing here instead would drop every later
        // join request via the `#state !== "active"` guard — the same wedge
        // shape the admit path already closes.
        if (
          (error as { type?: string } | null)?.type === "mls_poisoned_epoch"
        ) {
          this.#scheduleGroupAction(
            () => this.#poisonedSuccessor(),
            "poisoned_successor:stage",
          );
          return;
        }
        this.#onLoud(error);
        return;
      }
      this.#staged = { epoch: commit.epoch, kind };
      // Epoch N+1 is now being decided, and its keys are not installed here
      // whoever wins it. Open the §4.4 window BEFORE the round trip: on a
      // Lost, the winner (a Remove switches its send key the instant it
      // wins) is already sending new-index frames while our copy of its
      // commit waits behind this very lock, and the install-opened windows
      // can only start after that commit is processed — too late for the
      // first frame, which is the one LiveKit reports. See
      // `RotationWindowOpener` for the live failure this closes.
      this.#openRotationWindow("arbitration");

      let res: MlsHttpResult<ResponseSubmitMlsCommit>;
      const submitStart = performance.now();
      try {
        res = await this.#withTimeout(
          this.#deps.bridge.mlsSubmitCommit(groupId, commit),
          SUBMIT_TIMEOUT_MS,
        );
      } catch {
        if (this.#submitSuperseded(groupId)) return;
        // Timeout / network — clear pending, re-secure, never wedge the drain.
        await this.#safeCommitLost();
        this.#toResecuring("commit submit timed out");
        this.#scheduleReestablish("submit timeout");
        return;
      }

      const outcome = classifyArbitration(res);
      // The DS answered for a group that was replaced while the submit was
      // on the wire. Every arm below acts on the LIVE session: `lost`,
      // `plaintext` and `failed` clear the live group's pending commit via
      // `#safeCommitLost`, and `lost` then rebases and gap-refetches it.
      // `won` stops here too, before the merge. The replaced group is not
      // guaranteed gone: `#safeLeave` swallows a failed leave-clean, so native
      // can still hold our pending commit and merge it. The arm would then
      // write `#lastOwnWon` onto the live session, where it outranks the
      // inbound memo in `classifyLocalKeyInstall` and can defer our send key
      // past a Remove at that epoch. Nothing needs the merge: that group is
      // abandoned either way.
      if (this.#submitSuperseded(groupId, outcome.outcome)) return;
      switch (outcome.outcome) {
        case "won":
          await this.#deps.bridge.callCommitWon(groupId, commit.epoch);
          this.#staged = null;
          // Our own won Remove never comes back inbound (`commit_won` returns
          // `removed: []`), so record it from the staged commit, at the new
          // epoch. A serve re-scheduled while it was in flight is anchored
          // before it and must see it (the `rejoin:` dedup key is gone by
          // then). A group swapped under the await gets nothing.
          if (kind === "remove" && groupId === this.#groupId) {
            this.#noteRemovedAtEpoch(commit.removed, commit.epoch);
          }
          // R-1 own-commit propagation (§7.3): submit → Won round-trip.
          this.#metrics.recordCommitPropagation(
            performance.now() - submitStart,
          );
          // C1: record the own-won KIND so step 4 classifies rotation timing
          // (commit_won returns removed:[] — the outcome would look Add-driven).
          this.#lastOwnWon = { epoch: commit.epoch, kind };
          // Slice 0: a won Remove (rejoin serve) only stamps; the Add that
          // follows it closes the entry, so a rejoin's two-commit gap is one row.
          if (stagingFor) this.#closeAdmitTimeline(stagingFor, kind);
          break;
        case "lost":
          // Slice 0: a lost Add is terminal for this attempt (`#tryAdmit`
          // records the observation and does not re-drive), so its timeline
          // must not survive to seed a later request's t0. A lost Remove
          // stays open: the rejoin serve's Add is still to come.
          if (stagingFor && kind === "admit") {
            this.#admitTimelines.delete(stagingFor);
          }
          await this.#safeCommitLost();
          await this.#rebaseInline(outcome.winning); // INLINE — we hold the lock
          break;
        case "plaintext":
          await this.#safeCommitLost();
          this.#toPlaintext();
          break;
        case "failed":
          await this.#safeCommitLost();
          this.#onLoud(new Error(outcome.reason));
          break;
      }
    } catch (error) {
      if (this.#submitSuperseded(groupId)) return;
      // Everything past the build is post-submit bookkeeping: `callCommitWon`,
      // the inline rebase and its gap refetch. Those fail for transient
      // reasons — an epoch mismatch we can re-derive, a network throw — and a
      // terminal `failed` here would drop every later join request via the
      // `#state !== "active"` guard, turning one dropped request into a call
      // with no further E2EE admission. Re-secure and retry instead; the
      // escalation ladder still ends loud if it cannot converge.
      const type = (error as { type?: string } | null)?.type;
      if (type === "mls_poisoned_epoch") {
        this.#scheduleGroupAction(
          () => this.#poisonedSuccessor(),
          "poisoned_successor:post_submit",
        );
      } else {
        console.error("[mls] commit staging failed, re-securing", error);
        await this.#safeCommitLost();
        this.#toResecuring("commit staging failed");
        this.#scheduleReestablish("commit staging failed");
      }
    } finally {
      release();
    }
  }

  /**
   * Rebase onto the winning commit after a Lost (still holding the lock).
   * Synthesize an envelope from the `MlsCommitInfo` (L2 — native dedups by
   * epoch, not id) and process it INLINE, then gap-refetch forward in case the
   * group already advanced past it (heartbeats, others building on the epoch).
   */
  async #rebaseInline(winning: MlsCommitInfo): Promise<void> {
    await this.#consume(this.#synthEnvelope(winning));
    await this.#gapRefetchInline(winning.epoch + 1);
  }

  /**
   * Whether a submit continuation's group was replaced while it ran — a
   * re-establish swapped `#groupId` under the submit's await. Such a
   * continuation acts on NOTHING: re-securing or re-establishing from it
   * would hit the LIVE group (a successor that already went active torn
   * down, or a healthy group migrated off a poisoned epoch it never had).
   *
   * Not even `#safeCommitLost`: it addresses the live `#groupId`, never the
   * group this commit was staged on. That group needs no cleanup from here —
   * the transition that replaced it either leave-cleaned it (`#rejoinFresh`,
   * `#onRemovedSelf`, `dispose`) or abandoned it as poisoned and DS-closed
   * (`#poisonedSuccessor`) — and its `#resetGroupBuffers` already dropped
   * `#staged`, which nothing newer can have set while this still holds the
   * lock.
   *
   * `outcome` names the DS answer being dropped, when there is one.
   */
  #submitSuperseded(
    groupId: string,
    outcome?: ArbitrationOutcome["outcome"],
  ): boolean {
    if (groupId === this.#groupId) return false;
    console.warn(
      "[mls] stale submit continuation for a superseded group — ignored",
      { submitted: groupId, live: this.#groupId, ...(outcome && { outcome }) },
    );
    return true;
  }

  async #safeCommitLost(): Promise<void> {
    if (this.#groupId) {
      try {
        await this.#deps.bridge.callCommitLost(this.#groupId);
      } catch {
        /* already cleared */
      }
    }
    this.#staged = null;
  }

  // ---- Mailbox drain --------------------------------------------------------

  /** Queue an inbound envelope and kick the (single-flight) drain pump. */
  #enqueue(envelope: MlsEnvelope): void {
    this.#inbound.push(envelope);
    // R-2 mailbox pressure (§7.3): our receive-queue depth + bytes vs the
    // server's per-recipient 512 / 32 MiB budgets (it silently skips over them,
    // recovered by gap-refetch — so we measure pressure, not "zero drops").
    this.#metrics.recordEnqueue(
      this.#inbound.length,
      this.#inbound.reduce((sum, e) => sum + envelopeBytes(e), 0),
    );
    void this.#pump();
  }

  /**
   * Drain queued envelopes under the per-group lock (shared with submit, H1).
   * Holds the lock for the whole current batch; a waiting submit gets its turn
   * at the batch boundary. Group-level transitions (rejoin / successor /
   * removed-self) are scheduled DETACHED (outside the lock) to avoid the
   * NEW-2 deadlock.
   */
  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#inbound.length && !this.#terminal()) {
        const release = await this.#lock.acquire();
        try {
          while (this.#inbound.length && !this.#terminal()) {
            const env = this.#inbound.shift()!;
            // D10: while an identity-fetch is pending for this group, PARK
            // same-group envelopes instead of draining them into a premature
            // group_not_found ack+drop (they apply after the re-fed Welcome).
            const parkAction = shouldParkForPendingFetch(
              env.group_id,
              this.#pendingIdentityFetch,
              this.#parkedDuringFetch.length,
              MAX_PARK_ATTEMPTS,
            );
            if (parkAction === "park") {
              this.#parkedDuringFetch.push(env);
              this.#metrics.recordPark();
              continue;
            }
            if (parkAction === "escalate") {
              // The fetch isn't converging fast enough (park buffer full) —
              // discard local state + rejoin fresh (never plaintext, never a
              // silent drop). Detached (we hold the lock). Bump the fetch
              // generation so the still-in-flight fetch timer no-ops its stale
              // re-feed instead of racing this rejoin (audit final LOW).
              this.#identityFetchGen++;
              this.#pendingIdentityFetch = null;
              this.#parkedDuringFetch = [];
              this.#metrics.recordDesyncEscalation();
              this.#scheduleGroupAction(
                () =>
                  this.#rejoinFresh(
                    "identity fetch did not converge (park overflow)",
                  ),
                "rejoin_fresh:park_overflow",
              );
              continue;
            }
            try {
              await this.#consume(env);
            } catch (error) {
              // Backstop (LD-D4): one throwing step never escapes the pump
              // as an unhandled rejection, and never stops the batch.
              this.#onDrainStepThrew(env, error);
            }
            // Still under the lock: nothing else of the adopted group applies
            // before the DS has said whether the Welcome is current.
            if (this.#welcomeCurrency && !this.#welcomeCurrencyCheck) {
              await this.#runWelcomeCurrencyCheck();
            }
          }
        } finally {
          release();
        }
      }
    } finally {
      this.#pumping = false;
    }
  }

  /**
   * Process one envelope. Called ONLY while holding the lock (the pump, or an
   * inline rebase/gap-refetch that already holds it) — it never touches the
   * lock itself, which is what keeps the inline rebase deadlock-free (NEW-2).
   * Resolves to what it did (`ConsumeResult`) for the resume catch-up.
   */
  async #consume(envelope: MlsEnvelope): Promise<ConsumeResult> {
    if (this.#seen.has(envelope.id)) {
      this.#metrics.recordDedupSkip(); // ULID dedup (drain-vs-live-push race)
      return "seen";
    }

    // Group scoping (audit M2): an envelope for a group other than the live
    // one (including while none is live) is applied natively and acked only
    // on a terminal disposition. Every other arm below acts on OUR group —
    // the H1 clear, the gap refetch of `#groupId`, the desync escalation, the
    // removed-self/successor/rejoin transitions, the inbound memo — so a
    // drained or replayed envelope for a group we left must reach none of
    // them. A non-terminal one (gap, identity, transient) stays unacked in
    // the mailbox (invariant 10). Welcomes are exempt: the join path adopts
    // its group from one.
    const liveGroup = this.#groupId;
    if (
      envelope.content_type !== "mls_welcome" &&
      envelope.group_id !== liveGroup
    ) {
      const foreign = await this.#deps.bridge.processEnvelope(
        envelope,
        this.#deps.userId,
      );
      if (foreign.kind === "processed") this.#noteStartupApplied(foreign);
      if (foreign.kind === "drop" && foreign.loud) {
        // A loud-classified drop consumed an unrepeatable envelope; it says
        // nothing about OUR group, so it latches nothing, but it is never
        // quiet either.
        console.error("[mls] loud drop for another group", {
          group: envelope.group_id,
          liveGroup,
          epoch: envelope.epoch,
          contentType: envelope.content_type,
          reason: foreign.reason,
        });
        // W1-m1: if this is the startup's resume candidate, not yet adopted,
        // its held state is no longer provable: the resume is vetoed.
        if (this.#startupEstablish) {
          this.#loudForeignDrops.add(envelope.group_id);
        }
      } else {
        console.info("[mls] envelope for another group", {
          group: envelope.group_id,
          liveGroup,
          epoch: envelope.epoch,
          contentType: envelope.content_type,
          disposition: foreign.kind,
          acked: foreign.ack,
        });
        // FA-M1: a non-terminal drop stays unacked and is not redelivered
        // before a reconnect. For the startup's resume candidate that can be
        // a commit its prefetch missed, so its catch-up fetches once more.
        if (!foreign.ack && this.#startupEstablish) {
          this.#resumeForeignDrops.add(envelope.group_id);
        }
      }
      if (foreign.ack) {
        this.#seen.add(envelope.id);
        this.#retries.delete(envelope.id);
        this.#deps.bridge.ackEnvelopes([envelope.id]);
      }
      return "foreign";
    }

    // H1: if this commit lands on the epoch our OWN commit is staged for, clear
    // the pending commit BEFORE processing — else native's process_message
    // errors and POISONS the group on a benign lost race. Fast-path on #staged
    // (kept in sync under this same lock).
    if (
      this.#staged &&
      envelope.epoch === this.#staged.epoch &&
      envelope.content_type === "mls_commit"
    ) {
      await this.#safeCommitLost();
    }

    const disp = await this.#deps.bridge.processEnvelope(
      envelope,
      this.#deps.userId,
    );
    if (disp.kind === "processed") this.#noteStartupApplied(disp);
    // The store opened: a later hold (another lock) starts its backoff over.
    if (disp.kind === "processed") this.#lockedRetryDelayMs = RETRY_DELAY_MS;
    const action = drainAction(
      disp,
      this.#retries.get(envelope.id) ?? 0,
      this.#parkAttempts,
      {
        maxRetries: MAX_ENVELOPE_RETRIES,
        maxParkAttempts: MAX_PARK_ATTEMPTS,
      },
      disp.kind === "needs_identity" && this.#identityFetches.has(disp.userId),
    );

    switch (action.do) {
      case "ack": {
        this.#seen.add(envelope.id);
        this.#retries.delete(envelope.id);
        this.#parkAttempts = 0; // progress resets the park bound
        this.#deps.bridge.ackEnvelopes([envelope.id]);
        // §4.7: `EnvelopeDisposition.loud` finally gets its consumer — the
        // policy sets `loudDropReason` when a loud-classified terminal drop
        // just consumed a potentially load-bearing, UNREPEATABLE envelope
        // (the incident's most plausible broken link was a Welcome destroyed
        // exactly here, silently). Latch it visible: not recoverable, but
        // never silent again.
        if (action.loudDropReason !== undefined) {
          console.error(
            "[mls] loud terminal envelope drop",
            action.loudDropReason,
            envelope.content_type,
          );
          this.#latchLoud(
            new Error(`MLS envelope destroyed: ${action.loudDropReason}`),
          );
        }
        if (disp.kind === "processed" && disp.outcome.kind !== "duplicate") {
          // A ctl-announce (6.5) carries no epoch — route it to the §3.4 mode
          // machine, NOT the rotation classifier (it never advances an epoch).
          if (disp.outcome.kind === "ctl_received" && disp.outcome.ctl) {
            this.#onCtlReceived(disp.outcome.ctl);
          } else {
            this.#onEpochAdvanced(disp.outcome);
          }
        }
        if (disp.kind !== "processed") return "dropped";
        return disp.outcome.kind === "duplicate" ? "duplicate" : "applied";
      }
      case "ack_removed_self": {
        // L5: emit_keys_changed still fires on the commit that removed us — ack
        // it, tear the group down, and suppress its keys-changed handling.
        this.#seen.add(envelope.id);
        this.#deps.bridge.ackEnvelopes([envelope.id]);
        this.#scheduleGroupAction(() => this.#onRemovedSelf(), "removed_self");
        return "ack_removed_self";
      }
      case "gap_refetch": {
        // Do NOT ack (invariant 10). Fetch the missing epochs and feed them
        // through #consume INLINE — never re-enqueue (that awaits the queue
        // that awaits this lock → deadlock, NEW-2).
        this.#parkAttempts++;
        this.#metrics.recordPark();
        this.#metrics.recordGapRefetch();
        if (await this.#gapRefetchFailed(envelope, action.fromEpoch))
          this.#scheduleRetry(envelope);
        return "gap_refetch";
      }
      case "escalate_desync":
        // Park bound exceeded — discard local state + rejoin fresh, never
        // plaintext. Detached (outside the lock) to avoid the NEW-2 deadlock.
        this.#metrics.recordPark();
        this.#metrics.recordDesyncEscalation();
        this.#scheduleGroupAction(
          () => this.#rejoinFresh("epoch gap did not resolve"),
          "rejoin_fresh:epoch_gap",
        );
        return "escalate_desync";
      case "successor": {
        this.#seen.add(envelope.id);
        this.#deps.bridge.ackEnvelopes([envelope.id]);
        this.#scheduleGroupAction(
          () => this.#poisonedSuccessor(),
          "poisoned_successor:drain",
        );
        return "successor";
      }
      case "fetch_identity": {
        // Leaf-verify fix (audit MED-3): do NOT ack, keep OFF #seen so the
        // SAME envelope reprocesses. The reconcile is a network round-trip, so
        // run it DETACHED (we hold the per-group lock here — LOW-1), then
        // re-feed the envelope at the queue HEAD (preserves mailbox order) and
        // re-pump. NOT via #scheduleGroupAction — that is single-flight and a
        // pending transition would silently drop our re-feed.
        this.#metrics.recordRetry();
        // D10: mark the group's fetch as pending so the pump PARKS same-group
        // envelopes (behind this not-yet-applied Welcome) instead of dropping
        // them to group_not_found. Cleared when the fetch resolves below.
        this.#pendingIdentityFetch = envelope.group_id;
        const fetchGen = ++this.#identityFetchGen;
        const timer = setTimeout(async () => {
          this.#timers.delete(timer);
          if (this.#terminal()) {
            this.#pendingIdentityFetch = null;
            this.#parkedDuringFetch = [];
            return;
          }
          try {
            await this.#deps.bridge.reconcileCallRoster([
              { userId: action.userId, deviceIds: [action.deviceId] },
            ]);
            // Progress budget: only a COMPLETED reconcile counts — the escalation
            // to rejoin-fresh must mean "reconciled, leaf STILL unverifiable",
            // never "the reconcile never ran". A transient failure instead
            // consumes bounded envelope retries below, so an unreachable
            // listing can't spin the fetch loop forever either.
            this.#identityFetches.add(action.userId);
          } catch {
            this.#retries.set(
              envelope.id,
              (this.#retries.get(envelope.id) ?? 0) + 1,
            );
          }
          // Superseded (audit final LOW): a park-overflow escalate or a group
          // re-establish bumped the generation while we were reconciling — the
          // rejoin/reset already owns recovery, so DON'T re-feed this now-stale
          // Welcome (it would race the rejoin). Our pending marker/buffer were
          // already cleared by whoever superseded us.
          if (this.#identityFetchGen !== fetchGen) return;
          // Clear the pending marker and re-feed: the Welcome (this envelope)
          // FIRST, then any parked same-group envelopes AFTER it, so the group
          // is applied before its commits (Welcome-before-parked, audit
          // CR-MED-5). Ordering is availability-only; native's epoch gate keeps
          // secrecy regardless.
          this.#pendingIdentityFetch = null;
          const parked = this.#parkedDuringFetch;
          this.#parkedDuringFetch = [];
          if (this.#terminal()) return;
          this.#inbound.unshift(...spliceParkedAfterWelcome(envelope, parked));
          void this.#pump();
        }, 0);
        this.#timers.add(timer);
        return "fetch_identity";
      }
      case "rejoin_fresh":
        // No progress after a reconcile (audit MED-1): a bare ack-drop would
        // wedge the joiner (the admitter's roster already has us — it never
        // re-sends a Welcome). Discard local state + rejoin fresh, DETACHED
        // (we hold the lock). The un-acked envelope stays server-side; after
        // the rejoin its group is gone locally → reprocesses to a quiet
        // group-not-found ack+drop. Never plaintext.
        this.#scheduleGroupAction(
          () => this.#rejoinFresh(action.reason),
          "rejoin_fresh:drain",
        );
        return "rejoin_fresh";
      case "retry": {
        // Transient — do NOT ack; bump the counter and re-drain after a
        // backoff (bounded → ack+drop-as-poison at the cap). Kept OFF #seen so
        // it can reprocess.
        this.#metrics.recordRetry();
        this.#retries.set(
          envelope.id,
          (this.#retries.get(envelope.id) ?? 0) + 1,
        );
        // LD note 8: never a resume catch-up's synthetic. The catch-up stops
        // on this result and falls back, possibly into the SAME group id,
        // where the re-queued old commit would drain into the new
        // incarnation. Any other inline caller's synthetic is still re-queued:
        // its refetch has no other retry.
        if (!(this.#resumeCatchingUp && envelope.id.startsWith("mls-synth:")))
          this.#scheduleRetry(envelope);
        return "retry";
      }
      case "hold_locked": {
        // D10, a locked phone mid-call: native could not open the store, so
        // the envelope was NOT applied and this device is behind the group.
        // The store is intact. Never ack, never drop, never rejoin (each loses
        // state); kept OFF #seen and re-fed on a backed-off delay, so the
        // first delivery after the unlock processes normally. The counter is
        // NOT bumped: the hold is not a failure the cap may count, and once
        // unlocked this envelope starts its own transient budget from zero.
        // The resume catch-up's synthetics are not re-queued, as in `retry`.
        // The re-feed BACKS OFF (doubling to `LOCKED_RETRY_MAX_MS`) so a phone
        // that stays locked is not asked every 500 ms.
        const delayMs = this.#lockedRetryDelayMs;
        this.#lockedRetryDelayMs = Math.min(delayMs * 2, LOCKED_RETRY_MAX_MS);
        if (!(this.#resumeCatchingUp && envelope.id.startsWith("mls-synth:")))
          this.#scheduleLockedRetry(envelope, delayMs);
        // LOUD, and it stays latched for the call: a CONTROL latch, so no
        // heal clears it and the publish gate holds (`loudModeFallback`)
        // through the lock and after it; unlocking resumes processing, a
        // rejoin is what clears the red. The error is the readable one native
        // rejected with when it is an Error (on iOS `CallProtectorLockedError`,
        // whose message is `e2eeProtectorCopy`'s), else the curated one.
        if (!this.#loudLatched) {
          console.error(
            "[mls] the encryption key is unreadable (locked device): the " +
              "envelope is held for redelivery and the call goes loud",
            action.errorType,
            envelope.content_type,
          );
        }
        this.#latchLoud(
          disp.kind === "error" && disp.error instanceof Error
            ? disp.error
            : new Error(ENCRYPTION_UNCONFIRMED),
          "control",
        );
        return "hold_locked";
      }
      case "ack_drop_poison": {
        // carried item 4: an unrecognised terminal error can't spin forever.
        this.#seen.add(envelope.id);
        this.#retries.delete(envelope.id);
        this.#deps.bridge.ackEnvelopes([envelope.id]);
        // Do NOT fail the session here. The mailbox is server-ordered, so a
        // single crafted envelope carrying an unrecognised error type would
        // otherwise reach the retry cap and take the whole call down —
        // dropping every subsequent join request via the `#state !== "active"`
        // guard. Dropping the ENVELOPE is the containment; the sender is one
        // peer, not the session. If this actually broke our own group state,
        // the roster reconcile and `#assertSelfEnrolled` still surface it.
        if (disp.kind === "error") {
          console.error(
            "[mls] dropping an envelope we cannot classify; the session " +
              "stays active and enrolment is re-checked by the reconcile",
            disp.error,
          );
        }
        return "ack_drop_poison";
      }
      default: {
        // Exhaustive: a drain action added to `mlsDrainPolicy.ts` without an
        // arm here fails tsc, and at runtime throws into `#onDrainStepThrew`
        // (bounded retries, then loud) instead of returning nothing.
        const exhaustive: never = action;
        throw new Error(
          `unhandled drain action ${(exhaustive as { do: string }).do}`,
        );
      }
    }
  }

  /**
   * Fetch the commits from `fromEpoch` and apply them INLINE (the caller holds
   * the lock). Returns when caught up, when the answer was handed to a
   * transition (a 404 → re-securing + a scheduled fresh rejoin, receiver lag
   * → a scheduled fresh rejoin, `feature_disabled` → plaintext), or when the
   * group changed or the session ended under an await (moot). THROWS when the
   * refetch failed — a transient error, or an answer that stops short of
   * `current_epoch` (LDP-m3): the drain arm turns that into a bounded retry
   * of its mailbox envelope (`#gapRefetchFailed`), and `#rebaseInline`'s
   * caller catches it into re-securing, as before.
   */
  async #gapRefetchInline(fromEpoch: number): Promise<void> {
    // Captured before the await: every continuation checks it (LDP-M2).
    const groupId = this.#groupId;
    if (!groupId || this.#terminal()) return;
    let res: Awaited<ReturnType<E2EEBridge["mlsFetchCommits"]>>;
    try {
      res = await this.#deps.bridge.mlsFetchCommits(groupId, fromEpoch);
    } catch (error) {
      if (this.#terminal() || this.#groupId !== groupId) return;
      if (classifyRefetchFailure(error) === "transient") throw error;
      // LD-D2: a 404 is the DS saying this device is not in the group. It is
      // unauthenticated, so not `#onRemovedSelf`: re-secure now (the gate
      // holds) and rejoin fresh, as the join-intent 404 and receiver lag do.
      console.warn("[mls] gap refetch: not a member of the call group");
      this.#resecureAndRejoin(
        "gap refetch: the delivery service does not list this device",
        "rejoin_fresh:refetch_not_member",
      );
      return;
    }
    if (this.#terminal() || this.#groupId !== groupId) return;
    if (res.kind === "feature_disabled") {
      this.#toPlaintext();
      return;
    }
    // Never a conflict on this route; anything but `ok` is a failed refetch.
    if (res.kind !== "ok") throw new Error(`gap refetch answered ${res.kind}`);

    // Lag / wraparound guard (§1.5): if the group has advanced far past the
    // epoch we are missing from, don't grind a huge backlog through the drain —
    // the keyring wraps at 16, so at the desync threshold discard local state
    // and rejoin fresh (detached — we hold the lock; never plaintext).
    const lag = lagAction(res.body.current_epoch, fromEpoch);
    if (lag.do === "desync") {
      this.#scheduleGroupAction(
        () => this.#rejoinFresh(`receiver lag ${lag.lag} ≥ desync threshold`),
        "rejoin_fresh:receiver_lag",
      );
      return;
    }
    if (lag.do === "warn")
      console.warn(`[mls] receiver lag ${lag.lag} approaching desync`);

    for (const info of res.body.commits) {
      if (this.#terminal() || this.#groupId !== groupId) return;
      await this.#consume(this.#synthEnvelope(info)); // INLINE (we hold the lock)
    }
    if (this.#terminal() || this.#groupId !== groupId) return;
    // LDP-m3: an `ok` that leaves this group short of `current_epoch` is a
    // failed refetch, not a caught-up one. A commit's `epoch` is the epoch it
    // produces, so an empty page reaches `fromEpoch - 1`.
    const ours = res.body.commits.filter((info) => info.group_id === groupId);
    const reached = ours.length ? ours[ours.length - 1].epoch : fromEpoch - 1;
    if (reached < res.body.current_epoch) {
      throw new Error(
        `gap refetch stopped at epoch ${reached} of ${res.body.current_epoch}`,
      );
    }
  }

  /**
   * The drain arm's gap refetch (LD-D3): true when it FAILED, so the mailbox
   * envelope stays unacked and is retried (the park bound escalates). A
   * synthetic envelope (`mls-synth:`, see `#synthEnvelope`) is never
   * re-queued: its failure goes back to the inline caller that fed it — the
   * rebase's catch, an outer refetch, or the Welcome currency check (LDP-M6).
   */
  async #gapRefetchFailed(
    envelope: MlsEnvelope,
    fromEpoch: number,
  ): Promise<boolean> {
    try {
      await this.#gapRefetchInline(fromEpoch);
      return false;
    } catch (error) {
      this.#gapRefetchFailures++;
      if (envelope.id.startsWith("mls-synth:")) throw error;
      console.warn(
        "[mls] gap refetch failed — the envelope stays unacked and is retried",
        error,
      );
      return true;
    }
  }

  /**
   * `#pump`'s per-envelope backstop (LD-D4). The envelope is never acked or
   * marked seen here:
   *  - its ack already ran (`#seen` has it, LDP-M4): what followed the ack
   *    cannot be replayed, so latch loud NOW;
   *  - otherwise it counts against `MAX_ENVELOPE_RETRIES` and re-drains after
   *    the usual backoff; at the cap it latches loud and stays unacked.
   * The latched error is curated: the thrown one can name the group (LDP-n2).
   */
  #onDrainStepThrew(envelope: MlsEnvelope, error: unknown): void {
    console.error(
      "[mls] drain step threw",
      { contentType: envelope.content_type, epoch: envelope.epoch },
      error,
    );
    if (this.#terminal()) return;
    if (this.#seen.has(envelope.id)) {
      this.#latchLoud(new Error(ENCRYPTION_UNCONFIRMED), "control");
      return;
    }
    const retries = (this.#retries.get(envelope.id) ?? 0) + 1;
    this.#retries.set(envelope.id, retries);
    if (retries >= MAX_ENVELOPE_RETRIES) {
      this.#latchLoud(new Error(ENCRYPTION_UNCONFIRMED), "control");
      return;
    }
    this.#scheduleRetry(envelope);
  }

  /**
   * Re-secure now and rejoin fresh (LD-D2, LDP-M2). Called with the lock held
   * (the drain, the inline rebase, the currency check), so the rejoin is
   * SCHEDULED, never awaited: an inline `#rejoinFresh` waits for a Welcome the
   * held pump could never drain. It is scheduled one task later, once the
   * group action that delivered a Welcome (the establish whose wait it just
   * resolved) has returned — `#scheduleGroupAction` would otherwise drop it —
   * and only if nothing replaced the group meanwhile. A dropped schedule still
   * holds the gate (re-securing, `negotiating`), and the re-securing backstop
   * ends it loud.
   */
  #resecureAndRejoin(reason: string, kind: string): void {
    const groupId = this.#groupId;
    const generation = this.#establishGeneration;
    // A currency check in flight (this came from it, or from a commit its
    // catch-up applied) acts on nothing further: no `#toActive` after this.
    if (this.#welcomeCurrencyCheck) this.#welcomeCurrencyCheck.expired = true;
    this.#toResecuring(reason);
    this.#dropModeToNegotiating();
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#terminal()) return;
      if (
        this.#groupId !== groupId ||
        this.#establishGeneration !== generation
      ) {
        console.info("[mls] rejoin superseded before it was scheduled", {
          kind,
        });
        return;
      }
      this.#scheduleGroupAction(() => this.#rejoinFresh(reason), kind);
    }, 0);
    this.#timers.add(timer);
  }

  /**
   * The Welcome currency check (W2-M2; LD-D5 as amended by LDP-M2…M6, m2,
   * n2). A Welcome native accepted can be stale — sealed to an earlier
   * intent and drained late — so enrolment only counts once the DS confirms
   * the group is still at the Welcome's epoch, or the commits since are
   * applied and native agrees. Runs from `#pump` with the lock HELD, bounded
   * by `WELCOME_CURRENCY_DEADLINE_MS`, and never throws. The session stays
   * non-active until it answers, which holds the publish gate.
   */
  async #runWelcomeCurrencyCheck(): Promise<void> {
    const pending = this.#welcomeCurrency;
    if (!pending) return;
    const check: WelcomeCurrencyCheck = { pending, expired: false, wake: null };
    this.#welcomeCurrencyCheck = check;
    const deadline = setTimeout(() => {
      this.#timers.delete(deadline);
      if (this.#welcomeCurrencyCheck !== check) return;
      if (!this.#welcomeCurrencyLive(check)) return; // moot, not unconfirmed
      check.expired = true;
      check.wake?.();
      this.#welcomeCurrencyLoud("the check reached its deadline");
    }, WELCOME_CURRENCY_DEADLINE_MS);
    this.#timers.add(deadline);
    try {
      await this.#confirmWelcomeCurrency(check);
    } catch (error) {
      console.error("[mls] welcome currency check threw", error);
      if (this.#welcomeCurrencyLive(check)) {
        this.#welcomeCurrencyLoud("the check threw");
      }
    } finally {
      clearTimeout(deadline);
      this.#timers.delete(deadline);
      if (this.#welcomeCurrencyCheck === check) {
        this.#welcomeCurrencyCheck = null;
      }
      if (this.#welcomeCurrency === pending) this.#welcomeCurrency = null;
    }
  }

  async #confirmWelcomeCurrency(check: WelcomeCurrencyCheck): Promise<void> {
    const { groupId, epoch } = check.pending;
    const res = await this.#fetchWelcomeCurrency(check);
    if (!res || !this.#welcomeCurrencyLive(check)) return;
    if (res.kind !== "ok") {
      // LDP-m2: `feature_disabled` is NOT plaintext from here — the adopted
      // group is what is in doubt, so the create path decides.
      this.#welcomeCurrencyRejoin(`the delivery service answered ${res.kind}`);
      return;
    }
    const currentEpoch = res.body.current_epoch;
    const commits = res.body.commits.filter(
      (info) => info.group_id === groupId,
    );
    const verdict = welcomeCurrencyVerdict({
      welcomeEpoch: epoch,
      currentEpoch,
      commits,
      lagLimit: LAG_DESYNC_THRESHOLD,
    });
    if (verdict === "rejoin") {
      this.#welcomeCurrencyRejoin(
        `adopted at epoch ${epoch}, the group is at ${currentEpoch}`,
      );
      return;
    }
    if (verdict === "catch_up") {
      // LDP-M6: the same inline path `#gapRefetchInline` uses. A
      // `removed_self` in here is handled by `#consume`'s own arm; the
      // native check below then fails, and the rejoin it asks for is
      // dropped or superseded.
      for (const info of commits) {
        await this.#consume(this.#synthEnvelope(info)); // INLINE (lock held)
        if (!this.#welcomeCurrencyLive(check)) return;
      }
      // `#consume` reports nothing on main, so native decides: self present
      // at the DS's current epoch.
      let caughtUp = false;
      try {
        const state = await this.#callStateClassified(groupId);
        caughtUp =
          state.epoch === currentEpoch &&
          state.members.some(
            (m) =>
              m.user_id === this.#deps.userId &&
              m.device_id === this.#deps.deviceId,
          );
      } catch (error) {
        console.warn("[mls] welcome currency: native state unreadable", error);
      }
      if (!this.#welcomeCurrencyLive(check)) return;
      if (!caughtUp) {
        this.#welcomeCurrencyRejoin(
          `catch-up to epoch ${currentEpoch} did not land natively`,
        );
        return;
      }
      // Locked decision 3: the catch-up may have applied a Remove, and the
      // installed send key is still the Welcome epoch's, which the removed
      // member holds. Install the confirmed epoch's keys BEFORE `#toActive`
      // lets the enable open the gate.
      const installed = await this.#installCaughtUpKeys(groupId, currentEpoch);
      if (!this.#welcomeCurrencyLive(check)) return;
      if (!installed) {
        this.#welcomeCurrencyLoud("the caught-up keys did not install");
        return;
      }
    }
    console.info("[mls] welcome confirmed current", {
      epoch: currentEpoch,
      caughtUp: commits.length,
    });
    this.#toActive();
    // The first key installed while the check held `active` back, and the
    // reconcile it kicked was refused by `#evaluateEnable` (not active).
    if (this.#hasLocalKey && !this.#e2eeEnabled) void this.reconcileNow();
  }

  /**
   * The currency fetch, from the epoch after the Welcome's. Null when the
   * failure was handled here: a 404 → a scheduled fresh rejoin; a transient
   * failure → the `WELCOME_CURRENCY_BACKOFF_MS` retries, then LOUD (LDP-M5 —
   * never a rejoin, which adds intent + claim + commit load to a DS that is
   * already failing); or the check went moot under an await.
   */
  async #fetchWelcomeCurrency(
    check: WelcomeCurrencyCheck,
  ): Promise<Awaited<ReturnType<E2EEBridge["mlsFetchCommits"]>> | null> {
    const { groupId, epoch } = check.pending;
    for (let attempt = 0; ; attempt++) {
      if (!this.#welcomeCurrencyLive(check)) return null;
      try {
        return await this.#deps.bridge.mlsFetchCommits(groupId, epoch + 1);
      } catch (error) {
        if (!this.#welcomeCurrencyLive(check)) return null;
        if (classifyRefetchFailure(error) === "not_member") {
          this.#welcomeCurrencyRejoin(
            "the delivery service does not list this device",
          );
          return null;
        }
        const wait = WELCOME_CURRENCY_BACKOFF_MS[attempt];
        if (wait === undefined) {
          this.#welcomeCurrencyLoud("the delivery service did not answer");
          return null;
        }
        console.warn(
          "[mls] welcome currency check failed — retrying",
          { attempt: attempt + 1, retryInMs: wait },
          error,
        );
        await this.#welcomeCurrencyBackoff(check, wait);
      }
    }
  }

  /**
   * Install `epoch`'s keys, the LOCAL send key included, now, before the
   * caller goes active. Two callers, each after a catch-up it applied: the
   * Welcome currency check (`#confirmWelcomeCurrency`, the epoch the DS
   * confirmed) and the resume (`#catchUp`, the epoch its prefetch or tail
   * confirmed). Both hold the lock, and awaiting this there is safe:
   * `onLocalKeysChanged` never takes it and never waits on the pump.
   * `#lastInbound` names only the last commit the catch-up applied, not the
   * jump from the installed key, which spans the whole catch-up and may span
   * a Remove; cleared, the classifier falls to its fail-safe (C1):
   * Remove-immediate, never an Add-grace that keeps the old send key.
   * `#lastOwnWon` is left alone: the resume branch stages and wins no commit
   * of its own, and on either path the `#ownSendKeyEpoch` check below refuses
   * a deferred install whatever classified it.
   *
   * True when nothing can publish under an older key: the install landed (the
   * counter moved, the fence is still `epoch`, and OUR send key is `epoch`'s
   * — `#ownSendKeyEpoch`, a fact), or no key was ever installed and none can
   * be yet. Not "no Add-grace timer pending" (LDA-M1): native's keys-changed
   * push for the same epoch can land after the catch-up's last commit (an
   * Add) and schedule a grace AFTER this install, which already put `epoch`'s
   * send key in place. The counter alone is no proof either: that push's
   * remote-only install moves it while our local half may have failed.
   */
  async #installCaughtUpKeys(groupId: string, epoch: number): Promise<boolean> {
    if (!this.#media?.localIdentity()) return !this.#hasLocalKey;
    const before = this.#installSeq;
    this.#lastInbound = null;
    await this.onLocalKeysChanged(groupId, epoch);
    return (
      this.#installSeq > before &&
      this.#installEpoch === epoch &&
      this.#ownSendKeyEpoch === epoch
    );
  }

  /** Whether `check` may still act: not expired, and nothing moved under it. */
  #welcomeCurrencyLive(check: WelcomeCurrencyCheck): boolean {
    return (
      !check.expired &&
      !this.#terminal() &&
      this.#state !== "failed" &&
      this.#groupId === check.pending.groupId &&
      this.#establishGeneration === check.pending.generation
    );
  }

  /** A retry wait the check's deadline can cut short (`check.wake`). */
  #welcomeCurrencyBackoff(
    check: WelcomeCurrencyCheck,
    ms: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#timers.delete(timer);
        check.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#timers.add(timer);
      check.wake = done;
    });
  }

  /** Not current: discard the adoption and rejoin fresh (scheduled). */
  #welcomeCurrencyRejoin(detail: string): void {
    console.warn("[mls] welcome currency: rejoining fresh —", detail);
    this.#resecureAndRejoin(
      "the adopted Welcome is not current",
      "rejoin_fresh:welcome_currency",
    );
  }

  /** Unconfirmable: latch loud with the curated error (LDP-M3/M5, n2). */
  #welcomeCurrencyLoud(detail: string): void {
    console.error("[mls] welcome currency not confirmed —", detail);
    this.#latchLoud(new Error(ENCRYPTION_UNCONFIRMED), "control");
  }

  /**
   * Record an epoch native applied during the startup window (FA-S2). A
   * fenced group counts only while it is not the live group: until the
   * ladder re-enters it, what native applies for it is the deleted
   * incarnation's (an apply the delete raced); from the re-entry on it is
   * the new incarnation's, which must never raise the floor its own
   * keys-changed is checked against (FAR-m2).
   */
  #noteStartupApplied({ outcome }: { outcome: MlsProcessOutcome }): void {
    if (!this.#startupEstablish) return;
    const fenced = this.#staleKeysFence.has(outcome.group_id);
    if (fenced && outcome.group_id === this.#groupId) return;
    const prior = this.#startupAppliedEpochs.get(outcome.group_id);
    if (prior === undefined || outcome.epoch > prior) {
      this.#startupAppliedEpochs.set(outcome.group_id, outcome.epoch);
    }
  }

  #synthEnvelope(info: MlsCommitInfo): MlsEnvelope {
    // A commit synthesized from MlsCommitInfo (409-Lost body / gap-refetch).
    // Native dedups by (group, epoch), so the synthetic id is only our own
    // in-session dedup key (L2).
    return {
      id: `mls-synth:${info.group_id}:${info.epoch}`,
      content_type: "mls_commit",
      group_id: info.group_id,
      epoch: info.epoch,
      ciphertext: info.commit,
    };
  }

  #scheduleRetry(envelope: MlsEnvelope): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#terminal()) return;
      this.#inbound.push(envelope);
      void this.#pump();
    }, RETRY_DELAY_MS);
    this.#timers.add(timer);
  }

  /** `#scheduleRetry` for a `hold_locked` envelope, on its backed-off delay. */
  #scheduleLockedRetry(envelope: MlsEnvelope, delayMs: number): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#terminal()) return;
      this.#inbound.push(envelope);
      void this.#pump();
    }, delayMs);
    this.#timers.add(timer);
  }

  // ---- Group-level transitions (run DETACHED, outside the lock) -------------

  /**
   * Schedule a group-level transition to run OUTSIDE the lock + drain pump, so
   * its own inbound processing (e.g. a rejoin awaiting a Welcome) can pump
   * freely — running it inline would deadlock (NEW-2). At most one at a time.
   *
   * `kind` only names the action in the drop log. It defaults because
   * `#scheduleReestablish` cannot pass one (that range is frozen for another
   * branch's merge), so "unspecified" in the log means a re-establish.
   */
  #scheduleGroupAction(fn: () => Promise<void>, kind = "unspecified"): void {
    if (this.#groupActionPending) {
      // A drop is never silent — and never deferred. Nothing is queued or
      // coalesced: a follow-up reads `#groupId` when it RUNS, not when it was
      // scheduled, so a replayed `ack_removed_self` would tear down the group
      // just joined, and "latest wins" could swap a successor migration for a
      // rejoin. Any re-securing a drop leaves behind is ended by the
      // lifecycle backstop (`#armResecuringDeadline`).
      console.warn("[mls] group action dropped while another is in flight", {
        kind,
        groupId: this.#groupId,
        generation: this.#establishGeneration,
      });
      // …except a removal of THIS device, which is recorded rather than lost
      // (resume plan step 4): the running action's end re-checks it against
      // native truth instead of replaying it (`#actOnRemovedSelfRecord`).
      if (kind === "removed_self" && this.#groupId !== null) {
        this.#removedSelfRecord = {
          groupId: this.#groupId,
          generation: this.#establishGeneration,
        };
      }
      return;
    }
    this.#groupActionPending = true;
    const timer = setTimeout(async () => {
      this.#timers.delete(timer);
      if (this.#terminal()) {
        this.#groupActionPending = false;
        return;
      }
      try {
        // Hold the flag through the WHOLE transition (a rejoin can await a
        // Welcome for ~40 s): a second escalate mid-rejoin must be dropped, not
        // start an overlapping re-establish.
        await fn();
      } catch (error) {
        this.#onLoud(error);
      } finally {
        this.#groupActionPending = false;
        this.#actOnRemovedSelfRecord();
      }
    }, 0);
    this.#timers.add(timer);
  }

  #scheduleReestablish(reason: string): void {
    this.#scheduleGroupAction(() => this.#rejoinFresh(reason));
  }

  /**
   * A group action ended: take the `removed_self` it caused to be dropped,
   * if any. It is acted on only if its group is still ours AND native says
   * this device is out of it (a resume's catch-up or a fallback join can
   * make an old removal moot); otherwise it is forgotten.
   */
  #actOnRemovedSelfRecord(): void {
    const record = this.#removedSelfRecord;
    if (record === null) return;
    this.#removedSelfRecord = null;
    void this.#confirmRemovedSelf(record);
  }

  async #confirmRemovedSelf(record: {
    groupId: string;
    generation: number;
  }): Promise<void> {
    if (this.#terminal() || this.#groupId !== record.groupId) return;
    const present = await this.#selfInRoster();
    if (this.#terminal() || this.#groupId !== record.groupId) return;
    if (present) {
      console.info("[mls] dropped removal is moot: still in the group", record);
      return;
    }
    console.warn("[mls] acting on a removal dropped mid-action", record);
    this.#scheduleGroupAction(() => this.#onRemovedSelf(), "removed_self");
  }

  /** Any leave or cleanup of `groupId` ends its dropped removal (R2-M3). */
  #forgetRemovedSelf(groupId: string): void {
    if (this.#removedSelfRecord?.groupId === groupId) {
      this.#removedSelfRecord = null;
    }
  }

  async #onRemovedSelf(): Promise<void> {
    // The group removed us (L5). Leave-clean first, then decide. Nothing of
    // it may be resumed: its recency record goes before the delete (D7).
    const groupId = this.#groupId;
    this.#groupId = null;
    this.#resetGroupBuffers();
    this.#deps.bridge.clearResumeRecord(this.#deps.channelId);
    if (groupId) await this.#safeLeave(groupId);

    // AUD-HIGH-1: if this device is STILL an SFU participant, the removal
    // was not our departure — a replayed rejoin intent or a false-positive
    // ghost remove kicked a live member. Rejoin fresh (we are no longer in
    // the roster, so the fresh intent rides the plain admit path), bounded
    // by MAX_REESTABLISH and reset on every successful join — the kick
    // self-heals instead of wedging in RE-SECURING. Called DIRECTLY (we
    // already run inside the single-flight group action; a nested
    // #scheduleReestablish would be dropped). Not in the SFU = genuine call
    // end / our own leave → stay re-securing as before.
    const media = this.#media;
    const self = media?.localIdentity();
    if (media && self && media.sfuParticipants().includes(self)) {
      await this.#rejoinFresh("removed while still in the call — rejoining");
      return;
    }
    this.#toResecuring("removed from the call group");
  }

  async #rejoinFresh(reason: string): Promise<void> {
    const old = this.#groupId;
    this.#groupId = null;
    this.#resetGroupBuffers();
    this.#deps.bridge.clearResumeRecord(this.#deps.channelId); // D7
    if (old) {
      // Local wipe only — we can never remove our own stale leaf
      // (CannotRemoveSelf). Convergence is the DS rejoin affordance's job:
      // if our leaf is still in the roster, the fresh intent below is
      // accepted flagged `rejoin` and a verifying member removes it; the
      // NEXT intent retry then rides the plain admit path. Bounded-loud
      // (RE-SECURING → re-establish cap) if no member serves it.
      await this.#safeLeave(old);
    }
    this.#toResecuring(reason);
    this.#dropModeToNegotiating();

    if (this.#reestablishes >= MAX_REESTABLISH) {
      this.#onLoud(new Error(`re-establish limit reached: ${reason}`));
      return;
    }
    this.#reestablishes++;
    await this.#establish();
  }

  /**
   * §4.4 / M3: a MID-CALL re-establish must drop the mode back to
   * `negotiating` (via `#setMode`, which keeps the publish-gate reason in
   * lockstep — re-securing publishes nothing). Without this, `#callMode`
   * stays `"e2ee"` through the re-establish with no `negotiating` hold on
   * the publish gate, so a session re-securing a group it can no longer
   * vouch for keeps publishing. The banner does not need the mode —
   * `redBannerKind` raises `terminal_loud` on the latch regardless of mode —
   * but `confirmReachable` still keys the terminal escape on `negotiating`,
   * so if the ladder then exhausted at `e2ee` the user would, but for
   * `#latchLoud`'s `loudModeFallback` fold, see a banner whose `held` pause
   * clause covers a live mic and whose escape button does nothing: the
   * exact state this design exists to eliminate, with that fold as the
   * second net.
   * A NATIVELY-confirmed plaintext
   * interlude is exempt — the user authorized plaintext through the native
   * dialog against a real group, and `#resetEnableState` deliberately keeps
   * it publishing through a re-secure. An APP-confirmed interlude
   * (`confirmedVia: "app"`, the in-app escape taken when no usable group
   * existed) is NOT sticky: invariant 1 (plan §5) lets a plaintext window
   * outlive only the group state it was confirmed against, so a re-secure
   * withdraws it to `negotiating` and the lockstep re-holds the gate —
   * the user must confirm again over the NEW group, never inherit a
   * standing plaintext authorization across an epoch they never saw.
   * `interludeStickyAcrossResecure` is the single rule for both sites.
   */
  #dropModeToNegotiating(): void {
    const confirmedInterlude = interludeStickyAcrossResecure(this.#callMode);
    if (!confirmedInterlude && this.#callMode.kind !== "negotiating") {
      this.#setMode({ kind: "negotiating" });
    }
  }

  async #poisonedSuccessor(): Promise<void> {
    // Channel-scoped atomic close+create: POST /mls/groups {supersedes: old}.
    const old = this.#groupId;
    this.#groupId = null;
    this.#resetGroupBuffers();
    // A poisoned group is never resumable (D7).
    this.#deps.bridge.clearResumeRecord(this.#deps.channelId);
    this.#toResecuring("poisoned epoch — migrating to a successor group");
    this.#dropModeToNegotiating(); // §4.4/M3 — same shape as #rejoinFresh

    if (this.#reestablishes >= MAX_REESTABLISH) {
      this.#onLoud(new Error("successor limit reached"));
      return;
    }
    this.#reestablishes++;
    await this.#establish(old ?? undefined);
  }

  #resetGroupBuffers(): void {
    this.#staged = null;
    this.#parkAttempts = 0;
    this.#seen.clear();
    this.#retries.clear();
    this.#identityFetches.clear(); // fresh group ⇒ fresh reconcile budget
    this.#pendingIdentityFetch = null; // D10: fresh group ⇒ no pending fetch/park
    this.#parkedDuringFetch = [];
    this.#identityFetchGen++; // supersede any in-flight fetch timer's re-feed
    this.#inbound = [];
    for (const timer of this.#scheduledAdmits.values())
      if (timer) clearTimeout(timer);
    this.#scheduledAdmits.clear();
    this.#pendingAdmits.clear(); // requests are group-scoped
    this.#recentAdds.clear(); // add observations are group-scoped (§4.8)
    // Remove observations too, and only here: the scheduled serves they
    // guard were just cleared with `#scheduledAdmits`. A serve that already
    // fired can outlive them; its in-lock checks refuse it after any
    // re-entry, same group id or not (`#removeStaleLeaf`).
    this.#removedAtEpoch.clear();
    this.#healAdds.clear();
    this.#rejoinServed.clear(); // so are served-rejoin observations
    this.#lastRosterIdentities.clear();
    // Refused-leaf repairs are group-scoped too: a scheduled Remove dies with
    // its group, and the counters start over on the next one.
    for (const slot of this.#leafRemovals.values()) {
      if (slot.timer) {
        clearTimeout(slot.timer);
        this.#timers.delete(slot.timer);
      }
    }
    this.#leafRemovals.clear();
    this.#leafRemoveFailures.clear();
    this.#leafRepins.clear();
    if (this.#admitRetryTimer) {
      clearTimeout(this.#admitRetryTimer);
      this.#timers.delete(this.#admitRetryTimer);
      this.#admitRetryTimer = null;
    }
    // Enrolment is proven PER GROUP: a fresh group means we must prove our own
    // leaf again, with a fresh deadline for the new ladder. The alarm re-arms
    // with it: a re-establish clears the loud latch (session and UI, see
    // `#resetRotationState`) because the group is being replaced, so its
    // latch-once flag is reset here. Reset it BEFORE `#armEnrolmentAssertion()`:
    // its scheduler returns early while the flag is set, so reset after it,
    // no periodic tick would run for the new group until something called
    // `#assertSelfEnrolled` directly (`#toActive`, or the join ladder's
    // exhaustion). Every path out of a re-establish does one of those, ends in
    // `#onLoud`, or is ended by the re-securing backstop, so the order is not
    // visible on the chip; it is kept because it leaves the tick live. If the
    // new group also fails to enrol us, this assertion latches it loud again.
    this.#enrolmentProven = false;
    this.#enrolmentAlarmed = false;
    this.#armEnrolmentAssertion();
    // A group re-establish is a fresh crypto context (new epoch-0 keys): drop
    // the rotation memos/timers so the next group's first key installs
    // immediately and no stale Add-grace can fire against it.
    this.#resetRotationState();
  }

  // ---- Inbound sink + epoch bookkeeping -------------------------------------

  #onSink = (event: MlsSinkEvent): void => {
    if (this.#terminal()) return;
    if (event.kind === "join_request") {
      void this.#onJoinRequest(event.request, event.rejoin);
      return;
    }
    if (event.kind === "device_revoked") {
      if (event.own) {
        this.#onOwnDeviceRevoked();
      } else if (this.#groupId) {
        // Confirmed against the roster, and against our own native verdict
        // at fire time, by the removal path itself.
        this.#onRemovableLeaf(this.#groupId, event.userId, event.deviceId);
      }
      return;
    }
    // envelope — only our own device's copy (another device acks its own)
    if (event.recipientDeviceId !== this.#deps.deviceId) {
      return;
    }
    this.#enqueue(event.envelope);
  };

  #onEpochAdvanced(outcome: MlsProcessOutcome): void {
    if (outcome.kind === "welcome_joined") {
      // §4.2 / F2: only a Welcome for the LIVE establish's join target adopts
      // the group and proves enrolment — a stale-generation Welcome (a
      // superseded loop's admit landing late, the §1.5 oscillation) must not
      // re-prove enrolment for a join this session has since abandoned, and
      // must never cross-resolve a different generation's wait.
      const verdict = welcomeVerdict({
        welcomeGroupId: outcome.group_id,
        liveGroupId: this.#groupId,
        waitGeneration: this.#welcomeWait?.generation ?? null,
        liveGeneration: this.#establishGeneration,
      });
      if (!verdict.adopt) {
        console.warn(
          "[mls] ignoring a Welcome for a superseded join",
          outcome.group_id,
        );
        return;
      }
      console.info("[mls] welcome adopted", {
        group: outcome.group_id,
        generation: this.#establishGeneration,
        waitInstalled: verdict.resolveWait,
      });
      this.#groupId = outcome.group_id;
      // Not while a startup resume adopts this group: its own verdict
      // decides, and it writes `#joinedGeneration` itself when it goes
      // active. A currency check here could go active beside it (MS2 item
      // 2). A `#joinedGeneration` here would outlive a fallback: its ladder
      // would read itself joined at the loop head and stop before its first
      // intent, amber with no owner (MWA-m1). A `welcomeAdopted` stamp here
      // would win over the fallback's own (first stamp wins).
      if (this.#resumeAdopting !== outcome.group_id) {
        this.#joinTimeline?.stamp("welcomeAdopted");
        this.#joinedGeneration = this.#establishGeneration;
        // W2-M2: NOT `#toActive` yet. Native accepts a Welcome sealed to any
        // held KeyPackage for any intent on the group, so a late-drained one
        // can adopt a stale epoch. `#pump` asks the DS right after this
        // envelope, under the lock, and only its answer goes active.
        this.#welcomeCurrency = {
          groupId: outcome.group_id,
          epoch: outcome.epoch,
          generation: this.#establishGeneration,
        };
      }
      if (verdict.resolveWait) this.#welcomeWait?.resolve(true);
    }
    // Every applied commit of OUR group reaches here: live pushes, the 409
    // rebase body and gap-refetch synthetics alike. The check keeps another
    // group's Removes out (Welcomes are exempt from the `#consume` scoping).
    if (outcome.group_id === this.#groupId) {
      this.#noteRemovedAtEpoch(outcome.removed, outcome.epoch);
    }
    // Record the inbound rotation kind for the rotation classifier, keyed by
    // epoch (Remove-driven iff the outcome carried removed devices —
    // trustworthy on the inbound path). Set synchronously here, BEFORE the
    // async `e2ee:call-keys-changed` for this epoch reaches onLocalKeysChanged,
    // so the classifier always sees it (closes the event-vs-outcome order
    // hazard, audit M1).
    this.#lastInbound = {
      epoch: outcome.epoch,
      removed: (outcome.removed?.length ?? 0) > 0,
    };

    // ME-4: `max_past_epochs` is 0, so a prior announce becomes undecryptable
    // to late processors after ANY epoch change. While a plaintext interlude
    // is locally confirmed, re-announce on each epoch advance so a member who
    // missed the first announce still gets the attribution (bounded by the
    // server ctl rate limit; native-gated by the downgrade-confirmed flag).
    if (
      this.#callMode.kind === "interlude" &&
      this.#callMode.localConfirmed &&
      // The in-app route never announces (native refuses `mls_not_confirmed`).
      this.#callMode.confirmedVia !== "app" &&
      outcome.kind !== "welcome_joined"
    ) {
      void this.#announceDowngrade();
    }
  }

  /** Max-merge `removed` at `epoch` into `#removedAtEpoch` (never lowers). */
  #noteRemovedAtEpoch(
    removed: MlsProcessOutcome["removed"],
    epoch: number,
  ): void {
    for (const device of removed ?? []) {
      const key = `${device.user_id}:${device.device_id}`;
      const known = this.#removedAtEpoch.get(key);
      if (known === undefined || epoch > known) {
        this.#removedAtEpoch.set(key, epoch);
      }
    }
  }

  // ---- Rotation seam (step 4) — the SOLE applyKeys driver (NEW-3) -----------

  /**
   * Drive the local send-key install for one epoch advance — the SOLE
   * `applyKeys` driver (NEW-3). `state.tsx`'s `e2ee:call-keys-changed` loop
   * routes every LOCAL epoch advance here (replacing the 6.3 auto-loop's direct
   * `provider.applyKeys`, wired in step 6); it correlates the epoch with the
   * recorded staged-commit kind / inbound-removed memo and times the local-last
   * send-key install (§1.5):
   *   - Remove-immediate / first-key / fail-safe ⇒ install everything now;
   *   - Add-driven ⇒ install remotes now, defer the local send-key behind an
   *     epoch-fenced ≤2 s grace so lagging receivers advance first.
   * Any newer epoch (or a Remove-immediate) CANCELS an outstanding Add-grace so
   * a stale timer can never regress the send index onto a removed-member-
   * readable epoch (C1 / NEW-1). No-op until `bindMedia` (step 6).
   */
  async onLocalKeysChanged(groupId: string, epoch: number): Promise<void> {
    const media = this.#media;
    if (!media) return;
    // L5: suppress keys-changed for a group we've left (removed_self cleared
    // #groupId); and ignore an unrelated group.
    if (this.#terminal() || groupId !== this.#groupId) return;
    // FA-S2: a push of a deleted startup group's old incarnation, landing
    // after the ladder re-entered the same group id. The floor is read now,
    // not when the delete began (FAR-m2). Checked before `#cancelGrace` for
    // order only, not protection (FAR-n2): while this group is fenced
    // nothing of it has installed since its reset, so no grace timer is
    // pending and the two placements are equivalent.
    const floor = this.#staleKeysFence.has(groupId)
      ? this.#startupAppliedEpochs.get(groupId)
      : undefined;
    if (floor !== undefined && epoch <= floor) {
      console.info("[mls] keys-changed dropped: the deleted group's", {
        groupId,
        epoch,
        floor,
      });
      return;
    }
    // Native epochs are monotonic per group; ignore a stale/reordered lower one
    // (an equal epoch is an idempotent reconnect re-assert, allowed).
    if (epoch < this.#installEpoch) return;

    // NEW-1: a newer epoch supersedes any pending Add-grace local install.
    // BEFORE the identity guard below: a push we drop must still retire the
    // pending grace, or that timer survives with `#installEpoch` still on the
    // OLD epoch, passes its own fence, and installs a superseded local send
    // key — the very regression the fence exists to stop.
    this.#cancelGrace();

    const identity = media.localIdentity();
    if (!identity) return; // token identity not yet minted — cannot match local-last

    // Classify + open the §4.4 rotation window BEFORE fetching keys: we are
    // mid-rotation the moment keys-changed fires, so a transient error on the
    // fetch/install below classifies as recoverable RE-SECURING (not loud). The
    // classification needs only the epoch + memos, not the frame keys.
    const timing = classifyLocalKeyInstall(
      epoch,
      this.#lastOwnWon,
      this.#lastInbound,
      this.#hasLocalKey,
    );
    this.#installEpoch = epoch;
    // Past the floor (checked above): the monotonic check now covers it.
    this.#staleKeysFence.delete(groupId);
    this.#openRotationWindow(timing);
    // Taken BEFORE the fetch: a group replaced during it (a same-id rejoin
    // can reach this very epoch again) must not install this reply.
    const generation = this.#rotationResetGeneration;

    let frameKeys: MlsFrameKeys;
    try {
      frameKeys = await this.#deps.bridge.callFrameKeys(groupId);
    } catch (error) {
      if (this.#replacedSince(generation, error)) return;
      // Fail-closed (§4.2): a native frame-key error surfaces loud/re-securing,
      // never a silent unencrypted send.
      this.#onMediaError(error);
      return;
    }
    // Re-check across the await: a group transition / dispose may have raced.
    if (this.#terminal() || groupId !== this.#groupId) return;
    if (this.#replacedSince(generation)) return;
    // …and so may a NEWER EPOCH. This method is driven fire-and-forget from the
    // native push and is not serialized, so two pushes (an Add at N+1, a Remove
    // at N+2) each await `callFrameKeys` independently and their replies can
    // land out of order. Installing a superseded egress here would walk the
    // send index BACK onto an epoch the member N+2 removed still holds — the
    // same regression the provider's `getKeys()` override closes on the replay
    // side, arriving by a different door. `#installEpoch` has already moved to
    // the newest epoch seen (set before the await), so it is the fence. The
    // Add-grace path double-guards on the same value in `#scheduleGraceLocal`;
    // the immediate path used to have nothing.
    if (this.#installEpoch !== epoch) return;

    // R-1 receive-gap (§7.3): time to install the REMOTE keys is when THIS
    // client becomes able to decrypt peers' new-epoch frames — the observable
    // receive-gap. Classify by whether the epoch is Remove-driven (the same
    // signal the rotation classifier uses).
    const isRemove =
      (this.#lastOwnWon?.epoch === epoch &&
        this.#lastOwnWon.kind === "remove") ||
      (this.#lastInbound?.epoch === epoch && this.#lastInbound.removed);
    const installStart = performance.now();
    // The heal probe's reference, taken BEFORE the installer runs: it posts
    // each entry to the worker and awaits `importKey` between entries, so an
    // error landing mid-install must read as "since this install". Monotonic
    // clock, shared with the error ledger's stamps.
    const installRef = performance.now();

    try {
      if (timing === "immediate") {
        await media.installer.applyKeys(frameKeys, identity);
        if (this.#replacedSince(generation)) return;
        if (this.#installEpoch === epoch) this.#ownSendKeyEpoch = epoch;
        this.#onEpochKeysApplied(
          installRef,
          installEntries(frameKeys, identity, true),
        );
        this.#metrics.recordReceiveGap(
          isRemove,
          performance.now() - installStart,
        );
        this.#onLocalKeyInstalled(epoch);
      } else {
        // Add-grace: remotes now; the local send-key switch is deferred and
        // epoch-fenced (NEW-1). We keep publishing on the OLD local key
        // meanwhile (already installed from the previous epoch).
        await media.installer.applyRemoteKeys(frameKeys, identity);
        if (this.#replacedSince(generation)) return;
        this.#onEpochKeysApplied(
          installRef,
          installEntries(frameKeys, identity, false),
        );
        this.#metrics.recordReceiveGap(
          isRemove,
          performance.now() - installStart,
        );
        this.#scheduleGraceLocal(frameKeys, identity, epoch);
      }
      // D7: the group was live here at this epoch, as of now.
      this.#touchResumeRecord(groupId, epoch);
    } catch (error) {
      if (this.#replacedSince(generation, error)) return;
      this.#onRotationError(error);
    }
  }

  /**
   * Route a failure on the rotation install path.
   *
   * Everything transient takes the §4.4 re-securing debounce — a fetch blip
   * inside a rotation window must not stick the chip loud. ONE failure does
   * not: an egress with no frame key for this device is native affirmatively
   * saying we are not a sender at this epoch, which is the shape a REMOVED leaf
   * takes. Retrying cannot change that answer, and the debounce would be wrong
   * twice over — `noteEncryptionRecovered` clears an amber on ANY remote's
   * encrypted status (a remote publishing a track is enough, and the same
   * `enable` ack replays our keys), and amber keeps publishing meanwhile, under
   * the PREVIOUS epoch's key that the removing members hold.
   *
   * So it goes straight to the terminus: `#dropModeToNegotiating` re-asserts
   * the negotiating publish gate in lockstep (nothing more goes out under the
   * superseded key) and the latch takes a CONTROL origin, which the heal never
   * clears. The latch alone raises the banner: `redBannerKind`'s
   * `terminal_loud` arm reads it regardless of mode (this error class is
   * excluded from `mediaKeyed` in `#latchLoud`, so the chip is
   * `not_encrypted`, never `cannot_verify`). The mode drop is what makes that
   * banner's `held` pause clause true and lets `confirmReachable` admit the
   * Leave / "Stay unencrypted" escape, so this is a terminus the user can act
   * on rather than a hang.
   *
   * `LocalKeyAckError` takes the same terminus (owner ruling, Wave 3): the
   * worker never confirmed THIS epoch's send key (iOS, raw-key mode), so on
   * WebKit the encoder is still on the PREVIOUS key — on a Remove, the key
   * the removed member holds. The debounce would keep publishing under it and
   * any remote's encrypted status would clear the amber. Not retried here,
   * never healed by remote evidence (control origin), and excluded from
   * `mediaKeyed` in `#latchLoud` for the same reason as a missing frame key.
   */
  #onRotationError(error: unknown): void {
    if (
      !(error instanceof MissingLocalFrameKeyError) &&
      !(error instanceof LocalKeyAckError)
    ) {
      this.#onMediaError(error);
      return;
    }
    console.error(
      error instanceof LocalKeyAckError
        ? "[mls] the worker did not confirm the local send key"
        : "[mls] no local frame key for the current epoch",
      error,
    );
    this.#lastError = error;
    this.#dropModeToNegotiating();
    this.#latchLoud(error, "control");
  }

  /**
   * An epoch's keys are applied on the RECEIVE side — `applyKeys` (immediate)
   * or `applyRemoteKeys` (Add-grace: remotes now, our send key deferred). This,
   * not the deferred local install, is the heal probe's reference point: from
   * here every remote's new-index frames either decrypt or raise the one
   * error the worker emits for a freshly validated index. Referencing the
   * local install instead left up to `ADD_GRACE_MS` in which such an error was
   * stamped BEFORE the reference, the index went silent, and a probe would
   * have healed over dead air (diff review, 2026-09-07).
   *
   * `installRef` was taken before the installer ran (review of `9e5fa880`,
   * MED): the installer awaits `importKey` per entry after each post, and an
   * InvalidKey landing between those awaits was stamped before a reference
   * taken here, after it resolved — the index silent, the probe healing over
   * it. `entries` are the pairs the install pushed; a missing-key error for
   * any of them is superseded (`MediaErrorLedger`), which is what keeps a
   * hold caused only by the join-race MissingKey inside the install from
   * outliving the install that answered it.
   */
  #onEpochKeysApplied(
    installRef: number,
    entries: readonly MlsFrameKey[],
  ): void {
    this.#installSeq++;
    this.#lastInstallAt = installRef;
    this.#mediaErrors.noteInstalled(
      entries,
      performance.now(),
      this.#installSeq,
    );
    // The one local fact a join-race hold waits for: this install either
    // filled the slot a held missing key named, or advanced past it.
    this.#resolveJoinRaceHolds();
    // A new epoch's keys under a MEDIA latch: the group re-keyed past the
    // failure (the latch recorded the counter BEFORE this increment, so the
    // "advanced" witness holds by construction here). Give the media plane
    // one settle, then let `loudHealVerdict` judge (`#runHealProbe`). A
    // control latch never heals this way.
    if (this.#loudLatched && this.#loudOrigin === "media") {
      this.#healRetried = false;
      this.#armHealProbe();
    }
  }

  /**
   * Mark the local send-key installed and, until E2EE is enabled, kick a fresh
   * reconcile so the enable gate (step 6) fires promptly once the first key is
   * ready (the periodic tick would otherwise take up to a full interval).
   * `heldEpoch` is the epoch whose local key just installed: the reference the
   * Welcome-window review judges "before our admission" against.
   */
  #onLocalKeyInstalled(heldEpoch: number): void {
    this.#hasLocalKey = true;
    this.#joinTimeline?.stamp("keysInstalled");
    // The heal's `unfilledPairs` judges pre-first-key pairs against the SAME
    // reference the review below uses; the ledger keeps only the first call
    // since its last reset, and with none recorded it counts every pair.
    this.#mediaErrors.noteFirstHeldEpoch(heldEpoch);
    // The Welcome-window misses are judged FIRST, while the joiner escalation
    // below still holds the amber: a miss that counts opens its own hold
    // here, so the amber passes from one to the other with no `false` edge
    // in between (`#refreshMediaHold` is edge-triggered and the chip reads
    // every edge).
    this.#reviewJoinerWindowMisses(heldEpoch);
    // 6.7b MEDIUM-1: installing the FIRST local key is the genuine recovery
    // that closes the joiner window (`!#hasLocalKey` — see #surfaceError /
    // classifyEncryptionError). Clear the awaiting-first-key escalation HERE,
    // driven by the local install itself, so a successful join can never
    // false-latch loud at RESECURE_ESCALATE_MS — and so noteEncryptionRecovered
    // no longer has to (it fires on ANY participant's encrypted status,
    // including a remote's, which does NOT witness our local key).
    // ONLY the joiner escalation: our own first key is no evidence at all
    // about a peer's wrong key (media-E2EE review, 2026-09-08)...
    this.#clearResecureTimer("joiner");
    // ...and the errors it covered are re-judged now that we hold keys.
    // (That review ran above, before this clear: see its comment.)
    this.#firstEstablishDone = true;
    if (!this.#e2eeEnabled) void this.reconcileNow();
  }

  /**
   * Whether the group was replaced (`#resetRotationState`) since an install
   * took `generation`. That install's result, or its error, is the replaced
   * group's: claiming it would mark a send key installed for the group that
   * replaced it (`#hasLocalKey`, so the next reconcile enables E2EE before
   * that group installed anything), and its error would latch that group
   * loud. The provider refuses to land such an install on its own side.
   */
  #replacedSince(generation: number, error?: unknown): boolean {
    if (generation === this.#rotationResetGeneration) return false;
    console.info("[mls] key install outlived its group — dropped", error);
    return true;
  }

  /** Schedule the deferred, epoch-fenced local send-key install (Add-grace). */
  #scheduleGraceLocal(
    frameKeys: MlsFrameKeys,
    identity: string,
    epoch: number,
  ): void {
    const timer = setTimeout(async () => {
      this.#timers.delete(timer);
      if (this.#graceTimer === timer) this.#graceTimer = null;
      // Epoch fence (NEW-1): fire ONLY if still at this epoch. A newer epoch or
      // a Remove-immediate has already cancelled us, but double-guard so a stale
      // timer can never regress the send index back onto an old epoch a removed
      // member can still read.
      if (this.#terminal() || this.#installEpoch !== epoch) return;
      const generation = this.#rotationResetGeneration;
      try {
        await this.#media?.installer.applyLocalKey(frameKeys, identity);
        if (this.#replacedSince(generation)) return;
        if (this.#installEpoch === epoch) this.#ownSendKeyEpoch = epoch;
        this.#onLocalKeyInstalled(epoch);
      } catch (error) {
        if (this.#replacedSince(generation, error)) return;
        this.#onRotationError(error);
      }
    }, ADD_GRACE_MS);
    this.#graceTimer = timer;
    this.#timers.add(timer);
  }

  /** Cancel any outstanding Add-grace local-install timer (NEW-1). */
  #cancelGrace(): void {
    if (this.#graceTimer) {
      clearTimeout(this.#graceTimer);
      this.#timers.delete(this.#graceTimer);
      this.#graceTimer = null;
    }
  }

  // ---- Loud-state debounce (§4.4) -------------------------------------------

  /**
   * Classify a LiveKit `encryptionError` (§4.4): inside a known rotation window
   * ⇒ RE-SECURING with a bounded escalation to loud; outside ⇒ immediately
   * loud. Latches the first loud error. `state.tsx` routes the Room's
   * `encryptionError` here (step 6). Clean rotations never flap because a
   * correctly-graced rotation raises no missing-key error.
   */
  noteEncryptionError(error: unknown): void {
    this.#surfaceError(error);
  }

  /**
   * The Room came back to `Connected` after a reconnect. A heal probe that
   * fired during the reconnect could not judge (`sfuConnected()` false —
   * every remote reads as absent) and its one bounded retry may have fired
   * in the same window; nothing else re-arms it when the reconnect outlasts
   * both, and a latch would stay red until the next epoch (second re-review
   * of the ledger). Under a media latch, arm a fresh settle from here.
   */
  noteSfuReconnected(): void {
    if (this.#terminal() || !this.#media) return;
    if (this.#loudLatched && this.#loudOrigin === "media") {
      this.#healRetried = false;
      this.#armHealProbe();
    }
  }

  /**
   * Route a media-plane error through the §4.4 debounce: inside a known
   * rotation window ⇒ RE-SECURING with a bounded escalation to loud; outside ⇒
   * immediately loud. Shared by the LiveKit `encryptionError` path and the
   * native frame-key error path so a transient blip inside a rotation self-heals
   * (via `noteEncryptionRecovered`) instead of sticking the chip loud.
   */
  #surfaceError(error: unknown): void {
    // Ledgered BEFORE the latched early-return: the heal probe needs to see
    // errors that arrive under the latch (a failure that survives a re-key
    // re-emits once per freshly installed key index).
    const cls = this.#mediaErrors.noteError(
      error,
      performance.now(),
      !this.#hasLocalKey && !this.#firstEstablishDone,
    );
    const media = this.#media;
    if (!media || this.#terminal() || this.#loudLatched) return;

    // The joiner window first, and unchanged: a device that holds NO key of
    // the group yet is missing EVERY index by construction, so its errors are
    // join-in-progress noise, not a verdict to defer. Its escalation is
    // genuinely bounded — `noteEncryptionRecovered` early-returns while
    // `!#hasLocalKey`, so only `#onLocalKeyInstalled`, a local fact, clears
    // it (6.7b, and run 2 of the 2026-09-07 sitting: four missing keys, no
    // latch, correct).
    if (!this.#hasLocalKey) {
      // Kept for review at the first install rather than discarded with the
      // escalation — see `#joinerWindowMisses`.
      if (
        cls.kind === "missing_key" &&
        !this.#joinerWindowMisses.has(cls.pair)
      ) {
        this.#joinerWindowMisses.set(cls.pair, {
          identity: cls.identity,
          error,
        });
      }
      media.onEncryptionState?.("resecuring", error);
      this.#armResecureEscalation(error, "media", "joiner");
      this.#refreshMediaHold();
      return;
    }
    // A decode missing key past that point gets the DEFERRED verdict — and it
    // takes precedence over the rotation window. Inside one, the old order
    // handed it to `#armResecureEscalation`, whose timer `noteEncryptionRecovered`
    // cancels on any participant's SFU-declared status; that is the reverted
    // attempt's exact silent green, and a 3-party call reaches it routinely
    // (every member's leave-grace expires together, so a member that loses
    // the race to serve the Remove sits in a 12 s `arbitration` window across
    // the join race). Which arm the error lands in must not decide whether
    // the bound is real.
    if (
      cls.kind === "missing_key" &&
      (this.#rotationWindow || this.#membershipChangeObserved())
    ) {
      if (this.#holdJoinRace(cls.pair, cls.identity, error)) {
        this.#resolveJoinRaceHolds(); // answered already if we hold that index
      } else {
        // The binding cannot render the amber, so there is no honest way to
        // stay open: take the strict verdict rather than fall through to the
        // rotation arm, whose bound the SFU's echo cancels and whose state
        // this binding would not show either.
        this.#latchLoud(error, "media");
      }
      return;
    }
    if (classifyEncryptionError(this.#rotationWindow, false) === "resecuring") {
      media.onEncryptionState?.("resecuring", error);
      this.#armResecureEscalation(error, "media", "media");
      this.#refreshMediaHold();
    } else {
      this.#latchLoud(error, "media");
    }
  }

  /**
   * Escalate to loud if a RE-SECURING does not resolve within the bound.
   *
   * `reason` is the escalation's CANCEL TOKEN, fixed at the arm and never
   * mutated while the timer is pending: only a clearer that presents the same
   * token may cancel it (`#clearResecureTimer`). There is one timer for the
   * whole media plane and five places that used to clear it unconditionally,
   * and three successive reviews each found the silent-green posture at a
   * DIFFERENT one of them — the structure could not express who was entitled
   * to cancel, so hardening one site only moved the defect. The tokens are:
   *
   *  - `joiner` — errors raised before this device holds ANY key of the group.
   *    Its genuine recovery is our own first key, so only `#onLocalKeyInstalled`
   *    clears it.
   *  - `media` — a decrypt failure after that. NOTHING clears it: the key it
   *    names stays wrong until the next epoch, so the honest ends are the
   *    escalation itself and then `loudHealVerdict`, which has the witnesses
   *    to judge a re-key. An SFU-declared status is not one of them, and
   *    neither is a correction to OUR OWN publication declaration.
   *  - `control` — the local-declaration seam. Cleared by the declaration
   *    being corrected, and by `noteEncryptionRecovered`, as before.
   *
   * Each entry carries its OWN origin, so nothing has to be relabelled: a
   * control escalation latches `control` (never heals) and a media one
   * latches `media` (the heal may judge it), whichever fires first. The
   * "a control failure never heals" upgrade survives as an evidence-based one
   * in `#latchLoud`: a control verdict that reaches its own deadline under an
   * existing media latch upgrades that latch.
   */
  #armResecureEscalation(
    error: unknown,
    origin: LoudLatchOrigin,
    reason: ResecureReason,
  ): void {
    // The first deadline for a reason stands; a second error of the same kind
    // does not walk it forward.
    if (this.#resecure.has(reason)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#resecure.delete(reason);
      this.#refreshMediaHold();
      if (this.#terminal()) return;
      this.#latchLoud(error, origin);
    }, RESECURE_ESCALATE_MS);
    this.#resecure.set(reason, { timer, error, origin });
    this.#timers.add(timer);
    this.#refreshMediaHold();
  }

  /**
   * The media plane was observed encrypted again (LiveKit
   * `participantEncryptionStatusChanged` → encrypted). Clears a transient
   * RE-SECURING before it escalates. `state.tsx` calls this (step 6); a loud
   * latch stays until the session re-establishes the group.
   */
  noteEncryptionRecovered(): void {
    if (this.#loudLatched) return; // loud is terminal until re-establish
    // 6.7b MEDIUM-1: this fires on ANY participant's `encrypted=true`
    // (including a REMOTE peer, which is already encrypted the instant a joiner
    // arrives). A remote's status does NOT witness our OWN first-key install,
    // so during the joiner window (`!#hasLocalKey`) it must NOT clear the
    // awaiting-first-key escalation — otherwise a joiner whose local key never
    // installs would be stranded in amber (paused, no loud terminal / ME-10
    // Leave-Stay banner) forever. Only a genuine LOCAL recovery clears the
    // bound: #onLocalKeyInstalled clears it on the first key, and a post-key
    // rotation-window resecuring (where #hasLocalKey is already true) clears
    // here as before.
    if (!this.#hasLocalKey) return;
    // ...and a MEDIA-plane escalation is not this signal's to cancel at all.
    // It fires on ANY participant's SFU-declared encryption status, which
    // witnesses nothing about whether THIS device can decrypt: an `InvalidKey`
    // raised inside a rotation window was softened to `resecuring` and then
    // cleared by one echo, leaving the chip green over an index the worker had
    // marked invalid — the same posture the 2026-09-08 attempt was reverted
    // for, reachable without touching a missing key. A hard error reports a
    // key that STAYS wrong until the next epoch, so the only honest ends are
    // the local install that replaces it (`#onLocalKeyInstalled` →
    // `#clearResecureTimer`) and the escalation itself (media-E2EE review,
    // 2026-09-08). Control-plane escalations keep the old behavior.
    // ...and it clears NOTHING. Every token now has an evidence-bearing
    // clearer of its own — `joiner` the first local key, `control` the
    // declaration seam, `media` none at all — and this signal is a REMOTE
    // peer's SFU-declared status, which witnesses none of them. It was the
    // last un-evidenced cancel in the file: one peer reporting `encrypted`
    // used to destroy the bound on correcting OUR OWN publication that the
    // SFU still had on record as NONE (media-E2EE review, 2026-09-08).
  }

  /**
   * Open (or refresh) the §4.4 rotation window used to classify errors. The
   * length depends on what opened it (`rotationWindowMs`): grace rotations
   * stay "known" through the grace + a propagation settle; immediate ones
   * just through the settle (receivers still need the commit to propagate
   * before they can decrypt the new index); a submitted commit awaiting
   * arbitration through the submit bound + the settle. A later opener always
   * REPLACES the timer, so the install that ends an arbitration shortens its
   * window to the ordinary settle.
   */
  #openRotationWindow(opened: RotationWindowOpener): void {
    this.#rotationWindow = true;
    if (this.#rotationWindowTimer) {
      clearTimeout(this.#rotationWindowTimer);
      this.#timers.delete(this.#rotationWindowTimer);
    }
    const ms = rotationWindowMs(opened, {
      addGraceMs: ADD_GRACE_MS,
      settleMs: ROTATION_SETTLE_MS,
      submitTimeoutMs: SUBMIT_TIMEOUT_MS,
    });
    const timer = setTimeout(() => {
      this.#rotationWindowTimer = null;
      this.#timers.delete(timer);
      this.#rotationWindow = false;
    }, ms);
    this.#rotationWindowTimer = timer;
    this.#timers.add(timer);
  }

  // ---- The join race: a missing key this device is merely BEHIND on ---------

  /**
   * Record a call-membership change this device OBSERVED (never one it was
   * merely told about): an SFU participant connect/disconnect, a Remove it
   * staged, or an inbound commit it queued but has not applied.
   */
  #noteMembershipObserved(key: string): void {
    if (this.#terminal()) return;
    // Pruned on WRITE as well as on read: every roster transition stamps an
    // entry, and nothing reads the map unless a missing key lands, so a long
    // quiet call would otherwise accumulate one per change for the whole call.
    this.#pruneMembershipObserved();
    this.#membershipObserved.set(key, performance.now());
  }

  /**
   * Drop observations that have lapsed. Stamped on the MONOTONIC clock, like
   * every other media-plane stamp (`MediaErrorLedger`): a wall clock stepping
   * BACK would pin the window open, and one jumping FORWARD would close it
   * under a legitimate join race and hand the error to the immediate-loud arm.
   */
  #pruneMembershipObserved(): void {
    const now = performance.now();
    for (const [key, at] of this.#membershipObserved) {
      if (now - at > MEMBERSHIP_OBSERVED_MS) {
        this.#membershipObserved.delete(key);
      }
    }
  }

  /** Whether a membership change this device observed could still be landing. */
  #membershipChangeObserved(): boolean {
    this.#pruneMembershipObserved();
    return this.#membershipObserved.size > 0;
  }

  /**
   * DEFER the verdict on a decode missing key raised while a membership
   * change this device observed could still be landing.
   *
   * The error says the worker judged a frame at a key index this side does
   * not hold. During an epoch change that is the join race: the member that
   * SERVES the change commits and installs first, so every non-serving member
   * can hear the new index before its own copy of that commit is applied (leg
   * 3a, 2026-09-07 — the receiver stayed red for the rest of the call while
   * that peer's frames decrypted again 3.6 s later, and because a missing key
   * NAMES its participant the heal's only witness was a bystander that never
   * churns). Outside one it means a commit was withheld from this device and
   * its media is being dropped. The two are indistinguishable AT THE ERROR;
   * exactly one local fact separates them afterwards — whether the install
   * that fills the named slot ever arrives.
   *
   * So neither verdict is taken here. The error is HELD, the chip is driven
   * amber (`#setMediaHold` — never green: a hold is precisely "this device
   * cannot vouch for that peer's frames right now"), and a private deadline
   * latches it loud with the ORIGINAL error unless local evidence answers it
   * first. The deadline is taken from the FIRST error for a pair and never
   * refreshed, so a stream of failures cannot walk the bound forward.
   *
   * 🔴 This must never become a `classifyEncryptionError` arm again. The
   * 2026-09-08 attempt classified the same error as RE-SECURING and cited
   * `RESECURE_ESCALATE_MS` as its bound; that bound does not exist
   * (`#resecureTimer` is cancelled by `noteEncryptionRecovered()`, which fires
   * on ANY participant's SFU-declared encryption status, and by
   * `#onLocalKeyInstalled()`), and the media-plane `resecuring` state never
   * reached the chip — so the suppressed error read as a SILENT GREEN over
   * dropped frames, and it was reverted for being worse than the bug.
   */
  #holdJoinRace(pair: string, identity: string, error: unknown): boolean {
    // Fail closed: the amber is the whole reason a deferral is not the
    // reverted attempt's silent green, so a binding that cannot render it
    // gets the strict verdict instead of an invisible one.
    if (!this.#media?.onMediaHold || !this.#media.onEncryptionState) {
      return false;
    }
    if (this.#joinRaceHolds.has(pair)) return true; // the first deadline stands
    this.#joinRaceHolds.set(pair, {
      identity,
      error,
      timer: this.#armHoldDeadline(pair, error, JOIN_RACE_DEFER_MS),
      remainingMs: JOIN_RACE_DEFER_MS,
      armedAt: performance.now(),
    });
    this.#media.onEncryptionState?.("resecuring", error);
    console.info(`[mls] join-race hold armed for ${pair}`);
    return true;
  }

  /**
   * Answer every open join-race hold that local evidence now settles.
   *
   * EXACTLY TWO facts resolve a hold, both local:
   *  - the `MediaErrorLedger` no longer counts the pair uncovered — an
   *    install THIS device performed pushed that pair, or advanced past it by
   *    filling a slot it did not already hold. (Only an advancing install
   *    counts: LiveKit re-pushes every key it already holds on each worker
   *    `enable` ack, and that replay proves nothing.) The key material comes
   *    from a natively verified commit, so a hostile DS cannot mint it;
   *  - the named sender is gone from a CONNECTED SFU: it is sending nothing
   *    this device could be silently dropping. Gated on `sfuConnected()`,
   *    because a full LiveKit reconnect empties `remoteParticipants` and would
   *    otherwise read every sender as absent — the same guard `errorSince`
   *    and the heal probe already take.
   *
   * Nothing else. In particular NOT `noteEncryptionRecovered()`, NOT
   * `#onLocalKeyInstalled()`, NOT `#clearResecureTimer()`, and no DS or SFU
   * message: a hold no install answers goes loud on its own deadline.
   */
  #resolveJoinRaceHolds(): void {
    if (this.#joinRaceHolds.size > 0) {
      const media = this.#media;
      // No binding, or a Room mid-reconnect: the SFU set is not readable, so
      // presence is not a fact here at all.
      const readable = !!media && media.sfuConnected?.() !== false;
      const present = new Set(readable ? media.sfuParticipants() : []);
      for (const [pair, hold] of [...this.#joinRaceHolds]) {
        // The worker raises a decode missing key ONLY for an EMPTY ring slot,
        // and no path ever empties one for the life of a worker, so a pair
        // this side has since filled cannot be a stale generation's — the
        // question the epoch never has to enter. (An earlier cut gated this on
        // `#installEpoch >= WORKER_KEYRING_SIZE`, which is the GROUP's epoch
        // rather than this worker's ring occupancy: a device Welcomed into a
        // call at epoch 20 has filled ONE slot, and the guard disabled the fix
        // from its first install — a guaranteed loud latch on the exact role
        // the live legs use. Removed, media-E2EE review 2026-09-08.)
        if (
          this.#mediaErrors.pairFilledAtSeq(hold.identity, pair) !== undefined
        ) {
          this.#cancelHoldTimer(hold);
          this.#joinRaceHolds.delete(pair);
          console.info(
            `[mls] join-race hold resolved for ${pair}: this side installed ` +
              `that exact index, which re-validates it`,
          );
          continue;
        }
        // Out of the GROUP, not merely out of the SFU: a device with no leaf
        // holds no key of this group and gets no future one, so the index it
        // failed at can never be filled and the hold has no verdict left to
        // reach. Judged on the verified roster diff (`#lastRosterIdentities`),
        // which is natively verified group state rather than an SFU claim —
        // without it a hold whose sender is Removed pins the chip amber for
        // the rest of an otherwise healthy call (media-E2EE review,
        // 2026-09-08).
        // ...and only for a sender that is ALSO gone from a readable SFU.
        // A device whose leaf was removed while it stays connected and keeps
        // publishing is still sending into the index the worker marked
        // invalid; resolving there was a green chip over exactly that, and it
        // is DS-schedulable (relay any Remove for the bystander, or wait out
        // a ghost-divergence). That device belongs to the non-enrolled
        // `mixed` path, which is the honest red (media-E2EE review,
        // 2026-09-08).
        if (
          readable &&
          !present.has(hold.identity) &&
          this.#lastRosterIdentities.size > 0 &&
          !this.#lastRosterIdentities.has(stripLeg(hold.identity))
        ) {
          this.#cancelHoldTimer(hold);
          this.#joinRaceHolds.delete(pair);
          console.info(
            `[mls] join-race hold resolved for ${pair}: the sender is no ` +
              `longer in the group, so that index can never be filled`,
          );
          continue;
        }
        // Still a member, but gone from the SFU: its frames are gone with it,
        // so the deadline has nothing to judge — SUSPEND it rather than
        // resolve it. The worker never prunes a participant's key handler, so
        // the index it marked invalid is still invalid when that identity
        // returns, and a hostile SFU can mint a departure at will; a
        // resolution here would be a green chip over an index nothing
        // re-validated. The REMAINING budget is banked, never refreshed.
        const gone = readable && !present.has(hold.identity);
        if (gone) {
          if (hold.timer) {
            // Monotonic, like every other media-plane stamp: a wall clock
            // stepping FORWARD (a resume, an NTP correction) would clamp the
            // budget to zero and latch loud on a healthy sender, and one
            // stepping BACK would grow it past its original bound.
            hold.remainingMs = Math.max(
              0,
              hold.remainingMs - (performance.now() - hold.armedAt),
            );
            this.#cancelHoldTimer(hold);
            hold.timer = null;
            console.info(
              `[mls] join-race hold suspended for ${pair}: the sender left ` +
                `the SFU with that index still unfilled ` +
                `(${hold.remainingMs}ms of the bound left)`,
            );
          }
        } else if (!hold.timer && readable) {
          // Only on POSITIVE evidence that the sender is back: mid-reconnect
          // the SFU set is not readable at all, and re-arming there would
          // eventually latch loud naming a sender that genuinely left.
          hold.armedAt = performance.now();
          hold.timer = this.#armHoldDeadline(
            pair,
            hold.error,
            hold.remainingMs,
          );
          console.info(
            `[mls] join-race hold re-armed for ${pair}: the sender is back ` +
              `and that index is still unfilled ` +
              `(${hold.remainingMs}ms of the bound left)`,
          );
        }
      }
    }
    this.#refreshMediaHold();
  }

  /**
   * Re-judge every missing key heard before this device held any key of the
   * group, now that the first install has landed.
   *
   * The install carries the epoch we were admitted into (and, past a Welcome,
   * its `previous`), so in the ordinary case it fills exactly the indexes the
   * members were sending at while we joined and every one of these is
   * answered here. A pair it did NOT fill is an index this side still cannot
   * decrypt: the sender moved on while we were joining — in which case our
   * copy of that commit lands within the bound and answers it — or the commit
   * was withheld, in which case the hold reaches its deadline and goes loud.
   * Either way it gets a verdict instead of being discarded with the joiner
   * escalation.
   *
   * ONE exemption, the false-red guard: an unfilled index that one of the
   * epochs BEFORE `heldEpoch` used (`joinWindowMissPredatesEpoch`). Those
   * frames predate our admission, nothing will ever fill that index, and the
   * ordinary Welcome produces them (Add-grace keeps members at E-1), so a
   * verdict there would be a red on every join.
   *
   * Runs BEFORE the joiner escalation is cleared (`#onLocalKeyInstalled`), so
   * a counted miss's hold is open while that escalation's amber still is.
   */
  #reviewJoinerWindowMisses(heldEpoch: number): void {
    if (this.#joinerWindowMisses.size === 0) return;
    const pending = [...this.#joinerWindowMisses];
    this.#joinerWindowMisses.clear();
    const unanswered = pending.filter(
      ([pair, { identity }]) =>
        this.#mediaErrors.pairFilledAtSeq(identity, pair) === undefined,
    );
    if (unanswered.length === 0) return;
    const predates = unanswered.filter(([pair]) =>
      joinWindowMissPredatesEpoch(pairKeyIndex(pair), heldEpoch),
    );
    const counted = unanswered.filter(
      ([pair]) => !joinWindowMissPredatesEpoch(pairKeyIndex(pair), heldEpoch),
    );
    if (predates.length > 0) {
      console.info(
        `[mls] join-window misses from before epoch ${heldEpoch}, exempt`,
        predates.map(([pair]) => pair),
      );
    }
    if (counted.length === 0) return;
    console.warn(
      `[mls] join-window misses the first install (epoch ${heldEpoch}) did ` +
        `not answer, held for a verdict`,
      counted.map(([pair]) => pair),
    );
    // A latch is already the strictest reading, and a dead session reports
    // nothing (`#surfaceError` takes the same two exits).
    if (!this.#media || this.#terminal() || this.#loudLatched) return;
    for (const [pair, { identity, error }] of counted) {
      if (!this.#holdJoinRace(pair, identity, error)) {
        // No amber to show a deferral with: the strict verdict, as
        // `#surfaceError` takes it (it also drops the joiner escalation).
        this.#latchLoud(error, "media");
        return;
      }
    }
    // A sender already gone from the SFU, or from the group, is settled
    // here exactly as for a hold armed after the window.
    this.#resolveJoinRaceHolds();
  }

  /** Stop a hold's deadline without deciding anything. */
  #cancelHoldTimer(hold: {
    timer: ReturnType<typeof setTimeout> | null;
  }): void {
    if (!hold.timer) return;
    clearTimeout(hold.timer);
    this.#timers.delete(hold.timer);
  }

  /**
   * The private deadline that latches `error` loud if nothing answers it.
   * `budgetMs` is what is LEFT of the original bound, never a fresh one: a
   * hold suspends and re-arms on SFU presence, so refreshing it here would let
   * a peer whose connection flaps faster than the bound — or a hostile SFU
   * minting departures — keep the loud verdict permanently deniable
   * (media-E2EE review, 2026-09-08).
   */
  #armHoldDeadline(
    pair: string,
    error: unknown,
    budgetMs: number,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => {
        this.#timers.delete(timer);
        this.#joinRaceHolds.delete(pair);
        if (this.#terminal()) return;
        console.warn(
          `[mls] join-race hold expired for ${pair}: no install filled that ` +
            `index within ${JOIN_RACE_DEFER_MS}ms`,
        );
        this.#latchLoud(error, "media");
      },
      Math.max(0, budgetMs),
    );
    this.#timers.add(timer);
    return timer;
  }

  /**
   * Drop every open hold without a verdict: a loud latch supersedes them (it
   * is already the strictest reading), and a re-establish replaces the group
   * and every key index a hold could still be waiting for. The record of what
   * this device WATCHED happen is not touched — that outlives a latch, and
   * only a group replacement invalidates it (`#resetRotationState`).
   */
  #clearJoinRaceHolds(): void {
    for (const hold of this.#joinRaceHolds.values()) {
      this.#cancelHoldTimer(hold);
    }
    this.#joinRaceHolds.clear();
    this.#refreshMediaHold();
  }

  /**
   * Surface to the chip (edge-triggered) whether this device can currently
   * vouch for the media plane: false while ANY join-race hold is open or any
   * re-securing escalation is pending.
   *
   * The escalation is included because `chipState`'s own `resecuring` input
   * reads the session LIFECYCLE state, so the media-plane `resecuring` this
   * session reports through `onEncryptionState` reached nothing at all — a
   * missing key raised INSIDE a rotation window took that arm, said
   * "resecuring", and left the chip reading Encrypted while the worker
   * dropped that peer's frames. In a 3-party call that arm is not rare: every
   * member's leave-grace expires at once and they race to serve the Remove,
   * so a loser sits inside a 12 s `arbitration` window across exactly the
   * join race (media-E2EE review, 2026-09-08).
   */
  #refreshMediaHold(): void {
    const active = this.#joinRaceHolds.size > 0 || this.#resecure.size > 0;
    if (this.#mediaHoldSurfaced === active) return;
    this.#mediaHoldSurfaced = active;
    this.#media?.onMediaHold?.(active);
  }

  /**
   * Latch loud. `origin` decides whether the latch can ever heal short of a
   * re-establish: only a `media` latch (a LiveKit `encryptionError` or a
   * native key-path error, outside every window or escalated) records the
   * failing participant and its tracks for `loudHealVerdict`; a `control`
   * latch (the default — failed ladder, destroyed envelope, plaintext-recorded
   * local publications, terminal session failure) is terminal as before.
   */
  #latchLoud(error: unknown, origin: LoudLatchOrigin = "control"): void {
    if (this.#loudLatched) {
      // A control verdict that reached its OWN deadline under an existing
      // media latch upgrades it: a control failure never heals. Evidence-
      // based, unlike the old shared-origin upgrade, which fired merely
      // because a control escalation had been ARMED and so turned any media
      // latch that happened to overlap a routine unmute into a permanent red.
      if (origin === "control" && this.#loudOrigin === "media") {
        this.#loudOrigin = "control";
        this.#loudOriginatingPair = null;
        // The banner and the UI's clear protocol both key on the latched
        // object, so the control error has to become it. `state.tsx`'s latch
        // is idempotent-first and its clear is identity-matched, so this is
        // ONE `loud` carrying `replaces: previous` — the UI swaps the latched
        // object in a single write. The old `clear(previous)` + `loud(error)`
        // pair had a two-write window with NO latch at all (a frame where the
        // chip read amber with no banner, `storeOwnerMismatch` flapped and any
        // effect consumer could sample a green) while the session stayed
        // terminally latched — the exact "parked behind a chip" state
        // `modeUnderLoudLatch` exists to prevent (media-E2EE review,
        // 2026-09-08; single-emit fold 2026-09-20).
        // `mediaKeyed: false` — NOT re-snapshotted: the media plane already
        // FAILED at the original media latch, so a keyed-looking send side
        // now proves nothing and the chip must never soften to "can't verify"
        // over a plane the worker reported broken.
        const previous = this.#loudError;
        this.#loudError = error;
        this.#media?.onEncryptionState?.("loud", error, {
          origin: "control",
          mediaKeyed: false,
          replaces: previous,
        });
        this.#clearHealProbe();
        console.warn(
          "[mls] loud latch upgraded to control: a control-plane verdict " +
            "reached its deadline under a media latch",
        );
      }
      return;
    }
    // A disposed session reports nothing: the abort `dispose()` just fired
    // surfaces as a thrown request, and `disconnect()` has already cleared
    // the encryption-error signal this would otherwise re-latch into the
    // NEXT call's chip.
    if (this.#state === "closed") return;
    this.#loudLatched = true;
    this.#loudOrigin = origin;
    this.#loudError = error;
    this.#loudLatchedAt = Date.now();
    this.#loudLatchedInstallSeq = this.#installSeq;
    // Send-side witness, snapshotted HERE — before `loudModeFallback` below
    // folds the mode to `negotiating` (after which `#e2eeEnabled` reads false
    // under every latch and the fact is gone). "Keyed" = E2EE is on, this
    // device holds a frame key, and its local publications are not recorded
    // plaintext by the SFU. A `MissingLocalFrameKeyError` is excluded by
    // class: both flags still read true on it, yet the CURRENT epoch's key
    // is exactly what is absent (a removed leaf), so a naive snapshot would
    // read keyed and be wrong. Every un-keyed control latch (first-join
    // ladder spent, re-establish caps after `#resetRotationState`) reads
    // false here by construction. A `LocalKeyAckError` is excluded for the
    // same reason: the flags read true from the previous epoch's key, and the
    // current one is exactly what the worker never confirmed.
    const mediaKeyed =
      !(
        typeof error === "object" &&
        error !== null &&
        this.#fatalMediaErrors.has(error)
      ) &&
      !(error instanceof LocalKeyAckError) &&
      this.#e2eeEnabled &&
      this.#hasLocalKey &&
      !this.#localDeclarationPlain &&
      !(error instanceof MissingLocalFrameKeyError);
    // The heal witness set, keyed by DEVICE (a `:screen` leg shares its
    // owner's MLS member key, so a withheld key fails both and the leg's
    // error may land first; witnessing the owner — present = any SFU identity
    // of that device, SIDs = the union over device + legs — keeps a sharer
    // ending its share from reading as "the failing peer left" while its
    // primary still drops silently). The device the error named when the
    // worker's message carried one, else every remote device present now.
    this.#loudPeers = new Map();
    if (origin === "media") {
      const named = cryptorErrorParticipant(error);
      const local = this.#media?.localIdentity();
      const devices =
        named !== undefined
          ? [stripLeg(named)]
          : (this.#media?.sfuParticipants() ?? [])
              .map((identity) => stripLeg(identity))
              .filter((device) => device !== local);
      for (const device of devices) {
        if (!this.#loudPeers.has(device)) {
          this.#loudPeers.set(
            device,
            new Set(this.#deviceTrackSids(device) ?? []),
          );
        }
      }
    }
    // The pair a decode missing key named is the only witness a BYSTANDER
    // latch can ever produce for the heal (`originatingPairRefilled`).
    const originating = origin === "media" ? classifyMediaError(error) : null;
    this.#loudOriginatingPair =
      originating?.kind === "missing_key"
        ? { identity: originating.identity, pair: originating.pair }
        : null;
    this.#clearHealProbe();
    // Loud FIRST, then drop the amber. `state.tsx` writes `callMediaHold` and
    // `callEncryptionLatch` in separate, unbatched Solid setters, so clearing
    // the holds first leaves an intermediate state where neither is set and
    // `chipState` computes a green — no paint happens between them, but any
    // effect or memo consumer (a live-leg sampler) can read it.
    this.#media?.onEncryptionState?.("loud", error, { origin, mediaKeyed });
    // The strictest reading has now been taken about the MEDIA plane, so
    // nothing there is left to defer. The `control` escalation is NOT
    // subsumed: it bounds the correction of our OWN declaration, which this
    // verdict says nothing about, and force-clearing it left a publication the
    // SFU still records as NONE with no bound on fixing it — and made the
    // evidence-based upgrade below unreachable from the timer that was
    // supposed to trigger it (media-E2EE review, 2026-09-08).
    this.#clearJoinRaceHolds();
    this.#clearResecureTimer("joiner");
    this.#clearResecureTimer("media");
    // A loud verdict after the mode reached `e2ee` used to leave the chip red
    // with NO banner and no escape: the loud rule of the day and
    // `confirmPlaintext` both keyed on `negotiating`. The banner no longer
    // does — `redBannerKind` raises `terminal_loud` on the latch regardless
    // of mode — but `confirmReachable` still guards the terminal escape on
    // `negotiating`, and at `e2ee` the publish gate is EMPTY under a banner
    // whose pause clause reads `held`. Fold it into that shape
    // (`loudModeFallback`) — serialized on the mode chain so an in-flight
    // transition cannot clobber it — which re-asserts the negotiating publish
    // gate in lockstep (fail-closed: the banner says publishing should be
    // paused, and it is) and admits the same Leave / Stay-unencrypted choice
    // as a failed negotiation.
    const fallback = loudModeFallback(this.#callMode);
    if (fallback) this.#setModeChained(fallback);
  }

  /**
   * Cancel a pending escalation, but only one this caller is evidence FOR.
   * `reason` omitted is a force-clear, and after the media latch stopped
   * subsuming the control seam there is exactly ONE caller left entitled to
   * it: a group re-establish, which replaces every key those escalations were
   * waiting on. Returns whether anything was cancelled.
   */
  #clearResecureTimer(reason?: ResecureReason): boolean {
    const reasons: ResecureReason[] =
      reason !== undefined ? [reason] : [...this.#resecure.keys()];
    let cleared = false;
    for (const key of reasons) {
      const pending = this.#resecure.get(key);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.#timers.delete(pending.timer);
      this.#resecure.delete(key);
      cleared = true;
    }
    if (cleared) this.#refreshMediaHold();
    return cleared;
  }

  /** Forget a loud latch and everything the heal probe recorded for it. */
  #clearLoudLatch(): void {
    this.#clearHealProbe();
    this.#loudLatched = false;
    this.#loudOrigin = "control";
    this.#loudError = undefined;
    this.#loudPeers = new Map();
    this.#healRetried = false;
    this.#loudLatchedAt = 0;
    this.#loudLatchedInstallSeq = -1;
    this.#loudOriginatingPair = null;
    this.#mediaErrors.forgetHardError();
  }

  /**
   * Every track SID a DEVICE publishes across its primary identity and its
   * screen legs, or null when the binding cannot say (fail-closed for the heal
   * witness: null never reads as "all new").
   */
  #deviceTrackSids(device: string): string[] | null {
    const media = this.#media;
    if (!media?.participantTrackSids) return null;
    const sids: string[] = [];
    for (const identity of media.sfuParticipants()) {
      if (stripLeg(identity) === device) {
        sids.push(...media.participantTrackSids(identity));
      }
    }
    return sids;
  }

  #clearHealProbe(): void {
    if (this.#healTimer) {
      clearTimeout(this.#healTimer);
      this.#timers.delete(this.#healTimer);
      this.#healTimer = null;
    }
  }

  /**
   * Arm (or re-arm — a newer install supersedes) the one-shot heal probe,
   * `LOUD_HEAL_SETTLE_MS` after a new local key install under a media latch.
   * Generation-guarded: a probe that is already past its await when a newer
   * install lands cannot act on the stale world.
   */
  #armHealProbe(): void {
    this.#clearHealProbe();
    const generation = ++this.#healGeneration;
    this.#healArmedAt = Date.now();
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#healTimer === timer) this.#healTimer = null;
      void this.#runHealProbe(generation);
    }, LOUD_HEAL_SETTLE_MS);
    this.#healTimer = timer;
    this.#timers.add(timer);
  }

  /**
   * Judge a media latch after the settle (`loudHealVerdict`, peer-scoped —
   * see its doc for why "no error since the install" alone is not enough).
   * On `heal`: forget the latch, clear the UI's latched error, and restore
   * the `e2ee` label only when the mode is the folded `negotiating` with Room
   * E2EE on and no `mixed` pause held (never label `e2ee` over a held mixed
   * gate or from an interlude); otherwise a reconcile lets the existing
   * machinery drive. Publishing resumes only through the `#setMode` lockstep,
   * with Room E2EE on and the current epoch's local key installed.
   */
  async #runHealProbe(generation: number): Promise<void> {
    if (!this.#loudLatched) return;
    const result = this.#state === "active" ? await this.reconcileNow() : null;
    if (generation !== this.#healGeneration || !this.#loudLatched) return;
    if (
      this.#state !== "active" ||
      !result ||
      this.#media?.sfuConnected?.() === false
    ) {
      // Could not judge (a transient roster fetch failure, the session
      // mid-re-establish, or the Room mid-reconnect with every remote read
      // as absent): one bounded re-arm per install, then wait for the next
      // epoch — exactly the flaky path the heal exists for.
      if (!this.#healRetried) {
        this.#healRetried = true;
        this.#armHealProbe();
      }
      return;
    }
    const media = this.#media;
    if (!media) return;
    const sfuDevices = new Set(
      media.sfuParticipants().map((identity) => stripLeg(identity)),
    );
    // The settle must run from the LATEST of the last key install and the
    // most recent observed re-Add of a present witness: a probe armed by the
    // Remove epoch's install can otherwise fire the moment its own reconcile
    // observes the rejoiner's Add, before a single frame under the new key
    // has been judged (leg 9, 2026-09-07 — a 10 s false green over a key that
    // was still wrong). The roster diff re-arms the probe on such an Add
    // (`#reconcileOnce`), which also aborts THIS probe through the generation
    // check after its own reconcile; a re-Add observed after this probe was
    // armed therefore only ever reaches the verdict as `settleElapsed: false`
    // in a race, and holds.
    const peers = [...this.#loudPeers].map(([device, latchedSids]) => {
      // Device-scoped: the owner or any of its legs still in the SFU counts.
      const present = sfuDevices.has(device);
      // From the verified roster diff only — see `#healAdds`.
      const addedAt = this.#healAdds.get(device);
      // Absent accessor ⇒ null ⇒ not "all new" (fail-closed); publishing
      // nothing is neither "left" nor "re-keyed".
      const sids = present ? this.#deviceTrackSids(device) : [];
      return {
        present,
        addedAt,
        readdedAfterLatch:
          addedAt !== undefined && addedAt > this.#loudLatchedAt,
        sidsAllNew:
          sids !== null &&
          sids.length > 0 &&
          sids.every((sid) => !latchedSids.has(sid)),
      };
    });
    const settleElapsed = latestPresentAddedAt(peers) <= this.#healArmedAt;
    const sfuIdentities = new Set(media.sfuParticipants());
    const inputs = {
      origin: this.#loudOrigin,
      latchedInstallSeq: this.#loudLatchedInstallSeq,
      installSeq: this.#installSeq,
      errorSinceInstall: this.#mediaErrors.errorSince(
        this.#lastInstallAt,
        (identity) => sfuIdentities.has(identity),
      ),
      settleElapsed,
      rosterConsistent:
        result.nonEnrolled.length === 0 && result.pending.length === 0,
      peers,
      // Strictly after the latch: the pair must have been filled by an
      // install this latch did not already contain, or the clause would be
      // true at latch time (the reverted attempt's mistake — the worker
      // raises the error precisely because our `setKey` had not landed).
      // Any PRESENT sender with an index we never filled holds the heal, not
      // just the latch's own: a different peer silenced earlier is invisible
      // to `errorSinceInstall`, because the ledger's advance rule forgives its
      // pair once any install advances us for that sender.
      unfilledElsewhere: [...sfuIdentities].some(
        (identity) => this.#mediaErrors.unfilledPairs(identity).length > 0,
      ),
      originatingPairRefilled:
        this.#loudOriginatingPair !== null &&
        (this.#mediaErrors.pairFilledAtSeq(
          this.#loudOriginatingPair.identity,
          this.#loudOriginatingPair.pair,
        ) ?? -1) > this.#loudLatchedInstallSeq &&
        // ...and that sender has no OTHER index still unfilled. Re-validating
        // the one the latch named proves nothing if the sender has since moved
        // on to an index we never got: `errorSinceInstall` cannot see it (the
        // ledger's advance rule forgives the later pair) and the worker emits
        // nothing more once it has silenced an index.
        // Every index this sender failed at that we still have not filled,
        // exempting only what it sent BEFORE this device held any key of the
        // group — those are unfillable by construction (native snapshots
        // `previous` only across a commit it applied), and counting them
        // pinned the heal off for the life of the group on exactly the
        // receiver role leg 3a used. Exempting everything before the LATCH
        // instead was far wider and let the heal clear over an index the
        // sender failed at earlier in the same call and is still using
        // (media-E2EE reviews, 2026-09-08). `#missing` carries the same H1
        // exemption.
        this.#mediaErrors.unfilledPairs(this.#loudOriginatingPair.identity)
          .length === 0,
    };
    const verdict = loudHealVerdict(inputs);
    if (verdict !== "heal") {
      // A held latch leaves a trace too: a live leg that stays red must be
      // attributable to the witness that held it.
      const devices = [...this.#loudPeers.keys()];
      console.info("[mls] loud latch held", {
        ...inputs,
        peers: peers.map((peer, i) => ({ device: devices[i], ...peer })),
        uncoveredMissingKeys: this.#mediaErrors.uncoveredPairs(),
      });
      return;
    }
    console.info(
      `[mls] loud latch healed: the group re-keyed past the failure and ` +
        `every device it could have come from left or re-published under ` +
        `the new epoch: ${[...this.#loudPeers.keys()].join(", ")}`,
    );
    const error = this.#loudError;
    this.#clearLoudLatch();
    media.onEncryptionState?.("clear", error);
    if (
      this.#callMode.kind === "negotiating" &&
      this.#e2eeEnabled &&
      !this.#mixPaused
    ) {
      this.#setModeChained({ kind: "e2ee" });
    } else {
      void this.reconcileNow();
    }
  }

  /**
   * Fail-closed handling of a native frame-key / install error on the rotation
   * path (§4.2): record + surface it (RE-SECURING inside the rotation window it
   * is raised in, else loud) — never a silent unencrypted send.
   */
  #onMediaError(error: unknown): void {
    console.error("[mls] rotation key path failed", error);
    this.#lastError = error;
    this.#surfaceError(error);
  }

  /** Reset all rotation/media bookkeeping on a group re-establish or teardown. */
  #resetRotationState(): void {
    this.#cancelGrace();
    if (this.#rotationWindowTimer) {
      clearTimeout(this.#rotationWindowTimer);
      this.#timers.delete(this.#rotationWindowTimer);
      this.#rotationWindowTimer = null;
    }
    // Record whether this reset is throwing away a verdict nobody reached.
    if (
      this.#joinRaceHolds.size > 0 ||
      this.#resecure.has("media") ||
      (this.#loudLatched && this.#loudOrigin === "media")
    ) {
      console.warn(
        "[mls] re-establish discarded an outstanding media verdict",
        {
          holds: this.#joinRaceHolds.size,
          escalating: this.#resecure.has("media"),
          latched: this.#loudLatched,
        },
      );
    }
    this.#clearResecureTimer();
    this.#clearJoinRaceHolds();
    this.#joinerWindowMisses.clear();
    this.#membershipObserved.clear();
    this.#rotationWindow = false;
    // A re-establish is the terminus a loud latch waits for: the group is
    // being replaced, the mode has dropped to `negotiating` (gate held) and
    // the ladder either succeeds — then the chip must be allowed to go green
    // honestly — or exhausts into `#onLoud`, which latches again. The UI's
    // `callEncryptionLatch` follows the session's latch instead of outliving
    // it (it used to stay set until disconnect, leaving a successfully
    // re-established call red with no banner and no escape).
    //
    // EXCEPT once a fatal media-plane error was noted (`#fatalNoted`): what
    // failed is this device's own media path (a dead worker, a lost key push,
    // a sender that never got its transform), which no new group repairs.
    // The latch then survives every re-establish and ends only with the
    // session, so a fatal error `state.tsx` replays at `start()` is not wiped
    // by the join route's reset (re-review MAJOR-2). Everything else here
    // still runs.
    if (!(this.#loudLatched && this.#fatalNoted)) {
      if (this.#loudLatched && this.#loudError !== undefined) {
        this.#media?.onEncryptionState?.("clear", this.#loudError);
      }
      this.#clearLoudLatch();
    }
    // The group and its key indexes are being replaced: a missing-key record
    // for one of the old group's pairs would otherwise hold every later latch
    // until an install that can never come.
    this.#mediaErrors.reset();
    // The group is being REPLACED, so the provider must stop holding its keys:
    // otherwise `getKeys()` keeps serving the outgoing group's local send key
    // — the one the members who removed us hold — and every LiveKit `enable`
    // ack re-arms the encoder onto it for the whole negotiating window. The
    // publish gate stands in front of that; not holding the key is stronger.
    this.#media?.installer.resetForGroup();
    this.#rotationResetGeneration += 1;
    this.#installEpoch = -1;
    this.#ownSendKeyEpoch = -1;
    this.#hasLocalKey = false;
    this.#lastOwnWon = null;
    this.#lastInbound = null;
    this.#stopReconcile();
    this.#stopHeartbeat();
    this.#resetEnableState();
  }

  // ---- Roster reconciliation (step 5) — SFU∪MLS union both directions -------

  /**
   * A participant joined the SFU call. Cancels any pending leave-grace / ghost
   * removal for it (a reconnect within the grace must not churn a remove) and
   * kicks a fresh reconcile. Wired to the Room's `participantConnected` in
   * step 6; no-op before `bindMedia`.
   */
  onParticipantJoined(identity: string): void {
    if (this.#terminal()) return;
    this.#noteMembershipObserved(identity);
    this.#clearLeaveGrace(identity);
    this.#clearGhostTimer(identity);
    // Open the admit-grace window (never for self): until it expires, the
    // reconcile below reports this identity as `pending`, not non-enrolled,
    // so the in-flight staggered Add does not flip the call to `mixed`. Legs
    // get a window too — the policy grants it only for the inert
    // join→publish gap (owner present, zero publications), which is exactly
    // when a reconcile racing the leg's first publication would otherwise
    // stop the newborn share (§0.4). Cleared on leave and on expiry — expiry
    // kicks a fresh reconcile so a joiner that never admitted goes loud
    // without waiting for the tick. An entry whose identity has been
    // admitted is INERT (the MLS-membership check runs first) and is left to
    // lapse on its own: clearing it eagerly at admit re-opened a hole on
    // stale-leaf rejoins, where the rejoiner IS momentarily in the roster,
    // the eager clear dropped its window, and the stale-leaf removal then
    // left it SFU-present/MLS-absent with no grace — instant mixed, leg
    // stopped. Window sizing: see `ADMIT_GRACE_BASE_MS`.
    this.#armAdmitGrace(identity);
    void this.reconcileNow();
  }

  /**
   * Open an admit-grace window for `identity` unless it is us, a bare
   * identity, or already windowed. Shared by the SFU join hook and the
   * served-rejoin observation (`#noteRejoinServed`): a device whose stale
   * leaf was just removed needs a window at THAT moment, not the one armed
   * at its connect, which by then may have lapsed inert and been dropped.
   */
  #armAdmitGrace(identity: string): boolean {
    if (
      identity === this.#media?.localIdentity() ||
      // A bare identity has no E2EE device and can never be admitted: the
      // roster policy reports it non-enrolled on sight (I3 — the enrolled
      // sides pause before it has published a frame), so a window here would
      // only feed the expiry re-arm and the per-call budget for nothing.
      !isDeviceQualified(identity) ||
      this.#admitGrace.has(identity)
    ) {
      return false;
    }
    // Whatever this identity has NOT already spent in grace during this
    // call. Exhausted ⇒ arm nothing: it falls straight through to
    // non-enrolled and the loud path, which is also what makes a full
    // LiveKit reconnect safe. `handleSignalRestarted` re-emits
    // `ParticipantConnected` for EVERY remote (the events are buffered
    // while state is `Reconnecting` and replayed on `Reconnected`), so this
    // hook fires for participants that were already here and already loud;
    // billing against a per-call budget means those replays cannot mint
    // fresh windows and blank the mixed banner's names.
    const window = admitGraceWindow({
      usedMs: this.#admitGraceUsed.get(identity) ?? 0,
      primaries:
        this.#media
          ?.sfuParticipants()
          .filter((participant) => !isScreenLeg(participant)).length ?? 0,
      baseMs: ADMIT_GRACE_BASE_MS,
      staggerMs: ADMIT_STAGGER_MS,
      maxMs: ADMIT_GRACE_MAX_MS,
    });
    if (!window) return false;
    const now = Date.now();
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#onAdmitGraceExpiry(identity);
    }, window.graceMs);
    this.#admitGrace.set(identity, {
      timer,
      deadline: now + window.budgetMs,
      expiresAt: now + window.graceMs,
      // Assumed pending until the next reconcile reports otherwise:
      // conservative for the unknown gap (an enrolled rejoiner or a
      // reconnect replay is settled inert one round trip later, costing
      // milliseconds, not a window).
      pendingSince: now,
    });
    this.#timers.add(timer);
    return true;
  }

  /**
   * Record that a CONNECTED device lost its MLS leaf (a served rejoin) and
   * make sure a grace window covers it until its re-Add: arm one if none is
   * open, else extend the open one (a refresh can only ever extend). The
   * window then stays open for as long as the served-rejoin arm holds plus
   * one base re-arm (`admitInProgressVerdict` is consulted at expiry) — up to
   * `REJOIN_REINTENT_WINDOW_MS + ADMIT_GRACE_BASE_MS`, billed and deadline-
   * capped like every other pending stretch.
   */
  #noteRejoinServed(identity: string, nowMs: number): void {
    this.#rejoinServed.set(identity, nowMs);
    if (!this.#armAdmitGrace(identity)) this.#refreshAdmitGrace(identity);
  }

  /**
   * A participant left the SFU call. Arm a 10 s leave-grace before removing it
   * from the MLS group (a transient blip must not churn remove+rejoin). Wired
   * to the Room's `participantDisconnected` in step 6.
   */
  onParticipantLeft(identity: string): void {
    if (this.#terminal() || this.#state !== "active") return;
    if (identity === this.#media?.localIdentity()) return; // never remove self
    // A departure THIS device watched: the membership change that resolves it
    // is now in flight on every member, and this one may be behind it. Stamped
    // before the leave-grace early-return and independently of the grace
    // timer, which deletes its own entry BEFORE calling `#removeMember` — so
    // the whole Remove used to run with nothing marking it in flight, which is
    // exactly the seat leg 3a failed in.
    this.#noteMembershipObserved(identity);
    this.#clearAdmitGrace(identity); // a leaver holds no admit window
    this.#rejoinServed.delete(identity); // nor a pending re-Add
    // Slice 0: nor an open admit timeline — a leaver's join can no longer
    // close on our Add, and its t0 must not leak into the row for the join
    // request it sends when it comes back.
    this.#admitTimelines.delete(identity);
    if (this.#leaveGrace.has(identity)) return; // already pending
    const timer = setTimeout(() => {
      this.#leaveGrace.delete(identity);
      this.#timers.delete(timer);
      void this.#removeMember(identity, "leave-grace expired");
    }, LEAVE_GRACE_MS);
    this.#leaveGrace.set(identity, timer);
    this.#timers.add(timer);
  }

  /**
   * Reconcile the SFU participant set against the MLS roster, both directions
   * (§1.4). Records the non-enrolled set (step 6's pause-publish + loud state
   * reads it), arms/disarms ghost-divergence timers, and surfaces the result.
   * Returns the diff, or null if not reconcilable yet (no group / no binding).
   * Also the fresh input to the enable-gate precondition (`rosterConsistent`).
   */
  async reconcileNow(): Promise<RosterReconcileResult | null> {
    // Single-flight with a coalesced trailing run. Every event source funnels
    // here — `participantConnected` per joiner AND `trackPublished` per
    // publication — so a join storm used to fan out N×M concurrent native
    // `callState` round trips. A caller arriving while one runs shares ONE
    // follow-up that starts only after the current run settles; because that
    // follow-up reads its inputs no earlier than any of those callers'
    // worlds, `rosterConsistent()`'s fresh-reconcile precondition is
    // preserved — a caller never gets a result computed before its call.
    if (this.#reconcileInFlight) {
      this.#reconcileNext ??= this.#reconcileInFlight.then(
        () => this.#reconcileFollowUp(),
        () => this.#reconcileFollowUp(),
      );
      return this.#reconcileNext;
    }
    const run = this.#reconcileOnce();
    this.#reconcileInFlight = run;
    try {
      return await run;
    } finally {
      if (this.#reconcileInFlight === run) this.#reconcileInFlight = null;
    }
  }

  #reconcileFollowUp(): Promise<RosterReconcileResult | null> {
    this.#reconcileNext = null;
    return this.reconcileNow();
  }

  async #reconcileOnce(): Promise<RosterReconcileResult | null> {
    const media = this.#media;
    if (!media || this.#state !== "active" || !this.#groupId) return null;

    let mlsIdentities: string[];
    let members: MlsRosterMember[];
    try {
      const state = await this.#callStateClassified(this.#groupId);
      members = state.members;
      mlsIdentities = state.members.map((m) => `${m.user_id}:${m.device_id}`);
    } catch {
      return null; // transient — the next tick retries
    }
    if (this.#state !== "active" || !this.#groupId) return null;

    // §4.8: identities newly PRESENT in the MLS roster since the previous
    // reconcile were added by someone (any member's Add — outcomes don't
    // carry `added`, the roster diff is how every member observes it). Stamp
    // them so a stale rejoin re-broadcast can't remove a fresh leaf. The
    // first reconcile of a group stamps everyone — over-suppression bounded
    // by one `REJOIN_SERVE_SUPPRESS_MS` window, in the refuse-to-remove
    // (fail-safe) direction.
    const localIdentity = media.localIdentity() ?? "";
    {
      const now = Date.now();
      const roster = new Set(mlsIdentities);
      const sfu = new Set(media.sfuParticipants());
      // The first reconcile of a group stamps everyone into `#recentAdds`
      // (over-suppression in the fail-safe direction, §4.8); the heal witness
      // takes only genuine absent→present transitions.
      const firstReconcile = this.#lastRosterIdentities.size === 0;
      for (const identity of mlsIdentities) {
        if (!this.#lastRosterIdentities.has(identity)) {
          this.#recentAdds.set(identity, now);
          if (!firstReconcile) {
            const device = stripLeg(identity);
            this.#healAdds.set(device, now);
            // A leaf appearing is a membership change in natively verified
            // group state — the §8 "observed roster event". (The queued
            // envelope is NOT an opener: `content_type` is a server-supplied
            // string on a message nothing has verified yet, so the DS alone
            // could hold the window open.)
            this.#noteMembershipObserved(identity);
            // A verified re-Add of a latched witness is as strong an event
            // as a key install: restart the heal settle from it, with a fresh
            // could-not-judge retry. (Review of 9e5fa880: an in-probe re-arm
            // shared the one retry with the could-not-judge path and could
            // leave a real re-key stuck red until the next epoch.)
            if (
              this.#loudLatched &&
              this.#loudOrigin === "media" &&
              this.#loudPeers.has(device)
            ) {
              this.#healRetried = false;
              this.#armHealProbe();
            }
          }
          // Re-added: the served rejoin completed, the gap is closed, and a
          // ledgered serve for it must never be re-driven onto the live leaf.
          this.#rejoinServed.delete(identity);
          this.#pendingAdmits.delete(`rejoin:${identity}`);
        }
      }
      // The mirror direction: a device that is STILL CONNECTED just lost its
      // leaf. A leave-grace Remove re-checks SFU absence before it stages, so
      // a connected device loses its leaf only through a rejoin serve — whose
      // Add waits for the device's next intent broadcast — or another
      // member's commit. Either way a re-Add is expected: keep the device
      // pending across the gap on EVERY member, not just the one whose
      // Remove won (the others' stagger timers find the leaf already gone
      // and return without ever reaching `#removeStaleLeaf`).
      for (const identity of this.#lastRosterIdentities) {
        if (
          !roster.has(identity) &&
          sfu.has(identity) &&
          identity !== localIdentity &&
          isDeviceQualified(identity)
        ) {
          this.#noteMembershipObserved(identity); // a leaf disappeared
          this.#noteRejoinServed(identity, now);
        }
      }
      this.#lastRosterIdentities = roster;
    }
    // A held missing key whose sender has left the SFU is moot: it is sending
    // nothing this device could be silently dropping.
    this.#resolveJoinRaceHolds();

    const result = reconcileRoster(
      media.sfuParticipants(),
      mlsIdentities,
      localIdentity,
      {
        // Rule 2(b) is checked only in `e2ee`: in a confirmed-plaintext call
        // every publication declares NONE by design (§5.3).
        e2ee: this.#callMode.kind === "e2ee",
        encryptedLegs: media.encryptedLegs?.() ?? [],
        unpublishedLegs: media.unpublishedLegs?.() ?? [],
      },
      [...this.#admitGrace.keys()],
    );
    this.#nonEnrolled = result.nonEnrolled;
    // Settle every open admit-grace window against what this reconcile
    // actually REPORTED: budget is charged only for stretches the window
    // suppressed a would-be non-enrolled verdict (`result.pending`), never
    // for time it sat inert over an enrolled/folded identity — an admitted
    // member's lapsed window, or the windows a full-reconnect replay arms
    // over the whole roster, cost nothing (see `settleAdmitGrace`).
    {
      const pendingSet = new Set(result.pending);
      const now = Date.now();
      // A leg's spent grace is forgiven once it is seen PUBLISHED, so share
      // cycling never exhausts the per-call budget. Fail closed: an absent
      // `unpublishedLegs` accessor, or a leg not yet witnessed encrypted in an
      // `e2ee` call (the rule-2(b) predicate above), forgives nothing.
      const sfuNow = new Set(media.sfuParticipants());
      const unpublishedLegs = media.unpublishedLegs?.();
      const encryptedLegs = new Set(media.encryptedLegs?.() ?? []);
      const e2ee = this.#callMode.kind === "e2ee";
      for (const [identity, entry] of this.#admitGrace) {
        const settled = settleAdmitGrace(
          entry.pendingSince,
          pendingSet.has(identity),
          now,
        );
        if (settled.billMs > 0) this.#billAdmitGrace(identity, settled.billMs);
        entry.pendingSince = settled.pendingSince;
        // Bill THEN reset: reversed, the stretch just billed would survive
        // the reset. Touches the ledger only, never this window's timer.
        const isLeg = isScreenLeg(identity);
        const seenPublished =
          isLeg &&
          unpublishedLegs !== undefined &&
          sfuNow.has(identity) &&
          !unpublishedLegs.includes(identity) &&
          (!e2ee || encryptedLegs.has(identity));
        if (admitGraceLedgerResets({ isLeg, legPublished: seenPublished }))
          this.#admitGraceUsed.delete(identity);
      }
    }
    // Surface the VERIFIED MLS roster + divergent ghosts for the 6.5 panel.
    media.onRosterState?.(members, result.ghosts);

    // Arm a ghost-divergence timer for each newly-ghost leaf (unless a faster
    // leave-grace already covers it); clear timers for leaves no longer ghosts.
    const ghosts = new Set(result.ghosts);
    for (const identity of ghosts) {
      if (this.#ghostTimers.has(identity) || this.#leaveGrace.has(identity))
        continue;
      const timer = setTimeout(() => {
        this.#ghostTimers.delete(identity);
        this.#timers.delete(timer);
        void this.#removeMember(identity, "ghost-leaf divergence timeout");
      }, GHOST_DIVERGENCE_MS);
      this.#ghostTimers.set(identity, timer);
      this.#timers.add(timer);
    }
    for (const identity of [...this.#ghostTimers.keys()]) {
      if (!ghosts.has(identity)) this.#clearGhostTimer(identity);
    }

    media.onRosterReconciled?.(result);
    // Drive the enable state machine off this FRESH roster (step 6): enable when
    // consistent + first key ready, pause on a mix, re-upgrade on a mix clear.
    this.#evaluateEnable(result);
    return result;
  }

  /**
   * The hostile-DS T-15 backstop + mix precondition (audit H2, carried item 2):
   * true iff every SFU participant is in the MLS group (no non-enrolled). A HARD
   * precondition the step-6 enable gate awaits at enable-time (a fresh reconcile,
   * not a stale tick) before `setE2EEEnabled(true)` / publishing.
   */
  async rosterConsistent(): Promise<boolean> {
    const result = await this.reconcileNow();
    // Strict on purpose: a `pending` joiner is not a mix, but it is not
    // consistent either — enable/resume wait for the admit to finish (or the
    // grace to expire into non-enrolled). The admit-grace never relaxes this
    // precondition.
    return (
      !!result && result.nonEnrolled.length === 0 && result.pending.length === 0
    );
  }

  /** The current non-enrolled identities (step 6 reads this synchronously). */
  nonEnrolled(): readonly string[] {
    return this.#nonEnrolled;
  }

  /**
   * Remove a departed / ghost member from the MLS group. Re-checks under fresh
   * state that it is still an MLS member AND still absent from the SFU (a
   * rejoin, or another member's winning Remove, makes this a no-op) before
   * staging an arbitrated `callRemove`. Never removes self.
   */
  async #removeMember(identity: string, reason: string): Promise<void> {
    if (this.#terminal() || this.#state !== "active" || !this.#groupId) return;
    const media = this.#media;
    if (!media || identity === media.localIdentity()) return;
    // Rejoined within/after the grace ⇒ keep the member.
    if (media.sfuParticipants().includes(identity)) return;

    let member: { user_id: string; device_id: string } | undefined;
    try {
      const state = await this.#callStateClassified(this.#groupId);
      member = state.members.find(
        (m) => `${m.user_id}:${m.device_id}` === identity,
      );
    } catch {
      return;
    }
    if (!member) return; // already removed (another member won the Remove)
    if (this.#terminal() || this.#state !== "active" || !this.#groupId) return;

    console.warn(`[mls] removing ${identity}: ${reason}`);
    this.#noteMembershipObserved(identity);
    const target = member;
    await this.#stageAndSubmit(
      () =>
        this.#deps.bridge.callRemove(
          this.#groupId!,
          target.user_id,
          target.device_id,
        ),
      "remove",
    );
  }

  // ---- Refused leaves (a removed device's leaf, an unpinned leaf) ----------

  /**
   * The ONE native call-state read. Native verifies the whole roster on every
   * read and refuses it at the first leaf our pins reject, so while such a
   * leaf sits in the group every caller fails the same way. The refusal is
   * classified first (a removed device's leaf is removed, an unpinned one
   * re-pinned) and then rethrown unchanged, so each caller keeps its own
   * control flow. A clean read ends the group's repair records.
   */
  async #callStateClassified(
    groupId: string,
  ): Promise<Awaited<ReturnType<E2EEBridge["callState"]>>> {
    let state: Awaited<ReturnType<E2EEBridge["callState"]>>;
    try {
      state = await this.#deps.bridge.callState(groupId);
    } catch (error) {
      try {
        const verdict = classifyLeafRejection(error, {
          userId: this.#deps.userId,
          deviceId: this.#deps.deviceId,
        });
        if (verdict.kind === "removable") {
          this.#onRemovableLeaf(groupId, verdict.userId, verdict.deviceId);
        } else if (verdict.kind === "repin") {
          this.#onRepinLeaf(groupId, verdict.userId, verdict.deviceId);
        }
      } catch (dispatchError) {
        console.error("[mls] refused-leaf repair failed", dispatchError);
      }
      throw error;
    }
    this.#forgetLeafRepairs(groupId);
    return state;
  }

  /** A clean roster read of `groupId`: its failure and repin records end. */
  #forgetLeafRepairs(groupId: string): void {
    const prefix = `${groupId}|`;
    for (const key of [...this.#leafRemoveFailures.keys()]) {
      if (key.startsWith(prefix)) this.#leafRemoveFailures.delete(key);
    }
    for (const key of [...this.#leafRepins.keys()]) {
      if (key.startsWith(prefix)) this.#leafRepins.delete(key);
    }
  }

  /**
   * Remove a removed device's leaf: one our own pins refuse (`removable`), or
   * a peer device reported removed (the sink's `device_revoked`). Staged
   * through `#stageAndSubmit` directly, never `#removeMember`, whose
   * SFU-presence guard keeps a device that is still connected. Staggered by
   * OUR index in the roster with the target left out, so the lowest member
   * stages and the rest find the leaf gone. One per group and leaf at a time.
   */
  #onRemovableLeaf(groupId: string, userId: string, deviceId: string): void {
    if (
      this.#terminal() ||
      this.#state !== "active" ||
      groupId !== this.#groupId
    ) {
      return;
    }
    const key = `${groupId}|${userId}:${deviceId}`;
    if (this.#leafRemovals.has(key)) return;
    // Reserved before the roster read, so a second refusal meanwhile dedups.
    const slot: { timer: ReturnType<typeof setTimeout> | null } = {
      timer: null,
    };
    this.#leafRemovals.set(key, slot);
    void this.#scheduleLeafRemoval(groupId, userId, deviceId, key, slot);
  }

  async #scheduleLeafRemoval(
    groupId: string,
    userId: string,
    deviceId: string,
    key: string,
    slot: { timer: ReturnType<typeof setTimeout> | null },
  ): Promise<void> {
    const identity = `${userId}:${deviceId}`;
    const self = `${this.#deps.userId}:${this.#deps.deviceId}`;
    let index = -1;
    try {
      // Signalling only: it names the leaf and orders the stagger. Whether
      // the leaf is removed is decided by native at fire time.
      const roster = await this.#deps.bridge.callRosterIdentities(groupId);
      if (roster.includes(identity)) {
        index = roster.filter((id) => id !== identity).indexOf(self);
      }
    } catch {
      index = -1;
    }
    if (this.#leafRemovals.get(key) !== slot) return; // the group was reset
    if (
      index < 0 ||
      this.#terminal() ||
      this.#state !== "active" ||
      groupId !== this.#groupId
    ) {
      this.#leafRemovals.delete(key);
      return;
    }
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      slot.timer = null;
      void this.#removeRefusedLeaf(groupId, userId, deviceId, key).finally(
        () => {
          if (this.#leafRemovals.get(key) === slot) {
            this.#leafRemovals.delete(key);
          }
        },
      );
    }, leafStaggerDelayMs(index));
    slot.timer = timer;
    this.#timers.add(timer);
  }

  async #removeRefusedLeaf(
    groupId: string,
    userId: string,
    deviceId: string,
    key: string,
  ): Promise<void> {
    const identity = `${userId}:${deviceId}`;
    const live = () =>
      !this.#terminal() &&
      this.#state === "active" &&
      groupId === this.#groupId;
    if (!live()) return;
    // Our own native verdict decides, read fresh at fire time: a leaf another
    // member's Remove already took, or one our pins accept again, stays.
    try {
      await this.#callStateClassified(groupId);
      return;
    } catch (error) {
      const verdict = classifyLeafRejection(error, {
        userId: this.#deps.userId,
        deviceId: this.#deps.deviceId,
      });
      if (
        verdict.kind !== "removable" ||
        verdict.userId !== userId ||
        verdict.deviceId !== deviceId
      ) {
        return;
      }
    }
    if (!live()) return;
    console.warn(`[mls] removing ${identity}: revoked leaf`);
    this.#noteMembershipObserved(identity);
    await this.#stageAndSubmit(async () => {
      // The group changed while we waited for the lock: there is nothing of
      // ours to remove, which the remove path treats as benign.
      if (groupId !== this.#groupId) {
        throw Object.assign(new Error("mls_group_not_found"), {
          type: "mls_group_not_found",
        });
      }
      return this.#deps.bridge.callRemove(groupId, userId, deviceId);
    }, "remove");
    if (!live()) return;
    let present: boolean;
    try {
      const roster = await this.#deps.bridge.callRosterIdentities(groupId);
      present = roster.includes(identity);
    } catch {
      present = true; // an unconfirmed Remove is not a landed one
    }
    if (!present || !live()) return;
    const failures = (this.#leafRemoveFailures.get(key) ?? 0) + 1;
    if (failures < MAX_LEAF_REMOVE_FAILURES) {
      this.#leafRemoveFailures.set(key, failures);
      console.warn(
        `[mls] ${identity} is still in the group after a Remove ` +
          `(${failures}/${MAX_LEAF_REMOVE_FAILURES})`,
      );
      return;
    }
    this.#leafRemoveFailures.delete(key);
    this.#replaceUnrepairableGroup(groupId, identity, "could not be removed");
  }

  /**
   * A leaf our pins do not hold yet (`repin`): fetch and pin its signed
   * listing the way an admit does (`#reconcileRoster`). Never a Remove and
   * never loud. The persistence clock starts at the first listing reconcile
   * that SUCCEEDED. One that failed (a 429, a deadline) pinned nothing and
   * proves nothing about the leaf, so it starts no clock, and the leaf's
   * listing is fetched again on a later periodic tick. Only a leaf still
   * refused `REPIN_PERSIST_TICKS` periodic ticks after the clock started
   * replaces the group. At most one fetch starts per tick, so a burst of
   * reads refused on the same leaf asks the server once.
   */
  #onRepinLeaf(groupId: string, userId: string, deviceId: string): void {
    if (this.#terminal() || groupId !== this.#groupId) return;
    const identity = `${userId}:${deviceId}`;
    const key = `${groupId}|${identity}`;
    const entry: LeafRepin = this.#leafRepins.get(key) ?? {
      inFlight: false,
      reconciledAtTick: null,
      startedAtTick: null,
    };
    if (
      entry.reconciledAtTick !== null &&
      this.#reconcileTicks - entry.reconciledAtTick >= REPIN_PERSIST_TICKS &&
      this.#state === "active"
    ) {
      this.#leafRepins.delete(key);
      this.#replaceUnrepairableGroup(groupId, identity, "could not be pinned");
      return;
    }
    if (entry.inFlight || entry.startedAtTick === this.#reconcileTicks) return;
    entry.inFlight = true;
    entry.startedAtTick = this.#reconcileTicks;
    this.#leafRepins.set(key, entry);
    void this.#reconcileRoster([{ userId, deviceId }]).then(
      () => {
        // A clean read or a group change dropped the record: keep nothing.
        if (this.#leafRepins.get(key) !== entry) return;
        entry.inFlight = false;
        entry.reconciledAtTick ??= this.#reconcileTicks;
      },
      (error: unknown) => {
        console.warn(`[mls] listing reconcile for ${identity} failed`, error);
        if (this.#leafRepins.get(key) !== entry) return;
        entry.inFlight = false;
      },
    );
  }

  /**
   * A leaf that can be neither removed nor pinned leaves a group nothing here
   * can verify again, so the group is replaced: `#poisonedSuccessor` has the
   * DS close it and builds the successor from devices that can still join,
   * bounded by `MAX_REESTABLISH`, loud at the cap and never plaintext. Not
   * `#rejoinFresh`, which rejoins the same DS group and meets the same leaf.
   */
  #replaceUnrepairableGroup(
    groupId: string,
    identity: string,
    why: string,
  ): void {
    if (
      this.#terminal() ||
      this.#state !== "active" ||
      groupId !== this.#groupId
    ) {
      return;
    }
    console.warn(`[mls] replacing the call group: ${identity} ${why}`);
    this.#scheduleGroupAction(async () => {
      if (this.#state !== "active" || groupId !== this.#groupId) return;
      await this.#poisonedSuccessor();
    }, "successor:unrepairable_leaf");
  }

  /**
   * This device itself was removed from encryption: its leaf never verifies
   * again, so the call ends. The local group and its resume record go with
   * the session (the sign-out discard), then the binding leaves the call with
   * the notice. Idempotent: a closed session takes no further events.
   */
  #onOwnDeviceRevoked(): void {
    if (this.#state === "closed") return;
    const media = this.#media;
    console.warn("[mls] this device was removed from encryption; leaving");
    this.dispose({ discard: true });
    media?.autoLeave?.(OWN_DEVICE_REVOKED_REASON);
  }

  /** Start (or restart) the periodic reconcile tick — a safety net. */
  #startReconcile(): void {
    this.#stopReconcile();
    this.#reconcileEnabled = true;
    const tick = () => {
      if (!this.#reconcileEnabled || this.#terminal()) return;
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        if (this.#reconcileTimer === timer) this.#reconcileTimer = null;
        // D7: while active, the live group stays resumable for a quick
        // rejoin (a tick is half the record's freshness bound).
        if (this.#state === "active" && this.#groupId) {
          this.#touchResumeRecord(this.#groupId, this.#installEpoch);
        }
        // The repin persistence clock: this timer is the only thing that
        // advances it (see `#reconcileTicks`).
        this.#reconcileTicks++;
        // Chain the next tick only after this reconcile settles; the enabled
        // flag (cleared by #stopReconcile) prevents a stale re-arm.
        void this.reconcileNow().finally(tick);
      }, RECONCILE_INTERVAL_MS);
      this.#reconcileTimer = timer;
      this.#timers.add(timer);
    };
    tick();
  }

  #stopReconcile(): void {
    this.#reconcileEnabled = false;
    if (this.#reconcileTimer) {
      clearTimeout(this.#reconcileTimer);
      this.#timers.delete(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    for (const timer of this.#leaveGrace.values()) {
      clearTimeout(timer);
      this.#timers.delete(timer);
    }
    this.#leaveGrace.clear();
    for (const [identity, entry] of this.#admitGrace) {
      clearTimeout(entry.timer);
      this.#timers.delete(entry.timer);
      // Windows closed by a teardown/re-establish still pay for any open
      // pending stretch: a hostile DS cycling re-establishes must not turn
      // window churn into unbilled suppression.
      this.#closeAdmitGrace(identity, entry);
    }
    this.#admitGrace.clear();
    // 🔴 The consumed-budget ledger is deliberately NOT cleared here.
    // `#stopReconcile` is not a call teardown: `#startReconcile` calls it as
    // its first statement, `#resetRotationState` calls it, and `#toActive`
    // reaches it on every transition — so clearing here made the budget
    // per-GROUP-ESTABLISH, not per call. A hostile DS that forces a
    // re-establish (removing us from the group is enough to drive
    // `#rejoinFresh`) could then mint a fresh suppression window per identity
    // per cycle, which is the churn hole this budget exists to close. It is
    // cleared in `dispose()` instead, which is the real end of the call.
    for (const timer of this.#ghostTimers.values()) {
      clearTimeout(timer);
      this.#timers.delete(timer);
    }
    this.#ghostTimers.clear();
    this.#nonEnrolled = [];
    this.#rejoinServed.clear();
  }

  #clearLeaveGrace(identity: string): void {
    const timer = this.#leaveGrace.get(identity);
    if (timer) {
      clearTimeout(timer);
      this.#timers.delete(timer);
      this.#leaveGrace.delete(identity);
    }
  }

  #clearAdmitGrace(identity: string): void {
    const entry = this.#admitGrace.get(identity);
    if (entry) {
      clearTimeout(entry.timer);
      this.#timers.delete(entry.timer);
      this.#closeAdmitGrace(identity, entry);
      this.#admitGrace.delete(identity);
    }
  }

  /** Settle a window as it closes: charge any still-open pending stretch. */
  #closeAdmitGrace(
    identity: string,
    entry: { pendingSince: number | null },
  ): void {
    const settled = settleAdmitGrace(entry.pendingSince, false, Date.now());
    if (settled.billMs > 0) this.#billAdmitGrace(identity, settled.billMs);
    entry.pendingSince = null;
  }

  /**
   * Charge pending milliseconds to the identity's per-call budget.
   *
   * Reached from every settle point — the reconcile that observes a pending
   * stretch end, and every window close (leave, expiry, teardown) — because
   * the leave path is the one churn exploits: without billing, a rejoin
   * minted a fresh ceiling and the suppression never ended.
   */
  #billAdmitGrace(identity: string, elapsedMs: number): void {
    this.#admitGraceUsed.set(
      identity,
      billAdmitGrace(
        this.#admitGraceUsed.get(identity) ?? 0,
        elapsedMs,
        ADMIT_GRACE_MAX_MS,
      ),
    );
  }

  /**
   * An admit-grace window ran out. Before letting the joiner fall through to
   * non-enrolled (and the call to `mixed`), re-arm the window while its
   * admission is observably STILL IN PROGRESS on this member — an admit
   * scheduled or ledgered for it, or a rejoin serve in flight — and the hard
   * deadline permits: a staggered Add or the admit re-drive ladder can
   * legitimately outlast any fixed initial window on a slow device. A joiner
   * nothing here is working on expires and goes loud exactly as before; one
   * that never enrolls goes loud at the `deadline` ceiling at the latest.
   *
   * The test used to be "publication-silent", on the belief that an E2EE
   * joiner's negotiating gate keeps it from publishing until enrolled. It
   * does not: the gate pauses upstream, the mic publication is created in
   * the joiner's `connected` handler within milliseconds, and it is
   * NONE-declared until the joiner enables E2EE — so a real joiner was never
   * silent and never re-armed, while a mic-muted browser (no publications,
   * no E2EE device, nothing to wait for) was re-armed for up to a minute
   * with the enrolled sides still publishing ciphertext into its decoder.
   */
  #onAdmitGraceExpiry(identity: string): void {
    const entry = this.#admitGrace.get(identity);
    if (!entry) return; // cleared concurrently
    // A leg sends no join request, so `#admitInProgress` is always false for
    // it: a leg re-arms instead while it is still UNPUBLISHED and its owner
    // (or this device) is present. An absent accessor never re-arms a leg.
    const media = this.#media;
    const isLeg = isScreenLeg(identity);
    const unpublished =
      isLeg && (media?.unpublishedLegs?.() ?? []).includes(identity);
    const stillEnrolling = shouldRearmAdmitGrace({
      isLeg,
      admitInProgress: isLeg ? false : this.#admitInProgress(identity),
      legPublished: !unpublished,
      legOwnerPresent:
        isLeg &&
        media !== null &&
        legOwnerPresent(
          identity,
          media.sfuParticipants(),
          media.localIdentity() ?? "",
        ),
    });
    if (this.#rearmAdmitGrace(identity, entry, stillEnrolling)) return;
    this.#closeAdmitGrace(identity, entry);
    this.#admitGrace.delete(identity);
    void this.reconcileNow();
  }

  /**
   * Whether this member's own admit machinery is still working on the
   * identity: an Add scheduled or ledgered for re-drive, or a rejoin serve
   * (stale-leaf removal) in flight. Every member receives every join
   * request, so even when a lower leaf will do the actual Add, the entry
   * lives here until our stagger fires and finds the leaf already present.
   */
  #admitInProgress(identity: string): boolean {
    return admitInProgressVerdict({
      scheduledAdmit: this.#scheduledAdmits.has(identity),
      ledgeredAdmit: this.#pendingAdmits.has(identity),
      scheduledRejoin: this.#scheduledAdmits.has(`rejoin:${identity}`),
      ledgeredRejoin: this.#pendingAdmits.has(`rejoin:${identity}`),
      rejoinServedAtMs: this.#rejoinServed.get(identity) ?? null,
      nowMs: Date.now(),
      windowMs: REJOIN_REINTENT_WINDOW_MS,
    });
  }

  /**
   * Extend a still-OPEN admit-grace window for a joiner that is observably
   * still enrolling — a join request seen from it, or our own admit ladder
   * driving an attempt for it. Admits legitimately outlast the initial window
   * on slow devices (stagger + the joiner's 10 s re-broadcast cadence +
   * admitter re-drives), and expiring mid-admit would re-fire the exact
   * mixed→leg-stop this grace exists to prevent. The bounds are the expiry
   * re-arm's (`#rearmAdmitGrace`): only an OPEN window refreshes (once
   * expired, the declared mix stands until the admit itself completes and
   * clears it — activity never un-declares loud), and never past the
   * identity's hard `deadline`, so a joiner that spams join requests forever
   * still goes loud. The caller's event IS the enrolment evidence, so no
   * further check is applied; what the joiner has published says nothing
   * (see `#onAdmitGraceExpiry`).
   */
  #refreshAdmitGrace(identity: string): void {
    const entry = this.#admitGrace.get(identity);
    if (!entry) return;
    this.#rearmAdmitGrace(identity, entry, true);
  }

  /**
   * Re-arm one open window's timer if the deadline permits AND the joiner is
   * still observably enrolling. Returns false when the window must lapse.
   */
  #rearmAdmitGrace(
    identity: string,
    entry: {
      timer: ReturnType<typeof setTimeout>;
      deadline: number;
      expiresAt: number;
    },
    stillEnrolling: boolean,
  ): boolean {
    if (!stillEnrolling) return false;
    const now = Date.now();
    // Extend, never shorten (`rearmAdmitGraceExpiry`): the window armed at
    // connect is `base + primaries × stagger`, and re-arming to `now + base`
    // on the joiner's own intent cut it short — a contributor to the
    // 2026-09-07 rejoin beat. The deadline still caps.
    const expiresAt = rearmAdmitGraceExpiry({
      nowMs: now,
      currentExpiryMs: entry.expiresAt,
      baseMs: ADMIT_GRACE_BASE_MS,
      deadlineMs: entry.deadline,
    });
    if (expiresAt === null) return false;
    clearTimeout(entry.timer);
    this.#timers.delete(entry.timer);
    const timer = setTimeout(
      () => {
        this.#timers.delete(timer);
        this.#onAdmitGraceExpiry(identity);
      },
      Math.max(0, expiresAt - now),
    );
    entry.timer = timer;
    entry.expiresAt = expiresAt;
    this.#timers.add(timer);
    return true;
  }

  #clearGhostTimer(identity: string): void {
    const timer = this.#ghostTimers.get(identity);
    if (timer) {
      clearTimeout(timer);
      this.#timers.delete(timer);
      this.#ghostTimers.delete(identity);
    }
  }

  // ---- Enable + lifecycle (step 6) — the ratchet-toward-encrypted driver ----

  /**
   * Drive the enable state machine off a FRESH reconcile (§3.4). Never opens a
   * plaintext path: on a mix it PAUSES publishing (keeping E2EE on), and it only
   * re-upgrades after a hysteresis once the mix clears (6.5 owns the explicit
   * downgrade-to-plaintext confirm).
   *   - consistent + first key ready + not enabled ⇒ ENABLE;
   *   - non-enrolled present while enabled ⇒ PAUSE (fail-closed);
   *   - mix cleared while paused ⇒ schedule the 15 s re-upgrade.
   */
  #evaluateEnable(result: RosterReconcileResult): void {
    if (!this.#media || this.#state !== "active") return;
    const consistent = result.nonEnrolled.length === 0;
    const inInterlude = this.#callMode.kind === "interlude";

    // Admit-grace HOLD: only pending joiners diverge — not a mix (do not
    // pause / stop the Android leg / cancel an interlude re-upgrade for an
    // admit still in flight), but not consistent either (do not enable, do
    // not resume a paused mix). The next reconcile — admit, expiry, or the
    // 5 s tick — resolves it one way or the other.
    if (consistent && result.pending.length > 0) return;

    if (!consistent) {
      // A live participant we cannot encrypt to ⇒ mixed call ⇒ pause (never
      // publish plaintext) + banner. By mode (`mixDetectedAction`): declared
      // from `e2ee` (T1) AND from `negotiating` (T0c — a joiner into a call
      // that already holds a non-enrolled participant; enable waits for a
      // consistent roster, so gating this on `#e2eeEnabled` parked such a
      // joiner in negotiating for good: paused by the negotiating gate, chip
      // amber, no banner, no way to consent to plaintext). In a confirmed
      // interlude the pause is not reasserted (the user authorized
      // plaintext), but any pending re-upgrade is cancelled so we don't
      // resume-encrypt while a mix persists (T4/turnover, ME-16).
      switch (mixDetectedAction(this.#callMode)) {
        case "declare":
          this.#onMixDetected();
          break;
        case "transition":
          this.#applyMode({ type: "mix_detected" });
          break;
        case "ignore":
          break;
      }
      return;
    }
    // Consistent roster from here.
    if (inInterlude) {
      // T6 ONLY (ME-6): an interlude NEVER warm-enables the old group; its
      // sole exit is the fresh-successor re-upgrade after the hysteresis.
      this.#applyMode({ type: "mix_cleared" });
      return;
    }
    if (this.#mixPaused) {
      // T2 after the hysteresis. Checked BEFORE the enable branch: a mix
      // declared while still negotiating (T0c) has `#mixPaused` with E2EE
      // never enabled, and its exit is the same bounce-proof hysteresis —
      // the re-upgrade timer enables first instead of warm-resuming.
      this.#applyMode({ type: "mix_cleared" });
    } else if (this.#hasLocalKey && !this.#e2eeEnabled) {
      void this.#enable();
    }
  }

  /**
   * Enable LiveKit E2EE with the plaintext-until-first-key guard: PAUSE local
   * publishing, flip `setEncryptionEnabled(true)`, then RESUME (the first local
   * send-key is already installed — `#evaluateEnable` gates on `#hasLocalKey`),
   * so no plaintext frame is ever published under an encrypted flag (§1.5).
   */
  async #enable(): Promise<void> {
    const media = this.#media;
    if (!media || this.#e2eeEnabled || this.#state !== "active") return;
    this.#joinTimeline?.stamp("enableBegin");
    this.#e2eeEnabled = true; // set first — re-entry guard across the awaits
    try {
      await media.pausePublishing?.("enable-window");
      await media.setEncryptionEnabled?.(true);
      this.#joinTimeline?.stamp("e2eeEnabled");
      // The flip republished what was registered; anything that landed
      // during it is declared NONE. Re-declare inside the window, so no
      // frame goes out under a declaration a receiver would disarm on.
      if (!(await this.#assertLocalDeclarations("enable"))) {
        // The correction did not land: loud is latched, or the escalation
        // is armed and will latch it. Keep the window held and the label
        // out of `e2ee` (fail-closed). Room E2EE mode IS on, so
        // `#e2eeEnabled` stays true; the banner's Stay-unencrypted escape
        // is what releases `enable-window` (`local_confirm` resumes it).
        return;
      }
      await media.resumePublishing?.("enable-window");
      // A `mixed` pause that predates this enable is released only NOW, after
      // the flip, so no plaintext frame escapes in between: a mix declared
      // while still negotiating (T0c) reaches its first enable from the T2
      // timer with the reason still held, and a mix that cleared across a
      // re-establish leaves the reason held after #resetEnableState dropped
      // the flag. Enable runs only on a consistent roster (its callers'
      // precondition), so nothing is left to keep the pause for. Releasing
      // an un-held reason is a no-op.
      this.#foldBeforeMixedRelease(); // see the T2 timer — same gate ordering
      await media.resumePublishing?.("mixed");
      this.#mixPaused = false;
      this.#setModeChained({ kind: "e2ee" }); // T0b (LOW-3: serialize the label)
    } catch (error) {
      // Enable failed ⇒ we are NOT encrypted; stay fail-closed (publishing
      // paused) and surface loud rather than resume into plaintext.
      this.#e2eeEnabled = false;
      this.#onMediaError(error);
    }
  }

  /**
   * A local publication was (re)registered on the Room. With E2EE mode on,
   * check its SFU declaration: a publish that was in flight across the
   * enable flip lands declared NONE (see `localPublicationEncryption.ts`),
   * every receiver disarms for us, and we are inaudible behind a green
   * chip. `state.tsx` calls this from `localTrackPublished`.
   */
  noteLocalPublicationsChanged(): void {
    if (!this.#e2eeEnabled || this.#terminal()) return;
    void this.#assertLocalDeclarations("publish");
  }

  /**
   * Single-flight (coalesced trailing re-run) assertion that every local
   * publication the SFU has on record is declared GCM, re-declaring the
   * ones that are not. `"enable"` runs inside `#enable`'s own pause window
   * (the caller holds and releases `enable-window`); `"publish"` owns the
   * window itself. A publication that is still not GCM after its republish
   * latches loud — the terminal banner with the Leave / Stay-unencrypted
   * escape — rather than resuming under a declaration peers cannot decode.
   *
   * Resolves `true` when every local publication is on record as GCM at
   * exit, `false` when the correction did not land (the caller must then
   * leave the window held rather than resume).
   */
  async #assertLocalDeclarations(via: "enable" | "publish"): Promise<boolean> {
    if (this.#localDeclarationCheck) {
      this.#localDeclarationRecheck = true;
      return this.#localDeclarationCheck;
    }
    const run = this.#assertLocalDeclarationsOnce(via);
    this.#localDeclarationCheck = run;
    let declared: boolean;
    try {
      declared = await run;
    } finally {
      if (this.#localDeclarationCheck === run) {
        this.#localDeclarationCheck = null;
      }
    }
    if (this.#localDeclarationRecheck) {
      this.#localDeclarationRecheck = false;
      // A publication landed while we were re-declaring: the republish's
      // own registration, or another in-flight publish. Look again under
      // the same window ownership: an `enable` caller still holds its
      // window, a `publish` run released its own and this one takes it.
      return this.#assertLocalDeclarations(via);
    }
    return declared;
  }

  async #assertLocalDeclarationsOnce(
    via: "enable" | "publish",
  ): Promise<boolean> {
    const media = this.#media;
    // No seam on this binding: nothing to vouch for or against (vacuous).
    if (!media?.localPublications) return true;
    // E2EE mode went off (a downgrade) or the session ended under us: the
    // transition that did it owns the gate now; report not-declared so an
    // `enable` caller does not resume on top of it.
    if (!this.#e2eeEnabled || this.#terminal()) return false;
    const plain = unencryptedLocalPublications(media.localPublications());
    if (plain.length === 0) {
      if (this.#localDeclarationPlain) {
        this.#localDeclarationPlain = false;
        // The declaration seam is evidence about OUR publications only, and
        // it reports a clear only if it actually ended something.
        if (this.#clearResecureTimer("control")) {
          media.onEncryptionState?.("clear");
        }
        console.info("[mls] local publications re-declared encrypted");
      }
      return true;
    }
    const error = new Error(
      `Local publications were declared unencrypted to the SFU with E2EE ` +
        `enabled: ${plain.join(", ")} — re-declaring.`,
    );
    console.warn(
      "[mls] local publication declared plaintext to the SFU after E2EE enable — republishing",
      plain,
    );
    // Bounded amber while we correct it (chip gate (b) reads the declaration
    // directly and is already amber); loud if the correction cannot land.
    this.#localDeclarationPlain = true;
    media.onEncryptionState?.("resecuring", error);
    // A CONTROL latch if it escalates: what the SFU records for our own
    // publications is nothing a later epoch could disprove.
    this.#armResecureEscalation(error, "control", "control");
    const ownsWindow = via === "publish";
    try {
      if (ownsWindow) await media.pausePublishing?.("enable-window");
      if (!this.#e2eeEnabled || this.#terminal()) return false;
      if (!media.republishLocalPublications) {
        // No republish seam on this binding: the declaration cannot be
        // corrected from here, so the escalation latches loud at its bound
        // and the window stays held (fail-closed — never resume into a
        // declaration receivers will disarm on).
        return false;
      }
      await media.republishLocalPublications(plain);
      if (!this.#e2eeEnabled || this.#terminal()) return false;
      const still = unencryptedLocalPublications(media.localPublications());
      if (still.length > 0) {
        // The republish came back NONE again — the SFU is not recording
        // what we declare, or the flip did not take. Loud now, window held.
        console.error(
          "[mls] local publications still declared plaintext after republish",
          still,
        );
        this.#latchLoud(error);
        return false;
      }
      this.#localDeclarationPlain = false;
      if (this.#clearResecureTimer("control")) {
        media.onEncryptionState?.("clear");
      }
      console.info("[mls] local publications re-declared encrypted", plain);
      if (ownsWindow) await media.resumePublishing?.("enable-window");
      return true;
    } catch (republishError) {
      // Fail-closed: the window stays held; #onMediaError classifies it
      // (loud outside a rotation window), and the banner's escape releases
      // `enable-window` explicitly (`local_confirm` resumes the reason).
      this.#onMediaError(republishError);
      return false;
    }
  }

  /**
   * A non-enrolled participant is present in an encrypted call (T1), or in the
   * call a still-negotiating joiner has just been admitted to (T0c): PAUSE
   * local publishing under the `mixed` reason (fail-closed — never open a
   * plaintext path without the native confirm) and set the §3.4 `mixed` mode
   * — the 6.5 banner + confirm flow read it. From negotiating, #setMode's
   * lockstep then releases the negotiating reason; `mixed` is already held,
   * so publishing never resumes in between. `onRosterReconciled` already
   * carried the non-enrolled set for the UI.
   */
  #onMixDetected(): void {
    this.#cancelReupgrade();
    if (!this.#mixPaused) {
      this.#mixPaused = true;
      void this.#media?.pausePublishing?.("mixed");
    }
    this.#setModeChained({ kind: "mixed" }); // T1 (LOW-3: serialize the label)
  }

  /**
   * Schedule the re-upgrade hysteresis (a bouncing participant must not flap
   * pause/resume). `viaSuccessor` (T6, after a confirmed interlude): re-secure
   * with a FRESH successor group + re-enable. Else (T2, warm): the group never
   * left E2EE mode and keys never reached a non-member, so just resume.
   */
  #scheduleReupgrade(viaSuccessor: boolean): void {
    if (this.#reupgradeTimer) return;
    // No field mirrors `viaSuccessor`: the timer closure below captures the
    // parameter, and the guard above means a scheduled re-upgrade is never
    // re-scheduled with a different value, so a copy could only go stale.
    const timer = setTimeout(async () => {
      this.#reupgradeTimer = null;
      this.#timers.delete(timer);
      if (this.#terminal() || this.#state !== "active") return;
      // Re-check at fire time: a participant may have bounced back in.
      if (!(await this.rosterConsistent())) return;
      try {
        if (viaSuccessor) {
          // Fresh-successor re-upgrade (§3.4 sticky direction, no confirm):
          // rejoin fresh drops to negotiating, then the normal enable path
          // pauses → setE2EEEnabled(true) → first key → resume. Close the
          // announce oracle WITH the interlude (media-gate LOW-1): clear the
          // native downgrade grant before migrating — best-effort, and the
          // SAFE direction (clearing only ever forces a fresh confirm).
          if (this.#groupId) {
            void this.#deps.bridge
              .callClearDowngrade(this.#groupId)
              .catch(() => {});
          }
          this.#announcedBy = undefined;
          // Direct (LOW-3): this carries the fail-closed `negotiating` pause and
          // must take effect eagerly; it runs at the start of a successor
          // teardown (rejoin scheduled just below) where no concurrent
          // `#applyMode` transition competes for the label.
          this.#setMode({ kind: "negotiating" });
          this.#e2eeEnabled = false;
          this.#mixPaused = false;
          this.#scheduleGroupAction(
            () => this.#rejoinFresh("re-upgrade after plaintext interlude"),
            "rejoin_fresh:reupgrade",
          );
        } else if (!this.#e2eeEnabled) {
          // The mix was declared BEFORE the first enable (T0c): the plain
          // warm resume below would lift the pause with Room E2EE still off.
          // Enable instead — #enable pauses through the flip and releases
          // the `mixed` reason only after it. Without a local key yet there
          // is nothing to enable with: the install kicks a reconcile, which
          // re-drives T2.
          if (this.#hasLocalKey) await this.#enable();
        } else {
          // Under a loud latch the label below folds to `negotiating`. Fold
          // EAGERLY, before the `mixed` release, so the negotiating gate is
          // asserted while `mixed` is still held and the publish gate never
          // empties — not even for the chained microtask.
          this.#foldBeforeMixedRelease();
          await this.#media?.resumePublishing?.("mixed");
          this.#mixPaused = false;
          this.#setModeChained({ kind: "e2ee" }); // T2 (LOW-3: serialize the label)
        }
      } catch (error) {
        this.#onMediaError(error);
      }
    }, REUPGRADE_HYSTERESIS_MS);
    this.#reupgradeTimer = timer;
    this.#timers.add(timer);
  }

  // ---- §3.4 mode machine glue (slice 6.5) -----------------------------------

  /**
   * Set the mode + emit it to the UI binding. Keeps the publish-gate
   * `negotiating` reason in lockstep with the mode (R2-1/R2-5): state.tsx
   * asserts it BEFORE room.connect, and the session releases it the moment it
   * leaves `negotiating` (any verdict — e2ee/off/mixed/interlude/call_full),
   * or re-asserts it if it drops back to negotiating (a successor re-upgrade).
   */
  #setMode(mode: CallMode): void {
    // Closed is terminal (same idiom as #setState): a stale chained label-set
    // surviving dispose() must not touch the shared publish gate or clobber
    // the next call's UI signals through this binding.
    if (this.#state === "closed") return;
    // Under a loud latch `e2ee` is unreachable and folds to `negotiating`
    // (`modeUnderLoudLatch`): the terminal banner with its Leave /
    // Stay-unencrypted escape stays with the red chip, and the lockstep
    // below re-asserts the negotiating gate. Every path that writes a label
    // goes through here, so the machine running on under a latch (a peer's
    // rejoin declaring and clearing a mix, then the T2 warm resume) can no
    // longer end in a red chip with no banner and the promised pause lifted.
    mode = modeUnderLoudLatch(mode, this.#loudLatched);
    // Encrypted only: the two labels that mean "sending unencrypted" cannot
    // be set. Whatever asked for one, the call stays in `negotiating`, whose
    // gate is held. A backstop: `#toPlaintext` and `confirmReachable` stop
    // the known ways here before they start.
    const forbidden = this.#forbidsPlaintext();
    if (forbidden && modeSendsUnencrypted(mode)) {
      console.error(
        "[mls] refused an unencrypted call mode in an encrypted-only call:",
        mode.kind,
      );
      mode = { kind: "negotiating" };
    }
    const wasNegotiating = this.#callMode.kind === "negotiating";
    this.#callMode = mode;
    // Slice 0: the label reaching `e2ee` is the join's end for the session's
    // purposes. Report the timeline once per establish generation (a restart
    // clears the stamp, so a re-establish reports again). Stamped BEFORE the
    // gate release and the UI callback below so the row measures the session
    // alone, not the media plane's resume; `p` is the absolute
    // `performance.now()` of the print, the clock `[gate-trace]` carries, so
    // a leg anchors the row at t0 = p − totalMs.
    const timeline = this.#joinTimeline;
    if (
      mode.kind === "e2ee" &&
      timeline &&
      timeline.elapsedTo("modeE2ee") === null
    ) {
      timeline.stamp("modeE2ee");
      console.info("[mls] join timeline", {
        p: performance.now(),
        ...timeline.summary(),
      });
    }
    if (mode.kind === "negotiating" && !wasNegotiating) {
      void this.#media?.pausePublishing?.("negotiating");
    } else if (
      mode.kind !== "negotiating" &&
      wasNegotiating &&
      // Encrypted only: `call_full` ends the call (auto-leave), but until the
      // leave lands nothing may publish, and the send path was never made
      // encrypted. It keeps the gate.
      !(forbidden && mode.kind === "call_full")
    ) {
      void this.#media?.resumePublishing?.("negotiating");
    }
    this.#media?.onCallModeChanged?.(mode, {
      nonEnrolled: this.#nonEnrolled,
      announcedBy: this.#announcedBy,
    });
  }

  /**
   * Serialize a direct mode-label set onto `#modeChain` (6.5 LOW-3, audit
   * CR-MED-4). ENQUEUES a continuation (not a bare `await`, which would not
   * serialize — a concurrently-appended `#applyMode` continuation is a separate
   * microtask) so the label update runs AFTER any in-flight transition and can't
   * be lost to a stale-`#callMode` recompute.
   *
   * NB: "never plaintext" does NOT depend on the mode label — it is carried by
   * state.tsx's `#publishGate` reason-set (resumes only at size 0) + invariant-11
   * dual gating (LiveKit-observed per-participant encryption). A lost/late label
   * is at worst over-encryption or a briefly-stale chip, never a plaintext
   * publish. Callers that carry their OWN pause/enable side effects run those
   * eagerly (fail-closed immediately) and only serialize the LABEL here.
   */
  #setModeChained(mode: CallMode): void {
    this.#modeChain = this.#modeChain
      .then(() => this.#setMode(mode))
      .catch((error) => this.#onMediaError(error));
  }

  /**
   * Run one §3.4 transition through the pure machine and execute its effects.
   * Used for the genuinely-new 6.5 transitions (interlude / remote announce /
   * mix-cleared-in-interlude); the 6.4 negotiating/mixed/e2ee mechanics call
   * `#setMode` directly (they own their own pause/enable timing).
   */
  #applyMode(event: CallModeEvent): void {
    // Transitions are SERIALIZED on a chain: each event's transition is
    // computed against the freshest mode (two rapid events must not both
    // compute from the same stale mode), media-plane effects run serially and
    // AWAITED, and the mode (whose lockstep may release the `negotiating`
    // gate = a resume) is set only after they complete — so `set_e2ee(false)`
    // STRICTLY precedes any resume in COMPLETION order, not just initiation
    // order (gate F8: a resume racing ahead of the E2EE-off would briefly
    // publish encrypted frames to keyless peers). Timers/announce/auto-leave
    // dispatch without blocking the chain.
    this.#modeChain = this.#modeChain
      .then(async () => {
        // dispose() may have closed the session AFTER this continuation was
        // enqueued (the chain serializes behind real media work, so a
        // disconnect can land in between). Closed is terminal: a stale effect
        // run here would poison the NEXT call — a pause reason landing in the
        // shared publish gate with no owner left to release it, or an
        // auto_leave dooming a join the user has since made. Re-checked per
        // effect because every await below is a suspension point dispose()
        // can land in.
        if (this.#state === "closed") return;
        const { mode, effects } = callModeTransition(this.#callMode, event);
        for (const effect of effects) {
          // Via the accessor: tsc narrows the field read above across the
          // awaits below and would flag a direct re-compare as impossible.
          if (this.state() === "closed") return;
          switch (effect.do) {
            case "pause":
              await this.#media?.pausePublishing?.(effect.reason);
              break;
            case "resume":
              await this.#media?.resumePublishing?.(effect.reason);
              break;
            case "set_e2ee":
              // Encrypted only: the send path is never switched to
              // unencrypted.
              if (!effect.enabled && this.#forbidsPlaintext()) {
                console.error(
                  "[mls] refused to switch encryption off in an encrypted-only call",
                );
                break;
              }
              if (!effect.enabled) this.#e2eeEnabled = false;
              await this.#media?.setEncryptionEnabled?.(effect.enabled);
              break;
            case "announce":
              void this.#announceDowngrade();
              break;
            case "schedule_reupgrade":
              this.#scheduleReupgrade(effect.viaSuccessor);
              break;
            case "cancel_reupgrade":
              this.#cancelReupgrade();
              break;
            case "auto_leave":
              this.#media?.autoLeave?.("call full for E2EE");
              break;
          }
        }
        this.#setMode(mode);
      })
      .catch((error) => this.#onMediaError(error));
  }

  /**
   * The user confirmed the whole-call plaintext downgrade (§3.4 T3/T5). Public
   * entry from the 6.5 banner. With a usable group, shows the BLOCKING native
   * confirm dialog (its non-enrolled roster is native-computed); on Ok,
   * transitions to a confirmed interlude — set_e2ee(false) STRICTLY before
   * resume (invariant 1), then a best-effort announce. Decline keeps the
   * mixed pause. Without a usable group (`hasUsableGroup()`), or when the
   * native dialog fails for any reason OTHER than a decline, routes to the
   * in-app `confirmLocalPlaintext()` so the banner's escape is never inert —
   * except on a shell with `confirmFallbackAllowed: false` (iOS), which never
   * reaches it from here: those cases keep the pause (`#refuseConfirmFallback`).
   */
  async confirmPlaintext(displayNames: Record<string, string>): Promise<void> {
    if (!this.confirmReachable()) return;
    // No usable group = the native dialog has nothing to compute its
    // non-enrolled roster against (`MlsGroupNotFound` at every permanent
    // control terminus, or a group action / establish still in flight).
    // Route to the in-app confirm rather than returning: this is exactly the
    // population the terminal banner offers "Stay unencrypted" to, and an
    // inert button under a red chip is the parked-behind-a-chip state.
    // (`groupId === null` is already inside `!hasUsableGroup()`; the local
    // read only narrows the id for the bridge call.)
    const groupId = this.#groupId;
    // A shell that refuses the in-app fallback (iOS) never reaches it from
    // here: no group for the dialog means no confirmation at all.
    const fallbackAllowed = this.#deps.confirmFallbackAllowed === true;
    if (!fallbackAllowed && (groupId === null || !this.hasUsableGroup())) {
      this.#refuseConfirmFallback("no usable group for the native dialog");
      return;
    }
    if (groupId === null || !this.hasUsableGroup()) {
      return this.confirmLocalPlaintext();
    }
    const sfu = this.#media?.sfuParticipants() ?? [];
    try {
      // The native dialog computes its own non-enrolled set; Declined throws.
      await this.#deps.bridge.callConfirmDowngrade(groupId, sfu, displayNames);
    } catch (e) {
      if (!fallbackAllowed) {
        // Every rejection keeps the pause; only a decline is the user's own
        // answer, so everything else is also a loud, readable failure.
        if ((e as { type?: string })?.type !== "declined") {
          this.#refuseConfirmFallback("the native confirm dialog failed", e);
        }
        return;
      }
      // Only an explicit user DECLINE keeps the pause (receive-only; banner
      // persists). Any other failure — IPC, a group the native side no longer
      // holds, a dialog that could not open — falls through to the in-app
      // confirm so the escape still runs. Never rethrown: the sole caller is
      // a Solid click handler (`void voice.confirmCallPlaintext()`), and a
      // rejection there is an unhandled promise, not a banner.
      if ((e as { type?: string })?.type === "declined") return;
      return this.confirmLocalPlaintext();
    }
    // The dialog is blocking; the session may have moved under it (disposed,
    // re-secured to `e2ee`, gone plaintext another way).
    if (!this.confirmReachable()) return;
    this.#announcedBy = undefined;
    this.#applyMode({ type: "local_confirm" });
  }

  /**
   * Whether a plaintext confirmation can be applied right now. The escape is
   * reachable from: mixed (T3), an unconfirmed interlude (T5), or — the ME-10
   * terminal-loud escape — a call that FAILED to secure while still
   * `negotiating` (retry exhaustion / loud failure): "Stay unencrypted". A
   * HEALTHY negotiation is excluded (no UI offers the button there, and the
   * guard makes the API unmisusable).
   * Terminal-loud populations (re-verify MED-B): retry exhaustion / loud
   * failure (`failed`/`resecuring`) AND a LATCHED loud media-plane error
   * while the state is still nominally `active` (e.g. `#enable` threw —
   * the E2EE worker died — and `#latchLoud` latched without failing the
   * session). All show the same terminal banner; all must make its
   * "Stay unencrypted" button real. A terminal session (`closed` /
   * `plaintext`) is never reachable — a disposed session must not have
   * `#announcedBy` cleared or a mode applied.
   */
  confirmReachable(): boolean {
    // Encrypted only: nothing to confirm, on any path (the native dialog, the
    // in-app confirm, and the re-check after a dialog all ask here).
    if (this.#forbidsPlaintext()) return false;
    if (this.#terminal()) return false;
    const mode = this.#callMode;
    if (mode.kind === "mixed") return true;
    if (mode.kind === "interlude") return !mode.localConfirmed;
    return (
      mode.kind === "negotiating" &&
      (this.#state === "failed" ||
        this.#state === "resecuring" ||
        this.#loudLatched)
    );
  }

  /**
   * ROUTING only: whether the NATIVE confirm dialog has a group to compute its
   * non-enrolled roster against. False at every permanent control terminus
   * (`#groupId` null after `#onRemovedSelf`, the re-establish caps, a group
   * action that threw) and while an establish or group action is in flight
   * (the id may be about to change under the dialog). This is NOT a security
   * predicate and NOT part of `confirmReachable()`: it decides WHICH confirm
   * runs, never WHETHER one may.
   */
  hasUsableGroup(): boolean {
    return (
      this.#groupId !== null &&
      !this.#establishInFlight &&
      !this.#groupActionPending
    );
  }

  /**
   * The in-app plaintext confirmation: the user pressed "Stay unencrypted" on
   * a terminal banner and the app's own blocking, per-device confirm was
   * answered (the caller owns that dialog). No native dialog — there is no
   * usable group for it to compute a roster against — and no announce (the
   * native side refuses `mls_not_confirmed` without a group). The resulting
   * interlude is stamped `confirmedVia: "app"`, so it is NOT sticky across a
   * re-secure (`interludeStickyAcrossResecure`): invariant 1 lets the window
   * outlive only the group state it was confirmed against.
   */
  async confirmLocalPlaintext(): Promise<void> {
    if (!this.confirmReachable()) return;
    this.#announcedBy = undefined;
    this.#applyMode({ type: "local_confirm", via: "app" });
  }

  /**
   * `confirmPlaintext` on a shell that refuses the in-app fallback
   * (`confirmFallbackAllowed: false`, iOS) when the native dialog cannot give
   * a confirmation: the gate stays paused and the call goes loud with the
   * curated `ENCRYPTION_UNCONFIRMED` error, as a CONTROL latch (a failed
   * confirmation is not a media-plane fact, so the heal never clears it).
   * Nothing at all under an existing latch: it already holds the gate and the
   * banner, and re-latching as `control` would upgrade a MEDIA latch and take
   * away a heal the media facts still allow. The banner's escape stays
   * reachable (`confirmReachable` admits a latched `negotiating` call), so a
   * later press asks the native dialog again.
   */
  #refuseConfirmFallback(why: string, cause?: unknown): void {
    console.error(
      `[mls] plaintext confirm refused, the call stays paused: ${why}`,
      cause,
    );
    if (this.#terminal() || this.#loudLatched) return;
    this.#latchLoud(new Error(ENCRYPTION_UNCONFIRMED), "control");
  }

  /**
   * A media-plane failure no remote evidence can answer (Stage 5 fix F3):
   * `state.tsx` routes the dead E2EE worker, a lost key push, an overdue
   * WebKit sender hold and a handleSender failure from before the session
   * existed here, never to `noteEncryptionError`, whose rotation-window
   * debounce any remote's SFU-declared encrypted status cancels.
   *
   * The `LocalKeyAckError` terminus (`#onRotationError`): the mode drops to
   * `negotiating` so the publish gate holds (a user-confirmed interlude is
   * kept, as there), and a CONTROL latch. Read un-keyed (`mediaKeyed: false`,
   * `#fatalMediaErrors`): what failed is this device's own media path, so the
   * chip is `not_encrypted`, never `cannot_verify`.
   *
   * What clears it: NOTHING inside this session. Not the heal (a control
   * latch never heals), so not a remote encrypted echo, a clean decode
   * witness, a peer's departure or re-Add, or a later epoch; and NOT a
   * re-establish either (`#resetRotationState` keeps the latch once a fatal
   * error was noted, `#fatalNoted`), so not a join, a fresh rejoin or a
   * successor migration. It ends only when this session object does: a
   * hang-up (`dispose`) or a NEW session, which starts without it. The user's
   * way out meanwhile is the latched banner's own: Leave, or an explicit
   * "Stay unencrypted" (`confirmReachable` admits a latched `negotiating`
   * call), which the latch does not block.
   *
   * Idempotent under an existing CONTROL latch (nothing to add, but the
   * re-establish rule above still applies to it), and it never downgrades
   * one: over a MEDIA latch it is `#latchLoud`'s evidence-based upgrade to
   * control. A closed or plaintext session reports nothing.
   */
  noteFatalMediaError(error: Error): void {
    if (this.#terminal()) return;
    this.#fatalNoted = true;
    if (this.#loudLatched && this.#loudOrigin === "control") return;
    console.error("[mls] fatal media-plane error: latching loud", error);
    this.#fatalMediaErrors.add(error);
    this.#lastError = error;
    this.#dropModeToNegotiating();
    this.#latchLoud(error, "control");
  }

  /**
   * The decode witness held the chip amber past its bound
   * (`WitnessAmberEscalation` in `mlsCallModePolicy.ts`, which `state.tsx`
   * runs and reports here once it reads `escalated`). That rule is a chip rule
   * and holds no gate; this is the session's half of it: the same loud MEDIA
   * latch a join-race hold takes when its deadline finds a silent drop, so
   * the publish gate folds to `negotiating` and the banner promises a pause
   * that is real. The error is the curated `ENCRYPTION_UNCONFIRMED`; it names
   * no pair, so only the heal's peer witnesses (a re-Add with all-new tracks,
   * a departure) can clear it, never the witness itself (it may contradict a
   * green, never rescue a red). Idempotent; a terminal session reports
   * nothing.
   */
  noteWitnessEscalated(): void {
    if (this.#terminal() || !this.#media) return;
    if (!this.#loudLatched) {
      console.error(
        "[mls] decode witness amber passed its bound: latching loud",
      );
    }
    this.#latchLoud(new Error(ENCRYPTION_UNCONFIRMED), "media");
  }

  /** Courier a best-effort §3.4 mode announcement (ME-4/ME-12). */
  async #announceDowngrade(): Promise<void> {
    if (!this.#groupId || this.#terminal()) return;
    try {
      const payload = await this.#deps.bridge.callAnnounce(
        this.#groupId,
        this.#deps.userId,
      );
      await this.#deps.bridge.mlsSendCtl(payload);
    } catch (error) {
      // Best-effort: an announce failure never blocks the local transition
      // (peers converge via their own mix detection, ME-4). Log for telemetry.
      console.warn(
        "[mls] downgrade announce failed (peers converge via mix)",
        error,
      );
    }
  }

  /**
   * A received §3.4 ctl-announce (T4/T5). Parse default-closed; act only on a
   * plaintext mode change from a verified member whose channel+group match the
   * live call. Never opens the local plaintext path — it re-words the banner
   * and offers the confirm.
   */
  #onCtlReceived(ctl: {
    sender_user_id: string;
    sender_device_id: string;
    payload: string;
  }): void {
    if (this.#terminal() || !this.#groupId) return;
    const parsed = parseCtlPayload(ctl.payload);
    if (!parsed) return; // unknown/forward-compat → quiet no-op (ME-15)
    if (parsed.groupId !== this.#groupId) return; // wrong group binding
    if (parsed.channelId !== this.#deps.channelId) return; // wrong channel
    // T4: only meaningful while mixed (an already-interlude member ignores a
    // duplicate announce — T5 dedupe). Publishing STAYS PAUSED.
    if (this.#callMode.kind !== "mixed") return;
    this.#announcedBy = ctl.sender_user_id;
    this.#applyMode({ type: "remote_announce" });
  }

  /** A3 (6.5): a NEW joiner refused at the roster cap — terminal + auto-leave. */
  #onCallFull(): void {
    if (this.#terminal()) return;
    this.#onLoud(new Error("call full for E2EE"));
    this.#applyMode({ type: "call_full" });
  }

  #cancelReupgrade(): void {
    if (this.#reupgradeTimer) {
      clearTimeout(this.#reupgradeTimer);
      this.#timers.delete(this.#reupgradeTimer);
      this.#reupgradeTimer = null;
    }
  }

  /**
   * The two places that release the `mixed` gate and then label `e2ee` call
   * this FIRST: when a loud latch would fold that label to `negotiating`,
   * assert it now (direct, eager — the `#dropModeToNegotiating` pattern) so
   * the negotiating gate is held before `mixed` is released. Without it the
   * gate sits empty for the chained microtask between the release and the
   * folded label — encrypted publishing, never plaintext, but a pause the
   * banner promises must not flicker.
   */
  #foldBeforeMixedRelease(): void {
    const next = modeUnderLoudLatch({ kind: "e2ee" }, this.#loudLatched);
    if (next.kind === "negotiating" && this.#callMode.kind !== "negotiating") {
      this.#setMode(next);
    }
  }

  /**
   * Reset the enable state machine on a group re-establish / teardown. If E2EE
   * was active (or mix-paused), keep publishing PAUSED through the re-secure —
   * the successor group's keys are not installed yet, so publishing now would go
   * plaintext under the still-set E2EE flag (plan §1.4: re-securing publishes
   * nothing). `#enable` resumes once the successor's first key lands. E2EE mode
   * on the Room is left ON (6.4 never disables into plaintext).
   */
  #resetEnableState(): void {
    this.#cancelReupgrade();
    // A NATIVELY-confirmed interlude keeps publishing plaintext THROUGH a
    // control-plane re-secure (the authorization came from the user, not from
    // group state; Room E2EE is off, so there is no key dependency). An
    // APP-confirmed interlude is withdrawn instead (invariant 1: a plaintext
    // window confirmed with no usable group does not outlive the re-secure;
    // `#dropModeToNegotiating` ran first in `#rejoinFresh`, so `negotiating`
    // is already held in lockstep and the user re-confirms over the new
    // group). Every other state pauses through the re-secure (successor keys
    // not installed). `interludeStickyAcrossResecure` is the single rule.
    const confirmedInterlude = interludeStickyAcrossResecure(this.#callMode);
    if (!confirmedInterlude && (this.#e2eeEnabled || this.#mixPaused)) {
      void this.#media?.pausePublishing?.("enable-window");
    }
    this.#e2eeEnabled = false;
    this.#mixPaused = false;
    this.#localDeclarationPlain = false;
    this.#localDeclarationRecheck = false;
    if (!confirmedInterlude) this.#announcedBy = undefined;
  }

  // ---- Heartbeat (step 6; §1.4) — bound stable-roster exposure ---------------

  /** Start (or restart) the self-rescheduling heartbeat tick. */
  #startHeartbeat(): void {
    this.#stopHeartbeat();
    this.#heartbeatEnabled = true;
    const tick = () => {
      if (!this.#heartbeatEnabled || this.#terminal()) return;
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        if (this.#heartbeatTimer === timer) this.#heartbeatTimer = null;
        void this.#maybeHeartbeat().finally(tick);
      }, HEARTBEAT_MS);
      this.#heartbeatTimer = timer;
      this.#timers.add(timer);
    };
    tick();
  }

  #stopHeartbeat(): void {
    this.#heartbeatEnabled = false;
    if (this.#heartbeatTimer) {
      clearTimeout(this.#heartbeatTimer);
      this.#timers.delete(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  /**
   * Stage a heartbeat self-update iff we are the LOWEST online leaf (§1.4) — a
   * deterministic single committer on a stable roster (the roster reorders as
   * leaves depart, so the duty fails over). Submitted + arbitrated like any
   * commit; the empty self-update also exercises the desync machinery.
   */
  async #maybeHeartbeat(): Promise<void> {
    if (this.#state !== "active" || !this.#groupId) return;
    let lowest: { user_id: string; device_id: string } | undefined;
    try {
      const state = await this.#callStateClassified(this.#groupId);
      lowest = state.members[0];
    } catch {
      return;
    }
    if (this.#state !== "active" || !this.#groupId) return;
    if (
      !lowest ||
      lowest.user_id !== this.#deps.userId ||
      lowest.device_id !== this.#deps.deviceId
    ) {
      return; // not the lowest leaf — another member heartbeats
    }
    const groupId = this.#groupId;
    await this.#stageAndSubmit(
      () => this.#deps.bridge.callHeartbeat(groupId),
      "heartbeat",
    );
  }

  // ---- Small utilities ------------------------------------------------------

  async #safeLeave(groupId: string): Promise<void> {
    this.#forgetRemovedSelf(groupId);
    try {
      await this.#deps.bridge.callLeaveCleanup(groupId);
    } catch (error) {
      console.error("[mls] leave-cleanup failed", error);
    }
  }

  /**
   * Refresh the channel's recency record (D7) for `groupId` at `epoch`, only
   * while it is this session's live group and this establish joined it: a
   * record is what lets a later page resume the group, so it never names a
   * group this device is not provably in.
   */
  #touchResumeRecord(groupId: string, epoch: number): void {
    if (this.#terminal() || groupId !== this.#groupId) return;
    if (this.#joinedGeneration !== this.#establishGeneration) return;
    this.#deps.bridge.touchResumeRecord(
      this.#deps.channelId,
      groupId,
      Math.max(0, epoch),
    );
  }

  async #withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("mls operation timed out")),
        ms,
      );
      this.#timers.add(timer);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#timers.delete(timer);
      }
    }
  }

  #terminal(): boolean {
    return this.#state === "closed" || this.#state === "plaintext";
  }

  /** See `plaintextForbidden` on the deps. Only an explicit `false` allows. */
  #forbidsPlaintext(): boolean {
    return this.#deps.plaintextForbidden !== false;
  }

  #toActive(): void {
    this.#reestablishes = 0;
    this.#setState("active");
    // Opportunistically PROVE enrolment rather than assume it: reaching
    // "active" is exactly the belief that was wrong in the silent failure, so
    // the proof is our own leaf in the natively-verified roster. Never alarms
    // here — the ladder is not exhausted, so an unproven check just reschedules.
    void this.#assertSelfEnrolled(false);
    // Begin reconciling the SFU set against the MLS roster (step 5) + the
    // lowest-leaf heartbeat (step 6). Idempotent — a re-establish restarts fresh
    // loops; both no-op before `bindMedia` / on feature-off.
    this.#startReconcile();
    this.#startHeartbeat();
  }

  #toPlaintext(): void {
    // Encrypted only: there is no plain version of this call. The gate stays
    // held and the call goes loud; the user can leave.
    if (this.#forbidsPlaintext()) {
      this.#onLoud(new Error(ENCRYPTED_ONLY_NOT_ENCRYPTED));
      return;
    }
    // Quiet (L4) — feature off / not an E2EE call; NOT a loud failure.
    this.#setState("plaintext");
    this.#setMode({ kind: "off" }); // T0a — no chrome on a plain voice call
  }

  #toResecuring(reason: string): void {
    console.warn("[mls] re-securing:", reason);
    this.#setState("resecuring");
    this.#armResecuringDeadline(reason);
  }

  /**
   * The lifecycle backstop: "re-securing" always ends LOUD, or with an OWNER
   * still working on it — and never in a green of its own making.
   *
   * `#toResecuring` only logs and sets the state; each caller trusts some
   * other path to end it. When that path had already run (a join ladder that
   * adopted its Welcome mid-await), was dropped (a group action behind
   * another) or never existed (removed while no longer in the SFU), the chip
   * sat amber for the rest of the call with no banner, while this device
   * refused admits and heartbeats.
   *
   * Armed by the first entry of an episode; a repeat entry never walks it
   * forward. At the deadline:
   *  - the state already left `resecuring` → nothing (`#setState` normally
   *    cancels it first);
   *  - an owner is still working (`#resecuringHasOwner`) → one more bound;
   *  - otherwise → latch loud as `control`: a stuck control plane is not
   *    something media evidence may heal. `#latchLoud` de-duplicates under an
   *    existing latch and folds `e2ee` to `negotiating`, so the publish gate
   *    is held and the Leave / Stay-unencrypted banner renders.
   *
   * 🔴 No arm may produce green — no `#toActive`, no `#enrolmentProven`.
   * `enrolmentVerdict` answers `enrolled` whenever the session is terminal,
   * and roster presence cannot disprove why a session re-secured: a timer
   * that promoted to green would be the "green by default" defect again.
   *
   * Bound: `RESECURE_ESCALATE_MS`, the time the design gives any re-securing
   * to resolve before it goes loud. It cannot cut a live ladder short, since
   * it re-arms for as long as an owner holds the state; it only has to cover
   * the hand-off from one owner to the next, and every hand-off happens in
   * the same task (`#toResecuring` then `#scheduleReestablish`, or inside a
   * running group action).
   */
  #armResecuringDeadline(reason: string): void {
    // A session that could not enter `resecuring` (closed) arms nothing.
    if (this.#state !== "resecuring" || this.#resecuringDeadline) return;
    this.#resecuringDeadlineReason = reason;
    this.#scheduleResecuringDeadline();
  }

  #scheduleResecuringDeadline(): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#resecuringDeadline = null;
      this.#onResecuringDeadline();
    }, RESECURE_ESCALATE_MS);
    this.#resecuringDeadline = timer;
    this.#timers.add(timer);
  }

  #onResecuringDeadline(): void {
    const reason = this.#resecuringDeadlineReason;
    if (this.#state !== "resecuring") {
      this.#resecuringDeadlineReason = null;
      return;
    }
    if (this.#resecuringHasOwner()) {
      this.#scheduleResecuringDeadline(); // same bound, same reason
      return;
    }
    this.#resecuringDeadlineReason = null;
    const error = new Error(
      `MLS call stayed re-securing with nothing left to end it (${reason}) — media may not be end-to-end encrypted`,
    );
    console.error("[mls] re-securing backstop fired", error);
    this.#latchLoud(error, "control");
  }

  /**
   * Whether something still holds a `resecuring` state that will end it on
   * its own, each on its own bound:
   *  - an establish: every DS request in it rides the transport's per-request
   *    deadline (`MLS_REQUEST_DEADLINE_MS`, 45 s), every Welcome wait is a
   *    timer, and the ladder is capped by `MAX_JOINER_RETRIES` and
   *    `MAX_REESTABLISH`;
   *  - a scheduled or running group action, which runs such an establish or
   *    ends in the group-action catch's `#onLoud`;
   *  - before the first establish (`#establishGeneration` still 0),
   *    `start()`'s KeyPackage enrolment. The negotiating fail-safe shows a
   *    slow enrolment (a 429 wait) as amber at 5 s, and a latch taken here
   *    would outlive the create that follows and leave an encrypted call red
   *    for good. Its requests ride the same deadline; a legacy MFA prompt is
   *    user-driven, and the 240 s self-enrolment assertion ends that loud.
   *  - a Welcome currency check IN FLIGHT (not merely pending), bounded by
   *    `WELCOME_CURRENCY_DEADLINE_MS` and ending active, rejoining or loud.
   */
  #resecuringHasOwner(): boolean {
    if (this.#welcomeCurrencyCheck !== null) return true;
    return (
      this.#establishInFlight ||
      this.#groupActionPending ||
      this.#establishGeneration === 0
    );
  }

  #cancelResecuringDeadline(): void {
    if (this.#resecuringDeadline) {
      clearTimeout(this.#resecuringDeadline);
      this.#timers.delete(this.#resecuringDeadline);
      this.#resecuringDeadline = null;
    }
    this.#resecuringDeadlineReason = null;
  }

  #onLoud(error: unknown): void {
    if (this.#state === "closed") return; // disposed: the abort is ours
    console.error("[mls] loud failure", error);
    this.#lastError = error;
    this.#setState("failed");
    // A terminal session failure MUST reach the UI. `#setState` alone does not:
    // `onStateChange` is optional and state.tsx does not pass it, and
    // `chipState` reads `session.state()` non-reactively so a flip to "failed"
    // re-renders nothing. `#latchLoud` is the wired path (onEncryptionState →
    // callEncryptionLatch → a LOUD chip (`cannot_verify` when keyed, else
    // `not_encrypted`)); it self-dedups.
    this.#latchLoud(error);
  }

  #setState(state: MlsSessionState): void {
    if (this.#state === "closed") return; // closed is terminal
    this.#state = state;
    // Leaving `resecuring` (to active, failed, plaintext or closed) is the
    // backstop's one canceller besides `dispose`, which clears `#timers`.
    if (state !== "resecuring") this.#cancelResecuringDeadline();
    this.#deps.onStateChange?.(state);
  }
}
