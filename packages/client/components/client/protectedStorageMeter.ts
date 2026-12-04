/**
 * Protected channels: how much of a channel's file storage is used (S3 lane
 * F1m, plan 2.7, backend B5).
 *
 * `GET /channels/:id/protected_storage` answers seated members with
 * `{ used, reserved, allowance, share_limit }` in bytes, for the channel as
 * a whole: never another member's usage. A 404 and any other failure mean
 * "unknown": the meter is hidden without a word, and the attach policy
 * allows (the server decides).
 *
 * Nothing here polls. A reading is asked for when the meter opens, on an
 * attach attempt, and after the server (or the policy) called it full.
 *
 * Pure: no Solid, SDK or lingui imports, loadable by `node --test`.
 */
import type { ProtectedStorageReading } from "./protectedAttachmentPolicy";
import { protectedAttachmentsFlagOf } from "./protectedChannelsFlag.ts";
import type { ProtectedShieldState } from "./protectedShield";

/** How long the attach policy trusts a reading; older is unknown. */
export const STORAGE_FRESH_MS = 60_000;

/** A request that has no answer by then is given up (unknown, or Retry). */
export const STORAGE_TIMEOUT_MS = 15_000;

/** A meter opened again this soon shows the reading it has. */
export const STORAGE_REOPEN_MS = 10_000;

/**
 * Whether this device may ask for, and show, the channel's storage: file
 * sending is on, and the shield proves a seat. Frozen, loading and every
 * other state don't (a stopped channel reads frozen for everyone).
 */
export function storageMeterShown(i: {
  state: ProtectedShieldState | null | undefined;
  flag: object | null | undefined;
}): boolean {
  if (!protectedAttachmentsFlagOf(i.flag).attachments) return false;
  const { state } = i;
  if (state === null || state === undefined) return false;
  switch (state) {
    case "protected":
    case "grace":
      return true;
    case "resecuring":
    case "not_seated":
    case "capacity":
    case "not_available":
    case "unverified":
    case "frozen":
      return false;
    default: {
      const _exhaustive: never = state;
      return false;
    }
  }
}

const isBytes = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The B5 body, or null: one malformed number makes all of it unknown. */
export function parseStorageReading(
  body: unknown,
): ProtectedStorageReading | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const { used, reserved, allowance, share_limit } = body as Record<
    string,
    unknown
  >;
  if (!isBytes(used) || !isBytes(reserved) || !isBytes(allowance)) return null;
  const share = share_limit ?? null;
  if (share !== null && !isBytes(share)) return null;
  return { used, reserved, allowance, share_limit: share };
}

/**
 * What the meter shows. `held` counts the uploads under way too: the server
 * holds that space, and refuses a file that does not fit beside it.
 */
export function storageMeterModel(reading: ProtectedStorageReading): {
  held: number;
  allowance: number;
  /** 0 to 100; a channel over its allowance is 100. */
  percent: number;
} {
  const { used, reserved, allowance } = reading;
  const held = used + reserved;
  const percent =
    allowance > 0 ? Math.min(100, Math.floor((held / allowance) * 100)) : 100;
  return { held, allowance, percent };
}

/** The server's 409s for storage, as they come or as the upload wraps them. */
const STORAGE_REFUSALS: ReadonlySet<unknown> = new Set([
  "storage_full",
  "share_full",
  "ProtectedStorageFull",
  "ProtectedStorageShareFull",
]);

/** Whether a failed send or upload was refused for storage. */
export function isStorageRefusal(error: unknown): boolean {
  let e = error;
  // ProtectedSendError > ProtectedAttachmentError > its failure
  for (let depth = 0; depth < 4; depth++) {
    if (typeof e !== "object" || e === null) return false;
    const { code, type, failure } = e as Record<string, unknown>;
    if (STORAGE_REFUSALS.has(code) || STORAGE_REFUSALS.has(type)) return true;
    e = failure;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

interface Entry {
  /** Null = unknown: not answered yet, refused, or malformed. */
  reading: ProtectedStorageReading | null;
  /** When it was answered; null = not answered yet. */
  at: number | null;
  /** The newest request; an older one's answer changes nothing. */
  generation: number;
  inFlight: Promise<void> | null;
}

export class ProtectedStorageReadings {
  readonly #get: (path: string) => Promise<unknown>;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Map<string, Set<() => void>>();

  constructor(
    get: (path: string) => Promise<unknown>,
    now: () => number = () => Date.now(),
  ) {
    this.#get = get;
    this.#now = now;
  }

  /** The last answer, whatever its age (the meter). */
  current(channelId: string): ProtectedStorageReading | null {
    return this.#entries.get(channelId)?.reading ?? null;
  }

  /** The last answer while it is recent (the attach policy). */
  fresh(channelId: string): ProtectedStorageReading | null {
    return this.#recent(channelId, STORAGE_FRESH_MS)
      ? this.current(channelId)
      : null;
  }

  /**
   * Ask unless an answer, a failed one included, is recent or on its way.
   * Never rejects.
   */
  load(channelId: string, maxAgeMs: number = STORAGE_FRESH_MS): Promise<void> {
    const pending = this.#entries.get(channelId)?.inFlight;
    if (pending) return pending;
    return this.#recent(channelId, maxAgeMs)
      ? Promise.resolve()
      : this.refresh(channelId);
  }

  /** Ask now: the last answer is known to be out of date. Never rejects. */
  refresh(channelId: string): Promise<void> {
    const entry: Entry = this.#entries.get(channelId) ?? {
      reading: null,
      at: null,
      generation: 0,
      inFlight: null,
    };
    this.#entries.set(channelId, entry);
    const generation = ++entry.generation;
    const asked = (async () => {
      let reading: ProtectedStorageReading | null = null;
      try {
        reading = parseStorageReading(
          await this.#get(`/channels/${channelId}/protected_storage`),
        );
      } catch {
        // Not seated, no such route, offline: unknown, and not worth a word.
      }
      if (entry.generation !== generation) return;
      entry.reading = reading;
      entry.at = this.#now();
      entry.inFlight = null;
      for (const fn of [...(this.#listeners.get(channelId) ?? [])]) fn();
    })();
    entry.inFlight = asked;
    return asked;
  }

  /** `fn` after each answer for this channel. Returns the unsubscribe. */
  subscribe(channelId: string, fn: () => void): () => void {
    const set = this.#listeners.get(channelId) ?? new Set();
    this.#listeners.set(channelId, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.#listeners.get(channelId) === set) {
        this.#listeners.delete(channelId);
      }
    };
  }

  #recent(channelId: string, maxAgeMs: number): boolean {
    const at = this.#entries.get(channelId)?.at ?? null;
    if (at === null) return false;
    const age = this.#now() - at;
    // a clock that went backwards is not recent
    return age >= 0 && age < maxAgeMs;
  }
}

/** The part of the SDK client a request needs. */
export interface StorageClient {
  api: {
    config: { baseURL?: string; headers?: Record<string, string> };
  };
  user?: { id: string } | null;
}

/**
 * One GET with the session's own headers, given up after `timeoutMs`, the
 * body included. Not `api.get`: that one can't be stopped, and its failures
 * carry no status. The body of an answer that is not ok is not read.
 */
export async function storageRequest(
  client: StorageClient,
  path: string,
  timeoutMs: number = STORAGE_TIMEOUT_MS,
): Promise<{ status: number; body: unknown }> {
  const { baseURL, headers } = client.api.config;
  if (!baseURL) throw new Error("no API address");
  const response = await fetch(baseURL + path, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    status: response.status,
    body: response.ok ? ((await response.json()) as unknown) : null,
  };
}

const byClient = new WeakMap<
  object,
  { userId: string | null; readings: ProtectedStorageReadings }
>();

/** This session's readings; another account never sees them. */
export function storageReadingsOf(
  client: StorageClient,
): ProtectedStorageReadings {
  const userId = client.user?.id ?? null;
  const held = byClient.get(client);
  if (held && held.userId === userId) return held.readings;
  const readings = new ProtectedStorageReadings(
    async (path) => (await storageRequest(client, path)).body,
  );
  byClient.set(client, { userId, readings });
  return readings;
}
