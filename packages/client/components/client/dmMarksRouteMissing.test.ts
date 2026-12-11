// Unit spec: a server without the encrypted direct message marks route
// counts as switched off in the app's marks store. Run with Node's built-in
// runner from packages/client:
//   node --test --conditions=browser components/client/dmMarksRouteMissing.test.ts
// Declared test count: 5 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// stoat.js rejects with the body only (the HTTP status is not kept), so the
// 404 is read from the body: the web framework's default 404 page (HTML or
// JSON), or a `NotFound` error body. Anything else that fails keeps what is
// known, as before. A missing route is `off` for this session only: it is
// never stored, so the next session starts `unknown` (only the server's
// own `FeatureDisabled` is stored).
//
// `DM_MARKS_TS=<path>` loads another copy of the module (for failing
// controls).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./dmMarks.ts";
import { bindLatchAccount } from "./encryptedOnlyLatch.ts";

const mod: typeof Module = await import(
  process.env.DM_MARKS_TS
    ? pathToFileURL(process.env.DM_MARKS_TS).href
    : "./dmMarks.ts"
);
const { bindDmMarksSource, dmMarks, dmMarksOffKey, isDmMarksRouteMissing } =
  mod;

/** The default 404 page of the server's web framework, as text */
const HTML_404 = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>404 Not Found</title>
</head>
<body align="center">
    <div role="main" align="center">
        <h1>404: Not Found</h1>
        <p>The requested resource could not be found.</p>
    </div>
</body>
</html>`;

/** The same page as JSON, parsed by stoat.js */
const JSON_404 = {
  error: {
    code: 404,
    reason: "Not Found",
    description: "The requested resource could not be found.",
  },
};

test("reads a missing route from the body, and nothing else as one", () => {
  for (const [body, label] of [
    [HTML_404, "HTML page"],
    [JSON_404, "framework JSON"],
    [{ type: "NotFound" }, "NotFound body"],
    ["404 page not found", "plain text"],
  ] as const) {
    assert.equal(isDmMarksRouteMissing(body), true, label);
  }

  for (const [body, label] of [
    ["<html><title>502 Bad Gateway</title></html>", "502 page"],
    ["<html><title>500</title>Ray ID 8f404ab1</html>", "404 inside an id"],
    ["not found", "no status"],
    [{ type: "FeatureDisabled", feature: "e2ee_dm_mark" }, "switched off"],
    [{ type: "InternalError" }, "server error"],
    [{ error: { code: 500 } }, "framework 500"],
    [{ error: { code: "404" } }, "code as text"],
    [new Error("Unexpected reply from /e2ee/dm_marks"), "bad reply"],
    [new TypeError("Failed to fetch"), "offline"],
    [undefined, "undefined"],
    [null, "null"],
    [404, "a bare number"],
  ] as const) {
    assert.equal(isDmMarksRouteMissing(body), false, label);
  }
});

test("the app's store reads a missing route as off", async () => {
  const store = dmMarks();
  store.reset();

  for (const body of [HTML_404, JSON_404, { type: "NotFound" }]) {
    store.reset();
    bindDmMarksSource(() => Promise.reject(body));
    await store.load();
    assert.equal(store.state(), "off");
    assert.equal(
      store.markedFor("dm1", true),
      false,
      "nothing is marked, a likely encrypted chat included",
    );
  }

  store.reset();
  bindDmMarksSource(undefined);
});

test("the app's store keeps what is known on other failures", async () => {
  const store = dmMarks();
  store.reset();

  bindDmMarksSource(() =>
    Promise.reject("<html><title>502 Bad Gateway</title></html>"),
  );
  await store.load();
  assert.equal(store.state(), "unknown", "a never loaded store stays unknown");
  assert.equal(store.markedFor("dm1", true), true);

  bindDmMarksSource(async () => ["dm1"]);
  await store.load();
  bindDmMarksSource(() => Promise.reject({ type: "InternalError" }));
  await store.load();
  assert.equal(store.state(), "on");
  assert.equal(store.markedFor("dm1", false), true);

  store.reset();
  bindDmMarksSource(undefined);
});

/** A storage over a map */
function memoryStorage(items = new Map<string, string>()) {
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

test("the app's store never stores a missing route: off and fresh in this session, and the next session for the account starts unknown", async () => {
  const storage = memoryStorage();
  const g = globalThis as { localStorage?: unknown };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  const session = "01SESSIONROUTEMISSING";
  const key = dmMarksOffKey(session);
  try {
    bindLatchAccount(session);
    const store = dmMarks();
    store.reset();
    for (const body of [HTML_404, JSON_404, { type: "NotFound" }]) {
      bindDmMarksSource(() => Promise.reject(body));
      await store.load();
      assert.equal(store.state(), "off");
      assert.equal(store.offFresh(), true, "fresh in this session");
      assert.equal(storage.items.has(key), false, "a missing route was stored");
    }

    // The next session for the account reads storage first: nothing there
    const next = mod.createDmMarks({
      fetchMarks: () => new Promise<string[]>(() => {}),
      isFeatureDisabled: mod.isDmMarkFeatureDisabled,
      accountId: () => session,
      storage: () => storage,
    });
    assert.equal(next.state(), "unknown");
    assert.equal(next.offFresh(), false);
    assert.equal(next.markedForSend("dm1", true), true);

    // The server's own FeatureDisabled is still stored
    bindDmMarksSource(() =>
      Promise.reject({ type: "FeatureDisabled", feature: "e2ee_dm_mark" }),
    );
    await store.load();
    assert.equal(storage.items.get(key), "off");
  } finally {
    bindDmMarksSource(undefined);
    dmMarks().reset();
    bindLatchAccount(undefined);
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete g.localStorage;
  }
});

test("a store reads a missing route through its own check, leaves a stored off as it is, and a check that throws changes nothing", async () => {
  const key = dmMarksOffKey("01ME");
  const storage = memoryStorage(new Map([[key, "off"]]));
  const store = mod.createDmMarks({
    fetchMarks: () => Promise.reject({ type: "NotFound" }),
    isFeatureDisabled: mod.isDmMarkFeatureDisabled,
    isRouteMissing: isDmMarksRouteMissing,
    accountId: () => "01ME",
    storage: () => storage,
  });
  assert.equal(store.state(), "off", "the stored off");
  assert.equal(store.offFresh(), false, "a stored off is never fresh");
  await store.load();
  assert.equal(store.state(), "off");
  assert.equal(store.offFresh(), true, "this session's answer");
  assert.equal(storage.items.get(key), "off");

  const throwing = mod.createDmMarks({
    fetchMarks: () => Promise.reject({ type: "NotFound" }),
    isFeatureDisabled: () => false,
    isRouteMissing: () => {
      throw new Error("check failed");
    },
  });
  await throwing.load();
  assert.equal(throwing.state(), "unknown");
});
