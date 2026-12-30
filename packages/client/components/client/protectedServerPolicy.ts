/**
 * Protected servers: the decisions of the app side, one small function each.
 * The parts that act on them are `protectedServers.ts` (snapshots),
 * `protectedServerNative.ts` (the native list), `protectedServerOwner.ts`
 * (the owner's work) and `protectedText.ts` (the channels).
 *
 * Pure: no Solid, SDK or bridge import, loadable by `node --test`.
 */
import type {
  ServerLeftOutReason,
  ServerSnapshot,
  SnapshotChannel,
} from "./protectedServerTypes.ts";
import type { TextChannelState } from "./protectedTextTypes.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The native error inside a rejection, bare or as a flow failure. */
export function nativeErrorIn(e: unknown): Record<string, unknown> | null {
  if (!isRecord(e)) return null;
  if (e.source === "native") return isRecord(e.error) ? e.error : null;
  if (e.source !== undefined) return null;
  return typeof e.type === "string" ? e : null;
}

// ---------------------------------------------------------------------------
// Leaving and joining again because of what the server delivered
// ---------------------------------------------------------------------------

/** The wait before joining again after the 1st, 2nd and 3rd forced leave. */
export const FORCED_LEAVE_WAITS_MS: readonly number[] = [0, 60_000, 5 * 60_000];

/**
 * After more forced leaves than there are waits this device stops for this
 * long, then tries once more by itself: a single fault must not shut a
 * channel for good while nobody looks at it.
 */
export const FORCED_LEAVE_STOP_MS = 60 * 60_000;

/** In the group this long without another one, and the count starts over. */
export const FORCED_LEAVE_CLEAR_MS = 60 * 60_000;

/** What is kept per channel, over a restart too. Counts and times only. */
export interface ForcedLeaves {
  count: number;
  /** Joining again is allowed from here on. */
  untilMs: number;
  /** When this device last came back into the group; null: not since. */
  joinedAtMs: number | null;
}

/**
 * After one more forced leave. The server decides what this device is sent,
 * so it could keep a device leaving and joining for good: each time waits
 * longer, and past the last wait it is once an hour, or the person's "Retry".
 */
export function forcedLeave(
  prev: ForcedLeaves | null,
  nowMs: number,
): ForcedLeaves {
  const stayed =
    prev !== null &&
    prev.joinedAtMs !== null &&
    nowMs - prev.joinedAtMs >= FORCED_LEAVE_CLEAR_MS;
  const count = (prev === null || stayed ? 0 : prev.count) + 1;
  return { count, untilMs: nowMs + forcedLeaveWait(count), joinedAtMs: null };
}

/** The wait after the `count`th forced leave. */
function forcedLeaveWait(count: number): number {
  return FORCED_LEAVE_WAITS_MS[count - 1] ?? FORCED_LEAVE_STOP_MS;
}

/** This device is back in the group: the hour starts. */
export function forcedLeaveJoined(
  prev: ForcedLeaves | null,
  nowMs: number,
): ForcedLeaves | null {
  return prev === null ? null : { ...prev, untilMs: nowMs, joinedAtMs: nowMs };
}

/**
 * The person's "Retry": one more join now. The count stays, so the next
 * forced leave within the hour stops it again.
 */
export function forcedLeaveRetry(
  prev: ForcedLeaves | null,
  nowMs: number,
): ForcedLeaves | null {
  return prev === null ? null : { ...prev, untilMs: nowMs };
}

export type RejoinStep =
  | { kind: "join" }
  | { kind: "wait"; atMs: number }
  /** Too often: said to the person, and tried once more at `atMs`. */
  | { kind: "stopped"; atMs: number };

/** Whether this device may ask for a place again now. */
export function rejoinStep(
  leaves: ForcedLeaves | null,
  nowMs: number,
): RejoinStep {
  if (leaves === null) return { kind: "join" };
  const left = leaves.untilMs - nowMs;
  // Longer than this wait is: the clock was set back meanwhile
  if (left <= 0 || left > forcedLeaveWait(leaves.count)) {
    return { kind: "join" };
  }
  const stopped = leaves.count > FORCED_LEAVE_WAITS_MS.length;
  return { kind: stopped ? "stopped" : "wait", atMs: leaves.untilMs };
}

/** The stored form; anything unreadable is none. */
export function parseForcedLeaves(raw: string | null): ForcedLeaves | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v)) return null;
    const time = (t: unknown) => typeof t === "number" && Number.isFinite(t);
    if (
      typeof v.count !== "number" ||
      !Number.isSafeInteger(v.count) ||
      v.count < 1 ||
      !time(v.untilMs) ||
      !(v.joinedAtMs === null || time(v.joinedAtMs))
    ) {
      return null;
    }
    return {
      count: v.count,
      untilMs: v.untilMs as number,
      joinedAtMs: v.joinedAtMs as number | null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The pace of KeyPackage claims
// ---------------------------------------------------------------------------

/**
 * The server counts every claim of a login in one window, calls included
 * (120 in 10 s). This work takes at most this many, so a call has the rest.
 */
export const CLAIMS_PER_WINDOW = 80;
export const CLAIM_WINDOW_MS = 10_000;

/** Most devices of one claim. */
export const CLAIM_TARGETS_MAX = 100;

/**
 * Lets `limit` requests through per `windowMs`, in order. The window slides,
 * so no window of the server's, wherever it starts, holds more.
 */
export class RequestPacer {
  readonly #limit: number;
  readonly #windowMs: number;
  /** When the latest `limit` requests go out, oldest first. */
  #at: number[] = [];
  /** The clock at the booking before. */
  #last = -Infinity;

  constructor(limit = CLAIMS_PER_WINDOW, windowMs = CLAIM_WINDOW_MS) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Books the next request; answers how long to wait before sending it. */
  take(nowMs: number): number {
    // A clock that was set back moves the bookings along, or it would hold
    // everything up. How far ahead they reach says nothing about the clock.
    if (nowMs < this.#last) {
      const back = this.#last - nowMs;
      this.#at = this.#at.map((t) => t - back);
    }
    this.#last = nowMs;
    const oldest =
      this.#at.length < this.#limit
        ? null
        : this.#at[this.#at.length - this.#limit];
    const last = this.#at[this.#at.length - 1] ?? nowMs;
    const at = Math.max(
      nowMs,
      last,
      oldest === null ? nowMs : oldest + this.#windowMs + 1,
    );
    this.#at.push(at);
    if (this.#at.length > this.#limit) this.#at.shift();
    return at - nowMs;
  }
}

/**
 * The server's own limits a minute: claims of one device for one group, and
 * of one person over all groups (the least it is ever set to). One target
 * over its limit refuses the whole request, after the keys of those named
 * before it are used up, so such a target is not asked for.
 */
export const CLAIMS_PER_TARGET = 5;
export const CLAIMS_PER_PERSON = 60;
const CLAIM_COUNT_MS = 60_000;

/** Counts this device's claims per target and per person. */
export class ClaimBudget {
  readonly #at = new Map<string, number[]>();

  /** Whether one more claim fits both limits; counted if it does. */
  take(
    groupId: string,
    target: { user_id: string; device_id: string },
    nowMs: number,
  ): boolean {
    const limits: [string, number][] = [
      [`${groupId}:${target.user_id}:${target.device_id}`, CLAIMS_PER_TARGET],
      [target.user_id, CLAIMS_PER_PERSON],
    ];
    for (const [key, at] of this.#at) {
      // One ahead of the clock is from before it was set back
      const kept = at.filter((t) => t <= nowMs && nowMs - t < CLAIM_COUNT_MS);
      if (kept.length === 0) this.#at.delete(key);
      else this.#at.set(key, kept);
    }
    const used = (key: string) => this.#at.get(key) ?? [];
    if (limits.some(([key, limit]) => used(key).length >= limit)) return false;
    for (const [key] of limits) this.#at.set(key, [...used(key), nowMs]);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Whom the owner has compared safety codes with
// ---------------------------------------------------------------------------

/**
 * Whether this device's owner has compared the safety code of every device a
 * person has in these channels (`protectedChannels.get(id)?.native`).
 * "unknown": the person has no device there that this device can see, someone
 * who only asks for a seat, say. One device that was not compared is enough
 * for "not_compared", a new one included. Not for the owner's own account:
 * its other devices are never marked that way.
 */
export function safetyCodesCompared(
  channels: Iterable<Pick<TextChannelState, "members"> | null | undefined>,
  userId: string,
): "compared" | "not_compared" | "unknown" {
  let seen = false;
  for (const channel of channels) {
    for (const member of channel?.members ?? []) {
      if (member.user_id !== userId) continue;
      if (!member.user_verified) return "not_compared";
      seen = true;
    }
  }
  return seen ? "compared" : "unknown";
}

// ---------------------------------------------------------------------------
// Whose a channel is
// ---------------------------------------------------------------------------

/**
 * The server a channel belongs to, for everything that asks whether that is
 * a Protected one. What the channel's own object says is not trusted alone:
 * the server fills it in. `conflict`: a Protected server claims the channel,
 * or this device remembers it as that server's, and its object names another
 * one or none. Then nothing is judged, joined or asked for there.
 */
export function channelServer(i: {
  /** By the channel's object; null: the channel is not loaded. */
  named: string | null;
  /** The channel is loaded, and its object names no server. */
  unnamed?: boolean;
  /** By this device's own memory. */
  remembered: string | null;
  /** Servers that name the channel as theirs, in a list or a snapshot. */
  listed: readonly string[];
  /** Whether this device holds the server as Protected. */
  pinned: (serverId: string) => boolean;
}): { serverId: string | null; conflict: boolean } {
  const { named, remembered, listed, pinned } = i;
  const claims = [
    ...(remembered === null ? [] : [remembered]),
    ...listed,
  ].filter(pinned);
  const own = named !== null && pinned(named) ? [named] : [];
  return {
    serverId: [...claims, ...own][0] ?? remembered ?? named,
    conflict:
      new Set(claims).size > 1 ||
      (named !== null && claims.some((id) => id !== named)) ||
      (i.unnamed === true && claims.length > 0),
  };
}

// ---------------------------------------------------------------------------
// What a snapshot gives a device to do
// ---------------------------------------------------------------------------

/** What this device knows of a channel, for `snapshotWork`. */
export interface HeldChannel {
  native: Pick<
    TextChannelState,
    "state" | "group_id" | "epoch" | "seat_list"
  > | null;
  open: boolean;
}

/** Whether this device holds the group the server names, up to date. */
function upToDate(c: SnapshotChannel, held: HeldChannel): boolean {
  const n = held.native;
  if (n === null || n.state !== "active") return false;
  return (
    n.group_id === c.group_id &&
    (c.epoch === null || (n.epoch !== null && n.epoch >= c.epoch)) &&
    (c.list_version === null ||
      (n.seat_list !== null && n.seat_list.version >= c.list_version))
  );
}

/** Whether something waits there for a member to do it. */
function owesWork(c: SnapshotChannel): boolean {
  return (
    (c.pending_removals?.length ?? 0) > 0 ||
    (c.pending_device_removals?.length ?? 0) > 0 ||
    (c.join_requests?.length ?? 0) > 0
  );
}

/**
 * The channels a snapshot gives this device to refresh, the open ones first:
 * those it is seated in and does not hold as the server names them, and
 * those with a request or a removal waiting. A channel the server could not
 * read is not among them. The refresh reads everything again, so a wrong
 * snapshot costs a request and decides nothing.
 */
export function snapshotWork(
  snapshot: Pick<ServerSnapshot, "channels" | "unreadable">,
  held: (channelId: string) => HeldChannel | null,
): string[] {
  const open: string[] = [];
  const rest: string[] = [];
  for (const [id, c] of snapshot.channels) {
    if (snapshot.unreadable.has(id) || !c.self_seated) continue;
    const h = held(id);
    if (h !== null && upToDate(c, h) && !owesWork(c)) continue;
    (h?.open === true ? open : rest).push(id);
  }
  return [...open, ...rest];
}

// ---------------------------------------------------------------------------
// The owner's work on many channels
// ---------------------------------------------------------------------------

/**
 * Why a channel can't be part of a batch that changes who can read, or null.
 * One whose list an owner device signed that was removed since needs its
 * repair first; native refuses everything else there, removals included.
 */
export function seatsLeftOut(
  n: TextChannelState | null,
  serverId: string,
): ServerLeftOutReason | null {
  const base = authorityLeftOut(n, serverId);
  if (base !== null) return base;
  return n?.owner_signer === "removed" ? "needs_repair" : null;
}

/** The same for a batch that changes the owner devices, the repair itself. */
export function authorityLeftOut(
  n: TextChannelState | null,
  serverId: string,
): ServerLeftOutReason | null {
  if (n === null || n.seat_list === null) return "cant_check";
  if (n.server_bound !== serverId) return "not_bound";
  if (n.recovery_pending === true) return "recovery_pending";
  return null;
}

/**
 * What a refusal of the native batch command means for the batch.
 * - `leave_out`: that channel can't take part; the others go on without it.
 * - `split`: the dialog can't show that much at once.
 * - `stop`: the batch ends (declined, busy, or something unknown).
 */
export type BatchRefusal =
  | { kind: "leave_out"; channelId: string; why: ServerLeftOutReason }
  | { kind: "split" }
  | { kind: "stop" };

const CHANNEL_REFUSALS: Readonly<Record<string, ServerLeftOutReason>> = {
  server_binding_conflict: "not_bound",
  seat_list_behind: "not_caught_up",
  not_owner: "not_named",
  signer_leaf_missing: "no_place",
  recovery_pending: "recovery_pending",
  seat_list_invalid: "cant_check",
};

/**
 * Why a channel is left out of an owner-device change. `signerRemoved`: its
 * list was signed by an owner device that was removed. Then the change is the
 * only repair, and where this device can't sign it (not named there, or an
 * old-format list, which can't name owner devices) recovery is what is left.
 */
export function repairRefusal(
  err: unknown,
  why: ServerLeftOutReason,
  signerRemoved: boolean,
): ServerLeftOutReason {
  if (!signerRemoved) return why;
  const e = nativeErrorIn(err);
  const cannotSign =
    e?.type === "not_owner" ||
    (e?.type === "seat_list_invalid" && e.reason === "authority_invalid");
  return cannotSign ? "needs_recovery" : why;
}

/**
 * Whether native refused what the person approved because something moved
 * while its window was open: the list, or whose safety code was compared.
 * `have` below `need` is a device that is behind, and says nothing of a window.
 */
export function changedInWindow(err: unknown): boolean {
  const e = nativeErrorIn(err);
  return (
    e?.type === "seat_list_behind" &&
    typeof e.have === "number" &&
    typeof e.need === "number" &&
    e.have >= e.need
  );
}

export function batchRefusal(err: unknown): BatchRefusal {
  const e = nativeErrorIn(err);
  if (e === null) return { kind: "stop" };
  if (e.type === "invalid_argument" && e.field === "changes") {
    return { kind: "split" };
  }
  if (typeof e.channel_id !== "string") return { kind: "stop" };
  if (e.type === "seat_list_invalid" && e.reason === "too_many_seats") {
    return {
      kind: "leave_out",
      channelId: e.channel_id,
      why: "too_many_seats",
    };
  }
  if (changedInWindow(e)) {
    return { kind: "leave_out", channelId: e.channel_id, why: "moved" };
  }
  if (e.type === "server_owner_mismatch") {
    return {
      kind: "leave_out",
      channelId: e.channel_id,
      why: e.removed === true ? "needs_repair" : "not_named",
    };
  }
  const why =
    typeof e.type === "string" && Object.hasOwn(CHANNEL_REFUSALS, e.type)
      ? CHANNEL_REFUSALS[e.type]
      : undefined;
  return why === undefined
    ? { kind: "stop" }
    : { kind: "leave_out", channelId: e.channel_id, why };
}

/** The seats after a change; `null` when nothing changes. */
export function changedSeats(
  held: readonly string[],
  change: { add: readonly string[]; remove: readonly string[] },
): string[] | null {
  const out = new Set(change.remove);
  const next = [...new Set([...held, ...change.add])].filter(
    (id) => !out.has(id),
  );
  const before = new Set(held);
  return next.length === before.size && next.every((id) => before.has(id))
    ? null
    : next;
}

/** A new owner device is offered only after this long. */
export const OWNER_CONFIRM_AFTER_MS = 10 * 60_000;

export type OwnerConfirmHold =
  /** The other channels are not all caught up yet. */
  | "others_behind"
  /** The server's word is too old, or a channel could not be read. */
  | "not_known"
  /** A removal, or a lost owner device, is still being dealt with there. */
  | "removal_pending"
  /** It has not lasted long enough. */
  | "too_early"
  /** Only new channels of a removed device: the owner has to repair them. */
  | "removed";

/** A channel whose owner device this device does not know. */
export interface UnknownOwner {
  channelId: string;
  sinceMs: number;
  /** That device was an owner device and was removed. */
  removed: boolean;
  /** This device already holds a list of the channel. */
  held: boolean;
}

export interface OwnerConfirmInput {
  snapshot: ServerSnapshot | undefined;
  /** `snapshotFresh` of it. */
  fresh: boolean;
  /** Channels whose owner device is not known here, and since when. */
  unknown: readonly UnknownOwner[];
  /** Whether this device holds a channel up to date. */
  caughtUp: (channelId: string) => boolean;
  /**
   * Since when the server says it can't read a channel. One that stays so
   * for `OWNER_CONFIRM_AFTER_MS` holds nothing back any more: it is named
   * to the person instead (`ownerConfirmUnchecked`).
   */
  unreadableSince?: ReadonlyMap<string, number>;
}

/** The channels of a server that can't be read, and not only for a moment. */
export function ownerConfirmUnchecked(
  input: Pick<OwnerConfirmInput, "snapshot" | "unreadableSince">,
  nowMs: number,
): string[] {
  return [...(input.snapshot?.unreadable ?? [])]
    .filter((id) => {
      const since = input.unreadableSince?.get(id);
      return since !== undefined && nowMs - since >= OWNER_CONFIRM_AFTER_MS;
    })
    .sort();
}

/** Whether the confirmation of an owner device may be offered; null: yes. */
export function ownerConfirmHold(
  input: OwnerConfirmInput,
  nowMs: number,
): OwnerConfirmHold | null {
  const { snapshot } = input;
  // A removed device can be accepted again only where it is already held
  const unknown = input.unknown.filter((u) => u.held || !u.removed);
  if (unknown.length === 0) return "removed";
  if (snapshot === undefined || !input.fresh) return "not_known";
  const unchecked = new Set(ownerConfirmUnchecked(input, nowMs));
  if (snapshot.unreadable.size > unchecked.size) return "not_known";
  const asked = new Set(unknown.map((u) => u.channelId));
  // Nothing that is asked about can be read: nothing to judge by
  if ([...asked].every((id) => unchecked.has(id))) return "not_known";
  for (const id of asked) {
    if (unchecked.has(id)) continue;
    const c = snapshot.channels.get(id);
    // Told only to someone seated: not told is not "none"
    if (c === undefined || c.pending_device_removals === null) {
      return "not_known";
    }
    if (c.signer_lost !== null || c.pending_device_removals.length > 0) {
      return "removal_pending";
    }
  }
  for (const [id, c] of snapshot.channels) {
    if (asked.has(id) || unchecked.has(id) || !c.self_seated) continue;
    if (!input.caughtUp(id)) {
      return "others_behind";
    }
  }
  const early = unknown.some((u) => {
    const age = nowMs - u.sinceMs;
    return !(age >= OWNER_CONFIRM_AFTER_MS);
  });
  return early ? "too_early" : null;
}
