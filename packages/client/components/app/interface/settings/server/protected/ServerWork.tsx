import { Show, createEffect, createMemo, on } from "solid-js";

import {
  batchCopy,
  leftOutLines,
  peopleCopy,
} from "@revolt/client/protectedServerCopy";
import { messagesReadable } from "@revolt/client/protectedServerNotice";
import { Button } from "@revolt/ui/components/design/Button";

import {
  Buttons,
  Failure,
  Heading,
  NameList,
  Note,
  Section,
  Subheading,
} from "./parts";
import { mayTakeFocus, workView } from "./protectedServerPeople";
import type { ServerPage } from "./useServerPage";

/** How far the owner's last change is, channel by channel. */
export function ServerWork(props: { page: ServerPage }) {
  const page = () => props.page;
  const view = createMemo(() => workView(page().batch()));

  // The press that started it can be far below: the result comes into view,
  // and so does the focus, whose button may be gone. Not from someone who
  // went on elsewhere meanwhile
  let box: HTMLElement | undefined;
  let startedBy: Element | null = null;
  createEffect(
    on(
      () => page().busy(),
      (busy, before) => {
        const { activeElement, body } = document;
        if (busy) {
          startedBy = activeElement?.closest("button") ?? null;
          return;
        }
        if (before !== true || !box?.isConnected) return;
        if (box.contains(activeElement)) return;
        if (!mayTakeFocus(activeElement, startedBy, body)) return;
        box.scrollIntoView({ block: "start" });
        box.focus({ preventScroll: true });
      },
    ),
  );

  /** Nothing waits any more, and the owner has read what was left out. */
  function hide() {
    const id = page().server().id;
    const owner = page().owner();
    if (owner === null) return;
    owner.dismiss(id);
    // Something of it is on its way after all: it stays
    if (owner.progress(id) === null) {
      page().bridge()?.protectedServerBatches.delete(id);
    }
  }

  return (
    <Show when={view() || page().busy() || page().failure() || page().note()}>
      <Section
        ref={box}
        tabIndex={-1}
        style={{ "scroll-margin-block-start": "64px" }}
        data-protected-server-work
      >
        <Show when={page().busy()}>
          <Note role="status">
            {page().asking() ? batchCopy.asking() : batchCopy.sending()}
          </Note>
        </Show>
        <Show when={page().failure()}>
          {(text) => <Failure role="alert">{text()}</Failure>}
        </Show>
        <Show when={page().note()}>
          {(text) => <Note role="status">{text()}</Note>}
        </Show>
        <Show when={view()}>
          {(v) => (
            <>
              <Heading>
                {batchCopy.title(page().batch()?.kind ?? "seats")}
              </Heading>
              <Note role="status">
                {batchCopy.progress(v().done, v().total)}
              </Note>
              <Show when={v().waiting.length > 0}>
                <Subheading>{batchCopy.waitingTitle()}</Subheading>
                <NameList
                  items={v().waiting.map((id) => ({
                    name: page().channelName(id),
                  }))}
                />
                <Note>{batchCopy.waitingNote()}</Note>
              </Show>
              <Show when={v().declined}>
                {(no) => (
                  <Show
                    when={!no().all}
                    fallback={<Note>{batchCopy.declinedAll()}</Note>}
                  >
                    <Note>{batchCopy.declinedSome()}</Note>
                    <NameList
                      items={no().channelIds.map((id) => ({
                        name: page().channelName(id),
                      }))}
                    />
                  </Show>
                )}
              </Show>
              <Show when={v().notMade}>
                {(none) => (
                  <Show
                    when={!none().all}
                    fallback={
                      // Said with its reason above
                      <Show when={!page().failure()}>
                        <Note>{batchCopy.notMadeAll()}</Note>
                      </Show>
                    }
                  >
                    <Note>{batchCopy.notMadeSome()}</Note>
                    <NameList
                      items={none().channelIds.map((id) => ({
                        name: page().channelName(id),
                      }))}
                    />
                  </Show>
                )}
              </Show>
              <Show when={v().leftOut.length > 0}>
                <Subheading>{batchCopy.leftOutTitle()}</Subheading>
                <NameList
                  items={v().leftOut.flatMap((left) =>
                    leftOutLines(
                      left,
                      page().phoneCantRestore(),
                      messagesReadable(page().snapshot()),
                    ).map((line) => ({
                      name: page().channelName(left.channelId),
                      note: line.note,
                      more: line.userIds.map((id) => ({
                        name: page().named(id),
                        note: peopleCopy.id(id),
                      })),
                    })),
                  )}
                />
              </Show>
              <Buttons>
                <Show when={v().retry}>
                  <Button
                    variant="tonal"
                    isDisabled={page().busy()}
                    onPress={() =>
                      void page().work(
                        (o) => o.resume(page().server().id),
                        false,
                      )
                    }
                  >
                    {batchCopy.tryAgain()}
                  </Button>
                </Show>
                <Show when={v().hide}>
                  <Button
                    variant="text"
                    isDisabled={page().busy()}
                    onPress={hide}
                  >
                    {batchCopy.hide()}
                  </Button>
                </Show>
              </Buttons>
            </>
          )}
        </Show>
      </Section>
    </Show>
  );
}
