import {
  Show,
  createEffect,
  createRoot,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { API } from "stoat.js";

import { useClientLifecycle } from "@revolt/client";
import { SessionInUseError, State } from "@revolt/client/Controller";
import {
  guestLandingPath,
  parseGuestReply,
  setPendingGuestLanding,
} from "@revolt/client/guestLanding";
import { CONFIGURATION } from "@revolt/common";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import { Button, Column, Row, Text, TextField } from "@revolt/ui";

import { styled } from "styled-system/jsx";

import { Form, FormError } from "./Form";
import {
  type GuestJoinFailure,
  GUEST_NAME_MAX,
  GUEST_NAME_MIN,
  classifyGuestFailure,
  normalizeGuestName,
  validateGuestName,
} from "./guestJoinPolicy";

/** Form field that carries the guest's name */
const NAME_FIELD = "display_name";

/**
 * How long the join request may take before it is given up, so the button
 * never stays disabled behind a request that hangs
 */
const JOIN_TIMEOUT_MS = 30000;

type NameResult = ReturnType<typeof validateGuestName>;

const Panel = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-lg)",
    padding: "var(--gap-lg)",
    borderRadius: "16px",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
  },
});

const NameError = styled("span", {
  base: {
    color: "var(--md-sys-color-error)",
  },
});

/**
 * Name typed into the form
 */
function typedName(data: FormData): string {
  const value = data.get(NAME_FIELD);
  return typeof value === "string" ? value : "";
}

/**
 * Best effort: start and close a throwaway audio context while the submit
 * gesture is still running. A new guest may be put straight into a call, and
 * browsers only let a page play sound after a gesture started audio on it.
 * This is optional and the call has its own "click to hear" recovery, so
 * every failure here is ignored on purpose.
 */
function unlockAudio() {
  try {
    if (typeof AudioContext === "undefined") return;

    const context = new AudioContext();
    const close = () => {
      context.close().catch(() => {
        // Ignored on purpose, see above
      });
    };

    context.resume().then(close, close);
  } catch {
    // Ignored on purpose, see above
  }
}

/**
 * "Join as guest": a secondary button that opens a small form in place.
 * Whether guests are offered at all is decided by the caller.
 * @param props.code Invite code, as it appears in the invite path
 * @param props.serverName Name of the server the invite is for, if known
 */
export function GuestJoin(props: { code: string; serverName?: string }) {
  const { t } = useLingui();
  const state = useState();
  const modals = useModals();
  const { lifecycle, completeLogin } = useClientLifecycle();

  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  // Set once a join went through, so the form cannot send a second one
  // while the app is opening
  const [joined, setJoined] = createSignal(false);
  // What is wrong with the name; "ok" until a submit finds a problem
  const [nameResult, setNameResult] = createSignal<NameResult>("ok");
  // Set when sign-in failed after the server had already accepted the join
  const [lateFailure, setLateFailure] = createSignal(false);

  // The join whose sign-in is still under way: the next path it replaced,
  // and whether the lifecycle has left Ready for it yet
  let entering:
    | { previousNextPath: string | undefined; left: boolean }
    | undefined;
  // Set once this form is gone from the page
  let unmounted = false;

  /**
   * Stop following the join. The watch below lives on a root of its own, so
   * it is disposed here once the form is gone and nothing is left to follow.
   */
  function settle() {
    entering = undefined;
    if (unmounted) stopWatching();
  }

  // Sign-in can still fail after `completeLogin` has returned: the lifecycle
  // reaches Error, or comes back to Ready, without ever being Connected. The
  // saved next path and the pending landing would then send the next account
  // that signs in on this page to the guest's server, so both are put back.
  // The effect is made here in setup, on a root of its own: the login pages
  // take this form off the page when the lifecycle reaches Error, and an
  // effect the form owned would be disposed before it ran.
  const stopWatching = createRoot((dispose) => {
    createEffect(() => {
      const current = lifecycle.state();

      // Only the lifecycle state is followed; nothing read below is
      untrack(() => {
        const join = entering;
        if (!join) return;

        // Signed in: nothing left to undo
        if (current === State.Connected) {
          settle();
          return;
        }

        if (current !== State.Ready) join.left = true;

        const failed =
          current === State.Error || (current === State.Ready && join.left);
        if (!failed) return;

        setPendingGuestLanding(undefined);

        if (join.previousNextPath === undefined) {
          state.layout.popNextPath();
        } else {
          state.layout.setNextPath(join.previousNextPath);
        }

        setJoined(false);
        setLateFailure(true);
        settle();
      });
    });

    return dispose;
  });

  onCleanup(() => {
    unmounted = true;
    // A join still under way keeps the watch until it ends
    if (!entering) stopWatching();
  });

  /**
   * One sentence for a name that cannot be sent
   */
  function nameProblem(result: Exclude<NameResult, "ok">): string {
    switch (result) {
      case "empty":
        return t`Enter a name to join.`;
      case "too_short":
        return t`Use at least ${GUEST_NAME_MIN} characters.`;
      case "too_long":
        return t`Use ${GUEST_NAME_MAX} characters or fewer.`;
      case "bad_chars":
        return t`This name has hidden characters or line breaks. Remove them and try again.`;
      default: {
        const exhaustive: never = result;
        return exhaustive;
      }
    }
  }

  /**
   * One sentence for a join the server refused
   */
  function failureMessage(failure: GuestJoinFailure): string {
    switch (failure) {
      case "guests_disabled":
        return t`Guest access is turned off right now.`;
      case "not_allowed":
        return t`This server doesn't take guests.`;
      case "rate_limited":
        return t`Too many tries. Wait a bit, then try again.`;
      case "captcha":
        return t`The captcha check failed. Try again.`;
      case "name_refused":
        return t`That name wasn't accepted. Try a different one.`;
      case "invalid_invite":
        return t`This invite is no longer valid.`;
      case "unknown":
        return t`Something went wrong. Try again.`;
      default: {
        const exhaustive: never = failure;
        return exhaustive;
      }
    }
  }

  /**
   * What the person reads when this page already has a session
   */
  function inUse(): Error {
    return new Error(
      t`This device is already signed in. Log out first to join as a guest.`,
    );
  }

  /**
   * Message under the name field, if the name has a problem
   */
  const nameMessage = () => {
    const result = nameResult();
    return result === "ok" ? undefined : nameProblem(result);
  };

  /**
   * Title of the open form
   */
  const title = () => {
    const serverName = props.serverName;
    return serverName ? t`Join ${serverName} as a guest` : t`Join as a guest`;
  };

  /**
   * Runs before the form's own submit handler (capture phase, from the
   * wrapper around the form). A bad name stops the submit here, before a
   * captcha is spent on it. A good one unlocks audio while the gesture is
   * still running; the form's handler waits on the captcha first, and by
   * then the gesture is over.
   */
  function beforeSubmit(event: Event) {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;

    // A join is on its way or already went through
    if (busy() || joined()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // A new try: the line from the last failed sign-in goes
    setLateFailure(false);

    const result = validateGuestName(typedName(new FormData(form)));
    setNameResult(result);

    if (result !== "ok") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    unlockAudio();
  }

  /**
   * Ask the server for a guest session and enter the app with it.
   * Throws the error the form shows.
   */
  async function requestAndEnter(data: FormData) {
    const displayName = normalizeGuestName(typedName(data));
    const result = validateGuestName(displayName);
    // `beforeSubmit` already stopped a bad name; this is the last check
    if (result !== "ok") throw new Error(nameProblem(result));

    const captcha = data.get("captcha");

    let ok = false;
    let status = 0;
    let body: unknown;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), JOIN_TIMEOUT_MS);
    try {
      // Plain fetch: the typed client sends `{}` for routes missing from its
      // generated tables, and nobody is signed in yet
      const response = await fetch(
        `${CONFIGURATION.DEFAULT_API_URL}/auth/guest`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            invite: props.code,
            display_name: displayName,
            ...(typeof captcha === "string" && captcha ? { captcha } : {}),
          }),
          signal: abort.signal,
        },
      );

      ok = response.ok;
      status = response.status;

      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON: reads as no body, and the status alone decides
        body = undefined;
      }
    } catch (failure) {
      // Offline, blocked or timed out
      console.error("Guest join request failed:", failure);
      throw new Error(failureMessage("unknown"));
    } finally {
      clearTimeout(timer);
    }

    if (!ok) {
      throw new Error(failureMessage(classifyGuestFailure(status, body)));
    }

    const reply = parseGuestReply(body);
    if (!reply) throw new Error(failureMessage("unknown"));

    // The landing only ever comes from `parseGuestReply`
    setPendingGuestLanding(reply.landing);

    // The page opens the saved next path once signed in. That path is also
    // what marks a pending invite, so replacing it clears the invite, which
    // the join has already used.
    const previousNextPath = state.get("layout").nextPath;
    state.layout.setNextPath(guestLandingPath(reply.landing));

    // Followed from here until sign-in ends; see the watch in setup
    entering = { previousNextPath, left: false };

    try {
      await completeLogin(
        // The guest reply has no `last_seen`; only the ids and the token
        // are read from it
        reply.session as API.ResponseLogin,
        modals,
        reply.session.name,
        { guest: true },
      );
    } catch (failure) {
      // Sign-in never started, and everything is undone right here
      settle();
      setPendingGuestLanding(undefined);

      if (previousNextPath === undefined) {
        state.layout.popNextPath();
      } else {
        state.layout.setNextPath(previousNextPath);
      }

      throw failure instanceof SessionInUseError ? inUse() : failure;
    }

    setJoined(true);
  }

  /**
   * Submit handler: the form shows whatever this throws
   */
  async function join(data: FormData) {
    if (busy() || joined()) return;

    // Checked before anything is sent, and outside the cleanup below: when
    // another sign-in is under way, no guest account is made that could not
    // be kept, and nothing that sign-in set is cleared
    if (lifecycle.state() !== State.Ready) throw inUse();

    setBusy(true);
    try {
      await requestAndEnter(data);
    } catch (failure) {
      // No landing outlives a join that failed, wherever it failed
      setPendingGuestLanding(undefined);
      throw failure;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Fold the form back into the button
   */
  function close() {
    setNameResult("ok");
    setLateFailure(false);
    setOpen(false);
  }

  return (
    <Show
      when={open()}
      fallback={
        <Column>
          <Button variant="text" onPress={() => setOpen(true)}>
            <Trans>Join as guest</Trans>
          </Button>
        </Column>
      }
    >
      <Panel>
        <Text class="title" size="medium">
          {title()}
        </Text>
        <div
          ref={(element) =>
            element.addEventListener("submit", beforeSubmit, true)
          }
        >
          {/* `code` is already a percent-encoded path segment, so it is
              appended as it is */}
          <Form
            onSubmit={join}
            captcha={CONFIGURATION.HCAPTCHA_SITEKEY}
            handoffPath={`/invite/${props.code}`}
          >
            <label>
              <TextField
                name={NAME_FIELD}
                type="text"
                autocomplete="nickname"
                enterkeyhint="go"
                label={t`Display Name`}
                onInput={(event) => {
                  // Once a problem is showing, keep it current while typing
                  if (nameResult() !== "ok") {
                    setNameResult(validateGuestName(event.currentTarget.value));
                  }
                }}
              />
            </label>
            <Show when={nameMessage()}>
              {(message) => (
                <NameError role="alert">
                  <Text class="label" size="small">
                    {message()}
                  </Text>
                </NameError>
              )}
            </Show>
            <Text class="label" size="small">
              {/* Sibling <Trans> fragments on purpose, as on the sign-up page:
                  links nested inside one <Trans> render their text three
                  times. */}
              <Trans>By joining you agree to the</Trans>{" "}
              <a
                href="https://sloga.gg/legal/terms.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Trans>Terms of Service</Trans>
              </a>{" "}
              <Trans>and</Trans>{" "}
              <a
                href="https://sloga.gg/legal/privacy.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Trans>Privacy Policy</Trans>
              </a>
              .
            </Text>
            <Row justify>
              <Button variant="text" isDisabled={busy()} onPress={close}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" isDisabled={busy() || joined()}>
                <Trans>Join</Trans>
              </Button>
            </Row>
            <Show when={lateFailure()}>
              <FormError error={new Error(failureMessage("unknown"))} />
            </Show>
          </Form>
        </div>
      </Panel>
    </Show>
  );
}
