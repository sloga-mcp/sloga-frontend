import { createFormControl, createFormGroup } from "solid-forms";
import { createSignal, Show } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { PublicChannelInvite, ServerPublicInvite } from "stoat.js";

import { inviteCopy } from "@revolt/client/protectedServerNoticeCopy";
import { inviteCodeFromInput } from "@revolt/common/lib/inviteLinks";
import { useNavigate } from "@revolt/routing";
import { Column, Dialog, DialogProps, Form2, Text } from "@revolt/ui";
import { ProtectedServerInviteNote } from "@revolt/ui/components/features/protected/ProtectedServerInviteNote";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * Modal to join a server
 *
 * The code is looked up first. One of a Protected server shows what joining
 * gives there, and only the next press joins; any other joins at once.
 */
export function JoinServerModal(
  props: DialogProps & Modals & { type: "join_server" },
) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { showError } = useModals();

  const group = createFormGroup({
    link: createFormControl("", { required: true }),
  });

  /** The invite whose note is shown, with the code it was read for. */
  const [shown, setShown] = createSignal<{
    code: string;
    invite: ServerPublicInvite;
  } | null>(null);
  const note = () => {
    const s = shown();
    return s !== null &&
      s.code === inviteCodeFromInput(group.controls.link.value)
      ? s.invite
      : null;
  };
  const [busy, setBusy] = createSignal(false);

  async function onSubmit() {
    if (busy()) return;
    setBusy(true);
    try {
      // A full invite link or the bare code
      const code = inviteCodeFromInput(group.controls.link.value);

      // Another code than the one shown is looked up again
      if (shown()?.code !== code) {
        const invite = await lookUp(code);
        if (invite instanceof ServerPublicInvite && invite.serverProtected) {
          setShown({ code, invite });
          return;
        }
      }

      const acceptedInvite = await props.client.api.post(`/invites/${code}`);
      if (acceptedInvite.type === "Server") {
        navigate(`/server/${acceptedInvite.server._id}`);
      } else {
        // TODO: group
        // navigate(`/channel/${result.channels}`);
      }
      props.onClose();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  /** Only for the note: a failure leaves it to the join to say why. */
  async function lookUp(code: string) {
    try {
      return PublicChannelInvite.from(
        props.client,
        await props.client.api.get(`/invites/${code as ""}`),
      );
    } catch {
      return null;
    }
  }

  const submit = Form2.useSubmitHandler(group, onSubmit);

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Join a server</Trans>}
      actions={[
        { text: <Trans>Close</Trans> },
        {
          // Read by the button itself: a new list of actions would take the
          // keyboard's place away before the second press
          get text() {
            return busy() ? <Trans>Joining…</Trans> : <Trans>Join</Trans>;
          },
          onClick: () => {
            onSubmit();
            return false;
          },
          isDisabled: !Form2.canSubmit(group),
        },
      ]}
      isDisabled={group.isPending}
    >
      <form onSubmit={submit}>
        <Column>
          <Text>
            <Trans>Use a code or invite link</Trans>
          </Text>
          <Form2.TextField
            name="link"
            control={group.controls.link}
            label={t`Code`}
            placeholder="stt.gg/wVEJDGVs"
          />
          {/* There before its text, so that a screen reader says it */}
          <div role="status">
            <Show when={note()}>
              {(invite) => (
                <>
                  <Text class="label">{invite().serverName}</Text>
                  <ProtectedServerInviteNote
                    ownerStaff={invite().serverOwnerStaff}
                  />
                  <Text>{inviteCopy.pressAgain()}</Text>
                </>
              )}
            </Show>
          </div>
        </Column>
      </form>
    </Dialog>
  );
}
