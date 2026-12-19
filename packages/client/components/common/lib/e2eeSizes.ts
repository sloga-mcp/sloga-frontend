/*
 * E2EE file sizes the native engine compiles in (e2ee-core
 * `attachments.rs`). Plain literals in a module that imports nothing and
 * reads no build setting, so no build or `.env` may move them and any
 * runtime (the app, a worker, a Node spec) can load it. `env.ts` re-exports
 * them for older imports. Receive code never uses the overridable upload
 * threshold in their place. `envChunked.test.ts` checks all of this and
 * compares the values with the engine's; `e2eeSendLimit.test.ts` checks
 * the send sizes below them.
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

/*
 * Send sizes. The send limit itself comes from the engine at run time
 * (`e2eeSendLimit.ts`); these are the fixed numbers around it.
 */

/**
 * The encrypted send limit whenever the engine has not given one: no
 * answer yet, a failure, an answer that is not a size, or a shell without
 * the command. Also what a server answers with large sends off.
 */
export const E2EE_SEND_FALLBACK_MAX = 20_000_000;

/**
 * Largest file sent whole: read into memory and uploaded in one request
 * (`LEGACY_DM_ONE_SHOT`, 20 MiB)
 */
export const LEGACY_ONE_SHOT = 20_971_520;

/**
 * Largest file sent as one streamed upload, in a DM only; a larger file is
 * chunked (`MAX_RENDER_PLAINTEXT`)
 */
export const ONE_SHOT_MAX = E2EE_CHUNKED_THRESHOLD;

/** Largest file sent encrypted at all (`MAX_STREAMED_PLAINTEXT_CEILING`) */
export const ENCRYPTED_CEILING = E2EE_STREAMED_CEILING;

/**
 * Reads the optional build cap on encrypted sends. Absent (undefined or
 * null) means no cap. A positive whole number, or a string of digits
 * without a leading zero, is the cap. Anything else, the empty string
 * included, is a cap of `E2EE_SEND_FALLBACK_MAX`: a malformed setting
 * never lifts a limit.
 * @param raw The setting as the build hands it over
 * @returns The cap in bytes, or null for none
 */
export function parseSendClamp(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)
        ? Number(raw)
        : NaN;
  return Number.isSafeInteger(value) && value > 0
    ? value
    : E2EE_SEND_FALLBACK_MAX;
}
