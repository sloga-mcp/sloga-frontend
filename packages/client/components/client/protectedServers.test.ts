// Spec for the snapshots of Protected servers, run with Node's built-in
// runner from packages/client:
//   node --conditions=browser --test components/client/protectedServers.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { channelAnswer, checkState } from "./protectedServerAnswers.testing.ts";
import { SNAPSHOT_STALE_MS, snapshotFresh } from "./protectedServerTypes.ts";
import {
  KeyedQueue,
  ServerSnapshotStore,
  parseSnapshot,
  snapshotRetryMs,
} from "./protectedServers.ts";

const S1 = "01SERVERA";
const S2 = "01SERVERB";
const MIN = 60_000;

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A clock whose timers run only when a test moves it. */
class Clock {
  now = 1_000_000;
  #timers: { at: number; fn: () => void }[] = [];
  set = (fn: () => void, ms: number) => {
    const t = { at: this.now + ms, fn };
    this.#timers.push(t);
    return t;
  };
  clear = (t: unknown) => {
    this.#timers = this.#timers.filter((x) => x !== t);
  };
  /** The device sleeps: the time goes on, and no timer does. */
  sleep(ms: number): void {
    this.now += ms;
    for (const t of this.#timers) t.at += ms;
  }
  async forward(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const next = this.#timers
        .filter((t) => t.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.clear(next);
      this.now = Math.max(this.now, next.at);
      next.fn();
    }
    this.now = end;
    await settle();
  }
}

const channel = (id: string, over: Record<string, unknown> = {}) => ({
  ...channelAnswer(id, { group_id: "G", epoch: 3, list_version: 2 }),
  ...over,
});

const body = (over: Record<string, unknown> = {}) => ({
  server_id: S1,
  mode: "protected",
  state: "active",
  slot_cap: 25,
  slots_used: 3,
  device_cap: 2,
  self_seated: true,
  owner_staff: false,
  channels: [channel("C1")],
  ...over,
});
// What the tests start from is what the server sends
checkState(body());

type Answer = { status: number; body: unknown };

function rig(over: { servers?: string[]; random?: () => number } = {}) {
  const clock = new Clock();
  const asked: { id: string; at: number }[] = [];
  const env = {
    clock,
    asked,
    servers: over.servers ?? [S1],
    answer: (async (id: string) => ({
      status: 200,
      body: body({ server_id: id }),
    })) as (id: string) => Promise<Answer>,
    store: null as unknown as ServerSnapshotStore,
  };
  env.store = new ServerSnapshotStore({
    fetch: (id) => {
      asked.push({ id, at: clock.now });
      return env.answer(id);
    },
    servers: () => env.servers,
    now: () => clock.now,
    random: over.random ?? (() => 0),
    setTimer: clock.set,
    clearTimer: clock.clear,
    log: () => undefined,
  });
  return env;
}

// Control: count `now()` only when a request answers, and this fails.
test("green ends by the clock after 12 minutes, also while every request fails", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  const snapshot = r.store.snapshotOf(S1);
  assert.ok(snapshotFresh(snapshot, r.store.now()));

  let told = 0;
  r.store.subscribe(() => told++);
  r.answer = () => new Promise(() => undefined);
  await r.clock.forward(SNAPSHOT_STALE_MS + MIN);
  assert.equal(r.store.snapshotOf(S1)?.fetchedAt, snapshot?.fetchedAt);
  assert.equal(snapshotFresh(r.store.snapshotOf(S1), r.store.now()), false);
  assert.ok(told >= 12, `told ${told} times`);
  assert.equal(r.store.problemOf(S1), "failed");
  // A request that never answers does not end the polling
  assert.ok(r.asked.length >= 3, `asked ${r.asked.length} times`);
});

test("a connect is spread over 10 seconds, and asks each server once", async () => {
  let n = 0;
  const ids = Array.from({ length: 20 }, (_, i) => `S${i}`);
  const r = rig({ servers: ids, random: () => (n++ % 10) / 10 });
  const start = r.clock.now;
  r.store.connected();
  await r.clock.forward(10_000);
  assert.deepEqual(r.asked.map((a) => a.id).sort(), [...ids].sort());
  const times = r.asked.map((a) => a.at - start);
  assert.ok(Math.max(...times) >= 8_000 && Math.max(...times) <= 10_000);
});

test("many events in 2 seconds are one request", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  for (let i = 0; i < 50; i++) {
    r.store.changed(S1);
    await r.clock.forward(30);
  }
  await r.clock.forward(5_000);
  assert.equal(r.asked.length, 2);
});

// Control: start a request while one runs, and this fails.
test("one request at a time per server; an event meanwhile is read after it", async () => {
  const r = rig();
  let open = 0;
  let most = 0;
  r.answer = async (id) => {
    open++;
    most = Math.max(most, open);
    await new Promise<void>((done) => r.clock.set(done, 4_000));
    open--;
    return { status: 200, body: body({ server_id: id }) };
  };
  r.store.connected();
  await r.clock.forward(1_000);
  for (let i = 0; i < 10; i++) r.store.changed(S1);
  r.store.readNow(S1);
  await r.clock.forward(20_000);
  assert.equal(most, 1);
  assert.equal(r.asked.length, 2);
});

test("every 8 minutes, only while connected, and only for servers worth it", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  r.store.changed(S2);
  await r.clock.forward(8 * MIN);
  assert.deepEqual(
    r.asked.map((a) => a.id),
    [S1, S1],
  );
  r.store.disconnected();
  await r.clock.forward(30 * MIN);
  assert.equal(r.asked.length, 2);
  // Left meanwhile: nothing is asked and nothing is kept
  r.servers = [];
  r.store.connected();
  await r.clock.forward(20 * MIN);
  assert.equal(r.asked.length, 2);
});

test("a server that becomes Protected is read within the tick", async () => {
  const r = rig({ servers: [] });
  r.store.connected();
  await r.clock.forward(MIN);
  assert.equal(r.asked.length, 0);
  r.servers = [S1];
  await r.clock.forward(31_000);
  assert.equal(r.asked.length, 1);
});

// Control: leave the snapshot fresh over a disconnect, and this fails.
test("a dropped connection makes every snapshot stale until the next read", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  r.store.disconnected();
  assert.equal(snapshotFresh(r.store.snapshotOf(S1), r.clock.now), false);
  assert.ok(r.store.snapshotOf(S1), "kept for display");
  r.store.connected();
  await r.clock.forward(1);
  assert.ok(snapshotFresh(r.store.snapshotOf(S1), r.clock.now));
});

// Control: keep the snapshot over a failed reading, and this fails: it stays
// green for up to 12 minutes. Or end it with the event, and it fails too:
// every change of a seat would stop everyone's writing.
test("an event leaves the snapshot in force until its reading fails, and that is asked for again after short, growing waits", async () => {
  const kinds: ((s: ServerSnapshotStore) => void)[] = [
    (s) => s.changed(S1),
    (s) => s.protectionChanged(S1),
  ];
  for (const event of kinds) {
    const r = rig();
    const fresh = () => snapshotFresh(r.store.snapshotOf(S1), r.clock.now);
    r.store.connected();
    await r.clock.forward(1);
    assert.ok(fresh());
    const good = r.answer;
    // No answer, a missing route, an answer that is none
    const bad: (() => Promise<Answer>)[] = [
      () => Promise.reject(new Error("offline")),
      async () => ({ status: 404, body: null }),
      async () => ({ status: 200, body: "x" }),
    ];
    let n = 0;
    r.answer = () => bad[n++ % bad.length]();
    const from = r.asked.length;
    event(r.store);
    assert.ok(fresh(), "while it is asked for");
    assert.ok(r.store.changing(S1));
    for (let i = 0; i < 50 && r.asked.length === from; i++) {
      assert.ok(fresh());
      await r.clock.forward(100);
    }
    assert.equal(r.asked.length, from + 1);
    assert.equal(fresh(), false, "the first one failed");
    assert.ok(r.store.snapshotOf(S1), "kept for display");
    await r.clock.forward(5 * MIN);
    assert.equal(fresh(), false);
    const at = r.asked.slice(from).map((a) => a.at);
    const waits = at.slice(1).map((t, i) => (t - at[i]) / 1000);
    assert.deepEqual(waits.slice(0, 6), [2, 4, 8, 16, 32, 60]);
    r.answer = good;
    await r.clock.forward(MIN);
    assert.ok(fresh());
    assert.equal(r.store.changing(S1), false);
  }
});

// Control: end the limit with a run of events, count it from the last one, or
// never set it, and this fails.
test("without an answer the old snapshot counts for 10 seconds after the first event, however many follow", async () => {
  const r = rig();
  const fresh = () => snapshotFresh(r.store.snapshotOf(S1), r.clock.now);
  r.store.connected();
  await r.clock.forward(1);
  r.answer = () => new Promise(() => undefined);
  for (let i = 0; i < 19; i++) {
    r.store.changed(S1);
    await r.clock.forward(500);
    assert.ok(fresh(), `after ${i} events`);
  }
  r.store.changed(S1);
  await r.clock.forward(501);
  assert.equal(fresh(), false);
});

// Control: drop the limit with every reading, or keep the one of the event
// that was answered, and this fails.
test("events that come faster than the readings are counted from the first one not answered yet", async () => {
  const r = rig();
  const fresh = () => snapshotFresh(r.store.snapshotOf(S1), r.clock.now);
  r.store.connected();
  await r.clock.forward(1);
  const good = r.answer;
  r.answer = async (id) => {
    await new Promise<void>((done) => r.clock.set(done, 4_000));
    return good(id);
  };
  // A minute of them: each reading succeeds, so it never closes
  for (let i = 0; i < 60; i++) {
    r.store.changed(S1);
    await r.clock.forward(1_000);
    assert.ok(fresh(), `second ${i}`);
  }
  // The one that runs answers, the next never does
  r.answer = () => new Promise(() => undefined);
  await r.clock.forward(12_000);
  assert.equal(fresh(), false);
});

// Control: take the running request's answer as one from after the event,
// and this fails.
test("a reading that began before the event does not end it", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  const ends: ((a: Answer) => void)[] = [];
  r.answer = () => new Promise((resolve) => ends.push(resolve));
  r.store.readNow(S1);
  await r.clock.forward(1);
  r.store.changed(S1);
  ends[0]({ status: 200, body: body() });
  await r.clock.forward(1);
  assert.ok(r.store.changing(S1), "it does not know the change");
  // Its own reading has no answer: 10 seconds after the event it is over
  await r.clock.forward(9_990);
  assert.ok(snapshotFresh(r.store.snapshotOf(S1), r.clock.now));
  await r.clock.forward(10);
  assert.equal(snapshotFresh(r.store.snapshotOf(S1), r.clock.now), false);
  ends[1]({ status: 200, body: body() });
  await r.clock.forward(1);
  assert.ok(snapshotFresh(r.store.snapshotOf(S1), r.clock.now));
  assert.equal(r.store.changing(S1), false);
});

// Control: forget the event once the earlier reading is in, and this fails.
test("the reading after an event ends what an earlier one brought, if it fails", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  const ends: ((a: Answer) => void)[] = [];
  r.answer = () => new Promise((resolve) => ends.push(resolve));
  r.store.readNow(S1);
  await r.clock.forward(1);
  r.store.changed(S1);
  ends[0]({ status: 200, body: body() });
  await r.clock.forward(2_001);
  assert.ok(snapshotFresh(r.store.snapshotOf(S1), r.clock.now));
  assert.equal(ends.length, 2);
  ends[1]({ status: 500, body: null });
  await r.clock.forward(1);
  assert.equal(snapshotFresh(r.store.snapshotOf(S1), r.clock.now), false);
});

test("an answer of the last connection is not taken for this one's", async () => {
  const r = rig();
  let end: (a: Answer) => void = () => undefined;
  r.answer = () => new Promise((resolve) => (end = resolve));
  r.store.connected();
  await r.clock.forward(1);
  r.store.disconnected();
  end({ status: 200, body: body() });
  await r.clock.forward(1);
  assert.equal(r.store.snapshotOf(S1), undefined);
});

test("404 and an older server: named, asked again at the ordinary pace, nothing else", async () => {
  const r = rig();
  r.answer = async () => ({ status: 404, body: null });
  r.store.connected();
  await r.clock.forward(1);
  assert.equal(r.store.problemOf(S1), "not_found");
  assert.equal(r.store.snapshotOf(S1), undefined);
  await r.clock.forward(7 * MIN);
  assert.equal(r.asked.length, 1);
});

test("a failure is asked again sooner, and never in a tight loop", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 50].map((n) => snapshotRetryMs(n) / 1000),
    [30, 60, 120, 240, 480, 480, 480],
  );
});

// Control: drop `unreadable` in the parser, and this fails.
test("a channel the server could not read is neither fine nor without a seat", () => {
  const first = parseSnapshot(S1, body(), 1);
  assert.ok(first);
  const next = parseSnapshot(
    S1,
    body({ channels: [], unreadable_channels: ["C1", "C9"] }),
    2,
    first,
  );
  assert.deepEqual([...(next?.unreadable ?? [])], ["C1", "C9"]);
  assert.equal(next?.channels.get("C1")?.epoch, 3, "the last that was read");
  assert.equal(next?.channels.has("C9"), false);
  // One entry that makes no sense counts the same, and is not dropped quietly
  const odd = parseSnapshot(
    S1,
    body({ channels: [channel("C1", { self_seated: "yes" })] }),
    3,
  );
  assert.deepEqual([...(odd?.unreadable ?? [])], ["C1"]);
});

test("an answer that is none leaves what was known", async () => {
  for (const wrong of [
    null,
    [],
    body({ server_id: S2 }),
    body({ mode: "open" }),
    body({ self_seated: 1 }),
    body({ channels: {} }),
    body({ unreadable_channels: [7] }),
  ]) {
    assert.equal(parseSnapshot(S1, wrong, 1), null, JSON.stringify(wrong));
  }
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  r.answer = async () => ({ status: 200, body: "<html>" });
  r.store.changed(S1);
  await r.clock.forward(3_000);
  assert.equal(r.store.problemOf(S1), "malformed");
  assert.equal(r.store.snapshotOf(S1)?.channels.size, 1);
});

// Control: take any word, or drop `over`.
test("what became of the messages is taken only as told, and only when it is over", () => {
  const said = (over: Record<string, unknown>) => {
    const s = parseSnapshot(S1, body(over), 1);
    assert.ok(s);
    return "messages" in s ? s.messages : "absent";
  };
  for (const state of ["expired", "terminated"]) {
    assert.equal(said({ state, messages: "deleting" }), "deleting", state);
    assert.equal(said({ state, messages: "deleted" }), "deleted", state);
    for (const wrong of [undefined, null, "", "kept", "Deleted", true, {}]) {
      assert.equal(said({ state, messages: wrong }), "absent", String(wrong));
    }
  }
  for (const state of ["active", "grace", "frozen", "ending", "later", null]) {
    assert.equal(said({ state, messages: "deleted" }), "absent", `${state}`);
  }
});

// Control: keep the last snapshot when the server says it changed.
test("a server that is closed while it is shown says so, and then what goes", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  const now = () => {
    const s = r.store.snapshotOf(S1);
    return [s?.state, s?.messages];
  };
  assert.deepEqual(now(), ["active", undefined]);
  for (const [messages, want] of [
    [undefined, undefined],
    ["deleting", "deleting"],
    ["deleted", "deleted"],
  ]) {
    r.answer = async () => ({
      status: 200,
      body: body({ state: "terminated", messages }),
    });
    r.store.changed(S1);
    await r.clock.forward(3_000);
    assert.deepEqual(now(), ["terminated", want]);
  }
});

test("words that are missing or unknown are never read as fine", () => {
  const s = parseSnapshot(
    S1,
    body({
      state: "splendid",
      slot_cap: undefined,
      channels: [
        channel("C1", {
          pending_device_removals: undefined,
          signer_lost: { user_id: "U", device_id: "D", cause: "new", at: "" },
        }),
      ],
    }),
    1,
  );
  assert.equal(s?.state, null);
  assert.equal(s?.unknown_state, true);
  assert.equal(s?.slot_cap, null);
  assert.equal(s?.channels.get("C1")?.pending_device_removals, null);
  assert.equal(s?.channels.get("C1")?.signer_lost?.cause, "device_revoked");
});

// Control: let a new snapshot start without the store's facts, and this fails.
test("a pin conflict stays over every snapshot until native ends it", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  assert.equal(r.store.snapshotOf(S1)?.conflicts.size, 0);
  let told = 0;
  r.store.subscribe((id) => (told += id === S1 ? 1 : 0));
  r.store.setPinFacts(S1, {
    conflicts: new Map([["C1", "other_owner"]]),
    ownerConflict: true,
  });
  assert.equal(told, 1);
  await r.clock.forward(8 * MIN);
  r.store.disconnected();
  r.store.connected();
  await r.clock.forward(1);
  assert.equal(r.store.snapshotOf(S1)?.conflicts.get("C1"), "other_owner");
  assert.equal(r.store.snapshotOf(S1)?.owner_conflict, true);
  // Known before the first snapshot, and after the server was left once
  r.store.forget(S1);
  r.store.readNow(S1);
  await r.clock.forward(1);
  assert.equal(r.store.snapshotOf(S1)?.conflicts.get("C1"), "other_owner");

  r.store.setPinFacts(S1, { conflicts: new Map(), ownerConflict: false });
  assert.equal(r.store.snapshotOf(S1)?.conflicts.size, 0);
  assert.equal(r.store.snapshotOf(S1)?.owner_conflict, undefined);
});

// Control: keep the older timer whatever the clock says, and this fails.
test("after the device slept, Retry and an event read at once, and once", async () => {
  for (const ask of ["readNow", "changed"] as const) {
    const r = rig();
    r.store.connected();
    await r.clock.forward(1);
    assert.equal(r.asked.length, 1);
    // The clock is an hour on; the timer of the next reading stood still
    r.clock.sleep(60 * MIN);
    r.store[ask](S1);
    r.store[ask](S1);
    await r.clock.forward(1);
    assert.equal(r.asked.length, 2, ask);
    await r.clock.forward(7 * MIN);
    assert.equal(r.asked.length, 2, ask);
    await r.clock.forward(MIN);
    assert.equal(r.asked.length, 3, ask);
  }
});

test("after dispose nothing runs", async () => {
  const r = rig();
  r.store.connected();
  r.store.dispose();
  r.store.changed(S1);
  await r.clock.forward(30 * MIN);
  assert.equal(r.asked.length, 0);
});

// Control: give the queue a width of 3, and this fails.
test("the queue: two at a time, each key once, the open one first", async () => {
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const q = new KeyedQueue(2, (key) => {
    started.push(key);
    return new Promise((resolve) => ends.set(key, resolve));
  });
  q.add(["a", "b", "c", "d"]);
  q.add(["c", "a"]);
  q.first("d");
  assert.deepEqual(started, ["a", "b"]);
  ends.get("b")?.();
  await settle();
  assert.deepEqual(started, ["a", "b", "d"]);
  ends.get("a")?.();
  ends.get("d")?.();
  await settle();
  ends.get("c")?.();
  await settle();
  // Asked for again while it ran: once more
  assert.deepEqual(started, ["a", "b", "d", "c", "a"]);
  q.close();
  q.add(["z"]);
  assert.equal(started.length, 5);
});

test("the queue goes on after a job that fails", async () => {
  const started: string[] = [];
  const q = new KeyedQueue(1, (key) => {
    started.push(key);
    return Promise.reject(new Error("no"));
  });
  q.add(["a", "b"]);
  await settle();
  assert.deepEqual(started, ["a", "b"]);
});

// Control: give the server on screen its place in the spread, and this fails.
test("the server on screen is read at once after a connect, the others in the spread", async () => {
  const r = rig({ servers: [S1, S2], random: () => 0.5 });
  r.store.opened(S2);
  r.store.connected();
  await r.clock.forward(1);
  assert.deepEqual(r.asked.map((a) => a.id), [S2]);
  await r.clock.forward(6_000);
  assert.deepEqual(r.asked.map((a) => a.id), [S2, S1]);
  // Going back and forth costs nothing more
  for (const id of [S1, S2, S1, null, S2]) r.store.opened(id);
  await r.clock.forward(1);
  assert.equal(r.asked.length, 2);

  // Opened after the connect, ahead of its turn; one not asked about never is
  r.store.disconnected();
  r.store.opened(null);
  r.store.connected();
  r.store.opened(S1);
  r.store.opened("01OTHER");
  await r.clock.forward(1);
  assert.deepEqual(r.asked.map((a) => a.id).slice(2), [S1]);
});

test("the readings a shield watches change when a snapshot only gets old", async () => {
  const r = rig();
  r.store.connected();
  await r.clock.forward(1);
  r.answer = () => Promise.reject(new Error("offline"));
  const told: number[] = [];
  r.store.subscribe(() => told.push(r.store.now()));
  await r.clock.forward(SNAPSHOT_STALE_MS + MIN / 2);
  const first = told.find(
    (now) => !snapshotFresh(r.store.snapshotOf(S1), now),
  );
  assert.ok(first !== undefined, "told without another answer");
  const at = r.store.snapshotOf(S1)?.fetchedAt ?? 0;
  assert.ok(first - at <= SNAPSHOT_STALE_MS + MIN / 2);
});
