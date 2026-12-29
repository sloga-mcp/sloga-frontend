/**
 * Run with:
 *
 *     node --conditions=browser --test components/app/menus/actionRefusal.test.ts
 *
 * A reaction or a pin that a channel refuses because it takes nothing right
 * now. The hook imports Solid, so its real function is cut out and run; the
 * places that call it are read as text.
 *
 * Point `ACTION_REFUSAL_ROOT` at another copy of packages/client (a known-bad
 * control) to check that instead; it must fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { isProtTankFrozenRefusal } from "../../client/protectedShield.ts";

const root =
  process.env.ACTION_REFUSAL_ROOT ||
  fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const HOOK = read("components/app/menus/useActionRefusal.ts");
const flat = (path: string) => read(path).replace(/\s+/g, " ");
const MENU = flat("components/app/menus/MessageContextMenu.tsx");
const MESSAGE = flat("components/app/interface/channels/text/Message.tsx");

function hook(pinned: boolean) {
  const from = HOOK.indexOf("  function refusal(");
  const to = HOOK.indexOf("\n  }\n", from);
  assert.ok(from > 0 && to > from);
  const noted: string[] = [];
  const deps = {
    client: () => ({
      channels: {
        get: () => ({ inPinnedServer: pinned, serverId: "S" }),
      },
    }),
    noteProtTankRefusal: (_c: unknown, id: string, error: unknown) => {
      if (!isProtTankFrozenRefusal(error)) return false;
      noted.push(id);
      return true;
    },
    channelFailureCopy: (
      _e: unknown,
      ui: { notice: string },
      shared: boolean,
      state: string,
    ) => (shared ? `${ui.notice} ${state}` : null),
    serverStateKey: (s: { state: string }) => s.state,
    serverSnapshotsOf: () => ({
      reader: { snapshotOf: (id: string) => ({ state: `${id} frozen` }) },
    }),
  };
  const refusal = new Function(
    ...Object.keys(deps),
    `${stripTypeScriptTypes(HOOK.slice(from, to + 4), { mode: "strip" })}; return refusal;`,
  )(...Object.values(deps)) as (id: string, error: unknown) => unknown;
  return { refusal, noted };
}

test("a refusal comes as text, closes the box and says the server's state", () => {
  // Control: pass the text on without reading it
  const { refusal, noted } = hook(true);
  const said = refusal("c", '{"type":"ProtTankFrozen"}');
  assert.deepEqual(noted, ["c"]);
  assert.equal((said as Error).message, "tank_frozen S frozen");
});

test("a channel of an ordinary server keeps the words it had", () => {
  // Control: always make a new error
  const { refusal, noted } = hook(false);
  const error = '{"type":"ProtTankFrozen"}';
  assert.equal(refusal("c", error), error);
  assert.deepEqual(noted, ["c"]);
});

test("any other failure stays the caller's", () => {
  // Control: leave the check of what was noted out
  const { refusal, noted } = hook(true);
  for (const error of ['{"type":"NotFound"}', "<html>", new Error("x"), null]) {
    assert.equal(refusal("c", error), null);
  }
  assert.deepEqual(noted, []);
});

test("every reaction and pin asks it", () => {
  // Control: put `.catch(showError)` back after pin()
  const calls = (s: string) =>
    [...s.matchAll(/\.(?:react|unreact|pin|unpin|clearReactions)\(/g)].length;
  const asked = (s: string) =>
    [...s.matchAll(/\.catch\((?:actionFailed|actionFailedQuietly)\)/g)].length;
  assert.equal(calls(MENU), 7);
  // Both reactions of the quick bar share one catch
  assert.equal(asked(MENU), 6);
  assert.equal(calls(MESSAGE), 2);
  assert.equal(asked(MESSAGE), 2);
  for (const [name, text] of [
    ["menu", MENU],
    ["row", MESSAGE],
  ] as const) {
    assert.match(
      text,
      /actionRefusal\(props\.message!?\.channelId, error\)/,
      name,
    );
    // Any other failure of these had no words before and has none now
    assert.match(text, /if \(said === null\) throw error;/, name);
  }
});
