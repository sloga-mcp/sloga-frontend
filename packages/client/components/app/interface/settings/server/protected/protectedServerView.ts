/**
 * Which parts the "Protected server" page has, and for whom.
 *
 * Pure: type imports only, run by `node --test`.
 */
import type {
  ServerSnapshot,
  SnapshotProblem,
} from "../../../../../client/protectedServerTypes";

/** Whether the server's settings have the page: never in an ordinary one. */
export function serverPageShown(server: { protectedMode: unknown }): boolean {
  return server.protectedMode === true;
}

export interface ServerPageParts {
  /**
   * Seats and devices, and what became of the last change; only the owner has
   * them. Not in a server Sloga closed: nobody reads or calls there any more
   * and nobody new gets in, so there is nothing left to manage.
   */
  manage: boolean;
  /** The owner is here, and this device can't do their work. */
  cannotManage: boolean;
  /** Offers a size: nothing was ever granted. */
  chooseSize: boolean;
  /** Deleting the server is explained and offered. */
  remove: boolean;
}

export function serverPageParts(i: {
  owner: boolean;
  /** This device can do the owner's work. */
  able: boolean;
  snapshot:
    | Pick<ServerSnapshot, "state" | "unknown_state" | "slot_cap">
    | undefined;
}): ServerPageParts {
  const s = i.snapshot;
  const manage = i.owner && s?.state !== "terminated";
  return {
    manage,
    cannotManage: manage && !i.able,
    chooseSize:
      i.owner &&
      s !== undefined &&
      s.state === null &&
      !s.unknown_state &&
      !s.slot_cap,
    remove: i.owner,
  };
}

/** The line about the server's answer itself. */
export type AnswerLine = "loading" | "not_read" | null;

/** `fresh`: `snapshotFresh` of it. */
export function answerLine(i: {
  snapshot: object | undefined;
  fresh: boolean;
  problem: SnapshotProblem | undefined;
}): AnswerLine {
  if (i.problem !== undefined) return "not_read";
  if (i.snapshot === undefined) return "loading";
  return i.fresh ? null : "not_read";
}

/**
 * The channel to ask for the storage: any this person is seated in, since
 * every channel answers for the whole server. null: none.
 */
export function storageChannel(
  snapshot: Pick<ServerSnapshot, "channels"> | undefined,
): string | null {
  for (const [id, channel] of snapshot?.channels ?? []) {
    if (channel.self_seated) return id;
  }
  return null;
}
