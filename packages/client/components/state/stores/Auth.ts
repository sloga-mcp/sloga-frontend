import { CONFIGURATION } from "@revolt/common";

import { State } from "..";

import { AbstractStore } from ".";

export type Session = {
  _id: string;
  token: string;
  userId: string;
  valid: boolean;

  /**
   * True when this saved session belongs to a temporary guest account.
   *
   * Before the websocket is ready the client has no user object, yet settings
   * sync and the patch notes prompt already run. This flag lets them skip for
   * a guest, and lets an expired guest see "your guest pass ended" instead of
   * a generic sign-out. It is a local hint only: it is never sent to the
   * server and what a guest may do is decided there.
   */
  guest?: boolean;
};

export type TypeAuth = {
  /**
   * Session information
   */
  session?: Session;

  /**
   * Whether to keep the user logged in after the app is closed.
   * Defaults to true; when false the session is dropped on next launch.
   */
  remember?: boolean;
};

/**
 * sessionStorage key marking that this app instance already resumed the
 * session — lets non-remembered sessions survive reloads but not app restarts.
 */
const ACTIVE_MARKER = "auth:active";

/**
 * Authentication details store
 */
export class Auth extends AbstractStore<"auth", TypeAuth> {
  /**
   * Construct store
   * @param state State
   */
  constructor(state: State) {
    super(state, "auth");
  }

  /**
   * Hydrate external context
   */
  hydrate(): void {
    if (CONFIGURATION.DEVELOPMENT_TOKEN && CONFIGURATION.DEVELOPMENT_USER_ID) {
      this.setSession({
        _id: CONFIGURATION.DEVELOPMENT_SESSION_ID ?? "0",
        token: CONFIGURATION.DEVELOPMENT_TOKEN,
        userId: CONFIGURATION.DEVELOPMENT_USER_ID,
        valid: true,
      });
    }

    // Drop non-remembered sessions on a fresh app launch (survives reloads
    // within the same window via the sessionStorage marker).
    try {
      const { session, remember } = this.get();
      if (
        session &&
        remember === false &&
        !sessionStorage.getItem(ACTIVE_MARKER)
      ) {
        this.removeSession();
      }
      if (this.get().session) {
        sessionStorage.setItem(ACTIVE_MARKER, "1");
      }
    } catch {
      // sessionStorage unavailable; keep the session
    }
  }

  /**
   * Generate default values
   */
  default(): TypeAuth {
    return {
      session: undefined,
      remember: true,
    };
  }

  /**
   * Validate the given data to see if it is compliant and return a compliant object
   */
  clean(input: Partial<TypeAuth>): TypeAuth {
    const remember = input.remember !== false;
    let session: Session | undefined;
    if (typeof input.session === "object") {
      if (
        typeof input.session._id === "string" &&
        typeof input.session.token === "string" &&
        typeof input.session.userId === "string" &&
        input.session.valid
      ) {
        session = {
          _id: input.session._id,
          token: input.session.token,
          userId: input.session.userId,
          valid: true,
        };

        // Kept only when it is exactly true, and the key is left out
        // otherwise, so junk in storage never marks a normal session as a
        // guest and a normal session is written back as it was.
        if (input.session.guest === true) {
          session.guest = true;
        }
      }
    }

    return {
      session,
      remember,
    };
  }

  /**
   * Get current session.
   * @returns Session
   */
  getSession() {
    return this.get().session;
  }

  /**
   * Add a new session to the auth manager.
   * @param session Session
   */
  setSession(session: Session) {
    this.set("session", session);

    // The store merges into a session that is already there, so a guest flag
    // left by an earlier session is taken off unless this one carries it.
    if (session.guest !== true && this.get().session?.guest !== undefined) {
      this.set("session", "guest", undefined!);
    }

    try {
      sessionStorage.setItem(ACTIVE_MARKER, "1");
    } catch {
      /* ignore */
    }
  }

  /**
   * Set whether the session should be kept after the app is closed
   */
  setRemember(remember: boolean) {
    this.set("remember", remember);
  }

  /**
   * Remove existing session.
   */
  removeSession() {
    this.set("session", undefined!);
  }

  /**
   * Mark current session as valid
   */
  markValid() {
    const session = this.get().session;
    if (session && !session.valid) {
      this.set("session", "valid", true);
    }
  }

  /**
   * Whether the stored session belongs to a temporary guest account.
   * @returns False when no session is stored
   */
  isGuestSession(): boolean {
    return this.get().session?.guest === true;
  }

  /**
   * Mark the stored session as a guest session, or take the mark off.
   * Nothing else on the session changes. Does nothing when no session is
   * stored.
   * @param guest Whether the session belongs to a guest account
   */
  setSessionGuest(guest: boolean): void {
    const session = this.get().session;
    if (!session) return;

    // Already as asked: nothing to write
    if (guest ? session.guest === true : session.guest === undefined) return;

    // Writing undefined removes the key
    this.set("session", "guest", guest ? true : undefined!);
  }
}
