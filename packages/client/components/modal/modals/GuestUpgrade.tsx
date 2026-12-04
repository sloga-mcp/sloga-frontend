import { Match, Switch, createMemo, createSignal } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";

import { emailShapeOk } from "@revolt/app/interface/settings/user/account/accountRules";
import { Form } from "@revolt/auth/src/flows/Form";
import { useClient } from "@revolt/client";
import { apiErrorType } from "@revolt/client/apiErrorType";
import { CONFIGURATION } from "@revolt/common";
import { useState } from "@revolt/state";
import { Dialog, DialogProps, Text, TextField } from "@revolt/ui";

import { Modals } from "../types";

/** Form field names */
const EMAIL_FIELD = "email";
const CODE_FIELD = "code";
const PASSWORD_FIELD = "new-password";

/** Shortest password the create-account form takes */
const PASSWORD_MIN = 8;

/**
 * How long a request may take before it is given up, so the buttons never
 * stay disabled behind a request that hangs
 */
const REQUEST_TIMEOUT_MS = 30000;

/**
 * A text field of the submitted form, or "" when it is missing
 */
function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
}

/**
 * Turn a temporary guest into a full account without signing out: an email
 * gets a code, then the code and a new password finish it. The session stays
 * the same, so the page is reloaded at the end and never sent to the login
 * pages.
 *
 * The password is read from the form when it is submitted and is only ever
 * put in the request body. It is not kept in a signal, not logged and not
 * part of any error.
 */
export function GuestUpgradeModal(
  props: DialogProps & Modals & { type: "guest_upgrade" },
) {
  const { t } = useLingui();
  const client = useClient();
  const state = useState();

  const [step, setStep] = createSignal<"email" | "code">("email");

  // One request at a time. Stays set after the last step went through, so
  // nothing can be sent again while the page reloads.
  const [busy, setBusy] = createSignal(false);

  // The address a code was asked for, so "Back" shows it again
  const [email, setEmail] = createSignal("");

  // Wraps the form of the current step, so the dialog buttons can submit it
  let holder: HTMLDivElement | undefined;

  /**
   * Send one step of the upgrade as the signed-in guest. Returns when the
   * server accepted it, and throws what the form shows otherwise. The reply
   * of an accepted request is never read: the server answers the first step
   * the same whether or not the address is already registered.
   */
  async function request(
    path: "start" | "finish",
    body: Record<string, string>,
  ): Promise<void> {
    const c = client();
    const [authHeader, authValue] = c.authenticationHeader;

    // Nobody is signed in: there is no guest to upgrade
    if (!authValue) throw new Error(t`Something went wrong. Try again.`);

    let ok = false;
    let status = 0;
    let text = "";

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      // Plain fetch: the typed client sends `{}` for routes missing from its
      // generated tables
      const response = await fetch(
        `${c.options.baseURL}/auth/guest/upgrade/${path}`,
        {
          method: "POST",
          headers: {
            [authHeader]: authValue,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: abort.signal,
        },
      );

      ok = response.ok;
      status = response.status;
      if (!ok) text = await response.text();
    } catch {
      // Offline, blocked or timed out
      throw new Error(t`Something went wrong. Try again.`);
    } finally {
      clearTimeout(timer);
    }

    if (ok) return;

    // The rate limiter's body has no type
    if (status === 429) {
      throw new Error(t`Too many tries. Wait a bit, then try again.`);
    }

    let refusal: unknown;
    try {
      refusal = JSON.parse(text);
    } catch {
      // Not JSON: reads as no body
      refusal = undefined;
    }

    // An API error body, which the form puts into words
    if (apiErrorType(refusal)) throw refusal;

    throw new Error(t`Something went wrong. Try again.`);
  }

  /**
   * Step 1: ask for a code. Throws what the form shows.
   */
  async function start(data: FormData) {
    if (busy()) return;

    const typed = field(data, EMAIL_FIELD).trim();
    if (!emailShapeOk(typed)) {
      throw new Error(t`That email address cannot be used.`);
    }

    const captcha = field(data, "captcha");

    setBusy(true);
    try {
      await request("start", {
        email: typed,
        ...(captcha ? { captcha } : {}),
      });
    } catch (error) {
      setBusy(false);
      throw error;
    }

    setEmail(typed);
    setBusy(false);
    setStep("code");
  }

  /**
   * Step 2: send the code and the new password. Throws what the form shows.
   */
  async function finish(data: FormData) {
    if (busy()) return;

    const code = field(data, CODE_FIELD).trim();
    const password = field(data, PASSWORD_FIELD);

    if (!code) throw new Error(t`Please fill in every field.`);
    if (password.length < PASSWORD_MIN) {
      throw new Error(t`The password is too short.`);
    }

    setBusy(true);
    try {
      await request("finish", { code, password });
    } catch (error) {
      setBusy(false);
      throw error;
    }

    // Same session, now a full account: drop the guest mark and start the
    // app again
    state.auth.setSessionGuest(false);
    location.reload();
  }

  /**
   * Runs before the form's own submit handler (capture phase): a submit
   * while a request is on its way is dropped before a captcha is spent on it
   */
  function dropWhileBusy(event: Event) {
    if (busy()) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  /**
   * Submit the form of the current step from a dialog button
   */
  function submitStep() {
    if (busy()) return;
    holder?.querySelector("form")?.requestSubmit();
  }

  // A memo: the dialog makes its buttons anew whenever this list changes
  const actions = createMemo(() => {
    // The scrim does not always close the dialog, so "Cancel" does it itself
    const cancel = {
      text: <Trans>Cancel</Trans>,
      onClick: () => {
        props.onClose();
        return false;
      },
      isDisabled: busy(),
    };

    if (step() === "email") {
      return [
        cancel,
        {
          text: <Trans>Send code</Trans>,
          onClick: () => {
            submitStep();
            return false;
          },
          isDisabled: busy(),
        },
      ];
    }

    return [
      cancel,
      {
        text: <Trans>Back</Trans>,
        onClick: () => {
          setStep("email");
          return false;
        },
        isDisabled: busy(),
      },
      {
        text: <Trans>Create account</Trans>,
        onClick: () => {
          submitStep();
          return false;
        },
        isDisabled: busy(),
      },
    ];
  });

  return (
    <Dialog
      show={props.show}
      onClose={() => {
        // A typed code and password are not thrown away by a stray click
        if (!busy() && step() === "email") props.onClose();
      }}
      title={<Trans>Create your account</Trans>}
      actions={actions()}
      isDisabled={busy()}
    >
      <div
        ref={(element) => {
          holder = element;
          element.addEventListener("submit", dropWhileBusy, true);
        }}
      >
        <Switch>
          <Match when={step() === "email"}>
            {/* Captcha-capable: the form asks the server whether it wants
                one and adds the token to the submitted fields */}
            <Form onSubmit={start} captcha={CONFIGURATION.HCAPTCHA_SITEKEY}>
              <Text>
                <Trans>
                  Keep your name, this server and your messages. Add an email
                  and a password to make this account yours.
                </Trans>
              </Text>
              <label>
                <TextField
                  required
                  name={EMAIL_FIELD}
                  type="email"
                  autocomplete="email"
                  label={t`Email`}
                  placeholder={t`someone@example.com`}
                  value={email()}
                />
              </label>
            </Form>
          </Match>
          <Match when={step() === "code"}>
            <Form onSubmit={finish}>
              <Text>
                <Trans>If that address can be used, we sent it a code.</Trans>
              </Text>
              <label>
                <TextField
                  required
                  name={CODE_FIELD}
                  type="text"
                  autocomplete="one-time-code"
                  label={t`Code`}
                />
              </label>
              <label>
                <TextField
                  required
                  name={PASSWORD_FIELD}
                  type="password"
                  minlength={PASSWORD_MIN}
                  autocomplete="new-password"
                  toggle-password
                  showPasswordIcon="visibility"
                  hidePasswordIcon="visibility_off"
                  label={t`New Password`}
                  placeholder={t`Enter a new password.`}
                />
              </label>
            </Form>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}
