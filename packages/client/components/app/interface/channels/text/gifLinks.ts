/**
 * Pages and files of the GIF providers. The GIF picker sends GIPHY's file
 * link, which is on a numbered media host (`media0.giphy.com`), not on
 * `giphy.com` itself. The host has to end at the slash, so the link text is
 * never hidden for a look-alike such as `giphy.com.example.net`.
 */
export const GIF_PROVIDERS_REGEX =
  /^https:\/\/(tenor\.com|gifbox\.me|(?:media\d*\.|i\.)?giphy\.com)\//;
