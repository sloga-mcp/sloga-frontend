/**
 * Invite links: what counts as an invite code, the `sloga://` link the
 * desktop apps open, and which links stay inside the app.
 *
 * Kept free of imports so `node --test` can load it on its own
 * (inviteLinks.test.ts).
 */

/**
 * An invite code as the `sloga://invite/<code>` link carries it: 1–64 ASCII
 * letters or digits. Real codes are 8 characters from an alphanumeric
 * alphabet. The desktop shells apply the same rule before a code reaches
 * the page (electron-shell/src/deep-link.js, src-tauri/src/deep_link.rs).
 * No `g` flag: `test` stays stateless.
 */
export const INVITE_CODE_RE: RegExp = /^[A-Za-z0-9]{1,64}$/;

/** The URL scheme the desktop installers register. */
export const DEEP_LINK_SCHEME = "sloga";

/**
 * The invite code in whatever was typed or pasted into the Join box: a full
 * link (`https://app.sloga.gg/invite/CODE`, `stt.gg/CODE`) or the code
 * itself.
 *
 * A fresh, non-global regex per call: the old module-level `/g` regex kept
 * `lastIndex` between submits, so a second pasted link in the same session
 * could fail to match.
 */
export function inviteCodeFromInput(input: string): string {
  const text = input.trim();
  const match = /(?:invite|stt\.gg)\/([a-z0-9]+)/i.exec(text);
  return match ? match[1] : text;
}

/**
 * `sloga://invite/CODE`, the link that opens an invite in the installed
 * desktop app, or undefined when the code is not one the shells accept.
 */
export function appInviteDeepLink(code: string): string | undefined {
  return INVITE_CODE_RE.test(code)
    ? `${DEEP_LINK_SCHEME}://invite/${code}`
    : undefined;
}

/**
 * Whether this browser runs on a desktop OS the Sloga desktop app exists
 * for (Windows, macOS, Linux). Phones and tablets have no `sloga://`
 * handler yet. iPadOS reports a Mac user agent, so a "Mac" with a touch
 * screen is treated as an iPad.
 */
export function isDesktopBrowser(
  userAgent: string,
  maxTouchPoints: number,
): boolean {
  if (/Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(userAgent)) return false;
  if (/Macintosh/i.test(userAgent)) return maxTouchPoints <= 1;
  return /Windows NT|Linux|X11/i.test(userAgent);
}

/**
 * Whether to offer "Open in the Sloga app" (a `sloga://invite/` link) on
 * this page: a web page (not inside any Sloga app, and served over http(s)),
 * on a desktop OS, in a Sloga build. `inSlogaApp` covers what
 * `isNativeShell()` does not: the Electron shell (Linux, macOS) is detected
 * by its `slogaShell` preload, not by `isNativeShell()`.
 */
export function offerOpenInApp(page: {
  inSlogaApp: boolean;
  protocol: string;
  userAgent: string;
  maxTouchPoints: number;
  isStoat: boolean;
}): boolean {
  return (
    !page.inSlogaApp &&
    !page.isStoat &&
    (page.protocol === "https:" || page.protocol === "http:") &&
    isDesktopBrowser(page.userAgent, page.maxTouchPoints)
  );
}

/**
 * App paths a link may point at and still open inside the app. Anchored at
 * the start of the path: files (`/autumn/...`), the API, update feeds and
 * other same-host resources whose path merely CONTAINS one of these words
 * must keep opening as normal links.
 */
const IN_APP_PATH_RE =
  /^\/(app|home|pwa|dev|invite|bot|friends|server|channel|discover)(\/|$)/;

/**
 * Whether a link opens inside the app rather than in a browser: it is on one
 * of `origins` and its path starts with an app route. The caller passes both
 * the page's own origin and the app's public origin, because in the desktop
 * shells the page runs on `app://bundle` or `tauri.localhost` while shared
 * links say `https://app.sloga.gg`.
 */
export function isInAppLink(
  url: { origin: string; pathname: string },
  origins: readonly string[],
): boolean {
  return origins.includes(url.origin) && IN_APP_PATH_RE.test(url.pathname);
}
