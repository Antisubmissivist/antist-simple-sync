const FIRST = 2_000;
const LONGEST = 60_000;

/**
 * For a button that may be pressed as often and as fast as anyone likes. The first press counts at
 * once. While the pressing goes on, the pauses in between double: 2, 4, 8, 16, 32 and then 60
 * seconds, which is what the automatic sync asks for anyway. The last press is never lost: it counts
 * when the pause is over. After a minute without a press everything starts from the beginning.
 */
export class Pace {
  private readonly run: () => void;
  private pause = 0;
  private freeAt = 0;
  private pressedAt = 0;
  private timer = 0;

  constructor(run: () => void) {
    this.run = run;
  }

  /** False if this press has to wait, or joins one that is waiting already. */
  press(): boolean {
    const now = Date.now();
    if (now - this.pressedAt > LONGEST) this.pause = this.freeAt = 0;
    this.pressedAt = now;
    if (this.timer !== 0) return false;
    if (now >= this.freeAt) {
      this.go();
      return true;
    }
    // Never longer than the pause, even if the clock of the device was set back in the meantime.
    this.timer = window.setTimeout(() => this.go(), Math.min(this.freeAt - now, this.pause));
    return false;
  }

  /** The pause after the last sync, in seconds. Zero if the next press counts at once. */
  get seconds(): number {
    return Date.now() < this.freeAt ? this.pause / 1000 : 0;
  }

  /** There is something new to sync, so there is no reason to wait. */
  reset(): void {
    this.pause = this.freeAt = 0;
    if (this.timer !== 0) this.go();
  }

  stop(): void {
    window.clearTimeout(this.timer);
    this.timer = 0;
  }

  private go(): void {
    this.stop();
    this.pause = Math.min(this.pause * 2 || FIRST, LONGEST);
    this.freeAt = Date.now() + this.pause;
    this.run();
  }
}
