// Two vaults, and with CHAIN=1 three, with names used again, swaps and torn writes.
import assert from "node:assert/strict";
import test from "node:test";
import { Cloud } from "../src/core/cloud.ts";
import { giveUp, type Side, unite } from "../src/core/unite.ts";
import { go, inCloud, keys, over, rest, sync, third, two, vid } from "./two.ts";
import { Crash, Device, history, type Keys, newKeys, Offline, World } from "./world.ts";

for (const n of [0]) test("U3x outcomes of U3 over 40 runs", async () => {
  const seen = new Map<string, number>();
  for (let i = 0; i < 40; i++) {
    const { a, b, ka, device, sides } = await two();
    const laptop = await device(b, "laptop");
    laptop.put("Untitled.md", "idea number one\n");
    await laptop.engine.sync();
    const [into, from] = sides();
    await unite(into, from, () => a.time);
    await laptop.move("Untitled.md", "Idea.md"); await laptop.engine.sync();
    a.time += 60_000;
    laptop.put("Untitled.md", "something else entirely\n"); await laptop.engine.sync();
    await giveUp(from, await unite(into, from, () => a.time), vid(a), "to a");
    await rest({ "to a": [a, ka] }, laptop);
    const k = JSON.stringify(await inCloud(a, ka));
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  console.log("   U3x:", n, seen);
});

const SEEDS = Number(process.env.SEEDS ?? 40), SEED = Number(process.env.SEED ?? 1);
const CHAIN = process.env.CHAIN === "1";
test("random with names used again, swaps, torn writes" + (CHAIN ? " and a chain" : ""), async () => {
  const bad: string[] = [];
  const sum = { offline: 0, killed: 0, torn: 0, dup: 0, words: 0 };
  const kc = await newKeys("third");
  for (let seed = SEED; seed < SEED + SEEDS; seed++) {
    let x = seed;
    const random = (n: number) => { let r = (x = (x + 0x6d2b79f5) | 0); r = Math.imul(r ^ (r >>> 15), r | 1); r ^= r + Math.imul(r ^ (r >>> 7), r | 61); return ((r ^ (r >>> 14)) >>> 0) % n; };
    const { a, b, ka, kb, device } = await two();
    const c = new World();
    Object.defineProperty(c, "time", { get: () => a.time, set: (v: number) => (a.time = v) });
    c.server.handle("setup", { header: { setup: kc.setup }, blobs: [] });
    const ways: Record<string, [World, Keys]> = { a: [a, ka], c: [c, kc] };
    const keyOf = (w: World) => (w === a ? ka : w === b ? kb : kc);
    let word = 0; const words = new Set<string>();
    const text = () => Array.from({ length: 1 + random(3) }, () => { const w = `w${seed}x${word++}`; words.add(w); return w; }).join(" ") + "\n";
    const all = [await device(a, "pc"), await device(a, "phone", 3600_000), await device(b, "laptop", -1800_000), await device(b, "tablet")];
    if (CHAIN) all.push(await new Device(c, "mac").start(kc));
    for (let i = 0; i < 6; i++) { const s = `note${i}\n\n${text()}`; all[0]!.put(`a/${i}.md`, s); all[2]!.put(`a/${i}.md`, s); all[2]!.files.get(`a/${i}.md`)!.mtime = all[0]!.files.get(`a/${i}.md`)!.mtime - 1800_000; }
    let quiet = true;
    const name = () => `a/${random(10)}.md`;
    const act = async (d: Device) => {
      const paths = [...d.files.keys()].filter((p) => !/moving/.test(p));
      const path = paths[random(paths.length)];
      const what = random(10);
      if (path === undefined || what < 2) { const n = name(); if (!d.files.has(n)) d.put(n, `new${seed}x${word}\n\n${text()}`); }
      else if (what < 4) { const to = name(); if (!d.files.has(to)) await d.move(path, to).catch(() => {}); }
      else if (what === 4 && paths.length > 1) { // swap two names
        const q = paths[random(paths.length)]!; if (q !== path) { await d.move(path, "a/tmp.md").catch(() => {}); await d.move(q, path).catch(() => {}); await d.move("a/tmp.md", q).catch(() => {}); } }
      else d.put(path, `${d.text(path)!}\n${text()}`);
    };
    const trouble = (where: string) => {
      if (quiet) return;
      if (where === "request" || where === "reply") { if (random(16) === 0) { sum.offline++; throw new Offline("no connection"); } }
      else if (random(100) === 0) { sum.killed++; if (where === "write") sum.torn++; throw new Crash("killed"); }
    };
    const restart = async (d: Device) => { await d.start(keyOf(d.world)); const was = quiet; quiet = true; await d.engine.recover(); quiet = was; };
    const safely = async (d: Device, work: () => Promise<unknown>) => { try { await work(); } catch (e) { if (e instanceof Crash) await restart(d); else if (!(e instanceof Offline)) throw new Error(`seed ${seed}`, { cause: e }); } };
    for (const d of all) d.trouble = trouble;
    for (const d of all) await go(d, ways);
    const side = (w: World): Side => { const d = new Device(w, "merger"); d.trouble = trouble; return { cloud: new Cloud(d.transport, d.now), vault: keyOf(w).vault }; };
    let merged = 0; const want = CHAIN ? 2 : 1;
    for (let round = 0; round < 70 || merged < want; round++) {
      quiet = round > 120;
      const d = all[random(all.length)]!;
      a.time += random(40_000);
      if (random(3) > 0) await act(d); else await safely(d, () => go(d, ways));
      if (round > 15 && merged < want && random(5) === 0) {
        try { await over(side(merged === 0 ? a : c), side(merged === 0 ? b : a), a, merged === 0 ? "a" : "c"); merged++; }
        catch (e) { if (!(e instanceof Offline) && !(e instanceof Crash)) throw new Error(`seed ${seed}`, { cause: e }); }
      }
    }
    quiet = true;
    for (const d of all) await restart(d);
    try {
      await rest(ways, ...all); await rest(ways, ...all);
      const end = CHAIN ? c : a;
      const r = all[0]!.all();
      for (const d of all) { if (JSON.stringify(d.all()) !== JSON.stringify(r)) bad.push(`${seed}: ${d.name} differs: ${JSON.stringify(Object.keys(d.all()))} / ${JSON.stringify(Object.keys(r))}`); if (d.world !== end) bad.push(`${seed}: ${d.name} elsewhere`); }
      const there = new Set((Object.values(r).join(" ") + (await history(end, keyOf(end))).map((h) => h.text).join(" ") + (CHAIN ? (await history(a, ka)).map((h) => h.text).join(" ") : "") + (await history(b, kb)).map((h) => h.text).join(" ")).match(/w\d+x\d+/g));
      for (const w of words) if (!there.has(w)) bad.push(`${seed}: ${w} is lost`);
      sum.words += words.size;
      if (Object.keys(r).some((p) => / \d\.md/.test(p))) sum.dup++;
      if (Object.keys(r).some((p) => /moving/.test(p))) bad.push(`${seed}: parked ${Object.keys(r)}`);
    } catch (e) { bad.push(`${seed}: ${(e as Error).message}`); }
  }
  console.log("   F", JSON.stringify(sum), bad.slice(0, 12), bad.length);
});
