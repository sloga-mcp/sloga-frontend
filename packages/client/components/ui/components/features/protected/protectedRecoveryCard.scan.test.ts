// Spec for the owner recovery card, run with Node's built-in runner from
// packages/client:
//   node --conditions=browser --test components/ui/components/features/protected/protectedRecoveryCard.scan.test.ts
//
// ProtectedRecoveryCard.tsx imports Solid, lingui and the UI kit, so Node
// cannot load it. Its rules sit in one marked region without imports, which
// this spec cuts out and runs on the real `recoveryOffer`'s answers; the
// wiring is checked by scanning the rest with comments removed.
//
//  C1  what the card shows for every offer: a button that signs or sends
//      only for `recover` and `resume`, never while a run goes on, never
//      where another device manages the channel;
//  C2  the ordinary change of the owner's devices is kept back exactly where
//      the card has that button or shows a run, and every screen leaves out
//      what the one shared reading says;
//  C3  a run and a discard start from a click only, re-checked;
//  C4  every way a run ends is shown, but a cancel and what the channel's
//      own notice says; with no card on screen it is a toast;
//  C5  the review screen gets the run's request and its answer goes back;
//  C6  no id and no error message is ever shown;
//  C7  native buttons, string-tag styled only; the one offer reading.
//
// `PROTECTED_RECOVERY_CARD_FILE` points at another copy (a known-bad
// control); it must fail.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type RecoveryOffer,
  type RecoveryOfferInputs,
  recoveryCovers,
  recoveryOffer,
} from "../../../../client/protectedResecurePolicy.ts";
import type { RecoveryResult } from "../../../../client/protectedTextTypes.ts";

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT = resolve(here, "../../../../..");
const source = readFileSync(
  process.env.PROTECTED_RECOVERY_CARD_FILE ||
    join(here, "ProtectedRecoveryCard.tsx"),
  "utf8",
);
const BEGIN = "// protected-pure:begin";
const END = "// protected-pure:end";

interface Model {
  shown: boolean;
  running: boolean;
  body: string | null;
  start: boolean;
  discard: boolean;
  check: boolean;
  notice: boolean;
  dismiss: boolean;
}
interface Rules {
  recoveryCardModel(i: {
    offer: RecoveryOffer;
    running: boolean;
    notice: string | null;
  }): Model;
  recoveryOutcomeKept(result: RecoveryResult): boolean;
}

async function loadRules(): Promise<Rules> {
  const from = source.indexOf(BEGIN);
  const to = source.indexOf(END);
  assert.ok(from !== -1 && to > from, "protected-pure region missing");
  const region = source.slice(from, to);
  assert.ok(!/^\s*import\s/m.test(region), "the region must not import");
  const out = join(mkdtempSync(join(tmpdir(), "recovery-card-")), "card.mjs");
  writeFileSync(out, stripTypeScriptTypes(region, { mode: "strip" }));
  return (await import(pathToFileURL(out).href)) as Rules;
}
const { recoveryCardModel, recoveryOutcomeKept } = await loadRules();

/** Drop block, JSX-block and whole-line comments so prose never counts. */
const strip = (s: string) =>
  s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
const CODE = strip(source.slice(0, source.indexOf(BEGIN)));

const RUNNING: RecoveryOffer = { kind: "running" };
/** Every offer but the one of a run. */
const OFFERS: RecoveryOffer[] = [
  { kind: "none" },
  { kind: "old" },
  { kind: "recover" },
  { kind: "resume", discardable: true },
  { kind: "resume", discardable: false },
  { kind: "finish_change" },
  { kind: "change_unsettled" },
  { kind: "no_group" },
  { kind: "no_group_yet" },
  { kind: "other_device", devices: [{ deviceId: "D2", name: "Laptop" }] },
  { kind: "other_device", devices: [] },
];

test("C1 the button that signs or sends: recover and resume only", () => {
  for (const offer of OFFERS) {
    const m = recoveryCardModel({ offer, running: false, notice: null });
    const acts = offer.kind === "recover" || offer.kind === "resume";
    assert.equal(m.start, acts, offer.kind);
    assert.equal(
      m.discard,
      offer.kind === "resume" && offer.discardable,
      offer.kind,
    );
    // A stored change with no buttons of its own can be checked from here.
    assert.equal(m.check, offer.kind === "change_unsettled", offer.kind);
    // `old` keeps the button its screens always had, so the card is empty.
    const shown = offer.kind !== "none" && offer.kind !== "old";
    assert.equal(m.shown, shown, offer.kind);
    assert.equal(m.body, shown ? offer.kind : null, offer.kind);
    assert.equal(m.running, false);
  }
});

test("C1 while a run goes on: its line and no button at all", () => {
  // The view says so, or a card has just started it.
  const running = [
    [RUNNING, false],
    ...[RUNNING, ...OFFERS].map((offer) => [offer, true]),
  ] as [RecoveryOffer, boolean][];
  for (const [offer, started] of running) {
    for (const notice of [null, "other_device"]) {
      assert.deepEqual(recoveryCardModel({ offer, running: started, notice }), {
        shown: true,
        running: true,
        body: null,
        start: false,
        discard: false,
        check: false,
        notice: false,
        dismiss: false,
      });
    }
  }
});

test("C1 another owner change of the channel is no recovery: no running line, no button that works", () => {
  for (const recovery of [{ available: true }, { available: false }]) {
    // Nothing to recover: a protect or a change of members shows no card.
    const offer = recoveryOffer(
      inputs({ serverGroup: null }, { ...recovery, busy: true }),
    );
    const m = recoveryCardModel({ offer, running: false, notice: null });
    assert.deepEqual([m.shown, m.running], [false, false]);
  }
  // The card asks the offer and its own clicks, never the broad flag.
  assert.match(
    CODE,
    /recoveryCardModel\(\{\s*offer: offer\(\),\s*running: working\(\)\.get\(props\.channel\.id\) === "run",\s*notice: /,
  );
  assert.doesNotMatch(CODE, /\?\.running\b/);
  assert.match(
    CODE,
    /const blocked = \(\) =>\s*props\.disabled === true \|\|\s*card\(\)\.running \|\|\s*working\(\)\.has\(props\.channel\.id\) \|\|\s*recovery\(\)\?\.busy === true;/,
  );
});

test("C1 what a recovery waits for shows with no offer too, never where the offer says it", () => {
  const notice = "wait_until_tomorrow";
  for (const offer of OFFERS) {
    const m = recoveryCardModel({ offer, running: false, notice });
    assert.equal(
      m.notice,
      ["none", "recover", "resume"].includes(offer.kind),
      offer.kind,
    );
    if (offer.kind === "none") assert.equal(m.shown, true);
  }
});

test("C1 a recovery that another list overtook is said whatever is offered, and never beside a run", () => {
  const notice = "superseded";
  for (const offer of [...OFFERS, { kind: "old" } as RecoveryOffer]) {
    const m = recoveryCardModel({ offer, running: false, notice });
    assert.equal(m.shown, true, offer.kind);
    assert.equal(m.notice, true, offer.kind);
    const without = recoveryCardModel({ offer, running: false, notice: null });
    assert.equal(m.start, without.start, offer.kind);
    assert.equal(m.body, without.body, offer.kind);
    // It has been read: only this one can be taken off.
    assert.equal(m.dismiss, true, offer.kind);
    for (const other of [null, "other_device", "wait_until_tomorrow"]) {
      const o = recoveryCardModel({ offer, running: false, notice: other });
      assert.equal(o.dismiss, false, offer.kind);
    }
  }
  const m = recoveryCardModel({ offer: RUNNING, running: false, notice });
  assert.equal(m.notice, false);
  assert.equal(m.dismiss, false);
  // Over: gone with the screen that showed it, not before.
  assert.match(
    CODE,
    /onCleanup\(\(\) => \{[\s\S]{0,200}if \(\s*notice\?\.kind === "superseded" &&\s*notice\.over === true &&\s*noticeText\(\) !== null\s*\) \{\s*ui\(\)\?\.dismissRecoveryNotice\(props\.channel\.id\);/,
  );
  // The keyboard goes on from the card, or from what is around it.
  const dismiss = CODE.slice(CODE.indexOf("function dismiss() {"));
  assert.match(
    dismiss,
    /^function dismiss\(\) \{\s*const around = box\?\.parentElement;\s*const held = box\?\.contains\(box\.ownerDocument\.activeElement\) === true;\s*ui\(\)\?\.dismissRecoveryNotice\(props\.channel\.id\);\s*if \(!held\) return;\s*const next = box\?\.isConnected \? box : around;\s*if \(!next\?\.isConnected\) return;\s*if \(!next\.hasAttribute\("tabindex"\)\) next\.tabIndex = -1;\s*next\.focus\(/,
  );
  assert.ok(CODE.includes("<Card ref={box} "));
  // Said to a screen reader as well.
  assert.match(
    CODE,
    /<Show when=\{noticeText\(\)\}>\s*\{\(text\) => <span role="status">\{text\(\)\}<\/span>\}\s*<\/Show>\s*<Show when=\{card\(\)\.dismiss\}>\s*<button\s*type="button"\s*class=\{quietButtonClass\}\s*onClick=\{dismiss\}\s*>\s*\{recoveryCopy\.dismiss\(\)\}/,
  );
});

/** The bridge's reading of one channel, as `resecureInputs` hands it on. */
function inputs(
  over: Record<string, unknown> = {},
  recovery: Record<string, unknown> = {},
): RecoveryOfferInputs {
  return {
    serverGroup: {
      signer_lost: {
        cause: "device_revoked",
        user_id: "U1",
        device_id: "D-GONE",
      },
    },
    selfUserId: "U1",
    selfDeviceId: "D-HERE",
    seats: null,
    recovery: {
      available: true,
      running: false,
      busy: false,
      stored: "none",
      seatChange: false,
      resume: false,
      discardable: false,
      ownDevices: [{ deviceId: "D-HERE", name: null }],
      noGroup: false,
      firstGroup: null,
      signerGone: false,
      notice: null,
      ...recovery,
    },
    ...over,
  } as unknown as RecoveryOfferInputs;
}

test("C2 the ordinary change of the owner's devices is hidden exactly where the card can recover", () => {
  for (const offer of [RUNNING, ...OFFERS]) {
    const m = recoveryCardModel({ offer, running: false, notice: null });
    assert.equal(
      recoveryCovers(offer).ownerDevices,
      m.start || m.running,
      offer.kind,
    );
  }
  // Read from the real rule: another device manages the channel, so there is
  // nothing to recover here and the ordinary change stays.
  const other = recoveryOffer(
    inputs({}, { notice: { kind: "other_device", deviceIds: ["D-LAPTOP"] } }),
  );
  assert.equal(other.kind, "other_device");
  assert.equal(recoveryCovers(other).ownerDevices, false);
  const m = recoveryCardModel({ offer: other, running: false, notice: null });
  assert.deepEqual([m.shown, m.start, m.discard], [true, false, false]);
  const recover = recoveryOffer(inputs());
  assert.equal(recover.kind, "recover");
  assert.equal(recoveryCovers(recover).ownerDevices, true);
  // Nothing the owner saw go away comes back while the run goes on, whether
  // it was started fresh or resumed.
  for (const before of [{}, { stored: "recovery", resume: true }]) {
    const run = recoveryOffer(inputs({}, { ...before, running: true }));
    const start = recoveryCovers(recoveryOffer(inputs({}, before)));
    const during = recoveryCovers(run);
    assert.equal(run.kind, "running");
    assert.deepEqual(during, {
      signerLine: true,
      ownerDevices: true,
      storedChange: true,
    });
    for (const key of ["signerLine", "ownerDevices", "storedChange"] as const) {
      if (start[key]) assert.equal(during[key], true, key);
    }
  }
  // An unread listing takes no other device for this one.
  assert.equal(
    recoveryOffer(inputs({ serverGroup: null }, { ownDevices: null })).kind,
    "none",
  );
});

test("C2 every screen hides by that one reading and nothing else", () => {
  for (const file of [
    "components/app/interface/settings/channel/protected/ProtectedChannelSettings.tsx",
    "components/modal/modals/ProtectedSeatPicker.tsx",
  ]) {
    const screen = strip(readFileSync(join(CLIENT, file), "utf8"));
    const from = screen.indexOf("const revoked = () => {");
    const revoked = screen.slice(from, screen.indexOf("\n  };\n", from));
    assert.match(
      revoked,
      /^const revoked = \(\) => \{\s*if \(covered\(\)\.ownerDevices\) return false;\s*const r = /,
      file,
    );
    assert.doesNotMatch(revoked, /recovery\(\)/, file);
    assert.match(
      screen,
      /const covered = \(\) => recoveryCovers\(recovery\(\)\);/,
      file,
    );
    // The box about a stored change, by the same reading.
    const box = screen.lastIndexOf(
      "<Show",
      screen.indexOf("data-stored-change"),
    );
    assert.match(
      screen.slice(box, screen.indexOf("data-stored-change")),
      /!covered\(\)\.storedChange &&/,
      file,
    );
    assert.equal(screen.match(/covered\(\)/g)?.length, 2, file);
  }
  const pill = strip(
    readFileSync(
      join(CLIENT, "src/interface/channels/ProtectedChannelPill.tsx"),
      "utf8",
    ),
  );
  assert.match(
    pill,
    /const signerLost = \(\) =>\s*recoveryCovers\(recovery\(\)\)\.signerLine \? null : pillSignerLost\(view\(\)\);/,
  );
});

test("C3 a run and a discard start from a click, and are checked again there", () => {
  assert.equal(CODE.match(/\.recoverChannel\(/g)?.length, 1);
  assert.equal(CODE.match(/\.cancelPendingSeats\(/g)?.length, 1);
  assert.match(
    CODE,
    /async function start\(\) \{\s*const api = ui\(\);\s*const channel = props\.channel;\s*const kind = offer\(\)\.kind;\s*if \(!api \|\| blocked\(\) \|\| \(kind !== "recover" && kind !== "resume"\)\) return;/,
  );
  assert.match(
    CODE,
    /if \(!api \|\| blocked\(\) \|\| !card\(\)\.discard\) return;/,
  );
  assert.equal(CODE.match(/\.settleStoredChange\(/g)?.length, 1);
  assert.match(
    CODE,
    /if \(!api \|\| blocked\(\) \|\| !card\(\)\.check\) return;/,
  );
  // Each button shows for its own flag and waits while something runs.
  for (const flag of ["start", "discard", "check"]) {
    assert.match(
      CODE,
      new RegExp(
        `<Show when=\\{card\\(\\)\\.${flag}\\}>\\s*<button\\s+type="button"\\s+class=\\{\\w+\\}\\s+disabled=\\{blocked\\(\\)\\}\\s+onClick=\\{\\(\\) => void ${flag}\\(\\)\\}`,
      ),
      flag,
    );
  }
  for (const call of ["start()", "discard()", "check()"]) {
    const uses = CODE.split(`void ${call}`).length - 1;
    assert.equal(uses, 1, call);
    assert.ok(CODE.includes(`onClick={() => void ${call}}`), call);
  }
  for (const auto of ["onMount", "createEffect", "setTimeout", "setInterval"]) {
    assert.ok(!CODE.includes(auto), `${auto} in the card`);
  }
  // The answer of an older bridge may be a value, a newer one's a promise.
  assert.match(CODE, /await api\.cancelPendingSeats\(id\)/);
});

test("C4 every end of a run is shown somewhere, but a cancel", () => {
  const kept = (r: unknown) => recoveryOutcomeKept(r as RecoveryResult);
  for (const kind of [
    "done",
    "busy",
    "not_needed",
    "asked_to_join",
    "changed",
  ]) {
    assert.equal(kept({ kind }), true, kind);
  }
  assert.equal(kept({ kind: "pending", why: "network" }), true);
  assert.equal(kept({ kind: "pending", why: "read_back" }), true);
  assert.equal(kept({ kind: "cancelled" }), false);
  // The offer says it from then on, and stops when it is not true any more.
  assert.equal(kept({ kind: "no_group" }), false);
  assert.match(
    CODE,
    /<Match when=\{card\(\)\.body === "no_group"\}>\s*<span>\{recoveryCopy\.noGroup\(\)\.why\}<\/span>\s*<ol class=\{stepsClass\}>\s*<For each=\{recoveryCopy\.noGroup\(\)\.steps\}>\s*\{\(step\) => <li>\{step\}<\/li>\}\s*<\/For>\s*<\/ol>\s*<span>\{recoveryCopy\.noGroup\(\)\.after\}<\/span>\s*<\/Match>/,
  );
  assert.match(
    CODE,
    /<Match when=\{card\(\)\.body === "no_group_yet"\}>\s*<span role="status">\{recoveryCopy\.noGroupYet\(\)\}<\/span>/,
  );
  assert.equal(kept({ kind: "superseded" }), false);
  // These three are notices on the channel's view as well.
  assert.equal(kept({ kind: "pending", why: "handovers_changed" }), false);
  assert.equal(kept({ kind: "other_device", deviceIds: ["D2"] }), false);
  assert.equal(
    kept({ kind: "wait_until_tomorrow", retryAfterMs: null }),
    false,
  );
  // Another device won and the server named none: the notice ends with the
  // next refresh, which reads that device's list, so the card says it. Not
  // twice while the offer still does.
  assert.equal(kept({ kind: "other_device", deviceIds: [] }), true);
  const won = recoveryOffer(
    inputs({
      serverGroup: null,
      seats: {
        list: { signer_user_id: "U1", signer_device_id: "D-HERE" },
      },
    }),
  );
  assert.equal(won.kind, "none", "the notice is gone and nothing is offered");
  assert.match(
    CODE,
    /saidBy:\s*result\.kind === "other_device" \? "other_device" : undefined,/,
  );
  assert.match(
    CODE,
    /if \(o\.saidBy !== undefined\) \{\s*if \(o\.saidBy === offer\(\)\.kind\) return null;\s*if \(o\.saidBy === recovery\(\)\?\.notice\?\.kind\) return null;\s*\}/,
  );
  // A failure always has a line.
  assert.match(
    CODE,
    /\} catch \(error\) \{\s*const answer = protectedNoticeForError\(error, \{ op: "owner" \}\);\s*const text = recoveryFailureCopy\(answer, error, channel\.inPinnedServer\);/,
  );
  assert.equal(CODE.split("channel.inPinnedServer").length - 1, 3);
  // A line about a recovery that is still out ends with it.
  assert.match(
    CODE,
    /return o\.whileStored && recovery\(\)\?\.stored !== "recovery" \? null : o;/,
  );
  // Another sign-in never sees the last one's result.
  assert.match(
    CODE,
    /if \(o === undefined \|\| o\.bridge !== ui\(\) \|\| card\(\)\.running\) return null;/,
  );
});

test("C4 with no card of the channel on screen a result is a toast that names the channel", () => {
  // Opening the review closes the header panel, and the card with it.
  assert.match(
    CODE,
    /const shows = \(\) => props\.channel\.id;\s*cards\.add\(shows\);\s*onCleanup\(\(\) => \{\s*cards\.delete\(shows\);/,
  );
  const tell = CODE.slice(CODE.indexOf("function tell("));
  assert.match(
    tell,
    /^function tell\(channel: Channel, result: Outcome, keep = true\) \{\s*if \(keep\) setOutcome\(channel\.id, result\);\s*if \(result\.bridge !== ui\(\)\) return;\s*if \(\[\.\.\.cards\]\.some\(\(channelId\) => channelId\(\) === channel\.id\)\) return;\s*snackbar\.show\(\{\s*message: recoveryCopy\.toast\(channel\.name \?\? "", result\.text\),/,
  );
  // Every result goes through it: a cancel has no text, and what the view's
  // notice keeps is said once and not kept here.
  assert.match(
    CODE,
    /if \(text !== null\) \{\s*tell\(\s*channel,\s*\{[^}]*\},\s*recoveryOutcomeKept\(result\),\s*\);/,
  );
  assert.equal(CODE.match(/\btell\(/g)?.length, 7);
  // Set elsewhere only to clear it.
  assert.deepEqual(
    [...CODE.matchAll(/setOutcome\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)]
      .map((m) => m[1])
      .filter((args) => !/, null$/.test(args)),
    ["channelId: string, outcome: Outcome | null", "channel.id, result"],
  );
});

test("C5 the review screen gets the run's request and its answer goes back", () => {
  assert.match(
    CODE,
    /const review: RecoveryReviewer = \(request\) =>\s*new Promise\(\(answer\) =>\s*openModal\(\{\s*type: "protected_recovery_review",\s*channel,\s*request,\s*answer,\s*\}\),\s*\);/,
  );
  assert.match(CODE, /await api\.recoverChannel\(channel\.id, review\)/);
});

test("C6 no id and no error message is shown", () => {
  const jsx = CODE.slice(CODE.indexOf("  return (\n    <Show"));
  assert.doesNotMatch(jsx, /\b(?:deviceId|user_id|device_id)\b|\.id\}/);
  assert.doesNotMatch(CODE, /\.message\b/);
  // A device goes to the copy as its name or as null, which reads as one
  // without a name.
  assert.match(
    CODE,
    /recovery\(\)\?\.ownDevices\?\.find\(\(d\) => d\.deviceId === deviceId\)\?\.name \?\? null;/,
  );
});

test("C6 the device is said to be gone from the list only when the list was read and lacks it", () => {
  assert.match(
    CODE,
    /noticeCopy\("signer_gone", null, null, null, \{\s*ownerUser: true,\s*signerUnlisted: readSignerUnlisted\(ui\(\), props\.channel\.id\),\s*\}\)/,
  );
  assert.match(
    CODE,
    /export function readSignerUnlisted\([^)]*\): boolean \{\s*if \(!api \|\| typeof api\.resecureInputs !== "function"\) return false;\s*try \{\s*return signerUnlisted\(api\.resecureInputs\(channelId\)\);\s*\} catch \{\s*return false;/,
  );
});

test("C7 native buttons, string-tag styled, no use:floating, one offer reading", () => {
  assert.equal(CODE.match(/<button\b/g)?.length, 4);
  assert.doesNotMatch(CODE, /<Button\b|use:floating/);
  for (const [, tag] of source.matchAll(/\bstyled\(([^,]+),/g)) {
    assert.match(tag, /^"[a-z]+"$/);
  }
  // Every screen asks readRecoveryOffer; none reads the rule on its own.
  for (const file of [
    "components/app/interface/settings/channel/protected/ProtectedChannelSettings.tsx",
    "components/app/interface/settings/server/ProtectedChannels.tsx",
    "components/modal/modals/ProtectedSeatPicker.tsx",
    "src/interface/channels/ProtectedChannelPill.tsx",
  ]) {
    const screen = strip(readFileSync(join(CLIENT, file), "utf8"));
    assert.ok(!/\brecoveryOffer\(/.test(screen), file);
    assert.equal(screen.match(/\breadRecoveryOffer\(/g)?.length, 1, file);
    assert.equal(screen.match(/<ProtectedRecoveryCard\b/g)?.length, 1, file);
  }
  // The two that only name the way there ask it through the hook.
  assert.match(
    CODE,
    /readRecoveryOffer\(protectedUiOf\(client\(\)\?\.e2ee\), id\)\.kind === "resume"/,
  );
  for (const file of [
    "components/app/interface/channels/text/DraftMessage.tsx",
    "src/interface/channels/text/Composition.tsx",
  ]) {
    const screen = strip(readFileSync(join(CLIENT, file), "utf8"));
    assert.equal(screen.match(/\buseRecoveryStands\(/g)?.length, 1, file);
    assert.ok(!/\breadRecoveryOffer\(|\bprotectedUiOf\(/.test(screen), file);
  }
});
