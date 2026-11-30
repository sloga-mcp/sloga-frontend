/**
 * The parts of `Document` the lookup needs, so the spec can pass a fake.
 */
type SelectionSource = Pick<Document, "getSelection" | "querySelectorAll">;

/**
 * The text the user has highlighted, if the highlight touches the given
 * message's row; otherwise an empty string.
 *
 * A highlight somewhere else on the page is ignored: right-clicking one
 * message must not offer to copy what is still selected in another.
 *
 * @param messageId ID of the message the menu was opened on
 * @param doc Document to read the selection from
 * @returns The highlighted text, or an empty string
 */
export function selectedTextInMessage(
  messageId: string,
  doc: SelectionSource = document,
): string {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed) return "";

  const text = selection.toString();
  if (!text.trim()) return "";

  // A message row carries the message ID as its element id. This is an
  // attribute selector because an ID starts with a digit, which `#id` cannot
  // express, and because it finds every row should one message be rendered
  // more than once.
  const rows = doc.querySelectorAll(`[id=${JSON.stringify(messageId)}]`);
  for (const row of Array.from(rows)) {
    if (selection.containsNode(row, true)) return text;
  }

  return "";
}
