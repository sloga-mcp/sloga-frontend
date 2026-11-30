/**
 * The page side of on-device translation: a queue in front of one worker.
 *
 * The text handed to `translate` is often a decrypted message, so the queue
 * is treated as a place plaintext lives:
 *
 * - **A call settles exactly once, and settling drops its text.** The job's
 *   fields are cleared on the spot, so a finished, aborted or drained call
 *   leaves nothing to read even while the worker is still busy for it.
 * - **`drain()` and `terminate()` answer every call with `aborted`**, the
 *   waiting ones and the one in flight, and forget its request id, so a reply
 *   the worker sends afterwards matches nothing and is dropped.
 * - **Nothing here logs or throws.** A failure is a reason from the router's
 *   fixed list, and a worker error event is swallowed, because its message
 *   could quote the input.
 *
 * The worker is not trusted to be well-behaved either. Every message from it
 * is shape-checked, and a malformed one, an error event or a request left
 * unanswered past the watchdog all end the same way: the worker is killed and
 * everything pending fails. Everything, not only the call in flight, so a
 * worker that cannot start is not respawned once per queued call; the next
 * `translate` gets a fresh one. A worker that reports its runtime gone
 * (`internal`, `not-ready`) is replaced the same way: a runtime that ran out
 * of memory answers nothing else for the rest of its life. Three such deaths
 * with no finished translation between them stop the respawning for a while,
 * so a device that cannot hold a model does not spin up one runtime per
 * message.
 *
 * Memory is the other thing managed here. A loaded direction costs hundreds
 * of megabytes of wasm heap, and that heap never shrinks: the only way to
 * give it back is to kill the worker. So the worker is killed once no call
 * has run for a while, and `suspend()` kills it on request; either way the
 * next call starts a new one.
 *
 * Scheduling is one call at a time, newest first: the newest row is the one
 * on screen. A call is detect, load what is missing, translate; a pair with
 * neither side in the pivot language is two translations through it. With
 * room for two directions both are loaded before the first one runs, so a
 * missing second pack costs no translation at all. With room for one, the
 * first direction is unloaded before the second is loaded, and the text in
 * the pivot language lives on the job between the two, cleared with the rest.
 */
import type { DeviceEngine, SkipReason } from "../translation.ts";
import { hasTranslatableText, maskMarkup } from "./maskMarkup.ts";
import {
  type ModelBuffers,
  type PackSource,
  type WorkerLike,
  type WorkerRequest,
  type WorkerResponse,
  DEVICE_MAX_CHARS,
  isWorkerResponse,
  PIVOT_LANGUAGE,
} from "./protocol.ts";

export interface DeviceEngineDeps {
  createWorker: () => WorkerLike;
  /** The bundled runtime. Called once per spawn: the bytes are transferred. */
  loadRuntime: () => Promise<ArrayBuffer>;
  packs: PackSource;
  /** Default: the real one */
  mask?: typeof maskMarkup;
  /** Whether masked text has anything left to translate. Default: the real one */
  hasText?: typeof hasTranslatableText;
  /** While true no call is started. Default: never hidden */
  isHidden?: () => boolean;
  /**
   * Directions kept loaded in the worker, 1 or 2 (anything else is clamped).
   * Default 2. With 1, a pair through the pivot language loads its two
   * directions one after the other.
   */
  maxLoaded?: number;
  /** How long the worker may take to answer one request. Default 30 s */
  requestTimeoutMs?: number;
  /**
   * The worker is killed once no call has run for this long, which is the
   * only way to hand its memory back. Default 2 min; 0 keeps it forever.
   */
  idleMs?: number;
  /** How long a worker that keeps dying is left alone. Default 60 s */
  crashCooldownMs?: number;
  /** Milliseconds, only ever compared with itself. Default: `Date.now` */
  now?: () => number;
  /** Default: `setTimeout` */
  setTimer?: (run: () => void, ms: number) => unknown;
  /** Takes what `setTimer` returned. Default: `clearTimeout` */
  clearTimer?: (handle: unknown) => void;
}

/** What `createDeviceEngine` returns. */
export type DeviceTranslationEngine = DeviceEngine & {
  /** Start waiting calls that were held back while the app was hidden. */
  resume(): void;
  /**
   * Kill the worker now to free its memory, e.g. when the app goes to the
   * background. The call in flight answers `aborted`; waiting calls stay
   * queued, and the next one to run starts a new worker.
   */
  suspend(): void;
};

/**
 * Loading a model on a phone can take many seconds, so the watchdog only
 * catches a worker that has stopped answering altogether.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const DEFAULT_IDLE_MS = 120_000;

const DEFAULT_CRASH_COOLDOWN_MS = 60_000;

/** Worker deaths in a row, with no finished translation, before backing off. */
const MAX_CRASHES = 3;

const MIN_LOADED = 1;

/** The worker itself never holds more than two directions. */
const MAX_LOADED = 2;

type Outcome = { text: string; source: string } | { reason: SkipReason };

/**
 * One `translate` call. Every field that can reach the text is nullable so
 * that settling can clear it.
 */
interface Job {
  /** What the next request sends: the masked text, then the pivot text */
  text: string | null;
  restore: ((translated: string) => string | null) | null;
  target: string;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
  resolve: ((outcome: Outcome) => void) | null;
  settled: boolean;
  /** The request carrying this job's text right now, if one is in flight */
  requestId: number | null;
}

/** A request the worker still owes an answer to. It holds no text. */
interface Pending {
  expect: WorkerResponse["type"];
  /** `null`: the request was given up on and no answer will be used */
  resolve: (reply: WorkerResponse | null) => void;
  timer: unknown;
}

type LoadState = "ok" | "no-pack" | "failed";

const directionKey = (from: string, to: string): string => `${from}>${to}`;

/** The reason for a request that did not get the answer it asked for. */
function failureReason(reply: WorkerResponse | null): SkipReason {
  if (reply?.type === "error") {
    if (reply.code === "cancelled") return "aborted";
    if (reply.code === "model-missing") return "no-pack";
  }
  return "failed";
}

function createJob(
  text: string,
  restore: (translated: string) => string | null,
  target: string,
  signal: AbortSignal | undefined,
  resolve: (outcome: Outcome) => void,
): Job {
  return {
    text,
    restore,
    target,
    signal: signal ?? null,
    onAbort: null,
    resolve,
    settled: false,
    requestId: null,
  };
}

/** A usable duration from a caller, or the default. */
function duration(value: unknown, fallback: number, min: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min
    ? value
    : fallback;
}

export function createDeviceEngine(
  deps: DeviceEngineDeps,
): DeviceTranslationEngine {
  const mask = deps.mask ?? maskMarkup;
  const hasText = deps.hasText ?? hasTranslatableText;
  const maxLoaded =
    typeof deps.maxLoaded === "number" && Number.isFinite(deps.maxLoaded)
      ? Math.min(MAX_LOADED, Math.max(MIN_LOADED, Math.floor(deps.maxLoaded)))
      : MAX_LOADED;
  const timeoutMs = duration(
    deps.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1,
  );
  const idleMs = duration(deps.idleMs, DEFAULT_IDLE_MS, 0);
  const cooldownMs = duration(
    deps.crashCooldownMs,
    DEFAULT_CRASH_COOLDOWN_MS,
    0,
  );
  // The globals are looked up per call, not captured, so they can be faked.
  const setTimer =
    deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer =
    deps.clearTimer ??
    ((handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  let worker: WorkerLike | null = null;
  /** The current worker has answered `init`. */
  let ready = false;
  /** Directions loaded in the current worker, least recently used first. */
  let loaded: string[] = [];
  /** Never reset, so an id from a dead worker cannot match a new request. */
  let nextId = 1;
  const pending = new Map<number, Pending>();
  /** Calls not started yet, oldest first; the last one runs next. */
  const waiting: Job[] = [];
  /** The call being worked on. It keeps the slot until its run unwinds. */
  let active: Job | null = null;
  /** Worker deaths since the last call that got its translation. */
  let crashes = 0;
  /** When the worker last died once too often; `null` when not backing off. */
  let blockedAt: number | null = null;
  /** Identifies the idle countdown in force; `null` when none is. */
  let idleArmed: object | null = null;
  let idleTimer: unknown = null;

  function hidden(): boolean {
    try {
      return deps.isHidden?.() === true;
    } catch {
      return false;
    }
  }

  function installed(lang: string): boolean {
    try {
      return deps.packs.installedLanguages().includes(lang);
    } catch {
      return false;
    }
  }

  /**
   * Why a language that is not installed cannot be used. Only a language
   * with a pack on offer is worth a "download it" hint; for any other there
   * is nothing to download.
   */
  function missingReason(lang: string): SkipReason {
    try {
      return deps.packs.offeredLanguages().includes(lang)
        ? "no-pack"
        : "unsupported";
    } catch {
      return "unsupported";
    }
  }

  function clock(): number {
    try {
      return deps.now ? deps.now() : Date.now();
    } catch {
      return 0;
    }
  }

  /** True while a worker that kept dying is being left alone. */
  function coolingDown(): boolean {
    if (blockedAt === null) return false;
    const elapsed = clock() - blockedAt;
    // A clock that went backwards ends the wait rather than stretching it.
    if (elapsed >= 0 && elapsed < cooldownMs) return true;
    blockedAt = null;
    return false;
  }

  function disarmIdle(): void {
    if (idleArmed === null) return;
    idleArmed = null;
    const handle = idleTimer;
    idleTimer = null;
    try {
      clearTimer(handle);
    } catch {
      // If it fires anyway it finds it is no longer the armed one.
    }
  }

  /** Start counting towards killing a worker nobody is using. */
  function armIdle(): void {
    if (idleMs === 0 || idleArmed !== null || !worker) return;
    const armed = {};
    idleArmed = armed;
    try {
      idleTimer = setTimer(() => {
        if (idleArmed !== armed) return;
        idleArmed = null;
        idleTimer = null;
        if (!active) killWorker();
      }, idleMs);
    } catch {
      idleArmed = null;
    }
  }

  /** Answer a call, once, and let go of everything that reaches its text. */
  function settle(job: Job, outcome: Outcome): void {
    if (job.settled) return;
    job.settled = true;
    const resolve = job.resolve;
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener("abort", job.onAbort);
    }
    job.text = null;
    job.restore = null;
    job.signal = null;
    job.onAbort = null;
    job.resolve = null;
    resolve?.(outcome);
  }

  function settleAll(reason: SkipReason): void {
    for (const job of waiting.splice(0)) settle(job, { reason });
    if (active) settle(active, { reason });
  }

  /** Give up on one request: whatever the worker answers is dropped. */
  function forget(id: number): boolean {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    clearTimer(entry.timer);
    entry.resolve(null);
    return true;
  }

  function killWorker(): void {
    const dead = worker;
    worker = null;
    ready = false;
    loaded = [];
    disarmIdle();
    for (const id of [...pending.keys()]) forget(id);
    if (!dead) return;
    dead.onmessage = null;
    dead.onerror = null;
    try {
      dead.terminate();
    } catch {
      // Already gone.
    }
  }

  /**
   * The worker misbehaved or its runtime is gone: kill it and fail every
   * call, queued ones too. The next call starts a new worker, unless this
   * keeps happening.
   */
  function crash(): void {
    const had = worker !== null;
    killWorker();
    settleAll("failed");
    if (!had) return;
    crashes++;
    if (crashes >= MAX_CRASHES) blockedAt = clock();
  }

  function receive(data: unknown): void {
    if (!isWorkerResponse(data)) {
      crash();
      return;
    }
    // The worker's two ways of saying its runtime is unusable. It says so to
    // every request from then on, whichever one this answers.
    if (
      data.type === "error" &&
      (data.code === "internal" || data.code === "not-ready")
    ) {
      crash();
      return;
    }
    const entry = pending.get(data.id);
    // Settled, given up on, or never asked: not ours to act on.
    if (!entry) return;
    pending.delete(data.id);
    clearTimer(entry.timer);
    entry.resolve(
      data.type === entry.expect || data.type === "error"
        ? data
        : // An answer of the wrong kind is no answer.
          null,
    );
  }

  function spawn(): WorkerLike {
    const created = deps.createWorker();
    created.onmessage = (event) => {
      // A message from a worker that was already replaced.
      if (worker !== created) return;
      receive((event as { data?: unknown } | null)?.data);
    };
    created.onerror = (event) => {
      // Unhandled, the event reaches the console and error reporting, and
      // its message may quote the text being translated.
      try {
        event.preventDefault();
      } catch {
        // Not a real event.
      }
      if (worker !== created) return;
      crash();
    };
    worker = created;
    return created;
  }

  /**
   * Post a request and wait for its answer. Resolves `null` when the request
   * was given up on or the worker died. With `job`, the request carries that
   * job's text and is the one cancelled if the job is aborted.
   */
  function call(
    build: (id: number) => WorkerRequest,
    expect: WorkerResponse["type"],
    transfer?: Transferable[],
    job?: Job,
  ): Promise<WorkerResponse | null> {
    const target = worker;
    if (!target) return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        if (pending.has(id)) crash();
      }, timeoutMs);
      pending.set(id, { expect, resolve, timer });
      if (job) job.requestId = id;
      try {
        if (transfer) target.postMessage(build(id), transfer);
        else target.postMessage(build(id));
      } catch {
        crash();
      }
    });
  }

  /** Post a request whose answer nothing waits for. */
  function notify(build: (id: number) => WorkerRequest): void {
    const target = worker;
    if (!target) return;
    try {
      target.postMessage(build(nextId++));
    } catch {
      crash();
    }
  }

  /** One call was aborted by its signal. */
  function abortJob(job: Job): void {
    const id = job.requestId;
    job.requestId = null;
    const index = waiting.indexOf(job);
    if (index !== -1) waiting.splice(index, 1);
    settle(job, { reason: "aborted" });
    if (id !== null && forget(id)) {
      notify((cancelId) => ({ type: "cancel", id: cancelId, target: id }));
    }
  }

  /** Make sure a worker exists and has its runtime. False: every call failed or the job is over. */
  async function ensureReady(job: Job): Promise<boolean> {
    if (worker && ready) return true;
    // A worker that never finished starting is not reused.
    if (worker) killWorker();

    let bytes: ArrayBuffer;
    try {
      bytes = await deps.loadRuntime();
    } catch {
      settleAll("failed");
      return false;
    }
    if (job.settled) return false;
    if (!(bytes instanceof ArrayBuffer)) {
      settleAll("failed");
      return false;
    }

    let created: WorkerLike;
    try {
      created = spawn();
    } catch {
      settleAll("failed");
      return false;
    }
    const reply = await call(
      (id) => ({ type: "init", id, wasm: bytes }),
      "ready",
      [bytes],
    );
    // Killed while starting; whoever killed it settled the calls.
    if (worker !== created) return false;
    if (reply?.type !== "ready") {
      crash();
      return false;
    }
    ready = true;
    return true;
  }

  /**
   * Make sure one direction is loaded in the worker, unloading the least
   * recently used one first when the worker is full. `keep` lists directions
   * the current call needs and that must not be the one unloaded.
   */
  async function ensureLoaded(
    job: Job,
    from: string,
    to: string,
    keep: readonly string[],
  ): Promise<LoadState> {
    const key = directionKey(from, to);
    const at = loaded.indexOf(key);
    if (at !== -1) {
      loaded.splice(at, 1);
      loaded.push(key);
      return "ok";
    }

    let buffers: ModelBuffers | null;
    try {
      buffers = await deps.packs.loadDirection(from, to);
    } catch {
      return "failed";
    }
    if (job.settled) return "failed";
    if (!buffers) return "no-pack";
    const target = worker;
    if (!target) return "failed";

    while (loaded.length >= maxLoaded) {
      const victim = loaded.find((candidate) => !keep.includes(candidate));
      if (victim === undefined) break;
      // Dropped from the list first: if the unload fails, the direction is
      // loaded again rather than trusted.
      loaded.splice(loaded.indexOf(victim), 1);
      const [victimFrom, victimTo] = victim.split(">");
      const unloaded = await call(
        (id) => ({ type: "unload", id, from: victimFrom, to: victimTo }),
        "unloaded",
      );
      if (worker !== target || unloaded?.type !== "unloaded") return "failed";
    }
    if (job.settled) return "failed";

    const reply = await call(
      (id) => ({ type: "load", id, from, to, buffers }),
      "loaded",
      [buffers.model, buffers.lex, buffers.vocab],
    );
    if (worker !== target) return "failed";
    if (reply?.type !== "loaded") return "failed";
    loaded.push(key);
    return "ok";
  }

  /**
   * Send the job's text through one loaded direction and put the answer back
   * on the job. Resolves `null` when that worked, otherwise the reason it did
   * not; the caller checks first whether the job was settled meanwhile.
   */
  async function translateHop(
    job: Job,
    from: string,
    to: string,
    keep: readonly string[],
  ): Promise<SkipReason | null> {
    for (let attempt = 0; ; attempt++) {
      const reply = await call(
        (id) => ({ type: "translate", id, from, to, text: job.text ?? "" }),
        "translated",
        undefined,
        job,
      );
      job.requestId = null;
      if (job.settled) return "aborted";
      if (reply?.type === "translated") {
        job.text = reply.text;
        return null;
      }
      if (reply?.type !== "error" || reply.code !== "model-missing") {
        return failureReason(reply);
      }
      // The worker does not have a direction this side counted as loaded:
      // an unload was cancelled on its way, or the worker made room on its
      // own. One reload settles which of the two is right.
      const at = loaded.indexOf(directionKey(from, to));
      if (at !== -1) loaded.splice(at, 1);
      if (attempt > 0) return "no-pack";
      const state = await ensureLoaded(job, from, to, keep);
      if (job.settled) return "aborted";
      if (state !== "ok") return state;
    }
  }

  /**
   * Work one call through. The text is read from the job at the moment a
   * request is built and never copied into a local, so clearing the job is
   * enough to drop it even while this function is suspended.
   */
  async function run(job: Job): Promise<void> {
    if (!(await ensureReady(job))) return;
    if (job.settled) return;

    const detected = await call(
      (id) => ({ type: "detect", id, text: job.text ?? "" }),
      "detected",
      undefined,
      job,
    );
    job.requestId = null;
    if (job.settled) return;
    if (detected?.type !== "detected") {
      settle(job, { reason: failureReason(detected) });
      return;
    }

    const source = detected.lang;
    const target = job.target;
    if (source === null) return settle(job, { reason: "unsupported" });
    if (source === target) return settle(job, { reason: "same-language" });
    if (source !== PIVOT_LANGUAGE && !installed(source)) {
      return settle(job, { reason: missingReason(source) });
    }

    const hops: [string, string][] =
      source === PIVOT_LANGUAGE || target === PIVOT_LANGUAGE
        ? [[source, target]]
        : [
            [source, PIVOT_LANGUAGE],
            [PIVOT_LANGUAGE, target],
          ];
    const keys = hops.map(([from, to]) => directionKey(from, to));
    const together = hops.length <= maxLoaded;

    if (together) {
      // Every direction before any translation: a pair that cannot finish
      // should not have its first half translated.
      for (const [from, to] of hops) {
        const state = await ensureLoaded(job, from, to, keys);
        if (job.settled) return;
        if (state !== "ok") return settle(job, { reason: state });
      }
    }

    for (const [index, [from, to]] of hops.entries()) {
      // Without room for the whole route each direction is loaded when its
      // turn comes, which unloads the one before it first.
      const keep = together ? keys : [keys[index]];
      if (!together) {
        const state = await ensureLoaded(job, from, to, keep);
        if (job.settled) return;
        if (state !== "ok") return settle(job, { reason: state });
      }
      const failed = await translateHop(job, from, to, keep);
      if (job.settled) return;
      if (failed !== null) return settle(job, { reason: failed });
    }
    // The runtime got a call all the way through: earlier deaths are history.
    crashes = 0;

    let restored: string | null = null;
    try {
      restored =
        job.restore !== null && job.text !== null
          ? job.restore(job.text)
          : null;
    } catch {
      restored = null;
    }
    settle(
      job,
      typeof restored === "string"
        ? { text: restored, source }
        : { reason: "failed" },
    );
  }

  /** Start the newest waiting call, unless one is running or the app is hidden. */
  function pump(): void {
    if (active) return;
    if (waiting.length === 0 || hidden()) {
      armIdle();
      return;
    }
    const job = waiting.pop();
    if (!job) return;
    disarmIdle();
    active = job;
    void run(job)
      .catch(() => undefined)
      .then(() => {
        // A run that ended without an answer still owes one.
        settle(job, { reason: "failed" });
        if (active === job) active = null;
        pump();
      });
  }

  return {
    translate(text, target, signal) {
      return new Promise<Outcome>((resolve) => {
        const skip = (reason: SkipReason) => resolve({ reason });
        if (signal?.aborted) return skip("aborted");
        if (typeof text !== "string" || text.trim() === "") {
          return skip("empty");
        }
        if (text.length > DEVICE_MAX_CHARS) return skip("too-long");
        if (typeof target !== "string" || target === "") return skip("failed");
        if (target !== PIVOT_LANGUAGE && !installed(target)) {
          return skip(missingReason(target));
        }
        // The worker died several times running; give the device a rest
        // instead of starting another runtime for every message.
        if (coolingDown()) return skip("failed");

        let job: Job;
        try {
          const masked = mask(text);
          if (
            typeof masked?.masked !== "string" ||
            typeof masked.restore !== "function"
          ) {
            return skip("failed");
          }
          // Nothing but mentions, emoji, links or code: nothing to translate.
          if (!hasText(masked.masked)) return skip("empty");
          job = createJob(
            masked.masked,
            masked.restore.bind(masked),
            target,
            signal,
            resolve,
          );
        } catch {
          return skip("failed");
        }

        if (signal) {
          job.onAbort = abortJob.bind(null, job);
          signal.addEventListener("abort", job.onAbort, { once: true });
        }
        waiting.push(job);
        pump();
      });
    },

    drain() {
      const id = active?.requestId ?? null;
      if (active) active.requestId = null;
      settleAll("aborted");
      if (id !== null) forget(id);
      // A worker that is still starting has been sent no text, and the one
      // thing in its queue is the request that starts it: emptying that
      // queue would leave a worker that never becomes ready.
      if (!ready) return;
      // The worker may still hold requests that were cancelled but not yet
      // reached; this empties its queue too.
      notify((drainId) => ({ type: "drain", id: drainId }));
    },

    terminate() {
      settleAll("aborted");
      killWorker();
    },

    suspend() {
      if (active) {
        active.requestId = null;
        settle(active, { reason: "aborted" });
      }
      killWorker();
    },

    resume() {
      pump();
    },
  };
}
