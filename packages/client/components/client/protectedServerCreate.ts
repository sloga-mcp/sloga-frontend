/**
 * Creating a Protected server and its channels: what the dialogs offer, what
 * stands in the way, and what became of it. What may be signed is decided by
 * the native part; here it is only said earlier and in words.
 *
 * Pure: type imports only, loadable by `node --test`.
 */
import { apiErrorType } from "./apiErrorType.ts";
import type { AppKind } from "./protectedServerNotice.ts";
import type { NewChannel } from "./protectedServerOwner.ts";
import type {
  ProtectedServerGrantState,
  ServerBatchProgress,
  ServerSnapshot,
  SnapshotProblem,
} from "./protectedServerTypes.ts";

// ---------------------------------------------------------------------------
// What this device can do
// ---------------------------------------------------------------------------

/** Why this device can't make encrypted text channels; null: it can. */
export type DeviceBlock = "needs_app" | "needs_e2ee" | "not_ready";

export interface DeviceInput {
  app: AppKind;
  /** The encrypted text channels run here, for Protected servers too. */
  able: boolean;
  /** They would, were encryption turned on. */
  e2eeOff: boolean;
}

/** Only the Windows, Linux and Android apps can (`other`). */
export function deviceBlock(i: DeviceInput): DeviceBlock | null {
  if (i.app !== "other") return "needs_app";
  if (i.able) return null;
  return i.e2eeOff ? "needs_e2ee" : "not_ready";
}

/**
 * The choice "Protected server" in "Create server". null: not shown.
 * `offers`: the sizes the server has on offer.
 */
export function serverChoice(
  i: DeviceInput & { staff: boolean; offers: number },
): "offered" | DeviceBlock | null {
  if (!i.staff || i.offers === 0) return null;
  return deviceBlock(i) ?? "offered";
}

// ---------------------------------------------------------------------------
// A new channel: what stands in the way
// ---------------------------------------------------------------------------

export type ChannelKind = "text" | "voice";

export type ChannelBlock =
  | { kind: "not_owner" }
  | { kind: DeviceBlock }
  /** The server is being asked. */
  | { kind: "reading" }
  /** It didn't answer, or the answer is too old. */
  | { kind: "not_read" }
  /** Not a state in which one can be made. */
  | { kind: "state"; state: BlockingState }
  /** New ones are switched off for everybody. */
  | { kind: "off" }
  | { kind: "full"; max: number };

/** `none`: no size was ever chosen. `unknown`: a word this app can't read. */
export type BlockingState =
  | Exclude<ProtectedServerGrantState, "active">
  | "none"
  | "unknown";

type SnapshotState = Pick<ServerSnapshot, "state" | "unknown_state">;

function blockingState(s: SnapshotState): BlockingState | null {
  if (s.unknown_state) return "unknown";
  if (s.state === "active") return null;
  return s.state ?? "none";
}

/** Why no encrypted text channel can be made; the first reason that holds. */
export function textBlock(
  i: DeviceInput & {
    owner: boolean;
    snapshot: SnapshotState | undefined;
    /** `snapshotFresh` of it. */
    fresh: boolean;
    problem: SnapshotProblem | undefined;
    /** Most text channels of a server; null: none can be made now. */
    max: number | null;
    count: number;
  },
): ChannelBlock | null {
  if (!i.owner) return { kind: "not_owner" };
  const device = deviceBlock(i);
  if (device !== null) return { kind: device };
  const waits: ChannelBlock =
    i.problem === undefined ? { kind: "reading" } : { kind: "not_read" };
  if (i.snapshot === undefined) return waits;
  const state = blockingState(i.snapshot);
  if (state !== null) return { kind: "state", state };
  if (!i.fresh) return waits;
  if (i.max === null) return { kind: "off" };
  if (i.count >= i.max) return { kind: "full", max: i.max };
  return null;
}

/**
 * Why no voice channel can be made. The server takes one while it is active,
 * and before it has a size; in every other state it refuses. `off`: known to
 * be, never guessed.
 */
export function voiceBlock(i: {
  snapshot: SnapshotState | undefined;
  off: boolean;
}): ChannelBlock | null {
  const state = i.snapshot ? blockingState(i.snapshot) : null;
  if (state !== null && state !== "none") return { kind: "state", state };
  return i.off ? { kind: "off" } : null;
}

/** What the dialog starts with; it never changes by itself. */
export function firstKind(owner: boolean, app: AppKind): ChannelKind {
  return owner && app === "other" ? "text" : "voice";
}

// ---------------------------------------------------------------------------
// A new channel: what goes into it
// ---------------------------------------------------------------------------

/**
 * Every text channel this device has heard of in a server, from whatever
 * side: one too many only makes the native window say more.
 */
export function knownTextChannels(i: {
  /** Protected channels in the app's own list. */
  listed: readonly string[];
  snapshot: Pick<ServerSnapshot, "channels" | "unreadable"> | undefined;
  /** Channels this device holds a list of for this server. */
  held: readonly string[];
}): string[] {
  return [
    ...new Set([
      ...i.listed,
      ...(i.snapshot?.channels.keys() ?? []),
      ...(i.snapshot?.unreadable ?? []),
      ...i.held,
    ]),
  ].sort();
}

export type OwnerDevices =
  | {
      kind: "devices";
      ids: string[];
      /** Not every channel could be asked who manages it. */
      partly: boolean;
    }
  /** The account's devices are not loaded. */
  | { kind: "not_loaded" }
  /** Every other channel names its devices, and this one is not there. */
  | { kind: "not_managing" };

/**
 * The devices that will manage the new channel: those that manage the others
 * and are still in the account, this one always and first. The first channel
 * takes this device alone; so does native.
 */
export function newOwnerDevices(i: {
  self: string;
  /** The account's devices; null: not known. */
  own: readonly string[] | null;
  /** What each other channel names; null: not known. */
  named: readonly (readonly string[] | null)[];
  max: number;
  /** Asked for after one of the others was refused. */
  onlySelf: boolean;
}): OwnerDevices {
  const { self, own, named } = i;
  const only: OwnerDevices = { kind: "devices", ids: [self], partly: false };
  if (named.length === 0) return only;
  const known = named.filter((n) => n !== null);
  if (known.length === named.length && !known.some((n) => n.includes(self))) {
    return { kind: "not_managing" };
  }
  if (i.onlySelf) return only;
  if (own === null) return { kind: "not_loaded" };
  const others = [...new Set(known.flat())]
    .filter((id) => id !== self && own.includes(id))
    .sort();
  return {
    kind: "devices",
    ids: [self, ...others].slice(0, Math.max(1, i.max)),
    partly: known.length < named.length,
  };
}

/** What is known of a member for a seat; undefined: not in the server. */
export interface SeatMember {
  canView: boolean;
  bot: boolean;
}

/**
 * Who gets a seat from the start: everybody on a list this device checked
 * who is still a member and will see the channel. The owner is not in it;
 * they always have one.
 */
export function startingSeats(i: {
  ownerId: string;
  /** The checked list of every other channel; null: it has none. */
  lists: readonly (readonly string[] | null)[];
  member: (userId: string) => SeatMember | undefined;
}): string[] {
  const seated = new Set(i.lists.flatMap((l) => l ?? []));
  seated.delete(i.ownerId);
  return [...seated]
    .filter((id) => {
      const m = i.member(id);
      return m !== undefined && m.canView && !m.bot;
    })
    .sort();
}

/** What the owner's work is asked for; null: something is still missing. */
export function newChannel(i: {
  name: string;
  /** Known text channels of the server. */
  known: readonly string[];
  /** The native part holds one this app doesn't show. */
  notFirst: boolean;
  seats: readonly string[];
  onlyMe: boolean;
  deviceCap: number | null | undefined;
  devices: OwnerDevices;
  showEarlier: boolean;
}): NewChannel | null {
  const name = i.name.trim();
  if (name === "" || i.devices.kind !== "devices") return null;
  if (typeof i.deviceCap !== "number") return null;
  return {
    name,
    seats: i.onlyMe ? [] : [...i.seats],
    deviceCap: i.deviceCap,
    ownerDevices: i.devices.ids,
    history: i.showEarlier ? "visible" : "hidden",
    firstChannel: i.known.length === 0 && !i.notFirst,
  };
}

// ---------------------------------------------------------------------------
// What became of it
// ---------------------------------------------------------------------------

/**
 * How a creation ended that had no answer for a while. `unknown`: nothing is
 * told of it here any more.
 */
export function createEnd(
  channelId: string,
  batch: Pick<ServerBatchProgress, "kind" | "done" | "leftOut"> | undefined,
): "created" | "refused" | "unknown" {
  if (batch?.kind !== "genesis") return "unknown";
  if (batch.done.includes(channelId)) return "created";
  return batch.leftOut.some((l) => l.channelId === channelId)
    ? "refused"
    : "unknown";
}

export type CreateFailure =
  /** The person said no in the native window. */
  | "cancelled"
  | "behind"
  | "list_not_read"
  | "window_busy"
  | "device_removed"
  | "not_managing"
  /** Native holds another text channel of the server. */
  | "not_first"
  /** Another device of the account can't be named. */
  | "own_devices"
  | "conflict"
  | "off"
  | "full"
  | "seats_full"
  /** More people than one channel can have. */
  | "too_many_people"
  | "people"
  | "not_allowed"
  | "refused"
  | "network"
  /** None of these: the general words say what it is. */
  | "other";

const NATIVE_FAILURES: Readonly<Record<string, CreateFailure>> = {
  declined: "cancelled",
  busy: "window_busy",
  server_binding_conflict: "conflict",
};

const SERVER_FAILURES: Readonly<Record<string, CreateFailure>> = {
  FeatureDisabled: "off",
  TooManyChannels: "full",
  SeatCapReached: "seats_full",
  SeatListNamesRemovedUsers: "people",
  NotOwner: "not_allowed",
  NotPrivileged: "not_allowed",
  MissingPermission: "not_allowed",
  InvalidOperation: "refused",
  FailedValidation: "refused",
  InternalError: "network",
  DatabaseError: "network",
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const from = (
  table: Readonly<Record<string, CreateFailure>>,
  type: unknown,
): CreateFailure =>
  typeof type === "string" && Object.hasOwn(table, type)
    ? table[type]
    : "other";

/**
 * What a failed step means. Reads the failures of the owner's work and those
 * of an ordinary request alike. Whether a channel is still being made is not
 * told by the failure: ask `createWaiting` first.
 */
export function createFailure(err: unknown): CreateFailure {
  // `fetch` without an answer
  if (err instanceof TypeError) return "network";
  if (!isRecord(err)) return from(SERVER_FAILURES, apiErrorType(err));
  switch (err.source) {
    case "transport":
      return "network";
    case "client":
      return err.reason === "not_caught_up"
        ? "behind"
        : err.reason === "server_not_known"
          ? "list_not_read"
          : err.reason === "server_conflict"
            ? "conflict"
            : "other";
    case "server": {
      const type = isRecord(err.body) ? err.body.type : undefined;
      const known = from(SERVER_FAILURES, err.type ?? type);
      const status = typeof err.status === "number" ? err.status : 0;
      return known === "other" && (status === 429 || status >= 500)
        ? "network"
        : known;
    }
    default:
      break;
  }
  const e = err.source === "native" && isRecord(err.error) ? err.error : err;
  if (e.type === "server_owner_mismatch") {
    return e.removed === true ? "device_removed" : "not_managing";
  }
  if (e.type === "seat_list_invalid" && e.reason === "too_many_seats") {
    return "too_many_people";
  }
  if (e.type === "invalid_argument") {
    if (e.field === "first_channel") return "not_first";
    return e.field === "owner_devices" ? "own_devices" : "other";
  }
  const native = from(NATIVE_FAILURES, e.type);
  return native === "other" ? from(SERVER_FAILURES, e.type) : native;
}
