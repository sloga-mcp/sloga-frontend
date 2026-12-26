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

/** As long as a user id: digits and capitals. */
const ID_RUN = 26;
/** Half of a device id: hex digits of either case. */
const HEX_RUN = 16;
/** How much stays of a longer word that is mostly digits and capitals. */
const ID_LIKE_WORD = 16;
const LABEL_MAX = 48;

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

/** `label` as the screen may show it, or null when nothing is left of it. */
export function recoveryLabel(label: string | null): string | null {
  const visible = [...(label ?? "")]
    .filter((c) => !DRAWS_NOTHING.test(c))
    .join("");
  let marks = 0;
  const plain = [...withoutRuns(visible, "0-9A-Fa-f", HEX_RUN)]
    .filter((c) => {
      marks = MARK.test(c) ? marks + 1 : 0;
      return marks <= MARKS_PER_CHARACTER;
    })
    .map((c) => (LINE_PUNCTUATION.test(c) ? " " : c))
    .join("");
  const words = withoutRuns(plain, "0-9A-Z", ID_RUN)
    .split(/[\s\p{Cc}]+/u)
    .filter((word) => word !== "")
    .map(capIdLikeWord);
  const text = words.join(" ");
  if (text === "" || text.toLowerCase() === "you") return null;
  const all = [...text];
  return all.length > LABEL_MAX
    ? `${all.slice(0, LABEL_MAX - 1).join("")}…`
    : text;
}

/** What a row calls its person; null for a label with nothing to show. */
export function recoveryLabels(
  person: Pick<RecoveryNamed, "name" | "username">,
): { name: string | null; username: string | null } {
  // The row writes the "@" itself.
  const username = recoveryLabel(person.username)?.replace(/^[@ ]+/, "") ?? "";
  return {
    name: recoveryLabel(person.name),
    username: username === "" ? null : username,
  };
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

/** Which labels of a row another row shows too. */
export type RecoveryShared = "name" | "username" | "both";

/**
 * Everyone whose name or username is on another row too, whichever group the
 * rows are in. "Unknown user" is not a name.
 */
export function recoverySharedLabels(
  everyone: readonly RecoveryNamed[],
): ReadonlyMap<string, RecoveryShared> {
  const rows = everyone.map((person) => {
    const { name, username } = recoveryLabels(person);
    return {
      userId: person.userId,
      name: name === null ? null : compareKey(name),
      username: username === null ? null : compareKey(username),
    };
  });
  const shared = new Map<string, RecoveryShared>();
  for (const { userId, name, username } of rows) {
    const sameName =
      name !== null && rows.filter((r) => r.name === name).length > 1;
    const sameUsername =
      username !== null &&
      rows.filter((r) => r.username === username).length > 1;
    if (sameName && sameUsername) shared.set(userId, "both");
    else if (sameName) shared.set(userId, "name");
    else if (sameUsername) shared.set(userId, "username");
  }
  return shared;
}
