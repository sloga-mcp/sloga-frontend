import {
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { CONFIGURATION } from "@revolt/common";
import { useVoice } from "@revolt/rtc";
import { ScreenShareQualityName } from "@revolt/state/stores/Voice";
import { IconButton } from "@revolt/ui/components/design";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * In-call stream quality switcher: changes the resolution/framerate tier of
 * the screen share that is already running, so a sharer no longer has to stop
 * and restart the share (or leave the call) to pick a different quality.
 *
 * Renders only while a web/desktop share is live AND more than one tier is on
 * offer — `screenShareQualityName()` is `undefined` for the Android native leg
 * and for a share still in the OS picker, and one tier is nothing to choose.
 * The pick applies to this share only; the stored default is untouched.
 */
export function VoiceScreenShareQualityButton(props: { size: "xs" | "sm" }) {
  const voice = useVoice();
  const { t } = useLingui();
  const [open, setOpen] = createSignal(false);

  let container: HTMLDivElement | undefined;

  function onPointerDown(event: PointerEvent) {
    if (container && !container.contains(event.target as Node)) close();
  }

  function close() {
    setOpen(false);
    document.removeEventListener("pointerdown", onPointerDown);
  }

  function toggle() {
    if (open()) {
      close();
    } else {
      setOpen(true);
      document.addEventListener("pointerdown", onPointerDown);
    }
  }

  onCleanup(() => document.removeEventListener("pointerdown", onPointerDown));

  function pick(name: ScreenShareQualityName) {
    close();
    // Not skipped when `name` is the checked tier: the checkmark only moves
    // once an apply FINISHES, so picking it again is how a user undoes a
    // switch that is still in flight. Re-applying the current tier is a
    // harmless no-op otherwise.
    void voice.setScreenShareQuality(name);
  }

  const visible = () =>
    CONFIGURATION.ENABLE_VIDEO &&
    !!voice.screenShareQualityName() &&
    voice.screenShareQualityOptions().length > 1;

  // A share that ends with the menu open must not bring it back open on the
  // next share (the `<Show>` unmounts the menu but would keep `open()`).
  createEffect(() => {
    if (!visible()) untrack(close);
  });

  return (
    <Show when={visible()}>
      <Container ref={container}>
        <Show when={open()}>
          <Overlay>
            <SectionHeader>
              <Symbol>hd</Symbol>
              <span>
                <Trans>Stream quality</Trans>
              </span>
            </SectionHeader>
            <For each={voice.screenShareQualityOptions()}>
              {(option) => (
                <QualityRow
                  role="menuitemradio"
                  aria-checked={voice.screenShareQualityName() === option.name}
                  aria-selected={voice.screenShareQualityName() === option.name}
                  onClick={() => pick(option.name)}
                >
                  <QualityLabel>{option.fullName}</QualityLabel>
                  <Symbol>
                    {voice.screenShareQualityName() === option.name
                      ? "radio_button_checked"
                      : "radio_button_unchecked"}
                  </Symbol>
                </QualityRow>
              )}
            </For>
          </Overlay>
        </Show>
        <IconButton
          size={props.size}
          variant={open() ? "filled" : "tonal"}
          onPress={toggle}
          use:floating={{
            tooltip: {
              placement: "top",
              content: t`Stream quality`,
            },
          }}
        >
          <Symbol>hd</Symbol>
        </IconButton>
      </Container>
    </Show>
  );
}

// NOTE: intentionally NOT position:relative — same containing-block trick as
// VoiceDeviceSelector. The bar sits inside `VoiceCallControls`, which has
// `overflow: hidden`; leaving this static lets the absolute Overlay resolve its
// containing block to the call Card above the clipping box. The wrapper still
// groups button + overlay for click-outside detection.
const Container = styled("div", {
  base: {
    display: "flex",
  },
});

const Overlay = styled("div", {
  base: {
    position: "absolute",
    // Fixed offset (not `100%`): the containing block is the call Card, not
    // this wrapper — sit just above the controls bar and grow upward.
    bottom: "64px",
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: 10,

    display: "flex",
    flexDirection: "column",
    gap: "2px",

    padding: "var(--gap-md)",
    maxHeight: "min(420px, 60vh)",
    minWidth: "220px",
    overflowY: "auto",

    borderRadius: "var(--borderRadius-md)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface)",
    boxShadow: "0 4px 16px rgba(0,0,0,0.3)",
  },
});

const SectionHeader = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",

    padding: "var(--gap-sm) var(--gap-sm) 2px",
    fontSize: "0.7rem",
    fontWeight: 600,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    opacity: 0.6,
  },
});

const QualityRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--gap-md)",

    padding: "var(--gap-sm) var(--gap-md)",
    borderRadius: "var(--borderRadius-md)",
    cursor: "pointer",
    userSelect: "none",

    transition: "background 0.1s",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-high)",
    },

    "&[aria-selected='true']": {
      background: "var(--md-sys-color-secondary-container)",
      color: "var(--md-sys-color-on-secondary-container)",
    },
  },
});

const QualityLabel = styled("span", {
  base: {
    fontSize: "0.85rem",
    whiteSpace: "nowrap",
  },
});
