// Unit spec for the Protected channels feature advert (W4 lane A6) — run
// with Node's built-in runner from packages/client:
//   node --test --conditions=browser components/client/protectedChannelsFlag.test.ts
// Focus: the flag fails closed. Only a well-formed advert
// (`features.protected_channels = { enabled: bool, default_device_cap: u32,
// formats_v2: bool }`, backend `routes/root.rs`) may turn it on; every
// malformed, missing or failed answer is all off, and the fetch never
// rejects. The backend shape is pinned ALWAYS against the in-repo fixture
// `__fixtures__/protected/backend-protected-channels-flag.json` (copied from
// the S3 backend `routes/root.rs`); an extra test checks that fixture against
// the backend source when it is present (`SLOGA_BACKEND_DIR`, then
// `W4_BACKEND_DIR`, then the S3 backend worktree; it skips, loudly, when
// absent). The fixture carries the whole struct, S3 fields included.
// S2 (OR-12): `formats_v2` is parsed on its own. Only `true` is true;
// absent (an S1 server) or malformed is false and never changes `enabled`
// or the cap. Its backend shape is checked against `SLOGA_BACKEND_DIR` (the
// backend tree; skips, loudly, when unset).
// S4 (R-W4-9): `history_setting` is strict the same way and moves no other
// field, but `historySetting` is true only with `enabled` and `formatsV2`
// both true (a history setting is a v2 list field). `ios` is not read.
// S3 (7.1): `attachments` is strict and never combined with `enabled`; a
// malformed advert is off whatever it says; the two limits fall back to their
// defaults and never turn anything on.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Client } from "stoat.js";

import {
  type ProtectedChannelsAdvert,
  type ProtectedFlagClient,
  fetchProtectedChannelsFlag,
  FlagRereadGate,
  parseProtectedChannelsFeature,
  PROTECTED_ATTACHMENT_DEFAULT_MAX_SIZE,
  PROTECTED_ATTACHMENT_SIZE_CEILING,
  PROTECTED_ATTACHMENTS_PER_MESSAGE_MAX,
  PROTECTED_FLAG_REREAD_MS,
  protectedAttachmentsFlagOf,
} from "./protectedChannelsFlag.ts";

/** The S3 fields of an advert that says nothing about files. */
const NO_FILES_ALONE = {
  attachments: false,
  attachmentMaxSize: 20_971_520,
  attachmentsPerMessage: 5,
};

/** An advert that says nothing of owner recovery or files. */
const NO_FILES = { ownerRecovery: false, ...NO_FILES_ALONE };

const OFF = {
  enabled: false,
  defaultDeviceCap: null,
  formatsV2: false,
  historySetting: false,
  ...NO_FILES,
};

// Compile-time: the real SDK client satisfies the narrow parameter type.
export const _sdkClientFits: ProtectedFlagClient = null as unknown as Client;

/** A fake client whose `GET /` answers `body` and records the paths asked. */
function fakeClient(answer: () => Promise<unknown>) {
  const paths: string[] = [];
  const client: ProtectedFlagClient = {
    api: {
      get(path) {
        paths.push(path);
        return answer();
      },
    },
  };
  return { client, paths };
}

function root(protectedChannels: unknown): unknown {
  return {
    revolt: "0.8.0",
    features: { email: false, protected_channels: protectedChannels },
    ws: "wss://example.invalid/events",
  };
}

test("well-formed advert parses both fields", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({ enabled: true, default_device_cap: 7 }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
  assert.deepEqual(
    parseProtectedChannelsFeature({ enabled: false, default_device_cap: 5 }),
    {
      enabled: false,
      defaultDeviceCap: 5,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("device cap 0 (unlimited) is kept as 0, not unknown", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({ enabled: true, default_device_cap: 0 }),
    {
      enabled: true,
      defaultDeviceCap: 0,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("u32 bounds: max accepted, one above refused", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 4_294_967_295,
    }),
    {
      enabled: true,
      defaultDeviceCap: 4_294_967_295,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 4_294_967_296,
    }),
    OFF,
  );
});

test("unknown extra keys are tolerated", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 3,
      future_field: { x: 1 },
    }),
    {
      enabled: true,
      defaultDeviceCap: 3,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("malformed advert values are all off", () => {
  const cases: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["true", true],
    ["string", "enabled"],
    ["number", 1],
    ["array", [true, 5]],
    ["empty object", {}],
    ["enabled missing", { default_device_cap: 5 }],
    ["enabled null", { enabled: null, default_device_cap: 5 }],
    ["enabled string", { enabled: "true", default_device_cap: 5 }],
    ["enabled number", { enabled: 1, default_device_cap: 5 }],
    ["enabled object", { enabled: {}, default_device_cap: 5 }],
    ["cap missing", { enabled: true }],
    ["cap null", { enabled: true, default_device_cap: null }],
    ["cap string", { enabled: true, default_device_cap: "5" }],
    ["cap negative", { enabled: true, default_device_cap: -1 }],
    ["cap fraction", { enabled: true, default_device_cap: 1.5 }],
    ["cap NaN", { enabled: true, default_device_cap: Number.NaN }],
    ["cap Infinity", { enabled: true, default_device_cap: Infinity }],
    ["cap bigint", { enabled: true, default_device_cap: 5n }],
  ];
  for (const [name, raw] of cases) {
    assert.deepEqual(parseProtectedChannelsFeature(raw), OFF, name);
  }
});

test("each call returns a fresh object", () => {
  const a = parseProtectedChannelsFeature(null);
  a.enabled = true;
  assert.deepEqual(parseProtectedChannelsFeature(null), OFF);
});

/** `formats_v2` values that are not the boolean `true` (nor `false`). */
const MALFORMED_FORMATS_V2: [string, unknown][] = [
  ["string true", "true"],
  ["string false", "false"],
  ["number 1", 1],
  ["number 0", 0],
  ["null", null],
  ["object", {}],
  ["object with value", { value: true }],
  ["array", [true]],
];

test("S2 formats_v2: true is true, with enabled and the cap untouched", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
  // the server advertises formats_v2 as configured, even with growth off
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: false,
      default_device_cap: 5,
      formats_v2: true,
    }),
    {
      enabled: false,
      defaultDeviceCap: 5,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 0,
      formats_v2: false,
    }),
    {
      enabled: true,
      defaultDeviceCap: 0,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("S2 formats_v2 absent (an S1 server) is false", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({ enabled: true, default_device_cap: 7 }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: undefined,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("S2 formats_v2 malformed is false and never turns enabled off", () => {
  for (const [name, value] of MALFORMED_FORMATS_V2) {
    assert.deepEqual(
      parseProtectedChannelsFeature({
        enabled: true,
        default_device_cap: 7,
        formats_v2: value,
      }),
      {
        enabled: true,
        defaultDeviceCap: 7,
        formatsV2: false,
        historySetting: false,
        ...NO_FILES,
      },
      `enabled on, ${name}`,
    );
    assert.deepEqual(
      parseProtectedChannelsFeature({
        enabled: false,
        default_device_cap: 5,
        formats_v2: value,
      }),
      {
        enabled: false,
        defaultDeviceCap: 5,
        formatsV2: false,
        historySetting: false,
        ...NO_FILES,
      },
      `enabled off, ${name}`,
    );
  }
});

test("S2 an S1 root parses byte-identically, apart from formatsV2: false", async () => {
  // The S1 parser's output (W4-0 base) serialized, plus the S2 key and then
  // the S4 key, last.
  const s1: [string, unknown, string][] = [
    [
      "on",
      { enabled: true, default_device_cap: 7 },
      '{"enabled":true,"defaultDeviceCap":7,"formatsV2":false,"historySetting":false,"ownerRecovery":false,"attachments":false,"attachmentMaxSize":20971520,"attachmentsPerMessage":5}',
    ],
    [
      "off",
      { enabled: false, default_device_cap: 5 },
      '{"enabled":false,"defaultDeviceCap":5,"formatsV2":false,"historySetting":false,"ownerRecovery":false,"attachments":false,"attachmentMaxSize":20971520,"attachmentsPerMessage":5}',
    ],
    [
      "unlimited",
      { enabled: true, default_device_cap: 0 },
      '{"enabled":true,"defaultDeviceCap":0,"formatsV2":false,"historySetting":false,"ownerRecovery":false,"attachments":false,"attachmentMaxSize":20971520,"attachmentsPerMessage":5}',
    ],
    [
      "malformed",
      { enabled: "yes", default_device_cap: 5 },
      '{"enabled":false,"defaultDeviceCap":null,"formatsV2":false,"historySetting":false,"ownerRecovery":false,"attachments":false,"attachmentMaxSize":20971520,"attachmentsPerMessage":5}',
    ],
  ];
  for (const [name, advert, json] of s1) {
    assert.equal(
      JSON.stringify(parseProtectedChannelsFeature(advert)),
      json,
      `parse ${name}`,
    );
    const { client } = fakeClient(async () => root(advert));
    assert.equal(
      JSON.stringify(await fetchProtectedChannelsFlag(client)),
      json,
      `fetch ${name}`,
    );
  }
});

test("S2 formats_v2 changes only formatsV2, and a malformed advert stays off", () => {
  const adverts: [string, unknown][] = [
    ["on", { enabled: true, default_device_cap: 7 }],
    ["off", { enabled: false, default_device_cap: 5 }],
    ["cap missing", { enabled: true }],
    ["cap string", { enabled: true, default_device_cap: "5" }],
    ["enabled string", { enabled: "true", default_device_cap: 5 }],
    ["enabled missing", { default_device_cap: 5 }],
  ];
  const values: [string, unknown][] = [
    ["true", true],
    ["false", false],
    ...MALFORMED_FORMATS_V2,
  ];
  for (const [aName, advert] of adverts) {
    const base = parseProtectedChannelsFeature(advert);
    const wellFormed = base.defaultDeviceCap !== null;
    for (const [vName, value] of values) {
      const got = parseProtectedChannelsFeature({
        ...(advert as object),
        formats_v2: value,
      });
      const label = `${aName}, formats_v2 ${vName}`;
      assert.equal(got.enabled, base.enabled, `enabled: ${label}`);
      assert.equal(
        got.defaultDeviceCap,
        base.defaultDeviceCap,
        `cap: ${label}`,
      );
      assert.equal(
        got.formatsV2,
        wellFormed && value === true,
        `formatsV2: ${label}`,
      );
    }
  }
});

test("S2 fetch reads formats_v2 inside features.protected_channels only", async () => {
  const on = fakeClient(async () =>
    root({ enabled: true, default_device_cap: 3, formats_v2: true }),
  );
  assert.deepEqual(await fetchProtectedChannelsFlag(on.client), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: false,
    ...NO_FILES,
  });
  // the key one level up (beside protected_channels) is not the advert
  const misplaced = fakeClient(async () => ({
    features: {
      formats_v2: true,
      protected_channels: { enabled: true, default_device_cap: 3 },
    },
  }));
  assert.deepEqual(await fetchProtectedChannelsFlag(misplaced.client), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: false,
    historySetting: false,
    ...NO_FILES,
  });
});

/** `history_setting` values that are not the boolean `true`. */
const NOT_TRUE_HISTORY: [string, unknown][] = [
  ["absent", undefined],
  ["false", false],
  ["string true", "true"],
  ["string false", "false"],
  ["number 1", 1],
  ["number 0", 0],
  ["null", null],
  ["object", {}],
  ["object with value", { value: true }],
  ["array", [true]],
];

/** Runs `body` with `console.warn` captured, and gives back the lines. */
async function captureWarnings(body: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await body();
  } finally {
    console.warn = original;
  }
  return lines;
}

let freshModules = 0;

/** A new instance of the module, so its log-once state starts clean. */
async function freshFlagModule(): Promise<
  typeof import("./protectedChannelsFlag.ts")
> {
  freshModules += 1;
  const specifier = `./protectedChannelsFlag.ts?fresh=${freshModules}`;
  return (await import(
    specifier
  )) as typeof import("./protectedChannelsFlag.ts");
}

test("S4 history_setting: true is true with enabled and formats_v2 on", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: true,
      history_setting: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: true,
      historySetting: true,
      ...NO_FILES,
    },
  );
  // the unlimited cap and the key order make no difference
  assert.deepEqual(
    parseProtectedChannelsFeature({
      history_setting: true,
      ios: false,
      formats_v2: true,
      default_device_cap: 0,
      enabled: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 0,
      formatsV2: true,
      historySetting: true,
      ...NO_FILES,
    },
  );
});

test("S4 history_setting absent, false or malformed is false", () => {
  for (const [name, value] of NOT_TRUE_HISTORY) {
    assert.deepEqual(
      parseProtectedChannelsFeature({
        enabled: true,
        default_device_cap: 7,
        formats_v2: true,
        history_setting: value,
      }),
      {
        enabled: true,
        defaultDeviceCap: 7,
        formatsV2: true,
        historySetting: false,
        ...NO_FILES,
      },
      name,
    );
  }
  // a server before S4 sends no such key at all
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("S4 history_setting stays false while enabled is false", () => {
  // the server advertises history_setting as configured, even with growth off
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: false,
      default_device_cap: 5,
      formats_v2: true,
      history_setting: true,
    }),
    {
      enabled: false,
      defaultDeviceCap: 5,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: false,
      default_device_cap: 5,
      history_setting: true,
    }),
    {
      enabled: false,
      defaultDeviceCap: 5,
      formatsV2: false,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("S4 history_setting is forced false while formats_v2 is off", async () => {
  const offs: [string, unknown][] = [
    ["absent", undefined],
    ["false", false],
    ...MALFORMED_FORMATS_V2,
  ];
  await captureWarnings(() => {
    for (const [name, value] of offs) {
      assert.deepEqual(
        parseProtectedChannelsFeature({
          enabled: true,
          default_device_cap: 7,
          formats_v2: value,
          history_setting: true,
        }),
        {
          enabled: true,
          defaultDeviceCap: 7,
          formatsV2: false,
          historySetting: false,
          ...NO_FILES,
        },
        `formats_v2 ${name}`,
      );
    }
  });
});

test("S4 history_setting never moves enabled, the cap or formatsV2", async () => {
  const adverts: [string, Record<string, unknown>][] = [
    ["on", { enabled: true, default_device_cap: 7 }],
    ["on, v2", { enabled: true, default_device_cap: 7, formats_v2: true }],
    [
      "unlimited, v2",
      { enabled: true, default_device_cap: 0, formats_v2: true },
    ],
    ["off", { enabled: false, default_device_cap: 5 }],
    ["off, v2", { enabled: false, default_device_cap: 5, formats_v2: true }],
    ["cap missing", { enabled: true, formats_v2: true }],
    [
      "cap string",
      { enabled: true, default_device_cap: "5", formats_v2: true },
    ],
    ["enabled string", { enabled: "true", default_device_cap: 5 }],
    ["enabled missing", { default_device_cap: 5, formats_v2: true }],
  ];
  const values: [string, unknown][] = [["true", true], ...NOT_TRUE_HISTORY];
  let checked = 0;
  await captureWarnings(() => {
    for (const [aName, advert] of adverts) {
      const base = parseProtectedChannelsFeature(advert);
      assert.equal(base.historySetting, false, `base: ${aName}`);
      for (const [vName, value] of values) {
        const got = parseProtectedChannelsFeature({
          ...advert,
          history_setting: value,
        });
        const label = `${aName}, history_setting ${vName}`;
        assert.equal(got.enabled, base.enabled, `enabled: ${label}`);
        assert.equal(
          got.defaultDeviceCap,
          base.defaultDeviceCap,
          `cap: ${label}`,
        );
        assert.equal(got.formatsV2, base.formatsV2, `formatsV2: ${label}`);
        assert.equal(
          got.historySetting,
          value === true && base.enabled && base.formatsV2,
          `historySetting: ${label}`,
        );
        checked += 1;
      }
    }
  });
  assert.equal(checked, 9 * 11);
});

test("S4 a non-object block or a malformed advert keeps historySetting false", () => {
  const cases: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["true", true],
    ["string", "history_setting"],
    ["number", 1],
    ["array", [{ history_setting: true }]],
    ["only the key", { history_setting: true }],
    ["enabled missing", { default_device_cap: 5, history_setting: true }],
    [
      "enabled string",
      {
        enabled: "true",
        default_device_cap: 5,
        formats_v2: true,
        history_setting: true,
      },
    ],
    ["cap missing", { enabled: true, formats_v2: true, history_setting: true }],
    [
      "cap negative",
      {
        enabled: true,
        default_device_cap: -1,
        formats_v2: true,
        history_setting: true,
      },
    ],
  ];
  for (const [name, raw] of cases) {
    assert.deepEqual(parseProtectedChannelsFeature(raw), OFF, name);
  }
});

test("S4 the wire key is history_setting, never historySetting", () => {
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: true,
      historySetting: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
  // and the iPhone switch beside it is not the history setting
  assert.deepEqual(
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
      formats_v2: true,
      ios: true,
    }),
    {
      enabled: true,
      defaultDeviceCap: 7,
      formatsV2: true,
      historySetting: false,
      ...NO_FILES,
    },
  );
});

test("S4 history_setting without formats_v2 is logged once", async () => {
  const noV2 = { enabled: true, default_device_cap: 7, history_setting: true };
  const fresh = await freshFlagModule();
  assert.notEqual(
    fresh.parseProtectedChannelsFeature,
    parseProtectedChannelsFeature,
    "a new module instance",
  );
  const lines = await captureWarnings(async () => {
    for (let i = 0; i < 3; i++) {
      assert.equal(
        fresh.parseProtectedChannelsFeature(noV2).historySetting,
        false,
      );
    }
    const { client } = fakeClient(async () => root(noV2));
    const fetched = await fresh.fetchProtectedChannelsFlag(client);
    assert.equal(fetched.historySetting, false);
  });
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^\[protected\] /);
  assert.match(lines[0], /history_setting/);
  assert.match(lines[0], /formats_v2/);

  // nothing to say when the advert is usable, off, or simply has no history
  const quiet = await freshFlagModule();
  const silent = await captureWarnings(() => {
    quiet.parseProtectedChannelsFeature({ ...noV2, formats_v2: true });
    quiet.parseProtectedChannelsFeature({ ...noV2, history_setting: false });
    quiet.parseProtectedChannelsFeature({ ...noV2, history_setting: "true" });
    quiet.parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 7,
    });
    quiet.parseProtectedChannelsFeature({ ...noV2, default_device_cap: "7" });
    quiet.parseProtectedChannelsFeature(null);
  });
  assert.deepEqual(silent, []);
});

test("S4 fetch reads history_setting inside features.protected_channels only", async () => {
  const on = fakeClient(async () =>
    root({
      enabled: true,
      default_device_cap: 3,
      formats_v2: true,
      history_setting: true,
    }),
  );
  assert.deepEqual(await fetchProtectedChannelsFlag(on.client), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: true,
    ...NO_FILES,
  });
  // the key one level up (beside protected_channels) is not the advert
  const misplaced = fakeClient(async () => ({
    features: {
      history_setting: true,
      protected_channels: {
        enabled: true,
        default_device_cap: 3,
        formats_v2: true,
      },
    },
  }));
  assert.deepEqual(await fetchProtectedChannelsFlag(misplaced.client), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: false,
    ...NO_FILES,
  });
});

test("fetch asks GET / once and parses the advert", async () => {
  const { client, paths } = fakeClient(async () =>
    root({ enabled: true, default_device_cap: 7 }),
  );
  assert.deepEqual(await fetchProtectedChannelsFlag(client), {
    enabled: true,
    defaultDeviceCap: 7,
    formatsV2: false,
    historySetting: false,
    ...NO_FILES,
  });
  assert.deepEqual(paths, ["/"]);
});

test("fetch: missing or malformed body is off", async () => {
  const bodies: [string, unknown][] = [
    ["null body", null],
    ["string body", "ok"],
    ["array body", [root({ enabled: true, default_device_cap: 7 })]],
    ["no features", { revolt: "0.8.0" }],
    ["features null", { features: null }],
    ["features array", { features: [] }],
    ["no protected_channels (older server)", { features: { email: true } }],
    ["protected_channels malformed", root({ enabled: "yes" })],
  ];
  for (const [name, body] of bodies) {
    const { client } = fakeClient(async () => body);
    assert.deepEqual(await fetchProtectedChannelsFlag(client), OFF, name);
  }
});

test("fetch: a failed request is off and never rejects", async () => {
  const rejecting = fakeClient(() => Promise.reject(new Error("503")));
  assert.deepEqual(await fetchProtectedChannelsFlag(rejecting.client), OFF);

  const throwing: ProtectedFlagClient = {
    api: {
      get() {
        throw new TypeError("network");
      },
    },
  };
  assert.deepEqual(await fetchProtectedChannelsFlag(throwing), OFF);
});

/** The backend advert shape, copied in-repo from `root.rs` (always present). */
const BACKEND = JSON.parse(
  readFileSync(
    new URL(
      "./__fixtures__/protected/backend-protected-channels-flag.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { advert_path: string[]; struct_fields: string[] };

/** The whole struct, in order. `ios` is advertised but never read here. */
const STRUCT_FIELDS = [
  "enabled: bool",
  "default_device_cap: u32",
  "formats_v2: bool",
  "history_setting: bool",
  "ios: bool",
  "attachments: bool",
  "attachment_max_size: Option<u64>",
  "attachments_per_message: Option<usize>",
  "owner_recovery: bool",
  "servers: bool",
  "server_max_text_channels: u32",
  "server_sizes: Vec<ProtectedServerSizeFeature>",
];

/** `pub name: type,` of every struct field, generics included. */
const FIELD = /pub (\w+): ([\w<>]+),/g;

test("FE-M1 fetch: a failed request keeps the last good flag, the same object; an answer never does", async () => {
  const good = parseProtectedChannelsFeature({
    enabled: true,
    default_device_cap: 7,
    attachments: true,
  });
  let asked = 0;
  const last = () => (asked++, good);
  const failing = fakeClient(() => Promise.reject(new Error("offline")));
  assert.equal(await fetchProtectedChannelsFlag(failing.client, last), good);
  assert.equal(asked, 1);
  const none = await fetchProtectedChannelsFlag(
    failing.client,
    () => undefined,
  );
  assert.deepEqual(none, OFF, "no good answer yet");
  // Asked only once the request has failed: a newer answer counts.
  let newest: ProtectedChannelsAdvert = OFF;
  let reject: (e: unknown) => void = () => undefined;
  const slow = fetchProtectedChannelsFlag(
    fakeClient(() => new Promise((_resolve, r) => (reject = r))).client,
    () => newest,
  );
  newest = good;
  reject(new Error("timeout"));
  assert.equal(await slow, good);
  // An answer replaces it, also a malformed or an off one.
  for (const body of [null, "x", {}, root(undefined), root({ enabled: "x" })]) {
    const { client } = fakeClient(() => Promise.resolve(body));
    assert.deepEqual(await fetchProtectedChannelsFlag(client, last), OFF);
  }
  assert.equal(asked, 1, "never asked for an answer");
});

test("FE-M1 the re-read bound: at most once per 30 s, whoever started the last read", () => {
  let now = 5_000;
  const gate = new FlagRereadGate(undefined, () => now);
  assert.equal(PROTECTED_FLAG_REREAD_MS, 30_000);
  assert.equal(gate.take(), true, "the first");
  now += 29_999;
  assert.equal(gate.take(), false);
  now += 1;
  assert.equal(gate.take(), true);
  now += 20_000;
  gate.note();
  now += 20_000;
  assert.equal(gate.take(), false, "a noted read counts");
  now += 10_000;
  assert.equal(gate.take(), true);
  now -= 60_000;
  assert.equal(gate.take(), true, "a clock that went back is due");
  assert.equal(gate.take(), false);
});

test("pinned backend advert shape drives the parser", async () => {
  assert.deepEqual(BACKEND.struct_fields, STRUCT_FIELDS);
  const [
    enabledKey,
    capKey,
    formatsKey,
    historyKey,
    ,
    filesKey,
    maxSizeKey,
    perMessageKey,
  ] = BACKEND.struct_fields.map((f) => f.split(": ")[0]);
  const advert = { [enabledKey]: true, [capKey]: 3, [formatsKey]: true };
  assert.deepEqual(parseProtectedChannelsFeature(advert), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: false,
    ...NO_FILES,
  });
  // enabled and the cap are load-bearing: dropping either one fails closed
  for (const key of [enabledKey, capKey]) {
    const partial: Record<string, unknown> = { ...advert };
    delete partial[key];
    assert.deepEqual(parseProtectedChannelsFeature(partial), OFF, key);
  }
  // formats_v2 is not (OR-12): dropping it leaves enabled on, formatsV2 false
  const noFormats: Record<string, unknown> = { ...advert };
  delete noFormats[formatsKey];
  assert.deepEqual(parseProtectedChannelsFeature(noFormats), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: false,
    historySetting: false,
    ...NO_FILES,
  });
  // and the fetch reads it at the backend's path (`features.protected_channels`)
  assert.deepEqual(BACKEND.advert_path, ["features", "protected_channels"]);
  const body = BACKEND.advert_path.reduceRight<unknown>(
    (inner, key) => ({ [key]: inner }),
    advert,
  );
  const { client } = fakeClient(() => Promise.resolve(body));
  assert.deepEqual(await fetchProtectedChannelsFlag(client), {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: false,
    ...NO_FILES,
  });
  // S4: the history key, by the backend's name, at the same path
  assert.equal(historyKey, "history_setting");
  const withHistory = { ...advert, [historyKey]: true };
  const on = {
    enabled: true,
    defaultDeviceCap: 3,
    formatsV2: true,
    historySetting: true,
    ...NO_FILES,
  };
  assert.deepEqual(parseProtectedChannelsFeature(withHistory), on);
  const historyBody = BACKEND.advert_path.reduceRight<unknown>(
    (inner, key) => ({ [key]: inner }),
    withHistory,
  );
  const history = fakeClient(() => Promise.resolve(historyBody));
  assert.deepEqual(await fetchProtectedChannelsFlag(history.client), on);
  // S3: the file keys, by the backend's names
  assert.deepEqual(
    parseProtectedChannelsFeature({
      ...withHistory,
      [filesKey]: true,
      [maxSizeKey]: 1_000_000,
      [perMessageKey]: 3,
    }),
    {
      ...on,
      attachments: true,
      attachmentMaxSize: 1_000_000,
      attachmentsPerMessage: 3,
    },
  );
});

test("the backend fixture matches the backend source", (t) => {
  // Never an older backend worktree: it lacks the S3 fields.
  const dir =
    process.env.SLOGA_BACKEND_DIR ??
    process.env.W4_BACKEND_DIR ??
    "/home/mcp/wt-protected-s3-be";
  const file = join(dir, "crates/delta/src/routes/root.rs");
  if (!existsSync(file)) {
    t.skip(`backend source absent: ${file}`);
    return;
  }
  const src = readFileSync(file, "utf8");
  const struct = src.match(
    /pub struct ProtectedChannelsFeature \{([\s\S]*?)\n\}/,
  );
  assert.ok(struct, "ProtectedChannelsFeature struct not found");
  const fields = [...struct[1].matchAll(FIELD)].map((m) => `${m[1]}: ${m[2]}`);
  // exact, in order
  assert.deepEqual(fields, BACKEND.struct_fields);
  assert.match(
    src,
    /pub protected_channels: ProtectedChannelsFeature,/,
    "RevoltFeatures.protected_channels",
  );
  assert.match(src, /pub features: RevoltFeatures,/, "RevoltConfig.features");
});

test("S2 backend source: formats_v2 is a bool inside protected_channels", (t) => {
  const dir = process.env.SLOGA_BACKEND_DIR;
  if (!dir) {
    t.skip("backend cross-check not run: set SLOGA_BACKEND_DIR (S4 backend)");
    return;
  }
  const file = join(dir, "crates/delta/src/routes/root.rs");
  assert.ok(existsSync(file), `SLOGA_BACKEND_DIR is not a backend: ${file}`);
  const src = readFileSync(file, "utf8");
  // the struct, with its attribute lines: no serde renaming anywhere in it
  const struct = src.match(
    /((?:#\[[^\n]*\]\n)*)pub struct ProtectedChannelsFeature \{([\s\S]*?)\n\}/,
  );
  assert.ok(struct, "ProtectedChannelsFeature struct not found");
  // S3: the one serde attribute is the two limits' "absent when None", which
  // renames nothing
  const serde = struct[0].match(/#\[serde[^\n]*\]/g) ?? [];
  assert.deepEqual(serde, [
    '#[serde(skip_serializing_if = "Option::is_none")]',
    '#[serde(skip_serializing_if = "Option::is_none")]',
  ]);
  const fields = [...struct[2].matchAll(FIELD)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(fields, STRUCT_FIELDS);
  // advertised under `features.protected_channels`, as configured
  const advert = src.match(
    /protected_channels: ProtectedChannelsFeature \{([\s\S]*?)\n\s*\},/,
  );
  assert.ok(advert, "the protected_channels advert literal not found");
  assert.match(
    advert[1],
    /\bformats_v2: config\.features\.protected_channels\.formats_v2,/,
  );
  assert.match(
    src,
    /\n {4}pub protected_channels: ProtectedChannelsFeature,/,
    "RevoltFeatures.protected_channels",
  );
});

test("S4 backend source: history_setting is a bool, advertised as configured", (t) => {
  const dir = process.env.SLOGA_BACKEND_DIR;
  if (!dir) {
    t.skip("backend cross-check not run: set SLOGA_BACKEND_DIR (S4 backend)");
    return;
  }
  const file = join(dir, "crates/delta/src/routes/root.rs");
  assert.ok(existsSync(file), `SLOGA_BACKEND_DIR is not a backend: ${file}`);
  const src = readFileSync(file, "utf8");
  const struct = src.match(
    /pub struct ProtectedChannelsFeature \{([\s\S]*?)\n\}/,
  );
  assert.ok(struct, "ProtectedChannelsFeature struct not found");
  const keys = [...struct[1].matchAll(FIELD)].map((m) => m[1]);
  assert.deepEqual(
    keys,
    STRUCT_FIELDS.map((f) => f.split(": ")[0]),
  );
  assert.match(struct[1], /\n {4}pub history_setting: bool,/);
  const advert = src.match(
    /protected_channels: ProtectedChannelsFeature \{([\s\S]*?)\n\s*\},/,
  );
  assert.ok(advert, "the protected_channels advert literal not found");
  // the plain configured value: the server ties it to neither `enabled` nor
  // `formats_v2`, which is why the parser has to combine the three itself
  assert.match(
    advert[1],
    /\bhistory_setting: config\.features\.protected_channels\.history_setting,/,
  );
  assert.doesNotMatch(advert[1], /history_setting[^,]*&&/);
  assert.doesNotMatch(advert[1], /&&[^,]*history_setting/);
});

// ---- S3: channel files ------------------------------------------------------

const FILES_ON = {
  enabled: true,
  default_device_cap: 7,
  attachments: true,
  attachment_max_size: 20_971_520,
  attachments_per_message: 5,
};

/** The three S3 fields of an answer. */
const files = (raw: unknown) => {
  const f = parseProtectedChannelsFeature(raw);
  return [f.attachments, f.attachmentMaxSize, f.attachmentsPerMessage];
};

test("S3 limits: the default is the native 20 MiB, not the plaintext 20 MB", () => {
  assert.equal(PROTECTED_ATTACHMENT_DEFAULT_MAX_SIZE, 20 * 1024 * 1024);
  assert.equal(PROTECTED_ATTACHMENT_SIZE_CEILING, 20 * 1024 * 1024);
  assert.equal(PROTECTED_ATTACHMENTS_PER_MESSAGE_MAX, 5);
  assert.deepEqual(files(FILES_ON), [true, 20_971_520, 5]);
});

test("S3 attachments is not combined with enabled, formats_v2 or history_setting", () => {
  let checked = 0;
  for (const enabled of [true, false]) {
    for (const formats_v2 of [true, false, undefined]) {
      for (const history_setting of [true, false, undefined]) {
        for (const attachments of [true, false]) {
          const got = parseProtectedChannelsFeature({
            enabled,
            default_device_cap: 5,
            formats_v2,
            history_setting,
            attachments,
          });
          const label = JSON.stringify({ enabled, formats_v2, attachments });
          assert.equal(got.attachments, attachments, label);
          // and it moves none of the others
          assert.equal(got.enabled, enabled, label);
          assert.equal(got.defaultDeviceCap, 5, label);
          assert.equal(got.formatsV2, formats_v2 === true, label);
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 36);
});

test("S3 attachments: only a literal true; absent or malformed is off", () => {
  for (const v of [undefined, null, false, "true", "false", 1, 0, {}, [true]]) {
    const got = parseProtectedChannelsFeature({ ...FILES_ON, attachments: v });
    assert.equal(got.attachments, false, String(v));
    assert.equal(got.enabled, true, String(v));
  }
  const { attachments: _drop, ...older } = FILES_ON;
  assert.equal(parseProtectedChannelsFeature(older).attachments, false);
});

test("S3 a malformed advert is off whatever attachments says", () => {
  const { enabled: _e, ...noEnabled } = FILES_ON;
  const { default_device_cap: _c, ...noCap } = FILES_ON;
  for (const raw of [
    noEnabled,
    noCap,
    { ...FILES_ON, enabled: "true" },
    { ...FILES_ON, enabled: null },
    { ...FILES_ON, default_device_cap: -1 },
    { ...FILES_ON, default_device_cap: "5" },
    { ...FILES_ON, default_device_cap: 1.5 },
    [FILES_ON],
    null,
    "attachments",
  ]) {
    assert.deepEqual(parseProtectedChannelsFeature(raw), OFF);
  }
});

test("S3 limits: a malformed one is the default and never moves attachments", () => {
  const badSizes = [
    undefined,
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Infinity,
    2 ** 53,
    "1000",
    5n,
    {},
    [1000],
    true,
  ];
  for (const v of badSizes) {
    for (const attachments of [true, false]) {
      assert.deepEqual(
        files({ ...FILES_ON, attachments, attachment_max_size: v }),
        [attachments, 20_971_520, 5],
        String(v),
      );
    }
  }
  for (const v of [undefined, null, 0, -1, 1.5, 6, 50, Number.NaN, "3", {}]) {
    for (const attachments of [true, false]) {
      assert.deepEqual(
        files({ ...FILES_ON, attachments, attachments_per_message: v }),
        [attachments, 20_971_520, 5],
        String(v),
      );
    }
  }
});

test("S3 limits: a smaller one is taken, a larger one stops at the ceiling", () => {
  for (const [v, want] of [
    [1, 1],
    [20_000_000, 20_000_000],
    [20_971_520, 20_971_520],
    [20_971_521, 20_971_520],
    [94_371_840, 20_971_520],
    [Number.MAX_SAFE_INTEGER, 20_971_520],
  ]) {
    assert.equal(files({ ...FILES_ON, attachment_max_size: v })[1], want);
  }
  for (const v of [1, 2, 3, 4, 5]) {
    assert.equal(files({ ...FILES_ON, attachments_per_message: v })[2], v);
  }
});

test("S3 the wire keys are snake_case only", () => {
  assert.deepEqual(
    files({
      enabled: true,
      default_device_cap: 7,
      attachments: true,
      attachmentMaxSize: 1,
      attachmentsPerMessage: 1,
    }),
    [true, 20_971_520, 5],
  );
});

test("S3 protectedAttachmentsFlagOf: a stored flag, read as strictly", () => {
  const stored = parseProtectedChannelsFeature({
    ...FILES_ON,
    attachment_max_size: 1000,
    attachments_per_message: 2,
  });
  assert.deepEqual(protectedAttachmentsFlagOf(stored), {
    attachments: true,
    attachmentMaxSize: 1000,
    attachmentsPerMessage: 2,
  });
  // the bridge's own "off" literal has no S3 keys
  for (const flag of [
    null,
    undefined,
    {},
    [],
    { enabled: true, defaultDeviceCap: 7, formatsV2: true },
    { attachments: "true" },
    { attachments: 1 },
  ]) {
    assert.deepEqual(protectedAttachmentsFlagOf(flag as object), NO_FILES_ALONE);
  }
  // a stored limit is untrusted too
  assert.deepEqual(
    protectedAttachmentsFlagOf({
      attachments: true,
      attachmentMaxSize: 9e12,
      attachmentsPerMessage: 99,
    }),
    { ...NO_FILES_ALONE, attachments: true },
  );
});

test("S5 attachmentStreamedMaxSize: only an advert above 20 MiB, kept apart", () => {
  const streamed = (v: unknown) =>
    parseProtectedChannelsFeature({ ...FILES_ON, attachment_max_size: v })
      .attachmentStreamedMaxSize;
  for (const [v, want] of [
    [20_971_521, 20_971_521],
    [90_000_001, 90_000_001],
    [5_000_000_000, 5_000_000_000],
    [256_000_000_000, 256_000_000_000],
    [256_000_000_001, 256_000_000_000],
    [Number.MAX_SAFE_INTEGER, 256_000_000_000],
  ] as [number, number][]) {
    const got = parseProtectedChannelsFeature({
      ...FILES_ON,
      attachment_max_size: v,
    });
    assert.equal(got.attachmentStreamedMaxSize, want, String(v));
    // the whole-file limit is unmoved, and nothing turns on
    assert.equal(got.attachmentMaxSize, 20_971_520, String(v));
    assert.equal(
      parseProtectedChannelsFeature({
        ...FILES_ON,
        attachments: false,
        attachment_max_size: v,
      }).attachments,
      false,
    );
  }
  // at most 20 MiB, or malformed: no key at all, so the flag is as before
  for (const v of [
    undefined,
    null,
    1,
    20_971_520,
    -5_000_000_000,
    5_000_000_000.5,
    2 ** 53,
    Infinity,
    Number.NaN,
    "5000000000",
    5n,
    {},
    [5_000_000_000],
  ]) {
    const got = parseProtectedChannelsFeature({
      ...FILES_ON,
      attachment_max_size: v,
    });
    assert.equal("attachmentStreamedMaxSize" in got, false, String(v));
    assert.equal(streamed(v), undefined, String(v));
  }
  // camelCase on the wire is not read
  assert.equal(
    parseProtectedChannelsFeature({
      ...FILES_ON,
      attachmentStreamedMaxSize: 5_000_000_000,
    }).attachmentStreamedMaxSize,
    undefined,
  );
  // a malformed advert is off whatever its size says
  assert.deepEqual(
    parseProtectedChannelsFeature({
      ...FILES_ON,
      enabled: "true",
      attachment_max_size: 5_000_000_000,
    }),
    OFF,
  );
});

test("S5 protectedAttachmentsFlagOf: the streamed size, read as strictly", () => {
  const stored = parseProtectedChannelsFeature({
    ...FILES_ON,
    attachment_max_size: 5_000_000_000,
  });
  assert.deepEqual(protectedAttachmentsFlagOf(stored), {
    ...NO_FILES_ALONE,
    attachments: true,
    attachmentStreamedMaxSize: 5_000_000_000,
  });
  for (const v of ["5000000000", 20_971_520, 2 ** 53, -1, null, {}]) {
    assert.deepEqual(
      protectedAttachmentsFlagOf({
        attachments: true,
        attachmentStreamedMaxSize: v,
      }),
      { ...NO_FILES_ALONE, attachments: true },
      String(v),
    );
  }
  assert.equal(
    protectedAttachmentsFlagOf({ attachmentStreamedMaxSize: 9e12 })
      .attachmentStreamedMaxSize,
    256_000_000_000,
  );
});

test("S3 fetch: attachments is read at the advert's path; a failure is off", async () => {
  const on = fakeClient(async () => root({ ...FILES_ON, enabled: false }));
  const got = await fetchProtectedChannelsFlag(on.client);
  assert.equal(got.enabled, false);
  assert.equal(got.attachments, true);
  const misplaced = fakeClient(async () => ({
    features: {
      attachments: true,
      protected_channels: { enabled: true, default_device_cap: 3 },
    },
  }));
  assert.equal(
    (await fetchProtectedChannelsFlag(misplaced.client)).attachments,
    false,
  );
  const failed = fakeClient(() => Promise.reject(new Error("503")));
  assert.deepEqual(await fetchProtectedChannelsFlag(failed.client), OFF);
});

test("S3 backend source: attachments is effective over e2ee only, its limits follow it", (t) => {
  const dir = process.env.SLOGA_BACKEND_DIR;
  if (!dir) {
    t.skip("backend cross-check not run: set SLOGA_BACKEND_DIR (S3 backend)");
    return;
  }
  const src = readFileSync(
    join(dir, "crates/delta/src/routes/root.rs"),
    "utf8",
  );
  assert.match(
    src,
    /let protected_attachments =\s*config\.features\.e2ee_enabled && config\.features\.protected_channels\.attachments;/,
  );
  const advert = src.match(
    /protected_channels: ProtectedChannelsFeature \{([\s\S]*?)\n\s*\},/,
  );
  assert.ok(advert, "the protected_channels advert literal not found");
  assert.match(advert[1], /\battachments: protected_attachments,/);
  assert.match(
    advert[1],
    /\battachment_max_size: protected_attachments\.then_some\(PROTECTED_ATTACHMENT_MAX_SIZE\),/,
  );
  assert.match(
    advert[1],
    /\battachments_per_message: protected_attachments\s*\.then_some\(MAX_FILES_PER_PROTECTED_MESSAGE\),/,
  );
  assert.match(
    src,
    /const PROTECTED_ATTACHMENT_MAX_SIZE: u64 = 20 \* 1024 \* 1024;/,
  );
});

// ---------------------------------------------------------------------------
// owner_recovery
// ---------------------------------------------------------------------------

test("owner_recovery is on for the boolean true alone; absent is off", async () => {
  const read = (over: Record<string, unknown>) =>
    parseProtectedChannelsFeature({
      enabled: true,
      default_device_cap: 5,
      ...over,
    }).ownerRecovery;
  assert.equal(read({ owner_recovery: true }), true);
  assert.equal(read({}), false, "a server without the flow says nothing");
  for (const v of [false, "true", 1, null, {}, []]) {
    assert.equal(read({ owner_recovery: v }), false, JSON.stringify(v));
  }
  // A channel that exists is recovered with growth switched off as well.
  assert.equal(read({ enabled: false, owner_recovery: true }), true);
  // A malformed advert is off whatever else it says.
  assert.equal(read({ enabled: "yes", owner_recovery: true }), false);
  const { client } = fakeClient(async () =>
    root({ enabled: true, default_device_cap: 5, owner_recovery: true }),
  );
  assert.equal((await fetchProtectedChannelsFlag(client)).ownerRecovery, true);
  const none = fakeClient(async () => ({ features: {} }));
  assert.equal(
    (await fetchProtectedChannelsFlag(none.client)).ownerRecovery,
    false,
  );
});

// ---------------------------------------------------------------------------
// servers
// ---------------------------------------------------------------------------

// Control: take any truthy `servers`, or drop the check of the numbers.
test("the servers part is strict, and moves nothing else", () => {
  const base = { enabled: true, default_device_cap: 5, formats_v2: true };
  const good = {
    servers: true,
    server_max_text_channels: 25,
    server_sizes: [
      { seats: 25, devices: 5 },
      { seats: 50, devices: 3 },
    ],
  };
  const plain = parseProtectedChannelsFeature(base);
  assert.equal("servers" in plain, false);
  assert.deepEqual(parseProtectedChannelsFeature({ ...base, ...good }), {
    ...plain,
    servers: { maxTextChannels: 25, sizes: good.server_sizes },
  });
  for (const over of [
    { servers: false },
    { servers: "true" },
    { servers: 1 },
    { servers: undefined },
    { server_max_text_channels: undefined },
    { server_max_text_channels: 0 },
    { server_max_text_channels: -1 },
    { server_max_text_channels: 2.5 },
    { server_max_text_channels: "25" },
    { server_sizes: undefined },
    { server_sizes: {} },
    { server_sizes: [null] },
    { server_sizes: [{ seats: 25 }] },
    { server_sizes: [{ seats: "25", devices: 5 }] },
  ]) {
    assert.deepEqual(
      parseProtectedChannelsFeature({ ...base, ...good, ...over }),
      plain,
      JSON.stringify(over),
    );
  }
});
