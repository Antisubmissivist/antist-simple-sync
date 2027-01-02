// Sealing and fetching content, as the sync of a device and the putting together of two vaults both need it.
import { type Cloud, Offline } from "./cloud.ts";
import { newId, type Vault } from "./crypto.ts";
import type { HistoryMeta, Meta } from "./engine.ts";
import type { Version } from "./state.ts";
import { type Bytes, MESSAGE_ITEMS, MESSAGE_SIZE, PART_SIZE } from "./wire.ts";

const DAY = 24 * 3600_000;
/** Two times this close, in milliseconds, are the same: some disks and servers round them. */
const SAME_TIME = 10_000;

/** Uploads what is too large for one message right away; the rest is returned, to be sent along. */
export async function sealContent(cloud: Cloud, vault: Vault, data: Uint8Array, step: () => void = () => {}): Promise<{ blob: string; parts: number; inline: Bytes[] }> {
  const blob = newId();
  const sealed = await vault.seal(`blob:${blob}`, data);
  if (sealed.length <= PART_SIZE) return { blob, parts: 1, inline: [{ id: blob, data: sealed }] };
  let parts = 0;
  for (let at = 0; at < sealed.length; at += PART_SIZE) {
    step();
    await cloud.call("put", { part: parts++ }, [{ id: blob, data: sealed.subarray(at, at + PART_SIZE) }]);
  }
  return { blob, parts, inline: [] };
}

/** Content by blob. Not in the result: no longer in the cloud. Null: there, but damaged. */
export async function download(
  cloud: Cloud, vault: Vault, versions: { blob: string | null; parts: number }[], step: () => void = () => {},
): Promise<Map<string, Uint8Array | null>> {
  const out = new Map<string, Uint8Array | null>();
  let wanted = versions.flatMap(({ blob, parts }) => Array.from({ length: parts }, (_, part) => ({ id: blob!, part })));
  const pieces = new Map<string, Uint8Array[]>();
  while (wanted.length > 0) {
    step();
    const { header, blobs } = await cloud.call("get", { blobs: wanted.slice(0, MESSAGE_ITEMS) });
    if (blobs.length === 0 && header.missing.length === 0) throw new Offline("the cloud sent nothing");
    blobs.forEach(({ id, data }) => pieces.set(id, [...(pieces.get(id) ?? []), data]));
    const missing = new Set(header.missing);
    const got = blobs.length + wanted.slice(0, MESSAGE_ITEMS).filter((w) => missing.has(w.id)).length;
    wanted = wanted.slice(got).filter((w) => !missing.has(w.id));
    for (const id of missing) pieces.delete(id);
  }
  for (const { blob, parts } of versions) {
    const list = pieces.get(blob!);
    if (list?.length !== parts) continue;
    const whole = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
    list.reduce((at, p) => (whole.set(p, at), at + p.length), 0);
    pieces.delete(blob!);
    out.set(blob!, await vault.open(`blob:${blob}`, whole).catch(() => null));
  }
  return out;
}

/** The same version is listed once a day, however often it comes up. `now` is in server time. */
export async function historyLabel(vault: Vault, about: HistoryMeta, now: number): Promise<{ id: string; meta: string; temporary: boolean }> {
  const id = await vault.pathKey(`history\n${about.path}\n${about.hash}\n${Math.floor(now / DAY)}\n${about.lost.length > 0}`);
  return { id, meta: await vault.sealJson(`history:${id}`, about), temporary: about.reason === "earlier" };
}

/** Takes as many from the front of the list as fit into one message. */
export function nextGroup<T>(list: T[], sizeOf: (item: T) => number): T[] {
  const group: T[] = [];
  let size = 0;
  while (list.length > 0 && group.length < MESSAGE_ITEMS && (group.length === 0 || size + sizeOf(list[0]!) <= MESSAGE_SIZE)) {
    size += sizeOf(list[0]!);
    group.push(list.shift()!);
  }
  return group;
}

/** Everything in a vault by id, also what was deleted. `unreadable`: what could not be opened, with its version. */
export interface Listed { all: Map<string, Version>; unreadable: Record<string, string>; seq: number; mark: string | null }

/** With `from`, only what changed after that. */
export async function listVault(cloud: Cloud, vault: Vault, step: () => void = () => {}, from = 0): Promise<Listed> {
  const listed: Listed = { all: new Map(), unreadable: {}, seq: 0, mark: null };
  for (let since = from, more = true; more;) {
    step();
    const { header } = await cloud.call("changes", { since });
    for (const w of header.entries) {
      listed.all.delete(w.id); // changed while the list was being read
      delete listed.unreadable[w.id];
      const meta = await vault.openJson<Meta>(`meta:${w.id}`, w.meta).catch(() => null);
      if (meta === null) listed.unreadable[w.id] = w.rev;
      else listed.all.set(w.id, { ...meta, rev: w.rev, blob: w.blob, parts: w.parts, deleted: w.deleted });
    }
    more = header.more;
    since = header.entries.at(-1)?.seq ?? header.seq;
    [listed.seq, listed.mark] = [header.seq, header.mark];
  }
  return listed;
}

/**
 * Notes that are the same under two names, because one side renamed them: the same content, changed at the
 * same time. Notes made from one template have the same content too, but not the same time. Where there is
 * any doubt they are two notes.
 */
export function renamed<A extends Version, B extends Version>(here: A[], there: B[]): Map<A, B> {
  const alike = (a: Version, b: Version) => a.size > 0 && a.hash === b.hash && Math.abs(a.editedAt - b.editedAt) <= SAME_TIME;
  const byHash = <T extends Version>(list: T[]) => {
    const map = new Map<string, T[]>();
    for (const v of list) map.set(v.hash, [...(map.get(v.hash) ?? []), v]);
    return map;
  };
  const [hereBy, thereBy] = [byHash(here), byHash(there)];
  const pairs = new Map<A, B>();
  for (const a of here) {
    const candidates = (thereBy.get(a.hash) ?? []).filter((b) => alike(a, b));
    if (candidates.length === 1 && hereBy.get(a.hash)!.filter((x) => alike(x, candidates[0]!)).length === 1) pairs.set(a, candidates[0]!);
  }
  return pairs;
}
