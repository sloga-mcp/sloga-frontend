// Route policy for a guest session: which app paths, channels and settings
// pages a guest may see, and where a path that is not allowed goes. Pure, with
// no imports, so the route gate, the channel page and the settings list all
// get the same answer and `node --test` can load it
// (guestRoutePolicy.test.ts).
//
// Deny by default, the opposite of slimRoutePolicy.ts. A guest belongs to one
// server, and only the pages listed in `pathAllowed` are open. A route added
// to src/index.tsx later is closed to guests until it is listed here.

/**
 * A server, channel or message id as it appears in a path: letters and digits
 * only. Ids are ULIDs, so this fits every real one, and it keeps out anything
 * a browser or the router could read as something else: `.` and `..`, `%`
 * escapes, a backslash, spaces.
 */
const PLAIN_ID = /^[0-9A-Za-z]+$/;

function isPlainId(value: unknown): value is string {
  return typeof value === "string" && PLAIN_ID.test(value);
}

/**
 * The guest's home path, `/server/<id>`, or `null` when the server id is not
 * known. An id that is not a plain id counts as not known: there is no safe
 * path to build from it.
 *
 * @param serverId Id of the server the guest was let into
 * @returns The home path, or `null`
 */
export function guestHome(serverId: string | undefined): string | null {
  return isPlainId(serverId) ? `/server/${serverId}` : null;
}

/**
 * The path without its query string and hash, and without one trailing slash.
 */
function pathnameOf(path: string): string {
  const end = path.search(/[?#]/);
  const pathname = end === -1 ? path : path.slice(0, end);

  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

/**
 * Whether a guest of `serverId` may open `pathname`. The pages open to a
 * guest, out of the routes under /server/:server in src/index.tsx:
 *
 *   /server/<serverId>                              server home
 *   /server/<serverId>/channel/<channel>            a channel
 *   /server/<serverId>/channel/<channel>/<message>  a jump to a message
 *
 * The match is exact and case-sensitive. @solidjs/router is looser (it
 * lower-cases static segments and skips empty ones), so /Server/<id> or
 * /server//<id> would open the same page, but they are not allowed here. They
 * go to the plain spelling of the home path instead, which is allowed.
 */
function pathAllowed(pathname: string, serverId: string): boolean {
  const parts = pathname.split("/");

  if (parts[0] !== "" || parts[1] !== "server" || parts[2] !== serverId) {
    return false;
  }

  if (parts.length === 3) return true;

  if (parts[3] !== "channel") return false;
  if (parts.length !== 5 && parts.length !== 6) return false;

  return parts.slice(4).every(isPlainId);
}

/**
 * Where a guest must be sent instead of `path`, or `null` when `path` is
 * allowed.
 *
 * The only redirect target is `guestHome(serverId)`, and that path is always
 * allowed, so a caller that follows the answer cannot loop.
 *
 * With an unknown server id the answer is `null` for every path: there is
 * nowhere to send the guest yet. The caller must not read that as "allowed"
 * and has to handle the missing server itself (`guestHome` is `null` too).
 *
 * A channel under the guest's server is not fully decided here, since the
 * path does not say what kind of channel it is: see `guestAllowsChannel`.
 *
 * @param path App path, not a full URL; one trailing slash, a query string and a hash are fine
 * @param serverId Id of the server the guest was let into
 * @returns The home path for a path that is not allowed, otherwise `null`
 */
export function guestRedirectFor(
  path: string,
  serverId: string | undefined,
): string | null {
  const home = guestHome(serverId);
  if (home === null || serverId === undefined) return null;

  return pathAllowed(pathnameOf(path), serverId) ? null : home;
}

/**
 * Channel types a guest may open: only `TextChannel`. Every other type is
 * refused, whether the client knows it or not: forums, threads, DMs, groups,
 * Saved Notes.
 */
const GUEST_CHANNEL_TYPES: readonly string[] = ["TextChannel"];

/**
 * Whether a guest of `serverId` may be shown a channel: only a `TextChannel`
 * of the guest's own server. Forums, threads and every other type are
 * refused, and so is any channel of another server.
 *
 * There is no separate voice channel type and no voice-only page. A voice
 * channel is a `TextChannel` with voice switched on, so it is allowed like
 * any other text channel, and the page of the call a guest was put into
 * stays open. A type named `VoiceChannel` is not one the client has, and it
 * is refused like any other unknown type.
 *
 * A channel that is not loaded yet (`undefined`) is allowed. The caller must
 * not redirect before it knows the channel, and asks again once it does. A
 * loaded channel is refused while the server id is unknown.
 *
 * @param channel Channel, or `undefined` while it is still loading
 * @param serverId Id of the server the guest was let into
 * @returns Whether the channel may be shown
 */
export function guestAllowsChannel(
  channel: { type?: string; serverId?: string } | undefined,
  serverId: string | undefined,
): boolean {
  if (!channel) return true;
  if (!isPlainId(serverId)) return false;

  return (
    channel.serverId === serverId &&
    typeof channel.type === "string" &&
    GUEST_CHANNEL_TYPES.includes(channel.type)
  );
}

/**
 * Settings pages a guest keeps, by the entry ids in
 * components/app/interface/settings/UserSettings.tsx. Every other entry is
 * hidden, including one added later.
 */
export const GUEST_SETTINGS_PAGES: readonly string[] = Object.freeze([
  "appearance",
  "voice",
  "language",
  "terms",
  "privacy_policy",
  "logout",
]);

/**
 * Whether a guest keeps the settings entry with this id.
 *
 * @param id Entry id from UserSettings.tsx, matched exactly
 * @returns Whether the entry stays visible
 */
export function guestSettingsPageAllowed(id: string): boolean {
  return GUEST_SETTINGS_PAGES.includes(id);
}
