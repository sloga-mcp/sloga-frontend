// Spec for the snapshot store of a client, run with Node's built-in runner
// from packages/client:
//   node --conditions=browser --test components/client/protectedServerStore.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffect, createRoot } from "solid-js";
import type { Client } from "stoat.js";

import {
  channelAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import {
  readSeatAsked,
  seatAskSent,
  writeSeatAsked,
} from "./protectedServerNotice.ts";
import {
  channelTiedTo,
  installServerSnapshots,
  protectedShieldServer,
  serverOfChannel,
  serverSnapshotsOf,
} from "./protectedServerStore.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A client with these pinned servers, and what each says of its channels. */
async function rig(
  t: { mock: { method: typeof import("node:test").mock.method } },
  over: {
    pinned: string[];
    named: Record<string, string>;
    remembered?: Record<string, string>;
    lists?: Record<string, string[]>;
    /** Channels in each server's own list, as the SDK holds it. */
    listing?: Record<string, string[]>;
    /** The Protected server of a channel's thread parent. */
    parents?: Record<string, string>;
    /** The parent channel of a thread. */
    threads?: Record<string, string>;
    types?: Record<string, string>;
    /** Servers this person has no seat in. */
    seatless?: string[];
  },
) {
  const { pinned, named, remembered = {}, lists = {} } = over;
  const { listing = {}, parents = {}, types = {}, threads = {} } = over;
  const { seatless = [] } = over;
  const followed: string[] = [];
  const on = new Map<string, (server?: { id: string }) => void>();
  let onEvent: (event: unknown) => void = () => undefined;
  const asked: string[] = [];
  const servers = [...new Set([...pinned, ...Object.values(named)])];
  const client = {
    user: { id: "ME" },
    servers: {
      toList: () => servers.map((id) => ({ id })),
      has: (id: string) => servers.includes(id),
    },
    channels: {
      toList: () =>
        Object.entries(named).map(([id, serverId]) => ({ id, serverId })),
      get: (id: string) =>
        named[id] === undefined && types[id] === undefined
          ? undefined
          : {
              id,
              serverId: named[id],
              type: types[id],
              parentChannelId: threads[id],
            },
    },
    // As the SDK answers, by object, memory, parent and list
    pinnedServerOf: (id: string) =>
      [
        named[id],
        remembered[id],
        parents[id],
        ...Object.keys(listing).filter((s) => listing[s].includes(id)),
      ].find((s) => s !== undefined && pinned.includes(s)),
    isListedBy: (server: string, id: string) => {
      followed.push(id);
      return listing[server]?.includes(id) === true;
    },
    protectedServers: {
      gate: "open",
      any: pinned.length > 0,
      has: (id: string) => pinned.includes(id),
      serverOf: (id: string) => remembered[id],
    },
    isProtectedChannel: () => true,
    authenticationHeader: ["X", "y"],
    options: { baseURL: "" },
    on: (name: string, fn: (server?: { id: string }) => void) =>
      void on.set(name, fn),
    events: {
      on: (_: string, fn: (event: unknown) => void) => (onEvent = fn),
    },
  } as unknown as Client;
  t.mock.method(globalThis, "fetch", (async (url: string) => {
    const id = url.split("/")[2];
    asked.push(id);
    return {
      status: 200,
      json: async () =>
        // Seated, also where the server names no channel this person can see
        stateAnswer(
          id,
          (lists[id] ?? []).map((c) => channelAnswer(c)),
          {
            self_seated: !seatless.includes(id),
          },
        ),
    };
  }) as never);
  const end = installServerSnapshots(client);
  const store = serverSnapshotsOf(client)?.store;
  on.get("ready")?.();
  for (const id of servers) store?.readNow(id);
  // The store reads on a timer of 0 ms
  await new Promise((resolve) => setTimeout(resolve, 5));
  await settle();
  return {
    client,
    store,
    asked,
    followed,
    end,
    event: (e: unknown) => onEvent(e),
    left: (id: string) => on.get("serverDelete")?.({ id }),
  };
}

// Controls: drop `forgetAsked` where a server is read, or where it is left;
// or forget whenever a server is read: each fails.
test("a request for a seat is forgotten once there is a seat, and when the server is left", async (t) => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  const now = Date.now();
  const remembered = (server: string) =>
    readSeatAsked(storage, "ME", server, undefined) !== null;
  const servers = ["P", "Q", "R"];
  for (const id of servers) {
    writeSeatAsked(storage, "ME", id, seatAskSent(now), {
      nowMs: now,
      joinedAtMs: undefined,
    });
  }
  const seatless = ["Q", "R"];
  const r = await rig(t, { pinned: servers, named: {}, seatless });
  try {
    assert.deepEqual(servers.map(remembered), [false, true, true]);
    // The owner gives one
    seatless.shift();
    r.store?.readNow("Q");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
    assert.deepEqual(servers.map(remembered), [false, false, true]);
    r.left("R");
    assert.deepEqual(servers.map(remembered), [false, false, false]);
  } finally {
    r.end();
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

// Control: take the remembered server first whether it is Protected or not,
// and this fails: the channel has no server's shield at all.
test("a channel held under one server and remembered under another has the Protected one's shield", async (t) => {
  const r = await rig(t, {
    pinned: ["P", "Q"],
    named: { A: "P", B: "O", C: "Q" },
    remembered: { A: "O", B: "P", C: "P" },
    lists: { P: ["A"], Q: [] },
  });
  try {
    const a = protectedShieldServer(r.client, "A");
    assert.equal(a?.snapshot?.server_id, "P");
    assert.equal(a?.snapshot?.conflicts.size, 0);
    assert.equal(
      protectedShieldServer(r.client, "B")?.snapshot?.server_id,
      "P",
    );
    // Both are Protected ones
    const c = protectedShieldServer(r.client, "C");
    assert.equal(c?.snapshot?.conflicts.get("C"), "other_server");
    assert.equal(protectedShieldServer(r.client, "NONE"), undefined);
  } finally {
    r.end();
  }
});

// Control: go by the channel's own object, and this fails.
test("a channel a Protected server lists and whose object names another one is in conflict", async (t) => {
  const r = await rig(t, {
    pinned: ["P"],
    named: { A: "P", B: "O" },
    lists: { P: ["A", "B"] },
  });
  try {
    assert.deepEqual(serverOfChannel(r.client, "A"), {
      serverId: "P",
      conflict: false,
    });
    assert.deepEqual(serverOfChannel(r.client, "B"), {
      serverId: "P",
      conflict: true,
    });
    const b = protectedShieldServer(r.client, "B");
    assert.equal(b?.snapshot?.conflicts.get("B"), "other_server");
    assert.equal(r.store?.snapshotOf("P")?.conflicts.size, 0, "a copy");
    // A change of it is one of the Protected server too
    assert.equal(r.store?.changing("P"), false);
    r.event({ type: "ProtectedChannelChanged", id: "B" });
    assert.equal(r.store?.changing("P"), true);
  } finally {
    r.end();
  }
});

// Control: leave out what the SDK knows of the channel, the other listing
// servers, or the channels that name no server, and this fails.
test("a channel only a Protected server's own list or its thread parent claims counts as that server's", async (t) => {
  const r = await rig(t, {
    pinned: ["P", "Q"],
    named: { A: "P", O1: "O", O2: "O", Q1: "Q", T: "O" },
    listing: { P: ["A", "NEW", "O1", "Q1", "DM"], O: ["O2"] },
    parents: { T: "P" },
    types: { DM: "DirectMessage", A: "TextChannel", O2: "TextChannel" },
  });
  try {
    const of = (id: string) => {
      const { serverId, conflict } = serverOfChannel(r.client, id);
      return [serverId, conflict];
    };
    assert.deepEqual(of("A"), ["P", false]);
    assert.deepEqual(of("NEW"), ["P", false], "not loaded yet");
    assert.deepEqual(of("O1"), ["P", true]);
    assert.deepEqual(of("T"), ["P", true], "a thread of its channel");
    assert.deepEqual(of("Q1"), ["Q", true], "two Protected ones");
    assert.deepEqual(of("DM"), ["P", true], "a private chat");
    const shield = protectedShieldServer(r.client, "O1");
    assert.equal(shield?.snapshot?.server_id, "P");
    assert.equal(shield?.snapshot?.conflicts.get("O1"), "other_server");
    // An ordinary one follows no list
    r.followed.length = 0;
    assert.deepEqual(of("O2"), ["O", false]);
    assert.deepEqual(r.followed, []);
  } finally {
    r.end();
  }
});

// Control: leave `boundOwner` out, or give it as undefined.
test("the shield is told the owner this device holds for the server, and only that one", async (t) => {
  const r = await rig(t, { pinned: ["P"], named: { A: "P" } });
  try {
    const bridge = (owner: string | undefined) =>
      Object.assign(r.client, {
        e2ee: {
          protectedServerCanBind: () => true,
          protectedServerListOwed: () => false,
          protectedServerBoundOwner: (id: string) =>
            id === "P" ? owner : undefined,
        },
      });
    bridge("O");
    assert.equal(protectedShieldServer(r.client, "A")?.boundOwner, "O");
    bridge(undefined);
    assert.equal("boundOwner" in protectedShieldServer(r.client, "A")!, false);
  } finally {
    r.end();
  }
});

// Control: go by the channel's object alone, or leave out the memory, the
// lists or the thread parent, and this fails.
test("a channel is tied to every server its object, this device, a list or its parent names", async (t) => {
  const r = await rig(t, {
    pinned: [],
    named: { OWN: "NEW", KEPT: "O", LISTED: "O", T: "O", T2: "O", F: "O", X: "O" },
    remembered: { KEPT: "NEW", F: "NEW" },
    listing: { NEW: ["LISTED", "UNLOADED"], O: ["X"] },
    threads: { T: "LISTED", T2: "F" },
  });
  r.end();
  const servers = [{ id: "NEW" }, { id: "O" }];
  Object.assign(r.client.servers, { toList: () => servers });
  const tied = (id: string) => channelTiedTo(r.client, id, (s) => s === "NEW");
  for (const id of ["OWN", "KEPT", "LISTED", "UNLOADED", "T", "T2"]) {
    assert.equal(tied(id), true, id);
  }
  assert.equal(tied("X"), false);
  assert.equal(tied("GONE"), false);
});

// Control: follow every reading, or none, and this fails.
test("whose a channel is, is worked out again only when a server names it", async (t) => {
  const lists: Record<string, string[]> = { P: ["A"] };
  const r = await rig(t, { pinned: ["P"], named: { A: "P", X: "O" }, lists });
  let runs = 0;
  let last: unknown;
  const stop = createRoot((dispose) => {
    createEffect(() => {
      runs++;
      last = serverOfChannel(r.client, "X");
    });
    return dispose;
  });
  const read = async () => {
    r.store?.readNow("P");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
  };
  try {
    await settle();
    const before = runs;
    await read();
    assert.equal(runs, before);
    lists.P = ["A", "B"];
    await read();
    assert.equal(runs, before, "another channel");
    lists.P = ["A", "X"];
    await read();
    assert.equal(runs, before + 1);
    assert.deepEqual(last, { serverId: "P", conflict: true });
    lists.P = ["A"];
    await read();
    assert.deepEqual(last, { serverId: "O", conflict: false });
  } finally {
    stop();
    r.end();
  }
});

test("two Protected servers that were never read are a conflict all the same", async (t) => {
  const r = await rig(t, {
    pinned: ["P", "Q"],
    named: { C: "Q" },
    remembered: { C: "P" },
  });
  r.end();
  const bare = { ...r.client } as Client;
  const c = protectedShieldServer(bare, "C");
  assert.equal(c?.snapshot?.conflicts.get("C"), "other_server");
  assert.equal(c?.snapshot?.outdated, true);
});
