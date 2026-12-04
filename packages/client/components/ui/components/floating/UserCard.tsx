import { JSX, onMount, Show } from "solid-js";

import { useQuery } from "@tanstack/solid-query";
import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { useDevice } from "@revolt/common";
import { useModals } from "@revolt/modal";

import { Profile, isProfilePrivateError } from "../features";
import { GuestTag } from "../features/GuestTag";

/**
 * Base element for the card
 */
const base = cva({
  base: {
    // padding: "var(--gap-md)",

    color: "var(--md-sys-color-on-surface)",
    background: "var(--md-sys-color-surface-container-high)",
    boxShadow: "0 0 3px var(--md-sys-color-shadow)",

    width: "340px",
    height: "400px",

    borderRadius: "var(--borderRadius-xl)",
  },
});

/**
 * User Card
 */
export function UserCard(
  props: JSX.Directives["floating"]["userCard"] &
    object & { onClose: () => void },
) {
  const { isMobile } = useDevice();
  const { openModal } = useModals();
  const client = useClient();

  /**
   * The server refuses the full profile to a guest viewer and for a guest
   * target, so the request is not made and the card shows the cached user.
   */
  const skipProfile = () =>
    isGuestUser(client().user) || isGuestUser(props.user);

  const query = useQuery(() => ({
    queryKey: ["profile", props.user.id],
    queryFn: () => props.user.fetchProfile(),
    enabled: !skipProfile(),
    retry: (failureCount, error) =>
      !isProfilePrivateError(error) && failureCount < 3,
  }));

  function openFull() {
    openModal({ type: "user_profile", user: props.user, member: props.member });
    props.onClose();
  }

  onMount(() => {
    if (isMobile) openFull();
  });

  return (
    <Show when={!isMobile}>
      <div
        use:invisibleScrollable={{ class: base() }}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
        }}
      >
        <Grid>
          <Profile.Banner
            width={2}
            user={props.user}
            member={props.member}
            bannerUrl={query.data?.animatedBannerURL}
            onClick={openFull}
          />

          {/* the name is drawn inside the banner, so the tag sits under it */}
          <Show when={isGuestUser(props.user)}>
            <GuestRow>
              <GuestTag user={props.user} />
            </GuestRow>
          </Show>

          <Profile.Actions
            user={props.user}
            member={props.member}
            onClose={props.onClose}
            width={2}
          />
          <Profile.Roles member={props.member} />
          <Profile.Badges user={props.user} />
          <Profile.Status user={props.user} />
          <Profile.Joined user={props.user} member={props.member} />
          <Profile.Bio
            content={query.data?.content}
            isPrivate={isProfilePrivateError(query.error)}
            onClick={openFull}
          />
        </Grid>
      </div>
    </Show>
  );
}

const Grid = styled("div", {
  base: {
    display: "grid",
    gap: "var(--gap-md)",
    padding: "var(--gap-md)",
    gridTemplateColumns: "repeat(2, 1fr)",
  },
});

/**
 * Full-width row for the guest tag, so the pill keeps its own size
 */
const GuestRow = styled("div", {
  base: {
    display: "flex",
    gridColumn: "1 / 3",
  },
});
