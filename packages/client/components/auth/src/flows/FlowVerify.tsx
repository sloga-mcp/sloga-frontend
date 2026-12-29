import { Match, Show, Switch, createSignal } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";

import { useApi, useClientLifecycle } from "@revolt/client";
import { isNativeShell } from "@revolt/common";
import { useModals } from "@revolt/modal";
import { useNavigate, useParams } from "@revolt/routing";
import { Button, CircularProgress, Text } from "@revolt/ui";

import { FlowTitle } from "./Flow";

type State =
  | {
      state: "idle";
    }
  | {
      state: "verifying";
    }
  | {
      state: "error";
      error: unknown;
    }
  | {
      state: "success";
      mfa_ticket?: string;
    };

/**
 * Flow for confirming email
 *
 * Nothing is sent when the page loads, so an email link scanner that opens
 * the link cannot confirm the address. Only pressing the button does.
 */
export default function FlowVerify() {
  const api = useApi();
  const params = useParams();
  const modals = useModals();
  const navigate = useNavigate();
  const { login } = useClientLifecycle();

  const [state, setState] = createSignal<State>({
    state: "idle",
  });

  /**
   * Confirm the email (once; repeat presses are ignored)
   */
  async function verify() {
    if (state().state !== "idle") return;
    setState({ state: "verifying" });

    try {
      if (import.meta.env.DEV) {
        if (confirm("Mock verification?")) {
          if (confirm("Successful verification?")) {
            setState({ state: "success", mfa_ticket: "token" });
          } else {
            setState({ state: "error", error: "InvalidToken" });
          }

          return;
        }
      }

      // An email change answers with a bare `null` (no ticket), and the
      // change is already saved by then
      const data = (await api.post(`/auth/account/verify/${params.token}`)) as {
        ticket?: { token: string };
      } | null;

      setState({ state: "success", mfa_ticket: data?.ticket?.token });
    } catch (err) {
      setState({ state: "error", error: err });
    }
  }

  /**
   * MFA ticket returned by a signup verification, if any
   */
  const mfaTicket = () => {
    const v = state();
    return v.state === "success" ? v.mfa_ticket : undefined;
  };

  /**
   * Use MFA ticket to login
   */
  async function performLogin() {
    const ticket = mfaTicket();
    if (ticket) {
      await login(
        {
          mfa_ticket: ticket,
        },
        modals,
      );

      navigate("/login/auth", { replace: true });
    }
  }

  return (
    <Switch>
      <Match when={state().state === "idle"}>
        <FlowTitle
          subtitle={
            <Trans>
              If you didn't sign up for Sloga or ask to change your email, close
              this page.
            </Trans>
          }
        >
          <Trans>Confirm your email</Trans>
        </FlowTitle>
        <Button onPress={verify}>
          <Trans>Confirm</Trans>
        </Button>
      </Match>
      <Match when={state().state === "verifying"}>
        <FlowTitle>
          <Trans>Verifying your account…</Trans>
        </FlowTitle>
        <CircularProgress />
      </Match>
      <Match when={state().state === "error"}>
        <FlowTitle>
          <Trans>Failed to verify!</Trans>
        </FlowTitle>
        {/* <Text class="body" size="small">
          {t(
            `error.${(state() as State & { state: "error" }).error}` as any,
            undefined,
            (state() as State & { state: "error" }).error
          )}
        </Text> TODO */}
        <a href="/login/auth">
          <Button variant="text">
            <Trans>Go back to login</Trans>
          </Button>
        </a>
      </Match>
      <Match when={state().state === "success"}>
        <FlowTitle>
          <Trans>Your account has been verified!</Trans>
        </FlowTitle>
        <Show when={mfaTicket()}>
          {/* The link from the email opens here, in the browser, also for
              people who registered in a desktop or mobile app. That app is
              waiting on its "Check your mail" step and signs in by itself
              (FlowCheck), so send them back to it. */}
          <Show when={!isNativeShell()}>
            <Text class="body" size="medium">
              <Trans>
                Signed up in the Sloga app? Go back to it. If it hasn't signed
                you in, sign in there with your email and password.
              </Trans>
            </Text>
          </Show>
          <Button onPress={performLogin}>
            <Trans>Continue in this browser</Trans>
          </Button>
        </Show>
        <a href="/login/auth">
          <Button variant="text">
            <Trans>Go back to login</Trans>
          </Button>
        </a>
      </Match>
    </Switch>
  );
}
