// Spec for the composer's disappearing-message timer (`disappearTimer.ts`)
// and source pins for its wiring in `Composition.tsx`, which cannot load
// under Node (Solid, lingui, stoat.js). Run from packages/client:
//   node --test --conditions=browser \
//     src/interface/channels/text/disappearTimer.test.ts
// Declared test count: 22 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// `DISAPPEAR_TIMER_TS=<path>` loads another copy of the module,
// `DISAPPEAR_COMPOSITION_TSX=<path>` scans another copy of the composer and
// `DISAPPEAR_ICON_BUTTON_TSX=<path>` another IconButton.tsx (for failing
// controls).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./disappearTimer.ts";

const mod: typeof Module = await import(
  process.env.DISAPPEAR_TIMER_TS
    ? pathToFileURL(process.env.DISAPPEAR_TIMER_TS).href
    : "./disappearTimer.ts"
);
const { disappearGate, dropsChoice, timedRefusalCopy } = mod;

type Input = Module.DisappearGateInput;
type Timed = Module.TimedAvailability;

const COMPOSITION = readFileSync(
  process.env.DISAPPEAR_COMPOSITION_TSX ||
    new URL("./Composition.tsx", import.meta.url),
  "utf8",
);

/** Every composer indicator mode, and none */
const MODES = [
  undefined,
  "encrypt",
  "pending",
  "unencrypted",
  "blocked",
  "unconfirmed",
  "peer_downgraded",
] as const;

/** Every reason `timedSendAvailable` gives today, and one it may add */
const REASONS = [
  "not_native",
  "not_encrypted_dm",
  "peer_lacks",
  "own_old",
  "loading",
  "a_reason_added_later",
] as const;

/** A `timed` that fails the test if it is asked */
const neverAsked = (): Timed => {
  throw new Error("timedSendAvailable asked outside an encrypted DM");
};

/** Facts for one conversation */
function input(over: Partial<Input>): Input {
  return {
    protectedHidden: false,
    dm: true,
    mode: undefined,
    modeKnown: true,
    plaintextBlocked: false,
    timed: neverAsked,
    ...over,
  };
}

/** An encrypted direct message whose timed-send answer is `timed` */
function encryptedDm(timed: Timed, over: Partial<Input> = {}): Input {
  return input({
    mode: "encrypt",
    plaintextBlocked: true,
    timed: () => timed,
    ...over,
  });
}

/** The composer's rule before Slice 1, verbatim */
function oldRule(i: Input): boolean {
  return (
    !i.plaintextBlocked &&
    !i.protectedHidden &&
    i.mode !== "encrypt" &&
    i.mode !== "blocked" &&
    i.mode !== "peer_downgraded"
  );
}

// ---- The gate ---------------------------------------------------------------

test("plain chats keep the old rule exactly; the native layer is never asked", () => {
  let checked = 0;
  for (const dm of [true, false]) {
    for (const mode of MODES) {
      for (const plaintextBlocked of [true, false]) {
        for (const protectedHidden of [true, false]) {
          for (const modeKnown of [true, false]) {
            const i = input({
              dm,
              mode,
              plaintextBlocked,
              protectedHidden,
              modeKnown,
            });
            // The encrypted DM is the one change (tested below)
            if (dm && mode === "encrypt" && !protectedHidden) continue;
            const gate = disappearGate(i);
            assert.equal(
              gate.kind === "offered",
              oldRule(i),
              JSON.stringify({ dm, mode, plaintextBlocked, protectedHidden }),
            );
            if (gate.kind === "offered") assert.equal(gate.route, "plain");
            assert.notEqual(gate.kind, "disabled", "a plain chat is disabled");
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 2 * MODES.length * 2 * 2 * 2 - 2 * 2);
});

test("plain DM, plain group and server channel offer the plain route", () => {
  for (const over of [
    { dm: true, mode: undefined },
    { dm: true, mode: "unencrypted" },
    { dm: false, mode: undefined },
  ] as Partial<Input>[]) {
    assert.deepEqual(disappearGate(input(over)), {
      kind: "offered",
      route: "plain",
    });
  }
});

test("encrypted DM where a timer can be carried: offered, the core's route", () => {
  assert.deepEqual(disappearGate(encryptedDm({ ok: true })), {
    kind: "offered",
    route: "encrypted",
  });
  // Whatever the plaintext predicate says (it is true in an encrypted DM)
  assert.deepEqual(
    disappearGate(encryptedDm({ ok: true }, { plaintextBlocked: false })),
    { kind: "offered", route: "encrypted" },
  );
});

test("encrypted DM where a timer cannot be carried: never offered", () => {
  for (const reason of REASONS) {
    const gate = disappearGate(encryptedDm({ ok: false, reason }));
    assert.notEqual(gate.kind, "offered", reason);
  }
});

test("encrypted DM: each reason maps to its state", () => {
  const expected: Record<(typeof REASONS)[number], Module.DisappearGate> = {
    peer_lacks: { kind: "disabled", reason: "peer_lacks" },
    own_old: { kind: "disabled", reason: "own_old" },
    not_native: { kind: "disabled", reason: "own_old" },
    loading: { kind: "hidden", keepChoice: true },
    not_encrypted_dm: { kind: "hidden", keepChoice: false },
    a_reason_added_later: { kind: "hidden", keepChoice: false },
  };
  for (const reason of REASONS) {
    assert.deepEqual(
      disappearGate(encryptedDm({ ok: false, reason })),
      expected[reason],
      reason,
    );
  }
});

test("protected channels never get the timer, whatever else is true", () => {
  for (const dm of [true, false]) {
    for (const mode of MODES) {
      for (const plaintextBlocked of [true, false]) {
        const gate = disappearGate(
          input({
            protectedHidden: true,
            dm,
            mode,
            plaintextBlocked,
            modeKnown: false,
            timed: neverAsked,
          }),
        );
        assert.deepEqual(gate, { kind: "hidden", keepChoice: false });
        assert.equal(dropsChoice(gate), true);
      }
    }
  }
});

test("groups: encrypted or ambiguous hidden; timedSendAvailable never asked", () => {
  for (const mode of ["encrypt", "blocked", "unconfirmed", "peer_downgraded"]) {
    const gate = disappearGate(
      input({ dm: false, mode, plaintextBlocked: true, timed: neverAsked }),
    );
    assert.deepEqual(gate, { kind: "hidden", keepChoice: false }, mode);
  }
});

test("blocked, downgraded and pending DMs stay hidden and drop the pick", () => {
  for (const mode of ["blocked", "peer_downgraded", "pending"]) {
    const gate = disappearGate(
      input({ mode, plaintextBlocked: true, timed: neverAsked }),
    );
    assert.deepEqual(gate, { kind: "hidden", keepChoice: false }, mode);
    assert.equal(dropsChoice(gate), true);
  }
});

test("a DM whose mode is not known yet hides the timer but keeps the pick", () => {
  const gate = disappearGate(
    input({ mode: undefined, plaintextBlocked: true, modeKnown: false }),
  );
  assert.deepEqual(gate, { kind: "hidden", keepChoice: true });
  assert.equal(dropsChoice(gate), false);
  // Only a DM: a group or server channel never keeps one it does not offer
  assert.deepEqual(
    disappearGate(
      input({ dm: false, plaintextBlocked: true, modeKnown: false }),
    ),
    { kind: "hidden", keepChoice: false },
  );
});

// Re-pinned (fe_fix, audit item 2): a disabled gate used to drop the pick.
// That state follows a background change (the other person's app turned
// out too old), so the next message went without the timer the user chose.
// The pick now stays; the send carries it and the bridge refuses it.
test("dropsChoice: dropped only where hidden; kept offered, loading or disabled", () => {
  assert.equal(dropsChoice({ kind: "offered", route: "plain" }), false);
  assert.equal(dropsChoice({ kind: "offered", route: "encrypted" }), false);
  assert.equal(dropsChoice({ kind: "hidden", keepChoice: true }), false);
  assert.equal(dropsChoice({ kind: "hidden", keepChoice: false }), true);
  assert.equal(dropsChoice({ kind: "disabled", reason: "peer_lacks" }), false);
  assert.equal(dropsChoice({ kind: "disabled", reason: "own_old" }), false);
});

test("a pick survives the other person's app turning out too old", () => {
  // Offered, then the capability answer comes back: disabled, pick kept
  const before = disappearGate(encryptedDm({ ok: true }));
  const after = disappearGate(encryptedDm({ ok: false, reason: "peer_lacks" }));
  assert.equal(dropsChoice(before), false);
  assert.deepEqual(after, { kind: "disabled", reason: "peer_lacks" });
  assert.equal(dropsChoice(after), false, "the pick stays on the draft");
  // This device's own app: the same
  assert.equal(
    dropsChoice(disappearGate(encryptedDm({ ok: false, reason: "own_old" }))),
    false,
  );
});

// ---- Refusal words ------------------------------------------------------------

test("timedRefusalCopy: timer refusals get words, anything else does not", () => {
  const refused = (reason: unknown) => ({
    name: "E2EESendError",
    kind: "refused",
    reason,
  });
  for (const timed of [true, false]) {
    // Only ever from a timed send
    assert.equal(timedRefusalCopy(refused("peer_lacks"), timed), "peer_update");
    assert.equal(timedRefusalCopy(refused("shell_lacks"), timed), "device");
  }
  for (const reason of [
    "mid_deleted",
    "mid_expired",
    "shell_unknown",
    "ttl_changed",
    "attachments_changed",
    "mid_conflict",
    "invalid_options",
    "not_encrypted_dm",
    "rejected",
  ]) {
    assert.equal(timedRefusalCopy(refused(reason), true), "timer", reason);
    // An untimed send is not told about a timer
    assert.equal(timedRefusalCopy(refused(reason), false), null, reason);
  }
  // Not a refusal: other kinds, other errors, garbage
  for (const error of [
    { name: "E2EESendError", kind: "native", reason: "peer_lacks" },
    { name: "E2EESendError", kind: "delivery_failed" },
    { name: "Error", kind: "refused", reason: "peer_lacks" },
    refused(undefined),
    new Error("peer_lacks"),
    "peer_lacks",
    null,
    undefined,
  ]) {
    assert.equal(timedRefusalCopy(error, true), null, JSON.stringify(error));
  }
});

// ---- Composition.tsx wiring (source pins) ------------------------------------

/**
 * Index just past the closer matching the opener at `open`, skipping
 * strings, template literals and comments (good enough for this file).
 */
function matchPair(src: string, open: number, a = "{", b = "}"): number {
  assert.equal(src[open], a, `matchPair: not at ${a}`);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (c === "/" && n === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === a) depth++;
    if (c === b) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  assert.fail(`matchPair: unbalanced ${a}${b}`);
}

/** Body (between the braces) of the function whose header starts so */
function functionBody(src: string, header: string): string {
  const at = src.indexOf(header);
  assert.ok(at >= 0, `missing ${header}`);
  const params = src.indexOf("(", at);
  const open = src.indexOf("{", matchPair(src, params, "(", ")"));
  return src.slice(open + 1, matchPair(src, open) - 1);
}

/** Argument list of the first `createMemo(` after `const <name> =` */
function memoBody(src: string, name: string): string {
  const at = src.indexOf(`const ${name} = createMemo`);
  assert.ok(at >= 0, `missing memo ${name}`);
  const open = src.indexOf("(", at);
  return src.slice(open + 1, matchPair(src, open, "(", ")") - 1);
}

/** Drop comments and collapse whitespace */
function code(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The `when={...}` of every `<Show>` / `<Match>` enclosing `at` */
function enclosingConditions(src: string, at: number): string[] {
  const tag = /<\/?(Show|Match)\b/g;
  const tags: { index: number; close: boolean }[] = [];
  for (const m of src.slice(0, at).matchAll(tag)) {
    tags.push({ index: m.index!, close: m[0].startsWith("</") });
  }
  const out: string[] = [];
  let depth = 0;
  for (let k = tags.length - 1; k >= 0; k--) {
    if (tags[k].close) {
      depth++;
      continue;
    }
    if (depth > 0) {
      depth--;
      continue;
    }
    const when = src.indexOf("when={", tags[k].index);
    const open = when + "when=".length;
    out.push(code(src.slice(open + 1, matchPair(src, open) - 1)));
  }
  return out;
}

test("Composition: the timer is offered only by the gate, hidden on protected", () => {
  const allowed = code(memoBody(COMPOSITION, "disappearAllowed"));
  assert.equal(
    allowed,
    '() => !protectedHides("disappearing_timer") && ' +
      'disappearGateNow().kind === "offered",',
  );
  const gate = code(memoBody(COMPOSITION, "disappearGateNow"));
  for (const fact of [
    'protectedHidden: protectedHides("disappearing_timer"),',
    'dm: props.channel.type === "DirectMessage",',
    "mode: e2eeMode(),",
    "modeKnown: disappearModeKnown(),",
    "plaintextBlocked: plaintextFeaturesBlocked(),",
    "timed: () => timedSendAvailableOn(e2ee, props.channel),",
  ]) {
    assert.ok(gate.includes(fact), `the gate is not fed ${fact}: ${gate}`);
  }
  // Declared after the protected predicate and the plaintext predicate,
  // and before the memo that reads it (TDZ)
  const at = (s: string) => COMPOSITION.indexOf(s);
  const order = [
    "const protectedComposer = createMemo",
    "const plaintextFeaturesBlocked = createMemo(",
    "const disappearModeKnown = () => {",
    "const disappearGateNow = createMemo(",
    "const disappearAllowed = createMemo(",
  ].map(at);
  assert.ok(
    order.every((v) => v > 0),
    `missing: ${order}`,
  );
  assert.deepEqual(
    order,
    [...order].sort((x, y) => x - y),
    "declaration order",
  );
});

test("Composition: one working picker under disappearAllowed; the disabled one never opens", () => {
  assert.equal(
    (COMPOSITION.match(/onPress=\{toggleDisappearMenu\}/g) ?? []).length,
    1,
  );
  const toggle = COMPOSITION.indexOf("onPress={toggleDisappearMenu}");
  assert.ok(
    enclosingConditions(COMPOSITION, toggle).includes("disappearAllowed()"),
  );
  const tip = COMPOSITION.indexOf("content={disappearBlockedText()}");
  assert.ok(tip > 0, "no disabled timer");
  assert.equal(enclosingConditions(COMPOSITION, tip)[0], "disappearBlocked()");
  const disabled = code(
    COMPOSITION.slice(tip, COMPOSITION.indexOf("</Tooltip>", tip)),
  );
  // Re-pinned (fe_fix, audit item 3): `<IconButton isDisabled>` was not
  // focusable, so a touch, keyboard or screen-reader user never reached the
  // reason. Now: focusable, aria-disabled, the reason as its label, and a
  // press opens the reason (never the picker, never a timer choice)
  assert.ok(
    disabled.includes(
      '<IconButton aria-disabled="true" aria-label={disappearBlockedText()} onPress={toggleBlockedReason} >',
    ),
    disabled,
  );
  assert.ok(!/isDisabled/.test(disabled), disabled);
  assert.ok(
    !/toggleDisappearMenu|selectDisappear|setDraftTimer/.test(disabled),
    disabled,
  );
  // The reason panel: the same words; it only turns a kept timer off
  const block = code(
    COMPOSITION.slice(
      COMPOSITION.lastIndexOf("<Show when={disappearBlocked()}>", tip),
      COMPOSITION.indexOf("</ComposerPopover>", tip),
    ),
  );
  assert.ok(block.includes("open={showBlockedReason()}"), block);
  assert.ok(block.includes("<span>{disappearBlockedText()}</span>"), block);
  assert.ok(block.includes("onClick={turnOffBlockedTimer}"), block);
  assert.ok(!/selectDisappear|toggleDisappearMenu/.test(block), block);
  assert.equal(
    code(functionBody(COMPOSITION, "function turnOffBlockedTimer() {")),
    "state.draft.setDraftTimer(props.channel.id, null); setShowBlockedReason(false);",
  );
  // The reason comes from the gate only
  assert.equal(
    code(
      COMPOSITION.slice(
        COMPOSITION.indexOf("const disappearBlocked = ("),
        COMPOSITION.indexOf(
          "};",
          COMPOSITION.indexOf("const disappearBlocked = ("),
        ) + 2,
      ),
    ),
    "const disappearBlocked = (): DisappearBlock | undefined => { " +
      "const gate = disappearGateNow(); " +
      'return gate.kind === "disabled" ? gate.reason : undefined; };',
  );
});

test("Composition: the pick lives on the draft; dropped where not offered", () => {
  const all = code(COMPOSITION);
  assert.ok(!all.includes("setDisappearIdx"), "a local timer signal is back");
  assert.ok(
    code(
      functionBody(COMPOSITION, "function selectDisappear(idx: number) {"),
    ).startsWith(
      "state.draft.setDraftTimer(props.channel.id, DISAPPEAR_OPTIONS[idx].seconds);",
    ),
  );
  const effectAt = COMPOSITION.indexOf(
    "createEffect(() => {\n    const gate = disappearGateNow();",
  );
  assert.ok(effectAt > 0, "no drop effect");
  const effect = code(
    COMPOSITION.slice(
      effectAt,
      matchPair(COMPOSITION, COMPOSITION.indexOf("{", effectAt)),
    ),
  );
  assert.ok(
    effect.includes(
      "if ( dropsChoice(gate) || !DISAPPEAR_OPTIONS.some((opt) => opt.seconds === seconds) ) { state.draft.setDraftTimer(channelId, null); }",
    ),
    effect,
  );
  // The choices stay 5 s to 1 h
  const options = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf("const DISAPPEAR_OPTIONS"),
      COMPOSITION.indexOf("];", COMPOSITION.indexOf("const DISAPPEAR_OPTIONS")),
    ),
  );
  assert.deepEqual(
    [...options.matchAll(/seconds: (null|\d+)/g)].map((m) => m[1]),
    ["null", "5", "30", "60", "300", "3600"],
  );
});

test("Composition: the tab scheduler is the plain route only; refusals get words", () => {
  const send = code(
    functionBody(
      COMPOSITION,
      "async function sendMessage(useContent?: unknown) {",
    ),
  );
  assert.ok(
    send.includes(
      "const chosenTimer = state.draft.draftTimer(props.channel.id);",
    ),
  );
  assert.ok(
    send.includes(
      'let timer = disappearAllowed() && disappearRoute() === "plain" ? chosenTimer : null;',
    ),
    "the scheduler is armed outside the plain route",
  );
  // An encrypted DM's pick is taken at the press, before the first native
  // wait, and a pick that vanished meanwhile stops the send before the
  // draft is popped: never sent without the timer that was showing
  const press = send.indexOf(
    "const timedChannelId = props.channel.id; const timedAtPress = " +
      'props.channel.type === "DirectMessage" && e2eeMode() === "encrypt" ' +
      "? state.draft.draftTimer(timedChannelId) : null;",
  );
  const firstWait = send.indexOf("await e2ee.sendModeNow(peer)");
  const stop = send.indexOf(
    "if ( timedAtPress !== null && props.channel.id === timedChannelId && " +
      "chosenTimer !== timedAtPress ) { openModal({ type: " +
      '"error2", error: timedRefusalText("timer", props.channel), }); return; }',
  );
  const firstSend = send.indexOf("state.draft.sendDraft(");
  assert.ok(press > 0 && press < firstWait, "pick not taken at the press");
  assert.ok(stop > firstWait && stop < firstSend, "a vanished pick is sent");
  // The authoritative re-check before arming stays
  assert.ok(
    send.includes('if (mode !== null && mode !== "plaintext") timer = null;'),
  );
  const tail = send.slice(send.lastIndexOf("} catch (error) {"));
  const refusal = tail.indexOf(
    "const timedCopy = timedRefusalCopy(error, chosenTimer !== null); " +
      "if (timedCopy) { const oneDevice = oneDeviceLacks( " +
      "(error as { deviceIds?: unknown[] }).deviceIds, " +
      "peer ? e2ee?.peerDeviceCount(peer) : undefined, ); " +
      'openModal({ type: "error2", error: timedRefusalText(timedCopy, sendChannel, oneDevice), }); return; }',
  );
  const encryptedOnly = tail.indexOf(
    "if (showEncryptedOnlyRefusal(error, sendChannel)) {",
  );
  const generic = tail.indexOf("if (error instanceof E2EESendError) {");
  assert.ok(refusal > 0, "no timed refusal branch");
  assert.ok(encryptedOnly > 0 && encryptedOnly < refusal);
  assert.ok(generic > refusal, "the generic branch shows the English first");

  // fe_fix item 1: armed through `armPlainDisappear` (spec'd below) on the
  // plain route only, asking the bridge whether the id was ever encrypted;
  // disarmed first thing when the send fails or is refused
  // Round 2: the client is read once, so listening and stopping happen on
  // the same one
  const arm = send.indexOf(
    "let disarmTimer: (() => void) | undefined; if (timer !== null) { " +
      "const timerClient = client(); " +
      "disarmTimer = armPlainDisappear<Message>({ " +
      'on: (listener) => timerClient.on("messageCreate", listener), ' +
      "off: (listener) => " +
      'timerClient.removeListener("messageCreate", listener), ' +
      "channelId: props.channel.id, userId: timerClient.user!.id,",
  );
  assert.ok(arm > 0, "the plain timer is not armed through the helper");
  assert.ok(!send.includes('client().on("messageCreate"'));
  assert.ok(!send.includes('client().removeListener("messageCreate"'));
  assert.ok(
    send.includes("wasEncrypted: (id) => !!e2ee?.wasEncryptedMessage(id),"),
  );
  assert.equal(
    (send.match(/armPlainDisappear/g) ?? []).length,
    1,
    "armed once",
  );
  assert.ok(!send.includes(".delete("), "the composer deletes nothing itself");
  assert.ok(
    tail.startsWith("} catch (error) { disarmTimer?.();"),
    "not disarmed first in the catch",
  );

  // fe_fix item 11: a group whose mode turned out not to be plain, with a
  // timer picked, stops before anything is sent (a GIF would go untimed)
  const group = send.indexOf(
    "if ( chosenTimer !== null && timer === null && " +
      'props.channel.type === "Group" ) { openModal({ type: "error2", ' +
      'error: timedRefusalText("timer", props.channel), }); return; }',
  );
  assert.ok(group > 0, "no group refusal");
  assert.ok(group > send.indexOf("const mode = await e2ee.sendModeNowFor("));
  assert.ok(group < send.indexOf("stopTyping();"));
  assert.ok(group < send.indexOf("props.channel.sendMessage(useContent)"));
  assert.ok(group < arm);

  // fe_fix item 6: an untimed refusal gets our words, not the English
  assert.ok(
    tail.includes(
      'if (error.kind === "refused") { openModal({ type: "error2", error: ' +
        "t`The message could not be encrypted as asked. Nothing was sent.`, }); return; }",
    ),
  );
  assert.ok(
    tail.indexOf('if (error.kind === "refused")') <
      tail.indexOf('openModal({ type: "error2", error: error.message });'),
  );
  // The protected path never mentions a timer
  const sendProtected = code(
    functionBody(
      COMPOSITION,
      "async function sendProtectedMessage(useContent: unknown) {",
    ),
  );
  assert.ok(!/disappear|timer|Timer/.test(sendProtected), sendProtected);
});

test("Composition: a timer picked where it cannot be carried stops the send before the draft is touched", () => {
  // Round 2 (re-review MAJOR): the pick is kept where the timer shows
  // disabled, so a send with it opens the reason instead of going to the
  // bridge (which would refuse it) with the draft already popped
  const send = code(
    functionBody(
      COMPOSITION,
      "async function sendMessage(useContent?: unknown) {",
    ),
  );
  const early = send.indexOf("if (stopForBlockedTimer()) return;");
  const late = send.indexOf(
    "if (props.channel.id === timedChannelId && stopForBlockedTimer()) return;",
  );
  assert.ok(early > 0, "no stop at the press");
  assert.ok(late > early, "no stop after the waits");
  assert.equal((send.match(/stopForBlockedTimer\(\)/g) ?? []).length, 2);
  // At the press: before the draft is first written (emoticon expansion)
  // and before the first native wait
  assert.ok(early < send.indexOf("expandDraftEmoticon(rawContent)"));
  assert.ok(early < send.indexOf("await e2ee.sendModeNow(peer)"));
  // After the waits, and before anything is taken from the draft or sent
  assert.ok(
    late > send.indexOf("await e2ee.sendModeNowFor(group, { proof: true })"),
  );
  for (const next of [
    "stopTyping();",
    "armPlainDisappear",
    "state.draft.sendDraft(",
    "props.channel.sendMessage(useContent)",
  ]) {
    assert.ok(late < send.indexOf(next), next);
  }
  assert.equal(
    code(
      functionBody(COMPOSITION, "function stopForBlockedTimer(): boolean {"),
    ),
    "if (state.draft.draftTimer(props.channel.id) === null) return false; " +
      "if (!disappearBlocked()) return false; " +
      "setShowBlockedReason(true); return true;",
  );
});

test("Composition: the four strings, literal, with a bare {name}", () => {
  const all = code(COMPOSITION);
  for (const msg of [
    "t`Disappearing messages need the latest Sloga on both sides.`",
    "t`${name} needs to update Sloga before timed messages work here.`",
    "t`This message could not be sent with a timer.`",
    "t`Timed messages are not available on this device yet.`",
  ]) {
    assert.equal(all.split(msg).length - 1, 1, msg);
  }
  const words = code(functionBody(COMPOSITION, "function timedRefusalText("));
  // Round 2: while a timer is still picked, the words name the way out
  assert.ok(
    words.startsWith(
      "const wayOut = state.draft.draftTimer(channel.id) !== null;",
    ),
    words,
  );
  assert.ok(
    words.includes(
      'case "peer_update": return peerUpdateText(channel, wayOut, oneDevice);',
    ),
  );
  assert.ok(
    words.includes(
      'case "device": return wayOut ? t`Timed messages are not available on this device yet. Turn off the timer to send it now.` : t`Timed messages are not available on this device yet.`;',
    ),
  );
  const peer = code(functionBody(COMPOSITION, "function peerUpdateText("));
  assert.ok(
    peer.includes(
      "if (wayOut) { return name ? t`${name} needs to update Sloga before timed messages work here. Turn off the timer to send it now.` : t`Disappearing messages need the latest Sloga on both sides. Turn off the timer to send it now.`; }",
    ),
    peer,
  );
  // Round 3: one device of several, named by the refusal, says so; the
  // one-device words come first, so they win over the general ones
  const one = peer.indexOf(
    "if (oneDevice && wayOut) { return name ? t`One of ${name}'s devices needs to update Sloga before timed messages work here. Turn off the timer to send it now.` : t`One of their devices needs to update Sloga before timed messages work here. Turn off the timer to send it now.`; } " +
      "if (oneDevice) { return name ? t`One of ${name}'s devices needs to update Sloga before timed messages work here.` : t`One of their devices needs to update Sloga before timed messages work here.`; }",
  );
  assert.ok(one >= 0, peer);
  assert.ok(one < peer.indexOf("if (wayOut) {"));
  assert.ok(
    words.includes(
      'case "timer": return t`This message could not be sent with a timer.`;',
    ),
  );
  assert.ok(
    code(COMPOSITION).includes(
      'timedRefusalText( disappearBlocked() === "peer_lacks" ? "peer_update" : "device", props.channel, );',
    ),
  );
  // fe_fix: the reason panel's button and the untimed refusal, literal
  for (const msg of [
    "{t`Turn off timer`}",
    "t`The message could not be encrypted as asked. Nothing was sent.`",
  ]) {
    assert.equal(all.split(msg).length - 1, 1, msg);
  }
});

test("IconButton: aria-disabled reaches the button and dims it; isDisabled looks as before", () => {
  const src = readFileSync(
    process.env.DISAPPEAR_ICON_BUTTON_TSX ||
      new URL(
        "../../../../components/ui/components/design/IconButton.tsx",
        import.meta.url,
      ),
    "utf8",
  );
  // Passed through to the <button>, not swallowed by createButton
  assert.ok(
    src.includes(
      '"role" | "tabIndex" | "aria-selected" | "aria-disabled" | "style"',
    ),
  );
  const passthrough = code(
    src.slice(
      src.indexOf("const [passthrough, propsRest] = splitProps(props, ["),
      src.indexOf("]);", src.indexOf("const [passthrough")),
    ),
  );
  assert.ok(passthrough.includes('"aria-disabled",'), passthrough);
  assert.ok(src.includes("{...passthrough}"));
  // Dimmed through the token every variant reads (`--colour`), by an
  // attribute selector that outranks a variant's own `--colour`
  const rule = code(
    src.slice(
      src.indexOf('"&[aria-disabled=true]": {'),
      src.indexOf("},", src.indexOf('"&[aria-disabled=true]": {')) + 2,
    ),
  );
  assert.equal(
    rule,
    '"&[aria-disabled=true]": { "--colour": ' +
      '"color-mix(in srgb, 38% var(--md-sys-color-on-surface), transparent)", ' +
      'cursor: "not-allowed", },',
  );
  // `isDisabled` callers keep exactly the look they had: the compound
  // disabled styles are untouched (two `--color` blocks, as on main)
  assert.equal(src.split('"--color":').length - 1, 2);
  assert.equal(
    src.split('cursor: "not-allowed",').length - 1,
    2,
    "the disabled variant's and the aria rule's",
  );
});

// ---- The plain-chat timer (fe_fix item 1) -------------------------------------

/** A client's messageCreate, timers on a hand-wound clock, and deletes */
function plainHarness(encrypted: Set<string> = new Set()) {
  const listeners = new Set<(m: Module.PlainDisappearMessage) => void>();
  const timers = new Map<number, { at: number; fn: () => void }>();
  const deleted: string[] = [];
  let now = 0;
  let next = 1;
  const message = (
    id: string,
    over: Partial<Module.PlainDisappearMessage> = {},
  ) => ({
    id,
    channelId: "C1",
    authorId: "ME",
    delete: async () => void deleted.push(id),
    ...over,
  });
  const arm = (seconds = 5) =>
    mod.armPlainDisappear({
      on: (fn) => void listeners.add(fn),
      off: (fn) => void listeners.delete(fn),
      channelId: "C1",
      userId: "ME",
      seconds,
      wasEncrypted: (id) => encrypted.has(id),
      setTimer: (fn, ms) => {
        const id = next++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer: (id) => void timers.delete(id as number),
    });
  const emit = (m: Module.PlainDisappearMessage) => {
    for (const fn of [...listeners]) fn(m);
  };
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > now) continue;
      timers.delete(id);
      t.fn();
    }
    await Promise.resolve();
  };
  return { listeners, deleted, message, arm, emit, advance, encrypted };
}

test("plain chat: one's own next message here is deleted after the timer, as before", async () => {
  const h = plainHarness();
  h.arm(5);
  // Someone else's message, or one in another channel, is not it
  h.emit(h.message("A", { authorId: "THEM" }));
  h.emit(h.message("B", { channelId: "C2" }));
  assert.equal(h.listeners.size, 1);
  h.emit(h.message("MINE"));
  assert.equal(h.listeners.size, 0, "listens for one message only");
  await h.advance(4_999);
  assert.deepEqual(h.deleted, []);
  await h.advance(1);
  assert.deepEqual(h.deleted, ["MINE"]);
  // And it stops listening after 15 s when nothing came back
  const late = plainHarness();
  late.arm(5);
  await late.advance(mod.PLAIN_DISAPPEAR_LISTEN_MS);
  assert.equal(late.listeners.size, 0);
  late.emit(late.message("LATE"));
  await late.advance(60_000);
  assert.deepEqual(late.deleted, []);
});

test("plain DM upgraded on send, with a timer: no server delete, ever", async () => {
  // Encrypted when it comes back: the core has the timer
  const h = plainHarness(new Set(["ENC"]));
  h.arm(5);
  h.emit(h.message("ENC"));
  assert.equal(h.listeners.size, 0, "the listener goes with it");
  await h.advance(3_600_000);
  assert.deepEqual(h.deleted, [], "never deleted through the server");
  // Not yet known as encrypted when it came back, but by the delete (the
  // core has since removed it, trust and all: `wasEncryptedMessage` still
  // says so)
  const later = plainHarness();
  later.arm(5);
  later.emit(later.message("LATER"));
  later.encrypted.add("LATER");
  await later.advance(5_000);
  assert.deepEqual(later.deleted, []);
});

test("a refused timed send: the listener goes, the next own message is untouched", async () => {
  const h = plainHarness();
  const disarm = h.arm(5);
  // The send failed or was refused before anything came back
  disarm();
  assert.equal(h.listeners.size, 0);
  h.emit(h.message("NEXT"));
  await h.advance(60_000);
  assert.deepEqual(h.deleted, [], "the next message is not taken");
  // Disarmed after it came back: a delete not yet sent is cancelled
  const after = plainHarness();
  const off = after.arm(5);
  after.emit(after.message("CAME"));
  off();
  await after.advance(60_000);
  assert.deepEqual(after.deleted, []);
});
