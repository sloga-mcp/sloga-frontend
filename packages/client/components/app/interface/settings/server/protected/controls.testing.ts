/**
 * For the specs beside it: a check runs on the real file and on known-bad
 * copies of it. A copy that passes means the check proves nothing.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

export const read = (url: string, base: string): string =>
  readFileSync(fileURLToPath(new URL(url, base)), "utf8").replaceAll(
    "\r\n",
    "\n",
  );

/** `source` with one thing changed; the text must be there exactly once. */
export function broken(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `control text: ${from}`);
  return source.replace(from, () => to);
}

/** Loads a file without run-time imports from its text. */
export async function load<T>(source: string): Promise<T> {
  const js = stripTypeScriptTypes(source);
  return (await import(`data:text/javascript,${encodeURIComponent(js)}`)) as T;
}

/** `check` passes on the file and fails on each known-bad copy. */
export function rule<T>(
  name: string,
  source: string,
  open: (source: string) => T | Promise<T>,
  check: (subject: T) => void,
  controls: readonly [what: string, from: string, to: string][],
): void {
  test(name, async () => check(await open(source)));
  for (const [what, from, to] of controls) {
    test(`Control: ${name}: ${what}`, async (t) => {
      // Without this a check that always fails would look like a good one
      check(await open(source));
      const bad = await open(broken(source, from, to));
      let failed: unknown = null;
      try {
        check(bad);
      } catch (error) {
        failed = error;
      }
      assert.ok(failed instanceof assert.AssertionError, "the check passed");
      t.diagnostic(`failed as it should: ${failed.message.split("\n")[0]}`);
    });
  }
}
