// Objects from a Solid store on their way into the Linux app's engine.
//
// Electron's context bridge copies every argument the way `structuredClone`
// does, and both refuse a proxy. A Solid store hands out proxies, so a message
// row passed on as it came stopped every decrypt in the Linux app.
//
//  P1  `plainCopy` itself, over a REAL `solid-js/store`;
//  P2  the REAL `ElectronTransport` (lifted out of `e2ee.ts`, which Node can't
//      load) against a bridge that refuses proxies: every command of the text
//      plane, and the file and direct message commands with bytes;
//  P3  the REAL `#protectedRow`: the row it gives can be cloned on its own.
//
// Run: node --test --conditions=browser components/client/plainArgs.test.ts
// `PLAIN_ARGS_E2EE_TS=<path>` reads another copy of `e2ee.ts`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { createStore } from "solid-js/store";

import { plainCopy } from "./plainArgs.ts";
import { TEXT_SERVER_COMMANDS } from "./protectedServerTypes.ts";
import {
  TEXT_ATTACHMENT_COMMANDS,
  TEXT_CHUNKED_COMMANDS,
  TEXT_COMMANDS,
  TEXT_RECOVERY_COMMANDS,
} from "./protectedTextTypes.ts";

const SRC = readFileSync(
  process.env.PLAIN_ARGS_E2EE_TS || new URL("./e2ee.ts", import.meta.url),
  "utf8",
);

type Args = Record<string, unknown>;

/** `value` as a store hands it out: a proxy, and one for every object in it. */
function fromStore<T extends object>(value: T): T {
  const [store] = createStore({ value });
  return store.value;
}

const ENCRYPTED = {
  v: 1,
  group_id: "group",
  epoch: 3,
  sender_device_id: "device",
  nonce: "bm9uY2U=",
  ciphertext: "Y2lwaGVy",
  sig: "c2ln",
};
const LIST = { version: 2, body: "body", signature: "sig" };
const DEVICE = { user_id: "user", device_id: "device" };
const JOIN = { user_id: "user", device_id: "device", intent: { rejoin: true } };
const NAMES = {
  channelName: "general",
  displayNames: [{ user_id: "user", name: "Ann" }],
};
const SERVER_NAMES = {
  serverName: "Night Owls",
  channelNames: [{ channel_id: "channel", name: "general" }],
  displayNames: [{ user_id: "user", name: "Ann" }],
  deviceNames: [{ device_id: "device", name: "Laptop" }],
};
const FILE = { channelId: "channel", messageId: "message", idx: 0 };

/** Every command of the text plane with every object its arguments can hold. */
const TEXT_ARGS: Record<string, Args> = {
  e2ee_text_group_create: { channelId: "channel", supersedes: null },
  e2ee_text_join: { groupId: "group", generation: 0 },
  e2ee_text_admit: { request: JOIN, claimed: { device: DEVICE, keys: ["k"] } },
  e2ee_text_process: { envelope: { type: "commit", data: { epoch: 3 } } },
  e2ee_text_commit_won: { rejoinIntents: [JOIN], removedReasons: [DEVICE] },
  e2ee_text_commit_lost: { groupId: "group" },
  e2ee_text_pending_commit: { groupId: "group" },
  e2ee_text_encrypt: { text: "hi", replies: ["message"], attachments: ["a"] },
  e2ee_text_decrypt: {
    channelId: "channel",
    messageId: "message",
    encrypted: ENCRYPTED,
    live: true,
    blobIds: ["blob"],
  },
  e2ee_text_seat_list_sign: { ...NAMES, seats: ["user"], serverList: LIST },
  e2ee_text_seat_list_verify: { list: LIST, handovers: [LIST] },
  e2ee_text_owner_pin_state: { channelId: "channel" },
  e2ee_text_owner_confirm_change: { ...NAMES, channelId: "channel" },
  e2ee_text_owner_handover_sign: { ...NAMES, toDeviceId: "device" },
  e2ee_text_authority_sign: { ...NAMES, ownerDevices: ["device"] },
  e2ee_text_remove: {
    targets: [DEVICE],
    rejoinIntent: JOIN,
    pendingRemovalUsers: ["user"],
    pendingDeviceTargets: [DEVICE],
  },
  e2ee_text_update: { groupId: "group" },
  e2ee_text_state: { channelId: "channel" },
  e2ee_text_mark_left: { groupId: "group", reason: "not_member" },
  e2ee_text_pin_own_devices: { userId: "user", devices: [{ keys: ["k"] }] },
  e2ee_mls_group_kind: { groupId: "group" },
  e2ee_text_history_link_build: { epoch: 3, candidates: [LIST] },
  e2ee_text_history_import: {
    session: null,
    steps: [{ epoch: 3, links: [LIST], probes: [{ encrypted: ENCRYPTED }] }],
  },
  e2ee_text_seat_list_recover_preview: { input: { lists: [LIST] } },
  e2ee_text_seat_list_recover_commit: { input: { seats: ["user"] } },
  e2ee_text_seat_list_recover_abandon: { input: { list: LIST } },
  e2ee_text_seat_list_recover_cancel: {},
  e2ee_text_recovery_capability: {},
  e2ee_text_attachment_ciphertext: { channelId: "channel", localId: "a" },
  e2ee_text_attachment_attach: { localId: "a", blobId: "blob" },
  e2ee_text_attachment_release: { channelId: "channel", cid: "cid" },
  e2ee_text_attachment_budget: { localIds: ["a"], replies: ["message"] },
  e2ee_text_attachment_fetch_target: FILE,
  e2ee_text_attachment_expected_len: FILE,
  e2ee_text_attachment_unavailable: FILE,
  e2ee_text_attachment_meta: { channelId: "channel", messageId: "message" },
  e2ee_text_attachment_export: FILE,
  e2ee_text_attachment_capability: {},
  e2ee_text_attachment_fetch_chunked: { ...FILE, target: { hosts: ["h"] } },
  e2ee_text_attachment_local_id: FILE,
  e2ee_text_attachment_save_chunked: FILE,
  e2ee_text_server_capability: {},
  e2ee_text_server_pin: { input: { channel_ids: ["channel"] } },
  e2ee_text_server_map: { userId: "user", serverIds: ["server"] },
  e2ee_text_server_seats_sign: {
    ...SERVER_NAMES,
    request: {
      kind: "seats",
      changes: [{ channel_id: "channel", seats: ["user"], server_list: LIST }],
    },
  },
  e2ee_text_server_owner_confirm: { serverId: "server", ...SERVER_NAMES },
  e2ee_text_server_recover_commit: {
    ...SERVER_NAMES,
    entries: [{ token: "token", seats: ["user"] }],
  },
};

/** The commands whose file goes as the raw body; the rest is in headers. */
const RAW_COMMANDS = [
  "e2ee_text_attachment_prepare",
  "e2ee_text_attachment_store",
];

/** The source from `from` up to the line that is only `end`. */
function lift(from: string, end: string): string {
  const at = SRC.indexOf(from);
  assert.ok(at >= 0, `e2ee.ts has no ${from}`);
  assert.equal(SRC.indexOf(from, at + 1), -1, `more than one ${from}`);
  const stop = SRC.indexOf(`\n${end}\n`, at);
  assert.ok(stop > at, `${from} has no end`);
  return SRC.slice(at, stop + end.length + 1);
}

/** Runs a class or function named `name` out of `code`, its types stripped. */
function evaluate<T>(
  code: string,
  name: string,
  scope: Record<string, unknown>,
): T {
  const js = `${stripTypeScriptTypes(code)}\nreturn ${name};`;
  return new Function(...Object.keys(scope), js)(...Object.values(scope)) as T;
}

interface Transport {
  invoke(
    command: string,
    args?: Args | Uint8Array,
    options?: { headers?: Record<string, string> },
  ): Promise<unknown>;
}

/** The real transport over a bridge that copies as Electron's does. */
function transport() {
  const got: { command: string; args: unknown }[] = [];
  const bridge = {
    invoke: async (command: string, args: unknown) => {
      got.push({ command, args: structuredClone(args) });
      return { ok: null };
    },
  };
  const Lifted = evaluate<new () => Transport>(
    lift("class ElectronTransport implements", "}"),
    "ElectronTransport",
    {
      window: { slogaShell: { e2ee: bridge } },
      Capacitor: { getPlatform: () => "web" },
      IS_MAIN_WINDOW: true,
      shellRefreshesBackup: () => false,
      prepareArgsOf: (headers: Args) => ({ ...headers }),
      storeArgsOf: (headers: Args) => ({ ...headers }),
      pushOffset: Number,
      plainCopy,
    },
  );
  return { transport: new Lifted(), got };
}

test("control: a real store object can't be cloned, a copy of it can", () => {
  const stored = fromStore(ENCRYPTED);
  assert.throws(() => structuredClone(stored), { name: "DataCloneError" });
  assert.throws(() => structuredClone({ encrypted: stored }));
  assert.throws(() => structuredClone(fromStore(["blob"])));
  assert.deepEqual(structuredClone(plainCopy(stored)), ENCRYPTED);
});

test("P1: every object and array is copied, however deep, and nothing is lost", () => {
  const value = {
    none: null,
    missing: undefined,
    list: [{ inner: [1, "two", null] }, []],
    flag: false,
  };
  const copy = plainCopy(fromStore(value));
  assert.deepEqual(structuredClone(copy), value);
  assert.ok("missing" in copy);
  // A copy in an ordinary object, as callers build their arguments
  assert.deepEqual(structuredClone(plainCopy({ a: [fromStore(value)] })), {
    a: [value],
  });
  // An own key named like the prototype stays a key
  const odd = JSON.parse('{"__proto__":{"a":1}}') as object;
  assert.deepEqual(Object.keys(plainCopy(odd)), ["__proto__"]);
});

test("P1: bytes, blobs and the like are passed on as they are", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const kept = [bytes, bytes.buffer, new Blob(["x"]), new Date(0), new Map()];
  for (const value of kept) {
    assert.equal(plainCopy(value), value);
    assert.equal(plainCopy({ body: value }).body, value);
  }
  for (const value of ["a", 1, true, null, undefined, 1n]) {
    assert.equal(plainCopy(value), value);
  }
});

test("P2: the table names every command of the text plane", () => {
  const missing = [
    ...TEXT_COMMANDS,
    ...TEXT_RECOVERY_COMMANDS,
    ...TEXT_ATTACHMENT_COMMANDS,
    ...TEXT_CHUNKED_COMMANDS,
    ...TEXT_SERVER_COMMANDS,
  ].filter((c) => !(c in TEXT_ARGS) && !RAW_COMMANDS.includes(c));
  assert.deepEqual(missing, []);
});

test("P2: every text command reaches the Linux shell with arguments from a store", async () => {
  const refused: string[] = [];
  for (const [command, args] of Object.entries(TEXT_ARGS)) {
    const { transport: shell, got } = transport();
    try {
      await shell.invoke(command, fromStore(args));
    } catch {
      refused.push(command);
      continue;
    }
    assert.deepEqual(got, [{ command, args }]);
  }
  assert.deepEqual(refused, []);
});

test("P2: the same for a command that is no text command", async () => {
  const { transport: shell, got } = transport();
  const args = { peerUserId: "user", devices: [{ keys: ["k"] }] };
  await shell.invoke("e2ee_encrypt", { ...fromStore(args) });
  assert.deepEqual(got, [{ command: "e2ee_encrypt", args }]);
});

test("P2: a file's bytes still go as bytes", async () => {
  const body = new Uint8Array([1, 2, 3]);
  for (const command of RAW_COMMANDS) {
    const { transport: shell, got } = transport();
    await shell.invoke(command, body, { headers: { "x-name": "a" } });
    assert.deepEqual(got, [{ command, args: { "x-name": "a", body } }]);
  }
  const { transport: shell, got } = transport();
  await shell.invoke("anything", { body });
  assert.ok((got[0].args as { body: unknown }).body instanceof Uint8Array);
  await shell.invoke("e2ee_text_recovery_capability");
  assert.equal(got[1].args, undefined);
});

test("P3: a message row can be cloned as the bridge gives it to the manager", () => {
  const rowOf = evaluate<(message: unknown) => object>(
    lift("  #protectedRow(message: Message)", "  }").replace(
      "  #protectedRow(message: Message): ProtectedMessageRow {",
      "function rowOf(message) {",
    ),
    "rowOf",
    { plainCopy },
  );
  // As the SDK gives it: the payload from the store, the blob ids copied
  const message = {
    id: "message",
    channelId: "channel",
    authorId: "user",
    nonce: "cid",
    encrypted: fromStore(ENCRYPTED),
    blobIds: ["blob"],
  };
  assert.deepEqual(structuredClone(rowOf(message)), {
    ...message,
    encrypted: ENCRYPTED,
  });
  assert.deepEqual(rowOf({ id: "message", channelId: "channel" }), {
    id: "message",
    channelId: "channel",
    authorId: "",
    nonce: null,
    encrypted: null,
    blobIds: [],
  });
});
