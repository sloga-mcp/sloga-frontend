/**
 * "Delete for everyone" in a 1:1 encrypted chat, and the encrypted file
 * blobs it and an expired timer release. Pure apart from its ports, so
 * `node --test` can load it; `e2ee.ts` supplies the native calls and HTTP.
 *
 * The core removes the local rows when `e2ee_delete_for_everyone` returns,
 * not when the server takes the envelopes. So what is owed to the other
 * side is written down BEFORE that call, by message id, and forgotten only
 * once the server took every envelope. Until then each start and reconnect
 * sends it again (the core allows a resend of a delete it already made).
 */
import { isTypedError, isUnknownCommand, stringList } from "./e2eeEphemeral.ts";

/** Most messages one call may name (the core's own bound). */
export const RETRACT_MAX_IDS = 100;
/** The server keeps an envelope this long; past it nothing can be owed. */
export const RETRACT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Most deletes kept waiting per device. */
const RETRACT_MAX_PENDING = 200;

const KEY_PREFIX = "sloga.e2ee.retract.v1";

export interface RetractStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** One delete the other side is still owed. Ids only, never content. */
export type PendingRetract = {
  key: string;
  /** The other person's id. */
  conversation: string;
  channelId: string;
  mids: string[];
  /** The files of each message, captured before the rows went away. */
  blobs: Record<string, string[]>;
  /** The row each message id had here, for what the user is told. */
  ids: Record<string, string>;
  at: number;
};

/** The pending list of one (account, device), in page storage. */
export class PendingRetracts {
  #storage: RetractStorage | null;
  #key: string;

  constructor(
    storage: RetractStorage | null,
    userId: string,
    deviceId: string,
  ) {
    this.#storage = storage;
    this.#key = `${KEY_PREFIX}:${userId}:${deviceId}`;
  }

  list(): PendingRetract[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.#storage?.getItem(this.#key) ?? "[]");
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((raw) => {
      const entry = readEntry(raw);
      return entry ? [entry] : [];
    });
  }

  /** Add or replace. False when it did not stick: nothing may be sent. */
  save(entry: PendingRetract): boolean {
    const rest = this.list().filter((e) => e.key !== entry.key);
    if (rest.length >= RETRACT_MAX_PENDING) return false;
    this.#write([...rest, entry]);
    return this.list().some(
      (e) => e.key === entry.key && sameList(e.mids, entry.mids),
    );
  }

  remove(key: string): void {
    this.#write(this.list().filter((e) => e.key !== key));
  }

  clear(): void {
    this.#write([]);
  }

  #write(entries: PendingRetract[]): void {
    try {
      if (entries.length) {
        this.#storage?.setItem(this.#key, JSON.stringify(entries));
      } else {
        this.#storage?.removeItem(this.#key);
      }
    } catch {
      // `save` reads back, so a store that cannot persist is noticed there
    }
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function readEntry(raw: unknown): PendingRetract | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const mids = stringList(e.mids);
  if (
    typeof e.key !== "string" ||
    typeof e.conversation !== "string" ||
    typeof e.channelId !== "string" ||
    typeof e.at !== "number" ||
    !mids.length ||
    mids.length > RETRACT_MAX_IDS
  ) {
    return null;
  }
  const blobs: Record<string, string[]> = {};
  const ids: Record<string, string> = {};
  const rawBlobs = (e.blobs ?? {}) as Record<string, unknown>;
  const rawIds = (e.ids ?? {}) as Record<string, unknown>;
  for (const mid of mids) {
    const list = stringList(rawBlobs[mid]);
    if (list.length) blobs[mid] = list;
    if (typeof rawIds[mid] === "string") ids[mid] = rawIds[mid] as string;
  }
  return {
    key: e.key,
    conversation: e.conversation,
    channelId: e.channelId,
    mids,
    blobs,
    ids,
    at: e.at,
  };
}

// ---- Outcomes -----------------------------------------------------------------

export type DeleteForEveryoneResult =
  /** Sent to every device of the other person. Not a promise they see it. */
  | { ok: true }
  /** These cannot be taken back; nothing was sent and nothing was removed. */
  | { ok: false; reason: "cannot_retract"; ids: string[] }
  /** Kept, and tried again: a device of theirs cannot honor it yet. */
  | { ok: false; reason: "peer_lacks"; deviceIds: string[] }
  /** Kept, and tried again: it has not reached the server yet. */
  | { ok: false; reason: "pending" }
  /** This app is too old. Nothing was sent and nothing was removed. */
  | { ok: false; reason: "unsupported" }
  /** Not a 1:1 encrypted chat, or not one's own sent message. */
  | { ok: false; reason: "not_allowed" }
  /** The chat's encryption is being turned off; settle that first. */
  | { ok: false; reason: "downgrade" }
  /** It could not be written down first, so it was not started. */
  | { ok: false; reason: "not_saved" };

/** A waiting delete that ended without reaching the other side. */
export type RetractNotice = {
  key: string;
  channelId: string;
  /** Row ids here, when they are still known. */
  ids: string[];
  count: number;
  reason: "cannot_retract" | "gave_up";
  at: number;
};

/** What one native call and its submission did. */
type Attempt =
  | { kind: "sent" }
  | { kind: "kept"; reason: "peer_lacks"; deviceIds: string[] }
  | { kind: "kept"; reason: "pending" | "downgrade" }
  | { kind: "refused"; reason: "cannot_retract"; ids: string[] }
  | { kind: "refused"; reason: "mids" | "not_allowed" | "unsupported" };

export interface RetractPorts {
  now(): number;
  mintKey(): string;
  store(): PendingRetracts | null;
  /** `e2ee_delete_for_everyone` by `mids`, bundles fetched on demand. */
  native(
    conversation: string,
    mids: string[],
  ): Promise<{ payload: unknown; mids?: unknown }>;
  /** `POST /e2ee/messages`; the receipts. */
  post(payload: unknown): Promise<unknown>;
  receipts(receipts: unknown): Promise<void>;
  /** Read the other person's signed device listing once. */
  reconcile(conversation: string): Promise<void>;
  releaseBlobs(blobIds: string[]): void;
  notify(notice: RetractNotice): void;
  log(step: string, error: unknown): void;
}

export class Retractor {
  #ports: RetractPorts;
  #active = new Set<string>();
  #resuming: Promise<void> | null = null;
  #stopped = false;

  constructor(ports: RetractPorts) {
    this.#ports = ports;
  }

  stop(): void {
    this.#stopped = true;
  }

  /** The user's own request. Each row carries its mid and its files. */
  async start(
    conversation: string,
    channelId: string,
    rows: { id: string; mid: string; blobIds: string[] }[],
  ): Promise<DeleteForEveryoneResult> {
    const store = this.#ports.store();
    if (!rows.length || rows.length > RETRACT_MAX_IDS) {
      return { ok: false, reason: "not_allowed" };
    }
    if (!store) return { ok: false, reason: "not_saved" };

    const entry: PendingRetract = {
      key: this.#ports.mintKey(),
      conversation,
      channelId,
      mids: [...new Set(rows.map((r) => r.mid))],
      blobs: {},
      ids: {},
      at: this.#ports.now(),
    };
    for (const row of rows) {
      if (row.blobIds.length) entry.blobs[row.mid] = [...row.blobIds];
      entry.ids[row.mid] = row.id;
    }

    this.#active.add(entry.key);
    try {
      // Before the call: from here on a crash cannot lose what is owed
      if (!store.save(entry)) return { ok: false, reason: "not_saved" };
      const attempt = await this.#attempt(entry);
      switch (attempt.kind) {
        case "sent":
          return { ok: true };
        case "kept":
          // Refused before anything moved, and the user has to act: nothing
          // is owed, and a later surprise delete is not wanted
          if (attempt.reason === "downgrade") store.remove(entry.key);
          return attempt.reason === "peer_lacks"
            ? {
                ok: false,
                reason: "peer_lacks",
                deviceIds: attempt.deviceIds,
              }
            : { ok: false, reason: attempt.reason };
        case "refused":
          // Refused whole before anything moved: nothing is owed
          store.remove(entry.key);
          if (attempt.reason === "cannot_retract") {
            return {
              ok: false,
              reason: "cannot_retract",
              ids: attempt.ids.map((mid) => entry.ids[mid] ?? mid),
            };
          }
          return {
            ok: false,
            reason: attempt.reason === "mids" ? "not_allowed" : attempt.reason,
          };
      }
    } finally {
      this.#active.delete(entry.key);
    }
  }

  /** Send again whatever is still owed. Start-up and reconnect. */
  resume(): Promise<void> {
    this.#resuming ??= this.#resumeAll().finally(() => {
      this.#resuming = null;
    });
    return this.#resuming;
  }

  async #resumeAll(): Promise<void> {
    const store = this.#ports.store();
    if (!store) return;
    for (const entry of store.list()) {
      if (this.#stopped) return;
      if (this.#active.has(entry.key)) continue;
      this.#active.add(entry.key);
      try {
        await this.#resend(store, entry);
      } catch (error) {
        this.#ports.log("resend", error);
      } finally {
        this.#active.delete(entry.key);
      }
    }
  }

  async #resend(store: PendingRetracts, entry: PendingRetract): Promise<void> {
    if (this.#ports.now() - entry.at > RETRACT_MAX_AGE_MS) {
      store.remove(entry.key);
      this.#tell(entry, entry.mids, "gave_up");
      return;
    }

    let current = entry;
    // Each pass drops at least one message, so this ends
    for (let pass = 0; pass <= RETRACT_MAX_IDS; pass++) {
      const attempt = await this.#attempt(current);
      if (attempt.kind === "sent" || attempt.kind === "kept") return;

      if (attempt.reason === "cannot_retract") {
        // Final on a resend: say so, and go on with the others
        const refused = new Set(attempt.ids);
        const named = current.mids.filter((mid) => refused.has(mid));
        const gone = named.length ? named : current.mids;
        this.#tell(current, gone, "cannot_retract");
        const next = without(current, gone);
        if (!next) {
          store.remove(entry.key);
          return;
        }
        store.save(next);
        current = next;
        continue;
      }

      if (attempt.reason === "mids" && current.mids.length > 1) {
        // One message the core no longer knows refuses the whole batch
        // (an expired one, say). Each on its own, so the rest still go.
        await this.#resendEach(store, current);
        return;
      }

      store.remove(entry.key);
      this.#tell(current, current.mids, "gave_up");
      return;
    }
  }

  async #resendEach(
    store: PendingRetracts,
    entry: PendingRetract,
  ): Promise<void> {
    let left: PendingRetract | null = entry;
    for (const mid of entry.mids) {
      if (this.#stopped || !left) return;
      const one = { ...entry, mids: [mid], blobs: pick(entry.blobs, mid) };
      const attempt = await this.#submit(one);
      if (attempt.kind === "kept") continue;
      if (attempt.kind === "sent") {
        this.#ports.releaseBlobs(one.blobs[mid] ?? []);
      } else {
        this.#tell(
          entry,
          [mid],
          attempt.reason === "cannot_retract" ? "cannot_retract" : "gave_up",
        );
      }
      left = without(left, [mid]);
      if (left) store.save(left);
      else store.remove(entry.key);
    }
  }

  /** One submission, and on success the entry's end. */
  async #attempt(entry: PendingRetract): Promise<Attempt> {
    const attempt = await this.#submit(entry);
    if (attempt.kind === "sent") {
      this.#ports.store()?.remove(entry.key);
      this.#ports.releaseBlobs(Object.values(entry.blobs).flat());
    }
    return attempt;
  }

  async #submit(entry: PendingRetract): Promise<Attempt> {
    let result: { payload: unknown };
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this.#ports.native(entry.conversation, entry.mids);
        break;
      } catch (error) {
        const lacks =
          isTypedError(error) && error.type === "peer_lacks_capability";
        if (lacks && attempt === 0) {
          // Their listing may have moved on: read it once, try once more
          try {
            await this.#ports.reconcile(entry.conversation);
          } catch (reconcileError) {
            this.#ports.log("reconcile", reconcileError);
          }
          continue;
        }
        return classify(error);
      }
    }

    let receipts: unknown;
    try {
      receipts = await this.#ports.post(result.payload);
    } catch (error) {
      this.#ports.log("post", error);
      return { kind: "kept", reason: "pending" };
    }
    try {
      await this.#ports.receipts(receipts);
    } catch (error) {
      this.#ports.log("receipts", error);
    }
    return retractDelivered(receipts)
      ? { kind: "sent" }
      : { kind: "kept", reason: "pending" };
  }

  #tell(
    entry: PendingRetract,
    mids: string[],
    reason: RetractNotice["reason"],
  ): void {
    this.#ports.notify({
      key: `${entry.key}:${mids[0]}`,
      channelId: entry.channelId,
      ids: mids.flatMap((mid) => entry.ids[mid] ?? []),
      count: mids.length,
      reason,
      at: this.#ports.now(),
    });
  }
}

function pick(
  blobs: Record<string, string[]>,
  mid: string,
): Record<string, string[]> {
  return blobs[mid] ? { [mid]: blobs[mid] } : {};
}

/** `entry` without `mids`, or null when none is left. */
function without(entry: PendingRetract, mids: string[]): PendingRetract | null {
  const gone = new Set(mids);
  const left = entry.mids.filter((mid) => !gone.has(mid));
  if (!left.length) return null;
  const blobs = { ...entry.blobs };
  for (const mid of mids) delete blobs[mid];
  return { ...entry, mids: left, blobs };
}

/**
 * What a rejected `e2ee_delete_for_everyone` means. Anything the core did
 * not name is kept: it may have run, and then the other side is owed.
 */
function classify(error: unknown): Attempt {
  if (isUnknownCommand("e2ee_delete_for_everyone", error)) {
    return { kind: "refused", reason: "unsupported" };
  }
  if (!isTypedError(error)) return { kind: "kept", reason: "pending" };
  switch (error.type) {
    case "peer_lacks_capability":
      return {
        kind: "kept",
        reason: "peer_lacks",
        deviceIds: stringList(error.device_ids),
      };
    case "cannot_retract":
      return {
        kind: "refused",
        reason: "cannot_retract",
        ids: stringList((error as { ids?: unknown }).ids),
      };
    case "peer_downgraded":
      return { kind: "kept", reason: "downgrade" };
    case "not_enabled":
      return { kind: "refused", reason: "not_allowed" };
    case "invalid_argument":
      if (error.field === "downgrade_pending") {
        return { kind: "kept", reason: "downgrade" };
      }
      return {
        kind: "refused",
        reason: error.field === "mids" ? "mids" : "not_allowed",
      };
    default:
      return { kind: "kept", reason: "pending" };
  }
}

/**
 * Whether the server took the delete for every target: each receipt queued,
 * or for a device that no longer exists, and at least one queued. A full
 * queue, an unknown answer or no live device at all is not done.
 */
export function retractDelivered(receipts: unknown): boolean {
  if (!Array.isArray(receipts) || !receipts.length) return false;
  let queued = false;
  for (const receipt of receipts) {
    const status = (receipt as { status?: unknown } | null)?.status;
    if (status === "Queued") queued = true;
    else if (status !== "UnknownDevice") return false;
  }
  return queued;
}

// ---- Blobs --------------------------------------------------------------------

/** Tries for one blob: the first and three more. */
export const BLOB_DELETE_TRIES = 4;
const BLOB_RETRY_MS = 2_000;
const BLOB_RETRY_MAX_MS = 30_000;

/**
 * Delete one encrypted file from the file server. 404 is done. A server
 * without the route (405, 501) is never asked again. A rate limit, a server
 * error and a network failure are tried again, a few times.
 */
export async function deleteBlob(
  ports: {
    request(
      blobId: string,
    ): Promise<{ status: number; retryAfterMs?: number | null }>;
    sleep(ms: number): Promise<void>;
  },
  blobId: string,
): Promise<"done" | "gave_up" | "unsupported"> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(blobId)) return "gave_up";
  for (let attempt = 1; ; attempt++) {
    let status = 0;
    let retryAfterMs: number | null | undefined;
    try {
      ({ status, retryAfterMs } = await ports.request(blobId));
    } catch {
      status = 0;
    }
    if ((status >= 200 && status < 300) || status === 404 || status === 410) {
      return "done";
    }
    if (status === 405 || status === 501) return "unsupported";
    if (status !== 0 && status !== 429 && status < 500) return "gave_up";
    if (attempt >= BLOB_DELETE_TRIES) return "gave_up";
    await ports.sleep(
      Math.min(
        typeof retryAfterMs === "number" && retryAfterMs > 0
          ? retryAfterMs
          : BLOB_RETRY_MS * 2 ** (attempt - 1),
        BLOB_RETRY_MAX_MS,
      ),
    );
  }
}

/**
 * The files of this device's own timed messages, held for the one moment
 * they may be released: a sweep finding the time up. Nothing else here
 * deletes a file, so a removal reported from anywhere cannot.
 */
export class OwnBlobs {
  #rows = new Map<string, { expiresAt: number; blobIds: string[] }>();

  track(id: string, expiresAt: number, blobIds: string[]): void {
    if (blobIds.length) this.#rows.set(id, { expiresAt, blobIds });
  }

  /**
   * The row went away. Its files are let go only if its own time is up; an
   * earlier removal (a delete here, or a report that may be forged) is not
   * an expiry.
   */
  rowRemoved(id: string, now: number): void {
    const row = this.#rows.get(id);
    if (row && row.expiresAt > now) this.#rows.delete(id);
  }

  forget(id: string): void {
    this.#rows.delete(id);
  }

  /** The files whose message expired, once. */
  takeDue(now: number): string[] {
    const due: string[] = [];
    for (const [id, row] of this.#rows) {
      if (row.expiresAt > now) continue;
      this.#rows.delete(id);
      due.push(...row.blobIds);
    }
    return due;
  }

  clear(): void {
    this.#rows.clear();
  }
}
