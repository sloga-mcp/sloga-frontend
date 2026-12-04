import {
  createEffect,
  createMemo,
  createSignal,
  Match,
  on,
  Show,
  Switch,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { VirtualContainer } from "@minht11/solid-virtual-container";
import { Channel, ServerMember, User } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { floatingUserMenus } from "@revolt/app/menus/UserContextMenu";
import { useClient } from "@revolt/client";
import { useTime } from "@revolt/i18n";
import { TextWithEmoji } from "@revolt/markdown";
import { userInformation } from "@revolt/markdown/users";
import {
  Avatar,
  Deferred,
  isSlogaStaff,
  livePill,
  MenuButton,
  OverflowingText,
  Row,
  Tooltip,
  typography,
  usePresenceText,
  UserStatus,
} from "@revolt/ui";
import { DisplayName } from "@revolt/ui/components/features/DisplayName";
import { GuestTag } from "@revolt/ui/components/features/GuestTag";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { createTimedOutUntil } from "../../../lib/timedOut";

import {
  memberQueryWords,
  memberSearchEntry,
  searchMembers,
} from "./memberSearch";

interface Props {
  /**
   * Channel
   */
  channel: Channel;

  /**
   * Scroll target element
   */
  scrollTargetElement: HTMLDivElement;
}

/**
 * Member Sidebar
 */
export function MemberSidebar(props: Props) {
  return (
    <Switch>
      <Match when={props.channel.type === "Group"}>
        <GroupMemberSidebar
          channel={props.channel}
          scrollTargetElement={props.scrollTargetElement}
        />
      </Match>
      <Match
        when={
          props.channel.type === "TextChannel" ||
          props.channel.type === "Thread"
        }
      >
        <ServerMemberSidebar
          channel={props.channel}
          scrollTargetElement={props.scrollTargetElement}
        />
      </Match>
    </Switch>
  );
}

/**
 * Servers to not fetch all members for
 */
const LARGE_SERVERS = [
  "01F7ZSBSFHQ8TA81725KQCSDDP",
  "01G3PKD1YJ2H484MDX6KP9WRBN",
  // top servers on discover
  "01K313D0VP0HPNG30DNZ4Q672H",
  "01J31CCMTYKFPGCM13VRP3B289",
  "01H2Y4Y97PW6584PHN1TAVN5WR",
  "01HVKQBBQ3DQVVNK3M8DHXV30D",
  "01GDS83RMZW89AV0BZG24NEXYC",
  "01J5W0XERBBGK77BMDVPZJ20JW",
];

/**
 * Server Member Sidebar
 */
export function ServerMemberSidebar(props: Props) {
  const client = useClient();

  // Track which member categories are collapsed (keyed by role/category id)
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const toggleCollapsed = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });

  // What is typed into the search box
  const [query, setQuery] = createSignal("");
  const queryWords = createMemo(() => memberQueryWords(query()));
  const searching = createMemo(() => queryWords().length > 0);

  // A different server is a different list of people
  createEffect(
    on(
      () => props.channel.serverId,
      () => setQuery(""),
      { defer: true },
    ),
  );

  /**
   * Update the search, starting again from the best match
   */
  function search(value: string) {
    setQuery(value);
    if (props.scrollTargetElement) props.scrollTargetElement.scrollTop = 0;
  }

  // todo: useQuery
  createEffect(
    on(
      () => props.channel.serverId,
      (serverId) =>
        props.channel.server?.syncMembers(
          LARGE_SERVERS.includes(serverId) ? true : false,
          200,
        ),
    ),
  );

  // Stage 1: Find roles and members
  const stage1 = createMemo(() => {
    const hoistedRoles = props.channel.server!.orderedRoles.filter(
      (role) => role.hoist,
    );

    const members = client().serverMembers.filter(
      (member) => member.id.server === props.channel.serverId,
    );

    return [members, hoistedRoles] as const;
  });

  // Stage 2: Filter members by permissions (if necessary)
  const stage2 = createMemo(() => {
    const [members] = stage1();
    if (props.channel.potentiallyRestrictedChannel) {
      return members.filter((member) =>
        member.hasPermission(props.channel, "ViewChannel"),
      );
    } else {
      return members;
    }
  });

  // Stage 3: Categorise each member entry into role lists
  const stage3 = createMemo(() => {
    const [, hoistedRoles] = stage1();
    const members = stage2();

    const byRole: Record<string, ServerMember[]> = { default: [], offline: [] };
    hoistedRoles.forEach((role) => (byRole[role.id] = []));

    for (const member of members) {
      if (!member.user?.online) {
        byRole["offline"].push(member);
        continue;
      }

      if (member.roles.length) {
        let assigned;
        for (const hoistedRole of hoistedRoles) {
          if (member.roles.includes(hoistedRole.id)) {
            byRole[hoistedRole.id].push(member);
            assigned = true;
            break;
          }
        }

        if (assigned) continue;
      }

      byRole["default"].push(member);
    }

    return [
      ...hoistedRoles.map((role) => ({
        role,
        members: byRole[role.id],
      })),
      {
        role: {
          id: "default",
          name: "Online",
          icon: undefined,
        },
        members: byRole["default"],
      },
      {
        role: {
          id: "offline",
          name: "Offline",
          icon: undefined,
        },
        members: byRole["offline"],
      },
    ].filter((entry) => entry.members.length);
  });

  // Stage 4: Perform sorting on role lists
  const roles = createMemo(() => {
    const roles = stage3();

    return roles.map((entry) => ({
      ...entry,
      members: [...entry.members].sort(
        (a, b) =>
          (a.nickname ?? a.user?.displayName)?.localeCompare(
            b.nickname ?? b.user?.displayName ?? "",
          ) || 0,
      ),
    }));
  });

  // Names to search through, only worked out while there is a search and not
  // again for every letter of it
  const searchEntries = createMemo(() =>
    searching()
      ? stage2().map((member) =>
          memberSearchEntry(member, {
            shown: member.nickname ?? member.user?.displayName,
            others: [member.user?.displayName, member.user?.username],
            tag:
              member.user &&
              `${member.user.username}#${member.user.discriminator}`,
            online: member.user?.online,
          }),
        )
      : [],
  );

  type MemberRoleElement =
    | { t: 0; id: string; name: string; count: number; icon?: string | null }
    | { t: 1; member: ServerMember; icon?: never };

  // Stage 5: Flatten into a single list with caching
  const objectCache = new Map<string, MemberRoleElement>();

  const elements = createMemo(() => {
    const collapsedSet = collapsed();
    const elements: MemberRoleElement[] = [];

    const pushMember = (member: ServerMember) =>
      elements.push(
        objectCache.get(`${member.id.server}-${member.id.user}`) ?? {
          t: 1,
          member,
        },
      );

    // Search results are one flat list, whatever is collapsed
    if (searching()) {
      searchMembers(searchEntries(), queryWords()).forEach(pushMember);
    } else {
      // Create elements
      for (const role of roles()) {
        const roleElement = objectCache.get(role.role.id + role.members.length);
        if (roleElement) {
          elements.push(roleElement);
        } else {
          elements.push({
            t: 0,
            id: role.role.id,
            name: role.role.name,
            icon: role.role.icon?.previewUrl,
            count: role.members.length,
          });
        }

        // Collapsed categories only render their header, not their members
        if (collapsedSet.has(role.role.id)) continue;

        role.members.forEach(pushMember);
      }
    }

    // Flush cache
    objectCache.clear();

    // Populate cache
    for (const element of elements) {
      if (element.t === 0) {
        objectCache.set(element.id + element.count, element);
      } else {
        objectCache.set(
          `${element.member.id.server}-${element.member.id.user}`,
          element,
        );
      }
    }

    return elements;
  });

  const onlineMembers = createMemo(
    () =>
      client().serverMembers.filter(
        (member) =>
          (member.id.server === props.channel.serverId &&
            member.user?.online) ||
          false,
      ).length,
  );

  return (
    <Container>
      <MemberSearchField query={query()} setQuery={search} />

      <Show
        when={!searching() && !LARGE_SERVERS.includes(props.channel.serverId)}
      >
        <MemberTitle bottomMargin="yes">
          <Row align>
            <UserStatus size="0.7em" status="Online" noTooltip />
            {onlineMembers()} members online
          </Row>
        </MemberTitle>
      </Show>

      <Show when={searching() && !elements().length}>
        <NoMembers role="status">
          <Trans>No members found.</Trans>
        </NoMembers>
      </Show>

      <Deferred>
        <VirtualContainer
          items={elements()}
          scrollTarget={props.scrollTargetElement}
          itemSize={{ height: 42 }}
        >
          {(item) => (
            <div
              style={{
                ...item.style,
                width: "100%",
              }}
            >
              <Switch
                fallback={
                  <CategoryTitle
                    onClick={() =>
                      toggleCollapsed((item.item as { id: string }).id)
                    }
                  >
                    <Symbol size={18}>
                      {collapsed().has((item.item as { id: string }).id)
                        ? "add"
                        : "remove"}
                    </Symbol>
                    <Show when={item.item.icon}>
                      <RoleIcon src={item.item.icon!} alt="" />
                    </Show>
                    <span>{(item.item as { name: string }).name}</span>
                    <span>
                      {" – "}
                      {(item.item as { count: number }).count}
                    </span>
                  </CategoryTitle>
                }
              >
                <Match when={item.item.t === 1}>
                  <Member
                    member={(item.item as { member: ServerMember }).member}
                  />
                </Match>
              </Switch>
            </div>
          )}
        </VirtualContainer>
      </Deferred>
    </Container>
  );
}

/**
 * Search box that stays at the top while the member list scrolls under it
 */
function MemberSearchField(props: {
  query: string;
  setQuery: (query: string) => void;
}) {
  const { t } = useLingui();
  let input: HTMLInputElement | undefined;

  /**
   * A native listener, not Solid's delegated `onKeyDown`: the Escape that
   * clears the box has to stop before the body-level keybind handler sees it.
   */
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.isComposing && props.query) {
      event.preventDefault();
      event.stopPropagation();
      props.setQuery("");
    }
  }

  return (
    <SearchBar role="search">
      <div class={searchField}>
        <Symbol size={18}>search</Symbol>
        <input
          ref={input}
          class={searchInput}
          type="text"
          inputmode="search"
          enterkeyhint="search"
          autocomplete="off"
          spellcheck={false}
          placeholder={t`Search members`}
          aria-label={t`Search members`}
          value={props.query}
          onInput={(event) => props.setQuery(event.currentTarget.value)}
          on:keydown={onKeyDown}
        />
        <Show when={props.query}>
          <button
            type="button"
            class={searchClear}
            aria-label={t`Clear search`}
            title={t`Clear search`}
            onClick={() => {
              props.setQuery("");
              input?.focus();
            }}
          >
            <Symbol size={16}>close</Symbol>
          </button>
        </Show>
      </div>
    </SearchBar>
  );
}

/**
 * Group Member Sidebar
 */
export function GroupMemberSidebar(props: Props) {
  return (
    <Container>
      <MemberTitle>
        <Row align>{props.channel.recipientIds.size} members</Row>
      </MemberTitle>

      <Deferred>
        <VirtualContainer
          items={props.channel.recipients.toSorted((a, b) =>
            a.displayName.localeCompare(b.displayName),
          )}
          scrollTarget={props.scrollTargetElement}
          itemSize={{ height: 42 }}
        >
          {(item) => (
            <div
              style={{
                ...item.style,
                width: "100%",
              }}
            >
              <Member user={item.item} group={props.channel} />
            </div>
          )}
        </VirtualContainer>
      </Deferred>
    </Container>
  );
}

/**
 * Container styles
 */
const Container = styled("div", {
  base: {
    paddingRight: "var(--gap-md)",
    paddingBottom: "var(--gap-lg)",
    width: "var(--layout-width-channel-sidebar)",
  },
});

/**
 * Keeps the search box in view; opaque, since rows scroll behind it. The left
 * channel column and the member column share this surface.
 */
const SearchBar = styled("div", {
  base: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    padding: "8px 0 6px 12px",
    background: "var(--md-sys-color-surface-container-low)",
  },
});

const searchField = css({
  display: "flex",
  alignItems: "center",
  gap: "6px",
  height: "32px",
  padding: "0 4px 0 10px",
  borderRadius: "var(--borderRadius-full)",
  border: "1px solid transparent",
  background: "var(--md-sys-color-surface-container-high)",
  color: "var(--md-sys-color-on-surface-variant)",

  "&:focus-within": {
    borderColor: "var(--md-sys-color-primary)",
  },

  // Big enough for a thumb
  _phone: {
    height: "40px",
  },
});

const searchInput = css({
  flex: 1,
  minWidth: 0,
  height: "100%",
  border: "none",
  outline: "none",
  background: "transparent",
  color: "var(--md-sys-color-on-surface)",
  fontSize: "14px",
  fontFamily: "inherit",

  "&::placeholder": {
    color: "var(--md-sys-color-on-surface-variant)",
  },

  // iOS zooms the page into any field with smaller text
  _phone: {
    fontSize: "16px",
  },
});

const searchClear = css({
  display: "flex",
  flexShrink: 0,
  alignItems: "center",
  justifyContent: "center",
  width: "24px",
  height: "24px",
  padding: 0,
  border: "none",
  borderRadius: "var(--borderRadius-full)",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",

  "&:hover": {
    color: "var(--md-sys-color-on-surface)",
  },

  _phone: {
    width: "32px",
    height: "32px",
  },
});

/**
 * Shown in place of the list when a search finds nobody
 */
const NoMembers = styled("div", {
  base: {
    padding: "12px 14px",
    color: "var(--md-sys-color-on-surface-variant)",

    ...typography.raw({ class: "label", size: "medium" }),
  },
});

/**
 * Category Title
 */
const CategoryTitle = styled("div", {
  base: {
    padding: "28px 14px 0",
    color: "var(--md-sys-color-on-surface)",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    cursor: "pointer",
    userSelect: "none",

    ...typography.raw({ class: "label", size: "small" }),
  },
});

const RoleIcon = styled("img", {
  base: {
    width: "16px",
    height: "16px",
    borderRadius: "var(--borderRadius-sm)",
    objectFit: "cover",
  },
});

/**
 * Member title
 */
const MemberTitle = styled("div", {
  base: {
    marginTop: "12px",
    marginLeft: "14px",
    color: "var(--md-sys-color-on-surface)",

    ...typography.raw({ class: "label", size: "small" }),
  },
  variants: {
    bottomMargin: {
      no: {},
      yes: {
        marginBottom: "-12px",
      },
    },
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
    // Inside MemberRow: take the free width but let OverflowingText still
    // truncate, rather than growing to its content and pushing the badge out.
    flexGrow: 1,
    minWidth: 0,
  },
});

/**
 * Name/status stack plus any trailing badges, side by side
 */
const MemberRow = styled("div", {
  base: {
    height: "100%",
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    minWidth: 0,
  },
});

/**
 * Trailing badge slot; never shrinks, so a long name truncates instead
 */
const MemberBadge = styled("span", {
  base: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
  },
});

/**
 * Member
 */
function Member(props: {
  user?: User;
  member?: ServerMember;
  group?: Channel;
}) {
  const { t } = useLingui();
  const presence = usePresenceText();
  const dayjs = useTime();

  /**
   * When this member's timeout ends, while it is still in force. Re-evaluates
   * at expiry, so the badge clears itself. Always undefined in a group, which
   * has no members.
   */
  const timedOutUntil = createTimedOutUntil(() => props.member);

  /**
   * Tooltip for the timeout badge
   */
  const timedOutLabel = () => {
    const until = timedOutUntil();
    if (!until) return undefined;
    const time = dayjs(until).format("lll");
    return t`Timed out until ${time}`;
  };

  /**
   * Create user information
   */
  const user = () =>
    userInformation((props.user ?? props.member?.user)!, props.member);

  /**
   * Linked streaming channel that is currently live, if any
   */
  const liveConnection = () =>
    (props.user ?? props.member?.user)?.liveConnections[0];

  /**
   * Get user status
   */
  const status = () => {
    const target = props.user ?? props.member?.user;
    const live = liveConnection();
    if (live)
      return live.live_title
        ? t`Streaming: ${live.live_title}`
        : t`Streaming on ${live.platform}`;
    const activity = target?.activity;
    if (activity) return t`Playing ${activity.name}`;
    return target?.statusMessage(presence.label);
  };

  return (
    <div
      use:floating={floatingUserMenus(
        (props.user ?? props.member?.user)!,
        props.member,
        undefined,
        props.group,
      )}
    >
      <MenuButton
        size="normal"
        attention={
          (props.user ?? props.member?.user)?.online ? "active" : "muted"
        }
        icon={
          <Avatar
            src={user().avatar}
            size={32}
            holepunch="bottom-right"
            overlay={
              <UserStatus.Graphic
                status={(props.user ?? props.member?.user)?.presence}
              />
            }
          />
        }
      >
        <MemberRow>
          <NameStatusStack>
            <OverflowingText>
              <span class={typography({ class: "label", size: "large" })}>
                <DisplayName
                  user={user().user}
                  member={props.member}
                  name={user().username}
                  brand={isSlogaStaff(user().user)}
                />
              </span>
              <GuestTag user={user().user} />
              <Show when={liveConnection()}>
                <span class={livePill()}>
                  <Trans>LIVE</Trans>
                </span>
              </Show>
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
          </NameStatusStack>
          <Show when={timedOutLabel()}>
            <MemberBadge role="img" aria-label={timedOutLabel()}>
              <Symbol
                size={16}
                color="var(--md-sys-color-error)"
                use:floating={{
                  tooltip: {
                    placement: "top",
                    content: timedOutLabel()!,
                  },
                }}
              >
                hourglass_top
              </Symbol>
            </MemberBadge>
          </Show>
        </MemberRow>
      </MenuButton>
    </div>
  );
}
