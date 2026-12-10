/**
 * Voice channel encryption mode: the pure rules shared by the places that
 * show or change it (channel settings, the create-channel dialog, the
 * channel list and the call's own chip). Kept free of imports so `node --test` can load it: no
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
 * this app's own verdict about the call it is in, which only the chip
 * inside the call shows. The channel list never shows it.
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
 * Level 1 is the settings, the list icon and a label on an Open channel's
 * call. Level 2 also changes what the app does inside a call: it sends this
 * level on every join, reads the call's mode from the join answer, and in an
 * Encrypted only call has no way left to send unencrypted media (no "stay
 * unencrypted", no plaintext fallback, no keyless screen leg, and an app
 * that cannot encrypt never reaches the call). The server admits an app to
 * an Encrypted only channel only at level 2.
 *
 * An Open call still tries to encrypt until the server says no: the level
 * does not change that.
 */
export const VOICE_MODE_CLIENT_LEVEL = 2;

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
 * server without the advert included, is off: nothing is shown and no
 * setting is ever sent. (The join level is sent whatever the advert says;
 * a server that does not know it ignores it.)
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

/*
 * A change that was stored but whose call end failed.
 *
 * A change of mode (or turning guests off) ends the call in progress. The
 * server stores the change first and ends the call after; when that second
 * step fails it answers with a raw error although the change IS stored, and
 * the call goes on under the old setting. A plain resend does not retry the
 * end (the mode no longer changes). The same edit again with `end_call`
 * does, and its 200 is the only proof the call ended.
 *
 * So after such a failure channel settings ask the server what is stored
 * (the cached channel can lag or miss the update), and keep a record of the
 * end that is still owed, offered as "End the call for everyone" until a
 * retry succeeds or the setting moves on.
 */

/** The end still owed for one channel. */
export type VoiceModeEndOwed = {
  /** The stored mode the retry re-sends. */
  mode: VoiceE2eeMode;
  /** What the failed request changed. */
  reason: "mode" | "guests_off";
  /** The mode stored before the failed request. */
  from: VoiceE2eeMode;
  /** A fresh read showed the change stored (not just a guess). */
  confirmed: boolean;
  /** The cached channel has shown the change in place at least once. */
  seen: boolean;
  /** A retry has failed since. */
  retryFailed: boolean;
  /** The channel's call roster has shown someone since the failure. */
  rosterSeen: boolean;
  /** That roster then emptied: the call owed an end seems to be over. */
  callGone: boolean;
};

/** The settings as the cached channel has them. */
export type VoiceModeStored = VoiceModeSettings & { unknown: boolean };

/** `read` for a fresh read of the channel that did not come back. */
export const VOICE_MODE_READ_FAILED = Symbol("voice mode read failed");

/**
 * The two settings from a raw `GET /channels/:id` answer, or `undefined`
 * when it is not a voice channel or names a mode this build does not know.
 */
export function voiceSettingsOfChannelBody(
  body: unknown,
): VoiceModeSettings | undefined {
  const voice = (body as { voice?: unknown } | null | undefined)?.voice;
  if (typeof voice !== "object" || voice === null) return undefined;
  const { e2ee_mode: raw, allow_guests: guests } = voice as {
    e2ee_mode?: unknown;
    allow_guests?: unknown;
  };
  const mode = raw === undefined ? "Automatic" : parseVoiceModeChoice(raw);
  if (mode === undefined) return undefined;
  return { mode, allowGuests: mode === "Open" && guests === true };
}

/** What a failed request was meant to leave stored, if it can owe an end. */
function owedChange(
  payload: unknown,
  from: VoiceE2eeMode,
): { mode: VoiceE2eeMode; reason: VoiceModeEndOwed["reason"] } | undefined {
  const voice = (payload as { voice?: unknown } | null | undefined)?.voice as
    | { e2ee_mode?: unknown; allow_guests?: unknown }
    | null
    | undefined;
  if (typeof voice !== "object" || voice === null) return undefined;
  const mode = parseVoiceModeChoice(voice.e2ee_mode);
  if (mode !== undefined) return { mode, reason: "mode" };
  if (voice.e2ee_mode === undefined && voice.allow_guests === false) {
    return from === "Open" ? { mode: "Open", reason: "guests_off" } : undefined;
  }
  return undefined;
}

/**
 * Whether a failed edit may have been stored with its call end failed, so
 * the server must be asked what is stored. Never for `VoiceCallActive`
 * (that refusal stores nothing and has its own question), and only for an
 * edit that ends calls: a change of mode, or turning guests off.
 */
export function voiceModeEditNeedsCheck(input: {
  payload: unknown;
  from: VoiceE2eeMode;
  error: unknown;
}): boolean {
  return (
    !isVoiceCallActiveRefusal(input.error) &&
    owedChange(input.payload, input.from) !== undefined
  );
}

/** Whether these settings show the change of `record` in place. */
export function voiceModeEndOwedInPlace(
  record: Pick<VoiceModeEndOwed, "mode" | "reason">,
  settings: VoiceModeSettings,
): boolean {
  return (
    settings.mode === record.mode &&
    (record.reason !== "guests_off" || settings.allowGuests !== true)
  );
}

/**
 * The record to keep after the server was asked what is stored.
 *
 * - The answer shows the change in place: stored, the end is owed.
 * - The answer shows anything else (the old settings, another change, a mode
 *   this build does not know): nothing owed here.
 * - No answer: owed, unconfirmed. Channel settings then say the change may
 *   not have been saved, until another read settles it.
 * @param input.from The mode stored when the request was sent
 */
export function voiceModeEndOwedAfterRead(input: {
  payload: unknown;
  from: VoiceE2eeMode;
  read: unknown;
}): VoiceModeEndOwed | null {
  const change = owedChange(input.payload, input.from);
  if (change === undefined) return null;
  const base = {
    ...change,
    from: input.from,
    seen: false,
    retryFailed: false,
    rosterSeen: false,
    callGone: false,
  };
  if (input.read === VOICE_MODE_READ_FAILED) {
    return { ...base, confirmed: false };
  }
  const stored = voiceSettingsOfChannelBody(input.read);
  return stored !== undefined && voiceModeEndOwedInPlace(change, stored)
    ? { ...base, confirmed: true }
    : null;
}

/**
 * The record after the cached channel changed (and once when settings open).
 *
 * 🔴 A record never outlives its change: once the change has been seen in
 * place, any later move (a revert, another change) drops it, and so does a
 * move to a third mode before it was seen. Only "still the old settings,
 * not seen yet" keeps an unseen record (the update can lag the answer).
 */
export function voiceModeEndOwedNext(
  record: VoiceModeEndOwed | null | undefined,
  stored: VoiceModeStored,
): VoiceModeEndOwed | null {
  if (!record) return null;
  if (stored.unknown) return null;
  if (voiceModeEndOwedInPlace(record, stored)) {
    return record.seen ? record : { ...record, seen: true };
  }
  if (record.seen) return null;
  return stored.mode === record.from ? record : null;
}

/**
 * The record after the channel's call roster changed.
 *
 * 🔴 A fresh read proves the change is stored, never that the call it was
 * about is still going: a record can outlive that call by hours, and its
 * button would then end a newer, legitimate one. The roster is the only
 * sign the client has that the call is over, and it can miss people, so it
 * never counts alone: only a roster that showed someone after the failure
 * and then emptied marks the call gone. A roster empty from the start
 * proves nothing and keeps the warning.
 * @param size How many people the roster shows now
 */
export function voiceModeEndOwedRoster(
  record: VoiceModeEndOwed,
  size: number,
): VoiceModeEndOwed {
  if (record.callGone) return record;
  if (size > 0) {
    return record.rosterSeen ? record : { ...record, rosterSeen: true };
  }
  return record.rosterSeen ? { ...record, callGone: true } : record;
}

/**
 * What channel settings show for a record.
 *
 * 🔴 Only a fresh read from the server confirms a record. An unconfirmed one
 * stays "may not have been saved" even when the cached channel shows the
 * change: that also happens when a later save stored it and ended the call
 * properly, and calling that call "not ended" would offer to end it again.
 * It is settled by asking the server (`voiceModeEndOwedSettle`). Once the
 * roster has shown the call over (`voiceModeEndOwedRoster`), the warning and
 * its button go: any call now live started after it.
 */
export function voiceModeEndOwedView(
  record: VoiceModeEndOwed | null | undefined,
  stored: VoiceModeStored,
): "none" | "end_owed" | "maybe_not_saved" | "call_gone" {
  if (!record || stored.unknown) return "none";
  if (!record.confirmed) return "maybe_not_saved";
  return record.callGone ? "call_gone" : "end_owed";
}

/**
 * A record after a fresh read: confirmed while the server shows its change
 * in place, gone when it shows anything else, unchanged when the read failed.
 */
export function voiceModeEndOwedSettle(
  record: VoiceModeEndOwed,
  read: unknown,
): VoiceModeEndOwed | null {
  switch (voiceModeEndRetryDecision(record, read)) {
    case "send":
      return record.confirmed ? record : { ...record, confirmed: true };
    case "drop":
      return null;
    default:
      return record;
  }
}

/**
 * A record after another save of the same channel was answered.
 *
 * - A 200 for the change with `end_call` (the retry's own body) ended the
 *   call: nothing is owed any more.
 * - `VoiceCallActive` for a change TO the record's mode proves that mode was
 *   not stored: the record was wrong, so it goes.
 * - Anything else leaves it (a guests-only 200 ends nothing).
 */
export function voiceModeEndOwedAfterSave(input: {
  record: VoiceModeEndOwed | null | undefined;
  payload: unknown;
  outcome: "ok" | "call_active";
}): VoiceModeEndOwed | null {
  const { record } = input;
  if (!record) return null;
  const sent = input.payload as
    | { voice?: { e2ee_mode?: unknown }; end_call?: unknown }
    | null
    | undefined;
  const namesMode = sent?.voice?.e2ee_mode === record.mode;
  if (input.outcome === "ok" && namesMode && sent?.end_call === true) {
    return null;
  }
  if (input.outcome === "call_active" && namesMode) return null;
  return record;
}

/**
 * Whether "End the call for everyone" may send, from a fresh read taken at
 * the press. The retry writes a mode, so it goes only while the server
 * still has exactly the change it finishes; otherwise it would undo another
 * moderator's edit (or clear a mode this build does not know).
 */
export function voiceModeEndRetryDecision(
  record: VoiceModeEndOwed,
  read: unknown,
): "send" | "drop" | "read_failed" {
  if (read === VOICE_MODE_READ_FAILED) return "read_failed";
  const stored = voiceSettingsOfChannelBody(read);
  return stored !== undefined && voiceModeEndOwedInPlace(record, stored)
    ? "send"
    : "drop";
}

/**
 * The retry: the stored mode again, with `end_call`. Never `end_call` alone,
 * which the server accepts and ignores.
 */
export function voiceModeEndRetry(mode: VoiceE2eeMode): {
  voice: { e2ee_mode: VoiceE2eeMode };
  end_call: true;
} {
  return { voice: { e2ee_mode: mode }, end_call: true };
}

/**
 * Whether the call left running may be unencrypted although the channel now
 * requires encryption: a change TO Encrypted only from a mode that allows
 * unencrypted calls.
 */
export function voiceModeEndOwedLeavesPlaintext(
  record: Pick<VoiceModeEndOwed, "mode" | "from">,
): boolean {
  return record.mode === "EncryptedOnly" && record.from !== "EncryptedOnly";
}

/**
 * Whether the channel list shows the lock on a voice channel: the server
 * says Encrypted only, and this build shows the feature at all.
 *
 * 🔴 The list lock has one look and one meaning ("only apps that support
 * call encryption can join"). It never changes with a call, and it is never
 * green: whether a call IS encrypted is shown inside the call only.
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
 * The call card's pre-join line, corrected by the channel's stored mode and
 * by who is in the call.
 *
 * `probe` is `useCallPrejoinMode`'s answer. That probe knows this app's
 * ability to encrypt and whether an encrypted group is open for the call.
 * It does not know the channel's mode, or whether everyone in the call is
 * in that group. So on its own it promised "Will be end-to-end encrypted"
 * on an Open channel, whose calls are never encrypted. It also said
 * "End-to-end encrypted call" while someone without encryption was in the
 * call, and "Will be end-to-end encrypted" while people were already in a
 * call that has no encrypted group.
 *
 * - Open: `{ mode: "open" }`, the quiet "Not end-to-end encrypted" line.
 *   It says the call is NOT encrypted, which the stored mode can back.
 * - Encrypted only, when this app would join unencrypted (`self-plain`):
 *   `{ mode: "plain" }`, no line. "You'll join unencrypted" would be false:
 *   the server refuses this app instead, and the card says why once it has.
 * - An open group (`e2ee-open`) with fewer devices (`memberCount`) than
 *   people in the call (`participants`): `{ mode: "plain" }`, no line.
 *   Someone in the call is not in the group, so the call is not encrypted
 *   for everyone. A member still joining shows no line for a moment, which
 *   claims nothing.
 * - No open group (`will-e2ee`) while anyone is in the call: `{ mode: "plain" }`,
 *   no line. The people already there are not in any encrypted group, so
 *   joining would not make the call encrypted. Only an empty call keeps the
 *   "Will be end-to-end encrypted" line.
 * - Anything else, or a build that does not show the mode feature (for the
 *   first two): `probe` unchanged.
 *
 * 🔴 Never adds a lock. No stored mode and no roster turns into a claim
 * that a call is encrypted. The flags are read only for the first two cases.
 */
export function prejoinForChannelMode<P extends { mode: string }>(
  probe: P | undefined,
  mode: unknown,
  flags: () => VoiceModeFlags,
  participants: number,
): P | { mode: "open" } | { mode: "plain" } | undefined {
  if (mode === "Open" && flags().mode === true) {
    return { mode: "open" };
  }
  if (
    mode === "EncryptedOnly" &&
    probe?.mode === "self-plain" &&
    flags().mode === true
  ) {
    return { mode: "plain" };
  }
  if (probe?.mode === "e2ee-open") {
    const members = (probe as { memberCount?: unknown }).memberCount;
    // Written as "not (a count that covers everyone)" so NaN, a string or a
    // missing count also shows no line.
    if (!(typeof members === "number" && members >= participants)) {
      return { mode: "plain" };
    }
  }
  // Written as "not an empty call" so NaN or a negative count also shows no line.
  if (probe?.mode === "will-e2ee" && !(participants === 0)) {
    return { mode: "plain" };
  }
  return probe;
}

/**
 * Whether the voice store's connection state means "fully in the call".
 * Only the exact value counts; connecting, reconnecting and disconnected
 * do not.
 */
export function isCallConnected(state: unknown): boolean {
  return state === "CONNECTED";
}

/** What `showsOpenCallLabel` is asked with. */
export type OpenCallLabelInput = {
  /**
   * This call's mode as the server answered it for this connection
   * (`voice.callVoiceMode()`), never the cached channel.
   */
  mode: unknown;
  /** The voice store's connection state (`voice.state()`). */
  callState: unknown;
  /**
   * Reads the state of the call's encryption session
   * (`voice.callSessionState()`); `undefined` while the app has none.
   */
  sessionState: () => unknown;
  /**
   * Reads whether this app joined the call able to encrypt it
   * (`voice.callE2EECapable()`).
   */
  capable: () => unknown;
  /** Reads the call's encryption chip verdict (`voice.callEncryptionChip()`). */
  chip: () => unknown;
};

/**
 * Whether a call shows the quiet "Not end-to-end encrypted" label.
 *
 * All of: the server answered this connection's join as Open, the app is
 * fully connected, the call is settled as plain (below), and the chip's
 * verdict is exactly `"none"`. Not gated on the feature advert: the label
 * is the visible trace of an Open call, wherever the server says so.
 *
 * 🔴 The chip is `"none"` for a plain call AND for an encrypted call that is
 * still coming up, so `"none"` alone does not mean "not encrypted". A call
 * counts as settled plain in two cases only:
 *
 * - its encryption session ended as `"plaintext"` (the server answered that
 *   this call is not encrypted), or
 * - there is no session and the app joined unable to encrypt (the web app,
 *   a guest), so none is coming.
 *
 * An app that can encrypt has no session for a moment after connecting,
 * then one that is `"starting"`. Neither shows the label. That keeps it off
 * a call that is about to be encrypted when this app's copy of the channel
 * is out of date, and stops it flashing on every join.
 *
 * 🔴 The label and the chip never show together: any other chip value means
 * the chip itself is on screen. So the label can never sit beside the green
 * lock or argue with a loud chip.
 *
 * The mode read here is the call's own join answer, never the cached
 * channel, which can be out of date. Even so, the label decides nothing
 * about encryption itself.
 *
 * The inputs are read in the order above and only as far as needed.
 */
export function showsOpenCallLabel(input: OpenCallLabelInput): boolean {
  if (input.mode !== "Open") return false;
  if (!isCallConnected(input.callState)) return false;
  if (!callSettledPlain(input)) return false;
  return input.chip() === "none";
}

/** See `showsOpenCallLabel`. Only the exact values count. */
function callSettledPlain(input: OpenCallLabelInput): boolean {
  const session = input.sessionState();
  if (session === "plaintext") return true;
  return session === undefined && input.capable() === false;
}
