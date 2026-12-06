/**
 * Whether the bottom of a scrolling list is on screen: the user is scrolled
 * to (or within a few pixels of) its newest row, nothing fullscreen
 * elsewhere in the document covers it, and the list's bottom is topmost
 * under a hit-test (no full-screen layer over it). Pure over structural
 * stand-ins; `ListView2` passes the real elements of the list's own
 * document.
 */

/** How close to the bottom still counts as "at the bottom", in CSS px. */
export const LIST_BOTTOM_THRESHOLD_PX = 32;

/** What the list measures. */
export type ListBottomInput = {
  /** Height of the scroller's visible area (`clientHeight`). */
  viewportHeight: number;
  /** The visible area's bottom edge, in viewport coordinates. */
  viewportBottom: number;
  /** The content's bottom edge, in viewport coordinates. */
  contentBottom: number;
  /** `document.fullscreenElement` of the list's document. */
  fullscreenElement: { contains(node: never): boolean } | null | undefined;
  /** The list's scroller. */
  list: unknown;
};

/**
 * Whether the scroller is within `threshold` of the bottom of its content.
 * The content's bottom below the visible area by more than that means the
 * user has scrolled up. A list with no visible area (hidden, detached, not
 * laid out) is never at the bottom, and neither is a measure that is not a
 * number.
 * @param input Measured geometry
 * @param threshold Allowance in CSS px
 * @returns Whether the newest row is in view
 */
export function scrolledToBottom(
  input: Pick<
    ListBottomInput,
    "viewportHeight" | "viewportBottom" | "contentBottom"
  >,
  threshold = LIST_BOTTOM_THRESHOLD_PX,
): boolean {
  if (!(input.viewportHeight > 0)) return false;
  const distance = input.contentBottom - input.viewportBottom;
  return Number.isFinite(distance) && distance <= threshold;
}

/**
 * Whether something else holds fullscreen in the list's document (a call
 * view, a video), covering the list. Fullscreen on the list or on something
 * that contains it covers nothing.
 * @param fullscreenElement The document's fullscreen element
 * @param list The list's scroller
 * @returns Whether the list is covered
 */
export function fullscreenCovers(
  fullscreenElement: ListBottomInput["fullscreenElement"],
  list: unknown,
): boolean {
  return !!fullscreenElement && !fullscreenElement.contains(list as never);
}

/**
 * The newest row is on screen: scrolled to the bottom and not covered by a
 * fullscreen element.
 * @param input Measured geometry and fullscreen state
 * @returns Whether the bottom is visible
 */
export function listBottomVisible(input: ListBottomInput): boolean {
  return (
    scrolledToBottom(input) &&
    !fullscreenCovers(input.fullscreenElement, input.list)
  );
}

/** How far above the visible bottom edge the hit-test probes, in CSS px. */
export const HIT_INSET_PX = 4;

/** Where across the visible width the hit-test probes (fractions). */
export const HIT_POINTS = [0.25, 0.5, 0.75] as const;

/**
 * Whether the list's bottom is actually the topmost thing on screen. Layers
 * that are neither modals nor the Fullscreen API (the incoming-call cover,
 * the Slim call screen, a bottom sheet) sit over the list without changing
 * its geometry; asking the document what is topmost at the bottom of the
 * list's visible area finds them. Probed at {@link HIT_POINTS} across the
 * width, {@link HIT_INSET_PX} above the bottom edge; the list counts as
 * visible when the topmost element at ANY probe is the list or inside it, so
 * a toast or a docked card over one spot does not hide it but anything
 * spanning the width does. No `elementFromPoint`, a zero-size area, a probe
 * that throws, or nothing at a point (off screen) all read as not visible.
 * @param input The list, the document's `elementFromPoint`, and the visible
 *   area in viewport coordinates
 * @returns Whether the list's bottom is topmost
 */
export function bottomHitTest(input: {
  list: { contains(node: never): boolean };
  elementFromPoint: ((x: number, y: number) => unknown) | undefined;
  left: number;
  width: number;
  bottom: number;
  height: number;
}): boolean {
  if (typeof input.elementFromPoint !== "function") return false;
  if (!(input.width > 0) || !(input.height > 0)) return false;
  if (!Number.isFinite(input.left) || !Number.isFinite(input.bottom)) {
    return false;
  }
  const y = input.bottom - Math.min(HIT_INSET_PX, input.height / 2);
  for (const fraction of HIT_POINTS) {
    let hit: unknown;
    try {
      hit = input.elementFromPoint(input.left + input.width * fraction, y);
    } catch {
      return false;
    }
    if (hit && input.list.contains(hit as never)) return true;
  }
  return false;
}

/** The parts of the scroller, its content and its document that are read. */
export type ListBottomElements = {
  scroller: {
    readonly isConnected: boolean;
    readonly clientTop: number;
    readonly clientLeft: number;
    readonly clientHeight: number;
    readonly clientWidth: number;
    getBoundingClientRect(): { top: number; left: number };
    contains(node: never): boolean;
  };
  content: { getBoundingClientRect(): { bottom: number } };
  doc: {
    readonly fullscreenElement: ListBottomInput["fullscreenElement"];
    elementFromPoint?: (x: number, y: number) => unknown;
  };
};

/**
 * Measure whether a list's newest row is on screen: connected and laid out,
 * scrolled to the bottom, not covered by a fullscreen element, and its
 * bottom topmost under the hit-test. `ListView2` calls this with the real
 * elements of the document the list lives in.
 * @param el Scroller, content and document
 * @returns Whether the bottom is visible
 */
export function measureListBottom(el: ListBottomElements): boolean {
  const { scroller, content, doc } = el;
  if (!scroller.isConnected) return false;
  const height = scroller.clientHeight;
  const width = scroller.clientWidth;
  if (!(height > 0) || !(width > 0)) return false;

  const box = scroller.getBoundingClientRect();
  const left = box.left + scroller.clientLeft;
  const bottom = box.top + scroller.clientTop + height;

  if (
    !listBottomVisible({
      viewportHeight: height,
      viewportBottom: bottom,
      contentBottom: content.getBoundingClientRect().bottom,
      fullscreenElement: doc.fullscreenElement,
      list: scroller,
    })
  ) {
    return false;
  }

  const probe = doc.elementFromPoint;
  return bottomHitTest({
    list: scroller,
    elementFromPoint:
      typeof probe === "function" ? (x, y) => probe.call(doc, x, y) : undefined,
    left,
    width,
    bottom,
    height,
  });
}

/** How many of the newest rows are looked at to find the newest one shown. */
export const SHOWN_ROW_SCAN = 8;

/**
 * The newest row the list actually shows: walking the newest rows first,
 * the first whose element is in the list and crosses the visible area. A
 * newer row that is not rendered yet (or not in this list) is passed over;
 * nothing found among the newest {@link SHOWN_ROW_SCAN} names nothing.
 * @param input Row ids, newest first; where each row's element is (only
 *   when it is inside the list); the visible area's top and bottom
 * @returns The row id, or undefined
 */
export function newestShownRow(input: {
  idsNewestFirst: readonly string[];
  locate: (id: string) => { top: number; bottom: number } | undefined;
  visibleTop: number;
  visibleBottom: number;
}): string | undefined {
  const { visibleTop, visibleBottom } = input;
  if (!Number.isFinite(visibleTop) || !Number.isFinite(visibleBottom)) {
    return undefined;
  }
  if (!(visibleBottom > visibleTop)) return undefined;
  for (const id of input.idsNewestFirst.slice(0, SHOWN_ROW_SCAN)) {
    const rect = input.locate(id);
    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) {
      continue;
    }
    if (rect.bottom > visibleTop && rect.top < visibleBottom) return id;
  }
  return undefined;
}

/**
 * {@link newestShownRow} over the list's real elements: a row is found by
 * its element id (rows render with `id={message.id}`) in the list's own
 * document, and counts only when that element is inside the list.
 * @param el Scroller and document
 * @param idsNewestFirst Row ids, newest first
 * @returns The newest row shown, or undefined
 */
export function measureNewestShown(
  el: {
    scroller: Pick<
      ListBottomElements["scroller"],
      "isConnected" | "clientTop" | "clientHeight" | "getBoundingClientRect"
    > & { contains(node: never): boolean };
    doc: {
      getElementById(
        id: string,
      ): { getBoundingClientRect(): { top: number; bottom: number } } | null;
    };
  },
  idsNewestFirst: readonly string[],
): string | undefined {
  const { scroller, doc } = el;
  if (!scroller.isConnected) return undefined;
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return newestShownRow({
    idsNewestFirst,
    locate: (id) => {
      const row = doc.getElementById(id);
      return row && scroller.contains(row as never)
        ? row.getBoundingClientRect()
        : undefined;
    },
    visibleTop: top,
    visibleBottom: top + scroller.clientHeight,
  });
}

/** A fresh measurement handed out by `ListView2` (`bottomCheckRef`). */
export type ListBottomCheck = {
  /** The newest row is on screen (as {@link measureListBottom}). */
  visible: boolean;
  /**
   * The newest row shown, measured in the same call (as
   * {@link measureNewestShown}).
   */
  newestShown(idsNewestFirst: readonly string[]): string | undefined;
};
