// Unit spec for the guest landing worker's step rule: run with Node's
// built-in runner:
//   node --conditions=browser --test components/client/guestLandingWorkerLogic.test.ts
// Focus: a landing is opened only for a signed-in guest whose own server is
// the one the landing names, it waits instead of guessing while the user or
// the server has not loaded, and it is dropped once the session is not a
// guest session.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type GuestLandingFacts,
  guestLandingStep,
} from "./guestLandingWorkerLogic.ts";

const SERVER = "01SERVER0000000000000000AA";
const OTHER = "01OTHER00000000000000000BB";

/** A signed-in guest on SERVER with everything loaded. */
function facts(over: Partial<GuestLandingFacts> = {}): GuestLandingFacts {
  return {
    landingServer: SERVER,
    signedIn: true,
    guestSession: true,
    userLoaded: true,
    guestServerId: SERVER,
    serverKnown: true,
    seenGuest: true,
    ...over,
  };
}

test("acts for a loaded guest whose server matches the landing", () => {
  assert.equal(guestLandingStep(facts()), "act");
});

test("is idle with nothing pending, whatever else is true", () => {
  assert.equal(guestLandingStep(facts({ landingServer: undefined })), "idle");
  assert.equal(
    guestLandingStep(
      facts({
        landingServer: undefined,
        signedIn: false,
        guestSession: false,
        seenGuest: false,
      }),
    ),
    "idle",
  );
});

test("discards when the session is not a guest session", () => {
  assert.equal(guestLandingStep(facts({ guestSession: false })), "discard");
  // even when the server id happens to match and nothing was seen before
  assert.equal(
    guestLandingStep(facts({ guestSession: false, seenGuest: false })),
    "discard",
  );
  // and before the user has loaded
  assert.equal(
    guestLandingStep(facts({ guestSession: false, userLoaded: false })),
    "discard",
  );
});

test("discards when the landing names a server other than the guest's own", () => {
  assert.equal(guestLandingStep(facts({ guestServerId: OTHER })), "discard");
  assert.equal(guestLandingStep(facts({ landingServer: OTHER })), "discard");
  // a cached server does not make a foreign landing usable
  assert.equal(
    guestLandingStep(facts({ landingServer: OTHER, serverKnown: true })),
    "discard",
  );
});

test("discards when the loaded guest has no server id at all", () => {
  assert.equal(
    guestLandingStep(facts({ guestServerId: undefined })),
    "discard",
  );
});

test("waits for the user before comparing server ids", () => {
  // The id is unknown until the user loads. Comparing now would throw a
  // good landing away.
  assert.equal(
    guestLandingStep(facts({ userLoaded: false, guestServerId: undefined })),
    "wait",
  );
  assert.equal(
    guestLandingStep(
      facts({ userLoaded: false, guestServerId: undefined, seenGuest: false }),
    ),
    "wait",
  );
});

test("waits for the server to reach the cache", () => {
  assert.equal(guestLandingStep(facts({ serverKnown: false })), "wait");
});

test("waits through the login that brings the landing", () => {
  assert.equal(
    guestLandingStep(
      facts({
        signedIn: false,
        guestSession: false,
        userLoaded: false,
        guestServerId: undefined,
        serverKnown: false,
        seenGuest: false,
      }),
    ),
    "wait",
  );
  // The stored flag can read true before the session counts as signed in
  assert.equal(
    guestLandingStep(
      facts({
        signedIn: false,
        userLoaded: false,
        guestServerId: undefined,
        serverKnown: false,
        seenGuest: false,
      }),
    ),
    "wait",
  );
});

test("gives up once a guest session that was seen is gone", () => {
  assert.equal(
    guestLandingStep(facts({ signedIn: false, guestSession: false })),
    "discard",
  );
  assert.equal(guestLandingStep(facts({ signedIn: false })), "discard");
});

test("never acts unless every condition holds", () => {
  const flags = [false, true];
  for (const signedIn of flags)
    for (const guestSession of flags)
      for (const userLoaded of flags)
        for (const serverKnown of flags)
          for (const seenGuest of flags)
            for (const guestServerId of [SERVER, OTHER, undefined]) {
              const step = guestLandingStep({
                landingServer: SERVER,
                signedIn,
                guestSession,
                userLoaded,
                guestServerId,
                serverKnown,
                seenGuest,
              });
              const all =
                signedIn &&
                guestSession &&
                userLoaded &&
                serverKnown &&
                guestServerId === SERVER;
              assert.equal(step === "act", all);
              assert.notEqual(step, "idle");
            }
});
