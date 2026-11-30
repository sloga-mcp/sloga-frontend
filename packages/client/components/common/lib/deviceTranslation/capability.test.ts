// Specs for the on-device translation capability probe. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/capability.test.ts
//
// The probe gates a feature that crashes on engines without WASM SIMD, so the
// specs remove each requirement in turn and expect a plain `false` every time,
// never an exception.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type CapabilityEnvironment,
  SIMD_PROBE_MODULE,
  deviceTranslationSupported,
} from "./capability.ts";

/** An environment that satisfies every requirement. */
function fullEnv(): Required<CapabilityEnvironment> {
  return {
    WebAssembly: { validate: () => true },
    Worker: function Worker() {},
    caches: { open: async () => ({}) },
  };
}

/** A full environment with some fields replaced. */
function envWith(
  overrides: Partial<Record<keyof CapabilityEnvironment, unknown>>,
): CapabilityEnvironment {
  return { ...fullEnv(), ...overrides };
}

/** A full environment with one field removed altogether. */
function envWithout(key: keyof CapabilityEnvironment): CapabilityEnvironment {
  const env: CapabilityEnvironment = fullEnv();
  delete env[key];
  return env;
}

test("a full environment is supported", () => {
  assert.equal(deviceTranslationSupported(fullEnv()), true);
});

test("each missing requirement makes it unsupported", () => {
  for (const key of ["WebAssembly", "Worker", "caches"] as const) {
    assert.equal(deviceTranslationSupported(envWithout(key)), false, key);
    for (const value of [undefined, null, 0, "", "yes", true]) {
      assert.equal(
        deviceTranslationSupported(envWith({ [key]: value })),
        false,
        `${key} = ${String(value)}`,
      );
    }
  }
  assert.equal(deviceTranslationSupported({}), false);
});

test("WebAssembly without a usable validate is unsupported", () => {
  for (const wasm of [{}, { validate: undefined }, { validate: "yes" }]) {
    assert.equal(
      deviceTranslationSupported(envWith({ WebAssembly: wasm })),
      false,
    );
  }
});

test("a Cache API without open is unsupported", () => {
  for (const caches of [{}, { open: undefined }, { open: "yes" }]) {
    assert.equal(deviceTranslationSupported(envWith({ caches })), false);
  }
});

test("an engine that rejects the SIMD module is unsupported", () => {
  const env = envWith({ WebAssembly: { validate: () => false } });
  assert.equal(deviceTranslationSupported(env), false);
});

test("only a strict true from validate counts", () => {
  for (const answer of [1, "true", {}, undefined, null]) {
    const env = envWith({ WebAssembly: { validate: () => answer } });
    assert.equal(deviceTranslationSupported(env), false, String(answer));
  }
});

test("a throwing validate is unsupported and does not escape", () => {
  const env = envWith({
    WebAssembly: {
      validate: () => {
        throw new Error("blocked");
      },
    },
  });
  assert.equal(deviceTranslationSupported(env), false);
});

test("a throwing property read is unsupported and does not escape", () => {
  for (const key of ["WebAssembly", "Worker", "caches"] as const) {
    const env = fullEnv();
    Object.defineProperty(env, key, {
      get() {
        throw new Error("SecurityError");
      },
    });
    assert.equal(deviceTranslationSupported(env), false, key);
  }
});

test("validate is handed the SIMD probe bytes, bound to its owner", () => {
  const seen: unknown[] = [];
  const wasm = {
    validate(this: unknown, bytes: unknown) {
      seen.push(this, bytes);
      return true;
    },
  };
  assert.equal(
    deviceTranslationSupported(envWith({ WebAssembly: wasm })),
    true,
  );
  assert.equal(seen.length, 2);
  assert.equal(seen[0], wasm);
  assert.ok(seen[1] instanceof Uint8Array);
  assert.deepEqual([...(seen[1] as Uint8Array)], [...SIMD_PROBE_MODULE]);
});

test("the real engine accepts the SIMD probe module", () => {
  assert.equal(WebAssembly.validate(new Uint8Array(SIMD_PROBE_MODULE)), true);
  assert.equal(deviceTranslationSupported(envWith({ WebAssembly })), true);
});

test("the real engine rejects a corrupted probe, so validate is a real check", () => {
  // 0xfd 0x0f (i8x16.splat) -> 0xfd 0xff 0xff: not a SIMD opcode.
  const splat = SIMD_PROBE_MODULE.indexOf(253);
  const corrupted = [...SIMD_PROBE_MODULE];
  corrupted[splat + 1] = 255;
  assert.equal(WebAssembly.validate(new Uint8Array(corrupted)), false);

  // Without the v128 instructions the body leaves an i32 where a v128 is due.
  // Same header, type and function sections; the code section is rebuilt as
  // `i32.const 0; end`.
  const sections = SIMD_PROBE_MODULE.slice(0, 19);
  const noSimd = [...sections, 10, 6, 1, 4, 0, 65, 0, 11];
  assert.equal(WebAssembly.validate(new Uint8Array(noSimd)), false);

  // And the harness itself is sound: the same shape returning i32 is valid.
  const plain = [...noSimd];
  plain[plain.indexOf(0x7b)] = 0x7f;
  assert.equal(WebAssembly.validate(new Uint8Array(plain)), true);
});

test("the probe module really contains a v128 instruction", () => {
  // 0x7b is the v128 value type, 0xfd the SIMD opcode prefix.
  assert.ok(SIMD_PROBE_MODULE.includes(0x7b));
  assert.ok(SIMD_PROBE_MODULE.includes(0xfd));
});

test("the default environment is probed once; supplied ones every time", () => {
  const scope = globalThis as Record<string, unknown>;
  const saved = {
    Worker: Object.getOwnPropertyDescriptor(scope, "Worker"),
    caches: Object.getOwnPropertyDescriptor(scope, "caches"),
  };
  const restore = () => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(scope, key, descriptor);
      else delete scope[key];
    }
  };

  try {
    // Node has a real WebAssembly but no Worker or Cache API globals.
    const full = fullEnv();
    for (const key of ["Worker", "caches"] as const) {
      Object.defineProperty(scope, key, {
        value: full[key],
        configurable: true,
        writable: true,
      });
    }
    assert.equal(deviceTranslationSupported(), true);

    // Take the globals away again: the remembered answer must stand.
    restore();
    assert.equal(deviceTranslationSupported(), true);
    assert.equal(deviceTranslationSupported(undefined), true);

    // A supplied environment never reads or writes the remembered answer.
    assert.equal(deviceTranslationSupported({}), false);
    assert.equal(deviceTranslationSupported(fullEnv()), true);
    assert.equal(deviceTranslationSupported(envWithout("Worker")), false);
    assert.equal(deviceTranslationSupported(), true);
  } finally {
    restore();
  }
});
