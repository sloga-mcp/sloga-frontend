// Spec for owner decision 3: a notification built on this device leaves out
// the text of a timed (disappearing) message unless the user turned
// `notifications:timed_preview` on.
//
//  T1  `timedPreviewHidden` hides only a timed message, and only while the
//      setting is not `true`;
//  T2  `isTimedRow`: an encrypted row by the Slice 1 test (the bridge's
//      native deadline, never the server's word); any other row by the
//      server's timer (Slice 2);
//  T3  the worker wiring, lifted out of `NotificationsWorker.tsx` with its
//      types stripped and run over the real `decidePreview`: timed and not
//      chosen = the "Show sender only" decision; otherwise `dm_preview`
//      alone; never more than `dm_preview` allows; a protected row is left
//      to its own rule; the timed test is read before the first await;
//  T4  the setting is registered like `notifications:dm_preview` and the
//      settings page switch reads and writes it; both strings are in the
//      English catalog.
//
// Run: node --test --conditions=browser components/client/timedNotificationPreview.test.ts
// `TIMED_NOTIFICATIONS_TSX=<path>` scans another copy of the worker
// (controls; the f89e3da9 worker is the known-bad baseline and fails T3).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import {
  type DmPreviewMode,
  type PreviewDecision,
  type PreviewPolicyInput,
  decidePreview,
} from "./notificationPreviewPolicy.ts";
import { isTimedRow, timedPreviewHidden } from "./timedNotificationPreview.ts";

const WORKER = readFileSync(
  process.env.TIMED_NOTIFICATIONS_TSX ||
    new URL("./NotificationsWorker.tsx", import.meta.url),
  "utf8",
);
const SETTINGS = readFileSync(
  new URL("../state/stores/Settings.ts", import.meta.url),
  "utf8",
);
const PAGE = readFileSync(
  new URL(
    "../app/interface/settings/user/notifications/Notifications.tsx",
    import.meta.url,
  ),
  "utf8",
);
const PO = readFileSync(
  new URL("../i18n/catalogs/en/messages.po", import.meta.url),
  "utf8",
);

// ---- Source helpers ---------------------------------------------------------

/** The text from `start` up to (not including) `end`; `start` exactly once. */
function between(src: string, start: string, end: string): string {
  const count = src.split(start).length - 1;
  assert.equal(count, 1, `expected exactly one ${JSON.stringify(start)}`);
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  assert.ok(to > from, `no ${JSON.stringify(end)} after ${start}`);
  return src.slice(from, to);
}

/** Run TypeScript `code` as a function body over `scope`. */
function run(code: string, scope: Record<string, unknown>): unknown {
  const js = stripTypeScriptTypes(`function __body() {\n${code}\n}`);
  return new Function(...Object.keys(scope), `${js}\nreturn __body();`)(
    ...Object.values(scope),
  );
}

const ON_MESSAGE = between(
  WORKER,
  "  async function onMessage(message: Message) {",
  "\n  /**\n   * Handle incoming voice call",
);

// ---- T1: the decision ---------------------------------------------------------

test("T1 only a timed message with the setting not on is hidden", () => {
  assert.equal(timedPreviewHidden(true, false), true);
  assert.equal(timedPreviewHidden(true, true), false);
  assert.equal(timedPreviewHidden(false, false), false);
  assert.equal(timedPreviewHidden(false, true), false);
});

test("T1 anything but a stored true counts as not chosen", () => {
  for (const value of [undefined, null, "true", 1, {}]) {
    assert.equal(
      timedPreviewHidden(true, value as unknown as boolean),
      true,
      String(value),
    );
  }
});

// ---- T2: what counts as timed -------------------------------------------------

const AT = Date.UTC(2026, 11, 3, 12);

/** A bridge stub: per id, trusted-encrypted, marker and native deadline. */
function bridge(
  rows: Record<string, { trusted?: boolean; marker?: unknown; at?: unknown }>,
) {
  return {
    isEncryptedMessage: (id: string) => rows[id]?.trusted === true,
    rowMarker: (id: string) => rows[id]?.marker,
    expiresAt: (id: string) => rows[id]?.at,
    wasEncryptedMessage: (id: string) => id in rows,
  };
}

test("T2 a plain row is timed when the server set a timer", () => {
  const at = new Date(AT);
  for (const b of [undefined, null, bridge({})]) {
    assert.equal(isTimedRow(b, { id: "p", ephemeralExpiresAt: at }), true);
    assert.equal(isTimedRow(b, { id: "p" }), false);
    assert.equal(
      isTimedRow(b, { id: "p", ephemeralExpiresAt: undefined }),
      false,
    );
    assert.equal(isTimedRow(b, { id: "p", ephemeralExpiresAt: null }), false);
  }
  // Hiding is the safe way to be wrong: a timer that does not parse still
  // counts.
  assert.equal(
    isTimedRow(null, { id: "p", ephemeralExpiresAt: new Date(NaN) }),
    true,
  );
});

test("T2 an encrypted row is timed by its native deadline only", () => {
  const b = bridge({
    timed: { trusted: true, at: AT },
    untimed: { trusted: true },
    marker: { trusted: true, marker: "expired", at: AT },
    junk: { trusted: true, at: "123" },
  });
  assert.equal(isTimedRow(b, { id: "timed" }), true);
  assert.equal(isTimedRow(b, { id: "untimed" }), false);
  assert.equal(isTimedRow(b, { id: "marker" }), false, "a marker line");
  assert.equal(isTimedRow(b, { id: "junk" }), false, "not a number");
  // The server's word is not read for a row the bridge vouches for.
  assert.equal(
    isTimedRow(b, { id: "untimed", ephemeralExpiresAt: new Date(AT) }),
    false,
  );
});

// ---- T3: the worker wiring ----------------------------------------------------

/** The worker's `timedHidden` statement, run over the given facts. */
function timedHiddenFor(
  timedRow: boolean,
  protectedRow: boolean,
  stored: unknown,
): boolean {
  const decl = between(
    ON_MESSAGE,
    "    const timedHidden = ",
    "\n\n    // How much this notification may reveal",
  );
  return run(`${decl}\nreturn timedHidden;`, {
    timedRow,
    protectedRow,
    timedPreviewHidden,
    state: {
      settings: {
        getValue: (key: string) =>
          key === "notifications:timed_preview" ? stored : undefined,
      },
    },
  }) as boolean;
}

/** The worker's `decide`, over the real `decidePreview`. */
function decideFor(
  input: PreviewPolicyInput,
  facts: { timedHidden: boolean; protectedRow?: boolean },
): PreviewDecision {
  const decl = between(
    ON_MESSAGE,
    "    const decide = ",
    "\n    // Our toast is for direct messages",
  );
  const { surface, ...policy } = input;
  const decide = run(`${decl}\nreturn decide;`, {
    protectedRow: facts.protectedRow ?? false,
    e2eeGate: "normal",
    timedHidden: facts.timedHidden,
    policy,
    decidePreview,
  }) as (surface: string) => PreviewDecision;
  return decide(surface);
}

const MODES: DmPreviewMode[] = ["full_reply", "sender", "off"];

/** Every policy input the table runs over. */
function inputs(): PreviewPolicyInput[] {
  const out: PreviewPolicyInput[] = [];
  for (const channelType of ["DirectMessage", "Group", "TextChannel"])
    for (const mode of MODES)
      for (const override of [undefined, ...MODES])
        for (const surface of [
          "sloga_toast",
          "sloga_toast_unprotected",
          "os_toast",
          "web",
        ] as const)
          for (const isE2EE of [false, true])
            out.push({
              mode,
              override,
              isE2EE,
              surface,
              screensharing: false,
              streamerMode: false,
              rcActive: false,
              channelType,
            });
  return out;
}

test("T3 the setting decides only for a timed, unprotected row", () => {
  assert.equal(timedHiddenFor(true, false, undefined), true, "default off");
  assert.equal(timedHiddenFor(true, false, false), true);
  assert.equal(timedHiddenFor(true, false, "true"), true, "only true is on");
  assert.equal(timedHiddenFor(true, false, true), false);
  assert.equal(timedHiddenFor(false, false, undefined), false);
  assert.equal(timedHiddenFor(true, true, undefined), false, "protected");
});

test("T3 timed, setting off: the 'Show sender only' decision", () => {
  for (const input of inputs()) {
    const got = decideFor(input, { timedHidden: true });
    const base = decidePreview(input);
    // Whether it shows and sounds stays dm_preview's ("Off" stays off).
    assert.equal(got.show, base.show);
    assert.equal(got.playSound, base.playSound);
    assert.equal(got.showBody, false, JSON.stringify(input));
    assert.equal(got.showImage, false, JSON.stringify(input));
    assert.equal(got.allowReply, false, JSON.stringify(input));
  }
  // A DM set to show everything comes out exactly as "Show sender only".
  const full: PreviewPolicyInput = {
    mode: "full_reply",
    isE2EE: false,
    surface: "sloga_toast",
    screensharing: false,
    streamerMode: false,
    rcActive: false,
    channelType: "DirectMessage",
  };
  assert.deepEqual(
    decideFor(full, { timedHidden: true }),
    decidePreview({ ...full, mode: "sender" }),
  );
  // An override to full text does not bring the text back.
  assert.equal(
    decideFor(
      { ...full, mode: "sender", override: "full_reply" },
      { timedHidden: true },
    ).showBody,
    false,
  );
});

test("T3 setting on, or untimed: dm_preview alone, overrides included", () => {
  for (const input of inputs()) {
    assert.deepEqual(
      decideFor(input, { timedHidden: false }),
      decidePreview(input),
      JSON.stringify(input),
    );
  }
});

test("T3 the toggle never shows more than dm_preview allows", () => {
  for (const input of inputs()) {
    const base = decidePreview(input);
    for (const timedHidden of [false, true]) {
      const got = decideFor(input, { timedHidden });
      for (const key of Object.keys(base) as (keyof PreviewDecision)[]) {
        assert.ok(!got[key] || base[key], `${key} ${JSON.stringify(input)}`);
      }
    }
  }
});

test("T3 a protected row keeps its own rule", () => {
  const input: PreviewPolicyInput = {
    mode: "full_reply",
    isE2EE: false,
    surface: "sloga_toast",
    screensharing: false,
    streamerMode: false,
    rcActive: false,
    channelType: "TextChannel",
  };
  // `timedHidden` is false for a protected row (above), so its fixed body
  // still shows.
  const got = decideFor(input, {
    timedHidden: timedHiddenFor(true, true, undefined),
    protectedRow: true,
  });
  assert.equal(got.showBody, true);
  assert.equal(got.showImage, false);
  assert.equal(got.allowReply, false);
});

test("T3 the timed test is read before the first await, from the receiver", () => {
  const read = ON_MESSAGE.indexOf("const timedRow = isTimedRow(");
  assert.ok(read > 0, "timedRow must come from isTimedRow");
  assert.ok(
    read < ON_MESSAGE.indexOf("await "),
    "timedRow must be read before the first await",
  );
  assert.match(
    ON_MESSAGE,
    /const timedRow = isTimedRow\(\s*receiver\.e2ee as E2EEBridge \| undefined,\s*message,\s*\);/,
  );
  const hidden = ON_MESSAGE.indexOf("const timedHidden = timedPreviewHidden(");
  assert.ok(
    hidden > ON_MESSAGE.indexOf("const protectedRow = isProtectedRow("),
    "after the protected decision",
  );
  assert.ok(hidden < ON_MESSAGE.indexOf("const policy"), "before the policy");
});

test("T3 every payload reads the decision for body, image and reply", () => {
  // The Sloga toast and the OS notification are the only two payloads, and
  // each takes the text, image and reply from the decision `decide` made.
  assert.equal(ON_MESSAGE.split("toastShell\n        .show(").length - 1, 1);
  assert.equal(ON_MESSAGE.split("showNotification(").length - 1, 1);
  assert.match(
    ON_MESSAGE,
    /body: preview\.showBody \? \(body \?\? null\) : null,/,
  );
  assert.match(ON_MESSAGE, /allowReply: preview\.allowReply,/);
  assert.match(ON_MESSAGE, /const preview = decide\(/);
  assert.match(
    ON_MESSAGE,
    /const osPreview = slogaToast \? decide\("os_toast"\) : preview;/,
  );
  assert.match(ON_MESSAGE, /image: osPreview\.showImage \? image : undefined,/);
  assert.match(ON_MESSAGE, /body: osPreview\.showBody \? body : undefined,/);
});

test("T3 with no body, a direct message's title is the sender-only one", () => {
  const decl = between(
    ON_MESSAGE,
    "    const titleFor = ",
    "\n\n    // Find image if applicable",
  );
  const t = (strings: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: strings }, ...values);
  const titleFor = run(`${decl}\nreturn titleFor;`, {
    channel: { type: "DirectMessage" },
    message: { username: "bob" },
    t,
  }) as (decision: { showBody: boolean }) => string;
  assert.equal(titleFor({ showBody: false }), "New message from bob");
  assert.equal(titleFor({ showBody: true }), "@bob");
});

// ---- T4: the setting and its switch -------------------------------------------

test("T4 the setting is registered like dm_preview, default false", () => {
  assert.match(SETTINGS, /\n {2}"notifications:timed_preview": boolean;\n/);
  assert.match(SETTINGS, /\n {2}"notifications:timed_preview": "boolean",\n/);
  // DEFAULT_VALUES and default(), both off
  assert.equal(
    SETTINGS.split('"notifications:timed_preview": false,').length - 1,
    2,
  );
  assert.doesNotMatch(SETTINGS, /"notifications:timed_preview": true/);
});

test("T4 the settings page switch reads and writes the setting", () => {
  assert.match(
    PAGE,
    /const showTimedText = \(\) =>\s*settings\.getValue\("notifications:timed_preview"\) === true;/,
  );
  assert.match(
    PAGE,
    /settings\.setValue\("notifications:timed_preview", !showTimedText\(\)\);/,
  );
  assert.match(PAGE, /action=\{<Checkbox checked=\{showTimedText\(\)\} \/>\}/);
  assert.match(PAGE, /onClick=\{toggleTimedText\}/);
});

test("T4 the switch shows only while the server takes timed messages", () => {
  // The one switch, inside the one Show that reads the server's advert
  const at = PAGE.indexOf("onClick={toggleTimedText}");
  const open = PAGE.lastIndexOf(
    "<Show when={ephemeralDmAdvertised() === true}>",
    at,
  );
  assert.ok(open > 0, "no Show on the advert before the switch");
  assert.ok(
    !PAGE.slice(open, at).includes("</Show>"),
    "the Show closes before the switch",
  );
  assert.match(
    PAGE,
    /import \{ ephemeralDmAdvertised \} from "@revolt\/client\/ephemeralDmFlag";/,
  );
});

test("T4 both strings are in the English catalog", () => {
  for (const text of [
    "Show text of disappearing messages",
    "When off, notifications for disappearing messages show only who sent them. When on, the text can stay in your device's notification history after the message disappears. Push notifications never include it.",
  ]) {
    const id = `msgid ${JSON.stringify(text)}\nmsgstr ${JSON.stringify(text)}\n`;
    assert.equal(PO.split(id).length - 1, 1, text);
  }
});
