// Types for the vendored Bergamot runtime glue (./bergamot-translator.js).
//
// Only the surface the translation worker drives is described. The classes
// are registered by the wasm binary at start-up, so they exist on the module
// only once `onRuntimeInitialized` has fired. Every handle owns memory on the
// wasm heap that the garbage collector never sees: call `delete()` on each
// one, exactly once, when it is no longer needed.

/** A value backed by memory on the wasm heap. */
export interface BergamotHandle {
  /** Frees the wasm-side memory. The handle is unusable afterwards. */
  delete(): void;
}

/** A block of wasm heap memory with a guaranteed byte alignment. */
export interface AlignedMemory extends BergamotHandle {
  size(): number;
  /**
   * A view straight onto the wasm heap. It is detached whenever the heap
   * grows, so fill it immediately and never hold on to it.
   */
  getByteArrayView(): Uint8Array;
}

/** A std::vector as exposed by the runtime. */
export interface BergamotVector<T> extends BergamotHandle {
  push_back(value: T): void;
  resize(size: number, value: T): void;
  size(): number;
  get(index: number): T;
  set(index: number, value: T): boolean;
}

export type AlignedMemoryList = BergamotVector<AlignedMemory>;
export type VectorString = BergamotVector<string>;

/** Per-text switches. All three are required by the binding. */
export interface ResponseOptions {
  qualityScores: boolean;
  alignment: boolean;
  html: boolean;
}

export type VectorResponseOptions = BergamotVector<ResponseOptions>;

export interface TranslationResponse extends BergamotHandle {
  /** Number of sentences the text was split into. */
  size(): number;
  getOriginalText(): string;
  getTranslatedText(): string;
  getSourceSentence(index: number): string;
  getTranslatedSentence(index: number): string;
}

export type VectorResponse = BergamotVector<TranslationResponse>;

/** One loaded translation direction. Opaque apart from `delete()`. */
export type TranslationModel = BergamotHandle;

export interface BlockingService extends BergamotHandle {
  /** Synchronous: blocks the calling thread until every text is done. */
  translate(
    model: TranslationModel,
    input: VectorString,
    options: VectorResponseOptions,
  ): VectorResponse;
  translateViaPivoting(
    first: TranslationModel,
    second: TranslationModel,
    input: VectorString,
    options: VectorResponseOptions,
  ): VectorResponse;
}

/**
 * Called by the glue with the import object it built. The callee must add the
 * `wasm_gemm` import namespace, instantiate the runtime, and pass the instance
 * to `receiveInstance`. Returning an empty object tells the glue the instance
 * will arrive asynchronously.
 */
export type InstantiateWasm = (
  imports: WebAssembly.Imports,
  receiveInstance: (
    instance: WebAssembly.Instance,
    module?: WebAssembly.Module,
  ) => void,
) => WebAssembly.Exports | Record<string, never>;

/** What the caller may set on the object handed to the factory. */
export interface BergamotModuleOverrides {
  instantiateWasm?: InstantiateWasm;
  /** Fires once the runtime is usable and the classes below exist. */
  onRuntimeInitialized?: () => void;
  /** The runtime's stdout, one line per call. */
  print?: (text: string) => void;
  /** The runtime's stderr, one line per call. */
  printErr?: (text: string) => void;
  /** Fires before the runtime throws on a fatal error. */
  onAbort?: (reason: unknown) => void;
}

/** The initialised runtime: the caller's object, filled in by the glue. */
export interface BergamotModule extends BergamotModuleOverrides {
  /**
   * The raw wasm exports, set when the instance is received. The
   * `wasm_gemm` fallbacks (`int8PrepareAFallback` and friends) live here.
   */
  asm: WebAssembly.Exports;
  AlignedMemory: new (size: number, alignment: number) => AlignedMemory;
  AlignedMemoryList: new () => AlignedMemoryList;
  VectorString: new () => VectorString;
  VectorResponseOptions: new () => VectorResponseOptions;
  TranslationModel: new (
    config: string,
    model: AlignedMemory,
    shortlist: AlignedMemory,
    vocabularies: AlignedMemoryList,
    qualityModel: AlignedMemory | null,
  ) => TranslationModel;
  BlockingService: new (config: { cacheSize: number }) => BlockingService;
}

/**
 * Evaluates the runtime glue against `overrides` and returns that same
 * object, which the glue fills in as the runtime starts.
 *
 * The glue publishes the wasm exports as `_`-prefixed globals and reads some
 * of them back from there, so a realm can host one runtime at a time.
 */
export default function createBergamotModule(
  overrides: BergamotModuleOverrides,
): BergamotModule;
