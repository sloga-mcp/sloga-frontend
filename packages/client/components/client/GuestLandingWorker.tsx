import { createEffect, untrack } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";

import { useModals } from "@revolt/modal";
import { useLocation, useNavigate } from "@revolt/routing";
import { useVoice } from "@revolt/rtc";
import { useSnackbar } from "@revolt/ui/components/design/Snackbar";

import { useClient, useClientLifecycle } from ".";
import {
  type GuestLanding,
  type GuestLandingDecision,
  decideGuestLanding,
  peekPendingGuestLanding,
  takePendingGuestLanding,
} from "./guestLanding";
import { guestLandingStep } from "./guestLandingWorkerLogic";

/**
 * Opens the page a new guest was promised by the join form, and joins the
 * server's guest call when there is one.
 *
 * The join form leaves a landing behind (`setPendingGuestLanding`) and signs
 * the guest in. This worker looks at it without taking it while it waits,
 * and takes it once, right before it acts or throws it away, so one landing
 * is acted on at most once. It acts only for a guest session whose own
 * server is the one the landing names. Any other session takes the landing
 * and drops it. The rule is in `guestLandingStep`.
 *
 * It waits with an effect and no timer: the effect runs again when the
 * session changes and when the server reaches the client's cache.
 *
 * Mounted once in `src/Interface.tsx`. It needs the snackbar, the modals and
 * the `Voice` store, which all wrap that component.
 */
export function GuestLandingWorker(): null {
  const { t } = useLingui();
  const client = useClient();
  const { isLoggedIn, lifecycle } = useClientLifecycle();
  const { showError } = useModals();
  const snackbar = useSnackbar();
  const voice = useVoice();
  const navigate = useNavigate();
  const location = useLocation();

  /**
   * Whether an earlier run saw a signed-in guest session for the landing
   * that is pending now. With it set, signing out ends the wait.
   */
  let seenGuest = false;

  /**
   * The one line shown when the landing could not be opened as asked.
   * @param notice Notice from `decideGuestLanding`
   * @returns Message
   */
  function noticeCopy(
    notice: NonNullable<GuestLandingDecision["notice"]>,
  ): string {
    switch (notice) {
      case "no_voice":
        return t`There's no call to join right now.`;
      case "channel_missing":
        return t`Welcome! Pick a channel to get started.`;
      default: {
        const exhaustive: never = notice;
        return exhaustive;
      }
    }
  }

  /**
   * Joins the guest call. A false answer gets nothing more from here:
   * `connect` has either shown its own error with the reason (a refused
   * join), or the join was replaced by a newer one or a hang-up. A throw
   * goes to the error dialog.
   * @param channel Voice channel to join
   */
  function joinCall(channel: Channel) {
    voice.connect(channel).catch(showError);
  }

  /**
   * Opens a landing that has just been taken.
   * @param landing Landing, already taken from the hand-off
   */
  function open(landing: GuestLanding) {
    const current = client();

    const decision = decideGuestLanding(landing, {
      server: (id) => current.servers.has(id),
      channel: (id) => current.channels.get(id)?.serverId === landing.server,
      // A direct message also reads as voice capable, so the server check
      // is what makes this a voice channel of the guest's server.
      voiceChannel: (id) => {
        const channel = current.channels.get(id);
        return (
          !!channel && channel.isVoice && channel.serverId === landing.server
        );
      },
    });

    // The join form already sent the guest to the likely page. Only move
    // when the answer differs, and keep the page that was wrong out of the
    // back stack.
    if (location.pathname !== decision.path) {
      navigate(decision.path, { replace: true });
    }

    if (decision.notice) {
      snackbar.show({ message: noticeCopy(decision.notice) });
    }

    if (decision.voiceChannelId) {
      const channel = current.channels.get(decision.voiceChannelId);
      if (channel) joinCall(channel);
    }
  }

  createEffect(() => {
    // Read the session first, landing or not, so this runs again when a
    // login brings one.
    const signedIn = isLoggedIn();
    const guestSession = lifecycle.isGuestSession();
    const loaded = lifecycle.loadedOnce();

    const pending = peekPendingGuestLanding();
    const current = client();
    const user = current?.user;

    const step = guestLandingStep({
      landingServer: pending?.server,
      signedIn,
      guestSession,
      userLoaded: loaded && !!user,
      guestServerId: user?.guestServerId,
      // The server list is reactive, so this is what the wait hangs on
      serverKnown: !!pending && !!current?.servers.has(pending.server),
      seenGuest,
    });

    switch (step) {
      case "idle":
        seenGuest = false;
        return;
      case "wait":
        if (signedIn && guestSession) seenGuest = true;
        return;
      case "discard":
        seenGuest = false;
        takePendingGuestLanding();
        return;
      case "act": {
        seenGuest = false;
        const landing = takePendingGuestLanding();
        // Nothing here should be followed: this effect is done with the
        // landing once it is taken.
        if (landing) untrack(() => open(landing));
        return;
      }
      default: {
        const exhaustive: never = step;
        return exhaustive;
      }
    }
  });

  return null;
}
