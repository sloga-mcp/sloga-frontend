import {
  For,
  Show,
  Suspense,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { useQuery } from "@tanstack/solid-query";
import { Channel, HydratedChannel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { protectedActionsBlocked } from "@revolt/client/protectedShield";
import {
  cachedChannels,
  threadsQueryKey,
} from "@revolt/common/lib/channelListQueries";
import { useModals } from "@revolt/modal";
import { Button, CircularProgress, Row, Text } from "@revolt/ui";
import { Time } from "@revolt/ui/components/utils";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * List of threads under a text channel (active / archived tabs)
 */
export function ThreadsListSidebar(props: { channel: Channel }) {
  const client = useClient();
  const { openModal } = useModals();
  const [archived, setArchived] = createSignal(false);

  // A guest cannot open threads, so the list is never requested for one
  const guest = () => isGuestUser(client().user);

  const query = useQuery(() => ({
    queryKey: threadsQueryKey(props.channel.id, archived()),
    queryFn: () =>
      guest()
        ? Promise.resolve<Channel[]>([])
        : props.channel.fetchThreads({ archived: archived() }),
  }));

  // Keep the list live: new threads and archive transitions arrive as
  // threadCreate / channelUpdate events
  const liveClient = client();

  /**
   * Fetched threads still in the client. A thread swept with its server (the
   * server was left) would otherwise render with no name and no server.
   */
  const threads = () =>
    cachedChannels(query.data ?? [], (id) => liveClient.channels.has(id));

  /**
   * Refetch when a thread under this channel changes
   */
  function onThreadChange(channel: Channel) {
    if (channel.isThread && channel.parentChannelId === props.channel.id) {
      query.refetch();
    }
  }

  /**
   * Refetch when a thread under this channel is deleted — channelDelete
   * emits the hydrated snapshot, not a live Channel object
   */
  function onThreadDelete(channel: HydratedChannel) {
    if (
      channel.channelType === "Thread" &&
      channel.parentChannelId === props.channel.id
    ) {
      query.refetch();
    }
  }

  onMount(() => {
    liveClient.on("threadCreate", onThreadChange);
    liveClient.on("channelUpdate", onThreadChange);
    liveClient.on("channelDelete", onThreadDelete);
  });

  onCleanup(() => {
    liveClient.removeListener("threadCreate", onThreadChange);
    liveClient.removeListener("channelUpdate", onThreadChange);
    liveClient.removeListener("channelDelete", onThreadDelete);
  });

  return (
    <ListBase>
      <Row justify="stretch">
        <Button
          group="connected-start"
          groupActive={!archived()}
          onPress={() => setArchived(false)}
        >
          <Trans>Active</Trans>
        </Button>
        <Button
          group="connected-end"
          groupActive={archived()}
          onPress={() => setArchived(true)}
        >
          <Trans>Archived</Trans>
        </Button>
      </Row>

      {/* A thread title is server plaintext: no thread on a protected or
          pinned channel (plan D11; the SDK refuses as a second key).
          Threads are closed to guests, so a guest gets no button either */}
      <Show
        when={
          !protectedActionsBlocked(
            client().isProtectedChannel(props.channel.id),
            "create_thread",
          ) &&
          props.channel.havePermission("SendMessage") &&
          !guest()
        }
      >
        <Button
          size="sm"
          variant="text"
          onPress={() =>
            openModal({
              type: "create_thread",
              channel: props.channel,
            })
          }
        >
          <Trans>Create Thread</Trans>
        </Button>
      </Show>

      {/* A new boundary for each channel: one that is already showing would
          hold the page change until the next channel's threads arrive (see
          AgeGate.tsx) */}
      <Show when={props.channel.id} keyed>
        <Suspense fallback={<CircularProgress />}>
          <Show when={query.data && threads().length === 0}>
            <Text>
              <Show
                when={archived()}
                fallback={<Trans>No active threads</Trans>}
              >
                <Trans>No archived threads</Trans>
              </Show>
            </Text>
          </Show>
          <For each={threads()}>
            {(thread) => (
              <a href={thread.path}>
                <ThreadEntry>
                  <Symbol size={18}>subdirectory_arrow_right</Symbol>
                  <ThreadEntryDetails>
                    <Text class="label">{thread.name}</Text>
                    <Show when={thread.lastMessageAt}>
                      <Text class="label" size="small">
                        <Time format="relative" value={thread.lastMessageAt!} />
                      </Text>
                    </Show>
                  </ThreadEntryDetails>
                  <Show when={thread.unread}>
                    <UnreadDot />
                  </Show>
                </ThreadEntry>
              </a>
            )}
          </For>
        </Suspense>
      </Show>
    </ListBase>
  );
}

/**
 * List container
 */
const ListBase = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-md)",
    padding: "var(--gap-md)",
    color: "var(--md-sys-color-on-surface)",
  },
});

/**
 * Individual thread entry
 */
const ThreadEntry = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-md)",
    cursor: "pointer",
    transition: "var(--transitions-fast) background",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-high)",
    },
  },
});

/**
 * Thread name and last activity
 */
const ThreadEntryDetails = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minWidth: 0,
  },
});

/**
 * Unread indicator dot
 */
const UnreadDot = styled("div", {
  base: {
    width: "8px",
    height: "8px",
    flexShrink: 0,
    borderRadius: "var(--borderRadius-circle)",
    background: "var(--md-sys-color-primary)",
  },
});
