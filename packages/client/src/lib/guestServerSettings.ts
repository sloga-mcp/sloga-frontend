/**
 * Guest access: the PATCH bodies and the channel list behind the two guest
 * controls in server settings (the "Allow guests" switch and the guest voice
 * channel picker). Pure and import-free so `node --test` can load it.
 *
 * Every body here is meant for `server.edit(...)`.
 *
 * Clearing the guest voice channel is NOT `guest_voice_channel: null`. Same
 * trap as the AFK channel (see afkChannelSettings.ts): a null in the partial
 * answers 200 and changes nothing. A clear travels in the remove array, and
 * the backend refuses a request that both sets and removes the same field, so
 * the two bodies below never mix.
 */

/** The picker value meaning "no guest voice channel". */
export const GUEST_VOICE_NONE = "none";

/** PATCH body for the "Allow guests" switch. Only a real `true` turns it on. */
export function allowGuestsPayload(on: boolean): { allow_guests: boolean } {
  return { allow_guests: on === true };
}

/**
 * PATCH body for the guest voice channel picker.
 *
 * "none", an empty value or anything that is not a string clears the field
 * with remove. Never sends a null id.
 */
export function guestVoiceChannelPayload(
  choice: string,
): { guest_voice_channel: string } | { remove: ["GuestVoiceChannel"] } {
  if (
    typeof choice !== "string" ||
    choice === "" ||
    choice === GUEST_VOICE_NONE
  ) {
    return { remove: ["GuestVoiceChannel"] };
  }
  return { guest_voice_channel: choice };
}

/**
 * The channels the picker may offer: voice channels of this server, in the
 * order given, that guests can join.
 *
 * `isVoice` is also true for DMs and groups, so the server id has to match as
 * well. An unknown server id offers nothing; without that check an undefined
 * id would match every DM (undefined === undefined).
 *
 * Mirrors the backend's `Server::validate_guest_voice_channel`, which
 * refuses any other pick with `InvalidProperty`: the channel must be set to
 * Open with guests allowed, must not be mature or protected, and must not be
 * the AFK channel. A disabled voice channel already reads `isVoice` false.
 *
 * `current`, the server's stored guest voice channel, stays in the list even
 * when it no longer qualifies, so the picker can still show it.
 */
export function guestVoiceChannelOptions<
  T extends {
    id: string;
    isVoice?: boolean;
    serverId?: string;
    voiceE2eeMode?: string;
    voiceAllowGuests?: boolean;
    mature?: boolean;
    isProtected?: boolean;
  },
>(
  channels: readonly T[],
  serverId: string,
  { afkChannelId, current }: { afkChannelId?: string; current?: string } = {},
): T[] {
  if (typeof serverId !== "string" || serverId === "") return [];
  return channels.filter(
    (channel) =>
      channel.isVoice === true &&
      channel.serverId === serverId &&
      ((typeof current === "string" && channel.id === current) ||
        takesGuestCalls(channel, afkChannelId)),
  );
}

/** Whether the backend would take this channel as the guest voice channel. */
function takesGuestCalls(
  channel: {
    id: string;
    voiceE2eeMode?: string;
    voiceAllowGuests?: boolean;
    mature?: boolean;
    isProtected?: boolean;
  },
  afkChannelId: string | undefined,
): boolean {
  return (
    channel.voiceE2eeMode === "Open" &&
    channel.voiceAllowGuests === true &&
    channel.mature !== true &&
    channel.isProtected !== true &&
    channel.id !== afkChannelId
  );
}
