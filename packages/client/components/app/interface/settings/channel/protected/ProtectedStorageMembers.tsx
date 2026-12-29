import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";

import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { shownLabels } from "@revolt/client/protectedAccountName";
import type { ProtectedShieldState } from "@revolt/client/protectedShield";
import {
  StorageMemberLookups,
  storageMembersOf,
  storageMembersShown,
  storageMembersView,
} from "@revolt/client/protectedStorageMembers";
import { Avatar } from "@revolt/ui/components/design/Avatar";
import { Button } from "@revolt/ui/components/design/Button";
import { CircularProgress } from "@revolt/ui/components/design/LoadingProgress";
import { humanFileSize } from "@revolt/ui/components/utils/files/humanFileSize";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { AccountLine } from "../../server/protected/Identity";

interface Props {
  channel: Channel;
  /** The page's own owner check; the server makes the real one. */
  owner: boolean;
  /** The channel's shield; null or undefined without one. */
  state: ProtectedShieldState | null | undefined;
  /** `protectedFlag()`. */
  flag: object | null | undefined;
}

/**
 * "Storage by member" (S3 lane F1n): each uploader's part of the channel's
 * file storage, on the owner's protected settings page only. Never mount it
 * anywhere else: the panel every member opens shows the channel's total.
 *
 * Closed until pressed, and closed again when the channel, the account or
 * the owner's view of it changes. Opening it asks once; a failure is one
 * line with a retry button, a 404 takes the section away.
 */
export function ProtectedStorageMembers(props: Props) {
  const { t } = useLingui();
  const client = useClient();
  const [open, setOpen] = createSignal(false);
  const [answered, setAnswered] = createSignal(0, { equals: false });

  const shown = createMemo(() =>
    storageMembersShown({
      owner: props.owner,
      state: props.state,
      flag: props.flag,
    }),
  );

  // Follows the answers; asks for none.
  createEffect(() => {
    const c = client();
    const channelId = props.channel.id;
    if (!c || !shown()) return;
    const members = storageMembersOf(c);
    members.forgetAbsent(channelId);
    onCleanup(members.subscribe(channelId, () => setAnswered(0)));
    onCleanup(() => setOpen(false));
    setAnswered(0);
  });

  const view = createMemo(() => {
    answered();
    const c = client();
    if (!c || !shown()) return { kind: "hidden" as const };
    const members = storageMembersOf(c);
    const channelId = props.channel.id;
    return storageMembersView({
      answer: members.current(channelId),
      loading: members.loading(channelId),
    });
  });

  const listed = () => {
    const v = view();
    return open() && v.kind === "rows" ? v : null;
  };

  /** The only two askers: the heading being opened, and "Retry". */
  function toggle() {
    const opening = !open();
    setOpen(opening);
    if (opening && shown()) {
      void storageMembersOf(client()).load(props.channel.id);
    }
  }
  function retry() {
    if (shown()) void storageMembersOf(client()).load(props.channel.id, 0);
  }

  /** Name and avatar as the seat list shows them; never an id. */
  function person(userId: string) {
    const c = client();
    const member = c.serverMembers.getByKey({
      server: props.channel.serverId,
      user: userId,
    });
    const user = c.users.get(userId);
    const labels = shownLabels(member?.displayName ?? user?.displayName, user);
    return {
      name: labels.name ?? t`Unknown user`,
      username: labels.username,
      avatar: member?.animatedAvatarURL ?? user?.animatedAvatarURL,
    };
  }

  // Uploaders this client has never loaded: each asked for once, a few at a
  // time, and none of the rest once the list is closed.
  const lookups = new StorageMemberLookups((id) => client().users.fetch(id));
  createEffect(() => {
    const rows = listed()?.rows ?? [];
    untrack(() => {
      const c = client();
      const ids = rows.map(({ userId }) => userId);
      lookups.ask(ids.filter((id) => !c.users.get(id)));
    });
    onCleanup(() => lookups.stop());
  });

  return (
    <Show when={view().kind !== "hidden"}>
      <Section data-protected-storage-members>
        <Toggle type="button" aria-expanded={open()} onClick={toggle}>
          <Symbol size={18}>{open() ? "expand_more" : "chevron_right"}</Symbol>
          <span>{t`Storage by member`}</span>
        </Toggle>
        <Show when={open()}>
          <Switch>
            <Match when={view().kind === "loading"}>
              <CircularProgress size={20} />
            </Match>
            <Match when={view().kind === "failed"}>
              <Failed role="status">
                <span>{t`This couldn't be loaded. Try again in a moment.`}</span>
                <Button size="sm" variant="text" onPress={retry}>
                  {t`Retry`}
                </Button>
              </Failed>
            </Match>
            <Match when={view().kind === "empty"}>
              <Note>{t`No files are stored in this channel.`}</Note>
            </Match>
            <Match when={listed()}>
              {(list) => (
                <>
                  <Rows role="list">
                    <For each={list().rows}>
                      {(row) => {
                        const who = () => person(row.userId);
                        return (
                          <Row role="listitem">
                            <Avatar
                              src={who().avatar}
                              fallback={who().name}
                              size={32}
                            />
                            <Who>
                              <span>{who().name}</span>
                              <AccountLine username={who().username} />
                            </Who>
                            <Size>{humanFileSize(row.bytes)}</Size>
                          </Row>
                        );
                      }}
                    </For>
                  </Rows>
                  <Show when={list().top}>
                    <Note>{t`Showing the top 100`}</Note>
                  </Show>
                </>
              )}
            </Match>
          </Switch>
        </Show>
      </Section>
    </Show>
  );
}

const Section = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    minWidth: 0,
  },
});

const Toggle = styled("button", {
  base: {
    display: "flex",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: "var(--gap-xs)",
    padding: 0,
    border: "none",
    background: "none",
    color: "var(--md-sys-color-on-surface)",
    font: "inherit",
    cursor: "pointer",
  },
});

const Rows = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
  },
});

const Row = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    minWidth: 0,
  },
});

const Who = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
});

const Size = styled("span", {
  base: {
    flexShrink: 0,
    fontSize: "0.85rem",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Failed = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--gap-md)",
    fontSize: "0.85rem",
  },
});

const Note = styled("span", {
  base: {
    fontSize: "0.85rem",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});
