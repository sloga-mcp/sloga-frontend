/**
 * Shapes of the message status mark (`MessageStatus.tsx`): the Sloga logo
 * drawn at three stages.
 *
 * - "sent": the center only;
 * - "delivered": the eight balls of the logo, all in the outline gray;
 * - "opened": the eight balls in the logo's colors.
 *
 * The center is the logo's green ball in a plain chat, and a filled lock in
 * the same green in an encrypted chat.
 *
 * Pure data, no Solid and no DOM, so Node can load it in the spec
 * (`messageStatusMark.test.ts`). The component renders exactly what
 * `markShapes` returns, circles first, then paths.
 */

/**
 * Every state the mark can draw
 */
export const MESSAGE_STATUS_STATES = ["sent", "delivered", "opened"] as const;

export type MessageStatusState = (typeof MESSAGE_STATUS_STATES)[number];

/**
 * Same coordinate space as `sloga-website/assets/logo-mark.svg`
 */
export const MARK_VIEWBOX = "0 0 100 100";

/**
 * Rendered size in CSS pixels. 18 px left the lock reading as a dot.
 */
export const MARK_SIZE_PX = 22;

/**
 * The logo's center green, also used for the lock
 */
export const MARK_GREEN = "#27A163";

/**
 * Fill of every ball once delivered and not yet opened
 */
export const MARK_GRAY = "var(--md-sys-color-outline)";

export interface MarkCircle {
  cx: number;
  cy: number;
  r: number;
  fill: string;
}

export interface MarkPath {
  d: string;
  fill: string;
}

export interface MarkShapes {
  circles: readonly MarkCircle[];
  paths: readonly MarkPath[];
}

/**
 * The center ball of a plain chat
 */
export const MARK_CENTER: MarkCircle = Object.freeze({
  cx: 50,
  cy: 50,
  r: 14.5,
  fill: MARK_GREEN,
});

/**
 * The eight balls, clockwise from the top, with the logo's colors.
 *
 * Copied from logo-mark.svg. The logo puts the diagonal balls on the half
 * unit grid (69.5 / 30.5), so they sit 27.58 from the center rather than
 * exactly 27.5; the mark keeps the logo's numbers.
 */
export const MARK_RING: readonly MarkCircle[] = Object.freeze(
  [
    { cx: 50, cy: 22.5, fill: "#3BB8ED" },
    { cx: 69.5, cy: 30.5, fill: "#F5870D" },
    { cx: 77.5, cy: 50, fill: "#CF2A27" },
    { cx: 69.5, cy: 69.5, fill: "#E3CF1B" },
    { cx: 50, cy: 77.5, fill: "#3BB8ED" },
    { cx: 30.5, cy: 69.5, fill: "#F5870D" },
    { cx: 22.5, cy: 50, fill: "#2B2BD8" },
    { cx: 30.5, cy: 30.5, fill: "#C05FC8" },
  ].map((ball) => Object.freeze({ ...ball, r: 10 })),
);

/**
 * The lock, sized to sit where the center ball sits without touching the
 * ring. Solid shapes only: at 22 px one unit is 0.22 px, so the shackle is
 * about 1.1 px thick and its opening about 1.5 px wide.
 */
export const LOCK_GEOMETRY = Object.freeze({
  /** body: a rounded rectangle */
  bodyLeft: 38.5,
  bodyTop: 49,
  bodyWidth: 23,
  bodyHeight: 14,
  bodyRadius: 3,
  /** shackle: an arch centered on x = 50 whose legs run into the body */
  shackleCenterY: 44,
  shackleOuterRadius: 8.5,
  shackleInnerRadius: 3.5,
  shackleLegBottom: 51,
});

function lockPaths(): readonly MarkPath[] {
  const g = LOCK_GEOMETRY;

  const left = g.bodyLeft;
  const right = g.bodyLeft + g.bodyWidth;
  const top = g.bodyTop;
  const bottom = g.bodyTop + g.bodyHeight;
  const r = g.bodyRadius;

  const body =
    `M${left + r} ${top}H${right - r}` +
    `A${r} ${r} 0 0 1 ${right} ${top + r}V${bottom - r}` +
    `A${r} ${r} 0 0 1 ${right - r} ${bottom}H${left + r}` +
    `A${r} ${r} 0 0 1 ${left} ${bottom - r}V${top + r}` +
    `A${r} ${r} 0 0 1 ${left + r} ${top}Z`;

  const y = g.shackleCenterY;
  const ro = g.shackleOuterRadius;
  const ri = g.shackleInnerRadius;
  const leg = g.shackleLegBottom;

  const shackle =
    `M${50 - ro} ${leg}V${y}` +
    `A${ro} ${ro} 0 0 1 ${50 + ro} ${y}V${leg}` +
    `H${50 + ri}V${y}` +
    `A${ri} ${ri} 0 0 0 ${50 - ri} ${y}V${leg}Z`;

  return Object.freeze([
    Object.freeze({ d: shackle, fill: MARK_GREEN }),
    Object.freeze({ d: body, fill: MARK_GREEN }),
  ]);
}

/**
 * The filled lock of an encrypted chat: shackle, then body
 */
export const MARK_LOCK: readonly MarkPath[] = lockPaths();

const GRAY_RING: readonly MarkCircle[] = Object.freeze(
  MARK_RING.map((ball) => Object.freeze({ ...ball, fill: MARK_GRAY })),
);

/**
 * The ring for a state. Throws on a state it does not know, so a new state
 * cannot fall through to a default look.
 */
function ringFor(state: MessageStatusState): readonly MarkCircle[] {
  switch (state) {
    case "sent":
      return [];
    case "delivered":
      return GRAY_RING;
    case "opened":
      return MARK_RING;
    default: {
      const unknown: never = state;
      throw new Error(`unknown message status state: ${String(unknown)}`);
    }
  }
}

/**
 * What the mark draws for a state: the ring (if any), then the center ball
 * (plain) or the lock (encrypted).
 */
export function markShapes(
  state: MessageStatusState,
  encrypted: boolean,
): MarkShapes {
  const ring = ringFor(state);

  return encrypted
    ? { circles: ring, paths: MARK_LOCK }
    : { circles: [...ring, MARK_CENTER], paths: [] };
}
