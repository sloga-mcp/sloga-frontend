/**
 * Copy for creating a Protected server and its channels.
 *
 * Same rules as `protectedServerCopy.ts`: `t` from `@lingui/core/macro`,
 * called at render time, never at module scope; "Protected server" and
 * "protected channel", never "Protected" alone as a noun; no ids.
 */
import { plural, t } from "@lingui/core/macro";

import { serverFailureCopy, serverStateCopy } from "./protectedServerCopy.ts";
import {
  type ChannelBlock,
  type CreateFailure,
  type DeviceBlock,
  createFailure,
} from "./protectedServerCreate.ts";
import type { ProtectedServerMessages } from "./protectedServerTypes.ts";

const textNeedsApp = (): string =>
  t`Encrypted text channels need the Windows, Linux or Android app. A browser, the Mac app and the iPhone app can't open them yet.`;

function deviceBlockCopy(block: DeviceBlock): string {
  switch (block) {
    case "needs_app":
      return textNeedsApp();
    case "needs_e2ee":
      return t`Turn on encryption in your settings first, then open this again.`;
    case "not_ready":
      return t`Encryption isn't ready for this on this device. Wait a moment. If that doesn't help, restart Sloga or install the newest version.`;
    default: {
      const _exhaustive: never = block;
      return textNeedsApp();
    }
  }
}

const offCopy = (): string =>
  t`New channels in Protected servers are switched off right now. Try again later.`;

// ---------------------------------------------------------------------------
// A new server
// ---------------------------------------------------------------------------

export const createServerCopy = {
  option: (): string => t`Protected server`,
  final: (): string => t`This can't be turned off later.`,
  /** Why the choice can't be made here. */
  blocked: (block: DeviceBlock): string =>
    block === "needs_app"
      ? t`To create a Protected server, use the Windows, Linux or Android app. You need one of them to make its text channels.`
      : deviceBlockCopy(block),
  intro: (): string =>
    t`Text channels and calls in it are always end-to-end encrypted. Everyone needs a seat to read its text channels, and you decide who gets one.`,
  missingTitle: (): string => t`Not available in a Protected server`,
  missing: (): string[] => [
    t`Forums, threads, announcement channels, polls, scheduled messages and calendar events`,
    t`Bots, webhooks, slash commands, dice, and imports into this server`,
    t`Guests, a public listing, join and leave messages, and an AFK channel`,
    t`In calls: captions, watch-together, drawing and remote control`,
    t`Editing messages, sending stickers, @mentions that notify, and reporting a message to us`,
    t`Giving the server to another owner`,
  ],
  apps: textNeedsApp,

  creating: (): string => t`Creating the server…`,
  failed: (why: CreateFailure): string | null => {
    switch (why) {
      case "off":
        return t`Protected servers can't be created right now. Nothing was created. Try again later.`;
      case "not_allowed":
        return t`This account can't create a Protected server. Nothing was created.`;
      case "network":
        return t`Sloga's servers didn't answer. If the new server isn't in your list, try again.`;
      default:
        return null;
    }
  },

  // -- the size, once the server is there ----------------------------------
  sizeTitle: (): string => t`Choose a size`,
  sizeWhy: (): string =>
    t`Your server is created. Without a size it has no seats, and no text channel can be made.`,
  sizeLater: (): string =>
    t`You can also do this later, after a restart too: open the server's settings, then "Protected server".`,
  sizeSet: (): string => t`Set size`,
  later: (): string => t`Later`,
  sizeFailed: (why: CreateFailure): string => {
    switch (why) {
      case "off":
        return t`Sizes can't be set right now. The server stays without seats. Try again later.`;
      case "not_allowed":
        return t`This account can't set a size here. The server stays without seats.`;
      case "refused":
        return t`This size isn't on offer anymore. The server stays without seats. Choose another one.`;
      default:
        return t`The size couldn't be set, so the server may have no seats yet. Try again.`;
    }
  },
  noSizes: (): string =>
    t`No size is on offer right now, so the server has no seats yet.`,

  readyTitle: (): string => t`Your server is ready`,
  ready: (): string =>
    t`It has a voice channel and no text channel yet. Create the first text channel next, then give people seats.`,
  firstChannel: (): string => t`Create a text channel`,
  open: (): string => t`Open server`,

  ordinaryTitle: (): string => t`This isn't a Protected server`,
  ordinary: (): string =>
    t`Sloga's servers created an ordinary server instead. Don't use it for anything that has to be protected. You can delete it in its settings.`,
};

// ---------------------------------------------------------------------------
// A new channel
// ---------------------------------------------------------------------------

/**
 * Why this kind of channel can't be made, or not yet. `messages`: of the
 * server's snapshot.
 */
export function channelBlockCopy(
  block: ChannelBlock,
  messages?: ProtectedServerMessages,
): string {
  switch (block.kind) {
    case "not_owner":
      return t`Only the server owner can create encrypted text channels.`;
    case "needs_app":
    case "needs_e2ee":
    case "not_ready":
      return deviceBlockCopy(block.kind);
    case "reading":
      return t`Asking Sloga's servers whether this server can have another text channel…`;
    case "not_read":
      return t`Sloga's servers didn't say whether this server can have another text channel.`;
    case "state": {
      if (block.state === "none") {
        return t`This server has no size yet, so it can't have text channels. Choose one in the server's settings, under "Protected server".`;
      }
      return (
        serverStateCopy(block.state, messages)?.text ??
        t`This server can't get new channels right now.`
      );
    }
    case "off":
      return offCopy();
    case "full": {
      const { max } = block;
      return t`This server has all ${plural(max, { one: "# text channel", other: "# text channels" })} it can have. Delete one to make room.`;
    }
    default: {
      const _exhaustive: never = block;
      return offCopy();
    }
  }
}

export const createChannelCopy = {
  title: (): string => t`Create channel`,
  name: (): string => t`Channel name`,
  kinds: (): string => t`Kind of channel`,
  text: (): string => t`Encrypted text channel`,
  voice: (): string => t`Voice channel (always encrypted, no chat)`,
  category: (): string => t`Category`,
  noCategory: (): string => t`No category`,

  first: (): string =>
    t`This device knows of no other text channel in this server. If there should be one, don't go on.`,
  history: (): string => t`Show earlier messages to people you add later`,
  historyOff: (): string =>
    t`Then people you add later see only new messages. Anyone who moves to a new device may lose older messages, because the others can't pass them on. That can happen to you too: your encrypted backup has limited room.`,

  nameSeen: (): string =>
    t`Everyone in the server sees the channel's name right away, until you change who can view it in its settings. Sloga can always see it.`,
  onlyMe: (): string => t`Private: only I get a seat for now`,
  onlyMeNote: (): string =>
    t`Set who can view the channel first. Then give those people seats in the server's settings, under "Protected server".`,
  peopleTitle: (): string => t`People who can read it from the start`,
  peopleNote: (): string =>
    t`Everyone who already has a seat here and will see the channel. Their names come from Sloga's servers, so check the ids in the next window.`,
  peopleNone: (): string =>
    t`At first only you can read it. You give people seats in the server's settings, under "Protected server".`,
  peopleLoading: (): string => t`Loading the members of this server…`,
  peopleFailed: (): string =>
    t`The members couldn't be loaded, so it isn't known who can get a seat. Try again, or start with only yourself.`,

  devicesTitle: (): string => t`Your devices that can manage it`,
  devicesNote: (): string =>
    t`If you don't recognize one, don't go on. Remove it from your account first.`,
  devicesPartly: (): string =>
    t`Not every channel here could be read, so one of your devices may be missing. You can add it later under "Your devices".`,
  devicesLoading: (): string => t`Loading your devices…`,
  devicesFailed: (): string =>
    t`Your devices couldn't be loaded, so the channel can't be created yet.`,
  notManaging: (): string =>
    t`This device doesn't manage this server, so it can't create a channel. Use a device that does, or add this one there: server settings, "Protected server", "Your devices".`,

  /** Before the button, which makes the native window open. */
  asks: (): string =>
    t`Next, a Sloga window opens and asks you once, on one or more pages. It shows the channel's name, whether new people see earlier messages, your devices that can manage it, and everyone who can read it. Nothing is created before you say yes there.`,
  create: (): string => t`Review and create`,
  createVoice: (): string => t`Create`,
  working: (): string =>
    t`Checking that this device is up to date. A Sloga window then asks you to confirm. Read it before you say yes.`,
  workingVoice: (): string => t`Creating the channel…`,

  // -- a creation without an answer ----------------------------------------
  waitingTitle: (): string => t`Still checking`,
  waiting: (): string =>
    t`You approved a new channel, and it isn't known yet whether it was created. Sloga goes on checking by itself, also after a restart. It won't be created twice.`,
  checking: (): string => t`Checking again. This can take up to a minute.`,

  // -- the end ---------------------------------------------------------------
  madeTitle: (): string => t`Channel created`,
  madeSeats: (): string =>
    t`Keep Sloga open on this device until everyone with a seat has joined. At first only this device can let them in.`,
  madeAlone: (): string =>
    t`Only you can read it so far. Give people seats in the server's settings, under "Protected server".`,
  /** Only this device manages it. */
  madeOneDevice: (): string =>
    t`Only this device can manage it. If you lose it, nobody new can be added until you restore the channel. Add a second device in the server's settings.`,
  notFiled: (): string =>
    t`The channel was created, but it couldn't be put into the category you chose. You can move it in the channel list.`,
  open: (): string => t`Open channel`,
  settings: (): string => t`Server settings`,
  close: (): string => t`Close`,
  tryAgain: (): string => t`Try again`,
};

/**
 * A finished creation in one message, for someone who closed the dialog
 * meanwhile. `text`: what else is known of a text channel.
 */
export function createdMessage(
  filed: boolean,
  text?: { others: boolean | null; oneDevice: boolean },
): string {
  const said = [
    filed ? `${createChannelCopy.madeTitle()}.` : createChannelCopy.notFiled(),
  ];
  if (text) said.push(madeNote(text.others));
  if (text?.oneDevice) said.push(createChannelCopy.madeOneDevice());
  return said.join(" ");
}

/** `others`: whether someone else has a seat; null: not known here. */
export const madeNote = (others: boolean | null): string =>
  others === false
    ? createChannelCopy.madeAlone()
    : createChannelCopy.madeSeats();

/**
 * What a failed creation says and what to do next; null: the person said no
 * themselves. Only for one that isn't waiting for its answer.
 */
export function createFailureCopy(err: unknown): string | null {
  const why = createFailure(err);
  switch (why) {
    case "cancelled":
      return null;
    case "behind":
      return t`This device isn't up to date in this server yet, so nothing was created. Leave Sloga open for a moment, then try again.`;
    case "list_not_read":
      return t`This device is still reading its own list of Protected servers, so nothing was created. Wait a moment, then try again.`;
    case "window_busy":
      return t`The Sloga window couldn't open, so nothing was created. Close any other Sloga window that asks you something, then try again.`;
    case "device_removed":
      return t`This device was removed from the devices that manage this server, so nothing was created. Use another of your devices.`;
    case "not_managing":
      return createChannelCopy.notManaging();
    case "not_first":
      return t`This device knows another text channel of this server that isn't in your list. If you deleted it yourself, try again. If not, don't go on.`;
    case "own_devices":
      return t`One of your other devices couldn't be named. Try again to create the channel with this device only. You can add the other one later under "Your devices".`;
    case "conflict":
      return t`This device knows this server or channel differently from what Sloga's servers say, so nothing was created. Don't post anything private here.`;
    case "off":
      return offCopy();
    case "full":
      return t`This server has all the channels it can have. Delete one to make room.`;
    case "seats_full":
      return t`There aren't enough seats for these people. Start with only yourself, then give people seats.`;
    case "people":
      return t`Someone here can't get a seat anymore. Try again in a moment, or start with only yourself.`;
    case "too_many_people":
      return t`This channel can have at most 100 people with a seat.`;
    case "not_allowed":
      return t`This account isn't allowed to create this channel.`;
    case "refused":
      return t`Sloga's servers refused to create the channel, so nothing was created. If you tried several times, wait 15 minutes, then try again.`;
    case "network":
      return t`Sloga's servers didn't answer. Check your connection. If the channel isn't in your list, try again.`;
    case "other":
      // A bare answer of an ordinary request has no words there
      return (
        (typeof err === "object" ? serverFailureCopy(err) : null) ??
        t`The channel couldn't be created. Try again.`
      );
    default: {
      const _exhaustive: never = why;
      return t`The channel couldn't be created. Try again.`;
    }
  }
}

/** After a creation that had no answer turned out to be refused. */
export const createRefusedCopy = (): string =>
  t`Sloga's servers refused the channel, so it wasn't created. You can create it again.`;
