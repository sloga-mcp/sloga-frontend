/**
 * Run with:
 *
 *     node --conditions=browser --test components/ui/components/features/messaging/elements/messageStatusMark.test.ts
 *
 * Spec for the message status mark: the pure shapes in `./messageStatusMark.ts`
 * and the wiring of `./MessageStatus.tsx`. The component imports Solid, the
 * lingui macro and the styled-system, so Node cannot load it; it has no logic
 * of its own beyond the label, and is checked by scanning its source with
 * comments removed (prose never counts).
 *
 *  M1  the eight balls are the logo's: positions, radius and colors exactly as
 *      in `sloga-website/assets/logo-mark.svg`, clockwise from the top, on
 *      radius 27.5 (the logo's half-unit grid puts the diagonals at 27.58);
 *  M2  the center ball is the logo's: r 14.5 at 50,50, #27A163;
 *  M3  sent = center only, delivered = the same balls in the outline gray,
 *      opened = the logo's colors; an unknown state throws;
 *  M4  encrypted = a filled #27A163 lock in place of the center ball, never
 *      the ball as well; plain = the ball, never the lock;
 *  M5  the lock is legible at 22 px (no part under 1 px) and clears every
 *      ball of the ring;
 *  M6  the component renders exactly what markShapes returns, at 22 px, with
 *      role="img", an accessible name and a <title> of Sent / Delivered /
 *      Opened through lingui;
 *  M7  blank-page traps: no styled(), no barrel import, no literal colors.
 *
 * Known-bad controls: point `MESSAGE_STATUS_MARK_FILE` at a corrupted copy of
 * the helper, or `MESSAGE_STATUS_FILE` at a corrupted copy of the component;
 * the spec must go red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type * as MarkModule from "./messageStatusMark.ts";

const here = dirname(fileURLToPath(import.meta.url));

const markPath = resolve(
  process.env.MESSAGE_STATUS_MARK_FILE || join(here, "messageStatusMark.ts"),
);
const componentPath = resolve(
  process.env.MESSAGE_STATUS_FILE || join(here, "MessageStatus.tsx"),
);

const {
  LOCK_GEOMETRY,
  MARK_CENTER,
  MARK_GRAY,
  MARK_GREEN,
  MARK_LOCK,
  MARK_RING,
  MARK_SIZE_PX,
  MARK_VIEWBOX,
  MESSAGE_STATUS_STATES,
  markShapes,
} = (await import(pathToFileURL(markPath).href)) as typeof MarkModule;

/** Drop block and whole-line comments so prose never counts as code. */
function code(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const COMPONENT = code(readFileSync(componentPath, "utf8"));

function count(re: RegExp): number {
  return (COMPONENT.match(new RegExp(re.source, "g")) ?? []).length;
}

/**
 * The ring of sloga-website/assets/logo-mark.svg, in document order
 * (clockwise from the top), copied by hand.
 */
const LOGO_RING = [
  { cx: 50, cy: 22.5, r: 10, fill: "#3BB8ED" },
  { cx: 69.5, cy: 30.5, r: 10, fill: "#F5870D" },
  { cx: 77.5, cy: 50, r: 10, fill: "#CF2A27" },
  { cx: 69.5, cy: 69.5, r: 10, fill: "#E3CF1B" },
  { cx: 50, cy: 77.5, r: 10, fill: "#3BB8ED" },
  { cx: 30.5, cy: 69.5, r: 10, fill: "#F5870D" },
  { cx: 22.5, cy: 50, r: 10, fill: "#2B2BD8" },
  { cx: 30.5, cy: 30.5, r: 10, fill: "#C05FC8" },
];

const LOGO_CENTER = { cx: 50, cy: 50, r: 14.5, fill: "#27A163" };

const GRAY = "var(--md-sys-color-outline)";

/** Units of the 100-unit view box per CSS pixel at the rendered size */
const PX_PER_UNIT = 22 / 100;

/** Clockwise angle from the top, in degrees, of a point around 50,50 */
function angleOf(cx: number, cy: number): number {
  const deg = (Math.atan2(cx - 50, 50 - cy) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/** Distance from a point to an axis-aligned rectangle (0 inside) */
function toRect(
  px: number,
  py: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const dx = Math.max(x0 - px, 0, px - x1);
  const dy = Math.max(y0 - py, 0, py - y1);
  return Math.hypot(dx, dy);
}

/** Gap between a ball of the ring and the nearest edge of the lock */
function lockClearance(ball: { cx: number; cy: number; r: number }): number {
  const g = LOCK_GEOMETRY;
  const right = g.bodyLeft + g.bodyWidth;
  const bottom = g.bodyTop + g.bodyHeight;
  const body =
    toRect(
      ball.cx,
      ball.cy,
      g.bodyLeft + g.bodyRadius,
      g.bodyTop + g.bodyRadius,
      right - g.bodyRadius,
      bottom - g.bodyRadius,
    ) - g.bodyRadius;
  // shackle: the upper half disc plus the straight legs below its center
  const arch =
    ball.cy <= g.shackleCenterY
      ? Math.hypot(ball.cx - 50, ball.cy - g.shackleCenterY) -
        g.shackleOuterRadius
      : Infinity;
  const legs = toRect(
    ball.cx,
    ball.cy,
    50 - g.shackleOuterRadius,
    g.shackleCenterY,
    50 + g.shackleOuterRadius,
    g.shackleLegBottom,
  );
  return Math.min(body, arch, legs) - ball.r;
}

describe("message status mark (Slice 3 lane F2)", () => {
  it("M1 the eight balls are the logo's, clockwise from the top, on radius 27.5", () => {
    assert.equal(MARK_VIEWBOX, "0 0 100 100");
    assert.deepEqual(
      MARK_RING.map((b) => ({ ...b })),
      LOGO_RING,
      "ring must equal logo-mark.svg (positions, radius, colors, order)",
    );
    MARK_RING.forEach((ball, i) => {
      const angle = angleOf(ball.cx, ball.cy);
      const off = Math.min(
        Math.abs(angle - i * 45),
        360 - Math.abs(angle - i * 45),
      );
      assert.ok(off < 0.5, `ball ${i} at ${angle} degrees, want ${i * 45}`);
      const radius = Math.hypot(ball.cx - 50, ball.cy - 50);
      assert.ok(
        Math.abs(radius - 27.5) <= 0.1,
        `ball ${i} on radius ${radius}, want 27.5`,
      );
    });
  });

  it("M2 the center ball is the logo's: r 14.5 at 50,50, #27A163", () => {
    assert.deepEqual({ ...MARK_CENTER }, LOGO_CENTER);
    assert.equal(MARK_GREEN, "#27A163");
  });

  it("M3 sent = center only, delivered = gray balls, opened = logo colors", () => {
    assert.deepEqual(
      [...MESSAGE_STATUS_STATES],
      ["sent", "delivered", "opened"],
    );
    assert.equal(MARK_GRAY, GRAY);

    for (const encrypted of [false, true]) {
      const center = encrypted ? 0 : 1;

      const sent = markShapes("sent", encrypted);
      assert.equal(sent.circles.length, center, `sent/${encrypted}: no ring`);

      const delivered = markShapes("delivered", encrypted);
      assert.equal(delivered.circles.length, 8 + center);
      assert.deepEqual(
        delivered.circles.slice(0, 8).map((b) => ({ ...b })),
        LOGO_RING.map((b) => ({ ...b, fill: GRAY })),
        `delivered/${encrypted}: the logo's balls, all gray`,
      );

      const opened = markShapes("opened", encrypted);
      assert.equal(opened.circles.length, 8 + center);
      assert.deepEqual(
        opened.circles.slice(0, 8).map((b) => ({ ...b })),
        LOGO_RING,
        `opened/${encrypted}: the logo's balls in color`,
      );
    }

    assert.throws(
      () => markShapes("read" as never, false),
      /unknown message status state/,
    );
  });

  it("M4 encrypted = filled green lock in place of the center ball; plain = the ball", () => {
    for (const state of MESSAGE_STATUS_STATES) {
      const plain = markShapes(state, false);
      assert.deepEqual(
        { ...plain.circles[plain.circles.length - 1] },
        LOGO_CENTER,
        `${state}/plain: the center ball is drawn last`,
      );
      assert.equal(plain.paths.length, 0, `${state}/plain: no lock`);

      const encrypted = markShapes(state, true);
      assert.ok(
        encrypted.circles.every((c) => c.cx !== 50 || c.cy !== 50),
        `${state}/encrypted: no center ball`,
      );
      assert.equal(encrypted.paths, MARK_LOCK, `${state}/encrypted: the lock`);
    }

    assert.equal(MARK_LOCK.length, 2, "shackle and body");
    for (const part of MARK_LOCK) {
      assert.equal(part.fill, "#27A163", "lock filled in the center green");
    }
    // pinned literally so a wrong sweep flag (an arch hanging below its
    // legs) or a body corner drawn the wrong way round is red
    assert.equal(
      MARK_LOCK[0].d,
      "M41.5 51V44A8.5 8.5 0 0 1 58.5 44V51H53.5V44A3.5 3.5 0 0 0 46.5 44V51Z",
    );
    assert.equal(
      MARK_LOCK[1].d,
      "M41.5 49H58.5A3 3 0 0 1 61.5 52V60A3 3 0 0 1 58.5 63H41.5A3 3 0 0 1 38.5 60V52A3 3 0 0 1 41.5 49Z",
    );
  });

  it("M5 the lock is legible at 22 px and clears every ball of the ring", () => {
    const g = LOCK_GEOMETRY;
    assert.equal(MARK_SIZE_PX, 22);

    const thickness =
      (g.shackleOuterRadius - g.shackleInnerRadius) * PX_PER_UNIT;
    assert.ok(thickness >= 1, `shackle ${thickness} px thick, want >= 1`);
    const opening = 2 * g.shackleInnerRadius * PX_PER_UNIT;
    assert.ok(opening >= 1.5, `shackle opening ${opening} px, want >= 1.5`);
    const bodyHeight = g.bodyHeight * PX_PER_UNIT;
    assert.ok(bodyHeight >= 3, `body ${bodyHeight} px tall, want >= 3`);
    assert.ok(
      g.shackleLegBottom > g.bodyTop,
      "the shackle legs run into the body (no seam)",
    );
    assert.equal(
      g.bodyLeft + g.bodyWidth / 2,
      50,
      "the lock is centered on x = 50",
    );

    for (const ball of MARK_RING) {
      const gap = lockClearance(ball);
      assert.ok(
        gap >= 1,
        `lock comes within ${gap} of the ball at ${ball.cx},${ball.cy}`,
      );
    }
  });

  it("M6 the component renders markShapes as given, 22 px, role img, title via lingui", () => {
    assert.match(
      COMPONENT,
      /export function MessageStatus\(props: \{\s*state: "sent" \| "delivered" \| "opened";\s*encrypted: boolean;\s*\}\)/,
      "pinned signature",
    );
    assert.equal(count(/\bmarkShapes\(/), 1, "exactly one markShapes call");
    assert.match(
      COMPONENT,
      /createMemo\(\(\) => markShapes\(props\.state, props\.encrypted\)\)/,
      "state and encrypted go to markShapes unchanged, reactively",
    );

    assert.equal(count(/<svg\b/), 1, "one svg");
    assert.match(COMPONENT, /viewBox=\{MARK_VIEWBOX\}/);
    assert.match(COMPONENT, /width=\{MARK_SIZE_PX\}/);
    assert.match(COMPONENT, /height=\{MARK_SIZE_PX\}/);
    assert.match(COMPONENT, /width: "22px"/);
    assert.match(COMPONENT, /height: "22px"/);
    assert.match(COMPONENT, /role="img"/);
    assert.match(COMPONENT, /aria-label=\{label\(\)\}/);
    assert.match(COMPONENT, /<title>\{label\(\)\}<\/title>/);

    assert.match(
      COMPONENT,
      /import \{ useLingui \} from "@lingui-solid\/solid\/macro";/,
    );
    assert.match(COMPONENT, /const \{ t \} = useLingui\(\);/);
    const WORDS: Record<string, string> = {
      sent: "Sent",
      delivered: "Delivered",
      opened: "Opened",
    };
    assert.deepEqual(Object.keys(WORDS), [...MESSAGE_STATUS_STATES]);
    for (const [state, word] of Object.entries(WORDS)) {
      assert.equal(count(new RegExp(`\\bt\`${word}\``)), 1, `t\`${word}\``);
      assert.match(
        COMPONENT,
        new RegExp(`case "${state}":\\s*return t\`${word}\`;`),
        `${state} reads ${word}`,
      );
    }

    // circles then paths, every attribute from the shape, nothing else drawn
    assert.equal(count(/<circle\b/), 1);
    assert.equal(count(/<path\b/), 1);
    assert.equal(count(/<(?:rect|ellipse|polygon|polyline|line|g|use)\b/), 0);
    assert.match(
      COMPONENT,
      /<For each=\{shapes\(\)\.circles\}>\s*\{\(circle\) => \(\s*<circle\s+cx=\{circle\.cx\}\s+cy=\{circle\.cy\}\s+r=\{circle\.r\}\s+fill=\{circle\.fill\}\s*\/>/,
    );
    assert.match(
      COMPONENT,
      /<For each=\{shapes\(\)\.paths\}>\s*\{\(path\) => <path d=\{path\.d\} fill=\{path\.fill\} \/>\}/,
    );
    assert.ok(
      COMPONENT.indexOf("<circle") < COMPONENT.indexOf("<path"),
      "the ring and center ball are drawn before the lock",
    );
  });

  it("M7 blank-page traps: no styled(), file imports only, no literal colors", () => {
    assert.doesNotMatch(COMPONENT, /\bstyled\(/, "styled() of any kind");
    assert.doesNotMatch(COMPONENT, /use:floating/);
    const imports = [...COMPONENT.matchAll(/from "([^"]+)";/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(imports.sort(), [
      "./messageStatusMark",
      "@lingui-solid/solid/macro",
      "solid-js",
      "styled-system/css",
    ]);
    assert.doesNotMatch(COMPONENT, /#[0-9A-Fa-f]{3,8}\b/, "literal hex color");
    assert.doesNotMatch(COMPONENT, /--md-sys-color/, "literal theme color");
  });
});
