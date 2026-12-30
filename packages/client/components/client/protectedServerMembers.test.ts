// Run from packages/client:
//   node --conditions=browser --test components/client/protectedServerMembers.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { ServerMembers, memberList } from "./protectedServerMembers.ts";

const row = (user: string, joined_at: unknown = "2026-01-01T00:00:00Z") => ({
  _id: { server: "S", user },
  joined_at,
});
const T = Date.parse("2026-01-01T00:00:00Z");
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function rig() {
  const env = {
    answers: [] as ((body: unknown) => void)[],
    fails: [] as (() => void)[],
    changed: 0,
    logs: [] as string[],
    list: null as unknown as ServerMembers,
  };
  env.list = new ServerMembers({
    fetch: () =>
      new Promise((resolve, reject) => {
        env.answers.push(resolve);
        env.fails.push(() => reject(new Error("offline")));
      }),
    selfUserId: () => "ME",
    changed: () => void env.changed++,
    log: (line) => env.logs.push(line),
  });
  return env;
}

// Control: skip a row that can't be read, or take a list without the person
// who asked, and this fails.
test("only a complete list says who is not a member", () => {
  assert.deepEqual(
    memberList("S", "ME", { members: [row("ME"), row("a", "?")] }),
    new Map([
      ["ME", T],
      ["a", null],
    ]),
  );
  for (const body of [
    null,
    {},
    { members: "x" },
    { members: [] },
    { members: [row("a")] },
    { members: [row("ME"), { _id: "a" }] },
    { members: [row("ME"), { _id: { server: "O", user: "a" } }] },
  ]) {
    assert.equal(memberList("S", "ME", body), null, JSON.stringify(body));
  }
  assert.equal(memberList("S", null, { members: [row("ME")] }), null);
});

// Control: drop what happened during the reading, and this fails.
test("not known before an answer; events during a reading and after it count", async () => {
  const r = rig();
  r.list.left("S", "a");
  assert.equal(r.list.of("S"), null);
  void r.list.read("S");
  void r.list.read("S");
  assert.equal(r.answers.length, 1, "one reading at a time");
  r.list.left("S", "a");
  r.list.joined("S", "b");
  assert.equal(r.list.of("S"), null);
  r.answers[0]({ members: [row("ME"), row("a")] });
  await settle();
  const ids = () => [...(r.list.of("S")?.keys() ?? [])];
  assert.deepEqual(ids(), ["ME", "b"]);
  assert.equal(r.changed, 1);
  r.list.left("S", "b");
  r.list.joined("S", "a");
  assert.deepEqual(ids(), ["ME", "a"]);
  assert.ok((r.list.of("S")?.get("a") ?? 0) > Date.now());
  assert.equal(r.changed, 3);
});

// Control: end what is held when a reading fails, or take the answer of a
// reading a dropped connection went through, and this fails.
test("a failed reading changes nothing; a new connection reads again", async () => {
  const r = rig();
  void r.list.read("S");
  r.answers[0]({ members: [row("ME"), row("a")] });
  await settle();
  void r.list.read("S");
  r.fails[1]();
  await settle();
  assert.ok(r.list.of("S")?.has("a"));
  assert.equal(r.logs.length, 1);
  assert.ok(!r.logs[0].includes("S:"));

  void r.list.read("S");
  r.list.reconnected();
  assert.equal(r.answers.length, 4);
  r.answers[2]({ members: [row("ME"), row("late")] });
  await settle();
  assert.ok(!r.list.of("S")?.has("late"), "from before the gap");
  r.answers[3]({ members: [row("ME")] });
  await settle();
  assert.deepEqual([...(r.list.of("S")?.keys() ?? [])], ["ME"]);
});
