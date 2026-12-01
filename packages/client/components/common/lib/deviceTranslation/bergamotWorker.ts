// The on-device translation worker: runs the vendored Bergamot runtime over
// message text and answers the page in the protocol from ./protocol.ts.
//
// The lockdown import below must stay the FIRST statement of this file.
// Imports are evaluated in source order, so the runtime glue (and everything
// else in this worker) only evaluates once every way of moving bytes out of
// the worker is gone. A spec pins the order.
//
// Nothing here loads anything. The runtime binary arrives in the `init`
// message and the model files in `load`; the glue's own URL loader is never
// reached because the binary is handed to it through `instantiateWasm`.
//
// Message text is never logged, thrown or posted anywhere but in a
// `translated` answer. Every failure is an enumerated code, and no caught
// exception is ever read: the runtime's errors can quote what it was given.
import "./workerLockdown.ts";

import { detectLanguage } from "./detectLanguage.ts";
import type {
  WorkerErrorCode,
  WorkerRequest,
  WorkerResponse,
} from "./protocol.ts";
import { DEVICE_MAX_CHARS, isWorkerRequest } from "./protocol.ts";
import type {
  AlignedMemory,
  BergamotHandle,
  BergamotModule,
  BergamotModuleOverrides,
  BlockingService,
  ResponseOptions,
  TranslationModel,
} from "./vendor/bergamot-translator.js";
import createBergamotModule from "./vendor/bergamot-translator.js";

/**
 * Directions kept loaded at once. Each one costs a few hundred megabytes of
 * wasm heap that is never handed back to the system, so a `load` beyond this
 * frees the least recently used direction BEFORE building the new one.
 */
export const MAX_LOADED_DIRECTIONS = 2;

/**
 * Longest text a `translate` or `detect` request may carry, in UTF-16 units.
 * A longer one is refused before it gets anywhere near the runtime.
 *
 * The page caps the message it starts from at DEVICE_MAX_CHARS, but what it
 * sends is that message with its markup masked, and masking can lengthen a
 * text: a protected region as short as two characters becomes a placeholder
 * of up to five. Each region needs a character between it and the next, so
 * three characters of input give at most six, and twice the page's cap
 * covers anything masking can produce.
 */
export const MAX_REQUEST_CHARS = 2 * DEVICE_MAX_CHARS;

/**
 * The matrix-multiply imports the runtime leaves to its embedder, and the
 * runtime's own portable exports that fill them.
 */
const GEMM_FALLBACKS: Readonly<Record<string, string>> = {
  int8_prepare_a: "int8PrepareAFallback",
  int8_prepare_b: "int8PrepareBFallback",
  int8_prepare_b_from_transposed: "int8PrepareBFromTransposedFallback",
  int8_prepare_b_from_quantized_transposed:
    "int8PrepareBFromQuantizedTransposedFallback",
  int8_prepare_bias: "int8PrepareBiasFallback",
  int8_multiply_and_add_bias: "int8MultiplyAndAddBiasFallback",
  int8_select_columns_of_b: "int8SelectColumnsOfBFallback",
};

/**
 * Model settings, one YAML document per direction.
 *
 * `workspace` is in megabytes. This build of the runtime rounds it up to a
 * multiple of 256, so any value below that reserves the same amount; it is
 * kept small so a build that honours it does not reserve more. `alignment`
 * is left out: it is only needed to carry markup through a translation, and
 * the text sent here has its markup masked out already.
 * `mini-batch-words` is the upstream value: at 128 and below the runtime
 * aborts while building the model.
 */
export const MODEL_CONFIG = `beam-size: 1
normalize: 1.0
word-penalty: 0
max-length-break: 128
mini-batch-words: 1024
workspace: 32
max-length-factor: 2.0
skip-cost: true
cpu-threads: 0
quiet: true
quiet-translation: true
gemm-precision: int8shiftAlphaAll
`;

/** Byte alignment the runtime requires for each kind of model file. */
const MODEL_ALIGNMENT = 256;
const SHORTLIST_ALIGNMENT = 64;
const VOCABULARY_ALIGNMENT = 64;

/** Plain text in, plain text out: no markup handling, scores or alignments. */
const PLAIN_TEXT: ResponseOptions = {
  qualityScores: false,
  alignment: false,
  html: false,
};

/**
 * What a language code may look like. Besides refusing junk, this keeps ">"
 * out of the codes, so the `from>to` key of a direction cannot be read two
 * ways.
 */
const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** The only text this module ever puts in an Error. */
const RUNTIME_INCOMPLETE = "runtime-incomplete";

/** Requests that wait their turn. `cancel` and `drain` act on arrival. */
type QueuedRequest = Exclude<WorkerRequest, { type: "cancel" | "drain" }>;

/**
 *   "idle"      no `init` yet
 *   "starting"  `init` is instantiating the runtime
 *   "ready"     the runtime is usable
 *   "failed"    `init` failed; the worker has to be replaced
 *   "dead"      the runtime aborted after it was instantiated; same remedy
 */
type RuntimeState = "idle" | "starting" | "ready" | "failed" | "dead";

export interface WorkerCoreDeps {
  /** Evaluates the runtime glue. One runtime per global scope, ever. */
  createModule: (overrides: BergamotModuleOverrides) => BergamotModule;
  detect: (text: string) => { lang: string | null; confidence: number };
  post: (response: WorkerResponse, transfer?: Transferable[]) => void;
  /**
   * Runs `run` in a later task. Queued work goes through this between
   * requests, so a `cancel` or `drain` that is already waiting to be
   * delivered is seen before the next request starts. Defaults to a
   * zero-delay timer.
   */
  defer?: (run: () => void) => void;
}

export interface WorkerCore {
  handle(message: unknown): void;
}

const failure = (id: number, code: WorkerErrorCode): WorkerResponse => ({
  type: "error",
  id,
  code,
});

/** The id to answer a malformed message with: its own if usable, else 0. */
function replyId(message: unknown): number {
  try {
    if (typeof message === "object" && message !== null) {
      const id: unknown = Reflect.get(message, "id");
      if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
        return id;
      }
    }
  } catch {
    // A value that throws when read has no usable id.
  }
  return 0;
}

const directionKey = (from: string, to: string): string => `${from}>${to}`;

/**
 * All of the worker's behaviour, with the runtime, the detector and the
 * channel to the page passed in so a spec can drive it without a Worker.
 *
 * Requests are answered strictly in arrival order, one at a time, with one
 * answer per request id:
 *
 * - A malformed message is answered at once with `bad-request`.
 * - `cancel` and `drain` act on the queue the moment they arrive, in any
 *   state. They can only drop requests that have not started.
 * - `drain` answers each dropped request with `cancelled`, then itself with
 *   `drained`.
 * - `cancel` answers the dropped request with `cancelled`. The protocol has
 *   no acknowledgement of its own for a `cancel`, so the `cancel` request is
 *   closed with `cancelled` as well, whether or not its target was still
 *   queued. That is the one code the page treats as "given up on, not a
 *   failure", and the page does not wait for it.
 * - Everything else waits in the queue. Before `init` has succeeded it is
 *   answered `not-ready`; a second `init` is a `bad-request`.
 * - Once the runtime has aborted every request is answered `internal`, the
 *   one it aborted under included, whatever that request made of the
 *   failure itself. `internal` is what tells the page to replace the worker,
 *   and an aborted runtime is a heap of hundreds of megabytes that will
 *   never answer anything again.
 */
export function createWorkerCore(deps: WorkerCoreDeps): WorkerCore {
  const defer =
    deps.defer ??
    ((run: () => void): void => {
      setTimeout(run, 0);
    });

  let state: RuntimeState = "idle";
  let runtime: BergamotModule | null = null;
  let service: BlockingService | null = null;
  /** Loaded directions, least recently used first. */
  const loaded = new Map<string, TranslationModel>();
  let queue: QueuedRequest[] = [];
  /** True from the moment work is scheduled until the queue runs dry. */
  let pumping = false;

  /**
   * Asked through a function because the abort hook changes the state from
   * inside calls into the runtime, where the compiler cannot see it happen.
   */
  const isDead = (): boolean => state === "dead";

  function send(response: WorkerResponse): void {
    try {
      deps.post(response);
    } catch {
      // The page is gone or refused the message; nobody is left to tell.
    }
  }

  /** Frees a native object. A runtime that has aborted refuses every call. */
  function free(handle: BergamotHandle): void {
    if (isDead()) return;
    try {
      handle.delete();
    } catch {
      // Nothing to do about memory the runtime will not take back.
    }
  }

  /** Frees whatever `handles` collected, newest first. */
  function freeAll(handles: BergamotHandle[]): void {
    for (let index = handles.length - 1; index >= 0; index--) {
      free(handles[index]);
    }
  }

  function release(key: string): void {
    const model = loaded.get(key);
    if (model === undefined) return;
    loaded.delete(key);
    free(model);
  }

  /**
   * The runtime hit a fatal error. Its heap can no longer be trusted, so
   * nothing is freed: the references are dropped and the page replaces the
   * worker.
   */
  function died(): void {
    state = "dead";
    loaded.clear();
    service = null;
    runtime = null;
  }

  /** Resolves true once the runtime is instantiated and usable. */
  function start(wasm: ArrayBuffer): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      const gemm: Record<string, (...args: number[]) => unknown> = {};
      for (const [name, fallback] of Object.entries(GEMM_FALLBACKS)) {
        gemm[name] = (...args) => {
          const target = runtime?.asm[fallback];
          if (typeof target !== "function") throw new Error(RUNTIME_INCOMPLETE);
          return target(...args);
        };
      }

      const overrides: BergamotModuleOverrides = {
        // Runtime output can quote the text it was given. It goes nowhere.
        print: () => {},
        printErr: () => {},
        onAbort: () => {
          if (settled) died();
          else settle(false);
        },
        onRuntimeInitialized: () => settle(true),
        instantiateWasm: (imports, receiveInstance) => {
          WebAssembly.instantiate(wasm, { ...imports, wasm_gemm: gemm }).then(
            ({ instance }) => {
              try {
                receiveInstance(instance);
              } catch {
                settle(false);
              }
            },
            () => settle(false),
          );
          // An empty object tells the glue the instance arrives later.
          return {};
        },
      };

      try {
        runtime = deps.createModule(overrides);
      } catch {
        settle(false);
      }
    });
  }

  async function init(
    request: Extract<QueuedRequest, { type: "init" }>,
  ): Promise<WorkerResponse> {
    // Also covers an `init` after a failed one: the glue leaves its exports
    // on the global scope, so a scope can host a single attempt.
    if (state !== "idle") return failure(request.id, "bad-request");
    state = "starting";
    try {
      const started = await start(request.wasm);
      const module = runtime;
      if (started && module !== null) {
        // No translation cache: it would keep message text in memory.
        const built = new module.BlockingService({ cacheSize: 0 });
        if (!isDead()) {
          service = built;
          state = "ready";
          return { type: "ready", id: request.id };
        }
      }
    } catch {
      // Falls through to the failure below.
    }
    // An abort while the service was being built has settled everything
    // already, and must not be downgraded to a start that merely failed.
    if (!isDead()) {
      state = "failed";
      service = null;
      runtime = null;
    }
    return failure(request.id, "wasm-init-failed");
  }

  /** Copies one model file onto the wasm heap. */
  function stage(
    module: BergamotModule,
    bytes: ArrayBuffer,
    alignment: number,
    handles: BergamotHandle[],
  ): AlignedMemory {
    const memory = new module.AlignedMemory(bytes.byteLength, alignment);
    handles.push(memory);
    // The view is detached as soon as the heap grows: fill it at once.
    memory.getByteArrayView().set(new Uint8Array(bytes));
    return memory;
  }

  function load(
    module: BergamotModule,
    request: Extract<QueuedRequest, { type: "load" }>,
  ): WorkerResponse {
    const { model, lex, vocab } = request.buffers;
    // An empty file is never a model, and the runtime aborts on one.
    if (
      model.byteLength === 0 ||
      lex.byteLength === 0 ||
      vocab.byteLength === 0
    ) {
      return failure(request.id, "model-load-failed");
    }

    const key = directionKey(request.from, request.to);
    // Make room first. The wasm heap only ever grows, so building the new
    // direction beside the one it replaces would raise the high-water mark
    // for the rest of the worker's life.
    release(key);
    while (loaded.size >= MAX_LOADED_DIRECTIONS) {
      const oldest = loaded.keys().next();
      if (oldest.done) break;
      release(oldest.value);
    }

    // The model takes the CONTENTS of the staged files and leaves the
    // handles empty. The handles themselves are still ours to free, whether
    // or not the model was built.
    const handles: BergamotHandle[] = [];
    try {
      const vocabularies = new module.AlignedMemoryList();
      handles.push(vocabularies);
      const modelMemory = stage(module, model, MODEL_ALIGNMENT, handles);
      const shortlist = stage(module, lex, SHORTLIST_ALIGNMENT, handles);
      vocabularies.push_back(
        stage(module, vocab, VOCABULARY_ALIGNMENT, handles),
      );
      loaded.set(
        key,
        new module.TranslationModel(
          MODEL_CONFIG,
          modelMemory,
          shortlist,
          vocabularies,
          null,
        ),
      );
      return { type: "loaded", id: request.id };
    } catch {
      return failure(request.id, "model-load-failed");
    } finally {
      // The list goes first: it points at the vocabulary it was given.
      const [vocabularies, ...memories] = handles;
      if (vocabularies !== undefined) free(vocabularies);
      freeAll(memories);
    }
  }

  function translate(
    module: BergamotModule,
    translator: BlockingService,
    request: Extract<QueuedRequest, { type: "translate" }>,
  ): WorkerResponse {
    const key = directionKey(request.from, request.to);
    const model = loaded.get(key);
    if (model === undefined) return failure(request.id, "model-missing");
    // Moves the direction to the most recently used end.
    loaded.delete(key);
    loaded.set(key, model);
    if (request.text === "") {
      return { type: "translated", id: request.id, text: "" };
    }

    const handles: BergamotHandle[] = [];
    try {
      const input = new module.VectorString();
      handles.push(input);
      input.push_back(request.text);
      const options = new module.VectorResponseOptions();
      handles.push(options);
      options.push_back(PLAIN_TEXT);
      const responses = translator.translate(model, input, options);
      handles.push(responses);
      if (responses.size() !== 1) {
        return failure(request.id, "translate-failed");
      }
      // Reading an element hands back a copy that has to be freed too.
      const response = responses.get(0);
      handles.push(response);
      const text: unknown = response.getTranslatedText();
      if (typeof text !== "string") {
        return failure(request.id, "translate-failed");
      }
      return { type: "translated", id: request.id, text };
    } catch {
      return failure(request.id, "translate-failed");
    } finally {
      freeAll(handles);
    }
  }

  function detect(
    request: Extract<QueuedRequest, { type: "detect" }>,
  ): WorkerResponse {
    try {
      const found: unknown = deps.detect(request.text);
      if (typeof found !== "object" || found === null) {
        return failure(request.id, "detect-failed");
      }
      const lang: unknown = Reflect.get(found, "lang");
      const confidence: unknown = Reflect.get(found, "confidence");
      if (
        (lang !== null && typeof lang !== "string") ||
        typeof confidence !== "number" ||
        !Number.isFinite(confidence)
      ) {
        return failure(request.id, "detect-failed");
      }
      // Rebuilt field by field: nothing else the detector returns is posted.
      return { type: "detected", id: request.id, lang, confidence };
    } catch {
      return failure(request.id, "detect-failed");
    }
  }

  /** Runs one request that needs the runtime to be up. */
  function serve(
    request: Exclude<QueuedRequest, { type: "init" }>,
  ): WorkerResponse {
    if (isDead()) return failure(request.id, "internal");
    const module = runtime;
    const translator = service;
    if (state !== "ready" || module === null || translator === null) {
      return failure(request.id, "not-ready");
    }
    switch (request.type) {
      case "load":
        return load(module, request);
      case "unload":
        release(directionKey(request.from, request.to));
        return { type: "unloaded", id: request.id };
      case "translate":
        return translate(module, translator, request);
      case "detect":
        return detect(request);
    }
  }

  /**
   * What a request that has run is answered with. If the runtime aborted
   * while serving it, the request's own conclusion is replaced: a code for
   * an ordinary failure would leave the page holding on to a dead worker,
   * and the next, unrelated request would be the one to find out.
   */
  function verdict(id: number, response: WorkerResponse): WorkerResponse {
    return isDead() ? failure(id, "internal") : response;
  }

  function finish(response: WorkerResponse): void {
    send(response);
    if (queue.length > 0) defer(pump);
    else pumping = false;
  }

  function pump(): void {
    const request = queue.shift();
    if (request === undefined) {
      pumping = false;
      return;
    }
    if (request.type === "init") {
      void init(request).then(
        (response) => finish(verdict(request.id, response)),
        () =>
          finish(verdict(request.id, failure(request.id, "wasm-init-failed"))),
      );
      return;
    }
    let response: WorkerResponse;
    try {
      response = serve(request);
    } catch {
      response = failure(request.id, "internal");
    }
    finish(verdict(request.id, response));
  }

  /**
   * Language codes and text length are checked here: the protocol only says
   * "a string".
   */
  function wellFormed(request: WorkerRequest): boolean {
    switch (request.type) {
      case "load":
      case "unload":
        return (
          LANGUAGE_CODE.test(request.from) && LANGUAGE_CODE.test(request.to)
        );
      case "translate":
        return (
          LANGUAGE_CODE.test(request.from) &&
          LANGUAGE_CODE.test(request.to) &&
          request.text.length <= MAX_REQUEST_CHARS
        );
      case "detect":
        return request.text.length <= MAX_REQUEST_CHARS;
      default:
        return true;
    }
  }

  function accept(message: unknown): void {
    if (!isWorkerRequest(message) || !wellFormed(message)) {
      send(failure(replyId(message), "bad-request"));
      return;
    }
    if (message.type === "drain") {
      const dropped = queue;
      queue = [];
      for (const request of dropped) send(failure(request.id, "cancelled"));
      send({ type: "drained", id: message.id });
      return;
    }
    if (message.type === "cancel") {
      const kept: QueuedRequest[] = [];
      for (const request of queue) {
        if (request.id === message.target) {
          send(failure(request.id, "cancelled"));
        } else {
          kept.push(request);
        }
      }
      queue = kept;
      // See the note on `cancel` above createWorkerCore.
      send(failure(message.id, "cancelled"));
      return;
    }
    queue.push(message);
    if (!pumping) {
      pumping = true;
      defer(pump);
    }
  }

  return {
    handle(message: unknown): void {
      try {
        accept(message);
      } catch {
        // An escaped error would reach the page as an error event, and an
        // error event carries a message.
        send(failure(replyId(message), "internal"));
      }
    },
  };
}

/** The slice of a dedicated worker's global scope that this file uses. */
interface OwnerChannel {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: WorkerResponse, transfer: Transferable[]): void;
  addEventListener(
    type: "error" | "unhandledrejection",
    listener: (event: { preventDefault(): void }) => void,
  ): void;
}

/**
 * The global scope when this is a real worker, otherwise null. The page and
 * plain node both answer null, so importing this file there (a spec does)
 * starts nothing. Looked up by name because the constructor is only declared
 * where the worker type library is loaded.
 */
function ownerChannel(): OwnerChannel | null {
  const constructor: unknown = Reflect.get(globalThis, "WorkerGlobalScope");
  if (typeof constructor !== "function") return null;
  if (!(globalThis instanceof constructor)) return null;
  return globalThis as unknown as OwnerChannel;
}

const owner = ownerChannel();
if (owner !== null) {
  // Anything that escapes inside the worker ends here. Left alone, an
  // uncaught error or rejection is reported by the browser and forwarded to
  // the page as an error event, and both carry a message that can quote the
  // text being translated. The event is never read; the page is told with a
  // bare code, on an id no request uses, that the worker is to be replaced.
  const swallow = (event: { preventDefault(): void }): void => {
    try {
      event.preventDefault();
    } catch {
      // Not an event that can be cancelled.
    }
    try {
      owner.postMessage(failure(0, "internal"), []);
    } catch {
      // The page is gone.
    }
  };
  owner.addEventListener("error", swallow);
  owner.addEventListener("unhandledrejection", swallow);

  const core = createWorkerCore({
    createModule: createBergamotModule,
    detect: detectLanguage,
    post: (response, transfer) => owner.postMessage(response, transfer ?? []),
  });
  owner.onmessage = (event) => core.handle(event.data);
}
