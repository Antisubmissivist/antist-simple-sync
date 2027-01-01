// Noticing that Cloudflare's free quota is used up, and saying so once.
import { CloudError } from "../core/cloud.ts";

/** "day" ends by itself at midnight UTC, "space" does not. "maybe" is a cloud that fails without telling why. */
export type Limit = "day" | "space" | "maybe";

const DAY = 24 * 3600_000;
/** Clouds made before 1.5.0 do not tell why. A passing fault is over sooner than this, in milliseconds. */
const DOUBT = 3 * 60_000;
/** Cloudflare may still refuse for a while after midnight. Until then that is the old day's trouble, not a new one. */
const GRACE = 3600_000;

/** When Cloudflare counts anew. */
export const nextDay = (now: number) => (Math.floor(now / DAY) + 1) * DAY;

/**
 * Cloudflare's own words are "Exceeded allowed rows written in Durable Objects free tier" and the same
 * with "read" and others, "SQLITE_FULL", and the number 1027 for too many requests. 1101 only means
 * that the program in the cloud could not run, and 1015 that there were too many requests at once.
 */
export function limitOf(e: unknown): Limit | null {
  if (!(e instanceof CloudError)) return null;
  const { status, message } = e;
  if (/SQLITE_FULL|disk is full|exceeded allowed storage/i.test(message)) return "space";
  if (/\b1027\b|exceeded allowed .*free tier/i.test(message) || (status === 429 && !/\b1015\b/.test(message))) return "day";
  return status >= 500 && /\b1101\b/.test(message) ? "maybe" : null;
}

/** What was announced last. Kept on the device, so that a restart does not announce it again. */
export interface Told { limit: Limit; until: number }

export class Limits {
  private readonly load: () => Told | null;
  private readonly save: (told: Told | null) => void;
  private doubtSince: number | null = null;

  constructor(load: () => Told | null, save: (told: Told | null) => void) {
    this.load = load;
    this.save = save;
  }

  /** Null if it is something else, or too early to say. `isNew` if it was not announced yet. */
  hit(e: unknown, now: number): (Told & { isNew: boolean }) | null {
    let limit = limitOf(e);
    if (limit !== "maybe") this.doubtSince = null;
    if (limit === null) return null;
    const last = this.load();
    const told = last !== null && (last.limit === "space" || now < last.until + GRACE) ? last : null;
    if (limit === "maybe") {
      // Having used up the quota, a cloud of the old kind tells it once, and then cannot even start any more.
      if (told?.limit === "day") limit = "day";
      else if (now - (this.doubtSince ??= now) < DOUBT) return null;
    }
    const isNew = told === null || (told.limit === "space") !== (limit === "space");
    const until = isNew ? nextDay(now) : told.until;
    if (isNew || told.limit !== limit) this.save({ limit, until });
    return { limit, until, isNew };
  }

  /**
   * A sync went well. On the day itself that does not mean that the quota is back: as long as there is
   * nothing to write, a cloud may still answer.
   */
  well(now: number): void {
    this.doubtSince = null;
    const told = this.load();
    if (told !== null && (told.limit !== "day" || now >= told.until)) this.save(null);
  }
}
