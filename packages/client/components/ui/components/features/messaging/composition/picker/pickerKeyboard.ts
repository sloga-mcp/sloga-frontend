/**
 * Whether focusing a text field here brings up an on-screen keyboard. On a
 * phone that covers half of the media picker, so there the search field waits
 * for a tap. The user agent counts too, because some phones report a fine
 * pointer (a stylus, or a paired mouse).
 * @param isMobile From `useDevice`
 * @param win Window the picker opens in
 */
export function opensScreenKeyboard(
  isMobile: boolean,
  win: Pick<Window, "matchMedia">,
) {
  return isMobile || win.matchMedia("(pointer: coarse)").matches;
}

/**
 * Put the keyboard away. The buttons that open the picker leave focus where it
 * was, so a message box being typed in would keep the keyboard up behind it.
 * @param doc Document the picker opens in
 */
export function dismissKeyboard(doc: Pick<Document, "activeElement">) {
  (doc.activeElement as HTMLElement | null)?.blur?.();
}
