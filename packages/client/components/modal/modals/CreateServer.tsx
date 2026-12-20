import { Show, createSignal } from "solid-js";

import { createFormControl, createFormGroup } from "solid-forms";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { Server } from "stoat.js";

import type { E2EEBridge } from "@revolt/client/e2ee";
import { noticeCopy } from "@revolt/client/protectedCopy";
import { staffCopy } from "@revolt/client/protectedStaffCopy";
import {
  createFlowProtectOpts,
  protectAsStaffOwner,
  staffProtectAllowed,
  staffProtectDeps,
} from "@revolt/client/protectedStaffGrant";
import { staffApiOf } from "@revolt/client/protectedStaffTransport";
import {
  protectedUiOf,
  structuralShellOf,
  tauriE2eeOffOf,
} from "@revolt/client/useProtectedChannel";
import { useNavigate } from "@revolt/routing";
import { Column, Dialog, DialogProps, Form2, Text } from "@revolt/ui";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * Modal to create a new server
 */
export function CreateServerModal(
  props: DialogProps & Modals & { type: "create_server" },
) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { showError } = useModals();

  const group = createFormGroup({
    name: createFormControl("", { required: true }),
    // Staff-owner plan D10 (O5): protect the new server's first channel.
    staffProtect: createFormControl(false),
  });

  /**
   * Staff-owner plan D11: shown to a staff account (the new server's owner
   * is always the creator) when the flag is on and this device runs the
   * protected text plane; a shell that would run it once E2EE is on shows
   * the enable-E2EE notice instead.
   */
  const protectedUi = () => protectedUiOf(props.client.e2ee);
  const staff = () => props.client.user?.privileged === true;
  const staffProtectShown = () => {
    const ui = protectedUi();
    return staffProtectAllowed({
      isOwner: true,
      privileged: staff(),
      platformOpen: ui?.protectedTextCapable() === true,
      flagOn: ui?.protectedFlag().enabled === true,
    });
  };
  const staffNeedsE2ee = () => {
    const ui = protectedUi();
    const bridge = props.client.e2ee as E2EEBridge | undefined;
    return (
      staff() &&
      ui !== null &&
      ui.protectedFlag().enabled === true &&
      // The settings page's rule: a structural shell whose E2EE is off or
      // unpublished, not any other reason the plane is closed
      tauriE2eeOffOf({
        tauri: structuralShellOf(ui),
        bridgePresent: !!bridge,
        capable: ui.protectedTextCapable() === true,
        status: bridge?.status.get("state"),
      })
    );
  };

  /** The created server while its first channel is protected, or wasn't. */
  const [created, setCreated] = createSignal<Server | null>(null);
  const [protecting, setProtecting] = createSignal(false);
  /** D10: the server exists, its first channel is not protected. */
  const [notProtected, setNotProtected] = createSignal(false);

  /**
   * Go to the new server and close; once closed (Escape pops the dialog
   * even while the protect runs) nothing navigates.
   */
  function finish(server: Server) {
    if (!props.show) return;
    setTimeout(() => navigate(`/server/${server.id}`));
    props.onClose();
  }

  /**
   * D10: the one click on the new server's first channel, by the id the
   * create answered with (never by its name). The owner is the only member,
   * so nobody can write in it first.
   */
  async function protectFirstChannel(server: Server): Promise<boolean> {
    const ui = protectedUi();
    const channel = server.channels.find((c) => c.type === "TextChannel");
    if (!ui || !channel) return false;
    try {
      const done = await protectAsStaffOwner(
        staffProtectDeps(staffApiOf(props.client), ui),
        channel.id,
        [],
        createFlowProtectOpts(ui.protectedFlag().historySetting),
      );
      return done.ok;
    } catch {
      // ids only
      console.error("[protected] staff create protect failed", {
        serverId: server.id,
      });
      return false;
    }
  }

  /**
   * The primary action (button and Enter): Continue once the server exists
   * and its first channel wasn't protected; otherwise one create at a time.
   */
  let submitting = false;
  async function onPrimary() {
    const done = created();
    if (done !== null) {
      if (!protecting()) finish(done);
      return;
    }
    if (submitting) return;
    submitting = true;
    try {
      await onSubmit();
    } finally {
      submitting = false;
    }
  }

  async function onSubmit() {
    const protectAfter =
      staffProtectShown() && group.controls.staffProtect.value;
    try {
      const server = await props.client.servers.createServer({
        name: group.controls.name.value,
      });

      if (protectAfter) {
        setCreated(server);
        setProtecting(true);
        const ok = await protectFirstChannel(server);
        setProtecting(false);
        if (!ok) {
          setNotProtected(true);
          // Closed meanwhile (Escape): still never a silent partial state
          if (!props.show) showError(new Error(staffCopy.serverNotProtected()));
          return;
        }
      }

      finish(server);
    } catch (error) {
      showError(error);
    }
  }

  const submit = Form2.useSubmitHandler(group, onPrimary);

  return (
    <Dialog
      show={props.show}
      onClose={() => {
        // A scrim click does not drop a protect half way
        if (!protecting()) props.onClose();
      }}
      title={<Trans>Create server</Trans>}
      actions={[
        { text: <Trans>Close</Trans> },
        {
          text:
            created() === null ? (
              <Trans>Create</Trans>
            ) : (
              <Trans>Continue</Trans>
            ),
          onClick: () => {
            void onPrimary();
            return false;
          },
          isDisabled:
            protecting() || (created() === null && !Form2.canSubmit(group)),
        },
      ]}
      isDisabled={group.isPending || protecting()}
    >
      <form onSubmit={submit}>
        <Column>
          <Form2.TextField
            minlength={1}
            maxlength={32}
            counter
            name="name"
            control={group.controls.name}
            label={t`Server Name`}
          />
          <Show when={staffProtectShown()}>
            <Form2.Checkbox
              name="staffProtect"
              control={group.controls.staffProtect}
            >
              {staffCopy.createServerToggle()}
            </Form2.Checkbox>
            <Text>{staffCopy.createServerHint()}</Text>
          </Show>
          <Show when={staffNeedsE2ee()}>
            <Text>{noticeCopy("enable_e2ee")}</Text>
          </Show>
          <Show when={protecting()}>
            <Text>{staffCopy.protectingNew()}</Text>
          </Show>
          <Show when={notProtected()}>
            <Text>{staffCopy.serverNotProtected()}</Text>
          </Show>
        </Column>
      </form>
    </Dialog>
  );
}
