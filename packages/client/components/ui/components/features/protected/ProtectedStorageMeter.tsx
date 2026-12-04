import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import type { Client } from "stoat.js";
import { styled } from "styled-system/jsx";

import type { ProtectedShieldState } from "../../../../client/protectedShield";
import {
  STORAGE_REOPEN_MS,
  storageMeterModel,
  storageMeterShown,
  storageReadingsOf,
} from "../../../../client/protectedStorageMeter";
import { humanFileSize } from "../../utils/files/humanFileSize";

/**
 * How much of a protected channel's file storage is used (S3 lane F1m, plan
 * 2.7), for its seated members. The channel's total as the server reports
 * it; never one member's part of it.
 *
 * One read when it opens, none while it stays open. Anything but a usable
 * answer shows nothing: no error, no empty bar.
 *
 * Imports are file paths and every `styled` call takes a string tag (see
 * ProtectedShieldIcon).
 */
interface Props {
  client: Client | undefined;
  channelId: string;
  /** The channel's shield; null or undefined without one. */
  state: ProtectedShieldState | null | undefined;
  /** `protectedFlag()`. */
  flag: object | null | undefined;
}

export function ProtectedStorageMeter(props: Props) {
  const { t } = useLingui();
  const [answered, setAnswered] = createSignal(0, { equals: false });

  const shown = createMemo(() =>
    storageMeterShown({ state: props.state, flag: props.flag }),
  );

  createEffect(() => {
    const client = props.client;
    const channelId = props.channelId;
    if (!client || !shown()) return;
    const readings = storageReadingsOf(client);
    onCleanup(readings.subscribe(channelId, () => setAnswered(0)));
    untrack(() => void readings.load(channelId, STORAGE_REOPEN_MS));
  });

  const meter = createMemo(() => {
    answered();
    if (!props.client || !shown()) return null;
    const reading = storageReadingsOf(props.client).current(props.channelId);
    return reading && storageMeterModel(reading);
  });

  const usedLine = (held: number, allowance: number) => {
    const used = humanFileSize(held);
    const total = humanFileSize(allowance);
    return t`${used} of ${total} used`;
  };

  return (
    <Show when={meter()}>
      {(m) => (
        <Meter data-protected-storage>
          <span>{t`File storage`}</span>
          <Track aria-hidden="true">
            <Bar style={{ width: `${m().percent}%` }} />
          </Track>
          <span>{usedLine(m().held, m().allowance)}</span>
        </Meter>
      )}
    </Show>
  );
}

const Meter = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-xs)",
    minWidth: 0,
  },
});

const Track = styled("div", {
  base: {
    height: "4px",
    overflow: "hidden",
    borderRadius: "var(--borderRadius-full)",
    background: "var(--md-sys-color-outline-variant)",
  },
});

const Bar = styled("div", {
  base: {
    height: "100%",
    borderRadius: "var(--borderRadius-full)",
    background: "var(--md-sys-color-primary)",
  },
});
