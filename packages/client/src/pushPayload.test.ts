// Unit spec for what a push shows and opens, run with Node's built-in runner:
//   node --conditions=browser --test src/pushPayload.test.ts
// The first half runs the real service worker against a stand-in for the
// browser, so what is checked is what showNotification and openWindow get.
// Each test names the faults it was seen to fail on ("Control").
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import { parsePush, seatRequestNotification } from "./pushPayload.ts";

const SCOPE = "https://app.test/";
const SERVER = "01FD58YK5W7QRV5H3D64KTQYS1";
const WORDS = {
  title: "Seat request",
  body: "Someone asked for a seat in your Protected server.",
};

type Shown = {
  title: string;
  body: unknown;
  icon: unknown;
  data: unknown;
};

// The precache library needs a browser; the push code doesn't use it
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "workbox-precaching"
      ? { url: "stub:workbox", shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) =>
    url === "stub:workbox"
      ? {
          format: "module",
          shortCircuit: true,
          source:
            "export const cleanupOutdatedCaches = () => {};" +
            "export const precacheAndRoute = () => {};",
        }
      : next(url, context),
});

const listeners = new Map<string, (event: object) => void>();
let shown: Shown[] = [];
let opened: string[] = [];

Object.assign(globalThis, {
  self: {
    __WB_MANIFEST: [],
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    registration: {
      scope: SCOPE,
      showNotification: async (
        title: string,
        options: { body?: unknown; icon?: unknown; data?: unknown },
      ) => {
        shown.push({
          title,
          body: options.body,
          icon: options.icon,
          data: options.data,
        });
      },
    },
    clients: { openWindow: async (url: string) => opened.push(url) },
  },
});
await import("./serviceWorker.ts");

/** Send the worker a push and return the one notification it shows */
async function push(text: string): Promise<Shown> {
  shown = [];
  const waits: Promise<unknown>[] = [];
  listeners.get("push")!({
    data: { text: () => text },
    waitUntil: (work: Promise<unknown>) => waits.push(work),
  });
  // Without this the browser may stop the worker first
  assert.equal(waits.length, 1);
  await Promise.all(waits);
  assert.equal(shown.length, 1);
  return shown[0];
}

/** Tap a notification and return the addresses it opened */
async function tap(notification: Shown): Promise<string[]> {
  opened = [];
  let closed = false;
  const waits: Promise<unknown>[] = [];
  listeners.get("notificationclick")!({
    notification: { data: notification.data, close: () => (closed = true) },
    waitUntil: (work: Promise<unknown>) => waits.push(work),
  });
  await Promise.all(waits);
  assert.equal(closed, true);
  return opened;
}

const seat = (extra: object = {}) =>
  JSON.stringify({
    ...WORDS,
    kind: "seat_request",
    server_id: SERVER,
    ...extra,
  });

// Controls: take the call to seatRequestNotification out of the worker (the
// tap opens the app only); another word in SEAT_REQUEST_BODY.
test("a seat request shows its words and opens that server", async () => {
  const notification = await push(seat());
  assert.deepEqual(notification, {
    ...WORDS,
    icon: undefined,
    data: `${SCOPE}server/${SERVER}`,
  });
  assert.deepEqual(await tap(notification), [`${SCOPE}server/${SERVER}`]);
});

// Control: keep the push's own title, body or icon in the worker.
test("a seat request never shows a name, a picture or a channel", async () => {
  const notification = await push(
    seat({
      title: "Ana",
      body: "Ana asked for a seat in Secret plans",
      author: "Ana",
      icon: "https://cdn.test/ana.png",
      channel: { channel_type: "TextChannel", name: "secret" },
      channel_id: "01FD58YK5W7QRV5H3D64KTQYC1",
      event_id: "01FD58YK5W7QRV5H3D64KTQYE1",
      url: "https://elsewhere.test/",
    }),
  );
  assert.deepEqual(notification, {
    ...WORDS,
    icon: undefined,
    data: `${SCOPE}server/${SERVER}`,
  });
});

// Control: leave the id check out of seatRequestNotification.
test("a seat request without a proper server id opens the app", async () => {
  for (const server_id of [
    undefined,
    null,
    7,
    "",
    {},
    [SERVER],
    "../settings",
    "//elsewhere.test",
    `${SERVER}/events`,
    `${SERVER}\n`,
    SERVER.toLowerCase(),
  ]) {
    const notification = await push(seat({ server_id }));
    assert.deepEqual(
      notification,
      { ...WORDS, icon: undefined, data: SCOPE },
      `server_id ${JSON.stringify(server_id)}`,
    );
  }
});

// Controls: JSON.parse instead of parsePush in the worker (it throws, so
// nothing is shown); leave the fallback text out.
test("a push that can't be read still shows something, never its data", async () => {
  for (const text of [
    "",
    "not json 01SECRET",
    '{"title":',
    "null",
    "7",
    '"01SECRET"',
    '["01SECRET"]',
    "{}",
    '{"kind":"something_new","server_id":"01SECRET"}',
    '{"title":{"a":"01SECRET"},"body":["01SECRET"],"icon":1,"url":{}}',
  ]) {
    assert.deepEqual(
      await push(text),
      {
        title: "Sloga",
        body: "New notification",
        icon: undefined,
        data: SCOPE,
      },
      text,
    );
  }
});

// Controls: match any kind in seatRequestNotification; leave the TEXT_FIELDS
// test out of parsePush the other way round (keep only those fields).
test("every other push shows and opens what it did before", async () => {
  const icon = "https://cdn.test/a.png";
  const event = {
    title: "Event invitation",
    body: "You're invited to Dinner",
    event_id: "01EVENT",
    server_id: SERVER,
    channel_id: "01CHANNEL",
  };
  const rows: [object, Shown][] = [
    [
      {
        author: "Ana",
        body: "hi",
        icon,
        channel: { channel_type: "DirectMessage" },
        url: `${SCOPE}channel/1/2`,
      },
      { title: "Ana", body: "hi", icon, data: `${SCOPE}channel/1/2` },
    ],
    [
      {
        author: "Ana",
        body: "",
        channel: { channel_type: "TextChannel", name: "general" },
        url: `${SCOPE}channel/1/2`,
      },
      {
        title: "Ana in general",
        body: "",
        icon: undefined,
        data: `${SCOPE}channel/1/2`,
      },
    ],
    [
      { body: "Ana sent you a friend request" },
      {
        title: "Sloga",
        body: "Ana sent you a friend request",
        icon: undefined,
        data: SCOPE,
      },
    ],
    [
      { ...event, kind: "invited" },
      {
        title: event.title,
        body: event.body,
        icon: undefined,
        data: `${SCOPE}server/${SERVER}/events`,
      },
    ],
    [
      { ...event, kind: "reminder" },
      {
        title: event.title,
        body: event.body,
        icon: undefined,
        data: `${SCOPE}server/${SERVER}/channel/01CHANNEL`,
      },
    ],
  ];
  for (const [payload, expected] of rows) {
    assert.deepEqual(await push(JSON.stringify(payload)), expected);
  }
});

// Control: `new URL(server_id, scope)` without the leading "/server/".
test("the address stays inside the app's own", () => {
  const { url } = seatRequestNotification(
    { kind: "seat_request", server_id: SERVER },
    "https://app.test/",
  )!;
  assert.equal(url, `https://app.test/server/${SERVER}`);
  assert.equal(seatRequestNotification({}, SCOPE), undefined);
  assert.equal(
    seatRequestNotification({ kind: ["seat_request"] }, SCOPE),
    undefined,
  );
});

test("parsePush keeps every other field as it came", () => {
  assert.deepEqual(parsePush('{"a":1,"channel":{"name":"x"},"title":2}'), {
    a: 1,
    channel: { name: "x" },
  });
});
