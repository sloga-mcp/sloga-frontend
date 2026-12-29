/**
 * Run with:
 *
 *     node --conditions=browser --test components/client/protectedServerNotice.test.ts
 *
 * What the screens around a Protected server show: which button a reason
 * has, who is told about seats, when a request may be repeated, what a kind
 * of app is told it can't do. Each rule names a control: the change to
 * `protectedServerNotice.ts` that must turn it red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  type ChannelCauseNote,
  type SeatNoticeInput,
  SEAT_ASK_EVERY_MS,
  appKind,
  appLimits,
  causeWithHold,
  channelCauseNote,
  channelCauseOffer,
  forgetSeatAsked,
  isCheckingCause,
  messagesReadable,
  ownerConfirmHoldOf,
  ownerLineFits,
  plainBlock,
  plainRefusal,
  readSeatAsked,
  readingEnded,
  seatAskFailure,
  seatAskSent,
  seatAskedNow,
  seatNotice,
  serverShieldGlyph,
  serverShieldOffer,
  voiceWithoutChat,
  watchSigner,
  writeSeatAsked,
} from "./protectedServerNotice.ts";
import {
  type ServerShieldReason,
  SERVER_SHIELD_STATES,
} from "./protectedServerShield.ts";
import { PROTECTED_SERVER_GRANT_STATES } from "./protectedServerTypes.ts";

test("only a server Sloga closed can't be read anymore", () => {
  // Control: add "expired", or true for no answer
  const over = ["terminated"];
  for (const state of PROTECTED_SERVER_GRANT_STATES) {
    assert.equal(readingEnded({ state }), over.includes(state), state);
  }
  assert.equal(readingEnded({ state: null }), false);
  assert.equal(readingEnded(undefined), false);
});

test("nobody is said to read on where the messages are closed or deleted", () => {
  // Control: leave out either half of messagesReadable
  for (const state of PROTECTED_SERVER_GRANT_STATES) {
    const open = state !== "terminated";
    assert.equal(messagesReadable({ state }), open, state);
    // The deletion can still be days away
    assert.equal(messagesReadable({ state, messages: "deleting" }), open);
    assert.equal(messagesReadable({ state, messages: "deleted" }), false);
  }
  // Not told yet: no reason to say that they can't
  assert.equal(messagesReadable(undefined), true);
});

const NOW = 1_800_000_000_000;

/** Every reason, read from the shield's own table: a new one shows up here. */
const REASONS = (() => {
  const source = readFileSync(
    new URL("./protectedServerShield.ts", import.meta.url),
    "utf8",
  );
  const from = source.indexOf("const REASON_STATE = {");
  const table = source.slice(from, source.indexOf("} as const", from));
  return [...table.matchAll(/^ {2}(\w+): "(\w+)"/gm)].map((m) => ({
    reason: m[1] as ServerShieldReason,
    state: m[2],
  }));
})();

test("the table of reasons was read", () => {
  assert.ok(REASONS.length >= 25, String(REASONS.length));
});

test("only no_seat offers a request, and green offers nothing", () => {
  // Control: answer "seat" for "channel_full"
  assert.equal(serverShieldOffer(null), "none");
  assert.deepEqual(
    REASONS.filter((r) => serverShieldOffer(r.reason) === "seat").map(
      (r) => r.reason,
    ),
    ["no_seat"],
  );
});

test("a channel that stopped can be tried again, one for the owner can't", () => {
  // Control: move "channel_stopped" to "none"
  assert.equal(serverShieldOffer("channel_stopped"), "retry_channels");
  assert.equal(serverShieldOffer("channel_rejoin_stopped"), "retry_channels");
  assert.equal(serverShieldOffer("channel_waits_owner"), "none");
});

test("everything that is only not known yet can be tried again", () => {
  // Control: move "snapshot_stale" to "none"
  for (const { reason, state } of REASONS) {
    if (state !== "checking" || reason === "no_text_channel") continue;
    assert.equal(serverShieldOffer(reason), "retry_server", reason);
  }
});

test("the icon that means checked is the green state's alone", () => {
  // Control: answer "verified_user" for "checking"
  assert.deepEqual(
    SERVER_SHIELD_STATES.filter(
      (s) => serverShieldGlyph(s) === "verified_user",
    ),
    ["protected"],
  );
  assert.deepEqual(
    SERVER_SHIELD_STATES.filter((s) => serverShieldGlyph(s) === "gpp_bad"),
    ["unverified"],
  );
});

const entry = (self_seated: boolean) => ({ self_seated }) as never;
const seats = (over: Partial<SeatNoticeInput> = {}): SeatNoticeInput => ({
  pinned: true,
  ownerId: "owner",
  selfId: "me",
  snapshot: {
    mode: "protected",
    state: "active",
    unknown_state: false,
    self_seated: false,
    channels: new Map(),
    unreadable: new Set(),
  },
  textChannelIds: ["a", "b", "c"],
  ...over,
});

test("no seat is said only where the server clearly said so", () => {
  // Control: drop the `unreadable.size` line
  assert.deepEqual(seatNotice(seats()), { kind: "no_seat", closed: null });
  assert.equal(seatNotice(seats({ pinned: false })).kind, "none");
  assert.equal(seatNotice(seats({ snapshot: undefined })).kind, "none");
  assert.equal(seatNotice(seats({ selfId: undefined })).kind, "none");
  assert.equal(seatNotice(seats({ selfId: "owner" })).kind, "none");
  assert.equal(
    seatNotice(
      seats({
        snapshot: { ...seats().snapshot!, unreadable: new Set(["a"]) },
      }),
    ).kind,
    "none",
  );
});

test("a server that takes nobody new says so instead of offering a request", () => {
  // Controls: answer null for "grace" in seatsClosed; answer null without a
  // size; drop `unknown_state` or the kind of server
  const closedIn = (
    state: "active" | "grace" | "frozen" | "expired" | null,
    over: object = {},
  ) =>
    seatNotice(seats({ snapshot: { ...seats().snapshot!, state, ...over } }));
  for (const state of ["frozen", "expired", null] as const) {
    assert.deepEqual(
      closedIn(state),
      { kind: "no_seat", closed: "stopped" },
      `${state}`,
    );
  }
  assert.deepEqual(closedIn("grace"), { kind: "no_seat", closed: "grace" });
  const open = { kind: "no_seat", closed: null };
  assert.deepEqual(closedIn("active"), open);
  // There a missing state says nothing about a size
  assert.deepEqual(closedIn(null, { unknown_state: true }), open);
  assert.deepEqual(closedIn(null, { mode: "ordinary" }), open);
  // Before the first answer nothing is said at all
  assert.deepEqual(seatNotice(seats({ snapshot: undefined })), {
    kind: "none",
  });
});

test("seats in some channels: which, in the list's order, and only told ones", () => {
  // Control: drop the `unreadable.has(id)` part
  const snapshot = {
    ...seats().snapshot!,
    self_seated: true,
    channels: new Map([
      ["c", entry(true)],
      ["a", entry(false)],
      ["b", entry(false)],
      ["elsewhere", entry(false)],
    ]),
    unreadable: new Set(["b"]),
  };
  assert.deepEqual(seatNotice(seats({ snapshot })), {
    kind: "some",
    seated: ["c"],
    unseated: ["a"],
  });
  assert.equal(
    seatNotice(
      seats({
        snapshot: { ...snapshot, channels: new Map([["c", entry(true)]]) },
      }),
    ).kind,
    "none",
  );
});

test("a sent request holds for a day, and a clock set back never for longer", () => {
  // Control: drop the `> SEAT_ASK_EVERY_MS` line
  const sent = seatAskSent(NOW);
  assert.deepEqual(seatAskedNow(sent, NOW + 1), sent);
  assert.equal(seatAskedNow(sent, NOW + SEAT_ASK_EVERY_MS), null);
  assert.equal(
    seatAskedNow(
      { sentAtMs: null, againAtMs: NOW + 2 * SEAT_ASK_EVERY_MS },
      NOW,
    ),
    null,
  );
  assert.equal(seatAskedNow(sent, NOW - 60_000), null);
  assert.equal(seatAskedNow(null, NOW), null);
});

test("what a refused request means", () => {
  // Control: answer "refused" for "InSlowmode"
  assert.deepEqual(
    seatAskFailure({ type: "InSlowmode", retry_after: 3600 }, NOW),
    {
      kind: "wait",
      asked: { sentAtMs: null, againAtMs: NOW + 3_600_000 },
    },
  );
  // The server's number can't lock the button for longer than a day
  assert.deepEqual(
    seatAskFailure({ type: "InSlowmode", retry_after: 1e12 }, NOW),
    {
      kind: "wait",
      asked: { sentAtMs: null, againAtMs: NOW + SEAT_ASK_EVERY_MS },
    },
  );
  assert.equal(seatAskFailure({ type: "InSlowmode" }, NOW).kind, "failed");
  assert.equal(
    seatAskFailure({ type: "InvalidOperation" }, NOW).kind,
    "refused",
  );
  assert.equal(seatAskFailure({ type: "NotFound" }, NOW).kind, "gone");
  assert.equal(seatAskFailure(new Error("offline"), NOW).kind, "failed");
});

function asks() {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  return { kept, storage };
}
const JOINED = NOW - 60_000;
const at = { nowMs: NOW, joinedAtMs: JOINED };

test("the remembered request is per person and server, and junk is none", () => {
  // Control: leave the user out of the key
  const { kept, storage } = asks();
  const asked = seatAskSent(NOW);
  writeSeatAsked(storage, "me", "s1", asked, at);
  assert.deepEqual(readSeatAsked(storage, "me", "s1", JOINED), asked);
  assert.equal(readSeatAsked(storage, "me", "s2", JOINED), null);
  assert.equal(readSeatAsked(storage, "other", "s1", JOINED), null);
  // Written by an earlier version: nobody knows when
  for (const k of kept.keys()) kept.set(k, JSON.stringify(asked));
  assert.equal(readSeatAsked(storage, "me", "s1", JOINED), null);
  for (const k of kept.keys()) kept.set(k, "{");
  assert.equal(readSeatAsked(storage, "me", "s1", JOINED), null);
  assert.equal(readSeatAsked(undefined, "me", "s1", JOINED), null);
  const denied = () => {
    throw new Error("full");
  };
  const none = { getItem: denied, setItem: denied, removeItem: denied };
  writeSeatAsked(none, "me", "s1", asked, at);
  forgetSeatAsked(none, "me", "s1");
  assert.equal(readSeatAsked(none, "me", "s1", JOINED), null);
});

test("a request from before this person joined again doesn't count", () => {
  // Controls: drop the `joinedAtMs` line in readSeatAsked; date a "wait" by
  // the time it ends; drop the Math.max in writeSeatAsked
  const { storage } = asks();
  // One sent, and one the server said was there already, almost over
  const wait = { sentAtMs: null, againAtMs: NOW + 1000 };
  for (const asked of [seatAskSent(NOW), wait]) {
    writeSeatAsked(storage, "me", "s1", asked, at);
    const read = (joined?: number) =>
      readSeatAsked(storage, "me", "s1", joined);
    assert.deepEqual(read(JOINED), asked);
    assert.deepEqual(read(NOW), asked);
    assert.equal(read(NOW + 1), null, "left, and joined again");
    // Not known (yet): no reason to offer a second request
    assert.deepEqual(read(undefined), asked);
    assert.deepEqual(read(NaN), asked);
  }
  // A slow clock here, against the server's
  const slow = { nowMs: NOW, joinedAtMs: NOW + 3_600_000 };
  writeSeatAsked(storage, "me", "s1", seatAskSent(NOW), slow);
  assert.ok(readSeatAsked(storage, "me", "s1", slow.joinedAtMs));
  for (const joinedAtMs of [undefined, NaN]) {
    writeSeatAsked(storage, "me", "s1", wait, { nowMs: NOW, joinedAtMs });
    assert.deepEqual(readSeatAsked(storage, "me", "s1", JOINED), wait);
  }
});

test("a request is forgotten for one person and one server alone", () => {
  // Control: do nothing in forgetSeatAsked
  const { storage } = asks();
  const asked = seatAskSent(NOW);
  for (const [who, server] of [
    ["me", "s1"],
    ["me", "s2"],
    ["other", "s1"],
  ]) {
    writeSeatAsked(storage, who, server, asked, at);
  }
  forgetSeatAsked(storage, "me", "s1");
  assert.equal(readSeatAsked(storage, "me", "s1", JOINED), null);
  assert.deepEqual(readSeatAsked(storage, "me", "s2", JOINED), asked);
  assert.deepEqual(readSeatAsked(storage, "other", "s1", JOINED), asked);
});

test("a channel's cause: the shield's own first, the owner's device only on red", () => {
  // Control: drop the `state !== "unverified"` line
  const base = {
    state: "unverified" as const,
    cause: undefined,
    seatListError: "server_owner_mismatch",
    signerRemoved: undefined,
  };
  assert.equal(channelCauseNote(base), "owner_unknown");
  assert.equal(
    channelCauseNote({ ...base, signerRemoved: true }),
    "signer_removed",
  );
  assert.equal(channelCauseNote({ ...base, cause: "conflict" }), "conflict");
  assert.equal(channelCauseNote({ ...base, state: "frozen" }), null);
  assert.equal(channelCauseNote({ ...base, seatListError: "other" }), null);
  assert.equal(channelCauseNote({ ...base, seatListError: null }), null);
});

test("a removed owner device is waited for, not offered", () => {
  // Control: return the note as it is
  assert.equal(causeWithHold("owner_unknown", "removed"), "signer_removed");
  assert.equal(causeWithHold("owner_unknown", "too_early"), "owner_unknown");
  assert.equal(causeWithHold("owner_unknown", null), "owner_unknown");
  assert.equal(causeWithHold("conflict", "removed"), "conflict");
  assert.equal(causeWithHold(null, "removed"), null);
});

const NOTES: Record<ChannelCauseNote, true> = {
  server_terminated: true,
  server_expired: true,
  server_frozen: true,
  server_unknown: true,
  server_stopped: true,
  server_ending: true,
  server_grace: true,
  conflict: true,
  signer_removed: true,
  signer_lost: true,
  pending_device_removal: true,
  pending_removal: true,
  rejoin_stopped: true,
  rejoin_waiting: true,
  seat_unconfirmed: true,
  behind: true,
  signer_unknown: true,
  snapshot_stale: true,
  not_compared: true,
  unreadable: true,
  list_checking: true,
  owner_unknown: true,
};

test("which causes read Checking, and which button each has", () => {
  // Control: answer true for "conflict" in isCheckingCause
  const notes = Object.keys(NOTES) as ChannelCauseNote[];
  assert.deepEqual(notes.filter(isCheckingCause).sort(), [
    "list_checking",
    "not_compared",
    "snapshot_stale",
    "unreadable",
  ]);
  const member = { isOwner: false, capable: true };
  assert.equal(channelCauseOffer("rejoin_stopped", member), "retry_channel");
  assert.equal(channelCauseOffer("signer_unknown", member), "retry_channel");
  assert.equal(channelCauseOffer("snapshot_stale", member), "retry_server");
  assert.equal(channelCauseOffer("server_stopped", member), "retry_server");
  assert.equal(channelCauseOffer("server_frozen", member), "none");
  assert.equal(channelCauseOffer("conflict", member), "none");
  assert.equal(channelCauseOffer(null, member), "none");
});

test("asking the owner is said only when a refresh that worked changed nothing", () => {
  // Controls: leave out the new native state, the new seats, the error or
  // the channel from the reading
  const [s1, s2, n1, n2] = [{}, {}, {}, {}];
  const at = (over: object = {}) => ({
    channelId: "A",
    note: "signer_unknown" as ChannelCauseNote | null,
    seatListError: null as string | null,
    seats: s1 as object | null,
    native: n1 as object | null,
    ...over,
  });
  const first = watchSigner(null, at());
  assert.equal(first?.stays, false);
  assert.equal(watchSigner(first, at())?.stays, false);
  // Answered, and not looked at yet; or only this device's state read
  assert.equal(watchSigner(first, at({ seats: s2 }))?.stays, false);
  assert.equal(watchSigner(first, at({ native: n2 }))?.stays, false);
  assert.equal(
    watchSigner(first, at({ seats: null, native: n2 }))?.stays,
    false,
  );
  const read = at({ seats: s2, native: n2 });
  const failed = { ...read, seatListError: "unknown" };
  assert.equal(watchSigner(first, failed)?.stays, false);
  const later = watchSigner(first, read);
  assert.equal(later?.stays, true);
  assert.equal(watchSigner(later, at()), later);
  // Over, or another channel: from the start
  assert.equal(watchSigner(later, at({ note: null })), null);
  assert.equal(watchSigner(later, at({ note: "conflict" })), null);
  assert.equal(watchSigner(later, { ...read, channelId: "B" })?.stays, false);
});

test("no word of a verified device beside one that isn't known", () => {
  // Control: leave out "signer_unknown"
  const notes = Object.keys(NOTES) as ChannelCauseNote[];
  assert.deepEqual(notes.filter((n) => !ownerLineFits(n)).sort(), [
    "conflict",
    "owner_unknown",
    "signer_lost",
    "signer_removed",
    "signer_unknown",
  ]);
  assert.equal(ownerLineFits(null), true);
});

test("a new owner device is offered to members on an able device only", () => {
  // Control: drop `!viewer.isOwner`
  const offer = (note: ChannelCauseNote, isOwner: boolean, capable: boolean) =>
    channelCauseOffer(note, { isOwner, capable });
  assert.equal(offer("owner_unknown", false, true), "confirm_owner");
  assert.equal(offer("owner_unknown", true, true), "none");
  assert.equal(offer("owner_unknown", false, false), "none");
  // A removed one can't be accepted: the owner has to update the channel
  assert.equal(offer("signer_removed", false, true), "none");
});

test("each kind of app is told what it can't do", () => {
  // Controls: answer calls: false, then text: false, for "mac"
  const at = (inApp: boolean, userAgent: string, maxTouchPoints = 0) =>
    appKind({ inApp, userAgent, maxTouchPoints });
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  assert.equal(at(false, MAC), "browser");
  assert.equal(at(false, "Mozilla/5.0 (Windows NT 10.0)"), "browser");
  assert.equal(at(true, MAC), "mac");
  assert.equal(at(true, MAC, 5), "ios");
  assert.equal(at(true, "Mozilla/5.0 (iPhone; CPU iPhone OS 18)", 5), "ios");
  assert.equal(at(true, "Mozilla/5.0 (Linux; Android 15)", 5), "other");
  assert.equal(at(true, "Mozilla/5.0 (Windows NT 10.0)"), "other");
  assert.deepEqual(appLimits("browser"), { calls: true, text: true });
  // The text part of the encryption is off on a Mac
  assert.deepEqual(appLimits("mac"), { calls: true, text: true });
  assert.deepEqual(appLimits("ios"), { calls: false, text: true });
  assert.deepEqual(appLimits("other"), { calls: false, text: false });
});

test("a voice channel loses its chat only in a Protected server", () => {
  // Control: drop `!channel.isProtected`
  const ch = {
    isVoice: true,
    noText: false,
    inPinnedServer: false,
    isProtected: false,
  };
  assert.equal(voiceWithoutChat(ch), false);
  assert.equal(voiceWithoutChat({ ...ch, noText: true }), true);
  assert.equal(voiceWithoutChat({ ...ch, inPinnedServer: true }), true);
  assert.equal(
    voiceWithoutChat({ ...ch, inPinnedServer: true, isProtected: true }),
    false,
  );
  assert.equal(
    voiceWithoutChat({ ...ch, isVoice: false, inPinnedServer: true }),
    false,
  );
});

test("the message box is blocked for every refusal, and failed is not waiting", () => {
  // Control: answer null for an unknown refusal
  assert.equal(plainBlock(undefined, "failed"), null);
  assert.equal(plainBlock("protected-server", undefined), "protected_server");
  assert.equal(plainBlock("something-new", undefined), "protected_server");
  assert.equal(plainBlock("server-checking", undefined), "checking");
  assert.equal(plainBlock("server-checking", "needs_servers"), "checking");
  assert.equal(plainBlock("server-checking", "failed"), "checking_failed");
  assert.equal(plainBlock("server-checking", "missing"), "checking_failed");
});

test("only the server not asked about waits, and a definite refusal stands", () => {
  // Control: ignore `unasked`
  assert.equal(plainRefusal(undefined, false), undefined);
  assert.equal(plainRefusal(undefined, true), "server-checking");
  assert.equal(plainRefusal("protected-server", true), "protected-server");
  assert.equal(plainRefusal("server-checking", false), "server-checking");
});

test("a hold is read from the app's own refusal only", () => {
  // Control: drop the `source !== "client"` part
  const e = (source: string, reason: string) => ({ source, reason });
  assert.equal(
    ownerConfirmHoldOf(e("client", "owner_confirm_too_early")),
    "too_early",
  );
  assert.equal(ownerConfirmHoldOf(e("client", "owner_confirm_toString")), null);
  assert.equal(ownerConfirmHoldOf(e("client", "too_early")), null);
  assert.equal(
    ownerConfirmHoldOf(e("server", "owner_confirm_too_early")),
    null,
  );
  assert.equal(ownerConfirmHoldOf(null), null);
});
