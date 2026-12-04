import { Component, Match, Show, Switch, createMemo } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { guestAllowsChannel } from "@revolt/client/guestRoutePolicy";
import { Navigate, useParams } from "@revolt/routing";

/**
 * Centered message for a guest who has no channel to open
 */
const GuestEmpty = styled("div", {
  base: {
    flexGrow: 1,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "var(--gap-xl)",
    textAlign: "center",
    color: "var(--md-sys-color-on-surface)",
  },
});

/**
 * Server home component
 */
export const ServerHome: Component = () => {
  const params = useParams();
  const client = useClient();
  const server = createMemo(() => client()!.servers.get(params.server)!);

  const guest = createMemo(() => isGuestUser(client()!.user));

  /**
   * Guests only: path of the first channel, in sidebar order
   * (`orderedChannels`, the list ServerSidebar renders), that the guest may
   * open. The test is the one ChannelPage applies (`guestAllowsChannel` with
   * the guest's server id), so the page opened here is never the "not
   * available to guests" placeholder. Undefined when there is none, when the
   * channels have not arrived yet, or when this is not the guest's server.
   */
  const guestChannelPath = createMemo(() => {
    if (!guest()) return undefined;

    const guestServer = client()!.servers.get(params.server);
    if (!guestServer) return undefined;

    const guestServerId = client()!.user?.guestServerId;
    for (const category of guestServer.orderedChannels) {
      for (const channel of category.channels) {
        // An id the client cannot resolve comes back empty, and the policy
        // lets an empty channel through as "still loading". Skip it here.
        if (!(channel as typeof channel | undefined)) continue;

        if (
          guestAllowsChannel(channel, guestServerId) &&
          channel.havePermission("ViewChannel")
        ) {
          return channel.path;
        }
      }
    }

    return undefined;
  });

  return (
    // TODO: port the nice fallback
    <Switch fallback="No channels!">
      {/* A guest never falls through to the matches below. Going to "/" would
          loop: the shell sends a guest on "/" straight back to this page. The
          Show mounts Navigate once, when the first channel turns up, and a
          later change of pick does not navigate again. */}
      <Match when={guest()}>
        <Show
          when={guestChannelPath()}
          fallback={
            <GuestEmpty>
              <Trans>Nothing here is open to guests yet.</Trans>
            </GuestEmpty>
          }
        >
          <Navigate href={guestChannelPath()!} />
        </Show>
      </Match>
      <Match when={!server()}>
        <Navigate href={"/"} />
      </Match>
      <Match when={server().defaultChannel}>
        <Navigate href={`channel/${server().defaultChannel!.id}`} />
      </Match>
    </Switch>
  );
};
