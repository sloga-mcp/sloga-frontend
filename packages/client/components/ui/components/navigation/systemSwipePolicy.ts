/**
 * What an Android back press means right after the system took a swipe away
 * from the phone slide drawer.
 *
 * Android's gesture navigation treats a swipe from the screen edge as Back.
 * The app sees the start of that swipe like any other: the slide drawer
 * starts following the finger toward the channel list. Once the system
 * decides the swipe is a back gesture it takes the touch (`touchcancel`),
 * and when the finger lifts the shell sends the back press.
 *
 * Before this, that press reached the history rung of the back ladder, so a
 * swipe meant to open the channel list went back one page instead. From a
 * channel the user had just tapped, that is the channel before it: the app
 * landed on the tapped channel and then jumped back to the previous one.
 *
 * Kept free of DOM and Solid so the spec can load it.
 */

/**
 * How long after the system took the swipe its back press still counts as
 * that swipe. The press comes when the finger lifts, and a predictive back
 * swipe can be held for a while before that.
 */
export const SYSTEM_SWIPE_MAX_MS = 5000;

/**
 * Whether a swipe the system took away was heading for the navigation
 * column: the content pane was showing and the finger moved right.
 *
 * @param contentShown The drawer was resting on the content pane
 * @param dx Horizontal travel from the start of the touch, in pixels
 */
export function swipeWasOpeningNav(contentShown: boolean, dx: number) {
  return contentShown && Number.isFinite(dx) && dx > 0;
}

/**
 * Whether a back press at `now` belongs to the swipe the system took at
 * `takenAt`.
 *
 * @param takenAt When the swipe was taken, or `undefined` if none is pending
 * @param now Time of the back press, on the same clock
 */
export function backPressIsTakenSwipe(
  takenAt: number | undefined,
  now: number,
) {
  if (takenAt === undefined) return false;
  const elapsed = now - takenAt;
  return elapsed >= 0 && elapsed <= SYSTEM_SWIPE_MAX_MS;
}
