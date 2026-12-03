// Closing an open image viewer once the message it was opened from is
// deleted. Pure and import-free: `viewerMessageGone.test.ts` loads it under
// `node --test`, which cannot load `ImageViewer.tsx`.

/**
 * Whether a deleted message id is the message an open viewer was opened
 * from. Never for a viewer opened without a message id (a profile banner,
 * an avatar), and never for an id that is not a non-empty string.
 * @param deletedId Id carried by the delete event
 * @param openedForId The viewer's `messageId`, if it was opened from a message
 */
export function viewerMessageGone(
  deletedId: unknown,
  openedForId: string | null | undefined,
): boolean {
  if (typeof openedForId !== "string" || openedForId === "") return false;
  return typeof deletedId === "string" && deletedId === openedForId;
}

/** The client events that report a deleted message. */
type DeleteEvent = "messageDelete" | "messageDeleteId" | "messageDeleteBulk";

/** The part of the client `wireViewerMessageGone` listens on. */
export interface DeleteEventSource {
  on(event: DeleteEvent, listener: (...args: never[]) => void): unknown;
  removeListener(
    event: DeleteEvent,
    listener: (...args: never[]) => void,
  ): unknown;
}

/**
 * Call `close` once, the first time the client reports `openedForId`
 * deleted: by `messageDeleteId` (every server delete, cached or not), by
 * `messageDelete` (a cached row) or inside `messageDeleteBulk`. Wires
 * nothing for a viewer opened without a message id.
 * @param client Where the events come from
 * @param openedForId The viewer's `messageId`, if any
 * @param close Closes the viewer
 * @returns Removes every listener this call added
 */
export function wireViewerMessageGone(
  client: DeleteEventSource,
  openedForId: string | null | undefined,
  close: () => void,
): () => void {
  if (typeof openedForId !== "string" || openedForId === "") return () => {};

  let closed = false;
  const check = (id: unknown) => {
    if (closed || !viewerMessageGone(id, openedForId)) return;
    closed = true;
    close();
  };
  const idOf = (message: unknown) =>
    (message as { id?: unknown } | null | undefined)?.id;

  const onDelete = (message: unknown) => check(idOf(message));
  const onDeleteId = (id: unknown) => check(id);
  const onDeleteBulk = (messages: unknown) => {
    if (!Array.isArray(messages)) return;
    for (const message of messages) check(idOf(message));
  };

  client.on("messageDelete", onDelete);
  client.on("messageDeleteId", onDeleteId);
  client.on("messageDeleteBulk", onDeleteBulk);

  return () => {
    client.removeListener("messageDelete", onDelete);
    client.removeListener("messageDeleteId", onDeleteId);
    client.removeListener("messageDeleteBulk", onDeleteBulk);
  };
}
