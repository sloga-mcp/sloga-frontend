// Unit spec for listBottom (whether a message list's newest row is on
// screen: scrolled to the bottom, not covered by fullscreen elsewhere). Run
// from packages/client:
//   node --test --conditions=browser components/ui/components/utils/listBottom.test.ts
// Declared test count: 27 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// `LIST_BOTTOM_TS=<path>` loads another copy of the module (known-bad
// controls).
import assert from "node:assert/strict";
import { test } from "node:test";

import type * as Module from "./listBottom.ts";

const {
  HIT_INSET_PX,
  LIST_BOTTOM_THRESHOLD_PX,
  SHOWN_ROW_SCAN,
  bottomHitTest,
  fullscreenCovers,
  listBottomVisible,
  measureListBottom,
  measureNewestShown,
  newestShownRow,
  scrolledToBottom,
} = (await import(
  process.env.LIST_BOTTOM_TS || "./listBottom.ts"
)) as typeof Module;

/** A 600 px tall list whose visible area ends at y = 700. */
function at(contentBottom: number, viewportHeight = 600) {
  return { viewportHeight, viewportBottom: 700, contentBottom };
}

/** A stand-in element: contains itself and the nodes listed. */
function element(...inside: unknown[]) {
  const self = {
    contains: (node: unknown) => node === self || inside.includes(node),
  };
  return self;
}

test("the content's bottom at the visible bottom is the bottom", () => {
  assert.equal(scrolledToBottom(at(700)), true);
});

test("within the threshold still counts, one pixel past it does not", () => {
  assert.equal(LIST_BOTTOM_THRESHOLD_PX, 32);
  assert.equal(scrolledToBottom(at(700 + 32)), true);
  assert.equal(scrolledToBottom(at(700 + 33)), false);
});

test("scrolled up reading history is not the bottom", () => {
  assert.equal(scrolledToBottom(at(700 + 500)), false);
  assert.equal(scrolledToBottom(at(700 + 100_000)), false);
});

test("content ending above the visible bottom (short list, padding) is the bottom", () => {
  assert.equal(scrolledToBottom(at(650)), true);
});

test("a list with no visible area or an unusable measure is never the bottom", () => {
  // display:none or detached: every rect is zero
  assert.equal(
    scrolledToBottom({
      viewportHeight: 0,
      viewportBottom: 0,
      contentBottom: 0,
    }),
    false,
  );
  assert.equal(scrolledToBottom(at(Number.NaN)), false);
  assert.equal(scrolledToBottom(at(700, Number.NaN)), false);
});

test("nothing fullscreen covers nothing", () => {
  const list = {};
  assert.equal(fullscreenCovers(null, list), false);
  assert.equal(fullscreenCovers(undefined, list), false);
});

test("fullscreen on something else covers the list; on the list or around it does not", () => {
  const list = {};
  assert.equal(fullscreenCovers(element(), list), true);
  assert.equal(fullscreenCovers(element(list), list), false);
});

test("visible only when at the bottom and not covered", () => {
  const list = {};
  const base = { ...at(700), list };
  assert.equal(listBottomVisible({ ...base, fullscreenElement: null }), true);
  assert.equal(
    listBottomVisible({ ...base, fullscreenElement: element(list) }),
    true,
  );
});

test("a fullscreen call view over the list hides the bottom", () => {
  const list = {};
  assert.equal(
    listBottomVisible({ ...at(700), list, fullscreenElement: element() }),
    false,
  );
  assert.equal(
    listBottomVisible({ ...at(1200), list, fullscreenElement: null }),
    false,
  );
});

// ---- Hit-test: a layer over the list that is not a modal or fullscreen ----

/** A list element and what lies in it (a row, the list itself). */
function listWith() {
  const row = { name: "row" };
  const list = {
    name: "list",
    contains: (node: unknown) => node === list || node === row,
  };
  return { list, row };
}

/** The visible area of the list: 400 wide from x = 100, bottom at y = 700. */
const AREA = { left: 100, width: 400, bottom: 700, height: 600 };

test("the list's own row topmost at the bottom is visible", () => {
  const { list, row } = listWith();
  assert.equal(
    bottomHitTest({ ...AREA, list, elementFromPoint: () => row }),
    true,
  );
  assert.equal(
    bottomHitTest({ ...AREA, list, elementFromPoint: () => list }),
    true,
  );
});

test("a full-screen layer over the list (the incoming-call cover) hides it", () => {
  const { list } = listWith();
  const cover = { name: "ring cover" };
  assert.equal(
    bottomHitTest({ ...AREA, list, elementFromPoint: () => cover }),
    false,
  );
});

test("a small layer over one probe (a toast) does not hide the list", () => {
  const { list, row } = listWith();
  const toast = { name: "toast" };
  const at = (x: number) => (x === 100 + 400 * 0.5 ? toast : row);
  assert.equal(bottomHitTest({ ...AREA, list, elementFromPoint: at }), true);
});

test("the probes sit just above the bottom edge, across the width", () => {
  const { list } = listWith();
  const asked: [number, number][] = [];
  bottomHitTest({
    ...AREA,
    list,
    elementFromPoint: (x, y) => {
      asked.push([x, y]);
      return null;
    },
  });
  assert.equal(HIT_INSET_PX, 4);
  assert.deepEqual(asked, [
    [200, 696],
    [300, 696],
    [400, 696],
  ]);
});

test("no elementFromPoint, nothing at the point, or a throwing probe is not visible", () => {
  const { list } = listWith();
  assert.equal(
    bottomHitTest({ ...AREA, list, elementFromPoint: undefined }),
    false,
  );
  assert.equal(
    bottomHitTest({ ...AREA, list, elementFromPoint: () => null }),
    false,
  );
  assert.equal(
    bottomHitTest({
      ...AREA,
      list,
      elementFromPoint: () => {
        throw new Error("detached");
      },
    }),
    false,
  );
});

test("a zero-size or unmeasurable area is not visible", () => {
  const { list, row } = listWith();
  const probe = () => row;
  for (const over of [
    { width: 0 },
    { height: 0 },
    { width: Number.NaN },
    { left: Number.NaN },
    { bottom: Number.NaN },
  ]) {
    assert.equal(
      bottomHitTest({ ...AREA, ...over, list, elementFromPoint: probe }),
      false,
      JSON.stringify(over),
    );
  }
});

// ---- The whole measurement, with stubbed elements -------------------------

/**
 * A scroller at (90, 95) with a 10/5 px border, 400 x 600 inside: the
 * visible area spans x 100..500 and ends at y 700. `topmost` answers the
 * document's hit-test; `contentBottom` is where the content ends.
 */
function stage(
  over: {
    contentBottom?: number;
    connected?: boolean;
    clientHeight?: number;
    clientWidth?: number;
    fullscreen?: "none" | "list" | "other";
    topmost?: "row" | "cover";
    noProbe?: boolean;
  } = {},
) {
  const { list, row } = listWith();
  const scroller = {
    ...list,
    isConnected: over.connected ?? true,
    clientTop: 5,
    clientLeft: 10,
    clientHeight: over.clientHeight ?? 600,
    clientWidth: over.clientWidth ?? 400,
    getBoundingClientRect: () => ({ top: 95, left: 90 }),
    contains: list.contains,
  };
  const cover = {
    name: "cover",
    contains: (node: unknown) => node === cover,
  };
  const asked: [number, number][] = [];
  const doc: {
    fullscreenElement: { contains(node: never): boolean } | null;
    elementFromPoint?: (x: number, y: number) => unknown;
  } = {
    fullscreenElement:
      over.fullscreen === "other"
        ? cover
        : over.fullscreen === "list"
          ? { contains: () => true }
          : null,
  };
  if (!over.noProbe) {
    doc.elementFromPoint = function (this: unknown, x: number, y: number) {
      asked.push([x, y]);
      assert.equal(this, doc, "called on the document");
      return over.topmost === "cover" ? cover : row;
    };
  }
  const content = {
    getBoundingClientRect: () => ({ bottom: over.contentBottom ?? 700 }),
  };
  return { el: { scroller, content, doc }, asked };
}

test("measure: at the bottom, uncovered and topmost is visible, probing the client box", () => {
  const { el, asked } = stage();
  assert.equal(measureListBottom(el), true);
  // left 90 + border 10 = 100, width 400; top 95 + 5 + 600 = 700, minus 4
  assert.deepEqual(asked[0], [200, 696]);
});

test("measure: a full-screen layer over a list at its bottom is not visible", () => {
  assert.equal(measureListBottom(stage({ topmost: "cover" }).el), false);
});

test("measure: scrolled up is not visible, and the hit-test is not even asked", () => {
  const { el, asked } = stage({ contentBottom: 1200 });
  assert.equal(measureListBottom(el), false);
  assert.equal(asked.length, 0);
});

test("measure: fullscreen elsewhere is not visible; on the list it is", () => {
  assert.equal(measureListBottom(stage({ fullscreen: "other" }).el), false);
  assert.equal(measureListBottom(stage({ fullscreen: "list" }).el), true);
});

test("measure: a detached or zero-size list is not visible", () => {
  assert.equal(measureListBottom(stage({ connected: false }).el), false);
  assert.equal(measureListBottom(stage({ clientHeight: 0 }).el), false);
  assert.equal(measureListBottom(stage({ clientWidth: 0 }).el), false);
});

test("measure: a document with no elementFromPoint is not visible", () => {
  assert.equal(measureListBottom(stage({ noProbe: true }).el), false);
});

// ---- The newest row shown (the receipt bound) -----------------------------

/** Rows by id: where each one sits (viewport y), or not rendered. */
function rows(placed: Record<string, [number, number] | undefined>) {
  return (id: string) => {
    const at = placed[id];
    return at ? { top: at[0], bottom: at[1] } : undefined;
  };
}

/** The visible area: y 100..700. */
const SHOWN = { visibleTop: 100, visibleBottom: 700 };

test("the newest row that crosses the visible area is named", () => {
  assert.equal(
    newestShownRow({
      ...SHOWN,
      idsNewestFirst: ["n3", "n2", "n1"],
      locate: rows({ n3: [640, 690], n2: [580, 640], n1: [500, 580] }),
    }),
    "n3",
  );
  // A tall row only partly in view still counts
  assert.equal(
    newestShownRow({
      ...SHOWN,
      idsNewestFirst: ["n3"],
      locate: rows({ n3: [650, 1200] }),
    }),
    "n3",
  );
});

test("a newer row not rendered yet (or not in this list) is passed over", () => {
  assert.equal(
    newestShownRow({
      ...SHOWN,
      idsNewestFirst: ["n3", "n2", "n1"],
      locate: rows({ n3: undefined, n2: [600, 690], n1: [500, 600] }),
    }),
    "n2",
  );
});

test("a newer row outside the visible area is not shown", () => {
  assert.equal(
    newestShownRow({
      ...SHOWN,
      idsNewestFirst: ["n3", "n2"],
      locate: rows({ n3: [700, 760], n2: [620, 700] }),
    }),
    "n2",
  );
});

test("nothing shown among the newest few names nothing", () => {
  assert.equal(SHOWN_ROW_SCAN, 8);
  const ids = Array.from({ length: 12 }, (_, i) => `r${12 - i}`);
  // Only the 10th newest is in view: past the scan, so not named
  const placed: Record<string, [number, number]> = { r3: [600, 650] };
  assert.equal(
    newestShownRow({ ...SHOWN, idsNewestFirst: ids, locate: rows(placed) }),
    undefined,
  );
  assert.equal(
    newestShownRow({ ...SHOWN, idsNewestFirst: [], locate: rows({}) }),
    undefined,
  );
});

test("an unusable area or row geometry names nothing", () => {
  const locate = rows({ n1: [600, 650] });
  for (const area of [
    { visibleTop: Number.NaN, visibleBottom: 700 },
    { visibleTop: 100, visibleBottom: Number.NaN },
    { visibleTop: 700, visibleBottom: 700 },
  ]) {
    assert.equal(
      newestShownRow({ ...area, idsNewestFirst: ["n1"], locate }),
      undefined,
      JSON.stringify(area),
    );
  }
  assert.equal(
    newestShownRow({
      ...SHOWN,
      idsNewestFirst: ["n2", "n1"],
      locate: rows({ n2: [Number.NaN, 650], n1: [600, 650] }),
    }),
    "n1",
  );
});

test("measured: rows found by element id, only inside the list, in the client box", () => {
  // Scroller top 95 + border 5: visible y 100..700
  const inList = new Set<unknown>();
  const el = (top: number, bottom: number, inside = true) => {
    const node = { getBoundingClientRect: () => ({ top, bottom }) };
    if (inside) inList.add(node);
    return node;
  };
  const byId: Record<string, ReturnType<typeof el>> = {
    // Sits at 96..99: inside the border box, above the client box
    edge: el(96, 99),
    // In view but rendered somewhere else (another list, a preview)
    elsewhere: el(600, 650, false),
    shown: el(500, 600),
  };
  const scroller = {
    isConnected: true,
    clientTop: 5,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 95, left: 0 }),
    contains: (node: unknown) => inList.has(node),
  };
  const doc = { getElementById: (id: string) => byId[id] ?? null };
  assert.equal(
    measureNewestShown({ scroller, doc }, [
      "missing",
      "elsewhere",
      "edge",
      "shown",
    ]),
    "shown",
  );
  assert.equal(
    measureNewestShown({ scroller: { ...scroller, isConnected: false }, doc }, [
      "shown",
    ]),
    undefined,
  );
});
