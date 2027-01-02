// The sync itself. Knows nothing about Obsidian: it works on the three interfaces it is given.
//
// The rule behind the order of every step: whatever is about to be replaced is safe somewhere else
// first, and `base` only moves forward after the note on this device really has that content. So a
// stop at any point leaves a state from which the next sync carries on.
import { type Cloud, CloudError, Offline } from "./cloud.ts";
import { download, historyLabel, listVault, nextGroup, sealContent } from "./content.ts";
import { hash, KeyChanged, newId, normalPath, portableName, type Vault } from "./crypto.ts";
import { kept } from "./diff.ts";
import type { Lost } from "./merge.ts";
import { isText, resolveFile, sameBytes } from "./resolve.ts";
import type { Change, Entry, Sent, State, Unfinished, Version } from "./state.ts";
import type { Signpost } from "./unite.ts";
import {
  type Bytes, type CommitResult, HISTORY_PAGE, MESSAGE_ITEMS, MESSAGE_SIZE, revOf, type Setup, type WireCommit, type WireHistory,
} from "./wire.ts";

export interface LocalFile { path: string; mtime: number; size: number }
export interface Local {
  list(): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<Uint8Array>;
  /** Only if the note still has the content `expect` (null: only if there is no such file yet). */
  write(path: string, data: Uint8Array, expect: Uint8Array | null, times: { mtime: number; ctime: number }): Promise<boolean>;
  /** With `links`, links to it in other notes change too, as when a person renames a note. */
  rename(from: string, to: string, links?: boolean): Promise<void>;
  /** Only if the note still has the content `expect`. */
  remove(path: string, expect: Uint8Array): Promise<boolean>;
}

export interface Meta { path: string; hash: string; size: number; editedAt: number; ctime: number }
/**
 * Why a version is in the history. `replaced`: a newer sentence or file won. `merged`: one of the two
 * versions a merge was made from. `shrunk`: most of it vanished at once. `outdated`: a file with an
 * older date took its place, as when a backup is put back. `earlier`: how the note was before the
 * latest round of editing; kept for some months only.
 */
export type Reason = "replaced" | "merged" | "deleted" | "shrunk" | "outdated" | "earlier";
export interface HistoryMeta { path: string; hash: string; size: number; editedAt: number; reason: Reason; lost: Lost[] }

export interface OldVersion extends HistoryMeta { n: number; at: number; blob: string; parts: number }

export interface Report {
  sent: number;
  received: number;
  merged: number;
  /** Notes that could not be synced this time, with the reason. Everything else went on. */
  errors: { path: string; message: string }[];
  /** Deletions waiting for a person to confirm. */
  held: { here: Held[]; there: Held[] };
  /** Notes left for the next sync, which should follow soon: typed in right now, or just changed. */
  waiting: string[];
  /** Other devices wrote all the time, so that something is left for the next sync. */
  unfinished: boolean;
}
export interface Held { id: string; path: string }

/** The notes of this vault were put into another one, and go on there. */
export class MovedAway extends Error {
  readonly to: unknown;
  constructor(to: unknown) {
    super("the notes of this vault are in another one now");
    this.to = to;
  }
}

const MAX_PASSES = 6;
const MAX_FILE = 100_000_000;
/** A note gets such a name for a moment while two notes swap theirs. */
const PARKED = /\.moving-[\w-]{22}(?:\.\w+)?$/;
const parkedName = (path: string) => `${path}.moving-${newId()}${/\.\w+$/.exec(path)?.[0] ?? ""}`;
const HOUR = 3600_000;
/** A note that keeps waiting this long is a problem to report, not a matter of moments. */
const PATIENCE = 10 * 60_000;
/** Limits for the replaced pieces listed with a history item; its full text is stored anyway. */
const LOST_ITEMS = 20;
const LOST_LENGTH = 1000;

class Stopped extends Error {}
/** This note has to wait for the next sync. */
class Later extends Error {}

/** From which vault to which one a device is going over, and which note here is which one there, if it is another. */
interface Inherited { from: string; to: string; table: Table }
/** `later` are notes that were changed after the vault was given up, by a device that could not go over then. */
interface Table { pairs: [here: string, there: string][]; later: string[] }
/** `gone`: a note that was remembered at the new place, and must have been deleted before. */
interface Rename { id: string; from: string; to: string; gone: string | undefined }
interface Upload { entry: Entry; file: LocalFile; data: Uint8Array | null; hash: string; deletion: string | undefined }

export class Engine {
  private readonly local: Local;
  private readonly cloud: Cloud;
  private readonly state: State;
  private readonly vault: Vault;
  private readonly setup: Setup;
  private readonly clock: () => number;

  private entries = new Map<string, Entry>();
  private loaded = false;
  private running: Promise<Report> | null = null;
  private stopped = false;
  private lastSeq = 0;
  /** The newest commit seen, to notice when the cloud was put back to an earlier state. */
  private mark: string | null = null;
  /** The last commit of this device that took effect. The cloud must know this one as well. */
  private own: string | null = null;
  private sent: Sent | null = null;
  private settledOnce = false;
  /** Notes that had an error during the first sync: for them the first sync is still to come. */
  private notYet = new Set<string>();
  /** Items in the cloud that could not be opened, by id. */
  private unreadable: Record<string, string> = {};
  private waitingSince: Record<string, number> = {};
  /**
   * Notes a person deleted since their last upload, even if something new has their name by now. Each
   * deletion has its own id, because one may happen while an earlier state is still being sent.
   */
  private deletedHere = new Map<string, string>();
  /** Files left half-written that cannot be repaired right now. Nobody may take them for notes. */
  private broken = new Map<string, string>();
  private brokenIds = new Set<string>();
  /** Content that was not in the cloud when it was asked for. The second time it is an error. */
  private missing = new Set<string>();
  private held = new Set<Entry>();
  /** Rounds of this sync in which the cloud refused something. */
  private refusals = 0;
  private comparedAt = -Infinity;
  /** Goes up with every step. If it stands still for long, something never answered. */
  activity = 0;
  /** The vault that its notes were put into is gone, so this device goes on here. Asked again after a restart. */
  stays = false;
  /** For going over to the other vault. Null until everything that is known here is complete. */
  private table: Table | null = null;
  private confirmed = new Set<string>();

  private report!: Report;
  private again = false;
  private waiting = new Set<string>();
  private uploads: Upload[] = [];
  private uploadSize = 0;

  constructor(local: Local, cloud: Cloud, state: State, vault: Vault, setup: Setup, clock: () => number = Date.now) {
    this.setup = setup;
    this.clock = clock;
    this.local = local;
    this.cloud = cloud;
    this.state = state;
    this.vault = vault;
  }

  /** Never runs twice at once: a second call gets the sync that is already running. */
  sync(): Promise<Report> {
    this.running ??= this.run().catch((e) => {
      this.loaded = false; // what is on disk is the truth, not what was half done in memory
      throw e;
    }).finally(() => {
      this.running = null;
      this.uploads = [];
      this.uploadSize = 0;
    });
    return this.running;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** Stops before the next note. Whatever is left is picked up by the next sync. */
  stop(): void {
    this.stopped = true;
  }

  /** Answers a held deletion, for exactly the notes that were shown: delete everywhere or bring back. */
  async decide(choice: "delete" | "restore", shown: Held[]): Promise<void> {
    await this.running?.catch(() => {});
    if (!this.loaded) await this.load();
    const ids = new Set(shown.map((h) => h.id));
    if (choice === "delete") {
      for (const id of ids) this.confirmed.add(id);
      return;
    }
    const all = await this.deletions(await this.localFiles());
    const here = all.here.filter((e) => ids.has(e.id));
    const there = all.there.filter((e) => ids.has(e.id));
    for (const e of there) Object.assign(e, { localPath: null, remote: e.remote ?? e.base, base: null, stat: null });
    for (const e of here) Object.assign(e, { base: e.remote, remote: null, stat: null });
    await this.state.save({ put: [...here, ...there], texts: there.map((e) => [e.id, null]) });
  }

  /** Old versions, newest first. Pass `next` to get the following page. */
  async history(before = Number.MAX_SAFE_INTEGER): Promise<{ items: OldVersion[]; next: number | null }> {
    const { header } = await this.cloud.call("historyList", { before });
    const rows = await Promise.all(header.rows.map(async ({ id, meta, ...row }) => {
      const about = await this.vault.openJson<HistoryMeta>(`history:${id}`, meta).catch(() => null);
      return about === null ? [] : [{ ...about, ...row }]; // one damaged item must not hide the others
    }));
    return { items: rows.flat(), next: header.rows.length === HISTORY_PAGE ? header.rows.at(-1)!.n : null };
  }

  async oldContent(old: OldVersion): Promise<Uint8Array> {
    const content = (await this.download([old])).get(old.blob);
    if (content === undefined) throw new Error("this version is no longer in the cloud");
    if (content === null) throw new Error("this version is damaged");
    return content;
  }

  /**
   * Puts an old version back. What it replaces goes into the history first. With `onlyIfGone`, a note
   * that is there again, and maybe edited since, is left alone.
   */
  async restore(old: OldVersion, onlyIfGone = false): Promise<void> {
    await this.running?.catch(() => {});
    const content = await this.oldContent(old);
    const file = await this.local.stat(old.path);
    if (file !== null && onlyIfGone) return;
    const current = file === null ? null : await this.local.read(old.path);
    if (current !== null && sameBytes(current, content)) return;
    if (current !== null) await this.keep(old.path, current, this.editedAt(file!), "replaced");
    const now = this.clock();
    if (!(await this.write(old.path, content, current, { mtime: now }))) throw new Error("the note is being edited right now");
    await this.state.save({ finish: old.path });
  }

  /**
   * The notes that were deleted together most recently: within ten minutes, by one hand or one
   * mistake. Only those whose place is empty now.
   */
  async lastDeleted(): Promise<OldVersion[]> {
    const batch = new Map<string, OldVersion>();
    let newest: number | null = null;
    for (let next: number | null | undefined; next !== null;) {
      const page = await this.history(next);
      for (const old of page.items) {
        if (old.reason !== "deleted") continue;
        newest ??= old.at;
        if (newest - old.at > 10 * 60_000) return [...batch.values()];
        if (!batch.has(old.path) && (await this.local.stat(old.path)) === null) batch.set(old.path, old);
      }
      next = page.next;
    }
    return [...batch.values()];
  }

  /**
   * After `MovedAway`: this device goes over to the vault with this id. What it knows about its notes stays
   * true there, because that vault has everything this one had: see `comeOver`.
   */
  async bequeath(to: string): Promise<void> {
    await this.state.save({ values: { inherit: this.table === null ? null : { from: await this.state.value<string>("vaultId"), to, table: this.table } } });
  }

  // -------------------------------------------------------------- one sync

  private async run(): Promise<Report> {
    this.report = { sent: 0, received: 0, merged: 0, errors: [], held: { here: [], there: [] }, waiting: [], unfinished: false };
    this.stopped = false;
    let retried = false;
    this.refusals = 0;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      // Every round starts from what is really stored, and with every half-written note repaired.
      if (pass > 0) this.loaded = false;
      this.uploads = [];
      this.uploadSize = 0;
      await this.recover();
      this.again = false;
      this.waiting.clear();
      this.report.errors = [];
      this.report.held = { here: [], there: [] };
      await this.pull();
      const refused = this.refusals;
      await this.pass();
      if (this.refusals > refused) this.refusals = refused + 1; // counts rounds, not notes
      // A single note's error is often gone a moment later: look twice before reporting it.
      if (!this.again && (this.report.errors.length === 0 || retried)) break;
      if (!this.again) retried = true;
    }
    this.report.waiting = [...this.waiting];
    this.report.unfinished = this.again;
    const before = JSON.stringify(this.waitingSince);
    this.waitingSince = Object.fromEntries(this.report.waiting.map((path) => [path, this.waitingSince[path] ?? this.clock()]));
    if (JSON.stringify(this.waitingSince) !== before) await this.state.save({ values: { waitingSince: this.waitingSince } });
    for (const [path, since] of Object.entries(this.waitingSince)) {
      if (this.clock() - since > PATIENCE) this.report.errors.push({ path, message: "could not be synced for a while" });
    }
    if (!this.again && !this.settledOnce) {
      const notYet = this.report.errors.map((e) => normalPath(e.path));
      await this.state.save({ values: { settledOnce: true, notYet } });
      this.settledOnce = true;
      this.notYet = new Set(notYet);
    }
    if (this.report.errors.length > 0) this.loaded = false;
    return this.report;
  }

  private async load(): Promise<void> {
    this.entries = new Map((await this.state.entries()).map((e) => [e.id, e]));
    this.lastSeq = (await this.state.value<number>("seq")) ?? 0;
    this.mark = (await this.state.value<string>("mark")) ?? null;
    this.own = (await this.state.value<string>("own")) ?? null;
    this.sent = (await this.state.value<Sent>("sent")) ?? null;
    this.waitingSince = (await this.state.value<Record<string, number>>("waitingSince")) ?? {};
    for (const [id, deletion] of (await this.state.value<[string, string][]>("deletedHere")) ?? []) {
      if (!this.deletedHere.has(id)) this.deletedHere.set(id, deletion);
    }
    this.settledOnce = (await this.state.value<boolean>("settledOnce")) ?? false;
    this.notYet = new Set(await this.state.value<string[]>("notYet"));
    this.unreadable = (await this.state.value<Record<string, string>>("unreadable")) ?? {};
    if (!this.renamesLoaded) this.renames = [...((await this.state.value<Rename[]>("renames")) ?? []), ...this.renames];
    this.renamesLoaded = true;
    this.loaded = true;
  }

  /**
   * Finishes notes whose writing was cut off, for example by the app being killed. Needs no network
   * and should run as soon as the app starts, before anyone edits half a note.
   */
  recover(): Promise<void> {
    return this.repairs = this.repairs.catch(() => {}).then(async () => {
      if (!this.loaded) await this.load();
      this.broken.clear();
      this.brokenIds.clear();
      for (const u of await this.state.unfinished()) {
        try {
          await this.repair(u);
        } catch (e) {
          if ((e as Error).name === "Crash") throw e;
          if (u.then !== undefined) this.brokenIds.add(u.then.entry.id);
          await this.rememberDamage(u).catch(() => {}); // the disk may be too full even for that
          this.broken.set(normalPath(u.path), `half-written and cannot be repaired yet: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  }

  private async repair(u: Unfinished): Promise<void> {
    const state = await this.mend(u);
    const current = u.then && this.entries.get(u.then.entry.id);
    if (state === "whole" && u.then !== undefined && current !== undefined && (current.base?.rev ?? null) === u.then.was) {
      // The cloud may have had something newer to say since this write began. That must not be forgotten.
      const newer = current.remote !== null && current.remote.rev !== u.then.entry.base!.rev ? current.remote : null;
      const entry: Entry = { ...current, ...u.then.entry, remote: newer };
      await this.state.save({ finish: u.path, put: [entry], texts: [[entry.id, u.then.text]] });
      this.entries.set(entry.id, entry);
    } else if (state !== "edited") await this.state.save({ finish: u.path });
    // Otherwise someone already edited what was left: `keepUnfinished` saves the full version.
  }

  private async rememberDamage(u: Unfinished): Promise<void> {
    const now = u.torn === undefined ? await this.readIfThere(u.path) : null;
    if (now !== null && sameBytes(now, u.content.subarray(0, now.length))) await this.state.save({ begin: { ...u, torn: now } });
  }

  /** Completes a note that was cut off, and says what is there now. */
  private async mend(u: Unfinished): Promise<"untouched" | "whole" | "edited"> {
    const now = await this.readIfThere(u.path);
    // Never created: it will simply be fetched again. Otherwise it was moved or deleted since.
    if (now === null) return u.before === null ? "untouched" : "edited";
    const h = await hash(now);
    if (h === u.before) return "untouched";
    if (h === u.after) return "whole";
    const cutOff = now.length < u.content.length && sameBytes(now, u.content.subarray(0, now.length));
    let whole = u.content;
    if (!cutOff) {
      if (u.torn === undefined || !isText(u.path)) return "edited";
      // Someone went on writing in the damaged note: what they wrote goes into the full text.
      const result = resolveFile({ path: u.path, base: u.torn, older: u.content, newer: now });
      if (result.toHistory.length > 0) return "edited";
      whole = result.content!;
    }
    const t = this.clock();
    return (await this.local.write(u.path, whole, now, { mtime: t, ctime: t })) ? "whole" : "edited";
  }
  private repairs: Promise<void> = Promise.resolve();

  private async readIfThere(path: string): Promise<Uint8Array | null> {
    if ((await this.local.stat(path)) === null) return null;
    try {
      return await this.local.read(path);
    } catch (e) {
      if ((await this.local.stat(path)) === null) return null; // deleted at this very moment
      throw e;
    }
  }

  private async keepUnfinished(): Promise<void> {
    for (const u of await this.state.unfinished()) {
      if (this.broken.has(normalPath(u.path))) continue; // still to be repaired
      await this.keep(u.path, u.content, this.clock() + this.cloud.offset, "merged");
      await this.state.save({ finish: u.path });
    }
  }

  /** Fetches the list of changes since last time. Nothing is applied yet. */
  private async pull(): Promise<void> {
    const { header: hello } = await this.cloud.call("hello", { marks: [this.mark, this.own].filter((id) => id !== null) });
    // An emptied cloud gets the same key again, so that the password keeps opening everything.
    const setup = hello.setup ?? (await this.cloud.call("setup", { setup: this.setup })).header.setup;
    if (setup.wrappedKey !== this.setup.wrappedKey) throw new KeyChanged("the cloud was set up anew");
    let known = await this.state.value<string>("vaultId");
    let isKnown = hello.known;
    const inherit = await this.state.value<Inherited | null>("inherit");
    if (inherit && known !== undefined && inherit.from === known && inherit.to === hello.vaultId) {
      await this.comeOver(inherit);
      [known, isKnown] = [hello.vaultId, true]; // maybe only to go on from here, if this one was given up as well
    }
    const moved = hello.moved && !this.stays ? await this.vault.openJson<Signpost>("moved", hello.moved).catch(() => null) : null;
    if (moved !== null) {
      // Nothing can be changed here any more, but what was must be known before this device leaves.
      if (known === hello.vaultId && isKnown) {
        await this.askAboutSent();
        await this.applyRenames();
        if (hello.seq > this.lastSeq) await this.fetchChanges(this.lastSeq);
        const map = (await this.download([moved.map])).get(moved.map.blob);
        const pairs = map ? (JSON.parse(new TextDecoder().decode(map)) as Table["pairs"]) : [];
        this.table = { pairs, later: hello.seq > moved.seq ? [...(await listVault(this.cloud, this.vault, () => this.checkStopped(), moved.seq)).all.keys()] : [] };
      }
      throw new MovedAway(moved.to);
    }
    if (known !== hello.vaultId || !isKnown) {
      // Another cloud, or one put back to an earlier state. Notes missing there must not count as
      // deleted, and nothing known about its versions holds any more: start over.
      await this.state.save({ reset: true, values: { vaultId: hello.vaultId } });
      this.entries.clear();
      await this.load();
    }
    await this.askAboutSent();
    await this.keepUnfinished();
    // Refused again although everything new was fetched: what is remembered here must be wrong
    // somewhere. Comparing with the whole list puts it right.
    if (this.refusals >= 2 && this.clock() - this.comparedAt > HOUR) {
      this.comparedAt = this.clock(); // not more often: the whole list is long
      await this.fetchChanges(0);
    }
    else if (hello.seq > this.lastSeq) await this.fetchChanges(this.lastSeq);
    for (const [path, message] of this.broken) this.report.errors.push({ path, message });
    for (const id of Object.keys(this.unreadable)) {
      this.report.errors.push({ path: this.entries.get(id)?.base?.path ?? "?", message: "the cloud has a version that cannot be opened" });
    }
  }

  private async askAboutSent(): Promise<void> {
    if (this.sent === null) return;
    const { results } = (await this.cloud.call("outcome", { id: this.sent.id })).header;
    if (results !== null) await this.accept(this.sent, results);
    else await this.forgetSent();
  }

  /**
   * From the vault this device was in to the one that its notes were put into. For every note, the version
   * both sides last agreed on comes along. So edits made here since then are still merged like any others,
   * and a note that was renamed or deleted meanwhile is not taken for a new one.
   */
  private async comeOver({ to: vaultId, table }: Inherited): Promise<void> {
    const { all, unreadable, seq, mark } = await listVault(this.cloud, this.vault, () => this.checkStopped());
    const places = new Map([...all].flatMap(([id, v]) => (v.deleted ? [] : [[normalPath(v.path), id] as const])));
    const mine = [...this.entries.values()].filter((e) => e.base !== null && !e.base.deleted);
    const last = (e: Entry) => e.remote ?? e.base!;

    const partner = new Map<Entry, string>();
    const taken = new Set<string>();
    const pair = (e: Entry, id: string | undefined) => {
      if (id === undefined || taken.has(id)) return;
      partner.set(e, id);
      taken.add(id);
    };
    const known = new Map(table.pairs);
    const later = new Set(table.later);
    for (const e of mine) {
      const id = known.get(e.id) ?? e.id;
      if (all.has(id)) pair(e, id);
    }
    // One that was deleted in the old vault, while the other one had its own.
    for (const e of mine) if (!partner.has(e)) pair(e, places.get(normalPath(e.base!.path)));

    const put: Entry[] = [];
    const ids = new Map<string, string>();
    const forgotten = new Set<string>();
    for (const e of mine) {
      const id = partner.get(e) ?? e.id;
      // Deleted in the old vault before its notes were put together, and not in the other one either.
      const isGone = !partner.has(e) && last(e).deleted;
      if (!partner.has(e) && !isGone) continue; // what is here is new there
      const there: Version = isGone ? { ...last(e), rev: "" } : all.get(id)!;
      const { keptRev: _, ...kept } = e;
      ids.set(e.id, id);
      if (later.has(e.id)) {
        // The other vault never saw this version, so there is none that both had: the later one will stay, and
        // the other one goes into the history there.
        forgotten.add(id);
        this.notYet.add(normalPath(there.path));
        put.push({ ...kept, id, base: null, remote: there, stat: null });
        continue;
      }
      const isSame = !there.deleted && there.hash === e.base!.hash;
      // Under another name there, because it had one when the vaults were put together. If it was deleted here,
      // that is no reason to bring it back.
      const isGoneHere = isSame && !samePath(there.path, e.base!.path) && (e.localPath === null || (await this.local.stat(e.localPath)) === null);
      const isAgreed = isGoneHere || (isSame && e.localPath !== null && samePath(there.path, e.base!.path));
      put.push(isAgreed ? { ...kept, id, base: there, remote: null } : { ...kept, id, remote: there });
    }
    for (const [id, v] of all) if (!v.deleted && !taken.has(id)) put.push({ id, localPath: null, base: null, remote: v, stat: null });

    // The texts first and a few at a time, because all together may not fit into a phone's memory. Until
    // the one step below, nothing looks at them.
    const moving = [...ids].filter(([from, to]) => from !== to || forgotten.has(to));
    for (let i = 0; i < moving.length; i += 50) {
      this.checkStopped();
      const texts = await Promise.all(moving.slice(i, i + 50).map(async ([from, to]) => [to, forgotten.has(to) ? null : await this.state.text(from)] as [string, Uint8Array | null]));
      await this.state.save({ texts });
    }
    const before = [...this.entries.keys()];
    const values = { vaultId, seq, mark, unreadable, settledOnce: this.settledOnce, notYet: [...this.notYet] };
    await this.state.save({ reset: "notes", put, values: { ...values, deletedHere: this.renumbered(ids).deletedHere, renames: this.renumbered(ids).renames } });
    // In one go, because a person may be renaming or deleting notes at this very moment.
    this.entries = new Map(put.map((e) => [e.id, e]));
    const noted = this.renumbered(ids);
    this.renames = noted.renames;
    this.deletedHere = new Map(noted.deletedHere);
    [this.lastSeq, this.mark, this.own, this.sent, this.unreadable, this.waitingSince] = [seq, mark, null, null, unreadable, {}];
    await this.state.save({ drop: before.filter((id) => !this.entries.has(id)), values: { deletedHere: [...this.deletedHere] } });
    await this.saveRenames();
  }

  /** What a person did that is not worked in yet, with the ids that the notes have in the other vault. */
  private renumbered(ids: Map<string, string>): { renames: Rename[]; deletedHere: [string, string][] } {
    return {
      renames: this.renames.map((r) => ({ ...r, id: ids.get(r.id) ?? r.id, gone: r.gone && (ids.get(r.gone) ?? r.gone) })),
      deletedHere: [...this.deletedHere].map(([id, deletion]) => [ids.get(id) ?? id, deletion]),
    };
  }

  private async fetchChanges(since: number): Promise<void> {
    for (let more = true; more;) {
      this.activity++;
      const { header } = await this.cloud.call("changes", { since });
      const put: Entry[] = [];
      for (const w of header.entries) {
        const e = this.entries.get(w.id);
        delete this.unreadable[w.id];
        if (e === undefined ? w.deleted : w.rev === (e.remote ?? e.base)?.rev) continue;
        const meta = await this.vault.openJson<Meta>(`meta:${w.id}`, w.meta).catch(() => null);
        if (meta === null) {
          this.unreadable[w.id] = w.rev;
          continue;
        }
        const remote: Version = { ...meta, rev: w.rev, blob: w.blob, parts: w.parts, deleted: w.deleted };
        put.push(e === undefined ? { id: w.id, localPath: null, base: null, remote, stat: null } : { ...e, remote });
      }
      more = header.more;
      since = header.entries.at(-1)?.seq ?? header.seq;
      // The position moves on only after the last page, together with the mark that belongs to it.
      const values = more ? {} : { seq: header.seq, mark: header.mark };
      await this.state.save({ put, values: { ...values, unreadable: this.unreadable } });
      for (const e of put) this.entries.set(e.id, e);
      if (!more) [this.lastSeq, this.mark] = [header.seq, header.mark];
    }
  }

  private async localFiles(): Promise<Map<string, LocalFile>> {
    await this.applyRenames();
    const paths = new Set([...this.entries.values()].map((e) => e.localPath));
    const files = new Map<string, LocalFile>();
    for (const file of await this.local.list()) {
      const key = normalPath(file.path);
      const other = files.get(key);
      // Only possible where upper and lower case make different files. The known one keeps its place.
      const loser = other === undefined ? null : paths.has(file.path) ? other : file;
      if (loser !== null) this.report?.errors.push({ path: loser.path, message: "another note has the same name except for upper and lower case" });
      if (loser !== file) files.set(key, file);
    }
    return files;
  }

  /** Brings what is remembered about places in line with the files that are really there. */
  private async locate(files: Map<string, LocalFile>): Promise<void> {
    const put = new Set<Entry>();
    for (const e of this.entries.values()) {
      if (e.movingTo !== undefined) {
        const [there, here] = [files.get(normalPath(e.movingTo)), this.fileOf(e, files)];
        // Files at both places: someone made a new note at one of them after the app died.
        const claimed = [...this.entries.values()].some((x) => x !== e && x.localPath === e.movingTo);
        const moved = !claimed && there?.path === e.movingTo && (here === undefined || here === there || there.mtime === e.movingTime);
        if (moved) e.localPath = e.movingTo;
        delete e.movingTo;
        delete e.movingTime;
        put.add(e);
      }
      const file = this.fileOf(e, files);
      if (e.localPath === (file?.path ?? null)) continue;
      // A note that is gone must not hold on to its old name: another note may live there soon.
      e.localPath = file?.path ?? null;
      put.add(e);
    }

    const owners = new Map<string, Entry>();
    for (const e of this.entries.values()) if (e.localPath !== null) owners.set(normalPath(e.localPath), e);
    const place = (e: Entry, path: string | null) => {
      e.localPath = path;
      if (path !== null) owners.set(normalPath(path), e);
      put.add(e);
    };
    const homeless = new Set([...this.entries.values()].filter((e) => e.localPath === null && e.base !== null && !e.base.deleted));
    if (homeless.size > 0) await this.findRenames(homeless, files, owners, place);
    for (const e of homeless) {
      // Deleted and written anew under the same name: still the same note.
      const key = normalPath(e.base!.path);
      const file = files.get(key);
      if (file === undefined || owners.has(key)) continue;
      if (e.remote !== null && !e.remote.deleted && normalPath(e.remote.path) !== key) continue;
      place(e, file.path);
    }
    if (put.size > 0) await this.state.save({ put: [...put] });

    for (const [key, file] of files) {
      if (!PARKED.test(file.path) || owners.has(key)) continue;
      // Its owner was forgotten, for example because this device's memory was cleared.
      const original = file.path.replace(PARKED, "");
      files.delete(key);
      await this.guard(original, async () => {
        await this.local.rename(file.path, files.has(normalPath(original)) ? this.freeName(original, files) : original);
        this.postpone();
      });
    }
  }

  private fileOf(e: Entry, files: Map<string, LocalFile>): LocalFile | undefined {
    return e.localPath === null ? undefined : files.get(normalPath(e.localPath));
  }

  private async pass(): Promise<void> {
    const files = await this.localFiles();
    await this.locate(files);

    await this.handOver(files);
    this.held = await this.hold(files);
    const needContent: Entry[] = [];
    let waiting = [...this.entries.values()].filter((e) => !this.held.has(e) && !this.isBroken(e) && this.hasWork(e, files));
    // Deletions first: they free names that other notes may be waiting for.
    waiting.sort((a, b) => rank(a, files) - rank(b, files));
    while (waiting.length > 0) {
      const blocked: Entry[] = [];
      for (const e of waiting) {
        this.checkStopped();
        await this.guard(e.remote?.path ?? e.localPath ?? "", async () => {
          if (!(await this.makeRoom(e, files))) blocked.push(e);
          else if (await this.settle(e, files)) needContent.push(e);
        });
      }
      const stuck = blocked.length === waiting.length;
      waiting = blocked;
      if (stuck) {
        // Notes that swapped names wait for each other in a circle: park one of them.
        const { path } = blocked[0]!.remote!;
        waiting = [];
        await this.guard(path, async () => {
          await this.park(path, files);
          waiting = blocked;
        });
      }
      if (needContent.length > 0) await this.fetchAndSettle(needContent.splice(0), files);
    }

    const owned = new Set([...this.entries.values()].flatMap((e) => (e.localPath === null ? [] : [normalPath(e.localPath)])));
    for (const [key, file] of [...files]) {
      if (owned.has(key) || this.broken.has(key)) continue;
      this.checkStopped();
      await this.guard(file.path, () =>
        this.send({ id: newId(), localPath: file.path, base: null, remote: null, stat: null }, file, files));
    }
    await this.flush();
  }

  private isBroken(e: Entry): boolean {
    return this.brokenIds.has(e.id) || [e.localPath, e.remote?.path].some((path) => typeof path === "string" && this.broken.has(normalPath(path)));
  }

  /**
   * A note was deleted elsewhere, and a new one with the same name is already there, as when a folder
   * is deleted and copied in again. The file here simply continues as the new note.
   */
  private async handOver(files: Map<string, LocalFile>): Promise<void> {
    const arrivals = new Map([...this.entries.values()]
      .filter((e) => e.localPath === null && e.base === null && e.remote !== null && !e.remote.deleted)
      .map((e) => [normalPath(e.remote!.path), e]));
    if (arrivals.size === 0) return;
    for (const old of [...this.entries.values()]) {
      if (!old.remote?.deleted || this.fileOf(old, files) === undefined) continue;
      const next = arrivals.get(normalPath(old.localPath!));
      // Only at its own old place. A note that was renamed to this name here is a different one.
      if (next === undefined || old.base === null || normalPath(old.base.path) !== normalPath(old.localPath!)) continue;
      if (old.base !== null && !old.base.deleted) next.base = old.base;
      Object.assign(next, { localPath: old.localPath, stat: old.stat });
      await this.state.save({ put: [next], drop: [old.id], texts: [[next.id, await this.state.text(old.id)]] });
      this.entries.delete(old.id);
      this.confirmed.delete(old.id);
    }
  }

  /** One note's trouble must not stop the others. Trouble with the connection stops everything. */
  private async guard(path: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      if (e instanceof Later) {
        this.again = true;
        this.waiting.add(path);
        return;
      }
      if (e instanceof Offline || e instanceof CloudError || e instanceof Stopped || (e as Error).name === "Crash") throw e;
      this.report.errors.push({ path, message: e instanceof Error ? e.message : String(e) });
    }
  }

  private checkStopped(): void {
    this.activity++;
    if (this.stopped) throw new Stopped("stopped");
  }

  private hasWork(e: Entry, files: Map<string, LocalFile>): boolean {
    if (e.remote !== null) return true;
    const f = this.fileOf(e, files);
    return f === undefined || e.stat === null || f.mtime !== e.stat.mtime || f.size !== e.stat.size || !samePath(f.path, e.base?.path);
  }

  // -------------------------------------------------------------- names

  /** Called the moment a person renames a note, so it is stored even if the app closes right after. */
  async renamed(from: string, to: string): Promise<void> {
    // Which note it was must be settled now: a moment later another note may have the old name.
    const id = this.whoIs(from);
    if (id === undefined) return;
    this.renames.push({ id, from, to, gone: this.whoIs(to, false) });
    await this.saveRenames();
  }
  private renames: Rename[] = [];
  private renamesLoaded = false;
  private savingRenames: Promise<void> = Promise.resolve();

  private saveRenames(): Promise<void> {
    return this.savingRenames = this.savingRenames.catch(() => {}).then(() => this.state.save({ values: { renames: [...this.renames] } }));
  }

  /**
   * The note at this path, counting renames that are not worked in yet and notes just being sent.
   * With `arriving`, also one that the sync is putting there at this moment.
   */
  private whoIs(path: string, arriving = true): string | undefined {
    for (const r of [...this.renames].reverse()) {
      if (r.to === path) return r.id;
      if (r.from === path) return undefined;
    }
    return [...this.entries.values()].find((e) => e.localPath === path || (arriving && e.movingTo === path))?.id
      ?? this.sent?.items.find((i) => i.file.path === path)?.entry
      ?? this.uploads.find((u) => u.file.path === path)?.entry.id;
  }

  private async applyRenames(): Promise<void> {
    const list = [...this.renames];
    if (list.length === 0) return;
    const put = new Set<Entry>();
    for (const { id, from, to, gone } of list) {
      const e = this.entries.get(id);
      // `movingTo`, or no place at all: the sync had just put it there when the app was closed.
      if (e === undefined || (e.localPath !== null && e.localPath !== from && e.movingTo !== from)) continue;
      if (e.localPath === null && e.base === null && e.remote !== null) {
        // It had arrived here, though this was not recorded. What exactly was written is not known.
        e.base = { ...e.remote, hash: "" };
      }
      e.localPath = to;
      delete e.movingTo;
      put.add(e);
      for (const other of this.entries.values()) {
        if (other === e || other.localPath === null || normalPath(other.localPath) !== normalPath(to)) continue;
        // Whoever was there before the rename is gone. Whoever came later found the place empty.
        const loser = other.id === gone ? other : e;
        loser.localPath = null;
        put.add(loser);
      }
    }
    await this.savingRenames.catch(() => {});
    await this.state.save({ put: [...put], values: { renames: this.renames.slice(list.length) } });
    this.renames = this.renames.slice(list.length);
  }

  /** Called the moment a person deletes a note. Something else may have its name before the next sync. */
  async deleted(path: string): Promise<void> {
    const id = this.whoIs(path);
    if (id === undefined) return;
    this.deletedHere.set(id, newId());
    await this.state.save({ values: { deletedHere: [...this.deletedHere] } });
  }

  /**
   * Renames made while the app was closed: one note vanished, and its exact content is at another
   * path, either in a new file or in place of another note, which then is the one that is gone.
   */
  private async findRenames(
    gone: Set<Entry>, files: Map<string, LocalFile>, owners: Map<string, Entry>, place: (e: Entry, path: string | null) => void,
  ): Promise<void> {
    const hashes = new Map<string, string | null>();
    for (let found = true; found;) {
      found = false;
      const byHash = new Map<string, Entry[]>();
      for (const e of gone) if (e.base!.size > 0) byHash.set(e.base!.hash, [...(byHash.get(e.base!.hash) ?? []), e]);
      const sizes = new Set([...gone].map((e) => e.base!.size));
      const appeared = new Map<string, string[]>();
      for (const [key, f] of files) {
        const owner = owners.get(key);
        const untouched = owner !== undefined && owner.stat !== null && owner.stat.mtime === f.mtime && owner.stat.size === f.size;
        if (untouched || !sizes.has(f.size) || this.broken.has(key)) continue;
        if (!hashes.has(key)) {
          const data = await this.readIfThere(f.path);
          hashes.set(key, data === null ? null : await hash(data));
        }
        const h = hashes.get(key)!;
        if (h !== null && h !== owner?.base?.hash && byHash.has(h)) appeared.set(h, [...(appeared.get(h) ?? []), key]);
      }
      for (const [h, keys] of appeared) {
        const candidates = byHash.get(h)!;
        if (candidates.length !== 1 || keys.length !== 1) continue;
        const displaced = owners.get(keys[0]!);
        gone.delete(candidates[0]!);
        place(candidates[0]!, files.get(keys[0]!)!.path);
        if (displaced !== undefined) {
          place(displaced, null);
          if (displaced.base !== null && !displaced.base.deleted) gone.add(displaced);
        }
        found = true;
      }
    }
  }

  /** The path a note should end up at, when either side may have renamed it. */
  private target(e: Entry, file: LocalFile | undefined): string {
    const remote = e.remote!;
    if (file !== undefined && samePath(remote.path, file.path)) return file.path;
    if (file === undefined || e.base === null || e.base.deleted) return remote.path;
    const movedHere = !samePath(file.path, e.base.path) && !PARKED.test(file.path);
    const movedThere = !samePath(remote.path, e.base.path);
    return movedHere && (!movedThere || this.isNewerHere(e, file)) ? file.path : remote.path;
  }

  /**
   * Makes sure the place this note must go to is free. The note the cloud has at a path keeps the
   * name; a different note found there makes way. False means another note has to move away first.
   */
  private async makeRoom(e: Entry, files: Map<string, LocalFile>): Promise<boolean> {
    if (e.remote === null || e.remote.deleted) return true;
    const own = this.fileOf(e, files);
    const unchangedThere = e.base !== null && e.remote.hash === e.base.hash && samePath(e.remote.path, e.base.path);
    if (own === undefined && unchangedThere) return true; // deleted here, nothing to place
    const key = normalPath(this.target(e, own));
    const there = files.get(key);
    if (there === undefined || (own !== undefined && normalPath(own.path) === key)) return true;

    const holder = [...this.entries.values()].find((x) => x !== e && x.localPath !== null && normalPath(x.localPath) === key);
    if (holder === undefined) {
      if (e.base === null && own === undefined) {
        // Both are new, like today's daily note begun on two devices: they become one note.
        Object.assign(e, { localPath: there.path, stat: null });
        await this.state.save({ put: [e] });
        return true;
      }
      const free = this.freeName(there.path, files);
      await this.local.rename(there.path, free);
      files.delete(key);
      files.set(normalPath(free), { ...there, path: free });
      return true;
    }
    if (holder.base !== null && !holder.base.deleted && normalPath(holder.base.path) === key) {
      if (holder.remote === null) this.postpone();
      if (!this.held.has(holder)) return false; // it is going to leave: the cloud has it elsewhere
      // Deleted elsewhere, but a person still has to confirm that: it waits under another name.
      await this.relocate(holder, there, this.freeName(there.path, files), files);
      return true;
    }
    // It was renamed to this name here, while another device gave the name to a different note.
    // It gets its old name back, or waits under a passing name if the cloud has a new one for it.
    const before = holder.base === null || holder.base.deleted ? null : holder.base.path;
    const wanted = (key: string) => files.has(key) || [...this.entries.values()].some((x) => {
      const cloud = x.remote ?? x.base;
      return x !== holder && cloud !== null && !cloud.deleted && normalPath(cloud.path) === key;
    });
    const back = holder.remote !== null && !holder.remote.deleted ? parkedName(there.path)
      : before !== null && !wanted(normalPath(before)) ? before : this.freeName(there.path, files);
    await this.relocate(holder, there, back, files);
    return true;
  }

  /** "Name 2.md", as Obsidian itself does it when a name is taken. */
  private freeName(path: string, files: Map<string, LocalFile>): string {
    const taken = new Set([...this.entries.values()].flatMap((e) => [e.base, e.remote]).flatMap((v) => (v === null || v.deleted ? [] : [normalPath(v.path)])));
    const [, stem, ending] = /^(.*?)(\.[^./]+)?$/s.exec(path)!;
    for (let n = 2; ; n++) {
      const name = `${stem} ${n}${ending ?? ""}`;
      if (!files.has(normalPath(name)) && !taken.has(normalPath(name))) return name;
    }
  }

  private postpone(): never {
    throw new Later("try again");
  }

  private async park(path: string, files: Map<string, LocalFile>): Promise<void> {
    const key = normalPath(path);
    const holder = [...this.entries.values()].find((x) => x.localPath !== null && normalPath(x.localPath) === key)!;
    const file = files.get(key)!;
    await this.relocate(holder, file, parkedName(file.path), files);
  }

  /** Renames the file of a note, in a way that can be picked up if the app dies halfway. */
  private async relocate(e: Entry, file: LocalFile, to: string, files: Map<string, LocalFile>, links = false): Promise<LocalFile> {
    if (normalPath(file.path) === normalPath(to)) {
      // Phones refuse a rename that only changes upper and lower case, so it takes a detour.
      file = await this.relocate(e, file, parkedName(file.path), files);
    }
    if (this.uploads.some((u) => u.entry === e)) {
      // Already waiting to be sent under the old name, which will belong to another note.
      this.uploads = this.uploads.filter((u) => u.entry !== e);
      this.again = true;
    }
    Object.assign(e, { movingTo: to, movingTime: file.mtime });
    await this.state.save({ put: [e] });
    this.checkStopped(); // an engine that was replaced meanwhile must not touch files any more
    if (this.renames.some((r) => r.id === e.id)) {
      delete e.movingTo;
      delete e.movingTime;
      await this.state.save({ put: [e] });
      this.postpone();
    }
    try {
      await this.local.rename(file.path, to, links);
      e.localPath = to;
    } catch (error) {
      // It stays where it is. If that is not stored too, the note would claim that place later on.
      delete e.movingTo;
      delete e.movingTime;
      if ((error as Error).name !== "Crash" && (await this.local.stat(to)) === null) await this.state.save({ put: [e] });
      throw error;
    }
    delete e.movingTo;
    delete e.movingTime;
    await this.state.save({ put: [e] });
    files.delete(normalPath(file.path));
    const at = { ...file, path: to };
    files.set(normalPath(to), at);
    return at;
  }

  // -------------------------------------------------------------- deletions

  /** `here`: about to be deleted on this device. `there`: about to be deleted everywhere else. */
  private async deletions(files: Map<string, LocalFile>): Promise<{ here: Entry[]; there: Entry[] }> {
    const here: Entry[] = [];
    const there: Entry[] = [];
    for (const e of this.entries.values()) {
      if (e.base === null || e.base.deleted || this.isBroken(e)) continue;
      const file = this.fileOf(e, files);
      const changedThere = e.remote !== null && (e.remote.deleted || e.remote.hash !== e.base.hash || !samePath(e.remote.path, e.base.path));
      if (file === undefined && !changedThere) there.push(e);
      if (file !== undefined && e.remote?.deleted) here.push(e);
    }
    return { here, there };
  }

  private async hold(files: Map<string, LocalFile>): Promise<Set<Entry>> {
    const { here, there } = await this.deletions(files);
    const total = this.entries.size;
    const held = new Set<Entry>();
    for (const [side, list] of [["here", here], ["there", there]] as const) {
      const open = list.filter((e) => !this.confirmed.has(e.id));
      if (open.length < 10 || (open.length < 50 && open.length < total / 5)) continue;
      for (const e of open) held.add(e);
      this.report.held[side] = open.map((e) => ({ id: e.id, path: e.base!.path }));
    }
    return held;
  }

  // -------------------------------------------------------------- one note

  private isNewerHere(e: Entry, file: LocalFile): boolean {
    return this.editedAt(file) > e.remote!.editedAt;
  }

  /** The file's time in server time, so that two devices with wrong clocks can be compared. */
  private editedAt(file: LocalFile): number {
    return Math.min(file.mtime, this.clock()) + this.cloud.offset;
  }

  /** Does everything that needs no download. True: the content from the cloud is needed. */
  private async settle(e: Entry, files: Map<string, LocalFile>): Promise<boolean> {
    const file = this.fileOf(e, files);
    const remote = e.remote;

    if (file === undefined) {
      if (remote === null) {
        if (e.base === null || e.base.deleted) await this.drop(e);
        else await this.queue({ entry: e, file: { path: e.base.path, mtime: this.clock(), size: 0 }, data: null, hash: "", deletion: this.deletedHere.get(e.id) });
        return false;
      }
      if (remote.deleted) {
        await this.drop(e);
        return false;
      }
      if (e.base !== null && remote.hash === e.base.hash && samePath(remote.path, e.base.path)) {
        await this.agree(e, remote);
        await this.queue({ entry: e, file: { path: remote.path, mtime: this.clock(), size: 0 }, data: null, hash: "", deletion: this.deletedHere.get(e.id) });
        return false;
      }
      return true;
    }

    if (remote === null) {
      await this.send(e, file, files);
      return false;
    }

    const data = await this.readChecked(e, file);
    const h = await hash(data);
    const changedHere = e.base === null || h !== e.base.hash;
    if (remote.deleted) {
      if (!changedHere && (samePath(file.path, e.base!.path) || PARKED.test(file.path) || this.confirmed.has(e.id))) {
        if (!(await this.local.remove(file.path, data))) this.postpone();
        files.delete(normalPath(file.path));
        await this.drop(e);
        this.report.received++;
      } else {
        // Deleted there, worked on here: the note stays and goes back up.
        // The text both sides last agreed on is still known: others may be keeping the note too.
        Object.assign(e, { base: remote, remote: null, stat: null });
        await this.state.save({ put: [e] });
        await this.send(e, file, files);
      }
      return false;
    }
    if (h !== remote.hash && (e.base === null || remote.hash !== e.base.hash)) return true;

    // The cloud has no new content for this note, at most a new name.
    const at = await this.moveTo(e, file, files);
    const text = h === remote.hash ? data : await this.state.text(e.id);
    Object.assign(e, { base: remote, remote: null, stat: h === remote.hash ? at : null });
    await this.state.save({ put: [e], texts: isText(remote.path) ? [[e.id, text]] : [] });
    if (e.stat === null || !samePath(at.path, remote.path)) await this.send(e, at, files);
    return false;
  }

  private async fetchAndSettle(list: Entry[], files: Map<string, LocalFile>): Promise<void> {
    while (list.length > 0) {
      const group = nextGroup(list, (e) => e.remote!.size);
      const contents = await this.download(group.map((e) => e.remote!));
      const apply = async (e: Entry) => {
        this.checkStopped();
        await this.guard(e.remote!.path, async () => {
          const content = contents.get(e.remote!.blob!);
          if (content === undefined) {
            // Usually replaced by something newer a moment ago, which the next round will find.
            if (this.missing.has(e.remote!.rev)) throw new Error("the content is missing in the cloud");
            this.missing.add(e.remote!.rev);
            this.postpone();
          }
          if (content === null) throw new Error("the version in the cloud is damaged and cannot be opened");
          await this.applyRemote(e, content, files);
        });
      };
      // Notes that are simply new here have nothing to do with each other: write several at once.
      await atOnce(8, group.filter((e) => this.fileOf(e, files) === undefined), apply);
      for (const e of group) if (e.remote !== null && this.fileOf(e, files) !== undefined) await apply(e);
    }
  }

  private async applyRemote(e: Entry, theirs: Uint8Array, files: Map<string, LocalFile>): Promise<void> {
    const remote = e.remote!;
    if ((await hash(theirs)) !== remote.hash) throw new Error("the downloaded content is damaged");
    const file = this.fileOf(e, files);

    if (file === undefined) {
      const times = { mtime: remote.editedAt - this.cloud.offset, ctime: remote.ctime - this.cloud.offset };
      e.movingTo = remote.path; // so that it is known, should someone rename it at once
      try {
        if (!(await this.write(remote.path, theirs, null, times, this.agreed(e, remote, remote.path, theirs)))) this.postpone();
        e.localPath = remote.path;
      } finally {
        delete e.movingTo;
      }
      await this.agree(e, remote, theirs);
      files.set(normalPath(remote.path), (await this.local.stat(remote.path)) ?? { path: remote.path, size: 0, mtime: 0 });
      this.report.received++;
      return;
    }

    const ours = await this.readChecked(e, file);
    // Never synced before: there is no telling who changed what. Created on both sides since the
    // first sync: both started from nothing, so everything on both sides is an addition.
    let base = await this.state.text(e.id);
    const bothNew = (e.base === null || e.base.hash === "") && this.settledOnce && !this.notYet.has(normalPath(remote.path));
    if (base === null && bothNew && isText(remote.path)) base = new Uint8Array(0);
    const newerHere = this.isNewerHere(e, file);
    const unchangedHere = e.base !== null && (await hash(ours)) === e.base.hash;
    const result = unchangedHere
      ? { content: theirs, toHistory: [], lost: [] }
      : resolveFile({ path: remote.path, base, older: newerHere ? theirs : ours, newer: newerHere ? ours : theirs });
    const merged = result.content!;
    if (!unchangedHere) {
      // Both sides changed. Whatever the merge made of it, both originals stay within reach.
      const reason = result.toHistory.length > 0 ? "replaced" : "merged";
      if (!sameBytes(merged, ours)) await this.keep(file.path, ours, this.editedAt(file), reason, newerHere ? [] : result.lost);
      if (!sameBytes(merged, theirs)) await this.keep(remote.path, theirs, remote.editedAt, reason, newerHere ? result.lost : [], remote);
      if (!sameBytes(merged, theirs)) e.keptRev = remote.rev;
    }

    const at = await this.moveTo(e, file, files);
    if (!sameBytes(merged, ours)) {
      const mtime = sameBytes(merged, theirs) ? remote.editedAt - this.cloud.offset : this.clock();
      const times = { mtime, ctime: remote.ctime - this.cloud.offset };
      if (!(await this.write(at.path, merged, ours, times, this.agreed(e, remote, at.path, theirs)))) this.postpone();
    }
    await this.agree(e, remote, theirs, sameBytes(merged, theirs));
    this.report[unchangedHere ? "received" : "merged"]++;
    const now = await this.local.stat(at.path);
    if (now !== null) files.set(normalPath(at.path), now);
    if (now !== null && (e.stat === null || !samePath(at.path, remote.path))) await this.send(e, now, files);
  }

  /** Renames the note here if it was renamed elsewhere. */
  private async moveTo(e: Entry, file: LocalFile, files: Map<string, LocalFile>): Promise<LocalFile> {
    const path = this.target(e, file);
    if (path === file.path) return file;
    this.report.received++;
    return this.relocate(e, file, path, files);
  }

  /** Records that this device now has `version`. With `exact`, the file is known to equal it. */
  private async agree(e: Entry, version: Version, content?: Uint8Array, exact = content !== undefined): Promise<void> {
    Object.assign(e, { base: version, remote: null, stat: null });
    if (exact && e.localPath !== null) {
      // Time first, content second: a change in between is then seen as a change next time.
      const stat = await this.local.stat(e.localPath);
      if (stat !== null && (await hash(await this.local.read(e.localPath))) === version.hash) e.stat = { mtime: stat.mtime, size: stat.size };
    }
    const change: Change = { put: [e] };
    if (content !== undefined && isText(version.path)) change.texts = [[e.id, content]];
    if (e.localPath !== null) change.finish = e.localPath;
    await this.state.save(change);
  }

  private async drop(e: Entry): Promise<void> {
    this.deletedHere.delete(e.id);
    await this.state.save({ drop: [e.id], values: { deletedHere: [...this.deletedHere] } });
    this.entries.delete(e.id);
    this.confirmed.delete(e.id);
  }

  private async readChecked(e: Entry, file: LocalFile): Promise<Uint8Array> {
    if (file.size > MAX_FILE) throw new Error("larger than 100 MB");
    const data = await this.local.read(file.path);
    this.checkPlace(e);
    return data;
  }

  /** Renamed by a person a moment ago: what is at the old place now may be another note already. */
  private checkPlace(e: Entry): void {
    if (this.renames.some((r) => r.id === e.id)) this.postpone();
  }

  private agreed(e: Entry, version: Version, localPath: string, content: Uint8Array): Unfinished["then"] {
    const entry: Entry = { id: e.id, localPath, base: version, remote: null, stat: null };
    if (e.keptRev !== undefined) entry.keptRev = e.keptRev;
    return { entry, text: isText(version.path) ? content : null, was: e.base?.rev ?? null };
  }

  private async write(
    path: string, data: Uint8Array, expect: Uint8Array | null, times: { mtime: number; ctime?: number }, then?: Unfinished["then"],
  ): Promise<boolean> {
    const begin: Unfinished = { path, before: expect && (await hash(expect)), after: await hash(data), content: data };
    await this.state.save({ begin: then === undefined ? begin : { ...begin, then } });
    this.checkStopped();
    let ok: boolean;
    try {
      ok = await this.local.write(path, data, expect, { mtime: times.mtime, ctime: times.ctime ?? times.mtime });
    } catch (e) {
      // Something may be half-written. Put it right at once, before anyone opens it.
      if ((e as Error).name === "Crash" || (await this.mend(begin).catch(() => null)) !== "whole") throw e;
      ok = true;
    }
    if (!ok) await this.state.save({ finish: path });
    return ok;
  }

  // -------------------------------------------------------------- to and from the cloud

  /**
   * Puts a version into the history and returns only once it is safely there. With `stored`, the
   * cloud already has this content and is only told to hold on to it.
   */
  private async keep(path: string, data: Uint8Array, editedAt: number, reason: Reason, lost: Lost[] = [], stored?: Version): Promise<void> {
    const about: HistoryMeta = { path, hash: await hash(data), size: data.length, editedAt, reason, lost: shorten(lost) };
    const label = await this.historyLabel(about);
    if (stored !== undefined && stored.blob !== null) {
      const item: WireHistory = { ...label, blob: stored.blob, parts: stored.parts };
      if ((await this.cloud.call("history", { items: [item], stay: this.stays })).header.missing.length === 0) return;
    }
    const { blob, parts, inline } = await this.sealContent(data);
    const { header } = await this.cloud.call("history", { items: [{ ...label, blob, parts }], stay: this.stays }, inline);
    if (header.missing.length > 0) throw new Offline("the history did not arrive completely");
  }

  private historyLabel(about: HistoryMeta): Promise<{ id: string; meta: string; temporary: boolean }> {
    return historyLabel(this.vault, about, this.clock() + this.cloud.offset);
  }

  private sealContent(data: Uint8Array): Promise<{ blob: string; parts: number; inline: Bytes[] }> {
    return sealContent(this.cloud, this.vault, data, () => this.checkStopped());
  }

  /** Content by blob. Not in the result: no longer in the cloud. Null: there, but damaged. */
  private download(versions: { blob: string | null; parts: number }[]): Promise<Map<string, Uint8Array | null>> {
    return download(this.cloud, this.vault, versions, () => this.activity++);
  }

  /** Uploads this device's version if it differs from what the cloud has. */
  private async send(e: Entry, file: LocalFile, files: Map<string, LocalFile>): Promise<void> {
    if (PARKED.test(file.path)) {
      // Whatever it was waiting for will not come any more: it gets a proper name again.
      const original = file.path.replace(PARKED, "");
      file = await this.relocate(e, file, files.has(normalPath(original)) ? this.freeName(original, files) : original, files);
    }
    const portable = portableName(file.path);
    if (portable !== file.path) {
      file = await this.relocate(e, file, files.has(normalPath(portable)) ? this.freeName(portable, files) : portable, files, true);
    }
    const deletion = this.deletedHere.get(e.id); // before reading: a later one is about what is read now
    const data = await this.readChecked(e, file);
    if (this.deletedHere.get(e.id) !== deletion) this.postpone(); // deleted and made anew while reading
    const h = await hash(data);
    if (e.base !== null && h === e.base.hash && samePath(file.path, e.base.path)) {
      e.stat = { mtime: file.mtime, size: file.size };
      await this.state.save({ put: [e] });
      return;
    }
    await this.queue({ entry: e, file, data, hash: h, deletion });
  }

  /** True when little of the agreed text is left, as when a note was deleted and its name used again. */
  private async mostlyGone(e: Entry, base: Version, data: Uint8Array): Promise<boolean> {
    if (data.length < base.size / 2) return true;
    if (data.length > 1_000_000 || base.size > 1_000_000) return false; // too slow to look closer
    const before = await this.state.text(e.id);
    if (before === null) return false;
    const share = kept(new TextDecoder().decode(before), new TextDecoder().decode(data));
    return share < 0.5 || (share < 0.8 && data.length < base.size); // also a good part cut out at once
  }

  private async queue(upload: Upload): Promise<void> {
    const size = upload.data?.length ?? 0;
    if (this.uploads.length >= MESSAGE_ITEMS || (this.uploads.length > 0 && this.uploadSize + size > MESSAGE_SIZE)) await this.flush();
    this.uploads.push(upload);
    this.uploadSize += size;
  }

  /** Why the version that an upload replaces should be kept, or null for ordinary typing. */
  private async reasonToKeep({ entry: e, data, deletion }: Upload, base: Version, next: Meta): Promise<Reason | null> {
    if (data === null) return "deleted";
    if (next.hash === base.hash || base.rev === e.keptRev) return null;
    if (deletion !== undefined) return "deleted"; // and something new has its name
    if (next.editedAt < base.editedAt - 60_000) return "outdated";
    if (await this.mostlyGone(e, base, data)) return "shrunk";
    return next.editedAt > (e.keptAt ?? base.editedAt) + (isText(base.path) ? HOUR : HOUR / 6) ? "earlier" : null;
  }

  private async flush(): Promise<void> {
    const list = this.uploads;
    if (list.length === 0) return;
    this.activity++;

    const inline: Bytes[] = [];
    const items: WireCommit[] = [];
    const sent: Sent = { id: newId(), items: [] };
    for (const [i, upload] of list.entries()) {
      const { entry: e, file, data, hash: h, deletion } = upload;
      const base = e.base;
      const meta: Meta = { path: file.path, hash: h, size: data?.length ?? 0, editedAt: this.editedAt(file), ctime: base?.ctime ?? this.editedAt(file) };
      const item: WireCommit = {
        id: e.id, expect: base?.rev || null, pathKey: await this.vault.pathKey(file.path),
        meta: await this.vault.sealJson(`meta:${e.id}`, meta), blob: null, parts: 0, deleted: data === null,
      };
      if (data !== null && (base === null || base.deleted || h !== base.hash)) {
        const sealed = await this.sealContent(data);
        inline.push(...sealed.inline);
        Object.assign(item, { blob: sealed.blob, parts: sealed.parts });
      }
      const reason = base === null || base.deleted ? null : await this.reasonToKeep(upload, base, meta);
      if (reason !== null) item.keep = await this.historyLabel({ path: base!.path, hash: base!.hash, size: base!.size, editedAt: base!.editedAt, reason, lost: [] });
      items.push(item);
      const [blob, parts] = item.blob === null ? [base?.blob ?? null, base?.parts ?? 0] : [item.blob, item.parts];
      sent.items.push({
        entry: e.id, file, keptAt: reason !== null || e.keptAt === undefined ? meta.editedAt : e.keptAt, text: data !== null && isText(file.path) ? data : null,
        version: { ...meta, rev: revOf(sent.id, i), blob, parts, deleted: data === null },
        ...(deletion === undefined ? {} : { deletion }),
      });
    }

    // Remember what is being sent. If the answer gets lost, the next sync asks what became of it,
    // instead of taking this device's own changes for someone else's.
    await this.state.save({ values: { sent } });
    this.sent = sent;
    this.uploads = [];
    this.uploadSize = 0;
    const { header } = await this.cloud.call("commit", { id: sent.id, items, stay: this.stays }, inline);
    await this.accept(sent, header.results);
  }

  /** Works in the answer to a commit, right away or in a later sync. */
  private async accept(sent: Sent, results: CommitResult[]): Promise<void> {
    const change: Required<Pick<Change, "put" | "drop" | "texts">> = { put: [], drop: [], texts: [] };
    let { lastSeq, mark, own } = this;
    results.forEach((result, i) => {
      const { entry: id, file, version, text, keptAt, deletion } = sent.items[i]!;
      if (!result.ok) {
        this.again = true;
        this.refusals++;
        this.waiting.add(file.path);
        return;
      }
      this.report.sent++;
      own = sent.id;
      if (deletion !== undefined && this.deletedHere.get(id) === deletion) this.deletedHere.delete(id);
      // Our own changes need not be fetched again, unless someone else's came in between.
      if (result.seq === lastSeq + 1) [lastSeq, mark] = [result.seq, sent.id];
      if (version.deleted) {
        change.drop.push(id);
        return;
      }
      const e = this.entries.get(id) ?? { id, localPath: file.path, base: null, remote: null, stat: null };
      Object.assign(e, { base: version, stat: { mtime: file.mtime, size: file.size }, keptAt });
      change.put.push(e);
      if (isText(file.path)) change.texts.push([id, text]);
    });
    await this.state.save({ ...change, values: { sent: null, seq: lastSeq, mark, own, deletedHere: [...this.deletedHere] } });
    [this.sent, this.lastSeq, this.mark, this.own] = [null, lastSeq, mark, own];
    for (const e of change.put) this.entries.set(e.id, e);
    for (const id of change.drop) {
      this.entries.delete(id);
      this.confirmed.delete(id);
    }
  }

  private async forgetSent(): Promise<void> {
    await this.state.save({ values: { sent: null } });
    this.sent = null;
  }
}

/** The same place. A folder may be written with other upper and lower case letters. */
function samePath(a: string, b: string | undefined): boolean {
  if (a === b || b === undefined) return a === b;
  // Apple devices may spell the same accent or voiced-sound mark in another way.
  const name = (path: string) => path.normalize("NFC").split("/").pop();
  return normalPath(a) === normalPath(b) && name(a) === name(b);
}

/** A list that fits into the description of a history item, whatever was replaced. */
function shorten(lost: Lost[]): Lost[] {
  const cut = (s: string) => (s.length > LOST_LENGTH ? `${s.slice(0, LOST_LENGTH)}…` : s);
  return lost.slice(0, LOST_ITEMS).map((l) => ({ text: cut(l.text), keptInstead: cut(l.keptInstead) }));
}

function rank(e: Entry, files: Map<string, LocalFile>): number {
  const present = e.localPath !== null && files.has(normalPath(e.localPath));
  if (e.remote?.deleted) return 0;
  if (!present && e.remote === null) return 1;
  return e.base !== null && !samePath((e.remote ?? { path: e.localPath ?? "" }).path, e.base.path) ? 2 : 3;
}

/** Runs `work` for all items, a few at a time. After a failure nothing is left running. */
async function atOnce<T>(limit: number, items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0 && failures.length === 0) {
      await work(queue.shift()!).catch((e) => failures.push(e));
    }
  }));
  if (failures.length > 0) throw failures[0];
}
