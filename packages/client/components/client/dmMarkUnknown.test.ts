// Spec for what the screens, the plain write guard and the refusal words do
// with the encrypted direct message marks (`dmMarks.ts`) while the marks
// have no answer yet, and for the words of the mark's refusal on a device
// that can encrypt. Run with Node's built-in runner from packages/client:
//   node --test --conditions=browser components/client/dmMarkUnknown.test.ts
// Declared test count: 9 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// Focus:
// - while the marks are unknown, a direct message that looks encrypted is
//   not marked for the chat panel, the composer or the guard: on a node
//   with the marks switched off nothing new is shown or refused, before and
//   after the server answers "off"; only the guard's forward, poll, upload
//   and scheduled message fail closed until that answer;
// - only the encryption bridge's send decision (`likelyEncryptedMarks`)
//   counts such a chat as marked;
// - a chat the server refused for its mark is marked while unknown, so the
//   website locks it after the first refusal;
// - `encryptionReadyHere` follows the client the guard was installed on;
// - `errors.ts` gives the mark's refusal its own words on a device that can
//   encrypt (bundled with esbuild, lingui stubbed to the English msgid), the
//   same for the composer's block, a send refused by the bridge and a
//   failed message read back from the outbox; the msgid is in the English
//   catalog, source and compiled.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createComputed, createMemo, createRoot } from "solid-js";
import type { Channel, Client, PlainWriteKind } from "stoat.js";

import { composerBlockFor } from "../../src/interface/channels/text/encryptedOnlyComposer.ts";

import { bindDmMarksSource, dmMarks } from "./dmMarks.ts";
import { chatPanelFor, refusalErrorOf } from "./encryptedOnlyChat.ts";
import {
  buildPlainWriteInput,
  checkPlainWrite,
  installPlainWriteGuard,
} from "./encryptedOnlyGuard.ts";
import { bindLatchAccount } from "./encryptedOnlyLatch.ts";
import { NON_SEND_KINDS } from "./encryptedOnlyPolicy.ts";
import { encryptionReadyHere } from "./encryptionReady.ts";

const PEER = "01PEERAAAAAAAAAAAAAAAAAAAA";
const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";
const READY = { enabled: true, published: true, device_id: "01DEVICE" };
const NOT_READY = { enabled: true, published: false, device_id: "01DEVICE" };

const OFF = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };

/** The website's words for the mark's refusal (unchanged) */
const ELSEWHERE =
  "This chat is encrypted. Send from a device where encryption is set up.";
/** The words on a device that can encrypt */
const RETRY =
  "This chat is encrypted, and messages to your friend can't be encrypted right now. Try again later.";

const items = new Map<string, string>();
let accounts = 0;

beforeEach(() => {
  items.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
  });
  bindLatchAccount(undefined);
  bindDmMarksSource(undefined);
  dmMarks().reset();
});

afterEach(() => {
  bindDmMarksSource(undefined);
  dmMarks().reset();
  bindLatchAccount(undefined);
});

type Adapter = {
  status: Map<string, unknown>;
  sendModes: Map<string, string>;
  plainChosen: Map<string, true>;
};

/**
 * A signed-in client with one direct message. `e2ee` undefined is the
 * website; otherwise an app's adapter with this status and send mode.
 */
function fake(options: {
  e2ee?: { status?: unknown; mode?: string };
  peerEnabled?: boolean;
}) {
  const me = `01ME${String(++accounts).padStart(22, "0")}`;
  bindLatchAccount(me);
  const users = new Map<string, Record<string, unknown>>([
    [me, { id: me, e2eeOnly: false }],
    [
      PEER,
      { id: PEER, e2eeOnly: false, e2eeEnabled: options.peerEnabled === true },
    ],
  ]);
  const dm = {
    id: DM,
    type: "DirectMessage",
    recipientIds: new Set([me, PEER]),
    e2eeOnly: false,
  };
  const adapter: Adapter | undefined = options.e2ee
    ? {
        status: new Map(
          options.e2ee.status ? [["state", options.e2ee.status]] : [],
        ),
        sendModes: new Map(
          options.e2ee.mode ? [[PEER, options.e2ee.mode]] : [],
        ),
        plainChosen: new Map(),
      }
    : undefined;
  const client = {
    user: users.get(me),
    users,
    channels: new Map([[DM, dm]]),
    configuration: { features: {} },
    e2ee: adapter,
    plainWriteGuard: undefined,
    on() {},
    off() {},
    events: { on() {}, off() {} },
  };
  return {
    client: client as unknown as Client,
    dm: dm as unknown as Channel,
    adapter,
  };
}

/** The reason the guard refuses a write with, or null */
function guardRefusal(
  client: Client,
  channel: Channel,
  kind: PlainWriteKind,
): string | null {
  try {
    checkPlainWrite(client, channel, kind);
    return null;
  } catch (error) {
    return String((error as { reason?: unknown }).reason);
  }
}

/** Every chat this suite builds: web, an app not set up, a ready app. */
function devices() {
  return [
    { label: "website", ...fake({ peerEnabled: true }) },
    {
      label: "app not set up, chat recorded encrypted",
      ...fake({
        peerEnabled: true,
        e2ee: { status: NOT_READY, mode: "encrypt" },
      }),
    },
    {
      label: "ready app, plain so far, peer advertises",
      ...fake({
        peerEnabled: true,
        e2ee: { status: READY, mode: "plaintext" },
      }),
    },
    {
      label: "ready app, chat recorded encrypted",
      ...fake({ e2ee: { status: READY, mode: "peer_downgraded" } }),
    },
  ];
}

test("while the marks are unknown, a direct message that looks encrypted is not marked for the panel, the composer or the guard, except a forward, poll, upload or scheduled message", () => {
  assert.equal(dmMarks().state(), "unknown");
  // What each device's guard refuses those four kinds with (devices order)
  const failClosed = ["open-app", "setup", "dm", "dm"];
  for (const [at, { label, client, dm, adapter }] of devices().entries()) {
    const input = buildPlainWriteInput(client, dm);
    assert.equal(input.dmMarked, false, label);
    assert.equal(chatPanelFor(input, true), null, label);
    const view = {
      mode: adapter?.sendModes.get(PEER) as never,
      statusLoaded: true,
      peerOptedIn: true,
    };
    assert.equal(composerBlockFor(input, view), null, label);
    for (const kind of ["send", ...NON_SEND_KINDS] as PlainWriteKind[]) {
      let expected: string | null = null;
      if (kind === "schedule") expected = "dm";
      else if (["forward", "poll", "upload"].includes(kind)) {
        expected = failClosed[at];
      }
      assert.equal(
        guardRefusal(client, dm, kind),
        expected,
        `${label}: ${kind}`,
      );
    }
  }
});

test("unknown, then the server answers off: the website never shows the open-app panel and an app never the setup panel", async () => {
  const web = fake({ peerEnabled: true });
  const app = fake({
    peerEnabled: true,
    e2ee: { status: NOT_READY, mode: "encrypt" },
  });
  const panels: (string | null)[][] = [];

  await createRoot(async (dispose) => {
    const shown = createMemo(() => [
      chatPanelFor(buildPlainWriteInput(web.client, web.dm), true),
      chatPanelFor(buildPlainWriteInput(app.client, app.dm), true),
    ]);
    createComputed(() => panels.push(shown()));
    bindDmMarksSource(() => Promise.reject(OFF));
    await dmMarks().load();
    dispose();
  });

  assert.equal(dmMarks().state(), "off");
  assert.ok(panels.length >= 1);
  for (const pair of panels) assert.deepEqual(pair, [null, null]);
});

test("unknown and every load failing: still nothing on the screens", async () => {
  const web = fake({ peerEnabled: true });
  bindDmMarksSource(() => Promise.reject(new Error("offline")));
  await dmMarks().load();
  await dmMarks().load();
  assert.equal(dmMarks().state(), "unknown");
  assert.equal(
    chatPanelFor(buildPlainWriteInput(web.client, web.dm), true),
    null,
  );
  assert.equal(guardRefusal(web.client, web.dm, "send"), null);
});

test("only the bridge's send decision counts a likely encrypted chat as marked while unknown, and never once the marks are off", async () => {
  const send = { likelyEncryptedMarks: true };
  for (const { label, client, dm } of devices()) {
    assert.equal(buildPlainWriteInput(client, dm, send).dmMarked, true, label);
  }
  // Nothing says so: not marked for the send decision either
  const plain = fake({ e2ee: { status: READY, mode: "plaintext" } });
  assert.equal(
    buildPlainWriteInput(plain.client, plain.dm, send).dmMarked,
    false,
  );

  bindDmMarksSource(() => Promise.reject(OFF));
  await dmMarks().load();
  for (const { label, client, dm } of devices()) {
    assert.equal(buildPlainWriteInput(client, dm, send).dmMarked, false, label);
  }
});

test("a direct message the server refused is marked while unknown: the website locks it after the first refusal", () => {
  const web = fake({ peerEnabled: true });
  assert.equal(
    chatPanelFor(buildPlainWriteInput(web.client, web.dm), true),
    null,
  );
  dmMarks().noteServerRefusedDm(DM);
  assert.equal(dmMarks().state(), "unknown");
  assert.equal(
    chatPanelFor(buildPlainWriteInput(web.client, web.dm), true),
    "open-app",
  );
});

test("encryptionReadyHere follows the client the guard was installed on", () => {
  assert.equal(encryptionReadyHere(), false, "no guard installed");

  const web = fake({});
  const removeWeb = installPlainWriteGuard(web.client);
  assert.equal(encryptionReadyHere(), false, "website");

  const app = fake({ e2ee: { status: NOT_READY } });
  const removeApp = installPlainWriteGuard(app.client);
  assert.equal(encryptionReadyHere(), false, "not set up");
  app.adapter!.status.set("state", READY);
  assert.equal(encryptionReadyHere(), true, "set up");

  // Removing an earlier client's guard leaves the current one
  removeWeb();
  assert.equal(encryptionReadyHere(), true);
  removeApp();
  assert.equal(encryptionReadyHere(), false, "removed");
});

// ---- The words for the mark's refusal ----------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ERRORS_SOURCE = fileURLToPath(
  new URL("../i18n/errors.ts", import.meta.url),
);

type EsbuildHook = (
  options: { filter: RegExp; namespace?: string },
  callback: (args: { path: string }) => unknown,
) => void;

/** errors.ts's `useError`, bundled; the guard's readiness is the global's */
async function errorWords(): Promise<(error: unknown) => string> {
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve("vite"))("esbuild");
  const built = await esbuild.build({
    stdin: {
      contents: readFileSync(ERRORS_SOURCE, "utf8"),
      resolveDir: dirname(ERRORS_SOURCE),
      sourcefile: "errors.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    logLevel: "silent",
    plugins: [
      {
        name: "stub-errors-imports",
        setup(build: { onResolve: EsbuildHook; onLoad: EsbuildHook }) {
          build.onResolve(
            { filter: /^@revolt\/state\/stores\/draftSendError$/ },
            () => ({
              path: `${CLIENT_ROOT}components/state/stores/draftSendError.ts`,
            }),
          );
          // This device's readiness, as the test sets it
          build.onResolve({ filter: /\/encryptionReady\.ts$/ }, () => ({
            path: "encryptionReady",
            namespace: "stub",
          }));
          build.onResolve({ filter: /^[^./]/ }, (a) => ({
            path: a.path,
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (a) => {
            const stubs: Record<string, string> = {
              "@lingui-solid/solid/macro":
                "export const useLingui = () => ({ t: (s, ...v) =>" +
                " s.reduce((a, x, i) => a + x + (i < v.length ? v[i] : ''), '') });",
              "@lingui/core": "export const i18n = { locale: 'en' };",
              encryptionReady:
                "export const encryptionReadyHere = () =>" +
                " globalThis.__dmMarkReady === true;",
            };
            return {
              contents: stubs[a.path] ?? "export const API = {};",
              loader: "js",
            };
          });
        },
      },
    ],
  });
  const url = `data:text/javascript;base64,${Buffer.from(
    built.outputFiles[0].text,
  ).toString("base64")}`;
  const { useError } = (await import(url)) as {
    useError: () => (error: unknown) => string;
  };
  return useError();
}

test("the mark's refusal has its own words on a device that can encrypt, for the composer, the bridge and the outbox alike", async () => {
  const words = await errorWords();
  const g = globalThis as { __dmMarkReady?: boolean };
  // The composer's block and notice (`Composition.tsx`), the bridge's
  // error (same name and reason), a failed message read back
  const refusals = [
    { name: "EncryptedOnlyBlockedError", reason: "dm" },
    Object.assign(new Error(RETRY), {
      name: "EncryptedOnlyBlockedError",
      reason: "dm",
      kind: "encrypted_only",
    }),
    refusalErrorOf("EncryptionRequired:dm"),
  ];
  try {
    g.__dmMarkReady = true;
    for (const refusal of refusals) assert.equal(words(refusal), RETRY);
    // The server's refusal reads the same on such a device
    assert.equal(
      words(JSON.stringify({ type: "EncryptionRequired", side: "dm" })),
      RETRY,
    );
    // Every other side keeps its words
    assert.equal(
      words({ name: "EncryptedOnlyBlockedError", reason: "setup" }),
      "Finish setting up encryption on this device to use your chats.",
    );

    g.__dmMarkReady = false;
    for (const refusal of refusals) assert.equal(words(refusal), ELSEWHERE);
  } finally {
    delete g.__dmMarkReady;
  }
});

test("the composer's block in a marked chat on a ready device is the mark's refusal, and that device reads as ready", async () => {
  const app = fake({ e2ee: { status: READY, mode: "plaintext" } });
  bindDmMarksSource(async () => [DM]);
  await dmMarks().load();
  const input = buildPlainWriteInput(app.client, app.dm);
  const block = composerBlockFor(input, {
    mode: "plaintext",
    statusLoaded: true,
    peerOptedIn: false,
  });
  assert.equal(block?.reason, "dm");
  const remove = installPlainWriteGuard(app.client);
  try {
    assert.equal(encryptionReadyHere(), true);
  } finally {
    remove();
  }
});

test("the words for a device that can encrypt: one msgid in errors.ts, in the English catalog and compiled, and the bridge's English", () => {
  const errors = readFileSync(ERRORS_SOURCE, "utf8");
  assert.equal(errors.split(`t\`${RETRY}\``).length - 1, 1);
  const po = readFileSync(
    new URL("../i18n/catalogs/en/messages.po", import.meta.url),
    "utf8",
  );
  assert.ok(po.includes(`msgid "${RETRY}"\nmsgstr "${RETRY}"`));
  const compiled = readFileSync(
    new URL("../i18n/catalogs/en/messages.ts", import.meta.url),
    "utf8",
  );
  assert.ok(compiled.includes(JSON.stringify(RETRY).slice(1, -1)));
  const bridge = readFileSync(`${HERE}/e2ee.ts`, "utf8");
  assert.ok(bridge.includes(`  dm: "${RETRY}",`));
});
