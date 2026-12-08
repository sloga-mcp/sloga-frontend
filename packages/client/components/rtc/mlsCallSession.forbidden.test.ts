// Session-level specs for `plaintextForbidden`, the session dep that says
// "this call is in an Encrypted only voice channel, so this app may never
// send unencrypted media", on the shared world in
// `mlsCallSession.harness.ts`.
//   node --test --conditions=browser components/rtc/mlsCallSession.forbidden.test.ts
//
// What the file pins. With the dep set, the session has no plain version of
// the call to fall back to:
//  - A and B: a Delivery Service answer of `feature_disabled` (which is a
//    quiet plain call everywhere else) is a loud failure. The state ends
//    `failed`, the mode stays `negotiating`, and the `negotiating` publish
//    gate is held: never released at startup, and asserted again mid-call.
//  - C: `call_full` still asks for the auto-leave, and does not release the
//    `negotiating` gate while the leave is pending.
//  - D: no plaintext confirmation is reachable. `confirmPlaintext` and
//    `confirmLocalPlaintext` do nothing: no native dialog, no interlude, no
//    switch of the send path to unencrypted, and the pause stays.
//  - E: a dep that was left out reads as forbidden (`!== false`).
//  - F: an explicit `false` leaves the normal bring-up as it was, and an
//    Encrypted only call still reaches `e2ee` and releases the gate then.
//
// Why each row has a CONTROL. The forbidden rows mostly assert that
// something did not happen, and a script that never reached the arm would
// pass them too. Each CONTROL runs the same script with the dep `false` and
// asserts what the session does today (a plain call, a released gate, a
// working escape), so the script is shown to reach the arm.
//
// Which `#toPlaintext` call sites are driven: the joiner's join intent (A),
// a commit submit (B1) and the gap refetch (B2). The other three (the
// KeyPackage publish, the create and the KeyPackage claim) have no scripted
// answer in the harness, so no spec here reaches them.
//
// The harness's media binding does not record `setEncryptionEnabled`, so
// `watchEncryptionSwitches` wraps the binding as the world hands it to the
// session and records every call. F and the D CONTROLs prove it sees both
// `true` and `false`.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import {
  type World,
  advance,
  bringUpCreator,
  bringUpJoiner,
  flush,
  GROUP,
  latchLoud,
  newWorld,
  THIRD,
} from "./mlsCallSession.harness.ts";
import type { MlsMediaBinding } from "./mlsCallSession.ts";

// After the harness, whose loader hook resolves the session's extensionless
// sibling imports.
const { ENCRYPTED_ONLY_NOT_ENCRYPTED, MlsCallSession } =
  await import("./mlsCallSession.ts");
type Session = InstanceType<typeof MlsCallSession>;

// ---- Helpers ----------------------------------------------------------------

/** How long a row keeps watching after its answer landed. */
const SETTLE_MS = 45_000;
/** The reason `#onCallFull` hands the media binding's `autoLeave`. */
const CALL_FULL_LEAVE = "call full for E2EE";

/**
 * Every publish gate edge of a normal bring-up to `e2ee`, creator or joiner,
 * as the harness records them (`+reason` / `-reason`). Releasing a reason
 * that is not held (`mixed` here) is a no-op on the reason set.
 */
const BRING_UP_GATE_LOG = [
  "+enable-window",
  "-enable-window",
  "-mixed",
  "-negotiating",
];

/** A bare (device-less) SFU identity: non-enrolled on sight, so `mixed`. */
const DAVE = "dave";
const NO_NAMES: Record<string, string> = {};
const MIX_NAMES: Record<string, string> = { [DAVE]: "Dave" };

/**
 * What the host passed as `plaintextForbidden`: `true` (Encrypted only),
 * an explicit `false` (every other call), or nothing at all.
 */
type Flag = "forbidden" | "allowed" | "omitted";

/**
 * A one-seat world whose session got `flag`. `omitted` clears the world's
 * own default before the first session is built, so the dep the session
 * reads is `undefined`, as from an untyped caller that left it out.
 */
function seatWorld(
  t: TestContext,
  role: "creator" | "joiner",
  channelId: string,
  flag: Flag,
): World {
  if (flag === "omitted") {
    return newWorld(t, role, channelId, (world) => {
      world.plaintextForbidden = undefined as unknown as boolean;
    });
  }
  return newWorld(t, role, channelId, undefined, {
    plaintextForbidden: flag === "forbidden",
  });
}

/**
 * Every `setEncryptionEnabled` the session asks the media binding for, in
 * order, for worlds made AFTER this call in the same test. The binding is
 * wrapped on its way into `bindMedia`; everything else in it is the
 * harness's own.
 */
function watchEncryptionSwitches(t: TestContext): boolean[] {
  const switches: boolean[] = [];
  const bindMedia = MlsCallSession.prototype.bindMedia;
  t.mock.method(
    MlsCallSession.prototype,
    "bindMedia",
    function (this: Session, media: MlsMediaBinding): void {
      bindMedia.call(this, {
        ...media,
        setEncryptionEnabled: async (enabled: boolean) => {
          switches.push(enabled);
          await media.setEncryptionEnabled?.(enabled);
        },
      });
    },
  );
  return switches;
}

/** How many times the session called the bridge method `name`. */
function calls(world: World, name: string): number {
  return world.bridgeCalls.filter((n) => n === name).length;
}

/** Every `"loud"` the session emitted to the media binding, in order. */
function louds(world: World): unknown[] {
  return world.states.filter((s) => s.state === "loud").map((s) => s.error);
}

/** The joiner's `start()`, run until its first intent was answered. */
async function startJoiner(t: TestContext, world: World): Promise<void> {
  void world.session.start();
  await flush();
  await advance(t, 1);
  assert.equal(world.joinIntents(), 1, "no intent broadcast");
  assert.equal(world.joinIntentAnswer, null, "the answer was never delivered");
}

/**
 * Seat a bare identity in the SFU set and reconcile: `mixed`, with the
 * `mixed` reason held (as `mlsCallSession.escape.test.ts` does).
 */
async function declareMix(world: World): Promise<void> {
  world.sfu = [...world.sfu, DAVE];
  world.sids.set(DAVE, ["TR_d"]);
  await world.session.reconcileNow();
  await flush();
  assert.equal(world.session.callMode().kind, "mixed");
  assert.ok(world.gate.has("mixed"), "the mix was declared without a pause");
}

/**
 * The end state of a refused plain call: loud with the Encrypted only error,
 * `failed`, still `negotiating`, and holding the `negotiating` gate.
 */
function assertRefused(world: World, switches: boolean[]): void {
  assert.equal(world.session.state(), "failed");
  assert.deepEqual(world.session.callMode(), { kind: "negotiating" });
  assert.equal(world.modes.includes("off"), false, "the mode was `off`");
  assert.ok(world.gate.has("negotiating"), "the negotiating gate is not held");
  assert.equal(world.publishing(), false);
  const error = world.session.lastError();
  assert.ok(error instanceof Error, "no error was latched");
  assert.equal(error.message, ENCRYPTED_ONLY_NOT_ENCRYPTED);
  assert.deepEqual(louds(world), [error], "the failure was not loud once");
  assert.equal(world.terminalLoud(), true, "no banner over the refusal");
  assert.equal(
    switches.includes(false),
    false,
    "the send path was switched to unencrypted",
  );
}

/**
 * Run the clock for `SETTLE_MS` and fail the moment the session is a plain
 * call, publishes, or releases the `negotiating` gate.
 */
async function staysHeld(t: TestContext, world: World): Promise<void> {
  const mark = world.gateLog.length;
  for (let elapsed = 0; elapsed < SETTLE_MS; elapsed += 1_000) {
    await advance(t, 1_000);
    assert.notEqual(world.session.state(), "plaintext");
    assert.notEqual(world.session.callMode().kind, "off");
    assert.equal(world.publishing(), false, `published after ${elapsed} ms`);
  }
  assert.equal(
    world.gateLog.slice(mark).includes("-negotiating"),
    false,
    "the negotiating gate was released later",
  );
}

/** Both confirmations, pressed one after the other, must change nothing. */
async function assertConfirmsInert(
  world: World,
  switches: boolean[],
  names: Record<string, string>,
): Promise<void> {
  const mode = structuredClone(world.session.callMode());
  const gate = [...world.gate];
  const gateEdges = world.gateLog.length;
  const modeEdges = world.modes.length;
  const switched = switches.length;
  assert.equal(world.session.confirmReachable(), false);

  await world.session.confirmPlaintext(names);
  await flush();
  await world.session.confirmLocalPlaintext();
  await flush();

  assert.equal(world.confirmDowngrades(), 0, "the native dialog was asked");
  assert.equal(calls(world, "callConfirmDowngrade"), 0);
  assert.deepEqual(world.session.callMode(), mode, "a confirm moved the mode");
  assert.equal(world.modes.length, modeEdges, "a confirm emitted a mode");
  assert.deepEqual([...world.gate], gate, "a confirm moved the gate");
  assert.equal(world.gateLog.length, gateEdges, "a confirm touched the gate");
  assert.equal(world.publishing(), false, "a confirm released publishing");
  assert.equal(switches.length, switched, "a confirm switched encryption");
  assert.equal(world.session.confirmReachable(), false);
}

/** The confirmed interlude a working escape ends in, by who authorized it. */
function interludeVia(via: "native" | "app") {
  return { kind: "interlude", localConfirmed: true, confirmedVia: via };
}

/** One press of a working escape: `native` is the dialog, `app` the in-app one. */
async function assertConfirmWorks(
  world: World,
  switches: boolean[],
  via: "native" | "app",
  names: Record<string, string>,
): Promise<void> {
  assert.equal(world.session.confirmReachable(), true);
  if (via === "native") await world.session.confirmPlaintext(names);
  else await world.session.confirmLocalPlaintext();
  await flush();
  assert.equal(world.confirmDowngrades(), via === "native" ? 1 : 0);
  assert.deepEqual(world.session.callMode(), interludeVia(via));
  assert.deepEqual([...world.gate], [], "the confirm left a reason held");
  assert.equal(world.publishing(), true);
  assert.equal(
    switches[switches.length - 1],
    false,
    "encryption was not switched off",
  );
}

// ---- A. Startup: the DS answers `feature_disabled` -----------------------------

async function joinerMeetsFeatureDisabled(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<{ world: World; switches: boolean[] }> {
  const switches = watchEncryptionSwitches(t);
  const world = seatWorld(t, "joiner", channelId, flag);
  world.answerJoinIntentOnce({ kind: "feature_disabled" });
  await startJoiner(t, world);
  return { world, switches };
}

test("A1: Encrypted only, a `feature_disabled` answer to the joiner's first intent is a loud failure with the gate held, never a plain call", async (t) => {
  const { world, switches } = await joinerMeetsFeatureDisabled(
    t,
    "ch-forbidden-a1",
    "forbidden",
  );
  assertRefused(world, switches);
  assert.deepEqual(world.gateLog, [], "the seeded gate was touched");
  // The banner over this failure offers no way to continue unencrypted.
  await assertConfirmsInert(world, switches, NO_NAMES);

  await staysHeld(t, world);
  assertRefused(world, switches);
  assert.equal(world.joinIntents(), 1, "the ladder kept going after refusing");
});

test("A1 CONTROL: with the dep `false`, the same answer is today's quiet plain call and releases the gate", async (t) => {
  const { world, switches } = await joinerMeetsFeatureDisabled(
    t,
    "ch-forbidden-a1c",
    "allowed",
  );
  assert.equal(world.session.state(), "plaintext");
  assert.deepEqual(world.session.callMode(), { kind: "off" });
  assert.deepEqual(world.gateLog, ["-negotiating"]);
  assert.equal(world.publishing(), true);
  assert.deepEqual(louds(world), [], "a plain call went loud");
  assert.equal(world.session.lastError(), undefined);
  assert.deepEqual(switches, []);
});

// ---- B. Mid-call from `e2ee` ---------------------------------------------------

/**
 * B1's script: the creator is up and green, THIRD asks to join, and the DS
 * answers the admit's commit submit `feature_disabled`.
 */
async function submitMeetsFeatureDisabled(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<{ world: World; switches: boolean[]; mark: number }> {
  const switches = watchEncryptionSwitches(t);
  const world = seatWorld(t, "creator", channelId, flag);
  await bringUpCreator(t, world);
  assert.equal(world.publishing(), true, "the bring-up never published");
  const mark = world.gateLog.length;

  world.answerSubmitOnce({ kind: "feature_disabled" });
  await world.joinRequest(THIRD);
  await advance(t, 1);
  assert.equal(world.submits(), 1, "the admit was never submitted");
  assert.equal(world.submitAnswer, null, "the answer was never delivered");
  return { world, switches, mark };
}

test("B1: Encrypted only, a `feature_disabled` answer to a commit submit mid-call goes loud and holds the negotiating gate again", async (t) => {
  const { world, switches, mark } = await submitMeetsFeatureDisabled(
    t,
    "ch-forbidden-b1",
    "forbidden",
  );
  assertRefused(world, switches);
  assert.deepEqual(world.gateLog.slice(mark), ["+negotiating"]);
  await assertConfirmsInert(world, switches, NO_NAMES);

  await staysHeld(t, world);
  assertRefused(world, switches);
});

test("B1 CONTROL: with the dep `false`, the same answer is today's plain call and publishing goes on", async (t) => {
  const { world, mark } = await submitMeetsFeatureDisabled(
    t,
    "ch-forbidden-b1c",
    "allowed",
  );
  assert.equal(world.session.state(), "plaintext");
  assert.deepEqual(world.session.callMode(), { kind: "off" });
  assert.deepEqual(world.gateLog.slice(mark), [], "the gate moved");
  assert.equal(world.publishing(), true);
  assert.deepEqual(louds(world), [], "a plain call went loud");
});

/**
 * B2's script: the joiner is up and green, a commit far ahead parks as an
 * epoch gap (`World.receiverLag`), and the DS answers the gap refetch
 * `feature_disabled` in place of the commits that driver scripted.
 */
async function gapRefetchMeetsFeatureDisabled(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<{ world: World; switches: boolean[]; mark: number }> {
  const switches = watchEncryptionSwitches(t);
  const world = seatWorld(t, "joiner", channelId, flag);
  await bringUpJoiner(t, world, 0);
  assert.equal(world.publishing(), true, "the bring-up never published");
  const mark = world.gateLog.length;
  const fetches = calls(world, "mlsFetchCommits");
  const fromEpoch = world.epoch + 1;

  world.beforeNextCall("mlsFetchCommits", () => {
    world.fetchCommitsAnswer = {
      groupId: GROUP,
      fromEpoch,
      result: { kind: "feature_disabled" },
    };
  });
  await world.receiverLag();
  await advance(t, 1);
  assert.equal(calls(world, "mlsFetchCommits"), fetches + 1, "no gap refetch");
  assert.equal(world.fetchCommitsAnswer, null, "the answer was never taken");
  return { world, switches, mark };
}

test("B2: Encrypted only, a `feature_disabled` answer to a gap refetch mid-call goes loud and holds the negotiating gate again", async (t) => {
  const { world, switches, mark } = await gapRefetchMeetsFeatureDisabled(
    t,
    "ch-forbidden-b2",
    "forbidden",
  );
  assertRefused(world, switches);
  assert.deepEqual(world.gateLog.slice(mark), ["+negotiating"]);
  await assertConfirmsInert(world, switches, NO_NAMES);

  await staysHeld(t, world);
  assertRefused(world, switches);
});

test("B2 CONTROL: with the dep `false`, the same answer is today's plain call and publishing goes on", async (t) => {
  const { world, mark } = await gapRefetchMeetsFeatureDisabled(
    t,
    "ch-forbidden-b2c",
    "allowed",
  );
  assert.equal(world.session.state(), "plaintext");
  assert.deepEqual(world.session.callMode(), { kind: "off" });
  assert.deepEqual(world.gateLog.slice(mark), [], "the gate moved");
  assert.equal(world.publishing(), true);
  assert.deepEqual(louds(world), [], "a plain call went loud");
});

// ---- C. `call_full` on the joiner's intent -------------------------------------

async function joinerMeetsCallFull(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<World> {
  const world = seatWorld(t, "joiner", channelId, flag);
  world.answerJoinIntentOnce({ kind: "call_full" });
  await startJoiner(t, world);
  return world;
}

test("C: Encrypted only, `call_full` asks for the auto-leave and never releases the negotiating gate", async (t) => {
  const world = await joinerMeetsCallFull(t, "ch-forbidden-c", "forbidden");
  assert.deepEqual(world.autoLeaves, [CALL_FULL_LEAVE]);
  assert.deepEqual(world.session.callMode(), { kind: "call_full" });
  assert.deepEqual(world.gateLog, [], "the seeded gate was touched");
  assert.equal(world.publishing(), false);

  await staysHeld(t, world);
  assert.deepEqual(world.gateLog, [], "the gate moved while the leave pended");
  assert.deepEqual(world.autoLeaves, [CALL_FULL_LEAVE]);
});

test("C CONTROL: with the dep `false`, `call_full` asks for the auto-leave and releases the negotiating gate, as today", async (t) => {
  const world = await joinerMeetsCallFull(t, "ch-forbidden-cc", "allowed");
  assert.deepEqual(world.autoLeaves, [CALL_FULL_LEAVE]);
  assert.deepEqual(world.session.callMode(), { kind: "call_full" });
  assert.deepEqual(world.gateLog, ["-negotiating"]);
  assert.equal(world.publishing(), true);
});

// ---- D. No plaintext confirmation is reachable ---------------------------------

/** A green creator whose media latch then goes loud: `negotiating`, latched. */
async function terminalLoud(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<{ world: World; switches: boolean[] }> {
  const switches = watchEncryptionSwitches(t);
  const world = seatWorld(t, "creator", channelId, flag);
  await bringUpCreator(t, world);
  await latchLoud(t, world);
  assert.equal(world.terminalLoud(), true, "no banner over the latch");
  assert.deepEqual([...world.gate], ["negotiating"]);
  return { world, switches };
}

/** A green creator with a non-enrolled participant in the call: `mixed`. */
async function mixed(
  t: TestContext,
  channelId: string,
  flag: Flag,
): Promise<{ world: World; switches: boolean[] }> {
  const switches = watchEncryptionSwitches(t);
  const world = seatWorld(t, "creator", channelId, flag);
  await bringUpCreator(t, world);
  await declareMix(world);
  assert.equal(world.publishing(), false, "the mix did not pause");
  return { world, switches };
}

test("D1: Encrypted only, neither confirmation does anything in a terminal-loud negotiating call", async (t) => {
  const { world, switches } = await terminalLoud(
    t,
    "ch-forbidden-d1",
    "forbidden",
  );
  await assertConfirmsInert(world, switches, NO_NAMES);
  assert.deepEqual(world.session.callMode(), { kind: "negotiating" });
});

for (const via of ["native", "app"] as const) {
  test(`D1 CONTROL (${via}): with the dep \`false\`, the same press confirms and releases the gate, as today`, async (t) => {
    const { world, switches } = await terminalLoud(
      t,
      `ch-forbidden-d1c-${via}`,
      "allowed",
    );
    await assertConfirmWorks(world, switches, via, NO_NAMES);
  });
}

test("D2: Encrypted only, neither confirmation does anything in a mixed call", async (t) => {
  const { world, switches } = await mixed(t, "ch-forbidden-d2", "forbidden");
  await assertConfirmsInert(world, switches, MIX_NAMES);
  assert.equal(world.session.callMode().kind, "mixed");
  assert.ok(world.gate.has("mixed"), "the mixed pause was lifted");
});

for (const via of ["native", "app"] as const) {
  test(`D2 CONTROL (${via}): with the dep \`false\`, the same press confirms and lifts the mixed pause, as today`, async (t) => {
    const { world, switches } = await mixed(
      t,
      `ch-forbidden-d2c-${via}`,
      "allowed",
    );
    await assertConfirmWorks(world, switches, via, MIX_NAMES);
  });
}

// ---- E. A dep that was left out forbids ----------------------------------------

test("E: a `plaintextForbidden` that was left out reads as forbidden", async (t) => {
  const { world, switches } = await joinerMeetsFeatureDisabled(
    t,
    "ch-forbidden-e",
    "omitted",
  );
  assert.equal(world.plaintextForbidden, undefined, "the world set a value");
  assertRefused(world, switches);
  assert.deepEqual(world.gateLog, [], "the seeded gate was touched");
});

// ---- F. The normal bring-up is untouched ---------------------------------------

for (const flag of ["allowed", "forbidden"] as const) {
  const rule =
    flag === "allowed"
      ? "an explicit `false` leaves the bring-up as it was"
      : "Encrypted only still reaches `e2ee` and releases the gate then";

  for (const role of ["creator", "joiner"] as const) {
    test(`F (${role}, ${flag}): ${rule}`, async (t) => {
      const switches = watchEncryptionSwitches(t);
      const world = seatWorld(t, role, `ch-forbidden-f-${role}-${flag}`, flag);
      if (role === "creator") await bringUpCreator(t, world);
      else await bringUpJoiner(t, world, 0);

      assert.equal(world.session.state(), "active");
      assert.deepEqual(world.session.callMode(), { kind: "e2ee" });
      // The whole trace, the same literal for both values of the dep: the
      // gate is released once, at `e2ee`, and never before the enable.
      assert.deepEqual(world.gateLog, BRING_UP_GATE_LOG);
      assert.deepEqual(world.modes, ["e2ee"]);
      assert.deepEqual(switches, [true]);
      assert.equal(world.publishing(), true);
      assert.deepEqual(louds(world), []);
      assert.equal(world.session.lastError(), undefined);
    });
  }
}
