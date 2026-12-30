/**
 * Protected channel copy (W4 lane C0).
 *
 * Every W4 user-facing string lives here, so UI lanes never mint their own
 * msgids. Each kind union from `protectedShield.ts` / `protectedTextTypes.ts`
 * is mapped exhaustively (`const _exhaustive: never`): a new kind fails tsc
 * here until it has copy.
 *
 * Strings use `t` from `@lingui/core/macro`, the precedent for non-component
 * code (`rtc/state.tsx`; see the `corePackage` note in `lingui.config.ts`),
 * so these plain functions work from workers, toasts and classes as well as
 * from JSX. Call them when rendering, never at module scope: the macro reads
 * the active locale at call time. Solid does not track it, so a locale switch
 * shows on the caller's next render.
 *
 * Copy follows the design 9.2 suggestions where one exists. Naming rule:
 * never "Protected" alone as a noun, always "Protected channel(s)". The only
 * values interpolated are display names, channel names and session names
 * (all from the caller) and counts; never ids, key material or message text.
 *
 * The macro cannot run outside the build. `protectedCopy.test.ts` loads this
 * file with a stand-in `t` (a module hook) and checks the decisions made
 * here (which copy a failure gets, which values fill it), not the catalog.
 * The error and state mapping it renders is spec'd in `protectedShield.test.ts`.
 */
import { t } from "@lingui/core/macro";

import {
  E2EE_CHUNKED_THRESHOLD,
  E2EE_STREAMED_CEILING,
} from "../common/lib/e2eeSizes.ts";
import { humanFileSize } from "../ui/components/utils/files/humanFileSize.ts";

import { toastSessionName } from "./e2eeDeviceToast.ts";
import { changedInWindow } from "./protectedServerPolicy.ts";

import type {
  CanAttachResult,
  ProtectedAttachRefusal,
  ProtectedFileState,
} from "./protectedAttachmentPolicy";
import type {
  AUDIT_LOG_REASON_MAX_CHARS,
  BAN_REASON_MAX_CHARS,
  RemovalReasonProblem,
} from "./protectedRemovalReasonPolicy";
import type { RecoveryShared } from "./protectedRecoveryLabels";
import type {
  ProtectedErrorUi,
  ProtectedNoticeKind,
  ProtectedShieldState,
} from "./protectedShield";
import type {
  HistoryStop,
  OwnerNoticeKind,
  OwnerPinStatus,
  PreHistorySetting,
  ProtectedMarkerKind,
  ProtectedToastKind,
  RecoveryLowerThan,
  RecoveryNotice,
  RecoveryResult,
  TimelineMarker,
  TransferError,
  TransferFailReason,
  TransferPauseReason,
} from "./protectedTextTypes";

// ---------------------------------------------------------------------------
// Shared strings (one msgid each, reused by several exports below)
// ---------------------------------------------------------------------------

/** "Protected channel": shield label, pill, settings tab and page title. */
function protectedChannelCopy(): string {
  return t`Protected channel`;
}

/** Seat usage line: the settings page and the pill panel. */
function seatsUsedCopy(used: number, cap: number): string {
  return t`Seats used: ${used} of ${cap}`;
}

/** A message was refused in a Protected server that didn't say why yet. */
export function serverTakesNoneCopy(): string {
  return t`This server doesn't take messages right now.`;
}

/** Design 9.2 catch-all, also the generic `unverified` notice. */
function verifyChannelFailedCopy(): string {
  return t`Something went wrong verifying this channel.`;
}

/** Marker `error`, also the marker fallback. */
function verifyMessageFailedCopy(): string {
  return t`Something went wrong verifying this message.`;
}

/**
 * Marker `sent_before_join`, also the history floor of a walk that stopped
 * `missing` or `genesis` (S4, design 9.2).
 */
function sentBeforeJoinCopy(): string {
  return t`Sent before this device joined.`;
}

/** `messageCopy.senderNotVerified`, also row note `sender_unverified`. */
function senderNotVerifiedCopy(): string {
  return t`The sender's device isn't verified on this device yet.`;
}

/** Label `unverified`, also the label fallback. */
function unverifiedLabelCopy(): string {
  return t({
    message: "Verification failed",
    comment: "Protected channel state",
  });
}

/** Owner pin `unpinned`, also the owner-pin fallback. */
function ownerPinUnverifiedCopy(): string {
  return t`The owner's device isn't verified on this device yet.`;
}

/** Notices `channel_full` and S2 `capacity_group_full` (design 9.2). */
function channelFullCopy(): string {
  return t`This protected channel is full.`;
}

/**
 * A seat publish is unresolved (D7): the settings page line and the S2
 * `publish_in_flight` client refusal.
 */
function publishInFlightCopy(): string {
  return t`Saving the member list. You can make more changes when this finishes.`;
}

// S3 channel files: one function per string that has two callers.

/** `flag_off` refusal, also the composer's D9d/D9e refusal. */
function filesRefusedCopy(): string {
  return t`Files can't be sent in protected channels yet.`;
}

/** Grey: refusal `capability_missing`, notice `files_not_on_device`. */
function filesNotOnDeviceCopy(): string {
  return t`Files aren't available on this device yet.`;
}

/** Notice `file_empty`, refusal `empty` (the catalog's existing msgid). */
function fileEmptyCopy(): string {
  return t`This file is empty.`;
}

/** More files than one message may carry. */
function filesTooManyCopy(max: number): string {
  return max === 1
    ? t`You can send 1 file in one message here.`
    : t`You can send up to ${max} files in one message here.`;
}

/** A file over a limit in bytes; null (unknown) names no number. */
function fileTooLargeCopy(maxBytes: number | null): string {
  if (maxBytes === null || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return t`This file is too large.`;
  }
  const limit = humanFileSize(maxBytes);
  return t`This file is too large. The limit is ${limit}.`;
}

/**
 * Notice and refusal `storage_full` (409 `ProtectedStorageFull`).
 * `sharedPool`: the channel is in a Protected server, where all channels
 * share one storage.
 */
function storageFullCopy(sharedPool?: boolean): string {
  if (sharedPool === true) {
    return t`The file storage here is full. All channels of this server share it.`;
  }
  return t`This channel's file storage is full.`;
}

/** Notice and refusal `share_full` (409 `ProtectedStorageShareFull`). */
function storageShareFullCopy(sharedPool?: boolean): string {
  if (sharedPool === true) {
    return t`You've used your share of the file storage here.`;
  }
  return t`You've used your share of this channel's file storage.`;
}

/** Notice and file state `downloads_frozen` (7.7.8). */
function downloadsFrozenCopy(): string {
  return t`Downloads are paused while this channel is frozen.`;
}

/** Notice `uploads_frozen`, refusal `frozen`. */
function uploadsFrozenCopy(): string {
  return t`Files can't be sent while this channel is frozen.`;
}

/** Notice `file_limit_today`, file state `limited`. */
function fileLimitCopy(): string {
  return t`Today's download limit for this file is reached. Try again tomorrow.`;
}

/** Notice `file_load_failed`, file state `failed`. */
function fileLoadFailedCopy(): string {
  return t`This file couldn't be loaded.`;
}

/** File state `too_large`, also the transfer failure `too_large`. */
function fileTooLargeForVersionCopy(): string {
  return t`This file is too large for this version of Sloga.`;
}

/** Notice `files_unavailable`, also the fail-closed refusal. */
function filesUnavailableCopy(): string {
  return t`Files in protected channels are unavailable right now.`;
}

/** A caller-supplied name, trimmed; null when absent or blank. */
function displayName(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const s = name.trim();
  return s.length === 0 ? null : s;
}

/** `text` with a direction of its own, so it can't reorder its sentence. */
export function isolated(text: string): string {
  return `\u2068${text}\u2069`;
}

/**
 * Session names of this account's devices for a sentence, null for one
 * without a name. Whoever signed in chose the name: hidden characters are
 * dropped and each name is isolated. Names that read the same are numbered,
 * so two devices never look like one.
 */
function deviceNames(
  names: readonly (string | null | undefined)[],
): (string | null)[] {
  const shown = names.map(toastSessionName);
  const seen = new Map<string, number>();
  return shown.map((name) => {
    if (name === null) return null;
    if (shown.filter((other) => other === name).length === 1) {
      return isolated(name);
    }
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return `${isolated(name)} (${n})`;
  });
}

/** `deviceNames` for one device. */
function deviceName(name: string | null | undefined): string | null {
  return deviceNames([name])[0];
}

/**
 * S2 alert `owner_device_dropped` (the `dropped_this_device` owner alert or
 * notice). `channelName` is the channel's display name, never its id.
 */
function ownerDeviceDroppedCopy(channelName: string | null): string {
  const channel = displayName(channelName);
  return channel === null
    ? t`This device can no longer sign this channel's member list. If you didn't do this, secure your account.`
    : t`This device can no longer sign #${channel}'s member list. If you didn't do this, secure your account.`;
}

// ---------------------------------------------------------------------------
// Channel notices (design 9.2, plan D17; `ProtectedNoticeKind` from A2)
// ---------------------------------------------------------------------------

/** Most display names a removed-users line lists inline. */
export const REMOVED_NAMES_LISTED_MAX = 5;

// `seat_list_names_removed_users` (W2 C1): the signed list still names users
// whose seat is no longer active. The refusal doesn't say why the seat went
// (server_removal, access_lost, device_never_joined; owner_unseat too, should
// a stale list name one), so the copy says only what holds for every release
// cause: they no longer have a seat. Never "removed from this server".

/**
 * The owner page's note over those users (`SeatList`, via `noticeCopy`).
 * Nothing failed: the page leaves them off every list it submits.
 */
function removedUsersNoteCopy(): string {
  return t`Some members no longer have a seat. They'll be left off the next seat list you save.`;
}

/**
 * A seat list PUT refused `SeatListNamesRemovedUsers`: nothing was saved
 * (also `errors.ts`).
 */
function removedUsersRefusedCopy(): string {
  return t`The seat list wasn't saved because it includes members who no longer have a seat.`;
}

/**
 * The refusal, naming the users only when the caller resolved every one of
 * them (a partial list would read as the whole) and there are few enough
 * to show (`namedList`); otherwise the generic refusal.
 */
function removedUsersRefusedNamedCopy(names: readonly string[] | null): string {
  const list = namedList(names);
  if (list === null) return removedUsersRefusedCopy();
  return t`The seat list wasn't saved because it includes members who no longer have a seat: ${list}`;
}

/**
 * FXP F-L6: the poisoned-group notice on a device holding no group of the
 * channel (`ctx.signingDevice === "no_group"`, signer or not): native
 * refused the group it was invited to (a leaf failed its checks, or a
 * Welcome or join step was refused), so it holds none and reads nothing.
 * It promises no retry and no owner action: a rejoin is paced and needs
 * the refused device gone, and none may ever come.
 */
function noGroupRefusedCopy(): string {
  return t`This channel's protected group failed a security check on this device, so this device hasn't joined it and can't read new messages here.`;
}

/**
 * Notice text for a channel-level kind. `max` is `ProtectedErrorUi.max`
 * (seat or device cap, bytes on `file_too_large`, seconds on
 * `files_retry_later` and `downloads_used_up`); null or absent falls back to
 * copy without a count.
 * `_names` is ignored by every kind: the refusal that names users is
 * `errorUiCopy`'s, and the slot stays so positional callers keep
 * `channelName`. `channelName`: the channel's display name for
 * `capacity_device_cap` and `owner_device_dropped` (never its id); null or
 * blank reads "this channel". `ctx.signingDevice` (FXT2): this device signs
 * the channel's member list, so a poisoned group (`invalid_change`,
 * `replayed_change`) re-secures here on its own; absent or false is any
 * other device (the owner has to act). FXP F-L6: `"no_group"` is any device
 * holding no group (its own join was refused): it is never told to wait for
 * the owner, nor that it re-secures (`noGroupRefusedCopy`). `ctx.ownerUser`:
 * this account owns the channel, so `signer_gone` and `owner_device_lost` are
 * about one of its own devices; absent or false reads a line that holds for
 * anyone.
 * `ctx.signerUnlisted` (`signerUnlisted` in protectedResecurePolicy): a
 * fresh device list lacks that device, which only then is said.
 * `ctx.sharedPool`: the channel is in a Protected server (one storage and one
 * number of seats for all).
 */
export function noticeCopy(
  kind: ProtectedNoticeKind,
  max: number | null = null,
  _names: readonly string[] | null = null,
  channelName: string | null = null,
  ctx: {
    signingDevice?: boolean | "no_group";
    ownerUser?: boolean;
    signerUnlisted?: boolean;
    sharedPool?: boolean;
  } = {},
): string {
  // Nobody tops up a channel of a Protected server
  if (kind === "tank_frozen" && ctx.sharedPool === true) {
    return serverTakesNoneCopy();
  }
  switch (kind) {
    // shield states
    case "resecuring":
      return t`Re-securing this channel…`;
    // This device's own recovery of the channel is not finished.
    case "recovering":
      return recoveryCopy.running();
    case "not_seated":
      return t`You don't have a seat in this protected channel. Ask the owner for a seat.`;
    case "not_available":
      return t`Protected channels aren't available here yet. They work in the main window of the Sloga app for Windows, Linux and Android.`;
    case "enable_e2ee":
      return t`Turn on end-to-end encryption on this device to use Protected channels.`;
    case "unverified":
      return verifyChannelFailedCopy();
    // S2 shield causes (D35, OR-4, 6d)
    case "capacity_device_cap": {
      const channel = displayName(channelName);
      return channel === null
        ? t`This device can't open this channel yet.`
        : t`This device can't open #${channel} yet.`;
    }
    case "capacity_group_full":
      return channelFullCopy();
    case "client_outdated":
      return t`Update Sloga to use this protected channel.`;
    case "waiting_for_member":
      return t`Waiting for a member to come online…`;
    // S2 owner signing device (9.2, OR-10)
    case "owner_device_lost":
      // Also where none of the owner's other devices may manage it yet
      return ctx.ownerUser === true
        ? t`The device you last approved this channel on was signed out. Messages are paused until another of your devices takes over.`
        : t`The device the owner last approved this channel on was signed out. Messages are paused until another of the owner's devices takes over.`;
    case "owner_account_unavailable":
      return t`The owner's account is unavailable. Messages are paused.`;
    // The device that signed the member list is said to be gone. What the
    // owner's device list shows is all this device knows, so it never says
    // who signed it out.
    case "signer_gone":
      if (ctx.ownerUser !== true) {
        return t`Messages are paused until the owner restores this channel.`;
      }
      return ctx.signerUnlisted === true
        ? t`The device that managed this channel is no longer in your device list. Messages are paused.`
        : t`Sloga can't confirm the device that managed this channel. Messages are paused.`;
    case "owner_device_dropped":
      return ownerDeviceDroppedCopy(channelName);
    case "owner_changed_unlisted":
      return t`Your other device isn't on this channel's list of signing devices, so it can't take over. Sign from a listed device to add it.`;
    case "revoked_owner_devices":
      return t`A device that could sign this channel's member list was signed out or changed its key. Re-sign your signing devices.`;
    // specific `unverified` causes
    case "flag_stripped":
      return t`The server stopped marking this channel as protected. This device still treats it as a protected channel and won't send unencrypted messages here.`;
    case "seat_list_failed":
      return t`This channel's member list failed verification.`;
    case "off_list_member":
      return t`Someone in this channel isn't on the owner's member list.`;
    // F-L13 / FXT2: the poisoned-group state (shield step 3). Only the
    // device that signs the member list makes the successor group, and
    // automatically only when the group failed on THAT device (D21). On it
    // (`ctx.signingDevice`) the old re-securing line is true; anywhere else
    // nothing re-secures on its own: the owner has to re-create the group.
    // An operation refusal with these kinds reads `errorUiCopy`'s line.
    // FXP F-L6: a device holding no group has no owner to wait for and
    // nothing re-secures: it reads that the group failed its check.
    case "invalid_change":
      if (ctx.signingDevice === "no_group") return noGroupRefusedCopy();
      return ctx.signingDevice === true
        ? t`A member made an invalid change to this channel. Re-securing with a new group…`
        : t`A member made an invalid change to this channel, so this device can't read new messages here. The channel owner has to re-create the protected group from their device; that doesn't happen automatically.`;
    case "replayed_change":
      if (ctx.signingDevice === "no_group") return noGroupRefusedCopy();
      return ctx.signingDevice === true
        ? t`This channel received a replayed membership change. Re-securing with a new group…`
        : t`This channel received a replayed membership change, so this device can't read new messages here. The channel owner has to re-create the protected group from their device; that doesn't happen automatically.`;
    case "security_check_failed":
      return t`This channel's security check failed.`;
    case "owner_changed_review":
      return t`The owner of this channel is now signing from a different device.`;
    case "owner_changed_locked":
      return t`This channel's member list is now signed by a different person. This is not allowed and the channel has been locked.`;
    case "join_stalled":
      return t`This device couldn't finish joining this protected channel. Try opening the channel again later.`;
    // S5b Prot tank (contracts 16.4)
    case "tank_grace":
      return t`Grace period: new members can't be added until it's topped up.`;
    case "tank_frozen":
      return t`Frozen: top it up to send messages again.`;
    case "tank_deleted":
      return t`Deleted from Sloga's servers.`;
    // flows
    case "channel_full":
      return channelFullCopy();
    case "seat_cap_reached":
      // The number is the whole server's, and some of it can still be free
      if (ctx.sharedPool === true) {
        return t`There aren't enough free seats in this server for this change. Unselect someone. Seats that were given up or taken away can count for 14 days more.`;
      }
      return max === null
        ? t`All seats are in use. Released seats count for 14 days.`
        : t`All ${max} seats are in use. Released seats count for 14 days.`;
    case "device_cap_reached":
      return max === null
        ? t`This member already has the maximum number of devices in this channel.`
        : t`This member already has ${max} devices in this channel.`;
    case "not_owner":
      return t`Only the channel owner's device can change seats.`;
    case "seat_list_behind":
      return t`The member list changed since you last loaded it. Reloading…`;
    case "seat_list_names_removed_users":
      // The note; a refused save reads `errorUiCopy`'s refusal instead.
      return removedUsersNoteCopy();
    case "protect_failed":
      return t`This channel couldn't be protected.`;
    case "channel_protected":
      return t`Not available in protected channels.`;
    case "ownership_transfer_blocked":
      return t`Ownership can't be transferred while this server has protected channels.`;
    case "encryption_unavailable":
      return t`Encrypted messaging is unavailable right now.`;
    case "protected_channels_unavailable":
      return t`Protected channels are unavailable right now.`;
    case "send_refused":
      return t`This message couldn't be sent securely.`;
    case "maybe_unsent":
      return t`A message may not have been sent.`;
    case "network_error":
      return t`Couldn't reach the server. Check your connection and try again.`;
    // S2 flows
    case "removal_reason_required":
      return t`This member is protected from removal without a reason. Add a reason to continue.`;
    case "resecured_too_often":
      // OR-21: an owner-op InSlowmode (sent on the successor create).
      return t`This channel was re-secured too many times today. Try again later.`;
    case "handover_target_not_joined":
      // S2-D42: native `handover_target_invalid` on "Move ownership key".
      return t`That device hasn't joined this channel yet. Open the channel on it, then try again.`;
    // S2 client failure reasons (audit LOW-3); `client_outdated` is above.
    case "recovery_unavailable":
      // `recoverOwnership` preconditions: no lost signing device of this
      // user, this is that device, or no member list held here.
      return t`Ownership can't be recovered on this device right now.`;
    case "recovery_refused":
      // Native refused the list it would start from; nothing was signed.
      return t`This channel can't be restored on this device. Its member list didn't pass a security check.`;
    case "publish_in_flight":
      return publishInFlightCopy();
    case "history_hide_pending":
      return t`Sloga is still finishing hiding older messages. Try again in a moment.`;
    case "invalid_reason":
      // `setSeats`: the removal reason failed the header check.
      return t`This reason can't be used. Check it and try again.`;
    case "create_predecessor_unknown":
      // D21 re-run of an unaccepted create: the group it replaces is gone.
      return t`This channel's group couldn't be re-created right now. Try again later.`;
    // S3 channel files (7.7.14)
    case "files_send_failed":
      return t`These files couldn't be sent. Try again.`;
    case "files_too_long":
      return t`This message is too long to send with these files. Shorten it or remove a file.`;
    case "files_unavailable":
      return filesUnavailableCopy();
    case "files_not_on_device":
      return filesNotOnDeviceCopy();
    case "files_too_many":
      return max === null
        ? t`This message has too many files. Remove some and try again.`
        : filesTooManyCopy(max);
    case "files_not_permitted":
      return t`You don't have permission to send files in this channel.`;
    case "files_retry_later":
      return retryAfterCopy(max);
    case "downloads_used_up":
      return downloadsUsedUpCopy(max);
    case "storage_full":
      return storageFullCopy(ctx.sharedPool);
    case "storage_share_full":
      return storageShareFullCopy(ctx.sharedPool);
    case "file_too_large":
      return fileTooLargeCopy(max);
    case "file_empty":
      return fileEmptyCopy();
    case "upload_stopped":
      return t`Upload stopped.`;
    case "uploads_frozen":
      return uploadsFrozenCopy();
    case "downloads_frozen":
      return downloadsFrozenCopy();
    case "file_unavailable":
      // The server's own 404 to a fetch that was allowed to ask.
      return t`Sloga's servers no longer have this file.`;
    case "file_limit_today":
      return fileLimitCopy();
    case "file_load_failed":
      return fileLoadFailedCopy();
    default: {
      const _exhaustive: never = kind;
      return verifyChannelFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Owner-device notices (S2, design 4.4.1 rule 9; OR-9)
// ---------------------------------------------------------------------------

/**
 * An `OwnerDeviceNotice` (view `ownerNotice`) or native `owner_alert`,
 * resolved by the caller into display values. The copy layer never takes
 * the notice itself: its `device_id` and `seated` are ids. The caller maps
 * `device_id` to that device's session name from the own device listing
 * (null when unknown or unnamed: the copy says "another device") and
 * `seated` to display names (null unless every user resolved: the copy
 * says "new members"). `channel` is the channel's display name.
 */
export type OwnerNoticeDisplay =
  | { kind: "dropped_this_device"; channel: string | null }
  | { kind: "changed_by_other"; device: string | null }
  | {
      kind: "seated_by_other";
      device: string | null;
      names: readonly string[] | null;
    };

type OwnerNoticeDisplayKey = OwnerNoticeDisplay extends infer D
  ? D extends unknown
    ? keyof D
    : never
  : never;

// Compile-time pins: every native kind has a display shape, and no display
// shape carries an id field (`device_id`, `seated`, `user_id`).
const _ownerKindsCovered: [
  Exclude<OwnerNoticeKind, OwnerNoticeDisplay["kind"]>,
] extends [never]
  ? true
  : never = true;
const _ownerNoIdFields: [
  Extract<OwnerNoticeDisplayKey, "device_id" | "seated" | "user_id">,
] extends [never]
  ? true
  : never = true;

/**
 * Display names listed inline, each isolated; null when the list can't be
 * shown whole.
 */
function namedList(names: readonly string[] | null): string | null {
  const shown = (names ?? []).map((n) => n.trim());
  if (
    shown.length === 0 ||
    shown.length > REMOVED_NAMES_LISTED_MAX ||
    shown.some((n) => n.length === 0)
  ) {
    return null;
  }
  return shown.map(isolated).join(", ");
}

/** Banner or notice text for an owner-device notice or alert. */
export function ownerNoticeCopy(n: OwnerNoticeDisplay): string {
  switch (n.kind) {
    case "dropped_this_device":
      return ownerDeviceDroppedCopy(n.channel);
    case "changed_by_other": {
      const device = deviceName(n.device);
      return device === null
        ? t`Your signing devices were changed from another device. If you didn't do this, secure your account.`
        : t`Your signing devices were changed from ${device}. If you didn't do this, secure your account.`;
    }
    case "seated_by_other": {
      const device = deviceName(n.device);
      const names = namedList(n.names);
      if (device === null) {
        return names === null
          ? t`Another of your devices seated new members. If you didn't do this, secure your account.`
          : t`Another of your devices seated ${names}. If you didn't do this, secure your account.`;
      }
      return names === null
        ? t`Your other device ${device} seated new members. If you didn't do this, secure your account.`
        : t`Your other device ${device} seated ${names}. If you didn't do this, secure your account.`;
    }
    default: {
      const _exhaustive: never = n;
      return verifyChannelFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Message markers (design 9.2 / 9.3; `ProtectedMarkerKind` from A1)
// ---------------------------------------------------------------------------

/** Text rendered in place of a message body. */
export function markerCopy(kind: ProtectedMarkerKind): string {
  switch (kind) {
    case "sent_before_join":
      return sentBeforeJoinCopy();
    // S4: native's own record that this device was removed (gray).
    case "removed_self":
      return t`Sent after you were removed.`;
    case "unknown_key":
      return t`Sent with a key this device never had.`;
    case "decrypt_failed":
      return t`Couldn't decrypt this message.`;
    case "unverified_sender":
      return t`Couldn't verify the sender. This message may be forged.`;
    case "removed_sender":
      return t`Sent by someone who was removed from this channel.`;
    case "replay":
      return t`Duplicate message (replayed).`;
    case "malformed":
      return t`Unreadable message.`;
    case "unencrypted_row":
      return t`Unencrypted message in a protected channel. It did not come from a member's protected app.`;
    // S3-N0 (OR-19): a newer envelope version; grey, `v` never shown.
    case "unsupported_version":
      return t`Update Sloga to see this message.`;
    case "error":
      return verifyMessageFailedCopy();
    default: {
      const _exhaustive: never = kind;
      return verifyMessageFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Timeline markers (plan D22; `TimelineMarker` from A1)
// ---------------------------------------------------------------------------

/**
 * The line at the history floor, by why the walk stopped (S4; design 9.2,
 * R-W4-16). `hidden` is the gray marker, `missing` and `genesis` read as the
 * S1 marker, the rest are the loud notices. `anchor_mismatch` is a refused
 * candidate like `invalid` (a `HistoryLinkInvalid` reason), so it reads that
 * line: only `unanchored` is tried again, and only it says so. A stop this
 * build doesn't know reads the catch-all, never a quiet marker.
 */
function historyFloorCopy(stop: HistoryStop): string {
  switch (stop) {
    case "hidden":
      return t`History from before you joined isn't shared here.`;
    case "missing":
    case "genesis":
      return sentBeforeJoinCopy();
    case "invalid":
    case "anchor_mismatch":
      return t`Earlier history couldn't be verified and wasn't loaded.`;
    case "conflict":
      return t`Two different versions of this channel's earlier history were offered, so earlier history wasn't loaded.`;
    case "unanchored":
      return t`Earlier history couldn't be confirmed yet. Sloga will try again later.`;
    default: {
      const _exhaustive: never = stop;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * A local timeline line; `displayName` is the member's (a history
 * floor names no one and ignores it). `opts.historyVisible`: the channel's
 * verified history setting is `visible` and the server's history advert is
 * on, so a new device reads earlier messages too (S4, design 9.5; the
 * caller decides both); anything but `true` keeps the S1 line.
 */
export function timelineCopy(
  m: TimelineMarker,
  displayName: string,
  opts: { historyVisible?: boolean } = {},
): string {
  const name = isolated(displayName);
  switch (m.kind) {
    case "new_device":
      return opts.historyVisible === true
        ? t`${name} added a new device. It can read this channel's history.`
        : t`${name} added a new device.`;
    case "forced_removal":
      return t`${name} lost access to this channel and can't come back until the owner gives them a seat again.`;
    case "history_floor":
      return historyFloorCopy(m.stop);
    default: {
      const _exhaustive: never = m;
      return verifyChannelFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Toasts (plan D22; `ProtectedToastKind` from A1)
// ---------------------------------------------------------------------------

/** Toast text raised through `port.notify` / the `protectedToast` map. */
export function toastCopy(kind: ProtectedToastKind): string {
  switch (kind) {
    case "unsolicited_welcome":
      return t`Blocked an unexpected invitation to a protected channel.`;
    // S2 (OR-9): one-shot, carries no kind; the channel view shows which
    // notice it was (`ownerNoticeCopy`).
    case "owner_notice":
      return t`Another of your devices changed a protected channel. Open the channel to see what changed.`;
    // S4, owner-user devices only. Neither says which channel or whose
    // link: a toast carries its kind and nothing else.
    case "history_mismatch":
      return t`History keys shared for a protected channel don't match. New members may not be able to read some earlier messages.`;
    case "history_too_large":
      return t`Some earlier history in a protected channel can't be shared with new members: too many people joined or left at once.`;
    case "recovery_superseded":
      return t`A protected channel changed before it was restored, so restoring it was canceled. To see which one, open the server's settings and choose Protected channels, or Protected server if that is there instead.`;
    case "history_still_hidden":
      return t`New members of a protected channel still can't read earlier messages. If you want them to, turn that on again in the channel's settings.`;
    default: {
      const _exhaustive: never = kind;
      return verifyChannelFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Row notes, row states and the boundary divider (S4, design 9.3 / 9.5)
// ---------------------------------------------------------------------------

/** A note under a decrypted row (`rowNotes` in `protectedShield.ts`). */
export type RowNoteKind =
  | "sender_unverified"
  | "sender_unverified_history"
  | "timing_unverified"
  | "below_boundary";

/** Note text. None of them is green: each says what could not be checked. */
export function rowNoteCopy(kind: RowNoteKind): string {
  switch (kind) {
    case "sender_unverified":
      return senderNotVerifiedCopy();
    case "sender_unverified_history":
      return t`Sender couldn't be verified (history).`;
    case "timing_unverified":
      return t`Timing of this message can't be verified.`;
    case "below_boundary":
      return t`Listed among the earlier, unprotected messages.`;
    default: {
      const _exhaustive: never = kind;
      return verifyMessageFailedCopy();
    }
  }
}

/**
 * Under a plain row from before the channel was protected, on a device that
 * has only the server's word for the date protection was turned on.
 */
export function dateUncheckedCopy(): string {
  return t`Sent before this channel was protected. This device couldn't check when that was.`;
}

/** A row that has no body to show yet. */
export type RowStateKind = "checking";

/**
 * `checking`: a row without `encrypted` while the channel's history state
 * isn't loaded or verified (design 9.5 arm 2). The catalog's existing
 * msgid, as "Decrypting" beside it is written (R-W4-27).
 */
export function rowStateCopy(kind: RowStateKind): string {
  switch (kind) {
    case "checking":
      return t`Checking…`;
    default: {
      const _exhaustive: never = kind;
      return verifyMessageFailedCopy();
    }
  }
}

/**
 * The permanent divider at the history boundary: under the newest earlier
 * message while they are kept, at the top of the channel after a wipe. The
 * wiped line says "removed from this channel": the signed list proves the
 * owner's request, not that a server finished deleting (R-W4-36). Both are
 * short: the divider is one 11 px line that ends in an ellipsis when the
 * row is narrower than its label.
 */
export function dividerCopy(preHistory: PreHistorySetting): string {
  switch (preHistory) {
    case "kept":
      return t`Messages above weren't protected`;
    case "wiped":
      return t`Earlier messages removed from this channel`;
    default: {
      const _exhaustive: never = preHistory;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * Display names for `ProtectedErrorUi.users`, index-aligned; null (or an
 * empty string, or the id itself) for a user the caller can't name.
 */
export type RemovedUserNames = (
  userIds: readonly string[],
) => readonly (string | null)[];

/**
 * `names` only when every reported user resolved to a real display name
 * (never an id): anything less gets the generic copy.
 */
function resolvedNames(
  ui: Extract<ProtectedErrorUi, { kind: "notice" }>,
  resolve: RemovedUserNames | undefined,
): string[] | null {
  const ids = ui.users ?? [];
  if (resolve === undefined || ids.length === 0) return null;
  const names = resolve(ids);
  if (!Array.isArray(names) || names.length !== ids.length) return null;
  const out: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const n = names[i];
    if (typeof n !== "string" || n.trim().length === 0) return null;
    if (n.trim() === ids[i]) return null;
    out.push(n);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Client failure reasons with copy of their own (S2)
// ---------------------------------------------------------------------------

/**
 * `TextFlowFailure` client reasons the shield leaves to its catch-all (they
 * are not in `PROTECTED_CLIENT_REASONS`) but that have a plain cause and a
 * plain next step. `errorUiCopy` shows them when given `opts.failure`.
 */
export const CLIENT_REASONS_WITH_COPY = [
  "authority_needs_v2",
  // S2-D42 `moveOwnerKey` refusals, all before any dialog.
  "handover_self_target",
  "handover_target_not_own",
  "not_signing_device",
  "authority_held",
  // S4 `protect` of a channel with messages: the boundary moved five times.
  "protect_busy",
  // S4 `protect` that went through with something left out (R-W4-35, B7).
  "protected_members_pending",
  "wipe_not_done",
  // Second fix round (RB2, RB3): the member step rejected over a seat list
  // that is not the owner alone, and the two left out at once.
  "protected_members_unconfirmed",
  "wipe_not_done_members_pending",
  "wipe_not_done_members_unconfirmed",
  // The signed change could not be written down, so it was not sent.
  "publish_not_persisted",
] as const;

export type ClientReasonWithCopy = (typeof CLIENT_REASONS_WITH_COPY)[number];

/** Text for a client failure reason in `CLIENT_REASONS_WITH_COPY`. */
export function clientReasonCopy(reason: ClientReasonWithCopy): string {
  switch (reason) {
    // `signOwnerDevices` (design 4.10): an authority rides on a v2 seat list
    // only, and no v2 list is held while `formats_v2` is off. Refused before
    // any dialog; nothing was signed. Changing the seats first does not help
    // (the next list stays v1 while the flag is off), and once the flag is
    // on this same flow moves the list to v2 itself: so, try again later.
    case "authority_needs_v2":
      return t`This channel's member list uses an older format, so its signing devices can't be changed yet. Try again later.`;
    // S2-D42 "Move ownership key": the target is this device.
    case "handover_self_target":
      return t`Choose another of your devices to move the ownership key to.`;
    // The target is not in this account's own device listing.
    case "handover_target_not_own":
      return t`You can only move the ownership key to another of your own devices.`;
    // The served list does not verify as signed by this device.
    case "not_signing_device":
      return t`Only the device that holds this channel's ownership key can move it.`;
    // A served authority names the owner devices; a handover can't qualify.
    case "authority_held":
      return t`This channel names its owner devices. Update that list to move ownership instead.`;
    // The settings page's inline error, word for word (design 9.5).
    case "protect_busy":
      return historyErrorCopy("protect_busy");
    // The settings page's own lines, word for word.
    case "protected_members_pending":
      return protectedMembersPendingCopy();
    case "wipe_not_done":
      return protectedWipeNotDoneCopy();
    case "protected_members_unconfirmed":
      return protectedMembersUnconfirmedCopy();
    case "wipe_not_done_members_pending":
      return protectedWipeNotDoneMembersPendingCopy();
    case "wipe_not_done_members_unconfirmed":
      return protectedWipeNotDoneMembersUnconfirmedCopy();
    // The settings page's own line, word for word.
    case "publish_not_persisted":
      return t`This change couldn't be stored on this device, so it wasn't sent. Try again.`;
    default: {
      const _exhaustive: never = reason;
      return verifyChannelFailedCopy();
    }
  }
}

/** The failure's reason when it is a client failure with copy here. */
function clientReasonOf(failure: unknown): ClientReasonWithCopy | null {
  if (typeof failure !== "object" || failure === null) return null;
  const f = failure as { source?: unknown; reason?: unknown };
  if (f.source !== "client" || typeof f.reason !== "string") return null;
  return (CLIENT_REASONS_WITH_COPY as readonly string[]).includes(f.reason)
    ? (f.reason as ClientReasonWithCopy)
    : null;
}

/** Something moved before it was signed, and nothing was. */
export function changedInWindowCopy(): string {
  return t`Something changed in the meantime, so nothing was changed. Check it and try again.`;
}

/**
 * Text for a `protectedNoticeForError` answer; null for `none` (the bridge
 * handled it, or the user cancelled a native dialog). `ui` is always a
 * refused operation, so `seat_list_names_removed_users` reads as a refused
 * save here (not `noticeCopy`'s note); `opts.removedUserNames` lets the
 * owner UI name its users. `opts.failure` is the failure `ui` was mapped
 * from: a client reason in `CLIENT_REASONS_WITH_COPY` replaces a notice's
 * text. `opts.signing`: the operation signs a list after its native dialog, so
 * a list that moved can have done so behind it. `opts.sharedPool` as in
 * `noticeCopy`. A marker, toast or `none` is never replaced.
 */
export function errorUiCopy(
  ui: ProtectedErrorUi,
  opts: {
    removedUserNames?: RemovedUserNames;
    failure?: unknown;
    signing?: boolean;
    sharedPool?: boolean;
  } = {},
): string | null {
  switch (ui.kind) {
    case "notice": {
      const reason = clientReasonOf(opts.failure);
      if (reason !== null) return clientReasonCopy(reason);
      if (
        opts.signing === true &&
        ui.notice === "seat_list_behind" &&
        changedInWindow(opts.failure)
      ) {
        return changedInWindowCopy();
      }
      if (ui.notice === "seat_list_names_removed_users") {
        return removedUsersRefusedNamedCopy(
          resolvedNames(ui, opts.removedUserNames),
        );
      }
      // FXT2: here these kinds are an operation's refusal (a stage or an
      // owner op native refused), which poisons nothing: no claim about
      // reading messages, no re-secure.
      if (ui.notice === "invalid_change" || ui.notice === "replayed_change") {
        return t`This change was refused because it isn't valid for this channel.`;
      }
      return noticeCopy(ui.notice, ui.max, null, null, {
        sharedPool: opts.sharedPool,
      });
    }
    case "marker":
      return markerCopy(ui.marker);
    case "toast":
      return toastCopy(ui.toast);
    case "none":
      return null;
    default: {
      const _exhaustive: never = ui;
      return verifyChannelFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Owner recovery: the offer, its results and the review screen
// ---------------------------------------------------------------------------

/**
 * Another device of this account manages the channel. `names`: the session
 * names of the devices this account's own listing gave, null for one without
 * a name. A list that can't be shown whole names no device.
 */
function recoveryOtherDeviceCopy(names: readonly (string | null)[]): string {
  // Isolated already
  const shown = deviceNames(names);
  if (
    shown.length === 0 ||
    shown.length > REMOVED_NAMES_LISTED_MAX ||
    shown.includes(null)
  ) {
    return t`Another of your devices manages this channel. Use it, or remove it from your account if you no longer have it.`;
  }
  const list = shown.join(", ");
  if (shown.length === 1) {
    const device = list;
    return t`${device} manages this channel. Use it, or remove it from your account if you no longer have it.`;
  }
  return t`These devices manage this channel: ${list}. Use one of them, or remove them from your account if you no longer have them.`;
}

/** The server's daily limit of new groups for the channel is used up. */
function recoveryTomorrowCopy(): string {
  return t`This channel was re-secured too many times today. Try again tomorrow.`;
}

/** The server's answer doesn't match this device's own list yet. */
function recoveryHandoversCopy(): string {
  return t`The server's record of this channel doesn't match this device yet. Sloga will check again.`;
}

/**
 * Another member list of the channel won over this device's own. `works`: the
 * channel is known to work again.
 */
function recoverySupersededCopy(works: boolean): string {
  if (works) {
    return t`This channel changed before it was restored, so restoring it was canceled. The channel is working again.`;
  }
  return t`This channel changed before it was restored, so restoring it was canceled. If messages are still paused, restore the channel again.`;
}

export const recoveryCopy = {
  /** Resumes a recovery that is signed and not on the server. */
  resume: (): string => t`Continue restoring`,
  /** Above the resume button. */
  resumeNote: (): string =>
    t`This channel isn't restored yet. Continue to send it again.`,
  /** The same away from those buttons: in place of the composer and on a row. */
  unfinished: (): string =>
    t`This channel isn't restored yet. Open channel settings to continue or stop.`,
  /** Opens the place with those two buttons. */
  openSettings: (): string => t`Open channel settings`,
  /** Takes a notice off that has been read. */
  dismiss: (): string => t`Dismiss`,
  /** Ends a recovery that never reached the server. */
  discard: (): string => t`Stop restoring`,
  /** While a run is going, dialogs included. */
  running: (): string => t`Restoring this channel…`,
  /** Another stored change of the channel comes first. */
  finishChange: (): string =>
    t`An earlier change to this channel hasn't finished saving. Finish or discard it in this channel's settings first.`,
  /** The same for one the settings can neither finish nor discard. */
  changeUnsettled: (): string =>
    t`An earlier change to this channel hasn't finished saving, so the channel can't be restored yet.`,
  /**
   * This device manages the channel and can't make its first group. A phone
   * and a browser can't recover a channel. A recovery code can bring back the
   * record that is in the way here, so a new device starts without one.
   */
  noGroup: (): { why: string; steps: string[]; after: string } => ({
    why: t`Nobody can send messages here yet because this device can't finish setting up the channel. You need the Sloga app on another computer with Windows or Linux. A Mac, a phone or a browser won't work.`,
    steps: [
      t`Open the Sloga app on the other computer. If you have to set it up first, choose Start fresh, not a recovery code.`,
      t`On that computer, remove this device in Settings > Encryption.`,
      t`Restore this channel on that computer.`,
    ],
    after: t`Any other channels this device manages will pause until you restore them there too.`,
  }),
  /** The same before it is known whether this device can. */
  noGroupYet: (): string =>
    t`Nobody can send messages here yet. Sloga is still checking whether this device can finish setting up the channel.`,
  /** Asks the server about that change now. */
  checkAgain: (): string => t`Check again`,
  otherDevice: recoveryOtherDeviceCopy,
  /** A run's result as a toast, for when no screen shows the channel. */
  toast: (channelName: string, text: string): string => {
    const channel = displayName(channelName);
    if (channel === null) return text;
    const name = isolated(channel);
    return t`#${name}: ${text}`;
  },
};

/**
 * What keeps a recovery waiting, as the view keeps it. `names`: as in
 * `recoveryCopy.otherDevice`, for the devices of an `other_device` notice.
 */
export function recoveryNoticeCopy(
  notice: RecoveryNotice,
  names: readonly (string | null)[],
): string {
  switch (notice.kind) {
    case "other_device":
      return recoveryOtherDeviceCopy(names);
    case "wait_until_tomorrow":
      return recoveryTomorrowCopy();
    case "handovers_changed":
      return recoveryHandoversCopy();
    case "superseded":
      return recoverySupersededCopy(notice.over === true);
    default: {
      const _exhaustive: never = notice;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * How a recovery run ended; null where the owner stopped it. `names`: as in
 * `recoveryCopy.otherDevice`.
 */
export function recoveryResultCopy(
  result: RecoveryResult,
  names: readonly (string | null)[],
): string | null {
  switch (result.kind) {
    case "done":
      return t`This device now manages this channel.`;
    case "no_group":
      return t`Nobody can send messages here yet. This channel's settings say what to do.`;
    case "cancelled":
      return null;
    case "busy":
      if (result.settling === true) {
        return t`This device is still finishing another change. Try again in a moment.`;
      }
      return t`Another confirmation is open, or you just declined one. Wait 30 seconds, then try again.`;
    case "not_needed":
      return t`This channel doesn't need to be restored.`;
    case "asked_to_join":
      return t`Open this channel on another of your devices to let this one in.`;
    case "other_device":
      return recoveryOtherDeviceCopy(names);
    case "wait_until_tomorrow":
      return recoveryTomorrowCopy();
    case "changed":
      return t`The channel changed before it was restored. Start again.`;
    case "superseded":
      return recoverySupersededCopy(false);
    case "pending":
      switch (result.why) {
        case "network":
          return t`Couldn't reach the server, so the channel isn't restored yet. Continue when you're back online.`;
        case "read_back":
          return t`The restored channel was sent. Sloga is checking that its servers have it.`;
        case "handovers_changed":
          return recoveryHandoversCopy();
        default: {
          const _exhaustive: never = result.why;
          return verifyChannelFailedCopy();
        }
      }
    default: {
      const _exhaustive: never = result;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * Client failure reasons a recovery run can end with that read better about
 * the recovery than as the shield's catch-all. Other owner actions share
 * some of these reasons and keep their own text.
 */
export const RECOVERY_FAILURE_REASONS = [
  "aborted",
  "device_listing_unreadable",
  "invalid_argument",
  "publish_refused",
  "not_protected",
  "unexpected_error",
] as const;

export type RecoveryFailureReason = (typeof RECOVERY_FAILURE_REASONS)[number];

function recoveryFailureReasonCopy(reason: RecoveryFailureReason): string {
  switch (reason) {
    case "aborted":
      return t`Restoring the channel was stopped. Try again.`;
    case "device_listing_unreadable":
      return t`Couldn't read your device list. Check your connection and try again.`;
    case "publish_refused":
      return t`Sloga's servers didn't accept the restored channel. Try again later.`;
    case "not_protected":
      return t`Sloga's servers have no member list for this channel, so there is nothing to restore.`;
    case "invalid_argument":
    case "unexpected_error":
      return t`The channel wasn't restored. Try again.`;
    default: {
      const _exhaustive: never = reason;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * Text for a failed recovery run. `ui` is the `protectedNoticeForError`
 * answer for `failure`; a client reason in `RECOVERY_FAILURE_REASONS` wins
 * over it, everything else reads as `errorUiCopy` has it. `sharedPool` as in
 * `noticeCopy`.
 */
export function recoveryFailureCopy(
  ui: ProtectedErrorUi,
  failure: unknown,
  sharedPool = false,
): string | null {
  if (typeof failure === "object" && failure !== null) {
    const f = failure as { source?: unknown; reason?: unknown };
    if (
      f.source === "client" &&
      (RECOVERY_FAILURE_REASONS as readonly unknown[]).includes(f.reason)
    ) {
      return recoveryFailureReasonCopy(f.reason as RecoveryFailureReason);
    }
  }
  return errorUiCopy(ui, { failure, sharedPool });
}

/** The review screen. It signs nothing: native shows and asks again. */
export const recoveryReviewCopy = {
  title: (): string => t`Check who stays in this channel`,
  intro: (): string =>
    t`These people are on this channel's member list. Unselect anyone you don't know. You'll confirm the full list in the next step.`,
  /** The run started over because the server's list changed meanwhile. */
  restarted: (): string =>
    t`The member list changed, so it has to be checked again.`,
  /** This device holds no key of the device that signed the list. */
  unknownSigner: (device: string | null): string => {
    const name = deviceName(device);
    return name === null
      ? t`This device doesn't know the device that last signed this list, so it can't check who signed it. Look at every person carefully.`
      : t`This device doesn't know ${name}, the device that last signed this list, so it can't check who signed it. Look at every person carefully.`;
  },
  onlyThisDevice: (): string =>
    t`Afterward, only this device can manage this channel.`,
  /** Heading over people the list this device holds does not have. */
  added: (): string => t`Added since this device last checked`,
  /** Heading over everyone else, shown only beside the one above. */
  known: (): string => t`Already on this device's list`,
  /** Heading over people this device's list has and the server's has not. */
  missing: (): string => t`No longer on the list from Sloga's servers`,
  missingNote: (): string =>
    t`These people were on the list this device last checked. The list from Sloga's servers doesn't have them now, so they won't have access once the channel is restored. To give someone access again, add them to the channel afterward. They may have to join the server again first. If you didn't expect this, cancel and check.`,
  you: (): string => t`You`,
  unknownUser: (): string => t`Unknown user`,
  /** Above the rows. */
  namesNote: (): string =>
    t`Names and usernames come from the app and Sloga's servers and can be copied or look alike. Check the id.`,
  /** Under what two or more rows show; native marks them the same. */
  same: (shared: RecoveryShared): string => {
    switch (shared) {
      case "name":
        return t`Same or nearly the same name as another person in this list`;
      case "username":
        return t`Same or nearly the same username as another person in this list`;
      case "both":
        return t`Same or nearly the same name and username as another person in this list`;
      case "borrowed":
        return t`The name contains the username of another person in this list`;
      default: {
        const _exhaustive: never = shared;
        return "";
      }
    }
  },
  /** Why a person starts unchecked. */
  released: (): string =>
    t`Starts unselected because Sloga's servers say this person no longer has a seat.`,
  /** How many people are unchecked now. */
  losing: (count: number): string => t`People who will lose access: ${count}`,
  /** In its place while the server's list lacks people this device knew. */
  notStaying: (unchecked: number, missing: number): string => {
    const total = unchecked + missing;
    return t`People who won't have access afterward: ${total} (${unchecked} unselected, ${missing} not on the list from Sloga's servers)`;
  },
  /** While everyone is checked and nobody is missing from the list. */
  everyoneStays: (): string => t`Everyone on the list keeps access.`,
  /** In its place when the device limit goes down. */
  nobodyRemoved: (): string => t`Nobody is removed from the member list.`,
  /** The new device limit and what it is lower than; 0 is no limit. */
  lowerLimit: (devices: number, than: RecoveryLowerThan): string => {
    const limit = (n: number) => (n === 0 ? t`any number` : `${n}`);
    if (than.held === null) {
      const listed = limit(than.served);
      return t`Devices each person can read the channel on: ${devices} (Sloga's servers say ${listed}). Anyone who uses more devices will lose access on some of them.`;
    }
    const before = limit(than.held);
    if (than.served === null) {
      return t`Devices each person can read the channel on: ${devices} (${before} before). Anyone who uses more devices will lose access on some of them.`;
    }
    const listed = limit(than.served);
    return t`Devices each person can read the channel on: ${devices} (${before} before, Sloga's servers say ${listed}). Anyone who uses more devices will lose access on some of them.`;
  },
  cancel: (): string => t`Cancel`,
  confirm: (): string => t`Continue`,
};

// ---------------------------------------------------------------------------
// Shield labels (plan D14)
// ---------------------------------------------------------------------------

/** Short state name for the shield tooltip and the pill panel state line. */
export function shieldLabel(state: ProtectedShieldState): string {
  switch (state) {
    case "protected":
      return protectedChannelCopy();
    case "resecuring":
      return t({ message: "Re-securing", comment: "Protected channel state" });
    case "not_seated":
      return t({ message: "Not seated", comment: "Protected channel state" });
    // S2 D35: read-only, for either reason (device cap or a full group).
    case "capacity":
      return t({ message: "At capacity", comment: "Protected channel state" });
    case "not_available":
      return t`Not available on this device`;
    case "unverified":
      return unverifiedLabelCopy();
    // S5b: from the Prot tank stage (protectedShield step 3d / step 8).
    case "grace":
      return t({ message: "Grace period", comment: "Protected channel state" });
    case "frozen":
      return t({ message: "Frozen", comment: "Protected channel state" });
    default: {
      const _exhaustive: never = state;
      return unverifiedLabelCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Header pill and info panel (lane C3, plan D14 / D15 / D21)
// ---------------------------------------------------------------------------

export const panelCopy = {
  /** The header pill text (the pill is state-coloured, the text is fixed). */
  pill: protectedChannelCopy,
  /** Panel state line, e.g. "Status: Re-securing". */
  status: (label: string): string => t`Status: ${label}`,
  /** Panel line under the state. */
  encrypted: (): string => t`Messages are end-to-end encrypted`,
  /** Seat usage line (same string as the settings page). */
  seatsUsed: seatsUsedCopy,
  /** Owner-pin verification state line. */
  ownerPin: (status: OwnerPinStatus): string => {
    switch (status) {
      case "pinned":
        return t`The owner's device is verified on this device.`;
      case "unpinned":
        return ownerPinUnverifiedCopy();
      case "changed":
        return t`The owner's device changed. Review the change before you trust this channel.`;
      default: {
        const _exhaustive: never = status;
        return ownerPinUnverifiedCopy();
      }
    }
  },
  /** D15 button; opens the native dialog only on this click. */
  reviewOwnerChange: (): string => t`Review owner change`,
  /** S2 D41: the owner-change review was declined; the channel stays locked. */
  ownerReviewStillLocked: (): string => t`Still locked.`,
  /** S2 D41 button: reopens the review (the native dialog, as D15). */
  reviewAgain: (): string => t`Review again`,
  /** S2 D41 button. */
  leaveChannel: (): string => t`Leave channel`,
  /** S2 owner-user action while the owner's signing device is lost (D42). */
  recoverOwnership: (): string => t`Recover ownership on this device`,
  /** D21 owner-only button. */
  recreateGroup: (): string => t`Re-create the protected group`,
  /** Explains when the D21 button appears. */
  recreateGroupHint: (): string =>
    t`Every member's device lost this channel's encrypted group. Re-create it so members can join again.`,
  /** Progress while the D21 re-create runs. */
  recreatingGroup: (): string => t`Re-creating the group…`,
};

// ---------------------------------------------------------------------------
// Owner settings page (lane C11, product choice 4)
// ---------------------------------------------------------------------------

/** An owner action on the settings page that failed with a cause (S4). */
export type HistorySettingsError =
  | "protect_busy"
  | "wipe_refused"
  | "clock_behind";

/** Inline error under the protect form or the wipe action. */
function historyErrorCopy(kind: HistorySettingsError): string {
  switch (kind) {
    // Five `ProtectHistoryMoved` in a row (design 4.9 "S4").
    case "protect_busy":
      return t`This channel is too busy to protect right now. Try again in a quiet moment.`;
    // The wipe route refused; the cause is never shown.
    case "wipe_refused":
      return t`Earlier messages couldn't be deleted right now.`;
    // Native `seat_list_invalid` with reason `future_boundary`: the newest
    // message id is ahead of this device's clock. Either side can be the
    // one that is off, so the line blames neither (R-W4-36).
    case "clock_behind":
      return t`The newest message's time is ahead of this device's clock. Check the date and time settings, or try again in a few minutes.`;
    default: {
      const _exhaustive: never = kind;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * `protect` rejected `protected_members_pending` (R-W4-35): the channel is
 * protected, the picked members are not on the list. Not an error of the
 * protect itself.
 */
function protectedMembersPendingCopy(): string {
  return t`This channel is now protected, with only you in it. The members you picked weren't added yet. You can add them below.`;
}

/**
 * `protect` rejected `wipe_not_done` (audit B7): the channel is protected
 * and the earlier messages are still there. It says nothing about the
 * members or about how to delete them now: neither is known here.
 */
function protectedWipeNotDoneCopy(): string {
  return t`This channel is now protected, but the earlier messages were not deleted.`;
}

/**
 * `protect` rejected `protected_members_unconfirmed` (re-review RB2): the
 * channel is protected and the member step rejected, but the seat list
 * read afterwards names more than the owner, or could not be read. The
 * line claims neither "only you" nor "added": the seat list below shows
 * what is there.
 */
function protectedMembersUnconfirmedCopy(): string {
  return t`This channel is now protected. Adding the members you picked didn't finish. Check the seats below.`;
}

/**
 * `protect` rejected `wipe_not_done_members_pending` (re-review RB3): both
 * of the above at once, with the owner alone on the list.
 */
function protectedWipeNotDoneMembersPendingCopy(): string {
  return t`This channel is now protected, with only you in it. The earlier messages were not deleted, and the members you picked weren't added yet. You can add them below.`;
}

/**
 * `protect` rejected `wipe_not_done_members_unconfirmed` (RB2 + RB3): the
 * wipe was not done and the member step rejected with a seat list that
 * names more than the owner, or that could not be read.
 */
function protectedWipeNotDoneMembersUnconfirmedCopy(): string {
  return t`This channel is now protected, but the earlier messages were not deleted. Adding the members you picked didn't finish. Check the seats below.`;
}

export const settingsCopy = {
  /** Settings tab label and page title. */
  title: protectedChannelCopy,
  /** Page introduction. */
  description: (): string =>
    t`Messages in a protected channel are end-to-end encrypted. Only members you give a seat can read and send messages, on devices that support Protected channels.`,
  /** Primary button on an unprotected channel. */
  protectButton: (): string => t`Protect this channel`,
  /** Confirmation title before protecting. */
  protectConfirmTitle: (): string => t`Protect this channel?`,
  /** Confirmation body: protection is one-way (plan D1). */
  protectConfirmBody: (): string =>
    t`This can't be undone. A protected channel can't go back to a normal channel.`,
  /** Progress while the protect publish is unresolved (D7). */
  protecting: (): string => t`Protecting…`,
  /** Shown to anyone but the server owner (choice 4). */
  ownerOnly: (): string =>
    t`Only the server owner can manage this protected channel.`,
  /** Seat list heading. */
  seatsHeading: (): string =>
    t({ message: "Seats", comment: "Protected channel member seats" }),
  /** Seat usage line. */
  seatsUsed: seatsUsedCopy,
  /** Device cap line (display only in S1). */
  deviceCap: (max: number): string =>
    t`Each member can use up to ${max} devices.`,
  /** Opens the seat picker. */
  addSeats: (): string => t`Add seats`,
  /** Per-row action. */
  removeSeat: (): string => t`Remove seat`,
  /** Empty seat list. */
  noSeats: (): string => t`No one has a seat yet.`,
  /** Marks the owner's own row. */
  ownerBadge: (): string =>
    t({ message: "Owner", comment: "Protected channel seat list badge" }),
  /** Shown while a seat publish is unresolved (D7: signing is refused). */
  publishInFlight: publishInFlightCopy,
  /** The same while the history setting is what is being saved. */
  savingHistory: (): string =>
    t`Saving who can see older messages. This can take up to a minute.`,
  /** After a verified seat change. */
  seatsSaved: (): string => t`Seats updated.`,
  /** Overview (C13): why the voice and announcement toggles are hidden. */
  typeTogglesHidden: (): string =>
    t`Voice and announcement settings aren't available for protected channels.`,
  // S4 history (design 9.5). The wipe and the hidden-to-visible
  // confirmations are native dialogs with native text; nothing here
  // confirms either.
  /** Above the protect button of a channel that already has messages. */
  protectWithHistory: (channelName: string | null): string => {
    const channel = displayName(channelName);
    return channel === null
      ? t`Messages already in this channel stay as they are, above a line that says they weren't protected. New messages are end-to-end encrypted.`
      : t`Messages already in #${channel} stay as they are, above a line that says they weren't protected. New messages are end-to-end encrypted.`;
  },
  /**
   * On the protect form of a channel that already has messages: the order
   * of the two steps (R-W4-35).
   */
  protectOrder: (): string =>
    t`The channel is protected first, with only you in it. The members you pick are added right after.`,
  /**
   * On the same form: what protecting does to what the channel carries
   * over. The server closes open polls and cancels pending scheduled
   * messages right after the protect.
   */
  protectClosesOpen: (): string =>
    t`Open polls are closed and scheduled messages are canceled when the channel is protected.`,
  /** After a protect whose member step did not go through. */
  membersPending: protectedMembersPendingCopy,
  /** After a protect that could not do the wipe that was ticked. */
  wipeNotDone: protectedWipeNotDoneCopy,
  /** The member step rejected, and the seat list is not the owner alone. */
  membersUnconfirmed: protectedMembersUnconfirmedCopy,
  /** No wipe and no members, with the owner alone on the list. */
  wipeNotDoneMembersPending: protectedWipeNotDoneMembersPendingCopy,
  /** No wipe, and the member step rejected with more than the owner seated. */
  wipeNotDoneMembersUnconfirmed: protectedWipeNotDoneMembersUnconfirmedCopy,
  /** Checkbox on the protect form (off by default). */
  deleteEarlierOption: (): string => t`Also delete the earlier messages`,
  /** What a wipe does, under the checkbox and the wipe action. */
  wipeDescription: (): string =>
    t`Earlier messages and their files will be deleted from Sloga's servers. This can't be undone. Copies on people's devices, forwards, crossposts, reports and our backups may remain.`,
  /** History visibility toggle label. */
  historyToggle: (): string => t`New members can read earlier messages`,
  /**
   * Under the toggle while history is visible. "Shortly after": sharing
   * starts with the first key change after the setting is turned on, not
   * with the message that was being sent at that moment.
   */
  historyVisibleDescription: (): string =>
    t`People who join later, and new devices of anyone in the channel, can read messages sent from shortly after this is turned on. Anyone in the channel can still share what they read.`,
  /**
   * Under the toggle while history is hidden. `earlierKept`: native holds
   * a boundary with the earlier messages kept, and those stay readable to
   * everyone in the channel whatever this setting says (R-W4-36).
   */
  historyHiddenDescription: (earlierKept: boolean): string =>
    earlierKept === true
      ? t`New members only see protected messages sent after they join. Messages from before this channel was protected stay readable to everyone in it.`
      : t`New members only see messages sent after they join.`,
  /** Shown to the owner before the toggle is turned on (plan O-5). */
  historyRemovalNote: (): string =>
    t`Removing someone doesn't take back what they already read. It stays on their devices.`,
  /** Wipe action on an already protected channel. */
  wipeButton: (): string => t`Delete the earlier unprotected messages`,
  /** The server's wipe state is `requested`. */
  wipeRequested: (): string =>
    t`The earlier messages are being deleted from Sloga's servers.`,
  /**
   * The server's wipe state is `done`. `count` is the server's number,
   * shown only when it is a whole number of 0 or more.
   */
  wipeDone: (count: number | null): string =>
    typeof count === "number" && Number.isSafeInteger(count) && count >= 0
      ? t`Earlier messages deleted from Sloga's servers: ${count}`
      : t`Earlier messages were deleted from Sloga's servers.`,
  /** Inline error for a failed protect or wipe. */
  historyError: historyErrorCopy,
  /** The view's `historyWalk` is `retry_later`. */
  historyRetryLater: (): string =>
    t`Earlier history couldn't be loaded right now. Try again later.`,
  /**
   * In place of the history section: the page asked for the channel's
   * state and none had loaded when the checking line ended.
   */
  historyCheckFailed: (): string =>
    t`Couldn't check this channel's history settings.`,
};

// ---------------------------------------------------------------------------
// Server settings "Protected channels" page: owner key (S2-D42, lane U11b)
// ---------------------------------------------------------------------------

export const ownerKeyCopy = {
  /** Shown on the signing device only; opens the device picker. */
  moveKey: (): string => t`Move ownership key to another device`,
  /** Above the picker's device list. */
  choose: (): string =>
    t`Choose the device to move this channel's ownership key to.`,
  /** A picker row whose session has no name (never its id). */
  unnamedDevice: (): string => t`Unnamed device`,
  /** Closes the picker without signing anything. */
  cancel: (): string => t`Cancel`,
  /** This user's other device signs the list: the move starts there. */
  onOtherDevice: (): string =>
    t`This channel's ownership key is on another of your devices. Open this page on that device to move it.`,
  /** A served authority names the owner devices: no handover qualifies. */
  authorityHeld: (): string => clientReasonCopy("authority_held"),
};

// ---------------------------------------------------------------------------
// Seat picker modal (lane C12)
// ---------------------------------------------------------------------------

export const seatPickerCopy = {
  /** Modal title. */
  title: (): string => t`Give seats`,
  /** Modal description (choice 4: the server validates every seat). */
  description: (): string =>
    t`Only members who can view this channel are listed. The server checks every seat when you save.`,
  /** Search field placeholder. */
  searchPlaceholder: (): string => t`Search members`,
  /** No member matched the search. */
  noResults: (): string => t`No members found.`,
  /** Remaining seats under the cap. */
  seatsLeft: (left: number): string => t`Seats left: ${left}`,
  /** Confirm button. */
  confirm: (): string => t`Save seats`,
};

// ---------------------------------------------------------------------------
// Removal reason (S2-D40; kick, ban, unseat; `protectedRemovalReasonPolicy`)
// ---------------------------------------------------------------------------

/**
 * A removal reason cap, as the policy's constants type it: the audit header
 * (kick, unseat) or a ban body. Pass the constant, never a literal.
 */
export type RemovalReasonCap =
  | typeof AUDIT_LOG_REASON_MAX_CHARS
  | typeof BAN_REASON_MAX_CHARS;

/** `validReason` or `reasonRefusal` said `too_long`. */
export function reasonTooLongCopy(cap: RemovalReasonCap): string {
  return t`Use a shorter reason (up to ${cap} characters).`;
}

/** `validReason` said `empty`: nothing left once sanitized and trimmed. */
export function reasonEmptyCopy(): string {
  return t`Add a reason to continue.`;
}

/** Text for a `RemovalReasonProblem`; `cap` is the carrier's cap. */
export function reasonProblemCopy(
  why: RemovalReasonProblem,
  cap: RemovalReasonCap,
): string {
  switch (why) {
    case "empty":
      return reasonEmptyCopy();
    case "too_long":
      return reasonTooLongCopy(cap);
    default: {
      const _exhaustive: never = why;
      return reasonEmptyCopy();
    }
  }
}

/**
 * Shown before a kick or ban is pressed when a reason is required. The rule
 * is server-wide (any protected channel), never about the member, so this
 * is not the server refusal's `removal_reason_required` notice.
 */
export function removalReasonHintCopy(): string {
  return t`This server has protected channels, so removing someone needs a reason.`;
}

// ---------------------------------------------------------------------------
// Composer (lane C4) and drafts (lane C5)
// ---------------------------------------------------------------------------

export const composerCopy = {
  /** Composer placeholder in the `protected` state. */
  placeholder: (): string => t`Message (Protected channel)`,
  /** `not_seated` composer line (design 9.1). */
  askForSeat: (): string => t`Ask the owner for a seat.`,
  /** Under the disabled composer while re-securing: the draft is kept. */
  draftKept: (): string =>
    t`Your draft stays here until the channel is secure again.`,
  /** `unverified`: the composer is hidden under the loud banner. */
  sendingBlocked: (): string =>
    t`Sending is turned off until this channel is verified again.`,
  /** D9d/D9e: files refused before any upload (S3: while files are off). */
  filesRefused: filesRefusedCopy,
};

// ---------------------------------------------------------------------------
// Channel files (S3, design 7.7; plan 2.7)
// ---------------------------------------------------------------------------

/**
 * A 429 with its wait, in whole seconds (the caller rounds up). Long waits
 * read as minutes or hours, rounded up again; null reads without a number.
 */
export function retryAfterCopy(seconds: number | null): string {
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0) {
    return t`Too many requests. Try again later.`;
  }
  if (seconds === 1) return t`Try again in 1 second.`;
  if (seconds < 120) return t`Try again in ${seconds} seconds.`;
  if (seconds <= 7140) {
    const minutes = Math.ceil(seconds / 60);
    return t`Try again in ${minutes} minutes.`;
  }
  const hours = Math.ceil(seconds / 3600);
  return t`Try again in ${hours} hours.`;
}

/**
 * A day's download limit is used up. Whose limit it was isn't said, as the
 * server doesn't tell it. `seconds` as in `retryAfterCopy`.
 */
export function downloadsUsedUpCopy(seconds: number | null): string {
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0) {
    return t`Today's download limit is used up. Try again later.`;
  }
  if (seconds <= 60) {
    return t`Today's download limit is used up. Try again in a minute.`;
  }
  if (seconds <= 7140) {
    const minutes = Math.ceil(seconds / 60);
    return t`Today's download limit is used up. Try again in ${minutes} minutes.`;
  }
  const hours = Math.ceil(seconds / 3600);
  return t`Today's download limit is used up. Try again in ${hours} hours.`;
}

/**
 * Why files can't be attached (`canAttach`), with the limit it names.
 * `ctx.sharedPool` as in `noticeCopy`.
 */
export function attachRefusalCopy(
  refusal: Pick<
    Extract<CanAttachResult, { ok: false }>,
    "reason" | "maxSize" | "maxCount"
  >,
  ctx: { sharedPool?: boolean } = {},
): string {
  const reason: ProtectedAttachRefusal = refusal.reason;
  switch (reason) {
    case "flag_stripped":
      return noticeCopy("flag_stripped");
    case "unverified":
      return verifyChannelFailedCopy();
    case "flag_off":
      return filesRefusedCopy();
    case "frozen":
      return uploadsFrozenCopy();
    case "not_seated":
      return noticeCopy("not_seated");
    case "capacity":
      return noticeCopy("capacity_device_cap");
    case "not_available":
      return shieldLabel("not_available");
    case "resecuring":
      return noticeCopy("resecuring");
    case "capability_missing":
      return filesNotOnDeviceCopy();
    case "capability_unknown":
      return t`Checking whether files are available on this device…`;
    case "too_many":
      return filesTooManyCopy(refusal.maxCount);
    case "empty":
      return fileEmptyCopy();
    case "too_big":
      return fileTooLargeCopy(refusal.maxSize);
    case "storage_full":
      return storageFullCopy(ctx.sharedPool);
    case "share_full":
      return storageShareFullCopy(ctx.sharedPool);
    default: {
      const _exhaustive: never = reason;
      return filesUnavailableCopy();
    }
  }
}

/**
 * A file's state line; null when the file itself is what shows. `size` is
 * the row's plaintext size: a `too_large` row of a chunked file (above the
 * chunked floor, up to the ceiling) arrived before this build could take
 * it, and says so (plan D8).
 */
export function fileStateCopy(
  state: ProtectedFileState,
  size?: number | null,
): string | null {
  switch (state) {
    case "ready":
      return null;
    case "pending":
      return t`Not downloaded yet.`;
    case "unavailable":
      // Native's verdict does not say why (a file id the row lacks, or the
      // day's limit), so this never says the server deleted it.
      return t`This file isn't available right now.`;
    case "unsupported":
      return t`Update Sloga to open this file.`;
    case "too_large":
      return arrivedTooEarlySize(size)
        ? arrivedTooEarlyCopy()
        : fileTooLargeForVersionCopy();
    case "malformed":
      return t`This file is damaged and can't be opened.`;
    case "conflict":
      return t`This file doesn't match the one first sent with this message, so it wasn't opened.`;
    case "failed":
      return fileLoadFailedCopy();
    case "downloading":
      return t`Downloading…`;
    case "limited":
      return fileLimitCopy();
    case "type_unsupported":
      return t`This file type can't be shown here.`;
    case "not_ready":
      return t`Files can't be downloaded in this channel right now.`;
    case "downloads_frozen":
      return downloadsFrozenCopy();
    case "deleted":
      return t`Files were deleted from Sloga's servers.`;
    case "deleting":
      return t`Being deleted from Sloga's servers.`;
    default: {
      const _exhaustive: never = state;
      return fileLoadFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Chunked files (Phase 4): transfer errors, and files that came too early
// ---------------------------------------------------------------------------

/**
 * Above the engine's chunked floor (as `isChunkedSize`) and at most its
 * streamed ceiling, both from the pure `e2eeSizes.ts`.
 */
function arrivedTooEarlySize(size: unknown): boolean {
  return (
    typeof size === "number" &&
    Number.isFinite(size) &&
    size > E2EE_CHUNKED_THRESHOLD &&
    size <= E2EE_STREAMED_CEILING
  );
}

/**
 * A chunked file a `too_large` row refused before this build could take
 * it (plan D8). The card's `arrivedTooEarly` line.
 */
export function arrivedTooEarlyCopy(): string {
  return t`This file arrived before this app could open files this large. Ask the sender to send it again.`;
}

/** Seconds from `nowMs` to the next 00:00 UTC, at least 1. */
function secondsToNextUtcDay(nowMs: number): number {
  const now = new Date(nowMs);
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

/**
 * A spent daily budget. Native's wait when it knows one (at most a day);
 * otherwise the wait to the next UTC day, when the budget starts again.
 */
function budgetPausedCopy(retryAfterSecs: number, nowMs: number): string {
  const known =
    Number.isSafeInteger(retryAfterSecs) &&
    retryAfterSecs > 0 &&
    retryAfterSecs <= 86_400;
  const seconds = known ? retryAfterSecs : secondsToNextUtcDay(nowMs);
  if (seconds < 120) {
    return t`Today's download allowance is used up. Try again in a minute.`;
  }
  if (seconds <= 7140) {
    const minutes = Math.ceil(seconds / 60);
    return t`Today's download allowance is used up. Try again in ${minutes} minutes.`;
  }
  const hours = Math.ceil(seconds / 3600);
  return t`Today's download allowance is used up. Try again in ${hours} hours.`;
}

/**
 * A paused chunked download. `retryAfterSecs` is native's wait (0 when it
 * knows none); `nowMs` is the clock the `budget` wait is counted from.
 */
export function transferPauseCopy(
  reason: TransferPauseReason,
  retryAfterSecs: number,
  nowMs: number = Date.now(),
): string {
  switch (reason) {
    case "budget":
      return budgetPausedCopy(retryAfterSecs, nowMs);
    case "rate":
      return t`Download paused because of too many requests. Try again later.`;
    case "network":
      return t`Download paused because the server can't be reached. Check your connection and try again.`;
    case "frozen":
      return downloadsFrozenCopy();
    case "feature_off":
      return t`Encrypted file downloads are turned off on this server right now.`;
    case "disk":
      return t`There isn't enough free space on this device to download this file.`;
    case "cancelled":
      return t`Download canceled.`;
    case "confirm":
      return t`This file is large, so it isn't downloaded automatically.`;
    // Native gives this to an upload only (`uploadPauseCopy`)
    case "sessions":
      return fileLoadFailedCopy();
    default: {
      const _exhaustive: never = reason;
      return fileLoadFailedCopy();
    }
  }
}

/**
 * A failed chunked download. `digest` is only shown after the one automatic
 * retry (plan D9), so it reads as a changed file.
 */
export function transferFailCopy(reason: TransferFailReason): string {
  switch (reason) {
    case "auth":
      return t`Your session has ended. Sign in again to download this file.`;
    case "bad_base":
      return t`This file isn't available on this server.`;
    case "gone":
      return t`This file is no longer available.`;
    case "digest":
      return t`This file was changed after it was sent, so it can't be opened.`;
    case "too_large":
      return fileTooLargeForVersionCopy();
    case "store_io":
      return t`This file couldn't be stored on this device.`;
    case "protocol":
      return fileLoadFailedCopy();
    // Native gives this to an upload only (`uploadFailCopy`)
    case "refused":
      return fileLoadFailedCopy();
    default: {
      const _exhaustive: never = reason;
      return fileLoadFailedCopy();
    }
  }
}

/** Another chunked download holds the one slot; this one waits for it. */
export function transferBusyCopy(): string {
  return t`Another download is in progress. This one starts when it finishes.`;
}

/** Any parsed transfer error (`parseTransferError`). */
export function transferErrorCopy(
  error: TransferError,
  nowMs: number = Date.now(),
): string {
  switch (error.tag) {
    case "transfer_paused":
      return transferPauseCopy(error.reason, error.retryAfterSecs, nowMs);
    case "transfer_failed":
      return transferFailCopy(error.reason);
    case "transfer_busy":
      return transferBusyCopy();
    default: {
      const _exhaustive: never = error;
      return fileLoadFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Large encrypted sends: uploads and the send check
// ---------------------------------------------------------------------------

/** An upload that ended with nothing more specific to say. */
function uploadFailedCopy(): string {
  return t`This file couldn't be sent.`;
}

/**
 * A file above 20 MiB and a device in the chat (another person's or one of
 * this account's own) that can't receive it yet. Nothing was sent.
 */
export function recipientsLackLargeFilesCopy(): string {
  return t`Someone in this chat (or one of your other devices) needs to update Sloga before it can receive files this large.`;
}

/** The label of a paused upload, shown with Resume and Discard. */
export function uploadPausedCopy(): string {
  return t`Upload paused`;
}

/** A paused upload keeps its place on the server for about a day. */
export function uploadResumableCopy(): string {
  return t`You can resume it within a day.`;
}

/**
 * Why an upload paused, shown under `uploadPausedCopy`. `disk` is also the
 * answer when a send is refused for space before it starts. `confirm` is a
 * download word native never gives an upload.
 */
export function uploadPauseCopy(reason: TransferPauseReason): string {
  switch (reason) {
    case "sessions":
      return t`Too many uploads are in progress. Try again shortly.`;
    case "feature_off":
      return t`Large encrypted files aren't available right now.`;
    case "network":
      return t`The server can't be reached. Check your connection and try again.`;
    case "rate":
      return t`Too many requests. Try again later.`;
    case "budget":
      return t`You've reached the upload limit for now. Try again later.`;
    case "frozen":
      return t`Files can't be sent while this channel is frozen.`;
    case "disk":
      return t`There isn't enough free space on this device to send this file.`;
    case "cancelled":
      return t`Upload canceled.`;
    case "confirm":
      return uploadFailedCopy();
    default: {
      const _exhaustive: never = reason;
      return uploadFailedCopy();
    }
  }
}

/** Why an upload failed. None of these is fixed by resuming. */
export function uploadFailCopy(reason: TransferFailReason): string {
  switch (reason) {
    case "refused":
      return t`The server didn't accept this file for this chat, so it wasn't sent.`;
    case "digest":
      return t`This file couldn't be read back correctly, so it wasn't sent. Attach it again.`;
    case "auth":
      return t`Your session has ended. Sign in again to send this file.`;
    case "bad_base":
      return t`Files can't be sent to this server.`;
    case "gone":
      return t`This upload expired. Attach the file again to send it.`;
    case "too_large":
      return t`This file is too large to send here.`;
    case "store_io":
      return t`This file couldn't be read on this device.`;
    case "protocol":
      return uploadFailedCopy();
    default: {
      const _exhaustive: never = reason;
      return uploadFailedCopy();
    }
  }
}

/** Native's upload slots are taken; this upload did not start. */
export function uploadBusyCopy(): string {
  return t`Another file is uploading. Try again when it's done.`;
}

/** Any parsed transfer error (`parseTransferError`) from an upload. */
export function uploadErrorCopy(error: TransferError): string {
  switch (error.tag) {
    case "transfer_paused":
      return uploadPauseCopy(error.reason);
    case "transfer_failed":
      return uploadFailCopy(error.reason);
    case "transfer_busy":
      return uploadBusyCopy();
    default: {
      const _exhaustive: never = error;
      return uploadFailedCopy();
    }
  }
}

// ---------------------------------------------------------------------------
// Messages (lane C6), search (lane C15), notifications (lane C18)
// ---------------------------------------------------------------------------

export const messageCopy = {
  /** A row whose view is still `pending`. */
  pending: (): string => t`Decrypting…`,
  /** Informational: the view's `tsSkew` (design 9.2 `ts_skew`). */
  tsSkew: (): string => t`Sent time doesn't match.`,
  /** The view's `senderVerified` is false. */
  senderNotVerified: senderNotVerifiedCopy,
  /**
   * S2 (OR-20): an `ok` view with `filesUnsupported > 0`. No count and no
   * file names (S3 renders files); shown only when the count is above 0.
   */
  filesUnsupported: (): string =>
    t`This message has attachments. Update Sloga to see them.`,
};

export const searchCopy = {
  /** C15: text search can't read protected messages. */
  textSearchUnavailable: (): string =>
    t`Search can't look inside protected channel messages.`,
};

export const notificationCopy = {
  /** D25: a notification body for a protected row (never its text). */
  body: (): string => t`New message`,
};

// ---------------------------------------------------------------------------
// Key backup: the protected channel section (S4, design 8.5 / 9.5; R-W4-12)
// ---------------------------------------------------------------------------

/**
 * What a backup or a restore left out of the protected channel history.
 * `oldest` / `all`: the bundle's `text_truncated`.
 * `restore_oldest` / `restore_all`: a restore report's `text_truncated`
 * (what the restored backup had left out). Worded about the restore, so
 * neither repeats a bundle line shown on the same page.
 * `skipped_partial` / `skipped_all`: the report's `text_skipped`, with and
 * without `text_truncated` beside it.
 */
export type BackupTextKind =
  | "oldest"
  | "all"
  | "restore_oldest"
  | "restore_all"
  | "skipped_partial"
  | "skipped_all";

/** A neutral line for the backup page; it never counts anything. */
export function backupTextCopy(kind: BackupTextKind): string {
  switch (kind) {
    case "oldest":
      return t`The oldest history from your protected channels didn't fit in this backup.`;
    case "all":
      return t`History from your protected channels didn't fit in this backup.`;
    case "restore_oldest":
      return t`The oldest history from your protected channels wasn't in the backup, so it couldn't be restored.`;
    case "restore_all":
      return t`History from your protected channels wasn't in the backup, so it couldn't be restored.`;
    case "skipped_partial":
      return t`Some history from your protected channels couldn't be restored.`;
    case "skipped_all":
      return t`None of the history from your protected channels could be restored.`;
    default: {
      const _exhaustive: never = kind;
      return verifyChannelFailedCopy();
    }
  }
}

/**
 * The general backup line of design 9.5. The design's second line
 * ("Restoring replaces your old device.") is not here: a restore adds a
 * device and the others keep working, and nothing rendered it.
 */
export const backupNoteCopy = {
  /** The protected channel section shares the backup's size limit. */
  textBudget: (): string =>
    t`History from protected channels uses up to 2 MB of your backup, so fewer direct messages may fit.`,
};

// ---------------------------------------------------------------------------
// Audit log (S4): `channel_protect`, `channel_history_wipe`
// ---------------------------------------------------------------------------

/** The S4 audit actions with copy here. */
export type AuditCopyAction = "channel_protect" | "channel_history_wipe";

/**
 * Display values for an audit row. `actor` and `channel` are display names
 * the caller resolved, never ids. `channel` is null when the caller cannot
 * name the channel (it was deleted, say): the sentence then keeps the fact
 * and names no channel. `wiped`: the protect entry's `changes.wiped` (only
 * `true` counts). `count`: the wipe job entry's number; the request entry
 * has none.
 */
export interface AuditCopyDetail {
  actor: string;
  channel: string | null;
  wiped?: boolean;
  count?: number | null;
}

/** Action filter label. */
export function auditActionLabel(action: AuditCopyAction): string {
  switch (action) {
    case "channel_protect":
      return t`Protect channel`;
    case "channel_history_wipe":
      return t`Delete earlier messages`;
    default: {
      const _exhaustive: never = action;
      return String(action);
    }
  }
}

/**
 * One sentence for an audit row. The boundary is never shown. A wipe entry
 * with a count is the job's own entry, so it names no one; without a usable
 * count it is the request. Without a channel name the same four sentences
 * say "a channel".
 */
export function auditCopy(
  action: AuditCopyAction,
  detail: AuditCopyDetail,
): string {
  const actor = detail.actor;
  const channel = displayName(detail.channel) === null ? null : detail.channel;
  switch (action) {
    case "channel_protect":
      if (channel === null) {
        return detail.wiped === true
          ? t`${actor} protected a channel and chose to delete its earlier messages`
          : t`${actor} protected a channel`;
      }
      return detail.wiped === true
        ? t`${actor} protected the channel ${channel} and chose to delete its earlier messages`
        : t`${actor} protected the channel ${channel}`;
    case "channel_history_wipe": {
      const count = detail.count;
      const counted =
        typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
      if (channel === null) {
        return counted
          ? t`The earlier messages in a channel were deleted (${count})`
          : t`${actor} started deleting the earlier messages in a channel`;
      }
      return counted
        ? t`The earlier messages in ${channel} were deleted (${count})`
        : t`${actor} started deleting the earlier messages in ${channel}`;
    }
    default: {
      const _exhaustive: never = action;
      return t`${actor} performed an action`;
    }
  }
}
