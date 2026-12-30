import { Accessor, Setter, createMemo, createSignal } from "solid-js";

import { Capacitor } from "@capacitor/core";
import { detect } from "detect-browser";
import {
  API,
  Client,
  ConnectionState,
  EncryptedOnlyBlockedError,
  SERVER_CHECKING_REASON,
} from "stoat.js";
import { ProtocolV1 } from "stoat.js/lib/events/v1";

import {
  KEPT_SESSION_DROPPED,
  SESSION_IN_USE,
  passkeyFinishRefusal,
} from "@revolt/auth/src/flows/passkeySignup";
import { CONFIGURATION } from "@revolt/common";
import { ModalControllerExtended } from "@revolt/modal";
import { loadServerCallRingSecs } from "@revolt/rtc/serverRingLength";
import type { State as ApplicationState } from "@revolt/state";
import type { Session } from "@revolt/state/stores/Auth";
import { killServiceWorkerSubscription } from "./NotificationsController";
import {
  classifyClientError,
  dismissMayDropSession,
  probeConfirmsRevoked,
} from "./connectionPolicy";
import { bindDmMarksSource, dmMarks } from "./dmMarks";
import { E2EEBridge, nativeE2EEAvailable } from "./e2ee";
import { installPlainWriteGuard } from "./encryptedOnlyGuard";
import { bindLatchAccount } from "./encryptedOnlyLatch";
import { loadEphemeralDmFlag } from "./ephemeralDmFlag";
import {
  type LoggingInEvent,
  helloFailureError,
  loggingInTarget,
} from "./loggingInTransition";
import { IS_OVERLAY_WINDOW } from "./popout";
import { holdUnaskedWrites } from "./protectedServerNative";
import { installServerSnapshots } from "./protectedServerStore";
import { createSignOutHooks, transitionEndsSession } from "./signOutHooks";

export enum State {
  Ready = "Ready",
  LoggingIn = "Logging In",
  Onboarding = "Onboarding",
  Error = "Error",
  Dispose = "Dispose",
  Connecting = "Connecting",
  Connected = "Connected",
  Disconnected = "Disconnected",
  Reconnecting = "Reconnecting",
  Offline = "Offline",
}

export enum TransitionType {
  LoginUncached = "uncached login",
  LoginCached = "cached login",
  SocketConnected = "socket connected",
  DeviceOffline = "device offline",
  DeviceOnline = "device online",
  PermanentFailure = "permanent failure",
  TemporaryFailure = "temporary failure",
  UserCreated = "user created",
  NoUser = "no user",
  Cancel = "cancel",
  Dispose = "dispose",
  DisposeOnly = "dispose only",
  Dismiss = "dismiss",
  Ready = "ready",
  Retry = "retry",
  Logout = "logout",
}

export type Transition =
  | {
      type: TransitionType.LoginUncached | TransitionType.LoginCached;
      session: Session;
    }
  | {
      type: TransitionType.PermanentFailure;
      error: string;
    }
  | {
      type:
        | TransitionType.NoUser
        | TransitionType.UserCreated
        | TransitionType.TemporaryFailure
        | TransitionType.SocketConnected
        | TransitionType.DeviceOffline
        | TransitionType.DeviceOnline
        | TransitionType.Cancel
        | TransitionType.Dismiss
        | TransitionType.Ready
        | TransitionType.Retry
        | TransitionType.Dispose
        | TransitionType.DisposeOnly
        | TransitionType.Logout;
    };

type PolicyAttentionRequired = [
  ProtocolV1["types"]["policyChange"][],
  () => Promise<void>,
];

class Lifecycle {
  #controller: ClientController;

  readonly state: Accessor<State>;
  #setStateSetter: Setter<State>;

  readonly loadedOnce: Accessor<boolean>;
  #setLoadedOnce: Setter<boolean>;

  readonly policyAttentionRequired: Accessor<
    undefined | PolicyAttentionRequired
  >;
  #policyAttentionRequired: Setter<undefined | PolicyAttentionRequired>;

  client: Client;

  /**
   * Failed connection attempts since the last successful connection or
   * sign-out, for the loading screen.
   */
  readonly connectionFailures: Accessor<number>;
  #setConnectionFailures: Setter<number>;

  #connectionFailures = 0;
  #permanentError: string | undefined;
  #retryTimeout: number | undefined;

  /** Callbacks that run on sign-out, before the client is torn down. */
  #signOutHooks = createSignOutHooks();

  /** Removes the plain write guard's listeners from the current client. */
  #uninstallGuard: (() => void) | undefined;

  /** Ends the current client's readings of its Protected servers. */
  #endServerSnapshots: (() => void) | undefined;

  /**
   * The last guest probe that was answered 401, until something clears it.
   * `entry` is the `#connectionFailures` count of that stay in Disconnected,
   * which goes up by one each time the client lands there.
   */
  #guestProbeStrike:
    | { client: Client; sessionId: string; entry: number }
    | undefined;

  /** Set when the server ended a guest session. Not kept across a reload. */
  readonly guestEnded: Accessor<boolean>;
  #setGuestEnded: Setter<boolean>;

  /** Hide the "guest pass ended" notice. */
  readonly dismissGuestEnded = (): void => {
    this.#setGuestEnded(false);
  };

  /**
   * Whether the signed-in session is a temporary guest account. Uses the
   * user once the client has one, and the stored session flag before that.
   * Never true while nobody is signed in (Ready, Dispose), even if a stale
   * saved session still carries the flag.
   */
  readonly isGuestSession = (): boolean => {
    // client.user is a plain field, not a signal. Reading the state makes
    // callers run again when the user arrives (Connected) and when the
    // client is replaced.
    const state = this.state();
    if (state === State.Ready || state === State.Dispose) return false;
    const user = this.client.user;
    return user
      ? user.guest === true
      : this.#controller.state.auth.isGuestSession();
  };

  constructor(controller: ClientController) {
    this.#controller = controller;

    this.onState = this.onState.bind(this);
    this.onEvent = this.onEvent.bind(this);
    this.onReady = this.onReady.bind(this);
    this.onPolicyChanges = this.onPolicyChanges.bind(this);
    this.onError = this.onError.bind(this);

    const [state, setState] = createSignal(State.Ready);
    this.state = state;
    this.#setStateSetter = setState;

    const [loadedOnce, setLoadedOnce] = createSignal(false);
    this.loadedOnce = loadedOnce;
    this.#setLoadedOnce = setLoadedOnce;

    const [connectionFailures, setConnectionFailures] = createSignal(0);
    this.connectionFailures = connectionFailures;
    this.#setConnectionFailures = setConnectionFailures;

    const [policyAttentionRequired, setPolicyAttentionRequired] = createSignal<
      undefined | PolicyAttentionRequired
    >(undefined);

    this.policyAttentionRequired = policyAttentionRequired;
    this.#policyAttentionRequired = setPolicyAttentionRequired;

    const [guestEnded, setGuestEnded] = createSignal(false);
    this.guestEnded = guestEnded;
    this.#setGuestEnded = setGuestEnded;

    this.client = null!;
    this.dispose();

    // State.Offline was a DEAD END. `DeviceOnline` is the only way out of it
    // besides a manual Retry, and nothing in the app ever dispatched it — so
    // once the device dropped its network, restoring the network changed
    // nothing and the offline notice stayed up until the user tapped
    // "reconnect now". Reported from a real Android device on 2026-08-22:
    // wifi off, wifi back on, bar never cleared.
    //
    // Bound here rather than in dispose(): dispose() reruns for every new
    // client and would stack a duplicate listener each time.
    //
    // The state guard is not decoration — `DeviceOnline` is only handled by
    // the Offline arm, so firing it in any other state trips the
    // "An unhandled transition occurred!" branch at the bottom of transition().
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => {
        if (this.state() === State.Offline) {
          this.transition({ type: TransitionType.DeviceOnline });
        }
      });
    }
  }

  private dispose() {
    if (this.client) {
      // Remove listeners before teardown so stale async events from the old
      // client don't fire transitions on the new one.
      this.client.events.off("state", this.onState);
      this.client.events.off("event", this.onEvent);
      this.client.off("ready", this.onReady);
      this.client.off("policyChanges", this.onPolicyChanges);
      this.client.off("error", this.onError);
      this.client.on("error", () => {}); // suppress stale unhandled errors
      // The app drops a client without `logout()`: no delivered report,
      // retry or status read of the old one may outlive it (message status)
      this.client.stopMessageStatus();
      // The E2EE bridge's iOS plugin listener outlives the client; a stale
      // bridge must never take a recovery bundle for the new one (IE Stage 6).
      if (this.client.e2ee instanceof E2EEBridge) {
        void this.client.e2ee.dispose();
      }
      // A stale client must not feed the latch or the memory any more
      this.#uninstallGuard?.();
      this.#uninstallGuard = undefined;
      this.#endServerSnapshots?.();
      this.#endServerSnapshots = undefined;
    }

    // A guest probe strike belongs to the client that is replaced here
    this.#guestProbeStrike = undefined;

    this.client = new Client({
      baseURL: CONFIGURATION.DEFAULT_API_URL,
      autoReconnect: false,
      syncUnreads: true,
      debug: import.meta.env.DEV,
      channelIsMuted: (channel) =>
        this.#controller.state.notifications.isMuted(channel),
      channelExclusiveMuted: (channel) =>
        this.#controller.state.notifications.isChannelMuted(channel),
    });

    // The encrypted direct message marks belong to the signed-in account.
    // A new client (sign-out, another account) starts from "unknown", drops
    // an answer still pending for the old one and loads through itself.
    const marksClient = this.client;
    bindDmMarksSource(() => marksClient.fetchEncryptedDmMarks());
    dmMarks().reset();

    this.client.configuration = {
      revolt: String(),
      app: String(),
      build: {} as never,
      features: {
        autumn: {
          enabled: true,
          url: CONFIGURATION.DEFAULT_MEDIA_URL,
        },
        january: {
          enabled: true,
          url: CONFIGURATION.DEFAULT_PROXY_URL,
        },
        captcha: {} as never,
        email: true,
        invite_only: false,
        livekit: {
          enabled: false,
          nodes: [],
        },
        legal_links: {} as never,
        limits: {} as never,
      },
      vapid: String(),
      ws: CONFIGURATION.DEFAULT_WS_URL,
    };

    // What the server says of each Protected server, on every platform.
    // Before the bridge, which follows it.
    this.#endServerSnapshots = installServerSnapshots(this.client);

    // Native E2EE layer (the Tauri and Electron desktop shells, and the
    // Capacitor shells: Android, and iOS when its native E2ee plugin is
    // present): every DM send and E2EE event is routed through the bridge —
    // see e2ee.ts for the downgrade-refusal contract. Web builds have no
    // native layer and the server additionally refuses E2EE routes for their
    // sessions (design §8: web-token refusal).
    if (nativeE2EEAvailable()) {
      this.client.e2ee = new E2EEBridge(this.client);
    } else {
      // Nothing here can read native's list of Protected servers: a browser,
      // the friends popout, an iPhone app without the plugin. The app's own
      // list is all there is, and writes must not wait for another one.
      this.client.protectedServers.setNative("unavailable");
    }

    // Encrypted-only chats: refuse unencrypted writes the policy does not
    // allow, on every platform including the website. Installed here, before
    // this client can make a request; its listeners are removed when the
    // client is replaced.
    this.#uninstallGuard = installPlainWriteGuard(this.client);
    const bridge = this.client.e2ee;
    if (bridge instanceof E2EEBridge) {
      holdUnaskedWrites(this.client, bridge, () => {
        throw new EncryptedOnlyBlockedError(SERVER_CHECKING_REASON);
      });
    }

    this.client.events.on("state", this.onState);
    this.client.events.on("event", this.onEvent);
    this.client.on("ready", this.onReady);
    this.client.on("policyChanges", this.onPolicyChanges);
    this.client.on("error", this.onError);
  }

  /**
   * Connects, once the Protected servers kept outside the page are read:
   * a page whose own storage was cleared must know them before the server
   * says anything. Waits a few seconds at most, and only the first time;
   * writes into servers wait a little longer (`SERVER_LIST_WAIT_MS`). Where
   * there is no such list, or it was read, this connects at once.
   */
  #connect(): void | Promise<void> {
    const { client } = this;
    const bridge = client.e2ee;
    const userId = this.#controller.state.auth.getSession()?.userId;
    if (
      !(bridge instanceof E2EEBridge) ||
      userId === undefined ||
      client.protectedServers.gate === "open"
    ) {
      client.connect();
      return;
    }
    const state = this.state();
    return bridge.protectedServersBeforeConnect(userId).then(() => {
      if (this.client === client && this.state() === state) client.connect();
    });
  }

  #enter(nextState: State) {
    if (import.meta.env.DEV) {
      console.info("[lifecycle] entering state", nextState);
    }

    this.#setStateSetter(nextState);

    // Clean up retry timer
    if (this.#retryTimeout) {
      clearTimeout(this.#retryTimeout);
      this.#retryTimeout = undefined;
    }

    switch (nextState) {
      case State.LoggingIn: {
        // Both handlers check that this is still the same client and that we
        // are still logging in: a late reply for a disposed client must not
        // drive the new one, or fire sign-out hooks through the catch.
        const client = this.client;
        client.api
          .get("/onboard/hello")
          .then(({ onboarding }) => {
            if (this.client !== client || this.state() !== State.LoggingIn) {
              return;
            }

            if (onboarding) {
              this.transition({
                type: TransitionType.NoUser,
              });
            } else {
              // hello runs behind the Session guard, so a 200 proves the
              // session is real. Without this, a reload before the socket
              // connects drops the `valid: false` session in Auth.clean and
              // sends the user back to the login form.
              this.#controller.state.auth.markValid();
              return this.#connect();
            }
          })
          .catch((err) => {
            // Also reached by a throw from markValid() or connect() above.
            if (this.client !== client || this.state() !== State.LoggingIn) {
              return;
            }

            this.transition({
              type: TransitionType.PermanentFailure,
              error: helloFailureError(err),
            });
          });

        break;
      }
      case State.Connecting:
      case State.Reconnecting:
        void this.#connect();
        break;
      case State.Connected:
        // The ring length the server applies. `dispose()` assigns a local
        // stub configuration, so that never carries it. Not awaited and never
        // rejects: a failure keeps the last answer (45 s before any). Every
        // connect asks again, so a server restart with a new length is picked
        // up.
        void loadServerCallRingSecs(this.client.api);
        // The plain-chat timed message advert, for the same reason and the
        // same way: a failure keeps the last answer (`ephemeralDmFlag.ts`).
        void loadEphemeralDmFlag(this.client.api);
        // Which direct messages the server has marked encrypted, on every
        // connect (reconnects too). Not awaited and never rejects: a failure
        // keeps what is known (`dmMarks.ts`).
        void dmMarks().load();
        this.#controller.state.auth.markValid();
        this.#setLoadedOnce(true);
        this.#connectionFailures = 0;
        this.#setConnectionFailures(this.#connectionFailures);

        // The session works, so an earlier 401 from the guest probe was not
        // the session ending
        this.#guestProbeStrike = undefined;

        // Keep the stored guest flag in step with the account. A guest who
        // became a full account loses the flag here, after the reload.
        if (this.client.user) {
          this.#controller.state.auth.setSessionGuest(
            this.client.user.guest === true,
          );
        }

        // A referral code only applies when creating an account, so once
        // signed in a stored one is spent. Checked first so reconnects don't
        // queue a disk write each time.
        if (this.#controller.state.layout.referralCode !== undefined) {
          this.#controller.state.layout.setReferralCode(undefined);
        }
        break;
      case State.Dispose: {
        // dispose() detaches our listeners and builds a new client, but
        // never closes the old one's socket. That socket (open, or still
        // opening when signing out from the loading screen) would otherwise
        // stay connected under the signed-out session.
        const previous = this.client;
        this.dispose();
        previous.events.disconnect();
        // Unbound only once the old client is gone, so it never runs
        // unbound; the next sign-in binds its own account
        bindLatchAccount(undefined);
        // A fresh login starts its reconnect backoff from the bottom.
        this.#connectionFailures = 0;
        this.#setConnectionFailures(this.#connectionFailures);
        this.transition({
          type: TransitionType.Ready,
        });
        this.#setLoadedOnce(false);
        break;
      }
      case State.Disconnected:
        this.#connectionFailures++;
        this.#setConnectionFailures(this.#connectionFailures);

        if (!navigator.onLine) {
          this.transition({
            type: TransitionType.DeviceOffline,
          });
        } else {
          const retryIn = Math.min(
            15,
            (Math.pow(2, this.#connectionFailures) - 1) *
              (0.8 + Math.random() * 0.4),
          );

          console.info(
            "Will try to reconnect in",
            retryIn.toFixed(2),
            "seconds!",
          );

          this.#retryTimeout = setTimeout(() => {
            this.#retryTimeout = undefined;
            this.transition({
              type: TransitionType.Retry,
            });
          }, retryIn * 1e3) as never;

          // Does nothing unless this is a guest session
          this.#probeGuestSession();
        }
        break;
    }
  }

  /**
   * Ask the server whether a guest session that lost its socket still
   * exists. A guest pass can end (expired, removed, guests turned off) with
   * nothing but a plain socket close, and the retry loop would then go on
   * for good. Guests only: any other session makes no request here.
   *
   * Runs once each time the client lands in Disconnected. It is the same
   * request as `#dropSessionIfRevoked`, asked with the stored session's own
   * token. One 401 is not proof: a server restart or a database blip can
   * answer 401 once, and ending the pass cannot be undone. The session is
   * treated as gone (the InvalidSession failure) only on a second 401 in a
   * row: this stay in Disconnected and the one right before it, for the same
   * client and stored session. Any other outcome (no answer, a 5xx, a 200)
   * clears the count and the retry carries on, and so do a successful
   * connect and a new client. An answer that comes back after the client
   * left Disconnected is dropped; the next disconnect asks again.
   */
  #probeGuestSession() {
    if (!this.isGuestSession()) return;

    const client = this.client;
    const { baseURL, headers } = client.api.config;
    const session = this.#controller.state.auth.getSession();
    if (
      session === undefined ||
      (headers as Record<string, string> | undefined)?.["X-Session-Token"] !==
        session.token
    ) {
      return;
    }

    const sessionId = session._id;
    // Which stay in Disconnected this probe belongs to
    const entry = this.#connectionFailures;

    fetch(`${baseURL}/onboard/hello`, { headers })
      .then(
        (response) => response.status,
        // Swallowed on purpose: a probe that could not be made says nothing
        // about the session, and the reconnect loop already shows the outage.
        () => undefined,
      )
      .then((status) => {
        // A late answer: the client, the stored session or the stay in
        // Disconnected it was asked for is no longer the current one.
        if (
          this.client !== client ||
          this.state() !== State.Disconnected ||
          this.#connectionFailures !== entry ||
          this.#controller.state.auth.getSession()?._id !== sessionId
        ) {
          return;
        }

        if (!probeConfirmsRevoked(status)) {
          this.#guestProbeStrike = undefined;
          return;
        }

        const strike = this.#guestProbeStrike;
        if (
          strike !== undefined &&
          strike.client === client &&
          strike.sessionId === sessionId &&
          strike.entry === entry - 1
        ) {
          // The second 401 in a row
          this.#guestProbeStrike = undefined;
          this.transition({
            type: TransitionType.PermanentFailure,
            error: "InvalidSession",
          });
        } else {
          // The first 401: remember it and let the retry carry on
          this.#guestProbeStrike = { client, sessionId, entry };
        }
      })
      .catch(console.error);
  }

  /**
   * Drop the stored session if the server confirms it is gone.
   *
   * Called when the user dismisses an InvalidSession error. The server also
   * answers InvalidSession when its database lookup fails, so the notice
   * alone is not proof the session was revoked. Ask again with a REST call
   * behind the session guard, and drop the session only on a 401 for the
   * same stored session (a new login in the meantime has a new id). Any other
   * outcome, a network failure or a 5xx included, keeps it. Servers that
   * still answer 401 for a failed database lookup make this a narrower
   * window, not a full fix.
   *
   * Plain fetch with the old client's credentials, because the API client
   * throws only the response body, and the guard's 401 body carries no error
   * type. It only asks with the stored session's own token: without one the
   * guard answers 401 for the missing header, which says nothing about the
   * session. Not awaited, and every failure is handled here.
   */
  #dropSessionIfRevoked() {
    const { baseURL, headers } = this.client.api.config;
    const session = this.#controller.state.auth.getSession();
    if (
      session === undefined ||
      (headers as Record<string, string> | undefined)?.["X-Session-Token"] !==
        session.token
    ) {
      return;
    }

    const sessionId = session._id;

    fetch(`${baseURL}/onboard/hello`, { headers })
      .then(
        (response) => response.status,
        () => undefined,
      )
      .then((status) => {
        if (
          probeConfirmsRevoked(status) &&
          this.#controller.state.auth.getSession()?._id === sessionId
        ) {
          this.#controller.state.auth.removeSession();
        }
      })
      .catch(console.error);
  }

  /**
   * Run a callback when the user signs out, before the client is torn down.
   *
   * `TransitionType.Logout` replaces the stoat client, but anything that
   * lives OUTSIDE this controller never heard about it — above all the voice
   * call: the LiveKit room survived a sign-out and kept the user in the call,
   * floating card and all, on top of the login page, under a session the
   * server had just revoked. Hooks fire for every transition that ends the
   * session (`transitionEndsSession`: a Logout, an `InvalidSession` failure,
   * or dismissing the error screen), whether or not the current state has an
   * arm for it (a state without a call has nothing to tear down, and the
   * callers are idempotent). `DisposeOnly`
   * deliberately does NOT fire these: it runs on every route change and HMR
   * update, and a hook there would hang up the call on navigation.
   *
   * @param hook Callback
   * @returns The unsubscribe
   */
  onSignOut(hook: () => void): () => void {
    return this.#signOutHooks.add(hook);
  }

  transition(transition: Transition) {
    console.debug("Received transition", transition.type);

    if (transition.type === TransitionType.DisposeOnly) {
      this.dispose();
      return;
    }

    // The server ended this session. For a guest that raises the "guest
    // pass ended" notice. Read before the state machine moves, while the
    // client and the stored session are still in place. A sign-out by the
    // user is a Logout transition and never sets it.
    if (
      transition.type === TransitionType.PermanentFailure &&
      transitionEndsSession({
        kind: "permanent-failure",
        error: transition.error,
      })
    ) {
      const wasGuest = this.isGuestSession();
      if (wasGuest) this.#setGuestEnded(true);
    }

    if (
      transitionEndsSession(
        transition.type === TransitionType.Logout
          ? { kind: "logout" }
          : transition.type === TransitionType.PermanentFailure
            ? { kind: "permanent-failure", error: transition.error }
            : transition.type === TransitionType.Dismiss
              ? {
                  kind: "dismiss",
                  fromErrorState: this.state() === State.Error,
                }
              : { kind: "other" },
      )
    ) {
      // Fire BEFORE the state machine moves: the old client is still alive,
      // so a teardown that wants the API one last time still has it (after a
      // revocation every call fails, so hooks must not depend on one). A
      // revoked session is covered too (see transitionEndsSession): it used
      // to leave the call running.
      this.#signOutHooks.run((_hook, error) => {
        // One failing teardown must not keep the user signed in.
        console.error("Sign-out hook failed", error);
      });
    }

    const currentState = this.state();
    switch (currentState) {
      case State.Ready:
        if (
          transition.type === TransitionType.LoginUncached ||
          transition.type === TransitionType.LoginCached
        ) {
          // Encrypted-only chats: the latch follows the stored session's
          // account, bound before this client can send anything.
          bindLatchAccount(transition.session.userId);
        }

        if (transition.type === TransitionType.LoginUncached) {
          this.client.useExistingSession({
            ...transition.session,
            user_id: transition.session.userId,
          });

          this.#enter(State.LoggingIn);
        } else if (transition.type === TransitionType.LoginCached) {
          this.client.useExistingSession({
            ...transition.session,
            user_id: transition.session.userId,
          });

          this.#enter(State.Connecting);
        }
        break;
      case State.LoggingIn: {
        // A socket that failed right after a successful login used to land in
        // State.Error, which /login/auth did not render, so the user was sent
        // back to the login form with no message (reported 2026-10-18). The
        // session is valid by then, so a temporary failure now goes to
        // Disconnected and retries with backoff, as a cached login does. The
        // mapping lives in loggingInTransition.ts, where it is tested.
        const event: LoggingInEvent =
          transition.type === TransitionType.SocketConnected
            ? "socket-connected"
            : transition.type === TransitionType.NoUser
              ? "no-user"
              : transition.type === TransitionType.PermanentFailure
                ? "permanent-failure"
                : transition.type === TransitionType.TemporaryFailure
                  ? "temporary-failure"
                  : "other";

        const target = loggingInTarget(event);
        switch (target) {
          case "connected":
            this.#enter(State.Connected);
            break;
          case "onboarding":
            this.#enter(State.Onboarding);
            break;
          case "error":
            if (transition.type === TransitionType.PermanentFailure) {
              this.#permanentError = transition.error;
            }
            this.#enter(State.Error);
            break;
          case "disconnected":
            this.#enter(State.Disconnected);
            break;
          case undefined:
            // Not handled here; the log below reports it.
            break;
          default: {
            const exhaustive: never = target;
            return exhaustive;
          }
        }
        break;
      }
      case State.Onboarding:
        if (transition.type === TransitionType.UserCreated) {
          this.#enter(State.Connecting);
        } else if (transition.type === TransitionType.Cancel) {
          this.#enter(State.Dispose);
        }
        break;
      case State.Error:
        // Logout too: deleting or disabling your own account signs out every
        // session, so the server's Logout event can land us here just before
        // the client's own logout() arrives. It must still finish the sign-out
        // instead of leaving the user on the error screen.
        if (
          transition.type === TransitionType.Dismiss ||
          transition.type === TransitionType.Logout
        ) {
          // Started before Dispose, while this.client is still the old,
          // signed-in client.
          if (
            transition.type === TransitionType.Dismiss &&
            dismissMayDropSession(this.#permanentError)
          ) {
            this.#dropSessionIfRevoked();
          }

          this.#enter(State.Dispose);
        }
        break;
      case State.Dispose:
        if (transition.type === TransitionType.Ready) {
          this.#enter(State.Ready);
        }
        break;
      case State.Connecting:
        switch (transition.type) {
          case TransitionType.SocketConnected:
            this.#enter(State.Connected);
            break;
          case TransitionType.TemporaryFailure:
            this.#enter(State.Disconnected);
            break;
          case TransitionType.PermanentFailure:
            this.#permanentError = transition.error;
            this.#enter(State.Error);
            break;
          case TransitionType.Logout:
            this.#enter(State.Dispose);
            break;
        }
        break;
      case State.Connected:
        switch (transition.type) {
          case TransitionType.TemporaryFailure:
            this.#enter(State.Disconnected);
            break;
          // A server `Logout` event (see onEvent) arrives while connected.
          case TransitionType.PermanentFailure:
            this.#permanentError = transition.error;
            this.#enter(State.Error);
            break;
          case TransitionType.Logout:
            this.#enter(State.Dispose);
            break;
        }
        break;
      case State.Disconnected:
        switch (transition.type) {
          case TransitionType.TemporaryFailure:
            // Already disconnected; repeated failure notifications are harmless.
            break;
          // Any permanent failure that arrives while disconnected: the
          // guest probe (see #probeGuestSession), or one from the socket.
          case TransitionType.PermanentFailure:
            this.#permanentError = transition.error;
            this.#enter(State.Error);
            break;
          case TransitionType.DeviceOffline:
            this.#enter(State.Offline);
            break;
          case TransitionType.Retry:
            this.#enter(State.Reconnecting);
            break;
          case TransitionType.Logout:
            this.#enter(State.Dispose);
            break;
        }
        break;
      case State.Reconnecting:
        switch (transition.type) {
          case TransitionType.SocketConnected:
            this.#enter(State.Connected);
            break;
          case TransitionType.TemporaryFailure:
            this.#enter(State.Disconnected);
            break;
          case TransitionType.PermanentFailure:
            this.#permanentError = transition.error;
            this.#enter(State.Error);
            break;
          case TransitionType.Logout:
            this.#enter(State.Dispose);
            break;
        }
        break;
      case State.Offline:
        switch (transition.type) {
          case TransitionType.DeviceOnline:
            this.#enter(State.Reconnecting);
            break;
          case TransitionType.Retry:
            this.#enter(State.Reconnecting);
            break;
          case TransitionType.Logout:
            this.#enter(State.Dispose);
            break;
        }
        break;
    }

    if (currentState === this.state()) {
      console.error(
        "An unhandled transition occurred!",
        transition,
        "was received on",
        currentState,
      );
    }
  }

  /**
   * Bonfire sends `Logout` down a live connection when that connection's
   * session is deleted: revoked from another device, "log out everywhere",
   * or a bot's token reset. Nothing used to handle it, so the revocation only
   * surfaced after the socket closed and the first reconnect was refused, and
   * a call kept running until then. Treat it as the InvalidSession it is.
   */
  private onEvent(event: ProtocolV1["server"]) {
    if (event.type === "Logout") {
      this.transition({
        type: TransitionType.PermanentFailure,
        error: "InvalidSession",
      });
    }
  }

  /**
   * The client emits `error` for a socket error, for an `Error` frame from
   * the server, and for an event handler that rejected. With no listener the
   * emitter throws "Unhandled 'error' event". For an `Error` frame that throw
   * also skipped the disconnect() after the emit, so a server that did not
   * close the socket left the client connecting for good.
   *
   * Socket and server errors need no transition here: the events client
   * records them as `lastError`, and onState maps the close that follows.
   * Anything else is a rejected event handler, re-raised so it stays an
   * uncaught exception, as it was before this listener existed.
   */
  private onError(error: unknown) {
    switch (classifyClientError(error)) {
      case "socket":
      case "server":
        console.warn("[lifecycle] socket error", error);
        break;
      case "other":
        setTimeout(() => {
          throw error;
        }, 0);
        break;
    }
  }

  private onReady() {
    this.transition({
      type: TransitionType.SocketConnected,
    });
  }

  private onPolicyChanges(
    changes: ProtocolV1["types"]["policyChange"][],
    ack: () => Promise<void>,
  ) {
    this.#policyAttentionRequired([
      changes,
      () => ack().then(() => this.#policyAttentionRequired(undefined)),
    ]);
  }

  private onState(state: ConnectionState) {
    switch (state) {
      case ConnectionState.Disconnected:
        // A server Logout event already moved us to Error, and the socket
        // closing behind it is expected, not a failure to report.
        if (this.state() === State.Error) break;

        if (this.client.events.lastError) {
          if (this.client.events.lastError.type === "revolt") {
            // if (this.client.events.lastError.data.type == 'InvalidSession') {

            this.transition({
              type: TransitionType.PermanentFailure,
              error: this.client.events.lastError.data.type,
            });

            break;
          }
        }

        this.transition({
          type: TransitionType.TemporaryFailure,
        });

        break;
    }
  }

  /**
   * Get the permanent error
   */
  get permanentError() {
    return this.#permanentError!;
  }
}

/**
 * Attempts the server allows on one MFA login ticket. It deletes the ticket
 * once they are used up. Mirrors `MFA_TICKET_MAX_ATTEMPTS` in the backend's
 * `mfa_tickets/model.rs`.
 */
const MFA_TICKET_MAX_ATTEMPTS = 3;

/**
 * Read the `type` of an error thrown by the API client. On a non-2xx status
 * it throws the raw response body, a JSON string.
 * @param error Thrown value
 * @returns Error type, if there is one
 */
function apiErrorType(error: unknown): string | undefined {
  let value = error;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  const type = (value as { type?: unknown } | null | undefined)?.type;
  return typeof type === "string" ? type : undefined;
}

/**
 * Friendly name for a new session on this device, sent with every kind of
 * login
 */
export function sessionFriendlyName(): string {
  const browser = detect();

  // Generate a friendly name for this browser
  let friendly_name;
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios") {
    // The iOS app is a native shell, not a browser. Peers see this name in
    // their device lists and in new-device notes on encrypted
    // conversations, so it must not read as a web session.
    friendly_name = "Sloga for iOS";
  } else if (browser) {
    let { name, os } = browser as { name: string; os: string };
    if (name === "ios") {
      name = "safari";
    } else if (name === "fxios") {
      name = "firefox";
    } else if (name === "crios") {
      name = "chrome";
    } else if (os === "Mac OS" && navigator.maxTouchPoints > 0) {
      os = "iPadOS";
    }

    friendly_name = `Sloga for Web (${name} on ${os})`;
  } else {
    friendly_name = "Sloga for Web (Unknown Device)";
  }

  return friendly_name;
}

/**
 * Thrown by `completeLogin` when this page cannot take a new session: one is
 * already in use, or another login is under way. The new session was not
 * stored.
 */
export class SessionInUseError extends Error {
  constructor() {
    super("This page already has a session in use");
    this.name = SESSION_IN_USE;
  }
}

/**
 * Thrown by `passkeyLogin` when the client held a session that an earlier
 * attempt kept and never stored, and dropped it. Nobody is signed in: the
 * page shows a plain failure, and the next attempt starts clean.
 */
export class KeptSessionDroppedError extends Error {
  constructor() {
    super("A session that was kept and never stored was dropped");
    this.name = KEPT_SESSION_DROPPED;
  }
}

/**
 * Controls lifecycle of clients
 */
export default class ClientController {
  /**
   * API Client
   */
  readonly api: API.API;

  /**
   * Lifecycle
   */
  readonly lifecycle: Lifecycle;

  /**
   * Reference to application state
   */
  readonly state: ApplicationState;

  /**
   * A memo to prevent isLoggedIn from bouncing when reconnecting
   */
  private isLoggedInState: Accessor<boolean>;

  /**
   * Construct new client controller
   */
  constructor(state: ApplicationState) {
    this.state = state;
    this.api = new API.API({
      baseURL: CONFIGURATION.DEFAULT_API_URL,
    });

    this.lifecycle = new Lifecycle(this);

    this.login = this.login.bind(this);
    this.passkeyLogin = this.passkeyLogin.bind(this);
    this.completeOauth = this.completeOauth.bind(this);
    this.completeLogin = this.completeLogin.bind(this);
    this.logout = this.logout.bind(this);
    this.selectUsername = this.selectUsername.bind(this);
    this.isLoggedIn = this.isLoggedIn.bind(this);
    this.isError = this.isError.bind(this);

    this.isLoggedInState = createMemo(() =>
      [
        State.Connecting,
        State.Connected,
        State.Disconnected,
        State.Offline,
        State.Reconnecting,
      ].includes(this.lifecycle.state()),
    );

    // The voice overlay window must never open a WebSocket. `MountContext`
    // already short-circuits before any ClientContext is constructed, so in
    // practice this constructor is not even reached there — this is
    // defence in depth, so that a future refactor of the provider stack
    // cannot silently hand the overlay a second live client.
    //
    // Note the asymmetry with the friends popout, which is deliberate: the
    // popout IS a second full client and keeps its cached login. Only the
    // overlay is gated here.
    const session = IS_OVERLAY_WINDOW ? undefined : state.auth.getSession();
    if (session) {
      this.lifecycle.transition({
        type: TransitionType.LoginCached,
        session,
      });
    }
  }

  getCurrentClient() {
    return this.lifecycle.client;
  }

  isLoggedIn() {
    return this.isLoggedInState();
  }

  isError() {
    return this.lifecycle.state() === State.Error;
  }

  /**
   * Login given a set of credentials
   * @param credentials Credentials
   * @param options `mfaPrompt: false` throws `{ type: "MfaRequired" }`
   *   instead of opening the MFA dialog, for a sign-in the person did not
   *   start by hand (the wait on a new account's email confirmation)
   */
  async login(
    credentials: API.DataLogin,
    modals: ModalControllerExtended,
    options?: { mfaPrompt?: boolean },
  ) {
    const friendly_name = sessionFriendlyName();

    // Try to login with given credentials
    const session = await this.api.post("/auth/session/login", {
      ...credentials,
      friendly_name,
    });

    await this.completeLoginResponse(
      session,
      modals,
      friendly_name,
      options?.mfaPrompt ?? true,
    );
  }

  /**
   * Login with a passkey: ask the server for a challenge, run the prompt,
   * send the result, then enter the app as a password login does. There is
   * never an MFA step after a passkey.
   *
   * Rejects with whatever `ceremony` rejects with, or with the API error.
   * Nothing here is logged: the options and the credential stay out of the
   * console.
   * @param ceremony Runs the passkey prompt for the server's options and
   * resolves with the credential to send back
   */
  async passkeyLogin(
    ceremony: (options: Record<string, unknown>) => Promise<unknown>,
    modals: ModalControllerExtended,
  ) {
    const friendly_name = sessionFriendlyName();

    const client = this.lifecycle.client;
    const challenge = await client.passkeyLoginStart();
    const credential = await ceremony(challenge.options);

    // Another login finished while the prompt was open: its session stands,
    // and no second one is asked for
    if (this.lifecycle.state() !== State.Ready) return;

    let session;
    try {
      session = await client.passkeyLoginFinish(
        challenge.challenge_id,
        credential as Record<string, unknown>,
        friendly_name,
      );
    } catch (error) {
      // The SDK client never replaces a session it holds: it throws instead.
      // What that means here is decided in passkeySignup.ts, where it is
      // tested.
      const refusal = passkeyFinishRefusal(
        error,
        this.lifecycle.state() === State.Ready,
      );
      switch (refusal) {
        case "rethrow":
          throw error;
        // A login that finished during the request above: its session stands
        case "stands":
          return;
        // No login is under way, yet the client holds a session: one that an
        // earlier attempt kept and never stored (see `storeKept`). Never
        // quiet: drop it and report a failure, and the next attempt starts
        // clean. Not "already signed in": nobody is.
        case "drop":
          this.dropKeptSession();
          throw new KeptSessionDroppedError();
        default: {
          const exhaustive: never = refusal;
          throw exhaustive;
        }
      }
    }

    // The same, for a login that got in between the reply and here. A
    // disabled account is still reported.
    if (
      session.result !== "Disabled" &&
      this.lifecycle.state() !== State.Ready
    ) {
      return;
    }

    await this.storeKept(session, () =>
      this.completeLoginResponse(session, modals, friendly_name),
    );
  }

  /**
   * Run the step that stores a session the SDK client already keeps: the
   * last request of a passkey flow keeps its session the moment the server
   * answers. If the step throws while the lifecycle is still `Ready`,
   * nothing owns the token the client holds, and the client would refuse
   * every later passkey attempt on this page until a reload. So the client
   * is replaced, and the error is thrown on as it is.
   * @param session Reply the client kept
   * @param store The step
   * @returns What the step returns
   */
  private async storeKept<T>(
    session: API.ResponseLogin,
    store: () => Promise<T>,
  ): Promise<T> {
    try {
      return await store();
    } catch (error) {
      // Only a session reply was kept, and only `Ready` has no owner for it
      if (
        session.result === "Success" &&
        this.lifecycle.state() === State.Ready
      ) {
        this.dropKeptSession();
      }

      throw error;
    }
  }

  /**
   * Replace a client that holds a session no lifecycle state owns. Only for
   * `Ready`, where no login is under way. The session stays on the server,
   * unused, like any session of a device that never came back.
   *
   * The encrypted-only latch needs no unbinding: `Ready` never has an
   * account bound. It is bound only on the way out of `Ready` (a login
   * transition, which leaves the state in the same call) and unbound in
   * `Dispose`, before `Ready` is entered again.
   */
  private dropKeptSession() {
    if (this.lifecycle.state() !== State.Ready) return;

    this.dispose();
  }

  /**
   * Complete an OAuth login using the one-time handoff code from the
   * OAuth redirect (e.g. /login/oauth?code=...)
   * @param code One-time handoff code
   */
  async completeOauth(code: string, modals: ModalControllerExtended) {
    // Plain fetch: stoat-api drops the body for routes missing from its
    // generated OpenAPI schema (they arrive as `{}` and Rocket 422s)
    const response = await fetch(
      `${CONFIGURATION.DEFAULT_API_URL}/auth/oauth/google/complete`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
    );

    if (!response.ok) {
      throw new Error(`OAuth completion failed (${response.status})`);
    }

    const session = (await response.json()) as API.ResponseLogin;
    await this.completeLoginResponse(session, modals);
  }

  /**
   * Enter the app with a login response that was made outside the login
   * form: the end of a passkey sign-up or of a lost-passkey recovery. Does
   * with it what `login` does with the server's answer, and keeps the device
   * signed in, as the login form does unless its box is unticked.
   *
   * The caller has no login form to fall back on, so a response that is not
   * stored is an error here, never a silent return.
   * @param session Login response
   * @param friendly_name Session name the response was asked for with
   * @param opts `guest: true` marks the stored session as a guest session
   * @throws {SessionInUseError} When this page cannot take a new session
   */
  async completeLogin(
    session: API.ResponseLogin,
    modals: ModalControllerExtended,
    friendly_name?: string,
    opts?: { guest?: boolean },
  ) {
    // Before anything is written. A disabled account is still reported.
    if (
      session.result !== "Disabled" &&
      this.lifecycle.state() !== State.Ready
    ) {
      throw new SessionInUseError();
    }

    // The SDK client kept this session when the server answered
    const stored = await this.storeKept(session, async () => {
      this.state.auth.setRemember(true);
      return this.completeLoginResponse(
        session,
        modals,
        friendly_name,
        true,
        opts?.guest === true,
      );
    });

    if (!stored) {
      throw new SessionInUseError();
    }
  }

  /**
   * Handle a login response: walk the MFA flow if required, then store
   * the session and transition into the logged-in lifecycle.
   * @returns Whether the session was stored; false when another login got
   * there first
   */
  private async completeLoginResponse(
    session: API.ResponseLogin,
    modals: ModalControllerExtended,
    friendly_name?: string,
    mfaPrompt = true,
    guest = false,
  ): Promise<boolean> {
    // Prompt for MFA verification if necessary
    if (session.result === "MFA") {
      if (!mfaPrompt) {
        throw { type: "MfaRequired" };
      }

      const { allowed_methods } = session;
      // Every response sent counts against the ticket on the server, whatever
      // the outcome
      let attempts = 0;
      while (session.result === "MFA") {
        const mfa_response: API.MFAResponse | undefined = await new Promise(
          (callback) =>
            modals.openModal({
              type: "mfa_flow",
              state: "unknown",
              available_methods: allowed_methods,
              callback,
            }),
        );

        if (typeof mfa_response === "undefined") {
          break;
        }

        attempts++;
        try {
          session = await this.api.post("/auth/session/login", {
            mfa_response,
            mfa_ticket: session.ticket,
            friendly_name,
          });
        } catch (err) {
          console.error("Failed login:", err);

          // Every code is refused until the lock expires. Rethrow the raw
          // body, as the password step does, so the form shows the
          // `LockedOut` message.
          if (apiErrorType(err) === "LockedOut") {
            throw err;
          }

          // A wrong code is also `InvalidToken`, so the type cannot tell a
          // dead ticket apart; count the attempts instead. The server deletes
          // the ticket after its last failed attempt, and the user has to
          // sign in again ("Please log in again.").
          if (attempts >= MFA_TICKET_MAX_ATTEMPTS) {
            throw { type: "InvalidSession" };
          }
        }
      }

      if (session.result === "MFA") {
        throw "Cancelled";
      }
    }

    if (session.result === "Disabled") {
      // Surface as a form error; the login form renders a live
      // countdown when the suspension is timed (suspended_until set)
      throw {
        type: "AccountDisabled",
        suspended_until: (session as { suspended_until?: string })
          .suspended_until,
      };
    }

    // Only `Ready` takes a new login (see `transition`). In any other state
    // another login got there first, while this one waited on the server or
    // on its MFA step: that session stands and this one is not stored over
    // it.
    if (this.lifecycle.state() !== State.Ready) return false;

    const createdSession = {
      _id: session._id,
      token: session.token,
      userId: session.user_id,
      valid: false,
      // Only a guest join sets this
      ...(guest ? { guest: true } : {}),
    };

    // A new sign-in makes an old "guest pass ended" notice stale
    this.lifecycle.dismissGuestEnded();

    this.state.auth.setSession(createdSession);
    this.lifecycle.transition({
      type: TransitionType.LoginUncached,
      session: createdSession,
    });

    return true;
  }

  async selectUsername(
    username: string,
    extras?: { referral_code?: string; invite_code?: string },
  ) {
    // The server rejects an empty code, so a blank one is left out
    const data: API.DataOnboard & NonNullable<typeof extras> = { username };
    if (extras?.referral_code) data.referral_code = extras.referral_code;
    if (extras?.invite_code) data.invite_code = extras.invite_code;

    await this.lifecycle.client.api.post("/onboard/complete", data);

    this.state.layout.setReferralCode(undefined);

    this.lifecycle.transition({
      type: TransitionType.UserCreated,
    });
  }

  logout() {
    this.state.settings.resetNotificationsState();
    // Tell the server to drop this session's push subscription, not only the
    // device. It used to skip that on sign-out (`loggingOut = true`), on the
    // assumption that the session was deleted with it; but sign-out never
    // deletes the session, so the server kept the subscription and a phone
    // went on receiving notifications after "Sign out".
    //
    // 🔴 Do NOT "fix" that by revoking the session here. Deleting a session
    // also deletes the E2EE device bound to it (sessions/model.rs ->
    // revoke_devices_for_session), and the E2EE layer relies on a local
    // sign-out keeping that device so the next sign-in re-attaches it.
    // Revoking on sign-out needs an E2EE design decision first.
    killServiceWorkerSubscription(this.getCurrentClient(), false).catch(
      console.error,
    );
    this.state.auth.removeSession();
    this.lifecycle.transition({
      type: TransitionType.Logout,
    });
  }

  dispose() {
    this.lifecycle.transition({
      type: TransitionType.DisposeOnly,
    });
  }
}
