// Specs for the translation worker lockdown. Run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/workerLockdown.test.ts
//
// The fakes copy the shape of a dedicated worker global: some primitives are
// own properties, some sit on a prototype two or three links back (methods,
// accessors, constructors), and navigator keeps its members on its own
// prototype. The specs then act like hostile code that runs afterwards and
// tries every way back: reading, reaching through the prototypes, assigning
// and redefining.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

import {
  LOCKDOWN_INCOMPLETE,
  WorkerLockdownError,
  lockDownWorkerScope,
} from "./workerLockdown.ts";

/** Every global name the lockdown must remove. */
const SCOPE_NAMES = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "EventSource",
  "WebTransport",
  "RTCPeerConnection",
  "webkitRTCPeerConnection",
  "FontFace",
  "fonts",
  "importScripts",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "Notification",
  "indexedDB",
  "caches",
  "webkitRequestFileSystem",
  "webkitRequestFileSystemSync",
  "webkitResolveLocalFileSystemURL",
  "webkitResolveLocalFileSystemSyncURL",
];

/** Every navigator member the lockdown must remove. */
const NAVIGATOR_NAMES = ["sendBeacon", "serviceWorker", "storage", "locks"];

/** Names the worker needs and must still have afterwards. */
const KEPT_NAMES = [
  "postMessage",
  "WebAssembly",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "TextEncoder",
  "TextDecoder",
  "crypto",
  "MessageChannel",
  "addEventListener",
  "navigator",
];

type Bag = Record<string, unknown>;

/** A stand-in for a primitive: calling it means text left the worker. */
const live = (name: string) => () => `leak:${name}`;

interface FakeScope {
  scope: Bag;
  dedicatedProto: Bag;
  workerProto: Bag;
  eventTargetProto: Bag;
  navigator: Bag;
  navigatorProto: Bag;
}

/**
 * Builds a fake worker global. `ownNames` become own data properties; every
 * other listed name is inherited, spread over the prototypes, with the
 * attribute-like ones (`indexedDB`, `caches`, `fonts`) as getters.
 */
function fakeScope(
  ownNames: readonly string[] = [
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "Worker",
    "BroadcastChannel",
  ],
): FakeScope {
  const eventTargetProto: Bag = { addEventListener: live("addEventListener") };
  const workerProto: Bag = Object.create(eventTargetProto);
  const dedicatedProto: Bag = Object.create(workerProto);
  const scope: Bag = Object.create(dedicatedProto);

  const navigatorProto: Bag = {};
  const navigator: Bag = Object.create(navigatorProto);
  navigatorProto.sendBeacon = live("sendBeacon");
  navigatorProto.userAgent = "fake";
  for (const name of ["serviceWorker", "storage", "locks"]) {
    Object.defineProperty(navigatorProto, name, {
      get: live(name),
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(workerProto, "navigator", {
    get: () => navigator,
    enumerable: true,
    configurable: true,
  });

  const accessors = new Set(["indexedDB", "caches", "fonts"]);
  SCOPE_NAMES.forEach((name, index) => {
    if (ownNames.includes(name)) {
      scope[name] = live(name);
      return;
    }
    // Alternate so both inherited levels carry something to remove.
    const holder = index % 2 === 0 ? workerProto : dedicatedProto;
    if (accessors.has(name)) {
      Object.defineProperty(holder, name, {
        get: live(name),
        enumerable: true,
        configurable: true,
      });
    } else {
      holder[name] = live(name);
    }
  });

  dedicatedProto.postMessage = live("postMessage");
  workerProto.setTimeout = live("setTimeout");
  workerProto.clearTimeout = live("clearTimeout");
  workerProto.setInterval = live("setInterval");
  workerProto.crypto = { subtle: {} };
  scope.WebAssembly = {};
  scope.TextEncoder = live("TextEncoder");
  scope.TextDecoder = live("TextDecoder");
  scope.MessageChannel = live("MessageChannel");

  return {
    scope,
    dedicatedProto,
    workerProto,
    eventTargetProto,
    navigator,
    navigatorProto,
  };
}

/** Every object a property lookup on `target` would visit. */
function chain(target: object): object[] {
  const out: object[] = [];
  for (
    let holder: object | null = target;
    holder !== null;
    holder = Object.getPrototypeOf(holder)
  ) {
    out.push(holder);
  }
  return out;
}

/**
 * Asserts that `name` is unreachable from `target`: it reads undefined, no
 * object on the lookup path still holds a usable value, and it cannot be put
 * back by assignment or by redefinition.
 */
function assertDead(target: Bag, name: string): void {
  assert.equal(target[name], undefined, `${name} reads undefined`);

  const own = Object.getOwnPropertyDescriptor(target, name);
  assert.ok(own, `${name} is defined on the object itself`);
  assert.equal(own.configurable, false, `${name} is not configurable`);
  assert.equal(own.writable, false, `${name} is not writable`);
  assert.equal(own.value, undefined);
  assert.equal(own.get, undefined);

  for (const holder of chain(target).slice(1)) {
    const inherited = Object.getOwnPropertyDescriptor(holder, name);
    if (inherited === undefined) continue;
    assert.equal(
      inherited.get,
      undefined,
      `${name} getter left on a prototype`,
    );
    assert.equal(inherited.value, undefined, `${name} left on a prototype`);
    assert.equal(inherited.writable, false, `${name} prototype slot writable`);
  }
  // A lookup that skips the own property, as hostile code would do it.
  assert.equal(
    Reflect.get(Object.getPrototypeOf(target) as object, name, target),
    undefined,
    `${name} reachable through the prototype`,
  );

  // Sloppy assignment is ignored, strict assignment throws; neither restores.
  assert.equal(Reflect.set(target, name, live(name)), false);
  assert.throws(() => {
    target[name] = live(name);
  }, TypeError);
  assert.equal(target[name], undefined, `${name} restored by assignment`);

  assert.throws(
    () => Object.defineProperty(target, name, { value: live(name) }),
    TypeError,
  );
  assert.throws(
    () => Object.defineProperty(target, name, { get: live(name) }),
    TypeError,
  );
  assert.equal(Reflect.deleteProperty(target, name), false);
  assert.equal(target[name], undefined, `${name} restored by redefinition`);
}

/** Runs the lockdown and returns the error it threw. */
function lockdownError(scope: object): WorkerLockdownError {
  try {
    lockDownWorkerScope(scope);
  } catch (error) {
    assert.ok(error instanceof WorkerLockdownError);
    return error;
  }
  return assert.fail("lockdown did not throw");
}

test("the fake scope starts with every primitive reachable", () => {
  const { scope, navigator } = fakeScope();
  for (const name of SCOPE_NAMES) {
    assert.notEqual(scope[name], undefined, name);
  }
  for (const name of NAVIGATOR_NAMES) {
    assert.notEqual(navigator[name], undefined, name);
  }
});

test("every listed global is dead, own or inherited", () => {
  const { scope } = fakeScope();
  lockDownWorkerScope(scope);
  for (const name of SCOPE_NAMES) assertDead(scope, name);
});

test("every listed global is dead when all of them are own properties", () => {
  const { scope } = fakeScope(SCOPE_NAMES);
  lockDownWorkerScope(scope);
  for (const name of SCOPE_NAMES) assertDead(scope, name);
});

test("every listed global is dead when all of them are inherited", () => {
  const { scope, dedicatedProto, workerProto } = fakeScope([]);
  lockDownWorkerScope(scope);
  for (const name of SCOPE_NAMES) {
    assertDead(scope, name);
    assert.equal(Object.hasOwn(dedicatedProto, name), false, name);
    assert.equal(Object.hasOwn(workerProto, name), false, name);
  }
});

test("a primitive cannot be called through its original prototype", () => {
  const { scope, workerProto, dedicatedProto, navigatorProto, navigator } =
    fakeScope([]);
  lockDownWorkerScope(scope);
  // The shape of the bypass: WorkerGlobalScope.prototype.fetch.call(self).
  assert.equal(workerProto.fetch, undefined);
  assert.equal(dedicatedProto.fetch, undefined);
  assert.equal(workerProto.importScripts, undefined);
  assert.equal(dedicatedProto.importScripts, undefined);
  assert.equal(navigatorProto.sendBeacon, undefined);
  assert.equal(
    Object.getOwnPropertyDescriptor(navigatorProto, "serviceWorker"),
    undefined,
  );
  assert.equal(
    Reflect.get(navigatorProto, "serviceWorker", navigator),
    undefined,
  );
});

test("navigator members are dead and navigator itself survives", () => {
  const { scope, navigator } = fakeScope();
  lockDownWorkerScope(scope);
  assert.equal(scope.navigator, navigator);
  assert.equal(navigator.userAgent, "fake");
  for (const name of NAVIGATOR_NAMES) assertDead(navigator, name);
});

test("an absent name is still pinned so it cannot be added later", () => {
  const scope: Bag = Object.create({});
  assert.deepEqual(lockDownWorkerScope(scope), []);
  for (const name of SCOPE_NAMES) assertDead(scope, name);
});

test("the names the worker needs are untouched", () => {
  const { scope } = fakeScope();
  const before = new Map(KEPT_NAMES.map((name) => [name, scope[name]]));
  lockDownWorkerScope(scope);
  for (const name of KEPT_NAMES) {
    assert.notEqual(scope[name], undefined, name);
    assert.equal(scope[name], before.get(name), name);
  }
});

test("it returns exactly the names that were there to remove", () => {
  const { scope } = fakeScope();
  const removed = lockDownWorkerScope(scope);
  assert.deepEqual(
    [...removed].sort(),
    [...SCOPE_NAMES, ...NAVIGATOR_NAMES.map((n) => `navigator.${n}`)].sort(),
  );

  const partial: Bag = Object.create({ fetch: live("fetch") });
  partial.WebSocket = live("WebSocket");
  assert.deepEqual(lockDownWorkerScope(partial).sort(), ["WebSocket", "fetch"]);
});

test("a second run changes nothing and reports nothing", () => {
  const { scope, navigator } = fakeScope();
  lockDownWorkerScope(scope);
  const snapshot = (target: object) =>
    chain(target).map((holder) => Object.getOwnPropertyDescriptors(holder));
  const scopeBefore = snapshot(scope);
  const navigatorBefore = snapshot(navigator);

  assert.deepEqual(lockDownWorkerScope(scope), []);
  assert.deepEqual(lockDownWorkerScope(scope), []);
  assert.deepEqual(snapshot(scope), scopeBefore);
  assert.deepEqual(snapshot(navigator), navigatorBefore);
  for (const name of SCOPE_NAMES) assertDead(scope, name);
});

test("a non-configurable but writable own property is overwritten", () => {
  const { scope } = fakeScope([]);
  Object.defineProperty(scope, "fetch", {
    value: live("fetch"),
    writable: true,
    enumerable: true,
    configurable: false,
  });
  const removed = lockDownWorkerScope(scope);
  assert.ok(removed.includes("fetch"));
  assertDead(scope, "fetch");
});

test("a frozen own fetch makes it throw", () => {
  const { scope } = fakeScope([]);
  Object.defineProperty(scope, "fetch", {
    value: live("fetch"),
    writable: false,
    enumerable: true,
    configurable: false,
  });
  const error = lockdownError(scope);
  assert.equal(error.code, LOCKDOWN_INCOMPLETE);
  assert.equal(error.message, LOCKDOWN_INCOMPLETE);
  assert.deepEqual(error.survivors, ["fetch"]);
});

test("a non-configurable own fetch getter makes it throw", () => {
  const { scope } = fakeScope([]);
  Object.defineProperty(scope, "fetch", {
    get: live("fetch"),
    enumerable: true,
    configurable: false,
  });
  assert.deepEqual(lockdownError(scope).survivors, ["fetch"]);
});

test("a primitive stuck on a prototype makes it throw", () => {
  const { scope, workerProto } = fakeScope([]);
  delete workerProto.fetch;
  Object.defineProperty(workerProto, "fetch", {
    get: live("fetch"),
    enumerable: true,
    configurable: false,
  });
  // The own property hides it, but the getter is still there to be called.
  assert.deepEqual(lockdownError(scope).survivors, ["fetch"]);
  assert.equal(scope.fetch, undefined);
});

test("a stuck navigator member makes it throw", () => {
  const { scope, navigatorProto } = fakeScope();
  Object.defineProperty(navigatorProto, "sendBeacon", {
    value: live("sendBeacon"),
    writable: false,
    configurable: false,
  });
  assert.deepEqual(lockdownError(scope).survivors, ["navigator.sendBeacon"]);
});

test("a scope that cannot take new properties makes it throw", () => {
  const scope: Bag = Object.preventExtensions(Object.create({}));
  const error = lockdownError(scope);
  assert.deepEqual([...error.survivors].sort(), [...SCOPE_NAMES].sort());
});

test("a navigator that cannot be read makes it throw", () => {
  const scope: Bag = {};
  Object.defineProperty(scope, "navigator", {
    get: () => {
      throw new Error("no");
    },
  });
  assert.deepEqual(lockdownError(scope).survivors, ["navigator"]);
});

test("every survivor is reported and the rest are still removed", () => {
  const { scope } = fakeScope([]);
  for (const name of ["fetch", "WebSocket"]) {
    Object.defineProperty(scope, name, {
      value: live(name),
      writable: false,
      configurable: false,
    });
  }
  const error = lockdownError(scope);
  assert.deepEqual([...error.survivors].sort(), ["WebSocket", "fetch"]);
  for (const name of SCOPE_NAMES) {
    if (name === "fetch" || name === "WebSocket") continue;
    assertDead(scope, name);
  }
});

test("importing the module under node leaves the real globals alone", () => {
  for (const name of ["fetch", "WebSocket", "BroadcastChannel"]) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    assert.ok(descriptor, `${name} missing from node`);
    assert.equal(descriptor.configurable, true, name);
    assert.equal(typeof Reflect.get(globalThis, name), "function", name);
  }
  const nodeNavigator: object = globalThis.navigator;
  assert.equal(
    Object.getOwnPropertyDescriptor(nodeNavigator, "locks"),
    undefined,
  );
});

test("importing the module inside a worker global locks it", async () => {
  // A thread whose global passes the worker check, so the import alone has to
  // do the work. It answers with types and flags only.
  const source = `
    const { parentPort, workerData } = require("node:worker_threads");
    class WorkerGlobalScope {
      static [Symbol.hasInstance](value) {
        return value === globalThis;
      }
    }
    globalThis.WorkerGlobalScope = WorkerGlobalScope;
    const before = typeof globalThis.fetch;
    import(workerData.url).then(
      () => {
        const own = Object.getOwnPropertyDescriptor(globalThis, "fetch");
        let restored = false;
        try {
          Object.defineProperty(globalThis, "fetch", { value: () => 1 });
          restored = true;
        } catch {}
        parentPort.postMessage({
          ok: true,
          before,
          fetch: typeof globalThis.fetch,
          selfFetch: typeof fetch,
          webSocket: typeof globalThis.WebSocket,
          broadcastChannel: typeof globalThis.BroadcastChannel,
          configurable: own ? own.configurable : null,
          restored,
          webAssembly: typeof globalThis.WebAssembly,
          setTimeout: typeof globalThis.setTimeout,
        });
      },
      (error) => parentPort.postMessage({ ok: false, code: String(error && error.code) }),
    );
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: { url: new URL("./workerLockdown.ts", import.meta.url).href },
  });
  try {
    const reply = await new Promise<unknown>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    assert.deepEqual(reply, {
      ok: true,
      before: "function",
      fetch: "undefined",
      selfFetch: "undefined",
      webSocket: "undefined",
      broadcastChannel: "undefined",
      configurable: false,
      restored: false,
      webAssembly: "object",
      setTimeout: "function",
    });
  } finally {
    await worker.terminate();
  }
});
