/**
 * Protected channels: how much of a channel's file storage each member uses
 * (S3 lane F1n, backend "B5 extension"). The channel's owner only.
 *
 * `GET /channels/:id/protected_storage/members` answers the owner with
 * `{ members: [{ user_id, bytes }] }`, largest first, 100 rows at most;
 * everyone else gets the 404 a non-seated caller gets. The server decides
 * who that is: `storageMembersShown` is only about what is drawn.
 *
 * Nothing here polls and nothing is asked for by itself: one request per
 * opening of the section, and one per press of its retry button.
 *
 * Pure: no Solid, SDK or lingui imports, loadable by `node --test`.
 */
import {
  type StorageClient,
  STORAGE_REOPEN_MS,
  storageMeterShown,
  storageRequest,
} from "./protectedStorageMeter.ts";

/** The server's cut; with this many rows there may be more. */
export const STORAGE_MEMBERS_MAX = 100;

export interface StorageMemberRow {
  userId: string;
  bytes: number;
}

/** Whether the owner's page has the section. */
export function storageMembersShown(
  i: { owner: boolean } & Parameters<typeof storageMeterShown>[0],
): boolean {
  return i.owner === true && storageMeterShown(i);
}

const USER_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The body's rows in the server's order, or null. One malformed row makes
 * all of it unknown: a list with a row left out would still look complete,
 * and the owner decides from it whose files to ask about. So does a member
 * named twice, or more rows than the server ever sends. Fields this build
 * doesn't know are not kept.
 */
export function parseStorageMembers(
  body: unknown,
): readonly StorageMemberRow[] | null {
  if (typeof body !== "object" || body === null) return null;
  const { members } = body as Record<string, unknown>;
  if (!Array.isArray(members) || members.length > STORAGE_MEMBERS_MAX) {
    return null;
  }
  const rows: StorageMemberRow[] = [];
  const seen = new Set<string>();
  // a hole in the array is a malformed row too
  for (const row of members as unknown[]) {
    if (typeof row !== "object" || row === null) return null;
    const { user_id, bytes } = row as Record<string, unknown>;
    if (typeof user_id !== "string" || !USER_ID.test(user_id)) return null;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
      return null;
    if (seen.has(user_id)) return null;
    seen.add(user_id);
    rows.push({ userId: user_id, bytes });
  }
  return rows;
}

export type StorageMembersAnswer =
  | { kind: "rows"; rows: readonly StorageMemberRow[] }
  /** 404: not this user's to see, or no such route. */
  | { kind: "absent" }
  | { kind: "failed" };

/** What the section shows; `hidden` = not even its heading. */
export type StorageMembersView =
  | { kind: "hidden" }
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "empty" }
  | { kind: "rows"; rows: readonly StorageMemberRow[]; top: boolean };

export function storageMembersView(i: {
  answer: StorageMembersAnswer | null;
  loading: boolean;
}): StorageMembersView {
  const { answer } = i;
  if (answer === null) return { kind: "loading" };
  switch (answer.kind) {
    case "absent":
      return { kind: "hidden" };
    case "failed":
      return { kind: i.loading ? "loading" : "failed" };
    case "rows": {
      const { rows } = answer;
      // the rows there are stay while they are asked for again
      return rows.length === 0
        ? { kind: "empty" }
        : { kind: "rows", rows, top: rows.length >= STORAGE_MEMBERS_MAX };
    }
    default: {
      const _exhaustive: never = answer;
      return { kind: "hidden" };
    }
  }
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** User lookups in flight; the list has up to 100 rows. */
export const STORAGE_LOOKUPS_IN_FLIGHT = 4;

/**
 * Asks for the users of a list, each once, a few at a time. A lookup that
 * fails is not asked again: its row keeps "Unknown member".
 */
export class StorageMemberLookups {
  readonly #fetch: (userId: string) => Promise<unknown>;
  readonly #asked = new Set<string>();
  #queue: string[] = [];
  #running = 0;

  constructor(fetch: (userId: string) => Promise<unknown>) {
    this.#fetch = fetch;
  }

  ask(userIds: readonly string[]): void {
    for (const id of userIds) {
      if (this.#asked.has(id)) continue;
      this.#asked.add(id);
      this.#queue.push(id);
    }
    this.#next();
  }

  /** The list is gone: what was not started yet may be asked for again. */
  stop(): void {
    for (const id of this.#queue) this.#asked.delete(id);
    this.#queue = [];
  }

  #next(): void {
    while (this.#running < STORAGE_LOOKUPS_IN_FLIGHT) {
      const id = this.#queue.shift();
      if (id === undefined) return;
      this.#running++;
      void this.#one(id).finally(() => {
        this.#running--;
        this.#next();
      });
    }
  }

  async #one(id: string): Promise<void> {
    try {
      await this.#fetch(id);
    } catch {
      // the row reads "Unknown member"; nothing else depends on it
    }
  }
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

interface RawAnswer {
  status: number;
  body: unknown;
}

interface Entry {
  /** Null = not answered yet. */
  answer: StorageMembersAnswer | null;
  at: number;
  inFlight: Promise<void> | null;
}

export class ProtectedStorageMembers {
  readonly #get: (path: string) => Promise<RawAnswer>;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Map<string, Set<() => void>>();

  constructor(
    get: (path: string) => Promise<RawAnswer>,
    now: () => number = () => Date.now(),
  ) {
    this.#get = get;
    this.#now = now;
  }

  current(channelId: string): StorageMembersAnswer | null {
    return this.#entries.get(channelId)?.answer ?? null;
  }

  loading(channelId: string): boolean {
    return !!this.#entries.get(channelId)?.inFlight;
  }

  /**
   * Ask unless an answer, a failed one included, is younger than `maxAgeMs`
   * or on its way. 0 always asks. Never rejects.
   */
  load(channelId: string, maxAgeMs: number = STORAGE_REOPEN_MS): Promise<void> {
    const entry: Entry = this.#entries.get(channelId) ?? {
      answer: null,
      at: 0,
      inFlight: null,
    };
    if (entry.inFlight) return entry.inFlight;
    if (entry.answer !== null) {
      const age = this.#now() - entry.at;
      // a clock that went backwards is not recent
      if (age >= 0 && age < maxAgeMs) return Promise.resolve();
    }
    this.#entries.set(channelId, entry);
    const asked = this.#ask(channelId).then((answer) => {
      entry.answer = answer;
      entry.at = this.#now();
      entry.inFlight = null;
      this.#tell(channelId);
    });
    entry.inFlight = asked;
    this.#tell(channelId);
    return asked;
  }

  /** A 404 hides the section until the page is opened again. */
  forgetAbsent(channelId: string): void {
    const entry = this.#entries.get(channelId);
    if (entry?.answer?.kind === "absent" && !entry.inFlight) {
      this.#entries.delete(channelId);
    }
  }

  /** `fn` when asking starts and after each answer. Returns the unsubscribe. */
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

  async #ask(channelId: string): Promise<StorageMembersAnswer> {
    try {
      const { status, body } = await this.#get(
        `/channels/${channelId}/protected_storage/members`,
      );
      if (status === 404) return { kind: "absent" };
      const rows = status === 200 ? parseStorageMembers(body) : null;
      return rows === null ? { kind: "failed" } : { kind: "rows", rows };
    } catch {
      return { kind: "failed" };
    }
  }

  #tell(channelId: string): void {
    for (const fn of [...(this.#listeners.get(channelId) ?? [])]) fn();
  }
}

const byClient = new WeakMap<
  object,
  { userId: string | null; members: ProtectedStorageMembers }
>();

/** This session's answers; another account never sees them. */
export function storageMembersOf(
  client: StorageClient,
): ProtectedStorageMembers {
  const userId = client.user?.id ?? null;
  const held = byClient.get(client);
  if (held && held.userId === userId) return held.members;
  const members = new ProtectedStorageMembers((path) =>
    storageRequest(client, path),
  );
  byClient.set(client, { userId, members });
  return members;
}
