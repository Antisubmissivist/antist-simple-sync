// The round arrows that sync when pressed, and show how things stand.
import { addIcon, getIcon, setIcon } from "obsidian";

/** "off" means nothing to tell yet, or something is still to be done. */
export type State = "off" | "ok" | "bad";

/** A sync that is over sooner than this, in milliseconds, is not worth showing. Most are, once a minute. */
const SHORT = 1000;
/** A whole turn in steps. Two halves of the arrows look the same, so half as many pictures are enough. */
const STEPS = 12;
const PICTURES = STEPS / 2;
const PACE = 50;
const OK = "antist-simple-sync-ok";
/** Not the icon "refresh-cw-off" itself: iPhones show that one without the stroke through it. */
const BAD = "antist-simple-sync-bad";
const picture = (step: number) => `antist-simple-sync-${step % PICTURES}`;

/** The pictures for `TabButton`. */
export function addPictures(): void {
  const lines = (icon: string) => getIcon(icon)?.innerHTML ?? "";
  const draw = (name: string, what: string, angle = 0) => addIcon(name, `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" `
    + `stroke-linejoin="round" transform="scale(${100 / 24}) rotate(${angle} 12 12)">${what}</g>`);
  for (let i = 0; i < PICTURES; i++) draw(picture(i), lines("refresh-cw"), (i * 360) / STEPS);
  draw(OK, `${lines("refresh-cw")}<path d="m9 12.5 2 2 3.5-3.5"/>`);
  draw(BAD, lines("refresh-cw-off"));
}

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** In the side bar of a computer, where the status bar tells the rest. */
export class SideButton {
  private readonly el: HTMLElement;

  constructor(el: HTMLElement) {
    this.el = el;
  }

  show(state: State, label: string): void {
    this.el.setAttribute("aria-label", label);
    setIcon(this.el, state === "bad" ? "refresh-cw-off" : "refresh-cw");
  }

  /** One more turn for every press. They add up: the faster the presses, the faster it spins. */
  spin(): void {
    if (still()) return;
    this.el.querySelector("svg")?.animate({ transform: ["rotate(0deg)", "rotate(360deg)"] }, { duration: 900, easing: "ease-out", composite: "add" });
  }
}

/**
 * At the top of a tab on phones. On an iPhone, Obsidian draws it as a button of the system, which gets
 * nothing but the picture: no text, no colour, no animation. So the picture tells all, and turning means
 * to change it quickly.
 */
export class TabButton {
  private rest = "";
  private step = 0;
  private left = 0;
  private busy = false;
  private clock = 0;
  private wait = 0;
  private readonly el: HTMLElement;

  constructor(el: HTMLElement) {
    this.el = el;
  }

  show(state: State, label: string): void {
    this.el.setAttribute("aria-label", label);
    this.el.toggleClass("mod-warning", state === "bad");
    this.rest = { off: picture(0), ok: OK, bad: BAD }[state];
    if (this.clock === 0) setIcon(this.el, this.rest);
  }

  /** One more turn for every press, and faster if several are still to come. */
  spin(): void {
    this.left = Math.min(this.left + STEPS, 4 * STEPS);
    this.turn();
  }

  /** Turns steadily while a longer sync is under way. */
  syncing(on: boolean): void {
    window.clearTimeout(this.wait);
    this.busy = false;
    if (on) this.wait = window.setTimeout(() => {
      this.busy = true;
      this.turn();
    }, SHORT);
  }

  remove(): void {
    this.syncing(false);
    window.clearInterval(this.clock);
    this.el.remove();
  }

  private turn(): void {
    if (this.clock !== 0 || still()) return;
    this.clock = window.setInterval(() => this.next(), PACE);
    this.next();
  }

  private next(): void {
    // Nobody tells the button that its tab was closed.
    if (!this.el.isConnected) {
      this.step = this.left = 0;
      this.busy = false;
    }
    // Ends upright.
    if (this.left === 0 && !this.busy && this.step % PICTURES === 0) {
      window.clearInterval(this.clock);
      this.clock = 0;
      setIcon(this.el, this.rest);
      return;
    }
    const steps = this.left > STEPS ? 2 : 1;
    this.left = Math.max(0, this.left - steps);
    this.step += steps;
    setIcon(this.el, picture(this.step));
  }
}
