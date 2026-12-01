// Specs for language pack storage. Run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/packStore.test.ts
//
// The pinned length and SHA-256 are the only thing tying a downloaded pack to
// the app, so the specs attack exactly that: every way a response can be
// wrong must leave the cache EMPTY, an interrupted download must leave
// nothing behind at whichever step it is interrupted, and a stored file that
// was changed afterwards must never be handed out. Files are written one at
// a time as they are verified, so "nothing behind" is checked after the
// download has reported back, not by counting writes.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type PackStore,
  type PackStoreDeps,
  createPackStore,
} from "./packStore.ts";
import type {
  PackDirection,
  PackFile,
  PackFileKind,
  PackManifest,
} from "./protocol.ts";

const BASE_URL = "https://packs.test/translate-models/";
const VERSION = "v9";
const KINDS: readonly PackFileKind[] = ["model", "lex", "vocab"];

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Deterministic file content that differs for every name. */
function contentFor(name: string, size: number): ArrayBuffer {
  const buffer = new ArrayBuffer(size);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < size; i++) {
    view[i] = (name.charCodeAt(i % name.length) + i * 7) & 0xff;
  }
  return buffer;
}

/** The same bytes with the first one changed: same length, other hash. */
function corrupted(source: ArrayBuffer): ArrayBuffer {
  const copy = source.slice(0);
  new Uint8Array(copy)[0] ^= 0xff;
  return copy;
}

interface Fixture {
  manifest: PackManifest;
  /** The correct content of every file, by URL. */
  sources: Map<string, ArrayBuffer>;
  /** The URLs of one pack, in download order. */
  urls(lang: string): string[];
}

async function makeFixture(langs: readonly string[]): Promise<Fixture> {
  const sources = new Map<string, ArrayBuffer>();
  const byLang = new Map<string, string[]>();
  let size = 40;

  const packs = [];
  for (const lang of langs) {
    const urls: string[] = [];
    const directions: PackDirection[] = [];
    for (const [from, to] of [
      [lang, "xx"],
      ["xx", lang],
    ]) {
      const files: PackFile[] = [];
      for (const kind of KINDS) {
        size += 9;
        const draft = `${from}${to}.${kind}`;
        const bytes = contentFor(draft, size);
        const sha256 = await sha256Hex(bytes);
        const name = `${draft}.${sha256.slice(0, 12)}.bin`;
        const url = `${BASE_URL}${VERSION}/${name}`;
        sources.set(url, bytes);
        urls.push(url);
        files.push({ kind, name, bytes: size, sha256 });
      }
      directions.push({ from, to, files });
    }
    byLang.set(lang, urls);
    packs.push({ lang, directions });
  }

  return {
    manifest: { version: VERSION, baseUrl: BASE_URL, packs },
    sources,
    urls: (lang) => byLang.get(lang) ?? [],
  };
}

/** An in-memory stand-in for one Cache Storage cache. */
class FakeCache {
  readonly store = new Map<string, { bytes: ArrayBuffer; type: string }>();
  puts = 0;
  /** Runs after each write lands, with the running count of writes. */
  afterPut: ((count: number) => void) | undefined;
  /** Runs before each write, and may throw to fail it. */
  beforePut: ((count: number) => void) | undefined;
  /** Runs before each read, and may throw to fail it. */
  beforeMatch: (() => void) | undefined;
  /** Replaces what a read resolves to. */
  onMatch: ((hit: Response) => Response) | undefined;

  private static key(request: RequestInfo | URL): string {
    return typeof request === "string"
      ? new URL(request).href
      : request instanceof URL
        ? request.href
        : request.url;
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    this.beforeMatch?.();
    const hit = this.store.get(FakeCache.key(request));
    if (!hit) return undefined;
    const response = new Response(hit.bytes.slice(0), {
      headers: { "content-type": hit.type },
    });
    return this.onMatch ? this.onMatch(response) : response;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.beforePut?.(this.puts + 1);
    const bytes = await response.arrayBuffer();
    this.store.set(FakeCache.key(request), {
      bytes,
      type: response.headers.get("content-type") ?? "",
    });
    this.puts += 1;
    this.afterPut?.(this.puts);
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    return this.store.delete(FakeCache.key(request));
  }

  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((url) => new Request(url));
  }

  urls(): string[] {
    return [...this.store.keys()].sort();
  }
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
  receiver: unknown;
}

type Handler = (url: string, init: RequestInit | undefined) => Response;

interface Harness {
  store: PackStore;
  cache: FakeCache;
  calls: FetchCall[];
  /** Replaces the response for one URL. */
  script(url: string, handler: Handler): void;
  changes: { count: number };
  hashes: { count: number };
  /** Runs before each hash, with the running count of hashes. */
  hooks: { beforeHash?: (count: number) => void; openCache?: () => void };
}

function goodResponse(bytes: ArrayBuffer, init?: ResponseInit): Response {
  return new Response(bytes.slice(0), {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
    ...init,
  });
}

function makeHarness(fixture: Fixture, cache = new FakeCache()): Harness {
  const calls: FetchCall[] = [];
  const scripted = new Map<string, Handler>();
  const changes = { count: 0 };
  const hashes = { count: 0 };
  const hooks: Harness["hooks"] = {};

  // A plain function, not an arrow, so the spec can see what it was called
  // on: the browser's fetch rejects any receiver but the global object.
  const fetchFn = async function (
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = String(input);
    calls.push({ url, init, receiver: this });
    const handler = scripted.get(url);
    if (handler) return handler(url, init);
    const bytes = fixture.sources.get(url);
    if (!bytes) return new Response("missing", { status: 404 });
    return goodResponse(bytes);
  };

  const deps: PackStoreDeps = {
    manifest: fixture.manifest,
    fetchFn: fetchFn as typeof fetch,
    openCache: async () => {
      hooks.openCache?.();
      return cache as unknown as Cache;
    },
    sha256: async (bytes) => {
      hashes.count += 1;
      hooks.beforeHash?.(hashes.count);
      return sha256Hex(bytes);
    },
    onChange: () => {
      changes.count += 1;
    },
  };

  return {
    store: createPackStore(deps),
    cache,
    calls,
    script: (url, handler) => scripted.set(url, handler),
    changes,
    hashes,
    hooks,
  };
}

function stateOf(store: PackStore, lang: string): string | undefined {
  return store.statuses().find((status) => status.lang === lang)?.state;
}

function assertNothingStored(harness: Harness, lang: string): void {
  assert.deepEqual(harness.cache.urls(), [], "cache must be empty");
  assert.notEqual(stateOf(harness.store, lang), "installed");
  assert.deepEqual(harness.store.installedLanguages(), []);
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a download fetches the six pinned URLs in order and installs", async () => {
  const fixture = await makeFixture(["es", "pt"]);
  const harness = makeHarness(fixture);
  const { store, cache, calls } = harness;
  const urls = fixture.urls("es");
  const total = urls.reduce(
    (sum, url) => sum + fixture.sources.get(url)!.byteLength,
    0,
  );

  // What the network says about the file must not survive into the cache.
  harness.script(urls[0], () =>
    goodResponse(fixture.sources.get(urls[0])!, {
      headers: { "content-type": "application/wasm", "x-from-network": "1" },
    }),
  );

  assert.deepEqual(
    store
      .statuses()
      .map(({ lang, state, progress }) => [lang, state, progress]),
    [
      ["es", "absent", 0],
      ["pt", "absent", 0],
    ],
  );
  assert.equal(store.statuses()[0].bytes, total);

  // Progress counts verified bytes, so at the moment file N is requested it
  // must stand at exactly the size of the N files before it.
  const progressAtFetch: number[] = [];
  for (const url of urls.slice(1)) {
    harness.script(url, () => {
      progressAtFetch.push(store.statuses()[0].progress);
      return goodResponse(fixture.sources.get(url)!);
    });
  }

  const pending = store.download("es");
  assert.equal(stateOf(store, "es"), "downloading");
  assert.equal(await pending, "installed");

  assert.deepEqual(
    calls.map((call) => call.url),
    urls,
  );
  for (const [index, url] of urls.entries()) {
    assert.equal(url, `${BASE_URL}${VERSION}/${url.split("/").pop()}`);
    assert.ok(url.startsWith(`${BASE_URL}${VERSION}/`), `url ${index}`);
  }
  for (const call of calls) {
    assert.equal(call.init?.credentials, "omit");
    assert.equal(call.init?.redirect, "error");
    assert.equal(call.init?.cache, "no-store");
    assert.ok(call.init?.signal instanceof AbortSignal);
    assert.equal(call.receiver, undefined, "fetch needs no receiver");
  }

  let running = 0;
  const expected = urls.slice(0, -1).map((url) => {
    running += fixture.sources.get(url)!.byteLength;
    return running / total;
  });
  assert.deepEqual(progressAtFetch, expected);

  assert.deepEqual(cache.urls(), [...urls].sort());
  for (const url of urls) {
    const stored = cache.store.get(url)!;
    assert.equal(stored.type, "application/octet-stream");
    assert.deepEqual(
      new Uint8Array(stored.bytes),
      new Uint8Array(fixture.sources.get(url)!),
    );
  }
  const response = await cache.match(urls[0]);
  assert.equal(response?.headers.get("x-from-network"), null);

  assert.deepEqual(store.statuses()[0], {
    lang: "es",
    state: "installed",
    bytes: total,
    progress: 1,
  });
  assert.equal(stateOf(store, "pt"), "absent");
  assert.deepEqual(store.installedLanguages(), ["es"]);
  // downloading, six progress steps, installed.
  assert.equal(harness.changes.count, 8);
});

test("the pivot language is never reported as installed", async () => {
  const fixture = await makeFixture(["en", "es"]);
  const { store } = makeHarness(fixture);
  assert.equal(await store.download("en"), "installed");
  assert.equal(await store.download("es"), "installed");
  assert.equal(stateOf(store, "en"), "installed");
  assert.deepEqual(store.installedLanguages(), ["es"]);
});

test("an unknown language fails without a request", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  assert.equal(await harness.store.download("fr"), "failed");
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.changes.count, 0);
  assert.deepEqual(harness.cache.urls(), []);
});

/** Every way one response can be wrong. `good` is the correct content. */
const REJECTIONS: Record<string, (good: ArrayBuffer) => Response> = {
  "wrong hash, right length": (good) => goodResponse(corrupted(good)),
  "truncated by one byte": (good) =>
    goodResponse(good.slice(0, good.byteLength - 1)),
  "empty body": () => goodResponse(new ArrayBuffer(0)),
  "one byte too long": (good) => {
    const longer = new ArrayBuffer(good.byteLength + 1);
    new Uint8Array(longer).set(new Uint8Array(good));
    return goodResponse(longer);
  },
  // The correct bytes under an HTML content type: only the header check can
  // catch this one.
  "text/html with 200": (good) =>
    goodResponse(good, { headers: { "content-type": "text/html" } }),
  "Text/HTML with a charset": (good) =>
    goodResponse(good, {
      headers: { "content-type": "Text/HTML; charset=utf-8" },
    }),
  "an actual HTML page": () =>
    new Response("<!doctype html><html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  // The correct bytes again, so only the status check can catch these.
  "404": (good) => goodResponse(good, { status: 404 }),
  "500": (good) => goodResponse(good, { status: 500 }),
  "206 partial content": (good) => goodResponse(good, { status: 206 }),
  "203": (good) => goodResponse(good, { status: 203 }),
  "redirected flag": (good) => {
    const response = goodResponse(good);
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  },
  "fetch throws": () => {
    throw new TypeError("network down");
  },
};

for (const [name, respond] of Object.entries(REJECTIONS)) {
  // Position 0 fails before anything was verified, position 5 after five
  // good files: neither may leave one of them behind.
  for (const position of [0, 3, 5]) {
    test(`rejected: ${name} (file ${position + 1} of 6)`, async () => {
      const fixture = await makeFixture(["es"]);
      const harness = makeHarness(fixture);
      const url = fixture.urls("es")[position];
      harness.script(url, () => respond(fixture.sources.get(url)!));

      assert.equal(await harness.store.download("es"), "failed");
      assertNothingStored(harness, "es");
      assert.equal(stateOf(harness.store, "es"), "absent");
      // The files before the bad one were good, so they were written, and
      // the check above proves they were taken back out. The bad one never
      // got as far as a write.
      assert.equal(harness.cache.puts, position, "the bad file is not written");
      assert.equal(harness.calls.length, position + 1, "stops at the failure");
      assert.equal(await harness.store.loadDirection("es", "xx"), null);
    });
  }
}

test("a body that runs past the pinned size is abandoned early", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const url = fixture.urls("es")[1];
  const size = fixture.sources.get(url)!.byteLength;

  let pulls = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        // Ends eventually, so a store that reads it all fails the
        // assertions below instead of hanging the run.
        if (pulls > 2000) controller.close();
        else controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  harness.script(
    url,
    () =>
      new Response(endless, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
  );

  assert.equal(await harness.store.download("es"), "failed");
  await tick();
  assert.ok(
    pulls <= Math.ceil(size / 16) + 2,
    `read ${pulls} chunks of a ${size}-byte file`,
  );
  assert.ok(cancelled, "the transfer must be cancelled");
  assertNothingStored(harness, "es");
});

test("a hash function that throws fails the download", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  harness.hooks.beforeHash = (count) => {
    if (count === 4) throw new Error("no digest");
  };
  assert.equal(await harness.store.download("es"), "failed");
  assertNothingStored(harness, "es");
});

test("a cache that cannot be opened fails the download", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  harness.hooks.openCache = () => {
    throw new Error("storage disabled");
  };
  assert.equal(await harness.store.download("es"), "failed");
  assertNothingStored(harness, "es");
  await harness.store.refresh();
  assert.equal(stateOf(harness.store, "es"), "absent");
});

test("a write that fails takes back the writes before it", async () => {
  for (const failing of [1, 2, 4, 6]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    harness.cache.beforePut = (count) => {
      if (count === failing) throw new Error("quota exceeded");
    };
    assert.equal(await harness.store.download("es"), "failed");
    assertNothingStored(harness, "es");
    assert.equal(stateOf(harness.store, "es"), "absent");
  }
});

test("a signal aborted before the call starts nothing", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    await harness.store.download("es", controller.signal),
    "aborted",
  );
  assert.equal(harness.calls.length, 0);
  assertNothingStored(harness, "es");
});

test("abort while a request is pending leaves nothing", async () => {
  for (const position of [0, 2, 5]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const controller = new AbortController();
    // Read here and asserted below: a failed assertion inside the handler
    // would only look like one more failed request.
    const seen: (boolean | undefined)[] = [];
    harness.script(fixture.urls("es")[position], (_url, init) => {
      seen.push(init?.signal?.aborted);
      controller.abort();
      seen.push(init?.signal?.aborted);
      throw new DOMException("aborted", "AbortError");
    });

    assert.equal(
      await harness.store.download("es", controller.signal),
      "aborted",
    );
    assert.deepEqual(seen, [false, true], "the caller's abort reaches fetch");
    assert.equal(harness.calls.length, position + 1, "no request after it");
    assertNothingStored(harness, "es");
    assert.equal(stateOf(harness.store, "es"), "absent");
  }
});

test("abort while a body is being read leaves nothing", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const controller = new AbortController();
  const url = fixture.urls("es")[4];
  const good = fixture.sources.get(url)!;
  harness.script(url, () => {
    let sent = false;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(stream) {
            if (sent) return stream.close();
            sent = true;
            // The whole, correct file arrives, but the caller has left.
            controller.abort();
            stream.enqueue(new Uint8Array(good.slice(0)));
          },
        },
        { highWaterMark: 0 },
      ),
      { status: 200, headers: { "content-type": "application/octet-stream" } },
    );
  });

  assert.equal(
    await harness.store.download("es", controller.signal),
    "aborted",
  );
  assert.equal(harness.calls.length, 5);
  assertNothingStored(harness, "es");
});

test("abort while a file is being hashed leaves nothing", async () => {
  for (const hash of [1, 3, 6]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const controller = new AbortController();
    harness.hooks.beforeHash = (count) => {
      if (count === hash) controller.abort();
    };
    assert.equal(
      await harness.store.download("es", controller.signal),
      "aborted",
    );
    // The files hashed before the abort were written; the one being hashed
    // when it landed was not.
    assert.equal(harness.cache.puts, hash - 1);
    assertNothingStored(harness, "es");
  }
});

test("abort while the cache is being opened leaves nothing", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const controller = new AbortController();
  harness.hooks.openCache = () => controller.abort();
  assert.equal(
    await harness.store.download("es", controller.signal),
    "aborted",
  );
  assert.equal(harness.cache.puts, 0);
  assertNothingStored(harness, "es");
});

test("abort during any of the six writes leaves nothing", async () => {
  for (const landed of [1, 2, 3, 4, 5, 6]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const controller = new AbortController();
    harness.cache.afterPut = (count) => {
      if (count === landed) controller.abort();
    };

    assert.equal(
      await harness.store.download("es", controller.signal),
      "aborted",
      `abort after write ${landed}`,
    );
    assert.equal(harness.cache.puts, landed, "no write after the abort");
    assertNothingStored(harness, "es");
    assert.equal(stateOf(harness.store, "es"), "absent");

    // And the pack is still installable afterwards.
    harness.cache.afterPut = undefined;
    assert.equal(await harness.store.download("es"), "installed");
    assert.equal(harness.cache.urls().length, 6);
  }
});

test("concurrent downloads of one language share one operation", async () => {
  const fixture = await makeFixture(["es", "pt"]);
  const harness = makeHarness(fixture);
  const first = harness.store.download("es");
  const second = harness.store.download("es");
  const other = harness.store.download("pt");
  assert.equal(first, second, "the same in-flight promise");
  assert.deepEqual(await Promise.all([first, second, other]), [
    "installed",
    "installed",
    "installed",
  ]);
  assert.equal(harness.calls.length, 12, "six requests per pack, once");
  assert.equal(harness.cache.puts, 12);

  // Already installed: nothing is fetched again.
  assert.equal(await harness.store.download("es"), "installed");
  assert.equal(harness.calls.length, 12);
});

test("aborting one of two joined callers aborts the shared download", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const controller = new AbortController();
  const first = harness.store.download("es");
  const second = harness.store.download("es", controller.signal);
  controller.abort();
  assert.deepEqual(await Promise.all([first, second]), ["aborted", "aborted"]);
  assertNothingStored(harness, "es");
});

test("loadDirection returns the source bytes in fresh buffers", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const { store } = harness;
  assert.equal(await store.download("es"), "installed");
  const before = harness.hashes.count;

  for (const [from, to, offset] of [
    ["es", "xx", 0],
    ["xx", "es", 3],
  ] as const) {
    const loaded = await store.loadDirection(from, to);
    assert.ok(loaded);
    for (const [index, kind] of KINDS.entries()) {
      const source = fixture.sources.get(fixture.urls("es")[offset + index])!;
      assert.ok(loaded[kind] instanceof ArrayBuffer);
      assert.deepEqual(new Uint8Array(loaded[kind]), new Uint8Array(source));
    }
  }
  assert.equal(harness.hashes.count, before + 6, "every file is re-hashed");

  // The buffers are handed over for good: scribbling on one must not show
  // up in the next load.
  const one = await store.loadDirection("es", "xx");
  assert.ok(one);
  new Uint8Array(one.model).fill(0);
  const two = await store.loadDirection("es", "xx");
  assert.ok(two);
  assert.notEqual(one.model, two.model);
  assert.deepEqual(
    new Uint8Array(two.model),
    new Uint8Array(fixture.sources.get(fixture.urls("es")[0])!),
  );
  assert.equal(stateOf(store, "es"), "installed");
});

test("loadDirection returns null for what is unknown or not installed", async () => {
  const fixture = await makeFixture(["es", "pt"]);
  const harness = makeHarness(fixture);
  const { store } = harness;
  assert.equal(await store.download("es"), "installed");
  const changes = harness.changes.count;

  assert.equal(await store.loadDirection("es", "pt"), null);
  assert.equal(await store.loadDirection("fr", "xx"), null);
  assert.equal(await store.loadDirection("pt", "xx"), null);
  assert.equal(harness.changes.count, changes, "no state changed");
  assert.equal(stateOf(store, "pt"), "absent");
  assert.equal(stateOf(store, "es"), "installed");
  assert.equal(harness.cache.urls().length, 6);
});

test("a tampered cache entry is never handed out", async () => {
  // Tamper with each of the three files of a direction in turn.
  for (const victim of [0, 1, 2]) {
    const fixture = await makeFixture(["es", "pt"]);
    const harness = makeHarness(fixture);
    const { store, cache } = harness;
    assert.equal(await store.download("es"), "installed");
    assert.equal(await store.download("pt"), "installed");

    const url = fixture.urls("es")[victim];
    // Same length and content type: only hashing can tell.
    cache.store.set(url, {
      bytes: corrupted(fixture.sources.get(url)!),
      type: "application/octet-stream",
    });
    const changes = harness.changes.count;

    assert.equal(await store.loadDirection("es", "xx"), null);
    assert.equal(stateOf(store, "es"), "needs-redownload");
    assert.equal(store.statuses()[0].progress, 0);
    assert.equal(harness.changes.count, changes + 1, "the change is reported");
    assert.deepEqual(store.installedLanguages(), ["pt"]);
    // All six files of the pack are gone, the other pack is untouched.
    assert.deepEqual(cache.urls(), [...fixture.urls("pt")].sort());
    assert.ok(await store.loadDirection("pt", "xx"));
    // The direction that was not tampered with is gone too.
    assert.equal(await store.loadDirection("xx", "es"), null);

    // Downloading again repairs it.
    assert.equal(await store.download("es"), "installed");
    assert.ok(await store.loadDirection("es", "xx"));
    assert.ok(await store.loadDirection("xx", "es"));
  }
});

test("a missing or resized cache entry is never handed out", async () => {
  for (const damage of ["missing", "truncated", "html"] as const) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const { store, cache } = harness;
    assert.equal(await store.download("es"), "installed");

    const url = fixture.urls("es")[4];
    if (damage === "missing") cache.store.delete(url);
    else if (damage === "truncated") {
      cache.store.set(url, {
        bytes: fixture.sources.get(url)!.slice(1),
        type: "application/octet-stream",
      });
    } else {
      cache.store.set(url, {
        bytes: await new Response("<!doctype html>").arrayBuffer(),
        type: "text/html",
      });
    }

    assert.equal(await store.loadDirection("xx", "es"), null, damage);
    assert.equal(stateOf(store, "es"), "needs-redownload");
    assert.deepEqual(cache.urls(), []);
    assert.deepEqual(store.installedLanguages(), []);
  }
});

test("refresh rebuilds the snapshot after a restart without hashing", async () => {
  const fixture = await makeFixture(["es", "pt"]);
  const first = makeHarness(fixture);
  assert.equal(await first.store.download("es"), "installed");

  // A new store over the same cache, as after reloading the app.
  const second = makeHarness(fixture, first.cache);
  assert.equal(stateOf(second.store, "es"), "absent");
  assert.deepEqual(second.store.installedLanguages(), []);

  await second.store.refresh();
  assert.equal(stateOf(second.store, "es"), "installed");
  assert.equal(second.store.statuses()[0].progress, 1);
  assert.equal(stateOf(second.store, "pt"), "absent");
  assert.deepEqual(second.store.installedLanguages(), ["es"]);
  assert.equal(second.changes.count, 1);
  assert.equal(second.hashes.count, 0, "refresh does not hash");
  assert.equal(second.calls.length, 0, "refresh does not fetch");
  assert.ok(await second.store.loadDirection("es", "xx"));

  // Refreshing again with nothing changed reports nothing.
  await second.store.refresh();
  assert.equal(second.changes.count, 1);

  // Five of six files is not a pack.
  first.cache.store.delete(fixture.urls("es")[5]);
  await second.store.refresh();
  assert.equal(stateOf(second.store, "es"), "absent");
  assert.deepEqual(second.store.installedLanguages(), []);
  assert.equal(await second.store.loadDirection("es", "xx"), null);
});

test("refresh does not disturb a download that is running", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const pending = harness.store.download("es");
  await harness.store.refresh();
  assert.equal(stateOf(harness.store, "es"), "downloading");
  assert.equal(await pending, "installed");
  assert.equal(stateOf(harness.store, "es"), "installed");
});

test("remove deletes one pack and only that pack", async () => {
  const fixture = await makeFixture(["es", "pt"]);
  const harness = makeHarness(fixture);
  const { store, cache } = harness;
  assert.equal(await store.download("es"), "installed");
  assert.equal(await store.download("pt"), "installed");

  await store.remove("es");
  assert.equal(stateOf(store, "es"), "absent");
  assert.equal(store.statuses()[0].progress, 0);
  assert.deepEqual(cache.urls(), [...fixture.urls("pt")].sort());
  assert.deepEqual(store.installedLanguages(), ["pt"]);
  assert.equal(await store.loadDirection("es", "xx"), null);
  assert.equal(stateOf(store, "es"), "absent", "a removed pack is not broken");

  await store.remove("fr");
  await store.remove("es");
  assert.deepEqual(cache.urls(), [...fixture.urls("pt")].sort());

  assert.equal(await store.download("es"), "installed");
  assert.equal(cache.urls().length, 12);
});

test("remove during the requests aborts the download", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const { store } = harness;
  const url = fixture.urls("es")[2];
  let removal: Promise<void> | undefined;
  let abortedAtFetch: boolean | undefined;
  harness.script(url, (_url, init) => {
    removal = store.remove("es");
    abortedAtFetch = init?.signal?.aborted;
    return goodResponse(fixture.sources.get(url)!);
  });

  assert.equal(await store.download("es"), "aborted");
  await removal;
  assert.equal(abortedAtFetch, true, "removing aborts the request");
  assert.equal(harness.calls.length, 3);
  assert.equal(stateOf(store, "es"), "absent");
  assertNothingStored(harness, "es");
});

test("remove during the writes aborts the download", async () => {
  for (const landed of [1, 3, 6]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const { store } = harness;
    let removal: Promise<void> | undefined;
    harness.cache.afterPut = (count) => {
      if (count === landed) removal = store.remove("es");
    };

    assert.equal(await store.download("es"), "aborted");
    await removal;
    assert.equal(stateOf(store, "es"), "absent");
    assertNothingStored(harness, "es");
  }
});

test("a download started during a removal waits for it", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const { store, cache } = harness;
  assert.equal(await store.download("es"), "installed");

  const removal = store.remove("es");
  const again = store.download("es");
  await removal;
  assert.equal(stateOf(store, "es"), "downloading");
  assert.equal(await again, "installed");
  assert.equal(stateOf(store, "es"), "installed");
  assert.deepEqual(cache.urls(), [...fixture.urls("es")].sort());
  assert.ok(await store.loadDirection("es", "xx"));
});

test("offeredLanguages lists every manifest pack but the pivot", async () => {
  const fixture = await makeFixture(["pt", "en", "es"]);
  const { store } = makeHarness(fixture);

  // Synchronous, in manifest order, and not a matter of what is installed.
  const offered = store.offeredLanguages();
  assert.ok(Array.isArray(offered), "a plain array, not a promise");
  assert.deepEqual(offered, ["pt", "es"]);
  assert.deepEqual(store.installedLanguages(), []);

  assert.equal(await store.download("es"), "installed");
  assert.equal(await store.download("en"), "installed");
  assert.deepEqual(store.offeredLanguages(), ["pt", "es"]);
  assert.deepEqual(store.installedLanguages(), ["es"]);

  await store.remove("es");
  assert.deepEqual(store.offeredLanguages(), ["pt", "es"]);
});

test("offeredLanguages is empty for a manifest with only the pivot", async () => {
  const fixture = await makeFixture(["en"]);
  assert.deepEqual(makeHarness(fixture).store.offeredLanguages(), []);
});

test("each file is written before the next one is fetched", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const urls = fixture.urls("es");

  // Only one file may be in memory at a time. That shows as strict
  // alternation: when file N is requested, the N files before it are
  // already in the cache and no longer held by the download.
  const order: string[] = [];
  const storedAtFetch: string[][] = [];
  for (const [index, url] of urls.entries()) {
    harness.script(url, () => {
      order.push(`fetch ${index}`);
      storedAtFetch.push(harness.cache.urls());
      return goodResponse(fixture.sources.get(url)!);
    });
  }
  harness.cache.beforePut = (count) => order.push(`put ${count - 1}`);

  assert.equal(await harness.store.download("es"), "installed");
  assert.deepEqual(
    order,
    urls.flatMap((_url, index) => [`fetch ${index}`, `put ${index}`]),
  );
  assert.deepEqual(
    storedAtFetch,
    urls.map((_url, index) => urls.slice(0, index).sort()),
  );
});

test("a failure part way removes the files already written", async () => {
  for (const position of [1, 3, 5]) {
    const fixture = await makeFixture(["es", "pt"]);
    const harness = makeHarness(fixture);
    const urls = fixture.urls("es");
    assert.equal(await harness.store.download("pt"), "installed");

    // The earlier files really are in the cache when the bad one arrives,
    // so this is the clean-up being tested and not an empty cache.
    let storedAtFailure: string[] = [];
    harness.script(urls[position], () => {
      storedAtFailure = harness.cache.urls();
      return goodResponse(corrupted(fixture.sources.get(urls[position])!));
    });

    assert.equal(await harness.store.download("es"), "failed");
    assert.deepEqual(
      storedAtFailure,
      [...fixture.urls("pt"), ...urls.slice(0, position)].sort(),
    );
    // Gone by the time the caller hears about it; the other pack is whole.
    assert.deepEqual(harness.cache.urls(), [...fixture.urls("pt")].sort());
    assert.equal(stateOf(harness.store, "es"), "absent");
    assert.deepEqual(harness.store.installedLanguages(), ["pt"]);

    await harness.store.refresh();
    assert.equal(stateOf(harness.store, "es"), "absent");
    assert.equal(stateOf(harness.store, "pt"), "installed");
  }
});

test("a pack is not installed while its files are still arriving", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const { store } = harness;
  const urls = fixture.urls("es");

  const seen: [string | undefined, readonly string[], unknown][] = [];
  let loading: Promise<unknown> | undefined;
  harness.script(urls[5], () => {
    // Five verified files are stored and the sixth is on its way.
    seen.push([stateOf(store, "es"), store.installedLanguages(), null]);
    loading = store.loadDirection("es", "xx");
    return goodResponse(fixture.sources.get(urls[5])!);
  });

  assert.equal(await store.download("es"), "installed");
  assert.deepEqual(seen, [["downloading", [], null]]);
  // The first direction was complete in the cache, but the pack was not.
  assert.equal(await loading, null);
  assert.equal(stateOf(store, "es"), "installed");
});

test("a file that vanished during the download fails it", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const urls = fixture.urls("es");
  // Something else, such as another tab clearing leftovers, deletes an
  // early file while the later ones are still being fetched.
  harness.cache.afterPut = (count) => {
    if (count === 4) harness.cache.store.delete(urls[0]);
  };

  assert.equal(await harness.store.download("es"), "failed");
  assertNothingStored(harness, "es");
  assert.equal(stateOf(harness.store, "es"), "absent");
});

test("a cache read that throws keeps the pack", async () => {
  const failures: Record<string, (harness: Harness) => void> = {
    "the cache cannot be opened": (harness) => {
      harness.hooks.openCache = () => {
        throw new Error("storage busy");
      };
    },
    "the lookup throws": (harness) => {
      harness.cache.beforeMatch = () => {
        throw new Error("storage busy");
      };
    },
    "the body cannot be read": (harness) => {
      harness.cache.onMatch = (hit) => {
        Object.defineProperty(hit, "arrayBuffer", {
          value: async () => {
            throw new Error("read error");
          },
        });
        return hit;
      };
    },
    "the hash cannot be computed": (harness) => {
      harness.hooks.beforeHash = () => {
        throw new Error("no digest");
      };
    },
  };

  for (const [name, breakIt] of Object.entries(failures)) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const { store, cache } = harness;
    assert.equal(await store.download("es"), "installed");
    const changes = harness.changes.count;

    breakIt(harness);
    assert.equal(await store.loadDirection("es", "xx"), null, name);
    // Nothing was handed out, and nothing was thrown away either.
    assert.equal(stateOf(store, "es"), "installed", name);
    assert.deepEqual(store.installedLanguages(), ["es"], name);
    assert.deepEqual(cache.urls(), [...fixture.urls("es")].sort(), name);
    assert.equal(harness.changes.count, changes, name);

    // Once storage answers again the same pack loads.
    harness.hooks.openCache = undefined;
    harness.hooks.beforeHash = undefined;
    cache.beforeMatch = undefined;
    cache.onMatch = undefined;
    assert.ok(await store.loadDirection("es", "xx"), name);
    assert.ok(await store.loadDirection("xx", "es"), name);
  }
});

test("refresh deletes entries of other versions and partial packs", async () => {
  const fixture = await makeFixture(["es", "pt", "fr"]);
  const first = makeHarness(fixture);
  const { cache } = first;
  assert.equal(await first.store.download("es"), "installed");
  assert.equal(await first.store.download("pt"), "installed");

  // What an older version of the app stored, and something unrelated.
  const strays = [
    `${BASE_URL}v8/esxx.model.0123456789ab.bin`,
    `${BASE_URL}${VERSION}/not-in-the-manifest.bin`,
    "https://elsewhere.test/file.bin",
  ];
  for (const url of strays) {
    cache.store.set(url, {
      bytes: new ArrayBuffer(8),
      type: "application/octet-stream",
    });
  }
  // What a tab closed in the middle of a download leaves: some verified
  // files of a pack, here five of six and one of six.
  cache.store.delete(fixture.urls("pt")[5]);
  const lone = fixture.urls("fr")[2];
  cache.store.set(lone, {
    bytes: fixture.sources.get(lone)!.slice(0),
    type: "application/octet-stream",
  });

  const second = makeHarness(fixture, cache);
  await second.store.refresh();
  assert.deepEqual(cache.urls(), [...fixture.urls("es")].sort());
  assert.equal(stateOf(second.store, "es"), "installed");
  assert.equal(stateOf(second.store, "pt"), "absent");
  assert.equal(stateOf(second.store, "fr"), "absent");
  assert.deepEqual(second.store.installedLanguages(), ["es"]);
  assert.equal(second.hashes.count, 0, "refresh does not hash");
  assert.equal(second.calls.length, 0, "refresh does not fetch");
  assert.ok(await second.store.loadDirection("es", "xx"));

  // A pack cleared this way downloads normally afterwards.
  assert.equal(await second.store.download("pt"), "installed");
  assert.ok(await second.store.loadDirection("pt", "xx"));
});

test("refresh never reports a partial pack as installed", async () => {
  for (const missing of [0, 2, 5]) {
    const fixture = await makeFixture(["es"]);
    const first = makeHarness(fixture);
    assert.equal(await first.store.download("es"), "installed");
    first.cache.store.delete(fixture.urls("es")[missing]);

    // Both a store that believed the pack installed and a fresh one.
    for (const store of [
      first.store,
      makeHarness(fixture, first.cache).store,
    ]) {
      await store.refresh();
      assert.equal(stateOf(store, "es"), "absent");
      assert.deepEqual(store.installedLanguages(), []);
      assert.equal(await store.loadDirection("es", "xx"), null);
      assert.equal(await store.loadDirection("xx", "es"), null);
    }
    assert.deepEqual(first.cache.urls(), []);
  }
});

test("refresh leaves the files of a running download alone", async () => {
  for (const landed of [1, 3, 5]) {
    const fixture = await makeFixture(["es"]);
    const harness = makeHarness(fixture);
    const { store, cache } = harness;
    const stray = `${BASE_URL}v8/old.bin`;
    cache.store.set(stray, {
      bytes: new ArrayBuffer(8),
      type: "application/octet-stream",
    });

    // The pack is part written, which is exactly what a leftover looks
    // like, when the refresh takes its listing.
    let refreshed: Promise<void> | undefined;
    let partial: string[] = [];
    cache.afterPut = (count) => {
      if (count !== landed) return;
      partial = cache.urls();
      refreshed = store.refresh();
    };

    assert.equal(await store.download("es"), "installed");
    await refreshed;
    assert.equal(partial.length, landed + 1, "part of the pack and the stray");
    assert.equal(stateOf(store, "es"), "installed");
    // The stray went; every file of the download stayed.
    assert.deepEqual(cache.urls(), [...fixture.urls("es")].sort());
    assert.ok(await store.loadDirection("es", "xx"));
    assert.ok(await store.loadDirection("xx", "es"));
  }
});

test("a download started during a refresh keeps its files", async () => {
  const fixture = await makeFixture(["es"]);
  const first = makeHarness(fixture);
  assert.equal(await first.store.download("es"), "installed");
  first.cache.store.delete(fixture.urls("es")[5]);

  // The refresh finds a partial pack and starts clearing it; the download
  // asked for in the same breath must not lose files to that clearing.
  const second = makeHarness(fixture, first.cache);
  const refreshed = second.store.refresh();
  const pending = second.store.download("es");
  await refreshed;
  assert.equal(await pending, "installed");
  assert.equal(stateOf(second.store, "es"), "installed");
  assert.deepEqual(first.cache.urls(), [...fixture.urls("es")].sort());
  assert.ok(await second.store.loadDirection("xx", "es"));
});

/**
 * A response with no body stream, as some runtimes hand out, so the whole
 * body can only be read in one piece. Counts how often that happens.
 */
function bodiless(
  bytes: ArrayBuffer,
  headers: Record<string, string> = {},
): { response: Response; reads: { count: number } } {
  const response = goodResponse(bytes, {
    headers: { "content-type": "application/octet-stream", ...headers },
  });
  const reads = { count: 0 };
  const read = response.arrayBuffer.bind(response);
  Object.defineProperty(response, "body", { value: null });
  Object.defineProperty(response, "arrayBuffer", {
    value: async () => {
      reads.count += 1;
      return read();
    },
  });
  return { response, reads };
}

test("a response without a body stream installs when it is exact", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const url = fixture.urls("es")[1];
  const good = fixture.sources.get(url)!;
  const made = bodiless(good, {
    "content-length": String(good.byteLength),
  });
  harness.script(url, () => made.response);

  assert.equal(await harness.store.download("es"), "installed");
  assert.equal(made.reads.count, 1);
  assert.deepEqual(
    new Uint8Array(harness.cache.store.get(url)!.bytes),
    new Uint8Array(good),
  );
});

test("a response without a body stream is still held to the pinned size", async () => {
  const fixture = await makeFixture(["es"]);
  const url = fixture.urls("es")[2];
  const good = fixture.sources.get(url)!;
  const longer = new ArrayBuffer(good.byteLength + 1);
  new Uint8Array(longer).set(new Uint8Array(good));

  // Longer than pinned, with nothing declared: read, then refused.
  {
    const harness = makeHarness(fixture);
    const made = bodiless(longer);
    harness.script(url, () => made.response);
    assert.equal(await harness.store.download("es"), "failed");
    assert.equal(made.reads.count, 1);
    assertNothingStored(harness, "es");
  }

  // Shorter than pinned is refused as well.
  {
    const harness = makeHarness(fixture);
    const made = bodiless(good.slice(1));
    harness.script(url, () => made.response);
    assert.equal(await harness.store.download("es"), "failed");
    assertNothingStored(harness, "es");
  }

  // Declared longer than pinned and not encoded: refused before the body
  // is buffered at all.
  for (const encoding of [undefined, "identity"]) {
    const harness = makeHarness(fixture);
    const made = bodiless(longer, {
      "content-length": String(longer.byteLength),
      ...(encoding ? { "content-encoding": encoding } : {}),
    });
    harness.script(url, () => made.response);
    assert.equal(await harness.store.download("es"), "failed");
    assert.equal(made.reads.count, 0, "never buffered");
    assertNothingStored(harness, "es");
  }

  // An encoded transfer declares its encoded size, which says nothing
  // about the decoded one, so the bytes themselves decide.
  {
    const harness = makeHarness(fixture);
    const made = bodiless(good, {
      "content-length": String(good.byteLength + 500),
      "content-encoding": "gzip",
    });
    harness.script(url, () => made.response);
    assert.equal(await harness.store.download("es"), "installed");
    assert.equal(made.reads.count, 1);
  }
});

test("the body stream is used when there is one", async () => {
  const fixture = await makeFixture(["es"]);
  const harness = makeHarness(fixture);
  const url = fixture.urls("es")[0];
  let reads = 0;
  harness.script(url, () => {
    const response = goodResponse(fixture.sources.get(url)!);
    Object.defineProperty(response, "arrayBuffer", {
      value: async () => {
        reads += 1;
        return new ArrayBuffer(0);
      },
    });
    return response;
  });

  assert.equal(await harness.store.download("es"), "installed");
  assert.equal(reads, 0, "the one-piece read is the fallback only");
});
