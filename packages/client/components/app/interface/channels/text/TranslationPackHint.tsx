import { Show, createSignal } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { packHintNeeded } from "@revolt/common/lib/deviceTranslation/bootstrap";
import { useModals } from "@revolt/modal";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Kept outside the component so a dismissal outlives channel switches and
 * remounts. It is deliberately not persisted: the hint may come back after
 * the app restarts.
 */
const [dismissed, setDismissed] = createSignal(false);

/**
 * One-line pointer to the language packs, shown above the message list once
 * a message could have been translated on this device had its pack been
 * installed. It only ever carries the fixed copy below: nothing about the
 * message that raised it is passed in or rendered.
 */
export function TranslationPackHint() {
  const { t } = useLingui();
  const { openModal } = useModals();

  function openLanguagePacks() {
    // Acting on the hint counts as having seen it
    setDismissed(true);
    openModal({
      type: "settings",
      config: "user",
      context: { page: "language" },
    });
  }

  return (
    <Show when={packHintNeeded() && !dismissed()}>
      <Bar role="status" aria-live="polite">
        <BarIcon>
          <Symbol size={20}>translate</Symbol>
        </BarIcon>
        <BarText>
          <Trans>
            Messages here can be translated on this device after you download a
            language pack.
          </Trans>
        </BarText>
        <BarActions>
          <Action type="button" onClick={openLanguagePacks}>
            <Trans>Language packs (beta)</Trans>
          </Action>
          <Dismiss
            type="button"
            aria-label={t`Dismiss`}
            title={t`Dismiss`}
            onClick={() => setDismissed(true)}
          >
            <Symbol size={16}>close</Symbol>
          </Dismiss>
        </BarActions>
      </Bar>
    </Show>
  );
}

/**
 * Row above the message list. It takes its own height from the column and
 * never overlaps the list.
 */
const Bar = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    flexShrink: 0,
    gap: "var(--gap-md)",
    rowGap: "var(--gap-sm)",
    marginBlockStart: "var(--gap-md)",
    paddingInline: "var(--gap-lg)",
    paddingBlock: "var(--gap-sm)",
    borderRadius: "var(--borderRadius-lg)",
    fontSize: "0.8125rem",
    color: "var(--md-sys-color-on-surface-variant)",
    background: "var(--md-sys-color-surface-container-high)",
  },
});

const BarIcon = styled("span", {
  base: {
    display: "flex",
    flexShrink: 0,
  },
});

/**
 * The copy, taking the room the buttons leave
 */
const BarText = styled("span", {
  base: {
    flex: "1 1 240px",
    minWidth: 0,
  },
});

const BarActions = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    flexShrink: 0,
    gap: "var(--gap-sm)",
  },
});

const Action = styled("button", {
  base: {
    paddingInline: "12px",
    paddingBlock: "6px",
    border: 0,
    borderRadius: "var(--borderRadius-full)",
    font: "inherit",
    fontWeight: "600",
    color: "var(--md-sys-color-primary)",
    background: "transparent",
    cursor: "pointer",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-highest)",
    },
    "&:focus-visible": {
      outline: "2px solid var(--md-sys-color-primary)",
      outlineOffset: "2px",
    },
  },
});

const Dismiss = styled("button", {
  base: {
    display: "grid",
    placeItems: "center",
    width: "28px",
    height: "28px",
    border: 0,
    borderRadius: "var(--borderRadius-full)",
    color: "inherit",
    background: "transparent",
    cursor: "pointer",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-highest)",
    },
    "&:focus-visible": {
      outline: "2px solid var(--md-sys-color-primary)",
      outlineOffset: "2px",
    },
  },
});
