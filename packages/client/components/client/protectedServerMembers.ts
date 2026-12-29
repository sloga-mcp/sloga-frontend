/**
 * Who is a member of a server, for telling whom its lists still name though
 * they are gone. The app's own collection can't say that: it holds only the
 * members it came across, and keeps those who left while it was offline.
 *
 * Known only after one complete answer, and kept up by the events since.
 * Before that, "not in it" means nothing.
 *
 * Pure: no Solid, SDK or bridge import, loadable by `node --test`.
 */

/** When each member joined, ms by the server's clock; null: not told. */
export type MemberList = ReadonlyMap<string, number | null>;

export interface ServerMembersDeps {
  /** `GET /servers/<id>/members`, all of them. */
  fetch(serverId: string): Promise<unknown>;
  selfUserId(): string | null;
  changed(serverId: string): void;
  log(line: string): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A complete list, or null. One row that can't be read, or an answer without
 * the person who asked, and it says nothing about who is not in it.
 */
export function memberList(
  serverId: string,
  self: string | null,
  body: unknown,
): Map<string, number | null> | null {
  if (!isRecord(body) || !Array.isArray(body.members)) return null;
  const out = new Map<string, number | null>();
  for (const row of body.members as unknown[]) {
    const id = isRecord(row) ? row._id : null;
    if (!isRecord(id) || id.server !== serverId) return null;
    if (typeof id.user !== "string" || id.user === "") return null;
    const at = Date.parse(String((row as Record<string, unknown>).joined_at));
    out.set(id.user, Number.isNaN(at) ? null : at);
  }
  return self !== null && out.has(self) ? out : null;
}

export class ServerMembers {
  readonly #deps: ServerMembersDeps;
  readonly #held = new Map<string, MemberList>();
  /** Who came (a time) or went (null) while a server's list is read. */
  readonly #reading = new Map<string, Map<string, number | null>>();

  constructor(deps: ServerMembersDeps) {
    this.#deps = deps;
  }

  /** null: not known, which is not "nobody". */
  of(serverId: string): MemberList | null {
    return this.#held.get(serverId) ?? null;
  }

  /** Never rejects; what is held stays if it fails. */
  async read(serverId: string): Promise<void> {
    if (this.#reading.has(serverId)) return;
    const meanwhile = new Map<string, number | null>();
    this.#reading.set(serverId, meanwhile);
    let body: unknown = null;
    try {
      body = await this.#deps.fetch(serverId);
    } catch {
      // Said below
    }
    // Events were missed since: read again by `reconnected`
    if (this.#reading.get(serverId) !== meanwhile) return;
    this.#reading.delete(serverId);
    const next = memberList(serverId, this.#deps.selfUserId(), body);
    if (next === null) {
      this.#deps.log("[protected] members not read");
      return;
    }
    for (const [userId, at] of meanwhile) {
      if (at === null) next.delete(userId);
      else next.set(userId, at);
    }
    this.#held.set(serverId, next);
    this.#deps.changed(serverId);
  }

  /** Later than any time a server names. */
  joined(serverId: string, userId: string): void {
    this.#event(serverId, userId, Number.POSITIVE_INFINITY);
  }

  left(serverId: string, userId: string): void {
    this.#event(serverId, userId, null);
  }

  #event(serverId: string, userId: string, at: number | null): void {
    this.#reading.get(serverId)?.set(userId, at);
    const held = this.#held.get(serverId);
    if (held === undefined) return;
    const next = new Map(held);
    if (at === null) next.delete(userId);
    else next.set(userId, at);
    this.#held.set(serverId, next);
    this.#deps.changed(serverId);
  }

  /** Events may have been missed: every list known or being read, once more. */
  reconnected(): void {
    const ids = new Set([...this.#held.keys(), ...this.#reading.keys()]);
    this.#reading.clear();
    for (const id of ids) void this.read(id);
  }
}
