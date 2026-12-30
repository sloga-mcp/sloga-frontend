import { Show } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { useMutation } from "@tanstack/solid-query";
import { css } from "styled-system/css";

import {
  Box,
  Field,
  Note,
} from "@revolt/app/interface/settings/server/protected/parts";
import { useClient } from "@revolt/client";
import {
  backupsLastCopy,
  deleteCopy,
} from "@revolt/client/protectedServerCopy";
import {
  serverDialogView,
  typedNameForm,
} from "@revolt/client/serverDialogState";
import { Dialog, DialogProps } from "@revolt/ui";

import { useModals } from "..";
import { Modals } from "../types";

type Props = DialogProps & Modals & { type: "delete_server" };

/**
 * Modal to delete a server. A Protected one says what goes with it, and its
 * name has to be typed.
 */
export function DeleteServerModal(props: Props) {
  // The server's object empties as it goes, while this is still open
  const { name, isProtected } = serverDialogView(() => props.server);
  return (
    <Show
      when={isProtected()}
      fallback={<DeleteOrdinaryServer {...props} name={name()} />}
    >
      <DeleteProtectedServer {...props} name={name()} />
    </Show>
  );
}

/** Asks for the account check, then deletes. */
function useDelete(props: Props) {
  const client = useClient();
  const { showError, mfaFlow } = useModals();

  return useMutation(() => ({
    mutationFn: async () => {
      const mfa = await client().account.mfa();
      const ticket = await mfaFlow(mfa);
      if (ticket) {
        await props.server.delete();
      }
    },
    onError: showError,
  }));
}

function DeleteProtectedServer(props: Props & { name: string }) {
  const deleteServer = useDelete(props);
  const { typed, setTyped, matches } = typedNameForm(() => props.name);

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={deleteCopy.dialogTitle(props.name)}
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: deleteCopy.button(),
          destructive: true,
          onClick: () => (matches() ? deleteServer.mutateAsync() : false),
          isDisabled: !matches(),
        },
      ]}
      isDisabled={deleteServer.isPending}
    >
      <Box data-delete-protected-server class={textStart}>
        <Note>{deleteCopy.what()}</Note>
        <Note>{deleteCopy.final()}</Note>
        <Note>{backupsLastCopy()}</Note>
        <Note>{deleteCopy.halfway()}</Note>
        <Field
          label={deleteCopy.typeName(props.name)}
          value={typed()}
          onInput={setTyped}
          disabled={deleteServer.isPending}
        />
      </Box>
    </Dialog>
  );
}

/** More to read than one line: not centered as in the other dialogs. */
const textStart = css({ textAlign: "start" });

function DeleteOrdinaryServer(props: Props & { name: string }) {
  const deleteServer = useDelete(props);

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Delete {props.name}?</Trans>}
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: <Trans>Delete</Trans>,
          onClick: () => deleteServer.mutateAsync(),
        },
      ]}
      isDisabled={deleteServer.isPending}
    >
      <Trans>Once it's deleted, there's no going back.</Trans>
    </Dialog>
  );
}
