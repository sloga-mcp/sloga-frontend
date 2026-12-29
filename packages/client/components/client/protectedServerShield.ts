/**
 * The shield of a Protected server: one state from everything this device
 * and the server say about it.
 *
 * Green only when every check passed. Each thing that speaks against it is a
 * reason; every reason has a state, and the worst state is shown. What the
 * server says can only add reasons.
 *
 * Pure: no clock (`now` is an input), storage, network or Solid, loadable by
 * `node --test`. No copy: states and reasons are keys for the screens.
 */
import type { Channel } from "stoat.js";

import type {
  ProtectedServerGrantState,
  ServerSnapshot,
} from "./protectedServerTypes.ts";
import { snapshotFresh } from "./protectedServerTypes.ts";
import {
  type ProtectedShieldState,
  type ShieldExplanation,
  type ShieldInputs,
  type ShieldServerCause,
  explainShield,
  ownerMismatch,
} from "./protectedShield.ts";

/** Worst first. */
export const SERVER_SHIELD_STATES = [
  /** Something doesn't match: red. */
  "unverified",
  /** Closed by Sloga for good. */
  "terminated",
  /** Its size ended, and its messages are being deleted. */
  "expired",
  /** The server is in a state this app does not know. */
  "state_unknown",
  "frozen",
  "not_available",
  "not_seated",
  /** No room for this device in a channel. */
  "full",
  "resecuring",
  /** Being deleted. */
  "ending",
  "grace",
  /** Not known yet, or not known any more. Neutral. */
  "checking",
  /** Green. */
  "protected",
] as const;

export type ServerShieldState = (typeof SERVER_SHIELD_STATES)[number];

/** A state without a rank does not compile. The lowest is shown. */
const RANK: Record<ServerShieldState, number> = {
  unverified: 0,
  terminated: 1,
  expired: 2,
  state_unknown: 3,
  frozen: 4,
  not_available: 5,
  not_seated: 6,
  full: 7,
  resecuring: 8,
  ending: 9,
  grace: 10,
  checking: 11,
  protected: 12,
};

/** What each reason is shown as. None is green. */
const REASON_STATE = {
  // Doesn't match
  /** The server calls a server ordinary that this device holds as Protected. */
  server_says_ordinary: "unverified",
  /** It names another owner than the one this device holds. */
  owner_conflict: "unverified",
  /**
   * One of its channels names another server, or none, or this device holds
   * it elsewhere or under another owner.
   */
  channel_conflict: "unverified",
  /**
   * This device holds one of its channels under another owner than the server.
   * Both are its own records, so no new answer of the server ends it.
   */
  channel_owner_conflict: "unverified",
  /** A channel people can read and write in without encryption. */
  channel_not_protected: "unverified",
  /** A voice channel that allows unencrypted calls or has a text chat. */
  voice_not_protected: "unverified",
  channel_unverified: "unverified",

  server_terminated: "terminated",
  server_expired: "expired",
  server_frozen: "frozen",
  /** A channel's messages were refused, and the server did not say why yet. */
  channel_frozen: "frozen",
  /** The server named a state this app does not know. */
  server_state_newer: "state_unknown",
  /** This app can't tell which server a channel belongs to. */
  app_outdated: "not_available",
  channel_not_available: "not_available",
  no_seat: "not_seated",
  channel_full: "full",

  /** Its list needs the owner: the device that signed it is gone. */
  channel_waits_owner: "resecuring",
  /** It does not go on by itself: a person has to look at it. */
  channel_stopped: "resecuring",
  /** This device does not join it for now, and tries again by itself. */
  channel_rejoin_stopped: "resecuring",
  channel_resecuring: "resecuring",
  /** The owner device that signed a channel's list is not known here. */
  signer_unknown: "resecuring",

  server_ending: "ending",
  server_grace: "grace",
  channel_grace: "grace",

  // Not known
  /** Not held as Protected on this device (yet). */
  not_pinned: "checking",
  /** What this device's store holds of the server is still being read. */
  list_checking: "checking",
  /** This device could not store that the server is Protected. */
  pin_not_stored: "checking",
  /** No snapshot, one from before the last connect, or too old a one. */
  snapshot_stale: "checking",
  /** The server did not say what state its protection is in. */
  server_state_unknown: "checking",
  no_text_channel: "checking",
  channel_loading: "checking",
  channel_unreadable: "checking",
  channel_not_compared: "checking",
  /** Not tied to this server on this device yet. */
  channel_not_bound: "checking",
} as const satisfies Record<string, Exclude<ServerShieldState, "protected">>;

export type ServerShieldReason = keyof typeof REASON_STATE;

/** The grant's state as the server tells it; null: nothing against green. */
const GRANT_REASON: Record<
  ProtectedServerGrantState,
  ServerShieldReason | null
> = {
  active: null,
  grace: "server_grace",
  frozen: "server_frozen",
  expired: "server_expired",
  terminated: "server_terminated",
  ending: "server_ending",
};

const CHANNEL_REASON: Record<ProtectedShieldState, ServerShieldReason | null> =
  {
    protected: null,
    resecuring: "channel_resecuring",
    not_seated: "no_seat",
    capacity: "channel_full",
    not_available: "channel_not_available",
    unverified: "channel_unverified",
    grace: "channel_grace",
    frozen: "channel_frozen",
  };

/**
 * A channel that is only not known is not one being re-secured. null: this
 * module says it of the whole server, not of each channel.
 */
const CAUSE_REASON: Record<ShieldServerCause, ServerShieldReason | null> = {
  server_terminated: null,
  server_expired: null,
  server_frozen: null,
  server_unknown: null,
  server_ending: null,
  server_grace: null,
  server_stopped: "channel_frozen",
  conflict: "channel_conflict",
  signer_removed: "channel_waits_owner",
  signer_lost: "channel_waits_owner",
  pending_device_removal: "channel_resecuring",
  pending_removal: "channel_resecuring",
  rejoin_stopped: "channel_rejoin_stopped",
  rejoin_waiting: "channel_resecuring",
  seat_unconfirmed: "no_seat",
  behind: "channel_resecuring",
  signer_unknown: "signer_unknown",
  unreadable: "channel_unreadable",
  snapshot_stale: "snapshot_stale",
  not_compared: "channel_not_compared",
  list_checking: "list_checking",
};

export interface ServerShieldChannel {
  /** The held channel object, or its fields. `serverId`: the server it names. */
  channel: Pick<
    Channel,
    | "id"
    | "type"
    | "serverId"
    | "isVoice"
    | "isAnnouncement"
    | "voiceE2eeMode"
    | "noText"
  >;
  /**
   * In the server's own channel list. One that is not is judged the same,
   * but it is no channel that could make the server green.
   */
  listed: boolean;
  /**
   * `shieldInputsFromView` for this channel. Its `server` part is not read
   * except for `rejoin`: this module adds its own.
   */
  shield: ShieldInputs;
}

export interface ServerShieldInput {
  serverId: string;
  /** `client.protectedServers.has(serverId)`. */
  pinned: boolean;
  /** `client.protectedServers.storeFailed`. */
  storeFailed: boolean;
  /** "checking" while `protectedServerChecking`. */
  gate: "checking" | "open";
  /** The shell's `SERVER_CAP_BINDING` bit. */
  canBind: boolean;
  snapshot: ServerSnapshot | undefined;
  /**
   * Every channel tied to the server that this app holds an object for:
   * `Server.channels`, `mislabelledChannels` and `unlistedChannels`. Not the
   * server's raw id list: that one names private channels this person can't
   * see, and an honest server would never be green.
   */
  channels: readonly ServerShieldChannel[];
}

export interface ServerShieldExplanation {
  state: ServerShieldState;
  /**
   * The first reason of that state, but `channel_resecuring` last of its
   * own; null only when green.
   */
  reason: ServerShieldReason | null;
  /** The channels it is about, for a reason that is about channels. */
  channelIds: string[];
}

type Finding = { reason: ServerShieldReason; channelId?: string };

function channelReason(e: ShieldExplanation | null): ServerShieldReason | null {
  if (e === null) return "channel_not_protected";
  // The server only says that it is being deleted, and refuses messages
  if (e.cause === "server_ending" && e.state === "frozen") {
    return "channel_frozen";
  }
  if (e.cause !== undefined) return CAUSE_REASON[e.cause];
  // Nothing read from this device's store yet
  if (e.step === "4") return "channel_loading";
  // This device's own recovery waits for its person
  if (e.notice === "recovering") return "channel_stopped";
  return CHANNEL_REASON[e.state];
}

function* textChannel(
  { channel, shield }: ServerShieldChannel,
  i: ServerShieldInput,
  snapshot: ServerSnapshot | undefined,
  now: number,
): Generator<ServerShieldReason> {
  const boundOwner = shield.server?.boundOwner;
  if (ownerMismatch(shield.native, boundOwner)) yield "channel_owner_conflict";
  const explained = explainShield({
    ...shield,
    server: {
      channelId: channel.id,
      snapshot,
      checking: i.gate !== "open",
      nowMs: now,
      ...(boundOwner === undefined ? {} : { boundOwner }),
      ...(shield.server?.rejoin === undefined
        ? {}
        : { rejoin: shield.server.rejoin }),
    },
  });
  const reason = channelReason(explained);
  // A group that is broken here needs its owner, whatever else is going on
  if (
    (reason === "channel_resecuring" || reason === "channel_rejoin_stopped") &&
    shield.native?.verdict === "poisoned"
  ) {
    yield "channel_stopped";
  } else if (reason !== null) yield reason;
  // A cause stands in for grace there; here grace is worse than not known
  if (explained?.cause !== undefined && shield.tankStage === "Grace") {
    yield "channel_grace";
  }

  const known = snapshot?.channels.get(channel.id);
  if (known?.self_seated === false && !snapshot?.unreadable.has(channel.id)) {
    yield "no_seat";
  }

  const n = shield.native;
  if (n === null) return;
  if (
    n.server_ordinary === true ||
    (n.server_bound !== undefined && n.server_bound !== i.serverId)
  ) {
    yield "channel_conflict";
  } else if (n.server_bound === undefined) {
    yield "channel_not_bound";
  }
  // `removed` is among the channel's own causes
  if (n.owner_signer === "unknown") yield "signer_unknown";
  else if (n.owner_signer !== "known" && n.owner_signer !== "removed") {
    yield "channel_not_compared";
  }
}

function* findings(i: ServerShieldInput, now: number): Generator<Finding> {
  // Another server's snapshot says nothing about this one
  const snapshot =
    i.snapshot?.server_id === i.serverId ? i.snapshot : undefined;

  if (i.pinned !== true) yield { reason: "not_pinned" };
  if (i.canBind !== true) yield { reason: "app_outdated" };
  if (i.gate !== "open") yield { reason: "list_checking" };
  if (i.storeFailed !== false) yield { reason: "pin_not_stored" };

  // An old snapshot still counts against green, and never for it
  if (!snapshotFresh(snapshot, now)) yield { reason: "snapshot_stale" };
  if (snapshot !== undefined) {
    if (snapshot.mode !== "protected") yield { reason: "server_says_ordinary" };
    if (snapshot.owner_conflict === true) yield { reason: "owner_conflict" };
    for (const channelId of snapshot.conflicts.keys()) {
      yield { reason: "channel_conflict", channelId };
    }
    if (snapshot.unknown_state) yield { reason: "server_state_newer" };
    else if (snapshot.state === null) yield { reason: "server_state_unknown" };
    else {
      const reason = GRANT_REASON[snapshot.state];
      if (reason !== null) yield { reason };
    }
    // Someone without a seat is told of no channel at all
    if (snapshot.self_seated !== true) {
      const known = snapshot.unreadable.size === 0;
      yield { reason: known ? "no_seat" : "channel_unreadable" };
    }
  }

  let text = 0;
  const own: ServerShieldChannel[] = [];
  for (const c of i.channels) {
    const { id: channelId, serverId, type } = c.channel;
    if (serverId === i.serverId) own.push(c);
    // Nothing but its id has arrived yet: neither its server nor its kind
    else if (!serverId && (type as string | undefined) === undefined) {
      yield { reason: "channel_loading", channelId };
    } else yield { reason: "channel_conflict", channelId };
  }
  for (const c of own) {
    const { channel } = c;
    const channelId = channel.id;
    if (channel.type !== "TextChannel" || channel.isAnnouncement) {
      yield { reason: "channel_not_protected", channelId };
    } else if (channel.isVoice) {
      const encrypted =
        channel.voiceE2eeMode === "EncryptedOnly" && channel.noText === true;
      // One known as an encrypted text channel does not become a voice one
      const wasText =
        c.shield.serverProtected === true || c.shield.locallyPinned === true;
      if (!encrypted || wasText) {
        yield { reason: "voice_not_protected", channelId };
      }
    } else {
      if (c.listed) text += 1;
      for (const reason of textChannel(c, i, snapshot, now)) {
        yield { reason, channelId };
      }
    }
  }
  if (text === 0) yield { reason: "no_text_channel" };
}

/** The state with the reason that decided it and the channels it is about. */
export function explainServerShield(
  input: ServerShieldInput,
  now: number,
): ServerShieldExplanation {
  let state: ServerShieldState = "protected";
  let reason: ServerShieldReason | null = null;
  const all = [...findings(input, now)];
  for (const f of all) {
    const next: ServerShieldState = REASON_STATE[f.reason];
    // "Ends by itself" is said only where nothing else waits
    const louder =
      reason === "channel_resecuring" && next === state && f.reason !== reason;
    if (RANK[next] < RANK[state] || louder) {
      state = next;
      reason = f.reason;
    }
  }
  const channelIds = new Set<string>();
  for (const f of all) {
    if (f.reason === reason && f.channelId !== undefined) {
      channelIds.add(f.channelId);
    }
  }
  return { state, reason, channelIds: [...channelIds] };
}

export function computeServerShield(
  input: ServerShieldInput,
  now: number,
): ServerShieldState {
  return explainServerShield(input, now).state;
}
