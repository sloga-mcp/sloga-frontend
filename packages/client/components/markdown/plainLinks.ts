import LinkifyIt from "linkify-it";

/** Finds the links in a text: only those written with their `https://` */
export const linkify = new LinkifyIt({
  fuzzyLink: false,
});

export interface TextPart {
  text: string;

  /** Where the text leads, when it is a link */
  url?: string;
}

/**
 * Cut a plain text into its links and the text around them
 * @param content Text
 * @returns Parts which joined together give the text again
 */
export function splitLinks(content: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;

  for (const link of linkify.match(content) ?? []) {
    if (link.index > end) parts.push({ text: content.slice(end, link.index) });
    parts.push({
      text: content.slice(link.index, link.lastIndex),
      url: link.url,
    });
    end = link.lastIndex;
  }

  if (end < content.length) parts.push({ text: content.slice(end) });
  return parts;
}
