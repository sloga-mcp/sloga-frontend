// Unit spec for the way out of a direct message locked on the website by
// its encrypted mark. Run with Node's built-in runner from packages/client:
//   node --test --conditions=browser src/interface/channels/dmMarkClear.test.ts
// Declared test count: 18 (the runner also exits 0 when it finds no tests
// at all, so compare this against its pass count).
//
// Focus: which chats the mark alone locks (over the whole input space,
// against an expectation written as plain facts); the own device list read
// into "no device", "has devices" or "unreadable"; the order of the clear
// (the Encrypted-only settings and the device list before any ticket, the
// ticket before the request, the store told only after a 2xx); each
// refusal; and the lock following the marks store as it answers (a late
// load shows it, a clear removes it).
//
// `DM_MARK_CLEAR_UNDER_TEST=<path>` loads another copy of the module (for
// failing controls).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createComputed, createMemo, createRoot } from "solid-js";
import type { Channel, Client } from "stoat.js";

import {
  bindDmMarksSource,
  dmMarks,
} from "../../../components/client/dmMarks.ts";
import { chatPanelFor } from "../../../components/client/encryptedOnlyChat.ts";
import { buildPlainWriteInput } from "../../../components/client/encryptedOnlyGuard.ts";
import { bindLatchAccount } from "../../../components/client/encryptedOnlyLatch.ts";
import type {
  DeviceState,
  PeerFlag,
  PlainWriteInput,
} from "../../../components/client/encryptedOnlyPolicy.ts";

import type * as Module from "./dmMarkClear.ts";

const mod: typeof Module = await import(
  process.env.DM_MARK_CLEAR_UNDER_TEST
    ? pathToFileURL(process.env.DM_MARK_CLEAR_UNDER_TEST).href
    : "./dmMarkClear.ts"
);
const {
  clearDmMark,
  hasNoDevice,
  markLocksChat,
  outcomeHidesOffer,
  ownDevicesFrom,
  readOwnDevices,
} = mod;

const BOOLS = [false, true];

// ---- which chats the mark locks ---------------------------------------------

/** Every input the panel can see, for every kind of chat. */
function* inputs(): Generator<PlainWriteInput> {
  const devices: DeviceState[] = ["ready", "not-set-up", "web"];
  const peerFlags: PeerFlag[] = ["on", "off", "absent"];
  for (const channel of ["dm", "group", "saved", "server"] as const)
    for (const latched of BOOLS)
      for (const peerFlag of peerFlags)
        for (const peerRemembered of BOOLS)
          for (const device of devices)
            for (const encrypted of BOOLS)
              for (const dmMarked of BOOLS)
                for (const dmPlainConsented of BOOLS)
                  for (const groupMarked of BOOLS)
                    yield {
                      latched,
                      channel,
                      peerFlag,
                      peerRemembered,
                      groupMarked,
                      groupRemembered: false,
                      device,
                      encrypted,
                      advert: "enforced",
                      dmMarked,
                      dmPlainConsented,
                    };
}

test("the mark alone locks a direct message on the website, and nothing else does", () => {
  let locked = 0;
  for (const input of inputs()) {
    const expected =
      input.channel === "dm" &&
      input.device === "web" &&
      input.dmMarked &&
      !input.dmPlainConsented &&
      !input.latched &&
      input.peerFlag !== "on";
    if (expected) locked++;
    assert.equal(markLocksChat(input), expected, JSON.stringify(input));
  }
  assert.ok(locked > 0, "the sweep reached a locked chat");
});

// ---- the own device list ----------------------------------------------------

test("an answer of the device list reads as listed, switched off or unreadable", () => {
  assert.deepEqual(ownDevicesFrom(true, []), { kind: "listed", count: 0 });
  assert.deepEqual(ownDevicesFrom(true, [{ device_id: "D1" }, {}]), {
    kind: "listed",
    count: 2,
  });
  assert.deepEqual(ownDevicesFrom(true, { devices: [] }), {
    kind: "unreadable",
  });
  assert.deepEqual(
    ownDevicesFrom(false, { type: "FeatureDisabled", feature: "e2ee" }),
    { kind: "e2ee-off" },
  );
  for (const body of [
    { type: "FeatureDisabled", feature: "e2ee_dm_mark" },
    { type: "FeatureDisabled" },
    { type: "InternalError" },
    [],
    null,
    "nope",
  ]) {
    assert.deepEqual(
      ownDevicesFrom(false, body),
      { kind: "unreadable" },
      JSON.stringify(body),
    );
  }
});

test("reading the device list never rejects", async () => {
  const answer = (status: number, body: unknown) => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

  assert.deepEqual(await readOwnDevices(answer(200, [])), {
    kind: "listed",
    count: 0,
  });
  assert.deepEqual(
    await readOwnDevices(
      answer(400, { type: "FeatureDisabled", feature: "e2ee" }),
    ),
    { kind: "e2ee-off" },
  );
  assert.deepEqual(
    await readOwnDevices(() =>
      Promise.resolve(new Response("<html>502</html>", { status: 502 })),
    ),
    { kind: "unreadable" },
  );
  assert.deepEqual(
    await readOwnDevices(() => Promise.reject(new TypeError("offline"))),
    { kind: "unreadable" },
  );
  assert.deepEqual(
    await readOwnDevices(() => {
      throw new Error("no client");
    }),
    { kind: "unreadable" },
  );
});

test("only an empty list or switched-off encryption counts as no device", () => {
  assert.equal(hasNoDevice(undefined), false, "still reading");
  assert.equal(hasNoDevice({ kind: "listed", count: 0 }), true);
  assert.equal(hasNoDevice({ kind: "listed", count: 1 }), false);
  assert.equal(hasNoDevice({ kind: "e2ee-off" }), true);
  assert.equal(hasNoDevice({ kind: "unreadable" }), false);
});

test("an outcome hides the offer only for a device or switched-off marks", () => {
  assert.equal(outcomeHidesOffer({ kind: "has-device" }), true);
  assert.equal(outcomeHidesOffer({ kind: "switched-off" }), true);
  for (const outcome of [
    { kind: "cleared" },
    { kind: "cancelled" },
    { kind: "unreadable" },
    { kind: "refused", side: "sender" },
    { kind: "failed", error: new Error("x") },
  ] as Module.ClearOutcome[]) {
    assert.equal(outcomeHidesOffer(outcome), false, outcome.kind);
  }
});

// ---- the clear --------------------------------------------------------------

type Setup = {
  own?: boolean;
  peer?: boolean;
  devices?: Module.OwnDevices | Promise<Module.OwnDevices>;
  state?: "unknown" | "off" | "on";
  ticket?: string | undefined;
  clearError?: unknown;
  /** Runs when the device list is read */
  onDevices?: () => void;
};

/** The app's side of a clear, recording every step */
function harness(setup: Setup = {}) {
  const log: string[] = [];
  const flags = { own: setup.own ?? false, peer: setup.peer ?? false };
  const deps: Module.ClearDeps = {
    ownEncryptedOnly: () => flags.own,
    peerEncryptedOnly: () => flags.peer,
    readOwnDevices: async () => {
      log.push("devices");
      setup.onDevices?.();
      return setup.devices ?? { kind: "listed", count: 0 };
    },
    loadMarks: async () => {
      log.push("load");
    },
    marksState: () => setup.state ?? "on",
    askTicket: async () => {
      log.push("ticket");
      return "ticket" in setup ? setup.ticket : "T1";
    },
    clear: async (ticket) => {
      log.push(`clear:${ticket}`);
      if (setup.clearError !== undefined) throw setup.clearError;
    },
    noteCleared: () => {
      log.push("noteCleared");
    },
  };
  return { deps, log, flags };
}

test("no device: devices, marks, ticket, request, then the store is told", async () => {
  const h = harness();
  assert.deepEqual(await clearDmMark(h.deps), { kind: "cleared" });
  assert.deepEqual(h.log, [
    "devices",
    "load",
    "ticket",
    "clear:T1",
    "noteCleared",
    "load",
  ]);
});

test("encryption switched off on the server counts as no device", async () => {
  const h = harness({ devices: { kind: "e2ee-off" } });
  assert.deepEqual(await clearDmMark(h.deps), { kind: "cleared" });
  assert.ok(h.log.includes("clear:T1"));
});

test("a device on the account: no ticket, no request", async () => {
  const h = harness({ devices: { kind: "listed", count: 1 } });
  assert.deepEqual(await clearDmMark(h.deps), { kind: "has-device" });
  assert.deepEqual(h.log, ["devices"]);
});

test("an unreadable device list: no ticket, no request", async () => {
  const h = harness({ devices: { kind: "unreadable" } });
  assert.deepEqual(await clearDmMark(h.deps), { kind: "unreadable" });
  assert.deepEqual(h.log, ["devices"]);
});

test("Encrypted-only on either account is refused before any request or ticket", async () => {
  const own = harness({ own: true });
  assert.deepEqual(await clearDmMark(own.deps), {
    kind: "refused",
    side: "sender",
  });
  assert.deepEqual(own.log, []);

  const peer = harness({ peer: true });
  assert.deepEqual(await clearDmMark(peer.deps), {
    kind: "refused",
    side: "recipient",
  });
  assert.deepEqual(peer.log, []);
});

test("Encrypted-only turned on while the device list is read is refused before the ticket", async () => {
  for (const [key, side] of [
    ["peer", "recipient"],
    ["own", "sender"],
  ] as const) {
    const h = harness();
    h.deps.readOwnDevices = async () => {
      h.log.push("devices");
      h.flags[key] = true;
      return { kind: "listed", count: 0 };
    };
    assert.deepEqual(await clearDmMark(h.deps), { kind: "refused", side });
    assert.equal(h.log.includes("ticket"), false, key);
    assert.equal(
      h.log.some((step) => step.startsWith("clear:")),
      false,
    );
  }
});

test("the ticket is asked only once the device list has answered", async () => {
  let answer!: (devices: Module.OwnDevices) => void;
  const h = harness({
    devices: new Promise((resolve) => {
      answer = resolve;
    }),
  });
  const running = clearDmMark(h.deps);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(h.log, ["devices"], "nothing after the pending read");

  answer({ kind: "listed", count: 0 });
  assert.deepEqual(await running, { kind: "cleared" });
  assert.ok(h.log.indexOf("ticket") > h.log.indexOf("devices"));
});

test("marks switched off on the server: no ticket", async () => {
  const h = harness({ state: "off" });
  assert.deepEqual(await clearDmMark(h.deps), { kind: "switched-off" });
  assert.deepEqual(h.log, ["devices", "load"]);
});

test("the ticket prompt closed: no request", async () => {
  const h = harness({ ticket: undefined });
  assert.deepEqual(await clearDmMark(h.deps), { kind: "cancelled" });
  assert.deepEqual(h.log, ["devices", "load", "ticket"]);
});

test("the request refused: switched off, a device, Encrypted-only, anything else", async () => {
  const cases: [unknown, Module.ClearOutcome][] = [
    [
      { type: "FeatureDisabled", feature: "e2ee_dm_mark" },
      { kind: "switched-off" },
    ],
    [
      JSON.stringify({ type: "EncryptionRequired", side: "dm" }),
      { kind: "has-device" },
    ],
    [
      { type: "EncryptionRequired", side: "sender" },
      { kind: "refused", side: "sender" },
    ],
    [
      { type: "EncryptionRequired", side: "recipient" },
      { kind: "refused", side: "recipient" },
    ],
  ];
  for (const [error, expected] of cases) {
    const h = harness({ clearError: error });
    assert.deepEqual(await clearDmMark(h.deps), expected, String(error));
    assert.equal(h.log.includes("noteCleared"), false, "store not told");
  }

  const other = { type: "InvalidToken" };
  const h = harness({ clearError: other });
  const outcome = await clearDmMark(h.deps);
  assert.equal(outcome.kind, "failed");
  assert.equal((outcome as { error: unknown }).error, other);
  assert.equal(h.log.includes("noteCleared"), false);
});

test("a step that throws ends as a failure, never a rejection", async () => {
  const h = harness();
  const boom = new Error("no MFA");
  h.deps.askTicket = async () => {
    throw boom;
  };
  assert.deepEqual(await clearDmMark(h.deps), { kind: "failed", error: boom });
});

// ---- the lock follows the marks store ---------------------------------------

const ME = "01MEAAAAAAAAAAAAAAAAAAAAAA";
const PEER = "01PEERAAAAAAAAAAAAAAAAAAAA";
const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";

const items = new Map<string, string>();

beforeEach(() => {
  items.clear();
  bindLatchAccount(undefined);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
  });
});

/** A website client (no encryption adapter) in one direct message */
function webClient(peerEncryption: boolean): { client: Client; dm: Channel } {
  const dm = {
    id: DM,
    type: "DirectMessage",
    recipientIds: new Set([ME, PEER]),
    e2eeOnly: false,
  };
  const users = new Map([
    [ME, { id: ME, e2eeOnly: false }],
    [PEER, { id: PEER, e2eeOnly: false, e2eeEnabled: peerEncryption }],
  ]);
  const client = {
    user: users.get(ME),
    users,
    channels: new Map([[DM, dm]]),
    configuration: undefined,
  };
  return { client: client as unknown as Client, dm: dm as unknown as Channel };
}

test("a late load shows the lock and its way out; a clear removes both", async () => {
  const store = dmMarks();
  store.reset();
  const { client, dm } = webClient(false);
  const panels: (string | null)[] = [];
  const locks: boolean[] = [];

  await createRoot(async (dispose) => {
    const panel = createMemo(() =>
      chatPanelFor(buildPlainWriteInput(client, dm), true),
    );
    const locked = createMemo(() =>
      markLocksChat(buildPlainWriteInput(client, dm)),
    );
    createComputed(() => panels.push(panel()));
    createComputed(() => locks.push(locked()));

    bindDmMarksSource(async () => [DM]);
    await store.load();
    store.noteCleared(DM);
    bindDmMarksSource(async () => []);
    await store.load();
    dispose();
  });

  assert.deepEqual(panels, [null, "open-app", null]);
  assert.deepEqual(locks, [false, true, false]);
  store.reset();
  bindDmMarksSource(undefined);
});

test("while the marks are unknown a likely encrypted chat is not locked, before or after the server says off", async () => {
  const store = dmMarks();
  store.reset();
  const { client, dm } = webClient(true);
  const locks: boolean[] = [];

  await createRoot(async (dispose) => {
    const locked = createMemo(() =>
      markLocksChat(buildPlainWriteInput(client, dm)),
    );
    createComputed(() => locks.push(locked()));
    bindDmMarksSource(() =>
      Promise.reject({ type: "FeatureDisabled", feature: "e2ee_dm_mark" }),
    );
    await store.load();
    dispose();
  });

  assert.deepEqual(locks, [false]);
  store.reset();
  bindDmMarksSource(undefined);
});
