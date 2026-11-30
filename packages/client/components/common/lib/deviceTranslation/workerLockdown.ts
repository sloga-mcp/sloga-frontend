// Cuts the translation worker off from everything except its owner.
//
// The worker is handed decrypted message text, and the code running beside it
// is a large generated WebAssembly loader that nobody reads line by line. The
// page's content security policy does not confine it: connect-src has to allow
// several hosts for the rest of the app. So the confinement is done here, from
// inside: every way of moving bytes out of a dedicated worker is removed
// before any other module in the worker evaluates, which leaves postMessage to
// the owning page as the only channel.
//
// This module must stay the FIRST import of the worker entry. Module
// evaluation is ordered, so nothing imported after it can capture a reference
// to a primitive before it is gone, and a reference that was never captured
// cannot be rebuilt from script.
//
// What this cannot do:
// - Dynamic import() is syntax, not a property, so it cannot be removed. A
//   import("https://host/?" + text) would still issue a request. That path is
//   closed elsewhere: the built worker chunk is scanned for import( with a
//   non-literal argument, and script-src limits where a module may load from.
// - It does not stop a worker from burning CPU or memory. The owner handles
//   that by terminating it.

/**
 * Names removed from the worker global. `self` and `globalThis` are the same
 * object, so one definition covers both spellings.
 */
const SCOPE_NAMES: readonly string[] = [
  // Requests.
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "EventSource",
  "WebTransport",
  "RTCPeerConnection",
  "webkitRTCPeerConnection",
  // Loading a font from a url() source is a request with a chosen URL.
  "FontFace",
  "fonts",
  // Code loading. Without it nothing new can be pulled in after start.
  "importScripts",
  // A child worker starts with a fresh, unrestricted global.
  "Worker",
  "SharedWorker",
  // Channels to other same-origin contexts, which do have the network.
  "BroadcastChannel",
  "Notification",
  // Storage that outlives the worker and can be read back by another context.
  "indexedDB",
  "caches",
  "webkitRequestFileSystem",
  "webkitRequestFileSystemSync",
  "webkitResolveLocalFileSystemURL",
  "webkitResolveLocalFileSystemSyncURL",
];

/** Names removed from the worker's `navigator`. */
const NAVIGATOR_NAMES: readonly string[] = [
  "sendBeacon",
  "serviceWorker",
  // The origin private file system and the lock names are both readable from
  // other same-origin contexts.
  "storage",
  "locks",
];

/** The only error this module raises. */
export const LOCKDOWN_INCOMPLETE = "lockdown-incomplete";

/**
 * Raised when a listed primitive could not be removed. The worker must not
 * run in that state, so this is thrown rather than returned. It carries
 * property names only.
 */
export class WorkerLockdownError extends Error {
  readonly code: typeof LOCKDOWN_INCOMPLETE = LOCKDOWN_INCOMPLETE;
  readonly survivors: readonly string[];

  constructor(survivors: readonly string[]) {
    super(LOCKDOWN_INCOMPLETE);
    this.name = "WorkerLockdownError";
    this.survivors = survivors;
  }
}

/** What an own property looks like once it is removed for good. */
const LOCKED: PropertyDescriptor = {
  value: undefined,
  writable: false,
  enumerable: false,
  configurable: false,
};

/**
 * The most that may be changed on a property that is already
 * non-configurable: its value, and writable from true to false.
 */
const OVERWRITE: PropertyDescriptor = { value: undefined, writable: false };

/** True when the property is missing or can only ever read as undefined. */
function isInert(descriptor: PropertyDescriptor | undefined): boolean {
  return (
    descriptor === undefined ||
    (descriptor.get === undefined &&
      descriptor.set === undefined &&
      descriptor.value === undefined)
  );
}

/** True for an own property that reads undefined and cannot be restored. */
function isLocked(descriptor: PropertyDescriptor | undefined): boolean {
  return (
    descriptor !== undefined &&
    isInert(descriptor) &&
    descriptor.writable === false &&
    descriptor.configurable === false
  );
}

/** True for a prototype slot that is gone or stuck at undefined. */
function isSealed(descriptor: PropertyDescriptor | undefined): boolean {
  return (
    descriptor === undefined ||
    (isInert(descriptor) && descriptor.writable === false)
  );
}

function describe(
  holder: object,
  name: string,
): PropertyDescriptor | undefined {
  return Object.getOwnPropertyDescriptor(holder, name);
}

/** Exotic objects may throw instead of refusing; either way the re-read decides. */
function tryDefine(
  holder: object,
  name: string,
  descriptor: PropertyDescriptor,
): void {
  try {
    Reflect.defineProperty(holder, name, descriptor);
  } catch {
    // Judged by the descriptor read that follows.
  }
}

function tryDelete(holder: object, name: string): void {
  try {
    Reflect.deleteProperty(holder, name);
  } catch {
    // Judged by the descriptor read that follows.
  }
}

type Outcome = "absent" | "removed" | "survived";

/**
 * Removes one name from `target` and from every prototype behind it.
 *
 * The own property is always defined, even when the name was only inherited
 * or not there at all, so a read through the object answers undefined and a
 * later assignment or defineProperty cannot bring it back. The prototypes are
 * cleared as well because an own property only hides an inherited one: the
 * original is still reachable as Object.getPrototypeOf(self).fetch.
 */
function neutralize(target: object, name: string): Outcome {
  let wasLive = false;
  let survived = false;

  const own = describe(target, name);
  if (!isInert(own)) wasLive = true;
  if (!isLocked(own)) {
    tryDefine(target, name, LOCKED);
    if (!isLocked(describe(target, name))) tryDefine(target, name, OVERWRITE);
    if (!isLocked(describe(target, name))) survived = true;
  }

  for (
    let holder: object | null = Object.getPrototypeOf(target);
    holder !== null;
    holder = Object.getPrototypeOf(holder)
  ) {
    const inherited = describe(holder, name);
    if (inherited === undefined) continue;
    if (!isInert(inherited)) wasLive = true;
    tryDelete(holder, name);
    if (!isSealed(describe(holder, name))) tryDefine(holder, name, OVERWRITE);
    if (!isSealed(describe(holder, name))) survived = true;
  }

  if (survived) return "survived";
  return wasLive ? "removed" : "absent";
}

/**
 * Removes every network, code-loading, cross-context and storage primitive
 * from a worker global and from its navigator.
 *
 * Returns the names that were present and are now gone, so a second call
 * returns an empty list. Throws WorkerLockdownError naming every primitive
 * that could not be removed; the rest are still removed first, so a caller
 * that swallows the error is not left wide open.
 */
export function lockDownWorkerScope(scope: object): string[] {
  const removed: string[] = [];
  const survivors: string[] = [];

  const record = (label: string, outcome: Outcome): void => {
    if (outcome === "removed") removed.push(label);
    else if (outcome === "survived") survivors.push(label);
  };

  // Read before anything is removed. The navigator itself is kept: only its
  // listed members go.
  let navigator: unknown;
  let navigatorReadable = true;
  try {
    navigator = Reflect.get(scope, "navigator");
  } catch {
    navigatorReadable = false;
  }

  for (const name of SCOPE_NAMES) record(name, neutralize(scope, name));

  if (!navigatorReadable) {
    // It could not be inspected, so nothing can be said about what it offers.
    survivors.push("navigator");
  } else if (
    (typeof navigator === "object" && navigator !== null) ||
    typeof navigator === "function"
  ) {
    for (const name of NAVIGATOR_NAMES) {
      record(`navigator.${name}`, neutralize(navigator, name));
    }
  }

  if (survivors.length > 0) throw new WorkerLockdownError(survivors);
  return removed;
}

/**
 * True only for a real worker global. The page and plain node both answer
 * false, so importing this module there changes nothing.
 */
function isWorkerGlobal(scope: object): boolean {
  const constructor: unknown = Reflect.get(scope, "WorkerGlobalScope");
  return typeof constructor === "function" && scope instanceof constructor;
}

// Throwing here stops the worker's module graph from evaluating any further:
// the importing entry never runs and the owner sees the worker fail to start.
if (isWorkerGlobal(globalThis)) lockDownWorkerScope(globalThis);
