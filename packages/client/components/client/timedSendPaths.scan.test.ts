// Send paths outside the composer, while a disappearing timer is picked in
// that conversation's composer (fe_fix, audit item 11; Slice 2 item 6).
// Each carries the timer or refuses; none sends untimed:
//  T1  a reply typed into a desktop toast: may not go from the toast (the
//      card says "Open Sloga to reply"), plain chats included since Slice 2
//      (the server keeps a plain DM's timer, and the reply would carry none);
//  T2  a timelocked message: refused with the reason, nothing sealed
//      (unchanged by Slice 2);
//  T3  a server invite DMed to friends (round 3): carries that DM's timer
//      both ways: an encrypted DM sends it timed or refuses it; a plain DM
//      carries the server's timer (Slice 2), and an answer without it is
//      deleted at once with words.
// Slice 2 round 2 (lane F3): the server-written messages cannot carry a
// timer at all, so while one is picked they never go:
//  T4  a poll: the composer hides "Create poll", and the dialog refuses
//      right before the request;
//  T5  a scheduled message: the composer hides "Send later", and the
//      dialog refuses right before the request;
//  T6  a soft-reserve sheet: the composer hides the button and refuses a
//      typed `/softres`, and the dialog refuses a new sheet right before
//      the request (every way into it; a settings edit sends no message);
//  T7  a bot slash command: refused first thing in `sendInteraction`
//      (commands are never offered in a DM, the only place a timer is).
// The refusals reuse "This message could not be sent with a timer.".
//  T8  every call in the client that writes a message (the SDK's
//      `sendMessage` / `createPoll` / `scheduleMessage` / `createSoftRes` /
//      `createInteraction`, and a raw request to a channel's write route)
//      is in a known list, each with the pin that covers it. A new one
//      fails here until it carries the timer or refuses, and is listed.
//      Lane M1 widened it to every SDK call that makes the server write a
//      new message somewhere: `forwardTo` (a copy in the destination),
//      `crosspostMessage` / `publish` (copies in follower channels),
//      `interactWithMessage` (the bot's answer), `createThread` (a thread
//      off a message) and `pin` / `unpin` (the server's pinned / unpinned
//      notice), and to a raw request to those message sub-routes.
//  T9  (lane F4) the GIF / sticker reply from a message row's picker
//      (Message.tsx): refused with the same words right before the request
//      (a reply from the row is refused, never timed).
//  T10 (lane M1) a forward into a chat with a timer picked: the server's
//      forward route cannot carry one, so the dialog refuses with the same
//      words right before the request (a forward is refused, never timed).
// The composer's own group GIF path is pinned in disappearTimer.test.ts.
// The files need Solid and the client context, so they are read as text.
//
// Run: node --test --conditions=browser \
//   components/client/timedSendPaths.scan.test.ts
// Declared test count: 10.
// Named controls: TIMED_TOAST_SHELL_TS, TIMED_TIMELOCK_TSX,
// TIMED_INVITE_TSX, TIMED_COMPOSITION_TSX, TIMED_POLL_TSX,
// TIMED_SCHEDULE_TSX, TIMED_SOFTRES_TSX, TIMED_MESSAGE_TSX,
// TIMED_FORWARD_TSX (absolute paths), and
// TIMED_SCAN_ROOT (a directory laid out like packages/client, for T8).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (env: string | undefined, rel: string) =>
  readFileSync(env || new URL(rel, import.meta.url), "utf8");

const SHELL = read(process.env.TIMED_TOAST_SHELL_TS, "./toastShell.ts");
const TIMELOCK = read(
  process.env.TIMED_TIMELOCK_TSX,
  "../modal/modals/TimelockCompose.tsx",
);
const INVITE = read(
  process.env.TIMED_INVITE_TSX,
  "../modal/modals/InviteToServer.tsx",
);
const COMPOSITION = read(
  process.env.TIMED_COMPOSITION_TSX,
  "../../src/interface/channels/text/Composition.tsx",
);
const POLL = read(process.env.TIMED_POLL_TSX, "../modal/modals/CreatePoll.tsx");
const SCHEDULE = read(
  process.env.TIMED_SCHEDULE_TSX,
  "../modal/modals/ScheduleMessage.tsx",
);
const SOFTRES = read(
  process.env.TIMED_SOFTRES_TSX,
  "../modal/modals/CreateSoftRes.tsx",
);

const flat = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

test("T1: a toast reply refuses while a timer is picked, before it sends", () => {
  const start = flat(between(SHELL, "function startReply(", "\n  }\n"));
  // Re-pinned (Slice 2, item 6): round 2 refused on the encrypted route
  // only (`provablyPlain`) and let a plain chat reply untimed, which was
  // right while the tab scheduler only ever timed composer sends. A plain
  // DM's timer is now the server's, and a toast reply carries none, so it
  // refuses with the same words in every chat; `provablyPlain` is gone.
  const refuse =
    "if (state.draft.draftTimer(channel.id) !== null) { return null; }";
  assert.ok(start.includes(refuse), start);
  assert.equal(SHELL.includes("provablyPlain"), false, "a plain exemption");
  assert.ok(
    start.indexOf(refuse) < start.indexOf("channel.sendMessage("),
    "refused before the send",
  );
  assert.ok(
    start.indexOf("if (!channel || !allowed) return null;") <
      start.indexOf(refuse),
  );
});

test("T3: a server invite DMed to a friend carries that DM's timer, or says why not", () => {
  const submit = flat(
    between(INVITE, "async function onSubmit() {", "\n  }\n"),
  );
  // Re-pinned (Slice 2, item 6): a plain DM ignored the timer and sent the
  // invite untimed. It now carries the server's timer beside the encrypted
  // path's options, and the answer is checked like the outbox's
  // (`enforceSentTimer`: deleted at once when the server did not take it).
  // An encrypted DM still sends it timed or refuses.
  assert.ok(
    submit.includes(
      "const ttlS = state.draft.draftTimer(dm.id); try { const sent = await dm.sendMessage( ttlS === null ? link : attachE2EESendOptions( { content: link, ...serverTimerFields(dm, ttlS) }, { mid: newMid(), ttlS }, ), ); await enforceSentTimer(client(), sent, ttlS); }",
    ),
    submit,
  );
  // A message the server sent without its timer: our words, then stop
  assert.ok(
    submit.includes(
      "} catch (err) { if (isTimerNotHonored(err)) { showError( new Error( err.deleted ? t`This server cannot send disappearing messages yet. The message was deleted.` : t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`, ), ); return; }",
    ),
    submit,
  );
  // A refusal stops the rest with words, never the bridge's English
  assert.ok(
    submit.includes(
      "if (!timedRefusal(err)) throw err; const name = user.displayName; showError( new Error( t`The invite to ${name} could not be sent with the disappearing timer picked in your chat. Turn off the timer there to send it.`, ), ); return; }",
    ),
    submit,
  );
  assert.ok(
    submit.indexOf("if (isTimerNotHonored(err))") <
      submit.indexOf("if (!timedRefusal(err)) throw err;"),
  );
  assert.equal(submit.split("dm.sendMessage(").length - 1, 1, "one send");
});

test("T2: a timelocked message refuses while a timer is picked, before sealing", () => {
  const seal = flat(between(TIMELOCK, "async function seal() {", "\n  }\n"));
  const refuse =
    "if (state.draft.draftTimer(props.channel.id) !== null) { showError( new Error( t`Turn off the disappearing timer to send a timelocked message.`, ), ); return; }";
  assert.ok(seal.includes(refuse), seal);
  assert.ok(seal.indexOf(refuse) < seal.indexOf("setPending(true);"));
  assert.ok(seal.indexOf(refuse) < seal.indexOf("encryptTimelockMessage("));
  assert.ok(seal.indexOf(refuse) < seal.indexOf("props.channel.sendMessage("));
});

// ---- Slice 2 round 2 (lane F3): server-written messages ---------------------

/** The composer's read of the pick, shared by T4 to T7 */
const TIMER_PICKED =
  "const timerPicked = () => state.draft.draftTimer(props.channel.id) !== null;";

/** A dialog's refusal, right before its request */
const dialogRefusal = (channelId: string) =>
  `if (state.draft.draftTimer(${channelId}) !== null) { showError(new Error(t\`This message could not be sent with a timer.\`)); return; }`;

/** The composer's refusal: its existing words for a timer it cannot carry */
const COMPOSER_REFUSAL =
  'if (timerPicked()) { openModal({ type: "error2", error: timedRefusalText("timer", props.channel), }); return; }';

/**
 * The condition of the `<Show when={...}>` around `marker`, which must occur
 * once in the source: the nearest one opened before it and not closed
 */
function gateOf(src: string, marker: string): string {
  const at = src.indexOf(marker);
  assert.ok(at >= 0, `missing: ${marker}`);
  assert.equal(src.indexOf(marker, at + 1), -1, `more than one: ${marker}`);
  const open = src.lastIndexOf("<Show when={", at);
  assert.ok(open >= 0, `no <Show> before ${marker}`);
  assert.equal(
    src.slice(open, at).includes("</Show>"),
    false,
    `${marker} is outside the nearest <Show>`,
  );
  return src.slice(open + "<Show when={".length, src.indexOf("}>", open));
}

test("T4: a poll is hidden and refused while a timer is picked, before the request", () => {
  assert.ok(flat(COMPOSITION).includes(TIMER_PICKED), "the pick is not read");
  // Hidden while picked; with no timer the gate is the poll gate as before
  assert.equal(
    gateOf(COMPOSITION, 'type: "create_poll"'),
    "pollAllowed() && !timerPicked()",
  );
  const submit = flat(between(POLL, "async function onSubmit() {", "\n  }\n"));
  const refuse = dialogRefusal("props.channel.id");
  // After the last wait, directly before the request: nothing goes
  assert.ok(
    submit.includes(`${refuse} await props.channel.createPoll(`),
    submit,
  );
  assert.ok(
    submit.indexOf("const check = await encryptionCheck();") <
      submit.indexOf(refuse),
  );
  assert.equal(POLL.split(".createPoll(").length - 1, 1, "one request");
});

test("T5: a scheduled message is hidden and refused while a timer is picked, before the request", () => {
  assert.equal(
    gateOf(COMPOSITION, 'type: "schedule_message"'),
    "scheduleAllowed() && !timerPicked()",
  );
  const submit = flat(
    between(SCHEDULE, "async function schedule() {", "\n  }\n"),
  );
  const refuse = dialogRefusal("props.channel.id");
  assert.ok(
    submit.includes(
      `if (refused !== undefined) { setRefusal(refused); return; } ${refuse} await props.channel.scheduleMessage(`,
    ),
    submit,
  );
  // The draft is cleared only after the request, so a refusal keeps it
  assert.ok(
    submit.indexOf(refuse) <
      submit.indexOf('state.draft.setDraft(props.channel.id, { content: ""'),
  );
  assert.equal(
    SCHEDULE.split(".scheduleMessage(").length - 1,
    1,
    "one request",
  );
});

test("T6: a soft-reserve sheet is hidden and refused while a timer is picked, typed or from the dialog", () => {
  assert.equal(
    gateOf(COMPOSITION, "t`Create soft-reserve sheet`"),
    "softresAllowed() && !timerPicked()",
  );
  // A typed `/softres`: refused before the draft is cleared or the dialog
  // opens; with no timer it opens as before
  const typed = flat(
    between(
      COMPOSITION,
      "if (/^\\/softres(\\s|$)/i.test(trimmed)) {",
      "// Intercept registered slash commands",
    ),
  );
  assert.ok(
    typed.includes(
      `if (softresAllowed()) { ${COMPOSER_REFUSAL} state.draft.setDraft(props.channel.id, { content: "" }); openModal({ type: "create_softres", channel: props.channel }); return; }`,
    ),
    typed,
  );
  // The dialog, for every way into it (composer, the sheet card, an
  // event): a new sheet is refused directly before its request. A
  // settings edit sends no new message and returns before it.
  const submit = flat(
    between(SOFTRES, "async function onSubmit() {", "\n  }\n"),
  );
  const refuse = dialogRefusal("channel.id");
  assert.ok(
    submit.includes(
      `if (!channel) return; ${refuse} const message = await channel.createSoftRes(`,
    ),
    submit,
  );
  assert.ok(
    submit.indexOf("await props.editMessage!.editSoftRes(") <
      submit.indexOf(refuse),
    "a settings edit is refused",
  );
  assert.equal(SOFTRES.split(".createSoftRes(").length - 1, 1, "one request");
});

test("T7: a bot slash command refuses first while a timer is picked", () => {
  const command = flat(
    between(COMPOSITION, "async function sendInteraction(", "\n  }\n"),
  );
  assert.ok(command.includes(`args: string, ) { ${COMPOSER_REFUSAL}`), command);
  const at = command.indexOf(COMPOSER_REFUSAL);
  for (const later of [
    "e2ee.sendModeNowFor(",
    "kindBlockFor(",
    ".createInteraction(",
    "state.draft.setDraft(",
  ]) {
    assert.ok(at < command.indexOf(later), `${later} before the refusal`);
  }
  assert.equal(
    COMPOSITION.split(".createInteraction(").length - 1,
    1,
    "one request",
  );
  // The words are the composer's existing ones for a timer it cannot carry
  assert.ok(
    flat(COMPOSITION).includes(
      'case "timer": return t`This message could not be sent with a timer.`;',
    ),
  );
});

/**
 * Every message write in the client: [file under packages/client, call or
 * route, count, what covers it]. A write not listed, or a count that
 * changed, fails T8.
 */
const KNOWN_WRITES: [string, string, number, string][] = [
  [
    "components/state/stores/Draft.ts",
    "sendMessage",
    4,
    "the outbox: timed or refused (Draft.ephemeral.test.ts); the protected draft and the protected-files send (sendProtectedDraft) never have a timer",
  ],
  [
    "src/interface/channels/text/Composition.tsx",
    "sendMessage",
    1,
    "a picked GIF or sticker outside a DM, after the non-DM timer refusal (disappearTimer.test.ts)",
  ],
  ["src/interface/channels/text/Composition.tsx", "createInteraction", 1, "T7"],
  [
    "src/interface/channels/text/Composition.tsx",
    "roll",
    1,
    "/roll: server text channels only, where no timer is offered",
  ],
  ["components/client/toastShell.ts", "sendMessage", 1, "T1"],
  ["components/modal/modals/TimelockCompose.tsx", "sendMessage", 1, "T2"],
  ["components/modal/modals/InviteToServer.tsx", "sendMessage", 1, "T3"],
  ["components/modal/modals/CreatePoll.tsx", "createPoll", 1, "T4"],
  ["components/modal/modals/ScheduleMessage.tsx", "scheduleMessage", 1, "T5"],
  ["components/modal/modals/CreateSoftRes.tsx", "createSoftRes", 1, "T6"],
  [
    "components/client/protectedTextMessages.ts",
    "messages",
    1,
    "a protected channel's send: a protected channel never offers a timer",
  ],
  [
    "components/app/interface/channels/text/Message.tsx",
    "sendMessage",
    1,
    "T9",
  ],
  ["components/modal/modals/ForwardMessage.tsx", "forwardTo", 1, "T10"],
  [
    "components/app/menus/MessageContextMenu.tsx",
    "publish",
    1,
    "a crosspost from a server announcement channel into its followers, all server text channels, where no timer is offered (the server refuses a DM source and a timed one)",
  ],
  [
    "components/modal/modals/CreateThread.tsx",
    "createThread",
    1,
    "a thread under a server text channel only: the server refuses a DM, Group or Saved Notes parent",
  ],
  [
    "components/app/menus/MessageContextMenu.tsx",
    "pin",
    1,
    "NOT covered: no content of the user's, but the server writes an untimed pinned notice into the chat, a DM with a timer picked included (the server refuses to pin a timed message itself)",
  ],
  [
    "components/app/menus/MessageContextMenu.tsx",
    "unpin",
    1,
    "NOT covered: as pin, with the unpinned notice",
  ],
  [
    "components/app/interface/channels/text/MessageComponents.tsx",
    "interactWithMessage",
    1,
    "NOT covered: a bot message's button or select; the bot's answer is a new untimed message, a plain DM with a bot and a timer picked included",
  ],
];

/**
 * SDK calls that make the server write a new message: a send, a poll, a
 * scheduled send, a sheet, a slash command, a forward, a crosspost, a
 * component interaction (the bot's answer), a thread off a message.
 * Calls that change an existing message write none and are not here:
 * `edit`, `react` / `unreact`, poll votes, sheet reserves, edits and locks.
 */
const WRITE_CALL =
  /\.(sendMessage|createPoll|scheduleMessage|createSoftRes|createInteraction|forwardTo|crosspostMessage|interactWithMessage|createThread)\(/g;
/**
 * The SDK's message calls with common names: `publish` (a crosspost) and
 * `pin` / `unpin` (the server's notice). The overlay's `bridge.publish(`
 * and the protected walk's `ports.pin(` write no message; any other
 * receiver is counted
 */
const WRITE_CALL_COMMON =
  /(?<!\b(?:bridge|ports)[!?]?)\.(publish|pin|unpin)\(/g;
/** A raw request to a channel's write route */
const WRITE_ROUTE =
  /\/channels\/\$\{[^}]+\}\/(messages|polls|softres|scheduled_messages|interactions|roll)`/g;
/** A raw request to a message route that writes a new message */
const WRITE_MESSAGE_ROUTE =
  /\/channels\/\$\{[^}]+\}\/messages\/\$\{[^}]+\}\/(forward|crosspost|interact|threads|pin)`/g;

const SCAN_ROOT =
  process.env.TIMED_SCAN_ROOT ||
  fileURLToPath(new URL("../..", import.meta.url));

/** Source files under `dir`: no specs, declarations, bundles or catalogs */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "catalogs"].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|d)\.tsx?$/.test(entry.name)
    )
      out.push(path);
  }
  return out;
}

test("T8: every message write in the client is a known path that carries the timer or refuses", () => {
  // Raw text, comments included: a comment naming a write is listed or
  // reworded, never a reason to miss a real one
  const found: Record<string, number> = {};
  const files = [
    ...sourceFiles(join(SCAN_ROOT, "components")),
    ...sourceFiles(join(SCAN_ROOT, "src")),
  ];
  assert.ok(files.length > 100, `scanned only ${files.length} files`);
  for (const file of files) {
    const rel = relative(SCAN_ROOT, file).split(sep).join("/");
    const src = readFileSync(file, "utf8");
    for (const pattern of [
      WRITE_CALL,
      WRITE_CALL_COMMON,
      WRITE_ROUTE,
      WRITE_MESSAGE_ROUTE,
    ]) {
      for (const match of src.matchAll(pattern)) {
        const key = `${rel} ${match[1]}`;
        found[key] = (found[key] ?? 0) + 1;
      }
    }
  }
  const expected: Record<string, number> = {};
  for (const [file, write, count] of KNOWN_WRITES) {
    expected[`${file} ${write}`] = count;
  }
  const sorted = (o: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(o).sort(([a], [b]) => a.localeCompare(b)),
    );
  assert.deepEqual(
    sorted(found),
    sorted(expected),
    "a message write changed: it must carry the composer's timer or refuse while one is picked, with a pin here, and be listed in KNOWN_WRITES",
  );
});

test("T9: a message row's GIF or sticker reply refuses while a timer is picked, before the request", () => {
  const row = read(
    process.env.TIMED_MESSAGE_TSX,
    "../app/interface/channels/text/Message.tsx",
  );
  const reply = flat(
    between(row, "<CompositionMediaPicker", "onTextReplacement="),
  );
  // The pick of the channel the reply goes to, read when the reply is
  // picked; refused with the dialogs' words directly before the request,
  // so nothing is sent. With no timer the reply goes as before.
  const refuse =
    "if (state.draft.draftTimer(props.message.channelId) !== null) { modals.showError( new Error(t`This message could not be sent with a timer.`), ); return; }";
  assert.ok(
    reply.includes(`${refuse} props.message?.channel?.sendMessage({`),
    reply,
  );
  // After the Protected channel's own refusal, which stays first
  assert.ok(
    reply.indexOf('protectedActionsBlocked(protectedRow(), "stickers")') <
      reply.indexOf(refuse),
  );
  // Errors go to the window's error modal, the way the dialogs show theirs
  assert.ok(flat(row).includes("const modals = useModals();"));
  assert.ok(row.includes('import { useModals } from "@revolt/modal";'));
  assert.equal(row.split(".sendMessage(").length - 1, 1, "one request");
});

test("T10: a forward into a chat with a timer picked refuses, before the request", () => {
  const dialog = read(
    process.env.TIMED_FORWARD_TSX,
    "../modal/modals/ForwardMessage.tsx",
  );
  const submit = flat(between(dialog, "async function forward() {", "\n  }\n"));
  // The pick of the destination's composer, read after the last wait and
  // directly before the request: the forward route takes no timer, so a
  // permanent copy never lands there. With no timer it forwards as before.
  const refuse =
    "if (state.draft.draftTimer(destination.id) !== null) { setSelected(undefined); showError(new Error(t`This message could not be sent with a timer.`)); return; }";
  assert.ok(
    submit.includes(`${refuse} await props.message.forwardTo(destination);`),
    submit,
  );
  // After the encryption checks and their waits, which stay first
  for (const earlier of [
    "const refused = forwardRefusal(destination);",
    "await e2ee.sendModeNowFor(destination, { proof: true })",
    "if (!forwardDestinationAllowed(!!e2ee, mode)) {",
  ]) {
    assert.ok(
      submit.indexOf(earlier) >= 0 &&
        submit.indexOf(earlier) < submit.indexOf(refuse),
      `${earlier} after the refusal`,
    );
  }
  assert.ok(flat(dialog).includes("const state = useState();"));
  assert.ok(dialog.includes('import { useState } from "@revolt/state";'));
  assert.equal(dialog.split(".forwardTo(").length - 1, 1, "one request");
});
