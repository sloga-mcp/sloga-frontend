import { Show, createMemo } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { css } from "styled-system/css";

import { useTime } from "@revolt/i18n";
import { Symbol } from "@revolt/ui/components/utils/Symbol";
import { useSecondClock } from "@revolt/ui/components/utils/secondClock";

import { deletesInShort } from "./deletesIn";

/**
 * Caption row: timer icon, then the countdown. Same look as the attachment
 * countdown (`AttachmentExpiry`).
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
   * When the message disappears, epoch milliseconds
   */
  expiresAt: number;
}

/**
 * "Disappears in 4 min 12 s" under a timed encrypted message, text and
 * media rows alike. At zero it says "Disappearing now" until the row is
 * removed (the removal is the bridge's sweep, never this caption).
 *
 * Draws nothing for a deadline that is not a usable number. Refreshed by
 * the shared second clock, so any number of these cost one timer, and that
 * timer runs only while one of them is mounted.
 */
export function DisappearsIn(props: Props) {
  const { t } = useLingui();
  const dayjs = useTime();
  const now = useSecondClock();

  const remaining = createMemo(() => deletesInShort(props.expiresAt, now()));

  /**
   * Caption text, undefined when there is nothing to show.
   *
   * The values go into bare locals named `hours`, `minutes` and `seconds`
   * because lingui builds the message id from the placeholder names. Any
   * other expression inside `${}` (`state.hours`, say) makes a different id
   * that is in no catalog, and the caption renders as a hash code.
   */
  const label = () => {
    const state = remaining();

    switch (state.kind) {
      case "hours": {
        const hours = state.hours;
        const minutes = state.minutes;
        return t`Disappears in ${hours} h ${minutes} min`;
      }
      case "minutes": {
        const minutes = state.minutes;
        const seconds = state.seconds;
        return t`Disappears in ${minutes} min ${seconds} s`;
      }
      case "seconds": {
        const seconds = state.seconds;
        return t`Disappears in ${seconds} s`;
      }
      case "soon":
        return t`Disappearing now`;
      case "none":
        return undefined;
    }
  };

  /**
   * Exact local date and time it disappears, to the second, for the title
   */
  const exact = () => dayjs(props.expiresAt).format("LL LTS");

  return (
    <Show when={label()}>
      {(text) => (
        <div class={caption} title={exact()} data-disappears-in>
          <Symbol size={14}>timer</Symbol>
          <span>{text()}</span>
        </div>
      )}
    </Show>
  );
}
