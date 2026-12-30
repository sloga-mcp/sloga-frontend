// Unit spec for the Protected channel shield (W4 lane A2) — run with Node's
// built-in runner:
//   node --test --conditions=browser components/client/protectedShield.test.ts
// Focus: design 9.1 precedence (every step incl. 6c/6d/6e and the 3b
// fail-closed catch-all), "green only from verdict ok", never green with an
// off-list or locally removed leaf, the D3 capable variants (and, S7 D9,
// Electron / Android capable and `not_available` rows built from lane C4's
// real `structuralState` / `storeOwnerAllows`), the D14 presentation, the
// D17 notice mapping (every tag + catch-all) and D11.
// S2 (W4 lane L1s): step 3c client outdated, step 5b `capacity`, step 6d
// as `resecuring`, `seat_list_rollback` loud as a groupError, the grey
// `unsupported_version` marker and the S2 server types.
// S2 OR-10 (W4-3-0 lane F1): `ownerChangeUnlisted` swaps a same-user
// `owner_changed_review` for `owner_changed_unlisted`, withholds Review
// (`reviewOffered`) and never changes the state.
// S4 (W4 lane L1s): an `unknown_epoch` row is `removed_self` or walk-eligible
// (`walk: true`), the two S4 server types, `historyFloorNotice`,
// `historyOwnerNotice` and the `rowNotes` matrix.
// S2 W4 fix FX-S: step 5b applies only off the server's current group
// (audit LOW-1), and the manager's client refusals carry notices (LOW-3).
// The step 3 / 6e tag lists are pinned ALWAYS against the in-repo fixture
// `__fixtures__/protected/design-9-1-shield-lists.json` (plus the S2 additions
// below); an extra test checks that fixture against the design copy in
// `/home/mcp/w4-notes/w4_design.md` (override with `W4_NOTES_DIR`) and skips,
// loudly, when the copy is absent.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { ProtTankStage } from "stoat.js";

import type {
  ProtectedAttachmentFailureCode,
  ProtectedAttachmentRefusedReason,
} from "./protectedAttachmentBridge.ts";
import {
  type AndroidProbe,
  type FlagState,
  type StoreOwnerCheck,
  type StructuralInput,
  storeOwnerAllows,
  structuralState,
  TEXT_PROTOCOL,
} from "./protectedPlatform.ts";
import { ProtectedSendError } from "./protectedSendError.ts";
import {
  type ProtectedAction,
  type ProtectedErrorOp,
  type ProtectedErrorUi,
  type ProtectedMarkerKind,
  type ProtectedShieldState,
  type ProtTankRefusalLatch,
  type ShieldInputs,
  computeShieldState,
  effectiveTankStage,
  explainShield,
  historyFloorNotice,
  historyOwnerNotice,
  isProtTankFrozenRefusal,
  PROT_TANK_REFUSAL_LATCH_MS,
  PROT_TANK_SENDING_STAGES,
  PROT_TANK_STOPPED_STAGES,
  PROTECTED_CLIENT_REASONS,
  PROTECTED_HIDDEN_ACTIONS,
  PROTECTED_KEPT_ACTIONS,
  PROTECTED_NOTICE_KINDS,
  PROTECTED_SERVER_ERROR_TYPES,
  PROTECTED_SHIELD_STATES,
  protectedActionsBlocked,
  protectedNoticeForError,
  protectedRetryAfterMs,
  protTankRefusalLatched,
  protTankRefusalRecheckInMs,
  REMOVED_USERS_MAX,
  rowNotes,
  SHIELD_BENIGN_GROUP_ERRORS,
  SHIELD_BENIGN_SEAT_LIST_ERRORS,
  SHIELD_FALL_THROUGH_GROUP_ERRORS,
  SHIELD_LOUD_GROUP_ERRORS,
  SHIELD_LOUD_SEAT_LIST_ERRORS,
  shieldInputsFromView,
  shieldPresentation,
} from "./protectedShield.ts";
import type {
  HistoryStop,
  ProtectedChannelView,
  ProtectedTextGroupResponse,
  ProtectedToastKind,
  TextChannelState,
  TextMember,
  TextVerdict,
} from "./protectedTextTypes.ts";
import {
  NATIVE_ERROR_TAGS,
  TEXT_NATIVE_ERROR_TAGS,
} from "./protectedTextTypes.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOTES = process.env.W4_NOTES_DIR ?? "/home/mcp/w4-notes";
const DESIGN = join(NOTES, "w4_design.md");
const designSkip = (): string | false =>
  existsSync(DESIGN) ? false : `design copy not found at ${DESIGN}`;

/** Design 9.1 step 3 / 6e rows, copied in-repo (always present). */
const SHIELD_LISTS = JSON.parse(
  readFileSync(
    new URL(
      "./__fixtures__/protected/design-9-1-shield-lists.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  step3_seat_list_errors: string[];
  step3_group_errors: string[];
  step6e_group_errors: string[];
};

/**
 * S2 additions to the design 9.1 step 3 `groupError` list. The S1 list in
 * 9.1 itself is unchanged at 74390c37; the S2 shield bullet (design :5067)
 * adds `seat_list_rollback` (the commit-AD pre-check, 3.12.3 "S2").
 */
const S2_STEP3_GROUP_ADDS = ["seat_list_rollback"];

const GROUP = "G0";

function member(over: Partial<TextMember> = {}): TextMember {
  return {
    user_id: "U1",
    device_id: "D1",
    user_verified: true,
    on_signed_list: true,
    removed_locally: false,
    ...over,
  };
}

/** A native state whose verdict is `ok` and self-consistent. */
function nativeOk(over: Partial<TextChannelState> = {}): TextChannelState {
  return {
    channel_id: "C1",
    group_id: GROUP,
    generation: 0,
    epoch: 7,
    state: "active",
    members: [member(), member({ user_id: "U2", device_id: "D2" })],
    seat_list: {
      version: 3,
      signer_user_id: "U1",
      signer_device_id: "D1",
      seats: ["U1", "U2"],
      device_cap: 4,
      issued_at: 1,
    },
    owner_pin: {
      channel_id: "C1",
      status: "pinned",
      owner_user_id: "U1",
      owner_device_id: "D1",
      owner_verified: true,
      source: "protect",
      pending_signer: null,
    },
    self_seated: true,
    roster_matches_list: true,
    update_due: false,
    update_required: false,
    verdict: "ok",
    ...over,
  };
}

function serverGroup(
  over: Partial<ProtectedTextGroupResponse> = {},
): ProtectedTextGroupResponse {
  return {
    group_id: GROUP,
    channel_id: "C1",
    generation: 0,
    current_epoch: 7,
    members: [],
    pending_removals: [],
    member_added: [],
    ...over,
  };
}

/** Inputs that yield `protected` (step 8). */
function green(over: Partial<ShieldInputs> = {}): ShieldInputs {
  return {
    serverProtected: true,
    locallyPinned: true,
    capable: true,
    seatListError: null,
    groupError: null,
    native: nativeOk(),
    serverGroup: serverGroup(),
    rosterMismatchAgeMs: 0,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    capacity: null,
    clientOutdated: null,
    ...over,
  };
}

const withVerdict = (
  v: TextVerdict | string,
  over: Partial<ShieldInputs> = {},
) => green({ native: nativeOk({ verdict: v as TextVerdict }), ...over });

const VERDICTS: TextVerdict[] = [
  "ok",
  "no_group",
  "joining",
  "not_seated",
  "no_seat_list",
  "roster_mismatch",
  "owner_changed",
  "poisoned",
];

function expectShield(
  i: ShieldInputs,
  state: ProtectedShieldState,
  step: string,
  msg?: string,
) {
  const got = explainShield(i);
  assert.ok(got, msg ?? "expected a shield");
  assert.equal(got.state, state, msg);
  assert.equal(got.step, step, msg);
}

// ---------------------------------------------------------------------------
// Design 9.1 precedence
// ---------------------------------------------------------------------------

test("baseline: verdict ok + consistent native + capable is protected (step 8)", () => {
  expectShield(green(), "protected", "8");
  expectShield(green({ locallyPinned: false }), "protected", "8");
  expectShield(green({ serverGroup: null }), "protected", "8");
});

test("no shield for a channel that is neither server-protected nor pinned", () => {
  assert.equal(
    explainShield(green({ serverProtected: false, locallyPinned: false })),
    null,
  );
  assert.equal(
    computeShieldState(green({ serverProtected: false, locallyPinned: false })),
    null,
  );
});

test("step 1: pinned but not server-protected is unverified, before everything", () => {
  expectShield(green({ serverProtected: false }), "unverified", "1");
  // beats step 2 (not capable) and step 3 / 4 / 8
  expectShield(
    green({ serverProtected: false, capable: false }),
    "unverified",
    "1",
  );
  expectShield(
    green({ serverProtected: false, native: null }),
    "unverified",
    "1",
  );
  assert.equal(
    explainShield(green({ serverProtected: false }))?.notice,
    "flag_stripped",
  );
});

test("step 2 + D3 capable variants: anything but capable === true is not_available", () => {
  for (const capable of [false, undefined, null, 1, "true"]) {
    expectShield(
      green({ capable: capable as unknown as boolean }),
      "not_available",
      "2",
      `capable=${String(capable)}`,
    );
  }
  // beats step 3 (loud errors) and step 4 (loading)
  expectShield(
    green({ capable: false, seatListError: "bad_sig" }),
    "not_available",
    "2",
  );
  expectShield(green({ capable: false, native: null }), "not_available", "2");
  // a server-protected channel on web/Electron/Android/iOS (not pinned)
  expectShield(
    green({ capable: false, locallyPinned: false }),
    "not_available",
    "2",
  );
  // notice: a Tauri device with E2EE merely off gets enable_e2ee (D3)
  assert.equal(
    explainShield(green({ capable: false }))?.notice,
    "not_available",
  );
  assert.equal(
    explainShield(green({ capable: false, tauriE2eeOff: true }))?.notice,
    "enable_e2ee",
  );
  // the hint never changes the state of a capable device
  expectShield(green({ tauriE2eeOff: true }), "protected", "8");
});

// ---------------------------------------------------------------------------
// S7 D9: Electron / Android rows. `capable` is built from lane C4's REAL
// `structuralState` / `storeOwnerAllows`, ANDed like `protectedTextCapable()`
// (protectedSeam.scan S5 pins those terms in e2ee.ts; the wiring scan W1
// runs them). The shield itself only ever sees the boolean.
// ---------------------------------------------------------------------------

const PROBE_OK: AndroidProbe = {
  state: "ok",
  value: { protocol: TEXT_PROTOCOL, listenerBridge: true },
};

/** A window's platform facts; the Tauri main window unless overridden. */
function shell(over: Partial<StructuralInput> = {}): StructuralInput {
  return {
    transport: "tauri",
    platform: "",
    electronProtocol: undefined,
    androidProbe: null,
    popout: false,
    overlay: false,
    flag: "unknown",
    ...over,
  };
}

const electron = (
  flag: FlagState = "on",
  over: Partial<StructuralInput> = {},
) =>
  shell({
    transport: "electron",
    electronProtocol: TEXT_PROTOCOL,
    flag,
    ...over,
  });

const android = (
  probe: AndroidProbe | null = PROBE_OK,
  flag: FlagState = "on",
  over: Partial<StructuralInput> = {},
) =>
  shell({
    transport: "capacitor",
    platform: "android",
    androidProbe: probe,
    flag,
    ...over,
  });

/** The bridge's live status terms of `protectedTextCapable()`. */
interface DeviceFacts {
  enabled: boolean;
  published: boolean;
  deviceId: string | null;
  userId: string | null;
  owner: StoreOwnerCheck;
  storeOwnedElsewhere: boolean;
  deviceOwnedElsewhere: boolean;
}

const DEVICE: DeviceFacts = {
  enabled: true,
  published: true,
  deviceId: "D1",
  userId: "U1",
  owner: { state: "known", owner: "U1" },
  storeOwnedElsewhere: false,
  deviceOwnedElsewhere: false,
};

/** D3 + S7 D9: `protectedTextCapable()` over C4's real functions. */
function capableOn(p: StructuralInput, d: Partial<DeviceFacts> = {}): boolean {
  const x = { ...DEVICE, ...d };
  const s = structuralState(p);
  return (
    s.structural &&
    !s.hold &&
    x.enabled &&
    !!x.deviceId &&
    !x.storeOwnedElsewhere &&
    !x.deviceOwnedElsewhere &&
    !!x.userId &&
    storeOwnerAllows(p.transport, x.owner, x.userId)
  );
}

/**
 * The S7 D9 notice split (the hook's `tauriE2eeOff`, its shell term now
 * `structuralShell()`, lane C5): a structural shell whose E2EE is merely
 * off or unpublished is told to turn it on.
 */
function e2eeOffOn(p: StructuralInput, d: Partial<DeviceFacts> = {}): boolean {
  const x = { ...DEVICE, ...d };
  return (
    structuralState(p).structural &&
    !capableOn(p, d) &&
    (!x.enabled || !x.published)
  );
}

function shieldOn(
  p: StructuralInput,
  d: Partial<DeviceFacts> = {},
  over: Partial<ShieldInputs> = {},
): ShieldInputs {
  return green({
    capable: capableOn(p, d),
    tauriE2eeOff: e2eeOffOn(p, d),
    ...over,
  });
}

test("S7 D9: a capable Electron / Android shell runs the full 9.1 ladder and can be green", () => {
  for (const [label, p] of [
    ["electron protocol 2, flag on", electron("on")],
    ["android probe ok, listener bridge, flag on", android(PROBE_OK, "on")],
  ] as const) {
    for (const owner of [
      { state: "known", owner: "U1" },
      { state: "known", owner: null }, // a fresh store
    ] as StoreOwnerCheck[]) {
      const why = `${label}, owner ${JSON.stringify(owner)}`;
      assert.equal(capableOn(p, { owner }), true, why);
      expectShield(shieldOn(p, { owner }), "protected", "8", why);
      // capable is only step 2: steps 3-9 still decide, as on Tauri
      expectShield(
        shieldOn(p, { owner }, { seatListError: "bad_sig" }),
        "unverified",
        "3",
        why,
      );
      expectShield(
        shieldOn(p, { owner }, { native: null }),
        "resecuring",
        "4",
        why,
      );
      expectShield(
        shieldOn(p, { owner }, { native: nativeOk({ verdict: "not_seated" }) }),
        "not_seated",
        "5",
        why,
      );
      assert.equal(explainShield(shieldOn(p, { owner }))?.notice, null);
    }
  }
  // Tauri keeps W4: the flag is not consulted, an unknown owner is capable.
  for (const flag of ["on", "off", "unknown"] as FlagState[]) {
    const t = shell({ flag });
    assert.equal(capableOn(t, { owner: { state: "unknown" } }), true, flag);
    expectShield(
      shieldOn(t, { owner: { state: "unknown" } }),
      "protected",
      "8",
    );
  }
});

test("S7 D9: every closed, held or foreign Electron / Android / iOS / web window is not_available", () => {
  const rows: [string, StructuralInput, Partial<DeviceFacts>?][] = [
    ["electron, no protocol", electron("on", { electronProtocol: undefined })],
    [
      "electron, protocol 1 (an S1 shell)",
      electron("on", { electronProtocol: 1 }),
    ],
    ["electron, protocol 0", electron("on", { electronProtocol: 0 })],
    ["electron, flag off", electron("off")],
    ["electron, flag unknown (hold)", electron("unknown")],
    [
      "electron, owner unknown (A8)",
      electron(),
      { owner: { state: "unknown" } },
    ],
    [
      "electron, foreign owner",
      electron(),
      { owner: { state: "known", owner: "U2" } },
    ],
    ["electron, no user", electron(), { userId: null }],
    ["electron, no device id", electron(), { deviceId: null }],
    ["electron, store latch", electron(), { storeOwnedElsewhere: true }],
    ["electron, device latch", electron(), { deviceOwnedElsewhere: true }],
    ["electron popout", electron("on", { popout: true })],
    ["electron overlay", electron("on", { overlay: true })],
    [
      "android, legacy bridge",
      android({
        state: "ok",
        value: { protocol: TEXT_PROTOCOL, listenerBridge: false },
      }),
    ],
    [
      "android, protocol 1 (an S1 shell)",
      android({ state: "ok", value: { protocol: 1, listenerBridge: true } }),
    ],
    ["android, probe pending (hold)", android({ state: "pending" })],
    ["android, probe failed", android({ state: "failed" })],
    ["android, no probe", android(null)],
    ["android, flag off", android(PROBE_OK, "off")],
    ["android, flag unknown (hold)", android(PROBE_OK, "unknown")],
    ["android, owner unknown (A8)", android(), { owner: { state: "unknown" } }],
    [
      "android, foreign owner",
      android(),
      { owner: { state: "known", owner: "U2" } },
    ],
    ["android, no user", android(), { userId: null }],
    ["android popout", android(PROBE_OK, "on", { popout: true })],
    ["android overlay", android(PROBE_OK, "on", { overlay: true })],
    ["ios", android(PROBE_OK, "on", { platform: "ios" })],
    ["web", shell({ transport: "web", flag: "on" })],
    ["tauri popout", shell({ popout: true })],
    [
      "tauri, foreign owner (W4 latch)",
      shell(),
      { owner: { state: "known", owner: "U2" } },
    ],
  ];
  for (const [label, p, d] of rows) {
    assert.equal(capableOn(p, d), false, label);
    expectShield(shieldOn(p, d), "not_available", "2", label);
    // E2EE is on in every row: the notice never says "turn it on".
    assert.equal(explainShield(shieldOn(p, d))?.notice, "not_available", label);
    // not_available beats loud errors and loading, as on Tauri
    expectShield(
      shieldOn(p, d, { seatListError: "bad_sig", native: null }),
      "not_available",
      "2",
      label,
    );
  }
});

test("S7 D9 notice split: a structural Electron / Android shell with E2EE off gets enable_e2ee", () => {
  const off = { enabled: false };
  for (const [label, p] of [
    ["electron", electron("on")],
    ["electron, flag unknown", electron("unknown")],
    ["android", android(PROBE_OK, "on")],
    ["android, probe pending", android({ state: "pending" })],
    ["tauri", shell()],
  ] as const) {
    expectShield(shieldOn(p, off), "not_available", "2", label);
    assert.equal(explainShield(shieldOn(p, off))?.notice, "enable_e2ee", label);
    assert.equal(
      shieldPresentation("not_available", {
        tauriE2eeOff: e2eeOffOn(p, off),
      }).notice,
      "enable_e2ee",
      label,
    );
  }
  // Enabled but not yet published is still capable (W4: `published` is a
  // notice term only), so it is never told to turn E2EE on.
  for (const p of [electron("on"), android(PROBE_OK, "on")]) {
    expectShield(shieldOn(p, { published: false }), "protected", "8");
  }
  // Not a text-plane shell: turning E2EE on would not help, so no such hint.
  for (const [label, p] of [
    ["electron, no protocol", electron("on", { electronProtocol: undefined })],
    ["electron, flag off", electron("off")],
    [
      "android, legacy bridge",
      android({
        state: "ok",
        value: { protocol: TEXT_PROTOCOL, listenerBridge: false },
      }),
    ],
    ["android, probe failed", android({ state: "failed" })],
    ["android, flag off", android(PROBE_OK, "off")],
    ["ios", android(PROBE_OK, "on", { platform: "ios" })],
    ["web", shell({ transport: "web", flag: "on" })],
    ["electron popout", electron("on", { popout: true })],
    ["android overlay", android(PROBE_OK, "on", { overlay: true })],
    ["tauri popout", shell({ popout: true })],
  ] as const) {
    expectShield(shieldOn(p, off), "not_available", "2", label);
    assert.equal(
      explainShield(shieldOn(p, off))?.notice,
      "not_available",
      label,
    );
  }
});

test("S7 D9: across the platform grid, green only on a decided, owned, main-window text shell", () => {
  const probes: (AndroidProbe | null)[] = [
    null,
    { state: "pending" },
    { state: "failed" },
    PROBE_OK,
    { state: "ok", value: { protocol: TEXT_PROTOCOL, listenerBridge: false } },
    { state: "ok", value: { protocol: 1, listenerBridge: true } },
  ];
  const owners: StoreOwnerCheck[] = [
    { state: "unknown" },
    { state: "known", owner: null },
    { state: "known", owner: "U1" },
    { state: "known", owner: "U2" },
  ];
  const greens = { tauri: 0, electron: 0, capacitor: 0, web: 0 };
  let rows = 0;
  for (const transport of ["tauri", "electron", "capacitor", "web"] as const)
    for (const platform of ["", "android", "ios"])
      for (const electronProtocol of [undefined, 1, 2])
        for (const androidProbe of probes)
          for (const flag of ["on", "off", "unknown"] as FlagState[])
            for (const [popout, overlay] of [
              [false, false],
              [true, false],
              [false, true],
            ])
              for (const owner of owners) {
                rows++;
                const p: StructuralInput = {
                  transport,
                  platform,
                  electronProtocol,
                  androidProbe,
                  popout,
                  overlay,
                  flag,
                };
                const s = structuralState(p);
                const got = computeShieldState(shieldOn(p, { owner }));
                if (got !== "protected") {
                  assert.equal(got, "not_available");
                  continue;
                }
                greens[transport]++;
                const why = JSON.stringify({ p, owner });
                assert.ok(!popout && !overlay, `main window only: ${why}`);
                assert.ok(s.structural && !s.hold, `decided: ${why}`);
                assert.notEqual(transport, "web", why);
                assert.notEqual(
                  owner.state === "known" && owner.owner,
                  "U2",
                  why,
                );
                if (transport === "electron") {
                  assert.equal(electronProtocol, TEXT_PROTOCOL, why);
                  assert.equal(flag, "on", why);
                  assert.equal(owner.state, "known", `A8: ${why}`);
                }
                if (transport === "capacitor") {
                  assert.equal(platform, "android", `never iOS: ${why}`);
                  assert.deepEqual(androidProbe, PROBE_OK, why);
                  assert.equal(flag, "on", why);
                  assert.equal(owner.state, "known", `A8: ${why}`);
                }
              }
  assert.equal(rows, 4 * 3 * 3 * probes.length * 3 * 3 * owners.length);
  // Not vacuous, and exactly the green rows C4 + D3 allow (C4 ignores the
  // facts of other shells, e.g. an Electron row's probe):
  // - tauri: main window, owner not foreign: 3 platforms x 3 protocols x
  //   6 probes x 3 flags x 3 owners;
  // - electron: protocol 2, flag on, owner null or self: 3 x 6 x 2;
  // - capacitor: android, probe ok + listener, flag on, owner null or self:
  //   3 protocols x 2.
  assert.deepEqual(greens, {
    tauri: 3 * 3 * 6 * 3 * 3,
    electron: 3 * 6 * 2,
    capacitor: 3 * 2,
    web: 0,
  });
});

test("step 3: every loud seat-list error is unverified, even over verdict ok / loading", () => {
  for (const tag of SHIELD_LOUD_SEAT_LIST_ERRORS) {
    expectShield(green({ seatListError: tag }), "unverified", "3", tag);
    expectShield(
      green({ seatListError: tag, native: null }),
      "unverified",
      "3",
      `${tag} loading`,
    );
  }
});

test("step 3: every loud group error is unverified, even over verdict ok / loading", () => {
  for (const tag of SHIELD_LOUD_GROUP_ERRORS) {
    expectShield(green({ groupError: tag }), "unverified", "3", tag);
    expectShield(
      green({ groupError: tag, native: null }),
      "unverified",
      "3",
      `${tag} loading`,
    );
  }
});

test("step 3: native verdict owner_changed is unverified, before step 5-7", () => {
  expectShield(withVerdict("owner_changed"), "unverified", "3");
  expectShield(
    withVerdict("owner_changed", {
      serverGroup: serverGroup({
        pending_removals: [{ user_id: "U9", created_at: "x" }],
      }),
    }),
    "unverified",
    "3",
  );
});

test("step 3 notices name the cause", () => {
  const n = (i: ShieldInputs) => explainShield(i)?.notice;
  assert.equal(
    n(green({ seatListError: "seat_list_rollback" })),
    "seat_list_failed",
  );
  assert.equal(
    n(green({ groupError: "seat_list_invalid" })),
    "seat_list_failed",
  );
  // S2 (design :5067): the commit-AD pre-check's rollback, as a groupError
  assert.equal(
    n(green({ groupError: "seat_list_rollback" })),
    "seat_list_failed",
  );
  assert.equal(
    n(green({ groupError: "channel_mismatch" })),
    "security_check_failed",
  );
  assert.equal(
    n(green({ groupError: "wrong_group_kind" })),
    "security_check_failed",
  );
  assert.equal(
    n(green({ groupError: "replayed_rejoin_intent" })),
    "replayed_change",
  );
  assert.equal(n(green({ groupError: "duplicate_leaf" })), "invalid_change");
  const pending = (same_user: boolean) =>
    nativeOk({
      verdict: "owner_changed",
      owner_pin: {
        ...nativeOk().owner_pin,
        status: "changed",
        pending_signer: {
          user_id: "U1",
          device_id: "D7",
          same_user,
          verified: false,
        },
      },
    });
  assert.equal(n(green({ native: pending(true) })), "owner_changed_review");
  assert.equal(n(green({ native: pending(false) })), "owner_changed_locked");
  assert.equal(
    n(green({ seatListError: "owner_changed", ownerChangePending: true })),
    "owner_changed_review",
  );
  // owner change with nothing telling which kind: generic, never "locked"
  assert.equal(n(green({ seatListError: "owner_changed" })), "unverified");
});

test("step 3b: any other error tag (incl. untyped 'unknown') fails closed", () => {
  for (const tag of [
    "unknown",
    "busy",
    "storage",
    "crypto_failure",
    "identity_pin_required",
  ] as const) {
    expectShield(green({ groupError: tag }), "unverified", "3b", tag);
  }
  // D24: ChannelMismatch from `_seat_list_verify` is unverified
  expectShield(
    green({ seatListError: "channel_mismatch" }),
    "unverified",
    "3b",
  );
  expectShield(green({ seatListError: "unknown" }), "unverified", "3b");
});

test("every native tag as groupError / seatListError lands in exactly one class", () => {
  for (const tag of NATIVE_ERROR_TAGS) {
    const g = explainShield(green({ groupError: tag }));
    assert.ok(g);
    if ((SHIELD_LOUD_GROUP_ERRORS as readonly string[]).includes(tag)) {
      assert.deepEqual([g.state, g.step], ["unverified", "3"], tag);
    } else if (tag === "seat_list_behind") {
      // D24: held state kept, never green
      assert.deepEqual([g.state, g.step], ["resecuring", "7"], tag);
    } else if (
      (SHIELD_BENIGN_GROUP_ERRORS as readonly string[]).includes(tag)
    ) {
      // native verdict ok stays authoritative
      assert.deepEqual([g.state, g.step], ["protected", "8"], tag);
    } else {
      assert.deepEqual([g.state, g.step], ["unverified", "3b"], tag);
    }
    const s = explainShield(green({ seatListError: tag }));
    assert.ok(s);
    if ((SHIELD_LOUD_SEAT_LIST_ERRORS as readonly string[]).includes(tag)) {
      assert.deepEqual([s.state, s.step], ["unverified", "3"], tag);
    } else if (tag === "seat_list_behind") {
      assert.deepEqual([s.state, s.step], ["resecuring", "7"], tag);
    } else if (
      (SHIELD_BENIGN_SEAT_LIST_ERRORS as readonly string[]).includes(tag)
    ) {
      assert.deepEqual([s.state, s.step], ["protected", "8"], tag);
    } else {
      assert.deepEqual([s.state, s.step], ["unverified", "3b"], tag);
    }
  }
  for (const tag of SHIELD_LOUD_GROUP_ERRORS) {
    assert.ok(
      !(SHIELD_BENIGN_GROUP_ERRORS as readonly string[]).includes(tag),
      tag,
    );
  }
});

test("D24: SeatListBehind keeps the held state at resecuring, never protected", () => {
  for (const key of ["seatListError", "groupError"] as const) {
    // over a native verdict ok
    expectShield(green({ [key]: "seat_list_behind" }), "resecuring", "7", key);
    assert.equal(
      explainShield(green({ [key]: "seat_list_behind" }))?.notice,
      "resecuring",
      key,
    );
    // earlier steps still win
    expectShield(
      withVerdict("not_seated", { [key]: "seat_list_behind" }),
      "not_seated",
      "5",
      key,
    );
    expectShield(
      withVerdict("roster_mismatch", {
        [key]: "seat_list_behind",
        rosterMismatchAgeMs: 60_000,
      }),
      "unverified",
      "6",
      key,
    );
    expectShield(
      green({ [key]: "seat_list_behind", native: null }),
      "resecuring",
      "4",
      key,
    );
  }
  // a loud error alongside still wins (step 3)
  expectShield(
    green({ seatListError: "seat_list_behind", groupError: "bad_sig" }),
    "unverified",
    "3",
  );
});

test("step 4: native null (loading) is resecuring", () => {
  expectShield(green({ native: null }), "resecuring", "4");
  expectShield(
    green({ native: undefined as unknown as null }),
    "resecuring",
    "4",
  );
});

test("step 5: verdict not_seated wins over 6, 6c, 6d and 7", () => {
  expectShield(withVerdict("not_seated"), "not_seated", "5");
  expectShield(
    withVerdict("not_seated", {
      signerLeafMissingRetries: 9,
      welcomeRetriesExhausted: true,
      serverGroup: serverGroup({
        pending_removals: [{ user_id: "U9", created_at: "x" }],
      }),
    }),
    "not_seated",
    "5",
  );
  // RC NEW-7: a never-seated viewer with no local group, after D26's verify
  expectShield(
    green({
      native: nativeOk({
        verdict: "not_seated",
        group_id: null,
        epoch: null,
        state: "none",
        members: [],
      }),
      serverGroup: null,
    }),
    "not_seated",
    "5",
  );
});

test("step 6: roster_mismatch is resecuring under 60 s, unverified from 60 s", () => {
  expectShield(withVerdict("roster_mismatch"), "resecuring", "6");
  expectShield(
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: 59_999 }),
    "resecuring",
    "6",
  );
  expectShield(
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: 60_000 }),
    "unverified",
    "6",
  );
  expectShield(
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: Number.NaN }),
    "unverified",
    "6",
  );
  expectShield(
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: -5 }),
    "resecuring",
    "6",
  );
  assert.equal(
    explainShield(
      withVerdict("roster_mismatch", { rosterMismatchAgeMs: 60_000 }),
    )?.notice,
    "off_list_member",
  );
  // step 6 precedes 6c
  expectShield(
    withVerdict("roster_mismatch", { signerLeafMissingRetries: 3 }),
    "resecuring",
    "6",
  );
});

test("step 6c: SignerLeafMissing budget exhausted is unverified, before step 7", () => {
  expectShield(
    withVerdict("joining", { signerLeafMissingRetries: 3 }),
    "unverified",
    "6c",
  );
  expectShield(
    withVerdict("joining", { signerLeafMissingRetries: 4 }),
    "unverified",
    "6c",
  );
  expectShield(
    withVerdict("joining", { signerLeafMissingRetries: Number.NaN }),
    "unverified",
    "6c",
  );
  // fewer retries fall through to step 7
  expectShield(
    withVerdict("joining", { signerLeafMissingRetries: 2 }),
    "resecuring",
    "7",
  );
  expectShield(
    withVerdict("joining", {
      signerLeafMissingRetries: 2,
      groupError: "signer_leaf_missing",
    }),
    "resecuring",
    "7",
  );
});

// S2 replaces S1's 6d red (design :5052-5056): a missing Welcome is
// silence, never a verified failure.
test("S2 step 6d: welcome retries exhausted is resecuring, waiting for a member, never unverified", () => {
  for (const v of [
    "joining",
    "no_group",
    "ok",
    "poisoned",
    "no_seat_list",
  ] as const) {
    expectShield(
      withVerdict(v, { welcomeRetriesExhausted: true }),
      "resecuring",
      "6d",
      v,
    );
    assert.equal(
      explainShield(withVerdict(v, { welcomeRetriesExhausted: true }))?.notice,
      "waiting_for_member",
      v,
    );
  }
  // never green with the budget spent, even over a consistent verdict ok
  assert.notEqual(
    computeShieldState(green({ welcomeRetriesExhausted: true })),
    "protected",
  );
  // a verified failure still wins: step 3, step 6 past 60 s, step 6c
  expectShield(
    green({ welcomeRetriesExhausted: true, groupError: "bad_sig" }),
    "unverified",
    "3",
  );
  expectShield(
    withVerdict("roster_mismatch", {
      welcomeRetriesExhausted: true,
      rosterMismatchAgeMs: 60_000,
    }),
    "unverified",
    "6",
  );
  expectShield(
    withVerdict("joining", {
      welcomeRetriesExhausted: true,
      signerLeafMissingRetries: 3,
    }),
    "unverified",
    "6c",
  );
  // only `true` spends the budget
  expectShield(
    withVerdict("joining", {
      welcomeRetriesExhausted: "true" as unknown as boolean,
    }),
    "resecuring",
    "7",
  );
});

// Planner ruling (W4-1 r2): `clientOutdated` comes only from a server 4xx,
// so it is decided after the step 3 / 3b reds and never masks one.
test("S2 step 3c: client outdated is not_available, after the step 3 and 3b reds, before step 4", () => {
  for (const min of [2, 3, 0, Number.NaN]) {
    expectShield(
      green({ clientOutdated: min }),
      "not_available",
      "3c",
      String(min),
    );
    assert.equal(
      explainShield(green({ clientOutdated: min }))?.notice,
      "client_outdated",
    );
  }
  // steps 1 and 2 still come first
  expectShield(
    green({ clientOutdated: 2, serverProtected: false }),
    "unverified",
    "1",
  );
  expectShield(
    green({ clientOutdated: 2, capable: false }),
    "not_available",
    "2",
  );
  // a verified red stays red: equivocation, owner changed, rollback, ...
  for (const over of [
    { seatListError: "seat_list_equivocation" },
    { groupError: "seat_list_equivocation" },
    { seatListError: "owner_changed" },
    { native: nativeOk({ verdict: "owner_changed" }) },
    { groupError: "seat_list_rollback" },
    { seatListError: "bad_sig" },
  ] as Partial<ShieldInputs>[]) {
    expectShield(
      green({ clientOutdated: 2, ...over }),
      "unverified",
      "3",
      JSON.stringify(over),
    );
  }
  // and so does the 3b fail-closed red
  expectShield(
    green({ clientOutdated: 2, groupError: "unknown" }),
    "unverified",
    "3b",
  );
  // it decides before steps 4-9: loading, not seated, capacity, 6d
  for (const over of [
    { native: null },
    { capacity: { reason: "device_cap" } },
    { welcomeRetriesExhausted: true },
    { native: nativeOk({ verdict: "not_seated" }) },
    { groupError: "mls_epoch_gap" },
  ] as Partial<ShieldInputs>[]) {
    expectShield(
      green({ clientOutdated: 2, ...over }),
      "not_available",
      "3c",
      JSON.stringify(over),
    );
  }
  // null (and a missing field) is not outdated
  expectShield(green({ clientOutdated: null }), "protected", "8");
  expectShield(
    green({ clientOutdated: undefined as unknown as null }),
    "protected",
    "8",
  );
});

/**
 * A native state that does NOT hold the server's current group (a refused
 * joiner never joined): step 5b applies to it (audit LOW-1). `over` may
 * set the verdict for the precedence rows.
 */
function notHeld(over: Partial<TextChannelState> = {}): TextChannelState {
  return nativeOk({ state: "none", ...over });
}

/** `i` with its native state moved off the server's current group. */
function offGroup(i: ShieldInputs): ShieldInputs {
  return i.native === null
    ? i
    : { ...i, native: { ...i.native, state: "none" } };
}

test("S2 step 5b: capacity comes after step 5 and before step 6, only from i.capacity", () => {
  const cap = (reason: "device_cap" | "group_full") => ({ reason });
  const refused = (over: Partial<ShieldInputs>) =>
    green({ native: notHeld(), ...over });
  expectShield(refused({ capacity: cap("device_cap") }), "capacity", "5b");
  assert.equal(
    explainShield(refused({ capacity: cap("device_cap") }))?.notice,
    "capacity_device_cap",
  );
  expectShield(refused({ capacity: cap("group_full") }), "capacity", "5b");
  assert.equal(
    explainShield(refused({ capacity: cap("group_full") }))?.notice,
    "capacity_group_full",
  );
  // an unknown reason still holds the state, with the copy true for both
  const odd = { reason: "bogus" } as unknown as ShieldInputs["capacity"];
  expectShield(refused({ capacity: odd }), "capacity", "5b");
  assert.equal(
    explainShield(refused({ capacity: odd }))?.notice,
    "capacity_device_cap",
  );
  // steps 1-5 win over it
  expectShield(
    green({ capacity: cap("device_cap"), serverProtected: false }),
    "unverified",
    "1",
  );
  expectShield(
    green({ capacity: cap("device_cap"), capable: false }),
    "not_available",
    "2",
  );
  expectShield(
    green({ capacity: cap("device_cap"), groupError: "bad_sig" }),
    "unverified",
    "3",
  );
  expectShield(
    green({ capacity: cap("device_cap"), groupError: "unknown" }),
    "unverified",
    "3b",
  );
  expectShield(
    green({ capacity: cap("group_full"), native: null }),
    "resecuring",
    "4",
  );
  expectShield(
    withVerdict("not_seated", { capacity: cap("device_cap") }),
    "not_seated",
    "5",
  );
  expectShield(
    green({
      native: notHeld({ verdict: "not_seated" }),
      capacity: cap("device_cap"),
    }),
    "not_seated",
    "5",
  );
  // off the server's current group, it wins over steps 6-9
  for (const [label, over] of [
    ["6", withVerdict("roster_mismatch", { rosterMismatchAgeMs: 0 })],
    ["6c", withVerdict("joining", { signerLeafMissingRetries: 3 })],
    ["6d", withVerdict("joining", { welcomeRetriesExhausted: true })],
    ["7", withVerdict("no_group")],
    ["7 server", green({ serverGroup: serverGroup({ current_epoch: 9 }) })],
    ["8", green()],
    ["9", withVerdict("bogus")],
  ] as const) {
    expectShield(
      { ...offGroup(over), capacity: cap("device_cap") },
      "capacity",
      "5b",
      label,
    );
  }
  // never from anything else: no capacity input, no capacity state
  for (const i of [
    green({ groupError: "text_group_full" }),
    green({ groupError: "mls_epoch_gap" }),
    withVerdict("joining"),
    green({ capacity: undefined as unknown as null }),
    green({ native: notHeld(), groupError: "text_group_full" }),
    green({ native: notHeld(), capacity: undefined as unknown as null }),
  ]) {
    assert.notEqual(computeShieldState(i), "capacity");
  }
});

test("S2 LOW-1: a device holding the server's current group never shows capacity", () => {
  const cap = { reason: "device_cap" } as const;
  // Held (state active, verdict not no_group, the server's group id): the
  // recorded refusal is stale and steps 6-9 decide as without it.
  for (const [label, over, state, step] of [
    ["8 green", {}, "protected", "8"],
    ["8 server group unknown", { serverGroup: null }, "protected", "8"],
    [
      "6 resecuring",
      { native: nativeOk({ verdict: "roster_mismatch" }) },
      "resecuring",
      "6",
    ],
    [
      "6 red",
      {
        native: nativeOk({ verdict: "roster_mismatch" }),
        rosterMismatchAgeMs: 60_000,
      },
      "unverified",
      "6",
    ],
    ["6c", { signerLeafMissingRetries: 3 }, "unverified", "6c"],
    ["6d", { welcomeRetriesExhausted: true }, "resecuring", "6d"],
    [
      "7 joining",
      { native: nativeOk({ verdict: "joining" }) },
      "resecuring",
      "7",
    ],
    [
      "7 server epoch",
      { serverGroup: serverGroup({ current_epoch: 9 }) },
      "resecuring",
      "7",
    ],
    [
      "9 bogus",
      { native: nativeOk({ verdict: "bogus" as TextVerdict }) },
      "unverified",
      "9",
    ],
    [
      "9 off-list",
      { native: nativeOk({ members: [member({ on_signed_list: false })] }) },
      "unverified",
      "9",
    ],
  ] as const) {
    const without = explainShield(green(over));
    assert.ok(without, label);
    assert.equal(without.state, state, `${label} (control row)`);
    for (const reason of ["device_cap", "group_full"] as const) {
      const got = explainShield(green({ ...over, capacity: { reason } }));
      assert.deepEqual(got, without, `${label} ${reason}`);
      assert.notEqual(got?.state, "capacity", `${label} ${reason}`);
      expectShield(
        green({ ...over, capacity: { reason } }),
        state,
        step,
        label,
      );
    }
  }
  // Not held: the refusal applies.
  for (const [label, native, server] of [
    ["state none", notHeld(), serverGroup()],
    [
      "state joining",
      nativeOk({ state: "joining", verdict: "joining" }),
      serverGroup(),
    ],
    [
      "state left",
      nativeOk({ state: "left", verdict: "no_group" }),
      serverGroup(),
    ],
    [
      "state poisoned",
      nativeOk({ state: "poisoned", verdict: "poisoned" }),
      serverGroup(),
    ],
    // OR-8: a superseded group stays active with verdict no_group
    ["superseded", nativeOk({ verdict: "no_group" }), serverGroup()],
    // the server moved to a group native has not seen yet
    [
      "older group id",
      nativeOk(),
      serverGroup({ group_id: "G1", generation: 1 }),
    ],
  ] as const) {
    expectShield(
      green({ native, serverGroup: server, capacity: cap }),
      "capacity",
      "5b",
      label,
    );
  }
});

test("S2: capacity and client outdated are never green, and capacity only with its input", () => {
  const caps = [
    null,
    { reason: "device_cap" },
    { reason: "group_full" },
  ] as ShieldInputs["capacity"][];
  let seen = 0;
  for (const verdict of [...VERDICTS, "bogus"]) {
    for (const capable of [false, true]) {
      for (const ge of [null, "bad_sig", "mls_epoch_gap", "unknown"] as const) {
        for (const capacity of caps) {
          for (const clientOutdated of [null, 2]) {
            for (const exhausted of [false, true]) {
              for (const groupState of ["active", "none"] as const) {
                // LOW-1: the server's current group is held (same group id
                // as `serverGroup()`) exactly when active and not no_group.
                const held = groupState === "active" && verdict !== "no_group";
                const e = explainShield(
                  green({
                    native: nativeOk({
                      verdict: verdict as TextVerdict,
                      state: groupState,
                    }),
                    capable,
                    groupError: ge,
                    capacity,
                    clientOutdated,
                    welcomeRetriesExhausted: exhausted,
                  }),
                );
                assert.ok(e);
                seen++;
                if (e.state === "protected") {
                  // a stale refusal never blocks green on a held group
                  assert.ok(capacity === null || held);
                  assert.equal(clientOutdated, null);
                }
                if (e.state === "capacity") {
                  assert.notEqual(capacity, null);
                  assert.equal(held, false);
                  assert.equal(e.step, "5b");
                }
                // off the group, a refusal decides once steps 1-5 pass
                const stepsOneToFivePass =
                  capable &&
                  (ge === null || ge === "mls_epoch_gap") &&
                  clientOutdated === null &&
                  verdict !== "owner_changed" &&
                  verdict !== "not_seated";
                if (capacity !== null && !held && stepsOneToFivePass) {
                  assert.equal(e.step, "5b", `${verdict}/${groupState}`);
                }
                if (e.step === "3c") assert.notEqual(clientOutdated, null);
                // a server-only signal never turns a red into not_available
                if (clientOutdated !== null && ge === "bad_sig") {
                  assert.ok(
                    e.state === "unverified" || e.step === "2",
                    `${verdict}/${String(capable)}`,
                  );
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(seen, 9 * 2 * 4 * 3 * 2 * 2 * 2);
});

test("step 6e: own_commit_mismatch / already_member / unexpected_mls_content never unverified by themselves", () => {
  for (const tag of SHIELD_FALL_THROUGH_GROUP_ERRORS) {
    // own desync -> left -> verdict no_group -> resecuring
    expectShield(
      withVerdict("no_group", { groupError: tag }),
      "resecuring",
      "7",
      tag,
    );
    expectShield(
      withVerdict("joining", { groupError: tag }),
      "resecuring",
      "7",
      tag,
    );
    expectShield(green({ groupError: tag }), "protected", "8", tag);
    expectShield(
      green({ groupError: tag, native: null }),
      "resecuring",
      "4",
      tag,
    );
  }
});

test("step 7: each resecuring verdict and each server term", () => {
  for (const v of [
    "no_group",
    "joining",
    "poisoned",
    "no_seat_list",
  ] as const) {
    expectShield(withVerdict(v), "resecuring", "7", v);
  }
  const pending = serverGroup({
    pending_removals: [{ user_id: "U2", created_at: "t" }],
  });
  expectShield(green({ serverGroup: pending }), "resecuring", "7");
  expectShield(
    green({ serverGroup: serverGroup({ current_epoch: 8 }) }),
    "resecuring",
    "7",
  );
  expectShield(
    green({ serverGroup: serverGroup({ group_id: "G1" }) }),
    "resecuring",
    "7",
  );
  expectShield(
    green({ serverGroup: serverGroup({ current_epoch: Number.NaN }) }),
    "resecuring",
    "7",
  );
  expectShield(
    green({
      serverGroup: {
        ...serverGroup(),
        pending_removals: undefined as unknown as [],
      },
    }),
    "resecuring",
    "7",
  );
  // native ahead of a stale server snapshot is fine
  expectShield(
    green({ serverGroup: serverGroup({ current_epoch: 6 }) }),
    "protected",
    "8",
  );
});

test("step 9: an unknown verdict fails closed", () => {
  expectShield(withVerdict("seat_list_behind"), "unverified", "9");
  expectShield(withVerdict(""), "unverified", "9");
});

test("never green with an off-list or locally removed leaf, even if native says ok", () => {
  const bad: Partial<TextChannelState>[] = [
    { members: [member(), member({ user_id: "U3", on_signed_list: false })] },
    { members: [member(), member({ user_id: "U2", removed_locally: true })] },
    { roster_matches_list: false },
    { self_seated: false },
    { state: "joining" },
    { owner_pin: { ...nativeOk().owner_pin, status: "changed" } },
    { members: undefined as unknown as TextMember[] },
  ];
  for (const over of bad) {
    const s = explainShield(green({ native: nativeOk(over) }));
    assert.ok(s);
    assert.notEqual(s.state, "protected", JSON.stringify(over));
    assert.deepEqual(
      [s.state, s.step],
      ["unverified", "9"],
      JSON.stringify(over),
    );
  }
  // the honest native shape for an off-list leaf is verdict roster_mismatch
  const offList = nativeOk({
    verdict: "roster_mismatch",
    roster_matches_list: false,
    members: [member(), member({ user_id: "U3", on_signed_list: false })],
  });
  for (const age of [0, 59_999, 60_000, 10 ** 9]) {
    assert.notEqual(
      computeShieldState(green({ native: offList, rosterMismatchAgeMs: age })),
      "protected",
    );
  }
});

test("green only from verdict ok: exhaustive sweep", () => {
  const errs = [
    null,
    "unknown",
    "already_member",
    "bad_sig",
    "mls_epoch_gap",
    "own_commit_mismatch",
    "seat_list_behind",
  ] as const;
  const groups = [null, serverGroup(), serverGroup({ current_epoch: 9 })];
  let greens = 0;
  let total = 0;
  for (const verdict of [...VERDICTS, "bogus"]) {
    for (const sp of [false, true]) {
      for (const lp of [false, true]) {
        for (const capable of [false, true]) {
          for (const ge of errs) {
            for (const se of errs) {
              for (const g of groups) {
                for (const age of [0, 60_000]) {
                  for (const retries of [0, 3]) {
                    for (const exhausted of [false, true]) {
                      const i = green({
                        serverProtected: sp,
                        locallyPinned: lp,
                        capable,
                        groupError: ge,
                        seatListError: se,
                        serverGroup: g,
                        rosterMismatchAgeMs: age,
                        signerLeafMissingRetries: retries,
                        welcomeRetriesExhausted: exhausted,
                        native: nativeOk({ verdict: verdict as TextVerdict }),
                      });
                      const e = explainShield(i);
                      total++;
                      if (e?.state === "protected") {
                        greens++;
                        assert.equal(e.step, "8");
                        assert.equal(verdict, "ok");
                        assert.equal(sp, true);
                        assert.equal(capable, true);
                        assert.equal(retries, 0);
                        assert.equal(exhausted, false);
                        assert.notEqual(se, "seat_list_behind");
                        assert.notEqual(ge, "seat_list_behind");
                      }
                      // never produced in S1
                      assert.ok(e?.state !== "grace" && e?.state !== "frozen");
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(greens > 0 && greens < total, `${greens}/${total}`);
});

test("step 3 and 6e tag lists match the pinned design rows (9.1)", () => {
  const sortedCopy = (xs: readonly string[]) => [...xs].sort();
  assert.deepEqual(
    sortedCopy(SHIELD_LOUD_SEAT_LIST_ERRORS),
    // `signer_gone` is a bad signature by a removed device: as loud.
    sortedCopy([...SHIELD_LISTS.step3_seat_list_errors, "signer_gone"]),
  );
  assert.deepEqual(
    sortedCopy(SHIELD_LOUD_GROUP_ERRORS),
    sortedCopy([
      ...SHIELD_LISTS.step3_group_errors,
      ...S2_STEP3_GROUP_ADDS,
      "signer_gone",
    ]),
  );
  // the S2 additions are new, not already in the 9.1 rows
  for (const tag of S2_STEP3_GROUP_ADDS) {
    assert.ok(!SHIELD_LISTS.step3_group_errors.includes(tag), tag);
  }
  assert.deepEqual(
    sortedCopy(SHIELD_FALL_THROUGH_GROUP_ERRORS),
    sortedCopy(SHIELD_LISTS.step6e_group_errors),
  );
});

test(
  "the shield-list fixture matches the design copy (9.1)",
  { skip: designSkip() },
  () => {
    const d = readFileSync(DESIGN, "utf8");
    const sec = d.slice(
      d.indexOf("### 9.1 Shield state"),
      d.indexOf("### 9.2"),
    );
    const names = (s: string) =>
      [...s.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    const step3 = sec.slice(sec.indexOf("\n3. "), sec.indexOf("\n4. "));
    const seat = /`seatListError` in \{([^}]*)\}/.exec(step3);
    const group = /`groupError` in \{([^}]*)\}/.exec(step3);
    assert.ok(seat && group, "step 3 lists not found");
    assert.deepEqual(names(seat[1]), SHIELD_LISTS.step3_seat_list_errors);
    assert.deepEqual(names(group[1]), SHIELD_LISTS.step3_group_errors);
    const s6e = sec.slice(sec.indexOf("\n6e. "), sec.indexOf("\n7. "));
    const fall = /`groupError` in \{([^}]*)\}/.exec(s6e);
    assert.ok(fall, "6e list not found");
    assert.deepEqual(names(fall[1]), SHIELD_LISTS.step6e_group_errors);
  },
);

test("shieldInputsFromView: loading view, roster age, backwards clock", () => {
  const flags = { serverProtected: true, locallyPinned: false, capable: true };
  assert.equal(
    computeShieldState(shieldInputsFromView(null, flags, 1000)),
    "resecuring",
  );
  const view: ProtectedChannelView = {
    channelId: "C1",
    seatListError: null,
    groupError: null,
    native: nativeOk({ verdict: "roster_mismatch" }),
    serverGroup: serverGroup(),
    seats: null,
    rosterMismatchSinceMs: 1_000,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    ownerChangePending: false,
    recreateAvailable: false,
    publishInFlight: false,
    maybeUnsent: false,
    capacity: null,
    clientOutdated: null,
    ownerNotice: null,
    historyWalk: "idle",
  };
  assert.equal(
    shieldInputsFromView(view, flags, 61_000).rosterMismatchAgeMs,
    60_000,
  );
  assert.equal(
    computeShieldState(shieldInputsFromView(view, flags, 61_000)),
    "unverified",
  );
  assert.equal(
    computeShieldState(shieldInputsFromView(view, flags, 60_999)),
    "resecuring",
  );
  assert.equal(shieldInputsFromView(view, flags, 0).rosterMismatchAgeMs, 0);
  assert.equal(
    computeShieldState(
      shieldInputsFromView({ ...view, native: nativeOk() }, flags, 5),
    ),
    "protected",
  );
  assert.equal(
    explainShield(
      shieldInputsFromView(
        null,
        { ...flags, capable: false, tauriE2eeOff: true },
        0,
      ),
    )?.notice,
    "enable_e2ee",
  );
});

test("S2 shieldInputsFromView maps capacity and clientOutdated from the view", () => {
  const flags = { serverProtected: true, locallyPinned: true, capable: true };
  const view: ProtectedChannelView = {
    channelId: "C1",
    seatListError: null,
    groupError: null,
    native: nativeOk(),
    serverGroup: serverGroup(),
    seats: null,
    rosterMismatchSinceMs: null,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    ownerChangePending: false,
    recreateAvailable: false,
    publishInFlight: false,
    maybeUnsent: false,
    capacity: null,
    clientOutdated: null,
    ownerNotice: null,
    historyWalk: "idle",
  };
  const at = (v: ProtectedChannelView | null) =>
    explainShield(shieldInputsFromView(v, flags, 5));
  assert.equal(at(view)?.state, "protected");
  // a refused joiner: native holds no group yet
  const capped = {
    ...view,
    native: notHeld({ verdict: "no_group" }),
    capacity: { reason: "group_full" as const },
  };
  assert.deepEqual(shieldInputsFromView(capped, flags, 5).capacity, {
    reason: "group_full",
  });
  assert.deepEqual(at(capped), {
    state: "capacity",
    step: "5b",
    notice: "capacity_group_full",
  });
  // LOW-1: the same refusal on a device holding the current group is stale
  assert.equal(
    at({ ...view, capacity: { reason: "group_full" } })?.state,
    "protected",
  );
  const old = { ...view, clientOutdated: 3 };
  assert.equal(shieldInputsFromView(old, flags, 5).clientOutdated, 3);
  assert.deepEqual(at(old), {
    state: "not_available",
    step: "3c",
    notice: "client_outdated",
  });
  // a loading view carries neither
  const none = shieldInputsFromView(null, flags, 5);
  assert.equal(none.capacity, null);
  assert.equal(none.clientOutdated, null);
});

// ---------------------------------------------------------------------------
// S2 OR-10 (W4-3-0 F1): a same-user owner change this device confirmed that
// stayed unsettled. Notice and Review offer only; never the state.
// ---------------------------------------------------------------------------

/** Native holding a pending owner signer (`same_user` may be malformed). */
function pendingOwner(
  sameUser: unknown,
  verdict: TextVerdict = "owner_changed",
): TextChannelState {
  return nativeOk({
    verdict,
    owner_pin: {
      ...nativeOk().owner_pin,
      status: "changed",
      pending_signer: {
        user_id: "U1",
        device_id: "D7",
        same_user: sameUser as boolean,
        verified: true,
      },
    },
  });
}

/** Every way the shield reaches a same-user `owner_changed_review`. */
const SAME_USER_CHANGES: [string, Partial<ShieldInputs>][] = [
  ["native verdict", { native: pendingOwner(true) }],
  ["parked", { native: pendingOwner(true), ownerChangePending: true }],
  [
    "seat list error",
    {
      native: pendingOwner(true, "ok"),
      seatListError: "owner_changed",
      ownerChangePending: true,
    },
  ],
  [
    "group error",
    { native: pendingOwner(true, "ok"), groupError: "owner_changed" },
  ],
];

test("S2 OR-10: an unlisted same-user owner change shows owner_changed_unlisted and offers no Review", () => {
  for (const [label, over] of SAME_USER_CHANGES) {
    assert.deepEqual(
      explainShield(green({ ...over, ownerChangeUnlisted: true })),
      {
        state: "unverified",
        step: "3",
        notice: "owner_changed_unlisted",
        reviewOffered: false,
      },
      label,
    );
  }
});

test("S2 OR-10: without the flag (absent or false) a same-user owner change shows owner_changed_review and offers Review", () => {
  for (const [label, over] of SAME_USER_CHANGES) {
    for (const flag of [undefined, false]) {
      const i = green(over);
      if (flag !== undefined) i.ownerChangeUnlisted = flag;
      assert.ok(!(flag === undefined && "ownerChangeUnlisted" in i));
      assert.deepEqual(
        explainShield(i),
        {
          state: "unverified",
          step: "3",
          notice: "owner_changed_review",
          reviewOffered: true,
        },
        `${label} flag=${String(flag)}`,
      );
    }
  }
  // parked with no signer named: the S1 notice, Review offered as before
  assert.equal(
    explainShield(
      green({ seatListError: "owner_changed", ownerChangePending: true }),
    )?.reviewOffered,
    true,
  );
  // an owner change of unknown kind: generic notice, no Review
  assert.deepEqual(explainShield(green({ seatListError: "owner_changed" })), {
    state: "unverified",
    step: "3",
    notice: "unverified",
    reviewOffered: false,
  });
  // outside a step 3 owner change the field is absent (read as not offered)
  for (const over of [
    {},
    { seatListError: "bad_sig" },
    { serverProtected: false, native: pendingOwner(true) },
    { capable: false, native: pendingOwner(true) },
    { native: pendingOwner(true, "ok") },
  ] as Partial<ShieldInputs>[]) {
    const e = explainShield(green(over));
    assert.ok(e);
    assert.equal("reviewOffered" in e, false, JSON.stringify(e));
  }
});

test("S2 OR-10: the unlisted flag never changes the state or step and never masks a stronger red", () => {
  const cases: [string, Partial<ShieldInputs>][] = [
    ["green", {}],
    ["step 1", { serverProtected: false, native: pendingOwner(true) }],
    ["step 2", { capable: false, native: pendingOwner(true) }],
    ["step 3 same user", { native: pendingOwner(true) }],
    [
      "step 3 same user + bad_sig",
      { native: pendingOwner(true), seatListError: "bad_sig" },
    ],
    [
      "step 3 same user + equivocation",
      { native: pendingOwner(true), groupError: "seat_list_equivocation" },
    ],
    [
      "step 3 same user + outdated + capacity",
      {
        native: pendingOwner(true),
        clientOutdated: 2,
        capacity: { reason: "device_cap" },
      },
    ],
    ["step 3 different user", { native: pendingOwner(false) }],
    ["step 3 bad_sig", { seatListError: "bad_sig" }],
    ["step 3 rollback", { groupError: "seat_list_rollback" }],
    ["step 3b", { groupError: "unknown" }],
    ["step 3c", { clientOutdated: 2 }],
    ["step 4", { native: null }],
    ["step 5b", { native: notHeld(), capacity: { reason: "group_full" } }],
    [
      "step 6 red",
      {
        native: nativeOk({ verdict: "roster_mismatch" }),
        rosterMismatchAgeMs: 60_000,
      },
    ],
    ["step 6c", { signerLeafMissingRetries: 3 }],
    ["step 7", { native: nativeOk({ verdict: "poisoned" }) }],
    [
      "step 9 off-list",
      { native: nativeOk({ members: [member({ on_signed_list: false })] }) },
    ],
    ["step 9 pin changed", { native: pendingOwner(true, "ok") }],
  ];
  for (const [label, over] of cases) {
    const off = explainShield(green(over));
    const on = explainShield(green({ ...over, ownerChangeUnlisted: true }));
    assert.ok(off && on, label);
    assert.equal(on.state, off.state, label);
    assert.equal(on.step, off.step, label);
    assert.deepEqual(
      on,
      off.notice === "owner_changed_review"
        ? { ...off, notice: "owner_changed_unlisted", reviewOffered: false }
        : off,
      label,
    );
  }
  expectShield(green({ ownerChangeUnlisted: true }), "protected", "8");
});

test("S2 OR-10: a different-user or unknown-signer owner change is unaffected by the unlisted flag", () => {
  const cases: [string, Partial<ShieldInputs>][] = [
    ["different user", { native: pendingOwner(false) }],
    [
      "different user, parked",
      { native: pendingOwner(false), ownerChangePending: true },
    ],
    [
      "different user, seat list",
      { native: pendingOwner(false, "ok"), seatListError: "owner_changed" },
    ],
    [
      "no signer, parked",
      { seatListError: "owner_changed", ownerChangePending: true },
    ],
    [
      "malformed same_user, parked",
      { native: pendingOwner("yes"), ownerChangePending: true },
    ],
  ];
  for (const [label, over] of cases) {
    assert.deepEqual(
      explainShield(green({ ...over, ownerChangeUnlisted: true })),
      explainShield(green(over)),
      label,
    );
  }
  assert.deepEqual(
    explainShield(
      green({ native: pendingOwner(false), ownerChangeUnlisted: true }),
    ),
    {
      state: "unverified",
      step: "3",
      notice: "owner_changed_locked",
      reviewOffered: false,
    },
  );
});

test("S2 OR-10: shieldInputsFromView reads ownerChangeUnlisted from the view; absent or malformed is false", () => {
  const flags = { serverProtected: true, locallyPinned: true, capable: true };
  const view: ProtectedChannelView = {
    channelId: "C1",
    seatListError: "owner_changed",
    groupError: null,
    native: pendingOwner(true),
    serverGroup: serverGroup(),
    seats: null,
    rosterMismatchSinceMs: null,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    ownerChangePending: true,
    recreateAvailable: false,
    publishInFlight: false,
    maybeUnsent: false,
    capacity: null,
    clientOutdated: null,
    ownerNotice: null,
    ownerChangeUnlisted: true,
    historyWalk: "idle",
  };
  const at = (v: ProtectedChannelView | null) =>
    explainShield(shieldInputsFromView(v, flags, 5));
  assert.equal(shieldInputsFromView(view, flags, 5).ownerChangeUnlisted, true);
  assert.deepEqual(at(view), {
    state: "unverified",
    step: "3",
    notice: "owner_changed_unlisted",
    reviewOffered: false,
  });
  const absent: ProtectedChannelView = { ...view };
  delete absent.ownerChangeUnlisted;
  for (const v of [
    { ...view, ownerChangeUnlisted: false },
    absent,
    { ...view, ownerChangeUnlisted: "true" as unknown as boolean },
  ]) {
    assert.equal(shieldInputsFromView(v, flags, 5).ownerChangeUnlisted, false);
    assert.deepEqual(at(v), {
      state: "unverified",
      step: "3",
      notice: "owner_changed_review",
      reviewOffered: true,
    });
  }
  assert.equal(shieldInputsFromView(null, flags, 5).ownerChangeUnlisted, false);
});

// ---------------------------------------------------------------------------
// Presentation (D14)
// ---------------------------------------------------------------------------

test("shieldPresentation: D14 glyphs, hues, tint, composer per state", () => {
  const want: Record<ProtectedShieldState, [string, string, boolean, string]> =
    {
      protected: ["verified_user", "--sloga-protected-ok", true, "enabled"],
      resecuring: ["shield", "--sloga-protected-resecuring", false, "disabled"],
      not_seated: ["shield", "--sloga-protected-unavailable", false, "hidden"],
      // S2 D35: neutral, read-only, never tints
      capacity: ["shield", "--sloga-protected-unavailable", false, "hidden"],
      not_available: [
        "remove_moderator",
        "--sloga-protected-unavailable",
        true,
        "hidden",
      ],
      unverified: ["gpp_bad", "--sloga-protected-alert", true, "hidden"],
      grace: ["verified_user", "--sloga-protected-grace", false, "enabled"],
      frozen: ["shield", "--sloga-protected-frozen", false, "hidden"],
    };
  assert.deepEqual(
    Object.keys(want).sort(),
    [...PROTECTED_SHIELD_STATES].sort(),
  );
  for (const s of PROTECTED_SHIELD_STATES) {
    const p = shieldPresentation(s);
    assert.deepEqual([p.glyph, p.hueVar, p.tintName, p.composer], want[s], s);
    assert.equal(p.notice === null, s === "protected", s);
    if (p.notice !== null)
      assert.ok(PROTECTED_NOTICE_KINDS.includes(p.notice), s);
  }
  assert.equal(
    shieldPresentation("not_available", { tauriE2eeOff: true }).notice,
    "enable_e2ee",
  );
  assert.equal(
    shieldPresentation("unverified", { tauriE2eeOff: true }).notice,
    "unverified",
  );
  // capacity is never the alarm hue or glyph
  const cap = shieldPresentation("capacity");
  assert.notEqual(cap.hueVar, "--sloga-protected-alert");
  assert.notEqual(cap.glyph, "gpp_bad");
  assert.equal(cap.notice, "capacity_device_cap");
  assert.throws(() => shieldPresentation("bogus" as ProtectedShieldState));
});

test("every explainShield notice is a declared notice kind and matches its state", () => {
  const samples: ShieldInputs[] = [
    green(),
    green({ serverProtected: false }),
    green({ capable: false }),
    green({ seatListError: "bad_sig" }),
    green({ groupError: "unknown" }),
    green({ native: null }),
    withVerdict("not_seated"),
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: 60_000 }),
    withVerdict("joining", { signerLeafMissingRetries: 3 }),
    withVerdict("joining", { welcomeRetriesExhausted: true }),
    withVerdict("poisoned"),
    withVerdict("bogus"),
    green({ clientOutdated: 2 }),
    green({ capacity: { reason: "device_cap" } }),
    green({ capacity: { reason: "group_full" } }),
  ];
  for (const i of samples) {
    const e = explainShield(i);
    assert.ok(e);
    assert.equal(e.notice === null, e.state === "protected");
    if (e.notice !== null) assert.ok(PROTECTED_NOTICE_KINDS.includes(e.notice));
  }
});

test("S2 notice kinds are declared once each", () => {
  for (const k of [
    "capacity_device_cap",
    "capacity_group_full",
    "client_outdated",
    "waiting_for_member",
    "owner_device_lost",
    "owner_account_unavailable",
    "owner_device_dropped",
    "owner_changed_unlisted",
    "removal_reason_required",
    "resecured_too_often",
    "revoked_owner_devices",
    "handover_target_not_joined",
  ]) {
    assert.equal(PROTECTED_NOTICE_KINDS.filter((x) => x === k).length, 1, k);
  }
  assert.equal(
    new Set(PROTECTED_NOTICE_KINDS).size,
    PROTECTED_NOTICE_KINDS.length,
  );
  // S1's stalled-join notice still exists for step 6c
  assert.ok(PROTECTED_NOTICE_KINDS.includes("join_stalled"));
});

test("exhaustiveness scan: shieldPresentation ends in `const _x: never = state`", () => {
  const src = readFileSync(
    new URL("./protectedShield.ts", import.meta.url),
    "utf8",
  );
  const fn = src.slice(src.indexOf("export function shieldPresentation("));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /default: \{\s*const _x: never = state;/);
});

// ---------------------------------------------------------------------------
// D17 notice mapping
// ---------------------------------------------------------------------------

const OPS: ProtectedErrorOp[] = [
  "message",
  "channel",
  "send",
  "owner",
  "action",
  "transfer",
];
const MARKERS: ProtectedMarkerKind[] = [
  "sent_before_join",
  "removed_self",
  "unknown_key",
  "decrypt_failed",
  "unverified_sender",
  "removed_sender",
  "replay",
  "malformed",
  "unsupported_version",
  "unencrypted_row",
  "error",
];

/** Design 9.2 red markers (the grey ones: sent_before_join, unknown_key, unsupported_version). */
const RED_MARKERS: ProtectedMarkerKind[] = [
  "decrypt_failed",
  "unverified_sender",
  "removed_sender",
  "replay",
  "malformed",
  "unencrypted_row",
  "error",
];

function wellFormed(ui: ProtectedErrorUi, label: string) {
  assert.ok(typeof ui.tag === "string" && ui.tag.length > 0, `${label}: tag`);
  switch (ui.kind) {
    case "notice":
      assert.ok(
        PROTECTED_NOTICE_KINDS.includes(ui.notice),
        `${label}: ${ui.notice}`,
      );
      assert.ok(ui.max === null || Number.isSafeInteger(ui.max), label);
      assert.ok(
        ui.users === undefined ||
          (ui.notice === "seat_list_names_removed_users" &&
            ui.users.every((u) => typeof u === "string" && u.length > 0)),
        `${label}: users`,
      );
      break;
    case "marker":
      assert.ok(MARKERS.includes(ui.marker), `${label}: ${ui.marker}`);
      break;
    case "toast":
      assert.equal(ui.toast, "unsolicited_welcome", label);
      break;
    case "none":
      break;
    default: {
      const _x: never = ui;
      assert.fail(`${label}: ${JSON.stringify(_x)}`);
    }
  }
}

const native = (type: string, f: Record<string, unknown> = {}) => ({
  type,
  ...f,
});
const ui = (err: unknown, op: ProtectedErrorOp, catchUpDone?: boolean) =>
  protectedNoticeForError(err, { op, catchUpDone });
const brief = (u: ProtectedErrorUi) =>
  u.kind === "notice"
    ? u.notice
    : u.kind === "marker"
      ? `marker:${u.marker}`
      : u.kind === "toast"
        ? `toast:${u.toast}`
        : "none";

test("every text-plane native tag maps (each op), never via the catch-all", () => {
  for (const tag of TEXT_NATIVE_ERROR_TAGS) {
    for (const op of OPS) {
      const a = ui(native(tag), op);
      wellFormed(a, `${tag}/${op}`);
      assert.equal(a.tag, tag, `${tag}/${op}: matched by its own rule`);
      const b = ui({ source: "native", error: native(tag) }, op);
      assert.deepEqual(b, a, `${tag}/${op}: TextFlowFailure wrapper`);
    }
  }
});

test("D17 channel-level table (9.2)", () => {
  const want: Record<string, string> = {
    unknown_epoch: "resecuring",
    unknown_sender: "unverified",
    bad_sig: "seat_list_failed",
    not_seated: "not_seated",
    roster_mismatch: "invalid_change",
    signer_leaf_missing: "resecuring",
    commit_declaration_mismatch: "invalid_change",
    not_owner: "invalid_change",
    seat_list_rollback: "seat_list_failed",
    seat_list_equivocation: "seat_list_failed",
    seat_list_behind: "seat_list_behind",
    seat_list_invalid: "seat_list_failed",
    removed_sender: "unverified",
    replay: "unverified",
    channel_mismatch: "security_check_failed",
    already_member: "none",
    own_commit_mismatch: "resecuring",
    duplicate_leaf: "invalid_change",
    replayed_rejoin_intent: "replayed_change",
    unexpected_mls_content: "none",
    update_required: "none",
    text_group_full: "channel_full",
    malformed_text_payload: "unverified",
    wrong_group_kind: "security_check_failed",
    identity_pin_required: "unverified",
    handover_target_invalid: "unverified",
    // S2: left + rejoin (9.2); a decrypt-only tag fails closed off a row
    catch_up_leaf_unresolvable: "resecuring",
    unsupported_envelope_version: "unverified",
    mls_group_not_found: "resecuring",
    mls_unsolicited_welcome: "toast:unsolicited_welcome",
    mls_leaf_rejected: "invalid_change",
    mls_epoch_gap: "resecuring",
    mls_poisoned_epoch: "resecuring",
    declined: "none",
    signer_gone: "signer_gone",
    // Owner recovery: a pending one passes by itself and says nothing here.
    recovery_pending: "none",
    recovery_not_needed: "none",
    recovery_blocked_by_device: "recovery_refused",
    recovery_refused_rollback: "recovery_refused",
    recovery_refused_changed: "recovery_refused",
    recovery_list_invalid: "recovery_refused",
    recovery_superseded: "seat_list_behind",
    recovery_refused_bounds: "recovery_refused",
  };
  for (const tag of TEXT_NATIVE_ERROR_TAGS) {
    if (tag === "owner_changed") continue;
    assert.ok(tag in want, `table misses ${tag}`);
    assert.equal(brief(ui(native(tag), "channel")), want[tag], tag);
  }
  assert.equal(
    brief(ui(native("owner_changed", { same_user: true }), "channel")),
    "owner_changed_review",
  );
  assert.equal(
    brief(ui(native("owner_changed", { same_user: false }), "channel")),
    "owner_changed_locked",
  );
  assert.equal(brief(ui(native("owner_changed"), "channel")), "unverified");
});

test("signer_gone is as loud as bad_sig; its own words only while nothing else is wrong", () => {
  for (const place of ["seatListError", "groupError"] as const) {
    const at = (tag: string) =>
      explainShield(green({ [place]: tag } as Partial<ShieldInputs>));
    assert.equal(at("bad_sig")?.state, "unverified", place);
    assert.equal(at("signer_gone")?.state, "unverified", place);
    assert.equal(at("signer_gone")?.step, at("bad_sig")?.step, place);
    assert.equal(at("signer_gone")?.notice, "signer_gone", place);
  }
  // Beside another loud error that one is shown, in either place.
  for (const other of ["seat_list_rollback", "owner_changed"] as const) {
    const e = explainShield(
      green({
        seatListError: other as ShieldInputs["seatListError"],
        groupError: "signer_gone" as ShieldInputs["groupError"],
      }),
    );
    assert.equal(e?.state, "unverified");
    assert.notEqual(e?.notice, "signer_gone", other);
  }
  const g = explainShield(
    green({
      seatListError: "signer_gone" as ShieldInputs["seatListError"],
      groupError: "roster_mismatch" as ShieldInputs["groupError"],
    }),
  );
  assert.equal(g?.state, "unverified");
  assert.notEqual(g?.notice, "signer_gone");
  // An unreadable signer names the lost device only where the owner's own
  // view says so, and it never turns the state.
  const pin = (over: Partial<ShieldInputs>) =>
    explainShield(
      green({
        seatListError:
          "identity_pin_required" as ShieldInputs["seatListError"],
        ...over,
      }),
    );
  assert.equal(pin({})?.notice, "unverified");
  assert.equal(pin({ signerGone: true })?.notice, "signer_gone");
  assert.equal(pin({ signerGone: true })?.state, "unverified");
  // Alone the flag changes nothing: a green channel stays green.
  assert.deepEqual(explainShield(green({ signerGone: true })), explainShield(green()));
});

test("recovery_pending: its words depend on the action, and a message or a file is only told to wait", () => {
  assert.equal(brief(ui(native("recovery_pending"), "owner")), "publish_in_flight");
  assert.equal(brief(ui(native("recovery_pending"), "send")), "recovering");
  assert.equal(brief(ui(native("recovery_pending"), "upload")), "recovering");
  assert.equal(brief(ui(native("recovery_pending"), "channel")), "none");
});

test("an open recovery of this device holds green and grace back, words step 7, and changes nothing else", () => {
  const open = { recoveryOpen: true };
  const held = { state: "resecuring", step: "8", notice: "recovering" };
  assert.deepEqual(explainShield(green(open)), held);
  assert.deepEqual(explainShield(green({ ...open, tankStage: "Grace" })), held);
  assert.equal(shieldPresentation("resecuring").composer, "disabled");
  // A value that is not true is no recovery.
  assert.deepEqual(
    explainShield(green({ recoveryOpen: "yes" as never })),
    explainShield(green()),
  );
  const at = green().native!;
  const cases: Partial<ShieldInputs>[] = [
    { serverProtected: false },
    { capable: false },
    { seatListError: "bad_sig" },
    { groupError: "unknown" },
    { clientOutdated: 3 },
    { tankStage: "Frozen" },
    { native: null },
    { native: { ...at, verdict: "not_seated" } },
    { native: { ...at, verdict: "roster_mismatch" } },
    { native: { ...at, self_seated: false } },
    { signerLeafMissingRetries: 3 },
    { welcomeRetriesExhausted: true },
  ];
  for (const over of cases) {
    assert.deepEqual(
      explainShield(green({ ...over, ...open })),
      explainShield(green(over)),
      JSON.stringify(over),
    );
  }
  assert.deepEqual(
    explainShield(green({ native: { ...at, verdict: "no_group" }, ...open })),
    { state: "resecuring", step: "7", notice: "recovering" },
  );
  // From the manager's view, and only from true.
  const flags = { serverProtected: true, locallyPinned: true, capable: true };
  const view = { recoveryOpen: true } as unknown as ProtectedChannelView;
  assert.equal(shieldInputsFromView(view, flags, 0).recoveryOpen, true);
  assert.equal(
    "recoveryOpen" in shieldInputsFromView({} as ProtectedChannelView, flags, 0),
    false,
  );
});

test("D17 op-dependent rows", () => {
  assert.equal(brief(ui(native("roster_mismatch"), "send")), "resecuring");
  assert.equal(brief(ui(native("not_owner"), "owner")), "not_owner");
  assert.equal(brief(ui(native("update_required"), "send")), "resecuring");
  assert.equal(
    brief(
      ui(native("malformed_text_payload", { reason: "too_large" }), "send"),
    ),
    "send_refused",
  );
  const full = ui(native("text_group_full", { max: 100 }), "channel");
  assert.deepEqual(full, {
    kind: "notice",
    notice: "channel_full",
    max: 100,
    tag: "text_group_full",
  });
  for (const bad of [-1, 1.5, "100", null, Number.NaN]) {
    const u = ui(native("text_group_full", { max: bad }), "owner");
    assert.equal(u.kind === "notice" && u.max, null, String(bad));
  }
});

// S2-D42 (lane U11b): "Move ownership key" maps native
// `handover_target_invalid` (the target holds no leaf in the active group)
// to its own owner notice. Any other op keeps the fail-closed generic, and
// the shield state is never derived from it.
test("S2-D42: handover_target_invalid is handover_target_not_joined on the owner op only, never a shield state", () => {
  const err = native("handover_target_invalid", { channel_id: "C1" });
  const want = {
    kind: "notice",
    notice: "handover_target_not_joined",
    max: null,
    tag: "handover_target_invalid",
  };
  assert.deepEqual(ui(err, "owner"), want);
  assert.deepEqual(ui({ source: "native", error: err }, "owner"), want);
  assert.ok(PROTECTED_NOTICE_KINDS.includes("handover_target_not_joined"));
  for (const op of ["channel", "send", "action", "transfer"] as const) {
    assert.deepEqual(
      ui(err, op),
      {
        kind: "notice",
        notice: "unverified",
        max: null,
        tag: "handover_target_invalid",
      },
      op,
    );
  }
  assert.equal(brief(ui(err, "message")), "marker:error");
  // A server type or a client reason with the same text is not the tag.
  assert.equal(
    brief(ui({ type: "HandoverTargetInvalid" }, "owner")),
    "unverified",
  );
  assert.equal(
    brief(ui({ source: "client", reason: "handover_target_invalid" }, "owner")),
    "unverified",
  );
  // Never a shield input: the tag as a group error stays the 3b red.
  const e = explainShield(
    green({
      groupError: "handover_target_invalid" as ShieldInputs["groupError"],
    }),
  );
  assert.ok(e);
  assert.equal(e.state, "unverified");
  assert.equal(e.notice, "unverified");
  assert.notEqual(e.notice, "handover_target_not_joined");
});

test("D17 message rows -> markers (9.2 / 9.3)", () => {
  const m = (err: unknown, catchUpDone?: boolean) =>
    brief(ui(err, "message", catchUpDone));
  const ue = (epoch: number, oldest_held: number | null, current: number) =>
    native("unknown_epoch", { group_id: GROUP, epoch, oldest_held, current });
  assert.equal(m(ue(2, 5, 9)), "marker:sent_before_join");
  assert.equal(m(ue(12, 5, 9)), "none"); // catch up and retry once
  assert.equal(m(ue(12, 5, 9), true), "marker:decrypt_failed");
  // S4: any epoch below `current` waits for the history walk under the S1
  // marker, inside the held run and with nothing held too (was red in S1)
  assert.equal(m(ue(7, 5, 9)), "marker:sent_before_join");
  assert.equal(m(ue(7, null, 9)), "marker:sent_before_join");
  assert.equal(m(ue(9, 5, 9)), "marker:decrypt_failed");
  assert.equal(
    m(native("unknown_epoch", { epoch: "2", oldest_held: 5, current: 9 })),
    "marker:decrypt_failed",
  );
  assert.equal(m(native("unknown_sender")), "marker:unverified_sender");
  assert.equal(m(native("bad_sig")), "marker:unverified_sender");
  assert.equal(m(native("removed_sender")), "marker:removed_sender");
  assert.equal(m(native("replay")), "marker:replay");
  assert.equal(m(native("malformed_text_payload")), "marker:malformed");
  assert.equal(m(native("mls_group_not_found")), "marker:unknown_key");
  assert.equal(
    m(native("unsupported_envelope_version", { v: 3 })),
    "marker:unsupported_version",
  );
  for (const tag of TEXT_NATIVE_ERROR_TAGS) {
    const u = ui(native(tag), "message");
    if (tag === "unknown_epoch") continue;
    assert.equal(u.kind, "marker", tag);
  }
  // a server error or transport failure on a message row is the red marker
  assert.equal(m({ type: "NotSeated" }), "marker:error");
  assert.equal(m({ source: "transport" }), "marker:error");
});

test("S3-N0: a newer envelope version on a row is the grey unsupported_version marker, never red", () => {
  for (const f of [{ v: 3 }, { v: 255 }, {}, { v: "x" }]) {
    for (const err of [
      native("unsupported_envelope_version", f),
      { source: "native", error: native("unsupported_envelope_version", f) },
    ]) {
      const u = ui(err, "message");
      assert.deepEqual(
        u,
        {
          kind: "marker",
          marker: "unsupported_version",
          tag: "unsupported_envelope_version",
        },
        JSON.stringify(err),
      );
      assert.ok(
        u.kind === "marker" && !RED_MARKERS.includes(u.marker),
        "grey, never a red marker",
      );
    }
  }
  // off a row it is unexpected: fails closed, and never the marker
  for (const op of OPS) {
    if (op === "message") continue;
    assert.equal(
      brief(ui(native("unsupported_envelope_version", { v: 3 }), op)),
      "unverified",
      op,
    );
  }
  // as a shield input it is outside every benign list: 3b, never green
  expectShield(
    green({ groupError: "unsupported_envelope_version" }),
    "unverified",
    "3b",
  );
});

test("S2: catch_up_leaf_unresolvable is resecuring and a benign groupError, never sticky red", () => {
  for (const op of OPS) {
    if (op === "message") continue;
    assert.equal(
      brief(ui(native("catch_up_leaf_unresolvable", { epoch: 4 }), op)),
      "resecuring",
      op,
    );
  }
  assert.ok(
    (SHIELD_BENIGN_GROUP_ERRORS as readonly string[]).includes(
      "catch_up_leaf_unresolvable",
    ),
  );
  // the native verdict decides: left + rejoin reads as resecuring
  expectShield(
    withVerdict("no_group", { groupError: "catch_up_leaf_unresolvable" }),
    "resecuring",
    "7",
  );
  expectShield(
    green({ groupError: "catch_up_leaf_unresolvable", native: null }),
    "resecuring",
    "4",
  );
});

test("S2 seat_list_rollback as a groupError is loud at step 3, never green", () => {
  assert.ok(
    (SHIELD_LOUD_GROUP_ERRORS as readonly string[]).includes(
      "seat_list_rollback",
    ),
  );
  assert.ok(
    !(SHIELD_BENIGN_GROUP_ERRORS as readonly string[]).includes(
      "seat_list_rollback",
    ),
  );
  for (const v of [...VERDICTS, "bogus"]) {
    expectShield(
      withVerdict(v, { groupError: "seat_list_rollback" }),
      "unverified",
      "3",
      v,
    );
  }
  expectShield(
    green({ groupError: "seat_list_rollback", native: null }),
    "unverified",
    "3",
  );
  // capacity never hides it
  expectShield(
    green({
      groupError: "seat_list_rollback",
      capacity: { reason: "device_cap" },
    }),
    "unverified",
    "3",
  );
});

test("D17 server types (7.6 + extras)", () => {
  const s = (
    type: string,
    body: Record<string, unknown> = {},
    op: ProtectedErrorOp = "send",
  ) => ui({ source: "server", status: 400, type, body: { type, ...body } }, op);
  assert.equal(
    brief(s("ProtectedChannelResecuring", { reason: "pending_removal" })),
    "resecuring",
  );
  assert.equal(brief(s("NotSeated")), "not_seated");
  assert.deepEqual(s("SeatCapReached", { max: 25 }, "owner"), {
    kind: "notice",
    notice: "seat_cap_reached",
    max: 25,
    tag: "SeatCapReached",
  });
  assert.equal(brief(s("ChannelProtected", {}, "action")), "channel_protected");
  assert.equal(
    brief(s("ChannelProtected", {}, "transfer")),
    "ownership_transfer_blocked",
  );
  assert.equal(
    brief(s("ProtectedFieldRefused", { field: "embeds" })),
    "send_refused",
  );
  const dev = s("DeviceCapReached", { max: 4 }, "owner");
  assert.equal(dev.kind === "notice" && dev.max, 4);
  assert.equal(brief(s("DuplicateNonce")), "maybe_unsent");
  assert.equal(
    brief(s("FeatureDisabled", { feature: "e2ee" })),
    "encryption_unavailable",
  );
  assert.equal(
    brief(s("FeatureDisabled", { feature: "protected_channels" }, "owner")),
    "protected_channels_unavailable",
  );
  assert.equal(brief(s("FeatureDisabled", { feature: "voice" })), "unverified");
  const full = s("MlsCallFull", { max: 100 }, "channel");
  assert.equal(
    full.kind === "notice" && `${full.notice}/${full.max}`,
    "channel_full/100",
  );
  for (const type of PROTECTED_SERVER_ERROR_TYPES) {
    for (const op of OPS) {
      const u = s(type, { feature: "e2ee", max: 1 }, op);
      wellFormed(u, `${type}/${op}`);
      // OR-21: InSlowmode is protected only on the owner path (below). S4:
      // so is ProtectHistoryMoved; HistoryLinkExists only where links are
      // written (channel, owner)
      const generic =
        op !== "message" &&
        (((type === "InSlowmode" || type === "ProtectHistoryMoved") &&
          op !== "owner") ||
          (type === "HistoryLinkExists" && op !== "owner" && op !== "channel"));
      assert.equal(u.tag, generic ? "unknown" : type, `${type}/${op}`);
    }
  }
  // bare body and a type only on the failure
  assert.equal(brief(ui({ type: "NotSeated" }, "send")), "not_seated");
  assert.equal(
    brief(
      ui(
        { source: "server", status: 403, type: "NotSeated", body: null },
        "send",
      ),
    ),
    "not_seated",
  );
  assert.equal(
    brief(
      ui(
        {
          source: "server",
          status: 403,
          type: null,
          body: { type: "NotSeated" },
        },
        "send",
      ),
    ),
    "not_seated",
  );
});

test("S2 server types: RemovalReasonRequired, ProtectedClientOutdated, InSlowmode, owner_device_lost", () => {
  const s = (
    type: string,
    body: Record<string, unknown>,
    op: ProtectedErrorOp,
  ) => ui({ source: "server", status: 400, type, body: { type, ...body } }, op);
  for (const op of ["owner", "action", "send", "channel"] as const) {
    assert.deepEqual(s("RemovalReasonRequired", {}, op), {
      kind: "notice",
      notice: "removal_reason_required",
      max: null,
      tag: "RemovalReasonRequired",
    });
  }
  // OR-4: never the catch-all `unverified`; `min` never read or shown
  for (const op of ["channel", "owner", "send"] as const) {
    for (const body of [{ min: 2 }, { min: "x" }, {}]) {
      assert.deepEqual(
        s("ProtectedClientOutdated", body, op),
        {
          kind: "notice",
          notice: "client_outdated",
          max: null,
          tag: "ProtectedClientOutdated",
        },
        `${op} ${JSON.stringify(body)}`,
      );
    }
  }
  assert.equal(
    brief(ui({ type: "ProtectedClientOutdated", min: 2 }, "channel")),
    "client_outdated",
  );
  // OR-21: protected copy on the owner's successor create only
  assert.deepEqual(s("InSlowmode", { retry_after: 3600 }, "owner"), {
    kind: "notice",
    notice: "resecured_too_often",
    max: null,
    tag: "InSlowmode",
  });
  for (const op of ["send", "channel", "action", "transfer"] as const) {
    assert.deepEqual(
      s("InSlowmode", { retry_after: 5 }, op),
      { kind: "notice", notice: "unverified", max: null, tag: "unknown" },
      op,
    );
  }
  // ProtectedChannelResecuring: only the S2 reason changes the copy
  assert.equal(
    brief(
      s("ProtectedChannelResecuring", { reason: "owner_device_lost" }, "send"),
    ),
    "owner_device_lost",
  );
  for (const reason of [
    "pending_removal",
    "stale_seat_list",
    "OWNER_DEVICE_LOST",
    7,
    undefined,
  ]) {
    assert.equal(
      brief(s("ProtectedChannelResecuring", { reason }, "send")),
      "resecuring",
      String(reason),
    );
  }
  // a message row never reads any of them
  for (const type of [
    "RemovalReasonRequired",
    "ProtectedClientOutdated",
    "InSlowmode",
  ]) {
    assert.equal(brief(s(type, {}, "message")), "marker:error", type);
  }
});

// W2 C1 (cross-session note 10-25): `PUT /channels/:id/seats` answers 400
// `{type: "SeatListNamesRemovedUsers", users}` when the list still names
// users the server force-released. Control C-ERR1: the SERVER_RULES entry
// removed (or protectedShield.ts at c3381567) turns this red.
const removedA = "01USERREMOVEDA000000000000";
const removedB = "01USERREMOVEDB000000000000";
const removedErr = (users: unknown) => ({
  source: "server",
  status: 400,
  type: "SeatListNamesRemovedUsers",
  body: { type: "SeatListNamesRemovedUsers", users },
});

test("W2 C1: SeatListNamesRemovedUsers is its own owner notice carrying the ids", () => {
  assert.ok(PROTECTED_NOTICE_KINDS.includes("seat_list_names_removed_users"));
  assert.ok(
    (PROTECTED_SERVER_ERROR_TYPES as readonly string[]).includes(
      "SeatListNamesRemovedUsers",
    ),
  );
  assert.deepEqual(ui(removedErr([removedA, removedB]), "owner"), {
    kind: "notice",
    notice: "seat_list_names_removed_users",
    max: null,
    tag: "SeatListNamesRemovedUsers",
    users: [removedA, removedB],
  });
  // a bare server body maps the same way
  const bare = ui(
    { type: "SeatListNamesRemovedUsers", users: [removedB] },
    "owner",
  );
  assert.equal(brief(bare), "seat_list_names_removed_users");
  assert.deepEqual(bare.kind === "notice" && bare.users, [removedB]);
  // a message row never reads it: the red marker, no ids
  assert.deepEqual(ui(removedErr([removedA]), "message"), {
    kind: "marker",
    marker: "error",
    tag: "SeatListNamesRemovedUsers",
  });
  // never the catch-all for any other op either (total mapping)
  for (const op of OPS) {
    const u = ui(removedErr([removedA]), op);
    wellFormed(u, `removed/${op}`);
    if (op !== "message") {
      assert.equal(brief(u), "seat_list_names_removed_users", op);
    }
  }
});

test("W2 C1: malformed SeatListNamesRemovedUsers.users is dropped, deduplicated and capped", () => {
  const usersOf = (users: unknown) => {
    const u = ui(removedErr(users), "owner");
    assert.equal(brief(u), "seat_list_names_removed_users");
    return u.kind === "notice" ? u.users : "not a notice";
  };
  assert.deepEqual(
    usersOf([removedA, removedA, "", 7, null, { id: removedB }, removedB]),
    [removedA, removedB],
  );
  for (const bad of [undefined, null, "01USER", 3, { 0: removedA }]) {
    assert.deepEqual(usersOf(bad), [], String(bad));
  }
  const many = Array.from(
    { length: REMOVED_USERS_MAX + 50 },
    (_, i) => `U${i}`,
  );
  const capped = usersOf(many);
  assert.ok(Array.isArray(capped));
  assert.equal(capped.length, REMOVED_USERS_MAX);
  assert.equal(capped[0], "U0");
});

test("W2 C1: a removed-users refusal is a server type, never a shield input", () => {
  // Owner UI only: not a native (view) error tag, so no shield step reads it.
  assert.ok(
    !(NATIVE_ERROR_TAGS as readonly string[]).includes(
      "SeatListNamesRemovedUsers",
    ),
  );
  assert.ok(
    !(NATIVE_ERROR_TAGS as readonly string[]).includes(
      "seat_list_names_removed_users",
    ),
  );
});

test("W2c: commit-transaction DeviceCapReached / MlsCallFull map like the seat ones", () => {
  // The commit context is channel-level (`op: "channel"`); same copy kinds
  // and caps as the seat context (`op: "owner"`).
  const s = (type: string, max: unknown, op: ProtectedErrorOp) =>
    ui({ source: "server", status: 400, type, body: { type, max } }, op);
  for (const op of ["channel", "owner"] as const) {
    assert.deepEqual(s("DeviceCapReached", 2, op), {
      kind: "notice",
      notice: "device_cap_reached",
      max: 2,
      tag: "DeviceCapReached",
    });
    assert.deepEqual(s("MlsCallFull", 100, op), {
      kind: "notice",
      notice: "channel_full",
      max: 100,
      tag: "MlsCallFull",
    });
    const bad = s("DeviceCapReached", "2", op);
    assert.equal(bad.kind === "notice" && bad.max, null);
  }
});

test("D17 catch-all: everything unmapped fails closed", () => {
  const unmapped: unknown[] = [
    undefined,
    null,
    "busy",
    42,
    [],
    new Error("boom"),
    {},
    { type: 7 },
    { type: "MissingPermission" },
    { type: "InvalidOperation" },
    { type: "__proto__" },
    { type: "toString" },
    { source: "native" },
    { source: "native", error: "busy" },
    { source: "native", error: { type: "Busy" } },
    { source: "server", status: 500, type: "InternalError", body: {} },
    { source: "client", reason: "whatever" },
    { source: "client", reason: "unverified" },
    { source: "martian" },
  ];
  // every native tag outside the text plane (busy, storage, mls_call_full, ...)
  for (const tag of NATIVE_ERROR_TAGS) {
    if (!(TEXT_NATIVE_ERROR_TAGS as readonly string[]).includes(tag))
      unmapped.push(native(tag));
  }
  assert.ok(unmapped.length > 19 + 30);
  for (const err of unmapped) {
    for (const op of OPS) {
      const u = ui(err, op);
      const label = `${JSON.stringify(err) ?? String(err)}/${op}`;
      wellFormed(u, label);
      if (op === "message")
        assert.deepEqual(
          u,
          { kind: "marker", marker: "error", tag: "unknown" },
          label,
        );
      else
        assert.deepEqual(
          u,
          { kind: "notice", notice: "unverified", max: null, tag: "unknown" },
          label,
        );
    }
  }
});

test("D17 transport and client failures", () => {
  assert.deepEqual(ui({ source: "transport" }, "send"), {
    kind: "notice",
    notice: "network_error",
    max: null,
    tag: "transport",
  });
  // S2 audit LOW-3: the manager's own refusals carry a notice too
  assert.deepEqual(
    [...PROTECTED_CLIENT_REASONS],
    [
      "protect_failed",
      "maybe_unsent",
      "recovery_unavailable",
      "publish_in_flight",
      "history_hide_pending",
      "client_outdated",
      "invalid_reason",
      "create_predecessor_unknown",
      // S3: the bridge's own file failures
      "files_send_failed",
      "upload_stopped",
    ],
  );
  for (const reason of PROTECTED_CLIENT_REASONS) {
    assert.ok(PROTECTED_NOTICE_KINDS.includes(reason), reason);
    assert.equal(brief(ui({ source: "client", reason }, "owner")), reason);
    assert.equal(
      brief(ui({ source: "client", reason }, "message")),
      "marker:error",
    );
  }
});

// ---------------------------------------------------------------------------
// D11
// ---------------------------------------------------------------------------

test("protectedActionsBlocked: D11 hide/keep lists", () => {
  for (const a of PROTECTED_HIDDEN_ACTIONS) {
    assert.equal(protectedActionsBlocked(true, a), true, a);
    assert.equal(protectedActionsBlocked(false, a), false, a);
  }
  for (const a of PROTECTED_KEPT_ACTIONS) {
    assert.equal(protectedActionsBlocked(true, a), false, a);
    assert.equal(protectedActionsBlocked(false, a), false, a);
  }
  for (const a of [
    "edit",
    "forward",
    "report",
    "attachments",
    "slash_commands",
    "timelock",
  ]) {
    assert.ok((PROTECTED_HIDDEN_ACTIONS as readonly string[]).includes(a), a);
  }
  // an untyped caller's unknown action is hidden on a protected channel
  assert.equal(
    protectedActionsBlocked(true, "launch_rocket" as ProtectedAction),
    true,
  );
  const both = PROTECTED_HIDDEN_ACTIONS.filter((a) =>
    (PROTECTED_KEPT_ACTIONS as readonly string[]).includes(a),
  );
  assert.deepEqual(both, []);
});

// ---------------------------------------------------------------------------
// S4: unknown_epoch routing, history notices, row notes (W4 lane L1s)
// ---------------------------------------------------------------------------

/** A native `unknown_epoch` with exactly the given fields. */
const unknownEpoch = (f: Record<string, unknown>) =>
  native("unknown_epoch", { group_id: GROUP, ...f });

/** The message-row answer, bare and wrapped as a `TextFlowFailure`. */
function onRow(err: unknown, catchUpDone?: boolean): ProtectedErrorUi {
  const bare = ui(err, "message", catchUpDone);
  const wrapped = ui({ source: "native", error: err }, "message", catchUpDone);
  assert.deepEqual(wrapped, bare, JSON.stringify(err));
  return bare;
}

/** Epoch triples on every side of `oldest_held` and `current`, and junk. */
const EPOCH_SHAPES: Record<string, unknown>[] = [
  { epoch: 2, oldest_held: 5, current: 9 },
  { epoch: 7, oldest_held: 5, current: 9 },
  { epoch: 9, oldest_held: 5, current: 9 },
  { epoch: 12, oldest_held: 5, current: 9 },
  { epoch: 2, oldest_held: null, current: 9 },
  { epoch: 12, oldest_held: null, current: 9 },
  { epoch: 0, oldest_held: null, current: -1 },
  { epoch: "2", oldest_held: 5, current: 9 },
  { epoch: 2, oldest_held: 5, current: "9" },
  { epoch: 2, oldest_held: 5 },
  {},
];

test("S4 unknown_epoch: removed_self true is the gray removed_self marker and beats every epoch comparison", () => {
  for (const shape of EPOCH_SHAPES) {
    for (const done of [undefined, false, true]) {
      const u = onRow(unknownEpoch({ ...shape, removed_self: true }), done);
      const label = `${JSON.stringify(shape)}/${String(done)}`;
      assert.equal(u.kind, "marker", label);
      assert.equal(u.kind === "marker" && u.marker, "removed_self", label);
      assert.equal(u.tag, "unknown_epoch", label);
      wellFormed(u, label);
    }
  }
  // gray: not one of the red markers
  assert.ok(!RED_MARKERS.includes("removed_self"));
});

test("S4 unknown_epoch: a removed_self row never asks for the walk", () => {
  for (const shape of EPOCH_SHAPES) {
    for (const done of [undefined, true]) {
      const u = onRow(unknownEpoch({ ...shape, removed_self: true }), done);
      const label = `${JSON.stringify(shape)}/${String(done)}`;
      assert.notEqual(brief(u), "marker:sent_before_join", label);
      assert.equal("walk" in u, false, label);
    }
  }
});

test("S4 unknown_epoch: an epoch below current is walk-eligible and shows sent_before_join meanwhile", () => {
  const eligible = {
    kind: "marker",
    marker: "sent_before_join",
    tag: "unknown_epoch",
    walk: true,
  };
  for (const [epoch, oldest_held, current] of [
    [2, 5, 9], // below the held run (the S1 row)
    [7, 5, 9], // inside the held run: the key was never derived or imported
    [5, 5, 9],
    [8, 5, 9],
    [0, 0, 1],
    [3, 20, 9], // an `oldest_held` above `current` changes nothing
  ]) {
    for (const removed_self of [false, undefined]) {
      for (const done of [undefined, true]) {
        const u = onRow(
          unknownEpoch({ epoch, oldest_held, current, removed_self }),
          done,
        );
        assert.deepEqual(u, eligible, `${epoch}/${oldest_held}/${current}`);
      }
    }
  }
});

test("S4 unknown_epoch: oldest_held null is nothing held, eligible, never a throw", () => {
  for (const oldest_held of [null, undefined, "5", -1, 1.5]) {
    const u = onRow(
      unknownEpoch({ epoch: 7, oldest_held, current: 9, removed_self: false }),
    );
    assert.deepEqual(
      u,
      {
        kind: "marker",
        marker: "sent_before_join",
        tag: "unknown_epoch",
        walk: true,
      },
      String(oldest_held),
    );
  }
  // and with the key absent altogether
  const bare = onRow(unknownEpoch({ epoch: 7, current: 9 }));
  assert.equal(bare.kind === "marker" && bare.walk, true);
});

test("S4 unknown_epoch: a missing or non-true removed_self is false", () => {
  const base = { epoch: 2, oldest_held: 5, current: 9 };
  // an older shell sends no key
  const absent = onRow(unknownEpoch(base));
  assert.equal(brief(absent), "marker:sent_before_join");
  assert.equal(absent.kind === "marker" && absent.walk, true);
  for (const removed_self of [false, undefined, null, "true", 1, {}, []]) {
    const u = onRow(unknownEpoch({ ...base, removed_self }));
    assert.equal(
      brief(u),
      "marker:sent_before_join",
      JSON.stringify(removed_self),
    );
    assert.equal(u.kind === "marker" && u.walk, true);
  }
});

test("S4 unknown_epoch: an epoch above current keeps the S1 catch-up path and never asks for the walk", () => {
  for (const [epoch, oldest_held, current] of [
    [12, 5, 9],
    [12, null, 9],
    [10, 5, 9],
    // native's `current` is -1 for a group it holds no epoch of
    [0, null, -1],
    [4, null, -1],
  ]) {
    const f = { epoch, oldest_held, current, removed_self: false };
    const label = `${epoch}/${oldest_held}/${current}`;
    // first pass: no UI, the bridge catches up and retries once
    assert.deepEqual(
      onRow(unknownEpoch(f)),
      { kind: "none", tag: "unknown_epoch" },
      label,
    );
    assert.deepEqual(
      onRow(unknownEpoch(f), false),
      { kind: "none", tag: "unknown_epoch" },
      label,
    );
    // after the catch-up: red, and still no walk
    assert.deepEqual(
      onRow(unknownEpoch(f), true),
      { kind: "marker", marker: "decrypt_failed", tag: "unknown_epoch" },
      label,
    );
  }
});

test("S4 unknown_epoch: an epoch equal to current, or an unreadable one, is red and never walk-eligible", () => {
  const red = {
    kind: "marker",
    marker: "decrypt_failed",
    tag: "unknown_epoch",
  };
  const shapes: Record<string, unknown>[] = [
    { epoch: 9, oldest_held: 5, current: 9 },
    { epoch: 0, oldest_held: null, current: 0 },
    { epoch: "2", oldest_held: 5, current: 9 },
    { epoch: -1, oldest_held: 5, current: 9 },
    { epoch: 2.5, oldest_held: 5, current: 9 },
    { epoch: null, oldest_held: 5, current: 9 },
    { oldest_held: 5, current: 9 },
    { epoch: 2, oldest_held: 5, current: "9" },
    { epoch: 2, oldest_held: 5, current: null },
    { epoch: 2, oldest_held: 5, current: -2 },
    { epoch: 2, oldest_held: 5, current: 9.5 },
    { epoch: 2, oldest_held: 5 },
    {},
  ];
  for (const shape of shapes) {
    for (const removed_self of [false, undefined]) {
      for (const done of [undefined, true]) {
        const u = onRow(unknownEpoch({ ...shape, removed_self }), done);
        assert.deepEqual(u, red, JSON.stringify(shape));
      }
    }
  }
});

test("S4 walk: only an unknown_epoch message row ever carries it", () => {
  for (const tag of TEXT_NATIVE_ERROR_TAGS) {
    for (const op of OPS) {
      const u = ui(
        native(tag, { group_id: GROUP, epoch: 2, oldest_held: 5, current: 9 }),
        op,
      );
      const expected = tag === "unknown_epoch" && op === "message";
      assert.equal("walk" in u, expected, `${tag}/${op}`);
    }
  }
  for (const err of [
    { type: "NotSeated" },
    { source: "transport" },
    { source: "client", reason: "protect_failed" },
    null,
  ]) {
    assert.equal("walk" in ui(err, "message"), false);
  }
});

test("S4 server types: ProtectHistoryMoved and HistoryLinkExists are recognised, FeatureDisabled is not a history type", () => {
  // the whole list, in order: Overview's refusal filter reads it
  assert.deepEqual(
    [...PROTECTED_SERVER_ERROR_TYPES],
    [
      "ProtectedChannelResecuring",
      "NotSeated",
      "SeatCapReached",
      "ChannelProtected",
      "ProtectedFieldRefused",
      "DeviceCapReached",
      "DuplicateNonce",
      "FeatureDisabled",
      "MlsCallFull",
      "SeatListNamesRemovedUsers",
      "RemovalReasonRequired",
      "ProtectedClientOutdated",
      "InSlowmode",
      "ProtectHistoryMoved",
      "HistoryLinkExists",
      "ProtTankFrozen",
      "ProtectedBlobInvalid",
      "ProtectedStorageFull",
      "ProtectedStorageShareFull",
    ],
  );
  const listed = PROTECTED_SERVER_ERROR_TYPES as readonly string[];
  assert.ok(listed.includes("ProtectHistoryMoved"));
  assert.ok(listed.includes("HistoryLinkExists"));
  assert.equal(listed.filter((x) => x === "FeatureDisabled").length, 1);

  const s = (
    type: string,
    op: ProtectedErrorOp,
    body: Record<string, unknown> = {},
  ) => ui({ source: "server", status: 409, type, body: { type, ...body } }, op);
  const closed = {
    kind: "notice",
    notice: "unverified",
    max: null,
    tag: "unknown",
  };

  // ProtectHistoryMoved: a protect that did not land, on the owner op only
  assert.deepEqual(s("ProtectHistoryMoved", "owner"), {
    kind: "notice",
    notice: "protect_failed",
    max: null,
    tag: "ProtectHistoryMoved",
  });
  for (const op of ["channel", "send", "action", "transfer"] as const) {
    assert.deepEqual(s("ProtectHistoryMoved", op), closed, op);
  }
  assert.deepEqual(s("ProtectHistoryMoved", "message"), {
    kind: "marker",
    marker: "error",
    tag: "ProtectHistoryMoved",
  });

  // HistoryLinkExists: done and quiet where links are written, else closed
  for (const op of ["channel", "owner"] as const) {
    assert.deepEqual(
      s("HistoryLinkExists", op),
      { kind: "none", tag: "HistoryLinkExists" },
      op,
    );
  }
  for (const op of ["send", "action", "transfer"] as const) {
    assert.deepEqual(s("HistoryLinkExists", op), closed, op);
  }
  assert.deepEqual(s("HistoryLinkExists", "message"), {
    kind: "marker",
    marker: "error",
    tag: "HistoryLinkExists",
  });

  // FeatureDisabled keeps its two features; the history one is the link
  // write policy's and gets no meaning here (fail closed)
  for (const op of [
    "channel",
    "send",
    "owner",
    "action",
    "transfer",
  ] as const) {
    assert.deepEqual(
      s("FeatureDisabled", op, { feature: "protected_history" }),
      closed,
      op,
    );
  }
  assert.equal(
    brief(s("FeatureDisabled", "owner", { feature: "protected_channels" })),
    "protected_channels_unavailable",
  );
});

const HISTORY_STOPS: HistoryStop[] = [
  "hidden",
  "missing",
  "invalid",
  "anchor_mismatch",
  "conflict",
  "unanchored",
  "genesis",
];

test("S4 historyFloorNotice: each HistoryStop", () => {
  const want: Record<HistoryStop, ReturnType<typeof historyFloorNotice>> = {
    hidden: { tone: "gray", loud: null },
    missing: { tone: "before_join", loud: null },
    genesis: { tone: "before_join", loud: null },
    invalid: { tone: "loud", loud: "history_invalid" },
    anchor_mismatch: { tone: "loud", loud: "history_anchor" },
    unanchored: { tone: "loud", loud: "history_anchor" },
    conflict: { tone: "loud", loud: "history_conflict" },
  };
  assert.deepEqual(Object.keys(want).sort(), [...HISTORY_STOPS].sort());
  for (const stop of HISTORY_STOPS) {
    assert.deepEqual(historyFloorNotice(stop), want[stop], stop);
  }
  // loud exactly when a loud copy is named
  for (const stop of HISTORY_STOPS) {
    const n = historyFloorNotice(stop);
    assert.equal(n.tone === "loud", n.loud !== null, stop);
  }
  // the three loud copies are all in use, and only for the four loud stops
  const loud = HISTORY_STOPS.filter((x) => historyFloorNotice(x).loud !== null);
  assert.deepEqual(loud.sort(), [
    "anchor_mismatch",
    "conflict",
    "invalid",
    "unanchored",
  ]);
});

test("S4 historyFloorNotice: an unknown stop is loud, never a quiet line", () => {
  for (const stop of [
    "",
    "Hidden",
    "expired",
    "__proto__",
    null,
    undefined,
    7,
  ]) {
    const n = historyFloorNotice(stop as unknown as HistoryStop);
    assert.deepEqual(
      n,
      { tone: "loud", loud: "history_invalid" },
      String(stop),
    );
  }
});

test("S4 historyOwnerNotice: settings errors are inline, background link failures are toasts", () => {
  type Kind = Parameters<typeof historyOwnerNotice>[0];
  const want: Record<Kind, ProtectedToastKind | "inline"> = {
    protect_busy: "inline",
    wipe_refused: "inline",
    clock_behind: "inline",
    history_mismatch: "history_mismatch",
    history_too_large: "history_too_large",
  };
  for (const kind of Object.keys(want) as Kind[]) {
    assert.equal(historyOwnerNotice(kind), want[kind], kind);
  }
  // a kind this build does not know is still shown, inline
  for (const kind of ["", "unsolicited_welcome", "owner_notice", null]) {
    assert.equal(historyOwnerNotice(kind as unknown as Kind), "inline");
  }
});

test("S4 rowNotes: the full matrix", () => {
  // [sender_verified, timing_unverified, belowBoundary, fromHistory] -> notes
  const rows: [boolean, boolean, boolean, boolean, string[]][] = [
    [true, false, false, false, []],
    [true, false, false, true, []],
    [true, false, true, false, ["below_boundary"]],
    [true, false, true, true, ["below_boundary"]],
    [true, true, false, false, ["timing_unverified"]],
    [true, true, false, true, ["timing_unverified"]],
    [true, true, true, false, ["timing_unverified", "below_boundary"]],
    [true, true, true, true, ["timing_unverified", "below_boundary"]],
    [false, false, false, false, ["sender_unverified"]],
    [false, false, false, true, ["sender_unverified_history"]],
    [false, false, true, false, ["sender_unverified", "below_boundary"]],
    [false, false, true, true, ["sender_unverified_history", "below_boundary"]],
    [
      false,
      true,
      false,
      false,
      ["sender_unverified_history", "timing_unverified"],
    ],
    [
      false,
      true,
      false,
      true,
      ["sender_unverified_history", "timing_unverified"],
    ],
    [
      false,
      true,
      true,
      false,
      ["sender_unverified_history", "timing_unverified", "below_boundary"],
    ],
    [
      false,
      true,
      true,
      true,
      ["sender_unverified_history", "timing_unverified", "below_boundary"],
    ],
  ];
  assert.equal(rows.length, 16);
  const seen = new Set<string>();
  for (const [
    sender_verified,
    timing_unverified,
    below,
    history,
    want,
  ] of rows) {
    const label = `${sender_verified}/${timing_unverified}/${below}/${history}`;
    seen.add(label);
    assert.deepEqual(
      rowNotes(
        { sender_verified, timing_unverified },
        { belowBoundary: below, fromHistory: history },
      ),
      want,
      label,
    );
  }
  assert.equal(seen.size, 16);
});

test("S4 rowNotes: a live unverified sender keeps the S1 note, never the history one", () => {
  for (const belowBoundary of [false, true]) {
    const notes = rowNotes(
      { sender_verified: false, timing_unverified: false },
      { belowBoundary, fromHistory: false },
    );
    assert.equal(notes[0], "sender_unverified");
    assert.ok(!notes.includes("sender_unverified_history"));
  }
  // never both sender notes on one row
  for (const timing_unverified of [false, true]) {
    for (const fromHistory of [false, true]) {
      const notes = rowNotes(
        { sender_verified: false, timing_unverified },
        { belowBoundary: false, fromHistory },
      );
      assert.equal(notes.filter((n) => n.startsWith("sender_")).length, 1);
    }
  }
});

test("S4 rowNotes: only literal booleans count, and an unreadable sender flag shows the note", () => {
  const loose = (
    d: Record<string, unknown>,
    ctx: Record<string, unknown> = {},
  ) =>
    rowNotes(
      d as unknown as Parameters<typeof rowNotes>[0],
      {
        belowBoundary: false,
        fromHistory: false,
        ...ctx,
      } as unknown as Parameters<typeof rowNotes>[1],
    );
  // an older shell sends no `timing_unverified`
  assert.deepEqual(loose({ sender_verified: true }), []);
  assert.deepEqual(loose({ sender_verified: false }), ["sender_unverified"]);
  for (const junk of [undefined, null, "true", 1, {}]) {
    // not verified unless literally true
    assert.deepEqual(
      loose({ sender_verified: junk, timing_unverified: false }),
      ["sender_unverified"],
      `sender ${String(junk)}`,
    );
    // no timing note, no "(history)" and no boundary note from junk
    assert.deepEqual(
      loose({ sender_verified: true, timing_unverified: junk }),
      [],
      `timing ${String(junk)}`,
    );
    assert.deepEqual(
      loose(
        { sender_verified: false, timing_unverified: junk },
        { fromHistory: junk, belowBoundary: junk },
      ),
      ["sender_unverified"],
      `ctx ${String(junk)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// S5b Prot tank stage (contracts 16.3 L6g, 22.1 items 3 and 6, 26 BR3)
// Controls (20.3 L6g): `grace` composer back to "hidden" turns the D14 grace
// test red; step 3d removed turns the step 3d frozen test red. (The step
// was "3c" before the S2 merge; S2's client-outdated step keeps that name.)
// ---------------------------------------------------------------------------

const TANK_STAGES: ProtTankStage[] = [
  "Launching",
  "Active",
  "Grace",
  "Frozen",
  "Settling",
  "Deleted",
  "Terminated",
];
const STOPPED: ProtTankStage[] = [
  "Frozen",
  "Settling",
  "Deleted",
  "Terminated",
];
const tankNotice = (s: ProtTankStage | null) =>
  s === "Deleted" || s === "Terminated" ? "tank_deleted" : "tank_frozen";
const withTank = (i: ShieldInputs, s: unknown): ShieldInputs => ({
  ...i,
  tankStage: s as ProtTankStage | null,
});

/** One non-green shield per step, without a tank stage. */
const NOT_GREEN: [string, ShieldInputs][] = [
  ["1", green({ serverProtected: false })],
  ["2", green({ capable: false })],
  ["3", green({ seatListError: "bad_sig" })],
  ["3 owner", withVerdict("owner_changed")],
  ["3b", green({ groupError: "unknown" })],
  ["3c", green({ clientOutdated: 2 })],
  ["4", green({ native: null })],
  ["5", withVerdict("not_seated")],
  ["5b", green({ native: notHeld(), capacity: { reason: "group_full" } })],
  ["6 brief", withVerdict("roster_mismatch")],
  [
    "6 hostile",
    withVerdict("roster_mismatch", { rosterMismatchAgeMs: 60_000 }),
  ],
  ["6c", green({ signerLeafMissingRetries: 3 })],
  ["6d", green({ welcomeRetriesExhausted: true })],
  ["7", withVerdict("joining")],
  ["7 behind", green({ seatListError: "seat_list_behind" })],
  ["7 server", green({ serverGroup: serverGroup({ current_epoch: 9 }) })],
  ["9", green({ native: nativeOk({ self_seated: false }) })],
  ["9 bogus", withVerdict("bogus")],
];
// S2's 3c (client outdated, composer hidden) also precedes the tank step.
const LOUD_STEPS = ["1", "2", "3", "3b", "3c"];

test("S5b step 3d: every stopped tank stage is frozen with its notice, over steps 4-9", () => {
  assert.deepEqual([...PROT_TANK_STOPPED_STAGES].sort(), [...STOPPED].sort());
  for (const stage of STOPPED) {
    const want = { state: "frozen", step: "3d", notice: tankNotice(stage) };
    assert.deepEqual(explainShield(withTank(green(), stage)), want, stage);
    let covered = 0;
    for (const [label, i] of NOT_GREEN) {
      const base = explainShield(i);
      assert.ok(base, label);
      if (LOUD_STEPS.includes(base.step)) continue;
      covered++;
      assert.deepEqual(
        explainShield(withTank(i, stage)),
        want,
        `${stage}/${label}`,
      );
    }
    assert.ok(covered >= 10, `${stage}: ${covered} later-step samples`);
  }
  const p = shieldPresentation("frozen");
  assert.equal(p.composer, "hidden");
  assert.equal(p.notice, "tank_frozen");
});

test("S5b step 3d: steps 1-3c still win over a stopped tank (an alert is never hidden)", () => {
  let loud = 0;
  for (const [label, i] of NOT_GREEN) {
    const base = explainShield(i);
    assert.ok(base, label);
    if (!LOUD_STEPS.includes(base.step)) continue;
    loud++;
    for (const stage of STOPPED) {
      assert.deepEqual(
        explainShield(withTank(i, stage)),
        base,
        `${stage}/${label}`,
      );
    }
  }
  assert.equal(loud, 6);
});

test("S5b step 3d: an unrecognised tank stage fails closed (frozen, composer hidden)", () => {
  assert.deepEqual(
    [...PROT_TANK_SENDING_STAGES, ...PROT_TANK_STOPPED_STAGES].sort(),
    [...TANK_STAGES].sort(),
  );
  const want = { state: "frozen", step: "3d", notice: "tank_frozen" };
  const unknown = ["Bogus", "grace", "ACTIVE", "Frozen ", " ", 7, 0, true, {}];
  for (const stage of unknown) {
    const at = JSON.stringify(stage);
    assert.deepEqual(explainShield(withTank(green(), stage)), want, at);
    for (const [label, i] of NOT_GREEN) {
      const base = explainShield(i);
      assert.ok(base, label);
      // steps 1-3c keep their answer; every later step reads frozen
      assert.deepEqual(
        explainShield(withTank(i, stage)),
        LOUD_STEPS.includes(base.step) ? base : want,
        `${at}/${label}`,
      );
    }
  }
  assert.equal(shieldPresentation("frozen").composer, "hidden");
  // no tank: null, undefined and the empty string
  for (const stage of [null, undefined, ""]) {
    expectShield(withTank(green(), stage), "protected", "8", String(stage));
  }
});

test("S5b D14: Grace over a green shield is `grace` at step 8 and the composer stays enabled", () => {
  assert.deepEqual(explainShield(withTank(green(), "Grace")), {
    state: "grace",
    step: "8",
    notice: "tank_grace",
  });
  const p = shieldPresentation("grace");
  assert.equal(p.composer, "enabled");
  assert.equal(p.notice, "tank_grace");
  assert.equal(p.tintName, false);
  assert.equal(p.glyph, "verified_user");
});

test("S5b: Grace never lifts a non-green shield; Launching / Active / none leave S1's answer", () => {
  for (const [label, i] of NOT_GREEN) {
    const base = explainShield(i);
    for (const stage of ["Grace", "Launching", "Active", null, undefined]) {
      assert.deepEqual(
        explainShield(withTank(i, stage)),
        base,
        `${String(stage)}/${label}`,
      );
    }
  }
  for (const stage of ["Launching", "Active", null, undefined]) {
    expectShield(withTank(green(), stage), "protected", "8", String(stage));
  }
});

test("S5b never plaintext, never unprotected: no tank stage opens a composer S1 kept shut", () => {
  const samples: [string, ShieldInputs][] = [
    ["green", green()],
    ["green unpinned", green({ locallyPinned: false })],
    ...NOT_GREEN,
  ];
  let checked = 0;
  for (const [label, i] of samples) {
    const base = explainShield(i);
    for (const stage of [...TANK_STAGES, null, undefined, "Bogus", 7]) {
      const e = explainShield(withTank(i, stage));
      const at = `${String(stage)}/${label}`;
      checked++;
      // a protected or pinned channel always keeps a shield
      assert.ok(e, at);
      const composer = shieldPresentation(e.state).composer;
      if (composer === "enabled") {
        // only green prerequisites ever send
        assert.ok(e.state === "protected" || e.state === "grace", at);
        assert.equal(e.step, "8", at);
        assert.equal(base?.state, "protected", at);
      }
      // a stopped stage, or one this client does not recognise
      const stops =
        stage !== null &&
        stage !== undefined &&
        !["Launching", "Active", "Grace"].includes(stage as string);
      if (stops) {
        assert.notEqual(composer, "enabled", at);
        assert.ok(e.state !== "protected" && e.state !== "grace", at);
      }
      if (e.state === "grace") assert.equal(stage, "Grace", at);
      if (e.state === "frozen") assert.ok(stops, at);
      assert.equal(e.notice === null, e.state === "protected", at);
      if (e.notice !== null) {
        assert.ok(PROTECTED_NOTICE_KINDS.includes(e.notice), at);
      }
    }
  }
  assert.ok(checked > 100, `${checked}`);
  // no shield stays no shield
  for (const stage of TANK_STAGES) {
    const none = green({ serverProtected: false, locallyPinned: false });
    assert.equal(explainShield(withTank(none, stage)), null, stage);
  }
});

test("S5b shieldInputsFromView carries flags.tankStage (null when absent)", () => {
  const flags = { serverProtected: true, locallyPinned: false, capable: true };
  assert.equal(shieldInputsFromView(null, flags, 0).tankStage, null);
  assert.equal(
    shieldInputsFromView(null, { ...flags, tankStage: null }, 0).tankStage,
    null,
  );
  const frozen = shieldInputsFromView(
    null,
    { ...flags, tankStage: "Frozen" },
    0,
  );
  assert.equal(frozen.tankStage, "Frozen");
  // 3d precedes step 4: a loading view of a frozen channel is frozen
  assert.deepEqual(explainShield(frozen), {
    state: "frozen",
    step: "3d",
    notice: "tank_frozen",
  });
});

test("S5b notice kinds and copy (contracts 16.4, verbatim)", () => {
  for (const k of ["tank_grace", "tank_frozen", "tank_deleted"] as const) {
    assert.ok(PROTECTED_NOTICE_KINDS.includes(k), k);
  }
  const copy = readFileSync(
    new URL("./protectedCopy.ts", import.meta.url),
    "utf8",
  );
  for (const [kind, text] of [
    [
      "tank_grace",
      "Grace period: new members can't be added until it's topped up.",
    ],
    ["tank_frozen", "Frozen: top it up to send messages again."],
    ["tank_deleted", "Deleted from Sloga's servers."],
  ]) {
    assert.ok(
      copy.includes(`case "${kind}":\n      return t\`${text}\`;`),
      kind,
    );
  }
});

test("S5b ProtTankFrozen: its own notice, and recognised for the latch", () => {
  const refusal = {
    source: "server",
    status: 403,
    type: "ProtTankFrozen",
    body: { type: "ProtTankFrozen" },
  };
  assert.ok(
    (PROTECTED_SERVER_ERROR_TYPES as readonly string[]).includes(
      "ProtTankFrozen",
    ),
  );
  for (const op of OPS) {
    const u = ui(refusal, op);
    wellFormed(u, op);
    assert.deepEqual(
      u,
      op === "message"
        ? { kind: "marker", marker: "error", tag: "ProtTankFrozen" }
        : {
            kind: "notice",
            notice: "tank_frozen",
            max: null,
            tag: "ProtTankFrozen",
          },
      op,
    );
  }
  for (const yes of [
    refusal,
    { ...refusal, type: null },
    { type: "ProtTankFrozen" },
    new ProtectedSendError(refusal),
    new ProtectedSendError({ type: "ProtTankFrozen" }),
  ]) {
    assert.equal(isProtTankFrozenRefusal(yes), true, JSON.stringify(yes));
  }
  for (const no of [
    null,
    undefined,
    "ProtTankFrozen",
    {},
    { type: "NotSeated" },
    { ...refusal, type: "ProtTankFrozenX", body: {} },
    { source: "native", error: { type: "ProtTankFrozen" } },
    { source: "native", type: "ProtTankFrozen" },
    { source: "transport" },
    { source: "client", reason: "ProtTankFrozen" },
    new ProtectedSendError({ source: "transport" }),
    new ProtectedSendError("ProtTankFrozen"),
    new Error("ProtTankFrozen"),
  ]) {
    assert.equal(isProtTankFrozenRefusal(no), false, String(no));
  }
});

test("S5b latch: a ProtTankFrozen refusal reads Frozen until the next tank read", () => {
  const at = 1_000_000;
  const active = { stage: "Active" as ProtTankStage };
  const latch = (summary: unknown): ProtTankRefusalLatch => ({
    summary,
    atMs: at,
  });
  // no latch: the stored stage, null without a tank
  assert.equal(effectiveTankStage(undefined, undefined, at), null);
  assert.equal(effectiveTankStage(null, null, at), null);
  assert.equal(effectiveTankStage(active, null, at), "Active");
  // a refusal over a stale summary, or over none (22.1 item 3)
  assert.equal(effectiveTankStage(active, latch(active), at + 1), "Frozen");
  assert.equal(effectiveTankStage(undefined, latch(null), at + 1), "Frozen");
  assert.equal(effectiveTankStage(null, latch(null), at + 1), "Frozen");
  // the next read stores a new object (or deletes it): the latch ends
  const reread = { stage: "Active" as ProtTankStage };
  assert.equal(effectiveTankStage(reread, latch(active), at + 1), "Active");
  assert.equal(effectiveTankStage(undefined, latch(active), at + 1), null);
  const grace = { stage: "Grace" as ProtTankStage };
  assert.equal(effectiveTankStage(grace, latch(active), at + 1), "Grace");
  // a stored stopped stage wins over the latch (more specific notice)
  const deleted = { stage: "Deleted" as ProtTankStage };
  assert.equal(effectiveTankStage(deleted, latch(deleted), at + 1), "Deleted");
  // the bound, and a clock that went backwards
  const end = at + PROT_TANK_REFUSAL_LATCH_MS;
  assert.equal(effectiveTankStage(active, latch(active), end - 1), "Frozen");
  assert.equal(effectiveTankStage(active, latch(active), end), "Active");
  assert.equal(
    effectiveTankStage(active, latch(active), at - 60_000),
    "Frozen",
  );
  assert.equal(protTankRefusalLatched(latch(null), undefined, at), true);
  assert.equal(protTankRefusalLatched(latch(null), active, at), false);
  // the recheck timer
  assert.equal(
    protTankRefusalRecheckInMs(latch(active), active, at + 1_000),
    PROT_TANK_REFUSAL_LATCH_MS - 1_000,
  );
  assert.equal(protTankRefusalRecheckInMs(latch(active), reread, at), null);
  assert.equal(protTankRefusalRecheckInMs(null, active, at), null);
  assert.equal(protTankRefusalRecheckInMs(latch(active), active, end), null);
  // end to end: latched → frozen with a hidden composer; re-read → green
  const latched = explainShield(
    withTank(green(), effectiveTankStage(active, latch(active), at + 1)),
  );
  assert.ok(latched);
  assert.deepEqual(latched, {
    state: "frozen",
    step: "3d",
    notice: "tank_frozen",
  });
  assert.equal(shieldPresentation(latched.state).composer, "hidden");
  expectShield(
    withTank(green(), effectiveTankStage(reread, latch(active), at + 1)),
    "protected",
    "8",
  );
});

test("S5b 22.1 item 6: the tank stage never hides delete, react or pin", () => {
  // Frozen allows delete / un-react / unpin; the action lists take no tank
  // input, so a frozen channel keeps the kept actions.
  for (const a of ["delete", "react", "pin", "copy"] as const) {
    assert.ok((PROTECTED_KEPT_ACTIONS as readonly string[]).includes(a), a);
    assert.equal(protectedActionsBlocked(true, a), false, a);
  }
  assert.equal(protectedActionsBlocked.length, 2);
});

test("S5b wiring (scan): the shield's tankStage comes from client.protTanks plus the latch", () => {
  const src = readFileSync(
    new URL("./useProtectedChannel.ts", import.meta.url),
    "utf8",
  );
  const start = src.indexOf("export function useProtectedShield(");
  const body = src.slice(
    start,
    src.indexOf("export function useProtectedChannelOpen(", start),
  );
  assert.ok(start >= 0 && body.length > 0);
  assert.match(
    body,
    /tankStage: effectiveTankStage\(\s*c\.protTanks\.get\(id\),\s*tankRefusals\(\)\.get\(id\),\s*nowMs,\s*\)/,
  );
  assert.match(body, /protTankRefusalRecheckInMs\(/);
  assert.match(
    src,
    /export function noteProtTankRefusal\([\s\S]*?isProtTankFrozenRefusal\(error\)/,
  );
});

// ---------------------------------------------------------------------------
// S3: channel files
// ---------------------------------------------------------------------------

const FILE_OPS = ["upload", "download"] as const;
const fileUi = (err: unknown, op: ProtectedErrorOp, files = true) =>
  protectedNoticeForError(err, { op, files });
const server = (
  type: string | null,
  body: Record<string, unknown> = {},
  status = 400,
) => ({
  source: "server",
  status,
  type,
  body: type ? { type, ...body } : body,
});

test("S3 attachments is hidden unless the caller's policy says a literal true", () => {
  // callers that pass nothing, as before S3
  assert.equal(protectedActionsBlocked(true, "attachments"), true);
  assert.equal(protectedActionsBlocked(true, "attachments", {}), true);
  assert.equal(
    protectedActionsBlocked(true, "attachments", { attachments: true }),
    false,
  );
  for (const v of [false, undefined, null, 1, "true", {}]) {
    assert.equal(
      protectedActionsBlocked(true, "attachments", {
        attachments: v as boolean,
      }),
      true,
      String(v),
    );
  }
  // off a protected channel it is never hidden, whatever the policy says
  for (const attachments of [true, false]) {
    assert.equal(
      protectedActionsBlocked(false, "attachments", { attachments }),
      false,
    );
  }
});

test("S3 no other hidden action is opened by it, and no kept one is closed", () => {
  for (const a of PROTECTED_HIDDEN_ACTIONS) {
    const want = a !== "attachments";
    assert.equal(
      protectedActionsBlocked(true, a, { attachments: true }),
      want,
      a,
    );
    assert.equal(
      protectedActionsBlocked(true, a, { attachments: false }),
      true,
      a,
    );
  }
  for (const a of ["camera", "gif", "voice_message", "stickers"] as const) {
    assert.ok(PROTECTED_HIDDEN_ACTIONS.includes(a), a);
  }
  for (const a of PROTECTED_KEPT_ACTIONS) {
    for (const attachments of [true, false]) {
      assert.equal(protectedActionsBlocked(true, a, { attachments }), false, a);
    }
  }
  // an unknown key or an unknown action opens nothing
  assert.equal(
    protectedActionsBlocked(true, "camera", { camera: true } as never),
    true,
  );
  assert.equal(
    protectedActionsBlocked(true, "launch_rocket" as ProtectedAction, {
      attachments: true,
    }),
    true,
  );
});

test("S3 server types: each has its own notice on every op", () => {
  const want = {
    ProtectedBlobInvalid: "files_send_failed",
    ProtectedStorageFull: "storage_full",
    ProtectedStorageShareFull: "storage_share_full",
  } as const;
  for (const [type, notice] of Object.entries(want)) {
    assert.ok(
      (PROTECTED_SERVER_ERROR_TYPES as readonly string[]).includes(type),
    );
    for (const op of [...OPS, ...FILE_OPS]) {
      const u = fileUi(server(type, { used: 1, allowance: 2 }, 409), op);
      wellFormed(u, `${type}/${op}`);
      assert.equal(brief(u), op === "message" ? "marker:error" : notice, op);
      assert.equal(u.tag, type);
      // the bytes are never shown
      assert.equal(u.kind === "notice" ? u.max : null, null);
    }
  }
  for (const op of [...OPS, ...FILE_OPS]) {
    assert.equal(
      brief(
        fileUi(
          server("FeatureDisabled", { feature: "protected_attachments" }),
          op,
        ),
      ),
      op === "message" ? "marker:error" : "files_unavailable",
      op,
    );
  }
  // the generic types stay out of the list Overview filters on
  for (const type of ["MissingPermission", "NotFound", "FileTooLarge"]) {
    assert.ok(
      !(PROTECTED_SERVER_ERROR_TYPES as readonly string[]).includes(type),
      type,
    );
  }
});

test("S3 the file routes' generic answers (7.7.14), per direction", () => {
  const table: [unknown, string, string][] = [
    [
      server("MissingPermission", { permission: "SendMessage" }, 403),
      "files_not_permitted",
      "file_load_failed",
    ],
    [server("ProtTankFrozen", {}, 403), "uploads_frozen", "downloads_frozen"],
    [server("NotFound", {}, 404), "files_send_failed", "file_unavailable"],
    [server("FileTooSmall", {}, 422), "file_empty", "file_load_failed"],
    [server("InternalError", {}, 500), "files_send_failed", "file_load_failed"],
    [
      server("NotAuthenticated", {}, 401),
      "files_send_failed",
      "file_load_failed",
    ],
    [server(null, {}, 416), "files_send_failed", "file_load_failed"],
    [server("NotSeated", {}, 403), "not_seated", "not_seated"],
    [
      server("ProtectedChannelResecuring", { reason: "pending_removal" }, 409),
      "resecuring",
      "resecuring",
    ],
    [
      server(
        "ProtectedChannelResecuring",
        { reason: "owner_device_lost" },
        409,
      ),
      "owner_device_lost",
      "owner_device_lost",
    ],
    [
      server("FeatureDisabled", { feature: "e2ee" }),
      "encryption_unavailable",
      "encryption_unavailable",
    ],
    [{ source: "transport" }, "network_error", "network_error"],
    [
      { source: "client", reason: "upload_stopped" },
      "upload_stopped",
      "upload_stopped",
    ],
    [
      { source: "client", reason: "later" },
      "files_send_failed",
      "file_load_failed",
    ],
    [{ source: "martian" }, "files_send_failed", "file_load_failed"],
    [null, "files_send_failed", "file_load_failed"],
    [new Error("boom"), "files_send_failed", "file_load_failed"],
    ["boom", "files_send_failed", "file_load_failed"],
  ];
  for (const [err, up, down] of table) {
    for (const [op, want] of [
      ["upload", up],
      ["download", down],
    ] as const) {
      const u = fileUi(err, op);
      wellFormed(u, `${String(err)}/${op}`);
      assert.equal(brief(u), want, `${JSON.stringify(err)}/${op}`);
      // a file failure is never the red verification notice
      assert.notEqual(brief(u), "unverified");
    }
  }
  assert.deepEqual(
    fileUi(server("FileTooLarge", { max: 20_971_852 }), "upload"),
    {
      kind: "notice",
      notice: "file_too_large",
      max: 20_971_852,
      tag: "FileTooLarge",
    },
  );
  for (const max of [undefined, -1, "9", 1.5]) {
    const u = fileUi(server("FileTooLarge", { max }), "upload");
    assert.equal(u.kind === "notice" && u.max, null, String(max));
  }
  assert.equal(
    brief(fileUi(server("FileTooLarge", { max: 1 }), "download")),
    "file_load_failed",
  );
});

test("S3 a send: UploadFiles names files, other permissions and a send without files are unchanged", () => {
  const upload = server(
    "MissingPermission",
    { permission: "UploadFiles" },
    403,
  );
  for (const files of [true, false]) {
    assert.equal(brief(fileUi(upload, "send", files)), "files_not_permitted");
  }
  assert.equal(
    brief(
      fileUi({ type: "MissingPermission", permission: "UploadFiles" }, "send"),
    ),
    "files_not_permitted",
  );
  for (const permission of ["SendMessage", "Masquerade", undefined, 7]) {
    for (const files of [true, false]) {
      assert.equal(
        brief(
          fileUi(server("MissingPermission", { permission }), "send", files),
        ),
        "unverified",
        String(permission),
      );
    }
  }
  for (const op of ["owner", "action", "channel", "transfer"] as const) {
    assert.equal(brief(fileUi(upload, op)), "unverified", op);
  }
  // `files` means nothing off a send. A send of text that must wait says so
  // too (the flow hands a 429 up only when the wait is too long to sit out);
  // it reads no other file rule.
  const slow = server("InSlowmode", { retry_after: 5 }, 429);
  for (const err of [slow, server(null, { retry_after: 5_000 }, 429)]) {
    assert.deepEqual(
      (({ kind, ...rest }) => [kind, rest.tag])(fileUi(err, "send", false)),
      ["notice", err === slow ? "InSlowmode" : "429"],
    );
    assert.equal(brief(fileUi(err, "send", false)), "files_retry_later");
  }
  for (const err of [
    server("InSlowmode", { retry_after: 5 }, 400),
    server("Later", { retry_after: 5 }, 429),
    { type: "InSlowmode", retry_after: 5 },
    server("NotFound", {}, 404),
  ]) {
    assert.equal(brief(fileUi(err, "send", false)), "unverified");
  }
  assert.equal(brief(fileUi(slow, "action", true)), "unverified");
  assert.equal(brief(fileUi(slow, "owner", true)), "resecured_too_often");
  assert.equal(brief(fileUi(slow, "send", true)), "files_retry_later");
  // the possibly-delivered answer is untouched by files
  assert.equal(
    brief(fileUi(server("DuplicateNonce", {}, 409), "send")),
    "maybe_unsent",
  );
  // a frozen channel takes no text either: the general line
  assert.equal(
    brief(fileUi(server("ProtTankFrozen", {}, 403), "send")),
    "tank_frozen",
  );
  // an unmapped refusal of a send with files still fails closed
  assert.equal(brief(fileUi(server("InvalidOperation"), "send")), "unverified");
});

test("S3 429: seconds in InSlowmode, milliseconds in the rate limiter's body", () => {
  const cases: [unknown, number | null][] = [
    [server("InSlowmode", { retry_after: 32_155 }, 429), 32_155_000],
    [{ type: "InSlowmode", retry_after: 5 }, 5_000],
    [server(null, { retry_after: 1_500 }, 429), 1_500],
    [{ retry_after: 1_500 }, 1_500],
    [server(null, { retry_after: 0.4 }, 429), 1],
    // an amount that can't be believed is no amount
    [server("InSlowmode", { retry_after: 1e12 }, 429), null],
    [server("InSlowmode", {}, 429), null],
    [server("InSlowmode", { retry_after: "5" }, 429), null],
    [server("InSlowmode", { retry_after: -5 }, 429), null],
    [server("InSlowmode", { retry_after: Number.NaN }, 429), null],
    [server(null, {}, 429), null],
    // not a 429 answer
    [server("NotFound", { retry_after: 5 }, 404), null],
    [{ source: "native", error: { retry_after: 5 } }, null],
    [{ source: "transport", retry_after: 5 }, null],
    [null, null],
    ["429", null],
  ];
  for (const [err, ms] of cases) {
    assert.equal(protectedRetryAfterMs(err), ms, JSON.stringify(err));
    assert.equal(protectedRetryAfterMs(new ProtectedSendError(err)), ms);
  }
  const retry = (err: unknown, op: ProtectedErrorOp) => {
    const u = fileUi(err, op);
    return u.kind === "notice" ? [u.notice, u.max, u.tag] : u.kind;
  };
  for (const op of ["upload", "download", "send"] as const) {
    assert.deepEqual(
      retry(server("InSlowmode", { retry_after: 32_155 }, 429), op),
      [
        op === "download" ? "downloads_used_up" : "files_retry_later",
        32_155,
        "InSlowmode",
      ],
      op,
    );
    // rounded up, so never sooner than the server said
    assert.deepEqual(
      retry(server(null, { retry_after: 1_001 }, 429), op),
      ["files_retry_later", 2, "429"],
      op,
    );
    assert.deepEqual(
      retry(server(null, {}, 429), op),
      ["files_retry_later", null, "429"],
      op,
    );
  }
});

test("S3 native attachment errors: file copy on a file op, fail closed off one", () => {
  const table: Record<string, [string, string]> = {
    attachment_budget_exceeded: ["files_too_long", "file_load_failed"],
    attachment_scope_mismatch: ["files_send_failed", "file_load_failed"],
    attachment_busy: ["files_send_failed", "file_load_failed"],
    attachment_refetch_limit: ["files_send_failed", "file_limit_today"],
    attachment_unavailable: ["files_send_failed", "file_load_failed"],
    attachment_digest_mismatch: ["files_send_failed", "file_load_failed"],
  };
  for (const [tag, [up, down]] of Object.entries(table)) {
    for (const err of [native(tag), { source: "native", error: native(tag) }]) {
      for (const [op, want] of [
        ["upload", up],
        ["send", up],
        ["download", down],
      ] as const) {
        const u = fileUi(err, op);
        wellFormed(u, `${tag}/${op}`);
        assert.equal(brief(u), want, `${tag}/${op}`);
        assert.equal(u.tag, tag);
      }
      assert.equal(brief(fileUi(err, "send", false)), "unverified", tag);
      for (const op of OPS) {
        const u = ui(err, op);
        assert.equal(
          brief(u),
          op === "message" ? "marker:error" : "unverified",
          `${tag}/${op}`,
        );
      }
    }
  }
  // the text plane's own tags keep their meaning while a file moves
  for (const op of FILE_OPS) {
    assert.equal(brief(fileUi(native("not_seated"), op)), "not_seated");
    assert.equal(brief(fileUi(native("declined"), op)), "none");
  }
});

test("S3 a message row never reads a file rule", () => {
  for (const err of [
    server("InSlowmode", { retry_after: 5 }, 429),
    server(null, { retry_after: 5 }, 429),
    server("MissingPermission", { permission: "UploadFiles" }),
    server("NotFound", {}, 404),
    native("attachment_unavailable", { state: "failed" }),
  ]) {
    assert.equal(brief(fileUi(err, "message")), "marker:error");
  }
});

test("S3 the bridge's ProtectedAttachmentError: every code, per direction, by name", () => {
  // `Record`: a code the bridge adds fails tsc here.
  const table: Record<ProtectedAttachmentFailureCode, [string, string]> = {
    storage_full: ["storage_full", "file_load_failed"],
    share_full: ["storage_share_full", "file_load_failed"],
    frozen: ["uploads_frozen", "downloads_frozen"],
    not_found: ["files_send_failed", "file_unavailable"],
    rate_limited: ["files_retry_later", "files_retry_later"],
    feature_disabled: ["files_unavailable", "files_unavailable"],
    missing_permission: ["files_not_permitted", "file_load_failed"],
    resecuring: ["resecuring", "resecuring"],
    too_small: ["file_empty", "file_load_failed"],
    too_large: ["file_too_large", "file_load_failed"],
    blob_invalid: ["files_send_failed", "file_load_failed"],
    not_authenticated: ["files_send_failed", "file_load_failed"],
    server: ["files_send_failed", "file_load_failed"],
    refused: ["files_send_failed", "file_load_failed"],
    network: ["network_error", "network_error"],
    aborted: ["upload_stopped", "none"],
    not_available: ["files_not_on_device", "files_not_on_device"],
    budget_exceeded: ["files_too_long", "file_load_failed"],
    busy: ["files_send_failed", "file_load_failed"],
    refetch_limit: ["files_send_failed", "file_limit_today"],
    digest_mismatch: ["files_send_failed", "file_load_failed"],
    wrong_state: ["files_send_failed", "file_load_failed"],
    native: ["files_send_failed", "file_load_failed"],
    not_ready: ["resecuring", "resecuring"],
  };
  const error = (failure: unknown) =>
    Object.assign(new Error("ProtectedAttachmentError"), {
      name: "ProtectedAttachmentError",
      failure,
    });
  for (const [code, [up, down]] of Object.entries(table)) {
    for (const [op, want] of [
      ["upload", up],
      ["send", up],
      ["download", down],
    ] as const) {
      // `files` is not needed: the class itself says it is a file
      const u = fileUi(error({ code }), op, false);
      wellFormed(u, `${code}/${op}`);
      assert.equal(brief(u), want, `${code}/${op}`);
      assert.equal(u.tag, code);
    }
    assert.equal(brief(fileUi(error({ code }), "message")), "marker:error");
  }
  for (const failure of [{ code: "later" }, { code: "toString" }, {}, null]) {
    assert.equal(brief(fileUi(error(failure), "upload")), "files_send_failed");
    assert.equal(brief(fileUi(error(failure), "download")), "file_load_failed");
  }
  const max = (failure: unknown, op: ProtectedErrorOp) => {
    const u = fileUi(error(failure), op);
    return u.kind === "notice" ? [u.notice, u.max] : u.kind;
  };
  const wait = (retryAfterMs: unknown) =>
    max({ code: "rate_limited", retryAfterMs }, "download");
  assert.deepEqual(wait(32_155_000), ["files_retry_later", 32_155]);
  assert.deepEqual(wait(1_001), ["files_retry_later", 2]);
  const daily = { code: "rate_limited", retryAfterMs: 1_001, daily: true };
  assert.deepEqual(max(daily, "download"), ["downloads_used_up", 2]);
  assert.deepEqual(max(daily, "upload"), ["files_retry_later", 2]);
  for (const bad of [0, -1, Number.NaN, Infinity, "5", undefined, 1e15]) {
    assert.deepEqual(wait(bad), ["files_retry_later", null], String(bad));
  }
  assert.deepEqual(max({ code: "too_large", max: 9 }, "upload"), [
    "file_too_large",
    9,
  ]);
  assert.deepEqual(max({ code: "too_large", max: null }, "upload"), [
    "file_too_large",
    null,
  ]);
  assert.deepEqual(
    max({ code: "feature_disabled", feature: "e2ee" }, "upload"),
    ["encryption_unavailable", null],
  );
  assert.deepEqual(
    max({ code: "resecuring", reason: "owner_device_lost" }, "upload"),
    ["owner_device_lost", null],
  );
});

test("S3 the bridge's ProtectedAttachmentRefused and its client refusals", () => {
  const table: Record<ProtectedAttachmentRefusedReason, string> = {
    not_protected: "files_send_failed",
    flag_stripped: "flag_stripped",
    not_available: "files_not_on_device",
    too_many: "files_too_many",
    unverified: "unverified",
    flag_off: "files_unavailable",
    frozen: "uploads_frozen",
    not_seated: "not_seated",
    capacity: "capacity_device_cap",
    resecuring: "resecuring",
    not_permitted: "files_not_permitted",
  };
  const refused = (reason: unknown) =>
    Object.assign(new Error("ProtectedAttachmentRefused"), {
      name: "ProtectedAttachmentRefused",
      reason,
    });
  for (const [reason, want] of Object.entries(table)) {
    for (const op of ["upload", "send"] as const) {
      assert.equal(brief(fileUi(refused(reason), op)), want, reason);
    }
  }
  for (const bad of ["later", "toString", 7, undefined]) {
    assert.equal(brief(fileUi(refused(bad), "upload")), "files_send_failed");
  }
  for (const reason of [
    "invalid_files",
    "files_not_uploaded",
    "files_unknown",
  ]) {
    const err = { source: "client", reason };
    assert.equal(brief(fileUi(err, "send", false)), "files_send_failed");
    assert.equal(brief(fileUi(err, "owner")), "unverified");
  }
  // a send the user stopped reports nothing; off a send it means nothing
  const stopped = { source: "client", reason: "send_stopped" };
  for (const files of [true, false]) {
    assert.equal(brief(fileUi(stopped, "send", files)), "none");
  }
  assert.equal(brief(fileUi(stopped, "owner")), "unverified");
  assert.equal(brief(fileUi(stopped, "upload")), "files_send_failed");
  // the name alone is not enough for another error class
  assert.equal(
    brief(
      fileUi({ name: "ProtectedAttachmentErr", failure: {} }, "send", false),
    ),
    "unverified",
  );
});
