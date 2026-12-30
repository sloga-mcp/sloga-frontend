import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  onCleanup,
} from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import {
  errorUiCopy,
  noticeCopy,
  panelCopy,
  recoveryCopy,
  recoveryFailureCopy,
  recoveryNoticeCopy,
  recoveryResultCopy,
} from "@revolt/client/protectedCopy";
import {
  type RecoveryOffer,
  recoveryOffer,
  signerUnlisted,
} from "@revolt/client/protectedResecurePolicy";
import {
  type SeatDiscardOutcome,
  seatDiscardOutcome,
} from "@revolt/client/protectedSeatUiPolicy";
import { protectedNoticeForError } from "@revolt/client/protectedShield";
import type {
  ProtectedRecoveryView,
  ProtectedUiApi,
  RecoveryResult,
  RecoveryReviewer,
} from "@revolt/client/protectedTextTypes";
import { protectedUiOf } from "@revolt/client/useProtectedChannel";
import { useModals } from "@revolt/modal";
import { useSnackbar } from "@revolt/ui/components/design/Snackbar";

/**
 * Owner recovery of a protected channel, for the server owner: what is
 * wrong, the one button that applies, and what the last try came to. The
 * header panel, the server's list of protected channels, the channel's
 * settings and the seat picker all show this same card, so they always offer
 * the same thing.
 *
 * It renders nothing for anyone else and nothing on an app or a server
 * without the recovery flow (offer `old`): those keep the button they had.
 * Nothing runs without a click.
 *
 * The buttons are native elements: the header panel lives in a floating
 * layer. Imports are file paths and every `styled` call takes a string tag
 * (see ProtectedShieldIcon).
 */
interface Props {
  channel: Channel;
  /** The caller already shows the line that says what is wrong. */
  reasonShown?: boolean;
  /** An action of the caller's own is running. */
  disabled?: boolean;
}

/** The last try per channel; it outlives the panel it was started from. */
interface Outcome {
  /** The bridge it belongs to: another sign-in never sees it. */
  bridge: object;
  text: string;
  error: boolean;
  /** True only as long as the signed recovery is not confirmed. */
  whileStored: boolean;
  /** Said by the offer or the notice while one is of this kind. */
  saidBy?: "other_device";
}
const [outcomes, setOutcomes] = createSignal<ReadonlyMap<string, Outcome>>(
  new Map(),
);
/** Runs and discards started from a card here, until they answer. */
const [working, setWorking] = createSignal<ReadonlyMap<string, "run" | "end">>(
  new Map(),
);
/** The channel of every card on screen. */
const cards = new Set<() => string>();

function setOutcome(channelId: string, outcome: Outcome | null) {
  const next = new Map(outcomes());
  if (outcome === null) next.delete(channelId);
  else next.set(channelId, outcome);
  setOutcomes(next);
}

function setWorkingOn(channelId: string, what: "run" | "end" | null) {
  const next = new Map(working());
  if (what === null) next.delete(channelId);
  else next.set(channelId, what);
  setWorking(next);
}

/**
 * The one reading of the recovery offer for a channel. Every screen asks
 * here, so none can offer what another one hides. Reactive. An app that
 * can't use protected channels, or a read that throws, offers nothing.
 */
export function readRecoveryOffer(
  api: ProtectedUiApi | null,
  channelId: string,
): RecoveryOffer {
  if (!api || typeof api.resecureInputs !== "function") return { kind: "none" };
  try {
    if (api.protectedTextCapable() !== true) return { kind: "none" };
    return recoveryOffer(api.resecureInputs(channelId));
  } catch {
    return { kind: "none" };
  }
}

/**
 * Whether a signed recovery of the channel stands still until its owner
 * continues or discards it, for the screens that name the way there.
 * Reactive; false without a channel.
 */
export function useRecoveryStands(
  channelId: () => string | undefined,
): () => boolean {
  const client = useClient();
  return createMemo(() => {
    const id = channelId();
    if (id === undefined) return false;
    return (
      readRecoveryOffer(protectedUiOf(client()?.e2ee), id).kind === "resume"
    );
  });
}

/**
 * Whether a fresh device list lacks the device that managed the channel, for
 * the screens that name it. Reactive; false when it is not known.
 */
export function readSignerUnlisted(
  api: ProtectedUiApi | null,
  channelId: string,
): boolean {
  if (!api || typeof api.resecureInputs !== "function") return false;
  try {
    return signerUnlisted(api.resecureInputs(channelId));
  } catch {
    return false;
  }
}

export function ProtectedRecoveryCard(props: Props) {
  const { t } = useLingui();
  const client = useClient();
  const { openModal } = useModals();
  const snackbar = useSnackbar();

  const ui = () => protectedUiOf(client()?.e2ee);
  const offer = createMemo(() => readRecoveryOffer(ui(), props.channel.id));
  const recovery = (): ProtectedRecoveryView | null =>
    ui()?.protectedChannels.get(props.channel.id)?.recovery ?? null;

  const card = createMemo(() =>
    recoveryCardModel({
      offer: offer(),
      running: working().get(props.channel.id) === "run",
      notice: recovery()?.notice?.kind ?? null,
    }),
  );

  const nameOf = (deviceId: string): string | null =>
    recovery()?.ownDevices?.find((d) => d.deviceId === deviceId)?.name ?? null;

  /** Under the reason: what a waiting recovery waits for. */
  const noticeText = () => {
    const notice = recovery()?.notice ?? null;
    if (notice === null || !card().notice) return null;
    return recoveryNoticeCopy(
      notice,
      notice.kind === "other_device" ? notice.deviceIds.map(nameOf) : [],
    );
  };

  const otherDeviceText = () => {
    const o = offer();
    return o.kind === "other_device"
      ? recoveryCopy.otherDevice(o.devices.map((d) => d.name))
      : null;
  };

  const outcome = () => {
    const o = outcomes().get(props.channel.id);
    if (o === undefined || o.bridge !== ui() || card().running) return null;
    if (o.saidBy !== undefined) {
      if (o.saidBy === offer().kind) return null;
      if (o.saidBy === recovery()?.notice?.kind) return null;
    }
    return o.whileStored && recovery()?.stored !== "recovery" ? null : o;
  };
  // Seen once is enough: a result does not come back when the screen does.
  const shows = () => props.channel.id;
  // Asked when a result arrives, not tracked.
  // eslint-disable-next-line solid/reactivity
  cards.add(shows);
  onCleanup(() => {
    cards.delete(shows);
    if (outcome() !== null) setOutcome(props.channel.id, null);
    // A notice of something that is over goes the same way, once shown.
    const notice = recovery()?.notice;
    if (
      notice?.kind === "superseded" &&
      notice.over === true &&
      noticeText() !== null
    ) {
      ui()?.dismissRecoveryNotice(props.channel.id);
    }
  });

  let box: HTMLDivElement | undefined;

  /**
   * Takes the notice off. Its button goes with it, and often the card: the
   * keyboard then goes on from here, not from the top of the page. The card
   * may be in a chat window of its own, which has its own document.
   */
  function dismiss() {
    const around = box?.parentElement;
    const held = box?.contains(box.ownerDocument.activeElement) === true;
    ui()?.dismissRecoveryNotice(props.channel.id);
    if (!held) return;
    const next = box?.isConnected ? box : around;
    if (!next?.isConnected) return;
    if (!next.hasAttribute("tabindex")) next.tabIndex = -1;
    next.focus({ preventScroll: true });
  }

  /** Another owner change of the channel runs, or an action started here. */
  const blocked = () =>
    props.disabled === true ||
    card().running ||
    working().has(props.channel.id) ||
    recovery()?.busy === true;

  /**
   * Keeps a result for the channel's cards. Opening the review screen closes
   * the header panel, so with no card on screen it is a toast as well.
   */
  function tell(channel: Channel, result: Outcome, keep = true) {
    if (keep) setOutcome(channel.id, result);
    if (result.bridge !== ui()) return;
    if ([...cards].some((channelId) => channelId() === channel.id)) return;
    snackbar.show({
      message: recoveryCopy.toast(channel.name ?? "", result.text),
      messageLine: 2,
      closeable: true,
      autoCloseDelay: 15_000,
    });
  }

  /**
   * One run, from a click. The flow opens the review screen through the
   * callback; native's own pages follow it. A failure reads as copy, never
   * as an error's message.
   */
  async function start() {
    const api = ui();
    const channel = props.channel;
    const kind = offer().kind;
    if (!api || blocked() || (kind !== "recover" && kind !== "resume")) return;
    if (typeof api.recoverChannel !== "function") {
      tell(channel, {
        bridge: api,
        text: noticeCopy("recovery_unavailable"),
        error: true,
        whileStored: false,
      });
      return;
    }
    const review: RecoveryReviewer = (request) =>
      new Promise((answer) =>
        openModal({
          type: "protected_recovery_review",
          channel,
          request,
          answer,
        }),
      );
    setOutcome(channel.id, null);
    setWorkingOn(channel.id, "run");
    try {
      const result = await api.recoverChannel(channel.id, review);
      const text = recoveryResultCopy(
        result,
        result.kind === "other_device" ? result.deviceIds.map(nameOf) : [],
      );
      if (text !== null) {
        tell(
          channel,
          {
            bridge: api,
            text,
            error: false,
            whileStored: result.kind === "pending",
            saidBy: result.kind === "other_device" ? "other_device" : undefined,
          },
          recoveryOutcomeKept(result),
        );
      }
    } catch (error) {
      const answer = protectedNoticeForError(error, { op: "owner" });
      const text = recoveryFailureCopy(answer, error, channel.inPinnedServer);
      if (text !== null) {
        console.error("[protected] recovery failed", {
          channelId: channel.id,
          type: answer.tag,
        });
        tell(channel, {
          bridge: api,
          text,
          error: true,
          whileStored: false,
        });
      }
    } finally {
      setWorkingOn(channel.id, null);
    }
  }

  /** Ends a recovery the server never got. */
  async function discard() {
    const api = ui();
    const channel = props.channel;
    const id = channel.id;
    if (!api || blocked() || !card().discard) return;
    setOutcome(id, null);
    setWorkingOn(id, "end");
    try {
      const text = discardLine(
        seatDiscardOutcome(await api.cancelPendingSeats(id)),
      );
      tell(channel, { bridge: api, text, error: false, whileStored: false });
    } catch (error) {
      const answer = protectedNoticeForError(error, { op: "owner" });
      const text = recoveryFailureCopy(answer, error, channel.inPinnedServer);
      if (text !== null) {
        tell(channel, { bridge: api, text, error: true, whileStored: false });
      }
    } finally {
      setWorkingOn(id, null);
    }
  }

  /**
   * Has the bridge ask the server about a stored change that keeps the
   * recovery waiting. Once it is settled the card says what comes next.
   */
  async function check() {
    const api = ui();
    const channel = props.channel;
    const id = channel.id;
    if (!api || blocked() || !card().check) return;
    setOutcome(id, null);
    setWorkingOn(id, "end");
    try {
      await api.settleStoredChange(id);
    } catch (error) {
      const failure = protectedNoticeForError(error, { op: "owner" });
      const text = errorUiCopy(failure, {
        failure: error,
        sharedPool: channel.inPinnedServer,
      });
      if (text !== null) {
        console.error("[protected] stored change not settled", {
          channelId: id,
          type: failure.tag,
        });
        tell(channel, { bridge: api, text, error: true, whileStored: false });
      }
    } finally {
      setWorkingOn(id, null);
    }
  }

  /** The seat screens' texts for the same call. */
  function discardLine(result: SeatDiscardOutcome): string {
    switch (result) {
      case "discarded":
        return t`The change was discarded.`;
      case "none":
        return t`There's no change waiting to be discarded.`;
      case "busy":
        return t`This change is being sent right now. Try again in a moment.`;
      case "maybe_accepted":
      case "unknown":
        return t`The server may already have this change, so it can't be discarded.`;
      default: {
        const _exhaustive: never = result;
        return t`The server may already have this change, so it can't be discarded.`;
      }
    }
  }

  return (
    <Show when={card().shown || outcome()}>
      <Card ref={box} data-protected-recovery={offer().kind}>
        <Switch>
          <Match when={card().running}>
            <span role="status">{recoveryCopy.running()}</span>
          </Match>
          <Match when={card().body === "recover"}>
            <Show when={props.reasonShown !== true}>
              <span>
                {noticeCopy("signer_gone", null, null, null, {
                  ownerUser: true,
                  signerUnlisted: readSignerUnlisted(ui(), props.channel.id),
                })}
              </span>
            </Show>
          </Match>
          <Match when={card().body === "resume"}>
            <span>{recoveryCopy.resumeNote()}</span>
          </Match>
          <Match when={card().body === "finish_change"}>
            <span>{recoveryCopy.finishChange()}</span>
          </Match>
          <Match when={card().body === "change_unsettled"}>
            <span>{recoveryCopy.changeUnsettled()}</span>
          </Match>
          <Match when={card().body === "no_group"}>
            <span>{recoveryCopy.noGroup().why}</span>
            <ol class={stepsClass}>
              <For each={recoveryCopy.noGroup().steps}>
                {(step) => <li>{step}</li>}
              </For>
            </ol>
            <span>{recoveryCopy.noGroup().after}</span>
          </Match>
          <Match when={card().body === "no_group_yet"}>
            <span role="status">{recoveryCopy.noGroupYet()}</span>
          </Match>
          <Match when={card().body === "other_device"}>
            <span>{otherDeviceText()}</span>
          </Match>
        </Switch>
        <Show when={noticeText()}>
          {(text) => <span role="status">{text()}</span>}
        </Show>
        <Show when={card().dismiss}>
          <button type="button" class={quietButtonClass} onClick={dismiss}>
            {recoveryCopy.dismiss()}
          </button>
        </Show>
        <Show when={card().start}>
          <button
            type="button"
            class={buttonClass}
            disabled={blocked()}
            onClick={() => void start()}
          >
            {card().body === "resume"
              ? recoveryCopy.resume()
              : panelCopy.recoverOwnership()}
          </button>
        </Show>
        <Show when={card().discard}>
          <button
            type="button"
            class={quietButtonClass}
            disabled={blocked()}
            onClick={() => void discard()}
          >
            {recoveryCopy.discard()}
          </button>
        </Show>
        <Show when={card().check}>
          <button
            type="button"
            class={quietButtonClass}
            disabled={blocked()}
            onClick={() => void check()}
          >
            {recoveryCopy.checkAgain()}
          </button>
        </Show>
        <Show when={outcome()}>
          {(o) => (
            <OutcomeLine role={o().error ? "alert" : "status"}>
              {o().text}
            </OutcomeLine>
          )}
        </Show>
      </Card>
    </Show>
  );
}

// protected-pure:begin (no imports: protectedRecoveryCard.scan.test.ts runs
// this region under Node)

/** What the card shows for an offer. */
export interface RecoveryCardModel {
  /** False: nothing to say (the last try's result may still show). */
  shown: boolean;
  /** A run is going: its line only, and no button. */
  running: boolean;
  body:
    | "recover"
    | "resume"
    | "finish_change"
    | "change_unsettled"
    | "no_group"
    | "no_group_yet"
    | "other_device"
    | null;
  /** The button that starts or resumes a run. */
  start: boolean;
  discard: boolean;
  /** The button that checks a stored change of another kind. */
  check: boolean;
  /** What the recovery waits for is shown as well. */
  notice: boolean;
  /** That notice waits for nothing: the button that takes it off. */
  dismiss: boolean;
}

/**
 * Only `recover` and `resume` have a button that signs or sends. Where
 * another device manages the channel, and for an app or a server without the
 * flow, there is none.
 */
export function recoveryCardModel(i: {
  offer: RecoveryOffer;
  /** A run started from a card, before the channel's view says so. */
  running: boolean;
  notice: string | null;
}): RecoveryCardModel {
  if (i.running === true || i.offer.kind === "running") {
    return {
      shown: true,
      running: true,
      body: null,
      start: false,
      discard: false,
      check: false,
      notice: false,
      dismiss: false,
    };
  }
  const offer = i.offer;
  const kind = offer.kind;
  const quiet = {
    running: false,
    start: false,
    discard: false,
    check: false,
    // Nothing else says that a recovery started here came to nothing.
    notice: i.notice === "superseded",
    dismiss: i.notice === "superseded",
  };
  switch (kind) {
    case "none":
      // A signed recovery that is still being checked has no offer; what it
      // waits for is worth saying.
      return {
        ...quiet,
        shown: i.notice !== null,
        body: null,
        notice: i.notice !== null,
      };
    case "old":
      return { ...quiet, shown: quiet.notice, body: null };
    case "finish_change":
    case "no_group":
    case "no_group_yet":
    case "other_device":
      return { ...quiet, shown: true, body: kind };
    case "change_unsettled":
      return { ...quiet, shown: true, body: kind, check: true };
    case "recover":
    case "resume":
      return {
        shown: true,
        running: false,
        body: kind,
        start: true,
        discard: kind === "resume" && offer.discardable === true,
        check: false,
        notice: i.notice !== null,
        dismiss: quiet.dismiss,
      };
    default: {
      const _exhaustive: never = kind;
      return { ...quiet, shown: false, body: null };
    }
  }
}

/**
 * Whether the card keeps a run's result itself. What is left out is a notice
 * on the channel's view, which also ends when it stops being true. A refusal
 * that names no device is kept: the next refresh reads the list of the
 * device that won, which ends the notice, and the owner has not seen why
 * nothing was recovered.
 */
export function recoveryOutcomeKept(result: RecoveryResult): boolean {
  if (result.kind === "pending") return result.why !== "handovers_changed";
  if (result.kind === "superseded") return false;
  if (result.kind === "other_device") return result.deviceIds.length === 0;
  // The card itself says it for as long as it is true.
  if (result.kind === "no_group") return false;
  return result.kind !== "cancelled" && result.kind !== "wait_until_tomorrow";
}

// protected-pure:end

const Card = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "8px",
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.85rem",
    textAlign: "start",
    background: "var(--md-sys-color-tertiary-container)",
    color: "var(--md-sys-color-on-tertiary-container)",
  },
});

const OutcomeLine = styled("span", {
  base: {
    fontWeight: 600,
  },
});

const stepsClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4px",
  margin: 0,
  paddingInlineStart: "1.5em",
  listStyleType: "decimal",
});

const buttonClass = css({
  padding: "var(--gap-sm) var(--gap-md)",
  borderRadius: "var(--borderRadius-full)",
  border: "none",
  background: "var(--md-sys-color-primary)",
  color: "var(--md-sys-color-on-primary)",
  fontWeight: 600,
  textAlign: "start",
  cursor: "pointer",
  "&:disabled": {
    opacity: 0.6,
    cursor: "default",
  },
});

const quietButtonClass = css({
  padding: "var(--gap-sm) var(--gap-md)",
  borderRadius: "var(--borderRadius-full)",
  border: "1px solid currentColor",
  background: "transparent",
  color: "inherit",
  fontWeight: 600,
  textAlign: "start",
  cursor: "pointer",
  "&:disabled": {
    opacity: 0.6,
    cursor: "default",
  },
});
