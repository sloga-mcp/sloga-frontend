import { Show, createMemo, createSignal } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import type { ChunkedTarget, E2EEBridge } from "@revolt/client/e2ee";
import { Symbol } from "@revolt/ui/components/utils/Symbol";
import { humanFileSize } from "@revolt/ui/components/utils/files/humanFileSize";

import {
  type ChunkedCardAction,
  type ChunkedCardTone,
  type ChunkedSaveNote,
  chunkedCardModel,
  chunkedCardTaps,
  chunkedLineCopy,
  chunkedSaveNoteCopy,
  runChunkedSave,
} from "./chunkedFileCardView";

/**
 * A large end-to-end encrypted file (above the chunked floor), for DMs,
 * groups and Protected channels alike.
 *
 * Never rendered inline: the native side downloads it in parts, verifies it
 * and saves it to a place the user picks, so neither the bytes nor a path,
 * URL or token reach this realm. The card shows the name, the size, the
 * bridge's state for the file, and the buttons that state allows. What it
 * shows is decided in `chunkedFileCardView.ts`; the buttons call its
 * handlers on a press and at no other time.
 */
export function ChunkedFileCard(props: {
  e2ee: E2EEBridge;
  target: ChunkedTarget;
  name: string;
  size: number;
  arrivedTooEarly?: boolean;
}) {
  const { t } = useLingui();

  const view = createMemo(() => props.e2ee.chunkedView(props.target));
  const model = createMemo(() =>
    chunkedCardModel({
      view: view(),
      arrivedTooEarly: props.arrivedTooEarly,
    }),
  );
  const offers = (action: ChunkedCardAction) =>
    model().actions.includes(action);

  /** A save is waiting on the picker or the shell. */
  const [saving, setSaving] = createSignal(false);
  const [saveNote, setSaveNote] = createSignal<ChunkedSaveNote | null>(null);
  /** The user pressed something here, so the state line is read out. */
  const [asked, setAsked] = createSignal(false);

  /** Read at the press, so a changed row is never pressed for the old one. */
  const taps = () => chunkedCardTaps(props.e2ee, props.target);

  function download() {
    setAsked(true);
    setSaveNote(null);
    taps().download();
  }

  function cancel() {
    setAsked(true);
    taps().cancel();
  }

  async function save() {
    if (saving()) return;
    setAsked(true);
    setSaving(true);
    setSaveNote(null);
    const note = await runChunkedSave(taps().save);
    setSaving(false);
    setSaveNote(note);
  }

  const line = () => chunkedLineCopy(model().line, Date.now());
  const note = () => {
    const n = saveNote();
    return n !== null && offers("save") ? chunkedSaveNoteCopy(n) : null;
  };

  const downloadText = () => {
    const size = humanFileSize(props.size);
    return t`Download (${size})`;
  };
  const downloadLabel = () => {
    const file = props.name;
    const size = humanFileSize(props.size);
    return t`Download ${file} (${size})`;
  };
  const retryLabel = () => {
    const file = props.name;
    return t`Try to download ${file} again`;
  };
  const cancelLabel = () => {
    const file = props.name;
    return t`Stop downloading ${file}`;
  };
  const saveLabel = () => {
    const file = props.name;
    return t`Save ${file}`;
  };

  return (
    <FileCard tone={model().tone} aria-busy={model().busy}>
      <Symbol>{glyph(model().tone, model().busy)}</Symbol>
      <Details>
        <FileName dir="auto">{props.name}</FileName>
        <Hint>{humanFileSize(props.size)}</Hint>
        <Show when={model().progress}>
          {(progress) => (
            <div class={progressRow}>
              <div
                class={track}
                role="progressbar"
                aria-label={line() ?? props.name}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress().percent ?? undefined}
              >
                <div
                  class={fill}
                  data-indeterminate={
                    progress().percent === null ? "" : undefined
                  }
                  style={{ width: `${progress().percent ?? 100}%` }}
                />
              </div>
              <Show when={progress().percent !== null}>
                <Hint aria-hidden="true">{progress().percent}%</Hint>
              </Show>
            </div>
          )}
        </Show>
        <Show when={line()}>
          {(text) => (
            <Hint role={asked() ? "status" : undefined}>{text()}</Hint>
          )}
        </Show>
        <Show when={note()}>
          {(text) => <Hint role="status">{text()}</Hint>}
        </Show>
      </Details>
      <Show when={offers("download")}>
        <button
          type="button"
          class={action}
          aria-label={downloadLabel()}
          title={downloadLabel()}
          onClick={download}
        >
          <Symbol>download</Symbol>
          <span>{downloadText()}</span>
        </button>
      </Show>
      <Show when={offers("retry")}>
        <button
          type="button"
          class={action}
          aria-label={retryLabel()}
          title={retryLabel()}
          onClick={download}
        >
          <Symbol>refresh</Symbol>
          <span>{t`Retry`}</span>
        </button>
      </Show>
      <Show when={offers("cancel")}>
        <button
          type="button"
          class={action}
          aria-label={cancelLabel()}
          title={cancelLabel()}
          onClick={cancel}
        >
          <Symbol>close</Symbol>
          <span>{t`Cancel`}</span>
        </button>
      </Show>
      <Show when={offers("save")}>
        <button
          type="button"
          class={action}
          aria-label={saveLabel()}
          title={saveLabel()}
          disabled={saving()}
          onClick={() => void save()}
        >
          <Symbol>download</Symbol>
          <span>{t`Save`}</span>
        </button>
      </Show>
    </FileCard>
  );
}

/** The card's glyph; a spinner while something moves. */
function glyph(tone: ChunkedCardTone, busy: boolean): string {
  if (busy) return "progress_activity";
  switch (tone) {
    case "error":
      return "gpp_bad";
    case "problem":
      return "error";
    case "quiet":
      return "cloud_off";
    default:
      return "lock";
  }
}

const FileCard = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    gap: "var(--gap-md)",
    alignItems: "center",
    width: "fit-content",
    maxWidth: "min(420px, 100%)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
  },
  variants: {
    // every ChunkedCardTone has a key: tsc refuses a tone without one
    tone: {
      // same deep purple as the other encrypted file cards
      card: {
        color: "white",
        background: "#2E1A5E",
      },
      quiet: {
        color: "var(--md-sys-color-on-surface-variant)",
        background: "var(--md-sys-color-surface-container-high)",
      },
      problem: {
        color: "var(--md-sys-color-on-surface)",
        background: "var(--md-sys-color-surface-container-high)",
        border: "1px solid var(--md-sys-color-outline)",
      },
      // bytes that failed verification, as EncryptedAttachment shows them
      error: {
        color: "var(--md-sys-color-on-error-container)",
        background: "var(--md-sys-color-error-container)",
      },
    },
  },
});

const Details = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-xs)",
    flex: "1 1 160px",
    minWidth: 0,
  },
});

/** Untrusted text: isolated so it can't reorder what is around it. */
const FileName = styled("span", {
  base: {
    overflowWrap: "anywhere",
    unicodeBidi: "isolate",
    textAlign: "match-parent",
  },
});

const Hint = styled("span", {
  base: {
    fontSize: "12px",
    opacity: 0.8,
  },
});

const progressRow = css({
  display: "flex",
  alignItems: "center",
  gap: "var(--gap-sm)",
});

const track = css({
  flex: "1 1 auto",
  minWidth: "80px",
  height: "6px",
  borderRadius: "var(--borderRadius-full)",
  overflow: "hidden",
  background: "rgba(255, 255, 255, 0.2)",
});

const fill = css({
  height: "100%",
  borderRadius: "var(--borderRadius-full)",
  background: "#FF8A00",
  transition: "width 0.2s linear",
  "&[data-indeterminate]": {
    opacity: 0.4,
  },
});

/** Brand orange, matching the other file cards' download button. */
const action = css({
  appearance: "none",
  border: 0,
  display: "inline-flex",
  alignItems: "center",
  gap: "var(--gap-xs)",
  flexShrink: 0,
  cursor: "pointer",
  padding: "var(--gap-sm) var(--gap-md)",
  borderRadius: "var(--borderRadius-full)",
  fontSize: "13px",
  fontWeight: 600,
  background: "#FF8A00",
  color: "#2E1A5E",
  "&:hover": {
    background: "#FFA333",
  },
  "&:disabled": {
    cursor: "default",
    opacity: 0.5,
  },
});
