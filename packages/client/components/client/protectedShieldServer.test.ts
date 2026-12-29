// What a Protected server adds to the shield of one of its channels, run with
// Node's built-in runner:
//   node --test --conditions=browser components/client/protectedShieldServer.test.ts
// The shield of any other channel is in `protectedShield.test.ts`, unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AT,
  channelAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import { parseSnapshot } from "./protectedServers.ts";
import {
  type ServerSnapshot,
  PROTECTED_SERVER_GRANT_STATES,
  SNAPSHOT_STALE_MS,
} from "./protectedServerTypes.ts";
import {
  type ShieldServerCause,
  type ShieldServerFlags,
  explainShield,
  PROTECTED_NOTICE_KINDS,
  protectedNoticeForError,
  shieldInputsFromView,
  shieldPresentation,
} from "./protectedShield.ts";
import type { ProtectedChannelView } from "./protectedTextTypes.ts";

const NOW = 1_700_000_000_000;
type Over = Record<string, unknown>;

const view = (native: Over = {}, over: Over = {}): ProtectedChannelView =>
  ({
    channelId: "A",
    seatListError: null,
    groupError: null,
    native: {
      channel_id: "A",
      group_id: "G",
      epoch: 7,
      state: "active",
      members: [{ on_signed_list: true, removed_locally: false }],
      seat_list: { version: 3 },
      owner_pin: { status: "pinned" },
      self_seated: true,
      roster_matches_list: true,
      verdict: "ok",
      server_bound: "S",
      owner_signer: "known",
      ...native,
    },
    serverGroup: {
      group_id: "G",
      channel_id: "A",
      generation: 0,
      current_epoch: 7,
      members: [],
      pending_removals: [],
      member_added: [],
    },
    rosterMismatchSinceMs: null,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    capacity: null,
    clientOutdated: null,
    ...over,
  }) as unknown as ProtectedChannelView;

function snap(channel: Over | null = {}, body: Over = {}): ServerSnapshot {
  const parsed = parseSnapshot(
    "S",
    stateAnswer(
      "S",
      channel === null
        ? []
        : [channelAnswer("A", { group_id: "G", ...channel })],
      { self_seated: true, ...body },
    ),
    NOW,
  );
  assert.ok(parsed);
  return parsed;
}

/** An answer that leaves out more about channel A than the server does. */
function without(key: string): ServerSnapshot {
  const { [key]: _, ...a } = channelAnswer("A", { group_id: "G" });
  const parsed = parseSnapshot(
    "S",
    { ...stateAnswer("S", [channelAnswer("A")]), channels: [a] },
    NOW,
  );
  assert.ok(parsed);
  return parsed;
}

const FLAGS = { serverProtected: true, locallyPinned: true, capable: true };

/** The shield as the hook computes it; `server` null: not a pinned server. */
function shield(
  v: ProtectedChannelView | null,
  server: Partial<ShieldServerFlags> | null = {},
  flags: Over = {},
  now = NOW,
) {
  return explainShield(
    shieldInputsFromView(
      v,
      {
        ...FLAGS,
        ...flags,
        ...(server === null
          ? {}
          : {
              server: {
                channelId: "A",
                snapshot: snap(),
                checking: false,
                ...server,
              },
            }),
      },
      now,
    ),
  );
}

const lowered = (cause: ShieldServerCause, notice = "resecuring") => ({
  state: "resecuring",
  step: "8s",
  notice,
  cause,
});

const PERSON = [{ user_id: "U2", created_at: AT }];
const DEVICE = [{ user_id: "U2", device_id: "D2", created_at: AT }];
const LOST = {
  user_id: "U9",
  device_id: "D9",
  cause: "device_revoked",
  at: AT,
};

test("a channel in order in a Protected server is green", () => {
  assert.deepEqual(shield(view()), {
    state: "protected",
    step: "8",
    notice: null,
  });
});

// Control: drop each rule of `serverCause` in turn; its row fails.
test("what the server's answer takes away, each with its own cause", () => {
  const rows: [ShieldServerCause, Partial<ShieldServerFlags>][] = [
    ["pending_removal", { snapshot: snap({ pending_removals: PERSON }) }],
    [
      "pending_device_removal",
      { snapshot: snap({ pending_device_removals: DEVICE }) },
    ],
    ["seat_unconfirmed", { snapshot: snap({ self_seated: false }) }],
    ["behind", { snapshot: snap({ epoch: 8 }) }],
    ["behind", { snapshot: snap({ list_version: 4 }) }],
    ["behind", { snapshot: snap({ group_id: "G2" }) }],
    ["unreadable", { snapshot: snap(null, { unreadable_channels: ["A"] }) }],
    ["not_compared", { snapshot: snap(null) }],
    // Which the server always sends to someone seated there
    ["not_compared", { snapshot: without("pending_removals") }],
    ["snapshot_stale", { snapshot: undefined }],
    ["snapshot_stale", { snapshot: { ...snap(), outdated: true } }],
    ["list_checking", { checking: true }],
  ];
  for (const [cause, server] of rows) {
    assert.deepEqual(shield(view(), server), lowered(cause), cause);
  }
  assert.deepEqual(
    shield(view(), { snapshot: snap({ signer_lost: LOST }) }),
    lowered("signer_lost", "owner_device_lost"),
  );
  // Nothing can be sent meanwhile
  assert.equal(shieldPresentation("resecuring").composer, "disabled");
});

// Control: read the snapshot only, not the channel's own group answer.
test("the same from the channel's own answer, when it is the newer one", () => {
  const g = (over: Over) => {
    const v = view();
    return { ...v, serverGroup: { ...v.serverGroup, ...over } } as typeof v;
  };
  assert.equal(
    shield(g({ pending_device_removals: DEVICE }))?.cause,
    "pending_device_removal",
  );
  assert.equal(shield(g({ signer_lost: LOST }))?.cause, "signer_lost");
});

// Control: drop the `signer_removed` rule.
test("a list signed by an owner device removed since is re-securing", () => {
  assert.deepEqual(
    shield(view({ owner_signer: "removed" })),
    lowered("signer_removed"),
  );
  // The send refused for it says the same, never that the check failed
  const refusal = { source: "client", reason: "signer_removed" };
  for (const op of ["send", "upload"] as const) {
    assert.deepEqual(protectedNoticeForError(refusal, { op }), {
      kind: "notice",
      notice: "resecuring",
      max: null,
      tag: "client",
    });
  }
  assert.equal(
    protectedNoticeForError(refusal, { op: "message" }).kind,
    "marker",
  );
});

// Control: measure the age against `fetchedAt` itself.
test("green ends when the snapshot is 12 minutes old", () => {
  const at = (age: number) => shield(view(), {}, {}, NOW + age);
  assert.equal(at(SNAPSHOT_STALE_MS - 1)?.state, "protected");
  assert.deepEqual(at(SNAPSHOT_STALE_MS), lowered("snapshot_stale"));
});

// Control: drop the `rejoin` line of `shieldInputsFromView`.
test("a rejoin that waits for 'Retry' is never green and says so", () => {
  const stopped = { rejoin: { state: "stopped" } };
  assert.deepEqual(
    shield(view({ state: "left", verdict: "no_group" }, stopped)),
    {
      state: "resecuring",
      step: "7",
      notice: "resecuring",
      cause: "rejoin_stopped",
    },
  );
  assert.deepEqual(shield(view({}, stopped)), lowered("rejoin_stopped"));
  const waiting = { rejoin: { state: "waiting", retryAtMs: NOW + 1 } };
  assert.equal(shield(view({}, waiting))?.cause, "rejoin_waiting");
});

// Control: drop the conflict rule of `explainShield`.
test("a channel this device holds elsewhere is red, before every softer state", () => {
  for (const reason of ["other_owner", "other_server", "ordinary"] as const) {
    const snapshot = { ...snap(), conflicts: new Map([["A", reason]]) };
    for (const v of [view(), view({ verdict: "not_seated" }), null]) {
      assert.deepEqual(shield(v, { snapshot }), {
        state: "unverified",
        step: "8s",
        notice: "unverified",
        cause: "conflict",
      });
    }
  }
  // Another channel's conflict is not this one's
  const snapshot = { ...snap(), conflicts: new Map([["B", "ordinary"]]) };
  assert.equal(
    shield(view(), { snapshot } as Partial<ShieldServerFlags>)?.state,
    "protected",
  );
});

// Control: drop the `owner_conflict` line of `serverConflict`.
test("another owner than the one held here: red whatever the channel says", () => {
  const snapshot = { ...snap(), owner_conflict: true as const };
  for (const v of [view(), view({ verdict: "not_seated" }), null]) {
    const got = shield(v, { snapshot });
    assert.deepEqual([got?.state, got?.cause], ["unverified", "conflict"]);
  }
  // Also when the snapshot is an old one
  const old = shield(view(), { snapshot: { ...snapshot, outdated: true } });
  assert.equal(old?.state, "unverified");
});

// Control: drop the `server_bound` or the `server_ordinary` line there, or
// the `canBind` line of `serverCause`.
test("before the store's first answer the channel's own binding counts", () => {
  assert.equal(shield(view({ server_bound: "S2" }))?.cause, "conflict");
  assert.equal(shield(view({ server_ordinary: true }))?.cause, "conflict");
  const unbound = view({ server_bound: undefined });
  assert.deepEqual(shield(unbound, { canBind: true }), lowered("not_compared"));
  // An app that can't tie channels to a server keeps the channel rules
  for (const server of [{}, { canBind: false }]) {
    assert.equal(shield(unbound, server)?.state, "protected");
  }
  assert.equal(shield(view(), { canBind: true })?.state, "protected");
});

// Control: drop the `unreadable` rule at step 5.
test("an unreadable channel is not 'no seat'", () => {
  const unreadable = snap(null, { unreadable_channels: ["A"] });
  const seatless = view({ verdict: "not_seated" });
  assert.equal(shield(seatless)?.state, "not_seated");
  assert.deepEqual(
    shield(seatless, { snapshot: unreadable }),
    lowered("unreadable"),
  );
});

/** Channels in every other state. */
const STATES: [string, ProtectedChannelView | null, Over][] = [
  ["green", view(), {}],
  ["grace", view(), { tankStage: "Grace" }],
  ["frozen", view(), { tankStage: "Frozen" }],
  ["flag stripped", view(), { serverProtected: false }],
  ["not capable", view(), { capable: false }],
  ["bad signature", view({}, { seatListError: "bad_sig" }), {}],
  ["owner mismatch", view({}, { seatListError: "server_owner_mismatch" }), {}],
  ["loading", null, {}],
  ["not seated", view({ verdict: "not_seated" }), {}],
  ["joining", view({ verdict: "joining" }), {}],
  ["no such verdict", view({ verdict: "later" }), {}],
];

// Control: ask `serverCause` before step 3, so that it replaces a red.
test("it only takes green or grace away: every other state stays as it was", () => {
  for (const [label, v, flags] of STATES) {
    // The channel's own state: the same view, tied to no server
    const free = v && {
      ...v,
      native: v.native && { ...v.native, server_bound: undefined },
    };
    const before = shield(free, null, flags);
    const after = shield(v, { snapshot: undefined }, flags);
    const green = before?.state === "protected" || before?.state === "grace";
    // A channel whose messages were refused gets the server's words, no more
    const words = label === "frozen" ? { cause: "server_stopped" } : {};
    const same = before && { ...before, ...words };
    assert.deepEqual(after, green ? lowered("snapshot_stale") : same, label);
    // The best answer there is changes nothing either
    assert.deepEqual(shield(v, {}, flags), same, label);
  }
});

/**
 * What the server does with a message in each of its states: it looks at the
 * channel's own row, which follows the server's state (Active, Grace, Frozen,
 * Deleted) and stays as it was while the server is being deleted.
 */
const MESSAGES: Record<
  (typeof PROTECTED_SERVER_GRANT_STATES)[number],
  "taken" | "refused" | "as before"
> = {
  active: "taken",
  grace: "taken",
  frozen: "refused",
  expired: "refused",
  terminated: "refused",
  ending: "as before",
};

// Control: leave the server's state out of step 3d, or out of step 8.
test("the message box is closed in every state in which the server refuses", () => {
  for (const state of PROTECTED_SERVER_GRANT_STATES) {
    const got = shield(view(), { snapshot: snap({}, { state }) });
    const box = shieldPresentation(got!.state).composer;
    assert.equal(
      box,
      MESSAGES[state] === "refused" ? "hidden" : "enabled",
      state,
    );
    assert.equal(
      got?.cause,
      state === "active" ? undefined : `server_${state}`,
      state,
    );
    assert.equal(got?.state === "protected", state === "active", state);
  }
  // Not known is not fine
  const later = shield(view(), { snapshot: snap({}, { state: "later" }) });
  assert.deepEqual([later?.state, later?.cause], ["frozen", "server_unknown"]);
});

// Control: read the server's state only from a fresh snapshot.
test("an old answer still closes the box, and an alarm is never hidden by it", () => {
  const frozen = snap({}, { state: "frozen" });
  const old = { snapshot: { ...frozen, outdated: true } };
  assert.equal(shield(view(), old)?.cause, "server_frozen");
  const closed = { snapshot: snap({}, { state: "terminated" }) };
  for (const v of [null, view({ verdict: "not_seated" })]) {
    assert.equal(shield(v, closed)?.cause, "server_terminated");
  }
  for (const [v, over] of [
    [view({}, { seatListError: "bad_sig" }), closed],
    [view({ server_bound: "S2" }), closed],
  ] as const) {
    assert.equal(shield(v, over)?.state, "unverified");
  }
});

// Control: take the server's word for a refused message away.
test("a refused message closes the box also where the server's state says nothing", () => {
  const refused = { tankStage: "Frozen" };
  for (const [state, cause] of [
    ["active", "server_stopped"],
    ["grace", "server_stopped"],
    ["ending", "server_ending"],
    ["expired", "server_expired"],
  ] as const) {
    const got = shield(view(), { snapshot: snap({}, { state }) }, refused);
    assert.deepEqual([got?.state, got?.cause], ["frozen", cause], state);
  }
  // Files: "deleted" only where they are
  const notice = (state: string) =>
    shield(view(), { snapshot: snap({}, { state }) }, refused)?.notice;
  assert.equal(notice("frozen"), "tank_frozen");
  assert.equal(notice("expired"), "tank_deleted");
  // "Deleted from Sloga's servers." is not this shield's to say
  for (const tankStage of [undefined, "Frozen", "Deleted", "Terminated"]) {
    const closed = { snapshot: snap({}, { state: "terminated" }) };
    const got = shield(view(), closed, { tankStage });
    assert.equal(got?.notice, "tank_frozen", String(tankStage));
    assert.equal(got?.cause, "server_terminated");
  }
  assert.equal(shield(view(), null, refused)?.cause, undefined);
});

// Control: leave the cause out of step 2.
test("a device that can't open the channel hears that the server is closed", () => {
  const at = (state: string) =>
    shield(null, { snapshot: snap({}, { state }) }, { capable: false });
  assert.deepEqual(at("terminated"), {
    state: "not_available",
    step: "2",
    notice: "not_available",
    cause: "server_terminated",
  });
  // Any other state can be read in another app, so that one is named
  for (const state of ["active", "grace", "frozen", "expired", "ending"]) {
    assert.equal(at(state)?.cause, undefined, state);
  }
});

const SIGNERS = {
  known: "known",
  removed: "removed",
  unknown: "unknown",
  missing: undefined,
} as const;

// Control: drop each half of the `signer_unknown` rule.
test("the owner's device that signed the list: every answer, bound and not", () => {
  const got = (owner_signer: unknown, server_bound: string | undefined) => {
    // canBind false: the rule about unbound channels of its own stays out
    const s = shield(view({ owner_signer, server_bound }), { canBind: false });
    return s?.cause === undefined ? s?.state : `${s.state} ${s.cause}`;
  };
  const unknown = "resecuring signer_unknown";
  const removed = "resecuring signer_removed";
  const expected = {
    known: { bound: "protected", unbound: "protected" },
    removed: { bound: removed, unbound: removed },
    unknown: { bound: unknown, unbound: unknown },
    // An older app answers neither field
    missing: { bound: unknown, unbound: "protected" },
  };
  for (const [name, signer] of Object.entries(SIGNERS)) {
    const at = expected[name as keyof typeof SIGNERS];
    assert.equal(got(signer, "S"), at.bound, `${name}, bound`);
    assert.equal(got(signer, undefined), at.unbound, `${name}, unbound`);
  }
  // Where channels are bound, an unbound one is never green either
  for (const signer of ["known", undefined]) {
    const s = shield(view({ owner_signer: signer, server_bound: undefined }), {
      canBind: true,
    });
    assert.equal(s?.cause, "not_compared", String(signer));
  }
});

// Control: ask for the signer before the pending removal, or after the
// snapshot's age.
test("an unknown signer hides nothing known, and is more than not known", () => {
  const unknown = view({ owner_signer: "unknown" });
  const removal = snap({ pending_removals: PERSON });
  assert.equal(
    shield(unknown, { snapshot: removal })?.cause,
    "pending_removal",
  );
  assert.equal(
    shield(unknown, { snapshot: snap({ list_version: 4 }) })?.cause,
    "behind",
  );
  assert.equal(
    shield(unknown, { snapshot: undefined })?.cause,
    "signer_unknown",
  );
  // An alarm, a closed box or a lost seat stays what it was
  for (const v of [
    view({ owner_signer: "unknown", verdict: "not_seated" }),
    view({ owner_signer: "unknown" }, { seatListError: "bad_sig" }),
  ]) {
    const plain = { ...v, native: { ...v.native, owner_signer: "known" } };
    assert.deepEqual(shield(v), shield(plain as ProtectedChannelView));
  }
});

// Control: read `owner_signer` outside `i.server`.
test("a channel outside Protected servers never looks at its signer", () => {
  for (const [name, owner_signer] of Object.entries(SIGNERS)) {
    const v = view({ owner_signer, server_bound: undefined });
    assert.deepEqual(
      explainShield(shieldInputsFromView(v, FLAGS, NOW)),
      { state: "protected", step: "8", notice: null },
      name,
    );
  }
});

/** Every combination of what a shield without a server is worked out from. */
function* plainShields() {
  const natives: Over[] = [
    {},
    { verdict: "not_seated" },
    { verdict: "roster_mismatch" },
    { verdict: "owner_changed" },
    { verdict: "no_group" },
    { verdict: "poisoned" },
    { self_seated: false },
    { epoch: 6 },
    { group_id: "OLD" },
    { state: "left" },
    { members: [{ on_signed_list: true, removed_locally: true }] },
  ];
  const views: Over[] = [
    {},
    { seatListError: "bad_sig" },
    { seatListError: "seat_list_behind" },
    { groupError: "unknown" },
    { capacity: { reason: "group_full" } },
    { clientOutdated: 9 },
    { welcomeRetriesExhausted: true },
    { signerLeafMissingRetries: 3 },
    { recoveryOpen: true },
    { rejoin: { state: "stopped" } },
  ];
  const flags: Over[] = [
    {},
    { tankStage: "Grace" },
    { tankStage: "Frozen" },
    { capable: false },
    { serverProtected: false },
    { serverProtected: false, locallyPinned: false },
  ];
  for (const n of natives) {
    for (const v of views) {
      for (const f of flags) {
        for (const owner_signer of Object.values(SIGNERS)) {
          const of = (server_bound?: string) =>
            shield(view({ ...n, owner_signer, server_bound }, v), null, f);
          yield { of, label: JSON.stringify([n, v, f, owner_signer]) };
        }
      }
    }
  }
}

// Controls: drop the rule; ask it of every channel, bound or not; ask it
// before the alarms.
test("a channel this device ties to a server the page doesn't know is never green", () => {
  let lost = 0;
  let same = 0;
  for (const { of, label } of plainShields()) {
    const [free, bound] = [of(undefined), of("S")];
    // Without a tie nothing of a Protected server is in the answer
    assert.equal(free?.cause, undefined, label);
    assert.notEqual(free?.step, "8s", label);
    if (free?.state === "protected" || free?.state === "grace") {
      assert.deepEqual(bound, lowered("not_compared"), label);
      lost++;
    } else {
      assert.deepEqual(bound, free, label);
      same++;
    }
  }
  assert.ok(lost > 10 && same > 1000, `${lost} ${same}`);
});

// Controls: compare with nothing; take a missing owner for another one; ask
// only where a snapshot is there.
test("a channel under another owner than its server's here is a conflict", () => {
  const red = {
    state: "unverified",
    step: "8s",
    notice: "unverified",
    cause: "conflict",
  };
  const by = (owner_user_id: unknown, over: Over = {}) =>
    view({ owner_pin: { status: "pinned", owner_user_id }, ...over });
  assert.deepEqual(shield(by("O2"), { boundOwner: "O" }), red);
  // It never ends by itself, so it isn't said as if it did
  const unknown = by("O2", { owner_signer: "unknown" });
  assert.deepEqual(shield(unknown, { boundOwner: "O" }), red);
  assert.deepEqual(
    shield(by("O2"), { boundOwner: "O", snapshot: undefined }),
    red,
  );
  // The same owner, or one of the two not known: as it was
  for (const [owner, boundOwner] of [
    ["O", "O"],
    ["O2", undefined],
    [null, "O"],
    [undefined, "O"],
  ]) {
    for (const owner_signer of ["known", "unknown"]) {
      const v = by(owner, { owner_signer });
      assert.deepEqual(
        shield(v, boundOwner === undefined ? {} : ({ boundOwner } as never)),
        shield(view({ owner_signer })),
        `${owner} ${boundOwner} ${owner_signer}`,
      );
    }
  }
});

// Control: treat a missing `server` as a server without a snapshot.
test("a channel outside Protected servers: none of it is read", () => {
  const v = view(
    { owner_signer: "removed", server_bound: undefined },
    { rejoin: { state: "stopped" } },
  );
  const inputs = shieldInputsFromView(v, FLAGS, NOW);
  assert.equal("server" in inputs, false);
  assert.deepEqual(explainShield(inputs), {
    state: "protected",
    step: "8",
    notice: null,
  });
});

test("every notice it gives is one the screens have words for", () => {
  assert.ok(PROTECTED_NOTICE_KINDS.includes("owner_device_lost"));
  assert.ok(PROTECTED_NOTICE_KINDS.includes("resecuring"));
});
