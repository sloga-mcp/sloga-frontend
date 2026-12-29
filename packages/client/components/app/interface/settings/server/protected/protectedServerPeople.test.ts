// Who the owner's list shows and what the ticks come to. Run from
// packages/client:
//   node --conditions=browser --test \
//     components/app/interface/settings/server/protected/protectedServerPeople.test.ts
import assert from "node:assert/strict";

import { load, read, rule } from "./controls.testing.ts";
import type * as People from "./protectedServerPeople.ts";

type M = typeof People;
const source = read("./protectedServerPeople.ts", import.meta.url);
const open = (text: string) => load<M>(text);

const NOW = Date.parse("2026-12-28T12:00:00Z");
const member = (userId: string, more: Partial<People.ServerPerson> = {}) => ({
  userId,
  bot: false,
  staff: false,
  canView: ["c1", "c2"],
  ...more,
});
const rowsOf = (
  m: M,
  i: Partial<Parameters<M["peopleRows"]>[0]> = {},
): People.PersonRow[] =>
  m.peopleRows({
    ownerId: "owner",
    channels: [
      { channelId: "c1", checked: ["owner", "ann", "gone"] },
      { channelId: "c2", checked: null },
    ],
    server: {
      slots: [
        { user_id: "owner", channels: ["c1", "c2"] },
        { user_id: "ann", channels: ["c1", "c2"] },
        { user_id: "eve", channels: ["c1"] },
        {
          user_id: "old",
          channels: [],
          cooldown_until: "2026-12-30T00:00:00Z",
        },
      ],
      requests: [
        { user_id: "late", at: "2026-12-28T11:00:00Z" },
        { user_id: "early", at: "2026-12-28T09:00:00Z" },
      ],
    },
    members: [
      member("zoe"),
      member("ann"),
      member("eve"),
      member("old"),
      member("late"),
      member("early"),
      member("bot", { bot: true }),
      member("staff", { staff: true }),
      member("half", { canView: ["c1"] }),
      member("owner"),
    ],
    nameOf: (id) => id,
    nowMs: NOW,
    ...i,
  });
const row = (rows: People.PersonRow[], id: string) => {
  const found = rows.find((r) => r.userId === id);
  assert.ok(found, `${id} is listed`);
  return found;
};
const seat = (r: People.PersonRow, id: string) =>
  r.seats.find((s) => s.channelId === id)!;

rule(
  "everybody once: owner, who waits (longest first), who has a seat, the rest",
  source,
  open,
  (m) => {
    assert.deepEqual(
      rowsOf(m).map((r) => r.userId),
      [
        "owner",
        "early",
        "late",
        "ann",
        "eve",
        "gone",
        "bot",
        "half",
        "old",
        "staff",
        "zoe",
      ],
    );
  },
  [
    [
      "people on a checked list only are dropped",
      "    ...i.channels.flatMap((c) => c.checked ?? []),\n",
      "",
    ],
    [
      "who waits is not in front",
      '["owner", "asked", "seated", "other"]',
      '["owner", "seated", "asked", "other"]',
    ],
    [
      "the newest request first",
      '(a.askedAt ?? "").localeCompare(b.askedAt ?? "")',
      '(b.askedAt ?? "").localeCompare(a.askedAt ?? "")',
    ],
  ],
);

rule(
  "the checked list and the server's word are kept apart",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    assert.equal(seat(row(rows, "ann"), "c1").standing, "seated");
    assert.equal(seat(row(rows, "ann"), "c2").standing, "not_checked");
    assert.equal(seat(row(rows, "eve"), "c1").standing, "server_only");
    assert.equal(seat(row(rows, "eve"), "c1").held, false);
    assert.equal(seat(row(rows, "gone"), "c1").standing, "leaving");
    assert.equal(seat(row(rows, "zoe"), "c2").standing, "none");
    // No answer of the server is not "no seat"
    const quiet = rowsOf(m, { server: null });
    assert.equal(seat(row(quiet, "ann"), "c1").standing, "seated");
  },
  [
    [
      "the server's word alone reads as a seat",
      'return server === true ? "server_only" : "none";',
      'return server === true ? "seated" : "none";',
    ],
    [
      "an unchecked list reads as checked",
      'return server === true ? "not_checked" : "none";',
      'return server === true ? "seated" : "none";',
    ],
    [
      "no answer reads as a freed seat",
      'return server === false ? "leaving" : "seated";',
      'return server !== true ? "leaving" : "seated";',
    ],
  ],
);

rule(
  "a seat can always be taken away, and given only where they can have one",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    const none: People.SeatDraft = new Map();
    const can = (id: string, channel: string, paused = false) =>
      m.seatTickable(none, id, seat(row(rows, id), channel), paused);
    assert.equal(can("owner", "c1"), false);
    assert.equal(can("zoe", "c1"), true);
    assert.equal(can("bot", "c1"), false);
    assert.equal(can("staff", "c1"), false);
    assert.equal(can("half", "c1"), true);
    assert.equal(can("half", "c2"), false);
    assert.equal(can("zoe", "c1", true), false, "no new people in this state");
    assert.equal(can("ann", "c1", true), true, "taking away still works");
    // One pressed by accident can be taken back in that state too
    const off = m.withTicks(none, row(rows, "ann"), ["c1"], false, true);
    assert.equal(
      m.seatTickable(off, "ann", seat(row(rows, "ann"), "c1"), true),
      true,
    );
  },
  [
    [
      "the owner can take themselves off",
      '  if (seat.block === "owner") return false;\n',
      "",
    ],
    [
      "seats are given in a paused state",
      "return seat.block === null && !addsPaused;",
      "return seat.block === null;",
    ],
    [
      "bots, staff and people without access get one",
      "return seat.block === null && !addsPaused;",
      "return !addsPaused;",
    ],
  ],
);

rule(
  "the ticks are one piece of work, per channel, only what differs",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    let draft: People.SeatDraft = new Map();
    draft = m.withTicks(draft, row(rows, "early"), ["c1", "c2"], true, false);
    draft = m.withTicks(draft, row(rows, "half"), ["c1", "c2"], true, false);
    draft = m.withTicks(draft, row(rows, "ann"), ["c1"], false, false);
    draft = m.withTicks(draft, row(rows, "old"), ["c1"], true, false);
    const server = {
      slots: [
        { user_id: "ann", channels: ["c1"] },
        { user_id: "old", channels: [] },
      ],
      requests: [],
    };
    const plan = m.seatPlan(rows, draft, server);
    assert.deepEqual(plan, {
      changes: [
        { channelId: "c1", add: ["early", "half", "old"], remove: ["ann"] },
        { channelId: "c2", add: ["early"], remove: [] },
      ],
      adds: 3,
      removes: 1,
      newPeople: ["early", "half"],
    });
    // Ticked and unticked again: nothing left to approve
    const back = m.withTicks(
      m.withTicks(new Map(), row(rows, "zoe"), ["c1"], true, false),
      row(rows, "zoe"),
      ["c1"],
      false,
      false,
    );
    assert.equal(back.size, 0);
    // Given meanwhile: the tick says what is so already
    const seated = rowsOf(m, {
      channels: [{ channelId: "c1", checked: ["owner", "zoe"] }],
      server: { slots: [{ user_id: "zoe", channels: ["c1"] }], requests: [] },
    });
    const late = new Map([["zoe", new Map([["c1", true]])]]);
    assert.deepEqual(m.seatPlan(seated, late, server).changes, []);
  },
  [
    [
      "an unchanged tick is sent as a change",
      "if (on === seat.held) continue;",
      "if (on === seat.held && !draft.has(row.userId)) continue;",
    ],
    [
      "a cooling seat counts as a new one",
      "      !slots.has(row.userId) &&\n",
      "",
    ],
    [
      "a removal is not counted, so no reason is asked for",
      "if (removed) plan.removes++;",
      "",
    ],
    [
      "someone is counted once for each channel",
      "        part.add.push(row.userId);\n",
      "        part.add.push(row.userId);\n        if (added) plan.adds++;\n",
    ],
  ],
);

rule(
  "seats missing are told before the button, and unknown numbers block nothing",
  source,
  open,
  (m) => {
    const plan = { newPeople: ["a", "b", "c"] };
    const of = (slot_cap: number | null, slots_used: number | null) =>
      m.seatsMissing(plan, { slot_cap, slots_used });
    assert.equal(of(10, 9), 2);
    assert.equal(of(10, 7), 0);
    assert.equal(of(5, 9), 3, "over the size already");
    assert.equal(of(null, 3), 0);
    assert.equal(m.seatsMissing(plan, undefined), 0);
  },
  [
    [
      "more used than offered makes room",
      "plan.newPeople.length - Math.max(0, free)",
      "plan.newPeople.length + free",
    ],
  ],
);

rule(
  "someone removed from the server: every channel they are in is named",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    assert.deepEqual(m.seatsLost(row(rows, "ann")), ["c1", "c2"]);
    assert.deepEqual(m.seatsLost(row(rows, "eve")), ["c1"]);
    assert.deepEqual(m.seatsLost(row(rows, "zoe")), []);
  },
  [
    [
      "a channel only the server names is left out",
      '.filter((s) => s.standing !== "none").map((s) => s.channelId);',
      ".filter((s) => s.held).map((s) => s.channelId);",
    ],
  ],
);

rule(
  "who is out and still on a list is named, whatever was pressed before",
  source,
  open,
  (m) => {
    const owed = {
      channels: [
        { channelId: "c1", userIds: ["gone"], byDialog: ["odd"] },
        { channelId: "c2", userIds: ["gone"], byDialog: [] },
      ],
      unread: ["c3"],
    };
    const gone = { userId: "gone", channelIds: ["c1", "c2"] };
    const odd = { userId: "odd", channelIds: ["c1"] };
    const on = (list: string[] | null) => () => list;
    // Nothing was pressed on this page
    assert.deepEqual(m.owedPeople(owed, [], on([])), {
      released: [gone],
      asks: [odd],
    });
    // The logic has no word yet: what was removed here is named meanwhile,
    // not as someone whose seat the servers say has ended
    const none = { channels: [], unread: [] };
    const last = { userId: "ann", channelIds: ["c1"] };
    for (const list of [["ann"], null]) {
      const { released, asks } = m.owedPeople(none, [last], on(list));
      assert.deepEqual([released, asks], [[], [last]]);
    }
    // Two removals after each other: neither pushes the other out
    const bob = { userId: "bob", channelIds: ["c2"] };
    assert.deepEqual(m.owedPeople(none, [last, bob], on(["ann", "bob"])).asks, [
      last,
      bob,
    ]);
    // Once it has, they are not asked about twice
    const both = m.owedPeople(owed, [gone], on(["gone"]));
    assert.deepEqual([both.released, both.asks], [[gone], [odd]]);
    // Off the list: nothing is owed any more
    assert.deepEqual(m.owedPeople(none, [last], on(["owner"])).asks, []);
  },
  [
    [
      "it is only known until the page closes",
      "for (const id of userIds) put(released, id, channelId);",
      "",
    ],
    [
      "who needs a yes is left to the retry",
      "for (const id of byDialog) put(asks, id, channelId);",
      "for (const id of byDialog) put(released, id, channelId);",
    ],
    [
      "the last one removed is said to have no seat any more",
      "put(asks, userId, channelId);",
      "put(released, userId, channelId);",
    ],
    [
      "someone is named twice",
      "if (released.get(userId)?.has(channelId)) continue;",
      "",
    ],
    [
      "an unread channel counts as nobody",
      "checked(channelId)?.includes(userId) ?? true",
      "checked(channelId)?.includes(userId) ?? false",
    ],
  ],
);

rule(
  "a round closes only what it was asked about, for the person it was for",
  source,
  open,
  (m) => {
    const ann = { userId: "ann", channelIds: ["c1", "c2", "c3"] };
    const bob = { userId: "bob", channelIds: ["c1"] };
    assert.deepEqual(m.afterRound([ann, bob], ["c1", "c2"], ["c2"]), [
      { userId: "ann", channelIds: ["c2", "c3"] },
    ]);
    assert.deepEqual(m.afterRound([ann, bob], ["c1"], [], "ann"), [
      { userId: "ann", channelIds: ["c2", "c3"] },
      bob,
    ]);
  },
  [
    [
      "a channel nobody asked about counts as done",
      "const done = new Set(asked.filter((id) => !left.includes(id)));",
      'const done = new Set(["c1", "c2", "c3"].filter((id) => !left.includes(id)));',
    ],
    [
      "someone else is closed with it",
      "userId === undefined || o.userId === userId",
      "true",
    ],
  ],
);

rule(
  "who still stands on a list is read from the lists held here",
  source,
  open,
  (m) => {
    const lists: Record<string, string[] | null> = {
      c1: ["owner"],
      c2: ["ann"],
      c3: null,
      c4: null,
    };
    assert.deepEqual(
      m.stillNaming(
        "ann",
        ["c1", "c3"],
        ["c1", "c2", "c3", "c4"],
        (id) => lists[id],
      ),
      ["c2", "c3"],
    );
  },
  [
    [
      "a list that can't be read counts as done",
      "checked(id)?.includes(userId) ?? lost.includes(id),",
      "checked(id)?.includes(userId) ?? false,",
    ],
    [
      "only the channels of the removal are looked at",
      "[...new Set([...channelIds, ...lost])]",
      "[...lost]",
    ],
  ],
);

rule(
  "taking off who has no seat is part of the plan, and only whom it was pressed for",
  source,
  open,
  (m) => {
    const plan: People.SeatPlan = {
      changes: [{ channelId: "c1", add: ["back"], remove: ["bob"] }],
      adds: 1,
      removes: 1,
      newPeople: [],
    };
    const people = [
      { userId: "odd", channelIds: ["c1", "c2"] },
      { userId: "back", channelIds: ["c1"] },
    ];
    const next = m.planTakingOff(plan, people);
    assert.deepEqual(next.changes, [
      { channelId: "c1", add: ["back"], remove: ["bob", "odd"] },
      { channelId: "c2", add: [], remove: ["odd"] },
    ]);
    assert.equal(next.removes, 2, "each once; so a reason is asked for");
    assert.deepEqual(plan.changes[0].remove, ["bob"]);
    assert.deepEqual(
      m.stillOwed(people, [
        { userId: "odd", channelIds: ["c2", "c3"] },
        { userId: "late", channelIds: ["c1"] },
      ]),
      [{ userId: "odd", channelIds: ["c2"] }],
    );
  },
  [
    [
      "no reason is asked for",
      "return { ...plan, changes, removes };",
      "return { ...plan, changes };",
    ],
    [
      "someone given a seat is taken off at once",
      "part.add.includes(userId) || part.remove.includes(userId)",
      "part.remove.includes(userId)",
    ],
    [
      "whoever came later goes too",
      "channelIds.filter((c) => open.includes(c))",
      "[...open]",
    ],
  ],
);

rule(
  "ticks stay for every channel that did not take the change",
  source,
  open,
  (m) => {
    const draft: People.SeatDraft = new Map([
      [
        "zoe",
        new Map([
          ["c1", true],
          ["c2", true],
        ]),
      ],
      ["ann", new Map([["c1", false]])],
    ]);
    assert.equal(m.draftAfter(draft, null), draft);
    assert.equal(m.draftAfter(draft, []).size, 0);
    assert.deepEqual(
      m.draftAfter(draft, [{ channelId: "c2" }]),
      new Map([["zoe", new Map([["c2", true]])]]),
    );
  },
  [
    [
      "a failure drops every tick",
      "if (leftOut === null) return draft;",
      "if (leftOut === null) return new Map();",
    ],
    [
      "a channel left out loses its ticks",
      "open.has(channelId)",
      "!open.has(channelId)",
    ],
  ],
);

rule(
  "a long list cuts only the other members, and says so",
  source,
  open,
  (m) => {
    const many = Array.from({ length: 150 }, (_, i) => member(`m${i}`));
    const rows = rowsOf(m, { members: [...many, member("ann")] });
    const all = m.shownPeople(rows, () => true);
    assert.equal(all.cut, true);
    for (const id of ["owner", "early", "late", "ann", "eve", "gone"]) {
      row(all.rows, id);
    }
    assert.equal(
      all.rows.filter((r) => r.group === "other").length,
      m.OTHER_ROWS_MAX,
    );
    assert.equal(m.shownPeople(rows, (id) => id === "m140").rows.length, 1);
  },
  [
    [
      "the cut is not said",
      "cut: others.length > OTHER_ROWS_MAX,",
      "cut: false,",
    ],
  ],
);

rule(
  "an account that can't have a seat has no boxes, except to take one away",
  source,
  open,
  (m) => {
    const rows = rowsOf(m, {
      channels: [
        { channelId: "c1", checked: ["owner", "bot"] },
        { channelId: "c2", checked: ["owner"] },
      ],
      server: null,
    });
    assert.equal(m.neverSeated(row(rows, "bot")), "bot");
    assert.equal(m.neverSeated(row(rows, "staff")), "staff");
    for (const id of ["owner", "zoe", "half", "ann"]) {
      assert.equal(m.neverSeated(row(rows, id)), null, id);
    }
    const boxes = (id: string) =>
      m.seatsToTick(row(rows, id)).map((s) => s.channelId);
    assert.deepEqual(boxes("bot"), ["c1"]);
    assert.deepEqual(boxes("staff"), []);
    // A channel they can't view is still named, with what to do
    assert.deepEqual(boxes("half"), ["c1", "c2"]);
  },
  [
    [
      "a seat it has can't be taken away",
      ": row.seats.filter((s) => s.held);",
      ": [];",
    ],
    [
      "boxes that never take a tick are drawn",
      ": row.seats.filter((s) => s.held);",
      ": row.seats;",
    ],
  ],
);

rule(
  "the changes name everybody once, and both ways where it is both",
  source,
  open,
  (m) => {
    const changes = [
      { channelId: "c1", add: ["zoe", "late"], remove: ["ann"] },
      { channelId: "c2", add: ["zoe", "ann"], remove: [] },
    ];
    assert.deepEqual(m.changedPeople({ changes }), {
      added: ["zoe", "late", "ann"],
      removed: ["ann"],
    });
  },
  [
    [
      "someone is named once for every channel",
      "added: [...new Set(plan.changes.flatMap((c) => c.add))],",
      "added: plan.changes.flatMap((c) => c.add),",
    ],
  ],
);

rule(
  "the work names every channel, and stays while something is on its way",
  source,
  open,
  (m) => {
    const p = {
      serverId: "s",
      kind: "seats" as const,
      done: ["a", "b", "c"],
      waiting: ["d"],
      leftOut: [
        { channelId: "e", why: "busy" as const },
        { channelId: "f", why: "incomplete" as const, userIds: ["ann"] },
      ],
      total: 8,
    };
    const v = m.workView(p)!;
    assert.deepEqual([v.done, v.total], [3, 8]);
    assert.deepEqual(v.waiting, ["d"]);
    assert.deepEqual(v.leftOut, p.leftOut);
    assert.deepEqual([v.retry, v.hide], [true, false]);
    const over = m.workView({ ...p, waiting: [] })!;
    assert.deepEqual([over.retry, over.hide], [false, true]);
    assert.equal(m.workView(undefined), null);
  },
  [
    [
      "it can be hidden while a list is on its way",
      "hide: p.waiting.length === 0,",
      "hide: true,",
    ],
    [
      "a channel left out is not named",
      "leftOut: p.leftOut.filter((l) => !said.includes(l.channelId)),",
      "leftOut: p.leftOut.slice(1),",
    ],
  ],
);

rule(
  "one line for all channels that got no yes, one each where it differs",
  source,
  open,
  (m) => {
    const no = (channelId: string) => ({
      channelId,
      why: "not_approved" as const,
    });
    const view = (leftOut: object[], total: number, done: string[] = []) =>
      m.workView({
        serverId: "s",
        kind: "seats",
        done,
        waiting: [],
        leftOut,
        total,
      } as never)!;
    const names = (v: { leftOut: readonly { channelId: string }[] }) =>
      v.leftOut.map((l) => l.channelId);

    const all = view([no("a"), no("b"), no("c")], 3);
    assert.deepEqual(all.declined, { channelIds: ["a", "b", "c"], all: true });
    assert.deepEqual(names(all), []);
    assert.equal(view([no("a")], 1).declined?.all, true);

    // Another outcome beside it: each channel is still named once
    const busy = { channelId: "x", why: "busy" as const };
    const mixed = view([no("a"), busy, no("b")], 3);
    assert.deepEqual(mixed.declined, { channelIds: ["a", "b"], all: false });
    assert.deepEqual(names(mixed), ["x"]);
    const partly = view([no("b"), no("c")], 3, ["a"]);
    assert.equal(partly.declined?.all, false);
    const one = view([no("a"), busy], 2);
    assert.equal(one.declined, null);
    assert.deepEqual(names(one), ["a", "x"]);

    // Someone who can still read it is never left unsaid
    const still = { ...no("a"), stillReading: ["ann"] };
    const kept = view([still, no("b"), no("c")], 3);
    assert.deepEqual(names(kept), ["a"]);
    assert.deepEqual(kept.declined, { channelIds: ["b", "c"], all: false });

    // Where nobody said no, that isn't said either
    const not = (channelId: string) => ({ channelId, why: "not_made" });
    const ended = view([not("a"), not("b")], 2);
    assert.equal(ended.declined, null);
    assert.deepEqual(ended.notMade, { channelIds: ["a", "b"], all: true });
    assert.deepEqual(names(ended), []);
    const both = view([not("a"), not("b"), no("c")], 3);
    assert.deepEqual(both.notMade, { channelIds: ["a", "b"], all: false });
    assert.deepEqual([both.declined, names(both)], [null, ["c"]]);
  },
  [
    [
      "nothing was changed is said although a channel is done",
      "const all = plain.length === p.total;",
      "const all = plain.length === p.leftOut.length;",
    ],
    [
      "someone who can still read a channel isn't named",
      " && !l.stillReading?.length",
      "",
    ],
    [
      "a channel is missing from both",
      "return all || plain.length > 1\n",
      "return all || plain.length > 0\n",
    ],
    [
      "a change nobody said no to reads as declined",
      'together("not_made")',
      'together("not_approved")',
    ],
  ],
);

rule(
  "Continue never leads to the button that drops the changes",
  source,
  open,
  (m) => {
    const to = (missing: number, locked: boolean, removes: number) =>
      m.approvalFocus({ missing, locked, removes });
    // What is in the way comes first, also before the reason
    for (const locked of [false, true]) {
      for (const removes of [0, 2]) {
        assert.equal(to(1, locked, removes), "warning");
      }
    }
    assert.equal(to(0, true, 0), "box");
    assert.equal(to(0, true, 2), "box");
    assert.equal(to(0, false, 2), "reason");
    assert.equal(to(0, false, 0), "approve");
  },
  [
    [
      "too few seats, and it goes to a button that can't be pressed",
      'if (at.missing > 0) return "warning";',
      "",
    ],
    ["the page is busy, and the same", 'if (at.locked) return "box";', ""],
  ],
);

rule(
  "the result takes the focus from nobody who went on elsewhere",
  source,
  open,
  (m) => {
    const [body, button, field] = [{}, {}, {}] as Element[];
    assert.equal(m.mayTakeFocus(null, button, body), true);
    assert.equal(m.mayTakeFocus(body, button, body), true);
    assert.equal(m.mayTakeFocus(button, button, body), true);
    assert.equal(m.mayTakeFocus(field, button, body), false);
    assert.equal(m.mayTakeFocus(field, null, body), false);
  },
  [
    [
      "it takes it from anyone",
      "return now === null || now === body || now === startedBy;",
      "return true;",
    ],
    [
      "a button that stays keeps it, and the result is not seen",
      " || now === startedBy;",
      ";",
    ],
  ],
);
