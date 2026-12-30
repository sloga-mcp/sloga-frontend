// Unit spec for the protected channel file policy (S3 lane F1b) - run with
// Node's built-in runner from packages/client:
//   node --test --conditions=browser components/client/protectedAttachmentPolicy.test.ts
// Focus: every state x capability x flag x allowance x file list has one
// answer, written out here by rule and not by calling the module; only
// `protected` and `grace` ever allow; the limits come from the advert and
// never from the plaintext upload limit; an unknown allowance is allowed and
// a known-full one refused; a received file is `ready` only when native says
// so.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type {
  CanAttachInput,
  ProtectedAttachRefusal,
  ProtectedFileState,
  ProtectedSendCeilingInput,
  ProtectedStorageReading,
} from "./protectedAttachmentPolicy.ts";
import {
  PROTECTED_ATTACH_REFUSALS,
  PROTECTED_FILE_STATES,
  attachRefusalTone,
  canAttach,
  fileSizeRefusal,
  protectedFileState,
  protectedSendCeiling,
  protectedSendSizeRefusal,
} from "./protectedAttachmentPolicy.ts";
import { parseProtectedChannelsFeature } from "./protectedChannelsFlag.ts";
import type { ProtectedShieldState } from "./protectedShield.ts";
import { PROTECTED_SHIELD_STATES } from "./protectedShield.ts";

const MIB20 = 20_971_520;
const ADVERT = { enabled: true, default_device_cap: 5, attachments: true };
const FLAG_ON = parseProtectedChannelsFeature(ADVERT);
const ROOM: ProtectedStorageReading = {
  used: 100,
  reserved: 0,
  allowance: 1_000_000_000,
  share_limit: 500_000_000,
};
const good = (over: Partial<CanAttachInput> = {}): CanAttachInput => ({
  channelState: "protected",
  capability: true,
  flag: FLAG_ON,
  allowance: ROOM,
  ...over,
});
/** The reason, or "ok". */
const why = (over: Partial<CanAttachInput> = {}): string => {
  const d = canAttach(good(over));
  return d.ok ? "ok" : d.reason;
};

/** Every state's own refusal; null sends. `Record`: a new state fails tsc. */
const STATE: Record<ProtectedShieldState, ProtectedAttachRefusal | null> = {
  protected: null,
  grace: null,
  resecuring: "resecuring",
  not_seated: "not_seated",
  capacity: "capacity",
  not_available: "not_available",
  unverified: "unverified",
  frozen: "frozen",
};

const STATES: [unknown, ProtectedAttachRefusal | null][] = [
  ...PROTECTED_SHIELD_STATES.map(
    (s): [unknown, ProtectedAttachRefusal | null] => [s, STATE[s]],
  ),
  // a loading shield reads as re-securing, as the composer does
  [null, "resecuring"],
  [undefined, "resecuring"],
  // a state this build does not know
  ["later_state", "unverified"],
  ["", "unverified"],
];
const CAPABILITIES: [unknown, ProtectedAttachRefusal | null][] = [
  [true, null],
  [false, "capability_missing"],
  [null, "capability_unknown"],
  [undefined, "capability_unknown"],
  [1, "capability_unknown"],
  ["true", "capability_unknown"],
];
const FLAGS: [unknown, ProtectedAttachRefusal | null][] = [
  [FLAG_ON, null],
  [{ attachments: true }, null],
  [parseProtectedChannelsFeature({ ...ADVERT, enabled: false }), null],
  [
    parseProtectedChannelsFeature({ ...ADVERT, attachments: false }),
    "flag_off",
  ],
  [parseProtectedChannelsFeature({ ...ADVERT, enabled: "yes" }), "flag_off"],
  [{ enabled: true, defaultDeviceCap: 5 }, "flag_off"],
  [{ attachments: 1 }, "flag_off"],
  [null, "flag_off"],
  [undefined, "flag_off"],
];
const ALLOWANCES: [unknown, ProtectedAttachRefusal | null][] = [
  [undefined, null],
  [null, null],
  [ROOM, null],
  [{ ...ROOM, share_limit: null }, null],
  // malformed is unknown, unknown is allowed
  [{}, null],
  ["full", null],
  [{ used: "9", reserved: 0, allowance: 1 }, null],
  [{ used: -1, reserved: 0, allowance: 0 }, null],
  [{ used: 5, reserved: Number.NaN, allowance: 1 }, null],
  [{ used: 5, reserved: 0, allowance: Infinity }, null],
  // known full
  [{ used: 10, reserved: 0, allowance: 10 }, "storage_full"],
  [{ used: 4, reserved: 6, allowance: 10 }, "storage_full"],
  [{ used: 0, reserved: 0, allowance: 0 }, "storage_full"],
  [{ used: 11, reserved: 0, allowance: 10 }, "storage_full"],
  [{ used: 0, reserved: 0, allowance: 99, share_limit: 0 }, "share_full"],
];
const STRIPPED: [unknown, ProtectedAttachRefusal | null][] = [
  [undefined, null],
  [false, null],
  [true, "flag_stripped"],
];

test("table: every state x flag x capability x allowance x strip has its one answer", () => {
  let checked = 0;
  let allowed = 0;
  for (const [channelState, state] of STATES) {
    for (const [flag, flagOff] of FLAGS) {
      for (const [capability, cap] of CAPABILITIES) {
        for (const [allowance, storage] of ALLOWANCES) {
          for (const [flagStripped, stripped] of STRIPPED) {
            const d = canAttach({
              channelState,
              flag,
              capability,
              allowance,
              flagStripped,
            } as CanAttachInput);
            const want =
              stripped ??
              (state === "unverified" ? state : null) ??
              flagOff ??
              state ??
              cap ??
              storage;
            const label = JSON.stringify({
              channelState,
              flag,
              capability,
              allowance,
              flagStripped,
            });
            assert.equal(d.ok ? null : d.reason, want, label);
            // both arms carry usable limits
            assert.equal(d.maxSize, MIB20, label);
            assert.equal(d.maxCount, 5, label);
            checked += 1;
            if (d.ok) allowed += 1;
          }
        }
      }
    }
  }
  assert.equal(checked, 12 * 9 * 6 * 15 * 3);
  // only protected and grace, with every other input right
  assert.equal(allowed, 2 * 3 * 1 * 10 * 2);
});

test("only protected and grace allow; frozen, stripped and unverified never do", () => {
  for (const s of PROTECTED_SHIELD_STATES) {
    assert.equal(
      canAttach(good({ channelState: s })).ok,
      s === "protected" || s === "grace",
      s,
    );
  }
  assert.equal(why({ channelState: "grace" }), "ok");
  assert.equal(why({ channelState: "frozen" }), "frozen");
  // the strip is its own key even where the shield still reads green
  assert.equal(why({ flagStripped: true }), "flag_stripped");
  // and a security alert outranks every other refusal
  assert.equal(
    why({ channelState: "unverified", flag: null, capability: false }),
    "unverified",
  );
});

test("the advert's attachments alone gates, not enabled", () => {
  for (const enabled of [true, false]) {
    assert.equal(
      why({ flag: parseProtectedChannelsFeature({ ...ADVERT, enabled }) }),
      "ok",
      String(enabled),
    );
  }
  assert.equal(
    why({
      flag: parseProtectedChannelsFeature({ ...ADVERT, attachments: false }),
    }),
    "flag_off",
  );
});

test("maxSize comes from the advert, else 20 MiB; never the plaintext limit", () => {
  assert.equal(canAttach(good()).maxSize, MIB20);
  assert.equal(
    canAttach(
      good({
        flag: parseProtectedChannelsFeature({
          ...ADVERT,
          attachment_max_size: 12_345,
        }),
      }),
    ).maxSize,
    12_345,
  );
  // the plaintext limit (20,000,000) is neither the default nor a clamp: a
  // file between the two fits
  assert.equal(why({ files: [{ size: 20_000_001 }] }), "ok");
  assert.equal(why({ files: [{ size: MIB20 }] }), "ok");
  assert.equal(why({ files: [{ size: MIB20 + 1 }] }), "too_big");
  // a malformed limit is the default and enables nothing
  const bad = parseProtectedChannelsFeature({
    ...ADVERT,
    attachments: false,
    attachment_max_size: "huge",
  });
  assert.equal(canAttach(good({ flag: bad })).maxSize, MIB20);
  assert.equal(why({ flag: bad }), "flag_off");
  const code = readFileSync(
    new URL("./protectedAttachmentPolicy.ts", import.meta.url),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  assert.doesNotMatch(
    code,
    /CONFIGURATION|MAX_FILE_SIZE|pickUploadLimit|E2EE_MAX_ATTACHMENT_SIZE|20_?000_?000/,
  );
});

test("files: count first, then each size, then the storage", () => {
  const n = (count: number, size = 10) =>
    Array.from({ length: count }, () => ({ size }));
  assert.equal(why({ files: [] }), "ok");
  assert.equal(why({ files: n(5) }), "ok");
  assert.equal(why({ files: n(6) }), "too_many");
  // the count outranks a size, a size outranks the storage
  assert.equal(why({ files: n(6, MIB20 + 1) }), "too_many");
  const full = { used: 10, reserved: 0, allowance: 10 };
  assert.equal(why({ files: n(1, MIB20 + 1), allowance: full }), "too_big");
  assert.equal(why({ files: n(1), allowance: full }), "storage_full");
  assert.equal(why({ files: [{ size: 10 }, { size: 0 }] }), "empty");
  for (const size of [-1, Number.NaN, Infinity]) {
    assert.equal(why({ files: [{ size }] }), "too_big", String(size));
  }
  const three = parseProtectedChannelsFeature({
    ...ADVERT,
    attachments_per_message: 3,
  });
  assert.equal(why({ flag: three, files: n(3) }), "ok");
  assert.equal(why({ flag: three, files: n(4) }), "too_many");
  assert.equal(canAttach(good({ flag: three })).maxCount, 3);
});

test("storage: files known not to fit are refused, files that may fit are not", () => {
  const room = { used: 60, reserved: 20, allowance: 100 };
  assert.equal(why({ allowance: room }), "ok");
  assert.equal(why({ allowance: room, files: [{ size: 20 }] }), "ok");
  assert.equal(why({ allowance: room, files: [{ size: 21 }] }), "storage_full");
  assert.equal(
    why({ allowance: room, files: [{ size: 11 }, { size: 10 }] }),
    "storage_full",
  );
  // the pool answers before the share, as the server does
  const both = { used: 99, reserved: 0, allowance: 100, share_limit: 5 };
  assert.equal(why({ allowance: both, files: [{ size: 10 }] }), "storage_full");
  const share = { used: 0, reserved: 0, allowance: 100, share_limit: 5 };
  assert.equal(why({ allowance: share, files: [{ size: 5 }] }), "ok");
  assert.equal(why({ allowance: share, files: [{ size: 6 }] }), "share_full");
  // unknown is allowed: the server decides
  for (const allowance of [undefined, null, {} as never]) {
    assert.equal(why({ allowance, files: [{ size: MIB20 }] }), "ok");
  }
});

test("fileSizeRefusal: empty, too big, fine", () => {
  assert.equal(fileSizeRefusal(0, 10), "empty");
  assert.equal(fileSizeRefusal(1, 10), null);
  assert.equal(fileSizeRefusal(10, 10), null);
  assert.equal(fileSizeRefusal(11, 10), "too_big");
  assert.equal(fileSizeRefusal(Number.NaN, 10), "too_big");
  assert.equal(fileSizeRefusal("5" as never, 10), "too_big");
});

test("every refusal is reachable, and only a failed verification is an alert", () => {
  const seen = new Set<string>();
  const full = { used: 1, reserved: 0, allowance: 1 };
  const cases: Partial<CanAttachInput>[] = [
    { flagStripped: true },
    { flag: null },
    { capability: false },
    { capability: null },
    { files: Array.from({ length: 6 }, () => ({ size: 1 })) },
    { files: [{ size: 0 }] },
    { files: [{ size: MIB20 + 1 }] },
    { allowance: full },
    { allowance: { used: 0, reserved: 0, allowance: 9, share_limit: 0 } },
    ...PROTECTED_SHIELD_STATES.map((s) => ({ channelState: s })),
  ];
  for (const c of cases) seen.add(why(c));
  seen.delete("ok");
  assert.deepEqual([...seen].sort(), [...PROTECTED_ATTACH_REFUSALS].sort());
  const alerts = PROTECTED_ATTACH_REFUSALS.filter(
    (r) => attachRefusalTone(r) === "alert",
  );
  assert.deepEqual(alerts, ["flag_stripped", "unverified"]);
  // the device that can't yet is grey
  assert.equal(attachRefusalTone("capability_missing"), "quiet");
});

test("received files: native's states and reasons; anything unknown is failed", () => {
  const cases: [string, string | undefined, ProtectedFileState][] = [
    ["ready", undefined, "ready"],
    ["pending", undefined, "pending"],
    ["expired", undefined, "unavailable"],
    ["failed", "unavailable", "unavailable"],
    ["failed", "unsupported", "unsupported"],
    ["failed", "too_large", "too_large"],
    ["failed", "malformed", "malformed"],
    ["failed", "conflict", "conflict"],
    ["failed", undefined, "failed"],
    ["failed", "later_reason", "failed"],
    // never a state the caller sets, and never ready by reason
    ["failed", "ready", "failed"],
    ["failed", "downloading", "failed"],
    ["downloading", undefined, "failed"],
    ["deleted", undefined, "failed"],
    ["Ready", undefined, "failed"],
    ["", undefined, "failed"],
    ["later_state", undefined, "failed"],
  ];
  for (const [state, fail_reason, want] of cases) {
    assert.equal(
      protectedFileState({ state, fail_reason }),
      want,
      `${state}/${fail_reason}`,
    );
  }
  for (const s of cases.map((c) => c[2])) {
    assert.ok(PROTECTED_FILE_STATES.includes(s), s);
  }
  // Received files only: a file being sent has the draft's own states.
  assert.deepEqual(PROTECTED_FILE_STATES.slice(8), [
    "downloading",
    "limited",
    "type_unsupported",
    "not_ready",
    "downloads_frozen",
    "deleted",
    "deleting",
  ]);
  assert.equal(new Set(PROTECTED_FILE_STATES).size, 15);
});

test("pure: no Solid, SDK, lingui or app import", () => {
  const src = readFileSync(
    new URL("./protectedAttachmentPolicy.ts", import.meta.url),
    "utf8",
  );
  const runtime = [...src.matchAll(/^import (?!type)[^;]*from "([^"]+)";/gm)];
  // `e2eeSizes.ts` is plain literals and imports nothing
  assert.deepEqual(
    runtime.map((m) => m[1]),
    ["../common/lib/e2eeSizes.ts", "./protectedChannelsFlag.ts"],
  );
});

// ---- The send ceiling: 20 MiB unless probe, advert and limit all agree ----

const BIG = 5_000_000_000;
const LIMIT = 10_000_000_000;
const CHUNKED_FLOOR = 90_000_000;
const STREAMED = 256_000_000_000;
const BIG_FLAG = parseProtectedChannelsFeature({
  ...ADVERT,
  attachment_max_size: BIG,
});
const ceil = (over: Partial<ProtectedSendCeilingInput> = {}): number =>
  protectedSendCeiling({
    flag: BIG_FLAG,
    channelStreams: true,
    encryptedLimit: LIMIT,
    ...over,
  });

test("send ceiling: 20 MiB by default", () => {
  for (const flag of [null, undefined, {}, FLAG_ON]) {
    assert.equal(
      protectedSendCeiling({
        flag,
        channelStreams: undefined,
        encryptedLimit: undefined,
      }),
      MIB20,
    );
  }
  // today's server: probe and limit both fine, the advert says 20 MiB
  assert.equal(ceil({ flag: FLAG_ON }), MIB20);
});

test("send ceiling: the probe alone raises nothing", () => {
  for (const advert of [MIB20, MIB20 - 1, 1000, undefined]) {
    const flag = parseProtectedChannelsFeature({
      ...ADVERT,
      attachment_max_size: advert,
    });
    assert.equal(ceil({ flag }), Math.min(advert ?? MIB20, MIB20));
  }
  // files off: a big size with them is still nothing
  const off = parseProtectedChannelsFeature({
    ...ADVERT,
    attachments: false,
    attachment_max_size: BIG,
  });
  assert.equal(ceil({ flag: off }), MIB20);
});

test("send ceiling: the advert alone raises nothing", () => {
  for (const channelStreams of [false, null, undefined, "true", 1, {}]) {
    assert.equal(
      ceil({ channelStreams: channelStreams as boolean }),
      MIB20,
      String(channelStreams),
    );
  }
  // probe and advert, but no known encrypted limit
  for (const encryptedLimit of [
    undefined,
    null,
    Number.NaN,
    Infinity,
    1.5e10 + 0.5,
    "10000000000",
  ]) {
    assert.equal(
      ceil({ encryptedLimit: encryptedLimit as number }),
      MIB20,
      String(encryptedLimit),
    );
  }
});

test("send ceiling: probe and advert raise it, to the smallest bound", () => {
  assert.equal(ceil(), BIG);
  assert.equal(ceil({ encryptedLimit: 1_000_000_000 }), 1_000_000_000);
  assert.equal(
    ceil({
      flag: parseProtectedChannelsFeature({
        ...ADVERT,
        attachment_max_size: Number.MAX_SAFE_INTEGER,
      }),
      encryptedLimit: Number.MAX_SAFE_INTEGER,
    }),
    STREAMED,
  );
  // a bound with no room for a chunked file leaves the whole-file ceiling
  assert.equal(ceil({ encryptedLimit: CHUNKED_FLOOR }), MIB20);
  assert.equal(ceil({ encryptedLimit: CHUNKED_FLOOR + 1 }), CHUNKED_FLOOR + 1);
  assert.equal(ceil({ encryptedLimit: 20_000_001 }), MIB20);
  assert.equal(ceil({ encryptedLimit: 0 }), MIB20);
  assert.equal(ceil({ encryptedLimit: -1 }), MIB20);
  const mid = parseProtectedChannelsFeature({
    ...ADVERT,
    attachment_max_size: 50_000_000,
  });
  assert.equal(ceil({ flag: mid }), MIB20);
});

test("send ceiling: a malformed advert is 20 MiB", () => {
  for (const v of [
    "5000000000",
    BIG + 0.5,
    2 ** 53,
    -BIG,
    Number.NaN,
    Infinity,
    {},
    [BIG],
    true,
  ]) {
    const flag = parseProtectedChannelsFeature({
      ...ADVERT,
      attachment_max_size: v,
    });
    assert.equal(ceil({ flag }), MIB20, String(v));
  }
  // a whole advert that is malformed is off, whatever its size says
  const broken = parseProtectedChannelsFeature({
    ...ADVERT,
    enabled: "yes",
    attachment_max_size: BIG,
  });
  assert.equal(ceil({ flag: broken }), MIB20);
  // a stored flag is untrusted too
  for (const stored of [
    { attachments: true, attachmentStreamedMaxSize: "5000000000" },
    { attachments: true, attachmentStreamedMaxSize: MIB20 },
    { attachments: true, attachmentStreamedMaxSize: 2 ** 53 },
    { attachments: "true", attachmentStreamedMaxSize: BIG },
    { attachments: true, attachment_max_size: BIG },
  ]) {
    assert.equal(ceil({ flag: stored }), MIB20, JSON.stringify(stored));
  }
  assert.equal(
    ceil({ flag: { attachments: true, attachmentStreamedMaxSize: BIG } }),
    BIG,
  );
});

test("send sizes: the channel mid band has no route", () => {
  const raised: [number, string][] = [
    [0, "empty"],
    [1, "ok"],
    [MIB20, "ok"],
    [MIB20 + 1, "too_big"],
    [CHUNKED_FLOOR, "too_big"],
    [CHUNKED_FLOOR + 1, "ok"],
    [BIG, "ok"],
    [BIG + 1, "too_big"],
    [Number.NaN, "too_big"],
  ];
  for (const [size, want] of raised) {
    assert.equal(
      protectedSendSizeRefusal(size, BIG) ?? "ok",
      want,
      String(size),
    );
  }
  for (const [size, want] of [
    [MIB20, "ok"],
    [MIB20 + 1, "too_big"],
    [CHUNKED_FLOOR + 1, "too_big"],
  ] as [number, string][]) {
    assert.equal(protectedSendSizeRefusal(size, MIB20) ?? "ok", want);
  }
});

test("canAttach: the ceiling and the mid band, only with probe and limit", () => {
  const raised = {
    flag: BIG_FLAG,
    channelStreams: true,
    encryptedLimit: LIMIT,
  };
  assert.equal(canAttach(good(raised)).maxSize, BIG);
  assert.equal(why({ ...raised, files: [{ size: MIB20 }] }), "ok");
  assert.equal(why({ ...raised, files: [{ size: 50_000_000 }] }), "too_big");
  assert.equal(why({ ...raised, files: [{ size: CHUNKED_FLOOR + 1 }] }), "ok");
  assert.equal(why({ ...raised, files: [{ size: BIG + 1 }] }), "too_big");
  // without either input the same advert is today's 20 MiB
  for (const over of [
    { flag: BIG_FLAG },
    { flag: BIG_FLAG, channelStreams: true },
    { flag: BIG_FLAG, encryptedLimit: LIMIT },
  ]) {
    assert.equal(canAttach(good(over)).maxSize, MIB20);
    assert.equal(
      why({ ...over, files: [{ size: CHUNKED_FLOOR + 1 }] }),
      "too_big",
    );
  }
  // the storage still refuses what the ceiling allows
  assert.equal(
    why({
      ...raised,
      files: [{ size: CHUNKED_FLOOR + 1 }],
      allowance: { used: 0, reserved: 0, allowance: CHUNKED_FLOOR },
    }),
    "storage_full",
  );
});
