/**
 * "Your devices" of a Protected server: which of the owner's devices can
 * manage it, and which channels need a repair or have to be restored.
 *
 * Which devices a channel names comes from the server here; the native
 * dialog shows what this device has checked, and native checks every entry.
 *
 * Pure: type imports only, run by `node --test`.
 */
import type { OwnerConfirmHold } from "../../../../../client/protectedServerPolicy";
import type {
  ServerLeftOut,
  ServerLeftOutReason,
} from "../../../../../client/protectedServerTypes";

/** Most owner devices one list can name. */
export const OWNER_DEVICES_LIST_MAX = 5;

export interface OwnDevice {
  deviceId: string;
  name: string | null;
}

export interface ManagedChannel {
  channelId: string;
  /** Devices its list names; null: not known. */
  devices: readonly string[] | null;
  /**
   * What the logic says of the channel (`seatsLeftOut`), or of the last
   * change of the devices; null: nothing.
   */
  why: ServerLeftOutReason | null;
}

export interface DeviceRow {
  deviceId: string;
  name: string | null;
  self: boolean;
  /** Named by a channel, and not in this account any more. */
  removed: boolean;
  /** Channels that name it. */
  names: string[];
  /** Channels that are known not to name it, while others do. */
  missing: string[];
}

/**
 * This device first, then the account's others, then the removed ones that a
 * channel still names. `own` null: the account's devices are not known, and
 * then none is called removed: null.
 */
export function deviceRows(i: {
  self: string | null;
  own: readonly OwnDevice[] | null;
  channels: readonly ManagedChannel[];
}): DeviceRow[] | null {
  const { own, self } = i;
  if (own === null) return null;
  const known = i.channels.filter((c) => c.devices !== null);
  const named = known.flatMap((c) => c.devices ?? []);
  const ids = new Set([...own.map((d) => d.deviceId), ...named]);
  const rows = [...ids].map((deviceId): DeviceRow => {
    const mine = own.find((d) => d.deviceId === deviceId);
    const names = known.filter((c) => c.devices?.includes(deviceId));
    return {
      deviceId,
      name: mine?.name?.trim() || null,
      self: deviceId === self,
      removed: mine === undefined,
      names: names.map((c) => c.channelId),
      missing:
        names.length === 0
          ? []
          : known.filter((c) => !names.includes(c)).map((c) => c.channelId),
    };
  });
  const rank = (r: DeviceRow) => (r.self ? 0 : r.removed ? 2 : 1);
  return rows.sort((a, b) => rank(a) - rank(b));
}

/** Only one device of the account can manage the server. */
export function onlyOneManages(rows: readonly DeviceRow[]): boolean {
  return rows.filter((r) => !r.removed && r.names.length > 0).length === 1;
}

/** Ticked when the owner opens the review: who manages it now, and this one. */
export function devicesTicked(rows: readonly DeviceRow[]): Set<string> {
  return new Set(
    rows
      .filter((r) => !r.removed && (r.self || r.names.length > 0))
      .map((r) => r.deviceId),
  );
}

/** Most devices that can be ticked. */
export function devicesMax(deviceCap: number | null | undefined): number {
  return typeof deviceCap === "number" && deviceCap >= 1
    ? Math.min(OWNER_DEVICES_LIST_MAX, deviceCap)
    : OWNER_DEVICES_LIST_MAX;
}

/**
 * The devices to ask native for: the ticked ones of this account, always
 * with this device, which signs. null: nothing that could be signed.
 */
export function devicesToSign(
  rows: readonly DeviceRow[],
  ticked: ReadonlySet<string>,
  max: number,
): string[] | null {
  const self = rows.find((r) => r.self && !r.removed);
  if (self === undefined) return null;
  const ids = rows
    .filter((r) => !r.removed && (r.self || ticked.has(r.deviceId)))
    .map((r) => r.deviceId)
    .sort();
  return ids.length > max ? null : ids;
}

/** Channels to repair here, and those only a restore can bring back. */
export function channelsToMend(channels: readonly ManagedChannel[]): {
  repair: string[];
  recover: string[];
} {
  const of = (whys: readonly ServerLeftOutReason[]) =>
    channels
      .filter((c) => c.why !== null && whys.includes(c.why))
      .map((c) => c.channelId);
  return {
    repair: of(["needs_repair"]),
    recover: of(["needs_recovery", "recovery_pending"]),
  };
}

/**
 * What is known of a channel: a channel the last change named for recovery
 * stays that until it reads as sound again; otherwise what it reads as now.
 */
export function channelWhy(
  now: ServerLeftOutReason | null,
  last: ServerLeftOutReason | undefined,
): ServerLeftOutReason | null {
  return now === "needs_repair" && last === "needs_recovery" ? last : now;
}

/** One person of the review and the channels they can read, by its lists. */
export interface Reader {
  userId: string;
  channelIds: string[];
}

/** Everybody on a checked list, the owner left out: they always stay. */
export function readersOf(
  channels: readonly { channelId: string; checked: readonly string[] | null }[],
  ownerId: string,
): Reader[] {
  const out = new Map<string, string[]>();
  for (const { channelId, checked } of channels) {
    for (const userId of checked ?? []) {
      if (userId === ownerId) continue;
      out.set(userId, [...(out.get(userId) ?? []), channelId]);
    }
  }
  return [...out].map(([userId, channelIds]) => ({ userId, channelIds }));
}

/** Channels nobody can be named for: someone may be missing in the review. */
export function readersUnread(
  channels: readonly { channelId: string; checked: readonly string[] | null }[],
): string[] {
  return channels.filter((c) => c.checked === null).map((c) => c.channelId);
}

/**
 * Whether the review can be closed after the work: every channel took it, or
 * only a restore can help the rest. Null: it isn't known what became of it.
 */
export function reviewOver(
  leftOut: readonly Pick<ServerLeftOut, "why">[] | null,
): boolean {
  return (
    leftOut !== null &&
    leftOut.every(
      ({ why }) => why === "needs_recovery" || why === "recovery_pending",
    )
  );
}

/** `setOwnerDevices`' `remove`: the unticked people, per channel. */
export function readersRemoved(
  readers: readonly Reader[],
  unticked: ReadonlySet<string>,
): { channelId: string; userIds: string[] }[] {
  const out = new Map<string, string[]>();
  for (const { userId, channelIds } of readers) {
    if (!unticked.has(userId)) continue;
    for (const id of channelIds) out.set(id, [...(out.get(id) ?? []), userId]);
  }
  return [...out].map(([channelId, userIds]) => ({ channelId, userIds }));
}

export interface AcceptOffer {
  /** Why it can't be accepted yet; null: it can. */
  hold: OwnerConfirmHold | null;
  /** Channels nothing could be compared with. */
  unchecked: string[];
}

/**
 * What to say of an owner device this one does not know; null: there is
 * none. A removed one is never offered: its channels have to be repaired.
 */
export function acceptOffer(
  state: { hold: OwnerConfirmHold | null; unchecked: string[] } | null,
): AcceptOffer | null {
  if (state === null || state.hold === "removed") return null;
  return { hold: state.hold, unchecked: [...state.unchecked] };
}
