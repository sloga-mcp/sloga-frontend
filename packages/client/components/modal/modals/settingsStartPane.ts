/**
 * Whether settings open on the page rather than on the list of pages. Only a
 * phone shows one at a time; wider layouts have both side by side, and start
 * on the page so that turning the device keeps it on screen.
 *
 * User settings opened without a page start on the list, so the person can
 * see what there is. Opened for a named page, they start on that page. Server
 * and channel settings always start on their first page.
 * @param layout From `useDevice`
 * @param config Which settings are opening
 * @param page Page they were opened for, if any
 */
export function settingsStartOnPage(
  layout: "desktop" | "tablet" | "phone",
  config: string,
  page: string | undefined,
) {
  return layout !== "phone" || config !== "user" || !!page;
}
