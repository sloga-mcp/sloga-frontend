import {
  Show,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
} from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { appLocked } from "@revolt/client/appLock";
import type { Sensitivity } from "@revolt/common";
import { translate, translateLanguageName } from "@revolt/common";
import { reportPackNeeded } from "@revolt/common/lib/deviceTranslation/bootstrap";
import { useState } from "@revolt/state";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

interface Props {
  /**
   * Message text. This may be any message text, including decrypted E2EE
   * content: the translation router decides which engine may see it.
   */
  content: string;

  /**
   * How the text must be handled; only text tagged as unencrypted may leave
   * the device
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

  // What is being translated. The tuple keeps its identity until one of its
  // values really changes, so it can stand for "this request" below.
  const inputs = createMemo(
    () =>
      [props.content, target(), props.sensitivity, props.messageId] as const,
    undefined,
    {
      equals: (previous, next) =>
        previous.every((value, index) => value === next[index]),
    },
  );

  // Bumped to ask again for the same inputs.
  const [retry, setRetry] = createSignal(0);

  // The request in flight. Aborting it takes the text out of the on-device
  // engine's queue, so a row that scrolled away costs nothing.
  let active: AbortController | undefined;
  onCleanup(() => active?.abort());

  // The lock state is stored again, as a new object, every time the shell is
  // asked for it. Reading it through a memo passes on a real change only, so
  // a read that found nothing new does not start the request again.
  const locked = createMemo(() => appLocked());

  // The lock is part of the request: a row that was refused while the app
  // was locked asks again when it unlocks.
  const [translation] = createResource(
    () => [...inputs(), retry(), locked()] as const,
    async ([content, targetLanguage, sensitivity, messageId, , locked]) => {
      active?.abort();
      const controller = new AbortController();
      active = controller;

      // A locked app translates nothing, so the text is not handed on.
      if (locked) return { result: undefined, purged: false };

      // This runs before the effect that unlocks the translator. Asking at
      // once would still be refused as locked, so wait for that effect.
      await Promise.resolve();
      if (controller.signal.aborted || appLocked()) {
        return { result: undefined, purged: false };
      }

      const result = await translate(content, targetLanguage, {
        sensitivity,
        messageId,
        signal: controller.signal,
      });

      return {
        result,
        // Stopped, and not by this row: translations were purged while this
        // one was still waiting.
        purged:
          !controller.signal.aborted &&
          (result.status === "ok" ? undefined : result.reason) === "aborted",
      };
    },
  );

  // Nothing is read until the request settles, so a result for the previous
  // inputs is never shown.
  const settled = () =>
    translation.state === "ready" ? translation() : undefined;

  // Only a settled "ok" result renders; every skip renders nothing.
  const translated = () => {
    const result = settled()?.result;
    return result?.status === "ok" ? result : undefined;
  };

  const skipReason = () => {
    const result = settled()?.result;
    if (!result) return undefined;
    return result.status === "ok" ? undefined : result.reason;
  };

  createEffect(() => {
    if (skipReason() === "no-pack") reportPackNeeded();
  });

  // A purge stops every waiting translation, including those of rows that
  // are still on screen. Such a row asks again, once: the inputs a retry was
  // spent on are remembered, so a second purge leaves the row untranslated
  // instead of starting a loop.
  let retried: ReturnType<typeof inputs> | undefined;
  createEffect(() => {
    if (!settled()?.purged) return;
    const current = inputs();
    if (retried === current) return;
    retried = current;
    setRetry((count) => count + 1);
  });

  return (
    <Show when={translated()}>
      {(result) => (
        <Translated>
          <span dir="auto">{result().text}</span>
          <Caption>
            <Symbol size={12}>translate</Symbol>
            <Show
              when={result().engine === "device"}
              fallback={
                <Trans>
                  Translated from {translateLanguageName(result().source)}
                </Trans>
              }
            >
              <Trans>
                Translated on this device from{" "}
                {translateLanguageName(result().source)}
              </Trans>
            </Show>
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
