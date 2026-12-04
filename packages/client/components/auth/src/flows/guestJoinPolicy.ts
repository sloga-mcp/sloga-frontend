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
 * Whether "Join as guest" can be offered here. Guests exist on the web only,
 * so no native shell shows it. The server must report guests turned on and
 * the invite must say its server takes guests. Both must be exactly `true`:
 * a server that reports nothing, or anything else, keeps the button hidden.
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
  if (guestsAllowed !== true) return false;
  const features = (
    rootConfig as { features?: { guests?: { enabled?: unknown } } } | null
  )?.features;
  return features?.guests?.enabled === true;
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
