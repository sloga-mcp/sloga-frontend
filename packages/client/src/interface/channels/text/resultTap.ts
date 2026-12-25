/** What inside a message acts on a click of its own */
const OWN_ACTION = [
  "a",
  "button",
  "[role=button]",
  "input",
  "textarea",
  "select",
  "summary",
  "audio",
  "video",
  "mdui-button-icon",
].join(",");

/** The parts of a click this needs */
type Tap = Pick<
  MouseEvent,
  "defaultPrevented" | "ctrlKey" | "metaKey" | "shiftKey" | "composedPath"
>;

/**
 * Whether a click on a search result or pin opens that message here.
 *
 * The message in a result lets taps through to the link around it, but a key
 * press can still activate a link or button inside. A click can also come
 * from outside the result: Solid passes one in a portal (the emoji picker of
 * a message) on to where the portal was written.
 * @param event Click
 * @param result The link around the result
 */
export function opensResult(event: Tap, result: Element): boolean {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return false;
  }

  for (const node of event.composedPath()) {
    if (node === result) return true;

    // Not `instanceof Element`: a chat window has its own
    const element = node as Element;
    if (typeof element.matches !== "function") continue;
    if (element.matches(OWN_ACTION)) return false;
  }

  return false;
}
