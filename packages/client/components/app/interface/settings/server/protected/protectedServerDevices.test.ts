// Which devices manage a Protected server, and which channels need a repair.
//   node --conditions=browser --test \
//     components/app/interface/settings/server/protected/protectedServerDevices.test.ts
import assert from "node:assert/strict";

import { load, read, rule } from "./controls.testing.ts";
import type * as Devices from "./protectedServerDevices.ts";

type M = typeof Devices;
const source = read("./protectedServerDevices.ts", import.meta.url);
const open = (text: string) => load<M>(text);

const own = [
  { deviceId: "other", name: "Laptop" },
  { deviceId: "self", name: " Desktop " },
  { deviceId: "phone", name: " " },
];
const channel = (
  channelId: string,
  devices: string[] | null,
  why: Devices.ManagedChannel["why"] = null,
): Devices.ManagedChannel => ({ channelId, devices, why });
const rowsOf = (
  m: M,
  channels = [
    channel("c1", ["self", "other", "stolen"]),
    channel("c2", ["self"]),
    channel("c3", null),
  ],
) => m.deviceRows({ self: "self", own, channels })!;

rule(
  "each device: which channels name it, and a removed one is marked",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    assert.deepEqual(
      rows.map((r) => [r.deviceId, r.name, r.removed]),
      [
        ["self", "Desktop", false],
        ["other", "Laptop", false],
        ["phone", null, false],
        ["stolen", null, true],
      ],
    );
    assert.deepEqual(rows[1].names, ["c1"]);
    // A channel that was not read is not one that leaves it out
    assert.deepEqual(rows[1].missing, ["c2"]);
    assert.deepEqual(rows[2].missing, []);
    // The account's devices are not known: nothing is called removed
    assert.equal(m.deviceRows({ self: "self", own: null, channels: [] }), null);
  },
  [
    [
      "a removed device is not marked",
      "removed: mine === undefined,",
      "removed: false,",
    ],
    [
      "an unread channel counts as one that leaves it out",
      "known.filter((c) => !names.includes(c))",
      "i.channels.filter((c) => !names.includes(c))",
    ],
    [
      "a failed device list reads as every device removed",
      "if (own === null) return null;",
      "if (own === null) return m([]);\n  function m(x: never[]) { return x; }",
    ],
  ],
);

rule(
  "one device alone is said, removed ones don't count as a second",
  source,
  open,
  (m) => {
    assert.equal(m.onlyOneManages(rowsOf(m)), false);
    assert.equal(
      m.onlyOneManages(rowsOf(m, [channel("c1", ["self", "stolen"])])),
      true,
    );
    assert.equal(m.onlyOneManages(rowsOf(m, [channel("c1", null)])), false);
  },
  [
    [
      "a removed device counts as a second one",
      "rows.filter((r) => !r.removed && r.names.length > 0).length === 1",
      "rows.filter((r) => r.names.length > 0).length === 1",
    ],
  ],
);

rule(
  "what is signed: ticked devices of the account, always this one, never a removed one",
  source,
  open,
  (m) => {
    const rows = rowsOf(m);
    assert.deepEqual([...m.devicesTicked(rows)].sort(), ["other", "self"]);
    assert.deepEqual(m.devicesToSign(rows, new Set(["phone", "stolen"]), 5), [
      "phone",
      "self",
    ]);
    assert.equal(
      m.devicesToSign(rows, new Set(["phone", "other"]), 2),
      null,
      "more than the server takes",
    );
    const elsewhere = m.deviceRows({ self: "new", own, channels: [] })!;
    assert.equal(m.devicesToSign(elsewhere, new Set(["other"]), 5), null);
    assert.equal(m.devicesMax(4), 4);
    assert.equal(m.devicesMax(12), 5);
    assert.equal(m.devicesMax(null), 5);
  },
  [
    [
      "a removed device can be signed for",
      ".filter((r) => !r.removed && (r.self || ticked.has(r.deviceId)))",
      ".filter((r) => r.self || ticked.has(r.deviceId))",
    ],
    [
      "a removed device is ticked beforehand",
      ".filter((r) => !r.removed && (r.self || r.names.length > 0))",
      ".filter((r) => r.self || r.names.length > 0)",
    ],
    [
      "too many are cut off silently",
      "return ids.length > max ? null : ids;",
      "return ids.slice(0, max);",
    ],
  ],
);

rule(
  "repair and restore are kept apart",
  source,
  open,
  (m) => {
    assert.deepEqual(
      m.channelsToMend([
        channel("a", null, "needs_repair"),
        channel("b", null, "needs_recovery"),
        channel("c", null, "recovery_pending"),
        channel("d", null, "not_bound"),
        channel("e", null),
      ]),
      { repair: ["a"], recover: ["b", "c"] },
    );
    // Native refused the repair here: "Repair" is not offered once more
    assert.equal(
      m.channelWhy("needs_repair", "needs_recovery"),
      "needs_recovery",
    );
    // Restored since: what the last change said is over
    assert.equal(m.channelWhy(null, "needs_recovery"), null);
    assert.equal(m.channelWhy("needs_repair", undefined), "needs_repair");
  },
  [
    [
      "a channel that can't be repaired offers it again",
      'return now === "needs_repair" && last === "needs_recovery" ? last : now;',
      "return now;",
    ],
    [
      "an old refusal outlives the restore",
      'return now === "needs_repair" && last === "needs_recovery" ? last : now;',
      'return last === "needs_recovery" ? last : now;',
    ],
  ],
);

rule(
  "everyone who can read is reviewed, and an unticked one goes everywhere",
  source,
  open,
  (m) => {
    const readers = m.readersOf(
      [
        { channelId: "c1", checked: ["owner", "ann", "eve"] },
        { channelId: "c2", checked: ["owner", "eve"] },
        { channelId: "c3", checked: null },
      ],
      "owner",
    );
    assert.deepEqual(readers, [
      { userId: "ann", channelIds: ["c1"] },
      { userId: "eve", channelIds: ["c1", "c2"] },
    ]);
    assert.deepEqual(m.readersRemoved(readers, new Set(["eve"])), [
      { channelId: "c1", userIds: ["eve"] },
      { channelId: "c2", userIds: ["eve"] },
    ]);
    assert.deepEqual(m.readersRemoved(readers, new Set()), []);
  },
  [
    [
      "the owner can be unticked",
      "      if (userId === ownerId) continue;\n",
      "",
    ],
    [
      "an unticked person stays in the second channel",
      "for (const id of channelIds) out.set(",
      "for (const id of channelIds.slice(0, 1)) out.set(",
    ],
  ],
);

rule(
  "the review names the channels it could not read, and stays open until all took it",
  source,
  open,
  (m) => {
    assert.deepEqual(
      m.readersUnread([
        { channelId: "c1", checked: ["ann"] },
        { channelId: "c2", checked: null },
        { channelId: "c3", checked: [] },
      ]),
      ["c2"],
    );
    assert.equal(m.reviewOver(null), false);
    assert.equal(m.reviewOver([]), true);
    assert.equal(m.reviewOver([{ why: "not_approved" }]), false);
    // This review can't help those: they have a part of their own
    assert.equal(m.reviewOver([{ why: "needs_recovery" }]), true);
    assert.equal(
      m.reviewOver([{ why: "needs_recovery" }, { why: "busy" }]),
      false,
    );
  },
  [
    [
      "an unread channel passes for an empty one",
      "channels.filter((c) => c.checked === null)",
      "channels.filter((c) => c.checked?.length === 0)",
    ],
    [
      "a failure closes the review",
      "leftOut !== null &&",
      "leftOut === null ||",
    ],
    ["one channel's yes closes it", "leftOut.every(", "leftOut.some("],
  ],
);

rule(
  "an unknown device: offered as the logic says, a removed one never",
  source,
  open,
  (m) => {
    assert.equal(m.acceptOffer(null), null);
    assert.equal(m.acceptOffer({ hold: "removed", unchecked: ["c1"] }), null);
    assert.deepEqual(m.acceptOffer({ hold: null, unchecked: ["c1"] }), {
      hold: null,
      unchecked: ["c1"],
    });
    assert.deepEqual(m.acceptOffer({ hold: "too_early", unchecked: [] }), {
      hold: "too_early",
      unchecked: [],
    });
  },
  [
    [
      "a removed device can be accepted",
      'if (state === null || state.hold === "removed") return null;',
      "if (state === null) return null;",
    ],
    ["a hold is forgotten", "hold: state.hold,", "hold: null,"],
    [
      "channels nobody compared are not named",
      "unchecked: [...state.unchecked]",
      "unchecked: []",
    ],
  ],
);
