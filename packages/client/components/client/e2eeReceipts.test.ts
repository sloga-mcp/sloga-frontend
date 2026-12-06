// Unit spec for the encrypted receipt scheduler — run with Node's built-in
// runner from packages/client:
//   node --conditions=browser --test components/client/e2eeReceipts.test.ts
// Timers are node:test mock timers (setTimeout + clearTimeout only).
// Focus: delivered is trailing and merged per conversation with the most
// recent row winning (never a string comparison); opened is synchronous and
// drops a pending delivered; conversations are independent; cancel and
// dispose drop timers; a throwing `send` never escapes; the module is pure.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";

import { createReceiptScheduler } from "./e2eeReceipts.ts";

const DELAY = 1500;
const A = "01PEERA000000000000000000000";
const B = "01PEERB000000000000000000000";

type Call = [conversation: string, kind: string, rowId: string];

function setup(
  t: TestContext,
  send?: (conversation: string, kind: string, rowId: string) => void,
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: Call[] = [];
  const scheduler = createReceiptScheduler({
    delayMs: DELAY,
    send: (conversation, kind, rowId) => {
      calls.push([conversation, kind, rowId]);
      send?.(conversation, kind, rowId);
    },
  });
  return { s: scheduler, calls, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test("delivered fires once, delayMs after the first incoming row", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "row-1");
  tick(DELAY - 1);
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, [[A, "delivered", "row-1"]]);
  tick(DELAY * 10);
  assert.equal(calls.length, 1);
});

test("delivered is trailing: each incoming row restarts the delay", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "row-1");
  tick(DELAY - 100);
  s.noteIncoming(A, "row-2");
  tick(DELAY - 100);
  s.noteIncoming(A, "row-3");
  tick(DELAY - 1);
  assert.deepEqual(calls, [], "still inside the quiet period of the last row");
  tick(1);
  assert.deepEqual(calls, [[A, "delivered", "row-3"]], "one merged send");
  tick(DELAY * 10);
  assert.equal(calls.length, 1);
});

test("the most recent call wins, never the largest string", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "m");
  s.noteIncoming(A, "zzzz");
  s.noteIncoming(A, "aaaa");
  tick(DELAY);
  assert.deepEqual(calls, [[A, "delivered", "aaaa"]]);
});

test("a new quiet period after a send sends again", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "row-1");
  tick(DELAY);
  s.noteIncoming(A, "row-2");
  tick(DELAY);
  assert.deepEqual(calls, [
    [A, "delivered", "row-1"],
    [A, "delivered", "row-2"],
  ]);
});

test("opened is sent synchronously, before noteOpened returns", (t) => {
  const { s, calls } = setup(t);
  s.noteOpened(A, "row-1");
  assert.deepEqual(calls, [[A, "opened", "row-1"]]);
});

test("opened drops the pending delivered for that conversation", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "row-1");
  s.noteIncoming(A, "row-2");
  tick(DELAY - 1);
  s.noteOpened(A, "row-2");
  tick(DELAY * 10);
  assert.deepEqual(calls, [[A, "opened", "row-2"]], "no delivered after it");
});

test("an incoming row after opened arms a fresh delivered", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteOpened(A, "row-1");
  s.noteIncoming(A, "row-2");
  tick(DELAY);
  assert.deepEqual(calls, [
    [A, "opened", "row-1"],
    [A, "delivered", "row-2"],
  ]);
});

test("conversations are independent: timers, rows and opened", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "a-1");
  tick(500);
  s.noteIncoming(B, "b-1");
  tick(DELAY - 500);
  assert.deepEqual(calls, [[A, "delivered", "a-1"]], "B is not merged into A");
  tick(500);
  assert.deepEqual(calls, [
    [A, "delivered", "a-1"],
    [B, "delivered", "b-1"],
  ]);

  calls.length = 0;
  s.noteIncoming(A, "a-2");
  s.noteIncoming(B, "b-2");
  s.noteOpened(B, "b-2");
  tick(DELAY);
  assert.deepEqual(
    calls,
    [
      [B, "opened", "b-2"],
      [A, "delivered", "a-2"],
    ],
    "opened on B leaves A's delivered pending",
  );
});

test("cancel drops only that conversation's pending delivered", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "a-1");
  s.noteIncoming(B, "b-1");
  s.cancel(A);
  s.cancel("01NEVERSEEN0000000000000000");
  tick(DELAY * 10);
  assert.deepEqual(calls, [[B, "delivered", "b-1"]]);

  s.noteIncoming(A, "a-2");
  tick(DELAY);
  assert.deepEqual(calls.at(-1), [A, "delivered", "a-2"], "usable after it");
});

test("dispose drops everything and later calls do nothing", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming(A, "a-1");
  s.noteIncoming(B, "b-1");
  s.dispose();
  tick(DELAY * 10);
  assert.deepEqual(calls, []);

  s.noteIncoming(A, "a-2");
  s.noteOpened(B, "b-2");
  s.cancel(A);
  s.dispose();
  tick(DELAY * 10);
  assert.deepEqual(calls, []);
});

test("a send that throws never escapes a timer or noteOpened", (t) => {
  const { s, calls, tick } = setup(t, (conversation) => {
    if (conversation === A) throw new Error("post failed");
  });
  s.noteIncoming(A, "a-1");
  s.noteIncoming(B, "b-1");
  assert.doesNotThrow(() => tick(DELAY));
  assert.deepEqual(calls, [
    [A, "delivered", "a-1"],
    [B, "delivered", "b-1"],
  ]);

  assert.doesNotThrow(() => s.noteOpened(A, "a-2"));
  assert.deepEqual(calls.at(-1), [A, "opened", "a-2"]);

  s.noteIncoming(A, "a-3");
  assert.doesNotThrow(() => tick(DELAY));
  assert.deepEqual(calls.at(-1), [A, "delivered", "a-3"], "still scheduling");
});

test("a non-Error throw from send is dropped too", (t) => {
  const { s, calls, tick } = setup(t, () => {
    throw "a string";
  });
  s.noteIncoming(A, "a-1");
  assert.doesNotThrow(() => tick(DELAY));
  assert.doesNotThrow(() => s.noteOpened(A, "a-2"));
  assert.equal(calls.length, 2);
});

test("a noteIncoming from inside send arms a new delivered", (t) => {
  // `ctx` is read only when the timer fires, after it is initialized.
  const ctx = setup(t, (conversation, kind) => {
    if (kind === "delivered" && conversation === A && ctx.calls.length === 1) {
      ctx.s.noteIncoming(A, "a-2");
    }
  });
  ctx.s.noteIncoming(A, "a-1");
  ctx.tick(DELAY);
  assert.deepEqual(ctx.calls, [[A, "delivered", "a-1"]]);
  ctx.tick(DELAY);
  assert.deepEqual(ctx.calls, [
    [A, "delivered", "a-1"],
    [A, "delivered", "a-2"],
  ]);
});

test("empty or non-string ids are ignored", (t) => {
  const { s, calls, tick } = setup(t);
  s.noteIncoming("", "row-1");
  s.noteIncoming(A, "");
  s.noteOpened("", "row-1");
  s.noteOpened(A, "");
  s.noteIncoming(A, undefined as unknown as string);
  s.noteOpened(null as unknown as string, "row-1");
  tick(DELAY * 10);
  assert.deepEqual(calls, []);
});

test("delayMs must be a finite number >= 0", () => {
  const send = () => {};
  for (const delayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createReceiptScheduler({ delayMs, send }), RangeError);
  }
  assert.throws(
    () =>
      createReceiptScheduler({ delayMs: "1500" as unknown as number, send }),
    RangeError,
  );
  assert.doesNotThrow(() => createReceiptScheduler({ delayMs: 0, send }));
});

test("the module is pure: it imports nothing", () => {
  const source = readFileSync(
    new URL("./e2eeReceipts.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /^\s*import[\s{*"']/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});
