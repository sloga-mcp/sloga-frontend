// Spec for what a person sees around a Protected server, run with Node's
// built-in runner from packages/client:
//   node --conditions=browser --test src/interface/navigation/channels/protectedServerScreens.scan.test.ts
//
// The screens import Solid and the UI kit, so Node cannot load them; their
// decisions are in `protectedServerNotice.ts` and tested there. This checks
// the wiring: that each screen asks the logic, shows the words, and that a
// server that isn't Protected gets none of it. Each rule names a control.
//
// Point `PROTECTED_SCREENS_ROOT` at another copy of packages/client (a
// known-bad control) to check that instead; it must fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root =
  process.env.PROTECTED_SCREENS_ROOT ||
  fileURLToPath(new URL("../../../../", import.meta.url));

/** A file on one line, without comments. */
function read(path: string): string {
  return readFileSync(join(root, path), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");
}

const SHIELD = read(
  "src/interface/navigation/channels/ProtectedServerShield.tsx",
);
const SIDEBAR = read("src/interface/navigation/channels/ServerSidebar.tsx");
const COLUMN = read("src/interface/navigation/channels/common.tsx");
const HEADER = read("src/interface/channels/ChannelHeader.tsx");
const PILL = read("src/interface/channels/ProtectedChannelPill.tsx");
const CHANNEL = read("src/interface/channels/text/TextChannel.tsx");
const VOICE = read("src/interface/channels/text/VoiceWithoutChat.tsx");
const COMPOSER = read("src/interface/channels/text/Composition.tsx");
const PREVIEW = read(
  "components/ui/components/features/voice/callCard/VoiceCallCardPreview.tsx",
);
const HAPPENING = read("src/interface/home/HappeningNow.tsx");
const EVENTS = read("src/interface/ServerEvents.tsx");
const LANDING = read("components/auth/src/flows/InviteLanding.tsx");
const DIALOG = read("components/modal/modals/Invite.tsx");
const CARD = read(
  "components/ui/components/features/messaging/elements/Invite.tsx",
);
const NOTE = read(
  "components/ui/components/features/protected/ProtectedServerInviteNote.tsx",
);
const DRAFT = read("components/app/interface/channels/text/DraftMessage.tsx");
const DRAFT_MENU = read("components/app/menus/DraftMessageContextMenu.tsx");
const FILES = read(
  "components/app/interface/channels/text/ProtectedAttachment.tsx",
);
const PAGE = read("components/app/interface/settings/user/Encryption.tsx");

const count = (s: string, part: string) => s.split(part).length - 1;

/** `part` stands in `s`, once. */
function once(s: string, part: string): number {
  assert.equal(count(s, part), 1, part);
  return s.indexOf(part);
}

function body(s: string, start: string): string {
  const from = once(s, start);
  const after = from + start.length;
  const next = s
    .slice(after)
    .search(
      / (?:export )?(?:async )?function [A-Z]| const \w+ = (?:css|styled)\(/,
    );
  return next < 0 ? s.slice(from) : s.slice(from, after + next);
}

test("the shield is in the server's header, the note right under it", () => {
  // Control: put the note after the channel list
  const info = body(SIDEBAR, "function ServerInfo(");
  once(info, "<ProtectedServerShield server={props.server} />");
  assert.match(
    SIDEBAR,
    /<\/Header> <\/Match> <\/Switch> <ProtectedServerSeatNote server=\{props\.server\} \/> <div ref=\{channelScrollTarget\}/,
  );
});

test("no calendar button in a Protected server", () => {
  // Control: ask only whether the person is a guest
  const info = body(SIDEBAR, "function ServerInfo(");
  const show = once(
    info,
    "<Show when={!isGuestUser(client().user) && !props.server.protectedMode}> <IconButton",
  );
  const calendar = once(info, "<Symbol>calendar_month</Symbol>");
  assert.ok(show < calendar);
  assert.doesNotMatch(info.slice(show, calendar), /<\/Show>/);
});

test("no shield without one from the logic, and never a state made up here", () => {
  // Control: show the button without the Show
  const button = body(SHIELD, "export function ProtectedServerShield(");
  once(button, "<Show when={view.shield() !== null}> <button");
  // While it isn't known the state is "checking", never green
  assert.equal(count(SHIELD, 'view.shield()?.state ?? "checking"'), 2);
  assert.doesNotMatch(SHIELD, /["'](?:protected|verified_user)["']/);
  assert.ok(
    SHIELD.includes(
      'props.view.shield() === null ? "list_checking" : reason()',
    ),
  );
});

test("the shield's button and panel have names and can be left by keyboard", () => {
  // Control: drop the button's aria-label
  const button = body(SHIELD, "export function ProtectedServerShield(");
  once(
    button,
    "aria-label={shieldPanelCopy.button(serverShieldLabel(state()))}",
  );
  once(button, "aria-expanded={open()}");
  const panel = body(SHIELD, "function ShieldPanel(");
  once(panel, 'role="dialog"');
  once(panel, "<span>{serverShieldLabel(state())}</span>");
  once(panel, "<PanelText>{words().what}</PanelText>");
  assert.match(panel, /event\.key !== "Escape"/);
  // Also once Tab has left the panel; a dialog over it closes first
  once(panel, 'ctx.doc.addEventListener("keydown", onKeyDown, true)');
  once(panel, 'ctx.doc.removeEventListener("keydown", onKeyDown, true)');
  once(panel, 'if (target?.closest?.("[data-scrim]")) return;');
  once(panel, "props.onClose(inside || panel()?.contains(target) === true);");
  for (const tag of SHIELD.match(/<button [^]*?>/g) ?? []) {
    assert.match(tag, /type="button"/);
  }
  assert.doesNotMatch(SHIELD, /styled\((?!")/);
  assert.doesNotMatch(SHIELD, /use:floating/);
});

test("on a phone the list fits beside the servers and the label is an icon", () => {
  // Controls: drop `minWidth: 0`; hide the text with `display: "none"`
  const phone = (source: string, head: string) => {
    const own = source.slice(source.indexOf(head));
    const from = own.indexOf("_phone: {");
    return own.slice(from, own.indexOf("}", from)).replace(/\s+/g, " ");
  };
  const list = phone(COLUMN, "export const SidebarBase");
  assert.match(list, /flexGrow: 1, flexShrink: 1, minWidth: 0,/);
  // Still there for a screen reader: it is the button's name
  assert.match(phone(PILL, "const pillTextClass"), /srOnly: true/);
  assert.match(phone(PILL, "const pillIconClass"), /display: "inline-flex"/);
  once(PILL, "<span class={pillTextClass}>{stateLabel()}</span>");
  assert.match(PILL, /ownerLineFits\(cause\(\)\) \? pillOwnerPin\(/);
});

test("trying again always gives the button back", () => {
  // Control: await the list alone
  const panel = body(SHIELD, "function ShieldPanel(");
  once(
    panel,
    "await Promise.race([props.view.retryProtectedServerList(), wait]);",
  );
  once(panel, "finally { if (live) setBusy(false); }");
});

test("a seat is asked for by a press only, and ids stay out of the log", () => {
  // Control: call ask() when the note is shown
  assert.equal(count(SHIELD, "requestSeat()"), 1);
  assert.equal(count(SHIELD, "ask()"), 2 + count(SHIELD, "seatCopy.ask()"));
  once(SHIELD, "onClick={() => void ask()}");
  for (const line of SHIELD.match(/console\.\w+\([^;]*\);/g) ?? []) {
    assert.match(line, /^console\.warn\("[^"]+"\);$/, line);
  }
});

test("a remembered request is read and written with the day this person joined", () => {
  // Control: leave the join date out of either call
  once(
    SHIELD,
    "readSeatAsked( seatAskStorage(), me, props.server.id, joinedAtMs(props.server), )",
  );
  once(
    SHIELD,
    "writeSeatAsked(seatAskStorage(), me, server.id, asked, { nowMs: Date.now(), joinedAtMs: joinedAtMs(server), })",
  );
  once(SHIELD, "server.member?.joinedAt?.getTime();");
  once(SHIELD, "remember(seatAskSent(Date.now()));");
  once(SHIELD, "remember(why.asked);");
});

test("channels are named, never by their ids", () => {
  // Control: fall back to the id
  assert.equal(
    count(
      SHIELD,
      "client().channels.get(id)?.name || seatCopy.unnamedChannel()",
    ),
    2,
  );
  assert.doesNotMatch(SHIELD, />\s*\{id\}|\?\? id\b|\|\| id\b/);
});

test("every join button waits until the servers are known", () => {
  // Control: take joinWaits() off the video button
  assert.equal(
    count(
      HEADER,
      "isDisabled={!!voice.joinBlocked(props.channel) || joinWaits()}",
    ),
    2,
  );
  assert.equal(count(HEADER, "voice.connect("), 2);
  once(
    HEADER,
    "const joinWaits = () => voice.joinWaitsForServers(props.channel);",
  );
  once(HEADER, "(joinWaits() ? voiceCopy.joinWaits() : label)");

  once(
    PREVIEW,
    "const blocked = () => !!voice.joinBlocked(props.channel) || waits();",
  );
  once(PREVIEW, "waits() ? voiceCopy.joinWaits() : subtext()");
  once(HAPPENING, "!voice?.joinWaitsForServers(channel)");
  once(EVENTS, "if (!channel || joinWaits()) return;");
  once(EVENTS, "isDisabled={joinWaits()}");
});

test("a voice channel without chat has one line, no list and no message box", () => {
  // Control: move <MessageComposition out of the Show
  const from = once(
    CHANNEL,
    "<Show when={!withoutChat()} fallback={<VoiceWithoutChat channel={props.channel} />} >",
  );
  // Nothing of the chat before it, and all of it before its end
  for (const part of [
    "<Messages ",
    "<ScheduledMessagesBar ",
    "<MessageComposition ",
  ]) {
    assert.ok(once(CHANNEL, part) > from, part);
  }
  const box = CHANNEL.indexOf("<MessageComposition ");
  assert.match(
    CHANNEL.slice(box),
    /^<MessageComposition channel=\{props\.channel\} onMessageSend=\{\(\) => jumpToBottomRef\?\.\(\)\} \/> <\/Show>/,
  );
  const inside = CHANNEL.slice(from, box);
  assert.equal(
    count(inside, "<Show "),
    count(inside, "</Show>") + 1,
    "the box is in that Show",
  );
  once(VOICE, "{voiceCopy.noChat()}");
  assert.doesNotMatch(VOICE, /MessageComposition|<button/);
});

test("nor a way to search, pin or start a thread there", () => {
  // Control: drop withoutChat() from the search
  assert.equal(count(HEADER, "!withoutChat() &&"), 3);
  once(HEADER, "!guest() && !withoutChat() && searchValue() !== null");
  once(CHANNEL, "guest() || withoutChat() ? GUEST_SIDEBAR_STATE");
});

test("the message box says why before anyone types", () => {
  // Control: leave plainServerBlock() out of the editor's switch
  once(COMPOSER, "client().plainWriteRefusal(props.channel.id)");
  once(COMPOSER, "if (plainServerBlock()) { return false; }");
  const plain = once(COMPOSER, "return plainBlockCopy(plain,");
  const only = COMPOSER.indexOf("const block = encryptedOnlyBlock();", plain);
  assert.ok(only > plain, "asked before the Encrypted-only words");
  once(COMPOSER, 'plainServerBlock() === "checking_failed"');
});

test("the box of a channel whose server wasn't asked about waits, by the channel", () => {
  // Control: pass `false` for it
  once(
    COMPOSER,
    "plainRefusal( client().plainWriteRefusal(props.channel.id), serverUnasked(), )",
  );
  once(COMPOSER, "e2ee?.protectedChannelUnasked(props.channel.id) === true;");
  assert.equal(count(COMPOSER, "protectedServerUnasked("), 0);
});

test("the message box and the pill give the same reason", () => {
  // Control: leave causeWithHold() out of the message box
  const input =
    "seatListError: PART.view?.seatListError, signerRemoved: PART.view?.signerRemoved,";
  once(COMPOSER, input.replaceAll("PART", "shield"));
  once(PILL, input.replaceAll("PART", "s"));
  once(COMPOSER, "causeWithHold(protectedCause(), ownerHold())");
  once(PILL, "causeWithHold(shieldCause(), ownerConfirm()?.hold)");
  once(COMPOSER, 'if (protectedCause() !== "owner_unknown" || !serverId)');
  once(COMPOSER, "e2ee?.protectedServerOwnerConfirm(serverId)?.hold ?? null");
});

test("a refused message closes the box, and the server's state says why", () => {
  // Control: leave noteProtTankRefusal() or the state out
  once(COMPOSER, "noteProtTankRefusal(client(), channel.id, error);");
  once(
    COMPOSER,
    "channelFailureCopy( cause, ui, channel.inPinnedServer, serverStateKey(snapshot), snapshot?.messages, )",
  );
  once(
    COMPOSER,
    'serverSnapshotsOf(client())?.reader.snapshotOf(channel.serverId ?? "");',
  );
});

test("what became of a closed server's messages is passed on in every place", () => {
  // Control: leave `messages` out in any of them
  once(
    COMPOSER,
    "const messages = serverSnapshot(props.channel)?.messages; return channelCauseCopy(note, null, false, messages)?.[0] ?? null;",
  );
  once(
    PILL,
    'signerWatch()?.stays === true && !ownerUser(), serverSnapshotsOf(client())?.reader.snapshotOf( props.channel.serverId ?? "", )?.messages, );',
  );
  once(
    SHIELD,
    "messages: serverSnapshotsOf(client())?.reader.snapshotOf( props.server.id, )?.messages,",
  );
  once(PAGE, "messages: snapshots()?.snapshotOf(props.server.id)?.messages,");
});

test("a full storage is named as the server's in a Protected server", () => {
  // Control: leave the second argument out in the menu
  const pool = "{ sharedPool: props.channel.inPinnedServer, }";
  once(COMPOSER, `attachRefusalCopy(decision, ${pool})`);
  once(COMPOSER, "channelFailureCopy( cause, ui, channel.inPinnedServer,");
  once(DRAFT_MENU, `attachRefusalCopy(decision, ${pool})`);
  once(
    DRAFT,
    "noticeCopy( kind(), props.draft.protectedNoticeMax ?? null, null, null, { sharedPool: props.channel.inPinnedServer, ownerUser: ownerUser(), }, )",
  );
  // The owner's own words only for the owner of this very server
  once(
    DRAFT,
    "return self !== undefined && props.channel.server?.ownerId === self;",
  );
  once(FILES, "sharedPool: client().isInPinnedServer(props.channelId),");
  // Every notice of a file goes through the one that knows the server
  assert.equal(count(FILES, "noticeCopy("), 1);
  assert.equal(count(FILES, "fileNotice("), 3);
  assert.equal(
    count(PILL, "channelFailureCopy(error, answer, sharedPool())"),
    2,
  );
});

test("channels that aren't this server's are named in the panel, without a link", () => {
  // Control: leave them among the linked ones
  const panel = body(SHIELD, "function ShieldPanel(");
  once(panel, "const hidden = () => props.server.mislabelledChannels;");
  once(panel, ".filter((id) => !out.has(id))");
  once(panel, "<Show when={hidden().length > 0}>");
  const from = panel.indexOf("<For each={hidden()}>");
  const list = panel.slice(from, panel.indexOf("</For>", from));
  once(list, "!!channel.serverId");
  assert.doesNotMatch(list, /href/);
});

test("the message box of an encrypted channel gives the pill's reason", () => {
  // Control: say the general notice alone
  once(COMPOSER, "const said = protectedCauseText() ?? notice;");
  once(COMPOSER, "seatListError: shield.view?.seatListError,");
});

test("the pill: words and one way on for every cause", () => {
  // Control: drop <Match when={causeOffer() === "confirm_owner"}>
  once(
    PILL,
    "channelCauseOffer(cause(), { isOwner: ownerUser(), capable: full() })",
  );
  once(PILL, "{panelCopy.status(stateLabel())}");
  once(PILL, '<Match when={causeOffer() === "confirm_owner"}>');
  once(PILL, "onClick={() => retryCause()}");
});

test("an owner's device is accepted by a press only, and compare leads to the code", () => {
  // Control: call confirmOwner() from the effect
  assert.equal(count(PILL, "confirmProtectedServerOwner(serverId)"), 1);
  assert.equal(count(PILL, "confirmOwner()"), 2);
  once(PILL, "async function confirmOwner()");
  // The button is there only while the logic allows it; else the reason is
  once(
    PILL,
    '<Show when={ownerConfirm()?.hold === null}> <PanelAction type="button" disabled={busyOp() !== null} onClick={() => void confirmOwner()} >',
  );
  once(PILL, "ownerConfirmHoldCopy(hold())");
  once(PILL, "ownerConfirmCopy.unchecked(names())");
  assert.match(
    PILL,
    /if \(answer\.kind === "compare_first"\) \{ setConfirmed\([^;]*comparing\(\) \}\); openOwnerCode\(answer\.userId\); \}/,
  );
  once(
    PILL,
    'openModal({ type: "e2ee_verify", peerUserId, context: "server" })',
  );
});

test("every invite says it, only for a Protected server, before the join", () => {
  // Control: leave the note out of the dialog
  once(
    LANDING,
    "<Show when={server().serverProtected}> <ProtectedServerInviteNote ownerStaff={server().serverOwnerStaff} />",
  );
  once(
    DIALOG,
    "<Show when={(props.invite as ServerPublicInvite).serverProtected}",
  );
  once(DIALOG, "<ProtectedServerInviteNote");
  const note = once(CARD, "<Show when={info().protection}>");
  assert.ok(note < once(CARD, "<Show when={showButton(info().joined)}>"));
  // What joining gives and who the owner works for are never left out
  once(NOTE, "<span>{inviteCopy.gives()}</span>");
  // An invite is only drawn once it was read: no answer in it is one to say
  once(NOTE, 'ownerStaffLine(props.ownerStaff ?? "not_told")');
  // The server's word gets no icon that means "checked"
  assert.doesNotMatch(NOTE, /verified_user/);
});

test("the encryption page has the card only with such a server or a failure", () => {
  // Control: show it always
  once(PAGE, "<Show when={problem() || servers().length > 0}>");
  once(PAGE, 'return now === "needs_servers" ? undefined : now;');
  once(PAGE, 'shield === null ? "list_checking" : shield.reason');
  assert.doesNotMatch(PAGE, /props\.server\.id\}/);
});
