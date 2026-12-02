// Spec for delete-for-everyone's waiting list and the blob deletes. Run from
// packages/client:
//   node --conditions=browser --test components/client/e2eeRetract.test.ts
// Declared test count: 20. `E2EE_RETRACT_TS` points it at another copy of
// the module (the known-bad controls).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./e2eeRetract.ts";
import type { PendingRetract, RetractNotice } from "./e2eeRetract.ts";

const m = (await import(
  process.env.E2EE_RETRACT_TS
    ? pathToFileURL(process.env.E2EE_RETRACT_TS).href
    : "./e2eeRetract.ts"
)) as typeof Module;

const mid = (n: number) => `01JZZZZZZZZZZZZZZZZZZZZZZ${n}`;
const QUEUED = [{ status: "Queued", id: "01" }];

class Storage {
  map = new Map<string, string>();
  broken = false;
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (this.broken) throw new Error("quota");
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

/** One run of the app over `storage`; a second one is a restart. */
function app(storage: Storage) {
  const log: string[] = [];
  const notices: RetractNotice[] = [];
  const calls: string[][] = [];
  const h = {
    log,
    notices,
    calls,
    now: 1_000,
    native: async (mids: string[]): Promise<{ payload: unknown }> => ({
      payload: { mids },
    }),
    post: async (_payload: unknown): Promise<unknown> => QUEUED,
    reconciles: 0,
    blobs: [] as string[],
    store: new m.PendingRetracts(storage, "U", "D"),
  };
  let keys = 0;
  const retractor = new m.Retractor({
    now: () => h.now,
    mintKey: () => `k${++keys}`,
    store: () => h.store,
    native: async (conversation, mids) => {
      calls.push([...mids]);
      log.push(`native:${h.store.list().length}`);
      assert.equal(conversation, "P");
      return h.native(mids);
    },
    post: async (payload) => {
      log.push(`post:${h.store.list().length}`);
      return h.post(payload);
    },
    receipts: async () => void log.push("receipts"),
    reconcile: async () => {
      h.reconciles++;
      log.push("reconcile");
    },
    releaseBlobs: (ids) => {
      if (ids.length) log.push(`blobs:${h.store.list().length}`);
      h.blobs.push(...ids);
    },
    notify: (n) => void notices.push(n),
    log: () => {},
  });
  return { ...h, h, retractor };
}

const rows = (...ns: number[]) =>
  ns.map((n) => ({ id: `row${n}`, mid: mid(n), blobIds: [`blob${n}`] }));

const lacks = () => ({
  type: "peer_lacks_capability",
  device_ids: ["D9"],
});

// ---- The order of things ---------------------------------------------------------

test("written down before the call, kept through the POST, cleared after it", async () => {
  const a = app(new Storage());
  const r = await a.retractor.start("P", "C", rows(1, 2));
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(a.log, ["native:1", "post:1", "receipts", "blobs:0"]);
  assert.deepEqual(a.calls, [[mid(1), mid(2)]], "by message id");
  assert.deepEqual(a.h.blobs, ["blob1", "blob2"]);
  assert.equal(a.h.store.list().length, 0);
});

test("a crash during the native call is resent on the next start", async () => {
  const storage = new Storage();
  const a = app(storage);
  a.h.native = () => new Promise(() => {}); // the process dies here
  void a.retractor.start("P", "C", rows(1));
  await new Promise((r) => setImmediate(r));
  assert.equal(a.calls.length, 1);

  const b = app(storage);
  await b.retractor.resume();
  assert.deepEqual(b.calls, [[mid(1)]]);
  assert.deepEqual(b.h.blobs, ["blob1"], "the files captured before");
  assert.equal(b.h.store.list().length, 0);
  assert.deepEqual(b.notices, []);
});

test("a failed POST keeps it, and a restart sends it until it lands", async () => {
  const storage = new Storage();
  const a = app(storage);
  a.h.post = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await a.retractor.start("P", "C", rows(1)), {
    ok: false,
    reason: "pending",
  });
  assert.deepEqual(a.h.blobs, [], "no file goes before the POST landed");
  assert.equal(a.h.store.list().length, 1);

  const b = app(storage);
  b.h.post = a.h.post;
  await b.retractor.resume();
  assert.equal(b.h.store.list().length, 1);
  b.h.post = async () => QUEUED;
  await b.retractor.resume();
  assert.equal(b.h.store.list().length, 0);
  assert.deepEqual(b.h.blobs, ["blob1"]);
});

test("cleared only when every target took it", async () => {
  const ok = (r: unknown) => m.retractDelivered(r);
  assert.equal(ok(QUEUED), true);
  assert.equal(ok([...QUEUED, { status: "UnknownDevice" }]), true);
  assert.equal(ok([...QUEUED, { status: "QueueFull" }]), false);
  assert.equal(ok([{ status: "UnknownDevice" }]), false);
  assert.equal(ok([...QUEUED, {}]), false);
  for (const bad of [[], null, undefined, "x", {}])
    assert.equal(ok(bad), false);

  const a = app(new Storage());
  a.h.post = async () => [...QUEUED, { status: "QueueFull" }];
  const r = await a.retractor.start("P", "C", rows(1));
  assert.deepEqual(r, { ok: false, reason: "pending" });
  assert.equal(a.h.store.list().length, 1);
  assert.deepEqual(a.h.blobs, []);
});

test("what cannot be written down is not started", async () => {
  const storage = new Storage();
  storage.broken = true;
  const a = app(storage);
  assert.deepEqual(await a.retractor.start("P", "C", rows(1)), {
    ok: false,
    reason: "not_saved",
  });
  assert.equal(a.calls.length, 0);
});

// ---- Refusals -------------------------------------------------------------------

test("cannot_retract on a first try names the rows and owes nothing", async () => {
  const a = app(new Storage());
  a.h.native = async () => {
    throw { type: "cannot_retract", ids: [mid(2)] };
  };
  assert.deepEqual(await a.retractor.start("P", "C", rows(1, 2)), {
    ok: false,
    reason: "cannot_retract",
    ids: ["row2"],
  });
  assert.equal(a.h.store.list().length, 0);
  assert.equal(a.calls.length, 1);
  assert.deepEqual(a.h.blobs, []);
  assert.deepEqual(a.notices, [], "the caller was told directly");
});

test("cannot_retract on a resend is final: told, cleared, the rest goes on", async () => {
  const storage = new Storage();
  const a = app(storage);
  a.h.post = async () => {
    throw new Error("offline");
  };
  await a.retractor.start("P", "C", rows(1, 2));

  const b = app(storage);
  b.h.native = async (mids) => {
    if (mids.includes(mid(2))) throw { type: "cannot_retract", ids: [mid(2)] };
    return { payload: {} };
  };
  await b.retractor.resume();
  assert.deepEqual(b.calls, [[mid(1), mid(2)], [mid(1)]]);
  assert.equal(b.notices.length, 1);
  assert.equal(b.notices[0].reason, "cannot_retract");
  assert.deepEqual(b.notices[0].ids, ["row2"]);
  assert.equal(b.notices[0].channelId, "C");
  assert.equal(b.h.store.list().length, 0);
  assert.deepEqual(b.h.blobs, ["blob1"], "only what was taken back");
});

test("peer_lacks: one reconcile, one retry, then kept and surfaced", async () => {
  const a = app(new Storage());
  a.h.native = async () => {
    throw lacks();
  };
  assert.deepEqual(await a.retractor.start("P", "C", rows(1)), {
    ok: false,
    reason: "peer_lacks",
    deviceIds: ["D9"],
  });
  assert.equal(a.calls.length, 2);
  assert.equal(a.h.reconciles, 1);
  assert.equal(a.h.store.list().length, 1, "kept");

  // The retry succeeding needs nothing more
  const b = app(new Storage());
  let first = true;
  b.h.native = async () => {
    if (!first) return { payload: {} };
    first = false;
    throw lacks();
  };
  assert.deepEqual(await b.retractor.start("P", "C", rows(1)), { ok: true });
  assert.equal(b.h.reconciles, 1);
});

test("a shell without the command refuses, and nothing waits", async () => {
  for (const e of [
    "Command e2ee_delete_for_everyone not found",
    { type: "invalid_argument", field: "name" },
    { type: "invalid_argument", field: "command" },
  ]) {
    const a = app(new Storage());
    a.h.native = async () => {
      throw e;
    };
    assert.deepEqual(await a.retractor.start("P", "C", rows(1)), {
      ok: false,
      reason: "unsupported",
    });
    assert.equal(a.calls.length, 1, "never tried again");
    assert.equal(a.h.store.list().length, 0);
  }
});

test("other typed refusals owe nothing; an unclear failure is kept", async () => {
  for (const [error, reason, kept] of [
    [{ type: "invalid_argument", field: "ids" }, "not_allowed", 0],
    [{ type: "invalid_argument", field: "mids" }, "not_allowed", 0],
    [{ type: "invalid_argument", field: "conversation" }, "not_allowed", 0],
    [{ type: "not_enabled" }, "not_allowed", 0],
    [{ type: "invalid_argument", field: "downgrade_pending" }, "downgrade", 0],
    [{ type: "peer_downgraded" }, "downgrade", 0],
    [{ type: "storage" }, "pending", 1],
    ["some bridge failure", "pending", 1],
    [new Error("lost"), "pending", 1],
  ] as const) {
    const a = app(new Storage());
    a.h.native = async () => {
      throw error;
    };
    const r = await a.retractor.start("P", "C", rows(1));
    assert.deepEqual(r, { ok: false, reason }, JSON.stringify(error));
    assert.equal(a.h.store.list().length, kept, JSON.stringify(error));
  }
});

// ---- Resends --------------------------------------------------------------------

async function owed(storage: Storage, ...ns: number[]) {
  const a = app(storage);
  a.h.post = async () => {
    throw new Error("offline");
  };
  await a.retractor.start("P", "C", rows(...ns));
}

test("a message the core no longer knows does not hold back the others", async () => {
  const storage = new Storage();
  await owed(storage, 1, 2, 3);
  const b = app(storage);
  b.h.native = async (mids) => {
    if (mids.includes(mid(2))) {
      throw { type: "invalid_argument", field: "mids" };
    }
    return { payload: {} };
  };
  await b.retractor.resume();
  assert.deepEqual(b.calls, [
    [mid(1), mid(2), mid(3)],
    [mid(1)],
    [mid(2)],
    [mid(3)],
  ]);
  assert.deepEqual(b.h.blobs, ["blob1", "blob3"]);
  assert.deepEqual(
    b.notices.map((n) => [n.reason, n.ids]),
    [["gave_up", ["row2"]]],
  );
  assert.equal(b.h.store.list().length, 0);
});

test("split resends keep exactly what did not go", async () => {
  const storage = new Storage();
  await owed(storage, 1, 2);
  const b = app(storage);
  b.h.native = async (mids) => {
    if (mids.length > 1) throw { type: "invalid_argument", field: "mids" };
    return { payload: mids };
  };
  b.h.post = async (payload) => {
    if ((payload as string[])[0] === mid(2)) throw new Error("offline");
    return QUEUED;
  };
  await b.retractor.resume();
  assert.deepEqual(
    b.h.store.list().map((e) => e.mids),
    [[mid(2)]],
  );
  assert.deepEqual(b.h.blobs, ["blob1"]);
});

test("past the queue's life it is given up and told, and nothing is sent", async () => {
  const storage = new Storage();
  await owed(storage, 1);
  const b = app(storage);
  b.h.now = 1_000 + m.RETRACT_MAX_AGE_MS + 1;
  await b.retractor.resume();
  assert.equal(b.calls.length, 0);
  assert.equal(b.notices[0].reason, "gave_up");
  assert.equal(b.h.store.list().length, 0);
  assert.deepEqual(b.h.blobs, []);
});

test("resume is single-flight and leaves a running delete alone", async () => {
  const storage = new Storage();
  await owed(storage, 1);
  const a = app(storage);
  let release: (() => void) | undefined;
  a.h.native = async () => {
    await new Promise<void>((r) => (release = r));
    return { payload: {} };
  };
  const one = a.retractor.resume();
  const two = a.retractor.resume();
  await new Promise((r) => setImmediate(r));
  assert.equal(a.calls.length, 1);
  release!();
  await Promise.all([one, two]);
  assert.equal(a.calls.length, 1);

  const b = app(new Storage());
  b.h.native = a.h.native;
  const started = b.retractor.start("P", "C", rows(2));
  await new Promise((r) => setImmediate(r));
  await b.retractor.resume();
  assert.equal(b.calls.length, 1, "its own entry is not sent twice");
  release!();
  assert.deepEqual(await started, { ok: true });
});

test("the list is per account and device, and drops what it cannot read", () => {
  const storage = new Storage();
  const entry: PendingRetract = {
    key: "k",
    conversation: "P",
    channelId: "C",
    mids: [mid(1)],
    blobs: { [mid(1)]: ["b"] },
    ids: { [mid(1)]: "row" },
    at: 1,
  };
  const mine = new m.PendingRetracts(storage, "U", "D");
  assert.equal(mine.save(entry), true);
  assert.deepEqual(mine.list(), [entry]);
  assert.deepEqual(new m.PendingRetracts(storage, "U", "D2").list(), []);
  assert.deepEqual(new m.PendingRetracts(storage, "U2", "D").list(), []);
  const [key] = [...storage.map.keys()];
  for (const bad of ["{", "7", '[{"key":"x"}]', '[null,{"mids":[1]}]']) {
    storage.map.set(key, bad);
    assert.deepEqual(mine.list(), [], bad);
  }
  mine.save(entry);
  mine.clear();
  assert.equal(storage.map.size, 0);
  assert.equal(new m.PendingRetracts(null, "U", "D").save(entry), false);
});

// ---- Blobs ------------------------------------------------------------------------

function blobRun(answers: (number | Error)[], retryAfterMs?: number) {
  const sleeps: number[] = [];
  let asked = 0;
  const run = m.deleteBlob(
    {
      request: async () => {
        asked++;
        const a = answers[Math.min(asked - 1, answers.length - 1)];
        if (a instanceof Error) throw a;
        return { status: a, retryAfterMs };
      },
      sleep: async (ms) => void sleeps.push(ms),
    },
    "blob1",
  );
  return { run, sleeps, asked: () => asked };
}

test("blob delete: done, gone and refused are one request", async () => {
  for (const [status, want] of [
    [204, "done"],
    [200, "done"],
    [404, "done"],
    [410, "done"],
    [405, "unsupported"],
    [501, "unsupported"],
    [400, "gave_up"],
    [401, "gave_up"],
    [403, "gave_up"],
  ] as const) {
    const b = blobRun([status]);
    assert.equal(await b.run, want, String(status));
    assert.equal(b.asked(), 1, `${status} is never retried`);
  }
});

test("blob delete: 429, 5xx and the network are retried, a bounded number of times", async () => {
  for (const status of [429, 500, 503, new Error("net")]) {
    const b = blobRun([status]);
    assert.equal(await b.run, "gave_up");
    assert.equal(b.asked(), m.BLOB_DELETE_TRIES);
    assert.equal(b.sleeps.length, m.BLOB_DELETE_TRIES - 1);
  }
  const later = blobRun([500, 429, 204]);
  assert.equal(await later.run, "done");
  assert.equal(later.asked(), 3);
  const told = blobRun([429, 204], 7_000);
  await told.run;
  assert.deepEqual(told.sleeps, [7_000]);
});

test("blob delete: an odd id never reaches a URL", async () => {
  for (const id of ["", "../x", "a/b", "a?b", "a b", "x".repeat(129)]) {
    let asked = false;
    const r = await m.deleteBlob(
      {
        request: async () => {
          asked = true;
          return { status: 204 };
        },
        sleep: async () => {},
      },
      id,
    );
    assert.equal(r, "gave_up", id);
    assert.equal(asked, false, id);
  }
});

test("own files: only an expiry takes them, once", () => {
  const b = new m.OwnBlobs();
  b.track("a", 100, ["f1", "f2"]);
  b.track("b", 200, ["f3"]);
  b.track("c", 100, []);
  assert.deepEqual(b.takeDue(99), []);
  assert.deepEqual(b.takeDue(100), ["f1", "f2"]);
  assert.deepEqual(b.takeDue(100), [], "once");
  // A row removed before its time keeps its files: not an expiry
  b.rowRemoved("b", 150);
  assert.deepEqual(b.takeDue(999), []);
});

test("own files: a removal at or past the time still releases them at the sweep", () => {
  const b = new m.OwnBlobs();
  b.track("a", 100, ["f1"]);
  b.rowRemoved("a", 100);
  assert.deepEqual(b.takeDue(100), ["f1"]);
  b.track("a", 300, ["f1"]);
  b.forget("a");
  assert.deepEqual(b.takeDue(999), []);
  b.track("a", 300, ["f1"]);
  b.clear();
  assert.deepEqual(b.takeDue(999), []);
});
