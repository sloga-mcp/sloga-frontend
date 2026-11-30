// Specs for the on-device translation worker. Run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/bergamotWorker.test.ts
//
// Two parts. The first drives the worker core against a scripted stand-in for
// the runtime: every request type, ordering, cancel and drain, eviction, and
// above all that nothing but protocol fields is ever posted. The second runs
// the real runtime on a real model, with the network primitives removed, and
// is skipped unless SLOGA_TRANSLATE_PROBE_DIR points at a directory holding
// `dl/models/` with the pt-en model files.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import type { WorkerCoreDeps } from "./bergamotWorker.ts";
import {
  MAX_LOADED_DIRECTIONS,
  MAX_REQUEST_CHARS,
  MODEL_CONFIG,
  createWorkerCore,
} from "./bergamotWorker.ts";
import type { ModelBuffers, WorkerResponse } from "./protocol.ts";
import { DEVICE_MAX_CHARS, isWorkerResponse } from "./protocol.ts";
import type {
  BergamotModule,
  BergamotModuleOverrides,
} from "./vendor/bergamot-translator.js";
import createBergamotModule from "./vendor/bergamot-translator.js";

/** Stands in for exception text. It must never leave the worker. */
const SECRET = "SECRET-exception-text";
/** Stands in for message text. Only a `translated` answer may carry text. */
const INPUT = "INPUT-message-text";
const OUTPUT = "translated-output";

// ---------------------------------------------------------------------------
// A scripted runtime

type Kind =
  | "memory"
  | "memory-list"
  | "strings"
  | "options"
  | "model"
  | "service"
  | "responses"
  | "response";

interface Tracked {
  kind: Kind;
  label: string;
  deleted: number;
}

interface Script {
  /** How start-up ends. Default "ok". */
  start?: "ok" | "abort" | "throw" | "abort-then-ok";
  /** Building a model throws. */
  failModel?: boolean;
  /** Building a model aborts the runtime first, as a real fatal error does. */
  modelAborts?: boolean;
  /** Building the service throws. */
  failService?: boolean;
  /** Building the service aborts the runtime first. */
  serviceAborts?: boolean;
  /** Translating throws this. */
  translateThrows?: unknown;
  /** Translating aborts the runtime first, as a real fatal error does. */
  translateAborts?: boolean;
  /** How many responses a translation returns. Default 1. */
  responseCount?: number;
}

interface ModelArgs {
  config: string;
  alignments: number[];
  sizes: number[];
  vocabularyCount: number;
  quality: unknown;
}

interface FakeRuntime {
  createModule: WorkerCoreDeps["createModule"];
  script: Script;
  objects: Tracked[];
  /** One entry per `TranslationModel` built. */
  models: ModelArgs[];
  /** One entry per `translate` call: the model label and what it was given. */
  translations: { model: string; texts: string[]; options: unknown[] }[];
  serviceConfigs: unknown[];
  /** Models built and freed, in the order it happened. */
  events: string[];
  created: number;
  /** Objects alive right now, by kind. */
  live(): Partial<Record<Kind, number>>;
  /** Labels of models freed so far, in order. */
  freedModels(): string[];
  /** True when any object was freed more than once. */
  doubleFree(): boolean;
}

function fakeRuntime(script: Script = {}): FakeRuntime {
  const objects: Tracked[] = [];
  const fake: FakeRuntime = {
    script,
    objects,
    models: [],
    translations: [],
    serviceConfigs: [],
    events: [],
    created: 0,
    createModule: () => {
      throw new Error("replaced below");
    },
    live() {
      const counts: Partial<Record<Kind, number>> = {};
      for (const object of objects) {
        if (object.deleted === 0) {
          counts[object.kind] = (counts[object.kind] ?? 0) + 1;
        }
      }
      return counts;
    },
    freedModels: () =>
      objects
        .filter((object) => object.kind === "model" && object.deleted > 0)
        .map((object) => object.label),
    doubleFree: () => objects.some((object) => object.deleted > 1),
  };

  class Handle {
    readonly tracked: Tracked;
    constructor(kind: Kind, label = "") {
      this.tracked = { kind, label, deleted: 0 };
      objects.push(this.tracked);
    }
    delete(): void {
      this.tracked.deleted++;
      if (this.tracked.kind === "model") {
        fake.events.push(`free:${this.tracked.label}`);
      }
    }
  }

  class Memory extends Handle {
    readonly bytes: Uint8Array;
    readonly alignment: number;
    constructor(size: number, alignment: number) {
      super("memory");
      this.bytes = new Uint8Array(size);
      this.alignment = alignment;
    }
    size(): number {
      return this.bytes.byteLength;
    }
    getByteArrayView(): Uint8Array {
      return this.bytes;
    }
  }

  class Vector<T> extends Handle {
    readonly items: T[] = [];
    push_back(value: T): void {
      this.items.push(value);
    }
    resize(): void {}
    size(): number {
      return this.items.length;
    }
    get(index: number): T {
      return this.items[index];
    }
    set(index: number, value: T): boolean {
      this.items[index] = value;
      return true;
    }
  }

  class MemoryList extends Vector<Memory> {
    constructor() {
      super("memory-list");
    }
  }
  class Strings extends Vector<string> {
    constructor() {
      super("strings");
    }
  }
  class Options extends Vector<unknown> {
    constructor() {
      super("options");
    }
  }

  class Response extends Handle {
    constructor() {
      super("response");
    }
    size(): number {
      return 1;
    }
    getOriginalText(): string {
      return "";
    }
    getTranslatedText(): string {
      return OUTPUT;
    }
    getSourceSentence(): string {
      return "";
    }
    getTranslatedSentence(): string {
      return "";
    }
  }

  /** Each `get` hands out a fresh copy, as the real binding does. */
  class Responses extends Handle {
    readonly count: number;
    constructor(count: number) {
      super("responses");
      this.count = count;
    }
    push_back(): void {}
    resize(): void {}
    size(): number {
      return this.count;
    }
    get(): Response {
      return new Response();
    }
    set(): boolean {
      return false;
    }
  }

  let overridesSeen: BergamotModuleOverrides | undefined;

  class Model extends Handle {
    constructor(
      config: string,
      model: Memory,
      shortlist: Memory,
      vocabularies: MemoryList,
      quality: unknown,
    ) {
      if (script.modelAborts) {
        overridesSeen?.onAbort?.(SECRET);
        throw new Error(SECRET);
      }
      if (script.failModel) throw new Error(SECRET);
      // The first byte of the model file names the direction in these specs.
      super("model", String.fromCharCode(model.bytes[0]));
      fake.events.push(`build:${this.tracked.label}`);
      fake.models.push({
        config,
        alignments: [
          model.alignment,
          shortlist.alignment,
          ...vocabularies.items.map((memory) => memory.alignment),
        ],
        sizes: [
          model.size(),
          shortlist.size(),
          ...vocabularies.items.map((memory) => memory.size()),
        ],
        vocabularyCount: vocabularies.items.length,
        quality,
      });
    }
  }

  class Service extends Handle {
    constructor(config: unknown) {
      if (script.serviceAborts) {
        overridesSeen?.onAbort?.(SECRET);
        throw new Error(SECRET);
      }
      if (script.failService) throw new Error(SECRET);
      super("service");
      fake.serviceConfigs.push(config);
    }
    translate(model: Model, input: Strings, options: Options): Responses {
      fake.translations.push({
        model: model?.tracked?.label ?? "<none>",
        texts: [...input.items],
        options: [...options.items],
      });
      if (script.translateAborts) {
        overridesSeen?.onAbort?.(SECRET);
        throw new Error(SECRET);
      }
      if (script.translateThrows !== undefined) throw script.translateThrows;
      return new Responses(script.responseCount ?? 1);
    }
    translateViaPivoting(): Responses {
      throw new Error("the worker never chains directions");
    }
  }

  fake.createModule = (overrides) => {
    fake.created++;
    overridesSeen = overrides;
    const start = script.start ?? "ok";
    if (start === "throw") throw new Error(SECRET);
    const module = Object.assign(overrides, {
      asm: {},
      AlignedMemory: Memory,
      AlignedMemoryList: MemoryList,
      VectorString: Strings,
      VectorResponseOptions: Options,
      TranslationModel: Model,
      BlockingService: Service,
    }) as unknown as BergamotModule;
    queueMicrotask(() => {
      // Runtime chatter must be swallowed, whatever it says.
      overrides.print?.(SECRET);
      overrides.printErr?.(SECRET);
      if (start !== "ok") overrides.onAbort?.(SECRET);
      if (start !== "abort") overrides.onRuntimeInitialized?.();
    });
    return module;
  };

  return fake;
}

// ---------------------------------------------------------------------------
// Driving the core

interface Rig {
  handle(message: unknown): void;
  posted: WorkerResponse[];
  /** Every argument list `post` was called with. */
  postCalls: unknown[][];
  detectCalls: string[];
  /** Runs deferred work until none is left, start-up included. */
  settle(): Promise<void>;
  /** Runs exactly one deferred task. */
  step(): Promise<void>;
  pendingTasks(): number;
  runtime: FakeRuntime;
}

function rig(
  script: Script = {},
  detect: WorkerCoreDeps["detect"] = () => ({ lang: "pt", confidence: 0.9 }),
): Rig {
  const runtime = fakeRuntime(script);
  const tasks: (() => void)[] = [];
  const posted: WorkerResponse[] = [];
  const postCalls: unknown[][] = [];
  const detectCalls: string[] = [];
  const core = createWorkerCore({
    createModule: runtime.createModule,
    detect: (text) => {
      detectCalls.push(text);
      return detect(text);
    },
    post: (...args) => {
      postCalls.push(args);
      posted.push(args[0]);
    },
    defer: (run) => void tasks.push(run),
  });
  const turn = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  return {
    handle: (message) => core.handle(message),
    posted,
    postCalls,
    detectCalls,
    runtime,
    pendingTasks: () => tasks.length,
    async step() {
      const task = tasks.shift();
      assert.ok(task, "no deferred work to run");
      task();
      await turn();
    },
    async settle() {
      await turn();
      while (tasks.length > 0) {
        tasks.shift()?.();
        await turn();
      }
    },
  };
}

const wasm = (): ArrayBuffer => new ArrayBuffer(8);

/** Model files whose first byte names the direction. */
function buffers(label: string): ModelBuffers {
  const file = (size: number): ArrayBuffer => {
    const bytes = new Uint8Array(size);
    bytes[0] = label.charCodeAt(0);
    return bytes.buffer;
  };
  return { model: file(16), lex: file(8), vocab: file(4) };
}

const load = (id: number, from: string, to: string, label: string) => ({
  type: "load",
  id,
  from,
  to,
  buffers: buffers(label),
});

const translate = (id: number, from: string, to: string, text = INPUT) => ({
  type: "translate",
  id,
  from,
  to,
  text,
});

/** A rig whose runtime is up, with the `ready` answer already cleared. */
async function ready(script: Script = {}): Promise<Rig> {
  const r = rig(script);
  r.handle({ type: "init", id: 1, wasm: wasm() });
  await r.settle();
  same(r.posted, [{ type: "ready", id: 1 }]);
  r.posted.length = 0;
  r.postCalls.length = 0;
  return r;
}

/**
 * What every run must satisfy, whatever else it checks: only well-formed
 * protocol messages were posted, each as the single argument of `post`, and
 * neither exception text nor input text is anywhere in them.
 */
function assertClean(r: Rig): void {
  for (const args of r.postCalls) {
    assert.equal(args.length, 1, "post was given more than the response");
  }
  for (const response of r.posted) {
    assert.equal(isWorkerResponse(response), true, "not a protocol response");
  }
  const wire = JSON.stringify(r.posted);
  assert.equal(wire.includes(SECRET), false, "exception text was posted");
  assert.equal(wire.includes(INPUT), false, "input text was posted");
  assert.equal(r.runtime.doubleFree(), false, "an object was freed twice");
}

const error = (id: number, code: string) => ({ type: "error", id, code });

/**
 * Deep equality without the type narrowing `assert.deepEqual` applies to its
 * first argument, which would turn a later look at the same list into `never`.
 */
const same: (actual: unknown, expected: unknown, message?: string) => void =
  assert.deepEqual;

// ---------------------------------------------------------------------------
// The source file

test("the lockdown is the first import and the file names no way out", () => {
  const source = readFileSync(
    new URL("./bergamotWorker.ts", import.meta.url),
    "utf8",
  );
  const imports = source.split("\n").filter((line) => /^import\b/.test(line));
  assert.ok(imports.length > 1, "no import statements found");
  assert.equal(imports[0], 'import "./workerLockdown.ts";');

  // Nothing but comments and blank lines may come before it either.
  const before = source.slice(0, source.indexOf(imports[0])).split("\n");
  for (const line of before) {
    assert.ok(line === "" || line.startsWith("//"), "code before the lockdown");
  }

  // Comments count too: the built chunk is scanned the same way.
  for (const token of [
    "fetch(",
    "XMLHttpRequest",
    "importScripts(",
    "import(",
    "console.",
    "require(",
    "eval(",
    "new Function",
    "WebSocket",
    "new Worker",
  ]) {
    assert.equal(source.includes(token), false, `the file names ${token}`);
  }
});

test("the worker scope swallows uncaught errors and rejections", () => {
  const source = readFileSync(
    new URL("./bergamotWorker.ts", import.meta.url),
    "utf8",
  );
  const marker = "const owner = ownerChannel();";
  assert.equal(source.split(marker).length, 2, "the wiring block moved");
  const wiring = source.slice(source.indexOf(marker));

  // Unhandled, either event reaches the browser's error reporting and the
  // page with a message attached.
  for (const type of ["error", "unhandledrejection"]) {
    const registration = /owner\.addEventListener\("([a-z]+)", ([A-Za-z]+)\);/g;
    const listeners = [...wiring.matchAll(registration)]
      .filter((match) => match[1] === type)
      .map((match) => match[2]);
    same(listeners, ["swallow"], `no single ${type} handler`);
  }

  const start = wiring.indexOf("const swallow = ");
  const end = wiring.indexOf('owner.addEventListener("error"');
  assert.ok(start !== -1 && start < end, "the handler is not defined first");
  const handler = wiring.slice(start, end);
  assert.ok(handler.includes("event.preventDefault();"), "not swallowed");
  // The event is cancelled and nothing else: none of its fields is read.
  same(
    [...handler.matchAll(/\bevent\.[A-Za-z]+/g)].map((match) => match[0]),
    ["event.preventDefault"],
  );
  // The one thing it posts is a bare code.
  same(
    [...handler.matchAll(/postMessage\(([^;]*)\);/g)].map((match) => match[1]),
    ['failure(0, "internal"), []'],
  );
  // Both are in place before the first message can be handled.
  assert.ok(end < wiring.indexOf("owner.onmessage ="), "registered too late");
});

// ---------------------------------------------------------------------------
// Protocol conformance

test("every request type gets exactly one answer of its own kind", async () => {
  const r = rig();
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  r.handle({ type: "detect", id: 4, text: INPUT });
  r.handle({ type: "unload", id: 5, from: "pt", to: "en" });
  await r.settle();
  r.handle({ type: "cancel", id: 6, target: 99 });
  r.handle({ type: "drain", id: 7 });

  same(r.posted, [
    { type: "ready", id: 1 },
    { type: "loaded", id: 2 },
    { type: "translated", id: 3, text: OUTPUT },
    { type: "detected", id: 4, lang: "pt", confidence: 0.9 },
    { type: "unloaded", id: 5 },
    error(6, "cancelled"),
    { type: "drained", id: 7 },
  ]);
  same(r.detectCalls, [INPUT]);
  same(r.runtime.translations, [
    {
      model: "a",
      texts: [INPUT],
      options: [{ qualityScores: false, alignment: false, html: false }],
    },
  ]);
  // No translation cache: it would hold message text.
  same(r.runtime.serviceConfigs, [{ cacheSize: 0 }]);
  assertClean(r);
});

test("requests are answered in arrival order, one at a time", async () => {
  const r = rig();
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  r.handle(translate(4, "pt", "en"));
  // Nothing runs inside `handle`: the page's next message gets a turn first.
  same(r.posted, []);
  assert.equal(r.pendingTasks(), 1);

  await r.step();
  same(r.posted, [{ type: "ready", id: 1 }]);
  assert.equal(r.pendingTasks(), 1, "more than one request was scheduled");
  await r.step();
  same(r.posted.at(-1), { type: "loaded", id: 2 });
  await r.step();
  same(r.posted.at(-1), { type: "translated", id: 3, text: OUTPUT });
  assert.equal(r.runtime.translations.length, 1);
  await r.step();
  same(
    r.posted.map((response) => response.id),
    [1, 2, 3, 4],
  );
  assert.equal(r.pendingTasks(), 0);

  // The queue ran dry; a later request starts it again.
  r.handle(translate(5, "pt", "en"));
  await r.settle();
  same(r.posted.at(-1), { type: "translated", id: 5, text: OUTPUT });
  assertClean(r);
});

test("nothing is answered ahead of a start-up still in progress", async () => {
  const r = rig();
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle({ type: "detect", id: 2, text: INPUT });
  await r.settle();
  same(r.posted, [
    { type: "ready", id: 1 },
    { type: "detected", id: 2, lang: "pt", confidence: 0.9 },
  ]);
  assertClean(r);
});

test("before init every request that needs the runtime is not-ready", async () => {
  const r = rig();
  r.handle(load(1, "pt", "en", "a"));
  r.handle({ type: "unload", id: 2, from: "pt", to: "en" });
  r.handle(translate(3, "pt", "en"));
  r.handle({ type: "detect", id: 4, text: INPUT });
  await r.settle();
  same(r.posted, [
    error(1, "not-ready"),
    error(2, "not-ready"),
    error(3, "not-ready"),
    error(4, "not-ready"),
  ]);
  assert.equal(r.runtime.created, 0);
  same(r.detectCalls, []);
  same(r.runtime.objects, []);
  assertClean(r);
});

test("a second init is a bad request and starts no second runtime", async () => {
  const r = await ready();
  r.handle({ type: "init", id: 2, wasm: wasm() });
  await r.settle();
  same(r.posted, [error(2, "bad-request")]);
  assert.equal(r.runtime.created, 1);

  // The first runtime is untouched by the refusal.
  r.handle(load(3, "pt", "en", "a"));
  r.handle(translate(4, "pt", "en"));
  await r.settle();
  same(r.posted.slice(1), [
    { type: "loaded", id: 3 },
    { type: "translated", id: 4, text: OUTPUT },
  ]);
  assertClean(r);
});

test("malformed messages are bad requests and never reach the runtime", async () => {
  const r = await ready();
  const cyclic: Record<string, unknown> = { type: "drain", id: 3 };
  cyclic.self = cyclic;
  const throwing = {
    get type(): string {
      throw new Error(SECRET);
    },
    id: 4,
  };
  const cases: [unknown, number][] = [
    [undefined, 0],
    [null, 0],
    [5, 0],
    [INPUT, 0],
    [[], 0],
    [{}, 0],
    [{ type: "translate" }, 0],
    [{ type: "nonsense", id: 8 }, 8],
    [{ type: "translate", id: 9, from: "pt", to: "en" }, 9],
    [{ type: "translate", id: 10, from: "pt", to: "en", text: 5 }, 10],
    [{ ...translate(11, "pt", "en"), extra: INPUT }, 11],
    [{ type: "detect", id: -1, text: INPUT }, 0],
    [{ type: "detect", id: 1.5, text: INPUT }, 0],
    [{ type: "detect", id: "12", text: INPUT }, 0],
    [{ type: "init", id: 13, wasm: new Uint8Array(8) }, 13],
    [{ ...load(14, "pt", "en", "a"), buffers: {} }, 14],
    [{ type: "cancel", id: 15 }, 15],
    [{ type: "drain", id: 16, target: 1 }, 16],
    [cyclic, 3],
    [throwing, 4],
    // Language codes that are not codes, one of which could forge a key.
    [translate(17, "pt>en", "en"), 17],
    [translate(18, "", "en"), 18],
    [translate(19, "pt", "EN"), 19],
    [load(20, "pt", "en>pt", "a"), 20],
    [{ type: "unload", id: 21, from: "../x", to: "en" }, 21],
  ];
  for (const [message] of cases) r.handle(message);
  await r.settle();

  same(
    r.posted,
    cases.map(([, id]) => error(id, "bad-request")),
  );
  assert.equal(r.pendingTasks(), 0);
  same(r.runtime.translations, []);
  same(r.runtime.models, []);
  same(r.detectCalls, []);
  assertClean(r);
});

test("over-long text is a bad request and never reaches the runtime", async () => {
  // Room for what masking adds to the longest message the page starts from.
  assert.ok(MAX_REQUEST_CHARS >= DEVICE_MAX_CHARS);
  assert.equal(MAX_REQUEST_CHARS, 4000);
  const fits = "a".repeat(MAX_REQUEST_CHARS);
  const over = `${fits}a`;

  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  await r.settle();
  r.handle(translate(3, "pt", "en", over));
  r.handle({ type: "detect", id: 4, text: over });
  // Refused on arrival, like any other malformed message.
  same(r.posted.slice(1), [error(3, "bad-request"), error(4, "bad-request")]);
  assert.equal(r.pendingTasks(), 0);
  // Not loaded is no way round the limit either.
  r.handle(translate(5, "es", "en", over));
  await r.settle();
  same(r.posted.at(-1), error(5, "bad-request"));
  same(r.runtime.translations, []);
  same(r.detectCalls, []);
  same(r.runtime.live(), { service: 1, model: 1 });

  // The limit itself is still served.
  r.handle(translate(6, "pt", "en", fits));
  r.handle({ type: "detect", id: 7, text: fits });
  await r.settle();
  same(r.posted.slice(-2), [
    { type: "translated", id: 6, text: OUTPUT },
    { type: "detected", id: 7, lang: "pt", confidence: 0.9 },
  ]);
  same(
    r.runtime.translations.map((call) => call.texts[0].length),
    [MAX_REQUEST_CHARS],
  );
  same(
    r.detectCalls.map((text) => text.length),
    [MAX_REQUEST_CHARS],
  );
  assertClean(r);
});

test("translating a direction that is not loaded is model-missing", async () => {
  const r = await ready();
  r.handle(translate(2, "pt", "en"));
  r.handle(load(3, "pt", "en", "a"));
  // Loaded one way is not loaded the other way.
  r.handle(translate(4, "en", "pt"));
  r.handle(translate(5, "pt", "en"));
  r.handle({ type: "unload", id: 6, from: "pt", to: "en" });
  r.handle(translate(7, "pt", "en"));
  // Unloading what is not there is not an error.
  r.handle({ type: "unload", id: 8, from: "es", to: "en" });
  await r.settle();

  same(r.posted, [
    error(2, "model-missing"),
    { type: "loaded", id: 3 },
    error(4, "model-missing"),
    { type: "translated", id: 5, text: OUTPUT },
    { type: "unloaded", id: 6 },
    error(7, "model-missing"),
    { type: "unloaded", id: 8 },
  ]);
  // The runtime was asked exactly once, by the request that had its model.
  assert.equal(r.runtime.translations.length, 1);
  assert.equal(r.runtime.translations[0].model, "a");
  same(r.runtime.freedModels(), ["a"]);
  assertClean(r);
});

test("an empty text is answered without asking the runtime", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en", ""));
  r.handle(translate(4, "es", "en", ""));
  await r.settle();
  same(r.posted.slice(1), [
    { type: "translated", id: 3, text: "" },
    error(4, "model-missing"),
  ]);
  same(r.runtime.translations, []);
  assertClean(r);
});

// ---------------------------------------------------------------------------
// Cancel and drain

test("cancel drops a queued request and closes both ids", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  r.handle(translate(4, "pt", "en"));
  r.handle({ type: "cancel", id: 5, target: 3 });
  // Both answers are immediate: nothing has run yet.
  same(r.posted, [error(3, "cancelled"), error(5, "cancelled")]);

  await r.settle();
  same(r.posted.slice(2), [
    { type: "loaded", id: 2 },
    { type: "translated", id: 4, text: OUTPUT },
  ]);
  assert.equal(r.runtime.translations.length, 1, "the dropped request ran");
  assertClean(r);
});

test("cancel of a request that is not queued only closes its own id", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  await r.settle();
  // Already answered.
  r.handle({ type: "cancel", id: 4, target: 3 });
  // Never existed.
  r.handle({ type: "cancel", id: 5, target: 777 });
  // Itself.
  r.handle({ type: "cancel", id: 6, target: 6 });
  await r.settle();
  same(r.posted, [
    { type: "loaded", id: 2 },
    { type: "translated", id: 3, text: OUTPUT },
    error(4, "cancelled"),
    error(5, "cancelled"),
    error(6, "cancelled"),
  ]);
  assertClean(r);
});

test("cancel cannot stop a start-up already under way", async () => {
  const r = rig();
  r.handle({ type: "init", id: 1, wasm: wasm() });
  await r.step();
  r.handle({ type: "cancel", id: 2, target: 1 });
  await r.settle();
  const ids = r.posted.map((response) => `${response.type}:${response.id}`);
  same(ids.sort(), ["error:2", "ready:1"]);
  assertClean(r);
});

test("drain drops everything queued, in order, then answers drained", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  r.handle({ type: "detect", id: 4, text: INPUT });
  r.handle({ type: "drain", id: 5 });
  same(r.posted, [
    error(2, "cancelled"),
    error(3, "cancelled"),
    error(4, "cancelled"),
    { type: "drained", id: 5 },
  ]);

  await r.settle();
  assert.equal(r.posted.length, 4, "a drained request was answered twice");
  same(r.runtime.models, []);
  same(r.runtime.translations, []);
  same(r.detectCalls, []);

  // The worker is still usable, and an empty drain is still answered.
  r.handle({ type: "drain", id: 6 });
  r.handle(load(7, "pt", "en", "a"));
  r.handle(translate(8, "pt", "en"));
  await r.settle();
  same(r.posted.slice(4), [
    { type: "drained", id: 6 },
    { type: "loaded", id: 7 },
    { type: "translated", id: 8, text: OUTPUT },
  ]);
  assertClean(r);
});

test("cancel and drain work before init", async () => {
  const r = rig();
  r.handle(translate(1, "pt", "en"));
  r.handle(translate(2, "pt", "en"));
  r.handle({ type: "cancel", id: 3, target: 1 });
  r.handle({ type: "drain", id: 4 });
  await r.settle();
  same(r.posted, [
    error(1, "cancelled"),
    error(3, "cancelled"),
    error(2, "cancelled"),
    { type: "drained", id: 4 },
  ]);
  assertClean(r);
});

// ---------------------------------------------------------------------------
// Loaded directions

test("a third load frees the least recently used direction first", async () => {
  assert.equal(MAX_LOADED_DIRECTIONS, 2);
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(load(3, "en", "pt", "b"));
  // Using `a` makes `b` the least recently used.
  r.handle(translate(4, "pt", "en"));
  await r.settle();
  same(r.runtime.freedModels(), []);

  r.handle(load(5, "es", "en", "c"));
  await r.settle();
  same(r.runtime.freedModels(), ["b"]);
  assert.equal(r.runtime.live().model, 2);

  r.handle(translate(6, "en", "pt"));
  r.handle(translate(7, "pt", "en"));
  r.handle(translate(8, "es", "en"));
  await r.settle();
  same(r.posted.slice(-3), [
    error(6, "model-missing"),
    { type: "translated", id: 7, text: OUTPUT },
    { type: "translated", id: 8, text: OUTPUT },
  ]);
  same(
    r.runtime.translations.map((call) => call.model),
    ["a", "a", "c"],
  );

  // `c` was used last, so the next load costs `a`.
  r.handle(load(9, "en", "es", "d"));
  await r.settle();
  same(r.runtime.events.slice(-2), ["free:a", "build:d"]);
  assertClean(r);
});

test("the old direction is freed before the new one is built", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(load(3, "en", "pt", "b"));
  r.handle(load(4, "es", "en", "c"));
  await r.settle();
  same(r.runtime.events, ["build:a", "build:b", "free:a", "build:c"]);

  // A failed build still costs the direction it made room for.
  r.runtime.script.failModel = true;
  r.handle(load(5, "en", "es", "d"));
  await r.settle();
  same(r.posted.at(-1), error(5, "model-load-failed"));
  same(r.runtime.events.slice(-1), ["free:b"]);
  assert.equal(r.runtime.live().model, 1);
  assertClean(r);
});

test("loading a direction again replaces it and frees the old model", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  r.handle(load(3, "en", "pt", "b"));
  r.handle(load(4, "pt", "en", "z"));
  r.handle(translate(5, "pt", "en"));
  r.handle(translate(6, "en", "pt"));
  await r.settle();
  same(r.runtime.freedModels(), ["a"]);
  same(
    r.runtime.translations.map((call) => call.model),
    ["z", "b"],
  );
  assertClean(r);
});

test("a model is built from the three files as the runtime requires", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  await r.settle();
  same(r.runtime.models, [
    {
      config: MODEL_CONFIG,
      alignments: [256, 64, 64],
      sizes: [16, 8, 4],
      vocabularyCount: 1,
      quality: null,
    },
  ]);
  for (const line of [
    "gemm-precision: int8shiftAlphaAll",
    "cpu-threads: 0",
    "quiet: true",
    "quiet-translation: true",
  ]) {
    assert.ok(MODEL_CONFIG.split("\n").includes(line), line);
  }
  assertClean(r);
});

test("every native object is freed exactly once", async () => {
  const r = await ready();
  same(r.runtime.live(), { service: 1 });

  r.handle(load(2, "pt", "en", "a"));
  await r.settle();
  // The staged files and their list are gone; only the model is kept.
  same(r.runtime.live(), { service: 1, model: 1 });

  r.handle(translate(3, "pt", "en"));
  r.handle(translate(4, "pt", "en"));
  await r.settle();
  same(r.runtime.live(), { service: 1, model: 1 });
  const made = r.runtime.objects.map((object) => object.kind);
  assert.equal(made.filter((kind) => kind === "response").length, 2);
  assert.equal(made.filter((kind) => kind === "responses").length, 2);

  r.handle({ type: "unload", id: 5, from: "pt", to: "en" });
  await r.settle();
  same(r.runtime.live(), { service: 1 });
  assertClean(r);
});

test("empty model files are refused without touching the runtime", async () => {
  const r = await ready();
  for (const [index, kind] of (["model", "lex", "vocab"] as const).entries()) {
    const files = buffers("a");
    files[kind] = new ArrayBuffer(0);
    r.handle({
      type: "load",
      id: 10 + index,
      from: "pt",
      to: "en",
      buffers: files,
    });
  }
  await r.settle();
  same(r.posted, [
    error(10, "model-load-failed"),
    error(11, "model-load-failed"),
    error(12, "model-load-failed"),
  ]);
  same(r.runtime.live(), { service: 1 });
  assert.equal(r.runtime.objects.length, 1);
  assertClean(r);
});

// ---------------------------------------------------------------------------
// Failures are codes, never text

for (const start of ["abort", "throw", "abort-then-ok"] as const) {
  test(`a start-up that fails (${start}) is wasm-init-failed`, async () => {
    const r = rig({ start });
    r.handle({ type: "init", id: 1, wasm: wasm() });
    r.handle(load(2, "pt", "en", "a"));
    r.handle({ type: "init", id: 3, wasm: wasm() });
    await r.settle();
    same(r.posted, [
      error(1, "wasm-init-failed"),
      error(2, "not-ready"),
      // One attempt per worker: the glue leaves its exports on the scope.
      error(3, "bad-request"),
    ]);
    assert.equal(r.runtime.created, 1);
    same(r.runtime.objects, []);
    assertClean(r);
  });
}

test("a service that cannot be built is wasm-init-failed", async () => {
  const r = rig({ failService: true });
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle(translate(2, "pt", "en"));
  await r.settle();
  same(r.posted, [error(1, "wasm-init-failed"), error(2, "not-ready")]);
  assertClean(r);
});

test("a model the runtime rejects is model-load-failed and leaks nothing", async () => {
  const r = await ready({ failModel: true });
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  await r.settle();
  same(r.posted, [error(2, "model-load-failed"), error(3, "model-missing")]);
  same(r.runtime.live(), { service: 1 });

  // A bad model is not a dead runtime: the worker carries on.
  r.runtime.script.failModel = false;
  r.handle(load(4, "pt", "en", "a"));
  r.handle(translate(5, "pt", "en"));
  await r.settle();
  same(r.posted.slice(2), [
    { type: "loaded", id: 4 },
    { type: "translated", id: 5, text: OUTPUT },
  ]);
  assertClean(r);
});

test("a runtime that aborts while building a model answers internal", async () => {
  const r = await ready();
  r.handle(load(2, "pt", "en", "a"));
  await r.settle();
  r.runtime.script.modelAborts = true;
  r.handle(load(3, "en", "pt", "b"));
  r.handle(translate(4, "pt", "en"));
  r.handle({ type: "detect", id: 5, text: INPUT });
  r.handle(load(6, "es", "en", "c"));
  await r.settle();
  same(r.posted, [
    { type: "loaded", id: 2 },
    // The request the runtime died under says so itself.
    error(3, "internal"),
    error(4, "internal"),
    error(5, "internal"),
    error(6, "internal"),
  ]);
  same(r.runtime.translations, []);
  same(r.detectCalls, []);
  // A dead heap is left alone: the staged files and the old model stay.
  same(r.runtime.freedModels(), []);
  same(r.runtime.live(), {
    service: 1,
    model: 1,
    memory: 3,
    "memory-list": 1,
  });
  assertClean(r);
});

test("a runtime that aborts while building the service answers internal", async () => {
  const r = rig({ serviceAborts: true });
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle(load(2, "pt", "en", "a"));
  r.handle({ type: "detect", id: 3, text: INPUT });
  r.handle({ type: "init", id: 4, wasm: wasm() });
  await r.settle();
  same(r.posted, [
    error(1, "internal"),
    error(2, "internal"),
    error(3, "internal"),
    error(4, "internal"),
  ]);
  assert.equal(r.runtime.created, 1);
  same(r.runtime.objects, []);
  same(r.detectCalls, []);
  assertClean(r);
});

for (const thrown of [new Error(SECRET), SECRET, 5246976, null] as const) {
  test(`a translation that throws ${typeof thrown} is translate-failed`, async () => {
    const r = await ready({ translateThrows: thrown });
    r.handle(load(2, "pt", "en", "a"));
    r.handle(translate(3, "pt", "en"));
    await r.settle();
    same(r.posted, [{ type: "loaded", id: 2 }, error(3, "translate-failed")]);
    // What the request built before the throw is freed all the same.
    same(r.runtime.live(), { service: 1, model: 1 });

    // The worker carries on.
    r.runtime.script.translateThrows = undefined;
    r.handle(translate(4, "pt", "en"));
    await r.settle();
    same(r.posted.at(-1), { type: "translated", id: 4, text: OUTPUT });
    assertClean(r);
  });
}

test("a translation with the wrong number of results is translate-failed", async () => {
  for (const responseCount of [0, 2]) {
    const r = await ready({ responseCount });
    r.handle(load(2, "pt", "en", "a"));
    r.handle(translate(3, "pt", "en"));
    await r.settle();
    same(r.posted.at(-1), error(3, "translate-failed"));
    same(r.runtime.live(), { service: 1, model: 1 });
    assertClean(r);
  }
});

test("after the runtime aborts every request is internal and nothing is freed", async () => {
  const r = await ready({ translateAborts: true });
  r.handle(load(2, "pt", "en", "a"));
  r.handle(translate(3, "pt", "en"));
  r.handle(translate(4, "pt", "en"));
  r.handle(load(5, "en", "pt", "b"));
  r.handle({ type: "unload", id: 6, from: "pt", to: "en" });
  r.handle({ type: "detect", id: 7, text: INPUT });
  r.handle({ type: "init", id: 8, wasm: wasm() });
  await r.settle();
  same(r.posted, [
    { type: "loaded", id: 2 },
    // Not `translate-failed`: the page has to learn the worker is finished
    // from the request it finished under.
    error(3, "internal"),
    error(4, "internal"),
    error(5, "internal"),
    error(6, "internal"),
    error(7, "internal"),
    error(8, "internal"),
  ]);
  assert.equal(r.runtime.translations.length, 1);
  // A dead heap is left alone: the model and the request's objects stay.
  same(r.runtime.freedModels(), []);
  assert.equal(r.runtime.live().strings, 1);

  // The queue is still under control.
  r.handle(translate(9, "pt", "en"));
  r.handle({ type: "drain", id: 10 });
  await r.settle();
  same(r.posted.slice(-2), [
    error(9, "cancelled"),
    { type: "drained", id: 10 },
  ]);
  assertClean(r);
});

test("a detector that throws or answers junk is detect-failed", async () => {
  const junk: unknown[] = [
    undefined,
    null,
    INPUT,
    {},
    { lang: 5, confidence: 0.5 },
    { lang: "pt" },
    { lang: "pt", confidence: Number.NaN },
    { lang: "pt", confidence: Number.POSITIVE_INFINITY },
    { lang: "pt", confidence: "0.9" },
  ];
  let call = 0;
  const r = rig({}, () => {
    const index = call++;
    if (index === 0) throw new Error(SECRET);
    return junk[index - 1] as { lang: string | null; confidence: number };
  });
  r.handle({ type: "init", id: 1, wasm: wasm() });
  for (let id = 2; id < 2 + junk.length + 1; id++) {
    r.handle({ type: "detect", id, text: INPUT });
  }
  await r.settle();
  same(r.posted.slice(1), [
    ...Array.from({ length: junk.length + 1 }, (_, index) =>
      error(index + 2, "detect-failed"),
    ),
  ]);
  assertClean(r);
});

test("a detection answer is rebuilt from its two fields only", async () => {
  const answers = [
    { lang: "pt", confidence: 0.75, text: INPUT, detail: SECRET },
    { lang: null, confidence: 0 },
  ];
  let call = 0;
  const r = rig({}, () => answers[call++]);
  r.handle({ type: "init", id: 1, wasm: wasm() });
  r.handle({ type: "detect", id: 2, text: INPUT });
  r.handle({ type: "detect", id: 3, text: INPUT });
  await r.settle();
  same(r.posted.slice(1), [
    { type: "detected", id: 2, lang: "pt", confidence: 0.75 },
    { type: "detected", id: 3, lang: null, confidence: 0 },
  ]);
  assertClean(r);
});

test("a page that refuses a message does not stall the queue", async () => {
  const runtime = fakeRuntime();
  const tasks: (() => void)[] = [];
  const posted: WorkerResponse[] = [];
  let refuse = false;
  const core = createWorkerCore({
    createModule: runtime.createModule,
    detect: () => ({ lang: null, confidence: 0 }),
    post: (response) => {
      if (refuse) throw new Error(SECRET);
      posted.push(response);
    },
    defer: (run) => void tasks.push(run),
  });
  const settle = async (): Promise<void> => {
    do {
      tasks.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
    } while (tasks.length > 0);
  };
  core.handle({ type: "init", id: 1, wasm: wasm() });
  await settle();
  refuse = true;
  assert.doesNotThrow(() =>
    core.handle({ type: "detect", id: 2, text: INPUT }),
  );
  assert.doesNotThrow(() => core.handle(null));
  await settle();
  refuse = false;
  core.handle({ type: "detect", id: 3, text: INPUT });
  await settle();
  same(posted, [
    { type: "ready", id: 1 },
    { type: "detected", id: 3, lang: null, confidence: 0 },
  ]);
});

test("without a defer the queue runs on timers", async () => {
  const runtime = fakeRuntime();
  const posted: WorkerResponse[] = [];
  let done: () => void = () => {};
  const finished = new Promise<void>((resolve) => (done = resolve));
  const core = createWorkerCore({
    createModule: runtime.createModule,
    detect: () => ({ lang: "es", confidence: 1 }),
    post: (response) => {
      posted.push(response);
      if (response.id === 3) done();
    },
  });
  core.handle({ type: "init", id: 1, wasm: wasm() });
  core.handle(load(2, "es", "en", "a"));
  core.handle(translate(3, "es", "en"));
  same(posted, []);
  await finished;
  same(posted, [
    { type: "ready", id: 1 },
    { type: "loaded", id: 2 },
    { type: "translated", id: 3, text: OUTPUT },
  ]);
});

// ---------------------------------------------------------------------------
// The real runtime

const PROBE_DIR = process.env.SLOGA_TRANSLATE_PROBE_DIR;

/** One file of the probe's model directory, stored plain or gzipped. */
function probeFile(name: string): ArrayBuffer | null {
  if (!PROBE_DIR) return null;
  const path = join(PROBE_DIR, "dl", "models", name);
  let bytes: Uint8Array;
  if (existsSync(path)) bytes = readFileSync(path);
  else if (existsSync(`${path}.gz`))
    bytes = gunzipSync(readFileSync(`${path}.gz`));
  else return null;
  // A node Buffer can be a window onto a shared pool: copy to an exact buffer.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function probeDirection(pair: string): ModelBuffers | null {
  try {
    const model = probeFile(`model.${pair}.intgemm.alphas.bin`);
    const lex = probeFile(`lex.50.50.${pair}.s2t.bin`);
    const vocab = probeFile(`vocab.${pair}.spm`);
    return model && lex && vocab ? { model, lex, vocab } : null;
  } catch {
    // A file still being written is the same as a file that is not there.
    return null;
  }
}

const megabytes = (): number =>
  Math.round(process.memoryUsage().rss / 1_048_576);

test(
  "the real runtime translates with no network primitive in scope",
  { timeout: 240_000 },
  async (t) => {
    const ptEn = probeDirection("pten");
    if (!ptEn) {
      t.skip(
        "set SLOGA_TRANSLATE_PROBE_DIR to a directory holding dl/models/ with the pt-en files",
      );
      return;
    }

    const removed = ["fetch", "XMLHttpRequest"];
    const saved = new Map<string, PropertyDescriptor>();
    for (const name of removed) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
      if (descriptor) saved.set(name, descriptor);
      Reflect.deleteProperty(globalThis, name);
    }

    try {
      for (const name of removed) {
        assert.equal(name in globalThis, false, `${name} is still reachable`);
      }

      const posted: WorkerResponse[] = [];
      const waiting = new Map<number, (response: WorkerResponse) => void>();
      const core = createWorkerCore({
        createModule: createBergamotModule,
        detect: () => ({ lang: "pt", confidence: 1 }),
        post: (response) => {
          posted.push(response);
          waiting.get(response.id)?.(response);
        },
      });
      let nextId = 1;
      const ask = (
        build: (id: number) => unknown,
      ): Promise<{ response: WorkerResponse; ms: number }> => {
        const id = nextId++;
        const began = performance.now();
        return new Promise((resolve) => {
          waiting.set(id, (response) =>
            resolve({ response, ms: Math.round(performance.now() - began) }),
          );
          core.handle(build(id));
        });
      };
      const text = (response: WorkerResponse): string => {
        assert.equal(response.type, "translated");
        return response.type === "translated" ? response.text : "";
      };

      const runtimeBytes = readFileSync(
        new URL("./vendor/bergamot-translator-worker.wasm", import.meta.url),
      );
      const binary = new Uint8Array(runtimeBytes.byteLength);
      binary.set(runtimeBytes);
      const before = megabytes();

      const init = await ask((id) => ({
        type: "init",
        id,
        wasm: binary.buffer,
      }));
      assert.equal(init.response.type, "ready");

      const early = await ask((id) => translate(id, "pt", "en", "Bom dia."));
      same(early.response, error(early.response.id, "model-missing"));

      const loaded = await ask((id) => ({
        type: "load",
        id,
        from: "pt",
        to: "en",
        buffers: ptEn,
      }));
      assert.equal(loaded.response.type, "loaded");

      const cold = await ask((id) =>
        translate(id, "pt", "en", "Bom dia, como você está?"),
      );
      assert.match(text(cold.response), /morning|good/i);
      const warm = await ask((id) =>
        translate(id, "pt", "en", "Bom dia, como você está?"),
      );
      assert.equal(text(warm.response), text(cold.response));
      t.diagnostic(
        `init ${init.ms} ms, load ${loaded.ms} ms, first translation ${cold.ms} ms, ` +
          `second ${warm.ms} ms; rss ${before} MB before, ${megabytes()} MB with one direction`,
      );

      // The longest text the page sends, to prove the small workspace holds.
      const long =
        "Não consigo entrar na chamada porque o microfone não funciona. "
          .repeat(40)
          .slice(0, 2000);
      const longest = await ask((id) => translate(id, "pt", "en", long));
      assert.match(text(longest.response), /microphone/i);
      assert.ok(text(longest.response).length > 1000);
      t.diagnostic(
        `2000 characters in ${longest.ms} ms; rss ${megabytes()} MB`,
      );

      const enPt = probeDirection("enpt");
      if (enPt) {
        const second = await ask((id) => ({
          type: "load",
          id,
          from: "en",
          to: "pt",
          buffers: enPt,
        }));
        assert.equal(second.response.type, "loaded");
        const back = await ask((id) =>
          translate(id, "en", "pt", "Good morning, how are you?"),
        );
        assert.match(text(back.response), /bom dia/i);
        // The first direction survived the second one.
        const again = await ask((id) =>
          translate(id, "pt", "en", "Bom dia, como você está?"),
        );
        assert.equal(text(again.response), text(cold.response));
        t.diagnostic(
          `second direction: load ${second.ms} ms, first translation ${back.ms} ms; ` +
            `rss ${megabytes()} MB with two directions`,
        );

        const esEn = probeDirection("esen");
        if (esEn) {
          // en>pt is now the least recently used, so it is the one evicted.
          const third = await ask((id) => ({
            type: "load",
            id,
            from: "es",
            to: "en",
            buffers: esEn,
          }));
          assert.equal(third.response.type, "loaded");
          const evicted = await ask((id) =>
            translate(id, "en", "pt", "Good morning."),
          );
          same(evicted.response, error(evicted.response.id, "model-missing"));
          const spanish = await ask((id) =>
            translate(id, "es", "en", "Buenos días, ¿cómo estás?"),
          );
          assert.match(text(spanish.response), /morning|good/i);
          const kept = await ask((id) =>
            translate(id, "pt", "en", "Bom dia, como você está?"),
          );
          assert.equal(text(kept.response), text(cold.response));
          t.diagnostic(
            `third direction after eviction: load ${third.ms} ms; rss ${megabytes()} MB`,
          );
        }
      }

      const unloaded = await ask((id) => ({
        type: "unload",
        id,
        from: "pt",
        to: "en",
      }));
      assert.equal(unloaded.response.type, "unloaded");
      const gone = await ask((id) => translate(id, "pt", "en", "Bom dia."));
      same(gone.response, error(gone.response.id, "model-missing"));

      for (const response of posted) {
        assert.equal(isWorkerResponse(response), true);
      }
      assert.equal(posted.length, nextId - 1, "one answer per request");
    } finally {
      for (const [name, descriptor] of saved) {
        Object.defineProperty(globalThis, name, descriptor);
      }
    }
  },
);
