// Spec for native's list of Protected servers and the pin call, run with
// Node's built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedServerNative.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type NativeListProblem,
  NATIVE_LIST_AGAIN_MS,
  NativeServerList,
  type PinOutcome,
  SERVER_LIST_WAIT_MS,
  SHELL_ANSWER_MS,
  ServerPinner,
  holdUnaskedWrites,
  nativeListRetryMs,
  serverCommandAbsent,
  seatListServerFor,
  serverPinInput,
} from "./protectedServerNative.ts";
import type { ServerPinFacts } from "./protectedServers.ts";
import type {
  ServerMapAnswer,
  ServerPinInput,
  ServerPinned,
} from "./protectedServerTypes.ts";

const ME = "01ME";
const S = "01SERVER";
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const MISSING = { missing: true };

function rig() {
  type Timer = { fn: () => void; ms: number };
  const timers: Timer[] = [];
  const limits: Timer[] = [];
  const env = {
    timers,
    /** Those that end a wait, apart from the ones that ask again. */
    limits,
    /** `SERVER_LIST_WAIT_MS` have passed. */
    limit: async () => {
      for (const t of limits.splice(0)) t.fn();
      await settle();
    },
    gate: "checking" as "checking" | "open",
    set: [] as unknown[],
    asked: [] as { userId: string; serverIds: string[] }[],
    problems: [] as (NativeListProblem | null)[],
    capability: async (): Promise<number> => 7,
    map: async (): Promise<ServerMapAnswer> => ({ account: "this", servers: [] }),
    probe: async (): Promise<unknown> => ({ enabled: true }),
    list: null as unknown as NativeServerList,
    /** Runs the one timer that waits, and answers how long it waited. */
    fire: async () => {
      assert.equal(timers.length, 1, "one timer");
      const t = timers.shift();
      t?.fn();
      await settle();
      return t?.ms;
    },
  };
  env.list = new NativeServerList({
    target: {
      get gate() {
        return env.gate;
      },
      setNative: (a) => {
        env.set.push(a);
        env.gate = "open";
      },
    },
    capability: () => env.capability(),
    map: (userId, serverIds) => {
      env.asked.push({ userId, serverIds });
      return env.map();
    },
    missing: async (command, e) =>
      e === MISSING || serverCommandAbsent(command, e, () => env.probe()),
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      (ms === SERVER_LIST_WAIT_MS ? limits : timers).push(t);
      return t;
    },
    clearTimer: (t) => {
      for (const list of [timers, limits]) {
        const i = list.indexOf(t as Timer);
        if (i >= 0) list.splice(i, 1);
      }
    },
    report: (p) => env.problems.push(p),
  });
  return env;
}

const pinned = (server_id: string, ...channel_ids: string[]) => ({
  server_id,
  pinned: true,
  channel_ids,
});

test("the list opens the gate with what native holds", async () => {
  const r = rig();
  r.map = async () => ({
    account: "this",
    servers: [
      pinned(S, "C1", "C2"),
      { server_id: "x", pinned: false, channel_ids: [] },
    ],
  });
  await r.list.read(ME);
  assert.deepEqual(r.set, [
    {
      serverIds: [S],
      channels: [
        ["C1", S],
        ["C2", S],
      ],
    },
  ]);
  assert.equal(r.list.bits, 7);
});

// Control: keep the owners of the last account, or take a server that isn't
// pinned.
test("whose a server is, as native holds it; nothing where it doesn't say", async () => {
  const r = rig();
  const list = (over: object): ServerMapAnswer => ({
    account: "this",
    servers: [
      { ...pinned(S, "C1"), ...over },
      { server_id: "x", pinned: false, owner_user_id: "Z", channel_ids: [] },
    ],
  });
  r.map = async () => list({ owner_user_id: "O" });
  assert.equal(r.list.ownerOf(S), undefined);
  await r.list.read(ME);
  assert.equal(r.list.ownerOf(S), "O");
  assert.equal(r.list.ownerOf("x"), undefined);
  // An older app, and one that names nobody
  for (const owner_user_id of [undefined, "", 7]) {
    r.map = async () => list({ owner_user_id });
    await r.list.read(ME);
    assert.equal(r.list.ownerOf(S), undefined, String(owner_user_id));
  }
  r.map = async () => list({ owner_user_id: "O" });
  await r.list.read(ME);
  r.map = () => new Promise(() => undefined);
  void r.list.read("SOMEONE_ELSE");
  assert.equal(r.list.ownerOf(S), undefined);
});

// Control: take any failure of the first command for "no such command", or
// leave out one shell's words for it, and this fails.
test("a shell without the commands opens the gate at once, in each shell's own words; other failures do not", async () => {
  const command = "e2ee_text_server_capability";
  for (const [shell, err] of [
    ["Windows, an older app", `Command ${command} not found`],
    ["a window without the right", `${command} not allowed. Command not found`],
    ["Electron, by its table", { type: "invalid_argument", field: "command" }],
    ["Electron, without the module", { type: "unavailable" }],
    ["Electron, an older module", new TypeError("core.x is not a function")],
    ["an iPhone, Android", { type: "invalid_argument", field: "name" }],
    ["a phone without the plugin", { code: "UNIMPLEMENTED" }],
  ] as [string, unknown][]) {
    const r = rig();
    r.capability = () => Promise.reject(err);
    await r.list.read(ME);
    assert.deepEqual(r.set, ["unavailable"], shell);
    assert.equal(r.timers.length, 0, shell);
  }
  for (const err of [
    new TypeError("Failed to fetch"),
    "not found",
    { type: "storage" },
    { type: "invalid_argument", field: "userId" },
    { message: "The bridge is gone" },
  ]) {
    const r = rig();
    r.capability = () => Promise.reject(err);
    await r.list.read(ME);
    assert.deepEqual(r.set, [], JSON.stringify(err));
    assert.equal(r.timers.length, 1, "asked again");
  }
});

// Control: take the words alone for "no such command", and this fails.
test("a shell that refuses this window in the same words is a fault, not an older app", async () => {
  const command = "e2ee_text_server_capability";
  const refusals: [string, unknown, unknown][] = [
    [
      "Electron",
      { type: "invalid_argument", field: "command" },
      { type: "invalid_argument", field: "command" },
    ],
    [
      "Windows",
      `${command} not allowed. Command not found`,
      "e2ee_status not allowed. Command not found",
    ],
  ];
  for (const [shell, err, probe] of refusals) {
    const r = rig();
    r.capability = () => Promise.reject(err);
    r.probe = () => Promise.reject(probe);
    await r.list.read(ME);
    assert.deepEqual(r.set, [], shell);
    assert.equal(r.gate, "checking", shell);
    assert.equal(r.timers.length, 1, "asked again");
    // The window is heard, whatever the engine says to it
    for (const heard of [
      async () => ({}),
      () => Promise.reject({ type: "protector_locked" }),
    ]) {
      const old = rig();
      old.capability = () => Promise.reject(err);
      old.probe = heard;
      await old.list.read(ME);
      assert.deepEqual(old.set, ["unavailable"], shell);
    }
  }
});

test("a refusal of the capability call itself is no answer about the store", async () => {
  const r = rig();
  r.capability = () => Promise.reject({ type: "not_enabled" });
  await r.list.read(ME);
  assert.deepEqual(r.set, []);
  assert.equal(r.list.answered, false);
  assert.equal(r.timers.length, 1);
  r.capability = async () => 0;
  await r.fire();
  assert.equal(r.list.answered, true);
  assert.deepEqual(r.set, ["unavailable"]);
});

// Control: take one of the six out, or call the list read, and this fails.
test("a store that says it can't be read opens the gate at once, and is asked again", async () => {
  for (const type of [
    "mls_store_owned_by_another_account",
    "not_enabled",
    "protector",
    "protector_locked",
    // Damaged, or written by a newer app
    "store_corrupt",
    "restore_incomplete",
  ]) {
    for (const err of [{ type }, { source: "native", error: { type } }]) {
      const r = rig();
      r.map = () => Promise.reject(err);
      await r.list.read(ME);
      assert.deepEqual(r.set, ["unavailable"], type);
      assert.equal(r.limits.length, 0, type);
      // Nothing is certain by that, and no server counts as ordinary for good
      assert.equal(r.list.known, false, type);
      assert.equal(r.list.sure(S), false, type);
      r.map = async () => ({ account: "this", servers: [pinned(S)] });
      assert.equal(await r.fire(), NATIVE_LIST_AGAIN_MS, type);
      assert.deepEqual(r.set.at(-1), { serverIds: [S], channels: [] }, type);
      assert.equal(r.list.sure(S), true, type);
      // Locked later: what was read stays
      r.map = () => Promise.reject(err);
      await r.list.read(ME);
      assert.equal(r.list.known, true, type);
    }
  }
});

// Control: leave the limit out, start it anew with each retry, or take the
// opened gate for an answer, and this fails.
test("every other failure ends the wait after one limit over all tries, and the list counts when it comes", async () => {
  const command = "e2ee_text_server_capability";
  const never = () => new Promise<never>(() => undefined);
  type Rig = ReturnType<typeof rig>;
  const failures: [string, (r: Rig) => void][] = [
    [
      "storage",
      (r) => void (r.map = () => Promise.reject({ type: "storage" })),
    ],
    ["unknown", (r) => void (r.map = () => Promise.reject(new Error("x")))],
    ["no list", (r) => void (r.map = async () => null as never)],
    ["bridge", (r) => void (r.capability = () => Promise.reject("gone"))],
    ["missing", (r) => void (r.map = () => Promise.reject(MISSING))],
    ["prompt left open", (r) => void (r.map = never)],
    ["capability hangs", (r) => void (r.capability = never)],
    [
      "probe hangs",
      (r) => {
        r.capability = () =>
          Promise.reject(`${command} not allowed. Command not found`);
        r.probe = never;
      },
    ],
  ];
  for (const [name, set] of failures) {
    const r = rig();
    const { capability } = r;
    set(r);
    void r.list.read(ME);
    await settle();
    assert.equal(r.gate, "checking", name);
    // Tries again, and one with the servers: still the one limit
    const first = r.limits[0];
    if (r.timers[0]?.ms !== SHELL_ANSWER_MS) await r.fire();
    void r.list.read(ME, [S]);
    await settle();
    assert.deepEqual([r.limits.length, r.limits[0]], [1, first], name);
    assert.equal(first.ms, 5_000);
    assert.deepEqual(r.set, [], name);

    await r.limit();
    assert.deepEqual(r.set, ["unavailable"], name);
    assert.ok(r.list.problem, `${name}: said`);
    assert.equal(r.list.known, false, name);
    assert.equal(r.list.sure(S), false, name);
    assert.ok(r.timers.length > 0, `${name}: asked again`);

    r.capability = capability;
    r.map = async () => ({ account: "this", servers: [pinned(S, "C1")] });
    await r.list.retry();
    assert.deepEqual(
      r.set.at(-1),
      { serverIds: [S], channels: [["C1", S]] },
      name,
    );
    assert.deepEqual([r.list.problem, r.list.known], [null, true], name);
    assert.equal(r.limits.length, 0, name);
    // Only questions that hang are left, and their answers are not taken
    assert.ok(
      r.timers.every((t) => t.ms === SHELL_ANSWER_MS),
      name,
    );
  }
});

// Control: keep the limit running while the app has no connection, and the
// gate would open before native was asked about any server.
test("a store of another account waits for the servers without a limit, and for its answer with one", async () => {
  const r = rig();
  r.map = async () => ({ account: "other", servers: [] });
  await r.list.read(ME);
  assert.deepEqual([r.list.problem, r.limits.length], ["needs_servers", 0]);
  assert.equal(r.gate, "checking");
  r.map = () => new Promise(() => undefined);
  void r.list.read(ME, [S]);
  await settle();
  assert.equal(r.limits.length, 1);
  await r.limit();
  assert.equal(r.gate, "open");
  // Signed out: nothing is left running
  void r.list.read("SOMEONE_ELSE");
  r.list.close();
  assert.equal(r.limits.length, 0);
});

// Control: count a server that came after the answer as an ordinary one, and
// this fails.
test("while the store is not this account's, a server that comes later is asked about first", async () => {
  const r = rig();
  const T = "01LATER";
  const other = async () => ({
    account: "other" as const,
    servers: r.asked.at(-1)?.serverIds.map((id) => ({
      server_id: id,
      pinned: id === T,
      channel_ids: [],
    })) ?? [],
  });
  r.map = other;
  await r.list.read(ME, [S]);
  assert.equal(r.gate, "open");
  assert.equal(r.list.checking(S), false);
  assert.equal(r.list.checking(T), true);
  assert.equal(r.list.sure(T), false);
  // No answer: that server alone waits, and it is asked again
  r.map = () => Promise.reject({ type: "busy" });
  r.list.ask(T);
  await settle();
  assert.equal(r.list.checking(T), true);
  assert.equal(r.list.checking(S), false);
  // Not without end. Control: leave the limit of the one server out
  const heard = r.problems.length;
  await r.limit();
  assert.equal(r.list.checking(T), false);
  assert.equal(r.problems.length, heard + 1, "whoever waits is told");
  assert.equal(r.list.sure(T), false, "but nothing is known of it");
  r.map = other;
  await r.fire();
  assert.equal(r.list.sure(T), true);
  assert.equal(r.list.checking(T), false);
  assert.deepEqual(r.asked.at(-1)?.serverIds, [S, T]);
  assert.deepEqual(r.set.at(-1), { serverIds: [T], channels: [] });
  // Asked about already: no call
  const calls = r.asked.length;
  r.list.ask(T);
  assert.equal(r.asked.length, calls);

  // One that only a channel names, and nobody asked about. Control: wait
  // for it without asking
  assert.equal(r.list.checking("01NAMED"), true);
  await settle();
  assert.deepEqual(r.asked.at(-1)?.serverIds, [S, T, "01NAMED"]);
  assert.equal(r.list.checking("01NAMED"), false);
  assert.equal(r.limits.length, 0);

  // One that comes while the very first read is on its way: whose store it is
  // is not known yet, so it is asked about after that
  const q = rig();
  let end: (a: ServerMapAnswer) => void = () => undefined;
  q.map = () => new Promise((resolve) => (end = resolve));
  const reading = q.list.read(ME, [S]);
  await settle();
  q.list.ask(T);
  q.map = async () => ({ account: "other", servers: [pinned(T)] });
  end({ account: "other", servers: [] });
  await reading;
  await settle();
  assert.equal(q.list.checking(T), false);
  assert.deepEqual(q.asked.at(-1)?.serverIds, [S, T]);
  assert.deepEqual(q.set.at(-1), { serverIds: [T], channels: [] });

  // This account's store names all it has: nothing is asked one by one
  r.map = async () => ({ account: "this", servers: [] });
  await r.list.read(ME, [S]);
  assert.equal(r.list.checking("01FOURTH"), false);
});

// Control: leave out either of the two writes, and this fails.
test("nothing plain goes into a server native was not asked about", () => {
  const written: string[] = [];
  const client = {
    plainWriteGuard: (c: { id: string }) => void written.push(c.id),
    plainServerWriteGuard: (id: string) => void written.push(id),
  } as unknown as Parameters<typeof holdUnaskedWrites>[0];
  holdUnaskedWrites(
    client,
    {
      protectedServerUnasked: (id) => id === "NEW",
      protectedChannelUnasked: (id) => id === "in NEW",
    },
    () => {
      throw new Error("checking");
    },
  );
  const write = (id: string, serverId?: string) =>
    client.plainWriteGuard?.({ id, serverId } as never, "message" as never);
  // Whatever server its object names
  assert.throws(() => write("in NEW", S), /checking/);
  assert.throws(() => write("in NEW"), /checking/);
  assert.throws(
    () => client.plainServerWriteGuard?.("NEW", "event" as never),
    /checking/,
  );
  assert.deepEqual(written, []);
  write("C", S);
  write("C");
  client.plainServerWriteGuard?.(S, "event" as never);
  assert.deepEqual(written, ["C", "C", S]);
});

test("an older app and an iPhone have no list: the gate opens", async () => {
  const old = rig();
  old.capability = () => Promise.reject(MISSING);
  await old.list.read(ME);
  assert.deepEqual(old.set, ["unavailable"]);
  assert.equal(old.timers.length, 0);

  const phone = rig();
  phone.capability = async () => 0;
  await phone.list.read(ME);
  assert.deepEqual(phone.set, ["unavailable"]);
  assert.equal(phone.asked.length, 0);
});

// Control: read a missing command as "an older app" whatever the bits say,
// and this fails.
test("the bit says yes and the command is not there: reported and asked again", async () => {
  const r = rig();
  r.map = () => Promise.reject(MISSING);
  await r.list.read(ME);
  assert.deepEqual(r.set, []);
  assert.equal(r.gate, "checking");
  assert.deepEqual(r.problems, ["missing"]);
  assert.equal(await r.fire(), 2_000);
  assert.equal(r.gate, "checking");

  // The person's Retry
  r.map = async () => ({ account: "this", servers: [pinned(S)] });
  await r.list.retry();
  assert.equal(r.gate, "open");
  assert.equal(r.problems.at(-1), null);
  assert.equal(r.timers.length, 0);
});

// Control: count an error that says nothing as "no list", and this fails.
test("an error or an answer that says nothing doesn't open the gate by itself", async () => {
  for (const map of [
    () => Promise.reject(new Error("x")),
    () => Promise.reject("x"),
    () => Promise.reject({ type: "busy" }),
    () => Promise.reject({ type: "storage" }),
    async () => null,
    async () => ({ account: "this", servers: [{ server_id: S }] }),
    async () => ({ account: "mine", servers: [] }),
  ]) {
    const r = rig();
    r.map = map as never;
    await r.list.read(ME);
    assert.deepEqual(r.set, [], String(map));
    assert.deepEqual(r.problems, ["failed"], String(map));
    assert.equal(r.timers.length, 1);
  }
  for (const capability of [
    () => Promise.reject(new Error("x")),
    async () => "7",
    async () => undefined,
    async () => -1,
  ]) {
    const r = rig();
    r.capability = capability as never;
    await r.list.read(ME);
    assert.deepEqual(r.set, [], String(capability));
    assert.equal(r.gate, "checking");
  }
});

test("a read that never answers does not hold up a later one", async () => {
  const r = rig();
  r.map = () => new Promise(() => undefined);
  void r.list.read(ME);
  await settle();
  assert.equal(r.gate, "checking");
  r.map = async () => ({ account: "this", servers: [] });
  await r.list.read(ME, [S]);
  assert.equal(r.gate, "open");
});

// Control: wait for any one of the three without a timer, or take the late
// answer, and this fails.
test("no answer in 30 seconds is a failure: asked again, and what comes later is not taken", async () => {
  const command = "e2ee_text_server_capability";
  const hung = { ends: [] as ((v: unknown) => void)[] };
  const hang = () =>
    new Promise<never>((resolve) => hung.ends.push(resolve as never));
  for (const [which, set, late] of [
    ["capability", (r: ReturnType<typeof rig>) => void (r.capability = hang), 0],
    [
      "map",
      (r: ReturnType<typeof rig>) => void (r.map = hang),
      { account: "this", servers: [pinned("LATE")] },
    ],
    [
      "probe",
      (r: ReturnType<typeof rig>) => {
        r.capability = () =>
          Promise.reject(`${command} not allowed. Command not found`);
        r.probe = hang;
      },
      { enabled: true },
    ],
  ] as const) {
    hung.ends = [];
    const r = rig();
    const { capability, map } = r;
    set(r);
    void r.list.read(ME);
    await settle();
    assert.equal(hung.ends.length, 1, which);
    assert.deepEqual(r.problems, [], which);
    assert.equal(await r.fire(), SHELL_ANSWER_MS, which);
    assert.deepEqual(r.problems, ["failed"], which);
    assert.equal(r.gate, "checking", which);
    // Before the next question, and while it is on its way
    hung.ends[0](late);
    await settle();
    assert.deepEqual([r.set, r.list.answered], [[], which === "map"], which);
    Object.assign(r, { capability, map });
    r.map = async () => ({ account: "this", servers: [pinned(S)] });
    assert.equal(await r.fire(), nativeListRetryMs(1), which);
    assert.deepEqual(r.set, [{ serverIds: [S], channels: [] }], which);
    assert.equal(r.problems.at(-1), null, which);
    assert.equal(r.timers.length, 0, which);
  }
});

// Control: take the answer of a read that a later one has replaced, and this
// fails.
test("only the latest read counts", async () => {
  const r = rig();
  const ends: ((a: ServerMapAnswer) => void)[] = [];
  r.map = () => new Promise((resolve) => void ends.push(resolve));
  void r.list.read(ME);
  await settle();
  void r.list.read(ME, [S]);
  await settle();
  ends[0]({ account: "this", servers: [pinned("OLD")] });
  await settle();
  assert.deepEqual(r.set, []);
  ends[1]({ account: "this", servers: [pinned(S)] });
  await settle();
  assert.deepEqual(r.set, [{ serverIds: [S], channels: [] }]);
  assert.equal(r.timers.length, 0);
});

test("asking again slows down and never ends", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 900].map((n) => nativeListRetryMs(n) / 1000),
    [2, 4, 8, 16, 32, 60, 60, 60],
  );
});

// Control: open the gate on `other` before the servers are known, and this
// fails.
test("another account's store: closed until it was asked about these servers", async () => {
  const r = rig();
  r.map = async () => ({
    account: "other",
    servers: r.asked.at(-1)?.serverIds.map((id) => pinned(id)) ?? [],
  });
  await r.list.read(ME);
  assert.equal(r.gate, "checking");
  assert.deepEqual(r.problems, ["needs_servers"]);
  await r.list.read(ME, [S]);
  assert.deepEqual(r.set, [{ serverIds: [S], channels: [] }]);
});

// Control: end at the refusal without a timer, and this fails.
test("a locked store opens the gate for now, and is read once it is unlocked", async () => {
  for (const type of [
    "protector_locked",
    "protector",
    "not_enabled",
    "mls_store_owned_by_another_account",
  ]) {
    const r = rig();
    r.map = () => Promise.reject({ type });
    await r.list.read(ME, [S]);
    assert.deepEqual(r.set, ["unavailable"], type);
    r.map = async () => ({ account: "this", servers: [pinned(S)] });
    assert.equal(await r.fire(), NATIVE_LIST_AGAIN_MS);
    assert.deepEqual(r.set.at(-1), { serverIds: [S], channels: [] });
    assert.equal(r.timers.length, 0);
  }
});

test("an answer about the account before is not taken for this one", async () => {
  const r = rig();
  let end: (a: ServerMapAnswer) => void = () => undefined;
  r.map = () => new Promise((resolve) => (end = resolve));
  const first = r.list.read(ME);
  await settle();
  const late = end;
  r.map = () => new Promise(() => undefined);
  void r.list.read("01OTHER");
  late({ account: "this", servers: [pinned(S)] });
  await first;
  assert.deepEqual(r.set, []);
});

// ---- The pin call ----

const input = (): ServerPinInput => ({
  server_id: S,
  owner_user_id: "O",
  channel_ids: ["C1"],
  user_id: ME,
});

function pins() {
  const env = {
    calls: 0,
    /** How often every channel was looked at. */
    looked: 0,
    input: input() as ServerPinInput | null,
    servers: [S],
    timers: [] as { fn: () => void; ms: number }[],
    pin: async (_: ServerPinInput): Promise<ServerPinned> => ({
      server_id: S,
      conflicts: [],
    }),
    facts: [] as ServerPinFacts[],
    changed: [] as string[],
    mislabelled: [] as string[],
    log: [] as [PinOutcome, number][],
    pinner: null as unknown as ServerPinner,
  };
  env.pinner = new ServerPinner({
    account: () => env.input?.user_id ?? null,
    input: (id) => {
      env.looked++;
      return (
        env.input && {
          input: { ...env.input, server_id: id },
          mislabelled: env.mislabelled,
        }
      );
    },
    servers: () => env.servers,
    send: (i) => {
      env.calls++;
      return env.pin(i);
    },
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      env.timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      env.timers = env.timers.filter((other) => other !== t);
    },
    facts: (_, f) => env.facts.push(f),
    serverChanged: (id) => env.changed.push(id),
    log: (o, n) => env.log.push([o, n]),
  });
  return env;
}

// Control: remember the refusal and skip the server afterwards, and this
// fails.
test("a store without its account yet: told again once keys were published", async () => {
  const p = pins();
  p.pin = () => Promise.reject({ type: "owner_of_record_unknown" });
  assert.equal(await p.pinner.tell(S), "no_account");
  assert.equal(p.facts.length, 0, "it says nothing of the channels");
  p.pin = async () => ({
    server_id: S,
    conflicts: [{ channel_id: "C1", reason: "other_server" }],
    server_changed: S,
  });
  p.pinner.tellAll();
  await settle();
  assert.equal(p.calls, 2);
  assert.deepEqual([...(p.facts[0]?.conflicts ?? [])], [["C1", "other_server"]]);
  assert.deepEqual(p.changed, [S]);
});

// Control: report the facts of a failed call as "no conflicts", and this
// fails.
test("another owner than the stored one is a conflict; any other failure changes nothing", async () => {
  const p = pins();
  p.pin = () =>
    Promise.reject({ type: "invalid_argument", field: "owner_user_id" });
  assert.equal(await p.pinner.tell(S), "other_owner");
  assert.equal(p.facts[0]?.ownerConflict, true);
  for (const e of [
    { type: "storage" },
    { type: "invalid_argument", field: "server_id" },
    new Error("x"),
  ]) {
    p.pin = () => Promise.reject(e);
    assert.equal(await p.pinner.tell(S), "failed");
  }
  assert.equal(p.facts.length, 1);
});

// Control: hand on native's conflicts alone, and this fails.
test("a mislabelled channel is a conflict, whatever native answers", async () => {
  const p = pins();
  p.mislabelled = ["X"];
  p.pin = async () => ({
    server_id: S,
    conflicts: [{ channel_id: "C1", reason: "ordinary" }],
  });
  await p.pinner.tell(S);
  assert.deepEqual(
    [...(p.facts[0]?.conflicts ?? [])],
    [
      ["C1", "ordinary"],
      ["X", "other_server"],
    ],
  );
  assert.deepEqual(p.log, [["stored", 2]]);
  p.pin = () =>
    Promise.reject({ type: "invalid_argument", field: "owner_user_id" });
  await p.pinner.tell(S);
  assert.deepEqual([...(p.facts[1]?.conflicts ?? [])], [["X", "other_server"]]);
  assert.equal(p.facts[1]?.ownerConflict, true);
});

test("one call per server at a time; asked meanwhile, once more after it", async () => {
  const p = pins();
  const ends: (() => void)[] = [];
  p.pin = () =>
    new Promise((resolve) =>
      ends.push(() => resolve({ server_id: S, conflicts: [] })),
    );
  void p.pinner.tell(S);
  for (let i = 0; i < 5; i++) void p.pinner.tell(S);
  assert.equal(p.calls, 1);
  ends[0]();
  await settle();
  assert.equal(p.calls, 2);
  ends[1]();
  await settle();
  assert.equal(p.calls, 2);
});

/** Runs every timer that waits now, and answers how long each waited. */
async function elapse(p: ReturnType<typeof pins>) {
  const due = p.timers;
  p.timers = [];
  for (const t of due) t.fn();
  await settle();
  return due.map((t) => t.ms);
}

// Control: wait without a timer, keep the slot, or send at once again, and
// this fails.
test("a pin call without an answer has failed after 30 seconds, frees the server, and is made again", async () => {
  const p = pins();
  p.pin = () => new Promise(() => undefined);
  const ended: PinOutcome[] = [];
  void p.pinner.tell(S).then((o) => ended.push(o));
  void p.pinner.tell(S);
  await settle();
  assert.deepEqual(await elapse(p), [SHELL_ANSWER_MS]);
  assert.deepEqual(ended, ["failed"]);
  assert.deepEqual(p.log, [["failed", 0]]);
  assert.equal(p.facts.length, 0);
  assert.equal(p.calls, 1);
  // Longer each time
  assert.deepEqual(await elapse(p), [nativeListRetryMs(1)]);
  assert.equal(p.calls, 2);
  assert.deepEqual(await elapse(p), [SHELL_ANSWER_MS]);
  p.pin = async () => ({ server_id: S, conflicts: [] });
  assert.deepEqual(await elapse(p), [nativeListRetryMs(2)]);
  assert.equal(p.calls, 3);
  assert.equal(p.facts.length, 1);
  assert.equal(p.timers.length, 0);
  void p.pinner.tell(S).then((o) => ended.push(o));
  await settle();
  assert.deepEqual(ended, ["failed", "stored"], "as usual from then on");
  assert.equal(p.calls, 4);
});

// Control: let every server have its own wait, send while the shell is
// silent, or try the same one for ever, and this fails.
test("a silent shell gets one call at a time however many servers wait, and all once it answers", async () => {
  const p = pins();
  p.servers = ["A", "B", "C", "D"];
  const told: string[] = [];
  p.pin = (i) => {
    told.push(i.server_id);
    return new Promise(() => undefined);
  };
  p.pinner.tellAll();
  assert.equal(told.length, 4);
  assert.equal((await elapse(p)).length, 4);
  assert.deepEqual(p.timers.map((t) => t.ms), [nativeListRetryMs(1)]);
  p.pinner.tellAll();
  void p.pinner.tell("E");
  assert.equal(told.length, 4, "nothing more that hangs");
  await elapse(p);
  p.pinner.tellAll();
  assert.deepEqual(told.slice(4), ["A"]);
  await elapse(p);
  assert.deepEqual(p.timers.map((t) => t.ms), [nativeListRetryMs(2)]);
  p.pin = async (i) => {
    told.push(i.server_id);
    return { server_id: i.server_id, conflicts: [] };
  };
  await elapse(p);
  assert.equal(told[5], "B", "each has its turn");
  assert.deepEqual([...new Set(told.slice(5))].sort(), ["A", "B", "C", "D", "E"]);
  assert.equal(p.timers.length, 0);
});

// Control: take every late answer, or none, and this fails.
test("a late pin answer counts unless a newer one was taken or the account changed", async () => {
  const conflict = (id: string): ServerPinned => ({
    server_id: S,
    conflicts: [{ channel_id: id, reason: "ordinary" }],
  });
  const named = (p: ReturnType<typeof pins>) =>
    p.facts.map((f) => [...f.conflicts.keys()]);
  const hung = async () => {
    const p = pins();
    const ends: ((a: ServerPinned) => void)[] = [];
    p.pin = () => new Promise((resolve) => void ends.push(resolve));
    void p.pinner.tell(S);
    await elapse(p);
    return { p, ends };
  };

  const alone = await hung();
  alone.ends[0](conflict("LATE"));
  await settle();
  assert.deepEqual(named(alone.p), [["LATE"]]);
  assert.equal(alone.p.calls, 1, "native knows it: not told again");
  assert.equal(alone.p.timers.length, 0);
  assert.equal(alone.p.looked, 1, "one look at the channels for one call");

  const { p, ends } = await hung();
  await elapse(p);
  ends[1](conflict("NEW"));
  await settle();
  ends[0](conflict("OLD"));
  await settle();
  assert.deepEqual(named(p), [["NEW"]]);

  const other = await hung();
  other.p.input = { ...input(), user_id: "01OTHER" };
  other.ends[0](conflict("LATE"));
  await settle();
  assert.deepEqual(named(other.p), []);
});

// Control: stay silent when nobody can be told, and this fails.
test("after a sign-out the wait for a silent shell ends, and the next account starts anew", async () => {
  const p = pins();
  p.pin = () => new Promise(() => undefined);
  void p.pinner.tell(S);
  await elapse(p);
  p.input = null;
  await elapse(p);
  assert.equal(p.calls, 1);
  assert.equal(p.timers.length, 0);
  p.input = input();
  p.pin = async () => ({ server_id: S, conflicts: [] });
  void p.pinner.tell(S);
  await settle();
  assert.deepEqual([p.calls, p.facts.length], [2, 1]);
});

test("nothing is told while the owner or the account is not known", async () => {
  const p = pins();
  p.input = null;
  assert.equal(await p.pinner.tell(S), "failed");
  assert.equal(p.calls, 0);
  const base = { serverId: S, ownerId: "O", userId: ME, channels: [["b"], ["a", "b"]] };
  assert.deepEqual(serverPinInput(base)?.channel_ids, ["a", "b"]);
  assert.equal(serverPinInput({ ...base, ownerId: null }), null);
  assert.equal(serverPinInput({ ...base, userId: null }), null);
});

// ---- What a list is verified for ----

// Control: name the server before its row is loaded, or `ordinary` while the
// gate is closed, or call an older shell what is only not known yet, and this
// fails.
test("a list is verified for its server, for an ordinary one, for neither, or not yet", () => {
  const base = {
    bits: 7 as number | null,
    serverId: S as string | null,
    pinned: true,
    gate: "open" as "open" | "checking",
    rowLoaded: true,
    wireProtected: true,
  };
  const ordinary = { ...base, pinned: false, wireProtected: false };
  assert.deepEqual(seatListServerFor(base), { serverId: S });
  assert.deepEqual(seatListServerFor({ ...base, gate: "checking" }), {
    serverId: S,
  });
  assert.deepEqual(seatListServerFor(ordinary), { ordinary: true });
  for (const neither of [
    { ...base, bits: 6 },
    { ...ordinary, bits: 0 },
    { ...base, bits: 0, rowLoaded: false },
  ]) {
    assert.equal(seatListServerFor(neither), null, JSON.stringify(neither));
  }
  for (const later of [
    { ...base, bits: null },
    { ...ordinary, bits: null },
    { ...base, rowLoaded: false },
    { ...ordinary, rowLoaded: false },
    { ...base, serverId: null },
    { ...ordinary, gate: "checking" as const },
    { ...ordinary, wireProtected: true },
  ]) {
    assert.equal(seatListServerFor(later), "not_yet", JSON.stringify(later));
  }
});
