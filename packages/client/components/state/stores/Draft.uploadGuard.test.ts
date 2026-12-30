/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/Draft.uploadGuard.test.ts
 *
 * Declared test count: 7 (the runner also exits 0 when it finds no tests
 * at all, so compare this against its pass count).
 *
 * A plain upload is asked about again before each file, and before each
 * request of a large one, so a server that becomes Protected in the middle
 * stops what has not left yet. The guard and the chunked upload are the
 * real ones; the rest of the app is stood in for as in
 * `./draftUpload.test.ts`.
 *
 * "Control:" lines name the change to the source that makes a case fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import type { Channel, Client } from "stoat.js";

import { checkPlainWrite } from "../../client/encryptedOnlyGuard.ts";

const DRAFT = new URL("Draft.ts", import.meta.url).href;
const CHUNKED = new URL("chunkedUpload.ts", import.meta.url).href;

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
      CHUNKED_UPLOAD_THRESHOLD: 10,
      MAX_ATTACHMENTS: 5,
      MAX_REPLIES: 5,
    };
    let n = 0;
    export const insecureUniqueId = () => "file-" + ++n;`,
  "stoat.js": `export class Message {} export const API = {};
    export class Channel {} export class Client {}`,
  ulid: `let n = 0; export const ulid = () => "key-" + ++n;`,
  "./Layout": `export const LAYOUT_SECTIONS = {};`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === DRAFT) {
      if (specifier === "./chunkedUpload") {
        return { url: CHUNKED, shortCircuit: true };
      }
      if (specifier in STUBS) {
        return { url: `draft-upload-guard:${specifier}`, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("draft-upload-guard:")) {
      const source = STUBS[url.slice("draft-upload-guard:".length)];
      return { format: "module", shortCircuit: true, source };
    }
    // Compiled rather than stripped: it declares parameter properties
    if (url === CHUNKED) {
      const source = ts.transpileModule(
        readFileSync(fileURLToPath(url), "utf8"),
        {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        },
      ).outputText;
      return { format: "module", shortCircuit: true, source };
    }
    return nextLoad(url, context);
  },
});

/** Every request made, in order */
let requests: string[] = [];
/** What a request does besides being recorded: the server's next move */
let onRequest: (request: string, count: number) => number | void;
let isProtected = false;

function record(request: string): number {
  requests.push(request);
  const count = requests.filter((other) => other === request).length;
  return onRequest(request, count) ?? 200;
}

class FakeXHR extends EventTarget {
  upload = new EventTarget();
  readyState = 0;
  status = 0;
  response: unknown = null;
  timeout = 0;
  responseType = "";
  #name = "";
  open(_method: string, url: string) {
    this.#name = url.split("/").slice(-2).join("/");
  }
  setRequestHeader() {}
  getResponseHeader() {
    return "1";
  }
  send() {
    const name = this.#name.replace("autumn.test/", "");
    const status = record(name);
    queueMicrotask(() => {
      this.readyState = 4;
      this.status = status;
      this.response = { id: "id-1" };
      this.dispatchEvent(new Event("loadend"));
    });
  }
}

const page = globalThis as unknown as Record<string, unknown>;
page.XMLHttpRequest = FakeXHR;
page.fetch = async (url: string, init: { method: string }) => {
  const name = url.split("/").pop()!;
  const status = record(name === "s1" ? `${init.method} status` : name);
  const body =
    name === "create"
      ? { session_id: "s1", chunk_size: 4, total_parts: 5 }
      : { id: "large-1", state: "Pending", parts: [] };
  return new Response(JSON.stringify(body), { status });
};
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node" },
  configurable: true,
});

const { Draft } = await import(DRAFT);

const small = (name: string) => new File(["hi"], name);
/** Five parts of up to four bytes, three of them at a time */
const large = () => new File(["x".repeat(18)], "large.bin");

/** Attach the files and send them; what was sent and what stayed behind */
async function send(...files: File[]) {
  const data: Record<string, unknown> = { drafts: {}, outbox: {} };
  const draft = new Draft({
    get: () => data,
    set: (_key: string, ...path: unknown[]) => {
      const value = path.pop();
      let target = data;
      for (const segment of path.slice(0, -1)) {
        target = (target[segment as string] ??= {}) as Record<string, unknown>;
      }
      target[path[path.length - 1] as string] = value;
    },
  } as never);

  const sent: unknown[] = [];
  const channel = {
    id: "channel-1",
    type: "TextChannel",
    sendMessage: async (message: { attachments?: string[] }) => {
      sent.push(message.attachments);
      return { id: "sent-1" };
    },
  };
  const client = {
    user: undefined,
    users: new Map(),
    channels: new Map(),
    configuration: { features: { autumn: { url: "https://autumn.test" } } },
    authenticationHeader: ["X-Session-Token", "test"],
    isProtectedChannel: () => false,
    plainWriteRefusal: () => (isProtected ? "protected-server" : undefined),
    plainWriteGuard: (target: Channel, kind: never) =>
      checkPlainWrite(client as unknown as Client, target, kind),
  };

  for (const file of files) await draft.addFile(channel.id, file);
  await draft.sendDraft(client as never, channel as never);
  return { sent, entry: draft.getPendingMessages(channel.id)[0] };
}

beforeEach(() => {
  requests = [];
  onRequest = () => {};
  isProtected = false;
});

test("nothing changes: every file and part goes out, and the message", async () => {
  // Control: `mayUpload` rejecting always -> nothing goes out
  const { sent, entry } = await send(small("a"), large(), small("b"));
  assert.deepEqual(requests, [
    "attachments",
    "create",
    ...[1, 2, 3, 4, 5].map((part) => `part/${part}`),
    "complete",
    "attachments",
  ]);
  assert.deepEqual(sent, [["id-1", "large-1", "id-1"]]);
  assert.equal(entry, undefined);
});

test("the files after the one in flight stay here", async () => {
  // Control: the check before the loop only -> three uploads
  onRequest = () => void (isProtected = true);
  const { sent, entry } = await send(small("a"), small("b"), small("c"));
  assert.deepEqual(requests, ["attachments"]);
  assert.deepEqual(sent, []);
  assert.equal(entry?.status, "failed");
});

test("a large file that is next isn't announced to the server", async () => {
  // Control: the same, and no check before `create`
  onRequest = () => void (isProtected = true);
  const { sent } = await send(small("a"), large());
  assert.deepEqual(requests, ["attachments"]);
  assert.deepEqual(sent, []);
});

test("the parts after the ones in flight stay here", async () => {
  // Control: no check before a part -> all five parts go out
  onRequest = (request) => void (isProtected ||= request === "part/3");
  const { sent, entry } = await send(large());
  assert.deepEqual(requests, ["create", "part/1", "part/2", "part/3"]);
  assert.deepEqual(sent, []);
  assert.equal(entry?.status, "failed");
});

test("a part is not tried again", async () => {
  // Control: the check once per part instead of per attempt -> part 1 again
  onRequest = (request, count) => {
    if (request === "part/3") isProtected = true;
    if (request === "part/1" && count === 1) return 429;
  };
  const { sent } = await send(large());
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(requests, ["create", "part/1", "part/2", "part/3"]);
  assert.deepEqual(sent, []);
});

test("a file whose parts all left is not put together", async () => {
  // Control: no check before `complete` -> it is requested
  onRequest = (request) => void (isProtected ||= request === "part/5");
  const { sent } = await send(large());
  assert.equal(requests.filter((name) => name.startsWith("part/")).length, 5);
  assert.ok(!requests.includes("complete"));
  assert.deepEqual(sent, []);
});

test("an upload the server lost is not started over", async () => {
  // Control: no check before `create` -> a second session is opened
  onRequest = (request) => {
    if (request !== "part/3") return;
    isProtected = true;
    return 404;
  };
  const { sent } = await send(large());
  assert.deepEqual(requests, ["create", "part/1", "part/2", "part/3"]);
  assert.deepEqual(sent, []);
});
