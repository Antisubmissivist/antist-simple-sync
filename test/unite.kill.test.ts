// A device is killed at every single step while it goes over from one vault to another.
import assert from "node:assert/strict";
import test from "node:test";
import { MovedAway } from "../src/core/engine.ts";
import { keys, over, rest, sync, two, vid } from "./two.ts";
import { Crash, World } from "./world.ts";

test("killed at every single step while it goes over, with unsent edit, rename, deletion, swap and a pending change", async () => {
  const wrong: string[] = []; let steps = 0;
  for (let k = 1; k < 400; k++) {
    const { a, b, ka, kb, device, merge } = await two();
    const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
    for (const n of ["e", "r", "d", "s1", "s2", "pending"]) { laptop.put(`${n}.md`, `${n} one\n\n${n} two\n\n${n} three\n`); pc.files.set(`${n}.md`, { ...laptop.files.get(`${n}.md`)! }); }
    for (const n of ["e", "r", "d", "gone there"]) laptop.put(`only ${n}.md`, `only ${n} one\n\ntwo\n\nthree\n`);
    await pc.engine.sync(); await laptop.engine.sync(); await phone.engine.sync();
    a.time += 60_000;
    laptop.put("pending.md", "pending one, laptop\n\npending two\n\npending three\n");
    laptop.del("only gone there.md");
    await laptop.engine.sync();
    await merge();
    for (const p of ["", "only "]) {
      phone.put(`${p}e.md`, phone.text(`${p}e.md`)! + "\nedited by the phone\n");
      await phone.move(`${p}r.md`, `folder/${p}r.md`);
      phone.put(`folder/${p}r.md`, phone.text(`folder/${p}r.md`)! + "\nrenamed and edited\n");
      phone.del(`${p}d.md`);
    }
    await phone.move("s1.md", "tmp.md"); await phone.move("s2.md", "s1.md"); await phone.move("tmp.md", "s2.md");
    phone.put("pending.md", "pending one\n\npending two\n\npending three, phone\n");
    pc.put("e.md", "e one, pc\n\ne two\n\ne three\n"); await pc.engine.sync();
    let n = 0, dead = false;
    const arm = () => {
      const e = phone.engine as any; const { save } = e.state;
      e.state = { ...e.state, save: async (c: unknown) => { if (dead) throw new Crash("already dead"); if (++n === k) { dead = true; throw new Crash("killed before"); } await save(c); if (++n === k) { dead = true; throw new Crash("killed after"); } } };
    };
    phone.trouble = (w) => { if (w === "other") return; if (++n === k) { dead = true; throw new Crash("killed"); } };
    arm();
    let hit = false;
    try { try { await phone.engine.sync(); } catch (e) {
      if (!(e instanceof MovedAway)) throw e;
      await phone.engine.bequeath(vid(a)); (phone as { world: World }).world = a; await phone.start(ka); arm(); await phone.engine.sync();
    } } catch (e) { if (!(e instanceof Crash)) throw new Error(`step ${k}`, { cause: e }); hit = true; }
    phone.trouble = () => {};
    await phone.start(phone.world === a ? ka : kb); await phone.engine.recover();
    await rest({ "to a": [a, ka] }, phone, pc, laptop);
    const t = (p: string) => pc.text(p) ?? "";
    const ok = JSON.stringify(pc.all()) === JSON.stringify(phone.all()) && JSON.stringify(pc.all()) === JSON.stringify(laptop.all())
      && Object.keys(pc.all()).join() === "e.md,folder/only r.md,folder/r.md,only e.md,pending.md,s1.md,s2.md"
      && /one, pc[^]*edited by the phone/.test(t("e.md")) && /edited by the phone/.test(t("only e.md")) && /renamed and/.test(t("folder/r.md")) && /renamed and/.test(t("folder/only r.md"))
      && /laptop[^]*phone/.test(t("pending.md")) && /^s2 one/.test(t("s1.md")) && /^s1 one/.test(t("s2.md"));
    if (!ok) wrong.push(`${k}: ${JSON.stringify(pc.all())}`);
    steps = k;
    if (!hit) break;
  }
  console.log("   K steps", steps, "wrong", wrong.length, wrong.slice(0, 4));
});
