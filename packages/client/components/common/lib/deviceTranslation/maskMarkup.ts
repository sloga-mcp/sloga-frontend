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
 *
 * A spoiler, delimiters included, is swapped for a placeholder too, so its
 * body never reaches the model. It does not come back: a translation is shown
 * as plain text, where nothing would hide it again, so its placeholder turns
 * into a fixed marker instead.
 *
 * The syntaxes mirror the markdown renderer, but nothing is imported from it:
 * this module has no dependencies, so it loads in a worker and under plain
 * node. It therefore cannot know everything the renderer's parser knows, and
 * one rule settles every case where the two could read a message differently:
 * hide more.
 *
 * - The renderer hides nothing that comes before the first pipe of a message,
 *   however that pipe is spelled. That much is always safe to translate.
 * - After it, `||` delimiters are paired only in a message that holds nothing
 *   which could make the renderer count them differently (see
 *   `findSpoilers`). In any other message everything from the first pipe to
 *   the end of the message is treated as one spoiler.
 * - Code, a link or any other region that would come back as written comes
 *   back as the marker instead when it holds a delimiter: if the renderer
 *   does not read it as code after all, the delimiter is live.
 *
 * The cost is a translation that leaves out text the reader can see, or that
 * shows the marker where the message has `a || b` in code. The other way
 * round would print a spoiler in clear.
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
   * Puts the protected regions back into the translated text, with a fixed
   * marker where a spoiler was. Returns `null` when the translation lost,
   * repeated or invented a placeholder, because the result would then be
   * missing a mention, a link or the place of a spoiler.
   */
  restore(translated: string): string | null;
}

/**
 * Longest text that is scanned. Anything longer is protected as a whole and
 * treated as one spoiler, so the work stays bounded and nothing in it can
 * leak. The engine refuses shorter texts than this already.
 */
export const MASK_MAX_CHARS = 4000;

/**
 * What stands in a restored translation where the message had a spoiler. It
 * is the same for every spoiler, so it says nothing about the hidden text,
 * not even how long it was.
 */
const SPOILER_MARKER = "||…||";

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
const RE_NOT_NEWLINE = /[^\n]/g;

/**
 * A user or role mention, a channel or a timestamp made of letters and
 * digits only. The channel pattern also lets through `_`, `[` and a
 * backtick, and with one of those inside it is not this.
 */
const RE_MENTION_LIKE = /^<[@%#t][0-9A-Za-z:]*>$/;

/** What may stand between the start of a line and a code fence. */
const RE_FENCE_PREFIX = /^(?: {0,3}>)* {0,3}$/;
const FENCE_PREFIX_MAX = 64;

/** A pipe written as a character reference, which the renderer resolves. */
const PIPE_ENTITY = "&(?:#0*124|#[xX]0*7[cC]|vert|verbar|VerticalLine);";

/**
 * A delimiter spelled so that it does not read `||` here but does once the
 * renderer has resolved escapes and entities: `\|` or `&#124;` next to
 * another pipe.
 */
const PIPE_ALIAS = `(?:\\\\\\||${PIPE_ENTITY})`;
const RE_HIDDEN_DELIMITER = new RegExp(
  `${PIPE_ALIAS}(?:\\||${PIPE_ALIAS})|\\|${PIPE_ALIAS}`,
);

/** The first pipe of a text however it is spelled, escape included. */
const RE_ANY_PIPE = new RegExp(`\\\\?\\||${PIPE_ENTITY}`);

/**
 * What makes a region that would come back as written come back as the
 * marker instead: a delimiter, or a spelling of the pipe that only means
 * something outside code. A lone `|` is neither, so a shell pipeline or a
 * table in a code block is left alone.
 */
const RE_LIVE_PIPE = new RegExp(`\\|\\||\\\\\\||${PIPE_ENTITY}`);

/**
 * A spelling the renderer resolves before its later passes read the text: a
 * backslash before ASCII punctuation, or anything shaped like a character
 * reference (`&#46;`, `&#x2e;`, `&period;`). Those passes work on the
 * resolved text and so can see a construct that a scan of the written text
 * cannot: `www\.a.b`, `www&period;a.b` and `http:\/\/a.b` all become bare
 * links there. The lengths are the parser's own limits. A name is not looked
 * up: whatever has the shape of a reference counts as one.
 */
const RE_RESOLVED_SPELLING =
  /\\[!-/:-@[-`{-~]|&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[0-9A-Za-z]{1,31});/;

/**
 * Characters that can open or close a construct wrapping other text. `$` is
 * among them for display math, whose body is not text to the renderer.
 */
const RE_FIRST_OPENER = /[*_~[<`$]/;
const CLOSERS = "*_~]>`$";

/**
 * Line starts the renderer rewrites before it parses: it strips list and
 * quote markers nested more than four deep, line break included, and it
 * marks a line that starts with `+` in the blank line above it, which is
 * then no longer blank. Either way two paragraphs become one.
 */
const RE_REWRITTEN_LINE_START =
  /^(?:[>*+-][^\S\r\n]*){4}[>*+-]|^[^\S\n]*\n[^\S\n]*\+/m;

const BACKTICK = 96;
const NEWLINE = 10;
const RETURN = 13;
const PIPE = 124;
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

const KIND_INLINE = 0;
const KIND_FENCE = 1;

interface Span {
  start: number;
  end: number;
}

interface Atom extends Span {
  kind: number;
}

interface Protected extends Span {
  /** What the placeholder for this region turns back into. */
  restored: string;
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
 * Whether the line holds another backtick after the run that might open a
 * fence. If it does, the run opens no fence: the renderer reads the line as
 * a paragraph, as in "```js``` is nice", and a spoiler after it is live.
 */
function backtickBeforeLineEnd(text: string, from: number): boolean {
  const backtick = text.indexOf("`", from);
  if (backtick === -1) return false;
  const lineEnd = text.indexOf("\n", from);
  return lineEnd === -1 || backtick < lineEnd;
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
        RE_FENCE_PREFIX.test(text.slice(lineStart, i)) &&
        !backtickBeforeLineEnd(text, runEnd)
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
      else push(i, close, KIND_INLINE);
      continue;
    }

    let end = -1;
    let start = i;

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
    else push(start, end, KIND_INLINE);
  }

  return atoms;
}

/**
 * Whether the text breaks a line in a way only the renderer acts on: a
 * carriage return on its own, or a Unicode line or paragraph separator. The
 * renderer can end a paragraph there, in the middle of what is one line here.
 */
function hasOddLineBreak(text: string): boolean {
  for (let k = 0; k < text.length; k++) {
    const code = text.charCodeAt(k);
    if (code === 0x2028 || code === 0x2029) return true;
    if (code === RETURN && text.charCodeAt(k + 1) !== NEWLINE) return true;
  }
  return false;
}

/**
 * Whether a delimiter could be part of a bare link. The renderer links
 * `www.` and `http://` text up to the next space, pipes included, and a
 * delimiter inside a link is not one: `||www.a.b||` never closes. Only a
 * link written out is found here; one that exists once escapes and
 * references are resolved is what `RE_RESOLVED_SPELLING` is for.
 */
function linkMayHoldDelimiter(text: string): boolean {
  let inLink = false;
  for (let k = 0; k < text.length; k++) {
    const code = text.charCodeAt(k);
    if (code === 32 || code === 9 || code === NEWLINE || code === RETURN) {
      inLink = false;
    } else if (inLink) {
      if (code === PIPE && text.charCodeAt(k + 1) === PIPE) return true;
    } else if (code === 46) {
      // "www."
      inLink = k >= 3 && text.slice(k - 3, k).toLowerCase() === "www";
    } else if (code === 47) {
      // "://"
      inLink = text.charCodeAt(k - 1) === 47 && text.charCodeAt(k - 2) === 58;
    }
  }
  return false;
}

/**
 * Whether a delimiter sits between a character that could open a construct
 * and one that could close it. Inside bold text, a link label, a tag or
 * math, the renderer does not read `||` as a delimiter.
 */
function wrapMayHoldDelimiter(
  text: string,
  delimiters: readonly number[],
): boolean {
  const firstOpener = text.search(RE_FIRST_OPENER);
  if (firstOpener === -1) return false;

  // `)` closes a link target, which matters only where one opens
  const closers = text.includes("](") ? CLOSERS + ")" : CLOSERS;
  let lastCloser = -1;
  for (let k = text.length - 1; k > firstOpener; k--) {
    if (closers.includes(text[k])) {
      lastCloser = k;
      break;
    }
  }

  return delimiters.some((index) => firstOpener < index && index < lastCloser);
}

/**
 * Finds the regions the renderer hides as spoilers.
 *
 * The renderer pairs `||` delimiters per paragraph and hides everything after
 * an unclosed one. Finding its paragraphs and telling which delimiters sit
 * inside bold text, a link label or code would take its whole parser. This
 * does not try. It pairs delimiters only in a message where every reading
 * gives the same answer, and gives up on any other:
 *
 * - Nothing is hidden before the first pipe of the message, because a
 *   spoiler starts at a delimiter and a delimiter is made of pipes.
 * - If anything in the message could make the renderer count delimiters
 *   differently, everything from that first pipe to the end of the message
 *   is hidden. That is the case when a delimiter is spelled another way
 *   (`\|`, `&#124;`), sits between characters that could wrap it, follows a
 *   bare link, or stands in inline code; when a line is broken by a lone
 *   carriage return or a Unicode separator; when a line starts in a way the
 *   renderer rewrites; when the message holds a zero-width space, which the
 *   renderer can drop together with the line break on either side of it,
 *   joining two pipes or two paragraphs; and when it holds an escape or a
 *   character reference anywhere, code included. The renderer resolves
 *   those first, and the passes that read the resolved text can see what the
 *   scan of the written text here cannot, so in that case more is hidden. A
 *   message with a spoiler and an escape or a reference loses its tail to
 *   that. A message without a pipe is never touched.
 * - Otherwise the message is split at blank lines and code fences, which end
 *   a paragraph in every reading. Lines with an even number of delimiters
 *   pair up the same way however the lines between two blank ones are
 *   grouped into paragraphs; from the unpaired delimiter of the first line
 *   with an odd number, everything up to the next blank line is hidden.
 *
 * Erring this way only ever leaves visible text untranslated; it never sends
 * hidden text to the model.
 */
function findSpoilers(text: string, atoms: readonly Atom[]): Span[] {
  // No pipe, literal or as an entity, means no delimiter
  if (!text.includes("|") && !text.includes("&")) return [];
  const firstPipe = text.search(RE_ANY_PIPE);
  if (firstPipe === -1) return [];

  // Two views of the text, same length, so indexes carry over. In `shadow`
  // every atom is blanked out, which leaves the delimiters that count. In
  // `open` the atoms stand as written: what reads as code, a link or an
  // emoji here may be plain text to the renderer, so an escape, a link glued
  // to a pipe or a character that wraps a delimiter has to be looked for in
  // them too. Fences become line breaks in both: they end a paragraph the
  // way a blank line does
  const shadowParts: string[] = [];
  const openParts: string[] = [];
  // Inline code holding a delimiter: the renderer may read it differently
  let atomHoldsDelimiter = false;
  let hideFrom = firstPipe;
  let at = 0;
  for (const atom of atoms) {
    const size = atom.end - atom.start;
    const before = text.slice(at, atom.start);
    shadowParts.push(before);
    openParts.push(before);
    if (atom.kind === KIND_FENCE) {
      const gap = "\n".repeat(size);
      shadowParts.push(gap);
      openParts.push(gap);
    } else {
      const original = text.slice(atom.start, atom.end);
      if (original.includes("||")) atomHoldsDelimiter = true;
      // A mention, channel or timestamp opens nothing, whatever stands
      // around it, but its `>` can still close a tag opened before it
      openParts.push(
        RE_MENTION_LIKE.test(original) ? "x".repeat(size - 1) + ">" : original,
      );
      // A line break inside an atom still ends the line
      shadowParts.push(
        original.includes("\n")
          ? original.replace(RE_NOT_NEWLINE, "x")
          : "x".repeat(size),
      );
    }
    // An atom is hidden whole or not at all
    if (atom.start < firstPipe && firstPipe < atom.end) hideFrom = atom.start;
    at = atom.end;
  }
  const rest = text.slice(at);
  shadowParts.push(rest);
  openParts.push(rest);
  const shadow = shadowParts.join("");
  const open = openParts.join("");

  const delimiters: number[] = [];
  for (
    let found = shadow.indexOf("||");
    found !== -1;
    found = shadow.indexOf("||", found + 2)
  )
    delimiters.push(found);

  if (
    text.includes(ZERO_WIDTH_SPACE) ||
    RE_HIDDEN_DELIMITER.test(open) ||
    atomHoldsDelimiter ||
    (delimiters.length > 0 &&
      (RE_RESOLVED_SPELLING.test(text) ||
        hasOddLineBreak(text) ||
        RE_REWRITTEN_LINE_START.test(text) ||
        linkMayHoldDelimiter(open) ||
        wrapMayHoldDelimiter(open, delimiters)))
  )
    return [{ start: hideFrom, end: text.length }];

  // Every delimiter is certain: pair them line by line, block by block
  const spoilers: Span[] = [];
  let d = 0;
  // Where the spoiler left unclosed in this block starts, and the block ends
  let unclosed = -1;
  let blockEnd = -1;
  let lineAt = 0;
  while (d < delimiters.length || unclosed !== -1) {
    let lineEnd = shadow.indexOf("\n", lineAt);
    if (lineEnd === -1) lineEnd = shadow.length;

    let blank = true;
    for (let k = lineAt; k < lineEnd; k++) {
      const code = shadow.charCodeAt(k);
      if (code !== 32 && code !== 9 && code !== RETURN) {
        blank = false;
        break;
      }
    }

    if (!blank) {
      blockEnd = lineEnd;

      let last = d;
      while (last < delimiters.length && delimiters[last] < lineEnd) last++;

      if (unclosed === -1) {
        for (; d + 1 < last; d += 2)
          spoilers.push({ start: delimiters[d], end: delimiters[d + 1] + 2 });
        if (d < last) unclosed = delimiters[d];
      }
      // Delimiters after an unclosed one are inside it
      d = last;
    }

    if (unclosed !== -1 && (blank || lineEnd === shadow.length)) {
      spoilers.push({ start: unclosed, end: blockEnd });
      unclosed = -1;
    }

    lineAt = lineEnd + 1;
  }

  return spoilers;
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
 *
 * An atom comes back as it was written, unless it holds a delimiter: what
 * reads as code or a link here may be plain text to the renderer, and then
 * the delimiter hides something. A spoiler comes back as the marker, whatever
 * it held.
 */
function protectedSpans(text: string): Protected[] {
  const atoms = findAtoms(text);
  const spoilers = findSpoilers(text, atoms);

  const spans: Protected[] = [];
  const add = (span: Span, hidden: boolean) => {
    const written = text.slice(span.start, span.end);
    const restored =
      hidden || RE_LIVE_PIPE.test(written) ? SPOILER_MARKER : written;
    const previous = spans[spans.length - 1];
    if (previous && onlyPadding(text, previous.end, span.start)) {
      previous.restored += text.slice(previous.end, span.start) + restored;
      previous.end = span.end;
    } else spans.push({ start: span.start, end: span.end, restored });
  };

  let s = 0;
  for (const atom of atoms) {
    while (s < spoilers.length && spoilers[s].end <= atom.start)
      add(spoilers[s++], true);
    // An atom inside a spoiler is hidden with it
    if (s < spoilers.length && spoilers[s].start <= atom.start) continue;
    add(atom, false);
  }
  while (s < spoilers.length) add(spoilers[s++], true);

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
 * Replaces everything that must survive translation unchanged, and every
 * spoiler, with placeholders.
 */
export function maskMarkup(text: string): Masked {
  // Unscanned text may hold a spoiler anywhere, so none of it comes back
  if (text.length > MASK_MAX_CHARS) return build(token(0), [SPOILER_MARKER]);

  const spans = protectedSpans(text);
  const originals: string[] = [];
  const parts: string[] = [];
  let at = 0;
  for (const span of spans) {
    parts.push(text.slice(at, span.start), token(originals.length));
    originals.push(span.restored);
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
