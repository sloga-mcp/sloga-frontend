/**
 * Which channel of a server a "Create invite" with no channel of its own (the
 * server menu, server settings, inviting friends) makes its invite on.
 *
 * A server invite points at one channel, and the member needs Invite Others
 * there. Servers older than the forum fix refuse an invite on a forum (only
 * text channels took one), so a plain text channel comes first, then a voice
 * channel (also a text channel on the server), then a forum. The order of
 * the sidebar decides among channels of one kind.
 *
 * Imports stoat.js for types only, so the module loads under node's native
 * TypeScript type-stripping without a Client.
 */
import type { Channel, Server } from "stoat.js";

/** What the choice reads from a channel, so it runs without a Client. */
export interface InviteChannelCandidate {
  /** `Channel["type"]` */
  type: string;
  /** `Channel.isVoice` */
  isVoice: boolean;
  /** Whether the member has Invite Others in this channel */
  canInvite: boolean;
}

/**
 * Rank of a channel kind for an invite: lower is better, undefined for a kind
 * that takes no invite of its own (threads, and anything not in a server).
 * @param c Channel facts
 */
function rank(c: InviteChannelCandidate): number | undefined {
  if (c.type === "TextChannel") return c.isVoice ? 1 : 0;
  if (c.type === "Forum") return 2;
  return undefined;
}

/**
 * Index of the channel to invite to, or -1 when there is none.
 * @param channels Channels in sidebar order
 */
export function pickInviteIndex(channels: InviteChannelCandidate[]): number {
  let best = -1;
  let bestRank = Infinity;
  channels.forEach((c, i) => {
    const r = c.canInvite ? rank(c) : undefined;
    if (r !== undefined && r < bestRank) {
      best = i;
      bestRank = r;
    }
  });
  return best;
}

/**
 * The channel of `server` to create an invite on, or undefined when the
 * member can invite to none.
 * @param server Server to invite to
 */
export function pickInviteChannel(server: Server): Channel | undefined {
  const channels = server.orderedChannels.flatMap(
    (category) => category.channels,
  );
  const index = pickInviteIndex(
    channels.map((channel) => ({
      type: channel.type,
      isVoice: channel.isVoice,
      canInvite: channel.havePermission("InviteOthers"),
    })),
  );
  return index === -1 ? undefined : channels[index];
}
