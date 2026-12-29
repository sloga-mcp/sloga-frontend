import { Show, createMemo } from "solid-js";

import type { Server } from "stoat.js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import {
  backupsLastCopy,
  deleteCopy,
  ownerStaffOf,
  serverFactsCopy,
  serverPageCopy,
  serverStateCopy,
  serverStateKey,
} from "@revolt/client/protectedServerCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { snapshotFresh } from "@revolt/client/protectedServerTypes";
import { useModals } from "@revolt/modal";
import { Button } from "@revolt/ui/components/design/Button";

import { PeopleAndSeats } from "./PeopleAndSeats";
import {
  ProtectedServerFacts,
  ProtectedServerStaffLine,
} from "./ProtectedServerFacts";
import { ServerWork } from "./ServerWork";
import { SizeAndStorage } from "./SizeAndStorage";
import { YourDevices } from "./YourDevices";
import { Buttons, Heading, Note, Section } from "./parts";
import {
  answerLine,
  serverPageParts,
  serverPageShown,
} from "./protectedServerView";
import { useServerPage } from "./useServerPage";

/**
 * Server settings, "Protected server". Everybody who can open the settings
 * reads the state, the size and what Sloga can see; seats, devices and
 * deleting are the owner's.
 *
 * Whether the server is fine is the shield's to say, not this page's: it
 * shows the server's answer and this device's lists, each as what it is.
 */
export function ProtectedServerPage(props: { server: Server }) {
  return (
    <Show when={serverPageShown(props.server)}>
      <Content server={props.server} />
    </Show>
  );
}

function Content(props: { server: Server }) {
  const page = useServerPage(() => props.server);
  const { openModal } = useModals();

  const line = () =>
    answerLine({
      snapshot: page.snapshot(),
      fresh: snapshotFresh(
        page.snapshot(),
        serverSnapshotsOf(page.client())?.reader.now() ?? Date.now(),
      ),
      problem: page.problem(),
    });
  const stateKey = () => serverStateKey(page.snapshot());
  const state = createMemo(() => {
    const key = stateKey();
    return key === null
      ? null
      : serverStateCopy(key, page.snapshot()?.messages);
  });
  /** What was said to be deleted lasts longer in the backups. */
  const backups = () =>
    stateKey() === "terminated" && page.snapshot()?.messages !== undefined;
  const parts = createMemo(() =>
    serverPageParts({
      owner: page.isOwner(),
      able: page.owner() !== null,
      snapshot: page.snapshot(),
    }),
  );
  const ownerStaff = () =>
    ownerStaffOf(
      serverSnapshotsOf(page.client())?.reader,
      props.server.id,
      page.isOwner(),
    );

  return (
    <Page>
      <ProtectedServerStaffLine ownerStaff={ownerStaff()} />
      <Show when={line() === "loading"}>
        <Note role="status">{serverPageCopy.loading()}</Note>
      </Show>
      <Show when={line() === "not_read"}>
        <Section role="alert">
          <Note>{serverPageCopy.notRead()}</Note>
          <Buttons>
            <Button variant="tonal" onPress={() => page.refresh()}>
              {serverPageCopy.tryAgain()}
            </Button>
          </Buttons>
        </Section>
      </Show>
      <Show when={state()}>
        {(s) => (
          <Section role="status" data-protected-server-state={stateKey()}>
            <Heading>{s().title}</Heading>
            <Note>{s().text}</Note>
            <Show when={backups()}>
              <Note>{backupsLastCopy()}</Note>
            </Show>
          </Section>
        )}
      </Show>

      <Show when={parts().cannotManage}>
        <Note role="note">{serverPageCopy.notManageable()}</Note>
      </Show>
      <Show when={parts().manage}>
        <ServerWork page={page} />
        <Note>{serverPageCopy.serverWord()}</Note>
        <PeopleAndSeats page={page} />
        <YourDevices page={page} />
      </Show>
      <SizeAndStorage page={page} choose={parts().chooseSize} />

      <details class={detailsClass}>
        <summary class={summaryClass}>{serverFactsCopy.title()}</summary>
        <ProtectedServerFacts ownerStaff={ownerStaff()} />
      </details>

      <Show when={parts().remove}>
        <Section data-protected-server-delete>
          <Heading>{deleteCopy.title()}</Heading>
          <Note>{deleteCopy.what()}</Note>
          <Note>{deleteCopy.final()}</Note>
          <Note>{backupsLastCopy()}</Note>
          <Note>{deleteCopy.halfway()}</Note>
          <Buttons>
            <Button
              variant="tonal"
              onPress={() =>
                openModal({ type: "delete_server", server: props.server })
              }
            >
              {stateKey() === "ending"
                ? deleteCopy.again()
                : deleteCopy.button()}
            </Button>
          </Buttons>
        </Section>
      </Show>
    </Page>
  );
}

const Page = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-lg)",
    minWidth: 0,
  },
});

const detailsClass = css({
  padding: "12px",
  borderRadius: "var(--borderRadius-lg)",
  background: "var(--md-sys-color-surface-container-high)",
  color: "var(--md-sys-color-on-surface)",
});

const summaryClass = css({
  fontWeight: 600,
  cursor: "pointer",
  marginBottom: "var(--gap-md)",
});
