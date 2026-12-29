/**
 * Copy around a Protected server: its shield, seats, the channel pill,
 * invites, voice channels and message boxes. The owner's page and the facts
 * have theirs in `protectedServerCopy.ts`.
 *
 * Same rules as there: `t` from `@lingui/core/macro`, called at render time,
 * never at module scope; "Protected server" and "protected channel", never
 * "Protected" alone as a noun; no ids; names only where they are passed in.
 */
import { t } from "@lingui/core/macro";

import {
  isolated,
  noticeCopy,
  serverTakesNoneCopy,
  shieldLabel,
} from "./protectedCopy.ts";
import {
  type ServerStateKey,
  backupsLastCopy,
  serverStateCopy,
} from "./protectedServerCopy.ts";
import type { NativeListProblem } from "./protectedServerNative.ts";
import {
  type ChannelCauseNote,
  type PlainBlock,
  type SeatAskFailure,
  type SeatsClosed,
  isCheckingCause,
} from "./protectedServerNotice.ts";
import type { OwnerConfirmHold } from "./protectedServerPolicy.ts";
import type {
  ServerShieldReason,
  ServerShieldState,
} from "./protectedServerShield.ts";
import type {
  ProtectedServerMessages,
  SnapshotProblem,
} from "./protectedServerTypes.ts";
import type {
  ProtectedErrorUi,
  ProtectedShieldState,
} from "./protectedShield.ts";

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

const checkingLabelCopy = (): string =>
  t({ message: "Checking", comment: "Protected server or channel state" });

const waitingForOwnerCopy = (): string =>
  t`Waiting for the owner to update this channel`;

const readingListCopy = (): string =>
  t`This device is still reading what it knows about this server.`;

/** What to do about something that doesn't match. */
const dontTrustCopy = (): string =>
  t`Don't post anything private here. Ask the owner about it in another way, not in this server.`;

/** Where it is asked or read again without anyone doing something. */
const notYetCheckedCopy = (): string =>
  t`Until that's done, this server doesn't count as checked. It usually ends by itself.`;

/** Where it may stay like this. */
const notCheckedCopy = (): string =>
  t`Until that changes, this server doesn't count as checked.`;

/** A member hears nothing: no owner can lift it, and nobody is told who can. */
const whatStillWorksCopy = (ctx: ShieldWordsContext): string | null =>
  ctx.isOwner === true
    ? t`Open this server's settings > Protected server to see what still works.`
    : null;

const openChannelCopy = (): string =>
  t`Open the channel and press the label next to its name to see why.`;

/** The way on where this app can't open the encrypted text channels. */
const otherAppCopy = (): string =>
  t`Use an up-to-date Sloga app for Windows, Linux or Android.`;

export const tryAgainCopy = (): string => t`Try again`;

/** Why this device's own list of Protected servers is not read yet. */
export function listProblemCopy(problem: NativeListProblem): string {
  switch (problem) {
    case "needs_servers":
      return t`This device is waiting for the list of your servers.`;
    case "missing":
      return t`This app couldn't get at the list of Protected servers it keeps on this device. Restart Sloga. If that doesn't help, install the newest version.`;
    case "failed":
      return t`Sloga couldn't open the list of Protected servers it keeps on this device. If your system asks for a password to unlock it, enter it.`;
    default: {
      const _exhaustive: never = problem;
      return readingListCopy();
    }
  }
}

function snapshotProblemCopy(problem: SnapshotProblem): string {
  switch (problem) {
    case "not_found":
      return t`Sloga's servers say that this server isn't there for you anymore.`;
    case "malformed":
      return t`This app couldn't read what Sloga's servers answered. Update Sloga if it stays like this.`;
    case "failed":
      return t`Sloga's servers didn't answer about this server.`;
    default: {
      const _exhaustive: never = problem;
      return t`Sloga's servers didn't answer about this server.`;
    }
  }
}

// ---------------------------------------------------------------------------
// The server's shield
// ---------------------------------------------------------------------------

const stateTitle = (state: ServerStateKey): string =>
  serverStateCopy(state)?.title ?? checkingLabelCopy();

const stateText = (
  state: ServerStateKey,
  messages?: ProtectedServerMessages,
): string => serverStateCopy(state, messages)?.text ?? serverTakesNoneCopy();

/** The state in a few words. */
export function serverShieldLabel(state: ServerShieldState): string {
  switch (state) {
    case "protected":
      return t`Protected server`;
    case "unverified":
      return t`Something doesn't match`;
    case "terminated":
    case "expired":
    case "ending":
      return stateTitle(state);
    case "state_unknown":
      return stateTitle("unknown");
    case "frozen":
      return shieldLabel("frozen");
    case "not_available":
      return shieldLabel("not_available");
    case "not_seated":
      return t`No seat yet`;
    case "full":
      return t`No room for this device`;
    case "resecuring":
      return shieldLabel("resecuring");
    case "grace":
      return shieldLabel("grace");
    case "checking":
      return checkingLabelCopy();
    default: {
      const _exhaustive: never = state;
      return t`Something doesn't match`;
    }
  }
}

export interface ShieldWords {
  /** What was found. */
  what: string;
  /** What it means for the person, or what they can do. */
  todo: string | null;
}

/** What else is known where a reason alone says little. */
export interface ShieldWordsContext {
  listProblem?: NativeListProblem;
  snapshotProblem?: SnapshotProblem;
  /** Seated in some of the channels shown. */
  someSeats?: boolean;
  /** The reader is this server's owner. */
  isOwner?: boolean;
  /** `messages` of the server's snapshot. */
  messages?: ProtectedServerMessages;
}

/** Null is the green state: the only words that say "checked". */
export function serverShieldWords(
  reason: ServerShieldReason | null,
  ctx: ShieldWordsContext = {},
): ShieldWords {
  switch (reason) {
    case null:
      return {
        what: t`Every text channel you can see here is encrypted and checked by this device.`,
        todo: null,
      };
    case "server_says_ordinary":
      return {
        what: t`This device knows this server as protected, but Sloga's servers say it isn't.`,
        todo: dontTrustCopy(),
      };
    case "owner_conflict":
      return {
        what: t`Sloga's servers name another owner than the one this device knows.`,
        todo: dontTrustCopy(),
      };
    case "channel_conflict":
      return {
        what: t`Sloga's servers and this device don't agree which server or owner a channel here belongs to.`,
        todo: dontTrustCopy(),
      };
    case "channel_owner_conflict":
      return {
        what: t`This device knows a channel here under another owner than this server's.`,
        todo: dontTrustCopy(),
      };
    case "channel_not_protected":
      return {
        what: t`There is a channel here that isn't encrypted. A Protected server has none.`,
        todo: dontTrustCopy(),
      };
    case "voice_not_protected":
      return {
        what: t`There is a voice channel here that allows unencrypted calls or has a text chat. A Protected server has none.`,
        todo: dontTrustCopy(),
      };
    case "channel_unverified":
      return {
        what: t`A channel here couldn't be verified.`,
        todo: openChannelCopy(),
      };
    // The words of the owner's page, which also say what is left to do
    case "server_terminated":
      return {
        what: stateText("terminated", ctx.messages),
        // What is said to be deleted lasts longer in the backups
        todo: ctx.messages === undefined ? null : backupsLastCopy(),
      };
    case "server_expired":
      return { what: stateText("expired"), todo: null };
    case "server_ending":
      return { what: stateText("ending"), todo: null };
    case "server_state_newer":
      return { what: stateText("unknown"), todo: null };
    case "server_frozen":
      return {
        what: t`This server is frozen. Nobody can send messages in its text channels right now.`,
        todo: whatStillWorksCopy(ctx),
      };
    case "channel_frozen":
      return {
        what: t`A channel here is frozen. Nobody can send messages in it right now.`,
        todo: openChannelCopy(),
      };
    case "app_outdated":
      return {
        what: t`This app can't check this server.`,
        todo: otherAppCopy(),
      };
    case "channel_not_available":
      return {
        what: t`This device can't open the encrypted text channels here.`,
        todo: t`Turn on encryption for this device in Settings > Encryption, or use an up-to-date Sloga app for Windows, Linux or Android.`,
      };
    case "no_seat":
      return ctx.someSeats === true
        ? {
            what: t`You don't have a seat in every text channel here.`,
            todo: seatCopy.othersHint(),
          }
        : { what: seatCopy.noSeat(), todo: seatCopy.voiceHint() };
    case "channel_full":
      return {
        what: t`There is no room for this device in a channel here.`,
        todo: openChannelCopy(),
      };
    case "channel_waits_owner":
      if (ctx.isOwner === true) {
        return {
          what: t`A channel here has to be updated by you. Nobody can send messages in it until then.`,
          todo: t`Open this server's settings > Protected server to do that.`,
        };
      }
      return {
        what: t`Waiting for the owner to update this channel.`,
        todo: t`Nobody can send messages there until then.`,
      };
    case "channel_stopped":
      return {
        what: t`A channel here can't go on by itself.`,
        todo: openChannelCopy(),
      };
    case "channel_rejoin_stopped":
      return {
        what: t`This device stopped joining a channel here for now.`,
        todo: t`It tries again by itself.`,
      };
    case "channel_resecuring":
      return {
        what: t`A channel here is being updated, so that only the right people and devices can read it. New messages in it wait until that's done.`,
        todo: t`This usually ends by itself.`,
      };
    case "signer_unknown":
      return {
        what: t`The owner approved a channel here from a device that this device doesn't know yet.`,
        todo: openChannelCopy(),
      };
    case "server_grace":
      return {
        what: t`This server works for now, but there are no new seats.`,
        todo: whatStillWorksCopy(ctx),
      };
    case "channel_grace":
      return {
        what: t`A channel here works for now, but there are no new seats in it.`,
        todo: whatStillWorksCopy(ctx),
      };
    case "not_pinned":
      return {
        what: t`This device doesn't know this server as protected yet.`,
        todo: notYetCheckedCopy(),
      };
    case "list_checking":
      return {
        what: ctx.listProblem
          ? listProblemCopy(ctx.listProblem)
          : readingListCopy(),
        // A missing or locked list waits for a person
        todo:
          ctx.listProblem === undefined || ctx.listProblem === "needs_servers"
            ? notYetCheckedCopy()
            : notCheckedCopy(),
      };
    case "pin_not_stored":
      return {
        what: t`This device couldn't save that this server is protected.`,
        todo: t`Free up some space, or leave private browsing, and try again.`,
      };
    case "snapshot_stale":
      return {
        what: ctx.snapshotProblem
          ? snapshotProblemCopy(ctx.snapshotProblem)
          : t`This device has no recent answer from Sloga's servers about this server.`,
        todo:
          ctx.snapshotProblem === undefined || ctx.snapshotProblem === "failed"
            ? notYetCheckedCopy()
            : notCheckedCopy(),
      };
    case "server_state_unknown":
      return {
        what: t`Sloga's servers didn't say what state this server's protection is in.`,
        todo: notCheckedCopy(),
      };
    case "no_text_channel":
      return {
        what: t`There is no text channel here to check yet.`,
        todo: null,
      };
    case "channel_loading":
      return {
        what: t`This device is still loading a channel here.`,
        todo: notYetCheckedCopy(),
      };
    case "channel_unreadable":
      return {
        what: t`Sloga's servers couldn't read a channel here, so nothing is known about it right now.`,
        todo: notCheckedCopy(),
      };
    case "channel_not_compared":
      return {
        what: t`A channel here isn't compared with Sloga's servers yet.`,
        todo: notYetCheckedCopy(),
      };
    case "channel_not_bound":
      return {
        what: t`This device hasn't confirmed yet that a channel here belongs to this server.`,
        todo: notYetCheckedCopy(),
      };
    default: {
      const _exhaustive: never = reason;
      return { what: t`Something doesn't match`, todo: dontTrustCopy() };
    }
  }
}

export const shieldPanelCopy = {
  /** The header button's name: what it is about and its state. */
  button: (label: string): string => t`Server protection: ${label}`,
  channels: (): string => t`Channels it is about`,
  /** Over the channels that are left out of the channel list. */
  hidden: (): string => t`Hidden from the channel list`,
  /** `otherServer`: the channel names one; else it names none. */
  mislabelled: (channel: string, otherServer: boolean): string => {
    const name = isolated(channel);
    return otherServer
      ? t`${name}: listed here, but belongs to another server`
      : t`${name}: listed here, but doesn't belong to this server`;
  },
  retry: tryAgainCopy,
  retrying: (): string => t`Checking…`,
  checksTitle: (): string => t`What this device checks`,
  checks: (): string[] => [
    t`Whether every text channel you can see here is encrypted`,
    t`Whether the people in each channel were approved on a device of the owner that this device knows`,
    t`Whether Sloga's servers name the same owner and the same channels as before`,
  ],
  cantTitle: (): string => t`What it can't check`,
  cant: (): string[] => [
    t`Channels it wasn't told about`,
    t`Names, pictures, topics and roles: they come from Sloga's servers`,
    t`Who someone really is: compare safety codes for that`,
    t`Calls: the call itself shows whether it is encrypted`,
  ],
};

// ---------------------------------------------------------------------------
// Seats
// ---------------------------------------------------------------------------

export const seatCopy = {
  noSeat: (): string =>
    t`You don't have a seat in this server's text channels yet.`,
  voiceHint: (): string => t`Voice channels don't need a seat.`,
  /** With seats given up that still count; the cap is the whole server's. */
  inChannel: (used: number): string => t`Seats used in this channel: ${used}`,
  closed: (why: SeatsClosed): string =>
    why === "grace"
      ? t`This server is in its grace period, so there are no new seats right now.`
      : t`There are no new seats in this server right now.`,
  ask: (): string => t`Ask for a seat`,
  asking: (): string => t`Asking…`,
  sent: (at: string): string =>
    t`You asked for a seat on ${at}. The owner decides.`,
  wait: (at: string): string =>
    t`You asked for a seat already. You can ask again after ${at}.`,
  some: (seats: number, channels: number): string =>
    t`You have a seat in ${seats} of ${channels} text channels here.`,
  showWhich: (): string => t`Show which`,
  hideWhich: (): string => t`Hide`,
  seatedTitle: (): string => t`You have a seat in`,
  unseatedTitle: (): string => t`No seat in`,
  othersHint: (): string => t`Ask the owner to add you to the others.`,
  unnamedChannel: (): string => t`Channel without a name`,
};

/** Null where the words are `seatCopy.wait`, which needs the time. */
export function seatAskFailureCopy(
  failure: Exclude<SeatAskFailure, { kind: "wait" }>,
): string {
  switch (failure.kind) {
    case "refused":
      return t`You can't ask for a seat here. If you were given one just now, it shows in a moment.`;
    case "gone":
      return t`Sloga's servers say that this server isn't there for you anymore.`;
    case "failed":
      return t`Your request wasn't sent. Try again.`;
    default: {
      const _exhaustive: never = failure;
      return t`Your request wasn't sent. Try again.`;
    }
  }
}

// ---------------------------------------------------------------------------
// The channel's pill
// ---------------------------------------------------------------------------

/** A cause's own short label, where the state's would say too much. */
export const channelCheckingLabel = checkingLabelCopy;

/** The whole server's state where that is the cause; else null. */
function serverStateOf(
  cause: ChannelCauseNote | null | undefined,
): ServerStateKey | null {
  switch (cause) {
    case "server_terminated":
      return "terminated";
    case "server_expired":
      return "expired";
    case "server_frozen":
      return "frozen";
    case "server_unknown":
      return "unknown";
    case "server_ending":
      return "ending";
    case "server_grace":
      return "grace";
    default:
      return null;
  }
}

/** The name of a channel's state, the same in the list and in the channel. */
export function channelStateLabel(
  state: ProtectedShieldState,
  cause: ChannelCauseNote | null | undefined,
): string {
  if (isCheckingCause(cause ?? null)) return checkingLabelCopy();
  const server = serverStateOf(cause);
  return server === null ? shieldLabel(state) : stateTitle(server);
}

/**
 * Null: the shield's own notice has the words. `retryAt`: when a stopped
 * join is tried again, as shown to the person. `askOwner`: the reader is not
 * the owner, and reading the channel again did not help (`watchSigner`).
 * `messages`: of the server's snapshot.
 */
export function channelCauseCopy(
  note: ChannelCauseNote,
  retryAt: string | null = null,
  askOwner = false,
  messages?: ProtectedServerMessages,
): string[] | null {
  switch (note) {
    case "server_terminated":
      return [
        stateText("terminated", messages),
        ...(messages === undefined ? [] : [backupsLastCopy()]),
      ];
    case "server_expired":
    case "server_frozen":
    case "server_unknown":
    case "server_ending":
    case "server_grace":
      return [stateText(serverStateOf(note) ?? "unknown")];
    case "server_stopped":
      return [serverTakesNoneCopy()];
    case "conflict":
      return [
        t`This device knows this channel from another server or under another owner.`,
        dontTrustCopy(),
      ];
    case "signer_removed":
      return [
        waitingForOwnerCopy(),
        t`It was approved from a device that the owner has removed. Nobody can send messages here until then.`,
      ];
    case "owner_unknown":
      return [
        t`The owner approved this channel from a device that this device doesn't know yet.`,
      ];
    case "signer_unknown":
      return [
        t`The owner approved this channel from a device that this device doesn't know yet.`,
        t`This usually ends by itself.`,
        ...(askOwner ? [t`If this stays, ask the owner.`] : []),
      ];
    case "signer_lost":
      return null;
    case "pending_device_removal":
      return [
        t`A device is being removed from this channel. Messages wait until that's done.`,
      ];
    case "pending_removal":
      return [
        t`Someone is being removed from this channel. Messages wait until that's done.`,
      ];
    case "rejoin_stopped":
      return [
        t`This device lost its place in this channel several times in a row, so it has stopped joining again for now.`,
        ...(retryAt === null ? [] : [t`Tries again at ${retryAt}`]),
      ];
    case "rejoin_waiting":
      return [
        t`This device lost its place in this channel several times in a row. It waits a little and then joins again by itself.`,
      ];
    case "seat_unconfirmed":
      return [
        t`Sloga's servers say that you don't have a seat in this channel anymore.`,
      ];
    case "behind":
      return [
        t`This device is catching up with this channel. Messages wait until that's done.`,
      ];
    case "unreadable":
      return [
        t`Sloga's servers couldn't read this channel, so nothing is known about it right now.`,
      ];
    case "snapshot_stale":
      return [
        t`This device has no recent answer from Sloga's servers about this server.`,
      ];
    case "not_compared":
      return [t`This channel isn't compared with Sloga's servers yet.`];
    case "list_checking":
      return [readingListCopy()];
    default: {
      const _exhaustive: never = note;
      return null;
    }
  }
}

/**
 * Words of a failure in one channel that depend on its server; null: the
 * general ones hold. `sharedPool`: the channel is in a Protected server,
 * whose channels share one storage and one number of seats. `state`:
 * `serverStateKey` of its snapshot; it says why a message was refused, with
 * the snapshot's `messages`.
 */
export function channelFailureCopy(
  failure: unknown,
  ui: ProtectedErrorUi,
  sharedPool: boolean,
  state: ServerStateKey | null = null,
  messages?: ProtectedServerMessages,
): string | null {
  const e = failure as { source?: unknown; reason?: unknown } | null;
  if (e?.source === "client") {
    if (e.reason === "server_conflict") {
      return t`Sloga's servers and this device don't agree which server this channel belongs to, so nothing was done. Don't post anything private here until you know why.`;
    }
    if (e.reason === "server_not_known") {
      return t`This device doesn't know yet which server this channel belongs to. Wait a moment, then try again.`;
    }
  }
  if (sharedPool && ui.kind === "notice" && ui.notice === "tank_frozen") {
    // Refused although all still works by the last answer: that one is old
    return state === null ||
      state === "active" ||
      state === "grace" ||
      state === "none"
      ? serverTakesNoneCopy()
      : stateText(state, messages);
  }
  if (
    ui.kind === "notice" &&
    (ui.notice === "storage_full" ||
      ui.notice === "storage_share_full" ||
      ui.notice === "seat_cap_reached")
  ) {
    return noticeCopy(ui.notice, ui.max, null, null, { sharedPool });
  }
  return null;
}

export const ownerConfirmCopy = {
  /** Above the two buttons, for a member. */
  explain: (): string =>
    t`Compare the owner's safety code with them first, face to face or on a call where you know their voice. Then you can accept the new device. A Sloga window opens, names the channels and asks you once more.`,
  /** For the owner's own devices. */
  owner: (): string =>
    t`Open this server's settings > Protected server to see which of your devices manage it.`,
  compare: (): string => t`Compare safety code`,
  /** `names`: channels the server can't read, as one list. */
  unchecked: (channels: readonly string[]): string => {
    const names = channels.map(isolated).join(", ");
    return t`Sloga's servers can't read these channels right now, so nothing was compared there: ${names}`;
  },
  accept: (): string => t`Accept the owner's new device`,
  accepting: (): string => t`Waiting for your answer…`,
  accepted: (): string => t`Accepted. The channels are being updated.`,
  comparing: (): string => t`Nothing was accepted. Compare the code first.`,
  failed: (): string => t`The new device wasn't accepted. Try again.`,
};

/** Why the new device can't be accepted now. */
export function ownerConfirmHoldCopy(hold: OwnerConfirmHold): string {
  switch (hold) {
    case "others_behind":
      return t`Other channels here are still catching up. Try again when they're done.`;
    case "not_known":
      return t`This device doesn't know enough about this server right now. Try again in a few minutes.`;
    case "removal_pending":
      return t`Someone or a device is still being removed here. Try again when that's done.`;
    case "too_early":
      return t`This may still end by itself. You can accept the device after about 10 minutes.`;
    case "removed":
      return t`The owner has removed that device, so it can't be accepted. The owner has to update this channel.`;
    default: {
      const _exhaustive: never = hold;
      return ownerConfirmCopy.failed();
    }
  }
}

// ---------------------------------------------------------------------------
// Invites, calls, voice channels, message boxes, settings
// ---------------------------------------------------------------------------

export const inviteCopy = {
  /** Under the note of a typed code. */
  pressAgain: (): string => t`To join this server, press Join again.`,
  title: (): string => t`Protected server`,
  /** What joining gives, and when. */
  gives: (): string =>
    t`As soon as you join, you can use the voice channels open to members, in an app that can join calls. Text channels open once the owner approves you.`,
  oldApp: (): string =>
    t`Use an up-to-date Sloga app. An old version doesn't know these rules, and what you type or drop there can reach us unencrypted.`,
};

/** For an app that can't join calls there (`appLimits(...).calls`). */
export const callsNeedAppCopy = (): string =>
  t`Calls need the Windows, Linux, Android or iPhone app. A browser or the Mac app can't join them yet.`;

/** For an app that can't open the text channels (`appLimits(...).text`). */
export const textNeedsAppCopy = (): string =>
  t`Encrypted text channels need the Windows, Linux or Android app. A browser, the Mac app and the iPhone app can't open them yet.`;

export const voiceCopy = {
  /** In place of the messages and the message box. */
  noChat: (): string =>
    t`Voice channels in a Protected server have no text chat. Write in one of its text channels instead.`,
  /** Join buttons, and a call that has to wait. */
  joinWaits: (): string =>
    t`Checking encryption on this device. Try again in a moment.`,
  /** A call ended because its server turned out to be a Protected one. */
  ended: (): string =>
    t`This server is protected, so its calls are always encrypted. Press Rejoin to connect again.`,
  /** When control is offered in a call that takes none. */
  noRemoteControl: (): string =>
    t`Remote control isn't available in a Protected server.`,
};

/** In place of the message box. */
export function plainBlockCopy(
  block: PlainBlock,
  problem: NativeListProblem | undefined,
): string {
  switch (block) {
    case "protected_server":
      return t`This channel isn't encrypted, although this server is protected. Nothing can be sent here.`;
    case "checking":
      return t`Checking encryption…`;
    case "checking_failed":
      return problem === undefined
        ? t`Checking encryption…`
        : listProblemCopy(problem);
    default: {
      const _exhaustive: never = block;
      return t`Checking encryption…`;
    }
  }
}

export const encryptionPageCopy = {
  title: (): string => t`Protected servers`,
  about: (): string =>
    t`This device remembers which servers are protected, also after you leave them. It sends no message, file or call there without encryption.`,
  problemTitle: (): string => t`Checking your Protected servers`,
};
