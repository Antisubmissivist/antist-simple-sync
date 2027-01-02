// Puts all notes of one vault into another one, from cloud to cloud. No note on any device is touched: the
// devices hear of it with their next sync, like of any change. Can be cut off and started again at any point.
import { type Cloud, Offline } from "./cloud.ts";
import { download, historyLabel, type Listed, listVault, nextGroup, renamed, sealContent } from "./content.ts";
import { hash, newId, normalPath, type Vault } from "./crypto.ts";
import type { Meta } from "./engine.ts";
import type { Version } from "./state.ts";
import { type Bytes, MESSAGE_ITEMS, type WireCommit } from "./wire.ts";

export interface Side { cloud: Cloud; vault: Vault }
export interface United {
  added: number;
  /** Notes of the same name with different content. The later one stays, the other is in the history for good. */
  different: number;
  /** How far the other vault had come when it was read. */
  seq: number;
  /** Notes that were in both, by their id there and here. All others kept their id. */
  pairs: [there: string, here: string][];
}
/** A note of the other vault cannot be opened. Until it can, or is deleted, its vault must not be given up. */
export class Damaged extends Error {
  readonly path: string;
  constructor(path: string) {
    super("the version in the cloud is damaged and cannot be opened");
    this.path = path;
  }
}
/** Other devices changed the same notes all the time, or are putting vaults together themselves. */
export class Restless extends Error {}

const TRIES = 8;
/** For so long, in milliseconds, a vault is held while another one is put into it. Renewed in between. */
const HOLD = 2 * 60_000;
/**
 * How the commits are called that put in the vault with this id. So a later try knows what it has put here
 * before and nobody changed since. What came from any other vault is a note like all others.
 */
const markOf = (vaultId: string) => `unite-${vaultId}-`;

/**
 * All of it: puts `from` into the other vault and sends its devices over. `by` is the device that does it, `to` is
 * what its devices will be told. Null if that was done before.
 */
export async function putInto(into: Side, from: Side, by: string, to: unknown, clock: () => number, step?: (done: number, of: number) => void): Promise<United | null> {
  const { vaultId } = (await into.cloud.call("hello", { marks: [] })).header;
  const { moved } = (await from.cloud.call("hello", { marks: [] })).header;
  const post = moved ? await from.vault.openJson<Signpost>("moved", moved).catch(() => null) : null;
  // Its devices are in the other vault, and have gone on there. What is left here is old.
  if (post?.into === vaultId) return null;
  const hold = async (time: number) => (await into.cloud.call("hold", { by, for: time })).header.ok;
  try {
    // While its devices go on writing in it, it is read again.
    for (let tries = 0; tries < TRIES; tries++) {
      if (!(await hold(HOLD))) break;
      const united = await unite(into, from, clock, step);
      if (!(await hold(HOLD))) break;
      if (await giveUp(from, united, vaultId, to)) return united;
    }
    throw new Restless("the notes kept changing");
  } finally {
    await hold(0).catch(() => {}); // it also ends by itself
  }
}

export async function unite(into: Side, from: Side, clock: () => number, step: (done: number, of: number) => void = () => {}): Promise<United> {
  const sum: United = { added: 0, different: 0, seq: 0, pairs: [] };
  const mark = markOf((await from.cloud.call("hello", { marks: [] })).header.vaultId);
  for (let tries = 0; tries < TRIES; tries++) {
    if (await once(into, from, clock, step, sum, mark)) return sum;
  }
  throw new Restless("the notes kept changing");
}

/** Where the notes of a vault went: into the one with the id `into`. `map` is the content with the `pairs`, `to` is for the plugin. */
export interface Signpost { into: string; map: { blob: string; parts: number }; seq: number; to: unknown }

/** Sends the devices of `from` over, unless something came in since it was read. False: it has to be read again. */
export async function giveUp({ cloud, vault }: Side, { seq, pairs }: United, into: string, to: unknown): Promise<boolean> {
  const { blob, parts, inline } = await sealContent(cloud, vault, new TextEncoder().encode(JSON.stringify(pairs)));
  const post: Signpost = { into, map: { blob, parts }, seq, to };
  return (await cloud.call("move", { to: await vault.sealJson("moved", post), seq, blob }, inline)).header.ok;
}

/** What has to be done with a note of the other vault: `at` is the note here that it is, if there is one. */
interface Job { id: string; theirs: Version; path: string; at: { id: string; version: Version } | null; expect: string | null }

/** False if it has to be looked at again, because something was changed here at the same moment, or renamed first. */
async function once(into: Side, from: Side, clock: () => number, step: (done: number, of: number) => void, sum: United, mark: string): Promise<boolean> {
  const isUntouched = (v: Version) => v.rev.startsWith(mark);
  // The other one first: what comes in there from now on is noticed by its `seq`.
  const theirs = await listVault(from.cloud, from.vault);
  const ours = await listVault(into.cloud, into.vault);
  if (Object.keys(theirs.unreadable).length > 0) throw new Damaged("?");
  const live = ({ all }: Listed) => new Map([...all].filter(([, v]) => !v.deleted));
  const [there, here] = [live(theirs), live(ours)];

  // Which note is which. An earlier try gave it the same id; otherwise the same content tells more than the name.
  const match = new Map<string, string>();
  const open = new Map(there);
  const free = new Map(here);
  const pair = (id: string, other: string | undefined) => {
    if (other === undefined || !free.has(other)) return;
    match.set(id, other);
    open.delete(id);
    free.delete(other);
  };
  const places = new Map([...here].map(([id, v]) => [normalPath(v.path), id]));
  for (const id of there.keys()) pair(id, id);
  for (const [id, v] of [...open]) if (here.get(places.get(normalPath(v.path)) ?? "")?.hash === v.hash) pair(id, places.get(normalPath(v.path)));
  const idOf = new Map([...open, ...free].map(([id, v]) => [v, id]));
  for (const [v, other] of renamed([...open.values()], [...free.values()])) pair(idOf.get(v)!, idOf.get(other));
  for (const [id, v] of [...open]) pair(id, places.get(normalPath(v.path)));
  [sum.seq, sum.pairs] = [theirs.seq, [...match].filter(([id, other]) => id !== other)];

  // Renamed there since an earlier try, and not touched here: renamed here as well, before anything else.
  const names = new Map(places);
  const moves = new Map([...match].filter(([id, other]) => id === other && isUntouched(here.get(id)!) && here.get(id)!.path !== there.get(id)!.path));
  for (let isStable = false; !isStable;) {
    isStable = true;
    for (const id of moves.keys()) {
      const holder = places.get(normalPath(there.get(id)!.path));
      if (holder === undefined || holder === id || moves.has(holder)) continue;
      moves.delete(id); // somebody else has the name by now
      isStable = false;
    }
  }
  if (moves.size > 0) {
    const items = await Promise.all([...moves.keys()].map(async (id): Promise<WireCommit> => {
      const { hash: h, size, editedAt, ctime, rev } = here.get(id)!;
      const meta: Meta = { path: there.get(id)!.path, hash: h, size, editedAt, ctime };
      return { id, expect: rev, pathKey: await into.vault.pathKey(meta.path), meta: await into.vault.sealJson(`meta:${id}`, meta), blob: null, parts: 0, deleted: false };
    }));
    for (let i = 0; i < items.length; i += MESSAGE_ITEMS) await into.cloud.call("commit", { id: mark + newId(), items: items.slice(i, i + MESSAGE_ITEMS) });
    return false;
  }

  const jobs: Job[] = [];
  for (const [id, other] of match) {
    const [v, version] = [there.get(id)!, here.get(other)!];
    if (v.hash !== version.hash) jobs.push({ id, theirs: v, path: version.path, at: { id: other, version }, expect: version.rev });
  }
  for (const [id, v] of open) {
    const old = ours.all.get(id);
    if (old?.deleted && old.editedAt >= v.editedAt) continue; // it was here with an earlier try, and a person deleted it
    const path = names.has(normalPath(v.path)) ? freeName(v.path, names) : v.path;
    names.set(normalPath(path), id);
    jobs.push({ id, theirs: v, path, at: null, expect: old?.rev ?? ours.unreadable[id] ?? null });
  }

  const of = jobs.length;
  let isDone = true;
  step(0, of);
  while (jobs.length > 0) {
    const group = nextGroup(jobs, (job) => job.theirs.size);
    const contents = await download(from.cloud, from.vault, group.map((job) => job.theirs));
    const items: WireCommit[] = [];
    const inline: Bytes[] = [];
    for (const { id, theirs: v, path, at, expect } of group) {
      const data = contents.get(v.blob!);
      if (data === undefined) { // replaced by something newer a moment ago
        isDone = false;
        continue;
      }
      if (data === null || (await hash(data)) !== v.hash) throw new Damaged(v.path);
      const now = clock() + into.cloud.offset;
      const old = at?.version;
      // What an earlier try has put here, and nobody touched since, is simply an older version of the same note.
      const isOlder = at?.id === id && isUntouched(at.version);
      if (old !== undefined && !isOlder && old.editedAt >= v.editedAt) {
        const label = await historyLabel(into.vault, { path, hash: v.hash, size: v.size, editedAt: v.editedAt, reason: "replaced", lost: [] }, now);
        const { blob, parts, inline: bytes } = await sealContent(into.cloud, into.vault, data);
        const { header } = await into.cloud.call("history", { items: [{ ...label, blob, parts }] }, bytes);
        if (header.missing.length > 0) throw new Offline("the history did not arrive completely");
        sum.different++;
        continue;
      }
      const target = at?.id ?? id;
      const meta: Meta = { path, hash: v.hash, size: v.size, editedAt: v.editedAt, ctime: old?.ctime ?? v.ctime };
      const { blob, parts, inline: bytes } = await sealContent(into.cloud, into.vault, data);
      inline.push(...bytes);
      items.push({
        id: target, expect, pathKey: await into.vault.pathKey(path), meta: await into.vault.sealJson(`meta:${target}`, meta), blob, parts, deleted: false,
        // In the same step that replaces it.
        ...(old && { keep: await historyLabel(into.vault, { path: old.path, hash: old.hash, size: old.size, editedAt: old.editedAt, reason: "replaced", lost: [] }, now) }),
      });
    }
    if (items.length > 0) {
      const { results } = (await into.cloud.call("commit", { id: mark + newId(), items }, inline)).header;
      results.forEach((result, i) => {
        if (!result.ok) isDone = false;
        else if (items[i]!.keep === undefined) sum.added++;
        else sum.different++;
      });
    }
    step(of - jobs.length, of);
  }
  return isDone;
}

/** "Name 2.md", as Obsidian itself does it when a name is taken. */
function freeName(path: string, names: Map<string, string>): string {
  const [, stem, ending] = /^(.*?)(\.[^./]+)?$/s.exec(path)!;
  for (let n = 2; ; n++) {
    const name = `${stem} ${n}${ending ?? ""}`;
    if (!names.has(normalPath(name))) return name;
  }
}
