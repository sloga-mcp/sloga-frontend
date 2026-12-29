import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";

const source = readFileSync(
  new URL("./EntranceSoundOptions.tsx", import.meta.url),
  "utf8",
);

test("the choice for a server is read in a way the store tracks", () => {
  assert.doesNotMatch(source, /hasOwnProperty\.call|Object\.hasOwn|" in /);
  assert.match(source, /= overrides\(\)\[serverId\(\)\];/);
});

test("going back to all servers writes undefined, not a map without the key", () => {
  assert.doesNotMatch(source, /delete /);
  assert.match(source, /value === INHERIT\s*\? \(undefined as never\)/);
});

test("the settings store merges: a key left out stays, undefined removes it", () => {
  createRoot((dispose) => {
    const [store, setStore] = createStore({
      settings: { map: { a: "1", b: "2" } as Record<string, string> },
    });
    setStore("settings", "map", { b: "2" });
    assert.deepEqual({ ...store.settings.map }, { a: "1", b: "2" });
    setStore("settings", "map", { a: undefined as never, b: "2" });
    assert.deepEqual({ ...store.settings.map }, { b: "2" });
    dispose();
  });
});
