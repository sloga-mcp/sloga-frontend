// Spec for the Protected channel settings page (W4 lane C11, plan D7, D13,
// D17, product choices 3 and 4; design 6.3, 6.4, 7.2), run with Node's
// built-in runner from packages/client:
//   node --conditions=browser --test components/app/interface/settings/channel/protected/protectedSettings.scan.test.ts
//
// The page files import Solid, lingui and the UI kit, so Node cannot load
// them. Their rules sit in marked regions (`// protected-pure:begin` ..
// `// protected-pure:end`) with no imports; this spec cuts them out,
// strips the types with Node's own stripper and runs the real source. The
// wiring is checked by scanning the files.
//
//  S1  registry: the "protected" entry and page arm are owner-gated by the
//      same predicate, and the page re-checks it (C-C11a);
//  S2  eligibility: server owner of a server text channel only; voice and
//      announcement channels only when already protected (C-C11a);
//  S3  "Protect this channel" needs the flag, capability, no history, an
//      entitlement and a known device cap; it is rendered only when
//      offered (C-C11b);
//  S4  a null cap is unknown, never 0 and never unlimited (C-C11c);
//  S5  the Webhooks tab and page are hidden on protected-or-pinned
//      channels (C-C11d);
//  S6  unseat = setSeats without that user, owner kept first; no modal;
//  S11 Remove only arms an inline confirm naming the member and the
//      14-day cooldown; only its affirmative button unseats (W4c#4,
//      C-C11e);
//  S7  a publish in flight disables Add and Remove and shows C0 progress;
//  S8  errors via protectedNoticeForError({op: "owner"}) + errorUiCopy;
//      onConfirm rejects so the picker shows the notice; never .message;
//  S9  the only raw request is a read-only seats GET; device caps come
//      from the seats read or the flag, never invented;
//  S10 C0 copy, no handover UI, no blank-page traps;
//  S12 W4d (W2 C1): a user the server removed whom the signed list still
//      names is never in the picker's `current` (C-SET1);
//  S13 W4d: "Remove seat" never submits a list naming another
//      server-removed user (C-SET2); they show read-only;
//  S14 W4d: a `SeatListNamesRemovedUsers` refusal leaves exactly those
//      users off the next list and re-reads; it never resubmits (C-SET3);
//  S15 W4d N3: "removed" needs positive evidence (cooling, or a same-list
//      refusal), never mere absence (C-N3a/b); the Remove-seat confirm
//      names everyone else the submitted list drops.
//  S16 S1-final F2: the tab and page stay invisible while the feature is
//      dark: shown only with the D13 flag on or a protected/pinned
//      channel, and always only to the owner (C-F2a/b/c).
//  S17-S27 S2 (D39 / D40 / R27 / F3, lanes U9 + U10): released seats with
//      their cause, the cap clamp, "Update the list", Removal waiting /
//      Finish now, the device column, the revoked-owner-devices banner,
//      reason refusals before the notice, "Discard this change", the
//      unseat reason re-sending the stored change, the shared policy and
//      the seat picker's msgids.
//  S28-S33 S4 (lane U5; design 9.5, 4.9 "S4"): a channel with messages is
//      offered only with the history setting on; the protect call carries
//      opts only then and a wipe only from the form's own tick; the history
//      setting and the wipe each have one call site; the rules themselves
//      are `protectedHistorySettings.ts` (own spec beside this one).
//  S34-S35 W4 fix round: a protect that went through with the members or
//      the ticked wipe left out is a status line, never the error, and the
//      picker is not told it failed; the page asks the bridge for a verify
//      through the pure once-per-channel rule and nowhere else.
//
// Point `PROTECTED_SETTINGS_FILE`, `PROTECTED_SEAT_LIST_FILE` or
// `PROTECTED_CHANNEL_SETTINGS_FILE` at another copy (a known-bad control)
// to check that instead; it must fail.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (env: string, fallback: string) =>
  readFileSync(process.env[env] || join(here, fallback), "utf8");

const pageSource = read(
  "PROTECTED_SETTINGS_FILE",
  "ProtectedChannelSettings.tsx",
);
const listSource = read("PROTECTED_SEAT_LIST_FILE", "SeatList.tsx");
const registrySource = read(
  "PROTECTED_CHANNEL_SETTINGS_FILE",
  "../../ChannelSettings.tsx",
);

const BEGIN = "// protected-pure:begin";
const END = "// protected-pure:end";

/** Drop comments (block, JSX block and whole-line) so prose never counts. */
function code(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const PAGE = code(pageSource);
const LIST = code(listSource);
const REGISTRY = code(registrySource);

/** Source before the pure region (the component and its helpers). */
function componentPart(src: string): string {
  const to = src.indexOf(BEGIN);
  assert.ok(to !== -1, "protected-pure region missing");
  return code(src.slice(0, to));
}
const PAGE_BODY = componentPart(pageSource);
const LIST_BODY = componentPart(listSource);

/**
 * The page region's rules from `protectedStaffGrant.ts` (staff-owner plan
 * C5: one copy, imported by the page outside its region). Point
 * `PROTECTED_STAFF_GRANT_FILE` at another copy to check that instead.
 */
const STAFF_GRANT_FILE =
  process.env.PROTECTED_STAFF_GRANT_FILE ||
  join(here, "../../../../../client/protectedStaffGrant.ts");
const STAFF_GRANT_IMPORTS: Record<string, string> = {
  page: "deviceCapForProtect, paidSource, STAFF_GRANT_SLOT_CAP",
};

async function loadRegion<T>(src: string, tag: string): Promise<T> {
  const from = src.indexOf(BEGIN);
  const to = src.indexOf(END);
  assert.ok(from !== -1 && to > from, `${tag}: protected-pure region missing`);
  const region = src.slice(from, to);
  assert.ok(
    !/^\s*import\s/m.test(region),
    `${tag}: the region must not import`,
  );
  const shared = STAFF_GRANT_IMPORTS[tag];
  const js =
    (shared
      ? `import { ${shared} } from ${JSON.stringify(pathToFileURL(STAFF_GRANT_FILE).href)};\nexport { deviceCapForProtect };\n`
      : "") + stripTypeScriptTypes(region, { mode: "strip" });
  const dir = mkdtempSync(join(tmpdir(), "w4c1-C11-"));
  const out = join(dir, `${tag}.mjs`);
  writeFileSync(out, js);
  return (await import(pathToFileURL(out).href)) as T;
}

interface PageRules {
  protectedSettingsEligible(i: Record<string, unknown>): boolean;
  channelHasMessages(v: unknown): boolean;
  deviceCapForProtect(a: unknown, b: unknown): number | null;
  protectReadWanted(i: Record<string, unknown>): boolean;
  protectAvailability(
    i: Record<string, unknown>,
  ):
    | { ok: true; slotCap: number; deviceCap: number; withHistory?: true }
    | { ok: false; block: string };
  parseSeatsBody(b: unknown): unknown;
  seatsOver<T>(snap: T, fresh: { basis: unknown; body: T } | null): T;
  refusedFor(
    r: { channelId: string; listBody: string; users: string[] } | null,
    channelId: string,
    listBody: unknown,
  ): readonly string[];
  removedUsersOfRefusal(ui: unknown): string[] | null;
}
interface ListRules {
  seatCount(v: unknown): number | null;
  seatRows(
    seats: unknown,
    ownerId: string,
    removed?: string[],
  ): { userId: string; owner: boolean; withoutAccess: boolean }[];
  serverRemovedSeatIds(
    r: Record<string, unknown>,
    ownerId: string,
    reported?: readonly string[],
  ): string[];
  editableSeatIds(r: Record<string, unknown>, removed: string[]): string[];
  leftOffBesides(
    r: Record<string, unknown>,
    ownerId: string,
    removed: string[],
    target: string,
  ): string[];
  deviceCapLine(v: unknown): { kind: string; max?: number };
  coolingRows(c: unknown): { userId: string; until: string | null }[];
  listSeatIds(body: unknown): string[] | null;
  currentSeatIds(r: Record<string, unknown>): string[];
  ownerFirst(ids: string[], owner: string): string[];
  seatsAfterRemoval(
    current: string[],
    owner: string,
    target: string,
  ): string[] | null;
}

const pageRules = loadRegion<PageRules>(pageSource, "page");
const listRules = loadRegion<ListRules>(listSource, "list");

/** The ChannelSettings entry object with `id: "<id>"`. */
function entry(id: string): string {
  const at = REGISTRY.indexOf(`id: "${id}",`);
  assert.ok(at !== -1, `entry ${id} missing`);
  const from = REGISTRY.lastIndexOf("{", REGISTRY.lastIndexOf("hidden:", at));
  const to = REGISTRY.indexOf("},", at);
  return REGISTRY.slice(from, to);
}

/** The ChannelSettings `case "<id>":` arm of `render`. */
function arm(id: string): string {
  const at = REGISTRY.indexOf(`case "${id}":`);
  assert.ok(at !== -1, `render arm ${id} missing`);
  const to = REGISTRY.indexOf("case ", at + 6);
  const end = REGISTRY.indexOf("default:", at);
  return REGISTRY.slice(at, to === -1 || end < to ? end : to);
}

const OWNER = {
  type: "TextChannel",
  serverId: "S1",
  voice: false,
  announcement: false,
  protectedOrPinned: false,
  ownerId: "U_OWNER",
  selfId: "U_OWNER",
};

const READY = {
  flagEnabled: true,
  capable: true,
  tauriE2eeOff: false,
  selfPrivileged: false,
  hasMessages: false,
  seats: { slot_cap: 10, entitlement_device_cap: 5 },
  defaultDeviceCap: 3,
};

describe("protected channel settings (C11)", () => {
  it("S1 registry entry and page arm are owner-gated; the page re-checks", () => {
    assert.match(
      REGISTRY,
      /import \{\s*ProtectedChannelSettings,\s*protectedSettingsVisibleFor,\s*\} from "\.\/channel\/protected\/ProtectedChannelSettings";/,
    );
    // Both through the F2 tab gate (owner rule inside it, S16).
    const e = entry("protected");
    assert.match(e, /hidden: !protectedTabShown\(channel, client\(\)\),/);
    assert.match(e, /title: settingsCopy\.title\(\),/);
    const a = arm("protected");
    assert.match(
      a,
      /return protectedTabShown\(channel, client\(\)\) \? \(\s*<ProtectedChannelSettings channel=\{channel\} \/>\s*\) : null;/,
    );
    assert.equal(
      (REGISTRY.match(/<ProtectedChannelSettings\b/g) ?? []).length,
      1,
      "the page is rendered from the gated arm only",
    );
    // The page itself: everything under the same predicate.
    assert.match(
      PAGE_BODY,
      /const eligible = \(\) => protectedSettingsVisibleFor\(props\.channel, client\(\)\);/,
    );
    assert.match(
      PAGE_BODY,
      /<Show\s+when=\{eligible\(\)\}\s+fallback=\{<Notice role="alert">\{settingsCopy\.ownerOnly\(\)\}<\/Notice>\}\s*>/,
    );
    assert.match(PAGE_BODY, /selfId: client\?\.user\?\.id,/);
    assert.match(PAGE_BODY, /ownerId: channel\.server\?\.ownerId,/);
    // Every owner flow re-checks too.
    assert.match(
      PAGE_BODY,
      /if \(!a\.ok \|\| !api \|\| owner === null \|\| !eligible\(\)\)/,
    );
    assert.match(PAGE_BODY, /const canChangeSeats = \(\) =>\s*eligible\(\) &&/);
  });

  it("S2 eligibility: the server owner of a server text channel only", async () => {
    const r = await pageRules;
    assert.equal(r.protectedSettingsEligible(OWNER), true);
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, selfId: "U_OTHER" }),
      false,
      "non-owner",
    );
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, selfId: undefined }),
      false,
    );
    assert.equal(
      r.protectedSettingsEligible({
        ...OWNER,
        ownerId: undefined,
        selfId: undefined,
      }),
      false,
      "unknown owner never matches an unknown self",
    );
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, ownerId: "", selfId: "" }),
      false,
    );
    for (const type of [
      "Thread",
      "Forum",
      "Group",
      "DirectMessage",
      "SavedMessages",
    ]) {
      assert.equal(
        r.protectedSettingsEligible({ ...OWNER, type }),
        false,
        type,
      );
    }
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, serverId: undefined }),
      false,
    );
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, voice: true }),
      false,
      "voice",
    );
    assert.equal(
      r.protectedSettingsEligible({ ...OWNER, announcement: true }),
      false,
      "announcement",
    );
    // Already protected/pinned: the owner keeps the page (to unseat).
    assert.equal(
      r.protectedSettingsEligible({
        ...OWNER,
        voice: true,
        protectedOrPinned: true,
      }),
      true,
    );
    assert.equal(
      r.protectedSettingsEligible({
        ...OWNER,
        protectedOrPinned: true,
        selfId: "U_OTHER",
      }),
      false,
      "protected does not bypass the owner check",
    );
    assert.match(PAGE, /voice: channel\.isVoice,/);
    assert.match(PAGE, /announcement: channel\.isAnnouncement === true,/);
    assert.match(
      PAGE,
      /protectedOrPinned: client\?\.isProtectedChannel\(channel\.id\) === true,/,
    );
  });

  it("S3 protect is offered only with the flag, capability, no history and an entitlement", async () => {
    const r = await pageRules;
    assert.deepEqual(r.protectAvailability(READY), {
      ok: true,
      slotCap: 10,
      deviceCap: 5,
    });
    const block = (over: Record<string, unknown>) => {
      const a = r.protectAvailability({ ...READY, ...over });
      return a.ok ? "OFFERED" : a.block;
    };
    assert.equal(block({ flagEnabled: false }), "flag_off");
    assert.equal(block({ flagEnabled: undefined }), "flag_off");
    assert.equal(block({ capable: false }), "not_available");
    assert.equal(block({ capable: false, tauriE2eeOff: true }), "enable_e2ee");
    // Staff owner (staff-owner plan D4): offered through the one click with
    // the grant's seats, an entitlement or not; never over a paid one.
    const STAFF = { ...READY, selfPrivileged: true };
    assert.deepEqual(r.protectAvailability(STAFF), {
      ok: true,
      slotCap: 100,
      deviceCap: 5,
      staff: true,
    });
    assert.deepEqual(
      r.protectAvailability({
        ...STAFF,
        seats: { slot_cap: null, entitlement_device_cap: null },
      }),
      { ok: true, slotCap: 100, deviceCap: 3, staff: true },
      "no entitlement yet: the grant makes one",
    );
    for (const entitlement_source of ["Prot", "Crowdfund"]) {
      assert.equal(
        block({
          selfPrivileged: true,
          seats: {
            slot_cap: 10,
            entitlement_device_cap: 5,
            entitlement_source,
          },
        }),
        "paid_entitlement",
      );
    }
    assert.equal(
      block({
        selfPrivileged: true,
        seats: { slot_cap: 10, entitlement_source: "AdminGrant" },
        defaultDeviceCap: null,
      }),
      "no_device_cap",
    );
    assert.equal(
      block({ selfPrivileged: true, flagEnabled: false }),
      "flag_off",
    );
    assert.equal(
      block({ selfPrivileged: true, capable: false }),
      "not_available",
    );
    assert.equal(block({ selfPrivileged: true, seats: null }), "loading");
    assert.equal(
      block({ selfPrivileged: true, seats: "failed" }),
      "load_failed",
    );
    assert.equal(
      block({ selfPrivileged: true, hasMessages: true }),
      "has_messages",
    );
    assert.equal(block({ hasMessages: true }), "has_messages");
    assert.equal(block({ seats: null }), "loading");
    assert.equal(block({ seats: "loading" }), "loading");
    assert.equal(block({ seats: "failed" }), "load_failed");
    assert.equal(
      block({ seats: { slot_cap: null, entitlement_device_cap: null } }),
      "no_entitlement",
    );
    assert.equal(r.channelHasMessages("01HX"), true);
    assert.equal(r.channelHasMessages(undefined), false);
    assert.equal(r.channelHasMessages(null), false);
    // The read happens only when it can matter.
    assert.equal(r.protectReadWanted(READY), true);
    assert.equal(r.protectReadWanted({ ...READY, flagEnabled: false }), false);
    assert.equal(r.protectReadWanted({ ...READY, capable: false }), false);
    assert.equal(r.protectReadWanted({ ...READY, hasMessages: true }), false);
    // A staff owner reads too: the source decides the one click (D4).
    assert.equal(r.protectReadWanted({ ...READY, selfPrivileged: true }), true);
    // The button lives only in the offered arm; both openers re-check.
    const offered = PAGE_BODY.indexOf("<Match when={availability().ok}>");
    const button = PAGE_BODY.indexOf("{settingsCopy.protectButton()}");
    assert.ok(
      offered !== -1 && button > offered,
      "button outside the offered arm",
    );
    assert.equal(
      (PAGE_BODY.match(/settingsCopy\.protectButton\(\)/g) ?? []).length,
      1,
    );
    assert.match(
      PAGE_BODY,
      /if \(!a\.ok \|\| busy\(\) \|\| !eligible\(\)\) return;/,
    );
    assert.match(PAGE_BODY, /flagEnabled: flag\(\)\.enabled,/);
    // One-way warning (C0) next to the button and in the confirm step.
    assert.equal(
      (
        PAGE_BODY.match(
          /<Warning>\{settingsCopy\.protectConfirmBody\(\)\}<\/Warning>/g,
        ) ?? []
      ).length,
      2,
    );
    assert.match(PAGE_BODY, /settingsCopy\.protectConfirmTitle\(\)/);
  });

  it("S4 a null cap is unknown: never 0, never unlimited", async () => {
    const p = await pageRules;
    const l = await listRules;
    assert.equal(l.seatCount(null), null);
    assert.equal(l.seatCount(undefined), null);
    assert.equal(l.seatCount(-1), null);
    assert.equal(l.seatCount(1.5), null);
    assert.equal(l.seatCount("5"), null);
    assert.equal(l.seatCount(0), 0);
    assert.equal(l.seatCount(7), 7);
    assert.deepEqual(l.deviceCapLine(null), { kind: "unknown" });
    assert.deepEqual(l.deviceCapLine(0), { kind: "unlimited" });
    assert.deepEqual(l.deviceCapLine(4), { kind: "max", max: 4 });
    // Seats used: the server's count (never a cap); its fallback is the
    // shared policy's (S18; `seatsUsedOf` gave way to `seatUsedCount`).
    assert.match(
      LIST_BODY,
      /const used = \(\) =>\s*seatCount\(props\.seats\.seats_used\) \?\?\s*seatUsedCount\(/,
    );
    // Device cap for the genesis list: entitlement, else flag default.
    assert.equal(p.deviceCapForProtect(5, 3), 5);
    assert.equal(p.deviceCapForProtect(0, 3), 0, "0 = unlimited is a real cap");
    assert.equal(p.deviceCapForProtect(null, 3), 3);
    assert.equal(p.deviceCapForProtect(null, null), null, "never invented");
    const none = p.protectAvailability({
      ...READY,
      seats: { slot_cap: 10, entitlement_device_cap: null },
      defaultDeviceCap: null,
    });
    assert.deepEqual(none, { ok: false, block: "no_device_cap" });
    // Rendering: the unknown line for a null slot cap, never seatsUsed(…, 0).
    assert.match(
      LIST_BODY,
      /const cap = slotCap\(\);\s*return cap === null\s*\? unknownCapLine\(used\(\)\)\s*: settingsCopy\.seatsUsed\(used\(\), cap\);/,
    );
    // The server's cap is never read as the channel's own
    assert.match(
      LIST_BODY,
      /const usedLine = \(\) => \{\s*if \(props\.channel\.server\?\.protectedMode\) return seatCopy\.inChannel\(used\(\)\);/,
    );
    assert.match(LIST_BODY, />\s*\{usedLine\(\)\}\s*<\/span>/);
    assert.equal(LIST_BODY.split("settingsCopy.seatsUsed(").length, 2);
    assert.match(
      LIST_BODY,
      /const slotCap = \(\) => seatCount\(props\.seats\.slot_cap\);/,
    );
    assert.match(
      LIST_BODY,
      /const device = \(\) => deviceCapLine\(props\.seats\.device_cap\);/,
    );
    assert.doesNotMatch(LIST + PAGE, /\?\? 0\b/, "no null-to-0 fallback");
    // The picker gets the nullable cap as-is.
    assert.match(PAGE_BODY, /slotCap: seatCount\(s\.slot_cap\),/);
  });

  it("S5 Webhooks are hidden on protected-or-pinned channels", () => {
    const e = entry("webhooks");
    assert.match(e, /client\(\)\.isProtectedChannel\(channel\.id\) \|\|/);
    assert.match(
      arm("webhooks"),
      /return client\(\)\.isProtectedChannel\(channel\.id\) \? null : \(\s*<WebhooksList channel=\{channel\} \/>\s*\);/,
    );
    assert.match(
      REGISTRY,
      /const client = useClient\(\);\s*\n\s*return \{\s*context: channel,/,
    );
  });

  it("S11 Remove arms an inline confirm; only its affirmative unseats", () => {
    // Exactly one call into the page's unseat, inside the confirm block.
    assert.equal(
      (LIST_BODY.match(/props\.onRemove\(/g) ?? []).length,
      1,
      "one onRemove call site",
    );
    const from = LIST_BODY.indexOf("const confirm = (");
    const to = LIST_BODY.indexOf("</Confirm>", from);
    assert.ok(from !== -1 && to > from, "inline confirm block missing");
    const block = LIST_BODY.slice(from, to);
    assert.match(block, /confirmId\(\) === row\.userId/);
    assert.match(
      block,
      /variant="_error"\s*isDisabled=\{props\.disabled\}\s*onPress=\{\(\) => \{\s*setConfirmId\(null\);\s*props\.onRemove\(row\.userId\);\s*\}\}/,
    );
    assert.match(
      block,
      /onPress=\{\(\) => setConfirmId\(null\)\}\s*>\s*<Trans>Cancel<\/Trans>/,
    );
    assert.match(block, /\{removeConfirmLine\(who\(\)\.inText\)\}/);
    // The row's Remove only arms the confirm.
    assert.match(
      LIST_BODY,
      /isDisabled=\{props\.disabled\}\s*onPress=\{\(\) => setConfirmId\(row\.userId\)\}/,
    );
    assert.match(LIST_BODY, /confirmId\(\) !== row\.userId/);
    // The copy names the member and states the 14-day cooldown.
    const line = LIST_BODY.match(
      /const removeConfirmLine = \(name: string\) =>\s*t`([^`]*)`/,
    );
    assert.ok(line, "removeConfirmLine missing");
    assert.match(line[1], /\$\{name\}/);
    assert.match(line[1], /14 days/);
  });

  it("S6 unseat drops only that user, keeps the owner first, no modal", async () => {
    const l = await listRules;
    assert.deepEqual(l.seatsAfterRemoval(["O", "A", "B"], "O", "A"), [
      "O",
      "B",
    ]);
    assert.deepEqual(l.seatsAfterRemoval(["A", "O", "B"], "O", "B"), [
      "O",
      "A",
    ]);
    assert.equal(
      l.seatsAfterRemoval(["O", "A"], "O", "O"),
      null,
      "owner stays",
    );
    assert.equal(l.seatsAfterRemoval(["O", "A"], "O", "Z"), null, "not seated");
    assert.deepEqual(l.ownerFirst(["A", "O", "A", ""], "O"), ["O", "A"]);
    const body =
      "sloga-seat-list-v1\nv:1\nchannel_id:C\nversion:2\ndevice_cap:5\nissued_at:1\nsigner_user_id:O\nsigner_device_id:d\nseats:A,B,O";
    assert.deepEqual(l.listSeatIds(body), ["A", "B", "O"]);
    assert.equal(l.listSeatIds("nope"), null);
    assert.deepEqual(
      l.currentSeatIds({ list: { body }, seats: [{ user_id: "X" }] }),
      ["A", "B", "O"],
      "the signed list wins over the rows",
    );
    assert.deepEqual(
      l.currentSeatIds({
        list: null,
        seats: [{ user_id: "X" }, { user_id: "X" }],
      }),
      ["X"],
    );
    // Rows: owner first, withoutAccess only for non-owners with the flag.
    assert.deepEqual(
      l.seatRows(
        [
          { user_id: "A", seated_without_access: true },
          { user_id: "O", seated_without_access: true },
          { user_id: "A" },
          { user_id: 5 },
        ],
        "O",
      ),
      [
        { userId: "O", owner: true, withoutAccess: false },
        { userId: "A", owner: false, withoutAccess: true },
      ],
    );
    assert.deepEqual(l.coolingRows([{ user_id: "C", cooldown_until: "bad" }]), [
      { userId: "C", until: null },
    ]);
    assert.equal(l.coolingRows(null).length, 0);
    // Wiring: Remove → seatsAfterRemoval → setSeats; never on the owner row.
    // W4d: from the editable seats (S13), no longer `currentSeatIds(s)`.
    assert.match(
      PAGE_BODY,
      /const next = seatsAfterRemoval\(editableIds\(\), owner, userId\);/,
    );
    assert.match(PAGE_BODY, /void runSetSeats\(next, false\);/);
    assert.equal(
      (LIST_BODY.match(/!row\.owner &&\s*!props\.hideRemove &&/g) ?? []).length,
      2,
      "Remove and its confirm are never on the owner row",
    );
    assert.doesNotMatch(
      PAGE_BODY + LIST_BODY,
      /openModal\(\{\s*type: "(?!protected_seat_picker)/,
      "no other dialog",
    );
    // seated_without_access is highlighted with copy.
    assert.match(
      LIST_BODY,
      /data-without-access=\{row\.withoutAccess \|\| undefined\}/,
    );
    assert.match(LIST_BODY, /<Show when=\{row\.withoutAccess\}>/);
  });

  it("S7 a publish in flight disables Add and Remove and shows progress", () => {
    assert.match(
      PAGE_BODY,
      /const busy = \(\) => view\(\)\?\.publishInFlight === true \|\| pending\(\) !== null;/,
    );
    assert.match(
      PAGE_BODY,
      /<Show when=\{busy\(\)\}>[\s\S]*?\{savingHistory\(\)\s*\? settingsCopy\.savingHistory\(\)\s*: settingsCopy\.publishInFlight\(\)\}/,
    );
    // Also in a page opened while it is still being saved.
    assert.match(
      PAGE_BODY,
      /const savingHistory = \(\) =>\s*view\(\)\?\.savingHistory === true \|\| pending\(\) === "history";/,
    );
    assert.match(
      PAGE_BODY,
      /isDisabled=\{busy\(\)\}\s*onPress=\{openSeatPicker\}/,
    );
    assert.match(PAGE_BODY, /disabled=\{busy\(\)\}\s*onRemove=\{removeSeat\}/);
    assert.match(LIST_BODY, /isDisabled=\{props\.disabled\}/);
    assert.match(
      PAGE_BODY,
      /if \(!s \|\| busy\(\) \|\| !canAddSeats\(\)\) return;/,
    );
    assert.match(
      PAGE_BODY,
      /if \(!s \|\| owner === null \|\| busy\(\) \|\| !canChangeSeats\(\)\) return;/,
    );
    // Growth is flag-gated (D13); removal is not.
    assert.match(
      PAGE_BODY,
      /const canAddSeats = \(\) => canChangeSeats\(\) && flag\(\)\.enabled === true;/,
    );
    assert.doesNotMatch(
      PAGE_BODY.slice(
        PAGE_BODY.indexOf("const canChangeSeats"),
        PAGE_BODY.indexOf("const canAddSeats"),
      ),
      /flag\(\)/,
      "removal must not depend on the flag",
    );
    assert.match(PAGE_BODY, /\{settingsCopy\.protecting\(\)\}/);
  });

  it("S8 errors via protectedNoticeForError + errorUiCopy; onConfirm rejects", () => {
    assert.match(
      PAGE_BODY,
      /return protectedNoticeForError\(err, \{ op: "owner" \}\);/,
    );
    // W4d: the removed-users copy names who was left off when it can. S2
    // F2: the failure rides along (a client reason with its own copy, such
    // as authority_needs_v2, replaces the catch-all notice).
    assert.match(
      PAGE_BODY,
      /return errorUiCopy\(ui, \{\s*removedUserNames: displayNames,\s*signing,\s*failure: err,\s*sharedPool: props\.channel\.server\?\.protectedMode === true,\s*\}\);/,
    );
    // Only the grant and the discard sign nothing
    assert.equal((PAGE_BODY.match(/errorText\(err, false\)/g) ?? []).length, 2);
    for (const fn of ["staffGrantFirst", "discard"]) {
      assert.match(pageFn(fn), /setError\(errorText\(err, false\)\);/, fn);
    }
    assert.equal(
      (PAGE_BODY.match(/\berrorUiCopy\(/g) ?? []).length,
      1,
      "every failure goes through errorText's one errorUiCopy call",
    );
    assert.match(
      PAGE_BODY,
      /if \(isClientReason\(err, "publish_in_flight"\)\) \{\s*return settingsCopy\.publishInFlight\(\);/,
    );
    assert.match(PAGE_BODY, /err instanceof ProtectedChannelUnavailable/);
    assert.doesNotMatch(
      PAGE + LIST,
      /\.message\b/,
      "never read an error's message",
    );
    assert.doesNotMatch(PAGE + LIST, /\bshowError\b/);
    assert.doesNotMatch(PAGE + LIST, /String\(err/);
    // The picker contract (C12): rejection reaches the picker.
    assert.match(PAGE_BODY, /setError\(errorText\(err\)\);\s*throw err;/);
    assert.match(
      PAGE_BODY,
      /setError\(errorText\(err\)\);\s*if \(rethrow\) throw err;/,
    );
    assert.match(PAGE_BODY, /onConfirm: runProtect,/);
    assert.match(
      PAGE_BODY,
      /onConfirm: \(userIds\) => runSetSeats\(userIds, true\),/,
    );
    for (const m of PAGE_BODY.matchAll(/openModal\(\{([\s\S]*?)\}\);/g)) {
      assert.match(
        m[1],
        /type: "protected_seat_picker",\s*channel: props\.channel,\s*current: [^,]+,\s*slotCap: [^,]+,\s*onConfirm:/,
      );
    }
  });

  it("S9 one read-only seats GET; device caps never invented", async () => {
    const r = await pageRules;
    const calls = [...PAGE.matchAll(/\.api\.(\w+)\(/g)].map((m) => m[1]);
    assert.deepEqual(calls, ["get"], "only api.get");
    // Staff-owner plan C5: the staff one click's seats GET and grant PUT are
    // `protectedStaffGrant.ts`'s, reached from runProtect alone.
    assert.equal(
      (PAGE_BODY.match(/\bstaffProtectDeps\(/g) ?? []).length,
      2,
      "the staff one click and its grant before the confirm",
    );
    // Live test 2026-12-21: a staff owner's grant goes first, so the
    // server's "not the creator" refusal comes before the confirm and the
    // seat picker; the form opens only once it went through.
    assert.match(
      pageFn("staffGrantFirst"),
      /stop = await staffGrantPrecheck\(\s*staffProtectDeps\(staffApiOf\(client\(\)\), api\),\s*channelId,\s*\);/,
    );
    assert.match(
      pageFn("staffGrantFirst"),
      /if \(stop !== null\) \{\s*if \(stop === "not_creator"\) setStaffRefusedOn\(channelId\);\s*setError\(staffCopy\.stop\(stop\)\);\s*rereadSeats\(\);\s*return;\s*\}\s*setStaffGrantedOn\(channelId\);\s*openProtectForm\(\);\s*$/,
    );
    assert.match(
      pageFn("openProtectForm"),
      /const a = availability\(\);\s*if \(a\.ok && a\.staff === true && staffGrantedOn\(\) !== props\.channel\.id\) \{\s*void staffGrantFirst\(\);\s*return;\s*\}\s*setDraft\(protectDraftStep\(draft\(\), \{ type: "open" \}\)\);/,
    );
    assert.match(
      PAGE_BODY,
      /return a\.ok && a\.staff === true && staffRefusedOn\(\) !== props\.channel\.id;/,
    );
    assert.match(
      PAGE_BODY,
      /if \(a\.staff === true\) \{\s*const done = await protectAsStaffOwner\(\s*staffProtectDeps\(staffApiOf\(client\(\)\), api\),\s*props\.channel\.id,\s*ownerFirst\(userIds, owner\),\s*opts,\s*\);/,
    );
    // A stop signs nothing and is the page's error line, never the notice.
    assert.match(
      PAGE_BODY,
      /if \(stop !== null\) \{\s*setError\(staffCopy\.stop\(stop\)\);\s*rereadSeats\(\);\s*return;\s*\}/,
    );
    assert.match(
      PAGE_BODY,
      /client\(\)\.api\.get\(\s*`\/channels\/\$\{props\.channel\.id as ""\}\/seats` as never,\s*\)/,
    );
    assert.doesNotMatch(LIST, /\.api\./, "SeatList makes no API request");
    assert.doesNotMatch(PAGE + LIST, /(?<![.\w])fetch\(/, "no raw fetch");
    // The read runs only when the bridge has no snapshot (protected) or the
    // entitlement matters (not protected).
    assert.match(
      PAGE_BODY,
      /if \(isProtected\(\)\) return snapshot\(\) === null \? `protected:\$\{id\}` : null;/,
    );
    assert.match(PAGE_BODY, /return protectReadWanted\(\{/);
    assert.equal(r.parseSeatsBody(null), null);
    assert.equal(r.parseSeatsBody("x"), null);
    assert.equal(r.parseSeatsBody({ seats: [], cooling: [], list: 5 }), null);
    assert.notEqual(
      r.parseSeatsBody({ seats: [], cooling: [], list: null }),
      null,
    );
    // Caps passed to the bridge.
    assert.match(
      PAGE_BODY,
      /await api\.protect\(\s*props\.channel\.id,\s*ownerFirst\(userIds, owner\),\s*a\.deviceCap,\s*\);/,
    );
    // S2 D40: the optional unseat reason rides along (absent = no header).
    assert.match(
      PAGE_BODY,
      /await api\.setSeats\(\s*props\.channel\.id,\s*ownerFirst\(userIds, owner\),\s*cap,\s*reason,\s*\);/,
    );
    assert.match(
      PAGE_BODY,
      /const seatsDeviceCap = \(\) => seatCount\(seats\(\)\?\.device_cap\);/,
    );
    assert.match(PAGE_BODY, /seatsDeviceCap\(\) !== null;/);
    assert.match(PAGE_BODY, /defaultDeviceCap: flag\(\)\.defaultDeviceCap,/);
  });

  it("S10 C0 copy, no handover UI, no blank-page traps", () => {
    for (const name of [
      "settingsCopy.description()",
      "settingsCopy.protectButton()",
      "settingsCopy.protectConfirmTitle()",
      "settingsCopy.protectConfirmBody()",
      "settingsCopy.protecting()",
      "settingsCopy.ownerOnly()",
      "settingsCopy.addSeats()",
      "settingsCopy.publishInFlight()",
      "settingsCopy.seatsSaved()",
      'noticeCopy("protected_channels_unavailable")',
      'noticeCopy("network_error")',
    ]) {
      assert.ok(PAGE_BODY.includes(name), `page: ${name} not used`);
    }
    for (const name of [
      "settingsCopy.seatsHeading()",
      "settingsCopy.seatsUsed(",
      "settingsCopy.deviceCap(",
      "settingsCopy.removeSeat()",
      "settingsCopy.noSeats()",
      "settingsCopy.ownerBadge()",
    ]) {
      assert.ok(LIST_BODY.includes(name), `list: ${name} not used`);
    }
    for (const [tag, body, allowed] of [
      ["page", PAGE_BODY, ["Cancel", "Continue"]],
      ["list", LIST_BODY, ["Cancel"]],
    ] as const) {
      const bare = [...body.matchAll(/>\s*([A-Za-z][^<>{}();=]*?)\s*</g)].map(
        (m) => m[1],
      );
      assert.deepEqual(bare, [...allowed], `${tag}: bare JSX text`);
      for (const m of body.matchAll(/\bt`([^`]*)`/g)) {
        assert.doesNotMatch(m[1], /\bProtected\b(?! channel)/, m[1]);
      }
    }
    // No handover UI (choice 3), no owner-change/recreate here.
    assert.doesNotMatch(
      PAGE + LIST,
      /handover|confirmOwnerChange|recreateGroup/i,
    );
    for (const [tag, src] of [
      ["page", PAGE],
      ["list", LIST],
    ] as const) {
      assert.doesNotMatch(
        src,
        /\bstyled\(\s*[A-Za-z_$]/,
        `${tag}: styled(Component)`,
      );
      assert.doesNotMatch(
        src,
        /from "@revolt\/ui";/,
        `${tag}: @revolt/ui barrel`,
      );
      assert.doesNotMatch(src, /features\/legacy/, `${tag}: legacy barrel`);
    }
    assert.doesNotMatch(REGISTRY, /\bstyled\(\s*[A-Za-z_$]/);
    // W4d: the removed group reuses L-ERR's copy (no new msgid here).
    assert.ok(
      LIST_BODY.includes('noticeCopy("seat_list_names_removed_users")'),
      "list: removed-users copy not used",
    );
    assert.match(
      REGISTRY,
      /import \{ Symbol \} from "@revolt\/ui\/components\/utils\/Symbol";/,
    );
    for (const file of [
      "@revolt/ui/components/design/Button",
      "@revolt/ui/components/design/LoadingProgress",
    ]) {
      assert.ok(PAGE.includes(`from "${file}";`), `page: ${file} by file path`);
    }
    for (const file of [
      "@revolt/ui/components/design/Avatar",
      "@revolt/ui/components/design/Button",
    ]) {
      assert.ok(LIST.includes(`from "${file}";`), `list: ${file} by file path`);
    }
  });

  // W4d (W2 C1). A forced release (kick, ban, leave, account deletion)
  // frees the seat but never edits the signed list; a PUT still naming
  // such a user is refused 400 `SeatListNamesRemovedUsers {users}`.
  // Signed list O,A,B,X,Y. KICKED: X and Y released and cooling. ABSENT:
  // X and Y merely missing from `seats[]` (no cooling, no refusal; N3).
  const SIGNED =
    "sloga-seat-list-v1\nv:1\nchannel_id:C\nversion:4\ndevice_cap:5\nissued_at:1\nsigner_user_id:O\nsigner_device_id:d\nseats:A,B,O,X,Y";
  const cool = (user_id: string) => ({
    user_id,
    released_at: "2026-10-20T00:00:00Z",
    cooldown_until: "2026-11-03T00:00:00Z",
  });
  const KICKED = {
    list: { body: SIGNED },
    seats: [{ user_id: "O" }, { user_id: "A" }, { user_id: "B" }],
    cooling: [cool("X"), cool("Y")],
  };
  const ABSENT = { ...KICKED, cooling: [] };

  /** One component-scope function of the page, `function <name>(` to `}`. */
  function pageFn(name: string): string {
    const from = PAGE_BODY.indexOf(`function ${name}(`);
    assert.ok(from !== -1, `${name} missing`);
    const to = PAGE_BODY.indexOf("\n  }\n", from);
    assert.ok(to > from, `${name}: end missing`);
    return PAGE_BODY.slice(from, to);
  }

  it("S12 a server-removed user is never in the picker's current (C-SET1)", async () => {
    const l = await listRules;
    const removed = l.serverRemovedSeatIds(KICKED, "O");
    assert.deepEqual(removed, ["X", "Y"], "released and cooling");
    assert.deepEqual(l.editableSeatIds(KICKED, removed), ["A", "B", "O"]);
    // The owner (the signer) is never removed, even listed as cooling.
    assert.deepEqual(
      l.serverRemovedSeatIds(
        {
          ...KICKED,
          seats: [{ user_id: "A" }],
          cooling: [cool("O"), cool("X")],
        },
        "O",
      ),
      ["X"],
      "B is only absent (N3): not removed",
    );
    // Nothing removed: the editable seats are the signed list's.
    const all = {
      list: { body: SIGNED },
      seats: ["A", "B", "O", "X", "Y"].map((user_id) => ({ user_id })),
    };
    assert.deepEqual(l.serverRemovedSeatIds(all, "O"), []);
    assert.deepEqual(l.editableSeatIds(all, []), ["A", "B", "O", "X", "Y"]);
    // A refusal's ids count while the list names them, even over a stale
    // read that still shows the seat; never an id the list doesn't name.
    assert.deepEqual(l.serverRemovedSeatIds(all, "O", ["B", "Z", "O"]), ["B"]);
    // Unreadable reads never leave anyone off.
    assert.deepEqual(
      l.serverRemovedSeatIds({ list: { body: SIGNED }, seats: null }, "O"),
      [],
    );
    assert.deepEqual(
      l.serverRemovedSeatIds({ list: null, seats: [{ user_id: "A" }] }, "O"),
      [],
    );
    assert.deepEqual(
      l.serverRemovedSeatIds({ list: { body: "nope" }, seats: [] }, "O"),
      [],
    );
    // Wiring: the picker's `current` is the editable list, the removed set
    // comes from the shown seats plus the remembered refusal.
    assert.match(PAGE_BODY, /current: editableIds\(\),/);
    // C-SET4: the picker also learns who is removed, before any refusal.
    assert.match(
      PAGE_BODY,
      /onConfirm: \(userIds\) => runSetSeats\(userIds, true\),\s*removed: removedIds\(\),/,
    );
    assert.doesNotMatch(PAGE_BODY, /current: currentSeatIds\(/);
    assert.doesNotMatch(
      PAGE,
      /\bcurrentSeatIds\(/,
      "the page never edits from the raw signed list",
    );
    assert.match(
      PAGE_BODY,
      /return s === null \? \[\] : editableSeatIds\(s, removedIds\(\)\);/,
    );
    assert.match(
      PAGE_BODY,
      /const reported = refusedFor\(refused\(\), props\.channel\.id, s\.list\?\.body\);\s*return serverRemovedSeatIds\(s, owner, reported\);/,
    );
  });

  it("S13 Remove seat never names another server-removed user (C-SET2)", async () => {
    const l = await listRules;
    const removed = l.serverRemovedSeatIds(KICKED, "O");
    // Two removed users: the old base (the signed list) re-sent both.
    assert.deepEqual(
      l.seatsAfterRemoval(l.editableSeatIds(KICKED, removed), "O", "A"),
      ["O", "B"],
    );
    assert.equal(
      l.seatsAfterRemoval(l.editableSeatIds(KICKED, removed), "O", "X"),
      null,
      "a removed user has no Remove of their own",
    );
    // They show read-only: never as seated rows, never with Remove.
    assert.deepEqual(
      l.seatRows(KICKED.seats, "O", removed).map((r) => r.userId),
      ["O", "A", "B"],
    );
    const staleRows = [{ user_id: "O" }, { user_id: "A" }, { user_id: "X" }];
    assert.deepEqual(
      l.seatRows(staleRows, "O", ["X", "O"]).map((r) => r.userId),
      ["O", "A"],
      "a stale row of a removed user is hidden; the owner never is",
    );
    assert.match(
      LIST_BODY,
      /seatRows\(props\.seats\.seats, props\.ownerId, props\.removed\)/,
    );
    const from = LIST_BODY.indexOf("<Show when={props.removed.length > 0}>");
    const to = LIST_BODY.indexOf("</Show>", LIST_BODY.indexOf("</For>", from));
    assert.ok(from !== -1 && to > from, "removed group missing");
    const group = LIST_BODY.slice(from, to);
    assert.match(group, /<For each=\{props\.removed\}>/);
    assert.doesNotMatch(group, /onRemove|<Button|setConfirmId/, "read-only");
    assert.match(PAGE_BODY, /removed=\{removedIds\(\)\}/);
  });

  it("S14 a removed-users refusal leaves exactly those off; never resubmits (C-SET3)", async () => {
    const p = await pageRules;
    const ui = {
      kind: "notice",
      notice: "seat_list_names_removed_users",
      max: null,
      tag: "SeatListNamesRemovedUsers",
      users: ["X", "", 5, "Y"],
    };
    assert.deepEqual(p.removedUsersOfRefusal(ui), ["X", "Y"]);
    assert.deepEqual(p.removedUsersOfRefusal({ ...ui, users: undefined }), []);
    assert.equal(
      p.removedUsersOfRefusal({ ...ui, notice: "network_error" }),
      null,
    );
    assert.equal(
      p.removedUsersOfRefusal({ kind: "none", tag: "Declined" }),
      null,
    );
    assert.equal(p.removedUsersOfRefusal(null), null);
    // The remembered ids apply to the same channel and signed list only.
    const r = { channelId: "C", listBody: SIGNED, users: ["X"] };
    assert.deepEqual(p.refusedFor(r, "C", SIGNED), ["X"]);
    assert.deepEqual(p.refusedFor(r, "C2", SIGNED), []);
    assert.deepEqual(p.refusedFor(r, "C", `${SIGNED}\n`), [], "newer list");
    assert.deepEqual(p.refusedFor(r, "C", undefined), []);
    assert.deepEqual(p.refusedFor(null, "C", SIGNED), []);
    // The re-read only replaces the seat rows of the very snapshot it was
    // read over, with the same signed list; a newer snapshot wins.
    const snap = { list: { body: SIGNED }, seats: [{ user_id: "X" }] };
    const body = { list: { body: SIGNED }, seats: [] };
    assert.equal(p.seatsOver(snap, { basis: snap, body }), body);
    assert.equal(p.seatsOver(snap, null), snap);
    assert.equal(p.seatsOver(snap, { basis: { ...snap }, body }), snap);
    assert.equal(
      p.seatsOver(snap, {
        basis: snap,
        body: { ...body, list: { body: `${SIGNED}x` } },
      }),
      snap,
      "a different signed list is never adopted",
    );
    const unlisted = { list: null, seats: [] };
    assert.equal(
      p.seatsOver(unlisted, {
        basis: unlisted,
        body: { list: null, seats: [{ user_id: "X" }] },
      }),
      unlisted,
      "no signed list: nothing to scope the re-read to",
    );
    // Wiring: noted on the refusal path, then the error; no resubmission
    // anywhere on it.
    assert.match(
      PAGE_BODY,
      /\} catch \(err\) \{\s*noteRemovedRefusal\(err, listBody\);\s*setError\(errorText\(err\)\);\s*if \(rethrow\) throw err;\s*return;\s*\}/,
    );
    assert.match(PAGE_BODY, /const listBody = seats\(\)\?\.list\?\.body;/);
    const note = pageFn("noteRemovedRefusal");
    assert.match(
      note,
      /const users = removedUsersOfRefusal\(errorUiOf\(err\)\);/,
    );
    assert.match(
      note,
      /setRefused\(\{ channelId: props\.channel\.id, listBody, users \}\);\s*void refreshSeatsAfterRefusal\(\);/,
    );
    const refresh = pageFn("refreshSeatsAfterRefusal");
    for (const [tag, src] of [
      ["noteRemovedRefusal", note],
      ["refreshSeatsAfterRefusal", refresh],
    ] as const) {
      assert.doesNotMatch(
        src,
        /runSetSeats|setSeats|\.protect\(|openSeatPicker|removeSeat|onConfirm/,
        `${tag} must never resubmit`,
      );
    }
    assert.equal(
      (PAGE_BODY.match(/\bapi\.setSeats\(/g) ?? []).length,
      1,
      "one setSeats call site",
    );
    // Every runSetSeats call is a user's press: its declaration, the
    // picker's onConfirm, Remove seat, and (S2) "Update the list" and the
    // reason section's re-send. None sits on a refusal path.
    assert.equal(
      (PAGE_BODY.match(/\brunSetSeats\(/g) ?? []).length,
      5,
      "runSetSeats: declaration, onConfirm, Remove seat, Update the list, reason",
    );
    assert.match(PAGE_BODY, /async function runSetSeats\(/);
    assert.match(pageFn("removeSeat"), /void runSetSeats\(next, false\);/);
    assert.match(
      pageFn("updateList"),
      /void runSetSeats\(editableIds\(\), false\);/,
    );
    assert.match(
      pageFn("submitReason"),
      /void runSetSeats\(editableIds\(\), false, check\.reason\);/,
    );
    // The re-read is the page's one read-only GET, over the snapshot.
    assert.match(refresh, /await fetchSeatsBody\(\);/);
    assert.match(
      refresh,
      /if \(generation !== freshGeneration \|\| snapshot\(\) !== basis\) return;/,
    );
    assert.match(
      PAGE_BODY,
      /if \(isProtected\(\) && snap !== null\) return seatsOver\(snap, fresh\(\)\);/,
    );
  });

  it("S15 removal needs positive evidence; Remove seat names who else is dropped (C-N3a/b)", async () => {
    const l = await listRules;
    // C-N3a: absent from the owner's read only: still editable, so the
    // owner never signs them away on the server's silence.
    assert.deepEqual(l.serverRemovedSeatIds(ABSENT, "O"), []);
    assert.deepEqual(l.editableSeatIds(ABSENT, []), ["A", "B", "O", "X", "Y"]);
    assert.deepEqual(
      l.serverRemovedSeatIds({ list: { body: SIGNED }, seats: [] }, "O"),
      [],
      "an empty seats read removes nobody",
    );
    // C-N3b: released and cooling is evidence; so is a same-list refusal.
    assert.deepEqual(
      l.serverRemovedSeatIds({ ...ABSENT, cooling: [cool("X")] }, "O"),
      ["X"],
    );
    assert.deepEqual(l.serverRemovedSeatIds(ABSENT, "O", ["Y"]), ["Y"]);
    // Contradictions and junk never count: active AND cooling, cooling but
    // not on the list, malformed rows.
    assert.deepEqual(
      l.serverRemovedSeatIds(
        { ...KICKED, seats: [...KICKED.seats, { user_id: "X" }] },
        "O",
      ),
      ["Y"],
    );
    assert.deepEqual(
      l.serverRemovedSeatIds(
        { ...ABSENT, cooling: [cool("Z"), { user_id: 5 }, null] },
        "O",
      ),
      [],
    );
    assert.match(
      LIST,
      /const released = cooling\.has\(id\) && !active\.has\(id\);\s*if \(released \|\| reported\.includes\(id\)\) out\.push\(id\);/,
    );
    // Disclosure: Remove seat for A also drops X and Y here; nobody else
    // when nothing is removed. Same inputs as the page's submission.
    assert.deepEqual(l.leftOffBesides(KICKED, "O", ["X", "Y"], "A"), [
      "X",
      "Y",
    ]);
    assert.deepEqual(l.leftOffBesides(ABSENT, "O", [], "A"), []);
    assert.deepEqual(l.leftOffBesides(KICKED, "O", ["X", "Y"], "O"), []);
    const from = LIST_BODY.indexOf("const confirm = (");
    const to = LIST_BODY.indexOf("</Confirm>", from);
    const block = LIST_BODY.slice(from, to);
    assert.match(
      block,
      /<Show when=\{leftOff\(row\.userId\)\}>\s*\{\(line\) => <span data-left-off>\{line\(\)\}<\/span>\}\s*<\/Show>/,
    );
    assert.match(
      LIST_BODY,
      /const ids = leftOffBesides\(\s*props\.seats,\s*props\.ownerId,\s*props\.removed,\s*target,\s*\);/,
    );
    assert.match(
      LIST_BODY,
      /const leftOffLine = \(names: string\) =>\s*t`Will be left off the seat list: \$\{names\}`;/,
    );
    // The page submits exactly what the disclosure describes.
    assert.match(
      PAGE_BODY,
      /seatsAfterRemoval\(editableIds\(\), owner, userId\)/,
    );
    assert.match(PAGE_BODY, /removed=\{removedIds\(\)\}/);
  });

  it("S16 the tab is invisible while dark, and owner-only (C-F2a/b/c)", async () => {
    // Run the real helper with stand-ins for its two imports.
    const from = registrySource.indexOf("// protected-tab:begin");
    const to = registrySource.indexOf("// protected-tab:end");
    assert.ok(from !== -1 && to > from, "protected-tab region missing");
    const js = stripTypeScriptTypes(registrySource.slice(from, to), {
      mode: "strip",
    });
    type Fake = {
      owner: boolean;
      protectedOrPinned: boolean;
      bridge: null | { flag: unknown };
    };
    const shown = new Function(
      "protectedSettingsVisibleFor",
      "protectedUiOf",
      `${js}\nreturn protectedTabShown;`,
    )(
      (_channel: unknown, client: Fake | undefined) => client?.owner === true,
      (bridge: unknown) =>
        bridge === null || bridge === undefined
          ? null
          : {
              protectedFlag: () => ({
                enabled: (bridge as { flag: unknown }).flag,
                defaultDeviceCap: null,
              }),
            },
    ) as (channel: { id: string }, client: unknown) => boolean;
    const client = (f: Fake) => ({
      owner: f.owner,
      e2ee: f.bridge,
      isProtectedChannel: (id: string) => id === "C" && f.protectedOrPinned,
    });
    const ch = { id: "C" };
    const at = (f: Fake) => shown(ch, client(f));
    // Dark: owner, flag off or no bridge, channel not protected → hidden.
    assert.equal(
      at({ owner: true, protectedOrPinned: false, bridge: { flag: false } }),
      false,
      "flag off",
    );
    assert.equal(
      at({ owner: true, protectedOrPinned: false, bridge: null }),
      false,
      "web: no bridge",
    );
    assert.equal(
      at({ owner: true, protectedOrPinned: false, bridge: { flag: "yes" } }),
      false,
      "only a strict true lights it",
    );
    // Lit: flag on, or already protected/pinned (web included).
    assert.equal(
      at({ owner: true, protectedOrPinned: false, bridge: { flag: true } }),
      true,
    );
    assert.equal(
      at({ owner: true, protectedOrPinned: true, bridge: null }),
      true,
      "web: a protected channel keeps its tab",
    );
    assert.equal(
      at({ owner: true, protectedOrPinned: true, bridge: { flag: false } }),
      true,
    );
    // Owner-only always wins.
    assert.equal(
      at({ owner: false, protectedOrPinned: true, bridge: { flag: true } }),
      false,
    );
    assert.equal(shown(ch, undefined), false);
    // Wiring: entry and arm both use the helper; no direct owner-only gate.
    assert.equal(
      (REGISTRY.match(/protectedTabShown\(channel, client\(\)\)/g) ?? [])
        .length,
      2,
    );
    assert.equal(
      (REGISTRY.match(/protectedSettingsVisibleFor\(/g) ?? []).length,
      1,
      "only inside protectedTabShown",
    );
    assert.match(
      REGISTRY,
      /import \{ protectedUiOf \} from "@revolt\/client\/useProtectedChannel";/,
    );
  });

  // ---- S2 (D39 / D40 / R27 / F3; lanes U9 + U10) -------------------------

  /** One component-scope arrow, `const <name> = ` to its `\n  };\n`. */
  function arrowIn(body: string, name: string): string {
    const from = body.indexOf(`const ${name} = `);
    assert.ok(from !== -1, `${name} missing`);
    const to = body.indexOf("\n  };\n", from);
    assert.ok(to > from, `${name}: end missing`);
    return body.slice(from, to);
  }

  it("S17 S2 D39: released seats show their cause and never an id (C-U9a)", () => {
    assert.match(
      LIST_BODY,
      /const released = createMemo\(\(\) => seatReleasedRows\(props\.seats\.cooling\)\);/,
    );
    // Every wire cause has its line; an unknown one (null) has none.
    const sw = LIST_BODY.slice(LIST_BODY.indexOf("function causeLine("));
    assert.match(sw, /\(cause: SeatReleaseCause \| null\): string \| null/);
    assert.match(sw, /case null:\s*return null;/);
    for (const [cause, text] of [
      ["owner_unseat", "Removed from the seat list"],
      ["server_removal", "Removed from the server"],
      ["access_lost", "Lost access to this channel"],
      ["device_never_joined", "No device joined before the seat was released"],
    ]) {
      assert.match(
        sw,
        new RegExp(`case "${cause}":\\s*return t\`${text}\`;`),
        cause,
      );
    }
    assert.match(sw, /const _exhaustive: never = cause;/);
    // The released block: the cause line, the readable time, and a name
    // that is never the id (this client may not know the user).
    const from = LIST_BODY.indexOf("<Show when={released().length > 0}>");
    const to = LIST_BODY.indexOf("</For>", from);
    assert.ok(from !== -1 && to > from, "released block missing");
    const block = LIST_BODY.slice(from, to);
    assert.match(block, /<For each=\{released\(\)\}>/);
    assert.match(
      block,
      /<Show when=\{causeLine\(row\.cause\)\}>\s*\{\(line\) => <RowNote data-cause>\{line\(\)\}<\/RowNote>\}/,
    );
    assert.match(block, /const until = seatUntilText\(row\.until\);/);
    assert.match(block, /: untilLine\(until\);/);
    assert.match(
      block,
      /const name = \(\) => who\(\)\.known \?\? unknownMember\(\);/,
    );
    assert.doesNotMatch(block, /who\(\)\.name/, "the id fallback");
    assert.match(
      LIST_BODY,
      /const labels = shownLabels\(member\?\.displayName \?\? user\?\.displayName, user\);\s*const known = labels\.name;/,
    );
  });

  it("S18 S2 D39 cap clamp: released seats still count toward the seat limit (C-U9b)", () => {
    // The server's count (active + cooling, design 2.3) wins; without it,
    // the seated rows PLUS every cooling seat (`seatUsedCount`), never the
    // rows alone.
    assert.match(
      LIST_BODY,
      /const used = \(\) =>\s*seatCount\(props\.seats\.seats_used\) \?\?\s*seatUsedCount\(\s*seatRows\(props\.seats\.seats, props\.ownerId\)\.map\(\(r\) => r\.userId\),\s*released\(\)\.map\(\(r\) => r\.userId\),\s*\);/,
    );
  });

  it("S19 S2 D39: the no-longer-seated banner and a removal-only Update the list (C-U9c / C-U10a)", () => {
    // SeatList: the count line for the removed group, the button only
    // where Remove is offered; the page decides what is signed.
    const from = LIST_BODY.indexOf('<Callout role="status" data-update-list>');
    assert.ok(from !== -1, "banner missing");
    const banner = LIST_BODY.slice(from, LIST_BODY.indexOf("</Callout>", from));
    assert.match(
      banner,
      /<span>\{noSeatsLine\(props\.removed\.length\)\}<\/span>/,
    );
    assert.match(
      banner,
      /<Show when=\{!props\.hideRemove\}>\s*<Button[^>]*isDisabled=\{props\.disabled\}\s*onPress=\{\(\) => props\.onUpdateList\(\)\}\s*>\s*\{updateListLabel\(\)\}/,
    );
    assert.equal((LIST_BODY.match(/props\.onUpdateList\(/g) ?? []).length, 1);
    // The page: exactly the editable seats (the list without the removed
    // users), never while a reason is asked for, never without one to drop.
    const fn = pageFn("updateList");
    assert.match(
      fn,
      /if \(busy\(\) \|\| askReason\(\) \|\| !canChangeSeats\(\)\) return;\s*if \(removedIds\(\)\.length === 0\) return;\s*void runSetSeats\(editableIds\(\), false\);/,
    );
    assert.match(PAGE_BODY, /onUpdateList=\{updateList\}/);
  });

  it("S20 S2 D39: Removal waiting after 10 minutes; Finish now is one retryNow (C-U10b)", () => {
    assert.match(
      PAGE_BODY,
      /const waiting = createMemo\(\(\) =>\s*isProtected\(\)\s*\? seatRemovalsWaiting\(view\(\)\?\.serverGroup\?\.pending_removals, now\(\)\)\s*: \[\]/,
    );
    assert.match(
      PAGE_BODY,
      /const timer = setInterval\(\(\) => setNow\(Date\.now\(\)\), REMOVAL_RECHECK_MS\);\s*onCleanup\(\(\) => clearInterval\(timer\)\);/,
    );
    const fn = pageFn("finishNow");
    assert.match(
      fn,
      /if \(busy\(\) \|\| !canAct\(\)\) return;\s*const id = props\.channel\.id;\s*readUi\(\(api\) => api\.retryNow\(id\), undefined\);/,
    );
    assert.doesNotMatch(PAGE, /\bprotectedOpen\b/, "never the open lifecycle");
    // A poisoned group: no Finish now (it can't help); names, never ids.
    assert.match(
      PAGE_BODY,
      /<Show when=\{waiting\(\)\.length > 0\}>\s*<Callout role="status" data-removal-waiting>\s*<CalloutTitle>\{waitingTitle\(\)\}<\/CalloutTitle>\s*<span>\{waiting\(\)\.map\(nameOf\)\.join\(", "\)\}<\/span>\s*<Show when=\{!poisoned\(\) && canAct\(\)\}>\s*<Button[^>]*onPress=\{finishNow\}\s*>\s*\{finishLabel\(\)\}/,
    );
    assert.match(
      PAGE_BODY,
      /const poisoned = \(\) => view\(\)\?\.native\?\.state === "poisoned";/,
    );
    assert.match(
      PAGE_BODY,
      /const nameOf = \(id: string\): string =>\s*displayNames\(\[id\]\)\[0\] \?\? unknownMember\(\);/,
    );
  });

  it("S21 S2 D39: a device count per seated row; unknown members are not 0 (C-U9d)", () => {
    assert.match(
      PAGE_BODY,
      /const deviceCounts = createMemo\(\(\) =>\s*seatDeviceCounts\(view\(\)\?\.serverGroup\?\.members\),?\s*\);/,
    );
    assert.match(PAGE_BODY, /deviceCounts=\{deviceCounts\(\)\}/);
    const fn = arrowIn(LIST_BODY, "devicesOf");
    assert.match(fn, /if \(counts === null\) return null;/);
    assert.match(
      fn,
      /const n = counts\.get\(userId\);\s*return \{ count: n === undefined \? 0 : n \};/,
    );
    assert.match(
      LIST_BODY,
      /<Show when=\{devicesOf\(row\.userId\)\}>\s*\{\(d\) => \(\s*<RowDevices data-devices>\s*\{devicesLine\(d\(\)\.count\)\}\s*<\/RowDevices>\s*\)\}/,
    );
  });

  it("S22 S2 R27: revoked owner devices go to authoritySign via proposedOwnerDevices (C-U10c)", () => {
    assert.match(
      arrowIn(PAGE_BODY, "revoked"),
      /return isProtected\(\) && Array\.isArray\(r\) && r\.length > 0;/,
    );
    // Kept back only by the shared rule (this device is offered the recovery
    // flow), never by the mere fact that a recovery is offered somewhere.
    assert.match(
      arrowIn(PAGE_BODY, "revoked"),
      /^[^;]*=> \{\s*if \(covered\(\)\.ownerDevices\) return false;\s*const r = snapshot\(\)\?\.revoked_owner_devices;/,
    );
    assert.match(
      PAGE_BODY,
      /const recovery = createMemo\(\(\) => readRecoveryOffer\(ui\(\), props\.channel\.id\)\);/,
    );
    assert.match(
      PAGE_BODY,
      /const covered = \(\) => recoveryCovers\(recovery\(\)\);/,
    );
    assert.equal((PAGE_BODY.match(/recoveryCovers\(/g) ?? []).length, 1);
    assert.match(
      PAGE_BODY,
      /<Show when=\{canAct\(\)\}>\s*<ProtectedRecoveryCard\s+channel=\{props\.channel\}\s+disabled=\{busy\(\)\}\s*\/>\s*<\/Show>/,
    );
    assert.match(
      PAGE_BODY,
      /<Show when=\{revoked\(\)\}>\s*<Alert role="alert" data-revoked-owner-devices>\s*<span>\{noticeCopy\("revoked_owner_devices"\)\}<\/span>\s*<Show when=\{proposedDevices\(\) !== null && canAct\(\)\}>/,
    );
    assert.match(
      PAGE_BODY,
      /const self = readUi\(\(api\) => api\.selfDeviceId\(\), null\);\s*if \(self === null\) return null;\s*try \{\s*return proposedOwnerDevices\(snapshot\(\), self\);\s*\} catch \{/,
    );
    const fn = pageFn("resignDevices");
    assert.match(
      fn,
      /const devices = proposedDevices\(\);\s*if \(!api \|\| devices === null \|\| busy\(\) \|\| !canAct\(\)\) return;/,
    );
    assert.match(
      fn,
      /await api\.authoritySign\(props\.channel\.id, devices\);/,
    );
    assert.match(
      fn,
      /\} catch \(err\) \{\s*(?:\/\/[^\n]*\s*)?setError\(errorText\(err\)\);/,
    );
    assert.equal((PAGE_BODY.match(/\.authoritySign\(/g) ?? []).length, 1);
    assert.match(
      PAGE,
      /import \{ proposedOwnerDevices \} from "@revolt\/client\/protectedTextOwner";/,
    );
  });

  it("S23 S2 errors: reason refusals and publish_not_persisted map before the notice; failure passed (C-U10d)", () => {
    const fn = pageFn("errorText");
    const inFlight = fn.indexOf('isClientReason(err, "publish_in_flight")');
    const tooLong = fn.indexOf(
      'if (reasonRefusal(seatFailureBody(err)) === "too_long") {',
    );
    const notPersisted = fn.indexOf(
      'if (seatClientReason(err) === "publish_not_persisted") {',
    );
    const mapped = fn.indexOf("const ui = errorUiOf(err);");
    const asked = fn.indexOf(
      "if (seatReasonRequired(ui) && askReason()) return null;",
    );
    const copy = fn.indexOf("return errorUiCopy(ui,");
    assert.ok(
      inFlight !== -1 &&
        tooLong > inFlight &&
        notPersisted > tooLong &&
        mapped > notPersisted &&
        asked > mapped &&
        copy > asked,
      "errorText order",
    );
    assert.match(
      fn,
      /=== "too_long"\) \{\s*return reasonProblemCopy\("too_long", AUDIT_LOG_REASON_MAX_CHARS\);/,
    );
    assert.match(
      fn,
      /=== "publish_not_persisted"\) \{\s*return notPersistedLine\(\);/,
    );
    // A missing reason is silenced here ONLY while the reason section (which
    // says it, with its input) is showing: never a silent failure.
    assert.match(
      PAGE_BODY,
      /const askReason = \(\) => stored\(\)\?\.reasonRequired === true;/,
    );
    // Every S2 failure goes through errorText (one errorUiCopy, S8).
    // The discard signs nothing, and says so.
    for (const [name, call] of [
      ["resignDevices", "setError(errorText(err));"],
      ["discard", "setError(errorText(err, false));"],
    ]) {
      const [, after = ""] = pageFn(name).split("} catch (err) {");
      const first = after.replace(/^\s*\/\/[^\n]*/, "").trimStart();
      assert.ok(first.startsWith(call), name);
    }
  });

  it("S24 F3: Discard this change only via cancelPendingSeats, disabled when not discardable (C-U10e)", () => {
    const fn = pageFn("discard");
    assert.match(
      fn,
      /try \{\s*const outcome = seatDiscardOutcome\(\s*await api\.cancelPendingSeats\(props\.channel\.id\),?\s*\);\s*setNote\(discardLine\(outcome\)\);/,
    );
    assert.equal((PAGE_BODY.match(/\.cancelPendingSeats\(/g) ?? []).length, 1);
    // pendingSeats is read guarded (an older bridge lacks it: no throw).
    assert.match(
      PAGE_BODY,
      /return readUi\(\(api\) => api\.pendingSeats\(id\), null\);/,
    );
    // The stored-change callout: not while a send runs, not for a recovery
    // that is signed or runs (its card continues or discards that one), the
    // button disabled unless discardable, and it says why.
    assert.match(
      PAGE_BODY,
      /<Show\s*when=\{\s*canAct\(\) &&\s*!busy\(\) &&\s*!covered\(\)\.storedChange &&\s*stored\(\)\s*\}\s*>\s*\{\(s\) => \(\s*<Callout role="status" data-stored-change>\s*<span>\{storedLine\(\)\}<\/span>/,
    );
    assert.match(
      PAGE_BODY,
      /<Button[^>]*isDisabled=\{busy\(\) \|\| s\(\)\.discardable === false\}\s*onPress=\{\(\) => void discard\(\)\}\s*>\s*\{discardLabel\(\)\}/,
    );
    assert.match(
      PAGE_BODY,
      /<Show when=\{s\(\)\.discardable === false\}>\s*<span>\{cantDiscardLine\(\)\}<\/span>/,
    );
    // Every answer is worded; an unreadable one reads as maybe accepted.
    const sw = PAGE_BODY.slice(PAGE_BODY.indexOf("function discardLine("));
    assert.match(sw, /\(outcome: SeatDiscardOutcome\)/);
    assert.match(
      sw,
      /case "maybe_accepted":\s*case "unknown":\s*return maybeAcceptedLine\(\);/,
    );
    assert.match(sw, /const _exhaustive: never = outcome;/);
  });

  it("S25 S2 D40: the page asks for the unseat reason and re-sends the stored change with it (C-U10f)", () => {
    // Checked as the server will, before anything runs; the SANITIZED
    // reason goes out; the list argument is never what decides (4.9).
    const fn = pageFn("submitReason");
    assert.match(
      fn,
      /if \(busy\(\) \|\| !askReason\(\) \|\| !canChangeSeats\(\)\) return;\s*const check = validReason\(reason\(\), "header"\);\s*if \(!check\.ok\) \{\s*setReasonProblem\(\s*reasonProblemCopy\(check\.why, AUDIT_LOG_REASON_MAX_CHARS\),?\s*\);\s*return;\s*\}/,
    );
    assert.match(
      fn,
      /\}\s*setReasonProblem\(null\);\s*void runSetSeats\(editableIds\(\), false, check\.reason\);/,
    );
    assert.doesNotMatch(
      fn,
      /runSetSeats\([^;]*\breason\(\)/,
      "never the raw input",
    );
    // The input: inside the stored-change callout, with the 9.2 copy.
    assert.match(
      PAGE_BODY,
      /<Show when=\{s\(\)\.reasonRequired\}>\s*<ReasonSection data-reason>\s*<span>\{noticeCopy\("removal_reason_required"\)\}<\/span>\s*<ReasonInput/,
    );
    assert.match(
      PAGE_BODY,
      /<Button[^>]*isDisabled=\{busy\(\) \|\| !canChangeSeats\(\)\}\s*onPress=\{submitReason\}\s*>\s*\{seatPickerCopy\.confirm\(\)\}/,
    );
    // While it waits, a new removal would only re-send the stored change
    // without a reason: Remove (and Update the list) are hidden.
    assert.match(
      PAGE_BODY,
      /hideRemove=\{!canChangeSeats\(\) \|\| askReason\(\)\}/,
    );
    assert.match(
      pageFn("removeSeat"),
      /if \(askReason\(\)\) return;\s*const next = seatsAfterRemoval/,
    );
  });

  it("S26 the seat-UI rules come from protectedSeatUiPolicy, never redefined here", () => {
    for (const [tag, src, names] of [
      ["list", LIST, ["seatReleasedRows", "seatUntilText", "seatUsedCount"]],
      [
        "page",
        PAGE,
        [
          "seatClientReason",
          "seatDeviceCounts",
          "seatDiscardOutcome",
          "seatFailureBody",
          "seatReasonRequired",
          "seatRemovalsWaiting",
        ],
      ],
    ] as const) {
      const at = src.indexOf('} from "@revolt/client/protectedSeatUiPolicy";');
      assert.ok(at !== -1, `${tag}: policy import missing`);
      const imp = src.slice(src.lastIndexOf("import {", at), at);
      for (const name of names) {
        assert.match(imp, new RegExp(`\\b${name},`), `${tag}: ${name}`);
      }
      for (const name of [
        "seatReleasedRows",
        "seatUntilText",
        "seatUsedCount",
        "seatClientReason",
        "seatDeviceCounts",
        "seatDiscardOutcome",
        "seatFailureBody",
        "seatReasonRequired",
        "seatRemovalsWaiting",
      ]) {
        assert.doesNotMatch(
          src,
          new RegExp(`function ${name}\\(`),
          `${tag}: ${name} redefined`,
        );
      }
      assert.doesNotMatch(src, /\bREMOVAL_WAITING_MS = /, `${tag}: 10 min`);
    }
  });

  it("S27 every S2 string is the seat picker's msgid, exactly (no new msgid)", () => {
    const picker = readFileSync(
      process.env.PROTECTED_SEAT_PICKER_FILE ||
        join(here, "../../../../../modal/modals/ProtectedSeatPicker.tsx"),
      "utf8",
    );
    const shared = [
      "Unknown user",
      "Released seats",
      "Counts toward the seat limit until ${until}",
      "People on your signed list who no longer have seats: ${count}",
      "Update the list",
      "Devices: ${count}",
      "Removed from the seat list",
      "Removed from the server",
      "Lost access to this channel",
      "No device joined before the seat was released",
      "Removal waiting",
      "Finish now",
      "Trying the removal again…",
      "Re-sign signing devices",
      "Reason for the removal",
      "Discard this change",
      "An earlier change to the seats hasn't finished saving. Trying again sends that same change, exactly as it was.",
      "This change can't be discarded now. The server may already have it.",
      "The server may already have this change, so it can't be discarded.",
      "This change couldn't be stored on this device, so it wasn't sent. Try again.",
      "The change was discarded.",
      "There's no change waiting to be discarded.",
      "This change is being sent right now. Try again in a moment.",
    ];
    for (const text of shared) {
      assert.ok(picker.includes(`t\`${text}\``), `picker lacks: ${text}`);
    }
    // The page's and the list's local msgids: the pre-S2 ones, else shared.
    const before = [
      "Seats used: ${count}. The seat limit isn't known yet.",
      "Remove ${name}'s seat? They lose access to this channel on all their devices, and the released seat still counts toward the seat limit for 14 days.",
      "Will be left off the seat list: ${names}",
      "Each member can use any number of devices.",
      "The device limit isn't known yet.",
      "Can't view this channel anymore.",
      "Counts as a used seat for 14 days after release.",
      "Staff accounts can't be seated.",
      "Only a channel without messages can be protected.",
      "Protected channels aren't enabled for this channel yet.",
    ];
    const used = [...(PAGE_BODY + LIST_BODY).matchAll(/\bt`([^`]*)`/g)].map(
      (m) => m[1],
    );
    for (const text of used) {
      assert.ok(
        shared.includes(text) || before.includes(text),
        `a new msgid: ${text}`,
      );
    }
    for (const text of shared) {
      assert.ok(used.includes(text), `not used here: ${text}`);
    }
  });

  // ---- S4 (lane U5) ------------------------------------------------------

  const WITH_MESSAGES = { ...READY, hasMessages: true };

  test("S28 S4 an empty channel is offered as before, without withHistory (C-U5a)", async () => {
    const r = await pageRules;
    for (const historySetting of [undefined, false, true]) {
      assert.deepEqual(
        r.protectAvailability({ ...READY, historySetting }),
        { ok: true, slotCap: 10, deviceCap: 5 },
        `historySetting ${String(historySetting)}`,
      );
      assert.equal(r.protectReadWanted({ ...READY, historySetting }), true);
    }
  });

  test("S29 S4 a channel with messages stays blocked while the history setting is off (C-U5a)", async () => {
    const r = await pageRules;
    // Not fetched, fetch failed, an older server: anything but a literal true.
    for (const historySetting of [undefined, false, null, "true", 1, {}]) {
      assert.deepEqual(
        r.protectAvailability({ ...WITH_MESSAGES, historySetting }),
        { ok: false, block: "has_messages" },
        `historySetting ${String(historySetting)}`,
      );
      // No seats read either: nothing could come of it.
      assert.equal(
        r.protectReadWanted({ ...WITH_MESSAGES, historySetting }),
        false,
      );
    }
    // The block's text is the one from before S4.
    assert.match(
      PAGE_BODY,
      /case "has_messages":\s*return t`Only a channel without messages can be protected\.`;/,
    );
  });

  test("S30 S4 a channel with messages is offered with withHistory once the history setting is on (C-U5a)", async () => {
    const r = await pageRules;
    const on = { ...WITH_MESSAGES, historySetting: true };
    assert.deepEqual(r.protectAvailability(on), {
      ok: true,
      slotCap: 10,
      deviceCap: 5,
      withHistory: true,
    });
    assert.equal(r.protectReadWanted(on), true);
    // Every other gate still applies, in the same order.
    const block = (over: Record<string, unknown>) => {
      const a = r.protectAvailability({ ...on, ...over });
      return a.ok ? "OFFERED" : a.block;
    };
    assert.equal(block({ flagEnabled: false }), "flag_off");
    assert.equal(block({ capable: false }), "not_available");
    assert.deepEqual(
      r.protectAvailability({ ...on, selfPrivileged: true }),
      { ok: true, slotCap: 100, deviceCap: 5, withHistory: true, staff: true },
      "a staff owner protects with history too",
    );
    assert.equal(block({ seats: null }), "loading");
    assert.equal(block({ seats: "failed" }), "load_failed");
    assert.equal(
      block({ seats: { slot_cap: null, entitlement_device_cap: null } }),
      "no_entitlement",
    );
    assert.equal(
      block({
        seats: { slot_cap: 10, entitlement_device_cap: null },
        defaultDeviceCap: null,
      }),
      "no_device_cap",
    );
    assert.equal(r.protectReadWanted({ ...on, flagEnabled: false }), false);
    assert.equal(r.protectReadWanted({ ...on, selfPrivileged: true }), true);
    // The page feeds both rules the bridge's flag, read as a literal true.
    assert.match(
      PAGE_BODY,
      /const historyFlag = \(\) =>\s*readUi\(\(api\) => api\.protectedFlag\(\)\.historySetting === true, false\);/,
    );
    assert.equal(
      (PAGE_BODY.match(/historySetting: historyFlag\(\),/g) ?? []).length,
      2,
      "the seats read and the availability",
    );
    assert.match(
      PAGE_BODY,
      /const withHistory = \(\) => \{\s*const a = availability\(\);\s*return a\.ok && a\.withHistory === true;/,
    );
  });

  test("S31 S4 the protect call carries opts only with history, and a wipe only from the form's tick (C-U5b)", () => {
    const fn = pageFn("runProtect");
    assert.match(
      fn,
      /const opts = protectOpts\(\{\s*withHistory: a\.withHistory === true,\s*wipeArmed: draft\(\)\.wipeArmed,\s*\}\);/,
    );
    // Without history the call is the one from before S4 (S9 pins it too).
    assert.match(
      fn,
      /if \(opts === undefined\) \{\s*await api\.protect\(\s*props\.channel\.id,\s*ownerFirst\(userIds, owner\),\s*a\.deviceCap,\s*\);\s*\} else \{\s*await api\.protect\(\s*props\.channel\.id,\s*ownerFirst\(userIds, owner\),\s*a\.deviceCap,\s*opts,\s*\);\s*\}/,
    );
    assert.equal((PAGE_BODY.match(/\.protect\(/g) ?? []).length, 2);
    // The page never writes the opts itself.
    assert.doesNotMatch(PAGE_BODY, /\bwipe:/, "a wipe literal in the page");
    assert.doesNotMatch(PAGE_BODY, /withHistory: true/);
    assert.equal((PAGE_BODY.match(/\bprotectOpts\(/g) ?? []).length, 1);
    // (the key and the value of that one call)
    assert.equal((PAGE_BODY.match(/\bwipeArmed\b/g) ?? []).length, 2);
    // A rejection may come after the first list landed: read again. Only
    // a rejection that is not "protected, with something left out" is an
    // error and goes back to the picker (S34).
    assert.match(
      fn,
      /\} catch \(err\) \{\s*outcome = protectOutcomeKind\(err\);\s*if \(opts !== undefined \|\| outcome !== null\) rereadAfterHistory\(\);\s*if \(outcome === null\) \{\s*setError\(errorText\(err\)\);\s*throw err;\s*\}\s*\} finally \{/,
    );
    assert.match(
      pageFn("rereadAfterHistory"),
      /rereadSeats\(\);\s*readUi\(\(api\) => api\.retryNow\(id\), undefined\);/,
    );
    // The tick: a signal that starts from the pure default, is never
    // stored, and is written only through the pure steps.
    assert.match(
      PAGE_BODY,
      /const \[draft, setDraft\] = createSignal\(newProtectDraft\(\)\);/,
    );
    const writes = [...PAGE_BODY.matchAll(/setDraft\(\s*([\w.]+)/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(writes, [
      "newProtectDraft",
      "protectDraftStep",
      "protectDraftStep",
      "protectDraftStep",
      "newProtectDraft",
      "next",
      "protectDraftStep",
    ]);
    assert.equal((PAGE_BODY.match(/type: "tick"/g) ?? []).length, 1);
    // (the checkbox, and the line under it that follows the tick)
    assert.equal((PAGE_BODY.match(/\bwipeTicked\b/g) ?? []).length, 2);
    // The one checkbox: inside the form, only for a channel with history,
    // under the line that states the order of the two steps (R-W4-35).
    assert.match(
      PAGE_BODY,
      /<Match when=\{confirming\(\)\}>[\s\S]*?<Show when=\{withHistory\(\)\}>\s*<Info data-protect-order>\s*\{settingsCopy\.protectOrder\(\)\}\s*<\/Info>\s*<Info data-protect-closes-open>\s*\{settingsCopy\.protectClosesOpen\(\)\}\s*<\/Info>\s*<Checkbox\s+checked=\{draft\(\)\.wipeTicked\}\s+onChange=\{\(event\) =>\s*setDraft\(\s*protectDraftStep\(draft\(\), \{\s*type: "tick",\s*checked: event\.currentTarget\.checked,\s*\}\),\s*\)\s*\}\s*>\s*\{settingsCopy\.deleteEarlierOption\(\)\}\s*<\/Checkbox>/,
    );
    // B12: "the messages stay" shows only while the box is not ticked; a
    // tick shows what the wipe does in its place.
    assert.match(
      PAGE_BODY,
      /<\/Checkbox>\s*<Show\s+when=\{draft\(\)\.wipeTicked\}\s+fallback=\{\s*<Info data-protect-history>\s*\{settingsCopy\.protectWithHistory\(\s*props\.channel\.name,\s*\)\}\s*<\/Info>\s*\}\s*>\s*<Info>\{settingsCopy\.wipeDescription\(\)\}<\/Info>\s*<\/Show>\s*<\/Show>\s*<Actions>/,
    );
    assert.equal(
      (PAGE_BODY.match(/settingsCopy\.protectOrder\(\)/g) ?? []).length,
      1,
    );
    // Final audit FO3: what protecting closes is said on the form, once.
    assert.equal(
      (PAGE_BODY.match(/settingsCopy\.protectClosesOpen\(\)/g) ?? []).length,
      1,
    );
    assert.equal(
      (PAGE_BODY.match(/settingsCopy\.deleteEarlierOption\(\)/g) ?? []).length,
      1,
    );
    // The form opens through one function, unticked.
    assert.match(
      pageFn("openProtectForm"),
      /setDraft\(protectDraftStep\(draft\(\), \{ type: "open" \}\)\);\s*setConfirming\(true\);/,
    );
    assert.equal((PAGE_BODY.match(/setConfirming\(true\)/g) ?? []).length, 1);
    assert.match(PAGE_BODY, /onPress=\{openProtectForm\}/);
    // The tick goes with the picker only when the picker opens.
    assert.match(
      pageFn("openProtectPicker"),
      /const next = protectDraftStep\(draft\(\), \{ type: "continue" \}\);\s*setDraft\(newProtectDraft\(\)\);\s*setConfirming\(false\);\s*if \(!a\.ok \|\| busy\(\) \|\| !eligible\(\)\) return;\s*setDraft\(next\);/,
    );
  });

  test("S32 S4 history section: one setHistoryVisible and one wipeHistory, each from its own control (C-U5c)", () => {
    // What is offered comes from the pure model, fed native's verified
    // values; the server's object gives the wipe progress and nothing else.
    assert.match(
      PAGE_BODY,
      /historySectionModel\(\{\s*isOwner: eligible\(\),\s*flag: historyFlag\(\),\s*canAct: canAct\(\),\s*native: historyNative\(\),\s*serverWipe: props\.channel\.protectedHistory\?\.wipe,\s*busy: busy\(\),\s*storedChange: stored\(\) !== null,\s*\}\)/,
    );
    assert.equal((PAGE_BODY.match(/protectedHistory\b/g) ?? []).length, 1);
    assert.match(
      PAGE_BODY,
      /const n = nativeHistoryInput\(v\.native, \{\s*seatListError: signerOnly \? null : v\.seatListError,\s*\}\);\s*if \(n === null\) return null;\s*return \{\s*verified: n\.verified,\s*historySetting: v\.native\?\.history_setting,\s*boundary: n\.boundary,\s*preHistory: n\.preHistory,\s*\};/,
    );
    // The controls stay for a stored change that only the next owner change
    // settles, and only past the one error recovery is about.
    assert.match(
      PAGE_BODY,
      /const signerOnly =\s*recovery\(\)\.kind === "change_unsettled" &&\s*v\.seatListError === "signer_gone";/,
    );
    assert.equal((PAGE_BODY.match(/\bsignerOnly\b/g) ?? []).length, 2);
    assert.equal((PAGE_BODY.match(/history_setting\b/g) ?? []).length, 1);
    // Every history control sits inside the model's owner arm.
    const section = PAGE_BODY.indexOf("<Show when={historyOwner()}>");
    assert.ok(section !== -1, "history section missing");
    for (const name of [
      "settingsCopy.historyToggle()",
      "settingsCopy.historyVisibleDescription()",
      "settingsCopy.historyHiddenDescription(",
      "settingsCopy.historyRemovalNote()",
      "settingsCopy.wipeButton()",
      "onChange={onHistoryToggle}",
      "runWipe()}",
    ]) {
      const at = PAGE_BODY.indexOf(name);
      assert.ok(at > section, `${name} outside the history section`);
      assert.equal(PAGE_BODY.indexOf(name, at + 1), -1, `${name} twice`);
    }
    // The toggle: native's value, disabled from the model, never optimistic.
    assert.match(
      PAGE_BODY,
      /<Checkbox\s+checked=\{m\(\)\.toggle\.checked\}\s+disabled=\{m\(\)\.toggle\.disabled\}\s+onChange=\{onHistoryToggle\}\s*>\s*\{settingsCopy\.historyToggle\(\)\}/,
    );
    assert.match(
      pageFn("onHistoryToggle"),
      /const click = historyToggleClick\(\s*historyModel\(\),\s*event\.currentTarget\.checked,\s*\);\s*event\.currentTarget\.checked = click\.shown;\s*if \(click\.request === null\) return;\s*void runSetHistory\(click\.request\);/,
    );
    const setHistory = pageFn("runSetHistory");
    assert.match(
      setHistory,
      /if \(!api \|\| busy\(\)\) return;\s*setPending\("history"\);/,
    );
    assert.match(
      setHistory,
      /await api\.setHistoryVisible\(props\.channel\.id, visible\);/,
    );
    assert.equal((PAGE_BODY.match(/\.setHistoryVisible\(/g) ?? []).length, 1);
    assert.equal((PAGE_BODY.match(/\brunSetHistory\(/g) ?? []).length, 2);
    // The wipe: only the wipe button calls it; one request per click.
    const wipe = pageFn("runWipe");
    assert.match(
      wipe,
      /if \(!api \|\| busy\(\) \|\| !wipeClickAllowed\(historyModel\(\)\)\) return;\s*setPending\("wipe"\);/,
    );
    assert.ok(
      wipe.indexOf('setPending("wipe");') < wipe.indexOf("await "),
      "pending is set before anything is awaited",
    );
    assert.match(wipe, /await api\.wipeHistory\(props\.channel\.id\);/);
    assert.equal((PAGE_BODY.match(/\.wipeHistory\(/g) ?? []).length, 1);
    assert.equal((PAGE_BODY.match(/\brunWipe\(/g) ?? []).length, 2);
    assert.match(
      PAGE_BODY,
      /<Show when=\{m\(\)\.wipe\.offered\}>\s*<Info>\{settingsCopy\.wipeDescription\(\)\}<\/Info>\s*<Actions>\s*<Button\s+variant="_error"\s+isDisabled=\{m\(\)\.wipe\.disabled\}\s+onPress=\{\(\) => void runWipe\(\)\}\s*>\s*\{settingsCopy\.wipeButton\(\)\}/,
    );
    // Our own call counts as busy (S7), which is what disables both.
    assert.match(PAGE_BODY, /\| "history" \| "wipe" \| null/);
    // A rejection shows its text and the view is read again, never assumed.
    for (const body of [setHistory, wipe]) {
      assert.match(
        body,
        /\} catch \(err\) \{\s*setHistoryError\(errorText\(err\)\);\s*rereadAfterHistory\(\);\s*\} finally \{\s*setPending\(null\);/,
      );
    }
    // B3: the hidden description is told whether the earlier messages are
    // kept, from the model (native's values), never from the server.
    assert.match(
      PAGE_BODY,
      /\{m\(\)\.toggle\.checked\s*\? settingsCopy\.historyVisibleDescription\(\)\s*: settingsCopy\.historyHiddenDescription\(\s*m\(\)\.earlierKept,\s*\)\}/,
    );
    // The three history failures get their own line; all else as before.
    assert.match(
      pageFn("errorText"),
      /const history = historyFailureKind\(err\);\s*if \(history !== null\) return settingsCopy\.historyError\(history\);/,
    );
  });

  test("S33 S4 history copy is settingsCopy's; nothing stored, no dialog of the page's own (C-U5d)", () => {
    for (const name of [
      "settingsCopy.protectWithHistory(props.channel.name)",
      "settingsCopy.deleteEarlierOption()",
      "settingsCopy.wipeDescription()",
      "settingsCopy.historyToggle()",
      "settingsCopy.historyVisibleDescription()",
      "settingsCopy.historyHiddenDescription(",
      "settingsCopy.historyRemovalNote()",
      "settingsCopy.wipeButton()",
      "settingsCopy.wipeRequested()",
      "settingsCopy.wipeDone(p.count)",
      "settingsCopy.historyError(history)",
    ]) {
      assert.ok(PAGE_BODY.includes(name), `page: ${name} not used`);
    }
    // The server's count is the only number of the section that is shown.
    assert.equal((PAGE_BODY.match(/\.count\b/g) ?? []).length, 1);
    // Nothing about the form or the section is kept anywhere.
    assert.doesNotMatch(
      PAGE,
      /localStorage|sessionStorage|@revolt\/state|indexedDB/,
    );
    // No dialog of the page's own: the two seat pickers stay the only
    // modals (the wipe and hidden to visible are confirmed by native).
    assert.equal((PAGE_BODY.match(/openModal\(/g) ?? []).length, 2);
    assert.doesNotMatch(
      PAGE_BODY,
      /(?<![.\w])confirm\(|\bwindow\.|(?<![.\w])alert\(/,
    );
    // The rules are the helper's, by file path, never redefined here.
    const at = PAGE.indexOf('} from "./protectedHistorySettings";');
    assert.ok(at !== -1, "helper import missing");
    const imp = PAGE.slice(PAGE.lastIndexOf("import {", at), at);
    for (const name of [
      "historyCheckFailedShown",
      "historyCheckWaitMs",
      "historyCheckingShown",
      "historyFailureKind",
      "historySectionModel",
      "historyToggleClick",
      "historyVerifyStep",
      "newProtectDraft",
      "protectDraftStep",
      "protectOpts",
      "protectOutcomeKind",
      "wipeClickAllowed",
    ]) {
      assert.match(imp, new RegExp(`\\b${name},`), name);
      assert.doesNotMatch(PAGE, new RegExp(`function ${name}\\(`), name);
    }
    assert.ok(
      PAGE.includes('from "@revolt/ui/components/design/Checkbox";'),
      "page: Checkbox by file path",
    );
  });

  test("S34 W4 fix: protected with the members or the ticked wipe left out is a status line of its own, never the protect's error (R-W4-35, B7)", () => {
    const fn = pageFn("runProtect");
    // The outcome is decided by the pure rule, from the rejection alone.
    assert.equal((PAGE_BODY.match(/\bprotectOutcomeKind\(/g) ?? []).length, 1);
    assert.match(
      fn,
      /let outcome: ProtectOutcomeKind \| null = null;\s*let stop: StaffProtectStop \| null = null;\s*try \{/,
    );
    // Its one error write sits behind "this was not an outcome", and so
    // does the rejection the picker would show.
    assert.equal((fn.match(/setError\(errorText\(err\)\)/g) ?? []).length, 1);
    assert.equal((fn.match(/throw err;/g) ?? []).length, 1);
    assert.match(
      fn,
      /if \(outcome === null\) \{\s*setError\(errorText\(err\)\);\s*throw err;\s*\}/,
    );
    // Protected either way: the tick is used up, the outcome is kept, the
    // seats are read again. A staff stop (nothing signed) keeps the tick.
    assert.match(
      fn,
      /\} finally \{\s*setPending\(null\);\s*\}\s*if \(stop !== null\) \{\s*setError\(staffCopy\.stop\(stop\)\);\s*rereadSeats\(\);\s*return;\s*\}\s*setDraft\(protectDraftStep\(draft\(\), \{ type: "done" \}\)\);\s*setProtectOutcome\(outcome\);\s*rereadSeats\(\);\s*$/,
    );
    // The line: one settingsCopy string per outcome (RB2, RB3: five of
    // them), as a status, outside the error notice.
    assert.match(
      PAGE_BODY,
      /case "members_pending":\s*return settingsCopy\.membersPending\(\);\s*case "members_unconfirmed":\s*return settingsCopy\.membersUnconfirmed\(\);\s*case "wipe_not_done":\s*return settingsCopy\.wipeNotDone\(\);\s*case "wipe_not_done_members_pending":\s*return settingsCopy\.wipeNotDoneMembersPending\(\);\s*case "wipe_not_done_members_unconfirmed":\s*return settingsCopy\.wipeNotDoneMembersUnconfirmed\(\);\s*default: \{\s*const _exhaustive: never = outcome;/,
    );
    for (const name of [
      "settingsCopy.membersPending()",
      "settingsCopy.membersUnconfirmed()",
      "settingsCopy.wipeNotDone()",
      "settingsCopy.wipeNotDoneMembersPending()",
      "settingsCopy.wipeNotDoneMembersUnconfirmed()",
    ]) {
      assert.equal(PAGE_BODY.split(name).length, 2, name);
    }
    assert.match(
      PAGE_BODY,
      /<Show when=\{protectOutcomeLine\(\)\}>\s*\{\(line\) => \(\s*<Callout role="status" data-protect-outcome>\s*\{line\(\)\}\s*<\/Callout>\s*\)\}\s*<\/Show>/,
    );
    assert.equal(
      (PAGE_BODY.match(/protectOutcomeLine\(\)/g) ?? []).length,
      1,
      "rendered once, and never fed to the error",
    );
    assert.doesNotMatch(PAGE_BODY, /setError\([^;]*[oO]utcome/);
    // It goes away with the channel and with the next owner action.
    assert.equal(
      (PAGE_BODY.match(/setProtectOutcome\(null\);/g) ?? []).length,
      5,
      "channel switch, protect, seats, history toggle, wipe",
    );
    for (const name of ["runSetSeats", "runSetHistory", "runWipe"]) {
      assert.match(pageFn(name), /setProtectOutcome\(null\);/, name);
    }
  });

  test("S35 W4 fix: the page source asks the bridge for a verify through the once-per-channel rule only, and ends the checking line with one timer of its own that is cleared on unmount and on every run of the effect (C6, RB6)", () => {
    // Three retryNow call sites in all: Finish now, the re-read after a
    // rejected history call, and this one.
    assert.equal((PAGE_BODY.match(/\.retryNow\(/g) ?? []).length, 3);
    // RB6: the ask is stamped with the real time, never the page's 30 s
    // tick. Each run of the effect (a channel change included) clears the
    // timer, and sets one for what the pure rule says is left.
    assert.match(
      PAGE_BODY,
      /createEffect\(\(\) => \{\s*const at = Date\.now\(\);\s*const input = verifyInput\(at\);\s*const step = historyVerifyStep\(untrack\(verifyAsks\), input\);\s*clearCheckTimer\(\);\s*setCheckNow\(at\);\s*const wait = historyCheckWaitMs\(step\.asks, input\.channelId, at\);\s*if \(wait !== null\) \{\s*checkTimer = setTimeout\(\(\) => \{\s*checkTimer = undefined;\s*setCheckNow\(Math\.max\(Date\.now\(\), at \+ wait\)\);\s*\}, wait\);\s*\}\s*if \(!step\.ask\) return;\s*setVerifyAsks\(step\.asks\);\s*readUi\(\(api\) => api\.retryNow\(input\.channelId\), undefined\);\s*\}\);/,
    );
    assert.match(
      PAGE_BODY,
      /const clearCheckTimer = \(\) => \{\s*if \(checkTimer === undefined\) return;\s*clearTimeout\(checkTimer\);\s*checkTimer = undefined;\s*\};\s*onCleanup\(clearCheckTimer\);/,
    );
    assert.doesNotMatch(PAGE_BODY, /untrack\(now\)/);
    assert.equal((PAGE_BODY.match(/\bhistoryVerifyStep\(/g) ?? []).length, 1);
    // What was asked is kept for as long as the page is mounted: written
    // from the rule's answer only, never cleared.
    assert.match(
      PAGE_BODY,
      /const \[verifyAsks, setVerifyAsks\] = createSignal<HistoryVerifyAsks>\(\s*new Map\(\),?\s*\);/,
    );
    assert.equal((PAGE_BODY.match(/\bsetVerifyAsks\(/g) ?? []).length, 1);
    // The rule is fed the flag (never asks with it off), the page's owner
    // check, the model and whether native's state is loaded.
    assert.match(
      PAGE_BODY,
      /const verifyInput = \(at: number\) => \(\{\s*channelId: props\.channel\.id,\s*isOwner: eligible\(\),\s*flag: historyFlag\(\),\s*canAct: canAct\(\),\s*modelKind: historyModel\(\)\.kind,\s*nativeLoaded: historyNative\(\) !== null,\s*now: at,\s*\}\);/,
    );
    // The line: the existing "Checking" copy, from the pure rule.
    assert.match(
      PAGE_BODY,
      /const historyChecking = \(\) =>\s*historyCheckingShown\(verifyAsks\(\), verifyInput\(checkNow\(\)\)\);/,
    );
    assert.match(
      PAGE_BODY,
      /<Show when=\{historyChecking\(\)\}>\s*<Info data-history-checking>\{rowStateCopy\("checking"\)\}<\/Info>\s*<\/Show>/,
    );
    assert.equal((PAGE_BODY.match(/rowStateCopy\(/g) ?? []).length, 1);
    // One timer of its own, and one place that moves the line's clock
    // besides the effect: the page's one interval stays the removal
    // recheck and no longer times this line.
    assert.equal((PAGE_BODY.match(/setInterval\(/g) ?? []).length, 1);
    assert.equal((PAGE_BODY.match(/setTimeout\(/g) ?? []).length, 1);
    assert.equal((PAGE_BODY.match(/clearTimeout\(/g) ?? []).length, 1);
    assert.equal((PAGE_BODY.match(/\bsetCheckNow\(/g) ?? []).length, 2);
    // (the checking line and the line after it: the same clock)
    assert.equal((PAGE_BODY.match(/\bcheckNow\(\)/g) ?? []).length, 2);
  });

  test("S37 FX3O FF6: when the check's timer ends without a result the page says so, from the pure rule, and that line carries no control", () => {
    assert.match(
      PAGE_BODY,
      /const historyCheckFailed = \(\) =>\s*historyCheckFailedShown\(verifyAsks\(\), verifyInput\(checkNow\(\)\)\);/,
    );
    assert.equal(
      (PAGE_BODY.match(/\bhistoryCheckFailedShown\(/g) ?? []).length,
      1,
    );
    // Straight after the checking line, with settingsCopy's text.
    const block = PAGE_BODY.match(
      /<Show when=\{historyChecking\(\)\}>[\s\S]*?<\/Show>\s*(?:\{\}\s*)?(<Show when=\{historyCheckFailed\(\)\}>[\s\S]*?<\/Show>)/,
    );
    assert.ok(block, "the couldn't-check line is missing");
    assert.match(
      block[1],
      /^<Show when=\{historyCheckFailed\(\)\}>\s*<Info role="status" data-history-check-failed>\s*\{settingsCopy\.historyCheckFailed\(\)\}\s*<\/Info>\s*<\/Show>$/,
    );
    assert.equal(
      (PAGE_BODY.match(/settingsCopy\.historyCheckFailed\(\)/g) ?? []).length,
      1,
    );
    assert.equal(
      (PAGE_BODY.match(/when=\{historyCheckFailed\(\)\}/g) ?? []).length,
      1,
      "shown from one place",
    );
    // It sits outside the history section, whose controls need a model.
    const section = PAGE_BODY.indexOf("<Show when={historyOwner()}>");
    const sectionEnd = PAGE_BODY.indexOf("</Confirm>", section);
    const line = PAGE_BODY.indexOf("<Show when={historyCheckFailed()}>");
    assert.ok(section !== -1 && sectionEnd > section && line > sectionEnd);
  });

  test("S38 FX3O FF7: the wipe button is the only destructive button of the page, with Button's own variant", () => {
    assert.equal((PAGE_BODY.match(/variant="_error"/g) ?? []).length, 1);
    assert.match(
      PAGE_BODY,
      /<Button\s+variant="_error"\s+isDisabled=\{m\(\)\.wipe\.disabled\}\s+onPress=\{\(\) => void runWipe\(\)\}\s*>\s*\{settingsCopy\.wipeButton\(\)\}\s*<\/Button>/,
    );
    // Never a styled() wrapper around the component.
    assert.doesNotMatch(PAGE, /styled\(\s*Button\b/);
  });

  test("S39 every name on the page has the @username with it, and wraps", () => {
    const line = "<AccountLine username={who().username}";
    // Seated and removed by the server: the id where no username is known
    assert.equal(LIST_BODY.split(`${line} id={who().id} />`).length - 1, 2);
    // Released
    assert.equal(LIST_BODY.split(`${line} />`).length - 1, 1);
    assert.equal(LIST_BODY.match(/<RowName>/g)?.length, 3);
    // Sentences: who loses the seat, and who is left off
    assert.match(LIST_BODY, /removeConfirmLine\(who\(\)\.inText\)/);
    assert.match(LIST_BODY, /ids\.map\(\(id\) => person\(id\)\.inText\)/);
    assert.match(LIST_BODY, /inText: namedAccount\(labels\) \?\? userId,/);
    assert.match(
      PAGE_BODY,
      /return namedAccount\(\s*shownLabels\(member\?\.displayName \?\? user\?\.displayName, user\),?\s*\);/,
    );
    assert.doesNotMatch(LIST, /nowrap/i);
    assert.match(LIST, /const RowName = [\s\S]{0,80}?overflowWrap: "anywhere"/);
  });
});
