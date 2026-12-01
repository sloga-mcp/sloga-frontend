// Run from packages/client:
//   node --test --conditions=browser components/auth/src/flows/passkeyAttempt.test.ts
// Declared test count: 45 (the runner exits 0 when it finds no tests at all,
// so compare this against its pass count).
//
// Known-bad controls: set PASSKEY_ATTEMPT_UNDER_TEST to the path of a changed
// copy of passkeyAttempt.ts, or FLOW_LOGIN_UNDER_TEST / CONTROLLER_UNDER_TEST
// to another FlowLogin.tsx / Controller.ts (for example those at cdcf7e25),
// and the matching specs fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import type {
  PasskeyAttemptView,
  PasskeyCeremony,
  PasskeyOutcome,
} from "./passkeyAttempt.ts";
import {
  SESSION_ALREADY_PRESENT,
  passkeyFinishRefusal,
} from "./passkeySignup.ts";

const underTest: typeof import("./passkeyAttempt.ts") = await import(
  process.env.PASSKEY_ATTEMPT_UNDER_TEST
    ? pathToFileURL(process.env.PASSKEY_ATTEMPT_UNDER_TEST).href
    : new URL("./passkeyAttempt.ts", import.meta.url).href
);

const {
  PASSKEY_FINISH_LIMIT_MS,
  PASSKEY_PRESS_GUARD_MS,
  PASSKEY_PROMPT_LIMIT_MS,
  PASSKEY_START_LIMIT_MS,
  createPasskeyAttempts,
  passkeyPressable,
} = underTest;

const flowLogin = readFileSync(
  process.env.FLOW_LOGIN_UNDER_TEST ??
    new URL("./FlowLogin.tsx", import.meta.url),
  "utf8",
);

/** The page's code on one line, without its line comments */
const flowCode = flowLogin.replace(/^\s*\/\/.*$/gm, "").replace(/\s+/g, " ");

const controller = readFileSync(
  process.env.CONTROLLER_UNDER_TEST ??
    new URL("../../../client/Controller.ts", import.meta.url),
  "utf8",
);

/** A promise settled by hand */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Let every settled promise run its course */
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A login page: its clock and timers, and the calls of each attempt */
function page(promptCloses = true) {
  let now = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  let cancels = 0;
  let view: PasskeyAttemptView | undefined;
  let releases = 0;
  // Every call out, and the step that was live when it was made
  const calls: string[] = [];
  const call = (name: string) => calls.push(`${name}:${view?.phase ?? "none"}`);

  const attempts = createPasskeyAttempts({
    now: () => now,
    setTimer(run, ms) {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timers = timers.filter((entry) => entry !== timer);
    },
    promptCloses,
    cancelPrompt() {
      cancels++;
      call("cancel");
    },
    releaseSession() {
      releases++;
      call("release");
    },
    changed: (next) => (view = next),
  });

  return {
    attempts,
    cancels: () => cancels,
    releases: () => releases,
    calls,
    view: () => view,
    timers: () => timers.length,
    /** Time passes with the page awake: timers run */
    async pass(ms: number) {
      now += ms;
      for (const timer of timers.filter((entry) => entry.at <= now)) {
        timers = timers.filter((entry) => entry !== timer);
        timer.run();
      }
      await flush();
    },
    /** Time passes with the page frozen: no timer runs */
    freeze(ms: number) {
      now += ms;
    },
    /** Start an attempt whose server and prompt answer by hand */
    begin() {
      const start = deferred<Record<string, unknown>>();
      const prompt = deferred<unknown>();
      const finish = deferred<void>();
      const seen = { prompts: 0, sent: [] as unknown[], signedIn: 0 };
      const result: { outcome?: PasskeyOutcome } = {};

      // As `passkeyLogin` in client/Controller.ts
      const login = async (
        ceremony: PasskeyCeremony,
        abandoned: () => boolean,
      ) => {
        call("login");
        const credential = await ceremony(await start.promise);
        seen.sent.push(credential);
        await finish.promise;
        if (abandoned()) return "abandoned";
        seen.signedIn++;
      };

      void attempts
        .run(login, () => {
          seen.prompts++;
          return prompt.promise;
        })
        .then((outcome) => (result.outcome = outcome));

      return { start, prompt, finish, seen, result };
    },
  };
}

type Page = ReturnType<typeof page>;

/** An attempt whose prompt is open */
async function prompting(on: Page) {
  const attempt = on.begin();
  attempt.start.resolve({});
  await flush();
  assert.equal(on.view()?.phase, "prompt");
  return attempt;
}

/** An attempt whose answer was sent */
async function finishing(on: Page) {
  const attempt = await prompting(on);
  attempt.prompt.resolve("credential");
  await flush();
  assert.equal(on.view()?.phase, "finishing");
  return attempt;
}

describe("a whole attempt", () => {
  // Fails if: a step is skipped or not shown, or the button stays busy or a
  // timer stays behind after the end
  it("goes through its steps and leaves nothing behind", async () => {
    const on = page();
    const attempt = on.begin();
    assert.equal(on.view()?.phase, "starting");

    attempt.start.resolve({});
    await flush();
    assert.equal(on.view()?.phase, "prompt");

    attempt.prompt.resolve("credential");
    await flush();
    assert.deepEqual(on.view(), { phase: "finishing", slow: false });
    assert.deepEqual(attempt.seen.sent, ["credential"]);

    attempt.finish.resolve();
    await flush();
    assert.deepEqual(attempt.result.outcome, { kind: "done" });
    assert.equal(attempt.seen.signedIn, 1);
    assert.equal(on.view(), undefined);
    assert.equal(on.timers(), 0);
    assert.equal(on.releases(), 0);
  });

  // Fails if: a sign-in call that stopped because the attempt was given up
  // is taken for a sign-in
  it("takes an abandoned sign-in call as abandoned", async () => {
    const on = page();
    const outcome = await on.attempts.run(
      async () => "abandoned",
      async () => undefined,
    );
    assert.deepEqual(outcome, { kind: "abandoned" });
  });

  // Fails if: an error is swallowed or changed on its way to the page
  it("hands a failure on as it is", async () => {
    const on = page();
    const error = new Error("refused");
    const attempt = on.begin();
    attempt.start.reject(error);
    await flush();
    assert.equal(attempt.result.outcome?.kind, "failed");
    assert.equal((attempt.result.outcome as { error: unknown }).error, error);
    assert.equal(on.attempts.press(), "begin");
  });

  // Fails if: a login call that throws at once rejects `run` or leaves the
  // attempt live
  it("takes a login call that throws at once as a failure", async () => {
    const on = page();
    const outcome = await on.attempts.run(
      () => {
        throw new Error("now");
      },
      async () => undefined,
    );
    assert.equal(outcome.kind, "failed");
    assert.equal(on.view(), undefined);
  });

  // Fails if: a prompt another page left open is still in the way
  it("gives up a prompt that was left open before it starts", () => {
    const on = page();
    on.begin();
    assert.equal(on.cancels(), 1);
  });
});

describe("a server that never answers the start", () => {
  // Fails if: the wait for the options is unbounded, as it was
  it("is given up after the limit and the button works again", async () => {
    const on = page();
    const attempt = on.begin();
    await on.pass(PASSKEY_START_LIMIT_MS - 1);
    assert.equal(attempt.result.outcome, undefined);

    await on.pass(1);
    assert.deepEqual(attempt.result.outcome, {
      kind: "expired",
      phase: "starting",
    });
    assert.equal(on.view(), undefined);
    assert.equal(on.attempts.press(), "begin");
  });

  // Fails if: options that arrive after the attempt was given up open a prompt
  it("opens no prompt when the answer comes late", async () => {
    const on = page();
    const attempt = on.begin();
    await on.pass(PASSKEY_START_LIMIT_MS);
    attempt.start.resolve({});
    await flush();
    assert.equal(attempt.seen.prompts, 0);
    assert.deepEqual(attempt.seen.sent, []);
    assert.equal(on.view(), undefined);
  });

  // Fails if: only a timer bounds the wait, which a frozen page does not run
  it("is given up on return to the page", async () => {
    const on = page();
    const attempt = on.begin();
    on.freeze(PASSKEY_START_LIMIT_MS);
    on.attempts.returned();
    await flush();
    assert.equal(attempt.result.outcome?.kind, "expired");
  });

  // Fails if: options that waited out a freeze open a prompt before the
  // return to the page is noticed
  it("opens no prompt for options that outlasted a freeze", async () => {
    const on = page();
    const attempt = on.begin();
    on.freeze(PASSKEY_START_LIMIT_MS);
    attempt.start.resolve({});
    await flush();
    assert.equal(attempt.seen.prompts, 0);
    assert.equal(attempt.result.outcome?.kind, "expired");
  });
});

describe("a prompt that never settles", () => {
  // Fails if: the prompt gets a shorter limit than the server's challenge
  // (300 s), or none
  it("is waited for as long as the challenge lives", async () => {
    assert.equal(PASSKEY_PROMPT_LIMIT_MS, 300_000);

    const on = page();
    const attempt = await prompting(on);
    await on.pass(299_999);
    assert.equal(attempt.result.outcome, undefined);

    const before = on.cancels();
    await on.pass(1);
    assert.deepEqual(attempt.result.outcome, {
      kind: "expired",
      phase: "prompt",
    });
    assert.equal(on.cancels(), before + 1);
    assert.equal(on.attempts.press(), "begin");
  });

  // Fails if: coming back to the page closes a prompt that is still good (a
  // phone's own prompt and a QR code hide the page)
  it("survives a page that was hidden for a while", async () => {
    const on = page();
    const attempt = await prompting(on);
    const before = on.cancels();
    on.freeze(PASSKEY_PROMPT_LIMIT_MS - 1);
    on.attempts.returned();
    await flush();
    assert.equal(attempt.result.outcome, undefined);
    assert.equal(on.cancels(), before);

    attempt.prompt.resolve("credential");
    await flush();
    assert.deepEqual(attempt.seen.sent, ["credential"]);
  });

  // Fails if: returning long after the prompt opened leaves it in place
  it("is closed on return after the challenge ran out", async () => {
    const on = page();
    const attempt = await prompting(on);
    const before = on.cancels();
    on.freeze(PASSKEY_PROMPT_LIMIT_MS);
    on.attempts.returned();
    await flush();
    assert.equal(attempt.result.outcome?.kind, "expired");
    assert.equal(on.cancels(), before + 1);
  });

  // Fails if: the button is off, or a press does nothing, while a prompt is
  // open, as it was
  it("gives way to a press", async () => {
    const on = page();
    const first = await prompting(on);
    await on.pass(PASSKEY_PRESS_GUARD_MS);
    assert.equal(passkeyPressable(on.view(), true), true);
    assert.equal(on.attempts.press(), "begin");

    const before = on.cancels();
    const second = on.begin();
    await flush();
    assert.ok(on.cancels() > before);
    assert.deepEqual(first.result.outcome, { kind: "abandoned" });
    assert.equal(second.result.outcome, undefined);
    assert.equal(on.view()?.phase, "starting");
  });
});

describe("a prompt that cannot be closed", () => {
  // Fails if: a press in the phone apps drops an attempt whose sheet is still
  // open, where a second one is refused
  it("is not given up for a press", async () => {
    const on = page(false);
    const attempt = await prompting(on);
    await on.pass(PASSKEY_PRESS_GUARD_MS);
    assert.equal(on.attempts.press(), "ignore");
    assert.equal(passkeyPressable(on.view(), false), false);

    attempt.prompt.resolve("credential");
    await flush();
    attempt.finish.resolve();
    await flush();
    assert.equal(attempt.seen.signedIn, 1);
  });

  // Fails if: the other steps stop taking presses there, or the attempt has
  // no end there
  it("changes no other step", async () => {
    const on = page(false);
    const attempt = on.begin();
    assert.equal(on.attempts.press(), "ignore");
    await on.pass(PASSKEY_PRESS_GUARD_MS);
    assert.equal(on.attempts.press(), "begin");
    assert.equal(passkeyPressable(on.view(), false), true);

    attempt.start.resolve({});
    await flush();
    await on.pass(PASSKEY_PROMPT_LIMIT_MS);
    assert.equal(attempt.result.outcome?.kind, "expired");
    assert.equal(on.attempts.press(), "begin");

    const slow = page(false);
    await finishing(slow);
    assert.equal(slow.attempts.press(), "ignore");
    await slow.pass(PASSKEY_FINISH_LIMIT_MS);
    assert.equal(slow.attempts.press(), "begin");
  });
});

describe("pressing while busy", () => {
  // Fails if: the second tap of a double tap starts over
  it("ignores a double tap, in either step", async () => {
    const on = page();
    const attempt = on.begin();
    assert.equal(on.attempts.press(), "ignore");
    await on.pass(PASSKEY_PRESS_GUARD_MS - 1);
    assert.equal(on.attempts.press(), "ignore");
    await on.pass(1);
    assert.equal(on.attempts.press(), "begin");

    attempt.start.resolve({});
    await flush();
    assert.equal(on.attempts.press(), "ignore");
    await on.pass(PASSKEY_PRESS_GUARD_MS);
    assert.equal(on.attempts.press(), "begin");

    attempt.prompt.resolve("credential");
    await flush();
    assert.equal(on.attempts.press(), "ignore");
  });

  // Fails if: a clock that was set back keeps turning presses away
  it("takes a press after the clock went back", () => {
    const on = page();
    on.begin();
    on.freeze(-60_000);
    assert.equal(on.attempts.press(), "begin");
  });
});

describe("late results of an attempt that was given up", () => {
  // Fails if: its options open a prompt over the newer attempt
  it("never open a prompt", async () => {
    const on = page();
    const first = on.begin();
    const second = on.begin();
    first.start.resolve({});
    await flush();
    assert.equal(first.seen.prompts, 0);
    assert.equal(on.view()?.phase, "starting");
    assert.equal(second.result.outcome, undefined);
  });

  // Fails if: its credential is sent, or moves the newer attempt on
  it("never send a credential", async () => {
    const on = page();
    const first = await prompting(on);
    const second = on.begin();
    first.prompt.resolve("old");
    await flush();
    assert.deepEqual(first.seen.sent, []);
    assert.equal(on.view()?.phase, "starting");

    second.start.resolve({});
    await flush();
    second.prompt.resolve("new");
    await flush();
    assert.deepEqual(second.seen.sent, ["new"]);
  });

  // Fails if: its failure ends the newer attempt or clears its busy state
  it("never end the newer attempt", async () => {
    const on = page();
    const first = await prompting(on);
    const second = on.begin();
    first.prompt.reject(new Error("cancelled"));
    await flush();
    assert.deepEqual(first.result.outcome, { kind: "abandoned" });
    assert.equal(second.result.outcome, undefined);
    assert.equal(on.view()?.phase, "starting");
    assert.equal(on.timers(), 1);
  });
});

describe("another way to sign in taking over", () => {
  // Fails if: the password login no longer ends the attempt, or the prompt
  // it closes is another page's
  it("ends an attempt that has sent nothing", async () => {
    for (const reach of [(on: Page) => on.begin(), prompting]) {
      const on = page();
      const attempt = await reach(on);
      on.attempts.takeOver();
      await flush();
      assert.deepEqual(attempt.result.outcome, { kind: "abandoned" });
      assert.equal(on.view(), undefined);
      assert.equal(on.releases(), 0);

      attempt.start.resolve({});
      attempt.prompt.resolve("credential");
      await flush();
      assert.deepEqual(attempt.seen.sent, []);

      const before = on.cancels();
      on.attempts.takeOver();
      assert.equal(on.cancels(), before);
    }
  });

  // Fails if: an attempt whose answer was sent can still sign in after the
  // password login took over or the page went away
  it("ends an attempt whose answer was sent", async () => {
    const on = page();
    const attempt = await finishing(on);
    on.attempts.takeOver();
    await flush();
    assert.deepEqual(attempt.result.outcome, { kind: "abandoned" });
    assert.equal(on.view(), undefined);
    assert.equal(on.releases(), 1);

    attempt.finish.resolve();
    await flush();
    assert.equal(attempt.seen.signedIn, 0);
    on.attempts.takeOver();
    assert.equal(on.releases(), 1);
  });

  // Fails if: the late failure of the last step shows up as an error
  it("shows nothing for a last step that fails late", async () => {
    const on = page();
    const attempt = await finishing(on);
    on.attempts.takeOver();
    attempt.finish.reject(new Error("refused"));
    await flush();
    assert.deepEqual(attempt.result.outcome, { kind: "abandoned" });
  });
});

describe("giving up", () => {
  // Fails if: a step calls out for something it does not have, the calls come
  // while the attempt is still live, or a newer one starts before them
  it("calls out for its own step only, then lets the next one start", async () => {
    const start = page();
    start.begin();
    start.begin();
    // One before each start, for a prompt another page left open
    assert.deepEqual(start.calls, [
      "cancel:none",
      "login:starting",
      "cancel:none",
      "login:starting",
    ]);

    const prompt = page();
    await prompting(prompt);
    prompt.calls.length = 0;
    prompt.begin();
    assert.deepEqual(prompt.calls, [
      "cancel:none",
      "cancel:none",
      "login:starting",
    ]);

    const finish = page();
    await finishing(finish);
    finish.calls.length = 0;
    finish.begin();
    assert.deepEqual(finish.calls, [
      "release:none",
      "cancel:none",
      "login:starting",
    ]);

    for (const [reach, calls] of [
      [(on: Page) => on.begin(), []],
      [prompting, ["cancel:none"]],
      [finishing, ["release:none"]],
    ] as const) {
      const on = page();
      await reach(on);
      on.calls.length = 0;
      on.attempts.takeOver();
      assert.deepEqual(on.calls, calls);
    }
  });
});

describe("the last step", () => {
  // Fails if: a press starts over while the reply is still expected
  it("takes no press until it is slow", async () => {
    const on = page();
    const attempt = await finishing(on);
    await on.pass(PASSKEY_FINISH_LIMIT_MS - 1);
    assert.equal(on.attempts.press(), "ignore");
    assert.equal(passkeyPressable(on.view(), true), false);

    attempt.finish.resolve();
    await flush();
    assert.equal(attempt.seen.signedIn, 1);
  });

  // Fails if: a reply that never comes keeps the button off for good, or
  // being slow is enough to lose a reply that does come
  it("can be started over once it is slow", async () => {
    const on = page();
    const attempt = await finishing(on);
    await on.pass(PASSKEY_FINISH_LIMIT_MS);
    assert.deepEqual(on.view(), { phase: "finishing", slow: true });
    assert.equal(passkeyPressable(on.view(), true), true);
    assert.equal(on.attempts.press(), "begin");
    assert.equal(attempt.result.outcome, undefined);
    attempt.finish.resolve();
    await flush();
    assert.equal(attempt.seen.signedIn, 1);

    const frozen = page();
    await finishing(frozen);
    frozen.freeze(PASSKEY_FINISH_LIMIT_MS);
    frozen.attempts.returned();
    assert.equal(frozen.attempts.press(), "begin");
  });

  // Fails if: the late reply of a step that was started over signs in, or
  // ends or moves the newer attempt, or keeps its session in the way of it
  it("never signs in after it was started over", async () => {
    const on = page();
    const first = await finishing(on);
    await on.pass(PASSKEY_FINISH_LIMIT_MS);
    const second = on.begin();
    await flush();
    assert.deepEqual(first.result.outcome, { kind: "abandoned" });
    assert.equal(on.releases(), 1);

    first.finish.resolve();
    await flush();
    assert.equal(first.seen.signedIn, 0);
    assert.equal(second.result.outcome, undefined);
    assert.equal(on.view()?.phase, "starting");

    second.start.resolve({});
    await flush();
    second.prompt.resolve("new");
    await flush();
    second.finish.resolve();
    await flush();
    assert.deepEqual(second.result.outcome, { kind: "done" });
    assert.equal(second.seen.signedIn, 1);
  });
});

/** An SDK client as `passkeyLogin` sees it */
class FakeClient {
  session: string | undefined;
  finish = deferred<{ result: string; token?: string }>();
  /** Credentials sent with the last request */
  sent: unknown[] = [];
  /** Token each request through this client's API was made with */
  apiTokens: (string | undefined)[] = [];
  apiToken: string | undefined;

  api = {
    post: async () => void this.apiTokens.push(this.apiToken),
  };

  // As in stoat.js: only this gives the API its token. A kept reply does not.
  useExistingSession(token: string) {
    this.session = token;
    this.apiToken = token;
  }

  async passkeyLoginStart() {
    return { challenge_id: "c", options: {} };
  }

  // As stoat.js `#passkeySessionReq`: the session is kept when the reply
  // comes, unless one is held
  async passkeyLoginFinish(_id: string, credential: unknown) {
    const refuse = () =>
      Object.assign(new Error(), { name: SESSION_ALREADY_PRESENT });
    if (this.session !== undefined) throw refuse();

    this.sent.push(credential);
    const reply = await this.finish.promise;
    if (reply.result === "Success") {
      if (this.session !== undefined) throw refuse();
      this.session = reply.token;
    }
    return reply;
  }
}

interface FakeController {
  lifecycle: { client: FakeClient; state(): string };
  passkeyLogin(
    ceremony: (options: unknown) => Promise<unknown>,
    modals: unknown,
    abandoned?: () => boolean,
  ): Promise<unknown>;
}

/**
 * The controller's own `passkeyLogin`, `storeKept` and `dropKeptSession`,
 * read from its source: the module itself does not load here.
 */
function controllerWith() {
  const from = controller.indexOf("  async passkeyLogin(");
  const to = controller.indexOf("  /**\n   * Complete an OAuth login", from);
  assert.ok(from !== -1 && to > from);

  /** Requests outside any client: URL, method and token */
  const fetches: string[] = [];
  let offline = false;
  const fetch = async (
    url: string,
    init: { method: string; headers: Record<string, string> },
  ) => {
    fetches.push(`${init.method} ${url} ${init.headers["X-Session-Token"]}`);
    if (offline) throw new TypeError("Failed to fetch");
  };

  const Controller = new Function(
    "fetch",
    "CONFIGURATION",
    "State",
    "sessionFriendlyName",
    "passkeyFinishRefusal",
    "KeptSessionDroppedError",
    `${stripTypeScriptTypes(`class C {\n${controller.slice(from, to)}}`)}; return C;`,
  )(
    fetch,
    { DEFAULT_API_URL: "https://api" },
    { Ready: "Ready" },
    () => "test",
    passkeyFinishRefusal,
    class extends Error {
      name = "KeptSessionDroppedError";
    },
  ) as new () => FakeController;

  let state = "Ready";
  const stored: unknown[] = [];
  const first = new FakeClient();
  const self = Object.assign(new Controller(), {
    lifecycle: { client: first, state: () => state },
    dispose() {
      this.lifecycle.client = new FakeClient();
    },
    async completeLoginResponse(session: { result: string; token?: string }) {
      if (session.result === "Disabled") throw { type: "AccountDisabled" };
      stored.push(session.token);
      state = "Logging In";
      return true;
    },
  });

  return {
    self,
    first,
    stored,
    fetches,
    goOffline() {
      offline = true;
    },
    /** Another login was stored, as `LoginUncached` does */
    signIn(token: string) {
      self.lifecycle.client.useExistingSession(token);
      state = "Logging In";
    },
  };
}

const SUCCESS = { result: "Success", token: "late" };

/** The request that ends the session of `SUCCESS`, and no other */
const ENDS_LATE = ["POST https://api/auth/session/logout late"];

describe("passkeyLogin in Controller.ts, given up", () => {
  // Fails if: an attempt given up by the time the prompt answers sends it
  it("sends nothing after the prompt", async () => {
    const { self, first, stored } = controllerWith();
    first.finish.resolve(SUCCESS);
    const result = await self.passkeyLogin(
      async () => "credential",
      undefined,
      () => true,
    );
    assert.deepEqual(first.sent, []);
    assert.deepEqual(stored, []);
    assert.equal(result, "abandoned");
  });

  // Fails if: a late reply signs in, leaves its session on the client the
  // next sign-in uses, or leaves it signed in on the server
  it("drops and ends the session of a late reply", async () => {
    const { self, first, stored, fetches } = controllerWith();
    let gone = false;
    const login = self.passkeyLogin(
      async () => "credential",
      undefined,
      () => gone,
    );
    await flush();
    gone = true;
    first.finish.resolve(SUCCESS);
    assert.equal(await login, "abandoned");
    assert.deepEqual(stored, []);
    assert.notEqual(self.lifecycle.client, first);
    assert.deepEqual(fetches, ENDS_LATE);
    assert.deepEqual(first.apiTokens, []);
  });

  // Fails if: the client of a newer attempt is replaced under it, or ending
  // the late session is skipped because the old client is already gone
  it("leaves a newer client alone", async () => {
    const { self, first, stored, fetches } = controllerWith();
    let gone = false;
    const login = self.passkeyLogin(
      async () => "credential",
      undefined,
      () => gone,
    );
    await flush();
    gone = true;
    const newer = (self.lifecycle.client = new FakeClient());
    first.finish.resolve(SUCCESS);
    assert.equal(await login, "abandoned");
    assert.deepEqual(stored, []);
    assert.equal(self.lifecycle.client, newer);
    assert.deepEqual(newer.apiTokens, []);
    assert.deepEqual(fetches, ENDS_LATE);
  });

  // Fails if: a login that was stored meanwhile is dropped, signed out of, or
  // its attempt reports an error
  it("lets a login that got there first stand", async () => {
    const { self, first, signIn, fetches } = controllerWith();
    let gone = false;
    const login = self.passkeyLogin(
      async () => "credential",
      undefined,
      () => gone,
    );
    await flush();
    gone = true;
    signIn("password");
    first.finish.resolve(SUCCESS);
    assert.equal(await login, "abandoned");
    assert.equal(self.lifecycle.client, first);
    assert.equal(first.session, "password");
    assert.deepEqual(fetches, []);
    assert.deepEqual(first.apiTokens, []);
  });

  // Fails if: a login that was stored between the reply and the check is
  // dropped or signed out of, or the late session then stays on the server
  it("never ends a session it did not bring", async () => {
    const { self, first, signIn, fetches } = controllerWith();
    const login = self.passkeyLogin(
      async () => "credential",
      undefined,
      () => {
        // Asked after the reply: the other login lands first
        if (first.session !== undefined) signIn("password");
        return first.session !== undefined;
      },
    );
    await flush();
    first.finish.resolve(SUCCESS);
    assert.equal(await login, "abandoned");
    assert.equal(self.lifecycle.client, first);
    assert.equal(first.session, "password");
    assert.deepEqual(first.apiTokens, []);
    assert.deepEqual(fetches, ENDS_LATE);
  });

  // Fails if: a late failure, refusal or disabled account becomes an error,
  // or a held session that is not this attempt's client's is dropped
  it("ends without a word whatever the last request says", async () => {
    for (const end of ["reject", "disabled", "held", "held elsewhere"]) {
      const { self, first, fetches } = controllerWith();
      let gone = false;
      const login = self.passkeyLogin(
        async () => "credential",
        undefined,
        () => gone,
      );
      await flush();
      gone = true;
      if (end === "held elsewhere") self.lifecycle.client = new FakeClient();
      const current = self.lifecycle.client;
      if (end.startsWith("held")) first.session = "kept";

      if (end === "reject") first.finish.reject({ type: "InvalidCredentials" });
      else if (end === "disabled") first.finish.resolve({ result: "Disabled" });
      else first.finish.resolve(SUCCESS);

      assert.equal(await login, "abandoned", end);
      assert.equal(self.lifecycle.client !== current, end === "held", end);
      assert.deepEqual(fetches, [], end);
      assert.deepEqual(first.apiTokens, [], end);
    }
  });

  // Fails if: a logout request that fails surfaces anywhere
  it("takes a failed logout as it is", async () => {
    const { self, first, fetches, goOffline } = controllerWith();
    const escaped: unknown[] = [];
    const onEscape = (error: unknown) => void escaped.push(error);
    process.on("unhandledRejection", onEscape);
    goOffline();
    let gone = false;
    const login = self.passkeyLogin(
      async () => "credential",
      undefined,
      () => gone,
    );
    await flush();
    gone = true;
    first.finish.resolve(SUCCESS);
    assert.equal(await login, "abandoned");
    await new Promise((done) => setTimeout(done, 5));
    process.off("unhandledRejection", onEscape);
    assert.deepEqual(fetches, ENDS_LATE);
    assert.deepEqual(escaped, []);
  });
});

// These hold for the controller at cdcf7e25 as well
describe("passkeyLogin in Controller.ts, not given up", () => {
  for (const [name, abandoned] of [
    ["without the argument", undefined],
    ["with an attempt that is live", () => false],
  ] as const) {
    // Fails if: an ordinary sign-in is not stored, reports something, or
    // loses its client or session
    it(`signs in, ${name}`, async () => {
      const { self, first, stored, fetches } = controllerWith();
      first.finish.resolve(SUCCESS);
      const result = await self.passkeyLogin(
        async () => "credential",
        undefined,
        abandoned,
      );
      assert.equal(result, undefined);
      assert.deepEqual(stored, ["late"]);
      assert.equal(self.lifecycle.client, first);
      assert.deepEqual(fetches, []);
      assert.deepEqual(first.apiTokens, []);
    });

    // Fails if: a failure is swallowed, a held session stays, or a login that
    // got there first is not let stand
    it(`fails as before, ${name}`, async () => {
      const error = { type: "InvalidCredentials" };
      const refused = controllerWith();
      refused.first.finish.reject(error);
      await assert.rejects(
        refused.self.passkeyLogin(async () => "c", undefined, abandoned),
        (thrown: unknown) => thrown === error,
      );

      const disabled = controllerWith();
      disabled.first.finish.resolve({ result: "Disabled" });
      await assert.rejects(
        disabled.self.passkeyLogin(async () => "c", undefined, abandoned),
        { type: "AccountDisabled" },
      );

      const held = controllerWith();
      held.first.session = "kept";
      await assert.rejects(
        held.self.passkeyLogin(async () => "c", undefined, abandoned),
        { name: "KeptSessionDroppedError" },
      );
      assert.notEqual(held.self.lifecycle.client, held.first);

      const stands = controllerWith();
      const login = stands.self.passkeyLogin(
        async () => "c",
        undefined,
        abandoned,
      );
      await flush();
      stands.signIn("password");
      stands.first.finish.resolve(SUCCESS);
      assert.equal(await login, undefined);
      assert.equal(stands.first.session, "password");
    });
  }
});

describe("FlowLogin.tsx", () => {
  // Fails if: the passkey button is off for as long as an attempt is under
  // way, or the page stops telling the attempts about the foreground, the
  // password login or its own end
  it("takes its passkey rules from here", () => {
    assert.match(
      flowLogin,
      /!passkeyPressable\(passkeyAttempt\(\), promptCloses\)/,
    );
    assert.doesNotMatch(flowLogin, /passkeyBusy/);
    assert.match(
      flowLogin,
      /visibilityState === "visible"\) passkeyAttempts\.returned\(\)/,
    );
    assert.doesNotMatch(flowLogin, /location\.reload/);

    const at = flowLogin.indexOf("async function performLogin(");
    assert.notEqual(at, -1);
    const body = flowLogin.slice(at, flowLogin.indexOf("await login(", at));
    assert.match(body, /passkeyAttempts\.takeOver\(\)/);
  });

  // Fails if: what the attempts are given is missing or not the real thing
  it("gives the attempts what they need", () => {
    for (const line of [
      "const promptCloses = !Capacitor.isNativePlatform();",
      "createPasskeyAttempts({ promptCloses, now: () => Date.now(), setTimer: (run, ms) => setTimeout(run, ms), clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined), cancelPrompt: cancelPasskeyCeremony, releaseSession() {",
      "changed: (view) => setPasskeyAttempt(view), });",
      'document.addEventListener("visibilitychange", onReturn); window.addEventListener("pageshow", onReturn);',
      'onCleanup(() => { document.removeEventListener("visibilitychange", onReturn); window.removeEventListener("pageshow", onReturn); });',
    ]) {
      assert.ok(flowCode.includes(line), line);
    }
  });

  // Fails if: a press that arrives after the page is gone starts an attempt
  // (the button acts a moment after the press)
  it("ends with the page", () => {
    for (const line of [
      "let closed = false; onCleanup(() => { closed = true; passkeyAttempts.takeOver(); });",
      "async function performPasskeyLogin() { if (closed || passwordBusy()) return;",
    ]) {
      assert.ok(flowCode.includes(line), line);
    }
  });

  // Fails if: a press skips the rules, an old message stays while a new
  // attempt runs, or the end of an attempt shows nothing
  it("runs an attempt and shows how it ended", () => {
    for (const line of [
      'if (passkeyAttempts.press() === "ignore") return; setPasskeyError(undefined); setPasskeyQuiet(false); state.auth.setRemember(keepLoggedIn()); const outcome = await passkeyAttempts.run(',
      "modals, abandoned), getPasskey, );",
      'case "expired": if (outcome.phase === "starting") { setPasskeyError(new Error(t`Something went wrong. Try again.`)); } else { setPasskeyQuiet(true); } return;',
      'const { error } = outcome; setPasskeyError(passkeyLoginError(error)); setPasskeyQuiet( error instanceof PasskeyError && error.code === "cancelled", ); return;',
    ]) {
      assert.ok(flowCode.includes(line), line);
    }
  });

  // Fails if: a prompt that cannot be closed tells people to press again
  it("says nothing about pressing again where that does nothing", () => {
    assert.ok(
      flowCode.includes(
        '<Match when={ attempt().phase === "prompt" && !promptCloses } > <Trans>Waiting for your passkey.</Trans>',
      ),
    );
  });

  // Fails if: the sign-in call is not told when its attempt was given up, or
  // the client that may get a late session stays in use, or is replaced under
  // a login that is under way
  it("keeps late sessions away", () => {
    const flat = flowLogin.replace(/\s+/g, " ");
    assert.ok(
      flat.includes(
        "(ceremony, abandoned) => passkeyLogin(ceremony, modals, abandoned)",
      ),
    );
    assert.match(
      flat,
      /releaseSession\(\) \{[^{}]*if \(lifecycle\.state\(\) === State\.Ready\) \{ lifecycle\.transition\(\{ type: TransitionType\.DisposeOnly \}\);/,
    );
  });

  // Fails if: the Google button checks for some of the apps by hand and
  // shows in the others (Electron has no `__TAURI__`)
  it("offers Google in no app", () => {
    const at = flowLogin.indexOf("async function fetchOauthGoogleEnabled(");
    assert.notEqual(at, -1);
    const body = flowLogin.slice(at, flowLogin.indexOf("await fetch(", at));
    assert.match(body, /if \(isNativeShell\(\)\) return false;/);
  });
});
