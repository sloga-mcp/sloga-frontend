// The steps of creating a Protected server and its channels. Run from
// packages/client:
//   node --conditions=browser --test components/client/protectedServerCreate.test.ts
//
// Each rule also runs on known-bad copies of the file.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import {
  broken,
  read,
} from "../app/interface/settings/server/protected/controls.testing.ts";
import type * as Create from "./protectedServerCreate.ts";

type M = typeof Create;
const source = read("./protectedServerCreate.ts", import.meta.url);
const bad = new Map<string, string>();
registerHooks({
  load: (url, context, next) => {
    const text = bad.get(new URL(url).search);
    return text === undefined
      ? next(url, context)
      : { format: "module-typescript", source: text, shortCircuit: true };
  },
});

let copies = 0;
function rule(
  name: string,
  check: (m: M) => void,
  controls: readonly [what: string, from: string, to: string][],
) {
  test(name, async () => check(await import("./protectedServerCreate.ts")));
  for (const [what, from, to] of controls) {
    const key = `?bad=${++copies}`;
    test(`Control: ${name}: ${what}`, async (t) => {
      // Without this a check that always fails would look like a good one
      check(await import("./protectedServerCreate.ts"));
      bad.set(key, broken(source, from, to));
      const m = (await import(`./protectedServerCreate.ts${key}`)) as M;
      let failed: unknown = null;
      try {
        check(m);
      } catch (error) {
        failed = error;
      }
      assert.ok(failed instanceof assert.AssertionError, "the check passed");
      t.diagnostic(`failed as it should: ${failed.message.split("\n")[0]}`);
    });
  }
}

const here = { app: "other", able: true, e2eeOff: false } as const;
const ok = {
  ...here,
  owner: true,
  snapshot: { state: "active", unknown_state: false },
  fresh: true,
  problem: undefined,
  max: 10,
  count: 3,
} as const;

rule(
  "text channels: only the Windows, Linux and Android apps can",
  (m) => {
    assert.equal(m.deviceBlock(here), null);
    for (const app of ["browser", "mac", "ios"] as const) {
      // Whatever the encryption says there
      assert.equal(m.deviceBlock({ ...here, app }), "needs_app", app);
      assert.equal(m.textBlock({ ...ok, app })?.kind, "needs_app", app);
      assert.equal(m.firstKind(true, app), "voice", app);
    }
    assert.equal(
      m.deviceBlock({ ...here, able: false, e2eeOff: true }),
      "needs_e2ee",
    );
    assert.equal(m.deviceBlock({ ...here, able: false }), "not_ready");
    assert.equal(m.firstKind(true, "other"), "text");
    assert.equal(m.firstKind(false, "other"), "voice");
  },
  [
    [
      "a Mac counts as one that can",
      'if (i.app !== "other") return "needs_app";',
      'if (i.app !== "other" && i.app !== "mac") return "needs_app";',
    ],
    [
      "an app that isn't ready counts as ready",
      'return i.e2eeOff ? "needs_e2ee" : "not_ready";',
      'return i.e2eeOff ? "needs_e2ee" : null;',
    ],
  ],
);

rule(
  "the choice in Create server: staff only, and only with sizes on offer",
  (m) => {
    const staff = { ...here, staff: true, offers: 2 };
    assert.equal(m.serverChoice(staff), "offered");
    assert.equal(m.serverChoice({ ...staff, staff: false }), null);
    assert.equal(m.serverChoice({ ...staff, offers: 0 }), null);
    assert.equal(m.serverChoice({ ...staff, app: "ios" }), "needs_app");
    assert.equal(m.serverChoice({ ...staff, able: false }), "not_ready");
  },
  [
    [
      "everybody sees it",
      "if (!i.staff || i.offers === 0) return null;",
      "if (i.offers === 0) return null;",
    ],
    [
      "it stands while the flag is off",
      "if (!i.staff || i.offers === 0) return null;",
      "if (!i.staff) return null;",
    ],
  ],
);

rule(
  "a text channel is blocked with its reason before the button",
  (m) => {
    assert.equal(m.textBlock(ok), null);
    assert.deepEqual(m.textBlock({ ...ok, owner: false }), {
      kind: "not_owner",
    });
    for (const state of [
      "grace",
      "frozen",
      "expired",
      "terminated",
      "ending",
    ] as const) {
      assert.deepEqual(
        m.textBlock({ ...ok, snapshot: { state, unknown_state: false } }),
        { kind: "state", state },
      );
    }
    assert.deepEqual(
      m.textBlock({ ...ok, snapshot: { state: null, unknown_state: false } }),
      { kind: "state", state: "none" },
    );
    assert.deepEqual(
      m.textBlock({ ...ok, snapshot: { state: null, unknown_state: true } }),
      { kind: "state", state: "unknown" },
    );
    assert.deepEqual(m.textBlock({ ...ok, max: null }), { kind: "off" });
    assert.deepEqual(m.textBlock({ ...ok, count: 10 }), {
      kind: "full",
      max: 10,
    });
    assert.equal(m.textBlock({ ...ok, count: 9 }), null);
  },
  [
    [
      "a state this app doesn't know counts as fine",
      'if (s.unknown_state) return "unknown";',
      "if (s.unknown_state) return null;",
    ],
    [
      "one too many is let through",
      "if (i.count >= i.max)",
      "if (i.count > i.max)",
    ],
    ["anybody can", 'if (!i.owner) return { kind: "not_owner" };', ""],
  ],
);

rule(
  "without a current answer nothing is offered, and a failed one is said",
  (m) => {
    const none = { ...ok, snapshot: undefined, fresh: false };
    assert.deepEqual(m.textBlock(none), { kind: "reading" });
    assert.deepEqual(m.textBlock({ ...none, problem: "failed" }), {
      kind: "not_read",
    });
    assert.deepEqual(m.textBlock({ ...ok, fresh: false }), {
      kind: "reading",
    });
    assert.deepEqual(
      m.textBlock({ ...ok, fresh: false, problem: "malformed" }),
      { kind: "not_read" },
    );
  },
  [
    ["an old answer is enough", "if (!i.fresh) return waits;", ""],
    [
      "a failure looks like waiting",
      'i.problem === undefined ? { kind: "reading" } : { kind: "not_read" };',
      '{ kind: "reading" };',
    ],
  ],
);

rule(
  "a voice channel: blocked where the server refuses it or calls have ended",
  (m) => {
    const at = (state: Create.BlockingState | "active") =>
      m.voiceBlock({
        snapshot: {
          state: state === "none" || state === "unknown" ? null : state,
          unknown_state: state === "unknown",
        },
        off: false,
      });
    assert.equal(at("active"), null);
    // Before a size was chosen the server takes voice channels
    assert.equal(at("none"), null);
    for (const state of [
      "grace",
      "frozen",
      "expired",
      "terminated",
      "ending",
      "unknown",
    ] as const) {
      assert.deepEqual(at(state), { kind: "state", state });
    }
    assert.equal(m.voiceBlock({ snapshot: undefined, off: false }), null);
    assert.deepEqual(m.voiceBlock({ snapshot: undefined, off: true }), {
      kind: "off",
    });
  },
  [
    [
      "one is offered in the grace period",
      'if (state !== null && state !== "none")',
      'if (state !== null && state !== "none" && state !== "grace")',
    ],
    [
      "none before the server has a size",
      'if (state !== null && state !== "none")',
      "if (state !== null)",
    ],
    [
      "switched off is not said",
      'return i.off ? { kind: "off" } : null;',
      "return null;",
    ],
  ],
);

const channel = (over: Partial<Parameters<M["newChannel"]>[0]> = {}) => ({
  name: " plans ",
  known: [],
  notFirst: false,
  seats: ["u2"],
  onlyMe: false,
  deviceCap: 4,
  devices: { kind: "devices" as const, ids: ["d1"], partly: false },
  showEarlier: true,
  ...over,
});

rule(
  "the first channel is only one when no side knows another",
  (m) => {
    const none = { channels: new Map(), unreadable: new Set<string>() };
    assert.deepEqual(
      m.knownTextChannels({ listed: [], snapshot: none, held: [] }),
      [],
    );
    const known = m.knownTextChannels({
      listed: ["c1"],
      snapshot: {
        channels: new Map([["c2", {} as never]]),
        unreadable: new Set(["c3"]),
      },
      held: ["c4", "c1"],
    });
    assert.deepEqual(known, ["c1", "c2", "c3", "c4"]);
    assert.equal(m.newChannel(channel())?.firstChannel, true);
    assert.equal(m.newChannel(channel({ known }))?.firstChannel, false);
    // The native part knew one this app doesn't show
    assert.equal(
      m.newChannel(channel({ notFirst: true }))?.firstChannel,
      false,
    );
  },
  [
    [
      "a channel the server can't read is forgotten",
      "      ...(i.snapshot?.unreadable ?? []),\n",
      "",
    ],
    ["one only native holds is forgotten", "      ...i.held,\n", ""],
    [
      "what native said is not kept",
      "firstChannel: i.known.length === 0 && !i.notFirst,",
      "firstChannel: i.known.length === 0,",
    ],
  ],
);

rule(
  "what is asked for: the name, who, and earlier messages as ticked",
  (m) => {
    assert.deepEqual(m.newChannel(channel()), {
      name: "plans",
      seats: ["u2"],
      deviceCap: 4,
      ownerDevices: ["d1"],
      history: "visible",
      firstChannel: true,
    });
    assert.equal(
      m.newChannel(channel({ showEarlier: false }))?.history,
      "hidden",
    );
    // Private: the owner alone, whoever has a seat elsewhere
    assert.deepEqual(m.newChannel(channel({ onlyMe: true }))?.seats, []);
    for (const missing of [
      { name: "  " },
      { deviceCap: null },
      { deviceCap: undefined },
      { devices: { kind: "not_loaded" as const } },
      { devices: { kind: "not_managing" as const } },
    ]) {
      assert.equal(m.newChannel(channel(missing)), null);
    }
  },
  [
    [
      "a private channel starts with everybody",
      "seats: i.onlyMe ? [] : [...i.seats],",
      "seats: [...i.seats],",
    ],
    [
      "the switch for earlier messages does nothing",
      'history: i.showEarlier ? "visible" : "hidden",',
      'history: "visible",',
    ],
  ],
);

rule(
  "the devices: this one first, then those that manage the others",
  (m) => {
    const base = {
      self: "d1",
      own: ["d1", "d2", "d3", "d4"],
      named: [
        ["d2", "d1", "gone"],
        ["d1", "d3"],
      ],
      max: 4,
      onlySelf: false,
    };
    assert.deepEqual(m.newOwnerDevices(base), {
      kind: "devices",
      ids: ["d1", "d2", "d3"],
      partly: false,
    });
    const ids = (over: Partial<typeof base>) => {
      const d = m.newOwnerDevices({ ...base, ...over });
      return d.kind === "devices" ? d.ids : d.kind;
    };
    assert.deepEqual(ids({ max: 2 }), ["d1", "d2"]);
    assert.deepEqual(ids({ onlySelf: true }), ["d1"]);
    // The first channel: this device alone, also with nothing loaded
    assert.deepEqual(m.newOwnerDevices({ ...base, named: [], own: null }), {
      kind: "devices",
      ids: ["d1"],
      partly: false,
    });
    assert.equal(m.newOwnerDevices({ ...base, own: null }).kind, "not_loaded");
    assert.equal(
      m.newOwnerDevices({ ...base, named: [["d2"], ["d3"]] }).kind,
      "not_managing",
    );
    assert.deepEqual(m.newOwnerDevices({ ...base, named: [["d2"], null] }), {
      kind: "devices",
      ids: ["d1", "d2"],
      partly: true,
    });
  },
  [
    [
      "a device that left the account is named",
      ".filter((id) => id !== self && own.includes(id))",
      ".filter((id) => id !== self)",
    ],
    [
      "a device that manages nothing goes on",
      'return { kind: "not_managing" };',
      "return only;",
    ],
    [
      "unread channels are not told",
      "partly: known.length < named.length,",
      "partly: false,",
    ],
  ],
);

rule(
  "seats from the start: on a checked list, still here, and able to view",
  (m) => {
    const members: Record<string, { canView: boolean; bot: boolean }> = {
      own: { canView: true, bot: false },
      a: { canView: true, bot: false },
      b: { canView: false, bot: false },
      d: { canView: true, bot: true },
      e: { canView: true, bot: false },
    };
    const seats = m.startingSeats({
      ownerId: "own",
      // `left` is on a list and not in the server any more
      lists: [["own", "a", "b", "left"], null, ["a", "d"]],
      member: (id) => members[id],
    });
    // `e` is a member with no seat anywhere
    assert.deepEqual(seats, ["a"]);
  },
  [
    [
      "who can't view it gets one",
      "return m !== undefined && m.canView && !m.bot;",
      "return m !== undefined && !m.bot;",
    ],
    [
      "who left gets one",
      "return m !== undefined && m.canView && !m.bot;",
      "return m === undefined || (m.canView && !m.bot);",
    ],
  ],
);

rule(
  "a creation without an answer ends with that channel's own answer",
  (m) => {
    const batch = (
      done: string[],
      out: string[],
      kind: "genesis" | "seats" = "genesis",
    ) => ({
      kind,
      done,
      leftOut: out.map((channelId) => ({
        channelId,
        why: "refused" as const,
      })),
    });
    assert.equal(m.createEnd("c1", batch(["c1"], [])), "created");
    assert.equal(m.createEnd("c1", batch([], ["c1"])), "refused");
    assert.equal(m.createEnd("c1", batch(["c0"], [])), "unknown");
    assert.equal(m.createEnd("c1", batch([], ["c0"])), "unknown");
    assert.equal(m.createEnd("c1", batch(["c1"], [], "seats")), "unknown");
    assert.equal(m.createEnd("c1", undefined), "unknown");
  },
  [
    [
      "another channel's end counts",
      "return batch.leftOut.some((l) => l.channelId === channelId)",
      "return batch.leftOut.length > 0",
    ],
    [
      "a change of seats counts",
      'if (batch?.kind !== "genesis") return "unknown";',
      'if (batch === undefined) return "unknown";',
    ],
  ],
);

rule(
  "every refusal of the owner's work and of the server is told apart",
  (m) => {
    const client = (reason: string) => ({ source: "client", reason });
    const native = (error: object) => ({ source: "native", error });
    const server = (status: number, type?: string) => ({
      source: "server",
      status,
      type,
      body: { type },
    });
    const cases: [unknown, Create.CreateFailure][] = [
      [client("not_caught_up"), "behind"],
      [client("server_not_known"), "list_not_read"],
      [client("server_conflict"), "conflict"],
      [client("not_offered"), "other"],
      [{ type: "declined" }, "cancelled"],
      [native({ type: "declined" }), "cancelled"],
      [{ type: "busy" }, "window_busy"],
      [{ type: "server_owner_mismatch", removed: true }, "device_removed"],
      [{ type: "server_owner_mismatch", removed: false }, "not_managing"],
      [{ type: "invalid_argument", field: "first_channel" }, "not_first"],
      [{ type: "invalid_argument", field: "owner_devices" }, "own_devices"],
      [{ type: "invalid_argument", field: "seats" }, "other"],
      [
        native({ type: "seat_list_invalid", reason: "too_many_seats" }),
        "too_many_people",
      ],
      [{ type: "seat_list_invalid", reason: "authority_invalid" }, "other"],
      [{ type: "server_binding_conflict" }, "conflict"],
      [{ source: "transport" }, "network"],
      [server(503), "network"],
      [server(429, "Unheard"), "network"],
      [server(403, "FeatureDisabled"), "off"],
      [server(400, "TooManyChannels"), "full"],
      [server(400, "InvalidOperation"), "refused"],
      [server(403, "NotOwner"), "not_allowed"],
      [server(400, "SeatListNamesRemovedUsers"), "people"],
      [server(400, "Unheard"), "other"],
      // The SDK throws a parsed body or its text
      [{ type: "NotPrivileged" }, "not_allowed"],
      ['{"type":"FeatureDisabled","feature":"protected_servers"}', "off"],
      ["<html>", "other"],
      [new TypeError("Failed to fetch"), "network"],
      [undefined, "other"],
      [{ type: "constructor" }, "other"],
    ];
    for (const [err, why] of cases) {
      assert.equal(m.createFailure(err), why, JSON.stringify(err));
    }
  },
  [
    [
      "more than 100 people read like a broken list",
      'e.reason === "too_many_seats"',
      'e.reason === "never"',
    ],
    [
      "not up to date has no words of its own",
      'return err.reason === "not_caught_up"',
      'return err.reason === "never"',
    ],
    [
      "a list still being read has none",
      ': err.reason === "server_not_known"',
      ': err.reason === "never"',
    ],
    [
      "a removed device reads as one never named",
      'return e.removed === true ? "device_removed" : "not_managing";',
      'return "not_managing";',
    ],
    [
      "no answer reads as a refusal",
      'return known === "other" && (status === 429 || status >= 500)',
      'return known === "other" && status === 429',
    ],
  ],
);
