// A message that goes away takes its held notification with it (fe_fix,
// audit item 5): `channelsToClearFor` is run for real; the wiring in
// NotificationsWorker.tsx and toastShell.ts (Solid, the client context) is
// read as text.
//
// Run: node --test --conditions=browser components/client/toastRemoval.test.ts
// Declared test count: 4.
// Named controls: TOAST_REMOVAL_TS (another toastRemoval.ts),
// TOAST_WORKER_TSX (another NotificationsWorker.tsx), TOAST_SHELL_TS
// (another toastShell.ts), absolute paths.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./toastRemoval.ts";

const m = (await import(
  process.env.TOAST_REMOVAL_TS
    ? pathToFileURL(process.env.TOAST_REMOVAL_TS).href
    : "./toastRemoval.ts"
)) as typeof Module;

const read = (env: string | undefined, rel: string) =>
  readFileSync(env || new URL(rel, import.meta.url), "utf8");

const WORKER = read(process.env.TOAST_WORKER_TSX, "./NotificationsWorker.tsx");
const SHELL = read(process.env.TOAST_SHELL_TS, "./toastShell.ts");

const flat = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

const toasts = [
  { channelId: "DM1", messageId: "A" },
  { channelId: "DM1", messageId: "B" },
  { channelId: "DM2", messageId: "C" },
];

test("a Sloga toast card showing the removed message: its conversation is cleared", () => {
  const none = new Map<string, string>();
  assert.deepEqual(m.channelsToClearFor(toasts, none, "A", "DM1"), ["DM1"]);
  assert.deepEqual(m.channelsToClearFor(toasts, none, "C", undefined), ["DM2"]);
  // A message no card shows clears nothing
  assert.deepEqual(m.channelsToClearFor(toasts, none, "Z", "DM1"), []);
  assert.deepEqual(m.channelsToClearFor([], none, "A", "DM1"), []);
});

test("an OS notification: cleared only when the removed message was the newest notified", () => {
  const newest = new Map([
    ["DM1", "B"],
    ["DM3", "X"],
  ]);
  assert.deepEqual(m.channelsToClearFor([], newest, "X", "DM3"), ["DM3"]);
  assert.deepEqual(m.channelsToClearFor([], newest, "X", undefined), ["DM3"]);
  // An older message of that chat: its OS entry is not known, left alone
  assert.deepEqual(m.channelsToClearFor([], newest, "A", "DM1"), []);
  // Another chat's newest, named under the wrong chat: nothing
  assert.deepEqual(m.channelsToClearFor([], newest, "X", "DM1"), []);
  // Both at once: one conversation, once
  assert.deepEqual(m.channelsToClearFor(toasts, newest, "B", "DM1"), ["DM1"]);
});

test("the worker clears on every removal and records what it notified", () => {
  const worker = flat(WORKER);
  // Round 2: an id that was ever encrypted is believed gone only from its
  // bridge (read back from the store), never from a server MessageDelete
  assert.ok(
    worker.includes(
      "const onServerRemoved = (messageId: string, channelId?: string) => { " +
        "if (e2ee?.wasEncryptedMessage(messageId)) return; " +
        "onRemoved(messageId, channelId); };",
    ),
    "a server delete of an encrypted id is ignored",
  );
  assert.ok(
    worker.includes(
      'c.on("messageDeleteId", onServerRemoved); ' +
        "const offBridge = e2ee?.onRowRemoved(onRemoved); " +
        'onCleanup(() => { c.removeListener("messageDeleteId", onServerRemoved); offBridge?.(); });',
    ),
    "listens on the client it subscribed and on its bridge, and stops both",
  );
  assert.ok(worker.includes("const e2ee = c.e2ee as E2EEBridge | undefined;"));
  assert.ok(
    worker.includes(
      "for (const cleared of toastShell.clearRemovedMessage( messageId, channelId, newestNotified, )) { newestNotified.delete(cleared); }",
    ),
  );
  // Recorded on both surfaces: the Sloga toast once shown, the OS one
  // before it is handed over
  assert.equal(
    worker.split("newestNotified.set(message.channelId, message.id);").length -
      1,
    2,
  );
  const shown = worker.indexOf(".catch(() => false)) ) {");
  assert.ok(
    worker.indexOf("newestNotified.set(", shown) <
      worker.indexOf("toastShell.clearChannel(message.channelId)", shown),
  );
  const os = worker.lastIndexOf("newestNotified.set(");
  assert.ok(os < worker.indexOf("showNotification({", os));
});

test("the toast shell clears whole conversations through clearChannel", () => {
  const shell = flat(SHELL);
  assert.ok(
    shell.includes(
      "const channels = channelsToClearFor( toasts.values(), newestNotified, messageId, channelId, ); for (const channel of channels) clearChannel(channel); return channels;",
    ),
  );
  assert.ok(
    shell.includes(
      "return { show, handleReply, handleOpen, clearChannel, clearRemovedMessage };",
    ),
  );
});
