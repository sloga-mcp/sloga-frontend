/**
 * Protected channels: may this device attach files here, and how many of
 * what size (S3 lane F1b, design 7.7, plan 2.7).
 *
 * - `canAttach`: the one decision the composer, the draft and the picker
 *   share. Every missing, unknown or malformed input refuses, except the
 *   storage allowance: unknown is allowed, the server decides. A refusal is
 *   never a reason to send the files any other way.
 * - `maxSize` and `maxCount` come from the server's advert only (design
 *   7.7.9). The plaintext upload limit is never read here.
 * - `protectedFileState`: what a received file shows, from the decrypt
 *   result's `FileMeta` and nothing else.
 *
 * Copy is in `protectedCopy.ts` (`attachRefusalCopy`, `fileStateCopy`).
 *
 * Pure: no Solid, SDK or lingui imports, loadable by `node --test`.
 */
import { protectedAttachmentsFlagOf } from "./protectedChannelsFlag.ts";
import type { ProtectedShieldState } from "./protectedShield";
import type { FileMeta } from "./protectedTextTypes";

/** Every reason `canAttach` refuses, in the order they are checked. */
export const PROTECTED_ATTACH_REFUSALS = [
  // the server stopped marking a channel this device holds as protected
  "flag_stripped",
  "unverified",
  // the server does not take channel files: hide the file plane
  "flag_off",
  "frozen",
  "not_seated",
  "capacity",
  // no usable protected channels on this device (unsupported or off)
  "not_available",
  // also a shield that is still loading
  "resecuring",
  // the shell has no channel file commands
  "capability_missing",
  // the capability was not read yet
  "capability_unknown",
  "too_many",
  "empty",
  "too_big",
  "storage_full",
  "share_full",
] as const;

export type ProtectedAttachRefusal = (typeof PROTECTED_ATTACH_REFUSALS)[number];

/**
 * `GET /channels/:id/protected_storage` (seated members), in bytes. Any
 * malformed number makes the whole reading unknown.
 */
export interface ProtectedStorageReading {
  used: number;
  reserved: number;
  allowance: number;
  /** The most one uploader may hold; null or absent = unknown. */
  share_limit?: number | null;
}

export interface CanAttachInput {
  /**
   * The design 9.1 state of a protected or pinned channel. Null or undefined
   * is a shield that is still loading. Never call this for another channel.
   */
  channelState: ProtectedShieldState | null | undefined;
  /**
   * `protectedAttachmentsAvailable()`. Null or undefined is "not read yet".
   * Anything but a literal true refuses.
   */
  capability: boolean | null | undefined;
  /** `protectedFlag()`; a flag without the S3 fields is off. */
  flag: object | null | undefined;
  /** Null, undefined or malformed is unknown, which is allowed. */
  allowance?: ProtectedStorageReading | null;
  /**
   * The SDK saw the server strip the flag here (`isProtectedFlagStripped`).
   * The shield already reads `unverified`; this is a second key.
   */
  flagStripped?: boolean;
  /**
   * The whole list the message would carry: the files already in the draft
   * plus the new ones. Absent checks the channel and the device only.
   */
  files?: readonly { size: number }[];
}

/** Both arms carry the limits, so a refusal can name them. */
export type CanAttachResult =
  | { ok: true; maxSize: number; maxCount: number }
  | {
      ok: false;
      reason: ProtectedAttachRefusal;
      maxSize: number;
      maxCount: number;
    };

/** The state's own refusal; null when files may be sent in it. */
function stateRefusal(
  state: ProtectedShieldState | null | undefined,
): ProtectedAttachRefusal | null {
  if (state === null || state === undefined) return "resecuring";
  switch (state) {
    // D-4: Grace keeps sending, files included.
    case "protected":
    case "grace":
      return null;
    case "resecuring":
    case "not_seated":
    case "capacity":
    case "not_available":
    case "unverified":
    case "frozen":
      return state;
    default: {
      const _x: never = state;
      return "unverified";
    }
  }
}

const bytes = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Whether the files are known not to fit. `incoming` is plaintext bytes, a
 * lower bound of what the server counts, so nothing that fits is refused.
 */
function storageRefusal(
  reading: ProtectedStorageReading | null | undefined,
  incoming: number,
): ProtectedAttachRefusal | null {
  if (typeof reading !== "object" || reading === null) return null;
  const { used, reserved, allowance } = reading;
  if (!bytes(used) || !bytes(reserved) || !bytes(allowance)) return null;
  const held = used + reserved;
  if (held >= allowance || held + incoming > allowance) return "storage_full";
  const share = reading.share_limit;
  if (bytes(share) && (share === 0 || incoming > share)) return "share_full";
  return null;
}

/** One file against `maxSize`; a size that is not a number is too big. */
export function fileSizeRefusal(
  size: number,
  maxSize: number,
): "empty" | "too_big" | null {
  if (size === 0) return "empty";
  return Number.isFinite(size) && size > 0 && size <= maxSize
    ? null
    : "too_big";
}

/** Whether this device may attach files to this protected channel now. */
export function canAttach(i: CanAttachInput): CanAttachResult {
  const flag = protectedAttachmentsFlagOf(i.flag);
  const maxSize = flag.attachmentMaxSize;
  const maxCount = flag.attachmentsPerMessage;
  const refuse = (reason: ProtectedAttachRefusal): CanAttachResult => ({
    ok: false,
    reason,
    maxSize,
    maxCount,
  });

  // A security alert is never hidden behind another refusal.
  if (i.flagStripped === true) return refuse("flag_stripped");
  const state = stateRefusal(i.channelState);
  if (state === "unverified") return refuse(state);
  if (!flag.attachments) return refuse("flag_off");
  if (state !== null) return refuse(state);
  if (i.capability !== true) {
    return refuse(
      i.capability === false ? "capability_missing" : "capability_unknown",
    );
  }

  const files = i.files ?? [];
  if (files.length > maxCount) return refuse("too_many");
  let incoming = 0;
  for (const file of files) {
    const reason = fileSizeRefusal(file.size, maxSize);
    if (reason !== null) return refuse(reason);
    incoming += file.size;
  }
  const storage = storageRefusal(i.allowance, incoming);
  if (storage !== null) return refuse(storage);
  return { ok: true, maxSize, maxCount };
}

/**
 * How a refusal may look. Only a failed verification is an alert; a device
 * that can't send files yet, a limit or a full channel is grey text and
 * never the red marker.
 */
export function attachRefusalTone(
  reason: ProtectedAttachRefusal,
): "quiet" | "alert" {
  return reason === "unverified" || reason === "flag_stripped"
    ? "alert"
    : "quiet";
}

// ---------------------------------------------------------------------------
// Received files
// ---------------------------------------------------------------------------

/**
 * What a file shows. The first group is the decrypt result's own verdict
 * (`protectedFileState`); the rest the caller sets while it works.
 */
export const PROTECTED_FILE_STATES = [
  "ready",
  "pending",
  "unavailable",
  "unsupported",
  "too_large",
  "malformed",
  "conflict",
  "failed",
  // set by the caller
  "downloading",
  // native fetched it as often as one UTC day allows
  "limited",
  // this shell could neither show nor save a file of this type
  "type_unsupported",
  // the channel's shield or tank does not allow a download now
  "not_ready",
  "downloads_frozen",
  "deleted",
] as const;

export type ProtectedFileState = (typeof PROTECTED_FILE_STATES)[number];

/**
 * A decrypt result's file. Unknown states and reasons (a newer shell) are
 * `failed`: never `ready`, never fetched.
 */
export function protectedFileState(
  meta: Pick<FileMeta, "state" | "fail_reason">,
): ProtectedFileState {
  switch (meta.state) {
    case "ready":
      return "ready";
    case "pending":
      return "pending";
    case "expired":
      return "unavailable";
    case "failed":
      switch (meta.fail_reason) {
        case "unavailable":
        case "unsupported":
        case "too_large":
        case "malformed":
        case "conflict":
          return meta.fail_reason;
        default:
          return "failed";
      }
    default:
      return "failed";
  }
}
