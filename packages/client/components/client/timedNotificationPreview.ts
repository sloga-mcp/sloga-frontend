/**
 * Whether a notification built on this device (the Sloga toast, the OS
 * toast, the browser's `Notification`) may show the text of a timed
 * (disappearing) message. Owner decision 3: not by default. The user can
 * turn it back on (`notifications:timed_preview`), and even then the
 * notification shows no more than `notifications:dm_preview` allows. Server
 * pushes carry no text for a timed message either way; this does not touch
 * them.
 *
 * Pure on purpose, so `./timedNotificationPreview.test.ts` loads it with the
 * plain node runner. `NotificationsWorker.tsx` reads the message and the
 * setting and acts on the answer.
 */
import {
  type DisappearingRowBridge,
  encryptedRowExpiry,
} from "../app/interface/channels/text/disappearingRow.ts";

/** The parts of a message `isTimedRow` reads */
export interface TimedRow {
  id: string;
  /**
   * When the server will delete it (stoat.js `Message.ephemeralExpiresAt`,
   * from the wire `ephemeral.expires_at`, Slice 2)
   */
  ephemeralExpiresAt?: Date | null;
}

/**
 * Whether a message is a timed one, for its notification.
 * - An encrypted row (the bridge vouches for it): the Slice 1 test, the
 *   native store's deadline (`encryptedRowExpiry`, the same one its
 *   "Disappears in" caption reads). The server's word is never read for it.
 * - Anything else: the server set a deletion time (Slice 2).
 *
 * Unlike the caption (`rowExpiry`), a plain row counts wherever it is and
 * whatever the time says: here a wrong "timed" only hides text, so any
 * server timer is taken at its word.
 * @param bridge The E2EE bridge, if any (none on the web)
 * @param row The message
 * @returns Whether it is timed
 */
export function isTimedRow(
  bridge: DisappearingRowBridge | null | undefined,
  row: TimedRow,
): boolean {
  if (bridge?.isEncryptedMessage(row.id)) {
    return encryptedRowExpiry(bridge, row.id) !== undefined;
  }
  const at = row.ephemeralExpiresAt;
  return at !== undefined && at !== null;
}

/**
 * Whether a notification must leave out a message's text, image and quick
 * reply because the message is timed. Only a timed message, and only while
 * the user has not chosen to show that text; anything but `true` counts as
 * not chosen. It only ever takes away: the caller applies it on top of the
 * `dm_preview` decision, never in place of it.
 * @param isTimed Whether the message is timed (`isTimedRow`)
 * @param showTimedText The `notifications:timed_preview` setting
 * @returns Whether to hide the text
 */
export function timedPreviewHidden(
  isTimed: boolean,
  showTimedText: boolean,
): boolean {
  return isTimed && showTimedText !== true;
}
