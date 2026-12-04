import {
  JSX,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import { Plural, Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { useClient, useClientLifecycle } from "@revolt/client";
import { guestDaysLeft, isGuestUser } from "@revolt/client/guestPolicy";
import { useModals } from "@revolt/modal";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/** How often the day count is worked out again while the bar is mounted. */
const GUEST_BANNER_TICK_MS = 60 * 60 * 1000;

/**
 * Bar across the top of the app for a temporary guest: how long the pass has
 * left, and the way to turn it into a full account.
 *
 * Renders nothing unless the session is a guest session and the signed-in
 * user has arrived and is a guest. It cannot be closed.
 */
export function GuestBanner(): JSX.Element {
  const client = useClient();
  const { lifecycle } = useClientLifecycle();
  const { openModal } = useModals();

  // `client().user` is a plain field. `isGuestSession()` reads the lifecycle
  // state, so this runs again when the user arrives and when the client is
  // replaced.
  const guest = createMemo(() => {
    if (!lifecycle.isGuestSession()) return undefined;

    const user = client().user;
    return isGuestUser(user) ? user : undefined;
  });

  // The count only changes once a day, but a tab can stay open for days.
  const [now, setNow] = createSignal(Date.now());
  onMount(() => {
    const timer = setInterval(() => setNow(Date.now()), GUEST_BANNER_TICK_MS);
    onCleanup(() => clearInterval(timer));
  });

  const daysLeft = createMemo(() =>
    guestDaysLeft(guest()?.guestExpiresAt, now()),
  );

  return (
    <Show when={guest()}>
      <Bar data-guest-banner>
        <Symbol size={16}>schedule</Symbol>
        <Label>
          <Switch fallback={<Trans>You're here as a guest.</Trans>}>
            <Match when={daysLeft() === 0}>
              <Trans>Your guest pass ends today.</Trans>
            </Match>
            <Match when={daysLeft() !== undefined}>
              <Plural
                value={daysLeft() ?? 0}
                one="# day left as a guest."
                other="# days left as a guest."
              />
            </Match>
          </Switch>
        </Label>
        <Upgrade
          type="button"
          onClick={() => openModal({ type: "guest_upgrade" })}
        >
          <Trans>Create your account to keep this server</Trans>
        </Upgrade>
      </Bar>
    </Show>
  );
}

/**
 * Same slim strip as the Streamer Mode banner, in neutral colors: this is
 * information, not a warning. It sits in the normal flow above the layout and
 * wraps on a narrow screen, so it takes its own room and never lies over the
 * composer.
 */
const Bar = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    columnGap: "var(--gap-md)",
    rowGap: "2px",

    padding: "2px var(--gap-md)",
    fontSize: "0.8em",
    fontWeight: 600,
    textAlign: "center",

    fill: "var(--md-sys-color-on-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
    background: "var(--md-sys-color-secondary-container)",
  },
});

/**
 * Text beside the icon
 */
const Label = styled("span", {
  base: {
    minWidth: 0,
    overflowWrap: "anywhere",
  },
});

/**
 * The upgrade line, a real button that reads as a link
 */
const Upgrade = styled("button", {
  base: {
    minWidth: 0,
    padding: "0 2px",
    border: "none",
    borderRadius: "var(--borderRadius-sm)",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    fontWeight: 700,
    textAlign: "center",
    textDecoration: "underline",
    overflowWrap: "anywhere",
    cursor: "pointer",

    _hover: {
      background: "color-mix(in srgb, currentColor 15%, transparent)",
    },

    "&:focus-visible": {
      outline: "2px solid currentColor",
      outlineOffset: "1px",
    },
  },
});
