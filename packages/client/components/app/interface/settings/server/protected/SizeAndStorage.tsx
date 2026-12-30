import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";

import type { ProtectedServersFlag } from "@revolt/client/protectedChannelsFlag";
import { sizeCopy } from "@revolt/client/protectedServerCopy";
import { createFailure } from "@revolt/client/protectedServerCreate";
import { createServerCopy } from "@revolt/client/protectedServerCreateCopy";
import {
  STORAGE_REOPEN_MS,
  storageMeterModel,
  storageReadingsOf,
} from "@revolt/client/protectedStorageMeter";
import { Button } from "@revolt/ui/components/design/Button";
import { humanFileSize } from "@revolt/ui/components/utils/files/humanFileSize";

import { Buttons, Failure, Heading, Name, Note, Section } from "./parts";
import { storageChannel } from "./protectedServerView";
import type { ServerPage } from "./useServerPage";

/**
 * Seats, devices per person, file storage and the download limit. The
 * storage is the whole server's for the owner, and one's own for others.
 */
export function SizeAndStorage(props: {
  page: ServerPage;
  /** Nothing was granted yet: the owner chooses a size here. */
  choose: boolean;
}) {
  const page = () => props.page;
  const [answered, setAnswered] = createSignal(0, { equals: false });

  const channelId = () => storageChannel(page().snapshot());
  createEffect(() => {
    const id = channelId();
    if (id === null) return;
    const readings = storageReadingsOf(page().client());
    onCleanup(readings.subscribe(id, () => setAnswered(0)));
    void readings.load(id, STORAGE_REOPEN_MS);
  });
  const storageLine = (): string => {
    answered();
    const id = channelId();
    if (id === null) return sizeCopy.noSeat();
    const reading = storageReadingsOf(page().client()).current(id);
    if (reading === null) return sizeCopy.unknown();
    const { held, allowance } = storageMeterModel(reading);
    const used = humanFileSize(held);
    const total = humanFileSize(allowance);
    return page().isOwner()
      ? sizeCopy.pool(used, total)
      : sizeCopy.own(used, total);
  };

  const seats = () => {
    const s = page().snapshot();
    return s && s.slot_cap && s.slots_used !== null
      ? sizeCopy.seats(s.slots_used, s.slot_cap)
      : null;
  };
  const devices = () => {
    const cap = page().snapshot()?.device_cap;
    return cap ? sizeCopy.devices(cap) : null;
  };

  // -- the first size --------------------------------------------------------
  const sizes = () => {
    const flag: (object & ProtectedServersFlag) | undefined = page()
      .ui()
      ?.protectedFlag();
    return flag?.servers?.sizes ?? [];
  };
  const [setting, setSetting] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  async function choose(wanted: number) {
    if (setting()) return;
    setSetting(true);
    setFailure(null);
    try {
      await page().server().setProtectedGrant(wanted);
      page().refresh();
    } catch (error) {
      setFailure(createServerCopy.sizeFailed(createFailure(error)));
    } finally {
      setSetting(false);
    }
  }

  return (
    <Section data-protected-server-size>
      <Heading>{sizeCopy.title()}</Heading>
      <Show when={props.choose && sizes().length > 0}>
        <Name>{sizeCopy.choose()}</Name>
        <Note>{sizeCopy.deviceNote()}</Note>
        <Buttons>
          <For each={sizes()}>
            {(size) => (
              <Button
                variant="tonal"
                isDisabled={setting()}
                onPress={() => void choose(size.seats)}
              >
                {sizeCopy.option(size.seats, size.devices)}
              </Button>
            )}
          </For>
        </Buttons>
        <Show when={setting()}>
          <Note role="status">{sizeCopy.setting()}</Note>
        </Show>
        <Show when={failure()}>
          {(text) => <Failure role="alert">{text()}</Failure>}
        </Show>
      </Show>
      <Show when={seats()}>{(line) => <Name>{line()}</Name>}</Show>
      <Show when={devices()}>{(line) => <Note>{line()}</Note>}</Show>
      <Note>{storageLine()}</Note>
      <Note>{sizeCopy.downloads()}</Note>
    </Section>
  );
}
