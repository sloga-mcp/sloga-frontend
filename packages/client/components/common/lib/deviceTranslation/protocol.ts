/**
 * The wire protocol between the page and the on-device translation worker,
 * plus the shapes of the language packs the worker runs on.
 *
 * This module imports nothing, so the worker, the engine, pack storage and
 * their specs can all load it without pulling in the app.
 *
 * Message text travels in `translate`, `detect` and `translated` and nowhere
 * else. A failure is an enumerated code, never a string built from input,
 * so no message text can reach a log, an error report or a thrown error.
 */

/** Bumped when a message shape changes in a way an older worker cannot read. */
export const DEVICE_TRANSLATION_PROTOCOL = 1;

/**
 * Every language pack translates to and from this language, so a pair with
 * neither side in it is two hops through it.
 */
export const PIVOT_LANGUAGE = "en";

/** Longest text, in characters, that is translated on the device. */
export const DEVICE_MAX_CHARS = 2000;

/** Name of the Cache API cache that holds downloaded language packs. */
export const PACK_CACHE_NAME = "sloga-translate-packs";

/**
 * Why the worker could not answer a request.
 *
 *   "bad-request"        the message failed `isWorkerRequest`
 *   "not-ready"          a request arrived before `init` completed
 *   "wasm-init-failed"   the runtime could not be instantiated
 *   "model-load-failed"  the runtime rejected a direction's files
 *   "model-missing"      `translate` named a direction that is not loaded
 *   "translate-failed"   the runtime failed while translating
 *   "detect-failed"      language detection failed
 *   "cancelled"          the request was dropped by `cancel` or `drain`
 *   "internal"           anything else
 */
export type WorkerErrorCode =
  | "bad-request"
  | "not-ready"
  | "wasm-init-failed"
  | "model-load-failed"
  | "model-missing"
  | "translate-failed"
  | "detect-failed"
  | "cancelled"
  | "internal";

/**
 * Keyed by code so the compiler rejects both a code missing from the list
 * and a code listed twice.
 */
const WORKER_ERROR_CODE_SET: Readonly<Record<WorkerErrorCode, true>> = {
  "bad-request": true,
  "not-ready": true,
  "wasm-init-failed": true,
  "model-load-failed": true,
  "model-missing": true,
  "translate-failed": true,
  "detect-failed": true,
  cancelled: true,
  internal: true,
};

/** Every `WorkerErrorCode`, for validating a code read off the wire. */
export const WORKER_ERROR_CODES: readonly WorkerErrorCode[] = Object.freeze(
  Object.keys(WORKER_ERROR_CODE_SET) as WorkerErrorCode[],
);

/** The three files the runtime needs to translate one direction. */
export type PackFileKind = "model" | "lex" | "vocab";

/**
 * One downloadable file of a direction.
 *
 * `name` is the versioned file name on the host. `bytes` and `sha256`
 * (lowercase hex) describe the DECODED file, not a compressed transfer of
 * it, so they can be checked against what is stored and handed to the
 * runtime.
 */
export interface PackFile {
  kind: PackFileKind;
  name: string;
  bytes: number;
  sha256: string;
}

/** One translation direction. `files` holds exactly one file per kind. */
export interface PackDirection {
  from: string;
  to: string;
  files: readonly PackFile[];
}

/**
 * Everything needed to read and write one language: the direction from
 * `lang` into the pivot language and the direction back.
 */
export interface LanguagePack {
  lang: string;
  directions: readonly PackDirection[];
}

/**
 * The packs on offer. A file lives at `${baseUrl}${version}/${name}`, and
 * `baseUrl` ends with "/".
 */
export interface PackManifest {
  version: string;
  baseUrl: string;
  packs: readonly LanguagePack[];
}

/** The decoded files of one direction, as the runtime takes them. */
export interface ModelBuffers {
  model: ArrayBuffer;
  lex: ArrayBuffer;
  vocab: ArrayBuffer;
}

/** What the engine needs from pack storage. Implemented by packStore. */
export interface PackSource {
  /** A synchronous snapshot of the installed languages, without "en". */
  installedLanguages(): readonly string[];
  /**
   * Every language the committed manifest offers a pack for, installed or
   * not, without "en". With this the engine can tell a pack that exists but
   * is not installed from a language no pack exists for.
   */
  offeredLanguages(): readonly string[];
  /**
   * The files of one direction, already verified against the manifest, or
   * null when the direction is not installed or failed verification.
   */
  loadDirection(from: string, to: string): Promise<ModelBuffers | null>;
}

/**
 * A message from the page to the worker. Every request carries an `id` and
 * gets exactly one response with the same `id`.
 *
 *   "init"       instantiate the runtime from `wasm`; answered by "ready"
 *   "load"       load one direction; answered by "loaded"
 *   "unload"     free one direction; answered by "unloaded"
 *   "translate"  translate `text` with exactly one loaded direction. The
 *                worker never chains directions: a pair that needs the
 *                pivot language is two requests made by the engine.
 *   "detect"     identify the language of `text`; answered by "detected"
 *   "cancel"     drop the queued request whose id is `target`. The dropped
 *                request is answered by "error" with code "cancelled".
 *   "drain"      drop every queued request; answered by "drained"
 *
 * `init` and `load` transfer their buffers, so the sender must not read
 * them again after posting.
 */
export type WorkerRequest =
  | { type: "init"; id: number; wasm: ArrayBuffer }
  | {
      type: "load";
      id: number;
      from: string;
      to: string;
      buffers: ModelBuffers;
    }
  | { type: "unload"; id: number; from: string; to: string }
  | { type: "translate"; id: number; from: string; to: string; text: string }
  | { type: "detect"; id: number; text: string }
  | { type: "cancel"; id: number; target: number }
  | { type: "drain"; id: number };

/**
 * A message from the worker to the page, answering the request with the
 * same `id`.
 *
 * "detected" carries an ISO 639-1 code, or null when the language could not
 * be identified with enough confidence. "error" carries a code and nothing
 * else.
 */
export type WorkerResponse =
  | { type: "ready"; id: number }
  | { type: "loaded"; id: number }
  | { type: "unloaded"; id: number }
  | { type: "translated"; id: number; text: string }
  | { type: "detected"; id: number; lang: string | null; confidence: number }
  | { type: "drained"; id: number }
  | { type: "error"; id: number; code: WorkerErrorCode };

/** Structural subset of Worker, so the engine is testable without one. */
export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: WorkerResponse }) => void) | null;
  onerror: ((event: { preventDefault(): void }) => void) | null;
}

type Guard<T> = (value: unknown) => value is T;

/** One guard per field of a message, apart from its `type` tag. */
type FieldGuards<Message> = {
  readonly [Field in Exclude<keyof Message, "type">]-?: Guard<Message[Field]>;
};

/**
 * One entry per member of a message union. Because the keys are derived
 * from the union, a member or a field added to it does not compile until
 * its guards are written here, and neither does an entry or a field the
 * union does not have.
 */
type GuardTable<Message extends { type: string }> = {
  readonly [Type in Message["type"]]: FieldGuards<
    Extract<Message, { type: Type }>
  >;
};

/**
 * Request ids are counters. Anything that is not a non-negative safe
 * integer could collide after rounding or never match its response.
 */
const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isString = (value: unknown): value is string => typeof value === "string";

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Exactly an ArrayBuffer: a view or a shared buffer cannot be transferred. */
const isArrayBuffer = (value: unknown): value is ArrayBuffer =>
  value instanceof ArrayBuffer;

const isErrorCode = (value: unknown): value is WorkerErrorCode =>
  typeof value === "string" && Object.hasOwn(WORKER_ERROR_CODE_SET, value);

/** An object with fields, as opposed to a primitive, null or a list. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MODEL_BUFFER_GUARDS: FieldGuards<ModelBuffers> = {
  model: isArrayBuffer,
  lex: isArrayBuffer,
  vocab: isArrayBuffer,
};

const isModelBuffers = (value: unknown): value is ModelBuffers =>
  isRecord(value) && hasExactly(value, MODEL_BUFFER_GUARDS, 0);

const REQUEST_GUARDS: GuardTable<WorkerRequest> = {
  init: { id: isId, wasm: isArrayBuffer },
  load: { id: isId, from: isString, to: isString, buffers: isModelBuffers },
  unload: { id: isId, from: isString, to: isString },
  translate: { id: isId, from: isString, to: isString, text: isString },
  detect: { id: isId, text: isString },
  cancel: { id: isId, target: isId },
  drain: { id: isId },
};

const RESPONSE_GUARDS: GuardTable<WorkerResponse> = {
  ready: { id: isId },
  loaded: { id: isId },
  unloaded: { id: isId },
  translated: { id: isId, text: isString },
  detected: { id: isId, lang: isStringOrNull, confidence: isFiniteNumber },
  drained: { id: isId },
  error: { id: isId, code: isErrorCode },
};

type AnyGuards = Readonly<Record<string, Guard<unknown>>>;

/**
 * True when `value` has every guarded field as an own field that passes its
 * guard, and no field beyond those and `extra` others. A stray field is a
 * rejection rather than something to ignore: it means the two sides
 * disagree about the protocol.
 */
function hasExactly(
  value: Record<string, unknown>,
  guards: AnyGuards,
  extra: number,
): boolean {
  const fields = Object.keys(guards);
  if (Object.keys(value).length !== fields.length + extra) return false;
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) return false;
    if (!guards[field](value[field])) return false;
  }
  return true;
}

/**
 * Total: junk in, false out. The tag is looked up as an own key so that
 * names every object inherits ("constructor", "toString") are unknown
 * types, and a value that throws when read is not a message.
 */
function matches(
  value: unknown,
  table: Readonly<Record<string, AnyGuards>>,
): boolean {
  try {
    if (!isRecord(value)) return false;
    const type = value.type;
    if (typeof type !== "string" || !Object.hasOwn(table, type)) return false;
    // The one field beyond the guarded ones is the `type` tag itself.
    return Object.hasOwn(value, "type") && hasExactly(value, table[type], 1);
  } catch {
    return false;
  }
}

/**
 * Strict shape check for a message arriving in the worker. True only for
 * a known `type` carrying exactly its fields, each of the right type.
 */
export function isWorkerRequest(value: unknown): value is WorkerRequest {
  return matches(value, REQUEST_GUARDS);
}

/**
 * Strict shape check for a message arriving from the worker. True only for
 * a known `type` carrying exactly its fields, each of the right type.
 */
export function isWorkerResponse(value: unknown): value is WorkerResponse {
  return matches(value, RESPONSE_GUARDS);
}
