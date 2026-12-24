/** Run: node --conditions=browser --test slashHold.test.ts */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot, createSignal } from "solid-js";

import { commandsUnanswered, createSlashHold } from "./slashHold.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

function setup(ms = 5000) {
  const log: string[] = [];
  const [channel, setChannel] = createSignal<{ id: string } | undefined>({
    id: "a",
  });
  const [text, setText] = createSignal("/ban bob");
  const [settled, setSettled] = createSignal(false);
  const { hold, dispose } = createRoot((dispose) => ({
    dispose,
    ...createSlashHold({
      channelId: () => channel()?.id,
      text: () => {
        // As in the composer: asking for text without a channel throws
        channel()!.id.toString();
        return text();
      },
      settled: () => channel()!.id !== "" && settled(),
      ms,
      onHold: () => log.push("hold"),
      send: () => log.push(`send ${text()}`),
      giveUp: () => log.push("give up"),
    }),
  }));
  return { log, setChannel, setText, setSettled, hold, dispose };
}

test("sends once when the commands arrive, however often it was pressed", () => {
  const it = setup();
  it.hold();
  it.hold();
  it.hold();
  assert.deepEqual(it.log, ["hold"]);
  it.setSettled(true);
  it.setSettled(false);
  it.setSettled(true);
  assert.deepEqual(it.log, ["hold", "send /ban bob"]);
  it.dispose();
});

test("changed text is not sent, not even once it is changed back", () => {
  const it = setup();
  it.hold();
  it.setText("actually nev");
  it.setText("/ban bob");
  it.setSettled(true);
  assert.deepEqual(it.log, ["hold"]);
  it.dispose();
});

test("another channel, or none at all, drops it without a throw", () => {
  for (const next of [{ id: "b" }, undefined]) {
    const it = setup();
    it.hold();
    it.setChannel(next);
    it.setChannel({ id: "a" });
    it.setSettled(true);
    assert.deepEqual(it.log, ["hold"]);
    it.dispose();
  }
});

test("gives up once when time runs out, and can be pressed again", async () => {
  const it = setup(20);
  it.hold();
  it.hold();
  await wait(60);
  assert.deepEqual(it.log, ["hold", "give up"]);
  it.setSettled(true);
  assert.deepEqual(it.log, ["hold", "give up"]);
  it.setSettled(false);
  it.hold();
  it.setSettled(true);
  await wait(60);
  assert.deepEqual(it.log, ["hold", "give up", "hold", "send /ban bob"]);
  it.dispose();
});

test("leaving the page drops it: no send, no error over the next page", async () => {
  const it = setup(20);
  it.hold();
  it.dispose();
  it.setSettled(true);
  await wait(60);
  assert.deepEqual(it.log, ["hold"]);
});

test("which failures leave it open whether there are commands", () => {
  assert.equal(commandsUnanswered(new TypeError("Failed to fetch")), true);
  assert.equal(commandsUnanswered({ retry_after: 900 }), true);
  assert.equal(commandsUnanswered({ type: "InternalError" }), true);
  assert.equal(commandsUnanswered({ type: "DatabaseError" }), true);
  assert.equal(commandsUnanswered("<h1>502 Bad Gateway</h1>"), true);
  assert.equal(commandsUnanswered(""), true);
  assert.equal(commandsUnanswered({ error: { code: 500 } }), true);
  assert.equal(commandsUnanswered({ type: "NotFound" }), false);
  assert.equal(commandsUnanswered({ error: { code: 404 } }), false);
  assert.equal(commandsUnanswered({ type: "MissingPermission" }), false);
  assert.equal(commandsUnanswered("404 Not Found"), false);
});
