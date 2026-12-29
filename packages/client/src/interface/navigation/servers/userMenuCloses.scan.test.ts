/**
 * The menu on your own picture (status, status text, sign out) covers the
 * channel list on a phone. Picking a status left it open, so it had to be
 * tapped away by hand. Picking or editing a status closes it.
 *
 * Run: node --conditions=browser --test userMenuCloses.scan.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const MENU = readFileSync(
  new URL("./UserMenu.tsx", import.meta.url),
  "utf8",
).replace(/\s+/g, " ");

test("the status, status text and clear actions close the menu first", () => {
  for (const name of ["setPresence", "editStatusText", "clearStatusText"])
    assert.match(
      MENU,
      new RegExp(`function ${name}\\([^)]*\\) \\{ close\\(\\);`),
      name,
    );
});

test("the menu uses those actions and has no other way round them", () => {
  assert.match(MENU, /onClick=\{\(\) => setPresence\(option\)\}/);
  assert.equal(MENU.match(/onClick=\{editStatusText\}/g)?.length, 2);
  assert.equal(MENU.match(/onClick=\{clearStatusText\}/g)?.length, 1);
  assert.equal(MENU.match(/type: "custom_status"/g)?.length, 1);
  assert.equal(MENU.match(/\.edit\(/g)?.length, 2);
});
