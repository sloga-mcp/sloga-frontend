/**
 * Copy for Protected servers: what people are told about one, and the words
 * of the owner's page.
 *
 * Exports used by other screens (keep them stable):
 * - `ownerStaffOf(reader, serverId)`, `ownerStaffLine(ownerStaff)`: what is
 *   known of whom the owner works for, and the line about it;
 * - `serverFactsCopy`: what Sloga can't read, what it can still see, the
 *   limits; drawn by `ProtectedServerFacts`;
 * - `backupsLastCopy()`: beside every sentence that says "deleted";
 * - `serverStateKey(snapshot)`, `serverStateCopy(state)`: the state of a
 *   server and what people can still do;
 * - `leftOutCopy(why)`, `leftOutLines(left)`, `batchCopy`: the owner's work
 *   on many channels; `phoneCantRestoreCopy()`: where it ends on a phone;
 * - `serverFailureCopy(err)`: a failed or refused step, or null when the
 *   person cancelled it.
 *
 * `serverPageCopy`, `peopleCopy`, `devicesCopy`, `sizeCopy`, `deleteCopy`:
 * the owner's page alone.
 *
 * Same rules as `protectedCopy.ts`: `t` from `@lingui/core/macro`, called at
 * render time, never at module scope; "Protected server" and "protected
 * channel", never "Protected" alone as a noun; no ids.
 */
import { plural, t } from "@lingui/core/macro";

import type { shownLabels } from "./protectedAccountName.ts";
import { changedInWindowCopy, errorUiCopy, isolated } from "./protectedCopy.ts";
import type { BatchOutcome } from "./protectedServerOwner.ts";
import { changedInWindow, nativeErrorIn } from "./protectedServerPolicy.ts";
import type {
  ProtectedServerGrantState,
  ProtectedServerMessages,
  ServerBatchKind,
  ServerLeftOut,
  ServerLeftOutReason,
  ServerSnapshot,
  ServerSnapshotReader,
} from "./protectedServerTypes.ts";
import { protectedNoticeForError } from "./protectedShield.ts";

// ---------------------------------------------------------------------------
// The facts
// ---------------------------------------------------------------------------

/** For a server whose owner has a Sloga staff account. */
export function serverStaffOwnerCopy(): string {
  return t`This server's owner works at Sloga. Like any owner, they can read its messages and join its calls. Other Sloga staff accounts can't.`;
}

/**
 * Whether the owner works at Sloga, as Sloga's servers say. "loading": they
 * were not heard yet. "not_told": they were asked, and there is no answer or
 * none about this.
 */
export type OwnerStaff = boolean | "loading" | "not_told";

/**
 * The same for a server this device follows. Reactive with its reader. `own`:
 * it is the reader's own server, and nobody is told this about themselves.
 */
export function ownerStaffOf(
  reader: Pick<ServerSnapshotReader, "snapshotOf" | "problemOf"> | undefined,
  serverId: string | undefined,
  own = false,
): OwnerStaff {
  if (own) return false;
  if (reader === undefined || !serverId) return "loading";
  const answer = reader.snapshotOf(serverId);
  if (answer !== undefined) return answer.owner_staff ?? "not_told";
  return reader.problemOf(serverId) === undefined ? "loading" : "not_told";
}

/** The line about it; null: there is nothing to say, or not yet. */
export function ownerStaffLine(ownerStaff: OwnerStaff): string | null {
  switch (ownerStaff) {
    case true:
      return serverStaffOwnerCopy();
    case "not_told":
      return t`Sloga couldn't check whether this server's owner works at Sloga.`;
    case false:
    case "loading":
      return null;
    default: {
      const _exhaustive: never = ownerStaff;
      return null;
    }
  }
}

/** Goes with every sentence that says something is deleted. */
export function backupsLastCopy(): string {
  return t`Backup copies last longer, some of them for several months. Copies of files have no fixed end yet. Encrypted messages and files stay encrypted there.`;
}

export interface FactLine {
  id: string;
  text: string;
}

export interface FactGroup {
  id: string;
  title: string;
  lines: FactLine[];
}

export const serverFactsCopy = {
  title: (): string => t`What Sloga can and can't see`,
  intro: (): string =>
    t`A Protected server takes only end-to-end encrypted text channels and calls.`,

  cantReadTitle: (): string => t`What Sloga can't read`,
  cantRead: (): FactLine[] => [
    {
      id: "messages",
      text: t`Messages, files and file names in text channels`,
    },
    { id: "calls", text: t`The sound and picture of calls` },
  ],

  canSeeTitle: (): string => t`What Sloga can still see`,
  canSee: (): FactGroup[] => [
    {
      id: "server",
      title: t`The server`,
      lines: [
        {
          id: "names",
          text: t`The server's name, icon, banner and description, and the names, topics and settings of its channels and categories`,
        },
        {
          id: "extras",
          text: t`Its roles and permissions, custom emoji, stickers and sounds, and its invite links with who made them`,
        },
        {
          id: "encryption_setup",
          text: t`How each text channel is set up: the seat limit, the device limit, which devices can manage it, and whether new people see earlier messages`,
        },
        {
          id: "reasons",
          text: t`The audit log, and the reasons people type when they remove or ban someone`,
        },
        { id: "reports", text: t`What someone writes in a report to us` },
      ],
    },
    {
      id: "people",
      title: t`People`,
      lines: [
        {
          id: "members",
          text: t`Who owns the server, who is a member and since when, with their roles, nicknames, pronouns, profile pictures and timeouts`,
        },
        {
          id: "seats",
          text: t`Who has a seat in which channel, who had one before, who asked for one, and when`,
        },
        {
          id: "presence",
          text: t`Who is online, their status and what they're playing`,
        },
        {
          id: "devices",
          text: t`Which encryption devices each person has, what those are called, when they were last used, and when they join or leave a channel and who let them in`,
        },
      ],
    },
    {
      id: "messages",
      title: t`Around messages and files`,
      lines: [
        {
          id: "sent",
          text: t`Who sent something, from which of their devices, when, to which channel, how big it was, and how many files it had`,
        },
        {
          id: "files",
          text: t`Who uploaded or downloaded which file, from which device, when, and how big it was`,
        },
        {
          id: "reading",
          text: t`Who is typing, which channel someone has open, and how far they have read`,
        },
        {
          id: "reactions",
          text: t`Reactions and pins, and who added them`,
        },
        {
          id: "deleted",
          text: t`That a message was deleted, and by whom`,
        },
        {
          id: "lookups",
          text: t`Which invite link or custom emoji a message contains, when an app looks it up to show it`,
        },
      ],
    },
    {
      id: "calls",
      title: t`Calls`,
      lines: [
        {
          id: "roster",
          text: t`Who is in a call, since when and from which device, and who was moved`,
        },
        {
          id: "activity",
          text: t`Who is speaking and when, who whispers to whom, who is muted or deafened, and who shares a camera or screen`,
        },
        {
          id: "signals",
          text: t`Who says they're recording, and who played which sound`,
        },
      ],
    },
    {
      id: "app",
      title: t`Your app and account`,
      lines: [
        {
          id: "connection",
          text: t`The connection details every Sloga service sees, such as your IP address`,
        },
        {
          id: "crashes",
          text: t`App crash reports, which carry the address of the page that was open`,
        },
        {
          id: "push",
          text: t`Your notification settings, and that a notification went to your phone or browser, through Apple, Google, the maker of your browser or the push service you chose. Apple and Google can see which channel or server it is about, not what was written.`,
        },
        {
          id: "backup",
          text: t`That you keep an encrypted backup, for which device, how big it is and when it was saved`,
        },
        { id: "payments", text: t`Who paid Sloga, and how much` },
      ],
    },
  ],

  limitsTitle: (): string => t`Good to know`,
  limits: (): FactLine[] => [
    {
      id: "approval",
      text: t`Only the server owner can approve people. If the owner loses access to their account, nobody new can be added.`,
    },
    {
      id: "asking",
      text: t`Someone without a seat can ask for one once every 24 hours in each server. The owner decides.`,
    },
    {
      id: "asked_kept",
      text: t`Our servers keep a record of who asked for a seat in which server and when. It is deleted after 30 days, also if the server is deleted before that.`,
    },
    {
      id: "calls_open",
      text: t`Approval covers text channels. Any member allowed into a voice channel can hear its calls.`,
    },
    {
      id: "invites",
      text: t`Anyone with an invite link can join and hear the voice channels open to members. Links can be passed on. Only the owner can make links, unless they let others. To keep someone out, ban them or delete the link.`,
    },
    {
      id: "copying",
      text: t`Anyone who is approved can copy or screenshot what they read. Removing someone stops them getting new messages and files. What they already opened stays on their devices.`,
    },
    {
      id: "signed",
      text: t`Messages are signed by your device, so someone who receives one could prove you wrote it.`,
    },
    {
      id: "devices",
      text: t`Approving someone approves their devices. A new device on their account is let in without asking you, and can read earlier messages where the channel shows them. You'll see a note in the channel. Compare safety codes to be sure who it is. In a call, check who is listed.`,
    },
    {
      id: "device_access",
      text: t`Anyone who gets into an approved device can read what that device can read, earlier messages too. If the device manages the server, they can also let people in. Remove a lost device from your account at once.`,
    },
    {
      id: "staff_rules",
      text: t`Except for an owner who works here, Sloga staff accounts are kept out by rules on our servers. What stops us reading is the encryption: only approved devices have the keys. A new device on an approved account gets them too, so watch for the note and compare safety codes.`,
    },
    {
      id: "text_apps",
      text: t`Encrypted text channels need the Windows, Linux or Android app. A browser, the Mac app and the iPhone app can't open them yet.`,
    },
    {
      id: "call_apps",
      text: t`Calls need the Windows, Linux, Android or iPhone app. A browser or the Mac app can't join them yet.`,
    },
    {
      id: "call_switch",
      text: t`If we ever have to switch call encryption off in an emergency, nobody can join calls here until it's back on. Calls are never sent unencrypted instead.`,
    },
    { id: "file_size", text: t`Files can be up to 20 MB each.` },
    {
      id: "downloads",
      text: t`The whole server shares one daily download limit, and each person has a part of it. When either is used up, files can't be downloaded until midnight UTC.`,
    },
    {
      id: "missing",
      text: t`Messages here can't be edited, @mentions don't notify, and a message can't be reported to us yet.`,
    },
    {
      id: "backup_room",
      text: t`Your encrypted backup has limited room. As people join or change devices, the oldest messages, including your private messages, may not come back on a new device.`,
    },
    {
      id: "old_versions",
      text: t`An old version of Sloga doesn't know these rules. Text or files put into a voice channel's chat, calendar event text and pictures, captions, and watch-together or drawing content are sent to us before being refused. Versions from before protected channels existed don't recognize the encrypted text channels either, so anything typed or dropped there reaches us the same way. An old version also can't check by itself that a call must be encrypted. Update when you can.`,
    },
    {
      id: "old_versions_kept",
      text: t`Our servers refuse such text without storing it. Such a file is usually deleted within a few hours, unless the same file is in use elsewhere on Sloga. Its name can stay in our server logs for longer.`,
    },
    { id: "backups", text: backupsLastCopy() },
    {
      id: "remembered",
      text: t`This app remembers a Protected server for good, also after you leave it or it is deleted. If a server you know as protected shows up without its shield, or as a copy under the same name, treat it as not protected.`,
    },
    {
      id: "forgotten",
      text: t`In a browser or on iPhone, clearing the app's data also clears its memory that this server is protected, and a browser may clear its storage by itself. The Windows, Linux and Android apps remember once encryption is set up on them for your account, as long as that memory can be opened. Clearing all of an app's data, turning encryption off on it, or moving to a new device loses it too, unless you restore a backup.`,
    },
  ],
};

// ---------------------------------------------------------------------------
// The state of a server
// ---------------------------------------------------------------------------

/** `none`: no seats were ever given. `unknown`: a word this app can't read. */
export type ServerStateKey = ProtectedServerGrantState | "none" | "unknown";

/** The state to say, or null while the server has not answered. */
export function serverStateKey(
  snapshot: Pick<ServerSnapshot, "state" | "unknown_state"> | undefined,
): ServerStateKey | null {
  if (snapshot === undefined) return null;
  if (snapshot.unknown_state) return "unknown";
  return snapshot.state ?? "none";
}

/** For a server Sloga closed; undefined: nothing is known of its messages. */
function closedServerCopy(
  messages: ProtectedServerMessages | undefined,
): string {
  switch (messages) {
    case undefined:
      return t`Sloga closed this server for good. Its text channels and calls have stopped. That can't be undone. Its messages can't be read anymore. Its files are being deleted from our servers. In some cases the law makes us keep them longer. You can leave the server, and its owner can delete it.`;
    case "deleting":
      return t`Sloga closed this server for good. Its text channels and calls have stopped. That can't be undone. Its messages can't be read anymore. They and its files are being deleted from our servers, normally within about two days. In some cases the law makes us keep them longer. You can leave the server, and its owner can delete it.`;
    case "deleted":
      return t`Sloga closed this server for good. Its text channels and calls have stopped. That can't be undone. Its messages were deleted from our servers. Its files are deleted too, normally within about two days, unless the law makes us keep them longer. You can leave the server, and its owner can delete it.`;
    default: {
      const _exhaustive: never = messages;
      return closedServerCopy(undefined);
    }
  }
}

/**
 * What the state means and what people can still do; null while all works.
 * `messages`: the snapshot's own field.
 */
export function serverStateCopy(
  state: ServerStateKey,
  messages?: ProtectedServerMessages,
): { title: string; text: string } | null {
  switch (state) {
    case "active":
      return null;
    case "grace":
      return {
        title: t`Grace period`,
        text: t`There are no new seats, and no new text or voice channels can be made. Everyone who has a seat can go on reading, writing and sharing files, and calls work.`,
      };
    case "frozen":
      return {
        title: t`Frozen`,
        text: t`Messages can be read, but nothing can be sent, and files can't be opened or downloaded. There are no new seats, and no new text or voice channels can be made. Calls still work, and the owner can still take away seats.`,
      };
    case "expired":
      return {
        title: t`Expired`,
        text: t`Messages can be read, but nothing can be sent, and files can't be opened or downloaded. This server's files are being deleted. This can't be undone. There are no new seats, and no new text or voice channels can be made. Calls still work. The owner can still take away seats or delete the server.`,
      };
    case "terminated":
      return {
        title: t`Closed by Sloga`,
        text: closedServerCopy(messages),
      };
    case "ending":
      return {
        title: t`Being deleted`,
        text: t`This server is being deleted. There are no new seats, and no new text or voice channels can be made. If it's still here after a few minutes, its owner has to press Delete again.`,
      };
    case "none":
      return {
        title: t`No seats yet`,
        text: t`This server has no size yet, so nobody can read or write in text channels. Its owner has to choose one.`,
      };
    case "unknown":
      return {
        title: t`State not known`,
        text: t`This version of Sloga doesn't know the state this server is in. Update Sloga. Until then, some things may not work here.`,
      };
    default: {
      const _exhaustive: never = state;
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// The owner's work on many channels
// ---------------------------------------------------------------------------

/** In place of the way to a button that an Android phone never shows. */
export const phoneCantRestoreCopy = (): string =>
  t`This phone can't restore a channel. Use the Sloga app on a computer with Windows or Linux.`;

/**
 * Why a channel was left out, and what to do about it. `phone`: this is a
 * phone that can't restore a channel.
 */
export function leftOutCopy(why: ServerLeftOutReason, phone = false): string {
  if (phone && (why === "needs_recovery" || why === "recovery_pending")) {
    return phoneCantRestoreCopy();
  }
  switch (why) {
    case "not_approved":
      return t`You haven't approved this change, so it wasn't made here. Start the change again to approve it.`;
    case "not_made":
      return t`This change wasn't made here. Start the change again.`;
    case "incomplete":
      return t`This channel was changed, but without these people. Check that they're still in the server and can view this channel, then add them again.`;
    case "needs_repair":
      return t`A device that managed this channel was removed. Repair it first, under "Your devices".`;
    case "needs_recovery":
      return t`This device can't repair this channel. Restore it under "Your devices".`;
    case "not_named":
      return t`This device isn't allowed to manage this channel. Use a device that is, and add this one there under "Your devices".`;
    case "no_place":
      return t`This device hasn't joined this channel yet. Open the channel, wait until its messages show, then try again.`;
    case "not_caught_up":
      return t`This device doesn't know the newest changes of this channel yet. Open the channel, then try again.`;
    case "cant_check":
      return t`This device can't check right now who is in this channel. Open the channel to see what's wrong, then try again.`;
    case "too_many_seats":
      return t`This channel can have at most 100 people with a seat. Unselect someone, then try again.`;
    case "recovery_pending":
      return t`This channel is still being restored. Finish that first, under "Your devices".`;
    case "not_bound":
      return t`This device can't confirm that this channel belongs to this server, so it changed nothing there. If you didn't expect that, don't post anything private in it.`;
    case "still_listed":
      return t`This channel may still include someone who shouldn't read it. Check who has a seat here, and unselect them.`;
    case "moved":
      return t`This channel changed in the meantime. Look at it again, then repeat the change.`;
    case "busy":
      return t`Another change of this channel isn't finished yet. Try again in a moment.`;
    case "refused":
      return t`Sloga's servers refused this change. Refresh, check the seats and try again.`;
    default: {
      const _exhaustive: never = why;
      return t`This device can't check right now who is in this channel. Open the channel to see what's wrong, then try again.`;
    }
  }
}

/**
 * The reason when it is about people, said so that their names can follow.
 * Null where the plain reason names them already, or never names anyone.
 */
function leftOutPeopleCopy(why: ServerLeftOutReason): string | null {
  switch (why) {
    // Their seat ended since the last change; the next one goes without them
    case "refused":
      return t`Sloga's servers refused this change, because these people no longer have a seat in this channel. Make the change again, and it goes on without them:`;
    // Named in what was signed, against what the owner chose: never sent
    case "cant_check":
      return t`These people would have had a seat here although you didn't choose that, so the change wasn't sent. Don't repeat this until you know why:`;
    default:
      return null;
  }
}

/**
 * What stands under a channel that was left out: every line with the people it
 * is about, and why they are named. `readable`: `messagesReadable` of the
 * server; where nobody can read them, nobody is said to.
 */
export function leftOutLines(
  left: ServerLeftOut,
  phone = false,
  readable = true,
): { note: string; userIds: string[] }[] {
  const { userIds = [], stillReading = [] } = left;
  const reason = leftOutCopy(left.why, phone);
  const named = userIds.length > 0 ? leftOutPeopleCopy(left.why) : null;
  const still = {
    note: t`Their seat wasn't taken away, so they can still read this channel:`,
    userIds: stillReading,
  };
  const about = { note: named ?? reason, userIds };
  return stillReading.length === 0 || !readable ? [about] : [about, still];
}

export const batchCopy = {
  title: (kind: ServerBatchKind): string => {
    switch (kind) {
      case "seats":
        return t`Changing who has a seat`;
      case "authority":
        return t`Changing the devices that manage this server`;
      case "genesis":
        return t`Creating a channel`;
      default: {
        const _exhaustive: never = kind;
        return t`Changing who has a seat`;
      }
    }
  },
  progress: (done: number, total: number): string =>
    t`${done} of ${plural(total, { one: "# channel", other: "# channels" })} done`,
  waitingTitle: (): string => t`Still being sent`,
  waitingNote: (): string =>
    t`These changes are approved. Sloga goes on sending them by itself, also after a restart.`,
  leftOutTitle: (): string => t`Couldn't take part`,
  /**
   * Once for all of it: the window was closed without a yes. None of these
   * says "nothing was changed": people whose seat ended may be off the lists.
   */
  declinedAll: (): string =>
    t`You haven't approved this change, so it wasn't made. Start the change again to approve it.`,
  /** Above the names of these channels. */
  declinedSome: (): string =>
    t`You haven't approved the change for these channels, so it wasn't made there. Start the change again to approve it.`,
  /** It ended before the owner was asked, or for another reason than a no. */
  notMadeAll: (): string => t`This change wasn't made. Start the change again.`,
  /** Above the names of these channels. */
  notMadeSome: (): string =>
    t`This change wasn't made in these channels. Start the change again.`,
  releasedOnly: (): string =>
    t`Only people whose seat had ended were taken off.`,
  tryAgain: (): string => t`Try again`,
  hide: (): string => t`Hide this`,
  asking: (): string =>
    t`Getting the channels ready. A Sloga window then asks you to confirm. Read it before you say yes.`,
  sending: (): string => t`Sending…`,
  nothingChanged: (): string => t`Nothing had to be changed.`,
};

/**
 * Text for a step of the owner's work that failed as a whole; null when the
 * person cancelled it. `changed`: what is different all the same.
 */
export function serverFailureCopy(
  err: unknown,
  changed: BatchOutcome["changed"] = "nothing",
): string | null {
  const native = nativeErrorIn(err);
  if (native?.type === "invalid_argument" && native.field === "changes") {
    switch (changed) {
      case "some":
        return t`Too many changes at once, so only some of them were made. Choose fewer people or channels for the rest.`;
      case "released":
        return t`Too many changes at once, so your changes weren't made. Choose fewer people or channels.`;
      case "nothing":
        return t`Too many changes at once, so nothing was changed. Choose fewer people or channels.`;
      default: {
        const _exhaustive: never = changed;
        return null;
      }
    }
  }
  if (
    changedInWindow(err) ||
    (native?.type === "invalid_argument" && native.field === "server_state")
  ) {
    switch (changed) {
      case "some":
        return t`Something changed in the meantime, so only some of the changes were made. Try again for the rest.`;
      case "released":
        return t`Something changed in the meantime, so your changes weren't made. Try again.`;
      case "nothing":
        return changedInWindowCopy();
      default: {
        const _exhaustive: never = changed;
        return null;
      }
    }
  }
  const reason = clientReason(err);
  switch (reason) {
    case "not_offered":
      return t`This device can't manage this server right now. Use the Windows, Linux or Android app, signed in as the owner, with encryption turned on.`;
    case "batch_running":
      return t`Another change of this server is still running. Wait until it's done, then try again.`;
    case "reason_required":
      return t`Add a reason to continue.`;
    case "create_waiting":
      return t`A new channel is still being created. Wait until that's done, then try again.`;
    case "server_not_known":
      return t`This device doesn't know enough about this server yet. Wait a moment, then try again.`;
    case "server_conflict":
      return t`Sloga's servers and this device don't agree about this server, so nothing was changed. Don't post anything private here until you know why.`;
    case "not_caught_up":
      return t`This device isn't up to date with every text channel here yet. Open the channels, wait until their messages show, then try again.`;
    default:
      break;
  }
  return errorUiCopy(protectedNoticeForError(err, { op: "owner" }), {
    failure: err,
    sharedPool: true,
  });
}

/** What the page says when a piece of work is over, beside the channels. */
export function outcomeCopy(
  out: Pick<BatchOutcome, "stopped" | "changed" | "progress">,
): { failure: string | null; note: string | null } {
  const failure =
    out.stopped === null ? null : serverFailureCopy(out.stopped, out.changed);
  if (failure !== null) return { failure, note: null };
  if (out.changed === "released") {
    return { failure, note: batchCopy.releasedOnly() };
  }
  const none = out.stopped === null && out.progress.total === 0;
  return { failure, note: none ? batchCopy.nothingChanged() : null };
}

function clientReason(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as { source?: unknown; reason?: unknown };
  return e.source === "client" && typeof e.reason === "string"
    ? e.reason
    : null;
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export const serverPageCopy = {
  title: (): string => t`Protected server`,
  loading: (): string => t`Asking Sloga's servers about this server…`,
  notRead: (): string =>
    t`Sloga's servers didn't answer, so this may be out of date.`,
  tryAgain: (): string => t`Try again`,
  refresh: (): string => t`Refresh`,
  notManageable: (): string =>
    t`This device can't manage this server. Use the Windows, Linux or Android app with encryption turned on.`,
  cancel: (): string => t`Cancel`,
  serverWord: (): string =>
    t`Names, seat numbers and requests come from Sloga's servers. The Sloga window shows ids. Compare safety codes to know who someone is.`,
};

const NAMES_MAX = 5;

export const peopleCopy = {
  title: (): string => t`People and seats`,
  intro: (): string =>
    t`A person with a seat can read and write in the channels selected for them. One seat is enough for all channels.`,
  loading: (): string => t`Loading people…`,
  loadFailed: (): string =>
    t`The people of this server couldn't be loaded completely, so someone may be missing here.`,
  noChannels: (): string =>
    t`This server has no text channels yet. Create one, then give people seats.`,
  used: (used: number, cap: number): string => t`Seats used: ${used} of ${cap}`,
  usedUnknown: (): string => t`The number of seats isn't known right now.`,
  cooling: (): string =>
    t`A seat that was given up or taken away counts for 14 days more if one of that person's devices was already let in. If not, it's free at once.`,
  search: (): string => t`Search people`,
  noResults: (): string => t`Nobody found.`,
  more: (): string => t`Not everyone is shown. Search for a name to find them.`,
  askedTitle: (): string => t`Asked for a seat`,
  askedNote: (): string =>
    t`Each person can ask once every 24 hours. A request leaves this list after 30 days.`,
  askedAt: (when: string): string => t`Asked on ${when}`,
  askedMore: (): string => t`Show more requests`,
  seatedTitle: (): string => t`People with a seat`,
  othersTitle: (): string => t`Other members`,
  unknownPerson: (): string => t`Unknown user`,
  unknownChannel: (): string => t`A channel this device can't show`,
  you: (): string => t`You, the owner`,
  ownerSeats: (): string => t`The owner has a seat in every channel.`,
  channelCount: (n: number): string =>
    n === 0
      ? t`No seat`
      : plural(n, { one: "Seat in # channel", other: "Seat in # channels" }),
  /** Under a name: the server's own name for them, never in its place. */
  nickname: (nickname: string): string => {
    const name = isolated(nickname);
    return t`Called ${name} in this server`;
  },
  codes: (state: "compared" | "not_compared" | "unknown"): string => {
    switch (state) {
      case "compared":
        return t`Safety codes: compared`;
      case "not_compared":
        return t`Safety codes: not compared`;
      case "unknown":
        return t`Safety codes: not known here`;
      default: {
        const _exhaustive: never = state;
        return t`Safety codes: not compared`;
      }
    }
  },
  /** Once above the list of people. */
  codesFirst: (): string =>
    t`Compare safety codes with someone before you give them a seat. Sloga can only show here that you did once a device of theirs has joined a channel.`,
  /** With one person's details, where it is not known. */
  codesUnknown: (): string =>
    t`Not known here whether you compared safety codes. Do that before you give a seat. Sloga can only show it here once a device of theirs has joined a channel.`,
  /** On the page with the codes, when there is nobody's to compare. */
  noCode: (): string =>
    t`This device doesn't know a device of theirs yet, so there is no code to compare. Send each other an encrypted message first, then open this again.`,
  /** Their name and @username, for a list of names. */
  named: (displayName: string, username: string): string => {
    const name = isolated(displayName);
    return t`${name} (@${username})`;
  },
  id: (id: string): string => t`ID: ${id}`,
  copyId: (whose: string): string => {
    const name = isolated(whose);
    return t`Copy the ID of ${name}`;
  },
  idCopied: (): string => t`ID copied`,
  coolingUntil: (when: string): string =>
    t`Their old seat counts until ${when}`,
  changed: (): string => t`Changed, not approved yet`,
  allChannels: (): string => t`Select all channels`,
  noChannel: (): string => t`Unselect all channels`,
  /** Beside a channel whose list this device has not checked. */
  notChecked: (): string =>
    t`From Sloga's servers. This device hasn't checked it yet.`,
  serverOnly: (): string =>
    t`Sloga's servers say they have a seat here. What this device checked doesn't show them there.`,
  leaving: (): string =>
    t`Sloga's servers say their seat here is gone. This channel isn't updated for that yet.`,
  cantView: (): string =>
    t`They can't view this channel. Give them access to it first.`,
  isBot: (): string => t`Bots can't have a seat.`,
  isStaff: (): string => t`Sloga staff accounts can't be given a seat.`,
  notMember: (): string => t`They aren't in this server anymore.`,
  addsPaused: (): string =>
    t`There are no new seats in this server right now. You can still take away seats.`,
  changesTitle: (): string => t`Your changes`,
  /**
   * What the changes do in all, as the Sloga window counts it: each person
   * once, and the channels apart from them, for not everyone gets them all.
   */
  totals: (channels: number, adds: number, removes = 0): string => {
    const one = channels === 1;
    const lines: string[] = [];
    if (adds > 0) {
      lines.push(
        one
          ? plural(adds, {
              one: "# person gets access in 1 channel.",
              other: "# people get access in 1 channel.",
            })
          : plural(adds, {
              one: "# person gets access.",
              other: "# people get access.",
            }),
      );
    }
    if (removes > 0) {
      lines.push(
        one
          ? plural(removes, {
              one: "# person loses access in 1 channel.",
              other: "# people lose access in 1 channel.",
            })
          : plural(removes, {
              one: "# person loses access.",
              other: "# people lose access.",
            }),
      );
    }
    if (!one) lines.push(t`Channels changed: ${channels}.`);
    return lines.join(" ");
  },
  /** People in one line; the ones after the fifth are only counted. */
  names: (people: readonly string[]): string => {
    const names = people.slice(0, NAMES_MAX).join(", ");
    const more = people.length - NAMES_MAX;
    return more > 0
      ? plural(more, {
          one: `${names} and # more`,
          other: `${names} and # more`,
        })
      : names;
  },
  addedNames: (names: string): string => t`Access for: ${names}`,
  removedNames: (names: string): string => t`Access ends for: ${names}`,
  /** Leads to the reason and the approval under the list. */
  toApproval: (): string => t`Continue`,
  addWarning: (): string =>
    t`People you add can read everything new in those channels, and earlier messages where the channel shows them.`,
  addNotCompared: (names: string): string =>
    t`Safety codes not compared, or not known here: ${names}. Compare them first to be sure who someone is.`,
  compare: (): string => t`Compare safety codes`,
  tooMany: (missing: number): string =>
    plural(missing, {
      one: "There is # seat too few for this. Unselect someone, or refresh if a seat became free.",
      other:
        "There are # seats too few for this. Unselect people, or refresh if seats became free.",
    }),
  reasonLabel: (): string => t`Reason for taking away seats`,
  reasonHint: (): string =>
    t`Needed, and kept in the audit log for 45 days. Sloga can read it.`,
  approve: (): string => t`Review and approve`,
  approveNote: (): string =>
    t`A Sloga window opens with the people and channels. None of your changes is made before you say yes there.`,
  discard: (): string => t`Discard changes`,
  kick: (): string => t`Remove from the server`,
  kickTitle: (): string => t`Remove this person from the server?`,
  kickSeats: (): string => t`They also lose their seat in these channels:`,
  kickNoSeats: (): string => t`They have no seat in a text channel.`,
  kickNote: (): string =>
    t`What they already opened stays on their devices. They can come back with an invite link unless you ban them.`,
  /** Everyone is asked for one, also about someone without a seat. */
  kickReason: (): string => t`Reason for removing them`,
  kicking: (): string => t`Removing…`,
  kickFailed: (): string =>
    t`They couldn't be removed from the server. Refresh to see whether they're still in it, then try again.`,
  /** Only when no list this device holds names them any more. */
  kicked: (displayName: string): string => {
    const name = isolated(displayName);
    return t`${name} was removed from the server and taken off its channels. Sloga's servers stop sending them new messages and files.`;
  },
  /** Else; the channels follow by name. */
  kickedStill: (displayName: string): string => {
    const name = isolated(displayName);
    return t`${name} was removed from the server. As far as this device knows, these channels aren't updated for that yet:`;
  },
  owedTitle: (): string => t`Not taken off every channel yet`,
  owedNote: (): string =>
    t`These people were removed, but the channels under each name still have to be updated.`,
  owedRunning: (): string => t`Updating the channels…`,
  /** Out of the server or without a seat, and no word of it by the servers. */
  askTitle: (): string => t`Still on the list of a channel`,
  askNote: (): string =>
    t`These people were removed from this server, or Sloga's servers show no seat for them in the channels under each name. They stay there until you approve a change that takes them off. If you didn't expect this, ask them before you take them off.`,
  askTakeOff: (): string => t`Take them off`,
};

/** Someone in a sentence; null when no name of theirs is known. */
export function namedAccount(
  labels: ReturnType<typeof shownLabels>,
): string | null {
  const { name, username } = labels;
  if (name === null || username === null) {
    return name === null ? null : isolated(name);
  }
  return peopleCopy.named(name, username);
}

export const devicesCopy = {
  acceptTitle: (): string => t`A device of yours that this one doesn't know`,
  acceptWhy: (): string =>
    t`Channels here were approved from another device on your account. This device can't use them until you accept that device.`,
  acceptCompare: (): string =>
    t`Don't accept a device you didn't add: remove it from your account. Otherwise compare the safety codes on both devices first. The Sloga window shows the device's id. The ids of your devices are below.`,
  acceptUnchecked: (): string =>
    t`Sloga's servers can't read these channels right now, so nothing was compared there:`,
  accept: (): string => t`Accept my other device`,
  title: (): string => t`Your devices`,
  intro: (): string =>
    t`Only these devices can give and take away seats and create text channels here.`,
  loading: (): string => t`Loading your devices…`,
  loadFailed: (): string =>
    t`Your devices couldn't be loaded, so nothing can be changed here.`,
  source: (): string =>
    t`This list comes from Sloga's servers. The Sloga window shows ids. Compare them with the ones each device shows here.`,
  thisDevice: (): string => t`This device`,
  unread: (): string =>
    t`These channels haven't been read yet, so it isn't known which devices manage them:`,
  unnamed: (): string => t`Unnamed device`,
  removed: (): string => t`Removed from your account`,
  everywhere: (): string => t`Manages every channel`,
  nowhere: (): string => t`Doesn't manage this server`,
  missingIn: (): string => t`Doesn't manage these channels yet:`,
  onlyOne: (): string =>
    t`Only one device can manage this server. If you lose it, nobody new can be added until you restore each channel. Add a second device.`,
  tooMany: (max: number): string => t`At most ${max} devices can manage it.`,
  repairTitle: (): string => t`These channels need a repair`,
  repairWhy: (): string =>
    t`A device that managed them was taken off the devices that manage this server. Until you repair them, messages there can be paused.`,
  repair: (): string => t`Repair`,
  change: (): string => t`Change devices`,
  reviewDevices: (): string => t`Devices that can manage this server`,
  reviewDevicesNote: (): string =>
    t`Unselect every device you don't recognize, and remove it from your account too.`,
  reviewPeople: (): string => t`People who can read afterward`,
  reviewPeopleNote: (): string =>
    t`Unselect anyone you don't recognize. Someone with a stolen device could have added them.`,
  reviewUnread: (): string =>
    t`This device couldn't read who is in these channels, so someone may be missing here:`,
  approve: (): string => t`Review and approve`,
  approveNote: (): string =>
    t`A Sloga window opens with every device and person. None of your changes is made before you say yes there.`,
  lost: (): string =>
    t`Lost or stolen device: remove it from your account now, then repair here.`,
  old: (): string =>
    t`Old device you still have: unselect it here first. Remove it from your account when every channel is done.`,
  remove: (): string => t`Remove from my account`,
  recoverTitle: (): string => t`These channels have to be restored`,
  recoverWhy: (): string =>
    t`This device can't repair them, because it wasn't allowed to manage them.`,
  recoverRegistered: (): string =>
    t`Another device of yours still manages this channel. Repair it from there. If you lost that device, remove it from your account. The button to restore the channel then appears here.`,
  meanwhile: (): string =>
    t`Until then you can remove anyone you don't recognize from the server. Sloga's servers stop sending them new messages and files, even without a repair.`,
};

export const sizeCopy = {
  title: (): string => t`Size and storage`,
  seats: (used: number, cap: number): string => t`${used} of ${cap} seats used`,
  devices: (n: number): string =>
    plural(n, {
      one: "Up to # device per person",
      other: "Up to # devices per person",
    }),
  pool: (used: string, total: string): string =>
    t`Files: ${used} of ${total} used. All channels of this server share this storage.`,
  own: (used: string, total: string): string =>
    t`Your files: ${used} of the ${total} you can use in this server.`,
  unknown: (): string =>
    t`How much file storage is used isn't known right now.`,
  noSeat: (): string =>
    t`You need a seat in a text channel to see how much file storage you use.`,
  downloads: (): string =>
    t`Downloads: the whole server shares one daily limit, and each person has a part of it. Both start again at midnight UTC.`,
  choose: (): string => t`Choose the size of this server`,
  /** `devices` 0 is no limit. */
  option: (seats: number, devices: number): string =>
    devices === 0
      ? plural(seats, { one: "# seat", other: "# seats" })
      : t`${plural(seats, { one: "# seat", other: "# seats" })}, up to ${plural(devices, { one: "# device", other: "# devices" })} per person`,
  deviceNote: (): string =>
    t`The number of devices per person can't be changed later.`,
  setting: (): string => t`Setting the size…`,
};

/** Leaving a Protected server. */
export const leaveCopy = {
  seat: (): string =>
    t`If you have a seat in its text channels, you give it up. If you come back, the owner has to give you a new one before you can read them again.`,
  device: (): string =>
    t`What you already opened can stay on this device. It also goes on remembering that this server is protected.`,
};

export const deleteCopy = {
  title: (): string => t`Delete this server`,
  what: (): string =>
    t`This deletes the server for everyone: all channels, messages and files, roles, invite links, bans, the audit log, and who had a seat. Calls end. Its emoji, stickers and sounds can't be used anymore, but their files can stay on our servers. Our record of who asked for a seat, and when, is deleted after 30 days.`,
  final: (): string =>
    t`It can't be undone, by you or by us. What people already opened or saved stays on their devices.`,
  halfway: (): string =>
    t`Deleting can stop halfway, for example when the connection drops. If the server is still in your list after a few minutes, press Delete again. It goes on where it stopped.`,
  /** Over the field: its server's name has to be typed. */
  typeName: (serverName: string): string => {
    const name = isolated(serverName);
    return t`Type the server's name to delete it: ${name}`;
  },
  dialogTitle: (serverName: string): string => {
    const name = isolated(serverName);
    return t`Delete ${name}?`;
  },
  button: (): string => t`Delete server`,
  again: (): string => t`Delete again`,
};
