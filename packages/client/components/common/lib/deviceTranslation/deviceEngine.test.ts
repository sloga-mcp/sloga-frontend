// Specs for the on-device translation engine. Run with Node's built-in
// runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/deviceEngine.test.ts
//
// The engine's queue holds decrypted text, so beyond the happy paths the
// specs pin what happens to that text when a call is aborted, drained or the
// worker is killed: the call answers `aborted` or `failed` at once, and
// nothing the worker says afterwards is delivered. The worker here is a
// script the spec controls: it records every posted message with its transfer
// list and answers only when told to.
import assert from "node:assert/strict";
import { test } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";

import type { DeviceEngine } from "../translation.ts";
import { createDeviceEngine } from "./deviceEngine.ts";
import {
  type ModelBuffers,
  type WorkerErrorCode,
  type WorkerLike,
  type WorkerRequest,
  type WorkerResponse,
  DEVICE_MAX_CHARS,
  isWorkerRequest,
} from "./protocol.ts";

type Outcome = Awaited<ReturnType<DeviceEngine["translate"]>>;
type RequestType = WorkerRequest["type"];
type RequestOf<T extends RequestType> = Extract<WorkerRequest, { type: T }>;
type Handler<E> = ((event: E) => void) | null;

interface Posted {
  message: WorkerRequest;
  transfer: Transferable[] | undefined;
}

/**
 * The spec's detector: the fake mask prefixes "M:", and the text itself
 * starts with its language code ("es:hola"). "??" is undetectable.
 */
function detectFake(masked: string): string | null {
  const code = masked.slice(2, 4);
  return code === "??" ? null : code;
}

class FakeWorker implements WorkerLike {
  posted: Posted[] = [];
  terminated = 0;
  /** Request types that are not answered until `release` */
  hold: Set<RequestType>;
  /** Error codes to answer a request type with, instead of success */
  errors = new Map<RequestType, WorkerErrorCode>();
  /** The same, for the next request of that type only */
  errorOnce = new Map<RequestType, WorkerErrorCode>();
  private answered = new Set<number>();
  private current: Handler<{ data: WorkerResponse }> = null;
  private currentError: Handler<{ preventDefault(): void }> = null;
  // The first handlers ever installed. A real terminated worker stops
  // talking; this one can still be made to, to prove the engine's own
  // handlers refuse a dead worker's messages.
  private firstMessage: Handler<{ data: WorkerResponse }> = null;
  private firstError: Handler<{ preventDefault(): void }> = null;

  constructor(hold: readonly RequestType[]) {
    this.hold = new Set(hold);
  }

  get onmessage(): Handler<{ data: WorkerResponse }> {
    return this.current;
  }
  set onmessage(handler: Handler<{ data: WorkerResponse }>) {
    this.current = handler;
    if (handler && !this.firstMessage) this.firstMessage = handler;
  }
  get onerror(): Handler<{ preventDefault(): void }> {
    return this.currentError;
  }
  set onerror(handler: Handler<{ preventDefault(): void }>) {
    this.currentError = handler;
    if (handler && !this.firstError) this.firstError = handler;
  }

  postMessage(message: WorkerRequest, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
    if (this.hold.has(message.type)) return;
    const reply = this.answerFor(message);
    if (reply) queueMicrotask(() => this.deliver(reply));
  }

  terminate(): void {
    this.terminated++;
  }

  /** What a well-behaved worker answers. */
  answerFor(message: WorkerRequest): WorkerResponse | null {
    this.answered.add(message.id);
    const code =
      this.errorOnce.get(message.type) ?? this.errors.get(message.type);
    this.errorOnce.delete(message.type);
    if (code) return { type: "error", id: message.id, code };
    switch (message.type) {
      case "init":
        return { type: "ready", id: message.id };
      case "load":
        return { type: "loaded", id: message.id };
      case "unload":
        return { type: "unloaded", id: message.id };
      case "detect":
        return {
          type: "detected",
          id: message.id,
          lang: detectFake(message.text),
          confidence: 1,
        };
      case "translate":
        return {
          type: "translated",
          id: message.id,
          text: `${message.text}|${message.from}>${message.to}`,
        };
      case "drain":
        return { type: "drained", id: message.id };
      case "cancel":
        return null;
    }
  }

  /** Hand the engine a message, whatever it is and whenever it comes. */
  deliver(data: unknown): void {
    this.firstMessage?.({ data: data as WorkerResponse });
  }

  /** Fire an error event; returns how often `preventDefault` was called. */
  fail(): number {
    let prevented = 0;
    this.firstError?.({
      preventDefault() {
        prevented++;
      },
    });
    return prevented;
  }

  of<T extends RequestType>(type: T): RequestOf<T>[] {
    return this.posted
      .map((entry) => entry.message)
      .filter((message): message is RequestOf<T> => message.type === type);
  }

  types(): RequestType[] {
    return this.posted.map((entry) => entry.message.type);
  }

  /** The oldest request of a type that has not been answered yet. */
  unanswered<T extends RequestType>(type: T): RequestOf<T> {
    const message = this.of(type).find((m) => !this.answered.has(m.id));
    assert.ok(message, `no unanswered ${type} request`);
    return message;
  }

  /** Answer the oldest held request of a type the well-behaved way. */
  release<T extends RequestType>(type: T): RequestOf<T> {
    const message = this.unanswered(type);
    const reply = this.answerFor(message);
    if (reply) this.deliver(reply);
    return message;
  }
}

interface SetupOptions {
  installed?: string[];
  /** Languages with a pack to download. Default: the installed ones and "it" */
  offered?: string[];
  /** Directions ("es>en") whose files are missing from storage */
  missing?: string[];
  hold?: RequestType[];
  maxLoaded?: number;
  requestTimeoutMs?: number;
  idleMs?: number;
  crashCooldownMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  isHidden?: () => boolean;
  loadRuntime?: () => Promise<ArrayBuffer>;
  mask?: (text: string) => {
    masked: string;
    restore(translated: string): string | null;
  };
}

/** Fake mask: marks both directions so the spec can see each was applied. */
const fakeMask = (text: string) => ({
  masked: `M:${text}`,
  restore: (translated: string) =>
    translated.includes("LOSE") ? null : `R:${translated}`,
});

/** Fake "anything left to translate" check. */
const fakeHasText = (masked: string) => !masked.includes("NOTEXT");

function setup(t: { after(fn: () => void): void }, options: SetupOptions = {}) {
  const workers: FakeWorker[] = [];
  const runtimes: ArrayBuffer[] = [];
  const loads: { key: string; buffers: ModelBuffers | null }[] = [];
  const installed = options.installed ?? ["es", "pt"];
  const offered = options.offered ?? [...installed, "it"];
  const missing = new Set(options.missing ?? []);

  const engine = createDeviceEngine({
    createWorker: () => {
      const worker = new FakeWorker(options.hold ?? []);
      workers.push(worker);
      return worker;
    },
    loadRuntime:
      options.loadRuntime ??
      (async () => {
        const bytes = new ArrayBuffer(16);
        runtimes.push(bytes);
        return bytes;
      }),
    packs: {
      installedLanguages: () => installed,
      offeredLanguages: () => offered,
      loadDirection: async (from, to) => {
        const key = `${from}>${to}`;
        const buffers = missing.has(key)
          ? null
          : {
              model: new ArrayBuffer(4),
              lex: new ArrayBuffer(2),
              vocab: new ArrayBuffer(1),
            };
        loads.push({ key, buffers });
        return buffers;
      },
    },
    mask: options.mask ?? fakeMask,
    hasText: fakeHasText,
    isHidden: options.isHidden,
    maxLoaded: options.maxLoaded,
    requestTimeoutMs: options.requestTimeoutMs,
    idleMs: options.idleMs,
    crashCooldownMs: options.crashCooldownMs,
    now: options.now,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
  });
  // Every request arms a watchdog timer; a spec that ends with one pending
  // would keep the process alive for its whole timeout.
  t.after(() => engine.terminate());

  return { engine, workers, runtimes, loads };
}

/** Let every queued microtask and resolved promise run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Record what a call resolves with, and how many times it is told. */
function track(promise: Promise<Outcome>) {
  const box: { outcomes: Outcome[] } = { outcomes: [] };
  void promise.then((outcome) => box.outcomes.push(outcome));
  return box;
}

const reason = (value: string) => ({ reason: value });

/** Texts of the requests that carry text, in the order they were posted. */
function texts(worker: FakeWorker): string[] {
  return worker.posted.flatMap(({ message }) =>
    message.type === "detect" || message.type === "translate"
      ? [`${message.type}:${message.text}`]
      : [],
  );
}

test("calls that can be refused up front never start a worker", async (t) => {
  const { engine, workers, runtimes, loads } = setup(t);
  const aborted = new AbortController();
  aborted.abort();

  assert.deepEqual(await engine.translate("", "es"), reason("empty"));
  assert.deepEqual(await engine.translate("  \n ", "es"), reason("empty"));
  assert.deepEqual(
    await engine.translate(42 as unknown as string, "es"),
    reason("empty"),
  );
  assert.deepEqual(await engine.translate("en:NOTEXT", "es"), reason("empty"));
  assert.deepEqual(
    await engine.translate("x".repeat(DEVICE_MAX_CHARS + 1), "es"),
    reason("too-long"),
  );
  // Italian has a pack that is not installed; French has no pack at all.
  assert.deepEqual(await engine.translate("en:hi", "it"), reason("no-pack"));
  assert.deepEqual(
    await engine.translate("en:hi", "fr"),
    reason("unsupported"),
  );
  assert.deepEqual(await engine.translate("en:hi", ""), reason("failed"));
  assert.deepEqual(
    await engine.translate("en:hi", "es", aborted.signal),
    reason("aborted"),
  );

  assert.equal(workers.length, 0);
  assert.equal(runtimes.length, 0);
  assert.equal(loads.length, 0);
});

test("text of exactly the maximum length is accepted", async (t) => {
  const { engine } = setup(t);
  const text = "en:" + "x".repeat(DEVICE_MAX_CHARS - 3);
  const result = await engine.translate(text, "es");
  assert.ok("text" in result);
});

test("a mask that throws or answers nonsense fails the call", async (t) => {
  const throwing = setup(t, {
    mask: () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(
    await throwing.engine.translate("en:hi", "es"),
    reason("failed"),
  );
  const junk = setup(t, {
    mask: () => null as unknown as ReturnType<typeof fakeMask>,
  });
  assert.deepEqual(
    await junk.engine.translate("en:hi", "es"),
    reason("failed"),
  );
  assert.equal(throwing.workers.length + junk.workers.length, 0);
});

test("detection decides unsupported, same-language and no-pack", async (t) => {
  const { engine, workers, loads } = setup(t);

  assert.deepEqual(await engine.translate("??:x", "es"), reason("unsupported"));
  assert.deepEqual(
    await engine.translate("es:hola", "es"),
    reason("same-language"),
  );
  assert.deepEqual(
    await engine.translate("en:hello", "en"),
    reason("same-language"),
  );
  // Italian is detected and its pack can be downloaded.
  assert.deepEqual(await engine.translate("it:ciao", "en"), reason("no-pack"));
  assert.deepEqual(await engine.translate("it:ciao", "es"), reason("no-pack"));
  // French is detected but nothing offers it: a hint to download a pack
  // would point at one that does not exist.
  assert.deepEqual(
    await engine.translate("fr:salut", "en"),
    reason("unsupported"),
  );
  assert.deepEqual(
    await engine.translate("fr:salut", "es"),
    reason("unsupported"),
  );

  assert.equal(workers.length, 1);
  assert.equal(workers[0].of("detect").length, 7);
  assert.equal(workers[0].of("translate").length, 0);
  assert.equal(loads.length, 0);
});

test("an installed language the manifest no longer offers still works", async (t) => {
  const { engine } = setup(t, { installed: ["es"], offered: [] });
  assert.ok("text" in (await engine.translate("es:hola", "en")));
  assert.ok("text" in (await engine.translate("en:hello", "es")));
});

test("a pack source that cannot say what it offers hints at no download", async (t) => {
  const workers: FakeWorker[] = [];
  const engine = createDeviceEngine({
    createWorker: () => {
      const worker = new FakeWorker([]);
      workers.push(worker);
      return worker;
    },
    loadRuntime: async () => new ArrayBuffer(8),
    packs: {
      installedLanguages: () => [],
      offeredLanguages: () => {
        throw new Error("boom");
      },
      loadDirection: async () => null,
    },
    mask: fakeMask,
    hasText: fakeHasText,
  });
  t.after(() => engine.terminate());
  assert.deepEqual(
    await engine.translate("en:hi", "es"),
    reason("unsupported"),
  );
  assert.deepEqual(
    await engine.translate("es:hola", "en"),
    reason("unsupported"),
  );
});

test("a direction missing from storage is no-pack", async (t) => {
  const { engine, workers } = setup(t, { missing: ["es>en"] });
  assert.deepEqual(await engine.translate("es:hola", "en"), reason("no-pack"));
  assert.equal(workers[0].of("load").length, 0);
  assert.equal(workers[0].of("translate").length, 0);
});

test("a restore that loses a placeholder fails the call", async (t) => {
  const { engine } = setup(t);
  assert.deepEqual(await engine.translate("en:LOSE", "es"), reason("failed"));
});

test("worker error codes map to the fixed reasons", async (t) => {
  const cases: [RequestType, WorkerErrorCode, string][] = [
    ["detect", "detect-failed", "failed"],
    ["detect", "cancelled", "aborted"],
    ["load", "model-load-failed", "failed"],
    ["load", "bad-request", "failed"],
    ["unload", "bad-request", "failed"],
    ["translate", "translate-failed", "failed"],
    ["translate", "model-missing", "no-pack"],
    ["translate", "cancelled", "aborted"],
  ];
  for (const [type, code, expected] of cases) {
    const { engine, workers } = setup(t);
    // Fill the worker first so the failing call also has to unload.
    assert.ok("text" in (await engine.translate("en:a", "es")));
    assert.ok("text" in (await engine.translate("es:a", "en")));
    workers[0].errors.set(type, code);
    assert.deepEqual(
      await engine.translate("pt:ola", "en"),
      reason(expected),
      `${type} ${code}`,
    );
    // A failed request is not a broken worker.
    assert.equal(workers[0].terminated, 0, `${type} ${code}`);
    assert.equal(workers.length, 1);
  }
});

test("a direction the worker reports missing is reloaded and retried once", async (t) => {
  const { engine, workers, loads } = setup(t);
  assert.ok("text" in (await engine.translate("en:a", "es")));
  const worker = workers[0];
  assert.equal(worker.of("load").length, 1);

  // The worker dropped the direction behind the engine's back.
  worker.errorOnce.set("translate", "model-missing");
  assert.deepEqual(await engine.translate("en:b", "es"), {
    text: "R:M:en:b|en>es",
    source: "en",
  });
  assert.deepEqual(worker.types().slice(-4), [
    "detect",
    "translate",
    "load",
    "translate",
  ]);
  assert.equal(worker.of("load").length, 2);
  assert.deepEqual(
    loads.map((entry) => entry.key),
    ["en>es", "en>es"],
  );
  // The retry carries the same text as the request that was refused.
  const [refused, retried] = worker.of("translate").slice(-2);
  assert.deepEqual(
    [retried.from, retried.to, retried.text],
    [refused.from, refused.to, refused.text],
  );
  assert.equal(worker.terminated, 0);
});

test("a direction still missing after its reload is no-pack", async (t) => {
  const { engine, workers } = setup(t);
  assert.ok("text" in (await engine.translate("en:a", "es")));
  const worker = workers[0];

  worker.errors.set("translate", "model-missing");
  assert.deepEqual(await engine.translate("en:b", "es"), reason("no-pack"));
  // One reload, one retry, then it gives up: not a loop.
  assert.equal(worker.of("load").length, 2);
  assert.equal(worker.of("translate").length, 3);

  // Neither refusal left the direction counted as loaded.
  worker.errors.clear();
  assert.ok("text" in (await engine.translate("en:c", "es")));
  assert.equal(worker.of("load").length, 3);
  assert.equal(worker.terminated, 0);
});

test("a missing direction in the second hop of a pivot is retried too", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const call = track(engine.translate("es:hola", "pt"));
  await flush();
  const worker = workers[0];
  worker.release("translate");
  await flush();
  worker.errorOnce.set("translate", "model-missing");
  worker.release("translate");
  await flush();
  await flush();
  worker.release("translate");
  await flush();
  assert.deepEqual(call.outcomes, [
    { text: "R:M:es:hola|es>en|en>pt", source: "es" },
  ]);
  assert.deepEqual(
    worker.of("load").map((m) => `${m.from}>${m.to}`),
    ["es>en", "en>pt", "en>pt"],
  );
  // The reload made no room at the first hop's expense.
  assert.equal(worker.of("unload").length, 0);
});

test("English to Spanish is one direct translation", async (t) => {
  const { engine, workers, loads } = setup(t);
  const result = await engine.translate("en:hello", "es");

  assert.deepEqual(result, { text: "R:M:en:hello|en>es", source: "en" });
  const worker = workers[0];
  assert.deepEqual(worker.types(), ["init", "detect", "load", "translate"]);
  assert.deepEqual(worker.of("detect")[0].text, "M:en:hello");
  const load = worker.of("load")[0];
  assert.deepEqual([load.from, load.to], ["en", "es"]);
  const translate = worker.of("translate")[0];
  assert.deepEqual(
    [translate.from, translate.to, translate.text],
    ["en", "es", "M:en:hello"],
  );
  assert.deepEqual(
    loads.map((entry) => entry.key),
    ["en>es"],
  );
});

test("Spanish to English is one direct translation", async (t) => {
  const { engine, workers } = setup(t);
  const result = await engine.translate("es:hola", "en");

  assert.deepEqual(result, { text: "R:M:es:hola|es>en", source: "es" });
  const translate = workers[0].of("translate");
  assert.equal(translate.length, 1);
  assert.deepEqual([translate[0].from, translate[0].to], ["es", "en"]);
});

test("Spanish to Portuguese is two translations through English", async (t) => {
  const { engine, workers, loads } = setup(t);
  const result = await engine.translate("es:hola", "pt");

  assert.deepEqual(result, {
    text: "R:M:es:hola|es>en|en>pt",
    source: "es",
  });
  const worker = workers[0];
  // Both directions are in the worker before the first translation.
  assert.deepEqual(worker.types(), [
    "init",
    "detect",
    "load",
    "load",
    "translate",
    "translate",
  ]);
  assert.deepEqual(
    worker.of("load").map((m) => `${m.from}>${m.to}`),
    ["es>en", "en>pt"],
  );
  const [first, second] = worker.of("translate");
  assert.deepEqual(
    [first.from, first.to, first.text],
    ["es", "en", "M:es:hola"],
  );
  assert.deepEqual(
    [second.from, second.to, second.text],
    ["en", "pt", "M:es:hola|es>en"],
  );
  assert.deepEqual(
    loads.map((entry) => entry.key),
    ["es>en", "en>pt"],
  );
});

test("a pivot whose second pack is missing translates nothing", async (t) => {
  const { engine, workers } = setup(t, { missing: ["en>pt"] });
  assert.deepEqual(await engine.translate("es:hola", "pt"), reason("no-pack"));
  assert.equal(workers[0].of("translate").length, 0);
});

test("the least recently used direction is unloaded for a third", async (t) => {
  const { engine, workers } = setup(t);
  await engine.translate("es:a", "en");
  await engine.translate("en:a", "es");
  // Used again, so "en>es" is now the stale one.
  await engine.translate("es:b", "en");
  const worker = workers[0];
  assert.equal(worker.of("unload").length, 0);
  assert.equal(worker.of("load").length, 2);

  assert.ok("text" in (await engine.translate("pt:ola", "en")));
  const unload = worker.of("unload");
  assert.equal(unload.length, 1);
  assert.deepEqual([unload[0].from, unload[0].to], ["en", "es"]);
  // The unload goes out before the load that needs the room.
  const order = worker.types();
  assert.ok(order.lastIndexOf("unload") < order.lastIndexOf("load"));
  assert.deepEqual(
    worker.of("load").map((m) => `${m.from}>${m.to}`),
    ["es>en", "en>es", "pt>en"],
  );

  // "es>en" stayed loaded, "en>es" did not.
  await engine.translate("es:c", "en");
  assert.equal(worker.of("load").length, 3);
  await engine.translate("en:c", "es");
  assert.equal(worker.of("load").length, 4);
});

test("a pivot never unloads the direction its other hop needs", async (t) => {
  const { engine, workers } = setup(t);
  await engine.translate("en:a", "pt");
  await engine.translate("pt:a", "en");
  // Loaded, oldest first: en>pt, pt>en. The pivot needs es>en and en>pt, so
  // the oldest direction is the one that has to stay.
  const result = await engine.translate("es:hola", "pt");
  assert.deepEqual(result, { text: "R:M:es:hola|es>en|en>pt", source: "es" });
  const unload = workers[0].of("unload");
  assert.equal(unload.length, 1);
  assert.deepEqual([unload[0].from, unload[0].to], ["pt", "en"]);
  assert.equal(workers[0].of("load").length, 3);
});

test("maxLoaded is clamped to one or two, and defaults to two", async (t) => {
  const cases: [number | undefined, number][] = [
    [undefined, 2],
    [Number.NaN, 2],
    [Number.POSITIVE_INFINITY, 2],
    [2, 2],
    [2.9, 2],
    // The worker never holds a third direction, so neither does the engine.
    [3, 2],
    [50, 2],
    [1, 1],
    [1.9, 1],
    [0, 1],
    [-3, 1],
  ];
  for (const [maxLoaded, slots] of cases) {
    const { engine, workers } = setup(t, { maxLoaded });
    assert.ok("text" in (await engine.translate("es:a", "en")));
    assert.ok("text" in (await engine.translate("en:a", "es")));
    assert.equal(
      workers[0].of("unload").length,
      slots === 1 ? 1 : 0,
      `maxLoaded ${maxLoaded}`,
    );
    assert.ok("text" in (await engine.translate("pt:a", "en")));
    assert.equal(
      workers[0].of("unload").length,
      slots === 1 ? 2 : 1,
      `maxLoaded ${maxLoaded}`,
    );
  }
});

/**
 * The most directions the worker held at any moment, replayed from the
 * requests it was sent.
 */
function peakLoaded(worker: FakeWorker): number {
  const held = new Set<string>();
  let peak = 0;
  for (const { message } of worker.posted) {
    if (message.type === "load") held.add(`${message.from}>${message.to}`);
    if (message.type === "unload") {
      held.delete(`${message.from}>${message.to}`);
    }
    peak = Math.max(peak, held.size);
  }
  return peak;
}

test("with one slot a pivot loads its two directions one after the other", async (t) => {
  const { engine, workers, loads } = setup(t, { maxLoaded: 1 });
  const result = await engine.translate("es:hola", "pt");

  assert.deepEqual(result, {
    text: "R:M:es:hola|es>en|en>pt",
    source: "es",
  });
  const worker = workers[0];
  assert.deepEqual(worker.types(), [
    "init",
    "detect",
    "load",
    "translate",
    "unload",
    "load",
    "translate",
  ]);
  assert.deepEqual(
    worker.of("load").map((m) => `${m.from}>${m.to}`),
    ["es>en", "en>pt"],
  );
  const unload = worker.of("unload");
  assert.deepEqual([unload[0].from, unload[0].to], ["es", "en"]);
  const [first, second] = worker.of("translate");
  assert.deepEqual(
    [first.from, first.to, first.text],
    ["es", "en", "M:es:hola"],
  );
  assert.deepEqual(
    [second.from, second.to, second.text],
    ["en", "pt", "M:es:hola|es>en"],
  );
  assert.deepEqual(
    loads.map((entry) => entry.key),
    ["es>en", "en>pt"],
  );
  assert.equal(peakLoaded(worker), 1);

  // The same holds over a run of calls, whatever was loaded before.
  assert.ok("text" in (await engine.translate("pt:ola", "es")));
  assert.ok("text" in (await engine.translate("en:hi", "es")));
  assert.ok("text" in (await engine.translate("es:hola", "pt")));
  assert.equal(peakLoaded(worker), 1);
  // A direction that is already the loaded one is not loaded again.
  assert.deepEqual(
    worker.of("load").map((m) => `${m.from}>${m.to}`),
    ["es>en", "en>pt", "pt>en", "en>es", "es>en", "en>pt"],
  );
});

test("with two slots the worker never holds a third direction", async (t) => {
  const { engine, workers } = setup(t);
  for (const [text, target] of [
    ["es:a", "pt"],
    ["pt:a", "es"],
    ["en:a", "es"],
    ["es:a", "en"],
    ["pt:a", "en"],
  ]) {
    assert.ok("text" in (await engine.translate(text, target)));
  }
  assert.equal(peakLoaded(workers[0]), 2);
});

test("with one slot, an unload that fails stops the pivot before the second load", async (t) => {
  const { engine, workers } = setup(t, { maxLoaded: 1, hold: ["translate"] });
  const call = track(engine.translate("es:hola", "pt"));
  await flush();
  const worker = workers[0];
  worker.errors.set("unload", "bad-request");
  worker.release("translate");
  await flush();
  await flush();
  assert.deepEqual(call.outcomes, [reason("failed")]);
  assert.equal(worker.of("unload").length, 1);
  assert.equal(worker.of("load").length, 1);
  assert.equal(worker.of("translate").length, 1);
});

test("with one slot, an abort between the hops never sends the pivot text", async (t) => {
  const { engine, workers } = setup(t, { maxLoaded: 1, hold: ["translate"] });
  const controller = new AbortController();
  const call = track(engine.translate("es:SECRET", "pt", controller.signal));
  const next = track(engine.translate("en:next", "pt"));
  await flush();
  const worker = workers[0];
  // Hold the second hop's load, so the abort lands between the two.
  worker.hold.add("load");
  worker.release("translate");
  await flush();
  await flush();
  assert.deepEqual(worker.types().slice(-2), ["unload", "load"]);

  controller.abort();
  await Promise.resolve();
  assert.deepEqual(call.outcomes, [reason("aborted")]);

  worker.hold.clear();
  worker.release("load");
  await flush();
  await flush();
  // The English text of the first hop went nowhere, and the direction that
  // was being loaded serves the next call.
  assert.deepEqual(texts(worker), [
    "detect:M:es:SECRET",
    "translate:M:es:SECRET",
    "detect:M:en:next",
    "translate:M:en:next",
  ]);
  assert.deepEqual(next.outcomes, [
    { text: "R:M:en:next|en>pt", source: "en" },
  ]);
  assert.equal(worker.of("load").length, 2);
});

test("waiting calls run newest first, one at a time", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const a = engine.translate("es:A", "en");
  const b = engine.translate("es:B", "en");
  const c = engine.translate("es:C", "en");
  await flush();
  const worker = workers[0];
  // Only the first call has reached the worker.
  assert.deepEqual(texts(worker), ["detect:M:es:A"]);

  worker.release("detect");
  await a;
  await flush();
  assert.deepEqual(
    texts(worker).filter((entry) => entry.startsWith("detect")),
    ["detect:M:es:A", "detect:M:es:C"],
  );
  worker.release("detect");
  await c;
  await flush();
  worker.release("detect");
  await b;
  assert.deepEqual(
    texts(worker).filter((entry) => entry.startsWith("detect")),
    ["detect:M:es:A", "detect:M:es:C", "detect:M:es:B"],
  );
  assert.equal(worker.of("init").length, 1);
});

test("nothing is dispatched while hidden; resume releases the queue", async (t) => {
  let hiddenNow = true;
  const { engine, workers, runtimes } = setup(t, {
    isHidden: () => hiddenNow,
  });
  const first = track(engine.translate("es:A", "en"));
  const second = track(engine.translate("es:B", "en"));
  await flush();
  assert.equal(workers.length, 0);
  assert.equal(runtimes.length, 0);
  assert.deepEqual(first.outcomes, []);

  // Still hidden: resume alone starts nothing.
  engine.resume();
  await flush();
  assert.equal(workers.length, 0);

  hiddenNow = false;
  engine.resume();
  await flush();
  await flush();
  assert.equal(first.outcomes.length, 1);
  assert.equal(second.outcomes.length, 1);
  assert.ok("text" in first.outcomes[0]);
  // Newest first once released.
  assert.deepEqual(
    texts(workers[0]).filter((entry) => entry.startsWith("detect")),
    ["detect:M:es:B", "detect:M:es:A"],
  );
});

test("a throwing isHidden does not strand the queue", async (t) => {
  const { engine } = setup(t, {
    isHidden: () => {
      throw new Error("boom");
    },
  });
  assert.ok("text" in (await engine.translate("es:A", "en")));
});

test("abort before dispatch: the text never reaches the worker", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const controller = new AbortController();
  const first = track(engine.translate("es:A", "en"));
  const waiting = track(engine.translate("es:SECRET", "en", controller.signal));
  await flush();

  controller.abort();
  await flush();
  assert.deepEqual(waiting.outcomes, [reason("aborted")]);
  assert.deepEqual(first.outcomes, []);

  workers[0].release("detect");
  await flush();
  await flush();
  assert.equal(first.outcomes.length, 1);
  assert.ok(texts(workers[0]).every((entry) => !entry.includes("SECRET")));
  // Nothing was in flight for it, so there is nothing to cancel.
  assert.equal(workers[0].of("cancel").length, 0);
});

test("abort during detect: cancel is posted and the late reply is dropped", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const controller = new AbortController();
  const aborted = track(engine.translate("es:A", "en", controller.signal));
  const next = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];
  const detect = worker.unanswered("detect");
  assert.equal(detect.text, "M:es:A");

  controller.abort();
  // Answered synchronously, not when the worker gets round to it.
  await Promise.resolve();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  const cancel = worker.of("cancel");
  assert.equal(cancel.length, 1);
  assert.equal(cancel[0].target, detect.id);
  assert.notEqual(cancel[0].id, detect.id);

  // The next call starts without waiting for the abandoned reply.
  await flush();
  assert.deepEqual(
    texts(worker).filter((entry) => entry.startsWith("detect")),
    ["detect:M:es:A", "detect:M:es:B"],
  );

  // The abandoned detect is answered late: nothing changes.
  worker.release("detect");
  await flush();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.equal(worker.of("translate").length, 0);
  assert.deepEqual(next.outcomes, []);

  worker.release("detect");
  await flush();
  await flush();
  assert.deepEqual(next.outcomes, [{ text: "R:M:es:B|es>en", source: "es" }]);
  assert.equal(worker.terminated, 0);
});

test("abort during translate: cancel is posted and the late reply is dropped", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const controller = new AbortController();
  const aborted = track(engine.translate("es:A", "en", controller.signal));
  await flush();
  const worker = workers[0];
  const translate = worker.unanswered("translate");

  controller.abort();
  await Promise.resolve();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.deepEqual(
    worker.of("cancel").map((m) => m.target),
    [translate.id],
  );

  worker.release("translate");
  // The worker's own answer to a cancelled request, late as well.
  worker.deliver({ type: "error", id: translate.id, code: "cancelled" });
  await flush();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.equal(worker.terminated, 0);

  // Aborting again, or a signal firing twice, is not a second answer.
  controller.abort();
  await flush();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.equal(worker.of("cancel").length, 1);
});

test("abort between the two hops of a pivot stops the second", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const controller = new AbortController();
  const call = track(engine.translate("es:A", "pt", controller.signal));
  await flush();
  const worker = workers[0];
  worker.release("translate");
  await flush();
  assert.equal(worker.of("translate").length, 2);
  const second = worker.unanswered("translate");

  controller.abort();
  await flush();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
  assert.deepEqual(
    worker.of("cancel").map((m) => m.target),
    [second.id],
  );
  worker.release("translate");
  await flush();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
});

test("abort during a model load answers at once and sends no text", async (t) => {
  const { engine, workers } = setup(t, { hold: ["load"] });
  const controller = new AbortController();
  const call = track(engine.translate("es:A", "en", controller.signal));
  const next = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];
  assert.equal(worker.of("load").length, 1);

  controller.abort();
  await Promise.resolve();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
  // A load carries no text and leaves the worker in a known state, so it is
  // left to finish rather than cancelled.
  assert.equal(worker.of("cancel").length, 0);

  worker.release("load");
  await flush();
  await flush();
  assert.equal(worker.of("translate").length, 1);
  assert.equal(worker.of("translate")[0].text, "M:es:B");
  // The finished load is reused by the next call.
  assert.equal(worker.of("load").length, 1);
  assert.equal(next.outcomes.length, 1);
});

test("drain aborts the call in flight and every waiting call", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const inFlight = track(engine.translate("es:A", "en"));
  const waitingOne = track(engine.translate("es:B", "en"));
  const waitingTwo = track(engine.translate("es:C", "en"));
  await flush();
  const worker = workers[0];
  const translate = worker.unanswered("translate");
  assert.equal(translate.text, "M:es:A");

  engine.drain();
  await Promise.resolve();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waitingOne.outcomes, [reason("aborted")]);
  assert.deepEqual(waitingTwo.outcomes, [reason("aborted")]);
  assert.equal(worker.of("drain").length, 1);

  // The worker answers the drained request anyway, twice over.
  worker.release("translate");
  worker.deliver({ type: "translated", id: translate.id, text: "late" });
  await flush();
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waitingOne.outcomes, [reason("aborted")]);
  assert.deepEqual(waitingTwo.outcomes, [reason("aborted")]);
  // The waiting texts were never sent.
  assert.deepEqual(texts(worker), ["detect:M:es:A", "translate:M:es:A"]);

  // Draining is not a restart: the same worker serves the next call.
  worker.hold.clear();
  assert.deepEqual(await engine.translate("es:D", "en"), {
    text: "R:M:es:D|es>en",
    source: "es",
  });
  assert.equal(workers.length, 1);
  assert.equal(worker.of("init").length, 1);
  assert.equal(worker.of("load").length, 1);
  assert.equal(worker.terminated, 0);
});

test("drain during detect and with nothing queued", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  // Nothing has run yet: no worker, nothing to post to.
  engine.drain();
  assert.equal(workers.length, 0);

  const call = track(engine.translate("es:A", "en"));
  await flush();
  engine.drain();
  await Promise.resolve();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
  workers[0].release("detect");
  await flush();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
  assert.equal(workers[0].of("load").length, 0);
  assert.equal(workers[0].of("translate").length, 0);
});

test("terminate aborts everything, kills the worker and forgets its state", async (t) => {
  const { engine, workers, runtimes } = setup(t, { hold: ["translate"] });
  const inFlight = track(engine.translate("es:A", "en"));
  const waiting = track(engine.translate("es:B", "en"));
  await flush();
  const first = workers[0];
  const translate = first.unanswered("translate");

  engine.terminate();
  await Promise.resolve();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waiting.outcomes, [reason("aborted")]);
  assert.equal(first.terminated, 1);
  assert.equal(first.onmessage, null);
  assert.equal(first.onerror, null);

  // A dead worker that somehow still talks is not listened to.
  first.release("translate");
  first.deliver({ type: "translated", id: translate.id, text: "late" });
  first.deliver("garbage");
  assert.equal(first.fail(), 1);
  await flush();
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waiting.outcomes, [reason("aborted")]);
  assert.equal(first.terminated, 1);
  assert.equal(workers.length, 1);

  // The next call starts over: new worker, fresh runtime bytes, new load.
  const result = engine.translate("es:C", "en");
  await flush();
  assert.equal(workers.length, 2);
  const second = workers[1];
  second.release("translate");
  assert.deepEqual(await result, { text: "R:M:es:C|es>en", source: "es" });
  assert.equal(second.of("init").length, 1);
  assert.equal(second.of("load").length, 1);
  assert.equal(runtimes.length, 2);
  assert.notEqual(runtimes[0], runtimes[1]);
  assert.equal(second.of("init")[0].wasm, runtimes[1]);
  assert.ok(texts(second).every((entry) => entry.endsWith("es:C")));
});

test("terminate while the worker is starting; a call made at once still runs", async (t) => {
  const { engine, workers } = setup(t, { hold: ["init"] });
  const starting = track(engine.translate("es:A", "en"));
  await flush();
  assert.equal(workers[0].of("init").length, 1);

  engine.terminate();
  const after = engine.translate("es:B", "en");
  await flush();
  assert.deepEqual(starting.outcomes, [reason("aborted")]);
  assert.equal(workers.length, 2);
  workers[0].release("init");
  workers[1].release("init");
  assert.deepEqual(await after, { text: "R:M:es:B|es>en", source: "es" });
  assert.equal(workers[0].terminated, 1);
  assert.equal(workers[0].of("detect").length, 0);
});

test("terminate with no worker is harmless", (t) => {
  const { engine, workers } = setup(t);
  engine.terminate();
  engine.drain();
  engine.resume();
  assert.equal(workers.length, 0);
});

test("a malformed reply kills the worker and fails everything pending", async (t) => {
  const malformed: ((id: number) => unknown)[] = [
    (id) => ({ type: "translated", id, text: 42 }),
    (id) => ({ type: "translated", id }),
    (id) => ({ type: "translated", id, text: "ok", extra: "field" }),
    (id) => ({ type: "nonsense", id }),
    (id) => ({ type: "error", id, code: "made-up" }),
    () => "a string",
    () => null,
  ];
  for (const [index, build] of malformed.entries()) {
    const { engine, workers } = setup(t, { hold: ["translate"] });
    const inFlight = track(engine.translate("es:A", "en"));
    const waiting = track(engine.translate("es:B", "en"));
    await flush();
    const worker = workers[0];
    const translate = worker.unanswered("translate");

    worker.deliver(build(translate.id));
    await flush();
    assert.deepEqual(inFlight.outcomes, [reason("failed")], `case ${index}`);
    assert.deepEqual(waiting.outcomes, [reason("failed")], `case ${index}`);
    assert.equal(worker.terminated, 1, `case ${index}`);
    // Not respawned for the queued call.
    assert.equal(workers.length, 1, `case ${index}`);

    const again = engine.translate("es:C", "en");
    await flush();
    assert.equal(workers.length, 2, `case ${index}`);
    workers[1].release("translate");
    assert.ok("text" in (await again), `case ${index}`);
  }
});

test("a worker error event is swallowed, kills the worker and fails everything", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const inFlight = track(engine.translate("es:A", "en"));
  const waiting = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];

  assert.equal(worker.fail(), 1);
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("failed")]);
  assert.deepEqual(waiting.outcomes, [reason("failed")]);
  assert.equal(worker.terminated, 1);
  assert.equal(workers.length, 1);

  worker.release("detect");
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("failed")]);

  const again = engine.translate("es:C", "en");
  await flush();
  workers[1].release("detect");
  assert.ok("text" in (await again));
  assert.equal(workers[1].of("init").length, 1);
});

test("a reply of the wrong type for its request fails that call only", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const call = track(engine.translate("es:A", "en"));
  const next = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];
  const translate = worker.unanswered("translate");

  worker.deliver({ type: "loaded", id: translate.id });
  await flush();
  assert.deepEqual(call.outcomes, [reason("failed")]);
  assert.equal(worker.terminated, 0);
  // The real answer arriving afterwards is for a settled request.
  worker.release("translate");
  await flush();
  assert.deepEqual(call.outcomes, [reason("failed")]);

  worker.release("translate");
  await flush();
  assert.deepEqual(next.outcomes, [{ text: "R:M:es:B|es>en", source: "es" }]);
});

test("replies for unknown or settled ids are ignored", async (t) => {
  const { engine, workers } = setup(t, { hold: ["translate"] });
  const call = track(engine.translate("es:A", "en"));
  await flush();
  const worker = workers[0];
  const translate = worker.unanswered("translate");

  worker.deliver({ type: "translated", id: 9999, text: "stray" });
  worker.deliver({ type: "translated", id: 0, text: "stray" });
  worker.deliver({ type: "drained", id: 123456 });
  await flush();
  assert.deepEqual(call.outcomes, []);
  assert.equal(worker.terminated, 0);

  worker.release("translate");
  worker.deliver({ type: "translated", id: translate.id, text: "second" });
  await flush();
  assert.deepEqual(call.outcomes, [{ text: "R:M:es:A|es>en", source: "es" }]);
});

test("request ids only ever go up, across workers too", async (t) => {
  const { engine, workers } = setup(t);
  await engine.translate("es:hola", "pt");
  engine.drain();
  engine.terminate();
  await engine.translate("en:hello", "es");
  const ids = workers.flatMap((worker) =>
    worker.posted.map((p) => p.message.id),
  );
  assert.ok(ids.length > 8);
  for (let index = 1; index < ids.length; index++) {
    assert.ok(ids[index] > ids[index - 1], `id ${index}`);
  }
  for (const worker of workers) {
    for (const { message } of worker.posted) {
      assert.ok(isWorkerRequest(message), message.type);
    }
  }
});

test("a worker silent past the watchdog is killed and everything fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const inFlight = track(engine.translate("es:A", "en"));
  const waiting = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];
  assert.equal(worker.of("detect").length, 1);

  // The default is thirty seconds.
  t.mock.timers.tick(29_999);
  await flush();
  assert.deepEqual(inFlight.outcomes, []);
  assert.equal(worker.terminated, 0);

  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("failed")]);
  assert.deepEqual(waiting.outcomes, [reason("failed")]);
  assert.equal(worker.terminated, 1);
  assert.equal(workers.length, 1);
});

test("the watchdog is per request and is disarmed by an answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, workers } = setup(t, {
    hold: ["load"],
    requestTimeoutMs: 500,
  });
  const call = track(engine.translate("es:A", "en"));
  await flush();
  const worker = workers[0];
  // init and detect were answered; their timers must not fire later.
  t.mock.timers.tick(499);
  worker.release("load");
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.deepEqual(call.outcomes, [{ text: "R:M:es:A|es>en", source: "es" }]);
  assert.equal(worker.terminated, 0);

  // A model load that never answers trips it too.
  const stuck = track(engine.translate("en:B", "es"));
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(stuck.outcomes, [reason("failed")]);
  assert.equal(worker.terminated, 1);
});

test("a runtime that fails to start fails every queued call, with one spawn", async (t) => {
  const { engine, workers } = setup(t, { hold: ["init"] });
  const first = track(engine.translate("es:A", "en"));
  const second = track(engine.translate("es:B", "en"));
  const third = track(engine.translate("es:C", "en"));
  await flush();
  const worker = workers[0];
  const init = worker.unanswered("init");

  worker.deliver({ type: "error", id: init.id, code: "wasm-init-failed" });
  await flush();
  await flush();
  for (const call of [first, second, third]) {
    assert.deepEqual(call.outcomes, [reason("failed")]);
  }
  assert.equal(worker.terminated, 1);
  // The queued calls did not each try a worker of their own.
  assert.equal(workers.length, 1);
  assert.equal(worker.of("detect").length, 0);

  // A later call may try again.
  const again = engine.translate("es:D", "en");
  await flush();
  assert.equal(workers.length, 2);
  workers[1].release("init");
  assert.ok("text" in (await again));
});

test("runtime bytes that cannot be loaded fail the call without a worker", async (t) => {
  let attempts = 0;
  const { engine, workers } = setup(t, {
    loadRuntime: async () => {
      attempts++;
      if (attempts === 1) throw new Error("offline");
      if (attempts === 2) return "nope" as unknown as ArrayBuffer;
      return new ArrayBuffer(8);
    },
  });
  const first = track(engine.translate("es:A", "en"));
  const queued = track(engine.translate("es:B", "en"));
  await flush();
  assert.deepEqual(first.outcomes, [reason("failed")]);
  assert.deepEqual(queued.outcomes, [reason("failed")]);
  assert.deepEqual(await engine.translate("es:A", "en"), reason("failed"));
  assert.equal(workers.length, 0);
  assert.equal(attempts, 2);
  assert.ok("text" in (await engine.translate("es:A", "en")));
});

test("a worker that cannot be posted to is killed", async (t) => {
  const { engine, workers } = setup(t);
  assert.ok("text" in (await engine.translate("es:A", "en")));
  workers[0].postMessage = () => {
    throw new Error("DataCloneError");
  };
  assert.deepEqual(await engine.translate("es:B", "en"), reason("failed"));
  assert.equal(workers[0].terminated, 1);
});

test("the runtime and the model files are transferred, not copied", async (t) => {
  const { engine, workers, runtimes, loads } = setup(t);
  await engine.translate("es:hola", "pt");
  const posted = workers[0].posted;

  const init = posted.find((entry) => entry.message.type === "init");
  assert.ok(init && init.message.type === "init");
  assert.equal(init.message.wasm, runtimes[0]);
  assert.deepEqual(init.transfer, [runtimes[0]]);

  const loadPosts = posted.filter((entry) => entry.message.type === "load");
  assert.equal(loadPosts.length, 2);
  for (const [index, entry] of loadPosts.entries()) {
    const buffers = loads[index].buffers;
    assert.ok(buffers && entry.message.type === "load");
    assert.equal(entry.message.buffers, buffers);
    assert.deepEqual(entry.transfer, [
      buffers.model,
      buffers.lex,
      buffers.vocab,
    ]);
  }

  // Nothing else carries a transfer list.
  for (const entry of posted) {
    if (entry.message.type !== "init" && entry.message.type !== "load") {
      assert.equal(entry.transfer, undefined, entry.message.type);
    }
  }
});

test("a settled call keeps no reference to its text", async (t) => {
  // gc() without a command-line flag, so the documented run command works.
  v8.setFlagsFromString("--expose-gc");
  const collect = vm.runInNewContext("gc") as () => void;

  // A string cannot be watched for collection, so the spec watches the
  // restore closure instead: it is the object that holds the masked-out
  // pieces of the original, and the job is its only owner.
  const refs: WeakRef<object>[] = [];
  const { engine, workers } = setup(t, {
    hold: ["load"],
    mask: (text) => {
      const pieces = { original: text };
      const restore = (translated: string) =>
        `R:${translated}:${pieces.original.length}`;
      refs.push(new WeakRef(restore));
      return { masked: `M:${text}`, restore };
    },
  });

  const controller = new AbortController();
  const call = track(engine.translate("es:SECRET", "en", controller.signal));
  await flush();
  const worker = workers[0];
  assert.equal(worker.of("load").length, 1);

  // Control: while the call is live the closure must survive a collection,
  // or the assertion below would pass for the wrong reason.
  collect();
  assert.ok(refs[0].deref(), "live job lost its restore closure");

  // Aborted while its model load is still outstanding: the job stays in the
  // running slot until that load answers, which is exactly when a leftover
  // reference would keep the text alive.
  controller.abort();
  await flush();
  assert.deepEqual(call.outcomes, [reason("aborted")]);
  assert.equal(worker.of("translate").length, 0);
  collect();
  await flush();
  collect();
  assert.equal(refs[0].deref(), undefined);
});

test("a worker that reports its runtime gone is replaced", async (t) => {
  const cases: [RequestType, WorkerErrorCode][] = [
    ["detect", "internal"],
    ["detect", "not-ready"],
    ["load", "internal"],
    ["unload", "internal"],
    ["translate", "internal"],
    ["translate", "not-ready"],
  ];
  for (const [type, code] of cases) {
    const { engine, workers, runtimes } = setup(t);
    // Fill the worker first so the failing call also has to unload.
    assert.ok("text" in (await engine.translate("en:a", "es")));
    assert.ok("text" in (await engine.translate("es:a", "en")));
    const first = workers[0];
    first.errors.set(type, code);

    const inFlight = track(engine.translate("pt:ola", "en"));
    const waiting = track(engine.translate("pt:b", "en"));
    await flush();
    await flush();
    assert.deepEqual(inFlight.outcomes, [reason("failed")], `${type} ${code}`);
    assert.deepEqual(waiting.outcomes, [reason("failed")], `${type} ${code}`);
    assert.equal(first.terminated, 1, `${type} ${code}`);
    assert.equal(first.onmessage, null);
    // Not respawned for the queued call.
    assert.equal(workers.length, 1, `${type} ${code}`);

    // The next call starts over: nothing the dead worker had is assumed.
    assert.deepEqual(
      await engine.translate("es:c", "en"),
      { text: "R:M:es:c|es>en", source: "es" },
      `${type} ${code}`,
    );
    assert.equal(workers.length, 2, `${type} ${code}`);
    assert.deepEqual(workers[1].types(), [
      "init",
      "detect",
      "load",
      "translate",
    ]);
    assert.equal(workers[1].of("init")[0].wasm, runtimes[1]);
    assert.equal(first.terminated, 1);
  }
});

test("a runtime-gone answer to a request already given up on still replaces the worker", async (t) => {
  const { engine, workers } = setup(t, { hold: ["detect"] });
  const controller = new AbortController();
  const aborted = track(engine.translate("es:A", "en", controller.signal));
  await flush();
  const first = workers[0];
  const detect = first.unanswered("detect");
  controller.abort();
  await flush();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.equal(first.terminated, 0);

  first.deliver({ type: "error", id: detect.id, code: "internal" });
  await flush();
  assert.deepEqual(aborted.outcomes, [reason("aborted")]);
  assert.equal(first.terminated, 1);

  const again = engine.translate("es:B", "en");
  await flush();
  assert.equal(workers.length, 2);
  workers[1].release("detect");
  assert.ok("text" in (await again));
});

/** Start a call on the newest worker and have its runtime die under it. */
async function dieOnce(
  engine: DeviceEngine,
  workers: FakeWorker[],
  how: "internal" | "event",
): Promise<Outcome[]> {
  const call = track(engine.translate("es:A", "en"));
  await flush();
  const worker = workers[workers.length - 1];
  if (how === "event") worker.fail();
  else {
    worker.deliver({
      type: "error",
      id: worker.unanswered("detect").id,
      code: "internal",
    });
  }
  await flush();
  return call.outcomes;
}

test("a worker that keeps dying is left alone for a while", async (t) => {
  let now = 5_000_000;
  const { engine, workers, runtimes } = setup(t, {
    hold: ["detect"],
    now: () => now,
  });

  // Two deaths: each next call still gets a new worker.
  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.deepEqual(await dieOnce(engine, workers, "event"), [reason("failed")]);
  assert.equal(workers.length, 2);
  // The third starts the wait.
  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.equal(workers.length, 3);
  assert.deepEqual(
    workers.map((worker) => worker.terminated),
    [1, 1, 1],
  );

  // Meanwhile a call fails at once: no worker, no runtime bytes.
  assert.deepEqual(await engine.translate("es:B", "en"), reason("failed"));
  now += 59_999;
  assert.deepEqual(await engine.translate("es:B", "en"), reason("failed"));
  assert.equal(workers.length, 3);
  assert.equal(runtimes.length, 3);
  // A call that never needed the worker keeps its own reason.
  assert.deepEqual(await engine.translate("", "en"), reason("empty"));
  assert.deepEqual(
    await engine.translate("en:hi", "fr"),
    reason("unsupported"),
  );
  assert.deepEqual(await engine.translate("en:hi", "it"), reason("no-pack"));

  // The default wait is sixty seconds. After it one worker is tried, and
  // its death starts the wait again without two more.
  now += 1;
  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.equal(workers.length, 4);
  assert.deepEqual(await engine.translate("es:B", "en"), reason("failed"));
  assert.equal(workers.length, 4);

  // A finished translation wipes the slate: three deaths are needed again.
  now += 60_000;
  const good = track(engine.translate("es:C", "en"));
  await flush();
  assert.equal(workers.length, 5);
  workers[4].release("detect");
  await flush();
  await flush();
  assert.deepEqual(good.outcomes, [{ text: "R:M:es:C|es>en", source: "es" }]);

  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.equal(workers.length, 5);
  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.equal(workers.length, 6);
  assert.deepEqual(await dieOnce(engine, workers, "internal"), [
    reason("failed"),
  ]);
  assert.equal(workers.length, 7);
  assert.deepEqual(await engine.translate("es:D", "en"), reason("failed"));
  assert.equal(workers.length, 7);
});

test("the wait after repeated deaths can be set, and a clock running backwards ends it", async (t) => {
  let now = 1_000;
  const { engine, workers } = setup(t, {
    hold: ["detect"],
    now: () => now,
    crashCooldownMs: 500,
  });
  for (let death = 0; death < 3; death++) {
    await dieOnce(engine, workers, "internal");
  }
  now += 499;
  assert.deepEqual(await engine.translate("es:B", "en"), reason("failed"));
  assert.equal(workers.length, 3);
  now -= 100_000;
  const call = engine.translate("es:B", "en");
  await flush();
  assert.equal(workers.length, 4);
  workers[3].release("detect");
  assert.ok("text" in (await call));
});

test("drain while the worker is starting posts nothing and leaves it to finish", async (t) => {
  const { engine, workers } = setup(t, { hold: ["init"] });
  const first = track(engine.translate("es:A", "en"));
  const second = track(engine.translate("es:B", "en"));
  await flush();
  const worker = workers[0];
  assert.deepEqual(worker.types(), ["init"]);

  engine.drain();
  await Promise.resolve();
  assert.deepEqual(first.outcomes, [reason("aborted")]);
  assert.deepEqual(second.outcomes, [reason("aborted")]);
  // A drain would make the worker drop the request that starts it.
  assert.deepEqual(worker.types(), ["init"]);

  // A call made before the worker is up is served by that same worker.
  const after = track(engine.translate("es:C", "en"));
  await flush();
  assert.deepEqual(worker.types(), ["init"]);
  worker.release("init");
  await flush();
  await flush();
  assert.deepEqual(after.outcomes, [{ text: "R:M:es:C|es>en", source: "es" }]);
  assert.equal(workers.length, 1);
  assert.equal(worker.terminated, 0);
  assert.equal(worker.of("init").length, 1);
  assert.deepEqual(texts(worker), ["detect:M:es:C", "translate:M:es:C"]);

  // Once it is up, a drain reaches the worker again.
  engine.drain();
  assert.equal(worker.of("drain").length, 1);
});

test("an idle worker is killed, and the next call starts a new one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, workers, runtimes } = setup(t);
  assert.ok("text" in (await engine.translate("es:A", "en")));
  await flush();
  const first = workers[0];

  // The default is two minutes, counted from the end of the last call.
  t.mock.timers.tick(119_999);
  assert.equal(first.terminated, 0);
  assert.ok("text" in (await engine.translate("es:B", "en")));
  await flush();
  t.mock.timers.tick(119_999);
  assert.equal(first.terminated, 0);
  t.mock.timers.tick(1);
  assert.equal(first.terminated, 1);
  assert.equal(first.onmessage, null);
  assert.equal(workers.length, 1);

  assert.deepEqual(await engine.translate("es:C", "en"), {
    text: "R:M:es:C|es>en",
    source: "es",
  });
  assert.equal(workers.length, 2);
  assert.deepEqual(workers[1].types(), ["init", "detect", "load", "translate"]);
  assert.equal(workers[1].of("init")[0].wasm, runtimes[1]);

  // Idling out is not a failure: it can happen any number of times.
  for (let round = 2; round < 6; round++) {
    await flush();
    t.mock.timers.tick(120_000);
    assert.equal(workers[round - 1].terminated, 1);
    assert.ok("text" in (await engine.translate("es:D", "en")));
    assert.equal(workers.length, round + 1);
  }
});

test("a call still running is never idled out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, workers } = setup(t, {
    hold: ["translate"],
    idleMs: 1_000,
    requestTimeoutMs: 50_000,
  });
  const call = track(engine.translate("es:A", "en"));
  await flush();
  const worker = workers[0];
  t.mock.timers.tick(40_000);
  assert.equal(worker.terminated, 0);
  assert.deepEqual(call.outcomes, []);

  worker.release("translate");
  await flush();
  await flush();
  assert.deepEqual(call.outcomes, [{ text: "R:M:es:A|es>en", source: "es" }]);
  t.mock.timers.tick(999);
  assert.equal(worker.terminated, 0);
  t.mock.timers.tick(1);
  assert.equal(worker.terminated, 1);
});

test("idleMs of zero keeps the worker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, workers } = setup(t, { idleMs: 0 });
  assert.ok("text" in (await engine.translate("es:A", "en")));
  await flush();
  t.mock.timers.tick(100_000_000);
  assert.equal(workers[0].terminated, 0);
  assert.ok("text" in (await engine.translate("es:B", "en")));
  assert.equal(workers.length, 1);
});

test("a worker idles out while the app is hidden; resume starts a new one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let hiddenNow = false;
  const { engine, workers } = setup(t, { isHidden: () => hiddenNow });
  assert.ok("text" in (await engine.translate("es:A", "en")));
  await flush();

  hiddenNow = true;
  const queued = track(engine.translate("es:B", "en"));
  await flush();
  t.mock.timers.tick(120_000);
  assert.equal(workers[0].terminated, 1);
  assert.deepEqual(queued.outcomes, []);
  assert.equal(workers.length, 1);

  hiddenNow = false;
  engine.resume();
  await flush();
  await flush();
  assert.deepEqual(queued.outcomes, [{ text: "R:M:es:B|es>en", source: "es" }]);
  assert.equal(workers.length, 2);
});

test("the idle countdown and the watchdog run on the injected timers", async (t) => {
  const timers = new Map<number, { run: () => void; ms: number }>();
  let nextHandle = 1;
  const { engine, workers } = setup(t, {
    idleMs: 777,
    requestTimeoutMs: 333,
    setTimer: (run, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { run, ms });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  assert.ok("text" in (await engine.translate("es:A", "en")));
  await flush();
  // Every watchdog was disarmed by its answer; the countdown is what is left.
  assert.deepEqual(
    [...timers.values()].map((timer) => timer.ms),
    [777],
  );
  const [stale] = [...timers.values()];

  // A call starting stops the countdown, and its end starts a new one.
  assert.ok("text" in (await engine.translate("es:B", "en")));
  await flush();
  assert.deepEqual(
    [...timers.values()].map((timer) => timer.ms),
    [777],
  );
  const [current] = [...timers.values()];
  assert.notEqual(current, stale);
  // A countdown that was stopped does nothing if it fires anyway.
  stale.run();
  assert.equal(workers[0].terminated, 0);
  current.run();
  assert.equal(workers[0].terminated, 1);

  // The watchdog went through the same pair.
  const { engine: silent, workers: silentWorkers } = setup(t, {
    hold: ["detect"],
    requestTimeoutMs: 333,
    setTimer: (run, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { run, ms });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  timers.clear();
  const stuck = track(silent.translate("es:A", "en"));
  await flush();
  const watchdogs = [...timers.values()].filter((timer) => timer.ms === 333);
  assert.equal(watchdogs.length, 1);
  watchdogs[0].run();
  await flush();
  assert.deepEqual(stuck.outcomes, [reason("failed")]);
  assert.equal(silentWorkers[0].terminated, 1);
});

test("suspend kills the worker, aborts the call in flight and keeps the queue", async (t) => {
  let hiddenNow = false;
  const { engine, workers, runtimes } = setup(t, {
    hold: ["translate"],
    isHidden: () => hiddenNow,
  });
  const inFlight = track(engine.translate("es:A", "en"));
  const waiting = track(engine.translate("es:B", "en"));
  await flush();
  const first = workers[0];
  const translate = first.unanswered("translate");

  // The app goes to the background.
  hiddenNow = true;
  engine.suspend();
  await Promise.resolve();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waiting.outcomes, []);
  assert.equal(first.terminated, 1);
  assert.equal(first.onmessage, null);
  assert.equal(first.onerror, null);

  // Whatever the dead worker still says is dropped, and nothing is
  // started while hidden.
  first.release("translate");
  first.deliver({ type: "translated", id: translate.id, text: "late" });
  await flush();
  await flush();
  assert.deepEqual(inFlight.outcomes, [reason("aborted")]);
  assert.deepEqual(waiting.outcomes, []);
  assert.equal(workers.length, 1);

  hiddenNow = false;
  engine.resume();
  await flush();
  assert.equal(workers.length, 2);
  const second = workers[1];
  second.release("translate");
  await flush();
  await flush();
  assert.deepEqual(waiting.outcomes, [
    { text: "R:M:es:B|es>en", source: "es" },
  ]);
  assert.deepEqual(second.types(), ["init", "detect", "load", "translate"]);
  assert.equal(second.of("init")[0].wasm, runtimes[1]);
  assert.ok(texts(second).every((entry) => entry.endsWith("es:B")));
});

test("suspend with nothing running: calls keep working, any number of times", async (t) => {
  const { engine, workers } = setup(t);
  // No worker yet: nothing to kill.
  engine.suspend();
  assert.equal(workers.length, 0);

  for (let round = 0; round < 5; round++) {
    assert.ok("text" in (await engine.translate("es:A", "en")));
    assert.equal(workers.length, round + 1);
    engine.suspend();
    assert.equal(workers[round].terminated, 1);
    // Killing an already dead worker is not repeated.
    engine.suspend();
    assert.equal(workers[round].terminated, 1);
  }
});

test("suspend while the worker is starting; the queued call starts a new one", async (t) => {
  const { engine, workers } = setup(t, { hold: ["init"] });
  const starting = track(engine.translate("es:A", "en"));
  const queued = track(engine.translate("es:B", "en"));
  await flush();
  engine.suspend();
  await flush();
  assert.deepEqual(starting.outcomes, [reason("aborted")]);
  assert.equal(workers[0].terminated, 1);
  // Not hidden, so the queued call went straight to a new worker.
  assert.equal(workers.length, 2);
  workers[0].release("init");
  workers[1].release("init");
  await flush();
  await flush();
  assert.deepEqual(queued.outcomes, [{ text: "R:M:es:B|es>en", source: "es" }]);
  assert.equal(workers[0].of("detect").length, 0);
});
