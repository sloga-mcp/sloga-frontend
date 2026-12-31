/**
 * Desktop E2EE bridge (implementation plan, slice 3).
 *
 * Implements stoat.js's `E2EEAdapter` against the Tauri native crypto layer
 * (`acutest-desktop/src-tauri`). The webview is a COURIER: every key
 * decision (send mode, bundle verification, identity pinning) happens in
 * the native layer from local truth; this module shuttles public bundles,
 * envelopes and display plaintext between HTTP/WebSocket and IPC.
 *
 * Downgrade stance (invariants 1–3): `handleDirectMessageSend` returns null
 * — allowing the ordinary plaintext path — ONLY when the native layer's
 * `e2ee_send_mode` verdict is `plaintext` (never-encrypted conversation,
 * never-pinned peer). Every failure in encrypt mode THROWS: a lying or
 * broken server surfaces as a hard error, never as a silent plaintext send.
 * This is the webview half of the contract whose native half is gated by
 * `e2ee-core/tests/hostile_server.rs`.
 *
 * Sender-initiated upgrade (slice-3 gate LOW #4): a plaintext-verdict
 * conversation whose peer advertises opt-in (`User.e2eeEnabled`) gets an
 * encryption attempt on the next text send. The advertisement is an
 * UPGRADE trigger only — strictly one-directional server input. A server
 * lying "not opted in" merely preserves today's honest plaintext (no lock
 * shown); lying "opted in" leads to a bundle fetch whose contents are
 * signature-verified and TOFU-pinned natively, the same trust step the
 * receive path already performs on a first inbound message (safety-number
 * verification hardens TOFU in slice 5). If no verified keys come back,
 * nothing is pinned and the conversation stays plaintext.
 *
 * Encrypted direct message marks (`dmMarks.ts`): direct message text names
 * its chat (`mark_dm`), so the server records the chat as encrypted. In a
 * chat counted as marked where the person has not chosen plain text
 * (`plainChosen`), nothing falls back to plain: the upgrade above is tried
 * without its plaintext fallback, and every other plain exit of a send or a
 * file upload is refused through the policy. Without a mark every decision
 * is the one made before marks existed. While the marks have no answer yet,
 * these send decisions (and only these) count a chat that is likely
 * encrypted as marked. The person's choices of plain text are also kept in
 * webview storage for this account, since not every shell can list them.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { t } from "@lingui/core/macro";
import { ReactiveMap } from "@solid-primitives/map";
import type { Accessor } from "solid-js";
import { ulid } from "ulid";

import type {
  Channel,
  Client,
  E2EEAdapter,
  E2EEDataMessageSend,
  E2EEDraftFile,
  E2EEServerEvent,
  Message,
} from "stoat.js";
import {
  PROTECTED_SERVER_HEADERS,
  ProtectedChannelUnavailable,
  ProtectedFieldRefusedClient,
  UserFlags,
} from "stoat.js";

import {
  encryptedLimit,
  primeSendLimit,
  routeFor,
  setSendClamp,
} from "../common/lib/e2eeSendLimit.ts";
import {
  E2EE_CONFIRM_MAX_DESKTOP,
  E2EE_CONFIRM_MAX_MOBILE,
  E2EE_SEND_FALLBACK_MAX,
  isChunkedSize,
  LEGACY_ONE_SHOT,
  parseSendClamp,
} from "../common/lib/e2eeSizes.ts";
import { purgeSensitive } from "../common/lib/translation";
import type { ResumeCommitRef, ResumePrefetch } from "../rtc/mlsRejoinPolicy";
import { workerProbeResult } from "../rtc/workerProbe";
import { ENCRYPTED_ONLY_BLOCKED_ERROR_NAME } from "./apiErrorType.ts";
import {
  type ChunkedRow,
  type ChunkedTarget,
  type ChunkedUnavailable,
  type ChunkedView,
  ChunkedQueue,
} from "./chunkedQueue.ts";
import { trackedFileState } from "./chunkedTracked.ts";
import { classifyDeviceDelete } from "./deviceDeleteClassifier.ts";
import { dmMarks } from "./dmMarks.ts";
import { nativeRejectError } from "./e2eeCallPlaneIos";
import {
  CLAIM_RETRY_DELAY_MS,
  claimRefusal,
  heldElsewhereStep,
} from "./e2eeClaimPolicy.ts";
import { decryptBump } from "./e2eeConversationBump";
import {
  type DeviceSharedState,
  type DeviceSharedStorage,
  clearDeviceShared,
  clearHeldStrike,
  clearWasShared,
  mergeDeviceShared,
  readDeviceShared,
  readHeldStrike,
  readWasShared,
  writeDeviceShared,
  writeHeldStrike,
  writeWasShared,
} from "./e2eeDeviceShared.ts";
import {
  type E2EEMessageMeta,
  type E2EERowMarker,
  type E2EESendOptions,
  type EphemeralShell,
  type SendRefusal,
  type SweepAnswer,
  type TimedSendAvailability,
  activeDevicesIn,
  cursorAt,
  ExpiryScheduler,
  isTypedError,
  isUnknownCommand,
  messageMetaOf,
  nativeSendOptions,
  newMid,
  parseRemoved,
  pastPointer,
  peerSupport,
  readE2EESendOptions,
  rowMarkerOf,
  sameMeta,
  sendRefusalOf,
  silentAction,
  stringList,
  SWEEP_AFTER,
  timedFileRefusal,
  timedSendDecision,
  unreadAfterRemoval,
} from "./e2eeEphemeral.ts";
import {
  type GroupGrowthOutcome,
  groupEnableNamedIds,
  groupEnableRoster,
  groupGrowthDisplayNames,
  groupGrowthNeedsBundle,
  groupGrowthOutcomeOf,
} from "./e2eeGroupGrowth.ts";
import {
  type GroupSendDecision,
  type PlaintextProof,
  type ProofCacheEntry,
  groupSendDecision,
  historySource,
  listingHasDevices,
  planProof,
  PROBE_WINDOW_CAP,
} from "./e2eeGroupSendGate.ts";
import {
  type OwnDeviceView,
  parseRemainingDevices,
  sessionNameOf,
  toOwnDeviceViews,
} from "./e2eeOwnDevices.ts";
import {
  backupRefreshFocusDue,
  capacitorAttachmentUrl,
  capacitorClipboardImageInWebview,
  capacitorCouriersOrphanedRecovery,
  capacitorNativeE2EE,
  iosMediaE2EEReady,
  mediaE2EEPlatformSupported,
  shellRefreshesBackup,
} from "./e2eePlatform";
import {
  type BundleTextTruncated,
  type HistorySeamPorts,
  type ProtectedHistoryManagerApi,
  type ProtectedHistoryPort,
  type RestoreTextSummary,
  applyHistoryPolicy,
  bundleTextTruncated,
  historyManagerOf,
  preHistoryStateOf,
  restoreTextSummary,
} from "./e2eeProtectedHistorySeam.ts";
import { protectorSendErrorCopy } from "./e2eeProtectorCopy";
import {
  type CallRosterOutcome,
  type RatelimitTransportOptions,
  CALL_PLANE_RATELIMIT_RETRIES,
  fetchWithRatelimitPolicy,
  isMlsPath,
  MLS_REQUEST_DEADLINE_MS,
  settleCallRosterReconcile,
} from "./e2eeRatelimitPolicy";
import { createReceiptScheduler } from "./e2eeReceipts.ts";
import {
  type DeleteForEveryoneResult,
  type RetractNotice,
  deleteBlob,
  OwnBlobs,
  PendingRetracts,
  Retractor,
} from "./e2eeRetract.ts";
import { isNoteToSelfConversation, resolveDmConversation } from "./e2eeSelfDm";
import { errorName, settleDelivered } from "./e2eeSendSettle";
import { parseSplitCapability } from "./e2eeSplitCapability.ts";
import {
  adoptTrustedRow,
  isTrustedId,
  trustEncryptedId,
} from "./e2eeTrustedRow";
import {
  buildPlainWriteInput,
  channelKindOf,
  peerTurnedOff,
} from "./encryptedOnlyGuard.ts";
import {
  forgetSeen,
  isSeen,
  latchAccountId,
  latchedForClient,
  rememberSeen,
} from "./encryptedOnlyLatch.ts";
import {
  type BlockReason,
  type PlainWriteInput,
  decidePlainWrite,
  reasonFor,
} from "./encryptedOnlyPolicy.ts";
import { ephemeralDmAdvertised } from "./ephemeralDmFlag.ts";
import {
  activeDeviceCount,
  claimIncludeFlight,
  classifyBundleFetchError,
  classifyIncludeBundle,
  groupStateIncludable,
  hasIdentityChanged,
  includeCountedMembers,
  includeEnvelopeEstimate,
  includeOverEnvelopeCap,
  includeOverMemberCap,
  newMemberUndelivered,
} from "./groupInclude";
import { classifyEnvelopeError } from "./mlsEnvelopeClassify";
import {
  type MlsBufferedEnvelope,
  inboundRoute,
  mlsHoldVerdict,
  MlsInboundBuffer,
} from "./mlsInboundBuffer";
import {
  type ResumeClaim,
  type ResumeStorage,
  clearResumeRecord as clearStoredResumeRecord,
  KeptLocalGroups,
  prefetchResume as runResumePrefetch,
  writeResumeRecord,
} from "./mlsResumeKeep";
import { plainCopy } from "./plainArgs";
import { IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW } from "./popout";
import { dialogNames } from "./protectedAccountName";
import {
  type BlobAnswer,
  type NativeFetchAnswer,
  type NativeUploadAnswer,
  type PreparedProtectedFile,
  anySignal,
  askCapability,
  checkCiphertext,
  checkPlaintextSize,
  checkPrepared,
  fetchAllowedIn,
  fetchToNative,
  filesManagerOf,
  nativeFetchResult,
  nativeUploadAnswer,
  orAborted,
  postBlob,
  prepareArgsOf,
  prepareHeaders,
  PROTECTED_FETCHES_IN_FLIGHT,
  PROTECTED_MAX_FILES,
  PROTECTED_NATIVE_FETCH_TOTAL_MS,
  PROTECTED_UPLOAD_TOTAL_MS,
  PROTECTED_UPLOADS_IN_FLIGHT,
  ProtectedAttachmentError,
  ProtectedAttachmentRefused,
  protectedBlobsUrl,
  ProtectedFileTracker,
  protectedFileUrl,
  requireAttach,
  requireReady,
  RetryAfterGate,
  SerialCalls,
  storeArgsOf,
  storeHeaders,
  throwIfAborted,
  toAttachmentError,
  TransferLimiter,
  uploadSameBytes,
  withDeadline,
} from "./protectedAttachmentBridge.ts";
import { canAttach } from "./protectedAttachmentPolicy";
import {
  fetchProtectedChannelsFlag,
  FlagRereadGate,
} from "./protectedChannelsFlag";
import {
  recipientsLackLargeFilesCopy,
  uploadBusyCopy,
  uploadFailCopy,
  uploadPauseCopy,
} from "./protectedCopy";
import { type OwnListingRequest, OwnListingCache } from "./protectedOwnListing";
import {
  type AndroidProbe,
  type AndroidTextCapability,
  type FlagEvent,
  type FlagState,
  type ShellTransportKind,
  type StoreOwnerCheck,
  type StructuralInput,
  mapRecoveryInvokeError,
  mapTextInvokeError,
  protectedPlatformTag,
  reduceFlag,
  storeOwnerAllows,
  structuralState,
} from "./protectedPlatform";
import type { ResecureInputs } from "./protectedResecurePolicy";
import {
  type TextSinkSource,
  routeMls,
  textSinkEnvelope,
} from "./protectedRouter";
import {
  isProtectedSendError,
  toProtectedSendError,
} from "./protectedSendError";
import { ServerMembers } from "./protectedServerMembers";
import {
  type NativeListProblem,
  type PinCall,
  NativeServerList,
  seatListServerFor,
  serverCommandAbsent,
  serverPinInput,
  ServerPinner,
} from "./protectedServerNative";
import {
  type OwnerConfirmResult,
  type ProtectedServerPort,
  ProtectedServerOwner,
} from "./protectedServerOwner";
import {
  channelTiedTo,
  protectedShieldServer,
  serverOfChannel,
  serverSnapshotsOf,
} from "./protectedServerStore";
import {
  type ServerBatchProgress,
  type TextServerCommand,
  type TextServerCommandArgs,
  type TextServerCommandResult,
  SERVER_CAP_BINDING,
  SERVER_CAP_OWNER,
  SERVER_CAP_PIN,
} from "./protectedServerTypes";
import {
  type ProtectedShieldState,
  computeShieldState,
  shieldInputsFromView,
} from "./protectedShield";
import {
  type ProtectedTextHistoryDeps,
  type ProtectedTextManagerExtraCallbacks,
  PROTECTED_HISTORY_EPOCH_KEY_PREFIX,
  ProtectedTextManager,
  recoverySeats,
} from "./protectedText";
import { TextIdIndex } from "./protectedTextIds";
import {
  decryptRow,
  encryptAndSend,
  markerForError,
  protectedFileStates,
  sendStoreKey,
} from "./protectedTextMessages";
import {
  cancelPendingSeats,
  moveOwnerKey,
  pendingSeats,
  protect,
  recoverOwnership,
  recoveryFlows,
  setHistory,
  setSeats,
  signOwnerDevices,
  wipeHistory,
} from "./protectedTextOwner";
import {
  type FileMeta,
  type ProtectedChannelInfo,
  type ProtectedChannelsFlag,
  type ProtectedChannelView,
  type ProtectedMessageRow,
  type ProtectedMessageView,
  type ProtectedRecoveryPort,
  type ProtectedSendFiles,
  type ProtectedTextManagerApi,
  type ProtectedTextManagerCallbacks,
  type ProtectedTextManagerDeps,
  type ProtectedTextPort,
  type ProtectedToastKind,
  type ProtectedUiApi,
  type RecoveryResult,
  type RecoveryReviewer,
  type SeatListServer,
  type TextApiHeaders,
  type TextApiMethod,
  type TextApiResponse,
  type TextAttachmentCommand,
  type TextAttachmentCommandArgs,
  type TextAttachmentCommandResult,
  type TextChunkedCommand,
  type TextCommand,
  type TextCommandArgs,
  type TextCommandResult,
  type TextRecoveryCommand,
  type TextRecoveryCommandArgs,
  type TextRecoveryCommandResult,
  type TextRecoveryFlowCommand,
  type TimelineMarker,
  type TransferPauseReason,
  parseSendError,
  parseTransferError,
  TEXT_ATTACHMENT_COMMANDS,
  TEXT_CHUNKED_COMMANDS,
  TEXT_COMMANDS,
  TEXT_RECOVERY_COMMANDS,
} from "./protectedTextTypes";

/** Author id used for locally-injected system/marker messages */
const SYSTEM_AUTHOR = "00000000000000000000000000";

/**
 * What an own-account device marker tells the user to do about a device
 * that isn't theirs.
 *
 * Native records own-account device rows (`device_added`, `device_readded`,
 * `device_revoked`) under note-to-self, whose conversation id is our own
 * id. Those rows are not yet shown in a dedicated place, and this client
 * never files them into a DM or group (`e2eeSelfDm`). Inside a DM or group
 * view the text is reached only by a row whose detail names our own id
 * (`#isOwnDeviceRow`).
 *
 * "Log Out Other Sessions" (Settings > Sessions) sends
 * `DELETE /auth/session/all` with an MFA ticket, and the server revokes
 * every E2EE device not bound to the surviving session
 * (`Account::delete_all_sessions`). Changing the password alone ends no
 * session and revokes no device, but without it whoever added the device
 * can sign in again. Not the per-session "Log Out" button: it sends no MFA
 * ticket, which `DELETE /auth/session/{id}` requires.
 */
const OWN_DEVICE_REMEDY =
  "change your password, then choose Log Out Other Sessions in Settings > Sessions";

/** Tauri IPC surface (global, `withGlobalTauri`) */
type TauriGlobal = {
  core: {
    /**
     * JSON args by default; a `Uint8Array` payload uses Tauri's raw-body
     * IPC (efficient byte transfer) with metadata in `options.headers`.
     */
    invoke<T>(
      command: string,
      args?: Record<string, unknown> | Uint8Array,
      options?: { headers?: Record<string, string> },
    ): Promise<T>;
  };
  /** Event bus (core:event) — used by the key-backup recovery courier */
  event?: {
    listen<T>(
      event: string,
      handler: (event: { payload: T }) => void,
    ): Promise<() => void>;
  };
};

/**
 * Scrubbed, typed error crossing the IPC (see e2ee-core `Error`). `type` is
 * an open string, not a closed union: callers match the tags they handle
 * and rethrow the rest. Group growth adds `busy` (another growth dialog is
 * open, or a decline locked the group's prompt) beside `declined`; its
 * refusals are `invalid_argument` with `field` `roster_changed`,
 * `roster_mismatch` or `self_user_id`, and
 * `mls_store_owned_by_another_account`.
 */
type NativeError = {
  type?: string;
  user_id?: string;
  device_ids?: string[];
  /** `invalid_argument` only: the refused input (e.g. `roster_changed`) */
  field?: string;
};

type NativeStatus = {
  enabled: boolean;
  published: boolean;
  device_id: string | null;
  protocol_version: number;
};

/**
 * Native send-mode verdict. The two `group_*` modes come only from
 * `e2ee_send_mode_group`, for a group this device holds no record of:
 * `group_unconfirmed` (no evidence either way) and `group_unestablished`
 * (encrypted traffic for the group reached this device, but no
 * `group_enable` did). Neither is plaintext: see `#groupPlaintextProof`.
 */
type SendModeVerdict =
  | { mode: "encrypt" }
  | { mode: "blocked"; device_ids: string[] }
  | { mode: "plaintext" }
  | { mode: "peer_downgraded"; user_id: string }
  | { mode: "group_unconfirmed" }
  | { mode: "group_unestablished" };

/**
 * Composer-facing send mode (the `sendModes` values). `"unconfirmed"` is a
 * group this device holds no record of and has not proven unencrypted. It
 * counts as encrypted for sending and for server actions; only history is
 * the server's, because there is no local transcript to show.
 */
export type ComposerE2EEMode =
  | "encrypt"
  | "blocked"
  | "plaintext"
  | "peer_downgraded"
  | "unconfirmed";

/**
 * The `mode` of a native verdict, read defensively: the IPC hands back
 * untyped JSON, and a malformed verdict must decide nothing.
 */
function verdictMode(verdict: unknown): unknown {
  return typeof verdict === "object" && verdict !== null
    ? (verdict as { mode?: unknown }).mode
    : undefined;
}

/** Per-listing deadline for the group plaintext proof [M5]. */
const PROOF_LISTING_DEADLINE_MS = 5_000;

/** The window `PROBE_WINDOW_CAP` counts proof listings over. */
const PROOF_WINDOW_MS = 10_000;

/**
 * How long a proof waits, once per connection, for this connection's
 * device claim: peer listings before it are refused (401).
 */
const PROOF_CLAIM_WAIT_MS = 5_000;

/**
 * How long a proven "plaintext" survives a reconnect's cache drop while
 * the post-claim re-probe runs: the claim wait plus one listing deadline,
 * with slack. Re-armed by the claim's own invalidation.
 */
const PROOF_HOLD_MS = 15_000;

/** Send-path copy for the two group confirm decisions. */
const GROUP_UNCONFIRMED_COPY =
  "This device can't confirm this group is unencrypted. Other members may have turned on encryption. Confirm before sending unencrypted. Nothing was sent.";
const GROUP_UNESTABLISHED_COPY =
  "Encrypted messages for this group reached this device, but it doesn't have the group's keys. Confirm before sending unencrypted. Nothing was sent.";

/** Group roster entry + state (native `GroupState`) */
type GroupMember = {
  user_id: string;
  status: "active" | "announced" | "removed";
};
type GroupState = {
  conversation_id: string;
  encrypted_since: number | null;
  downgraded_at: number | null;
  peer_downgraded_by: string | null;
  pending_downgrade: boolean;
  members: GroupMember[];
};

// Group-growth decisions live in a loadable, spec'd module
export {
  type GroupGrowthOutcome,
  groupEnableNamedIds,
  groupEnableRoster,
  groupGrowthDisplayNames,
  groupGrowthNeedsBundle,
  groupGrowthOutcomeOf,
} from "./e2eeGroupGrowth.ts";

// Timed and deletable messages: the helpers the composer, draft and message
// lanes use, beside the bridge's own methods
export {
  type E2EEMessageMeta,
  type E2EERowMarker,
  type E2EESendOptions,
  type SendRefusal,
  type TimedSendAvailability,
  attachE2EESendOptions,
  E2EE_REFUSED_SEND_ERROR_PREFIX,
  isMid,
  isTtl,
  newMid,
  oneDeviceLacks,
  refusedReasonOf,
  refusedSendError,
  timedSendAvailableOn,
} from "./e2eeEphemeral.ts";
export {
  type DeleteForEveryoneResult,
  type RetractNotice,
} from "./e2eeRetract.ts";
// The server switch the delete items wait for (specs bundle this file)
export { loadEphemeralDmFlag } from "./ephemeralDmFlag.ts";

/** Native `SafetyNumber` (digits + verification flags — never key bytes) */
export type SafetyNumber = {
  digits: string;
  binding_verified: boolean;
  user_verified: boolean;
};

export type KeyBundle = { user_id: string; devices: unknown[] };

/**
 * Whether a member can be included in an encrypted group's encryption
 * (`groupIncludePreflight`). `ok` carries the freshly fetched bundle the
 * include must use; a refusal means nobody may be added.
 */
export type GroupIncludePreflight =
  | { kind: "ok"; bundle: KeyBundle }
  | {
      kind: "refuse";
      reason:
        | "not_ready"
        | "not_encrypted"
        | "no_keys"
        | "too_many"
        | "unavailable";
    };

/**
 * How a native-confirm-gated "mark verified" or "accept new key" ended.
 * The shells show a NATIVE dialog with the safety number and bind the
 * commit to the keys it showed. `declined` (the user cancelled), `busy`
 * (another consent dialog is open, or a recent decline locked this
 * peer's prompt) and `keys_changed` (the keys moved while the dialog was
 * open) are answers, not failures: nothing was written natively.
 */
export type IdentityConfirmOutcome =
  | "ok"
  | "declined"
  | "busy"
  | "keys_changed";

/**
 * The outcome a native identity-confirm rejection resolves as, or null
 * when it is a real failure the caller rethrows. `declined` and `busy`
 * read as group growth reads them; the binding refusal is
 * `invalid_argument` with `field` `keys_changed`.
 */
function identityConfirmOutcomeOf(
  error: unknown,
): Exclude<IdentityConfirmOutcome, "ok"> | null {
  const answer = groupGrowthOutcomeOf(error);
  if (answer) return answer;
  if (typeof error !== "object" || error === null) return null;
  const { type, field } = error as { type?: unknown; field?: unknown };
  return type === "invalid_argument" && field === "keys_changed"
    ? "keys_changed"
    : null;
}

/** A key-backup upload bundle produced natively (opaque ciphertext) */
export type BackupBundle = {
  header: string;
  ciphertext: string;
  generation: number;
  truncated: boolean;
  /**
   * Protected channels S4 (design 8.5): the text section's `truncated` as
   * this bundle was built; absent when the bundle carries no text section.
   */
  text_truncated?: "none" | "oldest" | "all";
};

/**
 * Outcome of a native restore (`backup.rs` `RestoreReport`). The three
 * `text_*` keys are the Protected-channel text section (S4, design 8.5) and
 * each is omitted at its default.
 */
export type RestoreReport = {
  /** The SOURCE device the backup was taken on. */
  device_id: string;
  /** The NEW device this install now is. */
  new_device_id: string;
  messages: number;
  conversations: number;
  peers: number;
  truncated: boolean;
  generation: number;
  created_at: number;
  /** Protected-channel epochs restored; absent when 0. */
  text_epochs?: number;
  /**
   * The text section's `truncated`; absent when the backup carried no
   * section or all of it was skipped.
   */
  text_truncated?: "none" | "oldest" | "all";
  /**
   * Absent when false. With `text_truncated` present: some history keys
   * were left out; without it: nothing of the text section was restored.
   */
  text_skipped?: boolean;
};

/** One device's backup blob returned by the restore fetch */
type BackupBlob = {
  header: string;
  ciphertext: string;
  generation: number;
};

/** Local + server backup status for the Security & Privacy card */
export type BackupStatusView = {
  /** A recovery code has been created locally */
  exists: boolean;
  /** Last generation built locally */
  generation: number;
  /** Last generation the server confirmed (optimistic — design §4.5) */
  uploadedGeneration: number;
  /** Whether a blob is present on the server for this device (honest-server
   *  signal only; a compromised webview can fake this — design §4.5 H3) */
  serverHasBackup: boolean;
  createdAt: number;
  refreshedAt: number;
};

/**
 * This device is enabled but its first publication has not landed: a
 * restore (which mints a new device) or an interrupted "Start fresh"
 * (multi-device plan D3). `sourceDeviceId` is the restored-from device,
 * where the shell reports it (Android); null elsewhere.
 */
export type PublishPendingState = {
  via: "restore" | "resume";
  sourceDeviceId: string | null;
  at: number;
};

export type { DeviceSharedState };

/** The server refused a claim or publish because this device was removed. */
export type DeviceRemovedState = { deviceId: string; at: number };

/** Another of this account's devices published keys (D7 toast). */
export type OwnDeviceAddedEntry = {
  deviceId: string;
  splitFrom: string | null;
  sessionName: string | null;
  at: number;
};

export type { OwnDeviceView };

/** What `splitDevice` did ("make this a separate device", D5). */
export type SplitResult =
  | { kind: "split"; deviceId: string; previousDeviceId: string }
  | { kind: "declined" }
  | { kind: "cancelled" }
  | { kind: "unavailable" }
  | { kind: "busy" }
  /** An MLS call is active on this bridge; nothing was asked or staged. */
  | { kind: "in_call" };

/**
 * What `disable()` did. `shared`: this install shares its device with
 * another live install, so nothing was wiped or revoked (turning it off
 * here would turn it off there too); offer the split. `held_elsewhere`: the
 * server refused the revoke after the local wipe because the other install
 * holds the device; it keeps working, the account flag is kept, and this
 * install can only start fresh.
 */
export type DisableResult =
  | {
      kind: "disabled";
      revokeFailed: boolean;
      deviceId?: string;
      remainingDevices: number | null;
    }
  | { kind: "shared" }
  | { kind: "held_elsewhere"; deviceId?: string };

/** Server count after a device removal; null when unknown (old server). */
export type RemoveDeviceResult = {
  remainingDevices: number | null;
  backupDeleted: boolean | null;
};

/**
 * A non-2xx answer from an /e2ee route. The message text is the one `#api`
 * always threw (callers match on it); `type` is the JSON body's error tag,
 * when there was one.
 */
export class E2EEApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly type?: string,
  ) {
    super(message);
    this.name = "E2EEApiError";
  }
}

/**
 * `PUT /e2ee/backup` answered with a generation other than the one sent: the
 * server kept another blob, so this upload is not recorded as done. The
 * message is for logs only; `components/i18n/errors.ts` matches the name
 * and shows its own words.
 */
export class BackupNotStoredError extends Error {
  constructor() {
    super("The server did not store this backup generation");
    this.name = "BackupNotStoredError";
  }
}

/**
 * A desktop create or rotate whose recovery window's upload failed for any
 * other reason (a 413, 429 or 5xx, the network, a native take that threw),
 * or that had no outcome within `RECOVERY_WAIT_MS`. The message is for logs
 * only; `components/i18n/errors.ts` matches the name and shows its own
 * words. The underlying error is not kept: it may carry a server body.
 */
export class BackupUploadFailedError extends Error {
  constructor() {
    super("The backup upload did not complete");
    this.name = "BackupUploadFailedError";
  }
}

/** IPC-safe attachment metadata (mirrors native `AttachmentMeta` — no keys) */
export type E2EEAttachmentMeta = {
  local_id: string;
  idx: number | null;
  name: string;
  mime: string;
  /** Plaintext size in bytes */
  size: number;
  state: "pending" | "ready" | "failed" | "expired";
  /** Why a `failed` attachment failed: a closed set of snake_case reasons
   *  written by the native core. `"too_large"` is the only value today.
   *  Absent, null or unknown means show the generic failure copy. */
  fail_reason?: string | null;
  blob_id: string | null;
};

/** A file above the chunked floor, and what its card shows (`chunkedQueue.ts`). */
export type { ChunkedTarget, ChunkedView };

/**
 * The event every shell sends chunked transfer progress on, keyed by local
 * id: `{ local_id, done, total, phase }`. An event name, not a URL.
 */
const ATTACHMENT_PROGRESS_EVENT = "e2ee-attachment-progress";

// ---- Large encrypted sends (files above 20 MiB) ----

/** Plaintext bytes per stream push on the desktop shells (native takes 16 MiB) */
const LARGE_PUSH_DESKTOP = 4 * 1024 * 1024;

/**
 * Plaintext bytes per stream push on Android and iOS: 1 MiB, which is
 * 1_398_104 base64 characters, the most their plugins decode
 */
const LARGE_PUSH_PHONE = 1024 * 1024;

/** The longest one-shot ciphertext a DM file fetch reads (AE2A of 90 MB) */
const ONE_SHOT_CIPHERTEXT_MAX = 90_001_388;

/** Where an upload of a large file is: native reads it back, then sends it. */
export type UploadProgress = {
  done: number;
  total: number;
  phase: "hash" | "upload";
};

/** A large file this device has not finished sending (native's list). */
export type PendingLargeUpload = {
  local_id: string;
  scope: string;
  channel_id: string | null;
  size: number;
  parts_done: number;
};

/** Upload progress by local id, for the uploads this page started only. */
const uploadProgress = new ReactiveMap<string, UploadProgress>();

/** The local ids this page is uploading now; progress of others is ignored. */
const uploadsStarted = new Set<string>();

/**
 * How far the upload of a large file this page started has got. Reactive.
 * Undefined before its first progress event and once it ended.
 * @param localId The file's local id
 */
export function uploadProgressOf(localId: string): UploadProgress | undefined {
  return uploadProgress.get(localId);
}

/**
 * Record one `e2ee-attachment-progress` payload if it is an upload this
 * page started. Downloads share the event: their local ids are not started
 * here and their phases are not `hash` or `upload`.
 * @returns The progress recorded, or undefined when it was ignored
 */
function noteUploadProgress(payload: unknown): UploadProgress | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const {
    local_id: localId,
    done,
    total,
    phase,
  } = payload as Record<string, unknown>;
  if (typeof localId !== "string" || !uploadsStarted.has(localId)) {
    return undefined;
  }
  if (phase !== "hash" && phase !== "upload") return undefined;
  if (
    typeof done !== "number" ||
    typeof total !== "number" ||
    !Number.isSafeInteger(done) ||
    !Number.isSafeInteger(total) ||
    done < 0 ||
    done > total
  ) {
    return undefined;
  }
  const progress: UploadProgress = { done, total, phase };
  uploadProgress.set(localId, progress);
  return progress;
}

/** Forget a local id's upload: no more progress is taken for it. */
function endUploadProgress(localId: string): void {
  uploadsStarted.delete(localId);
  uploadProgress.delete(localId);
}

/** One entry of native's pending upload list, if it is well formed. */
function isPendingLargeUpload(entry: unknown): entry is PendingLargeUpload {
  if (typeof entry !== "object" || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.local_id === "string" &&
    typeof e.scope === "string" &&
    (e.channel_id === null || typeof e.channel_id === "string") &&
    Number.isSafeInteger(e.size) &&
    Number.isSafeInteger(e.parts_done)
  );
}

/**
 * The build's cap on encrypted sends: `E2EE_SEND_CLAMP` in `env.ts`, read
 * the same way here, since env.ts reads `import.meta.env` when it loads and
 * a bundle of this file outside Vite has none (`translation.ts` does the
 * same). Where the setting cannot be read at all, the fallback cap.
 */
function buildSendClamp(): number | null {
  try {
    return parseSendClamp(import.meta.env.VITE_CFG_E2EE_MAX_ATTACHMENT_SIZE);
  } catch {
    return E2EE_SEND_FALLBACK_MAX;
  }
}

/**
 * A one-shot file's ciphertext, never more than `cap` bytes in memory. With
 * a declared length the buffer is made once at that length and the body
 * must fill it exactly; a declared length above `cap`, or a body longer or
 * shorter than declared, is refused. Without one the body may grow to
 * `cap` and no further. Throws on a refusal.
 * @param response The answer of the file fetch, status checked
 * @param cap The most bytes read
 */
async function readBoundedBody(
  response: Response,
  cap: number,
): Promise<Uint8Array> {
  const header = response.headers.get("content-length");
  let declared: number | null = null;
  if (header !== null) {
    declared = /^[0-9]+$/.test(header) ? Number(header) : NaN;
    if (!Number.isSafeInteger(declared) || declared > cap) {
      throw new Error("length refused");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no body");
  const limit = declared ?? cap;
  const whole = declared !== null ? new Uint8Array(declared) : null;
  const parts: Uint8Array[] = [];
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (filled + value.byteLength > limit) throw new Error("too long");
      if (whole) whole.set(value, filled);
      else parts.push(value);
      filled += value.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  if (whole) {
    if (filled !== declared) throw new Error("too short");
    return whole;
  }
  const joined = new Uint8Array(filled);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  return joined;
}

/**
 * Large encrypted sends on Android: each command has a plugin method of its
 * own, its camelCase name without `e2ee_`, except the upload, whose name
 * `attachmentUpload` is taken by the whole-file upload. iOS serves the same
 * commands through `call`. Channel files are not sent this way yet.
 */
const ANDROID_LARGE_SEND_METHODS = {
  e2ee_attachment_stream_begin: "attachmentStreamBegin",
  e2ee_attachment_stream_push: "attachmentStreamPush",
  e2ee_attachment_stream_finish: "attachmentStreamFinish",
  e2ee_attachment_stream_abort: "attachmentStreamAbort",
  e2ee_attachment_upload: "attachmentUploadLarge",
  e2ee_attachment_upload_cancel: "attachmentUploadCancel",
  e2ee_attachment_upload_discard: "attachmentUploadDiscard",
  e2ee_attachment_uploads_pending: "attachmentUploadsPending",
  e2ee_attachment_upload_limits: "attachmentUploadLimits",
  e2ee_attachment_owed_flush: "attachmentOwedFlush",
  e2ee_attachment_send_check: "attachmentSendCheck",
  e2ee_attachment_send_precheck: "attachmentSendPrecheck",
} as const;

type AndroidLargeSendMethod =
  (typeof ANDROID_LARGE_SEND_METHODS)[keyof typeof ANDROID_LARGE_SEND_METHODS];

/** The Android method of a large-send command, if it is one. */
function androidLargeSendMethod(
  command: string,
): AndroidLargeSendMethod | undefined {
  return Object.hasOwn(ANDROID_LARGE_SEND_METHODS, command)
    ? ANDROID_LARGE_SEND_METHODS[
        command as keyof typeof ANDROID_LARGE_SEND_METHODS
      ]
    : undefined;
}

/**
 * The `x-offset` of a stream push as a number: plain decimal digits of a
 * whole number up to 2^53 - 1. Anything else is refused before a call.
 */
function pushOffset(header: string | undefined): number {
  const offset =
    typeof header === "string" && /^[0-9]+$/.test(header)
      ? Number(header)
      : NaN;
  if (!Number.isSafeInteger(offset)) {
    throw { type: "invalid_argument", field: "offset" };
  }
  return offset;
}

type HistoryRow = {
  id: string;
  conversation: string;
  direction: "in" | "out";
  kind: string;
  content: string | null;
  /** Group sender attribution (slice 5); null for legacy dm rows */
  sender_user_id?: string | null;
  sender_device_id: string | null;
  sequence: number | null;
  detail: {
    missing?: number;
    user_id?: string;
    actor?: string;
    roster?: string[];
    /** `device_added` / `device_readded`: the devices, and whether a
     *  `device_added` pin came from the call plane's listing only */
    device_ids?: string[];
    call_only?: boolean;
  } | null;
  created_at: number;
  attachments?: E2EEAttachmentMeta[];
  /** Sender-made message id; unique per (conversation, sender) */
  client_mid?: string | null;
  /** Sender's clock at send time, Unix MILLISECONDS */
  sender_ts?: number | null;
  /** A timed row, or a contentless "deleted" / "expired" line */
  eph?: boolean;
  /** When a timed row disappears, Unix ms */
  expires_at?: number | null;
  /** Message status of an own row with a mid (Slice 3); absent = none */
  status?: "delivered" | "opened" | null;
};

type DecryptOutcome =
  | {
      kind: "message";
      id: string;
      conversation: string;
      sender_user_id: string;
      own_message: boolean;
      content: string;
      identity_changed: boolean;
      conversation_kind: "dm" | "group";
      /** "group_enable" | "roster_add" | "downgrade" — or null */
      control: string | null;
      control_detail: { user_id?: string; roster?: string[] } | null;
    }
  | {
      kind: "duplicate";
      id: string;
      /** Handled, and nothing to show (`silentAction`) */
      silent?: string;
      /** `silent: "expired"` only: the chat, and its one "expired" line */
      conversation?: string;
      row_id?: string;
    }
  | {
      kind: "undecryptable";
      id: string;
      conversation: string;
      reason: string;
      /**
       * The AUTHENTICATED group id of a `group_not_established` rejection
       * (native-checked ULID); absent on every other path.
       */
      group_conversation?: string;
    };

type EncryptResult = {
  message_id: string;
  payload: {
    device_id: string;
    protocol_version: number;
    envelopes: unknown[];
  };
  revoked_devices: string[];
  /** Present on a message sent with options */
  mid?: string;
  sender_ts?: number;
  /** Present exactly when the message was sent as a timed one (Unix ms) */
  expires_at?: number;
};

/**
 * The body of a direct message text send on `POST /e2ee/messages`. stoat.js
 * has no type for this route. `mark_dm` names the direct message the text
 * is in, so the server records that chat as encrypted.
 */
type DmSendBody = EncryptResult["payload"] & { mark_dm?: string };

/** The most direct message peers kept as choices of plain text in storage */
export const STORED_PLAIN_CHOICES_MAX = 500;

/**
 * The send body for direct message text: the payload with `mark_dm` set to
 * the chat, only when at least one envelope goes to the peer (the server
 * refuses the whole send when `mark_dm` names a chat whose other account
 * gets nothing from it). Every other send on the route (deletes, downgrade
 * notices, group messages) never carries it.
 * @param payload The core's payload
 * @param peerId The other account of the direct message
 * @param channelId The direct message
 * @returns The body to post
 */
export function withDmMark(
  payload: EncryptResult["payload"],
  peerId: string,
  channelId: string,
): DmSendBody {
  const toPeer =
    Array.isArray(payload.envelopes) &&
    payload.envelopes.some(
      (envelope) =>
        (envelope as { recipient_user_id?: unknown } | null)
          ?.recipient_user_id === peerId,
    );
  return toPeer ? { ...payload, mark_dm: channelId } : payload;
}

// ---- Message status (Slice 3): encrypted receipts -------------------------

/** The encrypted status mark of an own row in a 1:1 DM. */
export type EncryptedMessageStatus = "sent" | "delivered" | "opened";

/** Where receipt payloads go: never the ordinary route, never a plain PUT. */
const RECEIPT_ROUTE = "/e2ee/messages/control";

/** A delivered receipt waits this long after the last incoming decrypt. */
const RECEIPT_DELIVERED_DELAY_MS = 1_500;

/** At most one resend per conversation in this window (C2 FIX ROUND). */
const RECEIPT_RESEND_FLOOR_MS = 30_000;

/** A conversation-state read older than this is read again before a send. */
const RECEIPT_VIEW_MAX_AGE_MS = 60_000;

/** History rows read per page when looking for the newest incoming one. */
const RECEIPT_HISTORY_PAGE = 100;

/** The same-origin channel windows re-read a conversation's status on. */
const STATUS_CHANNEL_NAME = "sloga-e2ee-status";

/** A status pointer: a local row, compared by (created_at, id) (A-M6). */
type ReceiptPointer = { id: string; created_at: number };

/** What the core says about a 1:1 DM's message status. */
type ReceiptView = {
  delivered?: ReceiptPointer;
  opened?: ReceiptPointer;
  /** Bit 2 on some active device of the peer (D1) */
  capable: boolean;
  /** An authenticated receipt from the peer was applied here (A-m6) */
  seen: boolean;
  /** When this was read, Unix ms */
  at: number;
};

/** `e2ee_send_receipts`' answer: a payload, and the rows it names. */
type BuiltReceipts = {
  payload: { envelopes?: unknown } | null;
  delivered_to?: unknown;
  opened_to?: unknown;
};

function receiptPointerOf(value: unknown): ReceiptPointer | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, created_at } = value as { id?: unknown; created_at?: unknown };
  return typeof id === "string" &&
    id !== "" &&
    typeof created_at === "number" &&
    Number.isFinite(created_at)
    ? { id, created_at }
    : undefined;
}

/**
 * The status half of `e2ee_conversation_state`, read defensively: a field
 * that is missing or malformed reads as "no pointer" / false, which shows
 * no mark and sends no receipt.
 */
function receiptViewOf(state: unknown, at: number): ReceiptView {
  const fields = (typeof state === "object" && state !== null ? state : {}) as {
    status_delivered_to?: unknown;
    status_opened_to?: unknown;
    peer_status_capable?: unknown;
    status_receipt_seen?: unknown;
  };
  const delivered = receiptPointerOf(fields.status_delivered_to);
  const opened = receiptPointerOf(fields.status_opened_to);
  return {
    ...(delivered ? { delivered } : {}),
    ...(opened ? { opened } : {}),
    capable: fields.peer_status_capable === true,
    seen: fields.status_receipt_seen === true,
    at,
  };
}

/** A local row's place in its chat: `(created_at, id)` order (A-M6). */
type RowPosition = { id: string; createdAt: number };

/** Whether `a` comes after `b` in local row order. */
function rowAfter(a: RowPosition, b: RowPosition): boolean {
  return (
    a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)
  );
}

/** Whether a pointer covers a row, by local row order (A-M6). */
function pointerCovers(
  pointer: ReceiptPointer | undefined,
  row: { id: string; createdAt: number },
): boolean {
  if (!pointer) return false;
  return (
    row.createdAt < pointer.created_at ||
    (row.createdAt === pointer.created_at && row.id <= pointer.id)
  );
}

/**
 * Whether the server queued a receipt payload for EVERY device of the peer
 * it was built for (C2 FIX ROUND, re-review MINOR-2): at least one envelope
 * to the peer, and a `Queued` reply for each of them. Envelopes to own
 * devices count neither way. Anything else is not confirmed: the next build
 * or the reconnect resend covers it.
 */
function queuedForEveryPeerDevice(
  payload: { envelopes?: unknown },
  receipts: unknown,
  peer: string,
): boolean {
  if (!Array.isArray(payload.envelopes) || !Array.isArray(receipts)) {
    return false;
  }
  const devices = payload.envelopes.flatMap((envelope) => {
    const shape = envelope as {
      recipient_user_id?: unknown;
      recipient_device_id?: unknown;
    } | null;
    return shape?.recipient_user_id === peer &&
      typeof shape.recipient_device_id === "string"
      ? [shape.recipient_device_id]
      : [];
  });
  if (devices.length === 0) return false;
  return devices.every((device) =>
    receipts.some((receipt) => {
      const shape = receipt as {
        recipient_user_id?: unknown;
        recipient_device_id?: unknown;
        status?: unknown;
      } | null;
      return (
        shape?.recipient_user_id === peer &&
        shape.recipient_device_id === device &&
        shape.status === "Queued"
      );
    }),
  );
}

/**
 * What a refusal of `e2ee_send_receipts` / `e2ee_confirm_receipts` means.
 * `off`: receipts stop for the rest of this page and are never retried. A
 * shell without the command (Tauri's "not found", Electron's
 * `invalid_argument{command}`, Android and iOS `invalid_argument{name}`: an
 * iOS build older than the one routing both as generic), and every malformed
 * argument: Tauri rejects one with a plain string, Electron with
 * `invalid_argument{args}`, Android with `invalid_argument{<camelKey>}`, the
 * core with its own field. `stop`: the core says this is not an encrypted
 * DM here; stop for that conversation. `skip`: this one is not sent (a
 * downgrade, a changed identity, a busy store); the next trigger tries.
 */
function receiptRefusal(
  command: string,
  error: unknown,
): "off" | "stop" | "skip" {
  if (isUnknownCommand(command, error)) return "off";
  if (typeof error === "string") return "off";
  if (!isTypedError(error) || error.type !== "invalid_argument") return "skip";
  if (error.field === "conversation") return "stop";
  if (error.field === "downgrade_pending") return "skip";
  return "off";
}

/**
 * What a failed receipt POST means. `no_route`: a server without the
 * control route (404, 405); every failed POST still moved the ratchet, so
 * receipts stop for the page. `retry`: not taken (no answer, 429, 5xx);
 * owed to the resend. `drop`: refused (any other 4xx); nothing to settle.
 */
function receiptPostFailure(error: unknown): "no_route" | "retry" | "drop" {
  if (!(error instanceof E2EEApiError)) return "retry";
  if (error.status === 404 || error.status === 405) return "no_route";
  return error.status === 429 || error.status >= 500 ? "retry" : "drop";
}

/** User-facing error for encrypt-mode failures (never falls back) */
export class E2EESendError extends Error {
  constructor(
    message: string,
    public readonly kind:
      | "blocked"
      | "no_devices"
      | "attachments_unsupported"
      | "delivery_failed"
      | "native"
      /** A group this device holds no record of and could not prove
       *  unencrypted: nothing was sent; the user must confirm first. */
      | "group_unconfirmed"
      /** As above, with encrypted traffic for the group seen here. */
      | "group_unestablished"
      /** Refused because it would go out unencrypted
       *  (`E2EEEncryptedOnlyError`). */
      | "encrypted_only"
      /** As above, for a peer that turned Encrypted-only off
       *  (`E2EEPeerChangedError`). */
      | "peer_changed"
      /** Files for a chat that a text message has to encrypt first. */
      | "first_file"
      /** Refused as asked (`E2EESendRefusedError`). */
      | "refused"
      /** A file above what this device sends encrypted. Nothing was sent. */
      | "too_large"
      /** A large file's upload stopped; it can resume (`E2EEUploadPausedError`). */
      | "upload_paused",
  ) {
    super(message);
    this.name = "E2EESendError";
  }
}

/**
 * A send refused because what was asked of it cannot be honored: a timer the
 * other person's app, or this one, does not know, a message id the core
 * will not send again, or a file above 20 MiB that a device in the chat
 * cannot receive yet. Nothing was sent, and nothing was sent without the
 * timer. `permanent`: the same entry will be refused again as it stands.
 */
export class E2EESendRefusedError extends E2EESendError {
  readonly reason: SendRefusal;
  readonly permanent: boolean;
  /**
   * `peer_lacks`: the devices that cannot honor it.
   * `recipients_lack_large_files`: the other people's devices, then this
   * account's own, that cannot receive the file yet.
   */
  readonly deviceIds: string[];

  constructor(reason: SendRefusal, deviceIds: string[] = []) {
    super(
      reason === "peer_lacks"
        ? "This person's app can't receive disappearing messages yet. Nothing was sent."
        : reason === "shell_lacks"
          ? "Update Sloga to send disappearing messages in encrypted chats. Nothing was sent."
          : reason === "recipients_lack_large_files"
            ? // A device in the chat (theirs, or another of this account's)
              // has not shown it can receive a file above 20 MiB
              recipientsLackLargeFilesCopy()
            : reason === "timed_file_too_large"
              ? t`Disappearing messages can't include files larger than 90 MB. Nothing was sent.`
              : "The message could not be encrypted as asked. Nothing was sent.",
      "refused",
    );
    this.reason = reason;
    this.permanent = reason !== "shell_unknown";
    this.deviceIds = deviceIds;
  }
}

/**
 * The upload of a large file stopped and can resume: native keeps the
 * encrypted file and its upload session (about a day). Nothing was sent.
 * Uploading `localId` again resumes it. `reason` is native's; native's
 * earliest retry is `retryAfterSecs` (0 when it knows none).
 */
export class E2EEUploadPausedError extends E2EESendError {
  readonly localId: string;
  readonly reason: TransferPauseReason;
  readonly retryAfterSecs: number;

  constructor(
    localId: string,
    reason: TransferPauseReason,
    retryAfterSecs: number,
  ) {
    super(uploadPauseCopy(reason), "upload_paused");
    this.name = "E2EEUploadPausedError";
    this.localId = localId;
    this.reason = reason;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** A delete of encrypted messages on this device that could not be done. */
export class E2EEDeleteError extends Error {
  constructor(readonly reason: "unsupported" | "not_allowed" | "failed") {
    super("The messages could not be deleted.");
    this.name = "E2EEDeleteError";
  }
}

/**
 * What a send refused for not being encrypted says, by reason. The same
 * English as `components/i18n/errors.ts`, which translates it.
 */
const ENCRYPTED_ONLY_COPY: Record<BlockReason, string> = {
  sender: "You only send encrypted messages. This chat is not encrypted yet.",
  recipient: "This person only accepts encrypted messages.",
  group:
    "This group is encrypted. Send from a device where encryption is set up.",
  setup: "Finish setting up encryption on this device to use your chats.",
  "open-app": "Open the Sloga app to read and send encrypted chats.",
  "peer-changed":
    "This person may no longer use Encrypted-only chats. If you send anyway, your message may not be encrypted.",
  // Only a device that can encrypt is refused for the mark here: the
  // website's words ("send from a device where encryption is set up") are
  // in errors.ts, for the server's refusal
  dm: "This chat is encrypted, and messages to your friend can't be encrypted right now. Try again later.",
};

/**
 * A send, an upload or a downgrade refused because the result would not be
 * encrypted. Nothing was sent and no file left the device.
 *
 * Still an `E2EESendError` for `instanceof`, but its `name` is the one
 * `apiErrorType.ts` reads (`encryptionRequiredSide`), so a failed message
 * stores `reason` as its marker. A retry of that message runs every check
 * again. A check for the name "E2EESendError" does not match it.
 */
export class E2EEEncryptedOnlyError extends E2EESendError {
  /** Why it was refused; the failed message stores this. */
  readonly reason: BlockReason;

  constructor(
    reason: BlockReason,
    kind: "encrypted_only" | "peer_changed" = "encrypted_only",
  ) {
    super(ENCRYPTED_ONLY_COPY[reason], kind);
    this.name = ENCRYPTED_ONLY_BLOCKED_ERROR_NAME;
    this.reason = reason;
  }
}

/**
 * The peer was once Encrypted-only and no longer says so (the flag is
 * missing, or an update said off). Nothing was sent. Its reason is
 * `peer-changed`, never `recipient`. `confirmPeerChanged` in
 * `encryptedOnlyLatch.ts` lets the next send be decided as for anyone else.
 */
export class E2EEPeerChangedError extends E2EEEncryptedOnlyError {
  constructor() {
    super("peer-changed", "peer_changed");
  }
}

// ================================================================
// Media E2EE — MLS call control-plane wire/return types (slice 6.3)
//
// Mirror the native `e2ee-core` MLS structs field-for-field (snake_case, as
// serialized by serde). Everything here is PUBLIC material, opaque
// ciphertext, or (frame keys ONLY) the §7.2 key-material egress. The webview
// couriers these between HTTP/WebSocket and native; it never derives them.
// ================================================================

/** A (user, device) pair — the unit of MLS membership. */
export interface MlsMemberDevice {
  user_id: string;
  device_id: string;
}

/** Body for `POST /mls/groups` (opaque to us; couriered verbatim). */
export interface MlsCreateGroupPayload {
  group_id: string;
  channel_id: string;
  device_id: string;
  supersedes?: string | null;
  /** Protected text groups only (absent = a call group). */
  kind?: "Text";
  /** Text only: the group-id generation. */
  generation?: number;
  /** Text only: the client's text protocol (S4 floor; not from native). */
  protocol?: number;
}

/** Result of `callCreate`: the group id + the `POST /mls/groups` body. */
export interface MlsCallCreated {
  group_id: string;
  payload: MlsCreateGroupPayload;
}

/** Body for `POST /mls/groups/<id>/join_intent`. */
export interface MlsJoinIntentPayload {
  device_id: string;
  key_package_ref: string;
  signature: string;
  /** Text join payload only (v2 lists): the signed generation. */
  generation?: number;
  /** Text join payload only (v2 lists): the signed issue time (ms). */
  issued_at?: number;
}

/** A fanned-out join intent (the `MlsJoinRequested` bonfire event). */
export interface MlsJoinRequest {
  group_id: string;
  channel_id: string;
  user_id: string;
  device_id: string;
  key_package_ref: string;
  signature: string;
  /**
   * Text join payload only (v2 lists): the signed generation. Absent means
   * the intent was signed over the S1 payload.
   */
  generation?: number;
  /** Text join payload only (v2 lists): the signed issue time (ms). */
  issued_at?: number;
}

/**
 * Why the server admitted a removed device (protected channels 3.12.2,
 * `wire::MlsRemovalReason`). ADVISORY: native decides from signed
 * material, and maps a value it does not know to its own `Unknown`.
 */
export type MlsRemovalReason =
  | "own_user"
  | "pending_removal"
  | "off_list"
  | "revoked"
  | "rejoin"
  | "pending_device"
  | "idle";

/** One removed device's advisory reason (Text commits only, S2). */
export interface MlsRemovedReason {
  user_id: string;
  device_id: string;
  reason: MlsRemovalReason | (string & {});
}

/**
 * The signed S2 fields of a fanned-out join intent (OR-6). Absent fields
 * keep the S1 shape (`{}`; a Call intent never has them). A field that is
 * present but not a safe non-negative integer (`null` included: the server
 * omits them, never nulls them) makes the whole intent malformed: `null`,
 * so the caller drops it instead of native verifying it over the S1 payload.
 */
export function joinIntentSignedFields(event: {
  generation?: unknown;
  issued_at?: unknown;
}): Pick<MlsJoinRequest, "generation" | "issued_at"> | null {
  const out: Pick<MlsJoinRequest, "generation" | "issued_at"> = {};
  for (const key of ["generation", "issued_at"] as const) {
    const v = event[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      return null;
    }
    out[key] = v;
  }
  return out;
}

/** A KeyPackage claimed for admission (flattened DS claim response). */
export interface MlsClaimedKeyPackage {
  user_id: string;
  device_id: string;
  key_package_ref: string;
  key_package: string;
  mls_signature_key: string;
  binding_signature: string;
  reused?: boolean;
}

/** Body for `POST /mls/groups/<id>/commits`. */
export interface MlsSubmitCommit {
  device_id: string;
  epoch: number;
  commit: string;
  welcome?: string | null;
  added?: MlsMemberDevice[];
  removed?: MlsMemberDevice[];
}

/** Body for `PUT /mls/key_packages` (public material + signatures). */
export interface MlsPublishKeyPackages {
  device_id: string;
  mls_signature_key: string;
  binding_signature: string;
  key_packages?: { key_package_ref: string; key_package: string }[];
  last_resort?: { key_package_ref: string; key_package: string } | null;
}

/** An inbound MLS handshake envelope (mailbox drain or live push). */
export interface MlsEnvelope {
  id: string;
  content_type: string;
  group_id: string;
  epoch: number;
  ciphertext: string;
  /** Text `mls_commit` only (S2): absent = none. */
  removed_reasons?: MlsRemovedReason[];
}

/**
 * A received §3.4 downgrade ctl-announce (an MLS application message, 6.5).
 * `sender_*` comes from the VERIFIED MLS sender leaf (native); `payload` is
 * the raw application message (≤ 4 KiB) — the session validates its
 * `v`/`kind`/`mode` semantics (unknown ⇒ quiet drop, never an action).
 */
export interface MlsCtlReceived {
  sender_user_id: string;
  sender_device_id: string;
  payload: string;
}

/** Outcome of processing one inbound MLS envelope. */
export interface MlsProcessOutcome {
  group_id: string;
  kind: "welcome_joined" | "commit_applied" | "duplicate" | "ctl_received";
  epoch: number;
  removed_self: boolean;
  /** Non-empty ⇒ a Remove-driven epoch (§1.5 immediate send-key switch). */
  removed?: MlsMemberDevice[];
  /** Present only for `kind === "ctl_received"` (slice 6.5). */
  ctl?: MlsCtlReceived;
}

/** Body for `POST /mls/groups/<id>/messages` (the ctl-announce, 6.5). */
export interface MlsCtlPayload {
  group_id: string;
  ciphertext: string;
}

/** One call-roster member (display only — no key material). */
export interface MlsRosterEntry {
  user_id: string;
  device_id: string;
  user_verified: boolean;
}

/** Call-roster snapshot. */
export interface MlsCallState {
  group_id: string;
  channel_id: string;
  epoch: number;
  /** `active` | `poisoned` */
  state: string;
  members: MlsRosterEntry[];
}

/**
 * One sender's frame-key entry — the §7.2 egress. `frame_key_b64` is 32 bytes
 * of raw HKDF key MATERIAL (unpadded standard base64); the LiveKit worker
 * HKDFs it into the effective AES-128-GCM frame key. SECRET-BEARING —
 * memory-only, never logged.
 */
export interface MlsFrameKey {
  livekit_identity: string;
  user_id: string;
  device_id: string;
  key_index: number;
  epoch: number;
  frame_key_b64: string;
}

/** Frame keys for the current epoch (+ previous during rotation overlap). */
export interface MlsFrameKeys {
  group_id: string;
  epoch: number;
  keys: MlsFrameKey[];
  previous?: MlsFrameKey[];
}

// ================================================================
// MLS Delivery Service HTTP wire (slice 6.4)
//
// Request/response bodies for the `/mls` routes, mirroring the server v0
// models (crates/core/models/src/v0/mls.rs). The bridge couriers these; it
// never derives them. Everything is PUBLIC material or opaque ciphertext.
// ================================================================

/** Body for `POST /mls/key_packages/claim`. */
export interface MlsClaimKeyPackagesBody {
  device_id: string;
  group_id: string;
  targets: MlsMemberDevice[];
}

/**
 * One target's outcome in `ResponseClaimMlsKeyPackages.results`. The `Claimed`
 * variant flattens into an `MlsClaimedKeyPackage` for `callAdmit` (the client
 * re-verifies `binding_signature` natively — the DS relay is never trusted).
 */
export type MlsClaimResult =
  | {
      user_id: string;
      device_id: string;
      status: "Claimed";
      key_package_ref: string;
      key_package: string;
      mls_signature_key: string;
      binding_signature: string;
      reused: boolean;
    }
  | { user_id: string; device_id: string; status: "Exhausted" }
  | { user_id: string; device_id: string; status: "NotFound" };

/** Response to `POST /mls/key_packages/claim` (one entry per target, in order). */
export interface ResponseClaimMlsKeyPackages {
  results: MlsClaimResult[];
}

/** Response to `PUT /mls/key_packages` — drives the low-water replenish. */
export interface ResponsePublishMlsKeyPackages {
  key_package_count: number;
}

/**
 * A stored winning commit — the 409-Lost rebase body and the gap-refetch row.
 * The `commit` is opaque ciphertext; the added/removed `(user, device)` lists
 * are the call's per-device join/leave history (kept off channel co-members).
 */
export interface MlsCommitInfo {
  group_id: string;
  epoch: number;
  committer: MlsMemberDevice;
  commit: string;
  added: MlsMemberDevice[];
  removed: MlsMemberDevice[];
  /** Text groups only (S2): absent = none; never on Call commits. */
  removed_reasons?: MlsRemovedReason[];
  /**
   * Protected channels S4: the server's store time of this commit, ms.
   * Absent from an older server. Hand it to native only as a safe integer
   * >= 0 (native refuses the whole call on anything else).
   */
  created_at?: number;
}

/** Response to `POST /mls/groups` (an `Arbitrated` — 200 Created / 409 Conflict). */
export type ResponseCreateMlsGroup =
  | { result: "Created" }
  | {
      result: "Conflict";
      /** The channel's already-open group id — join THAT one. */
      open_group_id: string;
      /**
       * The channel_id the open group is bound to (from the group record). The
       * join path compares its route-truth channel against this before signing
       * a join intent — the honest-DS T-15 leg (§1.4).
       */
      channel_id: string;
    };

/** Response to `POST /mls/groups/<id>/commits` (an `Arbitrated` — 200 Won / 409 Lost). */
export type ResponseSubmitMlsCommit =
  | { result: "Won" }
  | { result: "Lost"; winning: MlsCommitInfo };

/** Response to `GET /mls/groups/<id>/commits?from_epoch=` (ascending by epoch). */
export interface ResponseFetchMlsCommits {
  commits: MlsCommitInfo[];
  /** The group's current epoch, so a caught-up client knows it is current. */
  current_epoch: number;
}

/**
 * Outcome of an MLS Delivery Service HTTP call.
 *  - `ok`               — 2xx; `body` is the parsed response (`void` on 204).
 *  - `conflict`         — 409 on an arbitrated route (create-race or commit
 *                         Lost); `body` carries what the loser needs to rebase.
 *                         NORMAL control flow, never an exception (§approved
 *                         judgment call 3).
 *  - `feature_disabled` — the media-E2EE flag is off, so every `/mls` route
 *                         400s with `FeatureDisabled`. This is "not an E2EE
 *                         call" (§3.4 L4), NOT a failure: the session drops to
 *                         plaintext quietly and never latches a loud
 *                         NOT-ENCRYPTED state.
 * Any other non-2xx throws.
 */
export type MlsHttpResult<T> =
  | { kind: "ok"; body: T }
  | { kind: "conflict"; body: T }
  | { kind: "mfa_required" }
  | { kind: "feature_disabled" }
  // 404 on an opted-in route only (`mlsJoinIntent`): the group is gone or
  // CLOSED (the DS's solo-stale rejoin close) — normal control flow for the
  // joiner, which re-establishes onto the create path.
  | { kind: "not_found" }
  // MlsCallFull (409) on `mlsJoinIntent` (slice 6.5, A3): the group is at the
  // roster ceiling and this NEW joiner is refused — the call stays E2EE. The
  // joiner auto-leaves the SFU (a lingering refused joiner would be
  // non-enrolled and trip everyone's downgrade banner — the one-account
  // downgrade A3 rejects).
  | { kind: "call_full" };

/**
 * An event handed to the active call session's sink (registered via
 * `registerMlsSink`). The bridge normalizes the raw `Mls*` bonfire events into
 * the domain shapes the session works with — wire parsing stays in the bridge.
 * An MLS envelope arrives either as a live `MlsCommit` / `MlsWelcome` /
 * `MlsCtl` push or inside the per-connection mailbox drain, which bonfire
 * sends as `E2EEMessage` whatever the type; both routes build the same
 * `envelope` event. With no session registered, envelopes are HELD in the
 * bridge's `MlsInboundBuffer` and handed over in order when the next session
 * registers; a held envelope is still queued + UNACKED server-side (never ack
 * what no call consumes; the session, not the bridge, acks after durable
 * processing — §3.3). `join_request` is never held: it is broadcast-only, and
 * a late replay could admit a joiner who has already left.
 */
export type MlsSinkEvent =
  // `rejoin` rides BESIDE the request (not inside it — `MlsJoinRequest` is
  // the native wire shape): the intent came from a device that is already a
  // member, so verifying members remove its stale leaf instead of admitting.
  | { kind: "join_request"; request: MlsJoinRequest; rejoin: boolean }
  | { kind: "envelope"; envelope: MlsEnvelope; recipientDeviceId: string }
  // A device was removed from its account (`E2EEDeviceDelete`), once native
  // has handled it. `own` is this install's device. Never held: with no
  // call there is no leaf to remove and no call to end.
  | { kind: "device_revoked"; userId: string; deviceId: string; own: boolean };

/** The active call session's inbound MLS event sink. */
export type MlsSessionSink = (event: MlsSinkEvent) => void;

/**
 * The sink `envelope` event for one inbound MLS envelope, or null when it is
 * malformed — the ONE builder for the live `Mls*` pushes and the mailbox
 * drain's `E2EEMessage`, so both hand the session the same shape.
 * `contentType` is the envelope's MLS type: the event's own `content_type`
 * wins, and `contentType` stands in when the server omitted it (a live push
 * names its type in the event instead). A well-formed commit/welcome always
 * carries group_id + epoch. A ctl (6.5) carries group_id but NO meaningful
 * epoch (an application message has no per-group ordering) — require only
 * group_id for it, and stamp epoch 0 so the drain never PARKS a ctl.
 */
function mlsSinkEnvelope(
  event: Extract<
    E2EEServerEvent,
    { type: "E2EEMessage" | "MlsCommit" | "MlsWelcome" | "MlsCtl" }
  >,
  contentType: string,
): MlsBufferedEnvelope | null {
  const isCtl = contentType === "mls_ctl";
  if (event.group_id == null || (!isCtl && event.epoch == null)) {
    return null;
  }
  return {
    kind: "envelope",
    recipientDeviceId: event.recipient_device_id,
    envelope: {
      id: event.id,
      content_type: event.content_type ?? contentType,
      group_id: event.group_id,
      epoch: event.epoch ?? 0,
      ciphertext: event.ciphertext,
    },
  };
}

/**
 * What a call session binds beside its sink (`registerMlsSink`): its
 * disposal signal, which cuts every call-plane request and 429 wait the
 * moment the call ends, and a notifier the bridge fires on the FIRST 429 of
 * any `/mls/` request. The session's negotiating fail-safe reads what it
 * latches from that at 5 s — when the reset the transport is waiting for
 * may still be 10 s away, and every other term it consults is quiet. Every
 * call-plane request additionally rides the per-request deadline
 * (`MLS_REQUEST_DEADLINE_MS`), composed with this signal by the transport.
 */
export interface MlsCallTransport {
  signal?: AbortSignal;
  onRatelimited?: () => void;
}

/**
 * How a processed inbound envelope should be dispositioned by the mailbox
 * drain (carried 6.2 ack-and-drop item — the caller acts on `kind`).
 */
export type EnvelopeDisposition =
  | { kind: "processed"; outcome: MlsProcessOutcome; ack: true }
  | { kind: "park"; expected: number; got: number; ack: false }
  | {
      kind: "drop";
      reason: string;
      loud: boolean;
      successorNeeded: boolean;
      ack: true;
    }
  // A leaf was rejected ONLY because the named peer device's pinned identity
  // is not yet binding-verified — recoverable by reconciling that user's
  // SIGNED device listing and reprocessing the SAME envelope (leaf-verify
  // fix, audit MED-2/3). Never acked here; the drain bounds the attempts.
  | { kind: "needs_identity"; userId: string; deviceId: string; ack: false }
  | { kind: "error"; error: unknown; ack: false };

// `classifyEnvelopeError` (the pure native-rejection → disposition policy)
// lives in `mlsEnvelopeClassify.ts` so its allow-list is unit-testable in
// isolation (type-only back-import — no runtime cycle); re-exported here so
// the bridge surface is unchanged.
export { classifyEnvelopeError } from "./mlsEnvelopeClassify";

/**
 * Whether the native E2EE layer is reachable (a desktop shell, or a
 * Capacitor shell: Android always, iOS only when the native E2ee plugin is
 * compiled in, so an iOS build without it stays web-mode). The web build has
 * no native layer — and the server additionally refuses E2EE routes for
 * sessions that never proved a device claim.
 */
export function nativeE2EEAvailable(): boolean {
  // A window booted at /friends-popout is a lean SECOND client — it must
  // read as web-mode: two full clients driving the one native engine would
  // double-process envelopes and race the ratchets. Only the web opens that
  // route now (desktop shells use same-realm chat windows instead), but the
  // guard stays so a stray load on a shell still fails closed. The flag is
  // FROZEN at window boot (see popout.ts) so this answer can never drift
  // from the boot-time engine-attach decision.
  // The voice overlay window is a PASSIVE RENDERER with no client at all, so
  // the same one-driver rule applies even more strongly than it does to the
  // popout. Its Tauri capability grants no e2ee commands and the Electron
  // overlay preload is nonce-less, so the shells enforce this too.
  if (IS_POPOUT_WINDOW || IS_OVERLAY_WINDOW) return false;
  if ((window as { __TAURI__?: TauriGlobal }).__TAURI__?.core?.invoke)
    return true;
  // Electron shell (EL1.2): the preload exposes slogaShell.e2ee ONLY when
  // the native bridge is live — a dead bridge reads as "no native layer".
  if ((window as { slogaShell?: SlogaShellGlobal }).slogaShell?.e2ee)
    return true;
  return capacitorNativeE2EE(
    Capacitor.isNativePlatform(),
    Capacitor.getPlatform(),
    (name) => Capacitor.isPluginAvailable(name),
  );
}

/**
 * Whether this document is the main window. The popout and the overlay are
 * their own documents with this flag false. Desktop chat windows are child
 * windows of main that never load this module, so main's `window` is the
 * one this module sees.
 */
const IS_MAIN_WINDOW = !IS_POPOUT_WINDOW && !IS_OVERLAY_WINDOW;

/**
 * The longest a desktop create or rotate waits for its recovery window's
 * outcome before it returns without one.
 */
const RECOVERY_WAIT_MS = 15 * 60 * 1000;

// ================================================================
// Native transports
//
// One `E2EEBridge` speaks to every native shell through this seam. They
// expose the SAME command names backed by the SAME core crate
// (acutest-e2ee-core); only the carrier differs — Tauri or Electron IPC on
// desktop, a Capacitor plugin over uniffi on Android and iOS. Command names,
// argument shapes and error payloads are identical by construction, so every
// security decision above this seam is platform-independent. (A shell may
// leave commands out: iOS rejects the desktop-only ones, such as remote
// control and the protected text plane.)
// ================================================================

interface NativeTransport {
  /**
   * True when attachment ciphertext moves natively (Capacitor: Android and
   * iOS): upload and fetch happen in the shell, so multi-megabyte payloads
   * never transit the JS bridge. Desktop moves ciphertext over the (fast,
   * binary-safe) Tauri IPC and uploads from the webview instead.
   */
  readonly nativeBlobTransfer: boolean;
  /**
   * True when the webview may copy a decrypted attachment to the clipboard
   * ITSELF (Android): `attachmentUrl` there is a same-origin path the shell's
   * WebViewClient intercepts, so an ordinary fetch reaches it. On the desktop
   * shells and on iOS it is a custom protocol that deliberately serves no
   * `Access-Control-Allow-Origin` and is absent from the CSP's `connect-src`
   * — fetch and the canvas fallback are both blocked BY DESIGN, and copying
   * has to go through the shell's own clipboard command instead.
   */
  readonly clipboardImageInWebview: boolean;
  /**
   * Whether the bridge refreshes the key backup by itself on this page, after
   * each accepted claim and on main-window focus (`shellRefreshesBackup`):
   * Tauri, Electron and iOS in the main window. Never Android. Tauri needs a
   * shell whose backup commands run off the main thread.
   */
  readonly refreshesBackup: boolean;
  invoke<T>(
    command: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> },
  ): Promise<T>;
  /** WebView URL a decrypted attachment renders from (never carries keys) */
  attachmentUrl(messageId: string, idx: number): string;
  /** Capacitor only (`nativeBlobTransfer`): native ciphertext upload */
  uploadPrepared?(
    localId: string,
    url: string,
    authHeader: string,
    authValue: string,
    recipients: unknown[],
  ): Promise<void>;
  /** Capacitor only (`nativeBlobTransfer`): native ciphertext fetch+store */
  fetchAndStore?(
    localId: string,
    url: string,
    authHeader: string,
    authValue: string,
  ): Promise<"ready" | "expired" | "failed" | "pending">;
  /**
   * Android only (S3): ONE native upload attempt of a prepared channel file,
   * attached natively on 201. HTTP answers resolve; core refusals reject.
   */
  protectedAttachmentUpload?(request: {
    channelId: string;
    localId: string;
    url: string;
    authHeader: string;
    authValue: string;
  }): Promise<NativeUploadAnswer>;
  /**
   * Android only (S3): ONE native fetch of a received channel file, bounded
   * to the signed length before any byte is kept. `url` is the blobs base.
   */
  protectedAttachmentFetch?(request: {
    channelId: string;
    messageId: string;
    idx: number;
    url: string;
    authHeader: string;
    authValue: string;
  }): Promise<NativeFetchAnswer>;
  /**
   * Android only: the chunked file commands (Phase 4), which the plugin's
   * generic `call()` does not serve. Each is the command of the same name on
   * the other shells (`e2ee_attachment_fetch_chunked` and so on), takes the
   * same arguments and answers the parsed `{json}`. Refused off Android.
   */
  attachmentFetchChunked?(request: Record<string, unknown>): Promise<unknown>;
  textAttachmentFetchChunked?(
    request: Record<string, unknown>,
  ): Promise<unknown>;
  attachmentFetchCancel?(request: Record<string, unknown>): Promise<unknown>;
  attachmentAckFlush?(request: Record<string, unknown>): Promise<unknown>;
  textAttachmentLocalId?(request: Record<string, unknown>): Promise<unknown>;
  attachmentSaveChunked?(request: Record<string, unknown>): Promise<unknown>;
  textAttachmentSaveChunked?(
    request: Record<string, unknown>,
  ): Promise<unknown>;
  networkMetered?(request: Record<string, unknown>): Promise<unknown>;
  /**
   * Subscribe to `e2ee-attachment-progress`: `{local_id, done, total,
   * phase}` of a chunked download or save, counts and a phase word only.
   * Desktop shells send it to the main window alone. Rejects on a shell
   * without the event.
   */
  subscribeAttachmentProgress(
    callback: (payload: unknown) => void,
  ): Promise<() => void>;
  /**
   * Present when the recovery-code surface is a native DIALOG rather than a
   * separate webview window (Capacitor: an Android dialog, an iOS sheet).
   * The desktop shell instead opens the bundled `e2ee-recovery` window and
   * couriers the result over the `e2ee:recovery-complete` event, so these
   * are absent there.
   *
   * The recovery CODE lives entirely inside the native dialog; these return
   * only the opaque ciphertext the webview must courier to the server.
   */
  backupCreateDialog?(userId: string): Promise<BackupBundle>;
  backupRotateDialog?(userId: string): Promise<BackupBundle>;
  /**
   * Enter the code natively and restore. `blobs` are the opaque
   * `{header, ciphertext, server_generation}` triples fetched (MFA-ticketed)
   * from the server. A restore adds a NEW device (multi-device plan D1), so
   * this returns the `RestoreReport` (`new_device_id` = this install,
   * `device_id` = the source device; Android) or null (iOS); the new
   * device's first publication waits for `finishSetup`. A shell built
   * before that returns the post-restore republish payload (fresh OTKs) of
   * a cloned device instead, for the caller to `PUT /e2ee/keys` with
   * `replace_one_time_keys` after the claim.
   */
  backupRestoreDialog?(
    userId: string,
    blobs: { header: string; ciphertext: string; server_generation: number }[],
  ): Promise<Record<string, unknown> | null>;
  /**
   * Whether this shell can RECEIVE native call-key epoch pushes — a
   * SYNCHRONOUS capability probe (media E2EE 6.4 step 7 / 6.7a). The RTC
   * layer folds it into `e2eeCapable` at Room construction: a shell that is
   * `nativeE2EEAvailable()` but cannot receive key pushes MUST be built
   * without the LiveKit `e2ee` option (fail-closed — a first-key install
   * that can never arrive would leave the pause-publish window open and
   * publish plaintext under an "encrypted" Room, invariant 1). Both carriers
   * live behind this seam so the two shells update together (6.4 H3/NEW-4).
   */
  keyPushAvailable(): boolean;
  /**
   * Subscribe to native epoch-advance pushes (desktop `e2ee:call-keys-changed`
   * / Android `callKeysChanged`). The RTC layer re-derives frame keys on each.
   * Returns an unsubscribe fn. The event payload is the PUBLIC `{group_id,
   * epoch}` pair — never key material.
   */
  subscribeKeysChanged(
    callback: (event: { group_id: string; epoch: number }) => void,
  ): Promise<() => void>;
  /**
   * Subscribe to the desktop `e2ee:recovery-complete` event — the
   * recovery window finished (or died) and the main window must courier
   * any pending ciphertext (EL1 RFC B3: this used to be a direct
   * `__TAURI__.event` use OUTSIDE the seam; on Electron that silently
   * no-oped and a minted code's backup bundle would never reach
   * `PUT /e2ee/backup`). Absent on Capacitor (Android and iOS): recovery
   * there is a native DIALOG (no separate window, no courier event).
   * Payload is the core-derived outcome mode — never a secret.
   */
  subscribeRecoveryComplete?(
    callback: (mode: string) => void,
  ): Promise<() => void>;
  /**
   * Subscribe to `e2ee-messages-removed`: rows the core removed, as
   * `{ removed: [[conversation, id], ...] }`. A cache hint and nothing more
   * (on Tauri any window may emit it, and it says the same for every cause).
   * Rejects on a shell that does not have the event.
   */
  subscribeMessagesRemoved(
    callback: (payload: unknown) => void,
  ): Promise<() => void>;
  /**
   * iOS only (`capacitorCouriersOrphanedRecovery`): the native recovery
   * sheet kept a minted backup bundle because the page that opened it was
   * reloaded under it, and it waits for the next `e2ee_backup_refresh_if_due`
   * (audit M2). The event carries nothing: no bundle, no user id. Absent on
   * Android, the desktop shells and the web, which never subscribe.
   */
  subscribeBackupBundleWaiting?(callback: () => void): Promise<() => void>;
}

class TauriTransport implements NativeTransport {
  readonly nativeBlobTransfer = false;
  readonly clipboardImageInWebview = false;
  readonly refreshesBackup = shellRefreshesBackup({
    shell: "tauri",
    capacitorPlatform: Capacitor.getPlatform(),
    mainWindow: IS_MAIN_WINDOW,
  });
  #tauri = (window as unknown as { __TAURI__: TauriGlobal }).__TAURI__;

  invoke<T>(
    command: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> },
  ): Promise<T> {
    return this.#tauri.core.invoke<T>(command, args, options);
  }

  /**
   * The desktop shell's `e2ee-att` protocol, which decrypts natively per
   * request. Windows serving origin; both path segments are ULIDs /
   * integers, so no encoding is needed.
   */
  attachmentUrl(messageId: string, idx: number): string {
    return `https://e2ee-att.localhost/${messageId}/${idx}`;
  }

  keyPushAvailable(): boolean {
    return !!this.#tauri.event;
  }

  async subscribeKeysChanged(
    callback: (event: { group_id: string; epoch: number }) => void,
  ): Promise<() => void> {
    if (!this.#tauri.event) return () => {};
    return this.#tauri.event.listen<{ group_id: string; epoch: number }>(
      "e2ee:call-keys-changed",
      (event) => callback(event.payload),
    );
  }

  async subscribeRecoveryComplete(
    callback: (mode: string) => void,
  ): Promise<() => void> {
    if (!this.#tauri.event) return () => {};
    return this.#tauri.event.listen<string>("e2ee:recovery-complete", (event) =>
      callback(event.payload),
    );
  }

  async subscribeMessagesRemoved(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    if (!this.#tauri.event) throw { type: "unavailable" };
    return this.#tauri.event.listen<unknown>("e2ee-messages-removed", (event) =>
      callback(event.payload),
    );
  }

  async subscribeAttachmentProgress(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    if (!this.#tauri.event) throw { type: "unavailable" };
    return this.#tauri.event.listen<unknown>(
      ATTACHMENT_PROGRESS_EVENT,
      (event) => callback(event.payload),
    );
  }
}

/** Electron shell bridge surface (see electron-shell/src/preload.cjs) */
export type SlogaShellGlobal = {
  name: string;
  platform: string;
  /** Present ONLY when the native e2ee bridge is live (preload-gated) */
  e2ee?: {
    /**
     * EL4 capability flag: present and true only on an audited
     * media-E2EE shell build (the Linux preload sets it, platform-gated).
     * Consumed by `platformMediaE2EESupported()`.
     */
    mediaE2EE?: boolean;
    /**
     * Protected channels text-plane protocol (S7 D8): present, as a number,
     * only on a Linux shell whose loaded native module backs every text
     * command. Read by the bridge's `structuralState` input; only `1` counts.
     */
    protectedText?: number;
    invoke(command: string, args?: unknown): Promise<unknown>;
    /** Allowlisted event subscription; returns an unsubscribe fn */
    on(name: string, callback: (payload: unknown) => void): () => void;
  };
};

/**
 * Electron (Linux) shell transport — third `NativeTransport` impl
 * (EL1.2). Same command names, same argument JSON, same typed error
 * objects as the Tauri IPC — the carrier is the shell's `ipcMain`
 * multiplexer behind `slogaShell.e2ee`. Desktop model like Tauri:
 * the webview uploads; IPC is binary-safe (`nativeBlobTransfer` false).
 *
 * The two non-JSON Tauri call shapes are adapted HERE so `E2EEBridge`
 * call sites are unchanged: the raw-body + x-header commands become
 * explicit fields (percent-DECODED — the Tauri path encodes them), and
 * the ciphertext return is normalized to the typed `ArrayBuffer`
 * contract. Envelope: `{ok} | {err}` — `err` rethrows as the parsed
 * typed object (CapacitorTransport `#rethrow` parity), transport
 * rejections pass through and classify `unavailable` upstream.
 */
class ElectronTransport implements NativeTransport {
  readonly nativeBlobTransfer = false;
  readonly clipboardImageInWebview = false;
  readonly refreshesBackup = shellRefreshesBackup({
    shell: "electron",
    capacitorPlatform: Capacitor.getPlatform(),
    mainWindow: IS_MAIN_WINDOW,
  });
  #e2ee = (window as unknown as { slogaShell: Required<SlogaShellGlobal> })
    .slogaShell.e2ee;

  async invoke<T>(
    command: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> },
  ): Promise<T> {
    let payload: Record<string, unknown> | undefined;
    if (args instanceof Uint8Array) {
      const headers = options?.headers ?? {};
      if (command === "e2ee_attachment_prepare") {
        payload = {
          peerUserId: headers["x-peer-user-id"],
          name: decodeURIComponent(headers["x-name"] ?? ""),
          mime: decodeURIComponent(headers["x-mime"] ?? ""),
          body: args,
        };
      } else if (command === "e2ee_attachment_store") {
        payload = { localId: headers["x-local-id"], body: args };
      } else if (command === "e2ee_attachment_stream_push") {
        // Typed args and the body together; the offset a u53 number
        payload = {
          localId: headers["x-local-id"],
          offset: pushOffset(headers["x-offset"]),
          body: args,
        };
      } else if (command === "e2ee_text_attachment_prepare") {
        payload = { ...prepareArgsOf(headers), body: args };
      } else if (command === "e2ee_text_attachment_store") {
        payload = { ...storeArgsOf(headers), body: args };
      } else {
        throw { type: "invalid_argument", field: "args" };
      }
    } else {
      // The context bridge refuses the proxies a Solid store hands out
      payload = plainCopy(args);
    }

    const res = (await this.#e2ee.invoke(command, payload)) as {
      ok?: unknown;
      err?: unknown;
    };
    if (res && typeof res === "object" && res.err != null) throw res.err;
    let ok = res?.ok;
    // Binary-out: the shell's Buffer structured-clones to a Uint8Array;
    // the bridge contract for ciphertext is a typed ArrayBuffer.
    if (ok instanceof Uint8Array) {
      ok = ok.buffer.slice(ok.byteOffset, ok.byteOffset + ok.byteLength);
    }
    return ok as T;
  }

  /** EL1.3 registers the `e2ee-att` protocol; the URL shape is final. */
  attachmentUrl(messageId: string, idx: number): string {
    return `e2ee-att://att/${messageId}/${idx}`;
  }

  keyPushAvailable(): boolean {
    return typeof this.#e2ee.on === "function";
  }

  async subscribeKeysChanged(
    callback: (event: { group_id: string; epoch: number }) => void,
  ): Promise<() => void> {
    return this.#e2ee.on("e2ee:call-keys-changed", (payload) =>
      callback(payload as { group_id: string; epoch: number }),
    );
  }

  async subscribeRecoveryComplete(
    callback: (mode: string) => void,
  ): Promise<() => void> {
    return this.#e2ee.on("e2ee:recovery-complete", (payload) =>
      callback(String(payload)),
    );
  }

  async subscribeMessagesRemoved(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    return this.#e2ee.on("e2ee-messages-removed", callback);
  }

  async subscribeAttachmentProgress(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    return this.#e2ee.on(ATTACHMENT_PROGRESS_EVENT, callback);
  }
}

/**
 * The one window global the iOS shell installs for the page (call E2EE
 * phase 2, C4): `SlogaBridgeViewController` defines `__slogaIosCaps` at
 * document start as a frozen, non-writable, non-configurable
 * `{ mediaE2EE: <Info.plist SlogaMediaE2EE> }`. Typed here and nowhere else,
 * with `mediaE2EE` left `unknown` so only `iosMediaE2EEReady`'s literal-true
 * check can read it. Absent on every other platform and on a phase-1 build.
 */
type SlogaIosCapsWindow = {
  readonly __slogaIosCaps?: { readonly mediaE2EE?: unknown };
};

/** Capacitor plugin surface (see android `E2eePlugin.kt`) */
type E2eeCapacitorPlugin = {
  call(options: Record<string, unknown>): Promise<{ json: string }>;
  wipe(): Promise<{ json: string }>;
  /** Native-dialog-gated downgrade (slice 5) */
  downgrade(options: Record<string, unknown>): Promise<{ json: string }>;
  /** Native-dialog-gated accept of a peer downgrade (slice 5) */
  confirmPeerDowngradeAccept(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  /**
   * Native-dialog-gated group enable / include (group growth): the dialog
   * lists the whole audience the ctl asserts. Rejects `declined` on
   * cancel, `busy` while another growth dialog is open.
   */
  enableGroup(options: Record<string, unknown>): Promise<{ json: string }>;
  addGroupMember(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Native-dialog-gated "mark verified" and "accept new key": the dialog
   * shows the safety number for exactly that device, and the commit is
   * bound to the keys it showed. Resolve `{}` on confirm; reject
   * `declined` on cancel, `busy` while another consent dialog is open or
   * a decline locked the peer's prompt, and `invalid_argument` with
   * `field` `keys_changed` when the keys moved while it was open.
   */
  markVerified(options: Record<string, unknown>): Promise<unknown>;
  acceptIdentityChange(options: Record<string, unknown>): Promise<unknown>;
  attachmentUpload(options: Record<string, unknown>): Promise<{ json: string }>;
  attachmentFetch(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Protected channel files (S3), Android only: one native upload / fetch
   * attempt; resolve the HTTP answer, reject a core refusal.
   */
  protectedAttachmentUpload(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  protectedAttachmentFetch(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  /**
   * Chunked files (Phase 4), Android only: the download, the cancel, the ack
   * flush, a channel file's local id, the streamed saves (system document
   * picker first) and the metered query, as dedicated methods.
   */
  attachmentFetchChunked(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textAttachmentFetchChunked(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentFetchCancel(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentAckFlush(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textAttachmentLocalId(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentSaveChunked(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textAttachmentSaveChunked(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  networkMetered(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Large encrypted sends (P4 send), Android only: one method per command
   * (`ANDROID_LARGE_SEND_METHODS`), the same arguments as the desktop.
   */
  attachmentStreamBegin(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentStreamPush(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentStreamFinish(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentStreamAbort(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentUploadLarge(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentUploadCancel(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentUploadDiscard(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentUploadsPending(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentUploadLimits(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentOwedFlush(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentSendCheck(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  attachmentSendPrecheck(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  /** Native-dialog CREATE: mints + displays the code, returns the bundle */
  backupCreate(options: Record<string, unknown>): Promise<{ json: string }>;
  /** Native-dialog ROTATE: as create, continuing the generation counter */
  backupRotate(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Native-dialog RESTORE: enters the code and restores. Returns the
   * `RestoreReport` (Android), null (iOS), or on an older shell the
   * republish payload of a cloned device
   */
  backupRestore(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Native-dialog-gated split step 1 ("make this a separate device"):
   * stages a fresh device account and returns its first-publish payload.
   * Rejects `declined` on cancel, `busy` while a recovery flow is open
   */
  splitBegin(options: Record<string, unknown>): Promise<{ json: string }>;
  /**
   * Native-dialog-gated whole-call downgrade (media E2EE 6.7a) — the
   * desktop `e2ee_call_confirm_downgrade` analog. The non-enrolled roster
   * is computed natively; the webview can only REQUEST the plaintext
   * direction. Resolves `{json:"null"}` on confirm, rejects `declined` on
   * cancel.
   */
  callConfirmDowngrade(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  /**
   * Protected channels (S7 D3): the three text commands that show a native
   * confirmation, as dedicated methods (the `enableGroup` pattern). Reject
   * `declined` on cancel, `busy` while another consent dialog is open, and
   * `unavailable` on the legacy bridge or when no prompt could be shown.
   * S2 adds `textAuthoritySign`, the same way, and owner recovery
   * `textSeatListRecoverCommit`, whose dialog has several pages, as the
   * dialogs of the two Protected server commands do.
   */
  textSeatListSign(options: Record<string, unknown>): Promise<{ json: string }>;
  textOwnerConfirmChange(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textOwnerHandoverSign(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textAuthoritySign(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textSeatListRecoverCommit(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textServerOwnerConfirm(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  textServerSeatsSign(
    options: Record<string, unknown>,
  ): Promise<{ json: string }>;
  /**
   * Protected channels (S7 D9): the Android text-plane probe. Not an
   * `e2ee_*` command. `listenerBridge` is false when the WebView fell back
   * to the all-frames JavaScript interface; every text arm refuses then.
   */
  textCapability(): Promise<AndroidTextCapability>;
  /**
   * Subscribe to native `callKeysChanged` epoch-advance pushes (the
   * desktop `e2ee:call-keys-changed` analog). The event payload is the
   * PUBLIC `{group_id, epoch}` pair — never key material.
   */
  addListener(
    eventName: "callKeysChanged",
    listenerFunc: (event: { group_id: string; epoch: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  /**
   * iOS only: the recovery sheet kept a backup bundle for the next refresh
   * (see `subscribeBackupBundleWaiting`). The payload is empty.
   */
  addListener(
    eventName: "backupBundleWaiting",
    listenerFunc: () => void,
  ): Promise<{ remove: () => Promise<void> }>;
  /** Rows the core removed (see `subscribeMessagesRemoved`). */
  addListener(
    eventName: "e2ee-messages-removed",
    listenerFunc: (payload: unknown) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  /** Chunked transfer progress (see `subscribeAttachmentProgress`). */
  addListener(
    eventName: typeof ATTACHMENT_PROGRESS_EVENT,
    listenerFunc: (payload: unknown) => void,
  ): Promise<{ remove: () => Promise<void> }>;
};

class CapacitorTransport implements NativeTransport {
  readonly nativeBlobTransfer = true;
  // Android: `/_e2ee-att/...` is same-origin (the WebViewClient intercepts it
  // before the asset server), so the ordinary clipboard helper reaches it.
  // iOS: the `e2ee-att:` custom scheme is served natively with no
  // `Access-Control-Allow-Origin` and is absent from `connect-src`, so the
  // webview cannot fetch it (desktop parity); copy goes through the native
  // `e2ee_attachment_copy_image` command, which also keeps the image off
  // Universal Clipboard (plan D6).
  readonly clipboardImageInWebview = capacitorClipboardImageInWebview(
    Capacitor.getPlatform(),
  );
  // iOS only; Android and a plain web build read false.
  readonly refreshesBackup = shellRefreshesBackup({
    shell: "capacitor",
    capacitorPlatform: Capacitor.getPlatform(),
    mainWindow: IS_MAIN_WINDOW,
  });
  #plugin = registerPlugin<E2eeCapacitorPlugin>("E2ee");

  /**
   * iOS only, so a property rather than a method: on Android (and a plain
   * web build) it is undefined, the bridge never subscribes, and nothing
   * new runs there. The listener drops whatever payload arrives; the event
   * only says "ask native for the kept bundle".
   */
  readonly subscribeBackupBundleWaiting = capacitorCouriersOrphanedRecovery(
    Capacitor.getPlatform(),
  )
    ? async (callback: () => void): Promise<() => void> => {
        const handle = await this.#plugin.addListener(
          "backupBundleWaiting",
          () => callback(),
        );
        return () => {
          void handle.remove();
        };
      }
    : undefined;

  /**
   * Reject payloads are the core's scrubbed error JSON in the exception
   * message; parse it back so callers see the SAME typed error objects the
   * desktop Tauri IPC rejects with, `type` intact (`callConfirmDowngrade`'s
   * `declined`, `crypto_failure`, `invalid_argument` included). A call-plane
   * `command` rejected `protector_locked` (a locked iPhone, plan D10) is
   * thrown as the readable `CallProtectorLockedError` instead
   * (`e2eeCallPlaneIos.ts`).
   */
  #rethrow(error: unknown, command?: string): never {
    throw nativeRejectError(command, error, Capacitor.getPlatform());
  }

  async invoke<T>(
    command: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string> },
  ): Promise<T> {
    try {
      if (command === "e2ee_wipe") {
        // Dedicated plugin method: shows the BLOCKING native dialog
        // (decline rejects with the typed `declined` error)
        await this.#plugin.wipe();
        return undefined as T;
      }

      // Downgrade + accept-peer-downgrade are plaintext-direction
      // transitions → dedicated native-dialog plugin methods (wipe parity;
      // the webview can only request, never silently open plaintext).
      if (command === "e2ee_downgrade") {
        const { json } = await this.#plugin.downgrade(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (
        command === "e2ee_confirm_peer_downgrade" &&
        (args as { accept?: boolean })?.accept
      ) {
        const { json } = await this.#plugin.confirmPeerDowngradeAccept(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }

      // Group audience growth (enable, include) → dedicated native-dialog
      // methods, downgrade parity: a member set grows on every member's
      // device only after a tap on a dialog the webview cannot draw.
      if (command === "e2ee_enable_group") {
        const { json } = await this.#plugin.enableGroup(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_add_group_member") {
        const { json } = await this.#plugin.addGroupMember(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }

      // Verify and accept-new-key → dedicated native-dialog methods: trust
      // in a device changes only after a tap on a dialog the webview cannot
      // draw, showing the safety number the commit is bound to. They
      // resolve an empty object, so there is no `json` to parse.
      if (command === "e2ee_mark_verified") {
        await this.#plugin.markVerified(
          (args as Record<string, unknown>) ?? {},
        );
        return undefined as T;
      }
      if (command === "e2ee_accept_identity_change") {
        await this.#plugin.acceptIdentityChange(
          (args as Record<string, unknown>) ?? {},
        );
        return undefined as T;
      }

      // Whole-call downgrade (media E2EE 6.7a): plaintext-direction
      // transition → dedicated native-dialog method (wipe parity; the
      // webview can only request, never silently open plaintext). The
      // native side computes the non-enrolled roster itself.
      if (command === "e2ee_call_confirm_downgrade") {
        const { json } = await this.#plugin.callConfirmDowngrade(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }

      // Protected channels (S7 D3): a seat list, an owner change and an
      // owner handover are signed only after a tap on a native dialog the
      // webview cannot draw → dedicated methods, never the generic `call()`.
      // S2 adds the channel authority, the same way.
      if (command === "e2ee_text_seat_list_sign") {
        const { json } = await this.#plugin.textSeatListSign(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_owner_confirm_change") {
        const { json } = await this.#plugin.textOwnerConfirmChange(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_owner_handover_sign") {
        const { json } = await this.#plugin.textOwnerHandoverSign(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_authority_sign") {
        const { json } = await this.#plugin.textAuthoritySign(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_seat_list_recover_commit") {
        const { json } = await this.#plugin.textSeatListRecoverCommit(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_server_owner_confirm") {
        const { json } = await this.#plugin.textServerOwnerConfirm(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }
      if (command === "e2ee_text_server_seats_sign") {
        const { json } = await this.#plugin.textServerSeatsSign(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }

      // Split step 1 → dedicated native-dialog method: a new device id is
      // announced to every contact, so it is minted only after a tap on a
      // dialog the webview cannot draw. Commit and discard are generic.
      if (command === "e2ee_split_begin") {
        const { json } = await this.#plugin.splitBegin(
          (args as Record<string, unknown>) ?? {},
        );
        return JSON.parse(json) as T;
      }

      // A large file's stream push (P4 send): the slice as base64 with its
      // local id and offset, on Android and iOS alike
      if (
        command === "e2ee_attachment_stream_push" &&
        args instanceof Uint8Array
      ) {
        const headers = options?.headers ?? {};
        args = {
          localId: headers["x-local-id"],
          offset: pushOffset(headers["x-offset"]),
          plaintextBase64: bytesToBase64(args),
        };
      }

      let callArgs: Record<string, unknown>;
      if (args instanceof Uint8Array) {
        // Desktop raw-body convention → base64 + explicit fields. Only
        // attachment prepare sends bytes JS→native on Android (fetched
        // ciphertext moves natively via fetchAndStore).
        if (command !== "e2ee_attachment_prepare")
          throw { type: "invalid_argument", field: "body" };
        const headers = options?.headers ?? {};
        callArgs = {
          peerUserId: headers["x-peer-user-id"],
          name: decodeURIComponent(headers["x-name"] ?? ""),
          mime: decodeURIComponent(headers["x-mime"] ?? ""),
          plaintextBase64: bytesToBase64(args),
        };
      } else {
        callArgs = args ?? {};
      }

      // Android: the large-send commands are methods of their own
      const method =
        Capacitor.getPlatform() === "android"
          ? androidLargeSendMethod(command)
          : undefined;
      if (method !== undefined) {
        const { json } = await this.#plugin[method](callArgs);
        return JSON.parse(json) as T;
      }

      const { json } = await this.#plugin.call({
        __cmd: command,
        ...callArgs,
      });
      return JSON.parse(json) as T;
    } catch (error) {
      this.#rethrow(error, command);
    }
  }

  /**
   * Decrypts natively per request; key material never reaches the WebView.
   * Android: a same-origin path intercepted by the shell's WebViewClient
   * BEFORE the asset server (the `e2ee-att` analog). iOS: the
   * `e2ee-att://att/...` custom scheme (the Electron shape), served by the
   * shell's URL scheme handler.
   */
  attachmentUrl(messageId: string, idx: number): string {
    return capacitorAttachmentUrl(Capacitor.getPlatform(), messageId, idx);
  }

  async uploadPrepared(
    localId: string,
    url: string,
    authHeader: string,
    authValue: string,
    recipients: unknown[],
  ): Promise<void> {
    try {
      await this.#plugin.attachmentUpload({
        localId,
        url,
        authHeader,
        authValue,
        recipientsJson: JSON.stringify(recipients),
      });
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async fetchAndStore(
    localId: string,
    url: string,
    authHeader: string,
    authValue: string,
  ): Promise<"ready" | "expired" | "failed" | "pending"> {
    try {
      const { json } = await this.#plugin.attachmentFetch({
        localId,
        url,
        authHeader,
        authValue,
      });
      return JSON.parse(json);
    } catch (error) {
      this.#rethrow(error);
    }
  }

  /**
   * Protected channel files (S3), Android only; refused anywhere else before
   * the plugin is named (iOS has no protected text plane).
   */
  async protectedAttachmentUpload(request: {
    channelId: string;
    localId: string;
    url: string;
    authHeader: string;
    authValue: string;
  }): Promise<NativeUploadAnswer> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.protectedAttachmentUpload(request);
      return JSON.parse(json) as NativeUploadAnswer;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async protectedAttachmentFetch(request: {
    channelId: string;
    messageId: string;
    idx: number;
    url: string;
    authHeader: string;
    authValue: string;
  }): Promise<NativeFetchAnswer> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.protectedAttachmentFetch(request);
      return JSON.parse(json) as NativeFetchAnswer;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  // Chunked files (Phase 4), Android only: each refused anywhere else before
  // the plugin is named (iOS serves the same commands through `call`).

  async attachmentFetchChunked(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.attachmentFetchChunked(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async textAttachmentFetchChunked(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.textAttachmentFetchChunked(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async attachmentFetchCancel(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.attachmentFetchCancel(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async attachmentAckFlush(request: Record<string, unknown>): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.attachmentAckFlush(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async textAttachmentLocalId(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.textAttachmentLocalId(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async attachmentSaveChunked(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.attachmentSaveChunked(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async textAttachmentSaveChunked(
    request: Record<string, unknown>,
  ): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.textAttachmentSaveChunked(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async networkMetered(request: Record<string, unknown>): Promise<unknown> {
    if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };
    try {
      const { json } = await this.#plugin.networkMetered(request);
      return JSON.parse(json) as unknown;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async backupCreateDialog(userId: string): Promise<BackupBundle> {
    try {
      const { json } = await this.#plugin.backupCreate({ userId });
      return JSON.parse(json) as BackupBundle;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async backupRotateDialog(userId: string): Promise<BackupBundle> {
    try {
      const { json } = await this.#plugin.backupRotate({ userId });
      return JSON.parse(json) as BackupBundle;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  async backupRestoreDialog(
    userId: string,
    blobs: { header: string; ciphertext: string; server_generation: number }[],
  ): Promise<Record<string, unknown> | null> {
    try {
      const { json } = await this.#plugin.backupRestore({
        userId,
        blobsJson: JSON.stringify(blobs),
      });
      return JSON.parse(json) as Record<string, unknown> | null;
    } catch (error) {
      this.#rethrow(error);
    }
  }

  keyPushAvailable(): boolean {
    // The `callKeysChanged` channel ships in the SAME APK as this JS bundle
    // (capacitor.config `webDir: "dist"`, NO `server.url` remote override),
    // so there is no version skew: if the JS can ask, the shell can push.
    // A remote-webview config would reintroduce skew (new JS asserting this
    // against an old shell) and must NOT be used while media E2EE ships.
    //
    // 🔴 iOS answers true ONLY through `iosMediaE2EEReady` (plan D6 + D8, W3
    // MUST 1). `platformMediaE2EESupported()` is TRUE on iOS (no
    // `slogaShell`), so this answer alone decides
    // `mediaE2EEPlatformSupported()`, `shellSupported` and the KeyPackage
    // prepublish there. All four terms
    // are required and each fails closed: the build carries the call surface
    // (the shell's frozen `__slogaIosCaps.mediaE2EE`, literal `true` only;
    // phase-1 and Release builds say nothing or false), the E2ee plugin
    // registered (the same check `nativeE2EEAvailable` makes: the caps flag
    // describes the build, the plugin says the guard installed), WebKit has
    // `RTCRtpScriptTransform` (iOS 15.0-15.3 does not), and the app-start
    // worker probe PASSED (`"pending"` reads false like `"fail"`). Never
    // answer true for iOS on fewer terms, and never on any other platform.
    const platform = Capacitor.getPlatform();
    return (
      Capacitor.isNativePlatform() &&
      (platform === "android" ||
        (platform === "ios" &&
          iosMediaE2EEReady({
            capsMediaE2EE: (window as SlogaIosCapsWindow).__slogaIosCaps
              ?.mediaE2EE,
            pluginPresent: Capacitor.isPluginAvailable("E2ee"),
            scriptTransform: typeof RTCRtpScriptTransform !== "undefined",
            probe: workerProbeResult(),
          })))
    );
  }

  async subscribeKeysChanged(
    callback: (event: { group_id: string; epoch: number }) => void,
  ): Promise<() => void> {
    const handle = await this.#plugin.addListener("callKeysChanged", callback);
    return () => {
      void handle.remove();
    };
  }

  async subscribeMessagesRemoved(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    const handle = await this.#plugin.addListener(
      "e2ee-messages-removed",
      callback,
    );
    return () => {
      void handle.remove();
    };
  }

  /** Android and iOS both send it (`notifyListeners`), DM and channel alike. */
  async subscribeAttachmentProgress(
    callback: (payload: unknown) => void,
  ): Promise<() => void> {
    const handle = await this.#plugin.addListener(
      ATTACHMENT_PROGRESS_EVENT,
      callback,
    );
    return () => {
      void handle.remove().catch(() => {});
    };
  }

  /**
   * Protected channels (S7 D9): the Android text-plane probe, asked once per
   * bridge. Android only; the bridge never asks on iOS.
   */
  async textCapability(): Promise<AndroidTextCapability> {
    try {
      return await this.#plugin.textCapability();
    } catch (error) {
      this.#rethrow(error);
    }
  }
}

/** `e2ee_split_commit` tries: the first and two retries (the stage survives). */
const SPLIT_COMMIT_ATTEMPTS = 3;

/**
 * A shell that does not have the command at all (one built before it):
 * Tauri's "command ... not found", Electron's `invalid_argument`/`command`
 * table refusal or a TypeError from a native module without the method,
 * Capacitor's `UNIMPLEMENTED` plugin method. Any other typed core error is
 * a real answer, not a missing command.
 */
function isMissingCommandError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (typeof error === "string") {
    return /not found|not implemented|unimplemented|is not a function/i.test(
      error,
    );
  }
  if (typeof error !== "object" || error === null) return false;
  const shape = error as { type?: unknown; field?: unknown; code?: unknown };
  if (shape.type === "invalid_argument") return shape.field === "command";
  if (typeof shape.type === "string") return false;
  if (shape.code === "UNIMPLEMENTED") return true;
  const message = (error as { message?: unknown }).message;
  return (
    typeof message === "string" &&
    /not found|not implemented|unimplemented|is not a function/i.test(message)
  );
}

/** Chunk-safe base64 of a byte array (bridge-friendly) */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function createNativeTransport(): NativeTransport {
  if ((window as { __TAURI__?: TauriGlobal }).__TAURI__?.core?.invoke)
    return new TauriTransport();
  if ((window as { slogaShell?: SlogaShellGlobal }).slogaShell?.e2ee)
    return new ElectronTransport();
  return new CapacitorTransport();
}

/**
 * Where the MLS resume records live: `sessionStorage`, which survives a
 * Ctrl+R of this tab and nothing wider. Reaching it can throw (a sandboxed
 * frame, storage disabled); that reads as `null`, which means no record and
 * so no resume.
 */
function resumeRecordStorage(): ResumeStorage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** A `#api` NotFound (the message text callers have always matched). */
function isNotFoundError(error: unknown): boolean {
  return /failed: 404$/.test((error as Error)?.message ?? "");
}

export class E2EEBridge implements E2EEAdapter {
  #client: Client;
  #transport: NativeTransport;
  /**
   * Whether "Encrypt my calls" is on for this device (slice 6.5 §0.2 #9) —
   * gates the media-E2EE KeyPackage pre-publish. FAIL-CLOSED default (ME-14):
   * an un-wired accessor never prepublishes; the RTC layer injects the real
   * one via `setCallsEnabled` from the local Voice store.
   */
  #callsEnabled: () => boolean = () => false;

  /** Sequentialises decrypts — ratchet order must match delivery order */
  #decryptQueue: Promise<void> = Promise.resolve();

  /**
   * Ids of messages this device decrypted and injected locally. The ONLY
   * trusted record of a message's encrypted-ness — a message flag would be
   * server-forgeable (fake lock / mislabelled report).
   */
  #encryptedIds = new Set<string>();

  /**
   * Bumped by each enabled `#onReady`. A conversation-order seed stops as
   * soon as this moves past the generation it was started with, so a
   * reconnect leaves one live seed.
   */
  #seedGeneration = 0;

  /**
   * Ids the conversation-order seed trusted without injecting a row. They
   * sit in `#encryptedIds` only so that `#inject` evicts on the first
   * adopt: no trusted object is cached yet, and a server fetch may cache a
   * forged one under the id. Until then `isEncryptedMessage` is false for
   * them (no lock, no ack padding, no live-event drop); `#inject` removes
   * them once it has created the decrypted object.
   */
  #seedOnly = new Set<string>();

  /** Reactive per-peer send-mode cache for the composer indicator */
  readonly sendModes = new ReactiveMap<string, ComposerE2EEMode>();

  /**
   * Conversations (a direct message by its peer's id, a group by its id)
   * where the person chose plain text: the native layer's downgraded and
   * pending-downgrade lists, plus this page's own downgrades and accepted
   * peer downgrades. Reactive. The policy's `dmPlainConsented` reads it
   * (`buildPlainWriteInput`).
   */
  readonly plainChosen = new ReactiveMap<string, true>();

  /** Bumped by every change to `plainChosen`: an older load is dropped. */
  #plainChosenEpoch = 0;

  /**
   * Group plaintext proof state (`#groupPlaintextProof`): per-user answers
   * to "does this account list an E2EE device", from server listings.
   * Only successful listings are written; a failure leaves no entry.
   */
  #proofCache = new Map<string, ProofCacheEntry>();

  /** In-flight proof listings, one per user (single-flight). */
  #proofInflight = new Map<string, Promise<void>>();

  /**
   * Invalidation counters: a listing that started before an invalidation
   * is not written when it lands, so it cannot restore a stale answer.
   */
  #proofEpoch = 0;
  #proofUserEpoch = new Map<string, number>();

  /** Proof listings spent in the current `PROOF_WINDOW_MS` window. */
  #proofWindow = { start: 0, used: 0 };

  /**
   * Groups whose composer probe did not prove them since the last accepted
   * device claim. Peer listings need a device-bound session, so a probe
   * that ran before the claim was expected to fail; they all run again
   * once the next claim lands (bounded by the window cap).
   */
  #reprobeOnClaim = new Set<string>();

  /** Groups whose "plaintext" indicator rests on a device-listing proof. */
  #provenPlain = new Set<string>();

  /**
   * Proven-plaintext groups whose cached listings a reconnect or claim
   * dropped, until `#holdUntil`. That drop is no evidence against the
   * proof, so a passive refresh keeps "plaintext" while the only gap is
   * missing entries; the post-claim re-probe decides. Any per-user
   * invalidation, a rejected claim or the deadline ends every hold.
   * Indicator only: sends always re-read native and re-prove.
   */
  #heldPlain = new Set<string>();
  #holdUntil = 0;
  #holdTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * This connection's device claim: null until its result lands (reset
   * on every `ready`). Set from `#onClaimResult`.
   */
  #claimAccepted: boolean | null = null;
  #claimWaiters = new Set<() => void>();
  /** A proof already waited out `PROOF_CLAIM_WAIT_MS` this connection. */
  #claimWaitSpent = false;

  /**
   * Reactive attachment metadata per message id (no key material — see
   * native `AttachmentMeta`). The renderer reads THIS, never message
   * flags or server-provided file objects, so a hostile server cannot
   * shape what renders inside an encrypted conversation.
   */
  readonly attachmentMeta = new ReactiveMap<string, E2EEAttachmentMeta[]>();

  /**
   * What is known of an encrypted message besides its text (reactive, from
   * the native store only): timer, message id, marker. See `E2EEMessageMeta`.
   */
  readonly messageMeta = new ReactiveMap<string, E2EEMessageMeta>();

  /**
   * Deletes for everyone that ended without reaching the other person, by
   * notice key. The app tells the user and calls `dismissRetractNotice`.
   */
  readonly retractNotices = new ReactiveMap<string, RetractNotice>();

  /** Attachment fetches currently in flight (dedupe across syncs) */
  #fetchingAttachments = new Set<string>();

  /**
   * Large sends (files above 20 MiB): this page's uploads run one at a time
   * on their own chain, apart from the chunked download queue.
   */
  #uploadTail: Promise<void> = Promise.resolve();
  /** The progress subscription, once the first upload asked for it. */
  #uploadProgressSub: Promise<() => void> | null = null;
  /** The caller's progress callback of each upload running. */
  #uploadCallbacks = new Map<string, (fraction: number) => void>();
  /** The plaintext size of each large file prepared on this page. */
  #largeSizes = new Map<string, number>();
  /** The limit and the owed cleanup are asked for once per bridge. */
  #largeSignedIn = false;

  /**
   * Files above the chunked floor (Phase 4): one queue for the page, its
   * progress kept by local id apart from `attachmentMeta` (which every
   * re-inject overwrites). Native downloads, verifies and saves them; the
   * webview never fetches one. See `chunkedQueue.ts`.
   */
  readonly #chunked = new ChunkedQueue({
    port: {
      fetchDm: (localId, confirmed) => this.#chunkedFetchDm(localId, confirmed),
      fetchChannel: (channelId, localId, confirmed) =>
        this.#chunkedFetchChannel(channelId, localId, confirmed),
      channelLocalId: (channelId, messageId, idx) =>
        this.#chunkedChannelLocalId(channelId, messageId, idx),
      cancel: (localId) => this.#chunkedCancel(localId),
      ackFlush: () => this.#chunkedAckFlush(),
      saveDm: (messageId, idx) => this.#chunkedSaveDm(messageId, idx),
      saveChannel: (channelId, messageId, idx) =>
        this.#chunkedSaveChannel(channelId, messageId, idx),
      metered: () => this.#chunkedMetered(),
      listen: (onProgress) =>
        this.#transport.subscribeAttachmentProgress(onProgress),
    },
    confirmMax:
      Capacitor.getPlatform() === "android" || Capacitor.getPlatform() === "ios"
        ? E2EE_CONFIRM_MAX_MOBILE
        : E2EE_CONFIRM_MAX_DESKTOP,
    unavailable: (target) => this.#chunkedUnavailable(target),
    row: (target) => this.#chunkedRow(target),
    // A channel file: the same check `fetchProtectedAttachment` makes (a
    // 404 there would cost the file a re-fetch of the day)
    fetchAllowed: (target) =>
      target.kind !== "channel" || this.protectedFetchAllowed(target.channelId),
    views: new ReactiveMap<string, ChunkedView>(),
    localIds: new ReactiveMap<string, string>(),
    targetViews: new ReactiveMap<string, ChunkedView>(),
    asked: new ReactiveMap<string, true>(),
    // The daily budget is kept per account
    account: () => this.#client.user?.id ?? null,
    storage: () => {
      try {
        return globalThis.localStorage ?? null;
      } catch {
        return null;
      }
    },
  });

  /**
   * Set when reconcile reports own devices the native store has not pinned
   * yet. The core pins own devices ONLY via the `selfBundle` encrypt
   * parameter (it cannot distinguish "no other devices" from "unpinned
   * other devices", so it never raises `needs_bundle` for self) — without
   * this prefetch, own-device fan-out silently never happens and the
   * account's other devices miss every sent message.
   */
  #selfDevicesUnpinned = false;

  /**
   * Peers whose device listing reported new devices that no send has
   * pinned yet (device-lifecycle fixes §1). The next send volunteers a
   * fresh signed bundle so the native encrypt can verify-and-pin them.
   * Cleared ONLY by a reconcile that reports zero new_devices (rev-2
   * MAJOR-4 consume semantics) — never by the send itself.
   */
  #bundleNeeded = new Set<string>();

  /** Per-user last DM-open reconcile (60 s TTL — §1 open-parity). */
  #reconciledAt = new Map<string, number>();

  /**
   * Encrypted-group includes running now, one per (group, member): see
   * `claimIncludeFlight` (groupInclude.ts) and `addGroupMemberEncrypted`.
   */
  #includeInFlight = new Set<string>();

  /** Reactive native status (drives the settings consent flow) */
  readonly status = new ReactiveMap<
    "state",
    NativeStatus & { claimed: boolean }
  >();

  /**
   * Reactive fresh-install signal. Set true by `#onReady` when this device is
   * NOT provisioned yet the ACCOUNT previously opted into E2EE
   * (`user.e2eeEnabled`) — i.e. a returning user on a new device who may hold
   * a server-side key backup to restore. The app shell observes this to offer
   * "Restore from a recovery code" vs "Start fresh" BEFORE anything opens the
   * engine (design §6.1). Deliberately NEVER set for a brand-new opt-in
   * (nothing to restore) or an already-provisioned device, so it never nags a
   * user who hasn't chosen encryption.
   */
  readonly restoreAvailable = new ReactiveMap<"state", boolean>();

  /**
   * Reactive revoked-device re-enroll signal (design §6.4). Set true when a
   * post-restore device claim is REJECTED because this device's server-side
   * identity row was revoked while the install was dead (remote logout ⇒
   * `revoke_devices_for_session` deleted the row). The restore itself
   * succeeded locally and `#pendingRestoreRepublish` still holds the fresh key
   * bundle; coming back requires re-publishing it as a FIRST publication under
   * a SECOND MFA ticket (`finishReenroll`) — the server re-inserts the same
   * device_id + identity keys and peers see the loud same-keys `device_readded`
   * (no identity-change warning). The app shell observes this to prompt that
   * re-auth. Cleared once the re-enroll publishes.
   */
  readonly reenrollNeeded = new ReactiveMap<"state", boolean>();

  /**
   * Reactive signal: this install's E2EE device does not belong to the
   * signed-in account.
   *
   * Signing out does not wipe the E2EE store — `account` is a single row
   * with no owner column and `mls_signature_key` is a single row bound to
   * whoever enrolled it — so a second account on the same install meets a
   * device the server has registered to somebody else. Set true ONLY when a
   * device claim is REJECTED and the signed-in account's device directory
   * does not list this device, with no §6.4 restore to re-enroll.
   *
   * 🔴 Two facts about that inference. It is three SERVER-supplied answers, so
   * it is not proof; and it also covers a device of your OWN account that was
   * hard-revoked, which is why nothing that renders it names an account. The
   * one refusal that is NOT allowed to write it is delta's
   * `joining device is not registered` — that route collapses `NotFound` and
   * any database error into the same string, so a Mongo blip would otherwise
   * latch this for the whole app run (media-e2ee-reviewer, F2 HIGH). That path
   * scopes its verdict to the call it is joining. The honest local anchor is
   * the owed native `e2ee_store_owner` accessor.
   *
   * What reads it: the call path (`e2eeDeviceReadiness`), which stops offering
   * a device-qualified join the server will refuse — but stays E2EE-CAPABLE,
   * so the call holds the publish gate loud rather than going quietly
   * plaintext. Cleared by the next accepted claim, and by a device directory
   * that does list us, so a false verdict costs one reconnect rather than the
   * app run.
   *
   * NOT a security gate: it never grants anything, and no key material is
   * anywhere near it. But it is not free either, and the honest statement of
   * what a lying server buys with it is: this device stops attempting
   * encryption (LOUDLY — red chip, banner, publishing held), and the user is
   * offered a plaintext release they would not otherwise have been offered.
   * It does NOT summon the destructive reset: that stays on the native
   * `MlsStoreOwnedByAnotherAccount`, which is produced by reading the store's
   * own row. Presence is also read from an UNSIGNED `/e2ee/devices/{user}`
   * rather than the natively reconciled listing — recorded as owed, along with
   * the `e2ee_store_owner` accessor that would make any of this locally
   * anchored (media-e2ee-reviewer, HIGH-3).
   */
  readonly deviceOwnedElsewhere = new ReactiveMap<"state", number>();

  /**
   * When this install's E2EE store was first seen to name a DIFFERENT account
   * as its owner — `mls_signature_key.user_id` via the native
   * `e2ee_store_owner` accessor, compared against the signed-in user. Also
   * raised when native refuses a decrypt with
   * `mls_store_owned_by_another_account` (`#handleEnvelope`): the store's
   * owner of record names another account than the `selfUserId` passed.
   *
   * Distinct from `deviceOwnedElsewhere` because the two are cleared by
   * different evidence: that one by the server (a present directory row, an
   * accepted claim), this one only by the local check finding the owner now
   * matches. Neither clears the other — a device can be rightfully ours and
   * still revoked server-side, and a store that is not ours does not become
   * ours because the directory lists the device.
   *
   * 🔴 NOT unforgeable by a server, and an earlier version of this comment
   * claimed it was. Half the comparison is `client.user.id`, which the server
   * assigns in the `Ready` frame and which the store has no local anchor for —
   * so a compromised bonfire can manufacture the mismatch on a healthy device.
   * What it buys is EARLIER and OFFLINE detection of the real account switch:
   * at connect, before any call, without three server round trips. What it
   * must NOT buy is the destructive Reset control, which stays on the native
   * `MlsStoreOwnedByAnotherAccount` refusal — see the banner.
   *
   * Absent means UNKNOWN, never an all-clear: the MLS row is created lazily on
   * first use, so an enrolled device that has never placed a call has none —
   * and a shell without the accessor has none either.
   */
  readonly storeOwnedByAnotherAccount = new ReactiveMap<"state", number>();

  /**
   * Multi-device (plan D3): enabled here, first publication not landed.
   * Drives "Finish setting up encryption on this device"; `finishSetup`
   * publishes and clears it. Raised again by every `#onReady` that finds
   * the store unpublished, so it survives a reload.
   */
  readonly publishPending = new ReactiveMap<"state", PublishPendingState>();

  /**
   * Multi-device (plan D5/D6): this install shares its device identity with
   * another live install (two `held_elsewhere` refusals, or a divergence the
   * native self reconcile detected). Persisted per (user, device) in
   * `e2eeDeviceShared`; cleared by a split (ours or the twin's) and by
   * `dismissDeviceShared`.
   */
  readonly deviceShared = new ReactiveMap<"state", DeviceSharedState>();

  /**
   * Multi-device (plan D8): the server refused this device as removed (a
   * claim with `reason: "removed"`, or a first publish refused with
   * `E2EEDeviceRemoved`). The only way on is `startOverAsNewDevice`.
   */
  readonly deviceRemoved = new ReactiveMap<"state", DeviceRemovedState>();

  /**
   * Multi-device (plan D7): own devices that appeared while this bridge ran,
   * keyed by the new device id. Display only; never a trust decision.
   */
  readonly ownDeviceAdded = new ReactiveMap<string, OwnDeviceAddedEntry>();

  /**
   * Whether the server advertises `features.e2ee.split_from`. Absent means
   * unknown: the split control stays hidden.
   */
  readonly splitSupported = new ReactiveMap<"state", boolean>();

  /**
   * A split in progress (`splitDevice`), from its native begin until its
   * commit or discard. While set, no device claim and no claim proof leaves
   * this bridge (`#requestClaim`, `#proveDevice`): between the publish and
   * the commit the server knows the new device and the store still holds
   * the old one, so a claim for either would bind the wrong state.
   */
  #split: { oldId: string; newId: string | null } | null = null;

  /** A claim or proof `#split` held back; the split's end claims instead. */
  #claimHeldBySplit = false;

  /**
   * Device ids this bridge itself published (enable, finishSetup, split).
   * Their own `E2EEDeviceCreate` echo is reconciled and nothing more: the
   * server echoes a split to our private topic before the commit, when
   * `split_from` still names this install's live device id.
   */
  #ownPublishIds = new Set<string>();

  /** `held_elsewhere` refusals on this connection (reset on `ready`). */
  #heldStrikes = 0;
  /**
   * This connection's claim was refused `held_elsewhere` and none has been
   * accepted since. Not cleared by "Not now": `disable()` reads it.
   */
  #claimRefusedHeldElsewhere = false;
  /** The one retry after a first `held_elsewhere` (`CLAIM_RETRY_DELAY_MS`). */
  #claimRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * `deviceShared`'s current (user, device) key: a state raised or restored
   * for another device id does not apply to this one.
   */
  #deviceSharedFor: string | null = null;

  /**
   * The first `held_elsewhere` refusal for a (user, device) key, mirrored
   * from storage (`readHeldStrike`) so a store that cannot persist still
   * counts it for this run. Survives `ready`, unlike `#heldStrikes`.
   */
  #heldFirst: { key: string; at: number } | null = null;

  /**
   * The (user, device) key of this run's sticky "was shared" record
   * (`readWasShared`), for a store that cannot persist it.
   */
  #wasSharedFor: string | null = null;

  /** The `splitSupported` probe: one success per bridge, one at a time. */
  #splitProbed = false;
  #splitProbing = false;

  /**
   * Peers an encryption attempt found with no usable device, as
   * "account:peer". While an entry holds, a first message with files is not
   * split and its files are not held back for a text message, so the send
   * goes as it did before. Not persisted. Cleared when the peer's devices
   * change, when the chat reads as encrypted, on `ready` and on a wipe.
   */
  #noUsableDevice = new Set<string>();

  // ---- Timed and deletable messages (see "Ephemeral messages" below) ----

  /** Whether this shell has the ephemeral commands; absent = not known. */
  #ephShell = new ReactiveMap<"state", "present" | "missing">();
  /** A `_with` command was answered as unknown (`#withCommandUnknown`). */
  #withProvedMissing = false;

  /** Per peer: do all their devices honor ephemeral messages (hint). */
  #peerEph = new ReactiveMap<string, "ok" | "lacks">();
  /** Per peer: active devices at the last capability read. */
  #peerDevices = new Map<string, number>();
  #peerEphLoading = new Set<string>();
  #peerEphFailedAt = new Map<string, number>();

  /** Files of own timed messages, released only by an expiry. */
  #ownBlobs = new OwnBlobs();
  #blobsReleased = new Set<string>();
  #blobDeleteUnsupported = false;

  /** `conversation/id` removed on this page: an earlier read is stale. */
  #removedIds = new Set<string>();
  #removedQueue: Promise<void> = Promise.resolve();
  #removedSubscription: Promise<() => void> | null = null;
  /** The shell's event is live; until then a result's own list is used. */
  #removedByEvent = false;
  /**
   * Ids this page knew as encrypted rows and took out (`#dropRow`). Trust
   * goes with the object, but the id must still never reach a server
   * delete (the outbox's check of a timed send) or take a server caption
   * (`wasEncryptedMessage`).
   */
  #droppedEncrypted = new Set<string>();
  /** `onRowRemoved` listeners: rows this bridge read back as gone. */
  #rowRemovedListeners = new Set<(id: string, channelId: string) => void>();

  /** One parked-delete reconcile per sender, at most every 30 s. */
  #parkedReconcileAt = new Map<string, number>();
  #parkedTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The own-key replenish in flight (`#replenish`). */
  #replenishing: Promise<void> | null = null;

  #visibilityListener: (() => void) | null = null;

  /** The app's one expiry timer. The bridge only exists in the main window. */
  #expiry = new ExpiryScheduler({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>),
    sweep: () => this.#sweep(),
    beforeSweep: (now) => this.#releaseBlobs(this.#ownBlobs.takeDue(now)),
    expired: (ids) =>
      this.#noteRemoved(
        ids.flatMap((id): [string, string][] => {
          const meta = this.messageMeta.get(id);
          return meta ? [[meta.conversation, id]] : [];
        }),
      ),
  });

  #retractor = new Retractor({
    now: () => Date.now(),
    mintKey: () => newMid(),
    store: () => this.#pendingRetracts(),
    native: (conversation, mids) =>
      this.#invokeDeleteForEveryone(conversation, mids),
    post: async (payload) =>
      (
        await this.#api<{ receipts: unknown }>(
          "POST",
          "/e2ee/messages",
          payload,
        )
      ).receipts,
    receipts: async (receipts) => {
      await this.#invoke("e2ee_handle_receipts", { receipts });
    },
    reconcile: async (conversation) => {
      await this.#reconcileDevices(conversation);
    },
    releaseBlobs: (blobIds) => this.#releaseBlobs(blobIds),
    notify: (notice) => this.retractNotices.set(notice.key, notice),
    log: (step, error) =>
      console.warn(`[e2ee] delete ${step} failed:`, errorName(error)),
  });

  constructor(client: Client) {
    this.#client = client;
    this.#transport = createNativeTransport();
    // A page that reloaded while a recovery was being confirmed: what that
    // dialog would sign belongs to the page that is gone.
    this.#protectedRecoveryCancel();
    // The build's cap on encrypted sends, if it sets one
    setSendClamp(buildSendClamp());

    // A deleted account loses its Encrypted-only flag with the account.
    // That is not "turned off": the peer is forgotten instead.
    client.on("userUpdate", (user) => {
      if ((user.flags & UserFlags.Deleted) === UserFlags.Deleted) {
        this.#onPeerDeleted(user.id);
      }
    });

    client.on("ready", () => {
      // Device facts about peers may be stale after any gap
      this.#noUsableDevice.clear();
      // A new connection: its device claim has not landed yet
      this.#claimAccepted = null;
      this.#claimWaitSpent = false;
      this.#socketDown = false;
      this.#heldStrikes = 0;
      this.#claimRefusedHeldElsewhere = false;
      this.#clearClaimRetry();
      // A (re)connect may follow any amount of missed device traffic
      this.#invalidateProof();
      // No DM is plain to message status until this connect's seed ran,
      // and no combined answer is trusted until read on this connect
      this.#resetPlain();
      this.#resetStatusConnect();
      this.#ptServersKnown = true;
      this.#ptMembers.reconnected();
      // Beside the start-up, which can take a while: sends into servers wait
      // for this. Once more after it, when the store may know its account.
      this.#protectedServersRead();
      void this.#runStartup().finally(() => this.#protectedServersNow());
    });
    serverSnapshotsOf(client)?.store.subscribe((serverId) =>
      this.#protectedServerRead(serverId),
    );
    client.on("serverCreate", (server) => {
      if (!this.#ptServersKnown || this.#ptSignedOut || this.#disposed) return;
      this.#protectedServers().list.ask(server.id);
      this.#protectedServersKnown();
    });
    // The courier's view only (see `#socketDown`): `#claimAccepted` itself
    // keeps its meaning for the group proof on every shell.
    client.on("disconnected", () => {
      this.#socketDown = true;
      // stoat.js's Ready pass runs before the next `ready` reaches here
      this.#resetPlain();
      this.#resetStatusConnect();
    });
    client.on("channelGroupJoin", (channel, user) =>
      this.#onGroupJoin(channel, user.id),
    );
    // iOS: listen from the first moment, since the bundle this waits for is
    // usually kept AFTER the page has loaded and claimed. A no-op elsewhere.
    this.#watchOrphanedBackup();
    // Desktop and iOS: re-check the backup when the main window regains focus
    this.#watchBackupFocus();
    // Timers do not run while a window or phone sleeps: sweep on return
    this.#watchVisibility();
  }

  /**
   * Record what the signed-in account's device directory says about THIS
   * install's device, which is the entirety of what `deviceOwnedElsewhere`
   * means: "missing" ⇒ the server will refuse a device-qualified call join,
   * "present" ⇒ it will not. `"unknown"` (the fetch failed) changes nothing —
   * a blip must neither raise the verdict nor clear a standing one.
   *
   * The stored value is WHEN the verdict was first raised, not a bare `true`:
   * the join-refusal latch is released only for a refusal the verdict
   * preceded, and a timestamp stamped by whoever happened to read the flag
   * first would make that comparison depend on who looked rather than on what
   * happened (media-e2ee-reviewer round 5, LOW). Re-raising keeps the original
   * instant, so a standing verdict does not creep forward.
   */
  #noteDevicePresence(presence: "present" | "missing" | "unknown"): void {
    if (presence === "missing") {
      if (!this.deviceOwnedElsewhere.has("state")) {
        this.deviceOwnedElsewhere.set("state", Date.now());
      }
      // The server does not accept this device for the signed-in account, so
      // no call here can use what is held; it stays queued server-side.
      this.#mlsBuffer.clear();
      this.#ptPreIndex.clear();
      this.#protectedDispose();
    } else if (presence === "present") {
      this.deviceOwnedElsewhere.delete("state");
    }
  }

  /**
   * Inject the "Encrypt my calls" accessor (slice 6.5 §0.2 #9) from the local
   * Voice store. Gates the media-E2EE KeyPackage pre-publish; fail-closed until
   * wired (ME-14). Idempotent.
   */
  setCallsEnabled(accessor: () => boolean): void {
    this.#callsEnabled = accessor;
  }

  // ================================================================
  // IPC + raw HTTP plumbing
  // ================================================================

  /**
   * The one way to native. After a command that may have removed rows or set
   * a deadline (`SWEEP_AFTER`) a sweep is asked for, unless `quiet`: the
   * reads that follow a removal, which must not start the next one.
   */
  #invoke<T>(
    command: string,
    args?: Record<string, unknown> | Uint8Array,
    options?: { headers?: Record<string, string>; quiet?: boolean },
  ): Promise<T> {
    const run = this.#transport.invoke<T>(command, args, options);
    if (options?.quiet || !SWEEP_AFTER.has(command)) return run;
    // In a `finally`, so a failed decrypt or send sweeps too
    return run.finally(() => this.#expiry.request());
  }

  /**
   * Raw fetch against delta. The generated typed client drops bodies for
   * routes missing from its tables (and /e2ee/* is newer than the
   * published stoat-api), so E2EE routes go through plain fetch.
   */
  async #api<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    transport?: RatelimitTransportOptions,
  ): Promise<T> {
    const [authHeader, authValue] = this.#client.authenticationHeader;

    const response = await this.#fetchRatelimited(
      method,
      path,
      {
        method,
        headers: {
          [authHeader]: authValue,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      transport,
    );

    if (!response.ok) {
      // The error tag (e.g. `E2EEDeviceRemoved`) rides on the error; the
      // message stays the one callers match (`retryDeviceRevoke`'s 404).
      let type: string | undefined;
      try {
        const parsed = (await response.json()) as { type?: unknown } | null;
        if (typeof parsed?.type === "string") type = parsed.type;
      } catch {
        // No JSON body: no tag.
      }
      throw new E2EEApiError(
        `E2EE API ${method} ${path} failed: ${response.status}`,
        response.status,
        type,
      );
    }

    return response.status === 204
      ? (undefined as T)
      : ((await response.json()) as T);
  }

  /**
   * `fetch` with the 429 policy (`e2eeRatelimitPolicy`): wait out the
   * server's reset — bounded — and only then fail, with a TYPED error a
   * caller can tell from "unreachable". Shared by `#api` and `#apiMls`, so
   * every /e2ee and /mls caller inherits it: the DM-plane housekeeping, the
   * call-plane roster reconcile, the KeyPackage claim that admits a joiner.
   *
   * Before this, one busy window at call bring-up (observed live 2026-09-06
   * on a fresh enrollment: three 429s on `GET /e2ee/devices/<user>`) threw a
   * generic transport error into every one of them, and each swallowed it
   * in its own way — a peer left unpinned, an admit ledgered against a pin
   * that was never going to land in the next 5 s, a housekeeping pass
   * skipped until the next connect.
   *
   * The loop itself is `fetchWithRatelimitPolicy` (pure, tested under
   * `node --test`); this is the binding: the body of a 429 is consumed
   * there, the caller only ever sees a non-429 response, the typed error, or
   * the abort it asked for. `init.body` is a string, so re-sending is safe.
   * `transport` carries the per-request budget, abort signal and deadline;
   * the policy hands each attempt the signal it must ride (the caller's,
   * composed with the deadline). The FIRST 429 of any delivery-service
   * request is reported to the active call session
   * (`MlsCallTransport.onRatelimited`), whose negotiating fail-safe reads
   * that latch at 5 s — CHAINED after the caller's own `onRatelimited`, never
   * in place of it.
   */
  #fetchRatelimited(
    method: string,
    path: string,
    init: RequestInit,
    transport?: RatelimitTransportOptions,
  ): Promise<Response> {
    const url = `${this.#client.options.baseURL}${path}`;
    return fetchWithRatelimitPolicy(
      (signal) => fetch(url, { ...init, signal }),
      method,
      path,
      {
        ...transport,
        onRatelimited: (ratelimitedMethod, ratelimitedPath) => {
          transport?.onRatelimited?.(ratelimitedMethod, ratelimitedPath);
          if (isMlsPath(ratelimitedPath)) this.#mlsCall?.onRatelimited?.();
        },
      },
    );
  }

  async refreshStatus(): Promise<NativeStatus> {
    const status = await this.#invoke<NativeStatus>("e2ee_status");
    const previous = this.status.get("state");
    this.status.set("state", {
      ...status,
      claimed: previous?.claimed ?? false,
    });
    return status;
  }

  /**
   * Overwrite the status snapshot with the proven-disabled truth (post-wipe
   * design §2 / HIGH-1): the single source for the synthesized value — it
   * must mirror what native `e2ee_status` fast-paths for an unprovisioned
   * store, or a stale `enabled: true` snapshot defeats every enabled-gate.
   */
  #setDisabledStatus(): void {
    this.status.set("state", {
      enabled: false,
      published: false,
      device_id: null,
      protocol_version: 1,
      claimed: false,
    });
  }

  // ================================================================
  // Lifecycle: connect → claim device → drain → replenish
  // ================================================================

  /**
   * Filesystem-level provisioning check that never opens (and never
   * provisions) the engine — the thin `is_provisioned` shell command
   * (desktop `e2ee_is_provisioned` / Android uniffi `is_provisioned`), which
   * calls the audited core's marker-aware check without touching crypto.
   */
  #isProvisioned(): Promise<boolean> {
    return this.#invoke<boolean>("e2ee_is_provisioned");
  }

  /**
   * Compare the store's own owner against the signed-in account.
   *
   * Runs on every connect, before anything asks the server. Read-only and
   * never-provisioning natively, so it is safe here — the restore-first
   * contract that gates `refreshStatus` is untouched.
   *
   * Failure is UNKNOWN, not an all-clear, on both axes: a shell without the
   * accessor throws (web, and any desktop build older than it), and a device
   * that has never done MLS has no row. Either way the server-side signals
   * still run and nothing here says the store is fine.
   *
   * A throw leaves calls and DMs as they were (UNKNOWN), but the protected
   * text plane fails closed on it (S1-final A-1): `#storeOwnerUnread` starts
   * set and keeps `protectedTextCapable()` false until a read SUCCEEDS (an
   * owner, or no MLS row: nobody's groups). Retries run only on a structural
   * window (`#protectedStructural()`: the Tauri main window, and Electron or
   * Android per S7), the windows the text plane runs in; elsewhere the text
   * plane is never capable, so a shell without the accessor stays the benign
   * case. The first successful read runs the F4 boot gate.
   */
  async #checkStoreOwner(retry = false): Promise<void> {
    const userId = this.#client.user?.id;
    if (!userId) return;
    if (!retry) this.#storeOwnerRetries = 0;

    let owner: string | null;
    try {
      owner = await this.#invoke<string | null>("e2ee_store_owner");
    } catch {
      // No accessor on this shell, or it failed (busy, storage, protector,
      // corrupt store): the server-side signals stand for calls and DMs.
      this.#storeOwnerUnread = true;
      this.#protectedNoteStoreOwner({ state: "unknown" });
      this.#scheduleStoreOwnerRetry();
      return;
    }
    const wasUnread = this.#storeOwnerUnread;
    this.#storeOwnerUnread = false;
    this.#storeOwnerRetries = 0;
    if (this.#storeOwnerRetryTimer !== null) {
      clearTimeout(this.#storeOwnerRetryTimer);
      this.#storeOwnerRetryTimer = null;
    }
    // Protected channels (S7 Step 0 fold 1): what this check found, for
    // `protectedTextCapable()`. `null` is a store with no MLS row yet; any
    // other non-string or empty answer is unknown, never an owner.
    this.#protectedNoteStoreOwner(
      owner === null
        ? { state: "known", owner: null }
        : typeof owner === "string" && owner !== ""
          ? { state: "known", owner }
          : { state: "unknown" },
    );

    if (owner && owner !== userId) {
      this.#raiseStoreOwnedByAnotherAccount();
      return;
    }
    if (owner) {
      // Local evidence in the other direction. It does NOT touch
      // `deviceOwnedElsewhere`: a device can be rightfully ours and still
      // revoked server-side.
      this.storeOwnedByAnotherAccount.delete("state");
    }
    // No MLS row yet is UNKNOWN for calls and DMs; for the text plane it is
    // a successful read (no other account's groups). A-1: the first one
    // starts the text plane through the F4 gate.
    if (wasUnread) this.#protectedBootManager();
  }

  /**
   * A-1: no owner read has succeeded on this bridge yet (it starts set), or
   * the last one threw. The text plane is not capable while it is set.
   */
  #storeOwnerUnread = true;
  #storeOwnerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Retries since the last connect's check (bounded backoff). */
  #storeOwnerRetries = 0;
  /** A read `#requestStoreOwnerRead` started and that has not settled. */
  #storeOwnerReading: Promise<void> | null = null;

  /**
   * A-1: an enabled status can land before `#onReady`'s owner read (the
   * boot-race `#ensureBootStatus`, or `enable()` on a device that was
   * unprovisioned at connect, where no read ran). The text plane asks for
   * the read instead of trusting the status: deduped, never while a backoff
   * retry is pending, and only on a structural window with an enabled
   * status.
   */
  #requestStoreOwnerRead(): void {
    if (!this.#storeOwnerUnread || this.#storeOwnerReading) return;
    if (this.#storeOwnerRetryTimer !== null || this.#ptSignedOut) return;
    if (!this.#protectedStructural()) return;
    if (this.status.get("state")?.enabled !== true) return;
    this.#storeOwnerReading = this.#checkStoreOwner(true).finally(() => {
      this.#storeOwnerReading = null;
    });
  }

  /**
   * A-1: re-read the owner after 2, 4, 8, 16, 32 and 64 s, then wait for
   * the next connect. A read that succeeds lets the text plane start.
   */
  #scheduleStoreOwnerRetry(): void {
    if (this.#storeOwnerRetryTimer !== null || this.#storeOwnerRetries >= 6) {
      return;
    }
    if (!this.#protectedStructural()) return;
    const delay = 2000 * 2 ** this.#storeOwnerRetries;
    this.#storeOwnerRetries++;
    this.#storeOwnerRetryTimer = setTimeout(() => {
      this.#storeOwnerRetryTimer = null;
      if (this.#ptSignedOut) return;
      // A read that succeeds runs the boot gate itself.
      void this.#checkStoreOwner(true);
    }, delay);
  }

  /**
   * Raise `storeOwnedByAnotherAccount`: this install's E2EE store belongs to
   * a different account than the signed-in one. Two sources: the connect
   * check above (the MLS owner), and native refusing a decrypt with
   * `mls_store_owned_by_another_account` (its owner of record is another
   * account, or its two owner records disagree; see `#handleEnvelope`).
   */
  #raiseStoreOwnedByAnotherAccount(): void {
    // Nothing the signed-in account's call could use: the store holding the
    // groups these envelopes name is somebody else's.
    this.#mlsBuffer.clear();
    this.#ptPreIndex.clear();
    this.#protectedDispose();
    // Nor its channel files: their chunked jobs stop, and their views go
    this.#chunked.forgetKind("channel");
    // The same goes for any group kept for a resume, and for the records
    // naming one. Not sticky: an owner check that later matches keeps again.
    void this.#kept.discardAll();

    // The stored value is WHEN, not WHO: the owner's id has no reader left
    // now that the destructive control does not key off this flag, and the
    // instant is what `refusalSuperseded` needs. Re-raising keeps the
    // original, so a standing verdict does not creep forward.
    if (!this.storeOwnedByAnotherAccount.has("state")) {
      console.error(
        "[e2ee] this install's E2EE store belongs to a different account — " +
          "encrypted calls and messages are unavailable here until it is " +
          "reset or the owning account signs in",
      );
      this.storeOwnedByAnotherAccount.set("state", Date.now());
    }
  }

  async #onReady(): Promise<void> {
    try {
      // Protected channels (S7 D9): on Electron and Android, the server flag
      // and the Android probe are settled ONCE, before anything below runs,
      // so this connect's claim (and the mailbox drain it starts) meets a
      // decided router; until then MLS envelopes are held, never routed.
      // Never rejects. Null where nothing is undecided (Tauri, iOS, web).
      const platformStart = this.#protectedPlatformStart();
      if (platformStart) await platformStart;

      // A fresh/unprovisioned device must NOT open the engine on connect:
      // `refreshStatus` → `e2ee_status` → `E2ee::open` writes master.key +
      // store.db, and a provisioned store makes key-backup RESTORE unreachable
      // (it refuses `StoreAlreadyProvisioned`). Restore has to be the FIRST
      // E2EE op on a fresh install (design §6.1, KEY CAVEAT). So gate the
      // status query on the side-effect-free provisioning check first.
      const provisioned = await this.#isProvisioned();
      if (!provisioned) {
        // Proven never-provisioned (or wiped): RECORD it. The snapshot is
        // all the call-capability predicate can read, and it has to tell
        // "E2EE was never set up here" (a plain call, as today) from "status
        // never resolved" (hold the publish gate loud — R2-4 review
        // MAJOR-1). Without this write a fresh desktop left the snapshot
        // UNSET for its whole session — nothing else writes it on an
        // unprovisioned device — so every call join read as capable with no
        // device id and held loud. `#setDisabledStatus` opens no engine, so
        // the restore-first contract above is untouched, and it is the value
        // the wipe path writes: a fresh device and a wiped device read
        // identically. A later enable / restore overwrites it through
        // `refreshStatus`, and `#isProvisioned` is re-asked on every connect.
        this.#setDisabledStatus();
        // 🔴 There is no store, so it cannot be anybody's. Without this the
        // flag survived the remedy it prescribes: after a reset the device is
        // unprovisioned, `#checkStoreOwner` below is never reached, readiness
        // stays `owned_elsewhere` (it outranks `e2eeProvenOff`), the setup
        // decision holds every call loud, and the MLS row that would clear the
        // flag can therefore never be created — self-sustaining until restart,
        // with the enrol route hidden (media-e2ee-reviewer, HIGH-3).
        this.storeOwnedByAnotherAccount.delete("state");
        // The same holds for the text plane's owner check: a store that
        // this session's enable or restore creates belongs to this account.
        this.#protectedNoteStoreOwner({ state: "known", owner: null });
        // Returning user on a new device (account opted in on another device)
        // ⇒ surface the restore-vs-start-fresh choice; the engine stays
        // unopened until the user picks. A brand-new user (never opted in) is
        // left alone — E2EE is opt-in and there is nothing to restore.
        if (this.#client.user?.e2eeEnabled) {
          this.restoreAvailable.set("state", true);
        }
        // Message status: no store, so nothing here is encrypted
        this.#plainSettledUnprovisioned();
        return;
      }

      // Before anything asks the server: does this store even belong to us?
      // Cheap, local, and the answer the whole account-switch story used to
      // have to infer from three server round trips.
      await this.#checkStoreOwner();

      // A split stage lives in the native engine, which outlives a webview
      // reload (an iOS WebContent kill during the MFA prompt): with no
      // split running in THIS page, drop any stage an earlier page left,
      // before anything here can claim. Idempotent; best effort.
      if (!this.#split) await this.#discardSplit();

      const status = await this.refreshStatus();
      // A "this app shares its identity" verdict from an earlier run of
      // this install, for this device id (multi-device D5/D6).
      if (status.device_id) this.#restoreDeviceShared(status.device_id);

      // Timed messages: what expired while the app was closed goes first
      if (status.enabled) this.#expiry.request();

      if (status.enabled && !status.published) {
        // A restore, or a "Start fresh" whose MFA'd first publication never
        // landed (multi-device D3): no row on the server yet, so no claim
        // and no opt-in advertisement. The user finishes with `finishSetup`.
        this.#raisePublishPending("resume", null);
      }

      if (status.enabled && status.published && status.device_id) {
        // Claiming grants queue drain/ack rights AND rebinds this session
        // as the device-bound one for the HTTP route gates
        this.#requestClaim(status.device_id);

        // Whether this server takes a split publication (the "make this a
        // separate device" control). Once per bridge; a failure retries on
        // the next connect.
        void this.#probeSplitCapability();

        // Self-heal the advertised opt-in flag: peers' sender-initiated
        // upgrade discovers us through it, and the PATCH in enable() is
        // allowed to fail (the flag is a hint, never the consent gate —
        // that is the MFA-gated key publish, which native status proves
        // already happened here).
        this.#advertiseOptIn();

        // Resume any downgrade whose ctl fan-out never confirmed its
        // receipts (crash / total POST failure) — re-send it so peers are
        // notified, or leave the "may not have reached everyone" state
        // [G2: 5].
        void this.#resumePendingDowngrades();

        // Which conversations the person chose plain text for, so a plain
        // write the encrypted mark would refuse is let through there
        void this.#loadPlainChosen();

        // Order encrypted conversations in the list from the local store:
        // the server never sees their messages. Fire-and-forget, and a
        // later connect supersedes it. Never on a store that may belong to
        // another account: its decrypted rows must not enter this session,
        // nor its ids be trusted here. `#checkStoreOwner` reads "unknown"
        // without an MLS row, so the server's device-claim verdict
        // (`deviceOwnedElsewhere`) is the second signal.
        if (
          !this.storeOwnedByAnotherAccount.has("state") &&
          !this.deviceOwnedElsewhere.has("state")
        ) {
          const generation = ++this.#seedGeneration;
          // The seed may put envelope ids into a chat's last message
          this.#envelopeIdsSeen = true;
          // Then message status: plain DMs proven, owed receipts resent
          void this.#seedConversationOrder(generation)
            .then(() => this.#afterSeed(generation))
            .catch((error) =>
              console.warn("[e2ee] message status start:", errorName(error)),
            );
        }
      }
    } catch (error) {
      console.error("[e2ee] startup failed", error);
    } finally {
      // Protected channels (W4 B5): on EVERY path, the unprovisioned early
      // return and a failed startup included. Seeds the routing index and
      // marks it ready (structural), then builds the manager if capable.
      void this.#protectedOnReady().then(() => this.#protectedRereadFlag());
    }
  }

  /** The `#onReady` run in flight, whoever started it. */
  #startupRun: Promise<void> | null = null;

  /** The retry `retryStartupIfUnset` is running, shared by its callers. */
  #startupRetry: Promise<void> | null = null;

  /**
   * Run `#onReady` and note it as the run in flight. A `ready` always starts
   * a fresh run here, exactly as it did before the retry existed.
   */
  #runStartup(): Promise<void> {
    const run = this.#onReady().finally(() => {
      if (this.#startupRun === run) this.#startupRun = null;
    });
    this.#startupRun = run;
    return run;
  }

  /**
   * Whether the startup work is still owed: no status has loaded, and this
   * bridge still serves a signed-in client (not replaced by `dispose()`, not
   * signed out).
   */
  #startupStillOwed(): boolean {
    return (
      this.status.get("state") === undefined &&
      !this.#disposed &&
      !this.#ptSignedOut &&
      !!this.#client.user
    );
  }

  /**
   * Run the startup work (`#onReady`: provisioning check, owner read, status
   * load, device claim) once more if the status has still not loaded.
   *
   * A phone answering a call from its lock screen starts this page while it
   * is locked. The key store cannot be opened on a locked phone (the Android
   * Keystore wrapping key requires an unlocked device), so the status load
   * fails, and nothing runs it again while the socket stays up. A join calls
   * this after the unlock.
   *
   * Single-flight: concurrent callers share one retry. A run already in
   * flight (a `ready`'s) is waited for first, and a new run starts only if
   * the status is still missing after it. A no-op when the status is already
   * there or the bridge no longer serves a signed-in client. Never rejects:
   * `#onReady` catches its own failures and leaves the status unset, and
   * nothing here stands a value in for a status that did not load.
   */
  retryStartupIfUnset(): Promise<void> {
    if (!this.#startupStillOwed()) return Promise.resolve();
    this.#startupRetry ??= (async () => {
      try {
        while (this.#startupRun) await this.#startupRun;
        if (this.#startupStillOwed()) await this.#runStartup();
      } catch (error) {
        console.error("[e2ee] startup retry failed", error);
      }
    })().finally(() => {
      this.#startupRetry = null;
    });
    return this.#startupRetry;
  }

  /**
   * Startup order for encrypted DMs and groups (plan A2). For each one whose
   * native verdict is not `plaintext`, the newest `text` row of its local
   * history moves the channel's last message forward: `own` for ours (a
   * local acknowledge, no server ack), `restored` otherwise. Nothing is
   * injected. Sequential, and stops between conversations once a newer
   * connect bumps the generation, E2EE is no longer enabled, or either
   * other-account flag (`storeOwnedByAnotherAccount`,
   * `deviceOwnedElsewhere`; see the call site) is raised. Never throws;
   * logs counts and error names only.
   */
  async #seedConversationOrder(generation: number): Promise<void> {
    const current = () =>
      generation === this.#seedGeneration &&
      this.status.get("state")?.enabled === true &&
      !this.storeOwnedByAnotherAccount.has("state") &&
      !this.deviceOwnedElsewhere.has("state");

    let failed = 0;
    let lastError: unknown;
    try {
      const channels = [...this.#client.channels.values()].filter(
        (channel) =>
          channel.type === "DirectMessage" || channel.type === "Group",
      );
      for (const channel of channels) {
        if (!current()) return;
        try {
          // Pending, blocked and peer_downgraded still count as encrypted.
          // An unconfirmed group has no local record, so nothing to seed
          // from; and no proof here, which would list devices on connect.
          const mode = await this.sendModeNowFor(channel);
          if (!current()) return;
          if (mode === null || mode === "plaintext" || mode === "unconfirmed")
            continue;

          const conversationId =
            channel.type === "Group" ? channel.id : this.#peerOf(channel);
          if (!conversationId) continue;

          const rows = await this.#invoke<HistoryRow[]>("e2ee_history", {
            peerUserId: conversationId,
            before: null,
            limit: 5,
          });
          if (!current()) return;

          // Newest first (native order), so this is the latest message
          const row = rows.find((r) => r.kind === "text");
          if (!row) continue;

          // Never `#encryptedIds.add` directly: an untrusted object cached
          // under this id must be evicted first (audit BLOCKER 1). An id
          // `#inject` already trusted has its trusted object cached; a new
          // one has none yet, so it is seed-only until injected.
          const injected = this.#encryptedIds.has(row.id);
          trustEncryptedId(
            this.#client.messages,
            this.#encryptedIds,
            row.id,
            (id) => this.#evictUntrusted(id),
          );
          if (!injected) this.#seedOnly.add(row.id);

          // `own` acknowledges, so only while this row is still the newest:
          // a newer incoming message decrypted first keeps its count
          const own =
            row.direction === "out" &&
            (channel.lastMessageId ?? "0").localeCompare(row.id) <= 0;
          channel.noteEncryptedMessage(row.id, own ? "own" : "restored");
        } catch (error) {
          failed++;
          lastError = error;
        }
      }
    } catch (error) {
      console.warn("[e2ee] conversation order seed failed:", errorName(error));
      return;
    }
    if (failed) {
      console.warn(
        `[e2ee] conversation order seed skipped ${failed} conversation(s):`,
        errorName(lastError),
      );
    }
  }

  async #resumePendingDowngrades(): Promise<void> {
    try {
      const pending = await this.#invoke<string[]>("e2ee_pending_downgrades");
      for (const conversationId of pending) {
        try {
          // Re-emit the downgrade ctl (no dialog — the original was already
          // confirmed). Receivers absorb the duplicate harmlessly. A
          // post-restore device has pins without sessions: handle
          // needs_bundle with the standard bounded fetch-retry
          // (needs-bundle §1) instead of failing the resume every connect.
          const bundles: KeyBundle[] = [];
          const fetched = new Set<string>();
          let result: EncryptResult | undefined;
          // Bound like the audited group-encrypt loop (8, fetched-set-
          // guarded): a flat 3 never converges for a pending GROUP
          // downgrade with several sessionless members — silently never
          // resending, forever (diff-review finding 2).
          for (let attempt = 0; attempt < 8; attempt++) {
            try {
              result = await this.#invoke<EncryptResult>(
                "e2ee_resend_downgrade",
                {
                  conversationId,
                  selfUserId: this.#client.user!.id,
                  bundles,
                },
              );
              break;
            } catch (raw) {
              const native = raw as NativeError;
              if (
                native.type === "needs_bundle" &&
                native.user_id &&
                !fetched.has(native.user_id)
              ) {
                fetched.add(native.user_id);
                bundles.push(
                  await this.#api<KeyBundle>(
                    "GET",
                    `/e2ee/keys/${native.user_id}`,
                  ),
                );
                continue;
              }
              throw raw;
            }
          }
          if (!result) continue; // flag stays set for the next connect
          const reply = await this.#api<{ receipts?: unknown } | undefined>(
            "POST",
            "/e2ee/messages",
            result.payload,
          );
          // Every 2xx reply's receipts reach the core (Slice 3, C3)
          await this.#noteReceipts(reply?.receipts);
          await this.#invoke("e2ee_mark_downgrade_delivered", {
            conversationId,
          });
        } catch (error) {
          // Re-send failed; the flag stays set for the next connect
          console.error(
            "[e2ee] pending-downgrade resume failed for conversation",
            conversationId,
            error,
          );
        }
      }
    } catch (error) {
      console.error("[e2ee] pending-downgrade resume failed", error);
    }
  }

  /**
   * Ensure our profile advertises E2EE opt-in (`e2ee_enabled`, UI/discovery
   * hint only — invariant 2). Idempotent, deliberately fire-and-forget:
   * failure never blocks enable() or startup, and every connect retries.
   */
  #advertiseOptIn(): void {
    const user = this.#client.user;
    if (!user || user.e2eeEnabled) return;

    user
      .edit({ e2ee_enabled: true } as unknown as Parameters<
        typeof user.edit
      >[0])
      .catch((error) =>
        console.error(
          "[e2ee] opt-in advertisement failed (will retry next connect)",
          error,
        ),
      );
  }

  onEvent(event: E2EEServerEvent): void {
    switch (event.type) {
      case "E2EEChallenge":
        void this.#proveDevice(event.nonce);
        break;
      case "E2EEClaimResult":
        // Bonfire sends an accepted claim's result and then, on the same
        // connection and under the same socket write lock, this device's
        // whole mailbox drain (bonfire websocket.rs) — so this runs before any
        // envelope of that drain. Nothing held has been acked, and every MLS
        // envelope is queued before it is pushed live, so the drain
        // re-delivers what is held (up to its 1024-envelope cap, Olm rows
        // included); clearing here keeps what is held to this connection's
        // copy instead of piling a stale one from an earlier connection under
        // it. A rejected claim gets no drain and clears nothing.
        if (event.accepted) {
          this.#mlsBuffer.clear();
          this.#ptPreIndex.clear();
        }
        void this.#onClaimResult(event.accepted, event.reason);
        // Peer listings need the device-bound session this binds: drop
        // anything learned before it and re-run the probes it failed.
        if (event.accepted) this.#reprobeAfterClaim();
        break;
      case "E2EEMessage": {
        // The mailbox drain carries MLS envelopes under this same event. An
        // MLS envelope must never reach the Olm decrypt — it would fail,
        // land as an undecryptable row and be ACKED, deleting it server-side
        // before the call that needs it exists — so it takes the live
        // `Mls*` route below, synchronously and unacked.
        const contentType = event.content_type;
        if (contentType && inboundRoute(contentType) === "mls") {
          const sinkEvent = mlsSinkEnvelope(event, contentType);
          if (
            sinkEvent &&
            this.#protectedRouteEnvelope(event, contentType, sinkEvent) ===
              "call"
          ) {
            this.#deliverMlsEnvelope(sinkEvent);
          }
          break;
        }
        // Serialise: drain + live pushes must decrypt in delivery order
        const envelope = { ...event, type: undefined };
        delete envelope.type;
        this.#decryptQueue = this.#decryptQueue.then(() =>
          this.#handleEnvelope(envelope).catch((error) =>
            console.error("[e2ee] envelope handling failed", error),
          ),
        );
        break;
      }
      case "E2EEDeviceCreate":
        // The server fans this to the user's DM peers and group co-members,
        // and to the user's own other sessions
        this.#invalidateProof(event.user_id);
        if (event.user_id === this.#client.user?.id) {
          void this.#onOwnDeviceCreate(
            event.device_id,
            event.split_from ?? null,
          );
        } else {
          this.#forgetNoUsableDevice(event.user_id);
          void this.#onDeviceCreate(event.user_id);
        }
        break;
      case "E2EEDeviceDelete":
        this.#forgetNoUsableDevice(event.user_id);
        void this.#onDeviceDelete(event.user_id, event.device_id);
        break;
      case "MlsJoinRequested": {
        // Admit trigger — hand the (already server-relayed, client-reverified)
        // intent to the active call session's admit scheduler. No session ⇒
        // dropped, never held: a joiner re-broadcasts on its retry timer, and
        // a late replay of a held intent could admit a joiner who has left.
        // S2 (OR-6): a v2 Text intent's signed `generation` / `issued_at`
        // ride along (a Call or S1 intent has neither, so its object is
        // unchanged). One present but malformed drops the whole intent, for
        // the call path too: never a fall back to the S1 shape. Ids only.
        const signed = joinIntentSignedFields(event);
        if (signed === null) {
          console.warn("[protected] malformed join request dropped", {
            groupId: event.group_id,
            userId: event.user_id,
            deviceId: event.device_id,
          });
          break;
        }
        const request: MlsJoinRequest = {
          group_id: event.group_id,
          channel_id: event.channel_id,
          user_id: event.user_id,
          device_id: event.device_id,
          key_package_ref: event.key_package_ref,
          signature: event.signature,
          ...signed,
        };
        const rejoin = event.rejoin ?? false;
        // Protected channels: an indexed text group's intent goes to the
        // text manager instead, or is dropped (never held, never the call).
        if (this.#protectedRouteJoinRequest(request, rejoin) !== "call") {
          break;
        }
        this.#mlsSink?.({ kind: "join_request", request, rejoin });
        break;
      }
      case "MlsCommit":
      case "MlsWelcome":
      case "MlsCtl": {
        // MLS handshake / application envelope → the session's per-group
        // serialized drain (H1), NOT the text `#decryptQueue`. Malformed
        // envelopes are dropped (`mlsSinkEnvelope`). NOT acked here — the
        // session acks after durable native processing (§3.3).
        const armType =
          event.type === "MlsWelcome"
            ? "mls_welcome"
            : event.type === "MlsCtl"
              ? "mls_ctl"
              : "mls_commit";
        const sinkEvent = mlsSinkEnvelope(event, armType);
        // Protected channels: routed first (a ctl always stays on the call
        // path; `#protectedRouteEnvelope` never sends one to text).
        if (
          sinkEvent &&
          this.#protectedRouteEnvelope(event, armType, sinkEvent) === "call"
        ) {
          this.#deliverMlsEnvelope(sinkEvent);
        }
        break;
      }
      case "ProtectedChannelChanged": {
        // Protected channels (S2, design 7.5): a refetch hint for the text
        // manager only (no manager = no-op). Never a security input; the
        // manager filters the scope items it knows. The call stays guarded
        // although the method is required: a manager without it is a no-op.
        if (typeof event.id === "string" && Array.isArray(event.scope)) {
          this.#ptManager?.onChannelChanged?.(event.id, event.scope);
        }
        break;
      }
    }
  }

  /**
   * The one place a device claim is requested (`E2EERequestChallenge`).
   * Refused while a split runs (`#split`): the split's end claims the
   * device the store then holds.
   */
  #requestClaim(deviceId: string): void {
    if (this.#split) {
      this.#claimHeldBySplit = true;
      return;
    }
    this.#client.events.send({
      type: "E2EERequestChallenge",
      device_id: deviceId,
    });
  }

  async #proveDevice(nonce: string): Promise<void> {
    // No proof mid-split, for the reason `#requestClaim` gives
    if (this.#split) {
      this.#claimHeldBySplit = true;
      return;
    }
    const status = this.status.get("state");
    const sessionId = this.#client.sessionId;
    if (!status?.device_id || !sessionId) return;

    try {
      const signature = await this.#invoke<string>("e2ee_sign_claim", {
        sessionId,
        nonce,
      });
      // A split that began while the signature was made holds it back too
      if (this.#split) {
        this.#claimHeldBySplit = true;
        return;
      }
      this.#client.events.send({
        type: "E2EEProveDevice",
        device_id: status.device_id,
        signature,
      });
    } catch (error) {
      console.error("[e2ee] device claim signing failed", error);
    }
  }

  async #onClaimResult(accepted: boolean, reason?: string): Promise<void> {
    const state = this.status.get("state");
    if (state) this.status.set("state", { ...state, claimed: accepted });
    this.#settleClaim(accepted);
    // Signed in: the DM acks earlier downloads still owe, once per page
    if (accepted) this.#chunkedAckFlushOnce();
    // and the large-file limit, and the upload cleanup native still owes
    if (accepted) this.#largeSendsAfterSignIn();

    if (!accepted) {
      // Multi-device refusals (plan D4/D8) say why, so neither needs the
      // directory corroboration below, and neither may re-derive a §6.4
      // re-enroll: that would bring a removed identity back, or fight the
      // live install that holds this device.
      const refusal = claimRefusal(reason);
      if (refusal === "removed") {
        this.#raiseDeviceRemoved(state?.device_id ?? null);
        return;
      }
      if (refusal === "held_elsewhere") {
        this.#onHeldElsewhere();
        return;
      }

      // §6.4 revoked-device restore. A rejected claim WITH a stashed
      // post-restore republish CAN mean the restored device's identity row was
      // revoked while this install was dead (the claim had nothing to bind to)
      // — but a claim also rejects transiently (a fetch error, a superseding
      // challenge nonce) or can be rejected by a hostile server. Only a MISSING
      // server row is the §6.4 case; escalating the others to an MFA'd first
      // publish would hit `assert_bound_session` and 401-loop, so corroborate
      // against the server directory before prompting re-enroll.
      if (this.#pendingRestoreRepublish) {
        const presence = await this.#ownDevicePresence();
        // The directory is the whole of what this flag means, so record it
        // wherever we learn it — on BOTH branches, since this one returns
        // before the other (media-e2ee-reviewer, MEDIUM-4), and on the
        // re-enroll arms as well as the dead ends: until a re-enroll actually
        // publishes, the server does not accept this device, and a call that
        // offers it a device-qualified join is refused outright.
        this.#noteDevicePresence(presence);
        if (presence === "missing") {
          console.warn(
            "[e2ee] post-restore claim rejected — device row revoked; " +
              "re-enroll required (design §6.4)",
          );
          this.reenrollNeeded.set("state", true);
          return;
        }
        // Row present (or presence UNKNOWN — a blip we must not escalate on) ⇒
        // not confirmably §6.4. Re-bind via ONE fresh claim so the stashed
        // republish drains on the normal §6.3 device-bound path; never loop
        // (a superseding nonce or a hostile server must not spin us). A real
        // revocation masked as UNKNOWN here is re-detected durably on the next
        // reconnect's challenge→reject cycle (published stays true, so the
        // device re-challenges and lands back in this handler).
        if (!this.#restoreReclaimTried) {
          this.#restoreReclaimTried = true;
          console.warn(
            "[e2ee] post-restore claim rejected but device row present; re-claiming once",
          );
          const retry = this.status.get("state");
          if (retry?.device_id) this.#requestClaim(retry.device_id);
          return;
        }
        console.error(
          "[e2ee] post-restore claim keeps failing with the device row present; " +
            "giving up (republish retained for the next connect)",
        );
        return;
      }

      // No stashed republish. A rejected claim with an ABSENT server row here is
      // the DURABLE §6.4 case (design §8 HIGH-1): a device that restored and was
      // revoked-while-dead, whose in-memory re-enroll payload was lost to a
      // dismissal or a reload — the restored store is `published = true`, so on
      // reconnect it reaches this path via the normal challenge→reject flow
      // rather than the initial in-session restore. Re-derive a fresh
      // first-publish payload natively (`post_restore_rekey` is re-callable and
      // rotates only served PUBLIC keys — never the audited AEAD/KDF/pickle) and
      // re-raise `reenrollNeeded`, so the persistent affordance + backstop modal
      // can drive `finishReenroll`. Runs on every reconnect until re-enrolled,
      // which is what makes the recovery durable. A "present"/"unknown" row is
      // NOT this case (see `#ownDevicePresence`) — fall through to the honest
      // error so a transient reject or a hostile server can't churn re-derives.
      const presence = await this.#ownDevicePresence();
      this.#noteDevicePresence(presence);
      if (presence === "missing") {
        try {
          this.#pendingRestoreRepublish = await this.#invoke<Record<
            string,
            unknown
          > | null>("e2ee_backup_rederive_republish");
        } catch (error) {
          console.error(
            "[e2ee] re-derive of the re-enroll payload failed; retrying next connect",
            error,
          );
          return;
        }
        if (this.#pendingRestoreRepublish) {
          console.warn(
            "[e2ee] claim rejected with an absent server row — re-arming durable " +
              "§6.4 re-enroll (design §8 HIGH-1)",
          );
          this.reenrollNeeded.set("state", true);
          return;
        }
        // A rejected claim, an absent server row, and NOTHING to re-enroll:
        // this store was not restored here, so it was enrolled here — by a
        // different account. Signing out leaves it behind, and the next
        // account inherits a device the server will not accept for it: every
        // MLS call fails and every device-qualified call join is refused
        // outright. Previously indistinguishable from any other rejected
        // claim, and it reached nothing but a bare console line. The flag is
        // already set above; this says which of its causes we are in.
        console.error(
          "[e2ee] this install's E2EE device is not registered to the " +
            "signed-in account — encrypted calls are unavailable here until " +
            "it is reset or the owning account signs in",
        );
        return;
      }

      console.error(
        "[e2ee] device claim REJECTED — this session cannot drain envelopes",
      );
      return;
    }

    // A successful claim ends any pending §6.4 re-enroll / restore-reclaim
    // episode: clear the flag so a stale signal cannot nag or burn a needless
    // MFA, and reset the one-shot reclaim guard.
    this.reenrollNeeded.delete("state");
    this.#restoreReclaimTried = false;
    // The claim lock is ours now. `deviceShared` stays: a twin that holds
    // the lock between our connections is still a twin (Q12). The refusal
    // count starts over, across connections too.
    this.#heldStrikes = 0;
    this.#claimRefusedHeldElsewhere = false;
    this.#clearClaimRetry();
    this.#clearHeldFirst(state?.device_id);
    // The server accepted a claim for this device under the signed-in
    // account, so it is ours: clear any inherited-store verdict (signing
    // back in as the owner is the no-op remedy).
    this.deviceOwnedElsewhere.delete("state");

    // A RESTORE stashes a fresh-OTK republish that must EVICT the stale
    // server-side keys (design §6.3). It is deferred to here — the restored
    // device_id already exists server-side, so the republish PUT needs THIS
    // session device-bound, which is true only now that the claim is accepted.
    await this.#publishRestoreRepublish();

    // Post-claim housekeeping: reconcile our own device list (loud on
    // change) and replenish one-time keys below the watermark
    try {
      await this.#reconcileDevices(this.#client.user!.id);
      await this.#replenish();
    } catch (error) {
      console.error("[e2ee] post-claim housekeeping failed", error);
    }

    // Deletes the other side is still owed: the POST needs this bound session
    void this.#retractor.resume();

    // Refresh the backup if native says one is due, on the shells that do
    // (`refreshesBackup`: Tauri, Electron, iOS; never Android).
    // On iOS this also uploads a recovery bundle the native sheet kept for
    // an earlier page whose event came before this claim (see
    // `#watchOrphanedBackup`).
    // Outside the try so a failed reconcile does not skip it.
    if (this.#transport.refreshesBackup) {
      await this.#courierBackupRefresh();
    }
  }

  // ================================================================
  // Multi-device state (plan D3-D8)
  // ================================================================

  /**
   * Another live session holds this device's claim lock (D4). The first
   * refusal on a connection retries once after the lock TTL, in case the
   * holder was this install's own dead connection; a second says another
   * install shares this device, and stops retrying until the next connect.
   */
  #onHeldElsewhere(): void {
    this.#heldStrikes++;
    this.#claimRefusedHeldElsewhere = true;
    this.#clearClaimRetry();
    // The first refusal for this device, across connections and reloads: a
    // twin that reconnects inside the retry window would otherwise start
    // over at strike 1 every time and never be told it is shared
    const now = Date.now();
    const firstAt = this.#heldFirstAt() ?? now;
    this.#noteHeldFirst(firstAt);
    if (heldElsewhereStep(this.#heldStrikes, firstAt, now) === "shared") {
      console.warn(
        "[e2ee] device claim refused again: another install holds this device",
      );
      this.#raiseDeviceShared("held_elsewhere");
      return;
    }
    console.warn(
      "[e2ee] device claim refused: held by another session; retrying once",
    );
    this.#claimRetryTimer = setTimeout(() => {
      this.#claimRetryTimer = null;
      if (this.#disposed || this.#split) return;
      const deviceId = this.status.get("state")?.device_id;
      if (deviceId) this.#requestClaim(deviceId);
    }, CLAIM_RETRY_DELAY_MS);
  }

  /** The persisted (or this run's) first refusal for the current device. */
  #heldFirstAt(): number | null {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (!userId || !deviceId) return null;
    const key = `${userId}:${deviceId}`;
    const stored = readHeldStrike(
      this.#deviceSharedStorage(),
      userId,
      deviceId,
    );
    if (stored !== null) return stored;
    return this.#heldFirst?.key === key ? this.#heldFirst.at : null;
  }

  #noteHeldFirst(at: number): void {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (!userId || !deviceId) return;
    this.#heldFirst = { key: `${userId}:${deviceId}`, at };
    writeHeldStrike(this.#deviceSharedStorage(), userId, deviceId, at);
  }

  /** Forget the first refusal for `deviceId` (memory + storage). */
  #clearHeldFirst(deviceId: string | null | undefined): void {
    this.#heldFirst = null;
    const userId = this.#client.user?.id;
    if (userId && deviceId) {
      clearHeldStrike(this.#deviceSharedStorage(), userId, deviceId);
    }
  }

  #clearClaimRetry(): void {
    if (this.#claimRetryTimer === null) return;
    clearTimeout(this.#claimRetryTimer);
    this.#claimRetryTimer = null;
  }

  /**
   * The server says this device was removed (D8): a claim refused with
   * `reason: "removed"`, or a first publication refused with
   * `E2EEDeviceRemoved`. A §6.4 re-enroll or a pending first publication
   * would only try to bring the removed identity back, so both go.
   */
  #raiseDeviceRemoved(deviceId: string | null): void {
    this.#clearClaimRetry();
    this.reenrollNeeded.delete("state");
    this.#pendingRestoreRepublish = null;
    this.publishPending.delete("state");
    if (!this.deviceRemoved.has("state")) {
      console.warn("[e2ee] this device was removed from the account");
      this.deviceRemoved.set("state", {
        deviceId: deviceId ?? "",
        at: Date.now(),
      });
    }
  }

  /** `#raiseDeviceRemoved` when `error` is the server's `E2EEDeviceRemoved`. */
  #noteDeviceRemovedError(error: unknown, deviceId: string | null): void {
    if (error instanceof E2EEApiError && error.type === "E2EEDeviceRemoved") {
      this.#raiseDeviceRemoved(deviceId);
    }
  }

  /** D3: keeps a standing state (a restore stays a restore across connects). */
  #raisePublishPending(
    via: PublishPendingState["via"],
    sourceDeviceId: string | null,
  ): void {
    if (this.publishPending.has("state")) return;
    this.publishPending.set("state", { via, sourceDeviceId, at: Date.now() });
  }

  /** D3 restore paths: pending only when the store really is unpublished. */
  #raisePublishPendingIfUnpublished(sourceDeviceId: string | null): void {
    const status = this.status.get("state");
    if (status?.enabled && !status.published) {
      this.#raisePublishPending("restore", sourceDeviceId);
    }
  }

  /** Where `deviceShared` persists: localStorage, or nowhere. */
  #deviceSharedStorage(): DeviceSharedStorage | null {
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Raise (or upgrade: a refusal outranks a divergence) `deviceShared` for
   * this device and persist it. Never mid-split: the split ends it.
   */
  #raiseDeviceShared(via: DeviceSharedState["via"]): void {
    if (this.#split) return;
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (!userId || !deviceId) return;
    const key = `${userId}:${deviceId}`;
    const current =
      this.#deviceSharedFor === key ? this.deviceShared.get("state") : null;
    const next = mergeDeviceShared(current, { via, at: Date.now() });
    this.#deviceSharedFor = key;
    this.deviceShared.set("state", next);
    writeDeviceShared(this.#deviceSharedStorage(), userId, deviceId, next);
    this.#noteWasShared(userId, deviceId);
  }

  /**
   * Record that this device was shared (sticky: "Not now" and an accepted
   * claim keep it; `disable()` reads it).
   */
  #noteWasShared(userId: string, deviceId: string): void {
    this.#wasSharedFor = `${userId}:${deviceId}`;
    writeWasShared(this.#deviceSharedStorage(), userId, deviceId, Date.now());
  }

  /** Whether the current device carries the sticky "was shared" record. */
  #wasShared(): boolean {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (!userId || !deviceId) return false;
    return (
      this.#wasSharedFor === `${userId}:${deviceId}` ||
      readWasShared(this.#deviceSharedStorage(), userId, deviceId)
    );
  }

  /** End the record for `deviceId`: a split (ours or the twin's) or a wipe. */
  #clearWasShared(deviceId: string | null | undefined): void {
    this.#wasSharedFor = null;
    const userId = this.#client.user?.id;
    if (userId && deviceId) {
      clearWasShared(this.#deviceSharedStorage(), userId, deviceId);
    }
  }

  /** Clear `deviceShared` for `deviceId` (memory + storage) and the strikes. */
  #clearDeviceShared(deviceId: string | null | undefined): void {
    this.deviceShared.delete("state");
    this.#deviceSharedFor = null;
    this.#heldStrikes = 0;
    this.#clearHeldFirst(deviceId);
    const userId = this.#client.user?.id;
    if (userId && deviceId) {
      clearDeviceShared(this.#deviceSharedStorage(), userId, deviceId);
    }
  }

  /**
   * `#onReady`: take over a persisted `deviceShared` for this (user,
   * device), and drop an in-memory one that was raised for another key.
   */
  #restoreDeviceShared(deviceId: string): void {
    const userId = this.#client.user?.id;
    if (!userId) return;
    const key = `${userId}:${deviceId}`;
    // A first refusal counted for another device id does not apply here
    if (this.#heldFirst && this.#heldFirst.key !== key) this.#heldFirst = null;
    const current =
      this.#deviceSharedFor === key ? this.deviceShared.get("state") : null;
    const stored = readDeviceShared(
      this.#deviceSharedStorage(),
      userId,
      deviceId,
    );
    if (stored) {
      this.#deviceSharedFor = key;
      this.#noteWasShared(userId, deviceId);
      this.deviceShared.set(
        "state",
        mergeDeviceShared(stored, current ?? stored),
      );
    } else if (!current) {
      this.deviceShared.delete("state");
      this.#deviceSharedFor = null;
    }
  }

  /** "Not now" (Q12): a new refusal or divergence raises it again. */
  dismissDeviceShared(): void {
    this.#clearDeviceShared(this.status.get("state")?.device_id);
  }

  /** `splitSupported` from the root config (R9): once per bridge. */
  async #probeSplitCapability(): Promise<void> {
    if (this.#splitProbed || this.#splitProbing) return;
    this.#splitProbing = true;
    try {
      const body: unknown = await this.#client.api.get("/");
      this.splitSupported.set("state", parseSplitCapability(body));
      this.#splitProbed = true;
    } catch (error) {
      // Unknown stays unknown (hidden); the next connect asks again
      console.error("[e2ee] split capability probe failed:", errorName(error));
    } finally {
      this.#splitProbing = false;
    }
  }

  /**
   * One of this account's devices published keys (own private topic).
   * Three cases: our own publication's echo (reconcile only); the install
   * we shared a device with became a separate device (`split_from` names
   * our live id: re-bind at once, since the split unbound the old row from
   * its session, and a "log out other sessions" now would revoke it); or
   * another device appeared, which the toast worker surfaces.
   */
  async #onOwnDeviceCreate(
    deviceId: string,
    splitFrom: string | null,
  ): Promise<void> {
    const userId = this.#client.user?.id;
    if (!userId) return;
    const mine = this.status.get("state")?.device_id ?? null;
    if (this.#ownPublishIds.has(deviceId) || deviceId === mine) {
      await this.#onDeviceCreate(userId);
      return;
    }

    if (splitFrom !== null && splitFrom === mine && !this.#split) {
      // The other install left: this device is no longer shared
      this.#clearDeviceShared(mine);
      this.#clearWasShared(mine);
      this.#requestClaim(mine);
      let report: { listing: unknown[] } | null = null;
      try {
        report = await this.#reconcileDevices(userId);
        // The self reconcile queues a fallback-key rotation; this publishes
        await this.#replenish();
      } catch (error) {
        console.error("[e2ee] own split reconcile failed", error);
      }
      this.#noteOwnDeviceAdded(deviceId, splitFrom, report);
      return;
    }

    let report: { listing: unknown[] } | null = null;
    try {
      report = await this.#reconcileDevices(userId);
    } catch (error) {
      console.error("[e2ee] device-create reconcile failed", error);
    }
    this.#noteOwnDeviceAdded(deviceId, splitFrom, report);
  }

  #noteOwnDeviceAdded(
    deviceId: string,
    splitFrom: string | null,
    report: { listing: unknown[] } | null,
  ): void {
    if (this.ownDeviceAdded.has(deviceId)) return;
    this.ownDeviceAdded.set(deviceId, {
      deviceId,
      splitFrom,
      sessionName: sessionNameOf(report?.listing, deviceId),
      at: Date.now(),
    });
  }

  /** Single-flight: a self reconcile and its caller may both ask. */
  #replenish(): Promise<void> {
    this.#replenishing ??= this.#replenishNow().finally(() => {
      this.#replenishing = null;
    });
    return this.#replenishing;
  }

  async #replenishNow(): Promise<void> {
    const state = this.status.get("state");
    if (!state?.device_id) return;

    const devices = await this.#api<
      { device_id: string; one_time_key_count?: number }[]
    >("GET", `/e2ee/devices/${this.#client.user!.id}`);

    const own = devices.find((d) => d.device_id === state.device_id);
    if (own?.one_time_key_count === undefined) return;

    const payload = await this.#invoke<unknown | null>("e2ee_replenish", {
      serverRemaining: own.one_time_key_count,
    });
    if (payload) {
      await this.#api("PUT", "/e2ee/keys", payload);
      await this.#invoke("e2ee_mark_published");
    }
  }

  /**
   * This device's presence in the server directory, as a THREE-way signal so a
   * genuine revocation during a network blip is not silently read as "still
   * present" (design §8 HIGH-1, folded LOW):
   *   - `"missing"` — the GET succeeded and our device_id is ABSENT (revoked /
   *     deleted while we were dead, design §6.4);
   *   - `"present"` — the GET succeeded and our device_id is listed;
   *   - `"unknown"` — the GET failed (offline / transient) or we have no
   *     device_id yet, so presence is not determinable this cycle.
   * Callers escalate to an MFA'd re-enroll ONLY on `"missing"`. `"unknown"`
   * must never trigger a first-publish (that would 401-loop against a
   * still-present row); it self-heals on the next reconnect, when the device
   * re-challenges and `#onClaimResult` re-evaluates presence — which is what
   * makes the recovery durable.
   */
  async #ownDevicePresence(): Promise<"present" | "missing" | "unknown"> {
    const deviceId = this.status.get("state")?.device_id;
    const userId = this.#client.user?.id;
    if (!deviceId || !userId) return "unknown";
    try {
      const devices = await this.#api<{ device_id: string }[]>(
        "GET",
        `/e2ee/devices/${userId}`,
      );
      return devices.some((d) => d.device_id === deviceId)
        ? "present"
        : "missing";
    } catch (error) {
      console.error("[e2ee] device-presence check failed", error);
      return "unknown";
    }
  }

  /**
   * Fetch a signed device listing and reconcile pins natively. Returns
   * the report — or null when SKIPPED (post-wipe design §2 choke point:
   * every caller — device events, DM-open, call roster, consume-check
   * reconciles — fires without direct user intent, and while
   * unprovisioned/disabled there are no pins to reconcile; a fast-pathed
   * empty report must never touch flag state (rev-2 MAJOR-4 disarm) or
   * burn the open-TTL). `#ensureBootStatus` is side-effect-free for
   * unprovisioned devices (native §1 fast path).
   */
  async #reconcileDevices(
    userId: string,
    transport?: RatelimitTransportOptions,
  ): Promise<{ new_devices: string[]; listing: unknown[] } | null> {
    await this.#ensureBootStatus();
    if (!this.status.get("state")?.enabled) return null;

    const devices = await this.#api<unknown[]>(
      "GET",
      `/e2ee/devices/${userId}`,
      undefined,
      undefined,
      transport,
    );
    const report = await this.#invoke<{
      revoked: string[];
      changed: string[];
      new_devices: string[];
      /**
       * Self reconcile only: our own listing row carries a fallback key
       * this install never minted, twice running (multi-device D6).
       */
      own_device_diverged?: boolean;
      /** Self reconcile only: our listing lacks this build's capability */
      republish_needed?: boolean;
    }>("e2ee_reconcile_devices", { userId, devices });

    if (userId === this.#client.user?.id && report.new_devices.length) {
      this.#selfDevicesUnpinned = true;
    }
    if (
      userId === this.#client.user?.id &&
      report.own_device_diverged === true
    ) {
      this.#raiseDeviceShared("diverged");
    }
    if (userId === this.#client.user?.id && report.republish_needed === true) {
      void this.#replenish().catch((error) =>
        console.warn("[e2ee] republish failed:", errorName(error)),
      );
    }
    // Their capability bits came with this listing
    if (userId !== this.#client.user?.id) this.#refreshPeerEph(userId);

    // Peer new devices: arm (or, when the listing is fully covered,
    // disarm) the bundle prefetch for the next send (§1 / MAJOR-4)
    if (userId !== this.#client.user?.id) {
      if (report.new_devices.length) this.#bundleNeeded.add(userId);
      else this.#bundleNeeded.delete(userId);
    }

    if (
      report.revoked.length ||
      report.changed.length ||
      report.new_devices.length
    ) {
      await this.#refreshMode(userId);
      await this.#syncRecent(userId);
    }

    if (report.new_devices.length) {
      // Late-device downgrade notices (needs-bundle §2): the newly
      // discovered device must learn of any confirmed downgrade. For a
      // peer: their DM conversation (id == user id). For our OWN late
      // device: every confirmed-downgraded conversation (own-device
      // fan-out reaches it). Fire-and-forget — native refuses when
      // nothing is due. Group conversations of a PEER's new device
      // converge on the next group open (groupReconcile's trigger).
      // ALWAYS gated on native downgraded state BEFORE any bundle fetch
      // (diff-review finding 1): a bundle fetch consumes one OTK per
      // device of that user server-side, and the overwhelmingly common
      // case is "no downgrade exists" — never burn keys to be refused.
      void this.#invoke<string[]>("e2ee_downgraded_conversations")
        .then(async (convs) => {
          if (userId === this.#client.user?.id) {
            await Promise.all(
              convs.map((c) => this.#notifyDowngrade(c, [userId])),
            );
          } else if (convs.includes(userId)) {
            await this.#notifyDowngrade(userId, [userId]);
          }
        })
        .catch(() => {});
    }
    // The listing rides out with the report so the call plane can pin from
    // the EXACT bytes this reconcile saw. Re-fetching would open a window
    // where the two calls disagree about what the server said.
    return { ...report, listing: devices };
  }

  /**
   * Reconcile the SIGNED device listings for a set of media-call roster users
   * (slice 6.4) so their MLS leaves become `binding_verified` BEFORE we accept
   * a Welcome / admit a joiner / process their Add — the call-plane analog of
   * `groupReconcile`'s per-member device step. De-duplicated + concurrent;
   * fail-closed PER USER: one we can't fetch (or whose listing doesn't cover a
   * device) stays unverified and its leaf is refused loudly later, never
   * trusted.
   *
   * Reconcile alone can only UPGRADE a curve-only stub or re-affirm an
   * existing pin, so a brand-new unpinned device used to stay
   * UnknownIdentity — which meant two devices that had never exchanged
   * encrypted TEXT could not hold an encrypted call at all. Each roster
   * entry therefore names the specific `deviceIds` the call actually
   * involves, and those get pinned from the same signed listing this
   * reconcile just read. Devices the call did not name are never pinned:
   * the listing is server-supplied and may carry anything.
   *
   * Returns the users for whom a device was newly pinned, so the caller can
   * surface it. Gated on what the native op actually WROTE — never on
   * `new_devices`, which also reports re-presented revoked devices.
   *
   * Throws — AFTER every listing that did arrive has been reconciled and
   * pinned — when any user's listing could not be fetched or reconciled (a
   * 429 past the transport's bounded retries, offline, a 5xx, a native
   * store failure), rethrowing the first cause (typed `E2EERateLimitError`
   * when it was a rate limit). A listing that arrived but does not VERIFY is
   * not a throw: that is a verdict, the device stays unverified, and its
   * leaf is refused loudly later. Both used to be swallowed alike, which
   * left every caller unable to tell "no pin yet, ask again in a window"
   * from "no pin, ever": the admitter went on to spend a claim it could not
   * use, and the drain counted a reconcile that never ran as progress
   * toward giving up on the joiner.
   */
  async reconcileCallRoster(
    roster: { userId: string; deviceIds: string[] }[],
  ): Promise<string[]> {
    const byUser = new Map<string, Set<string>>();
    for (const entry of roster) {
      const devices = byUser.get(entry.userId) ?? new Set<string>();
      for (const id of entry.deviceIds) devices.add(id);
      byUser.set(entry.userId, devices);
    }

    const selfUserId = this.#client.user?.id;
    // Call-plane transport: ONE retry, not the DM plane's three — the admit
    // re-drive and the reconcile tick are the outer ladder, and the active
    // session's disposal signal cuts the wait on hang-up. The listing is not
    // an /mls/ route but the join path waits on it before its first intent,
    // so it rides the same per-request deadline as the delivery-service
    // routes: a listing the server never answers must not hold the joiner's
    // ladder open past `MLS_REQUEST_DEADLINE_MS`.
    const transport: RatelimitTransportOptions = {
      signal: this.#mlsCall?.signal,
      maxRetries: CALL_PLANE_RATELIMIT_RETRIES,
      deadlineMs: MLS_REQUEST_DEADLINE_MS,
    };
    const outcomes = await Promise.all(
      [...byUser].map(
        async ([userId, deviceIds]): Promise<CallRosterOutcome> => {
          let report: { new_devices: string[]; listing: unknown[] } | null;
          try {
            report = await this.#reconcileDevices(userId, transport);
          } catch (error) {
            // No listing, so no pin: the device stays unverified (fail
            // closed) and the caller is told, below.
            return { kind: "unfetched", userId, error };
          }

          // Own devices are pinned only from a self bundle — own-device
          // fan-out reaches every active pin of ours, so a listing pin
          // here would silently widen the audience for every DM we send.
          // (Native refuses this too; both guards are deliberate.)
          if (!report || !selfUserId || userId === selfUserId) {
            return { kind: "settled", userId };
          }

          const targets = [...deviceIds];
          if (!targets.length) return { kind: "settled", userId };

          try {
            const pinned = await this.#invoke<string[]>(
              "e2ee_pin_call_identities",
              {
                selfUserId,
                userId,
                targets,
                devices: report.listing,
              },
            );
            return { kind: pinned.length ? "pinned" : "settled", userId };
          } catch {
            /* unverifiable stays unverified — fail closed; a verdict, not a
               transport failure, so nothing to retry */
            return { kind: "settled", userId };
          }
        },
      ),
    );

    // Pins first, then the throw (`settleCallRosterReconcile`): every
    // listing that arrived is pinned by now, so the caller that retries in
    // the next window never re-earns them.
    const settled = settleCallRosterReconcile(outcomes);
    if (settled.kind === "unfetched") {
      // The count, never the user ids: this line lands in every shell's log.
      console.warn(
        `[e2ee] call roster reconcile: ${settled.unfetchedCount} of ` +
          `${outcomes.length} listing(s) unavailable`,
        settled.error,
      );
      throw settled.error;
    }
    return settled.pinnedUsers;
  }

  /**
   * Fire-and-forget peer device reconcile on DM open (device-lifecycle
   * fixes §1): DMs previously relied on live events alone, so one missed
   * event stranded a peer's new device until an app restart. TTL-guarded
   * so channel-hopping cannot hammer the listing route.
   */
  reconcilePeerOnOpen(userId: string): void {
    if (userId === this.#client.user?.id) return;
    const last = this.#reconciledAt.get(userId) ?? 0;
    if (Date.now() - last < 60_000) return;
    this.#reconciledAt.set(userId, Date.now());
    void this.#reconcileDevices(userId)
      .then((report) => {
        // A skipped (disabled/unprovisioned) reconcile must not burn the
        // TTL — after a same-session restore the FIRST real open has to
        // reconcile immediately (post-wipe design §2).
        if (!report) this.#reconciledAt.delete(userId);
      })
      .catch(() => {
        // Unfetchable listing keeps current pins (fail closed); allow the
        // next open to retry immediately.
        this.#reconciledAt.delete(userId);
      });
  }

  async #onDeviceCreate(userId: string): Promise<void> {
    // Device-list changes are loud — for peers AND for our own account
    // (a new own-device could be an account compromise; A: crypto-2)
    try {
      await this.#reconcileDevices(userId);
    } catch (error) {
      console.error("[e2ee] device-create reconcile failed", error);
    }
  }

  async #onDeviceDelete(userId: string, deviceId: string): Promise<void> {
    try {
      // Post-wipe design §2: our OWN wipe's server-side revoke fans this
      // event straight back at us — handling it while unprovisioned or
      // disabled must be a no-op (the native layer fast-paths too; this
      // also skips the pointless mode/sync work while disabled).
      await this.#ensureBootStatus();
      if (!this.status.get("state")?.enabled) return;

      await this.#invoke("e2ee_device_removed", { userId, deviceId });
      // Before the mode/sync work, so a failure there cannot cost the call
      // its notice
      this.#emitDeviceRevoked(userId, deviceId);
      if (userId !== this.#client.user?.id) this.#refreshPeerEph(userId);
      await this.#refreshMode(userId);
      await this.#syncRecent(userId);
    } catch (error) {
      console.error("[e2ee] device-delete handling failed", error);
    }
  }

  /**
   * Tell the active call session that a device was removed, once native has
   * handled it (a peer's pin is revoked by then): a peer's leaf is removed
   * from the call, and our own device ends the call. Status is read fresh, after the awaits above: a
   * wipe that ran meanwhile has already zeroed it. A delete that lands while
   * this install is mid-restore, mid-split or has a publication pending is
   * not acted on (`classifyDeviceDelete`). Never raises `deviceRemoved`: an
   * own removal here may still be re-enrolled. No call, no sink: a no-op.
   */
  #emitDeviceRevoked(userId: string, deviceId: string): void {
    try {
      const selfId = this.#client.user?.id;
      if (!selfId) return;
      const status = this.status.get("state");
      const verdict = classifyDeviceDelete(
        { userId, deviceId },
        { userId: selfId, deviceId: status?.device_id ?? null },
        {
          echoWindow: !status?.enabled,
          restoreOrSplitOrPublish:
            this.#split !== null ||
            this.#pendingRestoreRepublish !== null ||
            this.publishPending.has("state"),
        },
      );
      if (verdict === "ignore") return;
      this.#mlsSink?.({
        kind: "device_revoked",
        userId,
        deviceId,
        own: verdict === "own",
      });
    } catch (error) {
      console.error("[e2ee] device-revoked hand-off failed", error);
    }
  }

  // ================================================================
  // Receive path: envelope → native decrypt → local store → ack
  // ================================================================

  async #handleEnvelope(envelope: Record<string, unknown>): Promise<void> {
    const state = this.status.get("state");
    if (!state?.enabled || envelope.recipient_device_id !== state.device_id) {
      // Not our device's envelope (another of the account's devices will
      // ack its own copy) — never ack what we cannot decrypt durably
      return;
    }
    // Encrypted traffic from this sender: their DM is not plain (Slice 3)
    this.#markNotPlain(envelope.sender_user_id);

    // Our own id goes as its own argument, the same one every send passes:
    // native records it as the store's owner on first use, so the store
    // knows its owner before the first copy of our own message arrives
    // (without one it holds that copy, unacked: `owner_of_record_unknown`,
    // logged by the queue's catch and re-delivered next connection). Never
    // put it in or read it from `envelope`, which is built from the
    // server's event. With no user loaded it is undefined, which every
    // shell drops as an absent key (native then holds, as above).
    let outcome: DecryptOutcome;
    try {
      outcome = await this.#invoke<DecryptOutcome>("e2ee_decrypt", {
        envelope,
        selfUserId: this.#client.user?.id,
      });
    } catch (error) {
      // Native refused before processing the envelope: the store's owner of
      // record is another account (or its owner records disagree). Raise
      // the same state the connect check does. No ack: nothing was
      // processed, so the envelope stays queued server-side and comes back
      // on a later drain. Rethrown for the queue's catch to log.
      if (
        (error as NativeError)?.type === "mls_store_owned_by_another_account"
      ) {
        this.#raiseStoreOwnedByAnotherAccount();
      }
      throw error;
    }

    // EVERY outcome is durably processed native-side → always ack
    this.#client.events.send({ type: "E2EEAck", ids: [outcome.id] });

    this.#noteResultRemoved(outcome);

    if (outcome.kind === "duplicate") {
      // Nothing shown: no unread, no notification, no reorder
      this.#onSilentOutcome(outcome, envelope.sender_user_id);
      return;
    }

    const conversation = outcome.conversation;
    // A copy from my own device names the peer here, not as its sender
    this.#markNotPlain(conversation);
    const isGroup =
      outcome.kind === "message" && outcome.conversation_kind === "group";

    let target: Channel | undefined;
    let rows: HistoryRow[];
    if (isGroup) {
      // A group conversation may have been ESTABLISHED by this very message
      // (an inbound group_enable). Resolve the group channel and surface it.
      const channel = this.#groupChannel(conversation);
      await this.#refreshGroupMode(conversation);
      rows = await this.#syncRecentConversation(
        conversation,
        channel?.id ?? conversation,
        /* live */ true,
      );
      target = channel ?? this.#groupChannel(conversation);
    } else {
      await this.#refreshMode(conversation);
      // Inject the message and any markers the decrypt recorded (gap,
      // tampered, identity change …) with their canonical native row ids
      ({ channel: target, rows } = await this.#syncRecent(
        conversation,
        /* live */ true,
      ));
    }

    // Encrypted traffic for a group this device holds no record of: native
    // filed it as evidence, so the group's indicator moves to the stronger
    // state. Only for a group this client knows [m3], and from the cached
    // proof alone: listing devices now would tell the server when the
    // rejection happened [wave-1 audit NIT 9].
    if (
      outcome.kind === "undecryptable" &&
      typeof outcome.group_conversation === "string"
    ) {
      const group = this.#groupChannel(outcome.group_conversation);
      if (group) await this.#refreshGroupMode(group.id);
    }

    // Order + unread for the conversation list, once per decrypt (a
    // duplicate returned above): the `incoming` count is not idempotent.
    // Only a real text message bumps. No server ack here; for `own` the
    // sending device already sent it.
    const bump = decryptBump(outcome, rows);
    if (bump && target) {
      try {
        target.noteEncryptedMessage(bump.id, bump.origin, {
          hasAttachments: bump.hasAttachments,
          reopen: bump.reopen,
        });
      } catch (error) {
        console.warn("[e2ee] conversation bump failed:", errorName(error));
      }
    }

    // Slice 3: an incoming text message from the peer of a 1:1 DM gets a
    // delivered receipt, when one may be sent (the gate runs again there)
    if (
      bump?.origin === "incoming" &&
      !isGroup &&
      target?.type === "DirectMessage"
    ) {
      this.#noteIncomingReceipt(conversation, bump.id);
    }
  }

  #groupChannel(conversationId: string): Channel | undefined {
    const channel = this.#client.channels.get(conversationId);
    return channel?.type === "Group" ? channel : undefined;
  }

  // ================================================================
  // Send path — the choke point (see module docs)
  // ================================================================

  async handleDirectMessageSend(
    channel: Channel,
    data: E2EEDataMessageSend,
  ): Promise<Message | null> {
    const peerId = this.#peerOf(channel);
    if (!peerId) {
      if (data.e2eeAttachments?.length) {
        // Prepared encrypted attachments can never ride a plaintext send
        throw new E2EESendError(
          "Encrypted attachments could not be matched to a conversation. Nothing was sent.",
          "native",
        );
      }
      await this.#settleDmFacts(channel);
      this.#refusePlainFallback(channel);
      return null;
    }
    this.#noteEncryptedOnly(channel, peerId);

    // The NATIVE layer is the SOLE authority for plaintext-vs-encrypt — the
    // webview never caches or second-guesses it (a stale cache is the
    // downgrade surface). If the native call FAILS we cannot prove this
    // conversation is plaintext, so we fail CLOSED (throw) rather than fall
    // through to the plaintext path (invariant 1).
    let verdict: SendModeVerdict;
    try {
      verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode", {
        peerUserId: peerId,
      });
    } catch (error) {
      throw new E2EESendError(
        protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
          "Encryption status could not be verified. The message was NOT sent.",
        "native",
      );
    }
    this.#setDmMode(peerId, this.#composerMode(verdict));

    if (verdict.mode === "peer_downgraded") {
      throw new E2EESendError(
        "This contact turned off encryption. Confirm before sending unencrypted.",
        "blocked",
      );
    }

    // Sender-initiated upgrade (slice-3 gate LOW #4): a never-encrypted
    // conversation whose peer ADVERTISES opt-in gets an encryption attempt
    // on this send, instead of staying plaintext until the peer messages
    // first. The advertisement (`User.e2eeEnabled`) is an upgrade trigger
    // ONLY — it can never flip an encrypted conversation back (the native
    // verdict above always wins), and a peer without verified keys leaves
    // the conversation plaintext exactly as before (no pins created, no
    // lock shown). One-time keys are only consumed here, at a real send —
    // never eagerly on DM-open.
    let opportunistic = false;
    // Whether an attempt that finds no usable peer keys may hand the send
    // back to the plaintext path. Never in a direct message the encrypted
    // mark decides: there the attempt's errors stand.
    let mayFallBack = false;
    if (verdict.mode === "plaintext") {
      if (data.e2eeAttachments?.length) {
        // Prepared-encrypted ids with a plaintext verdict means local
        // E2EE state vanished between prepare and send (e.g. a wipe).
        // Never fall through to the plaintext route, never drop silently.
        throw new E2EESendError(
          "The encryption state changed while sending. Nothing was sent.",
          "native",
        );
      }
      await this.#settleDmFacts(channel);
      if (this.#markDecides(channel)) {
        await this.#initiateMarked(channel, data);
      } else {
        if (!(await this.#shouldInitiate(peerId, data))) {
          this.#refusePlainFallback(channel);
          return null;
        }
        mayFallBack = true;
      }
      opportunistic = true;
    }

    if (verdict.mode === "blocked") {
      throw new E2EESendError(
        "The recipient's security identity changed. Review the warning in the conversation before sending.",
        "blocked",
      );
    }

    // ---- encrypt mode: from here on every failure is a hard error ----

    if (data.attachments?.length) {
      // Plaintext-Autumn ids in an encrypt-mode send: the mode flipped
      // after a legacy upload (or a stale caller). The prepared-encrypted
      // path is `e2eeAttachments`; these must not leak into an envelope.
      throw new E2EESendError(
        "Attachments must be re-added to this now-encrypted conversation.",
        "attachments_unsupported",
      );
    }

    const content = data.content ?? "";
    // The server's timer never rides an encrypted message (Slice 2): the
    // options carry the same timer or the send is refused. Here, after the
    // verdict, so it holds when a first send turns encrypted on the way.
    const options = this.#sendOptionsOf(data);
    this.#refuseStrayServerTimer(data, options);
    // A timed message carries no file above 90 MB (native refuses it too)
    const timedRefusal = timedFileRefusal(
      options.ttlS,
      (data.e2eeAttachments ?? []).flatMap(
        (id) => this.#largeSizes.get(id) ?? [],
      ),
    );
    if (timedRefusal) throw new E2EESendRefusedError(timedRefusal);
    const result = await this.#encryptWithBundles(
      peerId,
      content,
      mayFallBack,
      data.e2eeAttachments ?? [],
      options,
    );
    if (!result) {
      // Opportunistic establishment found no usable peer keys (stale or
      // spoofed advertisement) — nothing was pinned, the conversation is
      // genuinely still plaintext. Fall through to the ordinary path,
      // unless an unencrypted send is refused here. Kept for the page, so
      // later first sends with files are not split for this peer. The
      // marks are settled again: the attempt took time.
      this.#noteNoUsableDevice(peerId);
      await this.#settleDmFacts(channel);
      this.#refusePlainFallback(channel);
      return null;
    }

    // Message status: the row is stored, so this chat is encrypted, and it
    // shows no mark until the server took it (C2 rule 8); a retry carries
    // the same mid
    this.#markNotPlain(peerId);
    const unposted = result.mid;
    if (unposted) this.#unpostedMids.set(unposted, true);

    // Direct message text names its chat, so the server records the chat
    // as encrypted once the peer's copy is queued
    const body = withDmMark(result.payload, peerId, channel.id);
    let receipts: unknown[];
    try {
      ({ receipts } = await this.#api<{ receipts: unknown[] }>(
        "POST",
        "/e2ee/messages",
        body,
      ));
      if (unposted) this.#unpostedMids.delete(unposted);
    } catch (error) {
      throw new E2EESendError(
        "The encrypted message could not be delivered. It was NOT sent unencrypted.",
        "delivery_failed",
      );
    }
    if (body.mark_dm !== undefined) this.#noteSendMarked(channel.id);

    // The server accepted the ciphertext: the peer has the message. From
    // here on everything is bookkeeping, so a failure is logged and the
    // send still resolves with the echo (a rejection would make Retry
    // re-encrypt and deliver a second copy).
    let revoked: string[] | undefined;
    return settleDelivered({
      // Local echo with the native store's canonical message id. Attachment
      // metadata arrives with the #syncRecent below (the rows were bound in
      // the native encrypt transaction) — the renderer reads the reactive
      // attachment map, so the echo picks them up without re-injection.
      inject: () =>
        this.#inject(
          channel.id,
          {
            id: result.message_id,
            conversation: peerId,
            direction: "out",
            kind: "text",
            content,
            sender_device_id: null,
            sequence: null,
            detail: null,
            created_at: Math.floor(Date.now() / 1000),
            ...this.#echoExtras(result),
          },
          true,
        ),
      // Bump + own read pointer. Server ack only with a Queued receipt id:
      // the echo id is local-clock, not a server instant. The ack reveals
      // nothing new: the pair is already known to the server.
      noteDelivered: (m, receiptId) =>
        channel.noteEncryptedMessage(m.id, "own", {
          receiptId,
          serverAck: receiptId !== undefined,
        }),
      receipts,
      handleReceipts: async () => {
        revoked = await this.#invoke<string[]>("e2ee_handle_receipts", {
          receipts,
        });
      },
      refreshMode: async () => {
        // opportunistic: the conversation just became sticky-encrypted —
        // flip the composer indicator to the lock. revoked unset: receipt
        // handling failed, so the indicator may be stale.
        if (!revoked || revoked.length || opportunistic) {
          await this.#refreshMode(peerId);
        }
      },
      syncRecent: async () => {
        await this.#syncRecent(peerId);
      },
      // Rev-2 MAJOR-1: a fan-out that reached ZERO live devices would
      // otherwise render as a clean send — the one-message silent-loss
      // window when every device-change event was missed. Surface it and
      // arm the bundle prefetch so the user's resend heals. Injected AFTER
      // the echo so the marker reads under the message it refers to
      // (review MINOR-2). NON-PERSISTED (live session only — design §7).
      // settleDelivered calls this only when every receipt is UnknownDevice.
      markUndelivered: () => {
        this.#bundleNeeded.add(peerId);
        this.#injectLocalMarker(
          channel.id,
          "Not delivered — the recipient's devices changed. Send the message again.",
        );
      },
      log: (step, name) =>
        console.warn(`[e2ee] post-delivery ${step} failed:`, name),
    });
  }

  // ================================================================
  // Group send path (slice 5) — mirrors the DM choke point over the
  // native group surface (send_mode_group / encrypt_group). Audience is
  // the pinned roster (never a server- or webview-supplied list); every
  // encrypt-mode failure THROWS (no silent plaintext fallback).
  // ================================================================

  async handleGroupMessageSend(
    channel: Channel,
    data: E2EEDataMessageSend,
  ): Promise<Message | null> {
    if (channel.type !== "Group") return null;
    const conversationId = channel.id;
    this.#noteEncryptedOnly(channel);

    let verdict: SendModeVerdict;
    try {
      verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode_group", {
        conversationId,
      });
    } catch (error) {
      throw new E2EESendError(
        protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
          "Encryption status could not be verified. The message was NOT sent.",
        "native",
      );
    }

    // A group this device holds no record of is plaintext only when the
    // device listings prove it (`#groupPlaintextProof`) or the user has
    // confirmed it natively. Decided before the indicator is written, so
    // it never flickers through a mode the send does not use.
    const proof =
      verdictMode(verdict) === "group_unconfirmed"
        ? await this.#groupPlaintextProof(channel)
        : null;
    let decision = groupSendDecision(verdict, proof);
    let provenPlain = false;
    if (decision === "plaintext" && proof === "proven") {
      // The proof took network round trips. Re-read the verdict right
      // before handing the send to the plaintext path: a `group_enable`
      // or new evidence that landed meanwhile must win [M6].
      let fresh: SendModeVerdict;
      try {
        fresh = await this.#invoke<SendModeVerdict>("e2ee_send_mode_group", {
          conversationId,
        });
      } catch (error) {
        throw new E2EESendError(
          protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
            "Encryption status could not be verified. The message was NOT sent.",
          "native",
        );
      }
      provenPlain = verdictMode(fresh) === "group_unconfirmed";
      decision = provenPlain ? "plaintext" : groupSendDecision(fresh, null);
    }
    const mode = this.#decisionMode(decision);
    if (mode) this.#setGroupMode(conversationId, mode, provenPlain);
    const gateError = this.#groupGateError(
      decision,
      "Encryption status could not be verified. The message was NOT sent.",
    );
    if (gateError) throw gateError;

    if (decision === "plaintext") {
      if (data.e2eeAttachments?.length) {
        throw new E2EESendError(
          "The encryption state changed while sending. Nothing was sent.",
          "native",
        );
      }
      // Never-encrypted group (proven, confirmed, or no E2EE account
      // here): the ordinary plaintext path, unless an unencrypted send
      // is refused here
      this.#refusePlainFallback(channel);
      return null;
    }

    if (decision === "peer_downgraded") {
      throw new E2EESendError(
        "A member turned off encryption for this group. Confirm before sending unencrypted.",
        "blocked",
      );
    }

    if (decision === "blocked") {
      throw new E2EESendError(
        "A member's security identity changed. Review the warning before sending.",
        "blocked",
      );
    }

    // ---- decision === "encrypt": every failure from here is a hard error ----

    if (data.attachments?.length) {
      throw new E2EESendError(
        "Attachments must be re-added to this now-encrypted group.",
        "attachments_unsupported",
      );
    }

    const content = data.content ?? "";
    // As in the DM path: the server's timer never rides an encrypted message
    const options = this.#sendOptionsOf(data);
    this.#refuseStrayServerTimer(data, options);
    const result = await this.#encryptGroupWithBundles(
      conversationId,
      content,
      data.e2eeAttachments ?? [],
      [...channel.recipientIds.values()],
      options,
    );

    let receipts: unknown[];
    try {
      ({ receipts } = await this.#api<{ receipts: unknown[] }>(
        "POST",
        "/e2ee/messages",
        result.payload,
      ));
    } catch {
      throw new E2EESendError(
        "The encrypted message could not be delivered. It was NOT sent unencrypted.",
        "delivery_failed",
      );
    }

    // Delivered: bookkeeping failures are logged, never a failed send
    // (same reasoning as the DM path).
    return settleDelivered({
      inject: () =>
        this.#inject(
          channel.id,
          {
            id: result.message_id,
            conversation: conversationId,
            direction: "out",
            kind: "text",
            content,
            sender_user_id: this.#client.user!.id,
            sender_device_id: null,
            sequence: null,
            detail: null,
            created_at: Math.floor(Date.now() / 1000),
            ...this.#echoExtras(result),
          },
          true,
        ),
      // Local acknowledge only: this skips the sender's own send-time
      // server ack, which would tie the send to the group channel to the
      // millisecond (the Olm fan-out envelopes do not name the group). It
      // does not prevent that link: recipients' read acks still make it,
      // which is accepted for cross-device read sync (design section 8b).
      noteDelivered: (m, receiptId) =>
        channel.noteEncryptedMessage(m.id, "own", { receiptId }),
      receipts,
      handleReceipts: async () => {
        await this.#invoke<string[]>("e2ee_handle_receipts", { receipts });
      },
      refreshMode: () => this.#refreshGroupMode(conversationId),
      syncRecent: async () => {
        await this.#syncRecentConversation(conversationId, channel.id);
      },
      markUndelivered: () => {
        // group sends show no "Not delivered" marker
      },
      log: (step, name) =>
        console.warn(`[e2ee] post-delivery ${step} failed:`, name),
    });
  }

  /**
   * Encrypt to a group, fetching verified-later bundles only when the
   * native layer demands them (`needs_bundle` for a sessionless member
   * device). All-of-audience-or-nobody: a member that cannot be encrypted
   * to is a hard error, never a partial send.
   *
   * Reconcile-reported devices (restored/new — tombstone design §2, the
   * lifecycle §1 "group analog"): members flagged in `#bundleNeeded`
   * (and self on `#selfDevicesUnpinned`) get their bundle PREFETCHED
   * into the encrypt — `needs_bundle` never fires while any stale
   * pinned device remains, so without this a group fan-out excludes a
   * restored member device forever. Availability-only on fetch failure:
   * the send proceeds on existing pins and the flag stays set.
   */
  async #encryptGroupWithBundles(
    conversationId: string,
    content: string,
    attachmentIds: string[],
    memberIds: string[],
    send: E2EESendOptions,
  ): Promise<EncryptResult> {
    const bundles: KeyBundle[] = [];
    const fetched = new Set<string>();

    // Timed messages are 1:1 only; the core refuses one here as well
    if (send.ttlS !== undefined) {
      throw new E2EESendRefusedError("not_encrypted_dm");
    }
    const withOptions = await this.#sendsWithOptions(send);

    const selfId = this.#client.user!.id;
    const prefetchedMembers: string[] = [];
    let selfPrefetched = false;
    let largeRetried = false;
    for (const id of new Set([selfId, ...memberIds])) {
      const flagged =
        id === selfId ? this.#selfDevicesUnpinned : this.#bundleNeeded.has(id);
      if (!flagged) continue;
      try {
        bundles.push(await this.#api<KeyBundle>("GET", `/e2ee/keys/${id}`));
        fetched.add(id);
        if (id === selfId) selfPrefetched = true;
        else prefetchedMembers.push(id);
      } catch (error) {
        console.warn(
          "[e2ee] group bundle prefetch failed; sending on existing pins",
          error,
        );
      }
    }

    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const args = {
          conversationId,
          selfUserId: selfId,
          bundles,
          content,
          attachments: attachmentIds,
        };
        // Decided before the call: nothing that goes wrong with the new
        // command is ever routed to the old one
        const result = withOptions
          ? await this.#invoke<EncryptResult>("e2ee_encrypt_group_with", {
              ...args,
              options: nativeSendOptions(send),
            })
          : await this.#invoke<EncryptResult>("e2ee_encrypt_group", args);
        // Pins are durable in the native store — stop prefetching. Self
        // clears optimistically (DM parity); member flags go through the
        // MAJOR-4 consume-check: only a reconcile reporting zero
        // remaining new_devices disarms them.
        if (selfPrefetched) this.#selfDevicesUnpinned = false;
        for (const id of prefetchedMembers) {
          void this.#reconcileDevices(id).catch(() => {});
        }
        return result;
      } catch (raw) {
        const native = raw as NativeError;
        if (native.type === "needs_bundle" && native.user_id) {
          if (fetched.has(native.user_id)) throw raw;
          fetched.add(native.user_id);
          const bundle = await this.#api<KeyBundle>(
            "GET",
            `/e2ee/keys/${native.user_id}`,
          );
          bundles.push(bundle);
          continue;
        }
        if (native.type === "peer_identity_changed") {
          await this.#refreshGroupMode(conversationId);
          throw new E2EESendError(
            "A member's security identity changed. Review the warning before sending.",
            "blocked",
          );
        }
        if (native.type === "fan_out_too_large") {
          throw new E2EESendError(
            "This encrypted group is too large to send to (too many member devices).",
            "native",
          );
        }
        const lacking = parseSendError(raw);
        if (lacking) {
          // As for a direct message: every listing read once, one more try
          if (!largeRetried) {
            largeRetried = true;
            for (const id of new Set([selfId, ...memberIds])) {
              await this.#reconcileDevices(id).catch(() => null);
            }
            continue;
          }
          throw new E2EESendRefusedError("recipients_lack_large_files", [
            ...lacking.peerDeviceIds,
            ...lacking.ownDeviceIds,
          ]);
        }
        if (withOptions && isUnknownCommand("e2ee_encrypt_group_with", raw)) {
          throw this.#withCommandUnknown(send);
        }
        if (withOptions) {
          const refusal = sendRefusalOf("e2ee_encrypt_group_with", raw);
          if (refusal) throw new E2EESendRefusedError(refusal);
        }
        throw raw;
      }
    }
    throw new E2EESendError(
      "Could not gather encryption keys for every group member.",
      "native",
    );
  }

  /**
   * Enable end-to-end encryption for a group (design §2.5), or re-send a
   * confirmed enable. The shells gate this on a NATIVE OS dialog listing
   * the whole audience the `group_enable` asserts (ids, count and trust
   * come from native code; `displayNames` only label the lines). `roster`
   * is the member set the user is asserting; for a group native already
   * holds as encrypted it is replaced by native's Active set
   * (`groupEnableRoster`), the only roster such a group accepts.
   *
   * Resolves `"ok"` once the enable is sent, `"declined"` when the user
   * cancelled the dialog and `"busy"` when another growth dialog is open
   * or a decline locked the prompt (nothing was written natively in
   * either case). Every other failure throws its typed native error as
   * before, among them `invalid_argument` with `field` `roster_changed`,
   * `roster_mismatch` or `self_user_id`, and
   * `mls_store_owned_by_another_account`.
   */
  async enableGroupEncryption(
    channel: Channel,
    roster: string[],
  ): Promise<GroupGrowthOutcome> {
    if (channel.type !== "Group") throw new Error("not a group");
    const selfUserId = this.#client.user!.id;

    // The state reads below open the engine (`e2ee_group_state` can
    // create a store); the native enable never does. So read only on a
    // device known to be enabled. Anywhere else the enable goes straight
    // to native, which refuses it with nothing written.
    let enabled = false;
    try {
      await this.#ensureBootStatus();
      enabled = !!this.status.get("state")?.enabled;
    } catch {
      // Unresolved status: native decides.
    }

    let asserted = roster;
    let bundles: KeyBundle[] = [];
    let state: GroupState | null = null;
    if (enabled) {
      try {
        state = await this.groupState(channel.id);
      } catch (error) {
        // No native row yet is a fresh enable; anything else is a failure.
        if ((error as NativeError)?.type !== "group_not_established") {
          throw error;
        }
      }
      asserted = groupEnableRoster(state, roster);
      bundles = await this.groupGrowthBundlePreflight(channel, asserted);
    }
    // Names for every line the dialog may show: the asserted roster, and
    // the native members a re-enable drops ("will stop receiving")
    const displayNames = groupGrowthDisplayNames(
      groupEnableNamedIds(asserted, state),
      (id) => this.#client.users.get(id),
    );
    const fetched = new Set(bundles.map((b) => b.user_id));
    const selfPrefetched = bundles.some((b) => b.user_id === selfUserId);

    for (let attempt = 0; attempt < asserted.length + 2; attempt++) {
      let result: EncryptResult;
      try {
        result = await this.#invoke<EncryptResult>("e2ee_enable_group", {
          conversationId: channel.id,
          roster: asserted,
          selfUserId,
          bundles,
          displayNames,
        });
      } catch (raw) {
        const outcome = groupGrowthOutcomeOf(raw);
        if (outcome) return outcome;
        const native = raw as NativeError;
        // Fallback for a device the preflight missed. A confirmed dialog
        // leaves a native consent record for this exact roster, so the
        // re-invoke does not prompt again.
        if (native.type === "needs_bundle" && native.user_id) {
          if (fetched.has(native.user_id)) throw raw;
          fetched.add(native.user_id);
          bundles.push(
            await this.#api<KeyBundle>("GET", `/e2ee/keys/${native.user_id}`),
          );
          continue;
        }
        throw raw;
      }
      // Pins are durable in the native store: stop prefetching (DM parity)
      if (selfPrefetched) this.#selfDevicesUnpinned = false;
      const reply = await this.#api<{ receipts?: unknown } | undefined>(
        "POST",
        "/e2ee/messages",
        result.payload,
      );
      // Every 2xx reply's receipts reach the core (Slice 3, C3)
      await this.#noteReceipts(reply?.receipts);
      await this.#refreshGroupMode(channel.id);
      await this.#syncRecentConversation(channel.id, channel.id);
      return "ok";
    }
    throw new E2EESendError(
      "Could not gather encryption keys for every group member.",
      "native",
    );
  }

  // group-growth preflight: begin
  /**
   * Bundle preflight for group growth (enable, include), run BEFORE the
   * native confirm so `needs_bundle` rarely fires after the user said yes;
   * the callers' `needs_bundle` re-invoke stays as the fallback. Fetches
   * only for the users `groupGrowthNeedsBundle` names, self always
   * considered (own-device fan-out; on `#selfDevicesUnpinned` without
   * reading state, as native never asks for a self bundle): each fetch
   * spends one of that user's one-time keys. A caller whose send included
   * a self bundle clears `#selfDevicesUnpinned` once native succeeds.
   * Availability-only and never throws: a failed read or fetch leaves that
   * user to the fallback. Not on an un-enabled device (nothing to fan out
   * from, and the state read can open the engine).
   */
  async groupGrowthBundlePreflight(
    channel: Channel,
    userIds: Iterable<string>,
  ): Promise<KeyBundle[]> {
    if (channel.type !== "Group") return [];
    const status = this.status.get("state");
    if (!status?.enabled) return [];
    const selfId = this.#client.user!.id;
    const selfUnpinned = this.#selfDevicesUnpinned;
    const bundles: KeyBundle[] = [];
    for (const userId of new Set([...userIds, selfId])) {
      try {
        const isSelf = userId === selfId;
        const devices =
          isSelf && selfUnpinned
            ? []
            : (await this.conversationState(userId)).devices;
        if (
          groupGrowthNeedsBundle(
            devices,
            isSelf,
            status.device_id,
            selfUnpinned,
          )
        ) {
          bundles.push(
            await this.#api<KeyBundle>("GET", `/e2ee/keys/${userId}`),
          );
        }
      } catch (error) {
        console.warn(
          "[e2ee] group growth preflight skipped a user",
          errorName(error),
        );
      }
    }
    return bundles;
  }
  // group-growth preflight: end

  /** Native group state (roster + sticky state) for the UI. */
  async groupState(conversationId: string): Promise<GroupState> {
    return this.#invoke<GroupState>("e2ee_group_state", { conversationId });
  }

  /**
   * Reconcile a group's displayed member list against the pinned roster —
   * announces displayed-but-unpinned members (loud, never encrypted to)
   * and removes vanished ones (availability-only). Call on channel open and
   * on membership events for encrypted groups.
   *
   * Also reconciles each member's SIGNED device listing so genuine member
   * devices become `binding_verified` — the native layer requires that
   * before honoring a member's roster-mutation / downgrade control message
   * (final-audit CRITICAL-2 gate). Without this step a real member's roster
   * change is deferred (fail-closed) until we've verified them.
   */
  async groupReconcile(channel: Channel): Promise<void> {
    if (channel.type !== "Group") return;
    // Post-wipe design §2 (verify-pass HIGH): this fires on every group
    // OPEN with no other gate, and the group_not_established catch below
    // silently swallows the evidence — on an unprovisioned device the
    // invoke was a silent store-creating open (native now fast-paths it
    // too; belt and braces).
    await this.#ensureBootStatus();
    if (!this.status.get("state")?.enabled) return;
    try {
      const displayed = [...channel.recipientIds.values()];
      await this.#invoke("e2ee_group_reconcile", {
        conversationId: channel.id,
        displayed,
        selfUserId: this.#client.user!.id,
      });

      // Check every member's device identities against their signed
      // listing (self included, so our OWN other devices' roster/downgrade
      // controls also carry authority). The signature proves each device's
      // keys are self-consistent; it does not prove who owns the device.
      const reports = await Promise.all(
        displayed.map((id) =>
          this.#reconcileDevices(id).catch(() => null as null),
        ),
      );

      // Late-device downgrade notices for the GROUP (needs-bundle §2):
      // one notify carrying bundles for every member that reported new
      // devices — gated on native downgraded state BEFORE any
      // OTK-consuming bundle fetch (diff-review finding 1).
      const newDeviceUsers = displayed.filter(
        (_, i) => reports[i]?.new_devices.length,
      );
      if (newDeviceUsers.length) {
        void this.#invoke<string[]>("e2ee_downgraded_conversations")
          .then((convs) => {
            if (convs.includes(channel.id)) {
              return this.#notifyDowngrade(channel.id, newDeviceUsers);
            }
          })
          .catch(() => {});
      }

      await this.#syncRecentConversation(channel.id, channel.id);
    } catch (error) {
      // A non-established group throws group_not_established — expected for
      // plaintext groups; ignore.
      const native = error as NativeError;
      if (native.type !== "group_not_established") {
        console.error("[e2ee] group reconcile failed", error);
      }
    }
  }

  // ================================================================
  // Encrypted-group include (chat windows, plan D6): add a friend to an
  // ENCRYPTED group and include them in its encryption. The caller runs
  // the pinned order: preflight, server add, wait until the LOCAL member
  // list shows them, then addGroupMemberEncrypted. The pure decisions
  // (caps, bundle and receipt checks, terminal errors) are in
  // groupInclude.ts.
  // ================================================================

  /**
   * Whether `userId` can be included in `channel`'s encryption, decided
   * BEFORE anyone is added server-side. Never throws: every failure is a
   * refusal, and a refusal means nobody may be added. The bundle is fetched
   * LAST because the fetch consumes the user's one-time keys, so a Retry
   * calls this again for a fresh one.
   */
  async groupIncludePreflight(
    channel: Channel,
    userId: string,
  ): Promise<GroupIncludePreflight> {
    const refuse = (
      reason: Extract<GroupIncludePreflight, { kind: "refuse" }>["reason"],
    ): GroupIncludePreflight => ({ kind: "refuse", reason });

    try {
      await this.#ensureBootStatus();
    } catch {
      return refuse("not_ready");
    }

    try {
      // The modal's selfReady test: enabled + published with a device id,
      // on a store and device that belong to this account.
      const status = this.status.get("state");
      if (
        !status?.enabled ||
        !status.published ||
        !status.device_id ||
        this.storeOwnedByAnotherAccount.has("state") ||
        this.deviceOwnedElsewhere.has("state")
      ) {
        return refuse("not_ready");
      }

      const selfId = this.#client.user?.id;
      if (!selfId || !userId || userId === selfId) return refuse("unavailable");
      if (channel.type !== "Group") return refuse("not_encrypted");

      // A thrown read is a native/IPC failure, not a verdict, so it refuses
      // as unavailable. The one exception is group_not_established: no
      // group row on this device means the group is not encrypted here.
      let state: GroupState;
      try {
        state = await this.groupState(channel.id);
      } catch (error) {
        return refuse(
          (error as NativeError | null)?.type === "group_not_established"
            ? "not_encrypted"
            : "unavailable",
        );
      }
      if (!groupStateIncludable(state)) return refuse("not_encrypted");

      // The exact native verdict, not the cached one: "blocked" (a changed
      // identity) and "peer_downgraded" refuse as well. Native
      // add_group_member has no peer-downgrade guard of its own.
      let mode: Awaited<ReturnType<E2EEBridge["sendModeNowFor"]>>;
      try {
        mode = await this.sendModeNowFor(channel);
      } catch {
        return refuse("unavailable");
      }
      if (mode !== "encrypt") return refuse("not_encrypted");

      if (includeOverMemberCap(state.members, userId)) {
        return refuse("too_many");
      }

      // Per-member native state: the new member's pinned identity, then the
      // active devices of every counted member for the envelope estimate.
      let memberDevices: number[];
      try {
        const target = await this.conversationState(userId);
        if (hasIdentityChanged(target.devices)) return refuse("not_encrypted");
        memberDevices = await Promise.all(
          includeCountedMembers(state.members, userId).map(async (id) =>
            activeDeviceCount((await this.conversationState(id)).devices),
          ),
        );
      } catch {
        return refuse("unavailable");
      }
      // Refuse before the fetch when the existing members alone are over:
      // no one-time keys are spent on an include that cannot fit.
      if (includeOverEnvelopeCap(includeEnvelopeEstimate(memberDevices, 0))) {
        return refuse("too_many");
      }

      let fetched: unknown;
      try {
        fetched = await this.#api<unknown>("GET", `/e2ee/keys/${userId}`);
      } catch (error) {
        return refuse(classifyBundleFetchError(error));
      }
      const verdict = classifyIncludeBundle(fetched, userId);
      if (verdict !== "ok") return refuse(verdict);
      const bundle = fetched as KeyBundle;

      if (
        includeOverEnvelopeCap(
          includeEnvelopeEstimate(memberDevices, bundle.devices.length),
        )
      ) {
        return refuse("too_many");
      }
      return { kind: "ok", bundle };
    } catch (error) {
      console.error("[e2ee] group include preflight failed", errorName(error));
      return refuse("unavailable");
    }
  }

  /**
   * Include `userId` in `channel`'s encryption (steps 3b and 4 of the
   * pinned order). They must already be a member server-side AND in the
   * local member list. `bundle` comes from `groupIncludePreflight`, fresh
   * for every attempt.
   *
   * The native shell confirms the include in an OS dialog the webview
   * cannot draw or answer. Resolves `"ok"` once the include was delivered,
   * `"declined"` when the user pressed Cancel there and `"busy"` when
   * another growth dialog is open or this group's prompt is locked after a
   * decline: in both of those nothing was pinned, marked or sent (a first
   * include leaves the member announced) and a Retry prompts again. Every
   * other failure throws;
   * `isTerminalIncludeError` (groupInclude.ts) tells the failures a Retry
   * cannot fix, and the wrapped native errors keep their `type` for it.
   */
  async addGroupMemberEncrypted(
    channel: Channel,
    userId: string,
    bundle: KeyBundle,
  ): Promise<GroupGrowthOutcome> {
    if (channel.type !== "Group") throw new Error("not a group");
    if (!channel.recipientIds.has(userId)) {
      throw new Error("not in the local member list yet");
    }
    const conversationId = channel.id;
    const selfId = this.#client.user!.id;
    if (userId === selfId) throw new Error("cannot include self");

    // One include per (group, member) at a time. A second one (a modal
    // re-created mid-commit, a repeated confirm) would reconcile and add
    // alongside the first: two group_enable fan-outs and two markers, from
    // rosters read at different moments. It is refused here, before
    // anything is awaited, with an error that is not terminal; the first
    // one's outcome stands. Released on every path.
    const release = claimIncludeFlight(
      this.#includeInFlight,
      conversationId,
      userId,
    );
    try {
      // Native sends THIS device's pinned roster, which refreshes only on
      // group open and may be days old: a member removed since would be
      // re-added on every device. The reconcile that guards the add runs in
      // the loop below, right before it. This early one fails fast before
      // the self bundle prefetch spends one of our one-time keys, and lets
      // the first send-mode check judge the live roster (a stale member's
      // changed identity would otherwise read as "blocked"). It is
      // idempotent: a repeat adds no markers.
      await this.#invoke("e2ee_group_reconcile", {
        conversationId,
        displayed: [...channel.recipientIds.values()],
        selfUserId: selfId,
      });

      // Bundles for the rest of the audience go in BEFORE the attempt loop:
      // a needs_bundle after the user confirmed the native dialog means a
      // re-invoke, which can prompt again. The audience is the roster the
      // add sends, this device's Active members after the reconcile above;
      // the new member's bundle is the caller's. Self is added by the
      // preflight (own devices pin only from a self bundle). A failed read
      // leaves the members to the needs_bundle loop below.
      let audience: string[] = [];
      try {
        audience = (await this.groupState(conversationId)).members
          .filter((m) => m.status === "active" && m.user_id !== userId)
          .map((m) => m.user_id);
      } catch (error) {
        console.warn(
          "[e2ee] include preflight could not read the roster",
          errorName(error),
        );
      }
      const preflight = await this.groupGrowthBundlePreflight(
        channel,
        audience,
      );
      const bundles: KeyBundle[] = [bundle, ...preflight];
      const fetched = new Set<string>([
        userId,
        ...preflight.map((b) => b.user_id),
      ]);
      const selfPrefetched = preflight.some((b) => b.user_id === selfId);

      let result: EncryptResult | undefined;
      for (
        let attempt = 0;
        attempt < channel.recipientIds.size + 2;
        attempt++
      ) {
        // The exact native verdict again, right before the invoke: a
        // downgrade or identity change since the preflight stops here.
        if ((await this.sendModeNowFor(channel)) !== "encrypt") {
          throw new E2EESendError(
            "This group's encryption state changed. Nobody was included.",
            "blocked",
          );
        }
        // The awaits above (bundle fetches, the send-mode check) leave room
        // for a member to be removed, and the add sends the full roster that
        // receivers replace theirs with. Re-check and reconcile against the
        // live list NOW, with nothing awaited between this and the add, so
        // the roster it sends is the one on screen. Errors throw. Reconcile
        // only removes or announces, so the verdict above cannot worsen.
        // The add itself waits on the native confirm dialog, and native
        // takes no displayed list (plan D7): a member removed while that
        // dialog is open is still in the roster it sends if the user
        // confirms, until the next reconcile. That gap is the accepted one.
        if (!channel.recipientIds.has(userId)) {
          throw new Error("no longer in the local member list");
        }
        const displayed = [...channel.recipientIds.values()];
        const displayNames = groupGrowthDisplayNames(displayed, (id) =>
          this.#client.users.get(id),
        );
        await this.#invoke("e2ee_group_reconcile", {
          conversationId,
          displayed,
          selfUserId: selfId,
        });
        try {
          result = await this.#invoke<EncryptResult>("e2ee_add_group_member", {
            conversationId,
            userId,
            selfUserId: selfId,
            bundles,
            displayNames,
          });
          break;
        } catch (raw) {
          // Cancel in the native dialog, or another growth dialog holds it
          // (or this group's prompt is locked after a decline). Nothing was
          // pinned, marked or sent: a silent outcome, not an error.
          const outcome = groupGrowthOutcomeOf(raw);
          if (outcome) return outcome;
          const native = raw as NativeError;
          if (native.type === "needs_bundle" && native.user_id) {
            if (fetched.has(native.user_id)) throw raw;
            fetched.add(native.user_id);
            bundles.push(
              await this.#api<KeyBundle>("GET", `/e2ee/keys/${native.user_id}`),
            );
            continue;
          }
          if (native.type === "fan_out_too_large") {
            throw Object.assign(
              new E2EESendError(
                "This encrypted group is too large to include another member (too many members or devices).",
                "native",
              ),
              { type: native.type },
            );
          }
          if (native.type === "peer_identity_changed") {
            await this.#refreshGroupMode(conversationId);
            throw Object.assign(
              new E2EESendError(
                "A security identity changed. Review the warning before including anyone.",
                "blocked",
              ),
              { type: native.type },
            );
          }
          if (native.type === "no_usable_devices") {
            throw Object.assign(
              new E2EESendError(
                "No trusted device of this person can receive encrypted messages.",
                "no_devices",
              ),
              { type: native.type },
            );
          }
          throw raw;
        }
      }
      if (!result) {
        throw new E2EESendError(
          "Could not gather encryption keys for every group member.",
          "native",
        );
      }
      // Pins are durable in the native store: stop prefetching (DM parity)
      if (selfPrefetched) this.#selfDevicesUnpinned = false;

      const response = await this.#api<{ receipts?: unknown } | undefined>(
        "POST",
        "/e2ee/messages",
        result.payload,
      );
      const receipts = response?.receipts;

      // Delivered. A throw from here on would offer a Retry that sends a
      // second group_enable and a duplicate marker, so bookkeeping failures
      // are logged by name only, as the group send path settles them.
      const log = (step: string, error: unknown) =>
        console.warn(
          `[e2ee] include post-delivery ${step} failed:`,
          errorName(error),
        );
      try {
        await this.#invoke<string[]>("e2ee_handle_receipts", { receipts });
      } catch (error) {
        log("receipts", error);
      }
      await this.#refreshGroupMode(conversationId);
      try {
        await this.#syncRecentConversation(conversationId, channel.id);
      } catch (error) {
        log("sync", error);
      }

      // The one exception: none of the new member's devices took the
      // envelope, so they are active in our roster but never received the
      // group. Only a Retry can include them.
      if (newMemberUndelivered(receipts, userId)) {
        throw new E2EESendError(
          "The encryption update reached none of the new member's devices.",
          "delivery_failed",
        );
      }
      return "ok";
    } finally {
      release();
    }
  }

  /**
   * The safety number for a peer device (design §3) — digits + verification
   * flags only; key bytes never cross the IPC.
   */
  async safetyNumber(
    peerUserId: string,
    deviceId: string,
  ): Promise<SafetyNumber> {
    return this.#invoke<SafetyNumber>("e2ee_safety_number", {
      selfUserId: this.#client.user!.id,
      peerUserId,
      deviceId,
    });
  }

  /**
   * Mark a peer device user-verified after an in-person comparison. The
   * shells gate this on a NATIVE dialog showing the safety number for
   * exactly that device. Resolves `"ok"` once marked, or the
   * `IdentityConfirmOutcome` answer the dialog gave (nothing written);
   * every other failure throws its typed native error.
   */
  async markVerified(
    peerUserId: string,
    deviceId: string,
  ): Promise<IdentityConfirmOutcome> {
    try {
      await this.#invoke(
        "e2ee_mark_verified",
        this.#identityConfirmArgs(peerUserId, deviceId),
      );
    } catch (error) {
      const outcome = identityConfirmOutcomeOf(error);
      if (outcome) return outcome;
      throw error;
    }
    await this.#syncRecent(peerUserId);
    return "ok";
  }

  /**
   * Args for the native identity confirms: `selfUserId` for the safety
   * number, and the peer's `username#discriminator` (the growth dialog's
   * label) as `displayName`. A label only: native code sanitizes it, and
   * the ids and digits the dialog shows come from native state.
   */
  #identityConfirmArgs(
    peerUserId: string,
    deviceId: string,
  ): Record<string, unknown> {
    const displayName = groupGrowthDisplayNames([peerUserId], (id) =>
      this.#client.users.get(id),
    )[peerUserId];
    return {
      peerUserId,
      deviceId,
      selfUserId: this.#client.user!.id,
      ...(displayName ? { displayName } : {}),
    };
  }

  /**
   * Explicitly downgrade a conversation (DM or group) to plaintext (design
   * §5.2). The native layer shows a BLOCKING OS confirmation; declining
   * rejects with the typed `declined` error. On success the downgrade
   * control message fans out and the sticky state clears.
   */
  async downgradeConversation(channel: Channel): Promise<void> {
    this.#refusePlaintextExit(channel);
    const conversationId =
      channel.type === "Group" ? channel.id : this.#peerOf(channel);
    if (!conversationId) return;

    // Audience for the preflight — DM peer, or the NATIVE pinned roster
    // (needs-bundle §1: displayed recipients can diverge from the actual
    // fan-out audience and would defeat the preflight).
    let audience: string[] = [conversationId];
    if (channel.type === "Group") {
      try {
        audience = (await this.groupState(conversationId)).members
          .filter((m) => m.status === "active")
          .map((m) => m.user_id);
      } catch {
        audience = [...channel.recipientIds.values()];
      }
    }

    // Preflight (needs-bundle §1): a post-restore device has pins without
    // sessions; without the bundle the encrypt aborts AFTER the native
    // confirm and the retry re-prompts. Fetch up front so the common case
    // shows ONE dialog.
    const bundles = await this.#downgradeBundlePreflight(audience);
    const fetched = new Set(bundles.map((b) => b.user_id));

    let result: EncryptResult | undefined;
    for (let attempt = 0; attempt < audience.length + 2; attempt++) {
      try {
        result = await this.#invoke<EncryptResult>("e2ee_downgrade", {
          conversationId,
          selfUserId: this.#client.user!.id,
          bundles,
        });
        break;
      } catch (raw) {
        const native = raw as NativeError;
        if (native.type === "declined") return; // user cancelled the OS dialog
        // Race backstop: a device appeared between preflight and invoke,
        // or a preflight fetch failed. The re-invoke re-shows the native
        // confirm — accepted residual (the consent dialog stays on every
        // state-changing call; weakening it for retries is rejected).
        if (
          native.type === "needs_bundle" &&
          native.user_id &&
          !fetched.has(native.user_id)
        ) {
          fetched.add(native.user_id);
          bundles.push(
            await this.#api<KeyBundle>("GET", `/e2ee/keys/${native.user_id}`),
          );
          continue;
        }
        throw raw;
      }
    }
    if (!result) {
      throw new E2EESendError(
        "Could not gather encryption keys to deliver the downgrade notice.",
        "native",
      );
    }
    // The person chose plain text here (the native confirmation): recorded
    // before anything else goes out, so the next plain send is not refused
    // for the chat's encrypted mark
    this.#notePlainChosen(conversationId, true);
    if (channel.type !== "Group") {
      this.#storedPlainChoices((ids) => [...ids, conversationId]);
    }

    try {
      const reply = await this.#api<{ receipts?: unknown } | undefined>(
        "POST",
        "/e2ee/messages",
        result.payload,
      );
      // Every 2xx reply's receipts reach the core (Slice 3, C3)
      await this.#noteReceipts(reply?.receipts);
      await this.#invoke("e2ee_mark_downgrade_delivered", { conversationId });
    } catch {
      // Receipts unconfirmed — the pending-downgrade flag stays set and is
      // retried on next connect (#onReady). Surface nothing destructive.
      console.warn("[e2ee] downgrade notice delivery unconfirmed");
    }

    if (channel.type === "Group") await this.#refreshGroupMode(conversationId);
    else await this.#refreshMode(conversationId);
    await this.#syncRecentConversation(conversationId, channel.id);
  }

  /**
   * Preflight for the downgrade paths (needs-bundle §1): bundles for every
   * audience user (self included — own-device fan-out) that has an
   * Active-status device lacking an active session, EXCLUDING the local
   * device (it never needs a self-session and would trigger needless
   * fetches). Availability-only: a failed query/fetch leaves that user to
   * the retry backstop.
   */
  async #downgradeBundlePreflight(audience: string[]): Promise<KeyBundle[]> {
    const selfId = this.#client.user!.id;
    const localDevice = this.status.get("state")?.device_id;
    const bundles: KeyBundle[] = [];
    for (const userId of new Set([...audience, selfId])) {
      try {
        const state = await this.conversationState(userId);
        const needs = state.devices.some(
          (d) =>
            d.status === "active" &&
            !d.has_active_session &&
            !(userId === selfId && d.device_id === localDevice),
        );
        if (needs) {
          bundles.push(
            await this.#api<KeyBundle>("GET", `/e2ee/keys/${userId}`),
          );
        }
      } catch (error) {
        console.warn("[e2ee] downgrade preflight skipped a user", error);
      }
    }
    return bundles;
  }

  /**
   * Late-device downgrade notify (needs-bundle §2), fire-and-forget from
   * the reconcile path when NEW devices are reported. Native is the sole
   * authority on whether a notice is due — the typed refusals
   * (not_downgraded / already_notified) are the common case and stay
   * silent. The reported users' bundles are fetched UP FRONT: a late
   * device is discovered-but-unpinned, so without its bundle the fan-out
   * cannot reach it (needs_bundle never fires for unpinned devices).
   */
  async #notifyDowngrade(
    conversationId: string,
    bundleUsers: string[],
  ): Promise<void> {
    try {
      const bundles: KeyBundle[] = [];
      for (const user of new Set(bundleUsers)) {
        try {
          bundles.push(await this.#api<KeyBundle>("GET", `/e2ee/keys/${user}`));
        } catch {
          /* availability-only: the notify proceeds on existing pins */
        }
      }
      const fetched = new Set(bundles.map((b) => b.user_id));
      // Bound like the audited group-encrypt loop (8, fetched-set-guarded)
      // — a flat 3 cannot converge for groups with several sessionless
      // members (diff-review finding 2).
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const result = await this.#invoke<EncryptResult>(
            "e2ee_notify_downgrade",
            {
              conversationId,
              selfUserId: this.#client.user!.id,
              bundles,
            },
          );
          const { receipts } = await this.#api<{ receipts: unknown[] }>(
            "POST",
            "/e2ee/messages",
            result.payload,
          );
          await this.#invoke("e2ee_handle_receipts", { receipts });
          return;
        } catch (raw) {
          const native = raw as NativeError & { field?: string };
          // The TYPED refusals — nothing due, by design. Other
          // invalid_arguments are real failures and must not be masked
          // (diff-review finding 4).
          if (
            native.type === "invalid_argument" &&
            (native.field === "not_downgraded" ||
              native.field === "already_notified")
          ) {
            return;
          }
          if (
            native.type === "needs_bundle" &&
            native.user_id &&
            !fetched.has(native.user_id)
          ) {
            fetched.add(native.user_id);
            bundles.push(
              await this.#api<KeyBundle>("GET", `/e2ee/keys/${native.user_id}`),
            );
            continue;
          }
          throw raw;
        }
      }
    } catch (error) {
      console.warn("[e2ee] downgrade notify failed", error);
    }
  }

  /**
   * Resolve a peer's downgrade prompt (design §5.2) — the local user action
   * that gates the plaintext direction on the receiving side. `accept`
   * opens plaintext; declining keeps the conversation encrypted.
   */
  async confirmPeerDowngrade(channel: Channel, accept: boolean): Promise<void> {
    // Declining keeps the conversation encrypted and is always allowed
    if (accept) this.#refusePlaintextExit(channel);
    const conversationId =
      channel.type === "Group" ? channel.id : this.#peerOf(channel);
    if (!conversationId) return;
    await this.#invoke("e2ee_confirm_peer_downgrade", {
      conversationId,
      accept,
    });
    // Accepting is the person choosing plain text for this chat
    if (accept) this.#notePlainChosen(conversationId, true);
    if (accept && channel.type !== "Group") {
      this.#storedPlainChoices((ids) => [...ids, conversationId]);
    }
    if (channel.type === "Group") await this.#refreshGroupMode(conversationId);
    else await this.#refreshMode(conversationId);
  }

  /**
   * Composer-facing mode string. `peer_downgraded` is DISTINCT from
   * `blocked` (identity change): they clear through different flows —
   * identity acceptance vs `confirmPeerDowngrade` — and collapsing them
   * routed the peer-downgrade prompt to the (empty) identity modal, a
   * send dead-end on the receiving side (gate sitting bug 5).
   */
  #composerMode(verdict: SendModeVerdict): ComposerE2EEMode {
    if (verdict.mode === "encrypt") return "encrypt";
    if (verdict.mode === "plaintext") return "plaintext";
    if (verdict.mode === "peer_downgraded") return "peer_downgraded";
    // A group with no local record is never "plaintext" from the verdict
    // alone; only a proof (send paths) or the native ack makes it so.
    if (
      verdict.mode === "group_unconfirmed" ||
      verdict.mode === "group_unestablished"
    ) {
      return "unconfirmed";
    }
    return "blocked";
  }

  /** Composer mode for a group send decision; null for `"invalid"`. */
  #decisionMode(decision: GroupSendDecision): ComposerE2EEMode | null {
    switch (decision) {
      case "plaintext":
      case "encrypt":
      case "blocked":
      case "peer_downgraded":
        return decision;
      case "confirm_unconfirmed":
      case "confirm_unestablished":
        return "unconfirmed";
      case "invalid":
        return null;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  }

  /**
   * The send-path error for a group decision that must not send: the two
   * confirm decisions (the composer routes their kinds to the confirm
   * modal) and `"invalid"` (a verdict this build cannot read is never
   * plaintext). Null for every other decision.
   */
  #groupGateError(
    decision: GroupSendDecision,
    invalidMessage: string,
  ): E2EESendError | null {
    if (decision === "confirm_unconfirmed") {
      return new E2EESendError(GROUP_UNCONFIRMED_COPY, "group_unconfirmed");
    }
    if (decision === "confirm_unestablished") {
      return new E2EESendError(GROUP_UNESTABLISHED_COPY, "group_unestablished");
    }
    if (decision === "invalid") {
      return new E2EESendError(invalidMessage, "native");
    }
    return null;
  }

  /**
   * Write a group's indicator mode. `provenPlain` marks a "plaintext" that
   * rests on a device-listing proof (not on a native `plaintext` verdict).
   * Every write except a held one (`keepHold`) ends the group's hold.
   */
  #setGroupMode(
    conversationId: string,
    mode: ComposerE2EEMode,
    provenPlain: boolean,
    keepHold = false,
  ): void {
    if (mode === "plaintext" && provenPlain) {
      this.#provenPlain.add(conversationId);
    } else {
      this.#provenPlain.delete(conversationId);
    }
    if (!keepHold) this.#heldPlain.delete(conversationId);
    this.sendModes.set(conversationId, mode);
  }

  /**
   * Write a group's indicator mode WITHOUT listing anything: a rowless
   * group whose proof still stands in the cache stays "plaintext", so a
   * passive refresh never undoes a fresh proof; so does a held one (see
   * `#heldPlain`); otherwise the verdict's own mode. Display and
   * server-action gating only: every send re-proves and re-reads the
   * verdict.
   */
  #writeGroupModeCached(
    conversationId: string,
    channel: Channel | undefined,
    verdict: SendModeVerdict,
  ): void {
    if (channel && verdictMode(verdict) === "group_unconfirmed") {
      if (this.#cachedGroupProof(channel) === "proven") {
        this.#setGroupMode(conversationId, "plaintext", true);
        return;
      }
      if (this.#plainHeld(conversationId, channel)) {
        this.#setGroupMode(conversationId, "plaintext", true, true);
        return;
      }
    }
    this.#setGroupMode(conversationId, this.#composerMode(verdict), false);
  }

  /**
   * Whether a held "plaintext" still holds: before the deadline, still
   * shown, and missing cache entries are the ONLY gap. An advertised
   * member, a cached device, a group too large to list or no device id
   * is evidence, and no hold survives it.
   */
  #plainHeld(conversationId: string, channel: Channel): boolean {
    if (!this.#heldPlain.has(conversationId)) return false;
    const input = this.#proofInput(channel);
    const holds =
      input !== null &&
      Date.now() < this.#holdUntil &&
      this.sendModes.get(conversationId) === "plaintext" &&
      "fetch" in
        planProof({
          ...input,
          now: Date.now(),
          windowBudget: Number.MAX_SAFE_INTEGER,
        });
    if (!holds) this.#heldPlain.delete(conversationId);
    return holds;
  }

  /**
   * Re-read a group's mode into the indicator cache. `probe` runs the
   * device-listing proof (composer priming only); every other caller uses
   * the cached proof, so server-driven events never trigger listings.
   */
  async #refreshGroupMode(
    conversationId: string,
    probe = false,
  ): Promise<void> {
    try {
      const channel = this.#groupChannel(conversationId);
      if (probe && channel) {
        const mode = await this.sendModeNowFor(channel, { proof: true });
        // Not `status.claimed`: that flag carries the previous connection's
        // claim until this one's lands, which is the window that matters.
        if (mode === "unconfirmed") this.#reprobeOnClaim.add(conversationId);
        return;
      }
      const verdict = await this.#invoke<SendModeVerdict>(
        "e2ee_send_mode_group",
        { conversationId },
      );
      this.#writeGroupModeCached(conversationId, channel, verdict);
    } catch {
      /* leave the last known mode */
    }
  }

  /**
   * Populate the group send-mode cache for the composer (idempotent). Unlike
   * groupReconcile this works for a never-encrypted group too, so the
   * "Encrypt this group" affordance can appear. Runs the plaintext proof
   * for a group this device holds no record of.
   */
  primeGroupMode(conversationId: string): Promise<void> {
    return this.#refreshGroupMode(conversationId, true);
  }

  // ================================================================
  // Group plaintext proof (rowless groups)
  //
  // A device with no record of a group (new device, wiped store, missed
  // `group_enable`) cannot tell "never encrypted" from "encrypted by every
  // other member". Native says `group_unconfirmed`; the send may go
  // plaintext without asking ONLY if the server's device listings show no
  // other member with an E2EE device and none of our own other devices.
  //
  // Threat model: this protects against an honest server combined with
  // client state loss. A malicious server can still pass the proof for a
  // fresh device (empty listings plus a withheld `group_enable`); only
  // local pinned state resists that, and a fresh device has none.
  // Server-sourced signals here only ever SKIP a prompt: they never touch
  // an existing conversation row, and a row's verdict always wins.
  // ================================================================

  /**
   * Prove a rowless group unencrypted, or not. Listings go through
   * `#fetchRatelimited` with no retries and a 5 s deadline [M5], at most
   * `PROBE_WINDOW_CAP` per window and never a partial batch (`planProof`).
   * Any failure (429, 401, 404, timeout, a malformed listing) is
   * `not_proven` and caches nothing. Never throws.
   */
  async #groupPlaintextProof(channel: Channel): Promise<PlaintextProof> {
    try {
      // Peer listings are refused until this connection's device claim is
      // accepted; a refusal would read as not proven and prompt the user
      // for a group that would pass. Wait for the claim (bounded, once per
      // connection); without it, decide from the cache alone, listing
      // nothing. No wait while E2EE is off or the device is unpublished.
      const state = this.status.get("state");
      if (
        state?.enabled &&
        state.published &&
        state.device_id &&
        !this.#claimLanded()
      ) {
        await this.#awaitClaim();
        // Re-read through a call: the claim result lands during the await
        if (!this.#claimLanded()) return this.#cachedGroupProof(channel);
      }

      const input = this.#proofInput(channel);
      if (!input) return "not_proven";
      const now = Date.now();
      const plan = planProof({
        ...input,
        now,
        windowBudget: this.#proofBudget(now),
      });
      if ("decided" in plan) return plan.decided;

      await Promise.all(
        plan.fetch.map((userId) =>
          this.#proofListing(userId, input.selfId, input.selfDeviceId),
        ),
      );
      // Decide from the cache alone: a listing that failed, or that an
      // invalidation overtook, left no entry and so cannot prove anything.
      return this.#cachedGroupProof(channel);
    } catch {
      return "not_proven";
    }
  }

  /** The proof decided from cached listings only; never lists anything. */
  #cachedGroupProof(channel: Channel): PlaintextProof {
    const input = this.#proofInput(channel);
    if (!input) return "not_proven";
    const plan = planProof({ ...input, now: Date.now(), windowBudget: 0 });
    return "decided" in plan ? plan.decided : "not_proven";
  }

  /**
   * `planProof` inputs for a group. `advertised` is the members whose
   * cached profile says they opted into E2EE: one is enough to need
   * the prompt, with no listing spent.
   */
  #proofInput(channel: Channel): {
    selfId: string;
    selfDeviceId: string | null;
    otherIds: string[];
    advertised: Set<string>;
    cache: ReadonlyMap<string, ProofCacheEntry>;
  } | null {
    const selfId = this.#client.user?.id;
    if (!selfId || channel.type !== "Group") return null;
    const otherIds = [...channel.recipientIds.values()].filter(
      (id) => id !== selfId,
    );
    return {
      selfId,
      selfDeviceId: this.status.get("state")?.device_id ?? null,
      otherIds,
      advertised: new Set(
        otherIds.filter(
          (id) => this.#client.users.get(id)?.e2eeEnabled === true,
        ),
      ),
      cache: this.#proofCache,
    };
  }

  /** Listings still allowed in the current window (rolls it over). */
  #proofBudget(now: number): number {
    if (now - this.#proofWindow.start >= PROOF_WINDOW_MS) {
      this.#proofWindow = { start: now, used: 0 };
    }
    return Math.max(0, PROBE_WINDOW_CAP - this.#proofWindow.used);
  }

  /**
   * One user's listing into the proof cache, single-flight per user.
   * Resolves either way; only a well-formed listing that no invalidation
   * overtook is written.
   */
  #proofListing(
    userId: string,
    selfId: string,
    selfDeviceId: string | null,
  ): Promise<void> {
    const pending = this.#proofInflight.get(userId);
    if (pending) return pending;

    const epoch = this.#proofEpoch;
    const userEpoch = this.#proofUserEpoch.get(userId) ?? 0;
    const at = Date.now();
    this.#proofWindow.used++;

    const run = (async () => {
      try {
        const listing = await this.#api<unknown>(
          "GET",
          `/e2ee/devices/${encodeURIComponent(userId)}`,
          undefined,
          undefined,
          { maxRetries: 0, deadlineMs: PROOF_LISTING_DEADLINE_MS },
        );
        // Anything but an array of device rows is not an empty listing
        if (
          !Array.isArray(listing) ||
          !listing.every(
            (device) =>
              typeof device === "object" &&
              device !== null &&
              typeof (device as { device_id?: unknown }).device_id === "string",
          )
        ) {
          return;
        }
        if (
          epoch !== this.#proofEpoch ||
          userEpoch !== (this.#proofUserEpoch.get(userId) ?? 0)
        ) {
          return;
        }
        this.#proofCache.set(userId, {
          hasDevices: listingHasDevices(
            userId,
            selfId,
            selfDeviceId,
            listing as { device_id: string }[],
          ),
          at,
        });
      } catch {
        // Not cached: the next proof asks again
      }
    })();
    const tracked: Promise<void> = run.finally(() => {
      if (this.#proofInflight.get(userId) === tracked) {
        this.#proofInflight.delete(userId);
      }
    });
    this.#proofInflight.set(userId, tracked);
    return tracked;
  }

  /**
   * Forget proof listings: one user's (their devices changed), or all of
   * them (reconnect, device claim, wipe). In-flight listings for them are
   * not written when they land.
   */
  #invalidateProof(userId?: string): void {
    if (userId === undefined) {
      // A reconnect or claim is no evidence against a proof: hold every
      // proven "plaintext" until the post-claim re-probe decides it
      // (`#reprobeAfterClaim`, window-capped), instead of letting the
      // seed or history read it back as "unconfirmed" from an empty cache.
      // An active hold window is NOT extended here (a reconnect loop that
      // never lands a claim must not hold forever); only an accepted
      // claim re-arms it, right before its re-probe.
      const windowOpen =
        this.#heldPlain.size > 0 && Date.now() < this.#holdUntil;
      for (const conversationId of this.#provenPlain) {
        if (this.sendModes.get(conversationId) !== "plaintext") continue;
        this.#heldPlain.add(conversationId);
        this.#reprobeOnClaim.add(conversationId);
      }
      if (!windowOpen && this.#heldPlain.size > 0) this.#armHold();
      this.#proofEpoch++;
      this.#proofCache.clear();
      this.#proofInflight.clear();
      return;
    }
    // Evidence about one user's devices: no hold survives it
    this.#dropHolds();
    this.#proofUserEpoch.set(
      userId,
      (this.#proofUserEpoch.get(userId) ?? 0) + 1,
    );
    this.#proofCache.delete(userId);
    this.#proofInflight.delete(userId);
  }

  /** (Re)start the hold window; `#dropHolds` runs when it closes. */
  #armHold(): void {
    this.#holdUntil = Date.now() + PROOF_HOLD_MS;
    clearTimeout(this.#holdTimer);
    this.#holdTimer = setTimeout(() => this.#dropHolds(), PROOF_HOLD_MS);
  }

  /**
   * End every hold and re-read those groups from the cache alone, which
   * now reads them "unconfirmed" unless a re-probe already proved them.
   */
  #dropHolds(): void {
    const held = [...this.#heldPlain];
    this.#heldPlain.clear();
    for (const conversationId of held) {
      void this.#refreshGroupMode(conversationId);
    }
  }

  /**
   * Record this connection's claim result (from `#onClaimResult`) and
   * wake every proof waiting on it. A rejected claim ends every hold: no
   * re-probe can list peers on this connection.
   */
  #settleClaim(accepted: boolean): void {
    this.#claimAccepted = accepted;
    for (const wake of [...this.#claimWaiters]) wake();
    if (!accepted) this.#dropHolds();
  }

  /** Whether this connection's device claim has been accepted. */
  #claimLanded(): boolean {
    return this.#claimAccepted === true;
  }

  /**
   * Resolves when this connection's claim result lands, or after
   * `PROOF_CLAIM_WAIT_MS`. Waits at most once per connection: after one
   * timeout, later proofs do not wait again.
   */
  #awaitClaim(): Promise<void> {
    if (this.#claimAccepted !== null || this.#claimWaitSpent) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#claimWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#claimWaitSpent = true;
        wake();
      }, PROOF_CLAIM_WAIT_MS);
      this.#claimWaiters.add(wake);
    });
  }

  /** Accepted device claim: forget, then re-run the probes it failed. */
  #reprobeAfterClaim(): void {
    this.#invalidateProof();
    // The re-probe below decides every held group; give it the full window
    if (this.#heldPlain.size > 0) this.#armHold();
    const groups = [...this.#reprobeOnClaim];
    this.#reprobeOnClaim.clear();
    for (const conversationId of groups) {
      void this.#refreshGroupMode(conversationId, true);
    }
  }

  /**
   * A member joined a group [m9]: their listing is not known for this
   * group's proof. A group showing "plaintext" re-reads its mode from the
   * cache, which now lacks the new member, so it reads "unconfirmed" until
   * the next probe. No listing here: a server event never triggers one.
   */
  #onGroupJoin(channel: Channel, userId: string): void {
    this.#invalidateProof(userId);
    if (
      channel.type === "Group" &&
      this.sendModes.get(channel.id) === "plaintext"
    ) {
      void this.#refreshGroupMode(channel.id);
    }
  }

  /**
   * Which confirm prompt a group needs, from a FRESH native verdict (no
   * proof): `"unconfirmed"`, `"unestablished"`, or null when neither
   * applies. Throws on native error.
   */
  async groupPlaintextPromptKind(
    channelId: string,
  ): Promise<"unconfirmed" | "unestablished" | null> {
    const verdict = await this.#invoke<SendModeVerdict>(
      "e2ee_send_mode_group",
      { conversationId: channelId },
    );
    const mode = verdictMode(verdict);
    if (mode === "group_unconfirmed") return "unconfirmed";
    if (mode === "group_unestablished") return "unestablished";
    return null;
  }

  /**
   * The user confirmed sending unencrypted to a group this device holds no
   * record of. `expected` is the prompt they saw; native refuses with a
   * typed `invalid_argument` when the state moved since (`field: "reason"`
   * for new evidence, `"conversation_id"` for a row that now exists), and
   * that error is rethrown unchanged for the modal to inspect. Nothing is
   * resent here.
   */
  async acknowledgeGroupPlaintext(
    conversationId: string,
    expected: "unconfirmed" | "unestablished",
  ): Promise<void> {
    this.#refusePlaintextExit(this.#groupChannel(conversationId));
    await this.#invoke<null>("e2ee_acknowledge_group_plaintext", {
      conversationId,
      expected,
    });
    await this.#refreshGroupMode(conversationId);
  }

  /**
   * Group-aware analog of `#syncRecent` (keyed by conversation id). Returns
   * the rows it injected, oldest first. Never note-to-self rows: those are
   * not shown in any DM or group (`e2eeSelfDm`).
   */
  async #syncRecentConversation(
    conversationId: string,
    channelId: string,
    live = false,
  ): Promise<HistoryRow[]> {
    if (isNoteToSelfConversation(conversationId, this.#client.user?.id)) {
      return [];
    }
    const rows = await this.#invoke<HistoryRow[]>("e2ee_history", {
      peerUserId: conversationId,
      before: null,
      limit: 10,
    });
    for (const row of rows.reverse()) {
      if (!this.#isStaleRow(row)) this.#inject(channelId, row, live);
    }
    return rows;
  }

  /**
   * Preconditions for a sender-initiated upgrade of a plaintext-verdict
   * conversation. All of these are UPGRADE triggers only — a false negative
   * just keeps today's honest plaintext state, and no condition here can
   * ever push an encrypted conversation toward plaintext (the native
   * verdict is checked first and always wins).
   */
  async #shouldInitiate(
    peerId: string,
    data: { attachments?: string[] | null },
  ): Promise<boolean> {
    // Attachments would already have been uploaded to plaintext Autumn by
    // the draft path (guardSend saw a plaintext verdict) — upgrading now
    // would hard-error on attachments and orphan the upload. Text-only
    // sends upgrade; attachment sends keep the plaintext status quo.
    // A first message with files no longer gets here while the chat could
    // be encrypted: the draft path sends its text first
    // (`willSplitFirstSend`) and `prepareDraftAttachments` refuses the
    // upload otherwise.
    if (data.attachments?.length) return false;

    // The peer must advertise opt-in (UI/discovery hint — see User docs),
    // or be Encrypted-only, which needs no hint
    if (
      !this.#client.users.get(peerId)?.e2eeEnabled &&
      !this.#peerMustEncrypt(peerId)
    ) {
      return false;
    }

    return this.#canEncryptHere();
  }

  /**
   * Whether this device can encrypt a first send right now, from the native
   * layer. Any failure answers false.
   */
  async #canEncryptHere(): Promise<boolean> {
    // Never opportunistically PROVISION an unprovisioned device here: the
    // status query below would open the engine and write the store, pre-empting
    // a pending restore (design §6.1, KEY CAVEAT). A never-provisioned device
    // cannot be enabled anyway, so returning false is behaviour-preserving —
    // it only drops the empty-store side effect.
    try {
      if (!(await this.#isProvisioned())) return false;
    } catch {
      return false;
    }

    // ... and this device must actually be able to encrypt. Native status,
    // not the webview cache: a failure here answers false.
    try {
      const status = await this.refreshStatus();
      return status.enabled && status.published && !!status.device_id;
    } catch {
      return false;
    }
  }

  /**
   * A first send in a direct message the encrypted mark decides (see
   * `#markDecides`): it goes out encrypted or not at all. Returns when an
   * encryption attempt should be made, otherwise throws and nothing is
   * sent:
   * - files already in plain storage are refused (the policy's reason);
   * - a device that cannot encrypt is refused with reason `setup`.
   * A peer who does not advertise encryption is tried anyway; the
   * attempt's errors stand.
   */
  async #initiateMarked(
    channel: Channel,
    data: { attachments?: string[] | null },
  ): Promise<void> {
    if (data.attachments?.length) {
      this.#refusePlainFallback(channel);
      // The policy refuses here; should it ever not, nothing goes out
      throw new E2EEEncryptedOnlyError("dm");
    }
    if (!(await this.#canEncryptHere())) {
      throw new E2EEEncryptedOnlyError("setup");
    }
  }

  /**
   * Encrypt, fetching verified-later bundles only when the native layer
   * demands them (`needs_bundle` — sessionless devices only, which also
   * avoids needless one-time-key consumption).
   *
   * `opportunistic` (sender-initiated upgrade of a plaintext-verdict
   * conversation) returns `null` instead of throwing for exactly the
   * failures that occur BEFORE any peer state is pinned — a peer bundle
   * that cannot be fetched or contains no devices. Those leave the
   * conversation genuinely plaintext (the advertisement was stale or the
   * server withheld keys; the composer showed no lock either way). Every
   * failure after pinning is a hard error in both modes.
   */
  async #encryptWithBundles(
    peerId: string,
    content: string,
    opportunistic = false,
    attachments: string[] = [],
    send: E2EESendOptions = { mid: newMid() },
  ): Promise<EncryptResult | null> {
    const selfId = this.#client.user!.id;
    let peerBundle: unknown = null;
    let selfBundle: unknown = null;
    let capabilityRetried = false;
    let largeRetried = false;

    // Decided before anything is fetched or encrypted: a timed message on a
    // shell without the command is refused here, for good
    const withOptions = await this.#sendsWithOptions(send);

    if (this.#selfDevicesUnpinned) {
      // Own devices need pinning and the core only pins them from a
      // selfBundle passed here. Best-effort: fan-out to own devices must
      // never block the send to the peer.
      try {
        selfBundle = await this.#api<unknown>("GET", `/e2ee/keys/${selfId}`);
      } catch (error) {
        console.warn(
          "[e2ee] self bundle fetch failed; sending without own-device fan-out",
          error,
        );
      }
    }

    let peerBundlePrefetched = false;
    if (this.#bundleNeeded.has(peerId)) {
      // A reconcile reported new peer devices that no send has pinned yet
      // (§1): volunteer a fresh signed bundle so THIS send's native
      // encrypt can verify-and-pin them — needs_bundle alone never fires
      // while any stale pinned device remains. Availability-only on
      // failure: the send proceeds on existing pins, the flag stays set.
      // (Bundle effects are the audited needs_bundle-retry semantics:
      // verified pins added, absent devices revoked loudly, identity
      // changes flip to the sticky send-block.)
      try {
        peerBundle = await this.#api<unknown>("GET", `/e2ee/keys/${peerId}`);
        peerBundlePrefetched = true;
      } catch (error) {
        console.warn(
          "[e2ee] peer bundle prefetch failed; sending on existing pins",
          error,
        );
      }
    }

    for (let attempt = 0; ; attempt++) {
      try {
        const args = {
          peerUserId: peerId,
          selfUserId: selfId,
          peerBundle,
          selfBundle,
          content,
          attachments,
        };
        const result = withOptions
          ? await this.#invoke<EncryptResult>("e2ee_encrypt_with", {
              ...args,
              options: nativeSendOptions(send),
            })
          : await this.#invoke<EncryptResult>("e2ee_encrypt", args);
        // The core's answer decides, not the request: a timed message that
        // did not come back as one is never submitted
        if (send.ttlS !== undefined && typeof result.expires_at !== "number") {
          throw new E2EESendRefusedError("rejected");
        }
        // Pins are durable in the native store — stop prefetching
        if (selfBundle) this.#selfDevicesUnpinned = false;
        if (peerBundlePrefetched) {
          // Consume-check (rev-2 MAJOR-4): only a fresh reconcile that
          // reports zero remaining new_devices clears the flag — a bundle
          // that failed to cover the reported device leaves it set.
          void this.#reconcileDevices(peerId).catch(() => {});
        }
        return result;
      } catch (error) {
        if (error instanceof E2EESendRefusedError) throw error;
        const native = error as NativeError;

        if (
          withOptions &&
          native?.type === "peer_lacks_capability" &&
          !capabilityRetried
        ) {
          // Their devices may have updated since this one last looked: read
          // the signed listing once, try once more. Never without the timer.
          capabilityRetried = true;
          attempt--;
          peerBundle = await this.#freshCapability(peerId, peerBundle);
          continue;
        }

        const lacking = parseSendError(error);
        if (lacking) {
          // A file above 20 MiB that a device here has not shown it can
          // receive. Their devices, or this account's, may have updated
          // since this one last looked: read both listings once, try once
          // more. Never `peer_lacks`, and never sent without the file
          if (!largeRetried) {
            largeRetried = true;
            attempt--;
            peerBundle = await this.#freshCapability(peerId, peerBundle);
            await this.#reconcileDevices(selfId).catch(() => null);
            continue;
          }
          throw new E2EESendRefusedError("recipients_lack_large_files", [
            ...lacking.peerDeviceIds,
            ...lacking.ownDeviceIds,
          ]);
        }

        if (native.type === "needs_bundle" && attempt < 2) {
          let bundle: unknown;
          try {
            bundle = await this.#api<unknown>(
              "GET",
              `/e2ee/keys/${native.user_id}`,
            );
          } catch (fetchError) {
            if (opportunistic && native.user_id === peerId) {
              // Peer bundle unavailable before anything was pinned —
              // the conversation stays honestly plaintext
              return null;
            }
            throw fetchError;
          }
          if (native.user_id === peerId) peerBundle = bundle;
          else selfBundle = bundle;
          continue;
        }

        if (native.type === "peer_identity_changed") {
          await this.#refreshMode(peerId);
          throw new E2EESendError(
            "The recipient's security identity changed. Review the warning in the conversation before sending.",
            "blocked",
          );
        }

        if (
          native.type === "no_usable_devices" ||
          native.type === "peer_has_no_devices"
        ) {
          if (opportunistic && native.user_id === peerId) {
            // Advertised peer has no registered devices (empty bundle —
            // stale flag or revoked keys). Nothing was pinned; plaintext
            // status quo.
            return null;
          }
          throw new E2EESendError(
            "No trusted device of the recipient can currently receive encrypted messages. The message was NOT sent unencrypted.",
            "no_devices",
          );
        }

        if (withOptions && isUnknownCommand("e2ee_encrypt_with", error)) {
          throw this.#withCommandUnknown(send);
        }
        if (withOptions) {
          const refusal = sendRefusalOf("e2ee_encrypt_with", error);
          if (refusal === "peer_lacks") this.#peerEph.set(peerId, "lacks");
          if (refusal) {
            throw new E2EESendRefusedError(
              refusal,
              stringList(native.device_ids),
            );
          }
        }

        throw new E2EESendError(
          "Encryption failed. The message was NOT sent unencrypted.",
          "native",
        );
      }
    }
  }

  // ================================================================
  // Local history (the ONLY history for E2EE DMs)
  // ================================================================

  /** Single-flight guard for the boot-time status resolution below. */
  #bootStatusResolution: Promise<void> | null = null;

  /**
   * Resolve native status for a boot-race history fetch (single-flight —
   * several channel fetches can race this at boot; only one pair of native
   * calls runs). Uses #onReady's side-effect-free gate: `#isProvisioned`
   * first, so a fresh install NEVER opens the engine and key-backup restore
   * stays reachable (design §6.1). Leaves `status` as the proven-disabled
   * snapshot on a PROVEN-unprovisioned device (the value `#onReady` and the
   * wipe path write); on native failure it retries once and then
   * THROWS — a failure is ambiguous (the conversation may be encrypted),
   * and returning normally would let the caller seed the session-long
   * channel cache with server rows, the very symptom this exists to fix.
   * Fail-closed mirrors the send path's contract.
   */
  #ensureBootStatus(): Promise<void> {
    this.#bootStatusResolution ??= (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          if (!(await this.#isProvisioned())) {
            // Proven unprovisioned. A SURVIVING status snapshot is a lie
            // (pre-wipe `enabled: true` would pass every enabled-gate —
            // diff-review HIGH-1), and an UNSET one (this ran before
            // `#onReady` resolved) leaves the call-capability predicate
            // unable to tell "never set up" from "unresolved" — write the
            // proven truth in both cases. An already-disabled snapshot is
            // left alone: the per-fetch callers would otherwise churn the
            // reactive map on every DM open.
            const state = this.status.get("state");
            if (!state || state.enabled) this.#setDisabledStatus();
            return;
          }
          await this.refreshStatus();
          return;
        } catch (error) {
          console.error(
            "[e2ee] boot-time status resolution failed during history fetch",
            error,
          );
          if (attempt >= 1) throw error;
        }
      }
    })().finally(() => {
      this.#bootStatusResolution = null;
    });
    return this.#bootStatusResolution;
  }

  async fetchLocalHistory(
    channel: Channel,
    params?: { limit?: number; before?: string },
  ): Promise<Message[] | null> {
    let state = this.status.get("state");
    if (!state) {
      // Boot race: a channel view restored straight into a DM route can
      // fetch messages BEFORE `#onReady` has resolved the native status —
      // an encrypted conversation would then silently seed (and cache, for
      // the whole session) SERVER rows instead of the native transcript.
      // Resolve it here; a proven unprovisioned device reads `enabled:
      // false` afterwards → honest server-history fallback (the unset check
      // below is a belt-and-braces guard, never a verdict). A THROW
      // (native failure after retry) propagates and fails the fetch —
      // retryable in the view, never silently the wrong transcript.
      await this.#ensureBootStatus();
      state = this.status.get("state");
      if (!state) return null;
    }
    if (!state.enabled) return null;

    const isGroup = channel.type === "Group";
    const conversationId = isGroup ? channel.id : this.#peerOf(channel);
    if (!conversationId) return null;

    const verdict = await this.#invoke<SendModeVerdict>(
      isGroup ? "e2ee_send_mode_group" : "e2ee_send_mode",
      isGroup ? { conversationId } : { peerUserId: conversationId },
    );
    // Cached proof only, never a listing: opening history must not undo a
    // standing proof's "plaintext" [B1].
    if (isGroup) this.#writeGroupModeCached(conversationId, channel, verdict);
    else this.#setDmMode(conversationId, this.#composerMode(verdict));
    // A group with no local record has no local transcript: its history is
    // the server's, exactly as for plaintext [B1].
    if (historySource(verdict) === "server") return null;

    const limit = params?.limit ?? 50;
    const rows = await this.#invoke<HistoryRow[]>("e2ee_history", {
      peerUserId: conversationId,
      before: params?.before ?? null,
      limit,
    });

    const messages = rows
      .filter((row) => !this.#isStaleRow(row))
      .map((row) => this.#inject(channel.id, row, false));

    // Start of local history: the "history starts here" divider (older
    // messages, if any ever existed, live only on the devices that
    // received them — the server holds no readable history)
    if (rows.length < limit) {
      messages.push(
        this.#inject(
          channel.id,
          {
            id: `00${channel.id.slice(0, 24)}`,
            conversation: conversationId,
            direction: "in",
            kind: "history_start",
            content: null,
            sender_device_id: null,
            sequence: null,
            detail: null,
            created_at: 0,
          },
          false,
        ),
      );
    }

    return messages;
  }

  /**
   * Re-inject the newest native history rows for a conversation. Rows keep
   * their canonical native ids, so this is idempotent — used after
   * decrypts and device events to surface new messages AND the marker rows
   * the native layer recorded alongside them. Returns the DM channel (when
   * one resolved) and the rows it injected, oldest first.
   *
   * Note-to-self (`peerId` = our own id) has no channel here: own-account
   * device rows stay in the native transcript and are never injected into
   * a DM (`e2eeSelfDm`). Own-device reconciles, own-device deletes and a
   * verify of our own device all land here with our own id.
   */
  async #syncRecent(
    peerId: string,
    live = false,
  ): Promise<{ channel?: Channel; rows: HistoryRow[] }> {
    if (isNoteToSelfConversation(peerId, this.#client.user?.id)) {
      return { rows: [] };
    }
    const channel = await this.#dmChannel(peerId);
    if (!channel) return { rows: [] };

    const rows = await this.#invoke<HistoryRow[]>("e2ee_history", {
      peerUserId: peerId,
      before: null,
      limit: 10,
    });

    for (const row of rows.reverse()) {
      if (!this.#isStaleRow(row)) this.#inject(channel.id, row, live);
    }
    return { channel, rows };
  }

  // ================================================================
  // Helpers
  // ================================================================

  #peerOf(channel: Channel): string | undefined {
    return [...channel.recipientIds.values()].find(
      (id) => id !== this.#client.user!.id,
    );
  }

  // ================================================================
  // Encrypted-only chats: refusing what would go out unencrypted
  // ================================================================

  /** Whether this device can encrypt, from the status last read. */
  #deviceReady(): boolean {
    const status = this.status.get("state");
    return !!status && status.enabled && status.published && !!status.device_id;
  }

  /** The account whose latch and memory this client reads. */
  #latchAccount(): string | undefined {
    return latchAccountId(this.#client.user?.id);
  }

  /**
   * Whether a peer has to be written to encrypted whatever their opt-in
   * hint says: their Encrypted-only flag is on, or this device remembers it
   * on.
   */
  #peerMustEncrypt(peerId: string): boolean {
    return (
      this.#client.users.get(peerId)?.e2eeOnly === true ||
      isSeen(this.#latchAccount(), peerId)
    );
  }

  /** Remember a peer or a group whose Encrypted-only flag is on. */
  #noteEncryptedOnly(channel: Channel, peerId?: string): void {
    const account = this.#latchAccount();
    if (channel.type === "Group") {
      if (channel.e2eeOnly) rememberSeen(account, channel.id);
    } else if (peerId && this.#client.users.get(peerId)?.e2eeOnly) {
      rememberSeen(account, peerId);
    }
  }

  /**
   * A peer's account was deleted. Its flag went with the account, which says
   * nothing about the peer's choice, so the peer is forgotten rather than
   * read as having turned the setting off.
   */
  #onPeerDeleted(userId: string): void {
    const account = this.#latchAccount();
    if (!account || userId === account || userId === this.#client.user?.id) {
      return;
    }
    forgetSeen(account, userId);
    this.#forgetNoUsableDevice(userId);
  }

  /** The `#noUsableDevice` entry for a peer; none without an account. */
  #noUsableDeviceKey(peerId: string): string | undefined {
    const account = this.#latchAccount();
    return account ? `${account}:${peerId}` : undefined;
  }

  /** An encryption attempt found no usable device for this peer. */
  #noteNoUsableDevice(peerId: string): void {
    const key = this.#noUsableDeviceKey(peerId);
    if (key) this.#noUsableDevice.add(key);
  }

  /** The peer's devices changed, or the chat reads as encrypted. */
  #forgetNoUsableDevice(peerId: string): void {
    const key = this.#noUsableDeviceKey(peerId);
    if (key) this.#noUsableDevice.delete(key);
  }

  /**
   * Cache a direct message's send mode. "encrypt" ends a no-device note,
   * and a choice of plain text (the chat is encrypted again).
   */
  #setDmMode(peerId: string, mode: ComposerE2EEMode): void {
    this.sendModes.set(peerId, mode);
    if (mode === "encrypt") {
      this.#forgetNoUsableDevice(peerId);
      this.#notePlainChosen(peerId, false);
      // Also when this page had not read it yet
      this.#storedPlainChoices((ids) => ids.filter((id) => id !== peerId));
    }
  }

  /**
   * The policy facts for a write that is about to go out unencrypted, so it
   * never counts as encrypted. Built by the guard module, the one builder.
   * These are the send decisions, made after `#settleDmFacts`: a chat that
   * is likely encrypted counts as marked while the marks are unknown.
   */
  #plainFacts(channel: Channel): PlainWriteInput {
    return {
      ...buildPlainWriteInput(this.#client, channel, {
        likelyEncryptedMarks: true,
      }),
      encrypted: false,
    };
  }

  /** Record, or take back, the person's choice of plain text for a chat. */
  #notePlainChosen(conversationId: string, chosen: boolean): void {
    if (this.plainChosen.has(conversationId) === chosen) return;
    this.#plainChosenEpoch++;
    if (chosen) this.plainChosen.set(conversationId, true);
    else this.plainChosen.delete(conversationId);
  }

  /**
   * The direct message peers this account chose plain text for, as kept in
   * webview storage (key per own account id, value the peer ids), after an
   * optional change. Kept because not every shell can list the delivered
   * downgrades (Android routes no `e2ee_downgraded_conversations`), so
   * without it a choice would be lost on reload there. Written with the
   * choice itself (an own downgrade, an accepted peer downgrade), removed
   * when the chat turns encrypted again or the local store is wiped, cut
   * down to the native lists where the shell has them, and used in their
   * place by `#loadPlainChosen` where it does not. At most
   * `STORED_PLAIN_CHOICES_MAX` ids, the newest. Self-contained: it reads
   * nothing but the client's own user id and `localStorage`. Never throws;
   * without a user or storage it keeps nothing.
   * @param update The new list from the stored one, or none to only read
   * @returns The stored peer ids, after the update
   */
  #storedPlainChoices(update?: (ids: string[]) => string[]): string[] {
    try {
      const account = this.#client.user?.id;
      if (!account) return [];
      const key = `e2ee-plain-chosen:${account}`;
      const storage = globalThis.localStorage;
      if (!storage) return [];
      let ids: string[] = [];
      try {
        const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
        if (Array.isArray(parsed)) {
          ids = parsed.filter(
            (id): id is string => typeof id === "string" && id !== "",
          );
        }
      } catch {
        // A value that does not parse counts as none
      }
      if (!update) return ids;
      // Newest last: an id added again moves to the end, and the oldest
      // fall off past the cap
      const next = [...new Set([...update(ids)].reverse())]
        .reverse()
        .slice(-STORED_PLAIN_CHOICES_MAX);
      if (next.length === ids.length && next.every((id, i) => id === ids[i])) {
        return ids;
      }
      if (next.length) storage.setItem(key, JSON.stringify(next));
      else storage.removeItem(key);
      return next;
    } catch {
      console.warn("[e2ee] stored plain text choices not used");
      return [];
    }
  }

  /**
   * Read the chats the person chose plain text for from the native layer:
   * downgrades delivered (with accepted peer downgrades) and downgrades
   * still pending. Where the delivered list cannot be read (a shell without
   * it), this account's choices kept in webview storage
   * (`#storedPlainChoices`) are added instead; where both lists answer, the
   * stored choices are cut down to what they list. Never throws. A list
   * that cannot be read takes nothing away (a shell without the delivered
   * list keeps this page's own record and the stored choices), and an
   * answer is dropped when this page changed the set while it was pending.
   */
  async #loadPlainChosen(): Promise<void> {
    const epoch = this.#plainChosenEpoch;
    const lists = await Promise.allSettled([
      this.#invoke<string[]>("e2ee_downgraded_conversations"),
      this.#invoke<string[]>("e2ee_pending_downgrades"),
    ]);
    const chosen = new Set<string>();
    let unread = 0;
    for (const list of lists) {
      if (list.status === "fulfilled") {
        for (const id of stringList(list.value)) chosen.add(id);
      } else {
        unread++;
        console.warn(
          "[e2ee] plain text choices not read:",
          errorName(list.reason),
        );
      }
    }
    if (epoch !== this.#plainChosenEpoch) return;
    if (unread === 0) {
      // Both native lists answered: they are the record, and the stored
      // choices keep only what they still list. Read after the native
      // answer, so a choice taken back meanwhile is not added again.
      this.#storedPlainChoices((ids) => ids.filter((id) => chosen.has(id)));
    } else if (lists[0].status === "rejected") {
      // No delivered list here (Android): the stored choices stand in
      for (const id of this.#storedPlainChoices()) chosen.add(id);
    }
    if (unread === 0) {
      for (const id of [...this.plainChosen.keys()]) {
        if (!chosen.has(id)) this.plainChosen.delete(id);
      }
    }
    for (const id of chosen) this.plainChosen.set(id, true);
  }

  /**
   * Before a direct message may go out unencrypted: the encrypted marks
   * are fresh enough (`refreshIfStale`: bounded, and no wait while the
   * marks are switched off), and in a marked chat the person's choice of
   * plain text is read again from the native layer. A chat that looks
   * encrypted while the marks read `off` without this session's recent
   * answer (kept in storage, older than the TTL, or contradicted by a
   * server refusal) counts as marked until an answer lands: the marks are
   * asked for and waited for, bounded the same way (`confirmOff`). A chat
   * that does not look encrypted never waits for that. Never throws.
   */
  async #settleDmFacts(channel: Channel): Promise<void> {
    if (channelKindOf(channel) !== "dm") return;
    await dmMarks().refreshIfStale();
    let facts = this.#plainFacts(channel);
    if (
      facts.dmMarked &&
      !facts.dmPlainConsented &&
      dmMarks().state() === "off"
    ) {
      await dmMarks().confirmOff();
      facts = this.#plainFacts(channel);
    }
    if (facts.dmMarked) await this.#loadPlainChosen();
  }

  /**
   * Whether the encrypted mark decides this direct message: marked, plain
   * text not chosen, and no row before it in the policy (the latch, the
   * peer's flag) applies. Asked of the policy itself, for a device that is
   * set up, so the rows stay the policy module's.
   */
  #markDecides(channel: Channel): boolean {
    const facts: PlainWriteInput = {
      ...this.#plainFacts(channel),
      device: "ready",
    };
    return decidePlainWrite(facts) === "block-dm";
  }

  /**
   * An encrypted send that named its chat (`mark_dm`) was accepted. Never
   * throws: the message is delivered whatever happens here.
   */
  #noteSendMarked(channelId: string): void {
    try {
      dmMarks().noteSendMarked(channelId);
    } catch (error) {
      console.warn("[e2ee] encrypted mark not noted:", errorName(error));
    }
  }

  /**
   * Called at every point where a send or an upload is about to go out
   * unencrypted. Returns when the policy allows that. Otherwise it throws
   * and nothing is sent.
   */
  #refusePlainFallback(channel: Channel): void {
    const facts = this.#plainFacts(channel);
    const decision = decidePlainWrite(facts);
    if (decision === "allow-plain") return;
    const reason = reasonFor(decision, facts) ?? "sender";
    if (decision === "confirm-peer-changed" || reason === "peer-changed") {
      throw new E2EEPeerChangedError();
    }
    throw new E2EEEncryptedOnlyError(reason);
  }

  /**
   * Under the latch nothing may turn a conversation unencrypted. Throws
   * before any native call; without the latch it does nothing.
   */
  #refusePlaintextExit(channel: Channel | undefined): void {
    if (!latchedForClient(this.#client.user?.id)) return;
    let reason: BlockReason | null = null;
    if (channel) {
      const facts = this.#plainFacts(channel);
      reason = reasonFor(decidePlainWrite(facts), facts);
    }
    throw new E2EEEncryptedOnlyError(reason ?? "sender");
  }

  /**
   * Whether a text message to this peer would be the one that makes the
   * chat encrypted: the chat is unencrypted so far, the peer has
   * encryption on (or is Encrypted-only), this device can encrypt, and no
   * attempt on this page found the peer without a usable device.
   */
  #firstSendEncryptable(
    peerId: string,
    mode: ComposerE2EEMode | undefined,
  ): boolean {
    if (mode !== "plaintext") return false;
    const key = this.#noUsableDeviceKey(peerId);
    if (key && this.#noUsableDevice.has(key)) return false;
    if (
      !this.#client.users.get(peerId)?.e2eeEnabled &&
      !this.#peerMustEncrypt(peerId)
    ) {
      return false;
    }
    return this.#deviceReady();
  }

  /**
   * Whether a draft with files has to be sent as two messages: its text
   * first, then its files.
   *
   * True exactly when the channel is a direct message that is unencrypted
   * so far but that a text message would make encrypted (the peer has
   * encryption on and so does this device), and the draft has files. A
   * chat only becomes encrypted through a text message, so files sent
   * with that first message used to go to plain storage. Always false for
   * groups (a group is encrypted by "enable encryption", never by a
   * message), Saved Notes and servers, and for a draft without files.
   * Also false while an attempt on this page found the peer with no usable
   * device (until the peer's devices change or the chat reads as
   * encrypted), so such a peer is sent to as before. `content` is not
   * read: a draft with files and no text still answers true, and the
   * caller asks for a message.
   *
   * It reads only what this page has cached and changes nothing, so it can
   * be called at any time. The caller, before any upload:
   * 1. sends the text (and the reply) alone, as its own message;
   * 2. then calls `prepareDraftAttachments` with the files and sends them
   *    as a second message, passing `textWentPlain` when step 1 did not go
   *    out encrypted.
   *
   * What step 2 gets back:
   * - ids: step 1 made the chat encrypted, the files went up encrypted.
   * - `null`: step 1 found no way to encrypt (the peer was unreachable or
   *   has no usable device) and its text went out unencrypted; the files
   *   follow it to plain storage as before. Never for an Encrypted-only
   *   account or peer: step 1 throws for those.
   * - a throw: nothing was uploaded. `E2EESendError` of kind `first_file`
   *   means no text message was tried first (the caller skipped step 1, or
   *   this answered false from a cache that was not loaded yet; asking
   *   again now answers true).
   */
  willSplitFirstSend(
    channel: Channel,
    draft: { content?: string; files?: readonly unknown[] },
  ): boolean {
    if (!draft.files?.length) return false;
    if (channel.type !== "DirectMessage") return false;
    const peerId = this.#peerOf(channel);
    if (!peerId) return false;
    return this.#firstSendEncryptable(peerId, this.sendModes.get(peerId));
  }

  /**
   * What a direct message peer's Encrypted-only setting looks like from
   * here, for labels and notices: `"on"`; `"turned-off"` (remembered, and
   * an update on this page said off: the only case for the "turned off"
   * notice); `"remembered"` (once seen on, the flag missing now); or
   * `"none"`. In both remembered states an unencrypted send throws
   * `E2EEPeerChangedError` until `confirmPeerChanged` (in
   * `encryptedOnlyLatch.ts`) forgets the peer. Tracked.
   */
  peerEncryptedOnlyState(
    channel: Channel,
  ): "on" | "turned-off" | "remembered" | "none" {
    const peerId =
      channel.type === "DirectMessage" ? this.#peerOf(channel) : undefined;
    if (!peerId) return "none";
    if (this.#client.users.get(peerId)?.e2eeOnly) return "on";
    if (!isSeen(this.#latchAccount(), peerId)) return "none";
    return peerTurnedOff(this.#client, peerId) ? "turned-off" : "remembered";
  }

  /**
   * The DM with `peerId`, opening one when none is cached. Never a channel
   * for our own id: every DM contains us, so a recipient match on it would
   * return whichever DM came first (`resolveDmConversation`).
   */
  async #dmChannel(peerId: string): Promise<Channel | undefined> {
    const resolved = resolveDmConversation(
      peerId,
      this.#client.user?.id,
      this.#client.channels.values(),
    );
    if (resolved.kind === "none") return undefined;
    if (resolved.kind === "existing") return resolved.channel;

    try {
      const user =
        this.#client.users.get(peerId) ??
        (await this.#client.users.fetch(peerId));
      return await user.openDM();
    } catch (error) {
      console.error("[e2ee] could not open DM channel", error);
      return undefined;
    }
  }

  /** Marker row → user-facing system text */
  /**
   * Client-side system marker (NOT a native history row — vanishes on
   * reload; design §4/§7 documents the limitation). Counted as an
   * encrypted-conversation event so the encrypted-view filter shows it.
   */
  #injectLocalMarker(channelId: string, text: string): void {
    const id = ulid();
    this.#encryptedIds.add(id);
    this.#client.messages.getOrCreate(
      id,
      {
        _id: id,
        channel: channelId,
        author: SYSTEM_AUTHOR,
        content: undefined,
        system: { type: "text", content: text },
      } as never,
      true,
    );
  }

  /**
   * Visible suppression of a live plaintext message arriving in an
   * encrypted view (design §4): honesty about the drop, without
   * rendering server-controlled plaintext under the lock.
   */
  noteDroppedPlaintext(channelId: string): void {
    this.#injectLocalMarker(
      channelId,
      "An unencrypted message was received and hidden — this conversation only shows encrypted messages.",
    );
  }

  #markerText(row: HistoryRow): string {
    switch (row.kind) {
      case "gap":
        return `${row.detail?.missing ?? "Some"} message(s) were lost in transit or expired before delivery.`;
      case "undecryptable":
        return "A message could not be decrypted on this device and was discarded.";
      case "tampered":
        return "A message arrived with inconsistent ordering information (possible server tampering).";
      case "identity_changed":
        return "This contact's security identity changed. Verify with them out-of-band, then accept the new identity to resume sending.";
      case "device_revoked":
        return "A device was removed from this conversation.";
      case "device_added":
        return this.#deviceAddedText(row);
      case "device_readded": {
        // Rows from before D6 carry no detail: keep their wording
        if (!row.detail?.user_id) {
          return "A previously removed device was re-added to this conversation.";
        }
        return this.#isOwnDeviceRow(row)
          ? `A previously removed device of your account was re-added. If it isn't yours, ${OWN_DEVICE_REMEDY}.`
          : `A previously removed device of ${this.#displayName(row.detail.user_id)} was re-added to this conversation.`;
      }
      case "session_reset":
        return "The secure session was reset after repeated undecryptable messages.";
      case "history_start":
        return "Messages are end-to-end encrypted. History starts here on this device.";
      case "encryption_enabled": {
        const actor = this.#displayName(row.detail?.actor);
        const count = row.detail?.roster?.length;
        return count
          ? `${actor} turned on end-to-end encryption for these ${count} members.`
          : `${actor} turned on end-to-end encryption.`;
      }
      case "encryption_disabled":
        return `${this.#displayName(row.detail?.actor)} turned off end-to-end encryption. New messages will be readable by the server.`;
      case "member_added":
        return `${this.#displayName(row.detail?.user_id)} joined the encrypted conversation.`;
      case "member_removed":
        return `${this.#displayName(row.detail?.user_id)} left the encrypted conversation.`;
      case "member_announced":
        return `${this.#displayName(row.detail?.user_id)} is in this group but is NOT yet part of the encrypted conversation — they cannot read new messages until included.`;
      case "device_verified":
        return "You verified this contact's security number.";
      default:
        return "Encrypted conversation event.";
    }
  }

  /**
   * Whether a device marker is about this account's own devices: filed in
   * note-to-self (conversation = own id), or naming the own id (native
   * files a pin whose owner it cannot establish as a peer's, louder).
   * Note-to-self rows are recorded natively and are not yet shown in a
   * dedicated place: `#syncRecent` never injects them into a DM or group,
   * so in a DM or group view only the second case reaches this.
   */
  #isOwnDeviceRow(row: HistoryRow): boolean {
    const self = this.#client.user?.id;
    if (!self) return false;
    return (
      row.conversation === self ||
      (row.detail?.user_id ?? row.conversation) === self
    );
  }

  /**
   * `device_added` text by where native filed it: note-to-self (own
   * account; recorded natively, not yet shown in a dedicated place), the
   * user's DM (conversation = their id), or an encrypted group. Rows from
   * before D6 have no detail and were DM-only, so the user falls back to
   * `row.conversation`.
   */
  #deviceAddedText(row: HistoryRow): string {
    const count = row.detail?.device_ids?.length ?? 0;
    if (this.#isOwnDeviceRow(row)) {
      return count > 1
        ? `Your account has ${count} new devices. If they aren't yours, ${OWN_DEVICE_REMEDY}.`
        : `Your account has a new device. If it isn't yours, ${OWN_DEVICE_REMEDY}.`;
    }
    const userId = row.detail?.user_id ?? row.conversation;
    const name = this.#displayName(userId);
    const devices = count > 1 ? `${count} new devices` : "a new device";
    if (row.detail?.call_only === true) {
      return `${name} has ${devices} for calls.`;
    }
    return userId === row.conversation
      ? `${name} has ${devices}. If you didn't expect this, compare safety codes.`
      : `${name} has ${devices}.`;
  }

  #displayName(userId?: string): string {
    if (!userId) return "Someone";
    if (userId === this.#client.user?.id) return "You";
    return this.#client.users.get(userId)?.username ?? "A member";
  }

  /** Build + insert a collection message from a native history row */
  #inject(channelId: string, row: HistoryRow, live: boolean): Message {
    const self = this.#client.user!.id;
    const isText = row.kind === "text";

    // Trusted encrypted-ness lives in this set, NOT in a message flag (a
    // flag is server-forgeable). Marker rows are E2EE-conversation events
    // too, so they count. Read whether the id was ALREADY trusted: only an
    // untrusted id may have a server-sent object cached. A seed-trusted id
    // has no trusted object yet, so anything cached under it came from the
    // server and is evicted on this first inject. Trust itself is granted
    // in `beforeCreate` below, right before the object is created.
    const alreadyTrusted = isTrustedId(
      this.#encryptedIds,
      this.#seedOnly,
      row.id,
    );

    // Attachment metadata (reactive) + kick off pending ciphertext
    // fetches — also resumes fetches interrupted by a restart
    this.#trackAttachments(row);
    this.#trackMeta(row);
    // Message status: the core's own status of an own row, and a chat with
    // an encrypted row is never plain
    if (row.status === "delivered" || row.status === "opened") {
      this.#rowStatus.set(row.id, row.status);
    }
    this.#envelopeIdsSeen = true;
    this.#markNotPlain(row.conversation);
    const shown = this.#newestShown.get(row.conversation);
    const at = { id: row.id, createdAt: row.created_at };
    if (!shown || rowAfter(at, shown)) {
      this.#newestShown.set(row.conversation, at);
    }
    // A newer incoming row (a decrypt, a load) moves a known anchor; an
    // unknown one stays unknown (an older page must not stand in for it)
    if (
      row.direction === "in" &&
      row.kind === "text" &&
      this.#incomingAnchor.has(row.conversation)
    ) {
      this.#noteIncomingAnchor(row.conversation, at);
    }

    // Author: prefer the native sender attribution (group transcripts carry
    // it); fall back to the dm heuristic (out ⇒ us, in ⇒ the conversation
    // peer) for legacy rows.
    const author = isText
      ? (row.sender_user_id ??
        (row.direction === "out" ? self : row.conversation))
      : SYSTEM_AUTHOR;

    const shape = {
      _id: row.id,
      channel: channelId,
      author,
      content: isText ? (row.content ?? "") : undefined,
      system: isText
        ? undefined
        : { type: "text", content: this.#markerText(row) },
      // A "deleted" / "expired" line never notifies (the silent flag)
      ...(rowMarkerOf(row.kind) ? { flags: 1 } : {}),
    };

    // The row id is the server's envelope id, and getOrCreate returns a
    // cached object unchanged: a forged `Message` event sent with this id
    // before decrypt would otherwise be adopted and shown under the lock.
    // Evict it with the v1 `MessageDelete` events, then create. Delete first
    // so a throwing listener cannot leave the forged object cached.
    // messageCreate fires only for a live row that this call actually
    // creates, so a server object cached under the envelope id and evicted
    // here no longer hides the decrypted message.
    let undo: (() => void) | undefined;
    try {
      return adoptTrustedRow(
        this.#client.messages,
        row.id,
        shape,
        live,
        alreadyTrusted,
        (id) => this.#evictUntrusted(id),
        // Trust is final BEFORE getOrCreate fires messageCreate, whose
        // listeners (transcript, notifications) read `isEncryptedMessage`
        (id) => {
          const wasTrusted = this.#encryptedIds.has(id);
          const wasSeed = this.#seedOnly.delete(id);
          this.#encryptedIds.add(id);
          undo = () => {
            if (!wasTrusted) this.#encryptedIds.delete(id);
            if (wasSeed) this.#seedOnly.add(id);
          };
        },
      );
    } catch (error) {
      // Nothing cached: never leave a trusted id with no trusted object
      if (undo && !this.#client.messages.has(row.id)) undo();
      throw error;
    }
  }

  /**
   * Drop an untrusted cached message under an encrypted id, with the v1
   * `MessageDelete` events. The ONE eviction both `#inject` and the
   * conversation-order seed use.
   */
  #evictUntrusted(id: string): void {
    const evicted = this.#client.messages.getUnderlyingObject(id);
    const channelId = evicted.channelId;
    this.#client.messages.delete(id);
    this.#client.emit("messageDeleteId", id, channelId);
    this.#client.emit("messageDelete", evicted);
  }

  /**
   * Trusted encrypted-ness of a message id (see `#encryptedIds`). A
   * seed-only id is NOT encrypted yet: no decrypted object is cached under
   * it, so whatever is cached came from the server (see `#seedOnly`).
   */
  isEncryptedMessage(id: string): boolean {
    return isTrustedId(this.#encryptedIds, this.#seedOnly, id);
  }

  /**
   * Whether this page ever knew `id` as an encrypted row: trusted now, with
   * native meta, or taken out since (deleted, or a timed one that ran out).
   * Never grants trust. The outbox asks it before the one server delete it
   * may send (a timed send the server did not take, `enforceSentTimer`),
   * which must never be sent for an encrypted message, and the message row
   * before it shows a server-given "Disappears in" caption.
   */
  wasEncryptedMessage(id: string): boolean {
    return (
      this.isEncryptedMessage(id) ||
      this.messageMeta.has(id) ||
      this.#droppedEncrypted.has(id)
    );
  }

  /**
   * Fail-closed gate at the shared upload chokepoint (`sendDraft`), so the
   * composer, `retrySend`, and any future caller are all covered by ONE
   * authoritative native check — plaintext file bytes can never reach the
   * ordinary Autumn store for an encrypt/blocked conversation (slice 3.5).
   *
   * plaintext verdict ⇒ null (caller runs the legacy upload path);
   * encrypt ⇒ every file is natively encrypted under its own random key,
   * the CIPHERTEXT is uploaded to the opaque-blob route, and the prepared
   * local ids are returned for `e2eeAttachments`; blocked / unverifiable ⇒
   * throws (even for text-only drafts — preserves the early gate).
   *
   * `textWentPlain`: these files follow a text message of the same draft
   * that just went out unencrypted (see `willSplitFirstSend`), so they are
   * not held back for a text message.
   *
   * Each file's route is decided by its size before any byte is read
   * (`routeFor`): up to 20 MiB it is read whole as before; above that it is
   * streamed into native a slice at a time and native uploads it (one
   * upload at a time on this page); above the encrypted limit it is
   * refused. `largeLocalIds[i]` is the local id of item `i` streamed on an
   * earlier try: it is not streamed again, only uploaded (native answers a
   * finished upload's blob id at once). `onLargeLocalId(i, id)` gives the
   * id of each large file once it is streamed. A paused upload throws
   * `E2EEUploadPausedError`. `signal`: aborted, streaming stops before its
   * next slice (native's stream is abandoned) and no upload starts.
   */
  async prepareDraftAttachments(
    channel: Channel,
    items: E2EEDraftFile[],
    options?: {
      textWentPlain?: boolean;
      largeLocalIds?: (string | undefined)[];
      onLargeLocalId?: (index: number, localId: string) => void;
      signal?: AbortSignal;
    },
  ): Promise<string[] | null> {
    const isGroup = channel.type === "Group";
    if (channel.type !== "DirectMessage" && !isGroup) return null;

    const conversationId = isGroup ? channel.id : this.#peerOf(channel);
    if (!conversationId) {
      // No peer to encrypt to: the files would go to plain storage
      if (items.length) {
        await this.#settleDmFacts(channel);
        this.#refusePlainFallback(channel);
      }
      return null;
    }
    this.#noteEncryptedOnly(channel, isGroup ? undefined : conversationId);

    let mode: "encrypt" | "blocked" | "plaintext" | "peer_downgraded";
    if (isGroup) {
      let verdict: SendModeVerdict;
      try {
        verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode_group", {
          conversationId,
        });
      } catch (error) {
        throw new E2EESendError(
          protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
            "Encryption status could not be verified. Nothing was sent.",
          "native",
        );
      }
      // The same gate as `handleGroupMessageSend`, BEFORE the plaintext
      // return below hands the files to the ordinary Autumn upload: no file
      // bytes leave for a group not proven or confirmed unencrypted [M6].
      const proof =
        verdictMode(verdict) === "group_unconfirmed"
          ? await this.#groupPlaintextProof(channel)
          : null;
      let decision = groupSendDecision(verdict, proof);
      let provenPlain = false;
      if (decision === "plaintext" && proof === "proven") {
        let fresh: SendModeVerdict;
        try {
          fresh = await this.#invoke<SendModeVerdict>("e2ee_send_mode_group", {
            conversationId,
          });
        } catch (error) {
          throw new E2EESendError(
            protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
              "Encryption status could not be verified. Nothing was sent.",
            "native",
          );
        }
        provenPlain = verdictMode(fresh) === "group_unconfirmed";
        decision = provenPlain ? "plaintext" : groupSendDecision(fresh, null);
      }
      const groupMode = this.#decisionMode(decision);
      if (groupMode) this.#setGroupMode(conversationId, groupMode, provenPlain);
      const gateError = this.#groupGateError(
        decision,
        "Encryption status could not be verified. Nothing was sent.",
      );
      if (gateError) throw gateError;
      if (
        decision !== "plaintext" &&
        decision !== "encrypt" &&
        decision !== "blocked" &&
        decision !== "peer_downgraded"
      ) {
        // Unreachable: every other decision has a gate error above
        throw new E2EESendError(
          "Encryption status could not be verified. Nothing was sent.",
          "native",
        );
      }
      mode = decision;
    } else {
      try {
        mode = await this.sendModeNow(conversationId);
      } catch (error) {
        throw new E2EESendError(
          protectorSendErrorCopy(error, Capacitor.getPlatform()) ??
            "Encryption status could not be verified. Nothing was sent.",
          "native",
        );
      }
    }

    if (mode === "blocked") {
      throw new E2EESendError(
        isGroup
          ? "This encrypted group is not in a sendable state. Resolve the warning before sending."
          : "The recipient's security identity changed. Accept the change in the conversation before sending.",
        "blocked",
      );
    }
    if (mode === "peer_downgraded") {
      // Undecided peer downgrade: neither the encrypted nor the plaintext
      // direction is consented — nothing may send until the user resolves
      // the prompt (fail closed, same class as blocked).
      throw new E2EESendError(
        "Encryption was turned off for this conversation. Choose whether to continue before sending.",
        "blocked",
      );
    }
    if (mode === "plaintext" && items.length) {
      // The null below hands these files to plain storage
      if (
        !isGroup &&
        options?.textWentPlain !== true &&
        this.#firstSendEncryptable(conversationId, mode)
      ) {
        // A text message would make this chat encrypted, and none was
        // tried before these files (see `willSplitFirstSend`).
        throw new E2EESendError(
          "Add a message to send with your first file.",
          "first_file",
        );
      }
      // Refused where an unencrypted write is not allowed
      await this.#settleDmFacts(channel);
      this.#refusePlainFallback(channel);
    }
    if (mode === "plaintext" || !items.length) return null;

    // ---- encrypt mode: plaintext bytes never leave the device ----

    // Every file's route by its size alone, before a byte of any is read. A
    // file above the encrypted limit is refused here, never sent plain
    const routes = items.map(({ file }) => routeFor(file.size, "dm"));
    if (routes.includes("refuse")) throw this.#largeTooLarge();
    const largeSizes = items.flatMap(({ file }, index) =>
      routes[index] === "whole" ? [] : [file.size],
    );

    // Recipient devices declared on the blob (active pins of every audience
    // member / the peer + our own other devices — mirrors the fan-out)
    const recipients = isGroup
      ? await this.#invoke<{ user_id: string; device_id: string }[]>(
          "e2ee_attachment_recipients_group",
          { conversationId, selfUserId: this.#client.user!.id },
        )
      : await this.#invoke<{ user_id: string; device_id: string }[]>(
          "e2ee_attachment_recipients",
          { peerUserId: conversationId, selfUserId: this.#client.user!.id },
        );

    if (!recipients.length) {
      throw new E2EESendError(
        "No trusted device of the recipient can currently receive encrypted attachments. Nothing was sent unencrypted.",
        "no_devices",
      );
    }

    // A large file streamed on an earlier try is not streamed again
    const reusedIds = items.map((_, index) => {
      const earlier = options?.largeLocalIds?.[index];
      return routes[index] !== "whole" &&
        typeof earlier === "string" &&
        earlier !== ""
        ? earlier
        : undefined;
    });
    if (options?.signal?.aborted && largeSizes.length) {
      throw this.#largeCancelled();
    }
    // Before any file is read or uploaded: can every device of the chat
    // receive files this large (the sizes of all of them, once)
    if (
      routes.some(
        (route, index) => route !== "whole" && reusedIds[index] === undefined,
      )
    ) {
      await this.#largeChecked(channel, conversationId, isGroup, true, {
        selfUserId: this.#client.user!.id,
        conversation: conversationId,
        sizes: largeSizes,
      });
    }

    const localIds: string[] = [];
    const largeIds: string[] = [];
    for (const [index, { file, onProgress }] of items.entries()) {
      if (routes[index] !== "whole") {
        // Above 20 MiB: streamed, then uploaded by native; never read whole
        const reused = reusedIds[index];
        if (options?.signal?.aborted) throw this.#largeCancelled();
        const localId =
          reused ??
          (await this.#largeStream(conversationId, file, options?.signal));
        if (reused === undefined) options?.onLargeLocalId?.(index, localId);
        this.#largeSizes.set(localId, file.size);
        // Streamed and reported: the caller can discard it by id
        if (options?.signal?.aborted) throw this.#largeCancelled();
        await this.#largeUpload(localId, onProgress);
        largeIds.push(localId);
        localIds.push(localId);
        continue;
      }

      const plaintext = new Uint8Array(await file.arrayBuffer());

      const prepared = await this.#invoke<{
        local_id: string;
        digest: string;
        ciphertext_size: number;
      }>("e2ee_attachment_prepare", plaintext, {
        headers: {
          "x-peer-user-id": conversationId,
          "x-name": encodeURIComponent(file.name || "attachment"),
          "x-mime": encodeURIComponent(file.type || "application/octet-stream"),
        },
      });

      if (this.#transport.nativeBlobTransfer) {
        // Android: ciphertext moves shell→Autumn natively (upload +
        // attach_blob happen in the shell; bytes never transit the JS
        // bridge). Coarse progress only.
        const [authHeader, authValue] = this.#client.authenticationHeader;
        try {
          await this.#transport.uploadPrepared!(
            prepared.local_id,
            `${this.#client.configuration!.features.autumn.url}/e2ee`,
            authHeader,
            authValue,
            recipients,
          );
        } catch {
          throw new E2EESendError(
            "The encrypted attachment could not be uploaded. Nothing was sent unencrypted.",
            "delivery_failed",
          );
        }
        onProgress?.(1);
      } else {
        const ciphertext = await this.#invoke<ArrayBuffer>(
          "e2ee_attachment_ciphertext",
          { localId: prepared.local_id },
        );

        const blobId = await this.#uploadBlob(
          ciphertext,
          recipients,
          onProgress,
        );
        await this.#invoke("e2ee_attachment_attach_blob", {
          localId: prepared.local_id,
          blobId,
        });
      }

      localIds.push(prepared.local_id);
    }

    if (largeIds.length) {
      // Before the envelope: every device the message goes to can receive
      // these files
      await this.#largeChecked(channel, conversationId, isGroup, false, {
        selfUserId: this.#client.user!.id,
        localIds: largeIds,
        conversation: conversationId,
      });
    }

    return localIds;
  }

  // ---- Large sends (files above 20 MiB) ----

  /** A file this device does not send encrypted: refused, never sent plain. */
  #largeTooLarge(): E2EESendError {
    return new E2EESendError(uploadFailCopy("too_large"), "too_large");
  }

  /** The caller stopped a large send (`signal`). Nothing was sent. */
  #largeCancelled(): E2EESendError {
    return new E2EESendError(uploadPauseCopy("cancelled"), "delivery_failed");
  }

  /**
   * What a failed large-send call throws. Never a plaintext fallback: a
   * shell without the command refuses the file as too large; a refusal
   * native does not name, or an answer that is not one, fails the send.
   * @param error What native rejected with
   * @param command The command that was asked
   * @param localId The file whose upload this was, so a pause can resume;
   * absent while the file is still being streamed (nothing to resume)
   */
  #largeError(
    error: unknown,
    command: string,
    localId?: string,
  ): E2EESendError {
    if (error instanceof E2EESendError) return error;
    if (isMissingCommandError(error) || isUnknownCommand(command, error)) {
      return this.#largeTooLarge();
    }
    const send = parseSendError(error);
    if (send) {
      return new E2EESendRefusedError("recipients_lack_large_files", [
        ...send.peerDeviceIds,
        ...send.ownDeviceIds,
      ]);
    }
    const transfer = parseTransferError(error);
    switch (transfer?.tag) {
      case "transfer_paused":
        return localId === undefined
          ? new E2EESendError(
              uploadPauseCopy(transfer.reason),
              "delivery_failed",
            )
          : new E2EEUploadPausedError(
              localId,
              transfer.reason,
              transfer.retryAfterSecs,
            );
      case "transfer_failed":
        return new E2EESendError(
          uploadFailCopy(transfer.reason),
          "delivery_failed",
        );
      case "transfer_busy":
        return new E2EESendError(uploadBusyCopy(), "delivery_failed");
      default:
        return new E2EESendError(
          "The encrypted attachment could not be uploaded. Nothing was sent unencrypted.",
          "delivery_failed",
        );
    }
  }

  /**
   * Ask native whether every device of the chat can receive these large
   * files: the precheck by sizes before any is streamed, or the check by
   * local ids before the envelope. Refused once: the device listings are
   * read again (theirs and this account's) and native asked once more;
   * refused again, the send is refused.
   */
  async #largeChecked(
    channel: Channel,
    conversationId: string,
    isGroup: boolean,
    precheck: boolean,
    args: Record<string, unknown>,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.#invoke(
          precheck
            ? "e2ee_attachment_send_precheck"
            : "e2ee_attachment_send_check",
          args,
        );
        return;
      } catch (error) {
        if (attempt === 0 && parseSendError(error)) {
          await this.#largeFreshListings(channel, conversationId, isGroup);
          continue;
        }
        throw this.#largeError(
          error,
          precheck
            ? "e2ee_attachment_send_precheck"
            : "e2ee_attachment_send_check",
        );
      }
    }
  }

  /** Read the chat's device listings and this account's again. Best effort. */
  async #largeFreshListings(
    channel: Channel,
    conversationId: string,
    isGroup: boolean,
  ): Promise<void> {
    try {
      if (isGroup) await this.groupReconcile(channel);
      else await this.#reconcileDevices(conversationId);
    } catch (error) {
      console.warn("[e2ee] device listing refresh failed:", errorName(error));
    }
    try {
      await this.#reconcileDevices(this.#client.user!.id);
    } catch (error) {
      console.warn("[e2ee] device listing refresh failed:", errorName(error));
    }
  }

  /**
   * Stream one large file into native, one slice in memory at a time (4 MiB
   * on the desktop shells, 1 MiB on Android and iOS), each at its offset.
   * Native encrypts it once, to a fixed file. Any failure, or `signal`
   * aborted before a slice, abandons the stream. Resolves the file's local
   * id.
   */
  async #largeStream(
    conversationId: string,
    file: File,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw this.#largeCancelled();
    let localId: unknown;
    try {
      localId = await this.#invoke<unknown>("e2ee_attachment_stream_begin", {
        peerUserId: conversationId,
        name: file.name || "attachment",
        mime: file.type || "application/octet-stream",
        total: file.size,
      });
    } catch (error) {
      throw this.#largeError(error, "e2ee_attachment_stream_begin");
    }
    if (typeof localId !== "string" || localId === "") {
      throw this.#largeError(null, "e2ee_attachment_stream_begin");
    }
    const step = this.#transport.nativeBlobTransfer
      ? LARGE_PUSH_PHONE
      : LARGE_PUSH_DESKTOP;
    let command = "e2ee_attachment_stream_push";
    try {
      for (let offset = 0; offset < file.size; offset += step) {
        if (signal?.aborted) throw this.#largeCancelled();
        const end = Math.min(offset + step, file.size);
        const bytes = new Uint8Array(
          await file.slice(offset, end).arrayBuffer(),
        );
        // The file changed under the read
        if (bytes.byteLength !== end - offset) {
          throw { type: "transfer_failed", reason: "store_io" };
        }
        await this.#invoke("e2ee_attachment_stream_push", bytes, {
          headers: { "x-local-id": localId, "x-offset": String(offset) },
        });
      }
      command = "e2ee_attachment_stream_finish";
      const prepared = await this.#invoke<{ local_id?: unknown } | null>(
        "e2ee_attachment_stream_finish",
        { localId },
      );
      if (prepared?.local_id !== localId) throw null;
    } catch (error) {
      void this.#invoke("e2ee_attachment_stream_abort", { localId }).catch(
        () => {},
      );
      throw this.#largeError(error, command);
    }
    return localId;
  }

  /**
   * Have native upload one streamed file, after every upload this page
   * started before it. Native computes the recipients and builds every
   * address; this sends ids, the autumn base and the session token only.
   */
  #largeUpload(
    localId: string,
    onProgress?: (fraction: number) => void,
  ): Promise<string> {
    const run = this.#uploadTail.then(() =>
      this.#largeUploadNow(localId, onProgress),
    );
    this.#uploadTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async #largeUploadNow(
    localId: string,
    onProgress?: (fraction: number) => void,
  ): Promise<string> {
    await this.#watchUploadProgress();
    uploadsStarted.add(localId);
    if (onProgress) this.#uploadCallbacks.set(localId, onProgress);
    let blobId: unknown;
    try {
      blobId = await this.#invoke<unknown>("e2ee_attachment_upload", {
        selfUserId: this.#client.user!.id,
        localId,
        ...this.#chunkedAuth(),
        // As in `#chunkedFetchDm`: the app asks, the server decides
        allowDirect: true,
      });
    } catch (error) {
      throw this.#largeError(error, "e2ee_attachment_upload", localId);
    } finally {
      endUploadProgress(localId);
      this.#uploadCallbacks.delete(localId);
    }
    if (typeof blobId !== "string" || blobId === "") {
      throw this.#largeError(null, "e2ee_attachment_upload");
    }
    onProgress?.(1);
    return blobId;
  }

  /** Listen to upload progress, once per bridge; a shell without it: none. */
  #watchUploadProgress(): Promise<() => void> {
    this.#uploadProgressSub ??= this.#transport
      .subscribeAttachmentProgress((payload) => {
        const progress = noteUploadProgress(payload);
        if (progress?.phase === "upload" && progress.total > 0) {
          this.#uploadCallbacks.get(
            (payload as { local_id: string }).local_id,
          )?.(progress.done / progress.total);
        }
      })
      .catch(() => () => {});
    return this.#uploadProgressSub;
  }

  /** Stop listening to upload progress (dispose). */
  #stopLargeSends(): void {
    const subscription = this.#uploadProgressSub;
    this.#uploadProgressSub = null;
    void subscription?.then((stop) => stop()).catch(() => {});
  }

  /**
   * After an accepted claim, once per bridge: read the large-file limit
   * (`primeSendLimit`) and send the upload cleanup native still owes.
   */
  #largeSendsAfterSignIn(): void {
    if (!IS_MAIN_WINDOW || !nativeE2EEAvailable() || this.#largeSignedIn) {
      return;
    }
    this.#largeSignedIn = true;
    void primeSendLimit(() => this.fetchUploadLimits());
    void this.#owedFlush();
  }

  /** Native's owed upload aborts and blob deletes. Never rejects. */
  async #owedFlush(): Promise<void> {
    try {
      await this.#invoke("e2ee_attachment_owed_flush", this.#chunkedAuth());
    } catch {
      // A shell without the command owes nothing; the next page tries again
    }
  }

  /**
   * The largest file this device sends encrypted, as the server says
   * (native `upload_limits`; 20_000_000 when the server says none). Rejects
   * on a failure or an answer that is not a size: `e2eeSendLimit.ts` keeps
   * its fallback then.
   */
  async fetchUploadLimits(): Promise<number> {
    const answer = await this.#invoke<unknown>(
      "e2ee_attachment_upload_limits",
      this.#chunkedAuth(),
    );
    if (
      typeof answer !== "number" ||
      !Number.isSafeInteger(answer) ||
      answer <= 0
    ) {
      throw { type: "malformed" };
    }
    return answer;
  }

  /**
   * Upload a large file streamed earlier, by its local id only (Resume,
   * after a pause or a restart). After this page's other uploads, as
   * `prepareDraftAttachments` does. Resolves its blob id, at once when it
   * is uploaded already; rejects as `prepareDraftAttachments` does
   * (`E2EEUploadPausedError`, `E2EESendError`).
   */
  async resumeLargeUpload(localId: string): Promise<unknown> {
    return this.#largeUpload(localId);
  }

  /**
   * Stop the running upload of a large file. It pauses: native keeps its
   * session, and its `prepareDraftAttachments` rejects with
   * `E2EEUploadPausedError` (`cancelled`).
   */
  async cancelLargeUpload(localId: string): Promise<void> {
    await this.#invoke("e2ee_attachment_upload_cancel", { localId });
  }

  /**
   * Give up a large direct-message file that was not sent: its upload
   * stops, native deletes its encrypted copy and ends the upload on the
   * server (now, or once it can).
   */
  async discardLargeUpload(localId: string): Promise<void> {
    endUploadProgress(localId);
    this.#largeSizes.delete(localId);
    await this.#invoke("e2ee_attachment_upload_discard", {
      channelId: null,
      localId,
      ...this.#chunkedAuth(),
    });
  }

  /** Native's large files that are not sent yet (entries well formed only). */
  async pendingLargeUploads(): Promise<PendingLargeUpload[]> {
    const answer = await this.#invoke<unknown>(
      "e2ee_attachment_uploads_pending",
    );
    if (!Array.isArray(answer)) throw { type: "malformed" };
    return answer.filter(isPendingLargeUpload);
  }

  /**
   * Whether a protected channel file above 20 MiB can be streamed from this
   * page. Not in this release: this page has no channel stream send, so
   * the answer is false whatever the shell has, and a channel file stays at
   * the whole-file ceiling (`protectedSendCeiling`).
   */
  async channelStreamsAvailable(): Promise<boolean> {
    return false;
  }

  /** Upload one ciphertext blob to Autumn's opaque-blob route */
  #uploadBlob(
    ciphertext: ArrayBuffer,
    recipients: { user_id: string; device_id: string }[],
    onProgress?: (fraction: number) => void,
  ): Promise<string> {
    const body = new FormData();
    body.set("file", new Blob([ciphertext]));
    body.set("recipients", JSON.stringify(recipients));

    const [authHeader, authValue] = this.#client.authenticationHeader;

    // XHR for upload progress (fetch duplex needs HTTP/2)
    return new Promise<string>((resolve, reject) => {
      const xhr = new XMLHttpRequest();

      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded / event.total);
      });

      xhr.addEventListener("loadend", () => {
        onProgress?.(1);
        if (xhr.readyState === 4 && xhr.status === 200 && xhr.response?.id) {
          resolve(xhr.response.id as string);
        } else {
          reject(
            new E2EESendError(
              "The encrypted attachment could not be uploaded. Nothing was sent unencrypted.",
              "delivery_failed",
            ),
          );
        }
      });

      xhr.open(
        "POST",
        `${this.#client.configuration!.features.autumn.url}/e2ee`,
        true,
      );
      xhr.setRequestHeader(authHeader, authValue);
      xhr.responseType = "json";
      xhr.send(body);
    });
  }

  /**
   * Webview URL a decrypted attachment renders from — the shell's
   * attachment endpoint (desktop and iOS `e2ee-att` scheme / Android WebView
   * interceptor), which decrypts natively per request: key material never
   * crosses to the webview. Both path segments are ULIDs / integers, so no
   * encoding is needed.
   *
   * A file above the chunked floor has none (`about:blank`): it is never
   * served whole, only downloaded and saved by native code.
   */
  attachmentUrl(messageId: string, idx: number): string {
    const meta = this.attachmentMeta
      .get(messageId)
      ?.find((entry) => (entry.idx ?? 0) === idx);
    if (meta && isChunkedSize(meta.size)) return "about:blank";
    return this.#transport.attachmentUrl(messageId, idx);
  }

  /**
   * Ask the SHELL to save one decrypted attachment to a user-chosen
   * location. The native OS save dialog is the consent and the bytes are
   * written from native code -- plaintext never enters the webview (the
   * webview can only REQUEST a save). Resolves false when the user
   * cancels the dialog; rejects with the scrubbed native error otherwise.
   */
  attachmentSave(messageId: string, idx: number): Promise<boolean> {
    return this.#invoke<boolean>("e2ee_attachment_save", { messageId, idx });
  }

  /**
   * Whether copying a decrypted attachment must go through the SHELL rather
   * than the webview. False only on Android, where the render URL is
   * same-origin; see `NativeTransport.clipboardImageInWebview`.
   */
  attachmentCopyImageIsNative(): boolean {
    return !this.#transport.clipboardImageInWebview;
  }

  /**
   * Ask the SHELL to copy one decrypted attachment image to the system
   * clipboard. The decode and the clipboard write both happen in native
   * code -- plaintext never enters the webview, exactly as for
   * `attachmentSave`. Rejects with the scrubbed native error.
   *
   * Only meaningful when `attachmentCopyImageIsNative()`; on Android the
   * caller copies from `attachmentUrl` itself.
   */
  attachmentCopyImage(messageId: string, idx: number): Promise<void> {
    return this.#invoke<void>("e2ee_attachment_copy_image", {
      messageId,
      idx,
    });
  }

  /** Reactive attachment metadata of a message (empty when none) */
  attachmentsFor(messageId: string): E2EEAttachmentMeta[] {
    return this.attachmentMeta.get(messageId) ?? [];
  }

  /**
   * Record a message's attachment metadata and start fetching any pending
   * ciphertext. Idempotent per sync; also runs on history loads, so
   * fetches interrupted by a restart resume.
   */
  #trackAttachments(row: HistoryRow): void {
    if (!row.attachments?.length) return;

    this.attachmentMeta.set(row.id, row.attachments);

    for (const meta of row.attachments) {
      // The size alone decides: a chunked file never takes the one-shot
      // path, whatever else its meta carries (a blob id included)
      if (isChunkedSize(meta.size)) {
        this.#chunkedOffer(row, meta);
        continue;
      }
      if (meta.state === "pending" && meta.blob_id) {
        void this.#fetchAttachment(row.id, meta);
      }
    }
  }

  /** A received chunked file: an automatic download if D1 allows it. */
  #chunkedOffer(row: HistoryRow, meta: E2EEAttachmentMeta): void {
    if (row.direction !== "in" || meta.state !== "pending") return;
    if (meta.idx === null) return;
    this.#chunked.offerAuto({
      target: { kind: "dm", messageId: row.id, idx: meta.idx },
      localId: meta.local_id,
      size: meta.size,
      peer: row.sender_user_id ?? row.conversation,
    });
  }

  // ---- Chunked files (Phase 4) ----

  /**
   * What the card of a file above the chunked floor shows. Reactive. Read
   * from this page's progress store when it has asked about the file,
   * otherwise from the stored row.
   */
  chunkedView(target: ChunkedTarget): ChunkedView {
    return this.#chunked.view(target);
  }

  /**
   * Download a chunked file (a press). `confirmed: true` only from a press:
   * it lets native begin a file above this device's confirm maximum.
   */
  chunkedDownload(target: ChunkedTarget, opts: { confirmed: boolean }): void {
    this.#chunked.download(target, opts);
  }

  /**
   * Stop a chunked file's download (the card goes idle) or its save (the
   * save ends as dismissed). A press.
   */
  chunkedCancel(target: ChunkedTarget): void {
    this.#chunked.cancel(target);
  }

  /**
   * Save a downloaded chunked file through the native picker. `"saved"` or
   * `"dismissed"`; rejects with the scrubbed native error, or `busy` while
   * another save of this page runs. `chunkedView` shows the save waiting
   * and running, and why one did not happen.
   */
  chunkedSave(target: ChunkedTarget): Promise<"saved" | "dismissed"> {
    return this.#chunked.save(target);
  }

  /**
   * Whether the user pressed anything on this file's card this session, so
   * its state line is read out. Reactive; outlives the card.
   */
  chunkedAsked(target: ChunkedTarget): boolean {
    return this.#chunked.asked(target);
  }

  /**
   * Why this page cannot move chunked files at all: the commands and the
   * progress event are the main window's, there is none on the web, and
   * iOS has no protected channels.
   */
  #chunkedUnavailable(target: ChunkedTarget): ChunkedUnavailable | null {
    // The web build has no shell in any window, a chat window included
    if (!nativeE2EEAvailable()) return "no_shell";
    if (!IS_MAIN_WINDOW) return "main_window_only";
    if (target.kind === "channel" && Capacitor.getPlatform() === "ios") {
      return "not_on_device";
    }
    return null;
  }

  #chunkedRow(target: ChunkedTarget): ChunkedRow | undefined {
    if (target.kind === "dm") {
      const meta = this.attachmentMeta
        .get(target.messageId)
        ?.find((entry) => (entry.idx ?? 0) === target.idx);
      return meta
        ? {
            state: meta.state,
            failReason: meta.fail_reason ?? null,
            localId: meta.local_id,
          }
        : undefined;
    }
    // Read as `ProtectedAttachment` reads it, so a card re-reads when the
    // file's state changes (pending to ready offers Save)
    const file = trackedFileState(
      protectedFileStates,
      target.channelId,
      target.messageId,
      target.idx,
    );
    return file
      ? { state: file.state, failReason: file.fail_reason ?? null }
      : undefined;
  }

  /** Android serves the chunked commands on dedicated plugin methods. */
  #chunkedAndroid(): boolean {
    return (
      this.#transport.nativeBlobTransfer &&
      Capacitor.getPlatform() === "android"
    );
  }

  /**
   * The autumn base and the session token a chunked download needs. Native
   * sends the token only to the base it pinned; any other base is
   * `bad_base` there. Never logged, never in an error.
   */
  #chunkedAuth(): { autumnBase: string; sessionToken: string } {
    const autumnBase = this.#client.configuration?.features.autumn.url;
    if (typeof autumnBase !== "string" || autumnBase === "") {
      throw { type: "transfer_failed", reason: "bad_base" };
    }
    const [header, sessionToken] = this.#client.authenticationHeader;
    if (header !== "X-Session-Token" || !sessionToken) {
      throw { type: "transfer_failed", reason: "auth" };
    }
    return { autumnBase, sessionToken };
  }

  async #chunkedFetchDm(localId: string, confirmed: boolean): Promise<unknown> {
    // `allowDirect` only asks: the server decides per account whether this
    // file may go straight to the store, and the core goes through the server
    // when it says no
    const args = {
      localId,
      ...this.#chunkedAuth(),
      allowDirect: true,
      confirmed,
    };
    return this.#chunkedAndroid()
      ? this.#transport.attachmentFetchChunked!(args)
      : this.#invoke<unknown>("e2ee_attachment_fetch_chunked", args);
  }

  // A channel file's download, local id and save are the seam's
  // (`#protectedChunkedInvoke`, inside the protected seam block).

  async #chunkedCancel(localId: string): Promise<unknown> {
    const args = { localId };
    return this.#chunkedAndroid()
      ? this.#transport.attachmentFetchCancel!(args)
      : this.#invoke<unknown>("e2ee_attachment_fetch_cancel", args);
  }

  async #chunkedAckFlush(): Promise<unknown> {
    const args = this.#chunkedAuth();
    return this.#chunkedAndroid()
      ? this.#transport.attachmentAckFlush!(args)
      : this.#invoke<unknown>("e2ee_attachment_ack_flush", args);
  }

  async #chunkedSaveDm(messageId: string, idx: number): Promise<unknown> {
    const args = { messageId, idx };
    return this.#chunkedAndroid()
      ? this.#transport.attachmentSaveChunked!(args)
      : this.#invoke<unknown>("e2ee_attachment_save_chunked", args);
  }

  async #chunkedMetered(): Promise<unknown> {
    return this.#chunkedAndroid()
      ? this.#transport.networkMetered!({})
      : this.#invoke<unknown>("e2ee_network_metered");
  }

  /** Queue the flush of owed DM acks, once after sign-in (main window). */
  #chunkedAckFlushOnce(): void {
    if (!IS_MAIN_WINDOW || !nativeE2EEAvailable()) return;
    this.#chunked.ackFlushOnce();
  }

  /**
   * Fetch + verify one pending attachment: download the ciphertext blob,
   * hand it to the native layer (digest verification MANDATORY there —
   * swapped/corrupt bytes mark it failed), and update the reactive state.
   * A 404/410 means the blob expired before this device fetched it.
   */
  async #fetchAttachment(
    messageId: string,
    meta: E2EEAttachmentMeta,
  ): Promise<void> {
    // Never a chunked file, by size alone: it is native's to download
    if (isChunkedSize(meta.size)) return;
    if (this.#fetchingAttachments.has(meta.local_id)) return;
    this.#fetchingAttachments.add(meta.local_id);

    try {
      const [authHeader, authValue] = this.#client.authenticationHeader;

      if (this.#transport.nativeBlobTransfer) {
        // Android: the shell fetches the ciphertext and hands it straight
        // to the core (mandatory digest verification there); bytes never
        // transit the JS bridge. Same state machine as the webview path.
        const state = await this.#transport.fetchAndStore!(
          meta.local_id,
          `${this.#client.configuration!.features.autumn.url}/e2ee/${meta.blob_id}`,
          authHeader,
          authValue,
        );
        if (state === "pending") return; // transient — next sync retries

        const current = this.attachmentMeta.get(messageId);
        if (current) {
          this.attachmentMeta.set(
            messageId,
            current.map((entry) =>
              entry.local_id === meta.local_id ? { ...entry, state } : entry,
            ),
          );
        }
        return;
      }

      const response = await fetch(
        `${this.#client.configuration!.features.autumn.url}/e2ee/${meta.blob_id}`,
        { headers: { [authHeader]: authValue } },
      );

      let state: E2EEAttachmentMeta["state"];
      if (response.ok) {
        // At most one one-shot ciphertext in memory, at the length declared;
        // a refused body leaves the file pending, as a network failure does
        const bytes = await readBoundedBody(response, ONE_SHOT_CIPHERTEXT_MAX);
        try {
          await this.#invoke("e2ee_attachment_store", bytes, {
            headers: { "x-local-id": meta.local_id },
          });
          state = "ready";
        } catch {
          // Digest mismatch / undecryptable — native marked it failed
          state = "failed";
        }
      } else if (response.status === 404 || response.status === 410) {
        await this.#invoke("e2ee_attachment_mark_unavailable", {
          localId: meta.local_id,
          expired: true,
        });
        state = "expired";
      } else {
        // Transient (ratelimit, 5xx, offline): stay pending; the next
        // sync retries
        return;
      }

      const current = this.attachmentMeta.get(messageId);
      if (current) {
        this.attachmentMeta.set(
          messageId,
          current.map((entry) =>
            entry.local_id === meta.local_id ? { ...entry, state } : entry,
          ),
        );
      }
    } catch {
      // Network failure: stay pending, retried on the next sync
    } finally {
      this.#fetchingAttachments.delete(meta.local_id);
    }
  }

  async #refreshMode(peerId: string): Promise<void> {
    try {
      const verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode", {
        peerUserId: peerId,
      });
      this.#setDmMode(peerId, this.#composerMode(verdict));
    } catch {
      // Do NOT fabricate a mode on error: leave any known value untouched.
      // Fabricating "encrypt" here would show a lock the send path can't
      // honor; the send path itself is authoritative and fails closed.
    }
  }

  /** Populate the send-mode cache for the composer indicator (idempotent) */
  primeSendMode(peerId: string): Promise<void> {
    this.#refreshPeerEph(peerId);
    return this.#refreshMode(peerId);
  }

  /**
   * Authoritative send-mode for a peer, straight from the native layer
   * (also updates the indicator cache). The composer awaits this BEFORE the
   * draft path uploads any attachment to the plaintext store, so an
   * encrypt/blocked conversation can never leak a file to Autumn. Throws on
   * native error — callers must treat a throw as fail-closed.
   */
  async sendModeNow(
    peerId: string,
  ): Promise<"encrypt" | "blocked" | "plaintext" | "peer_downgraded"> {
    const verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode", {
      peerUserId: peerId,
    });
    const mode = this.#composerMode(verdict);
    this.#setDmMode(peerId, mode);
    // A DM verdict never carries the group-only modes; one that did is no
    // plaintext proof, so it reads as blocked (fail closed).
    return mode === "unconfirmed" ? "blocked" : mode;
  }

  /**
   * Authoritative send-mode for any E2EE-capable conversation — DM peer or
   * group — straight from the native layer (also refreshes the indicator
   * cache). Returns null for channel types that can never be E2EE (server
   * channels, threads, saved messages). Throws on native error — callers
   * must treat a throw as fail-closed.
   *
   * A group this device holds no record of reads `"unconfirmed"`. With
   * `proof: true` (send, submit, interaction and composer-priming paths
   * only) it reads `"plaintext"` when the device listings prove the group
   * unencrypted AND an immediate re-read of the verdict still says
   * `group_unconfirmed` [re-review MAJOR 2]; otherwise the fresh mode.
   * Without it nothing is listed.
   */
  async sendModeNowFor(
    channel: Channel,
    opts?: { proof?: boolean },
  ): Promise<ComposerE2EEMode | null> {
    const isGroup = channel.type === "Group";
    if (channel.type !== "DirectMessage" && !isGroup) return null;

    const conversationId = isGroup ? channel.id : this.#peerOf(channel);
    if (!conversationId) return null;

    if (!isGroup) {
      const verdict = await this.#invoke<SendModeVerdict>("e2ee_send_mode", {
        peerUserId: conversationId,
      });
      const mode = this.#composerMode(verdict);
      this.#setDmMode(conversationId, mode);
      return mode;
    }

    const verdict = await this.#invoke<SendModeVerdict>(
      "e2ee_send_mode_group",
      { conversationId },
    );
    if (opts?.proof === true && verdictMode(verdict) === "group_unconfirmed") {
      if ((await this.#groupPlaintextProof(channel)) === "proven") {
        // Callers POST straight after this returns: re-read the verdict so
        // a `group_enable` or new evidence that landed during the proof
        // wins.
        const fresh = await this.#invoke<SendModeVerdict>(
          "e2ee_send_mode_group",
          { conversationId },
        );
        const provenPlain = verdictMode(fresh) === "group_unconfirmed";
        const mode: ComposerE2EEMode = provenPlain
          ? "plaintext"
          : this.#composerMode(fresh);
        this.#setGroupMode(conversationId, mode, provenPlain);
        return mode;
      }
      // The probe decided: this also ends any hold on a "plaintext"
      this.#setGroupMode(conversationId, "unconfirmed", false);
      return "unconfirmed";
    }
    // The indicator keeps a standing cached proof; the answer does not
    this.#writeGroupModeCached(conversationId, channel, verdict);
    return this.#composerMode(verdict);
  }

  // ================================================================
  // Ephemeral messages: timed sends, deletes, expiry
  //
  // The core owns every decision: who may get a timed message, when a row
  // is gone, what a delete removes. This side asks with the right command,
  // sweeps when told to, and keeps what the app shows in step.
  // ================================================================

  /** The outbox entry's options, or fresh ones for a send without any. */
  #sendOptionsOf(data: E2EEDataMessageSend): E2EESendOptions {
    const options = readE2EESendOptions(data);
    if (options === "invalid") {
      throw new E2EESendRefusedError("invalid_options");
    }
    return options === "none" ? { mid: newMid() } : options;
  }

  /**
   * The server's timer (`ephemeral`, Slice 2) rides the same object as the
   * outbox entry's options, for the plain request only. An encrypted
   * message carries a timer through its options (`ttlS`) alone, so a body
   * that asks for the server's timer without the same timer in its options
   * would go out encrypted and never disappear: refused for good, never
   * stripped. Asked only on the encrypted route; where the send goes plain,
   * `ephemeral` is the plain request's to carry.
   * @param data What `sendMessage` was handed
   * @param options Its options (`#sendOptionsOf`)
   */
  #refuseStrayServerTimer(
    data: E2EEDataMessageSend,
    options: E2EESendOptions,
  ): void {
    const ephemeral = (data as { ephemeral?: unknown }).ephemeral;
    if (ephemeral === undefined) return;
    const ttl =
      typeof ephemeral === "object" && ephemeral !== null
        ? (ephemeral as { ttl_s?: unknown }).ttl_s
        : undefined;
    if (options.ttlS === undefined || ttl !== options.ttlS) {
      throw new E2EESendRefusedError("invalid_options");
    }
  }

  #ephemeralShell(): EphemeralShell {
    return this.#ephShell.get("state") ?? "unknown";
  }

  /**
   * A `_with` command answered as unknown although this shell looked like it
   * had them: an old Android plugin can fail a sweep with a typed error from
   * its engine before it reaches its unknown-command branch, which read as
   * "present". It is an old shell: marked missing for good on this page, so
   * the next send takes the old command. A send without a timer is refused
   * for now and may be retried as it is (the retry goes through
   * `e2ee_encrypt`); a timed one is refused for good, never sent untimed.
   * @param send The options of the refused send
   */
  #withCommandUnknown(send: E2EESendOptions): E2EESendRefusedError {
    this.#withProvedMissing = true;
    this.#noteShell("missing");
    return new E2EESendRefusedError(
      send.ttlS === undefined ? "shell_unknown" : "shell_lacks",
    );
  }

  /**
   * Whether this send goes through the commands that take options. Asked
   * with a sweep when not known yet (it changes nothing, and a shell without
   * it says so), never by trying the send itself. A shell that cannot be
   * asked sends an ordinary message as it always did, and no timed one.
   */
  async #sendsWithOptions(send: E2EESendOptions): Promise<boolean> {
    if (this.#ephemeralShell() === "unknown") await this.#expiry.runNow();
    const shell = this.#ephemeralShell();
    if (shell === "present") return true;
    if (send.ttlS === undefined) return false;
    throw new E2EESendRefusedError(
      shell === "missing" ? "shell_lacks" : "shell_unknown",
    );
  }

  /** What a local echo carries of a send with options. */
  #echoExtras(result: EncryptResult): Partial<HistoryRow> {
    const timed = typeof result.expires_at === "number";
    return {
      ...(result.mid ? { client_mid: result.mid } : {}),
      ...(typeof result.sender_ts === "number"
        ? { sender_ts: result.sender_ts }
        : {}),
      ...(timed ? { eph: true, expires_at: result.expires_at } : {}),
    };
  }

  /**
   * Read a peer's signed listing once because a device of theirs could not
   * honor what was asked, and fetch a bundle if it named a device no send
   * has pinned. Best effort: the retry that follows decides.
   */
  async #freshCapability(peerId: string, bundle: unknown): Promise<unknown> {
    try {
      await this.#reconcileDevices(peerId);
      if (bundle === null && this.#bundleNeeded.has(peerId)) {
        return await this.#api<unknown>("GET", `/e2ee/keys/${peerId}`);
      }
    } catch (error) {
      console.warn("[e2ee] capability refresh failed:", errorName(error));
    }
    return bundle;
  }

  /**
   * Whether the composer may offer a timer in `channel`. Reactive and cheap;
   * a hint only, the core refuses what cannot be honored.
   */
  timedSendAvailable(channel: Channel): TimedSendAvailability {
    const isDm = channel.type === "DirectMessage";
    const peerId = isDm ? this.#peerOf(channel) : undefined;
    const shell = this.#ephemeralShell();
    const peer = peerId ? this.#peerEph.get(peerId) : undefined;
    const answer = timedSendDecision({
      isDm: !!peerId,
      statusLoaded: !!this.status.get("state"),
      selfReady: this.#deviceReady(),
      mode: peerId ? this.sendModes.get(peerId) : undefined,
      shell,
      peer: peer ?? "unknown",
    });
    if (!answer.ok && answer.reason === "loading" && peerId) {
      // Not from inside the caller's computation
      queueMicrotask(() => {
        if (shell === "unknown") this.#expiry.ensureAttempted();
        else if (peer === undefined) this.#refreshPeerEph(peerId);
      });
    }
    return answer;
  }

  /**
   * How many active devices this device last read for a peer (from the
   * same reads as the capability hint), for the words of a `peer_lacks`
   * refusal (`oneDeviceLacks`). Undefined when not read yet.
   */
  peerDeviceCount(peerId: string): number | undefined {
    return this.#peerDevices.get(peerId);
  }

  /** Re-read whether a peer's devices honor ephemeral messages. */
  #refreshPeerEph(peerId: string): void {
    if (this.#disposed || this.#ephemeralShell() !== "present") return;
    if (this.#peerEphLoading.has(peerId)) return;
    if (Date.now() - (this.#peerEphFailedAt.get(peerId) ?? 0) < 10_000) return;
    this.#peerEphLoading.add(peerId);
    void this.conversationState(peerId)
      .then((state) => {
        const support = peerSupport(state);
        if (support === "unknown") throw { type: "malformed" };
        this.#peerEphFailedAt.delete(peerId);
        const devices = activeDevicesIn(state);
        if (devices !== undefined) this.#peerDevices.set(peerId, devices);
        if (this.#peerEph.get(peerId) !== support) {
          this.#peerEph.set(peerId, support);
        }
      })
      .catch(() => {
        this.#peerEphFailedAt.set(peerId, Date.now());
      })
      .finally(() => {
        this.#peerEphLoading.delete(peerId);
      });
  }

  // ---- Sweeping ----

  /** One `e2ee_sweep`, and what it says about this shell. Never rejects. */
  async #sweep(): Promise<SweepAnswer> {
    if (this.#disposed || !this.status.get("state")?.enabled) {
      return { kind: "skipped" };
    }
    this.#watchRemoved();
    try {
      const outcome = await this.#invoke<{
        removed?: unknown;
        next_deadline_ms?: number | null;
      } | null>("e2ee_sweep", {});
      if (!Array.isArray(outcome?.removed)) return { kind: "failed" };
      this.#noteShell("present");
      this.#noteResultRemoved(outcome);
      return { kind: "ok", nextDeadlineMs: outcome.next_deadline_ms ?? null };
    } catch (error) {
      if (isUnknownCommand("e2ee_sweep", error)) {
        // A shell from before this: nothing timed can be stored here
        this.#noteShell("missing");
        this.#unwatchRemoved();
        return { kind: "missing" };
      }
      if (isTypedError(error)) this.#noteShell("present");
      return { kind: "failed" };
    }
  }

  #noteShell(shell: "present" | "missing"): void {
    // A shell that said it does not know a `_with` command stays missing:
    // a later sweep failing with a typed error proves nothing
    if (shell === "present" && this.#withProvedMissing) return;
    if (this.#ephShell.get("state") !== shell) {
      this.#ephShell.set("state", shell);
    }
  }

  #watchVisibility(): void {
    const doc = globalThis.document as Document | undefined;
    if (!doc?.addEventListener) return;
    const listener = () => {
      if (doc.visibilityState === "visible") this.#expiry.resync();
    };
    this.#visibilityListener = listener;
    doc.addEventListener("visibilitychange", listener);
  }

  /** Subscribe to the shell's removal event, once. Quiet on an old shell. */
  #watchRemoved(): void {
    if (this.#removedSubscription || this.#disposed) return;
    const subscription = this.#transport.subscribeMessagesRemoved((payload) =>
      this.#noteRemoved(parseRemoved(payload)),
    );
    this.#removedSubscription = subscription;
    subscription.then(
      () => {
        if (this.#removedSubscription === subscription) {
          this.#removedByEvent = true;
          this.#reReadKnownRows();
        }
      },
      () => {
        if (this.#removedSubscription === subscription) {
          this.#removedSubscription = null;
        }
      },
    );
  }

  #unwatchRemoved(): void {
    const subscription = this.#removedSubscription;
    this.#removedSubscription = null;
    this.#removedByEvent = false;
    void subscription?.then(
      (stop) => stop(),
      () => {},
    );
  }

  #stopEphemeral(): void {
    // Chunked jobs end with the bridge: the running one is cancelled
    this.#chunked.stop();
    this.#expiry.stop();
    this.#retractor.stop();
    this.#unwatchRemoved();
    for (const timer of this.#parkedTimers.values()) clearTimeout(timer);
    this.#parkedTimers.clear();
    const listener = this.#visibilityListener;
    if (listener) {
      this.#visibilityListener = null;
      document.removeEventListener("visibilitychange", listener);
    }
  }

  /** A wipe destroyed the store: nothing of it may be shown, or owed. */
  #forgetEphemeral(userId?: string, deviceId?: string | null): void {
    // The wiped store held every chunked row: queue, progress and the
    // account's daily budget go
    this.#chunked.wipe(userId);
    this.#expiry.reset();
    this.#ownBlobs.clear();
    this.messageMeta.clear();
    this.#peerEph.clear();
    this.#removedIds.clear();
    if (userId && deviceId) {
      new PendingRetracts(
        this.#deviceSharedStorage(),
        userId,
        deviceId,
      ).clear();
    }
  }

  // ---- Removed rows ----

  /**
   * Once the shell's event is live: read back every row this page already
   * knows. An event the shell sent before the subscription took hold (a
   * delete another window processed, a sweep of another caller) never
   * reached this page, and no later event names that row again. Quiet, like
   * any removal re-read: a row still stored is left alone, and nothing here
   * asks for a sweep or reaches the network.
   */
  #reReadKnownRows(): void {
    // Newest first (ids sort as text), at most 200: the rows on screen
    const pairs = [...this.messageMeta]
      .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
      .slice(0, 200)
      .map(([id, meta]): [string, string] => [meta.conversation, id]);
    this.#noteRemoved(pairs);
  }

  /** A result's own list, used only while the shell's event is not live. */
  #noteResultRemoved(result: unknown): void {
    if (this.#removedByEvent) return;
    this.#noteRemoved(parseRemoved(result));
  }

  /**
   * Rows the core may have removed. A cache hint: each id is read back from
   * the store first, and only an encrypted row of that very chat that is
   * really gone, or is a marker line now, leaves the app. So a forged report
   * changes nothing, a second report changes nothing, and nothing here
   * reaches the network.
   */
  #noteRemoved(pairs: [string, string][]): void {
    if (!pairs.length) return;
    this.#removedQueue = this.#removedQueue.then(() =>
      this.#dropRemoved(pairs).catch((error) =>
        console.warn("[e2ee] removal failed:", errorName(error)),
      ),
    );
  }

  async #dropRemoved(pairs: [string, string][]): Promise<void> {
    const byConversation = new Map<
      string,
      { ids: Set<string>; incoming: Set<string> }
    >();
    for (const [conversation, id] of pairs) {
      if (this.#disposed) return;
      const row = await this.#storedRow(conversation, id);
      if (this.#disposed) return;
      const meta = this.messageMeta.get(id);
      const cached = this.#client.messages.has(id);
      // Another chat's row, or a row that is not one of ours
      if (meta ? meta.conversation !== conversation : cached) continue;
      if (cached && !this.isEncryptedMessage(id)) continue;
      if (!meta && !cached) {
        // Nothing of it is shown or known here: a forged report, or a row
        // of a chat not opened on this page. Only remembered as gone, so a
        // history read already under way does not bring it back; no event,
        // no recount of anything.
        if (row === undefined) this.#noteGone(conversation, id);
        continue;
      }

      if (row === "unreadable") {
        // Not known to be gone. A timed row whose time is up is taken off
        // the screen all the same; a later read decides.
        if ((meta?.expiresAt ?? Infinity) > Date.now()) continue;
      } else if (row) {
        const marker = rowMarkerOf(row.kind);
        if (!marker || meta?.marker === marker) continue;
      }

      const channel = this.#knownChannel(conversation);
      if (row !== "unreadable") this.#noteGone(conversation, id);
      this.#dropRow(id, channel?.id ?? conversation);
      if (row && row !== "unreadable" && channel) {
        this.#injectMarker(channel.id, row);
      }
      const removed = byConversation.get(conversation) ?? {
        ids: new Set<string>(),
        incoming: new Set<string>(),
      };
      removed.ids.add(id);
      // Read before the drop above cleared it: only an incoming message
      // (never a marker line, never one's own) was ever counted as unread
      if (meta?.direction === "in" && !meta.marker) removed.incoming.add(id);
      byConversation.set(conversation, removed);
    }
    for (const [conversation, removed] of byConversation) {
      await this.#recomputeNewest(conversation, removed.ids, removed.incoming);
    }
  }

  /** The stored row of one id, if any. Quiet: it must not ask for a sweep. */
  async #storedRow(
    conversation: string,
    id: string,
  ): Promise<HistoryRow | undefined | "unreadable"> {
    try {
      const rows = await this.#invoke<HistoryRow[]>(
        "e2ee_history",
        { peerUserId: conversation, before: cursorAt(id), limit: 1 },
        { quiet: true },
      );
      return rows.find((row) => row.id === id);
    } catch {
      return "unreadable";
    }
  }

  #noteGone(conversation: string, id: string): void {
    this.#forgetIncomingAnchor(id);
    if (this.#removedIds.size >= 5_000) {
      const oldest = this.#removedIds.values().next().value;
      if (oldest !== undefined) this.#removedIds.delete(oldest);
    }
    this.#removedIds.add(`${conversation}/${id}`);
  }

  /** The open channel of a conversation. Never opens or fetches one. */
  #knownChannel(conversation: string): Channel | undefined {
    const group = this.#groupChannel(conversation);
    if (group) return group;
    const resolved = resolveDmConversation(
      conversation,
      this.#client.user?.id,
      this.#client.channels.values(),
    );
    return resolved.kind === "existing" ? resolved.channel : undefined;
  }

  /** Take one row out of the app, with the events everything else hears. */
  #dropRow(id: string, channelId: string): void {
    // The row's chunked jobs stop before it leaves; its local ids are read
    // here, before the delete below takes them away
    this.#chunked.forget(
      (this.attachmentMeta.get(id) ?? []).map((meta) => meta.local_id),
      [id],
    );
    this.attachmentMeta.delete(id);
    this.messageMeta.delete(id);
    this.#rowStatus.delete(id);
    this.#forgetIncomingAnchor(id);
    this.#expiry.forget(id);
    this.#ownBlobs.rowRemoved(id, Date.now());
    if (this.#droppedEncrypted.size >= 5_000) {
      const oldest = this.#droppedEncrypted.values().next().value;
      if (oldest !== undefined) this.#droppedEncrypted.delete(oldest);
    }
    this.#droppedEncrypted.add(id);
    // No object, no trust: an id that stayed trusted would put whatever the
    // server sends under it behind the lock
    this.#seedOnly.delete(id);
    this.#encryptedIds.delete(id);
    if (this.#client.messages.has(id)) this.#evictUntrusted(id);
    else this.#client.emit("messageDeleteId", id, channelId);
    for (const listener of [...this.#rowRemovedListeners]) {
      try {
        listener(id, channelId);
      } catch (error) {
        console.warn("[e2ee] row-removed listener failed:", errorName(error));
      }
    }
  }

  /**
   * Hear every encrypted row this bridge takes out (deleted, or a timed one
   * that ran out), after it was read back from the native store as gone. The
   * only source to believe for an encrypted id: a server `MessageDelete`
   * under such an id says nothing about the row. Not for an object merely
   * replaced by its decrypted copy.
   * @returns Unsubscribe
   */
  onRowRemoved(listener: (id: string, channelId: string) => void): () => void {
    this.#rowRemovedListeners.add(listener);
    return () => {
      this.#rowRemovedListeners.delete(listener);
    };
  }

  /**
   * Show a "deleted" / "expired" line. Announced as a live row only where
   * the open view would put it right, at the end; an older one is in place
   * at the next load. It never notifies (`#inject` sets the silent flag) and
   * never counts as unread or moves the chat.
   */
  #injectMarker(channelId: string, row: HistoryRow): void {
    let newest = true;
    for (const message of this.#client.messages.values()) {
      if (message.channelId !== channelId) continue;
      if (message.id.localeCompare(row.id) === 1) {
        newest = false;
        break;
      }
    }
    this.#inject(channelId, row, newest);
  }

  /** A row read before its removal was processed. Markers never are. */
  #isStaleRow(row: HistoryRow): boolean {
    return (
      row.kind === "text" &&
      this.#removedIds.has(`${row.conversation}/${row.id}`)
    );
  }

  /** Record a row's meta, its timer and, on the sender, its files. */
  #trackMeta(row: HistoryRow): void {
    const meta = messageMetaOf(row);
    if (!meta) return;
    if (!sameMeta(this.messageMeta.get(row.id), meta)) {
      this.messageMeta.set(row.id, meta);
    }
    if (meta.expiresAt === undefined) return;
    this.#expiry.note(row.id, meta.expiresAt);
    if (meta.thisDevice) {
      this.#ownBlobs.track(row.id, meta.expiresAt, this.#blobIdsOf(row.id));
    }
  }

  /**
   * The files of a row this page releases (`#releaseBlobs`). A file above
   * 20 MiB is never among them: native releases those itself, on every own
   * device, and owes the release across a restart.
   */
  #blobIdsOf(id: string): string[] {
    return this.attachmentsFor(id).flatMap((meta) =>
      meta.blob_id && meta.size <= LEGACY_ONE_SHOT ? [meta.blob_id] : [],
    );
  }

  /** The "deleted" / "expired" marker of a row, if it is one. Reactive. */
  rowMarker(messageId: string): E2EERowMarker | undefined {
    return this.messageMeta.get(messageId)?.marker;
  }

  /** When a timed message disappears (Unix ms). Reactive. */
  expiresAt(messageId: string): number | undefined {
    return this.messageMeta.get(messageId)?.expiresAt;
  }

  /**
   * The chat's last message and unread state after rows went away. Only
   * moved back from a row that is gone; marker lines never count. The
   * unread count only goes down, by the removed rows that were incoming
   * (`incoming`) and past the read pointer, so the plain messages of a chat
   * that has both are never taken off it.
   */
  async #recomputeNewest(
    conversation: string,
    removed: Set<string>,
    incoming: Set<string>,
  ): Promise<void> {
    const channel = this.#knownChannel(conversation);
    if (!channel) return;
    try {
      if (channel.lastMessageId && removed.has(channel.lastMessageId)) {
        const newest = await this.#invoke<{ id?: unknown } | null>(
          "e2ee_newest_message",
          { conversation },
        );
        const id = typeof newest?.id === "string" ? newest.id : undefined;
        // A message that arrived meanwhile wins
        if (channel.lastMessageId && removed.has(channel.lastMessageId)) {
          this.#client.channels.updateUnderlyingObject(
            channel.id,
            "lastMessageId",
            id as never,
          );
        }
      }

      if (!this.#client.channelUnreads.has(channel.id)) return;
      const unread = this.#client.channelUnreads.for(channel);
      for (const id of removed) unread.messageMentionIds.delete(id);
      const removedUnread = () =>
        [...incoming].filter((id) => pastPointer(unread.lastMessageId, id))
          .length;
      if (!unread.unreadCount || !removedUnread()) return;
      const rows = await this.#invoke<HistoryRow[]>(
        "e2ee_history",
        { peerUserId: conversation, before: null, limit: 100 },
        { quiet: true },
      );
      // Read again after the wait: a message may have come in, or been read
      if (!unread.unreadCount) return;
      const next = unreadAfterRemoval(
        {
          count: unread.unreadCount,
          hasAttachments: !!unread.unreadHasAttachments,
        },
        removedUnread(),
        unread.lastMessageId,
        rows,
      );
      if (
        next.count === unread.unreadCount &&
        next.hasAttachments === !!unread.unreadHasAttachments
      ) {
        return;
      }
      this.#client.channelUnreads.updateUnderlyingObject(
        channel.id,
        "unreadCount",
        next.count,
      );
      this.#client.channelUnreads.updateUnderlyingObject(
        channel.id,
        "unreadHasAttachments",
        next.hasAttachments,
      );
    } catch (error) {
      console.warn("[e2ee] newest recompute failed:", errorName(error));
    }
  }

  /** A decrypt that showed nothing (`silentAction`). */
  #onSilentOutcome(
    outcome: { silent?: string; conversation?: string; row_id?: string },
    sender: unknown,
  ): void {
    // A receipt: `conversation` only when a status changed. Never unread,
    // never a reorder, also when it came from my own device (D5)
    if (outcome.silent === "receipt") {
      this.#onReceiptApplied(outcome.conversation);
      return;
    }
    const action = silentAction(outcome);
    if (action.kind === "reconcile_sender") {
      if (typeof sender === "string" && sender) this.#reconcileParked(sender);
      return;
    }
    if (action.kind !== "expired_line") return;

    const { conversation, rowId } = action;
    void this.#refreshMode(conversation);
    if (!rowId) return;
    // Caught here: one failure must not stop the queue for every removal
    this.#removedQueue = this.#removedQueue
      .then(async () => {
        const row = await this.#storedRow(conversation, rowId);
        const channel = this.#knownChannel(conversation);
        if (!row || row === "unreadable" || !channel || this.#disposed) return;
        if (!rowMarkerOf(row.kind)) return;
        // The one line is renewed under the same id: never a second row
        if (this.isEncryptedMessage(row.id)) this.#trackMeta(row);
        else this.#injectMarker(channel.id, row);
      })
      .catch((error) =>
        console.warn("[e2ee] expired line failed:", errorName(error)),
      );
  }

  /**
   * A delete is parked until its sender's device is proved: read their
   * listing. At most once per 30 s and sender, so a burst of deletes is not
   * a burst of listings; the last one is still followed by one.
   */
  #reconcileParked(sender: string): void {
    if (this.#parkedTimers.has(sender) || this.#disposed) return;
    const wait =
      (this.#parkedReconcileAt.get(sender) ?? -Infinity) + 30_000 - Date.now();
    const run = () => {
      this.#parkedTimers.delete(sender);
      this.#parkedReconcileAt.set(sender, Date.now());
      void this.#reconcileDevices(sender).catch((error) =>
        console.warn("[e2ee] parked delete reconcile:", errorName(error)),
      );
    };
    if (wait <= 0) run();
    else this.#parkedTimers.set(sender, setTimeout(run, wait));
  }

  // ---- Message status (Slice 3): encrypted receipts in 1:1 DMs ----
  //
  // The core builds every receipt and picks its devices. This side decides
  // WHETHER one may be built, from four answers that must all be yes (A-M8,
  // fail closed): the user's own setting, the server's combined answer for
  // the DM, the feature, and a peer device that applies receipts (D1). It
  // decides WHEN through `e2eeReceipts.ts`, posts each built payload once,
  // at once, to the control route, and confirms it only when the server
  // queued it for every device of the peer (C2 FIX ROUND).

  /** Delivered after an incoming decrypt; opened from `noteOpened`. */
  #receipts = createReceiptScheduler({
    delayMs: RECEIPT_DELIVERED_DELAY_MS,
    send: (conversation, kind, rowId) => {
      const pointers =
        kind === "delivered"
          ? { deliveredTo: rowId, openedTo: null }
          : { deliveredTo: null, openedTo: rowId };
      void this.#queueReceipt(conversation, () =>
        this.#postReceipt(conversation, pointers, false),
      );
    },
  });
  /** Off for the rest of this page: no route, no command, a bad argument. */
  #receiptsOff = false;
  /** Conversations the core said are not encrypted DMs here. */
  #receiptsStopped = new Set<string>();
  /** One build and post at a time per conversation. */
  #receiptChains = new Map<string, Promise<void>>();
  /** Conversations with a receipt asked for (cancelled when turned off). */
  #receiptNoted = new Set<string>();
  /** A receipt was not confirmed: resent on reconnect (and after a failure). */
  #receiptsOwed = new Set<string>();
  #receiptResentAt = new Map<string, number>();
  #receiptResendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The opened row this device last confirmed, per conversation. */
  #openedConfirmed = new Map<string, string>();
  /** `noteOpened` lookups running (a call meanwhile is dropped). */
  #openedResolving = new Set<string>();
  /**
   * The newest row this page has shown per chat (any kind), from
   * `#inject`: the bound an opened receipt takes when it is asked for.
   * Plain, not reactive: `noteOpened` may run inside a view's effect.
   */
  #newestShown = new Map<string, RowPosition>();
  /** The newest incoming text row per chat, when known (LOW-7). */
  #incomingAnchor = new Map<string, RowPosition>();
  /** The status half of each DM's conversation state (reactive). */
  readonly #receiptViews = new ReactiveMap<string, ReceiptView>();
  #receiptViewLoads = new Map<string, Promise<void>>();
  #receiptViewAgain = new Set<string>();
  /** `HistoryMessage.status` of own rows, by row id (reactive). */
  readonly #rowStatus = new ReactiveMap<string, "delivered" | "opened">();
  /**
   * Mids of own DM messages whose POST is running or failed on this page.
   * Such a row shows no mark (C2 rule 8): a pointer covers rows by local
   * order, so it could cover a row the peer never got.
   */
  readonly #unpostedMids = new ReactiveMap<string, true>();
  /** The value this device last set for the setting; unset = not set here. */
  #ownStatusSetting: boolean | undefined;
  /** When each DM's combined answer was last asked for (this connect). */
  #combinedAskedAt = new Map<string, number>();
  /** DMs whose combined answer was read from the server on this connect. */
  readonly #combinedFresh = new ReactiveMap<string, true>();
  /** Combined-answer reads running, per DM, shared by every waiter. */
  #combinedReads = new Map<string, Promise<void>>();
  /** Bumped by every connect and disconnect (`#resetStatusConnect`). */
  #statusConnect = 0;
  /**
   * The opened row this device last BUILT a payload for, per conversation,
   * confirmed or not: not built again until a reconnect or a newer row
   * (each build spends a message key and a POST).
   */
  #openedBuilt = new Map<string, string>();
  /** `sloga-e2ee-status`; undefined = not opened yet, null = unavailable. */
  #statusChannel: BroadcastChannel | null | undefined;

  // isPlainConversation (stoat.js adapter): proven plain DMs, per connect
  /** This connect's startup (seed included) settled the plain question. */
  #plainLoaded = false;
  /** Bumped by every connect and disconnect: an older proof is void. */
  #plainGeneration = 0;
  /** Peers whose DM is proven plain on this connect. */
  #plainProven = new Set<string>();
  #plainProving = new Set<string>();
  /** Peers seen encrypted on this page (an envelope, a row, a send). */
  #notPlain = new Set<string>();
  /** The seed or an injected row ever put an encrypted id on this page. */
  #envelopeIdsSeen = false;

  /**
   * The encrypted status mark of an own row in a 1:1 DM. Reactive. `undefined`
   * means no encrypted mark: not an own encrypted row with a mid, a POST of
   * it running or failed here, the user's setting off, the feature not
   * advertised, the combined answer off or unknown, no device of the peer
   * applies receipts, or no authenticated receipt from the peer yet in this
   * conversation (A-m6).
   */
  messageStatus(rowId: string): Accessor<EncryptedMessageStatus | undefined> {
    this.#statusBroadcast();
    return () => this.#statusOfRow(rowId);
  }

  #statusOfRow(rowId: string): EncryptedMessageStatus | undefined {
    const meta = this.messageMeta.get(rowId);
    if (!meta || meta.direction !== "out" || !meta.mid || meta.marker) {
      return undefined;
    }
    if (!this.isEncryptedMessage(rowId) || this.#unpostedMids.has(meta.mid)) {
      return undefined;
    }
    const conversation = meta.conversation;
    if (!this.#ownStatusOn() || !this.#statusSupported()) return undefined;
    const channel = this.#statusDm(conversation);
    if (!channel) return undefined;
    const combined = this.#combinedAnswer(channel);
    if (combined === undefined) this.#requestCombined(channel);
    if (combined !== true) return undefined;
    const view = this.#receiptViews.get(conversation);
    if (!view) {
      this.#requestReceiptView(conversation);
      return undefined;
    }
    if (!view.capable || !view.seen) return undefined;
    const row = { id: rowId, createdAt: meta.createdAt };
    const stored = this.#rowStatus.get(rowId);
    if (stored === "opened" || pointerCovers(view.opened, row)) {
      return "opened";
    }
    if (stored === "delivered" || pointerCovers(view.delivered, row)) {
      return "delivered";
    }
    return "sent";
  }

  /**
   * Whether this device may send encrypted receipts in a 1:1 DM now (all of
   * A-M8, and a peer device that applies them). `conversation` is the
   * peer's user id. Reactive where its inputs are.
   */
  receiptsEnabledFor(conversation: string): boolean {
    if (typeof conversation !== "string" || !conversation) return false;
    if (!this.#receiptViews.has(conversation)) {
      this.#requestReceiptView(conversation);
    }
    return this.#receiptDm(conversation) !== undefined;
  }

  /**
   * The chat with `conversation` (the peer's user id) is opened at the D5
   * moment: report its newest incoming message as opened, when receipts may
   * be sent. Never throws.
   *
   * The row is bounded at THIS call (MINOR-4): never newer than the newest
   * row this page had shown for the chat when it was called, nor than
   * `shownUpTo` (optional: the id of the newest message the view shows) when
   * given. A message that arrives while the row is being looked up is never
   * named. A call made while a lookup runs is dropped, not queued: the next
   * call after it carries its own bound.
   */
  noteOpened(conversation: string, shownUpTo?: string): void {
    if (typeof conversation !== "string" || !conversation) return;
    if (!this.#mayAskForReceipt(conversation)) return;
    if (this.#openedResolving.has(conversation)) return;
    const bound = this.#openedBound(conversation, shownUpTo);
    if (!bound) return;
    // Cheap skips first (LOW-7): the bound itself already reported or built
    if (
      this.#openedConfirmed.get(conversation) === bound.id ||
      this.#openedBuilt.get(conversation) === bound.id
    ) {
      return;
    }
    this.#openedResolving.add(conversation);
    void this.#newestIncomingRow(conversation, bound)
      .then((rowId) => {
        if (!rowId || this.#openedConfirmed.get(conversation) === rowId) return;
        // Built already on this connect (MINOR-8): its POST or confirm is
        // what failed, and a rebuild would only spend another key
        if (this.#openedBuilt.get(conversation) === rowId) return;
        if (!this.#mayAskForReceipt(conversation)) return;
        this.#receiptNoted.add(conversation);
        this.#receipts.noteOpened(conversation, rowId);
      })
      .catch((error) =>
        console.warn("[e2ee] opened receipt failed:", errorName(error)),
      )
      .finally(() => this.#openedResolving.delete(conversation));
  }

  /**
   * The newest row an opened receipt may name, fixed when `noteOpened` is
   * called: the newest row this page had shown for the chat, or the
   * caller's `shownUpTo` when that is older. Undefined (nothing named) when
   * the page shows nothing of the chat, or `shownUpTo` is not a row of it.
   */
  #openedBound(
    conversation: string,
    shownUpTo: string | undefined,
  ): RowPosition | undefined {
    let bound = this.#newestShown.get(conversation);
    if (shownUpTo !== undefined) {
      const meta =
        typeof shownUpTo === "string"
          ? this.messageMeta.get(shownUpTo)
          : undefined;
      if (!meta || meta.conversation !== conversation) return undefined;
      const shown = { id: shownUpTo, createdAt: meta.createdAt };
      if (!bound || rowAfter(bound, shown)) bound = shown;
    }
    return bound;
  }

  /**
   * The value of the message status setting this device just set. It wins
   * over the server's echo where that still says on (A-M8): a stale echo
   * can never turn receipts back on. Off also drops every receipt waiting.
   */
  noteOwnMessageStatusSetting(on: boolean): void {
    this.#ownStatusSetting = on === true;
    if (on === true) return;
    for (const conversation of this.#receiptNoted) {
      this.#receipts.cancel(conversation);
    }
    this.#receiptNoted.clear();
  }

  /**
   * stoat.js adapter: whether a 1:1 DM is proven plain on this device, so
   * the plain routes may report delivered and opened for it. `true` only
   * for a DM with no encrypted history, no seeded or restored row and a
   * plaintext verdict, and never before this connect's startup (the seed
   * included) has settled. `undefined` = not known yet; `false` = not plain.
   */
  isPlainConversation(channelId: string): boolean | undefined {
    const channel = this.#client.channels.get(channelId);
    if (channel?.type !== "DirectMessage" || this.#disposed) return false;
    if (!this.#plainLoaded) return undefined;
    const status = this.status.get("state");
    if (!status) return undefined;
    // No store: nothing encrypted can be shown here, unless this page
    // already put an encrypted id somewhere (a wipe since)
    if (!status.enabled) return !this.#envelopeIdsSeen;
    const peer = this.#peerOf(channel);
    if (!peer || this.#notPlain.has(peer)) return false;
    if (this.#plainProven.has(peer)) {
      return this.sendModes.get(peer) === "plaintext";
    }
    this.#provePlainSoon(channel, peer);
    return undefined;
  }

  /** The user's own setting: on, and not turned off from this device. */
  #ownStatusOn(): boolean {
    if (this.#ownStatusSetting === false) return false;
    return this.#client.user?.messageStatusSetting === true;
  }

  /** `messageStatusSupported()`; false on a client without it. */
  #statusSupported(): boolean {
    const client = this.#client as Partial<
      Pick<Client, "messageStatusSupported">
    >;
    try {
      return (
        typeof client.messageStatusSupported === "function" &&
        client.messageStatusSupported() === true
      );
    } catch {
      return false;
    }
  }

  /**
   * The server's combined answer for a DM; undefined = unknown. An answer
   * not read from the server on THIS connect is unknown: stoat.js keeps an
   * `enabled: true` across a Ready, and a peer turning status off or a block
   * while this socket was down sends nothing that is replayed (A-M8).
   */
  #combinedAnswer(channel: Channel): boolean | undefined {
    if (!this.#combinedFresh.has(channel.id)) return undefined;
    const statuses = (this.#client as Partial<Pick<Client, "channelStatus">>)
      .channelStatus;
    const enabled = statuses?.get(channel.id)?.enabled;
    return typeof enabled === "boolean" ? enabled : undefined;
  }

  /** The 1:1 DM a conversation id names; never note-to-self or a group. */
  #statusDm(conversation: string): Channel | undefined {
    if (!conversation || conversation === this.#client.user?.id) {
      return undefined;
    }
    const channel = this.#knownChannel(conversation);
    return channel?.type === "DirectMessage" ? channel : undefined;
  }

  /**
   * The checks that need nothing loaded: this page and device may send, the
   * user's setting is on, the feature is advertised, the DM exists, and the
   * combined answer is not known to be off.
   */
  #mayAskForReceipt(conversation: string): Channel | undefined {
    if (this.#disposed || this.#receiptsOff) return undefined;
    if (this.#receiptsStopped.has(conversation)) return undefined;
    if (!this.#deviceReady()) return undefined;
    if (
      this.storeOwnedByAnotherAccount.has("state") ||
      this.deviceOwnedElsewhere.has("state")
    ) {
      return undefined;
    }
    if (!this.#ownStatusOn() || !this.#statusSupported()) return undefined;
    // As stoat.js's own gate: never to a bot, never across a block
    const peer = this.#client.users.get(conversation);
    if (peer?.bot) return undefined;
    if (
      peer?.relationship === "Blocked" ||
      peer?.relationship === "BlockedOther"
    ) {
      return undefined;
    }
    const channel = this.#statusDm(conversation);
    if (!channel || this.#combinedAnswer(channel) === false) return undefined;
    return channel;
  }

  /** The DM a receipt may be built for now (A-M8, all of it), if any. */
  #receiptDm(conversation: string): Channel | undefined {
    const channel = this.#mayAskForReceipt(conversation);
    if (!channel || this.#combinedAnswer(channel) !== true) return undefined;
    return this.#receiptViews.get(conversation)?.capable === true
      ? channel
      : undefined;
  }

  /** Ask for what the send gate needs: the combined answer, the state. */
  async #ensureStatusKnown(
    channel: Channel,
    conversation: string,
  ): Promise<void> {
    const waits: Promise<unknown>[] = [this.#confirmCombined(channel)];
    const view = this.#receiptViews.get(conversation);
    if (!view || Date.now() - view.at >= RECEIPT_VIEW_MAX_AGE_MS) {
      waits.push(this.#loadReceiptView(conversation));
    }
    await Promise.all(waits);
  }

  /**
   * Read a DM's combined answer from the server once on this connect (then
   * at most every 30 s while it stays unknown). It counts as read only when
   * the read settled without an error on the connect that started it;
   * events that land later keep the stored answer current.
   */
  //
  // A read already running is shared and awaited (LOW-5): a receipt that
  // races it waits for its answer instead of reading "unknown".
  //
  // 🔴 COUPLING (LOW-6): "read" here means `fetchStatus()` settled without
  // throwing and an answer is stored, NOT "the server answered". That holds
  // only while stoat.js `Channel.fetchStatus` (stoat.js
  // `src/classes/Channel.ts`, ~2212-2253: the early returns with no request,
  // and the reply dropped when the status changed meanwhile) never resolves
  // on a path that leaves an earlier connect's `enabled: true` in place for a
  // DM this gate can send to, and while `Client.noteReadyChannels`
  // (`src/Client.ts`, ~1144-1168) keeps such entries across a Ready. Today
  // every no-request path is one this gate refuses anyway (feature off, not
  // a 1:1 DM, my setting off stores `false`). A change to either function
  // must re-check this, or a stale `true` reads as fresh.
  #confirmCombined(channel: Channel): Promise<void> {
    if (this.#combinedFresh.has(channel.id)) return Promise.resolve();
    const running = this.#combinedReads.get(channel.id);
    if (running) return running;
    const asked = this.#combinedAskedAt.get(channel.id);
    if (asked !== undefined && Date.now() - asked < RECEIPT_RESEND_FLOOR_MS) {
      return Promise.resolve();
    }
    const fetchStatus = (channel as Partial<Pick<Channel, "fetchStatus">>)
      .fetchStatus;
    if (typeof fetchStatus !== "function") return Promise.resolve();
    this.#combinedAskedAt.set(channel.id, Date.now());
    const connect = this.#statusConnect;
    const read = (async () => {
      try {
        await fetchStatus.call(channel);
      } catch (error) {
        console.warn("[e2ee] status read failed:", errorName(error));
        return;
      }
      if (connect !== this.#statusConnect || this.#disposed) return;
      // A read that stored nothing (its reply dropped for a newer change,
      // or never sent) leaves it unknown, to be asked again after 30 s
      const statuses = (this.#client as Partial<Pick<Client, "channelStatus">>)
        .channelStatus;
      if (typeof statuses?.get(channel.id)?.enabled === "boolean") {
        this.#combinedFresh.set(channel.id, true);
      }
    })().finally(() => {
      if (this.#combinedReads.get(channel.id) === read) {
        this.#combinedReads.delete(channel.id);
      }
    });
    this.#combinedReads.set(channel.id, read);
    return read;
  }

  /** A combined-answer read for a mark: later, never inside the computation. */
  #requestCombined(channel: Channel): void {
    if (this.#combinedFresh.has(channel.id) || this.#disposed) return;
    queueMicrotask(() => void this.#confirmCombined(channel));
  }

  /**
   * A connect or a disconnect: every combined answer must be read again
   * (MAJOR-3), and an opened built but not confirmed may be built again.
   */
  #resetStatusConnect(): void {
    this.#statusConnect++;
    this.#combinedFresh.clear();
    this.#combinedAskedAt.clear();
    this.#combinedReads.clear();
    this.#openedBuilt.clear();
    this.#incomingAnchor.clear();
  }

  /** A newer incoming row of a chat (a lookup or a decrypt): cache it. */
  #noteIncomingAnchor(conversation: string, at: RowPosition): void {
    const cached = this.#incomingAnchor.get(conversation);
    if (!cached || rowAfter(at, cached)) {
      this.#incomingAnchor.set(conversation, at);
    }
  }

  /** A row went away: a cached anchor naming it is forgotten. */
  #forgetIncomingAnchor(id: string): void {
    for (const [conversation, cached] of this.#incomingAnchor) {
      if (cached.id === id) this.#incomingAnchor.delete(conversation);
    }
  }

  /** Read a conversation's status from the core (single-flight). */
  #loadReceiptView(conversation: string): Promise<void> {
    const running = this.#receiptViewLoads.get(conversation);
    if (running) {
      this.#receiptViewAgain.add(conversation);
      return running;
    }
    const run = this.conversationState(conversation)
      .then((state) => {
        if (this.#disposed) return;
        this.#receiptViews.set(conversation, receiptViewOf(state, Date.now()));
      })
      .catch((error: unknown) =>
        console.warn(
          "[e2ee] conversation status read failed:",
          errorName(error),
        ),
      )
      .finally(() => {
        this.#receiptViewLoads.delete(conversation);
        if (this.#receiptViewAgain.delete(conversation)) {
          void this.#loadReceiptView(conversation);
        }
      });
    this.#receiptViewLoads.set(conversation, run);
    return run;
  }

  /** A read for a mark: later, never inside the computation asking. */
  #requestReceiptView(conversation: string): void {
    if (this.#receiptViewLoads.has(conversation) || this.#disposed) return;
    if (this.status.get("state")?.enabled !== true) return;
    if (!this.#statusDm(conversation)) return;
    queueMicrotask(() => {
      if (!this.#receiptViews.has(conversation)) {
        void this.#loadReceiptView(conversation);
      }
    });
  }

  /** An incoming message decrypted in a 1:1 DM: delivered, after a pause. */
  #noteIncomingReceipt(conversation: string, rowId: string): void {
    const channel = this.#mayAskForReceipt(conversation);
    if (!channel) return;
    void this.#ensureStatusKnown(channel, conversation);
    this.#receiptNoted.add(conversation);
    this.#receipts.noteIncoming(conversation, rowId);
  }

  /**
   * The newest incoming message of a conversation, from the native store,
   * however many of my own rows came after it: paged back to the start of
   * the history if need be (there is no native read for it). Text rows only
   * (live timed ones included): the core resolves a pointer to the newest
   * incoming text row with a mid at or before it, so no other kind could
   * name a newer row, and one of my rows is refused.
   */
  //
  // Bounded by `bound` (MINOR-4): a newer incoming row is passed over. The
  // newest incoming row is cached per chat (LOW-7) when a lookup finds it
  // or a decrypt brings it, and forgotten on a delete of it, a reconnect and
  // a wipe; a cached row within the bound is used without reading anything.
  async #newestIncomingRow(
    conversation: string,
    bound: RowPosition,
  ): Promise<string | undefined> {
    const cached = this.#incomingAnchor.get(conversation);
    if (cached && !rowAfter(cached, bound)) return cached.id;
    let before: string | null = null;
    let newerSeen = false;
    for (;;) {
      const rows: HistoryRow[] = await this.#invoke<HistoryRow[]>(
        "e2ee_history",
        { peerUserId: conversation, before, limit: RECEIPT_HISTORY_PAGE },
        { quiet: true },
      );
      for (const row of rows) {
        if (row.direction !== "in" || row.kind !== "text") continue;
        if (this.#isStaleRow(row)) continue;
        const at = { id: row.id, createdAt: row.created_at };
        if (rowAfter(at, bound)) {
          newerSeen = true;
          continue;
        }
        // The newest of all only when nothing newer was passed over
        if (!newerSeen) this.#noteIncomingAnchor(conversation, at);
        return row.id;
      }
      const oldest = rows.at(-1)?.id;
      // The start of the history, or a page that did not move back
      if (rows.length < RECEIPT_HISTORY_PAGE || !oldest || oldest === before) {
        return undefined;
      }
      if (this.#disposed) return undefined;
      before = oldest;
    }
  }

  #queueReceipt(conversation: string, run: () => Promise<void>): Promise<void> {
    const next = (this.#receiptChains.get(conversation) ?? Promise.resolve())
      .then(run)
      .catch((error: unknown) =>
        console.warn("[e2ee] receipt failed:", errorName(error)),
      );
    this.#receiptChains.set(conversation, next);
    void next.then(() => {
      if (this.#receiptChains.get(conversation) === next) {
        this.#receiptChains.delete(conversation);
      }
    });
    return next;
  }

  /**
   * Build one receipt and post it once, now. Every gate is checked again
   * here, after any wait. A 2xx reply's receipts always reach the core (its
   * caps clear only from them, C3); the build is confirmed only when every
   * device of the peer got it. Nothing built is ever held or posted twice.
   */
  async #postReceipt(
    conversation: string,
    pointers: { deliveredTo: string | null; openedTo: string | null },
    resend: boolean,
  ): Promise<void> {
    const channel = this.#mayAskForReceipt(conversation);
    if (!channel) return;
    await this.#ensureStatusKnown(channel, conversation);
    if (!this.#receiptDm(conversation)) return;
    const selfUserId = this.#client.user?.id;
    if (!selfUserId) return;

    let built: BuiltReceipts | null;
    try {
      built = await this.#invoke<BuiltReceipts | null>("e2ee_send_receipts", {
        conversation,
        selfUserId,
        deliveredTo: pointers.deliveredTo,
        openedTo: pointers.openedTo,
        resend,
      });
    } catch (error) {
      this.#onReceiptRefused("e2ee_send_receipts", conversation, error);
      return;
    }
    const payload = built?.payload;
    if (!built || !payload) {
      // Nothing newer to say (or the core's own resend floor)
      if (resend) this.#receiptsOwed.delete(conversation);
      return;
    }
    if (pointers.openedTo) {
      this.#openedBuilt.set(conversation, pointers.openedTo);
    }
    // Checked again after the build: a setting turned off (or a session
    // ended) meanwhile wins. The build is dropped, never held; unposted, it
    // only spends a message key, and the core caps how many
    if (this.#disposed || !this.#receiptDm(conversation)) return;

    let receipts: unknown;
    try {
      const reply = await this.#api<{ receipts?: unknown } | undefined>(
        "POST",
        RECEIPT_ROUTE,
        payload,
        undefined,
        // A 429 is not waited out and posted again: once, now, or not at all
        { maxRetries: 0 },
      );
      receipts = reply?.receipts;
    } catch (error) {
      const failure = receiptPostFailure(error);
      if (failure === "no_route") this.#turnReceiptsOff("no control route");
      else if (failure === "retry") this.#oweReceipt(conversation, !resend);
      console.warn("[e2ee] receipt post failed:", errorName(error));
      return;
    }

    // Before, and whatever happens to, the confirm (C3 re-review MINOR-2)
    const revoked = await this.#noteReceipts(receipts);
    if (revoked.length) void this.#refreshMode(conversation);

    if (!queuedForEveryPeerDevice(payload, receipts, conversation)) {
      this.#oweReceipt(conversation, false);
      return;
    }
    try {
      await this.#invoke("e2ee_confirm_receipts", {
        conversation,
        deliveredTo:
          typeof built.delivered_to === "string" ? built.delivered_to : null,
        openedTo: typeof built.opened_to === "string" ? built.opened_to : null,
      });
    } catch (error) {
      this.#onReceiptRefused("e2ee_confirm_receipts", conversation, error);
      return;
    }
    this.#receiptsOwed.delete(conversation);
    if (pointers.openedTo) {
      this.#openedConfirmed.set(conversation, pointers.openedTo);
    }
  }

  /**
   * Hand a POST reply's receipts to the core, as every 2xx POST of an
   * envelope must (revocations, and the receipt caps, C3). Never throws;
   * resolves with the devices the core revoked.
   */
  async #noteReceipts(receipts: unknown): Promise<string[]> {
    if (!Array.isArray(receipts)) return [];
    try {
      const revoked = await this.#invoke<unknown>("e2ee_handle_receipts", {
        receipts,
      });
      return stringList(revoked);
    } catch (error) {
      console.warn("[e2ee] receipt handling failed:", errorName(error));
      return [];
    }
  }

  #onReceiptRefused(
    command: string,
    conversation: string,
    error: unknown,
  ): void {
    const refusal = receiptRefusal(command, error);
    if (refusal === "off") this.#turnReceiptsOff(command);
    else if (refusal === "stop") this.#receiptsStopped.add(conversation);
    console.warn(`[e2ee] ${command} refused:`, errorName(error));
  }

  /** Receipts stop for the rest of this page. Never turned back on. */
  #turnReceiptsOff(why: string): void {
    if (this.#receiptsOff) return;
    this.#receiptsOff = true;
    for (const conversation of this.#receiptNoted) {
      this.#receipts.cancel(conversation);
    }
    this.#receiptNoted.clear();
    for (const timer of this.#receiptResendTimers.values()) {
      clearTimeout(timer);
    }
    this.#receiptResendTimers.clear();
    this.#receiptsOwed.clear();
    console.warn("[e2ee] encrypted receipts off for this session:", why);
  }

  /** A receipt was not confirmed; `schedule`: also resend in 30 s. */
  #oweReceipt(conversation: string, schedule: boolean): void {
    if (this.#receiptsOff || this.#disposed) return;
    this.#receiptsOwed.add(conversation);
    if (schedule) this.#scheduleResend(conversation);
  }

  #scheduleResend(conversation: string): void {
    if (this.#receiptResendTimers.has(conversation)) return;
    const last = this.#receiptResentAt.get(conversation) ?? -Infinity;
    const wait = Math.max(
      RECEIPT_RESEND_FLOOR_MS,
      last + RECEIPT_RESEND_FLOOR_MS - Date.now(),
    );
    this.#receiptResendTimers.set(
      conversation,
      setTimeout(() => {
        this.#receiptResendTimers.delete(conversation);
        this.#resendReceipts(conversation);
      }, wait),
    );
  }

  /**
   * Repeat what this device confirmed for a conversation that owes a
   * receipt (`resend: true`, no pointers): at most once per 30 s.
   */
  #resendReceipts(conversation: string): void {
    if (!this.#receiptsOwed.has(conversation) || this.#receiptsOff) return;
    const last = this.#receiptResentAt.get(conversation);
    if (last !== undefined && Date.now() - last < RECEIPT_RESEND_FLOOR_MS) {
      this.#scheduleResend(conversation);
      return;
    }
    this.#receiptResentAt.set(conversation, Date.now());
    void this.#queueReceipt(conversation, () =>
      this.#postReceipt(
        conversation,
        { deliveredTo: null, openedTo: null },
        true,
      ),
    );
  }

  /** A receipt from the peer (or one of my devices) changed a status. */
  #onReceiptApplied(conversation: unknown): void {
    if (typeof conversation !== "string" || !conversation) return;
    void this.#loadReceiptView(conversation).then(() => {
      try {
        this.#statusBroadcast()?.postMessage({ conversation });
      } catch {
        // Closed meanwhile: the other windows read it on their next look
      }
    });
  }

  /**
   * `sloga-e2ee-status`, opened on first use: every window that shows a
   * mark re-reads a conversation's status when another window says its
   * status changed. Unavailable where there is no BroadcastChannel.
   */
  #statusBroadcast(): BroadcastChannel | null {
    if (this.#statusChannel !== undefined) return this.#statusChannel;
    this.#statusChannel = null;
    if (this.#disposed || typeof BroadcastChannel !== "function") return null;
    try {
      const channel = new BroadcastChannel(STATUS_CHANNEL_NAME);
      channel.onmessage = (event: MessageEvent) => {
        const conversation = (event.data as { conversation?: unknown } | null)
          ?.conversation;
        if (typeof conversation === "string" && conversation) {
          if (!this.#disposed) void this.#loadReceiptView(conversation);
        }
      };
      // Node keeps a process alive on an open channel; a browser has no unref
      (channel as { unref?: () => void }).unref?.();
      this.#statusChannel = channel;
    } catch {
      this.#statusChannel = null;
    }
    return this.#statusChannel;
  }

  /** `client.reportUnreadDelivered()`, on a client that has it. */
  #reportUnreadDelivered(): void {
    const client = this.#client as Partial<
      Pick<Client, "reportUnreadDelivered">
    >;
    if (typeof client.reportUnreadDelivered !== "function") return;
    try {
      client.reportUnreadDelivered();
    } catch (error) {
      console.warn("[e2ee] unread delivered pass failed:", errorName(error));
    }
  }

  /** This conversation is (or turned) encrypted: never plain on this page. */
  #markNotPlain(peer: unknown): void {
    if (typeof peer !== "string" || !peer) return;
    this.#notPlain.add(peer);
    this.#plainProven.delete(peer);
  }

  /** A connect or disconnect: every plain proof waits for the next startup. */
  #resetPlain(): void {
    this.#plainGeneration++;
    this.#plainLoaded = false;
    this.#plainProven.clear();
  }

  /** The startup of an unprovisioned device settled: nothing to seed. */
  #plainSettledUnprovisioned(): void {
    this.#plainLoaded = true;
    this.#reportUnreadDelivered();
  }

  /**
   * After this connect's conversation-order seed: prove each plain DM, then
   * let stoat.js report what was delivered while away, and resend what is
   * owed. Stops when a newer connect started.
   */
  async #afterSeed(generation: number): Promise<void> {
    const plainGeneration = this.#plainGeneration;
    const current = () =>
      generation === this.#seedGeneration &&
      plainGeneration === this.#plainGeneration &&
      !this.#disposed &&
      this.status.get("state")?.enabled === true &&
      !this.storeOwnedByAnotherAccount.has("state") &&
      !this.deviceOwnedElsewhere.has("state");
    if (!current()) return;
    for (const channel of [...this.#client.channels.values()]) {
      if (channel.type !== "DirectMessage") continue;
      const peer = this.#peerOf(channel);
      if (!peer) continue;
      const mode = this.sendModes.get(peer);
      if (mode !== undefined && mode !== "plaintext") {
        this.#markNotPlain(peer);
        continue;
      }
      try {
        await this.#provePlain(channel, peer, plainGeneration);
      } catch (error) {
        console.warn("[e2ee] plain proof failed:", errorName(error));
      }
      if (!current()) return;
    }
    this.#plainLoaded = true;
    this.#reportUnreadDelivered();
    for (const conversation of [...this.#receiptsOwed]) {
      this.#resendReceipts(conversation);
    }
  }

  /** A DM nobody proved yet on this connect (a new one): prove it now. */
  #provePlainSoon(channel: Channel, peer: string): void {
    if (this.#plainProving.has(peer)) return;
    this.#plainProving.add(peer);
    void this.#provePlain(channel, peer, this.#plainGeneration)
      .then((proven) => {
        if (proven) this.#reportUnreadDelivered();
      })
      .catch((error) =>
        console.warn("[e2ee] plain proof failed:", errorName(error)),
      )
      .finally(() => this.#plainProving.delete(peer));
  }

  /**
   * Plain = the native verdict is `plaintext` AND the native store holds no
   * row of the conversation at all (nothing received, sent, seeded or
   * restored), read fresh, with nothing on this page saying otherwise.
   */
  async #provePlain(
    channel: Channel,
    peer: string,
    generation: number,
  ): Promise<boolean> {
    const current = () =>
      generation === this.#plainGeneration &&
      !this.#disposed &&
      !this.#notPlain.has(peer) &&
      this.status.get("state")?.enabled === true;
    if (!current()) return false;
    const mode = await this.sendModeNowFor(channel);
    if (!current()) return false;
    if (mode !== "plaintext") {
      this.#markNotPlain(peer);
      return false;
    }
    const rows = await this.#invoke<HistoryRow[]>(
      "e2ee_history",
      { peerUserId: peer, before: null, limit: 1 },
      { quiet: true },
    );
    if (!current()) return false;
    // Any stored row (a downgraded chat keeps its encrypted history)
    if (rows.length || this.sendModes.get(peer) !== "plaintext") {
      this.#markNotPlain(peer);
      return false;
    }
    this.#plainProven.add(peer);
    return true;
  }

  /** Dispose: no receipt, resend or status read outlives the bridge. */
  #stopReceipts(): void {
    this.#receipts.dispose();
    for (const timer of this.#receiptResendTimers.values()) {
      clearTimeout(timer);
    }
    this.#receiptResendTimers.clear();
    this.#receiptsOwed.clear();
    this.#plainLoaded = false;
    const channel = this.#statusChannel;
    this.#statusChannel = null;
    try {
      channel?.close();
    } catch {
      // Already closed
    }
  }

  /** A wipe destroyed the store: no status of it is shown, or owed. */
  #forgetReceipts(): void {
    for (const conversation of this.#receiptNoted) {
      this.#receipts.cancel(conversation);
    }
    this.#receiptNoted.clear();
    for (const timer of this.#receiptResendTimers.values()) {
      clearTimeout(timer);
    }
    this.#receiptResendTimers.clear();
    this.#receiptsOwed.clear();
    this.#receiptsStopped.clear();
    this.#openedConfirmed.clear();
    this.#openedBuilt.clear();
    this.#combinedFresh.clear();
    this.#incomingAnchor.clear();
    this.#newestShown.clear();
    this.#receiptViews.clear();
    this.#rowStatus.clear();
    this.#unpostedMids.clear();
    this.#resetPlain();
  }

  // ---- Deletes ----

  /** The native conversation id of a chat encrypted rows live in. */
  #conversationOf(channel: Channel | undefined): string | undefined {
    if (channel?.type === "Group") return channel.id;
    return channel?.type === "DirectMessage"
      ? this.#peerOf(channel)
      : undefined;
  }

  /**
   * Delete encrypted messages from this device (and no other). Resolves with
   * the ids that went away; throws `E2EEDeleteError` when nothing could be.
   * Never touches the server or any file there.
   */
  async deleteForMe(channelId: string, ids: string[]): Promise<string[]> {
    const conversation = this.#conversationOf(
      this.#client.channels.get(channelId),
    );
    if (!conversation || !ids.length) throw new E2EEDeleteError("not_allowed");
    let removed: string[];
    try {
      removed = await this.#invoke<string[]>("e2ee_delete_messages", {
        conversation,
        ids,
      });
    } catch (error) {
      throw new E2EEDeleteError(
        isUnknownCommand("e2ee_delete_messages", error)
          ? "unsupported"
          : isTypedError(error) && error.type === "invalid_argument"
            ? "not_allowed"
            : "failed",
      );
    }
    // Gone here is not expired: their files are never released for it
    for (const id of removed) this.#ownBlobs.forget(id);
    this.#noteResultRemoved(removed.map((id) => [conversation, id]));
    return removed;
  }

  /**
   * Delete own messages for both people in a 1:1 encrypted chat. The local
   * rows go when the core agrees; the other side's when their app next gets
   * the envelope (no promise that nobody saw it). Never throws.
   */
  async deleteForEveryone(
    channelId: string,
    ids: string[],
  ): Promise<DeleteForEveryoneResult> {
    const channel = this.#client.channels.get(channelId);
    const peerId =
      channel?.type === "DirectMessage" ? this.#peerOf(channel) : undefined;
    if (!peerId) return { ok: false, reason: "not_allowed" };
    if (this.#ephemeralShell() === "missing") {
      return { ok: false, reason: "unsupported" };
    }
    const rows: { id: string; mid: string; blobIds: string[] }[] = [];
    for (const id of ids) {
      const meta = this.messageMeta.get(id);
      if (meta?.direction !== "out" || !meta.mid) {
        return { ok: false, reason: "not_allowed" };
      }
      // Before the call: the rows, and these with them, go when it returns
      rows.push({ id, mid: meta.mid, blobIds: this.#blobIdsOf(id) });
    }
    const result = await this.#retractor.start(peerId, channelId, rows);
    if (!result.ok && result.reason === "peer_lacks") {
      this.#peerEph.set(peerId, "lacks");
    }
    return result;
  }

  /**
   * Whether the menu may offer "delete for everyone". Reactive; a hint.
   * Both delete items wait for the server's `ephemeral_dm` switch, the one
   * that turns timed messages on, so they ship together.
   */
  canDeleteForEveryone(row: { id: string }): boolean {
    if (ephemeralDmAdvertised() !== true) return false;
    const meta = this.messageMeta.get(row.id);
    if (meta?.direction !== "out" || !meta.mid || meta.marker) return false;
    return (
      this.#ephemeralShell() === "present" &&
      this.#deviceReady() &&
      this.sendModes.get(meta.conversation) === "encrypt" &&
      this.#peerEph.get(meta.conversation) === "ok"
    );
  }

  /** Whether the menu may offer "delete for me". Reactive; a hint. */
  canDeleteForMe(row: { id: string }): boolean {
    return (
      ephemeralDmAdvertised() === true &&
      this.#ephemeralShell() === "present" &&
      this.messageMeta.has(row.id) &&
      this.isEncryptedMessage(row.id)
    );
  }

  /** The user has been told about a delete that did not go through. */
  dismissRetractNotice(key: string): void {
    this.retractNotices.delete(key);
  }

  #pendingRetracts(): PendingRetracts | null {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (this.#disposed || !userId || !deviceId) return null;
    return new PendingRetracts(this.#deviceSharedStorage(), userId, deviceId);
  }

  /** The native half, with the bundles it asks for. */
  async #invokeDeleteForEveryone(
    conversation: string,
    mids: string[],
  ): Promise<{ payload: unknown }> {
    const selfUserId = this.#client.user!.id;
    const bundles: { peerBundle: unknown; selfBundle: unknown } = {
      peerBundle: null,
      selfBundle: null,
    };
    if (this.#bundleNeeded.has(conversation)) {
      // As for a send: pin a device this one only saw in a listing
      bundles.peerBundle = await this.#api<unknown>(
        "GET",
        `/e2ee/keys/${conversation}`,
      ).catch(() => null);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        // By message id, never by row: a resend names rows that are gone
        const result = await this.#invoke<{
          payload: unknown;
          removed?: unknown;
        }>("e2ee_delete_for_everyone", {
          conversation,
          selfUserId,
          ...bundles,
          ids: [],
          mids,
        });
        this.#noteResultRemoved(result);
        return result;
      } catch (raw) {
        const native = raw as NativeError;
        if (
          native?.type !== "needs_bundle" ||
          !native.user_id ||
          attempt >= 2
        ) {
          throw raw;
        }
        const bundle = await this.#api<unknown>(
          "GET",
          `/e2ee/keys/${native.user_id}`,
        );
        if (native.user_id === conversation) bundles.peerBundle = bundle;
        else bundles.selfBundle = bundle;
      }
    }
  }

  /**
   * Delete encrypted files this account uploaded. Only the retractor (a
   * delete for everyone the server took) and an own expiry call this. Each
   * file once per page; a server without the route is not asked again.
   */
  #releaseBlobs(blobIds: string[]): void {
    for (const blobId of blobIds) {
      if (this.#blobDeleteUnsupported || this.#blobsReleased.has(blobId)) {
        continue;
      }
      this.#blobsReleased.add(blobId);
      void deleteBlob(
        {
          request: async (id) => {
            // A replaced client's session is not used again
            if (this.#disposed) return { status: 400 };
            const [authHeader, authValue] = this.#client.authenticationHeader;
            const response = await fetch(
              `${this.#client.configuration!.features.autumn.url}/e2ee/${id}`,
              { method: "DELETE", headers: { [authHeader]: authValue } },
            );
            const seconds = Number(response.headers.get("Retry-After"));
            return {
              status: response.status,
              retryAfterMs: seconds > 0 ? seconds * 1000 : null,
            };
          },
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        },
        blobId,
      ).then((outcome) => {
        if (outcome === "unsupported") this.#blobDeleteUnsupported = true;
      });
    }
  }

  // ================================================================
  // Consent flow (settings UI)
  // ================================================================

  /**
   * Enable E2EE on this device. The MFA ticket token gates the key
   * publication server-side (the consent gate is the MFA-gated publish —
   * never the profile flag, which is a pure UI hint).
   */
  async enable(mfaTicketToken: string): Promise<void> {
    const payload = await this.#invoke<unknown>("e2ee_enable");
    // Our own publication's E2EEDeviceCreate echo is not "another device"
    const publishedId = (payload as { device_id?: unknown } | null)?.device_id;
    if (typeof publishedId === "string") this.#ownPublishIds.add(publishedId);

    try {
      await this.#api("PUT", "/e2ee/keys", payload, {
        "X-MFA-Ticket": mfaTicketToken,
      });
    } catch (error) {
      this.#noteDeviceRemovedError(
        error,
        typeof publishedId === "string" ? publishedId : null,
      );
      throw error;
    }
    await this.#invoke("e2ee_mark_published");
    await this.refreshStatus();
    // Published: nothing is left to finish, and nothing to restore
    this.publishPending.delete("state");
    this.restoreAvailable.delete("state");

    // Claim on the live connection so drain/ack and the HTTP route gates
    // recognise this session immediately
    const status = this.status.get("state");
    if (status?.device_id) this.#requestClaim(status.device_id);

    // Advertise opt-in to peers (UI/discovery hint only — invariant 2).
    // Deliberately NOT awaited into the enable() result: the keys are
    // already published, so enable() has succeeded; a failed PATCH here
    // is self-healed by #onReady on every subsequent connect.
    this.#advertiseOptIn();

    // MLS KeyPackage pre-publish (publish-UX plan §3.2): seed the media-E2EE
    // directory while the user is already in an enrollment flow, so a first
    // call join finds it populated. Best-effort and NOT awaited — enable()
    // has already succeeded, and the call-join path self-heals via
    // `#ensureKeyPackages` (no-MFA publish, plan §3.1).
    // Protected channels: `enable()` just made this device capable, so the
    // text manager can start now (it fetches the flag and replenishes its own
    // KeyPackages, D12) and open the channels the UI already holds open. It
    // runs here, not inside the prepublish, so the call-plane platform gate
    // stays that function's first statement (iOS gate G7) and a shell that
    // cannot carry encrypted calls still starts its protected text plane.
    this.#protectedEnsureManager();
    void this.#prepublishMlsKeyPackages();
  }

  /**
   * Enrollment-time MLS KeyPackage pre-publish (publish-UX plan §3.2).
   * Rides §3.1's no-MFA publish route: the PUT /e2ee/keys that just ran
   * bound this session to the device, which is all the route demands.
   * Quiet by design: `feature_disabled` (media E2EE off until 6.5) is a
   * silent no-op, and any failure is only logged — the call-join
   * `#ensureKeyPackages` path remains the authoritative self-heal.
   */
  async #prepublishMlsKeyPackages(): Promise<void> {
    // Platform gate FIRST (plan D7, KeyPackage prepublish leak): a shell that
    // cannot carry encrypted calls has no reason to stock the directory. The
    // `#callsEnabled` check below is not enough on its own: rtc/state.tsx
    // wires `setCallsEnabled` at every call connect regardless of platform,
    // and that accessor hard-returns true (Voice.ts), so without this gate
    // iOS or an unaudited shell would publish KeyPackages after one call.
    if (!this.mediaE2EEPlatformSupported()) return;
    // D12 gate: also stock KeyPackages when the protected-channels feature is
    // advertised and this device is capable. Otherwise gate on "Encrypt my
    // calls" (§0.2 #9): with calls E2EE off there is no reason to stock the
    // MLS KeyPackage directory. Fail-closed until wired. Same condition as
    // `!callsEnabled && !protectedWanted`, nested so the calls gate keeps the
    // exact statement iOS gate G7 pins.
    if (!this.#protectedKeyPackagesWanted()) {
      if (!this.#callsEnabled()) return;
    }
    try {
      const userId = this.#client.user?.id;
      if (!userId) return;
      const payload = await this.mlsPublishKeyPackages(userId);
      const res = await this.mlsPutKeyPackages(payload);
      if (res.kind !== "ok" && res.kind !== "feature_disabled") {
        // `mfa_required` here means a pre-§3.1 server: acceptable during
        // rollout — the join-time fallback still prompts (plan §3.3)
        console.warn(
          "[e2ee] enrollment MLS KeyPackage pre-publish not completed:",
          res.kind,
        );
      }
    } catch (error) {
      console.error(
        "[e2ee] enrollment MLS KeyPackage pre-publish failed (best-effort)",
        error,
      );
    }
  }

  /**
   * Turn OFF E2EE on this device. Destroys ALL local encrypted state and
   * takes the device out of the server's key directory so peers stop
   * encrypting to it.
   *
   * Order matters for safe cancellation:
   *  0. Pre-flight: an install that shares its device with another live
   *     install (`deviceShared`, or a claim refused `held_elsewhere`) is
   *     not wiped and not revoked: the device is the other install's too,
   *     and the split needs this install's keys. Returns `shared`.
   *  1. Native `e2ee_wipe` runs FIRST — it shows a blocking OS confirmation
   *     (design §9a; a compromised webview cannot destroy data without a
   *     physical click). Declining it throws here and NOTHING else changed,
   *     so the toggle simply snaps back on.
   *  2. Only after the wipe succeeds do we revoke the device server-side
   *     (MFA-gated). Best-effort: if the revoke fails the device is already
   *     gone locally and cannot decrypt anything, so a lingering registry
   *     entry is harmless and its queued envelopes expire by TTL.
   *  3. The account-wide opt-in hint is cleared only when the server says
   *     no device is left (multi-device D7): a `remaining_devices` of 0,
   *     or, with no count (a 404, an old server's empty answer, a
   *     malformed count), an own listing that is empty. A failed revoke or
   *     a failed listing keeps it: clearing it would turn peers away from
   *     the account's other devices. So does a revoke the server refuses
   *     as `E2EEDeviceHeldElsewhere` (a refusal that landed after the
   *     pre-flight): the other install keeps the device, and this one can
   *     only start fresh. Returns `held_elsewhere`.
   */
  async disable(mfaTicketToken: string): Promise<DisableResult> {
    // (0) Never wipe or revoke a device another live install is using
    if (this.#sharesDevice()) return { kind: "shared" };

    // Capture the device id before the wipe removes it from local state
    const deviceId = this.status.get("state")?.device_id;

    // (1) Local wipe with the native OS confirmation — throws on decline
    await this.#wipeLocalStore();

    // (2) Post-wipe revoke. Failures here never resurrect local state.
    let revokeFailed = false;
    let revoked = false;
    let heldElsewhere = false;
    let remainingDevices: number | null = null;
    if (deviceId) {
      try {
        const body = await this.#api<unknown>(
          "DELETE",
          `/e2ee/keys/${deviceId}`,
          undefined,
          { "X-MFA-Ticket": mfaTicketToken },
        );
        remainingDevices = parseRemainingDevices(body);
        revoked = true;
      } catch (error) {
        // NotFound: the row is already gone, so there is nothing to retry
        if (isNotFoundError(error)) {
          revoked = true;
        } else if (
          error instanceof E2EEApiError &&
          error.type === "E2EEDeviceHeldElsewhere"
        ) {
          heldElsewhere = true;
        } else {
          // NOT harmless (device-lifecycle fixes §3): peers keep fanning
          // envelopes to the lingering row, wasting queue + one-time-key
          // claims — and clients without the §1 prefetch lose messages to
          // it outright. Surfaced to the caller for a loud retry.
          console.error("[e2ee] server-side device revoke failed", error);
          revokeFailed = true;
        }
      }
    }

    // (3) The opt-in hint, only once the server says no device is left
    if (revoked) await this.#clearOptInIfNoDevices(remainingDevices);

    await this.refreshStatus();
    // `device_id` is nullable on the status record; the caller's contract is
    // "absent" rather than "explicitly null".
    if (heldElsewhere) {
      return { kind: "held_elsewhere", deviceId: deviceId ?? undefined };
    }
    return {
      kind: "disabled",
      revokeFailed,
      deviceId: deviceId ?? undefined,
      remainingDevices,
    };
  }

  /**
   * `disable()`'s pre-flight for the UI, run BEFORE the MFA prompt so a
   * shared install is never asked for the password just to be refused:
   * `"shared"` when this install shares its device with another live one
   * (the same conditions `disable()` checks again), else null. Local only.
   */
  disablePreflight(): "shared" | null {
    return this.#sharesDevice() ? "shared" : null;
  }

  /**
   * Whether this install shares its device with another live install:
   * `deviceShared` is raised, the sticky "was shared" record is set for
   * this device, a first `held_elsewhere` refusal for it is on record, or
   * this connection's claim was refused that way.
   */
  #sharesDevice(): boolean {
    return (
      this.deviceShared.has("state") ||
      this.#wasShared() ||
      this.#claimRefusedHeldElsewhere ||
      this.#heldFirstAt() !== null
    );
  }

  /**
   * The local half of turning E2EE off: the native wipe (blocking OS
   * confirmation; declining throws and nothing changed) and the bridge
   * state that must not outlive it. No server call, and the account-wide
   * opt-in flag is untouched. `disable()` and `startOverAsNewDevice()`.
   */
  async #wipeLocalStore(): Promise<void> {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;

    try {
      await this.#invoke("e2ee_wipe");
    } finally {
      // Translated plaintext goes even when the wipe throws: a wipe that
      // failed part-way may have destroyed the store it was decrypted from.
      purgeSensitive();
    }

    // Bridge session state must not survive the wipe (post-wipe design
    // §2): a stale #bundleNeeded entry could be wrongly MAJOR-4-disarmed
    // by a post-restore reconcile, a stale open-TTL would suppress the
    // first real reconcile for 60s, and stale composer verdicts lie.
    this.#bundleNeeded.clear();
    this.#noUsableDevice.clear();
    this.#reconciledAt.clear();
    this.#selfDevicesUnpinned = false;
    this.sendModes.clear();
    // The wiped store held the downgrades these were read from
    this.#plainChosenEpoch++;
    this.plainChosen.clear();
    this.#storedPlainChoices(() => []);
    this.#forgetEphemeral(userId, deviceId);
    this.#forgetReceipts();
    // The own-device half of every cached proof named the wiped device
    this.#provenPlain.clear();
    this.#heldPlain.clear();
    this.#invalidateProof();
    this.#reprobeOnClaim.clear();
    // Held MLS envelopes name groups the wipe just destroyed; the next call
    // must not be fed them.
    this.#mlsBuffer.clear();
    this.#ptPreIndex.clear();
    this.#protectedDispose();
    // Kept groups went with the store; drop their entries and every resume
    // record so nothing tries to resume one. Their native deletes are
    // skipped now the store is gone (`#deleteLocalGroup`). Not sticky: a
    // re-enabled device keeps again.
    void this.#kept.discardAll();

    // Zero the status snapshot SYNCHRONOUSLY (diff-review HIGH-1): the
    // steps after a wipe are network round-trips, and the DELETE's
    // own-device E2EEDeviceDelete fans back INSIDE that window — every
    // enabled-gate reading the stale pre-wipe snapshot would pass and
    // re-open the engine. `disable()`'s trailing refreshStatus() re-reads
    // native truth, but the gates must never see `enabled: true` after
    // this line.
    this.#setDisabledStatus();
    // The store this named is gone, so the verdict about it is too — evidence
    // of its own kind. Leaving it set is what stranded the user in the state
    // the reset was supposed to fix (media-e2ee-reviewer, HIGH-3).
    this.storeOwnedByAnotherAccount.delete("state");
    // So is the text plane's owner check: a store this session re-creates
    // belongs to this account (as on the unprovisioned path of `#onReady`).
    this.#protectedNoteStoreOwner({ state: "known", owner: null });

    // Multi-device signals all named the wiped device
    this.#clearClaimRetry();
    if (userId && deviceId) {
      clearDeviceShared(this.#deviceSharedStorage(), userId, deviceId);
    }
    this.#clearHeldFirst(deviceId);
    this.#clearWasShared(deviceId);
    this.deviceShared.delete("state");
    this.#deviceSharedFor = null;
    this.#heldStrikes = 0;
    this.publishPending.delete("state");
    this.deviceRemoved.delete("state");
  }

  /**
   * After a revoke: clear the opt-in hint when the server counts no device
   * left. Without a count (a 404, an old server's empty 204, a malformed
   * body) the own listing decides, and only a successful EMPTY listing
   * clears it; any error or other answer keeps it.
   */
  async #clearOptInIfNoDevices(remaining: number | null): Promise<void> {
    if (remaining === 0) {
      await this.#clearOptIn();
      return;
    }
    if (remaining !== null) return;
    const userId = this.#client.user?.id;
    if (!userId) return;
    let listing: unknown;
    try {
      listing = await this.#api<unknown>("GET", `/e2ee/devices/${userId}`);
    } catch (error) {
      console.error("[e2ee] device listing after revoke failed", error);
      return;
    }
    if (Array.isArray(listing) && listing.length === 0) {
      await this.#clearOptIn();
    }
  }

  /** Clear the account-wide opt-in hint (`e2ee_enabled`); best effort. */
  async #clearOptIn(): Promise<void> {
    try {
      const user = this.#client.user;
      if (user?.e2eeEnabled) {
        await user.edit({ e2ee_enabled: false } as unknown as Parameters<
          typeof user.edit
        >[0]);
      }
    } catch (error) {
      console.error("[e2ee] clearing opt-in flag failed", error);
    }
  }

  /**
   * Retry ONLY the server-side revoke from a failed [disable] (rev-2
   * MAJOR-2): re-issues the DELETE with a fresh MFA ticket — never the
   * wipe. NotFound means the original DELETE actually landed and the
   * response was lost: SUCCESS, not an error, but with no count, so the
   * own listing decides the opt-in flag (`#clearOptInIfNoDevices`).
   */
  async retryDeviceRevoke(
    deviceId: string,
    mfaTicketToken: string,
  ): Promise<{ remainingDevices: number | null }> {
    let body: unknown;
    try {
      body = await this.#api<unknown>(
        "DELETE",
        `/e2ee/keys/${deviceId}`,
        undefined,
        { "X-MFA-Ticket": mfaTicketToken },
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        await this.#clearOptInIfNoDevices(null);
        return { remainingDevices: null };
      }
      throw error;
    }
    const remainingDevices = parseRemainingDevices(body);
    await this.#clearOptInIfNoDevices(remainingDevices);
    return { remainingDevices };
  }

  /**
   * Finish setting up this device (plan D3): `enable()` re-offers the
   * first publication of an enabled, unpublished store (a restore, or an
   * interrupted "Start fresh"), publishes it under the MFA ticket, marks it
   * published and claims; `publishPending` then clears.
   */
  async finishSetup(mfaTicketToken: string): Promise<void> {
    await this.enable(mfaTicketToken);
    this.publishPending.delete("state");
  }

  /**
   * "Make this a separate device" (plan D5): stage natively behind a native
   * confirm, publish with MFA, commit natively, then claim the new device.
   *
   * From the begin to the commit or discard, `#split` holds every claim
   * and proof back: after the publish the server knows the new device
   * while the store still holds the old one. A failed publish or commit
   * discards the stage and re-claims the OLD device at once: the server
   * may already have unbound it from this session. A reload mid-split
   * loses the stage; the store is still the old device, the next connect
   * claims it, and the claim-time sweep removes an orphaned new row.
   */
  async splitDevice(
    reauth: () => Promise<string | undefined>,
  ): Promise<SplitResult> {
    const status = this.status.get("state");
    const sessionId = this.#client.sessionId;
    if (
      this.splitSupported.get("state") !== true ||
      !status?.enabled ||
      !status.published ||
      !status.device_id ||
      !sessionId ||
      this.#split
    ) {
      return { kind: "unavailable" };
    }
    // An active call holds an MLS leaf bound to the old device's
    // credential, which the commit deletes: refuse before any native prompt
    if (this.#mlsSink) return { kind: "in_call" };
    const oldId = status.device_id;
    this.#clearClaimRetry();
    const split: { oldId: string; newId: string | null } = {
      oldId,
      newId: null,
    };
    this.#split = split;
    this.#claimHeldBySplit = false;

    // (1) Stage: the native confirm, then a fresh account in memory
    let payload: Record<string, unknown> | null;
    try {
      payload = await this.#invoke<Record<string, unknown> | null>(
        "e2ee_split_begin",
        { sessionId },
      );
    } catch (error) {
      await this.#endSplitUnchanged(oldId);
      const type = (error as { type?: unknown } | null)?.type;
      if (type === "declined") return { kind: "declined" };
      if (type === "busy") return { kind: "busy" };
      if (isMissingCommandError(error)) return { kind: "unavailable" };
      throw error;
    }
    const newId = payload?.device_id;
    if (typeof newId !== "string" || payload?.split_from !== oldId) {
      await this.#endSplitUnchanged(oldId);
      throw new Error("[e2ee] split stage returned an unexpected payload");
    }
    split.newId = newId;
    this.#ownPublishIds.add(newId);

    // (2) The MFA ticket for the publication; none means the user backed out
    let token: string | undefined;
    try {
      token = await reauth();
    } catch (error) {
      await this.#endSplitUnchanged(oldId);
      throw error;
    }
    if (!token) {
      await this.#endSplitUnchanged(oldId);
      return { kind: "cancelled" };
    }

    // (3) Publish the staged body as-is (`split_from` + `split_proof`)
    try {
      await this.#api("PUT", "/e2ee/keys", payload, {
        "X-MFA-Ticket": token,
      });
    } catch (error) {
      // Not even `E2EEDeviceRemoved` raises `deviceRemoved` here: the old
      // device is still ours and was not removed; it is claimed again
      await this.#abortSplit(oldId);
      throw error;
    }

    // (4) Commit; the stage survives a failed attempt, so retry it. A
    // failure can be reported for a commit that landed (the answer lost on
    // the way back): when the store already holds the new device it is
    // committed, and the old id must never be claimed with the new account.
    let committed = false;
    let commitError: unknown;
    for (let attempt = 0; attempt < SPLIT_COMMIT_ATTEMPTS; attempt++) {
      try {
        await this.#invoke("e2ee_split_commit");
        committed = true;
        break;
      } catch (error) {
        commitError = error;
      }
      try {
        if ((await this.refreshStatus()).device_id === newId) {
          committed = true;
          break;
        }
      } catch (error) {
        console.error("[e2ee] status read after a failed split commit", error);
      }
    }
    if (!committed) {
      // Re-claiming the old device re-binds its row; the claim-time sweep
      // removes the published-but-uncommitted new one.
      await this.#abortSplit(oldId);
      throw commitError;
    }

    // (5) The store is the new device now. Whatever fails below, the split
    // ends and the new device is claimed.
    try {
      try {
        await this.refreshStatus();
      } catch (error) {
        console.error("[e2ee] status refresh after split failed", error);
        const current = this.status.get("state");
        if (current) {
          this.status.set("state", {
            ...current,
            device_id: newId,
            published: true,
          });
        }
      }
      // This connection's claim was for the old device
      this.#claimAccepted = null;
      this.#claimWaitSpent = false;
      const after = this.status.get("state");
      if (after) this.status.set("state", { ...after, claimed: false });
      this.#clearDeviceShared(oldId);
      this.#clearWasShared(oldId);
      this.reenrollNeeded.delete("state");
      this.#pendingRestoreRepublish = null;
      // The protected text manager captured the old device id
      this.#protectedDispose();
      this.#protectedEnsureManager();
      // Refusals were for the old device
      this.#claimRefusedHeldElsewhere = false;
    } catch (error) {
      console.error("[e2ee] split housekeeping failed", error);
    } finally {
      // (6) Claim the new device; a socket that is down claims on `ready`
      this.#split = null;
      this.#claimHeldBySplit = false;
      this.#requestClaim(newId);
    }
    return { kind: "split", deviceId: newId, previousDeviceId: oldId };
  }

  /**
   * A split that published nothing ends: drop the native stage (an error
   * after the begin may still leave one, or an earlier page's), then send a
   * held-back claim.
   */
  async #endSplitUnchanged(oldId: string): Promise<void> {
    await this.#discardSplit();
    this.#split = null;
    if (this.#claimHeldBySplit) {
      this.#claimHeldBySplit = false;
      this.#requestClaim(oldId);
    }
  }

  /**
   * A split whose publish or commit failed: discard the stage and claim the
   * OLD device straight away, since the server may have unbound its row
   * from this session before the failure.
   */
  async #abortSplit(oldId: string): Promise<void> {
    const discarding = this.#discardSplit();
    this.#split = null;
    this.#claimHeldBySplit = false;
    this.#requestClaim(oldId);
    await discarding;
  }

  /**
   * Drop the native stage (idempotent natively, opens no store); never
   * throws. A shell without the command has no stage to drop.
   */
  async #discardSplit(): Promise<void> {
    try {
      await this.#invoke("e2ee_split_discard");
    } catch (error) {
      if (isMissingCommandError(error)) return;
      console.error("[e2ee] split discard failed:", errorName(error));
    }
  }

  /**
   * This account's devices for Settings > Encryption (plan D7): this device
   * first, the rest newest first. Display only (an unsigned listing).
   */
  async listOwnDevices(): Promise<OwnDeviceView[]> {
    const userId = this.#client.user?.id;
    if (!userId) throw new Error("not signed in");
    const listing = await this.#api<unknown>("GET", `/e2ee/devices/${userId}`);
    return toOwnDeviceViews(
      listing,
      this.status.get("state")?.device_id ?? null,
    );
  }

  /**
   * Remove ANOTHER of this account's devices (plan D7/D8; this device is
   * `disable()`). The first MFA ticket deletes (and tombstones) the device;
   * with `deleteBackup`, a second deletes its backup blob, since a ticket is
   * single-use. A dismissed first prompt removes nothing (both fields
   * null); a dismissed or failed second one leaves the backup
   * (`backupDeleted: false`). A device already gone (404) is no error.
   */
  async removeDevice(
    deviceId: string,
    opts: { deleteBackup: boolean },
    reauth: () => Promise<string | undefined>,
  ): Promise<RemoveDeviceResult> {
    const userId = this.#client.user?.id;
    if (!userId) throw new Error("not signed in");
    if (deviceId === this.status.get("state")?.device_id) {
      throw new Error("[e2ee] this device is turned off with disable()");
    }

    const removeToken = await reauth();
    if (!removeToken) return { remainingDevices: null, backupDeleted: null };
    let remainingDevices: number | null = null;
    try {
      const body = await this.#api<unknown>(
        "DELETE",
        `/e2ee/keys/${deviceId}`,
        undefined,
        { "X-MFA-Ticket": removeToken },
      );
      remainingDevices = parseRemainingDevices(body);
    } catch (error) {
      if (!/failed: 404$/.test((error as Error)?.message ?? "")) throw error;
    }
    if (remainingDevices === 0) await this.#clearOptIn();

    let backupDeleted: boolean | null = null;
    if (opts.deleteBackup) {
      backupDeleted = false;
      try {
        const backupToken = await reauth();
        if (backupToken) {
          await this.#api("DELETE", `/e2ee/backup/${deviceId}`, undefined, {
            "X-MFA-Ticket": backupToken,
          });
          backupDeleted = true;
        }
      } catch (error) {
        console.error("[e2ee] backup delete failed", error);
      }
    }

    try {
      await this.#reconcileDevices(userId);
    } catch (error) {
      console.error("[e2ee] reconcile after device removal failed", error);
    }
    return { remainingDevices, backupDeleted };
  }

  /**
   * A removed device sets itself up again as a new device (plan D8): the
   * native wipe confirm (declining changes nothing), the local half of
   * `disable()` (no revoke: the server already removed the device, and the
   * opt-in flag stays), then `enable()` under a fresh MFA ticket. A
   * dismissed prompt leaves the install wiped; the next connect then
   * offers restore or start fresh.
   */
  async startOverAsNewDevice(
    reauth: () => Promise<string | undefined>,
  ): Promise<"enabled" | "wiped" | "declined"> {
    try {
      await this.#wipeLocalStore();
    } catch (error) {
      if ((error as { type?: unknown } | null)?.type === "declined") {
        return "declined";
      }
      throw error;
    }
    this.deviceRemoved.delete("state");
    const token = await reauth();
    if (!token) return "wiped";
    await this.enable(token);
    return "enabled";
  }

  // ================================================================
  // Key backup & recovery (slice 5.5)
  // ================================================================
  //
  // The webview COURIERS opaque ciphertext between native and the server; the
  // recovery CODE never touches this layer — it lives entirely in the native
  // recovery window (desktop) / AlertDialog (Android). Server routes go
  // through `#api` (raw fetch) per the stoat-api body-drop rule.

  #backupCourierReady = false;

  /**
   * The iOS `backupBundleWaiting` subscription (resolves to its unsubscribe),
   * set once per bridge by `#watchOrphanedBackup`. Null on every other shell.
   */
  #backupBundleWaiting: Promise<() => void> | null = null;

  /**
   * Set once by `dispose()`. The Controller replaces the client and bridge
   * on every logout and reconnect cycle, and the iOS plugin listener is
   * process-lifetime: a stale bridge still holding a user and an accepted
   * claim must not take a kept bundle under its dead session (audit M2,
   * Stage 6 MAJOR-1).
   */
  #disposed = false;

  /**
   * The socket dropped since this connection's `ready`. Only the orphaned
   * backup courier reads it: `#claimAccepted` is reset on `ready`, not on
   * disconnect, and the group proof reads it on every shell, so it is left
   * alone. A take while the session is down could not be PUT.
   */
  #socketDown = false;

  /**
   * The running `refreshBackupIfDue` pass chain, one per bridge, and whether
   * a caller asked for another pass while it ran (single flight, coalesced:
   * Stage 6 MINOR-2). Concurrent passes raced the PUT and the
   * `mark_uploaded` order.
   */
  #backupRefresh: Promise<void> | null = null;
  #backupRefreshAgain = false;

  /**
   * Protected channels S4 (design 8.5): `text_truncated` of the last backup
   * bundle the server kept from this bridge (create, rotate or refresh);
   * null when that bundle had no text section, `"unknown"` for a value this
   * build does not know. Unset until an upload. Never persisted.
   */
  readonly backupText = new ReactiveMap<
    "state",
    { truncated: BundleTextTruncated | null }
  >();

  /**
   * When the courier last got past its guard (ms), and the main-window focus
   * listener while one is attached. A focus re-checks only once
   * `backupRefreshFocusDue` says an hour has passed since then.
   */
  #backupRefreshAt: number | null = null;
  #backupFocusListener: (() => void) | null = null;

  /**
   * Desktop create and rotate callers waiting for the recovery window's
   * outcome (`#openRecoveryAndWait`). The next recovery-complete courier
   * settles all of them with its failure (`#settleRecoveryWaiters`), or
   * with null.
   */
  #recoveryWaiters = new Set<
    (error: BackupNotStoredError | BackupUploadFailedError | null) => void
  >();

  /**
   * Post-restore fresh-OTK republish payload, held between a RESTORE and its
   * device claim. A restore recovers the OLD device_id, so on the server the
   * republish takes the `existing.assert_bound_session` path — it is accepted
   * only on a session that has already proven the device (the claim). So the
   * republish (design §6.3 — evicts the stale server OTKs whose private halves
   * died with the old install) is deferred here and drained by
   * `#onClaimResult` once the claim is accepted; running it before the claim,
   * like `enable()`'s FIRST publish, would 401 and silently skip eviction.
   * Null except in the window between a restore and its claim; retained on a
   * failed republish so the next claim retries.
   */
  #pendingRestoreRepublish: Record<string, unknown> | null = null;

  /**
   * One-shot guard: a post-restore claim was rejected while the device row was
   * still PRESENT (a transient/forced reject, not §6.4), so we re-claimed once.
   * Stops a superseding-nonce or hostile-server rejection from spinning us.
   * Reset by an accepted claim.
   */
  #restoreReclaimTried = false;

  /**
   * Publish the deferred post-restore republish (design §6.3), after the
   * device claim. No-op unless a restore stashed a payload. On failure the
   * payload is kept so the next accepted claim retries rather than silently
   * dropping OTK eviction.
   */
  async #publishRestoreRepublish(): Promise<void> {
    const payload = this.#pendingRestoreRepublish;
    if (!payload) return;
    this.#pendingRestoreRepublish = null;
    try {
      await this.#api("PUT", "/e2ee/keys", {
        ...payload,
        replace_one_time_keys: true,
      });
      await this.#invoke("e2ee_mark_published");
    } catch (error) {
      console.error(
        "[e2ee] post-restore OTK republish failed; will retry on next claim",
        error,
      );
      this.#pendingRestoreRepublish = payload;
    }
  }

  /**
   * §6.4 revoked-device restore. Called after `reenrollNeeded` is raised —
   * which `#onClaimResult` sets (on either the in-session pending-payload path
   * or the durable reconnect path) ONLY once it has corroborated (via
   * `#ownDevicePresence`) that the server row is actually absent, so this is a
   * genuine first publication, not a transient reject. That corroboration is
   * what makes the retry-on-failure below safe (the PUT lands on the server's
   * `existing is None` path, never the immutable-identity/`assert_bound` path).
   * Re-publishes the stashed fresh key bundle as a FIRST publication — the
   * server's `existing is None` path is MFA-gated, re-inserts the identity, and
   * broadcasts the loud same-keys `device_readded` to peers — then re-claims so
   * this connection's drain and the device-bound route gates recognise the
   * session again. Needs a SECOND MFA ticket (the first gated `GET /e2ee/backup`
   * during restore); design §6.4 permits up to two prompts in this path.
   *
   * The MFA'd PUT is the irreversible boundary: once it succeeds the row
   * exists, so the pending payload is cleared immediately (a retry must never
   * re-first-publish — that would hit the immutable-identity/`assert_bound`
   * path and fail). A PUT failure throws with the payload + flag retained so
   * the shell can surface the error and let the user retry.
   */
  async finishReenroll(mfaTicketToken: string): Promise<void> {
    const payload = this.#pendingRestoreRepublish;
    if (!payload) {
      this.reenrollNeeded.delete("state");
      return;
    }

    // FIRST publication of the restored identity: MFA-gated, and WITHOUT
    // `replace_one_time_keys` (there is no prior server row to replace against;
    // the flag is only honoured on the device-bound republish path anyway).
    // A removed (tombstoned) device is refused for good (multi-device D8).
    try {
      await this.#api("PUT", "/e2ee/keys", payload, {
        "X-MFA-Ticket": mfaTicketToken,
      });
    } catch (error) {
      this.#noteDeviceRemovedError(
        error,
        this.status.get("state")?.device_id ?? null,
      );
      throw error;
    }
    // Row now exists — never re-first-publish this bundle.
    this.#pendingRestoreRepublish = null;
    this.reenrollNeeded.delete("state");
    try {
      await this.#invoke("e2ee_mark_published");
    } catch (error) {
      // Best-effort local bookkeeping; the keys are already published.
      console.error("[e2ee] e2ee_mark_published after re-enroll failed", error);
    }
    await this.refreshStatus();

    // Re-claim on the live connection now that the identity row exists again;
    // the accepted claim drains envelopes and runs post-claim housekeeping
    // (#pendingRestoreRepublish is now null, so its republish is a no-op).
    const status = this.status.get("state");
    if (status?.device_id) this.#requestClaim(status.device_id);

    // Re-seed the MLS KeyPackage directory too (publish-UX plan §3.2): the
    // revocation cascade deleted this device's packages, and the re-enroll
    // PUT above re-bound the session, so the no-MFA publish rides now. The
    // protected text manager starts first, ahead of the prepublish's
    // call-plane platform gate (see `enable()`).
    this.#protectedEnsureManager();
    void this.#prepublishMlsKeyPackages();
  }

  /**
   * Listen once for the native recovery window's completion signal and
   * courier whatever ciphertext it produced to the server. The event carries
   * only a mode string — never a secret. Desktop (Tauri) only; on Android the
   * plugin drives the flow natively.
   */
  async #ensureBackupCourier(): Promise<void> {
    if (this.#backupCourierReady) return;
    // Routed through the transport seam (EL1 RFC B3): the direct
    // `__TAURI__.event` gate here silently no-oped on any other shell —
    // on Electron a minted recovery code's bundle would never have been
    // couriered to `PUT /e2ee/backup` (data-loss class). Shells without
    // a recovery window (Android) simply don't implement the member.
    if (!this.#transport.subscribeRecoveryComplete) return;
    this.#backupCourierReady = true;
    await this.#transport.subscribeRecoveryComplete((mode) => {
      this.#courierRecovery(mode).then(
        () => this.#settleRecoveryWaiters(),
        (error: unknown) => {
          // The name only: a server error body may follow the message
          console.error("[e2ee] backup courier failed:", errorName(error));
          this.#settleRecoveryWaiters({ error });
        },
      );
    });
  }

  /**
   * Hand a courier's outcome to every waiting create or rotate. Every
   * `failure` is passed on for the caller to show: a `BackupNotStoredError`
   * as it is (it has its own words), anything else (a 413, 429 or 5xx, the
   * network, a native take that threw, even a bare `throw null`) as a
   * `BackupUploadFailedError`. No `failure` (success, a cancelled window, a
   * disposed bridge) resolves them.
   */
  #settleRecoveryWaiters(failure?: { error: unknown }): void {
    const waiters = [...this.#recoveryWaiters];
    this.#recoveryWaiters.clear();
    const shown = !failure
      ? null
      : failure.error instanceof BackupNotStoredError
        ? failure.error
        : new BackupUploadFailedError();
    for (const settle of waiters) settle(shown);
  }

  /**
   * Open the desktop recovery window for a create or rotate and wait for
   * its courier, so an upload that failed reaches the caller, which shows
   * it. A background refresh never comes here and only logs. The wait
   * rejects with a `BackupUploadFailedError` after `RECOVERY_WAIT_MS` if no
   * outcome arrives (the courier still runs and logs then), and resolves
   * when the bridge is disposed.
   */
  async #openRecoveryAndWait(
    mode: "create" | "rotate",
    userId: string,
  ): Promise<void> {
    if (!this.#backupCourierReady) {
      await this.#invoke("e2ee_backup_open_recovery", { mode, userId });
      return;
    }
    type Outcome = BackupNotStoredError | BackupUploadFailedError | null;
    let settle: (error: Outcome) => void = () => {};
    const outcome = new Promise<Outcome>((resolve) => {
      settle = resolve;
    });
    this.#recoveryWaiters.add(settle);
    const timer = setTimeout(
      () => settle(new BackupUploadFailedError()),
      RECOVERY_WAIT_MS,
    );
    try {
      await this.#invoke("e2ee_backup_open_recovery", { mode, userId });
      const error = await outcome;
      if (error) throw error;
    } finally {
      clearTimeout(timer);
      this.#recoveryWaiters.delete(settle);
    }
  }

  async #courierRecovery(mode: string): Promise<void> {
    if (mode === "create" || mode === "rotate") {
      // Upload the freshly-minted backup blob.
      const bundle = await this.#invoke<BackupBundle | null>(
        "e2ee_backup_take_pending_upload",
      );
      if (!bundle) return;
      await this.#putBackup(bundle);
    } else if (mode === "restore") {
      // The store was rebuilt natively. A restore now adds a NEW device
      // (multi-device D1) and stashes nothing, so the take is null: the new
      // device has no server row yet, nothing may claim it, and its first
      // publication waits for `finishSetup` (D3).
      const republish = await this.#invoke<Record<string, unknown> | null>(
        "e2ee_backup_take_pending_republish",
      );
      if (republish === null) {
        const restored = await this.refreshStatus();
        // A store that is somehow already published is claimed as usual
        if (restored.enabled && restored.published && restored.device_id) {
          this.#requestClaim(restored.device_id);
          return;
        }
        this.#raisePublishPendingIfUnpublished(null);
        return;
      }
      // A store restored by an older core: a clone of the source device.
      // The fresh-OTK republish (design §6.3) must run on a DEVICE-BOUND
      // session — i.e. AFTER the claim, not before (the restored device_id
      // already exists server-side, so the PUT takes the server's
      // `assert_bound_session` republish path). Stash it and let the claim
      // result (#onClaimResult) publish it.
      this.#pendingRestoreRepublish = republish;
      await this.refreshStatus();
      // Claim the device on the live connection so route gates + drain
      // recognise the restored identity; the claim result drains the stashed
      // republish.
      const status = this.status.get("state");
      if (status?.device_id) this.#requestClaim(status.device_id);
    }
    // mode "cancel" (or unknown): nothing to courier.
  }

  /**
   * PUT a backup blob for the current device, then record the upload. The
   * server answers a stale or equal generation with a 200 that echoes the
   * generation it kept, so the upload counts only when the echo is the one
   * sent. Anything else throws `BackupNotStoredError` and is not marked;
   * nothing here retries it. Every upload goes through here, so the check
   * holds on every transport: the desktop recovery courier, the Android and
   * iOS create and rotate dialogs, and the background refresh (with iOS's
   * kept bundle). On Android and iOS a create or rotate the server did not
   * keep now rejects to its caller instead of resolving (intended).
   */
  async #putBackup(bundle: BackupBundle): Promise<void> {
    const deviceId = this.status.get("state")?.device_id;
    if (!deviceId) return;
    const stored = await this.#api<{ generation?: unknown } | undefined>(
      "PUT",
      "/e2ee/backup",
      {
        device_id: deviceId,
        header: bundle.header,
        ciphertext: bundle.ciphertext,
        generation: bundle.generation,
      },
    );
    if (stored?.generation !== bundle.generation) {
      throw new BackupNotStoredError();
    }
    this.backupText.set("state", { truncated: bundleTextTruncated(bundle) });
    await this.#invoke("e2ee_backup_mark_uploaded", {
      generation: bundle.generation,
    });
  }

  /**
   * Whether this bridge's native backup status and refresh commands block
   * the shell's main thread. False on every transport: Tauri's were sync
   * commands under the engine lock until they went async with
   * `spawn_blocking` (see `shellRefreshesBackup`). The Encrypted-only setup
   * reads it to poll less often (`recoveryPollMs`) where one does.
   */
  get backupCommandsBlockMainThread(): boolean {
    return false;
  }

  /**
   * Backup status for the Security & Privacy card: local bookkeeping merged
   * with the honest-server signal (`GET /e2ee/backup/status`). The server
   * signal is webview-couriered so a hostile webview can fake it — it drives
   * the nag against an honest server only (design §4.5 H3).
   */
  async backupStatus(): Promise<BackupStatusView> {
    const local = await this.#invoke<{
      exists: boolean;
      generation: number;
      uploaded_generation: number;
      created_at: number;
      refreshed_at: number;
    }>("e2ee_backup_status");

    let serverHasBackup = false;
    try {
      const deviceId = this.status.get("state")?.device_id;
      const res = await this.#api<{
        backups: { device_id: string; generation: number }[];
      }>("GET", "/e2ee/backup/status");
      serverHasBackup = res.backups.some((b) => b.device_id === deviceId);
    } catch (error) {
      console.error("[e2ee] backup status fetch failed", error);
    }

    return {
      exists: local.exists,
      generation: local.generation,
      uploadedGeneration: local.uploaded_generation,
      serverHasBackup,
      createdAt: local.created_at,
      refreshedAt: local.refreshed_at,
    };
  }

  /**
   * Refresh the backup if native says one is due (timer / message delta), and
   * upload the resulting blob. No-op when no backup exists or none is due. On
   * iOS the native arm first returns a bundle the recovery sheet kept (see
   * `#watchOrphanedBackup`). Only `#courierBackupRefresh` calls it, and it
   * also refuses by itself unless the transport `refreshesBackup` (never
   * Android, the website or a window that is not the main one).
   *
   * Single flight per bridge: a caller arriving while a pass runs gets the
   * same promise, and the chain runs ONE more pass after the current one
   * however many callers arrived, so a trigger that lands mid-pass is not
   * lost. Every pass re-checks `#backupTakeAllowed()` before the native
   * take, since the take always clears the kept bundle and a bundle taken
   * when it cannot be PUT is gone. A pass that fails still runs a requested
   * follow-up; the chain then rejects with the last failure.
   */
  refreshBackupIfDue(): Promise<void> {
    if (!this.#transport.refreshesBackup) return Promise.resolve();
    if (this.#backupRefresh) {
      this.#backupRefreshAgain = true;
      return this.#backupRefresh;
    }
    // `.then` defers the chain past the assignment below, so its `finally`
    // can never clear the slot before it is set.
    const flight = Promise.resolve().then(async () => {
      let failed = false;
      let failure: unknown;
      try {
        do {
          this.#backupRefreshAgain = false;
          const selfId = this.#client.user?.id;
          if (!selfId || !this.#backupTakeAllowed()) break;
          // The chain reports the LAST pass that ran: a later success clears
          // an earlier failure (a refused follow-up above keeps it).
          failed = false;
          failure = undefined;
          try {
            const bundle = await this.#invoke<BackupBundle | null>(
              "e2ee_backup_refresh_if_due",
              { userId: selfId },
            );
            if (bundle) await this.#putBackup(bundle);
          } catch (error) {
            failed = true;
            failure = error;
          }
        } while (this.#backupRefreshAgain);
      } finally {
        this.#backupRefresh = null;
      }
      if (failed) throw failure;
    });
    this.#backupRefresh = flight;
    return flight;
  }

  /**
   * Whether a native backup take may run now: a live bridge, a connected
   * session with THIS connection's accepted claim (`PUT /e2ee/backup` needs
   * a device-bound session), and an enabled, published device with an id to
   * PUT under. Shares its terms with `#courierBackupRefresh`'s guard, and is
   * re-read before every pass because a follow-up pass can run long after
   * the caller that asked for it checked.
   */
  #backupTakeAllowed(): boolean {
    const state = this.status.get("state");
    return (
      !this.#disposed &&
      !this.#socketDown &&
      !!this.#client.user?.id &&
      !!state?.enabled &&
      !!state.published &&
      !!state.device_id &&
      this.#claimAccepted === true
    );
  }

  /**
   * Tear this bridge down when the Controller replaces its client (Stage 6
   * MAJOR-1). Marks it disposed, so the courier and any pending follow-up
   * pass refuse; forgets the claim; ends any desktop create or rotate wait;
   * removes the main-window focus listener; and removes the iOS
   * `backupBundleWaiting` listener, which is process-lifetime and would
   * otherwise outlive the bridge. A pass already
   * past its native take still finishes its PUT: the take cleared the kept
   * bundle, so that PUT is its only copy. Idempotent, and never rejects.
   */
  async dispose(): Promise<void> {
    // Protected channels: stop the text manager first, ahead of the iOS-only
    // early return below, so its timers and publish loops never outlive a
    // replaced client on any shell. Idempotent.
    this.disposeProtected();
    // The held_elsewhere retry must not claim for a replaced client
    this.#clearClaimRetry();
    this.#stopEphemeral();
    this.#stopReceipts();
    this.#stopLargeSends();
    this.#ptServerParts?.list.close();
    if (this.#disposed) return;
    this.#disposed = true;
    this.#claimAccepted = null;
    this.#backupRefreshAgain = false;
    this.#settleRecoveryWaiters();
    const focus = this.#backupFocusListener;
    if (focus) {
      this.#backupFocusListener = null;
      window.removeEventListener("focus", focus);
    }
    const subscription = this.#backupBundleWaiting;
    if (!subscription) return;
    try {
      (await subscription)();
    } catch (error) {
      console.error(
        "[e2ee] backup bundle listener removal failed:",
        errorName(error),
      );
    }
  }

  /**
   * iOS (audit M2). A create or rotate whose page goes away while the native
   * recovery sheet is up (WebContent killed, Capacitor reloads the page) has
   * no promise left to return the minted bundle to, so native keeps it for
   * the next `e2ee_backup_refresh_if_due`. Until this, no page ever sent that
   * command: the server kept the old generation, which the new code cannot
   * open, and nothing nagged. The reloaded page re-claims within seconds,
   * usually while the code is still on screen, so the bundle is kept AFTER
   * the claim: the native `backupBundleWaiting` event is the main path, and
   * the post-claim call in `#onClaimResult` covers an event that came before
   * the claim. If the app process dies first, the kept bundle (memory only)
   * is gone; only core's regular due refresh (up to 24 h / 50 messages later)
   * uploads under the new key. Subscribes once per bridge; the transport has
   * no member on any other shell.
   */
  #watchOrphanedBackup(): void {
    if (this.#backupBundleWaiting) return;
    if (!this.#transport.subscribeBackupBundleWaiting) return;
    this.#backupBundleWaiting = this.#transport
      .subscribeBackupBundleWaiting(() => {
        void this.#courierBackupRefresh();
      })
      .catch((error: unknown) => {
        // The post-claim courier still runs on the next claim.
        console.error(
          "[e2ee] backup bundle listener failed:",
          errorName(error),
        );
        return () => {};
      });
  }

  /**
   * Re-check the backup when the main window regains focus, at most once an
   * hour since the courier last ran (`backupRefreshFocusDue`). Only where the
   * transport `refreshesBackup`. `window` is the main window: a chat window
   * is a separate child window with its own focus events. Attached once per
   * bridge; `dispose()` removes it.
   */
  #watchBackupFocus(): void {
    if (this.#backupFocusListener || !this.#transport.refreshesBackup) return;
    const listener = () => {
      if (!backupRefreshFocusDue(this.#backupRefreshAt, Date.now())) return;
      void this.#courierBackupRefresh();
    };
    this.#backupFocusListener = listener;
    window.addEventListener("focus", listener);
  }

  /**
   * Run `refreshBackupIfDue` for the post-claim call, the main-window focus
   * and the iOS kept bundle (`#watchOrphanedBackup`). Guarded like the
   * Encryption tab's `backupStatus()` caller: nothing reaches native unless
   * this device is enabled and published (core's backup generics no longer
   * provision a store since IE Stage 6, but most other engine calls still
   * do). It also waits for THIS connection's accepted device claim:
   * `PUT /e2ee/backup` takes only a session bound to the device
   * (`assert_bound_session`), and the native take always clears the kept
   * bundle, so taking it before the claim could lose it. An event that
   * arrives first does nothing, and the post-claim call takes the bundle.
   * A disposed bridge, a dropped socket and a device with no id to PUT
   * under refuse too (Stage 6 MAJOR-1, MINOR-3); the terms match
   * `#backupTakeAllowed`, which `refreshBackupIfDue` re-reads per pass.
   * Past the guard it stamps the time the focus throttle reads. Best
   * effort: never throws, and logs only the error's name (never the bundle
   * or an id).
   */
  async #courierBackupRefresh(): Promise<void> {
    const state = this.status.get("state");
    if (
      this.#disposed ||
      this.#socketDown ||
      !this.#client.user?.id ||
      !state?.enabled ||
      !state.published ||
      !state.device_id ||
      this.#claimAccepted !== true
    )
      return;
    this.#backupRefreshAt = Date.now();
    try {
      await this.refreshBackupIfDue();
    } catch (error) {
      console.error("[e2ee] backup refresh failed:", errorName(error));
    }
  }

  /**
   * CREATE a recovery code (opt-in step / settings card). The code is shown
   * only on the native surface — a bundled recovery window on desktop, a
   * native `AlertDialog` on Android — and the opaque ciphertext bundle is
   * uploaded on completion. This layer never sees the code.
   */
  async createRecoveryCode(): Promise<void> {
    const selfId = this.#client.user?.id;
    if (!selfId) throw new Error("not signed in");
    if (this.#transport.backupCreateDialog) {
      // Android: the dialog mints + displays the code and hands back only the
      // ciphertext bundle, which we courier to the server (design §7.2). A
      // dialog cancel rejects `declined` — swallow it so a user who backs out
      // sees no error (matching the desktop window's silent close).
      try {
        const bundle = await this.#transport.backupCreateDialog(selfId);
        await this.#putBackup(bundle);
      } catch (error) {
        if ((error as { type?: string })?.type !== "declined") throw error;
      }
      return;
    }
    await this.#ensureBackupCourier();
    await this.#openRecoveryAndWait("create", selfId);
  }

  /** Rotate the recovery code (re-auth-gated in the UI). */
  async rotateRecoveryCode(): Promise<void> {
    const selfId = this.#client.user?.id;
    if (!selfId) throw new Error("not signed in");
    if (this.#transport.backupRotateDialog) {
      try {
        const bundle = await this.#transport.backupRotateDialog(selfId);
        await this.#putBackup(bundle);
      } catch (error) {
        if ((error as { type?: string })?.type !== "declined") throw error;
      }
      return;
    }
    await this.#ensureBackupCourier();
    await this.#openRecoveryAndWait("rotate", selfId);
  }

  /**
   * Fetch this account's backup blobs (MFA-ticketed) and drive the native
   * recovery surface to enter the code and restore. Returns the number of
   * blobs offered (0 ⇒ nothing to restore).
   */
  async restoreFromBackup(mfaTicketToken: string): Promise<number> {
    return (await this.restoreFromBackupReport(mfaTicketToken)).blobs;
  }

  /**
   * `restoreFromBackup` with what the restore said about the Protected
   * channel text section (S4, design 8.5; `restoreTextSummary`). Only a
   * native dialog (Android) hands its report back; iOS, an older shell and
   * the desktop recovery window read as "nothing reported".
   */
  async restoreFromBackupReport(
    mfaTicketToken: string,
  ): Promise<{ blobs: number; text: RestoreTextSummary }> {
    const unreported = restoreTextSummary(null);
    const selfId = this.#client.user?.id;
    if (!selfId) throw new Error("not signed in");

    const res = await this.#api<{ backups: BackupBlob[] }>(
      "GET",
      "/e2ee/backup",
      undefined,
      { "X-MFA-Ticket": mfaTicketToken },
    );
    if (res.backups.length === 0) return { blobs: 0, text: unreported };

    // Pass the server-claimed generation so native can cross-check it against
    // the AEAD-authenticated header (design §6.2 M2).
    const blobs = res.backups.map((b) => ({
      header: b.header,
      ciphertext: b.ciphertext,
      server_generation: b.generation,
    }));

    if (this.#transport.backupRestoreDialog) {
      // Capacitor: the dialog enters the code and restores natively. A dialog
      // cancel rejects `declined`: report 0 restored (the user backed out)
      // rather than surfacing an error.
      let republish: Record<string, unknown> | null;
      try {
        republish = await this.#transport.backupRestoreDialog(selfId, blobs);
      } catch (error) {
        if ((error as { type?: string })?.type === "declined") {
          return { blobs: 0, text: unreported };
        }
        throw error;
      }
      // The restore added a NEW device (multi-device D1): iOS answers null,
      // Android its `RestoreReport` (`new_device_id` = this install,
      // `device_id` = the source). No server row yet, so no claim; the first
      // publication waits for `finishSetup` (D3).
      if (republish === null || typeof republish.new_device_id === "string") {
        await this.refreshStatus();
        const source = republish?.device_id;
        this.#raisePublishPendingIfUnpublished(
          typeof source === "string" ? source : null,
        );
        return {
          blobs: res.backups.length,
          text: restoreTextSummary(republish),
        };
      }
      // An older shell cloned the source device and returned its fresh-OTK
      // republish. Defer it until AFTER the claim (design §6.3): the
      // restored device_id already exists server-side, so the republish PUT
      // needs a device-bound session, which only the accepted claim provides.
      // #onClaimResult drains it.
      this.#pendingRestoreRepublish = republish;
      await this.refreshStatus();
      const status = this.status.get("state");
      if (status?.device_id) this.#requestClaim(status.device_id);
      return { blobs: res.backups.length, text: unreported };
    }

    await this.#ensureBackupCourier();
    await this.#invoke("e2ee_backup_open_recovery", {
      mode: "restore",
      userId: selfId,
      blobs,
    });
    return { blobs: res.backups.length, text: unreported };
  }

  /**
   * Delete this device's server-side backup (MFA-gated) and forget the local
   * bookkeeping. Re-auth-gated in the UI, like the wipe flow.
   */
  async deleteBackup(mfaTicketToken: string): Promise<void> {
    const deviceId = this.status.get("state")?.device_id;
    if (deviceId) {
      await this.#api("DELETE", `/e2ee/backup/${deviceId}`, undefined, {
        "X-MFA-Ticket": mfaTicketToken,
      });
    }
    await this.#invoke("e2ee_backup_forget_local");
  }

  /** Native conversation state (per-device status + binding_verified) */
  conversationState(peerUserId: string): Promise<{
    peer_user_id: string;
    encrypted_since: number | null;
    devices: {
      device_id: string;
      status: "active" | "identity_changed" | "revoked";
      binding_verified: boolean;
      has_active_session: boolean;
      /** Capability bits the device proved; absent = none */
      features?: number;
    }[];
    /** Message status (Slice 3): how far the peer reported my rows */
    status_delivered_to?: ReceiptPointer;
    status_opened_to?: ReceiptPointer;
    /** Bit 2 on some active device of the peer */
    peer_status_capable?: boolean;
    /** An authenticated receipt from the peer was applied here */
    status_receipt_seen?: boolean;
  }> {
    return this.#invoke("e2ee_conversation_state", { peerUserId });
  }

  /**
   * Explicitly accept a changed peer identity (the ONLY unblock path). The
   * shells gate this on a NATIVE dialog naming the member and showing the
   * safety number over the pending keys; the commit is bound to those
   * keys. Resolves `"ok"` once accepted, or the `IdentityConfirmOutcome`
   * answer the dialog gave (nothing written); every other failure throws
   * its typed native error.
   */
  async acceptIdentityChange(
    peerUserId: string,
    deviceId: string,
  ): Promise<IdentityConfirmOutcome> {
    try {
      await this.#invoke(
        "e2ee_accept_identity_change",
        this.#identityConfirmArgs(peerUserId, deviceId),
      );
    } catch (error) {
      const outcome = identityConfirmOutcomeOf(error);
      if (outcome) return outcome;
      throw error;
    }
    await this.#refreshMode(peerUserId);
    await this.#syncRecent(peerUserId);
    return "ok";
  }

  /** Decrypted plaintext rows for a reported message (reporter-side) */
  async plaintextForReport(
    peerUserId: string,
    messageId: string,
  ): Promise<string | undefined> {
    const rows = await this.#invoke<HistoryRow[]>("e2ee_history", {
      peerUserId,
      before: null,
      limit: 100,
    });
    return rows.find((row) => row.id === messageId)?.content ?? undefined;
  }

  // ================================================================
  // Media E2EE — MLS call control plane (slice 6.3)
  //
  // Thin wrappers over the native `e2ee_call_*` / `e2ee_mls_*` IPC surface,
  // riding the SAME transport seam as text (plan §4.2 — no new machinery).
  // The webview is a courier: it shuttles PUBLIC wire shapes between
  // HTTP/WebSocket and native. The ONE secret-bearing call is
  // `callFrameKeys` — the documented §7.2 egress — whose result is handed
  // straight to `MlsKeyProvider`, memory-only, never persisted or logged.
  // ================================================================

  // (The old `callStates` ReactiveMap was deleted — rejoin plan §4.5: zero
  // readers ever materialized; the call UI's reactive session-state signal
  // lives in `state.tsx`, driven by the session's `onStateChange`.)

  /**
   * Active call session's inbound `Mls*` event sink (see `registerMlsSink`);
   * null between calls. At most one call is active at a time.
   */
  #mlsSink: MlsSessionSink | null = null;
  /**
   * The active call session's transport binding (`MlsCallTransport`),
   * registered with its sink and cleared with it: the disposal signal every
   * call-plane request rides, and the first-429 notifier.
   */
  #mlsCall: MlsCallTransport | null = null;
  /**
   * MLS envelopes that arrived while no sink was registered — above all the
   * connect-time mailbox drain, which lands before any call session exists.
   * Held unacked, flushed in order into the next registered sink. Cleared
   * before each accepted claim's drain, on disable/wipe, and when the store
   * or device is found not to belong to the signed-in account. Sign-out has
   * no hook here because it needs none: the client lifecycle builds a new
   * `Client`, and with it a new bridge, on every sign-out, so what this one
   * holds is never handed to the next account's call.
   */
  #mlsBuffer = new MlsInboundBuffer();

  /**
   * Where the resume records live (`resumeRecordStorage`); `null` means no
   * record can be written or read, so nothing is ever resumed.
   */
  readonly #resumeStorage: ResumeStorage | null = resumeRecordStorage();

  /**
   * Call groups kept on disk after a hang-up so a quick rejoin can resume
   * them, the resume claim on them, and the recency records (join-latency
   * plan, "Dispose / keep"). The lifecycle is the pure `mlsResumeKeep.ts`;
   * this binds it to the wall clock (a record must survive Ctrl+R),
   * `setTimeout`, `sessionStorage` and the native delete. Every cleanup of a
   * call group, `callLeaveCleanup` included, goes through it.
   */
  readonly #kept = new KeptLocalGroups({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>),
    deleteLocal: (groupId) => this.#deleteLocalGroup(groupId),
    storage: this.#resumeStorage,
    newToken: () => globalThis.crypto?.randomUUID?.() ?? ulid(),
  });

  /**
   * Hand one MLS envelope to the active sink, hold it until one exists, or
   * drop it (`mlsHoldVerdict`). Dropping acks nothing: the copy stays queued
   * in its device's server-side mailbox.
   *
   * The live sink gets every copy and filters them itself. With no sink,
   * only this device's copies are held. A live MLS push goes to the
   * recipient's user channel (delta `commits_submit.rs` publishes each
   * device's copy with `.private(user)`), so every session of the account
   * receives the copies addressed to all of its devices; held, the other
   * devices' copies would only fill the 512-envelope cap ahead of ours.
   * While this device's id is not yet known everything is held, and the
   * session's own recipient filter drops the rest at flush. While E2EE is
   * disabled here nothing is held: a disabled bridge must not hand a later
   * call envelopes it will never ack.
   */
  #deliverMlsEnvelope(event: MlsBufferedEnvelope): void {
    const sink = this.#mlsSink;
    const status = this.status.get("state");
    const verdict = mlsHoldVerdict({
      sinkPresent: sink !== null,
      enabled: status?.enabled,
      ownDeviceId: status?.device_id,
      recipientDeviceId: event.recipientDeviceId,
    });
    if (verdict === "sink") sink?.(event);
    else if (verdict === "hold") this.#mlsBuffer.push(event);
  }

  /**
   * Register the active call session's inbound sink for `Mls*` events
   * (`MlsJoinRequested` / `MlsCommit` / `MlsWelcome` / `MlsCtl`, and the MLS
   * envelopes of the mailbox drain), and its transport binding — the
   * disposal signal that cuts every call-plane request on hang-up, and the
   * first-429 notifier its fail-safe latches from. Returns an unregister fn
   * (idempotent — only clears if still the current sink).
   *
   * Envelopes that arrived while no sink was registered were held in
   * `#mlsBuffer`; they are flushed into `sink` synchronously, in arrival
   * order, before this returns, so nothing delivered after registration can
   * overtake them. Join intents are never held (a late replay could admit a
   * joiner who has left). A held envelope is still queued + unacked
   * server-side: never ack what no call consumes. The session — NOT this
   * bridge — acks after durable processing (§3.3).
   */
  registerMlsSink(
    sink: MlsSessionSink,
    transport: MlsCallTransport = {},
  ): () => void {
    this.#mlsSink = sink;
    this.#mlsCall = transport;
    for (const held of this.#mlsBuffer.drain()) {
      // One envelope the session throws on must not cost it the rest; the
      // one that threw is still queued server-side for the next drain.
      try {
        sink(held);
      } catch (error) {
        console.error("[mls] held envelope flush failed", error);
      }
    }
    return () => {
      if (this.#mlsSink === sink) {
        this.#mlsSink = null;
        this.#mlsCall = null;
      }
    };
  }

  /**
   * Acknowledge MLS envelopes (drop them from this device's server-side
   * mailbox) after the call session has DURABLY processed them natively
   * (§3.3). Same `E2EEAck` the text path sends per-envelope, but driven by the
   * MLS drain rather than `#handleEnvelope`. Only ack what native accepted or
   * terminally dropped — never a parked (gap) or transiently-failed envelope.
   */
  ackEnvelopes(ids: string[]): void {
    if (!ids.length) return;
    this.#client.events.send({ type: "E2EEAck", ids });
  }

  /** Create the MLS group for a new call (`POST /mls/groups` body). */
  callCreate(
    channelId: string,
    userId: string,
    supersedes?: string,
  ): Promise<MlsCallCreated> {
    return this.#invoke("e2ee_call_create", {
      channelId,
      userId,
      supersedes: supersedes ?? null,
    });
  }

  /**
   * Sign + persist a join intent (`POST /mls/groups/<id>/join_intent` body).
   *
   * **T-15 client-leg (carried 6.2 gate item).** `group_id ↔ channel_id` has
   * no cryptographic anchor the joiner can check — native binds `channel_id`
   * into the signed intent but cannot judge it against user intent, and the
   * Welcome's MLS GroupContext carries `group_id` only (no channel). So THIS
   * is the sole place the binding is checked: refuse loudly unless the
   * DS-asserted `channel_id` for the group equals the channel the user
   * actually intended to join, and sign the USER-intended channel — never a
   * server echo. A hostile DS steering the joiner into a different channel's
   * group is caught here, before any signature.
   */
  callJoinIntent(params: {
    groupId: string;
    /** The channel the user actually chose to join (route/UI truth). */
    intendedChannelId: string;
    /** The `channel_id` the DS create/join response asserted for the group. */
    dsResponseChannelId: string;
    userId: string;
  }): Promise<MlsJoinIntentPayload> {
    if (params.dsResponseChannelId !== params.intendedChannelId) {
      throw new E2EESendError(
        `MLS call join refused: the delivery service returned channel ` +
          `${params.dsResponseChannelId} for group ${params.groupId}, but the ` +
          `channel you chose is ${params.intendedChannelId} (group↔channel ` +
          `binding mismatch — T-15).`,
        "native",
      );
    }
    return this.#invoke("e2ee_call_join_intent", {
      groupId: params.groupId,
      // Bind the USER-intended channel into the signed intent, never the
      // server-echoed value.
      channelId: params.intendedChannelId,
      userId: params.userId,
    });
  }

  /**
   * Verify a fanned-out join intent against OUR pinned identity for the
   * claimed device (read-only, native). The rejoin trust gate: a member
   * never stages the stale-leaf Remove a `rejoin` event asks for on the
   * server relay alone — the same check `callAdmit` runs for the Add path.
   */
  callVerifyJoinIntent(request: MlsJoinRequest): Promise<void> {
    return this.#invoke("e2ee_call_verify_join_intent", { request });
  }

  /** Admit a joiner: stage an Add commit + Welcome (verified natively). */
  callAdmit(
    request: MlsJoinRequest,
    claimed: MlsClaimedKeyPackage,
  ): Promise<MlsSubmitCommit> {
    return this.#invoke("e2ee_call_admit", { request, claimed });
  }

  /**
   * Process one inbound MLS envelope and classify the disposition
   * (carried 6.2 ack-and-drop item). The caller (the 6.4 mailbox drain)
   * acts on `kind`:
   *  - `processed`  → ack the envelope (epoch may have advanced);
   *  - `park`       → do NOT ack; gap-refetch the missing epochs (invariant 10);
   *  - `drop`       → ack the envelope and drop it (poisoned / wiped / refused —
   *                   never retry a group the native layer will keep rejecting);
   *  - `error`      → do NOT ack; surface the unexpected error.
   */
  async processEnvelope(
    envelope: MlsEnvelope,
    userId: string,
  ): Promise<EnvelopeDisposition> {
    try {
      const outcome = await this.callProcess(envelope, userId);
      return { kind: "processed", outcome, ack: true };
    } catch (error) {
      return classifyEnvelopeError(error);
    }
  }

  /** Raw process wrapper (no classification) — used by `processEnvelope`. */
  callProcess(
    envelope: MlsEnvelope,
    userId: string,
  ): Promise<MlsProcessOutcome> {
    return this.#invoke("e2ee_call_process", { envelope, userId });
  }

  /**
   * Merge OUR staged commit after an authoritative DS `Won`. `wonEpoch` MUST
   * come from that authoritative response — NEVER a guess (native re-checks
   * `wonEpoch == staged`, but the trust rule is the caller's). A dangling
   * staged commit after a crash/reload is discarded with the group by the
   * rejoin plan's startup wipe — never merged blind.
   */
  callCommitWon(groupId: string, wonEpoch: number): Promise<MlsProcessOutcome> {
    return this.#invoke("e2ee_call_commit_won", { groupId, wonEpoch });
  }

  /** Discard OUR staged commit after a DS `Lost`; the caller then rebases. */
  callCommitLost(groupId: string): Promise<void> {
    return this.#invoke("e2ee_call_commit_lost", { groupId });
  }

  // (`reconcilePendingCommit` stays deleted — rejoin plan Q3: its
  // `dsWonEpoch` input has no source, and a dangling staged commit is never
  // merged or rebased from here.)

  /**
   * The epoch this device's own staged commit for `groupId` would establish
   * (native `current_epoch + 1`), or `null` when nothing is staged. Read-only
   * natively. A staged commit is persisted, so it survives a reload; the
   * resume prefetch reads it because a group with one must not be resumed
   * (join-latency audit B3): that group takes the join path, which deletes
   * it, staged commit and all, never merging it blind. Throws when the group
   * is not held.
   */
  callPendingCommitEpoch(groupId: string): Promise<number | null> {
    return this.#invoke("e2ee_call_pending_commit_epoch", { groupId });
  }

  /**
   * Wipe local MLS state for a call group. Goes through the kept-group
   * registry's single cleanup path (R-W2-2): the group leaves any keep entry,
   * is marked in flight and loses its resume records BEFORE the native
   * delete, so no resume can claim a group that is halfway off the disk.
   */
  callLeaveCleanup(groupId: string): Promise<void> {
    return this.#kept.cleanup(groupId);
  }

  /**
   * The native delete behind every call-group cleanup. The native op opens
   * the engine, and opening a store that is not there CREATES it (desktop
   * `with_engine`, which is not on the never-provision surface) — so a delete
   * that runs after a wipe, such as a keep expiring or the wipe path's own
   * discard, would bring back the store the user just destroyed and make a
   * key-backup restore refuse it. No store means no group to delete, so an
   * unprovisioned device skips the native call.
   */
  async #deleteLocalGroup(groupId: string): Promise<void> {
    if (!(await this.#isProvisioned())) return;
    await this.#invoke("e2ee_call_leave_cleanup", { groupId });
  }

  /**
   * Keep a hung-up call's group on disk for `ms` so a quick rejoin can resume
   * it; it is deleted when that runs out. Refused, and the group deleted at
   * once, while E2EE is not enabled here, while either ownership latch is
   * set, or for good once `discardKeptLocalGroups` has run.
   *
   * `true` when a keep entry now exists: the caller may write the resume
   * record. `false` when the keep was refused, by any rule above or because
   * the group's delete is already in flight: the group is being, or will be,
   * deleted, so no resume record may name it.
   */
  keepLocalGroup(groupId: string, channelId: string, ms: number): boolean {
    if (
      this.status.get("state")?.enabled !== true ||
      this.deviceOwnedElsewhere.has("state") ||
      this.storeOwnedByAnotherAccount.has("state")
    ) {
      this.#kept.cleanup(groupId).catch((error: unknown) => {
        console.warn("[mls] refused keep: cleanup failed", {
          groupId,
          error,
        });
      });
      return false;
    }
    return this.#kept.keep(groupId, channelId, ms);
  }

  /**
   * Claim the channel's kept group for a resume: its expiry is suspended at
   * its original deadline until the claim is handed back or the group is
   * released. `null` when there is nothing claimable.
   */
  claimKeptLocalGroup(channelId: string): ResumeClaim | null {
    return this.#kept.claim(channelId);
  }

  /**
   * Stop tracking `groupId` without deleting it — the session adopted it or
   * is about to delete it itself. No timer of the registry touches it after.
   * `false` when the group's cleanup is already in flight (W2-m2): it is on
   * its way off the disk, so an adopter must not resume it and takes the
   * join path instead.
   */
  releaseKeptGroup(groupId: string): boolean {
    return this.#kept.release(groupId);
  }

  /**
   * Gather, read-only, what the session's resume decision needs for
   * `channelId` (join-latency plan, "Prefetch"): the claimed kept group or
   * the recency record's group, its native state and staged commit, the
   * channel's open group and the commits since the local epoch. The DS
   * requests ride `signal`. Never rejects; `null` when there is no candidate,
   * no signed-in device, or the prefetch was aborted or failed (a failed
   * candidate is deleted first).
   */
  prefetchResume(
    channelId: string,
    signal?: AbortSignal,
  ): Promise<ResumePrefetch<MlsCommitInfo & ResumeCommitRef> | null> {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    return runResumePrefetch<MlsCommitInfo>(
      {
        kept: this.#kept,
        storage: this.#resumeStorage,
        now: () => Date.now(),
        self: userId && deviceId ? { userId, deviceId } : null,
        openGroup: (id, s) => this.mlsOpenGroup(id, s),
        callState: (g) => this.callState(g),
        pendingCommitEpoch: (g) => this.callPendingCommitEpoch(g),
        fetchCommits: (g, from, s) => this.mlsFetchCommits(g, from, s),
      },
      channelId,
      signal,
    );
  }

  /** Record that `groupId` was live for `channelId` at `epoch`, now. */
  touchResumeRecord(channelId: string, groupId: string, epoch: number): void {
    writeResumeRecord(this.#resumeStorage, channelId, {
      groupId,
      epoch,
      at: Date.now(),
    });
  }

  clearResumeRecord(channelId: string): void {
    clearStoredResumeRecord(this.#resumeStorage, channelId);
  }

  /**
   * Sign-out: delete every kept group and every resume record, and refuse
   * keeps for the rest of this bridge's life. Never rejects.
   */
  discardKeptLocalGroups(): Promise<void> {
    this.#kept.setKeepsRefused(true);
    return this.#kept.discardAll();
  }

  /**
   * Delete every kept group for `channelId` — claimed or not — plus the group
   * its resume record names when no keep entry holds it, and clear that
   * record (W2-m1). A startup join that is not resuming runs this before it
   * creates or joins: a prefetch that came back null can still leave the
   * channel's kept group on disk while the startup wipe's token is spent,
   * and its keep timer (suspended, if another attempt holds the claim) need
   * not fire before the join's Welcome for that same group arrives — which
   * native refuses while the group is held. Keeps stay allowed afterwards.
   * Never rejects.
   */
  discardKeptForChannel(channelId: string): Promise<void> {
    return this.#kept.discardChannel(channelId);
  }

  /**
   * The LOCAL group ids the native store holds for a channel — the rejoin
   * plan's startup existence probe (§4.1/F5): existence tested by existence,
   * never readability (`callState` throws on the corrupt post-crash group,
   * which is exactly the one that most needs the wipe). Keyed on the
   * USER-intended channel, so a hostile DS can never steer the destructive
   * sweep this feeds (F1). Older shells lack the op — callers degrade.
   */
  callLocalGroups(channelId: string): Promise<string[]> {
    return this.#invoke("e2ee_call_local_groups", { channelId });
  }

  /** Stage the epoch-heartbeat commit (HPKE-only self-update). */
  callHeartbeat(groupId: string): Promise<MlsSubmitCommit> {
    return this.#invoke("e2ee_call_heartbeat", { groupId });
  }

  /** Stage a Remove commit for a departed/ghost member. */
  callRemove(
    groupId: string,
    targetUserId: string,
    targetDeviceId: string,
  ): Promise<MlsSubmitCommit> {
    return this.#invoke("e2ee_call_remove", {
      groupId,
      targetUserId,
      targetDeviceId,
    });
  }

  /** Call-roster snapshot (display only — no key material). */
  callState(groupId: string): Promise<MlsCallState> {
    return this.#invoke("e2ee_call_state", { groupId });
  }

  /**
   * Claimed `user:device` leaf identities for a group, UNVERIFIED.
   *
   * Signalling ONLY: it exists because acceptance is whole-roster, so one
   * unpinned leaf fails `callState` without naming the device it is missing.
   * Use it to decide which signed device listings to reconcile — never as an
   * identity claim. Every trust decision still runs through the native leaf
   * verification, and pinning is separately gated.
   */
  callRosterIdentities(groupId: string): Promise<string[]> {
    return this.#invoke("e2ee_call_roster_identities", { groupId });
  }

  /**
   * **THE documented §7.2 egress.** Per-sender, per-epoch 32-byte HKDF frame
   * key MATERIAL (+ the previous epoch during rotation overlap) for the
   * LiveKit worker. Handed straight to `MlsKeyProvider` — memory-only, never
   * persisted, never logged. Nothing else secret crosses this seam.
   */
  callFrameKeys(groupId: string): Promise<MlsFrameKeys> {
    return this.#invoke("e2ee_call_frame_keys", { groupId });
  }

  /**
   * Request a whole-call downgrade to plaintext (§3.4). Gated by a BLOCKING
   * native OS dialog whose non-enrolled roster is computed NATIVELY from the
   * group's VERIFIED MLS roster (6.5, closes the 6.3 [6.5 crypto LOW]): the
   * webview supplies the live SFU identities (attacker-controlled only in the
   * safe direction — can distort what is displayed, never suppress the dialog)
   * plus display names for rendering. On confirm this ALSO arms the native
   * announce gate; resolves Ok, rejects with `declined` on cancel.
   */
  callConfirmDowngrade(
    groupId: string,
    sfuParticipants: string[],
    displayNames: Record<string, string>,
  ): Promise<void> {
    return this.#invoke("e2ee_call_confirm_downgrade", {
      groupId,
      sfuParticipants,
      displayNames,
    });
  }

  /**
   * Clear the call's confirmed-downgrade grant (6.5 gate LOW-1): invoked on
   * a T6 re-upgrade so the announce oracle closes with the interlude, not at
   * call end. Clearing is the SAFE direction (only forces a fresh confirm).
   */
  callClearDowngrade(groupId: string): Promise<void> {
    return this.#invoke("e2ee_call_clear_downgrade", { groupId });
  }

  /**
   * Native-computed non-enrolled verdict (the roster panel + banner read
   * this): device-qualified SFU identities absent from the group's VERIFIED
   * MLS roster. The webview supplies the live SFU list; native intersects.
   * Attacker-controlled only in the safe direction (can over-report, never
   * hide a real non-enrolled participant that would trip the loud state).
   */
  callNonEnrolled(
    groupId: string,
    sfuParticipants: string[],
  ): Promise<string[]> {
    return this.#invoke("e2ee_call_non_enrolled", { groupId, sfuParticipants });
  }

  /**
   * Mint the group-encrypted §3.4 mode announcement (an MLS application
   * message; never advances an epoch). CONFIRM-GATED natively: rejects with
   * `mls_not_confirmed` unless `callConfirmDowngrade` already succeeded for
   * this call — so a compromised webview can re-request an announce (the
   * interlude re-announce after an epoch change) but never ORIGINATE one for
   * an unconfirmed call. Returns the `POST /mls/groups/<id>/messages` body.
   */
  callAnnounce(groupId: string, userId: string): Promise<MlsCtlPayload> {
    return this.#invoke("e2ee_call_announce", { groupId, userId });
  }

  /**
   * `POST /mls/groups/<id>/messages` — relay a group-encrypted MLS
   * application message (the §3.4 ctl-announce) to the roster. Member-gated +
   * rate-limited server-side; `feature_disabled` when the flag is off (quiet).
   * `payload.ciphertext` is opaque — no key material crosses.
   */
  mlsSendCtl(payload: MlsCtlPayload): Promise<MlsHttpResult<void>> {
    return this.#apiMls("POST", `/mls/groups/${payload.group_id}/messages`, {
      device_id: this.status.get("state")?.device_id,
      ciphertext: payload.ciphertext,
    });
  }

  /** Generate + record a KeyPackage batch (`PUT /mls/key_packages` body). */
  mlsPublishKeyPackages(userId: string): Promise<MlsPublishKeyPackages> {
    return this.#invoke("e2ee_mls_publish_key_packages", { userId });
  }

  /** Low-water KeyPackage replenish driven by the server-reported count. */
  mlsReplenish(
    userId: string,
    serverRemaining: number,
  ): Promise<MlsPublishKeyPackages | null> {
    return this.#invoke("e2ee_mls_replenish", { userId, serverRemaining });
  }

  /** Prune expired local KeyPackage bookkeeping (client-timer driven). */
  mlsExpireKeyPackages(): Promise<void> {
    return this.#invoke("e2ee_mls_expire_key_packages");
  }

  // ================================================================
  // Media E2EE — MLS Delivery Service couriers (slice 6.4)
  //
  // Thin HTTP couriers over the SAME transport seam as text E2EE (`#api` +
  // the arbitration-aware `#apiMls`). Every body/response is PUBLIC material
  // or opaque ciphertext — no key material crosses here (the sole secret
  // egress stays `callFrameKeys`). `POST /mls/groups` and `.../commits` are
  // arbitrated: a 409 is a create-race / commit-Lost, NORMAL control flow
  // (never an exception). Every route 400s `FeatureDisabled` when the
  // media-E2EE flag is off (§3.4 L4), surfaced as a quiet `feature_disabled`
  // outcome so the session stays plaintext without a loud NOT-ENCRYPTED latch.
  // ================================================================

  /**
   * Arbitration- and feature-flag-aware MLS fetch. Unlike `#api` (which throws
   * on any non-2xx), this returns 409 arbitration and feature-off as NORMAL
   * `MlsHttpResult` outcomes so the session treats create-race / commit-Lost /
   * media-E2EE-disabled as control flow, not exceptions (judgment call 3, L4).
   * Any OTHER non-2xx still throws.
   */
  async #apiMls<T>(
    method: string,
    path: string,
    body?: unknown,
    opts?: {
      arbitrated?: boolean;
      mfaRetryable?: boolean;
      notFoundOutcome?: boolean;
      callFullOutcome?: boolean;
      headers?: Record<string, string>;
      /**
       * Per-route budget / signal / deadline; the active call's signal and
       * `MLS_REQUEST_DEADLINE_MS` are the defaults.
       */
      transport?: RatelimitTransportOptions;
    },
  ): Promise<MlsHttpResult<T>> {
    const [authHeader, authValue] = this.#client.authenticationHeader;

    // A 429 is waited out (bounded) inside `#fetchRatelimited`; past the
    // bound it throws `E2EERateLimitError`, which the session treats like
    // any other thrown transport failure — loud, never plaintext. Every
    // /mls/ request belongs to the active call, so its disposal signal cuts
    // the wait (and the request) the moment the call ends — and EVERY /mls/
    // request rides the per-request deadline (`MLS_REQUEST_DEADLINE_MS`,
    // 429 waits included), so a delivery service that accepts the
    // connection and never answers becomes a thrown `E2EERequestTimeoutError`
    // the session's ladders route to loud, never an open-ended hold on the
    // publish gate. A caller may shorten the deadline; none may drop it.
    const response = await this.#fetchRatelimited(
      method,
      path,
      {
        method,
        headers: {
          [authHeader]: authValue,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(opts?.headers ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      {
        deadlineMs: MLS_REQUEST_DEADLINE_MS,
        ...opts?.transport,
        signal: opts?.transport?.signal ?? this.#mlsCall?.signal,
      },
    );

    if (response.ok) {
      const parsed =
        response.status === 204
          ? (undefined as T)
          : ((await response.json()) as T);
      return { kind: "ok", body: parsed };
    }

    // 409 on an arbitrated route: the body carries the winner (the open group
    // id, or the winning commit to rebase onto). Never an exception.
    if (opts?.arbitrated && response.status === 409) {
      return { kind: "conflict", body: (await response.json()) as T };
    }

    // MlsCallFull (409) on an opted-in NON-arbitrated route (`mlsJoinIntent`):
    // the roster is at the ceiling and this NEW joiner is refused (A3). Normal
    // control flow — the joiner auto-leaves (never a lingering non-enrolled).
    if (opts?.callFullOutcome && response.status === 409) {
      const err = (await response.json().catch(() => null)) as {
        type?: string;
      } | null;
      if (err?.type === "MlsCallFull") return { kind: "call_full" };
      throw new Error(
        `E2EE MLS ${method} ${path} failed: 409 ${err?.type ?? "conflict"}`,
      );
    }

    // Feature-off (400 `FeatureDisabled`): "not an E2EE call" — quiet. The
    // session stays plaintext and MUST NOT latch a loud NOT-ENCRYPTED state.
    if (response.status === 400) {
      const err = (await response.json().catch(() => null)) as {
        type?: string;
      } | null;
      if (err?.type === "FeatureDisabled") return { kind: "feature_disabled" };
      throw new Error(
        `E2EE MLS ${method} ${path} failed: 400 ${err?.type ?? "bad request"}`,
      );
    }

    // LEGACY-SERVER fallback (publish-UX plan §3.3): a pre-§3.1 server MFA-
    // gates the first MLS KeyPackage publish per device and returns 401
    // `InvalidToken` when no `X-MFA-Ticket` is presented. The auth guard
    // already validated the session, so a 401 reaching HERE means "an MFA
    // ticket is required", not a dead session. Surface it as a normal outcome
    // ONLY for the opted-in publish route (the session prompts once and
    // retries); a 401 on any other MLS route stays a thrown auth failure.
    // An upgraded server never demands a publish-time ticket; remove this
    // arm in a post-rollout cleanup.
    if (opts?.mfaRetryable && response.status === 401) {
      return { kind: "mfa_required" };
    }

    // 404 on an opted-in route: the group no longer exists or was CLOSED
    // (e.g. the DS's solo-stale rejoin close) — the joiner treats this as
    // "re-establish onto the create path", not a failure.
    if (opts?.notFoundOutcome && response.status === 404) {
      return { kind: "not_found" };
    }

    throw new Error(`E2EE MLS ${method} ${path} failed: ${response.status}`);
  }

  /**
   * `PUT /mls/key_packages` — publish/replenish this device's KeyPackages so
   * admitters can claim one to add us. Every publication rides the
   * device-bound session + server-verified credential binding — no MFA
   * (publish-UX plan §3.1); `mfaTicket` only serves the legacy-server
   * fallback (plan §3.3). `payload` is produced natively by
   * `mlsPublishKeyPackages` / `mlsReplenish`.
   */
  mlsPutKeyPackages(
    payload: MlsPublishKeyPackages,
    mfaTicket?: string,
  ): Promise<MlsHttpResult<ResponsePublishMlsKeyPackages>> {
    const run = this.#apiMls<ResponsePublishMlsKeyPackages>(
      "PUT",
      "/mls/key_packages",
      payload,
      {
        mfaRetryable: true,
        headers: mfaTicket ? { "X-MFA-Ticket": mfaTicket } : undefined,
      },
    );
    // The store knows its account from the first of these on: what it holds
    // of Protected servers is read, and told to it, again
    run.then(
      (res) => {
        if (res.kind === "ok") this.#protectedServersNow();
      },
      () => undefined,
    );
    return run;
  }

  /**
   * `POST /mls/key_packages/claim` — atomically consume one KeyPackage per
   * target device for admission. The caller MUST re-verify each returned
   * `binding_signature` natively (via `callAdmit`) — the DS relay is never the
   * trust decision.
   */
  mlsClaimKeyPackage(
    body: MlsClaimKeyPackagesBody,
  ): Promise<MlsHttpResult<ResponseClaimMlsKeyPackages>> {
    // Admit path: ONE retry — the session's 5 s re-drive is the outer ladder.
    return this.#apiMls("POST", "/mls/key_packages/claim", body, {
      transport: { maxRetries: CALL_PLANE_RATELIMIT_RETRIES },
    });
  }

  // ================================================================
  // BEGIN protected seam (W4 lane B5, plan 4.3, D3 D4 D6 D8 D10 D12 D13)
  //
  // Protected channels: the text-plane manager (`protectedText.ts`) wired
  // into this bridge. Every member the seam adds lives between the BEGIN and
  // END markers (placement rule PA#10). Outside them the seam only touches
  // the three MLS event arms (`routeMls` runs BEFORE `#deliverMlsEnvelope` /
  // `#mlsSink`), the four `#mlsBuffer.clear()` sites (the pre-index buffer is
  // cleared with it), the end of `#onReady` and the D12 KeyPackage gate.
  //
  // Never touches `#encryptedIds`: protected rows use the SDK's
  // channel-keyed predicate (D2). Never sends `Idempotency-Key`. Installs no
  // draft-guard resolver (lane C5 owns it). Logs ids only (D16).
  // ================================================================

  /** Routing index (D4): every server-protected or pinned channel. */
  readonly #ptIndex = new TextIdIndex();
  /** Channels whose `#ptIndex.addChannel` resolved. */
  readonly #ptIndexed = new Set<string>();
  /**
   * The pre-index hold (D4 steps 2 and 6): a second `MlsInboundBuffer`,
   * cleared at every site that clears `#mlsBuffer`. Each entry also carries
   * its bonfire event, so the commit declarations survive the wait (D5).
   */
  readonly #ptPreIndex = new MlsInboundBuffer();
  #ptManager: ProtectedTextManager | null = null;
  /**
   * Counts the managers that came and went: a page that asks for the owner's
   * work before the first one is up must be told of it.
   */
  readonly #ptManagers = new ReactiveMap<"count", number>();
  /** The manager's lifetime; aborted on dispose (`port.sleep` rejects). */
  #ptLife: AbortController | null = null;
  /** `<userId>:<deviceId>` the manager was built for. */
  #ptManagerKey: string | null = null;
  /** Channels handed to the current manager (dedupes `onChannelProtected`). */
  readonly #ptForwarded = new Set<string>();
  /**
   * W4d F#3: forwarded channels whose strip the current manager was handed
   * (its latch is set). A later `protected: true` clears the SDK latch and
   * fires `onChannelProtected`, which hands such a channel over once more so
   * the manager clears its latch and re-seeds. Cleared with `#ptForwarded`.
   */
  readonly #ptStripped = new Set<string>();
  readonly #ptFlagState = new ReactiveMap<"state", ProtectedChannelsFlag>();
  /** D18 own listing (F-R8); a dispose mid-flight resets `#ptLife`. */
  readonly #ptOwnListing = new OwnListingCache(
    () => Date.now(),
    () => this.#ptLife,
  );
  /** Last server KeyPackage count the text plane saw (D12). */
  #ptServerKeyPackages = 0;
  #ptReplenishing = false;
  #ptDeletesSubscribed = false;
  /** `disposeProtected()` ran: never build a manager again. */
  #ptSignedOut = false;
  /** F4: the boot flag probe (`GET /`) got a response on this bridge. */
  #ptFlagProbed = false;
  #ptFlagProbing = false;
  /** F4: probes that got no response (retried on later boots, bounded). */
  #ptFlagProbeFailures = 0;
  readonly #ptFlagProbeMaxFailures = 5;
  /** FE-M1: the bound on flag reads while a manager exists. */
  readonly #ptFlagReread = new FlagRereadGate();
  /** Channels the UI holds open (survives a manager rebuild). */
  readonly #ptOpen = new Set<string>();
  /** Draft outbox keys (set by the Draft lane); unset = unknown. */
  #ptOutboxKeys: (() => ReadonlySet<string>) | null = null;
  /**
   * W4c#2: decrypt requests (live and history) that arrived on the Tauri
   * main window before a manager existed (cold start straight into a
   * protected channel, E2EE switched on mid-session). One entry per message
   * id, in arrival order (a live request supersedes a history one), bounded
   * by `#ptPendingMax` (oldest dropped). Replayed once the next manager's
   * `start()` settles; cleared by `#protectedDispose`. Never filled on a
   * shell that is not structurally capable (it renders `not_available`).
   */
  readonly #ptPending = new Map<
    string,
    { row: ProtectedMessageRow; live: boolean }
  >();
  readonly #ptPendingMax = 2000;
  /** S3: the one capability answer of this session; null = not asked. */
  #ptFilesAsked: Promise<boolean> | null = null;
  /** The shell's answer about owner recovery (`#protectedRecoveryAsk`). */
  #ptRecoveryAsked: Promise<boolean> | null = null;
  #ptRecoveryOk = false;
  /** S3: that answer, once known (the render URL is synchronous). */
  #ptFilesOk = false;
  /** S3: the running sends, `<channel>/<idempotency key>`. */
  readonly #ptSends = new Map<string, AbortController>();
  /** S3: prepared files of this session and their blob ids. */
  readonly #ptFiles = new ProtectedFileTracker();
  readonly #ptFetches = new TransferLimiter(PROTECTED_FETCHES_IN_FLIGHT);
  readonly #ptUploads = new TransferLimiter(PROTECTED_UPLOADS_IN_FLIGHT);
  /** S3: native's attaching calls of one file, in order, each settled. */
  readonly #ptAttaches = new SerialCalls();
  /** S3: no file request before a 429's `retry_after` is over. */
  readonly #ptFileGate = new RetryAfterGate();

  /** Per-channel manager view (`ProtectedUiApi.protectedChannels`). */
  readonly protectedChannels = new ReactiveMap<string, ProtectedChannelView>();
  /** Decrypted message views (D22). */
  readonly protectedViews = new ReactiveMap<string, ProtectedMessageView>();
  /** Local timeline markers per channel (D22). */
  readonly protectedTimelineMarkers = new ReactiveMap<
    string,
    readonly TimelineMarker[]
  >();
  /**
   * The manager's latest toast (D22 `port.notify`). The UI renders each new
   * `at` once. Holds a kind only, never content.
   */
  readonly protectedToast = new ReactiveMap<
    "state",
    { kind: ProtectedToastKind; at: number }
  >();

  /** This bridge as the typed UI surface (compile-time contract check). */
  get protectedUi(): ProtectedUiApi {
    return this;
  }

  /**
   * S7 D9 / RR-1: the server's protected-channels advert as THIS bridge
   * knows it. Seeded and fetched once, at bridge start, and changed only
   * through `reduceFlag`. Not consulted on Tauri.
   */
  #ptServerFlag: FlagState = "unknown";
  /** S7 D9 / PA-8: the Android `textCapability()` probe (read on Android). */
  #ptProbe: AndroidProbe = { state: "pending" };
  /**
   * Step 0 fold 1 (A8): `#checkStoreOwner`'s last result. Unknown until it
   * completes; on Electron and Android unknown is NOT capable.
   */
  #ptStoreOwner: StoreOwnerCheck = { state: "unknown" };
  /** Bumped whenever an input above changes, so UI readers re-evaluate. */
  readonly #ptPlatformVersion = new ReactiveMap<"state", number>();
  /** The bridge start; undefined until asked, null when none is needed. */
  #ptStart: Promise<void> | null | undefined = undefined;
  #ptPlatformLogged = false;
  /** The flag fetch and the Android probe each get this long (Final look 4). */
  readonly #ptStartTimeoutMs = 5_000;

  /** Which carrier this bridge speaks through (`structuralState` input). */
  #protectedTransportKind(): ShellTransportKind {
    const transport = this.#transport;
    if (transport instanceof TauriTransport) return "tauri";
    if (transport instanceof ElectronTransport) return "electron";
    if (transport instanceof CapacitorTransport && Capacitor.isNativePlatform())
      return "capacitor";
    return "web";
  }

  /** The facts `structuralState` decides on, as this bridge holds them. */
  #protectedPlatformInput(): StructuralInput {
    // A tracked read: a UI memo over any reader re-runs once these settle.
    this.#ptPlatformVersion.get("state");
    const transport = this.#protectedTransportKind();
    const platform = transport === "capacitor" ? Capacitor.getPlatform() : "";
    const protocol =
      transport === "electron"
        ? (window as { slogaShell?: SlogaShellGlobal }).slogaShell?.e2ee
            ?.protectedText
        : undefined;
    return {
      transport,
      platform,
      electronProtocol: typeof protocol === "number" ? protocol : undefined,
      androidProbe:
        transport === "capacitor" && platform === "android"
          ? this.#ptProbe
          : null,
      popout: IS_POPOUT_WINDOW,
      overlay: IS_OVERLAY_WINDOW,
      flag: this.#ptServerFlag,
    };
  }

  /** `structuralState` over this bridge's current facts. */
  #protectedPlatformState(): { structural: boolean; hold: boolean } {
    return structuralState(this.#protectedPlatformInput());
  }

  /**
   * D4 `structural` (S7 D9): may this window run the text plane at all. The
   * Tauri main window always (W4), Electron and Android per their native
   * capability and the server flag, never iOS, web, popout or overlay. No
   * status terms, so a device that is merely disabled or unprovisioned still
   * routes indexed envelopes away from the call session.
   */
  #protectedStructural(): boolean {
    return this.#protectedPlatformState().structural;
  }

  /**
   * S7 D9 notice split: whether this window is a shell that runs the text
   * plane once E2EE is on (`enable_e2ee`, not `not_available`).
   */
  structuralShell(): boolean {
    return this.#protectedStructural();
  }

  /**
   * D3: whether this window can run the text plane: a structural shell that
   * is not on hold (a pending probe or an unknown flag reaches no native text
   * command), E2EE provisioned and enabled, a signed-in user, and neither the
   * store nor the device belonging elsewhere. An owner check that threw is
   * NOT an all-clear here (A-1): `e2ee_text_*` carries no user id, so a
   * store of unknown owner could decrypt another account's channels. On
   * Electron and Android the check must also have answered this account or
   * no owner (A8); Tauri keeps W4's latch and never holds.
   */
  protectedTextCapable(): boolean {
    const status = this.status.get("state");
    const userId = this.#client.user?.id ?? null;
    return (
      this.#protectedStructural() &&
      !this.#protectedPlatformState().hold &&
      status?.enabled === true &&
      !!status.device_id &&
      !this.#storeOwnerUnread &&
      !this.storeOwnedByAnotherAccount.has("state") &&
      !this.deviceOwnedElsewhere.has("state") &&
      !!userId &&
      storeOwnerAllows(
        this.#protectedTransportKind(),
        this.#ptStoreOwner,
        userId,
      )
    );
  }

  /** Record `#checkStoreOwner`'s result (its own latch is unchanged). */
  #protectedNoteStoreOwner(check: StoreOwnerCheck): void {
    this.#ptStoreOwner = check;
    this.#protectedPlatformChanged();
  }

  #protectedPlatformChanged(): void {
    this.#ptPlatformVersion.set(
      "state",
      (this.#ptPlatformVersion.get("state") ?? 0) + 1,
    );
  }

  /**
   * S7 D9 bridge start, once per bridge (the first `#onReady`). Only a shell
   * that holds while undecided (Electron with protocol 1, Android) has
   * anything to settle; everywhere else this logs the platform tag and
   * answers null, so Tauri's `#onReady` awaits nothing new.
   */
  #protectedPlatformStart(): Promise<void> | null {
    if (this.#ptStart === undefined) {
      const undecided = structuralState({
        ...this.#protectedPlatformInput(),
        flag: "unknown",
      }).hold;
      if (undecided) {
        this.#ptStart = this.#protectedPlatformDecide();
      } else {
        this.#ptStart = null;
        this.#protectedPlatformLog();
      }
    }
    return this.#ptStart;
  }

  /**
   * Settle the flag and the Android probe (RR-1, PA-8).
   * - The flag is seeded from this account's last-known value. A seed
   *   decides at once and the start does not wait for the network; only a
   *   first run (no seed) waits for the server, at most 5 s.
   * - The fetch always runs, independently of capability, and its answer is
   *   routed through `#protectedFlagEvent` whenever it lands, also after the
   *   start, so a slow first answer or a changed server value takes effect
   *   in this session.
   * - The Android probe is a local plugin call, awaited on every start (5 s,
   *   then failed).
   * - The start window then closes like a timeout: a known value stays,
   *   unknown becomes off, so the router never holds for the bridge's life.
   * Never rejects.
   */
  async #protectedPlatformDecide(): Promise<void> {
    const userId = this.#client.user?.id ?? null;
    const android = this.#protectedPlatformInput().androidProbe !== null;
    try {
      const seed = this.#protectedFlagLastKnown(userId);
      this.#ptServerFlag = reduceFlag(this.#ptServerFlag, {
        kind: "seed",
        value: seed,
      });
      const answered = this.#protectedFlagFetch()
        .then(({ event }) => {
          this.#protectedFlagEvent(event);
          return true;
        })
        .catch((error: unknown) => {
          console.error("[protected] flag answer failed", errorName(error));
          return false;
        });
      const [, probe] = await Promise.all([
        seed === null ? this.#protectedWithin(answered, false) : null,
        android ? this.#protectedAndroidProbe() : Promise.resolve(null),
      ]);
      this.#ptServerFlag = reduceFlag(this.#ptServerFlag, { kind: "timeout" });
      if (probe) this.#ptProbe = probe;
    } catch (error) {
      console.error("[protected] platform start failed", errorName(error));
      this.#ptServerFlag = reduceFlag(this.#ptServerFlag, { kind: "timeout" });
      if (android) this.#ptProbe = { state: "failed" };
    } finally {
      this.#protectedPlatformChanged();
      this.#protectedPlatformLog();
    }
  }

  /**
   * Audit fix 3: the ONE way the server flag moves after its seed. Every
   * answer the bridge gets (the start's fetch, the boot probe, the D13
   * refresh) is reduced here: an answer replaces the state and is
   * remembered for this account; a failure changes nothing (sticky).
   */
  #protectedFlagEvent(event: FlagEvent): void {
    const before = this.#protectedPlatformState();
    const prev = this.#ptServerFlag;
    this.#ptServerFlag = reduceFlag(this.#ptServerFlag, event);
    if (event.kind === "fetch_ok") {
      this.#protectedFlagRemember(this.#client.user?.id ?? null, event.enabled);
    }
    if (this.#ptServerFlag === prev) return;
    this.#protectedPlatformChanged();
    this.#protectedPlatformApply(before);
  }

  /**
   * Act on a platform change once the bridge's first `#protectedOnReady`
   * has run (before that, it settles both itself): held envelopes are
   * re-routed; a window that stopped being structural drops its manager
   * (D10: off is today's call path); one that became structural and is not
   * on hold boots the manager the normal way. Never runs on Tauri, whose
   * structural state never changes.
   */
  #protectedPlatformApply(before: {
    structural: boolean;
    hold: boolean;
  }): void {
    if (!this.#ptIndex.ready) return;
    const after = this.#protectedPlatformState();
    if (after.structural === before.structural && after.hold === before.hold)
      return;
    if (before.structural && !after.structural) this.#protectedDispose();
    this.#protectedFlushPreIndex();
    if (after.structural && !after.hold) this.#protectedBootManager();
  }

  /**
   * `GET /` for the advert, telling a failed request (`fetch_failed`) from
   * an answer. A malformed answer still parses as off. `flag` is the parsed
   * advert as W4 reads it; on a failure the last good one, read once the
   * request has failed, or off (FE-M1).
   */
  async #protectedFlagFetch(): Promise<{
    event: FlagEvent;
    flag: ProtectedChannelsFlag;
  }> {
    let failed = false;
    const flag = await fetchProtectedChannelsFlag(
      {
        api: {
          get: async (path) => {
            try {
              return await this.#client.api.get(path);
            } catch (error) {
              failed = true;
              throw error;
            }
          },
        },
      },
      () => this.#ptFlagState.get("state"),
    );
    return {
      event: failed
        ? { kind: "fetch_failed" }
        : { kind: "fetch_ok", enabled: flag.enabled },
      flag,
    };
  }

  /** The Android probe, bounded; any failure or a timeout is `failed`. */
  async #protectedAndroidProbe(): Promise<AndroidProbe> {
    const transport = this.#transport;
    if (!(transport instanceof CapacitorTransport)) return { state: "failed" };
    return this.#protectedWithin<AndroidProbe>(
      transport.textCapability().then(
        (value): AndroidProbe =>
          value && typeof value === "object"
            ? {
                state: "ok",
                value: {
                  protocol: value.protocol,
                  listenerBridge: value.listenerBridge,
                },
              }
            : { state: "failed" },
        (): AndroidProbe => ({ state: "failed" }),
      ),
      { state: "failed" },
    );
  }

  /** `work`, or `fallback` once `#ptStartTimeoutMs` passes first. */
  #protectedWithin<T>(work: Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), this.#ptStartTimeoutMs);
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }

  /** The per-account last-known flag key (localStorage). */
  #protectedFlagKey(userId: string): string {
    return `protected-flag:${userId}`;
  }

  /** This account's last-known flag; null when none or unreadable. */
  #protectedFlagLastKnown(userId: string | null): "on" | "off" | null {
    if (!userId) return null;
    try {
      const value = globalThis.localStorage.getItem(
        this.#protectedFlagKey(userId),
      );
      return value === "on" || value === "off" ? value : null;
    } catch {
      return null;
    }
  }

  /** Persist a server answer as this account's last-known flag. */
  #protectedFlagRemember(userId: string | null, enabled: boolean): void {
    if (!userId) return;
    try {
      globalThis.localStorage.setItem(
        this.#protectedFlagKey(userId),
        enabled ? "on" : "off",
      );
    } catch {
      // storage unavailable: the next bridge starts unknown
    }
  }

  /** The one `[protected]` platform line per bridge (no ids, no user data). */
  #protectedPlatformLog(): void {
    if (this.#ptPlatformLogged) return;
    this.#ptPlatformLogged = true;
    console.info(
      `[protected] ${protectedPlatformTag(this.#protectedPlatformInput())}`,
    );
  }

  /** D13 flag (growth UI and D12 only); `enabled: false` until fetched. */
  protectedFlag(): ProtectedChannelsFlag {
    return (
      this.#ptFlagState.get("state") ?? {
        enabled: false,
        defaultDeviceCap: null,
        formatsV2: false,
        historySetting: false,
      }
    );
  }

  #protectedManagerReady(): boolean {
    return this.#ptManager !== null && this.protectedTextCapable();
  }

  /**
   * D4 for one inbound MLS envelope (drain or live push), called BEFORE the
   * call path. `"call"` hands it to `#deliverMlsEnvelope` unchanged; anything
   * else was routed here (text manager, pre-index hold, or dropped unacked).
   * A ctl is always the call's and is never routed to text.
   */
  #protectedRouteEnvelope(
    event: TextSinkSource,
    contentType: string,
    sinkEvent: MlsBufferedEnvelope,
  ): "call" | "handled" {
    if (contentType === "mls_ctl" || event.content_type === "mls_ctl") {
      return "call";
    }
    // S7 D9: an undecided platform (pending probe, unknown flag) holds.
    const platform = this.#protectedPlatformState();
    const route = routeMls({
      structural: platform.structural,
      indexReady: this.#ptIndex.ready && !platform.hold,
      inIndex: this.#ptIndex.has(sinkEvent.envelope.group_id),
      managerReady: this.#protectedManagerReady(),
      kind: "envelope",
      recipientDeviceId: sinkEvent.recipientDeviceId,
      ownDeviceId: this.status.get("state")?.device_id ?? null,
    });
    switch (route) {
      case "call":
        return "call";
      case "pre_index_hold":
        this.#ptPreIndex.push(
          Object.assign({}, sinkEvent, {
            ptSource: event,
            ptContentType: contentType,
          }),
        );
        return "handled";
      case "drop_unacked":
        return "handled";
      case "text": {
        const envelope = textSinkEnvelope(event, contentType);
        if (envelope) this.#ptManager?.onEnvelope(envelope);
        else {
          console.warn("[protected] malformed text envelope dropped", {
            envelopeId: sinkEvent.envelope.id,
          });
        }
        return "handled";
      }
    }
  }

  /** D4 for a join request (never held; a recipient filter never applies). */
  #protectedRouteJoinRequest(
    request: MlsJoinRequest,
    rejoin: boolean,
  ): "call" | "handled" {
    const platform = this.#protectedPlatformState();
    const route = routeMls({
      structural: platform.structural,
      indexReady: this.#ptIndex.ready && !platform.hold,
      inIndex: this.#ptIndex.has(request.group_id),
      managerReady: this.#protectedManagerReady(),
      kind: "join_request",
      recipientDeviceId: null,
      ownDeviceId: this.status.get("state")?.device_id ?? null,
    });
    if (route === "call") return "call";
    if (route === "text") this.#ptManager?.onJoinRequest(request, rejoin);
    return "handled";
  }

  /** Re-route everything held pre-index, in order (a re-hold re-queues). */
  #protectedFlushPreIndex(): void {
    const held = this.#ptPreIndex.drain() as (MlsBufferedEnvelope & {
      ptSource: TextSinkSource;
      ptContentType: string;
    })[];
    for (const entry of held) {
      const sinkEvent: MlsBufferedEnvelope = {
        kind: "envelope",
        recipientDeviceId: entry.recipientDeviceId,
        envelope: entry.envelope,
      };
      try {
        if (
          this.#protectedRouteEnvelope(
            entry.ptSource,
            entry.ptContentType,
            sinkEvent,
          ) === "call"
        ) {
          this.#deliverMlsEnvelope(sinkEvent);
        }
      } catch (error) {
        console.error("[protected] pre-index flush failed", {
          envelopeId: entry.envelope.id,
          error: errorName(error),
        });
      }
    }
  }

  /** Server-protected channels in the cache plus every pinned id. */
  #protectedSeedIds(): string[] {
    const ids = new Set<string>();
    try {
      for (const id of this.#client.protectedPins.all()) ids.add(id);
    } catch (error) {
      console.warn("[protected] pin set unreadable", errorName(error));
    }
    try {
      for (const channel of this.#client.channels.values()) {
        if (channel.type === "TextChannel" && channel.isProtected) {
          ids.add(channel.id);
        }
      }
    } catch (error) {
      console.warn("[protected] channel cache unreadable", errorName(error));
    }
    return [...ids];
  }

  /** Index one channel; resolves false when it cannot be indexed. */
  async #protectedIndex(channelId: string): Promise<boolean> {
    try {
      await this.#ptIndex.addChannel(channelId);
      this.#ptIndexed.add(channelId);
      return true;
    } catch {
      console.warn("[protected] channel not indexed", { channelId });
      return false;
    }
  }

  /**
   * S2 (h): index one group id the manager reported for `channelId` (its
   * own index already took it). A malformed id is logged and skipped; one this
   * index maps elsewhere is logged without ids and never re-routed.
   */
  #protectedIndexReported(
    channelId: string,
    groupId: string,
    generation: number,
  ): void {
    try {
      this.#ptIndex.addReported(groupId, channelId, generation);
    } catch (error) {
      if (error instanceof RangeError) {
        console.warn("[protected] reported group id malformed", { channelId });
      } else {
        console.warn("[protected] reported group id conflict");
      }
    }
  }

  /**
   * End of every `#onReady` (W4a audit, binding): seed the index from the
   * pins and the cache (`allSettled`: a non-ULID pin must not block the
   * rest), rebuild the manager when the account/device changed or the device
   * stopped being capable, build it when capable, and THEN mark the index
   * ready and flush the pre-index hold. `markReady` is structural and runs on
   * every path, capable or not: an index that never becomes ready holds every
   * envelope and drops every join request for good. Never throws.
   */
  async #protectedOnReady(): Promise<void> {
    try {
      this.#protectedSubscribeDeletes();
      await Promise.allSettled(
        this.#protectedSeedIds().map((id) => this.#protectedIndex(id)),
      );
      const key = this.#protectedManagerKeyNow();
      if (this.#ptManager && key !== this.#ptManagerKey) {
        this.#protectedDispose();
      }
      // S2-D28: a manager this connect keeps (same account and device,
      // still capable); a new one opens its channels itself.
      const kept = this.#ptManager;
      this.#protectedBootManager();
      // L1: a manager built while seeding was in flight (enable(), a UI
      // action) missed channels indexed after it; hand them over (deduped).
      for (const channelId of this.#ptIndexed) {
        this.#protectedForward(channelId);
      }
      if (kept !== null && kept === this.#ptManager) {
        this.#protectedReconnected(kept);
      }
    } catch (error) {
      console.error("[protected] startup failed", errorName(error));
    } finally {
      this.#ptIndex.markReady();
      this.#protectedFlushPreIndex();
    }
  }

  /**
   * S2-D28 (FX-R): a reconnect the manager survived. Each channel the UI
   * has open and this manager was handed is refreshed once, as an early
   * 60 s tick ("interval", one of `STORED_ADMIT_REASONS`): members admit
   * the join requests the server stored while this socket was down. Not an
   * open (no capacity retry, no backoff reset); the 60 s loop is left as
   * it is. Never throws.
   */
  #protectedReconnected(manager: ProtectedTextManager): void {
    for (const channelId of this.#ptOpen) {
      if (!this.#ptForwarded.has(channelId)) continue;
      manager.refresh(channelId, "interval").catch((error: unknown) => {
        console.warn("[protected] reconnect refresh failed", {
          channelId,
          error: errorName(error),
        });
      });
    }
  }

  /**
   * D22 / PA#17: drop decrypted views of deleted messages. Subscribed ONCE
   * per bridge; `messageDeleteId` covers uncached rows, the bulk event the
   * cached ones it removes.
   */
  #protectedSubscribeDeletes(): void {
    if (this.#ptDeletesSubscribed) return;
    this.#ptDeletesSubscribed = true;
    this.#client.on("messageDeleteId", (id) => this.#protectedForget([id]));
    this.#client.on("messageDeleteBulk", (messages) =>
      this.#protectedForget(messages.map((message) => message.id)),
    );
  }

  #protectedForget(ids: string[]): void {
    if (ids.length === 0) return;
    // A deleted channel message's chunked jobs stop with it
    this.#chunked.forget([], ids);
    for (const id of ids) {
      this.protectedViews.delete(id);
      this.#ptPending.delete(id);
    }
    try {
      this.#ptManager?.forget(ids);
    } catch (error) {
      console.error("[protected] forget failed", errorName(error));
    }
  }

  /** `<userId>:<deviceId>` when capable, else null. */
  #protectedManagerKeyNow(): string | null {
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    return this.protectedTextCapable() && userId && deviceId
      ? `${userId}:${deviceId}`
      : null;
  }

  /**
   * S1-final F4: the boot paths (`#onReady`, a successful owner re-check,
   * and the two SDK hooks) build the manager only when there is protected
   * work: an indexed (server-protected or pinned) channel, or the advertised
   * flag. Otherwise they only probe the flag, so a user with no protected
   * channel on a dark deployment pays one `GET /` per bridge (on every
   * window) and no own-device pin write or device listing. User actions
   * (`enable()`, the re-enroll, open, send, a group op) still call
   * `#protectedEnsureManager`.
   */
  #protectedBootManager(): void {
    if (this.#ptIndexed.size > 0 || this.protectedFlag().enabled) {
      this.#protectedEnsureManager();
      return;
    }
    void this.#protectedProbeFlag();
  }

  /**
   * F4: fetch the flag while no manager exists, on ANY window: `GET /` is a
   * public read with no native call, and the settings tab (with its
   * enable-E2EE guidance) needs the advert on a window that is not capable
   * yet. Only building the manager needs capability (`#protectedEnsureManager`
   * checks it). Once per bridge after a response; a failed request (no
   * response, read as "off") is retried on the next boot path, at most
   * `#ptFlagProbeMaxFailures` times. Deduped while in flight. Never rejects.
   */
  async #protectedProbeFlag(): Promise<void> {
    if (this.#ptManager || this.#ptSignedOut || this.#ptFlagProbed) return;
    // A-1: not capable before an owner read; its success re-runs the gate.
    if (this.#storeOwnerUnread) this.#requestStoreOwnerRead();
    if (this.#ptFlagProbing) return;
    if (this.#ptFlagProbeFailures >= this.#ptFlagProbeMaxFailures) return;
    this.#ptFlagProbing = true;
    let answered = false;
    try {
      const flag = await fetchProtectedChannelsFlag({
        api: {
          get: async (path: "/") => {
            const body: unknown = await this.#client.api.get(path);
            answered = true;
            return body;
          },
        },
      });
      if (!answered) {
        this.#ptFlagProbeFailures++;
        // Audit fix 3: sticky; a failure never moves the S7 flag.
        this.#protectedFlagEvent({ kind: "fetch_failed" });
        return;
      }
      this.#ptFlagProbed = true;
      this.#ptFlagState.set("state", flag);
      // Audit fix 3: the S7 platform flag follows this answer too.
      this.#protectedFlagEvent({ kind: "fetch_ok", enabled: flag.enabled });
      if (flag.enabled) this.#protectedEnsureManager();
    } finally {
      this.#ptFlagProbing = false;
    }
  }

  /**
   * Build the manager once `status.device_id` is known and the window is
   * capable (D3). Hands it every indexed channel, then starts it. Idempotent.
   */
  #protectedEnsureManager(): void {
    if (this.#ptManager || this.#ptSignedOut) return;
    // A-1: not capable before an owner read; its success re-runs the gate.
    if (this.#storeOwnerUnread) this.#requestStoreOwnerRead();
    const key = this.#protectedManagerKeyNow();
    const userId = this.#client.user?.id;
    const deviceId = this.status.get("state")?.device_id;
    if (!key || !userId || !deviceId) return;

    const life = new AbortController();
    // S3: no file transfer outlives this manager, nor do its prepared files
    // (every dispose aborts `life`).
    const filesOver = () => this.#protectedFilesReset();
    life.signal.addEventListener("abort", filesOver, { once: true });
    let manager: ProtectedTextManager | null = null;
    const current = () => manager !== null && this.#ptManager === manager;
    const callbacks: ProtectedTextManagerCallbacks &
      ProtectedTextManagerExtraCallbacks = {
      onView: (channelId, view) => {
        if (current()) this.protectedChannels.set(channelId, view);
      },
      onMessageView: (messageId, view) => {
        if (current()) this.protectedViews.set(messageId, view);
      },
      onTimelineMarker: (channelId, marker) => {
        if (!current()) return;
        // Bounded: the newest 200 markers per channel.
        const list = [
          ...(this.protectedTimelineMarkers.get(channelId) ?? []),
          marker,
        ];
        this.protectedTimelineMarkers.set(channelId, list.slice(-200));
      },
      onHistoryFloorGone: (channelId) => {
        if (!current()) return;
        const list = this.protectedTimelineMarkers.get(channelId) ?? [];
        this.protectedTimelineMarkers.set(
          channelId,
          list.filter((marker) => marker.kind !== "history_floor"),
        );
      },
      // D12: this device's KeyPackage was consumed by the Welcome.
      onWelcomeJoined: () => {
        if (!current()) return;
        this.#ptServerKeyPackages = Math.max(0, this.#ptServerKeyPackages - 1);
        void this.#protectedReplenish();
      },
      // S2 (h): a group id native or the server reported (v2, g > 63),
      // indexed for routing before any join or process for it.
      onGroupReported: (channelId, groupId, generation) => {
        if (!current()) return;
        this.#protectedIndexReported(channelId, groupId, generation);
      },
      // S4 (R-W4-3, R-W4-5): the only writer of the verified reveal and of
      // the pin's history. The decision is `applyHistoryPolicy`.
      onHistoryPolicy: (channelId, p) => {
        if (!current()) return;
        applyHistoryPolicy(this.#protectedHistoryPorts(), channelId, p);
      },
    };
    const deps: ProtectedTextManagerDeps & ProtectedTextHistoryDeps = {
      owner: {
        protect,
        setSeats,
        signOwnerDevices,
        moveOwnerKey,
        pendingSeats,
        cancelPendingSeats,
        recoverOwnership,
        // S4: the history toggle and the wipe.
        setHistory,
        wipeHistory,
        recovery: recoveryFlows,
      },
      messages: { encryptAndSend, decryptRow, markerForError },
      // S4 (design 8.5 "Refresh", OPEN 3): the existing courier, so native
      // still decides whether a refresh is due. Nothing with the flag off.
      requestBackupRefresh: () => {
        if (this.protectedFlag().historySetting !== true) return;
        void this.#courierBackupRefresh();
      },
      // S4 (R-W4-4): the local pin's history, for the row policy.
      pinHistory: (channelId) =>
        this.#client.protectedPins.historyOf(channelId) ?? null,
      // S4 (R-W4-26): the SDK's conflict and wipe latches; an unreadable
      // state reads as conflicted.
      preHistoryState: (channelId) =>
        preHistoryStateOf(this.#client?.protectedHistory, channelId),
    };
    manager = new ProtectedTextManager(
      this.#protectedPort(userId, deviceId, life.signal),
      callbacks,
      deps,
    );
    this.#ptManager = manager;
    this.#ptLife = life;
    this.#ptManagerKey = key;
    this.#ptForwarded.clear();
    this.#ptStripped.clear();
    for (const channelId of this.#ptIndexed) {
      this.#protectedForward(channelId);
    }
    // W4c#2: requests held while no manager existed are replayed once
    // start() settles. Also after a failed start: the manager then serves
    // every later request anyway, and a held row must not stay pending.
    const started = manager;
    started.start().then(
      () => this.#protectedReplayPending(started),
      (error: unknown) => {
        console.error("[protected] manager start failed", errorName(error));
        this.#protectedReplayPending(started);
      },
    );
    // A snapshot read before this manager ran was acted on by nobody
    this.#protectedServerSnapshots(started);
    // Channels the UI opened before this manager existed.
    for (const channelId of this.#ptOpen) void this.#protectedOpen(channelId);
    // Who waits for it runs at once, and finds everything in place
    this.#protectedManagerChanged();
    this.#ptFlagReread.note();
    void this.#protectedRefreshFlag();
  }

  #protectedManagerChanged(): void {
    this.#ptManagers.set("count", (this.#ptManagers.get("count") ?? 0) + 1);
  }

  /**
   * S4: the SDK calls `applyHistoryPolicy` drives. This is the one place in
   * the app that calls `revealPreProtectRows` or `setHistory`; both run only
   * on values the manager reported from native verified state. The server's
   * history flag is not among them (R-W4-31): it gates writes, never this.
   */
  #protectedHistoryPorts(): HistorySeamPorts {
    const client = this.#client;
    return {
      pinned: (channelId) => client.protectedPins.historyOf(channelId),
      revealed: (channelId) => client.protectedHistory.revealOf(channelId),
      conflicted: (channelId) =>
        client.protectedHistory.isConflicted(channelId),
      wiped: (channelId) => client.protectedHistory.isWiped(channelId),
      setHistory: (channelId, history) =>
        client.protectedPins.setHistory(channelId, history),
      reveal: (channelId, reveal) =>
        client.revealPreProtectRows(channelId, reveal),
      purge: (channelId, boundary) => {
        client.purgePreProtectRows(channelId, boundary);
      },
      log: (line) => console.error(line),
    };
  }

  /** Hand one indexed channel to the current manager, once. */
  #protectedForward(channelId: string): void {
    const manager = this.#ptManager;
    if (!manager || this.#ptForwarded.has(channelId)) return;
    this.#ptForwarded.add(channelId);
    manager.channelProtected(channelId);
    if (this.#client.isProtectedFlagStripped(channelId)) {
      this.#ptStripped.add(channelId);
      manager.flagStripped(channelId);
    }
  }

  /**
   * Tear the manager down (wipe, disable, ownership latches, a changed
   * device, sign-out via `disposeProtected`). Aborts its lifetime, so every
   * `port.sleep` rejects and every courier request is cut. Drops the views:
   * nothing decrypted under the old manager outlives it.
   */
  #protectedDispose(): void {
    const manager = this.#ptManager;
    this.#ptManager = null;
    this.#ptManagerKey = null;
    this.#ptForwarded.clear();
    this.#ptStripped.clear();
    this.#ptLife?.abort();
    this.#ptLife = null;
    this.#ptOwnListing.clear();
    this.#ptServerKeyPackages = 0;
    this.#ptPending.clear();
    // RA5: on a sign-out (`disposeProtected` set `#ptSignedOut` first) this
    // user's stored history lines go too, asked of the manager before it is
    // disposed. Any other dispose keeps them.
    if (manager && this.#ptSignedOut) {
      try {
        manager.forgetHistoryLines();
      } catch (error) {
        console.error("[protected] history clear failed", errorName(error));
      }
    }
    // FT4: a sign-out with no manager to ask (never built, or dropped by a
    // wipe or a flag change) deletes the lines by this user's key prefix.
    if (!manager && this.#ptSignedOut) this.#protectedForgetStoredHistory();
    if (manager) {
      try {
        manager.dispose();
      } catch (error) {
        console.error("[protected] manager dispose failed", errorName(error));
      }
    }
    // S4 (A7): no reveal outlives the manager that verified it. The clear
    // latches nothing, so the next manager's verified policy reveals again.
    try {
      this.#client.clearAllPreProtectReveals();
    } catch (error) {
      console.error("[protected] reveal clear failed", errorName(error));
    }
    this.protectedChannels.clear();
    this.protectedViews.clear();
    this.protectedTimelineMarkers.clear();
    if (manager) this.#protectedManagerChanged();
    this.protectedToast.clear();
    // Translations of decrypted text are views too. Last, so the teardown
    // above is already done whatever this does.
    purgeSensitive();
  }

  /**
   * The key prefix of one user's stored history lines: the prefix the
   * manager's `forgetHistoryLines` scans (`<prefix><userId>:<channelId>`).
   */
  #protectedHistoryLinePrefix(userId: string): string {
    return `${PROTECTED_HISTORY_EPOCH_KEY_PREFIX}${userId}:`;
  }

  /**
   * FT4: the sign-out path when no manager is there. Every stored history
   * line of this user is deleted by key prefix; another user's lines and
   * every other key stay. Logs the error name only.
   */
  #protectedForgetStoredHistory(): void {
    const userId = this.#client.user?.id;
    if (!userId) return;
    try {
      const prefix = this.#protectedHistoryLinePrefix(userId);
      const storage = globalThis.localStorage;
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key !== null && key.startsWith(prefix)) keys.push(key);
      }
      for (const key of keys) storage.removeItem(key);
    } catch (error) {
      console.error(
        "[protected] stored history clear failed",
        errorName(error),
      );
    }
  }

  /**
   * Sign-out teardown; otherwise the old manager's timers outlive the
   * session (the lifecycle builds a new client and bridge for the next one).
   * Interim wiring (W4c C18): `NotificationsWorker` calls this from
   * `lifecycle.onSignOut`. The main-merge step also calls it first thing in
   * the iOS `E2EEBridge.dispose()` hook, ahead of that hook's early return.
   * Calling it from both is safe.
   */
  disposeProtected(): void {
    // First: confirming pages that are still open must sign nothing now.
    this.#protectedRecoveryCancel();
    // Idempotent, safe at any time; final: the client this bridge serves is
    // gone, so no later UI action or reconnect may build another manager.
    this.#ptSignedOut = true;
    this.#protectedDispose();
    // A-1: no owner re-check outlives the session it was for.
    if (this.#storeOwnerRetryTimer !== null) {
      clearTimeout(this.#storeOwnerRetryTimer);
      this.#storeOwnerRetryTimer = null;
    }
  }

  /**
   * Draft outbox keys for the D10 orphan scan (set by the Draft lane; the
   * accessor THROWS until the outbox is loaded). Until set, the scan logs
   * and skips rather than treat a live outbox entry as an orphan (which
   * could re-send a delivered message). Setting it re-runs the scan (M4).
   */
  setProtectedOutboxKeys(accessor: () => ReadonlySet<string>): void {
    this.#ptOutboxKeys = accessor;
    const manager = this.#ptManager as
      | (ProtectedTextManager & { rescanOrphans?: () => void })
      | null;
    if (!manager) return; // a manager built later scans at start()
    if (typeof manager.rescanOrphans === "function") {
      manager.rescanOrphans();
    } else {
      console.warn("[protected] orphan re-scan unavailable on this manager");
    }
  }

  /**
   * `textInvoke` (D3): the ONLY way a text command reaches native. Allow-
   * listed to `TEXT_COMMANDS` and refused unless `protectedTextCapable()`,
   * so Electron, Android, iOS and web never call one.
   *
   * A-1: native refusing any text command with
   * `mls_store_owned_by_another_account` raises the same latch the connect
   * check does (which disposes the manager and makes this window not
   * capable, so none is rebuilt), then rejects as before.
   */
  #textInvoke<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    if (!(TEXT_COMMANDS as readonly string[]).includes(cmd)) {
      return Promise.reject({ source: "client", reason: "not_allowed" });
    }
    if (!this.protectedTextCapable()) {
      return Promise.reject({ source: "client", reason: "not_capable" });
    }
    return this.#protectedTextDispatch(cmd, args).catch((error: unknown) => {
      if (
        (error as NativeError | null)?.type ===
        "mls_store_owned_by_another_account"
      ) {
        this.#raiseStoreOwnedByAnotherAccount();
      }
      throw error;
    });
  }

  /**
   * `#textInvoke`'s native call; nothing else calls it. One literal arm per
   * command: the iOS gate (G6-fe-dynamic in
   * scripts/check-ios-e2ee-commands.mjs) needs every `#invoke` to name its
   * command, and each name is a `.out` entry in E2eeCommands.swift. The
   * `never` default makes a new `TEXT_COMMANDS` entry fail tsc until it has
   * an arm here.
   */
  #protectedTextDispatch<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    type Out = TextCommandResult[C];
    const a = args as unknown as Record<string, unknown>;
    const command: TextCommand = cmd;
    switch (command) {
      case "e2ee_text_group_create":
        return this.#invoke<Out>("e2ee_text_group_create", a);
      case "e2ee_text_join":
        return this.#invoke<Out>("e2ee_text_join", a);
      case "e2ee_text_admit":
        return this.#invoke<Out>("e2ee_text_admit", a);
      case "e2ee_text_process":
        return this.#invoke<Out>("e2ee_text_process", a);
      case "e2ee_text_commit_won":
        return this.#invoke<Out>("e2ee_text_commit_won", a);
      case "e2ee_text_commit_lost":
        return this.#invoke<Out>("e2ee_text_commit_lost", a);
      case "e2ee_text_pending_commit":
        return this.#invoke<Out>("e2ee_text_pending_commit", a);
      case "e2ee_text_encrypt":
        return this.#invoke<Out>("e2ee_text_encrypt", a);
      case "e2ee_text_decrypt":
        return this.#invoke<Out>("e2ee_text_decrypt", a);
      case "e2ee_text_seat_list_sign":
        return this.#invoke<Out>("e2ee_text_seat_list_sign", a);
      case "e2ee_text_seat_list_verify":
        return this.#invoke<Out>("e2ee_text_seat_list_verify", a);
      case "e2ee_text_owner_pin_state":
        return this.#invoke<Out>("e2ee_text_owner_pin_state", a);
      case "e2ee_text_owner_confirm_change":
        return this.#invoke<Out>("e2ee_text_owner_confirm_change", a);
      case "e2ee_text_owner_handover_sign":
        return this.#invoke<Out>("e2ee_text_owner_handover_sign", a);
      case "e2ee_text_authority_sign":
        return this.#invoke<Out>("e2ee_text_authority_sign", a);
      case "e2ee_text_remove":
        return this.#invoke<Out>("e2ee_text_remove", a);
      case "e2ee_text_update":
        return this.#invoke<Out>("e2ee_text_update", a);
      case "e2ee_text_state":
        return this.#invoke<Out>("e2ee_text_state", a);
      case "e2ee_text_mark_left":
        return this.#invoke<Out>("e2ee_text_mark_left", a);
      case "e2ee_text_pin_own_devices":
        return this.#invoke<Out>("e2ee_text_pin_own_devices", a);
      case "e2ee_mls_group_kind":
        return this.#invoke<Out>("e2ee_mls_group_kind", a);
      case "e2ee_text_history_link_build":
        return this.#invoke<Out>("e2ee_text_history_link_build", a);
      case "e2ee_text_history_import":
        return this.#invoke<Out>("e2ee_text_history_import", a);
      default: {
        // Unreachable: the allow-list above already refused anything else.
        const _exhaustive: never = command;
        return Promise.reject({ source: "client", reason: "not_allowed" });
      }
    }
  }

  // ---- Owner recovery of a protected channel ----

  /**
   * The ONLY way a recovery command but the cancel reaches native: listed in
   * `TEXT_RECOVERY_COMMANDS` and, like every text command, refused unless
   * `protectedTextCapable()`. A foreign store raises the A-1 latch. The
   * shell's own switch is not asked here: with it off, native refuses the
   * preview and the commit, and a recovery signed before can still end.
   */
  #protectedRecoveryInvoke<C extends TextRecoveryCommand>(
    cmd: C,
    args: TextRecoveryCommandArgs[C],
  ): Promise<TextRecoveryCommandResult[C]> {
    if (!(TEXT_RECOVERY_COMMANDS as readonly string[]).includes(cmd)) {
      return Promise.reject({ source: "client", reason: "not_allowed" });
    }
    if (!this.protectedTextCapable()) {
      return Promise.reject({ source: "client", reason: "not_capable" });
    }
    return this.#protectedRecoveryDispatch(cmd, args).catch(
      (error: unknown) => {
        if (
          (error as NativeError | null)?.type ===
          "mls_store_owned_by_another_account"
        ) {
          this.#raiseStoreOwnedByAnotherAccount();
        }
        throw error;
      },
    );
  }

  /**
   * `#protectedRecoveryInvoke`'s native call; nothing else calls it. One
   * literal arm per command (iOS gate G6-fe-dynamic; each is an `.out` row
   * in E2eeCommands.swift).
   */
  #protectedRecoveryDispatch<C extends TextRecoveryCommand>(
    cmd: C,
    args: TextRecoveryCommandArgs[C],
  ): Promise<TextRecoveryCommandResult[C]> {
    type Out = TextRecoveryCommandResult[C];
    const a = args as unknown as Record<string, unknown>;
    const command: TextRecoveryCommand = cmd;
    switch (command) {
      case "e2ee_text_seat_list_recover_preview":
        return this.#invoke<Out>("e2ee_text_seat_list_recover_preview", a);
      case "e2ee_text_seat_list_recover_commit":
        return this.#invoke<Out>("e2ee_text_seat_list_recover_commit", a);
      case "e2ee_text_seat_list_recover_abandon":
        return this.#invoke<Out>("e2ee_text_seat_list_recover_abandon", a);
      case "e2ee_text_seat_list_recover_cancel":
        return this.#invoke<Out>("e2ee_text_seat_list_recover_cancel", a);
      case "e2ee_text_recovery_capability":
        return this.#invoke<Out>("e2ee_text_recovery_capability", a);
      default: {
        // Unreachable: the allow-list above already refused anything else.
        const _exhaustive: never = command;
        return Promise.reject({ source: "client", reason: "not_allowed" });
      }
    }
  }

  /**
   * Drops an open recovery preview, so pages still on screen sign nothing.
   * Not behind `protectedTextCapable()`: it is sent when a session ends and
   * before one is known, and it opens no store. A shell without the command
   * answers a refusal, which means there was nothing to drop. Main window of
   * a shell with the text plane only: iOS and a browser have no such dialog.
   */
  #protectedRecoveryCancel(): void {
    if (!IS_MAIN_WINDOW) return;
    const kind = this.#protectedTransportKind();
    if (kind === "web") return;
    if (kind === "capacitor" && Capacitor.getPlatform() !== "android") return;
    try {
      void this.#protectedRecoveryDispatch(
        "e2ee_text_seat_list_recover_cancel",
        {},
      ).catch(() => {});
    } catch {
      // never in the way of building or closing the bridge
    }
  }

  /**
   * Asks the shell whether it offers owner recovery. A definite answer is
   * kept for the session (`again` asks anew); an error that says nothing is
   * "no" for now and asked again next time. On Android the plugin answers
   * for itself (its library has no switch and would always say 1).
   */
  async #protectedRecoveryAsk(again = false): Promise<boolean> {
    if (this.#protectedTransportKind() === "capacitor") {
      if (Capacitor.getPlatform() !== "android") return false;
    }
    if (!this.protectedTextCapable()) return false;
    if (again) this.#ptRecoveryAsked = null;
    this.#ptRecoveryAsked ??= this.#protectedRecoveryInvoke(
      "e2ee_text_recovery_capability",
      {},
    )
      .then(
        (answer) => answer === 1,
        (error: unknown) => {
          const { type } = (error ?? {}) as { type?: unknown };
          if (
            !isMissingCommandError(error) &&
            !isUnknownCommand("e2ee_text_recovery_capability", error) &&
            type !== "unavailable"
          ) {
            this.#ptRecoveryAsked = null;
          }
          return false;
        },
      )
      .then((ok) => {
        if (this.#ptRecoveryOk !== ok) {
          this.#ptRecoveryOk = ok;
          // `protectedRecoveryCapable` readers re-run
          this.#protectedPlatformChanged();
        }
        return ok;
      });
    return this.#ptRecoveryAsked;
  }

  /** `ProtectedUiApi.protectedRecoveryCapable`. */
  protectedRecoveryCapable(): boolean {
    return this.protectedTextCapable() && this.#ptRecoveryOk;
  }

  /** The manager's recovery port (`ProtectedRecoveryPort`). */
  #protectedRecoveryPort(): ProtectedRecoveryPort {
    const offered = () =>
      this.protectedRecoveryCapable() &&
      this.protectedFlag().ownerRecovery === true &&
      !!this.#client.sessionId;
    return {
      invoke: <C extends TextRecoveryFlowCommand>(
        cmd: C,
        args: TextRecoveryCommandArgs[C],
      ) =>
        this.#protectedRecoveryInvoke(cmd, args).catch(
          async (error: unknown) => {
            const unavailable =
              (error as NativeError | null)?.type === ("unavailable" as never);
            throw mapRecoveryInvokeError(cmd, error, {
              missing:
                isMissingCommandError(error) || isUnknownCommand(cmd, error),
              offered: unavailable && (await this.#protectedRecoveryAsk(true)),
            });
          },
        ),
      cancel: () => this.#protectedRecoveryCancel(),
      offered,
      ask: async () => {
        await this.#protectedRecoveryAsk();
        return offered();
      },
      advertised: () => this.protectedFlag().ownerRecovery === true,
      sessionId: () => this.#client.sessionId || null,
      publishKeys: () => this.#protectedPublishKeys(),
    };
  }

  /**
   * `#protectedPublishKeysNow` in the slot of the ordinary top-up
   * (`#replenish`), never beside one: `e2ee_mark_published` marks every key
   * made so far, also those of the other call that did not go out. It waits
   * for a running one, whose keys may all have been handed out before this.
   */
  async #protectedPublishKeys(): Promise<void> {
    while (this.#replenishing) await this.#replenishing.catch(() => {});
    this.#replenishing = this.#protectedPublishKeysNow().finally(() => {
      this.#replenishing = null;
    });
    return this.#replenishing;
  }

  /**
   * Publishes this device's keys now, for the server to see that it is back.
   * The ordinary top-up answers nothing while the server holds enough, so it
   * is told a low count; it then hands over at most 31 keys, which fits
   * under the server's 100 while it holds 69 or fewer. Above that the whole
   * set is replaced, as after a restore.
   */
  async #protectedPublishKeysNow(): Promise<void> {
    const deviceId = this.status.get("state")?.device_id;
    const userId = this.#client.user?.id;
    if (!deviceId || !userId) {
      throw { source: "client", reason: "not_capable" };
    }
    const devices = await this.#api<
      { device_id: string; one_time_key_count?: number }[]
    >("GET", `/e2ee/devices/${userId}`);
    const count = devices.find(
      (d) => d.device_id === deviceId,
    )?.one_time_key_count;
    if (count === undefined) {
      throw { source: "client", reason: "not_registered" };
    }
    const topUp = count <= 69;
    const payload = topUp
      ? await this.#invoke<Record<string, unknown> | null>("e2ee_replenish", {
          serverRemaining: Math.min(count, 19),
        })
      : await this.#invoke<Record<string, unknown> | null>(
          "e2ee_backup_rederive_republish",
        );
    if (!payload) throw { source: "client", reason: "no_keys" };
    await this.#api(
      "PUT",
      "/e2ee/keys",
      topUp ? payload : { ...payload, replace_one_time_keys: true },
    );
    await this.#invoke("e2ee_mark_published");
  }

  /**
   * S3: the ONLY way a file command reaches native: listed in
   * `TEXT_ATTACHMENT_COMMANDS` and, like every text command, refused unless
   * `protectedTextCapable()`. A foreign store raises the A-1 latch.
   */
  #protectedAttachmentInvoke<C extends TextAttachmentCommand>(
    cmd: C,
    args: TextAttachmentCommandArgs[C],
  ): Promise<TextAttachmentCommandResult[C]> {
    if (!(TEXT_ATTACHMENT_COMMANDS as readonly string[]).includes(cmd)) {
      return Promise.reject({ source: "client", reason: "not_allowed" });
    }
    if (!this.protectedTextCapable()) {
      return Promise.reject({ source: "client", reason: "not_capable" });
    }
    return this.#protectedAttachmentDispatch(cmd, args).catch(
      (error: unknown) => {
        if (
          (error as NativeError | null)?.type ===
          "mls_store_owned_by_another_account"
        ) {
          this.#raiseStoreOwnedByAnotherAccount();
        }
        throw error;
      },
    );
  }

  /**
   * `#protectedAttachmentInvoke`'s native call; nothing else calls it, and
   * the text dispatch never names one of these. One literal arm per command
   * (iOS gate G6-fe-dynamic; each is an `.out` row in E2eeCommands.swift).
   * `_prepare` and `_store` send the file bytes as the raw body with
   * percent-encoded headers; every other one is a plain call. Android's
   * bridge has no raw body, so `_prepare` is a plain call there too, the
   * bytes as base64 (`_store` is native there and never called).
   */
  #protectedAttachmentDispatch<C extends TextAttachmentCommand>(
    cmd: C,
    args: TextAttachmentCommandArgs[C],
  ): Promise<TextAttachmentCommandResult[C]> {
    type Out = TextAttachmentCommandResult[C];
    type Args = TextAttachmentCommandArgs;
    const a = args as unknown as Record<string, unknown>;
    const command: TextAttachmentCommand = cmd;
    switch (command) {
      case "e2ee_text_attachment_prepare": {
        const p = args as Args["e2ee_text_attachment_prepare"];
        if (this.#transport.nativeBlobTransfer) {
          const { channelId, name, mime, body } = p;
          const plaintextBase64 = bytesToBase64(body);
          return this.#invoke<Out>("e2ee_text_attachment_prepare", {
            channelId,
            name,
            mime,
            plaintextBase64,
          });
        }
        const headers = prepareHeaders(p);
        return this.#invoke<Out>("e2ee_text_attachment_prepare", p.body, {
          headers,
        });
      }
      case "e2ee_text_attachment_ciphertext":
        return this.#invoke<Out>("e2ee_text_attachment_ciphertext", a);
      case "e2ee_text_attachment_attach":
        return this.#invoke<Out>("e2ee_text_attachment_attach", a);
      case "e2ee_text_attachment_release":
        return this.#invoke<Out>("e2ee_text_attachment_release", a);
      case "e2ee_text_attachment_budget":
        return this.#invoke<Out>("e2ee_text_attachment_budget", a);
      case "e2ee_text_attachment_fetch_target":
        return this.#invoke<Out>("e2ee_text_attachment_fetch_target", a);
      case "e2ee_text_attachment_expected_len":
        return this.#invoke<Out>("e2ee_text_attachment_expected_len", a);
      case "e2ee_text_attachment_store": {
        const p = args as Args["e2ee_text_attachment_store"];
        const headers = storeHeaders(p);
        return this.#invoke<Out>("e2ee_text_attachment_store", p.body, {
          headers,
        });
      }
      case "e2ee_text_attachment_unavailable":
        return this.#invoke<Out>("e2ee_text_attachment_unavailable", a);
      case "e2ee_text_attachment_meta":
        return this.#invoke<Out>("e2ee_text_attachment_meta", a);
      case "e2ee_text_attachment_export":
        return this.#invoke<Out>("e2ee_text_attachment_export", a);
      case "e2ee_text_attachment_capability":
        return this.#invoke<Out>("e2ee_text_attachment_capability", a);
      default: {
        // Unreachable: the allow-list above already refused anything else.
        const _exhaustive: never = command;
        return Promise.reject({ source: "client", reason: "not_allowed" });
      }
    }
  }

  // ---- Protected channel files (S3) ----

  /**
   * Whether this shell has the file plane. Native is asked once per session;
   * any error is "no". iOS is never asked. A window that is not capable (yet)
   * answers false without using up the question.
   */
  async protectedAttachmentsAvailable(): Promise<boolean> {
    if (this.#protectedTransportKind() === "capacitor") {
      if (Capacitor.getPlatform() !== "android") return false;
    }
    if (!this.protectedTextCapable()) return false;
    this.#ptFilesAsked ??= askCapability(() =>
      this.#protectedAttachmentInvoke("e2ee_text_attachment_capability", {}),
    ).then((ok) => {
      this.#ptFilesOk = ok;
      // `protectedAttachmentUrl` readers re-run
      if (ok) this.#protectedPlatformChanged();
      return ok;
    });
    return (await this.#ptFilesAsked) && this.protectedTextCapable();
  }

  /**
   * The file plane, or throw. Needs a manager: its dispose is what ends the
   * transfers (wipe, latches, sign-out).
   */
  async #protectedRequireFiles(): Promise<void> {
    const available = await this.protectedAttachmentsAvailable();
    this.#protectedEnsureManager();
    if (!available || !this.#ptManager) {
      throw new ProtectedAttachmentError({ code: "not_available" });
    }
  }

  /** S3: the manager is gone: stop its transfers, forget its files. */
  #protectedFilesReset(): void {
    this.#ptFetches.clear();
    this.#ptUploads.clear();
    this.#ptFiles.clear();
    // Chunked channel downloads and saves too (DM files are not its)
    this.#chunked.forgetKind("channel");
  }

  /** Design 9.1 as the bridge holds it; null without a shield. Tracked. */
  #protectedShieldState(channelId: string): ProtectedShieldState | null {
    const info = this.#protectedChannelInfo(channelId);
    if (!info) return null;
    const now = Date.now();
    return computeShieldState(
      shieldInputsFromView(
        this.protectedChannels.get(channelId),
        {
          serverProtected:
            info.serverProtected &&
            !this.#client.isProtectedFlagStripped(channelId),
          locallyPinned: info.locallyPinned,
          capable: this.protectedTextCapable(),
          tankStage: this.#client.protTanks.get(channelId)?.stage ?? null,
          server: protectedShieldServer(this.#client, channelId),
        },
        now,
      ),
    );
  }

  /**
   * Whether files of the channel may be fetched now: shield `protected` or
   * `grace`. Reactive. While false, `fetchProtectedAttachment` refuses with
   * `not_ready` and asks native and the server for nothing.
   */
  protectedFetchAllowed(channelId: string): boolean {
    return fetchAllowedIn(this.#protectedShieldState(channelId));
  }

  /**
   * The composer's own decision (`canAttach`), asked again where bytes move;
   * throws `ProtectedAttachmentRefused`. After `#protectedRequireFiles`,
   * which is the capability.
   */
  #protectedRequireAttach(channelId: string): {
    maxSize: number;
    maxCount: number;
  } {
    // The message itself would be refused: its files wait with it.
    try {
      this.#ptManager?.refuseWhileRecovering(channelId);
    } catch (error) {
      throw toProtectedSendError(error);
    }
    return requireAttach({
      decide: () =>
        canAttach({
          channelState: this.#protectedShieldState(channelId),
          capability: this.#ptFilesOk,
          flag: this.protectedFlag(),
          flagStripped: this.#client.isProtectedFlagStripped(channelId),
          // No channel stream send on this page (`channelStreamsAvailable`):
          // the whole-file ceiling holds
          channelStreams: false,
          encryptedLimit: encryptedLimit(),
        }),
      permitted: () =>
        this.#client.channels.get(channelId)?.havePermission("UploadFiles") ===
        true,
    });
  }

  /**
   * Encrypt files for one message of a PROTECTED channel, natively, each
   * once. Throws `ProtectedAttachmentRefused` before any byte is read for
   * anything else, so a file can never fall through to plain storage, and
   * while `canAttach` or the user's permission says no.
   */
  async prepareProtectedAttachments(
    channelId: string,
    files: File[],
  ): Promise<PreparedProtectedFile[]> {
    const info = this.#protectedChannelInfo(channelId);
    if (!info || (!info.serverProtected && !info.locallyPinned)) {
      throw new ProtectedAttachmentRefused("not_protected");
    }
    if (!info.serverProtected) {
      throw new ProtectedAttachmentRefused("flag_stripped");
    }
    if (files.length > PROTECTED_MAX_FILES) {
      throw new ProtectedAttachmentRefused("too_many");
    }
    try {
      await this.#protectedRequireFiles();
    } catch {
      throw new ProtectedAttachmentRefused("not_available");
    }
    const { maxSize, maxCount } = this.#protectedRequireAttach(channelId);
    if (files.length > maxCount) {
      throw new ProtectedAttachmentRefused("too_many");
    }
    for (const file of files) checkPlaintextSize(file.size, maxSize);
    const prepared: PreparedProtectedFile[] = [];
    try {
      for (const file of files) {
        const name = file.name || "attachment";
        const mime = file.type || "application/octet-stream";
        const body = new Uint8Array(await file.arrayBuffer());
        // the read may have taken a while
        this.#protectedRequireAttach(channelId);
        const answer = await this.#protectedAttachmentInvoke(
          "e2ee_text_attachment_prepare",
          { channelId, name, mime, body },
        );
        const one = checkPrepared(answer, name, mime);
        this.#ptFiles.prepared(channelId, one);
        prepared.push(one);
      }
    } catch (error) {
      if (error instanceof ProtectedAttachmentRefused) throw error;
      if (isProtectedSendError(error)) throw error;
      throw toAttachmentError(error);
    }
    return prepared;
  }

  /**
   * Upload one prepared file and attach its blob id natively. The bytes are
   * native's one ciphertext of the file; every retry sends those bytes again.
   * Rejects with `ProtectedAttachmentError`, or `ProtectedAttachmentRefused`
   * (as in prepare) before a byte is sent; never with another route.
   *
   * Aborted: rejects at once and the file's blob id is unknown, so a send of
   * it is refused until it is uploaded again. On Android the native POST may
   * still finish and attach; the next upload of the file waits for that call
   * to settle, then posts, so its own id is the one native holds in the end.
   */
  async uploadProtectedAttachment(
    channelId: string,
    prepared: PreparedProtectedFile,
    opts?: { signal?: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<string> {
    const key = `${channelId}/${prepared.localId}`;
    // A later call starts over instead of joining the aborted upload.
    const onAbort = () => this.#ptUploads.forget(key);
    try {
      throwIfAborted(opts?.signal);
      await this.#protectedRequireFiles();
      throwIfAborted(opts?.signal);
      this.#protectedRequireAttach(channelId);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      const job = (life: AbortSignal) =>
        this.#protectedUpload(channelId, prepared, life, opts);
      const blobId = await orAborted(
        this.#ptUploads.run(key, job),
        opts?.signal,
      );
      opts?.onProgress?.(1);
      return blobId;
    } catch (error) {
      if (error instanceof ProtectedAttachmentRefused) throw error;
      if (isProtectedSendError(error)) throw error;
      throw toAttachmentError(error);
    } finally {
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  async #protectedUpload(
    channelId: string,
    prepared: PreparedProtectedFile,
    life: AbortSignal,
    opts?: { signal?: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<string> {
    const { localId } = prepared;
    const { signal, stop } = anySignal(life, opts?.signal);
    const gate = this.#ptFileGate;
    const key = `${channelId}/${localId}`;
    try {
      throwIfAborted(signal);
      // it may have waited for a slot
      this.#protectedRequireAttach(channelId);
      const upload = this.#ptFiles.uploading(channelId, localId);
      if (upload === null) {
        // Not prepared here: no send could name it.
        throw new ProtectedAttachmentError({
          code: "wrong_state",
          state: null,
        });
      }
      // Every native call that attaches: after the file's earlier ones
      // settled, and only for its newest upload.
      const attaching = <T>(
        call: () => Promise<T>,
        until: AbortSignal = signal,
      ): Promise<T> =>
        this.#ptAttaches.run(key, async () => {
          throwIfAborted(until);
          if (!this.#ptFiles.isCurrent(channelId, localId, upload)) {
            throw new ProtectedAttachmentError({ code: "aborted" });
          }
          return call();
        });
      const send = (post: (until: AbortSignal) => Promise<BlobAnswer>) =>
        withDeadline(PROTECTED_UPLOAD_TOTAL_MS, signal, (until) =>
          uploadSameBytes({
            post: () => {
              this.#protectedRequireAttach(channelId);
              return post(until);
            },
            gate,
            channelId,
            signal: until,
          }),
        );
      const url = this.#protectedBlobsUrl(channelId);
      const [authHeader, authValue] = this.#client.authenticationHeader;
      const native = this.#transport.protectedAttachmentUpload;
      let blobId: string;
      if (this.#transport.nativeBlobTransfer && native) {
        // Android: read, sent and attached natively; one attempt per call.
        const request = { channelId, localId, url, authHeader, authValue };
        const post = (until: AbortSignal) =>
          attaching(async () => {
            // after the wait: an earlier call's 429 counts here too
            gate.check("upload", channelId);
            return nativeUploadAnswer(
              await native.call(this.#transport, request),
            );
          }, until);
        blobId = await send(post);
      } else {
        const bytes = checkCiphertext(
          await this.#protectedAttachmentInvoke(
            "e2ee_text_attachment_ciphertext",
            { channelId, localId },
          ),
          prepared.ciphertextSize,
        );
        const onProgress = opts?.onProgress;
        const post = (until: AbortSignal) =>
          postBlob({
            url,
            authHeader,
            authValue,
            bytes,
            signal: until,
            onProgress,
          });
        const id = await send(post);
        await attaching(() =>
          this.#protectedAttachmentInvoke("e2ee_text_attachment_attach", {
            channelId,
            localId,
            blobId: id,
          }),
        );
        blobId = id;
      }
      throwIfAborted(signal);
      this.#ptFiles.attached(channelId, localId, blobId, upload);
      return blobId;
    } finally {
      stop();
    }
  }

  #protectedBlobsUrl(channelId: string): string {
    const autumn = this.#client.configuration?.features.autumn.url;
    if (!autumn) throw new ProtectedAttachmentError({ code: "not_available" });
    return protectedBlobsUrl(autumn, channelId);
  }

  /** Whether these files fit one message; asked before any upload. */
  async checkProtectedBudget(
    channelId: string,
    localIds: string[],
    text: string,
    replies: string[],
  ): Promise<void> {
    try {
      await this.#protectedRequireFiles();
      await this.#protectedAttachmentInvoke("e2ee_text_attachment_budget", {
        channelId,
        localIds,
        text,
        replies,
      });
    } catch (error) {
      throw toAttachmentError(error);
    }
  }

  /**
   * Make the files of the send `cid` unsent again; resolves with how many.
   * ONLY after a received answer that proves the server stored nothing, on
   * the first attempt under `cid` (design 7.7.14).
   */
  async releaseProtectedAttachments(
    channelId: string,
    cid: string,
  ): Promise<number> {
    try {
      await this.#protectedRequireFiles();
      return await this.#protectedAttachmentInvoke(
        "e2ee_text_attachment_release",
        { channelId, cid },
      );
    } catch (error) {
      throw toAttachmentError(error);
    }
  }

  /**
   * Fetch one pending file of a received message, now, once. Resolves with
   * native's view of it afterwards (`ready`, still `pending`, or `failed`).
   * Two at a time; a second call for the same file joins the first.
   *
   * Refused `not_ready` while `protectedFetchAllowed` says no, with no native
   * call: the server answers an access miss with a 404, and a counted 404
   * costs the file one of its re-fetches of the day.
   *
   * `signal`: this caller does not want it any more (its channel closed, its
   * row left). Rejects `aborted`; a fetch still queued that nobody else wants
   * is dropped, a running one goes on.
   */
  async fetchProtectedAttachment(
    channelId: string,
    messageId: string,
    idx: number,
    opts?: { signal?: AbortSignal },
  ): Promise<FileMeta> {
    try {
      throwIfAborted(opts?.signal);
      requireReady(() => this.protectedFetchAllowed(channelId));
      await this.#protectedRequireFiles();
      const key = `${channelId}/${messageId}/${idx}`;
      const job = async (life: AbortSignal) => {
        const file = await this.#protectedFetch(
          channelId,
          messageId,
          idx,
          life,
        );
        // Shared with every view of the message, whoever still waits.
        protectedFileStates.fetched(channelId, messageId, file);
        return file;
      };
      return await this.#ptFetches.run(key, job, opts?.signal);
    } catch (error) {
      throw toAttachmentError(error);
    }
  }

  async #protectedFetch(
    channelId: string,
    messageId: string,
    idx: number,
    signal: AbortSignal,
  ): Promise<FileMeta> {
    // Never a chunked file: native downloads those (`chunkedDownload`)
    if (
      isChunkedSize(protectedFileStates.get(channelId, messageId, idx)?.size)
    ) {
      throw new ProtectedAttachmentError({ code: "not_available" });
    }
    const slot = { channelId, messageId, idx };
    const gate = this.#ptFileGate;
    const ready = () => this.protectedFetchAllowed(channelId);
    const url = this.#protectedBlobsUrl(channelId);
    const [authHeader, authValue] = this.#client.authenticationHeader;
    const native = this.#transport.protectedAttachmentFetch;
    if (this.#transport.nativeBlobTransfer && native) {
      throwIfAborted(signal);
      requireReady(ready);
      gate.check("fetch", channelId);
      const request = { ...slot, url, authHeader, authValue };
      // Judged when it lands, so a 429 counts also after an abort.
      return withDeadline(PROTECTED_NATIVE_FETCH_TOTAL_MS, signal, async () =>
        nativeFetchResult(
          await native.call(this.#transport, request),
          gate,
          channelId,
        ),
      );
    }
    return fetchToNative({
      target: () =>
        this.#protectedAttachmentInvoke(
          "e2ee_text_attachment_fetch_target",
          slot,
        ),
      expectedLen: () =>
        this.#protectedAttachmentInvoke(
          "e2ee_text_attachment_expected_len",
          slot,
        ),
      get: (blobId, abort) =>
        fetch(`${url}/${blobId}`, {
          headers: { [authHeader]: authValue },
          cache: "no-store",
          redirect: "error",
          signal: abort,
        }),
      store: (body) =>
        this.#protectedAttachmentInvoke("e2ee_text_attachment_store", {
          ...slot,
          body,
        }),
      unavailable: () =>
        this.#protectedAttachmentInvoke(
          "e2ee_text_attachment_unavailable",
          slot,
        ),
      ready,
      gate,
      channelId,
      signal,
    });
  }

  /**
   * Ask the SHELL to save one received file: the native dialog is the
   * consent and native writes it. false = cancelled. Not on Android.
   */
  async exportProtectedAttachment(
    channelId: string,
    messageId: string,
    idx: number,
  ): Promise<boolean> {
    try {
      await this.#protectedRequireFiles();
      // A chunked file is saved streamed, by its coordinates, on Android too
      const size = protectedFileStates.get(channelId, messageId, idx)?.size;
      if (isChunkedSize(size)) {
        const answer = await this.chunkedSave({
          kind: "channel",
          channelId,
          messageId,
          idx,
        });
        return answer === "saved";
      }
      if (this.#transport.nativeBlobTransfer) {
        throw new ProtectedAttachmentError({ code: "not_available" });
      }
      return await this.#protectedAttachmentInvoke(
        "e2ee_text_attachment_export",
        { channelId, messageId, idx },
      );
    } catch (error) {
      throw toAttachmentError(error);
    }
  }

  /**
   * The URL a READY file renders from, or undefined where there is none (no
   * capability, not known yet, not capable). Reactive. A popped-out chat
   * window on Tauri gets a 404 for it (main window only, by the shell).
   */
  protectedAttachmentUrl(
    channelId: string,
    messageId: string,
    idx: number,
  ): string | undefined {
    // A tracked read: a UI memo re-runs when the capability is known.
    if (!this.protectedTextCapable() || !this.#ptFilesOk) return undefined;
    // A chunked file is never served whole
    if (
      isChunkedSize(protectedFileStates.get(channelId, messageId, idx)?.size)
    ) {
      return undefined;
    }
    return protectedFileUrl(
      this.#protectedTransportKind(),
      Capacitor.getPlatform(),
      channelId,
      messageId,
      idx,
    );
  }

  /**
   * D6 text courier. Never throws on a non-2xx (the manager owns the 429
   * policy); rejects only on a network failure or abort. Its own signal, no
   * call-plane 429 notifier, never `Idempotency-Key`.
   *
   * `headers` (S2 D40) carries only the audit-log reason, sent the way
   * stoat.js `Server.kickUser` sends it: trimmed, a blank reason sends no
   * header, otherwise `encodeURIComponent`. The 512-character server cap
   * is the caller's policy, not checked here.
   */
  async textApi(
    method: TextApiMethod,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: TextApiHeaders,
  ): Promise<TextApiResponse> {
    const [authHeader, authValue] = this.#client.authenticationHeader;
    const transportError = () =>
      Object.assign(new Error("[protected] transport error"), {
        name: "TextTransportError",
      });
    const rawReason = headers?.["X-Audit-Log-Reason"];
    const reason = typeof rawReason === "string" ? rawReason.trim() : "";
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.#client.options.baseURL}${path}`, {
        method,
        headers: {
          [authHeader]: authValue,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(reason
            ? { "X-Audit-Log-Reason": encodeURIComponent(reason) }
            : {}),
          ...(headers?.["X-Protected-Server"] === "1"
            ? PROTECTED_SERVER_HEADERS
            : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
      text = await response.text();
    } catch {
      throw transportError();
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const header = response.headers.get("X-RateLimit-Reset-After");
    const reset = header === null ? NaN : Number(header);
    return {
      status: response.status,
      resetAfterMs: Number.isFinite(reset) && reset >= 0 ? reset : null,
      body: parsed,
    };
  }

  /** The port the manager drives everything through (plan 4.3). */
  #protectedPort(
    userId: string,
    deviceId: string,
    life: AbortSignal,
  ): ProtectedTextPort & ProtectedHistoryPort {
    const storage = (): Storage => globalThis.localStorage;
    return {
      selfUserId: userId,
      selfDeviceId: deviceId,
      // D7: a dialog command's `unavailable` reaches the manager as `busy`.
      // Mapped at `#textInvoke`'s one caller, so its literal arms (S5, iOS
      // G6) keep their shape.
      invoke: <C extends TextCommand>(cmd: C, args: TextCommandArgs[C]) =>
        this.#textInvoke(cmd, args).catch((error: unknown) => {
          throw mapTextInvokeError(cmd, error);
        }),
      pinCallIdentities: (peer, targets) =>
        this.#protectedPinIdentities(peer, targets),
      ownDeviceListing: (request) => this.#protectedOwnListing(request),
      api: (method, path, body, headers) =>
        this.textApi(method, path, body, life, headers),
      ack: async (ids) => {
        if (!life.aborted) this.ackEnvelopes(ids);
      },
      now: () => Date.now(),
      // Rejects on the caller's signal AND once the manager is disposed:
      // B2's publish loops have no attempt cap and stop only on a reject.
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted || life.aborted) {
            reject(new Error("[protected] sleep aborted"));
            return;
          }
          const onAbort = () => {
            cleanup();
            reject(new Error("[protected] sleep aborted"));
          };
          const timer = setTimeout(
            () => {
              cleanup();
              resolve();
            },
            Math.max(0, ms),
          );
          const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            life.removeEventListener("abort", onAbort);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          life.addEventListener("abort", onAbort, { once: true });
        }),
      log: (level, msg, ids) => {
        const line = msg.startsWith("[protected]") ? msg : `[protected] ${msg}`;
        console[level](line, ids);
      },
      channelInfo: (channelId) => this.#protectedChannelInfo(channelId),
      displayNames: (userIds) =>
        dialogNames(userIds, (id) => this.#client.users.get(id)),
      store: {
        get: (key) => {
          try {
            return storage().getItem(key);
          } catch {
            return null;
          }
        },
        set: (key, value) => {
          try {
            storage().setItem(key, value);
            return true;
          } catch {
            return false;
          }
        },
        delete: (key) => {
          try {
            storage().removeItem(key);
          } catch {
            // storage unavailable: nothing stored to delete
          }
        },
      },
      notify: (kind) => {
        if (!life.aborted)
          this.protectedToast.set("state", { kind, at: Date.now() });
      },
      // Throws when storage is unreadable: the scan logs and skips.
      storeKeys: (prefix) => {
        const keys: string[] = [];
        const s = storage();
        for (let i = 0; i < s.length; i++) {
          const key = s.key(i);
          if (key !== null && key.startsWith(prefix)) keys.push(key);
        }
        return keys;
      },
      // Throws until the Draft lane wires the accessor ("unknown").
      liveOutboxKeys: () => {
        const accessor = this.#ptOutboxKeys;
        if (!accessor) throw new Error("[protected] outbox keys not wired");
        return accessor();
      },
      // S2 (j): the owner flows pick `format: 2` from the root advert.
      formatsV2: () => this.protectedFlag().formatsV2 === true,
      // S4 (R-W4-9): the root advert's `history_setting`, read the same way.
      historySetting: () => this.protectedFlag().historySetting === true,
      recovery: this.#protectedRecoveryPort(),
      seatListServer: (channelId) => this.#protectedSeatServer(channelId),
      inProtectedServer: (channelId) => {
        const id = this.#protectedServerOfChannel(channelId);
        return id !== null && this.#client.protectedServers.has(id);
      },
      serverConflict: (channelId) =>
        serverOfChannel(this.#client, channelId).conflict,
      shieldServer: (channelId) =>
        protectedShieldServer(this.#client, channelId),
      // S3: what the send flow may ask about a send's files.
      attachments: {
        blobIds: (channelId, localIds) =>
          this.#ptFiles.blobIds(channelId, localIds),
        release: (channelId, cid) =>
          this.releaseProtectedAttachments(channelId, cid),
        reupload: async (channelId, localIds, signal) => {
          const unknown = localIds.filter(
            (id) => this.#ptFiles.get(channelId, id) === null,
          );
          const refusal = {
            source: "client",
            reason: "files_unknown",
            localIds: unknown,
          };
          if (unknown.length > 0) throw refusal;
          const any = anySignal(life, signal);
          try {
            const blobIds: string[] = [];
            for (const localId of localIds) {
              const file = this.#ptFiles.get(channelId, localId);
              // forgotten meanwhile (a dispose)
              if (!file) throw { ...refusal, localIds: [localId] };
              blobIds.push(
                await this.uploadProtectedAttachment(channelId, file, {
                  signal: any.signal,
                }),
              );
            }
            return blobIds;
          } finally {
            any.stop();
          }
        },
      },
    };
  }

  /** What the cache knows about a channel (null when not cached). */
  #protectedChannelInfo(channelId: string): ProtectedChannelInfo | null {
    const channel = this.#client.channels.get(channelId);
    if (!channel) return null;
    // A Protected server's channel is judged by that server's owner, whatever
    // server its object names
    const counted = this.#protectedServerOfChannel(channelId);
    const pinned =
      counted !== null && this.#client.protectedServers.has(counted);
    const server = pinned ? this.#client.servers.get(counted) : channel.server;
    return {
      channelId,
      name: channel.name ?? "",
      serverId: pinned ? counted : channel.serverId || null,
      serverOwnerId: server?.ownerId || null,
      serverProtected: channel.isProtected,
      locallyPinned: this.#client.protectedPins.has(channelId),
    };
  }

  /**
   * D18: pin OTHER users' named devices from a fresh signed listing. Own
   * devices go through `e2ee_text_pin_own_devices` (the manager).
   */
  async #protectedPinIdentities(
    userId: string,
    targets: string[],
  ): Promise<string[]> {
    const selfUserId = this.#client.user?.id;
    if (
      !this.protectedTextCapable() ||
      !selfUserId ||
      userId === selfUserId ||
      targets.length === 0
    ) {
      return [];
    }
    const report = await this.#reconcileDevices(userId);
    if (!report) return [];
    return this.#invoke<string[]>("e2ee_pin_call_identities", {
      selfUserId,
      userId,
      targets,
      devices: report.listing,
    });
  }

  /**
   * D18: this user's COMPLETE signed listing, cached for 60 s and
   * single-flight (the manager asks before every `_process`). A failed
   * refresh falls back to the last listing. F-R8: a `force` request, or
   * one whose `want` the cache does not list, fetches afresh
   * (`OwnListingCache`).
   */
  #protectedOwnListing(
    request?: OwnListingRequest,
  ): Promise<{ hash: string; listing: unknown[] }> {
    return this.#ptOwnListing.get(async () => {
      const userId = this.#client.user?.id;
      if (!userId || !this.protectedTextCapable()) {
        throw { source: "client", reason: "not_capable" };
      }
      const report = await this.#reconcileDevices(userId);
      if (!report) throw { source: "client", reason: "not_capable" };
      return { hash: JSON.stringify(report.listing), listing: report.listing };
    }, request);
  }

  /** D13: fetch the flag; when enabled, run the D12 ready-time replenish. */
  async #protectedRefreshFlag(): Promise<void> {
    // `flag` keeps the last good answer over a failure (FE-M1); `event` tells
    // the two apart for the S7 platform flag, where a failure is sticky.
    const { event, flag } = await this.#protectedFlagFetch();
    this.#ptFlagState.set("state", flag);
    this.#protectedFlagEvent(event);
    if (flag.enabled) await this.#protectedReplenish();
  }

  /**
   * FE-M1: read the flag again on a reconnect and when a protected channel
   * opens, so one failed or outdated read does not last the session. Only
   * for a manager (the boot probe does it without one), at most once per
   * `PROTECTED_FLAG_REREAD_MS`; a read that hangs holds up no later one.
   * Never throws.
   */
  #protectedRereadFlag(): void {
    if (!this.#ptManager || !this.#ptFlagReread.take()) return;
    this.#protectedRefreshFlag().catch((error: unknown) => {
      console.warn("[protected] flag read failed", errorName(error));
    });
  }

  /** D12 gate: the flag is advertised AND this window is capable. */
  #protectedKeyPackagesWanted(): boolean {
    return this.protectedFlag().enabled && this.protectedTextCapable();
  }

  /** D12 low-water KeyPackage replenish for the text plane (best-effort). */
  async #protectedReplenish(): Promise<void> {
    if (this.#ptReplenishing || !this.#protectedKeyPackagesWanted()) return;
    const userId = this.#client.user?.id;
    if (!userId) return;
    this.#ptReplenishing = true;
    try {
      const payload = await this.mlsReplenish(
        userId,
        this.#ptServerKeyPackages,
      );
      if (!payload) return;
      const res = await this.mlsPutKeyPackages(payload);
      if (res.kind === "ok") {
        this.#ptServerKeyPackages = res.body.key_package_count;
      } else if (res.kind !== "feature_disabled") {
        console.warn("[protected] KeyPackage replenish not completed", {
          kind: res.kind,
        });
      }
    } catch (error) {
      console.warn("[protected] KeyPackage replenish failed", errorName(error));
    } finally {
      this.#ptReplenishing = false;
    }
  }

  /**
   * The SDK row as the manager sees it (`?? null`, never undefined). The
   * payload is a copy: the message store hands out a proxy, which the
   * Electron shell can not take. No event changes the payload of a row.
   */
  #protectedRow(message: Message): ProtectedMessageRow {
    return {
      id: message.id,
      channelId: message.channelId,
      authorId: message.authorId ?? "",
      nonce: message.nonce ?? null,
      encrypted: plainCopy(message.encrypted ?? null),
      blobIds: (message as { blobIds?: string[] }).blobIds ?? [],
    };
  }

  // ---- Protected servers ----

  #ptServerParts: { list: NativeServerList; pinner: ServerPinner } | null =
    null;
  #ptServerOwner: {
    manager: ProtectedTextManager;
    owner: ProtectedServerOwner;
  } | null = null;
  /** The account's servers are loaded: this connection was ready once. */
  #ptServersKnown = false;
  /** The connect has waited for native's list once; never again. */
  #ptServersWaited = false;
  /** Channels created here that the server's row does not list yet. */
  readonly #ptServerCreated = new Map<string, Set<string>>();
  /** The snapshot acted on last, per server (its `fetchedAt`). */
  readonly #ptServerSeen = new Map<string, number>();
  /**
   * Why native's list of Protected servers is not read yet. Nothing written
   * unencrypted goes into any server until it is read, or
   * `SERVER_LIST_WAIT_MS` has passed. Empty: read, or there is none. The
   * screen for it offers `retryProtectedServerList`.
   */
  readonly protectedServerCheck = new ReactiveMap<"state", NativeListProblem>();
  /** The shell's capability bits, once it answered. */
  readonly #ptServerBits = new ReactiveMap<"bits" | "reads", number>();
  /** Whom a server has as members, for the servers an owner's page asked of. */
  readonly #ptMembers = new ServerMembers({
    fetch: (serverId) =>
      this.#api<unknown>("GET", `/servers/${serverId}/members`),
    selfUserId: () => this.#client.user?.id ?? null,
    changed: (serverId) =>
      this.#ptMemberReads.set(
        serverId,
        (this.#ptMemberReads.get(serverId) ?? 0) + 1,
      ),
    log: (line) => console.warn(line),
  });
  readonly #ptMemberReads = new ReactiveMap<string, number>();
  #ptMembersFollowed = false;
  /** How far the owner's work on each server is. */
  readonly protectedServerBatches = new ReactiveMap<
    string,
    ServerBatchProgress
  >();

  /**
   * `#protectedServerInvoke`'s native call; nothing else calls it. One
   * literal arm per command, as for the text commands.
   */
  #protectedServerDispatch<C extends TextServerCommand>(
    cmd: C,
    args: TextServerCommandArgs[C],
  ): Promise<TextServerCommandResult[C]> {
    type Out = TextServerCommandResult[C];
    const a = args as unknown as Record<string, unknown>;
    const command: TextServerCommand = cmd;
    switch (command) {
      case "e2ee_text_server_capability":
        return this.#invoke<Out>("e2ee_text_server_capability", a);
      case "e2ee_text_server_pin":
        return this.#invoke<Out>("e2ee_text_server_pin", a);
      case "e2ee_text_server_map":
        return this.#invoke<Out>("e2ee_text_server_map", a);
      case "e2ee_text_server_seats_sign":
        return this.#invoke<Out>("e2ee_text_server_seats_sign", a);
      case "e2ee_text_server_owner_confirm":
        return this.#invoke<Out>("e2ee_text_server_owner_confirm", a);
      default: {
        const _exhaustive: never = command;
        return Promise.reject({ source: "client", reason: "not_allowed" });
      }
    }
  }

  /**
   * The ONLY way a server command reaches native. The capability and the
   * list are asked for before anything is known of the store, so they are
   * not behind `protectedTextCapable()`; neither changes anything. The pin
   * has its own check. A dialog that could not be shown is `busy`, to be
   * tried again.
   */
  async #protectedServerInvoke<C extends TextServerCommand>(
    cmd: C,
    args: TextServerCommandArgs[C],
  ): Promise<TextServerCommandResult[C]> {
    const reads =
      cmd === "e2ee_text_server_capability" || cmd === "e2ee_text_server_map";
    const allowed =
      cmd === "e2ee_text_server_pin"
        ? this.#protectedPinAllowed()
        : this.protectedTextCapable();
    if (!reads && !allowed) {
      throw { source: "client", reason: "not_capable" };
    }
    try {
      const answer = await this.#protectedServerDispatch(cmd, args);
      const { server_changed: changed } = (answer ?? {}) as {
        server_changed?: unknown;
      };
      if (typeof changed === "string") this.#ptManager?.serverChanged(changed);
      return answer;
    } catch (error) {
      const type = (error as NativeError | null)?.type as string | undefined;
      if (!reads && type === "mls_store_owned_by_another_account") {
        this.#raiseStoreOwnedByAnotherAccount();
      }
      const dialog =
        cmd === "e2ee_text_server_seats_sign" ||
        cmd === "e2ee_text_server_owner_confirm";
      throw dialog && type === "unavailable" ? { type: "busy" } : error;
    }
  }

  /**
   * Whether a server may be remembered in native. Not whether the text plane
   * runs: the server's own switch is part of that, and it must not decide
   * what this device remembers of it. Native checks the account the call
   * names against its store.
   */
  #protectedPinAllowed(): boolean {
    const status = this.status.get("state");
    return (
      status?.enabled === true &&
      !!status.device_id &&
      !!this.#client.user?.id &&
      !this.#ptSignedOut &&
      !this.storeOwnedByAnotherAccount.has("state")
    );
  }

  /** What the app knows of its servers has changed. */
  #protectedServersKnown(): void {
    this.#ptServerBits.set("reads", (this.#ptServerBits.get("reads") ?? 0) + 1);
    this.#ptManager?.serverKnown();
  }

  /**
   * Whether this server came after native was asked, and native names only
   * what it is asked about: it may be a Protected one, so nothing plain goes
   * into it until the answer is there, or a few seconds have passed. Reactive.
   */
  protectedServerUnasked(serverId: string): boolean {
    this.#ptServerBits.get("reads"); // tracked
    return this.#ptServerParts?.list.checking(serverId) === true;
  }

  /**
   * The same of a channel, by every server anything ties it to
   * (`channelTiedTo`): its object alone may name another one. Reactive.
   */
  protectedChannelUnasked(channelId: string): boolean {
    this.#ptServerBits.get("reads"); // tracked
    const list = this.#ptServerParts?.list;
    return (
      list?.partial === true &&
      channelTiedTo(this.#client, channelId, (id) => list.checking(id))
    );
  }

  /**
   * Whether native's list of Protected servers could not be read yet, also
   * when nothing waits for it any more. Reactive.
   */
  protectedServerListOwed(): boolean {
    this.#ptServerBits.get("reads"); // tracked
    return this.#ptServerParts?.list.known === false;
  }

  #protectedServers(): { list: NativeServerList; pinner: ServerPinner } {
    const client = this.#client;
    this.#ptServerParts ??= {
      list: new NativeServerList({
        target: client.protectedServers,
        capability: () =>
          this.#protectedServerInvoke("e2ee_text_server_capability", {}),
        map: (userId, serverIds) =>
          this.#protectedServerInvoke("e2ee_text_server_map", {
            userId,
            serverIds,
          }),
        missing: (command, err) =>
          serverCommandAbsent(command, err, () => this.#invoke("e2ee_status")),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (timer) =>
          clearTimeout(timer as ReturnType<typeof setTimeout>),
        report: (problem) => {
          this.#ptServerBits.set("bits", this.#ptServerParts?.list.bits ?? 0);
          if (problem === null) this.protectedServerCheck.delete("state");
          else {
            this.protectedServerCheck.set("state", problem);
            console.warn("[protected] server list not read", { problem });
          }
          this.#protectedServersKnown();
        },
      }),
      pinner: new ServerPinner({
        account: (serverId) => this.#protectedPinFor(serverId)?.userId ?? null,
        input: (serverId) => this.#protectedPinInput(serverId),
        servers: () =>
          client.servers
            .toList()
            .map((server) => server.id)
            .filter((id) => client.protectedServers.has(id)),
        send: (input) =>
          this.#protectedServerInvoke("e2ee_text_server_pin", { input }),
        facts: (serverId, facts) =>
          serverSnapshotsOf(client)?.store.setPinFacts(serverId, facts),
        // Every answer is followed where it is received
        serverChanged: () => undefined,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (timer) =>
          clearTimeout(timer as ReturnType<typeof setTimeout>),
        log: (outcome, conflicts) =>
          console.warn("[protected] server pin", { outcome, conflicts }),
      }),
    };
    return this.#ptServerParts;
  }

  /**
   * Native's list is read, then every Protected server told to native. Never
   * throws and never rejects: it runs after work that has to end well.
   */
  #protectedServersNow(): void {
    this.#protectedServersRead((joined) => {
      this.#protectedServers().pinner.tellAll();
      for (const id of joined) this.#protectedServerResume(id);
    });
  }

  /** Reads native's list for the servers the account is in, then `after`. */
  #protectedServersRead(after?: (joined: readonly string[]) => void): void {
    const userId = this.#client.user?.id;
    if (!userId || this.#ptSignedOut || this.#disposed) return;
    void (async () => {
      const joined = this.#ptServersKnown
        ? this.#client.servers.toList().map((server) => server.id)
        : undefined;
      await this.#protectedServers().list.read(userId, joined);
      if (this.#ptSignedOut || this.#disposed) return;
      after?.(joined ?? []);
    })().catch((error: unknown) => {
      console.error("[protected] server list not started", errorName(error));
    });
  }

  /**
   * Reads native's list ahead of a connect. Resolves when it is read, or
   * after `waitMs`: the app then connects with writes still held back.
   */
  async protectedServersBeforeConnect(
    userId: string,
    waitMs = 3_000,
  ): Promise<void> {
    if (this.#client.protectedServers.gate === "open") return;
    const read = this.#protectedServers().list.read(userId);
    if (this.#ptServersWaited) return;
    this.#ptServersWaited = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      read,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Whether this app can tie a channel to its server, the server shield's
   * `canBind`; false until the shell answered. Reactive.
   */
  protectedServerCanBind(): boolean {
    return ((this.#ptServerBits.get("bits") ?? 0) & SERVER_CAP_BINDING) !== 0;
  }

  /**
   * The owner native holds for a Protected server; undefined where its list
   * names none. Reactive.
   */
  protectedServerBoundOwner(serverId: string): string | undefined {
    this.#ptServerBits.get("reads"); // tracked
    return this.#ptServerParts?.list.ownerOf(serverId);
  }

  /** The server of the channel opened last is read ahead of the others. */
  #protectedServerOnScreen(): void {
    const channelId = [...this.#ptOpen].at(-1);
    serverSnapshotsOf(this.#client)?.store.opened(
      channelId === undefined
        ? null
        : this.#protectedServerOfChannel(channelId),
    );
  }

  /** The person's "Retry" while native's list can't be read. */
  retryProtectedServerList(): Promise<void> {
    return this.#protectedServers().list.retry();
  }

  /**
   * The server a channel counts as one of (`channelServer`): the one of
   * `client.pinnedServerOf`, if there is any.
   */
  #protectedServerOfChannel(channelId: string): string | null {
    return serverOfChannel(this.#client, channelId).serverId;
  }

  /** `ProtectedTextPort.seatListServer`. */
  #protectedSeatServer(channelId: string): SeatListServer | "not_yet" | null {
    const serverId = this.#protectedServerOfChannel(channelId);
    const list = this.#ptServerParts?.list;
    const row = serverId === null ? null : this.#client.servers.get(serverId);
    return seatListServerFor({
      bits: list?.answered ? list.bits : null,
      serverId,
      pinned: serverId !== null && this.#client.protectedServers.has(serverId),
      gate:
        serverId !== null && list?.sure(serverId)
          ? this.#client.protectedServers.gate
          : "checking",
      rowLoaded:
        !!row && !!row.ownerId && !this.#client.servers.isPartial(row.id),
      wireProtected: row?.wireProtectedMode === true,
    });
  }

  /**
   * `named`: every channel named or remembered as one of the server's.
   * `mislabelled`: those of them that count as another server's, or whose
   * servers disagree; they are never told to native as this one's. Looks at
   * every channel the app holds: ask once and pass it on.
   */
  #protectedServerChannels(serverId: string): {
    named: string[];
    mislabelled: string[];
  } {
    const client = this.#client;
    const snapshot = serverSnapshotsOf(client)?.store.snapshotOf(serverId);
    const named = new Set<string>([
      ...(client.servers.getUnderlyingObject(serverId).channelIds ?? []),
      ...(snapshot?.channels.keys() ?? []),
      ...(snapshot?.unreadable ?? []),
      ...(this.#ptServerCreated.get(serverId) ?? []),
    ]);
    const mislabelled: string[] = [];
    for (const id of new Set([
      ...named,
      // Those this device remembers and the server no longer names
      ...this.#ptIndexed,
      ...client.channels.toList().map((channel) => channel.id),
    ])) {
      const counted = serverOfChannel(client, id);
      if (counted.serverId === serverId) named.add(id);
      else if (!named.has(id)) continue;
      // One just created is not known anywhere yet
      const other = counted.serverId !== null && counted.serverId !== serverId;
      if (counted.conflict || other) mislabelled.push(id);
    }
    return { named: [...named], mislabelled };
  }

  /** For whom native can be told about a server now, and whose it is. */
  #protectedPinFor(
    serverId: string,
  ): { ownerId: string; userId: string } | null {
    const client = this.#client;
    const row = client.servers.get(serverId);
    if (
      !row ||
      client.servers.isPartial(serverId) ||
      !client.protectedServers.has(serverId) ||
      ((this.#ptServerParts?.list.bits ?? 0) & SERVER_CAP_PIN) === 0 ||
      !this.#protectedPinAllowed()
    ) {
      return null;
    }
    const { ownerId } = row;
    const userId = client.user?.id;
    return ownerId && userId ? { ownerId, userId } : null;
  }

  #protectedPinInput(serverId: string): PinCall | null {
    const by = this.#protectedPinFor(serverId);
    if (by === null) return null;
    const { named, mislabelled } = this.#protectedServerChannels(serverId);
    const foreign = new Set(mislabelled);
    const channels = [named.filter((id) => !foreign.has(id))];
    const input = serverPinInput({ serverId, ...by, channels });
    return input && { input, mislabelled };
  }

  /** A server's snapshot was read, or got old (null: only the clock moved). */
  #protectedServerRead(serverId: string | null): void {
    if (serverId === null || this.#ptSignedOut || this.#disposed) return;
    const client = this.#client;
    if (!client.protectedServers.has(serverId)) return;
    const snapshot = serverSnapshotsOf(client)?.store.snapshotOf(serverId);
    if (!snapshot || snapshot.outdated) return;
    // What the pin answers is noted in the snapshot too, and is no new one
    if (this.#ptServerSeen.get(serverId) === snapshot.fetchedAt) return;
    this.#ptServerSeen.set(serverId, snapshot.fetchedAt);
    this.#ptManager?.onServerSnapshot(snapshot);
    void this.#protectedServers().pinner.tell(serverId);
    this.#protectedServerResume(serverId);
  }

  /** Every snapshot already read, for a manager that has just started. */
  #protectedServerSnapshots(manager: ProtectedTextManager): void {
    const client = this.#client;
    if (this.#ptManager !== manager) return;
    for (const serverId of this.#ptServerSeen.keys()) {
      const snapshot = serverSnapshotsOf(client)?.store.snapshotOf(serverId);
      if (snapshot && !snapshot.outdated) manager.onServerSnapshot(snapshot);
    }
  }

  #protectedServerResume(serverId: string): void {
    this.protectedServerOwner()
      ?.resume(serverId)
      .catch((error: unknown) => {
        console.warn("[protected] server work not resumed", errorName(error));
      });
  }

  /**
   * The owner's work on whole servers, for the screens: batches, a new
   * channel, "try again". null while the text plane does not run here.
   * Reactive: a page opened during a slow start gets it once it runs.
   */
  protectedServerOwner(): ProtectedServerOwner | null {
    this.#ptManagers.get("count"); // tracked
    const manager = this.#ptManager;
    if (!manager) return null;
    if (this.#ptServerOwner?.manager !== manager) {
      this.#ptServerOwner = {
        manager,
        owner: new ProtectedServerOwner(
          manager,
          manager.serverPort,
          this.#protectedServerPort(manager),
          (progress) =>
            this.protectedServerBatches.set(progress.serverId, progress),
        ),
      };
    }
    return this.#ptServerOwner.owner;
  }

  /**
   * Whether `confirmProtectedServerOwner` can be offered now, and the
   * channels the server can't read, to be named beside it. null while the
   * text plane does not run here.
   */
  protectedServerOwnerConfirm(
    serverId: string,
  ): ReturnType<ProtectedServerOwner["confirmState"]> | null {
    const owner = this.protectedServerOwner();
    const unknown = this.#ptManager?.unknownOwners(serverId);
    return owner && unknown ? owner.confirmState(serverId, unknown) : null;
  }

  /** Accepting an owner device in every channel of a server. */
  async confirmProtectedServerOwner(
    serverId: string,
  ): Promise<OwnerConfirmResult> {
    const owner = this.protectedServerOwner();
    const manager = this.#ptManager;
    if (!owner || !manager) throw new ProtectedChannelUnavailable();
    const result = await owner.confirmOwner(
      serverId,
      manager.unknownOwners(serverId),
    );
    // A channel once held as an ordinary server's may be the server's now
    if (result.kind === "confirmed") {
      void this.#protectedServers().pinner.tell(serverId);
    }
    return result;
  }

  /** Listens from the first reading on, and before it is asked for. */
  #readMembers(serverId: string): void {
    if (!this.#ptMembersFollowed) {
      this.#ptMembersFollowed = true;
      // As they come: `serverMemberJoin` is silent for someone still held
      this.#client.events.on("event", (event) => {
        if (event.type === "ServerMemberJoin") {
          this.#ptMembers.joined(event.id, event.user);
        } else if (event.type === "ServerMemberLeave") {
          this.#ptMembers.left(event.id, event.user);
        }
      });
    }
    void this.#ptMembers.read(serverId);
  }

  #protectedServerPort(manager: ProtectedTextManager): ProtectedServerPort {
    const client = this.#client;
    const bits = () => this.#ptServerParts?.list.bits ?? 0;
    return {
      invoke: (cmd, args) => this.#protectedServerInvoke(cmd, args),
      offered: (serverId) =>
        (bits() & SERVER_CAP_OWNER) !== 0 &&
        this.#ptManager === manager &&
        this.protectedTextCapable() &&
        client.protectedServers.has(serverId) &&
        client.servers.get(serverId)?.ownerId === client.user?.id,
      serverName: (serverId) => client.servers.get(serverId)?.name || null,
      channelIds: (serverId) =>
        // Mislabelled ones too: the owner is told that they are left out
        this.#protectedServerChannels(serverId).named.filter((id) =>
          client.isProtectedChannel(id),
        ),
      channelName: (channelId) => client.channels.get(channelId)?.name || null,
      // Native shows the ids; no name is known for certain here
      deviceNames: () => [],
      // Stricter than the shields: nothing is signed or accepted by a reading
      // from before a change
      snapshotOf: (serverId) => {
        const store = serverSnapshotsOf(client)?.store;
        const snapshot = store?.snapshotOf(serverId);
        return snapshot && store?.changing(serverId)
          ? { ...snapshot, outdated: true }
          : snapshot;
      },
      listsOf: (serverId) => {
        const told = serverSnapshotsOf(client)?.reader.snapshotOf(serverId);
        const ids = new Set([
          ...this.protectedChannels.keys(),
          ...(told?.channels.keys() ?? []),
          ...(told?.unreadable ?? []),
        ]);
        return [...ids].flatMap((channelId) => {
          const view = this.protectedChannels.get(channelId);
          const native = view?.native;
          if (
            native?.server_bound !== serverId &&
            serverOfChannel(client, channelId).serverId !== serverId
          ) {
            return [];
          }
          return [
            {
              channelId,
              list: native?.seat_list ?? null,
              seats: view?.seats ?? null,
              told: told?.channels.get(channelId),
            },
          ];
        });
      },
      members: (serverId) => {
        // Read for the tracking
        this.#ptMemberReads.get(serverId);
        return this.#ptMembers.of(serverId);
      },
      readMembers: (serverId) => this.#readMembers(serverId),
      readAgain: (channelIds) => manager.readInTurn(channelIds),
      unreadableSince: (serverId) => manager.unreadableSince(serverId),
      tellNative: async (serverId, channelId) => {
        if (channelId !== undefined) {
          const ids = this.#ptServerCreated.get(serverId) ?? new Set();
          this.#ptServerCreated.set(serverId, ids.add(channelId));
        }
        await this.#protectedServers().pinner.tell(serverId);
      },
      keptSeats: (held, snapshot, refused) =>
        recoverySeats(held, snapshot, client.user?.id ?? "", refused),
    };
  }

  // ---- E2EEAdapter protected hooks (stoat.js 4.1) ----

  /**
   * Plan 4.1 choke point: encrypt natively and deliver, or THROW. The body
   * carries only the text, reply ids, a 0/1 flags value and (S3) the native
   * local ids of files already uploaded for this channel; every other
   * non-empty field is refused (`ProtectedFieldRefusedClient`, D9b), never
   * stripped. Files alone are a message. Every rejection is ONE `ProtectedSendError` whose `failure`
   * is the cause (W4b audit M2); `.message` is never display copy.
   */
  async handleProtectedSend(
    channel: Channel,
    data: E2EEDataMessageSend,
    idempotencyKey: string,
  ): Promise<Message> {
    try {
      this.#protectedEnsureManager();
      const manager = this.#ptManager;
      if (!manager || !this.protectedTextCapable()) {
        throw new ProtectedChannelUnavailable();
      }
      const record = data as Record<string, unknown>;
      for (const [field, value] of Object.entries(record)) {
        if (
          field === "content" ||
          field === "replies" ||
          field === "flags" ||
          field === "protectedFiles"
        ) {
          continue;
        }
        if (value === undefined || value === null) continue;
        if (Array.isArray(value) && value.length === 0) continue;
        throw new ProtectedFieldRefusedClient(
          field as ConstructorParameters<typeof ProtectedFieldRefusedClient>[0],
        );
      }
      const text = typeof data.content === "string" ? data.content : "";
      // S3: a send already stored under this key is re-sent as stored (its
      // bytes and blob ids), so it needs neither text nor files here.
      const stored = this.#protectedSendStored(channel.id, idempotencyKey);
      const files = this.#protectedSendFiles(
        channel.id,
        record.protectedFiles,
        stored,
      );
      if (!text.trim() && files === null && !stored) {
        throw { source: "client", reason: "empty_message" };
      }
      const flags = data.flags ?? 0;
      if (flags !== 0 && flags !== 1) {
        throw { source: "client", reason: "invalid_flags" };
      }
      // Reply ids travel inside the ciphertext. The native encrypt takes ids
      // only (`e2ee_text_encrypt.replies: string[]`), so a reply's `mention`
      // flag cannot be carried yet; it is validated here, not dropped
      // silently by a malformed shape.
      const replies: string[] = [];
      for (const reply of data.replies ?? []) {
        const r = reply as { id?: unknown; mention?: unknown } | null;
        if (
          typeof r?.id !== "string" ||
          (r.mention !== undefined && typeof r.mention !== "boolean")
        ) {
          throw { source: "client", reason: "invalid_reply" };
        }
        replies.push(r.id);
      }
      const sender =
        files === null ? manager : this.#protectedFilesManager(manager);
      const out = await this.#protectedSending(
        channel.id,
        idempotencyKey,
        (signal) =>
          sender.send(
            channel.id,
            text,
            replies,
            flags === 1,
            idempotencyKey,
            files ?? undefined,
            { signal },
          ),
      );
      if (files !== null) this.#ptFiles.forget(files.localIds);
      const message = this.#client.messages.getOrCreate(
        out.messageId,
        out.raw as Parameters<Client["messages"]["getOrCreate"]>[1],
        true,
      );
      channel.noteOwnMessage(out.messageId);
      return message;
    } catch (error) {
      throw toProtectedSendError(error);
    }
  }

  /** Run one send under a signal `cancelProtectedSend` can fire. */
  async #protectedSending<T>(
    channelId: string,
    idempotencyKey: string,
    send: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const key = `${channelId}/${idempotencyKey}`;
    const stop = new AbortController();
    this.#ptSends.set(key, stop);
    try {
      return await send(stop.signal);
    } finally {
      // a newer send under the same key keeps its own
      if (this.#ptSends.get(key) === stop) this.#ptSends.delete(key);
    }
  }

  /**
   * Stop the running send of `idempotencyKey` before its next encrypt, upload
   * or POST (the flow decides what that leaves). Never throws; nothing
   * happens when none runs.
   */
  cancelProtectedSend(channelId: string, idempotencyKey: string): void {
    this.#ptSends.get(`${channelId}/${idempotencyKey}`)?.abort();
  }

  /** S3: whether a send is stored under `key` (an earlier, unsettled try). */
  #protectedSendStored(channelId: string, key: string): boolean {
    const userId = this.#client.user?.id;
    if (!userId) return false;
    try {
      const stored = globalThis.localStorage.getItem(
        sendStoreKey(userId, channelId, key),
      );
      return stored !== null;
    } catch {
      return false;
    }
  }

  /**
   * S3: a send's files, all uploaded and attached for this channel, or null
   * for none. A file this session does not know refuses the send, unless the
   * send is stored. Then the lists are empty: the flow re-sends the stored
   * bytes with their stored blob ids, or refuses; it never encrypts the text
   * without its files.
   */
  #protectedSendFiles(
    channelId: string,
    protectedFiles: unknown,
    stored: boolean,
  ): ProtectedSendFiles | null {
    const result = this.#ptFiles.sendFiles(channelId, protectedFiles);
    if (result.ok) return result.files;
    if (stored && result.reason !== "invalid_files") {
      return { localIds: [], blobIds: [] };
    }
    throw { source: "client", reason: result.reason };
  }

  /** The manager, if its send carries files; refused otherwise. */
  #protectedFilesManager(
    manager: ProtectedTextManagerApi,
  ): ProtectedTextManagerApi {
    const files = filesManagerOf(manager);
    if (!files) throw { source: "client", reason: "not_implemented" };
    return files;
  }

  onProtectedMessage(message: Message): void {
    const row = this.#protectedRow(message);
    if (this.#protectedHoldRequests()) {
      this.#protectedEnqueue([row], true);
      return;
    }
    this.#ptManager?.onMessage(row, true);
  }

  decryptProtectedHistory(channel: Channel, messages: Message[]): void {
    const rows = messages.map((message) => this.#protectedRow(message));
    if (this.#protectedHoldRequests()) {
      // The manager skips rows of another channel; so does the hold.
      this.#protectedEnqueue(
        rows.filter((row) => row.channelId === channel.id),
        false,
      );
      return;
    }
    this.#ptManager?.decryptHistory(channel.id, rows);
  }

  /**
   * W4c#2: hold decrypt requests while no manager exists on a window that
   * is (or can become) capable, i.e. the Tauri main window before sign-out.
   * Anywhere else nothing is held and the old pending entries go.
   */
  #protectedHoldRequests(): boolean {
    if (!this.#protectedStructural() || this.#ptSignedOut) {
      this.#ptPending.clear();
      return false;
    }
    return this.#ptManager === null;
  }

  /**
   * Add requests to `#ptPending`, deduped by message id: a live request
   * replaces a held history one (and takes its arrival slot), anything else
   * keeps the entry already held. Past `#ptPendingMax` the oldest go, logged
   * by id only (D16).
   */
  #protectedEnqueue(rows: ProtectedMessageRow[], live: boolean): void {
    for (const row of rows) {
      const held = this.#ptPending.get(row.id);
      if (held && (held.live || !live)) continue;
      this.#ptPending.delete(row.id);
      this.#ptPending.set(row.id, { row, live });
    }
    const dropped: string[] = [];
    while (this.#ptPending.size > this.#ptPendingMax) {
      const oldest = this.#ptPending.keys().next().value;
      if (oldest === undefined) break;
      this.#ptPending.delete(oldest);
      dropped.push(oldest);
    }
    if (dropped.length > 0) {
      console.warn("[protected] held decrypt requests dropped (queue full)", {
        count: dropped.length,
        messageIds: dropped.slice(0, 20),
      });
    }
  }

  /**
   * W4c#2: once `manager.start()` settled, hand it every held request in
   * arrival order (consecutive history rows of one channel as one batch, so
   * they decrypt one after another). A manager that was disposed or replaced
   * meanwhile gets nothing: dispose cleared the queue, and a newer manager
   * replays after its own start.
   */
  #protectedReplayPending(manager: ProtectedTextManager): void {
    if (this.#ptManager !== manager) return;
    const held = [...this.#ptPending.values()];
    this.#ptPending.clear();
    let batch: ProtectedMessageRow[] = [];
    const flush = () => {
      if (batch.length > 0) manager.decryptHistory(batch[0].channelId, batch);
      batch = [];
    };
    try {
      for (const { row, live } of held) {
        if (live) {
          flush();
          manager.onMessage(row, true);
        } else {
          if (batch.length > 0 && batch[0].channelId !== row.channelId) {
            flush();
          }
          batch.push(row);
        }
      }
      flush();
    } catch (error) {
      console.error("[protected] held request replay failed", errorName(error));
    }
  }

  onProtectedFlagStripped(channelId: string): void {
    void this.#protectedIndex(channelId).then((indexed) => {
      if (!indexed) return;
      if (!this.#ptManager) {
        // F4: after a dark boot; a build hands it (and its strip) over.
        this.#protectedBootManager();
        return;
      }
      if (this.#ptForwarded.has(channelId)) {
        this.#ptStripped.add(channelId);
        this.#ptManager?.flagStripped(channelId);
      } else {
        this.#protectedForward(channelId);
      }
    });
  }

  /**
   * Fires on every Ready per protected channel; deduped per manager, except
   * that a channel whose strip the manager holds (W4d F#3) is handed over
   * again once the SDK latch is clear, so the manager clears its latch and
   * re-seeds. Both hooks wait on the same per-channel index promise, so their
   * callbacks run in event order; a strip that arrived after this
   * re-protect is already visible on the SDK latch and keeps the strip.
   */
  onChannelProtected(channelId: string): void {
    void this.#protectedIndex(channelId).then((indexed) => {
      if (!indexed) return;
      if (!this.#ptManager) {
        // F4: protected or pinned after a dark boot; a build hands it over.
        this.#protectedBootManager();
        return;
      }
      const manager = this.#ptManager;
      if (
        manager &&
        this.#ptStripped.has(channelId) &&
        !this.#client.isProtectedFlagStripped(channelId)
      ) {
        this.#ptStripped.delete(channelId);
        manager.channelProtected(channelId);
        return;
      }
      this.#protectedForward(channelId);
    });
  }

  // ---- ProtectedUiApi (plan 4.3) ----

  /**
   * Channel open (D8): the manager refreshes seats, text group and native
   * state now and every 60 s until close. The raw `GET /channels/:id` and
   * its `applyProtectedFlag(id, raw.protected, true)` belong to the open
   * lifecycle hook (B6), which runs it at open and every 60 s. Remembered:
   * a manager built later opens every channel still open. Never throws, and
   * a no-op beyond the bookkeeping while no manager exists.
   */
  protectedOpen(channelId: string): void {
    this.#ptOpen.add(channelId);
    this.#protectedServerOnScreen();
    this.#protectedEnsureManager();
    void this.#protectedOpen(channelId);
    this.#protectedRereadFlag();
  }

  async #protectedOpen(channelId: string): Promise<void> {
    const manager = this.#ptManager;
    if (!manager) return;
    if (!(await this.#protectedIndex(channelId))) return;
    if (this.#ptManager !== manager || !this.#ptOpen.has(channelId)) return;
    this.#protectedForward(channelId);
    try {
      await manager.open(channelId);
    } catch (error) {
      console.warn("[protected] open failed", {
        channelId,
        error: errorName(error),
      });
    }
  }

  protectedClose(channelId: string): void {
    this.#ptOpen.delete(channelId);
    this.#protectedServerOnScreen();
    this.#ptManager?.close(channelId);
  }

  /**
   * S2: one manual refresh (`ProtectedUiApi.retryNow`): straight to the
   * current manager, never `#ptOpen` (no 60 s loop). No manager = no-op.
   */
  retryNow(channelId: string): void {
    this.#ptManager?.retryNow(channelId);
  }

  /** The current manager for a UI action on an indexed channel, or throw. */
  async #protectedManagerFor(channelId: string): Promise<ProtectedTextManager> {
    this.#protectedEnsureManager();
    const manager = this.#ptManager;
    if (!manager || !this.protectedTextCapable()) {
      throw new ProtectedChannelUnavailable();
    }
    // PA#11f: the routing index holds the channel before any group op.
    if (!(await this.#protectedIndex(channelId))) {
      throw { source: "client", reason: "invalid_argument" };
    }
    this.#protectedForward(channelId);
    return manager;
  }

  async protect(
    channelId: string,
    seats: string[],
    deviceCap: number,
    opts?: { withHistory: boolean; wipe: boolean },
  ): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    // A protect with history goes to the S4 manager or is refused; it is
    // never run as a plain protect.
    if (opts?.withHistory || opts?.wipe) {
      return this.#protectedHistoryManager(manager).protect(
        channelId,
        seats,
        deviceCap,
        opts,
      );
    }
    return manager.protect(channelId, seats, deviceCap);
  }

  /**
   * The manager's S4 calls (`protect(..., opts)`, `setHistoryVisible`,
   * `wipeHistory`, `walkHistory`), or a `not_implemented` rejection for a
   * manager that does not carry them.
   */
  #protectedHistoryManager(
    manager: ProtectedTextManager,
  ): ProtectedHistoryManagerApi {
    const history = historyManagerOf(manager);
    if (!history) throw { source: "client", reason: "not_implemented" };
    return history;
  }

  async setHistoryVisible(channelId: string, visible: boolean): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return this.#protectedHistoryManager(manager).setHistoryVisible(
      channelId,
      visible,
    );
  }

  async wipeHistory(channelId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    try {
      await this.#protectedHistoryManager(manager).wipeHistory(channelId);
    } finally {
      // After the wipe, also when it throws: no translation of wiped history
      // stays cached, and one still in flight is dropped on arrival.
      purgeSensitive();
    }
  }

  walkHistory(channelId: string): void {
    historyManagerOf(this.#ptManager)?.walkHistory(channelId);
  }

  async setSeats(
    channelId: string,
    seats: string[],
    deviceCap: number,
    reason?: string,
  ): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.setSeats(channelId, seats, deviceCap, reason);
  }

  async authoritySign(
    channelId: string,
    ownerDevices: string[],
  ): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.authoritySign(channelId, ownerDevices);
  }

  /** S2-D42: same-user owner-key handover from this device (native dialog). */
  async moveOwnerKey(channelId: string, toDeviceId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.moveOwnerKey(channelId, toDeviceId);
  }

  /** S2 (design 6.3): only from this UI call, never automatic. */
  async recoverOwnership(channelId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.recoverOwnership(channelId);
  }

  /** Owner recovery or its resume; only from this UI call. */
  async recoverChannel(
    channelId: string,
    review: RecoveryReviewer,
  ): Promise<RecoveryResult> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.recoverChannel(channelId, review);
  }

  /** `ProtectedUiApi.settleStoredChange`; only from this UI call. */
  async settleStoredChange(channelId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.settleStoredChange(channelId);
  }

  /** `ProtectedUiApi.dismissRecoveryNotice`. No manager = no-op. */
  dismissRecoveryNotice(channelId: string): void {
    this.#ptManager?.dismissRecoveryNotice(channelId);
  }

  /** `ProtectedUiApi.protectedReadGroup`. No manager = no-op. */
  protectedReadGroup(channelId: string): void {
    this.#ptManager?.readGroupOnly(channelId);
  }

  /**
   * S2 F3: the stored seat publish U8 offers to discard, or null. Reads
   * the view map first so a UI memo re-runs on every view change (a
   * discard re-emits the view); null while no manager exists.
   */
  pendingSeats(channelId: string) {
    void this.protectedChannels.get(channelId);
    return this.#ptManager?.pendingSeats(channelId) ?? null;
  }

  /** S2 F3: discards only a publish the server never accepted. */
  async cancelPendingSeats(channelId: string) {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.cancelPendingSeats(channelId);
  }

  /** This device's id for comparisons (never rendered); reactive. */
  selfDeviceId(): string | null {
    return this.status.get("state")?.device_id ?? null;
  }

  /**
   * S2-D36: the view plus this account's ids, for `resecureCause`. Reads
   * the reactive view map, so a UI memo re-runs on every view change.
   */
  resecureInputs(channelId: string): ResecureInputs | null {
    const view = this.protectedChannels.get(channelId);
    const selfUserId = this.#client.user?.id;
    const selfDeviceId = this.selfDeviceId();
    if (!view || !selfUserId || !selfDeviceId) return null;
    return {
      ...view,
      resecuringSinceMs: view.resecuringSinceMs ?? null,
      selfUserId,
      selfDeviceId,
    };
  }

  async confirmOwnerChange(channelId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.confirmOwnerChange(channelId);
  }

  async recreateGroup(channelId: string): Promise<void> {
    const manager = await this.#protectedManagerFor(channelId);
    return manager.recreateGroup(channelId);
  }

  seatsSnapshot(channelId: string) {
    return this.protectedChannels.get(channelId)?.seats ?? null;
  }

  /**
   * Phase 4 R1: the ONLY way a chunked channel-file command reaches native,
   * by `#protectedAttachmentInvoke`'s rule: listed in
   * `TEXT_CHUNKED_COMMANDS`, refused unless `protectedTextCapable()`, and a
   * foreign store raises the A-1 latch. Not a `TEXT_ATTACHMENT_COMMANDS`
   * entry: that list is the S3 native table.
   */
  #protectedChunkedInvoke(
    cmd: TextChunkedCommand,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!(TEXT_CHUNKED_COMMANDS as readonly string[]).includes(cmd)) {
      return Promise.reject({ source: "client", reason: "not_allowed" });
    }
    if (!this.protectedTextCapable()) {
      return Promise.reject({ source: "client", reason: "not_capable" });
    }
    return this.#protectedChunkedDispatch(cmd, args).catch((error: unknown) => {
      if (
        (error as NativeError | null)?.type ===
        "mls_store_owned_by_another_account"
      ) {
        this.#raiseStoreOwnedByAnotherAccount();
      }
      throw error;
    });
  }

  /**
   * `#protectedChunkedInvoke`'s native call; nothing else calls it. One
   * literal arm per command; Android serves each on its own plugin method.
   */
  #protectedChunkedDispatch(
    cmd: TextChunkedCommand,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const command: TextChunkedCommand = cmd;
    switch (command) {
      case "e2ee_text_attachment_fetch_chunked":
        return this.#chunkedAndroid()
          ? this.#transport.textAttachmentFetchChunked!(args)
          : this.#invoke<unknown>("e2ee_text_attachment_fetch_chunked", args);
      case "e2ee_text_attachment_local_id":
        return this.#chunkedAndroid()
          ? this.#transport.textAttachmentLocalId!(args)
          : this.#invoke<unknown>("e2ee_text_attachment_local_id", args);
      case "e2ee_text_attachment_save_chunked":
        return this.#chunkedAndroid()
          ? this.#transport.textAttachmentSaveChunked!(args)
          : this.#invoke<unknown>("e2ee_text_attachment_save_chunked", args);
      default: {
        // Unreachable: the allow-list above already refused anything else.
        const _exhaustive: never = command;
        return Promise.reject({ source: "client", reason: "not_allowed" });
      }
    }
  }

  /** A channel file's chunked download (the queue's port). */
  async #chunkedFetchChannel(
    channelId: string,
    localId: string,
    confirmed: boolean,
  ): Promise<unknown> {
    // The file plane, as for every other channel file call
    await this.#protectedRequireFiles();
    const args = {
      channelId,
      localId,
      ...this.#chunkedAuth(),
      // As in `#chunkedFetchDm`: the app asks, the server decides
      allowDirect: true,
      confirmed,
    };
    return this.#protectedChunkedInvoke(
      "e2ee_text_attachment_fetch_chunked",
      args,
    );
  }

  /** A channel file's local id, which keys its chunked progress. */
  async #chunkedChannelLocalId(
    channelId: string,
    messageId: string,
    idx: number,
  ): Promise<unknown> {
    const args = { channelId, messageId, idx };
    return this.#protectedChunkedInvoke("e2ee_text_attachment_local_id", args);
  }

  /** Save a downloaded chunked channel file through the native picker. */
  async #chunkedSaveChannel(
    channelId: string,
    messageId: string,
    idx: number,
  ): Promise<unknown> {
    await this.#protectedRequireFiles();
    const args = { channelId, messageId, idx };
    return this.#protectedChunkedInvoke(
      "e2ee_text_attachment_save_chunked",
      args,
    );
  }

  // END protected seam
  // ================================================================

  /**
   * `POST /mls/groups` — register the epoch-0 group for a call (arbitrated).
   * `ok` ⇒ we are the creator; `conflict` ⇒ another open group already exists
   * for the channel and its id (+ the DS-asserted `channel_id`, the honest-DS
   * T-15 leg) is in the body — take the join path.
   */
  mlsCreateGroup(
    payload: MlsCreateGroupPayload,
  ): Promise<MlsHttpResult<ResponseCreateMlsGroup>> {
    return this.#apiMls("POST", "/mls/groups", payload, { arbitrated: true });
  }

  /**
   * `POST /mls/groups/<id>/join_intent` — broadcast a signed join intent;
   * members fan-out-verify and admit. 204 on success (`ok` with a `void`
   * body). `payload` is produced + T-15-guarded natively by `callJoinIntent`.
   */
  mlsJoinIntent(
    groupId: string,
    payload: MlsJoinIntentPayload,
  ): Promise<MlsHttpResult<void>> {
    return this.#apiMls("POST", `/mls/groups/${groupId}/join_intent`, payload, {
      notFoundOutcome: true,
      callFullOutcome: true,
    });
  }

  /**
   * `POST /mls/groups/<id>/commits` — submit our staged commit for the next
   * epoch (arbitrated). `ok` ⇒ Won (merge via `callCommitWon`); `conflict` ⇒
   * Lost, with the winning commit in the body to rebase onto (`callCommitLost`
   * then process). `body` is produced natively (`callAdmit` / `callHeartbeat`
   * / `callRemove`).
   */
  mlsSubmitCommit(
    groupId: string,
    body: MlsSubmitCommit,
  ): Promise<MlsHttpResult<ResponseSubmitMlsCommit>> {
    return this.#apiMls("POST", `/mls/groups/${groupId}/commits`, body, {
      arbitrated: true,
    });
  }

  /**
   * `GET /mls/groups/<id>/commits?from_epoch=` — gap refetch for a desynced
   * member (requires GROUP membership server-side). Ascending by epoch;
   * `current_epoch` lets a caught-up caller confirm it is current. `groupId`
   * is 64 lowercase hex chars, so it needs no URL encoding. `signal`, when
   * given, replaces the active call's disposal signal (the resume prefetch
   * runs before its session exists).
   */
  mlsFetchCommits(
    groupId: string,
    fromEpoch: number,
    signal?: AbortSignal,
  ): Promise<MlsHttpResult<ResponseFetchMlsCommits>> {
    return this.#apiMls(
      "GET",
      `/mls/groups/${groupId}/commits?from_epoch=${fromEpoch}`,
      undefined,
      { transport: { signal } },
    );
  }

  /**
   * `GET /mls/channels/<id>/open_group` — the pre-join / in-call probe (6.5,
   * FE-7): does the channel have an open MLS group (i.e. is the call E2EE)?
   * Returns the group summary, or null on 404 (no open group) and on a 400
   * `FeatureDisabled` (media E2EE off). Anything else THROWS, as `#apiMls`
   * does: any other non-2xx, a 429 past its bound, the request deadline, an
   * abort, a network error. The resume prefetch counts a throw as a failed
   * prefetch and deletes its candidate (unless its signal was aborted: then
   * nothing is deleted and a claim is handed back). `channelId` is a ULID,
   * so no URL encoding is needed. `signal`, when given, replaces the active
   * call's disposal signal (the resume prefetch runs before its session
   * exists).
   */
  async mlsOpenGroup(
    channelId: string,
    signal?: AbortSignal,
  ): Promise<{ group_id: string; member_count: number } | null> {
    const res = await this.#apiMls<{
      group_id: string;
      member_count: number;
    }>("GET", `/mls/channels/${channelId}/open_group`, undefined, {
      notFoundOutcome: true,
      transport: { signal },
    });
    return res.kind === "ok" ? res.body : null;
  }

  /**
   * Whether this shell can actually RECEIVE native call-key pushes — a
   * SYNCHRONOUS capability probe (slice 6.4 step 7, audit H3/NEW-4). It is the
   * exact precondition `onCallKeysChanged` checks before subscribing
   * (`!!window.__TAURI__?.event`); kept here, next to it, so that when 6.7 adds
   * the Android Capacitor key-push channel BOTH update together.
   *
   * The RTC layer folds this into `e2eeCapable` at Room-construction time. A
   * shell that is `nativeE2EEAvailable()` but CANNOT receive key pushes (an
   * iOS build or device that fails `iosMediaE2EEReady`; Android before its
   * 6.7a `callKeysChanged`) must be built WITHOUT the LiveKit `e2ee` option —
   * never an E2EE-capable Room whose first-key install can never arrive, which would leave the
   * pause-publish window permanently open and publish plaintext to the SFU
   * while believing it is encrypted (invariant 1). Fail CLOSED: no key-push
   * channel ⇒ treat as a non-E2EE shell (the loud non-enrolled path).
   *
   * MUST stay synchronous: `e2eeCapable` and the `e2ee:` option are decided
   * synchronously at Room construction, whereas `onCallKeysChanged` is awaited
   * later — gating on its (always-truthy) return would decide too late.
   *
   * The per-shell answer lives behind the transport seam (`keyPushAvailable`):
   * Tauri gates on `window.__TAURI__.event`; the Capacitor Android shell
   * returns true (its `callKeysChanged` channel landed in 6.7a). Both update
   * together there, as the 6.4 H3/NEW-4 note anticipated. The Capacitor iOS
   * shell returns true only when `iosMediaE2EEReady` holds (plan D6 + D8: the
   * build's caps flag, the E2ee plugin, `RTCRtpScriptTransform` and a passed
   * worker probe), and false on any missing term.
   */
  nativeKeyPushAvailable(): boolean {
    return this.#transport.keyPushAvailable();
  }

  /**
   * Whether this shell could carry encrypted calls: it can receive native
   * call-key pushes AND its media path is audited (`e2eePlatform.ts`). The
   * ONE predicate for that question (plan D7, audit MINOR 17):
   * `shellSupported` in rtc/state.tsx and `#prepublishMlsKeyPackages` both
   * use it. On iOS it is `iosMediaE2EEReady` (see
   * `CapacitorTransport.keyPushAvailable`).
   */
  mediaE2EEPlatformSupported(): boolean {
    return mediaE2EEPlatformSupported(this.nativeKeyPushAvailable());
  }

  /**
   * Subscribe to native epoch-change pushes (desktop `e2ee:call-keys-changed`
   * / Android `callKeysChanged`). On every local epoch advance the RTC layer
   * re-invokes `callFrameKeys` and feeds `MlsKeyProvider` (plan §3.5). The
   * carrier is per-shell (Tauri event bus vs Capacitor plugin listener),
   * resolved behind the transport seam. Returns an unsubscribe fn.
   */
  async onCallKeysChanged(
    callback: (event: { group_id: string; epoch: number }) => void,
  ): Promise<() => void> {
    return this.#transport.subscribeKeysChanged(callback);
  }
}
