import { Show, createEffect, createRoot, createSignal } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";

import { useClient, useClientLifecycle } from "@revolt/client";
import { deviceStateOf } from "@revolt/client/encryptedOnlyGuard";
import { latchedForClient } from "@revolt/client/encryptedOnlyLatch";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { Column, Dialog, DialogProps, Text } from "@revolt/ui";

import { useModals } from "..";
import { Modals } from "../types";

/** How long sign-out waits for the server to answer a guest's leave. */
const GUEST_LEAVE_WAIT_MS = 4000;

/**
 * True while a guest's leave is on its way. Kept outside the dialog so a
 * second copy of it cannot send a second leave.
 */
let guestLeaveInFlight = false;

/**
 * Sign-out for a guest: ask the server once to take the guest out of their
 * server, then sign out.
 *
 * The leave is best effort. `signOut` runs exactly once: when the leave
 * settles either way, when the wait runs out, or when `finish` is called
 * early. `start` does nothing the second time. Without a `leave` it signs
 * out at once.
 */
function guestSignOutRunner(
  leave: (() => Promise<unknown>) | undefined,
  signOut: () => void,
  waitMs: number,
) {
  let started = false;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    signOut();
  };

  return {
    start(): boolean {
      if (started) return false;
      started = true;

      if (!leave) {
        finish();
        return true;
      }

      timer = setTimeout(finish, waitMs);
      try {
        // A refused or failed leave must never keep the user signed in
        leave().then(finish, finish);
      } catch {
        finish();
      }
      return true;
    },
    finish,
  };
}

/**
 * Modal to confirm signing out of the current session.
 *
 * `logout()` drops the stored session and tears the client down — there is no
 * undo — so the user menu entry routes through here instead of calling it
 * straight from a single click.
 *
 * For an Encrypted-only account it says what stays: sign-out keeps the
 * session on the server and does not wipe this device's encryption store, so
 * the keys and encrypted history stay here and come back on the next sign-in
 * on this device. The account setting stays on.
 *
 * For a guest it says the pass ends with the sign-out and offers a full
 * account first. `logout()` alone only forgets the session on this device,
 * which would leave the guest in the member list, messages and all, until
 * the pass expires. So a guest first leaves their server: the server removes
 * a guest who leaves at once. Then the sign-out runs as for everyone else.
 */
export function SignOutModal(
  props: DialogProps & Modals & { type: "sign_out" },
) {
  const { logout, lifecycle } = useClientLifecycle();
  const { openModal } = useModals();
  const client = useClient();

  const encryptedOnly = () => {
    const user = client().user;
    return latchedForClient(user?.id) || user?.e2eeOnly === true;
  };
  const keysHere = () => deviceStateOf(client()) === "ready";

  // The loading screen can open this before the user object exists, so the
  // session flag is asked as well.
  const guest = () => isGuestUser(client().user) || lifecycle.isGuestSession();

  // True while the guest's leave is on its way; the buttons are off then
  const [leaving, setLeaving] = createSignal(false);

  /**
   * The server a guest leaves on the way out. Nothing for a full account,
   * and nothing while the user or the server is not loaded (the loading
   * screen can open this dialog): sign-out then works as it always did.
   */
  function guestServerToLeave() {
    const user = client().user;
    if (!user || !isGuestUser(user)) return undefined;

    const serverId = user.guestServerId;
    const server = serverId ? client().servers.get(serverId) : undefined;
    // The same call deletes the server when its owner makes it. A guest
    // never owns one; if that ever stops being true, do not make the call.
    if (!server || server.ownerId === user.id) return undefined;
    return server;
  }

  /**
   * The user confirmed the sign-out
   */
  function onConfirm() {
    const server = guestServerToLeave();
    if (!server) {
      // Close first: logout() transitions the lifecycle out from under
      // this tree, and the modal must not be left on the stack.
      props.onClose();
      logout();
      return;
    }

    // A leave is already on its way and will sign out when it is done
    if (guestLeaveInFlight) {
      props.onClose();
      return;
    }

    guestLeaveInFlight = true;
    setLeaving(true);

    const servers = client().servers;
    let stopWatching: (() => void) | undefined;

    /**
     * Runs once, when the leave is over one way or another
     */
    function signOut() {
      guestLeaveInFlight = false;
      stopWatching?.();
      // Close first, as above
      props.onClose();
      logout();
      // The server ends the guest's session as part of the leave, and
      // that can reach this client before the sign-out does. The user
      // asked to leave, so the "guest pass ended" notice is not for them.
      lifecycle.dismissGuestEnded();
    }

    const run = guestSignOutRunner(
      // Same call a member's "Leave server" makes, with its default: the
      // others see the guest leave
      () => server.delete(),
      signOut,
      GUEST_LEAVE_WAIT_MS,
    );

    // The leave can show up on the socket before the request is answered:
    // the server drops out of the cache, or the session is ended. Either
    // one means the leave went through, so sign out right away instead of
    // letting the "server is gone" or "guest pass ended" screen show while
    // the answer is on its way. Put off by a microtask because this can run
    // in the middle of a lifecycle transition, and logout() starts another.
    createRoot((dispose) => {
      stopWatching = dispose;
      createEffect(() => {
        if (lifecycle.guestEnded() || !servers.has(server.id)) {
          queueMicrotask(run.finish);
        }
      });
    });

    run.start();
  }

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      isDisabled={leaving()}
      title={
        <Show
          when={guest()}
          fallback={<Trans>Are you sure you want to Sign out?</Trans>}
        >
          <Trans>Leave as a guest?</Trans>
        </Show>
      }
      actions={[
        ...(guest()
          ? [
              {
                text: <Trans>Create your account</Trans>,
                onClick: () => {
                  props.onClose();
                  openModal({ type: "guest_upgrade" });
                  return false;
                },
              },
            ]
          : []),
        {
          text: <Trans>No</Trans>,
          onClick: () => {
            props.onClose();
            return false;
          },
        },
        {
          text: <Trans>Yes</Trans>,
          onClick: () => {
            onConfirm();
            return false;
          },
        },
      ]}
    >
      <Column>
        <Show
          when={!guest()}
          fallback={
            <Text>
              <Trans>
                Your guest pass ends when you sign out. You won't be able to
                come back as this guest. Create your account first to keep your
                place.
              </Trans>
            </Text>
          }
        >
          <Text>
            <Trans>
              You'll need to log in again to get back to your messages.
            </Trans>
          </Text>
          <Show when={encryptedOnly()}>
            <Text>
              <Trans>
                Encrypted-only chats stays on for your account after you sign
                out.
              </Trans>
            </Text>
            <Show
              when={keysHere()}
              fallback={
                <Text>
                  <Trans>
                    To send direct messages and group messages, use a Sloga app
                    where encryption is set up.
                  </Trans>
                </Text>
              }
            >
              <Text>
                <Trans>
                  Your encryption keys and encrypted chats stay on this device.
                  Sign in here again to use them.
                </Trans>
              </Text>
            </Show>
          </Show>
        </Show>
      </Column>
    </Dialog>
  );
}
