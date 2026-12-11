import {
  Component,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { Channel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient, useE2EE } from "@revolt/client";
import { ENCRYPTED_ONLY_BLOCKED_ERROR_NAME } from "@revolt/client/apiErrorType";
import { dmMarks } from "@revolt/client/dmMarks";
import { type ChatPanel, chatPanelFor } from "@revolt/client/encryptedOnlyChat";
import {
  buildPlainWriteInput,
  dmPeerId,
} from "@revolt/client/encryptedOnlyGuard";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { guestAllowsChannel } from "@revolt/client/guestRoutePolicy";
import { SLIM_ROOT, slimAllowsChannel } from "@revolt/client/slimRoutePolicy";
import { useSlimMode } from "@revolt/client/useSlimMode";
import { useError } from "@revolt/i18n";
import { useModals } from "@revolt/modal";
import { Navigate, useParams } from "@revolt/routing";
import { Button, Dialog, Header } from "@revolt/ui";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { parseChannelPassword } from "../../lib/channelPassword";
import { AgeGate } from "./AgeGate";
import { ChannelHeader } from "./ChannelHeader";
import { PasswordGate } from "./PasswordGate";
import { SpoilerGate } from "./SpoilerGate";
import { gateSource } from "./channelGates";
import {
  type ClearOutcome,
  type OwnDevices,
  clearDmMark,
  hasNoDevice,
  markLocksChat,
  outcomeHidesOffer,
  readOwnDevices,
} from "./dmMarkClear";
import { ForumChannel } from "./forum/ForumChannel";
import { TextChannel } from "./text/TextChannel";

/**
 * Channel layout
 */
const Base = styled("div", {
  base: {
    minWidth: 0,
    flexGrow: 1,
    display: "flex",
    position: "relative",
    flexDirection: "column",
  },
});

export interface ChannelPageProps {
  channel: Channel;
}

const TEXT_CHANNEL_TYPES: Channel["type"][] = [
  "TextChannel",
  "DirectMessage",
  "Group",
  "SavedMessages",
  // threads reuse the entire TextChannel view (message pipeline reuse);
  // v1 is navigate-into-thread, the side-by-side panel is a follow-up
  "Thread",
];

/**
 * Channel component
 */
export const ChannelPage: Component = () => {
  const params = useParams();
  const client = useClient();
  const slim = useSlimMode();
  const cached = createMemo(() => client()!.channels.get(params.channel));

  // Ready only includes JOINED threads, so a deep-link or reload into a
  // not-yet-joined thread misses the cache — try fetching it before
  // bouncing the user out of the channel.
  const [fetched] = createResource(
    () => (cached() ? undefined : params.channel),
    async (id) => {
      try {
        return await client()!.channels.fetch(id);
      } catch {
        return null;
      }
    },
  );

  const channel = () => cached() ?? fetched() ?? undefined;

  // Opening a direct message asks the server again which ones it has marked
  // encrypted. Once per direct message opened, not awaited (`dmMarks.ts`).
  // While this session's own recent answer is "off" (the marks switched off
  // on this node) it asks only once that answer is stale.
  createEffect(
    on(
      () => {
        const current = channel();
        return current?.type === "DirectMessage" ? current.id : undefined;
      },
      (dmId) => {
        if (!dmId) return;
        const marks = dmMarks();
        void (marks.offFresh() ? marks.refreshIfStale() : marks.load());
      },
    ),
  );

  // Slim view shows no server channel. The bare /channel/:id link, the one
  // push notifications open, can point at one, so the path cannot decide
  // this and the loaded channel has to. The answer comes from the server id
  // and not from `isVoice`, which is also true for a DM. A channel that is
  // still loading is allowed until it arrives.
  //
  // Staff are never in Slim view, and that is only known once the signed-in
  // user has loaded. Both routes that mount this page sit under `Interface`,
  // which renders its routed content only after the first load, so the
  // answer is settled before this can navigate.
  const slimBlocked = createMemo(() => slim() && !slimAllowsChannel(channel()));

  // A guest may open only the text channels of the one server they were
  // let into. Any other channel gets a notice in its place. This never
  // navigates: the route gate in Interface.tsx owns the redirects, and a
  // second one here could loop. A channel that is still loading is allowed
  // until it arrives.
  const guestBlocked = createMemo(
    () =>
      isGuestUser(client().user) &&
      !guestAllowsChannel(channel(), client().user?.guestServerId),
  );

  // Encrypted-only chats: a latched account on the website, or on an app
  // where encryption is not set up, cannot read or write its direct
  // messages and groups here, so the whole chat is a panel saying why.
  const e2ee = useE2EE();
  const chatPanel = createMemo((): ChatPanel | null => {
    const current = channel();
    if (current?.type !== "DirectMessage" && current?.type !== "Group") {
      return null;
    }
    return chatPanelFor(
      buildPlainWriteInput(client()!, current),
      !e2ee || !!e2ee.status.get("state"),
    );
  });

  return (
    <Base>
      <Switch fallback="Unknown channel type!">
        <Match when={!channel() && fetched.loading}>{null}</Match>
        <Match when={!channel()}>
          <Navigate href={"../.."} />
        </Match>
        {/* Ahead of every channel kind below, so none of them (text, voice,
            thread, forum) mounts, fetches or joins a call for a channel
            Slim view hides. `Navigate` replaces the history entry, so Back
            does not return here. */}
        <Match when={slimBlocked()}>
          <Navigate href={SLIM_ROOT} />
        </Match>
        {/* Right after the Slim view redirect and ahead of every channel
            kind below, so none of them mounts, fetches or joins a call for
            a channel a guest may not open. A notice only, no redirect. */}
        <Match when={guestBlocked()}>
          <PanelBody role="status">
            <PanelText>
              <Trans>This channel isn't available to guests.</Trans>
            </PanelText>
            <GuestHint>
              <Trans>Create your account to see everything.</Trans>
            </GuestHint>
          </PanelBody>
        </Match>
        <Match when={chatPanel()}>
          {(panel) => (
            <EncryptedOnlyPanel channel={channel()!} panel={panel()} />
          )}
        </Match>
        <Match when={TEXT_CHANNEL_TYPES.includes(channel()!.type)}>
          {/* A thread answers to its parent's gates (see gateSource). */}
          <AgeGate
            enabled={gateSource(channel()!).mature}
            contentName={"#" + channel()!.name}
          >
            <PasswordGate
              passwordHash={
                parseChannelPassword(gateSource(channel()!).description)
                  .passwordHash
              }
              channelId={gateSource(channel()!).id}
              channelName={gateSource(channel()!).name!}
            >
              <SpoilerGate
                enabled={gateSource(channel()!).isSpoiler}
                channelId={gateSource(channel()!).id}
                channelName={"#" + gateSource(channel()!).name}
              >
                <TextChannel channel={channel()!} />
              </SpoilerGate>
            </PasswordGate>
          </AgeGate>
        </Match>
        <Match when={channel()!.type === "Forum"}>
          <AgeGate
            enabled={channel()!.mature}
            contentName={"#" + channel()!.name}
          >
            <PasswordGate
              passwordHash={
                parseChannelPassword(channel()!.description).passwordHash
              }
              channelId={channel()!.id}
              channelName={channel()!.name!}
            >
              <SpoilerGate
                enabled={channel()!.isSpoiler}
                channelId={channel()!.id}
                channelName={"#" + channel()!.name}
              >
                <ForumChannel channel={channel()!} />
              </SpoilerGate>
            </PasswordGate>
          </AgeGate>
        </Match>
        {/* <Match when={channel()!.type === "VoiceChannel"}>
            <Header placement="primary">
              <ChannelHeader channel={channel()} />
            </Header>
          </Match> */}
      </Switch>
    </Base>
  );
};

/**
 * The whole chat, for an Encrypted-only account that cannot read or write
 * it on this device, or a direct message the server marked encrypted, on
 * the website. The header stays, so the chat can still be left or called.
 * An app where encryption is not set up offers the existing setup. On the
 * website, a direct message locked by its mark alone offers to take the
 * mark off, only while the server lists no device of this account
 * (`dmMarkClear.ts`); otherwise the website has nothing to offer.
 */
function EncryptedOnlyPanel(props: { channel: Channel; panel: ChatPanel }) {
  const { t } = useLingui();
  const client = useClient();
  const e2ee = useE2EE();
  const { openModal, mfaFlow, showError } = useModals();
  const describeError = useError();

  // Keys that were never registered finish setup rather than starting over,
  // as in Settings > Encryption
  function turnOn() {
    openModal({
      type: e2ee?.publishPending.get("state")
        ? "e2ee_finish_setup"
        : "e2ee_enable",
    });
  }

  // A direct message locked on the website by its mark alone. Reactive:
  // a later answer of the marks store adds or removes it.
  const markLocked = createMemo(
    () =>
      props.panel === "open-app" &&
      props.channel.type === "DirectMessage" &&
      markLocksChat(buildPlainWriteInput(client()!, props.channel)),
  );

  /** `GET /e2ee/devices/{self}`; raw: stoat.js has no request for it */
  function fetchOwnDevices(userId: string) {
    const api = client()!;
    const [header, value] = api.authenticationHeader;
    return fetch(
      `${api.options.baseURL}/e2ee/devices/${encodeURIComponent(userId)}`,
      { method: "GET", headers: { [header]: value } },
    );
  }

  // Read while a chat is locked by its mark, and again on each click. A
  // signal, not a resource: a pending resource would suspend the page.
  const [devices, setDevices] = createSignal<OwnDevices>();
  createEffect(
    on(
      () => (markLocked() ? client()!.user?.id : undefined),
      (userId) => {
        setDevices(undefined);
        if (!userId) return;
        let live = true;
        onCleanup(() => {
          live = false;
        });
        void readOwnDevices(() => fetchOwnDevices(userId)).then((answer) => {
          if (live) setDevices(answer);
        });
      },
    ),
  );

  /** The direct message the warning is open for */
  const [confirming, setConfirming] = createSignal<Channel>();
  const [busy, setBusy] = createSignal(false);
  /** The direct message the server said no way out for */
  const [hiddenIn, setHiddenIn] = createSignal<string>();
  /** What the last attempt ended with, for one direct message */
  const [result, setResult] = createSignal<{
    channelId: string;
    text: string;
  }>();

  const offerClear = () =>
    markLocked() && hiddenIn() !== props.channel.id && hasNoDevice(devices());

  const resultText = () => {
    const shown = result();
    return shown?.channelId === props.channel.id ? shown.text : undefined;
  };

  /** Words for an outcome, or `undefined` for none */
  function outcomeText(outcome: ClearOutcome): string | undefined {
    switch (outcome.kind) {
      case "has-device":
        return t`Your account has a device with encryption set up. Use the Sloga app on that device for this chat.`;
      case "refused":
        // The words of the composer's refusal for the same side
        return describeError({
          name: ENCRYPTED_ONLY_BLOCKED_ERROR_NAME,
          reason: outcome.side,
        });
      case "unreadable":
        return t`Could not check your devices. Try again.`;
      default:
        return undefined;
    }
  }

  async function removeEncryption(channel: Channel) {
    if (busy()) return;
    setBusy(true);
    setResult(undefined);
    try {
      const current = client()!;
      const peerId = dmPeerId(current, channel);
      const outcome = await clearDmMark({
        ownEncryptedOnly: () => current.user?.e2eeOnly === true,
        peerEncryptedOnly: () =>
          !!peerId && current.users.get(peerId)?.e2eeOnly === true,
        readOwnDevices: () => {
          const userId = current.user?.id;
          return userId
            ? readOwnDevices(() => fetchOwnDevices(userId))
            : Promise.resolve({ kind: "unreadable" as const });
        },
        loadMarks: () => dmMarks().load(),
        marksState: () => dmMarks().state(),
        askTicket: async () =>
          (await mfaFlow(await current.account.mfa()))?.token,
        clear: (ticket) => current.clearEncryptedDmMark(channel.id, ticket),
        noteCleared: () => dmMarks().noteCleared(channel.id),
      });

      if (outcome.kind === "failed") {
        showError(outcome.error);
        return;
      }
      if (outcomeHidesOffer(outcome)) setHiddenIn(channel.id);
      const text = outcomeText(outcome);
      if (text) setResult({ channelId: channel.id, text });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Header placement="primary">
        <ChannelHeader channel={props.channel} />
      </Header>
      <PanelBody role="status">
        <Symbol size={40}>key</Symbol>
        <Switch>
          <Match when={props.panel === "open-app"}>
            <PanelText>
              <Trans>
                Open the Sloga app to read and send encrypted chats.
              </Trans>
            </PanelText>
            <Show when={offerClear()}>
              <Button
                variant="tonal"
                isDisabled={busy()}
                onPress={() => setConfirming(props.channel)}
              >
                <Trans>Remove encryption from this chat</Trans>
              </Button>
            </Show>
            <Show when={resultText()}>
              {(text) => <GuestHint>{text()}</GuestHint>}
            </Show>
            <Dialog
              show={confirming() !== undefined}
              onClose={() => setConfirming(undefined)}
              title={<Trans>Remove encryption from this chat?</Trans>}
              actions={[
                { text: <Trans>Cancel</Trans> },
                {
                  text: <Trans>Remove encryption</Trans>,
                  destructive: true,
                  onClick: () => {
                    const channel = confirming();
                    if (channel) void removeEncryption(channel);
                  },
                },
              ]}
            >
              <DialogText>
                <Trans>
                  Sloga's server reports that your account has no device with
                  encryption set up.
                </Trans>
              </DialogText>
              <DialogText>
                <Trans>
                  Your friend's app may still show this chat as encrypted.
                </Trans>
              </DialogText>
              <DialogText>
                <Trans>New messages in this chat will not be encrypted.</Trans>
              </DialogText>
            </Dialog>
          </Match>
          <Match when={props.panel === "setup"}>
            <PanelText>
              <Trans>
                Finish setting up encryption on this device to use your chats.
              </Trans>
            </PanelText>
            <Show when={e2ee}>
              <Button onPress={turnOn}>
                <Trans>Turn on encryption</Trans>
              </Button>
            </Show>
          </Match>
        </Switch>
      </PanelBody>
    </>
  );
}

/**
 * Centred column under the header
 */
const PanelBody = styled("div", {
  base: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "var(--gap-lg)",
    padding: "var(--gap-xl)",
    textAlign: "center",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * Panel sentence
 */
const PanelText = styled("p", {
  base: {
    maxWidth: "420px",
    margin: 0,
    fontSize: "1rem",
    color: "var(--md-sys-color-on-surface)",
  },
});

/**
 * One paragraph of the warning before the encrypted mark is taken off
 */
const DialogText = styled("p", {
  base: {
    margin: 0,
    marginBottom: "var(--gap-md)",
  },
});

/**
 * Second, quieter line of the guest notice and of the chat panel
 */
const GuestHint = styled("p", {
  base: {
    maxWidth: "420px",
    margin: 0,
    fontSize: "0.875rem",
  },
});
