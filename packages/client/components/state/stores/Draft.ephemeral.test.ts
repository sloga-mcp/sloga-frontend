/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/Draft.ephemeral.test.ts
 *
 * Declared test count: 34 (the runner also exits 0 when it finds no tests,
 * so read the count from its summary). Slice 2 (lane s2_fe) added 6 (the
 * server's timer on a plain direct message, and the fail-closed delete) and
 * re-pinned 2 in place (the plain-chat scheduler's).
 *
 * Timed (disappearing) messages and message ids in the outbox of
 * `./Draft.ts` (plan F1, F8, Slice 1 frontend):
 * - every outbox entry carries a `mid` made once, kept across retries and a
 *   reload, and the timer picked when it was queued;
 * - both reach the encrypted path on the very object `channel.sendMessage`
 *   is handed (read back with the bridge's own reader);
 * - a retry sends the prepared encrypted files again, or takes a new `mid`
 *   when they were lost, and never drops the timer;
 * - a timed entry whose timer has run out is dropped with a failure on the
 *   row, never sent; refusals for good are not sent again;
 * - Slice 2: a timed entry in a 1:1 direct message also carries the
 *   server's timer (`ephemeral`) for the plain route; a plain send that
 *   comes back without the server's deletion time is deleted at once and
 *   fails for good; a timed entry anywhere else is refused, never sent;
 *   nothing else on this device deletes a sent message (the composer's
 *   plain-chat scheduler is gone).
 *
 * `./Draft.ts` is loaded through the `module.registerHooks` substitution
 * `./draftUpload.test.ts` documents. Every import of the module under test
 * is substituted (relative ones by re-exporting the real modules), so the
 * copy under test may live anywhere.
 *
 * Known-bad control: set `DRAFT_EPH_UNDER_TEST` to an absolute path of
 * another copy of `Draft.ts` (the one at 474800c1, or a mutant of this one)
 * and the specs it breaks fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createEffect, createRoot } from "solid-js";
import { createStore } from "solid-js/store";

import { isMid, readE2EESendOptions } from "../../client/e2eeEphemeral.ts";

const UNDER_TEST = process.env.DRAFT_EPH_UNDER_TEST
  ? pathToFileURL(process.env.DRAFT_EPH_UNDER_TEST).href
  : new URL("./Draft.ts", import.meta.url).href;

const real = (rel: string) =>
  `export * from ${JSON.stringify(new URL(rel, import.meta.url).href)};`;

// The real import also names the types Accessor/Setter, which Node's type
// stripping keeps as value imports
const SOLID_URL = import.meta.resolve("solid-js");

const STUBS: Record<string, string> = {
  "solid-js": `export { batch, createSignal } from ${JSON.stringify(SOLID_URL)};
    export const Accessor = undefined;
    export const Setter = undefined;`,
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
  "./draftSendError.ts": real("./draftSendError.ts"),
  "./protectedDraftGuard.ts": real("./protectedDraftGuard.ts"),
  "./sentTextEcho.ts": real("./sentTextEcho.ts"),
  "../../client/e2eeEphemeral.ts": real("../../client/e2eeEphemeral.ts"),
  "../../client/protectedSendError.ts": real(
    "../../client/protectedSendError.ts",
  ),
  "../../client/protectedShield.ts": real("../../client/protectedShield.ts"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `draft-eph-test:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("draft-eph-test:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("draft-eph-test:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

const {
  Draft,
  DraftNotRetryableError,
  TIMED_DRAFT_EXPIRED_SEND_ERROR,
  DRAFT_DELETED_SEND_ERROR,
  TIMER_NOT_HONORED_SEND_ERROR,
  TimerNotHonoredError,
  enforceSentTimer,
} = await import(UNDER_TEST);

// ---- fixtures ---------------------------------------------------------------

type Entry = {
  idempotencyKey: string;
  status: string;
  content?: string;
  files?: string[];
  error?: string;
  mid?: string;
  ttlS?: number;
  createdAt?: number;
  midFiles?: number;
  permanent?: boolean;
  dropped?: string;
};

type Sent = {
  data: Record<string, unknown>;
  key: string;
  options: ReturnType<typeof readE2EESendOptions>;
};

/** The encrypted path's refusal, shaped like `E2EESendRefusedError` */
class Refused extends Error {
  kind = "refused";
  reason: string;
  permanent: boolean;
  constructor(reason: string) {
    super("refused: " + reason);
    this.name = "E2EESendError";
    this.reason = reason;
    this.permanent = reason !== "shell_unknown";
  }
}

/**
 * A Draft over a real solid store, a channel and a client whose e2ee
 * adapter prepares encrypted files and reports which messages it encrypted
 */
function harness(
  options: {
    stored?: unknown;
    split?: boolean;
    encrypted?: boolean;
    prepareFiles?: boolean;
    /**
     * Whether the server takes `ephemeral` (Slice 2): its plain answer to
     * a send carrying one has a deletion time. Default true
     */
    honor?: boolean;
  } = {},
) {
  const probe = new Draft({} as never);
  const initial = options.stored
    ? probe.clean(options.stored as never)
    : probe.default();
  const [store, setStore] = createStore({ draft: initial });
  const state = {
    get: (key: "draft") => store[key],
    set: (...args: unknown[]) =>
      (setStore as unknown as (...args: unknown[]) => void)(...args),
    layout: { getSectionState: () => true },
  };
  const draft = new Draft(state as never);
  draft.hydrate();

  const sends: Sent[] = [];
  const prepares: string[][] = [];
  const deletes: string[] = [];
  let fail: unknown[] = [];
  let preparedCount = 0;
  let sentCount = 0;
  const encryptedIds = new Set<string>();

  let deleteFailures = 0;

  const channel = {
    id: "C1",
    type: "DirectMessage",
    async sendMessage(data: Record<string, unknown>, key: string) {
      sends.push({ data, key, options: readE2EESendOptions(data) });
      const next = fail.shift();
      if (next) throw next;
      const id = `msg-${++sentCount}`;
      const encrypted = options.encrypted !== false;
      if (encrypted) encryptedIds.add(id);
      // The plain route's answer: a server that takes the timer says when
      // it deletes the message (stoat.js `ephemeralExpiresAt`)
      const asked = (data.ephemeral as { ttl_s?: number } | undefined)?.ttl_s;
      const timed =
        !encrypted && options.honor !== false && typeof asked === "number"
          ? { ephemeralExpiresAt: new Date(Date.now() + asked * 1000) }
          : {};
      return {
        id,
        channelId: "C1",
        ...timed,
        delete: async () => {
          if (deleteFailures > 0) {
            deleteFailures--;
            throw new Error("delete failed");
          }
          deletes.push(id);
        },
      };
    },
  };

  const client = {
    isProtectedChannel: () => false,
    e2ee: {
      setProtectedOutboxKeys() {},
      willSplitFirstSend: async () => options.split === true,
      async prepareDraftAttachments(_channel: unknown, items: unknown[]) {
        if (!items.length || options.prepareFiles === false) return null;
        const ids = items.map(() => `att-${++preparedCount}`);
        prepares.push(ids);
        return ids;
      },
      isEncryptedMessage: (id: string) => encryptedIds.has(id),
    },
  };

  return {
    draft,
    store,
    channel,
    client,
    sends,
    prepares,
    deletes,
    /** The next sends throw these, in order */
    failNext(...errors: unknown[]) {
      fail = errors;
    },
    /** The next `count` deletes of a sent message throw */
    failDeletes(count: number) {
      deleteFailures = count;
    },
    entries: (): Entry[] => store.draft.outbox.C1 ?? [],
    /** What a reload would read back */
    persisted: () => JSON.parse(JSON.stringify(store.draft)),
  };
}

type Harness = ReturnType<typeof harness>;

/** Send the composer's draft; a refusal that reaches the composer is ignored */
async function send(h: Harness, content: string, withFile = false) {
  h.draft.setDraft("C1", { content });
  if (withFile) {
    await h.draft.addFile(
      "C1",
      new File(["bytes"], "a.txt", { type: "text/plain" }),
    );
  }
  await h.draft.sendDraft(h.client, h.channel).catch(() => {});
}

/** Retry the only entry; resolves with what `onError` got, if anything */
async function retry(h: Harness): Promise<unknown> {
  const [entry] = h.entries();
  assert.ok(entry, "an entry to retry");
  let caught: unknown;
  h.draft.retrySend(
    h.client,
    h.channel,
    entry.idempotencyKey,
    (error: unknown) => {
      caught = error;
    },
  );
  // The retry's send settles on later ticks
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  return caught;
}

afterEach(() => {
  mock.timers.reset();
});

// ---- ids ----------------------------------------------------------------------

describe("outbox mid", () => {
  it("is made once per entry and kept across retries", async () => {
    const h = harness();
    h.failNext(new Error("network"), new Error("network"));
    await send(h, "hello");
    await retry(h);
    await retry(h);

    assert.equal(h.sends.length, 3);
    const mids = h.sends.map((s) => (s.options as { mid: string }).mid);
    assert.ok(isMid(mids[0]), "a ULID-shaped id");
    assert.deepEqual(mids, [mids[0], mids[0], mids[0]], "the same id each try");
    assert.equal(h.entries().length, 0, "purged once sent");
  });

  it("is kept with the timer across a reload", async () => {
    const first = harness();
    first.draft.setDraftTimer("C1", 60);
    first.failNext(new Error("network"));
    await send(first, "hello");
    const [entry] = first.entries();
    assert.ok(isMid(entry.mid));
    assert.equal(entry.ttlS, 60);

    const second = harness({ stored: first.persisted() });
    const [restored] = second.entries();
    assert.equal(restored.mid, entry.mid, "same id after the reload");
    assert.equal(restored.ttlS, 60, "same timer after the reload");
    assert.equal(restored.createdAt, entry.createdAt);

    await retry(second);
    assert.deepEqual(second.sends[0].options, { mid: entry.mid, ttlS: 60 });
  });

  it("an entry from an older build gets one at its next send, then keeps it", async () => {
    const h = harness({
      stored: {
        drafts: {},
        outbox: {
          C1: [{ idempotencyKey: "old", status: "failed", content: "hi" }],
        },
      },
    });
    h.failNext(new Error("network"));
    await retry(h);
    await retry(h);
    const [a, b] = h.sends.map((s) => s.options as { mid: string });
    assert.ok(isMid(a.mid));
    assert.equal(b.mid, a.mid);
    assert.equal("ttlS" in a, false, "untimed stays untimed");
  });
});

// ---- options on the object -------------------------------------------------------

describe("send options", () => {
  it("ride the very object handed to sendMessage, never its enumerable keys", async () => {
    const h = harness();
    h.draft.setDraftTimer("C1", 30);
    await send(h, "hello");
    const [{ data, options }] = h.sends;
    assert.ok(options !== "none" && options !== "invalid");
    assert.equal((options as { ttlS: number }).ttlS, 30);
    // Re-pinned (Slice 2, item 2): no "ttl" at all in the request was the
    // Slice 1 rule. A plain 1:1 DM now carries the server's timer, the one
    // enumerable timer key; the encrypted path's options (`ttlS`, `mid`)
    // still never reach a plain request.
    assert.deepEqual(data.ephemeral, { ttl_s: 30 });
    assert.equal(JSON.stringify(data).includes("ttlS"), false);
    assert.equal(JSON.stringify(data).includes("mid"), false);
    assert.equal(readE2EESendOptions({ ...data }), "none", "a copy drops them");
  });

  it("a fresh send takes the composer's timer at that moment; untimed has no ttlS", async () => {
    const h = harness();
    await send(h, "plain");
    h.draft.setDraftTimer("C1", 3600);
    await send(h, "timed");
    h.draft.setDraftTimer("C1", null);
    await send(h, "plain again");
    const opts = h.sends.map((s) => s.options as Record<string, unknown>);
    assert.equal("ttlS" in opts[0], false);
    assert.equal(opts[1].ttlS, 3600);
    assert.equal("ttlS" in opts[2], false);
    assert.notEqual(opts[0].mid, opts[1].mid, "one id per entry");
  });

  it("draftTimer is reactive and per channel; out-of-range timers throw", () => {
    const h = harness();
    const seen: (number | null)[] = [];
    const dispose = createRoot((dispose) => {
      createEffect(() => seen.push(h.draft.draftTimer("C1")));
      return dispose;
    });
    h.draft.setDraftTimer("C1", 5);
    h.draft.setDraftTimer("C2", 60);
    h.draft.setDraftTimer("C1", null);
    dispose();
    assert.deepEqual(seen, [null, 5, 5, null]);
    assert.equal(h.draft.draftTimer("C2"), 60);
    for (const bad of [0, 4, 3601, 1.5, Number.NaN]) {
      assert.throws(() => h.draft.setDraftTimer("C1", bad), RangeError);
    }
    assert.equal(h.draft.draftTimer("C1"), null, "a bad timer changes nothing");
  });
});

// ---- the timer on the entry --------------------------------------------------------

describe("timer on the entry", () => {
  it("stays on the entry when the composer's timer changes, and every retry sends it", async () => {
    const h = harness();
    h.draft.setDraftTimer("C1", 60);
    h.failNext(new Error("network"), new Error("network"));
    await send(h, "hello");
    h.draft.setDraftTimer("C1", null);
    await retry(h);
    h.draft.setDraftTimer("C1", 5);
    await retry(h);
    const ttls = h.sends.map((s) => (s.options as { ttlS?: number }).ttlS);
    assert.deepEqual(ttls, [60, 60, 60]);
  });

  it("the split first send keeps the timer on both halves, each with its own id", async () => {
    const h = harness({ split: true });
    h.draft.setDraftTimer("C1", 30);
    await send(h, "hello", true);
    assert.equal(h.sends.length, 2, "text, then files");
    const [text, files] = h.sends.map(
      (s) => s.options as { mid: string; ttlS?: number },
    );
    assert.equal(text.ttlS, 30);
    assert.equal(files.ttlS, 30);
    assert.ok(isMid(text.mid) && isMid(files.mid));
    assert.notEqual(text.mid, files.mid);
    assert.equal(h.entries().length, 0);
  });

  it("a split text half that failed keeps its id for a text-only retry", async () => {
    const h = harness({ split: true });
    h.draft.setDraftTimer("C1", 30);
    h.failNext(new Error("network"));
    await send(h, "hello", true);
    const [row] = h.entries();
    assert.equal(row.ttlS, 30);
    assert.equal(row.midFiles, 0);
    await retry(h);
    const [first, again] = h.sends.map((s) => s.options as { mid: string });
    assert.equal(again.mid, first.mid, "text only both times: same id");
  });
});

// ---- prepared files ------------------------------------------------------------------

describe("prepared encrypted files", () => {
  it("a retry reuses the prepared ids under the same mid", async () => {
    const h = harness();
    h.failNext(new Error("network"));
    await send(h, "photo", true);
    await retry(h);
    assert.equal(h.prepares.length, 1, "prepared once");
    const [a, b] = h.sends;
    assert.deepEqual(a.data.e2eeAttachments, ["att-1"]);
    assert.deepEqual(b.data.e2eeAttachments, ["att-1"]);
    assert.equal(
      (b.options as { mid: string }).mid,
      (a.options as { mid: string }).mid,
    );
  });

  it("files lost to a reload: the retry takes a new mid, keeps the timer", async () => {
    const first = harness();
    first.draft.setDraftTimer("C1", 300);
    first.failNext(new Error("network"));
    await send(first, "photo", true);
    const [entry] = first.entries();
    assert.equal(entry.midFiles, 1);

    const second = harness({ stored: first.persisted() });
    await retry(second);
    const options = second.sends[0].options as { mid: string; ttlS?: number };
    assert.ok(isMid(options.mid));
    assert.notEqual(options.mid, entry.mid, "a new id for other files");
    assert.equal(options.ttlS, 300, "never untimed");
    assert.equal(second.sends[0].data.e2eeAttachments, undefined);
  });

  it("text that went out alone and now has files takes a new mid", async () => {
    // A split text half failed (its id went out text only); the retry is
    // not split and carries the files
    const h = harness({ split: true });
    h.failNext(new Error("network"));
    await send(h, "photo", true);
    h.client.e2ee.willSplitFirstSend = async () => false;
    await retry(h);
    const [first, again] = h.sends;
    assert.deepEqual(again.data.e2eeAttachments, ["att-1"]);
    assert.notEqual(
      (again.options as { mid: string }).mid,
      (first.options as { mid: string }).mid,
    );
  });
});

// ---- expiry -------------------------------------------------------------------------------

describe("timed entries that ran out", () => {
  it("a retry after the timer ran out is dropped with a failure, not sent", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const h = harness();
    h.draft.setDraftTimer("C1", 5);
    h.failNext(new Error("network"));
    await send(h, "secret");
    mock.timers.tick(5_000);

    const error = await retry(h);
    assert.equal(h.sends.length, 1, "nothing sent again");
    assert.ok(error instanceof DraftNotRetryableError);
    assert.equal((error as { reason: string }).reason, "expired");
    const [row] = h.entries();
    assert.equal(row.status, "failed");
    assert.equal(row.dropped, "expired");
    assert.equal(row.error, TIMED_DRAFT_EXPIRED_SEND_ERROR);
    assert.equal(row.content, "", "the message is gone");
    assert.equal(row.mid, undefined);
    assert.equal(row.ttlS, undefined);
  });

  it("one second earlier it is still sent", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const h = harness();
    h.draft.setDraftTimer("C1", 5);
    h.failNext(new Error("network"));
    await send(h, "secret");
    mock.timers.tick(4_000);
    assert.equal(await retry(h), undefined);
    assert.equal(h.sends.length, 2);
  });

  it("a failed entry is dropped when its timer runs out, without a retry", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const h = harness();
    h.draft.setDraftTimer("C1", 30);
    h.failNext(new Error("network"));
    await send(h, "secret");
    assert.equal(h.entries()[0].content, "secret");
    mock.timers.tick(30_100);
    assert.equal(h.entries()[0].dropped, "expired");
    assert.equal(h.entries()[0].content, "");
  });

  it("a reload drops a timed entry that ran out, or whose timer is unreadable", () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const entry = (over: Record<string, unknown>) => ({
      idempotencyKey: "k" + Object.keys(over).join(""),
      status: "failed",
      content: "secret",
      mid: "01JDEPH0000000000000000000",
      ...over,
    });
    const h = harness({
      stored: {
        drafts: {},
        outbox: {
          C1: [
            entry({ ttlS: 5, createdAt: 1_000_000 - 5_000 }),
            entry({ ttlS: 5 }),
            entry({ ttlS: "5", createdAt: 1_000_000 }),
            entry({ ttlS: null, createdAt: 1_000_000 }),
            entry({ ttlS: 99_999, createdAt: 1_000_000 }),
            entry({ ttlS: 60, createdAt: 1_000_000 - 1_000 }),
          ],
        },
      },
    });
    const rows = h.entries();
    assert.deepEqual(
      rows.map((row) => row.dropped ?? "kept"),
      ["expired", "expired", "expired", "expired", "expired", "kept"],
    );
    for (const row of rows.slice(0, 5)) {
      assert.equal(row.content, "");
      assert.equal(row.error, TIMED_DRAFT_EXPIRED_SEND_ERROR);
    }
    assert.equal(rows[5].ttlS, 60);
  });
});

// ---- refusals -----------------------------------------------------------------------------

describe("refusals for good", () => {
  for (const reason of [
    "shell_lacks",
    "peer_lacks",
    "not_encrypted_dm",
    "invalid_options",
    "rejected",
  ]) {
    it(`${reason}: kept failed, not sent again, still so after a reload`, async () => {
      const h = harness();
      h.draft.setDraftTimer("C1", 60);
      h.failNext(new Refused(reason));
      await send(h, "hello");
      const [row] = h.entries();
      assert.equal(row.status, "failed");
      assert.equal(row.permanent, true);
      assert.equal(row.content, "hello", "the text stays to copy");
      // Stored by reason, never as the bridge's English (fe_fix item 6)
      assert.equal(row.error, `E2EESendRefused:${reason}`);

      const error = await retry(h);
      assert.equal(h.sends.length, 1, "not sent again");
      assert.equal((error as { reason?: string }).reason, "permanent");

      const reloaded = harness({ stored: h.persisted() });
      assert.equal(reloaded.entries()[0].permanent, true);
      assert.equal(reloaded.entries()[0].status, "failed");
      await retry(reloaded);
      assert.equal(reloaded.sends.length, 0);
    });
  }

  it("mid_deleted and mid_expired drop the message", async () => {
    for (const [reason, why, copy] of [
      ["mid_deleted", "deleted", DRAFT_DELETED_SEND_ERROR],
      ["mid_expired", "expired", TIMED_DRAFT_EXPIRED_SEND_ERROR],
    ]) {
      const h = harness();
      h.draft.setDraftTimer("C1", 60);
      h.failNext(new Refused(reason));
      await send(h, "hello");
      const [row] = h.entries();
      assert.equal(row.dropped, why);
      assert.equal(row.content, "");
      assert.equal(row.error, copy);
      await retry(h);
      assert.equal(h.sends.length, 1);
    }
  });

  it("the bridge's refusal has the shape the outbox reads it by", () => {
    // Draft reads `E2EESendRefusedError` by shape (importing it would
    // cycle): name "E2EESendError", kind "refused", reason, permanent
    const bridge = readFileSync(
      fileURLToPath(new URL("../../client/e2ee.ts", import.meta.url)),
      "utf8",
    );
    const at = bridge.indexOf(
      "export class E2EESendRefusedError extends E2EESendError {",
    );
    assert.ok(at >= 0, "the class is there");
    const body = bridge.slice(at, bridge.indexOf("\n}\n", at));
    assert.match(body, /readonly reason: SendRefusal;/);
    assert.match(body, /readonly permanent: boolean;/);
    assert.match(body, /"refused",\s*\);/);
    assert.match(body, /this\.reason = reason;/);
    assert.match(body, /this\.permanent = reason !== "shell_unknown";/);
    const base = bridge.slice(
      bridge.indexOf("export class E2EESendError extends Error {"),
    );
    assert.match(base, /^[^}]*public readonly kind:/);
    assert.match(base, /this\.name = "E2EESendError";/);
  });

  it("shell_unknown is not for good: a retry sends it, same id and timer", async () => {
    const h = harness();
    h.draft.setDraftTimer("C1", 60);
    h.failNext(new Refused("shell_unknown"));
    await send(h, "hello");
    assert.notEqual(h.entries()[0].permanent, true);
    await retry(h);
    assert.equal(h.sends.length, 2);
    assert.deepEqual(h.sends[1].options, h.sends[0].options);
  });
});

// ---- plain chats (Slice 2: the server's timer) -----------------------------------------------

describe("plain-chat disappearing timer", () => {
  // Re-pinned (Slice 2, items 2 and 3): "the outbox never deletes a sent
  // message, encrypted or plain" left a plain one to the composer's tab
  // scheduler. The scheduler is gone; the server deletes a plain timed
  // message. So: a send the server took is never deleted here, an
  // encrypted one is never even checked, and the only delete is of a send
  // the server did not take (the specs below).
  it("a timed send the server took, or one that went encrypted, is never deleted here", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    for (const encrypted of [false, true]) {
      const h = harness({ encrypted, prepareFiles: false });
      h.draft.setDraftTimer("C1", 5);
      await send(h, "timed");
      mock.timers.tick(60_000);
      assert.equal(h.sends.length, 1);
      assert.deepEqual(h.deletes, [], `encrypted: ${encrypted}`);
      assert.equal(h.entries().length, 0, "purged on success");
    }
  });

  it("the scheduler is gone; Draft's one delete is the fail-closed one", () => {
    // Re-pinned (Slice 2, item 3): this pinned the composer's scheduler
    // (`armPlainDisappear`, its messageCreate listener and its timer) as
    // still there. It is deleted, with its lines in disappearTimer.ts.
    // Known-bad control: DRAFT_EPH_COMPOSITION names a copy that has it
    const composer = readFileSync(
      process.env.DRAFT_EPH_COMPOSITION ??
        fileURLToPath(
          new URL(
            "../../../src/interface/channels/text/Composition.tsx",
            import.meta.url,
          ),
        ),
      "utf8",
    );
    for (const gone of [
      "armPlainDisappear",
      "disarmTimer",
      "timerClient",
      "Schedule disappearing message deletion",
    ]) {
      assert.equal(composer.includes(gone), false, `still there: ${gone}`);
    }
    // The composer's one messageCreate listener left is the bot
    // interaction response's (add and remove), never a timer's: every
    // mention of the event is one of those two, an inline listener included
    assert.equal(composer.split('"messageCreate"').length - 1, 2);
    assert.equal(
      composer.split('"messageCreate", onInteractionResponse').length - 1,
      2,
    );
    const helper = readFileSync(
      fileURLToPath(
        new URL(
          "../../../src/interface/channels/text/disappearTimer.ts",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    for (const gone of ["armPlainDisappear", "PLAIN_DISAPPEAR_LISTEN_MS"]) {
      assert.equal(helper.includes(gone), false, `still there: ${gone}`);
    }

    // Draft listens to nothing and deletes once: inside `enforceSentTimer`,
    // after the encrypted and the honored cases returned
    const draftSource = readFileSync(fileURLToPath(UNDER_TEST), "utf8");
    assert.equal(draftSource.includes("messageCreate"), false);
    assert.equal((draftSource.match(/\.delete\(\)/g) ?? []).length, 1);
    const fn = draftSource.slice(
      draftSource.indexOf("export async function enforceSentTimer("),
    );
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    const del = body.indexOf("await sent.delete();");
    assert.ok(del > 0, "the delete is in enforceSentTimer");
    for (const guard of [
      'if (typeof ttlS !== "number") return;',
      "bridge?.isEncryptedMessage(sent.id) ||",
      "bridge?.wasEncryptedMessage?.(sent.id)",
      "if (at instanceof Date && Number.isFinite(at.getTime())) return;",
    ]) {
      const at = body.indexOf(guard);
      assert.ok(at > 0 && at < del, `guard before the delete: ${guard}`);
    }
  });

  it("a plain DM's timed entry carries the server's timer; retries and a reload keep it", async () => {
    const first = harness({ encrypted: false });
    first.draft.setDraftTimer("C1", 60);
    first.failNext(new Error("network"));
    await send(first, "hello");
    first.draft.setDraftTimer("C1", null);
    first.failNext(new Error("network"));
    await retry(first);
    const second = harness({ encrypted: false, stored: first.persisted() });
    await retry(second);
    const sent = [...first.sends, ...second.sends];
    assert.equal(sent.length, 3);
    for (const s of sent) {
      assert.deepEqual(s.data.ephemeral, { ttl_s: 60 });
      assert.equal((s.options as { ttlS?: number }).ttlS, 60, "and the core's");
    }
    assert.equal(second.entries().length, 0, "taken by the server, purged");
    assert.deepEqual(second.deletes, []);
  });

  it("an untimed send carries no `ephemeral` key at all", async () => {
    const h = harness({ encrypted: false });
    await send(h, "plain");
    assert.equal("ephemeral" in h.sends[0].data, false);
  });

  it("a plain timed send that came back without the server's timer is deleted at once and fails for good", async () => {
    const h = harness({ encrypted: false, honor: false });
    h.draft.setDraftTimer("C1", 30);
    h.draft.setDraft("C1", { content: "secret" });
    let thrown: unknown;
    await h.draft.sendDraft(h.client, h.channel).catch((error: unknown) => {
      thrown = error;
    });
    assert.deepEqual(h.deletes, ["msg-1"], "deleted through the server");
    // It reaches the composer, which says so in its words
    assert.ok(thrown instanceof TimerNotHonoredError);
    assert.equal((thrown as { deleted: boolean }).deleted, true);
    const [row] = h.entries();
    assert.equal(row.status, "failed");
    assert.equal(row.permanent, true);
    assert.equal(row.error, TIMER_NOT_HONORED_SEND_ERROR);
    assert.equal(row.content, "secret", "the text stays to copy");
    assert.equal(row.ttlS, 30, "and still runs out with its timer");
    // The same server would do the same again: Retry sends nothing
    const error = await retry(h);
    assert.equal(h.sends.length, 1);
    assert.equal((error as { reason?: string }).reason, "permanent");
  });

  it("the split first send: a text half sent without the timer is deleted, and the files never go", async () => {
    const h = harness({ split: true, encrypted: false, honor: false });
    h.draft.setDraftTimer("C1", 30);
    await send(h, "hello", true);
    assert.equal(h.sends.length, 1, "text only");
    assert.deepEqual(h.sends[0].data.ephemeral, { ttl_s: 30 });
    assert.deepEqual(h.deletes, ["msg-1"]);
    const [row] = h.entries();
    assert.equal(row.permanent, true);
    assert.equal(row.error, TIMER_NOT_HONORED_SEND_ERROR);
    assert.equal(row.files?.length, 1, "the files stay on the failed row");
  });

  it("enforceSentTimer: three tries, then says it could not delete; never for an encrypted id", async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    let tries = 0;
    const failing = {
      id: "m1",
      ephemeralExpiresAt: undefined,
      delete: async () => {
        tries++;
        throw new Error("network");
      },
    };
    const plainClient = { e2ee: undefined };
    await assert.rejects(
      enforceSentTimer(plainClient, failing, 5, wait),
      (error: { name: string; deleted: boolean }) =>
        error.name === "TimerNotHonoredError" && error.deleted === false,
    );
    assert.equal(tries, 3);
    assert.deepEqual(waits, [1_000, 3_000]);

    // Not checked at all: untimed, taken by the server, or ever encrypted
    // (trust goes with a core removal; `wasEncryptedMessage` keeps it)
    let deleted = 0;
    const row = (extra: Record<string, unknown> = {}) => ({
      id: "m2",
      delete: async () => void deleted++,
      ...extra,
    });
    await enforceSentTimer(plainClient, row(), undefined, wait);
    await enforceSentTimer(plainClient, row(), null, wait);
    await enforceSentTimer(
      plainClient,
      row({ ephemeralExpiresAt: new Date(2_000_000_000_000) }),
      5,
      wait,
    );
    await enforceSentTimer(
      { e2ee: { isEncryptedMessage: () => true } },
      row(),
      5,
      wait,
    );
    await enforceSentTimer(
      {
        e2ee: {
          isEncryptedMessage: () => false,
          wasEncryptedMessage: () => true,
        },
      },
      row(),
      5,
      wait,
    );
    assert.equal(deleted, 0);
    // An unusable date is no deletion time
    await assert.rejects(
      enforceSentTimer(
        plainClient,
        row({ ephemeralExpiresAt: new Date(Number.NaN) }),
        5,
        wait,
      ),
    );
    assert.equal(deleted, 1);
  });

  it("a timed entry for a conversation that is not a 1:1 DM is refused before anything is sent", async () => {
    for (const type of ["Group", "TextChannel", "SavedMessages"]) {
      const h = harness({ encrypted: false });
      h.channel.type = type;
      h.draft.setDraftTimer("C1", 60);
      h.draft.setDraft("C1", { content: "hello" });
      let thrown: { name?: string; kind?: string; reason?: string } = {};
      await h.draft.sendDraft(h.client, h.channel).catch((error: unknown) => {
        thrown = error as typeof thrown;
      });
      assert.equal(h.sends.length, 0, type);
      assert.equal(thrown.name, "E2EESendError", type);
      assert.equal(thrown.kind, "refused", type);
      assert.equal(thrown.reason, "not_encrypted_dm", type);
      assert.equal(
        h.draft.getDraft("C1").content,
        "hello",
        "back in the composer",
      );
      // An untimed send there goes as always
      h.draft.setDraftTimer("C1", null);
      await send(h, "untimed");
      assert.equal(h.sends.length, 1, type);
      assert.equal("ephemeral" in h.sends[0].data, false, type);
    }
  });
});

// ---- the session ------------------------------------------------------------------------------

describe("signing out (fe_fix item 10)", () => {
  it("forgets every picked timer and every prepared file", async () => {
    const h = harness();
    h.draft.setDraftTimer("C1", 60);
    h.draft.setDraftTimer("C2", 5);
    h.failNext(new Error("network"));
    await send(h, "photo", true);
    assert.equal(h.prepares.length, 1);

    const seen: (number | null)[] = [];
    const dispose = createRoot((dispose) => {
      createEffect(() => seen.push(h.draft.draftTimer("C1")));
      return dispose;
    });
    h.draft.forgetSession();
    dispose();
    assert.equal(h.draft.draftTimer("C1"), null);
    assert.equal(h.draft.draftTimer("C2"), null);
    assert.deepEqual(seen, [60, null], "readers see it go");

    // The next send takes no timer; a retry prepares its files again
    // under a new id (none were kept)
    await retry(h);
    assert.equal(h.prepares.length, 2, "prepared again, nothing reused");
    const [first, again] = h.sends.map(
      (s) => s.options as { mid: string; ttlS?: number },
    );
    assert.notEqual(again.mid, first.mid);
    await send(h, "fresh");
    const fresh = h.sends.at(-1)!.options as Record<string, unknown>;
    assert.equal("ttlS" in fresh, false, "no timer the next account picked");
  });

  it("the worker forgets it when the session ends", () => {
    const worker = readFileSync(
      fileURLToPath(
        new URL("../../client/NotificationsWorker.tsx", import.meta.url),
      ),
      "utf8",
    );
    assert.ok(
      worker.includes(
        "onCleanup(lifecycle.onSignOut(() => state.draft.forgetSession()));",
      ),
    );
  });
});
