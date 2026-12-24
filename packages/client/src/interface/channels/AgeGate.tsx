import { JSXElement, Show, createSignal } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { useState } from "@revolt/state";
import { LAYOUT_SECTIONS } from "@revolt/state/stores/Layout";
import { Button, Checkbox, Text, iconSize } from "@revolt/ui";

import MdWarning from "@material-design-icons/svg/round/warning.svg?component-solid";

/**
 * Age gate filter for any content
 *
 * Entirely local, and a single global attestation: one "I am at least 18"
 * confirmation covers every mature channel on this device. There used to be a
 * second, per-channel consent key alongside it, which meant an imported server
 * with 30+ mature channels prompted on every one of them; that key is gone.
 * Spoiler and password gates stay per-channel by design — an age attestation
 * is about the person, not the channel.
 *
 * There is deliberately no region lookup. The upstream client asked a
 * third-party geolocation service on every mature-channel view, which handed
 * the viewer's IP to a server we do not operate — at odds with the no-IP-logs
 * posture — and in the shells whose CSP does not allow that origin the request
 * was refused, so the channel was gated permanently. A region check that only
 * works with a third party in the loop is not one we want; if a jurisdiction
 * ever needs one it belongs on our own API.
 */
export function AgeGate(props: {
  enabled: boolean;
  contentName: string;
  children: JSXElement;
}) {
  const state = useState();

  const confirmed = () =>
    state.layout.getSectionState(LAYOUT_SECTIONS.MATURE, false);

  /**
   * Whether the box is ticked, held locally rather than in the store.
   *
   * The gate unmounts the instant the attestation is written, so binding the
   * checkbox straight to the store would leave "Enter Channel" unreachable and
   * would fire an irreversible, device-wide attestation on one stray tap.
   * Ticking arms the button; pressing it commits.
   */
  const [agreed, setAgreed] = createSignal(false);

  return (
    // No Suspense boundary here, on purpose. AgeGate mounts on *every* text
    // channel and forum, and a boundary around the whole chat did two things
    // to anything that loads inside it:
    //  - the router changes page inside `startTransition`, which waits for
    //    every load read under a boundary that is already showing. One
    //    request that never settled (a phone changing network) kept the old
    //    channel on screen, whatever was tapped, until the app restarted.
    //  - a load started outside a navigation swapped the chat for the
    //    spinner. That takes the composer off the page, so it lost focus and
    //    the phone keyboard closed mid-word.
    // Loads in the chat show their own state instead. A boundary around one
    // panel is fine if it is new for each channel (see ThreadsListSidebar).
    <Show when={props.enabled && !confirmed()} fallback={props.children}>
      <Base>
        <MdWarning {...iconSize("8em")} />
        <Text class="headline" size="large">
          {props.contentName}
        </Text>

        <Text class="body" size="large">
          <Trans>This channel is marked as mature.</Trans>
        </Text>

        <Confirmation>
          <Checkbox
            checked={agreed()}
            onChange={(event) => setAgreed(event.currentTarget.checked)}
          />
          <Text class="body" size="large">
            <Trans>I confirm that I am at least 18 years old.</Trans>
          </Text>
        </Confirmation>

        <Actions>
          <Button variant="text" onPress={() => history.back()}>
            <Trans>Back</Trans>
          </Button>
          <Button
            variant="filled"
            isDisabled={!agreed()}
            onPress={() =>
              // setSectionState, not toggleSectionState: idempotent, and it
              // cannot accidentally un-attest.
              state.layout.setSectionState(LAYOUT_SECTIONS.MATURE, true)
            }
          >
            <Trans>Enter Channel</Trans>
          </Button>
        </Actions>
      </Base>
    </Show>
  );
}

const Base = styled("div", {
  base: {
    height: "100%",

    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    padding: "var(--gap-lg)",
    userSelect: "none",
    overflowY: "auto",
    color: "var(--md-sys-color-on-surface)",

    "& svg": {
      // TODO
      fill: "orange",
    },

    gap: "var(--gap-md)",
  },
});

const Confirmation = styled("label", {
  base: {
    display: "flex",
    gap: "var(--gap-sm)",
    alignItems: "center",
  },
});

const Actions = styled("div", {
  base: {
    display: "flex",
    marginTop: "var(--gap-lg)",
    gap: "var(--gap-lg)",
  },
});
