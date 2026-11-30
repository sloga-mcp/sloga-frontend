/**
 * Hides chat markup from a translation model and puts it back afterwards.
 *
 * A model sees `<@01H...>` or a URL as noise and rewrites it, and it would
 * happily translate the body of a spoiler. Everything that must come back
 * byte for byte is swapped for a numbered placeholder before translation and
 * swapped back after it:
 *
 * - user, role and channel mentions, `@everyone`, `@online`, timestamps
 * - custom emoji (`:ID:`) and `:shortcode:` emoji
 * - inline code and fenced code blocks
 * - URLs, email addresses and the `](target)` half of a markdown link
 * - spoilers, delimiters included, so their body never reaches the model
 *
 * The syntaxes mirror the markdown renderer, but nothing is imported from it:
 * this module has no dependencies, so it loads in a worker and under plain
 * node.
 *
 * Placeholder shape: `{0}`, `{1}`, ... Measured against the Portuguese to
 * English model, with up to ten placeholders in a sentence, it came back
 * intact every time while the numbers stayed below 50; rare bracket
 * characters, word-like codes and XML-like tags all did worse. Input that
 * already looks like a placeholder is itself masked, so a placeholder found
 * in the output is always one of ours.
 */

export interface Masked {
  /** The text with every protected region replaced by a placeholder. */
  masked: string;
  /**
   * Puts the protected regions back into the translated text. Returns `null`
   * when the translation lost, repeated or invented a placeholder, because
   * the result would then be missing a mention, a link or a spoiler.
   */
  restore(translated: string): string | null;
}

/**
 * Longest text that is scanned. Anything longer is protected as a whole, so
 * the work stays bounded and nothing in it can leak. The engine refuses
 * shorter texts than this already.
 */
export const MASK_MAX_CHARS = 4000;

/**
 * A placeholder as the model may hand it back: it sometimes pads the number
 * with a space. The same pattern decides what counts as a lookalike in the
 * input, which is what keeps the two from being confused.
 */
const TOKEN_SOURCE = "\\{\\s{0,2}([0-9]{1,4})\\s{0,2}\\}";
const RE_TOKEN = new RegExp(TOKEN_SOURCE, "g");
const RE_TOKEN_AT = new RegExp(TOKEN_SOURCE, "y");

function token(index: number): string {
  return `{${index}}`;
}

const ULID = "[0-9ABCDEFGHJKMNPQRSTVWXYZ]{26}";

/**
 * Everything the renderer reads between angle brackets: user and role
 * mentions, channel mentions (its channel pattern really is `[A-z0-9]`),
 * timestamps and autolinks.
 */
const RE_ANGLE = new RegExp(
  `<(?:[@%]${ULID}|#[A-z0-9]{26}|t:[0-9]+(?::\\w)?|(?:https?|ftp):\\/\\/[^\\s<>|]+|mailto:[^\\s<>|]+)>`,
  "y",
);

const RE_MASS_MENTION = /@(?:everyone|online)/y;

/**
 * Custom emoji by ID, or a shortcode. A shortcode needs one character that is
 * not a digit, so the middle of `10:30:45` is left alone.
 */
const RE_EMOJI = new RegExp(
  `:(?:${ULID}|(?=[0-9]{0,31}[A-Za-z_+-])[A-Za-z0-9_+-]{1,32}):`,
  "y",
);

/**
 * A bare link. It stops at `||` so that a spoiler closing right after a link
 * is still seen as closing.
 */
const RE_URL = /(?:https?|ftp):\/\/(?:[^\s<>|]|\|(?!\|))+/iy;
const RE_MAILTO = /mailto:[^\s<>|]+/iy;
const RE_EMAIL_DOMAIN = /[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+/y;

/**
 * The target half of a markdown link, from `](` to `)`. No part of it may
 * hold a `|`: if the text turns out not to be a link, a `||` inside it is a
 * spoiler delimiter and must stay visible to the spoiler pass.
 */
const RE_LINK_TARGET =
  /\]\((?:<[^<>|\n]*>|[^()|\s]*(?:\([^()|\s]*\)[^()|\s]*)*)(?:[ \t]+(?:"[^"|\n]*"|'[^'|\n]*'))?[ \t]*\)/y;

const RE_NOT_SPACE_RUN = /\S*/y;

/** What may stand between the start of a line and a code fence. */
const RE_FENCE_PREFIX = /^(?: {0,3}>)* {0,3}$/;
const FENCE_PREFIX_MAX = 64;

/**
 * A delimiter spelled so that it does not read `||` here but does once the
 * renderer has resolved escapes and entities: `\|` or `&#124;` next to
 * another pipe.
 */
const PIPE_ALIAS =
  "(?:\\\\\\||&(?:#0*124|#[xX]0*7[cC]|vert|verbar|VerticalLine);)";
const RE_HIDDEN_DELIMITER = new RegExp(
  `${PIPE_ALIAS}(?:\\||${PIPE_ALIAS})|\\|${PIPE_ALIAS}`,
);

/** Characters that can open or close a construct wrapping other text. */
const RE_FIRST_OPENER = /[*_~[<`]/;
const CLOSERS = "*_~]>`";

const BACKTICK = 96;
const NEWLINE = 10;

const KIND_INLINE = 0;
const KIND_CODE = 1;
const KIND_FENCE = 2;
const KIND_LINK_TARGET = 3;

interface Span {
  start: number;
  end: number;
}

interface Atom extends Span {
  kind: number;
}

/** Runs a sticky pattern at one position; returns where it ended, or -1. */
function matchAt(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

function isEmailLocalChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 46 || // .
    code === 95 || // _
    code === 37 || // %
    code === 43 || // +
    code === 45 // -
  );
}

/**
 * Drops the punctuation that usually follows a link rather than belonging to
 * it, including a closing bracket that was never opened inside the link.
 */
function trimLinkEnd(text: string, start: number, end: number): number {
  let depth = 0;
  for (let k = start; k < end; k++) {
    const char = text[k];
    if (char === "(") depth++;
    else if (char === ")") depth--;
  }

  while (end > start + 1) {
    const char = text[end - 1];
    if (char === ")" && depth < 0) depth++;
    else if (!".,;:!?'\"*_~]".includes(char)) break;
    end--;
  }

  return end;
}

/**
 * Where a fenced block opened by `run` backticks ends: after the first line
 * that holds only a fence at least as long, or at the end of the text.
 */
function fenceEnd(text: string, from: number, run: number): number {
  const closer = new RegExp(
    `\\n(?: {0,3}>)* {0,3}\`{${run},}[ \\t\\r]*(?=\\n|$)`,
    "g",
  );
  closer.lastIndex = from;
  return closer.test(text) ? closer.lastIndex : text.length;
}

/**
 * Finds every protected region except spoilers, in order and without
 * overlaps. One pass over the text; each character starts at most one
 * bounded attempt.
 */
function findAtoms(text: string): Atom[] {
  const atoms: Atom[] = [];
  const length = text.length;

  let i = 0;
  // End of the last atom: an email may reach back, but never into one
  let floor = 0;
  let lineStart = 0;
  // A failed link target is not retried inside the same unbroken run
  let noLinkBefore = 0;
  // Per backtick run length: no closing run exists before this index
  const noCloserBefore = new Map<number, number>();

  const push = (start: number, end: number, kind: number) => {
    atoms.push({ start, end, kind });
    for (let k = end - 1; k >= i; k--) {
      if (text.charCodeAt(k) === NEWLINE) {
        lineStart = k + 1;
        break;
      }
    }
    floor = end;
    i = end;
  };

  while (i < length) {
    const code = text.charCodeAt(i);

    if (code === NEWLINE) {
      lineStart = ++i;
      continue;
    }

    if (code === BACKTICK) {
      let runEnd = i + 1;
      while (text.charCodeAt(runEnd) === BACKTICK) runEnd++;
      const run = runEnd - i;

      if (
        run >= 3 &&
        i - lineStart <= FENCE_PREFIX_MAX &&
        RE_FENCE_PREFIX.test(text.slice(lineStart, i))
      ) {
        push(i, fenceEnd(text, runEnd, run), KIND_FENCE);
        continue;
      }

      // Inline code closes on a run of the same length. Only the same line
      // is searched: a span reaching over lines may not be one at all (list
      // items, block quotes), and guessing wrong would hide a delimiter.
      let close = -1;
      if (runEnd >= (noCloserBefore.get(run) ?? 0)) {
        let j = runEnd;
        while (j < length) {
          const next = text.charCodeAt(j);
          if (next === NEWLINE) break;
          if (next !== BACKTICK) {
            j++;
            continue;
          }
          let k = j + 1;
          while (text.charCodeAt(k) === BACKTICK) k++;
          if (k - j === run) {
            close = k;
            break;
          }
          j = k;
        }
        if (close === -1) noCloserBefore.set(run, j);
      }

      if (close === -1) i = runEnd;
      else push(i, close, KIND_CODE);
      continue;
    }

    let end = -1;
    let start = i;
    let kind = KIND_INLINE;

    switch (code) {
      case 60: // <
        end = matchAt(RE_ANGLE, text, i);
        break;
      case 64: {
        // @
        let local = i;
        while (
          local > floor &&
          i - local < 64 &&
          isEmailLocalChar(text.charCodeAt(local - 1))
        )
          local--;
        if (local < i) {
          end = matchAt(RE_EMAIL_DOMAIN, text, i + 1);
          if (end !== -1) start = local;
        }
        if (end === -1) end = matchAt(RE_MASS_MENTION, text, i);
        break;
      }
      case 58: // :
        end = matchAt(RE_EMOJI, text, i);
        break;
      case 93: // ]
        if (i >= noLinkBefore && text.charCodeAt(i + 1) === 40) {
          end = matchAt(RE_LINK_TARGET, text, i);
          if (end === -1) noLinkBefore = matchAt(RE_NOT_SPACE_RUN, text, i);
          else kind = KIND_LINK_TARGET;
        }
        break;
      case 72: // H
      case 104: // h
      case 70: // F
      case 102: // f
        end = matchAt(RE_URL, text, i);
        if (end !== -1) end = trimLinkEnd(text, i, end);
        break;
      case 77: // M
      case 109: // m
        end = matchAt(RE_MAILTO, text, i);
        if (end !== -1) end = trimLinkEnd(text, i, end);
        break;
      case 123: // {
        end = matchAt(RE_TOKEN_AT, text, i);
        break;
    }

    if (end === -1) i++;
    else push(start, end, kind);
  }

  return atoms;
}

/**
 * Finds the regions the renderer hides as spoilers.
 *
 * The renderer pairs `||` delimiters per paragraph and hides everything after
 * an unclosed one. Finding its paragraphs and telling which delimiters sit
 * inside bold text, a link label or code would take its whole parser, so this
 * works per block of lines (blank lines and code fences separate blocks) and
 * only pairs delimiters where every reading agrees:
 *
 * - Lines with an even number of delimiters pair up the same way however the
 *   block is split into paragraphs. From the unpaired delimiter of the first
 *   line with an odd number, the rest of the block is hidden.
 * - If a delimiter might not be one (it sits between characters that could
 *   wrap it, or inside inline code), or one might be spelled differently
 *   (`\|`, `&#124;`), the block is hidden from its first delimiter on.
 *
 * Erring this way only ever leaves visible text untranslated; it never sends
 * hidden text to the model.
 */
function findSpoilers(text: string, atoms: readonly Atom[]): Span[] {
  // No pipe, literal or as an entity, means no delimiter
  if (!text.includes("|") && !text.includes("&")) return [];

  // The text with atoms blanked out, same length, so indexes carry over.
  // Fences become line breaks: they end a paragraph the way a blank line does
  const parts: string[] = [];
  // Inline code holding a delimiter: the renderer may read it differently
  const doubtful: number[] = [];
  let at = 0;
  for (const atom of atoms) {
    const size = atom.end - atom.start;
    parts.push(text.slice(at, atom.start));
    if (atom.kind === KIND_FENCE) {
      parts.push("\n".repeat(size));
    } else if (atom.kind === KIND_LINK_TARGET) {
      parts.push("]" + "x".repeat(size - 1));
    } else {
      if (
        atom.kind === KIND_CODE &&
        text.slice(atom.start, atom.end).includes("||")
      )
        doubtful.push(atom.start);
      parts.push("x".repeat(size));
    }
    at = atom.end;
  }
  parts.push(text.slice(at));
  const shadow = parts.join("");

  const spoilers: Span[] = [];
  let nextDoubtful = 0;

  let blockStart = -1;
  let blockEnd = -1;
  let lineAt = 0;
  while (lineAt <= shadow.length) {
    let lineEnd = shadow.indexOf("\n", lineAt);
    if (lineEnd === -1) lineEnd = shadow.length;

    let blank = true;
    for (let k = lineAt; k < lineEnd; k++) {
      const code = shadow.charCodeAt(k);
      if (code !== 32 && code !== 9 && code !== 13) {
        blank = false;
        break;
      }
    }

    if (!blank) {
      if (blockStart === -1) blockStart = lineAt;
      blockEnd = lineEnd;
    }

    if (blockStart !== -1 && (blank || lineEnd === shadow.length)) {
      let forced = -1;
      while (
        nextDoubtful < doubtful.length &&
        doubtful[nextDoubtful] < blockEnd
      ) {
        if (forced === -1 && doubtful[nextDoubtful] >= blockStart)
          forced = doubtful[nextDoubtful];
        nextDoubtful++;
      }
      scanBlock(shadow, blockStart, blockEnd, forced, spoilers);
      blockStart = -1;
    }

    lineAt = lineEnd + 1;
  }

  return spoilers;
}

function scanBlock(
  shadow: string,
  blockStart: number,
  blockEnd: number,
  forced: number,
  spoilers: Span[],
): void {
  const block = shadow.slice(blockStart, blockEnd);

  const delimiters: number[] = [];
  for (
    let found = block.indexOf("||");
    found !== -1;
    found = block.indexOf("||", found + 2)
  )
    delimiters.push(found);

  // Hide from the earliest point any reading could start a spoiler
  let hideFrom = forced === -1 ? -1 : forced - blockStart;
  const consider = (index: number) => {
    if (index !== -1 && (hideFrom === -1 || index < hideFrom)) hideFrom = index;
  };

  consider(block.search(RE_HIDDEN_DELIMITER));

  if (delimiters.length > 0) {
    if (hideFrom !== -1) {
      consider(delimiters[0]);
    } else {
      const firstOpener = block.search(RE_FIRST_OPENER);
      let lastCloser = -1;
      // `)` closes a link target, which matters only where one opens
      const closers = block.includes("](") ? CLOSERS + ")" : CLOSERS;
      for (let k = block.length - 1; k >= 0; k--) {
        if (closers.includes(block[k])) {
          lastCloser = k;
          break;
        }
      }
      if (
        firstOpener !== -1 &&
        delimiters.some((index) => firstOpener < index && index < lastCloser)
      )
        consider(delimiters[0]);
    }
  }

  if (hideFrom !== -1) {
    spoilers.push({ start: blockStart + hideFrom, end: blockEnd });
    return;
  }

  // Every delimiter is certain: pair them line by line
  let d = 0;
  let lineAt = 0;
  while (d < delimiters.length) {
    let lineEnd = block.indexOf("\n", lineAt);
    if (lineEnd === -1) lineEnd = block.length;

    let last = d;
    while (last < delimiters.length && delimiters[last] < lineEnd) last++;

    for (; d + 1 < last; d += 2) {
      spoilers.push({
        start: blockStart + delimiters[d],
        end: blockStart + delimiters[d + 1] + 2,
      });
    }

    if (d < last) {
      spoilers.push({ start: blockStart + delimiters[d], end: blockEnd });
      return;
    }

    lineAt = lineEnd + 1;
  }
}

/** Whether only spaces and tabs lie between two indexes. */
function onlyPadding(text: string, from: number, to: number): boolean {
  for (let k = from; k < to; k++) {
    const code = text.charCodeAt(k);
    if (code !== 32 && code !== 9) return false;
  }
  return true;
}

/**
 * Spoilers and the atoms outside them, in order. Neighbours separated by
 * nothing but spaces share one placeholder: a row of placeholders is where
 * the model is most likely to drop one.
 */
function protectedSpans(text: string): Span[] {
  const atoms = findAtoms(text);
  const spoilers = findSpoilers(text, atoms);

  const spans: Span[] = [];
  const add = (span: Span) => {
    const previous = spans[spans.length - 1];
    if (previous && onlyPadding(text, previous.end, span.start))
      previous.end = span.end;
    else spans.push({ start: span.start, end: span.end });
  };

  let s = 0;
  for (const atom of atoms) {
    while (s < spoilers.length && spoilers[s].end <= atom.start)
      add(spoilers[s++]);
    // An atom inside a spoiler is restored with it
    if (s < spoilers.length && spoilers[s].start <= atom.start) continue;
    add(atom);
  }
  while (s < spoilers.length) add(spoilers[s++]);

  return spans;
}

function build(masked: string, originals: readonly string[]): Masked {
  return {
    masked,
    restore(translated) {
      const seen = new Array<boolean>(originals.length).fill(false);
      const parts: string[] = [];
      let found = 0;
      let at = 0;

      for (const match of translated.matchAll(RE_TOKEN)) {
        const index = Number(match[1]);
        // Unknown, repeated, or not spelled the way it was sent (`{007}`)
        if (
          index >= originals.length ||
          seen[index] ||
          match[1] !== String(index)
        )
          return null;

        seen[index] = true;
        found++;
        parts.push(translated.slice(at, match.index), originals[index]);
        at = match.index + match[0].length;
      }

      if (found !== originals.length) return null;

      parts.push(translated.slice(at));
      return parts.join("");
    },
  };
}

/**
 * Replaces everything that must survive translation unchanged, spoilers
 * included, with placeholders.
 */
export function maskMarkup(text: string): Masked {
  if (text.length > MASK_MAX_CHARS) return build(token(0), [text]);

  const spans = protectedSpans(text);
  const originals: string[] = [];
  const parts: string[] = [];
  let at = 0;
  for (const span of spans) {
    parts.push(text.slice(at, span.start), token(originals.length));
    originals.push(text.slice(span.start, span.end));
    at = span.end;
  }
  parts.push(text.slice(at));

  return build(parts.join(""), originals);
}

/**
 * Whether masked text still holds anything to translate. A message that is
 * only a link, an emoji or a spoiler has no letters left once its
 * placeholders are set aside.
 */
export function hasTranslatableText(masked: string): boolean {
  return /\p{L}/u.test(masked.replace(RE_TOKEN, " "));
}
