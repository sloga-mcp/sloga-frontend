import { Show, createMemo } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { css } from "styled-system/css";

import { useTime } from "@revolt/i18n";
import { Symbol } from "@revolt/ui/components/utils/Symbol";
import { useMinuteClock } from "@revolt/ui/components/utils/minuteClock";

import { deletesIn } from "./deletesIn";

/**
 * Caption row: clock icon, then the countdown.
 *
 * `alignSelf` keeps the row as wide as its text when the parent is a column,
 * so the hover title belongs to the caption and not to the blank space
 * beside it.
 */
const caption = css({
  display: "flex",
  alignItems: "center",
  alignSelf: "flex-start",
  gap: "var(--gap-sm)",
  marginTop: "var(--gap-xs)",

  fontSize: "12px",
  lineHeight: "1rem",
  whiteSpace: "nowrap",
  userSelect: "none",
  color: "var(--md-sys-color-on-surface-variant)",
});

interface Props {
  /**
   * When the server deletes the file
   */
  expiresAt: Date;
}

/**
 * "Deletes in 3 h 12 min" under an attachment the server is going to delete.
 *
 * Draws nothing when the date is not a usable one. The wording is refreshed
 * by the shared minute clock, so any number of these cost one timer.
 */
export function AttachmentExpiry(props: Props) {
  const { t } = useLingui();
  const dayjs = useTime();
  const now = useMinuteClock();

  const remaining = createMemo(() => deletesIn(props.expiresAt, now()));

  /**
   * Caption text, undefined when there is nothing to show.
   *
   * The values go into bare locals named `days`, `hours` and `minutes`
   * because lingui builds the message id from the placeholder names. Any
   * other expression inside `${}` (`state.hours`, say) makes a different id
   * that is in no catalog, and the caption renders as a hash code.
   */
  const label = () => {
    const state = remaining();

    switch (state.kind) {
      case "days": {
        const days = state.days;
        const hours = state.hours;
        return t`Deletes in ${days} d ${hours} h`;
      }
      case "hours": {
        const hours = state.hours;
        const minutes = state.minutes;
        return t`Deletes in ${hours} h ${minutes} min`;
      }
      case "minutes": {
        const minutes = state.minutes;
        return t`Deletes in ${minutes} min`;
      }
      case "soon":
        return t`Deleting soon`;
      case "none":
        return undefined;
    }
  };

  /**
   * Exact local date and time of deletion, for the hover title
   */
  const exact = () => dayjs(props.expiresAt).format("LLLL");

  return (
    <Show when={label()}>
      {(text) => (
        <div class={caption} title={exact()}>
          <Symbol size={14}>schedule</Symbol>
          <span>{text()}</span>
        </div>
      )}
    </Show>
  );
}
