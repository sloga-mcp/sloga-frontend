import { Show, createEffect, createResource, createSignal, onCleanup } from "solid-js";

import { styled } from "styled-system/jsx";

import { translate, translateLanguageName } from "@revolt/common";
import { classifyCall } from "@revolt/common/lib/translationSensitivity";
import { useVoice } from "@revolt/rtc";
import { useState } from "@revolt/state";

/**
 * Translated live caption overlaid on a participant tile. Reads the speaker's
 * latest transcript from the caption store and renders it translated into the
 * viewer's chosen caption language. The caption is translated through the
 * translation router, which never sends caption text from a call that is not
 * provably plaintext to Google.
 * Interim transcripts are debounced so we don't translate every keystroke.
 */
export function ParticipantCaption(props: { identity: string }) {
  const voice = useVoice();
  const state = useState();

  // Fails closed: "plain" only while connected to a call that cannot be
  // encrypted or whose mode is exactly "off".
  const sensitivity = () =>
    classifyCall({
      capable: voice.callE2EECapable(),
      modeKind: voice.callMode()?.kind,
      connected: voice.state() === "CONNECTED",
    });

  const enabled = () => !!state.settings.getValue("captions:enabled");
  const target = () =>
    (state.settings.getValue("captions:target") as string) || "en";

  const entry = () => voice.captions.entries.get(props.identity);

  // Debounce interim text; finalized utterances apply immediately.
  const [pending, setPending] = createSignal("");
  createEffect(() => {
    const current = entry();
    if (!enabled() || !current || !current.text.trim()) {
      setPending("");
      return;
    }
    if (current.isFinal) {
      setPending(current.text);
      return;
    }
    const handle = setTimeout(() => setPending(current.text), 450);
    onCleanup(() => clearTimeout(handle));
  });

  const [caption] = createResource(
    () => {
      const text = pending();
      if (!text) return null;
      // Reading the sensitivity here re-runs the translation on a mode change.
      return { text, target: target(), sensitivity: sensitivity() };
    },
    async (input) => {
      // No messageId: captions are never cached as sensitive.
      const result = await translate(input.text, input.target, {
        sensitivity: input.sensitivity,
      });
      // Anything but "ok" (same language, no engine allowed for this call,
      // failure) falls back to the original transcript so something still shows.
      if (result.status !== "ok")
        return { text: input.text, original: null, source: null };
      return {
        text: result.text,
        original: input.text,
        source: translateLanguageName(result.source),
      };
    },
  );

  return (
    <Show when={enabled() && pending() && caption.latest}>
      <CaptionBar>
        <TranslatedText>{caption.latest!.text}</TranslatedText>
        <Show when={caption.latest!.original}>
          <OriginalLine>
            {caption.latest!.source}: {caption.latest!.original}
          </OriginalLine>
        </Show>
      </CaptionBar>
    </Show>
  );
}

const CaptionBar = styled("div", {
  base: {
    gridArea: "1/1",
    alignSelf: "end",
    justifySelf: "center",

    maxWidth: "92%",
    marginBottom: "34px",
    padding: "3px 10px",

    borderRadius: "6px",
    background: "rgba(0,0,0,0.66)",
    color: "#fff",
    fontSize: "13px",
    lineHeight: 1.35,
    textAlign: "center",
    wordBreak: "break-word",

    pointerEvents: "none",
    zIndex: 5,
  },
});

const TranslatedText = styled("div", {
  base: {
    // Bound the overlay so a long caption can't cover the tile/chrome.
    maxHeight: "4.4em",
    overflow: "hidden",
  },
});

const OriginalLine = styled("div", {
  base: {
    // Pre-translation transcript, one dimmed line under the translation.
    fontSize: "11px",
    color: "rgba(255,255,255,0.65)",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
    maxWidth: "100%",
  },
});
