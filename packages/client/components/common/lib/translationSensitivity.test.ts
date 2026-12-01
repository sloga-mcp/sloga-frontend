// Specs for the translation sensitivity classifiers. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/translationSensitivity.test.ts
//
// Both classifiers must fail closed, so the specs enumerate every documented
// input and then feed junk through each field: exactly the documented plain
// cases may answer "plain", everything else must answer "e2ee".
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyCall,
  classifyMessage,
  translationEligible,
} from "./translationSensitivity.ts";

/** Calls a classifier with input its signature does not allow. */
const loose = <T>(fn: (input: T) => string, input: unknown): string =>
  fn(input as T);

/** A marker for "leave this field out of the object". */
const MISSING = Symbol("missing");

/** Builds an object, dropping every field set to MISSING. */
function build(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== MISSING) out[key] = value;
  }
  return out;
}

/** Values that are never a valid boolean field. */
const JUNK_BOOLEAN: unknown[] = [
  MISSING,
  undefined,
  null,
  0,
  1,
  "",
  "true",
  "false",
  "OPEN",
  "Off",
  NaN,
  {},
  [],
  new Boolean(false),
  new Boolean(true),
];

/** Values that are never the scope "open". */
const JUNK_SCOPE: unknown[] = [
  MISSING,
  undefined,
  null,
  0,
  1,
  true,
  false,
  "",
  "true",
  "OPEN",
  "Open",
  "open ",
  " open",
  "Off",
  "off",
  {},
  ["open"],
  new String("open"),
];

/** Values that are never the mode kind "off" (a capable call stays "e2ee"). */
const JUNK_MODE: unknown[] = [
  MISSING,
  undefined,
  null,
  0,
  1,
  true,
  false,
  "",
  "true",
  "OPEN",
  "Off",
  "OFF",
  "off ",
  "open",
  {},
  ["off"],
  new String("off"),
];

/** Whole inputs that are not an object with fields. */
const JUNK_INPUT: unknown[] = [
  undefined,
  null,
  0,
  1,
  true,
  false,
  "",
  "open",
  "off",
  "true",
  {},
  [],
];

test("classifyMessage: every documented combination", () => {
  const scopes = ["open", "protected", "foreign"];
  let plain = 0;
  let total = 0;
  for (const encrypted of [false, true]) {
    for (const rowScope of scopes) {
      const expected = !encrypted && rowScope === "open" ? "plain" : "e2ee";
      assert.equal(
        classifyMessage({ encrypted, rowScope }),
        expected,
        `encrypted=${encrypted} rowScope=${rowScope}`,
      );
      total++;
      if (expected === "plain") plain++;
    }
  }
  assert.equal(total, 6);
  assert.equal(plain, 1);
  assert.equal(
    classifyMessage({ encrypted: false, rowScope: "open" }),
    "plain",
  );
});

test("classifyMessage: junk in `encrypted` is e2ee", () => {
  for (const encrypted of JUNK_BOOLEAN) {
    assert.equal(
      loose(classifyMessage, build({ encrypted, rowScope: "open" })),
      "e2ee",
      `encrypted=${String(encrypted)}`,
    );
  }
});

test("classifyMessage: junk in `rowScope` is e2ee", () => {
  for (const rowScope of JUNK_SCOPE) {
    assert.equal(
      loose(classifyMessage, build({ encrypted: false, rowScope })),
      "e2ee",
      `rowScope=${String(rowScope)}`,
    );
  }
});

test("classifyMessage: junk in both fields is e2ee", () => {
  for (const encrypted of JUNK_BOOLEAN) {
    for (const rowScope of JUNK_SCOPE) {
      assert.equal(
        loose(classifyMessage, build({ encrypted, rowScope })),
        "e2ee",
      );
    }
  }
});

test("classifyMessage: a missing or non-object input is e2ee", () => {
  for (const input of JUNK_INPUT) {
    assert.equal(loose(classifyMessage, input), "e2ee", String(input));
  }
  assert.equal((classifyMessage as () => string)(), "e2ee");
});

test("classifyMessage: a field that throws when read is e2ee", () => {
  const input = {
    get encrypted(): boolean {
      throw new Error("x");
    },
    rowScope: "open",
  };
  assert.equal(classifyMessage(input), "e2ee");
});

test("classifyCall: every documented combination", () => {
  const kinds = [undefined, "off", "e2ee"];
  let plain = 0;
  let total = 0;
  for (const connected of [false, true]) {
    for (const capable of [false, true]) {
      for (const modeKind of kinds) {
        const expected =
          connected && (!capable || modeKind === "off") ? "plain" : "e2ee";
        assert.equal(
          classifyCall({ capable, modeKind, connected }),
          expected,
          `connected=${connected} capable=${capable} modeKind=${modeKind}`,
        );
        total++;
        if (expected === "plain") plain++;
      }
    }
  }
  assert.equal(total, 12);
  // connected + not capable (3 kinds), connected + capable + "off" (1).
  assert.equal(plain, 4);
});

test("classifyCall: the plain cases, spelled out", () => {
  const plain = [
    { capable: false, modeKind: undefined, connected: true },
    { capable: false, modeKind: "off", connected: true },
    { capable: false, modeKind: "e2ee", connected: true },
    { capable: true, modeKind: "off", connected: true },
  ];
  for (const input of plain) assert.equal(classifyCall(input), "plain");
  // A capable call whose mode is unknown or encrypted stays on the device.
  assert.equal(
    classifyCall({ capable: true, modeKind: undefined, connected: true }),
    "e2ee",
  );
  assert.equal(
    classifyCall({ capable: true, modeKind: "e2ee", connected: true }),
    "e2ee",
  );
});

test("classifyCall: junk in `connected` is e2ee", () => {
  for (const connected of JUNK_BOOLEAN) {
    for (const capable of [false, true]) {
      assert.equal(
        loose(classifyCall, build({ capable, modeKind: "off", connected })),
        "e2ee",
        `connected=${String(connected)} capable=${capable}`,
      );
    }
  }
  // The room state itself is not an accepted value.
  assert.equal(
    loose(classifyCall, {
      capable: false,
      modeKind: "off",
      connected: "CONNECTED",
    }),
    "e2ee",
  );
});

test("classifyCall: junk in `capable` is e2ee", () => {
  for (const capable of JUNK_BOOLEAN) {
    for (const modeKind of [undefined, "off", "e2ee"]) {
      assert.equal(
        loose(classifyCall, build({ capable, modeKind, connected: true })),
        "e2ee",
        `capable=${String(capable)} modeKind=${modeKind}`,
      );
    }
  }
});

test("classifyCall: junk in `modeKind` on a capable call is e2ee", () => {
  for (const modeKind of JUNK_MODE) {
    assert.equal(
      loose(classifyCall, build({ capable: true, modeKind, connected: true })),
      "e2ee",
      `modeKind=${String(modeKind)}`,
    );
  }
});

test("classifyCall: a `modeKind` of the wrong type is e2ee even when not capable", () => {
  const wrongType: unknown[] = [
    null,
    0,
    1,
    true,
    false,
    {},
    ["off"],
    new String("off"),
  ];
  for (const modeKind of wrongType) {
    assert.equal(
      loose(classifyCall, { capable: false, modeKind, connected: true }),
      "e2ee",
      `modeKind=${String(modeKind)}`,
    );
  }
});

test("classifyCall: junk in every field is e2ee", () => {
  for (const capable of JUNK_BOOLEAN) {
    for (const connected of JUNK_BOOLEAN) {
      for (const modeKind of JUNK_MODE) {
        assert.equal(
          loose(classifyCall, build({ capable, modeKind, connected })),
          "e2ee",
        );
      }
    }
  }
});

test("classifyCall: a missing or non-object input is e2ee", () => {
  for (const input of JUNK_INPUT) {
    assert.equal(loose(classifyCall, input), "e2ee", String(input));
  }
  assert.equal((classifyCall as () => string)(), "e2ee");
});

test("classifyCall: a field that throws when read is e2ee", () => {
  const input = {
    capable: false,
    modeKind: "off",
    get connected(): boolean {
      throw new Error("x");
    },
  };
  assert.equal(classifyCall(input), "e2ee");
});

test("the classifiers answer only the two sensitivities", () => {
  const seen = new Set<string>();
  for (const encrypted of [false, true, ...JUNK_BOOLEAN]) {
    for (const rowScope of ["open", "protected", "foreign", ...JUNK_SCOPE]) {
      seen.add(loose(classifyMessage, build({ encrypted, rowScope })));
    }
  }
  for (const capable of [false, true, ...JUNK_BOOLEAN]) {
    for (const connected of [false, true, ...JUNK_BOOLEAN]) {
      for (const modeKind of ["off", "e2ee", ...JUNK_MODE]) {
        seen.add(loose(classifyCall, build({ capable, modeKind, connected })));
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["e2ee", "plain"]);
});

// translationEligible decides whether a row offers translation at all. The
// rule that matters most: a row that is not exactly "plain" is eligible only
// through the on-device engine, never because Google is allowed.

/** Calls translationEligible with input its signature does not allow. */
const eligible = (input: unknown): unknown =>
  (translationEligible as (input: unknown) => unknown)(input);

/** Values that are never the sensitivity "plain". */
const JUNK_SENSITIVITY: unknown[] = [
  MISSING,
  undefined,
  null,
  0,
  1,
  true,
  false,
  "",
  "PLAIN",
  "Plain",
  "plain ",
  " plain",
  "open",
  "off",
  {},
  ["plain"],
  new String("plain"),
];

/** Values that are never the engine "device" or "google". */
const JUNK_ENGINE: unknown[] = [
  MISSING,
  undefined,
  0,
  1,
  true,
  false,
  "",
  "Google",
  "GOOGLE",
  "google ",
  "Device",
  "device ",
  "both",
  "plain",
  {},
  ["google"],
  ["device"],
  new String("google"),
  new String("device"),
];

/** Values that are never the flag `true`. */
const JUNK_FLAG: unknown[] = [
  MISSING,
  undefined,
  null,
  0,
  1,
  "",
  "true",
  "false",
  NaN,
  {},
  [],
  [true],
  new Boolean(true),
  new Boolean(false),
];

/** The four flag pairs, in the column order of the truth table below. */
const FLAG_PAIRS: [boolean, boolean][] = [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
];

test("translationEligible: the full truth table", () => {
  const garbageSensitivity: unknown = "secret";
  const garbageEngine: unknown = "bing";
  // One row per sensitivity and engine. The four characters are the answers
  // for (googleAllowed, deviceAvailable) = (F,F) (F,T) (T,F) (T,T).
  const table: [string, unknown, unknown, string][] = [
    ["plain / device", "plain", "device", "0101"],
    ["plain / google", "plain", "google", "0011"],
    ["plain / null", "plain", null, "0000"],
    ["plain / garbage", "plain", garbageEngine, "0000"],
    ["e2ee / device", "e2ee", "device", "0101"],
    ["e2ee / google", "e2ee", "google", "0101"],
    ["e2ee / null", "e2ee", null, "0101"],
    ["e2ee / garbage", "e2ee", garbageEngine, "0101"],
    ["undefined / device", undefined, "device", "0101"],
    ["undefined / google", undefined, "google", "0101"],
    ["undefined / null", undefined, null, "0101"],
    ["undefined / garbage", undefined, garbageEngine, "0101"],
    ["garbage / device", garbageSensitivity, "device", "0101"],
    ["garbage / google", garbageSensitivity, "google", "0101"],
    ["garbage / null", garbageSensitivity, null, "0101"],
    ["garbage / garbage", garbageSensitivity, garbageEngine, "0101"],
  ];
  let total = 0;
  let yes = 0;
  for (const [name, sensitivity, engine, answers] of table) {
    assert.equal(answers.length, FLAG_PAIRS.length, name);
    FLAG_PAIRS.forEach(([googleAllowed, deviceAvailable], column) => {
      const expected = answers[column] === "1";
      assert.equal(
        eligible({ sensitivity, engine, googleAllowed, deviceAvailable }),
        expected,
        `${name} googleAllowed=${googleAllowed} deviceAvailable=${deviceAvailable}`,
      );
      total++;
      if (expected) yes++;
    });
  }
  assert.equal(total, 64);
  // plain/device 2, plain/google 2, twelve non-plain rows with 2 each.
  assert.equal(yes, 28);
});

test("translationEligible: the plain rows, spelled out", () => {
  const row = (
    engine: "device" | "google" | null | undefined,
    googleAllowed: boolean,
    deviceAvailable: boolean,
  ) =>
    translationEligible({
      sensitivity: "plain",
      engine,
      googleAllowed,
      deviceAvailable,
    });
  // Google follows googleAllowed and ignores the device engine.
  assert.equal(row("google", true, false), true);
  assert.equal(row("google", true, true), true);
  assert.equal(row("google", false, true), false);
  assert.equal(row("google", false, false), false);
  // Device follows deviceAvailable and ignores googleAllowed.
  assert.equal(row("device", false, true), true);
  assert.equal(row("device", true, true), true);
  assert.equal(row("device", true, false), false);
  assert.equal(row("device", false, false), false);
  // No engine picked: nothing to translate with, whatever is available.
  assert.equal(row(null, true, true), false);
  assert.equal(row(null, true, false), false);
  assert.equal(row(null, false, true), false);
  assert.equal(row(null, false, false), false);
  // An engine setting that is not known yet behaves like no engine picked.
  assert.equal(row(undefined, true, true), false);
  assert.equal(row(undefined, true, false), false);
  assert.equal(row(undefined, false, true), false);
  assert.equal(row(undefined, false, false), false);
});

test("translationEligible: a non-plain row is never eligible through Google alone", () => {
  // The exact case that must not open: Google picked and allowed, no device
  // engine.
  assert.equal(
    translationEligible({
      sensitivity: "e2ee",
      engine: "google",
      googleAllowed: true,
      deviceAvailable: false,
    }),
    false,
  );
  // The same holds for every engine value and every non-plain sensitivity.
  const engines: unknown[] = ["google", "device", null, ...JUNK_ENGINE];
  let checked = 0;
  for (const sensitivity of ["e2ee", ...JUNK_SENSITIVITY]) {
    for (const engine of engines) {
      assert.equal(
        eligible(
          build({
            sensitivity,
            engine,
            googleAllowed: true,
            deviceAvailable: false,
          }),
        ),
        false,
        `sensitivity=${String(sensitivity)} engine=${String(engine)}`,
      );
      checked++;
    }
  }
  assert.equal(checked, (1 + JUNK_SENSITIVITY.length) * engines.length);
});

test("translationEligible: a non-plain row follows the device engine only", () => {
  const engines: unknown[] = ["google", "device", null, ...JUNK_ENGINE];
  for (const sensitivity of ["e2ee", ...JUNK_SENSITIVITY]) {
    for (const engine of engines) {
      for (const googleAllowed of [false, true, ...JUNK_FLAG]) {
        for (const deviceAvailable of [false, true]) {
          assert.equal(
            eligible(
              build({ sensitivity, engine, googleAllowed, deviceAvailable }),
            ),
            deviceAvailable,
            `sensitivity=${String(sensitivity)} engine=${String(engine)} googleAllowed=${String(googleAllowed)} deviceAvailable=${deviceAvailable}`,
          );
        }
      }
    }
  }
  // An encrypted row with Google picked still translates on the device.
  assert.equal(
    translationEligible({
      sensitivity: "e2ee",
      engine: "google",
      googleAllowed: false,
      deviceAvailable: true,
    }),
    true,
  );
});

test("translationEligible: junk in `engine` on a plain row is not eligible", () => {
  for (const engine of JUNK_ENGINE) {
    for (const [googleAllowed, deviceAvailable] of FLAG_PAIRS) {
      assert.equal(
        eligible(
          build({
            sensitivity: "plain",
            engine,
            googleAllowed,
            deviceAvailable,
          }),
        ),
        false,
        `engine=${String(engine)}`,
      );
    }
  }
});

test("translationEligible: junk in `googleAllowed` never opens Google", () => {
  for (const googleAllowed of JUNK_FLAG) {
    for (const deviceAvailable of [false, true]) {
      assert.equal(
        eligible(
          build({
            sensitivity: "plain",
            engine: "google",
            googleAllowed,
            deviceAvailable,
          }),
        ),
        false,
        `googleAllowed=${String(googleAllowed)}`,
      );
    }
  }
});

test("translationEligible: junk in `deviceAvailable` never opens the device engine", () => {
  for (const deviceAvailable of JUNK_FLAG) {
    for (const googleAllowed of [false, true]) {
      assert.equal(
        eligible(
          build({
            sensitivity: "plain",
            engine: "device",
            googleAllowed,
            deviceAvailable,
          }),
        ),
        false,
        `plain deviceAvailable=${String(deviceAvailable)}`,
      );
      for (const engine of ["device", "google", null]) {
        assert.equal(
          eligible(
            build({
              sensitivity: "e2ee",
              engine,
              googleAllowed,
              deviceAvailable,
            }),
          ),
          false,
          `e2ee deviceAvailable=${String(deviceAvailable)}`,
        );
      }
    }
  }
});

test("translationEligible: a missing or non-object input is not eligible", () => {
  for (const input of JUNK_INPUT) {
    assert.equal(eligible(input), false, String(input));
  }
  assert.equal((translationEligible as () => unknown)(), false);
});

test("translationEligible: a field that throws when read is not eligible", () => {
  const fields = ["sensitivity", "engine", "googleAllowed", "deviceAvailable"];
  for (const field of fields) {
    const input = {
      sensitivity: "plain",
      engine: "google",
      googleAllowed: true,
      deviceAvailable: true,
    };
    Object.defineProperty(input, field, {
      get() {
        throw new Error("x");
      },
    });
    assert.equal(eligible(input), false, field);
  }
});

test("translationEligible: answers only true or false", () => {
  const seen = new Set<unknown>();
  for (const sensitivity of ["plain", "e2ee", ...JUNK_SENSITIVITY]) {
    for (const engine of ["device", "google", null, ...JUNK_ENGINE]) {
      for (const googleAllowed of [false, true, ...JUNK_FLAG]) {
        for (const deviceAvailable of [false, true, ...JUNK_FLAG]) {
          seen.add(
            eligible(
              build({ sensitivity, engine, googleAllowed, deviceAvailable }),
            ),
          );
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), [false, true]);
});
