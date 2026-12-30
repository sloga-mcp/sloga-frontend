import { Accessor, Setter, batch, createSignal } from "solid-js";

import type { E2EEDraftFile, MessageEphemeralSend } from "stoat.js";
import { API, Channel, Client, Message } from "stoat.js";
// The refusal class is read off the namespace rather than named above: the
// Draft specs load this file against a stoat.js stand-in that exports only
// the four names above, and a missing named export fails to link
import * as StoatSdk from "stoat.js";
import { ulid } from "ulid";

import { CONFIGURATION, insecureUniqueId } from "@revolt/common";

import { State } from "..";
// Pure modules, by relative path: the @revolt/client barrel would cycle, and
// the Draft specs load this file under plain node
import { dmMarks, serverRefusedDm } from "../../client/dmMarks.ts";
import type { E2EESendOptions } from "../../client/e2eeEphemeral.ts";
import {
  attachE2EESendOptions,
  isMid,
  isTtl,
  newMid,
  refusedSendError,
} from "../../client/e2eeEphemeral.ts";
import { settleDmMarksFor } from "../../client/encryptedOnlyGuard.ts";
import type { PreparedProtectedFile } from "../../client/protectedAttachmentBridge.ts";
import { ProtectedAttachmentRefused } from "../../client/protectedAttachmentBridge.ts";
import {
  isProtectedSendError,
  waitsForRecovery,
} from "../../client/protectedSendError.ts";
import type { ProtectedNoticeKind } from "../../client/protectedShield.ts";
import { protectedNoticeForError } from "../../client/protectedShield.ts";
import { LEGACY_ONE_SHOT } from "../../common/lib/e2eeSizes.ts";

import { AbstractStore } from ".";
import { LAYOUT_SECTIONS } from "./Layout";
import { uploadFileChunked } from "./chunkedUpload";
import {
  canRetrySendAsIs,
  describeSendError,
  encryptionRequiredSendError,
} from "./draftSendError.ts";
import {
  isProtectedForDraft,
  setProtectedChannelResolver,
} from "./protectedDraftGuard.ts";
import type { SentText } from "./sentTextEcho.ts";
import { isSentTextEcho } from "./sentTextEcho.ts";

/**
 * Attachment upload timeout, in milliseconds. Autumn buffers the whole file,
 * hashes it twice, encrypts it and PUTs it to S3 in one shot before responding,
 * so the wait after the last byte is sent scales with file size.
 */
const UPLOAD_TIMEOUT_BASE = 120e3;
const UPLOAD_TIMEOUT_PER_10MB = 60e3;
const UPLOAD_TIMEOUT_MAX = 30 * 60e3;

/**
 * On Android, files up to this size are read into memory when attached. The
 * picked file is a content URI owned by the gallery app, and some galleries
 * (seen on a Xiaomi) let the preview read succeed but fail the second read
 * the upload needs, so the request dies on the device and never reaches the
 * server. A snapshot taken at attach time is what every later read uses
 * (upload, E2EE preparation, retries). Larger files keep streaming from the
 * original handle to bound memory, and desktop pickers hand over stable disk
 * files, so they are left alone.
 */
const ATTACH_SNAPSHOT_MAX_BYTES = 32_000_000;

/**
 * A snapshot read that takes longer than this (e.g. a cloud-backed gallery
 * item still downloading) is abandoned in favour of the original handle, so
 * one stuck file can't hold up every attachment queued behind it.
 */
const ATTACH_SNAPSHOT_TIMEOUT = 30e3;

/**
 * Whether attachments should be snapshotted on this platform
 */
const snapshotsAttachments = () =>
  typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

export interface DraftData {
  /**
   * Message content
   */
  content?: string;

  /**
   * Message IDs being replied to
   */
  replies?: API.ReplyIntent[];

  /**
   * IDs of cached files
   */
  files?: string[];
}

export type UnsentMessage = {
  /**
   * Idempotency key
   */
  idempotencyKey: string;

  /**
   * Status. `uploading`: its large encrypted files are being streamed or
   * uploaded (or wait their turn); it is not sent until every one is
   * uploaded. `paused`: that upload stopped and can be resumed
   * (`resumeUpload`) or discarded (`discardUpload`); it is not failed.
   */
  status: "sending" | "unsent" | "failed" | "uploading" | "paused";

  /**
   * Encrypted files above `LEGACY_ONE_SHOT`, by their place in `files`:
   * each one's native local id once the engine has it, null before then
   * and for a smaller file. Set while the message has such a file, and
   * kept across retries and a reload (ids only, never bytes or tokens): a
   * retry or Resume uploads the same file under its id, never a new one.
   */
  largeLocalIds?: (string | null)[];

  /**
   * Every large file is uploaded. Until then the message is not sent and
   * its disappearing timer does not run.
   */
  largeUploaded?: true;

  /**
   * Why the upload paused (native `TransferPause` reason). None after a
   * reload: the row then says only that it is paused.
   */
  pauseReason?: string;

  /**
   * Why the last send attempt failed, shown on the failed message
   */
  error?: string;

  /**
   * Why the last protected send failed, as a notice kind (protected errors
   * carry no display copy); `DraftMessage` shows its text
   */
  protectedNotice?: ProtectedNoticeKind;

  /**
   * Count for the notice copy (seat or device cap), if any
   */
  protectedNoticeMax?: number | null;

  /**
   * Protected channels: an earlier try may have sent this message. Said
   * beside whatever a later try ends with, and kept across a reload.
   */
  maybeSent?: true;

  /**
   * Set on every message of a protected channel: how far its send is, while
   * it is `sending`. "uploading" until the message itself starts to go out.
   * After a reload that word counts only together with `uploadNoted`, since
   * this entry reaches the disk a moment late.
   */
  protectedSend?: "uploading" | "posting";

  /**
   * Set on the files half of a split first send once its text half was
   * accepted: how the text went out. The text is never sent again from
   * this entry. Not kept across a reload (files are not either).
   */
  textWent?: "encrypted" | "plain";

  /**
   * Protected channels: the message has files. Kept across a reload, which
   * loses the files themselves: from then on only the bytes the bridge
   * stored under this key may send the message, never its text alone.
   */
  hadFiles?: true;

  /**
   * Protected channels: a send of this message's files may have reached the
   * server. A retry prepares and uploads nothing any more; it re-sends what
   * the bridge stored under this key, or is refused.
   */
  filesPosted?: true;

  /**
   * Protected channels: a reload lost the files and the bridge holds nothing
   * under this key, so it can never be sent. Not kept across a reload: the
   * bridge is asked again then.
   */
  filesLost?: true;

  /**
   * Message id for the encrypted path (`newMid()`), made once for this
   * entry and kept across retries and reloads, so a retry names the same
   * message. Replaced only when the files it went out with are lost (see
   * `midFiles`). Unset on an entry from an older build: made at its next send.
   */
  mid?: string;

  /**
   * Disappearing timer in seconds, when the message is a timed one. Kept on
   * the entry for every retry and across a reload: a timed entry is never
   * sent untimed.
   */
  ttlS?: number;

  /**
   * When the entry was first queued (Unix ms), kept across retries. A timed
   * entry whose timer would have run out by now is dropped, not sent.
   */
  createdAt?: number;

  /**
   * How many prepared encrypted files `mid` last went out with; unset while
   * no send has used it. The files themselves are kept in memory only, so
   * a retry after a reload has none and takes a new `mid`.
   */
  midFiles?: number;

  /**
   * Refused for good: sending it again as it is would be refused the same
   * way, so Retry sends nothing
   */
  permanent?: boolean;

  /**
   * Set when the message itself was removed from the entry (text, replies
   * and files dropped): its timer ran out, or it was deleted, before it was
   * sent. The entry stays as a failed row only to say so.
   */
  dropped?: "expired" | "deleted";
} & DraftData;

/**
 * Outbox entry `error`, and the message of the error `sendDraft` throws,
 * for a first message that has files and no text. Nothing was sent and
 * nothing was uploaded. Stores can't translate, so the UI shows its own
 * copy for this marker. The same string as `draftSendError.ts`'s, which
 * this file can't import under the Draft specs' stand-ins.
 */
export const FIRST_FILE_NEEDS_TEXT_SEND_ERROR = "FirstFileNeedsText";

/**
 * Thrown by `sendDraft` for a first message that has files and no text
 */
export class FirstFileNeedsTextError extends Error {
  constructor() {
    super(FIRST_FILE_NEEDS_TEXT_SEND_ERROR);
    this.name = "FirstFileNeedsTextError";
  }
}

/**
 * Whether a thrown value, or an outbox entry's `error`, says the first
 * message needs text to go with its files
 * @param value Thrown value or stored error
 */
export function isFirstFileNeedsText(value: unknown): boolean {
  if (typeof value === "string") {
    return value === FIRST_FILE_NEEDS_TEXT_SEND_ERROR;
  }
  return (
    (value as { name?: unknown } | null)?.name === "FirstFileNeedsTextError"
  );
}

/**
 * Outbox entry `error` of a timed message whose timer ran out before it was
 * sent. The message is gone from the entry. English: stores can't
 * translate; the row can swap it for translated copy by this constant.
 */
export const TIMED_DRAFT_EXPIRED_SEND_ERROR =
  "The timer on this disappearing message ran out before it could be sent, so it was removed.";

/**
 * Outbox entry `error` of a message deleted before it was sent (the
 * encrypted core refused its id as deleted). The message is gone from the
 * entry.
 */
export const DRAFT_DELETED_SEND_ERROR =
  "This message was deleted before it could be sent, so it was removed.";

/**
 * Message of `DraftNotRetryableError` for an entry refused for good. Like
 * the two above, the row swaps it for translated copy by this constant.
 */
export const DRAFT_NOT_RETRYABLE_SEND_ERROR =
  "This message can't be sent again as it is.";

/**
 * Passed to `retrySend`'s `onError` for an entry that is not sent again:
 * refused for good, or its message was dropped. The entry already says why.
 */
export class DraftNotRetryableError extends Error {
  readonly reason: "permanent" | "expired" | "deleted";

  constructor(reason: "permanent" | "expired" | "deleted") {
    super(
      reason === "expired"
        ? TIMED_DRAFT_EXPIRED_SEND_ERROR
        : reason === "deleted"
          ? DRAFT_DELETED_SEND_ERROR
          : DRAFT_NOT_RETRYABLE_SEND_ERROR,
    );
    this.name = "DraftNotRetryableError";
    this.reason = reason;
  }
}

/**
 * Outbox entry `error` of a message whose large encrypted files can't be
 * uploaded from what this device still holds: a reload lost their bytes
 * and the engine no longer has every one of them (it keeps an unsent one
 * about a day). The message is never sent without them. Like the ones
 * above, the row swaps it for translated copy by this constant.
 */
export const LARGE_UPLOAD_LOST_SEND_ERROR =
  "This upload can't be resumed any more. Attach the file again to send it.";

/**
 * Thrown by a resumed upload that can't go on: its files are gone
 * (`lost`, the entry now says so), or this shell has no way to resume
 * them (`unavailable`, the entry stays paused)
 */
export class LargeUploadResumeError extends Error {
  readonly reason: "lost" | "unavailable";

  constructor(reason: "lost" | "unavailable") {
    super(
      reason === "lost"
        ? LARGE_UPLOAD_LOST_SEND_ERROR
        : "This upload can't be resumed here.",
    );
    this.name = "LargeUploadResumeError";
    this.reason = reason;
  }
}

/**
 * Whether a value is a native local id (a ULID)
 * @param value Value
 */
function isLocalId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
}

/**
 * Whether an entry's large encrypted files are not all uploaded yet: it is
 * not sent, and its disappearing timer does not run. One refused for good
 * waits for nothing: its timer runs.
 * @param entry Outbox entry, or what storage holds for one
 */
export function awaitsLargeUpload(entry: {
  largeLocalIds?: unknown;
  largeUploaded?: unknown;
  permanent?: unknown;
}): boolean {
  return (
    Array.isArray(entry.largeLocalIds) &&
    entry.largeUploaded !== true &&
    entry.permanent !== true
  );
}

/**
 * How long the engine keeps a large encrypted file that was never sent: a
 * day. Mirrors the core's unsent-row prune (`prune_stale_attachments_at`
 * in `e2ee-core/src/attachments.rs`, threshold now - 24 h) and its keep
 * windows for an unsent upload (`UPLOAD_KEEP_SECS` there and
 * `FINISHED_LARGE_KEEP_SECS` in `e2ee-core/src/attachment_stream.rs`).
 * A timed message waiting on such a file keeps its text no longer.
 */
export const LARGE_UPLOAD_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a timed entry waiting on its large files has outlived
 * `LARGE_UPLOAD_KEEP_MS`, counted from when it was queued. One without a
 * usable start has, and so has one queued that far ahead of the clock (a
 * clock set back): its text is never kept open-ended.
 * @param entry Outbox entry, or what storage holds for one
 * @param now Unix ms
 */
export function outlivedLargeUploadKeep(
  entry: { createdAt?: unknown },
  now: number,
): boolean {
  const at = entry.createdAt;
  if (typeof at !== "number" || !Number.isFinite(at)) return true;
  return Math.abs(now - at) >= LARGE_UPLOAD_KEEP_MS;
}

/**
 * Whether an entry is a timed message whose large files are not all
 * uploaded: uploading, paused, or failed in a way Retry can still upload
 * them (one being sent settles with its send). Its timer has not started,
 * so its text is dropped instead once the engine can't have its files any
 * more: past `LARGE_UPLOAD_KEEP_MS`, or a file the engine no longer lists.
 * @param entry Outbox entry
 */
function timedUploadWaiting(entry: UnsentMessage): boolean {
  return (
    entry.ttlS !== undefined &&
    !entry.dropped &&
    entry.status !== "sending" &&
    awaitsLargeUpload(entry)
  );
}

/**
 * Stored large-file ids, checked
 * @param value As read from storage
 * @returns The ids, or null when they are not usable as stored
 */
function restoredLargeIds(value: unknown): (string | null)[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    return null;
  }
  return value.every((id) => id === null || isLocalId(id))
    ? (value as (string | null)[]).slice()
    : null;
}

/**
 * The bridge's paused upload (`E2EEUploadPausedError`), read by shape:
 * importing it from @revolt/client would cycle
 * @param error Thrown value
 * @returns Its reason (none when unreadable), or null for anything else
 */
function uploadPauseOf(error: unknown): { reason?: string } | null {
  const { name, reason } = (error ?? {}) as {
    name?: unknown;
    reason?: unknown;
  };
  if (name !== "E2EEUploadPausedError") return null;
  return typeof reason === "string" && /^[a-z_]{1,32}$/.test(reason)
    ? { reason }
    : {};
}

/**
 * Local ids the bridge's `pendingLargeUploads()` answer lists
 * @param answer Its answer: ids, or rows with `local_id` / `localId`
 */
function pendingIdsOf(answer: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(answer)) return ids;
  for (const item of answer) {
    const row = (item ?? {}) as { local_id?: unknown; localId?: unknown };
    const id = typeof item === "string" ? item : (row.local_id ?? row.localId);
    if (isLocalId(id)) ids.add(id);
  }
  return ids;
}

/**
 * Outbox entry `error` of a timed message in a plain direct message that
 * came back without the server's timer (a server that predates it, or one
 * that dropped it): the message was deleted at once (Slice 2, fail closed).
 * English: stores can't translate; the composer shows its own words.
 */
export const TIMER_NOT_HONORED_SEND_ERROR =
  "This server cannot send disappearing messages yet. The message was deleted.";

/**
 * As `TIMER_NOT_HONORED_SEND_ERROR`, when every delete of the message failed
 */
export const TIMER_NOT_HONORED_UNDELETED_SEND_ERROR =
  "This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.";

/**
 * Thrown by a timed send that went out plain without the server's timer,
 * after the message was deleted (`deleted`), or after every delete failed
 */
export class TimerNotHonoredError extends Error {
  readonly deleted: boolean;

  constructor(deleted: boolean) {
    super(
      deleted
        ? TIMER_NOT_HONORED_SEND_ERROR
        : TIMER_NOT_HONORED_UNDELETED_SEND_ERROR,
    );
    this.name = "TimerNotHonoredError";
    this.deleted = deleted;
  }
}

/**
 * Whether a thrown value is a `TimerNotHonoredError`, by name (the class
 * may come from another copy of this module)
 * @param error Thrown value
 */
export function isTimerNotHonored(
  error: unknown,
): error is TimerNotHonoredError {
  return (error as { name?: unknown } | null)?.name === "TimerNotHonoredError";
}

/** Waits before each delete of a message whose timer the server did not take */
const UNHONORED_DELETE_WAITS_MS = [0, 1_000, 3_000];

/**
 * The server's timer for the plain route of a timed send: `ephemeral` in a
 * 1:1 direct message, nothing anywhere else (the server refuses it there,
 * and `sendDraft` never sends a timed entry there). It rides the same
 * object as the encrypted path's options and each route reads its own: the
 * plain request sends `ephemeral`; the encrypted path carries `ttlS` and
 * refuses an `ephemeral` its options do not match (`e2ee.ts`).
 * @param channel Channel the send is for
 * @param ttlS The entry's timer, if any
 */
export function serverTimerFields(
  channel: Pick<Channel, "type">,
  ttlS: number | null | undefined,
): { ephemeral?: MessageEphemeralSend } {
  return typeof ttlS === "number" && channel.type === "DirectMessage"
    ? { ephemeral: { ttl_s: ttlS } }
    : {};
}

/**
 * A timed send that went out plain must come back with the server's
 * deletion time (`ephemeralExpiresAt`). If it did not (a server that
 * predates the timer, or one that dropped it), the message is deleted at
 * once through the ordinary delete, tried three times, and the send fails
 * with `TimerNotHonoredError`: a timed message is never left to stay. This
 * is the only delete of a sent message on this device. A message that went
 * encrypted is never checked or deleted here: the core keeps its timer, and
 * a server delete of an encrypted message's id must never go out. The
 * bridge is asked whether the id was EVER encrypted on this page
 * (`wasEncryptedMessage`): a short timer can run out while the send settles,
 * and the core's removal takes the row's trust with it.
 * @param client Client (its bridge says whether the message went encrypted)
 * @param sent The message the send resolved with
 * @param ttlS The timer the send asked for, if any
 * @param wait Delay before a delete attempt (specs pass their own)
 * @throws TimerNotHonoredError
 */
export async function enforceSentTimer(
  client: Pick<Client, "e2ee">,
  sent: Pick<Message, "id" | "ephemeralExpiresAt" | "delete">,
  ttlS: number | null | undefined,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  if (typeof ttlS !== "number") return;
  // Read structurally: `wasEncryptedMessage` is the app bridge's, not in
  // the SDK's adapter type
  const bridge = client.e2ee as
    | {
        isEncryptedMessage(id: string): boolean;
        wasEncryptedMessage?(id: string): boolean;
      }
    | null
    | undefined;
  if (
    bridge?.isEncryptedMessage(sent.id) ||
    bridge?.wasEncryptedMessage?.(sent.id)
  ) {
    return;
  }
  const at = sent.ephemeralExpiresAt;
  if (at instanceof Date && Number.isFinite(at.getTime())) return;

  let deleted = false;
  for (const ms of UNHONORED_DELETE_WAITS_MS) {
    if (ms > 0) await wait(ms);
    try {
      await sent.delete();
      deleted = true;
      break;
    } catch {
      // Tried again; the error says so when every try failed
    }
  }
  throw new TimerNotHonoredError(deleted);
}

/**
 * A timed send for a conversation that is not a 1:1 direct message (an
 * entry kept from an older build): refused for good before anything is
 * sent, never sent untimed. Shaped like the encrypted path's refusal
 * (`E2EESendRefusedError`, read by shape) so the outbox and the composer
 * treat it the same way.
 */
function timerOutsideDirectMessage(): Error {
  const error = new Error(
    "Disappearing messages only work in direct messages. Nothing was sent.",
  );
  error.name = "E2EESendError";
  return Object.assign(error, {
    kind: "refused",
    reason: "not_encrypted_dm",
    permanent: true,
    deviceIds: [] as string[],
  });
}

/**
 * The encrypted path's refusal of a send (`E2EESendRefusedError`), read by
 * shape: importing it from @revolt/client would cycle
 * @param error Thrown value
 * @returns Its reason and whether it is for good, or null for anything else
 */
function sendRefusalOf(
  error: unknown,
): { reason: string; permanent: boolean } | null {
  const { name, kind, reason, permanent } = (error ?? {}) as {
    name?: unknown;
    kind?: unknown;
    reason?: unknown;
    permanent?: unknown;
  };
  if (
    name !== "E2EESendError" ||
    kind !== "refused" ||
    typeof reason !== "string"
  ) {
    return null;
  }
  // Anything but an explicit `false` is for good: a refusal must never be
  // retried by accident
  return { reason, permanent: permanent !== false };
}

/**
 * When a timed entry's timer runs out (Unix ms), or undefined for an entry
 * without a timer. A timed entry without a usable start counts as already
 * run out: it is never sent untimed, and never sent late.
 * @param entry Outbox entry
 */
export function timedDraftDeadline(
  entry: Pick<UnsentMessage, "ttlS" | "createdAt">,
): number | undefined {
  if (entry.ttlS === undefined) return undefined;
  if (
    !isTtl(entry.ttlS) ||
    typeof entry.createdAt !== "number" ||
    !Number.isFinite(entry.createdAt)
  ) {
    return -Infinity;
  }
  return entry.createdAt + entry.ttlS * 1000;
}

/**
 * Whether a timed entry's timer has run out
 * @param entry Outbox entry
 * @param now Unix ms
 */
export function isTimedDraftExpired(
  entry: Pick<UnsentMessage, "ttlS" | "createdAt">,
  now: number,
): boolean {
  const deadline = timedDraftDeadline(entry);
  return deadline !== undefined && now >= deadline;
}

/**
 * Whether a send may go out under the entry's existing `mid`. The core
 * takes the same id again only for the same text and the same prepared
 * files, so the id is replaced when the files it went out with are lost
 * (a reload keeps none) or differ, and only then.
 * @param entry The entry's id and how many files it last went out with
 * @param planned Prepared encrypted files this send carries
 * @param kept Prepared files kept in memory for this id, if any
 */
export function canReuseMid(
  entry: Pick<UnsentMessage, "mid" | "midFiles">,
  planned: readonly string[],
  kept: readonly string[] | undefined,
): boolean {
  if (!isMid(entry.mid)) return false;
  // No send has used it yet
  if (entry.midFiles === undefined) return true;
  if (kept) {
    return (
      kept.length === planned.length &&
      kept.every((id, index) => planned[index] === id)
    );
  }
  return entry.midFiles === 0 && planned.length === 0;
}

/**
 * The timer fields of a stored outbox entry, checked. A timer that is not
 * usable as stored drops the message rather than sending it untimed.
 * @param stored Entry as read from storage
 * @param now Unix ms
 * @returns Fields to keep, or `"expired"` when the message must be dropped
 */
export function restoredTiming(
  stored: Partial<Record<keyof UnsentMessage, unknown>>,
  now: number,
): EntryTiming | "expired" {
  const kept: EntryTiming = {};

  if (isMid(stored.mid)) kept.mid = stored.mid;
  if (
    typeof stored.midFiles === "number" &&
    Number.isInteger(stored.midFiles) &&
    stored.midFiles >= 0
  ) {
    kept.midFiles = stored.midFiles;
  }
  if (
    typeof stored.createdAt === "number" &&
    Number.isFinite(stored.createdAt)
  ) {
    kept.createdAt = stored.createdAt;
  }

  // Only a missing key is untimed (a timer is never stored as null). The
  // timer of a message whose large files are not uploaded has not started.
  if (stored.ttlS !== undefined) {
    if (!isTtl(stored.ttlS)) return "expired";
    kept.ttlS = stored.ttlS;
    if (isTimedDraftExpired(kept, now) && !awaitsLargeUpload(stored)) {
      return "expired";
    }
  }

  return kept;
}

/**
 * The failed row left in place of a dropped message: no text, replies or
 * files, and not sent again
 * @param idempotencyKey Entry key
 * @param why Why the message was dropped
 */
function droppedEntry(
  idempotencyKey: string,
  why: "expired" | "deleted",
): UnsentMessage {
  return {
    idempotencyKey,
    content: "",
    status: "failed",
    error:
      why === "expired"
        ? TIMED_DRAFT_EXPIRED_SEND_ERROR
        : DRAFT_DELETED_SEND_ERROR,
    permanent: true,
    dropped: why,
  };
}

/**
 * What an entry's send carries on the encrypted path, before its id is
 * settled
 */
type EntryTiming = Pick<
  UnsentMessage,
  "mid" | "ttlS" | "createdAt" | "midFiles"
>;

/**
 * The adapter's first-send query, read structurally: importing the bridge
 * type from @revolt/client would cycle. True when this send is the first
 * message of an encryptable conversation and has files, so the text must
 * go out first and the files after it.
 */
type FirstSendAdapter = {
  willSplitFirstSend?: (
    channel: Channel,
    draft: { content?: string; files?: readonly unknown[] },
  ) => boolean | Promise<boolean>;
};

/**
 * Attachment preparation with the bridge's extra option, read structurally
 * like `FirstSendAdapter`. `textWentPlain`: the files follow a text message
 * of the same draft that went out unencrypted, so they are not held back
 * for a text message. `largeLocalIds`: by item, the local id a large file
 * already has (it is uploaded under it, never streamed in again);
 * `onLargeLocalId` hands over each one the engine gives a large file.
 * `signal`: aborted, streaming stops and no upload starts.
 */
type PrepareAttachments = (
  channel: Channel,
  items: E2EEDraftFile[],
  options?: {
    textWentPlain?: boolean;
    largeLocalIds?: (string | undefined)[];
    onLargeLocalId?: (index: number, localId: string) => void;
    signal?: AbortSignal;
  },
) => Promise<string[] | null>;

/**
 * The bridge's send modes and this device's E2EE status, read structurally
 * like `PrepareAttachments`
 */
interface SendModeView {
  sendModes?: { get(conversationId: string): unknown };
  status?: {
    get(key: "state"): { enabled?: boolean; published?: boolean } | undefined;
  };
}

/**
 * The bridge's calls for large encrypted files, read structurally like
 * `PrepareAttachments`. `resumeLargeUpload` uploads a file the engine
 * already holds, by its local id, and answers once it is uploaded (at once
 * for one uploaded before).
 */
interface LargeUploadPlane {
  cancelLargeUpload?(localId: string): unknown;
  discardLargeUpload?(localId: string): Promise<unknown>;
  pendingLargeUploads?(): Promise<unknown>;
  resumeLargeUpload?(localId: string): Promise<unknown>;
}

/**
 * What was asked of one large upload while it runs or waits its turn
 */
interface LargeRun {
  /** Stop it and never send it (`settleCancelled`) */
  cancel?: true;
  /** Its entry is gone: send nothing, and drop every file it streams */
  discard?: true;
  /** Local ids the engine gave its files so far */
  ids: string[];
  /** Aborted by Cancel or Discard: streaming stops and no upload starts */
  stop: AbortController;
}

/**
 * Whether a send error is one the composer handles itself, so `sendDraft`
 * throws it on as well as failing the entry: a fail-closed E2EE send, a
 * peer who may no longer be Encrypted-only (the composer asks to confirm),
 * or a timed message the server sent without its timer (deleted; the
 * composer says so). By name, to avoid a dependency cycle into
 * @revolt/client.
 * @param error Thrown value
 */
function reachesComposer(error: unknown): boolean {
  const { name, reason } = (error ?? {}) as {
    name?: unknown;
    reason?: unknown;
  };
  return (
    name === "E2EESendError" ||
    name === "TimerNotHonoredError" ||
    (name === "EncryptedOnlyBlockedError" && reason === "peer-changed")
  );
}

/**
 * `TextFlowFailure` client reasons the bridge only raises before the first
 * POST of a send (or after deleting the stored bytes of an attempt known to
 * have failed): with a fresh key, nothing was delivered. One raised later
 * says so itself (`inDoubt`). Anything not listed (`maybe_unsent`,
 * `unexpected_error`, a reason added later) counts as an unknown outcome.
 */
const UNDELIVERED_CLIENT_REASONS = new Set([
  "files_not_uploaded",
  "files_unknown",
  "invalid_files",
  "not_implemented",
  "flag_stripped",
  "invalid_channel",
  "disposed",
  "malformed_encrypt",
  "empty_message",
  "invalid_flags",
  "invalid_reply",
  "not_allowed",
  "not_capable",
  "join_stalled",
  "welcome_pending",
  "no_group",
  "poisoned",
  "state_unavailable",
  "update_pending",
  "catch_up_incomplete",
  "catch_up_failed",
  "commit_restage_exhausted",
  "create_staged",
  "create_predecessor_unknown",
  "client_outdated",
  "join_failed",
  "publish_in_flight",
  "rejoin_held",
  "server_conflict",
  "signer_removed",
]);

/**
 * The cause of a protected send rejection: `ProtectedSendError.failure`, or
 * the SDK's own refusal thrown before the bridge was reached
 * @param error Thrown value
 * @returns Cause, or null for anything else
 */
function protectedFailureOf(
  error: unknown,
): Record<string, unknown> | Error | null {
  if (isProtectedSendError(error)) {
    const failure = error.failure;
    return typeof failure === "object" && failure !== null
      ? (failure as Record<string, unknown>)
      : null;
  }
  const name = (error as { name?: unknown } | null)?.name;
  return name === "ProtectedChannelUnavailable" ||
    name === "ProtectedFieldRefusedClient"
    ? (error as Error)
    : null;
}

/**
 * Whether a rejected protected send under a FRESH key was certainly not
 * delivered. True only for causes the bridge raises before any POST, or
 * after a definitive refusal (it deletes the stored bytes then); transport
 * failures, `maybe_unsent` and anything unrecognised are unknown outcomes,
 * and so is every cause with `inDoubt`: an earlier try may have landed.
 * Not valid for a retried key: an earlier attempt under it may still be
 * pending in the bridge's store.
 * @param error Thrown value
 * @returns Whether the message is known undelivered
 */
function protectedSendUndelivered(error: unknown): boolean {
  const failure = protectedFailureOf(error);
  if (!failure) return false;

  const { name, source, reason, inDoubt } = failure as Record<string, unknown>;
  if (inDoubt === true) return false;
  if (
    name === "ProtectedChannelUnavailable" ||
    name === "ProtectedFieldRefusedClient"
  ) {
    return true;
  }

  if (source === "server" || source === "native") return true;
  return (
    source === "client" &&
    typeof reason === "string" &&
    UNDELIVERED_CLIENT_REASONS.has(reason)
  );
}

/**
 * The bridge's file calls, read structurally: importing the bridge type from
 * @revolt/client would cycle
 */
interface ProtectedFilePlane {
  prepareProtectedAttachments(
    channelId: string,
    files: File[],
  ): Promise<PreparedProtectedFile[]>;
  checkProtectedBudget(
    channelId: string,
    localIds: string[],
    text: string,
    replies: string[],
  ): Promise<void>;
  uploadProtectedAttachment(
    channelId: string,
    prepared: PreparedProtectedFile,
    opts?: { signal?: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<string>;
}

/**
 * The file calls of a client's bridge
 * @param e2ee Bridge, if any
 * @returns Calls, or null where this shell has none
 */
function protectedFilePlaneOf(e2ee: unknown): ProtectedFilePlane | null {
  const plane = e2ee as Partial<ProtectedFilePlane> | null | undefined;
  return typeof plane?.prepareProtectedAttachments === "function" &&
    typeof plane.checkProtectedBudget === "function" &&
    typeof plane.uploadProtectedAttachment === "function"
    ? (plane as ProtectedFilePlane)
    : null;
}

/**
 * The bridge's way to stop a send, read structurally for the same reason
 */
interface ProtectedSendCanceller {
  cancelProtectedSend?(channelId: string, idempotencyKey: string): void;
}

/**
 * Storage key prefix (`<prefix><idempotency key>`) of the note that only the
 * files of a protected message are on their way, and the message itself is
 * not. Kept apart from the outbox because it has to be gone before the request
 * leaves. Without it (it could not be written, or was cleared) a message that
 * was being sent counts as possibly sent.
 */
const PROTECTED_UPLOAD_KEY_PREFIX = "protected-upload:";

function noteUpload(idempotencyKey: string) {
  try {
    localStorage.setItem(PROTECTED_UPLOAD_KEY_PREFIX + idempotencyKey, "1");
  } catch {
    // Storage full or unavailable: see above
  }
}

function forgetUpload(idempotencyKey: string) {
  try {
    localStorage.removeItem(PROTECTED_UPLOAD_KEY_PREFIX + idempotencyKey);
  } catch {
    // Storage unavailable: nothing was noted either
  }
}

function uploadNoted(idempotencyKey: string): boolean {
  try {
    const key = PROTECTED_UPLOAD_KEY_PREFIX + idempotencyKey;
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/**
 * What a failed protected send knows about its message's files
 */
interface ProtectedFilesOutcome {
  hadFiles: boolean;
  /** A try of this send may have been delivered */
  filesPosted: boolean;
  /** An earlier one may have: refusing this one doesn't say it wasn't */
  wasPosted: boolean;
  /** Nothing is left that could send them */
  filesLost?: boolean;
}

/**
 * Stands for files this session does not hold any more (a reload). The
 * bridge knows no such file, so it re-sends what it stored under the key or
 * refuses; without it the text would go out alone.
 */
const LOST_PROTECTED_FILE = "lost";

/**
 * The bridge's refusal of a send's file list, before it encrypts or posts
 * anything: `files_not_uploaded`, it knows the files but not under which blob
 * id the server has them; `files_unknown`, it does not know them.
 * @param error Thrown value
 * @returns Refusal, or null for anything else
 */
function filesRefusalOf(
  error: unknown,
): "files_not_uploaded" | "files_unknown" | null {
  const { source, reason } = (protectedFailureOf(error) ?? {}) as {
    source?: unknown;
    reason?: unknown;
  };
  if (source !== "client") return null;
  return reason === "files_not_uploaded" || reason === "files_unknown"
    ? reason
    : null;
}

/**
 * What a failed protected send says about its files, by their local ids:
 * `prepared`, native can't use them again; `uploaded`, the server can't. The
 * next send repeats only that step. Anything else keeps both: a file is
 * encrypted again only where its bytes are gone.
 * @param error Thrown value
 * @returns What to repeat, if anything
 */
function spentProtectedFiles(error: unknown): "prepared" | "uploaded" | null {
  const { name, failure } = (error ?? {}) as {
    name?: unknown;
    failure?: { code?: unknown; type?: unknown } | null;
  };
  if (name === "ProtectedAttachmentError") {
    return failure?.code === "files_unknown" ||
      failure?.code === "wrong_state" ||
      failure?.type === "attachment_scope_mismatch"
      ? "prepared"
      : null;
  }

  const refusal = filesRefusalOf(error);
  if (refusal) return refusal === "files_unknown" ? "prepared" : "uploaded";

  const cause = protectedFailureOf(error) as {
    source?: unknown;
    type?: unknown;
    error?: { type?: unknown } | null;
  } | null;
  if (
    cause?.source === "native" &&
    (cause.error?.type === "attachment_unavailable" ||
      cause.error?.type === "attachment_scope_mismatch")
  ) {
    return "prepared";
  }
  return cause?.source === "server" && cause.type === "ProtectedBlobInvalid"
    ? "uploaded"
    : null;
}

/**
 * What the bridge's own second upload of a send's files left of them, by
 * local id (`SendFilesLeft`, on the failure of a send it refused). It says it
 * file by file, so it decides over `spentProtectedFiles`.
 * @param error Thrown value
 * @returns What to repeat for each file, or null where the failure has none
 */
function protectedFilesLeft(
  error: unknown,
): Map<unknown, "nothing" | "uploaded" | "prepared"> | null {
  const left = (protectedFailureOf(error) as { files?: unknown } | null)?.files;
  if (typeof left !== "object" || left === null) return null;
  const { uploaded, uploadAgain, prepareAgain } = left as Record<
    string,
    unknown
  >;
  if (
    !Array.isArray(uploaded) ||
    !Array.isArray(uploadAgain) ||
    !Array.isArray(prepareAgain)
  ) {
    return null;
  }
  return new Map([
    ...uploaded.map((id) => [id, "nothing"] as const),
    ...uploadAgain.map((id) => [id, "uploaded"] as const),
    ...prepareAgain.map((id) => [id, "prepared"] as const),
  ]);
}

/**
 * Notice for a rejected protected send (plan D17)
 * @param error Thrown value
 * @param undelivered Whether the send is known undelivered
 * @param files Whether the message has files
 * @returns Notice kind and its count
 */
function protectedSendNotice(
  error: unknown,
  undelivered: boolean,
  files: boolean,
): [ProtectedNoticeKind, number | null] {
  // Preparing or uploading a file failed: nothing was sent
  const { name: kind } = (error ?? {}) as { name?: unknown };
  if (
    kind === "ProtectedAttachmentError" ||
    kind === "ProtectedAttachmentRefused"
  ) {
    const ui = protectedNoticeForError(error, { op: "upload" });
    return ui.kind === "notice"
      ? [ui.notice, ui.max]
      : ["files_send_failed", null];
  }

  const failure = protectedFailureOf(error);
  const name = (failure as { name?: unknown } | null)?.name;
  if (name === "ProtectedChannelUnavailable") return ["not_available", null];
  if (name === "ProtectedFieldRefusedClient") return ["send_refused", null];

  if (failure) {
    const ui = protectedNoticeForError(failure, { op: "send", files });
    if (ui.kind === "notice" && ui.tag !== "unknown") {
      return [ui.notice, ui.max];
    }
  }

  return [undelivered ? "send_refused" : "maybe_unsent", null];
}

export interface TextSelection {
  /**
   * Draft we should update
   */
  channelId: string;

  /**
   * Start index of text selection
   */
  start: number;

  /**
   * End index of text selection
   */
  end: number;
}

export type TypeDraft = {
  /**
   * All active message drafts
   */
  drafts: Record<string, DraftData>;

  /**
   * Unsent messages
   */
  outbox: Record<string, UnsentMessage[]>;

  /**
   * Message being edited, per channel. Kept per channel so a composer in one
   * window can't start or end an edit in another window's conversation.
   */
  editing?: Record<string, EditingState>;
};

export type EditingState = {
  /**
   * ID of the message being edited, or `true` as a marker for the channel's
   * message list to open the newest own message in the editor
   */
  id: string | true;

  /**
   * Current value of the editor
   */
  content?: string;
};

/**
 * Composer setter that replaces the editor contents (`[text]`) or focuses it
 * (`["_focus"]`). `"unfocused"` replaces without focusing, see `TextEditor2`
 */
export type NodeReplacementSetter = Setter<
  readonly [string | "_focus", "unfocused"?] | undefined
>;

type NodeReplacementEntry = {
  channelId: string;
  setter: NodeReplacementSetter;
};

/**
 * List of image content types
 */
export const ALLOWED_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

/**
 * Message drafts store
 */
export class Draft extends AbstractStore<"draft", TypeDraft> {
  /**
   * Keep track of cached files
   */
  private fileCache: Record<
    string,
    {
      file: File;
      dataUri?: string;
      dimensions?: [number, number];
      autumnId?: string;
      uploadProgress: [Accessor<number>, Setter<number>];
      /**
       * Set once the request body has been fully written to the socket but the
       * server hasn't responded yet. uploadProgress only measures bytes sent,
       * so without this the UI parks at 100% for the whole server-side leg
       * (hashing, encryption, S3 PUT) with no indication anything is happening.
       */
      uploadProcessing: [Accessor<boolean>, Setter<boolean>];
      /**
       * Why the attach-time snapshot read failed, if it did. The upload then
       * falls back to the original handle and will most likely fail the same
       * way, so the reason goes into the error the user sees.
       */
      readError?: string;
      /**
       * Set for a file picked for, or encrypted for, a protected channel: it
       * never takes a plaintext path, whatever that channel says later.
       */
      protectedFor?: string;
      /**
       * This file encrypted for its protected channel, once per file, and
       * whether those bytes are uploaded. Memory only.
       */
      protectedFile?: { prepared: PreparedProtectedFile; uploaded: boolean };
    }
  >;

  /**
   * Stops a protected send, its uploads included, by idempotency key
   */
  private protectedSends = new Map<string, AbortController>();

  /**
   * Keys of the protected sends whose files are being encrypted or uploaded
   */
  private uploadingSignal: [
    Accessor<ReadonlySet<string>>,
    Setter<ReadonlySet<string>>,
  ];

  /**
   * Current text selection
   */
  private textSelection?: TextSelection;

  /**
   * Text most recently taken out of each channel's composer by a send, so
   * the keyboard putting it straight back can be told apart from typing.
   * Memory only: it matters for a couple of seconds.
   */
  private lastSent: Record<string, SentText> = {};

  /**
   * Tail of the queue that attaches files one at a time
   */
  private attachQueue: Promise<void> = Promise.resolve();

  /**
   * Files in that queue, by channel: on their way into its draft
   */
  private attaching = new Map<string, File[]>();

  /**
   * Mounted composers, oldest first. Each window renders its own composer, so
   * the same channel may appear more than once; the newest entry wins.
   */
  private nodeReplacements: NodeReplacementEntry[] = [];

  /**
   * Mirror of `nodeReplacements` read only by `hasNodeReplacement()`, so menus
   * can react to composers mounting. Registration and replacement read the
   * plain array: a composer that registers from inside an effect must not
   * subscribe that effect to every other composer's registration.
   */
  private nodeReplacementsSignal: [
    Accessor<NodeReplacementEntry[]>,
    Setter<NodeReplacementEntry[]>,
  ];

  /**
   * Channels whose composer took focus, per window id, most recent last. A
   * mention from one window's menu must only ever land in that window's
   * composer, never in a conversation open in another window.
   */
  private composerFocus: Record<string, string[]> = {};

  /**
   * Mirror of `composerFocus` read only by `hasNodeReplacement()`, for the
   * same reason as `nodeReplacementsSignal`
   */
  private composerFocusSignal: [
    Accessor<Record<string, string[]>>,
    Setter<Record<string, string[]>>,
  ];

  /**
   * Client the protected-channel wiring was last installed for
   */
  private boundClient?: Client;

  /**
   * Set by `hydrate()`, which runs once every store's saved data is loaded:
   * until then the outbox is not the user's real outbox
   */
  private outboxLoaded = false;

  /**
   * Prepared encrypted files per outbox `mid`, so a retry sends the same
   * ones under the same id (the core refuses other files for that id).
   * Memory only: after a reload there are none, and the retry takes a new
   * id.
   */
  private preparedFiles = new Map<string, string[]>();

  /**
   * Tail of the queue that runs one large encrypted upload at a time across
   * every channel; an entry waiting in it shows as uploading
   */
  private largeQueue: Promise<unknown> = Promise.resolve();

  /**
   * What was asked of each large upload running or queued, by entry `mid`
   */
  private largeRuns = new Map<string, LargeRun>();

  /**
   * Large-file ids of timed messages dropped while the outbox was read
   * back, for the engine to drop once a bridge is bound. Memory only: one
   * lost with the page is pruned by the engine on its own.
   */
  private staleLargeIds: string[] = [];

  /**
   * Disappearing timer picked in each channel's composer, in seconds. Read
   * by `draftTimer()`; plain copy for the send path, signal for readers.
   */
  private draftTimers: Record<string, number> = {};

  /**
   * Mirror of `draftTimers` read only by `draftTimer()`
   */
  private draftTimersSignal: [
    Accessor<Record<string, number>>,
    Setter<Record<string, number>>,
  ];

  /**
   * Construct store
   * @param state State
   */
  constructor(state: State) {
    super(state, "draft");
    this.fileCache = {};
    this.uploadingSignal = createSignal<ReadonlySet<string>>(new Set());
    this.nodeReplacementsSignal = createSignal<NodeReplacementEntry[]>([]);
    this.composerFocusSignal = createSignal<Record<string, string[]>>({});
    this.draftTimersSignal = createSignal<Record<string, number>>({});

    this.getFile = this.getFile.bind(this);
    this.setEditingMessageContent = this.setEditingMessageContent.bind(this);
  }

  /**
   * Hydrate external context
   */
  hydrate(): void {
    // State.hydrate() calls this after loading every store from disk
    this.outboxLoaded = true;

    // Timed entries kept from the last session go when their timer runs out
    for (const channelId of Object.keys(this.get().outbox ?? {})) {
      for (const entry of this.getPendingMessages(channelId)) {
        forgetUpload(entry.idempotencyKey); // read by `clean`, used up
        this.armExpiry(channelId, entry);
      }
    }
    void this.sweepTimedUploads();
  }

  /**
   * Pick the disappearing timer for a channel's next sends (the composer
   * calls this). Each send takes the timer as it is at that moment and keeps
   * it on its outbox entry.
   * @param channelId Channel ID
   * @param ttlS Seconds, or null for no timer
   * @throws RangeError for a timer the encrypted core would refuse: a timer
   * the composer offers is never quietly dropped
   */
  setDraftTimer(channelId: string, ttlS: number | null) {
    if (ttlS !== null && !isTtl(ttlS)) {
      throw new RangeError("Disappearing timer out of range");
    }

    const next = { ...this.draftTimers };
    if (ttlS === null) delete next[channelId];
    else next[channelId] = ttlS;

    this.draftTimers = next;
    this.draftTimersSignal[1](next);
  }

  /**
   * Disappearing timer picked for a channel. Reactive.
   * @param channelId Channel ID
   * @returns Seconds, or null for no timer
   */
  draftTimer(channelId: string): number | null {
    return this.draftTimersSignal[0]()[channelId] ?? null;
  }

  /**
   * Forget what this page holds in memory for the signed-in account: the
   * timers picked in its composers and the encrypted files prepared for its
   * retries. Called when the session ends (sign-out, a revoked session), so
   * the next account to sign in on this page never sends with a timer it
   * did not pick or names files it never prepared.
   */
  forgetSession() {
    this.preparedFiles.clear();
    this.draftTimers = {};
    this.draftTimersSignal[1]({});
  }

  /**
   * Drop every timed entry of a channel whose timer has run out, unless it
   * is being sent right now (its send settles it). The message is removed
   * and a failed row says why.
   * @param channelId Channel ID
   * @returns Whether anything was dropped
   */
  private expireDue(channelId: string): boolean {
    const now = Date.now();
    const due = this.getPendingMessages(channelId).filter(
      (entry) =>
        entry.status !== "sending" &&
        !entry.dropped &&
        !awaitsLargeUpload(entry) &&
        isTimedDraftExpired(entry, now),
    );
    for (const entry of due) {
      this.dropEntry(channelId, entry.idempotencyKey, "expired");
    }
    return due.length > 0;
  }

  /**
   * Check a timed entry again when its timer runs out
   * @param channelId Channel ID
   * @param entry Outbox entry
   */
  private armExpiry(channelId: string, entry: UnsentMessage) {
    // Not while its large files upload: the timer starts once they are up.
    // Until then its text is kept no longer than the engine keeps them.
    if (timedUploadWaiting(entry)) {
      const at = entry.createdAt as number;
      const wait = Number.isFinite(at)
        ? Math.min(
            Math.max(at + LARGE_UPLOAD_KEEP_MS - Date.now(), 0) + 50,
            2 * LARGE_UPLOAD_KEEP_MS,
          )
        : 0;
      const handle = setTimeout(() => this.expireStaleUploads(channelId), wait);
      (handle as unknown as { unref?: () => void }).unref?.();
      return;
    }

    const deadline = timedDraftDeadline(entry);
    if (deadline === undefined || entry.dropped || awaitsLargeUpload(entry)) {
      return;
    }

    // Timers are at most an hour; a little late is fine, early is not
    const wait = Math.min(Math.max(deadline - Date.now(), 0) + 50, 3_700_000);
    const handle = setTimeout(() => this.expireDue(channelId), wait);
    // Never holds a process open (node specs)
    (handle as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Drop every timed entry of a channel whose large files are still
   * waiting and that has outlived `LARGE_UPLOAD_KEEP_MS`
   * @param channelId Channel ID
   */
  private expireStaleUploads(channelId: string) {
    const now = Date.now();
    for (const entry of this.getPendingMessages(channelId)) {
      if (timedUploadWaiting(entry) && outlivedLargeUploadKeep(entry, now)) {
        this.dropTimedUpload(channelId, entry);
      }
    }
  }

  /**
   * Drop a timed message whose large files can't be sent: its upload
   * stops, the engine drops each file, and a failed row says the message
   * was removed (its text is not kept)
   * @param channelId Channel ID
   * @param entry Outbox entry
   */
  private dropTimedUpload(channelId: string, entry: UnsentMessage) {
    const run = entry.mid ? this.largeRuns.get(entry.mid) : undefined;
    if (run) {
      run.discard = true;
      run.stop.abort();
    }

    const ids = (entry.largeLocalIds ?? []).filter(isLocalId);
    const plane = this.largePlane();
    if (typeof plane?.discardLargeUpload === "function") {
      this.discardIds(plane, ids);
    } else {
      this.staleLargeIds.push(...ids);
    }

    this.dropEntry(channelId, entry.idempotencyKey, "expired");
  }

  /**
   * Check the timed entries waiting on large files once the outbox is read
   * back and a bridge is bound. Ids dropped while reading it back go to the
   * engine; an entry past `LARGE_UPLOAD_KEEP_MS` goes; and one a reload
   * left without its bytes goes when the engine no longer lists one of its
   * files as waiting. Never throws; an unreadable answer decides nothing.
   */
  private async sweepTimedUploads(): Promise<void> {
    const plane = this.largePlane();
    if (!this.outboxLoaded || !plane) return;

    if (typeof plane.discardLargeUpload === "function") {
      this.discardIds(plane, this.staleLargeIds.splice(0));
    }

    const outbox = () => Object.keys(this.get().outbox ?? {});
    for (const channelId of outbox()) this.expireStaleUploads(channelId);

    // Paused after a reload, checked against what the engine lists now.
    // Only these: any other still holds its bytes, or is uploading.
    const waiting = (channelId: string) =>
      this.getPendingMessages(channelId).filter(
        (entry) =>
          entry.status === "paused" &&
          timedUploadWaiting(entry) &&
          !(entry.mid && this.largeRuns.has(entry.mid)) &&
          !!this.reloadedLargeIds(entry)?.length,
      );
    const before = new Set(
      outbox().flatMap((channelId) =>
        waiting(channelId).map((entry) => entry.idempotencyKey),
      ),
    );
    if (!before.size || typeof plane.pendingLargeUploads !== "function") {
      return;
    }

    let listed: Set<string>;
    try {
      const answer = await plane.pendingLargeUploads();
      if (!Array.isArray(answer)) return;
      listed = pendingIdsOf(answer);
    } catch {
      return;
    }

    // Paused before the answer was asked for and still paused, so each of
    // its ids was in the engine then if it is anywhere
    for (const channelId of outbox()) {
      for (const entry of waiting(channelId)) {
        if (!before.has(entry.idempotencyKey)) continue;
        const ids = this.reloadedLargeIds(entry) ?? [];
        if (ids.some((id) => !listed.has(id))) {
          this.dropTimedUpload(channelId, entry);
        }
      }
    }
  }

  /**
   * Replace an entry's message with a failed row saying why it is gone. Its
   * files and prepared encrypted files are let go.
   * @param channelId Channel ID
   * @param idempotencyKey Entry key
   * @param why Why the message was dropped
   */
  private dropEntry(
    channelId: string,
    idempotencyKey: string,
    why: "expired" | "deleted",
  ) {
    const entry = this.getPendingMessages(channelId).find(
      (other) => other.idempotencyKey === idempotencyKey,
    );
    if (!entry) return;

    if (entry.mid) this.preparedFiles.delete(entry.mid);
    for (const fileId of entry.files ?? []) this.deleteFile(fileId);

    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).map((other) =>
        other.idempotencyKey === idempotencyKey
          ? droppedEntry(idempotencyKey, why)
          : other,
      ),
    );
  }

  /**
   * Install the protected-channel wiring for a client (plan D9d, D10; W4b
   * audit M4), once per client; a new client (sign-in after sign-out)
   * replaces it. This store is the sole owner of both pieces:
   * - the draft-guard resolver behind `addFile`'s refusal, on every shell;
   * - where the client has a native bridge, the outbox keys its D10 orphan
   *   scan must leave alone (an entry the outbox owns is retried from here).
   *
   * Safe to call from anywhere, any number of times: `NotificationsWorker`
   * calls it at app start (before connect, so `addFile` refuses before the
   * first send) and `sendDraft` calls it as well. A different client
   * replaces the previous one everywhere; no reference to it is kept.
   * @param client Client
   */
  bindClient(client: Client) {
    if (this.boundClient === client) return;
    this.boundClient = client;

    // Files prepared in another session are not this one's
    for (const entry of Object.values(this.fileCache)) {
      entry.protectedFile = undefined;
    }

    setProtectedChannelResolver((channelId) =>
      client.isProtectedChannel(channelId),
    );

    // Structural: importing the bridge type from @revolt/client would cycle
    const e2ee = client.e2ee as unknown as
      | {
          setProtectedOutboxKeys?: (
            accessor: () => ReadonlySet<string>,
          ) => void;
        }
      | undefined;
    try {
      e2ee?.setProtectedOutboxKeys?.(() => this.outboxKeys());
    } catch (error) {
      // Never fails a send: without the keys the orphan scan only defers.
      // Forget the client so the next call registers again.
      this.boundClient = undefined;
      console.error("[protected] outbox keys not registered", {
        name: (error as { name?: unknown } | null)?.name,
      });
    }

    // Timed messages waiting on large files the engine may no longer have
    void this.sweepTimedUploads();
  }

  /**
   * Idempotency keys of every outbox entry, for the bridge's orphan scan.
   * All channels, not only protected ones: the scan only looks up keys a
   * stored protected send carries, and such a key is in the outbox only when
   * this outbox owns that send. Filtering by the protected flag instead
   * could hand the scan a live entry while the flag is still loading.
   * @returns Keys
   * @throws until the outbox is loaded, so the scan defers instead of
   * reading a live entry as an orphan (W4b audit M4)
   */
  private outboxKeys(): ReadonlySet<string> {
    if (!this.outboxLoaded) {
      throw new Error("[protected] draft outbox not loaded");
    }

    const keys = new Set<string>();
    for (const entries of Object.values(this.get().outbox ?? {})) {
      for (const entry of entries ?? []) {
        keys.add(entry.idempotencyKey);
      }
    }

    return keys;
  }

  /**
   * Generate default values
   */
  default(): TypeDraft {
    return {
      drafts: {},
      outbox: {},
      editing: {},
    };
  }

  /**
   * Validate the given data to see if it is compliant and return a compliant object
   */
  clean(input: Partial<TypeDraft>): TypeDraft {
    const drafts: TypeDraft["drafts"] = {};
    const outbox: TypeDraft["outbox"] = {};

    /**
     * Validate replies array is correct
     * @param replies Replies array
     * @returns Validity
     */
    const validateReplies = (replies?: API.ReplyIntent[]) =>
      Array.isArray(replies) &&
      replies.length &&
      !replies.find(
        (x) =>
          typeof x !== "object" ||
          typeof x.id !== "string" ||
          typeof x.mention !== "boolean",
      );

    const messageDrafts = input.drafts;
    if (typeof messageDrafts === "object") {
      for (const channelId of Object.keys(messageDrafts)) {
        const entry = messageDrafts?.[channelId];
        const draft: DraftData = {};

        if (typeof entry?.content === "string" && entry.content) {
          draft.content = entry.content;
        }

        if (validateReplies(entry?.replies)) {
          draft.replies = entry!.replies;
        }

        if (Object.keys(draft).length) {
          drafts[channelId] = draft;
        }
      }
    }

    const pendingMessages = input.outbox;
    if (typeof pendingMessages === "object") {
      for (const channelId of Object.keys(pendingMessages)) {
        const entry = pendingMessages[channelId];
        const messages: UnsentMessage[] = [];

        if (Array.isArray(entry)) {
          for (const message of entry) {
            if (
              typeof message === "object" &&
              ["sending", "unsent", "failed", "uploading", "paused"].includes(
                message.status,
              ) &&
              typeof message.idempotencyKey === "string" &&
              typeof message.content === "string" // shouldn't be enforced once we support caching files
            ) {
              const msg: UnsentMessage = {
                idempotencyKey: message.idempotencyKey,
                content: message.content,
                status: "unsent",
                // TODO: support storing unsent files in local storage
                // files: [..]
              };

              if (validateReplies(message.replies)) {
                msg.replies = message.replies;
              }

              // A protected message's files are gone, but not that it had
              // some: the stored send is the only one left for it
              if (message.hadFiles === true) msg.hadFiles = true;
              if (message.filesPosted === true) msg.filesPosted = true;
              // `protectedNotice`: entries from before the mark had it.
              // One the app was still sending when it closed may be there too,
              // unless both records say that only its files were on their way
              if (
                message.maybeSent === true ||
                message.protectedNotice === "maybe_unsent" ||
                (message.protectedSend !== undefined &&
                  message.status === "sending" &&
                  !(
                    message.protectedSend === "uploading" &&
                    uploadNoted(message.idempotencyKey)
                  ))
              ) {
                msg.maybeSent = true;
              }

              // A refusal for not being encrypted stays on the entry with
              // its marker, so a reload keeps the words and sends nothing
              // by itself
              if (
                typeof message.error === "string" &&
                encryptionRequiredSendError(message.error)
              ) {
                msg.status = "failed";
                msg.error = message.error;
              }

              // A dropped message stays dropped, and a timed entry keeps
              // its id and timer, or is dropped when its timer has run out
              // (or is unreadable): never sent untimed after a reload
              const timing = restoredTiming(message, Date.now());
              if (
                timing === "expired" ||
                message.dropped === "expired" ||
                message.dropped === "deleted"
              ) {
                messages.push(
                  droppedEntry(
                    message.idempotencyKey,
                    message.dropped === "deleted" ? "deleted" : "expired",
                  ),
                );
                continue;
              }
              Object.assign(msg, timing);

              // Refused for good stays refused, with its reason
              if (
                message.permanent === true &&
                message.status === "failed" &&
                typeof message.error === "string"
              ) {
                msg.status = "failed";
                msg.error = message.error;
                msg.permanent = true;
              }

              // A message with large encrypted files keeps their native ids
              // (its files are gone): paused, for Resume to upload and send
              // them, once every one has its id. Else, or with ids not
              // usable as stored, it can never be sent as it was: failed
              // for good, never sent without them.
              if (message.largeLocalIds !== undefined) {
                const ids = restoredLargeIds(message.largeLocalIds);
                if (ids) msg.largeLocalIds = ids;
                if (ids && message.largeUploaded === true) {
                  msg.largeUploaded = true;
                }
                if (!msg.permanent) {
                  if (ids?.every(isLocalId)) {
                    msg.status = "paused";
                    delete msg.error;
                    // A timed one is not kept past the engine's keep window:
                    // its text goes now, its files once a bridge is bound
                    if (
                      timedUploadWaiting(msg) &&
                      outlivedLargeUploadKeep(msg, Date.now())
                    ) {
                      this.staleLargeIds.push(...(ids as string[]));
                      messages.push(
                        droppedEntry(message.idempotencyKey, "expired"),
                      );
                      continue;
                    }
                  } else {
                    msg.status = "failed";
                    msg.error = LARGE_UPLOAD_LOST_SEND_ERROR;
                    msg.permanent = true;
                  }
                }
              }

              messages.push(msg);
            }
          }
        }

        outbox[channelId] = messages;
      }
    }

    // An edit in progress is never restored after a reload: a stale `true`
    // marker would open the editor on the next visit to that channel. The
    // legacy global `editingMessageId` / `editingMessageContent` fields are
    // dropped by omission.
    return {
      drafts,
      outbox,
      editing: {},
    };
  }

  /**
   * Get draft for a channel.
   * @param channelId Channel ID
   */
  getDraft(channelId: string): DraftData {
    return this.get().drafts[channelId] ?? {};
  }

  /**
   * Check whether a channel has a draft.
   * @param channelId Channel ID
   */
  hasDraft(channelId: string) {
    const entry = this.get().drafts[channelId];
    return entry && entry.content!.length > 0;
  }

  /**
   * Set draft for a channel.
   * @param channelId Channel ID
   * @param data Draft content
   */
  setDraft(
    channelId: string,
    data?: DraftData | ((data: DraftData) => DraftData),
  ) {
    if (typeof data === "function") {
      data = data(this.getDraft(channelId));
    }

    if (typeof data === "undefined") {
      console.info("[draft] cleared!");
      return this.clearDraft(channelId);
    }

    console.info("[draft] updated to ", data);
    this.set("drafts", channelId, data);
  }

  /**
   * Clear draft from a channel.
   * @param channelId Channel ID
   */
  clearDraft(channelId: string) {
    const files = this.getDraft(channelId)?.files ?? [];
    for (const file of files) {
      delete this.fileCache[file];
    }

    this.setDraft(channelId, {
      content: "",
      replies: [],
      files: [],
    });
  }

  /**
   * Get the draft for a channel and send it
   * @param client Client
   * @param channel Channel
   * @param existingDraft The existing draft to send
   * @param retryOf Idempotency key of the outbox entry being retried
   */
  async sendDraft(
    client: Client,
    channel: Channel,
    existingDraft?: DraftData,
    retryOf?: string,
  ): Promise<void> {
    // Protected channels (plan D9e) are decided FIRST, from the SDK's own
    // predicate (server flag or local pin, independent of `client.e2ee`),
    // before any pop, Autumn upload or prepareDraftAttachments below
    if (client.isProtectedChannel(channel.id)) {
      return this.sendProtectedDraft(client, channel, existingDraft, retryOf);
    }

    this.bindClient(client);

    // A protected message that has files, should the channel ever stop
    // reading as protected: after a reload the entry holds only its text,
    // which never goes out alone or in the clear
    const leftover = existingDraft as Partial<UnsentMessage> | undefined;
    if (leftover?.hadFiles || leftover?.filesPosted) {
      const error = new StoatSdk.ProtectedFieldRefusedClient("protectedFiles");
      const posted = leftover.filesPosted === true;
      if (retryOf) {
        this.markProtectedFailed(channel.id, retryOf, error, true, {
          hadFiles: true,
          filesPosted: posted,
          wasPosted: posted,
        });
      }
      throw error;
    }

    // The entry's id and timer for the encrypted path: kept from the entry
    // on a retry, the composer's timer on a fresh send
    const timing = this.timingFor(channel.id, existingDraft, retryOf);

    // A retry of an entry refused for good, or of a dropped message, sends
    // nothing; a timed one whose timer has run out is dropped now
    if (retryOf) {
      const refusal = this.notRetryable(channel.id, retryOf);
      if (refusal) throw refusal;
    }

    const draft = existingDraft ?? this.popDraft(channel.id);

    // Large encrypted files whose bytes a reload lost: only their native
    // ids can send the message, never its text alone
    const reloaded = retryOf ? this.reloadedLargeIds(draft) : null;
    if (reloaded && !reloaded.length) {
      this.markLargeLost(channel.id, retryOf!);
      throw new LargeUploadResumeError("lost");
    }

    // Check if this is something we can even send
    if (!reloaded && !draft.content && !draft.files?.length) {
      if (retryOf) this.cancelSend(channel, retryOf);
      return;
    }

    // A file picked for a protected channel takes no path below, should the
    // channel ever stop reading as protected
    if (draft.files?.some((id) => this.fileCache[id]?.protectedFor)) {
      const error = new StoatSdk.ProtectedFieldRefusedClient("protectedFiles");
      // A retried entry shows the protected notice, not the error's name
      if (retryOf) {
        this.markProtectedFailed(channel.id, retryOf, error, true, {
          hadFiles: true,
          filesPosted: false,
          wasPosted: false,
        });
        throw error;
      }
      return this.refuseUnqueued(channel.id, draft, error, existingDraft);
    }

    // A timer goes only into a 1:1 direct message: the server refuses it
    // anywhere else and nothing on this device deletes a plain message. A
    // timed entry for any other conversation is refused for good here,
    // before any split, upload or send, never sent untimed.
    if (timing.ttlS !== undefined && channel.type !== "DirectMessage") {
      return this.refuseUnqueued(
        channel.id,
        draft,
        timerOutsideDirectMessage(),
        existingDraft,
        retryOf,
      );
    }

    // The files half of a split first send (its text already went out) is
    // never split again and never asked for text
    const textWent = (existingDraft as Partial<UnsentMessage> | undefined)
      ?.textWent;

    // First message with files: decided here, before any upload and before
    // attachment preparation. The text goes first and establishes the
    // session; the files follow as a second, encrypted message.
    if (!textWent && draft.files?.length) {
      const adapter = client.e2ee as unknown as FirstSendAdapter | undefined;
      let split: boolean;
      try {
        split = (await adapter?.willSplitFirstSend?.(channel, draft)) === true;
      } catch (error) {
        return this.refuseUnqueued(
          channel.id,
          draft,
          error,
          existingDraft,
          retryOf,
        );
      }

      if (split) {
        // Files with no text can't establish the session: nothing is sent
        if (!draft.content) {
          return this.refuseUnqueued(
            channel.id,
            draft,
            new FirstFileNeedsTextError(),
            existingDraft,
            retryOf,
          );
        }

        return this.sendSplitFirst(client, channel, draft, timing, retryOf);
      }
    }

    // Fail-closed E2EE gate at the shared chokepoint (composer, retrySend,
    // any future caller), BEFORE the outbox entry and BEFORE any plaintext
    // byte reaches the ordinary Autumn store. The adapter decides from
    // native local truth: null ⇒ plaintext path (legacy upload below);
    // string[] ⇒ the files were encrypted natively and uploaded as opaque
    // ciphertext blobs (refs travel inside the envelope); blocked /
    // unverifiable ⇒ throws E2EESendError — never a plaintext fallback.
    let e2eeAttachments: string[] | null;
    const e2ee = client.e2ee as
      | (NonNullable<Client["e2ee"]> & {
          prepareDraftAttachments: PrepareAttachments;
        })
      | undefined;
    // A retry sends the encrypted files its id already went out with, as
    // they are: the core takes the same id only with the same files, and
    // preparing them again would make new ones
    const kept =
      e2ee && timing.mid && draft.files?.length
        ? this.preparedFiles.get(timing.mid)
        : undefined;
    // Large encrypted files are uploaded first, one message at a time across
    // the store, under an entry shown as uploading: it is not sent, and its
    // timer does not start, until every one of them is up
    const large =
      !kept &&
      (!!reloaded || (!!e2ee && this.hasLargeFiles(e2ee, channel, draft)));
    const timerWaited = awaitsLargeUpload({
      largeLocalIds: (draft as Partial<UnsentMessage>).largeLocalIds ?? [],
      largeUploaded: (draft as Partial<UnsentMessage>).largeUploaded,
    });
    let uploadKey: string | undefined;
    try {
      if (large) {
        uploadKey = this.queueUpload(channel.id, draft, timing, retryOf);
        const up = await this.uploadLarge(
          channel,
          e2ee,
          draft,
          uploadKey,
          timing.mid!,
          textWent,
          reloaded,
        );
        // Paused, or its entry deleted: nothing is sent
        if (!up) return;
        e2eeAttachments = up.ids;
        if (e2eeAttachments && timerWaited) timing.createdAt = Date.now();
      } else {
        e2eeAttachments = kept
          ? [...kept]
          : e2ee
            ? await e2ee.prepareDraftAttachments(
                channel,
                this.prepareItems(draft),
                { textWentPlain: textWent === "plain" },
              )
            : null;
      }

      // The text of this split send went out encrypted, so its files go
      // encrypted or not at all: no plain upload below
      if (
        textWent === "encrypted" &&
        draft.files?.length &&
        !e2eeAttachments?.length
      ) {
        throw new Error(
          "The files were not sent: encryption for this chat could not be confirmed",
        );
      }
    } catch (caught) {
      // An upload's entry exists already: it settles that entry
      if (uploadKey) {
        return this.settleUploadFailure(
          client,
          channel,
          draft,
          uploadKey,
          caught,
          timing,
          existingDraft,
          retryOf,
        );
      }

      let error = caught;

      // The adapter saw only now that this is a first message with files
      // (its split answer came before its state had loaded) and refused
      // before any upload. With text to send first, split after all;
      // without text it is the refusal above, in the same form.
      const refusal = caught as { name?: unknown; kind?: unknown } | null;
      if (
        !textWent &&
        refusal?.name === "E2EESendError" &&
        refusal.kind === "first_file"
      ) {
        if (draft.content) {
          return this.sendSplitFirst(client, channel, draft, timing, retryOf);
        }
        error = new FirstFileNeedsTextError();
      }

      // Nothing was queued or sent. A retried entry is still in the outbox
      // (retrySend only marks it "sending"), so put it back as failed
      // rather than letting the message disappear. A fresh send was popped
      // out of the composer above, so it goes back there instead.
      if (retryOf) this.markFailed(channel.id, retryOf, error);
      else if (!existingDraft) this.restoreUnsentDraft(channel.id, draft);
      throw error;
    }

    // The entry's id goes out again only with the same files; otherwise this
    // send takes a new one (never a timed entry without its timer). Settled
    // and kept on the entry before the send: an attempt that fails after
    // the core stored it still holds the id to these files.
    // A message resumed after a reload goes out with its files' ids as kept
    const planned = e2eeAttachments ?? [];
    const send = this.settleMid(timing, planned, kept ?? reloaded ?? undefined);

    // Add message to the outbox, replacing the entry being retried (or the
    // one its upload ran under)
    const replaced = uploadKey ?? retryOf;
    const idempotencyKey = ulid();
    const queued = {
      ...draft,
      idempotencyKey,
      status: "sending",
      mid: send.mid,
      ttlS: send.ttlS,
      createdAt: timing.createdAt,
      midFiles: planned.length,
    } as UnsentMessage;
    if (queued.ttlS === undefined) delete queued.ttlS;
    if (uploadKey) {
      // Its large files' ids stay with it until it is sent; a plain send
      // (the conversation is not encrypted) has none
      const ids = this.entryOf(channel.id, uploadKey)?.largeLocalIds;
      delete queued.pauseReason;
      delete queued.error;
      if (e2eeAttachments && ids) {
        queued.largeLocalIds = [...ids];
        queued.largeUploaded = true;
      } else {
        delete queued.largeLocalIds;
        delete queued.largeUploaded;
      }
    }
    this.set("outbox", channel.id, [
      ...this.getPendingMessages(channel.id).filter(
        (entry) => entry.idempotencyKey !== replaced,
      ),
      queued,
    ]);
    this.armExpiry(channel.id, queued);

    // Try sending the message
    const { content, replies, files } = draft;

    // Construct message object. A timed entry carries the server's timer
    // for the plain route (`serverTimerFields`) and its options for the
    // encrypted one: whichever way it goes, it goes timed or not at all.
    const attachments: string[] = [];
    const data: API.DataMessageSend & {
      e2eeAttachments?: string[];
      ephemeral?: MessageEphemeralSend;
    } = {
      content,
      replies,
      attachments,
      ...serverTimerFields(channel, send.ttlS),
    };

    if (e2eeAttachments?.length) {
      data.e2eeAttachments = e2eeAttachments;
    }

    // On this very object: the encrypted path reads them from what it is
    // handed, and a copy would lose them (they never reach a plain request)
    attachE2EESendOptions(data, send);

    // Both the upload loop and the send itself must share one catch: an upload
    // that throws outside it leaves the outbox entry wedged at "sending"
    // forever with no user-visible error.
    try {
      // Add any files if attached (plaintext path only — for an encrypted
      // conversation they were already uploaded as ciphertext blobs above)
      if (files?.length && !e2eeAttachments) {
        // A plain upload asks the guard first: a refusal throws here,
        // before any byte leaves, and fails the entry below. In a direct
        // message, while the encrypted marks have no answer yet or read
        // an `off` that is not fresh, the marks answer first (bounded); no
        // other chat waits. Asked again before each file and each part of
        // a large one: what is refused meanwhile stops the rest.
        const mayUpload = async () => {
          await settleDmMarksFor(client, channel, "upload");
          client.plainWriteGuard?.(channel, "upload");
        };

        // TODO: allow individual files to be cancelled
        for (const fileId of files) {
          await mayUpload();

          // Prepare for upload
          const body = new FormData();
          const { file, autumnId, uploadProgress, uploadProcessing } =
            this.getFile(fileId);

          // Use ID if already uploaded
          if (autumnId) {
            attachments.push(autumnId);
            continue;
          }

          // Files above the threshold take the chunked path: each part is
          // its own sub-100 MB request (the CDN kills anything larger), with
          // real progress, retry and resume. The returned id is a normal
          // claim-once attachment id.
          if (file.size > CONFIGURATION.CHUNKED_UPLOAD_THRESHOLD) {
            const id = await uploadFileChunked(
              client,
              file,
              (fraction) => uploadProgress[1](fraction),
              (processing) => uploadProcessing[1](processing),
              mayUpload,
            );
            attachments.push(id);
            this.fileCache[fileId].autumnId = id;
            continue;
          }

          body.set("file", file);

          // We have to use XMLHttpRequest because modern fetch duplex streams require QUIC or HTTP/2
          const xhr = new XMLHttpRequest();

          // How the request ended when it never got a response
          let failure: "timeout" | "network" | undefined;
          // Whether the whole body went out before it ended
          let bodySent = false;

          const [success, response] = await new Promise<
            [boolean, { id: string }]
          >((resolve) => {
            xhr.upload.addEventListener("progress", (event) => {
              if (event.lengthComputable) {
                uploadProgress[1](event.loaded / event.total);
              }
            });

            // The body is now fully written to the socket; everything after
            // this is the server hashing, encrypting and storing the file.
            xhr.upload.addEventListener("load", () => {
              bodySent = true;
              uploadProgress[1](1);
              uploadProcessing[1](true);
            });

            xhr.addEventListener("timeout", () => (failure = "timeout"));
            xhr.addEventListener("error", () => (failure = "network"));

            xhr.addEventListener("loadend", () => {
              const ok = xhr.readyState === 4 && xhr.status === 200;

              // Only a real success may claim 100%: a failure that also read
              // "100%" sent users (and us) looking at the server
              if (ok) uploadProgress[1](1);
              uploadProcessing[1](false);
              resolve([ok, xhr.response]);
            });

            xhr.open(
              "POST",
              `${client.configuration!.features.autumn.url}/attachments`,
              true,
            );

            // Neither the browser nor Caddy imposes a timeout here, so without
            // this a stalled S3 write hangs the send indefinitely. Scale with
            // file size — the server-side leg is proportional to it.
            xhr.timeout = Math.min(
              UPLOAD_TIMEOUT_BASE +
                (file.size / 10e6) * UPLOAD_TIMEOUT_PER_10MB,
              UPLOAD_TIMEOUT_MAX,
            );

            const [authHeader, authHeaderValue] = client.authenticationHeader;
            xhr.setRequestHeader(authHeader, authHeaderValue);
            xhr.responseType = "json";

            xhr.send(body);
          });

          // "loadend" fires for error/abort/timeout too, so a non-200 (or no
          // response at all) lands here rather than hanging.
          if (!success) {
            const { readError } = this.getFile(fileId);
            throw new Error(
              xhr.status
                ? `Upload of \`${file.name}\` failed (HTTP ${xhr.status})`
                : failure === "timeout"
                  ? `Upload of \`${file.name}\` timed out`
                  : bodySent
                    ? `Upload of \`${file.name}\` lost its connection after the file was sent`
                    : `Upload of \`${file.name}\` failed before reaching the server (network error, or the file couldn't be read${
                        readError ? `: ${readError}` : ""
                      })`,
            );
          }

          attachments.push(response.id);
          this.fileCache[fileId].autumnId = response.id;
        }
      }

      // TODO: fix bug with backend
      if (!attachments.length) {
        delete data.attachments;
      }

      // Send the message and clear the draft
      const sent = await channel.sendMessage(data, idempotencyKey);

      // A timed message that went out plain without the server's timer is
      // deleted now and fails the entry, before anything is cleared
      await enforceSentTimer(client, sent, send.ttlS);

      if (files) {
        for (const file of files) {
          this.removeFile(channel.id, file);
        }
      }

      // Purged on success, timed or not. Where the timer is enforced follows
      // from where the message went, never from the mode before the send:
      // an encrypted one carries it to the core, a plain one to the server
      // (checked just above). Nothing on this device deletes it later.
      this.preparedFiles.delete(send.mid);
      this.set(
        "outbox",
        channel.id,
        this.getPendingMessages(channel.id).filter(
          (entry) => entry.idempotencyKey !== idempotencyKey,
        ),
      );
    } catch (error) {
      this.markFailed(channel.id, idempotencyKey, error);

      // A fail-closed E2EE send (peer identity change, no usable device,
      // delivery failure) must surface loudly — the message was NOT sent in
      // plaintext. Re-throw so the composer shows the explicit hard error
      // instead of a silent "failed" outbox entry. So is a peer who may no
      // longer be Encrypted-only: the composer asks to confirm, then the
      // failed entry can be retried.
      if (reachesComposer(error)) {
        throw error;
      }
    }
  }

  /**
   * The id and timer a send carries. An outbox entry (a retry, or the files
   * half of a split send) keeps its own; a fresh send takes the timer picked
   * in the channel's composer and gets its id once it is queued.
   * @param channelId Channel ID
   * @param existingDraft Outbox entry being retried, or a draft to send
   * @param retryOf Idempotency key of the outbox entry being retried
   */
  private timingFor(
    channelId: string,
    existingDraft: DraftData | undefined,
    retryOf: string | undefined,
  ): EntryTiming {
    const entry = existingDraft as Partial<UnsentMessage> | undefined;
    if (retryOf) {
      return {
        mid: entry?.mid,
        ttlS: entry?.ttlS,
        // An entry from an older build has none; it has no timer either
        createdAt: entry?.createdAt ?? Date.now(),
        midFiles: entry?.midFiles,
      };
    }

    const ttlS = this.draftTimers[channelId];
    return {
      createdAt: Date.now(),
      ...(ttlS !== undefined ? { ttlS } : {}),
    };
  }

  /**
   * The options a send goes out with: the entry's id when the core will
   * take it again for these files (`canReuseMid`), else a new one, and
   * always the entry's timer. Remembers the prepared files under the id.
   * @param timing The entry's id and timer
   * @param planned Prepared encrypted files this send carries
   * @param kept Prepared files kept for the entry's id, if any
   * @returns Options for `attachE2EESendOptions`
   */
  private settleMid(
    timing: EntryTiming,
    planned: readonly string[],
    kept: readonly string[] | undefined,
  ): E2EESendOptions {
    let mid = timing.mid;
    if (!mid || !canReuseMid(timing, planned, kept)) {
      if (mid) this.preparedFiles.delete(mid);
      mid = newMid();
    }

    if (planned.length) this.preparedFiles.set(mid, [...planned]);
    else this.preparedFiles.delete(mid);

    return timing.ttlS === undefined ? { mid } : { mid, ttlS: timing.ttlS };
  }

  /**
   * Why an outbox entry is not sent again, if it is not: refused for good,
   * its message dropped, or a timed one whose timer has run out (dropped
   * here, and the row says so)
   * @param channelId Channel ID
   * @param idempotencyKey Entry key
   * @returns The error for the caller, or null when it may be sent
   */
  private notRetryable(
    channelId: string,
    idempotencyKey: string,
  ): DraftNotRetryableError | null {
    const entry = this.getPendingMessages(channelId).find(
      (other) => other.idempotencyKey === idempotencyKey,
    );
    if (!entry) return null;

    if (entry.dropped) return new DraftNotRetryableError(entry.dropped);
    if (entry.permanent) return new DraftNotRetryableError("permanent");
    if (!awaitsLargeUpload(entry) && isTimedDraftExpired(entry, Date.now())) {
      this.dropEntry(channelId, idempotencyKey, "expired");
      return new DraftNotRetryableError("expired");
    }

    return null;
  }

  /**
   * Refuse a send that has no outbox entry of its own yet. A retried entry
   * is still in the outbox (retrySend only marks it "sending"), so it goes
   * back to failed; a fresh send was popped out of the composer, so it
   * goes back there.
   * @param channelId Channel ID
   * @param draft Draft being sent
   * @param error Why it is refused
   * @param existingDraft Outbox entry being retried
   * @param retryOf Idempotency key of the outbox entry being retried
   * @throws always, with `error`
   */
  private refuseUnqueued(
    channelId: string,
    draft: DraftData,
    error: unknown,
    existingDraft?: DraftData,
    retryOf?: string,
  ): never {
    if (retryOf) this.markFailed(channelId, retryOf, error);
    else if (!existingDraft) this.restoreUnsentDraft(channelId, draft);
    throw error;
  }

  /**
   * An outbox entry, by key
   * @param channelId Channel ID
   * @param idempotencyKey Entry key
   */
  private entryOf(
    channelId: string,
    idempotencyKey: string,
  ): UnsentMessage | undefined {
    return this.getPendingMessages(channelId).find(
      (entry) => entry.idempotencyKey === idempotencyKey,
    );
  }

  /**
   * Change some fields of an outbox entry (undefined removes one)
   * @param channelId Channel ID
   * @param idempotencyKey Entry key
   * @param patch Fields
   */
  private patchEntry(
    channelId: string,
    idempotencyKey: string,
    patch: Partial<UnsentMessage>,
  ) {
    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).map((entry) => {
        if (entry.idempotencyKey !== idempotencyKey) return entry;
        const next = { ...entry, ...patch };
        for (const [field, value] of Object.entries(patch)) {
          if (value === undefined) delete next[field as keyof UnsentMessage];
        }
        return next;
      }),
    );
  }

  /**
   * Whether a send has encrypted files that take the large route: one
   * above `LEGACY_ONE_SHOT` in a conversation not known to be unencrypted,
   * or an entry that already went that way
   * @param e2ee Bridge
   * @param channel Channel
   * @param draft Draft or outbox entry
   */
  private hasLargeFiles(
    e2ee: object,
    channel: Channel,
    draft: DraftData,
  ): boolean {
    if (channel.type !== "DirectMessage" && channel.type !== "Group") {
      return false;
    }
    if (Array.isArray((draft as Partial<UnsentMessage>).largeLocalIds)) {
      return true;
    }
    if (this.knownPlain(e2ee, channel)) return false;
    return (draft.files ?? []).some(
      (id) => (this.fileCache[id]?.file.size ?? 0) > LEGACY_ONE_SHOT,
    );
  }

  /**
   * Whether a DM or group is known to send unencrypted, read as the
   * composer reads it: its send mode is plaintext, or it has none yet and
   * this device's own status says it is not opted in. Anything not known
   * may go encrypted. Only the route depends on it: preparation decides
   * from native either way and never sends an encrypted chat's file plain.
   * @param e2ee Bridge
   * @param channel Channel
   */
  private knownPlain(e2ee: object, channel: Channel): boolean {
    const conversationId =
      channel.type === "Group" ? channel.id : channel.recipient?.id;
    if (!conversationId) return false;
    const view = e2ee as SendModeView;
    const mode = view.sendModes?.get(conversationId);
    if (mode !== undefined) return mode === "plaintext";
    const status = view.status?.get("state");
    return !!status && !(status.enabled && status.published);
  }

  /**
   * A draft's files as the bridge's preparation takes them
   * @param draft Draft or outbox entry
   */
  private prepareItems(draft: DraftData): E2EEDraftFile[] {
    return (draft.files ?? []).map((fileId) => {
      const entry = this.getFile(fileId);
      return {
        file: entry.file,
        onProgress: (fraction: number) => entry.uploadProgress[1](fraction),
      };
    });
  }

  /**
   * The large-file ids of an entry whose files this page no longer holds
   * (a reload): the only way left to send it
   * @param draft Outbox entry
   * @returns Every file's id; empty when one has none (it can never be
   * sent); null for an entry that holds its files or has no large ones
   */
  private reloadedLargeIds(draft: DraftData): string[] | null {
    const ids = (draft as Partial<UnsentMessage>).largeLocalIds;
    if (!Array.isArray(ids)) return null;
    if (draft.files?.length && draft.files.every((id) => this.fileCache[id])) {
      return null;
    }
    return ids.every(isLocalId) ? [...ids] : [];
  }

  /**
   * Fail an entry for good whose large files can't be uploaded any more
   * @param channelId Channel ID
   * @param idempotencyKey Entry key
   */
  private markLargeLost(channelId: string, idempotencyKey: string) {
    const entry = this.entryOf(channelId, idempotencyKey);
    // A timed one waits for nothing more: removed, its text not kept
    if (entry && entry.ttlS !== undefined) {
      this.dropTimedUpload(channelId, entry);
      return;
    }
    const mid = entry?.mid;
    if (mid) this.preparedFiles.delete(mid);
    this.patchEntry(channelId, idempotencyKey, {
      status: "failed",
      error: LARGE_UPLOAD_LOST_SEND_ERROR,
      permanent: true,
      pauseReason: undefined,
    });
  }

  /**
   * Put a send with large files in the outbox as uploading, before any of
   * them is read. It keeps its key until it is sent, and an id (`mid`)
   * that its actions name it by.
   * @param channelId Channel ID
   * @param draft Draft or outbox entry
   * @param timing The entry's id and timer; gets an id if it has none
   * @param retryOf Key of the entry being retried
   * @returns The entry's key
   */
  private queueUpload(
    channelId: string,
    draft: DraftData,
    timing: EntryTiming,
    retryOf: string | undefined,
  ): string {
    const key = retryOf ?? ulid();
    if (!isMid(timing.mid)) timing.mid = newMid();

    const files = draft.files ?? [];
    const stored = (draft as Partial<UnsentMessage>).largeLocalIds;
    const largeLocalIds =
      Array.isArray(stored) && (!files.length || stored.length === files.length)
        ? [...stored]
        : files.map(() => null);

    const entry = {
      ...draft,
      idempotencyKey: key,
      status: "uploading",
      mid: timing.mid,
      ttlS: timing.ttlS,
      createdAt: timing.createdAt,
      midFiles: timing.midFiles,
      largeLocalIds,
    } as UnsentMessage;
    for (const field of ["ttlS", "midFiles"] as const) {
      if (entry[field] === undefined) delete entry[field];
    }
    delete entry.pauseReason;
    delete entry.error;

    this.set("outbox", channelId, [
      ...this.getPendingMessages(channelId).filter(
        (other) => other.idempotencyKey !== key,
      ),
      entry,
    ]);
    // A timed one's text is not kept past the engine's keep window
    this.armExpiry(channelId, entry);
    return key;
  }

  /**
   * Upload a send's large files, in turn with every other large upload of
   * this store. Preparation gets each large file's id where it has one
   * (uploaded under it, never streamed in again) and hands back each new
   * one; an entry whose files a reload lost is uploaded by its ids alone.
   * @param channel Channel
   * @param e2ee Bridge, if any
   * @param draft Draft or outbox entry
   * @param key Entry key (`queueUpload`)
   * @param mid Entry id
   * @param textWent How the text of a split send went, if it was split
   * @param reloaded Ids of an entry whose files a reload lost
   * @returns The prepared ids (null: the conversation is not encrypted),
   * or null when nothing is to be sent: paused, or the entry is gone
   * @throws what preparation or the upload threw, and when the result
   * would send the message without its large files
   */
  private async uploadLarge(
    channel: Channel,
    e2ee:
      | (LargeUploadPlane & { prepareDraftAttachments: PrepareAttachments })
      | undefined,
    draft: DraftData,
    key: string,
    mid: string,
    textWent: UnsentMessage["textWent"],
    reloaded: string[] | null,
  ): Promise<{ ids: string[] | null } | null> {
    const run: LargeRun = { ids: [], stop: new AbortController() };
    // A run it replaces streams no further
    this.largeRuns.get(mid)?.stop.abort();
    this.largeRuns.set(mid, run);
    // Replaced by a later run for the same entry (Resume after Cancel)
    const superseded = () => this.largeRuns.get(mid) !== run;
    const gone = () => run.discard === true || !this.isPending(channel.id, key);

    const job = this.largeQueue.then(async () => {
      if (run.cancel || gone() || superseded()) return null;
      if (!e2ee) throw new LargeUploadResumeError("unavailable");
      if (reloaded) {
        return { ids: await this.resumeLargeFiles(e2ee, reloaded) };
      }
      const stored = this.entryOf(channel.id, key)?.largeLocalIds ?? [];
      const ids = await e2ee.prepareDraftAttachments(
        channel,
        this.prepareItems(draft),
        {
          textWentPlain: textWent === "plain",
          largeLocalIds: stored.map((id) => id ?? undefined),
          onLargeLocalId: (index, localId) =>
            this.noteLargeLocalId(channel.id, key, run, e2ee, index, localId),
          signal: run.stop.signal,
        },
      );
      return { ids };
    });
    // The next one starts once this one has settled, either way
    this.largeQueue = job.catch(() => {});

    try {
      let up: { ids: string[] | null } | null;
      try {
        up = await job;
      } catch (error) {
        if (superseded() || gone()) return null;
        // Stopped by Cancel: what it threw is the stop, not a failure
        if (run.cancel) {
          this.settleCancelled(channel.id, key, error);
          return null;
        }
        throw error;
      }
      if (superseded()) return null;

      // Deleted meanwhile (`cancelSend`): what it streamed is dropped
      if (gone()) {
        if (!run.discard) this.discardIds(e2ee, run.ids);
        return null;
      }

      // Cancelled, even after its files were up: never sent. Resume uploads
      // them again under their ids, which answers at once.
      if (run.cancel) {
        this.settleCancelled(channel.id, key);
        return null;
      }
      if (!up) return null;

      // Never sent without its large files: not plain, not without one
      const recorded = (this.entryOf(channel.id, key)?.largeLocalIds ?? [])
        .filter(isLocalId)
        .concat(reloaded ?? []);
      const ids = up.ids;
      if (
        ids === null
          ? recorded.length > 0
          : !ids.length || recorded.some((id) => !ids.includes(id))
      ) {
        throw new Error(
          "The files were not sent: encryption for this chat could not be confirmed",
        );
      }
      return up;
    } finally {
      if (!superseded()) this.largeRuns.delete(mid);
    }
  }

  /**
   * Upload the large files of an entry whose bytes a reload lost, by their
   * ids. An id the engine no longer lists as waiting must answer as one
   * uploaded before, or the message can't be sent any more.
   * @param plane Bridge
   * @param ids Every file's id
   * @returns The ids
   * @throws LargeUploadResumeError, or what the upload threw
   */
  private async resumeLargeFiles(
    plane: LargeUploadPlane,
    ids: string[],
  ): Promise<string[]> {
    if (
      typeof plane.resumeLargeUpload !== "function" ||
      typeof plane.pendingLargeUploads !== "function"
    ) {
      throw new LargeUploadResumeError("unavailable");
    }
    const waiting = pendingIdsOf(await plane.pendingLargeUploads());
    for (const id of ids) {
      if (waiting.has(id)) {
        await plane.resumeLargeUpload(id);
        continue;
      }
      try {
        await plane.resumeLargeUpload(id);
      } catch (error) {
        if (uploadPauseOf(error)) throw error;
        throw new LargeUploadResumeError("lost");
      }
    }
    return ids;
  }

  /**
   * Note the local id the engine gave a large file, at its place in the
   * entry. A deleted entry's file is dropped at once, and a cancelled
   * one's upload is stopped.
   * @param channelId Channel ID
   * @param key Entry key
   * @param run The upload
   * @param plane Bridge
   * @param index The file's place in the draft
   * @param localId Its id
   */
  private noteLargeLocalId(
    channelId: string,
    key: string,
    run: LargeRun,
    plane: LargeUploadPlane,
    index: number,
    localId: string,
  ) {
    if (!isLocalId(localId)) return;
    run.ids.push(localId);

    const entry = this.entryOf(channelId, key);
    if (run.discard || !entry) {
      this.discardIds(plane, [localId]);
      return;
    }

    const ids = [...(entry.largeLocalIds ?? [])];
    if (Number.isInteger(index) && index >= 0 && index < ids.length) {
      ids[index] = localId;
      this.patchEntry(channelId, key, { largeLocalIds: ids });
    }

    if (run.cancel) {
      Promise.resolve()
        .then(() => plane.cancelLargeUpload?.(localId))
        .catch(() => {});
    }
  }

  /**
   * Ask the engine to drop large files, without waiting; one it can't drop
   * now it drops on its own within a day
   * @param plane Bridge, if any
   * @param ids Local ids
   */
  private discardIds(plane: LargeUploadPlane | undefined, ids: string[]) {
    for (const id of ids) {
      Promise.resolve()
        .then(() => plane?.discardLargeUpload?.(id))
        .catch(() => {});
    }
  }

  /**
   * The state of an entry whose upload Cancel stopped. With a file the
   * engine holds it is paused, to resume under its ids. With none, nothing
   * is kept in the engine or on the server, so there is nothing to resume:
   * it fails, and Retry sends it again from its files.
   * @param channelId Channel ID
   * @param key Entry key
   * @param error What the stopped upload threw, if it threw
   */
  private settleCancelled(channelId: string, key: string, error?: unknown) {
    const entry = this.entryOf(channelId, key);
    if (!entry) return;
    if (entry.largeLocalIds?.some(isLocalId)) {
      this.patchEntry(channelId, key, {
        status: "paused",
        pauseReason: "cancelled",
        error: undefined,
      });
      return;
    }
    this.patchEntry(channelId, key, {
      status: "failed",
      pauseReason: undefined,
      error: error === undefined ? undefined : describeSendError(error),
    });
  }

  /**
   * Settle the entry of a send whose large upload threw. A pause keeps it
   * paused, never failed. A refusal before any large file was streamed in
   * is a send refused before its entry: the text and files go back to the
   * composer. Anything else fails the entry, which keeps its ids.
   * @param client Client
   * @param channel Channel
   * @param draft Draft or outbox entry
   * @param key Entry key
   * @param caught Thrown value
   * @param timing The entry's id and timer
   * @param existingDraft Outbox entry being retried
   * @param retryOf Key of the entry being retried
   * @throws the error, unless paused or split
   */
  private async settleUploadFailure(
    client: Client,
    channel: Channel,
    draft: DraftData,
    key: string,
    caught: unknown,
    timing: EntryTiming,
    existingDraft: DraftData | undefined,
    retryOf: string | undefined,
  ): Promise<void> {
    const entry = this.entryOf(channel.id, key);
    if (!entry) return;

    const pause = uploadPauseOf(caught);
    if (pause) {
      this.patchEntry(channel.id, key, {
        status: "paused",
        pauseReason: pause.reason,
      });
      return;
    }

    const resume = caught as { name?: unknown; reason?: unknown } | null;
    if (resume?.name === "LargeUploadResumeError") {
      if (resume.reason === "lost") this.markLargeLost(channel.id, key);
      else this.patchEntry(channel.id, key, { status: "paused" });
      throw caught;
    }

    // As for any send: the adapter asks for the text to go first
    let error = caught;
    const textWent = (draft as Partial<UnsentMessage>).textWent;
    const refusal = caught as { name?: unknown; kind?: unknown } | null;
    if (
      !textWent &&
      refusal?.name === "E2EESendError" &&
      refusal.kind === "first_file"
    ) {
      if (draft.content) {
        return this.sendSplitFirst(client, channel, draft, timing, key);
      }
      error = new FirstFileNeedsTextError();
    }

    if (!retryOf && !entry.largeLocalIds?.some(isLocalId)) {
      this.set(
        "outbox",
        channel.id,
        this.getPendingMessages(channel.id).filter(
          (other) => other.idempotencyKey !== key,
        ),
      );
      if (!existingDraft) this.restoreUnsentDraft(channel.id, draft);
      throw error;
    }

    this.markFailed(channel.id, key, error);
    throw error;
  }

  /**
   * Send the first message of an encryptable conversation that has files,
   * as two messages: the text and replies first, under their own key, then
   * the files. The outbox shows one row for each.
   * @param client Client
   * @param channel Channel
   * @param draft Draft with text and files
   * @param timing The draft's id and timer: the text keeps the id (it is
   * text only, as the id may have gone out before), the files get their own,
   * and both keep the timer
   * @param retryOf Idempotency key of the outbox entry being retried
   */
  private async sendSplitFirst(
    client: Client,
    channel: Channel,
    draft: DraftData,
    timing: EntryTiming,
    retryOf?: string,
  ): Promise<void> {
    const { content, replies, files } = draft;
    const textKey = ulid();
    const filesKey = ulid();

    const textSend = this.settleMid(timing, [], undefined);
    const timer = timing.ttlS === undefined ? {} : { ttlS: timing.ttlS };
    const textEntry = {
      content,
      replies,
      idempotencyKey: textKey,
      status: "sending",
      mid: textSend.mid,
      ...timer,
      createdAt: timing.createdAt,
      midFiles: 0,
    } as UnsentMessage;
    const filesEntryQueued = {
      files,
      idempotencyKey: filesKey,
      status: "sending",
      mid: newMid(),
      ...timer,
      createdAt: timing.createdAt,
    } as UnsentMessage;

    this.set("outbox", channel.id, [
      ...this.getPendingMessages(channel.id).filter(
        (entry) => entry.idempotencyKey !== retryOf,
      ),
      textEntry,
      filesEntryQueued,
    ]);
    this.armExpiry(channel.id, textEntry);

    let sent: Message;
    try {
      sent = await channel.sendMessage(
        attachE2EESendOptions(
          { content, replies, ...serverTimerFields(channel, textSend.ttlS) },
          textSend,
        ),
        textKey,
      );
      // The text went plain without the server's timer: deleted now, and
      // the files are not sent (the failed row below keeps them)
      await enforceSentTimer(client, sent, textSend.ttlS);
    } catch (error) {
      // The text did not go, so no file is uploaded. Back to one failed row
      // holding the whole draft: a retry decides the split again.
      const reason = describeSendError(error);
      const pending = this.getPendingMessages(channel.id);
      const textRowLeft = pending.some(
        (entry) => entry.idempotencyKey === textKey,
      );
      this.set(
        "outbox",
        channel.id,
        pending.flatMap((entry): UnsentMessage[] => {
          if (entry.idempotencyKey === textKey) {
            return [{ ...entry, files, status: "failed", error: reason }];
          }
          if (entry.idempotencyKey !== filesKey) return [entry];
          // The text row was cancelled meanwhile: the files row fails alone
          return textRowLeft
            ? []
            : [{ ...entry, status: "failed", error: reason }];
        }),
      );

      // A refusal for good, a dropped message or a timer run out apply to
      // the row that is left, as for a single send
      this.markFailed(channel.id, textRowLeft ? textKey : filesKey, error);

      // Same rule as a single send: an error the composer handles reaches
      // it, anything else is a failed row
      if (reachesComposer(error)) {
        throw error;
      }
      return;
    }

    // The text was accepted: its row goes, and what is left in the outbox
    // is files only, so no retry can send the text a second time. Whether
    // the text went out encrypted is the adapter's answer, never a flag on
    // the message. Not encrypted means the peer could not be reached and
    // this account may still write plain (a refusal would have thrown
    // above): the files then go the way they do today.
    const textWent: UnsentMessage["textWent"] = client.e2ee?.isEncryptedMessage(
      sent.id,
    )
      ? "encrypted"
      : "plain";

    let filesEntry: UnsentMessage | undefined;
    this.set(
      "outbox",
      channel.id,
      this.getPendingMessages(channel.id).flatMap((entry): UnsentMessage[] => {
        if (entry.idempotencyKey === textKey) return [];
        if (entry.idempotencyKey !== filesKey) return [entry];
        filesEntry = { ...entry, textWent };
        return [filesEntry];
      }),
    );

    // The files row was cancelled while the text was sending
    if (!filesEntry) return;

    // Attachment preparation runs again now that the session exists. With
    // encrypted text, anything but prepared encrypted files stops the send.
    // With plain text, preparation is told so and does not ask for text.
    return this.sendDraft(client, channel, filesEntry, filesKey);
  }

  /**
   * Send a draft to a protected channel (plan D9e, D10). The native layer
   * encrypts the text and the files, and the outbox entry's key is the
   * bridge's idempotency key, under which it stores the ciphertext and
   * re-sends the same bytes on a retry.
   * @param client Client
   * @param channel Protected channel
   * @param existingDraft Outbox entry being retried
   * @param retryOf Idempotency key of the outbox entry being retried
   * @throws on every refusal or failed send, with the text and files kept
   */
  private async sendProtectedDraft(
    client: Client,
    channel: Channel,
    existingDraft?: DraftData,
    retryOf?: string,
  ) {
    this.bindClient(client);

    // Protected text exists only in text channels. A protected or pinned id
    // the server relabelled (Thread, Group, DM, SavedMessages) or one not
    // hydrated yet is refused before anything else, Retry included, so it
    // can never reach a plaintext path (S1 audit PB-1 backstop). Nothing is
    // popped: the composer keeps the draft, a retried entry stays failed.
    if (channel.type !== "TextChannel") {
      const error = new StoatSdk.ProtectedChannelUnavailable();
      if (retryOf) this.markProtectedFailed(channel.id, retryOf, error, true);
      throw error;
    }

    // Read, not popped: the composer keeps the draft until the outbox entry
    // below exists
    const draft = existingDraft ?? this.getDraft(channel.id);
    const retried = existingDraft as Partial<UnsentMessage> | undefined;

    // Files go through the bridge's own file calls or not at all: refused
    // here, before the pop, where this shell has none, never stripped. The
    // draft keeps its text and files.
    const plane = protectedFilePlaneOf(client.e2ee);
    if (draft.files?.length && !plane) {
      const error = new StoatSdk.ProtectedFieldRefusedClient("attachments");
      if (retryOf) this.markProtectedFailed(channel.id, retryOf, error, true);
      throw error;
    }

    // A pop leaves files past this in the draft: the message would go out
    // without them
    if ((draft.files?.length ?? 0) > CONFIGURATION.MAX_ATTACHMENTS) {
      const error = new ProtectedAttachmentRefused("too_many");
      if (retryOf) this.markProtectedFailed(channel.id, retryOf, error, true);
      throw error;
    }

    const { content, replies } = draft;
    // Copied: the pop takes the draft's own list
    const files = draft.files?.length ? [...draft.files] : undefined;
    const hadFiles = !!files || retried?.hadFiles === true;

    // Nothing to send. A retried entry is still asked: a message that was
    // files alone has no text, and after a reload no files either, but the
    // bridge may hold its bytes.
    if (!content && !hadFiles && !retryOf) return;

    // One outbox model: the entry exists before the pop and survives a
    // reload (clean() keeps text entries). A retry reuses its key, never a
    // fresh ulid, so the bridge re-sends the ciphertext stored under it.
    const idempotencyKey = retryOf ?? ulid();
    if (hadFiles) noteUpload(idempotencyKey);
    this.set("outbox", channel.id, [
      ...this.getPendingMessages(channel.id).filter(
        (entry) => entry.idempotencyKey !== idempotencyKey,
      ),
      {
        idempotencyKey,
        content: hadFiles ? (content ?? "") : content,
        replies,
        status: "sending",
        protectedSend: hadFiles ? "uploading" : "posting",
        ...(files && { files: [...files] }),
        ...(hadFiles && { hadFiles }),
        ...(retried?.filesPosted && { filesPosted: true }),
        ...((retried?.maybeSent || retried?.filesPosted) && {
          maybeSent: true,
        }),
      } as UnsentMessage,
    ]);

    if (!existingDraft) this.popDraft(channel.id);

    // Everything up to here runs at once, so a second click finds an empty
    // draft and a second retry an entry that is sending
    const stop = new AbortController();
    this.protectedSends.set(idempotencyKey, stop);
    const resend = retried?.filesPosted === true;
    let posted = false;
    let lost = false;
    try {
      if (hadFiles) {
        for (let first = true; ; first = false) {
          if (!first) {
            this.setProtectedSend(channel.id, idempotencyKey, "uploading");
          }
          const protectedFiles = await this.protectedFileIds(
            plane,
            channel.id,
            idempotencyKey,
            { content, replies, files },
            resend,
            stop.signal,
          );
          // Deleted while its files were uploading
          if (!this.isPending(channel.id, idempotencyKey)) {
            files?.forEach((id) => this.deleteFile(id));
            return;
          }

          lost = protectedFiles.includes(LOST_PROTECTED_FILE);
          this.setProtectedSend(channel.id, idempotencyKey, "posting");
          try {
            posted = true;
            await channel.sendMessage(
              { content: content ?? "", replies, protectedFiles },
              idempotencyKey,
            );
            break;
          } catch (error) {
            // Uploaded as far as this draft knew, not as the bridge does
            // (it was refused part of an upload of its own). Refused before
            // anything was encrypted or posted, so the same bytes are
            // uploaded again here, once, and nobody sees it.
            if (
              !first ||
              resend ||
              lost ||
              stop.signal.aborted ||
              filesRefusalOf(error) !== "files_not_uploaded"
            ) {
              throw error;
            }
            posted = false;
            this.resetProtectedFiles(files ?? [], error);
          }
        }
      } else {
        posted = true;
        await channel.sendMessage({ content, replies }, idempotencyKey);
      }
    } catch (error) {
      // Deleted meanwhile: nobody waits for an answer, and the text and
      // files do not come back
      if (!this.isPending(channel.id, idempotencyKey)) {
        files?.forEach((id) => this.deleteFile(id));
        return;
      }

      // An entry with neither text nor files, and nothing stored for it
      if (
        retryOf &&
        !content &&
        !hadFiles &&
        (protectedFailureOf(error) as { reason?: unknown } | null)?.reason ===
          "empty_message"
      ) {
        this.cancelSend(channel, idempotencyKey);
        return;
      }

      // Whether the files may be on the server as a message; then they are
      // never prepared or uploaded again for it
      const filesPosted =
        hadFiles && (resend || (posted && !protectedSendUndelivered(error)));
      if (files && !filesPosted) this.resetProtectedFiles(files, error);

      // Exactly one copy of the text survives, and every rejection reaches
      // the caller (never a silent "failed"):
      // - known undelivered, fresh key: back in the composer, entry deleted;
      // - unknown outcome, or a retried key (an earlier attempt under it may
      //   still be pending in the bridge): a failed entry under the SAME
      //   key, so a retry re-sends the stored bytes. Never put back in the
      //   composer, where a second send would mint a new key and could
      //   duplicate a message that did land.
      // A file that was not prepared or uploaded is a send never posted.
      const undelivered =
        !retryOf && (!posted || protectedSendUndelivered(error));
      // Whether this try, or one before it, may have sent the message. A
      // retry that failed on its own way out says nothing new about it.
      const inDoubt =
        resend ||
        retried?.maybeSent === true ||
        (posted && !protectedSendUndelivered(error));
      if (
        undelivered &&
        !existingDraft &&
        this.restoreProtectedText(channel.id, content ?? "", replies, files)
      ) {
        this.cancelSend(channel, idempotencyKey);
      } else {
        this.markProtectedFailed(channel.id, idempotencyKey, error, !inDoubt, {
          hadFiles,
          filesPosted,
          wasPosted: resend,
          // Nothing stored under the key, and no files to start over with
          filesLost: (lost || resend) && filesRefusalOf(error) !== null,
        });
      }
      throw error;
    } finally {
      this.protectedSends.delete(idempotencyKey);
    }

    this.set(
      "outbox",
      channel.id,
      this.getPendingMessages(channel.id).filter(
        (entry) => entry.idempotencyKey !== idempotencyKey,
      ),
    );

    // After the entry: its row reads the cache
    for (const id of files ?? []) this.deleteFile(id);
  }

  /**
   * The native local ids of a protected message's files: each encrypted
   * once, checked to fit one message BEFORE any upload, then uploaded (the
   * bridge takes two at a time). What an earlier try of the same files got
   * done is not done again.
   * @param plane File calls
   * @param channelId Protected channel
   * @param idempotencyKey Outbox entry's key
   * @param draft Text, replies and file IDs
   * @param resend The files may be on the server already: only name them
   * @param stop Aborted when the entry is deleted
   * @returns Local ids, in draft order
   */
  private async protectedFileIds(
    plane: ProtectedFilePlane | null,
    channelId: string,
    idempotencyKey: string,
    { content, replies, files = [] }: DraftData,
    resend: boolean,
    stop: AbortSignal,
  ): Promise<string[]> {
    const entries = files.map((id) => this.fileCache[id]);
    if (!plane || resend || !entries.length || entries.some((e) => !e)) {
      const held = entries.map((e) => e?.protectedFile?.prepared.localId);
      return held.length && held.every((id) => id !== undefined)
        ? (held as string[])
        : [LOST_PROTECTED_FILE];
    }

    this.setUploading(idempotencyKey, true);
    try {
      const localIds: string[] = [];
      for (const entry of entries) {
        // One call per file: a later file that fails doesn't cost the ones
        // before it
        if (!entry.protectedFile) {
          const [prepared] = await plane.prepareProtectedAttachments(
            channelId,
            [entry.file],
          );
          entry.protectedFor = channelId;
          entry.protectedFile = { prepared, uploaded: false };
          if (stop.aborted) return [];
        }
        localIds.push(entry.protectedFile.prepared.localId);
      }

      await plane.checkProtectedBudget(
        channelId,
        localIds,
        content ?? "",
        (replies ?? []).map((reply) => reply.id),
      );
      if (stop.aborted) return [];

      const failures: unknown[] = [];
      await Promise.all(
        entries.map(async (entry) => {
          const file = entry.protectedFile!;
          const [, setProgress] = entry.uploadProgress;
          const [, setProcessing] = entry.uploadProcessing;
          if (file.uploaded) return setProgress(1);

          setProgress(0);
          try {
            await plane.uploadProtectedAttachment(channelId, file.prepared, {
              signal: stop,
              onProgress: (fraction) => {
                setProgress(fraction);
                setProcessing(fraction >= 1);
              },
            });
            file.uploaded = true;
            setProgress(1);
          } catch (error) {
            // The first failure is the one reported; the others run to their
            // end, so the next try has them. Stopping one here would not
            // stop it inside the Android shell: a late answer could then put
            // another blob id on a file that is being uploaded again.
            failures.push(error);
          } finally {
            setProcessing(false);
          }
        }),
      );
      if (failures.length) throw failures[0];
      return localIds;
    } finally {
      this.setUploading(idempotencyKey, false);
    }
  }

  /**
   * Note that a protected send's files are, or are no longer, being encrypted
   * or uploaded
   * @param idempotencyKey Outbox entry's key
   * @param uploading Whether they are
   */
  private setUploading(idempotencyKey: string, uploading: boolean) {
    const [keys, setKeys] = this.uploadingSignal;
    const next = new Set(keys());
    if (uploading) next.add(idempotencyKey);
    else next.delete(idempotencyKey);
    setKeys(next);
  }

  /**
   * Whether a protected send's files are being encrypted or uploaded: it can
   * still be stopped with nothing sent
   * @param idempotencyKey Outbox entry's key
   */
  isUploading(idempotencyKey: string): boolean {
    return this.uploadingSignal[0]().has(idempotencyKey);
  }

  /**
   * Files a retry of a protected entry would upload, for the file policy. None
   * for an entry that may be on the server already: it is only asked after.
   * @param channelId Channel ID
   * @param idempotencyKey Outbox entry's key
   * @returns File IDs
   */
  filesToUpload(channelId: string, idempotencyKey: string): string[] {
    const entry = this.getPendingMessages(channelId).find(
      (entry) => entry.idempotencyKey === idempotencyKey,
    );
    return entry?.hadFiles && !entry.filesPosted
      ? (entry.files ?? []).filter((id) => this.fileCache[id])
      : [];
  }

  /**
   * Forget the part of a failed send's files that can't be used again
   * @param files File IDs
   * @param error Thrown value
   */
  private resetProtectedFiles(files: string[], error: unknown) {
    const left = protectedFilesLeft(error);
    const all = spentProtectedFiles(error);
    for (const id of files) {
      const entry = this.fileCache[id];
      if (!entry?.protectedFile) continue;
      // A file the list does not name is uploaded again, never trusted
      const spent = left
        ? (left.get(entry.protectedFile.prepared.localId) ?? "uploaded")
        : all;
      if (spent === "nothing") entry.protectedFile.uploaded = true;
      else if (spent === "uploaded") entry.protectedFile.uploaded = false;
      else if (spent === "prepared") entry.protectedFile = undefined;
    }
  }

  /**
   * Record how far a protected send is. Leaving "uploading" takes the note
   * back at once, before the request goes out: the entry is written to the
   * disk only a moment later.
   * @param channelId Channel ID
   * @param idempotencyKey Idempotency key
   * @param phase What starts now
   */
  private setProtectedSend(
    channelId: string,
    idempotencyKey: string,
    phase: "uploading" | "posting",
  ) {
    if (phase === "uploading") noteUpload(idempotencyKey);
    else forgetUpload(idempotencyKey);
    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).map((entry) =>
        entry.idempotencyKey === idempotencyKey
          ? { ...entry, protectedSend: phase }
          : entry,
      ),
    );
  }

  /**
   * Whether an outbox entry still exists
   * @param channelId Channel ID
   * @param idempotencyKey Idempotency key
   */
  private isPending(channelId: string, idempotencyKey: string) {
    return this.getPendingMessages(channelId).some(
      (entry) => entry.idempotencyKey === idempotencyKey,
    );
  }

  /**
   * Mark a protected outbox entry as failed, with a notice kind as the
   * reason, or as unsent where it only has to wait for this device's own
   * recovery of the channel: nothing was tried then, so what is known of an
   * earlier try stays as it is. No `error` text: protected errors carry no
   * display copy, and `describeSendError` would show their identifier.
   * @param channelId Channel ID
   * @param idempotencyKey Idempotency key
   * @param error Thrown value
   * @param undelivered False when this try, or one before it, may have sent
   * the message; an entry marked so by an earlier one stays marked
   * @param files What is known about the message's files
   */
  private markProtectedFailed(
    channelId: string,
    idempotencyKey: string,
    error: unknown,
    undelivered: boolean,
    files?: ProtectedFilesOutcome,
  ) {
    forgetUpload(idempotencyKey);
    const waits = waitsForRecovery(error);
    const [notice, max] =
      !waits && files?.wasPosted && protectedSendUndelivered(error)
        ? (["maybe_unsent", null] as const)
        : protectedSendNotice(error, undelivered, files?.hadFiles === true);
    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).map((entry) =>
        entry.idempotencyKey === idempotencyKey
          ? {
              ...entry,
              status: waits ? "unsent" : "failed",
              error: undefined,
              protectedNotice: notice,
              protectedNoticeMax: max,
              ...(files?.filesPosted && { filesPosted: true as const }),
              ...(files?.filesLost && { filesLost: true as const }),
              ...((!undelivered || notice === "maybe_unsent") && {
                maybeSent: true as const,
              }),
            }
          : entry,
      ),
    );
  }

  /**
   * Put the text and files of an undelivered protected send back in the
   * composer, unless the user has started something new since
   * @param channelId Channel ID
   * @param content Text that was sent
   * @param replies Replies that were sent
   * @param files Files that were sent
   * @returns Whether they went back
   */
  private restoreProtectedText(
    channelId: string,
    content: string,
    replies?: API.ReplyIntent[],
    files?: string[],
  ): boolean {
    const current = this.getDraft(channelId);
    if (current.content) return false;
    if (files && current.files?.length) return false;

    // Going back on purpose: not an echo of the send
    delete this.lastSent[channelId];

    this.setDraft(channelId, {
      ...current,
      content,
      replies: current.replies?.length ? current.replies : replies,
      ...(files && { files: [...files] }),
    });

    // Files alone have no text to show
    if (!content) return true;

    // A mounted composer shows the editor, not the draft: write it there
    // too (it was emptied by the pop, so this is the whole text)
    this.replaceNode(channelId, [content]);
    return true;
  }

  /**
   * Put a popped draft that never reached the outbox back in the composer.
   * Its files go back in front of any added since; its text only if the
   * user has not typed something new in the meantime.
   * @param channelId Channel ID
   * @param draft Popped draft
   */
  private restoreUnsentDraft(channelId: string, draft: DraftData) {
    const current = this.getDraft(channelId);
    const restoreText = !current.content && !!draft.content;

    // Going back on purpose: not an echo of the send
    if (restoreText) delete this.lastSent[channelId];

    this.setDraft(channelId, {
      ...current,
      content: restoreText ? draft.content : current.content,
      replies: current.replies?.length ? current.replies : draft.replies,
      files: [...(draft.files ?? []), ...(current.files ?? [])],
    });

    // A mounted composer shows the editor, not the draft: write it there too
    if (restoreText) this.replaceNode(channelId, [draft.content!]);
  }

  /**
   * Whether text the composer just reported is the message that was sent a
   * moment ago coming back, rather than something the user typed. An
   * Android keyboard can commit its stale copy of the text into the field
   * that the send just emptied (see `sentTextEcho.ts`).
   * @param channelId Channel ID
   * @param content Composer text after the change
   * @returns Whether the change should be dropped
   */
  isSentTextEcho(channelId: string, content: string): boolean {
    return isSentTextEcho(
      this.lastSent[channelId],
      this.getDraft(channelId).content ?? "",
      content,
      Date.now(),
    );
  }

  /**
   * Remove required objects for sending a new message
   * @param channelId Channel ID
   * @returns Object with all required data
   */
  popDraft(channelId: string) {
    const { content, replies, files } = this.getDraft(channelId);

    if (content) this.lastSent[channelId] = { content, at: Date.now() };

    this.setDraft(channelId, {
      content: "",
      replies: [],
      files: files?.splice(CONFIGURATION.MAX_ATTACHMENTS),
    });

    return {
      content,
      replies,
      files: files?.slice(0, CONFIGURATION.MAX_ATTACHMENTS),
    };
  }

  /**
   * Retry sending a message in a channel
   * @param client Client
   * @param channel Channel
   * @param idempotencyKey Idempotency key
   * @param onError Called with the reason if the retry fails; the entry is
   * already back in the outbox as failed by then
   */
  retrySend(
    client: Client,
    channel: Channel,
    idempotencyKey: string,
    onError?: (error: unknown) => void,
  ) {
    batch(() => {
      const draft = this.getPendingMessages(channel.id).find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      );
      // TODO: validation?
      if (
        !draft ||
        draft.status === "sending" ||
        draft.status === "uploading"
      ) {
        return;
      }

      // Files that wait for a text message: refused again until text is
      // added, so a retry asks nothing and sends nothing. An entry refused
      // for not being encrypted is retried like any other: sendDraft runs
      // every check again, so the retry cannot go out unencrypted where
      // that is refused.
      if (!canRetrySendAsIs(draft.error)) {
        onError?.(new FirstFileNeedsTextError());
        return;
      }

      // Refused for good, or its message dropped: sends nothing. A timed
      // entry whose timer ran out is dropped here instead of being sent.
      const refusal = this.notRetryable(channel.id, idempotencyKey);
      if (refusal) {
        onError?.(refusal);
        return;
      }

      // The entry stays in the outbox, shown as sending, until sendDraft
      // queues its replacement; a send refused before that (the E2EE gate)
      // marks it failed again instead of losing the message.
      this.set(
        "outbox",
        channel.id,
        this.getPendingMessages(channel.id).map((entry) =>
          entry.idempotencyKey === idempotencyKey
            ? { ...entry, status: "sending" }
            : entry,
        ),
      );

      // sendDraft's shared E2EE gate re-runs on retry: a conversation that
      // became encrypted since the original send re-routes the files down
      // the encrypted path (never a plaintext upload), and a blocked /
      // unverifiable state rejects the retry outright. Without a handler,
      // swallow the rejection so it doesn't surface as an unhandled one —
      // the fail-closed refusal already prevented any plaintext upload.
      this.sendDraft(client, channel, draft, idempotencyKey).catch(
        (error: unknown) => onError?.(error),
      );
    });
  }

  /**
   * Cancel sending a message in a channel
   * @param channel Channel
   * @param idempotencyKey Idempotency key
   */
  cancelSend(channel: Channel, idempotencyKey: string) {
    // Protected sends only: uploads still running for it stop (what they
    // left on the server is never claimed and expires there), and so does
    // the bridge's send, before it encrypts or posts again
    const running = this.protectedSends.get(idempotencyKey);
    running?.abort();

    const mid = this.getPendingMessages(channel.id).find(
      (entry) => entry.idempotencyKey === idempotencyKey,
    )?.mid;
    if (mid) this.preparedFiles.delete(mid);

    this.set(
      "outbox",
      channel.id,
      this.getPendingMessages(channel.id).filter(
        (entry) => entry.idempotencyKey !== idempotencyKey,
      ),
    );
    forgetUpload(idempotencyKey);

    if (running) {
      const e2ee = this.boundClient?.e2ee as unknown as
        | ProtectedSendCanceller
        | undefined;
      e2ee?.cancelProtectedSend?.(channel.id, idempotencyKey);
    }
  }

  /**
   * The outbox entry with this `mid`, and its channel
   * @param mid Entry id
   */
  private entryByMid(
    mid: string,
  ): { channelId: string; entry: UnsentMessage } | null {
    for (const [channelId, entries] of Object.entries(
      this.get().outbox ?? {},
    )) {
      const entry = (entries ?? []).find((other) => other.mid === mid);
      if (entry) return { channelId, entry };
    }
    return null;
  }

  /**
   * The bridge's calls for large files
   */
  private largePlane(): LargeUploadPlane | undefined {
    return (this.boundClient?.e2ee ?? undefined) as
      | LargeUploadPlane
      | undefined;
  }

  /**
   * Resume a paused upload (Resume on the row): its large files are
   * uploaded under the ids they have, then the message is sent. After a
   * reload only those ids can send it; when the engine no longer has every
   * file the entry fails for good, saying so. A timed message is removed
   * instead, as it is once past `LARGE_UPLOAD_KEEP_MS`.
   * @param mid Entry id
   * @throws what stopped it; a pause is not thrown (the entry says it)
   */
  async resumeUpload(mid: string): Promise<void> {
    const found = this.entryByMid(mid);
    if (found?.entry.status !== "paused") return;
    const { channelId, entry } = found;

    // A timed message past the engine's keep window is removed, not sent
    if (
      timedUploadWaiting(entry) &&
      outlivedLargeUploadKeep(entry, Date.now())
    ) {
      this.dropTimedUpload(channelId, entry);
      return;
    }

    const client = this.boundClient;
    const channel = client?.channels.get(channelId);
    if (!client || !channel) throw new LargeUploadResumeError("unavailable");

    // At once, so a second press finds it uploading
    this.patchEntry(channelId, entry.idempotencyKey, {
      status: "uploading",
      pauseReason: undefined,
    });
    try {
      await this.sendDraft(client, channel, entry, entry.idempotencyKey);
    } finally {
      // Refused before its upload started: paused again, not stuck
      if (
        !this.largeRuns.has(mid) &&
        this.entryOf(channelId, entry.idempotencyKey)?.status === "uploading"
      ) {
        this.patchEntry(channelId, entry.idempotencyKey, { status: "paused" });
      }
    }
  }

  /**
   * Stop an upload (Cancel on the row): streaming stops, the engine stops
   * the upload, and the entry is never sent until resumed. It is paused,
   * or failed when no file reached the engine (`settleCancelled`).
   * @param mid Entry id
   */
  async cancelUpload(mid: string): Promise<void> {
    const found = this.entryByMid(mid);
    if (found?.entry.status !== "uploading") return;
    const { channelId, entry } = found;

    const run = this.largeRuns.get(mid);
    if (run) {
      run.cancel = true;
      run.stop.abort();
    }
    this.settleCancelled(channelId, entry.idempotencyKey);

    const plane = this.largePlane();
    for (const id of (entry.largeLocalIds ?? []).filter(isLocalId)) {
      await plane?.cancelLargeUpload?.(id);
    }
  }

  /**
   * Drop an upload and its message (Discard on the row): the engine drops
   * each large file, then the entry goes. A file it could not drop keeps
   * the entry.
   * @param mid Entry id
   * @throws what the engine threw
   */
  async discardUpload(mid: string): Promise<void> {
    const found = this.entryByMid(mid);
    if (!found) return;
    const { channelId, entry } = found;
    const key = entry.idempotencyKey;

    const ids = (entry.largeLocalIds ?? []).filter(isLocalId);
    const plane = this.largePlane();
    if (ids.length && typeof plane?.discardLargeUpload !== "function") {
      throw new LargeUploadResumeError("unavailable");
    }

    // Its streaming stops now; an id the engine reports after this is
    // dropped as it comes (`noteLargeLocalId`)
    const run = this.largeRuns.get(mid);
    if (run) {
      run.discard = true;
      run.stop.abort();
    }
    try {
      for (const id of ids) await plane!.discardLargeUpload!(id);
    } catch (error) {
      // Kept, stopped as by Cancel; one whose upload ended meanwhile is
      // paused
      if (run) {
        delete run.discard;
        run.cancel = true;
      }
      if (
        !this.largeRuns.has(mid) &&
        this.entryOf(channelId, key)?.status === "uploading"
      ) {
        this.patchEntry(channelId, key, { status: "paused" });
      }
      throw error;
    }

    this.preparedFiles.delete(mid);
    for (const fileId of this.entryOf(channelId, key)?.files ?? []) {
      this.deleteFile(fileId);
    }
    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).filter(
        (other) => other.idempotencyKey !== key,
      ),
    );
  }

  /**
   * Mark an outbox entry as failed
   * @param channelId Channel ID
   * @param idempotencyKey Idempotency key
   * @param error Why the send failed
   */
  private markFailed(
    channelId: string,
    idempotencyKey: string,
    error: unknown,
  ) {
    // The server refused a plain send because the direct message carries
    // its encrypted mark: the app's marks learn it (`dmMarks.ts`). A send
    // the server refused, fresh or retried, is marked failed here once.
    if (serverRefusedDm(error)) dmMarks().noteServerRefusedDm(channelId);

    // The encrypted core refused the id as deleted or run out: the message
    // is gone, so it leaves the entry
    const refusal = sendRefusalOf(error);
    if (
      refusal?.reason === "mid_deleted" ||
      refusal?.reason === "mid_expired"
    ) {
      this.dropEntry(
        channelId,
        idempotencyKey,
        refusal.reason === "mid_deleted" ? "deleted" : "expired",
      );
      return;
    }

    // Refused for good: kept with its reason, never sent again as it is. So
    // is a timed message the server sent without its timer: it went out
    // and was deleted (or could not be), and the same server would do the
    // same again. The text stays on the row to copy until its timer runs out.
    const notHonored = isTimerNotHonored(error);
    const permanent = refusal?.permanent === true || notHonored;
    if (permanent) {
      const mid = this.getPendingMessages(channelId).find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      )?.mid;
      if (mid) this.preparedFiles.delete(mid);
    }

    this.set(
      "outbox",
      channelId,
      this.getPendingMessages(channelId).map((entry) =>
        entry.idempotencyKey === idempotencyKey
          ? {
              ...entry,
              status: "failed",
              // A refusal is stored by reason, never as the bridge's
              // English: the row puts translated words to it
              error: refusal
                ? refusedSendError(refusal.reason)
                : notHonored
                  ? error.message
                  : describeSendError(error),
              ...(permanent ? { permanent: true } : {}),
            }
          : entry,
      ),
    );

    // A timed entry whose timer ran out while it was sending goes now
    this.expireDue(channelId);
  }

  /**
   * Get all pending messages
   * @param channelId Channel Id
   * @returns Pending messages
   */
  getPendingMessages(channelId: string) {
    return this.get().outbox[channelId] ?? [];
  }

  /**
   * Set the current text selection
   * @param channelId Channel Id
   * @param start Start index
   * @param end End index
   */
  setSelection(channelId: string, start: number, end: number) {
    this.textSelection = {
      channelId,
      start,
      end,
    };
  }

  /**
   * Insert text into the current selection
   * @param string Text
   */
  insertText(string: string) {
    if (this.textSelection) {
      const content = this.getDraft(this.textSelection.channelId).content ?? "";
      const startStr = content.slice(0, this.textSelection.start);
      const endStr = content.slice(this.textSelection.end, content.length);

      this.setDraft(this.textSelection.channelId, (draft) => ({
        ...draft,
        content: startStr + string + endStr,
      }));

      const pasteEndIdx = startStr.length + string.length;
      this.textSelection = {
        ...this.textSelection,
        start: pasteEndIdx,
        end: pasteEndIdx,
      };
    }
  }

  /**
   * Reset and clear all drafts.
   */
  reset() {
    this.set("drafts", {});
  }

  /**
   * Add a reply to the given message
   * @param message Message
   * @param selfId Own user ID
   */
  addReply(message: Message, selfId: string) {
    this.replaceNode(message.channelId, ["_focus"]);

    // Ignore if reply already exists
    if (
      this.getDraft(message.channelId).replies?.find(
        (reply) => reply.id === message.id,
      )
    ) {
      return;
    }

    if (
      (this.getDraft(message.channelId).replies?.length ?? 0) >=
      CONFIGURATION.MAX_REPLIES
    ) {
      return;
    }

    // We should not mention ourselves, otherwise use previous mention state
    const shouldMention =
      message.authorId !== selfId &&
      this.state.layout.getSectionState(LAYOUT_SECTIONS.MENTION_REPLY);

    // Update the draft with new reply
    this.setDraft(message.channelId, (data) => ({
      replies: [
        ...(data.replies ?? []),
        {
          id: message.id,
          mention: shouldMention,
        },
      ],
    }));
  }

  /**
   * Toggle reply mention
   *
   * This has a side-effect of updating the MENTION_REPLY section state!
   * @param channelId Channel ID
   * @param messageId Message ID
   */
  toggleReplyMention(channelId: string, messageId: string) {
    this.setDraft(channelId, (data) => ({
      replies: data.replies?.map((reply) => {
        if (reply.id === messageId) {
          // Save current mention reply state as new default
          this.state.layout.setSectionState(
            LAYOUT_SECTIONS.MENTION_REPLY,
            !reply.mention,
          );

          return { ...reply, mention: !reply.mention };
        }

        return reply;
      }),
    }));
  }

  /**
   * Remove a reply by message ID from a channel draft
   * @param channelId Channel ID
   * @param messageId Message ID
   */
  removeReply(channelId: string, messageId: string) {
    this.setDraft(channelId, (data) => ({
      replies: data.replies?.filter((reply) => reply.id !== messageId),
    }));
  }

  /**
   * Create a cache entry for a file and probe image dimensions
   * @param file File to cache
   * @param snapshot Whether to read the file into memory first
   * @returns Cache ID
   */
  private async cacheFile(file: File, snapshot = false): Promise<string> {
    let readError: string | undefined;

    if (snapshot && file.size <= ATTACH_SNAPSHOT_MAX_BYTES) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const bytes = await Promise.race([
          file.arrayBuffer(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("timed out reading the file")),
              ATTACH_SNAPSHOT_TIMEOUT,
            );
          }),
        ]);

        file = new File([bytes], file.name, {
          type: file.type,
          lastModified: file.lastModified,
        });
      } catch (error) {
        readError =
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : "unknown";
        console.warn("[draft] couldn't snapshot attachment", file.name, error);
      } finally {
        clearTimeout(timer);
      }
    }

    const id = insecureUniqueId();
    this.fileCache[id] = {
      file,
      readError,
      dataUri: ALLOWED_IMAGE_TYPES.includes(file.type)
        ? URL.createObjectURL(file)
        : undefined,
      // we know what we're doing here...
      // eslint-disable-next-line solid/reactivity
      uploadProgress: createSignal(0),
      // eslint-disable-next-line solid/reactivity
      uploadProcessing: createSignal(false),
    };

    if (this.fileCache[id].dataUri) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise((resolve, reject) => {
        const image = new Image();

        image.onload = () => {
          this.fileCache[id].dimensions = [image.width, image.height];
          resolve(void 0);
        };

        image.onerror = reject;
        image.src = this.fileCache[id].dataUri!;

        // A stalled read (the same one that can time out the snapshot) would
        // otherwise never settle and hold up every attachment queued behind
        // it; the preview just goes without dimensions
        timer = setTimeout(reject, ATTACH_SNAPSHOT_TIMEOUT);
      })
        // ignore errors
        .catch(() => {})
        .finally(() => clearTimeout(timer));
    }

    return id;
  }

  /**
   * Add a file to a draft
   * @param channelId Channel ID
   * @param file File to add
   * @param admitted Protected channels: the composer's file policy
   * (`canAttach`) said yes to this file. It is kept for that channel's
   * encrypted files and never takes a plaintext path.
   */
  addFile(channelId: string, file: File, admitted = false) {
    // A protected channel takes no attachments the policy did not admit (plan
    // D9d). The composer hides the entry points; this refuses whatever still
    // arrives. UX only: the never-plaintext guard is sendDraft's own check.
    if (isProtectedForDraft(channelId) && !admitted) {
      console.warn("[protected] attachment refused", { channelId });
      return Promise.resolve();
    }

    this.attaching.set(channelId, [...this.attachingFiles(channelId), file]);

    // One attachment at a time: the picker hands over many files at once and
    // the composer doesn't await, so without this every snapshot would be
    // read into memory concurrently. It also keeps the files in pick order.
    const added = this.attachQueue.then(async () => {
      try {
        // Files past the attachment limit are never sent from this draft, so
        // they aren't worth holding in memory
        const snapshot =
          snapshotsAttachments() &&
          (this.getDraft(channelId).files?.length ?? 0) <
            CONFIGURATION.MAX_ATTACHMENTS;

        const id = await this.cacheFile(file, snapshot);

        // The channel may have turned protected while the file was read
        if (isProtectedForDraft(channelId) && !admitted) {
          this.deleteFile(id);
          console.warn("[protected] attachment refused", { channelId });
          return;
        }
        if (admitted) this.fileCache[id].protectedFor = channelId;

        this.setDraft(channelId, (data) => ({
          files: [...(data.files ?? []), id],
        }));
      } finally {
        // With the draft's own write: counted once, never not at all
        const files = this.attachingFiles(channelId);
        files.splice(files.indexOf(file), 1);
        this.attaching.set(channelId, files);
      }
    });

    this.attachQueue = added.catch(() => {});
    return added;
  }

  /**
   * Files on their way into a channel's draft: they count toward its limits
   * @param channelId Channel ID
   * @returns Files, in pick order
   */
  attachingFiles(channelId: string): File[] {
    return [...(this.attaching.get(channelId) ?? [])];
  }

  /**
   * Replace a draft file's contents (e.g. after editing an image), keeping
   * its position in the draft. The entry gets a fresh ID so anything keyed
   * on it (previews, upload state) rebuilds, and — critically — so a stale
   * `autumnId` from an earlier upload of the pre-edit bytes can never be
   * reused by sendDraft.
   * @param channelId Channel ID
   * @param fileId File ID being replaced
   * @param file New file contents
   */
  async replaceFile(channelId: string, fileId: string, file: File) {
    if (!this.getDraft(channelId).files?.includes(fileId)) return;

    const id = await this.cacheFile(file);
    const protectedFor = this.fileCache[fileId]?.protectedFor;
    if (protectedFor) this.fileCache[id].protectedFor = protectedFor;

    // the draft may have changed while dimensions were probed
    if (!this.getDraft(channelId).files?.includes(fileId)) {
      this.deleteFile(id);
      return;
    }

    this.setDraft(channelId, (data) => ({
      files: data.files?.map((entry) => (entry === fileId ? id : entry)),
    }));

    this.deleteFile(fileId);
  }

  /**
   * Delete a file from cache
   * @param fileId File ID
   */
  private deleteFile(fileId: string) {
    const file = this.fileCache[fileId];
    if (file?.dataUri) {
      URL.revokeObjectURL(file.dataUri);
    }

    delete this.fileCache[fileId];
  }

  /**
   * Remove a file from a draft
   * @param channelId Channel ID
   * @param fileId File ID
   */
  removeFile(channelId: string, fileId: string) {
    this.deleteFile(fileId);
    this.setDraft(channelId, (data) => ({
      files: data.files?.filter((entry) => entry !== fileId),
    }));
  }

  /**
   * Get cache File by its ID
   * @param fileId File ID
   * @returns Cached File
   */
  getFile(fileId: string) {
    return this.fileCache[fileId];
  }

  /**
   * Whether additional elements (attachment/reply) are present
   * @param channelId Channel ID
   * @returns Whether information is present
   */
  hasAdditionalElements(channelId: string): boolean {
    const draft = this.getDraft(channelId);
    return !!(draft.replies?.length || draft.files?.length);
  }

  /**
   * Remove additional information from a draft (file or reply)
   * @param channelId Channel ID
   * @returns Whether information was removed
   */
  popFromDraft(channelId: string): boolean {
    const draft = this.getDraft(channelId);

    if (draft.replies?.length) {
      this.setDraft(channelId, {
        replies: draft.replies.slice(0, draft.replies.length - 1),
      });

      return true;
    }

    if (draft.files?.length) {
      this.setDraft(channelId, {
        files: draft.files.slice(0, draft.files.length - 1),
      });

      return true;
    }

    return false;
  }

  /**
   * Write one channel's editing state, leaving every other channel untouched
   * @param channelId Channel ID
   * @param entry New state, or undefined to stop editing
   */
  private setEditing(channelId: string, entry: EditingState | undefined) {
    batch(() => {
      // The store can't write a path through a missing record
      if (!this.get().editing) this.set("editing", {});

      if (entry) {
        // Writing an object over an existing one merges the two, so `content`
        // is always passed explicitly (undefined deletes it) to drop the
        // previous message's text
        this.set("editing", channelId, {
          id: entry.id,
          content: entry.content,
        });
      } else {
        // undefined deletes the key; the setter's types don't model deletion
        this.set("editing", channelId, undefined as unknown as EditingState);
      }
    });
  }

  /**
   * Start editing a message in its channel
   * @param message Message
   */
  setEditingMessage(message: Message): void;

  /**
   * Ask a channel's message list to edit the newest own message (`true`), or
   * stop editing in that channel (`undefined`)
   * @param value Marker or undefined
   * @param channelId Channel ID
   */
  setEditingMessage(value: true | undefined, channelId: string): void;

  setEditingMessage(value: Message | true | undefined, channelId?: string) {
    if (typeof value === "object") {
      this.setEditing(value.channelId, {
        id: value.id,
        content: value.content,
      });
    } else if (channelId) {
      this.setEditing(channelId, value ? { id: true } : undefined);
    }
  }

  /**
   * Set the editor value for a channel's message being edited
   * @param channelId Channel ID
   * @param content Content
   */
  setEditingMessageContent(channelId: string, content: string) {
    // Nothing to attach the text to once the edit has ended
    if (!this.get().editing?.[channelId]) return;
    this.set("editing", channelId, "content", content);
  }

  /**
   * Message currently being edited in a channel
   * @param channelId Channel ID
   * @returns Message ID, `true` while the newest own message is looked up,
   * or undefined
   */
  getEditingMessageId(channelId: string): string | true | undefined {
    return this.get().editing?.[channelId]?.id;
  }

  /**
   * Editor value for a channel's message being edited
   * @param channelId Channel ID
   * @returns Content
   */
  getEditingMessageContent(channelId: string): string | undefined {
    return this.get().editing?.[channelId]?.content;
  }

  /**
   * Register a mounted composer so replies, edits and mentions can reach it
   * @param channelId Channel the composer writes to
   * @param setter Composer setter
   * @returns Function that removes this registration (and only this one)
   */
  registerNodeReplacement(
    channelId: string,
    setter: NodeReplacementSetter,
  ): () => void {
    const entry: NodeReplacementEntry = { channelId, setter };
    this.setNodeReplacements([...this.nodeReplacements, entry]);

    return () => {
      if (!this.nodeReplacements.includes(entry)) return;

      batch(() => {
        this.setNodeReplacements(
          this.nodeReplacements.filter((other) => other !== entry),
        );

        // Registrations don't say which window they belong to, so the focus
        // notes for this channel are dropped in every window. Otherwise a
        // window that showed this channel could keep reaching it after the
        // channel moved to another window. A window that still shows it
        // picks it up again on its next focus.
        this.setComposerFocus(
          Object.fromEntries(
            Object.entries(this.composerFocus).map(([ctxId, channels]) => [
              ctxId,
              channels.filter((other) => other !== channelId),
            ]),
          ),
        );
      });
    };
  }

  /**
   * Replace the focus notes and notify `hasNodeReplacement()` readers
   * @param focus New notes
   */
  private setComposerFocus(focus: Record<string, string[]>) {
    this.composerFocus = focus;
    this.composerFocusSignal[1](focus);
  }

  /**
   * Replace the composer list and notify `hasNodeReplacement()` readers
   * @param entries New list
   */
  private setNodeReplacements(entries: NodeReplacementEntry[]) {
    this.nodeReplacements = entries;
    this.nodeReplacementsSignal[1](entries);
  }

  /**
   * Newest composer registered for a channel, read without tracking
   * @param channelId Channel ID
   * @returns Entry, if any
   */
  private findNodeReplacement(channelId: string) {
    for (let i = this.nodeReplacements.length - 1; i >= 0; i--) {
      if (this.nodeReplacements[i].channelId === channelId) {
        return this.nodeReplacements[i];
      }
    }
  }

  /**
   * Record that a channel's composer took focus
   * @param channelId Channel ID
   * @param ctxId Id of the window the composer is in
   */
  noteComposerFocus(channelId: string, ctxId: string = "main") {
    const channels = this.composerFocus[ctxId] ?? [];
    if (channels[channels.length - 1] === channelId) return;

    this.setComposerFocus({
      ...this.composerFocus,
      [ctxId]: [...channels.filter((other) => other !== channelId), channelId],
    });
  }

  /**
   * Whether a composer is mounted
   * @param channelId Channel ID, or omit for any channel
   * @param ctxId Window id; when given, only composers that took focus in
   * that window count
   * @returns Whether one is registered
   */
  hasNodeReplacement(channelId?: string, ctxId?: string): boolean {
    const entries = this.nodeReplacementsSignal[0]();
    const isMounted = (id: string) =>
      entries.some((entry) => entry.channelId === id);

    if (ctxId === undefined) {
      return channelId === undefined
        ? entries.length > 0
        : isMounted(channelId);
    }

    return (this.composerFocusSignal[0]()[ctxId] ?? []).some(
      (id) => (channelId === undefined || id === channelId) && isMounted(id),
    );
  }

  /**
   * Replace the contents of a composer, or focus it with `["_focus"]`
   * @param channelId Channel ID, or undefined for the composer focused last
   * in the given window (none if no composer there took focus)
   * @param value New contents
   * @param ctxId Window id used when no channel is given, `"main"` by default
   * @returns Whether a composer received it
   */
  replaceNode(
    channelId: string | undefined,
    value: readonly [string | "_focus"],
    ctxId?: string,
  ): boolean {
    let entry: NodeReplacementEntry | undefined;

    if (channelId !== undefined) {
      entry = this.findNodeReplacement(channelId);
    } else {
      const channels = this.composerFocus[ctxId ?? "main"] ?? [];
      for (let i = channels.length - 1; i >= 0 && !entry; i--) {
        entry = this.findNodeReplacement(channels[i]);
      }
    }

    if (!entry) return false;
    entry.setter(value);
    return true;
  }
}
