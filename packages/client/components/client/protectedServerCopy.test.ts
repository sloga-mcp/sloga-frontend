// The words of Protected servers. Run from packages/client:
//   node --conditions=browser --test components/client/protectedServerCopy.test.ts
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
import type * as Copy from "./protectedServerCopy.ts";
import {
  PROTECTED_SERVER_GRANT_STATES,
  PROTECTED_SERVER_MESSAGES,
  SERVER_LEFT_OUT_REASONS,
} from "./protectedServerTypes.ts";

type M = typeof Copy;
const source = read("./protectedServerCopy.ts", import.meta.url);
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
  test(name, async () => check(await import("./protectedServerCopy.ts")));
  for (const [what, from, to] of controls) {
    const key = `?bad=${++copies}`;
    test(`Control: ${name}: ${what}`, async (t) => {
      // Without this a check that always fails would look like a good one
      check(await import("./protectedServerCopy.ts"));
      bad.set(key, broken(source, from, to));
      const m = (await import(`./protectedServerCopy.ts${key}`)) as M;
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

/** Every text of the module, called with plain values. */
function texts(m: M): string[] {
  const out: string[] = [
    m.serverStaffOwnerCopy(),
    m.ownerStaffLine("not_told") ?? "",
    m.backupsLastCopy(),
    m.phoneCantRestoreCopy(),
  ];
  const f = m.serverFactsCopy;
  out.push(f.title(), f.intro(), f.cantReadTitle(), f.canSeeTitle());
  out.push(f.limitsTitle());
  out.push(...[...f.cantRead(), ...f.limits()].map((l) => l.text));
  for (const g of f.canSee()) out.push(g.title, ...g.lines.map((l) => l.text));
  for (const s of [...PROTECTED_SERVER_GRANT_STATES, "none", "unknown"]) {
    const state = m.serverStateCopy(s as Copy.ServerStateKey);
    if (state) out.push(state.title, state.text);
  }
  for (const messages of PROTECTED_SERVER_MESSAGES) {
    out.push(m.serverStateCopy("terminated", messages)?.text ?? "");
  }
  out.push(...SERVER_LEFT_OUT_REASONS.map((r) => m.leftOutCopy(r)));
  for (const why of SERVER_LEFT_OUT_REASONS) {
    const left = { channelId: "c", why, userIds: ["a"], stillReading: ["b"] };
    out.push(...m.leftOutLines(left).map((l) => l.note));
  }
  for (const kind of ["seats", "authority", "genesis"] as const) {
    out.push(m.batchCopy.title(kind));
  }
  const pages = [
    m.batchCopy,
    m.serverPageCopy,
    m.peopleCopy,
    m.devicesCopy,
    m.sizeCopy,
    m.deleteCopy,
    m.leaveCopy,
  ];
  for (const page of pages) {
    for (const [key, fn] of Object.entries(page)) {
      if (page === m.batchCopy && key === "title") continue;
      if (fn === m.peopleCopy.names) {
        out.push(m.peopleCopy.names(["A", "B", "C", "D", "E", "F"]));
        continue;
      }
      out.push((fn as (...a: unknown[]) => string)(2, 5));
    }
  }
  return out;
}

rule(
  "every text is there, and none uses the bare word or a plan's code",
  (m) => {
    const all = texts(m);
    assert.ok(all.length > 150, `${all.length} texts`);
    for (const text of all) {
      assert.ok(text.trim().length > 0);
      assert.doesNotMatch(text, /undefined|NaN|\[object/);
      // "protected" is always "Protected server", "protected channel" or
      // what an app knows or treats something as
      assert.doesNotMatch(text, /\bProtected\b(?! servers?\b)/, text);
      assert.doesNotMatch(text, /recognise|colour|unsent|epoch|\bMLS\b/i, text);
      // The buttons say "Select" and "Unselect"
      assert.doesNotMatch(text, /\buncheck\b/i, text);
    }
  },
  [
    [
      "the bare word",
      "title: (): string => t`Protected server`,",
      "title: (): string => t`Protected`,",
    ],
    [
      "another word for the same boxes",
      "t`Unselect every device you",
      "t`Uncheck every device you",
    ],
  ],
);

rule(
  "the staff line: a statement only on the server's word, and a failure is said",
  (m) => {
    /** What stands on the page for this answer and this failure. */
    const line = (
      answer: { owner_staff?: boolean } | undefined,
      problem?: string,
    ) =>
      m.ownerStaffLine(
        m.ownerStaffOf(
          {
            snapshotOf: (id: string) => (id === "S" ? answer : undefined),
            problemOf: (id: string) => (id === "S" ? problem : undefined),
          } as never,
          "S",
        ),
      );
    const staff =
      "This server's owner works at Sloga. Like any owner, they can read its messages and join its calls. Other Sloga staff accounts can't.";
    const unknown =
      "Sloga couldn't check whether this server's owner works at Sloga.";
    // The owner is told none of it about themselves
    for (const answer of [{ owner_staff: true }, {}]) {
      const reader = { snapshotOf: () => answer, problemOf: () => undefined };
      const own = m.ownerStaffOf(reader as never, "S", true);
      assert.equal(m.ownerStaffLine(own), null);
    }
    // Not asked yet, or no answer yet
    assert.equal(line(undefined), null);
    assert.equal(m.ownerStaffLine(m.ownerStaffOf(undefined, "S")), null);
    assert.equal(line({ owner_staff: true }), staff);
    assert.equal(line({ owner_staff: false }), null);
    assert.equal(line({}), unknown);
    for (const problem of ["failed", "malformed", "not_found"]) {
      assert.equal(line(undefined, problem), unknown);
      assert.equal(line({ owner_staff: true }, problem), staff);
      assert.equal(line({ owner_staff: false }, problem), null);
    }
  },
  [
    ["the owner reads it about themselves", "if (own) return false;", ""],
    [
      "a missing answer is taken for a yes",
      'return answer.owner_staff ?? "not_told";',
      "return answer.owner_staff ?? true;",
    ],
    [
      "a failure is said before there is one",
      'return reader.problemOf(serverId) === undefined ? "loading" : "not_told";',
      'return "not_told";',
    ],
    [
      "a failure is kept quiet",
      'return reader.problemOf(serverId) === undefined ? "loading" : "not_told";',
      'return "loading";',
    ],
  ],
);

/** What a line of "can still see" has to name; one entry per kind of data. */
const SEEN: Readonly<Record<string, RegExp>> = {
  "server.names": /name, icon, banner and description.*channels and categories/,
  "server.extras":
    /roles and permissions, custom emoji, stickers and sounds.*invite links/,
  "server.encryption_setup":
    /seat limit, the device limit, which devices.*earlier messages/,
  "server.reasons": /audit log.*reasons.*remove or ban/,
  "server.reports": /report/,
  "people.members":
    /owns.*member and since when.*roles, nicknames, pronouns, profile pictures and timeouts/,
  "people.seats": /seat in which channel, who had one before, who asked/,
  "people.presence": /online, their status and what they're playing/,
  "people.devices":
    /encryption devices.*called.*last used.*join or leave.*let them in/,
  "messages.sent":
    /Who sent something.*devices, when.*channel, how big.*how many files/,
  "messages.files": /uploaded or downloaded which file, from which device/,
  "messages.reading": /typing, which channel someone has open, and how far/,
  "messages.reactions": /Reactions and pins/,
  "messages.deleted": /deleted, and by whom/,
  "messages.lookups": /invite link or custom emoji/,
  "calls.roster": /in a call, since when.*moved/,
  "calls.activity": /speaking.*whispers.*muted or deafened.*camera or screen/,
  "calls.signals": /recording.*played which sound/,
  "app.connection": /IP address/,
  "app.crashes": /crash reports.*address of the page/,
  "app.push":
    /notification settings.*phone or browser.*Apple, Google, the maker of your browser.*Apple and Google can see which/,
  "app.backup": /encrypted backup.*how big/,
  "app.payments": /paid Sloga/,
};
rule(
  "what Sloga can still see: every kind of data has its line",
  (m) => {
    const lines = new Map(
      m.serverFactsCopy
        .canSee()
        .flatMap((g) => g.lines.map((l) => [`${g.id}.${l.id}`, l.text])),
    );
    assert.deepEqual([...lines.keys()].sort(), Object.keys(SEEN).sort());
    for (const [id, says] of Object.entries(SEEN)) {
      assert.match(lines.get(id) ?? "", says, id);
    }
  },
  [
    [
      "a line loses a part",
      "who is muted or deafened, and who shares",
      "and who shares",
    ],
    [
      "a line is gone",
      '        { id: "reports", text: t`What someone writes in a report to us` },\n',
      "",
    ],
  ],
);

const LIMITS: Readonly<Record<string, RegExp>> = {
  approval: /Only the server owner can approve/,
  asking: /ask for one once every 24 hours in each server/,
  text_apps:
    /need the Windows, Linux or Android app.*A browser, the Mac app and the iPhone app can't/,
  calls_open: /Any member allowed into a voice channel can hear/,
  invites: /Links can be passed on/,
  copying: /copy or screenshot.*already opened stays/,
  signed: /could prove you wrote it/,
  devices: /let in without asking you.*Compare safety codes/,
  device_access: /gets into an approved device.*let people in.*lost device/,
  asked_kept:
    /record of who asked.*deleted after 30 days, also if the server is deleted before that\.$/,
  staff_rules:
    /^Except for an owner who works here.*only approved devices have the keys\. A new device on an approved account gets them too.*compare safety codes/,
  call_apps: /Windows, Linux, Android or iPhone app/,
  call_switch: /never sent unencrypted/,
  file_size: /20 MB each/,
  downloads: /whole server shares one daily download limit.*midnight UTC/,
  missing: /can't be edited, @mentions don't notify.*can't be reported/,
  backup_room: /including your private messages, may not come back/,
  old_versions: /old version.*reaches us the same way.*Update when you can/,
  old_versions_kept:
    /without storing it.*within a few hours, unless the same file is in use.*name can stay in our server logs/,
  backups: /Backup copies last longer/,
  remembered: /for good, also after you leave it.*treat it as not protected/,
  forgotten: /browser may clear its storage by itself.*restore a backup/,
};
rule(
  "the limits are all there, and everything deleted names the backups",
  (m) => {
    const lines = new Map(
      m.serverFactsCopy.limits().map((l) => [l.id, l.text]),
    );
    assert.deepEqual([...lines.keys()].sort(), Object.keys(LIMITS).sort());
    for (const [id, says] of Object.entries(LIMITS)) {
      assert.match(lines.get(id) ?? "", says, id);
    }
    assert.match(
      m.backupsLastCopy(),
      /last longer.*several months.*stay encrypted/,
    );
    // The deleting promise is the one the servers keep, and no better one
    assert.doesNotMatch(
      lines.get("old_versions_kept") ?? "",
      /immediately|at once/,
    );
  },
  [
    [
      "the exception for a file used elsewhere is dropped",
      ", unless the same file is in use elsewhere on Sloga. Its name",
      ". Its name",
    ],
    [
      "the backups are left out",
      '    { id: "backups", text: backupsLastCopy() },\n',
      "",
    ],
  ],
);

rule(
  "every state but the good one says what people can still do",
  (m) => {
    assert.equal(m.serverStateCopy("active"), null);
    const say = (s: Copy.ServerStateKey) => m.serverStateCopy(s)?.text ?? "";
    assert.match(say("grace"), /no new seats.*go on reading, writing/);
    assert.match(
      say("frozen"),
      /can be read, but nothing can be sent.*can still take away seats/,
    );
    // Nothing deletes its messages, and nobody can bring it back
    assert.match(
      say("expired"),
      /can be read, but nothing can be sent.*downloaded\. This server's files are being deleted\. This can't be undone\..*no new seats.*Calls still work.*take away seats or delete the server/,
    );
    assert.doesNotMatch(say("expired"), /messages[^.]*(deleted|gone)/i);
    // Its messages: not to be read in any case, and gone only when told so
    const closed = (messages?: "deleting" | "deleted") =>
      m.serverStateCopy("terminated", messages)?.text ?? "";
    assert.match(
      closed(),
      /for good.*messages can't be read anymore\. Its files are being deleted from our servers\. In some cases the law makes us keep them longer\. You can leave the server, and its owner can delete it\.$/,
    );
    assert.doesNotMatch(closed(), /messages (and files )?(are|were)|\bThey\b/);
    assert.match(
      closed("deleting"),
      /for good.*messages can't be read anymore\. They and its files are being deleted from our servers, normally within about two days\. In some cases the law makes us keep them longer\. You can leave/,
    );
    assert.match(
      closed("deleted"),
      /for good.*messages were deleted from our servers\. Its files are deleted too, normally within about two days, unless the law makes us keep them longer\. You can leave/,
    );
    for (const text of [closed(), closed("deleting"), closed("deleted")]) {
      assert.doesNotMatch(text, /stay|encrypted|any more/, text);
    }
    // No other state says anything else for it
    for (const s of PROTECTED_SERVER_GRANT_STATES) {
      if (s === "terminated") continue;
      for (const messages of PROTECTED_SERVER_MESSAGES) {
        assert.deepEqual(m.serverStateCopy(s, messages), m.serverStateCopy(s));
      }
    }
    assert.match(say("ending"), /press Delete again/);
    assert.match(say("none"), /owner has to choose/);
    assert.match(say("unknown"), /Update Sloga/);
    // The server makes neither kind of channel in these states
    for (const s of ["grace", "frozen", "expired", "ending"] as const) {
      assert.match(say(s), /no new text or voice channels can be made/i, s);
    }
    const key = m.serverStateKey;
    assert.equal(key(undefined), null);
    assert.equal(key({ state: null, unknown_state: false }), "none");
    assert.equal(key({ state: null, unknown_state: true }), "unknown");
    assert.equal(key({ state: "frozen", unknown_state: false }), "frozen");
  },
  [
    [
      "a state this app can't read says nothing special",
      'if (snapshot.unknown_state) return "unknown";',
      "",
    ],
    [
      "a frozen server seems to take new voice channels",
      "and no new text or voice channels can be made. Calls still work,",
      "and no new text channels can be made. Calls still work,",
    ],
    [
      "nothing is said of new channels in an expired one",
      ", and no new text or voice channels can be made. Calls still work. The",
      ". Calls still work. The",
    ],
    [
      "terminated reads like a pause",
      "Sloga closed this server for good. Its text channels and calls have stopped. That can't be undone. Its messages can't be read anymore. Its files",
      "Sloga closed this server. Its text channels and calls have stopped. That can't be undone. Its messages can't be read anymore. Its files",
    ],
    [
      "a closed server's messages are said to be deleted before anyone knows",
      "Its messages can't be read anymore. Its files",
      "Its messages are deleted. Its files",
    ],
    [
      "a closed server's messages seem to stay",
      "Its messages can't be read anymore. Its files",
      "Its messages stay on our servers, encrypted. Its files",
    ],
    [
      "nothing says that the law can keep the files",
      "Its files are being deleted from our servers. In some cases the law makes us keep them longer. You can leave",
      "Its files are being deleted from our servers. You can leave",
    ],
    [
      "what the server said of the messages is left out",
      "text: closedServerCopy(messages),",
      "text: closedServerCopy(undefined),",
    ],
  ],
);

rule(
  "a phone that can't restore a channel is sent to a computer, not to a button",
  (m) => {
    const phone =
      "This phone can't restore a channel. Use the Sloga app on a computer with Windows or Linux.";
    assert.equal(m.phoneCantRestoreCopy(), phone);
    for (const why of SERVER_LEFT_OUT_REASONS) {
      const restore = why === "needs_recovery" || why === "recovery_pending";
      assert.equal(
        m.leftOutCopy(why, true),
        restore ? phone : m.leftOutCopy(why),
        why,
      );
      assert.equal(
        m.leftOutLines({ channelId: "c", why }, true)[0].note,
        m.leftOutCopy(why, true),
        why,
      );
      assert.notEqual(m.leftOutCopy(why), phone, "a computer has the button");
    }
  },
  [
    [
      "the phone is sent to a button it never shows",
      'if (phone && (why === "needs_recovery" || why === "recovery_pending")) {',
      "if (false) {",
    ],
    [
      "an unfinished restore is forgotten",
      '(why === "needs_recovery" || why === "recovery_pending")',
      'why === "needs_recovery"',
    ],
    [
      "the list of the work forgets the phone",
      "leftOutCopy(left.why, phone)",
      "leftOutCopy(left.why)",
    ],
  ],
);

rule(
  "the changes name five people and count the others",
  (m) => {
    const { names } = m.peopleCopy;
    const five = ["A", "B", "C", "D", "E"];
    assert.equal(names(["A"]), "A");
    assert.equal(names(five), "A, B, C, D, E");
    assert.equal(names([...five, "F"]), "A, B, C, D, E and 1 more");
    assert.equal(names([...five, "F", "G"]), "A, B, C, D, E and 2 more");
    assert.match(m.peopleCopy.addNotCompared("A"), /not known here: A\. Comp/);
  },
  [
    [
      "someone is left out without a word",
      "const more = people.length - NAMES_MAX;",
      "const more = 0;",
    ],
  ],
);

rule(
  "a row says the state of the codes in a few words, one for each",
  (m) => {
    const states = ["compared", "not_compared", "unknown"] as const;
    const said = states.map(m.peopleCopy.codes);
    assert.deepEqual(said, [
      "Safety codes: compared",
      "Safety codes: not compared",
      "Safety codes: not known here",
    ]);
  },
  [
    [
      "not known reads as not compared",
      "return t`Safety codes: not known here`;",
      "return t`Safety codes: not compared`;",
    ],
  ],
);

rule(
  "the sum of the changes counts people, and channels apart from them",
  (m) => {
    const totals = m.peopleCopy.totals;
    assert.equal(totals(2, 7), "7 people get access. Channels changed: 2.");
    assert.equal(
      totals(2, 0, 1),
      "1 person loses access. Channels changed: 2.",
    );
    assert.equal(totals(1, 1), "1 person gets access in 1 channel.");
    assert.equal(
      totals(1, 7, 2),
      "7 people get access in 1 channel. 2 people lose access in 1 channel.",
    );
    assert.equal(
      totals(3, 1, 2),
      "1 person gets access. 2 people lose access. Channels changed: 3.",
    );
  },
  [
    [
      "everyone seems to get every channel",
      "t`Channels changed: ${channels}.`",
      "t`In ${channels} channels.`",
    ],
    [
      "a singular is lost",
      'one: "# person loses access.",',
      'one: "# people lose access.",',
    ],
  ],
);

rule(
  "every channel left out has its own reason and a way on",
  (m) => {
    const all = SERVER_LEFT_OUT_REASONS.map((r) => m.leftOutCopy(r));
    assert.equal(new Set(all).size, SERVER_LEFT_OUT_REASONS.length);
    for (const text of all) {
      assert.match(
        text,
        /again|first|Restore|Your devices|don't post|unselect/,
        `a way on: ${text}`,
      );
    }
    assert.match(
      m.leftOutCopy("too_many_seats"),
      /^This channel can have at most 100 people with a seat\./,
    );
    assert.match(
      m.leftOutCopy("not_approved"),
      /haven't approved.*wasn't made here/,
    );
    assert.doesNotMatch(m.leftOutCopy("not_made"), /approve/);
    assert.match(m.leftOutCopy("incomplete"), /without these people/);
    assert.match(m.leftOutCopy("needs_repair"), /Repair/);
    assert.match(m.leftOutCopy("needs_recovery"), /Restore/);
  },
  [
    [
      "two reasons read the same",
      "Another change of this channel isn't finished yet. Try again in a moment.",
      "This channel changed in the meantime. Look at it again, then repeat the change.",
    ],
  ],
);

rule(
  "who was not removed is said to be able to read still, and nobody else is",
  (m) => {
    const still =
      /seat wasn't taken away, so they can still read this channel:$/;
    const at = { channelId: "c" };
    const [moved, ...more] = m.leftOutLines({
      ...at,
      why: "moved",
      stillReading: ["bob"],
    });
    assert.equal(more.length, 1);
    assert.match(moved.note, /changed in the meantime/);
    assert.deepEqual(moved.userIds, []);
    assert.match(more[0].note, still);
    assert.deepEqual(more[0].userIds, ["bob"]);
    const both = m.leftOutLines({
      ...at,
      why: "refused",
      userIds: ["cat"],
      stillReading: ["bob"],
    });
    assert.deepEqual(
      both.map((l) => l.userIds),
      [["cat"], ["bob"]],
    );
    assert.match(both[0].note, /no longer have a seat/);
    assert.match(both[1].note, still);
    for (const why of SERVER_LEFT_OUT_REASONS) {
      assert.deepEqual(m.leftOutLines({ ...at, why }), [
        { note: m.leftOutCopy(why), userIds: [] },
      ]);
      const [line] = m.leftOutLines({ ...at, why, userIds: ["cat"] });
      assert.doesNotMatch(line.note, /still read/);
      assert.deepEqual(line.userIds, ["cat"]);
      // Where nobody can read it, nobody is said to
      assert.deepEqual(
        m.leftOutLines(
          { ...at, why, userIds: ["cat"], stillReading: ["bob"] },
          false,
          false,
        ),
        [line],
      );
    }
  },
  [
    [
      "people are said to read on in a closed server",
      "stillReading.length === 0 || !readable",
      "stillReading.length === 0",
    ],
    [
      "bare names under the reason",
      "? [about] : [about, still];",
      "? [about] : [about, { ...still, note: reason }];",
    ],
    [
      "they are left out beside the ones the server refused",
      "? [about] : [about, still];",
      "? [about] : [about];",
    ],
    [
      "people the server refused are said to read still",
      "const about = { note: named ?? reason, userIds };",
      "const about = { ...still, userIds };",
    ],
  ],
);

rule(
  "people the server refused, or nobody chose, are named with the reason",
  (m) => {
    const note = (why: "refused" | "cant_check", userIds: string[]) =>
      m.leftOutLines({ channelId: "c", why, userIds })[0].note;
    assert.match(
      note("refused", ["cat"]),
      /these people no longer have a seat.*again.*without them:$/,
    );
    assert.match(
      note("cant_check", ["eve"]),
      /although you didn't choose that.*wasn't sent\. Don't repeat this until you know why:$/,
    );
    // Without a name the reason speaks of nobody
    for (const why of ["refused", "cant_check"] as const) {
      assert.equal(note(why, []), m.leftOutCopy(why));
    }
  },
  [
    [
      "bare names",
      "const about = { note: named ?? reason, userIds };",
      "const about = { note: reason, userIds };",
    ],
    [
      "people are spoken of where nobody is named",
      "userIds.length > 0 ? leftOutPeopleCopy(left.why) : null",
      "leftOutPeopleCopy(left.why)",
    ],
    [
      "the two are mixed up",
      '    case "cant_check":\n      return t`These people',
      '    case "not_bound":\n      return t`These people',
    ],
  ],
);

rule(
  "asking for a seat: once every 24 hours, as the server counts",
  (m) => {
    const asking = m.serverFactsCopy.limits().find((l) => l.id === "asking");
    assert.match(asking?.text ?? "", /once every 24 hours/);
    assert.match(m.peopleCopy.askedNote(), /once every 24 hours.*30 days/);
  },
  [
    [
      "the waiting list says an hour",
      "Each person can ask once every 24 hours.",
      "Each person can ask once an hour.",
    ],
    [
      "the facts say an hour",
      "Someone without a seat can ask for one once every 24 hours",
      "Someone without a seat can ask for one once an hour",
    ],
  ],
);

rule(
  "which app: named one by one, never just a computer",
  (m) => {
    for (const said of texts(m)) {
      // A Mac can't restore a channel, so that line names what the computer runs
      const text = said.replace("on a computer with Windows or Linux", "");
      assert.doesNotMatch(text, /computer|desktop/i, said);
      if (/Use the Windows/.test(text)) {
        assert.match(text, /Use the Windows, Linux or Android app/);
      }
    }
  },
  [
    [
      "the owner is sent away from Android",
      "This device can't manage this server. Use the Windows, Linux or Android app",
      "This device can't manage this server. Use the Windows or Linux app",
    ],
    [
      "the text channels need a computer",
      "Encrypted text channels need the Windows, Linux or Android app.",
      "Encrypted text channels need the app for your computer.",
    ],
  ],
);

rule(
  "whose word it is, and what a removal does, is not put too softly",
  (m) => {
    const push = m.serverFactsCopy
      .canSee()
      .flatMap((g) => g.lines)
      .find((l) => l.id === "push");
    assert.match(
      push?.text ?? "",
      /which channel or server it is about, not what was written/,
    );
    assert.equal(
      m.serverPageCopy.serverWord(),
      "Names, seat numbers and requests come from Sloga's servers. The Sloga window shows ids. Compare safety codes to know who someone is.",
    );
    // What the servers do, never what a person can't do
    for (const text of [
      m.peopleCopy.kicked("Ann"),
      m.devicesCopy.meanwhile(),
    ]) {
      assert.match(text, /stop sending them new messages and files/);
      assert.doesNotMatch(text, /They get no new/);
    }
    assert.match(
      m.devicesCopy.repairWhy(),
      /was taken off the devices that manage this server/,
    );
    // Before the lists are updated nobody is said to be off them
    assert.doesNotMatch(m.peopleCopy.kickedStill("Ann"), /taken off|stop/);
    assert.match(m.peopleCopy.kickedStill("Ann"), /As far as this device/);
    // Out by the owner's own removal: the servers may still show a seat
    assert.doesNotMatch(m.peopleCopy.owedNote(), /Sloga's servers/);
    assert.match(
      m.peopleCopy.askNote(),
      /^These people were removed from this server, or Sloga's servers show no seat.*ask them before you take them off\.$/,
    );
    assert.match(m.peopleCopy.kickFailed(), /removed.*Refresh.*try again/);
    assert.doesNotMatch(m.peopleCopy.kickReason(), /seat/);
    // Someone just compared is not said to be lost, and why it isn't shown
    assert.match(
      m.peopleCopy.codesUnknown(),
      /^Not known here whether.*before you give a seat\. Sloga can only show it here once/,
    );
  },
  [
    [
      "the push services are left out",
      " Apple and Google can see which channel or server it is about, not what was written.",
      "",
    ],
    [
      "a removal promises more than the servers do",
      "taken off its channels. Sloga's servers stop sending them new messages and files.",
      "taken off its channels. They get no new messages or files.",
    ],
    [
      "someone unexpected is taken off without a word",
      " If you didn't expect this, ask them before you take them off.",
      "",
    ],
    [
      "a device taken off reads as signed out",
      "was taken off the devices that manage this server.",
      "was removed from your account.",
    ],
  ],
);

rule(
  "a name can't reorder the sentence it stands in",
  (m) => {
    const evil = "\u202eAnn";
    for (const text of [
      m.peopleCopy.kicked(evil),
      m.peopleCopy.kickedStill(evil),
      m.peopleCopy.nickname(evil),
      m.peopleCopy.named(evil, "ann"),
      m.namedAccount({ name: evil, username: "ann" }) ?? "",
      m.namedAccount({ name: evil, username: null }) ?? "",
      m.peopleCopy.copyId(evil),
      m.deleteCopy.typeName(evil),
      m.deleteCopy.dialogTitle(evil),
    ]) {
      assert.ok(text.includes(`\u2068${evil}\u2069`), text);
    }
  },
  [
    [
      "a nickname stands bare",
      "const name = isolated(nickname);",
      "const name = nickname;",
    ],
    [
      "the server's name stands bare",
      "    const name = isolated(serverName);\n    return t`Type",
      "    const name = serverName;\n    return t`Type",
    ],
  ],
);

rule(
  "a person in a sentence has the @username with the name",
  (m) => {
    const labels = { name: "Ann", username: "ann#0042" };
    assert.equal(m.namedAccount(labels), "\u2068Ann\u2069 (@ann#0042)");
    assert.equal(
      m.namedAccount({ ...labels, username: null }),
      "\u2068Ann\u2069",
    );
    assert.equal(m.namedAccount({ ...labels, name: null }), null);
  },
  [
    [
      "the name alone",
      "return peopleCopy.named(name, username);",
      "return isolated(name);",
    ],
  ],
);

rule(
  "one is one: every count has its singular",
  (m) => {
    assert.equal(m.peopleCopy.channelCount(1), "Seat in 1 channel");
    assert.equal(m.peopleCopy.channelCount(3), "Seat in 3 channels");
    assert.match(m.peopleCopy.tooMany(1), /is 1 seat too few .* Unselect/);
    assert.match(m.peopleCopy.tooMany(4), /are 4 seats too few .* Unselect/);
    assert.equal(m.sizeCopy.devices(1), "Up to 1 device per person");
    assert.equal(
      m.sizeCopy.option(100, 1),
      "100 seats, up to 1 device per person",
    );
    assert.equal(m.sizeCopy.option(100, 0), "100 seats");
  },
  [
    [
      "a singular is lost",
      'one: "Up to # device per person",',
      'one: "Up to # devices per person",',
    ],
  ],
);

rule(
  "leaving: the seat goes, and nobody is told they can't come back",
  (m) => {
    // Not everyone who leaves has one
    assert.match(m.leaveCopy.seat(), /^If you have a seat.*come back.*new one/);
    assert.match(
      m.leaveCopy.device(),
      /stay on this device.*remembering that this server is protected/,
    );
  },
  [
    [
      "what stays is not said",
      "t`What you already opened can stay on this device. It also goes on",
      "t`This device goes on",
    ],
  ],
);

rule(
  "progress is a count of channels",
  (m) => {
    assert.equal(m.batchCopy.progress(3, 8), "3 of 8 channels done");
    assert.equal(m.batchCopy.progress(0, 1), "0 of 1 channel done");
  },
  [
    [
      "done and total swapped",
      't`${done} of ${plural(total, { one: "# channel", other: "# channels" })} done`',
      't`${total} of ${plural(done, { one: "# channel", other: "# channels" })} done`',
    ],
  ],
);

rule(
  "a failed step has words; a cancelled one has none",
  (m) => {
    const client = (reason: string) =>
      m.serverFailureCopy({ source: "client", reason });
    const reasons = [
      "not_offered",
      "batch_running",
      "reason_required",
      "create_waiting",
      "server_not_known",
      "server_conflict",
      "not_caught_up",
    ];
    const own = reasons.map(client);
    assert.equal(new Set(own).size, reasons.length);
    for (const text of own) assert.doesNotMatch(text ?? "", /verifying/);
    assert.match(client("server_conflict") ?? "", /don't agree/);
    assert.equal(
      m.serverFailureCopy({ source: "native", error: { type: "declined" } }),
      null,
    );
    assert.match(
      m.serverFailureCopy({
        source: "server",
        status: 400,
        type: "SeatCapReached",
        body: { type: "SeatCapReached", max: 25 },
      }) ?? "",
      /^There aren't enough free seats in this server for this change\./,
    );
    // One change too big for the window, and one of several
    for (const error of [
      { type: "invalid_argument", field: "changes" },
      {
        source: "native",
        error: { type: "invalid_argument", field: "changes" },
      },
    ]) {
      assert.equal(
        m.serverFailureCopy(error),
        "Too many changes at once, so nothing was changed. Choose fewer people or channels.",
      );
      assert.match(
        m.serverFailureCopy(error, "some") ?? "",
        /only some of them/,
      );
      const released = m.serverFailureCopy(error, "released") ?? "";
      assert.match(released, /your changes weren't made/);
      assert.doesNotMatch(released, /nothing/);
    }
    // Something moved before it was signed; no word of a window
    for (const error of [
      { type: "invalid_argument", field: "server_state" },
      {
        source: "native",
        error: { type: "invalid_argument", field: "server_state" },
      },
      { type: "seat_list_behind", channel_id: "C", have: 2, need: 2 },
    ]) {
      assert.equal(
        m.serverFailureCopy(error),
        "Something changed in the meantime, so nothing was changed. Check it and try again.",
      );
      assert.match(
        m.serverFailureCopy(error, "some") ?? "",
        /only some of the changes were made/,
      );
      const released = m.serverFailureCopy(error, "released") ?? "";
      assert.match(released, /your changes weren't made/);
      assert.doesNotMatch(released, /nothing/);
    }
    assert.match(
      m.serverFailureCopy({ type: "invalid_argument", field: "x" }) ?? "",
      /verifying/,
    );
    // Something new or odd is still a sentence
    for (const odd of [undefined, "x", new Error("x"), { source: "native" }]) {
      assert.ok(m.serverFailureCopy(odd));
    }
  },
  [
    [
      "too many changes read like any fault",
      'native.field === "changes"',
      'native.field === "change"',
    ],
    [
      "what moved meanwhile reads like any fault",
      'native.field === "server_state"',
      'native.field === "state"',
    ],
    [
      "nothing was changed, though someone was taken off",
      "t`Too many changes at once, so your changes weren't made.",
      "t`Too many changes at once, so nothing was changed.",
    ],
    [
      "the same after something moved",
      "t`Something changed in the meantime, so your changes weren't made.",
      "t`Something changed in the meantime, so nothing was changed.",
    ],
    [
      "a conflict about the server reads like any fault",
      'case "server_conflict":',
      'case "server_conflicts":',
    ],
    [
      "a running change reads as a failed check",
      'case "batch_running":',
      'case "batch_runs":',
    ],
  ],
);

rule(
  "deleting: what goes, that it is final, and what a half delete needs",
  (m) => {
    assert.match(m.deleteCopy.what(), /messages and files.*audit log/);
    assert.match(
      m.deleteCopy.what(),
      /record of who asked for a seat, and when, is deleted after 30 days\.$/,
    );
    assert.match(m.deleteCopy.final(), /can't be undone/);
    assert.match(m.deleteCopy.halfway(), /press Delete again/);
  },
  [
    [
      "a half delete is not explained",
      "press Delete again. It goes on where it stopped.",
      "wait.",
    ],
    [
      "the record of the requests seems to stay for ever",
      "and when, is deleted after 30 days.`",
      "and when, stays.`",
    ],
  ],
);

const sharedSource = read("./protectedCopy.ts", import.meta.url);
type Shared = typeof import("./protectedCopy.ts");
const sharedPool = (m: Shared) => {
  const refusal = (reason: "storage_full" | "share_full", ctx?: object) =>
    m.attachRefusalCopy({ reason, maxSize: null, maxCount: 1 } as never, ctx);
  const server = { sharedPool: true };
  for (const text of [
    m.noticeCopy("storage_full", null, null, null, server),
    m.noticeCopy("storage_share_full", null, null, null, server),
    refusal("storage_full", server),
    refusal("share_full", server),
  ]) {
    assert.match(text, /the file storage here/i);
    assert.doesNotMatch(text, /this channel's/i);
  }
  // An ordinary server reads as before
  const full = "This channel's file storage is full.";
  const share = "You've used your share of this channel's file storage.";
  assert.equal(m.noticeCopy("storage_full"), full);
  assert.equal(m.noticeCopy("storage_share_full"), share);
  assert.equal(refusal("storage_full"), full);
  assert.equal(refusal("share_full"), share);
};
test("one storage for the whole server is called that, only there", async () => {
  sharedPool(await import("./protectedCopy.ts"));
});
test("Control: the refusal keeps the channel's sentence", async (t) => {
  bad.set(
    "?bad=shared",
    broken(
      sharedSource,
      'case "share_full":\n      return storageShareFullCopy(ctx.sharedPool);',
      'case "share_full":\n      return storageShareFullCopy();',
    ),
  );
  const m = (await import(
    `./protectedCopy.ts${"?bad=shared"}`
  )) as unknown as Shared;
  assert.throws(() => sharedPool(m), assert.AssertionError);
  t.diagnostic("failed as it should");
});

test("before an approval only the person's own changes are said to wait", () => {
  // Someone who lost their seat can be taken off before the window opens.
  // Control: "Nothing changes before you say yes there."
  const notes = [...source.matchAll(/t`(A Sloga window opens with [^`]*)`/g)];
  assert.equal(notes.length, 2);
  for (const [, text] of notes) {
    assert.match(
      text,
      /\. None of your changes is made before you say yes there\.$/,
    );
  }
});

rule(
  "the end of a change says what is different, and a no isn't made up",
  (m) => {
    const end = (stopped: unknown, changed: string, total = 3) =>
      m.outcomeCopy({ stopped, changed, progress: { total } } as never);
    const no = { type: "declined" };
    const off = "Only people whose seat had ended were taken off.";
    // Declined after people without a seat were taken off
    assert.deepEqual(end(no, "released"), { failure: null, note: off });
    assert.deepEqual(end(no, "nothing"), { failure: null, note: null });
    // Nothing else had to change
    assert.deepEqual(end(null, "released", 0), { failure: null, note: off });
    assert.deepEqual(end(null, "nothing", 0), {
      failure: null,
      note: "Nothing had to be changed.",
    });
    assert.deepEqual(end(null, "some"), { failure: null, note: null });
    // Something moved: that one line
    const moved = { type: "invalid_argument", field: "server_state" };
    for (const changed of ["nothing", "released", "some"]) {
      const { failure, note } = end(moved, changed);
      assert.match(failure ?? "", /^Something changed in the meantime, so/);
      assert.doesNotMatch(failure ?? "", /approved|window/);
      assert.equal(note, null);
    }
    // The lines over the channels hold in each case, so none says "nothing"
    for (const text of [
      m.batchCopy.declinedAll(),
      m.batchCopy.declinedSome(),
      m.batchCopy.notMadeAll(),
      m.batchCopy.notMadeSome(),
      m.leftOutCopy("not_approved"),
      m.leftOutCopy("not_made"),
    ]) {
      assert.doesNotMatch(text, /nothing/i, text);
      assert.match(text, /Start the change again/, text);
    }
    assert.doesNotMatch(
      m.batchCopy.notMadeAll() + m.batchCopy.notMadeSome(),
      /approve/,
    );
  },
  [
    [
      "after a no nobody learns that people were taken off",
      'if (out.changed === "released") {',
      'if (out.changed === "releases") {',
    ],
    [
      "nothing was changed is said of a declined change",
      "You haven't approved this change, so it wasn't made. Start",
      "You haven't approved this change, so nothing was changed. Start",
    ],
  ],
);
