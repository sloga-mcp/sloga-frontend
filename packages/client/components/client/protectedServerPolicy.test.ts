// Spec for the small decisions about Protected servers, run with Node's
// built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedServerPolicy.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type ForcedLeaves,
  type OwnerConfirmInput,
  CLAIM_WINDOW_MS,
  CLAIMS_PER_PERSON,
  CLAIMS_PER_TARGET,
  CLAIMS_PER_WINDOW,
  ClaimBudget,
  FORCED_LEAVE_CLEAR_MS,
  FORCED_LEAVE_STOP_MS,
  OWNER_CONFIRM_AFTER_MS,
  RequestPacer,
  authorityLeftOut,
  batchRefusal,
  changedSeats,
  channelServer,
  safetyCodesCompared,
  forcedLeave,
  forcedLeaveJoined,
  forcedLeaveRetry,
  nativeErrorIn,
  ownerConfirmHold,
  ownerConfirmUnchecked,
  parseForcedLeaves,
  rejoinStep,
  repairRefusal,
  seatsLeftOut,
  snapshotWork,
} from "./protectedServerPolicy.ts";
import type {
  ServerSnapshot,
  SnapshotChannel,
} from "./protectedServerTypes.ts";
import type { TextChannelState } from "./protectedTextTypes.ts";

const S = "01SERVER";
const MIN = 60_000;

test("a native error is found bare and inside a flow failure, and nowhere else", () => {
  const e = { type: "busy" };
  assert.equal(nativeErrorIn(e), e);
  assert.equal(nativeErrorIn({ source: "native", error: e }), e);
  assert.equal(nativeErrorIn({ source: "server", type: "busy" }), null);
  assert.equal(nativeErrorIn("busy"), null);
  assert.equal(nativeErrorIn(null), null);
});

// ---- Forced leaves ----

// Control: make the last wait repeat for ever, and this fails.
test("each forced leave waits longer, and the fourth within the hour stops", () => {
  let l: ForcedLeaves | null = null;
  let now = 0;
  const steps: string[] = [];
  for (let i = 0; i < 5; i++) {
    l = forcedLeave(l, now);
    const step = rejoinStep(l, now);
    steps.push(step.kind === "wait" ? `wait ${step.atMs - now}` : step.kind);
    now += 10 * MIN;
    if (step.kind !== "stopped") l = forcedLeaveJoined(l, now);
  }
  assert.deepEqual(steps, [
    "join",
    "wait 60000",
    "wait 300000",
    "stopped",
    "stopped",
  ]);
  // It says so for an hour, then one more try; the next leave stops again
  assert.ok(l);
  const at = l.untilMs;
  assert.equal(rejoinStep(l, at - 1).kind, "stopped");
  assert.equal(rejoinStep(l, at).kind, "join");
  const next = forcedLeave(forcedLeaveJoined(l, at), at + 1);
  assert.deepEqual(rejoinStep(next, at + 1), {
    kind: "stopped",
    atMs: at + 1 + FORCED_LEAVE_STOP_MS,
  });
});

// Control: clear the count at the join instead of an hour later, and this
// fails.
test("an hour in the group clears the count; less does not", () => {
  const twice = forcedLeave(forcedLeave(null, 0), 0);
  const back = forcedLeaveJoined(twice, 1_000);
  assert.equal(forcedLeave(back, 1_000 + FORCED_LEAVE_CLEAR_MS - 1).count, 3);
  assert.equal(forcedLeave(back, 1_000 + FORCED_LEAVE_CLEAR_MS).count, 1);
  // Out of the group is no stay
  assert.equal(forcedLeave(twice, 10 * FORCED_LEAVE_CLEAR_MS).count, 3);
});

// Control: have Retry reset the count, and this fails.
test("Retry allows one more join and forgives nothing", () => {
  let l = forcedLeave(null, 0);
  for (let i = 0; i < 3; i++) l = forcedLeave(l, 0);
  assert.equal(rejoinStep(l, 0).kind, "stopped");
  const retried = forcedLeaveRetry(l, 5);
  assert.equal(rejoinStep(retried, 5).kind, "join");
  assert.equal(rejoinStep(forcedLeave(retried, 6), 6).kind, "stopped");
});

test("the kept count survives a restart; what is no count is none", () => {
  const l = forcedLeave(forcedLeave(null, 5), 10);
  assert.deepEqual(parseForcedLeaves(JSON.stringify(l)), l);
  for (const raw of [
    null,
    "",
    "7",
    "{}",
    '{"count":0,"untilMs":1,"joinedAtMs":null}',
    '{"count":2,"untilMs":"x","joinedAtMs":null}',
    '{"count":4,"untilMs":null,"joinedAtMs":null}',
  ]) {
    assert.equal(parseForcedLeaves(raw), null, String(raw));
  }
  // A clock set back does not hold the person out for longer than any wait
  assert.equal(
    rejoinStep({ count: 2, untilMs: 10 * MIN, joinedAtMs: null }, 0).kind,
    "join",
  );
});

// ---- The pace of claims ----

// Control: count a fixed window instead of a sliding one, and this fails.
test("no 10 seconds, wherever they start, hold more than 80 claims", () => {
  const pacer = new RequestPacer();
  const at: number[] = [];
  let now = 0;
  for (let i = 0; i < 500; i++) {
    at.push(now + pacer.take(now));
    if (i % 7 === 0) now += 900;
  }
  for (const start of at) {
    const inside = at.filter((t) => t >= start && t < start + CLAIM_WINDOW_MS);
    assert.ok(inside.length <= CLAIMS_PER_WINDOW, `${inside.length}`);
  }
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in order");
});

// Control: forget the bookings when the first of them is more than a window
// ahead, and this fails: the 241st goes out beside the first.
test("240 at once: no 10 seconds hold more than 80, whatever comes after them", () => {
  const pacer = new RequestPacer();
  const at: number[] = [];
  for (let i = 0; i < 240; i++) at.push(pacer.take(1_000));
  for (let i = 0; i < 40; i++) at.push(100 + pacer.take(1_100));
  for (const start of at) {
    const inside = at.filter((t) => t >= start && t < start + CLAIM_WINDOW_MS);
    assert.ok(inside.length <= CLAIMS_PER_WINDOW, `${inside.length}`);
  }
});

// Control: count per device only, and this fails.
test("a device's and a person's claims are counted for a minute", () => {
  const b = new ClaimBudget();
  const t = (user_id: string, device_id = "D") => ({ user_id, device_id });
  for (let i = 0; i < CLAIMS_PER_TARGET; i++) {
    assert.equal(b.take("G", t("U"), i), true);
  }
  assert.equal(b.take("G", t("U"), 10), false);
  assert.equal(b.take("G", t("U", "E"), 10), true, "its other device");
  assert.equal(b.take("H", t("U"), 10), true, "in another group");
  assert.equal(b.take("G", t("V"), 10), true, "someone else");
  assert.equal(b.take("G", t("U"), 59_999), false);
  assert.equal(b.take("G", t("U"), 60_000), true, "the first is over");
  const p = new ClaimBudget();
  let taken = 0;
  for (let i = 0; i < 100; i++) if (p.take(`G${i}`, t("U"), 5)) taken++;
  assert.equal(taken, CLAIMS_PER_PERSON);
  // A clock set back frees them: the server has the last word
  assert.equal(p.take("G", t("U"), 0), true);
});

test("the first claims do not wait, and a clock set back adds nothing to a wait", () => {
  const pacer = new RequestPacer(2, 1_000);
  assert.equal(pacer.take(50_000), 0);
  assert.equal(pacer.take(50_000), 0);
  assert.ok(pacer.take(50_000) >= 1_000);
  // What was booked still counts, from the new time on
  assert.equal(pacer.take(10), 1_001);
  assert.equal(pacer.take(3_000), 0);
});

// ---- What a snapshot gives to do ----

const channel = (over: Partial<SnapshotChannel> = {}): SnapshotChannel => ({
  channel_id: "C",
  group_id: "G",
  generation: 0,
  epoch: 5,
  list_version: 2,
  self_seated: true,
  pending_removals: [],
  pending_device_removals: [],
  signer_lost: null,
  join_requests: [],
  ...over,
});

const native = (over: Record<string, unknown> = {}) =>
  ({
    state: "active",
    group_id: "G",
    epoch: 5,
    seat_list: { version: 2 },
    server_bound: S,
    ...over,
  }) as unknown as TextChannelState;

const snap = (
  channels: Record<string, SnapshotChannel>,
  unreadable: string[] = [],
): ServerSnapshot => ({
  server_id: S,
  mode: "protected",
  state: "active",
  unknown_state: false,
  slot_cap: 25,
  slots_used: 1,
  device_cap: 2,
  self_seated: true,
  channels: new Map(Object.entries(channels)),
  unreadable: new Set(unreadable),
  conflicts: new Map(),
  fetchedAt: 0,
  outdated: false,
});

// Control: skip `owesWork`, and this fails (a request in a channel that was
// never opened is then served by nobody).
test("work: what this device is behind on or can serve, the open one first", () => {
  const s = snap(
    {
      same: channel(),
      behind: channel({ epoch: 6 }),
      newList: channel({ list_version: 3 }),
      moved: channel({ group_id: "G2" }),
      never: channel(),
      notMine: channel({ self_seated: false, epoch: 9 }),
      asks: channel({
        join_requests: [{ user_id: "U", device_id: "D" }] as never,
      }),
      leaves: channel({ pending_removals: [{ user_id: "U", created_at: "" }] }),
      dark: channel({ epoch: 9 }),
      open: channel({ epoch: 6 }),
    },
    ["dark"],
  );
  const work = snapshotWork(s, (id) =>
    id === "never" ? null : { native: native(), open: id === "open" },
  );
  assert.deepEqual(work, [
    "open",
    "behind",
    "newList",
    "moved",
    "never",
    "asks",
    "leaves",
  ]);
});

// ---- Batches ----

// Control: drop the `removed` line of `seatsLeftOut`, and this fails.
test("a channel signed by a removed owner device needs its repair first, removals included", () => {
  assert.equal(seatsLeftOut(native(), S), null);
  assert.equal(seatsLeftOut(native({ owner_signer: "removed" }), S), "needs_repair");
  // The repair itself is let through
  assert.equal(authorityLeftOut(native({ owner_signer: "removed" }), S), null);
});

test("a channel that is not this server's, or not known, takes no part", () => {
  assert.equal(seatsLeftOut(null, S), "cant_check");
  assert.equal(seatsLeftOut(native({ seat_list: null }), S), "cant_check");
  assert.equal(seatsLeftOut(native({ server_bound: "other" }), S), "not_bound");
  assert.equal(seatsLeftOut(native({ server_bound: undefined }), S), "not_bound");
  assert.equal(seatsLeftOut(native({ recovery_pending: true }), S), "recovery_pending");
});

test("a refusal leaves out the channel it names, splits, or ends the batch", () => {
  const e = (error: Record<string, unknown>) => batchRefusal(error);
  assert.deepEqual(e({ type: "server_owner_mismatch", channel_id: "C", removed: true }), {
    kind: "leave_out",
    channelId: "C",
    why: "needs_repair",
  });
  assert.deepEqual(e({ type: "signer_leaf_missing", channel_id: "C" }), {
    kind: "leave_out",
    channelId: "C",
    why: "no_place",
  });
  // Control: leave it to the table, and it reads "cant_check"
  const list = { type: "seat_list_invalid", channel_id: "C" };
  assert.deepEqual(e({ ...list, reason: "too_many_seats" }), {
    kind: "leave_out",
    channelId: "C",
    why: "too_many_seats",
  });
  assert.deepEqual(e({ ...list, reason: "malformed" }), {
    kind: "leave_out",
    channelId: "C",
    why: "cant_check",
  });
  // Control: leave this one to the table too, and it reads "not_caught_up"
  const behind = (have: number, need: number) =>
    e({ type: "seat_list_behind", channel_id: "C", have, need });
  const out = (why: string) => ({ kind: "leave_out", channelId: "C", why });
  assert.deepEqual(behind(2, 2), out("moved"));
  assert.deepEqual(behind(3, 2), out("moved"));
  assert.deepEqual(behind(1, 2), out("not_caught_up"));
  assert.equal(e({ type: "invalid_argument", field: "changes" }).kind, "split");
  for (const stop of [
    { type: "declined" },
    { type: "busy" },
    { type: "invalid_argument", field: "owner_devices" },
    // Named a channel, for a reason this app does not know
    { type: "something_new", channel_id: "C" },
    { type: "toString", channel_id: "C" },
  ]) {
    assert.equal(e(stop).kind, "stop", JSON.stringify(stop));
  }
  assert.equal(batchRefusal(new Error("x")).kind, "stop");
});

// Control: answer `why` for every channel, and this fails.
test("where the repair can't be signed either, recovery is what is left", () => {
  const notOwner = { type: "not_owner", channel_id: "C" };
  const oldFormat = {
    type: "seat_list_invalid",
    channel_id: "C",
    reason: "authority_invalid",
  };
  assert.equal(repairRefusal(notOwner, "not_named", true), "needs_recovery");
  assert.equal(repairRefusal(oldFormat, "cant_check", true), "needs_recovery");
  // Only there: elsewhere the held list is in order
  assert.equal(repairRefusal(notOwner, "not_named", false), "not_named");
  assert.equal(repairRefusal(oldFormat, "cant_check", false), "cant_check");
  assert.equal(
    repairRefusal({ type: "seat_list_behind" }, "not_caught_up", true),
    "not_caught_up",
  );
});

test("a change of seats that changes nothing is none", () => {
  assert.equal(changedSeats(["a", "b"], { add: ["a"], remove: ["x"] }), null);
  assert.deepEqual(changedSeats(["a", "b"], { add: ["c", "c"], remove: ["b"] }), [
    "a",
    "c",
  ]);
  // Taken off wins over put on
  assert.deepEqual(changedSeats(["a"], { add: ["b"], remove: ["b"] }), null);
});

// ---- The confirmation for a server ----

const confirm = (over: Partial<OwnerConfirmInput> = {}): OwnerConfirmInput => ({
  snapshot: snap({ C1: channel(), C2: channel() }),
  fresh: true,
  unknown: [{ channelId: "C1", sinceMs: 0, removed: false, held: true }],
  caughtUp: () => true,
  ...over,
});

// Control: offer it at once (drop the time), or while others are behind, and
// this fails.
test("an owner device is offered for confirmation only when nothing else can explain it", () => {
  const late = OWNER_CONFIRM_AFTER_MS;
  assert.equal(ownerConfirmHold(confirm(), late), null);
  assert.equal(ownerConfirmHold(confirm(), late - 1), "too_early");
  // A clock that went backwards proves no ten minutes
  assert.equal(ownerConfirmHold(confirm(), -5), "too_early");
  assert.equal(
    ownerConfirmHold(confirm({ caughtUp: (id) => id !== "C2" }), late),
    "others_behind",
  );
  assert.equal(ownerConfirmHold(confirm({ fresh: false }), late), "not_known");
  assert.equal(
    ownerConfirmHold(confirm({ snapshot: undefined }), late),
    "not_known",
  );
  assert.equal(
    ownerConfirmHold(
      confirm({ snapshot: snap({ C1: channel() }, ["C7"]) }),
      late,
    ),
    "not_known",
  );
  const pending = (c: Partial<SnapshotChannel>) =>
    ownerConfirmHold(confirm({ snapshot: snap({ C1: channel(c) }) }), late);
  assert.equal(
    pending({
      pending_device_removals: [{ user_id: "O", device_id: "D", created_at: "" }],
    }),
    "removal_pending",
  );
  assert.equal(
    pending({
      signer_lost: { user_id: "O", device_id: "D", cause: "device_revoked", at: "" },
    }),
    "removal_pending",
  );
  // Not told is not "none"
  assert.equal(pending({ pending_device_removals: null }), "not_known");
});

// Control: let an unreadable channel hold it back for good, or let it go at
// once, and this fails.
test("a channel that stays unreadable stops holding the confirmation back, and is named", () => {
  const late = 2 * OWNER_CONFIRM_AFTER_MS;
  const since = late - OWNER_CONFIRM_AFTER_MS;
  const one = (at: number, over: Partial<OwnerConfirmInput> = {}) =>
    confirm({
      snapshot: snap({ C1: channel(), C2: channel() }, ["C7"]),
      unreadableSince: new Map([["C7", at]]),
      ...over,
    });
  assert.equal(ownerConfirmHold(one(since + 1), late), "not_known");
  assert.deepEqual(ownerConfirmUnchecked(one(since + 1), late), []);
  assert.equal(ownerConfirmHold(one(since), late), null);
  assert.deepEqual(ownerConfirmUnchecked(one(since), late), ["C7"]);
  // The others count as before
  assert.equal(
    ownerConfirmHold(one(since, { caughtUp: (id) => id !== "C2" }), late),
    "others_behind",
  );
  // One that is asked about and can't be read is nothing to judge by
  const c7 = { channelId: "C7", sinceMs: 0, removed: false, held: true };
  assert.equal(ownerConfirmHold(one(since, { unknown: [c7] }), late), "not_known");
  assert.equal(
    ownerConfirmHold(one(since, { unknown: [...confirm().unknown, c7] }), late),
    null,
  );
});

// ---- Whom safety codes were compared with ----

// Control: let one compared device stand for all, or count a person without a
// device as compared, and this fails.
test("a person counts as compared only with every device in every channel", () => {
  const at = (...m: [string, string, boolean][]) => ({
    members: m.map(([user_id, device_id, user_verified]) => ({
      user_id,
      device_id,
      user_verified,
      on_signed_list: true,
      removed_locally: false,
    })),
  });
  const of = (...channels: Parameters<typeof safetyCodesCompared>[0][]) =>
    safetyCodesCompared(channels.flatMap((c) => [...c]), "A");
  const good = at(["A", "1", true], ["B", "1", false]);
  assert.equal(of([good, null, undefined]), "compared");
  assert.equal(of([at(["A", "1", true], ["A", "2", false])]), "not_compared");
  assert.equal(of([good, at(["A", "3", false])]), "not_compared");
  assert.equal(of([at(["B", "1", true])]), "unknown");
  assert.equal(of([]), "unknown");
});

// ---- Whose a channel is ----

// Control: go by the channel's object, or by the memory alone, and this
// fails.
test("a channel counts as the Protected server's that remembers or lists it; two claims are a conflict", () => {
  const of = (
    named: string | null,
    remembered: string | null = null,
    listed: string[] = [],
    pinned: string[] = ["P", "Q"],
    unnamed = false,
  ) => {
    const r = channelServer({
      named,
      unnamed,
      remembered,
      listed,
      pinned: (id) => pinned.includes(id),
    });
    return [r.serverId, r.conflict];
  };
  assert.deepEqual(of("P", "P", ["P"]), ["P", false]);
  assert.deepEqual(of("P"), ["P", false]);
  assert.deepEqual(of(null, null, ["P"]), ["P", false], "not loaded");
  // Held under one and remembered under the other: the Protected one, and a
  // conflict where that is the one remembered: its object said so once
  assert.deepEqual(of("O", "P"), ["P", true]);
  assert.deepEqual(of("P", "O"), ["P", false]);
  assert.deepEqual(of("P", "Q"), ["Q", true]);
  // Its server's own word against the object's
  assert.deepEqual(of("O", null, ["P"]), ["P", true]);
  assert.deepEqual(of("Q", null, ["P"]), ["P", true]);
  assert.deepEqual(of(null, null, ["P", "Q"]), ["P", true]);
  // A private chat, say, is no server's: also a conflict
  assert.deepEqual(of(null, null, ["P"], undefined, true), ["P", true]);
  assert.deepEqual(of(null, null, ["R"], undefined, true), [null, false]);
  // Nothing of it is a Protected server's: as before
  assert.deepEqual(of("O", "R", ["O", "R"], []), ["R", false]);
  assert.deepEqual(of("O", null, ["R"], []), ["O", false]);
  assert.deepEqual(of(null), [null, false]);
});

test("a removed owner device is offered again only where its list is held", () => {
  const late = OWNER_CONFIRM_AFTER_MS;
  const u = (held: boolean) => [
    { channelId: "C1", sinceMs: 0, removed: true, held },
  ];
  assert.equal(ownerConfirmHold(confirm({ unknown: u(false) }), late), "removed");
  assert.equal(ownerConfirmHold(confirm({ unknown: u(true) }), late), null);
  assert.equal(ownerConfirmHold(confirm({ unknown: [] }), late), "removed");
});
