import { createFormControl, createFormGroup } from "solid-forms";

import { Show, createMemo } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { useMutation } from "@tanstack/solid-query";

import { useClient } from "@revolt/client";
import { leaveCopy } from "@revolt/client/protectedServerCopy";
import { readingEnded } from "@revolt/client/protectedServerNotice";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { serverDialogView } from "@revolt/client/serverDialogState";
import { Column, Dialog, DialogProps, Form2, Text } from "@revolt/ui";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * Modal to leave a server
 */
export function LeaveServerModal(
  props: DialogProps & Modals & { type: "leave_server" },
) {
  const { showError } = useModals();
  // The server's object empties as it goes, while this is still open
  const { name, isProtected } = serverDialogView(() => props.server);
  const client = useClient();
  /** Sloga closed it: a new seat would bring nothing back. */
  const closed = createMemo(
    (was: boolean) =>
      was ||
      readingEnded(
        serverSnapshotsOf(client())?.reader.snapshotOf(props.server.id),
      ),
    false,
  );

  const group = createFormGroup({
    silent: createFormControl(false),
  });

  const leaveServer = useMutation(() => ({
    mutationFn: () => props.server.delete(group.controls.silent.value),
    onError: showError,
    onSuccess: () => props.onClose(),
  }));

  async function onSubmit() {
    await leaveServer.mutateAsync();
  }

  const submit = Form2.useSubmitHandler(group, onSubmit);

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Leave {name()}?</Trans>}
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: <Trans>Leave</Trans>,
          onClick: () => {
            onSubmit();
            return false;
          },
        },
      ]}
      isDisabled={leaveServer.isPending}
    >
      <form onSubmit={submit}>
        <Column>
          <Show
            when={isProtected()}
            fallback={
              <Text>
                <Trans>
                  You won't be able to rejoin unless you are re-invited.
                </Trans>
              </Text>
            }
          >
            <Show when={!closed()}>
              <Text>{leaveCopy.seat()}</Text>
            </Show>
            <Text>{leaveCopy.device()}</Text>
          </Show>
          <Form2.Checkbox name="silent" control={group.controls.silent}>
            <Trans>Don't notify others that you've left</Trans>
          </Form2.Checkbox>
        </Column>
      </form>
    </Dialog>
  );
}
