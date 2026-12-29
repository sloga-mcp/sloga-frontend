import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import type { OwnDeviceView } from "@revolt/client/e2ee";
import { reasonProblemCopy } from "@revolt/client/protectedCopy";
import {
  AUDIT_LOG_REASON_MAX_CHARS,
  validReason,
} from "@revolt/client/protectedRemovalReasonPolicy";
import { servedOwnerDevices } from "@revolt/client/protectedResecurePolicy";
import {
  devicesCopy,
  peopleCopy,
  phoneCantRestoreCopy,
  serverPageCopy,
} from "@revolt/client/protectedServerCopy";
import { seatsLeftOut } from "@revolt/client/protectedServerPolicy";
import { useModals } from "@revolt/modal";
import { Button } from "@revolt/ui/components/design/Button";
import {
  ProtectedRecoveryCard,
  readRecoveryOffer,
} from "@revolt/ui/components/features/protected/ProtectedRecoveryCard";

import { AcceptDevice } from "./AcceptDevice";
import { IdLine, PersonFacts } from "./Identity";
import {
  Box,
  Buttons,
  Failure,
  Field,
  Heading,
  Name,
  NameList,
  Note,
  Section,
  Subheading,
  Tick,
  underTickClass,
} from "./parts";
import {
  type DeviceRow,
  type ManagedChannel,
  channelWhy,
  channelsToMend,
  deviceRows,
  devicesMax,
  devicesTicked,
  devicesToSign,
  onlyOneManages,
  readersOf,
  readersRemoved,
  readersUnread,
  reviewOver,
} from "./protectedServerDevices";
import type { ServerPage } from "./useServerPage";

/**
 * "Your devices", for the owner: which of them can manage the server, the
 * repair after one was removed, and the restore of a channel no device here
 * can repair.
 */
export function YourDevices(props: { page: ServerPage }) {
  const page = () => props.page;
  const { openModal } = useModals();

  const [own, setOwn] = createSignal<OwnDeviceView[] | null>(null);
  const [failed, setFailed] = createSignal(false);
  let live = true;
  onCleanup(() => (live = false));

  async function load() {
    const e2ee = page().bridge();
    if (!e2ee) return;
    try {
      const devices = await e2ee.listOwnDevices();
      if (!live) return;
      setOwn(devices);
      setFailed(false);
    } catch {
      if (live) setFailed(true);
    }
  }
  onMount(() => void load());

  /** Channels the last change of the devices named for recovery. */
  const lastWhy = createMemo(() => {
    const batch = page().batch();
    return new Map(
      batch?.kind === "authority"
        ? batch.leftOut.map((l) => [l.channelId, l.why] as const)
        : [],
    );
  });
  const channels = createMemo((): ManagedChannel[] =>
    page()
      .channels()
      .map(({ id }) => {
        const seats = page().seats(id);
        const named = servedOwnerDevices(seats).map((d) => d.deviceId);
        const signer = seats?.list?.signer_device_id;
        const native = page().native(id);
        return {
          channelId: id,
          // Without a list of devices only the one that signed manages it
          devices: named.length > 0 ? named : signer ? [signer] : null,
          why: channelWhy(
            native === null ? null : seatsLeftOut(native, page().server().id),
            lastWhy().get(id),
          ),
        };
      }),
  );
  // Read once for each: whether it can be restored is in its group
  const asked = new Set<string>();
  createEffect(() => {
    const api = page().ui();
    if (page().owner() === null || !api?.protectedRecoveryCapable()) return;
    for (const { id } of page().channels()) {
      if (asked.has(id) || api.protectedChannels.get(id)?.serverGroup) continue;
      asked.add(id);
      api.protectedReadGroup(id);
    }
  });

  const rows = createMemo(() =>
    deviceRows({
      self: page().ui()?.selfDeviceId() ?? null,
      own:
        own()?.map((d) => ({ deviceId: d.deviceId, name: d.sessionName })) ??
        null,
      channels: channels(),
    }),
  );
  const unread = () =>
    channels()
      .filter((c) => c.devices === null)
      .map((c) => page().channelName(c.channelId));
  const mend = createMemo(() => {
    const { repair, recover } = channelsToMend(channels());
    // What the recovery flow itself offers belongs there too
    const offered = channels()
      .map((c) => c.channelId)
      .filter(
        (id) =>
          !recover.includes(id) &&
          !repair.includes(id) &&
          readRecoveryOffer(page().ui(), id).kind !== "none",
      );
    return { repair, recover: [...recover, ...offered] };
  });
  const channel = (id: string) =>
    page()
      .channels()
      .find((c) => c.id === id);
  const names = (ids: readonly string[]) =>
    ids.map((id) => ({ name: page().channelName(id) }));

  // -- the review before the native one --------------------------------------
  const [reviewing, setReviewing] = createSignal(false);
  const [ticked, setTicked] = createSignal<ReadonlySet<string>>(new Set());
  const [unticked, setUnticked] = createSignal<ReadonlySet<string>>(new Set());
  const [reason, setReason] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  const max = () => devicesMax(page().snapshot()?.device_cap);
  const toSign = () => devicesToSign(rows() ?? [], ticked(), max());
  const lists = createMemo(() =>
    page()
      .channels()
      .map((c) => ({ channelId: c.id, checked: page().checked(c.id) })),
  );
  const readers = createMemo(() => readersOf(lists(), page().server().ownerId));
  const locked = () => page().busy() || page().owner() === null;

  function review() {
    setTicked(devicesTicked(rows() ?? []));
    setUnticked(new Set<string>());
    setReason("");
    setProblem(null);
    setReviewing(true);
  }
  const toggled = (set: ReadonlySet<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };

  /** From a press: the devices in every channel, one native review. */
  async function approve() {
    const devices = toSign();
    if (locked() || devices === null) return;
    const remove = readersRemoved(readers(), unticked());
    let why: string | undefined;
    if (remove.length > 0) {
      const check = validReason(reason(), "header");
      if (!check.ok) {
        setProblem(reasonProblemCopy(check.why, AUDIT_LOG_REASON_MAX_CHARS));
        return;
      }
      why = check.reason;
    }
    setProblem(null);
    const serverId = page().server().id;
    const leftOut = await page().work((o) =>
      o.setOwnerDevices(serverId, devices, remove, why),
    );
    if (reviewOver(leftOut)) setReviewing(false);
    void load();
  }

  const rowOf = (deviceId: string) =>
    rows()?.find((r) => r.deviceId === deviceId);
  const deviceName = (row: DeviceRow) => row.name ?? devicesCopy.unnamed();
  const deviceLine = (row: DeviceRow): string => {
    if (row.removed) return devicesCopy.removed();
    if (row.names.length === 0) return devicesCopy.nowhere();
    return row.missing.length === 0
      ? devicesCopy.everywhere()
      : devicesCopy.missingIn();
  };

  return (
    <Section data-protected-server-devices>
      <Heading>{devicesCopy.title()}</Heading>
      <Note>{devicesCopy.intro()}</Note>
      <Show when={own() === null && !failed()}>
        <Note role="status">{devicesCopy.loading()}</Note>
      </Show>
      <Show when={failed()}>
        <Failure role="alert">{devicesCopy.loadFailed()}</Failure>
        <Buttons>
          <Button variant="tonal" onPress={() => void load()}>
            {serverPageCopy.tryAgain()}
          </Button>
        </Buttons>
      </Show>

      <AcceptDevice page={page()} />

      <Show when={mend().repair.length > 0}>
        <Box role="group" data-protected-server-repair>
          <Subheading>{devicesCopy.repairTitle()}</Subheading>
          <Note>{devicesCopy.repairWhy()}</Note>
          <NameList items={names(mend().repair)} />
          <Show when={!reviewing()}>
            <Buttons>
              <Button
                variant="filled"
                isDisabled={locked() || rows() === null}
                onPress={review}
              >
                {devicesCopy.repair()}
              </Button>
            </Buttons>
          </Show>
        </Box>
      </Show>

      <Show when={mend().recover.length > 0}>
        <Box role="group" data-protected-server-recover>
          <Subheading>{devicesCopy.recoverTitle()}</Subheading>
          <Note>{devicesCopy.recoverWhy()}</Note>
          <For each={mend().recover}>
            {(id) => (
              <Show when={channel(id)}>
                {(c) => (
                  <>
                    <Name>{page().channelName(id)}</Name>
                    <Show
                      when={
                        !page().phoneCantRestore() &&
                        readRecoveryOffer(page().ui(), id).kind === "none"
                      }
                    >
                      <Note>{devicesCopy.recoverRegistered()}</Note>
                    </Show>
                    <ProtectedRecoveryCard
                      channel={c()}
                      disabled={page().busy()}
                    />
                  </>
                )}
              </Show>
            )}
          </For>
          <Show when={page().phoneCantRestore()}>
            <Note>{phoneCantRestoreCopy()}</Note>
          </Show>
          <Note>{devicesCopy.meanwhile()}</Note>
        </Box>
      </Show>

      <Show when={rows()}>
        {(list) => (
          <>
            <Show when={onlyOneManages(list())}>
              <Note role="note">{devicesCopy.onlyOne()}</Note>
            </Show>
            <Show when={!reviewing()}>
              {/* By id: a new reading must not take the focus away */}
              <For each={list().map((r) => r.deviceId)}>
                {(id) => (
                  <Show when={rowOf(id)}>
                    {(row) => (
                      <Box data-removed={row().removed ? "" : undefined}>
                        <Name>{deviceName(row())}</Name>
                        <IdLine id={id} name={deviceName(row())} />
                        <Show when={row().self}>
                          <Note>{devicesCopy.thisDevice()}</Note>
                        </Show>
                        <Note>{deviceLine(row())}</Note>
                        <Show when={!row().removed && row().missing.length > 0}>
                          <NameList items={names(row().missing)} />
                        </Show>
                        <Show when={!row().self && !row().removed}>
                          <Buttons>
                            <Button
                              variant="text"
                              isDisabled={page().busy()}
                              onPress={() =>
                                openModal({
                                  type: "e2ee_remove_device",
                                  deviceId: id,
                                  sessionName: row().name,
                                  onRemoved: () => void load(),
                                })
                              }
                            >
                              {devicesCopy.remove()}
                            </Button>
                          </Buttons>
                        </Show>
                      </Box>
                    )}
                  </Show>
                )}
              </For>
              <Note>{devicesCopy.source()}</Note>
              <Show when={unread().length > 0}>
                <Note>{devicesCopy.unread()}</Note>
                <NameList items={unread().map((name) => ({ name }))} />
                <Buttons>
                  <Button
                    variant="tonal"
                    isDisabled={page().busy()}
                    onPress={() => page().refresh()}
                  >
                    {serverPageCopy.refresh()}
                  </Button>
                </Buttons>
              </Show>
              <Note>{devicesCopy.lost()}</Note>
              <Note>{devicesCopy.old()}</Note>
              <Show when={page().channels().length > 0}>
                <Buttons>
                  <Button
                    variant="tonal"
                    isDisabled={locked()}
                    onPress={review}
                  >
                    {devicesCopy.change()}
                  </Button>
                </Buttons>
              </Show>
            </Show>

            <Show when={reviewing()}>
              <Box role="group" data-protected-server-review>
                <Subheading>{devicesCopy.reviewDevices()}</Subheading>
                <Note>{devicesCopy.reviewDevicesNote()}</Note>
                <For
                  each={list()
                    .filter((r) => !r.removed)
                    .map((r) => r.deviceId)}
                >
                  {(id) => (
                    <Show when={rowOf(id)}>
                      {(row) => (
                        <div>
                          <Tick
                            checked={row().self || ticked().has(id)}
                            disabled={row().self || locked()}
                            label={deviceName(row())}
                            note={row().self ? devicesCopy.thisDevice() : null}
                            onChange={(on) =>
                              setTicked(toggled(ticked(), id, on))
                            }
                          />
                          <div class={underTickClass}>
                            <IdLine id={id} name={deviceName(row())} />
                          </div>
                        </div>
                      )}
                    </Show>
                  )}
                </For>
                <Show when={toSign() === null}>
                  <Failure role="alert">
                    {list().some((r) => r.self && !r.removed)
                      ? devicesCopy.tooMany(max())
                      : serverPageCopy.notManageable()}
                  </Failure>
                </Show>
                <Subheading>{devicesCopy.reviewPeople()}</Subheading>
                <Note>{devicesCopy.reviewPeopleNote()}</Note>
                <Show when={readersUnread(lists()).length > 0}>
                  <Failure role="note">{devicesCopy.reviewUnread()}</Failure>
                  <NameList items={names(readersUnread(lists()))} />
                </Show>
                <For each={readers().map((r) => r.userId)}>
                  {(id) => (
                    <div>
                      <Tick
                        checked={!unticked().has(id)}
                        disabled={locked()}
                        label={page().person(id).name}
                        note={peopleCopy.channelCount(
                          readers().find((r) => r.userId === id)?.channelIds
                            .length ?? 0,
                        )}
                        onChange={(on) =>
                          setUnticked(toggled(unticked(), id, !on))
                        }
                      />
                      <div class={underTickClass}>
                        <PersonFacts page={page()} userId={id} />
                      </div>
                    </div>
                  )}
                </For>
                <Show when={unticked().size > 0}>
                  <Field
                    label={peopleCopy.reasonLabel()}
                    value={reason()}
                    onInput={setReason}
                    maxLength={AUDIT_LOG_REASON_MAX_CHARS}
                    hint={peopleCopy.reasonHint()}
                    problem={problem()}
                    disabled={locked()}
                  />
                </Show>
                <Note>{devicesCopy.approveNote()}</Note>
                <Buttons>
                  <Button
                    variant="filled"
                    isDisabled={locked() || toSign() === null}
                    onPress={() => void approve()}
                  >
                    {devicesCopy.approve()}
                  </Button>
                  <Button
                    variant="text"
                    isDisabled={page().busy()}
                    onPress={() => setReviewing(false)}
                  >
                    {serverPageCopy.cancel()}
                  </Button>
                </Buttons>
              </Box>
            </Show>
          </>
        )}
      </Show>
    </Section>
  );
}
