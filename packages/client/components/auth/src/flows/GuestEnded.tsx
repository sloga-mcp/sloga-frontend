import { Match, Switch } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { useClientLifecycle } from "@revolt/client";
import { State, TransitionType } from "@revolt/client/Controller";
import { useNavigate } from "@revolt/routing";
import { Button, Text } from "@revolt/ui";

/**
 * Centered column. Sized to sit inside the login card and to fill the app
 * shell when it stands in for the page there.
 */
const Base = styled("div", {
  base: {
    flexGrow: 1,
    minHeight: 0,
    width: "100%",
    maxWidth: "360px",
    marginInline: "auto",
    padding: "var(--gap-lg)",
    boxSizing: "border-box",

    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    justifyContent: "center",
    gap: "var(--gap-lg)",

    textAlign: "center",
    color: "var(--md-sys-color-on-surface)",
  },
});

/**
 * Stacked buttons
 */
const Actions = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-md)",
  },
});

/**
 * Shown when a guest session is over: the pass ended, or the server the
 * guest joined is gone. Rendered on the login page and inside the app shell,
 * so it only uses what both have: the client lifecycle and the router.
 *
 * Nothing here navigates on its own. Each button hides the notice, drops the
 * guest session, and only then opens the page it names.
 */
export function GuestEnded(props: { reason?: "ended" | "server_gone" }) {
  const { lifecycle, logout } = useClientLifecycle();
  const navigate = useNavigate();

  /**
   * Drop the guest session the way the current lifecycle state already
   * does it elsewhere, so no dead session stays behind.
   */
  function dropSession() {
    const current = lifecycle.state();
    switch (current) {
      // The server ended the session. Same as the "OK" button on the
      // "You were logged out!" notice: the client is disposed, and the
      // stored session is removed once the server confirms it is gone.
      case State.Error:
        lifecycle.transition({ type: TransitionType.Dismiss });
        break;
      // Still signed in (the guest's server is gone): a normal sign-out.
      case State.Connecting:
      case State.Connected:
      case State.Disconnected:
      case State.Reconnecting:
      case State.Offline:
        logout();
        break;
      // Not expected for a guest. Same as "Cancel" on the username step.
      case State.Onboarding:
        lifecycle.transition({ type: TransitionType.Cancel });
        break;
      // Nobody is signed in, or a new sign-in is under way and owns the
      // session. Nothing to drop.
      case State.Ready:
      case State.Dispose:
      case State.LoggingIn:
        break;
      default: {
        const exhaustive: never = current;
        return exhaustive;
      }
    }
  }

  /**
   * Leave the notice for a login page
   * @param path Where to go
   */
  function leave(path: "/login/create" | "/login/auth") {
    lifecycle.dismissGuestEnded();
    dropSession();
    navigate(path);
  }

  return (
    <Base>
      <Switch
        fallback={
          <>
            <Text class="title" size="large">
              <Trans>Your guest pass ended</Trans>
            </Text>
            <Text class="body">
              <Trans>
                Guest passes are temporary. Create an account to come back and
                keep your place.
              </Trans>
            </Text>
          </>
        }
      >
        <Match when={props.reason === "server_gone"}>
          <Text class="title" size="large">
            <Trans>This server is no longer available</Trans>
          </Text>
          <Text class="body">
            <Trans>
              The server you joined as a guest is gone or no longer takes
              guests.
            </Trans>
          </Text>
        </Match>
      </Switch>

      <Actions>
        <Button onPress={() => leave("/login/create")}>
          <Trans>Create account</Trans>
        </Button>
        <Button variant="tonal" onPress={() => leave("/login/auth")}>
          <Trans>Log in</Trans>
        </Button>
      </Actions>
    </Base>
  );
}
