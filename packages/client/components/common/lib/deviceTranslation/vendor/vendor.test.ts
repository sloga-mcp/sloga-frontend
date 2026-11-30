// Specs for the vendored Bergamot runtime. Run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/vendor/vendor.test.ts
//
// The runtime is the one piece of the translation engine that is not our own
// code, and it runs over message text. These specs pin it byte for byte, pin
// the exact wrapper around the upstream glue, pin how often the glue names a
// network primitive, and prove it starts with those primitives absent.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type {
  BergamotModule,
  BergamotModuleOverrides,
} from "./bergamot-translator.js";
import createBergamotModule from "./bergamot-translator.js";

const WASM_BYTES = 5_174_294;
const WASM_SHA256 =
  "95a2b58dd6773bf1b3f345d71f9149928b9f75f4ec9c9064c0b3e42c298671b2";
const GLUE_BYTES = 80_474;
const GLUE_SHA256 =
  "748b2418418a2ffc6e70721aeb10098d8e6fb589ea156b91f4ae8bc3490d8f7a";

const BEGIN =
  "/* ---- BEGIN upstream worker/bergamot-translator-worker.js ---- */\n";
const END =
  "/* ---- END upstream worker/bergamot-translator-worker.js ---- */\n";

/** Every line of code we added around the upstream glue, comments aside. */
const WRAPPER_CODE = [
  "export default function createBergamotModule(Module) {",
  "function exportAsmFunctions(asm) {",
  " for (var __exportedFunc in asm) {",
  "  var jsname = asmjsMangle(__exportedFunc);",
  "  globalThis[jsname] = Module[jsname] = asm[__exportedFunc];",
  " }",
  "}",
  "return Module;",
  "}",
];

/**
 * How often the whole file (glue and wrapper) names each primitive. The
 * non-zero counts are upstream's own URL loader, which is never reached when
 * the runtime is supplied through `instantiateWasm`. Any change in either
 * direction means the glue is no longer the file that was reviewed.
 */
const PRIMITIVE_COUNTS: Record<string, number> = {
  fetch: 5,
  XMLHttpRequest: 3,
  importScripts: 1,
  WebSocket: 0,
  EventSource: 0,
  sendBeacon: 0,
  BroadcastChannel: 0,
  RTCPeerConnection: 0,
  WebTransport: 0,
  indexedDB: 0,
  caches: 0,
  "new Worker": 0,
  "import(": 0,
  "require(": 0,
  "eval(": 0,
  "new Function": 0,
};

/** Imports the runtime leaves for the embedder, and the exports that fill them. */
const GEMM_FALLBACKS: Record<string, string> = {
  int8_prepare_a: "int8PrepareAFallback",
  int8_prepare_b: "int8PrepareBFallback",
  int8_prepare_b_from_transposed: "int8PrepareBFromTransposedFallback",
  int8_prepare_b_from_quantized_transposed:
    "int8PrepareBFromQuantizedTransposedFallback",
  int8_prepare_bias: "int8PrepareBiasFallback",
  int8_multiply_and_add_bias: "int8MultiplyAndAddBiasFallback",
  int8_select_columns_of_b: "int8SelectColumnsOfBFallback",
};

const CLASSES = [
  "AlignedMemory",
  "AlignedMemoryList",
  "VectorString",
  "VectorResponseOptions",
  "TranslationModel",
  "BlockingService",
] as const;

const wasm = readFileSync(
  new URL("./bergamot-translator-worker.wasm", import.meta.url),
);
const wrapped = readFileSync(
  new URL("./bergamot-translator.js", import.meta.url),
  "utf8",
);

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** Splits the wrapped file around its markers, each of which must occur once. */
function splitWrapped(): { prefix: string; glue: string; suffix: string } {
  const begin = wrapped.indexOf(BEGIN);
  const end = wrapped.indexOf(END);
  assert.ok(begin >= 0, "BEGIN marker missing");
  assert.ok(end > begin, "END marker missing or out of order");
  assert.equal(wrapped.indexOf(BEGIN, begin + 1), -1, "BEGIN marker repeated");
  assert.equal(wrapped.indexOf(END, end + 1), -1, "END marker repeated");
  return {
    prefix: wrapped.slice(0, begin),
    glue: wrapped.slice(begin + BEGIN.length, end),
    suffix: wrapped.slice(end + END.length),
  };
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("the runtime binary is the pinned 0.4.9 build", () => {
  assert.equal(wasm.byteLength, WASM_BYTES);
  assert.equal(sha256(wasm), WASM_SHA256);
});

test("the glue between the markers is the upstream file, byte for byte", () => {
  const { glue } = splitWrapped();
  assert.equal(Buffer.byteLength(glue, "utf8"), GLUE_BYTES);
  assert.equal(sha256(glue), GLUE_SHA256);
});

test("the wrapper adds exactly the pinned lines of code", () => {
  const { prefix, suffix } = splitWrapped();
  const code = `${prefix}${suffix}`
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("//"))
    .filter((line) => line !== "/* eslint-disable */");
  assert.deepEqual(code, WRAPPER_CODE);
  assert.equal(wrapped.includes("\r"), false, "line endings were rewritten");
});

test("the file names network primitives exactly as often as upstream", () => {
  const actual: Record<string, number> = {};
  for (const name of Object.keys(PRIMITIVE_COUNTS)) {
    actual[name] = count(wrapped, name);
  }
  assert.deepEqual(actual, PRIMITIVE_COUNTS);
});

test(
  "the runtime starts with no network primitive in scope",
  { timeout: 60_000 },
  async () => {
    const removed = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"];
    const saved = new Map<string, PropertyDescriptor>();
    for (const name of removed) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
      if (descriptor) saved.set(name, descriptor);
      Reflect.deleteProperty(globalThis, name);
    }

    try {
      for (const name of removed) {
        assert.equal(name in globalThis, false, `${name} is still reachable`);
      }

      let output = 0;
      const runtime = await new Promise<BergamotModule>((resolve, reject) => {
        const overrides: BergamotModuleOverrides = {
          // Runtime output can quote what it was given: count it, never print it.
          print: () => void output++,
          printErr: () => void output++,
          onAbort: () => reject(new Error("runtime aborted")),
          onRuntimeInitialized: () => resolve(created),
          instantiateWasm: (imports, receiveInstance) => {
            const gemm: Record<string, (...args: number[]) => unknown> = {};
            for (const [name, fallback] of Object.entries(GEMM_FALLBACKS)) {
              gemm[name] = (...args) => {
                const target = created.asm[fallback];
                if (typeof target !== "function") {
                  throw new Error("gemm fallback missing");
                }
                return target(...args);
              };
            }
            WebAssembly.instantiate(wasm, { ...imports, wasm_gemm: gemm }).then(
              ({ instance }) => receiveInstance(instance),
              () => reject(new Error("instantiate failed")),
            );
            return {};
          },
        };
        const created = createBergamotModule(overrides);
        assert.equal(created, overrides, "the factory returns the same object");
      });

      assert.equal(output, 0, "the runtime wrote output during start-up");
      for (const name of CLASSES) {
        assert.equal(typeof runtime[name], "function", `${name} is missing`);
      }
      for (const fallback of Object.values(GEMM_FALLBACKS)) {
        assert.equal(typeof runtime.asm[fallback], "function", fallback);
      }

      // Proves the bindings reach the wasm heap, without needing a model.
      const memory = new runtime.AlignedMemory(128, 64);
      try {
        assert.equal(memory.size(), 128);
        assert.equal(memory.getByteArrayView().byteLength, 128);
      } finally {
        memory.delete();
      }
    } finally {
      for (const [name, descriptor] of saved) {
        Object.defineProperty(globalThis, name, descriptor);
      }
    }
  },
);
