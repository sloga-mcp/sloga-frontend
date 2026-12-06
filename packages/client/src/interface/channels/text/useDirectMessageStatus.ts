import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js";

import type { Channel, Message } from "stoat.js";

import type { NewestOnScreenCheck } from "@revolt/app/interface/channels/text/newestOnScreen";

import { useClient, useClientLifecycle } from "@revolt/client";
import { State } from "@revolt/client/Controller";
import { appLocked } from "@revolt/client/appLock";
import type { E2EEBridge } from "@revolt/client/e2ee";
import { useModals } from "@revolt/modal";
import { deviceLocked } from "@revolt/rtc/deviceLock";

import {
  type PresenceDocument,
  type PresenceWindow,
  type StatusEntry,
  countsAsArrival,
  createOpenedTrigger,
  mayReportOpened,
  OPENED_WINDOW_MS,
  openedMomentHolds,
  ownSettingRefetchNeeded,
  statusRefetchNeeded,
  trackWindowPresence,
} from "./dmOpenedMoment";

/**
 * The end-to-end encrypted conversation id of a 1:1 direct message: the
 * other person's user id, never the channel id (what e2ee.ts `#peerOf`
 * returns, and the `sendModes` key). Undefined until the recipient has
 * resolved.
 */
function encryptedConversationOf(channel: Channel): string | undefined {
  return channel.type === "DirectMessage" ? channel.recipient?.id : undefined;
}

/**
 * Message status for a 1:1 direct message shown in a view (the main view or
 * a chat window). Does nothing for any other channel.
 *
 * - At the opened moment (visible: not behind the phone navigation, a phone
 *   side column or a modal; the end loaded AND scrolled into view in this
 *   channel's finished load, nothing fullscreen over it and the list's
 *   bottom topmost under a hit-test; window focused, document visible, app
 *   unlocked; never the unread state) and again when another person's
 *   message arrives while it holds, merged over {@link OPENED_WINDOW_MS}.
 *   When it fires, the list is measured again and the phone's own lock
 *   screen must be known to be down (`deviceLocked()` answering exactly
 *   false; the full-screen ring shows over a locked phone): only then is
 *   opened reported to both sides. Each side decides
 *   for itself: stoat.js reports only a DM the E2EE layer proves plain, and
 *   the E2EE layer sends a receipt only for an encrypted conversation with
 *   receipts on.
 * - Read the conversation's status when it opens, after a reconnect, when
 *   its stored status turns back on or disappears, and when the user's own
 *   setting flips.
 *
 * Only while the server offers message status. Delivered reports are not
 * made here: stoat.js makes them itself.
 * @param opts The view's channel, list state and window
 */
export function useDirectMessageStatus(opts: {
  channel: Accessor<Channel>;
  /** The end of the conversation is loaded (`Messages` `atEnd`). */
  atEnd: Accessor<boolean>;
  /** The channel whose newest message is on screen (`Messages`). */
  newestOnScreen: Accessor<string | undefined>;
  /**
   * The same, from a fresh measurement of the list (hit-test included),
   * with the newest message the list shows in that measurement; undefined
   * when the list has not handed one over.
   */
  recheckNewestOnScreen: () => NewestOnScreenCheck | undefined;
  /** Not behind the phone's navigation. */
  chatVisible: Accessor<boolean>;
  /** A phone side column covers the conversation. */
  sidePanelCovering: Accessor<boolean>;
  win: PresenceWindow;
  doc: PresenceDocument;
}) {
  const client = useClient();
  const { lifecycle } = useClientLifecycle();
  const modals = useModals();

  const isDm = () => opts.channel().type === "DirectMessage";
  const supported = () => client().messageStatusSupported();

  // ---- Opened -------------------------------------------------------------

  const presence = trackWindowPresence(opts.win, opts.doc);
  onCleanup(presence.dispose);

  // Moves when another person's message arrives in this conversation, plain
  // or decrypted (both are announced as messageCreate). DMs only: nothing
  // is listened to for any other channel.
  const [arrivals, setArrivals] = createSignal(0);
  createEffect(() => {
    if (!isDm()) return;
    const c = client();
    const onMessage = (message: Message) => {
      const channel = untrack(opts.channel);
      if (
        countsAsArrival(message, {
          channelId: channel.id,
          channelType: channel.type,
          selfId: c.user?.id,
        })
      ) {
        setArrivals((n) => n + 1);
      }
    };
    c.addListener("messageCreate", onMessage);
    onCleanup(() => c.removeListener("messageCreate", onMessage));
  });

  /**
   * Report opened to both sides
   * @param channelId The conversation
   * @param shownUpTo The newest message the view showed at the final
   *   measurement. It bounds both sides. When it is undefined (not named),
   *   neither side is called: with no argument the plain side would report
   *   the channel's last message and the encrypted side the newest row in
   *   its cache, and neither is known to be on screen.
   */
  function noteOpened(channelId: string, shownUpTo: string | undefined) {
    const channel = untrack(opts.channel);
    if (channel.id !== channelId || channel.type !== "DirectMessage") return;
    if (shownUpTo === undefined) return;

    // Plain side: stoat.js answers only for a DM proven plain, and reports
    // no further than the bound
    try {
      channel.noteOpened(shownUpTo);
    } catch (error) {
      console.warn("[status] opened (plain) failed", channelId, error);
    }

    // Encrypted side: the E2EE layer answers only when its own gate is on
    const conversation = encryptedConversationOf(channel);
    const e2ee = untrack(client).e2ee as E2EEBridge | undefined;
    if (!conversation || !e2ee) return;
    try {
      e2ee.noteOpened(conversation, shownUpTo);
    } catch (error) {
      console.warn("[status] opened (encrypted) failed", channelId, error);
    }
  }

  /**
   * The opened moment for the current state, given the list's answer
   * @param newest The channel whose newest message is on screen
   * @returns Whether it holds (and the server offers message status)
   */
  function momentHolds(newest: string | undefined): boolean {
    return (
      openedMomentHolds({
        channel: opts.channel(),
        chatVisible: opts.chatVisible(),
        sidePanelCovering: opts.sidePanelCovering(),
        modalOpen: modals.isOpen(),
        atEnd: opts.atEnd(),
        newestOnScreen: newest,
        windowFocused: presence.focused(),
        documentVisible: presence.visible(),
        appLocked: appLocked(),
      }) && supported()
    );
  }

  /**
   * When the trigger fires: measure the list again (hit-test included),
   * ask whether the phone's lock screen is up, measure again after the
   * answer, and only then report.
   * @param channelId The conversation the moment was for
   */
  async function fireOpened(channelId: string) {
    // Each re-check also reads the newest message shown in that same
    // measurement; the one the report carries is the LAST (final) one
    let shownUpTo: string | undefined;
    const holdsNow = () =>
      untrack(() => {
        const check = opts.recheckNewestOnScreen();
        shownUpTo = check?.shownUpTo;
        return opts.channel().id === channelId && momentHolds(check?.channelId);
      });
    if (!holdsNow()) return;

    let phoneLock: unknown;
    try {
      phoneLock = await deviceLocked();
    } catch {
      phoneLock = undefined;
    }
    if (!mayReportOpened(holdsNow(), phoneLock)) return;
    noteOpened(channelId, shownUpTo);
  }

  const trigger = createOpenedTrigger({
    windowMs: OPENED_WINDOW_MS,
    fire: (channelId) => void fireOpened(channelId),
  });
  onCleanup(trigger.dispose);

  createEffect(() => {
    trigger.update(
      opts.channel().id,
      momentHolds(opts.newestOnScreen()),
      arrivals(),
    );
  });

  // ---- Status reads -------------------------------------------------------

  // Several reasons can land together (a reconnect also forgets a stored
  // "off"): one read for all of them
  let readQueued: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(readQueued));

  function readStatus() {
    if (readQueued !== undefined) return;
    readQueued = setTimeout(() => {
      readQueued = undefined;
      const channel = untrack(opts.channel);
      if (
        channel.type !== "DirectMessage" ||
        !untrack(() => client().messageStatusSupported())
      ) {
        return;
      }
      channel.fetchStatus().catch((error: unknown) => {
        // An absent status reads as unknown: no marks, no receipts
        console.warn("[status] could not read the status", channel.id, error);
      });
    }, 0);
  }

  // A direct message opens (or the server's offer arrives while it is open)
  const openKey = createMemo(() =>
    isDm() && supported() ? opts.channel().id : undefined,
  );
  createEffect(
    on(openKey, (id) => {
      if (id) readStatus();
    }),
  );

  // After a reconnect: events missed while away are not replayed
  createEffect(
    on(
      () => lifecycle.state(),
      (now, was) => {
        if (now === State.Connected && was !== State.Connected) readStatus();
      },
      { defer: true },
    ),
  );

  // The user's own setting flipped: the combined answer changes with it
  createEffect(
    on(
      () => client().user?.messageStatusSetting,
      (now, was) => {
        if (ownSettingRefetchNeeded(was, now)) readStatus();
      },
      { defer: true },
    ),
  );

  // The stored status turned back on, or disappeared
  let seen: { id: string; entry: StatusEntry } | undefined;
  createEffect(() => {
    const id = opts.channel().id;
    const stored = client().channelStatus.get(id);
    const entry: StatusEntry = stored ? { enabled: stored.enabled } : undefined;
    if (seen?.id === id && statusRefetchNeeded(seen.entry, entry)) {
      readStatus();
    }
    seen = { id, entry };
  });
}
