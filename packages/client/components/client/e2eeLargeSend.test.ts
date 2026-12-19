// Large encrypted sends (P4 send, files above 20 MiB) against the REAL
// `E2EEBridge`, bundled with esbuild the way `e2eeEphemeralBridge.test.ts`
// does it, on a fake Tauri, Electron, Android or iOS shell, a fake client
// and a stubbed `fetch`. Nothing here reaches a network.
//
// `E2EE_LARGE_TS` swaps in another e2ee.ts, resolved against THIS directory
// (the known-bad controls).
//
// Run: node --test --conditions=browser components/client/e2eeLargeSend.test.ts
// Declared test count: 19.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SOURCE =
  process.env.E2EE_LARGE_TS ||
  fileURLToPath(new URL("./e2ee.ts", import.meta.url));

const SELF = "01SELF";
const PEER = "01PEER";
const DEV = "01DEVICE";
const DM = "01DMCHANNEL";
const T0 = 1_800_000_000_000;
const MID = "01JZZZZZZZZZZZZZZZZZZZZZZZ";

const MIB = 1024 * 1024;
const LIMIT = 300_000_000;
const PROGRESS = "e2ee-attachment-progress";
const AUTH = { autumnBase: "http://files.invalid", sessionToken: "token" };

const TOO_LARGE = "This file is too large to send here.";
const LACKING =
  "Someone in this chat (or one of your other devices) needs to update Sloga before it can receive files this large.";
const GENERIC =
  "The encrypted attachment could not be uploaded. Nothing was sent unencrypted.";

type Json = Record<string, unknown>;
type Shell = "tauri" | "electron" | "android" | "ios";

/** Android lane KA's method of each large-send command. */
const ANDROID_METHODS: Record<string, string> = {
  attachmentStreamBegin: "e2ee_attachment_stream_begin",
  attachmentStreamPush: "e2ee_attachment_stream_push",
  attachmentStreamFinish: "e2ee_attachment_stream_finish",
  attachmentStreamAbort: "e2ee_attachment_stream_abort",
  attachmentUploadLarge: "e2ee_attachment_upload",
  attachmentUploadCancel: "e2ee_attachment_upload_cancel",
  attachmentUploadDiscard: "e2ee_attachment_upload_discard",
  attachmentUploadsPending: "e2ee_attachment_uploads_pending",
  attachmentUploadLimits: "e2ee_attachment_upload_limits",
  attachmentOwedFlush: "e2ee_attachment_owed_flush",
  attachmentSendCheck: "e2ee_attachment_send_check",
  attachmentSendPrecheck: "e2ee_attachment_send_precheck",
};
const LARGE_COMMANDS = new Set(Object.values(ANDROID_METHODS));

let log: string[] = [];
let requests: { method: string; path: string }[] = [];
let xhrs: string[] = [];

/** A small core: the answers the tests set, and every call made. */
class Native {
  shell: Shell = "tauri";
  /** A shell from before large sends: none of their commands exist. */
  old = false;
  args: { cmd: string; args: unknown; headers: Json }[] = [];
  /** Android: the plugin methods called, and the commands sent by `call`. */
  methods: string[] = [];
  viaCall: string[] = [];
  handlers = new Map<string, (args: Json) => unknown>();
  limit: unknown = LIMIT;
  next = 0;
  progress = new Set<(payload: unknown) => void>();
  rows: Json[] = [];

  async run(cmd: string, args: unknown, headers: Json = {}): Promise<unknown> {
    log.push(`cmd:${cmd}`);
    this.args.push({ cmd, args, headers });
    if (this.old && LARGE_COMMANDS.has(cmd)) throw this.unknown(cmd);
    const handler = this.handlers.get(cmd);
    return handler
      ? await handler(args as Json)
      : this.answer(cmd, args as Json);
  }

  unknown(cmd: string): unknown {
    return this.shell === "tauri"
      ? `Command ${cmd} not found`
      : { type: "invalid_argument", field: "command" };
  }

  emit(payload: unknown) {
    for (const fn of [...this.progress]) fn(payload);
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
        return { mode: "encrypt" };
      case "e2ee_conversation_state":
        return {
          peer_user_id: args.peerUserId,
          encrypted_since: 1,
          devices: [{ device_id: "PD", status: "active", features: 1 }],
        };
      case "e2ee_reconcile_devices":
        return { revoked: [], changed: [], new_devices: [] };
      case "e2ee_history":
        return this.rows.filter((r) => r.conversation === args.peerUserId);
      case "e2ee_sweep":
        return { removed: [], next_deadline_ms: null };
      case "e2ee_handle_receipts":
      case "e2ee_downgraded_conversations":
      case "e2ee_pending_downgrades":
        return [];
      case "e2ee_encrypt":
      case "e2ee_encrypt_with": {
        const options = args.options as { mid?: string } | undefined;
        return {
          message_id: "01ROW0001",
          payload: { device_id: DEV, protocol_version: 1, envelopes: [{}] },
          revoked_devices: [],
          ...(options ? { mid: options.mid, sender_ts: Date.now() } : {}),
        };
      }
      // The whole-file route, as before
      case "e2ee_attachment_recipients":
        return [{ user_id: PEER, device_id: "PD" }];
      case "e2ee_attachment_prepare":
        return { local_id: `W${++this.next}`, digest: "d", ciphertext_size: 4 };
      case "e2ee_attachment_ciphertext":
        return new ArrayBuffer(4);
      // Large sends
      case "e2ee_attachment_upload_limits":
        return this.limit;
      case "e2ee_attachment_owed_flush":
        return 0;
      case "e2ee_attachment_stream_begin":
        return `L${++this.next}`;
      case "e2ee_attachment_stream_finish":
        return { local_id: args.localId, digest: "d", ciphertext_size: 1 };
      case "e2ee_attachment_upload":
        return `B-${args.localId}`;
      case "e2ee_attachment_uploads_pending":
        return [];
      default:
        return null;
    }
  }
}

type Bridge = {
  prepareDraftAttachments(
    channel: unknown,
    items: { file: unknown; onProgress?: (f: number) => void }[],
    options?: Json,
  ): Promise<string[] | null>;
  handleDirectMessageSend(c: unknown, d: Json): Promise<unknown>;
  fetchLocalHistory(c: unknown): Promise<unknown>;
  attachmentsFor(id: string): Json[];
  resumeLargeUpload(localId: string): Promise<unknown>;
  cancelLargeUpload(localId: string): Promise<void>;
  discardLargeUpload(localId: string): Promise<void>;
  pendingLargeUploads(): Promise<unknown[]>;
  fetchUploadLimits(): Promise<number>;
  channelStreamsAvailable(): Promise<boolean>;
  onEvent(event: Json): void;
  dispose(): Promise<void>;
};

type ErrorClass = new (...a: never[]) => Error;
type Lib = {
  E2EEBridge: new (client: unknown) => Bridge;
  E2EESendError: ErrorClass;
  E2EESendRefusedError: ErrorClass;
  E2EEUploadPausedError: ErrorClass;
  uploadProgressOf(localId: string): Json | undefined;
  attachE2EESendOptions(d: Json, o: Json): Json;
  loadEphemeralDmFlag(api: { get(path: "/"): Promise<unknown> }): Promise<void>;
  __encryptedLimit(): number;
  __resetSendLimit(): void;
};

type EsbuildHook = (
  options: { filter: RegExp; namespace?: string },
  callback: (args: { path: string }) => unknown,
) => void;

let native: Native;
let routes: Map<string, () => Response | Promise<Response>>;
let lib: Lib;
let outDir: string;
const bridges: Bridge[] = [];

/** The stub of every bare package; lingui gives the English back. */
function stubOf(path: string): { contents: string; loader: "js" } {
  const js = (contents: string) => ({ contents, loader: "js" as const });
  switch (path) {
    case "@capacitor/core":
      return js(
        "export const Capacitor = globalThis.__largeStub.Capacitor;" +
          "export const registerPlugin = () => globalThis.__largeStub.plugin;",
      );
    case "@lingui/core/macro":
      return js(
        "export const t = (s, ...v) => Array.isArray(s)" +
          " ? s.reduce((a, p, i) => a + p + (i < v.length ? String(v[i]) : ''), '')" +
          " : (s && s.message) || '';",
      );
    case "@solid-primitives/map":
      return js("export class ReactiveMap extends Map {}");
    case "ulid":
      return js(
        "let n = 0; export const ulid = () => '01K' + String(++n).padStart(23, '0');",
      );
    case "solid-js":
      return js(
        "exports.createSignal = (v) => [() => v, (n) =>" +
          " (v = typeof n === 'function' ? n(v) : n)];",
      );
    default:
      return js(
        "const fn = function () { return fn; };" +
          "module.exports = new Proxy({}, { get: (_, k) =>" +
          " k === '__esModule' ? false : fn });",
      );
  }
}

/** What a Capacitor plugin answers, as the shells do: `{json}` or a JSON error. */
async function pluginAnswer(run: () => Promise<unknown>) {
  try {
    return { json: JSON.stringify((await run()) ?? null) };
  } catch (error) {
    throw new Error(JSON.stringify(error));
  }
}

before(async () => {
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve("vite"))("esbuild");
  const bundled = await esbuild.build({
    stdin: {
      // The limit's module, re-exported from the one bundle: the same state
      contents:
        readFileSync(SOURCE, "utf8") +
        '\nexport { encryptedLimit as __encryptedLimit, resetSendLimit as __resetSendLimit } from "../common/lib/e2eeSendLimit.ts";\n',
      resolveDir: HERE,
      sourcefile: "e2ee.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    logLevel: "silent",
    // A Vite build with no clamp set
    define: { "import.meta.env": "{}" },
    plugins: [
      {
        name: "stub-bare-packages",
        setup(build: { onResolve: EsbuildHook; onLoad: EsbuildHook }) {
          build.onResolve({ filter: /^[^./]/ }, (a: { path: string }) => ({
            path: a.path,
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (a) =>
            stubOf(a.path),
          );
        },
      },
    ],
  });
  outDir = mkdtempSync(join(tmpdir(), "e2ee-large-"));
  const file = join(outDir, "e2ee.mjs");
  writeFileSync(file, bundled.outputFiles[0].text);

  const g = globalThis as Record<string, unknown>;
  g.window ??= { location: new URL("http://localhost/") };
  const phone = () => native.shell === "android" || native.shell === "ios";
  g.__largeStub = {
    Capacitor: {
      getPlatform: () => (phone() ? native.shell : "web"),
      isNativePlatform: phone,
      isPluginAvailable: () => true,
    },
    plugin: new Proxy(
      {},
      {
        get(_, name) {
          if (name === "then") return undefined;
          if (name === "call") {
            return ({ __cmd, ...rest }: { __cmd: string } & Json) => {
              native.viaCall.push(__cmd);
              return pluginAnswer(() => native.run(__cmd, rest));
            };
          }
          if (name === "addListener") {
            return async (event: string, fn: (p: unknown) => void) => {
              if (event === PROGRESS) native.progress.add(fn);
              return {
                remove: async () => void native.progress.delete(fn),
              };
            };
          }
          const command = ANDROID_METHODS[name as string];
          if (command && native.shell === "android" && !native.old) {
            return (args: Json) => {
              native.methods.push(name as string);
              return pluginAnswer(() => native.run(command, args));
            };
          }
          // What Capacitor does for a method the shell does not have
          return async () => {
            throw Object.assign(
              new Error(`"E2ee.${String(name)}()" is not implemented`),
              { code: "UNIMPLEMENTED" },
            );
          };
        },
      },
    ),
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => ({
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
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
    log.push(`${method} ${path}`);
    requests.push({ method, path });
    const route = routes.get(`${method} ${path}`);
    return route ? await route() : new Response("{}", { status: 500 });
  };
  // The whole-file upload's XHR: accepted at once
  g.XMLHttpRequest = class {
    upload = { addEventListener() {} };
    readyState = 0;
    status = 0;
    response: unknown = null;
    responseType = "";
    #loadend: () => void = () => {};
    addEventListener(name: string, fn: () => void) {
      if (name === "loadend") this.#loadend = fn;
    }
    open(_method: string, url: string) {
      xhrs.push(url);
    }
    setRequestHeader() {}
    send() {
      queueMicrotask(() => {
        this.readyState = 4;
        this.status = 200;
        this.response = { id: "WB" };
        this.#loadend();
      });
    }
  };
  lib = (await import(pathToFileURL(file).href)) as Lib;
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
  log = [];
  requests = [];
  xhrs = [];
  lib.__resetSendLimit();
  routes = new Map<string, () => Response>([
    [
      `GET /e2ee/devices/${SELF}`,
      () => json([{ device_id: DEV, one_time_key_count: 50 }]),
    ],
    [
      `GET /e2ee/devices/${PEER}`,
      () => json([{ device_id: "PD", features: 1, features_signature: "s" }]),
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

function fakeClient() {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const objects = new Map<string, Json & { id: string }>();
  const channels = new Map<string, Json & { id: string }>();
  const client = {
    user: { id: SELF, e2eeEnabled: true, messageStatusSetting: false },
    messageStatusSupported: () => false,
    channelStatus: new Map(),
    reportUnreadDelivered() {},
    users: new Map([[PEER, { id: PEER, username: "peer" }]]),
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
      for: () => ({}),
      updateUnderlyingObject() {},
    },
    messages: {
      has: (id: string) => objects.has(id),
      get: (id: string) => objects.get(id),
      values: () => objects.values(),
      getUnderlyingObject: (id: string) => objects.get(id),
      delete: (id: string) => void objects.delete(id),
      getOrCreate(id: string, data: Json) {
        const made = objects.get(id) ?? { ...data, id };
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
  channels.set(DM, {
    id: DM,
    type: "DirectMessage",
    recipientIds: new Set([SELF, PEER]),
    noteEncryptedMessage() {},
    async fetchStatus() {},
  });
  return client;
}

async function settle() {
  for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r));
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
        invoke: (cmd: string, args: unknown, options?: { headers?: Json }) =>
          native.run(cmd, args ?? {}, options?.headers ?? {}),
      },
      event: {
        async listen(name: string, fn: (e: { payload: unknown }) => void) {
          if (name !== PROGRESS) return () => {};
          const listener = (payload: unknown) => fn({ payload });
          native.progress.add(listener);
          return () => native.progress.delete(listener);
        },
      },
    };
  } else if (shell === "electron") {
    w.slogaShell = {
      name: "sloga-electron",
      platform: "linux",
      e2ee: {
        async invoke(cmd: string, args: unknown) {
          try {
            return { ok: await native.run(cmd, args ?? {}) };
          } catch (err) {
            return { err };
          }
        },
        on(name: string, fn: (p: unknown) => void) {
          if (name !== PROGRESS) return () => {};
          native.progress.add(fn);
          return () => native.progress.delete(fn);
        },
      },
    };
  }
}

/** A signed-in bridge on `shell`; the calls of the sign-in kept apart. */
async function ready(shell: Shell = "tauri") {
  installShell(shell);
  const client = fakeClient();
  const bridge = new lib.E2EEBridge(client);
  bridges.push(bridge);
  client.emit("ready");
  await settle();
  mock.timers.tick(100);
  await settle();
  // The server took this device's claim: signed in
  bridge.onEvent({ type: "E2EEClaimResult", device_id: DEV, accepted: true });
  await settle();
  const signIn = native.args;
  native.args = [];
  native.methods = [];
  native.viaCall = [];
  log = [];
  return { bridge, client, dm: client.channels.get(DM)!, signIn };
}

/** A file whose whole read throws above 20 MiB; its reads are counted. */
function fakeFile(size: number, name = "movie.mp4", type = "video/mp4") {
  const state = { whole: 0, slices: [] as [number, number][], short: false };
  const file = {
    name,
    type,
    size,
    async arrayBuffer() {
      state.whole++;
      if (size > 20_971_520) throw new Error("a large file was read whole");
      return new Uint8Array(size).buffer;
    },
    slice(start: number, end: number) {
      state.slices.push([start, end]);
      const length = state.short ? end - start - 1 : end - start;
      return { arrayBuffer: async () => new Uint8Array(length).buffer };
    },
  };
  return { file, state };
}

const cmds = (...names: string[]) =>
  native.args.filter((a) => names.includes(a.cmd));
const argsOf = (name: string) => cmds(name).map((a) => a.args as Json);
const order = (name: string) => native.args.findIndex((a) => a.cmd === name);

async function failure(run: Promise<unknown>): Promise<Json & Error> {
  try {
    await run;
  } catch (error) {
    return error as Json & Error;
  }
  assert.fail("expected the send to fail");
}

/** Each push as offset and plaintext length, checked against its shell's shape. */
function pushes(
  shell: Shell,
): { localId: string; offset: number; length: number }[] {
  return cmds("e2ee_attachment_stream_push").map(({ args, headers }) => {
    if (shell === "tauri") {
      assert.ok(args instanceof Uint8Array, "a raw body");
      assert.match(String(headers["x-offset"]), /^(0|[1-9][0-9]*)$/);
      return {
        localId: headers["x-local-id"] as string,
        offset: Number(headers["x-offset"]),
        length: (args as Uint8Array).byteLength,
      };
    }
    const a = args as Json;
    assert.equal(typeof a.offset, "number", "the offset a JSON number");
    if (shell === "electron") {
      assert.deepEqual(Object.keys(a).sort(), ["body", "localId", "offset"]);
      assert.ok(a.body instanceof Uint8Array);
      return {
        localId: a.localId as string,
        offset: a.offset as number,
        length: (a.body as Uint8Array).byteLength,
      };
    }
    assert.deepEqual(Object.keys(a).sort(), [
      "localId",
      "offset",
      "plaintextBase64",
    ]);
    const base64 = a.plaintextBase64 as string;
    assert.ok(base64.length <= 1_398_104, "within the plugin's decode cap");
    return {
      localId: a.localId as string,
      offset: a.offset as number,
      length: Buffer.from(base64, "base64").byteLength,
    };
  });
}

// ---- Sign-in -------------------------------------------------------------------

test("sign-in: the limit is asked once and primed; the owed cleanup is sent once", async () => {
  for (const shell of ["tauri", "android"] as const) {
    native = new Native();
    lib.__resetSendLimit();
    const { signIn } = await ready(shell);
    const asked = (name: string) => signIn.filter((a) => a.cmd === name);
    assert.deepEqual(
      asked("e2ee_attachment_upload_limits").map((a) => a.args),
      [AUTH],
      shell,
    );
    assert.deepEqual(
      asked("e2ee_attachment_owed_flush").map((a) => a.args),
      [AUTH],
      shell,
    );
    assert.equal(lib.__encryptedLimit(), LIMIT, shell);
  }
  // An answer that is not a size keeps the fallback
  native = new Native();
  native.limit = "lots";
  lib.__resetSendLimit();
  await ready();
  assert.equal(lib.__encryptedLimit(), 20_000_000);
});

// ---- Routing ---------------------------------------------------------------------

test("every file is routed by its size before a byte is read; only small ones are read whole", async () => {
  const { bridge, dm } = await ready();
  const small = fakeFile(1000, "a.png", "image/png");
  const large = fakeFile(25_000_000);
  const chunked = fakeFile(95_000_000);
  const ids = await bridge.prepareDraftAttachments(dm, [
    { file: small.file },
    { file: large.file },
    { file: chunked.file },
  ]);
  assert.deepEqual(ids, ["W1", "L2", "L3"]);
  assert.equal(small.state.whole, 1, "the small file as before");
  assert.equal(large.state.whole, 0);
  assert.equal(chunked.state.whole, 0);
  // Asked once, for the sizes of all large files, before any is read
  assert.deepEqual(argsOf("e2ee_attachment_send_precheck"), [
    { selfUserId: SELF, conversation: PEER, sizes: [25_000_000, 95_000_000] },
  ]);
  assert.ok(
    order("e2ee_attachment_send_precheck") < order("e2ee_attachment_prepare"),
  );
  assert.equal(xhrs.length, 1, "the small file's one-shot upload");
  for (const { state, file } of [large, chunked]) {
    let at = 0;
    for (const [start, end] of state.slices) {
      assert.equal(start, at, "contiguous");
      assert.ok(end - start <= 4 * MIB);
      at = end;
    }
    assert.equal(at, file.size, "the whole file, once");
  }
});

test("a file above the limit is refused before anything is read or asked", async () => {
  const { bridge, dm } = await ready();
  const small = fakeFile(1000, "a.png", "image/png");
  const huge = fakeFile(LIMIT + 1);
  const error = await failure(
    bridge.prepareDraftAttachments(dm, [
      { file: small.file },
      { file: huge.file },
    ]),
  );
  assert.ok(error instanceof lib.E2EESendError);
  assert.equal(error.kind, "too_large");
  assert.equal(error.message, TOO_LARGE);
  assert.equal(small.state.whole + huge.state.whole, 0);
  assert.deepEqual(huge.state.slices, []);
  assert.deepEqual(
    native.args.filter((a) => a.cmd.startsWith("e2ee_attachment")),
    [],
  );
  assert.deepEqual(xhrs, []);
});

// ---- Streaming, per shell ----------------------------------------------------------

test("each shell streams its own way: a slice at a time, offsets as numbers", async () => {
  const size = 26_000_000;
  for (const shell of ["tauri", "electron", "android", "ios"] as const) {
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready(shell);
    const big = fakeFile(size, "clip.mov", "video/quicktime");
    const ids = await bridge.prepareDraftAttachments(dm, [{ file: big.file }]);
    assert.deepEqual(ids, ["L1"], shell);
    assert.deepEqual(argsOf("e2ee_attachment_stream_begin"), [
      {
        peerUserId: PEER,
        name: "clip.mov",
        mime: "video/quicktime",
        total: size,
      },
    ]);
    const step = shell === "android" || shell === "ios" ? MIB : 4 * MIB;
    const sent = pushes(shell);
    assert.equal(sent.length, Math.ceil(size / step), shell);
    sent.forEach((push, i) => {
      assert.equal(push.localId, "L1");
      assert.equal(push.offset, i * step, `${shell} offset ${i}`);
      assert.equal(push.length, Math.min(step, size - i * step));
    });
    assert.equal(big.state.whole, 0);
    if (shell === "android") {
      // Their own methods, never `call`
      assert.deepEqual(
        native.viaCall.filter((c) => LARGE_COMMANDS.has(c)),
        [],
      );
      for (const method of [
        "attachmentSendPrecheck",
        "attachmentStreamBegin",
        "attachmentStreamPush",
        "attachmentStreamFinish",
        "attachmentUploadLarge",
        "attachmentSendCheck",
      ]) {
        assert.ok(native.methods.includes(method), method);
      }
    }
    await bridge.dispose();
  }
});

// ---- Upload ----------------------------------------------------------------------------

test("the upload: ids, the autumn base and the token only, allowDirect false; then the check", async () => {
  const { bridge, dm } = await ready();
  const reported: [number, string][] = [];
  const ids = await bridge.prepareDraftAttachments(
    dm,
    [
      { file: fakeFile(10, "a.txt", "text/plain").file },
      { file: fakeFile(30_000_000).file },
    ],
    {
      onLargeLocalId: (index: number, id: string) => {
        log.push("reported");
        reported.push([index, id]);
      },
    },
  );
  assert.deepEqual(ids, ["W1", "L2"]);
  assert.deepEqual(reported, [[1, "L2"]], "by its place in the items");
  assert.deepEqual(argsOf("e2ee_attachment_upload"), [
    { selfUserId: SELF, localId: "L2", ...AUTH, allowDirect: false },
  ]);
  assert.deepEqual(argsOf("e2ee_attachment_send_check"), [
    { selfUserId: SELF, localIds: ["L2"], conversation: PEER },
  ]);
  const at = (entry: string) => log.indexOf(entry);
  assert.ok(at("cmd:e2ee_attachment_stream_finish") < at("reported"));
  assert.ok(at("reported") < at("cmd:e2ee_attachment_upload"));
  assert.ok(
    at("cmd:e2ee_attachment_upload") < at("cmd:e2ee_attachment_send_check"),
  );
});

test("an id from an earlier try is uploaded again, never streamed again", async () => {
  const { bridge, dm } = await ready();
  const big = fakeFile(30_000_000);
  const reported: unknown[] = [];
  const ids = await bridge.prepareDraftAttachments(
    dm,
    [{ file: fakeFile(10, "a.txt", "text/plain").file }, { file: big.file }],
    {
      largeLocalIds: [undefined, "LX"],
      onLargeLocalId: (...a: unknown[]) => reported.push(a),
    },
  );
  assert.deepEqual(ids, ["W1", "LX"]);
  assert.deepEqual(reported, []);
  assert.deepEqual(big.state.slices, []);
  assert.deepEqual(
    cmds(
      "e2ee_attachment_send_precheck",
      "e2ee_attachment_stream_begin",
      "e2ee_attachment_stream_push",
      "e2ee_attachment_stream_finish",
    ),
    [],
  );
  assert.deepEqual(argsOf("e2ee_attachment_upload"), [
    { selfUserId: SELF, localId: "LX", ...AUTH, allowDirect: false },
  ]);
  assert.deepEqual(argsOf("e2ee_attachment_send_check"), [
    { selfUserId: SELF, localIds: ["LX"], conversation: PEER },
  ]);
});

test("one upload at a time on this page", async () => {
  const { bridge, dm } = await ready();
  let release: () => void = () => {};
  let held = false;
  // The first upload asked for waits until released
  native.handlers.set("e2ee_attachment_upload", (args) => {
    if (held) return `B-${args.localId}`;
    held = true;
    return new Promise((resolve) => {
      release = () => resolve(`B-${args.localId}`);
    });
  });
  const first = bridge.prepareDraftAttachments(dm, [
    { file: fakeFile(25_000_000).file },
  ]);
  const second = bridge.prepareDraftAttachments(dm, [
    { file: fakeFile(25_000_000).file },
  ]);
  await settle();
  assert.equal(
    cmds("e2ee_attachment_stream_finish").length,
    2,
    "both streamed",
  );
  assert.equal(cmds("e2ee_attachment_upload").length, 1, "the second waits");
  release();
  const ids = [...(await first)!, ...(await second)!];
  assert.deepEqual(ids.sort(), ["L1", "L2"]);
  assert.deepEqual(
    argsOf("e2ee_attachment_upload")
      .map((a) => a.localId)
      .sort(),
    ["L1", "L2"],
  );
});

// ---- Refusals and failures -----------------------------------------------------------

test("devices that lack large files: their listing and ours read again, one retry, then refused", async () => {
  const lacking = {
    type: "recipients_lack_large_files",
    peer_device_ids: ["PD"],
    own_device_ids: ["SD2"],
  };
  {
    const { bridge, dm } = await ready();
    native.handlers.set("e2ee_attachment_send_precheck", () => {
      throw lacking;
    });
    const big = fakeFile(25_000_000);
    const error = await failure(
      bridge.prepareDraftAttachments(dm, [{ file: big.file }]),
    );
    assert.ok(error instanceof lib.E2EESendRefusedError);
    assert.equal(error.reason, "recipients_lack_large_files");
    assert.deepEqual(error.deviceIds, ["PD", "SD2"]);
    assert.equal(error.message, LACKING);
    assert.equal(cmds("e2ee_attachment_send_precheck").length, 2);
    const between = log.slice(
      log.indexOf("cmd:e2ee_attachment_send_precheck") + 1,
      log.lastIndexOf("cmd:e2ee_attachment_send_precheck"),
    );
    assert.ok(between.includes(`GET /e2ee/devices/${PEER}`), "theirs");
    assert.ok(between.includes(`GET /e2ee/devices/${SELF}`), "ours");
    assert.deepEqual(big.state.slices, []);
    assert.deepEqual(cmds("e2ee_attachment_stream_begin"), []);
    await bridge.dispose();
  }
  {
    // Refused once, then the listing caught up: the send goes on
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready();
    let refusals = 1;
    native.handlers.set("e2ee_attachment_send_check", () => {
      if (refusals-- > 0) throw lacking;
      return null;
    });
    const ids = await bridge.prepareDraftAttachments(dm, [
      { file: fakeFile(25_000_000).file },
    ]);
    assert.deepEqual(ids, ["L1"]);
    assert.equal(cmds("e2ee_attachment_send_check").length, 2);
  }
});

test("the envelope refused for a large file: one fresh listing, one retry, then refused", async () => {
  const lacking = {
    type: "recipients_lack_large_files",
    peer_device_ids: ["PD"],
    own_device_ids: ["SD2"],
  };
  {
    const { bridge, dm } = await ready();
    for (const cmd of ["e2ee_encrypt", "e2ee_encrypt_with"]) {
      native.handlers.set(cmd, () => {
        throw lacking;
      });
    }
    const error = await failure(
      bridge.handleDirectMessageSend(dm, { content: "hi" }),
    );
    assert.ok(error instanceof lib.E2EESendRefusedError);
    assert.equal(error.reason, "recipients_lack_large_files");
    assert.deepEqual(error.deviceIds, ["PD", "SD2"]);
    const sends = log.filter((l) => /^cmd:e2ee_encrypt(_with)?$/.test(l));
    assert.equal(sends.length, 2, "one retry");
    const between = log.slice(
      log.indexOf(sends[0]) + 1,
      log.lastIndexOf(sends[1]),
    );
    assert.ok(between.includes(`GET /e2ee/devices/${PEER}`), "theirs");
    assert.ok(between.includes(`GET /e2ee/devices/${SELF}`), "ours");
    assert.deepEqual(
      requests.filter((r) => r.method === "POST"),
      [],
      "nothing sent",
    );
    await bridge.dispose();
  }
  {
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready();
    let refusals = 1;
    for (const cmd of ["e2ee_encrypt", "e2ee_encrypt_with"]) {
      native.handlers.set(cmd, (args) => {
        if (refusals-- > 0) throw lacking;
        return native.answer(cmd, args);
      });
    }
    await bridge.handleDirectMessageSend(dm, { content: "hi" });
    assert.equal(
      log.filter((l) => /^cmd:e2ee_encrypt(_with)?$/.test(l)).length,
      2,
    );
  }
});

test("a paused upload is E2EEUploadPausedError, and resumes by its id", async () => {
  const { bridge, dm } = await ready();
  native.handlers.set("e2ee_attachment_upload", () => {
    throw { type: "transfer_paused", reason: "network", retry_after_secs: 30 };
  });
  const error = await failure(
    bridge.prepareDraftAttachments(dm, [{ file: fakeFile(25_000_000).file }]),
  );
  assert.ok(error instanceof lib.E2EEUploadPausedError);
  assert.ok(error instanceof lib.E2EESendError);
  assert.equal(error.name, "E2EEUploadPausedError");
  assert.equal(error.kind, "upload_paused");
  assert.equal(error.localId, "L1");
  assert.equal(error.reason, "network");
  assert.equal(error.retryAfterSecs, 30);
  assert.deepEqual(cmds("e2ee_attachment_send_check"), []);

  native.handlers.delete("e2ee_attachment_upload");
  native.args = [];
  assert.equal(await bridge.resumeLargeUpload("L1"), "B-L1");
  assert.deepEqual(argsOf("e2ee_attachment_upload"), [
    { selfUserId: SELF, localId: "L1", ...AUTH, allowDirect: false },
  ]);
  await bridge.cancelLargeUpload("L1");
  assert.deepEqual(argsOf("e2ee_attachment_upload_cancel"), [
    { localId: "L1" },
  ]);
});

test("a failed, busy or garbled answer is a failure, never a success", async () => {
  const cases: [string, Json | null, () => unknown, string][] = [
    [
      "e2ee_attachment_upload",
      null,
      () => {
        throw { type: "transfer_failed", reason: "digest" };
      },
      "This file couldn't be read back correctly, so it wasn't sent. Attach it again.",
    ],
    [
      "e2ee_attachment_upload",
      null,
      () => {
        throw { type: "transfer_busy" };
      },
      "Another file is uploading. Try again when it's done.",
    ],
    ["e2ee_attachment_upload", null, () => "", GENERIC],
    ["e2ee_attachment_upload", null, () => ({ blob: "B" }), GENERIC],
    [
      "e2ee_attachment_send_check",
      null,
      () => {
        // Not the refusal's shape: no lists
        throw { type: "recipients_lack_large_files" };
      },
      GENERIC,
    ],
    [
      "e2ee_attachment_stream_finish",
      { abort: true },
      () => ({ local_id: "SOMEONE_ELSE" }),
      GENERIC,
    ],
    [
      "e2ee_attachment_stream_begin",
      null,
      () => {
        throw { type: "transfer_paused", reason: "disk", retry_after_secs: 0 };
      },
      "", // a pause before there is anything to resume: no paused error
    ],
  ];
  for (const [command, expect, answer, copy] of cases) {
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready();
    native.handlers.set(command, answer as (a: Json) => unknown);
    const error = await failure(
      bridge.prepareDraftAttachments(dm, [{ file: fakeFile(25_000_000).file }]),
    );
    assert.ok(error instanceof lib.E2EESendError, command);
    assert.equal(error instanceof lib.E2EEUploadPausedError, false, command);
    assert.notEqual(error.kind, "refused", command);
    if (copy) assert.equal(error.message, copy, command);
    if (expect?.abort) {
      assert.deepEqual(argsOf("e2ee_attachment_stream_abort"), [
        { localId: "L1" },
      ]);
    }
    assert.ok(cmds(command).length <= 1, `${command}: no retry`);
    await bridge.dispose();
  }
  // A slice shorter than asked: the file changed; the stream is abandoned
  native = new Native();
  lib.__resetSendLimit();
  const { bridge, dm } = await ready();
  const changed = fakeFile(25_000_000);
  changed.state.short = true;
  const error = await failure(
    bridge.prepareDraftAttachments(dm, [{ file: changed.file }]),
  );
  assert.equal(error.message, "This file couldn't be read on this device.");
  assert.deepEqual(argsOf("e2ee_attachment_stream_abort"), [{ localId: "L1" }]);
  assert.deepEqual(cmds("e2ee_attachment_upload"), []);
});

test("no plaintext fallback: a shell without the commands refuses the file as too large", async () => {
  for (const shell of ["tauri", "electron", "android", "ios"] as const) {
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready(shell);
    native.old = true;
    const small = fakeFile(10, "a.txt", "text/plain");
    const error = await failure(
      bridge.prepareDraftAttachments(dm, [
        { file: small.file },
        { file: fakeFile(25_000_000).file },
      ]),
    );
    assert.ok(error instanceof lib.E2EESendError, shell);
    assert.equal(error.kind, "too_large", shell);
    assert.equal(error.message, TOO_LARGE, shell);
    assert.equal(small.state.whole, 0, `${shell}: nothing read`);
    assert.deepEqual(cmds("e2ee_attachment_prepare"), [], shell);
    assert.deepEqual(xhrs, [], shell);
    assert.deepEqual(
      requests.filter((r) => r.method !== "GET"),
      [],
      `${shell}: nothing uploaded`,
    );
    await bridge.dispose();
  }
});

test("a send stopped by its signal stops between pushes and abandons the stream", async () => {
  const { bridge, dm } = await ready();
  const stop = new AbortController();
  let pushed = 0;
  native.handlers.set("e2ee_attachment_stream_push", () => {
    if (++pushed === 2) stop.abort();
    return null;
  });
  const big = fakeFile(25_000_000);
  const error = await failure(
    bridge.prepareDraftAttachments(dm, [{ file: big.file }], {
      signal: stop.signal,
    }),
  );
  assert.ok(error instanceof lib.E2EESendError);
  assert.equal(cmds("e2ee_attachment_stream_push").length, 2);
  assert.equal(big.state.slices.length, 2, "no third slice read");
  assert.deepEqual(argsOf("e2ee_attachment_stream_abort"), [{ localId: "L1" }]);
  assert.deepEqual(
    cmds("e2ee_attachment_stream_finish", "e2ee_attachment_upload"),
    [],
  );
  // Already stopped: native is not asked at all
  native.args = [];
  await failure(
    bridge.prepareDraftAttachments(dm, [{ file: fakeFile(25_000_000).file }], {
      signal: stop.signal,
    }),
  );
  assert.deepEqual(
    native.args.filter((a) => LARGE_COMMANDS.has(a.cmd)),
    [],
  );
});

test("a send stopped while its stream finishes reports the id and starts no upload", async () => {
  const { bridge, dm } = await ready();
  const stop = new AbortController();
  native.handlers.set("e2ee_attachment_stream_finish", (args) => {
    stop.abort();
    return { local_id: args.localId, digest: "d", ciphertext_size: 1 };
  });
  const reported: unknown[] = [];
  const error = await failure(
    bridge.prepareDraftAttachments(dm, [{ file: fakeFile(25_000_000).file }], {
      signal: stop.signal,
      onLargeLocalId: (...a: unknown[]) => reported.push(a),
    }),
  );
  assert.ok(error instanceof lib.E2EESendError);
  assert.deepEqual(reported, [[0, "L1"]], "the caller can drop it by id");
  assert.deepEqual(
    cmds(
      "e2ee_attachment_stream_abort",
      "e2ee_attachment_upload",
      "e2ee_attachment_send_check",
    ),
    [],
  );
});

// ---- Progress ----------------------------------------------------------------------

test("progress: only the uploads this page started, only hash and upload", async () => {
  for (const shell of ["tauri", "android"] as const) {
    native = new Native();
    lib.__resetSendLimit();
    const { bridge, dm } = await ready(shell);
    const seen: unknown[] = [];
    const fractions: number[] = [];
    native.handlers.set("e2ee_attachment_upload", (args) => {
      const id = args.localId as string;
      native.emit({
        local_id: "SOMEONE_ELSE",
        done: 1,
        total: 2,
        phase: "upload",
      });
      native.emit({ local_id: id, done: 1, total: 2, phase: "fetch" });
      native.emit({ local_id: id, done: 3, total: 2, phase: "upload" });
      seen.push(lib.uploadProgressOf(id), lib.uploadProgressOf("SOMEONE_ELSE"));
      native.emit({ local_id: id, done: 5, total: 10, phase: "hash" });
      seen.push(lib.uploadProgressOf(id));
      native.emit({ local_id: id, done: 6, total: 12, phase: "upload" });
      seen.push(lib.uploadProgressOf(id));
      return `B-${id}`;
    });
    await bridge.prepareDraftAttachments(dm, [
      { file: fakeFile(25_000_000).file, onProgress: (f) => fractions.push(f) },
    ]);
    assert.deepEqual(
      seen,
      [
        undefined,
        undefined,
        { done: 5, total: 10, phase: "hash" },
        { done: 6, total: 12, phase: "upload" },
      ],
      shell,
    );
    assert.deepEqual(
      fractions,
      [0.5, 1],
      `${shell}: upload phase only, then done`,
    );
    assert.equal(lib.uploadProgressOf("L1"), undefined, `${shell}: forgotten`);
    // Not started here (any more): ignored
    native.emit({ local_id: "L1", done: 1, total: 2, phase: "upload" });
    assert.equal(lib.uploadProgressOf("L1"), undefined);
    await bridge.dispose();
  }
});

// ---- Timed messages --------------------------------------------------------------------

test("a timed message carries no file above 90 MB", async () => {
  const { bridge, dm } = await ready();
  const [big] = (await bridge.prepareDraftAttachments(dm, [
    { file: fakeFile(95_000_000).file },
  ]))!;
  const [fits] = (await bridge.prepareDraftAttachments(dm, [
    { file: fakeFile(25_000_000).file },
  ]))!;
  native.args = [];
  const timed = (id: string) =>
    lib.attachE2EESendOptions(
      { content: "", e2eeAttachments: [id] },
      { mid: MID, ttlS: 60 },
    );
  const error = await failure(bridge.handleDirectMessageSend(dm, timed(big)));
  assert.ok(error instanceof lib.E2EESendRefusedError);
  assert.equal(error.reason, "timed_file_too_large");
  assert.equal(
    error.message,
    "Disappearing messages can't include files larger than 90 MB. Nothing was sent.",
  );
  assert.deepEqual(cmds("e2ee_encrypt_with", "e2ee_encrypt"), []);
  // 25 MB is not this check's to refuse
  await bridge.handleDirectMessageSend(dm, timed(fits)).catch(() => {});
  assert.equal(cmds("e2ee_encrypt_with").length, 1);
});

// ---- The one-shot receive ----------------------------------------------------------------

test("a one-shot file is read at its declared length, never past it or 90_001_388 bytes", async () => {
  const chunk = (n: number) => new Uint8Array(n);
  const big = chunk(16 * MIB);
  const cases: {
    name: string;
    length?: string;
    chunks: Uint8Array[];
    stored?: number;
    pulls?: number;
  }[] = [
    {
      name: "exact",
      length: "100",
      chunks: [chunk(60), chunk(40)],
      stored: 100,
    },
    {
      name: "declared above the cap",
      length: "90001389",
      chunks: [chunk(1)],
      pulls: 0,
    },
    {
      name: "longer than declared",
      length: "10",
      chunks: [chunk(8), chunk(8)],
    },
    { name: "shorter than declared", length: "10", chunks: [chunk(8)] },
    {
      name: "a length that is no number",
      length: "12abc",
      chunks: [chunk(12)],
      pulls: 0,
    },
    { name: "undeclared", chunks: [chunk(30), chunk(20)], stored: 50 },
    { name: "undeclared, past the cap", chunks: Array(7).fill(big), pulls: 6 },
  ];
  for (const [n, c] of cases.entries()) {
    native = new Native();
    lib.__resetSendLimit();
    const blobId = `BLOB${n}`;
    let pulls = 0;
    routes.set(`GET /e2ee/${blobId}`, () => {
      const queue = [...c.chunks];
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            const next = queue.shift();
            if (next) controller.enqueue(next);
            else controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        headers: c.length === undefined ? {} : { "content-length": c.length },
      });
    });
    native.rows = [
      {
        id: "01ROW0001",
        conversation: PEER,
        direction: "in",
        kind: "text",
        content: "",
        sender_device_id: "PD",
        sequence: 1,
        detail: null,
        created_at: 1,
        attachments: [
          {
            local_id: `l-${n}`,
            idx: 0,
            name: "a",
            mime: "image/png",
            size: 100,
            state: "pending",
            blob_id: blobId,
          },
        ],
      },
    ];
    const { bridge, dm } = await ready();
    await bridge.fetchLocalHistory(dm);
    await settle();
    const stored = cmds("e2ee_attachment_store");
    assert.ok(
      requests.some((r) => r.path === `/e2ee/${blobId}`),
      `${c.name}: fetched`,
    );
    if (c.stored === undefined) {
      assert.deepEqual(stored, [], `${c.name}: refused`);
      assert.equal(
        bridge.attachmentsFor("01ROW0001")[0]?.state,
        "pending",
        `${c.name}: left to the next sync`,
      );
    } else {
      assert.equal(stored.length, 1, c.name);
      assert.equal((stored[0].args as Uint8Array).byteLength, c.stored);
      assert.equal(stored[0].headers["x-local-id"], `l-${n}`);
    }
    if (c.pulls !== undefined) assert.equal(pulls, c.pulls, `${c.name}: reads`);
    await bridge.dispose();
  }
});

// ---- Upkeep ------------------------------------------------------------------------------

test("upkeep: the limit, the pending list, a discard, and no channel streams", async () => {
  const { bridge } = await ready();
  native.limit = 5_000;
  assert.equal(await bridge.fetchUploadLimits(), 5_000);
  for (const bad of ["5000", 0, -1, 1.5, null]) {
    native.limit = bad;
    await failure(bridge.fetchUploadLimits());
  }
  const row = {
    local_id: "L7",
    scope: "dm",
    channel_id: null,
    size: 30_000_000,
    parts_done: 2,
  };
  native.handlers.set("e2ee_attachment_uploads_pending", () => [
    row,
    { local_id: 7 },
    null,
  ]);
  assert.deepEqual(await bridge.pendingLargeUploads(), [row]);
  native.args = [];
  await bridge.discardLargeUpload("L7");
  assert.deepEqual(argsOf("e2ee_attachment_upload_discard"), [
    { channelId: null, localId: "L7", ...AUTH },
  ]);
  native.args = [];
  assert.equal(await bridge.channelStreamsAvailable(), false);
  assert.deepEqual(native.args, []);
});

test("the refusal copy names a large-file refusal, never a timer one", async () => {
  const lacking = new lib.E2EESendRefusedError(
    "recipients_lack_large_files" as never,
    ["PD"] as never,
  ) as Error & Json;
  assert.equal(lacking.message, LACKING);
  assert.equal(lacking.kind, "refused");
  assert.equal(lacking.permanent, true);
  const paused = new lib.E2EEUploadPausedError(
    "L1" as never,
    "sessions" as never,
    5 as never,
  ) as Error & Json;
  assert.equal(paused.name, "E2EEUploadPausedError");
  assert.equal(
    paused.message,
    "Too many uploads are in progress. Try again shortly.",
  );
});
