// Unit spec for the Encrypted-only plain write guard. Run with Node's
// built-in runner from packages/client:
//   node --test --conditions=browser components/client/encryptedOnlyGuard.test.ts
// Declared test count: 51 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count). The dm_mark tests drive the
// app's real marks store (`dmMarks.ts`); every other test runs with that
// store never loaded. `ENCRYPTED_ONLY_MODALS_DIR=<dir>` reads the dialogs
// from another directory (for failing controls).
//
// Focus: the policy input is gathered correctly from a client for direct
// messages, groups, Saved Notes and server channels; the guard throws
// `EncryptedOnlyBlockedError` with the policy's reason for every blocked
// kind and stays silent where a plain write is allowed; the server saying
// "on" sets the latch and "off" leaves it; peers and groups seen with the
// flag are remembered, on `ready`, per event and at write time.
//
// The latch module keeps state per account for the life of the process, so
// every test signs in as a new account id over an emptied fake storage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Channel, Client, PlainWriteKind } from "stoat.js";
import {
  EncryptedOnlyBlockedError,
  PROTECTED_SERVER_REASON,
  SERVER_CHECKING_REASON,
  SERVER_WRITE_KINDS,
  Client as SdkClient,
} from "stoat.js";

import { encryptionRequiredSide } from "./apiErrorType.ts";
import { bindDmMarksSource, dmMarks } from "./dmMarks.ts";
import {
  advertOf,
  buildPlainWriteInput,
  channelKindOf,
  checkPlainWrite,
  deviceStateOf,
  dmPeerId,
  installPlainWriteGuard,
  noteEvent,
  peerTurnedOff,
  settleDmMarksFor,
  syncOnReady,
} from "./encryptedOnlyGuard.ts";
import {
  bindLatchAccount,
  confirmPeerChanged,
  isLatched,
  isSeen,
  rememberSeen,
  seenIds,
  setLatch,
} from "./encryptedOnlyLatch.ts";
import { NON_SEND_KINDS } from "./encryptedOnlyPolicy.ts";

const PEER = "01PEERAAAAAAAAAAAAAAAAAAAA";
const PEER2 = "01PEERBBBBBBBBBBBBBBBBBBBB";
const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";
const GROUP = "01GROUPAAAAAAAAAAAAAAAAAAA";
const SAVED = "01SAVEDAAAAAAAAAAAAAAAAAAA";
const TEXT = "01TEXTAAAAAAAAAAAAAAAAAAAA";
const SERVER = "01SERVERAAAAAAAAAAAAAAAAAA";

const ALL_KINDS: PlainWriteKind[] = ["send", ...NON_SEND_KINDS];

const items = new Map<string, string>();

beforeEach(() => {
  items.clear();
  bindLatchAccount(undefined);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
  });
});

let accounts = 0;

/** A new account id, so no latch state carries over between tests. */
function newAccount(): string {
  accounts += 1;
  return `01ME${String(accounts).padStart(22, "0")}`;
}

type FakeUser = {
  id: string;
  e2eeOnly: boolean;
  flags?: number;
  e2eeEnabled?: boolean;
};
type FakeChannel = {
  id: string;
  type: string;
  serverId?: string;
  recipientIds?: Set<string>;
  e2eeOnly: boolean;
};
type Listener = (...args: unknown[]) => void;

type Fake = {
  client: Client;
  me: string;
  users: Map<string, FakeUser>;
  channels: Map<string, FakeChannel>;
  /** Fire the client's `ready` */
  ready(): void;
  /** Deliver one socket event */
  event(event: unknown): void;
  /** Number of listeners per name */
  listeners: { ready: Listener[]; event: Listener[] };
  dm: Channel;
  group: Channel;
  saved: Channel;
  text: Channel;
};

/** An app's encryption adapter, as far as the guard reads it. */
function bridge(
  status:
    | { enabled: boolean; published: boolean; device_id?: string | null }
    | undefined,
  modes: Record<string, string> = {},
  plainChosen: string[] = [],
) {
  return {
    status: new Map(status ? [["state", status]] : []),
    sendModes: new Map(Object.entries(modes)),
    plainChosen: new Map(plainChosen.map((id) => [id, true as const])),
  };
}

const READY = { enabled: true, published: true, device_id: "01DEVICE" };

function fake(
  options: {
    own?: boolean;
    peer?: boolean;
    groupMarked?: boolean;
    e2ee?: unknown;
    only?: unknown;
  } = {},
): Fake {
  const me = newAccount();
  const users = new Map<string, FakeUser>([
    [me, { id: me, e2eeOnly: options.own === true }],
    [PEER, { id: PEER, e2eeOnly: options.peer === true }],
  ]);
  const channels = new Map<string, FakeChannel>([
    [
      DM,
      {
        id: DM,
        type: "DirectMessage",
        recipientIds: new Set([me, PEER]),
        e2eeOnly: false,
      },
    ],
    [
      GROUP,
      {
        id: GROUP,
        type: "Group",
        recipientIds: new Set([me, PEER, PEER2]),
        e2eeOnly: options.groupMarked === true,
      },
    ],
    [SAVED, { id: SAVED, type: "SavedMessages", e2eeOnly: false }],
    [
      TEXT,
      { id: TEXT, type: "TextChannel", serverId: SERVER, e2eeOnly: false },
    ],
  ]);

  const listeners = { ready: [] as Listener[], event: [] as Listener[] };
  const drop = (list: Listener[], listener: Listener) => {
    const at = list.indexOf(listener);
    if (at >= 0) list.splice(at, 1);
  };
  const client = {
    user: users.get(me),
    users,
    channels,
    configuration: {
      features:
        options.only === undefined ? {} : { e2ee: { only: options.only } },
    },
    e2ee: options.e2ee,
    plainWriteGuard: undefined,
    on(name: string, listener: Listener) {
      if (name === "ready") listeners.ready.push(listener);
    },
    off(name: string, listener: Listener) {
      if (name === "ready") drop(listeners.ready, listener);
    },
    events: {
      on(name: string, listener: Listener) {
        if (name === "event") listeners.event.push(listener);
      },
      off(name: string, listener: Listener) {
        if (name === "event") drop(listeners.event, listener);
      },
    },
  };

  return {
    client: client as unknown as Client,
    me,
    users,
    channels,
    listeners,
    ready: () => listeners.ready.forEach((listener) => listener()),
    event: (event) => listeners.event.forEach((listener) => listener(event)),
    dm: channels.get(DM) as unknown as Channel,
    group: channels.get(GROUP) as unknown as Channel,
    saved: channels.get(SAVED) as unknown as Channel,
    text: channels.get(TEXT) as unknown as Channel,
  };
}

/** The reason the guard refuses with, or `null` when it lets the write by. */
function refusal(
  f: Fake,
  channel: Channel,
  kind: PlainWriteKind,
): string | null {
  try {
    checkPlainWrite(f.client, channel, kind);
    return null;
  } catch (error) {
    assert.ok(
      error instanceof EncryptedOnlyBlockedError,
      `threw something else: ${String(error)}`,
    );
    return error.reason;
  }
}

/** Assert one outcome for every kind of write into a channel. */
function allKinds(f: Fake, channel: Channel, expected: string | null): void {
  for (const kind of ALL_KINDS) {
    assert.equal(refusal(f, channel, kind), expected, `kind ${kind}`);
  }
}

// ---------------------------------------------------------------------------
// Gathering the input
// ---------------------------------------------------------------------------

test("a plain direct message on the website gathers the defaults", () => {
  const f = fake();
  assert.deepEqual(buildPlainWriteInput(f.client, f.dm), {
    latched: false,
    channel: "dm",
    peerFlag: "absent",
    peerRemembered: false,
    groupMarked: false,
    groupRemembered: false,
    device: "web",
    encrypted: false,
    advert: "absent",
    dmMarked: false,
    dmPlainConsented: false,
  });
});

test("a direct message reads the peer flag, the latch, the device and the verdict by peer id", () => {
  const f = fake({
    peer: true,
    e2ee: bridge(READY, { [PEER]: "encrypt", [DM]: "plaintext" }),
    only: { available: true, enforced: true },
  });
  setLatch(f.me);

  assert.deepEqual(buildPlainWriteInput(f.client, f.dm), {
    latched: true,
    channel: "dm",
    peerFlag: "on",
    peerRemembered: false,
    groupMarked: false,
    groupRemembered: false,
    device: "ready",
    encrypted: true,
    advert: "enforced",
    // dm_mark: the marks store never loaded here. The screens' and the
    // guard's builder counts nothing as marked then; only the bridge's send
    // decision (`likelyEncryptedMarks`) counts this "encrypt" chat
    dmMarked: false,
    dmPlainConsented: false,
  });
  assert.equal(dmPeerId(f.client, f.dm), PEER);
});

test("a group reads its mark and the verdict by channel id, never a member's flag", () => {
  const f = fake({
    peer: true,
    groupMarked: true,
    e2ee: bridge(READY, { [GROUP]: "encrypt", [PEER]: "plaintext" }),
    only: { available: true, enforced: false },
  });

  assert.deepEqual(buildPlainWriteInput(f.client, f.group), {
    latched: false,
    channel: "group",
    peerFlag: "absent",
    peerRemembered: false,
    groupMarked: true,
    groupRemembered: false,
    device: "ready",
    encrypted: true,
    advert: "not-enforced",
    dmMarked: false,
    dmPlainConsented: false,
  });
  assert.equal(dmPeerId(f.client, f.group), undefined);
});

test("only the send mode encrypt counts as an encrypted verdict", () => {
  const modes = ["plaintext", "blocked", "peer_downgraded", "unconfirmed"];
  for (const mode of modes) {
    const f = fake({ e2ee: bridge(READY, { [PEER]: mode, [GROUP]: mode }) });
    const dm = buildPlainWriteInput(f.client, f.dm);
    const group = buildPlainWriteInput(f.client, f.group);
    assert.equal(dm.encrypted, false, mode);
    assert.equal(group.encrypted, false, mode);
  }

  const unknown = fake({ e2ee: bridge(READY) });
  const input = buildPlainWriteInput(unknown.client, unknown.dm);
  assert.equal(input.encrypted, false);
});

// ---------------------------------------------------------------------------
// Encrypted direct message marks (dm_mark)
// ---------------------------------------------------------------------------

/** Load the app's marks store with this answer, as a connect would. */
async function marksSay(answer: string[] | "off"): Promise<void> {
  const store = dmMarks();
  store.reset();
  bindDmMarksSource(() =>
    answer === "off"
      ? Promise.reject({ type: "FeatureDisabled", feature: "e2ee_dm_mark" })
      : Promise.resolve(answer),
  );
  await store.load();
  assert.equal(store.state(), answer === "off" ? "off" : "on");
}

/** Back to a store that never loaded, as every other test runs with. */
function marksUnknown(): void {
  bindDmMarksSource(undefined);
  dmMarks().reset();
}

test("a direct message's mark is the marks store's answer: listed, not listed, switched off", async () => {
  try {
    const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
    await marksSay([DM]);
    assert.equal(buildPlainWriteInput(f.client, f.dm).dmMarked, true);
    // Never outside a direct message, even under the same id
    assert.equal(buildPlainWriteInput(f.client, f.group).dmMarked, false);

    await marksSay([GROUP, SAVED, TEXT]);
    assert.equal(buildPlainWriteInput(f.client, f.dm).dmMarked, false);
    for (const channel of [f.group, f.saved, f.text]) {
      assert.equal(buildPlainWriteInput(f.client, channel).dmMarked, false);
    }

    await marksSay("off");
    assert.equal(buildPlainWriteInput(f.client, f.dm).dmMarked, false);
  } finally {
    marksUnknown();
  }
});

test("a store that never loaded counts a direct message as marked for the bridge's send decision when the peer advertises encryption or the adapter holds a mode other than plaintext, and never for the screens", () => {
  marksUnknown();
  const send = { likelyEncryptedMarks: true };
  const none = fake({ e2ee: bridge(READY) });
  assert.equal(
    buildPlainWriteInput(none.client, none.dm, send).dmMarked,
    false,
  );
  const web = fake();
  assert.equal(buildPlainWriteInput(web.client, web.dm, send).dmMarked, false);

  const plain = fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }) });
  assert.equal(
    buildPlainWriteInput(plain.client, plain.dm, send).dmMarked,
    false,
  );
  plain.users.get(PEER)!.e2eeEnabled = true;
  assert.equal(
    buildPlainWriteInput(plain.client, plain.dm, send).dmMarked,
    true,
  );
  assert.equal(buildPlainWriteInput(plain.client, plain.dm).dmMarked, false);

  for (const mode of ["encrypt", "blocked", "peer_downgraded"]) {
    const f = fake({ e2ee: bridge(READY, { [PEER]: mode }) });
    assert.equal(
      buildPlainWriteInput(f.client, f.dm, send).dmMarked,
      true,
      mode,
    );
    assert.equal(buildPlainWriteInput(f.client, f.dm).dmMarked, false, mode);
  }
  // A mode stored under the channel id is not the peer's
  const byChannel = fake({ e2ee: bridge(READY, { [DM]: "encrypt" }) });
  assert.equal(
    buildPlainWriteInput(byChannel.client, byChannel.dm, send).dmMarked,
    false,
  );
});

test("for the bridge's send decision a peer not loaded yet, or a downgrade on record, also counts as likely encrypted, and an off this session did not answer within the TTL reads like unknown; never for the screens", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const send = { likelyEncryptedMarks: true };
  try {
    marksUnknown();
    const missing = fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }) });
    missing.users.delete(PEER);
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm, send).dmMarked,
      true,
      "a peer not loaded",
    );
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm).dmMarked,
      false,
    );

    const downgraded = fake({
      e2ee: bridge(READY, { [PEER]: "plaintext" }, [PEER]),
    });
    const facts = buildPlainWriteInput(downgraded.client, downgraded.dm, send);
    assert.equal(facts.dmMarked, true, "a downgrade on record");
    assert.equal(facts.dmPlainConsented, true);
    assert.equal(
      buildPlainWriteInput(downgraded.client, downgraded.dm).dmMarked,
      false,
    );

    // This session's off, within the TTL: nothing is marked
    await marksSay("off");
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm, send).dmMarked,
      false,
    );
    // Older than the TTL: like unknown for the send decision only
    t.mock.timers.tick(60_000);
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm, send).dmMarked,
      true,
      "a stale off",
    );
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm).dmMarked,
      false,
    );

    // The marks answer with a list: it decides, whatever the chat looks like
    await marksSay([]);
    assert.equal(
      buildPlainWriteInput(missing.client, missing.dm, send).dmMarked,
      false,
    );
  } finally {
    marksUnknown();
  }
});

test("the choice of plain text is the adapter's record for that peer, and nothing without an adapter or outside a direct message", () => {
  const chosen = fake({ e2ee: bridge(READY, {}, [PEER, GROUP]) });
  assert.equal(
    buildPlainWriteInput(chosen.client, chosen.dm).dmPlainConsented,
    true,
  );
  assert.equal(
    buildPlainWriteInput(chosen.client, chosen.group).dmPlainConsented,
    false,
  );

  const other = fake({ e2ee: bridge(READY, {}, [PEER2, DM]) });
  assert.equal(
    buildPlainWriteInput(other.client, other.dm).dmPlainConsented,
    false,
    "another peer, or the channel id",
  );

  const web = fake();
  assert.equal(
    buildPlainWriteInput(web.client, web.dm).dmPlainConsented,
    false,
  );
});

test("the guard in a marked direct message: per kind as the policy says, our words on the website, nothing once plain text was chosen", async () => {
  try {
    await marksSay([DM]);
    const ready = fake({ e2ee: bridge(READY) });
    for (const kind of ALL_KINDS) {
      const expected = [
        "send",
        "schedule",
        "upload",
        "forward",
        "poll",
      ].includes(kind)
        ? "dm"
        : null;
      assert.equal(refusal(ready, ready.dm, kind), expected, `kind ${kind}`);
    }

    const notSetUp = fake({ e2ee: bridge({ ...READY, published: false }) });
    for (const kind of ALL_KINDS) {
      assert.equal(
        refusal(notSetUp, notSetUp.dm, kind),
        kind === "schedule" ? "dm" : "setup",
        `kind ${kind}`,
      );
    }

    const web = fake();
    for (const kind of ALL_KINDS) {
      assert.equal(
        refusal(web, web.dm, kind),
        kind === "schedule" ? "dm" : "open-app",
        `kind ${kind}`,
      );
    }

    const chosen = fake({ e2ee: bridge(READY, {}, [PEER]) });
    allKinds(chosen, chosen.dm, null);
  } finally {
    marksUnknown();
  }
});

test("regression guard: with the marks switched off, the guard decides every kind as before marks, whatever the adapter holds", async () => {
  try {
    await marksSay("off");
    const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
    f.users.get(PEER)!.e2eeEnabled = true;
    allKinds(f, f.dm, null);
    const web = fake();
    web.users.get(PEER)!.e2eeEnabled = true;
    allKinds(web, web.dm, null);
  } finally {
    marksUnknown();
  }
});

/** The kinds a direct message that looks encrypted refuses while unknown */
const LIKELY_KINDS: readonly PlainWriteKind[] = [
  "forward",
  "poll",
  "upload",
  "schedule",
];

test("while the marks are unknown, a forward, poll, upload or scheduled message into a direct message that looks encrypted is refused; every other kind as before", () => {
  marksUnknown();
  const encrypt = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
  for (const kind of ALL_KINDS) {
    assert.equal(
      refusal(encrypt, encrypt.dm, kind),
      LIKELY_KINDS.includes(kind) ? "dm" : null,
      `kind ${kind}`,
    );
    // The dialogs that offer these kinds build the same facts
    assert.equal(
      buildPlainWriteInput(encrypt.client, encrypt.dm, { kind }).dmMarked,
      LIKELY_KINDS.includes(kind),
      `facts for ${kind}`,
    );
  }
  // Never outside a direct message
  for (const channel of [encrypt.group, encrypt.saved, encrypt.text]) {
    allKinds(encrypt, channel, null);
  }

  // The peer advertises encryption; this device is not set up
  const notSetUp = fake({ e2ee: bridge({ ...READY, published: false }) });
  notSetUp.users.get(PEER)!.e2eeEnabled = true;
  // The website, the peer's user not loaded yet
  const web = fake();
  web.users.delete(PEER);
  for (const kind of ALL_KINDS) {
    const likely = LIKELY_KINDS.includes(kind);
    assert.equal(
      refusal(notSetUp, notSetUp.dm, kind),
      kind === "schedule" ? "dm" : likely ? "setup" : null,
      `not set up, kind ${kind}`,
    );
    assert.equal(
      refusal(web, web.dm, kind),
      kind === "schedule" ? "dm" : likely ? "open-app" : null,
      `website, kind ${kind}`,
    );
  }

  // A downgrade on record is the person's choice of plain text
  const chosen = fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }, [PEER]) });
  allKinds(chosen, chosen.dm, null);
});

/**
 * In a direct message that looks encrypted, on a device that is set up:
 * the four kinds refused for the mark, every other kind let through
 */
function likelyKindsRefused(f: Fake, label: string): void {
  for (const kind of ALL_KINDS) {
    assert.equal(
      refusal(f, f.dm, kind),
      LIKELY_KINDS.includes(kind) ? "dm" : null,
      `${label}, kind ${kind}`,
    );
  }
}

test("a forward, poll, upload or scheduled message is allowed as before once this session answered off (within the TTL, or no route), and while unknown in a chat that does not look encrypted; an off older than the TTL or kept in storage refuses them where the chat looks encrypted", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  try {
    marksUnknown();
    const plain = fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }) });
    allKinds(plain, plain.dm, null);
    const web = fake();
    allKinds(web, web.dm, null);

    const likely = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
    likely.users.get(PEER)!.e2eeEnabled = true;
    await marksSay("off");
    allKinds(likely, likely.dm, null);
    t.mock.timers.tick(60_000);
    assert.equal(dmMarks().offFresh(), false);
    likelyKindsRefused(likely, "an off older than the TTL");
    // A chat that does not look encrypted: as before
    allKinds(plain, plain.dm, null);

    // A server without the marks route: off for this session
    const store = dmMarks();
    store.reset();
    bindDmMarksSource(() => Promise.reject({ type: "NotFound" }));
    await store.load();
    assert.equal(store.state(), "off");
    allKinds(likely, likely.dm, null);

    // An off kept in storage from an earlier session, nothing answered yet
    marksUnknown();
    items.set(`e2ee-dm-marks-off:${likely.me}`, "off");
    bindLatchAccount(likely.me);
    assert.equal(store.state(), "off");
    assert.equal(store.offFresh(), false);
    likelyKindsRefused(likely, "an off kept in storage");
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

/**
 * A direct message that looks encrypted, on a device that is set up, for
 * an account whose last marks answer, as stored, was "off"
 */
function storedOffLikely(): Fake {
  const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
  f.users.get(PEER)!.e2eeEnabled = true;
  items.set(`e2ee-dm-marks-off:${f.me}`, "off");
  bindLatchAccount(f.me);
  return f;
}

/** Point the app's marks store at a loader; returns its request count */
function marksFrom(answer: () => Promise<string[]>): () => number {
  let calls = 0;
  bindDmMarksSource(() => {
    calls++;
    return answer();
  });
  return () => calls;
}

const MARKS_DISABLED = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };

test("an off kept in storage and a marks request that fails (network, 429, server error): a forward, poll, upload or scheduled message into a chat that looks encrypted stays refused", async () => {
  try {
    marksUnknown();
    for (const error of [
      new Error("network"),
      { type: "TooManyRequests", retry_after: 30_000 },
      { type: "InternalError" },
    ]) {
      dmMarks().reset();
      const f = storedOffLikely();
      const calls = marksFrom(() => Promise.reject(error));
      assert.equal(dmMarks().state(), "off");
      for (const kind of LIKELY_KINDS) {
        await settleDmMarksFor(f.client, f.dm, kind);
      }
      assert.equal(calls(), 1, "asked once, then not inside the retry delay");
      assert.equal(dmMarks().offFresh(), false);
      likelyKindsRefused(f, `after ${JSON.stringify(error)}`);
    }
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("an off kept in storage that the server confirms (FeatureDisabled) lets a forward, poll, upload or scheduled message through: a node with the marks switched off refuses nothing", async () => {
  try {
    marksUnknown();
    const f = storedOffLikely();
    const calls = marksFrom(() => Promise.reject(MARKS_DISABLED));
    likelyKindsRefused(f, "before the answer");

    await settleDmMarksFor(f.client, f.dm, "forward");
    assert.equal(calls(), 1);
    assert.equal(dmMarks().offFresh(), true);
    allKinds(f, f.dm, null);
    // The answer is fresh: the other kinds ask nothing more
    for (const kind of LIKELY_KINDS) {
      await settleDmMarksFor(f.client, f.dm, kind);
    }
    assert.equal(calls(), 1);
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("a fresh off asks nothing before a forward, poll, upload or scheduled message and lets it through", async () => {
  try {
    const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
    f.users.get(PEER)!.e2eeEnabled = true;
    await marksSay("off");
    const calls = marksFrom(() => Promise.resolve([DM]));
    for (const kind of LIKELY_KINDS) {
      await settleDmMarksFor(f.client, f.dm, kind);
    }
    assert.equal(calls(), 0, "a fresh off asked again");
    allKinds(f, f.dm, null);
  } finally {
    marksUnknown();
  }
});

/** Whether a settle resolves before the next turn of the event loop */
async function settlesAtOnce(
  f: Fake,
  channel: Channel,
  kind: PlainWriteKind,
): Promise<boolean> {
  const settled = await Promise.race([
    settleDmMarksFor(f.client, channel, kind).then(() => "settled"),
    new Promise((resolve) => setImmediate(() => resolve("waiting"))),
  ]);
  return settled === "settled";
}

test("plain text chosen, another kind of channel, an answer this session or another kind of write never waits for the marks, whatever the state", async () => {
  try {
    marksUnknown();
    // A request that never answers: a wait would never end
    const calls = marksFrom(() => new Promise<string[]>(() => {}));
    const plainChat = () =>
      fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }) });
    const chosenChat = () => {
      const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }, [PEER]) });
      f.users.get(PEER)!.e2eeEnabled = true;
      return f;
    };
    for (const make of [plainChat, chosenChat]) {
      // Unknown, then an off kept in storage (a new account each, as the
      // store reads an account's storage once)
      for (const stored of [false, true]) {
        const f = make();
        if (stored) items.set(`e2ee-dm-marks-off:${f.me}`, "off");
        bindLatchAccount(f.me);
        assert.equal(dmMarks().state(), stored ? "off" : "unknown");
        const channels = make === chosenChat ? [f.dm] : [];
        channels.push(f.group, f.saved, f.text);
        for (const channel of channels) {
          for (const kind of LIKELY_KINDS) {
            assert.ok(
              await settlesAtOnce(f, channel, kind),
              `${channel.type}, ${kind}, stored ${stored}`,
            );
          }
        }
        // The kinds that never read the marks for a send
        for (const kind of ALL_KINDS) {
          if (LIKELY_KINDS.includes(kind)) continue;
          assert.ok(await settlesAtOnce(f, f.dm, kind), `kind ${kind}`);
        }
        if (make === chosenChat) allKinds(f, f.dm, null);
        bindLatchAccount(undefined);
      }
    }
    assert.equal(calls(), 0, "the marks were asked");

    // An answer this session: a list, then a fresh off
    for (const answer of [[DM], "off"] as Array<string[] | "off">) {
      await marksSay(answer);
      const asked = marksFrom(() => new Promise<string[]>(() => {}));
      for (const f of [plainChat(), chosenChat()]) {
        for (const kind of LIKELY_KINDS) {
          assert.ok(await settlesAtOnce(f, f.dm, kind), `${answer}, ${kind}`);
        }
      }
      assert.equal(asked(), 0, `asked after the answer ${String(answer)}`);
    }
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("a first sign-in on a node with the marks switched off: while unknown, a forward, poll, upload or scheduled message into a chat that looks encrypted waits for the answer and goes out once it is FeatureDisabled", async () => {
  try {
    marksUnknown();
    const f = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
    f.users.get(PEER)!.e2eeEnabled = true;
    bindLatchAccount(f.me);
    const calls = marksFrom(() => Promise.reject(MARKS_DISABLED));
    assert.equal(dmMarks().state(), "unknown");
    likelyKindsRefused(f, "before the answer");

    await settleDmMarksFor(f.client, f.dm, "forward");
    assert.equal(calls(), 1, "the marks were not asked");
    assert.equal(dmMarks().state(), "off");
    assert.equal(dmMarks().offFresh(), true);
    allKinds(f, f.dm, null);
    for (const kind of LIKELY_KINDS) {
      await settleDmMarksFor(f.client, f.dm, kind);
    }
    assert.equal(calls(), 1, "a fresh off asked again");
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("while unknown and the marks request fails, a chat that looks encrypted stays refused and one that does not is allowed, after one request", async () => {
  try {
    for (const error of [
      new Error("network"),
      { type: "TooManyRequests", retry_after: 30_000 },
    ]) {
      marksUnknown();
      const likely = fake({ e2ee: bridge(READY, { [PEER]: "encrypt" }) });
      likely.users.get(PEER)!.e2eeEnabled = true;
      const plain = fake({ e2ee: bridge(READY, { [PEER]: "plaintext" }) });
      const calls = marksFrom(() => Promise.reject(error));
      for (const f of [likely, plain]) {
        for (const kind of LIKELY_KINDS) {
          await settleDmMarksFor(f.client, f.dm, kind);
        }
      }
      assert.equal(calls(), 1, "asked once, then not inside the retry delay");
      assert.equal(dmMarks().state(), "unknown");
      likelyKindsRefused(likely, `after ${JSON.stringify(error)}`);
      allKinds(plain, plain.dm, null);
    }
  } finally {
    marksUnknown();
  }
});

test("a direct message that does not look encrypted asks the marks first, with an off kept in storage or nothing known, and a list that names it refuses a forward, poll, upload or scheduled message", async () => {
  try {
    for (const stored of [true, false]) {
      marksUnknown();
      // A device with no record of the chat; the peer advertises nothing
      const f = fake({ e2ee: bridge(READY) });
      if (stored) items.set(`e2ee-dm-marks-off:${f.me}`, "off");
      bindLatchAccount(f.me);
      assert.equal(dmMarks().state(), stored ? "off" : "unknown");
      allKinds(f, f.dm, null);

      const calls = marksFrom(() => Promise.resolve([DM]));
      for (const kind of LIKELY_KINDS) {
        await settleDmMarksFor(f.client, f.dm, kind);
      }
      assert.equal(calls(), 1, `stored ${stored}: the marks were not asked`);
      assert.equal(dmMarks().state(), "on");
      for (const kind of LIKELY_KINDS) {
        assert.equal(refusal(f, f.dm, kind), "dm", `stored ${stored}, ${kind}`);
      }
      bindLatchAccount(undefined);
    }
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("a settle waits at most about 3 seconds for a request that never answers, then the facts decide", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: 1_800_000_000_000,
  });
  /** Let pending promise reactions run without moving the mocked clock */
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    for (const looksEncrypted of [true, false]) {
      for (const stored of [false, true]) {
        marksUnknown();
        const f = fake({
          e2ee: bridge(READY, looksEncrypted ? { [PEER]: "encrypt" } : {}),
        });
        f.users.get(PEER)!.e2eeEnabled = looksEncrypted;
        if (stored) items.set(`e2ee-dm-marks-off:${f.me}`, "off");
        bindLatchAccount(f.me);
        const calls = marksFrom(() => new Promise<string[]>(() => {}));
        let done = false;
        void settleDmMarksFor(f.client, f.dm, "upload").then(() => {
          done = true;
        });
        await flush();
        const label = `looks encrypted ${looksEncrypted}, stored ${stored}`;
        assert.equal(calls(), 1, `${label}: not asked`);
        t.mock.timers.tick(2_999);
        await flush();
        assert.equal(done, false, `${label}: did not wait`);
        t.mock.timers.tick(1);
        await flush();
        assert.equal(done, true, `${label}: waited past 3 s`);
        if (looksEncrypted) likelyKindsRefused(f, label);
        else allKinds(f, f.dm, null);
        bindLatchAccount(undefined);
      }
    }
  } finally {
    marksUnknown();
    bindLatchAccount(undefined);
  }
});

test("the forward, poll and schedule dialogs build their facts for their own kind", () => {
  const dir =
    process.env.ENCRYPTED_ONLY_MODALS_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "../modal/modals");
  for (const [file, kind] of [
    ["ForwardMessage.tsx", "forward"],
    ["CreatePoll.tsx", "poll"],
    ["ScheduleMessage.tsx", "schedule"],
  ] as const) {
    const code = readFileSync(join(dir, file), "utf8").replace(/\s+/g, " ");
    const calls = code.match(/buildPlainWriteInput\(/g) ?? [];
    const forKind =
      code.match(
        new RegExp(
          `buildPlainWriteInput\\( ?client\\(\\), [\\w.]+, \\{ kind: "${kind}" \\},? ?\\)`,
          "g",
        ),
      ) ?? [];
    assert.ok(calls.length > 0, `${file}: no facts built`);
    assert.equal(
      forKind.length,
      calls.length,
      `${file}: not built for ${kind}`,
    );
  }
});

test("the forward, poll and schedule dialogs ask the marks when they open, and wait for them before the check at submit", () => {
  const dir =
    process.env.ENCRYPTED_ONLY_MODALS_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "../modal/modals");
  for (const [file, kind, check, request] of [
    [
      "ForwardMessage.tsx",
      "forward",
      "forwardRefusal(destination)",
      ".forwardTo(",
    ],
    ["CreatePoll.tsx", "poll", "blockedNow()", ".createPoll("],
    ["ScheduleMessage.tsx", "schedule", "blockedNow()", ".scheduleMessage("],
  ] as const) {
    const code = readFileSync(join(dir, file), "utf8").replace(/\s+/g, " ");
    assert.match(
      code,
      /onMount\(\(\) => void dmMarks\(\)\.confirmOff\(\)\)/,
      `${file}: the marks are not asked on open`,
    );
    const settle = code.search(
      new RegExp(
        `await settleDmMarksFor\\(client\\(\\), [\\w.]+, "${kind}"\\)`,
      ),
    );
    assert.ok(settle > 0, `${file}: no wait for the marks at submit`);
    const checked = code.indexOf(check, settle);
    assert.ok(checked > settle, `${file}: no check after the wait`);
    assert.ok(
      code.indexOf(request, checked) > checked,
      `${file}: no request after the check`,
    );
  }
});

test("a poll vote waits for the marks before the vote goes out", () => {
  const file =
    process.env.POLL_MESSAGE_TSX ??
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../app/interface/channels/text/PollMessage.tsx",
    );
  const code = readFileSync(file, "utf8").replace(/\s+/g, " ");
  const settle = code.search(
    /await settleDmMarksFor\(client\(\), channel, "poll"\)/,
  );
  assert.ok(settle > 0, "no wait for the marks before a vote");
  assert.ok(code.indexOf(".votePoll(", settle) > settle, "no vote after it");
});

test("Saved Notes and server channels get their own kinds; an unknown channel outside a server is held as a direct message", () => {
  const f = fake({ groupMarked: true });
  assert.equal(channelKindOf(f.saved), "saved");
  assert.equal(channelKindOf(f.text), "server");
  assert.equal(channelKindOf(f.dm), "dm");
  assert.equal(channelKindOf(f.group), "group");

  for (const type of ["VoiceChannel", "Thread", "Forum"]) {
    assert.equal(
      channelKindOf({ id: "x", type, serverId: SERVER } as never),
      "server",
      type,
    );
  }
  assert.equal(channelKindOf({ id: "x", type: undefined } as never), "dm");

  // The mark and the memory are a group's only, even if another channel
  // came with the field or shares a remembered id
  f.channels.get(TEXT)!.e2eeOnly = true;
  f.channels.get(DM)!.e2eeOnly = true;
  items.set(`e2ee-only-seen:${f.me}`, JSON.stringify([TEXT, DM]));
  assert.equal(buildPlainWriteInput(f.client, f.dm).groupMarked, false);
  assert.equal(buildPlainWriteInput(f.client, f.dm).groupRemembered, false);
  const input = buildPlainWriteInput(f.client, f.text);
  assert.equal(input.channel, "server");
  assert.equal(input.groupMarked, false);
  assert.equal(input.groupRemembered, false);
});

test("the device is the website without an adapter, not set up until enabled, published and with a device id", () => {
  const device = (e2ee: unknown) => deviceStateOf(fake({ e2ee }).client);

  // The bridge's own rule: no device id, not ready
  for (const device_id of [undefined, null, ""]) {
    assert.equal(
      device(bridge({ enabled: true, published: true, device_id })),
      "not-set-up",
      String(device_id),
    );
  }

  assert.equal(device(undefined), "web");
  assert.equal(device(bridge(undefined)), "not-set-up");
  assert.equal(
    device(bridge({ enabled: false, published: false })),
    "not-set-up",
  );
  assert.equal(
    device(bridge({ enabled: true, published: false })),
    "not-set-up",
  );
  assert.equal(
    device(bridge({ enabled: false, published: true })),
    "not-set-up",
  );
  assert.equal(device(bridge(READY)), "ready");
});

test("the advert reads absent, enforced or not enforced", () => {
  assert.equal(advertOf(fake().client), "absent");
  assert.equal(advertOf(fake({ only: null }).client), "absent");
  assert.equal(
    advertOf(fake({ only: { available: false, enforced: true } }).client),
    "enforced",
  );
  assert.equal(
    advertOf(fake({ only: { available: true, enforced: false } }).client),
    "not-enforced",
  );
  assert.equal(advertOf({ configuration: undefined } as never), "absent");
});

test("a remembered peer and a remembered group are read from this account's memory only", () => {
  const f = fake();
  const other = fake();
  // Same peer and group ids, remembered by another account on this device
  items.set(`e2ee-only-seen:${other.me}`, JSON.stringify([PEER, GROUP]));

  assert.equal(buildPlainWriteInput(f.client, f.dm).peerRemembered, false);
  assert.equal(buildPlainWriteInput(f.client, f.group).groupRemembered, false);

  items.set(`e2ee-only-seen:${f.me}`, JSON.stringify([PEER, GROUP]));
  const dm = buildPlainWriteInput(f.client, f.dm);
  assert.equal(dm.peerRemembered, true);
  assert.equal(dm.peerFlag, "absent");
  assert.equal(dm.groupRemembered, false);

  const group = buildPlainWriteInput(f.client, f.group);
  assert.equal(group.groupRemembered, true);
  assert.equal(group.groupMarked, false);
  assert.equal(group.peerRemembered, false);
});

test("only an update that says false makes the peer flag off", () => {
  const f = fake({ peer: true });
  installPlainWriteGuard(f.client);

  // A full object without the field says nothing
  f.users.get(PEER)!.e2eeOnly = false;
  f.event({ type: "UserRelationship", user: { _id: PEER }, status: "Friend" });
  f.event({ type: "UserUpdate", id: PEER, data: { online: true } });
  f.event({ type: "UserRelationship", user: { _id: PEER, e2ee_only: false } });
  assert.equal(buildPlainWriteInput(f.client, f.dm).peerFlag, "absent");
  assert.equal(peerTurnedOff(f.client, PEER), false);

  f.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: false } });
  assert.equal(buildPlainWriteInput(f.client, f.dm).peerFlag, "off");
  assert.equal(peerTurnedOff(f.client, PEER), true);

  // Turned back on: the cached flag wins and the "off" is dropped
  f.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: true } });
  assert.equal(peerTurnedOff(f.client, PEER), false);
  f.users.get(PEER)!.e2eeOnly = true;
  assert.equal(buildPlainWriteInput(f.client, f.dm).peerFlag, "on");
});

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

test("with nothing set every kind of write passes everywhere", () => {
  for (const e2ee of [undefined, bridge(undefined), bridge(READY)]) {
    const f = fake({ e2ee });
    for (const channel of [f.dm, f.group, f.saved, f.text]) {
      allKinds(f, channel, null);
    }
    assert.deepEqual(seenIds(f.me), []);
    assert.equal(isLatched(f.me), false);
  }
});

test("under the latch the website is told to open the app, for every kind", () => {
  const f = fake();
  setLatch(f.me);
  allKinds(f, f.dm, "open-app");
  allKinds(f, f.group, "open-app");
  allKinds(f, f.saved, null);
  allKinds(f, f.text, null);
});

test("under the latch a device without encryption is told to set it up", () => {
  for (const status of [undefined, { enabled: true, published: false }]) {
    const f = fake({ e2ee: bridge(status) });
    setLatch(f.me);
    allKinds(f, f.dm, "setup");
    allKinds(f, f.group, "setup");
    allKinds(f, f.saved, null);
    allKinds(f, f.text, null);
  }
});

test("under the latch a ready device refuses with sender, and a marked group with group", () => {
  const f = fake({ e2ee: bridge(READY) });
  setLatch(f.me);
  allKinds(f, f.dm, "sender");
  allKinds(f, f.group, "sender");

  const marked = fake({ e2ee: bridge(READY), groupMarked: true });
  setLatch(marked.me);
  allKinds(marked, marked.group, "group");
  allKinds(marked, marked.dm, "sender");
});

test("without the latch a flagged peer refuses with recipient and a marked group with group", () => {
  for (const e2ee of [undefined, bridge(READY)]) {
    const f = fake({ peer: true, groupMarked: true, e2ee });
    allKinds(f, f.dm, "recipient");
    allKinds(f, f.group, "group");
    allKinds(f, f.saved, null);
    allKinds(f, f.text, null);
    assert.equal(isLatched(f.me), false);
  }

  // A flagged member does not make an unmarked group refuse
  const unmarked = fake({ peer: true });
  allKinds(unmarked, unmarked.group, null);
});

test("an encrypted verdict never lets an unencrypted write through", () => {
  const f = fake({
    peer: true,
    groupMarked: true,
    e2ee: bridge(READY, { [PEER]: "encrypt", [GROUP]: "encrypt" }),
  });
  allKinds(f, f.dm, "recipient");
  allKinds(f, f.group, "group");

  setLatch(f.me);
  allKinds(f, f.dm, "sender");
});

test("a remembered peer or group keeps refusing after the flag is gone", () => {
  const f = fake({ peer: true, groupMarked: true });
  installPlainWriteGuard(f.client);
  f.ready();
  assert.equal(isSeen(f.me, PEER), true);
  assert.equal(isSeen(f.me, GROUP), true);

  // The server stops stating either flag: the peer waits for the user's
  // confirmation, never as a plain recipient refusal
  f.users.get(PEER)!.e2eeOnly = false;
  f.channels.get(GROUP)!.e2eeOnly = false;
  allKinds(f, f.dm, "peer-changed");
  allKinds(f, f.group, "group");

  // An explicit "off" asks the same way
  f.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: false } });
  allKinds(f, f.dm, "peer-changed");

  // Confirming on the website forgets the peer: the next send is ordinary
  confirmPeerChanged(PEER, f.me);
  assert.equal(isSeen(f.me, PEER), false);
  allKinds(f, f.dm, null);
  allKinds(f, f.group, "group");

  // Back on: remembered again at the next write
  f.users.get(PEER)!.e2eeOnly = true;
  allKinds(f, f.dm, "recipient");
  assert.equal(isSeen(f.me, PEER), true);
});

test("a deleted account's update forgets the peer and never reads as turned off", () => {
  const f = fake({ peer: true });
  installPlainWriteGuard(f.client);
  f.ready();
  assert.equal(isSeen(f.me, PEER), true);

  // Deletion clears the flag in the same update
  f.users.get(PEER)!.e2eeOnly = false;
  f.event({
    type: "UserUpdate",
    id: PEER,
    data: { flags: 2, e2ee_only: false },
  });
  assert.equal(peerTurnedOff(f.client, PEER), false);
  assert.equal(isSeen(f.me, PEER), false);
  assert.equal(buildPlainWriteInput(f.client, f.dm).peerFlag, "absent");

  // The cache already holds the deletion and the flag comes on its own
  const g = fake({ peer: true });
  installPlainWriteGuard(g.client);
  g.ready();
  g.users.get(PEER)!.e2eeOnly = false;
  g.users.get(PEER)!.flags = 2 | 4;
  g.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: false } });
  assert.equal(peerTurnedOff(g.client, PEER), false);
  assert.equal(isSeen(g.me, PEER), false);

  // An already turned off peer that is then deleted loses the "off"
  const h = fake({ peer: true });
  installPlainWriteGuard(h.client);
  h.ready();
  h.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: false } });
  assert.equal(peerTurnedOff(h.client, PEER), true);
  h.event({ type: "UserRelationship", user: { _id: PEER, flags: 2 } });
  assert.equal(peerTurnedOff(h.client, PEER), false);
  assert.equal(isSeen(h.me, PEER), false);

  // Other flags are not a deletion
  const s = fake({ peer: true });
  installPlainWriteGuard(s.client);
  s.ready();
  s.event({ type: "UserUpdate", id: PEER, data: { flags: 1 | 4 } });
  s.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: false } });
  assert.equal(peerTurnedOff(s.client, PEER), true);
  assert.equal(isSeen(s.me, PEER), true);
});

test("the bound session account keeps the client latched when Ready names no one or someone else", () => {
  for (const readyUser of [undefined, { id: PEER2, e2eeOnly: false }]) {
    const f = fake({ e2ee: bridge(READY) });
    setLatch(f.me);
    bindLatchAccount(f.me);
    (f.client as { user?: unknown }).user = readyUser;

    // The session account is never taken for the peer
    assert.equal(dmPeerId(f.client, f.dm), PEER);
    const input = buildPlainWriteInput(f.client, f.dm);
    assert.equal(input.latched, true);
    allKinds(f, f.dm, "sender");
    allKinds(f, f.saved, null);
  }

  // Memory is read and written under the session account
  const g = fake({ peer: true });
  bindLatchAccount(g.me);
  (g.client as { user?: unknown }).user = { id: PEER2, e2eeOnly: false };
  assert.equal(refusal(g, g.dm, "send"), "recipient");
  assert.deepEqual(seenIds(g.me), [PEER]);
  assert.deepEqual(seenIds(PEER2), []);

  rememberSeen(g.me, GROUP);
  assert.equal(buildPlainWriteInput(g.client, g.group).groupRemembered, true);

  // Unbound, the Ready account is the one read
  bindLatchAccount(undefined);
  assert.equal(buildPlainWriteInput(g.client, g.group).groupRemembered, false);
});

test("uninstalling removes both listeners and keeps the guard on the client", () => {
  const f = fake({ own: true, peer: true });
  const uninstall = installPlainWriteGuard(f.client);
  assert.equal(typeof uninstall, "function");
  uninstall();

  assert.equal(f.listeners.ready.length, 0);
  assert.equal(f.listeners.event.length, 0);
  f.ready();
  f.event({ type: "UserUpdate", id: PEER2, data: { e2ee_only: true } });
  assert.equal(isLatched(f.me), false);
  assert.deepEqual(seenIds(f.me), []);

  // A late write from the replaced client is still checked
  assert.equal(typeof f.client.plainWriteGuard, "function");
  assert.throws(
    () => f.client.plainWriteGuard!(f.dm, "send"),
    EncryptedOnlyBlockedError,
  );
});

test("the refusal is the SDK's error and reads as an encryption refusal", () => {
  const f = fake({ peer: true });
  installPlainWriteGuard(f.client);
  const guard = f.client.plainWriteGuard;
  assert.equal(typeof guard, "function");

  assert.throws(
    () => guard!(f.dm, "upload"),
    (error: unknown) => {
      assert.ok(error instanceof EncryptedOnlyBlockedError);
      assert.equal(error.name, "EncryptedOnlyBlockedError");
      assert.equal(error.reason, "recipient");
      assert.equal(encryptionRequiredSide(error), "recipient");
      return true;
    },
  );
  assert.doesNotThrow(() => guard!(f.text, "upload"));
  assert.doesNotThrow(() => guard!(f.saved, "send"));
});

// ---------------------------------------------------------------------------
// Protected servers, over the SDK's real client
// ---------------------------------------------------------------------------

const ORDINARY = "01ORDINARYAAAAAAAAAAAAAAAA";
const PLAIN = "01PLAINAAAAAAAAAAAAAAAAAAA";
const VOICE = "01VOICEAAAAAAAAAAAAAAAAAAA";

/** A real client holding TEXT and VOICE in SERVER, PLAIN in ORDINARY. */
function sdk(): Client {
  const config = { features: { autumn: {}, january: {} } };
  const client = new SdkClient(
    { autoReconnect: false } as never,
    config as never,
  );
  const add = (data: Record<string, unknown>) =>
    client.channels.getOrCreate(data._id as string, data as never);
  add({ _id: TEXT, channel_type: "TextChannel", server: SERVER });
  add({ _id: VOICE, channel_type: "TextChannel", server: SERVER, voice: {} });
  add({ _id: PLAIN, channel_type: "TextChannel", server: ORDINARY });
  add({ _id: DM, channel_type: "DirectMessage", recipients: [PEER] });
  add({ _id: GROUP, channel_type: "Group", recipients: [PEER] });
  installPlainWriteGuard(client);
  return client;
}

/** What the app's guard says to one write, asked as the app asks it. */
function asked(client: Client, id: string, kind: string): string | null {
  try {
    checkPlainWrite(client, client.channels.get(id)!, kind as PlainWriteKind);
    return null;
  } catch (error) {
    assert.ok(error instanceof EncryptedOnlyBlockedError);
    return error.reason;
  }
}

const EVERY_KIND = [...ALL_KINDS, ...SERVER_WRITE_KINDS];

/** What the private chats answer to every kind, to compare before and after. */
function privateAnswers(client: Client): (string | null)[] {
  const answers = [DM, GROUP].flatMap((id) =>
    EVERY_KIND.map((kind) => asked(client, id, kind)),
  );
  assert.ok(answers.includes(null));
  return answers;
}

test("a Protected server takes no plain write of any kind", () => {
  // Control: without the `plainWriteRefusal` lines every kind gets by
  const client = sdk();
  const chats = privateAnswers(client);
  client.protectedServers.add(SERVER);
  for (const kind of EVERY_KIND) {
    assert.equal(asked(client, TEXT, kind), PROTECTED_SERVER_REASON, kind);
    assert.equal(asked(client, VOICE, kind), PROTECTED_SERVER_REASON, kind);
    assert.equal(asked(client, PLAIN, kind), null, kind);
  }
  assert.deepEqual(privateAnswers(client), chats);
});

test("while the device's own list isn't read, no server takes one", () => {
  // Control: the same lines
  const client = sdk();
  const chats = privateAnswers(client);
  client.protectedServers.setChecking();
  for (const kind of EVERY_KIND) {
    assert.equal(asked(client, TEXT, kind), SERVER_CHECKING_REASON, kind);
    assert.equal(asked(client, PLAIN, kind), SERVER_CHECKING_REASON, kind);
  }
  assert.deepEqual(privateAnswers(client), chats);
  client.protectedServers.setNative("unavailable");
  assert.equal(asked(client, PLAIN, "send"), null);
});

test("the server twin refuses the same way", () => {
  // Control: `installPlainWriteGuard` without the twin -> not a function
  const client = sdk();
  const ask = (id: string) => () =>
    client.plainServerWriteGuard!(id, "calendar");
  client.protectedServers.add(SERVER);
  assert.throws(ask(SERVER), { reason: PROTECTED_SERVER_REASON });
  assert.doesNotThrow(ask(ORDINARY));
  client.protectedServers.setChecking();
  assert.throws(ask(ORDINARY), { reason: SERVER_CHECKING_REASON });
});

test("an encrypted-only chat still takes the writes that only servers refuse", () => {
  // Control: without the `isServerWriteKind` line a text search in a marked
  // group is refused
  const f = fake({ own: true, peer: true, groupMarked: true });
  setLatch(f.me);
  for (const kind of SERVER_WRITE_KINDS) {
    for (const channel of [f.dm, f.group, f.saved]) {
      assert.doesNotThrow(() => checkPlainWrite(f.client, channel, kind));
    }
  }
  assert.notEqual(refusal(f, f.group, "send"), null);
});

test("the SDK's client answers for itself, so the guard is never skipped", () => {
  const { plainWriteRefusal, plainServerWriteRefusal } = SdkClient.prototype;
  assert.equal(typeof plainWriteRefusal, "function");
  assert.equal(typeof plainServerWriteRefusal, "function");
});

// ---------------------------------------------------------------------------
// Feeding the latch and the memory
// ---------------------------------------------------------------------------

test("installing registers one ready listener and one event listener and nothing else", () => {
  const f = fake({ own: true, peer: true });
  installPlainWriteGuard(f.client);
  assert.equal(f.listeners.ready.length, 1);
  assert.equal(f.listeners.event.length, 1);

  // Nothing is read or written before the first ready
  assert.equal(isLatched(f.me), false);
  assert.deepEqual(seenIds(f.me), []);
  assert.equal(items.size, 0);
});

test("the server saying on at ready sets the latch", () => {
  const f = fake({ own: true });
  installPlainWriteGuard(f.client);
  assert.equal(isLatched(f.me), false);

  f.ready();
  assert.equal(isLatched(f.me), true);
  assert.equal(items.get(`e2ee-only:${f.me}`), "1");
  allKinds(f, f.dm, "open-app");
});

test("the server saying off, or nothing, never clears the latch", () => {
  const f = fake({ own: false });
  installPlainWriteGuard(f.client);
  setLatch(f.me);

  f.ready();
  assert.equal(isLatched(f.me), true);

  f.event({ type: "UserUpdate", id: f.me, data: { e2ee_only: false } });
  f.event({ type: "UserUpdate", id: f.me, data: { online: true } });
  f.ready();
  assert.equal(isLatched(f.me), true);
  assert.equal(items.get(`e2ee-only:${f.me}`), "1");

  // A write re-reads the cached flag too, and that does not clear it either
  allKinds(f, f.dm, "open-app");
  assert.equal(isLatched(f.me), true);
});

test("an update turning this account's flag on sets the latch, and so does the cached flag at write time", () => {
  const f = fake();
  installPlainWriteGuard(f.client);
  f.ready();
  assert.equal(isLatched(f.me), false);

  f.event({ type: "UserUpdate", id: f.me, data: { e2ee_only: true } });
  assert.equal(isLatched(f.me), true);
  // The own account is never remembered as a peer
  assert.deepEqual(seenIds(f.me), []);

  // No event at all: the flag only landed in the cache
  const quiet = fake();
  installPlainWriteGuard(quiet.client);
  quiet.users.get(quiet.me)!.e2eeOnly = true;
  assert.equal(refusal(quiet, quiet.dm, "send"), "open-app");
  assert.equal(isLatched(quiet.me), true);
});

test("ready remembers flagged users and marked groups in one pass, and nothing else", () => {
  const f = fake({ own: true, peer: true, groupMarked: true });
  f.users.set(PEER2, { id: PEER2, e2eeOnly: false });
  // A flag on anything but a group is not a mark
  f.channels.get(TEXT)!.e2eeOnly = true;
  f.channels.get(DM)!.e2eeOnly = true;

  syncOnReady(f.client);
  assert.deepEqual(seenIds(f.me).sort(), [GROUP, PEER].sort());

  // Signed out: nothing to key the memory by, and nothing throws
  const signedOut = fake({ peer: true });
  (signedOut.client as { user?: unknown }).user = undefined;
  syncOnReady(signedOut.client);
  checkPlainWrite(signedOut.client, signedOut.text, "send");
  assert.deepEqual(seenIds(signedOut.me), []);
});

test("events remember the user or group they name", () => {
  const f = fake();
  installPlainWriteGuard(f.client);

  f.event({ type: "UserUpdate", id: PEER, data: { e2ee_only: true } });
  assert.deepEqual(seenIds(f.me), [PEER]);

  f.event({
    type: "UserRelationship",
    user: { _id: PEER2, e2ee_only: true },
    status: "Friend",
  });
  assert.equal(isSeen(f.me, PEER2), true);

  f.event({ type: "ChannelUpdate", id: GROUP, data: { e2ee_only: true } });
  assert.equal(isSeen(f.me, GROUP), true);

  const created = "01GROUPBBBBBBBBBBBBBBBBBBB";
  const viaBulk = "01GROUPCCCCCCCCCCCCCCCCCCC";
  const groupCreate = (id: string) => ({
    type: "ChannelCreate",
    _id: id,
    channel_type: "Group",
    e2ee_only: true,
  });
  f.event(groupCreate(created));
  f.event({ type: "Bulk", v: [groupCreate(viaBulk)] });
  assert.equal(isSeen(f.me, created), true);
  assert.equal(isSeen(f.me, viaBulk), true);

  // Not groups, not flagged, or not events at all
  const before = seenIds(f.me).length;
  const flagged = { e2ee_only: true };
  f.event({ type: "ChannelUpdate", id: TEXT, data: flagged });
  f.event({ type: "ChannelUpdate", id: DM, data: flagged });
  f.event({ type: "ChannelUpdate", id: "01UNKNOWN", data: flagged });
  f.event({ ...groupCreate("01TEXTB"), channel_type: "TextChannel" });
  f.event({ type: "ChannelCreate", _id: "01GROUPD", channel_type: "Group" });
  f.event({ type: "UserUpdate", id: "01PEERC", data: { e2ee_only: "true" } });
  f.event({ type: "UserUpdate", data: { e2ee_only: true } });
  f.event({ type: "Bulk", v: "nope" });
  f.event(null);
  f.event("UserUpdate");
  noteEvent(f.client, undefined);
  assert.equal(seenIds(f.me).length, before);
});

test("a write remembers a peer or group whose flag is on at that moment; one account's latch and memory never reach another", () => {
  const f = fake({ peer: true, groupMarked: true });
  // No ready and no event: the flags are only in the cache
  assert.equal(refusal(f, f.dm, "send"), "recipient");
  assert.deepEqual(seenIds(f.me), [PEER]);
  assert.equal(refusal(f, f.group, "poll"), "group");
  assert.deepEqual(seenIds(f.me).sort(), [GROUP, PEER].sort());

  setLatch(f.me);
  allKinds(f, f.dm, "open-app");

  // The next account on this device, same peer and group
  const next = fake();
  assert.equal(isLatched(next.me), false);
  assert.deepEqual(seenIds(next.me), []);
  allKinds(next, next.dm, null);
  allKinds(next, next.group, null);
});
