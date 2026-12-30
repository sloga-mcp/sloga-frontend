import type { RecoveryNamed } from "./protectedTextTypes";

/*
 * Names and usernames of the recovery review screen, by the same rules as the
 * native pages that follow it: both show a person with the same words and mark
 * the same people. A label decides nothing. People choose their names, so one
 * must not be able to pass for an id, for "You", or for a part of the row.
 */

/** Characters that draw nothing; the direction marks are among them. */
const DRAWS_NOTHING =
  /[\p{Default_Ignorable_Code_Point}\u{fff9}-\u{fffb}\u{13430}-\u{1343f}]/u;

/** Marks drawn on the character before them. */
const MARK = /[\p{Mn}\p{Me}]/u;

/** Marks in a row a name keeps; a longer pile is drawn over other lines. */
const MARKS_PER_CHARACTER = 6;

/** Brackets of any script, dashes other than "-", and bullets. */
const LINE_PUNCTUATION =
  /[\p{Ps}\p{Pe}\u2010-\u2015\u2212\ufe58\ufe63\uff0d\u2022\u2023\u2043\u204c\u204d\u2219\u25cf\u25d8\u25e6\u2619\u2765\u2767\u29be\u29bf]/u;

/** The colon and the signs drawn like one: a name can't read as a heading. */
const COLON =
  /[:\u02d0\u02f8\u0589\u05c3\u0703\u0704\u205a\u2236\ua789\ufe13\ufe30\ufe55\uff1a]/u;

/** Characters that are no space and still only leave a gap. */
const GAP = /[\u070f\u2800\ufffc\u{13441}\u{13442}\u{1d159}]/u;

/** As long as a user id: digits and capitals. */
const ID_RUN = 26;
/** Half of a device id: hex digits of either case. */
const HEX_RUN = 16;
/** How much stays of a longer word that is mostly digits and capitals. */
const ID_LIKE_WORD = 16;
const LABEL_MAX = 48;
/** How much room a name gets, and one of a device. */
const LABEL_COLUMNS = 48;
const DEVICE_COLUMNS = 24;

/*
 * The tables of the native pages, numbers unchanged: pairs of a first and a
 * last code point. The spec knows their hash, so a change there has to be made
 * here as well.
 */

/** Letters and signs that take two and a half columns or more. */
export const WIDE_LETTERS: readonly number[] = [
  0x0b8a, 0x0b8a, 0x0b94, 0x0b94, 0x0ba3, 0x0ba3, 0x0bb9, 0x0bb9, 0x0bca,
  0x0bcc, 0x0bf0, 0x0bfa, 0x0c0b, 0x0c0b, 0x0c1d, 0x0c1d, 0x0c2f, 0x0c2f,
  0x0c60, 0x0c61, 0x0c8a, 0x0c8a, 0x0c9d, 0x0c9d, 0x0caf, 0x0caf, 0x0cca,
  0x0ccb, 0x0ce0, 0x0ce0, 0x0d05, 0x0d06, 0x0d08, 0x0d0a, 0x0d10, 0x0d10,
  0x0d14, 0x0d14, 0x0d18, 0x0d18, 0x0d1b, 0x0d1e, 0x0d23, 0x0d23, 0x0d48,
  0x0d48, 0x0d4a, 0x0d4c, 0x0d5c, 0x0d5d, 0x0d77, 0x0d78, 0x0d7a, 0x0d7a,
  0x0d8e, 0x0d96, 0x0ddc, 0x0dde, 0x0de9, 0x0de9, 0x0df4, 0x0df4, 0x102a,
  0x102a, 0x17d8, 0x17d8, 0x2015, 0x2015, 0x2031, 0x2031, 0x2167, 0x2167,
  0x23b2, 0x23b3, 0x2a0c, 0x2a0c, 0x2a76, 0x2a76, 0x2dbc, 0x2dbc, 0xa51e,
  0xa51e, 0xa99a, 0xa99f, 0xa9ac, 0xa9ac, 0x103a5, 0x103a5, 0x103c8, 0x103ce,
  0x111e1, 0x111f4,
];

/**
 * The scripts whose letters stand in blocks of other sizes than 128 code
 * points; the third number stands for the script.
 */
export const SCRIPTS: readonly number[] = [
  0x0041, 0x02af, 1, 0x1d00, 0x1dbf, 1, 0x1e00, 0x1eff, 1, 0x2c60, 0x2c7f, 1,
  0xa720, 0xa7ff, 1, 0xab30, 0xab6f, 1, 0xfb00, 0xfb06, 1, 0x0370, 0x03ff, 2,
  0x1f00, 0x1fff, 2, 0x0400, 0x052f, 3, 0x1c80, 0x1c8f, 3, 0xa640, 0xa69f, 3,
  0x0530, 0x058f, 4, 0xfb13, 0xfb17, 4, 0x0590, 0x05ff, 5, 0xfb1d, 0xfb4f, 5,
  0x0600, 0x06ff, 6, 0x0750, 0x077f, 6, 0x0870, 0x08ff, 6, 0xfb50, 0xfdff, 6,
  0xfe70, 0xfeff, 6, 0x10a0, 0x10ff, 7, 0x1c90, 0x1cbf, 7, 0x2d00, 0x2d2f, 7,
  0x1200, 0x139f, 8, 0x2d80, 0x2ddf, 8, 0xab00, 0xab2f, 8, 0x13a0, 0x13ff, 9,
  0xab70, 0xabbf, 9, 0x1400, 0x167f, 10, 0x18b0, 0x18ff, 10, 0x1000, 0x109f, 11,
  0xa9e0, 0xa9ff, 11, 0xaa60, 0xaa7f, 11, 0x0f00, 0x0fff, 12, 0x1800, 0x18af,
  13, 0xa000, 0xa4cf, 14, 0xa500, 0xa63f, 15, 0x12000, 0x1254f, 16, 0x13000,
  0x143ff, 17,
];

/** Chinese, Japanese and Korean writing: goes with letters of any script. */
export const EAST_ASIAN: readonly number[] = [
  0x1100, 0x11ff, 0x2e80, 0x9fff, 0xa960, 0xa97f, 0xac00, 0xd7ff, 0xf900,
  0xfaff, 0xff66, 0xffdc, 0x1b000, 0x1b16f, 0x20000, 0x3ffff,
];

/** Other forms of Latin or Greek letters: circled, full width and so on. */
export const STYLED_LETTERS: readonly number[] = [
  0x2100, 0x2188, 0x2460, 0x24ff, 0xff21, 0xff5a, 0x1d400, 0x1d7ff, 0x1f100,
  0x1f1ff,
];

/** One column each: the scripts and signs that are drawn narrow. */
const NARROW: readonly number[] = [
  0x0000, 0x052f, 0x0590, 0x06ff, 0x0750, 0x077f, 0x0870, 0x08ff, 0x1c80,
  0x1c8f, 0x1d00, 0x1fff, 0x2010, 0x2014, 0x2018, 0x2027, 0x2039, 0x203a,
  0x21b3, 0x21b3, 0x2c60, 0x2c7f, 0xa640, 0xa69f, 0xa720, 0xa7ff, 0xab30,
  0xab6f, 0xfb1d, 0xfdef, 0xfe70, 0xfeff,
];

/** Signs that draw a whole word. */
const WHOLE_WORDS: readonly number[] = [
  0x2e3a, 0x2e3b, 0xa9c1, 0xa9cd, 0xfdf0, 0xfdfd, 0x12000, 0x1254f,
];

function within(ranges: readonly number[], code: number): boolean {
  for (let i = 0; i < ranges.length; i += 2) {
    if (ranges[i] <= code && code <= ranges[i + 1]) return true;
  }
  return false;
}

/** Columns `text` takes, one being as wide as a digit of a fixed-width font. */
export function labelColumns(text: string): number {
  let total = 0;
  for (const c of text) {
    if (DRAWS_NOTHING.test(c) || MARK.test(c)) continue;
    const code = c.codePointAt(0)!;
    if (within(NARROW, code)) total += 1;
    else if (within(WHOLE_WORDS, code)) total += 8;
    else if (within(WIDE_LETTERS, code)) total += 4;
    else total += 2;
  }
  return total;
}

/** `label` cut to `most` columns, the ellipsis included. */
function shortened(label: string, most: number): string {
  if (labelColumns(label) <= most) return label;
  let kept = "";
  for (const c of label) {
    if (labelColumns(kept + c) >= most) break;
    kept += c;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * `text` without runs of `limit` or more characters of the class `symbol`. A
 * mark on one of them does not end the run.
 */
function withoutRuns(text: string, symbol: string, limit: number): string {
  const run = new RegExp(`[${symbol}][${symbol}\\p{Mn}\\p{Me}]*`, "gu");
  const symbols = new RegExp(`[${symbol}]`, "g");
  return text.replace(run, (r) =>
    (r.match(symbols)?.length ?? 0) >= limit ? " " : r,
  );
}

function capIdLikeWord(word: string): string {
  const all = [...word];
  const characters = all.filter((c) => !MARK.test(c)).length;
  const symbols = all.filter((c) => /[0-9A-Z]/.test(c)).length;
  if (characters <= ID_LIKE_WORD || symbols * 2 <= characters) return word;
  let counted = 0;
  const end = all.findIndex((c) => !MARK.test(c) && counted++ === ID_LIKE_WORD);
  return `${all.slice(0, end).join("")}…`;
}

/** A dotless i and the small capitals, each followed by its plain letter. */
const PLAIN_LETTERS = new Map(
  (
    "\u0131i\u1d00a\u0299b\u1d04c\u1d05d\u1d07e\ua730f\u0262g\u029ch\u026ai" +
    "\u1d0aj\u1d0bk\u029fl\u1d0dm\u0274n\u1d0fo\u1d18p\ua7afq\u0280r\ua731s" +
    "\u1d1bt\u1d1cu\u1d20v\u1d21w\u028fy\u1d22z"
  )
    .match(/../g)!
    .map((pair): [string, string] => [pair[0], pair[1]]),
);

const LETTER = /\p{Alphabetic}/u;

/** The letters of `label` alone, as they are compared, read as plain ones. */
function lettersOf(label: string): string[] {
  return [...compareKey(label)]
    .filter((c) => LETTER.test(c))
    .map((c) => PLAIN_LETTERS.get(c) ?? c);
}

const isStyled = (c: string) =>
  LETTER.test(c) && within(STYLED_LETTERS, c.codePointAt(0)!);

/**
 * Whether the letters of `label` read "you", the word the owner's own row
 * uses: each the Latin letter, a Cyrillic or Greek one drawn like it, or a
 * styled one, whichever that is.
 */
function readsAsYou(label: string): boolean {
  const letters = lettersOf(label);
  if (letters.length !== 3) return false;
  const like = [
    "y\u0443\u04af\u04b1\u03b3\u03c5\u03d2",
    "o\u043e\u03bf",
    "u\u03c5",
  ];
  return letters.every((c, i) => like[i].includes(c) || isStyled(c));
}

/** `label` without what a label may not hold; not yet cut to its columns. */
function cleaned(label: string | null): string | null {
  const visible = [...(label ?? "")]
    .filter((c) => !DRAWS_NOTHING.test(c))
    .join("");
  let marks = 0;
  const plain = [...withoutRuns(visible, "0-9A-Fa-f", HEX_RUN)]
    .filter((c) => {
      marks = MARK.test(c) ? marks + 1 : 0;
      return marks <= MARKS_PER_CHARACTER;
    })
    .map((c) =>
      LINE_PUNCTUATION.test(c) || COLON.test(c) || GAP.test(c) ? " " : c,
    )
    .join("");
  const words = withoutRuns(plain, "0-9A-Z", ID_RUN)
    .split(/[\s\p{Cc}]+/u)
    .filter((word) => word !== "")
    .map(capIdLikeWord);
  const text = words.join(" ");
  if (text === "" || readsAsYou(text)) return null;
  const all = [...text];
  return all.length > LABEL_MAX
    ? `${all.slice(0, LABEL_MAX - 1).join("")}…`
    : text;
}

/** `label` as the screen may show it, or null when nothing is left of it. */
export function recoveryLabel(label: string | null): string | null {
  const text = cleaned(label);
  return text === null ? null : shortened(text, LABEL_COLUMNS);
}

/** What only native code says of a device. */
const NATIVE_DEVICE_WORDS = ["thisdevice", "verified", "compared", "removed"];

/** A number for the script of a letter; null for what goes with every one. */
function scriptOf(c: string): number | null {
  const code = c.codePointAt(0)!;
  if (
    !LETTER.test(c) ||
    MARK.test(c) ||
    within(EAST_ASIAN, code) ||
    // The apostrophe inside Ukrainian words is among these
    (0x02b0 <= code && code <= 0x02ff)
  ) {
    return null;
  }
  for (let i = 0; i < SCRIPTS.length; i += 3) {
    if (SCRIPTS[i] <= code && code <= SCRIPTS[i + 1]) return SCRIPTS[i + 2];
  }
  return 0x100 + (code >> 7);
}

/** Whether a word of `label` has letters of two scripts. */
function mixesScripts(label: string): boolean {
  return label
    .split(/[^\p{Alphabetic}\p{N}\p{Mn}\p{Me}]+/u)
    .some(
      (word) =>
        new Set([...word].map(scriptOf).filter((s) => s !== null)).size > 1,
    );
}

/**
 * The name of a device as the screen may show it, or null to show its id
 * alone: whoever signed in chose it, so it can't say what only native code
 * says of a device, and it has to read as what it is.
 */
export function recoveryDeviceLabel(label: string | null): string | null {
  const text = cleaned(label);
  if (text === null) return null;
  const letters = lettersOf(text).join("");
  if (
    NATIVE_DEVICE_WORDS.some((words) => letters.includes(words)) ||
    [...text].some(isStyled) ||
    mixesScripts(text)
  ) {
    return null;
  }
  return shortened(text, DEVICE_COLUMNS);
}

type Labels = { name: string | null; username: string | null };

/** The labels of a person before they are cut to their columns. */
function wholeLabels(person: Pick<RecoveryNamed, "name" | "username">): Labels {
  // The row writes the "@" itself.
  const username = cleaned(person.username)?.replace(/^[@ ]+/, "") ?? "";
  return {
    name: cleaned(person.name),
    username: username === "" ? null : username,
  };
}

const cut = (text: string | null) =>
  text === null ? null : shortened(text, LABEL_COLUMNS);

/** What a row calls its person; null for a label with nothing to show. */
export function recoveryLabels(
  person: Pick<RecoveryNamed, "name" | "username">,
): Labels {
  const { name, username } = wholeLabels(person);
  return { name: cut(name), username: cut(username) };
}

/**
 * What labels are compared by: no case, and no marks however they were typed.
 * Where vowels are marks two different names can compare equal, so the row
 * says "or nearly the same". Letters that only look alike are different ones
 * here; the note above the rows is for those.
 */
function compareKey(label: string): string {
  // One at a time, or the last letter of a Greek word would get its own form.
  const lower = [...label].map((c) => c.toLowerCase()).join("");
  return lower.normalize("NFD").replace(/[\p{Mn}\p{Me}]/gu, "");
}

/**
 * Which labels of a row another row shows too. "borrowed": the name has the
 * username of somebody else in it.
 */
export type RecoveryShared = "name" | "username" | "both" | "borrowed";

/**
 * Which of `labels` another one repeats: the whole label, or what is left of
 * it when it is cut. Labels that differ only in what is cut off look the same.
 */
function repeated(labels: readonly (string | null)[]): boolean[] {
  const keys = labels.map((label) =>
    label === null
      ? null
      : [compareKey(label), compareKey(shortened(label, LABEL_COLUMNS))],
  );
  return keys.map(
    (key, i) =>
      key !== null &&
      keys.some(
        (other, j) =>
          other !== null &&
          i !== j &&
          (other[0] === key[0] || other[1] === key[1]),
      ),
  );
}

/** Up to this many characters stand in many names by chance. */
const SHORT_USERNAME = 5;

/**
 * Whether `username` stands in `name`, both as they are compared: anywhere,
 * or without a letter or digit directly before or after it when it is short.
 */
function hasUsername(name: string, username: string): boolean {
  if (username === "") return false;
  if ([...username].length > SHORT_USERNAME) return name.includes(username);
  // By whole characters: `$` in a pattern can miss a letter of two units
  const letter = (c: string | undefined) =>
    c !== undefined && /[\p{Alphabetic}\p{N}]/u.test(c);
  // Every place, also two that overlap
  let at = name.indexOf(username);
  while (at !== -1) {
    const [after] = name.slice(at + username.length);
    if (!letter([...name.slice(0, at)].at(-1)) && !letter(after)) return true;
    at = name.indexOf(username, at + 1);
  }
  return false;
}

/**
 * The rows whose name has the username of another row in it, without the
 * number after "#". The whole name counts, also what is cut off.
 */
function borrowed(rows: readonly Labels[]): boolean[] {
  const usernames = rows.map((r) =>
    compareKey((r.username ?? "").split("#")[0].trim()),
  );
  return rows.map(({ name }, i) => {
    if (name === null) return false;
    const key = compareKey(name);
    return usernames.some((u, j) => j !== i && hasUsername(key, u));
  });
}

/**
 * Everyone whose name or username is on another row too, whichever group the
 * rows are in, or whose name has another row's username in it. One mark for
 * each, the first that applies. "Unknown user" is not a name.
 */
export function recoverySharedLabels(
  everyone: readonly RecoveryNamed[],
): ReadonlyMap<string, RecoveryShared> {
  const rows = everyone.map(wholeLabels);
  const names = repeated(rows.map((r) => r.name));
  const usernames = repeated(rows.map((r) => r.username));
  const others = borrowed(rows);
  const shared = new Map<string, RecoveryShared>();
  everyone.forEach(({ userId }, i) => {
    if (names[i] && usernames[i]) shared.set(userId, "both");
    else if (names[i]) shared.set(userId, "name");
    else if (others[i]) shared.set(userId, "borrowed");
    else if (usernames[i]) shared.set(userId, "username");
  });
  return shared;
}
