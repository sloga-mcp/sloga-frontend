/*
 * The largest file this device sends encrypted, and the route a file of a
 * given size takes. The limit comes only from the engine's `upload_limits`
 * answer (the server's `max_bytes`, read natively), kept in one cache that
 * one request at a time fills. Callers hand in the function that asks the
 * engine, so this module reaches no bridge and loads under Node.
 *
 * It fails closed: before the engine answers with a size, and after any
 * failure or any answer that is not a size, the limit is
 * `E2EE_SEND_FALLBACK_MAX`. The plaintext upload limits are never read
 * here, and nothing here throws or rejects.
 */
import {
  E2EE_SEND_FALLBACK_MAX,
  ENCRYPTED_CEILING,
  LEGACY_ONE_SHOT,
  isChunkedSize,
  parseSendClamp,
} from "./e2eeSizes.ts";

/** Where a file goes: any DM or group conversation, or a channel */
export type SendScope = "dm" | "channel";

/**
 * How a file is sent: `whole` (read into memory, one request, at most
 * `LEGACY_ONE_SHOT`), `one_shot_stream` (streamed into the engine, then
 * one upload; DM only, at most `ONE_SHOT_MAX`), `chunked` (streamed, then
 * a chunked upload), or `refuse` (not sent).
 */
export type SendRoute = "whole" | "one_shot_stream" | "chunked" | "refuse";

/**
 * Asks the engine for `upload_limits` and resolves to its answer, parsed:
 * a number of bytes. Anything else counts as no answer.
 */
export type SendLimitFetcher = () => Promise<unknown>;

/** How long an engine answer, or a request still waiting, is trusted */
export const SEND_LIMIT_MAX_AGE_MS = 300_000;

/** The last engine answer, already at most the ceiling; null for none */
let engineMax: number | null = null;
/** When the request that gave `engineMax` started */
let engineAt = 0;
/** The request in flight, if any, and when it started */
let inflight: Promise<number> | null = null;
let inflightAt = 0;
/** Bumped to orphan a request in flight; an orphan writes nothing */
let generation = 0;
/** The build cap, see `setSendClamp` */
let clamp: number | null = null;

const listeners = new Set<(limit: number) => void>();
let announced = E2EE_SEND_FALLBACK_MAX;

/** The engine's answer as a size, or null when it is not one. */
function engineSize(answer: unknown): number | null {
  return typeof answer === "number" && Number.isInteger(answer) && answer > 0
    ? Math.min(answer, ENCRYPTED_CEILING)
    : null;
}

/** Whether `now` is within the trusted age of `since`. */
function fresh(since: number, now: number): boolean {
  return now >= since && now - since < SEND_LIMIT_MAX_AGE_MS;
}

/** Tells the listeners when the limit changed. */
function changed(): void {
  const limit = encryptedLimit();
  if (limit === announced) return;
  announced = limit;
  for (const listener of [...listeners]) {
    try {
      listener(limit);
    } catch {
      // A listener's failure is its own
    }
  }
}

/** Starts a request, orphaning any earlier one. */
function request(fetcher: SendLimitFetcher, now: number): Promise<number> {
  const mine = ++generation;
  let answer: Promise<unknown>;
  try {
    answer = Promise.resolve(fetcher());
  } catch {
    answer = Promise.resolve(null);
  }
  const pending = answer
    .then(engineSize, () => null)
    .then((size) => {
      if (generation === mine) {
        engineMax = size;
        engineAt = now;
        inflight = null;
        changed();
      }
      return encryptedLimit();
    });
  inflight = pending;
  inflightAt = now;
  return pending;
}

/**
 * The largest file this device sends encrypted right now: the engine's
 * answer, at most `ENCRYPTED_CEILING` and at most the build cap. With no
 * usable answer it is `E2EE_SEND_FALLBACK_MAX` (also under the cap).
 * @returns The limit in bytes
 */
export function encryptedLimit(): number {
  return Math.min(
    engineMax ?? E2EE_SEND_FALLBACK_MAX,
    ENCRYPTED_CEILING,
    clamp ?? ENCRYPTED_CEILING,
  );
}

/**
 * Asks the engine for its limit now (after sign-in), unless a request
 * started within `SEND_LIMIT_MAX_AGE_MS` is still waiting, which it joins.
 * A failure or an answer that is not a size drops any earlier answer.
 * @param fetcher Asks the engine for `upload_limits`
 * @param now The current time in milliseconds
 * @returns The limit once the request settles; never rejects
 */
export function primeSendLimit(
  fetcher: SendLimitFetcher,
  now: number = Date.now(),
): Promise<number> {
  if (inflight && fresh(inflightAt, now)) return inflight;
  return request(fetcher, now);
}

/**
 * Asks the engine again (when the file picker opens) only if the answer
 * is missing or `SEND_LIMIT_MAX_AGE_MS` old; else the current limit.
 * Joins a request still waiting, as `primeSendLimit` does.
 * @param fetcher Asks the engine for `upload_limits`
 * @param now The current time in milliseconds
 * @returns The limit; never rejects
 */
export function refreshSendLimitIfStale(
  fetcher: SendLimitFetcher,
  now: number = Date.now(),
): Promise<number> {
  if (inflight && fresh(inflightAt, now)) return inflight;
  if (!inflight && engineMax !== null && fresh(engineAt, now)) {
    return Promise.resolve(encryptedLimit());
  }
  return request(fetcher, now);
}

/**
 * Sets the build cap (`E2EE_SEND_CLAMP` in `env.ts`); null for none. A
 * value that is not a positive whole number caps at
 * `E2EE_SEND_FALLBACK_MAX`.
 * @param value The cap in bytes, or null
 */
export function setSendClamp(value: number | null): void {
  clamp = value === null ? null : parseSendClamp(value);
  changed();
}

/**
 * Forgets the engine's answer and orphans any request in flight (sign-out,
 * account switch). The build cap stays.
 */
export function resetSendLimit(): void {
  generation++;
  engineMax = null;
  engineAt = 0;
  inflight = null;
  inflightAt = 0;
  changed();
}

/**
 * Calls `listener` with the limit now and again whenever it changes. The
 * shape Solid's `from` takes.
 * @param listener Receives the limit in bytes
 * @returns Stops the calls
 */
export function subscribeSendLimit(
  listener: (limit: number) => void,
): () => void {
  listeners.add(listener);
  listener(encryptedLimit());
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The route of a file of `size` bytes. Above the limit (`encryptedLimit`,
 * lowered further by `cap` when given) it is refused. At most
 * `LEGACY_ONE_SHOT` it goes whole. Above the chunked threshold it is
 * chunked. Between the two it is a streamed one-shot in a DM and refused
 * in a channel: the engine has no channel route there (the channel
 * one-shot takes at most 20 MiB, a chunked upload more than 90 MB). A size
 * or cap that is not a whole number of bytes, or an unknown scope, is
 * refused.
 * @param size Plaintext size in bytes
 * @param scope Where the file goes
 * @param cap A further limit in bytes, such as a channel's advert; it can
 * only lower the limit
 * @returns The route
 */
export function routeFor(
  size: number,
  scope: SendScope,
  cap?: number,
): SendRoute {
  if (scope !== "dm" && scope !== "channel") return "refuse";
  if (!Number.isSafeInteger(size) || size < 0) return "refuse";
  if (cap !== undefined && !(Number.isSafeInteger(cap) && cap >= 0)) {
    return "refuse";
  }

  const limit = Math.min(encryptedLimit(), cap ?? ENCRYPTED_CEILING);
  if (size > limit) return "refuse";
  if (size <= LEGACY_ONE_SHOT) return "whole";
  if (isChunkedSize(size)) return "chunked";
  return scope === "dm" ? "one_shot_stream" : "refuse";
}
