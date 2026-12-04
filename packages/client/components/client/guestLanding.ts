// Guest landing: reads the POST /auth/guest reply, works out which page a new
// guest opens first, and carries that from the join form to the worker in
// Interface. Pure, with no imports, so `node --test` can load it
// (guestLanding.test.ts).
//
// The reply comes from the network and its ids end up in URL paths, so
// parseGuestReply is the only way a landing should be made. It checks every
// id against ID_PATTERN and copies the known fields into a new object.

export type GuestLanding = {
  server: string;
  channel?: string;
  voice_channel?: string;
};

export type GuestJoinReply = {
  session: {
    result: "Success";
    _id: string;
    user_id: string;
    token: string;
    name: string;
  };
  landing: GuestLanding;
};

export type GuestLandingDecision = {
  path: string;
  voiceChannelId?: string;
  notice?: "no_voice" | "channel_missing";
};

/**
 * What a server or channel id may look like: 1 to 64 letters and digits.
 * Real ids are 26 character ULIDs. Nothing that could change a URL path
 * (slash, dot, percent, space, query or hash mark) gets through.
 */
const ID_PATTERN = /^[0-9A-Za-z]{1,64}$/;

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the POST /auth/guest reply. Two shapes are accepted:
 *
 * - flat, like a login reply:
 *   `{ result, _id, user_id, token, name, landing }`
 * - nested: `{ session: { result, _id, user_id, token, name }, landing }`
 *
 * When `session` is an object the nested shape is read and the top level
 * session fields are ignored. `landing` is always read from the top level.
 *
 * Rules:
 * - `result` must be exactly "Success". "MFA", "Disabled", anything else or
 *   nothing at all is not usable.
 * - `_id`, `user_id` and `token` must be non-empty strings.
 * - `name` is "" when it is missing or not a string.
 * - `landing.server` must match ID_PATTERN, or the reply is not usable.
 * - `landing.channel` and `landing.voice_channel` are kept only when they
 *   match ID_PATTERN. A bad one is dropped and the reply stays usable.
 *
 * The answer is a new object holding only the fields above. Unknown keys are
 * never copied.
 *
 * @param body Parsed JSON body of the reply
 * @returns The session and landing, or `undefined` when the reply is not usable
 */
export function parseGuestReply(body: unknown): GuestJoinReply | undefined {
  if (!isRecord(body)) return undefined;

  const nested = body.session;
  const session = isRecord(nested) ? nested : body;

  if (session.result !== "Success") return undefined;

  const id = session._id;
  const userId = session.user_id;
  const token = session.token;
  if (!isText(id) || !isText(userId) || !isText(token)) return undefined;

  const name = session.name;

  const rawLanding = body.landing;
  if (!isRecord(rawLanding)) return undefined;

  const server = rawLanding.server;
  if (!isId(server)) return undefined;

  const landing: GuestLanding = { server };

  const channel = rawLanding.channel;
  if (isId(channel)) landing.channel = channel;

  const voiceChannel = rawLanding.voice_channel;
  if (isId(voiceChannel)) landing.voice_channel = voiceChannel;

  return {
    session: {
      result: "Success",
      _id: id,
      user_id: userId,
      token,
      name: typeof name === "string" ? name : "",
    },
    landing,
  };
}

/**
 * Path to open right after the join, before the client knows which channels
 * exist: the text channel when one is named, else the voice channel when one
 * is named, else the server itself.
 *
 * The ids are put into the path as they are. Pass a landing that came from
 * `parseGuestReply`.
 *
 * @param landing Landing from `parseGuestReply`
 * @returns `/server/S/channel/C`, `/server/S/channel/V` or `/server/S`
 */
export function guestLandingPath(landing: GuestLanding): string {
  const channel = landing.channel || landing.voice_channel;

  return channel
    ? `/server/${landing.server}/channel/${channel}`
    : `/server/${landing.server}`;
}

/**
 * Where the guest ends up, decided once the client is connected and knows
 * its servers and channels.
 *
 * `has.channel(id)` must mean the channel is known and belongs to
 * `landing.server`. `has.voiceChannel(id)` must mean the same plus that it
 * is a voice channel (isVoice && serverId === landing.server).
 *
 * Rules, in order:
 *
 * 1. Server not known: the path is `/server/S`, there is no voice channel
 *    and the notice is "channel_missing", whether or not a channel was
 *    named. Nothing else is asked of `has`.
 * 2. Text channel: `landing.channel` when `has.channel` says yes. When one
 *    was named and the answer is no, the channel is missing.
 * 3. Voice channel: `landing.voice_channel` when `has.voiceChannel` says
 *    yes. `voiceChannelId` is set only then. When one was named and the
 *    answer is no, voice is not usable.
 * 4. Same id in both fields: it is one channel and is counted once. If
 *    rule 2 found it missing, voice is not usable either, `has.voiceChannel`
 *    is not asked, and only "channel_missing" is reported. If it is there,
 *    rule 3 applies as usual.
 * 5. Path: the text channel page when rule 2 found one, else the voice
 *    channel page when rule 3 found one, else `/server/S`.
 * 6. Notice: "channel_missing" when a named text channel is missing, else
 *    "no_voice" when a named voice channel is not usable, else none. When
 *    both apply "channel_missing" wins, because it is the one that changes
 *    the page the guest sees.
 *
 * A field that is absent or "" was not named, so it never causes a notice
 * and `has` is never asked about it.
 *
 * @param landing Landing from `parseGuestReply`
 * @param has What the connected client knows
 * @returns The path to show, the voice channel to join if any, and a notice if any
 */
export function decideGuestLanding(
  landing: GuestLanding,
  has: {
    server(id: string): boolean;
    channel(id: string): boolean;
    voiceChannel(id: string): boolean;
  },
): GuestLandingDecision {
  const home = `/server/${landing.server}`;

  if (!has.server(landing.server)) {
    return { path: home, notice: "channel_missing" };
  }

  const namedText = landing.channel || undefined;
  const namedVoice = landing.voice_channel || undefined;

  const text = namedText && has.channel(namedText) ? namedText : undefined;
  const textMissing = namedText !== undefined && text === undefined;

  // One channel named twice and already found missing: do not ask again
  const sameAndMissing = textMissing && namedVoice === namedText;

  const voice =
    namedVoice && !sameAndMissing && has.voiceChannel(namedVoice)
      ? namedVoice
      : undefined;
  const voiceUnusable = namedVoice !== undefined && voice === undefined;

  const shown = text ?? voice;
  const decision: GuestLandingDecision = {
    path: shown ? `${home}/channel/${shown}` : home,
  };

  if (voice) decision.voiceChannelId = voice;

  if (textMissing) decision.notice = "channel_missing";
  else if (voiceUnusable) decision.notice = "no_voice";

  return decision;
}

// Hand-off from the join form to the worker in Interface. Kept in memory
// only: no timer and no storage, so a reload forgets it.
let pending: GuestLanding | undefined;

function copyLanding(landing: GuestLanding): GuestLanding {
  const copy: GuestLanding = { server: landing.server };

  if (landing.channel) copy.channel = landing.channel;
  if (landing.voice_channel) copy.voice_channel = landing.voice_channel;

  return copy;
}

/**
 * Stores the landing for the worker, replacing any earlier one. `undefined`
 * clears it. A copy is stored, so later changes to the argument do not
 * reach the worker.
 *
 * @param landing Landing from `parseGuestReply`, or `undefined` to clear
 */
export function setPendingGuestLanding(
  landing: GuestLanding | undefined,
): void {
  pending = landing ? copyLanding(landing) : undefined;
}

/**
 * Returns the stored landing and clears it, so it is acted on once.
 *
 * @returns The stored landing, or `undefined` when there is none
 */
export function takePendingGuestLanding(): GuestLanding | undefined {
  const landing = pending;
  pending = undefined;
  return landing;
}

/**
 * Returns a copy of the stored landing and leaves it in place.
 *
 * @returns The stored landing, or `undefined` when there is none
 */
export function peekPendingGuestLanding(): GuestLanding | undefined {
  return pending ? copyLanding(pending) : undefined;
}
