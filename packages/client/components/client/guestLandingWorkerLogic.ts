// What GuestLandingWorker does with a pending guest landing, given what the
// app knows right now. Pure, with no imports, so `node --test` can load it
// (guestLandingWorkerLogic.test.ts).

export type GuestLandingStep = "idle" | "wait" | "discard" | "act";

export type GuestLandingFacts = {
  /** `landing.server` of the pending landing, or undefined when none is pending. */
  landingServer: string | undefined;
  /** A session is signed in (`isLoggedIn()`). */
  signedIn: boolean;
  /** `lifecycle.isGuestSession()`. */
  guestSession: boolean;
  /** The client has connected at least once and has its own user. */
  userLoaded: boolean;
  /** `client().user?.guestServerId`. */
  guestServerId: string | undefined;
  /** The landing's server is in the client's cache. */
  serverKnown: boolean;
  /** An earlier look at this same landing saw a signed-in guest session. */
  seenGuest: boolean;
};

/**
 * The next step for a pending landing.
 *
 * - "idle": nothing is pending.
 * - "wait": leave the landing where it is and look again when something
 *   changes.
 * - "discard": take the landing and drop it. It is not for this session.
 * - "act": take the landing and open it.
 *
 * Rules, in order:
 *
 * 1. Nothing pending: idle.
 * 2. Nobody signed in: wait while the login that goes with this landing may
 *    still be on its way. If a guest session was already seen for it, that
 *    session is over, so discard.
 * 3. Signed in, but not as a guest: discard.
 * 4. The guest's own user has not loaded yet: wait. The server id to compare
 *    with is not known before that.
 * 5. The landing names a server other than the guest's own: discard.
 * 6. The server is not in the cache yet: wait.
 * 7. Otherwise: act.
 *
 * @param facts What the app knows right now
 * @returns The step to take
 */
export function guestLandingStep(facts: GuestLandingFacts): GuestLandingStep {
  if (facts.landingServer === undefined) return "idle";

  if (!facts.signedIn) return facts.seenGuest ? "discard" : "wait";
  if (!facts.guestSession) return "discard";
  if (!facts.userLoaded) return "wait";

  if (
    facts.guestServerId === undefined ||
    facts.guestServerId !== facts.landingServer
  ) {
    return "discard";
  }

  return facts.serverKnown ? "act" : "wait";
}
