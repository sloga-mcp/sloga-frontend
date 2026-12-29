// Unit spec for the shield of a Protected server, run with Node's built-in
// runner:
//   node --test --conditions=browser components/client/protectedServerShield.test.ts
// Snapshots come from `parseSnapshot` over the server's answer and channel
// inputs from `shieldInputsFromView`, as in the app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AT,
  channelAnswer,
  ordinaryAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import { serverShieldOffer } from "./protectedServerNotice.ts";
import { parseSnapshot } from "./protectedServers.ts";
import {
  type ServerShieldChannel,
  type ServerShieldInput,
  type ServerShieldReason,
  type ServerShieldState,
  computeServerShield,
  explainServerShield,
  SERVER_SHIELD_STATES,
} from "./protectedServerShield.ts";
import {
  type ServerPinConflictReason,
  type ServerSnapshot,
  PROTECTED_SERVER_GRANT_STATES,
  SNAPSHOT_STALE_MS,
} from "./protectedServerTypes.ts";
import { shieldInputsFromView } from "./protectedShield.ts";
import type {
  ProtectedChannelView,
  TextChannelState,
} from "./protectedTextTypes.ts";

const S = "S1";
const NOW = 1_700_000_000_000;
const MIN = 60_000;

type Over = Record<string, unknown>;

const native = (id: string, over: Over = {}): TextChannelState =>
  ({
    channel_id: id,
    group_id: `G-${id}`,
    generation: 0,
    epoch: 7,
    state: "active",
    members: [
      {
        user_id: "U1",
        device_id: "D1",
        user_verified: true,
        on_signed_list: true,
        removed_locally: false,
      },
    ],
    seat_list: { version: 3 },
    owner_pin: { status: "pinned" },
    self_seated: true,
    roster_matches_list: true,
    verdict: "ok",
    server_bound: S,
    owner_signer: "known",
    ...over,
  }) as unknown as TextChannelState;

const view = (id: string, over: Over = {}): ProtectedChannelView =>
  ({
    channelId: id,
    seatListError: null,
    groupError: null,
    native: native(id),
    serverGroup: null,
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
    ...over,
  }) as ProtectedChannelView;

const object = (id: string, over: Over = {}) =>
  ({
    id,
    type: "TextChannel",
    serverId: S,
    isVoice: false,
    isAnnouncement: false,
    voiceE2eeMode: "Automatic",
    noText: false,
    ...over,
  }) as ServerShieldChannel["channel"];

const FLAGS = { serverProtected: true, locallyPinned: true, capable: true };
type Flags = Partial<Parameters<typeof shieldInputsFromView>[1]>;

/** An encrypted text channel in order, unless `over` says otherwise. */
const text = (
  id: string,
  over: {
    view?: Over | null;
    native?: Over;
    flags?: Flags;
    object?: Over;
  } = {},
): ServerShieldChannel => ({
  channel: object(id, over.object),
  listed: true,
  shield: shieldInputsFromView(
    over.view === null
      ? null
      : view(id, { native: native(id, over.native), ...over.view }),
    { ...FLAGS, ...over.flags },
    NOW,
  ),
});

/** Any channel that is not an encrypted text channel. */
const other = (id: string, over: Over): ServerShieldChannel => ({
  channel: object(id, over),
  listed: true,
  shield: shieldInputsFromView(
    null,
    { serverProtected: false, locallyPinned: false, capable: true },
    NOW,
  ),
});

const VOICE = { isVoice: true, voiceE2eeMode: "EncryptedOnly", noText: true };

/** A channel as the server answers it to someone seated there. */
const wire = channelAnswer;

function snap(body: Over = {}, extra: Partial<ServerSnapshot> = {}) {
  const parsed = parseSnapshot(
    S,
    stateAnswer(S, [wire("A"), wire("B")], body),
    NOW,
  );
  assert.ok(parsed, "the answer reads as a snapshot");
  return { ...parsed, ...extra };
}

const input = (over: Partial<ServerShieldInput> = {}): ServerShieldInput => ({
  serverId: S,
  pinned: true,
  storeFailed: false,
  gate: "open",
  canBind: true,
  snapshot: snap(),
  channels: [text("A"), text("B"), other("V", VOICE)],
  ...over,
});

/** Only channel A differs; B and the voice channel are in order. */
const withA = (a: ServerShieldChannel, over: Partial<ServerShieldInput> = {}) =>
  input({ channels: [a, text("B"), other("V", VOICE)], ...over });

/** The server's answer about A differs. */
const saysA = (over: Over) => snap({ channels: [wire("A", over), wire("B")] });

const conflict = (reason: ServerPinConflictReason, id = "A") =>
  snap({}, { conflicts: new Map([[id, reason]]) });

function expectServer(
  i: ServerShieldInput,
  state: ServerShieldState,
  reason: ServerShieldReason | null,
  label = "",
  now = NOW,
) {
  const got = explainServerShield(i, now);
  assert.deepEqual([got.state, got.reason], [state, reason], label);
  assert.equal(computeServerShield(i, now), state, label);
}

const rank = (s: ServerShieldState) => SERVER_SHIELD_STATES.indexOf(s);

// ---------------------------------------------------------------------------
// Green, and what each condition does to it
// ---------------------------------------------------------------------------

// Control: answer "checking" for a server without a reason, and this fails.
test("green when every condition holds", () => {
  expectServer(input(), "protected", null);
  assert.deepEqual(explainServerShield(input(), NOW).channelIds, []);
  // One text channel is enough, and no voice channel is needed
  expectServer(input({ channels: [text("A")] }), "protected", null);
});

// Control: drop the `not_pinned` line, or the `app_outdated` line.
test("not held as Protected here, or an app that can't tie channels to it: not green", () => {
  expectServer(input({ pinned: false }), "checking", "not_pinned");
  expectServer(input({ canBind: false }), "not_available", "app_outdated");
});

// Control: drop the `list_checking` line, or the `pin_not_stored` line.
test("the device's own list still being read, or a pin that was not stored: not green", () => {
  expectServer(input({ gate: "checking" }), "checking", "list_checking");
  expectServer(input({ storeFailed: true }), "checking", "pin_not_stored");
});

// Control: drop the `no_text_channel` line.
test("an empty list, or voice channels only: not green", () => {
  expectServer(input({ channels: [] }), "checking", "no_text_channel");
  expectServer(
    input({ channels: [other("V", VOICE)] }),
    "checking",
    "no_text_channel",
  );
});

// Control: answer null for a missing shield in `channelReason`, or let a
// forum or a voice channel count as fine.
test("any channel people could read or write in without encryption is red", () => {
  const rows: [string, ServerShieldChannel, ServerShieldReason][] = [
    ["readable text", other("X", {}), "channel_not_protected"],
    ["forum", other("X", { type: "Forum" }), "channel_not_protected"],
    ["thread", other("X", { type: "Thread" }), "channel_not_protected"],
    // Known here as an encrypted text channel, and now of another kind
    [
      "text to forum",
      text("X", { object: { type: "Forum" } }),
      "channel_not_protected",
    ],
    [
      "text to thread",
      text("X", { object: { type: "Thread" } }),
      "channel_not_protected",
    ],
    [
      "announcement",
      text("X", { object: { isAnnouncement: true } }),
      "channel_not_protected",
    ],
    [
      "automatic voice",
      other("X", { ...VOICE, voiceE2eeMode: "Automatic" }),
      "voice_not_protected",
    ],
    [
      "open voice",
      other("X", { ...VOICE, voiceE2eeMode: "Open" }),
      "voice_not_protected",
    ],
    [
      "voice with a text chat",
      other("X", { ...VOICE, noText: false }),
      "voice_not_protected",
    ],
    [
      "encrypted text channel that became a voice one",
      text("X", { object: VOICE }),
      "voice_not_protected",
    ],
  ];
  for (const [label, x, reason] of rows) {
    const i = input({ channels: [text("A"), x, text("B")] });
    expectServer(i, "unverified", reason, label);
    assert.deepEqual(explainServerShield(i, NOW).channelIds, ["X"], label);
  }
});

// Control: take `i.snapshot` without comparing its server.
test("no snapshot, one from before the last connect, or another server's: checking", () => {
  for (const [label, snapshot] of [
    ["none", undefined],
    ["outdated", snap({}, { outdated: true })],
    ["another server's", snap({}, { server_id: "S2" })],
  ] as const) {
    expectServer(input({ snapshot }), "checking", "snapshot_stale", label);
  }
});

// Control: answer true from `snapshotFresh` whatever the age.
test("every poll fails: green ends by the clock at 12 minutes", () => {
  const i = input();
  for (const age of [0, 8 * MIN, SNAPSHOT_STALE_MS - 1]) {
    expectServer(i, "protected", null, `${age}`, NOW + age);
  }
  for (const age of [SNAPSHOT_STALE_MS, 13 * MIN, 24 * 60 * MIN]) {
    expectServer(i, "checking", "snapshot_stale", `${age}`, NOW + age);
  }
  // A clock set back is not a fresh answer
  expectServer(i, "checking", "snapshot_stale", "set back", NOW - 1);
});

// Control: count every channel the snapshot names as listed.
test("a private channel this person can't see doesn't keep an honest server from green", () => {
  const snapshot = snap({
    channels: [wire("A"), wire("B"), wire("HIDDEN", { self_seated: false })],
    unreadable_channels: ["HIDDEN2"],
  });
  expectServer(input({ snapshot }), "protected", null);
});

// Control: drop the `unreadable` rule in `serverCause`, or the one of step 5
// in `explainShield`, or the `unreadable` check beside `no_seat`.
test("an unreadable channel is never green and never 'no seat'", () => {
  const unreadable = { channels: [wire("B")], unreadable_channels: ["A"] };
  const first = snap(unreadable);
  expectServer(input({ snapshot: first }), "checking", "channel_unreadable");
  // This device finds no seat, or the last readable answer said so
  const kept = new Map(first.channels).set(
    "A",
    saysA({ self_seated: false }).channels.get("A")!,
  );
  for (const [label, i] of [
    [
      "native",
      withA(text("A", { native: { verdict: "not_seated" } }), {
        snapshot: first,
      }),
    ],
    [
      "both",
      withA(text("A", { native: { verdict: "not_seated" } }), {
        snapshot: { ...first, channels: kept },
      }),
    ],
    ["whole server", input({ snapshot: { ...first, self_seated: false } })],
  ] as const) {
    const got = computeServerShield(i, NOW);
    assert.notEqual(got, "protected", label);
    assert.notEqual(got, "not_seated", label);
  }
  // A device removal known from before still counts
  const pending = saysA({
    pending_device_removals: [
      { user_id: "U2", device_id: "D2", created_at: AT },
    ],
  }).channels;
  expectServer(
    input({ snapshot: { ...first, channels: pending } }),
    "resecuring",
    "channel_resecuring",
  );
});

// Control: drop the loop over `conflicts`, or the `owner_conflict` line.
test("a channel or an owner this device holds otherwise is red", () => {
  for (const reason of ["other_owner", "other_server", "ordinary"] as const) {
    for (const id of ["A", "V", "NOT_HELD"]) {
      const i = input({ snapshot: conflict(reason, id) });
      expectServer(i, "unverified", "channel_conflict", `${reason}/${id}`);
      assert.deepEqual(explainServerShield(i, NOW).channelIds, [id]);
    }
  }
  expectServer(
    input({ snapshot: snap({}, { owner_conflict: true }) }),
    "unverified",
    "owner_conflict",
  );
});

/** The server says that this Protected server is none. */
const saysOrdinary = (): ServerSnapshot => {
  const answer = ordinaryAnswer(S, [wire("A"), wire("B")]);
  const parsed = parseSnapshot(S, answer, NOW);
  assert.ok(parsed);
  return parsed;
};

// Control: drop the `server_says_ordinary` line.
test("a server that calls itself ordinary is red, not unprotected", () => {
  expectServer(
    input({ snapshot: saysOrdinary() }),
    "unverified",
    "server_says_ordinary",
  );
});

// Control: drop the `server_bound` rules, one by one.
test("a channel not tied to this server here is not green", () => {
  const bound = (over: Over) => withA(text("A", { native: over }));
  expectServer(
    bound({ server_bound: undefined }),
    "checking",
    "channel_not_bound",
  );
  expectServer(bound({ server_bound: "S2" }), "unverified", "channel_conflict");
  expectServer(
    bound({ server_bound: undefined, server_ordinary: true }),
    "unverified",
    "channel_conflict",
  );
  // Known from this device alone, so also without any answer of the server
  for (const over of [{ server_bound: "S2" }, { server_ordinary: true }]) {
    expectServer(
      { ...bound(over), snapshot: undefined },
      "unverified",
      "channel_conflict",
    );
  }
});

// Control: drop the `ownerMismatch` line: the panel then offers "Try again".
test("a channel under another owner here is red, with nothing to try", () => {
  const held = (boundOwner: string) =>
    withA(
      text("A", {
        native: {
          owner_pin: { status: "pinned", owner_user_id: "O2" },
          owner_signer: "unknown",
        },
        flags: { server: { snapshot: snap(), boundOwner } as never },
      }),
    );
  expectServer(held("O2"), "resecuring", "signer_unknown");
  const i = held("O");
  expectServer(i, "unverified", "channel_owner_conflict");
  assert.deepEqual(explainServerShield(i, NOW).channelIds, ["A"]);
  assert.equal(serverShieldOffer("channel_owner_conflict"), "none");
});

// Control: drop the `owner_signer` rules, one by one.
test("only a list signed by a known owner device is green", () => {
  const by = (owner_signer: unknown) =>
    withA(text("A", { native: { owner_signer } }));
  expectServer(by("removed"), "resecuring", "channel_waits_owner");
  expectServer(by("unknown"), "resecuring", "signer_unknown");
  // Bound, and nothing said of who signed: as if it weren't known
  expectServer(by(undefined), "resecuring", "signer_unknown");
  // A first list refused for its owner device
  expectServer(
    withA(
      text("A", {
        view: { native: null, seatListError: "server_owner_mismatch" },
      }),
    ),
    "unverified",
    "channel_unverified",
  );
});

// Control: drop each rule of `serverCause` in turn.
test("a removal, a device removal or a lost signer on the server's side is re-securing", () => {
  for (const [label, over] of [
    ["person", { pending_removals: [{ user_id: "U2", created_at: AT }] }],
    [
      "device",
      {
        pending_device_removals: [
          { user_id: "U2", device_id: "D2", created_at: AT },
        ],
      },
    ],
  ] as const) {
    const i = input({ snapshot: saysA(over) });
    expectServer(i, "resecuring", "channel_resecuring", label);
    assert.deepEqual(explainServerShield(i, NOW).channelIds, ["A"], label);
  }
});

const LOST = {
  signer_lost: {
    user_id: "U9",
    device_id: "D9",
    cause: "device_revoked",
    at: AT,
  },
};

// Control: give each of them back to `channel_resecuring`.
test("what does not end by itself has a reason of its own", () => {
  const rows: [string, ServerShieldInput, ServerShieldReason][] = [
    ["lost signer", input({ snapshot: saysA(LOST) }), "channel_waits_owner"],
    [
      "removed signer",
      withA(text("A", { native: { owner_signer: "removed" } })),
      "channel_waits_owner",
    ],
    [
      "own recovery",
      withA(text("A", { view: { recoveryOpen: true } })),
      "channel_stopped",
    ],
    [
      "broken group",
      withA(text("A", { native: { verdict: "poisoned" } })),
      "channel_stopped",
    ],
    [
      "joins again by itself",
      withA(text("A", { native: { verdict: "joining" } })),
      "channel_resecuring",
    ],
  ];
  for (const [label, i, reason] of rows) {
    expectServer(i, "resecuring", reason, label);
    assert.deepEqual(explainServerShield(i, NOW).channelIds, ["A"], label);
  }
});

// Control: always keep the first reason of a state.
test("one channel that ends by itself does not hide one that waits", () => {
  const joining = { native: { verdict: "joining" } };
  const removed = { native: { owner_signer: "removed" } };
  for (const [a, b] of [
    [joining, removed],
    [removed, joining],
  ]) {
    const i = input({ channels: [text("A", a), text("B", b)] });
    expectServer(i, "resecuring", "channel_waits_owner");
    const id = a === removed ? "A" : "B";
    assert.deepEqual(explainServerShield(i, NOW).channelIds, [id]);
  }
});

// Control: leave out the look at `serverId`.
test("a channel of another server, or of none, is red whatever else holds", () => {
  for (const serverId of ["S2", undefined]) {
    for (const [label, x] of [
      ["text", text("X", { object: { serverId } })],
      ["voice", other("X", { ...VOICE, serverId })],
      ["group", other("X", { type: "Group", serverId })],
    ] as const) {
      for (const listed of [true, false]) {
        const i = input({
          channels: [text("A"), text("B"), { ...x, listed }],
        });
        expectServer(i, "unverified", "channel_conflict", label);
        assert.deepEqual(explainServerShield(i, NOW).channelIds, ["X"]);
      }
    }
  }
  // Nothing but its id has arrived: not known, not red
  const bare = other("X", { serverId: undefined, type: undefined });
  expectServer(
    input({ channels: [text("A"), bare] }),
    "checking",
    "channel_loading",
  );
});

// Control: count every text channel, listed or not.
test("an unlisted channel is judged like a listed one, but makes nothing green", () => {
  const unlisted = (c: ServerShieldChannel) => ({ ...c, listed: false });
  expectServer(
    input({ channels: [unlisted(text("A")), other("V", VOICE)] }),
    "checking",
    "no_text_channel",
  );
  expectServer(
    input({ channels: [text("A"), unlisted(text("B"))] }),
    "protected",
    null,
  );
  for (const [x, reason] of [
    [other("X", {}), "channel_not_protected"],
    [other("X", { type: "Thread" }), "channel_not_protected"],
    [other("X", { ...VOICE, noText: false }), "voice_not_protected"],
  ] as const) {
    const i = input({ channels: [text("A"), unlisted(x)] });
    expectServer(i, "unverified", reason);
  }
});

// Control: drop the `behind` rule in `serverCause`.
test("someone was removed while this device was offline: its own state alone is not green", () => {
  for (const over of [
    { epoch: 8 },
    { list_version: 4 },
    { group_id: "G-next", epoch: 0 },
  ]) {
    expectServer(
      input({ snapshot: saysA(over) }),
      "resecuring",
      "channel_resecuring",
      JSON.stringify(over),
    );
  }
  // This device ahead of the answer is fine
  expectServer(input({ snapshot: saysA({ epoch: 6 }) }), "protected", null);
});

// Control: drop the last rule but one of `serverCause` (`not_compared`).
test("a listed channel the answer leaves out, or says too little about, is not green", () => {
  const left = snap({ channels: [wire("B")] });
  expectServer(input({ snapshot: left }), "checking", "channel_not_compared");
  // No group yet, and no list
  const none = { group_id: undefined, generation: undefined, epoch: undefined };
  for (const over of [none, { list_version: undefined }]) {
    expectServer(
      input({ snapshot: saysA(over) }),
      "checking",
      "channel_not_compared",
    );
  }
  // More is left out than the server ever does
  for (const key of [
    "group_id",
    "epoch",
    "pending_removals",
    "pending_device_removals",
  ]) {
    const { [key]: _, ...a } = wire("A");
    const body = { ...stateAnswer(S, [wire("B")]), channels: [a, wire("B")] };
    const snapshot = parseSnapshot(S, body, NOW) ?? undefined;
    assert.ok(snapshot);
    expectServer(input({ snapshot }), "checking", "channel_not_compared", key);
  }
});

// Control: drop the `self_seated` rule of the server, or of the channel.
test("no seat: a new member, and one channel without a place", () => {
  // The server tells someone without a seat of no channel
  expectServer(
    input({
      snapshot: snap({ self_seated: false, channels: undefined }),
      channels: [text("A", { view: null }), text("B", { view: null })],
    }),
    "not_seated",
    "no_seat",
  );
  expectServer(
    withA(text("A", { view: null }), {
      snapshot: saysA({
        self_seated: false,
        pending_removals: undefined,
        pending_device_removals: undefined,
      }),
    }),
    "not_seated",
    "no_seat",
  );
  expectServer(
    withA(text("A", { native: { verdict: "not_seated" } })),
    "not_seated",
    "no_seat",
  );
});

// Control: drop the step 4 rule in `channelReason`.
test("a channel that is still loading is checking, not re-securing", () => {
  expectServer(withA(text("A", { view: null })), "checking", "channel_loading");
});

// Control: `rejoin` left out of what `textChannel` hands on.
test("a channel that waits for a person's 'Retry' is not green", () => {
  const flags = {
    server: { channelId: "A", snapshot: undefined, checking: false },
  };
  // Both go on by themselves, one that stopped only after a long wait
  for (const [state, reason] of [
    ["stopped", "channel_rejoin_stopped"],
    ["waiting", "channel_resecuring"],
  ] as const) {
    for (const over of [{ state: "left", verdict: "no_group" }, {}]) {
      expectServer(
        withA(text("A", { view: { rejoin: { state } }, native: over, flags })),
        "resecuring",
        reason,
      );
    }
    // Control: ask for `channel_resecuring` alone. A broken group needs its
    // owner, whatever this device does by itself
    expectServer(
      withA(
        text("A", {
          view: { rejoin: { state } },
          native: { verdict: "poisoned" },
          flags,
        }),
      ),
      "resecuring",
      "channel_stopped",
    );
  }
});

// Control: `ending` or `expired` set to null in `GRANT_REASON`, or to the
// reason of another state.
test("the grant's state: every word the server has, an unknown one and none", () => {
  const want: Record<
    (typeof PROTECTED_SERVER_GRANT_STATES)[number],
    ServerShieldState
  > = {
    active: "protected",
    grace: "grace",
    frozen: "frozen",
    expired: "expired",
    terminated: "terminated",
    ending: "ending",
  };
  for (const state of PROTECTED_SERVER_GRANT_STATES) {
    const i = input({ snapshot: snap({ state }) });
    const reason = state === "active" ? null : (`server_${state}` as const);
    expectServer(i, want[state], reason, state);
    // Said of the whole server, not of each channel in it
    assert.deepEqual(explainServerShield(i, NOW).channelIds, [], state);
  }
  expectServer(
    input({ snapshot: snap({ state: "later" }) }),
    "state_unknown",
    "server_state_newer",
  );
  // Nothing was ever granted: no seats and no device limit either
  const never = { state: undefined, slot_cap: 0, device_cap: undefined };
  expectServer(
    input({ snapshot: snap(never) }),
    "checking",
    "server_state_unknown",
  );
});

// ---------------------------------------------------------------------------
// Order and combinations
// ---------------------------------------------------------------------------

const FULL = {
  view: { capacity: { reason: "device_cap" } },
  native: { state: "none", verdict: "no_group" },
};

/** The states only the whole server can be in. */
const SERVER_ONLY = ["terminated", "expired", "state_unknown", "ending"];
type ChannelState = Exclude<
  ServerShieldState,
  "terminated" | "expired" | "state_unknown" | "ending"
>;
const CHANNEL_STATES = SERVER_SHIELD_STATES.filter(
  (s): s is ChannelState => !SERVER_ONLY.includes(s),
);

/** One channel in each state, with the server's state it stands for. */
const CHANNELS: Record<ChannelState, (id: string) => ServerShieldChannel> = {
  unverified: (id) => text(id, { view: { seatListError: "bad_sig" } }),
  frozen: (id) => text(id, { flags: { tankStage: "Frozen" } }),
  not_available: (id) => text(id, { flags: { capable: false } }),
  not_seated: (id) => text(id, { native: { verdict: "not_seated" } }),
  full: (id) => text(id, FULL),
  resecuring: (id) => text(id, { native: { verdict: "joining" } }),
  grace: (id) => text(id, { flags: { tankStage: "Grace" } }),
  checking: (id) => text(id, { view: null }),
  protected: (id) => text(id),
};

// Control: swap two ranks (`full` and `resecuring`), or take the best state.
test("every combination of channel states shows the worst, in the fixed order", () => {
  // The order itself, written out: red first, green last
  assert.deepEqual(
    [...SERVER_SHIELD_STATES],
    [
      "unverified",
      "terminated",
      "expired",
      "state_unknown",
      "frozen",
      "not_available",
      "not_seated",
      "full",
      "resecuring",
      "ending",
      "grace",
      "checking",
      "protected",
    ],
  );
  let greens = 0;
  for (const a of CHANNEL_STATES) {
    for (const b of CHANNEL_STATES) {
      const got = computeServerShield(
        input({ channels: [CHANNELS[a]("A"), CHANNELS[b]("B")] }),
        NOW,
      );
      assert.equal(got, rank(a) < rank(b) ? a : b, `${a} + ${b}`);
      if (got === "protected") greens++;
    }
  }
  assert.equal(greens, 1);
});

// Control: put `state_unknown` after `resecuring` in the ranks, or drop the
// `server_ending` rule in `channelReason`.
test("the server's own state beside every channel state: the worse is shown", () => {
  for (const [state, own] of [
    ["terminated", "terminated"],
    ["expired", "expired"],
    ["frozen", "frozen"],
    ["later", "state_unknown"],
    ["ending", "ending"],
    ["grace", "grace"],
  ] as const) {
    for (const a of CHANNEL_STATES) {
      const got = computeServerShield(
        input({ snapshot: snap({ state }), channels: [CHANNELS[a]("A")] }),
        NOW,
      );
      assert.equal(got, rank(a) < rank(own) ? a : own, `${state} + ${a}`);
    }
  }
});

/** Everything that speaks against green, on this device's side. */
const LOCAL: [string, Partial<ServerShieldInput>][] = [
  ["not pinned", { pinned: false }],
  ["not stored", { storeFailed: true }],
  ["list not read", { gate: "checking" }],
  ["older app", { canBind: false }],
  ["empty", { channels: [] }],
  ["forum", { channels: [text("A"), other("F", { type: "Forum" })] }],
  [
    "not bound",
    { channels: [text("A", { native: { server_bound: undefined } })] },
  ],
  ...CHANNEL_STATES.filter((s) => s !== "protected").map(
    (s): [string, Partial<ServerShieldInput>] => [
      `channel ${s}`,
      { channels: [CHANNELS[s]("A"), text("B")] },
    ],
  ),
];

/** Every answer of the server that speaks against green. */
const ANSWERS: [string, ServerSnapshot | undefined][] = [
  ["none", undefined],
  ["outdated", snap({}, { outdated: true })],
  ["ordinary", saysOrdinary()],
  ["frozen", snap({ state: "frozen" })],
  ["grace", snap({ state: "grace" })],
  ["unknown state", snap({ state: "later" })],
  ["expired", snap({ state: "expired" })],
  ["terminated", snap({ state: "terminated" })],
  ["ending", snap({ state: "ending" })],
  ["no seat", snap({ self_seated: false, channels: undefined })],
  ["no channel", snap({ channels: [] })],
  ["behind", saysA({ epoch: 9 })],
  ["unreadable", snap({ channels: [], unreadable_channels: ["A", "B"] })],
  ["conflict", conflict("other_owner")],
];

// Control: drop the `channel_grace` line of `textChannel`.
test("a server's answer never makes anything green and never raises a state", () => {
  for (const [label, over] of LOCAL) {
    const base = computeServerShield(input(over), NOW);
    assert.notEqual(base, "protected", label);
    for (const [answer, snapshot] of ANSWERS) {
      const got = computeServerShield(input({ ...over, snapshot }), NOW);
      assert.notEqual(got, "protected", `${label} + ${answer}`);
      // An unreadable channel is not known to be without a seat
      if (answer === "unreadable" && label === "channel not_seated") continue;
      // Without an answer nothing of it is known; what this device found stays
      assert.ok(rank(got) <= rank(base), `${label} + ${answer}: ${got}`);
    }
  }
  for (const [answer, snapshot] of ANSWERS) {
    assert.notEqual(
      computeServerShield(input({ snapshot }), NOW),
      "protected",
      answer,
    );
  }
});

test("the module has no clock, storage, network or timer of its own", () => {
  const src = readFileSync(
    new URL("./protectedServerShield.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    src,
    /Date\.|performance|localStorage|fetch\(|setTimeout|setInterval|solid-js/,
  );
});
