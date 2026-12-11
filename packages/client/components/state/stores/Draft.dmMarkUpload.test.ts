/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/Draft.dmMarkUpload.test.ts
 *
 * Declared test count: 5 (the runner also exits 0 when it finds no tests
 * at all, so compare this against its pass count).
 *
 * A plain upload into a direct message, while the encrypted marks read an
 * `off` that is not fresh (here: kept in storage from an earlier session)
 * or have no answer yet, waits for the marks to answer before the plain
 * write guard decides (`settleDmMarksFor`). A failing request keeps the
 * upload refused where the chat looks encrypted and lets it go out where
 * it does not; the server's `FeatureDisabled` lets it go out (a node with
 * the marks switched off refuses nothing, also on a first sign-in); a
 * fresh `off` asks nothing.
 *
 * `./Draft.ts` is loaded through the `module.registerHooks` substitution
 * `./draftUpload.test.ts` documents, for the app modules only: the marks
 * store, the guard and the latch are the real ones, shared with this spec.
 *
 * Known-bad control: set `DRAFT_DM_MARK_UPLOAD_UNDER_TEST` to an absolute
 * path of another copy of `Draft.ts` in this directory (one that does not
 * wait for the marks) and the `FeatureDisabled` spec fails.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import type { Channel, Client } from "stoat.js";

import { bindDmMarksSource, dmMarks } from "../../client/dmMarks.ts";
import { checkPlainWrite } from "../../client/encryptedOnlyGuard.ts";
import { bindLatchAccount } from "../../client/encryptedOnlyLatch.ts";

const UNDER_TEST = process.env.DRAFT_DM_MARK_UPLOAD_UNDER_TEST
  ? pathToFileURL(process.env.DRAFT_DM_MARK_UPLOAD_UNDER_TEST).href
  : new URL("./Draft.ts", import.meta.url).href;

const STUBS: Record<string, string> = {
  "solid-js": `export const Accessor = undefined;
    export const Setter = undefined;
    export const batch = (fn) => fn();
    export function createSignal(value) {
      return [() => value, (next) => (value = next)];
    }`,
  ".": `export class AbstractStore {
    constructor(state, key) { this.state = state; this.key = key; }
    get() { return this.state.get(this.key); }
    set(...args) { this.state.set(this.key, ...args); }
  }`,
  "..": `export class State {}`,
  "@revolt/common": `
    export const CONFIGURATION = {
      CHUNKED_UPLOAD_THRESHOLD: 90_000_000,
      MAX_ATTACHMENTS: 5,
      MAX_REPLIES: 5,
    };
    let n = 0;
    export const insecureUniqueId = () => "file-" + ++n;`,
  "stoat.js": `export class Message {} export const API = {};
    export class Channel {} export class Client {}`,
  ulid: `let n = 0; export const ulid = () => "key-" + ++n;`,
  "./Layout": `export const LAYOUT_SECTIONS = {};`,
  "./chunkedUpload": `export async function uploadFileChunked() {
    throw new Error("chunked path not under test");
  }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `draft-dm-mark-upload:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("draft-dm-mark-upload:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("draft-dm-mark-upload:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

/** Upload requests that went out */
let uploads = 0;

/** Just enough XMLHttpRequest for an upload that succeeds */
class FakeXHR extends EventTarget {
  upload = new EventTarget();
  readyState = 0;
  status = 0;
  response: unknown = null;
  timeout = 0;
  responseType = "";
  open() {
    this.readyState = 1;
  }
  setRequestHeader() {}
  send() {
    uploads++;
    queueMicrotask(() => {
      this.upload.dispatchEvent(new Event("load"));
      this.readyState = 4;
      this.status = 200;
      this.response = { id: "autumn-1" };
      this.dispatchEvent(new Event("load"));
      this.dispatchEvent(new Event("loadend"));
    });
  }
}

(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR;
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node" },
  configurable: true,
});

const items = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  writable: true,
  value: {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  },
});

const { Draft } = await import(UNDER_TEST);

const PEER = "01PEERAAAAAAAAAAAAAAAAAAAA";
const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";

let accounts = 0;

/** A new account, so the store's per-account read of storage is fresh */
function newAccount(): string {
  accounts += 1;
  return `01UP${String(accounts).padStart(22, "0")}`;
}

/** A real Draft over a fake path-setting state */
function makeDraft() {
  const data: Record<string, unknown> = { drafts: {}, outbox: {} };
  const state = {
    get: () => data,
    set: (_key: string, ...path: unknown[]) => {
      const value = path.pop();
      let target = data as Record<string, unknown>;
      for (const segment of path.slice(0, -1)) {
        target = (target[segment as string] ??= {}) as Record<string, unknown>;
      }
      target[path[path.length - 1] as string] = value;
    },
  };
  return new Draft(state as never);
}

/**
 * The website (no encryption adapter) signed in to an account whose last
 * marks answer, as stored, was "off", with the real plain write guard
 * installed the way `installPlainWriteGuard` does it
 * @param peerEncrypted Whether the peer advertises encryption (the chat
 * looks encrypted)
 * @param storedOff Whether the account's stored answer is "off" (else
 * nothing is stored: a first sign-in)
 */
function setup(peerEncrypted: boolean, storedOff = true) {
  const me = newAccount();
  if (storedOff) items.set(`e2ee-dm-marks-off:${me}`, "off");
  bindLatchAccount(me);
  const users = new Map([
    [me, { id: me, e2eeOnly: false }],
    [PEER, { id: PEER, e2eeOnly: false, e2eeEnabled: peerEncrypted }],
  ]);
  let sends = 0;
  const channel = {
    id: DM,
    type: "DirectMessage",
    recipientIds: new Set([me, PEER]),
    e2eeOnly: false,
    sendMessage: async () => {
      sends++;
      return { id: "sent-1" };
    },
  };
  const client = {
    user: users.get(me),
    users,
    channels: new Map([[DM, channel]]),
    configuration: { features: { autumn: { url: "https://autumn.test" } } },
    authenticationHeader: ["X-Session-Token", "test"],
    isProtectedChannel: () => false,
    plainWriteGuard: (target: Channel, kind: never) =>
      checkPlainWrite(client as unknown as Client, target, kind),
  };
  return { client, channel, sends: () => sends };
}

/** Attach one file and send the draft; the entry left in the outbox */
async function sendFile(client: unknown, channel: { id: string }) {
  const draft = makeDraft();
  await draft.addFile(channel.id, new File(["hi"], "a.txt"));
  await draft.sendDraft(client as never, channel as never);
  return draft.getPendingMessages(channel.id)[0];
}

/** Where the marks store loads from; counts its requests */
let requests = 0;
function marksAnswer(answer: () => Promise<string[]>) {
  bindDmMarksSource(() => {
    requests++;
    return answer();
  });
}

const DISABLED = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };

beforeEach(() => {
  uploads = 0;
  requests = 0;
  items.clear();
});

afterEach(() => {
  bindDmMarksSource(undefined);
  dmMarks().reset();
  bindLatchAccount(undefined);
});

describe("a plain upload into a direct message while the marks read a stored off or have no answer", () => {
  it("stays refused when the marks request fails, and nothing is uploaded", async () => {
    const { client, channel, sends } = setup(true);
    marksAnswer(() => Promise.reject(new Error("network")));
    assert.equal(dmMarks().state(), "off");

    const entry = await sendFile(client, channel);

    assert.equal(requests, 1, "the marks were not asked");
    assert.equal(entry?.status, "failed");
    assert.equal(uploads, 0, "a file was uploaded");
    assert.equal(sends(), 0);
  });

  it("goes out once the server answers that the marks are switched off", async () => {
    const { client, channel, sends } = setup(true);
    marksAnswer(() => Promise.reject(DISABLED));

    const entry = await sendFile(client, channel);

    assert.equal(requests, 1);
    assert.equal(dmMarks().offFresh(), true);
    assert.equal(entry, undefined, "the entry did not leave the outbox");
    assert.equal(uploads, 1);
    assert.equal(sends(), 1);
  });

  it("asks nothing while this session's off is fresh", async () => {
    const { client, channel, sends } = setup(true);
    marksAnswer(() => Promise.reject(DISABLED));
    await dmMarks().load();
    assert.equal(requests, 1);

    const entry = await sendFile(client, channel);

    assert.equal(requests, 1, "a fresh off asked again");
    assert.equal(entry, undefined);
    assert.equal(sends(), 1);
  });

  it("asks in a chat that does not look encrypted too, and a failing request still lets the upload go out there", async () => {
    const { client, channel, sends } = setup(false);
    marksAnswer(() => Promise.reject(new Error("network")));

    const entry = await sendFile(client, channel);

    assert.equal(requests, 1, "the marks were not asked");
    assert.equal(entry, undefined);
    assert.equal(uploads, 1);
    assert.equal(sends(), 1);
  });

  it("goes out on a first sign-in (nothing stored) once the server answers that the marks are switched off", async () => {
    const { client, channel, sends } = setup(true, false);
    marksAnswer(() => Promise.reject(DISABLED));
    assert.equal(dmMarks().state(), "unknown");

    const entry = await sendFile(client, channel);

    assert.equal(requests, 1, "the marks were not asked");
    assert.equal(entry, undefined, "the entry did not leave the outbox");
    assert.equal(uploads, 1);
    assert.equal(sends(), 1);
  });
});
