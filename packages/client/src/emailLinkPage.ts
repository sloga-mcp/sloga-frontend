/**
 * Pages that are opened from a link in an email: confirm an email, set a new
 * password, delete the account, replace a lost passkey. Recovery takes its
 * token out of the address, so that page counts without one too.
 */
const RE_EMAIL_LINK_PAGE =
  /^\/login\/(?:(?:verify|reset|delete)\/[^/]|passkey\/recover(?:\/|$))/;

/**
 * Whether a path is a page that is opened from a link in an email
 * @param pathname Path of the current page
 */
export function isEmailLinkPage(pathname: string): boolean {
  return RE_EMAIL_LINK_PAGE.test(pathname);
}
