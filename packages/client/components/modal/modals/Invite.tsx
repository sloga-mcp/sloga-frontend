import { Match, Show, Switch } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { useNavigate } from "@solidjs/router";
import { useMutation } from "@tanstack/solid-query";
import { ServerPublicInvite } from "stoat.js";

import { OpenInSlogaApp } from "@revolt/common/OpenInSlogaApp";
import { Avatar, Dialog, DialogProps, Row } from "@revolt/ui";
import { ProtectedServerInviteNote } from "@revolt/ui/components/features/protected/ProtectedServerInviteNote";

import { css } from "styled-system/css";

import { useModals } from "..";
import { Modals } from "../types";

/**
 * Modal to join a server
 */
export function InviteModal(props: DialogProps & Modals & { type: "invite" }) {
  const navigate = useNavigate();
  const { showError } = useModals();

  const join = useMutation(() => ({
    mutationFn: () => (props.invite as ServerPublicInvite).join(),
    onSuccess(server) {
      navigate(server.path);
    },
    onError: showError,
  }));

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={
        <Switch>
          <Match when={props.invite.type === "Server"}>
            <Row>
              <Avatar
                size={32}
                src={
                  (props.invite as ServerPublicInvite).serverIcon?.previewUrl
                }
                fallback={(props.invite as ServerPublicInvite).serverName}
              />
              <span>{(props.invite as ServerPublicInvite).serverName}</span>
            </Row>
          </Match>
        </Switch>
      }
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: (
            <Show
              when={
                props.invite.type === "Server"
                  ? !(props.invite as ServerPublicInvite).server
                  : true
              }
              fallback={<Trans>Open</Trans>}
            >
              <Trans>Join</Trans>
            </Show>
          ),
          onClick: join.mutateAsync,
        },
      ]}
      isDisabled={join.isPending}
      scrimBackground={
        props.invite instanceof ServerPublicInvite
          ? props.invite.serverBanner?.originalUrl
          : undefined
      }
    >
      <Switch>
        <Match when={props.invite.type === "Server"}>
          <Show
            when={!(props.invite as ServerPublicInvite).server}
            fallback={<Trans>You're already part of this server.</Trans>}
          >
            <Trans>
              You've been invited to join this server.
              <br />
              Would you like to join?
            </Trans>
            {/* Web on a desktop OS only (see OpenInSlogaApp); the spacing
                goes with the link, so the apps get no empty gap */}
            <OpenInSlogaApp
              code={(props.invite as ServerPublicInvite).code}
              class={css({ marginTop: "var(--gap-md)" })}
            />
            <Show when={(props.invite as ServerPublicInvite).serverProtected}>
              <ProtectedServerInviteNote
                ownerStaff={
                  (props.invite as ServerPublicInvite).serverOwnerStaff
                }
              />
            </Show>
          </Show>
        </Match>
      </Switch>
    </Dialog>
  );
}
