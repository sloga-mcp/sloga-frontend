import {
  type JSX,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";

import type { Channel, Server } from "stoat.js";
import { css } from "styled-system/css";

import {
  IdLine,
  PersonList,
} from "@revolt/app/interface/settings/server/protected/Identity";
import {
  Box,
  Buttons,
  Failure,
  Field,
  Name,
  Note,
  Subheading,
  Tick,
  useColorScheme,
} from "@revolt/app/interface/settings/server/protected/parts";
import { devicesMax } from "@revolt/app/interface/settings/server/protected/protectedServerDevices";
import { useServerPage } from "@revolt/app/interface/settings/server/protected/useServerPage";
import type { OwnDeviceView } from "@revolt/client/e2ee";
import type { ProtectedServersFlag } from "@revolt/client/protectedChannelsFlag";
import { servedOwnerDevices } from "@revolt/client/protectedResecurePolicy";
import { devicesCopy } from "@revolt/client/protectedServerCopy";
import {
  type ChannelBlock,
  type ChannelKind,
  createEnd,
  createFailure,
  firstKind,
  knownTextChannels,
  newChannel,
  newOwnerDevices,
  startingSeats,
  textBlock,
  voiceBlock,
} from "@revolt/client/protectedServerCreate";
import {
  channelBlockCopy,
  createChannelCopy,
  createFailureCopy,
  createRefusedCopy,
  createdMessage,
  madeNote,
} from "@revolt/client/protectedServerCreateCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { snapshotFresh } from "@revolt/client/protectedServerTypes";
import { seatMember } from "@revolt/client/serverDialogState";
import {
  structuralShellOf,
  tauriE2eeOffOf,
} from "@revolt/client/useProtectedChannel";
import { useNavigate } from "@revolt/routing";
import { Dialog, DialogProps, useSnackbar } from "@revolt/ui";
import { Button } from "@revolt/ui/components/design/Button";
import { appKindHere } from "@revolt/ui/components/features/protected/appKindHere";

import { useModals } from "..";

/**
 * "Create channel" in a Protected server: an encrypted text channel, made
 * through the owner's work with one native window, or a voice channel. There
 * is nothing else to choose from there.
 */
export function CreateProtectedChannel(
  props: DialogProps & {
    server: Server;
    categoryId?: string;
    cb?: (channel: Channel) => void;
  },
) {
  const navigate = useNavigate();
  const { openModal, showError } = useModals();
  const tell = useLastingMessage();
  const page = useServerPage(() => props.server);
  const app = appKindHere();
  const scheme = useColorScheme();

  // Deleted or left meanwhile: there is nothing left to create it in
  createEffect(() => {
    if (!props.server.$exists) props.onClose();
  });

  const [name, setName] = createSignal("");
  const [kind, setKind] = createSignal<ChannelKind>(
    untrack(() => firstKind(page.isOwner(), app)),
  );
  const [showEarlier, setShowEarlier] = createSignal(true);
  const [onlyMe, setOnlyMe] = createSignal(false);
  const [category, setCategory] = createSignal(
    untrack(() => props.categoryId ?? "default"),
  );

  /** What is running; null: nothing. */
  const [busy, setBusy] = createSignal<ChannelKind | "check" | null>(null);
  /** Checking on one that has no answer drops nothing when it is closed. */
  const making = () => busy() === "text" || busy() === "voice";
  const [failure, setFailure] = createSignal<string | null>(null);
  /** An approved channel that is not known to be there or not. */
  const [pending, setPending] = createSignal<string | null>(null);
  const [made, setMade] = createSignal<{
    channelId: string;
    filed: boolean;
    /** Who else has a seat, by what was approved; null: not known here. */
    others: boolean | null;
    oneDevice: boolean;
  } | null>(null);
  /** What was approved last; after a restart it isn't known any more. */
  let approved: { others: boolean | null; oneDevice: boolean } = {
    others: null,
    oneDevice: false,
  };
  /** What a refusal of the native part taught this dialog. */
  const [notFirst, setNotFirst] = createSignal(false);
  const [onlySelf, setOnlySelf] = createSignal(false);

  // -- what stands in the way -----------------------------------------------
  const flag = (): (object & ProtectedServersFlag) | undefined =>
    page.ui()?.protectedFlag();
  const e2eeOff = () => {
    const ui = page.ui();
    return (
      ui !== null &&
      tauriE2eeOffOf({
        tauri: structuralShellOf(ui),
        bridgePresent: !!page.bridge(),
        capable: ui.protectedTextCapable() === true,
        status: page.bridge()?.status.get("state"),
      })
    );
  };
  /** Counts the presses of "Try again", for what tells nobody it changed. */
  const [again, setAgain] = createSignal(0);
  const snapshots = () => serverSnapshotsOf(page.client());
  function readAgain() {
    setAgain(again() + 1);
    snapshots()?.store.readNow(props.server.id);
  }
  const fresh = () =>
    snapshotFresh(page.snapshot(), snapshots()?.reader.now() ?? Date.now());
  onMount(() => {
    if (!fresh()) snapshots()?.store.readNow(props.server.id);
  });
  /** The owner's work can start on this device. */
  const able = () => (
    again(),
    page.ui()?.protectedTextCapable() === true &&
      page.bridge()?.protectedServerCanBind() === true &&
      page.owner() !== null
  );
  const listed = () => page.channels().map((c) => c.id);
  const known = createMemo(() =>
    knownTextChannels({
      listed: listed(),
      snapshot: page.snapshot(),
      held: [...(page.ui()?.protectedChannels.entries() ?? [])]
        .filter(([, view]) => view.native?.server_bound === props.server.id)
        .map(([id]) => id),
    }),
  );
  const blockOf = (which: ChannelKind): ChannelBlock | null =>
    which === "text"
      ? textBlock({
          app,
          able: able(),
          e2eeOff: e2eeOff(),
          owner: page.isOwner(),
          snapshot: page.snapshot(),
          fresh: fresh(),
          problem: page.problem(),
          max: flag()?.servers?.maxTextChannels ?? null,
          count: knownTextChannels({
            listed: listed(),
            snapshot: page.snapshot(),
            held: [],
          }).length,
        })
      : voiceBlock({
          snapshot: page.snapshot(),
          off:
            page.ui()?.protectedFlag().enabled === true &&
            flag()?.servers === undefined,
        });
  const block = createMemo(() => blockOf(kind()));
  /** Never to be had here, whatever one waits for. */
  const textNever = () => {
    const why = blockOf("text")?.kind;
    return why === "not_owner" || why === "needs_app";
  };
  const textOpen = () => kind() === "text" && block() === null;

  // -- who and which devices ------------------------------------------------
  const [own, setOwn] = createSignal<OwnDeviceView[] | null>(null);
  const [ownFailed, setOwnFailed] = createSignal(false);
  const [members, setMembers] = createSignal<"loading" | "failed" | "ready">(
    "loading",
  );
  let live = true;
  onCleanup(() => (live = false));

  async function loadDevices() {
    setOwnFailed(false);
    try {
      const devices = await page.bridge()?.listOwnDevices();
      if (live && devices) setOwn(devices);
    } catch {
      if (live) setOwnFailed(true);
    }
  }
  async function loadMembers() {
    setMembers("loading");
    try {
      await props.server.syncMembers();
      if (live) setMembers("ready");
    } catch {
      if (live) setMembers("failed");
    }
  }
  let asked = false;
  createEffect(() => {
    if (asked || !textOpen() || known().length === 0) return;
    asked = true;
    void loadDevices();
    void loadMembers();
  });

  const devices = createMemo(() => {
    const self = page.bridge()?.selfDeviceId();
    if (!self) return { kind: "not_loaded" as const };
    return newOwnerDevices({
      self,
      own: own()?.map((d) => d.deviceId) ?? null,
      named: known().map((id) => {
        const seats = page.seats(id);
        const named = servedOwnerDevices(seats).map((d) => d.deviceId);
        const signer = seats?.list?.signer_device_id;
        return named.length > 0 ? named : signer ? [signer] : null;
      }),
      max: devicesMax(page.snapshot()?.device_cap),
      onlySelf: onlySelf(),
    });
  });
  const deviceNames = () => {
    const d = devices();
    if (d.kind !== "devices") return [];
    const self = page.bridge()?.selfDeviceId();
    return d.ids.map((id) => {
      const name = own()
        ?.find((o) => o.deviceId === id)
        ?.sessionName?.trim();
      if (id !== self) return { id, name: name || devicesCopy.unnamed() };
      return name
        ? { id, name, note: devicesCopy.thisDevice() }
        : { id, name: devicesCopy.thisDevice() };
    });
  };
  const someoneSeated = () =>
    known().some((id) =>
      page.checked(id)?.some((user) => user !== props.server.ownerId),
    );
  const seats = createMemo(() =>
    members() === "ready"
      ? startingSeats({
          ownerId: props.server.ownerId,
          lists: known().map((id) => page.checked(id)),
          member: (user) =>
            seatMember(
              props.server,
              page
                .client()
                .serverMembers.getByKey({ server: props.server.id, user }),
            ),
        })
      : [],
  );
  /** Who gets a seat is known. */
  const peopleKnown = () =>
    onlyMe() || !someoneSeated() || members() === "ready";

  const request = createMemo(() =>
    textOpen() && peopleKnown()
      ? newChannel({
          name: name(),
          known: known(),
          notFirst: notFirst(),
          seats: seats(),
          onlyMe: onlyMe(),
          deviceCap: page.snapshot()?.device_cap,
          devices: devices(),
          showEarlier: showEarlier(),
        })
      : null,
  );

  // -- a creation without an answer -----------------------------------------
  createEffect(() => {
    const owner = page.owner();
    const batch = page.batch();
    if (owner === null || busy() !== null) return;
    const waiting = owner.createWaiting(props.server.id);
    const was = untrack(pending);
    setPending(waiting);
    if (waiting !== null || was === null) return;
    // It has an answer now: from here, or from a try Sloga made by itself
    const end = createEnd(was, batch);
    if (end === "created") void landed(was);
    else if (end === "refused") setFailure(createRefusedCopy());
  });

  /** From a press: sends the approved channel again. No native window. */
  async function check() {
    const owner = page.owner();
    if (owner === null || busy() !== null) return;
    setBusy("check");
    setFailure(null);
    try {
      await owner.resume(props.server.id);
    } catch {
      console.error("[protected] new channel not checked");
    } finally {
      setBusy(null);
      readAgain();
    }
  }

  // -- making one -----------------------------------------------------------
  /** Puts it into the chosen category; false: it stays outside. */
  async function file(channelId: string): Promise<boolean> {
    const chosen = category();
    if (chosen === "default") return true;
    try {
      await props.server.edit({
        categories: props.server.orderedChannels.map((entry) => ({
          ...entry,
          channels: entry.channels
            .map((c) => c.id)
            .filter((id) => id !== channelId)
            .concat(entry.id === chosen ? [channelId] : []),
        })),
      });
      return true;
    } catch {
      return false;
    }
  }

  async function landed(channelId: string) {
    // One from before this dialog: where it belongs isn't known here
    const filed = approved.others === null || (await file(channelId));
    setMade({ channelId, filed, ...approved });
    // Closed meanwhile: still said
    if (!props.show) tell(createdMessage(filed, approved));
  }

  /** From the press of "Review and create", which names the native window. */
  async function createText() {
    const owner = page.owner();
    const wanted = request();
    if (owner === null || wanted === null) return;
    if (busy() !== null || pending() !== null) return;
    const serverId = props.server.id;
    setBusy("text");
    setFailure(null);
    approved = {
      others: wanted.seats.length > 0,
      oneDevice: wanted.ownerDevices.length === 1,
    };
    try {
      await landed(await owner.createChannel(serverId, wanted));
    } catch (error) {
      // Approved and sent, without an answer: not a failure, and never made
      // a second time. The effect above goes on with it.
      const waiting = owner.createWaiting(serverId) !== null;
      const text = waiting
        ? createChannelCopy.waiting()
        : createFailureCopy(error);
      if (!waiting) setFailure(text);
      const why = createFailure(error);
      if (why === "not_first") setNotFirst(true);
      if (why === "own_devices") setOnlySelf(true);
      // Closed meanwhile: still said
      if (!props.show && text !== null) showError(new Error(text));
    } finally {
      setBusy(null);
      readAgain();
    }
  }

  async function createVoice() {
    if (busy() !== null || !name().trim() || block() !== null) return;
    setBusy("voice");
    setFailure(null);
    try {
      // The server itself makes it Encrypted only and without a chat
      const channel = await props.server.createChannel({
        type: "Voice",
        name: name().trim(),
      });
      const filed = await file(channel.id);
      if (!props.show) tell(createdMessage(filed));
      else if (!filed) showError(new Error(createChannelCopy.notFiled()));
      go(channel);
    } catch (error) {
      const text = createFailureCopy(error);
      if (props.show) setFailure(text);
      else if (text !== null) showError(new Error(text));
    } finally {
      setBusy(null);
    }
  }

  /** Once the dialog is closed the person has moved on: nothing opens. */
  function go(channel: Channel) {
    if (!props.show) return;
    if (props.cb) props.cb(channel);
    else navigate(`/server/${props.server.id}/channel/${channel.id}`);
    props.onClose();
  }
  async function openMade(channelId: string) {
    const client = page.client();
    try {
      go(
        client.channels.get(channelId) ??
          (await client.channels.fetch(channelId)),
      );
    } catch {
      if (props.show) props.onClose();
    }
  }
  function openSettings() {
    openModal({
      type: "settings",
      config: "server",
      context: props.server,
      page: "protected_server",
    });
    props.onClose();
  }

  const categories = createMemo(() =>
    props.server.orderedChannels.filter((entry) => entry.id !== "default"),
  );

  const actions = () => {
    const done = made();
    if (done !== null) {
      return [
        { text: createChannelCopy.close() },
        {
          text: createChannelCopy.open(),
          onClick: () => {
            void openMade(done.channelId);
            return false as const;
          },
        },
      ];
    }
    const close = { text: createChannelCopy.close() };
    if (kind() === "text") {
      return [
        close,
        {
          text: createChannelCopy.create(),
          onClick: () => {
            void createText();
            return false as const;
          },
          isDisabled: request() === null || pending() !== null,
        },
      ];
    }
    return [
      close,
      {
        text: createChannelCopy.createVoice(),
        onClick: () => {
          void createVoice();
          return false as const;
        },
        isDisabled: !name().trim() || block() !== null,
      },
    ];
  };

  return (
    <Dialog
      show={props.show}
      onClose={() => {
        // A click beside the dialog does not drop work half way
        if (!making()) props.onClose();
      }}
      title={
        made() === null
          ? createChannelCopy.title()
          : createChannelCopy.madeTitle()
      }
      actions={actions()}
      isDisabled={making()}
    >
      <Show
        when={made()}
        fallback={
          <form
            class={formClass}
            data-create-protected-channel
            onSubmit={(event) => {
              event.preventDefault();
              // Enter makes no native window open; only its button does
              if (kind() === "voice") void createVoice();
            }}
          >
            <Field
              label={createChannelCopy.name()}
              value={name()}
              onInput={setName}
              maxLength={32}
              disabled={busy() !== null}
            />

            <fieldset class={kindsClass}>
              <legend class={legendClass}>{createChannelCopy.kinds()}</legend>
              <Choice
                name="protected-channel-kind"
                checked={kind() === "text"}
                disabled={busy() !== null || textNever()}
                onPick={() => setKind("text")}
                note={
                  textNever() ? channelBlockCopy(blockOf("text")!) : undefined
                }
              >
                {createChannelCopy.text()}
              </Choice>
              <Choice
                name="protected-channel-kind"
                checked={kind() === "voice"}
                disabled={busy() !== null}
                onPick={() => setKind("voice")}
              >
                {createChannelCopy.voice()}
              </Choice>
            </fieldset>

            <Show when={kind() === "text" && pending() !== null}>
              <Box data-create-channel-waiting role="status">
                <Subheading>{createChannelCopy.waitingTitle()}</Subheading>
                <Note>{createChannelCopy.waiting()}</Note>
                <Show
                  when={busy() !== "check"}
                  fallback={<Note>{createChannelCopy.checking()}</Note>}
                >
                  <Buttons>
                    <Button
                      variant="tonal"
                      size="small"
                      onPress={() => void check()}
                    >
                      {createChannelCopy.tryAgain()}
                    </Button>
                  </Buttons>
                </Show>
              </Box>
            </Show>

            <Show
              when={!making() && (pending() === null || kind() === "voice")}
            >
              <Show when={block()}>
                {(why) => (
                  <Box data-create-channel-blocked role="status">
                    <Note>
                      {channelBlockCopy(why(), page.snapshot()?.messages)}
                    </Note>
                    <Buttons>
                      <Show when={canAskAgain(why())}>
                        <Button
                          variant="tonal"
                          size="small"
                          onPress={readAgain}
                        >
                          {createChannelCopy.tryAgain()}
                        </Button>
                      </Show>
                      <Show
                        when={
                          page.isOwner() &&
                          (why().kind === "state" || why().kind === "full")
                        }
                      >
                        <Button
                          variant="tonal"
                          size="small"
                          onPress={openSettings}
                        >
                          {createChannelCopy.settings()}
                        </Button>
                      </Show>
                    </Buttons>
                  </Box>
                )}
              </Show>
            </Show>

            <Show when={textOpen() && pending() === null}>
              <Show when={known().length === 0 && !notFirst()}>
                <Note data-create-channel-first>
                  {createChannelCopy.first()}
                </Note>
              </Show>

              <Tick
                checked={showEarlier()}
                disabled={busy() !== null}
                onChange={setShowEarlier}
                label={createChannelCopy.history()}
                note={showEarlier() ? null : createChannelCopy.historyOff()}
              />

              <Note>{createChannelCopy.nameSeen()}</Note>
              <Show
                when={someoneSeated()}
                fallback={<Note>{createChannelCopy.peopleNone()}</Note>}
              >
                <Tick
                  checked={onlyMe()}
                  disabled={busy() !== null}
                  onChange={setOnlyMe}
                  label={createChannelCopy.onlyMe()}
                  note={onlyMe() ? createChannelCopy.onlyMeNote() : null}
                />
                <Show when={!onlyMe()}>
                  <Box data-create-channel-people>
                    <Subheading>{createChannelCopy.peopleTitle()}</Subheading>
                    <Switch>
                      <Match when={members() === "loading"}>
                        <Note role="status">
                          {createChannelCopy.peopleLoading()}
                        </Note>
                      </Match>
                      <Match when={members() === "failed"}>
                        <Failure role="alert">
                          {createChannelCopy.peopleFailed()}
                        </Failure>
                        <Buttons>
                          <Button
                            variant="tonal"
                            size="small"
                            onPress={() => void loadMembers()}
                          >
                            {createChannelCopy.tryAgain()}
                          </Button>
                        </Buttons>
                      </Match>
                      <Match when={seats().length === 0}>
                        <Note>{createChannelCopy.peopleNone()}</Note>
                      </Match>
                      <Match when={true}>
                        <PersonList page={page} userIds={seats()} />
                        <Note>{createChannelCopy.peopleNote()}</Note>
                      </Match>
                    </Switch>
                  </Box>
                </Show>
              </Show>

              <Switch
                fallback={
                  <Box data-create-channel-devices>
                    <Subheading>{createChannelCopy.devicesTitle()}</Subheading>
                    <For each={deviceNames()}>
                      {(device) => (
                        <div>
                          <Name>{device.name}</Name>
                          <Show when={device.note}>
                            {(note) => <Note>{note()}</Note>}
                          </Show>
                          <IdLine id={device.id} name={device.name} />
                        </div>
                      )}
                    </For>
                    <Show when={deviceNames().length > 1}>
                      <Note>{createChannelCopy.devicesNote()}</Note>
                    </Show>
                    <Show when={partly()}>
                      <Note>{createChannelCopy.devicesPartly()}</Note>
                    </Show>
                  </Box>
                }
              >
                <Match when={devices().kind === "not_managing"}>
                  <Failure role="alert">
                    {createChannelCopy.notManaging()}
                  </Failure>
                  <Buttons>
                    <Button variant="tonal" size="small" onPress={openSettings}>
                      {createChannelCopy.settings()}
                    </Button>
                  </Buttons>
                </Match>
                <Match when={devices().kind === "not_loaded" && ownFailed()}>
                  <Failure role="alert">
                    {createChannelCopy.devicesFailed()}
                  </Failure>
                  <Buttons>
                    <Button
                      variant="tonal"
                      size="small"
                      onPress={() => void loadDevices()}
                    >
                      {createChannelCopy.tryAgain()}
                    </Button>
                  </Buttons>
                </Match>
                <Match when={devices().kind === "not_loaded"}>
                  <Note role="status">
                    {createChannelCopy.devicesLoading()}
                  </Note>
                </Match>
              </Switch>
            </Show>

            <Show when={categories().length > 0 && pending() === null}>
              <label class={selectLabelClass}>
                <span>{createChannelCopy.category()}</span>
                <select
                  class={selectClass}
                  style={scheme()}
                  disabled={busy() !== null}
                  onChange={(event) => setCategory(event.currentTarget.value)}
                >
                  <option value="default" selected={category() === "default"}>
                    {createChannelCopy.noCategory()}
                  </option>
                  <For each={categories()}>
                    {(entry) => (
                      <option
                        value={entry.id}
                        selected={category() === entry.id}
                      >
                        {entry.title}
                      </option>
                    )}
                  </For>
                </select>
              </label>
            </Show>

            <Show when={textOpen() && pending() === null && busy() === null}>
              <Note data-create-channel-asks>{createChannelCopy.asks()}</Note>
            </Show>
            <Show when={busy() === "text"}>
              <Note role="status">{createChannelCopy.working()}</Note>
            </Show>
            <Show when={busy() === "voice"}>
              <Note role="status">{createChannelCopy.workingVoice()}</Note>
            </Show>
            <Show when={failure()}>
              {(text) => <Failure role="alert">{text()}</Failure>}
            </Show>
          </form>
        }
      >
        {(done) => (
          <div class={formClass} data-create-channel-made role="status">
            <Note>{madeNote(done().others)}</Note>
            <Show when={done().oneDevice}>
              <Note>{createChannelCopy.madeOneDevice()}</Note>
            </Show>
            <Show when={!done().filed}>
              <Failure>{createChannelCopy.notFiled()}</Failure>
            </Show>
          </div>
        )}
      </Show>
    </Dialog>
  );

  /** Something that ends by itself, or that a press can hurry. */
  function canAskAgain({ kind }: ChannelBlock): boolean {
    return kind === "reading" || kind === "not_read" || kind === "not_ready";
  }
  /** One of your devices may be missing from the list. */
  function partly(): boolean {
    const d = devices();
    return d.kind === "devices" && d.partly;
  }
}

/** Says something at the edge of the window until the person closes it. */
export function useLastingMessage() {
  const snackbar = useSnackbar();
  return (message: string) =>
    void snackbar.show({
      message,
      action: createChannelCopy.close(),
      closeOnAction: true,
    });
}

/** One of a few choices; the note is read out with it. */
export function Choice(props: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  onPick: () => void;
  note?: string;
  children: JSX.Element;
}) {
  const scheme = useColorScheme();
  return (
    <label class={choiceClass}>
      <input
        type="radio"
        class={radioClass}
        style={scheme()}
        name={props.name}
        checked={props.checked}
        disabled={props.disabled}
        onChange={() => props.onPick()}
      />
      <span class={choiceTextClass}>
        <span>{props.children}</span>
        <Show when={props.note}>{(note) => <Note>{note()}</Note>}</Show>
      </span>
    </label>
  );
}

const formClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-md)",
  minWidth: 0,
  textAlign: "start",
  color: "var(--md-sys-color-on-surface)",
});

const kindsClass = css({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  margin: 0,
  padding: 0,
  border: "none",
});

const legendClass = css({ padding: 0, fontSize: "0.9rem" });

const choiceClass = css({
  display: "flex",
  alignItems: "flex-start",
  gap: "var(--gap-md)",
  minHeight: "32px",
  paddingBlock: "4px",
  fontSize: "0.9rem",
  cursor: "pointer",
});

const radioClass = css({
  flexShrink: 0,
  width: "18px",
  height: "18px",
  margin: 0,
  accentColor: "var(--md-sys-color-primary)",
});

const choiceTextClass = css({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  overflowWrap: "anywhere",
});

const selectLabelClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  minWidth: 0,
  fontSize: "0.9rem",
});

const selectClass = css({
  width: "100%",
  minWidth: 0,
  padding: "10px",
  borderRadius: "var(--borderRadius-md)",
  border: "1px solid var(--md-sys-color-outline)",
  background: "var(--md-sys-color-surface)",
  color: "var(--md-sys-color-on-surface)",
  font: "inherit",
});
