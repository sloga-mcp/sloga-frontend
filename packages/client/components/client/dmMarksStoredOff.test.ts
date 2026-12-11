// Unit spec for the stored "off" of the encrypted direct message marks
// store (`dmMarks.ts`). Run with Node's built-in runner from
// packages/client:
//   node --test --conditions=browser components/client/dmMarksStoredOff.test.ts
// Declared test count: 9 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// Focus: the answer "off" is kept per signed-in account (only the state,
// never a channel id); a fresh store for that account starts as `off`,
// waits for nothing in `refreshIfStale` and still asks; a list answer,
// `reset` and a server refusal for the mark remove it; a failed load keeps
// it; another account starts `unknown`; the state is reactive across these
// changes; the app's store keeps it in localStorage under the stored
// session's account.
//
// `DM_MARKS_TS=<path>` loads another copy of the module (for failing
// controls).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createComputed, createMemo, createRoot } from "solid-js";

import type * as Module from "./dmMarks.ts";
import { bindLatchAccount } from "./encryptedOnlyLatch.ts";

const mod: typeof Module = await import(
  process.env.DM_MARKS_TS
    ? pathToFileURL(process.env.DM_MARKS_TS).href
    : "./dmMarks.ts"
);
const { bindDmMarksSource, createDmMarks, dmMarks } = mod;

const ME = "01MEAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "01OTHERAAAAAAAAAAAAAAAAAAA";
const KEY = (id: string) => `e2ee-dm-marks-off:${id}`;
const DISABLED = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };

/** A storage over a map, counting writes */
function memoryStorage(items = new Map<string, string>()) {
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

/** Let pending promise callbacks run */
async function flush() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * A store on this storage, signed in as `account()`, answering with the
 * next queued answer.
 */
function harness(
  storage = memoryStorage(),
  account: () => string | undefined = () => ME,
) {
  const answers: (() => Promise<string[]>)[] = [];
  let calls = 0;
  const store = createDmMarks({
    fetchMarks: () => {
      calls++;
      const next = answers.shift();
      return next ? next() : Promise.reject(new Error("no answer queued"));
    },
    isFeatureDisabled: mod.isDmMarkFeatureDisabled,
    accountId: account,
    storage: () => storage,
  });
  return {
    store,
    storage,
    answer: (next: () => Promise<string[]>) => answers.push(next),
    calls: () => calls,
  };
}

test("the answer off is kept for the account, and a fresh store for that account starts as off", async () => {
  const h = harness();
  h.answer(() => Promise.reject(DISABLED));
  await h.store.load();
  assert.equal(h.store.state(), "off");
  assert.equal(h.storage.items.get(KEY(ME)), "off");

  const fresh = harness(h.storage);
  assert.equal(fresh.store.state(), "off");
  assert.equal(fresh.store.markedFor("01DM", true), false);
});

test("a store that starts from a stored off waits for nothing, and still asks", async () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  h.answer(() => new Promise<string[]>(() => {}));
  let done = false;
  void h.store.refreshIfStale().then(() => (done = true));
  await flush();
  assert.equal(done, true, "no wait");
  assert.equal(h.calls(), 1, "asked");
});

test("a list answer removes the stored off, and the store is on", async () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  h.answer(async () => ["01DM"]);
  await h.store.load();
  assert.equal(h.store.state(), "on");
  assert.equal(storage.items.has(KEY(ME)), false);
  assert.equal(harness(storage).store.state(), "unknown");
});

test("reset removes the stored off of the account signed in until then", () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  assert.equal(h.store.state(), "off");
  h.store.reset();
  assert.equal(storage.items.has(KEY(ME)), false);
  assert.equal(h.store.state(), "unknown");
});

test("a failed load keeps the stored off; another account starts unknown", async () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  h.answer(() => Promise.reject(new Error("offline")));
  await h.store.load();
  assert.equal(h.store.state(), "off");
  assert.equal(storage.items.get(KEY(ME)), "off");

  assert.equal(harness(storage, () => OTHER).store.state(), "unknown");
  assert.equal(harness(storage, () => undefined).store.state(), "unknown");
});

test("a server refusal for the mark takes a stored off back and marks the chat", () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  h.store.noteServerRefusedDm("01DM");
  assert.equal(storage.items.has(KEY(ME)), false);
  assert.equal(h.store.state(), "unknown");
  assert.equal(h.store.markedFor("01DM", false), true);
});

test("only the state is ever stored: no channel id reaches storage", async () => {
  const storage = memoryStorage();
  const h = harness(storage);
  h.answer(async () => ["01DMONE", "01DMTWO"]);
  await h.store.load();
  h.store.noteServerRefusedDm("01DMTHREE");
  h.answer(() => Promise.reject(DISABLED));
  await h.store.load();
  assert.deepEqual([...storage.items], [[KEY(ME), "off"]]);
});

test("the state is reactive across the stored off: off, then unknown on reset, then off again", async () => {
  const storage = memoryStorage(new Map([[KEY(ME), "off"]]));
  const h = harness(storage);
  const seen: string[] = [];
  await createRoot(async (dispose) => {
    const state = createMemo(() => h.store.state());
    createComputed(() => seen.push(state()));
    h.store.reset();
    h.answer(() => Promise.reject(DISABLED));
    await h.store.load();
    dispose();
  });
  assert.deepEqual(seen, ["off", "unknown", "off"]);
});

test("the app's store keeps the answer off in localStorage under the stored session's account", async () => {
  const storage = memoryStorage();
  const g = globalThis as { localStorage?: unknown };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  const session = "01SESSIONAPPSTORE";
  try {
    bindLatchAccount(session);
    const store = dmMarks();
    store.reset();
    bindDmMarksSource(() => Promise.reject(DISABLED));
    await store.load();
    assert.equal(storage.items.get(KEY(session)), "off");
    store.reset();
    assert.equal(storage.items.has(KEY(session)), false);
  } finally {
    bindDmMarksSource(undefined);
    dmMarks().reset();
    bindLatchAccount(undefined);
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete g.localStorage;
  }
});

afterEach(() => {
  bindLatchAccount(undefined);
});
