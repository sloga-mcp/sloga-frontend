import { JSX, Show } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { typography } from "../design/Text";

/**
 * Small "Guest" pill shown beside the name of a temporary guest account.
 *
 * Renders nothing for everyone else. Safe inside a flex row and inside a
 * message header line.
 */
export function GuestTag(props: {
  /**
   * User the tag belongs to; only `guest === true` shows the pill
   */
  user?: { guest?: boolean } | null;
}): JSX.Element {
  const { t } = useLingui();

  return (
    <Show when={props.user?.guest === true}>
      <Pill
        data-guest-tag
        title={t`Temporary guest. Their messages are removed when they leave.`}
      >
        {t`Guest`}
      </Pill>
    </Show>
  );
}

/**
 * Same shape as the LIVE pill, in neutral colors: this is information, not a
 * warning.
 */
const Pill = styled("span", {
  base: {
    ...typography.raw({ class: "label", size: "small" }),

    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
    whiteSpace: "nowrap",
    verticalAlign: "middle",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    borderRadius: "var(--borderRadius-sm)",
    padding: "0 var(--gap-sm)",
    marginInlineStart: "var(--gap-sm)",
    fontWeight: 700,
    lineHeight: "1.4",
    userSelect: "none",
  },
});
