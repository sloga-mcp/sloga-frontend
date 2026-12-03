/**
 * What an encrypted row shows for disappearing messages (Slice 1): the
 * "deleted" / "expired" line the core left in a message's place, the
 * "Disappears in ..." caption of a timed row, and what closes when a row
 * goes away.
 *
 * Pure on purpose: no imports, so `./disappearingRow.test.ts` loads it with
 * the plain node runner. `Message.tsx` and `EncryptedAttachment.tsx` call
 * these; their source scans pin that they do.
 *
 * For an encrypted row everything here reads the bridge's native-store
 * answers only (`rowMarker`, `expiresAt`), and only for a row the bridge
 * vouches for as encrypted (`isEncryptedMessage`). A server-sent object under
 * some id never gets a marker line from here, and a server-given deletion
 * time captions only a plain row in a 1:1 direct message (`rowExpiry`,
 * Slice 2): never a row that is or was encrypted, never a protected one.
 */

/** A content-free line the core left in a message's place. */
export type RowMarker = "deleted" | "expired";

/** The parts of the E2EE bridge these read. */
export interface DisappearingRowBridge {
  isEncryptedMessage(id: string): boolean;
  rowMarker(id: string): unknown;
  expiresAt(id: string): unknown;
  /**
   * Whether this page ever knew `id` as an encrypted row (trusted, with
   * native meta, or taken out since). Optional so an older bridge shape
   * still loads; without it only `isEncryptedMessage` guards the caption.
   */
  wasEncryptedMessage?(id: string): boolean;
}

/**
 * The marker line to render in place of row `id`, if it is one. Only a
 * trusted encrypted row, and only a marker kind this build knows; anything
 * else renders as an ordinary row.
 */
export function encryptedRowMarker(
  bridge: DisappearingRowBridge | null | undefined,
  id: string,
): RowMarker | undefined {
  if (!bridge?.isEncryptedMessage(id)) return undefined;
  const marker = bridge.rowMarker(id);
  return marker === "deleted" || marker === "expired" ? marker : undefined;
}

/**
 * When the encrypted timed row `id` disappears (epoch ms), for its caption.
 * Undefined for a plain row, an untimed row, a marker line, and a deadline
 * that is not a finite number.
 */
export function encryptedRowExpiry(
  bridge: DisappearingRowBridge | null | undefined,
  id: string,
): number | undefined {
  if (!bridge?.isEncryptedMessage(id)) return undefined;
  if (encryptedRowMarker(bridge, id)) return undefined;
  const at = bridge.expiresAt(id);
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

/** The parts of a message `rowExpiry` reads */
export interface CaptionRow {
  id: string;
  /**
   * When the server will delete it (stoat.js `Message.ephemeralExpiresAt`,
   * from the wire `ephemeral.expires_at`)
   */
  ephemeralExpiresAt?: Date;
}

/** Where a row is, for `rowExpiry` */
export interface CaptionPlace {
  /** In a 1:1 direct message (the only place the server takes a timer) */
  directMessage: boolean;
  /**
   * A protected row: its channel or its list's is protected or pinned, or
   * it carries protected ciphertext (`Message.tsx` `protectedRow()`)
   */
  protectedRow: boolean;
}

/**
 * When row `row` disappears (epoch ms), for its "Disappears in" caption.
 * - An encrypted row (the bridge vouches for it): the native store's
 *   deadline only (`encryptedRowExpiry`); the server's word is never read.
 * - A row this page ever knew as encrypted but no longer trusts: nothing.
 * - A plain row in a 1:1 direct message, not protected: the server's
 *   deletion time (Slice 2). The server deletes it, so its word is the one
 *   that counts there.
 * Undefined everywhere else, so a server cannot put a caption on an
 * encrypted row, a protected row, or a row outside a direct message.
 * @param bridge The E2EE bridge, if any (none on the web)
 * @param row The message
 * @param place Where it is
 */
export function rowExpiry(
  bridge: DisappearingRowBridge | null | undefined,
  row: CaptionRow,
  place: CaptionPlace,
): number | undefined {
  if (bridge?.isEncryptedMessage(row.id)) {
    return encryptedRowExpiry(bridge, row.id);
  }
  if (bridge?.wasEncryptedMessage?.(row.id)) return undefined;
  if (!place.directMessage || place.protectedRow) return undefined;
  const at = row.ephemeralExpiresAt;
  if (!(at instanceof Date)) return undefined;
  const ms = at.getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Whether attachment `idx` is still listed for its message. The bridge
 * drops a message's whole entry when the row goes (deleted, or a timed one
 * ran out), and replaces it with a fresh list on every other change, so
 * "not listed" means the row is gone.
 */
export function attachmentListed(
  list: readonly { idx?: number | null }[],
  idx: number,
): boolean {
  return list.some((meta) => (meta.idx ?? 0) === idx);
}

/** The part of the E2EE bridge `viewerFileGone` reads. */
export interface AttachmentListing {
  attachmentsFor(messageId: string): readonly { idx?: number | null }[];
}

/**
 * Whether an open image viewer showing an encrypted file must close: the
 * bridge no longer lists that file of that message (deleted, or a timed
 * one ran out). Never for a viewer of anything else, one opened without
 * the message id, or where there is no bridge.
 * @param bridge The E2EE bridge, if any
 * @param shown The viewer's `encrypted` props
 */
export function viewerFileGone(
  bridge: AttachmentListing | null | undefined,
  shown: { messageId?: string; idx?: number } | null | undefined,
): boolean {
  if (!bridge || !shown?.messageId) return false;
  return !attachmentListed(
    bridge.attachmentsFor(shown.messageId),
    shown.idx ?? 0,
  );
}

/** The parts of an open modal `viewersShowing` reads. */
export interface ModalLike {
  id: string;
  show: boolean;
  props: { type: string; encrypted?: { url?: unknown } | null };
}

/**
 * Ids of the open image viewers showing the encrypted file at `url` (the
 * shell's per-attachment render URL), to close once that file is gone.
 */
export function viewersShowing(
  modals: readonly ModalLike[],
  url: string,
): string[] {
  return modals
    .filter(
      (modal) =>
        modal.show &&
        modal.props.type === "image_viewer" &&
        modal.props.encrypted?.url === url,
    )
    .map((modal) => modal.id);
}
