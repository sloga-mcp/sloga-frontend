import { Show, createMemo, createSignal } from "solid-js";

import {
  devicesCopy,
  peopleCopy,
  serverFailureCopy,
} from "@revolt/client/protectedServerCopy";
import { ownerConfirmHoldOf } from "@revolt/client/protectedServerNotice";
import {
  ownerConfirmCopy,
  ownerConfirmHoldCopy,
} from "@revolt/client/protectedServerNoticeCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { useModals } from "@revolt/modal";
import { Button } from "@revolt/ui/components/design/Button";

import { Box, Buttons, Failure, NameList, Note, Subheading } from "./parts";
import { type AcceptOffer, acceptOffer } from "./protectedServerDevices";
import type { ServerPage } from "./useServerPage";

/**
 * Channels were approved from another device of the owner that this one does
 * not know yet. Whether it may be accepted now is the logic's to say.
 */
export function AcceptDevice(props: { page: ServerPage }) {
  const page = () => props.page;
  const { openModal } = useModals();
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [answer, setAnswer] = createSignal<string | null>(null);

  const offer = createMemo((): AcceptOffer | null => {
    // It changes with the channels, and ends by time too
    for (const { id } of page().channels()) page().native(id);
    serverSnapshotsOf(page().client())?.reader.now();
    return acceptOffer(
      page().bridge()?.protectedServerOwnerConfirm(page().server().id) ?? null,
    );
  });

  function compare(userId?: string) {
    openModal({
      type: "e2ee_verify",
      peerUserId: userId ?? page().server().ownerId,
      context: "server",
    });
  }

  /** From its button only; the system asks once more. */
  async function accept() {
    const bridge = page().bridge();
    if (busy() || page().busy() || !bridge) return;
    setBusy(true);
    setFailure(null);
    setAnswer(null);
    try {
      const done = await bridge.confirmProtectedServerOwner(page().server().id);
      if (done.kind === "compare_first") {
        setAnswer(ownerConfirmCopy.comparing());
        compare(done.userId);
      } else setAnswer(ownerConfirmCopy.accepted());
    } catch (error) {
      const hold = ownerConfirmHoldOf(error);
      setFailure(
        hold === null ? serverFailureCopy(error) : ownerConfirmHoldCopy(hold),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Show when={offer()}>
        {(o) => (
          <Box role="group" data-protected-server-accept>
            <Subheading>{devicesCopy.acceptTitle()}</Subheading>
            <Note>{devicesCopy.acceptWhy()}</Note>
            <Note>{devicesCopy.acceptCompare()}</Note>
            <Show when={o().unchecked.length > 0}>
              <Note>{devicesCopy.acceptUnchecked()}</Note>
              <NameList
                items={o().unchecked.map((id) => ({
                  name: page().channelName(id),
                }))}
              />
            </Show>
            <Show when={o().hold}>
              {(hold) => (
                <Note role="status">{ownerConfirmHoldCopy(hold())}</Note>
              )}
            </Show>
            <Buttons>
              <Button variant="tonal" onPress={() => compare()}>
                {peopleCopy.compare()}
              </Button>
              <Show when={o().hold === null}>
                <Button
                  variant="filled"
                  isDisabled={busy() || page().busy()}
                  onPress={() => void accept()}
                >
                  {busy() ? ownerConfirmCopy.accepting() : devicesCopy.accept()}
                </Button>
              </Show>
            </Buttons>
          </Box>
        )}
      </Show>
      <Show when={failure()}>
        {(text) => <Failure role="alert">{text()}</Failure>}
      </Show>
      <Show when={answer()}>
        {(text) => <Note role="status">{text()}</Note>}
      </Show>
    </>
  );
}
