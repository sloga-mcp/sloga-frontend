/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/Draft.largeUpload.test.ts
 *
 * Declared test count: 30 (the runner also exits 0 when it finds no tests,
 * so read the count from its summary).
 *
 * Large encrypted files in the outbox of `./Draft.ts` (files above
 * `LEGACY_ONE_SHOT`, which the bridge streams into the engine and uploads
 * natively):
 * - the entry exists while they upload, shows as uploading and is never
 *   sent before every one of them is up; a retry of it does nothing;
 * - a timed entry's timer does not run during the upload, and runs from
 *   when the files are up;
 * - a paused upload (`E2EEUploadPausedError`) leaves the entry paused with
 *   its reason, never failed; any other failure fails it;
 * - each large file's local id is kept on the entry from the moment the
 *   engine gives it, and a retry or Resume uploads it under that id (no
 *   second stream);
 * - the outbox persists the channel, key and ids only (no bytes, names or
 *   tokens); after a reload the entry is paused, and Resume uploads by id
 *   alone and sends with those ids, never preparing and never sending the
 *   text without its files; an id the engine no longer has fails it for
 *   good;
 * - Cancel stops the upload natively and pauses the entry; Discard drops
 *   each file natively, then the entry;
 * - Cancel or Discard while a file streams in aborts the bridge's signal:
 *   no upload starts; a cancelled entry with nothing in the engine fails
 *   (Retry sends it again), one with an id is paused; an id reported after
 *   a Discard is dropped;
 * - one large upload at a time across the store;
 * - a conversation that is not encrypted sends the file the plain way, as
 *   before; a resumed one never does. One known to be unencrypted (its
 *   send mode, or a device not opted in) never takes the large route; one
 *   not known on an opted-in device does;
 * - a timed message waiting on its large files keeps its text no longer
 *   than the engine keeps them (a day from when it was queued), nor once
 *   the engine no longer lists one of them after a reload: it is removed
 *   (a failed row says so) and the engine drops its files. Untimed ones
 *   are kept as before.
 *
 * `./Draft.ts` is loaded through the `module.registerHooks` substitution
 * `./draftUpload.test.ts` documents. Every import of the module under test
 * is substituted (relative ones by re-exporting the real modules), so the
 * copy under test may live anywhere.
 *
 * Known-bad control: set `DRAFT_LARGE_UNDER_TEST` to an absolute path of a
 * mutant copy of `Draft.ts` and the specs it breaks fail.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it, mock } from "node:test";
import { pathToFileURL } from "node:url";

import { createStore } from "solid-js/store";

import { readE2EESendOptions } from "../../client/e2eeEphemeral.ts";

const UNDER_TEST = process.env.DRAFT_LARGE_UNDER_TEST
  ? pathToFileURL(process.env.DRAFT_LARGE_UNDER_TEST).href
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
  // The plain route's chunked upload, counted
  "./chunkedUpload": `export async function uploadFileChunked() {
    globalThis.__draftLargePlainUploads =
      (globalThis.__draftLargePlainUploads ?? 0) + 1;
    return "autumn-1";
  }`,
  "./draftSendError.ts": real("./draftSendError.ts"),
  "./protectedDraftGuard.ts": real("./protectedDraftGuard.ts"),
  "./sentTextEcho.ts": real("./sentTextEcho.ts"),
  "../../client/dmMarks.ts": real("../../client/dmMarks.ts"),
  "../../client/e2eeEphemeral.ts": real("../../client/e2eeEphemeral.ts"),
  "../../client/encryptedOnlyGuard.ts": real(
    "../../client/encryptedOnlyGuard.ts",
  ),
  "../../client/protectedAttachmentBridge.ts": real(
    "../../client/protectedAttachmentBridge.ts",
  ),
  "../../client/protectedSendError.ts": real(
    "../../client/protectedSendError.ts",
  ),
  "../../client/protectedShield.ts": real("../../client/protectedShield.ts"),
  "../../common/lib/e2eeSizes.ts": real("../../common/lib/e2eeSizes.ts"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `draft-large-test:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("draft-large-test:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("draft-large-test:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

const { Draft, LARGE_UPLOAD_LOST_SEND_ERROR, LARGE_UPLOAD_KEEP_MS } =
  await import(UNDER_TEST);

// ---- fixtures ---------------------------------------------------------------

/** `LEGACY_ONE_SHOT`: files above it take the large route */
const LEGACY_ONE_SHOT = 20_971_520;

/** What the bridge's stop says (`uploadPauseCopy("cancelled")`) */
const CANCELLED = "Upload canceled.";

type Entry = {
  idempotencyKey: string;
  status: string;
  content?: string;
  files?: string[];
  error?: string;
  mid: string;
  ttlS?: number;
  createdAt?: number;
  permanent?: boolean;
  dropped?: string;
  largeLocalIds?: (string | null)[];
  largeUploaded?: true;
  pauseReason?: string;
};

type Sent = {
  channel: string;
  data: Record<string, unknown>;
  key: string;
  options: ReturnType<typeof readE2EESendOptions>;
};

/** What the next preparation does once its files are streamed in */
type Outcome = { pause: string } | { fail: unknown } | "plain";

/** A native local id (a ULID) */
const lid = (n: number) => "01J" + "A".repeat(21) + String(n).padStart(2, "0");

/** A picked file of the given size; only its size and name are read */
const bigFile = (name: string, size = 30_000_000) =>
  ({ name, size, type: "application/octet-stream" }) as unknown as File;

/** Lets every pending promise chain settle */
async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/**
 * Stand in for the plain route's single-request upload (files up to the
 * chunked threshold): every request succeeds with `xhr-<n>`
 * @returns Puts the real one back
 */
function fakeXhr(): () => void {
  const scope = globalThis as { XMLHttpRequest?: unknown };
  const before = scope.XMLHttpRequest;
  let n = 0;
  scope.XMLHttpRequest = class {
    readyState = 0;
    status = 0;
    response: unknown = null;
    responseType = "";
    timeout = 0;
    #on = new Map<string, (() => void)[]>();
    #upload = new Map<string, (() => void)[]>();
    upload = {
      addEventListener: (name: string, fn: () => void) =>
        this.#upload.set(name, [...(this.#upload.get(name) ?? []), fn]),
    };
    addEventListener(name: string, fn: () => void) {
      this.#on.set(name, [...(this.#on.get(name) ?? []), fn]);
    }
    open() {}
    setRequestHeader() {}
    send() {
      queueMicrotask(() => {
        for (const fn of this.#upload.get("load") ?? []) fn();
        this.readyState = 4;
        this.status = 200;
        this.response = { id: `xhr-${++n}` };
        for (const fn of this.#on.get("loadend") ?? []) fn();
      });
    }
  };
  return () => {
    scope.XMLHttpRequest = before;
  };
}

/**
 * A Draft over a real solid store, two channels and a client whose bridge
 * streams large files in (reporting each id), uploads them, and answers
 * the large-upload calls
 */
function harness(
  options: {
    stored?: unknown;
    type?: string;
    pending?: string[];
    /** The bridge's send mode by conversation (DM: `peer-<channel>`) */
    modes?: Record<string, string>;
    /** This device's E2EE status; absent: not read yet */
    status?: { enabled: boolean; published: boolean };
    /** No bridge bound yet (the app binds its client later) */
    unbound?: boolean;
  } = {},
) {
  // Read back by the store that then holds it, as `State.hydrate()` does
  const held: {
    store?: { draft: ReturnType<InstanceType<typeof Draft>["default"]> };
    setStore?: unknown;
  } = {};
  const state = {
    get: (key: "draft") => held.store![key],
    set: (...args: unknown[]) =>
      (held.setStore as (...args: unknown[]) => void)(...args),
    layout: { getSectionState: () => true },
  };
  const draft = new Draft(state as never);
  const initial = options.stored
    ? draft.clean(options.stored as never)
    : draft.default();
  const [store, setStore] = createStore({ draft: initial });
  held.store = store;
  held.setStore = setStore;
  draft.hydrate();

  const log = {
    prepares: [] as {
      items: number;
      largeLocalIds?: (string | undefined)[];
      signal?: AbortSignal;
    }[],
    begins: 0,
    /** Streams abandoned because the signal was aborted */
    streamAborts: 0,
    /** Native uploads started, by local id */
    uploads: [] as string[],
    cancels: [] as string[],
    discards: [] as string[],
    resumes: [] as string[],
  };
  const sends: Sent[] = [];
  const holds: Promise<void>[] = [];
  const streamHolds: { wait: Promise<void>; finishes: boolean }[] = [];
  const outcomes: (Outcome | undefined)[] = [];
  const sendFailures: unknown[] = [];
  const resumeFails = new Set<string>();
  let next = 0;

  const channelOf = (id: string) => ({
    id,
    type: options.type ?? "DirectMessage",
    recipient: { id: `peer-${id}` },
    async sendMessage(data: Record<string, unknown>, key: string) {
      sends.push({
        channel: id,
        data,
        key,
        options: readE2EESendOptions(data),
      });
      const failure = sendFailures.shift();
      if (failure) throw failure;
      return {
        id: `msg-${sends.length}`,
        channelId: id,
        delete: async () => {},
      };
    },
  });
  const channels = new Map([
    ["C1", channelOf("C1")],
    ["C2", channelOf("C2")],
  ]);

  const e2ee = {
    sendModes: {
      get: (conversationId: string) => options.modes?.[conversationId],
    },
    status: { get: () => options.status },
    setProtectedOutboxKeys() {},
    willSplitFirstSend: async () => false,
    isEncryptedMessage: () => true,
    async prepareDraftAttachments(
      _channel: unknown,
      items: { file: File }[],
      opts?: {
        largeLocalIds?: (string | undefined)[];
        onLargeLocalId?: (index: number, localId: string) => void;
        signal?: AbortSignal;
      },
    ) {
      log.prepares.push({
        items: items.length,
        largeLocalIds: opts?.largeLocalIds
          ? [...opts.largeLocalIds]
          : undefined,
        signal: opts?.signal,
      });
      const outcome = outcomes.shift();
      // The conversation is not encrypted: the plain route takes the files
      if (outcome === "plain") return null;

      // The bridge's stop (`#largeCancelled`)
      const stopped = () =>
        Object.assign(new Error(CANCELLED), {
          name: "E2EESendError",
          kind: "delivery_failed",
        });
      const ids: string[] = [];
      for (const [index, { file }] of items.entries()) {
        if (file.size > LEGACY_ONE_SHOT) {
          let id = opts?.largeLocalIds?.[index];
          if (!id) {
            if (opts?.signal?.aborted) throw stopped();
            log.begins++;
            id = lid(++next);
            // Its slices are still going in: the stream is abandoned if the
            // signal is aborted meanwhile, unless it was already finishing
            const stream = streamHolds.shift();
            if (stream) {
              await stream.wait;
              if (opts?.signal?.aborted && !stream.finishes) {
                log.streamAborts++;
                throw stopped();
              }
            }
            opts?.onLargeLocalId?.(index, id);
          }
          // Streamed and reported: stopped now, no upload starts
          if (opts?.signal?.aborted) throw stopped();
          ids.push(id);
        } else {
          ids.push(`small-${++next}`);
        }
      }

      // The upload itself
      log.uploads.push(...ids.filter((id) => !id.startsWith("small-")));
      const hold = holds.shift();
      if (hold) await hold;
      if (outcome && "pause" in outcome) {
        throw Object.assign(new Error("Upload paused"), {
          name: "E2EEUploadPausedError",
          localId: ids[0],
          reason: outcome.pause,
          retryAfterSecs: 0,
        });
      }
      if (outcome && "fail" in outcome) throw outcome.fail;
      return ids;
    },
    async cancelLargeUpload(id: string) {
      log.cancels.push(id);
    },
    async discardLargeUpload(id: string) {
      log.discards.push(id);
    },
    async pendingLargeUploads() {
      return (options.pending ?? []).map((local_id) => ({
        local_id,
        scope: "dm",
        channel_id: null,
        size: 30_000_000,
        parts_done: 0,
      }));
    },
    async resumeLargeUpload(id: string) {
      log.resumes.push(id);
      if (resumeFails.has(id)) {
        throw Object.assign(new Error("gone"), {
          name: "E2EESendError",
          kind: "native",
        });
      }
      return "blob";
    },
  };

  const client = {
    isProtectedChannel: () => false,
    channels: { get: (id: string) => channels.get(id) },
    configuration: { features: { autumn: { url: "https://autumn.test" } } },
    authenticationHeader: ["X-Session-Token", "SECRET-TOKEN"],
    plainWriteGuard: () => {},
    e2ee,
  };
  if (!options.unbound) draft.bindClient(client as never);

  const h = {
    draft,
    client,
    log,
    sends,
    caught: undefined as unknown,
    channel: (id = "C1") => channels.get(id)!,
    entries: (id = "C1"): Entry[] => store.draft.outbox[id] ?? [],
    /** What a reload would read back */
    persisted: () => JSON.parse(JSON.stringify(store.draft)),
    /** The next preparation ends this way once its files are in */
    outcome(...next: (Outcome | undefined)[]) {
      outcomes.push(...next);
    },
    /** The next upload waits until the returned function is called */
    hold(): () => void {
      let release!: () => void;
      holds.push(new Promise<void>((resolve) => (release = resolve)));
      return () => release();
    },
    /**
     * The next new stream waits, mid-file, until the returned function is
     * called; `finishes`: it was already finishing, so it ends with its id
     * even when stopped meanwhile
     */
    holdStream(finishes = false): () => void {
      let release!: () => void;
      streamHolds.push({
        wait: new Promise<void>((resolve) => (release = resolve)),
        finishes,
      });
      return () => release();
    },
    /** The next sends throw these, in order */
    failSends(...errors: unknown[]) {
      sendFailures.push(...errors);
    },
    resumeFails,
  };
  return h;
}

type Harness = ReturnType<typeof harness>;

/**
 * Send the composer's draft with files; what it throws lands in `caught`
 * @returns The send, settled
 */
async function send(
  h: Harness,
  content: string,
  files: File[],
  channelId = "C1",
): Promise<void> {
  h.draft.setDraft(channelId, { content });
  for (const file of files) await h.draft.addFile(channelId, file);
  await h.draft
    .sendDraft(h.client as never, h.channel(channelId) as never)
    .catch((error: unknown) => (h.caught = error));
}

/** A paused entry with one large file per name, from a fresh harness */
async function pausedEntry(content = "video", names = ["a.mp4"]) {
  const h = harness();
  h.outcome({ pause: "network" });
  await send(
    h,
    content,
    names.map((name) => bigFile(name)),
  );
  const [entry] = h.entries();
  assert.equal(entry?.status, "paused");
  return { h, entry };
}

/**
 * The engine's keep window for an unsent large file (`e2ee-core`: the
 * unsent-row prune's 24 h), written out so a wrong constant fails
 */
const DAY = 24 * 60 * 60 * 1000;

/** A paused timed entry ("secret", 30 s timer) with one large file */
async function timedPausedEntry(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  h.draft.setDraftTimer("C1", 30);
  h.outcome({ pause: "network" });
  await send(h, "secret", [bigFile("a.mp4")]);
  const [entry] = h.entries();
  assert.equal(entry?.status, "paused");
  assert.equal(entry.ttlS, 30);
  return { h, entry };
}

/** Whether the text "secret" is anywhere a reload would read back */
const storesSecret = (h: Harness) =>
  JSON.stringify(h.persisted()).includes("secret");

/** The row left in place of a removed timed message */
function assertRemoved(h: Harness, key: string) {
  const row = h.entries().find((e) => e.idempotencyKey === key);
  assert.ok(row, "a row says it was removed");
  assert.equal(row.dropped, "expired");
  assert.equal(row.status, "failed");
  assert.equal(row.content, "");
  assert.equal(row.largeLocalIds, undefined);
  assert.equal(storesSecret(h), false, "its text is not stored");
}

afterEach(() => {
  mock.timers.reset();
  (
    globalThis as { __draftLargePlainUploads?: number }
  ).__draftLargePlainUploads = 0;
});

// ---- uploading ------------------------------------------------------------------

describe("an uploading entry", () => {
  it("is in the outbox at once, is not sent, and a retry of it does nothing, until every large file is up", async () => {
    const h = harness();
    const release = h.hold();
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();

    const [entry] = h.entries();
    assert.equal(entry.status, "uploading");
    assert.deepEqual(entry.largeLocalIds, [lid(1)], "the id from the engine");
    assert.equal(h.sends.length, 0, "not sent while uploading");

    h.draft.retrySend(h.client, h.channel(), entry.idempotencyKey);
    await flush();
    assert.equal(h.log.prepares.length, 1, "a retry does nothing");
    assert.equal(h.sends.length, 0);

    release();
    await done;
    assert.equal(h.sends.length, 1);
    assert.deepEqual(h.sends[0].data.e2eeAttachments, [lid(1)]);
    assert.equal((h.sends[0].options as { mid: string }).mid, entry.mid);
    assert.equal(h.entries().length, 0, "purged once sent");
  });

  it("a timed one: its timer does not run while it uploads, and runs from when its files are up", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const h = harness();
    h.draft.setDraftTimer("C1", 5);
    const release = h.hold();
    h.failSends(new Error("network"), new Error("network"));
    const done = send(h, "secret", [bigFile("a.mp4")]);
    await flush();

    mock.timers.tick(60_000);
    // Another timed message of the chat fails: its failure checks every
    // entry of the chat for a timer run out
    h.draft.setDraft("C1", { content: "other" });
    await h.draft.sendDraft(h.client, h.channel()).catch(() => {});
    await flush();
    const uploading = h.entries().find((e) => e.content === "secret");
    assert.ok(uploading);
    assert.equal(uploading.status, "uploading", "not dropped while uploading");
    assert.equal(uploading.dropped, undefined);

    release();
    await done;
    const failed = h.entries().find((e) => e.mid === uploading.mid);
    assert.ok(failed);
    assert.equal(failed.status, "failed", "its send failed");
    assert.equal(failed.dropped, undefined, "kept once its files are up");
    assert.equal(failed.createdAt, 1_060_000, "the timer starts then");

    const row = () =>
      h.entries().find((e) => e.idempotencyKey === failed.idempotencyKey);
    mock.timers.tick(4_000);
    await flush();
    assert.equal(row()?.dropped, undefined);
    mock.timers.tick(2_000);
    await flush();
    assert.equal(row()?.dropped, "expired", "armed once the files were up");
  });
});

// ---- paused or failed ------------------------------------------------------------

describe("a stopped upload", () => {
  it("paused: the entry is paused with its reason, never failed, and nothing is thrown", async () => {
    const { h, entry } = await pausedEntry();
    assert.equal(h.caught, undefined, "a pause is not an error");
    assert.equal(entry.pauseReason, "network");
    assert.equal(entry.error, undefined);
    assert.equal(entry.permanent, undefined);
    assert.deepEqual(entry.largeLocalIds, [lid(1)]);
    assert.ok(entry.files?.length, "its files are kept for Resume");
    assert.equal(h.sends.length, 0);
  });

  it("failed: any other failure fails the entry, which keeps its ids", async () => {
    const { h, entry } = await pausedEntry();
    const refused = Object.assign(new Error("The server refused this file"), {
      name: "E2EESendError",
      kind: "native",
    });
    h.outcome({ fail: refused });
    let caught: unknown;
    await h.draft.resumeUpload(entry.mid).catch((e: unknown) => (caught = e));
    assert.equal(caught, refused);
    const [after] = h.entries();
    assert.equal(after.status, "failed");
    assert.ok(after.error);
    assert.deepEqual(after.largeLocalIds, [lid(1)]);
    assert.equal(h.sends.length, 0);
  });
});

// ---- ids reused --------------------------------------------------------------------

describe("Resume in the same session", () => {
  it("uploads each large file under the id it has: no second stream, same mid", async () => {
    const { h, entry } = await pausedEntry("video", ["a.mp4", "b.mp4"]);
    assert.equal(h.log.begins, 2);
    await h.draft.resumeUpload(entry.mid);
    assert.equal(h.log.begins, 2, "streamed in once");
    assert.deepEqual(h.log.prepares[1].largeLocalIds, [lid(1), lid(2)]);
    assert.equal(h.sends.length, 1);
    assert.deepEqual(h.sends[0].data.e2eeAttachments, [lid(1), lid(2)]);
    assert.equal((h.sends[0].options as { mid: string }).mid, entry.mid);
    assert.equal(h.entries().length, 0);
  });
});

// ---- persistence ----------------------------------------------------------------------

describe("persistence", () => {
  it("keeps the channel, key and ids only, and a reload shows the entry paused", async () => {
    const { h, entry } = await pausedEntry("video", [
      "holiday-name.mp4",
      "b.mp4",
    ]);
    const saved = h.persisted();
    const text = JSON.stringify(saved);
    for (const leak of ["holiday-name", "SECRET-TOKEN", "30000000", "size"]) {
      assert.equal(text.includes(leak), false, `nothing of ${leak} stored`);
    }

    const reloaded = harness({ stored: saved });
    const [restored] = reloaded.entries();
    assert.equal(restored.idempotencyKey, entry.idempotencyKey);
    assert.equal(restored.status, "paused");
    assert.deepEqual(restored.largeLocalIds, [lid(1), lid(2)]);
    assert.equal(restored.mid, entry.mid);
    assert.equal(restored.content, "video");
    assert.equal(restored.files, undefined, "no files after a reload");
    assert.equal(restored.pauseReason, undefined);
    assert.equal(restored.error, undefined);
  });

  it("a file without its id when the page went away: failed for good, never sent", async () => {
    const { h } = await pausedEntry();
    const saved = h.persisted();
    saved.outbox.C1[0].largeLocalIds = [lid(1), null];
    saved.outbox.C1[0].status = "uploading";
    const reloaded = harness({ stored: saved });
    const [restored] = reloaded.entries();
    assert.equal(restored.status, "failed");
    assert.equal(restored.permanent, true);
    assert.equal(restored.error, LARGE_UPLOAD_LOST_SEND_ERROR);
    reloaded.draft.retrySend(
      reloaded.client,
      reloaded.channel(),
      restored.idempotencyKey,
    );
    await flush();
    assert.equal(reloaded.sends.length, 0);
    assert.equal(reloaded.log.prepares.length, 0);
  });
});

// ---- resume after a reload ---------------------------------------------------------------

describe("Resume after a reload", () => {
  it("uploads by id alone, never prepares, and sends the files with their ids under the same mid", async () => {
    // Files only: there is no text that could go out alone
    const { h, entry } = await pausedEntry("");
    const reloaded = harness({ stored: h.persisted(), pending: [lid(1)] });
    await reloaded.draft.resumeUpload(entry.mid);

    assert.equal(reloaded.log.prepares.length, 0, "never prepares");
    assert.deepEqual(reloaded.log.resumes, [lid(1)]);
    assert.equal(reloaded.sends.length, 1);
    const [sent] = reloaded.sends;
    assert.deepEqual(sent.data.e2eeAttachments, [lid(1)]);
    assert.equal((sent.options as { mid: string }).mid, entry.mid);
    assert.equal(reloaded.entries().length, 0);
  });

  it("an id the engine no longer has: failed for good, the text never goes alone", async () => {
    const { h, entry } = await pausedEntry("caption");
    const reloaded = harness({ stored: h.persisted(), pending: [] });
    reloaded.resumeFails.add(lid(1));
    let caught: unknown;
    await reloaded.draft
      .resumeUpload(entry.mid)
      .catch((e: unknown) => (caught = e));

    assert.equal((caught as { name?: string })?.name, "LargeUploadResumeError");
    assert.equal(reloaded.sends.length, 0, "nothing sent");
    assert.equal(reloaded.log.prepares.length, 0);
    const [failed] = reloaded.entries();
    assert.equal(failed.status, "failed");
    assert.equal(failed.permanent, true);
    assert.equal(failed.error, LARGE_UPLOAD_LOST_SEND_ERROR);

    reloaded.draft.retrySend(
      reloaded.client,
      reloaded.channel(),
      failed.idempotencyKey,
    );
    await flush();
    assert.equal(reloaded.sends.length, 0, "a retry sends nothing either");
  });
});

// ---- cancel and discard -------------------------------------------------------------------

describe("Cancel and Discard", () => {
  it("Cancel stops the upload natively and pauses the entry; an upload that ends anyway sends nothing", async () => {
    const h = harness();
    const release = h.hold();
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    await h.draft.cancelUpload(entry.mid);
    assert.deepEqual(h.log.cancels, [lid(1)]);
    assert.equal(h.entries()[0].status, "paused");
    assert.equal(h.entries()[0].pauseReason, "cancelled");

    release();
    await done;
    assert.equal(h.sends.length, 0, "not sent after Cancel");
    assert.equal(h.entries()[0].status, "paused");

    await h.draft.resumeUpload(entry.mid);
    assert.equal(h.log.begins, 1);
    assert.equal(h.sends.length, 1);
  });

  it("Discard drops every large file natively, then the entry and its files", async () => {
    const { h, entry } = await pausedEntry("video", ["a.mp4", "b.mp4"]);
    const files = [...(entry.files ?? [])];
    await h.draft.discardUpload(entry.mid);
    assert.deepEqual(h.log.discards, [lid(1), lid(2)]);
    assert.equal(h.entries().length, 0);
    for (const id of files) assert.equal(h.draft.getFile(id), undefined);
    assert.equal(h.sends.length, 0);
  });

  it("Discard while uploading: the file is dropped and nothing is sent", async () => {
    const h = harness();
    const release = h.hold();
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    await h.draft.discardUpload(entry.mid);
    assert.deepEqual(h.log.discards, [lid(1)]);
    assert.equal(h.entries().length, 0);

    release();
    await done;
    assert.equal(h.sends.length, 0);
    assert.equal(h.entries().length, 0, "not put back");
  });

  it("Cancel while a file streams in: streaming stops, no upload starts, and with nothing in the engine the entry fails, for Retry to send again", async () => {
    const h = harness();
    const go = h.holdStream();
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    assert.equal(entry.status, "uploading");
    assert.deepEqual(entry.largeLocalIds, [null], "no id yet");
    assert.ok(h.log.prepares[0].signal, "preparation gets a signal");

    await h.draft.cancelUpload(entry.mid);
    assert.equal(h.log.prepares[0].signal?.aborted, true, "stopped at once");
    go();
    await done;

    assert.equal(h.log.streamAborts, 1, "the stream is abandoned");
    assert.deepEqual(h.log.uploads, [], "no upload started");
    assert.equal(h.sends.length, 0, "nothing sent");
    assert.equal(h.caught, undefined);
    const [after] = h.entries();
    assert.equal(after.status, "failed", "nothing to resume");
    assert.equal(after.pauseReason, undefined);
    assert.equal(after.permanent, undefined);
    assert.equal(after.error, CANCELLED);

    h.draft.retrySend(h.client, h.channel(), after.idempotencyKey);
    await flush();
    assert.equal(h.log.begins, 2, "streamed again");
    assert.deepEqual(h.log.uploads, [lid(2)]);
    assert.equal(h.sends.length, 1);
    assert.deepEqual(h.sends[0].data.e2eeAttachments, [lid(2)]);
    assert.equal(h.entries().length, 0);
  });

  it("Cancel as a file's stream finishes: its id is kept, no upload starts, and the entry is paused to resume under it", async () => {
    const h = harness();
    const go = h.holdStream(true);
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    await h.draft.cancelUpload(entry.mid);
    go();
    await done;

    assert.deepEqual(h.log.uploads, [], "no upload started");
    assert.equal(h.sends.length, 0);
    const [after] = h.entries();
    assert.equal(after.status, "paused");
    assert.equal(after.pauseReason, "cancelled");
    assert.deepEqual(after.largeLocalIds, [lid(1)]);

    await h.draft.resumeUpload(entry.mid);
    assert.equal(h.log.begins, 1, "not streamed again");
    assert.deepEqual(h.log.uploads, [lid(1)]);
    assert.equal(h.sends.length, 1);
  });

  it("Discard while a file streams in: streaming stops, no upload starts, the entry goes", async () => {
    const h = harness();
    const go = h.holdStream();
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    await h.draft.discardUpload(entry.mid);
    assert.equal(h.log.prepares[0].signal?.aborted, true, "stopped at once");
    assert.equal(h.entries().length, 0, "the entry goes at once");
    go();
    await done;
    await flush();

    assert.equal(h.log.streamAborts, 1, "the stream is abandoned");
    assert.deepEqual(h.log.uploads, []);
    assert.deepEqual(h.log.discards, [], "nothing in the engine");
    assert.equal(h.sends.length, 0);
    assert.equal(h.entries().length, 0, "not put back");
    assert.equal(h.caught, undefined);
  });

  it("Discard as a file's stream finishes: the id reported after it is dropped, no upload starts", async () => {
    const h = harness();
    const go = h.holdStream(true);
    const done = send(h, "video", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    await h.draft.discardUpload(entry.mid);
    go();
    await done;
    await flush();

    assert.deepEqual(h.log.discards, [lid(1)], "dropped as it came");
    assert.deepEqual(h.log.uploads, [], "no upload started");
    assert.equal(h.sends.length, 0);
    assert.equal(h.entries().length, 0, "not put back");
    assert.equal(h.caught, undefined);
  });
});

// ---- one at a time ---------------------------------------------------------------------------

describe("concurrency", () => {
  it("one large upload at a time across the store; the next waits as uploading", async () => {
    const h = harness();
    const release = h.hold();
    const first = send(h, "a", [bigFile("a.mp4")], "C1");
    await flush();
    const second = send(h, "b", [bigFile("b.mp4")], "C2");
    await flush();

    assert.equal(h.log.prepares.length, 1, "the second waits");
    assert.equal(h.entries("C2")[0]?.status, "uploading");
    assert.equal(h.sends.length, 0);

    release();
    await first;
    await second;
    assert.equal(h.log.prepares.length, 2);
    assert.deepEqual(
      h.sends.map((s) => s.channel),
      ["C1", "C2"],
    );
  });
});

// ---- plain route ---------------------------------------------------------------------------------

describe("the plain route", () => {
  it("a DM known to be unencrypted: a 50 MB file goes the plain way at once, not behind another chat's large upload", async () => {
    const h = harness({
      modes: { "peer-C2": "plaintext" },
      status: { enabled: true, published: true },
    });
    const release = h.hold();
    const first = send(h, "a", [bigFile("a.mp4")], "C1");
    await flush();
    assert.equal(h.entries("C1")[0]?.status, "uploading");

    h.outcome("plain");
    const restore = fakeXhr();
    try {
      const second = send(h, "b", [bigFile("b.bin", 50_000_000)], "C2");
      await flush();
      assert.equal(h.log.prepares.length, 2, "not behind the other upload");
      assert.equal(h.log.prepares[1].largeLocalIds, undefined, "plain call");
      assert.equal(h.log.prepares[1].signal, undefined);
      assert.deepEqual(
        h.sends.map((s) => s.channel),
        ["C2"],
        "sent while the other one uploads",
      );
      assert.deepEqual(h.sends[0].data.attachments, ["xhr-1"]);
      assert.equal(h.sends[0].data.e2eeAttachments, undefined);
      assert.equal(h.entries("C2").length, 0);
      await second;
      assert.equal(h.caught, undefined);
    } finally {
      restore();
    }

    release();
    await first;
    assert.deepEqual(
      h.sends.map((s) => s.channel),
      ["C2", "C1"],
    );
  });

  it("a send mode not read yet: the large route on a device that is opted in, the plain one on a device that is not", async () => {
    const h = harness({ status: { enabled: true, published: true } });
    const release = h.hold();
    const done = send(h, "video", [bigFile("a.mp4", 50_000_000)]);
    await flush();
    assert.equal(h.entries()[0]?.status, "uploading");
    assert.deepEqual(h.log.prepares[0].largeLocalIds, [undefined]);
    assert.ok(h.log.prepares[0].signal);
    release();
    await done;
    assert.deepEqual(h.sends[0].data.e2eeAttachments, [lid(1)]);

    const off = harness({ status: { enabled: false, published: false } });
    off.outcome("plain");
    await send(off, "hi", [bigFile("b.bin", 100_000_000)]);
    assert.equal(off.caught, undefined);
    assert.equal(off.log.prepares[0].largeLocalIds, undefined, "plain call");
    assert.deepEqual(off.sends[0].data.attachments, ["autumn-1"]);
  });

  it("a large file in a conversation that is not encrypted goes the plain way, as before", async () => {
    const h = harness({ type: "Group" });
    h.outcome("plain");
    await send(h, "hi", [bigFile("a.bin", 100_000_000)]);
    assert.equal(h.caught, undefined);
    assert.equal(h.sends.length, 1);
    assert.deepEqual(h.sends[0].data.attachments, ["autumn-1"]);
    assert.equal(h.sends[0].data.e2eeAttachments, undefined);
    assert.equal(
      (globalThis as { __draftLargePlainUploads?: number })
        .__draftLargePlainUploads,
      1,
    );
    assert.equal(h.entries().length, 0);
  });

  it("a resumed message is never sent plain or without its large files", async () => {
    const h = harness({ type: "Group" });
    h.outcome({ pause: "network" });
    await send(h, "hi", [bigFile("a.bin", 100_000_000)]);
    const [entry] = h.entries();
    assert.equal(entry.status, "paused");

    h.outcome("plain");
    let caught: unknown;
    await h.draft.resumeUpload(entry.mid).catch((e: unknown) => (caught = e));
    assert.ok(caught, "refused");
    assert.equal(h.sends.length, 0, "nothing sent");
    assert.equal(
      (globalThis as { __draftLargePlainUploads?: number })
        .__draftLargePlainUploads ?? 0,
      0,
      "no plain upload",
    );
    assert.equal(h.entries()[0].status, "failed");
    assert.deepEqual(h.entries()[0].largeLocalIds, [lid(1)]);
  });
});

// ---- timed messages waiting on large files ------------------------------------------------------

describe("a timed message waiting on its large files", () => {
  it("keeps its text no longer than the engine's keep window of a day", () => {
    assert.equal(LARGE_UPLOAD_KEEP_MS, DAY);
  });

  it("read back a day after it was queued: removed, its text not stored, and the engine drops its files; a minute younger it stays paused", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { h, entry } = await timedPausedEntry();
    const saved = h.persisted();
    assert.equal(JSON.stringify(saved).includes("secret"), true);

    mock.timers.tick(DAY - 60_000);
    const young = harness({ stored: saved, pending: [lid(1)] });
    await flush();
    assert.equal(young.entries()[0].status, "paused", "a minute younger");
    assert.equal(young.entries()[0].content, "secret");
    assert.deepEqual(young.log.discards, []);

    mock.timers.tick(60_000);
    const old = harness({ stored: saved, pending: [lid(1)] });
    await flush();
    assertRemoved(old, entry.idempotencyKey);
    assert.deepEqual(old.log.discards, [lid(1)]);
    assert.deepEqual(old.log.resumes, []);
    assert.equal(old.sends.length, 0);
  });

  it("read back when the engine no longer lists one of its files: removed, and the engine drops the files; one it lists stays paused", async () => {
    const { h, entry } = await timedPausedEntry();
    const saved = h.persisted();

    const listed = harness({ stored: saved, pending: [lid(1)] });
    await flush();
    assert.equal(listed.entries()[0].status, "paused");
    assert.equal(listed.entries()[0].content, "secret");
    assert.deepEqual(listed.log.discards, []);

    const gone = harness({ stored: saved, pending: [] });
    await flush();
    assertRemoved(gone, entry.idempotencyKey);
    assert.deepEqual(gone.log.discards, [lid(1)]);
    assert.equal(gone.sends.length, 0);
  });

  it("read back a day after it was queued with no bridge bound yet: its text is gone at once, and the engine drops its files once one is", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { h, entry } = await timedPausedEntry();
    const saved = h.persisted();
    mock.timers.tick(DAY);

    const reloaded = harness({
      stored: saved,
      pending: [lid(1)],
      unbound: true,
    });
    await flush();
    assertRemoved(reloaded, entry.idempotencyKey);
    assert.deepEqual(reloaded.log.discards, [], "no bridge yet");

    reloaded.draft.bindClient(reloaded.client as never);
    await flush();
    assert.deepEqual(reloaded.log.discards, [lid(1)]);
    assertRemoved(reloaded, entry.idempotencyKey);
  });

  it("an untimed one is kept as before: past a day, or with a file the engine no longer lists", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { h } = await pausedEntry("plain text");
    const saved = h.persisted();
    mock.timers.tick(2 * DAY);
    const reloaded = harness({ stored: saved, pending: [] });
    await flush();
    mock.timers.tick(2 * DAY);
    await flush();
    const [row] = reloaded.entries();
    assert.equal(row.status, "paused");
    assert.equal(row.content, "plain text");
    assert.deepEqual(reloaded.log.discards, []);
  });

  it("paused in this session: removed a day after it was queued, its files dropped", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const { h, entry } = await timedPausedEntry();
    mock.timers.tick(DAY - 1_000);
    await flush();
    assert.equal(h.entries()[0].status, "paused", "not before");
    mock.timers.tick(2_000);
    await flush();
    assertRemoved(h, entry.idempotencyKey);
    assert.deepEqual(h.log.discards, [lid(1)]);
  });

  it("still uploading a day after it was queued: its upload stops, the engine drops its files, and nothing is sent when the upload ends", async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const h = harness();
    h.draft.setDraftTimer("C1", 30);
    const release = h.hold();
    const done = send(h, "secret", [bigFile("a.mp4")]);
    await flush();
    const [entry] = h.entries();
    assert.equal(entry.status, "uploading");

    mock.timers.tick(DAY + 100);
    await flush();
    assertRemoved(h, entry.idempotencyKey);
    assert.equal(h.log.prepares[0].signal?.aborted, true, "upload stopped");
    assert.deepEqual(h.log.discards, [lid(1)]);

    release();
    await done;
    await flush();
    assert.equal(h.sends.length, 0, "nothing sent");
    assertRemoved(h, entry.idempotencyKey);
  });

  it("Resume a day after it was queued: removed, nothing uploaded or sent", async () => {
    // The clock only: the day's own check is not what removes it here
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const { h, entry } = await timedPausedEntry();
    mock.timers.tick(DAY);
    await h.draft.resumeUpload(entry.mid);
    assertRemoved(h, entry.idempotencyKey);
    assert.equal(h.log.prepares.length, 1, "not prepared again");
    assert.deepEqual(h.log.discards, [lid(1)]);
    assert.equal(h.sends.length, 0);
  });

  it("Resume after a reload of a file the engine lost meanwhile: removed, never failed with its text kept", async () => {
    const { h, entry } = await timedPausedEntry();
    const options = { stored: h.persisted(), pending: [lid(1)] };
    const reloaded = harness(options);
    await flush();
    assert.equal(reloaded.entries()[0].status, "paused");

    options.pending = [];
    reloaded.resumeFails.add(lid(1));
    let caught: unknown;
    await reloaded.draft
      .resumeUpload(entry.mid)
      .catch((e: unknown) => (caught = e));
    assert.equal((caught as { name?: string })?.name, "LargeUploadResumeError");
    assertRemoved(reloaded, entry.idempotencyKey);
    assert.deepEqual(reloaded.log.discards, [lid(1)]);
    assert.equal(reloaded.sends.length, 0);
  });
});
