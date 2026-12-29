import type { Completion } from "@codemirror/autocomplete";

/**
 * The `@everyone` and `@online` rows of the list that opens after an `@`.
 *
 * They sort below every person who matches, however loosely, so picking the
 * first row for a name does not address the whole server. The size of `boost`
 * matters: a name in capitals alone loses about 200 points.
 *
 * @param allowed Whether the author may use them in this channel
 */
export function everyoneSuggestions(allowed: boolean | undefined) {
  if (allowed !== true) return [];
  return ["@everyone", "@online"].map(
    (label): Completion => ({
      type: "role",
      label,
      apply: `${label} `,
      boost: -10000,
    }),
  );
}
