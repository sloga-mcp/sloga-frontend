// Specs for the translation sensitivity classifiers. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/translationSensitivity.test.ts
//
// Both classifiers must fail closed, so the specs enumerate every documented
// input and then feed junk through each field: exactly the documented plain
// cases may answer "plain", everything else must answer "e2ee".
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyCall, classifyMessage } from "./translationSensitivity.ts";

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
