import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js";

import { Client } from "stoat.js";
import { ProtocolV1 } from "stoat.js/lib/events/v1";

import { useClient, useClientLifecycle } from "@revolt/client";
import { IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW } from "@revolt/client/popout";

import { useState } from ".";
import { ensureAccountOwner } from "./accountReset";

/**
 * How long a local edit waits before it is uploaded (ms)
 */
const SAVE_DELAY_MS = 1_000;

/**
 * Manage synchronisation of settings to-from API
 */
export function SyncWorker() {
  // The friends popout is a lean second client: it hydrates settings from
  // the shared localStorage but must not become a second sync writer (two
  // State instances doing local→remote save would last-writer-win each
  // other) — the main window owns synchronisation.
  // The voice overlay has no client at all (MountContext short-circuits
  // before this ever mounts) — this is defence in depth for the same reason.
  if (IS_POPOUT_WINDOW || IS_OVERLAY_WINDOW) return null;

  const state = useState();
  const client = useClient();
  const { isLoggedIn, lifecycle } = useClientLifecycle();

  // A guest account has no synced settings and the server refuses /sync/*
  // for it, so a guest session never fetches or uploads. The answer comes
  // from the stored session until the user object arrives. A memo, so the
  // effects below run again only when the answer changes.
  const isGuest = createMemo(() => lifecycle.isGuestSession());

  // The client of the session whose account the synced stores were checked
  // against; nothing is saved until the current session has been
  const [checked, setChecked] = createSignal<Client>();

  // sync REMOTE->LOCAL settings
  createEffect(
    on(
      () => [isLoggedIn(), isGuest()] as const,
      ([isLoggedIn, isGuest]) => {
        if (!isLoggedIn) return;

        const current = client();
        let active = true;
        const isCurrent = () => active && client() === current;
        onCleanup(() => {
          active = false;
          setChecked(undefined);
        });

        // The stores may still hold another account's data, so this runs
        // before the first sync and before any sync event. The session's
        // user id is known at sign-in; client.user only arrives with Ready.
        try {
          if (
            !ensureAccountOwner(
              state,
              state.auth.getSession()?.userId ?? current.user?.id,
            )
          ) {
            console.error("[sync] no user id for this session; not syncing");
            return;
          }
        } catch (err) {
          console.error("[sync] failed to reset another account's data", err);
          return;
        }

        // Guest: stop here. No fetch, no sync events, and with no checked
        // client the save below stays off as well. The owner check above
        // is local and still runs, so a guest is not shown the settings of
        // the account that used this device before.
        if (isGuest) return;

        setChecked(() => current);
        state.sync.initialSync(current, isCurrent).catch((err) => {
          console.error("[sync] failed to fetch settings", err);
        });

        /**
         * Handle incoming events
         * @param event Event
         */
        const handleEvent = (event: ProtocolV1["server"]) => {
          if (event.type === "UserSettingsUpdate" && isCurrent()) {
            state.sync.consumeEvent(event.update);
          }
        };

        // Bound to this session's client: by cleanup, client() may be the next
        current.events.addListener("event", handleEvent);
        onCleanup(() => current.events.removeListener("event", handleEvent));
      },
    ),
  );

  // sync LOCAL->REMOTE settings
  //
  // Held back briefly so a burst of edits goes out as one upload: dragging
  // the accent picker writes the theme on every input event. Edits made while
  // the timer runs join the same upload. Anything that stops the save (sign
  // out, a new session, the queue being forgotten) re-runs this and the
  // cleanup cancels the timer.
  createEffect(
    on(
      [() => state.sync.shouldSync, isLoggedIn, checked, isGuest],
      ([shouldSync, isLoggedIn, checked, isGuest]) => {
        // Guest: nothing is ever uploaded
        if (isGuest) return;

        if (
          !shouldSync ||
          !isLoggedIn ||
          checked === undefined ||
          checked !== client()
        ) {
          return;
        }

        const timer = setTimeout(() => {
          if (checked !== client()) return;
          state.sync.save(checked).catch((err) => {
            console.error("[sync] failed to save settings", err);
          });
        }, SAVE_DELAY_MS);
        onCleanup(() => clearTimeout(timer));
      },
    ),
  );

  return null;
}
