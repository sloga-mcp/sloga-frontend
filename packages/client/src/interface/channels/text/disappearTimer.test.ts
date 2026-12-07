// Spec for the composer's disappearing-message timer (`disappearTimer.ts`)
// and source pins for its wiring in `Composition.tsx`, which cannot load
// under Node (Solid, lingui, stoat.js). Run from packages/client:
//   node --test --conditions=browser \
//     src/interface/channels/text/disappearTimer.test.ts
// Declared test count: 26 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count). Slice 2 (lane s2_fe): the
// three specs of the deleted plain-chat scheduler are replaced by "the
// client scheduler is gone", "an older server" and "the server-timer words".
// Slice 2 round 3 (lane s2fe3b1): "the gate follows the server's advert"
// is added; the gate reads `ephemeralDmFlag.ts`, not the SDK configuration.
// Round 3 fix (re-review MAJOR): "the server's answer: unknown keeps the
// pick hidden, ..." and "a plain DM's timer is taken at the press" are
// added; the advert has three states and a failure keeps the last answer.
// Round 3 (r3): "a channel switch during a pre-send wait sends nothing".
//
// `DISAPPEAR_TIMER_TS=<path>` loads another copy of the module,
// `DISAPPEAR_COMPOSITION_TSX=<path>` scans another copy of the composer,
// `DISAPPEAR_ICON_BUTTON_TSX=<path>` another IconButton.tsx and
// `EPHEMERAL_DM_FLAG_TS=<path>` loads another copy of the advert's store
// (for failing controls).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createComputed, createRoot } from "solid-js";

import type * as FlagModule from "../../../../components/client/ephemeralDmFlag.ts";

import type * as Module from "./disappearTimer.ts";

const mod: typeof Module = await import(
  process.env.DISAPPEAR_TIMER_TS
    ? pathToFileURL(process.env.DISAPPEAR_TIMER_TS).href
    : "./disappearTimer.ts"
);
const { disappearGate, dropsChoice, timedRefusalCopy } = mod;

const flagMod: typeof FlagModule = await import(
  process.env.EPHEMERAL_DM_FLAG_TS
    ? pathToFileURL(process.env.EPHEMERAL_DM_FLAG_TS).href
    : "../../../../components/client/ephemeralDmFlag.ts"
);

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
    ephemeralDm: true,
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

/**
 * The plain route's rule from Slice 2: the old rule, and only in a 1:1
 * direct message on a server that takes the timer (it deletes the message;
 * nothing on this device does any more)
 */
function plainRule(i: Input): boolean {
  return i.dm && i.ephemeralDm === true && oldRule(i);
}

// ---- The gate ---------------------------------------------------------------

// Re-pinned (Slice 2, item 1): the plain route was the old rule in every
// chat, enforced by the tab scheduler. The scheduler is deleted and the
// server enforces the timer in 1:1 direct messages only, so the plain route
// is the old rule there, on a server that says it takes the timer.
test("plain route: the old rule, only in a 1:1 DM on a server that takes the timer; the native layer is never asked", () => {
  let checked = 0;
  for (const dm of [true, false]) {
    for (const mode of MODES) {
      for (const plaintextBlocked of [true, false]) {
        for (const protectedHidden of [true, false]) {
          for (const modeKnown of [true, false]) {
            for (const ephemeralDm of [true, false, undefined]) {
              const i = input({
                dm,
                mode,
                plaintextBlocked,
                protectedHidden,
                modeKnown,
                ephemeralDm,
              });
              // The encrypted DM is its own route (tested below)
              if (dm && mode === "encrypt" && !protectedHidden) continue;
              const gate = disappearGate(i);
              const at = JSON.stringify({
                dm,
                mode,
                plaintextBlocked,
                protectedHidden,
                ephemeralDm,
              });
              assert.equal(gate.kind === "offered", plainRule(i), at);
              if (gate.kind === "offered") {
                assert.equal(gate.route, "plain", at);
              }
              assert.notEqual(gate.kind, "disabled", `disabled: ${at}`);
              checked++;
            }
          }
        }
      }
    }
  }
  // Round 3: the advert has a third value, "not answered yet" (undefined)
  assert.equal(checked, 2 * MODES.length * 2 * 2 * 2 * 3 - 2 * 2 * 3);
});

// Round 3 (re-review MAJOR): the advert has three states. Only "off" (the
// server answered and does not take the timer) drops a pick; "not answered
// yet" keeps it hidden, so a failed or slow `GET /` never clears the timer
// of an open direct message.
test("the server's answer: unknown keeps the pick hidden, off drops it, on offers it", () => {
  for (const mode of [undefined, "unencrypted"]) {
    const unknown = disappearGate(input({ mode, ephemeralDm: undefined }));
    assert.deepEqual(unknown, { kind: "hidden", keepChoice: true }, mode);
    assert.equal(dropsChoice(unknown), false, mode);

    const off = disappearGate(input({ mode, ephemeralDm: false }));
    assert.deepEqual(off, { kind: "hidden", keepChoice: false }, mode);
    assert.equal(dropsChoice(off), true, mode);

    assert.deepEqual(disappearGate(input({ mode, ephemeralDm: true })), {
      kind: "offered",
      route: "plain",
    });
  }
  // Unknown changes nothing where the plain route is closed anyway: a group,
  // a server channel, a blocked or peer-downgraded DM, withheld plaintext
  for (const over of [
    { dm: false },
    { mode: "blocked" },
    { mode: "peer_downgraded" },
    { plaintextBlocked: true },
  ] as Partial<Input>[]) {
    assert.deepEqual(
      disappearGate(input({ ...over, ephemeralDm: undefined })),
      disappearGate(input({ ...over, ephemeralDm: false })),
      JSON.stringify(over),
    );
  }
  // Re-pinned (Slice 1 ships dark): the encrypted timer waits for the same
  // answer, and an unknown answer keeps its pick hidden there too
  assert.deepEqual(
    disappearGate(encryptedDm({ ok: true }, { ephemeralDm: undefined })),
    { kind: "hidden", keepChoice: true },
  );
});

// Re-pinned (Slice 2, item 1): a plain group and a server channel offered
// the plain route (the tab scheduler deleted there). The server refuses
// `ephemeral` outside 1:1 direct messages, so they never get the timer and
// a pick there is dropped.
test("only a plain 1:1 DM offers the plain route; a group or server channel drops the pick", () => {
  for (const over of [
    { dm: true, mode: undefined },
    { dm: true, mode: "unencrypted" },
  ] as Partial<Input>[]) {
    assert.deepEqual(disappearGate(input(over)), {
      kind: "offered",
      route: "plain",
    });
  }
  for (const over of [
    { dm: false, mode: undefined },
    { dm: false, mode: "unencrypted" },
    { dm: false, mode: undefined, modeKnown: false },
  ] as Partial<Input>[]) {
    const gate = disappearGate(input(over));
    assert.deepEqual(gate, { kind: "hidden", keepChoice: false });
    assert.equal(dropsChoice(gate), true, JSON.stringify(over));
  }
});

// Re-pinned (Slice 1 ships dark): the encrypted route followed the core
// alone. It now also waits for the server's `ephemeral_dm` switch, so one
// flag turns timed messages on in plain and encrypted DMs together.
test("an older server or the switch off: both DM timers hidden and the pick dropped", () => {
  for (const mode of [undefined, "unencrypted"]) {
    const gate = disappearGate(input({ mode, ephemeralDm: false }));
    assert.deepEqual(gate, { kind: "hidden", keepChoice: false }, mode);
    assert.equal(dropsChoice(gate), true, mode);
  }
  const gate = disappearGate(encryptedDm({ ok: true }, { ephemeralDm: false }));
  assert.deepEqual(gate, { kind: "hidden", keepChoice: false });
  assert.equal(dropsChoice(gate), true);
});

test("encrypted DM with the switch off or unknown: hidden, not even disabled, and the core is never asked", () => {
  for (const ephemeralDm of [false, undefined]) {
    const gate = disappearGate(
      input({
        mode: "encrypt",
        plaintextBlocked: true,
        ephemeralDm,
        timed: neverAsked,
      }),
    );
    assert.deepEqual(
      gate,
      { kind: "hidden", keepChoice: ephemeralDm === undefined },
      String(ephemeralDm),
    );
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
    // Slice 2: the server's own word that it takes the timer. Re-pinned
    // (round 3, audit BLOCKER): this pinned
    // `client().ephemeralDmSupported()`, which reads
    // `client.configuration`; the controller puts a local stub there with
    // no `ephemeral_dm`, so it was false in the real app and the plain timer
    // was never offered. Now the reactive advert from a raw `GET /`.
    "ephemeralDm: ephemeralDmAdvertised(),",
    "timed: () => timedSendAvailableOn(e2ee, props.channel),",
  ]) {
    assert.ok(gate.includes(fact), `the gate is not fed ${fact}: ${gate}`);
  }
  // Never the SDK configuration (the stub), by any route
  for (const banned of [
    "configuration",
    "ephemeralDmSupported",
    "ephemeral_dm",
    "client()",
  ]) {
    assert.ok(!gate.includes(banned), `the gate reads ${banned}: ${gate}`);
  }
  const all = code(COMPOSITION);
  assert.ok(!all.includes("ephemeralDmSupported"), "the SDK helper is read");
  assert.ok(!all.includes("ephemeral_dm"), "the wire key is read here");
  assert.ok(
    all.includes(
      "import { ephemeralDmAdvertised, loadEphemeralDmFlag, } from " +
        '"@revolt/client/ephemeralDmFlag";',
    ),
    "the advert is not imported from ephemeralDmFlag.ts",
  );
  // Re-pinned (round 3, re-review MAJOR): the controller asks on every
  // connect (ephemeralDmFlag.test.ts pins that); a direct message composer
  // asks again only while there is no answer yet, never awaited
  const load = COMPOSITION.indexOf(
    "createEffect(() => {\n    if (\n" +
      '      props.channel.type === "DirectMessage" &&',
  );
  assert.ok(load > 0, "no effect that loads the advert");
  assert.equal(
    code(
      COMPOSITION.slice(
        load,
        matchPair(COMPOSITION, COMPOSITION.indexOf("{", load)) + 2,
      ),
    ),
    "createEffect(() => { " +
      'if ( props.channel.type === "DirectMessage" && ' +
      "ephemeralDmAdvertised() === undefined ) { " +
      "void loadEphemeralDmFlag(client().api); } });",
  );
  assert.equal(all.split("loadEphemeralDmFlag(").length - 1, 1);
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

// Round 3 (audit BLOCKER): the gate memo is built the way Composition builds
// it (pinned above), over the advert's real store. The advert answers after
// the composer is up; a memo over a plain read (the SDK configuration)
// would never see it. Re-pinned (round 3 fix, re-review MAJOR): this pinned
// "a refresh that fails closes it again, and the pick goes"; a failure now
// keeps the timer offered and the pick, and only an answer of "off" drops it.
test("Composition: the gate follows the server's advert after mount", async () => {
  const flag = flagMod.createEphemeralDmFlag();
  const answers: unknown[] = [];
  const api: FlagModule.RootConfigApi = {
    get: async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  // Every value the gate takes, pushed by the advert (nothing pulls it)
  const gates: Module.DisappearGate[] = [];
  const waiting = { kind: "hidden", keepChoice: true };
  const offered = { kind: "offered", route: "plain" };
  await createRoot(async (dispose) => {
    createComputed(() =>
      gates.push(disappearGate(input({ ephemeralDm: flag.advertised() }))),
    );
    // Mounted before any answer: not offered, and a pick stays
    assert.deepEqual(gates, [waiting]);
    assert.equal(dropsChoice(gates[0]), false);
    // A first request that fails: still waiting, the pick still stays
    answers.push(new Error("503"));
    await flag.load(api);
    assert.deepEqual(gates, [waiting]);
    // The server says it takes the timer: offered, with no remount
    answers.push({ features: { ephemeral_dm: true } });
    await flag.load(api);
    assert.deepEqual(gates, [waiting, offered]);
    // Refreshes that fail (network, 429, a 200 that is not a root config):
    // still offered, and the pick is never dropped
    for (const failure of [new Error("offline"), new Error("429"), "<html>"]) {
      answers.push(failure);
      await flag.load(api);
    }
    assert.deepEqual(gates, [waiting, offered]);
    assert.equal(dropsChoice(gates[1]), false);
    // The server answers that it no longer takes the timer: hidden, and the
    // pick goes (a send in flight is stopped by the press capture)
    answers.push({ features: { ephemeral_dm: false } });
    await flag.load(api);
    assert.equal(gates.length, 3);
    assert.deepEqual(gates[2], { kind: "hidden", keepChoice: false });
    assert.equal(dropsChoice(gates[2]), true);
    dispose();
  });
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

// Round 3 fix (re-review MAJOR): a plain 1:1 DM takes its timer at the
// press like an encrypted one. The waits before the send (the native mode
// read) are where an "off" answer from the server can clear the pick; the
// message must go with the timer that was showing at the press, or not at
// all.
test("Composition: a plain DM's timer is taken at the press; a change mid-send stops it", () => {
  const send = code(
    functionBody(
      COMPOSITION,
      "async function sendMessage(useContent?: unknown) {",
    ),
  );
  const pressAt = send.indexOf("const timedAtPress =");
  assert.ok(pressAt > 0, "no press capture");
  const press = send.slice(pressAt, send.indexOf(";", pressAt) + 1);
  assert.equal(
    press,
    'const timedAtPress = props.channel.type === "DirectMessage" ' +
      "? state.draft.draftTimer(timedChannelId) : null;",
  );
  // Whatever the mode: no encryption condition on the capture
  assert.ok(!/e2eeMode|encrypt/.test(press), press);
  assert.equal((send.match(/const timedAtPress =/g) ?? []).length, 1);
  // Taken before either wait, compared after both, before anything is sent
  const stop = send.indexOf(
    "if ( timedAtPress !== null && props.channel.id === timedChannelId && " +
      "chosenTimer !== timedAtPress ) {",
  );
  assert.ok(stop > 0, "no stop on a changed pick");
  for (const wait of [
    "await e2ee.sendModeNow(peer)",
    "await e2ee.sendModeNowFor(group, { proof: true })",
  ]) {
    assert.ok(pressAt < send.indexOf(wait), `taken after ${wait}`);
    assert.ok(stop > send.indexOf(wait), `compared before ${wait}`);
  }
  for (const next of [
    "stopTyping();",
    "state.draft.sendDraft(",
    "props.channel.sendMessage(useContent)",
  ]) {
    assert.ok(stop < send.indexOf(next), next);
  }
  // The same words and the same return as the encrypted path
  assert.ok(
    send
      .slice(stop)
      .startsWith(
        "if ( timedAtPress !== null && props.channel.id === timedChannelId && " +
          "chosenTimer !== timedAtPress ) { openModal({ type: " +
          '"error2", error: timedRefusalText("timer", props.channel), }); return; }',
      ),
  );
  // The timer read for the send is the one compared
  assert.ok(
    send.indexOf(
      "const chosenTimer = state.draft.draftTimer(props.channel.id);",
    ) < stop,
  );
});

// Round 3 fix (coordinator, lane s2fe3b1_r3): the DM pre-send guard had no
// "channel moved" return after its native wait, so a switch during
// `sendModeNow(peer)` sent the other channel's draft (one the user never
// pressed Send on) on this direct message's verdict. Both pre-send waits
// now return when the composer moved; the group one was there already.
test("Composition: a channel switch during a pre-send wait sends nothing", () => {
  const send = code(
    functionBody(
      COMPOSITION,
      "async function sendMessage(useContent?: unknown) {",
    ),
  );
  // Direct message: the id is taken before the wait and compared right
  // after its try/catch, before the blocked / peer_downgraded routing
  const dmBlock = send.slice(send.indexOf("if (peer && e2ee) {"));
  assert.ok(
    dmBlock.startsWith(
      "if (peer && e2ee) { const dmChannelId = props.channel.id; " +
        'let mode: Awaited<ReturnType<E2EEBridge["sendModeNow"]>>; ' +
        "try { mode = await e2ee.sendModeNow(peer); } catch {",
    ),
    dmBlock.slice(0, 300),
  );
  const dmGuard = send.indexOf("if (props.channel.id !== dmChannelId) return;");
  assert.ok(dmGuard > 0, "no channel-moved return after the DM wait");
  const dmWait = send.indexOf("await e2ee.sendModeNow(peer)");
  assert.ok(dmGuard > dmWait);
  // Straight after the catch (nothing between the catch's return and it)
  const afterCatch = send.indexOf("Nothing was sent.`, }); return; }", dmWait);
  assert.ok(afterCatch > dmWait, "the DM catch moved");
  assert.equal(
    send.slice(afterCatch).indexOf("} if (props.channel.id !== dmChannelId)"),
    "Nothing was sent.`, }); return; ".length,
  );
  for (const next of [
    'if (mode === "blocked")',
    'if (mode === "peer_downgraded")',
    "stopTyping();",
    "state.draft.sendDraft(",
    "props.channel.sendMessage(useContent)",
  ]) {
    assert.ok(dmGuard < send.indexOf(next), next);
  }
  // Group: the same return after its proof wait
  const groupGuard = send.indexOf("if (props.channel.id !== group.id) return;");
  assert.ok(
    groupGuard >
      send.indexOf("await e2ee.sendModeNowFor(group, { proof: true })"),
  );
  assert.ok(groupGuard < send.indexOf('if (mode === "unconfirmed")'));
  assert.ok(groupGuard < send.indexOf("state.draft.sendDraft("));
});

// Re-pinned (Slice 2, items 2 and 3): this pinned the tab scheduler (armed
// on the plain route, disarmed first in the catch, an authoritative mode
// re-check before arming) and a group-only refusal. The scheduler is
// deleted: the server deletes a plain timed message, so the send path has
// no listener, no timer and no delete; a timer outside a 1:1 DM is refused
// before anything is taken; a timed message the server sent without its
// timer (deleted by Draft) is put in words first in the catch.
test("Composition: no tab scheduler; a timer goes only into a direct message; refusals get words", () => {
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
  // Nothing on this device deletes a sent message, or waits for one
  for (const gone of [
    "armPlainDisappear",
    "disarmTimer",
    "messageCreate",
    "removeListener",
    ".delete(",
    "let timer =",
    "disappearRoute",
    "sendModeNowFor(props.channel",
  ]) {
    assert.ok(!send.includes(gone), `still in the send path: ${gone}`);
  }
  // A 1:1 DM's pick is taken at the press, before the first native wait,
  // and a pick that vanished meanwhile stops the send before the draft is
  // popped: never sent without the timer that was showing. Re-pinned
  // (round 3 fix, re-review MAJOR): this was taken in an encrypted DM only
  // (`&& e2eeMode() === "encrypt"`); a plain DM's pick cleared during the
  // wait (the server answered "off") let that message go out permanent.
  const press = send.indexOf(
    "const timedChannelId = props.channel.id; const timedAtPress = " +
      'props.channel.type === "DirectMessage" ' +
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

  // A timer outside a 1:1 direct message (a group, a server channel) stops
  // after the waits and before anything is taken from the draft or sent:
  // a GIF sent straight to the channel would go untimed
  const outside = send.indexOf(
    'if (chosenTimer !== null && props.channel.type !== "DirectMessage") { ' +
      'openModal({ type: "error2", error: timedRefusalText("timer", props.channel), }); return; }',
  );
  assert.ok(outside > 0, "no refusal outside a direct message");
  assert.ok(
    outside > send.indexOf("await e2ee.sendModeNowFor(group, { proof: true })"),
  );
  assert.ok(outside < send.indexOf("stopTyping();"));
  assert.ok(outside < firstSend);
  assert.ok(outside < send.indexOf("props.channel.sendMessage(useContent)"));

  const tail = send.slice(send.lastIndexOf("} catch (error) {"));
  // Slice 2 item 2: first in the catch, our words for a timed message the
  // server sent without its timer (Draft deleted it, or could not)
  assert.ok(
    tail.startsWith(
      "} catch (error) { if (isTimerNotHonored(error)) { " +
        'openModal({ type: "error2", error: error.deleted ' +
        "? t`This server cannot send disappearing messages yet. The message was deleted.` " +
        ": t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`, }); return; }",
    ),
    tail.slice(0, 400),
  );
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
  // Re-pinned (Slice 2): "armPlainDisappear" left this list with the
  // scheduler it named
  for (const next of [
    "stopTyping();",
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

// ---- The plain-chat timer: gone (Slice 2, item 3) ------------------------------

// Replaces the three specs of `armPlainDisappear` (fe_fix item 1): the
// scheduler took the user's next own message in the channel within 15 s
// and deleted it through the server after the timer, from this tab only.
// The server now takes the timer on a plain 1:1 direct message and deletes
// the message itself, so the scheduler, its listener and its delete are
// deleted. The one client-side delete left is Draft's fail-closed delete of
// a timed send the server did not take (Draft.ephemeral.test.ts).
test("the client scheduler is gone: no export, no listener, no timer, no client delete", () => {
  for (const name of [
    "armPlainDisappear",
    "PLAIN_DISAPPEAR_LISTEN_MS",
    "PlainDisappearMessage",
  ]) {
    assert.equal(name in mod, false, `still exported: ${name}`);
  }
  const helper = readFileSync(
    process.env.DISAPPEAR_TIMER_TS ||
      new URL("./disappearTimer.ts", import.meta.url),
    "utf8",
  );
  const helperCode = code(helper);
  for (const gone of [
    "messageCreate",
    ".delete(",
    "setTimeout",
    "armPlainDisappear",
  ]) {
    assert.ok(!helperCode.includes(gone), `disappearTimer.ts: ${gone}`);
  }
  // Nowhere in the composer: no import, no listener on new messages
  const all = code(COMPOSITION);
  assert.ok(!all.includes("armPlainDisappear"), "the composer arms it");
  assert.ok(!/\.on\(\s*"messageCreate"/.test(all), "a messageCreate listener");
  assert.ok(
    !all.includes("disappearRoute"),
    "the route only the scheduler read",
  );
});

test("Composition: the server-timer words, literal, once each", () => {
  const all = code(COMPOSITION);
  for (const msg of [
    "t`This server cannot send disappearing messages yet. The message was deleted.`",
    "t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`",
  ]) {
    assert.equal(all.split(msg).length - 1, 1, msg);
  }
});
