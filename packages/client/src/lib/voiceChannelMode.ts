/**
 * Voice channel encryption mode: the pure rules shared by the three places
 * that show or change it (channel settings, the create-channel dialog and
 * the channel list). Kept free of imports so `node --test` can load it: no
 * Solid, no stoat.js, no lingui.
 *
 * The mode is a setting of a SERVER voice channel, stored by the server as
 * `voice.e2ee_mode`:
 *
 * - `Automatic`: calls are end-to-end encrypted while everyone in them can,
 *   and fall back otherwise. Every channel without the setting is this.
 * - `Open`: calls are never end-to-end encrypted. Only an Open channel can
 *   let guests in (`voice.allow_guests`).
 * - `EncryptedOnly`: only apps with an encryption device may join.
 *
 * The server can require that everyone who joins has an encryption device.
 * It cannot see whether audio is encrypted. So nothing here turns a server
 * value into a claim that a call IS encrypted: the only source for that is
 * this app's own verdict about the call it is in (`lockState`).
 */

export type VoiceE2eeMode = "Automatic" | "Open" | "EncryptedOnly";

/** The three modes, in the order the selects list them. */
export const VOICE_E2EE_MODES = ["Automatic", "Open", "EncryptedOnly"] as const;

/**
 * A select value back into a mode. Anything that is not one of the three
 * exact strings is `undefined`, which callers refuse instead of guessing.
 */
export function parseVoiceModeChoice(
  value: unknown,
): VoiceE2eeMode | undefined {
  return (VOICE_E2EE_MODES as readonly unknown[]).includes(value)
    ? (value as VoiceE2eeMode)
    : undefined;
}

/**
 * How much of the feature this build implements.
 *
 * Level 1 is the settings and the list icon only. It does NOT change what
 * the app does inside a call: on an Encrypted only channel the "stay
 * unencrypted" choices still exist, and an Open call is not labeled. Level
 * 2 is a build that also does those. Raise this only in the change that
 * adds them.
 */
export const VOICE_MODE_CLIENT_LEVEL = 1;

/**
 * The level a server asks for when its advert names none. A server that
 * only says "enabled" gets the controls on full builds alone, so turning
 * the server flag on can never light up a level 1 build by accident.
 */
export const VOICE_MODE_FULL_LEVEL = 2;

export type VoiceModeFlags = {
  /** Show the encryption mode controls and the list lock. */
  mode: boolean;
  /** Also show the per-channel "Guests can join" control. */
  guests: boolean;
};

const FLAGS_OFF: VoiceModeFlags = { mode: false, guests: false };

/**
 * What the root API response (`GET /`) lets this build show.
 *
 * `features.voice_e2ee_mode` is `{ enabled, client_level? }` (a bare `true`
 * means enabled with no level). The controls show only when it is enabled
 * AND this build is at least the level it asks for. Everything else, a
 * server without the advert included, is off: nothing is shown and nothing
 * new is ever sent.
 *
 * The guest control also needs `features.guests.enabled`.
 * @param rootConfig Parsed body of `GET /`
 * @param clientLevel This build's level
 */
export function voiceModeFlags(
  rootConfig: unknown,
  clientLevel: number = VOICE_MODE_CLIENT_LEVEL,
): VoiceModeFlags {
  const features = (rootConfig as { features?: unknown } | null | undefined)
    ?.features as
    | { voice_e2ee_mode?: unknown; guests?: unknown }
    | null
    | undefined;
  if (typeof features !== "object" || features === null) return FLAGS_OFF;

  const advert = features.voice_e2ee_mode;
  let enabled = false;
  let asked = VOICE_MODE_FULL_LEVEL;
  if (advert === true) {
    enabled = true;
  } else if (typeof advert === "object" && advert !== null) {
    const { enabled: on, client_level: level } = advert as {
      enabled?: unknown;
      client_level?: unknown;
    };
    enabled = on === true;
    if (typeof level === "number" && Number.isInteger(level) && level >= 1) {
      asked = level;
    }
  }
  if (!enabled || !(clientLevel >= asked)) return FLAGS_OFF;

  const guests = (features.guests as { enabled?: unknown } | null | undefined)
    ?.enabled;
  return { mode: true, guests: guests === true };
}

/** "Guests can join" can only be on while the channel is Open. */
export function guestToggleAvailable(mode: VoiceE2eeMode): boolean {
  return mode === "Open";
}

/**
 * Whether Encrypted only may be chosen. Never for the server's AFK channel:
 * idle members are moved there without asking, whatever app they use, and
 * the server refuses the combination.
 */
export function encryptedOnlyAllowed(input: { isAfk: boolean }): boolean {
  return !input.isAfk;
}

/** The two settings as a form holds them. */
export type VoiceModeSettings = { mode: VoiceE2eeMode; allowGuests: boolean };

/** `allowGuests` as it can actually be saved: only ever true beside Open. */
function effectiveGuests(settings: VoiceModeSettings): boolean {
  return settings.mode === "Open" && settings.allowGuests === true;
}

/** The `voice` object of an edit or create request, new keys only. */
export type VoiceModePayload = {
  e2ee_mode?: VoiceE2eeMode;
  allow_guests?: boolean;
};

/**
 * The edit to send for a change of mode and/or guest toggle, or `undefined`
 * when nothing would change.
 *
 * Only the keys that change are sent. The server keeps every `voice` key a
 * request leaves out, so an edit here never touches the user limit or the
 * calls on/off switch, and never resets the other setting.
 *
 * Leaving Open sends the mode alone: the server clears the guest toggle
 * itself, and `allow_guests` beside another mode would be refused.
 *
 * `end_call: true` is added only on request and only to a change of mode.
 * It is how a change the server refused with `VoiceCallActive` is retried.
 *
 * Encrypted only on the AFK channel is never sent (`encryptedOnlyAllowed`).
 * The select cannot switch one of its options off, so this is the guard.
 */
export function voiceModeEdit(input: {
  current: VoiceModeSettings;
  next: VoiceModeSettings;
  isAfk: boolean;
  endCall?: boolean;
}): { voice: VoiceModePayload; end_call?: true } | undefined {
  const { current, next } = input;
  if (
    next.mode === "EncryptedOnly" &&
    !encryptedOnlyAllowed({ isAfk: input.isAfk })
  ) {
    return undefined;
  }

  const voice: VoiceModePayload = {};

  if (next.mode !== current.mode) voice.e2ee_mode = next.mode;

  if (
    next.mode === "Open" &&
    effectiveGuests(next) !== effectiveGuests(current)
  ) {
    voice.allow_guests = effectiveGuests(next);
  }

  if (voice.e2ee_mode === undefined && voice.allow_guests === undefined) {
    return undefined;
  }

  return input.endCall === true && voice.e2ee_mode !== undefined
    ? { voice, end_call: true }
    : { voice };
}

/**
 * In what way an edit makes a channel less protected, if it does.
 *
 * - `encryption: "open"`: the channel becomes Open (never encrypted).
 * - `encryption: "automatic"`: an Encrypted only channel becomes Automatic
 *   (calls may fall back to unencrypted).
 * - `guestsOn`: guests become able to join.
 *
 * Channel settings ask before saving any of these. The create dialog does
 * not: a new channel has nothing to weaken, and the choice is labeled there.
 */
export function voiceModeWeakening(input: {
  current: VoiceModeSettings;
  next: VoiceModeSettings;
}): { encryption: "open" | "automatic" | null; guestsOn: boolean } {
  const { current, next } = input;
  let encryption: "open" | "automatic" | null = null;
  if (next.mode === "Open" && current.mode !== "Open") {
    encryption = "open";
  } else if (current.mode === "EncryptedOnly" && next.mode === "Automatic") {
    encryption = "automatic";
  }
  return {
    encryption,
    guestsOn: effectiveGuests(next) && !effectiveGuests(current),
  };
}

/** Whether an edit makes a channel less protected in any way. */
export function isWeakeningEdit(input: {
  current: VoiceModeSettings;
  next: VoiceModeSettings;
}): boolean {
  const weakening = voiceModeWeakening(input);
  return weakening.encryption !== null || weakening.guestsOn;
}

/**
 * The extra fields for creating a channel with a mode. Empty for anything
 * that is not a voice channel, when the feature is off, and when both
 * settings are the defaults, so such a request is the one it always was.
 *
 * An AFK channel is never created Encrypted only (see
 * `encryptedOnlyAllowed`); the dialog does not offer it, and this drops it
 * if it arrives anyway.
 */
export function voiceModeCreateFields(input: {
  channelType: string;
  flags: VoiceModeFlags;
  mode: VoiceE2eeMode;
  allowGuests: boolean;
  afk: boolean;
}): { voice?: VoiceModePayload } {
  if (input.channelType !== "Voice" || !input.flags.mode) return {};

  const mode: VoiceE2eeMode =
    input.mode === "EncryptedOnly" &&
    !encryptedOnlyAllowed({ isAfk: input.afk })
      ? "Automatic"
      : input.mode;

  const voice: VoiceModePayload = {};
  if (mode !== "Automatic") voice.e2ee_mode = mode;
  if (mode === "Open" && input.allowGuests === true && input.flags.guests) {
    voice.allow_guests = true;
  }

  return voice.e2ee_mode === undefined ? {} : { voice };
}

/** The error type the server answers a mode change with while a call is live. */
export const VOICE_CALL_ACTIVE_ERROR = "VoiceCallActive";

/**
 * Whether a rejected edit is the server's "a call is live here" refusal.
 *
 * The API client rejects with the response body as text, so the usual shape
 * here is the JSON string; an already parsed object is accepted as well.
 */
export function isVoiceCallActiveRefusal(error: unknown): boolean {
  let body = error;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return false;
    }
  }
  return (
    (body as { type?: unknown } | null | undefined)?.type ===
    VOICE_CALL_ACTIVE_ERROR
  );
}

/**
 * Whether the channel list shows the lock on a voice channel: the server
 * says Encrypted only, and this build shows the feature at all.
 *
 * `flags` is a function and is asked second, so the flag probe (one request
 * to the server) is not started by a list that has no such channel.
 */
export function showsEncryptedOnlyLock(
  mode: unknown,
  flags: () => VoiceModeFlags,
): boolean {
  return mode === "EncryptedOnly" && flags().mode === true;
}

/**
 * What the list lock may say.
 *
 * - `neutral`: not in this call. The lock only means "encryption-capable
 *   apps only", which is the server's rule and nothing more.
 * - `verified`: in this call, connected, and this app's own check of the
 *   call says end-to-end encrypted. The only state that is ever green.
 * - `unconfirmed`: in this call, and this app has not (or not yet)
 *   confirmed encryption. Never green, and its wording must not reassure.
 * - `not_encrypted`: in this call, and this app knows the call is not
 *   end-to-end encrypted. Never a closed lock.
 */
export type VoiceLockState =
  | "neutral"
  | "verified"
  | "unconfirmed"
  | "not_encrypted";

/** What `lockState` is asked with. */
export type VoiceLockInput = {
  /** Whether the voice store names this channel as the user's call. */
  inThisCall: boolean;
  /**
   * Whether that call is fully connected. The voice store keeps naming a
   * channel while it is still connecting, reconnecting or already dropped.
   */
  connected: boolean;
  /**
   * Reads the call's encryption chip verdict (`voice.callEncryptionChip()`).
   * A function, not a value, so it is read for the one row the user is in
   * and for no other: the verdict is costly to derive and every read of it
   * subscribes the reader to the whole call.
   */
  chip: () => unknown;
};

/**
 * Whether the voice store's connection state means "fully in the call".
 * Only the exact value counts; connecting, reconnecting and disconnected
 * do not.
 */
export function isCallConnected(state: unknown): boolean {
  return state === "CONNECTED";
}

/**
 * The lock state for one channel row. Only the exact chip value `"e2ee"`
 * is verified, and only the exact value `"not_encrypted"` is the positive
 * "not encrypted"; everything else in a call is unconfirmed. `chip` is
 * called once, and not at all unless the user is connected to this
 * channel's call.
 */
export function lockState(input: VoiceLockInput): VoiceLockState {
  if (input.inThisCall !== true || input.connected !== true) return "neutral";
  const chip = input.chip();
  if (chip === "e2ee") return "verified";
  if (chip === "not_encrypted") return "not_encrypted";
  return "unconfirmed";
}

/** Whether the lock may be green. See `lockState`. */
export function lockIsVerified(input: VoiceLockInput): boolean {
  return lockState(input) === "verified";
}
