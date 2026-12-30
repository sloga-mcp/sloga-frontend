/**
 * What the service worker makes of a push it was sent.
 *
 * Pure: no DOM, no client, no translations (the worker has no catalog), so
 * `node --test` can load it.
 */

/** Shown for a push that carries no text of its own */
export const PUSH_FALLBACK_BODY = "New notification";

/** `kind` of the push that tells an owner someone asked for a seat */
export const SEAT_REQUEST_KIND = "seat_request";

/** The words the phones get, too. The worker shows these and never the push's own */
export const SEAT_REQUEST_TITLE = "Seat request";
export const SEAT_REQUEST_BODY =
  "Someone asked for a seat in your Protected server.";

/** An id, so nothing else can end up in the address a tap opens */
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** What is shown or opened as it comes, so it has to be text */
const TEXT_FIELDS = ["title", "body", "icon", "url"];

/**
 * Read a push. The browser wants a notification for every push, so one that
 * can't be read gives an empty object instead of throwing. A text field that
 * isn't text is left out.
 */
export function parsePush<T extends object>(text: string): Partial<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, entry]) => !TEXT_FIELDS.includes(key) || typeof entry === "string",
    ),
  ) as Partial<T>;
}

/**
 * The notification for a seat request, or undefined for any other push. It
 * says neither who asked nor which server. A tap opens that server, or the
 * app when the push names none.
 */
export function seatRequestNotification(
  push: { kind?: unknown; server_id?: unknown },
  scope: string,
): { title: string; body: string; url: string; icon: undefined } | undefined {
  if (push.kind !== SEAT_REQUEST_KIND) return undefined;

  const { server_id } = push;
  return {
    title: SEAT_REQUEST_TITLE,
    body: SEAT_REQUEST_BODY,
    url:
      typeof server_id === "string" && ID.test(server_id)
        ? new URL(`/server/${server_id}`, scope).toString()
        : scope,
    icon: undefined,
  };
}
