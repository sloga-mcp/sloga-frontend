// The words for creating a Protected server and its channels. Run from
// packages/client:
//   node --conditions=browser --test components/client/protectedServerCreateCopy.test.ts
//
// `@lingui/core/macro` only runs in the build, so a hook puts a stand-in `t`
// there that fills in the values. Each rule also runs on known-bad copies.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import {
  broken,
  read,
} from "../app/interface/settings/server/protected/controls.testing.ts";
import type * as Copy from "./protectedServerCreateCopy.ts";

type M = typeof Copy;
const source = read("./protectedServerCreateCopy.ts", import.meta.url);
const bad = new Map<string, string>();
const MACRO = `data:text/javascript,${encodeURIComponent(
  "export const t = (s, ...v) => Array.isArray(s) ? s.reduce((o, p, i) => o + v[i - 1] + p) : s.message;" +
    'export const plural = (n, f) => (n === 1 ? f.one : f.other).replace("#", n);',
)}`;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@lingui/core/macro"
      ? { url: MACRO, shortCircuit: true }
      : next(specifier, context),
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
  test(name, async () => check(await import("./protectedServerCreateCopy.ts")));
  for (const [what, from, to] of controls) {
    const key = `?bad=${++copies}`;
    test(`Control: ${name}: ${what}`, async (t) => {
      // Without this a check that always fails would look like a good one
      check(await import("./protectedServerCreateCopy.ts"));
      bad.set(key, broken(source, from, to));
      const m = (await import(`./protectedServerCreateCopy.ts${key}`)) as M;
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

const DEVICE = ["needs_app", "needs_e2ee", "not_ready"] as const;
const STATES = [
  "none",
  "unknown",
  "grace",
  "frozen",
  "expired",
  "terminated",
  "ending",
] as const;
const client = (reason: string) => ({ source: "client", reason });
const FAILURES: Readonly<Record<string, unknown>> = {
  behind: client("not_caught_up"),
  list_not_read: client("server_not_known"),
  window_busy: { type: "busy" },
  device_removed: { type: "server_owner_mismatch", removed: true },
  not_managing: { type: "server_owner_mismatch", removed: false },
  not_first: { type: "invalid_argument", field: "first_channel" },
  own_devices: { type: "invalid_argument", field: "owner_devices" },
  conflict: { type: "server_binding_conflict" },
  off: { type: "FeatureDisabled" },
  full: { type: "TooManyChannels" },
  seats_full: { type: "SeatCapReached" },
  people: { type: "SeatListNamesRemovedUsers" },
  too_many_people: { type: "seat_list_invalid", reason: "too_many_seats" },
  changed_meanwhile: { type: "invalid_argument", field: "server_state" },
  not_allowed: { type: "NotOwner" },
  refused: { type: "InvalidOperation" },
  network: { source: "transport" },
  batch_running: client("batch_running"),
};

const blocks = (m: M): string[] => [
  ...(["not_owner", ...DEVICE, "reading", "not_read", "off"] as const).map(
    (kind) => m.channelBlockCopy({ kind }),
  ),
  ...STATES.map((state) => m.channelBlockCopy({ kind: "state", state })),
  m.channelBlockCopy({ kind: "full", max: 10 }),
];
const failures = (m: M): string[] =>
  Object.entries(FAILURES).map(([name, err]) => {
    const text = m.createFailureCopy(err);
    assert.ok(text, name);
    return text;
  });

/** Every text of the module. */
function texts(m: M): string[] {
  const out = [...blocks(m), ...failures(m), m.createRefusedCopy()];
  for (const [key, fn] of Object.entries(m.createServerCopy)) {
    if (key === "blocked") out.push(...DEVICE.map(m.createServerCopy.blocked));
    else if (key === "failed" || key === "sizeFailed") {
      for (const why of ["off", "not_allowed", "refused", "network"] as const) {
        const text = m.createServerCopy[key](why);
        if (text !== null) out.push(text);
      }
    } else out.push(...[(fn as () => string | string[])()].flat());
  }
  for (const fn of Object.values(m.createChannelCopy)) out.push(fn());
  return out;
}

rule(
  "every text is there, and none uses the bare word or a plan's code",
  (m) => {
    const all = texts(m);
    assert.ok(all.length > 90, `${all.length} texts`);
    for (const text of all) {
      assert.ok(text.trim().length > 0);
      assert.doesNotMatch(text, /undefined|NaN|\[object/, text);
      assert.doesNotMatch(text, /\bProtected\b(?! servers?\b)/, text);
      assert.doesNotMatch(text, /recognise|colour|epoch|genesis|\bMLS\b/i);
    }
  },
  [
    [
      "the bare word",
      "option: (): string => t`Protected server`,",
      "option: (): string => t`Protected`,",
    ],
  ],
);

rule(
  "every block and failure has words of its own",
  (m) => {
    for (const all of [blocks(m), failures(m)]) {
      assert.equal(new Set(all).size, all.length, all.join("\n"));
    }
    assert.equal(
      m.createFailureCopy(FAILURES.too_many_people),
      "This channel can have at most 100 people with a seat.",
    );
    assert.equal(
      m.createFailureCopy(FAILURES.changed_meanwhile),
      "Something changed in the meantime, so nothing was changed. Check it and try again.",
    );
    // Only the person's own no is passed over
    assert.equal(m.createFailureCopy({ type: "declined" }), null);
    for (const odd of [undefined, "<html>", {}, client("new_reason")]) {
      assert.ok(m.createFailureCopy(odd));
    }
  },
  [
    [
      "two failures read the same",
      "return t`This device is still reading its own list of Protected servers, so nothing was created. Wait a moment, then try again.`;",
      "return t`This device isn't up to date in this server yet, so nothing was created. Leave Sloga open for a moment, then try again.`;",
    ],
  ],
);

rule(
  "what can be waited out says to try again",
  (m) => {
    for (const name of ["behind", "list_not_read", "window_busy", "network"]) {
      assert.match(m.createFailureCopy(FAILURES[name])!, /try again/i, name);
    }
    // Still checking is never put as a failure, and names no second one
    const waiting = m.createChannelCopy.waiting();
    assert.doesNotMatch(waiting, /fail|refused|wasn't created|try again/i);
    assert.match(waiting, /after a restart.*won't be created twice/);
  },
  [
    [
      "not up to date is a dead end",
      "Leave Sloga open for a moment, then try again.",
      "Leave Sloga open.",
    ],
    [
      "still checking reads as a failure",
      "and it isn't known yet whether it was created.",
      "and it wasn't created.",
    ],
  ],
);

rule(
  "what the Sloga window shows is said as it is",
  (m) => {
    assert.match(m.createChannelCopy.peopleNote(), /check the ids in the next/);
    const again = m.createFailureCopy(FAILURES.not_first)!;
    assert.match(again, /deleted it yourself, try again\. If not, don't go on/);
    assert.doesNotMatch(again, /window/);
    assert.match(
      m.channelBlockCopy({ kind: "full", max: 1 }),
      /all 1 text channel it can have/,
    );
  },
  [
    [
      "names are to be read again instead of the ids",
      "so check the ids in the next window.",
      "so read them again in the next window.",
    ],
    [
      "the window is said to mention the other channel",
      "If you deleted it yourself, try again. If not,",
      "If you deleted it yourself, try again, and the Sloga window will mention it. If not,",
    ],
  ],
);

rule(
  "the apps that can't are named wherever text channels are offered",
  (m) => {
    const named = /Windows, Linux or Android/;
    assert.match(m.channelBlockCopy({ kind: "needs_app" }), named);
    assert.match(
      m.channelBlockCopy({ kind: "needs_app" }),
      /browser.*Mac.*iPhone/,
    );
    assert.match(m.createServerCopy.blocked("needs_app"), named);
    assert.match(m.createServerCopy.apps(), named);
  },
  [
    [
      "the Mac is left out",
      "A browser, the Mac app and the iPhone app can't open them yet.",
      "A browser and the iPhone app can't open them yet.",
    ],
  ],
);

rule(
  "before the button: what can't be undone, and what the window will ask",
  (m) => {
    assert.equal(m.createServerCopy.final(), "This can't be turned off later.");
    const missing = m.createServerCopy.missing().join("\n");
    for (const word of [
      /Forums/,
      /threads/,
      /announcement/,
      /polls/,
      /scheduled/,
      /calendar/,
      /Bots/,
      /webhooks/,
      /slash commands/,
      /Guests/,
      /public listing/,
      /AFK/,
      /captions/,
      /watch-together/,
      /remote control/,
      /Editing/,
      /reporting/,
      /another owner/,
    ]) {
      assert.match(missing, word);
    }
    const asks = m.createChannelCopy.asks();
    assert.match(asks, /once/);
    assert.match(
      asks,
      /name.*earlier messages.*devices.*everyone who can read it/,
    );
    assert.match(asks, /Nothing is created before you say yes/);
    assert.match(m.createChannelCopy.historyOff(), /backup has limited room/);
    assert.match(m.createChannelCopy.nameSeen(), /Everyone.*right away/);
  },
  [
    [
      "the devices are not mentioned",
      "whether new people see earlier messages, your devices that can manage it, and everyone who can read it.",
      "whether new people see earlier messages, and everyone who can read it.",
    ],
    [
      "guests are left out of the list",
      "t`Guests, a public listing,",
      "t`A public listing,",
    ],
  ],
);

rule(
  "closed meanwhile, one message says that it was created and what is left",
  (m) => {
    const seats = m.createdMessage(true, { others: true, oneDevice: false });
    assert.match(seats, /^Channel created\. Keep Sloga open on this device/);
    // Whether someone has a seat isn't known: the careful one of the two
    assert.equal(
      m.createdMessage(true, { others: null, oneDevice: false }),
      seats,
    );
    const alone = m.createdMessage(true, { others: false, oneDevice: true });
    assert.match(alone, /^Channel created\. Only you can read it so far\./);
    assert.match(alone, /Only this device can manage it\./);
    const loose = m.createdMessage(false, { others: true, oneDevice: false });
    assert.match(loose, /^The channel was created, but.*category.*Keep Sloga/);
    // A voice channel has nobody to wait for
    assert.equal(m.createdMessage(true), "Channel created.");
    assert.doesNotMatch(m.createdMessage(false), /Keep Sloga|read it/);
  },
  [
    [
      "nobody is told to keep Sloga open",
      "  if (text) said.push(madeNote(text.others));\n",
      "",
    ],
    [
      "one that isn't in its category sounds finished",
      "filed ? `${createChannelCopy.madeTitle()}.` : createChannelCopy.notFiled(),",
      "`${createChannelCopy.madeTitle()}.`,",
    ],
    ["not known passes for nobody", "others === false", "!others"],
  ],
);

rule(
  "a server without a size says how to go on, after a restart too",
  (m) => {
    const c = m.createServerCopy;
    assert.match(c.sizeWhy(), /no seats/);
    assert.match(c.sizeLater(), /after a restart too.*settings/);
    for (const why of ["off", "not_allowed", "refused", "network"] as const) {
      assert.match(c.sizeFailed(why), /seats/, why);
    }
    assert.match(
      m.channelBlockCopy({ kind: "state", state: "terminated" }, "deleted"),
      /messages were deleted from our servers/,
    );
    assert.match(
      m.channelBlockCopy({ kind: "state", state: "none" }),
      /no size yet.*settings/,
    );
  },
  [
    [
      "the way after a restart is not said",
      "You can also do this later, after a restart too:",
      "You can also do this later:",
    ],
  ],
);
