/**
 * Run with:
 *
 *     node --conditions=browser --test components/i18n/protectedErrors.test.ts
 *
 * The protected-channel arms of `useError` (the `errors.ts` string chain,
 * S2 W4-5 lane L9), run for real:
 *
 *  E1 `ProtectedChannelResecuring`: only `reason === "owner_device_lost"`
 *     gets the owner-device copy; any other reason, or none, keeps the
 *     re-securing copy;
 *  E2 `RemovalReasonRequired` (S2 D40) gets the reason copy;
 *  E3 `ProtectedClientOutdated` (OR-4): the update copy only when `min` is a
 *     positive safe integer; any other body gets the generic copy;
 *  E4 `InSlowmode` (OR-21): never the protected "re-secured too many times"
 *     copy here (that is the owner's successor create, in the protected
 *     UI); the generic copy;
 *  E5 `DeviceCapReached` keeps the seat copy ("This member already has");
 *     the capacity screen's "This device can't open #channel yet" comes from
 *     the shield's own join refusal, never from this chain;
 *  E6 each of them is the text (so the msgid) `protectedCopy.ts` gives the
 *     protected UI for the same error;
 *  E7 each of those msgids is an active entry of the en catalog, msgstr =
 *     msgid (a msgid missing from the catalog renders as its hash);
 *  E9 S4 `ProtectHistoryMoved` and `HistoryLinkExists` (S4 W4-5 lane L9)
 *     resolve to non-empty, distinct copy, each in the en catalog;
 *  E10 no type in `PROTECTED_SERVER_ERROR_TYPES` lacks copy here, apart from
 *     the two this chain leaves generic on purpose (a set comparison);
 *  E11 the S2 strings of the protected block are unchanged;
 *  E12 S3 channel files: each type has the msgid the protected UI shows, no
 *     permission changes `MissingPermission` (an ordinary channel answers
 *     `UploadFiles` too, and its line is translated), only
 *     `protected_attachments` adds a `FeatureDisabled` line.
 *
 * `errors.ts` imports the lingui Solid macro, `@lingui/core` and stoat.js,
 * which only load inside the build. A module hook swaps them for stand-ins:
 * a `t` that fills in the values, an `en` locale and an empty `API`
 * namespace (errors.ts reads it as types only). The asserted text is the
 * source text with its values, not a catalog lookup; a msgid missing from
 * the catalog is the lingui gate's. `PROTECTED_ERRORS_FILE=<path>` loads
 * another copy of errors.ts (a known-bad control); it must fail.
 *
 * `errors.ts` also reads the send-refusal helpers through the
 * `@revolt/state` alias, which only the build resolves. The hook points that
 * one import at the real `draftSendError.ts` (plain constants and functions,
 * no store), so the chain runs with the shipped helpers.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const ERRORS_URL = process.env.PROTECTED_ERRORS_FILE
  ? pathToFileURL(process.env.PROTECTED_ERRORS_FILE).href
  : new URL("./errors.ts", import.meta.url).href;
const ERROR_DETAIL_URL = new URL("./errorDetail.ts", import.meta.url).href;
const COPY_URL = new URL("../client/protectedCopy.ts", import.meta.url).href;
const SHIELD_URL = new URL("../client/protectedShield.ts", import.meta.url)
  .href;
const DRAFT_SEND_ERROR_URL = new URL(
  "../state/stores/draftSendError.ts",
  import.meta.url,
).href;

const T_SOURCE = `function t(first, ...values) {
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
}`;

const STUBS: Record<string, string> = {
  "protectederrors-test:solid-macro": `${T_SOURCE}
export function useLingui() { return { t }; }`,
  "protectederrors-test:core-macro": `export ${T_SOURCE}`,
  "protectederrors-test:core": `export const i18n = { locale: "en" };`,
  "protectederrors-test:stoat": `export const API = {};`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === ERRORS_URL) {
      if (specifier === "@lingui-solid/solid/macro") {
        return { url: "protectederrors-test:solid-macro", shortCircuit: true };
      }
      if (specifier === "@lingui/core") {
        return { url: "protectederrors-test:core", shortCircuit: true };
      }
      if (specifier === "stoat.js") {
        return { url: "protectederrors-test:stoat", shortCircuit: true };
      }
      if (specifier === "./errorDetail") {
        return { url: ERROR_DETAIL_URL, shortCircuit: true };
      }
      if (specifier === "@revolt/state/stores/draftSendError") {
        return { url: DRAFT_SEND_ERROR_URL, shortCircuit: true };
      }
    }
    if (context.parentURL === COPY_URL && specifier === "@lingui/core/macro") {
      return { url: "protectederrors-test:core-macro", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (Object.prototype.hasOwnProperty.call(STUBS, url)) {
      return { format: "module", shortCircuit: true, source: STUBS[url] };
    }
    return nextLoad(url, context);
  },
});

const { useError }: typeof import("./errors.ts") = await import(ERRORS_URL);
const {
  clientReasonCopy,
  errorUiCopy,
  noticeCopy,
}: typeof import("../client/protectedCopy.ts") = await import(COPY_URL);
const {
  PROTECTED_SERVER_ERROR_TYPES,
  protectedNoticeForError,
}: typeof import("../client/protectedShield.ts") = await import(SHIELD_URL);

const translate = useError();

const RESECURING = "Re-securing this channel…";
/** One text for whoever reads it: the owner isn't told to wait for the owner. */
const OWNER_DEVICE_LOST =
  "Messages are paused until the owner restores this channel.";
const REASON_REQUIRED =
  "This member is protected from removal without a reason. Add a reason to continue.";
const OUTDATED = "Update Sloga to use this protected channel.";
const RESECURED_TOO_OFTEN =
  "This channel was re-secured too many times today. Try again later.";
const DEVICE_CAP = "This member already has 3 devices in this channel.";
const DEVICE_CAP_NO_MAX =
  "This member already has the maximum number of devices in this channel.";
/** The typed switch's `default` arm: a type with no copy of its own. */
const generic = (type: string) => `Uncaught Stoat error: ${type}`;

test("E1 ProtectedChannelResecuring: only owner_device_lost changes the copy", () => {
  assert.equal(
    translate({
      type: "ProtectedChannelResecuring",
      reason: "owner_device_lost",
    }),
    OWNER_DEVICE_LOST,
  );
  // as a JSON string too (login-style callers pass the raw body)
  assert.equal(
    translate(
      '{"type":"ProtectedChannelResecuring","reason":"owner_device_lost"}',
    ),
    OWNER_DEVICE_LOST,
  );
  for (const reason of [
    "pending_removal",
    "stale_seat_list",
    "OWNER_DEVICE_LOST",
    " owner_device_lost",
    "",
    7,
    null,
    true,
    ["owner_device_lost"],
  ]) {
    assert.equal(
      translate({ type: "ProtectedChannelResecuring", reason }),
      RESECURING,
      JSON.stringify(reason),
    );
  }
  assert.equal(translate({ type: "ProtectedChannelResecuring" }), RESECURING);
});

test("E2 RemovalReasonRequired gets the D40 reason copy", () => {
  assert.equal(translate({ type: "RemovalReasonRequired" }), REASON_REQUIRED);
  assert.equal(translate('{"type":"RemovalReasonRequired"}'), REASON_REQUIRED);
  // unknown extra fields change nothing
  assert.equal(
    translate({ type: "RemovalReasonRequired", reason: "x", max: 3 }),
    REASON_REQUIRED,
  );
});

test("E3 ProtectedClientOutdated: the update copy only for a positive safe integer min", () => {
  for (const min of [1, 2, 3, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    assert.equal(
      translate({ type: "ProtectedClientOutdated", min }),
      OUTDATED,
      String(min),
    );
  }
  for (const min of [
    0,
    -1,
    1.5,
    "2",
    null,
    true,
    [2],
    {},
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 53,
  ]) {
    assert.equal(
      translate({ type: "ProtectedClientOutdated", min }),
      generic("ProtectedClientOutdated"),
      String(min),
    );
  }
  assert.equal(
    translate({ type: "ProtectedClientOutdated" }),
    generic("ProtectedClientOutdated"),
  );
});

test("E4 InSlowmode keeps the generic copy here, never the protected wording (OR-21)", () => {
  for (const body of [
    { type: "InSlowmode", retry_after: 3600 },
    { type: "InSlowmode", retry_after: 5 },
    { type: "InSlowmode" },
  ]) {
    const text = translate(body);
    assert.notEqual(text, RESECURED_TOO_OFTEN);
    assert.equal(text, generic("InSlowmode"), JSON.stringify(body));
  }
});

test("E5 DeviceCapReached keeps the seat copy, never the capacity screen's", () => {
  assert.equal(translate({ type: "DeviceCapReached", max: 3 }), DEVICE_CAP);
  for (const max of [undefined, -1, 1.5, "3", null]) {
    assert.equal(
      translate({ type: "DeviceCapReached", max }),
      DEVICE_CAP_NO_MAX,
      String(max),
    );
  }
  for (const body of [
    { type: "DeviceCapReached", max: 3 },
    { type: "DeviceCapReached" },
  ]) {
    assert.ok(!translate(body).startsWith("This device can't open"));
  }
});

test("E6 the same text (msgid) as protectedCopy gives the protected UI", () => {
  const pairs: [unknown, string][] = [
    [{ type: "ProtectedChannelResecuring" }, noticeCopy("resecuring")],
    [{ type: "RemovalReasonRequired" }, noticeCopy("removal_reason_required")],
    [
      { type: "ProtectedClientOutdated", min: 2 },
      noticeCopy("client_outdated"),
    ],
    [{ type: "DeviceCapReached", max: 3 }, noticeCopy("device_cap_reached", 3)],
    [{ type: "DeviceCapReached" }, noticeCopy("device_cap_reached")],
  ];
  for (const [body, copy] of pairs) {
    assert.equal(translate(body), copy, JSON.stringify(body));
  }
  assert.notEqual(
    translate({ type: "InSlowmode", retry_after: 5 }),
    noticeCopy("resecured_too_often"),
  );
});

test("E7 every msgid of these arms is in the en catalog", () => {
  const en = readFileSync(
    new URL("./catalogs/en/messages.po", import.meta.url),
    "utf8",
  );
  for (const msgid of [
    RESECURING,
    OWNER_DEVICE_LOST,
    REASON_REQUIRED,
    OUTDATED,
    "This member already has {max} devices in this channel.",
    DEVICE_CAP_NO_MAX,
  ]) {
    const entry = `\nmsgid "${msgid}"\nmsgstr "${msgid}"\n`;
    assert.equal(en.split(entry).length - 1, 1, msgid);
  }
});

// Lane FXC (S2 live leg): the refusal is a save that didn't land, for any
// release cause (the live one was `access_lost`, not a server removal).
const REMOVED_REFUSED =
  "The seat list wasn't saved because it includes members who no longer have a seat.";

test("E8 SeatListNamesRemovedUsers: a refused save, the protected UI's refusal msgid", () => {
  for (const body of [
    { type: "SeatListNamesRemovedUsers", users: ["01USERREMOVEDA0000000000"] },
    '{"type":"SeatListNamesRemovedUsers","users":[]}',
    { type: "SeatListNamesRemovedUsers" },
  ]) {
    assert.equal(translate(body), REMOVED_REFUSED, JSON.stringify(body));
  }
  // The same msgid the owner UI shows when it can't name the users.
  assert.equal(
    errorUiCopy({
      kind: "notice",
      notice: "seat_list_names_removed_users",
      max: null,
      tag: "SeatListNamesRemovedUsers",
      users: ["01USERREMOVEDA0000000000"],
    }),
    REMOVED_REFUSED,
  );
  // Not the owner page's note (nothing failed there).
  assert.notEqual(
    noticeCopy("seat_list_names_removed_users"),
    translate({ type: "SeatListNamesRemovedUsers" }),
  );
  const en = readFileSync(
    new URL("./catalogs/en/messages.po", import.meta.url),
    "utf8",
  );
  for (const msgid of [
    REMOVED_REFUSED,
    "The seat list wasn't saved because it includes members who no longer have a seat: {list}",
    "Some members no longer have a seat. They'll be left off the next seat list you save.",
  ]) {
    const entry = `\nmsgid "${msgid}"\nmsgstr "${msgid}"\n`;
    assert.equal(en.split(entry).length - 1, 1, msgid);
  }
});

// S4 W4-5 (lane L9): the two S4 server types, the list comparison and the
// S2 pins.
const HISTORY_MOVED =
  "This channel is too busy to protect right now. Try again in a quiet moment.";
const LINK_EXISTS = "This was already done.";

test("E9 S4 ProtectHistoryMoved and HistoryLinkExists get their own copy", () => {
  for (const body of [
    { type: "ProtectHistoryMoved" },
    '{"type":"ProtectHistoryMoved"}',
    {
      type: "ProtectHistoryMoved",
      boundary: "01BOUNDARY000000000000000",
      max: 3,
    },
  ]) {
    assert.equal(translate(body), HISTORY_MOVED, JSON.stringify(body));
  }
  for (const body of [
    { type: "HistoryLinkExists" },
    '{"type":"HistoryLinkExists"}',
    { type: "HistoryLinkExists", feature: "protected_channels" },
  ]) {
    assert.equal(translate(body), LINK_EXISTS, JSON.stringify(body));
  }
  const moved = translate({ type: "ProtectHistoryMoved" });
  const exists = translate({ type: "HistoryLinkExists" });
  assert.ok(moved.trim().length > 0);
  assert.ok(exists.trim().length > 0);
  assert.notEqual(moved, exists);
  assert.notEqual(moved, generic("ProtectHistoryMoved"));
  assert.notEqual(exists, generic("HistoryLinkExists"));
  // The busy line is the msgid the protected UI shows once its retries ran out.
  assert.equal(moved, clientReasonCopy("protect_busy"));
  const en = readFileSync(
    new URL("./catalogs/en/messages.po", import.meta.url),
    "utf8",
  );
  for (const msgid of [HISTORY_MOVED, LINK_EXISTS]) {
    const entry = `\nmsgid "${msgid}"\nmsgstr "${msgid}"\n`;
    assert.equal(en.split(entry).length - 1, 1, msgid);
  }
});

/**
 * The listed types this chain leaves on the generic copy, on purpose:
 * `InSlowmode` (OR-21, E4) and `MlsCallFull` (a call refusal, shown by the
 * call UI; no S4 change). Any other listed type must have copy.
 */
const GENERIC_ON_PURPOSE = ["InSlowmode", "MlsCallFull"];

/** A well-formed body for the types whose copy depends on a field. */
const WELL_FORMED: Record<string, object> = {
  ProtectedClientOutdated: { type: "ProtectedClientOutdated", min: 2 },
  FeatureDisabled: { type: "FeatureDisabled", feature: "protected_channels" },
};

test("E10 every type in PROTECTED_SERVER_ERROR_TYPES has copy, apart from the two generic ones", () => {
  assert.ok(PROTECTED_SERVER_ERROR_TYPES.length >= 15);
  const lacking: string[] = [];
  const texts = new Map<string, string>();
  for (const type of PROTECTED_SERVER_ERROR_TYPES) {
    const text = translate(WELL_FORMED[type] ?? { type });
    assert.equal(typeof text, "string", type);
    if (text.trim().length === 0 || text === generic(type)) lacking.push(type);
    else texts.set(type, text);
  }
  assert.deepEqual([...lacking].sort(), [...GENERIC_ON_PURPOSE].sort());
  // No copy names the wire type, and no two types share one line.
  for (const [type, text] of texts) {
    assert.ok(!text.includes(type), type);
  }
  assert.equal(new Set(texts.values()).size, texts.size);
  // The well-formed table names listed types only.
  const listed = PROTECTED_SERVER_ERROR_TYPES as readonly string[];
  for (const type of [...Object.keys(WELL_FORMED), ...GENERIC_ON_PURPOSE]) {
    assert.ok(listed.includes(type), type);
  }
});

test("E11 the S2 strings of the protected block are unchanged", () => {
  const pins: [unknown, string][] = [
    [{ type: "ProtectedChannelResecuring" }, RESECURING],
    [
      { type: "ProtectedChannelResecuring", reason: "owner_device_lost" },
      OWNER_DEVICE_LOST,
    ],
    [
      { type: "NotSeated" },
      "You don't have a seat in this protected channel. Ask the owner for a seat.",
    ],
    [
      { type: "SeatCapReached" },
      "All seats are in use. Released seats count for 14 days.",
    ],
    [
      { type: "SeatCapReached", max: 25 },
      "All 25 seats are in use. Released seats count for 14 days.",
    ],
    [{ type: "DeviceCapReached", max: 3 }, DEVICE_CAP],
    [{ type: "DeviceCapReached" }, DEVICE_CAP_NO_MAX],
    [{ type: "ChannelProtected" }, "Not available in protected channels."],
    [
      { type: "ProtectedFieldRefused" },
      "This message couldn't be sent securely.",
    ],
    [{ type: "SeatListNamesRemovedUsers" }, REMOVED_REFUSED],
    [{ type: "RemovalReasonRequired" }, REASON_REQUIRED],
    [{ type: "ProtectedClientOutdated", min: 2 }, OUTDATED],
    [
      { type: "FeatureDisabled", feature: "protected_channels" },
      "Protected channels are unavailable right now.",
    ],
    [
      { type: "FeatureDisabled", feature: "e2ee" },
      "Encrypted messaging is unavailable right now.",
    ],
    [
      { type: "FeatureDisabled", feature: "history_setting" },
      "This feature is currently disabled.",
    ],
    [{ type: "FeatureDisabled" }, "This feature is currently disabled."],
    [{ type: "DuplicateNonce" }, "This has already been sent."],
    [{ type: "InSlowmode" }, generic("InSlowmode")],
    [{ type: "MlsCallFull", max: 100 }, generic("MlsCallFull")],
  ];
  for (const [body, text] of pins) {
    assert.equal(translate(body), text, JSON.stringify(body));
  }
});

test("E12 S3 channel files: the protected UI's msgids, and nothing else moves", () => {
  const pairs: [object, string][] = [
    [{ type: "ProtectedBlobInvalid" }, noticeCopy("files_send_failed")],
    [
      { type: "ProtectedStorageFull", used: 1, allowance: 2 },
      // Without the channel at hand: true of a channel's own storage and of
      // the one the channels of a Protected server share
      "The file storage here is full.",
    ],
    [
      { type: "ProtectedStorageShareFull", used: 1, max_share: 2 },
      "You've used your share of the file storage here.",
    ],
    [
      { type: "FeatureDisabled", feature: "protected_attachments" },
      noticeCopy("files_unavailable"),
    ],
  ];
  for (const [body, copy] of pairs) {
    assert.equal(translate(body), copy);
    assert.equal(translate(JSON.stringify(body)), copy);
    assert.ok(copy.trim().length > 0);
  }
  assert.equal(new Set(pairs.map((x) => x[1])).size, pairs.length);
  // every permission keeps the general copy; the protected wording of
  // `UploadFiles` is the protected UI's alone
  const GENERAL = "You do not have permission to do this.";
  for (const permission of [
    "UploadFiles",
    "SendMessage",
    "uploadfiles",
    "",
    7,
    undefined,
  ]) {
    const body = { type: "MissingPermission", permission };
    assert.equal(translate(body), GENERAL);
    assert.equal(translate(JSON.stringify(body)), GENERAL);
  }
  assert.equal(
    errorUiCopy(
      protectedNoticeForError(
        { type: "MissingPermission", permission: "UploadFiles" },
        { op: "send" },
      ),
    ),
    noticeCopy("files_not_permitted"),
  );
  assert.notEqual(noticeCopy("files_not_permitted"), GENERAL);
  // ...and that msgid is translated, the protected one is English only
  const po = (locale: string) =>
    readFileSync(
      new URL(`./catalogs/${locale}/messages.po`, import.meta.url),
      "utf8",
    );
  const translated = readdirSync(new URL("./catalogs/", import.meta.url), {
    withFileTypes: true,
  }).filter(
    (d) =>
      d.isDirectory() &&
      new RegExp(`\nmsgid "${GENERAL}"\nmsgstr "(?!${GENERAL})[^"]+"`).test(
        po(d.name),
      ),
  );
  assert.ok(translated.length > 0, "a locale translates the general line");
  assert.equal(
    translate({ type: "MissingUserPermission", permission: "UploadFiles" }),
    "You do not have permission to do this.",
  );
  assert.equal(
    translate({ type: "FeatureDisabled", feature: "attachments" }),
    "This feature is currently disabled.",
  );
});
