/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/AuthGuest.test.ts
 *
 * Covers the guest flag on the saved session in `./Auth.ts`: `clean()` keeps
 * it only when it is exactly `true`, a session without it is written back
 * unchanged, and `isGuestSession` / `setSessionGuest` read and write the flag
 * without touching the token or the ids.
 *
 * As in `./FriendGroups.test.ts`, the store runs over a REAL `solid-js/store`
 * so its writes go through the same merge-versus-replace rules the app's
 * state uses; only `AbstractStore`, `State` and `CONFIGURATION` are stood in
 * for.
 *
 * Known-bad control: point `AUTH_GUEST_UNDER_TEST` at an absolute path to
 * another copy of `Auth.ts` (the one at cd11beca, or a mutant of this one)
 * and the specs it breaks fail.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { createEffect, createRoot } from "solid-js";
import { createStore } from "solid-js/store";

const UNDER_TEST = process.env.AUTH_GUEST_UNDER_TEST
  ? pathToFileURL(process.env.AUTH_GUEST_UNDER_TEST).href
  : new URL("./Auth.ts", import.meta.url).href;

const STUBS: Record<string, string> = {
  "@revolt/common": `export const CONFIGURATION = {};`,
  ".": `export class AbstractStore {
    constructor(state, key) { this.state = state; this.key = key; }
    getKey() { return this.key; }
    get() { return this.state.get(this.key); }
    set(...args) { this.state.set(this.key, ...args); }
  }`,
  "..": `export class State {}`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `auth-guest-test:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("auth-guest-test:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("auth-guest-test:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

const { Auth } = await import(UNDER_TEST);

type Stored = {
  _id: string;
  token: string;
  userId: string;
  valid: boolean;
  guest?: unknown;
};
type Data = { session?: Stored; remember?: boolean };

const NORMAL: Stored = { _id: "S1", token: "T1", userId: "U1", valid: true };
const NORMAL_JSON = '{"_id":"S1","token":"T1","userId":"U1","valid":true}';

/** A real Auth over a real solid store */
function makeStore(initial?: Data) {
  let writes = 0;
  const [store, setStore] = createStore({
    auth: (initial ?? { session: undefined, remember: true }) as Data,
  });
  const state = {
    get: (key: "auth") => store[key],
    set: (...args: unknown[]) => {
      writes++;
      (setStore as unknown as (...args: unknown[]) => void)(...args);
    },
  };
  const auth = new Auth(state as never);
  return {
    auth,
    /** The live session as it would be written to disk */
    sessionJson: () => JSON.stringify(store.auth.session),
    /** The live session object, read through the store */
    session: () => store.auth.session,
    /** How many store writes have been made */
    writes: () => writes,
  };
}

/** clean() through a throwaway store */
function clean(input: unknown): Data {
  return makeStore().auth.clean(input);
}

describe("Auth.clean and the guest flag", () => {
  it("keeps guest when it is exactly true", () => {
    const out = clean({ session: { ...NORMAL, guest: true }, remember: true });
    assert.deepEqual(out, {
      session: { ...NORMAL, guest: true },
      remember: true,
    });
    assert.equal(out.session?.guest, true);
  });

  for (const junk of ["yes", "true", 1, false, null, 0, {}, [], [true]]) {
    it(`drops guest: ${JSON.stringify(junk)}`, () => {
      const out = clean({ session: { ...NORMAL, guest: junk } });
      assert.ok(out.session, "the session itself is kept");
      assert.equal(Object.hasOwn(out.session, "guest"), false);
      assert.equal(JSON.stringify(out.session), NORMAL_JSON);
    });
  }

  it("leaves a session without the flag unchanged byte for byte", () => {
    const input = { session: { ...NORMAL }, remember: true };
    const before = JSON.stringify(input);
    const out = clean(input);

    assert.equal(JSON.stringify(out), before);
    assert.equal(
      JSON.stringify(out),
      `{"session":${NORMAL_JSON},"remember":true}`,
    );
    // no `guest: undefined` either: State.hydrate compares the cleaned
    // object with the stored one and rewrites the disk copy on a difference
    assert.deepEqual(Object.keys(out.session!), [
      "_id",
      "token",
      "userId",
      "valid",
    ]);
    assert.deepStrictEqual(out, input);
  });

  it("does not let the flag rescue a malformed session", () => {
    assert.equal(
      clean({ session: { _id: "S1", token: 5, userId: "U1", guest: true } })
        .session,
      undefined,
    );
    assert.equal(
      clean({ session: { ...NORMAL, valid: false, guest: true } }).session,
      undefined,
    );
  });

  it("survives a reload: written out, read back, cleaned", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, guest: true });

    const disk = JSON.parse(
      JSON.stringify({ session: made.session(), remember: true }),
    );
    const reloaded = makeStore(clean(disk));
    assert.equal(reloaded.auth.isGuestSession(), true);
    assert.equal(reloaded.sessionJson(), JSON.stringify(disk.session));
  });
});

describe("Auth.isGuestSession", () => {
  it("is false with no session stored", () => {
    assert.equal(makeStore().auth.isGuestSession(), false);
  });

  it("is false for a normal session", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL });
    assert.equal(made.auth.isGuestSession(), false);
  });

  it("is true for a session stored with the flag", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, guest: true });
    assert.equal(made.auth.isGuestSession(), true);
  });

  it("is true only for exactly true", () => {
    const made = makeStore({
      session: { ...NORMAL, guest: "yes" },
      remember: true,
    });
    assert.equal(made.auth.isGuestSession(), false);
  });

  it("is reactive", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL });

    const seen: boolean[] = [];
    const dispose = createRoot((dispose) => {
      createEffect(() => seen.push(made.auth.isGuestSession()));
      return dispose;
    });

    made.auth.setSessionGuest(true);
    made.auth.setSessionGuest(false);
    made.auth.removeSession();
    dispose();

    // the last run is the session going away: the effect reads the session
    // as well as the flag, so it runs again and still says false
    assert.deepEqual(seen, [false, true, false, false]);
  });
});

describe("Auth.setSessionGuest", () => {
  it("sets the flag without touching the token or the ids", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL });
    made.auth.setSessionGuest(true);

    assert.equal(
      made.sessionJson(),
      '{"_id":"S1","token":"T1","userId":"U1","valid":true,"guest":true}',
    );
    assert.equal(made.auth.isGuestSession(), true);
  });

  it("removes the key when set to false", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, guest: true });
    made.auth.setSessionGuest(false);

    assert.equal(Object.hasOwn(made.session()!, "guest"), false);
    assert.equal(made.sessionJson(), NORMAL_JSON);
    assert.equal(made.auth.isGuestSession(), false);
  });

  it("removes a stray guest: false as well", () => {
    const made = makeStore({
      session: { ...NORMAL, guest: false },
      remember: true,
    });
    made.auth.setSessionGuest(false);
    assert.equal(made.sessionJson(), NORMAL_JSON);
  });

  it("keeps an unverified session unverified", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, valid: false });
    made.auth.setSessionGuest(true);
    assert.equal(made.session()!.valid, false);
    assert.equal(made.session()!.token, "T1");
  });

  for (const guest of [true, false]) {
    it(`is a no-op with no session stored (${guest})`, () => {
      const made = makeStore();
      made.auth.setSessionGuest(guest);

      assert.equal(made.session(), undefined);
      assert.equal(made.writes(), 0);
      assert.equal(made.auth.isGuestSession(), false);
      assert.equal(made.auth.getSession(), undefined);
    });
  }

  it("writes nothing when the flag is already as asked", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL });
    const before = made.writes();

    made.auth.setSessionGuest(false);
    assert.equal(made.writes(), before);

    made.auth.setSessionGuest(true);
    made.auth.setSessionGuest(true);
    assert.equal(made.writes(), before + 1);
  });
});

describe("Auth.setSession and the guest flag", () => {
  it("stores a normal session exactly as passed", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL });
    assert.equal(made.sessionJson(), NORMAL_JSON);
    assert.equal(made.writes(), 1);
  });

  it("does not hand a guest flag on to the next session", () => {
    // the store merges an object into the one already there, so without
    // care a normal login stored over a guest session would stay a guest
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, guest: true });
    made.auth.setSession({
      _id: "S2",
      token: "T2",
      userId: "U2",
      valid: false,
    });

    assert.equal(
      made.sessionJson(),
      '{"_id":"S2","token":"T2","userId":"U2","valid":false}',
    );
    assert.equal(made.auth.isGuestSession(), false);
  });

  it("is gone with the session", () => {
    const made = makeStore();
    made.auth.setSession({ ...NORMAL, guest: true });
    made.auth.removeSession();
    assert.equal(made.auth.isGuestSession(), false);

    made.auth.setSession({ ...NORMAL });
    assert.equal(made.sessionJson(), NORMAL_JSON);
  });
});
