/**
 * A message that mentions you, and the mention in it, sat on the solid accent
 * colour. The time and names in a role colour are picked to be read on the
 * chat background, and could not be read there.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const TINT =
  /background:\s*"color-mix\(in srgb, var\(--md-sys-color-primary\) (\d+)%, transparent\)"/;

function tintIn(block: string | undefined) {
  const found = block?.match(TINT);
  assert.ok(found, "the background is not a tint of the accent colour");
  assert.ok(Number(found[1]) <= 30, `${found[1]}% is too strong`);
}

test("the row of a message that mentions you is tinted", () => {
  const source = read(
    "../../ui/components/features/messaging/elements/Container.tsx",
  );
  tintIn(source.match(/ {4}mentioned: \{[\s\S]*?\n {4}\},/)?.[0]);
});

test("a mention is tinted and uses the normal text colour", () => {
  const source = read("./mentions.tsx");
  const base = source.match(
    /export const mention = cva\([\s\S]*?variants:/,
  )?.[0];
  tintIn(base);
  assert.match(base!, /color: "var\(--md-sys-color-on-surface\)"/);
});

test("the flash on the message you jump to is a tint too", () => {
  const source = read("../../../panda.config.ts");
  const flash = source.match(/highlightMessage: \{[\s\S]*?\n {8}\},/)?.[0];
  assert.ok(flash);
  assert.match(flash, /var\(--md-sys-color-primary\) 30%, transparent/);
  assert.doesNotMatch(flash, /"var\(--md-sys-color-primary-container\)"/);
});
