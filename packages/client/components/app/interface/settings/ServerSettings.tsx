import {
  BiSolidBookContent,
  BiSolidEnvelope,
  BiSolidExtension,
  BiSolidFlagAlt,
  BiSolidGroup,
  BiSolidHappyBeaming,
  BiSolidInfoCircle,
  BiSolidLock,
  BiSolidMusic,
  BiSolidSticker,
  BiSolidTrash,
  BiSolidUserX,
} from "solid-icons/bi";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { Server } from "stoat.js";

import { useClient, useUser } from "@revolt/client";
import { TextWithEmoji } from "@revolt/markdown";
import { useModals } from "@revolt/modal";
import { ColouredText } from "@revolt/ui";

import { SettingsConfiguration } from ".";
import { ChannelPermissionsEditor } from "./channel/permissions/ChannelPermissionsEditor";
import Overview from "./server/Overview";
import {
  ProtectedChannels,
  protectedChannelsEntryShown,
} from "./server/ProtectedChannels";
import { AppsList } from "./server/apps/AppsList";
import { AuditLogPage } from "./server/auditLog/AuditLogPage";
import { ListServerBans } from "./server/bans/ListBans";
import { EmojiList } from "./server/emojis/EmojiList";
import { ListServerInvites } from "./server/invites/ListServerInvites";
import { ProtectedServerPage } from "./server/protected/ProtectedServerPage";
import { serverPageShown } from "./server/protected/protectedServerView";
import { ServerRoleEditor } from "./server/roles/ServerRoleEditor";
import { ServerRoleOverview } from "./server/roles/ServerRoleOverview";
import { SoundboardList } from "./server/soundboard/SoundboardList";
import { StickerList } from "./server/stickers/StickerList";
import { BackCard } from "./user/_AccountCard";

const Config: SettingsConfiguration<Server> = {
  /**
   * Page titles
   * @param key
   */
  title(ctx, key) {
    const { t } = useLingui();

    if (key.startsWith("roles/")) {
      if (key === "roles/default") return t`Default Permissions`;

      return ctx.context.roles.get(key.substring(6))?.name ?? "";
    }

    return ctx.entries
      .flatMap((category) => category.entries)
      .find((entry) => entry.id === key)?.title as string;
  },

  /**
   * Render the current server settings page
   */
  // we take care of the reactivity ourselves
  /* eslint-disable solid/components-return-once */
  render(props, server) {
    const id = props.page();

    if (!server.$exists) {
      useModals().pop();
      return null;
    }

    if (id?.startsWith("roles/")) {
      if (id === "roles/default") {
        return (
          <ChannelPermissionsEditor type="server_default" context={server} />
        );
      }

      return <ServerRoleEditor context={server} roleId={id.substring(6)} />;
    }

    switch (id) {
      case "overview":
        return <Overview server={server} />;
      case "emojis":
        return <EmojiList server={server} />;
      case "stickers":
        return <StickerList server={server} />;
      case "soundboard":
        return <SoundboardList server={server} />;
      case "apps":
        // A Protected server takes no bots
        return serverPageShown(server) ? null : <AppsList server={server} />;
      case "roles":
        return <ServerRoleOverview context={server} />;
      case "invites":
        return <ListServerInvites server={server} />;
      case "bans":
        return <ListServerBans server={server} />;
      case "audit_log":
        return <AuditLogPage server={server} />;
      case "protected_channels":
        // S2-D42: the page re-checks the owner itself.
        return <ProtectedChannels server={server} />;
      case "protected_server":
        // The page checks the server and the owner itself.
        return <ProtectedServerPage server={server} />;

      default:
        return null;
    }
  },
  /* eslint-enable solid/components-return-once */

  /**
   * Generate list of categories / entries for server settings
   * @returns List
   */
  list(server, onClose) {
    const user = useUser();
    const client = useClient();
    const { openModal } = useModals();

    return {
      context: server,
      prepend: <BackCard onClose={onClose} />,
      entries: [
        {
          title: <TextWithEmoji content={server.name} />,
          entries: [
            {
              id: "overview",
              icon: <BiSolidInfoCircle size={20} />,
              title: <Trans>Overview</Trans>,
            },
          ],
        },
        {
          hidden: !server.havePermission("ManageCustomisation"),
          title: <Trans>Customization</Trans>,
          entries: [
            {
              id: "emojis",
              icon: <BiSolidHappyBeaming size={20} />,
              title: <Trans>Emojis</Trans>,
            },
            {
              id: "stickers",
              icon: <BiSolidSticker size={20} />,
              title: <Trans>Stickers</Trans>,
            },
            {
              id: "soundboard",
              icon: <BiSolidMusic size={20} />,
              title: <Trans>Soundboard</Trans>,
            },
          ],
        },
        {
          // Matches the backend gate on POST /bots/<id>/invite, which refuses
          // every bot in a Protected server.
          hidden:
            !server.havePermission("ManageServer") || serverPageShown(server),
          title: <Trans>Apps</Trans>,
          entries: [
            {
              id: "apps",
              icon: <BiSolidExtension size={20} />,
              title: <Trans>Apps</Trans>,
            },
          ],
        },
        {
          hidden:
            !server.havePermission("ManageServer") &&
            !server.havePermission("BanMembers") &&
            !server.havePermission("ViewAuditLog"),
          title: <Trans>User Management</Trans>,
          entries: [
            {
              hidden: true,
              id: "members",
              icon: <BiSolidGroup size={20} />,
              title: <Trans>Members</Trans>,
            },
            {
              hidden: !(
                server.havePermission("ManageRole") ||
                server.havePermission("ManagePermissions")
              ),
              id: "roles",
              icon: <BiSolidFlagAlt size={20} />,
              title: <Trans>Roles</Trans>,
            },
            {
              hidden: !server.havePermission("ManageServer"),
              id: "invites",
              icon: <BiSolidEnvelope size={20} />,
              title: <Trans>Invites</Trans>,
            },
            {
              hidden: !server.havePermission("BanMembers"),
              id: "bans",
              icon: <BiSolidUserX size={20} />,
              title: <Trans>Bans</Trans>,
            },
            {
              hidden: !server.havePermission("ViewAuditLog"),
              id: "audit_log",
              icon: <BiSolidBookContent size={20} />,
              title: <Trans>Audit Log</Trans>,
            },
          ],
        },
        // A Protected server has a page of its own instead
        serverPageShown(server)
          ? {
              title: <Trans>Protected server</Trans>,
              entries: [
                {
                  id: "protected_server",
                  icon: <BiSolidLock size={20} />,
                  title: <Trans>Protected server</Trans>,
                },
              ],
            }
          : {
              // S2-D42: the server owner only, once a channel is protected.
              hidden: !protectedChannelsEntryShown({
                ownerId: server.ownerId,
                selfId: user()?.id,
                protectedCount: server.channels.filter((channel) =>
                  client().isProtectedChannel(channel.id),
                ).length,
              }),
              title: <Trans>Protected channels</Trans>,
              entries: [
                {
                  id: "protected_channels",
                  icon: <BiSolidLock size={20} />,
                  title: <Trans>Protected channels</Trans>,
                },
              ],
            },
        {
          // The page of a Protected server has its own, with what goes
          hidden: !(server.ownerId === user()?.id) || serverPageShown(server),
          entries: [
            {
              icon: (
                <BiSolidTrash size={20} color="var(--md-sys-color-error)" />
              ),
              title: (
                <ColouredText colour="var(--md-sys-color-error)">
                  <Trans>Delete Server</Trans>
                </ColouredText>
              ),
              /**
               * Handle server deletion request
               */
              onClick() {
                openModal({
                  type: "delete_server",
                  server,
                });
              },
            },
          ],
        },
      ],
    };
  },
};

export default Config;

export type ServerSettingsProps = {
  /**
   * Server
   */
  server: Server;
};
