import {
  Accessor,
  For,
  JSX,
  Show,
  createMemo,
  createSignal,
  onMount,
} from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { Channel, Server, User } from "stoat.js";
import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { allowsDonationLinks, useClientLifecycle } from "@revolt/client";
import { useDevice } from "@revolt/common";
import { KeybindAction, createKeybind } from "@revolt/keybinds";
import { useModals } from "@revolt/modal";
import { useNavigate, useSmartParams } from "@revolt/routing";
import { useState } from "@revolt/state";
import {
  LAYOUT_SECTIONS,
  SERVER_RAIL_EXPANDED_DEFAULT,
} from "@revolt/state/stores/Layout";
import {
  Avatar,
  Column,
  SupportSlogaIcon,
  Text,
  Time,
  Unreads,
  UserStatus,
  iconSize,
  isSlogaStaff,
  slogaBurstKeyframes,
  unreadHolepunch,
  unreadTone,
  usePresenceText,
} from "@revolt/ui";
import { DisplayName } from "@revolt/ui/components/features/DisplayName";

import MdAdd from "@material-design-icons/svg/filled/add.svg?component-solid";
import MdChevronRight from "@material-design-icons/svg/filled/chevron_right.svg?component-solid";
import MdExplore from "@material-design-icons/svg/filled/explore.svg?component-solid";
import MdGroup from "@material-design-icons/svg/filled/group.svg?component-solid";
import MdSettings from "@material-design-icons/svg/filled/settings.svg?component-solid";

import {
  routeConversation,
  routeFriends,
} from "../../../../components/chatWindows/openConversation";
import { Tooltip } from "../../../../components/ui/components/floating";
import { Draggable } from "../../../../components/ui/components/utils/Draggable";

import { UserMenu } from "./UserMenu";

interface Props {
  /**
   * Ordered server list
   */
  orderedServers: Server[];

  /**
   * Set server ordering
   * @param ids List of IDs
   */
  setServerOrder: (ids: string[]) => void;

  /**
   * Unread conversations list
   */
  unreadConversations: Channel[];

  /**
   * Number of incoming friend requests (badge on the Friends entry)
   */
  pendingFriendRequests: number;

  /**
   * Current logged in user
   */
  user: User;

  /**
   * Selected server id
   */
  selectedServer: Accessor<string | undefined>;

  /**
   * Create or join server
   */
  onCreateOrJoinServer(): void;

  /**
   * Menu generator
   */
  menuGenerator: (target: Server | Channel) => JSX.Directives["floating"];
}

/**
 * Default expanded state of the rail (before the user toggles it).
 * Must be passed to every get/set/toggle call for the section key so the
 * store's "only store the contrary" behaviour stays consistent.
 * Exported so Sidebar reads the rail state with the same default when
 * deciding which shape the floating user bar takes.
 */
export const RAIL_EXPANDED_DEFAULT = SERVER_RAIL_EXPANDED_DEFAULT;

/**
 * Sloga brand palette for the standalone "O" mark — green core in the middle,
 * each satellite its own colour, clockwise from top. Kept local, mirroring the
 * loader (LoadingProgress) and wordmark (Home) which each redeclare it.
 */
const HOME_GREEN = "#27A163";
const HOME_DOT_COLORS = [
  "#3BB8ED",
  "#F5870D",
  "#CF2A27",
  "#E3CF1B",
  "#3BB8ED",
  "#F5870D",
  "#2B2BD8",
  "#C05FC8",
];

/** Geometry of the "O" mark in a 512 viewBox (static-mark proportions). */
const HOME_O = { center: 256, ring: 148, core: 52, ball: 44 };

/** One-shot burst length — a quick flourish when the button is clicked. */
const HOME_BURST_DURATION = "2400ms";

/**
 * Inject the home mark's resting + burst styles once. The @keyframes come from
 * the shared brand-motion curves (slogaBurstKeyframes), so this animates exactly
 * like the loader and wordmark; the base rules pin every satellite on the
 * resting ring so it looks like the static logo until `.playing` runs.
 */
let homeLogoStylesInjected = false;
function ensureHomeLogoStyles() {
  if (homeLogoStylesInjected || typeof document === "undefined") return;
  homeLogoStylesInjected = true;
  const el = document.createElement("style");
  el.setAttribute("data-sloga-home", "");
  el.textContent = `
${slogaBurstKeyframes("sloga-home", { core: HOME_O.core, ring: HOME_O.ring })}
.sloga-home-ball {
  transform-box: view-box;
  transform-origin: ${HOME_O.center}px ${HOME_O.center}px;
  transform: rotate(var(--sloga-ball-angle)) translateY(-${HOME_O.ring}px);
}
.sloga-home-core {
  transform-box: view-box;
  transform-origin: ${HOME_O.center}px ${HOME_O.center}px;
}
.sloga-home-ball.playing {
  will-change: transform;
  animation: sloga-home-ball ${HOME_BURST_DURATION} linear 1;
}
.sloga-home-core.playing {
  animation: sloga-home-core ${HOME_BURST_DURATION} linear 1;
}
@media (prefers-reduced-motion: reduce) {
  .sloga-home-ball.playing, .sloga-home-core.playing { animation: none; }
}`;
  document.head.appendChild(el);
}

/**
 * The Sloga "O" mark sized for the rail. At rest it's the static logo; when the
 * parent flips `playing` (on click of the Home button) it plays the brand's
 * one-shot burst — balls unwind into the core, the core gulps, then they burst
 * back out to reform the ring — and calls `onDone` when the animation finishes.
 */
function HomeLogo(props: {
  size: number;
  playing: boolean;
  onDone: () => void;
}) {
  onMount(ensureHomeLogoStyles);

  return (
    <svg
      viewBox="0 0 512 512"
      width={props.size}
      height={props.size}
      role="img"
      aria-label="Home"
    >
      {/* eslint-disable-next-line solid/prefer-for -- HOME_DOT_COLORS is a
          module-level constant; nothing here is reactive. */}
      {HOME_DOT_COLORS.map((fill, i) => (
        <circle
          class="sloga-home-ball"
          classList={{ playing: props.playing }}
          cx={HOME_O.center}
          cy={HOME_O.center}
          r={HOME_O.ball}
          fill={fill}
          style={{ "--sloga-ball-angle": `${i * 45}deg` }}
        />
      ))}
      <circle
        class="sloga-home-core"
        classList={{ playing: props.playing }}
        cx={HOME_O.center}
        cy={HOME_O.center}
        r={HOME_O.core}
        fill={HOME_GREEN}
        onAnimationEnd={() => props.onDone()}
      />
    </svg>
  );
}

/**
 * Server list sidebar component
 */
export const ServerList = (props: Props) => {
  const state = useState();
  const navigate = useNavigate();
  const device = useDevice();
  const params = useSmartParams();
  const presence = usePresenceText();
  const { openModal } = useModals();
  const { lifecycle } = useClientLifecycle();

  /**
   * A guest is tied to one server: the rail keeps the server entries,
   * Settings, the avatar and the width toggle, and drops the rest
   */
  const guest = () => lifecycle.isGuestSession();

  /**
   * Unread conversations, read several times per render below; the prop
   * re-runs the full ordering and filter on every read
   */
  const unreadConversations = createMemo(() => props.unreadConversations);

  /**
   * Rail links keep their href, so in main-window mode the link navigates
   * as before and middle-click / open-in-new-tab still work. Only when the
   * click is routed to a chat window is the link's navigation cancelled.
   */
  const routeLink = (
    event: MouseEvent,
    route: (fallback: () => void) => void,
  ) => {
    let routed = true;
    route(() => (routed = false));
    if (routed) event.preventDefault();
  };

  /**
   * Whether the rail is expanded to show text labels.
   *
   * Forced collapsed on phone layouts (the whole nav becomes a full-screen
   * overlay there, so a wide rail would squeeze the channel list).
   */
  const railExpanded = () =>
    device.layout() !== "phone" &&
    state.layout.getSectionState(
      LAYOUT_SECTIONS.SERVER_RAIL_EXPANDED,
      RAIL_EXPANDED_DEFAULT,
    );

  const navigateServer = (byOffset: number) => {
    const serverId = props.selectedServer();
    if (serverId == null && props.orderedServers.length) {
      if (byOffset === 1) {
        navigate(`/server/${props.orderedServers[0].id}`);
      } else {
        navigate(
          `/server/${props.orderedServers[props.orderedServers.length - 1].id}`,
        );
      }
      return;
    }

    const currentServerIndex = props.orderedServers.findIndex(
      (server) => server.id === serverId,
    );

    const nextIndex = currentServerIndex + byOffset;

    if (nextIndex === -1) {
      // A guest has no Home to go to
      if (guest()) return;
      return navigate("/app");
    }

    // this will wrap the index around
    const nextServer = props.orderedServers.at(
      nextIndex % props.orderedServers.length,
    );

    if (nextServer) {
      navigate(`/server/${nextServer.id}`);
    }
  };

  createKeybind(KeybindAction.NAVIGATION_SERVER_UP, () => navigateServer(-1));
  createKeybind(KeybindAction.NAVIGATION_SERVER_DOWN, () => navigateServer(1));

  // Ref for floating menu
  const [menuButton, setMenuButton] = createSignal<HTMLDivElement>();

  // Home button's one-shot brand animation, fired when the button is clicked
  // (which also navigates home — the rail stays mounted so it plays through).
  const [homePlaying, setHomePlaying] = createSignal(false);
  const playHome = () => {
    if (homePlaying()) return;
    // Respect users who'd rather not see motion.
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      return;
    setHomePlaying(true);
  };

  return (
    <ServerListBase expanded={railExpanded()}>
      <div use:invisibleScrollable={{ direction: "y", class: listBase() }}>
        <Show when={!guest()}>
          <Tooltip placement="right" content="Home">
            <a
              class={entryContainer({ expanded: railExpanded() })}
              href="/app"
              onClick={playHome}
            >
              <HomeLogo
                size={42}
                playing={homePlaying()}
                onDone={() => setHomePlaying(false)}
              />
              <Show when={railExpanded()}>
                <RailLabel>Home</RailLabel>
              </Show>
            </a>
          </Tooltip>
        </Show>
        {/* Unread DMs and groups sit right under Home, where they are seen */}
        <For each={unreadConversations().slice(0, 9)}>
          {(conversation) => (
            <Tooltip placement="right" content={conversation.displayName}>
              <a
                class={entryContainer({
                  indicator:
                    params().channelId === conversation.id
                      ? "selected"
                      : undefined,
                  expanded: railExpanded(),
                })}
                use:floating={props.menuGenerator(conversation)}
                href={`/channel/${conversation.id}`}
                onClick={(event) =>
                  routeLink(event, (fallback) =>
                    routeConversation(state, conversation.id, fallback),
                  )
                }
              >
                <Avatar
                  size={42}
                  src={conversation.iconURL}
                  holepunch={unreadHolepunch(
                    conversation.unreadCount,
                    conversation.unread,
                    "mention",
                  )}
                  overlay={
                    <>
                      <Show when={conversation.unread}>
                        {/* Every message in a DM or group is addressed to
                            you, so these always take the mention colour */}
                        <Unreads.Graphic
                          count={conversation.unreadCount}
                          tone="mention"
                          unread
                        />
                      </Show>
                    </>
                  }
                  fallback={
                    conversation.type === "Group" ? (
                      <MdGroup />
                    ) : (
                      (conversation.name ?? conversation.recipient?.username)
                    )
                  }
                  interactive
                />
                <Show when={railExpanded()}>
                  <RailLabel>{conversation.displayName}</RailLabel>
                </Show>
              </a>
            </Tooltip>
          )}
        </For>
        <Show when={unreadConversations().length > 9}>
          <a class={entryContainer({ expanded: railExpanded() })} href={`/`}>
            <Avatar
              size={42}
              fallback={<>+{unreadConversations().length - 9}</>}
            />
            <Show when={railExpanded()}>
              <RailLabel>{unreadConversations().length - 9} more</RailLabel>
            </Show>
          </a>
        </Show>
        <Show when={!guest()}>
          <Tooltip placement="right" content="Friends">
            <a
              class={entryContainer({ expanded: railExpanded() })}
              href="/friends"
              onClick={(event) =>
                routeLink(event, (fallback) => routeFriends(state, fallback))
              }
            >
              <Avatar
                size={42}
                fallback={<MdGroup />}
                holepunch={unreadHolepunch(
                  props.pendingFriendRequests,
                  props.pendingFriendRequests > 0,
                  "mention",
                )}
                overlay={
                  <Show when={props.pendingFriendRequests > 0}>
                    {/* A pending request is a call to action, so it keeps the
                        mention colour rather than the plain unread one. */}
                    <Unreads.Graphic
                      count={props.pendingFriendRequests}
                      tone="mention"
                      unread
                    />
                  </Show>
                }
                interactive
              />
              <Show when={railExpanded()}>
                <RailLabel>Friends</RailLabel>
              </Show>
            </a>
          </Tooltip>
        </Show>
        <Tooltip placement="right" content="Settings">
          <a
            class={entryContainer({ expanded: railExpanded() })}
            onClick={() => openModal({ type: "settings", config: "user" })}
          >
            <Avatar size={42} fallback={<MdSettings />} interactive />
            <Show when={railExpanded()}>
              <RailLabel>Settings</RailLabel>
            </Show>
          </a>
        </Tooltip>
        <Tooltip
          placement="right"
          content={() => (
            <Column>
              <span>
                <DisplayName
                  user={props.user}
                  name={props.user.username}
                  brand={isSlogaStaff(props.user)}
                />
              </span>
              <Text class="label" size="small">
                {presence.pickerLabel(props.user.presence)}
              </Text>
              <Text class="label" size="small">
                {presence.pickerDescription(props.user.presence)}
              </Text>
            </Column>
          )}
          aria={props.user.username}
        >
          <a
            ref={setMenuButton}
            class={entryContainer({ expanded: railExpanded() })}
          >
            <Avatar
              size={42}
              src={props.user.avatarURL}
              holepunch={"bottom-right"}
              overlay={
                <UserStatus.Graphic status={props.user.presence} noTooltip />
              }
              interactive
            />
            <Show when={railExpanded()}>
              <RailUserText>
                <RailLabel>
                  <DisplayName
                    user={props.user}
                    name={props.user.displayName}
                    brand={isSlogaStaff(props.user)}
                  />
                </RailLabel>
                <RailSubLabel>
                  {props.user.username}#{props.user.discriminator}
                </RailSubLabel>
              </RailUserText>
            </Show>
          </a>
          <UserMenu anchor={menuButton} />
        </Tooltip>
        <Show when={device.layout() !== "phone"} fallback={<LineDivider />}>
          <DividerRow>
            <DividerLine />
            <ToggleButton
              type="button"
              expanded={railExpanded()}
              aria-label="Toggle sidebar width"
              onClick={() =>
                state.layout.toggleSectionState(
                  LAYOUT_SECTIONS.SERVER_RAIL_EXPANDED,
                  RAIL_EXPANDED_DEFAULT,
                )
              }
            >
              <MdChevronRight {...iconSize(20)} />
            </ToggleButton>
          </DividerRow>
        </Show>
        <Draggable
          type="servers"
          items={props.orderedServers}
          onChange={props.setServerOrder}
          //TODO - No channel ordering on mobile due to usability issue
          //Consider adding a way to enable reordering in user settings
          disabled={device.isMobile}
        >
          {(entry) => (
            <Tooltip
              placement="right"
              content={() => (
                <Column>
                  <Text class="label" size="large">
                    {entry.item.name}
                  </Text>{" "}
                  <Show when={state.notifications.isMuted(entry.item)}>
                    <Text class="label" size="small">
                      <Show
                        when={
                          state.notifications.getServerMute(entry.item)!.until
                        }
                        fallback={<Trans>Muted</Trans>}
                      >
                        <Trans>
                          Muted until{" "}
                          <Time
                            format="datetime"
                            value={
                              state.notifications.getServerMute(entry.item)!
                                .until
                            }
                          />
                        </Trans>
                      </Show>
                    </Text>
                  </Show>
                </Column>
              )}
              aria={entry.item.name}
            >
              <div
                class={entryContainer({
                  indicator:
                    props.selectedServer() === entry.item.id
                      ? "selected"
                      : entry.item.unread &&
                          !state.notifications.isMuted(entry.item)
                        ? "alert"
                        : undefined,
                  expanded: railExpanded(),
                })}
                use:floating={props.menuGenerator(entry.item)}
              >
                <a
                  class={entryLink({ expanded: railExpanded() })}
                  href={state.layout.getLastActiveServerPath(entry.item.id)}
                >
                  <Avatar
                    size={42}
                    src={entry.item.animatedIconURL ?? entry.item.iconURL}
                    holepunch={unreadHolepunch(
                      entry.item.mentions.length,
                      entry.item.unread &&
                        !state.notifications.isMuted(entry.item),
                      unreadTone(
                        entry.item.mentions.length,
                        entry.item.unreadHasAttachments,
                      ),
                    )}
                    holepunchBottomRight={entry.item.owner?.self === true}
                    overlay={
                      <>
                        <Show when={entry.item.owner?.self === true}>
                          <OwnerCrown />
                        </Show>
                        <Show
                          when={
                            entry.item.unread &&
                            !state.notifications.isMuted(entry.item)
                          }
                        >
                          {/* A server counts mentions, not messages: only
                              a mention badge shows a number (Unreads.tsx) */}
                          <Unreads.Graphic
                            count={entry.item.mentions.length}
                            tone={unreadTone(
                              entry.item.mentions.length,
                              entry.item.unreadHasAttachments,
                            )}
                            unread
                          />
                        </Show>
                      </>
                    }
                    fallback={entry.item.name}
                    interactive
                  />
                  <Show when={railExpanded()}>
                    <RailLabel>{entry.item.name}</RailLabel>
                  </Show>
                </a>
              </div>
            </Tooltip>
          )}
        </Draggable>
        <Show when={!guest()}>
          <Tooltip placement="right" content={"Create or join a server"}>
            <a
              class={entryContainer({ expanded: railExpanded() })}
              onClick={() => props.onCreateOrJoinServer()}
            >
              <Avatar size={42} fallback={<MdAdd />} />
              <Show when={railExpanded()}>
                <RailLabel>Create or join a server</RailLabel>
              </Show>
            </a>
          </Tooltip>
        </Show>
        <Show when={!guest()}>
          <Tooltip placement="right" content={"Find new servers to join"}>
            <a
              href={state.layout.getLastActiveDiscoverPath()}
              class={entryContainer({ expanded: railExpanded() })}
              // On phones the page opens in the content pane, which is slid
              // off-screen while this rail is showing
              onClick={() => state.appDrawer()?.setShown(true)}
            >
              <Avatar size={42} fallback={<MdExplore />} />
              <Show when={railExpanded()}>
                <RailLabel>Discover</RailLabel>
              </Show>
            </a>
          </Tooltip>
        </Show>
        {/* Hands out the supporter code, then opens Ko-fi. Hidden in Play and
            App Store builds, which may not link out to other payment methods.
            Hidden for a guest too. */}
        <Show when={allowsDonationLinks() && !guest()}>
          <Tooltip placement="right" content={"Support Sloga on Ko-fi"}>
            <a
              class={entryContainer({ expanded: railExpanded() })}
              onClick={() => openModal({ type: "support_sloga" })}
            >
              <SupportBubble>
                <SupportSlogaIcon size={30} />
              </SupportBubble>
              <Show when={railExpanded()}>
                <RailLabel tone="support">Support Sloga</RailLabel>
              </Show>
            </a>
          </Tooltip>
        </Show>
      </div>
      <Shadow>
        <div />
      </Shadow>
    </ServerListBase>
  );
};

/**
 * Gold crown badge for a server you own, drawn in the avatar's 32x32
 * viewBox and sat in its bottom-right cut-out (`holepunchBottomRight`)
 */
function OwnerCrown() {
  return (
    <g>
      <circle
        cx="27"
        cy="27"
        r="5"
        fill="var(--md-sys-color-surface-container-low)"
      />
      <polygon
        points="24.3,29.1 23.9,25.3 25.6,26.9 27,24.5 28.4,26.9 30.1,25.3 29.7,29.1"
        fill="#F5C542"
        stroke="#F5C542"
        stroke-width="0.5"
        stroke-linejoin="round"
      />
    </g>
  );
}

/**
 * Server list container
 */
const ServerListBase = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    flexShrink: 0,

    width: "56px",
    transition: "width var(--transitions-medium)",

    fill: "var(--md-sys-color-on-surface)",
  },
  variants: {
    expanded: {
      true: {
        width: "240px",
      },
      false: {},
    },
  },
  defaultVariants: {
    expanded: false,
  },
});

/**
 * Container around list of servers
 */
const listBase = cva({
  base: {
    flexGrow: 1,
  },
});

/**
 * Row wrapping the divider line and the expand/collapse toggle
 */
const DividerRow = styled("div", {
  base: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: "6px",
    margin: "6px 0",
    paddingLeft: "12px",
    paddingRight: "8px",
  },
});

/**
 * The divider line itself (grows to fill the row, up to the toggle)
 */
const DividerLine = styled("div", {
  base: {
    flexGrow: 1,
    height: "1px",
    background: "var(--md-sys-color-outline-variant)",
  },
});

/**
 * Expand / collapse toggle, sat at the right end of the divider
 */
const ToggleButton = styled("button", {
  base: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    padding: 0,

    border: "none",
    background: "transparent",
    cursor: "pointer",

    color: "var(--md-sys-color-on-surface-variant)",
    fill: "var(--md-sys-color-on-surface-variant)",
    transition: "var(--transitions-fast) color",

    "& svg": {
      transition: "var(--transitions-medium) transform",
    },

    "&:hover": {
      color: "var(--md-sys-color-on-surface)",
      fill: "var(--md-sys-color-on-surface)",
    },
  },
  variants: {
    expanded: {
      true: {
        "& svg": {
          transform: "rotate(180deg)",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    expanded: false,
  },
});

/**
 * Server entries
 */
const entryContainer = cva({
  base: {
    width: "56px",
    height: "56px",
    position: "relative",
    display: "grid",
    flexShrink: 0,
    placeItems: "center",
    // Href-less <a>: without this the expanded rail labels show the text
    // I-beam while the avatar next to them shows a pointer.
    cursor: "pointer",

    "&:before": {
      content: "' '",
      position: "absolute",
      width: "12px",
      height: "0px",
      transition: "var(--transitions-fast) all",
      left: "-8px",
      borderRadius: "4px",
      background: "var(--md-sys-color-on-surface)",
    },

    "&:hover:before": {
      height: "16px",
    },

    // Modern: lift the server icons off the rail. A drop-shadow filter, not
    // a box-shadow: the avatar is an SVG with a masked foreignObject, so a
    // box-shadow is clipped, while the filter follows the unread holepunch.
    _modern: {
      "& > svg, & a > svg": {
        filter: "drop-shadow(0 3px 6px rgb(0 0 0 / 0.4))",
      },
    },
  },
  variants: {
    indicator: {
      selected: {
        "&:before": {
          height: "32px !important",
        },
      },
      alert: {
        "&:before": {
          height: "8px",
        },
      },
    },
    expanded: {
      true: {
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-start",
        gap: "12px",
        paddingInline: "12px",
      },
      false: {},
    },
  },
  defaultVariants: {
    expanded: false,
  },
});

/**
 * Inner link for server entries (the draggable wrapper owns the indicator)
 */
const entryLink = cva({
  base: {
    display: "contents",
  },
  variants: {
    expanded: {
      true: {
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-start",
        gap: "12px",
        flexGrow: 1,
        minWidth: 0,
      },
      false: {},
    },
  },
  defaultVariants: {
    expanded: false,
  },
});

/**
 * Text label shown beside an avatar when the rail is expanded
 */
const RailLabel = styled("span", {
  base: {
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    textAlign: "start",

    fontSize: "14px",
    fontWeight: 500,
    color: "var(--md-sys-color-on-surface)",
  },
  variants: {
    tone: {
      // Brand orange, like the Support Sloga row in settings
      support: {
        color: "#FF8A00",
      },
    },
  },
});

/**
 * Orange-ringed circle behind the Support Sloga icon, the same size as an
 * avatar, so the entry stands out from the plain grey buttons above it
 */
const SupportBubble = styled("div", {
  base: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: "42px",
    height: "42px",
    borderRadius: "50%",
    background: "color-mix(in srgb, #FF8A00 16%, transparent)",
    boxShadow: "inset 0 0 0 1.5px color-mix(in srgb, #FF8A00 55%, transparent)",
    transition: "background var(--transitions-fast)",

    "a:hover > &": {
      background: "color-mix(in srgb, #FF8A00 28%, transparent)",
    },
  },
});

/**
 * Two-line text block for the logged-in user (name + username#discriminator)
 */
const RailUserText = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
  },
});

/**
 * Muted secondary label (the user's username#discriminator)
 */
const RailSubLabel = styled("span", {
  base: {
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",

    fontSize: "12px",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * Divider line between two lists
 */
const LineDivider = styled("div", {
  base: {
    height: "1px",
    flexShrink: 0,
    margin: "6px auto",
    width: "calc(100% - 24px)",
    background: "var(--md-sys-color-outline-variant)",
  },
});

/**
 * Shadow at the bottom of the list
 */
const Shadow = styled("div", {
  base: {
    height: 0,
    zIndex: 1,
    position: "relative",

    "& div": {
      height: "12px",
      marginTop: "-12px",
      position: "absolute",
      background:
        "linear-gradient(to bottom, transparent, var(--md-sys-color-surface-container-highest))",
    },
  },
});
