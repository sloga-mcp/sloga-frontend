import {
  Accessor,
  batch,
  createEffect,
  For,
  JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";
import { Column, Row } from "../layout";
import {
  type ListBottomCheck,
  measureListBottom,
  measureNewestShown,
} from "./listBottom";

export interface ListView2Update {
  /**
   * Element that we should anchor scroll position to
   */
  scrollAnchorId: string | null;

  /**
   * Callback to apply changes to DOM
   */
  commitToDOM(): void;
}

interface Props {
  /**
   * Handle when the top of the list is reached
   * @returns Update hints and callback
   */
  fetchTop(): Promise<ListView2Update | undefined>;

  /**
   * Handle when the bottom of the list is reached
   * @returns Update hints and callback
   */
  fetchBottom(): Promise<ListView2Update | undefined>;

  /**
   * Render the list itself
   */
  children: JSX.Element;

  /**
   * Whether we've reached the start of the list
   */
  atStart: Accessor<boolean>;

  /**
   * Whether we've reached the end of the list
   */
  atEnd: Accessor<boolean>;

  /**
   * Whether the skeletons should be listening
   */
  permitFetching: Accessor<boolean>;

  /**
   * Told whether the newest row is on screen: scrolled to the bottom (within
   * `LIST_BOTTOM_THRESHOLD_PX`), not covered by something else holding
   * fullscreen, and the list's bottom topmost under a hit-test (no
   * full-screen layer over it). Measured in the document the list lives in,
   * so it holds in a chat window too. Re-measured on scroll, resize,
   * fullscreen and visibility changes, window focus and every
   * `BOTTOM_RECHECK_MS` while shown. Lists that do not pass it are not
   * measured.
   */
  onBottomVisible?: (visible: boolean) => void;

  /**
   * Receives a function that measures now (and reports it through
   * `onBottomVisible`), for a caller about to act on the answer, together
   * with the newest row the list shows at that moment.
   */
  bottomCheckRef?: (check: () => ListBottomCheck) => void;
}

/** How often a shown list measures its bottom without any event, in ms. */
const BOTTOM_RECHECK_MS = 2000;

/**
 * Dynamic list view with ability to move through history
 *
 * This component only provides the scrolling behaviour
 */
export function ListView2(props: Props) {
  let ref: HTMLDivElement | undefined;
  let content: HTMLDivElement | undefined;

  /**
   * Measure whether the newest row is on screen (`measureListBottom`: laid
   * out, scrolled to the bottom, no fullscreen element over it, and its
   * bottom topmost under a hit-test), in the document the list lives in.
   * The scroller is a reversed column; the content's edge against the
   * visible area's edge does not depend on the `scrollTop` sign model.
   * @returns Whether it is visible (false when not mounted)
   */
  function bottomVisibleNow(): boolean {
    if (!ref || !content) return false;
    return measureListBottom({
      scroller: ref,
      content,
      doc: ref.ownerDocument,
    });
  }

  function measureBottom(report: Props["onBottomVisible"]) {
    if (report) report(bottomVisibleNow());
  }

  // Follows the prop: a list reused for another conversation (no remount)
  // starts or stops measuring with it
  createEffect(() => {
    const report = props.onBottomVisible;
    if (!report || !ref || !content) return;
    const doc = ref.ownerDocument;
    const view = doc.defaultView ?? window;
    const measure = () => measureBottom(report);

    // New rows, a load, a resize or the keyboard move the bottom without a
    // scroll event; observe both boxes (the first callback measures too)
    const observer = new view.ResizeObserver(measure);
    observer.observe(ref);
    observer.observe(content);

    // A layer over the list (a call cover, say) changes no geometry: look
    // again when the page comes back and every few seconds while shown
    doc.addEventListener("fullscreenchange", measure);
    doc.addEventListener("visibilitychange", measure);
    view.addEventListener("focus", measure);
    const timer = view.setInterval(() => {
      if (doc.visibilityState === "visible") measure();
    }, BOTTOM_RECHECK_MS);
    measure();

    onCleanup(() => {
      observer.disconnect();
      doc.removeEventListener("fullscreenchange", measure);
      doc.removeEventListener("visibilitychange", measure);
      view.removeEventListener("focus", measure);
      view.clearInterval(timer);
      report(false);
    });
  });

  // A measurement on demand, also reported (for the moment a caller acts)
  function checkBottomNow(): ListBottomCheck {
    const visible = bottomVisibleNow();
    props.onBottomVisible?.(visible);
    return {
      visible,
      newestShown: (idsNewestFirst) =>
        ref && ref.isConnected
          ? measureNewestShown(
              { scroller: ref, doc: ref.ownerDocument },
              idsNewestFirst,
            )
          : undefined,
    };
  }
  onMount(() => {
    props.bottomCheckRef?.(checkBottomNow);
  });

  function consumeDOMUpdate(update?: ListView2Update) {
    if (!update) return;

    // The list may be portalled into a chat window, so look the anchor
    // up in the document it actually lives in.
    const doc = ref?.ownerDocument ?? document;

    const currentRect = update.scrollAnchorId
      ? doc.getElementById(update.scrollAnchorId)?.getBoundingClientRect()
      : null;

    batch(() => {
      update.commitToDOM();
    });

    if (currentRect) {
      queueMicrotask(() => {
        const updatedRect = update.scrollAnchorId
          ? doc.getElementById(update.scrollAnchorId)?.getBoundingClientRect()
          : null;

        if (updatedRect) {
          ref?.scrollTo({
            top: ref.scrollTop + (updatedRect.top - currentRect.top),
          });
        }
      });
    }
  }

  async function loadStart() {
    consumeDOMUpdate(await props.fetchTop());
  }

  async function loadEnd() {
    consumeDOMUpdate(await props.fetchBottom());
  }

  return (
    <div
      ref={ref}
      use:scrollable={{
        direction: "y",
        class: container({
          parent: true,
        }),
      }}
      // Account for https://issues.chromium.org/issues/40829494
      // Chromium based browsers (read: Chrome and Electron) will overscroll on reverse column flexboxes
      // breaking automatic scrolling when adding new messages. This caps the scrolltop at 0 (it's negative.)
      onScroll={(e) => {
        if (e.target.scrollTop > 0) {
          e.target.scrollTop = 0;
        }
        measureBottom(props.onBottomVisible);
      }}
    >
      <div ref={content} class={container()}>
        <div>
          <Show when={!props.atStart()}>
            <Skeleton
              align="end"
              onVisible={loadStart}
              containerRef={ref}
              permitFetching={props.permitFetching}
            />
          </Show>
          {props.children}
          <Show when={!props.atEnd()}>
            <Skeleton
              align="start"
              onVisible={loadEnd}
              containerRef={ref}
              permitFetching={props.permitFetching}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}

function Skeleton(props: {
  onVisible(): void;
  containerRef: HTMLDivElement | undefined;
  permitFetching: Accessor<boolean>;
  align: "start" | "end";
}) {
  let ref: HTMLDivElement | undefined;

  function onEvent([entry]: IntersectionObserverEntry[]) {
    if (entry) {
      if (entry.isIntersecting) {
        props.onVisible();
      }
    }
  }

  createEffect(
    on(
      () => [ref, props.containerRef, props.permitFetching()] as const,
      ([ref, containerRef, permitFetching]) => {
        if (ref && containerRef && permitFetching) {
          // Use the observer from the window that owns the list: a main-realm
          // observer is throttled along with main while it is hidden.
          const view = ref.ownerDocument.defaultView ?? window;
          const observer = new view.IntersectionObserver(onEvent, {
            root: containerRef,
          });

          observer.observe(ref);

          onCleanup(() => observer.disconnect());
        }
      },
    ),
  );

  return (
    <SkeletonBase ref={ref} align={props.align}>
      <For each={new Array(30).fill(0)}>
        {() => (
          <Column gap="none">
            <Row>
              <AvatarFrame>
                <Frame shape="avatar" />
              </AvatarFrame>
              <Column gap="sm">
                <Frame
                  shape="username"
                  style={{
                    width: `${Math.floor(Math.random() * 5 + 5)}em`,
                  }}
                />
                <For each={new Array(Math.ceil(Math.random() * 3)).fill(0)}>
                  {() => (
                    <Frame
                      shape="content"
                      style={{
                        width: `${Math.floor(Math.random() * 10 + 15)}em`,
                      }}
                    />
                  )}
                </For>
              </Column>
            </Row>
          </Column>
        )}
      </For>
    </SkeletonBase>
  );
}

const SkeletonBase = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--message-group-spacing)",

    height: "100rem",
    overflow: "hidden",
    pointerEvents: "none",
  },
  variants: {
    align: {
      start: {
        justifyContent: "start",
      },
      end: {
        justifyContent: "end",
      },
    },
  },
});

const AvatarFrame = styled("div", {
  base: {
    width: "52px",
    alignSelf: "start",

    display: "flex",
    justifyContent: "end",
    paddingInline: "var(--gap-sm)",
  },
});

const Frame = styled("div", {
  base: {
    background:
      "linear-gradient(90deg, var(--md-sys-color-surface-container-highest) 25%, var(--md-sys-color-surface-container-high) 50%, var(--md-sys-color-surface-container-highest) 75%)",
    backgroundSize: "200% 100%",
    backgroundAttachment: "fixed",
    animation: "skeletonShimmer 1.5s infinite",
  },
  variants: {
    shape: {
      avatar: {
        width: "36px",
        height: "36px",
        borderRadius: "var(--borderRadius-full)",
      },
      username: {
        height: "0.8em",
        borderRadius: "var(--borderRadius-sm)",
      },
      content: {
        height: "var(--message-size)",
        marginTop: "var(--gap-sm)",
        borderRadius: "var(--borderRadius-sm)",
      },
    },
  },
});

const container = cva({
  base: {
    display: "flex",
    flexDirection: "column-reverse",
  },
  variants: {
    parent: {
      true: {
        height: "100%",
        flexGrow: 1,
      },
    },
  },
});
