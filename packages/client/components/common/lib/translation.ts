/**
 * Translation router: the one place text is handed to a translation engine.
 *
 * Every caller states how sensitive its text is, and the router decides which
 * engine may see it:
 *
 * - **`"e2ee"` text (decrypted messages, captions of encrypted calls) may only
 *   reach the on-device engine.** It never reaches the Google transport below,
 *   whatever engine the user prefers and whatever state the device engine is
 *   in. No device engine, no language pack, an engine error: the call is
 *   skipped and the caller shows the original.
 * - **`"plain"` text goes to the preferred engine**, and only to that one. No
 *   preference yet, or the device engine chosen and unable: skipped. Nothing
 *   switches to Google on its own.
 * - **Anything that is not exactly `"plain"` is `"e2ee"`**: a missing options
 *   object, a missing tag, an unknown value. The classification lives in
 *   `translationSensitivity.ts`; the router only refuses to guess.
 * - **While the app is locked every call is skipped.**
 *
 * Results are remembered in two caches that never read or write each other.
 * The plain cache is keyed by engine + target + text, so a Google answer is
 * never served as an on-device one. The sensitive cache lives in memory only,
 * is small, is indexed by message id, and compares the stored source string
 * for equality, so an edited message or another target never gets old text.
 * A purge of everything empties it, bumps an epoch and drains the device
 * engine's queue; a sensitive answer that arrives under an older epoch is
 * dropped. A purge of one message (it was deleted or edited) touches only that
 * message: its entries go, and the calls still with the engine for it are
 * aborted through the signal the engine was given, so translations of other
 * rows carry on. An answer for an aborted call is dropped too.
 *
 * A skip carries a reason from a fixed list and never any text. Nothing in
 * this file logs.
 *
 * ## The Google transport assumes the endpoint is hostile, because it is
 *
 * `client=gtx` is the free, undocumented endpoint, and its failure mode is
 * rate limiting. The first version had no timeout, no concurrency cap and no
 * memory of having been refused — so a live call's captions (one request per
 * finalized utterance per participant, interims debounced at 450 ms) would
 * pile requests into a 429 wall one at a time, each waiting the browser's
 * full patience before silently falling back. Reported from the field
 * 2026-08-10 as "very slow" and "sometimes just doesn't work". Hence:
 *
 * - **A request gets 7 seconds, then it is aborted.** A caption translated
 *   later than that is describing a conversation that has moved on.
 * - **At most two requests are in flight**; the rest queue FIFO. Bursts are
 *   what provoke the rate limiter in the first place.
 * - **A 429 or 403 opens a 30-second circuit.** Everything during the
 *   cooldown fails IMMEDIATELY — the callers already fall back to the
 *   untranslated text, and getting the original instantly reads far better
 *   than getting nothing slowly. Failures are never cached, so the first
 *   render after the cooldown tries again.
 * - **A 5xx or a network drop is retried once**, briefly. A rate limit is
 *   NOT — repeating a request Google just refused is how a cooldown becomes
 *   a ban.
 * - **A request whose retry ALSO fails transiently opens the circuit too.**
 *   Google's IP wall answers with a redirect the browser's CORS policy then
 *   blocks, and a CORS-blocked fetch rejects with a bare TypeError — there
 *   is no status to match, so the 429/403 check above can never see it.
 *   Before this, a walled client re-fired two doomed requests on every
 *   message render, forever (observed in the field 2026-08-16: a console
 *   full of CORS errors). Because the wall outlives any one cooldown, each
 *   consecutive opening doubles the cooldown up to 10 minutes; one success
 *   resets it to 30 seconds.
 *
 * ## A build can switch Google off
 *
 * `VITE_CFG_ENABLE_GOOGLE_TRANSLATE=false` (the foss Android build) turns the
 * Google engine off: `googleTranslateAllowed()` is false, the router skips a
 * plain call with `not-allowed` before any cache, and the transport itself
 * resolves `null` without any request. Hiding the settings is not enough on
 * its own: captions translate with a default target, and settings sync can
 * carry `translation:enabled` from another device. The flag's registry entry
 * is `CONFIGURATION.ENABLE_GOOGLE_TRANSLATE` in `env.ts`, but this file reads
 * the variable itself, with the same parse, and imports nothing: `env.ts`
 * dereferences vite's env object at module load, and that object doesn't
 * exist under `node --test`.
 *
 * The factories take their fetch so the specs can run the whole policy
 * against a scripted network — same reason the transcription engine takes a
 * worker factory. They take the availability check for the same reason.
 */

/**
 * Languages offered as translation targets (Google Translate codes)
 */
export const TRANSLATE_LANGUAGES = [
  ["ar", "Arabic"],
  ["bn", "Bengali"],
  ["bg", "Bulgarian"],
  ["zh-CN", "Chinese (Simplified)"],
  ["zh-TW", "Chinese (Traditional)"],
  ["hr", "Croatian"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["nl", "Dutch"],
  ["en", "English"],
  ["et", "Estonian"],
  ["fil", "Filipino"],
  ["fi", "Finnish"],
  ["fr", "French"],
  ["de", "German"],
  ["el", "Greek"],
  ["he", "Hebrew"],
  ["hi", "Hindi"],
  ["hu", "Hungarian"],
  ["id", "Indonesian"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["lv", "Latvian"],
  ["lt", "Lithuanian"],
  ["ms", "Malay"],
  ["no", "Norwegian"],
  ["fa", "Persian"],
  ["pl", "Polish"],
  ["pt", "Portuguese"],
  ["ro", "Romanian"],
  ["ru", "Russian"],
  ["sr", "Serbian"],
  ["sk", "Slovak"],
  ["sl", "Slovenian"],
  ["es", "Spanish"],
  ["sv", "Swedish"],
  ["th", "Thai"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
  ["vi", "Vietnamese"],
] as const;

export type TranslateLanguage = (typeof TRANSLATE_LANGUAGES)[number][0];

export const TRANSLATE_LANGUAGE_CODES = TRANSLATE_LANGUAGES.map(
  ([code]) => code,
) as string[];

/**
 * Human-readable name for a translation language code
 */
export function translateLanguageName(code: string): string {
  return TRANSLATE_LANGUAGES.find(([c]) => c === code)?.[1] ?? code;
}

/** How sensitive the text is. Anything that is not exactly "plain" is "e2ee". */
export type Sensitivity = "e2ee" | "plain";

export type EngineId = "device" | "google";

/** Why a call produced no translation. A reason never carries text. */
export type SkipReason =
  | "same-language"
  | "empty"
  | "too-long"
  | "no-pack"
  | "unsupported"
  | "engine-unset"
  | "locked"
  | "not-allowed"
  | "aborted"
  | "failed";

export type TranslateResult =
  | { status: "ok"; text: string; source: string; engine: EngineId }
  | { status: "skip"; reason: SkipReason };

export interface TranslateOptions {
  /** Required. Anything that is not exactly "plain" is treated as "e2ee". */
  sensitivity: Sensitivity;
  /** Cache identity for sensitive text; without it the result is not cached */
  messageId?: string;
  signal?: AbortSignal;
}

/** The on-device engine, registered by the app once it is ready. */
export interface DeviceEngine {
  translate(
    text: string,
    target: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; source: string } | { reason: SkipReason }>;
  /** Drop queued work (it holds plaintext) */
  drain(): void;
  terminate(): void;
}

export interface TranslationRouter {
  translate(
    text: string,
    target: string,
    options: TranslateOptions,
  ): Promise<TranslateResult>;
  setPreferredEngine(id: EngineId | null): void;
  registerDeviceEngine(engine: DeviceEngine | null): void;
  setLocked(locked: boolean): void;
  /**
   * Forget one message's sensitive translations and abort the calls in flight
   * for it, or, without an id, forget all of them and drain the engine
   */
  purgeSensitive(messageId?: string): void;
  /** Forget everything: both caches and the Google transport's cache */
  purgeAll(): void;
}

/** What the Google transport answers with. */
interface TransportResult {
  /** Translated text */
  text: string;
  /** Detected source language code */
  detectedSource: string;
}

/**
 * The transport's internal answer. `translateText` flattens every skip to
 * `null`; the router needs to tell a no-op from a failed request.
 */
type TransportOutcome =
  | { result: TransportResult }
  | { skip: "same-language" | "failed" | "not-allowed" | "empty" | "too-long" };

/**
 * Messages longer than this are not translated (endpoint limit safety)
 */
const MAX_TRANSLATABLE_LENGTH = 4000;

/** How long one request may take before it is aborted. */
const REQUEST_TIMEOUT_MS = 7_000;

/** Requests allowed in flight at once; the rest wait their turn. */
const MAX_IN_FLIGHT = 2;

/** How long the circuit stays open after Google refuses a request. */
const RATE_LIMIT_COOLDOWN_MS = 30_000;

/**
 * Ceiling for the doubling cooldown under a persistent wall. High enough to
 * stop feeding a 40-hour IP ban, low enough that a fixed network (VPN off,
 * captive portal gone) is noticed within minutes.
 */
const MAX_COOLDOWN_MS = 600_000;

/** Pause before the single retry of a transiently failed request. */
const RETRY_DELAY_MS = 400;

const CACHE_LIMIT = 500;

/** Sensitive translations kept in memory; the oldest is evicted first. */
const SENSITIVE_CACHE_LIMIT = 300;

/** The only reasons a device engine's answer may carry through the router. */
const SKIP_REASONS: readonly string[] = [
  "same-language",
  "empty",
  "too-long",
  "no-pack",
  "unsupported",
  "engine-unset",
  "locked",
  "not-allowed",
  "aborted",
  "failed",
] satisfies SkipReason[];

/**
 * Compare only the primary subtag so e.g. detected "pt" matches target "pt-BR"
 */
function samePrimaryLanguage(a: string, b: string): boolean {
  return a.split("-")[0].toLowerCase() === b.split("-")[0].toLowerCase();
}

/** A failure worth one more attempt: a 5xx, or the network dropping. */
class RetryableError extends Error {}

export interface Translator {
  translateText(text: string, target: string): Promise<TransportResult | null>;
}

interface GoogleTransport extends Translator {
  /** Same request as `translateText`, with the reason kept. */
  outcome(text: string, target: string): Promise<TransportOutcome>;
  clearCache(): void;
}

/**
 * The Google transport: cache, concurrency cap, circuit breaker, one retry
 * (see the header). Only the router and `createTranslator` build one.
 */
function createGoogleTransport(
  fetchFn: typeof fetch | undefined,
  // Asked on every call, never captured.
  available: () => boolean,
): GoogleTransport {
  /** Bounded cache of finished/in-flight translations keyed by target + text */
  const cache = new Map<string, Promise<TransportOutcome>>();

  let inFlight = 0;
  const waiters: (() => void)[] = [];
  /** Epoch ms until which the circuit is open. 0 = closed. */
  let rateLimitedUntil = 0;
  /** Next opening's duration; doubles per consecutive opening (see header). */
  let cooldownMs = RATE_LIMIT_COOLDOWN_MS;

  function coolingDown(): boolean {
    return Date.now() < rateLimitedUntil;
  }

  function openCircuit(): void {
    rateLimitedUntil = Date.now() + cooldownMs;
    cooldownMs = Math.min(cooldownMs * 2, MAX_COOLDOWN_MS);
  }

  async function acquireSlot(): Promise<void> {
    if (inFlight < MAX_IN_FLIGHT) {
      inFlight++;
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
  }

  function releaseSlot(): void {
    // Hand the slot to the next waiter rather than freeing it, so the count
    // never dips and readmits two at once.
    const next = waiters.shift();
    if (next) next();
    else inFlight--;
  }

  /**
   * One HTTP attempt, aborted at the deadline. The endpoint address and the
   * network call live here and nowhere else in the file.
   */
  async function attempt(
    text: string,
    target: string,
  ): Promise<TransportOutcome> {
    const params = new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: target,
      dt: "t",
      dj: "1",
      q: text,
    });

    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = "https://translate.googleapis.com/translate_a/single";
      const init: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params,
        signal: controller.signal,
      };
      // The global is called in place rather than passed around bare: an
      // unbound `fetch` throws "Illegal invocation" in browsers.
      const response = await (fetchFn ? fetchFn(url, init) : fetch(url, init));

      if (response.status === 429 || response.status === 403) {
        openCircuit();
        throw new Error(`Translate rate limited: ${response.status}`);
      }
      if (!response.ok) {
        throw new RetryableError(`Translate failed: ${response.status}`);
      }

      // The endpoint is reachable and willing: future openings start from
      // the base cooldown again.
      cooldownMs = RATE_LIMIT_COOLDOWN_MS;

      const data: {
        sentences?: { trans?: string }[];
        src?: string;
      } = await response.json();

      const translated = (data.sentences ?? [])
        .map((sentence) => sentence.trans ?? "")
        .join("");
      const detectedSource = data.src ?? "und";

      if (
        !translated ||
        translated.trim() === text.trim() ||
        samePrimaryLanguage(detectedSource, target)
      ) {
        return { skip: "same-language" };
      }

      return { result: { text: translated, detectedSource } };
    } catch (error) {
      // The network dropping surfaces as a TypeError; that is worth a retry.
      // An abort (our own deadline) is not — the time budget is spent.
      if (error instanceof TypeError) throw new RetryableError();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  /** The full policy: cooldown check, slot, attempt, one bounded retry. */
  async function requestTranslation(
    text: string,
    target: string,
  ): Promise<TransportOutcome> {
    if (coolingDown()) throw new Error("Translate is cooling down");

    await acquireSlot();
    try {
      // The circuit may have opened while this request sat in the queue.
      if (coolingDown()) throw new Error("Translate is cooling down");

      try {
        return await attempt(text, target);
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        if (coolingDown()) throw error;
        try {
          return await attempt(text, target);
        } catch (retryError) {
          // Both attempts failed transiently: the endpoint is unreachable
          // from here (CORS wall, network down, persistent 5xx) and no
          // status-based check will ever fire. Open the circuit so the
          // callers stop paying for requests that cannot succeed.
          if (retryError instanceof RetryableError) openCircuit();
          throw retryError;
        }
      }
    } finally {
      releaseSlot();
    }
  }

  function outcome(text: string, target: string): Promise<TransportOutcome> {
    // The build gate goes first: a refused call sends nothing, and it is
    // neither cached nor answered from the cache.
    if (!available()) return Promise.resolve({ skip: "not-allowed" });

    const trimmed = text.trim();
    if (!trimmed) return Promise.resolve({ skip: "empty" });
    if (trimmed.length > MAX_TRANSLATABLE_LENGTH) {
      return Promise.resolve({ skip: "too-long" });
    }

    const key = `${target} ${trimmed}`;
    const existing = cache.get(key);
    if (existing) return existing;

    const promise: Promise<TransportOutcome> = requestTranslation(
      trimmed,
      target,
    ).catch((): TransportOutcome => {
      // allow retry on transient failures; the entry may already belong to
      // a newer request if the cache was cleared in between
      if (cache.get(key) === promise) cache.delete(key);
      return { skip: "failed" };
    });

    if (cache.size >= CACHE_LIMIT) {
      // evict oldest entry (Map preserves insertion order)
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }

    cache.set(key, promise);
    return promise;
  }

  function translateText(
    text: string,
    target: string,
  ): Promise<TransportResult | null> {
    return outcome(text, target).then((answer) =>
      "result" in answer ? answer.result : null,
    );
  }

  return { translateText, outcome, clearCache: () => cache.clear() };
}

/**
 * Build the Google transport around a fetch implementation. The app reaches
 * it only through the router below; specs construct their own with a
 * scripted fetch and mocked timers. `translateText` resolves `null` when
 * translation is unnecessary, refused or failed.
 */
export function createTranslator(
  fetchFn?: typeof fetch,
  // Asked on every call, never captured.
  available: () => boolean = () => true,
): Translator {
  const transport = createGoogleTransport(fetchFn, available);
  return { translateText: transport.translateText };
}

/**
 * Whether this build may use the Google engine at all. On unless the build
 * sets `VITE_CFG_ENABLE_GOOGLE_TRANSLATE=false` (the foss Android build). The
 * same variable, with the same parse, as
 * `CONFIGURATION.ENABLE_GOOGLE_TRANSLATE` in `env.ts`, which this file can't
 * import (see the header). It is read inside the function, never at module
 * scope, and this is the only read in the file: vite replaces the keyed read
 * at build time, and under node the env object doesn't exist.
 */
export function googleTranslateAllowed(): boolean {
  return (
    (
      (import.meta.env.VITE_CFG_ENABLE_GOOGLE_TRANSLATE as string) ?? ""
    ).toLowerCase() !== "false"
  );
}

function skip(reason: SkipReason): TranslateResult {
  return { status: "skip", reason };
}

/** A remembered sensitive translation. Memory only. */
interface SensitiveEntry {
  messageId: string;
  target: string;
  /** The exact string that was translated, compared by equality on a hit */
  original: string;
  text: string;
  source: string;
}

/**
 * Build a router. The preferred engine starts unset, so plain calls skip
 * with `engine-unset` until the app chooses one; no device engine is
 * registered, so sensitive calls skip with `unsupported` until one is.
 */
export function createTranslationRouter(
  deps: {
    fetchFn?: typeof fetch;
    googleAllowed?: () => boolean;
  } = {},
): TranslationRouter {
  const googleAllowed = deps.googleAllowed ?? googleTranslateAllowed;

  // A check that throws counts as a refusal. Under node the default check
  // has no env object to read, and a refusal sends nothing.
  function allowed(): boolean {
    try {
      return googleAllowed() === true;
    } catch {
      return false;
    }
  }

  const google = createGoogleTransport(deps.fetchFn, allowed);

  let preferred: EngineId | null = null;
  let device: DeviceEngine | null = null;
  let locked = false;

  /** Plain results keyed by engine + target + text. */
  const plainCache = new Map<
    string,
    { text: string; source: string; engine: EngineId }
  >();
  /** Bumped by `purgeAll`; a plain result from before it is dropped. */
  let plainEpoch = 0;

  /** Sensitive results keyed by message id + target. Never persisted. */
  const sensitiveCache = new Map<string, SensitiveEntry>();
  /**
   * Bumped by a purge of everything; a sensitive result from before it is
   * dropped.
   */
  let sensitiveEpoch = 0;
  /**
   * The sensitive calls still with the engine, by message id, so a purge of
   * one message can abort exactly its own. A call leaves when its engine
   * request settles; a call without a message id is never in here.
   */
  const sensitiveInFlight = new Map<string, Set<AbortController>>();

  /** Ask the device engine. Its failures and odd answers become skips. */
  async function askDevice(
    engine: DeviceEngine,
    text: string,
    target: string,
    signal: AbortSignal | undefined,
  ): Promise<TranslateResult> {
    try {
      const answer = (await engine.translate(text, target, signal)) as {
        text?: unknown;
        source?: unknown;
        reason?: unknown;
      } | null;
      if (
        answer &&
        typeof answer.text === "string" &&
        typeof answer.source === "string"
      ) {
        return {
          status: "ok",
          text: answer.text,
          source: answer.source,
          engine: "device",
        };
      }
      // Only a reason from the fixed list passes, so no engine can smuggle
      // text out through it.
      const reason = answer?.reason;
      if (typeof reason === "string" && SKIP_REASONS.includes(reason)) {
        return skip(reason as SkipReason);
      }
      return skip("failed");
    } catch {
      return skip("failed");
    }
  }

  /** Why a finished result must not be delivered any more, if it must not. */
  function interrupted(signal: AbortSignal | undefined): SkipReason | null {
    if (locked) return "locked";
    if (signal?.aborted) return "aborted";
    return null;
  }

  /** Sensitive text: the device engine or nothing. */
  async function routeSensitive(
    original: string,
    trimmed: string,
    target: string,
    messageId: string | null,
    signal: AbortSignal | undefined,
  ): Promise<TranslateResult> {
    const key = messageId === null ? null : JSON.stringify([messageId, target]);
    if (key !== null) {
      const entry = sensitiveCache.get(key);
      if (
        entry &&
        entry.messageId === messageId &&
        entry.target === target &&
        entry.original === original
      ) {
        return {
          status: "ok",
          text: entry.text,
          source: entry.source,
          engine: "device",
        };
      }
    }

    const engine = device;
    if (!engine) return skip("unsupported");

    const epoch = sensitiveEpoch;

    // The engine gets this call's own signal, never the caller's: a purge of
    // this one message has to be able to stop it without the caller's help.
    // The caller's signal is chained in, so its abort stops the engine too.
    const own = new AbortController();
    const onCallerAbort = () => own.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (messageId !== null) {
      let calls = sensitiveInFlight.get(messageId);
      if (!calls) {
        calls = new Set();
        sensitiveInFlight.set(messageId, calls);
      }
      calls.add(own);
    }

    let result: TranslateResult;
    try {
      result = await askDevice(engine, trimmed, target, own.signal);
    } finally {
      // Settled: nothing keeps the controller or the listener alive.
      signal?.removeEventListener("abort", onCallerAbort);
      if (messageId !== null) {
        const calls = sensitiveInFlight.get(messageId);
        if (calls) {
          calls.delete(own);
          if (calls.size === 0) sensitiveInFlight.delete(messageId);
        }
      }
    }

    // Purged while in flight: the message may be gone, so the result is
    // neither delivered nor remembered.
    if (epoch !== sensitiveEpoch) return skip("aborted");
    // The call's own signal covers both a purge of this message and the
    // caller's abort.
    const stop = interrupted(own.signal);
    if (stop) return skip(stop);

    if (result.status === "ok" && key !== null && messageId !== null) {
      // Re-inserted so an edited message's entry counts as the newest.
      sensitiveCache.delete(key);
      if (sensitiveCache.size >= SENSITIVE_CACHE_LIMIT) {
        const oldest = sensitiveCache.keys().next().value;
        if (oldest !== undefined) sensitiveCache.delete(oldest);
      }
      sensitiveCache.set(key, {
        messageId,
        target,
        original,
        text: result.text,
        source: result.source,
      });
    }
    return result;
  }

  /** Plain text: the preferred engine, and only that one. */
  async function routePlain(
    trimmed: string,
    target: string,
    signal: AbortSignal | undefined,
  ): Promise<TranslateResult> {
    const engineId = preferred;
    if (engineId === null) return skip("engine-unset");
    // Before the cache: a build with Google off serves no Google answer.
    if (engineId === "google" && !allowed()) return skip("not-allowed");

    const key = JSON.stringify([engineId, target, trimmed]);
    const hit = plainCache.get(key);
    if (hit) return { status: "ok", ...hit };

    const epoch = plainEpoch;
    let result: TranslateResult;
    if (engineId === "google") {
      const answer = await google.outcome(trimmed, target);
      result =
        "result" in answer
          ? {
              status: "ok",
              text: answer.result.text,
              source: answer.result.detectedSource,
              engine: "google",
            }
          : skip(answer.skip);
    } else {
      // Chosen and unable is a skip; nothing falls back to Google.
      const engine = device;
      if (!engine) return skip("unsupported");
      result = await askDevice(engine, trimmed, target, signal);
    }

    if (epoch !== plainEpoch) return skip("aborted");
    const stop = interrupted(signal);
    if (stop) return skip(stop);

    if (result.status === "ok") {
      if (plainCache.size >= CACHE_LIMIT) {
        const oldest = plainCache.keys().next().value;
        if (oldest !== undefined) plainCache.delete(oldest);
      }
      plainCache.set(key, {
        text: result.text,
        source: result.source,
        engine: result.engine,
      });
    }
    return result;
  }

  async function route(
    text: string,
    target: string,
    options: TranslateOptions,
  ): Promise<TranslateResult> {
    const given = options as Partial<TranslateOptions> | null | undefined;
    const signal = given?.signal;
    // Fail closed: only the exact tag "plain" opens the plain path.
    const sensitive = given?.sensitivity !== "plain";

    if (locked) return skip("locked");
    if (signal?.aborted) return skip("aborted");

    if (typeof text !== "string") return skip("empty");
    const trimmed = text.trim();
    if (!trimmed) return skip("empty");
    if (trimmed.length > MAX_TRANSLATABLE_LENGTH) return skip("too-long");
    if (typeof target !== "string" || !target) return skip("failed");

    // THE guard. Sensitive text returns here, whatever the preferred engine
    // is; the Google transport is only reachable from `routePlain`.
    if (sensitive) {
      const id = given?.messageId;
      return routeSensitive(
        text,
        trimmed,
        target,
        typeof id === "string" && id ? id : null,
        signal,
      );
    }

    return routePlain(trimmed, target, signal);
  }

  /** Empty the device engine's queue: queued work holds plaintext. */
  function drainDevice(): void {
    try {
      device?.drain();
    } catch {
      // A broken engine must not stop a purge.
    }
  }

  function purgeSensitive(messageId?: string): void {
    // One message: only its entries and its own calls. Other rows' work is
    // left alone, so a busy channel's deletes and edits don't keep cancelling
    // every translation on screen.
    if (typeof messageId === "string" && messageId) {
      for (const [key, entry] of sensitiveCache) {
        if (entry.messageId === messageId) sensitiveCache.delete(key);
      }
      const calls = sensitiveInFlight.get(messageId);
      // Each call removes itself when its engine request settles.
      if (calls) for (const call of [...calls]) call.abort();
      return;
    }

    // Everything, and anything that is not a usable id counts as everything.
    sensitiveCache.clear();
    sensitiveEpoch++;
    drainDevice();
  }

  return {
    translate(text, target, options) {
      return route(text, target, options).catch(() => skip("failed"));
    },
    setPreferredEngine(id) {
      preferred = id === "device" || id === "google" ? id : null;
    },
    registerDeviceEngine(engine) {
      device = engine ?? null;
    },
    setLocked(value) {
      // Anything but an explicit `false` locks.
      locked = value !== false;
    },
    purgeSensitive,
    purgeAll() {
      purgeSensitive();
      plainCache.clear();
      plainEpoch++;
      google.clearCache();
    },
  };
}

// Starts with no preferred engine: plain calls skip until the app sets one
// from the user's setting.
const shared = createTranslationRouter();

/**
 * Translate text into the target language through the shared router. Always
 * resolves, never rejects: `status: "ok"` with the text, the detected source
 * language and the engine that produced it, or `status: "skip"` with a
 * reason. Callers show the original on a skip.
 */
export function translate(
  text: string,
  target: string,
  options: TranslateOptions,
): Promise<TranslateResult> {
  return shared.translate(text, target, options);
}

/** Choose the engine for plain text. `null` leaves it unset. */
export function setPreferredEngine(id: EngineId | null): void {
  shared.setPreferredEngine(id);
}

/** Register the on-device engine, or `null` when the device has none. */
export function registerDeviceEngine(engine: DeviceEngine | null): void {
  shared.registerDeviceEngine(engine);
}

/** While locked, every call skips with `locked`. */
export function setLocked(locked: boolean): void {
  shared.setLocked(locked);
}

/**
 * Forget one message's sensitive translations and abort the calls in flight
 * for it; with no id, forget all of them and drain the engine.
 */
export function purgeSensitive(messageId?: string): void {
  shared.purgeSensitive(messageId);
}

/** Forget every translation: sensitive, plain and the Google transport's. */
export function purgeAll(): void {
  shared.purgeAll();
}
