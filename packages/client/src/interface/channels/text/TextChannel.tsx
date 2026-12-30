import {
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";
import { decodeTime, ulid } from "ulid";

import { DraftMessages, Messages, ScheduledMessagesBar } from "@revolt/app";
import { TranslationPackHint } from "@revolt/app/interface/channels/text/TranslationPackHint";
import type { NewestOnScreenCheck } from "@revolt/app/interface/channels/text/newestOnScreen";
import { useClient } from "@revolt/client";
import { appLocked } from "@revolt/client/appLock";
import { isGuestUser } from "@revolt/client/guestPolicy";
import {
  readingEnded,
  voiceWithoutChat,
} from "@revolt/client/protectedServerNotice";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { useProtectedChannelOpen } from "@revolt/client/useProtectedChannel";
import { resolveCurrent } from "@revolt/common";
import { Keybind, KeybindAction, createKeybind } from "@revolt/keybinds";
import { useModals } from "@revolt/modal";
import { useNavigate, useSmartParams } from "@revolt/routing";
import { useState } from "@revolt/state";
import { LAYOUT_SECTIONS } from "@revolt/state/stores/Layout";
import {
  BelowFloatingHeader,
  Button,
  Header,
  NewMessages,
  Text,
  TypingIndicator,
  main,
  useLayoutSides,
} from "@revolt/ui";
import { VoiceChannelCallCardMount } from "@revolt/ui/components/features/voice/callCard/VoiceCallCard";
import { SlideState } from "@revolt/ui/components/navigation/SlideDrawer";
import { AutoArchiveField } from "@revolt/ui/components/utils/AutoArchiveField";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { ChannelHeader } from "../ChannelHeader";
import { ChannelPageProps } from "../ChannelPage";

import { Channel } from "stoat.js";
import { MessageComposition } from "./Composition";
import { MemberSidebar } from "./MemberSidebar";
import { ProtBanner } from "./ProtBanner";
import { TextSearchSidebar } from "./TextSearchSidebar";
import { ThreadsListSidebar } from "./ThreadsListSidebar";
import { VoiceWithoutChat } from "./VoiceWithoutChat";
import { useDirectMessageStatus } from "./useDirectMessageStatus";

/**
 * State of the channel sidebar
 */
export type SidebarState =
  | {
      state: "search";
      query: string;
    }
  | {
      state: "pins";
    }
  | {
      state: "threads_list";
    }
  | {
      state: "default";
    };

/**
 * Side column state for a guest, and for a channel without messages: always
 * the default (the member list)
 */
const GUEST_SIDEBAR_STATE: SidebarState = { state: "default" };

export function canIHasSidebar(ch: Channel) {
  return !["SavedMessages", "DirectMessage"].includes(ch.type);
}

/**
 * Channel component
 */
export function TextChannel(props: ChannelPageProps) {
  const state = useState();
  const client = useClient();
  const sides = useLayoutSides();

  // The server refuses search, pins, threads and scheduled messages for a
  // guest, so none of them mounts here.
  const guest = () => isGuestUser(client().user);

  // Protected channel open/refresh lifecycle (plan D8, D27). Mounted once,
  // here in the main view only; chat windows stay read-only. The hook keys
  // on the channel id, so a channel switch closes the old lifecycle and
  // opens the new one, and unmount closes it. It does nothing for a channel
  // that is neither protected nor pinned, or outside the main window.
  useProtectedChannelOpen(() => props.channel);

  /**
   * Whether the member list belongs in this channel's own side column (the
   * one opposite the navigation block) rather than in the channel column.
   *
   * A server text channel keeps its member list at the bottom of the channel
   * column by default, sharing the space with the channel list; the layout
   * setting (or the ultrawide layout, via "auto") moves it here instead so
   * neither list has to give up rows for the other. Group DMs have no channel
   * column and always use this one. `ServerSidebar` reads the same condition
   * and stands down when this is true.
   *
   * Threads (forum posts included) follow their parent text channel rather
   * than forcing the column open: this used to be `type !== "TextChannel"`,
   * which is true for every thread, so opening a forum post always planted a
   * member column beside it — on default desktop windows too, not just phones.
   * `ServerSidebar` now hosts a thread's member list as well, so the two
   * conditions still partition cleanly and exactly one of them renders it.
   */
  const membersInOwnColumn = () =>
    props.channel.type === "Group" || sides().membersOwnColumn;

  /**
   * Whether the side column (members / search / pins / threads) renders
   * before or after `<main>` in the row.
   *
   * It has always sat on the near side — between the channel column and the
   * messages — and it stays there unless the member list has been given its
   * own column, in which case the whole side column moves to the far edge:
   * that is what "member list on the right" means. Both cases mirror when the
   * navigation block is on the right.
   */
  const sideColumnEdge = (): "before" | "after" => {
    const far = sides().membersOwnColumn;
    const navRight = sides().nav === "right";
    return far !== navRight ? "after" : "before";
  };

  // Last unread message id
  const [lastId, setLastId] = createSignal<string>();

  // Read highlighted message id from parameters
  const params = useSmartParams();
  const navigate = useNavigate();

  /**
   * Message id to be highlighted
   * @returns Message Id
   */
  const highlightMessageId = () => params().messageId;

  const canConnect = () =>
    props.channel.isVoice && props.channel.havePermission("Connect");

  // While the page of a channel that is gone is still up (the person left
  // the server), the last answer stands: no list is mounted for it.
  const withoutChat = createMemo((was: boolean) => {
    const channel = props.channel as Channel | undefined;
    if (!channel || !client().channels.has(channel.id)) return was;
    return voiceWithoutChat({
      isVoice: channel.isVoice,
      noText: channel.noText,
      inPinnedServer: channel.inPinnedServer,
      isProtected: client().isProtectedChannel(channel.id),
    });
  }, false);

  // Get a reference to the message box's load latest function
  let jumpToBottomRef: ((nearby?: string) => void) | undefined;
  let jumpToMessageRef: ((messageId: string) => void) | undefined;

  // A list that went away must not be scrolled by the keybind below
  createEffect(() => {
    if (!withoutChat()) return;
    jumpToBottomRef = undefined;
    jumpToMessageRef = undefined;
    recheckNewest = undefined;
  });

  const [atEnd, setEnd] = createSignal(true);

  // Sloga closed the server: there is no unread message to jump back to
  const serverOver = () => {
    const channel = props.channel as Channel | undefined;
    return readingEnded(
      serverSnapshotsOf(client())?.reader.snapshotOf(channel?.serverId ?? ""),
    );
  };

  // Store last unread message id
  createEffect(
    on(
      () => props.channel.id,
      (id) =>
        setLastId(
          props.channel.unread
            ? (client().channelUnreads.get(id)?.lastMessageId as string)
            : undefined,
        ),
    ),
  );

  // Mark channel as read whenever it is marked as unread
  createEffect(
    on(
      // must be at the end of the conversation
      () => props.channel.unread && atEnd(),
      (unread) => {
        if (unread) {
          if (document.hasFocus() && !appLocked()) {
            // acknowledge the message
            props.channel.ack();
          } else {
            // otherwise mark this location as the last read location
            if (!lastId()) {
              // (taking away one second from the seed)
              setLastId(ulid(decodeTime(props.channel.lastMessageId!) - 1));
            }
          }
        }
      },
    ),
  );

  // Mark as read on re-focus
  function onFocus() {
    if (!appLocked() && props.channel.unread && atEnd()) {
      props.channel.ack();
    }
  }

  document.addEventListener("focus", onFocus);
  onCleanup(() => document.removeEventListener("focus", onFocus));

  // Mark as read when the app lock opens
  createEffect(
    on(
      appLocked,
      (locked, was) => {
        if (was && !locked) onFocus();
      },
      { defer: true },
    ),
  );

  // Register ack/jump latest
  createKeybind(KeybindAction.CHAT_JUMP_END, () => {
    // Mark channel as read if not already
    if (props.channel.unread) {
      props.channel.ack();
    }

    // Clear the last unread id
    if (lastId()) {
      setLastId(undefined);
    }

    // Scroll to the bottom
    jumpToBottomRef?.();
  });

  // Sidebar scroll target
  let sidebarScrollTargetElement!: HTMLDivElement;

  // Sidebar state
  const [openSidebarState, setSidebarState] = createSignal<SidebarState>({
    state: "default",
  });

  // What the side column shows. A guest always gets the default, whatever
  // was asked for or left open, so no panel mounts and nothing is fetched.
  // The same where there are no messages: search, pins and threads read them.
  const sidebarState = (): SidebarState =>
    guest() || withoutChat() ? GUEST_SIDEBAR_STATE : openSidebarState();

  // todo: in the future maybe persist per ID?
  createEffect(
    on(
      () => props.channel.id,
      () => setSidebarState({ state: "default" }),
    ),
  );

  /**
   * Close the side column once the phone slide drawer settles on the
   * navigation column.
   *
   * The members button in `ChannelHeader` already does this reset by hand
   * before its `setShown(false)`, for the layout reason stated there: pins,
   * search and threads render at a hard 360px, which on a 412px phone is the
   * entire channel, so returning from the navigation would land on a panel
   * instead of the messages. Swiping to the navigation reached the same place
   * with no reset at all, and so did the back key's own drawer rung.
   *
   * Leaving it set also swallowed the back press outright: the Android ladder
   * asks `dismissTopmost()` before it touches the drawer, and the
   * `CLOSE_SIDEBAR` keybind below stays bound for as long as the column is
   * open — even while the column is parked off-screen. The press was reported
   * handled, the drawer never moved, and nothing visible happened.
   *
   * `state.appDrawer()` is `undefined` unless the drawer is enabled —
   * `Interface` publishes it as `en ? sDrawer : undefined` — so this is inert
   * at tablet and desktop widths, where the column and its Escape binding
   * behave exactly as before. `HIDDEN` is the settled navigation-visible
   * state: the drawer is built over the *channel* pane, so `show` means
   * "content shown". Only the settled state is matched, never `HIDING`, so
   * the column is not yanked out from under the user while the pane it lives
   * in is still partly on screen. Nothing here reads `sidebarState`, so the
   * write cannot re-trigger it.
   */
  createEffect(() => {
    if (state.appDrawer()?.state === SlideState.HIDDEN) {
      setSidebarState({ state: "default" });
    }
  });

  /**
   * On a phone the side column covers the messages, so opening a search
   * result or a pin closes it. At wider layouts (no drawer) the column sits
   * next to the messages and stays, so several results can be looked at.
   */
  const openResult = (messageId: string) => {
    // Already the opened message: the link changes nothing, so go back to it
    const again = highlightMessageId() === messageId;
    if (state.appDrawer()) setSidebarState({ state: "default" });
    if (again) jumpToMessageRef?.(messageId);
  };

  // Which channel has its newest message on screen in the list (Messages).
  // Only a 1:1 DM measures, and only while the server offers message
  // status; any other list is never measured.
  //
  // This must never throw, even with the channel gone. When a guest leaves,
  // their server and its channels drop out of the client while this page is
  // still mounted, and `props.channel` reads undefined. The message list
  // then reads `onNewestOnScreen`, and so this, from its cleanup; a throw
  // there stopped the page from updating, and the guest stayed on the
  // server's screen (2026-12-09, seen live twice).
  const statusList = () => {
    const channel = props.channel as Channel | undefined;
    return (
      channel !== undefined &&
      client().channels.has(channel.id) &&
      channel.type === "DirectMessage" &&
      client().messageStatusSupported()
    );
  };
  const [newestOnScreen, setNewestOnScreen] = createSignal<string>();
  createEffect(() => {
    if (!statusList()) setNewestOnScreen(undefined);
  });
  let recheckNewest: (() => NewestOnScreenCheck) | undefined;

  // Message status (1:1 DMs): opened at the moment the conversation is
  // seen, muted ones included, and the status kept fresh while it is open.
  // On a phone the conversation is on screen only while the drawer has
  // settled on it (the drawer is undefined at wider layouts), and a side
  // column (search, pins, threads) open there covers it entirely.
  useDirectMessageStatus({
    channel: () => props.channel,
    atEnd,
    newestOnScreen,
    recheckNewestOnScreen: () => recheckNewest?.(),
    chatVisible: () => {
      const drawer = state.appDrawer();
      return !drawer || drawer.state === SlideState.SHOWN;
    },
    sidePanelCovering: () =>
      !!state.appDrawer() && sidebarState().state !== "default",
    win: window,
    doc: document,
  });

  return (
    <>
      <Header placement="primary">
        <ChannelHeader
          channel={props.channel}
          sidebarState={sidebarState}
          setSidebarState={setSidebarState}
        />
      </Header>
      <Show when={props.channel.isThread}>
        <ThreadBanner channel={props.channel} />
      </Show>
      <Content navRight={sides().nav === "right"}>
        <Show
          when={
            sidebarState().state !== "default" ||
            (state.layout.getSectionState(
              LAYOUT_SECTIONS.MEMBER_SIDEBAR,
              true,
            ) &&
              canIHasSidebar(props.channel) &&
              membersInOwnColumn())
          }
        >
          <div
            ref={sidebarScrollTargetElement}
            use:scrollable={{
              direction: "y",
              showOnHover: true,
              class: sidebar(),
            }}
            style={{
              width: sidebarState().state !== "default" ? "360px" : "",
              // `<main>` keeps the default order 0; the column goes either
              // side of it without ever being remounted (which would drop
              // the scroll position and the members' scroll target). The
              // directive above applies its class once, so the edge-dependent
              // rule (the hairline on the side facing the messages) lives
              // here where it can react.
              order: sideColumnEdge() === "before" ? -1 : 1,
              [sideColumnEdge() === "before" ? "border-right" : "border-left"]:
                "1px solid var(--md-sys-color-outline-variant)",
            }}
          >
            <Switch
              fallback={
                <Show when={membersInOwnColumn()}>
                  <MemberSidebar
                    channel={props.channel}
                    scrollTargetElement={sidebarScrollTargetElement}
                  />
                </Show>
              }
            >
              <Match when={sidebarState().state === "search"}>
                <WideSidebarContainer edge={sideColumnEdge()}>
                  <SidebarTitle>
                    <Text class="label" size="large">
                      Search Results
                    </Text>
                  </SidebarTitle>
                  <TextSearchSidebar
                    channel={props.channel}
                    query={{
                      query: (sidebarState() as { query: string }).query,
                    }}
                    onOpenResult={openResult}
                  />
                </WideSidebarContainer>
              </Match>
              <Match when={sidebarState().state === "pins"}>
                <WideSidebarContainer edge={sideColumnEdge()}>
                  <SidebarTitle>
                    <Text class="label" size="large">
                      Pinned Messages
                    </Text>
                  </SidebarTitle>
                  <TextSearchSidebar
                    channel={props.channel}
                    query={{ pinned: true, sort: "Latest" }}
                    onOpenResult={openResult}
                  />
                </WideSidebarContainer>
              </Match>
              <Match when={sidebarState().state === "threads_list"}>
                <WideSidebarContainer edge={sideColumnEdge()}>
                  <SidebarTitle>
                    <Text class="label" size="large">
                      <Trans>Threads</Trans>
                    </Text>
                  </SidebarTitle>
                  <ThreadsListSidebar channel={props.channel} />
                </WideSidebarContainer>
              </Match>
            </Switch>

            <Show when={sidebarState().state !== "default"}>
              <Keybind
                keybind={KeybindAction.CLOSE_SIDEBAR}
                onPressed={() => setSidebarState({ state: "default" })}
              />
            </Show>
          </div>
        </Show>
        <main class={main()}>
          <Show when={client().isProtectedChannel(props.channel.id)}>
            <ProtBanner channel={props.channel} />
          </Show>
          <TranslationPackHint />
          <Show
            when={canConnect()}
            fallback={
              <BelowFloatingHeader>
                <div>
                  <NewMessages
                    lastId={() => (serverOver() ? undefined : lastId())}
                    jumpBack={() => navigate(lastId()!)}
                    dismiss={() => setLastId()}
                  />
                </div>
              </BelowFloatingHeader>
            }
          >
            <VoiceChannelCallCardMount channel={props.channel} />
          </Show>

          {/* A voice channel of a Protected server has no messages at all */}
          <Show
            when={!withoutChat()}
            fallback={<VoiceWithoutChat channel={props.channel} />}
          >
            <Messages
              channel={props.channel}
              lastReadId={lastId}
              pendingMessages={(pendingProps) => (
                <DraftMessages
                  channel={props.channel}
                  tail={pendingProps.tail}
                  sentIds={pendingProps.ids}
                />
              )}
              typingIndicator={
                <TypingIndicator
                  users={props.channel.typing}
                  ownId={client().user!.id}
                />
              }
              highlightedMessageId={highlightMessageId}
              clearHighlightedMessage={() => navigate(".")}
              jumpToBottomRef={(ref) => (jumpToBottomRef = ref)}
              jumpToMessageRef={(ref) => (jumpToMessageRef = ref)}
              atEnd={[atEnd, setEnd]}
              onNewestOnScreen={
                statusList() ? (id) => setNewestOnScreen(id) : undefined
              }
              newestOnScreenCheckRef={(check) => (recheckNewest = check)}
            />

            <Show when={!guest()}>
              <ScheduledMessagesBar channel={props.channel} />
            </Show>

            <MessageComposition
              channel={props.channel}
              onMessageSend={() => jumpToBottomRef?.()}
            />
          </Show>
        </main>
      </Content>
    </>
  );
}

/**
 * Thread banner row — parent breadcrumb, archived notice and join/leave
 * controls for the navigated-into thread view
 */
function ThreadBanner(props: { channel: Channel }) {
  const client = useClient();
  const { t } = useLingui();
  const { showError } = useModals();

  // Refresh membership whenever we navigate into a thread so the
  // join/leave state is correct even before any live events arrive
  createEffect(
    on(
      () => props.channel.id,
      () => {
        // A guest has no access to threads, so there is nothing to ask for
        if (props.channel.isThread && !isGuestUser(client().user)) {
          props.channel.fetchThreadMembers().catch(() => void 0);
        }
      },
    ),
  );

  const joined = () =>
    props.channel.threadMembers.has(client().user?.id as string);

  /**
   * Whether we may unarchive: ManageChannel on the parent (the permission
   * calculator resolves threads against their parent) or being the creator
   */
  const canUnarchive = () =>
    props.channel.havePermission("ManageChannel") ||
    props.channel.creatorId === client().user?.id;

  /**
   * Whether we may change the auto-archive duration, mirroring the backend:
   * ManageChannel, or being the creator while still holding SendMessage
   */
  const canSetAutoArchive = () =>
    props.channel.havePermission("ManageChannel") ||
    (props.channel.creatorId === client().user?.id &&
      props.channel.havePermission("SendMessage"));

  return (
    <ThreadBannerBase>
      <Show when={props.channel.parent}>
        <a href={props.channel.parent!.path}>
          <ThreadBannerParent>
            <Symbol size={16}>subdirectory_arrow_left</Symbol>
            <Trans>Back to #{props.channel.parent!.name}</Trans>
          </ThreadBannerParent>
        </a>
      </Show>
      <ThreadBannerSpacer />
      <Show when={props.channel.archived}>
        <ThreadBannerNotice>
          <Symbol size={16}>archive</Symbol>
          <Trans>This thread is archived</Trans>
        </ThreadBannerNotice>
        <Show when={canUnarchive()}>
          <Button
            size="sm"
            variant="text"
            onPress={() => props.channel.unarchive().catch(showError)}
          >
            <Trans>Unarchive</Trans>
          </Button>
        </Show>
      </Show>
      <Show when={!props.channel.archived}>
        {/* ManageChannel, or creator with SendMessage, may change the duration */}
        <Show when={canSetAutoArchive()}>
          <ThreadBannerSelect>
            <AutoArchiveField
              label={t`Auto-archive`}
              value={resolveCurrent(props.channel.autoArchiveMinutes)}
              onChange={(minutes) => {
                // Skip no-op PATCHes when the current duration is re-picked
                if (
                  minutes === resolveCurrent(props.channel.autoArchiveMinutes)
                )
                  return;

                props.channel
                  .edit({
                    auto_archive_minutes: minutes,
                  } as never)
                  .catch(showError);
              }}
            />
          </ThreadBannerSelect>
        </Show>
        <Show
          when={joined()}
          fallback={
            <Button
              size="sm"
              onPress={() => props.channel.joinThread().catch(showError)}
            >
              <Trans>Join Thread</Trans>
            </Button>
          }
        >
          <Button
            size="sm"
            variant="text"
            onPress={() => props.channel.leaveThread().catch(showError)}
          >
            <Trans>Leave Thread</Trans>
          </Button>
        </Show>
      </Show>
    </ThreadBannerBase>
  );
}

/**
 * Thread banner container
 */
const ThreadBannerBase = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--gap-md)",
    rowGap: "var(--gap-sm)",
    paddingInline: "var(--gap-lg)",
    paddingBlock: "var(--gap-sm)",
    color: "var(--md-sys-color-on-surface)",
    background: "var(--md-sys-color-surface-container-low)",
    borderBottom: "1px solid var(--md-sys-color-outline-variant)",
  },
});

/**
 * Parent channel breadcrumb
 */
const ThreadBannerParent = styled("span", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    color: "var(--md-sys-color-primary)",
    cursor: "pointer",
  },
});

/**
 * Archived notice
 */
const ThreadBannerNotice = styled("span", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * Compact wrapper for the auto-archive duration select
 */
const ThreadBannerSelect = styled("div", {
  base: {
    // Not a fixed width any more: a custom duration puts a number field and
    // a unit select under the preset list, and the banner wraps rather than
    // squeezing them into 160px.
    minWidth: "160px",
    flexShrink: 0,
  },
});

/**
 * Pushes actions to the end of the banner
 */
const ThreadBannerSpacer = styled("div", {
  base: {
    flexGrow: 1,
  },
});

/**
 * Main content row layout
 */
const Content = styled("div", {
  base: {
    display: "flex",
    flexDirection: "row",
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
  },
  variants: {
    /**
     * With the navigation block on the right, a capped `<main>` should hug
     * it from the other side: pack the row from the end so the leftover
     * width collects on the left. Centred alignment is margin-driven and
     * unaffected.
     */
    navRight: {
      true: {
        justifyContent: "flex-end",
      },
    },
  },
});

/**
 * Base styles
 */
const sidebar = cva({
  base: {
    flexShrink: 0,
    width: "var(--layout-width-channel-sidebar)",
    // margin: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    // The hairline facing the messages is set inline by `TextChannel` — it
    // depends on which side of `<main>` the column is on.
    // color: "var(--colours-sidebar-channels-foreground)",
    // background: "var(--colours-sidebar-channels-background)",
  },
});

/**
 * Container styles
 */
const WideSidebarContainer = styled("div", {
  base: {
    width: "360px",
  },
  variants: {
    /** Pad the edge that faces the messages */
    edge: {
      before: { paddingRight: "var(--gap-md)" },
      after: { paddingLeft: "var(--gap-md)" },
    },
  },
  defaultVariants: {
    edge: "before",
  },
});

/**
 * Sidebar title
 */
const SidebarTitle = styled("div", {
  base: {
    padding: "var(--gap-md)",
    color: "var(--md-sys-color-on-surface)",
  },
});
