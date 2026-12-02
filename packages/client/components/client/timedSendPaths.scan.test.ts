// Send paths outside the composer, while a disappearing timer is picked in
// that conversation's composer (fe_fix, audit item 11). Neither can carry
// the timer, so each refuses rather than send untimed:
//  T1  a reply typed into a desktop toast, where it would go encrypted: may
//      not go from the toast (the card says "Open Sloga to reply"); a plain
//      chat (provably plaintext) replies as before;
//  T2  a timelocked message: refused with the reason, nothing sealed;
//  T3  a server invite DMed to friends (round 3): carries that DM's timer,
//      so an encrypted DM sends it timed or refuses it; plain DMs as before.
// The composer's own group GIF path is pinned in disappearTimer.test.ts.
// The files need Solid and the client context, so they are read as text.
//
// Run: node --test --conditions=browser \
//   components/client/timedSendPaths.scan.test.ts
// Declared test count: 3.
// Named controls: TIMED_TOAST_SHELL_TS, TIMED_TIMELOCK_TSX,
// TIMED_INVITE_TSX (absolute paths).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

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
  // Round 2: on the encrypted route only; a plain chat replies as before
  const refuse =
    "if ( state.draft.draftTimer(channel.id) !== null && !provablyPlain(channel) ) { return null; }";
  assert.ok(start.includes(refuse), start);
  const plain = flat(
    between(
      SHELL,
      "function provablyPlain(channel: Channel): boolean {",
      "\n  }\n",
    ),
  );
  assert.ok(
    plain.includes(
      'if (!e2ee?.status.get("state")?.enabled) return true; ' +
        'if (channel.type !== "DirectMessage" && channel.type !== "Group") { return true; } ' +
        'const conversation = channel.type === "Group" ? channel.id : channel.recipient?.id; ' +
        'return ( conversation !== undefined && e2ee.sendModes.get(conversation) === "plaintext" );',
    ),
    plain,
  );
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
  // The timer picked in that DM rides the send (an encrypted DM sends it
  // timed or refuses; a plain DM ignores it and sends as before)
  assert.ok(
    submit.includes(
      "const ttlS = state.draft.draftTimer(dm.id); try { await dm.sendMessage( ttlS === null ? link : attachE2EESendOptions( { content: link }, { mid: newMid(), ttlS }, ), ); }",
    ),
    submit,
  );
  // A refusal stops the rest with words, never the bridge's English
  assert.ok(
    submit.includes(
      "} catch (err) { if (!timedRefusal(err)) throw err; const name = user.displayName; showError( new Error( t`The invite to ${name} could not be sent with the disappearing timer picked in your chat. Turn off the timer there to send it.`, ), ); return; }",
    ),
    submit,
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
