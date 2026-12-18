// Spec for the tracked channel file-state read (`chunkedTracked.ts`) that
// the large-file queue's base view of a channel file goes through. Run from
// packages/client:
//   node --conditions=browser --test components/client/chunkedTracked.test.ts
// `CHUNKED_TRACKED_TS=<path>` loads another copy (the known-bad controls).
//
//  T1  a memo reading a file's state re-runs when the store reports a change
//      of that message, so a pending file turns ready on the card;
//  T2  the subscription ends when the memo re-runs or goes: one at a time,
//      none after;
//  T3  outside a tracking computation it is a plain read, subscribing to
//      nothing;
//  T4  through the queue: a channel card's view follows the store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { createMemo, createRoot } = await import("solid-js");
const tracked = (await import(
  process.env.CHUNKED_TRACKED_TS
    ? pathToFileURL(process.env.CHUNKED_TRACKED_TS).href
    : "./chunkedTracked.ts"
)) as typeof import("./chunkedTracked.ts");
const queue =
  (await import("./chunkedQueue.ts")) as typeof import("./chunkedQueue.ts");

type File = { state: string };

/** A store like `ProtectedFileStates`: a plain map with listeners. */
function fakeStore() {
  const files = new Map<string, File>();
  const listeners = new Map<string, Set<() => void>>();
  const key = (c: string, m: string) => `${c}/${m}`;
  return {
    get: (c: string, m: string, idx: number) =>
      files.get(`${key(c, m)}/${idx}`),
    subscribe(c: string, m: string, fn: () => void) {
      const k = key(c, m);
      let set = listeners.get(k);
      if (!set) listeners.set(k, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
    /** Sets a file and tells its message's listeners, as `fetched` does. */
    set(c: string, m: string, idx: number, file: File) {
      files.set(`${key(c, m)}/${idx}`, file);
      for (const fn of [...(listeners.get(key(c, m)) ?? [])]) fn();
    },
    listening: (c: string, m: string) => listeners.get(key(c, m))?.size ?? 0,
  };
}

test("T1/T2: a reading memo follows the store, with one subscription", () => {
  const store = fakeStore();
  store.set("C", "M", 0, { state: "pending" });
  let dispose!: () => void;
  let seen!: () => string | undefined;
  createRoot((d) => {
    dispose = d;
    seen = createMemo(
      () => tracked.trackedFileState(store, "C", "M", 0)?.state,
    );
  });
  assert.equal(seen(), "pending");
  assert.equal(store.listening("C", "M"), 1);
  store.set("C", "M", 0, { state: "ready" });
  assert.equal(seen(), "ready", "pending to ready reaches the reader");
  assert.equal(store.listening("C", "M"), 1, "re-run: still one");
  // another file of the message re-reads too (it may be this one's slot)
  store.set("C", "M", 1, { state: "ready" });
  assert.equal(store.listening("C", "M"), 1);
  dispose();
  assert.equal(store.listening("C", "M"), 0, "none after the reader goes");
});

test("T3: outside a computation it reads and subscribes to nothing", () => {
  const store = fakeStore();
  store.set("C", "M", 0, { state: "ready" });
  assert.deepEqual(tracked.trackedFileState(store, "C", "M", 0), {
    state: "ready",
  });
  createRoot((d) => {
    // an owner but no listener (a component body): still a plain read
    tracked.trackedFileState(store, "C", "M", 0);
    assert.equal(store.listening("C", "M"), 0);
    d();
  });
  assert.equal(store.listening("C", "M"), 0);
});

test("T4: through the queue, a channel card's view follows the store", () => {
  const store = fakeStore();
  const target = {
    kind: "channel" as const,
    channelId: "C",
    messageId: "M",
    idx: 0,
  };
  const q = new queue.ChunkedQueue({
    port: {} as never,
    confirmMax: 1,
    unavailable: () => null,
    row: (t) => {
      if (t.kind !== "channel") return undefined;
      const file = tracked.trackedFileState(
        store,
        t.channelId,
        t.messageId,
        t.idx,
      );
      return file ? { state: file.state } : undefined;
    },
    views: new Map(),
    localIds: new Map(),
  });
  let dispose!: () => void;
  let status!: () => string;
  createRoot((d) => {
    dispose = d;
    status = createMemo(() => q.view(target).status);
  });
  assert.equal(status(), "idle");
  store.set("C", "M", 0, { state: "pending" });
  assert.equal(status(), "idle");
  store.set("C", "M", 0, { state: "ready" });
  assert.equal(status(), "ready", "the card offers Save");
  dispose();
});
