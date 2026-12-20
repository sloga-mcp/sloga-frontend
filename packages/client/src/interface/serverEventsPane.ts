/**
 * Which pane of the Server Events page a phone shows, and what Back does.
 *
 * On a desktop or tablet the page shows the month calendar and the side
 * panel (a day's events, an event, the create, edit or import form) next to
 * each other. A phone has no room for both: the calendar's fixed column left
 * the panel a strip a few dozen pixels wide, with the form clipped inside it
 * (reported from Android, 2026-12-19). So a phone shows one pane at a time,
 * and Back walks out of the panel one step at a time, then to the calendar.
 *
 * Pure and import-free so `serverEventsPane.test.ts` can run it under
 * `node --test`.
 */

/** What is open in the side panel, read from the page's signals. */
export type EventsPaneState = {
  /** The legacy-events import panel. */
  importing: boolean;
  /** The create form. */
  creating: boolean;
  /** The edit form (it sits over the event it edits). */
  editing: boolean;
  /** An event's detail. */
  detail: boolean;
  /** A day's event list, opened by tapping a date on the calendar. */
  day: boolean;
};

/** The one thing a Back press closes. */
export type EventsPaneStep =
  | "import"
  | "create"
  | "edit"
  | "detail"
  | "day"
  | "none";

/**
 * The step Back closes. The order is the order of the page's `<Switch>`
 * (import, create, edit, detail, then the day list as its fallback), so Back
 * always closes the view that is on screen and never one hidden behind it.
 */
export function eventsPaneBackStep(state: EventsPaneState): EventsPaneStep {
  if (state.importing) return "import";
  if (state.creating) return "create";
  if (state.editing) return "edit";
  if (state.detail) return "detail";
  if (state.day) return "day";
  return "none";
}

/** Whether a phone shows the side panel instead of the calendar. */
export function eventsPaneOpen(state: EventsPaneState): boolean {
  return eventsPaneBackStep(state) !== "none";
}
