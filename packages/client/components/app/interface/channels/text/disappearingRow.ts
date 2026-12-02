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
 * Everything here reads the bridge's native-store answers only
 * (`rowMarker`, `expiresAt`), and only for a row the bridge vouches for as
 * encrypted (`isEncryptedMessage`). A server-sent object under some id never
 * gets a caption or a marker line from here.
 */

/** A content-free line the core left in a message's place. */
export type RowMarker = "deleted" | "expired";

/** The parts of the E2EE bridge these read. */
export interface DisappearingRowBridge {
  isEncryptedMessage(id: string): boolean;
  rowMarker(id: string): unknown;
  expiresAt(id: string): unknown;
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
