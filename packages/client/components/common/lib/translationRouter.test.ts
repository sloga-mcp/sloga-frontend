// Specs for the translation router — run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/translationRouter.test.ts
//
// The rule these pin: text tagged "e2ee" (and anything not tagged exactly
// "plain") may only reach the on-device engine. Each spec builds its own
// router around a counting fetch and a fake device engine, so "zero fetches"
// is a number, not an absence of evidence. The transport policy itself
// (timeout, circuit, retry) is covered by translation.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type DeviceEngine,
  type EngineId,
  type SkipReason,
  type TranslateOptions,
  type TranslateResult,
  createTranslationRouter,
  setPreferredEngine,
  translate,
} from "./translation.ts";

const ALL_REASONS: SkipReason[] = [
  "same-language",
  "empty",
  "too-long",
  "no-pack",
  "unsupported",
  "engine-unset",
  "locked",
  "not-allowed",
  "aborted",
  "failed",
];

const PREFERENCES: (EngineId | null)[] = [null, "google", "device"];

/** A resolved gtx-shaped response. */
function gtxResponse(trans: string, src: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ sentences: [{ trans }], src }),
  } as unknown as Response;
}

/**
 * A fetch that counts its calls and answers at once, so a request that
 * should never have been made fails an assertion instead of hanging.
 */
function countingFetch(respond: () => Response = () => gtxResponse("G", "en")) {
  const bodies: string[] = [];
  const fn: typeof fetch = async (_input, init) => {
    bodies.push(String(init?.body));
    return respond();
  };
  return { fn, bodies };
}

type DeviceAnswer = { text: string; source: string } | { reason: SkipReason };

interface FakeEngine extends DeviceEngine {
  calls: { text: string; target: string }[];
  /** The signal each call was given, in call order. */
  signals: (AbortSignal | undefined)[];
  drains: number;
  /** Resolvers of calls still in flight (manual mode only). */
  pending: ((answer: DeviceAnswer) => void)[];
}

/**
 * A device engine the spec scripts. `answer` is called per request; return
 * "manual" to leave the request in flight until the spec resolves it.
 */
function fakeEngine(
  answer: (text: string, target: string) => DeviceAnswer | "manual" = (
    text,
  ) => ({
    text: `D:${text}`,
    source: "en",
  }),
): FakeEngine {
  const engine: FakeEngine = {
    calls: [],
    signals: [],
    drains: 0,
    pending: [],
    translate(text, target, signal) {
      engine.calls.push({ text, target });
      engine.signals.push(signal);
      const result = answer(text, target);
      if (result !== "manual") return Promise.resolve(result);
      return new Promise<DeviceAnswer>((resolve) =>
        engine.pending.push(resolve),
      );
    },
    drain() {
      engine.drains++;
    },
    terminate() {},
  };
  return engine;
}

const okDevice = (text: string): TranslateResult => ({
  status: "ok",
  text: `D:${text}`,
  source: "en",
  engine: "device",
});

const skipped = (reason: SkipReason): TranslateResult => ({
  status: "skip",
  reason,
});

const E2EE: TranslateOptions = { sensitivity: "e2ee" };
const PLAIN: TranslateOptions = { sensitivity: "plain" };

/** Let promise reactions queued by the code under test run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A caller's abort signal that counts the "abort" listeners still attached
 * to it, so a listener left behind after a call settles is a number.
 */
function countedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  let attached = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((
    type: string,
    listener: EventListener,
    options?: AddEventListenerOptions,
  ) => {
    if (type === "abort") attached++;
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListener) => {
    if (type === "abort") attached--;
    remove(type, listener);
  }) as typeof signal.removeEventListener;
  return { controller, signal, attached: () => attached };
}

/** A fetch whose single response the spec releases by hand. */
function heldFetch() {
  const bodies: string[] = [];
  let release: (response: Response) => void = () => {};
  const fn: typeof fetch = (_input, init) => {
    bodies.push(String(init?.body));
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  };
  return { fn, bodies, release: (response: Response) => release(response) };
}

// ---------------------------------------------------------------------------
// Rule 2: "e2ee" never reaches Google, in any state
// ---------------------------------------------------------------------------

/** Every state the device engine can be in, and what an e2ee call returns. */
const DEVICE_STATES: {
  name: string;
  build: () => DeviceEngine | null;
  expect: TranslateResult;
}[] = [
  {
    name: "none registered",
    build: () => null,
    expect: skipped("unsupported"),
  },
  ...ALL_REASONS.map((reason) => ({
    name: `returns ${reason}`,
    build: () => fakeEngine(() => ({ reason })),
    expect: skipped(reason),
  })),
  {
    name: "rejects",
    build: (): DeviceEngine => ({
      translate: () => Promise.reject(new Error("engine broke")),
      drain() {},
      terminate() {},
    }),
    expect: skipped("failed"),
  },
  {
    name: "throws synchronously",
    build: (): DeviceEngine => ({
      translate() {
        throw new Error("engine broke");
      },
      drain() {},
      terminate() {},
    }),
    expect: skipped("failed"),
  },
  {
    name: "answers with junk",
    build: (): DeviceEngine => ({
      translate: () =>
        Promise.resolve({ reason: "the secret text" } as unknown as {
          reason: SkipReason;
        }),
      drain() {},
      terminate() {},
    }),
    expect: skipped("failed"),
  },
  {
    name: "resolves ok",
    build: () => fakeEngine(),
    expect: okDevice("secret"),
  },
];

for (const preferred of PREFERENCES) {
  for (const state of DEVICE_STATES) {
    for (const messageId of [undefined, "m1"]) {
      test(`e2ee makes zero fetches: preferred=${preferred}, device ${state.name}, messageId=${messageId}`, async () => {
        const { fn, bodies } = countingFetch();
        // Google is allowed and answering: only the router stands between
        // this text and the network.
        const router = createTranslationRouter({
          fetchFn: fn,
          googleAllowed: () => true,
        });
        router.setPreferredEngine(preferred);
        router.registerDeviceEngine(state.build());

        const result = await router.translate("secret", "es", {
          sensitivity: "e2ee",
          messageId,
        });
        await settle();

        assert.equal(bodies.length, 0, "e2ee text reached the network");
        assert.deepEqual(result, state.expect);
        // ok + engine "device" only when the device engine resolved ok.
        assert.equal(result.status === "ok", state.name === "resolves ok");
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Rule 1: anything that is not exactly "plain" is "e2ee"
// ---------------------------------------------------------------------------

const JUNK_OPTIONS: [string, unknown][] = [
  ["missing options", undefined],
  ["null options", null],
  ["missing sensitivity", {}],
  ["sensitivity undefined", { sensitivity: undefined }],
  ["sensitivity null", { sensitivity: null }],
  ['sensitivity "PLAIN"', { sensitivity: "PLAIN" }],
  ['sensitivity "plain "', { sensitivity: "plain " }],
  ["sensitivity true", { sensitivity: true }],
  ["sensitivity {}", { sensitivity: {} }],
  ['sensitivity ["plain"]', { sensitivity: ["plain"] }],
];

for (const [name, options] of JUNK_OPTIONS) {
  for (const preferred of PREFERENCES) {
    test(`${name} behaves as e2ee (preferred=${preferred})`, async () => {
      const { fn, bodies } = countingFetch();
      const router = createTranslationRouter({
        fetchFn: fn,
        googleAllowed: () => true,
      });
      router.setPreferredEngine(preferred);

      // No device engine: an e2ee call can only be "unsupported". A plain
      // one would have answered engine-unset or gone to Google.
      const without = await router.translate(
        "secret",
        "es",
        options as TranslateOptions,
      );
      assert.deepEqual(without, skipped("unsupported"));

      // With one, the answer comes from the device, whatever is preferred.
      const engine = fakeEngine();
      router.registerDeviceEngine(engine);
      const withEngine = await router.translate(
        "secret",
        "es",
        options as TranslateOptions,
      );
      await settle();
      assert.deepEqual(withEngine, okDevice("secret"));
      assert.equal(engine.calls.length, 1);
      assert.equal(bodies.length, 0, "untagged text reached the network");
    });
  }
}

// ---------------------------------------------------------------------------
// Rule 3: "plain" goes to the preferred engine and only that one
// ---------------------------------------------------------------------------

test("plain with no preferred engine skips engine-unset, zero fetches", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  assert.deepEqual(
    await router.translate("hello", "es", PLAIN),
    skipped("engine-unset"),
  );
  await settle();
  assert.equal(bodies.length, 0);
  assert.equal(engine.calls.length, 0);
});

test("an unknown preferred engine counts as unset", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("GOOGLE" as unknown as EngineId);

  assert.deepEqual(
    await router.translate("hello", "es", PLAIN),
    skipped("engine-unset"),
  );
  assert.equal(bodies.length, 0);
});

test("plain + google: ok carries the text, the source and engine google", async () => {
  const { fn, bodies } = countingFetch(() => gtxResponse("hola", "en"));
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  assert.deepEqual(await router.translate("hello", "es", PLAIN), {
    status: "ok",
    text: "hola",
    source: "en",
    engine: "google",
  });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /q=hello/);
  assert.equal(engine.calls.length, 0);
});

test("plain + google not allowed skips not-allowed, zero fetches", async () => {
  const { fn, bodies } = countingFetch();
  let allowed = true;
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => allowed,
  });
  router.setPreferredEngine("google");

  // Cache an answer first: a switched-off build must not serve it either.
  assert.equal((await router.translate("hello", "es", PLAIN)).status, "ok");
  assert.equal(bodies.length, 1);

  allowed = false;
  assert.deepEqual(
    await router.translate("hello", "es", PLAIN),
    skipped("not-allowed"),
  );
  assert.deepEqual(
    await router.translate("other", "es", PLAIN),
    skipped("not-allowed"),
  );
  await settle();
  assert.equal(bodies.length, 1);
});

test("an availability check that throws is a refusal", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => {
      throw new Error("no env");
    },
  });
  router.setPreferredEngine("google");

  assert.deepEqual(
    await router.translate("hello", "es", PLAIN),
    skipped("not-allowed"),
  );
  assert.equal(bodies.length, 0);
});

test("plain + google: a same-language answer and a failed request are told apart", async () => {
  const same = countingFetch(() => gtxResponse("hello", "en"));
  const sameRouter = createTranslationRouter({
    fetchFn: same.fn,
    googleAllowed: () => true,
  });
  sameRouter.setPreferredEngine("google");
  assert.deepEqual(
    await sameRouter.translate("hello", "en", PLAIN),
    skipped("same-language"),
  );

  // A rate limit fails without a retry, so no timers are involved.
  const refused = countingFetch(
    () => ({ ok: false, status: 429 }) as unknown as Response,
  );
  const failRouter = createTranslationRouter({
    fetchFn: refused.fn,
    googleAllowed: () => true,
  });
  failRouter.setPreferredEngine("google");
  assert.deepEqual(
    await failRouter.translate("hello", "es", PLAIN),
    skipped("failed"),
  );
  assert.equal(refused.bodies.length, 1);
});

for (const state of DEVICE_STATES) {
  test(`plain + device never fetches: device ${state.name}`, async () => {
    const { fn, bodies } = countingFetch();
    const router = createTranslationRouter({
      fetchFn: fn,
      googleAllowed: () => true,
    });
    router.setPreferredEngine("device");
    router.registerDeviceEngine(state.build());

    const result = await router.translate("secret", "es", PLAIN);
    await settle();
    assert.equal(bodies.length, 0, "the device path fell back to Google");
    assert.deepEqual(result, state.expect);
  });
}

// ---------------------------------------------------------------------------
// Rule 4: locked
// ---------------------------------------------------------------------------

test("locked: every call skips locked and nothing is called; unlocking restores", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  // Warm both caches: a locked router must not answer from them either.
  const secret = { sensitivity: "e2ee", messageId: "m1" } as const;
  assert.equal((await router.translate("secret", "es", secret)).status, "ok");
  assert.equal((await router.translate("hello", "es", PLAIN)).status, "ok");
  assert.equal(engine.calls.length, 1);
  assert.equal(bodies.length, 1);

  router.setLocked(true);
  for (const preferred of PREFERENCES) {
    router.setPreferredEngine(preferred);
    for (const options of [secret, E2EE, PLAIN]) {
      assert.deepEqual(
        await router.translate("secret", "es", options),
        skipped("locked"),
      );
      assert.deepEqual(
        await router.translate("hello", "es", options),
        skipped("locked"),
      );
    }
  }
  await settle();
  assert.equal(engine.calls.length, 1);
  assert.equal(bodies.length, 1);

  router.setLocked(false);
  router.setPreferredEngine("google");
  assert.deepEqual(
    await router.translate("fresh", "es", E2EE),
    okDevice("fresh"),
  );
  assert.equal((await router.translate("again", "es", PLAIN)).status, "ok");
  assert.equal(engine.calls.length, 2);
  assert.equal(bodies.length, 2);
});

test("locking while a translation is in flight: it resolves locked, uncached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);

  const pending = router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  await settle();
  router.setLocked(true);
  engine.pending[0]({ text: "secreto", source: "en" });
  assert.deepEqual(await pending, skipped("locked"));

  router.setLocked(false);
  void router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  await settle();
  assert.equal(engine.calls.length, 2, "the dropped result was cached");
});

// ---------------------------------------------------------------------------
// Rule 5: empty and oversized text
// ---------------------------------------------------------------------------

test("empty and oversized text skip before any engine, for both tags", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  for (const options of [E2EE, PLAIN]) {
    assert.deepEqual(
      await router.translate("", "es", options),
      skipped("empty"),
    );
    assert.deepEqual(
      await router.translate("  \n ", "es", options),
      skipped("empty"),
    );
    assert.deepEqual(
      await router.translate("x".repeat(4001), "es", options),
      skipped("too-long"),
    );
  }
  await settle();
  assert.equal(engine.calls.length, 0);
  assert.equal(bodies.length, 0);

  // Exactly at the cap still translates.
  assert.equal(
    (await router.translate("x".repeat(4000), "es", E2EE)).status,
    "ok",
  );
});

// ---------------------------------------------------------------------------
// Rule 6: abort
// ---------------------------------------------------------------------------

test("an already-aborted signal skips aborted and calls nothing", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  const signal = AbortSignal.abort();

  for (const sensitivity of ["e2ee", "plain"] as const) {
    assert.deepEqual(
      await router.translate("hello", "es", { sensitivity, signal }),
      skipped("aborted"),
    );
  }
  await settle();
  assert.equal(engine.calls.length, 0);
  assert.equal(bodies.length, 0);
});

test("aborted before the result is delivered: aborted, and not cached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  router.setPreferredEngine("device");

  for (const sensitivity of ["e2ee", "plain"] as const) {
    const controller = new AbortController();
    const before = engine.calls.length;
    const options = { sensitivity, messageId: "m1", signal: controller.signal };
    const pending = router.translate("hello", "es", options);
    await settle();
    controller.abort();
    engine.pending[engine.pending.length - 1]({ text: "hola", source: "en" });
    assert.deepEqual(await pending, skipped("aborted"));

    void router.translate("hello", "es", { sensitivity, messageId: "m1" });
    await settle();
    assert.equal(
      engine.calls.length,
      before + 2,
      "an aborted result was cached",
    );
    engine.pending[engine.pending.length - 1]({ reason: "failed" });
    await settle();
  }
});

test("sensitive: the caller's abort reaches the engine's signal and resolves aborted", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);

  for (const messageId of [undefined, "m1"]) {
    const index = engine.calls.length;
    const controller = new AbortController();
    const pending = router.translate("secret", "es", {
      sensitivity: "e2ee",
      messageId,
      signal: controller.signal,
    });
    await settle();
    const given = engine.signals[index];
    assert.ok(given, "the engine got no signal");
    assert.equal(given.aborted, false);

    controller.abort();
    assert.equal(given.aborted, true, "the caller's abort was not chained");
    engine.pending[index]({ text: "secreto", source: "en" });
    assert.deepEqual(await pending, skipped("aborted"));
  }

  // Neither result was remembered.
  void router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  await settle();
  assert.equal(engine.calls.length, 3, "an aborted result was cached");
});

test("plain + google: aborted while the request is out resolves aborted", async () => {
  const { fn, bodies, release } = heldFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");
  const controller = new AbortController();

  const pending = router.translate("hello", "es", {
    sensitivity: "plain",
    signal: controller.signal,
  });
  await settle();
  assert.equal(bodies.length, 1);

  controller.abort();
  release(gtxResponse("hola", "en"));
  // The answer arrived, and the caller still gets no text.
  assert.deepEqual(await pending, skipped("aborted"));
});

test("plain + google: an already-aborted signal sends nothing", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  router.setPreferredEngine("google");

  assert.deepEqual(
    await router.translate("hello", "es", {
      sensitivity: "plain",
      signal: AbortSignal.abort(),
    }),
    skipped("aborted"),
  );
  await settle();
  assert.equal(bodies.length, 0);
});

// ---------------------------------------------------------------------------
// Rule 7: the two caches
// ---------------------------------------------------------------------------

test("sensitive cache: a hit needs the same message, target and exact source", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  assert.deepEqual(
    await router.translate("secret", "es", m1),
    okDevice("secret"),
  );
  assert.equal(engine.calls.length, 1);

  // Same message, same target, identical string: served from memory.
  assert.deepEqual(
    await router.translate("secret", "es", m1),
    okDevice("secret"),
  );
  assert.equal(engine.calls.length, 1);

  // The message was edited: the old translation must not come back.
  assert.deepEqual(
    await router.translate("secret!", "es", m1),
    okDevice("secret!"),
  );
  assert.equal(engine.calls.length, 2);

  // Whitespace counts: equality, not a normalized comparison.
  await router.translate("secret! ", "es", m1);
  assert.equal(engine.calls.length, 3);

  // Another target.
  await router.translate("secret! ", "pt", m1);
  assert.equal(engine.calls.length, 4);
  assert.deepEqual(engine.calls[3], { text: "secret!", target: "pt" });

  // Another message with the same text.
  await router.translate("secret! ", "pt", {
    sensitivity: "e2ee",
    messageId: "m2",
  });
  assert.equal(engine.calls.length, 5);

  // Both targets of one message are remembered side by side.
  await router.translate("secret! ", "es", m1);
  await router.translate("secret! ", "pt", m1);
  assert.equal(engine.calls.length, 5);
});

test("sensitive cache: no messageId is never cached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  await router.translate("caption", "es", E2EE);
  await router.translate("caption", "es", E2EE);
  await router.translate("caption", "es", {
    sensitivity: "e2ee",
    messageId: "",
  });
  await router.translate("caption", "es", {
    sensitivity: "e2ee",
    messageId: "",
  });
  assert.equal(engine.calls.length, 4);
});

test("sensitive cache: skips and failures are never cached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  let answer: DeviceAnswer = { reason: "no-pack" };
  const engine = fakeEngine(() => answer);
  router.registerDeviceEngine(engine);
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  assert.deepEqual(
    await router.translate("secret", "es", m1),
    skipped("no-pack"),
  );
  // The pack was installed: the same row now translates.
  answer = { text: "secreto", source: "en" };
  assert.equal((await router.translate("secret", "es", m1)).status, "ok");
  assert.equal(engine.calls.length, 2);
});

test("sensitive cache: holds 300 entries, evicting the oldest", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  const ask = (index: number) =>
    router.translate("secret", "es", {
      sensitivity: "e2ee",
      messageId: `m${index}`,
    });

  for (let index = 0; index <= 300; index++) await ask(index);
  assert.equal(engine.calls.length, 301);

  // The newest and the second-oldest are still there...
  await ask(300);
  await ask(1);
  assert.equal(engine.calls.length, 301);

  // ...the oldest is gone, and bringing it back evicts the next oldest.
  await ask(0);
  assert.equal(engine.calls.length, 302);
  await ask(1);
  assert.equal(engine.calls.length, 303);
  await ask(2);
  assert.equal(engine.calls.length, 304);
});

test("plain cache key includes the engine: a Google result is never labeled device", async () => {
  const { fn, bodies } = countingFetch(() =>
    gtxResponse("hola (google)", "en"),
  );
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);

  router.setPreferredEngine("google");
  const viaGoogle = await router.translate("hello", "es", PLAIN);
  assert.deepEqual(viaGoogle, {
    status: "ok",
    text: "hola (google)",
    source: "en",
    engine: "google",
  });

  router.setPreferredEngine("device");
  const viaDevice = await router.translate("hello", "es", PLAIN);
  assert.deepEqual(viaDevice, okDevice("hello"));
  assert.equal(engine.calls.length, 1, "the Google answer was reused");

  // And back: each engine's answer keeps its own label, from the cache.
  router.setPreferredEngine("google");
  assert.deepEqual(await router.translate("hello", "es", PLAIN), viaGoogle);
  router.setPreferredEngine("device");
  assert.deepEqual(await router.translate("hello", "es", PLAIN), viaDevice);
  await settle();
  assert.equal(bodies.length, 1);
  assert.equal(engine.calls.length, 1);
});

test("the plain and sensitive caches never serve each other", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  router.setPreferredEngine("device");
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  // Plain first: the sensitive call must still ask the engine.
  await router.translate("same text", "es", PLAIN);
  await router.translate("same text", "es", m1);
  assert.equal(engine.calls.length, 2);

  // Sensitive first: the plain call must still ask its engine.
  await router.translate("other text", "es", m1);
  await router.translate("other text", "es", PLAIN);
  assert.equal(engine.calls.length, 4);

  // A sensitive entry never satisfies a plain Google call, and a cached
  // sensitive row never goes out when the preference flips to Google.
  router.setPreferredEngine("google");
  assert.deepEqual(
    await router.translate("other text", "es", m1),
    okDevice("other text"),
  );
  await settle();
  assert.equal(bodies.length, 0);
  assert.equal(engine.calls.length, 4);
});

// ---------------------------------------------------------------------------
// Rule 8: purges and the epoch
// ---------------------------------------------------------------------------

test("epoch: a translation in flight across purgeSensitive() resolves aborted, uncached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  const pending = router.translate("secret", "es", m1);
  await settle();
  assert.equal(engine.calls.length, 1);

  router.purgeSensitive();
  assert.equal(engine.drains, 1);

  // The engine answers anyway: the answer is dropped, not delivered.
  engine.pending[0]({ text: "secreto", source: "en" });
  assert.deepEqual(await pending, skipped("aborted"));

  // Nothing was cached: the identical call asks the engine again.
  const again = router.translate("secret", "es", m1);
  await settle();
  assert.equal(engine.calls.length, 2);
  engine.pending[1]({ text: "secreto", source: "en" });
  assert.deepEqual(await again, {
    status: "ok",
    text: "secreto",
    source: "en",
    engine: "device",
  });

  // That one was under the current epoch, so it is remembered.
  await router.translate("secret", "es", m1);
  assert.equal(engine.calls.length, 2);
});

test("purgeSensitive(id) aborts only that message's calls in flight; the others finish and are cached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  const ask = (messageId?: string, target = "es") =>
    router.translate("secret", target, { sensitivity: "e2ee", messageId });

  const first = ask("m1");
  const firstOtherTarget = ask("m1", "pt");
  const second = ask("m2");
  const caption = ask();
  await settle();
  assert.equal(engine.calls.length, 4);

  router.purgeSensitive("m1");
  // One message is not a reason to throw away the engine's whole queue.
  assert.equal(engine.drains, 0);

  // The engine answers all four anyway.
  for (const resolve of engine.pending) {
    resolve({ text: "secreto", source: "en" });
  }
  const done: TranslateResult = {
    status: "ok",
    text: "secreto",
    source: "en",
    engine: "device",
  };
  assert.deepEqual(await first, skipped("aborted"));
  assert.deepEqual(await firstOtherTarget, skipped("aborted"));
  assert.deepEqual(await second, done);
  assert.deepEqual(await caption, done);

  // The other message's result was remembered: no new engine call.
  assert.deepEqual(await ask("m2"), done);
  assert.equal(engine.calls.length, 4, "the unrelated result was not cached");
});

test("purgeSensitive(id): a late result is not cached, and a new call asks the engine again", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  const stale = router.translate("secret", "es", m1);
  await settle();
  router.purgeSensitive("m1");

  // A call made after the purge is a new one: it is not aborted by it.
  const fresh = router.translate("secret", "es", m1);
  await settle();
  assert.equal(engine.calls.length, 2);

  // The purged call's answer arrives late, before the new one's.
  engine.pending[0]({ text: "viejo", source: "en" });
  assert.deepEqual(await stale, skipped("aborted"));

  // Had it been cached, this would be answered with it, without the engine.
  const probe = router.translate("secret", "es", m1);
  await settle();
  assert.equal(engine.calls.length, 3, "the late result was cached");

  const done: TranslateResult = {
    status: "ok",
    text: "nuevo",
    source: "en",
    engine: "device",
  };
  engine.pending[1]({ text: "nuevo", source: "en" });
  engine.pending[2]({ text: "nuevo", source: "en" });
  assert.deepEqual(await fresh, done);
  assert.deepEqual(await probe, done);

  // And the new one is remembered.
  assert.deepEqual(await router.translate("secret", "es", m1), done);
  assert.equal(engine.calls.length, 3);
});

test("the engine is given a signal that fires on a purge of its message, and only then", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  const caller = new AbortController();

  void router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  void router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m2",
    signal: caller.signal,
  });
  void router.translate("secret", "es", E2EE);
  await settle();

  const [first, second, caption] = engine.signals;
  assert.ok(first && second && caption, "a call reached the engine unsignaled");
  // The router's own signal, not the caller's: a purge must not abort the
  // caller's controller, which may be shared with other work.
  assert.notEqual(second, caller.signal);

  let fired = 0;
  first.addEventListener("abort", () => fired++);
  router.purgeSensitive("m1");
  assert.equal(fired, 1);
  assert.equal(first.aborted, true);
  assert.equal(second.aborted, false);
  assert.equal(caption.aborted, false);
  assert.equal(caller.signal.aborted, false);

  // An id nothing is in flight for is a no-op.
  router.purgeSensitive("m3");
  assert.equal(second.aborted, false);
  assert.equal(caption.aborted, false);
});

test("purgeSensitive() with no id still drops everything in flight and drains", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);

  const withId = router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  const caption = router.translate("secret", "es", E2EE);
  await settle();

  router.purgeSensitive();
  assert.equal(engine.drains, 1);
  for (const resolve of engine.pending) {
    resolve({ text: "secreto", source: "en" });
  }
  assert.deepEqual(await withId, skipped("aborted"));
  assert.deepEqual(await caption, skipped("aborted"));

  void router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  await settle();
  assert.equal(engine.calls.length, 3, "a purged result was cached");
});

test("an id that is not a usable id purges everything", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);

  const pending = router.translate("secret", "es", {
    sensitivity: "e2ee",
    messageId: "m1",
  });
  await settle();
  router.purgeSensitive("");
  assert.equal(engine.drains, 1);
  engine.pending[0]({ text: "secreto", source: "en" });
  assert.deepEqual(await pending, skipped("aborted"));
});

test("a settled call keeps nothing: no listener on the caller's signal, no controller for a purge to fire", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);

  // Three ways to settle: a result, a purge of the message, the caller's
  // abort. Each one with and without a message id.
  const endings = ["result", "purge", "abort"] as const;
  for (const ending of endings) {
    for (const messageId of [undefined, "m1"]) {
      const index = engine.calls.length;
      const caller = countedSignal();
      const pending = router.translate(`secret ${index}`, "es", {
        sensitivity: "e2ee",
        messageId,
        signal: caller.signal,
      });
      await settle();
      assert.equal(caller.attached(), 1, "the caller's signal is not chained");

      if (ending === "purge") router.purgeSensitive("m1");
      if (ending === "abort") caller.controller.abort();
      engine.pending[index]({ text: "secreto", source: "en" });
      const result = await pending;
      const dropped =
        ending === "abort" || (ending === "purge" && messageId === "m1");
      assert.equal(result.status, dropped ? "skip" : "ok");

      assert.equal(caller.attached(), 0, `a listener outlived ${ending}`);
    }
  }

  // After a result, the signal the engine holds is dead weight: neither a
  // purge of that message nor the caller's abort reaches it any more.
  const caller = countedSignal();
  const index = engine.calls.length;
  const pending = router.translate("last", "es", {
    sensitivity: "e2ee",
    messageId: "m9",
    signal: caller.signal,
  });
  await settle();
  engine.pending[index]({ text: "ultimo", source: "en" });
  assert.equal((await pending).status, "ok");

  const given = engine.signals[index];
  assert.ok(given);
  router.purgeSensitive("m9");
  caller.controller.abort();
  assert.equal(given.aborted, false, "a settled call's controller was kept");
});

test("purgeSensitive(id) removes only that message and leaves the engine's queue alone", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  const ask = (messageId: string, target = "es") =>
    router.translate("secret", target, { sensitivity: "e2ee", messageId });

  await ask("m1");
  await ask("m1", "pt");
  await ask("m2");
  assert.equal(engine.calls.length, 3);

  router.purgeSensitive("m1");
  assert.equal(engine.drains, 0);

  await ask("m2");
  assert.equal(engine.calls.length, 3, "another message's entry was purged");
  await ask("m1");
  await ask("m1", "pt");
  assert.equal(engine.calls.length, 5, "the purged message was still cached");

  router.purgeSensitive();
  assert.equal(engine.drains, 1);
  await ask("m1");
  await ask("m2");
  assert.equal(engine.calls.length, 7);
});

test("a purge with no engine, or a broken one, does not throw", () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  router.purgeSensitive();
  router.purgeAll();
  router.registerDeviceEngine({
    translate: () => Promise.resolve({ reason: "failed" }),
    drain() {
      throw new Error("engine broke");
    },
    terminate() {},
  });
  router.purgeSensitive("m1");
  router.purgeAll();
});

test("purgeAll empties the sensitive, plain and Google caches and drains", async () => {
  const { fn, bodies } = countingFetch();
  const router = createTranslationRouter({
    fetchFn: fn,
    googleAllowed: () => true,
  });
  const engine = fakeEngine();
  router.registerDeviceEngine(engine);
  const m1 = { sensitivity: "e2ee", messageId: "m1" } as const;

  router.setPreferredEngine("google");
  await router.translate("hello", "es", PLAIN);
  await router.translate("hello", "es", PLAIN);
  assert.equal(bodies.length, 1);
  router.setPreferredEngine("device");
  await router.translate("hello", "es", PLAIN);
  await router.translate("hello", "es", PLAIN);
  await router.translate("secret", "es", m1);
  await router.translate("secret", "es", m1);
  assert.equal(engine.calls.length, 2);

  router.purgeAll();
  assert.equal(engine.drains, 1);

  // Every one of the three asks its engine again. One fetch here needs
  // BOTH the router's plain cache and the transport's own cache emptied.
  await router.translate("hello", "es", PLAIN);
  await router.translate("secret", "es", m1);
  assert.equal(engine.calls.length, 4);
  router.setPreferredEngine("google");
  await router.translate("hello", "es", PLAIN);
  assert.equal(bodies.length, 2);
});

test("a plain result in flight across purgeAll resolves aborted, uncached", async () => {
  const router = createTranslationRouter({ googleAllowed: () => false });
  const engine = fakeEngine(() => "manual");
  router.registerDeviceEngine(engine);
  router.setPreferredEngine("device");

  const pending = router.translate("hello", "es", PLAIN);
  await settle();
  router.purgeAll();
  engine.pending[0]({ text: "hola", source: "en" });
  assert.deepEqual(await pending, skipped("aborted"));

  void router.translate("hello", "es", PLAIN);
  await settle();
  assert.equal(engine.calls.length, 2);
});

// ---------------------------------------------------------------------------
// Rule 11: the shared router starts with no engine chosen
// ---------------------------------------------------------------------------

test("the shared router starts unset, like a fresh one", async () => {
  // Nothing has chosen an engine yet, so a plain call goes nowhere. A router
  // preferring Google would answer "not-allowed" here (under node the build
  // flag has no env object to read), and "device" would answer "unsupported".
  assert.deepEqual(
    await translate("hello", "es", PLAIN),
    skipped("engine-unset"),
  );

  const fresh = createTranslationRouter({ googleAllowed: () => true });
  assert.deepEqual(
    await fresh.translate("hello", "es", PLAIN),
    skipped("engine-unset"),
  );

  // The probe above tells the three states apart on the shared router too.
  try {
    setPreferredEngine("google");
    assert.deepEqual(
      await translate("hello", "es", PLAIN),
      skipped("not-allowed"),
    );
    setPreferredEngine("device");
    assert.deepEqual(
      await translate("hello", "es", PLAIN),
      skipped("unsupported"),
    );
  } finally {
    setPreferredEngine(null);
  }

  // And sensitive text on the shared router has no engine to go to.
  assert.deepEqual(
    await translate("secret", "es", E2EE),
    skipped("unsupported"),
  );
});
