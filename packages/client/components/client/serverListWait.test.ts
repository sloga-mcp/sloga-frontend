// What a person can do in servers while native's list of Protected servers
// can't be read: the real client, the real reader of the list and the app's
// own rule for joining a call, over a server that is only a stub of `fetch`.
//   node --conditions=browser --test components/client/serverListWait.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { type TestContext, test } from "node:test";

import {
  type Client,
  EncryptedOnlyBlockedError,
  Client as SdkClient,
} from "stoat.js";

import {
  callVoiceModeForConnection,
  joinWaitsForServerList,
} from "../rtc/voiceCallModePolicy.ts";

import { installPlainWriteGuard } from "./encryptedOnlyGuard.ts";
import {
  NativeServerList,
  SERVER_LIST_WAIT_MS,
  holdUnaskedWrites,
} from "./protectedServerNative.ts";
import type { ServerMapAnswer } from "./protectedServerTypes.ts";

const ME = "01MEAAAAAAAAAAAAAAAAAAAAAA";
const ORDINARY = "01ORDINARYAAAAAAAAAAAAAAAA";
const KNOWN = "01KNOWNAAAAAAAAAAAAAAAAAAA";
const LATER = "01LATERAAAAAAAAAAAAAAAAAAA";
const textIn = (server: string) => server.replace("01", "0T");
const voiceIn = (server: string) => server.replace("01", "0V");

/** `Voice.joinWaitsForServers` itself: `state.tsx` doesn't load here. */
const VOICE = readFileSync(new URL("../rtc/state.tsx", import.meta.url), "utf8")
  .split("\n  joinWaitsForServers(")
  .map((part) => part.slice(0, part.indexOf("\n  }\n") + 4));
assert.equal(VOICE.length, 2, "one such method");
const joinWaits = new Function(
  "joinWaitsForServerList",
  `return ${stripTypeScriptTypes(
    `({ joinWaitsForServers(${VOICE[1]} })`,
  )}.joinWaitsForServers;`,
)(joinWaitsForServerList) as (channel: unknown) => boolean;

type Shell = {
  capability(): Promise<number>;
  map(serverIds: string[]): Promise<ServerMapAnswer>;
};

function world(t: TestContext, shell: Shell) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    const path = new URL(String(url instanceof Request ? url.url : url))
      .pathname;
    sent.push(path);
    const answer = path.endsWith("/join_call")
      ? { url: "wss://x", token: "t" }
      : { _id: "01SENT", channel: path.split("/")[2], author: ME };
    return new Response(JSON.stringify(answer), {
      headers: { "content-type": "application/json" },
    });
  });
  const client = new SdkClient(
    { autoReconnect: false, baseURL: "http://127.0.0.1:9" } as never,
    { features: { autumn: {}, january: {} } } as never,
  ) as Client;
  for (const server of [ORDINARY, KNOWN, LATER]) {
    for (const [id, voice] of [
      [textIn(server), undefined],
      [voiceIn(server), {}],
    ]) {
      client.channels.getOrCreate(
        id as string,
        {
          _id: id,
          channel_type: "TextChannel",
          name: "n",
          server,
          ...(voice && { voice }),
        } as never,
      );
    }
  }
  // The app's own list, and a page in a shell
  client.protectedServers.add(KNOWN);
  client.protectedServers.setChecking();
  const list = new NativeServerList({
    target: client.protectedServers,
    capability: () => shell.capability(),
    map: (_, ids) => shell.map(ids),
    missing: async () => false,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer as never),
    report: () => undefined,
  });
  const unasked = {
    protectedServerUnasked: (id: string) => list.checking(id),
    protectedChannelUnasked: (id: string) =>
      list.partial && list.checking(client.channels.get(id)!.serverId!),
  };
  (client as { e2ee?: unknown }).e2ee = {
    ...unasked,
    isEncryptedMessage: () => false,
  };
  installPlainWriteGuard(client);
  holdUnaskedWrites(client, unasked, () => {
    throw new EncryptedOnlyBlockedError("server-checking");
  });
  /** What becomes of one message: "sent", or why not. */
  const send = async (server: string) => {
    const before = sent.length;
    try {
      await client.channels.get(textIn(server))!.sendMessage("hello");
    } catch (error) {
      assert.equal(sent.length, before, "refused before any request");
      return (error as { reason?: string }).reason ?? String(error);
    }
    assert.deepEqual(sent.slice(before), [
      `/channels/${textIn(server)}/messages`,
    ]);
    return "sent";
  };
  /** What becomes of a join: it waits, or the mode the call gets. */
  const call = async (server: string) => {
    const channel = client.channels.get(voiceIn(server))!;
    if (joinWaits.call({ getClient: () => client }, channel)) return "waits";
    const reply = await channel.joinCall("n", false);
    return callVoiceModeForConnection({
      joined: true,
      reply,
      carried: undefined,
      pinnedServer: channel.inPinnedServer,
    }).mode;
  };
  return { client, list, send, call, shell };
}

const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const never = () => new Promise<never>(() => undefined);
const refuses = (type: string) => () => Promise.reject({ type });

/** Refused while the wait lasts; `atOnce`: there is none. */
const CASES: [string, boolean, Partial<Shell>][] = [
  ["a damaged store", true, { map: refuses("store_corrupt") }],
  // Native says the same of a store a newer app has written
  ["an app that was rolled back", true, { map: refuses("store_corrupt") }],
  ["an interrupted restore", true, { map: refuses("restore_incomplete") }],
  ["a locked keyring", true, { map: refuses("protector") }],
  ["a locked phone", true, { map: refuses("protector_locked") }],
  ["a password prompt left open", false, { map: never }],
  ["a bridge that never answers", false, { capability: never }],
  [
    "a broken bridge",
    false,
    { capability: () => Promise.reject(new TypeError("gone")) },
  ],
  ["a store that can't be written", false, { map: refuses("storage") }],
  ["an answer of nothing", false, { map: async () => null as never }],
];

for (const [name, atOnce, failing] of CASES) {
  // Control: open the gate for the definite refusals only, or let an opened
  // gate count for a server this device knows, and these fail.
  test(`${name}: ordinary servers work ${atOnce ? "at once" : "after the wait"}, a known Protected one never in the clear`, async (t) => {
    const w = world(t, {
      capability: async () => 7,
      map: async () => ({ account: "this", servers: [] }),
      ...failing,
    });
    const known = async () => {
      assert.equal(await w.send(KNOWN), "protected-server");
      assert.ok(["waits", "EncryptedOnly"].includes(await w.call(KNOWN)));
    };
    void w.list.read(ME);
    await settle();
    if (!atOnce) {
      assert.equal(await w.send(ORDINARY), "server-checking");
      assert.equal(await w.call(ORDINARY), "waits");
      await known();
      // A second read, as after the connect, starts no second wait
      t.mock.timers.tick(SERVER_LIST_WAIT_MS - 1);
      await settle();
      void w.list.read(ME, [ORDINARY, KNOWN, LATER]);
      await settle();
      assert.equal(await w.send(ORDINARY), "server-checking");
      t.mock.timers.tick(1);
      await settle();
    }
    assert.equal(await w.send(ORDINARY), "sent");
    assert.equal(await w.call(ORDINARY), "Automatic");
    await known();
    assert.equal(await w.call(KNOWN), "EncryptedOnly");

    // The server says it of one this device did not know
    w.client.applyServerProtectedMode(LATER, true, true);
    assert.equal(await w.send(LATER), "protected-server");
    assert.equal(await w.call(LATER), "EncryptedOnly");

    // Read later: it counts from then on. Control: stop asking
    w.shell.capability = async () => 7;
    w.shell.map = async () => ({
      account: "this",
      servers: [{ server_id: ORDINARY, pinned: true, channel_ids: [] }],
    });
    for (let s = 0; s < 95 && w.list.problem !== null; s++) {
      t.mock.timers.tick(1_000);
      await settle();
    }
    if (atOnce) t.mock.timers.tick(60_000);
    await settle();
    assert.equal(await w.send(ORDINARY), "protected-server");
    assert.equal(await w.call(ORDINARY), "EncryptedOnly");
    w.list.close();
  });
}

// Control: hold the one server back without an end, or none at all.
test("a server that comes later, with a store that stopped answering, waits as long and no longer", async (t) => {
  const w = world(t, {
    capability: async () => 7,
    map: async () => ({ account: "other", servers: [] }),
  });
  await w.list.read(ME, [ORDINARY, KNOWN]);
  assert.equal(await w.send(ORDINARY), "sent");
  w.shell.map = never;
  assert.equal(await w.send(LATER), "server-checking");
  assert.equal(await w.call(LATER), "waits");
  assert.equal(await w.send(ORDINARY), "sent", "the others don't wait");
  t.mock.timers.tick(SERVER_LIST_WAIT_MS);
  await settle();
  assert.equal(await w.send(LATER), "sent");
  assert.equal(await w.call(LATER), "Automatic");
  assert.equal(await w.send(KNOWN), "protected-server");
  w.list.close();
});
