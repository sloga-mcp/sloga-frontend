import { Match, Switch, useContext } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { useMutation } from "@tanstack/solid-query";

import { useE2EE } from "@revolt/client";
import { deleteForEveryoneCopy } from "@revolt/client/e2eeDeleteMenu";
import { oneDeviceLacks } from "@revolt/client/e2eeEphemeral";
import { Dialog, DialogProps } from "@revolt/ui";
import { SnackbarContext } from "@revolt/ui/components/design/Snackbar";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * Modal to delete a message
 */
export function DeleteMessageModal(
  props: DialogProps & Modals & { type: "delete_message" },
) {
  const { t } = useLingui();
  const { showError } = useModals();
  const e2ee = useE2EE();
  // Optional: a modal drawn where no snackbar is provided says nothing more
  const snackbar = useContext(SnackbarContext);

  /**
   * Delete an encrypted 1:1 DM row through the encryption bridge. It has
   * no server copy, so the server route is never called for it. When
   * nothing moved, it throws and the dialog stays open to try again. A
   * delete for everyone that is final (cannot be taken back) or already
   * kept to be sent later (their app is too old) closes the dialog and
   * says so: trying again would only queue a second copy.
   * @param scope This device only, or both people's devices
   */
  async function deleteEncrypted(scope: "me" | "everyone") {
    const message = props.message;
    if (!e2ee) throw new Error(t`Nothing was deleted`);

    if (scope === "me") {
      let removed: string[] = [];
      try {
        removed = await e2ee.deleteForMe(message.channelId, [message.id]);
      } catch (error) {
        console.warn(
          "[e2ee] delete for me failed:",
          (error as { reason?: unknown })?.reason,
        );
      }
      if (!removed.length) throw new Error(t`Nothing was deleted`);
      return;
    }

    const result = await e2ee.deleteForEveryone(message.channelId, [
      message.id,
    ]);
    switch (deleteForEveryoneCopy(result)) {
      case "none":
        return;
      case "pending":
        // Gone here; the delete is kept and sent again by itself
        snackbar?.show({
          message: t`Sloga will try to remove it from their devices when they are online.`,
          messageLine: 2,
          closeable: true,
        });
        return;
      case "cannot_retract":
        showError(
          new Error(
            t`Some of these messages can no longer be deleted for everyone.`,
          ),
        );
        return;
      case "peer_lacks": {
        // Kept and sent by itself once their app can honor it: say so
        const recipient = message.channel?.recipient;
        const name = recipient?.displayName || recipient?.username;
        const oneDevice =
          !result.ok &&
          result.reason === "peer_lacks" &&
          oneDeviceLacks(
            result.deviceIds,
            recipient ? e2ee.peerDeviceCount(recipient.id) : undefined,
          );
        showError(
          new Error(
            oneDevice
              ? name
                ? t`One of ${name}'s devices needs to update Sloga. The message will be deleted for them once it does.`
                : t`One of their devices needs to update Sloga. The message will be deleted for them once it does.`
              : name
                ? t`${name} needs to update Sloga. The message will be deleted for them once they do.`
                : t`The other person needs to update Sloga. The message will be deleted for them once they do.`,
          ),
        );
        return;
      }
      case "nothing_deleted":
        throw new Error(t`Nothing was deleted`);
    }
  }

  const deleteMessage = useMutation(() => ({
    mutationFn: () =>
      props.scope ? deleteEncrypted(props.scope) : props.message.delete(),
    onError: showError,
  }));

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={
        <Switch fallback={<Trans>Delete message</Trans>}>
          <Match when={props.scope === "me"}>
            <Trans>Delete for me</Trans>
          </Match>
          <Match when={props.scope === "everyone"}>
            <Trans>Delete for everyone</Trans>
          </Match>
        </Switch>
      }
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: <Trans>Delete</Trans>,
          onClick: () => deleteMessage.mutateAsync(),
        },
      ]}
      isDisabled={deleteMessage.isPending}
    >
      <Switch fallback={<Trans>Are you sure you want to delete this?</Trans>}>
        <Match when={props.scope === "me"}>
          <Trans>
            Delete this message from this device? It stays on the other person's
            devices and on your other devices.
          </Trans>
        </Match>
        <Match when={props.scope === "everyone"}>
          <Trans>
            Delete this message for everyone? Sloga will try to remove it from
            their devices when they next open the app. They may already have
            seen or saved it.
          </Trans>
        </Match>
      </Switch>
    </Dialog>
  );
}
