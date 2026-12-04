import { Show } from "solid-js";

import { useQuery } from "@tanstack/solid-query";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import {
  Dialog,
  DialogProps,
  Profile,
  isProfilePrivateError,
} from "@revolt/ui";
import { GuestTag } from "@revolt/ui/components/features/GuestTag";

import { useModals } from "..";
import { Modals } from "../types";

export function UserProfileModal(
  props: DialogProps & Modals & { type: "user_profile" },
) {
  const { openModal } = useModals();
  const client = useClient();

  /**
   * Whether the full profile may be asked for. The server refuses it to a
   * guest and refuses everyone the profile of a guest, a guest's own
   * included, so no request is made and the modal shows what the cached
   * user has.
   */
  const canFetchProfile = () =>
    !isGuestUser(client().user) && !isGuestUser(props.user);

  const query = useQuery(() => ({
    queryKey: ["profile", props.user.id],
    queryFn: () => props.user.fetchProfile(),
    enabled: canFetchProfile(),
    retry: (failureCount, error) =>
      !isProfilePrivateError(error) && failureCount < 3,
  }));

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      minWidth={560}
      padding={8}
    >
      <Grid>
        <Profile.Banner
          width={3}
          user={props.user}
          member={props.member}
          bannerUrl={query.data?.animatedBannerURL}
          onClick={
            query.data?.banner
              ? () =>
                  openModal({ type: "image_viewer", file: query.data!.banner! })
              : undefined
          }
          onClickAvatar={(e) => {
            e.stopPropagation();

            if (props.user.avatar) {
              openModal({ type: "image_viewer", file: props.user.avatar });
            }
          }}
        />

        <Show when={isGuestUser(props.user)}>
          <GuestRow>
            <GuestTag user={props.user} />
          </GuestRow>
        </Show>

        <Profile.Actions
          user={props.user}
          member={props.member}
          onClose={props.onClose}
          width={3}
        />
        <Profile.Roles member={props.member} />
        <Profile.Status user={props.user} />
        <Profile.Connections user={props.user} />
        <Profile.GameIds links={query.data?.links} />
        <Profile.Badges user={props.user} />
        <Profile.Joined user={props.user} member={props.member} />
        <Profile.Mutuals user={props.user} member={props.member} />
        <Profile.Bio
          content={query.data?.content}
          isPrivate={isProfilePrivateError(query.error)}
          full
        />
        <Profile.Respect user={props.user} />
      </Grid>
    </Dialog>
  );
}

const Grid = styled("div", {
  base: {
    display: "grid",
    gap: "var(--gap-md)",
    padding: "var(--gap-md)",
    gridTemplateColumns: "repeat(3, 1fr)",
  },
});

/**
 * Full-width row for the Guest tag, right under the banner that has the name
 */
const GuestRow = styled("div", {
  base: {
    gridColumn: "1 / 4",
  },
});
