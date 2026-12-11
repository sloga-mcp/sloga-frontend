/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/Draft.dmRefusal.test.ts
 *
 * Declared test count: 6 (the runner also exits 0 when it finds no tests
 * at all, so compare this against its pass count).
 *
 * A plain send the server refused because the direct message carries its
 * encrypted mark (`EncryptionRequired`, side `dm`) tells the app's marks
 * store (`noteServerRefusedDm`), once per refusal, for a fresh send and for
 * a retry of the failed entry. The app's own guard refusing with the same
 * reason, and the server refusing for another side, tell it nothing.
 *
 * `./Draft.ts` is loaded through the `module.registerHooks` substitution
 * `./draftUpload.test.ts` documents. Every import of the module under test
 * is substituted (the pure siblings by re-exporting the real modules from
 * this tree), so the copy under test may live anywhere. The marks store is
 * a recorder; the refusal reader (`serverRefusedDm`) is the real one.
 *
 * Known-bad control: set `DRAFT_DM_REFUSAL_UNDER_TEST` to an absolute path
 * of another copy of `Draft.ts` (one without the note) and the specs that
 * expect a note fail.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { serverRefusedDm } from "../../client/dmMarks.ts";

const UNDER_TEST = process.env.DRAFT_DM_REFUSAL_UNDER_TEST
  ? pathToFileURL(process.env.DRAFT_DM_REFUSAL_UNDER_TEST).href
  : new URL("./Draft.ts", import.meta.url).href;

const real = (rel: string) =>
  `export * from ${JSON.stringify(new URL(rel, import.meta.url).href)};`;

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
      CHUNKED_UPLOAD_THRESHOLD: 1000,
      MAX_ATTACHMENTS: 5,
      MAX_REPLIES: 5,
    };
    let n = 0;
    export const insecureUniqueId = () => "file-" + ++n;`,
  "stoat.js": `export class Message {} export const API = {};
    export class Channel {} export class Client {}
    export class EncryptedOnlyBlockedError extends Error {
      constructor(reason) {
        super(reason);
        this.name = "EncryptedOnlyBlockedError";
        this.reason = reason;
      }
    }`,
  ulid: `let n = 0; export const ulid = () => "key-" + ++n;`,
  "./Layout": `export const LAYOUT_SECTIONS = {};`,
  "./chunkedUpload": `export async function uploadFileChunked() {
    return "chunked-id";
  }`,
  "../../client/dmMarks.ts": `export { serverRefusedDm } from ${JSON.stringify(
    new URL("../../client/dmMarks.ts", import.meta.url).href,
  )};
  export function dmMarks() {
    return {
      noteServerRefusedDm: (channelId) =>
        globalThis.__dmRefusalNotes.push(channelId),
    };
  }`,
  "./draftSendError.ts": real("./draftSendError.ts"),
  "./protectedDraftGuard.ts": real("./protectedDraftGuard.ts"),
  "./sentTextEcho.ts": real("./sentTextEcho.ts"),
  "../../client/e2eeEphemeral.ts": real("../../client/e2eeEphemeral.ts"),
  "../../client/protectedAttachmentBridge.ts": real(
    "../../client/protectedAttachmentBridge.ts",
  ),
  "../../client/protectedSendError.ts": real(
    "../../client/protectedSendError.ts",
  ),
  "../../client/protectedShield.ts": real("../../client/protectedShield.ts"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `draft-dm-refusal-test:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("draft-dm-refusal-test:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("draft-dm-refusal-test:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

/** Channel ids the marks store was told about, in order */
const notes: string[] = [];
(globalThis as unknown as { __dmRefusalNotes: string[] }).__dmRefusalNotes =
  notes;

Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node" },
  configurable: true,
});

const { Draft } = await import(UNDER_TEST);

type Row = Record<string, unknown>;
type Data = { drafts: Record<string, Row>; outbox: Record<string, Row[]> };

/** A real Draft over a fake path-setting state */
function makeDraft() {
  const data: Data = { drafts: {}, outbox: {} };
  const state = {
    get: () => data,
    set: (_key: string, ...path: unknown[]) => {
      const value = path.pop();
      let target = data as unknown as Record<string, unknown>;
      for (const segment of path.slice(0, -1)) {
        target = (target[segment as string] ??= {}) as Record<string, unknown>;
      }
      target[path[path.length - 1] as string] = value;
    },
  };
  const draft = new Draft(state as never);
  draft.hydrate();
  return { draft, data };
}

const CHANNEL = "dm-1";

/**
 * A direct message whose sends fail with what `answer` throws, by
 * position; a send that throws nothing is accepted
 */
function makeChannel(answer: (n: number) => void) {
  let sends = 0;
  const channel = {
    id: CHANNEL,
    type: "DirectMessage",
    sendMessage: async () => {
      const n = sends++;
      answer(n);
      return { id: `sent-${n + 1}` };
    },
  };
  return { channel, sends: () => sends };
}

/** A client with no encryption adapter (the website) */
const client = {
  isProtectedChannel: () => false,
  configuration: { features: { autumn: { url: "https://autumn.test" } } },
  authenticationHeader: ["X-Session-Token", "test"],
};

/** The server's refusal as stoat-api throws it: the raw body */
const refusedBody = (side: string) =>
  JSON.stringify({ type: "EncryptionRequired", side });

const guardRefusal = (reason: string) =>
  Object.assign(new Error(reason), {
    name: "EncryptedOnlyBlockedError",
    reason,
  });

async function sendText(
  draft: InstanceType<typeof Draft>,
  channel: unknown,
): Promise<void> {
  draft.setDraft(CHANNEL, { content: "hi" });
  await draft.sendDraft(client as never, channel as never);
}

async function retryFailed(
  draft: InstanceType<typeof Draft>,
  channel: unknown,
): Promise<void> {
  const [entry] = draft.getPendingMessages(CHANNEL);
  draft.retrySend(client as never, channel as never, entry.idempotencyKey);
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  notes.length = 0;
});

describe("reading the server's refusal", () => {
  it("counts only the server's EncryptionRequired with side dm", () => {
    assert.equal(serverRefusedDm(refusedBody("dm")), true, "raw body");
    assert.equal(
      serverRefusedDm({ type: "EncryptionRequired", side: "dm" }),
      true,
      "parsed body",
    );
    for (const side of ["sender", "recipient", "group", "member", "x"]) {
      assert.equal(serverRefusedDm(refusedBody(side)), false, side);
    }
    assert.equal(serverRefusedDm(guardRefusal("dm")), false, "the app's own");
    assert.equal(serverRefusedDm({ type: "FeatureDisabled" }), false);
    assert.equal(serverRefusedDm(new Error("offline")), false);
    assert.equal(serverRefusedDm("<html>502</html>"), false);
    assert.equal(serverRefusedDm(undefined), false);
  });
});

describe("a direct message send the server refused", () => {
  it("tells the marks store once, and the entry keeps the dm marker", async () => {
    const { draft } = makeDraft();
    const { channel } = makeChannel(() => {
      throw refusedBody("dm");
    });

    await sendText(draft, channel);

    assert.deepEqual(notes, [CHANNEL]);
    const [failed] = draft.getPendingMessages(CHANNEL);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "EncryptionRequired:dm");
  });

  it("a retry refused again tells it again, once; a retry that goes out does not", async () => {
    const { draft } = makeDraft();
    let refuse = true;
    const { channel, sends } = makeChannel(() => {
      if (refuse) throw refusedBody("dm");
    });

    await sendText(draft, channel);
    await retryFailed(draft, channel);
    assert.equal(sends(), 2, "the retry was a real attempt");
    assert.deepEqual(notes, [CHANNEL, CHANNEL]);

    refuse = false;
    await retryFailed(draft, channel);
    assert.equal(sends(), 3);
    assert.deepEqual(notes, [CHANNEL, CHANNEL], "no note for a sent message");
    assert.equal(draft.getPendingMessages(CHANNEL).length, 0);
  });

  it("a refusal for another side tells it nothing", async () => {
    for (const side of ["sender", "recipient"]) {
      const { draft } = makeDraft();
      const { channel } = makeChannel(() => {
        throw refusedBody(side);
      });
      await sendText(draft, channel);
      const [failed] = draft.getPendingMessages(CHANNEL);
      assert.equal(failed.error, `EncryptionRequired:${side}`);
    }
    assert.deepEqual(notes, []);
  });

  it("the app's own guard refusing with reason dm tells it nothing", async () => {
    const { draft } = makeDraft();
    const { channel } = makeChannel(() => {
      throw guardRefusal("dm");
    });

    await sendText(draft, channel);

    const [failed] = draft.getPendingMessages(CHANNEL);
    assert.equal(failed.error, "EncryptionRequired:dm");
    assert.deepEqual(notes, []);
  });

  it("any other failure tells it nothing", async () => {
    const { draft } = makeDraft();
    const { channel } = makeChannel(() => {
      throw JSON.stringify({ type: "MissingPermission" });
    });

    await sendText(draft, channel);

    assert.equal(draft.getPendingMessages(CHANNEL)[0].status, "failed");
    assert.deepEqual(notes, []);
  });
});
