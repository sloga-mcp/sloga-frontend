import { For, Show } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import dayjs from "dayjs";
import { Server } from "stoat.js";

import { parseProtFeature } from "@revolt/app/interface/settings/user/protWallet";
import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { pickInviteChannel } from "@revolt/common/lib/inviteChannel";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import { Column, Text, Time } from "@revolt/ui";

import MdAlternateEmail from "@material-design-icons/svg/outlined/alternate_email.svg?component-solid";
import MdBadge from "@material-design-icons/svg/outlined/badge.svg?component-solid";
import MdFace from "@material-design-icons/svg/outlined/face.svg?component-solid";
import MdGroupAdd from "@material-design-icons/svg/outlined/group_add.svg?component-solid";
import MdLogout from "@material-design-icons/svg/outlined/logout.svg?component-solid";
import MdMarkChatRead from "@material-design-icons/svg/outlined/mark_chat_read.svg?component-solid";
import MdNotificationsActive from "@material-design-icons/svg/outlined/notifications_active.svg?component-solid";
import MdNotificationsOff from "@material-design-icons/svg/outlined/notifications_off.svg?component-solid";
import MdPersonAdd from "@material-design-icons/svg/outlined/person_add.svg?component-solid";
import MdReport from "@material-design-icons/svg/outlined/report.svg?component-solid";
import MdSettings from "@material-design-icons/svg/outlined/settings.svg?component-solid";

import MdDoNotDisturbOff from "@material-symbols/svg-400/outlined/do_not_disturb_off.svg?component-solid";
import MdDoNotDisturbOn from "@material-symbols/svg-400/outlined/do_not_disturb_on.svg?component-solid";
import MdNotificationSettings from "@material-symbols/svg-400/outlined/notification_settings.svg?component-solid";
import MdRadioButtonChecked from "@material-symbols/svg-400/outlined/radio_button_checked-fill.svg?component-solid";
import MdRadioButtonUnchecked from "@material-symbols/svg-400/outlined/radio_button_unchecked.svg?component-solid";
import MdToll from "@material-symbols/svg-400/outlined/toll.svg?component-solid";

import {
  ContextMenu,
  ContextMenuButton,
  ContextMenuDivider,
  ContextMenuSubMenu,
} from "./ContextMenu";

/**
 * Context menu for servers
 */
export function ServerContextMenu(props: { server: Server }) {
  const state = useState();
  const client = useClient();
  const { openModal, showError } = useModals();
  const { t } = useLingui();

  /**
   * Mark server as read
   */
  function markAsRead() {
    props.server.ack();
  }

  /**
   * Invite friends directly by sending them an invite link via DM
   */
  function inviteFriend() {
    openModal({
      type: "invite_to_server",
      server: props.server,
    });
  }

  /**
   * Create a new invite
   */
  function createInvite() {
    // A text channel first: servers without the forum fix refuse a forum
    const channel = pickInviteChannel(props.server);
    if (!channel) {
      showError(new Error(t`No channels available to create an invite for.`));
      return;
    }

    openModal({
      type: "create_invite",
      channel,
    });
  }

  /**
   * Open server settings
   */
  function editIdentity() {
    openModal({
      type: "server_identity",
      member: props.server.member!,
    });
  }

  /**
   * Open server settings
   */
  function openSettings() {
    openModal({
      type: "settings",
      config: "server",
      context: props.server,
    });
  }

  /**
   * Report the server
   */
  function report() {
    openModal({
      type: "report_content",
      target: props.server,
      client: client(),
    });
  }

  /**
   * Leave the server
   */
  function leave() {
    openModal({
      type: "leave_server",
      server: props.server,
    });
  }

  /**
   * A guest has only this server, so leaving it is signing out. Opens the
   * sign out confirm, which has its own wording for a guest.
   */
  function leaveAsGuest() {
    openModal({ type: "sign_out" });
  }

  /**
   * Copy server id to clipboard
   */
  function copyId() {
    navigator.clipboard.writeText(props.server.id);
  }

  /**
   * Open the server's Prot launch goals (S5b, contracts 16.3 L6h)
   */
  function openProtFunding() {
    openModal({
      type: "prot_server_goals",
      server: props.server,
    });
  }

  /**
   * Whether the server advertises Prot (the upstream config type has no
   * `prot`). Every member may look; the dialog gates pledging and the
   * owner's controls itself. Never in a Protected server, which has no goals
   * for single channels.
   */
  const protEnabled = () =>
    !props.server.protectedMode &&
    parseProtFeature(
      (client().configuration?.features as { prot?: unknown } | undefined)
        ?.prot,
    ).enabled;

  /**
   * Determine whether we can invite others to any channels
   */
  const permissionInviteOthers = () => !!pickInviteChannel(props.server);

  /**
   * Whether the user has any friends to invite
   */
  const hasFriends = () =>
    client().users.find((user) => user.relationship === "Friend");

  /**
   * Determine whether we can edit our identity
   */
  const permissionEditIdentity = () =>
    props.server.havePermission("ChangeNickname") ||
    props.server.havePermission("ChangeAvatar");

  /**
   * Determine whether we can access settings
   */
  const permissionServerSettings = () =>
    props.server.owner?.self ||
    props.server.havePermission("AssignRoles") ||
    props.server.havePermission("BanMembers") ||
    props.server.havePermission("KickMembers") ||
    props.server.havePermission("ManageChannel") ||
    props.server.havePermission("ManageCustomisation") ||
    props.server.havePermission("ManageNicknames") ||
    props.server.havePermission("ManagePermissions") ||
    props.server.havePermission("ManageRole") ||
    props.server.havePermission("ManageServer") ||
    props.server.havePermission("ManageWebhooks") ||
    props.server.havePermission("ViewAuditLog");

  /**
   * Whether the signed-in user is a temporary guest
   */
  const viewerGuest = () => isGuestUser(client().user);

  /**
   * Whether to show the invite entries (never for a guest)
   */
  const canInvite = () => !viewerGuest() && permissionInviteOthers();

  /**
   * Whether to show the server settings entry (never for a guest)
   */
  const canOpenSettings = () => !viewerGuest() && permissionServerSettings();

  return (
    <ContextMenu>
      <Show when={props.server.unread}>
        <ContextMenuButton icon={MdMarkChatRead} onClick={markAsRead}>
          <Trans>Mark as read</Trans>
        </ContextMenuButton>
        <ContextMenuDivider />
      </Show>

      <Show when={!viewerGuest()}>
        <Show
          when={!state.notifications.isMuted(props.server)}
          fallback={
            <ContextMenuButton
              onClick={() =>
                state.notifications.setServerMute(props.server, undefined)
              }
              symbol={MdDoNotDisturbOff}
              _titleCase={false}
            >
              <Column gap="none">
                <Trans>Unmute Server</Trans>
                <Show
                  when={state.notifications.getServerMute(props.server)?.until}
                >
                  <Text class="label" size="small">
                    <Trans>
                      Muted until{" "}
                      <Time
                        format="datetime"
                        value={
                          state.notifications.getServerMute(props.server)!.until
                        }
                      />
                    </Trans>
                  </Text>
                </Show>
              </Column>
            </ContextMenuButton>
          }
        >
          <ContextMenuSubMenu
            onClick={() => state.notifications.setServerMute(props.server, {})}
            buttonContent={<Trans>Mute Server</Trans>}
            symbol={MdDoNotDisturbOn}
          >
            <For
              each={
                [
                  [15, <Trans>For 15 minutes</Trans>],
                  [60, <Trans>For 1 hour</Trans>],
                  [180, <Trans>For 3 hours</Trans>],
                  [480, <Trans>For 8 hours</Trans>],
                  [1440, <Trans>For 24 hours</Trans>],
                  [undefined, <Trans>Until I turn it back on</Trans>],
                ] as const
              }
            >
              {([timeMin, i18n]) => (
                <ContextMenuButton
                  onClick={() =>
                    state.notifications.setServerMute(props.server, {
                      until: timeMin
                        ? +dayjs().add(timeMin, "minutes")
                        : undefined,
                    })
                  }
                  _titleCase={false}
                >
                  {i18n}
                </ContextMenuButton>
              )}
            </For>
          </ContextMenuSubMenu>
        </Show>

        <ContextMenuSubMenu
          symbol={MdNotificationSettings}
          buttonContent={<Trans>Notifications</Trans>}
        >
          <ContextMenuButton
            icon={MdNotificationsActive}
            onClick={() => state.notifications.setServer(props.server, "all")}
            actionSymbol={
              state.notifications.computeForServer(props.server) === "all"
                ? MdRadioButtonChecked
                : MdRadioButtonUnchecked
            }
          >
            <Trans>All Messages</Trans>
          </ContextMenuButton>
          <ContextMenuButton
            icon={MdAlternateEmail}
            onClick={() =>
              state.notifications.setServer(props.server, "mention")
            }
            actionSymbol={
              state.notifications.computeForServer(props.server) === "mention"
                ? MdRadioButtonChecked
                : MdRadioButtonUnchecked
            }
          >
            <Trans>Mentions Only</Trans>
          </ContextMenuButton>
          <ContextMenuButton
            icon={MdNotificationsOff}
            onClick={() => state.notifications.setServer(props.server, "none")}
            actionSymbol={
              state.notifications.computeForServer(props.server) === "none"
                ? MdRadioButtonChecked
                : MdRadioButtonUnchecked
            }
          >
            <Trans>None</Trans>
          </ContextMenuButton>
        </ContextMenuSubMenu>
        <ContextMenuDivider />
      </Show>

      <Show when={canInvite() && hasFriends()}>
        <ContextMenuButton icon={MdGroupAdd} onClick={inviteFriend}>
          <Trans>Invite a friend</Trans>
        </ContextMenuButton>
      </Show>
      <Show when={canInvite()}>
        <ContextMenuButton icon={MdPersonAdd} onClick={createInvite}>
          <Trans>Create invite</Trans>
        </ContextMenuButton>
      </Show>
      <Show when={permissionEditIdentity()}>
        <ContextMenuButton icon={MdFace} onClick={editIdentity}>
          <Trans>Edit your identity</Trans>
        </ContextMenuButton>
      </Show>
      <Show when={canOpenSettings()}>
        <ContextMenuButton icon={MdSettings} onClick={openSettings}>
          <Trans>Open server settings</Trans>
        </ContextMenuButton>
      </Show>
      <Show when={protEnabled()}>
        <ContextMenuButton symbol={MdToll} onClick={openProtFunding}>
          <Trans>Protected channel funding</Trans>
        </ContextMenuButton>
      </Show>
      <Show
        when={
          canInvite() ||
          permissionEditIdentity() ||
          canOpenSettings() ||
          protEnabled()
        }
      >
        <ContextMenuDivider />
      </Show>

      <ContextMenuButton icon={MdReport} onClick={report} destructive>
        <Trans>Report server</Trans>
      </ContextMenuButton>
      <Show when={!props.server.owner?.self}>
        <Show
          when={viewerGuest()}
          fallback={
            <ContextMenuButton icon={MdLogout} onClick={leave} destructive>
              <Trans>Leave server</Trans>
            </ContextMenuButton>
          }
        >
          <ContextMenuButton icon={MdLogout} onClick={leaveAsGuest} destructive>
            <Trans>Leave as guest</Trans>
          </ContextMenuButton>
        </Show>
      </Show>

      <Show when={state.settings.getValue("advanced:copy_id")}>
        <ContextMenuDivider />
        <ContextMenuButton icon={MdBadge} onClick={copyId}>
          <Trans>Copy server ID</Trans>
        </ContextMenuButton>
      </Show>
    </ContextMenu>
  );
}
