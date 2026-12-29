import {
  Accessor,
  createEffect,
  createRoot,
  createSignal,
  Setter,
} from "solid-js";

import { useDevice } from "@revolt/common";

import { backPressIsTakenSwipe, swipeWasOpeningNav } from "./systemSwipePolicy";

const ANIM_MS = 150,
  VEL_MS = 33, //30Hz velocity update
  VEL_AVG = 5, //Moving avg smoothing
  VEL_TRIG = 0.3, //Override drawer pos if over
  TRIG_X = 10,
  CANCEL_Y = 20;

type TrackTouch = {
  id: number;
  x: number;
  y: number;
  newX?: number;
  newT?: number;
  prevX?: number;
  prevT?: number;
  trig?: boolean;
  vAvg?: Array<number>;
  vOfs?: number;
};

/**
 * Number of gestures currently claimed by something that is not a drawer.
 *
 * A drag-to-reorder is the only claimant today. Its finger travels sideways as
 * well as up and down, so without this the drawer reads the sideways part as an
 * ordinary swipe and slides the whole page out from under the row being moved.
 */
let claims = 0;

/**
 * Take the current gesture away from every drawer until the returned function
 * is called. Safe to release more than once.
 */
export function claimSlideGesture() {
  claims++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    claims--;
  };
}

/**
 * Whether a touch list contains the touch with this identifier.
 */
function hasTouch(list: TouchList, id: number) {
  for (let i = 0; i < list.length; i++)
    if (list[i].identifier === id) return true;
  return false;
}

export enum SlideState {
  HIDDEN = 1,
  SHOWN,
  HIDING,
  SHOWING,
  MOVING,
}

export class SlideDrawer {
  private touch: TrackTouch | null = null;
  private tTmr: NodeJS.Timeout | null = null;
  private vTmr: NodeJS.Timeout | null = null;
  private lShow = true;
  private ofs = 0;
  //When the system last took a swipe toward the navigation column
  private navSwipeTakenAt: number | undefined;

  private dispose!: () => void;
  private eGet!: Accessor<boolean>;
  private eSet!: Setter<boolean>;
  private sGet!: Accessor<SlideState>;
  private sSet!: Setter<SlideState>;

  constructor(
    private drawer: HTMLElement,
    private root: HTMLElement,
    //Which side a phone sees first: the content, or the list beside it
    startShown = true,
  ) {
    this.lShow = startShown;
    this.start = this.start.bind(this);
    this.move = this.move.bind(this);
    this.cancel = this.cancel.bind(this);
    this.resize = this.resize.bind(this);
    root.addEventListener("touchstart", this.start);
    root.addEventListener("touchmove", this.move);
    root.addEventListener("touchend", this.move);
    root.addEventListener("touchcancel", this.cancel);
    addEventListener("resize", this.resize);
    addEventListener("orientationchange", this.resize);

    createRoot((dispose) => {
      this.dispose = dispose;

      //Signals
      const [eg, es] = createSignal(false);
      this.eGet = eg;
      this.eSet = es;
      const [sg, ss] = createSignal(SlideState.HIDDEN);
      this.sGet = sg;
      this.sSet = ss;

      //Auto-enable based on layout
      const dev = useDevice();
      createEffect(() => {
        this.enabled = dev.layout() === "phone";
      });
    });
  }

  private start(e: TouchEvent) {
    //A new touch means any later back press is not the taken swipe's
    this.navSwipeTakenAt = undefined;

    //`touches` lists every finger on the screen now. If the one being tracked
    //is not among them it lifted without an end or cancel reaching us, and
    //holding on to it would refuse every later swipe and `setShown` call
    if (this.touch && !hasTouch(e.touches, this.touch.id)) this.abandonTouch();

    //Cancel if more than one finger
    if (e.touches.length > 1) return this.abandonTouch();
    if (this.touch || !this.eGet() || claims) return;

    //Leave the gesture to any ancestor that actually scrolls horizontally
    //(e.g. the composer action bar) — otherwise the drawer steals the swipe
    //and the un-scrolled touch can land as a click on whatever is under it
    for (
      let el = e.target instanceof Element ? e.target : null;
      el && el !== this.root;
      el = el.parentElement
    ) {
      if (el.scrollWidth > el.clientWidth) {
        const { overflowX } = getComputedStyle(el);
        if (overflowX === "auto" || overflowX === "scroll") return;
      }
    }

    //Track this touch
    const t = e.touches[0];
    this.touch = {
      id: t.identifier,
      x: t.screenX,
      y: t.screenY,
    };
  }

  private move(e: TouchEvent) {
    if (!this.touch) return;

    //Something claimed the gesture mid-touch; hand it over, and put the drawer
    //back where it was if it had already started following the finger
    if (claims) return this.abandonTouch();

    const isEnd = e.type === "touchend";
    let t, tNew;
    for (t of e.changedTouches)
      if (t.identifier === this.touch.id) {
        tNew = t;
        break;
      }
    if (!tNew) return;

    t = this.touch;
    const dy = tNew.screenY - t.y,
      ds = this.drawer.style,
      max = -innerWidth;
    let dx = tNew.screenX - t.x,
      trig = t.trig;

    if (!trig && Math.abs(dy) > CANCEL_Y) {
      this.endTouch();
    } else if (trig || Math.abs(dx) > TRIG_X) {
      //Store new/prev X for vel calc
      const type = trig ? "new" : "prev";
      t[`${type}X`] = dx;
      t[`${type}T`] = performance.now();

      if (!trig) {
        t.trig = trig = true;
        this.tfTimer();
        this.velTimer();
        if (!isEnd) this.sSet(SlideState.MOVING);
        //Hide keyboard
        (document.activeElement as HTMLElement)?.blur();
      }

      dx = Math.max(Math.min(this.ofs + dx, 0), max);
      if (!isEnd) ds.transform = `translateX(${dx}px)`;
      e.preventDefault();
      e.stopPropagation();
    }

    if (isEnd) {
      if (trig) {
        this.addVel();
        //Calc avg vel
        let vel = 0;
        if (t.vAvg) {
          let v;
          for (v of t.vAvg) vel += v;
          vel /= t.vAvg.length;
        }
        //Finalize show/hide state
        let show = dx < max / 2;
        if (vel > VEL_TRIG) show = false;
        else if (vel < -VEL_TRIG) show = true;
        this.tfTimer(true, show);
      }
      this.endTouch();
    }
  }

  /**
   * Re-derive the shown offset after the viewport changes size.
   *
   * `ofs` is the drawer's translate for the shown state, baked from
   * `innerWidth` at the moment it was shown and never recomputed — so after a
   * rotation a portrait offset is being applied to a landscape viewport. Both
   * readers then disagree with reality: `move` clamps the drag against a live
   * `-innerWidth` while starting from the stale `ofs`, and `setShown` paints
   * `translateX(ofs)` as the first frame of its animation. The settled states
   * are safe on their own (`setElState` is in `vw`), which is why this only
   * repairs the cached number and leaves the element alone.
   *
   * `ofs === 0` is hidden or disabled — nothing cached to repair. Mid-gesture
   * is skipped so the drawer is not yanked out from under the finger; the
   * gesture ends in `tfTimer`, which rewrites `ofs` from a live `innerWidth`.
   */
  private resize() {
    if (!this.ofs || this.touch?.trig) return;
    this.ofs = -innerWidth;
  }

  private velTimer() {
    if (this.vTmr) return;
    this.vTmr = setInterval(this.addVel.bind(this), VEL_MS);
  }

  private addVel(skipStale = false) {
    const t = this.touch;
    if (!t || !t.newT) return;

    //Velocity since last update
    const stale = t.prevT === t.newT,
      vel = stale ? 0 : (t.newX! - t.prevX!) / (t.newT! - t.prevT!);

    if (stale && skipStale) return;

    t.prevX = t.newX;
    t.prevT = t.newT;

    if (t.vAvg) {
      //Insert at vOfs
      t.vAvg[t.vOfs!] = vel;
      if (++t.vOfs! === VEL_AVG) t.vOfs = 0;
    } else {
      //Fill with first data
      t.vAvg = [vel];
      t.vOfs = 1;
    }
  }

  /**
   * The system took the tracked touch away: an edge back-swipe, the
   * notification shade, the app going to the background. `touchend` never
   * follows a `touchcancel`, so without this the drawer kept the touch
   * forever: every later swipe was ignored and `setShown` refused, leaving
   * the phone stuck on whichever pane was showing until the app restarted.
   *
   * An edge back-swipe heading for the navigation column is remembered, so
   * the back press it turns into opens the channel list (see
   * `takeSystemSwipe` and `systemSwipePolicy.ts`).
   */
  private cancel(e: TouchEvent) {
    const t = this.touch;
    if (!t) return;
    let tNew;
    for (const c of e.changedTouches)
      if (c.identifier === t.id) {
        tNew = c;
        break;
      }
    if (!tNew) return;

    const opening = swipeWasOpeningNav(this.ofs !== 0, tNew.screenX - t.x);
    this.navSwipeTakenAt = opening ? performance.now() : undefined;
    this.abandonTouch();
  }

  /**
   * Whether the back press arriving now is the system's edge back-swipe that
   * was heading for the navigation column. Answers once per swipe.
   */
  takeSystemSwipe() {
    const takenAt = this.navSwipeTakenAt;
    this.navSwipeTakenAt = undefined;
    return backPressIsTakenSwipe(takenAt, performance.now());
  }

  /**
   * Stop tracking without finishing the gesture, putting the drawer back
   * where it was if it had already started following the finger.
   */
  private abandonTouch() {
    if (this.touch?.trig) this.tfTimer(true, this.ofs !== 0);
    this.endTouch();
  }

  private endTouch() {
    clearInterval(this.vTmr!);
    this.touch = this.vTmr = null;
  }

  private tfTimer(set = false, show = false) {
    //Animate transition
    const ds = this.drawer.style;
    this.setElState(false);
    if (set) {
      this.ofs = show ? -innerWidth : 0;
      ds.transition = `transform ${ANIM_MS}ms ease-out`;
      ds.transform = `translateX(${this.ofs}px)`;
      this.sSet(show ? SlideState.SHOWING : SlideState.HIDING);
    } else {
      ds.transition = ds.transform = "";
    }

    //Finalize after delay
    clearTimeout(this.tTmr!);
    this.tTmr = set
      ? setTimeout(() => {
          ds.transition = ds.transform = "";
          this.setElState(show);
          this.tTmr = null;
          this.sSet(show ? SlideState.SHOWN : SlideState.HIDDEN);
        }, ANIM_MS + 50)
      : null;
  }

  private setElState(show: boolean) {
    const ds = this.drawer.style;
    this.root.style.width = show ? "" : "200vw";
    ds.marginLeft = show ? "" : "100vw";
  }

  delete() {
    this.enabled = false;
    this.root.removeEventListener("touchstart", this.start);
    this.root.removeEventListener("touchmove", this.move);
    this.root.removeEventListener("touchend", this.move);
    this.root.removeEventListener("touchcancel", this.cancel);
    removeEventListener("resize", this.resize);
    removeEventListener("orientationchange", this.resize);
    this.dispose();
  }

  get enabled() {
    return this.eGet();
  }
  set enabled(en: boolean) {
    if (this.eGet() !== en) {
      this.drawer.style.zIndex = en ? "1" : "";
      this.tfTimer();
      this.endTouch();
      if (!en) this.lShow = this.sGet() === SlideState.SHOWN;
      //Restore show/hide state
      const show = en ? this.lShow : false;
      this.setElState(!en || show);
      this.ofs = show ? -innerWidth : 0;
      this.eSet(en);
      this.sSet(show ? SlideState.SHOWN : SlideState.HIDDEN);
    }
  }

  get state() {
    return this.sGet();
  }

  setShown(show: boolean) {
    if (!this.eGet() || this.touch?.trig || this.tTmr) return false;
    if ((this.ofs !== 0) !== show) {
      this.setElState(false);
      this.drawer.style.transform = `translateX(${this.ofs}px)`;
      setTimeout(() => this.tfTimer(true, show), 1);
    }
    return true;
  }
}
