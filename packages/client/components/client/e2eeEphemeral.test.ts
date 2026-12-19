// Spec for the pure half of timed and deletable encrypted messages. Run from
// packages/client:
//   node --conditions=browser --test components/client/e2eeEphemeral.test.ts
// Declared test count: 27. `E2EE_EPH_TS` points it at another copy of the
// module (the known-bad controls).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./e2eeEphemeral.ts";
import type { SchedulerPorts, SweepAnswer } from "./e2eeEphemeral.ts";

const m = (await import(
  process.env.E2EE_EPH_TS
    ? pathToFileURL(process.env.E2EE_EPH_TS).href
    : "./e2eeEphemeral.ts"
)) as typeof Module;

const MID = "01JZZZZZZZZZZZZZZZZZZZZZZZ";

// ---- Options ----------------------------------------------------------------

test("newMid has the shape the core takes, and is new each time", () => {
  const a = m.newMid();
  assert.ok(m.isMid(a), a);
  assert.notEqual(a, m.newMid());
  for (const bad of ["", MID.toLowerCase(), `${MID}A`, MID.slice(1), 7, null]) {
    assert.equal(m.isMid(bad), false, String(bad));
  }
  // The letters Crockford leaves out
  for (const c of "ILOU") assert.equal(m.isMid(c + MID.slice(1)), false, c);
});

test("options ride on the data object and never reach what is sent plain", () => {
  const data: Record<string, unknown> = { content: "hi", replies: [] };
  m.attachE2EESendOptions(data, { mid: MID, ttlS: 60 });
  assert.deepEqual(m.readE2EESendOptions(data), { mid: MID, ttlS: 60 });
  // What Channel.sendMessage does for the plain route
  const { e2eeAttachments: _, ...plain } = data;
  assert.equal(m.readE2EESendOptions(plain), "none");
  assert.equal(JSON.stringify(data), '{"content":"hi","replies":[]}');
  assert.deepEqual(Object.keys(data), ["content", "replies"]);
  assert.deepEqual(Object.getOwnPropertySymbols(plain), []);
});

test("options: nothing attached is none, anything unusable is invalid", () => {
  assert.equal(m.readE2EESendOptions({}), "none");
  assert.equal(m.readE2EESendOptions(undefined), "none");
  for (const bad of [
    { mid: "x" },
    { mid: MID, ttlS: 4 },
    { mid: MID, ttlS: 3601 },
    { mid: MID, ttlS: 5.5 },
    { mid: MID, ttlS: "60" },
    { mid: MID, ttlS: null },
    { mid: MID, ttlS: NaN },
    { ttlS: 60 },
  ]) {
    const data = m.attachE2EESendOptions({}, bad as never);
    assert.equal(m.readE2EESendOptions(data), "invalid", JSON.stringify(bad));
  }
  for (const ttlS of [5, 3600]) {
    const data = m.attachE2EESendOptions({}, { mid: MID, ttlS });
    assert.deepEqual(m.readE2EESendOptions(data), { mid: MID, ttlS });
  }
});

test("the native options always carry both keys", () => {
  assert.equal(
    JSON.stringify(m.nativeSendOptions({ mid: MID })),
    `{"mid":"${MID}","eph":null}`,
  );
  assert.equal(
    JSON.stringify(m.nativeSendOptions({ mid: MID, ttlS: 30 })),
    `{"mid":"${MID}","eph":{"ttl_s":30}}`,
  );
});

// ---- Unknown commands ---------------------------------------------------------

test("every shell's unknown-command answer is recognised", () => {
  for (const e of [
    "Command e2ee_sweep not found",
    "e2ee_sweep not allowed. Command not found",
    "Command e2ee_sweep not allowed by ACL",
    { type: "invalid_argument", field: "command" },
    { type: "invalid_argument", field: "name" },
    { code: "UNIMPLEMENTED", message: "x" },
    new TypeError("e2ee.e2eeSweep is not a function"),
    new Error(
      "Error invoking remote method 'e2ee': TypeError: f is not a function",
    ),
  ]) {
    assert.equal(m.isUnknownCommand("e2ee_sweep", e), true, String(e));
  }
});

test("a real answer is never an unknown command", () => {
  for (const e of [
    { type: "protector_locked" },
    { type: "not_enabled" },
    { type: "invalid_argument", field: "options" },
    { type: "invalid_argument", field: "mids" },
    "invalid args `options` for command `e2ee_encrypt_with`",
    "window not found",
    new TypeError("Failed to fetch"),
    new Error("timeout"),
    null,
    undefined,
    7,
  ]) {
    assert.equal(m.isUnknownCommand("e2ee_sweep", e), false, String(e));
  }
});

test("refusals: every permanent answer of the new commands has a reason", () => {
  const of = (e: unknown) => m.sendRefusalOf("e2ee_encrypt_with", e);
  const arg = (field: string) => of({ type: "invalid_argument", field });
  assert.equal(of("Command e2ee_encrypt_with not found"), "shell_lacks");
  assert.equal(of("any plain string"), "rejected");
  assert.equal(of({ type: "peer_lacks_capability" }), "peer_lacks");
  assert.equal(arg("mid_deleted"), "mid_deleted");
  assert.equal(arg("mid_expired"), "mid_expired");
  assert.equal(arg("mid"), "mid_conflict");
  assert.equal(arg("attachment_ids"), "attachments_changed");
  assert.equal(arg("ttl_s"), "ttl_changed");
  assert.equal(arg("eph"), "not_encrypted_dm");
  assert.equal(arg("options"), "invalid_options");
  assert.equal(arg("something_new"), "rejected");
  assert.equal(of({ type: "storage" }), null);
  assert.equal(of(new Error("offline")), null);
});

test("refusals: a bundle or a pending downgrade is no refusal; a gone file is a gone message", () => {
  const of = (e: unknown) => m.sendRefusalOf("e2ee_encrypt_with", e);
  const arg = (field: string) => of({ type: "invalid_argument", field });
  // About the moment, not the message: an ordinary failure a retry may fix
  for (const field of [
    "peer_bundle",
    "peer_bundle.user_id",
    "self_bundle",
    "self_bundle.user_id",
    "bundles",
    "downgrade_pending",
  ]) {
    assert.equal(arg(field), null, field);
  }
  // Only those names: a look-alike is still refused for good
  assert.equal(arg("peer_bundles_extra"), "rejected");
  assert.equal(arg("bundle"), "rejected");
  // The files of a timed message that ran out or was deleted
  const gone = (state: unknown) =>
    of({ type: "attachment_unavailable", state });
  assert.equal(gone("message_expired"), "mid_expired");
  assert.equal(gone("message_deleted"), "mid_deleted");
  for (const state of ["view_once", "pending", "expired", "toString", 7]) {
    assert.equal(gone(state), null, String(state));
  }
  assert.equal(
    m.sendRefusalOf("e2ee_encrypt_group_with", {
      type: "attachment_unavailable",
      state: "message_deleted",
    }),
    "mid_deleted",
  );
});

test("refusals: a large file a device cannot receive is its own reason, never peer_lacks", () => {
  const lacking = {
    type: "recipients_lack_large_files",
    peer_device_ids: ["PD"],
    own_device_ids: ["SD2"],
  };
  for (const command of ["e2ee_encrypt_with", "e2ee_encrypt_group_with"]) {
    assert.equal(
      m.sendRefusalOf(command, lacking),
      "recipients_lack_large_files",
      command,
    );
  }
  // The timer refusal keeps its own reason
  assert.equal(
    m.sendRefusalOf("e2ee_encrypt_with", { type: "peer_lacks_capability" }),
    "peer_lacks",
  );
});

test("timed: no file above 90 MB rides a timed message; untimed, any size", () => {
  assert.equal(m.timedFileRefusal(60, []), null);
  assert.equal(m.timedFileRefusal(60, [1, 90_000_000]), null);
  assert.equal(m.timedFileRefusal(60, [1, 90_000_001]), "timed_file_too_large");
  assert.equal(
    m.timedFileRefusal(5, [256_000_000_000]),
    "timed_file_too_large",
  );
  // A size that is not one is refused, never let through
  for (const bad of [NaN, -1, Infinity]) {
    assert.equal(
      m.timedFileRefusal(60, [bad]),
      "timed_file_too_large",
      `${bad}`,
    );
  }
  // No timer: the size is not this check's business
  assert.equal(m.timedFileRefusal(undefined, [256_000_000_000]), null);
});

test("one device of several: named by the refusal, and more than one active", () => {
  const state = (...statuses: string[]) => ({
    devices: statuses.map((status, i) => ({ device_id: `D${i}`, status })),
  });
  assert.equal(m.activeDevicesIn(state("active", "active", "revoked")), 2);
  assert.equal(m.activeDevicesIn(state()), 0);
  assert.equal(m.activeDevicesIn(null), undefined);
  assert.equal(m.activeDevicesIn({ devices: "x" }), undefined);
  // One of two: say "one of their devices"
  assert.equal(m.oneDeviceLacks(["D1"], 2), true);
  // Their only device, two named, none named, count not known: general words
  assert.equal(m.oneDeviceLacks(["D1"], 1), false);
  assert.equal(m.oneDeviceLacks(["D1", "D2"], 3), false);
  assert.equal(m.oneDeviceLacks([], 3), false);
  assert.equal(m.oneDeviceLacks(undefined, 3), false);
  assert.equal(m.oneDeviceLacks(["D1"], undefined), false);
});

test("a refusal is stored by its reason and read back by it", () => {
  assert.equal(m.refusedSendError("peer_lacks"), "E2EESendRefused:peer_lacks");
  assert.equal(m.refusedReasonOf("E2EESendRefused:shell_lacks"), "shell_lacks");
  assert.equal(m.refusedReasonOf(m.refusedSendError("rejected")), "rejected");
  for (const other of [
    undefined,
    "",
    "Unknown error",
    "This person's app can't receive disappearing messages yet. Nothing was sent.",
    "EncryptionRequired:recipient",
  ]) {
    assert.equal(m.refusedReasonOf(other), undefined, String(other));
  }
});

// ---- The scheduler --------------------------------------------------------------

class Clock {
  now = 1_000_000;
  mono = 0;
  timers = new Map<number, { at: number; fn: () => void; ms: number }>();
  next = 1;
  waits: number[] = [];
  sweeps: number[] = [];
  answers: SweepAnswer[] = [];
  before: number[] = [];
  expired: string[][] = [];
  hold: (() => void) | null = null;
  holding = false;

  ports: SchedulerPorts = {
    now: () => this.now,
    setTimer: (fn, ms) => {
      this.waits.push(ms);
      const id = this.next++;
      this.timers.set(id, { at: this.mono + ms, fn, ms });
      return id;
    },
    clearTimer: (h) => void this.timers.delete(h as number),
    sweep: async () => {
      this.sweeps.push(this.now);
      if (this.holding) await new Promise<void>((r) => (this.hold = r));
      return this.answers.shift() ?? { kind: "ok", nextDeadlineMs: null };
    },
    beforeSweep: (now) => void this.before.push(now),
    expired: (ids) => void this.expired.push(ids),
  };

  /** Advance the monotonic clock (and the wall clock by `wall`). */
  async advance(ms: number, wall = ms): Promise<void> {
    const end = this.mono + ms;
    const ratio = ms ? wall / ms : 1;
    for (let i = 0; i < 1000; i++) {
      const due = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!due || due[1].at > end) break;
      this.timers.delete(due[0]);
      this.now += (due[1].at - this.mono) * ratio;
      this.mono = due[1].at;
      due[1].fn();
      await settle();
    }
    this.now += (end - this.mono) * ratio;
    this.mono = end;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test("a burst of requests is one sweep", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  for (let i = 0; i < 50; i++) s.request();
  await c.advance(m.SWEEP_COALESCE_MS - 1);
  assert.equal(c.sweeps.length, 0);
  for (let i = 0; i < 50; i++) s.request();
  await c.advance(1);
  assert.equal(c.sweeps.length, 1);
  await c.advance(60_000);
  assert.equal(c.sweeps.length, 1, "nothing to wait for: no timer");
  assert.equal(c.timers.size, 0);
});

test("a request during a sweep makes exactly one more", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  c.holding = true;
  s.request();
  await c.advance(m.SWEEP_COALESCE_MS);
  for (let i = 0; i < 10; i++) s.request();
  c.holding = false;
  c.hold?.();
  await settle();
  await c.advance(1_000);
  assert.equal(c.sweeps.length, 2);
});

test("the timer is the earliest of the core's deadline and every row seen", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  c.answers.push({ kind: "ok", nextDeadlineMs: c.now + 60_000 });
  await s.runNow();
  s.note("a", c.now + 30_000);
  s.note("b", c.now + 90_000);
  await c.advance(29_999);
  assert.equal(c.sweeps.length, 1);
  await c.advance(2);
  assert.equal(c.sweeps.length, 2, "row a");
  assert.deepEqual(c.expired, [["a"]]);
});

test("a deadline that is past, or repeats, waits the floor and backs off", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  const past = c.now - 5_000;
  c.answers = Array.from({ length: 40 }, () => ({
    kind: "ok" as const,
    nextDeadlineMs: past,
  }));
  await s.runNow();
  await c.advance(60_000);
  assert.ok(Math.min(...c.waits) >= m.SWEEP_FLOOR_MS, `${c.waits}`);
  assert.ok(c.sweeps.length <= 8, `${c.sweeps.length} sweeps in a minute`);
  assert.ok(Math.max(...c.waits) <= m.SWEEP_FLOOR_MAX_MS);
});

test("a far deadline never overflows setTimeout: it is walked up to", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  s.note("far", c.now + 2 ** 33);
  assert.deepEqual(c.waits, [m.SWEEP_MAX_WAIT_MS]);
  assert.ok(m.SWEEP_MAX_WAIT_MS < 2 ** 31 - 1);
  for (const bad of [NaN, Infinity, -1, 0]) s.note("bad", bad);
  await c.advance(m.SWEEP_MAX_WAIT_MS);
  assert.equal(c.sweeps.length, 1);
  assert.equal(c.timers.size, 1, "armed again");
});

test("a failed sweep is tried again, later and later, and still expires rows", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  s.note("a", c.now + 1_000);
  c.answers = [{ kind: "failed" }, { kind: "failed" }, { kind: "failed" }];
  await c.advance(1_000);
  assert.equal(c.sweeps.length, 1);
  await c.advance(m.SWEEP_RETRY_MS);
  assert.equal(c.sweeps.length, 2);
  await c.advance(2 * m.SWEEP_RETRY_MS);
  assert.equal(c.sweeps.length, 3);
  assert.deepEqual(c.expired, [], "nothing expires on a failure");
  await c.advance(4 * m.SWEEP_RETRY_MS);
  assert.deepEqual(c.expired, [["a"]]);
});

test("a rejecting sweep is a failed one", async () => {
  const c = new Clock();
  c.ports.sweep = async () => {
    c.sweeps.push(c.now);
    throw new Error("x");
  };
  const s = new m.ExpiryScheduler(c.ports);
  await s.runNow();
  await c.advance(m.SWEEP_RETRY_MS);
  assert.equal(c.sweeps.length, 2);
});

test("a backward clock step still sweeps on time; a forward one at the resync", async () => {
  const back = new Clock();
  const s = new m.ExpiryScheduler(back.ports);
  s.note("a", back.now + 10_000);
  back.now -= 3_600_000;
  await back.advance(10_000);
  assert.equal(back.sweeps.length, 1, "the wait is monotonic, then it asks");

  const fwd = new Clock();
  const f = new m.ExpiryScheduler(fwd.ports);
  fwd.answers.push({ kind: "ok", nextDeadlineMs: fwd.now + 600_000 });
  await f.runNow();
  fwd.now += 3_600_000;
  f.resync();
  await fwd.advance(m.SWEEP_COALESCE_MS);
  assert.equal(fwd.sweeps.length, 2);
});

test("a missing command, or stop, ends every timer for good", async () => {
  for (const end of ["missing", "stop"] as const) {
    const c = new Clock();
    const s = new m.ExpiryScheduler(c.ports);
    s.note("a", c.now + 5_000);
    if (end === "stop") s.stop();
    else {
      c.answers.push({ kind: "missing" });
      await s.runNow();
    }
    const before = c.sweeps.length;
    s.note("b", c.now + 1_000);
    s.request();
    s.resync();
    s.ensureAttempted();
    await s.runNow();
    await c.advance(3_600_000);
    assert.equal(c.sweeps.length, before, end);
    assert.equal(c.timers.size, 0, end);
  }
});

test("a skipped sweep counts as never asked", async () => {
  const c = new Clock();
  const s = new m.ExpiryScheduler(c.ports);
  c.answers.push({ kind: "skipped" });
  await s.runNow();
  s.ensureAttempted();
  await c.advance(m.SWEEP_COALESCE_MS);
  assert.equal(c.sweeps.length, 2);
  s.ensureAttempted();
  await c.advance(m.SWEEP_COALESCE_MS);
  assert.equal(c.sweeps.length, 2);
});

test("files are offered for release before the sweep that removes their rows", async () => {
  const order: string[] = [];
  const c = new Clock();
  c.ports.beforeSweep = () => void order.push("before");
  const sweep = c.ports.sweep;
  c.ports.sweep = () => {
    order.push("sweep");
    return sweep();
  };
  await new m.ExpiryScheduler(c.ports).runNow();
  assert.deepEqual(order, ["before", "sweep"]);
});

// ---- Rows ------------------------------------------------------------------------

test("row meta: timed, own, marker and other rows", () => {
  const base = {
    conversation: "P",
    direction: "out" as const,
    kind: "text",
    sender_device_id: null,
    created_at: 5,
  };
  assert.deepEqual(
    m.messageMetaOf({
      ...base,
      client_mid: MID,
      sender_ts: 9,
      eph: true,
      expires_at: 99,
    }),
    {
      conversation: "P",
      direction: "out",
      thisDevice: true,
      eph: true,
      expiresAt: 99,
      mid: MID,
      senderTs: 9,
      createdAt: 5,
    },
  );
  const other = m.messageMetaOf({ ...base, sender_device_id: "D2" })!;
  assert.equal(other.thisDevice, false, "a copy from another own device");
  assert.equal(other.eph, false);
  for (const kind of ["deleted", "expired"]) {
    const marker = m.messageMetaOf({
      ...base,
      direction: "in",
      kind,
      eph: true,
      expires_at: 99,
      client_mid: MID,
    })!;
    assert.equal(marker.marker, kind);
    assert.equal(marker.expiresAt, undefined);
    assert.equal(marker.mid, undefined);
  }
  assert.equal(m.messageMetaOf({ ...base, kind: "gap" }), undefined);
});

test("removed lists are read strictly, from an event or a result", () => {
  const pairs = [
    ["P", "1"],
    ["P", "2"],
  ];
  assert.deepEqual(m.parseRemoved({ removed: pairs }), pairs);
  assert.deepEqual(m.parseRemoved(pairs), pairs);
  assert.deepEqual(m.parseRemoved({ removed: [...pairs, ["P", "1"]] }), pairs);
  for (const bad of [
    null,
    undefined,
    "x",
    {},
    { removed: "P" },
    { removed: ["userid", "userid2"] },
    { removed: [{ user_id: "a", device_id: "b" }] },
    { removed: [["P"], ["P", 1], ["", "1"], ["P", ""], ["P", "1", "x"]] },
    { removed: [["P", "x".repeat(65)]] },
  ]) {
    assert.deepEqual(m.parseRemoved(bad), [], JSON.stringify(bad));
  }
});

// Re-pinned (fe_fix, audit item 7): this used to recount from the stored
// rows alone, so `unreadAfterRemoval(9, "01", rows)` gave 2. In a chat with
// plain messages as well, that zeroed the plain unread the store never sees.
// The count now only goes down, by the removed unread rows.
test("unread after a removal: down by the removed unread only; plain unread kept", () => {
  const rows = [
    { id: "05", kind: "deleted", direction: "in" },
    { id: "04", kind: "text", direction: "in", attachments: [{}] },
    { id: "03", kind: "text", direction: "out" },
    { id: "02", kind: "text", direction: "in" },
    { id: "01", kind: "text", direction: "in" },
  ];
  const was = (count: number, hasAttachments = false) => ({
    count,
    hasAttachments,
  });
  // A mixed chat: 9 unread, 2 of them encrypted rows still stored; one
  // removed unread row takes 1 off, never the 7 plain ones
  assert.deepEqual(m.unreadAfterRemoval(was(9), 1, "01", rows), {
    count: 8,
    hasAttachments: true,
  });
  // Nothing removed that counted: nothing changes
  assert.equal(m.unreadAfterRemoval(was(9), 0, "01", rows).count, 9);
  // Never below zero
  assert.equal(m.unreadAfterRemoval(was(1), 3, undefined, rows).count, 0);
  // Files: the stored unread rows decide, the plain rest keeps its flag
  assert.deepEqual(m.unreadAfterRemoval(was(1, true), 1, "04", rows), {
    count: 0,
    hasAttachments: false,
  });
  assert.deepEqual(m.unreadAfterRemoval(was(3, true), 1, "04", rows), {
    count: 2,
    hasAttachments: true,
  });
  assert.deepEqual(m.unreadAfterRemoval(was(3, false), 1, "04", rows), {
    count: 2,
    hasAttachments: false,
  });
  assert.equal(m.pastPointer("01", "02"), true);
  assert.equal(m.pastPointer("02", "02"), false);
  assert.equal(m.pastPointer(undefined, "01"), true);
});

// ---- Hints -----------------------------------------------------------------------

test("the composer hint: every reason, and ok only when all holds", () => {
  const all = {
    isDm: true,
    statusLoaded: true,
    selfReady: true,
    mode: "encrypt" as string | undefined,
    shell: "present" as const,
    peer: "ok" as const,
  };
  const reason = (over: object) => {
    const r = m.timedSendDecision({ ...all, ...over } as never);
    return r.ok ? "ok" : r.reason;
  };
  assert.equal(reason({}), "ok");
  assert.equal(reason({ isDm: false }), "not_encrypted_dm");
  assert.equal(reason({ statusLoaded: false }), "loading");
  assert.equal(reason({ selfReady: false }), "not_encrypted_dm");
  assert.equal(reason({ mode: undefined }), "loading");
  for (const mode of ["plaintext", "blocked", "peer_downgraded"]) {
    assert.equal(reason({ mode }), "not_encrypted_dm", mode);
  }
  assert.equal(reason({ shell: "missing" }), "own_old");
  assert.equal(reason({ shell: "unknown" }), "loading");
  assert.equal(reason({ peer: "unknown" }), "loading");
  assert.equal(reason({ peer: "lacks" }), "peer_lacks");
  assert.deepEqual(m.timedSendAvailableOn(undefined, {}), {
    ok: false,
    reason: "not_native",
  });

  const dev = (status: string, features?: unknown) => ({ status, features });
  const peer = (...devices: unknown[]) => m.peerSupport({ devices });
  assert.equal(peer(dev("active", 1)), "ok");
  assert.equal(peer(dev("active", 3), dev("revoked")), "ok");
  assert.equal(peer(dev("active", 1), dev("active")), "lacks");
  assert.equal(peer(dev("active", 2)), "lacks");
  assert.equal(peer(dev("active", "1")), "lacks");
  assert.equal(peer(dev("revoked", 1)), "lacks");
  assert.equal(m.peerSupport(null), "unknown");

  assert.deepEqual(m.silentAction({ silent: "delete_parked" }), {
    kind: "reconcile_sender",
  });
  for (const silent of [
    "delete",
    "duplicate",
    "deleted",
    "receipt",
    "new",
    1,
  ]) {
    assert.deepEqual(m.silentAction({ silent }), { kind: "none" });
  }
  assert.deepEqual(m.silentAction({ silent: "expired" }), { kind: "none" });
  assert.deepEqual(m.silentAction({ silent: "expired", conversation: "P" }), {
    kind: "expired_line",
    conversation: "P",
    rowId: null,
  });
});
