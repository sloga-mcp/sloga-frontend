// Encrypted direct message marks (dm_mark) against the REAL `E2EEBridge`,
// bundled with esbuild the way `e2eeDmMark.test.ts` does it (a fake Tauri
// shell with a small fake core, a fake client, a stubbed `fetch`, a fake
// `localStorage`). The bundle also exports the app's marks store, the
// latch's account binding and the guard's readiness, so a test sets them
// the way the app does and reads the same instances the bridge reads.
//
// What it pins:
// - while the marks have no answer, a send from a device that can encrypt
//   still refuses the plain exits of a chat that is likely encrypted;
// - an account whose last marks answer was "off" (kept in storage) sends
//   without waiting for the marks in a chat that does not look encrypted;
//   in one that does, a send about to go out plain waits (bounded) for an
//   answer and decides on it, and no answer in time is refused;
// - a request refused with 429 does not keep an "off" fresh past the TTL,
//   and a send inside the retry delay after it asks nothing (refused);
// - the person's choice of plain text for a direct message is kept in
//   webview storage for the account, so a shell that cannot list delivered
//   downgrades (Android) keeps it after a reload; it stands in for the
//   native lists only there, is cut down to them where they answer, keeps
//   the 500 newest, is taken back when the chat turns encrypted again and
//   on a wipe, and is the account's own;
// - a files-only send refused for the mark on a device that can encrypt
//   says so in that device's words.
//
// `E2EE_DMMARK_STORED_TS` swaps in another e2ee.ts (resolved against THIS
// directory's siblings), for the known-bad controls.
//
// Run: node --test --conditions=browser components/client/e2eeDmMarkStored.test.ts
// Declared test count: 15
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SOURCE =
  process.env.E2EE_DMMARK_STORED_TS ||
  fileURLToPath(new URL("./e2ee.ts", import.meta.url));

const SELF = "01SELF";
const PEER = "01PEER";
const DEV = "01DEVICE";
const DM = "01DMCHANNEL";
const GROUP = "01GROUPCHANNEL";
const T0 = 1_800_000_000_000;
const PLAIN_KEY = `e2ee-plain-chosen:${SELF}`;
const RETRY =
  "This chat is encrypted, and messages to your friend can't be encrypted right now. Try again later.";

type Json = Record<string, unknown>;

let requests: { method: string; path: string; body: unknown }[];

const TO_PEER = [
  { recipient_user_id: PEER, recipient_device_id: "PD", ciphertext: "p" },
  { recipient_user_id: SELF, recipient_device_id: "SD2", ciphertext: "s" },
];

/** A small core: the answers a send, a downgrade and a wipe need. */
class Native {
  args: { cmd: string; args: Json }[] = [];
  handlers = new Map<string, (args: Json) => unknown>();
  mode = "encrypt";
  next = 100;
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
      payload: { device_id: DEV, protocol_version: 1, envelopes: TO_PEER },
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
      case "e2ee_encrypt_with": {
        const options = args.options as { mid?: string } | undefined;
        return {
          ...this.encrypted(),
          ...(options?.mid ? { mid: options.mid, sender_ts: Date.now() } : {}),
        };
      }
      case "e2ee_downgrade":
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
        return [];
      case "e2ee_reconcile_devices":
        return { revoked: [], changed: [], new_devices: [] };
      case "e2ee_handle_receipts":
        return [];
      case "e2ee_sweep":
        return { removed: [], next_deadline_ms: null };
      default:
        return null;
    }
  }
}

type Bridge = {
  plainChosen: Map<string, true>;
  handleDirectMessageSend(c: unknown, d: Json): Promise<{ id: string } | null>;
  prepareDraftAttachments(
    c: unknown,
    items: unknown[],
    options?: { textWentPlain?: boolean },
  ): Promise<string[] | null>;
  downgradeConversation(c: unknown): Promise<void>;
  confirmPeerDowngrade(c: unknown, accept: boolean): Promise<void>;
  startOverAsNewDevice(
    reauth: () => Promise<string | undefined>,
  ): Promise<string>;
  dispose(): Promise<void>;
};

type DmMarks = {
  state(): string;
  load(): Promise<void>;
  reset(): void;
};

type Lib = {
  E2EEBridge: new (client: unknown) => Bridge;
  dmMarks: () => DmMarks;
  bindDmMarksSource: (fetch: (() => Promise<string[]>) | undefined) => void;
  bindLatchAccount: (id: string | undefined) => void;
  encryptionReadyHere: () => boolean;
  installPlainWriteGuard: (client: unknown) => () => void;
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
        `\nexport { bindLatchAccount } from "./encryptedOnlyLatch.ts";` +
        `\nexport { installPlainWriteGuard } from "./encryptedOnlyGuard.ts";` +
        `\nexport { encryptionReadyHere } from "./encryptionReady.ts";\n`,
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
  outDir = mkdtempSync(join(tmpdir(), "e2ee-dmmark-stored-"));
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
  lib = (await import(pathToFileURL(file).href)) as Lib;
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
  lib.bindLatchAccount(undefined);
  lib.bindDmMarksSource(undefined);
  lib.dmMarks().reset();
});
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.dispose();
  mock.timers.reset();
  lib.bindDmMarksSource(undefined);
  lib.dmMarks().reset();
  lib.bindLatchAccount(undefined);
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

/** The parts of stoat.js's client the bridge and the guard read. */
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
    events: { send() {}, on() {}, off() {} },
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
    off() {},
    emit(name: string, ...args: unknown[]) {
      for (const fn of handlers.get(name) ?? []) fn(...args);
    },
    isProtectedChannel: () => false,
    clearAllPreProtectReveals() {},
  };
  channels.set(DM, {
    id: DM,
    type: "DirectMessage",
    recipientIds: new Set([SELF, PEER]),
    lastMessageId: undefined,
    e2eeOnly: false,
    noteEncryptedMessage() {},
    async fetchStatus() {},
  });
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
  return { bridge, client, dm: client.channels.get(DM)! };
}

/** The marks store answers as a connect would have it. */
async function marks(answer: string[] | "off" | "unknown"): Promise<void> {
  lib.bindDmMarksSource(() =>
    answer === "off"
      ? Promise.reject({ type: "FeatureDisabled", feature: "e2ee_dm_mark" })
      : answer === "unknown"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(answer),
  );
  await lib.dmMarks().load();
  assert.equal(lib.dmMarks().state(), Array.isArray(answer) ? "on" : answer);
}

/** What `run` rejected with; fails when it resolved. */
async function refusal(run: Promise<unknown>): Promise<Json & Error> {
  try {
    await run;
  } catch (error) {
    return error as Json & Error;
  }
  assert.fail("expected a refusal, and the call resolved");
}

function assertRefused(error: Json & Error, reason: string): void {
  assert.equal(error.name, "EncryptedOnlyBlockedError", String(error));
  assert.equal(error.reason, reason);
}

/** Android: no `e2ee_downgraded_conversations` route */
function withoutDeliveredList(): void {
  native.handlers.set("e2ee_downgraded_conversations", () => {
    throw { type: "invalid_argument", field: "name" };
  });
}

const stored = (key = PLAIN_KEY): unknown =>
  storage.has(key) ? JSON.parse(storage.get(key)!) : undefined;

const text = (extra: Json = {}): Json => ({ content: "hello", ...extra });
const FILE = { name: "a.png", mime: "image/png", size: 1, bytes: [1] };

// ---- The marks before their first answer --------------------------------------------

test("marks without an answer: a send from a device that can encrypt still refuses the plain exits of a likely encrypted chat", async () => {
  native.mode = "plaintext";
  native.handlers.set("e2ee_encrypt", () => {
    throw { type: "no_usable_devices", user_id: PEER };
  });
  native.handlers.set("e2ee_encrypt_with", () => {
    throw { type: "no_usable_devices", user_id: PEER };
  });
  await marks("unknown");
  const r = await ready({ e2eeEnabled: true });
  const error = await refusal(r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(error.kind, "no_devices");
  assertRefused(
    await refusal(
      r.bridge.prepareDraftAttachments(r.dm, [FILE], { textWentPlain: true }),
    ),
    "dm",
  );
  assert.deepEqual(
    requests.filter((q) => q.method === "POST"),
    [],
  );
});

test("an account whose last marks answer was off sends without waiting for the marks", async () => {
  const session = "01SESSIONSTOREDOFF";
  storage.set(`e2ee-dm-marks-off:${session}`, "off");
  lib.bindLatchAccount(session);
  let asked = 0;
  // The request never answers
  lib.bindDmMarksSource(() => {
    asked++;
    return new Promise<string[]>(() => {});
  });
  assert.equal(lib.dmMarks().state(), "off");

  native.mode = "plaintext";
  const r = await ready();
  let outcome: unknown = "pending";
  void r.bridge.handleDirectMessageSend(r.dm, text()).then(
    (value) => (outcome = value),
    (error: unknown) => (outcome = error),
  );
  // No clock moves: a send that waited for the marks would still be pending
  await settle();
  assert.equal(outcome, null, "sent as before, without waiting");
  assert.equal(asked, 1, "the marks were still asked for");
});

// ---- An off this session has not answered recently ----------------------------------

/** The marks' own FeatureDisabled body */
const DISABLED = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };
/** `DM_MARKS_WAIT_MS`, `DM_MARKS_TTL_MS` and the first `DM_MARKS_RETRY_MS` */
const WAIT_MS = 3_000;
const TTL_MS = 60_000;
const RETRY_MS = 5_000;

/** The peer advertises encryption and has no usable device: a first send would go plain */
function noUsableDevice(): void {
  native.mode = "plaintext";
  for (const cmd of ["e2ee_encrypt", "e2ee_encrypt_with"]) {
    native.handlers.set(cmd, () => {
      throw { type: "no_usable_devices", user_id: PEER };
    });
  }
}

test("an off kept in storage: a plain send in a chat that looks encrypted waits for the marks and decides on their answer", async () => {
  for (const answer of ["off", "list", "hang"] as const) {
    native = new Native();
    const session = `01SESSIONOFFLOOP${answer.toUpperCase()}`;
    storage.set(`e2ee-dm-marks-off:${session}`, "off");
    lib.bindLatchAccount(session);
    let asked = 0;
    lib.bindDmMarksSource(() => {
      asked++;
      if (answer === "off") return Promise.reject(DISABLED);
      if (answer === "list") return Promise.resolve([DM]);
      return new Promise<string[]>(() => {});
    });
    assert.equal(lib.dmMarks().state(), "off", answer);

    noUsableDevice();
    const r = await ready({ e2eeEnabled: true });
    let outcome: unknown = "pending";
    void r.bridge.handleDirectMessageSend(r.dm, text()).then(
      (value) => (outcome = value),
      (error: unknown) => (outcome = error),
    );
    await settle();
    if (answer === "hang") {
      assert.equal(outcome, "pending", "did not wait for the marks");
      await tick(WAIT_MS);
    }
    assert.ok(asked >= 1, `${answer}: the marks were not asked for`);
    if (answer === "off") {
      assert.equal(outcome, null, "the server's off: sent as before");
    } else {
      // An answer that the chat is marked, or none in time: the attempt's
      // error stands, never a plain send
      assert.ok(outcome instanceof Error, `${answer}: ${String(outcome)}`);
      assert.equal((outcome as { kind?: unknown }).kind, "no_devices", answer);
    }
    assert.deepEqual(
      requests.filter((q) => q.method === "POST"),
      [],
    );
    lib.bindLatchAccount(undefined);
    lib.dmMarks().reset();
  }
});

test("a 429 on the marks does not keep an off fresh: past the TTL a plain send in a chat that looks encrypted is not let through", async () => {
  noUsableDevice();
  await marks("off");
  const r = await ready({ e2eeEnabled: true });
  // This session's answer, within the TTL: sent as before
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);

  let asked = 0;
  lib.bindDmMarksSource(() => {
    asked++;
    return Promise.reject({ type: "TooManyRequests", retry_after: 30_000 });
  });
  await tick(TTL_MS);
  const error = await refusal(r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(error.kind, "no_devices");
  assert.ok(asked >= 1, "the marks were not asked for");
  assert.equal(lib.dmMarks().state(), "off");

  // The server says off again. Inside the retry delay after the 429 a send
  // asks nothing and is refused at once
  let again = 0;
  lib.bindDmMarksSource(() => {
    again++;
    return Promise.reject(DISABLED);
  });
  const early = await refusal(r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(early.kind, "no_devices");
  assert.equal(again, 0, "asked inside the retry delay");

  // The delay over: asked, and sent as before
  await tick(RETRY_MS);
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.ok(again >= 1, "the marks were not asked for again");
});

test("an off that goes stale during the encryption attempt is asked for again before the plain fallback: a node with the marks off still sends as before", async () => {
  noUsableDevice();
  await marks("off");
  const r = await ready({ e2eeEnabled: true });
  let asked = 0;
  lib.bindDmMarksSource(() => {
    asked++;
    return Promise.reject(DISABLED);
  });
  // The attempt takes as long as the TTL, then finds no usable device
  for (const cmd of ["e2ee_encrypt", "e2ee_encrypt_with"]) {
    native.handlers.set(cmd, () => {
      mock.timers.tick(TTL_MS);
      throw { type: "no_usable_devices", user_id: PEER };
    });
  }
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.ok(asked >= 1, "the marks were not asked for again");
});

// ---- The choice of plain text, kept per account -------------------------------------

test("Android: an own downgrade is kept in storage and still lets plain text through after a reload", async () => {
  withoutDeliveredList();
  await marks([DM]);
  let r = await ready();
  await r.bridge.downgradeConversation(r.dm);
  assert.deepEqual(stored(), [PEER]);

  // Delivered: no longer pending, and the shell cannot list it
  native.pending = [];
  native.mode = "plaintext";
  r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true, "read after a reload");
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
});

test("an accepted peer downgrade is kept in storage; a declined one is not", async () => {
  for (const accept of [true, false]) {
    storage.clear();
    native = new Native();
    withoutDeliveredList();
    await marks([DM]);
    let r = await ready();
    await r.bridge.confirmPeerDowngrade(r.dm, accept);
    assert.deepEqual(stored(), accept ? [PEER] : undefined);

    // A reload on a shell that cannot list it
    native.downgraded = [];
    native.mode = "plaintext";
    r = await ready();
    assert.equal(r.bridge.plainChosen.has(PEER), accept);
    const run = r.bridge.prepareDraftAttachments(r.dm, [FILE]);
    if (accept) assert.equal(await run, null);
    else assertRefused(await refusal(run), "dm");
  }
});

test("a stored choice is added even when neither native list can be read", async () => {
  withoutDeliveredList();
  native.handlers.set("e2ee_pending_downgrades", () => {
    throw { type: "invalid_argument", field: "name" };
  });
  storage.set(PLAIN_KEY, JSON.stringify([PEER]));
  native.mode = "plaintext";
  await marks([DM]);
  const r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true);
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
});

test("the chat turning encrypted again takes the stored choice back, also before this page read it", async () => {
  // A shell that reads the stored choices (no delivered list). Read on
  // connect while the chat is plain, then an encrypted verdict
  withoutDeliveredList();
  storage.set(PLAIN_KEY, JSON.stringify([PEER, "01OTHERPEER"]));
  native.mode = "plaintext";
  await marks([DM]);
  let r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true);
  native.mode = "encrypt";
  assert.ok(await r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(r.bridge.plainChosen.has(PEER), false);
  assert.deepEqual(stored(), ["01OTHERPEER"], "only this peer's");

  // Stored after this page's read: the verdict still takes it back
  native.mode = "plaintext";
  r = await ready();
  storage.set(PLAIN_KEY, JSON.stringify([PEER]));
  assert.equal(r.bridge.plainChosen.has(PEER), false, "not read yet");
  native.mode = "encrypt";
  assert.ok(await r.bridge.handleDirectMessageSend(r.dm, text()));
  assert.equal(stored(), undefined);

  // So a reload with a plain verdict refuses again
  native.mode = "plaintext";
  r = await ready();
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );
});

test("a wipe of the local store removes the stored choices", async () => {
  withoutDeliveredList();
  storage.set(PLAIN_KEY, JSON.stringify([PEER]));
  native.mode = "plaintext";
  const r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), true);
  assert.equal(
    await r.bridge.startOverAsNewDevice(async () => undefined),
    "wiped",
  );
  assert.equal(r.bridge.plainChosen.has(PEER), false);
  assert.equal(stored(), undefined);
});

test("a stored choice is the account's own: another account's list consents to nothing, and a group is never stored", async () => {
  withoutDeliveredList();
  storage.set("e2ee-plain-chosen:01SOMEONEELSE", JSON.stringify([PEER]));
  native.mode = "plaintext";
  await marks([DM]);
  const r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), false);
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );

  // An accepted downgrade of a group: kept for the page, never stored
  await r.bridge.confirmPeerDowngrade(r.client.channels.get(GROUP), true);
  assert.equal(r.bridge.plainChosen.has(GROUP), true);
  assert.equal(stored(), undefined);
});

test("where the native lists answer, the stored choices are cut down to them and add nothing", async () => {
  storage.set(
    PLAIN_KEY,
    JSON.stringify([PEER, "01OTHERPEER", "01THIRDPEER", "01GONEPEER"]),
  );
  native.downgraded = ["01OTHERPEER"];
  native.pending = ["01THIRDPEER"];
  native.mode = "plaintext";
  await marks([DM]);
  let r = await ready();
  assert.equal(
    r.bridge.plainChosen.has(PEER),
    false,
    "a stored choice the native lists do not hold was used",
  );
  assert.deepEqual(stored(), ["01OTHERPEER", "01THIRDPEER"]);
  assertRefused(
    await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE])),
    "dm",
  );

  // The delivered list answers, the pending one cannot be read: the stored
  // choices are neither used nor cut
  storage.set(PLAIN_KEY, JSON.stringify([PEER]));
  native.handlers.set("e2ee_pending_downgrades", () => {
    throw { type: "internal" };
  });
  r = await ready();
  assert.equal(r.bridge.plainChosen.has(PEER), false);
  assert.deepEqual(stored(), [PEER]);
});

test("the stored choices keep the 500 newest, and a choice made again is the newest", async () => {
  withoutDeliveredList();
  const old = Array.from(
    { length: 500 },
    (_, i) => `01OLDPEER${String(i).padStart(4, "0")}`,
  );
  storage.set(PLAIN_KEY, JSON.stringify(old));
  await marks([DM]);
  const r = await ready();
  await r.bridge.confirmPeerDowngrade(r.dm, true);
  const kept = stored() as string[];
  assert.equal(kept.length, 500);
  assert.equal(kept.at(-1), PEER);
  assert.equal(kept[0], old[1], "the oldest was kept");

  storage.set(PLAIN_KEY, JSON.stringify([PEER, "01OTHERPEER"]));
  await r.bridge.confirmPeerDowngrade(r.dm, true);
  assert.deepEqual(stored(), ["01OTHERPEER", PEER]);
});

// ---- The words on a device that can encrypt -------------------------------------------

test("a files-only send refused for the mark on a device that can encrypt carries that device's words, and the device reads as ready", async () => {
  native.mode = "plaintext";
  await marks([DM]);
  const r = await ready();
  const remove = lib.installPlainWriteGuard(r.client);
  try {
    const error = await refusal(r.bridge.prepareDraftAttachments(r.dm, [FILE]));
    assertRefused(error, "dm");
    assert.equal(error.message, RETRY);
    assert.equal(lib.encryptionReadyHere(), true);
  } finally {
    remove();
  }
  assert.equal(lib.encryptionReadyHere(), false);
});

test("regression guard: the marks switched off leave the plain exits as before, and only the state is stored for them", async () => {
  const session = "01SESSIONMARKSOFF";
  lib.bindLatchAccount(session);
  native.mode = "plaintext";
  await marks("off");
  assert.equal(storage.get(`e2ee-dm-marks-off:${session}`), "off");
  const r = await ready();
  assert.equal(await r.bridge.handleDirectMessageSend(r.dm, text()), null);
  assert.equal(await r.bridge.prepareDraftAttachments(r.dm, [FILE]), null);
  for (const value of storage.values()) {
    assert.equal(value.includes(DM), false, "no channel id stored");
  }
  assert.equal(stored(), undefined);
});
