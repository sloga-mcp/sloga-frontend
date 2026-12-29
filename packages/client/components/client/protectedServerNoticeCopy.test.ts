/**
 * Run with:
 *
 *     node --conditions=browser --test components/client/protectedServerNoticeCopy.test.ts
 *
 * The words around a Protected server. Every state, reason, cause, hold and
 * failure has its own; the ones that say "checked" belong to the green state
 * alone. `@lingui/core/macro` only runs inside the build, so a stand-in fills
 * in the values (as in `protectedCopy.test.ts`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

import type { ChannelCauseNote } from "./protectedServerNotice.ts";
import type { OwnerConfirmHold } from "./protectedServerPolicy.ts";
import {
  type ServerShieldReason,
  SERVER_SHIELD_STATES,
} from "./protectedServerShield.ts";

const MACRO_STUB = "protectedservernotice-test:lingui-macro";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@lingui/core/macro") {
      return { url: MACRO_STUB, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== MACRO_STUB) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `export const plural = (n, forms) =>
  (n === 1 ? forms.one : forms.other).replace("#", n);
export function t(first, ...values) {
  if (Array.isArray(first) && "raw" in first) {
    return first.reduce(
      (out, part, i) => out + part + (i < values.length ? String(values[i]) : ""),
      "",
    );
  }
  if (first !== null && typeof first === "object" && typeof first.message === "string") {
    return first.message;
  }
  throw new Error("unexpected t() call");
}`,
    };
  },
});

const COPY = new URL("./protectedServerNoticeCopy.ts", import.meta.url);
const copy = (await import(
  COPY.href
)) as typeof import("./protectedServerNoticeCopy.ts");
const { backupsLastCopy, serverStateCopy } =
  await import("./protectedServerCopy.ts");
const { seatNotice } = await import("./protectedServerNotice.ts");
const { noticeCopy } = await import("./protectedCopy.ts");
const SOURCE = readFileSync(COPY, "utf8");

const GREEN =
  "Every text channel you can see here is encrypted and checked by this device.";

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

/** All texts, said once each. */
function assertDistinct(texts: string[], what: string) {
  for (const s of texts) assert.ok(s.trim().length > 3, `${what}: "${s}"`);
  assert.equal(new Set(texts).size, texts.length, `${what} repeats a text`);
}

test("green says exactly the agreed sentence, and nothing else says it", () => {
  // Control: give "server_grace" the green sentence
  assert.deepEqual(copy.serverShieldWords(null), { what: GREEN, todo: null });
  assert.ok(REASONS.length >= 25);
  for (const { reason } of REASONS) {
    const { what, todo } = copy.serverShieldWords(reason);
    assert.notEqual(what, GREEN, reason);
    assert.doesNotMatch(`${what} ${todo}`, /checked by this device/, reason);
  }
});

test("every state has its own name and every reason its own words", () => {
  // Control: give "channel_not_bound" the words of "channel_not_compared"
  assertDistinct(SERVER_SHIELD_STATES.map(copy.serverShieldLabel), "states");
  assertDistinct(
    REASONS.map((r) => copy.serverShieldWords(r.reason).what),
    "reasons",
  );
});

/** Their one text, from the owner's page, says what is left to do as well. */
const SERVER_STATES = {
  server_terminated: "terminated",
  server_expired: "expired",
  server_ending: "ending",
  server_state_newer: "unknown",
} as const;

test("each state of the server has its own name and the words of its page", () => {
  // Control: `whatStillWorksCopy(ctx)` for "server_state_newer", or the name "Frozen"
  for (const [reason, state] of Object.entries(SERVER_STATES)) {
    const page = serverStateCopy(state)!;
    assert.deepEqual(copy.serverShieldWords(reason as ServerShieldReason), {
      what: page.text,
      // Its files are being deleted, and last longer in the backups
      todo: state === "terminated" ? backupsLastCopy() : null,
    });
    const shown = REASONS.find((r) => r.reason === reason)!.state;
    assert.equal(copy.serverShieldLabel(shown as never), page.title, reason);
  }
  // The same in the channel's label and its message box
  for (const [cause, state] of [
    ["server_terminated", "terminated"],
    ["server_expired", "expired"],
    ["server_unknown", "unknown"],
    ["server_ending", "ending"],
    ["server_grace", "grace"],
    ["server_frozen", "frozen"],
  ] as const) {
    const page = serverStateCopy(state)!;
    assert.equal(copy.channelStateLabel("frozen", cause), page.title, cause);
    assert.deepEqual(
      copy.channelCauseCopy(cause),
      state === "terminated" ? [page.text, backupsLastCopy()] : [page.text],
      cause,
    );
  }
});

test("a closed server says what became of its messages, and what of the backups", () => {
  // Control: leave ctx.messages, or the last argument of either function, out
  const frozen = {
    kind: "notice",
    notice: "tank_frozen",
    max: null,
    tag: "",
  } as const;
  const said = new Set<string>();
  for (const messages of [undefined, "deleting", "deleted"] as const) {
    const { text } = serverStateCopy("terminated", messages)!;
    said.add(text);
    // Its files are deleted in any case, so they are in the backups
    const backups = backupsLastCopy();
    const words = copy.serverShieldWords("server_terminated", { messages });
    assert.deepEqual(words, { what: text, todo: backups });
    assert.deepEqual(
      copy.channelCauseCopy("server_terminated", null, false, messages),
      [text, backups],
    );
    assert.equal(
      copy.channelFailureCopy(null, frozen, true, "terminated", messages),
      text,
    );
    // The one that ran out stays as it is
    const { text: expired } = serverStateCopy("expired")!;
    assert.deepEqual(
      copy.channelCauseCopy("server_expired", null, false, messages),
      [expired],
    );
    assert.deepEqual(copy.serverShieldWords("server_expired", { messages }), {
      what: expired,
      todo: null,
    });
  }
  assert.equal(said.size, 3);
});

test("it is said to end by itself only where it does", () => {
  // Control: `notYetCheckedCopy()` for "server_state_unknown"
  const itself = /ends by itself/;
  const says = (
    reason: ServerShieldReason,
    ctx: Parameters<typeof copy.serverShieldWords>[1] = {},
  ) => itself.test(copy.serverShieldWords(reason, ctx).todo ?? "");
  assert.deepEqual(
    REASONS.map((r) => r.reason).filter((r) => says(r)),
    [
      "channel_resecuring",
      "not_pinned",
      "list_checking",
      "snapshot_stale",
      "channel_loading",
      "channel_not_compared",
      "channel_not_bound",
    ],
  );
  for (const listProblem of ["missing", "failed"] as const) {
    assert.equal(says("list_checking", { listProblem }), false, listProblem);
  }
  for (const snapshotProblem of ["not_found", "malformed"] as const) {
    assert.equal(says("snapshot_stale", { snapshotProblem }), false);
  }
  assert.equal(says("snapshot_stale", { snapshotProblem: "failed" }), true);
  assert.equal(
    copy.serverShieldWords("channel_waits_owner").what,
    "Waiting for the owner to update this channel.",
  );
});

test("a refused message is never told to top something up here", () => {
  // Control: leave `state` out, or the general words of the channel
  const frozen = {
    kind: "notice",
    notice: "tank_frozen",
    max: null,
    tag: "",
  } as const;
  const said = (state?: Parameters<typeof copy.channelFailureCopy>[3]) =>
    copy.channelFailureCopy(null, frozen, true, state) ?? "";
  for (const state of [
    "frozen",
    "expired",
    "terminated",
    "ending",
    "unknown",
  ] as const) {
    assert.equal(said(state), serverStateCopy(state)!.text, state);
  }
  for (const state of [undefined, null, "active", "grace", "none"] as const) {
    assert.equal(said(state), "This server doesn't take messages right now.");
  }
  // A failed row has the notice alone
  assert.equal(
    noticeCopy("tank_frozen", null, null, null, { sharedPool: true }),
    "This server doesn't take messages right now.",
  );
  assert.equal(copy.channelFailureCopy(null, frozen, false), null);
  assert.match(noticeCopy("tank_frozen"), /top it up/);
});

test("every reason says what to do, but the empty server", () => {
  // Control: `todo: null` for "channel_loading"
  // A member can do nothing about these, and isn't told who could
  const nothing = ["server_frozen", "server_grace", "channel_grace"];
  for (const { reason } of REASONS) {
    const { todo } = copy.serverShieldWords(reason);
    if (reason === "server_terminated") assert.equal(todo, backupsLastCopy());
    else if (reason === "no_text_channel" || reason in SERVER_STATES)
      assert.equal(todo, null);
    else if (nothing.includes(reason)) assert.equal(todo, null, reason);
    else assert.ok(todo, reason);
    const owner = copy.serverShieldWords(reason, { isOwner: true });
    if (nothing.includes(reason)) assert.ok(owner.todo, reason);
  }
});

test("everything red warns against posting, or leads to the channel", () => {
  // Control: `todo: whatStillWorksCopy(ctx)` for "owner_conflict"
  for (const { reason, state } of REASONS) {
    if (state !== "unverified") continue;
    assert.match(
      copy.serverShieldWords(reason).todo ?? "",
      reason === "channel_unverified"
        ? /Open the channel/
        : /Don't post anything private here/,
      reason,
    );
  }
});

test("a problem that is known replaces the general words", () => {
  // Control: ignore `ctx.snapshotProblem`
  const words = (ctx: Parameters<typeof copy.serverShieldWords>[1]) => [
    copy.serverShieldWords("list_checking", ctx).what,
    copy.serverShieldWords("snapshot_stale", ctx).what,
  ];
  assertDistinct(
    [
      ...words({}),
      ...words({ listProblem: "failed", snapshotProblem: "failed" }),
      ...words({ listProblem: "missing", snapshotProblem: "malformed" }),
      ...words({ listProblem: "needs_servers", snapshotProblem: "not_found" }),
    ],
    "problems",
  );
  assert.equal(
    copy.serverShieldWords("no_seat").what,
    "You don't have a seat in this server's text channels yet.",
  );
  assert.notEqual(
    copy.serverShieldWords("no_seat", { someSeats: true }).what,
    copy.serverShieldWords("no_seat").what,
  );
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

test("every cause of a channel has its own first line", () => {
  // Control: null for "behind"
  const notes = Object.keys(NOTES) as ChannelCauseNote[];
  // The shield's own notice for a lost signer says more than a line here
  assert.equal(copy.channelCauseCopy("signer_lost"), null);
  // The same fact as "owner_unknown"; here it usually ends by itself
  assert.deepEqual(copy.channelCauseCopy("signer_unknown"), [
    ...copy.channelCauseCopy("owner_unknown")!,
    "This usually ends by itself.",
  ]);
  assertDistinct(
    notes
      .filter((n) => n !== "signer_lost" && n !== "signer_unknown")
      .map((n) => copy.channelCauseCopy(n)?.[0] ?? ""),
    "causes",
  );
  assert.equal(
    copy.channelCauseCopy("signer_removed")?.[0],
    "Waiting for the owner to update this channel",
  );
  assert.equal(copy.channelCheckingLabel(), "Checking");
});

const HOLDS: Record<OwnerConfirmHold, true> = {
  others_behind: true,
  not_known: true,
  removal_pending: true,
  too_early: true,
  removed: true,
};

test("every hold and every failed request has its own words", () => {
  // Control: give "removed" the words of "too_early"
  assertDistinct(
    (Object.keys(HOLDS) as OwnerConfirmHold[]).map(copy.ownerConfirmHoldCopy),
    "holds",
  );
  assertDistinct(
    (["refused", "gone", "failed"] as const).map((kind) =>
      copy.seatAskFailureCopy({ kind }),
    ),
    "requests",
  );
});

test("the message box says why in words, whatever went wrong", () => {
  // Control: answer "Checking encryption…" for "checking_failed"
  assertDistinct(
    [
      copy.plainBlockCopy("protected_server", undefined),
      copy.plainBlockCopy("checking", undefined),
      copy.plainBlockCopy("checking_failed", "failed"),
      copy.plainBlockCopy("checking_failed", "missing"),
    ],
    "message box",
  );
});

test("nobody is told that the owner can lift it, the owner sees where to look", () => {
  // Controls: ignore `ctx.isOwner`; a member's "Only the owner can change this."
  for (const reason of [
    "server_frozen",
    "server_grace",
    "channel_grace",
  ] as const) {
    const member = copy.serverShieldWords(reason);
    const owner = copy.serverShieldWords(reason, { isOwner: true });
    assert.equal(member.todo, null, reason);
    assert.doesNotMatch(member.what, /owner/, reason);
    assert.equal(owner.what, member.what, reason);
    assert.match(owner.todo ?? "", /settings > Protected server/, reason);
  }
  assert.match(copy.ownerConfirmCopy.owner(), /settings > Protected server/);
});

test("one channel's number is of seats, not of people", () => {
  // Control: "People with a seat in this channel"; given up seats count too
  assert.equal(copy.seatCopy.inChannel(6), "Seats used in this channel: 6");
});

test("the owner isn't told to wait for the owner", () => {
  // Control: drop the `ctx.isOwner` branch of "channel_waits_owner"
  const owner = copy.serverShieldWords("channel_waits_owner", {
    isOwner: true,
  });
  assert.doesNotMatch(owner.what, /the owner/);
  assert.match(owner.what, /Nobody can send messages in it/);
  assert.match(owner.todo ?? "", /settings > Protected server/);
  const member = copy.serverShieldWords("channel_waits_owner");
  assert.match(member.what, /Waiting for the owner/);
});

test("the words an app without calls or text is told", () => {
  assert.match(
    copy.callsNeedAppCopy(),
    /Windows, Linux, Android or iPhone app/,
  );
  assert.match(copy.textNeedsAppCopy(), /Windows, Linux or Android app/);
  assert.match(copy.textNeedsAppCopy(), /the Mac app and the iPhone app can't/);
});

test("what a call says about this server", () => {
  // Control: "protected server" with a small letter for remote control
  assert.equal(
    copy.voiceCopy.noRemoteControl(),
    "Remote control isn't available in a Protected server.",
  );
  assert.match(copy.voiceCopy.ended(), /always encrypted\. Press Rejoin/);
  assert.match(copy.voiceCopy.joinWaits(), /Try again in a moment\.$/);
});

test("the apps that open text channels are named, never as any computer", () => {
  // Control: write "for your computer" into a sentence
  assert.doesNotMatch(SOURCE, /your computer/);
  for (const reason of ["app_outdated", "channel_not_available"] as const) {
    assert.match(
      copy.serverShieldWords(reason).todo ?? "",
      /app for Windows, Linux or Android/,
    );
  }
});

test("a channel's state has the same name in the list and in the channel", () => {
  // Control: the state's name for a cause that is only being checked
  assert.equal(
    copy.channelStateLabel("resecuring", "snapshot_stale"),
    "Checking",
  );
  assert.equal(copy.channelStateLabel("resecuring", "behind"), "Re-securing");
  assert.equal(copy.channelStateLabel("resecuring", undefined), "Re-securing");
});

test("a stopped join says when it is tried again, where that is known", () => {
  // Control: leave the time out
  assert.equal(copy.channelCauseCopy("rejoin_stopped")?.length, 1);
  assert.equal(
    copy.channelCauseCopy("rejoin_stopped", "3:15 PM")?.[1],
    "Tries again at 3:15 PM",
  );
  assert.equal(copy.channelCauseCopy("behind", "3:15 PM")?.length, 1);
});

test("a failure says what it means in this server, and leaves the rest alone", () => {
  // Control: drop `sharedPool` from the call
  const none = { kind: "none", tag: "" } as never;
  const notice = (kind: string) =>
    ({ kind: "notice", notice: kind, tag: "", max: null }) as never;
  const client = (reason: string) => ({ source: "client", reason });
  assertDistinct(
    [
      copy.channelFailureCopy(client("server_conflict"), none, true) ?? "",
      copy.channelFailureCopy(client("server_not_known"), none, true) ?? "",
      copy.channelFailureCopy(null, notice("storage_full"), true) ?? "",
      copy.channelFailureCopy(null, notice("storage_share_full"), true) ?? "",
      copy.channelFailureCopy(null, notice("storage_full"), false) ?? "",
      copy.channelFailureCopy(null, notice("storage_share_full"), false) ?? "",
    ],
    "failures",
  );
  assert.match(
    copy.channelFailureCopy(null, notice("storage_full"), true) ?? "",
    /The file storage here is full\. All channels of this server/,
  );
  assert.match(
    copy.channelFailureCopy(null, notice("seat_cap_reached"), true) ?? "",
    /^There aren't enough free seats in this server/,
  );
  assert.equal(copy.channelFailureCopy(client("other"), none, true), null);
  assert.equal(
    copy.channelFailureCopy(
      { source: "server", reason: "server_conflict" },
      none,
      true,
    ),
    null,
  );
});

test("a channel that isn't this server's says which of the two it is", () => {
  // Control: the same words for both
  assert.equal(
    copy.shieldPanelCopy.mislabelled("plans", true),
    "\u2068plans\u2069: listed here, but belongs to another server",
  );
  assert.notEqual(
    copy.shieldPanelCopy.mislabelled("plans", true),
    copy.shieldPanelCopy.mislabelled("plans", false),
  );
});

test("where the state says there are no new seats, nobody can ask for one", () => {
  // Controls: answer null for "grace" in seatsClosed, or without a size
  const closed = (state: "grace" | "frozen" | "ending" | "active" | null) => {
    const n = seatNotice({
      pinned: true,
      ownerId: "owner",
      selfId: "me",
      snapshot: {
        mode: "protected",
        state,
        unknown_state: false,
        self_seated: false,
        channels: new Map(),
        unreadable: new Set(),
      },
      textChannelIds: ["a"],
    });
    return n.kind === "no_seat" ? n.closed : undefined;
  };
  for (const state of ["grace", "frozen", "ending"] as const) {
    const why = closed(state);
    assert.ok(why, state);
    for (const text of [
      serverStateCopy(state)!.text,
      copy.seatCopy.closed(why),
    ]) {
      assert.match(text, /no new seats/, state);
    }
  }
  assert.match(
    copy.serverShieldWords("server_grace").what,
    /no new seats/,
    "the shield's panel",
  );
  // Without a size there are none either, and the server takes no request
  assert.equal(closed(null), "stopped");
  assert.equal(
    copy.seatCopy.closed("stopped"),
    "There are no new seats in this server right now.",
  );
  assert.equal(closed("active"), null);
});

test("where nobody can ask for a seat, the reason says which it is", () => {
  // Control: the same words for "grace" and "stopped"
  const grace = copy.seatCopy.closed("grace");
  assert.notEqual(grace, copy.seatCopy.closed("stopped"));
  assert.match(grace, /grace period/);
});

test("a name can't reorder the sentence it stands in", () => {
  // Control: drop isolated() in mislabelled or unchecked
  const evil = "\u202eplans";
  assert.ok(
    copy.shieldPanelCopy
      .mislabelled(evil, false)
      .includes(`\u2068${evil}\u2069`),
  );
  assert.ok(
    copy.ownerConfirmCopy
      .unchecked(["one", evil])
      .endsWith(`: \u2068one\u2069, \u2068${evil}\u2069`),
  );
});

test("whom to ask is said once it stays, and only then", () => {
  // Control: say it always, or for every cause
  const ask = "If this stays, ask the owner.";
  const plain = copy.channelCauseCopy("signer_unknown")!;
  assert.ok(!plain.includes(ask));
  assert.deepEqual(copy.channelCauseCopy("signer_unknown", null, true), [
    ...plain,
    ask,
  ]);
  assert.deepEqual(
    copy.channelCauseCopy("behind", null, true),
    copy.channelCauseCopy("behind"),
  );
});

test("no sentence uses Protected alone, names an id or says too much", () => {
  // Control: write "this Protected is" into a sentence
  const texts = [
    ...SOURCE.matchAll(/t`((?:[^`\\]|\\.)*)`/g),
    ...SOURCE.matchAll(/message: "([^"]*)"/g),
  ].map((m) => m[1]);
  assert.ok(texts.length > 80, String(texts.length));
  for (const text of texts) {
    assert.doesNotMatch(text, /\bProtected\b(?! servers?\b)/, text);
    assert.doesNotMatch(text, /\bids?\b/i, text);
    assert.doesNotMatch(
      text,
      /\b(100|guarantee\w*|always safe|completely|nobody can ever)\b/i,
      text,
    );
    assert.doesNotMatch(text, /—/, text);
  }
});
