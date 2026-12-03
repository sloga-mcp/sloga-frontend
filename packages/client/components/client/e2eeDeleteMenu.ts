/**
 * Which delete items a message row offers when it is an encrypted 1:1 DM
 * row, and what the app tells the user after a delete for everyone
 * (disappearing messages plan, Slice 1, owner decision "Delete for
 * encrypted messages"). Pure, so the menu matrix runs under Node; the
 * message menu, the hover toolbar and the confirm dialog read it.
 *
 * Plain rows (server messages, Protected channel rows included) never
 * reach these items: their delete is the server one and stays as it was.
 */
import type { DeleteForEveryoneResult } from "./e2eeRetract";

/** What the menus know about one row. Every hint is the bridge's. */
export type EncryptedDeleteRow = {
  /** `isEncryptedMessage(id)`: a row of this device with no server copy. */
  encrypted: boolean;
  /** The row's channel is a 1:1 DM. Groups are later work. */
  directMessage: boolean;
  /** Sent by this account (`author.self`), from any of its devices. */
  own: boolean;
  /** A system line: an encryption event, or a "deleted" / "expired" line. */
  system: boolean;
  /** A "deleted" / "expired" line in a message's place (`rowMarker`). */
  marker: boolean;
  /** `canDeleteForMe(row)`: the app can remove this device's copy. */
  canDeleteForMe: boolean;
  /** `canDeleteForEveryone(row)`: every device of theirs can honor it. */
  canDeleteForEveryone: boolean;
};

export type EncryptedDeleteChoices = {
  forMe: boolean;
  forEveryone: boolean;
};

const NONE: EncryptedDeleteChoices = Object.freeze({
  forMe: false,
  forEveryone: false,
});

/**
 * The encrypted delete items of a row. "Delete for me" on any message of
 * the chat, theirs too; "Delete for everyone" on one's own message only,
 * and only while every device of the other person can honor it. A
 * "deleted" / "expired" line, like any other system line, offers nothing:
 * the house style of `E2EEMarkerRow`, which has no toolbar and no menu.
 */
export function encryptedDeleteChoices(
  row: EncryptedDeleteRow,
): EncryptedDeleteChoices {
  if (!row.encrypted || !row.directMessage) return NONE;
  if (row.marker || row.system) return NONE;
  return {
    forMe: row.canDeleteForMe,
    forEveryone: row.own && row.canDeleteForEveryone,
  };
}

/**
 * What to tell the user after a delete for everyone.
 *
 * - `none`: sent.
 * - `pending`: gone here, and kept to be sent again by itself; it reaches
 *   their devices once they are online. A later failure arrives as a
 *   retract notice.
 * - `cannot_retract`: these can no longer be taken back.
 * - `peer_lacks`: a device of the other person cannot honor it yet.
 * - `nothing_deleted`: refused before anything moved.
 */
export type DeleteForEveryoneCopy =
  | "none"
  | "pending"
  | "cannot_retract"
  | "peer_lacks"
  | "nothing_deleted";

export function deleteForEveryoneCopy(
  result: DeleteForEveryoneResult,
): DeleteForEveryoneCopy {
  if (result.ok) return "none";
  switch (result.reason) {
    case "pending":
      return "pending";
    case "cannot_retract":
      return "cannot_retract";
    case "peer_lacks":
      return "peer_lacks";
    case "downgrade":
    case "unsupported":
    case "not_allowed":
    case "not_saved":
      return "nothing_deleted";
    default: {
      const _exhaustive: never = result;
      return "nothing_deleted";
    }
  }
}
