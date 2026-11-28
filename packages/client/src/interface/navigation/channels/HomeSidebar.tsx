import { Match, Show, Switch, createMemo, splitProps } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { VirtualContainer } from "@minht11/solid-virtual-container";
import { Channel } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { ChannelContextMenu, UserContextMenu } from "@revolt/app";
import { useClient } from "@revolt/client";
import { voiceChannelOf } from "@revolt/client/voicePresence";
import { TextWithEmoji } from "@revolt/markdown";
import { useModals } from "@revolt/modal";
import { useLocation, useNavigate } from "@revolt/routing";
import { incomingCall } from "@revolt/rtc";
import { type State, useState } from "@revolt/state";
import {
  Avatar,
  Deferred,
  MenuButton,
  OverflowingText,
  Tooltip,
  UserStatus,
  iconSize,
  isSlogaStaff,
  typography,
  unreadTone,
  usePresenceText,
} from "@revolt/ui";
import { DisplayName } from "@revolt/ui/components/features/DisplayName";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import MdClose from "@material-design-icons/svg/outlined/close.svg?component-solid";

import { useDevice } from "@revolt/common";
import {
  chatWindowsMode,
  routeConversation,
  routeFriends,
} from "../../../../components/chatWindows/openConversation";
import { SlogaWordmark } from "../../Home";
import { SidebarBase } from "./common";

interface Props {
  /**
   * Ordered list of conversations
   */
  conversations: () => Channel[];

  /**
   * Current channel ID
   */
  channelId?: string;

  /**
   * Open the saved notes channel
   */
  openSavedNotes: (
    navigate?: ReturnType<typeof useNavigate>,
  ) => string | undefined;
}

/**
 * Display home navigation and conversations
 */
export const HomeSidebar = (props: Props) => {
  const { t } = useLingui();
  const client = useClient();
  const state = useState();
  const navigate = useNavigate();
  const location = useLocation();
  const { openModal } = useModals();
  const { isMobile } = useDevice();

  const savedNotesChannelId = createMemo(() => props.openSavedNotes());

  let scrollTargetElement!: HTMLDivElement;

  const pendingRequests = createMemo(() => {
    return client().users.filter((user) => user.relationship === "Incoming")
      .length;
  });

  return (
    <SidebarBase
      class="channel_bar home"
      style={{
        "--md-sys-color-primary-container": "#FF8A00",
        "--md-sys-color-on-primary-container": "#ffffff",
      }}
    >
      <div ref={scrollTargetElement} use:invisibleScrollable>
        <List>
          <SidebarTitle href="/app">
            <SlogaWordmark height={28} />
          </SidebarTitle>

          <div style={{ height: "5px" }} />

          <MenuButton
            href="/friends"
            onClick={(e: MouseEvent) =>
              chatModeClick(e, state, () =>
                routeFriends(state, () => navigate("/friends")),
              )
            }
            size="normal"
            icon={<Symbol>group</Symbol>}
            attention={location.pathname === "/friends" ? "selected" : "normal"}
          >
            <ButtonTitle>
              <Trans>Friends</Trans>
              <div style={{ flex: "1 1 auto" }} />
              <Show when={pendingRequests()}>
                <PendingBadge>{pendingRequests()} requests</PendingBadge>
              </Show>
            </ButtonTitle>
          </MenuButton>

          <div style={{ height: "5px" }} />

          <Switch
            fallback={
              <MenuButton
                size="normal"
                attention={"normal"}
                icon={<Symbol>note_stack</Symbol>}
                onClick={() => props.openSavedNotes(navigate)}
              >
                <ButtonTitle>
                  <Trans>Saved Notes</Trans>
                </ButtonTitle>
              </MenuButton>
            }
          >
            <Match when={savedNotesChannelId()}>
              <MenuButton
                href={`/channel/${savedNotesChannelId()}`}
                size="normal"
                icon={<Symbol>note_stack</Symbol>}
                attention={
                  props.channelId && savedNotesChannelId() === props.channelId
                    ? "selected"
                    : "normal"
                }
              >
                <ButtonTitle>
                  <Trans>Saved Notes</Trans>
                </ButtonTitle>
              </MenuButton>
            </Match>
          </Switch>

          <Category>
            Direct Messages
            <a
              class={css({ cursor: "pointer" })}
              onClick={() =>
                openModal({
                  type: "create_group",
                  client: client(),
                })
              }
              use:floating={{
                tooltip: {
                  placement: "right",
                  content: t`Create a new group`,
                },
              }}
            >
              <Symbol size={20} marginTop="2px">
                add
              </Symbol>
            </a>
          </Category>

          <Deferred>
            <VirtualContainer
              items={props.conversations()}
              scrollTarget={scrollTargetElement}
              itemSize={{ height: 48 }}
            >
              {(item) => (
                <div
                  style={{
                    ...item.style,
                    width: "100%",
                    "padding-block": "3px",
                  }}
                >
                  <Entry
                    // @ts-expect-error missing type on Entry
                    role="listitem"
                    tabIndex={item.tabIndex}
                    channel={item.item}
                    active={item.item.id === props.channelId}
                    isMobile={isMobile}
                  />
                </div>
              )}
            </VirtualContainer>
          </Deferred>
        </List>
      </div>
    </SidebarBase>
  );
};

/**
 * In chat-windows mode, a plain left click on a sidebar link runs `open`
 * instead of following the link. Otherwise, and for clicks the router would
 * also leave alone (modified, non-primary, already handled), the link's own
 * navigation runs exactly as before.
 */
function chatModeClick(e: MouseEvent, state: State, open: () => void) {
  if (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.altKey ||
    e.ctrlKey ||
    e.shiftKey ||
    !chatWindowsMode(state)
  ) {
    return;
  }

  e.preventDefault();
  open();
}

/**
 * Sidebar title
 */
const SidebarTitle = styled("a", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    paddingBlock: "calc(var(--gap-md) + 15px)",
    paddingInline: "var(--gap-md)",
    cursor: "pointer",
    borderRadius: "var(--borderRadius-md)",
    transition: "var(--transitions-fast) background",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-high)",
    },

    ...typography.raw({ class: "title" }),
  },
});

/**
 * Button title
 */
const ButtonTitle = styled("div", {
  base: {
    gap: "var(--gap-md)",
    height: "100%",
    display: "flex",
    alignItems: "center",
  },
});

const PendingBadge = styled("div", {
  base: {
    ...typography.raw({ class: "label", size: "small" }),
    padding: "var(--gap-sm) var(--gap-md)",
    color: "var(--md-sys-color-on-error)",
    background: "var(--md-sys-color-error)",
    borderRadius: "var(--borderRadius-md)",
  },
});

const Category = styled("div", {
  base: {
    display: "flex",
    paddingInline: "var(--gap-lg)",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: "calc(var(--gap-xl) - 5px)",
    paddingBottom: "var(--gap-md)",

    ...typography.raw({ class: "label", size: "small" }),
    fontSize: "13px",
  },
});

/**
 * Styles required to correctly display name and status
 */
const NameStatusStack = styled("div", {
  base: {
    height: "100%",
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
  },
});

/**
 * Single conversation entry
 */
function Entry(
  props: { channel: Channel; active: boolean; isMobile: boolean } /*& Omit<
    ComponentProps<typeof Link>,
    "href"
  >*/,
) {
  const [local, remote] = splitProps(props, ["channel", "active", "isMobile"]);

  const { t } = useLingui();
  const presence = usePresenceText();
  const { openModal } = useModals();
  const client = useClient();
  const state = useState();
  const navigate = useNavigate();

  /**
   * Whether this conversation has a call ringing us right now
   */
  const ringing = () => incomingCall()?.channel.id === local.channel.id;

  /**
   * Whether the person on the other end of this DM is sitting in a call.
   *
   * Same purpose as the friends list: you can see not to ring someone who is
   * already talking to people. Only calls in channels we can see count — see
   * `voiceChannelOf` for what that misses.
   */
  const inVoice = createMemo(() => {
    const recipient = local.channel.recipient;
    return !!recipient && !!voiceChannelOf(client(), recipient.id);
  });

  /**
   * Determine user status if present
   */
  const status = () => {
    if (ringing()) return t`Incoming Call`;
    // Below a call ringing US, but above everything else: a broadcast or a
    // custom status does not change whether it is a good moment to call.
    if (inVoice()) return t`Voice`;
    const activity = local.channel.recipient?.activity;
    if (activity) return t`Playing ${activity.name}`;
    return local.channel.recipient?.statusMessage(presence.label);
  };

  return (
    <MenuButton
      {...remote}
      href={`/channel/${local.channel.id}`}
      onClick={(e: MouseEvent) => {
        const id = local.channel.id;
        chatModeClick(e, state, () =>
          routeConversation(state, id, () => navigate(`/channel/${id}`)),
        );
      }}
      size="normal"
      alert={
        (!local.active && ringing()) ||
        (!local.active &&
          local.channel.unread &&
          // A zero count means the server never supplied one — fall back to
          // the plain dot rather than rendering a "0"
          (local.channel.unreadCount || true))
      }
      alertTone={
        // Every message in a DM or group is addressed to you, so they take
        // the mention badge (and its count), as the server rail already does
        local.channel.type === "DirectMessage" || local.channel.type === "Group"
          ? "mention"
          : unreadTone(
              local.channel.mentions?.size ?? 0,
              local.channel.unreadHasAttachments,
            )
      }
      attention={
        local.active
          ? "selected"
          : ringing()
            ? "active"
            : local.channel.muted
              ? "muted"
              : local.channel.unread
                ? "active"
                : "normal"
      }
      icon={
        <Switch>
          <Match when={local.channel.type === "Group"}>
            <Avatar
              size={32}
              shape="rounded-square"
              fallback={local.channel.name}
              src={local.channel.iconURL}
              primaryContrast
            />
          </Match>
          <Match when={local.channel.type === "DirectMessage"}>
            <Avatar
              size={32}
              src={local.channel.iconURL}
              holepunch="bottom-right"
              overlay={
                <UserStatus.Graphic
                  status={local.channel?.recipient?.presence}
                />
              }
            />
          </Match>
        </Switch>
      }
      actions={
        <Show when={!local.isMobile}>
          <a
            onClick={(e) => {
              e.preventDefault();
              openModal({
                type: "delete_channel",
                channel: local.channel,
              });
            }}
          >
            <MdClose {...iconSize("18px")} />
          </a>
        </Show>
      }
      use:floating={{
        contextMenu: () =>
          local.channel.type === "DirectMessage" ? (
            <UserContextMenu
              user={local.channel.recipient!}
              channel={local.channel}
            />
          ) : (
            <ChannelContextMenu channel={local.channel} />
          ),
      }}
    >
      <NameStatusStack>
        <Switch>
          <Match when={local.channel.type === "Group"}>
            <OverflowingText>
              <TextWithEmoji content={local.channel.name!} />
            </OverflowingText>
            <span class={typography({ class: "_status" })}>
              {/* <Plural
                  value={local.channel.recipientIds.size}
                  one="# Member"
                  other="# Members"
                /> */}
              {local.channel.recipientIds.size}{" "}
              {local.channel.recipientIds.size > 1 ? `Members` : "Member"}
            </span>
          </Match>
          <Match when={local.channel.type === "DirectMessage"}>
            <OverflowingText>
              <DisplayName
                user={local.channel.recipient}
                name={local.channel.recipient?.displayName ?? ""}
                brand={isSlogaStaff(local.channel.recipient)}
              />
            </OverflowingText>
            <Show when={status()}>
              <Tooltip
                content={() => <TextWithEmoji content={status()!} />}
                placement="top-start"
                aria={status()!}
              >
                <OverflowingText class={typography({ class: "_status" })}>
                  <TextWithEmoji content={status()!} />
                </OverflowingText>
              </Tooltip>
            </Show>
          </Match>
        </Switch>
      </NameStatusStack>
    </MenuButton>
  );
}

/**
 * Inner scrollable list
 * We fix the width in order to prevent scrollbar from moving stuff around
 */
const List = styled("div", {
  base: {
    paddingLeft: "var(--gap-md)",
    width: "var(--layout-width-channel-sidebar)",
  },
});
