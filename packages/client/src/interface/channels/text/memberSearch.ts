/**
 * Matching for the member list search box.
 *
 * Pure on purpose: no Solid, no DOM, no stoat.js.
 */

/**
 * What a member can be found by
 */
export type MemberSearchNames = {
  /**
   * Name the list shows for them (nickname, else display name)
   */
  shown?: string | null;

  /**
   * Every other name they go by
   */
  others?: (string | null | undefined)[];

  /**
   * Username with its number, "name#0001"
   */
  tag?: string | null;

  online?: boolean;
};

export type MemberSearchEntry<T> = {
  item: T;

  /**
   * Folded name the list shows
   */
  shown: string;

  /**
   * All folded names, one per line
   */
  haystack: string;

  /**
   * Folded username with its number
   */
  tag: string;

  online: boolean;
};

/**
 * Lowercase, strip accents and unpick styled letters ("É" → "e", "Ｆ" → "f",
 * "𝓐" → "a")
 */
export function foldName(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Split what was typed into folded words; a leading @ is not part of a name
 */
export function memberQueryWords(query: string): string[] {
  return foldName(query.trim().replace(/^@/, ""))
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Fold a member's names once, so that typing only compares strings
 */
export function memberSearchEntry<T>(
  item: T,
  names: MemberSearchNames,
): MemberSearchEntry<T> {
  const shown = foldName(names.shown ?? "");
  const others = (names.others ?? []).map((name) => foldName(name ?? ""));

  return {
    item,
    shown,
    haystack: [shown, ...others].filter((name) => name.length > 0).join("\n"),
    tag: foldName(names.tag ?? ""),
    online: !!names.online,
  };
}

/**
 * Whether a word is somewhere in the names. The number after a username only
 * counts once the # is typed: nobody sees it in the list, so plain digits
 * ("person 10") must not find everyone whose number has them.
 */
function matches(entry: MemberSearchEntry<unknown>, word: string): boolean {
  return (
    entry.haystack.includes(word) ||
    (word.includes("#") && entry.tag.includes(word))
  );
}

/**
 * How well a member matches; higher is better. A whole name comes first, then
 * it is down to where the first word sits.
 */
function score(entry: MemberSearchEntry<unknown>, words: string[]): number {
  const phrase = words.join(" ");
  if (`\n${entry.haystack}\n`.includes(`\n${phrase}\n`)) return 5;
  if (entry.shown.startsWith(phrase)) return 4;

  const word = words[0];
  if (entry.shown.startsWith(word)) return 3;

  let best = 0;
  let from = 0;
  for (;;) {
    const at = entry.haystack.indexOf(word, from);
    if (at === -1) return best;

    const before = at === 0 ? "\n" : entry.haystack.charAt(at - 1);
    if (before === "\n") return 2;
    if (!/[\p{L}\p{N}]/u.test(before)) best = 1;
    from = at + 1;
  }
}

/**
 * Members whose names contain every word of the query, best match first, then
 * online first, then by name
 */
export function searchMembers<T>(
  entries: MemberSearchEntry<T>[],
  words: string[],
): T[] {
  if (!words.length) return [];

  return entries
    .filter((entry) => words.every((word) => matches(entry, word)))
    .map((entry) => ({ entry, score: score(entry, words) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.entry.online) - Number(a.entry.online) ||
        a.entry.shown.localeCompare(b.entry.shown),
    )
    .map(({ entry }) => entry.item);
}
