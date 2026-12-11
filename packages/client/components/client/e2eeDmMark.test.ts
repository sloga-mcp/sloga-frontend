// Encrypted direct message marks (dm_mark) against the REAL `E2EEBridge`,
// bundled with esbuild the way `e2eeEphemeralBridge.test.ts` does it, on a
// fake Tauri shell with a small fake core, a fake client and a stubbed
// `fetch`. The bundle also exports the app's marks store (`dmMarks.ts`) and
// the guard's builder, so a test sets the store's answer the way a connect
// does and reads the same instance the bridge reads. Nothing here reaches a
// network.
//
// What it pins:
// - the body of a direct message text send carries `mark_dm` exactly when
//   an envelope goes to the peer, and a success adds the chat to the marked
//   set; no other POST to `/e2ee/messages` carries it;
// - in a marked chat where plain text was not chosen, no send or file
//   upload goes out unencrypted: each plain exit is refused, and the first
//   send is tried without its plaintext fallback;
// - without a mark (the marks switched off, or a list without the chat)
//   every one of those exits behaves as before.
//
// `E2EE_DMMARK_TS` swaps in another e2ee.ts and `E2EE_DMMARK_GUARD` another
// encryptedOnlyGuard.ts (both resolved against THIS directory's siblings),
// for the known-bad controls.
//
// Run: node --test --conditions=browser components/client/e2eeDmMark.test.ts
// Declared test count: 20
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SOURCE =
  process.env.E2EE_DMMARK_TS ||
  fileURLToPath(new URL("./e2ee.ts", import.meta.url));
const GUARD = process.env.E2EE_DMMARK_GUARD
  ? resolve(process.env.E2EE_DMMARK_GUARD)
  : undefined;

const SELF = "01SELF";
const PEER = "01PEER";
const DEV = "01DEVICE";
const DM = "01DMCHANNEL";
const LONE = "01DMNOPEER";
const GROUP = "01GROUPCHANNEL";
const T0 = 1_800_000_000_000;

type Json = Record<string, unknown>;

let requests: { method: string; path: string; body: unknown }[];

/** Envelopes for the peer's device and one more of our own. */
const TO_PEER = [
  { recipient_user_id: PEER, recipient_device_id: "PD", ciphertext: "p" },
  { recipient_user_id: SELF, recipient_device_id: "SD2", ciphertext: "s" },
];
/** Envelopes for our own other devices only. */
const OWN_ONLY = [
  { recipient_user_id: SELF, recipient_device_id: "SD2", ciphertext: "s" },
];

const payload = (envelopes: unknown[]) => ({
  device_id: DEV,
  protocol_version: 1,
  envelopes,
});

/** A small core: the answers a send, a downgrade and a delete need. */
class Native {
  args: { cmd: string; args: Json }[] = [];
  handlers = new Map<string, (args: Json) => unknown>();
  mode = "encrypt";
  envelopes: unknown[] = TO_PEER;
  next = 100;
  rows: Json[] = [];
  downgraded: string[] = [];
  pending: string[] = [];

  async run(cmd: string, args: Json): Promise<unknown> {
    this.args.push({ cmd, args });
    const handler = this.handlers.get(cmd);
    return handler ? await handler(args) : this.answer(cmd, args);
  }

  encrypted(): Json {
    return {
      message_id: `01ROW${this.next++}`,
      payload: payload(this.envelopes),
      revoked_devices: [],
    };
  }

  answer(cmd: string, args: Json): unknown {
    switch (cmd) {
      case "e2ee_is_provisioned":
        return true;
      case "e2ee_store_owner":
        return SELF;
      case "e2ee_status":
        return {
          enabled: true,
          published: true,
          device_id: DEV,
          protocol_version: 1,
        };
      case "e2ee_send_mode":
        return { mode: this.mode };
      case "e2ee_send_mode_group":
        return { mode: "encrypt" };
      case "e2ee_conversation_state":
        return {
          peer_user_id: args.peerUserId,
          encrypted_since: 1,
          devices: [{ device_id: "PD", status: "active", features: 1 }],
        };
      case "e2ee_encrypt":
      case "e2ee_encrypt_with":
      case "e2ee_encrypt_group":
      case "e2ee_encrypt_group_with": {
        const options = args.options as { mid?: string } | undefined;
        return {
          ...this.encrypted(),
          ...(options?.mid ? { mid: options.mid, sender_ts: Date.now() } : {}),
        };
      }
      case "e2ee_downgrade":
        // The core records the choice, pending until delivered, and the
        // chat reads plain from now on
        this.pending.push(args.conversationId as string);
        this.mode = "plaintext";
        return this.encrypted();
      case "e2ee_mark_downgrade_delivered": {
        const id = args.conversationId as string;
        this.pending = this.pending.filter((p) => p !== id);
        this.downgraded.push(id);
        return null;
      }
      case "e2ee_confirm_peer_downgrade":
        if (args.accept === true) {
          this.downgraded.push(args.conversationId as string);
          this.mode = "plaintext";
        }
        return null;
      case "e2ee_downgraded_conversations":
        return [...this.downgraded];
      case "e2ee_pending_downgrades":
        return [...this.pending];
      case "e2ee_history":
        return this.rows
          .filter((r) => r.conversation === args.peerUserId)
          .map((r) => ({ ...r }));
      case "e2ee_delete_for_everyone": {
        const mids = args.mids as string[];
        const gone = this.rows.filter((r) =>
          mids.includes(r.client_mid as string),
        );
        this.rows = this.rows.filter((r) => !gone.includes(r));
        return {
          mids,
          removed: gone.map((r) => [r.conversation, r.id]),
          payload: payload(this.envelopes),
          revoked_devices: [],
        };
      }
      case "e2ee_reconcile_devices":
        return { revoked: [], changed: [], new_devices: [] };
      case "e2ee_handle_receipts":
        return [];
      case "e2ee_sweep":
        return { removed: [], next_deadline_ms: null };
      case "e2ee_newest_message":
        return null;
      default:
        return null;
    }
  }
}

type Bridge = {
  plainChosen: Map<string, true>;
  handleDirectMessageSend(c: unknown, d: Json): Promise<{ id: string } | null>;
  handleGroupMessageSend(c: unknown, d: Json): Promise<{ id: string } | null>;
  prepareDraftAttachments(
    c: unknown,
    items: unknown[],
    options?: { textWentPlain?: boolean },
  ): Promise<string[] | null>;
  downgradeConversation(c: unknown): Promise<void>;
  confirmPeerDowngrade(c: unknown, accept: boolean): Promise<void>;
  fetchLocalHistory(c: unknown): Promise<unknown>;
  deleteForEveryone(c: string, ids: string[]): Promise<Json>;
  onEvent(event: Json): void;
  dispose(): Promise<void>;
};

type DmMarks = {
  state(): string;
  markedFor(channelId: string, likelyEncrypted: boolean): boolean;
  load(): Promise<void>;
  reset(): void;
};

type Lib = {
  E2EEBridge: new (client: unknown) => Bridge;
  dmMarks: () => DmMarks;
  bindDmMarksSource: (fetch: (() => Promise<string[]>) | undefined) => void;
  buildPlainWriteInput: (client: unknown, channel: unknown) => Json;
  loadEphemeralDmFlag: (api: {
    get(path: "/"): Promise<unknown>;
  }) => Promise<void>;
};

type EsbuildHook = (
  options: { filter: RegExp; namespace?: string },
  callback: (args: { path: string; importer: string }) => unknown,
) => void;

let native: Native;
let storage: Map<string, string>;
let routes: Map<string, () => Response | Promise<Response>>;
let lib: Lib;
let outDir: string;
const bridges: Bridge[] = [];

before(async () => {
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve("vite"))("esbuild");
  const bundled = await esbuild.build({
    stdin: {
      contents:
        readFileSync(SOURCE, "utf8") +
        `\nexport { bindDmMarksSource, dmMarks } from "./dmMarks.ts";` +
        `\nexport { buildPlainWriteInput as __buildPlainWriteInput } from "./encryptedOnlyGuard.ts";\n`,
      resolveDir: HERE,
      sourcefile: "e2ee.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    logLevel: "silent",
    plugins: [
      {
        // The known-bad controls: another guard, its siblings from here
        name: "swap-guard",
        setup(build: { onResolve: EsbuildHook }) {
          if (!GUARD) return;
          build.onResolve({ filter: /^\.\/encryptedOnlyGuard\.ts$/ }, () => ({
            path: GUARD,
          }));
          build.onResolve({ filter: /^\.\.?\// }, (a) =>
            a.importer === GUARD ? { path: resolve(HERE, a.path) } : undefined,
          );
        },
      },
      {
        name: "stub-bare-packages",
        setup(build: { onResolve: EsbuildHook; onLoad: EsbuildHook }) {
          build.onResolve({ filter: /^[^./]/ }, (a) => ({
            path: a.path,
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (a) => {
            if (a.path === "@capacitor/core") {
              return {
                contents:
                  "export const Capacitor = { getPlatform: () => 'web'," +
                  " isNativePlatform: () => false," +
                  " isPluginAvailable: () => false };" +
                  "export const registerPlugin = () => ({});",
                loader: "js",
              };
            }
            if (a.path === "@solid-primitives/map") {
              return {
                contents: "export class ReactiveMap extends Map {}",
                loader: "js",
              };
            }
            if (a.path === "ulid") {
              return {
                contents:
                  "let n = 0; export const ulid = () => " +
                  "'01K' + String(++n).padStart(23, '0');",
                loader: "js",
              };
            }
            if (a.path === "solid-js") {
              // The latch and the marks store read signals
              return {
                contents:
                  "exports.createSignal = (v) => [() => v, (n) =>" +
                  " (v = typeof n === 'function' ? n(v) : n)];",
                loader: "js",
              };
            }
            return {
              contents:
                "const fn = function () { return fn; };" +
                "module.exports = new Proxy({}, { get: (_, k) =>" +
                " k === '__esModule' ? false : fn });",
              loader: "js",
            };
          });
        },
      },
    ],
  });
  outDir = mkdtempSync(join(tmpdir(), "e2ee-dmmark-"));
  const file = join(outDir, "e2ee.mjs");
  writeFileSync(file, bundled.outputFiles[0].text);

  const g = globalThis as Record<string, unknown>;
  g.window ??= { location: new URL("http://localhost/") };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => ({
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    }),
  });
  g.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  g.fetch = async (url: string, init: RequestInit = {}) => {
    const path = url
      .replace("http://test.invalid", "")
      .replace("http://files.invalid", "");
    const method = init.method ?? "GET";
    requests.push({
      method,
      path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const route = routes.get(`${method} ${path}`);
    return route ? await route() : new Response("{}", { status: 500 });
  };
  const loaded = (await import(pathToFileURL(file).href)) as Lib & {
    __buildPlainWriteInput: Lib["buildPlainWriteInput"];
  };
  lib = { ...loaded, buildPlainWriteInput: loaded.__buildPlainWriteInput };
  await lib.loadEphemeralDmFlag({
    get: async () => ({ features: { ephemeral_dm: true } }),
  });
});

after(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const quiet = { error: console.error, warn: console.warn };
beforeEach(() => {
  native = new Native();
  storage = new Map();
  requests = [];
  routes = new Map<string, () => Response>([
    [
      `GET /e2ee/devices/${SELF}`,
      () => json([{ device_id: DEV, one_time_key_count: 50 }]),
    ],
    [
      `GET /e2ee/devices/${PEER}`,
      () => json([{ device_id: "PD", features: 1, features_signature: "sig" }]),
    ],
    [`GET /e2ee/keys/${PEER}`, () => json({ user_id: PEER, devices: [{}] })],
    [`GET /e2ee/keys/${SELF}`, () => json({ user_id: SELF, devices: [{}] })],
    [
      "POST /e2ee/messages",
      () => json({ receipts: [{ status: "Queued", id: "01RECEIPT" }] }),
    ],
    ["PUT /e2ee/keys", () => new Response(null, { status: 204 })],
  ]);
  console.error = () => {};
  console.warn = () => {};
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  // The app's store as a fresh sign-in has it: never loaded
  lib.bindDmMarksSource(undefined);
  lib.dmMarks().reset();
});
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.dispose();
  mock.timers.reset();
  lib.bindDmMarksSource(undefined);
  lib.dmMarks().reset();
});
after(() => {
  console.error = quiet.error;
  console.warn = quiet.warn;
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The parts of stoat.js's client the bridge reads and writes. */
function fakeClient(peer: Json = {}) {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const objects = new Map<string, Json & { id: string }>();
  const channels = new Map<string, Json & { id: string }>();
  const client: Json & {
    channels: typeof channels;
    users: Map<string, Json>;
    e2ee?: unknown;
    emit(name: string, ...args: unknown[]): void;
  } = {
    user: {
      id: SELF,
      e2eeEnabled: true,
      messageStatusSetting: false,
      async edit() {},
    },
    messageStatusSupported: () => false,
    channelStatus: new Map(),
    reportUnreadDelivered() {},
    users: new Map<string, Json>([[PEER, { id: PEER, ...peer }]]),
    sessionId: "01SESSION",
    authenticationHeader: ["X-Session-Token", "token"],
    configuration: { features: { autumn: { url: "http://files.invalid" } } },
    options: { baseURL: "http://test.invalid" },
    events: { send() {} },
    api: { get: async () => ({}) },
    channels: Object.assign(channels, {
      updateUnderlyingObject(id: string, key: string, value: unknown) {
        channels.get(id)![key] = value;
      },
    }),
    channelUnreads: {
      has: () => false,
      for: () => undefined,
      updateUnderlyingObject() {},
    },
    messages: {
      objects,
      has: (id: string) => objects.has(id),
      get: (id: string) => objects.get(id),
      values: () => objects.values(),
      getUnderlyingObject: (id: string) => objects.get(id),
      delete: (id: string) => void objects.delete(id),
      getOrCreate(id: string, data: Json) {
        const had = objects.get(id);
        if (had) return had;
        const made = { ...data, id, channelId: data.channel as string };
        objects.set(id, made);
        return made;
      },
    },
    on(name: string, fn: (...a: unknown[]) => void) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    emit(name: string, ...args: unknown[]) {
      for (const fn of handlers.get(name) ?? []) fn(...args);
    },
    isProtectedChannel: () => false,
    clearAllPreProtectReveals() {},
  };
  const dm = (id: string, recipients: string[]) => ({
    id,
    type: "DirectMessage",
    recipientIds: new Set(recipients),
    lastMessageId: undefined,
    e2eeOnly: false,
    noteEncryptedMessage() {},
    async fetchStatus() {},
  });
  channels.set(DM, dm(DM, [SELF, PEER]));
  channels.set(LONE, dm(LONE, [SELF]));
  channels.set(GROUP, {
    id: GROUP,
    type: "Group",
    recipientIds: new Set([SELF, PEER]),
    e2eeOnly: false,
    noteEncryptedMessage() {},
  });
  return client;
}

/** Let queued promises run; immune to the mocked clock. */
async function settle() {
  for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r));
}

async function tick(ms: number) {
  mock.timers.tick(ms);
  await settle();
}

/** A bridge on a fake Tauri shell, after its connect has settled. */
async function ready(peer: Json = {}) {
  const w = globalThis.window as unknown as Json;
  w.__TAURI__ = {
    core: { invoke: (cmd: string, args: Json) => native.run(cmd, args ?? {}) },
    event: { listen: async () => () => {} },
  };
  w.addEventListener ??= () => {};
  w.removeEventListener ??= () => {};
  const client = fakeClient(peer);
  const bridge = new lib.E2EEBridge(client);
  bridges.push(bridge);
  client.e2ee = bridge;
  client.emit("ready");
  await settle();
  await tick(100);
  native.args = [];
  requests = [];
  return {
    bridge,
    client,
    dm: client.channels.get(DM)!,
    lone: client.channels.get(LONE)!,
    group: client.channels.get(GROUP)!,
  };
}

/**
 * The marks store answers as a connect would have it: a list (state "on"),
 * "off" (the server's FeatureDisabled), or "unknown" (every load failed).
 */
async function marks(answer: string[] | "off" | "unknown"): Promise<void> {
  lib.bindDmMarksSource(() =>
    answer === "off"
      ? Promise.reject({ type: "FeatureDisabled", feature: "e2ee_dm_mark" })
      : answer === "unknown"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(answer),
  );
  await lib.dmMarks().load();
  assert.equal(
    lib.dmMarks().state(),
    Array.isArray(answer) ? "on" : answer,
    "the store took the answer",
  );
}

const posts = () =>
  requests.filter((r) => r.method === "POST" && r.path === "/e2ee/messages");
const cmds = (...names: string[]) =>
  native.args.filter((a) => names.includes(a.cmd)).map((a) => a.cmd);
const ENCRYPTS = ["e2ee_encrypt", "e2ee_encrypt_with"];

/** What `run` rejected with; fails when it resolved. */
async function refusal(run: Promise<unknown>): Promise<Json & Error> {
  try {
    await run;
  } catch (error) {
    return error as Json & Error;
  }
  assert.fail("expected a refusal, and the call resolved");
}

/** A call's outcome, never rejecting, so time can pass before it is read. */
function outcomeOf(
  run: Promise<unknown>,
): Promise<{ value?: unknown; error?: unknown }> {
  return run.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

/** Set one answer for both encrypt commands (with and without options). */
function encryptAnswers(answer: (args: Json) => unknown): void {
  for (const cmd of ENCRYPTS) native.handlers.set(cmd, answer);
}

/** An Encrypted-only refusal with this reason: nothing was sent. */
function assertRefused(error: Json & Error, reason: string): void {
  assert.equal(error.name, "EncryptedOnlyBlockedError", String(error));
  assert.equal(error.reason, reason);
  assert.equal(error.kind, "encrypted_only");
}

/** Nothing went out encrypted, and nothing was posted. */
function assertNothingSent(): void {
  assert.deepEqual(posts(), []);
}

const text = (extra: Json = {}): Json => ({ content: "hello", ...extra });
const FILE = { name: "a.png", mime: "image/png", size: 1, bytes: [1] };

// ---- mark_dm on the send body ---------------------------------------------------

test("direct message text with an envelope to the peer carries mark_dm, and the chat is marked once the server took it", async () => {
  await marks([]);
  const { bridge, dm } = await ready();
  assert.equal(lib.dmMarks().markedFor(DM, false), false);

  assert.ok(await bridge.handleDirectMessageSend(dm, text()));
  const [post] = posts();
  const body = post.body as Json;
  assert.equal(body.mark_dm, DM);
  // The payload itself is posted unchanged around it
  assert.deepEqual(body.envelopes, TO_PEER);
  assert.equal(body.device_id, DEV);
  assert.equal(lib.dmMarks().markedFor(DM, false), true, "noted");
});

test("the first send that makes a chat encrypted carries mark_dm too", async () => {
  await marks([]);
  native.mode = "plaintext";
  const { bridge, dm } = await ready({ e2eeEnabled: true });
  assert.ok(await bridge.handleDirectMessageSend(dm, text()));
  assert.equal((posts()[0].body as Json).mark_dm, DM);
});

test("without an envelope to the peer there is no mark_dm, and nothing is noted", async () => {
  await marks([]);
  for (const envelopes of [OWN_ONLY, [{}], []]) {
    native = new Native();
    native.envelopes = envelopes;
    requests = [];
    const { bridge, dm } = await ready();
    await bridge.handleDirectMessageSend(dm, text());
    const [post] = posts();
    assert.equal("mark_dm" in (post.body as Json), false, String(envelopes));
    assert.equal(lib.dmMarks().markedFor(DM, false), false);
  }
});

test("a POST that failed notes nothing, and says it was not sent unencrypted", async () => {
  await marks([]);
  routes.set("POST /e2ee/messages", () => json({}, 503));
  const { bridge, dm } = await ready();
  const error = await refusal(bridge.handleDirectMessageSend(dm, text()));
  assert.equal(error.kind, "delivery_failed");
  assert.equal((posts()[0].body as Json).mark_dm, DM, "it was asked for");
  assert.equal(lib.dmMarks().markedFor(DM, false), false);
});

test("no other POST to the route carries mark_dm: a group message, a downgrade notice, a resumed downgrade, a late-device notice, a delete for everyone", async () => {
  await marks([]);
  const seen: string[] = [];
  const check = (what: string) => {
    const sent = posts();
    assert.ok(sent.length > 0, `${what}: posted`);
    for (const post of sent) {
      const body = post.body as Json;
      // Not vacuous: an envelope to the peer is there
      assert.ok(
        JSON.stringify(body.envelopes).includes(PEER),
        `${what}: to the peer`,
      );
      assert.equal("mark_dm" in body, false, what);
    }
    seen.push(what);
    requests = [];
  };

  // A group message
  let r = await ready();
  await r.bridge.handleGroupMessageSend(r.group, text());
  check("group");

  // A downgrade the person confirmed
  r = await ready();
  await r.bridge.downgradeConversation(r.dm);
  check("downgrade");

  // A downgrade whose notice never confirmed, resent on connect
  native = new Native();
  native.pending = [PEER];
  native.handlers.set("e2ee_resend_downgrade", () => native.encrypted());
  const w = globalThis.window as unknown as Json;
  w.__TAURI__ = {
    core: { invoke: (cmd: string, args: Json) => native.run(cmd, args ?? {}) },
    event: { listen: async () => () => {} },
  };
  const client = fakeClient();
  const resumed = new lib.E2EEBridge(client);
  bridges.push(resumed);
  client.emit("ready");
  await settle();
  await tick(100);
  check("resume");

  // A late device of a peer in a downgraded chat
  native = new Native();
  native.downgraded = [PEER];
  r = await ready();
  native.handlers.set("e2ee_reconcile_devices", () => ({
    revoked: [],
    changed: [],
    new_devices: ["PD2"],
  }));
  native.handlers.set("e2ee_notify_downgrade", () => native.encrypted());
  r.bridge.onEvent({
    type: "E2EEDeviceCreate",
    user_id: PEER,
    device_id: "PD2",
  });
  await settle();
  check("notify");

  // A delete for everyone of an own message
  native = new Native();
  native.rows = [
    {
      id: "01ROW0001",
      conversation: PEER,
      direction: "out",
      kind: "text",
      content: "x",
      sender_device_id: null,
      sequence: null,
      detail: null,
      created_at: 1,
      client_mid: "01JZZZZZZZZZZZZZZZZZZZZZZ1",
      sender_ts: 1,
    },
  ];
  r = await ready();
  await r.bridge.fetchLocalHistory(r.dm);
  await tick(100);
  requests = [];
  await r.bridge.deleteForEveryone(DM, ["01ROW0001"]);
  await settle();
  check("delete");

  assert.deepEqual(seen, ["group", "downgrade", "resume", "notify", "delete"]);
});

// ---- The plain exits in a marked direct message ------------------------------

test("(a) a direct message with no peer: refused when marked, as before when not", async () => {
  await marks([LONE]);
  let r = await ready();
  assertRefused(
    await refusal(r.bridge.handleDirectMessageSend(r.lone, text())),
    "dm",
  );
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.lone, [FILE])),
    "dm",
  );

  await marks([DM]);
  r = await ready();
  assert.equal(await r.bridge.handleDirectMessageSend(r.lone, text()), null);
  assert.equal(await r.bridge.prepareDraftAttachments(r.lone, [FILE]), null);
});

test("(b) files already in plain storage: refused when marked, as before when not", async () => {
  native.mode = "plaintext";
  await marks([DM]);
  let r = await ready({ e2eeEnabled: true });
  const files = text({ attachments: ["01PLAINFILE"] });
  assertRefused(
    await refusal(r.bridge.handleDirectMessageSend(r.dm, files)),
    "dm",
  );
  assert.deepEqual(cmds(...ENCRYPTS), []);
  assertNothingSent();

  await marks([]);
  r = await ready({ e2eeEnabled: true });
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, files), null);
});

test("(b) a peer who does not advertise encryption: tried anyway when marked, and its failure is an error; as before when not", async () => {
  native.mode = "plaintext";
  await marks([DM]);
  let r = await ready();
  assert.ok(await r.bridge.handleDirectMessageSend(r.dm, text()), "encrypted");
  assert.deepEqual(cmds(...ENCRYPTS).length, 1);
  assert.equal((posts()[0].body as Json).mark_dm, DM);

  encryptAnswers(() => {
    throw { type: "peer_has_no_devices", user_id: PEER };
  });
  requests = [];
  const error = await refusal(r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(error.kind, "no_devices");
  assertNothingSent();

  await marks([]);
  native = new Native();
  native.mode = "plaintext";
  r = await ready();
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.deepEqual(cmds(...ENCRYPTS), [], "not tried");
});

test("(b) a device that is not provisioned or not ready: refused with reason setup when marked, as before when not", async () => {
  for (const broken of ["provisioned", "ready"] as const) {
    for (const marked of [true, false]) {
      native = new Native();
      native.mode = "plaintext";
      await marks(marked ? [DM] : []);
      const r = await ready({ e2eeEnabled: true });
      if (broken === "provisioned") {
        native.handlers.set("e2ee_is_provisioned", () => false);
      } else {
        native.handlers.set("e2ee_status", () => ({
          enabled: true,
          published: false,
          device_id: DEV,
          protocol_version: 1,
        }));
      }
      const run = r.bridge.handleDirectMessageSend(r.dm, text());
      const at = `${broken} marked=${marked}`;
      if (marked) assertRefused(await refusal(run), "setup");
      else assert.equal(await run, null, at);
      assert.deepEqual(cmds(...ENCRYPTS), [], at);
    }
  }
});

test("(c) the peer's keys cannot be fetched (404, 429, 500): an error when marked, never a plain send; as before when not", async () => {
  for (const status of [404, 429, 500]) {
    for (const marked of [true, false]) {
      native = new Native();
      native.mode = "plaintext";
      encryptAnswers((args) => {
        if (!args.peerBundle) throw { type: "needs_bundle", user_id: PEER };
        return native.answer("e2ee_encrypt_with", args);
      });
      routes.set(`GET /e2ee/keys/${PEER}`, () =>
        json({ type: "x", retry_after: 1 }, status),
      );
      await marks(marked ? [DM] : []);
      const r = await ready({ e2eeEnabled: true });
      const outcome = outcomeOf(r.bridge.handleDirectMessageSend(r.dm, text()));
      // A 429 waits out the server's hint a few times before it fails
      for (let i = 0; i < 6; i++) await tick(11_000);
      const { value, error } = await outcome;
      const at = `${status} marked=${marked}`;
      if (marked) {
        assert.ok(error instanceof Error, at);
      } else {
        assert.equal(error, undefined, at);
        assert.equal(value, null, at);
      }
      assert.ok(
        requests.some((q) => q.path === `/e2ee/keys/${PEER}`),
        `${at}: the keys were asked for`,
      );
      assertNothingSent();
    }
  }
});

test("(c) the peer has no usable device: the existing hard error when marked; as before when not", async () => {
  for (const type of ["no_usable_devices", "peer_has_no_devices"]) {
    for (const marked of [true, false]) {
      native = new Native();
      native.mode = "plaintext";
      encryptAnswers(() => {
        throw { type, user_id: PEER };
      });
      await marks(marked ? [DM] : []);
      const r = await ready({ e2eeEnabled: true });
      const run = r.bridge.handleDirectMessageSend(r.dm, text());
      const at = `${type} marked=${marked}`;
      if (marked) {
        const error = await refusal(run);
        assert.equal(error.kind, "no_devices", at);
        assert.match(String(error.message), /NOT sent unencrypted/, at);
      } else {
        assert.equal(await run, null, at);
      }
      assertNothingSent();
    }
  }
});

test("(d) files for a chat with a plain verdict: refused when marked, handed to plain storage as before when not", async () => {
  native.mode = "plaintext";
  await marks([DM]);
  let r = await ready();
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );
  // A device that cannot encrypt: the setup reason
  native.handlers.set("e2ee_status", () => ({
    enabled: true,
    published: false,
    device_id: DEV,
    protocol_version: 1,
  }));
  await (
    r.bridge as unknown as { refreshStatus(): Promise<unknown> }
  ).refreshStatus();
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "setup",
  );

  native = new Native();
  native.mode = "plaintext";
  await marks([]);
  r = await ready();
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
});

// ---- The person's choice of plain text ---------------------------------------------

test("a chat the person chose plain text for keeps every exit as before, from the native lists (downgraded or pending)", async () => {
  for (const list of ["downgraded", "pending"] as const) {
    native = new Native();
    native.mode = "plaintext";
    native[list] = [PEER];
    await marks([DM]);
    const r = await ready();
    assert.equal(r.bridge.plainChosen.has(PEER), true, `${list}: read`);
    assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
    assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
    assert.deepEqual(cmds(...ENCRYPTS), [], list);
    assert.equal(
      lib.buildPlainWriteInput(r.client, r.dm).dmPlainConsented,
      true,
      list,
    );
  }
});

test("a downgrade records the choice before its notice goes out, and the next plain send is let through", async () => {
  await marks([DM]);
  const r = await ready();
  let atPost: boolean | undefined;
  routes.set("POST /e2ee/messages", () => {
    atPost = r.bridge.plainChosen.has(PEER);
    return json({ receipts: [] });
  });
  await r.bridge.downgradeConversation(r.dm);
  assert.equal(atPost, true, "recorded before the notice");
  assert.equal(
    lib.buildPlainWriteInput(r.client, r.dm).dmPlainConsented,
    true,
    "the guard reads it",
  );

  native.mode = "plaintext";
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
});

test("an accepted peer downgrade is a choice of plain text; a declined one is not", async () => {
  for (const accept of [true, false]) {
    native = new Native();
    await marks([DM]);
    const r = await ready();
    await r.bridge.confirmPeerDowngrade(r.dm, accept);
    assert.equal(r.bridge.plainChosen.has(PEER), accept);
    native.mode = "plaintext";
    const run = r.bridge.handleDirectMessageSend(
      r.dm,
      text({ attachments: ["01F"] }),
    );
    if (accept) assert.equal(await run, null);
    else assertRefused(await refusal(run), "dm");
  }
});

test("a choice the native layer no longer lists is taken back before a plain exit is decided", async () => {
  native.mode = "plaintext";
  native.downgraded = [PEER];
  await marks([DM]);
  const r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true);
  native.downgraded = [];
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );
  assert.equal(r.bridge.plainChosen.has(PEER), false);
});

test("a shell without the delivered list still reads the pending one, and a list it cannot read takes nothing away", async () => {
  native.mode = "plaintext";
  native.pending = [PEER];
  // Android routes no `e2ee_downgraded_conversations`
  native.handlers.set("e2ee_downgraded_conversations", () => {
    throw { type: "invalid_argument", field: "name" };
  });
  await marks([DM]);
  const r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true, "pending read");
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);

  // Delivered: no longer pending, and the shell cannot list it. This
  // page's record stays; nothing unreadable takes it away.
  native.pending = [];
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
  assert.equal(r.bridge.plainChosen.has(PEER), true, "kept");

  // Neither list readable: still kept
  native.handlers.set("e2ee_pending_downgrades", () => {
    throw { type: "invalid_argument", field: "name" };
  });
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
});

// ---- The store's states -------------------------------------------------------------

test("a store that never loaded counts a likely encrypted chat as marked: no plain fallback; an unlikely one is as before", async () => {
  native.mode = "plaintext";
  encryptAnswers(() => {
    throw { type: "no_usable_devices", user_id: PEER };
  });
  await marks("unknown");
  let r = await ready({ e2eeEnabled: true });
  const error = await refusal(r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(error.kind, "no_devices");
  // Files alone first meet the first-file rule (the peer advertises), and
  // past it the plain exit refuses
  const first = await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE]));
  assert.equal(first.kind, "first_file");
  assertRefused(
    await refusal(
      r.bridge.prepareDraftAttachments(r.dm, [FILE], { textWentPlain: true }),
    ),
    "dm",
  );

  r = await ready();
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
});

test("regression guard: with the marks switched off, every exit is as before, whatever the chat looks like", async () => {
  native.mode = "plaintext";
  encryptAnswers(() => {
    throw { type: "no_usable_devices", user_id: PEER };
  });
  await marks("off");
  const r = await ready({ e2eeEnabled: true });
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.equal(
    await r.bridge.handleDirectMessageSend(
      r.dm,
      text({ attachments: ["01F"] }),
    ),
    null,
  );
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
  assert.equal(await r.bridge.handleDirectMessageSend(r.lone, text()), null);
  assert.equal(lib.buildPlainWriteInput(r.client, r.dm).dmMarked, false);
});

test("a list older than its TTL is asked again before a plain exit is decided", async () => {
  native.mode = "plaintext";
  await marks([]);
  const r = await ready();
  lib.bindDmMarksSource(() => Promise.resolve([DM]));
  await tick(61_000);
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );
});
