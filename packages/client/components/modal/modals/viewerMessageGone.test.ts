// An image viewer opened from a message row closes once that message is
// deleted (a timed message reaching its deadline included): the server's
// `MessageDelete` / `BulkMessageDelete`, as the client announces them.
// `viewerMessageGone.ts` is run for real against a stand-in emitter.
//
// Run: node --test --conditions=browser \
//   components/modal/modals/viewerMessageGone.test.ts
// Declared test count: 6.
// Named control: VIEWER_GONE_TS (absolute path to another viewerMessageGone.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Gone from "./viewerMessageGone.ts";

const gone = (await import(
  process.env.VIEWER_GONE_TS
    ? pathToFileURL(process.env.VIEWER_GONE_TS).href
    : "./viewerMessageGone.ts"
)) as typeof Gone;

type Listener = (...args: unknown[]) => void;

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

/** Wires a viewer opened for `openedFor` and counts its closes. */
function wired(openedFor: string | undefined) {
  const client = emitter();
  let closes = 0;
  const unwire = gone.wireViewerMessageGone(
    client as unknown as Gone.DeleteEventSource,
    openedFor,
    () => {
      closes += 1;
    },
  );
  return { client, unwire, closes: () => closes };
}

test("viewerMessageGone: only the id the viewer was opened for", () => {
  assert.equal(gone.viewerMessageGone("M1", "M1"), true);
  assert.equal(gone.viewerMessageGone("M2", "M1"), false, "another message");
  assert.equal(gone.viewerMessageGone("M1", undefined), false, "no id");
  assert.equal(gone.viewerMessageGone("M1", null), false);
  assert.equal(gone.viewerMessageGone("", ""), false, "empty ids");
  assert.equal(gone.viewerMessageGone(undefined, "M1"), false);
  assert.equal(gone.viewerMessageGone(null, "M1"), false);
  assert.equal(gone.viewerMessageGone(7, "M1"), false, "not a string");
  assert.equal(gone.viewerMessageGone({ id: "M1" }, "M1"), false);
});

test("a server delete of the shown message closes the viewer, once", () => {
  // MessageDelete: `messageDeleteId` (always), then `messageDelete` (cached)
  const both = wired("M1");
  both.client.emit("messageDeleteId", "M1", "C1");
  both.client.emit("messageDelete", { id: "M1", channelId: "C1" });
  assert.equal(both.closes(), 1, "messageDeleteId + messageDelete");

  const idOnly = wired("M1");
  idOnly.client.emit("messageDeleteId", "M1", "C1");
  assert.equal(idOnly.closes(), 1, "an uncached row: messageDeleteId only");

  const cachedOnly = wired("M1");
  cachedOnly.client.emit("messageDelete", { id: "M1" });
  assert.equal(cachedOnly.closes(), 1, "messageDelete only");
});

test("a bulk delete that includes the shown message closes the viewer", () => {
  const hit = wired("M2");
  hit.client.emit("messageDeleteBulk", [{ id: "M1" }, { id: "M2" }], {});
  assert.equal(hit.closes(), 1);

  const miss = wired("M9");
  miss.client.emit("messageDeleteBulk", [{ id: "M1" }, { id: "M2" }]);
  assert.equal(miss.closes(), 0, "a bulk delete of other messages");

  // Odd payloads: no throw, no close
  const odd = wired("M1");
  odd.client.emit("messageDeleteBulk", undefined);
  odd.client.emit("messageDeleteBulk", "M1");
  odd.client.emit("messageDeleteBulk", [undefined, null, { id: 7 }]);
  odd.client.emit("messageDelete", undefined);
  odd.client.emit("messageDelete", null);
  odd.client.emit("messageDeleteId", undefined, "C1");
  assert.equal(odd.closes(), 0);
});

test("deletes of other messages leave the viewer open", () => {
  const viewer = wired("M1");
  viewer.client.emit("messageDeleteId", "M2", "C1");
  viewer.client.emit("messageDelete", { id: "M2" });
  viewer.client.emit("messageDeleteBulk", [{ id: "M3" }]);
  assert.equal(viewer.closes(), 0);
});

test("a viewer opened without a message id wires nothing", () => {
  for (const openedFor of [undefined, ""]) {
    const viewer = wired(openedFor);
    assert.equal(viewer.client.count(), 0, String(openedFor));
    viewer.client.emit("messageDeleteId", "M1", "C1");
    viewer.client.emit("messageDelete", { id: "M1" });
    assert.equal(viewer.closes(), 0);
    viewer.unwire();
  }
});

test("one listener per delete event, all removed by the returned cleanup", () => {
  const viewer = wired("M1");
  assert.equal(viewer.client.count("messageDelete"), 1);
  assert.equal(viewer.client.count("messageDeleteId"), 1);
  assert.equal(viewer.client.count("messageDeleteBulk"), 1);
  assert.equal(viewer.client.count(), 3);
  viewer.unwire();
  assert.equal(viewer.client.count(), 0);
  viewer.client.emit("messageDeleteId", "M1", "C1");
  assert.equal(viewer.closes(), 0, "nothing fires after cleanup");
});
