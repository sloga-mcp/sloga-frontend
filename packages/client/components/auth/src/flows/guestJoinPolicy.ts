/**
 * Rules for the "Join as guest" entry on the invite page.
 *
 * Pure and import-free on purpose, so `node --test` can load it
 * (`guestJoinPolicy.test.ts`); `GuestJoin.tsx` feeds it the shell check, the root
 * API response, the invite and the failed reply.
 */

/** Shortest guest name, in characters. Same as a display name on the server. */
export const GUEST_NAME_MIN = 2;

/** Longest guest name, in characters. Same as a display name on the server. */
export const GUEST_NAME_MAX = 32;

/** Why a guest join was refused; see {@link classifyGuestFailure}. */
export type GuestJoinFailure =
  | "guests_disabled"
  | "not_allowed"
  | "rate_limited"
  | "captcha"
  | "name_refused"
  | "invalid_invite"
  | "unknown";

/**
 * Whether this invite can be joined as a guest at all, wherever the page
 * runs. The server must report guests turned on and the invite must say its
 * server takes guests. Both must be exactly `true`: a server that reports
 * nothing, or anything else, means no.
 * @param rootConfig Root API response, if it loaded
 * @param guestsAllowed `guests_allowed` from the fetched invite
 * @returns Whether a guest could join through this invite
 */
export function guestsAvailable(
  rootConfig: unknown,
  guestsAllowed: unknown,
): boolean {
  if (guestsAllowed !== true) return false;
  const features = (
    rootConfig as { features?: { guests?: { enabled?: unknown } } } | null
  )?.features;
  return features?.guests?.enabled === true;
}

/**
 * Whether "Join as guest" can be offered here. Guests exist on the web only,
 * so no native shell shows it, and the invite must take guests
 * (guestsAvailable).
 * @param nativeShell Whether this is a native shell (`isNativeShell()`)
 * @param rootConfig Root API response, if it loaded
 * @param guestsAllowed `guests_allowed` from the fetched invite
 * @returns Whether to show the button
 */
export function guestsOffered(
  nativeShell: boolean,
  rootConfig: unknown,
  guestsAllowed: unknown,
): boolean {
  if (nativeShell) return false;
  return guestsAvailable(rootConfig, guestsAllowed);
}

/**
 * What the invite page shows for a guest: the join form on the web, a link
 * that opens the web page in the browser inside the desktop and phone apps
 * (they do not host guest sessions), or nothing. The link follows the same
 * two signals as the form, so an app never offers it where the web would not.
 * In Slim view the apps hide invites, so the link is hidden there too.
 * @param appShell Whether this is one of the apps, Electron included
 * @param slim Whether Slim view is on
 * @param rootConfig Root API response, if it loaded
 * @param guestsAllowed `guests_allowed` from the fetched invite
 * @returns Which guest entry to show
 */
export function guestEntryKind(
  appShell: boolean,
  slim: boolean,
  rootConfig: unknown,
  guestsAllowed: unknown,
): "form" | "browser" | "none" {
  if (!guestsAvailable(rootConfig, guestsAllowed)) return "none";
  if (!appShell) return "form";
  return slim ? "none" : "browser";
}

/**
 * An invite code that may be put into the browser link: 1 to 64 ASCII letters
 * or digits, the same rule the `sloga://invite/` links use.
 */
const BROWSER_LINK_CODE = /^[A-Za-z0-9]{1,64}$/;

/**
 * The web address an app opens in the browser for "Join as guest in your
 * browser", or undefined when there is no safe one.
 *
 * Refused: an origin that is not plain http(s) or that carries a path, query,
 * fragment or sign-in part; a code outside BROWSER_LINK_CODE; and an origin
 * that is the page's own. A page that opens its own origin would be sending
 * the visitor back to where they already are, and a web page shows the form
 * instead of this link anyway.
 * @param origin Public web origin of the app (`appOrigin()`)
 * @param code Invite code
 * @param pageOrigin Origin of the page that would open the link
 * @returns `https://host/invite/CODE`, or undefined
 */
export function guestBrowserUrl(
  origin: string,
  code: string,
  pageOrigin: string,
): string | undefined {
  if (typeof origin !== "string" || typeof code !== "string") return undefined;
  if (!BROWSER_LINK_CODE.test(code)) return undefined;

  let target: URL;
  try {
    target = new URL(origin);
  } catch {
    return undefined;
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return undefined;
  }
  if (
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    target.pathname !== "/" ||
    // `new URL` drops a bare trailing "?" or "#", so look at the text too
    /[?#]/.test(origin)
  ) {
    return undefined;
  }

  // Compared as parsed origins, so letter case and a default port do not
  // let the page's own origin through.
  let page: string | undefined;
  try {
    page = new URL(pageOrigin).origin;
  } catch {
    page = undefined;
  }
  if (page === target.origin) return undefined;

  return `${target.origin}/invite/${code}`;
}

/**
 * Characters a guest name may not contain: zero width space, non-joiner and
 * joiner, the byte order mark, and line breaks. Written as escapes so this
 * file carries no invisible characters.
 */
const GUEST_NAME_BAD_CHARS = /[\u200B-\u200D\uFEFF\n\r]/;

/**
 * A run of whitespace to collapse. Line breaks and the byte order mark count
 * as whitespace in a RegExp, but they are left out here so that
 * validateGuestName still sees them and refuses the name.
 */
const GUEST_NAME_SPACE_RUN = /[^\S\uFEFF\n\r]+/g;

/**
 * The name as it is sent: trimmed, with each inner run of whitespace turned
 * into one space. Characters that validateGuestName refuses are kept, so a
 * bad name stays bad.
 * @param name Name as typed
 * @returns Name to validate and send
 */
export function normalizeGuestName(name: string): string {
  if (typeof name !== "string") return "";
  return name.trim().replace(GUEST_NAME_SPACE_RUN, " ");
}

/**
 * Check a guest name before it is sent. The name is normalized first
 * (normalizeGuestName) and its length is counted in code points, as the
 * server counts it, so one emoji is one character. A name with a zero width
 * character, a byte order mark or a line break left in it is bad_chars.
 * @param name Name as typed
 * @returns `ok`, or what is wrong with it
 */
export function validateGuestName(
  name: string,
): "ok" | "empty" | "bad_chars" | "too_short" | "too_long" {
  const normalized = normalizeGuestName(name);
  if (!normalized) return "empty";
  if (GUEST_NAME_BAD_CHARS.test(normalized)) return "bad_chars";
  const length = [...normalized].length;
  if (length < GUEST_NAME_MIN) return "too_short";
  if (length > GUEST_NAME_MAX) return "too_long";
  return "ok";
}

/**
 * The error object in a reply body. The body may already be parsed or still
 * be JSON text; anything that is not a plain object reads as no body.
 */
function errorBody(body: unknown): Record<string, unknown> | undefined {
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

/**
 * Classify a failed POST /auth/guest from the HTTP status and the reply body.
 *
 * A rate limit is a 429, or a body with a numeric `retry_after` and no
 * `type`. After that a known error `type` decides, then a 404. Anything else
 * is `unknown`, and the caller shows the generic error.
 * @param status HTTP status of the reply
 * @param body Reply body: parsed, JSON text, or whatever arrived
 * @returns Why the join was refused
 */
export function classifyGuestFailure(
  status: number,
  body: unknown,
): GuestJoinFailure {
  if (status === 429) return "rate_limited";

  const error = errorBody(body);
  const type = typeof error?.type === "string" ? error.type : undefined;

  if (
    type === undefined &&
    typeof error?.retry_after === "number" &&
    Number.isFinite(error.retry_after)
  )
    return "rate_limited";

  switch (type) {
    case "GuestsDisabled":
      return "guests_disabled";
    case "GuestNotAllowed":
      return "not_allowed";
    case "CaptchaFailed":
      return "captcha";
    // FailedValidation is how the server answers a display name that fails
    // its validation.
    case "DisallowedName":
    case "InvalidUsername":
    case "FailedValidation":
      return "name_refused";
    case "InvalidInvite":
    case "NotFound":
      return "invalid_invite";
  }

  return status === 404 ? "invalid_invite" : "unknown";
}
