/**
 * The globals the on-device translator depends on. Every field is `unknown`
 * because the answer has to come from probing what is really there, not from
 * what the DOM typings promise.
 */
export interface CapabilityEnvironment {
  WebAssembly?: unknown;
  Worker?: unknown;
  caches?: unknown;
}

/**
 * The smallest valid module that contains a v128 instruction: one function
 * `() -> v128` whose body is `i32.const 0; i8x16.splat; i8x16.popcnt`.
 * An engine without fixed-width SIMD rejects it in `WebAssembly.validate`.
 *
 * Byte sequence from the `simd` detector of wasm-feature-detect
 * (https://github.com/GoogleChromeLabs/wasm-feature-detect, MIT).
 */
export const SIMD_PROBE_MODULE: readonly number[] = [
  // "\0asm", version 1
  0, 97, 115, 109, 1, 0, 0, 0,
  // type section: one type, func () -> v128
  1, 5, 1, 96, 0, 1, 123,
  // function section: one function of type 0
  3, 2, 1, 0,
  // code section: one body, no locals
  10, 10, 1, 8, 0,
  // i32.const 0; i8x16.splat; i8x16.popcnt; end
  65, 0, 253, 15, 253, 98, 11,
];

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

/**
 * The translation runtime is a single-threaded build that still uses SIMD, so
 * plain WebAssembly support is not enough: iOS 15.0 to 16.3 and Android
 * WebView below 91 compile ordinary modules and then fail on this one.
 */
function hasWasmSimd(wasm: unknown): boolean {
  if (!isObjectLike(wasm)) return false;
  const validate = wasm.validate;
  if (!isCallable(validate)) return false;
  // Strictly `true`: a stub that answers with anything else proves nothing.
  return validate.call(wasm, new Uint8Array(SIMD_PROBE_MODULE)) === true;
}

/** Translation runs off the main thread or not at all. */
function hasWorker(worker: unknown): boolean {
  return isCallable(worker);
}

/** Language packs live in the Cache API; without it there is nowhere to keep them. */
function hasCacheStorage(caches: unknown): boolean {
  return isObjectLike(caches) && isCallable(caches.open);
}

function probe(env: CapabilityEnvironment): boolean {
  // One guard around everything, property reads included: `caches` throws on
  // access in some sandboxed and opaque-origin contexts, and a locked-down
  // engine may throw from `validate` instead of returning false. Either way
  // the device cannot run the translator.
  try {
    return (
      hasWasmSimd(env.WebAssembly) &&
      hasWorker(env.Worker) &&
      hasCacheStorage(env.caches)
    );
  } catch {
    return false;
  }
}

let defaultResult: boolean | undefined;

/**
 * Whether this device can run on-device translation: WebAssembly with SIMD,
 * a Worker to run it in, and the Cache API to store language packs.
 *
 * Never throws. Called without an argument it probes the real globals once
 * and remembers the answer, since a device's capabilities do not change
 * during a session. A supplied environment is always probed afresh.
 */
export function deviceTranslationSupported(
  env?: CapabilityEnvironment,
): boolean {
  if (env !== undefined) return probe(env);
  if (defaultResult === undefined) {
    defaultResult = probe(globalThis as CapabilityEnvironment);
  }
  return defaultResult;
}
