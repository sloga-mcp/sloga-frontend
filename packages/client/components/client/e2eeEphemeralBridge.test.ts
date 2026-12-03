// Timed and deletable encrypted messages against the REAL `E2EEBridge`,
// bundled with esbuild the way `e2eeMultiDevice.test.ts` does it, on a fake
// Tauri, Electron or Android shell with a small fake store, a fake client and
// a stubbed `fetch`. Nothing here reaches a network.
//
// `E2EE_EPHB_TS` swaps in another e2ee.ts, resolved against THIS directory
// (the known-bad controls).
//
// Run: node --test --conditions=browser components/client/e2eeEphemeralBridge.test.ts
// Declared test count: 48 (Slice 2 lane s2_fe added the last 2).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SOURCE =
  process.env.E2EE_EPHB_TS ||
  fileURLToPath(new URL("./e2ee.ts", import.meta.url));

const SELF = "01SELF";
const PEER = "01PEER";
const DEV = "01DEVICE";
const DM = "01DMCHANNEL";
const GROUP = "01GROUPCHANNEL";
const T0 = 1_800_000_000_000;

const mid = (n: number) => `01JZZZZZZZZZZZZZZZZZZZZZZ${n}`;
const rid = (n: number) => `01ROW${String(n).padStart(4, "0")}`;

type Json = Record<string, unknown>;
type Row = Json & { id: string; conversation: string; kind: string };
type Shell = "tauri" | "electron" | "android";

/** Every native command, HTTP request and socket send, in order. */
let log: string[] = [];
let requests: { method: string; path: string; headers: Json; body: unknown }[];
let warnings: unknown[][];

const NEW_COMMANDS = new Set([
  "e2ee_encrypt_with",
  "e2ee_encrypt_group_with",
  "e2ee_delete_messages",
  "e2ee_delete_for_everyone",
  "e2ee_sweep",
  "e2ee_newest_message",
]);

/** A small core: rows, removals and the answers the tests set. */
class Native {
  old = false;
  shell: Shell = "tauri";
  rows: Row[] = [];
  args: { cmd: string; args: Json }[] = [];
  handlers = new Map<string, (args: Json) => unknown>();
  mode = "encrypt";
  groupMode = "encrypt";
  status = {
    enabled: true,
    published: true,
    device_id: DEV as string | null,
    protocol_version: 1,
  };
  features = 1;
  pendingRemoved: [string, string][] = [];
  nextDeadline: number | null = null;
  next = 100;
  /** The shell's event, once something subscribed. */
  emit: ((payload: unknown) => void) | null = null;
  /** Holds the Tauri subscription back until it settles (a slow listen). */
  listenGate: Promise<void> | null = null;

  async run(cmd: string, args: Json): Promise<unknown> {
    log.push(`cmd:${cmd}`);
    this.args.push({ cmd, args });
    if (this.old && NEW_COMMANDS.has(cmd)) throw this.unknown(cmd);
    const handler = this.handlers.get(cmd);
    const result = handler ? await handler(args) : this.answer(cmd, args);
    this.announce(cmd, args, result);
    return result;
  }

  unknown(cmd: string): unknown {
    switch (this.shell) {
      case "tauri":
        return `Command ${cmd} not found`;
      case "electron":
        return { type: "invalid_argument", field: "command" };
      case "android":
        return { type: "invalid_argument", field: "name" };
    }
  }

  /** What every shell does with a result that lists removed rows. */
  announce(cmd: string, args: Json, result: unknown) {
    const removed =
      cmd === "e2ee_delete_messages"
        ? (result as string[]).map((id) => [args.conversation, id])
        : (result as { removed?: unknown[] } | null)?.removed;
    if (removed?.length) this.emit?.({ removed });
  }

  history(args: Json): Row[] {
    const before = args.before as string | null;
    return this.rows
      .filter(
        (r) =>
          r.conversation === args.peerUserId &&
          (before === null || r.id < before),
      )
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, args.limit as number)
      .map((r) => ({ ...r }));
  }

  answer(cmd: string, args: Json): unknown {
    switch (cmd) {
      case "e2ee_is_provisioned":
        return true;
      case "e2ee_store_owner":
        return SELF;
      case "e2ee_status":
        return { ...this.status };
      case "e2ee_send_mode":
        return { mode: this.mode };
      case "e2ee_send_mode_group":
        return { mode: this.groupMode };
      case "e2ee_conversation_state":
        return {
          peer_user_id: args.peerUserId,
          encrypted_since: 1,
          devices: [
            { device_id: "PD", status: "active", features: this.features },
          ],
        };
      case "e2ee_history":
        return this.history(args);
      case "e2ee_newest_message":
        return (
          this.history({
            peerUserId: args.conversation,
            before: null,
            limit: 99,
          })
            .filter((r) => r.kind === "text")
            .map((r) => ({ id: r.id, kind: "text" }))[0] ?? null
        );
      case "e2ee_sweep": {
        const removed = this.pendingRemoved.splice(0);
        return { removed, next_deadline_ms: this.nextDeadline };
      }
      case "e2ee_encrypt":
      case "e2ee_encrypt_group":
      case "e2ee_encrypt_with":
      case "e2ee_encrypt_group_with":
        return this.store(args);
      case "e2ee_delete_messages": {
        const ids = args.ids as string[];
        const had = ids.filter((id) => this.rows.some((r) => r.id === id));
        this.rows = this.rows.filter((r) => !ids.includes(r.id));
        return had;
      }
      case "e2ee_delete_for_everyone": {
        const mids = args.mids as string[];
        const gone = this.rows.filter((r) =>
          mids.includes(r.client_mid as string),
        );
        this.rows = this.rows.filter((r) => !gone.includes(r));
        return {
          mids,
          removed: gone.map((r) => [r.conversation, r.id]),
          payload: { device_id: DEV, envelopes: [{ delete: mids }] },
          revoked_devices: [],
        };
      }
      case "e2ee_reconcile_devices":
        return { revoked: [], changed: [], new_devices: [] };
      case "e2ee_handle_receipts":
      case "e2ee_downgraded_conversations":
      case "e2ee_pending_downgrades":
        return [];
      default:
        return null;
    }
  }

  store(args: Json): Json {
    const options = args.options as
      | { mid: string; eph: { ttl_s: number } | null }
      | undefined;
    const conversation = (args.conversationId ?? args.peerUserId) as string;
    const id = rid(this.next++);
    const now = Date.now();
    const timed = options?.eph
      ? { eph: true, expires_at: now + options.eph.ttl_s * 1000 }
      : {};
    this.rows.push({
      id,
      conversation,
      direction: "out",
      kind: "text",
      content: args.content as string,
      sender_device_id: null,
      sequence: null,
      detail: null,
      created_at: Math.floor(now / 1000),
      ...(options ? { client_mid: options.mid, sender_ts: now } : {}),
      ...timed,
    });
    return {
      message_id: id,
      payload: { device_id: DEV, protocol_version: 1, envelopes: [{}] },
      revoked_devices: [],
      ...(options ? { mid: options.mid, sender_ts: now } : {}),
      ...(options?.eph ? { expires_at: now + options.eph.ttl_s * 1000 } : {}),
    };
  }
}

function textRow(n: number, extra: Json = {}): Row {
  return {
    id: rid(n),
    conversation: PEER,
    direction: "in",
    kind: "text",
    content: `text ${n}`,
    sender_device_id: "PD",
    sequence: n,
    detail: null,
    created_at: n,
    ...extra,
  };
}

const ownRow = (n: number, extra: Json = {}) =>
  textRow(n, {
    direction: "out",
    sender_device_id: null,
    client_mid: mid(n),
    sender_ts: n,
    ...extra,
  });

const blob = (id: string) => [
  {
    local_id: `l-${id}`,
    idx: 0,
    name: "a",
    mime: "image/png",
    size: 1,
    state: "ready",
    blob_id: id,
  },
];

// ---- The bridge ---------------------------------------------------------------

type Bridge = {
  status: Map<string, Json>;
  sendModes: Map<string, string>;
  messageMeta: Map<string, Json>;
  attachmentMeta: Map<string, Json[]>;
  retractNotices: Map<string, Json>;
  onEvent(event: Json): void;
  handleDirectMessageSend(c: unknown, d: Json): Promise<{ id: string } | null>;
  handleGroupMessageSend(c: unknown, d: Json): Promise<{ id: string } | null>;
  fetchLocalHistory(c: unknown): Promise<{ id: string }[] | null>;
  isEncryptedMessage(id: string): boolean;
  wasEncryptedMessage(id: string): boolean;
  onRowRemoved(fn: (id: string, channelId: string) => void): () => void;
  peerDeviceCount(peerId: string): number | undefined;
  timedSendAvailable(c: unknown): Json;
  primeSendMode(peer: string): Promise<void>;
  deleteForMe(c: string, ids: string[]): Promise<string[]>;
  deleteForEveryone(c: string, ids: string[]): Promise<Json>;
  canDeleteForEveryone(row: { id: string }): boolean;
  canDeleteForMe(row: { id: string }): boolean;
  rowMarker(id: string): string | undefined;
  expiresAt(id: string): number | undefined;
  dismissRetractNotice(key: string): void;
  dispose(): Promise<void>;
};

type Helpers = {
  E2EEBridge: new (client: unknown) => Bridge;
  attachE2EESendOptions: (d: Json, o: Json) => Json;
};
type EsbuildHook = (
  options: { filter: RegExp; namespace?: string },
  callback: (args: { path: string }) => unknown,
) => void;

let native: Native;
let storage: Map<string, string>;
let routes: Map<string, () => Response | Promise<Response>>;
let lib: Helpers;
let outDir: string;
let documentListeners: Map<string, () => void>;
const bridges: Bridge[] = [];

before(async () => {
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve("vite"))("esbuild");
  const bundled = await esbuild.build({
    stdin: {
      contents: readFileSync(SOURCE, "utf8"),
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
          build.onResolve({ filter: /^[^./]/ }, (a: { path: string }) => ({
            path: a.path,
            namespace: "stub",
          }));
          build.onLoad(
            { filter: /.*/, namespace: "stub" },
            (a: { path: string }) => {
              if (a.path === "@capacitor/core") {
                return {
                  contents:
                    "export const Capacitor = globalThis.__ephStub.Capacitor;" +
                    "export const registerPlugin = () => globalThis.__ephStub.plugin;",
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
                // The Encrypted-only latch reads a signal on every send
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
            },
          );
        },
      },
    ],
  });
  outDir = mkdtempSync(join(tmpdir(), "e2ee-eph-"));
  const file = join(outDir, "e2ee.mjs");
  writeFileSync(file, bundled.outputFiles[0].text);

  const g = globalThis as Record<string, unknown>;
  g.window ??= { location: new URL("http://localhost/") };
  g.__ephStub = {
    Capacitor: {
      getPlatform: () => (native.shell === "android" ? "android" : "web"),
      isNativePlatform: () => native.shell === "android",
      isPluginAvailable: () => true,
    },
    plugin: {
      async call(args: { __cmd: string } & Json) {
        const { __cmd, ...rest } = args;
        try {
          return {
            json: JSON.stringify((await native.run(__cmd, rest)) ?? null),
          };
        } catch (error) {
          throw new Error(JSON.stringify(error));
        }
      },
      async addListener(name: string, fn: (p: unknown) => void) {
        if (name === "e2ee-messages-removed") native.emit = fn;
        return {
          remove: async () => {
            if (native.emit === fn) native.emit = null;
          },
        };
      },
    },
  };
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
    addEventListener: (n: string, fn: () => void) =>
      void documentListeners.set(n, fn),
    removeEventListener: (n: string) => void documentListeners.delete(n),
  };
  g.fetch = async (url: string, init: RequestInit = {}) => {
    const path = url
      .replace("http://test.invalid", "")
      .replace("http://files.invalid", "");
    const method = init.method ?? "GET";
    log.push(`${method} ${path}`);
    requests.push({
      method,
      path,
      headers: (init.headers ?? {}) as Json,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const route = routes.get(`${method} ${path}`);
    return route ? await route() : new Response("{}", { status: 500 });
  };
  lib = (await import(pathToFileURL(file).href)) as Helpers;
});

after(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const quiet = { error: console.error, warn: console.warn };
beforeEach(() => {
  native = new Native();
  storage = new Map();
  documentListeners = new Map();
  log = [];
  requests = [];
  warnings = [];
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
  console.error = (...a: unknown[]) => void warnings.push(a);
  console.warn = (...a: unknown[]) => void warnings.push(a);
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
});
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.dispose();
  mock.timers.reset();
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

/** The parts of stoat.js's collections the bridge reads and writes. */
function fakeClient() {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const emitted: [string, ...unknown[]][] = [];
  const objects = new Map<string, Json & { id: string; channelId: string }>();
  const channels = new Map<string, Json & { id: string }>();
  const unreads = new Map<string, Json>();
  const client = {
    user: { id: SELF, e2eeEnabled: true, async edit() {} },
    users: new Map<string, Json>([[PEER, { id: PEER, username: "peer" }]]),
    sessionId: "01SESSION",
    authenticationHeader: ["X-Session-Token", "token"],
    configuration: { features: { autumn: { url: "http://files.invalid" } } },
    options: { baseURL: "http://test.invalid" },
    sent: [] as Json[],
    emitted,
    events: {
      send(event: Json) {
        log.push(`send:${event.type}`);
        client.sent.push(event);
      },
    },
    api: { get: async () => ({}) },
    channels: Object.assign(channels, {
      updateUnderlyingObject(id: string, key: string, value: unknown) {
        channels.get(id)![key] = value;
      },
    }),
    channelUnreads: {
      has: (id: string) => unreads.has(id),
      for: (c: { id: string }) => unreads.get(c.id)!,
      updateUnderlyingObject(id: string, key: string, value: unknown) {
        unreads.get(id)![key] = value;
      },
      rows: unreads,
    },
    messages: {
      objects,
      has: (id: string) => objects.has(id),
      get: (id: string) => objects.get(id),
      values: () => objects.values(),
      getUnderlyingObject: (id: string) => objects.get(id),
      delete: (id: string) => void objects.delete(id),
      getOrCreate(id: string, data: Json, isNew: boolean) {
        const had = objects.get(id);
        if (had) return had;
        const made = { ...data, id, channelId: data.channel as string };
        objects.set(id, made);
        if (isNew) client.emit("messageCreate", made);
        return made;
      },
    },
    on(name: string, fn: (...a: unknown[]) => void) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    emit(name: string, ...args: unknown[]) {
      emitted.push([name, ...args]);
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
    noted: [] as unknown[],
    noteEncryptedMessage(id: string, origin: string) {
      (this.noted as unknown[]).push([id, origin]);
      this.lastMessageId = id;
    },
  });
  channels.set(GROUP, {
    id: GROUP,
    type: "Group",
    recipientIds: new Set([SELF, PEER]),
    noted: [],
    noteEncryptedMessage() {},
  });
  return client;
}

type FakeClient = ReturnType<typeof fakeClient>;

/** Let queued promises run; immune to the mocked clock. */
async function settle() {
  for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r));
}

async function tick(ms: number) {
  mock.timers.tick(ms);
  await settle();
}

function installShell(shell: Shell) {
  native.shell = shell;
  const w = globalThis.window as unknown as Json;
  delete w.__TAURI__;
  delete w.slogaShell;
  w.addEventListener ??= () => {};
  w.removeEventListener ??= () => {};
  if (shell === "tauri") {
    w.__TAURI__ = {
      core: {
        invoke: (cmd: string, args: Json) => native.run(cmd, args ?? {}),
      },
      event: {
        async listen(name: string, fn: (e: { payload: unknown }) => void) {
          if (name !== "e2ee-messages-removed") return () => {};
          if (native.listenGate) await native.listenGate;
          native.emit = (payload) => fn({ payload });
          return () => (native.emit = null);
        },
      },
    };
  } else if (shell === "electron") {
    w.slogaShell = {
      name: "sloga-electron",
      platform: "linux",
      e2ee: {
        async invoke(cmd: string, args: Json) {
          try {
            return { ok: await native.run(cmd, args ?? {}) };
          } catch (err) {
            return { err };
          }
        },
        on(name: string, fn: (p: unknown) => void) {
          if (name === "e2ee-messages-removed" && native.old) {
            throw new Error(`event not allowed: ${name}`);
          }
          if (name === "e2ee-messages-removed") native.emit = fn;
          return () => (native.emit = null);
        },
      },
    };
  }
}

async function ready(
  opts: { shell?: Shell; old?: boolean; client?: FakeClient } = {},
) {
  native.old = opts.old === true;
  installShell(opts.shell ?? "tauri");
  const client = opts.client ?? fakeClient();
  const bridge = new lib.E2EEBridge(client);
  bridges.push(bridge);
  client.emit("ready");
  await settle();
  await tick(100);
  log = [];
  native.args = [];
  return { bridge, client, dm: client.channels.get(DM)! };
}

const sendData = (options?: Json): Json => {
  const data: Json = { content: "hello" };
  return options ? lib.attachE2EESendOptions(data, options) : data;
};

const cmds = (...names: string[]) =>
  native.args.filter((a) => names.includes(a.cmd));
const deletes = () => requests.filter((r) => r.method === "DELETE");

async function refusal(run: Promise<unknown>): Promise<Json & Error> {
  try {
    await run;
  } catch (error) {
    return error as Json & Error;
  }
  assert.fail("expected a refusal");
}

const envelope = (extra: Json = {}): Json => ({
  type: "E2EEMessage",
  id: "01ENV",
  recipient_user_id: SELF,
  recipient_device_id: DEV,
  sender_user_id: PEER,
  sender_device_id: "PD",
  protocol_version: 1,
  sequence: 1,
  ciphertext: "x",
  content_type: "olm",
  ...extra,
});

// ---- Routing ---------------------------------------------------------------------

test("routing: shell x timed x group, every shell's way of saying no", async () => {
  for (const shell of ["tauri", "electron", "android"] as const) {
    for (const old of [false, true]) {
      for (const ttlS of [undefined, 60]) {
        for (const group of [false, true]) {
          native = new Native();
          requests = [];
          const at = JSON.stringify({ shell, old, ttlS, group });
          const { bridge, client } = await ready({ shell, old });
          const options = ttlS ? { mid: mid(1), ttlS } : { mid: mid(1) };
          const run = group
            ? bridge.handleGroupMessageSend(
                client.channels.get(GROUP),
                sendData(options),
              )
            : bridge.handleDirectMessageSend(
                client.channels.get(DM),
                sendData(options),
              );
          const base = group ? "e2ee_encrypt_group" : "e2ee_encrypt";
          if (ttlS && (old || group)) {
            const error = await refusal(run);
            assert.equal(error.kind, "refused", at);
            assert.equal(
              error.reason,
              group ? "not_encrypted_dm" : "shell_lacks",
              at,
            );
            assert.equal(error.permanent, true, at);
            assert.equal(error.name, "E2EESendError", at);
            assert.deepEqual(cmds(base, `${base}_with`), [], at);
            assert.deepEqual(
              requests.filter((r) => r.method === "POST"),
              [],
              at,
            );
            continue;
          }
          assert.ok(await run, at);
          const sent = cmds(base, `${base}_with`);
          assert.deepEqual(
            sent.map((s) => s.cmd),
            [old ? base : `${base}_with`],
            at,
          );
          assert.deepEqual(
            sent[0].args.options,
            old
              ? undefined
              : { mid: mid(1), eph: ttlS ? { ttl_s: ttlS } : null },
            at,
          );
          if (!old) assert.ok("eph" in (sent[0].args.options as Json), at);
        }
      }
    }
  }
});

test("a send without options still carries a message id of its own", async () => {
  const { bridge, dm } = await ready();
  await bridge.handleDirectMessageSend(dm, sendData());
  const [sent] = cmds("e2ee_encrypt_with");
  const options = sent.args.options as Json;
  assert.match(options.mid as string, /^01K[0-9]{23}$/);
  assert.equal(options.eph, null);
});

test("a timer that was lost or garbled on the way is refused, never dropped", async () => {
  const { bridge, dm } = await ready();
  for (const bad of [{ mid: mid(1), ttlS: 1 }, { mid: "x" }, { ttlS: 60 }]) {
    const error = await refusal(
      bridge.handleDirectMessageSend(dm, sendData(bad)),
    );
    assert.equal(error.reason, "invalid_options");
  }
  assert.deepEqual(cmds("e2ee_encrypt", "e2ee_encrypt_with"), []);
});

test("no fallback: nothing the new command answers is routed to the old one", async () => {
  for (const [error, reason] of [
    ["Command e2ee_encrypt_with not found", "shell_lacks"],
    ["e2ee_encrypt_with not allowed. Command not found", "shell_lacks"],
    ["invalid args `options` for command `e2ee_encrypt_with`", "rejected"],
    [{ type: "invalid_argument", field: "options" }, "invalid_options"],
    [{ type: "invalid_argument", field: "mid_expired" }, "mid_expired"],
    [{ type: "invalid_argument", field: "mid_deleted" }, "mid_deleted"],
    [{ type: "invalid_argument", field: "name" }, "shell_lacks"],
  ] as const) {
    for (const ttlS of [undefined, 60]) {
      native = new Native();
      native.handlers.set("e2ee_encrypt_with", () => {
        throw error;
      });
      const { bridge, dm } = await ready();
      const thrown = await refusal(
        bridge.handleDirectMessageSend(
          dm,
          sendData(ttlS ? { mid: mid(1), ttlS } : { mid: mid(1) }),
        ),
      );
      // Re-pinned (fe_fix round 3, item 1): an unknown-command answer to an
      // untimed send is refused for now, not for good: the shell is old and
      // the retry goes through e2ee_encrypt (next test). Timed: for good.
      const unknown = reason === "shell_lacks";
      assert.equal(
        thrown.reason,
        unknown && ttlS === undefined ? "shell_unknown" : reason,
      );
      assert.equal(thrown.permanent, !(unknown && ttlS === undefined));
      assert.equal(cmds("e2ee_encrypt_with").length, 1, "not tried again");
      assert.equal(cmds("e2ee_encrypt").length, 0, JSON.stringify(error));
    }
  }
  assert.deepEqual(
    requests.filter((r) => r.path === "/e2ee/messages"),
    [],
  );
});

// fe_fix round 3, item 1: a new webview on an OLD Android shell
test("an old shell that looked new: marked missing, an untimed send retries through e2ee_encrypt", async () => {
  for (const group of [false, true]) {
    for (const ttlS of [undefined, 60]) {
      native = new Native();
      requests = [];
      const at = JSON.stringify({ group, ttlS });
      // The old plugin fails every command in engine() before its
      // unknown-command branch, so the sweep reads as a typed error...
      native.handlers.set("e2ee_sweep", () => {
        throw { type: "protector_locked" };
      });
      // ...and once the engine opens, the `_with` command is unknown
      for (const cmd of ["e2ee_encrypt_with", "e2ee_encrypt_group_with"]) {
        native.handlers.set(cmd, () => {
          throw { type: "invalid_argument", field: "name" };
        });
      }
      const { bridge, client } = await ready({ shell: "android" });
      const send = () =>
        group
          ? bridge.handleGroupMessageSend(
              client.channels.get(GROUP),
              sendData(ttlS ? { mid: mid(1), ttlS } : { mid: mid(1) }),
            )
          : bridge.handleDirectMessageSend(
              client.channels.get(DM),
              sendData(ttlS ? { mid: mid(1), ttlS } : { mid: mid(1) }),
            );
      const base = group ? "e2ee_encrypt_group" : "e2ee_encrypt";
      const thrown = await refusal(send());
      if (ttlS !== undefined) {
        // Timed: refused for good (a group refuses any timer before asking)
        assert.equal(thrown.permanent, true, at);
        assert.deepEqual(cmds(base), [], `never sent untimed ${at}`);
        continue;
      }
      assert.equal(thrown.reason, "shell_unknown", at);
      assert.equal(thrown.permanent, false, at);
      assert.equal(cmds(`${base}_with`).length, 1, at);
      assert.equal(cmds(base).length, 0, `no fallback in the same send ${at}`);
      // A sweep after it (typed error again) does not make it "present"
      await tick(10_000);
      native.args = [];
      assert.ok(await send(), at);
      assert.deepEqual(
        cmds(base, `${base}_with`).map((c) => c.cmd),
        [base],
        `the retry goes through the old command ${at}`,
      );
    }
  }
});

// fe_fix round 3, item 3: the words of a refusal for one device of several
test("the peer's active devices are read with the capability hint", async () => {
  native.handlers.set("e2ee_conversation_state", (args) => ({
    peer_user_id: args.peerUserId,
    encrypted_since: 1,
    devices: [
      { device_id: "PD", status: "active", features: 1 },
      { device_id: "PD2", status: "active", features: 0 },
      { device_id: "OLD", status: "revoked", features: 0 },
    ],
  }));
  const { bridge, dm } = await ready();
  bridge.timedSendAvailable(dm);
  await settle();
  assert.equal(bridge.peerDeviceCount(PEER), 2, "active ones only");
  assert.equal(bridge.peerDeviceCount("01NOBODY"), undefined);
});

test("a shell that could not be asked sends no timed message, and may be asked again", async () => {
  native.handlers.set("e2ee_sweep", () => {
    throw "bridge hiccup";
  });
  const { bridge, dm } = await ready();
  const error = await refusal(
    bridge.handleDirectMessageSend(dm, sendData({ mid: mid(1), ttlS: 60 })),
  );
  assert.equal(error.reason, "shell_unknown");
  assert.equal(error.permanent, false);
  assert.deepEqual(cmds("e2ee_encrypt", "e2ee_encrypt_with"), []);
  native.handlers.clear();
  assert.ok(
    await bridge.handleDirectMessageSend(
      dm,
      sendData({ mid: mid(1), ttlS: 60 }),
    ),
  );
});

test("a timed message that did not come back as one is never submitted", async () => {
  native.handlers.set("e2ee_encrypt_with", () => ({
    message_id: rid(1),
    payload: { envelopes: [{}] },
    revoked_devices: [],
  }));
  const { bridge, dm } = await ready();
  const error = await refusal(
    bridge.handleDirectMessageSend(dm, sendData({ mid: mid(1), ttlS: 60 })),
  );
  assert.equal(error.reason, "rejected");
  assert.deepEqual(
    requests.filter((r) => r.path === "/e2ee/messages"),
    [],
  );
});

test("peer_lacks_capability: one listing read, one retry, the timer kept", async () => {
  let refused = 0;
  native.handlers.set("e2ee_encrypt_with", (args) => {
    if (refused++ === 0) {
      throw { type: "peer_lacks_capability", device_ids: ["PD"] };
    }
    return native.store(args);
  });
  const { bridge, dm } = await ready();
  assert.ok(
    await bridge.handleDirectMessageSend(
      dm,
      sendData({ mid: mid(1), ttlS: 60 }),
    ),
  );
  const sent = cmds("e2ee_encrypt_with");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].args.options, sent[0].args.options);
  assert.equal(log.filter((l) => l === `GET /e2ee/devices/${PEER}`).length, 1);
  // The listing reached the core whole: the capability bits are signed
  const [reconcile] = cmds("e2ee_reconcile_devices");
  assert.deepEqual(reconcile.args.devices, [
    { device_id: "PD", features: 1, features_signature: "sig" },
  ]);
});

test("peer_lacks_capability twice is surfaced with the devices; nothing is sent", async () => {
  native.handlers.set("e2ee_encrypt_with", () => {
    throw { type: "peer_lacks_capability", device_ids: ["PD", "PE"] };
  });
  const { bridge, dm } = await ready();
  const error = await refusal(
    bridge.handleDirectMessageSend(dm, sendData({ mid: mid(1), ttlS: 60 })),
  );
  assert.equal(error.reason, "peer_lacks");
  assert.deepEqual(error.deviceIds, ["PD", "PE"]);
  assert.equal(cmds("e2ee_encrypt_with").length, 2);
  assert.equal(cmds("e2ee_encrypt").length, 0);
  assert.deepEqual(
    requests.filter((r) => r.path === "/e2ee/messages"),
    [],
  );
});

test("a first send that upgrades mid-send keeps the timer, or is refused", async () => {
  for (const lacks of [false, true]) {
    native = new Native();
    requests = [];
    native.mode = "plaintext";
    native.handlers.set("e2ee_encrypt_with", (args) => {
      if (!args.peerBundle) throw { type: "needs_bundle", user_id: PEER };
      if (lacks) throw { type: "peer_lacks_capability", device_ids: ["PD"] };
      return native.store(args);
    });
    const { bridge, client, dm } = await ready();
    client.users.set(PEER, { id: PEER, username: "p", e2eeEnabled: true });
    const run = bridge.handleDirectMessageSend(
      dm,
      sendData({ mid: mid(1), ttlS: 60 }),
    );
    if (lacks) {
      assert.equal((await refusal(run)).reason, "peer_lacks");
      assert.deepEqual(
        requests.filter((r) => r.method === "POST"),
        [],
      );
    } else {
      const sent = await run;
      assert.ok(sent, "never null: that would send it plain");
      assert.ok(bridge.isEncryptedMessage(sent.id));
      const last = cmds("e2ee_encrypt_with").at(-1)!;
      assert.deepEqual(last.args.options, {
        mid: mid(1),
        eph: { ttl_s: 60 },
      });
    }
    assert.equal(cmds("e2ee_encrypt").length, 0);
  }
});

test("the echo and history carry the timer, the message id and the markers", async () => {
  native.rows = [
    textRow(1, { kind: "deleted", content: null, eph: true }),
    textRow(2, { kind: "expired", content: null, eph: true }),
    textRow(3, { eph: true, expires_at: T0 + 60_000, client_mid: mid(3) }),
    textRow(4),
  ];
  const { bridge, client, dm } = await ready();
  const sent = (await bridge.handleDirectMessageSend(
    dm,
    sendData({ mid: mid(1), ttlS: 60 }),
  ))!;
  const echo = bridge.messageMeta.get(sent.id)!;
  assert.equal(echo.mid, mid(1));
  assert.equal(echo.eph, true);
  assert.equal(echo.direction, "out");
  assert.equal(bridge.expiresAt(sent.id), echo.expiresAt);
  assert.ok((echo.expiresAt as number) > T0);

  await bridge.fetchLocalHistory(dm);
  assert.equal(bridge.rowMarker(rid(1)), "deleted");
  assert.equal(bridge.rowMarker(rid(2)), "expired");
  assert.equal(bridge.rowMarker(rid(3)), undefined);
  assert.equal(bridge.expiresAt(rid(3)), T0 + 60_000);
  assert.equal(bridge.expiresAt(rid(4)), undefined);
  const line = client.messages.get(rid(1))!;
  assert.equal(line.content, undefined);
  assert.equal(line.flags, 1, "a marker never notifies");
  assert.notEqual(line.author, PEER);
  assert.equal(client.messages.get(rid(4))!.flags, undefined);
});

// ---- Removals --------------------------------------------------------------------

async function shown(rows: Row[], opts: Parameters<typeof ready>[0] = {}) {
  native.rows = rows;
  const r = await ready(opts);
  await r.bridge.fetchLocalHistory(r.dm);
  await tick(100);
  r.client.emitted.length = 0;
  (r.dm.noted as unknown[]).length = 0;
  log = [];
  requests = [];
  native.args = [];
  return r;
}

const removals = (client: FakeClient) =>
  client.emitted.filter(([n]) => n.startsWith("messageDelete"));

test("a removed row leaves the app with both delete events, on every shell", async () => {
  for (const shell of ["tauri", "electron", "android"] as const) {
    native = new Native();
    const { bridge, client } = await shown([textRow(1), textRow(2)], { shell });
    native.rows = [textRow(1)];
    assert.ok(native.emit, `${shell}: subscribed`);
    native.emit({ removed: [[PEER, rid(2)]] });
    await settle();
    assert.deepEqual(
      removals(client).map(([name, a]) => [
        name,
        typeof a === "string" ? a : (a as Json).id,
      ]),
      [
        ["messageDeleteId", rid(2)],
        ["messageDelete", rid(2)],
      ],
      shell,
    );
    assert.equal(client.messages.has(rid(2)), false);
    assert.equal(
      bridge.isEncryptedMessage(rid(2)),
      false,
      "no object, no trust",
    );
    assert.equal(bridge.messageMeta.has(rid(2)), false);
    assert.equal(bridge.isEncryptedMessage(rid(1)), true);
  }
});

test("a marker left in its place is shown: no text, no notification, no unread", async () => {
  const { bridge, client, dm } = await shown([textRow(1), textRow(2)]);
  native.rows[1] = textRow(2, { kind: "deleted", content: null, eph: true });
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  assert.equal(bridge.rowMarker(rid(2)), "deleted");
  const line = client.messages.get(rid(2))!;
  assert.equal(line.content, undefined);
  assert.equal(line.flags, 1);
  assert.equal(bridge.isEncryptedMessage(rid(2)), true, "a trusted row");
  const order = client.emitted.map(([n]) => n);
  assert.deepEqual(order, [
    "messageDeleteId",
    "messageDelete",
    "messageCreate",
  ]);
  assert.deepEqual(dm.noted, [], "no bump");
});

test("an older marker is not announced as the newest row", async () => {
  const { bridge, client } = await shown([textRow(1), textRow(2)]);
  native.rows[0] = textRow(1, { kind: "deleted", content: null, eph: true });
  native.emit!({ removed: [[PEER, rid(1)]] });
  await settle();
  assert.equal(bridge.rowMarker(rid(1)), "deleted");
  assert.equal(client.emitted.filter(([n]) => n === "messageCreate").length, 0);
});

test("a forged or repeated report removes nothing, loops nowhere and calls no one", async () => {
  const { bridge, client } = await shown([
    textRow(1),
    ownRow(2, { attachments: blob("b2") }),
  ]);
  for (let i = 0; i < 5; i++) {
    native.emit!({
      removed: [
        [PEER, rid(1)],
        [PEER, rid(2)],
        [PEER, rid(99)],
      ],
    });
    await tick(1_000);
  }
  assert.deepEqual(
    removals(client).filter(([, a]) => a !== rid(99)),
    [],
  );
  assert.equal(client.messages.has(rid(1)), true);
  assert.equal(bridge.isEncryptedMessage(rid(2)), true);
  assert.deepEqual(requests, [], "never a network call");
  assert.equal(cmds("e2ee_sweep").length, 0, "a re-read asks for no sweep");
  for (const junk of [null, 7, "x", { removed: [[1, 2]] }, { removed: "a" }]) {
    native.emit!(junk);
  }
  await settle();
  assert.equal(client.messages.has(rid(1)), true);
});

test("a report under the wrong chat, or of a server's message, removes nothing", async () => {
  const { bridge, client, dm } = await shown([
    textRow(1),
    textRow(2, { kind: "gap", content: null }),
  ]);
  // A message of the server's own, in some other channel
  client.messages.getOrCreate("01SERVERROW", { channel: "01SERVER" }, false);
  for (const pair of [
    [GROUP, rid(1)],
    ["01OTHERPEER", rid(1)],
    [PEER, rid(2)],
    [PEER, "01SERVERROW"],
  ]) {
    native.emit!({ removed: [pair] });
    await settle();
  }
  assert.deepEqual(removals(client), []);
  assert.equal(bridge.isEncryptedMessage(rid(1)), true);
  assert.equal(client.messages.has("01SERVERROW"), true);
  // Nor is a row not loaded yet hidden from a later history read
  native.emit!({ removed: [["01OTHERPEER", rid(3)]] });
  await settle();
  native.rows.push(textRow(3));
  const loaded = await bridge.fetchLocalHistory(dm);
  assert.ok(loaded!.some((r) => r.id === rid(1)));
  assert.ok(loaded!.some((r) => r.id === rid(3)));
});

test("a report of a line already shown changes nothing", async () => {
  const { client } = await shown([
    textRow(1),
    textRow(2, { kind: "deleted", content: null, eph: true }),
  ]);
  for (let i = 0; i < 3; i++) {
    native.emit!({ removed: [[PEER, rid(2)]] });
    await settle();
  }
  assert.deepEqual(client.emitted, []);
});

test("a store that cannot be read hides no row that is still there", async () => {
  const { bridge, client, dm } = await shown([
    textRow(1),
    textRow(2, { eph: true, expires_at: T0 + 5_000 }),
  ]);
  const locked = () => {
    throw { type: "protector_locked" };
  };
  native.handlers.set("e2ee_history", locked);
  native.emit!({
    removed: [
      [PEER, rid(1)],
      [PEER, rid(2)],
    ],
  });
  await settle();
  assert.equal(client.messages.has(rid(1)), true);
  assert.equal(client.messages.has(rid(2)), true, "its time is not up");
  await tick(6_000);
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  assert.equal(client.messages.has(rid(2)), false, "its time is up");
  native.handlers.delete("e2ee_history");
  const loaded = await bridge.fetchLocalHistory(dm);
  assert.ok(loaded!.some((r) => r.id === rid(1)));
});

test("the event never deletes a file, even for an own timed row whose time is up", async () => {
  const { client } = await shown([
    ownRow(2, {
      eph: true,
      expires_at: T0 + 3_600_000,
      attachments: blob("b2"),
    }),
  ]);
  native.rows = [];
  native.emit!({ removed: [[PEER, rid(2)]] });
  await tick(1_000);
  assert.equal(client.messages.has(rid(2)), false);
  assert.deepEqual(deletes(), []);
  // And its removal before its time is no expiry later either
  routes.set("DELETE /e2ee/b2", () => new Response(null, { status: 204 }));
  await tick(3_700_000);
  assert.deepEqual(deletes(), []);
});

test("a row read before its removal is not brought back by a slow history read", async () => {
  const { bridge, client, dm } = await shown([textRow(1), textRow(2)]);
  let release: (() => void) | undefined;
  const stale = native.history({ peerUserId: PEER, before: null, limit: 50 });
  native.handlers.set("e2ee_history", async (args) => {
    if (args.limit !== 50) return native.history(args);
    await new Promise<void>((r) => (release = r));
    return stale;
  });
  const load = bridge.fetchLocalHistory(dm);
  await settle();
  native.rows = [textRow(1)];
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  release!();
  const loaded = await load;
  assert.equal(client.messages.has(rid(2)), false);
  assert.ok(!loaded!.some((r) => r.id === rid(2)));
  assert.ok(loaded!.some((r) => r.id === rid(1)));
});

test("the chat's last message and unread follow: markers never count", async () => {
  const { client, dm } = await shown([
    textRow(1),
    textRow(2, { kind: "expired", content: null, eph: true }),
    textRow(3),
    textRow(4, { attachments: blob("x") }),
  ]);
  dm.lastMessageId = rid(4);
  client.channelUnreads.rows.set(DM, {
    lastMessageId: rid(1),
    unreadCount: 2,
    unreadHasAttachments: true,
    messageMentionIds: new Set([rid(4)]),
  });
  native.rows = native.rows.filter((r) => r.id !== rid(4));
  native.emit!({ removed: [[PEER, rid(4)]] });
  await settle();
  assert.equal(dm.lastMessageId, rid(3));
  const unread = client.channelUnreads.rows.get(DM)!;
  assert.equal(unread.unreadCount, 1);
  assert.equal(unread.unreadHasAttachments, false);
  assert.equal((unread.messageMentionIds as Set<string>).size, 0);

  // An older row going changes the order of nothing
  native.rows = native.rows.filter((r) => r.id !== rid(1));
  native.emit!({ removed: [[PEER, rid(1)]] });
  await settle();
  assert.equal(dm.lastMessageId, rid(3));

  // The last one: the chat has no message left
  native.rows = native.rows.filter((r) => r.kind !== "text");
  native.emit!({ removed: [[PEER, rid(3)]] });
  await settle();
  assert.equal(dm.lastMessageId, undefined);
  assert.equal(unread.unreadCount, 0);
});

// fe_fix item 7: a report of an id nothing on this page knows
test("an id with no meta and no object: remembered as gone, no event, no recount", async () => {
  const { bridge, client, dm } = await shown([textRow(1)]);
  dm.lastMessageId = rid(1);
  client.channelUnreads.rows.set(DM, {
    lastMessageId: "0",
    unreadCount: 5,
    unreadHasAttachments: false,
    messageMentionIds: new Set<string>(),
  });
  for (const id of [rid(77), "01FORGEDFORGEDFORGEDFORGED"]) {
    native.emit!({ removed: [[PEER, id]] });
    await settle();
  }
  assert.deepEqual(removals(client), [], "no messageDelete / messageDeleteId");
  assert.equal(client.channelUnreads.rows.get(DM)!.unreadCount, 5);
  assert.equal(dm.lastMessageId, rid(1));
  assert.equal(cmds("e2ee_newest_message").length, 0, "nothing recomputed");
  assert.ok(
    cmds("e2ee_history").every((a) => a.args.limit === 1),
    "only the one-row re-read of each id",
  );
  // Remembered as gone (the store did not have it): a read already under
  // way cannot show it, as for any removal
  native.rows.push(textRow(77));
  const loaded = await bridge.fetchLocalHistory(dm);
  assert.ok(!loaded!.some((r) => r.id === rid(77)));
  assert.ok(loaded!.some((r) => r.id === rid(1)));
});

test("a mixed chat keeps its plain unread; only an incoming unread row counts", async () => {
  const { client } = await shown([textRow(1), ownRow(2), textRow(3)]);
  // 7 unread: 5 plain messages the store never sees, rows 1 and 3
  client.channelUnreads.rows.set(DM, {
    lastMessageId: "01ROW0000",
    unreadCount: 7,
    unreadHasAttachments: true,
    messageMentionIds: new Set<string>(),
  });
  const unread = client.channelUnreads.rows.get(DM)!;

  native.rows = native.rows.filter((r) => r.id !== rid(3));
  native.emit!({ removed: [[PEER, rid(3)]] });
  await settle();
  assert.equal(unread.unreadCount, 6, "one off, never down to the stored 1");
  assert.equal(unread.unreadHasAttachments, true, "the plain rest keeps it");

  // One's own row was never unread: nothing changes, nothing is re-read
  native.args = [];
  native.rows = native.rows.filter((r) => r.id !== rid(2));
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  assert.equal(unread.unreadCount, 6);
  assert.equal(
    cmds("e2ee_history").filter((a) => a.args.limit === 100).length,
    0,
    "no recount for a row that never counted",
  );
});

// fe_fix item 9
test("a removal sent before the subscription took hold is caught once it does", async () => {
  let release!: () => void;
  native.listenGate = new Promise<void>((r) => (release = r));
  native.rows = [textRow(1), textRow(2)];
  const { bridge, client, dm } = await ready();
  await bridge.fetchLocalHistory(dm);
  await tick(100);
  assert.equal(native.emit, null, "not live yet");
  assert.equal(client.messages.has(rid(2)), true);
  // Another window removed it; its event reached nobody here
  native.rows = [textRow(1)];
  client.emitted.length = 0;
  release();
  await settle();
  assert.ok(native.emit, "live now");
  assert.equal(client.messages.has(rid(2)), false, "re-read and dropped");
  assert.deepEqual(
    removals(client).map(([name]) => name),
    ["messageDeleteId", "messageDelete"],
  );
  assert.equal(client.messages.has(rid(1)), true, "a stored row stays");
  assert.deepEqual(requests, [], "never a network call");
});

// fe_fix round 2: the read-back walks newest first, at most 200 rows
test("the read-back once live takes the newest 200 known rows, newest first", async () => {
  let release!: () => void;
  native.listenGate = new Promise<void>((r) => (release = r));
  native.rows = Array.from({ length: 250 }, (_, i) => textRow(i + 1));
  const { bridge } = await ready();
  // Shuffled into the map, so the order cannot come from insertion
  const ids = native.rows.map((r) => r.id).sort(() => Math.random() - 0.5);
  for (const id of ids) {
    bridge.messageMeta.set(id, {
      conversation: PEER,
      direction: "in",
      thisDevice: false,
      eph: false,
      createdAt: 1,
    });
  }
  native.args = [];
  release();
  for (let i = 0; i < 10; i++) await settle();
  const reads = cmds("e2ee_history").filter((a) => a.args.limit === 1);
  assert.equal(reads.length, 200, "capped at 200");
  assert.deepEqual(
    reads.map((a) => a.args.before),
    Array.from({ length: 200 }, (_, i) => `${rid(250 - i)}0`),
    "newest first",
  );
  assert.deepEqual(requests, [], "never a network call");
});

// fe_fix round 2: removals a listener may believe
test("onRowRemoved hears a row read back as gone, and nothing else", async () => {
  const { bridge } = await shown([textRow(1), textRow(2)]);
  const heard: [string, string][] = [];
  const off = bridge.onRowRemoved((id, channelId) =>
    heard.push([id, channelId]),
  );
  // Still stored, or never known here: nothing
  native.emit!({
    removed: [
      [PEER, rid(1)],
      [PEER, rid(77)],
    ],
  });
  await settle();
  assert.deepEqual(heard, []);
  native.rows = [textRow(1)];
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  assert.deepEqual(heard, [[rid(2), DM]]);
  off();
  native.rows = [];
  native.emit!({ removed: [[PEER, rid(1)]] });
  await settle();
  assert.equal(heard.length, 1, "unsubscribed");
});

// fe_fix item 1: the plain-chat timer asks this before any server delete
test("an encrypted id stays known as encrypted after it was taken out", async () => {
  const { bridge, client } = await shown([textRow(1), textRow(2)]);
  client.messages.getOrCreate("01SERVERROW", { channel: DM }, false);
  assert.equal(bridge.wasEncryptedMessage(rid(2)), true);
  native.rows = [textRow(1)];
  native.emit!({ removed: [[PEER, rid(2)]] });
  await settle();
  assert.equal(bridge.isEncryptedMessage(rid(2)), false, "no trust");
  assert.equal(bridge.wasEncryptedMessage(rid(2)), true, "but never plain");
  assert.equal(bridge.wasEncryptedMessage("01SERVERROW"), false);
  assert.equal(bridge.wasEncryptedMessage(rid(99)), false);
});

// ---- Sweeping --------------------------------------------------------------------

test("a failed decrypt, a history read, a reconcile and a send each sweep", async () => {
  const { bridge, dm } = await ready();
  const swept = async (what: string, run: () => Promise<unknown>) => {
    native.args = [];
    await run();
    await settle();
    await tick(100);
    assert.equal(cmds("e2ee_sweep").length, 1, what);
  };
  native.handlers.set("e2ee_decrypt", () => {
    throw { type: "storage" };
  });
  await swept("failed decrypt", async () => bridge.onEvent(envelope()));
  await swept("burst of failed decrypts", async () => {
    for (let i = 0; i < 20; i++) bridge.onEvent(envelope({ id: `01E${i}` }));
  });
  await swept("history", () => bridge.fetchLocalHistory(dm));
  await swept("reconcile", async () =>
    bridge.onEvent({
      type: "E2EEDeviceCreate",
      user_id: PEER,
      device_id: "PE",
    }),
  );
  await swept("send", () => bridge.handleDirectMessageSend(dm, sendData()));
  native.handlers.set("e2ee_encrypt_with", () => {
    throw { type: "storage" };
  });
  await swept("failed send", () =>
    bridge.handleDirectMessageSend(dm, sendData()).catch(() => {}),
  );
});

test("the timer sweeps when a row's time comes, with the app idle", async () => {
  const { client } = await shown([
    textRow(1, { eph: true, expires_at: T0 + 20_000 }),
  ]);
  native.handlers.set("e2ee_sweep", () => {
    if (Date.now() < T0 + 20_000)
      return { removed: [], next_deadline_ms: null };
    native.rows = [];
    return { removed: [[PEER, rid(1)]], next_deadline_ms: null };
  });
  await tick(15_000);
  assert.equal(client.messages.has(rid(1)), true);
  await tick(6_000);
  assert.equal(client.messages.has(rid(1)), false);
});

test("a lost event does not keep an expired row on screen", async () => {
  const { client } = await shown([
    textRow(1, { eph: true, expires_at: T0 + 5_000 }),
  ]);
  native.emit = null;
  native.handlers.set("e2ee_sweep", () => {
    if (Date.now() >= T0 + 5_000) native.rows = [];
    return { removed: [], next_deadline_ms: null };
  });
  await tick(6_000);
  await settle();
  assert.equal(client.messages.has(rid(1)), false);
});

test("a message that expired while it was being sent does not stay as an echo", async () => {
  let release: (() => void) | undefined;
  routes.set("POST /e2ee/messages", async () => {
    await new Promise<void>((r) => (release = r));
    return json({ receipts: [{ status: "Queued", id: "01RECEIPT" }] });
  });
  const { bridge, client, dm } = await ready();
  const sending = bridge.handleDirectMessageSend(
    dm,
    sendData({ mid: mid(1), ttlS: 5 }),
  );
  await settle();
  await tick(10_000);
  native.rows = [];
  release!();
  const sent = (await sending)!;
  await tick(2_000);
  assert.equal(client.messages.has(sent.id), false);
});

test("a visible window sweeps; a disposed bridge has no timer and no listener", async () => {
  const { bridge } = await shown([
    textRow(1, { eph: true, expires_at: T0 + 600_000 }),
  ]);
  documentListeners.get("visibilitychange")!();
  await tick(100);
  assert.equal(cmds("e2ee_sweep").length, 1);
  await bridge.dispose();
  assert.equal(documentListeners.size, 0);
  assert.equal(native.emit, null);
  native.args = [];
  await tick(3_600_000);
  assert.deepEqual(native.args, []);
});

test("an old shell is asked once, warns about nothing and does as before", async () => {
  for (const shell of ["tauri", "electron", "android"] as const) {
    native = new Native();
    warnings = [];
    native.rows = [textRow(1)];
    native.old = true;
    installShell(shell);
    const client = fakeClient();
    const bridge = new lib.E2EEBridge(client);
    bridges.push(bridge);
    client.emit("ready");
    await settle();
    await tick(100);
    const dm = client.channels.get(DM)!;
    await bridge.fetchLocalHistory(dm);
    await bridge.handleDirectMessageSend(dm, sendData());
    documentListeners.get("visibilitychange")!();
    await tick(3_600_000);
    assert.equal(cmds("e2ee_sweep").length, 1, shell);
    assert.equal(cmds("e2ee_encrypt").length, 1, shell);
    assert.deepEqual(
      native.args.filter((a) => NEW_COMMANDS.has(a.cmd)).map((a) => a.cmd),
      ["e2ee_sweep"],
      shell,
    );
    // ("[protected]" lines are this fake client's, not the bridge's)
    assert.deepEqual(
      warnings.filter(([line]) => !String(line).startsWith("[protected]")),
      [],
      shell,
    );
    await bridge.primeSendMode(PEER);
    assert.deepEqual(bridge.timedSendAvailable(dm), {
      ok: false,
      reason: "own_old",
    });
    assert.equal(bridge.canDeleteForEveryone({ id: rid(1) }), false);
    assert.equal(
      ((await bridge.deleteForEveryone(DM, [rid(1)])) as Json).ok,
      false,
    );
    assert.equal(
      (await refusal(bridge.deleteForMe(DM, [rid(1)]))).reason,
      "unsupported",
    );
    assert.ok(client.messages.has(rid(1)));
  }
});

// ---- Silent outcomes ---------------------------------------------------------------

test("silent outcomes are acked and show nothing: no bump, no create, no history read", async () => {
  for (const silent of [
    "delete",
    "duplicate",
    "deleted",
    "receipt",
    "unknown_later",
    undefined,
  ]) {
    native = new Native();
    const { bridge, client, dm } = await shown([textRow(1)]);
    native.handlers.set("e2ee_decrypt", () => ({
      kind: "duplicate",
      id: "01ENV",
      ...(silent ? { silent } : {}),
    }));
    client.sent.length = 0;
    bridge.onEvent(envelope());
    await tick(100);
    assert.deepEqual(client.sent, [{ type: "E2EEAck", ids: ["01ENV"] }]);
    assert.deepEqual(client.emitted, [], String(silent));
    assert.deepEqual(dm.noted, []);
    assert.deepEqual(requests, [], String(silent));
    assert.equal(cmds("e2ee_history").length, 0, String(silent));
  }
});

test("delete_parked reads the sender's listing, a burst at most twice", async () => {
  const { bridge } = await shown([textRow(1)]);
  native.handlers.set("e2ee_decrypt", () => ({
    kind: "duplicate",
    id: "01ENV",
    silent: "delete_parked",
  }));
  for (let i = 0; i < 10; i++) bridge.onEvent(envelope());
  await settle();
  const listings = () =>
    log.filter((l) => l === `GET /e2ee/devices/${PEER}`).length;
  assert.equal(listings(), 1);
  await tick(31_000);
  assert.equal(listings(), 2);
  await tick(120_000);
  assert.equal(listings(), 2);
});

test("the expired line: mode refreshed, one row under its id, never a second", async () => {
  const { bridge, client, dm } = await shown([textRow(1)]);
  native.handlers.set("e2ee_decrypt", () => ({
    kind: "duplicate",
    id: "01ENV",
    silent: "expired",
    conversation: PEER,
    row_id: rid(5),
  }));
  native.rows.push(
    textRow(5, { kind: "expired", content: null, eph: true, created_at: 50 }),
  );
  bridge.onEvent(envelope());
  await settle();
  assert.equal(bridge.rowMarker(rid(5)), "expired");
  assert.equal(bridge.messageMeta.get(rid(5))!.createdAt, 50);
  assert.ok(cmds("e2ee_send_mode").length >= 1);

  native.rows[1].created_at = 99;
  bridge.onEvent(envelope({ id: "01ENV2" }));
  await settle();
  assert.equal(bridge.messageMeta.get(rid(5))!.createdAt, 99, "renewed");
  assert.equal(client.emitted.filter(([n]) => n === "messageCreate").length, 1);
  assert.deepEqual(dm.noted, []);
});

// ---- Deletes ------------------------------------------------------------------------

const PENDING_KEY = `sloga.e2ee.retract.v1:${SELF}:${DEV}`;

test("delete for me: the row goes here, and nothing leaves the device", async () => {
  const { bridge, client } = await shown([
    ownRow(1, { eph: true, expires_at: T0 + 30_000, attachments: blob("b1") }),
    textRow(2, { attachments: blob("b2") }),
  ]);
  assert.equal(bridge.canDeleteForMe({ id: rid(1) }), true);
  assert.deepEqual(await bridge.deleteForMe(DM, [rid(1), rid(2)]), [
    rid(1),
    rid(2),
  ]);
  await settle();
  assert.equal(client.messages.has(rid(1)), false);
  assert.equal(client.messages.has(rid(2)), false);
  await tick(120_000);
  assert.deepEqual(requests, []);
  assert.equal(storage.has(PENDING_KEY), false);
});

test("delete for everyone: written down, then native by mid, then POST, then the files", async () => {
  routes.set("DELETE /e2ee/b1", () => new Response(null, { status: 204 }));
  const { bridge, client } = await shown([
    ownRow(1, { attachments: blob("b1") }),
  ]);
  native.handlers.set("e2ee_delete_for_everyone", (args) => {
    assert.ok(storage.get(PENDING_KEY)?.includes(mid(1)), "before the call");
    return native.answer("e2ee_delete_for_everyone", args);
  });
  routes.set("POST /e2ee/messages", () => {
    assert.ok(storage.get(PENDING_KEY)?.includes(mid(1)), "until the POST");
    return json({ receipts: [{ status: "Queued", id: "01R" }] });
  });
  assert.deepEqual(await bridge.deleteForEveryone(DM, [rid(1)]), { ok: true });
  await settle();
  const [call] = cmds("e2ee_delete_for_everyone");
  assert.deepEqual(call.args.ids, []);
  assert.deepEqual(call.args.mids, [mid(1)]);
  assert.equal(call.args.conversation, PEER);
  assert.equal(storage.has(PENDING_KEY), false);
  assert.equal(client.messages.has(rid(1)), false);
  assert.deepEqual(
    deletes().map((r) => [r.path, r.headers["X-Session-Token"]]),
    [["/e2ee/b1", "token"]],
  );
});

test("a delete whose POST failed is resent after the next accepted claim, once", async () => {
  routes.set("DELETE /e2ee/b1", () => new Response(null, { status: 404 }));
  routes.set("POST /e2ee/messages", () => json({}, 503));
  const first = await shown([ownRow(1, { attachments: blob("b1") })]);
  assert.deepEqual(await first.bridge.deleteForEveryone(DM, [rid(1)]), {
    ok: false,
    reason: "pending",
  });
  assert.deepEqual(deletes(), []);
  assert.ok(storage.has(PENDING_KEY));
  await first.bridge.dispose();

  // A new page over the same store: the row is gone, the debt is not
  routes.set("POST /e2ee/messages", () =>
    json({ receipts: [{ status: "Queued", id: "01R" }] }),
  );
  const { bridge } = await ready();
  bridge.onEvent({ type: "E2EEClaimResult", device_id: DEV, accepted: true });
  await settle();
  const calls = cmds("e2ee_delete_for_everyone");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.mids, [mid(1)]);
  assert.equal(storage.has(PENDING_KEY), false);
  assert.deepEqual(
    deletes().map((r) => r.path),
    ["/e2ee/b1"],
  );
  bridge.onEvent({ type: "E2EEClaimResult", device_id: DEV, accepted: true });
  await settle();
  assert.equal(cmds("e2ee_delete_for_everyone").length, 1);
});

test("a resend that cannot be taken back is told to the user and forgotten", async () => {
  routes.set("POST /e2ee/messages", () => json({}, 503));
  const first = await shown([ownRow(1)]);
  await first.bridge.deleteForEveryone(DM, [rid(1)]);
  await first.bridge.dispose();
  native.handlers.set("e2ee_delete_for_everyone", () => {
    throw { type: "cannot_retract", ids: [mid(1)] };
  });
  const { bridge } = await ready();
  bridge.onEvent({ type: "E2EEClaimResult", device_id: DEV, accepted: true });
  await settle();
  assert.equal(storage.has(PENDING_KEY), false);
  const [[key, notice]] = [...bridge.retractNotices];
  assert.equal(notice.reason, "cannot_retract");
  assert.equal(notice.channelId, DM);
  assert.deepEqual(notice.ids, [rid(1)]);
  bridge.dismissRetractNotice(key);
  assert.equal(bridge.retractNotices.size, 0);
});

test("only one's own sent messages in a 1:1 chat may be named", async () => {
  const { bridge } = await shown([
    textRow(1, { client_mid: mid(1) }),
    ownRow(2, { client_mid: null }),
    ownRow(3),
  ]);
  for (const [channel, ids] of [
    [DM, [rid(1)]],
    [DM, [rid(2)]],
    [DM, [rid(3), rid(1)]],
    [DM, ["nope"]],
    [DM, []],
    [GROUP, [rid(3)]],
    ["nope", [rid(3)]],
  ] as const) {
    assert.deepEqual(
      await bridge.deleteForEveryone(channel, [...ids]),
      { ok: false, reason: "not_allowed" },
      `${channel} ${ids}`,
    );
  }
  assert.equal(cmds("e2ee_delete_for_everyone").length, 0);
  assert.deepEqual(requests, []);
});

test("menu hint: own, with an id, encrypted, and every peer device able", async () => {
  const { bridge, dm } = await shown([textRow(1), ownRow(2)]);
  const can = () => bridge.canDeleteForEveryone({ id: rid(2) });
  assert.equal(can(), false, "not known yet");
  await bridge.primeSendMode(PEER);
  await settle();
  assert.equal(can(), true);
  assert.deepEqual(bridge.timedSendAvailable(dm), { ok: true });
  assert.equal(bridge.canDeleteForEveryone({ id: rid(1) }), false);
  bridge.sendModes.set(PEER, "blocked");
  assert.equal(can(), false);

  native.features = 0;
  bridge.sendModes.set(PEER, "encrypt");
  bridge.onEvent({ type: "E2EEDeviceCreate", user_id: PEER, device_id: "PE" });
  await settle();
  assert.equal(can(), false);
  assert.deepEqual(bridge.timedSendAvailable(dm), {
    ok: false,
    reason: "peer_lacks",
  });
});

// ---- Files ---------------------------------------------------------------------------

test("an own timed message's file goes when its time is up, and only then", async () => {
  routes.set("DELETE /e2ee/b1", () => new Response(null, { status: 204 }));
  await shown([
    ownRow(1, { eph: true, expires_at: T0 + 20_000, attachments: blob("b1") }),
    // From another own device: that device releases it
    ownRow(2, {
      eph: true,
      expires_at: T0 + 20_000,
      sender_device_id: "01OTHER",
      attachments: blob("b2"),
    }),
    // Someone else's, and an own ordinary one
    textRow(3, { eph: true, expires_at: T0 + 20_000, attachments: blob("b3") }),
    ownRow(4, { attachments: blob("b4") }),
  ]);
  await tick(19_000);
  assert.deepEqual(deletes(), []);
  await tick(60_000);
  assert.deepEqual(
    deletes().map((r) => r.path),
    ["/e2ee/b1"],
  );
});

test("a file server without the route is asked once, and never again", async () => {
  routes.set("DELETE /e2ee/b1", () => new Response(null, { status: 405 }));
  await shown([
    ownRow(1, { eph: true, expires_at: T0 + 10_000, attachments: blob("b1") }),
    ownRow(2, { eph: true, expires_at: T0 + 60_000, attachments: blob("b2") }),
  ]);
  await tick(11_000);
  await tick(120_000);
  assert.deepEqual(
    deletes().map((r) => r.path),
    ["/e2ee/b1"],
  );
});

// ---- Keys ----------------------------------------------------------------------------

test("a self reconcile that asks for it republishes once, the payload untouched", async () => {
  const payload = {
    device_id: DEV,
    features: 1,
    features_signature: "sig",
    one_time_keys: [],
  };
  let needed = true;
  native.handlers.set("e2ee_reconcile_devices", (args) => ({
    revoked: [],
    changed: [],
    new_devices: [],
    ...(args.userId === SELF && needed ? { republish_needed: true } : {}),
  }));
  native.handlers.set("e2ee_replenish", () => {
    if (!needed) return null;
    needed = false;
    return payload;
  });
  const { bridge } = await ready();
  bridge.onEvent({ type: "E2EEClaimResult", device_id: DEV, accepted: true });
  await settle();
  const puts = requests.filter((r) => r.method === "PUT");
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, payload);

  needed = true;
  bridge.onEvent({ type: "E2EEDeviceCreate", user_id: SELF, device_id: DEV });
  await settle();
  assert.equal(requests.filter((r) => r.method === "PUT").length, 2);
});

// ---- The server's timer (Slice 2, item 4) ------------------------------------------------

/** Send data carrying the server's timer (`ephemeral`), with or without options */
const withServerTimer = (ephemeral: unknown, options?: Json): Json => {
  const data: Json = { content: "hello", ephemeral };
  return options ? lib.attachE2EESendOptions(data, options) : data;
};

/**
 * A DM whose send goes encrypted: already encrypted ("encrypted"), or a
 * first send that turns encrypted on the way ("upgrade")
 */
async function encryptedDmSend(order: "encrypted" | "upgrade") {
  if (order === "upgrade") {
    native.mode = "plaintext";
    native.handlers.set("e2ee_encrypt_with", (args) => {
      if (!args.peerBundle) throw { type: "needs_bundle", user_id: PEER };
      return native.store(args);
    });
  }
  const opened = await ready();
  if (order === "upgrade") {
    opened.client.users.set(PEER, {
      id: PEER,
      username: "p",
      e2eeEnabled: true,
    });
  }
  return opened;
}

test("the server's timer never rides an encrypted message, in both orders", async () => {
  for (const order of ["encrypted", "upgrade"] as const) {
    // The same timer in the options: sent timed by the core; the server's
    // timer reaches neither the core nor the request
    native = new Native();
    requests = [];
    let opened = await encryptedDmSend(order);
    const sent = await opened.bridge.handleDirectMessageSend(
      opened.dm,
      withServerTimer({ ttl_s: 60 }, { mid: mid(1), ttlS: 60 }),
    );
    assert.ok(sent, `never null: that would send it plain (${order})`);
    assert.ok(opened.bridge.isEncryptedMessage(sent.id), order);
    const encrypts = cmds("e2ee_encrypt_with");
    assert.deepEqual(
      encrypts.at(-1)!.args.options,
      { mid: mid(1), eph: { ttl_s: 60 } },
      order,
    );
    assert.equal(JSON.stringify(encrypts).includes("ephemeral"), false);
    assert.equal(JSON.stringify(requests).includes("ephemeral"), false);
    assert.equal(cmds("e2ee_encrypt").length, 0, order);

    // Without the same timer in the options: refused for good, before the
    // core is asked to encrypt, and nothing is posted
    for (const [ephemeral, options] of [
      [{ ttl_s: 60 }, { mid: mid(2) }],
      [{ ttl_s: 60 }, undefined],
      [{ ttl_s: 30 }, { mid: mid(2), ttlS: 60 }],
      [null, { mid: mid(2), ttlS: 60 }],
      [{}, { mid: mid(2), ttlS: 60 }],
      ["60", { mid: mid(2), ttlS: 60 }],
    ] as const) {
      native = new Native();
      requests = [];
      opened = await encryptedDmSend(order);
      const at = JSON.stringify({ order, ephemeral, options });
      const error = await refusal(
        opened.bridge.handleDirectMessageSend(
          opened.dm,
          withServerTimer(ephemeral, options as Json | undefined),
        ),
      );
      assert.equal(error.kind, "refused", at);
      assert.equal(error.reason, "invalid_options", at);
      assert.equal(error.permanent, true, at);
      assert.deepEqual(cmds("e2ee_encrypt", "e2ee_encrypt_with"), [], at);
      assert.deepEqual(
        requests.filter((r) => r.path === "/e2ee/messages"),
        [],
        at,
      );
    }
  }
});

test("a group refuses the server's timer the same way; a plain DM leaves it to the plain request", async () => {
  const { bridge, client, dm } = await ready();
  const error = await refusal(
    bridge.handleGroupMessageSend(
      client.channels.get(GROUP),
      withServerTimer({ ttl_s: 60 }, { mid: mid(1) }),
    ),
  );
  assert.equal(error.reason, "invalid_options");
  assert.deepEqual(cmds("e2ee_encrypt_group", "e2ee_encrypt_group_with"), []);

  // Plaintext, no upgrade: the bridge hands the send back untouched, so
  // stoat.js's plain request carries `ephemeral` to the server
  native.mode = "plaintext";
  const data = withServerTimer({ ttl_s: 60 }, { mid: mid(2), ttlS: 60 });
  assert.equal(await bridge.handleDirectMessageSend(dm, data), null);
  assert.deepEqual(data.ephemeral, { ttl_s: 60 }, "not stripped");
  assert.deepEqual(cmds("e2ee_encrypt", "e2ee_encrypt_with"), []);
});
