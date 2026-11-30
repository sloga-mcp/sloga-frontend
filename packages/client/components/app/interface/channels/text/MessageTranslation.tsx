import { Show, createResource } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import type { Sensitivity } from "@revolt/common";
import { translate, translateLanguageName } from "@revolt/common";
import { useState } from "@revolt/state";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

interface Props {
  /**
   * Message text. This may be any message text, including decrypted E2EE
   * content: the translation router decides which engine may see it.
   */
  content: string;

  /**
   * How the text must be handled; anything but "plain" stays on the device
   */
  sensitivity: Sensitivity;

  /**
   * Message ID, the cache identity for sensitive text
   */
  messageId: string;
}

/**
 * Automatic translation of a message, rendered beneath the original content.
 * Renders nothing while loading, on failure, or whenever the router skips
 * the text (same language, no permitted engine, locked, and so on).
 */
export function MessageTranslation(props: Props) {
  const state = useState();

  const target = () =>
    (state.settings.getValue("translation:target") as string) ?? "en";

  const [translation] = createResource(
    () =>
      [props.content, target(), props.sensitivity, props.messageId] as const,
    ([content, targetLanguage, sensitivity, messageId]) =>
      translate(content, targetLanguage, { sensitivity, messageId }),
  );

  // Only a settled "ok" result renders; every skip renders nothing.
  const translated = () => {
    if (translation.state !== "ready") return undefined;
    const result = translation();
    return result.status === "ok" ? result : undefined;
  };

  return (
    <Show when={translated()}>
      {(result) => (
        <Translated>
          <span>{result().text}</span>
          <Caption>
            <Symbol size={12}>translate</Symbol>
            <Trans>
              Translated from {translateLanguageName(result().source)}
            </Trans>
          </Caption>
        </Translated>
      )}
    </Show>
  );
}

const Translated = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    marginTop: "2px",
    paddingInlineStart: "var(--gap-sm)",
    borderInlineStart:
      "2px solid var(--md-sys-color-outline-variant, var(--md-sys-color-outline))",
    color: "var(--md-sys-color-on-surface-variant)",
    wordBreak: "break-word",
  },
});

const Caption = styled("span", {
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    fontSize: "0.75em",
    opacity: 0.7,
    userSelect: "none",
  },
});
