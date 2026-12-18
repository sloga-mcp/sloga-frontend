/*
 * E2EE file sizes the native engine compiles in (e2ee-core
 * `attachments.rs`). Plain literals in a module that imports nothing and
 * reads no build setting, so no build or `.env` may move them and any
 * runtime (the app, a worker, a Node spec) can load it. `env.ts` re-exports
 * them for older imports. Receive code never uses the overridable upload
 * threshold in their place. `envChunked.test.ts` checks all of this and
 * compares the values with the engine's.
 */

/**
 * Largest file the one-shot path serves; a larger one is a chunked file
 * (`MAX_RENDER_PLAINTEXT`)
 */
export const E2EE_CHUNKED_THRESHOLD = 90_000_000;

/** Largest file a chunked row may claim (`MAX_STREAMED_PLAINTEXT_CEILING`) */
export const E2EE_STREAMED_CEILING = 256_000_000_000;

/** Largest file a desktop fetch begins without a tap (`CONFIRM_FETCH_MAX`) */
export const E2EE_CONFIRM_MAX_DESKTOP = 2_000_000_000;

/** Largest file an Android or iOS fetch begins without a tap */
export const E2EE_CONFIRM_MAX_MOBILE = 500_000_000;

/**
 * Whether a file of this size takes the chunked path. The size alone
 * decides, whatever else the attachment carries. Anything that is not a
 * finite number is not chunked.
 * @param size Plaintext size in bytes
 * @returns Whether the file is chunked
 */
export function isChunkedSize(size: unknown): boolean {
  return (
    typeof size === "number" &&
    Number.isFinite(size) &&
    size > E2EE_CHUNKED_THRESHOLD
  );
}
