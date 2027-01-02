// Two vaults of one person, with devices that find their way from one to the other, as the plugin does it.
import assert from "node:assert/strict";
import { Cloud, CloudError } from "../src/core/cloud.ts";
import { MovedAway } from "../src/core/engine.ts";
import { putInto, type Side, type United } from "../src/core/unite.ts";
import { Device, type Keys, newKeys, World } from "./world.ts";

export const keys = Promise.all([newKeys("the first password"), newKeys("the second password")]);
/** `a` is the vault that stays, `b` the one that is given up. Both at the same time of day. */
export async function two() {
  const [ka, kb] = await keys;
  const [a, b] = [new World(), new World()];
  Object.defineProperty(b, "time", { get: () => a.time, set: (v: number) => (a.time = v) });
  for (const [w, k] of [[a, ka], [b, kb]] as const) w.server.handle("setup", { header: { setup: k.setup }, blobs: [] });
  const device = (w: World, name: string, skew = 0) => new Device(w, name, skew).start(w === a ? ka : kb);
  const sides = (trouble: Device["trouble"] = () => {}): [Side, Side] => [[a, ka], [b, kb]].map(([w, k]) => {
    const d = new Device(w as World, "merger");
    d.trouble = trouble;
    return { cloud: new Cloud(d.transport, d.now), vault: (k as Keys).vault };
  }) as [Side, Side];
  /** All of it, as the plugin does it: put in, and then leave the signpost if nothing came in meanwhile. */
  const merge = async (trouble?: Device["trouble"]): Promise<United> => {
    const [into, from] = sides(trouble);
    a.time += 1000;
    // Null if only the answer got lost when it was done before.
    return (await putInto(into, from, "merger", "to a", () => a.time)) ?? { added: 0, different: 0, seq: 0, pairs: [] };
  };
  return { a, b, ka, kb, device, sides, merge };
}
/** One sync, and if the vault was given up, over to the other one. */
export async function sync(d: Device, a: World, ka: Keys): Promise<void> {
  d.world.time += 1000;
  try {
    await d.engine.sync();
  } catch (e) {
    if (e instanceof CloudError && e.status === 409) return sync(d, a, ka);
    if (!(e instanceof MovedAway)) throw e;
    await d.engine.bequeath((a.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { vaultId: string }).vaultId);
    (d as { world: World }).world = a;
    await d.start(ka);
    await d.engine.sync();
  }
}
export async function settle(a: World, ka: Keys, ...devices: Device[]): Promise<void> {
  for (const d of [...devices, ...devices, ...devices]) await sync(d, a, ka);
  for (const d of devices) {
    const r = await d.engine.sync();
    assert.deepEqual([r.errors, r.waiting, r.held.here, r.held.there], [[], [], [], []]);
  }
}
export const rows = (w: World) => JSON.stringify(w.server.handle("changes", { header: { since: 0 }, blobs: [] }).header);

export const vid = (w: World) => (w.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { vaultId: string }).vaultId;
export const inCloud = async (w: World, k: Keys) => { const d = await new Device(w, "look").start(k); await d.engine.sync(); return d.all(); };
/** Like the plugin: follows signposts, each `to` being a key of `ways`. */
export async function go(d: Device, ways: Record<string, [World, Keys]>, hops = 0): Promise<void> {
  if (hops > 8) throw new Error("goes round in circles");
  d.world.time += 1000;
  try { await d.engine.sync(); } catch (e) {
    if (e instanceof CloudError && e.status === 409) return go(d, ways, hops + 1);
    if (!(e instanceof MovedAway)) throw e;
    const [w, k] = ways[e.to as string]!;
    await d.engine.bequeath(vid(w));
    (d as { world: World }).world = w;
    await d.start(k);
    await go(d, ways, hops + 1);
  }
}
export async function rest(ways: Record<string, [World, Keys]>, ...ds: Device[]) { for (let i = 0; i < 4; i++) for (const d of ds) await go(d, ways); }
export const over = async (into: Side, from: Side, a: World, to: string) => { a.time += 1000; return putInto(into, from, "merger", to, () => a.time); };
export async function third(a: World) {
  const kc = await newKeys("third");
  const c = new World();
  Object.defineProperty(c, "time", { get: () => a.time, set: (v: number) => (a.time = v) });
  c.server.handle("setup", { header: { setup: kc.setup }, blobs: [] });
  const side = (w: World, k: Keys): Side => { const d = new Device(w, "merger"); return { cloud: new Cloud(d.transport, d.now), vault: k.vault }; };
  return { c, kc, side };
}
