import { createEffect, createMemo, on, onCleanup, onMount } from "solid-js";

import { useClient, useClientLifecycle } from "@revolt/client";
import { appLocked } from "@revolt/client/appLock";
import {
  deviceTranslation,
  deviceTranslationAvailable,
  shutdownDeviceTranslation,
} from "@revolt/common/lib/deviceTranslation/bootstrap";
import {
  purgeAll,
  purgeSensitive,
  setLocked,
  setPreferredEngine,
} from "@revolt/common/lib/translation";

import { useState } from ".";

// #region translation-purge-wiring
/** The client events that end a message's translations. */
type PurgeEvent =
  | "messageDelete"
  | "messageDeleteId"
  | "messageDeleteBulk"
  | "messageUpdate";

/** The part of the client the purge wiring listens on. */
export interface PurgeEventSource {
  on(event: PurgeEvent, listener: (...args: never[]) => void): unknown;
  removeListener(
    event: PurgeEvent,
    listener: (...args: never[]) => void,
  ): unknown;
}

/**
 * Forget a message's translations when the message goes away or changes.
 *
 * A deleted message must not leave its translated text behind, and an edit
 * makes the old translation wrong: the purge also stops a translation still
 * running on the old text. Only ids pass through here, never message text.
 *
 * `messageDeleteId` fires for every deletion and `messageDelete` only for a
 * cached row; both are wired, since some deletions announce only one of
 * them. Purging an id twice is harmless.
 *
 * Pure and import-free on purpose: `TranslationWorker.test.ts` lifts this
 * region out of the `.tsx` (which `node --test` cannot load) and runs it.
 *
 * @param client Where the events come from
 * @param purge Called with the id of each message to forget
 * @returns Removes every listener this call added
 */
export function wireTranslationPurges(
  client: PurgeEventSource,
  purge: (messageId: string) => void,
): () => void {
  // An id that is not a non-empty string is dropped: a purge without an id
  // means "forget everything", which one odd event must never trigger.
  const forget = (id: unknown) => {
    if (typeof id === "string" && id !== "") purge(id);
  };
  const forgetMessage = (message: unknown) =>
    forget((message as { id?: unknown } | null | undefined)?.id);

  const onDelete = (message: unknown) => forgetMessage(message);
  const onDeleteId = (id: unknown) => forget(id);
  const onDeleteBulk = (messages: unknown) => {
    if (!Array.isArray(messages)) return;
    for (const message of messages) forgetMessage(message);
  };
  const onUpdate = (message: unknown) => forgetMessage(message);

  client.on("messageDelete", onDelete);
  client.on("messageDeleteId", onDeleteId);
  client.on("messageDeleteBulk", onDeleteBulk);
  client.on("messageUpdate", onUpdate);

  return () => {
    client.removeListener("messageDelete", onDelete);
    client.removeListener("messageDeleteId", onDeleteId);
    client.removeListener("messageDeleteBulk", onDeleteBulk);
    client.removeListener("messageUpdate", onUpdate);
  };
}
// #endregion translation-purge-wiring

/**
 * Keeps the translation router in step with the app: which engine the user
 * chose, and when translated text has to be forgotten.
 */
export function TranslationWorker() {
  const state = useState();
  const client = useClient();
  const { lifecycle } = useClientLifecycle();

  // The router starts with no engine chosen; the setting is the only thing
  // that chooses one. Tracks the setting alone. Leaving the page tree does
  // not undo the choice: the router outlives this component.
  createEffect(
    on(
      () => state.settings.getValue("translation:engine"),
      (engine) => {
        setPreferredEngine(engine ?? null);
        // Asking for the translator is what registers the on-device engine.
        // Only a window that has one asks, so nothing is built (and no
        // worker code is requested) on the website or a phone.
        if (deviceTranslationAvailable()) deviceTranslation();
      },
    ),
  );

  // Translations belong to the session that produced them. The hook fires
  // while the old client is still current, before the next sign-in.
  onCleanup(
    lifecycle.onSignOut(() => {
      purgeAll();
      shutdownDeviceTranslation();
    }),
  );

  // A locked app holds no translated private text and runs no translator.
  // Only phones lock, and they have no on-device engine yet; the rule is
  // kept here so it already holds when they get one.
  //
  // The lock is re-read from the phone every second or so, and each reading
  // replaces the snapshot behind `appLocked` even when nothing changed. The
  // memo passes on the flag only when it flips, so an unchanged reading does
  // not purge and stop the translator all over again.
  const locked = createMemo(() => appLocked());

  // The router hears about an unlock before this effect returns: a message
  // row asks it again right after the same unlock and must not find it still
  // locked. Nothing may wait ahead of `setLocked`.
  createEffect(
    on(locked, (isLocked) => {
      setLocked(isLocked);
      if (!isLocked) return;
      purgeSensitive();
      shutdownDeviceTranslation();
    }),
  );

  // Bound to the client of the moment: by cleanup, client() may be the next
  createEffect(() => {
    const current = client();
    if (!current) return;
    onCleanup(wireTranslationPurges(current, purgeSensitive));
  });

  // The engine holds work back while the window is hidden
  onMount(() => {
    if (!deviceTranslationAvailable()) return;

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        deviceTranslation()?.engine.resume();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibilityChange),
    );
  });

  return null;
}
