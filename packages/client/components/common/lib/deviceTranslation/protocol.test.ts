// Specs for the translation worker protocol validators. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/protocol.test.ts
//
// The validators guard both ends of the worker boundary, so the specs list
// one valid sample of every message type and then break each sample one
// field at a time: only the listed samples may pass, and every damaged
// copy must fail.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEVICE_MAX_CHARS,
  DEVICE_TRANSLATION_PROTOCOL,
  PACK_CACHE_NAME,
  PIVOT_LANGUAGE,
  WORKER_ERROR_CODES,
  isWorkerRequest,
  isWorkerResponse,
} from "./protocol.ts";

type Message = Record<string, unknown>;
type Validator = (value: unknown) => boolean;

const buffer = (): ArrayBuffer => new ArrayBuffer(8);
const buffers = (): Message => ({
  model: buffer(),
  lex: buffer(),
  vocab: buffer(),
});

/** One valid sample per request type, built fresh so no test shares state. */
const VALID_REQUESTS: Record<string, () => Message> = {
  init: () => ({ type: "init", id: 0, wasm: buffer() }),
  load: () => ({
    type: "load",
    id: 1,
    from: "es",
    to: "en",
    buffers: buffers(),
  }),
  unload: () => ({ type: "unload", id: 2, from: "es", to: "en" }),
  translate: () => ({
    type: "translate",
    id: 3,
    from: "en",
    to: "pt",
    text: "sample",
  }),
  detect: () => ({ type: "detect", id: 4, text: "sample" }),
  cancel: () => ({ type: "cancel", id: 5, target: 3 }),
  drain: () => ({ type: "drain", id: 6 }),
};

/** One valid sample per response type. */
const VALID_RESPONSES: Record<string, () => Message> = {
  ready: () => ({ type: "ready", id: 0 }),
  loaded: () => ({ type: "loaded", id: 1 }),
  unloaded: () => ({ type: "unloaded", id: 2 }),
  translated: () => ({ type: "translated", id: 3, text: "sample" }),
  detected: () => ({ type: "detected", id: 4, lang: "es", confidence: 0.9 }),
  drained: () => ({ type: "drained", id: 6 }),
  error: () => ({ type: "error", id: 7, code: "internal" }),
};

/** Values that are never a request id. */
const JUNK_ID: unknown[] = [
  undefined,
  null,
  -1,
  -0.5,
  0.5,
  1.5,
  NaN,
  Infinity,
  -Infinity,
  Number.MAX_SAFE_INTEGER + 1,
  "1",
  "",
  true,
  1n,
  {},
  [1],
  new Number(1),
];

/** Values that are never a string field. */
const JUNK_STRING: unknown[] = [
  undefined,
  null,
  0,
  1,
  true,
  {},
  ["en"],
  new String("en"),
  Symbol("en"),
];

/** Values that are never a detected language (null is valid there). */
const JUNK_LANG: unknown[] = [
  undefined,
  0,
  1,
  false,
  {},
  ["en"],
  new String("en"),
];

/** Values that are never a confidence. */
const JUNK_CONFIDENCE: unknown[] = [
  undefined,
  null,
  NaN,
  Infinity,
  -Infinity,
  "0.9",
  true,
  {},
  [0.9],
  new Number(0.9),
];

/** Values that are never a transferable buffer. */
const JUNK_BUFFER: unknown[] = [
  undefined,
  null,
  0,
  "",
  "AAAA",
  {},
  [],
  [0, 1, 2],
  new Uint8Array(8),
  new DataView(new ArrayBuffer(8)),
  new SharedArrayBuffer(8),
  { byteLength: 8 },
];

/** Values that are never the three files of a direction. */
const JUNK_BUFFERS: unknown[] = [
  undefined,
  null,
  0,
  "",
  [],
  {},
  buffer(),
  { model: buffer(), lex: buffer() },
  { model: buffer(), vocab: buffer() },
  { lex: buffer(), vocab: buffer() },
  { model: buffer(), lex: buffer(), vocab: new Uint8Array(8) },
  { model: buffer(), lex: null, vocab: buffer() },
  { model: "AAAA", lex: buffer(), vocab: buffer() },
  { model: buffer(), lex: buffer(), vocab: buffer(), extra: buffer() },
  [buffer(), buffer(), buffer()],
];

/** Values that are never an error code. */
const JUNK_CODE: unknown[] = [
  undefined,
  null,
  0,
  true,
  "",
  "unknown",
  "Internal",
  "internal ",
  "bad_request",
  "constructor",
  "toString",
  "__proto__",
  ["internal"],
  new String("internal"),
  {},
];

/** Values that are never a message type on either side. */
const JUNK_TYPE: unknown[] = [
  undefined,
  null,
  0,
  true,
  "",
  "nope",
  "Init",
  "init ",
  "constructor",
  "toString",
  "hasOwnProperty",
  "__proto__",
  ["init"],
  new String("init"),
  {},
];

/** The junk that must sink each field, by field name. */
const JUNK_BY_FIELD: Record<string, unknown[]> = {
  type: JUNK_TYPE,
  id: JUNK_ID,
  target: JUNK_ID,
  from: JUNK_STRING,
  to: JUNK_STRING,
  text: JUNK_STRING,
  wasm: JUNK_BUFFER,
  buffers: JUNK_BUFFERS,
  lang: JUNK_LANG,
  confidence: JUNK_CONFIDENCE,
  code: JUNK_CODE,
};

/** Whole values that are not a message at all. */
const JUNK_MESSAGE: unknown[] = [
  undefined,
  null,
  0,
  1,
  true,
  "",
  "init",
  [],
  [{ type: "drain", id: 1 }],
  {},
  { id: 1 },
  () => ({ type: "drain", id: 1 }),
  Symbol("drain"),
];

/** A label that names the kind of junk without printing field contents. */
const label = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "object"
        ? (Object.getPrototypeOf(value)?.constructor?.name ?? "object")
        : typeof value === "string"
          ? `string(${value.length})`
          : typeof value === "symbol"
            ? "symbol"
            : `${typeof value}:${String(value)}`;

function specSide(
  side: string,
  validate: Validator,
  other: Validator,
  samples: Record<string, () => Message>,
) {
  for (const [type, make] of Object.entries(samples)) {
    test(`${side} ${type}: the valid shape passes`, () => {
      assert.equal(make().type, type);
      assert.equal(validate(make()), true);
    });

    test(`${side} ${type}: the other side rejects it`, () => {
      assert.equal(other(make()), false);
    });

    test(`${side} ${type}: every field is required`, () => {
      let checked = 0;
      for (const field of Object.keys(make())) {
        const message = make();
        delete message[field];
        assert.equal(validate(message), false, `without ${field}`);
        checked++;
      }
      assert.ok(checked >= 2, "a message has at least a type and an id");
    });

    test(`${side} ${type}: every field rejects junk`, () => {
      let checked = 0;
      for (const field of Object.keys(make())) {
        const junk = JUNK_BY_FIELD[field];
        assert.ok(junk && junk.length > 0, `no junk listed for ${field}`);
        for (const value of junk) {
          const message = make();
          message[field] = value;
          assert.equal(validate(message), false, `${field} = ${label(value)}`);
          checked++;
        }
      }
      assert.ok(checked > 0);
    });

    test(`${side} ${type}: a stray field is rejected`, () => {
      for (const [field, value] of [
        ["extra", 1],
        ["extra", undefined],
        ["text2", "sample"],
        ["transfer", [buffer()]],
      ] as const) {
        assert.equal(
          validate({ ...make(), [field]: value }),
          false,
          `with ${field}`,
        );
      }
    });

    test(`${side} ${type}: inherited fields do not count`, () => {
      // Every field sits on the prototype, so the object has none of its own.
      assert.equal(validate(Object.create(make())), false);
      // Only the id is inherited.
      const { id, ...rest } = make();
      assert.equal(validate(Object.assign(Object.create({ id }), rest)), false);
      // The id is inherited and a stray own field keeps the field count right.
      assert.equal(
        validate(Object.assign(Object.create({ id }), rest, { extra: 1 })),
        false,
      );
    });
  }

  test(`${side}: values that are not messages are rejected`, () => {
    for (const value of JUNK_MESSAGE) {
      assert.equal(validate(value), false, label(value));
    }
  });

  test(`${side}: a value that throws when read is rejected`, () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("unreadable");
        },
        ownKeys() {
          throw new Error("unreadable");
        },
      },
    );
    assert.doesNotThrow(() => validate(hostile));
    assert.equal(validate(hostile), false);
  });
}

specSide("request", isWorkerRequest, isWorkerResponse, VALID_REQUESTS);
specSide("response", isWorkerResponse, isWorkerRequest, VALID_RESPONSES);

test("request ids: zero and the largest safe integer are valid", () => {
  for (const id of [0, 1, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isWorkerRequest({ type: "drain", id }), true, `id ${id}`);
    assert.equal(isWorkerResponse({ type: "ready", id }), true, `id ${id}`);
    assert.equal(
      isWorkerRequest({ type: "cancel", id: 0, target: id }),
      true,
      `target ${id}`,
    );
  }
});

test("translate and detect: empty text is still a well-formed message", () => {
  assert.equal(isWorkerRequest({ type: "detect", id: 1, text: "" }), true);
  assert.equal(
    isWorkerRequest({
      type: "translate",
      id: 1,
      from: "en",
      to: "es",
      text: "",
    }),
    true,
  );
  assert.equal(isWorkerResponse({ type: "translated", id: 1, text: "" }), true);
});

test("detected: null language and any finite confidence are valid", () => {
  for (const confidence of [0, 0.5, 1, -1, 2]) {
    assert.equal(
      isWorkerResponse({ type: "detected", id: 1, lang: null, confidence }),
      true,
      `confidence ${confidence}`,
    );
  }
});

test("load: empty buffers are still buffers", () => {
  const empty = () => new ArrayBuffer(0);
  assert.equal(
    isWorkerRequest({
      type: "load",
      id: 1,
      from: "en",
      to: "es",
      buffers: { model: empty(), lex: empty(), vocab: empty() },
    }),
    true,
  );
});

test("error: every listed code passes and nothing else does", () => {
  assert.ok(WORKER_ERROR_CODES.length > 0);
  for (const code of WORKER_ERROR_CODES) {
    assert.equal(isWorkerResponse({ type: "error", id: 1, code }), true, code);
  }
  for (const code of WORKER_ERROR_CODES) {
    for (const near of [code.toUpperCase(), `${code} `, ` ${code}`]) {
      assert.equal(
        isWorkerResponse({ type: "error", id: 1, code: near }),
        false,
        `near miss of ${code}`,
      );
    }
  }
});

test("WORKER_ERROR_CODES: the documented codes, once each", () => {
  assert.equal(new Set(WORKER_ERROR_CODES).size, WORKER_ERROR_CODES.length);
  assert.deepEqual([...WORKER_ERROR_CODES].sort(), [
    "bad-request",
    "cancelled",
    "detect-failed",
    "internal",
    "model-load-failed",
    "model-missing",
    "not-ready",
    "translate-failed",
    "wasm-init-failed",
  ]);
});

test("WORKER_ERROR_CODES: cannot be changed at runtime", () => {
  assert.ok(Object.isFrozen(WORKER_ERROR_CODES));
});

test("the specs cover every message type", () => {
  assert.deepEqual(Object.keys(VALID_REQUESTS).sort(), [
    "cancel",
    "detect",
    "drain",
    "init",
    "load",
    "translate",
    "unload",
  ]);
  assert.deepEqual(Object.keys(VALID_RESPONSES).sort(), [
    "detected",
    "drained",
    "error",
    "loaded",
    "ready",
    "translated",
    "unloaded",
  ]);
});

test("constants: the pinned values", () => {
  assert.equal(DEVICE_TRANSLATION_PROTOCOL, 1);
  assert.equal(PIVOT_LANGUAGE, "en");
  assert.equal(DEVICE_MAX_CHARS, 2000);
  assert.equal(PACK_CACHE_NAME, "sloga-translate-packs");
});
