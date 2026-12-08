import { ReactiveMap } from "@solid-primitives/map";
import { Show, createEffect, createRoot, on, onMount } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";

import {
  type VoiceE2eeMode,
  type VoiceModeEndOwed,
  type VoiceModeStored,
  VOICE_MODE_READ_FAILED,
  voiceModeEditNeedsCheck,
  voiceModeEndOwedAfterRead,
  voiceModeEndOwedAfterSave,
  voiceModeEndOwedLeavesPlaintext,
  voiceModeEndOwedNext,
  voiceModeEndOwedRoster,
  voiceModeEndOwedSettle,
  voiceModeEndOwedView,
  voiceModeEndRetry,
  voiceModeEndRetryDecision,
} from "../../../../../src/lib/voiceChannelMode";

import { useClient } from "@revolt/client";
import { useModals } from "@revolt/modal";
import { Button, CircularProgress, Row, Text } from "@revolt/ui";

/**
 * Ends still owed, by channel id.
 *
 * 🔴 Module scope on purpose: the failure that creates one opens an error
 * dialog, and closing channel settings to get rid of it must not lose the
 * only way left to end the call. It lives as long as this app session.
 */
const endsOwed = new ReactiveMap<string, VoiceModeEndOwed>();

/**
 * Channels with an end-the-call retry or a settling read in flight. Channel
 * settings lock their own controls while one runs, so a slow retry can
 * never land on top of a newer choice made here.
 */
const working = new ReactiveMap<string, true>();

/** Whether an end-the-call retry or a settling read is running here. */
export function voiceModeEndWorking(channelId: string): boolean {
  return working.has(channelId);
}

/** Whether channel settings show an owed end (or a maybe-not-saved) here. */
export function voiceModeEndOwedPending(channelId: string): boolean {
  return endsOwed.has(channelId);
}

/** Channels whose record is being followed, with the way to stop. */
const followers = new Map<string, () => void>();

/**
 * Follow a channel's stored settings for as long as it has a record, with
 * channel settings open or closed: the record is seen in place, then dropped
 * as soon as the setting moves on (see `voiceModeEndOwedNext`). A change made
 * by anyone while settings were closed must still retire it, or reopening
 * settings would offer to end a call that went live legitimately.
 */
function followChannel(channel: Channel) {
  const id = channel.id;
  if (followers.has(id)) return;
  createRoot((dispose) => {
    followers.set(id, dispose);
    createEffect(
      on(
        () =>
          [
            endsOwed.get(id),
            channel.voiceE2eeMode,
            channel.voiceAllowGuests,
            channel.voiceE2eeModeUnknown,
            channel.voiceParticipants.size,
          ] as const,
        ([current, mode, allowGuests, unknown, size]) => {
          if (!current) {
            followers.delete(id);
            queueMicrotask(dispose);
            return;
          }
          const next = voiceModeEndOwedNext(
            voiceModeEndOwedRoster(current, size),
            { mode, allowGuests, unknown },
          );
          if (next === null) endsOwed.delete(id);
          else if (next !== current) endsOwed.set(id, next);
        },
      ),
    );
  });
}

/** A fresh read of the channel from the server, or the read-failed mark. */
async function readNow(read: () => Promise<unknown>): Promise<unknown> {
  try {
    return await read();
  } catch {
    return VOICE_MODE_READ_FAILED;
  }
}

/** Put a settled record back, unless it changed while the read ran. */
function applySettled(
  channelId: string,
  was: VoiceModeEndOwed,
  next: VoiceModeEndOwed | null,
): VoiceModeEndOwed | null {
  if (endsOwed.get(channelId) !== was) return endsOwed.get(channelId) ?? null;
  if (next === null) endsOwed.delete(channelId);
  else if (next !== was) endsOwed.set(channelId, next);
  return next;
}

/**
 * After a failed encryption mode edit: ask the server what is stored, and
 * keep a record if the change is stored while its call end is still owed.
 * The same read also settles an older record of this channel. `null` when
 * nothing is owed for this edit (the change was not stored, or the edit
 * was not one that ends calls).
 * @param input.from The mode stored when the edit was sent
 * @param input.read A fresh `GET /channels/:id` (never the cache)
 */
export async function recordFailedVoiceModeEdit(input: {
  channel: Channel;
  payload: unknown;
  from: VoiceE2eeMode;
  error: unknown;
  read: () => Promise<unknown>;
}): Promise<VoiceModeEndOwed | null> {
  if (!voiceModeEditNeedsCheck(input)) return null;
  const channelId = input.channel.id;
  const older = endsOwed.get(channelId);
  const read = await readNow(input.read);
  const record = voiceModeEndOwedAfterRead({
    payload: input.payload,
    from: input.from,
    read,
  });
  if (record !== null) {
    endsOwed.set(channelId, record);
    followChannel(input.channel);
  } else if (older) {
    applySettled(channelId, older, voiceModeEndOwedSettle(older, read));
  }
  return record;
}

/**
 * Before a save: an unconfirmed record is settled with a fresh read first.
 * Returns the record as it stands afterwards.
 */
export async function settleBeforeVoiceModeSave(
  channelId: string,
  read: () => Promise<unknown>,
): Promise<VoiceModeEndOwed | null> {
  const current = endsOwed.get(channelId);
  if (!current || current.confirmed) return current ?? null;
  return applySettled(
    channelId,
    current,
    voiceModeEndOwedSettle(current, await readNow(read)),
  );
}

/** After another save of the channel was answered (see the pure rule). */
export function noteVoiceModeSaveAnswered(
  channelId: string,
  payload: unknown,
  outcome: "ok" | "call_active",
) {
  const current = endsOwed.get(channelId);
  if (!current) return;
  applySettled(
    channelId,
    current,
    voiceModeEndOwedAfterSave({ record: current, payload, outcome }),
  );
}

/**
 * The notice for a change that was saved while the call in progress may not
 * have been ended, with the button that ends it. Also says when a failed
 * change may not have been saved after all, until the server answers.
 */
export function VoiceModeEndOwedPanel(props: {
  channel: Channel;
  /** A question about another change is open; its buttons come first. */
  questionOpen: boolean;
  /** Another save is in flight. */
  busy: boolean;
  /** A record was just confirmed: the unsaved choice is now the channel's. */
  onConfirmed: () => void;
}) {
  const client = useClient();
  const { showError } = useModals();

  const stored = (): VoiceModeStored => ({
    mode: props.channel.voiceE2eeMode,
    allowGuests: props.channel.voiceAllowGuests,
    unknown: props.channel.voiceE2eeModeUnknown,
  });
  const record = () => endsOwed.get(props.channel.id);
  const ending = () => working.has(props.channel.id);

  // The record follows the channel at module scope (`followChannel`), not
  // here: it must also be retired while this panel is closed.
  const view = () => voiceModeEndOwedView(record(), stored());

  /** A fresh read of this channel. */
  const readChannel = (id: string) => () =>
    client().api.get(`/channels/${id as ""}`);

  /** "Check again": settle a maybe-not-saved record with a fresh read. */
  async function checkAgain() {
    const id = props.channel.id;
    if (working.has(id)) return;
    working.set(id, true);
    try {
      const settled = await settleBeforeVoiceModeSave(id, readChannel(id));
      if (settled?.confirmed) props.onConfirmed();
    } finally {
      working.delete(id);
    }
  }

  // Opening settings settles a record left unconfirmed.
  onMount(() => {
    if (record()?.confirmed === false) void checkAgain();
  });

  /** "End the call for everyone": a fresh read, then the retry. */
  async function endCall() {
    const id = props.channel.id;
    const current = endsOwed.get(id);
    if (!current || current.callGone || props.channel.voiceE2eeModeUnknown) {
      return;
    }
    if (working.has(id) || props.busy) return;
    working.set(id, true);
    try {
      const read = await readNow(readChannel(id));
      const decision = voiceModeEndRetryDecision(current, read);
      if (decision === "drop") {
        endsOwed.delete(id);
        return;
      }
      if (decision === "send") {
        try {
          await props.channel.edit(voiceModeEndRetry(current.mode));
          endsOwed.delete(id);
          return;
        } catch (error) {
          showError(error);
        }
      }
      const latest = endsOwed.get(id);
      if (latest) endsOwed.set(id, { ...latest, retryFailed: true });
    } finally {
      working.delete(id);
    }
  }

  return (
    <>
      <Show when={view() === "maybe_not_saved"}>
        <Text>
          <Trans>That change may not have been saved.</Trans>
        </Text>
        <Row>
          <Button
            variant="text"
            onPress={() => void checkAgain()}
            isDisabled={ending() || props.busy}
          >
            <Trans>Check again</Trans>
          </Button>
          <Show when={ending()}>
            <CircularProgress />
          </Show>
        </Row>
      </Show>
      <Show when={view() === "call_gone"}>
        <Text>
          <Trans>
            The call that was in progress seems to have ended since.
          </Trans>
        </Text>
      </Show>
      <Show when={view() === "end_owed" && record()}>
        {(owed) => (
          <>
            <Show
              when={owed().reason === "guests_off"}
              fallback={
                <Text>
                  <Trans>
                    The new setting was saved, but the call already in progress
                    may not have been ended. If it is still going, it uses the
                    old setting, and people who join it now get the new one.
                  </Trans>
                </Text>
              }
            >
              <Text>
                <Trans>
                  Guests are now turned off, but guests already in the call in
                  progress may not have been removed.
                </Trans>
              </Text>
            </Show>
            <Show when={voiceModeEndOwedLeavesPlaintext(owed())}>
              <Text>
                <Trans>
                  Until that call ends, it may not be end-to-end encrypted.
                </Trans>
              </Text>
            </Show>
            <Show when={owed().retryFailed}>
              <Text>
                <Trans>
                  Ending the call did not work. It will end on its own once
                  everyone has left it.
                </Trans>
              </Text>
            </Show>
            <Row>
              <Show when={!props.questionOpen}>
                <Button
                  onPress={() => void endCall()}
                  isDisabled={ending() || props.busy}
                >
                  <Trans>End the call for everyone</Trans>
                </Button>
              </Show>
              <Show when={ending()}>
                <CircularProgress />
              </Show>
            </Row>
          </>
        )}
      </Show>
    </>
  );
}
