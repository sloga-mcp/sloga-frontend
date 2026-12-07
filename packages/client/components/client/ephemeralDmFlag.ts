/**
 * Timed messages in plain 1:1 direct messages: the server's feature advert
 * (Slice 2).
 *
 * The node says whether it takes a disappearing timer on a plain direct
 * message, and deletes the message itself, in the root config route `GET /`:
 *
 *   { features: { ephemeral_dm: bool } }
 *
 * (backend `crates/delta/src/routes/root.rs` `RevoltFeatures.ephemeral_dm`,
 * the `features.ephemeral_dm` kill switch as configured, off by default; a
 * server that predates it sends no such key, and would ignore the timer and
 * keep the message.)
 *
 * Fetched raw through `client.api.get("/")`, as `protectedChannelsFlag.ts`
 * and `serverRingLength.ts` do. **Never read it from `client.configuration`**
 * (nor through stoat.js `Client.ephemeralDmSupported()`, which reads it
 * there): the controller pre-assigns a local stub configuration, so the SDK
 * never fetches `GET /` and the key is absent for good.
 *
 * Three states. `undefined` until the server has answered: the composer
 * shows no plain-chat timer and keeps a timer already picked. `true` only
 * when an answer says the boolean `true` at `features.ephemeral_dm`. `false`
 * when an answer is a root config that says anything else there, or nothing
 * (an older server). A failed or timed-out request, a body that is not a
 * root config (no `features` object), or a body whose parse throws is no
 * answer: it keeps whatever was known, as the ring length does. Turning a
 * known "on" off on a failure would drop the timer picked in every open
 * direct message, and the next message would go out permanent; a stale "on"
 * is safe, because the server refuses a timer while its switch is off and
 * Draft deletes a send that came back without its timer.
 *
 * Leaf module: imports only `solid-js`, loadable by `node --test`.
 */
import { type Accessor, createSignal } from "solid-js";

/** How long one `GET /` may take before it counts as failed. */
export const ROOT_FETCH_TIMEOUT_MS = 15_000;

/**
 * The part of the SDK API client this module uses. The stoat.js `Client`'s
 * `api` satisfies it (the spec pins that at compile time).
 */
export interface RootConfigApi {
  get(path: "/"): Promise<unknown>;
}

/** A non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read `features.ephemeral_dm` from a `GET /` body.
 * @param root The whole root config, as received
 * @returns True only when the server says the boolean `true` there; false
 * for a root config that says anything else or nothing; undefined for a
 * body that is not a root config (no `features` object), which is no answer
 */
export function parseEphemeralDm(root: unknown): boolean | undefined {
  if (!isRecord(root)) return undefined;
  const features = root.features;
  if (!isRecord(features)) return undefined;
  return features.ephemeral_dm === true;
}

/** What `fetchRoot` answers for an error or a passed deadline. */
const FAILED = Symbol("failed");

/**
 * `GET /`, bounded. Never rejects, and a synchronous throw from `get` counts
 * as a failure too. An answer that arrives after the deadline is dropped.
 * @param api The SDK client's `api`
 * @param timeoutMs How long the request may take
 * @returns The body, or `FAILED`
 */
async function fetchRoot(
  api: RootConfigApi,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof FAILED>((resolve) => {
    timer = setTimeout(() => resolve(FAILED), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => api.get("/"))
        .catch((): typeof FAILED => FAILED),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One store of the advert and its loader. */
export interface EphemeralDmFlag {
  /**
   * Whether the server takes the timer: undefined until it has answered,
   * then its last answer
   */
  advertised: Accessor<boolean | undefined>;
  /**
   * Fetch `GET /` and store its advert. Never rejects. Only one request at
   * a time: a call while one is pending returns that one.
   */
  load(api: RootConfigApi): Promise<void>;
}

/**
 * A fresh store. The app uses the module's single instance below; specs
 * build their own.
 * @param timeoutMs How long a request may take before it counts as failed
 * @returns The store
 */
export function createEphemeralDmFlag(
  timeoutMs = ROOT_FETCH_TIMEOUT_MS,
): EphemeralDmFlag {
  const [advertised, setAdvertised] = createSignal<boolean | undefined>(
    undefined,
  );
  let pending: Promise<void> | undefined;

  function load(api: RootConfigApi): Promise<void> {
    if (pending) return pending;
    const attempt = fetchRoot(api, timeoutMs)
      .then((body) => {
        if (body === FAILED) return;
        const answer = parseEphemeralDm(body);
        if (answer !== undefined) setAdvertised(answer);
      })
      .catch(() => {
        // Never rejects: a failure keeps what is known.
      })
      .finally(() => {
        if (pending === attempt) pending = undefined;
      });
    pending = attempt;
    return attempt;
  }

  return { advertised, load };
}

/**
 * The app's single store, made on first use rather than at import: `e2ee.ts`
 * imports this module, and specs that bundle it stub `solid-js` without
 * `createSignal`, so nothing here may run while the module loads.
 */
let store: EphemeralDmFlag | undefined;
function theStore(): EphemeralDmFlag {
  return (store ??= createEphemeralDmFlag());
}

/**
 * Whether the server takes a disappearing timer on a plain 1:1 direct
 * message. Reactive; undefined until the server has answered, then its last
 * answer (a failed request changes nothing). Also gates the encrypted timer
 * and both encrypted delete items.
 * @returns The advert, or undefined while it is not known
 */
export function ephemeralDmAdvertised(): boolean | undefined {
  return theStore().advertised();
}

/**
 * Fetch the advert into `ephemeralDmAdvertised`. Never rejects and never
 * throws; not meant to be awaited.
 * @param api The SDK client's `api`
 * @returns Settles when the attempt is over
 */
export function loadEphemeralDmFlag(api: RootConfigApi): Promise<void> {
  return theStore().load(api);
}
