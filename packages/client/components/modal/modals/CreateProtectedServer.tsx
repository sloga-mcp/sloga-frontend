import { For, Match, Show, Switch, createSignal } from "solid-js";

import type { Server } from "stoat.js";
import { css } from "styled-system/css";

import { ProtectedServerFacts } from "@revolt/app/interface/settings/server/protected/ProtectedServerFacts";
import {
  Box,
  Failure,
  Note,
  Subheading,
  Tick,
} from "@revolt/app/interface/settings/server/protected/parts";
import { useClient } from "@revolt/client";
import type { ProtectedServersFlag } from "@revolt/client/protectedChannelsFlag";
import { serverFactsCopy, sizeCopy } from "@revolt/client/protectedServerCopy";
import {
  type DeviceBlock,
  createFailure,
} from "@revolt/client/protectedServerCreate";
import { createServerCopy } from "@revolt/client/protectedServerCreateCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { protectedUiOf } from "@revolt/client/useProtectedChannel";
import { useNavigate } from "@revolt/routing";
import { Dialog, DialogProps } from "@revolt/ui";

import { useModals } from "..";

import { Choice, useLastingMessage } from "./CreateProtectedChannel";

/**
 * The choice "Protected server" in "Create server", with all there is to
 * know before the button is pressed.
 */
export function ProtectedServerOption(props: {
  choice: "offered" | DeviceBlock;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const blocked = (): DeviceBlock | null =>
    props.choice === "offered" ? null : props.choice;
  return (
    <div class={partClass} data-create-protected-server>
      <Tick
        checked={props.checked}
        disabled={props.disabled || (blocked() !== null && !props.checked)}
        onChange={props.onChange}
        label={createServerCopy.option()}
        note={
          blocked() === null
            ? createServerCopy.final()
            : createServerCopy.blocked(blocked()!)
        }
      />
      <Show when={props.checked && blocked() === null}>
        <Note>{createServerCopy.intro()}</Note>
        <Box>
          <Subheading>{createServerCopy.missingTitle()}</Subheading>
          <ul class={listClass}>
            <For each={createServerCopy.missing()}>
              {(line) => <li>{line}</li>}
            </For>
          </ul>
        </Box>
        <Note>{createServerCopy.apps()}</Note>
        <details>
          <summary class={summaryClass}>{serverFactsCopy.title()}</summary>
          {/* Only a staff account can create one, so its owner is staff */}
          <ProtectedServerFacts ownerStaff={true} />
        </details>
      </Show>
    </div>
  );
}

/**
 * Right after a Protected server was created: its size. Without one it has
 * no seats, and that is said for as long as it is so.
 */
export function ProtectedServerSize(props: DialogProps & { server: Server }) {
  const navigate = useNavigate();
  const { openModal, showError } = useModals();
  const tell = useLastingMessage();

  const client = useClient();
  const sizes = () => {
    const flag: (object & ProtectedServersFlag) | undefined = protectedUiOf(
      client().e2ee,
    )?.protectedFlag();
    return flag?.servers?.sizes ?? [];
  };
  const [seats, setSeats] = createSignal<number | null>(null);
  const [setting, setSetting] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [ready, setReady] = createSignal(false);
  /** The server answered with another kind than was asked for. */
  const ordinary = () => !props.server.wireProtectedMode;

  async function choose() {
    const wanted = seats();
    if (wanted === null || setting()) return;
    setSetting(true);
    setFailure(null);
    try {
      await props.server.setProtectedGrant(wanted);
      serverSnapshotsOf(client())?.store.readNow(props.server.id);
      setReady(true);
      // Closed meanwhile: still said, with what comes next
      if (!props.show) {
        tell(`${createServerCopy.readyTitle()}. ${createServerCopy.ready()}`);
      }
    } catch (error) {
      const text = createServerCopy.sizeFailed(createFailure(error));
      setFailure(text);
      // Closed meanwhile: the server is there and has no seats
      if (!props.show) {
        showError(new Error(`${text} ${createServerCopy.sizeLater()}`));
      }
    } finally {
      setSetting(false);
    }
  }

  /** To the new server; nothing opens once the dialog is closed. */
  function leave() {
    if (!props.show) return;
    const { id } = props.server;
    setTimeout(() => navigate(`/server/${id}`));
    props.onClose();
  }

  const title = () =>
    ordinary()
      ? createServerCopy.ordinaryTitle()
      : ready()
        ? createServerCopy.readyTitle()
        : createServerCopy.sizeTitle();
  const actions = () => {
    const open = {
      text: createServerCopy.open(),
      onClick: () => {
        leave();
        return false as const;
      },
    };
    if (ordinary()) return [open];
    if (ready()) {
      return [
        open,
        {
          text: createServerCopy.firstChannel(),
          onClick: () => {
            leave();
            openModal({ type: "create_channel", server: props.server });
            return false as const;
          },
        },
      ];
    }
    return [
      { ...open, text: createServerCopy.later() },
      {
        text: createServerCopy.sizeSet(),
        onClick: () => {
          void choose();
          return false as const;
        },
        isDisabled: seats() === null,
      },
    ];
  };

  return (
    <Dialog
      show={props.show}
      onClose={() => {
        // A click beside the dialog does not drop the request half way
        if (!setting()) leave();
      }}
      title={title()}
      actions={actions()}
      isDisabled={setting()}
    >
      <div class={partClass} data-protected-server-first-size>
        <Switch
          fallback={
            <>
              <Note>{createServerCopy.sizeWhy()}</Note>
              <Show
                when={sizes().length > 0}
                fallback={
                  <Failure role="status">{createServerCopy.noSizes()}</Failure>
                }
              >
                <fieldset class={sizesClass}>
                  <legend class={legendClass}>{sizeCopy.choose()}</legend>
                  <For each={sizes()}>
                    {(size) => (
                      <Choice
                        name="protected-server-size"
                        checked={seats() === size.seats}
                        disabled={setting()}
                        onPick={() => setSeats(size.seats)}
                      >
                        {sizeCopy.option(size.seats, size.devices)}
                      </Choice>
                    )}
                  </For>
                </fieldset>
                <Note>{sizeCopy.deviceNote()}</Note>
              </Show>
              <Note>{createServerCopy.sizeLater()}</Note>
              <Show when={setting()}>
                <Note role="status">{sizeCopy.setting()}</Note>
              </Show>
              <Show when={failure()}>
                {(text) => <Failure role="alert">{text()}</Failure>}
              </Show>
            </>
          }
        >
          <Match when={ordinary()}>
            <Failure role="alert">{createServerCopy.ordinary()}</Failure>
          </Match>
          <Match when={ready()}>
            <Note role="status">{createServerCopy.ready()}</Note>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}

const partClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-md)",
  minWidth: 0,
  textAlign: "start",
  color: "var(--md-sys-color-on-surface)",
});

const listClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  margin: 0,
  paddingInlineStart: "20px",
  listStyleType: "disc",
  fontSize: "0.9rem",
});

const summaryClass = css({
  cursor: "pointer",
  paddingBlock: "8px",
  fontSize: "0.9rem",
  fontWeight: 600,
});

const sizesClass = css({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  margin: 0,
  padding: 0,
  border: "none",
});

const legendClass = css({ padding: 0, fontSize: "0.9rem", fontWeight: 500 });
