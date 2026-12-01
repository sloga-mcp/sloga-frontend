/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/TranslationWorker.test.ts
 *
 * Covers `./TranslationWorker.tsx`: a deleted or edited message has its
 * translations forgotten, by id, and nothing else is ever forgotten by one
 * of those events.
 *
 * `TranslationWorker.tsx` is a `.tsx` that `node --test` cannot load, so the
 * event wiring lives there as one pure, import-free function inside a marked
 * region. This spec lifts that region out of the source, strips its types
 * and runs it, then pins the few lines that make the component use it and
 * the one place the component is mounted.
 *
 * Known-bad control: point `TRANSLATION_WORKER_UNDER_TEST` at an absolute
 * path to another copy. A copy without the `messageDeleteBulk` listener
 * fails the bulk spec and the listener-count spec.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const UNDER_TEST = process.env.TRANSLATION_WORKER_UNDER_TEST;

const SOURCE = readFileSync(
  UNDER_TEST
    ? pathToFileURL(UNDER_TEST)
    : new URL("./TranslationWorker.tsx", import.meta.url),
  "utf8",
);

const INDEX = readFileSync(
  new URL("../../src/index.tsx", import.meta.url),
  "utf8",
);

const START = "// #region translation-purge-wiring";
const END = "// #endregion translation-purge-wiring";

function region(): string {
  const start = SOURCE.indexOf(START);
  const end = SOURCE.indexOf(END);
  assert.ok(start >= 0, "TranslationWorker.tsx has the purge-wiring region");
  assert.ok(end > start, "the purge-wiring region is closed");
  return SOURCE.slice(start + START.length, end);
}

const REGION = region();

type Listener = (...args: unknown[]) => void;

const { wireTranslationPurges } = (await import(
  "data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(REGION))
)) as {
  wireTranslationPurges: (
    client: {
      on(event: string, listener: Listener): unknown;
      removeListener(event: string, listener: Listener): unknown;
    },
    purge: (...args: unknown[]) => void,
  ) => () => void;
};

/** A stand-in for the client's event emitter that counts its listeners. */
function emitter() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    on(event: string, listener: Listener) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(listener);
    },
    removeListener(event: string, listener: Listener) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    count(event?: string) {
      if (event) return listeners.get(event)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

/** Wires a fresh emitter and records every purge call's arguments. */
function wired() {
  const client = emitter();
  const calls: unknown[][] = [];
  const unsubscribe = wireTranslationPurges(client, (...args) => {
    calls.push(args);
  });
  return { client, calls, unsubscribe };
}

/**
 * The effect that passes the app lock on to the router: `whole` is the
 * statement, `head` the part of it that comes before its `setLocked(` call.
 */
function lockEffect(): { head: string; whole: string } {
  const call = SOURCE.indexOf("setLocked(");
  assert.ok(call >= 0, "the component calls setLocked(");
  assert.equal(
    SOURCE.split("setLocked(").length - 1,
    1,
    "setLocked( is called in one place",
  );
  const start = SOURCE.lastIndexOf("createEffect(", call);
  assert.ok(start >= 0, "setLocked( is called inside an effect");
  const end = SOURCE.indexOf("\n  );\n", start);
  assert.ok(end > call, "setLocked( is inside that effect, not after it");
  return {
    head: SOURCE.slice(start, call),
    whole: SOURCE.slice(start, end),
  };
}

const ASYNCHRONOUS =
  /\bawait\b|\basync\b|queueMicrotask|setTimeout|setInterval|requestAnimationFrame|requestIdleCallback|\.then\(/;

/**
 * What the lock effect's callback does: `flag` is the name of its one
 * parameter, `body` everything after the callback's opening brace with
 * line comments dropped and runs of whitespace collapsed.
 */
function lockEffectBody(): { flag: string; body: string } {
  const { head, whole } = lockEffect();
  const opening =
    /^createEffect\(\s*on\(\s*locked\s*,\s*\((\w+)\)\s*=>\s*\{\s*$/.exec(head);
  assert.ok(
    opening,
    "the lock effect's callback takes the flag as its one parameter and calls setLocked( first",
  );
  return {
    flag: opening[1],
    body: whole
      .slice(head.length)
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  };
}

test("the region is import-free, so lifting it out cannot silently drop a dependency", () => {
  assert.equal(typeof wireTranslationPurges, "function");
  assert.doesNotMatch(REGION, /^\s*import\s|\bimport\(|\brequire\(/m);
});

test("one listener on each of the four events, and no others", () => {
  const { client } = wired();
  assert.equal(client.count("messageDelete"), 1);
  assert.equal(client.count("messageDeleteId"), 1);
  assert.equal(client.count("messageDeleteBulk"), 1);
  assert.equal(client.count("messageUpdate"), 1);
  assert.equal(client.count(), 4);
});

test("a deleted cached message is purged by its id", () => {
  const { client, calls } = wired();
  client.emit("messageDelete", { id: "M1", content: "secret" });
  assert.deepEqual(calls, [["M1"]]);
});

test("a deletion announced by id alone is purged", () => {
  const { client, calls } = wired();
  client.emit("messageDeleteId", "M2", "CHANNEL");
  assert.deepEqual(calls, [["M2"]]);
});

test("a bulk deletion purges every id it names", () => {
  const { client, calls } = wired();
  client.emit("messageDeleteBulk", [{ id: "A" }, { id: "B" }, { id: "C" }], {
    id: "CHANNEL",
  });
  assert.deepEqual(calls, [["A"], ["B"], ["C"]]);
});

test("an edited message is purged by its id, not the previous copy's", () => {
  const { client, calls } = wired();
  client.emit("messageUpdate", { id: "M3" }, { id: "PREVIOUS" });
  assert.deepEqual(calls, [["M3"]]);
});

test("the purge gets the id and nothing else: no text, no channel", () => {
  const { client, calls } = wired();
  client.emit("messageDelete", { id: "M1", content: "secret" });
  client.emit("messageDeleteId", "M2", "CHANNEL");
  client.emit("messageDeleteBulk", [{ id: "M3", content: "secret" }]);
  client.emit("messageUpdate", { id: "M4", content: "secret" }, {});
  assert.equal(calls.length, 4);
  for (const args of calls) {
    assert.equal(args.length, 1);
    assert.equal(typeof args[0], "string");
  }
});

test("an event without a usable id purges nothing: a purge without an id would forget everything", () => {
  const { client, calls } = wired();
  client.emit("messageDelete", undefined);
  client.emit("messageDelete", null);
  client.emit("messageDelete", {});
  client.emit("messageDelete", { id: "" });
  client.emit("messageDelete", { id: 7 });
  client.emit("messageDeleteId", undefined, "CHANNEL");
  client.emit("messageDeleteId", "", "CHANNEL");
  client.emit("messageDeleteBulk", undefined);
  client.emit("messageDeleteBulk", "M1");
  client.emit("messageDeleteBulk", []);
  client.emit("messageUpdate", undefined, { id: "PREVIOUS" });
  assert.deepEqual(calls, []);
});

test("a bulk deletion with holes still purges the rows it has", () => {
  const { client, calls } = wired();
  client.emit("messageDeleteBulk", [undefined, { id: "A" }, null, { id: "B" }]);
  assert.deepEqual(calls, [["A"], ["B"]]);
});

test("unsubscribing removes every listener, and later events purge nothing", () => {
  const { client, calls, unsubscribe } = wired();
  unsubscribe();
  assert.equal(client.count(), 0);
  client.emit("messageDelete", { id: "M1" });
  client.emit("messageDeleteId", "M2", "CHANNEL");
  client.emit("messageDeleteBulk", [{ id: "M3" }]);
  client.emit("messageUpdate", { id: "M4" }, {});
  assert.deepEqual(calls, []);
});

test("unsubscribing leaves another wiring on the same client alone", () => {
  const client = emitter();
  const first: unknown[][] = [];
  const second: unknown[][] = [];
  const stopFirst = wireTranslationPurges(client, (...args) => {
    first.push(args);
  });
  wireTranslationPurges(client, (...args) => {
    second.push(args);
  });
  stopFirst();
  client.emit("messageDeleteId", "M1", "CHANNEL");
  assert.deepEqual(first, []);
  assert.deepEqual(second, [["M1"]]);
});

test("the component wires the current client to the per-message purge and unwires it on cleanup", () => {
  assert.match(
    SOURCE,
    /onCleanup\(wireTranslationPurges\(current, purgeSensitive\)\);/,
  );
  assert.equal(SOURCE.split("wireTranslationPurges(").length - 1, 2);

  // The lock effect keys on a memo of the flag. The snapshot behind
  // `appLocked` is replaced on every reading from the phone, so keying on
  // the accessor itself would purge again each second the app stays locked.
  const { head } = lockEffect();
  assert.match(
    SOURCE,
    /\n {2}const locked = createMemo\(\(\) => appLocked\(\)\);\n/,
    "the lock flag goes through a memo",
  );
  assert.equal(
    SOURCE.split("appLocked").length - 1,
    3,
    "appLocked is imported, read by the memo and named once in a comment",
  );
  assert.match(
    head,
    /^createEffect\(\s*on\(\s*locked\s*,/,
    "the lock effect keys on the memo",
  );
});

test("the component never logs", () => {
  assert.doesNotMatch(SOURCE, /\bconsole\s*\./);

  // Nor does the lock effect wait before telling the router: a message row
  // asks the router again one microtask after an unlock, so `setLocked` has
  // to have run by the time the effect returns.
  const { head, whole } = lockEffect();
  assert.doesNotMatch(
    head,
    ASYNCHRONOUS,
    "nothing asynchronous comes before setLocked( in the lock effect",
  );
  assert.match(
    head,
    /=> \{\s*$/,
    "setLocked( is the first statement of the lock effect",
  );
  // A deferred `on` would skip the first run and leave the router with no
  // lock state until the flag next flips.
  assert.doesNotMatch(whole, /\bdefer\b/, "the lock effect is not deferred");

  // The rest of the effect, statement by statement. The router is told the
  // flag as it is, an unlock ends there, and a lock goes on to forget every
  // private translation and stop the translator, in that order and without
  // waiting: text that outlives the lock by a tick is text a locked app
  // still holds.
  const { flag, body } = lockEffectBody();
  assert.doesNotMatch(
    body,
    ASYNCHRONOUS,
    "nothing asynchronous comes anywhere in the lock effect",
  );
  const statements: [string, string][] = [
    [
      `setLocked(${flag});`,
      "setLocked( is given the effect's own flag, unchanged",
    ],
    [
      `if (!${flag}) return;`,
      "an unlock, and only an unlock, ends the lock effect after setLocked(",
    ],
    [
      "purgeSensitive();",
      "a lock purges every private translation: purgeSensitive() with no id, right after the unlock check",
    ],
    [
      "shutdownDeviceTranslation();",
      "a lock stops the translator right after the purge",
    ],
  ];
  let rest = body;
  for (const [statement, message] of statements) {
    assert.equal(rest.slice(0, statement.length), statement, message);
    rest = rest.slice(statement.length).trimStart();
  }
  assert.equal(
    rest,
    "}),",
    "the lock effect ends after stopping the translator, with nothing else in it",
  );
});

test("the worker is mounted once, inside the client provider", () => {
  assert.equal(INDEX.split("<TranslationWorker />").length - 1, 1);
  const open = INDEX.indexOf("<ClientContext ");
  const close = INDEX.indexOf("</ClientContext>");
  const mounted = INDEX.indexOf("<TranslationWorker />");
  assert.ok(open >= 0 && close > open, "index.tsx has the client provider");
  assert.ok(mounted > open && mounted < close);
});
