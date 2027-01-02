// Two vaults of the same person become one: nothing that was written may be lost, nothing may be there twice
// that was not before, and the devices of the vault that is given up go over without noticing.
import assert from "node:assert/strict";
import test from "node:test";
import { MovedAway } from "../src/core/engine.ts";
import { giveUp, putInto, unite } from "../src/core/unite.ts";
import { go, inCloud, keys, over, rest, rows, settle, sync, third, two, vid } from "./two.ts";
import { Crash, Device, history, type Keys, Offline, World } from "./world.ts";

test("what is missing is added, of two different ones the later stays and the other is in the history for good", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  for (const d of [pc, laptop]) d.put("same.md", "一样的\n");
  pc.put("only a.md", "甲\n");
  laptop.put("文件夹/only b.md", "乙\n");
  laptop.put("picture.png", new Uint8Array(4_000_000).map((_, i) => (i * 7 + (i >> 9)) & 255));
  laptop.put("later here.md", "乙早\n");
  pc.put("later here.md", "甲晚\n");
  pc.put("later there.md", "甲早\n");
  laptop.put("later there.md", "乙晚\n");
  await pc.engine.sync();
  await laptop.engine.sync();
  const before = rows(b);
  const { added, different } = await merge();
  assert.deepEqual([added, different], [2, 2]);
  assert.equal(rows(b), before, "nothing changes in the other vault");
  await settle(a, ka, pc, laptop);
  const { "picture.png": _, ...texts } = pc.all();
  assert.deepEqual(texts, { "later here.md": "甲晚\n", "later there.md": "乙晚\n", "only a.md": "甲\n", "same.md": "一样的\n", "文件夹/only b.md": "乙\n" });
  assert.deepEqual(laptop.all(), pc.all());
  const old = await history(a, ka);
  assert.deepEqual(old.map((h) => [h.path, h.text, h.reason]).sort(), [["later here.md", "乙早\n", "replaced"], ["later there.md", "甲早\n", "replaced"]]);
});

test("notes made from one template stay as many as they were", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  const template = "## Call\n\n- with:\n- about:\n";
  pc.put("Call Anna.md", template);
  for (const who of ["Bob", "Carla", "Dan"]) {
    a.time += 60_000;
    laptop.put(`Call ${who}.md`, template);
  }
  laptop.put("empty.md", "");
  await pc.engine.sync();
  await laptop.engine.sync();
  assert.equal((await merge()).added, 4);
  await settle(a, ka, pc, laptop);
  for (const d of [pc, laptop]) assert.deepEqual(Object.keys(d.all()), ["Call Anna.md", "Call Bob.md", "Call Carla.md", "Call Dan.md", "empty.md"]);
});

test("one note on each side from the same template: made at different times, they are two notes", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  pc.put("Call Anna.md", "## Call\n");
  a.time += 60_000;
  laptop.put("Call Bob.md", "## Call\n");
  await pc.engine.sync();
  await laptop.engine.sync();
  await merge();
  await settle(a, ka, pc, laptop);
  for (const d of [pc, laptop]) assert.deepEqual(Object.keys(d.all()), ["Call Anna.md", "Call Bob.md"]);
});

test("a folder that was tidied up on one side is not there twice, whoever did it and whenever", async () => {
  for (const when of ["before, here", "before, there", "after the merge", "on a device that had not synced"]) {
    const { a, b, ka, device, merge } = await two();
    const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
    for (let i = 0; i < 6; i++) {
      const [path, text] = [`inbox/${i}.md`, `第 ${i} 篇，内容各不相同\n`];
      pc.put(path, text);
      laptop.files.set(path, { ...pc.files.get(path)! }); // a copy, as another tool made it
    }
    await pc.engine.sync();
    await laptop.engine.sync();
    await phone.engine.sync();
    const tidy = async (d: Device) => { for (let i = 0; i < 6; i++) await d.move(`inbox/${i}.md`, `archive/2027/${i}.md`); };
    if (when === "before, here") { await tidy(pc); await pc.engine.sync(); }
    if (when === "before, there") { await tidy(laptop); await laptop.engine.sync(); }
    await merge();
    if (when === "after the merge") { await tidy(pc); await pc.engine.sync(); }
    if (when === "on a device that had not synced") await tidy(phone);
    await settle(a, ka, pc, laptop, phone);
    for (const d of [pc, laptop, phone]) assert.equal(Object.keys(d.all()).length, 6, `${when}: ${Object.keys(d.all())}`);
    assert.deepEqual(laptop.all(), pc.all());
    assert.deepEqual(phone.all(), pc.all());
    if (when !== "before, there") assert.ok(Object.keys(pc.all()).every((p) => p.startsWith("archive")), when);
  }
});

test("edits that a device had not sent yet are merged into the note, not put in its place", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
  laptop.put("n.md", "一\n\n二\n\n三\n");
  await laptop.engine.sync();
  await phone.engine.sync();
  phone.put("n.md", "一\n\n二\n\n三，手机离线时写的\n");
  laptop.put("n.md", "一，笔记本合并前写的\n\n二\n\n三\n");
  await laptop.engine.sync();
  await merge();
  await sync(pc, a, ka);
  pc.put("n.md", "一，笔记本合并前写的\n\n二\n\n三\n\n四，电脑合并后写的\n");
  await settle(a, ka, pc, laptop, phone);
  const all = "一，笔记本合并前写的\n\n二\n\n三，手机离线时写的\n\n四，电脑合并后写的\n";
  for (const d of [pc, laptop, phone]) assert.deepEqual(d.all(), { "n.md": all });
});

test("what is deleted stays deleted, before the devices come over and by them, unless someone went on writing in it", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
  for (const n of ["in both, deleted there", "in both, deleted by the phone", "in both, deleted after", "in both, deleted after but edited"]) {
    pc.put(`${n}.md`, `${n}\n`);
    laptop.files.set(`${n}.md`, { ...pc.files.get(`${n}.md`)! });
  }
  for (const n of ["only b, deleted after", "only b, deleted by the phone", "stays"]) laptop.put(`${n}.md`, `${n}\n`);
  await pc.engine.sync();
  await laptop.engine.sync();
  await phone.engine.sync();
  phone.del("in both, deleted by the phone.md");
  phone.del("only b, deleted by the phone.md");
  phone.put("in both, deleted after but edited.md", "in both, deleted after but edited\n手机又写了\n");
  await merge();
  await sync(pc, a, ka);
  for (const n of ["in both, deleted after", "in both, deleted after but edited", "only b, deleted after"]) pc.del(`${n}.md`);
  await pc.engine.sync();
  await settle(a, ka, phone, laptop, pc);
  for (const d of [pc, laptop, phone]) assert.deepEqual(Object.keys(d.all()), ["in both, deleted after but edited.md", "in both, deleted there.md", "stays.md"]);
});

test("nobody can go on writing in a vault that was given up, except a device that cannot go anywhere else", async () => {
  const { a, b, device, merge } = await two();
  const laptop = await device(b, "laptop");
  laptop.put("n.md", "一\n");
  await laptop.engine.sync();
  await merge();
  const handle = b.server.handle.bind(b.server);
  // An older version does not look at the signpost, and would go on alone without anybody noticing.
  b.server.handle = (op, m) => {
    const r = handle(op, m);
    if (op === "hello") delete (r.header as { moved?: string }).moved;
    return r;
  };
  laptop.put("n.md", "二\n");
  await assert.rejects(laptop.engine.sync(), /another vault now/);
  assert.equal(laptop.text("n.md"), "二\n");
  b.server.handle = handle;
  await assert.rejects(laptop.engine.sync(), (e) => e instanceof MovedAway && e.to === "to a");
  laptop.engine.stays = true;
  await laptop.engine.sync();
  const phone = await device(b, "phone");
  phone.engine.stays = true;
  await phone.engine.sync();
  assert.equal(phone.text("n.md"), "二\n");
  assert.ok(a.time > 0);
});

test("something comes into the other vault while it is read: it is read again", async () => {
  const { a, b, ka, device, sides } = await two();
  const laptop = await device(b, "laptop");
  laptop.put("n.md", "早\n");
  await laptop.engine.sync();
  const [into, from] = sides();
  const first = await unite(into, from, () => a.time);
  laptop.put("n.md", "晚\n");
  await laptop.engine.sync();
  const to = { url: "https://first.example" };
  assert.equal(await giveUp(from, first, "id", to), false);
  assert.ok((await laptop.engine.sync()).errors.length === 0, "nobody is sent away yet");
  const again = await unite(into, from, () => a.time);
  assert.deepEqual([again.added, again.different], [0, 1]);
  assert.equal(await giveUp(from, again, "id", to), true);
  assert.ok(!JSON.stringify(b.server.handle("hello", { header: { marks: [] }, blobs: [] }).header).includes("first.example"), "the cloud cannot read where it leads");
  const pc = await device(a, "pc");
  await pc.engine.sync();
  assert.deepEqual(pc.all(), { "n.md": "晚\n" });
  assert.ok((await history(a, ka)).some((h) => h.text === "早\n"));
});

test("a damaged note stops it with its name, and its vault is not given up", async () => {
  const { a, b, device, merge } = await two();
  const laptop = await device(b, "laptop");
  for (const n of [1, 2, 3]) laptop.put(`${n}.md`, `第${n}篇\n`);
  await laptop.engine.sync();
  const handle = b.server.handle.bind(b.server);
  b.server.handle = (op, m) => {
    const r = handle(op, m);
    if (op === "get") r.blobs[1]!.data = new Uint8Array(40);
    return r;
  };
  await assert.rejects(merge(), (e: Error & { path?: string }) => e.path === "2.md");
  await laptop.engine.sync();
  b.server.handle = handle;
  assert.equal((await merge()).added, 3);
  assert.equal((await device(a, "pc").then(async (d) => { await d.engine.sync(); return d.all(); }))["2.md"], "第2篇\n");
});

test("renaming, deleting and writing at the very moment in which the device goes over", async () => {
  for (const at of ["hello", "get", "changes", "commit"]) for (const world of ["old", "new"]) {
    const { a, b, ka, device, merge } = await two();
    const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
    for (let i = 0; i < 4; i++) {
      pc.put(`${i}.md`, `第 ${i} 篇\n`);
      laptop.files.set(`${i}.md`, { ...pc.files.get(`${i}.md`)! });
    }
    laptop.put("only b.md", "乙\n");
    await pc.engine.sync();
    await laptop.engine.sync();
    await merge();
    let did = false;
    const transport = laptop.transport;
    (laptop as { transport: typeof transport }).transport = async (op, body) => {
      const reply = await transport(op, body);
      if (op === at && !did && (laptop.world === a) === (world === "new")) {
        did = true;
        void laptop.move("1.md", "renamed.md");
        laptop.put("renamed.md", "第 1 篇\n又写了一行\n");
        laptop.del("2.md");
        void laptop.move("only b.md", "文件夹/only b.md");
      }
      return reply;
    };
    await laptop.start((await keys)[1]);
    await laptop.engine.recover();
    await settle(a, ka, laptop, pc);
    if (!did) continue;
    for (const d of [laptop, pc]) assert.deepEqual(d.all(), { "0.md": "第 0 篇\n", "3.md": "第 3 篇\n", "renamed.md": "第 1 篇\n又写了一行\n", "文件夹/only b.md": "乙\n" }, `${at} ${world}`);
  }
});

test("one vault after the other into the same one: of three different versions the latest stays, whatever the order", async () => {
  for (const latest of ["b", "c"]) {
    const { a, b, ka, kb, device } = await two();
    const { c, kc, side } = await third(a);
    const [laptop, mac] = [await device(b, "laptop"), await new Device(c, "mac").start(kc)];
    const write = (d: Device, text: string) => { a.time += 60_000; d.put("n.md", text); };
    if (latest === "b") write(mac, "c\n");
    write(laptop, "b\n");
    if (latest === "c") write(mac, "c\n");
    await laptop.engine.sync();
    await mac.engine.sync();
    await over(side(a, ka), side(b, kb), a, "a");
    await over(side(a, ka), side(c, kc), a, "a");
    assert.deepEqual(await inCloud(a, ka), { "n.md": `${latest}\n` });
    assert.deepEqual((await history(a, ka)).map((h) => h.text), [latest === "b" ? "c\n" : "b\n"]);
  }
});

// -------------------------------------------------------------- found by reviews

for (const hopsAtOnce of [false, true]) test(`B into A into C, phone ${hopsAtOnce ? "was off during both" : "comes over after each"}: unsent edit, unsent rename, unsent deletion`, async () => {
  const { a, b, ka, kb, device } = await two();
  const { c, kc, side } = await third(a);
  const [laptop, phone, mac] = [await device(b, "laptop"), await device(b, "phone"), await new Device(c, "mac").start(kc)];
  const ways: Record<string, [World, Keys]> = { a: [a, ka], c: [c, kc] };
  laptop.put("n.md", "one\n\ntwo\n\nthree\n");
  laptop.put("draft.md", "a long draft\n");
  laptop.put("gone.md", "to be deleted\n");
  await laptop.engine.sync(); await phone.engine.sync();
  mac.put("m.md", "mac\n"); await mac.engine.sync();
  // on the phone, offline
  phone.put("n.md", "one\n\ntwo\n\nthree, phone\n");
  await phone.move("draft.md", "final.md");
  phone.del("gone.md");
  laptop.put("n.md", "one, laptop\n\ntwo\n\nthree\n"); await laptop.engine.sync();
  a.time += 5000;
  phone.files.get("n.md")!.mtime = a.time;
  await over(side(a, ka), side(b, kb), a, "a");
  if (!hopsAtOnce) await go(phone, ways);
  await go(laptop, ways);
  await over(side(c, kc), side(a, ka), a, "c");
  await rest(ways, phone, laptop, mac);
  assert.deepEqual(mac.all(), { "final.md": "a long draft\n", "m.md": "mac\n", "n.md": "one, laptop\n\ntwo\n\nthree, phone\n" });
});

test("the target did not answer for a while: the device went on in its old vault, and goes over after a restart", async () => {
  const { a, b, ka, kb, device, merge } = await two();
  const laptop = await device(b, "laptop");
  laptop.put("n.md", "first version\n");
  await laptop.engine.sync();
  await merge();
  await assert.rejects(laptop.engine.sync(), MovedAway);
  laptop.engine.stays = true; // the plugin: 404 or 401 for 20 seconds
  await laptop.engine.sync();
  a.time += 60_000;
  laptop.put("n.md", "first version\nA WHOLE DAY OF WORK\n");
  await laptop.engine.sync();
  await laptop.start(kb); // Obsidian is opened again; the target answers now
  await rest({ "to a": [a, ka] }, laptop);
  const old = (await history(a, ka)).map((h) => h.text);
  assert.ok((laptop.text("n.md")! + old.join()).includes("A WHOLE DAY"));
});

for (const comes of [false, true]) test(`merge tried twice; in between Untitled is renamed and a new Untitled is made (B's device ${comes ? "comes over" : "is never seen again"})`, async () => {
  const { a, b, ka, device, sides } = await two();
  const laptop = await device(b, "laptop");
  laptop.put("Untitled.md", "idea number one\n");
  await laptop.engine.sync();
  const [into, from] = sides();
  const first = await unite(into, from, () => a.time);
  await laptop.move("Untitled.md", "Idea.md");
  await laptop.engine.sync();
  a.time += 60_000;
  laptop.put("Untitled.md", "something else entirely\n");
  await laptop.engine.sync();
  assert.equal(await giveUp(from, first, vid(a), "to a"), false); // as it happens within one press, too
  const second = await unite(into, from, () => a.time);
  assert.equal(await giveUp(from, second, vid(a), "to a"), true);
  const mine = laptop.all();
  const inA = await inCloud(a, ka);
  if (comes) await rest({ "to a": [a, ka] }, laptop);
  assert.deepEqual(await inCloud(a, ka), mine);
});

test("two devices merge in opposite directions at the same time", async () => {
  const { a, b, ka, kb, device } = await two();
  const { side } = await third(a);
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  pc.put("a.md", "a\n"); laptop.put("b.md", "b\n");
  await pc.engine.sync(); await laptop.engine.sync();
  const [A, B, A2, B2] = [side(a, ka), side(b, kb), side(a, ka), side(b, kb)];
  const done = await Promise.allSettled([putInto(A, B, "pc", "a", () => a.time), putInto(B2, A2, "laptop", "b", () => a.time)]);
  assert.ok(done.filter((d) => d.status === "fulfilled").length <= 1, "never both");
  if (done.every((d) => d.status === "rejected")) await putInto(A, B, "pc", "a", () => a.time);
  await assert.doesNotReject(go(pc, { a: [a, ka], b: [b, kb] }));
});

test("two notes whose names were swapped in one of the vaults", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  laptop.put("one.md", "text X\n"); a.time += 60_000; laptop.put("two.md", "text Y\n");
  pc.files.set("one.md", { ...laptop.files.get("two.md")! }); pc.files.set("two.md", { ...laptop.files.get("one.md")! });
  await pc.engine.sync(); await laptop.engine.sync();
  await merge();
  await rest({ "to a": [a, ka] }, pc, laptop);
  assert.equal(new Set(Object.values(pc.all())).size, 2);
});

test("the signpost was placed, the label got lost, all go on working, and the button is pressed again", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop] = [await device(a, "pc"), await device(b, "laptop")];
  laptop.put("plan.md", "the plan\n"); laptop.put("old stuff.md", "old\n"); pc.put("x.md", "x\n");
  pc.files.set("plan.md", { ...laptop.files.get("plan.md")! });
  await pc.engine.sync(); await laptop.engine.sync();
  await merge();
  const ways: Record<string, [World, Keys]> = { "to a": [a, ka] };
  await rest(ways, pc, laptop);
  await pc.move("plan.md", "Projects/plan.md");
  pc.put("Projects/plan.md", "the plan\nwith more\n");
  pc.del("old stuff.md");
  await rest(ways, pc, laptop);
  const before = pc.all();
  await merge();
  await rest(ways, pc, laptop);
  assert.deepEqual(pc.all(), before);
});

test("name differs only in case between the vaults, and the phone had deleted it without having sent that", async () => {
  const { a, b, ka, device, merge } = await two();
  const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
  laptop.put("note.md", "n\n"); pc.files.set("Note.md", { ...laptop.files.get("note.md")! });
  await pc.engine.sync(); await laptop.engine.sync(); await phone.engine.sync();
  phone.del("note.md");
  await merge();
  await rest({ "to a": [a, ka] }, phone, laptop, pc);
});

test("half-written and locked while the device goes over", async () => {
  for (const paired of [false, true]) {
    const { a, b, ka, kb, device, merge } = await two();
    const [pc, laptop, phone] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone")];
    laptop.put("n.md", "first version, quite long, so that it can be cut\n");
    if (paired) pc.files.set("n.md", { ...laptop.files.get("n.md")! });
    await pc.engine.sync(); await laptop.engine.sync(); await phone.engine.sync();
    a.time += 60_000;
    laptop.put("n.md", "second version, longer than the first one, so that it can be cut as well\n");
    await laptop.engine.sync();
    phone.trouble = (w) => { if (w === "write") throw new Crash("killed"); };
    await phone.engine.sync().catch(() => {});
    const torn = phone.text("n.md");
    await merge();
    await phone.start(kb);
    phone.trouble = (w) => { if (w === "write") throw new Error("locked"); };
    await go(phone, { "to a": [a, ka] });
    const mid = phone.text("n.md");
    phone.trouble = () => {};
    await rest({ "to a": [a, ka] }, phone, pc, laptop);
    assert.deepEqual(pc.all(), { "n.md": "second version, longer than the first one, so that it can be cut as well\n" });
  }
});

const copy = (from: Device, to: Device, p: string, q = p) => to.files.set(q, { ...from.files.get(p)! });

test("three copies of one vault, one press: the newest version of a note has to stay", async () => {
  const { a, b, ka, kb, device } = await two();
  const { c, kc, side } = await third(a);
  const [pc, phone, old] = [await device(a, "pc"), await device(b, "phone"), await new Device(c, "old laptop").start(kc)];
  pc.put("n.md", "January\n"); pc.put("x.md", "x\n");
  a.time += 60_000; old.put("n.md", "January\nFebruary\n"); old.put("only b and c.md", "old\n");
  a.time += 60_000; phone.put("n.md", "January\nFebruary\nMarch, the newest\n"); phone.put("only b and c.md", "old\nand new\n");
  await pc.engine.sync(); await phone.engine.sync(); await old.engine.sync();
  await over(side(a, ka), side(b, kb), a, "a");
  await over(side(a, ka), side(c, kc), a, "a");
  await rest({ a: [a, ka] }, pc, phone, old);
  assert.match(pc.text("n.md")!, /March/);
});

test("the same long after: a vault was put in once, later an old copy is put in", async () => {
  const { a, b, ka, kb, device } = await two();
  const { c, kc, side } = await third(a);
  const [pc, old] = [await device(a, "pc"), await new Device(c, "old").start(kc)];
  pc.put("x.md", "x\n"); await pc.engine.sync();
  for (let i = 0; i < 5; i++) old.put(`${i}.md`, `${i} as it was last year\n`);
  await old.engine.sync();
  a.time += 1e9;
  const laptop = await device(b, "laptop");
  for (let i = 0; i < 5; i++) laptop.put(`${i}.md`, `${i} as it was last year\nand this year\n`);
  await laptop.engine.sync();
  await over(side(a, ka), side(b, kb), a, "a");
  await rest({ a: [a, ka] }, pc, laptop);
  a.time += 1e9;
  await over(side(a, ka), side(c, kc), a, "a");
  await rest({ a: [a, ka] }, pc, laptop, old);
  const stale = Object.entries(pc.all()).filter(([p, t]) => p !== "x.md" && !t.includes("this year"));
  assert.equal(stale.length, 0);
});

test("first press B into C cut off, then all into A: C has old names and old text of B's notes", async () => {
  const { a, b, ka, kb, device } = await two();
  const { c, kc, side } = await third(a);
  const [pc, laptop, mac] = [await device(a, "pc"), await device(b, "laptop"), await new Device(c, "mac").start(kc)];
  pc.put("x.md", "x\n"); mac.put("y.md", "y\n");
  laptop.put("draft.md", "draft\n"); laptop.put("n.md", "one\n");
  await pc.engine.sync(); await laptop.engine.sync(); await mac.engine.sync();
  await unite(side(c, kc), side(b, kb), () => a.time); // killed before the signpost
  a.time += 60_000;
  await laptop.move("draft.md", "Articles/final.md"); laptop.put("n.md", "one\ntwo, written later\n");
  await laptop.engine.sync();
  await over(side(a, ka), side(b, kb), a, "a");
  await over(side(a, ka), side(c, kc), a, "a");
  await rest({ a: [a, ka] }, pc, laptop, mac);
  assert.deepEqual(pc.all(), { "Articles/final.md": "draft\n", "n.md": "one\ntwo, written later\n", "x.md": "x\n", "y.md": "y\n" });
});

for (const [n, what] of [[150, "shift"], [260, "shift"], [260, "folder"], [1700, "folder"]] as const) test(`${n} notes renamed between two tries: ${what}`, async () => {
  const { a, b, ka, device, sides, merge } = await two();
  const [into, from] = sides();
  const laptop = await device(b, "laptop");
  const num = (i: number) => String(i).padStart(4, "0");
  for (let i = 0; i < n; i++) laptop.put(`c/${num(i)}.md`, `chapter ${i}\n`);
  await laptop.engine.sync();
  await unite(into, from, () => a.time);
  if (what === "shift") for (let i = n - 1; i >= 0; i--) await laptop.move(`c/${num(i)}.md`, `c/${num(i + 1)}.md`);
  else for (let i = 0; i < n; i++) await laptop.move(`c/${num(i)}.md`, `d/${num(i)}.md`);
  for (let i = 0; i < 4; i++) await laptop.engine.sync();
  const said: string[] = [];
  for (let press = 0; press < 4; press++) { const r = await merge().then(() => "done", (e: Error) => e.message); said.push(r); if (r === "done") break; }
  const inA = Object.keys(await inCloud(a, ka));
  assert.equal(said.at(-1), "done");
});

test("later: what a device did in the old vault after it was given up", async () => {
  const { a, b, ka, kb, device, merge } = await two();
  const [laptop, tablet, pc] = [await device(b, "laptop"), await device(b, "tablet"), await device(a, "pc")];
  for (const n of ["edit", "rename", "both", "delete", "offline delete", "offline rename", "offline edit", "untouched", "pc too"]) laptop.put(`${n}.md`, `${n} one\n\n${n} two\n`);
  await laptop.engine.sync(); await tablet.engine.sync();
  await merge();
  a.time += 60_000;
  await go(pc, {}); pc.put("pc too.md", "pc too one, pc\n\npc too two\n"); await pc.engine.sync();
  laptop.engine.stays = true;
  await laptop.engine.sync();
  a.time += 60_000;
  laptop.put("edit.md", laptop.text("edit.md")! + "\nLAPTOP1\n");
  laptop.put("pc too.md", laptop.text("pc too.md")! + "\nLAPTOP2\n");
  await laptop.move("rename.md", "renamed.md");
  await laptop.move("both.md", "both renamed.md"); laptop.put("both renamed.md", laptop.text("both renamed.md")! + "\nLAPTOP3\n");
  laptop.del("delete.md"); laptop.put("new.md", "LAPTOP4\n");
  await laptop.engine.sync();
  for (const n of ["offline delete", "offline rename", "offline edit"]) laptop.put(`${n}.md`, laptop.text(`${n}.md`)! + `\nLAPTOP5 ${n}\n`);
  await laptop.engine.sync();
  laptop.del("offline delete.md"); await laptop.move("offline rename.md", "offline renamed.md");
  laptop.put("offline edit.md", laptop.text("offline edit.md")! + "\nLAPTOP6\n");
  tablet.put("edit.md", tablet.text("edit.md")! + "\nTABLET\n");
  await laptop.start(kb);
  await rest({ "to a": [a, ka] }, laptop, tablet, pc);
  const all = JSON.stringify(pc.all()) + JSON.stringify((await history(a, ka)).map((h) => h.text));
  assert.deepEqual(laptop.all(), pc.all()); assert.deepEqual(tablet.all(), pc.all());
});

test("two hops at once, killed at every step", async () => {
  const wrong: string[] = []; let steps = 0;
  for (let k = 1; k < 400; k++) {
    const { a, b, ka, kb, device } = await two();
    const { c, kc, side } = await third(a);
    const [pc, laptop, phone, mac] = [await device(a, "pc"), await device(b, "laptop"), await device(b, "phone"), await new Device(c, "mac").start(kc)];
    for (const n of ["e", "r", "d", "s1", "s2"]) { laptop.put(`${n}.md`, `${n} one\n\n${n} two\n\n${n} three\n`); copy(laptop, pc, `${n}.md`); }
    laptop.put("only r.md", "only r\n"); laptop.put("Case.md", "case\n"); copy(laptop, mac, "Case.md", "case.md"); copy(laptop, mac, "s1.md", "elsewhere/s1.md"); copy(laptop, mac, "d.md", "D other name.md");
    await pc.engine.sync(); await laptop.engine.sync(); await phone.engine.sync(); await mac.engine.sync();
    a.time += 60_000;
    phone.put("e.md", phone.text("e.md")! + "\nphone\n");
    for (const p of ["r.md", "only r.md"]) { await phone.move(p, `f/${p}`); phone.put(`f/${p}`, phone.text(`f/${p}`)! + "\nphone\n"); }
    phone.del("d.md"); phone.del("Case.md");
    await phone.move("s1.md", "tmp.md"); await phone.move("s2.md", "s1.md"); await phone.move("tmp.md", "s2.md");
    await over(side(a, ka), side(b, kb), a, "a");
    await go(pc, { a: [a, ka] }); pc.put("e.md", pc.text("e.md")!.replace("e one", "e one, pc")); await pc.engine.sync();
    await over(side(c, kc), side(a, ka), a, "c");
    const ways: Record<string, [World, Keys]> = { a: [a, ka], c: [c, kc] };
    const keyOf = () => (phone.world === a ? ka : phone.world === b ? kb : kc);
    let n = 0, dead = false, hit = false;
    const kill = (w: string) => { if (dead) throw new Crash("already dead"); if (++n === k) { dead = true; throw new Crash(w); } };
    const start = phone.start.bind(phone);
    phone.start = async (keys?: Keys) => { await start(keys); const e = phone.engine as any; const { save } = e.state; e.state = { ...e.state, save: async (x: unknown) => { kill("before"); await save(x); kill("after"); } }; return phone; };
    phone.trouble = (w) => { if (w !== "other") kill(w); };
    await phone.start(kb);
    try { await go(phone, ways); } catch (e) { if (!(e instanceof Crash)) throw new Error(`step ${k}`, { cause: e }); hit = true; }
    phone.trouble = () => {}; phone.start = start;
    await phone.start(keyOf()); await phone.engine.recover();
    await rest(ways, phone, pc, laptop, mac);
    const t = (p: string) => mac.text(p) ?? "";
    const same = [pc, phone, laptop].every((d) => JSON.stringify(d.all()) === JSON.stringify(mac.all()));
    const ok = same && /one, pc[^]*phone/.test(t("e.md")) && /phone/.test(t("f/r.md")) && /phone/.test(t("f/only r.md")) && /^s2 one/.test(t("s1.md")) && Object.values(mac.all()).filter((x) => x.startsWith("s1 one")).length === 1 && Object.keys(mac.all()).length === 5;
    if (!ok) wrong.push(`${k}: same ${same} ${JSON.stringify(mac.all())}`);
    steps = k;
    if (!hit) break;
  }
  assert.equal(wrong.length, 0);
});

for (const what of ["shift in any order", "circle"]) test(`260 names, ${what}`, async () => {
  const { a, b, device, sides, merge } = await two();
  const [into, from] = sides(); const laptop = await device(b, "laptop"); const n = 260;
  for (let i = 0; i < n; i++) laptop.put(`c/${(i * 97) % n}.md`, `chapter ${(i * 97) % n}\n`);
  await laptop.engine.sync();
  await unite(into, from, () => a.time);
  if (what === "circle") await laptop.move(`c/${n - 1}.md`, "c/tmp.md");
  for (let i = n - (what === "circle" ? 2 : 1); i >= 0; i--) await laptop.move(`c/${i}.md`, `c/${i + 1}.md`);
  if (what === "circle") await laptop.move("c/tmp.md", "c/0.md");
  for (let i = 0; i < 4; i++) await laptop.engine.sync();
  const inB = await inCloud(b, (await keys)[1]);
  const said: string[] = [];
  for (let press = 0; press < 3; press++) { const r = await merge().then(() => "done", (e: Error) => e.message); said.push(r); if (r === "done") break; }
  const inA = await inCloud(a, (await keys)[0]);
  assert.equal(said.at(-1), "done");
});

const SEEDS = Number(process.env.SEEDS ?? 40);
const SEED = Number(process.env.SEED ?? 1);
test(`${SEEDS} random pairs of vaults with two devices each, working on all the time, with lost connections and killed apps`, async () => {
  const sum = { offline: 0, killed: 0, added: 0, different: 0, moved: 0, edits: 0, words: 0, over: 0 };
  for (let seed = SEED; seed < SEED + SEEDS; seed++) {
    let x = seed;
    const random = (n: number) => { // mulberry32
      let r = (x = (x + 0x6d2b79f5) | 0);
      r = Math.imul(r ^ (r >>> 15), r | 1);
      r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
      return ((r ^ (r >>> 14)) >>> 0) % n;
    };
    const { a, b, ka, kb, device, merge } = await two();
    let word = 0;
    const words = new Set<string>();
    const text = () => Array.from({ length: 1 + random(3) }, () => { const w = `w${seed}x${word++}`; words.add(w); return w; }).join(" ") + "\n";
    const all = [await device(a, "pc"), await device(a, "phone", 3600_000), await device(b, "laptop", -1800_000), await device(b, "tablet")];
    // Both began as copies of the same notes. The first line of a note tells which one it is.
    for (let i = 0; i < 10; i++) {
      const s = `note${seed}n${i}\n\n${text()}`;
      all[0]!.put(`${"abc"[i % 3]}/${i}.md`, s);
      all[2]!.put(`${"abc"[i % 3]}/${i}.md`, s);
      all[2]!.files.get(`${"abc"[i % 3]}/${i}.md`)!.mtime = all[0]!.files.get(`${"abc"[i % 3]}/${i}.md`)!.mtime - 3600_000 / 2;
    }
    let n = 10;
    let quiet = true;
    const home = new Map(all.map((d) => [d, d.world]));
    const act = async (d: Device) => {
      const paths = [...d.files.keys()];
      const path = paths[random(paths.length)];
      const what = random(10);
      if (path === undefined || what === 0) d.put(`${"abc"[random(3)]}/${n}.md`, `note${seed}n${n++}\n\n${text()}`);
      else if (what === 1) {
        const to = `${"abc"[random(3)]}/moved ${n++}.md`;
        sum.moved++;
        await d.move(path, to).catch(() => {});
      } else {
        sum.edits++;
        d.put(path, `${d.text(path)!}\n${text()}`);
      }
    };
    const trouble = (where: string) => {
      if (quiet) return;
      if (where === "request" || where === "reply") { if (random(16) === 0) { sum.offline++; throw new Offline("no connection"); } }
      else if (random(120) === 0) { sum.killed++; throw new Crash("killed"); }
    };
    /** Opening the app reads first what it remembers. */
    const restart = async (d: Device) => {
      await d.start(d.world === a ? ka : kb);
      const was = quiet;
      quiet = true;
      await d.engine.recover();
      quiet = was;
    };
    const safely = async (d: Device, work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (e) {
        if (e instanceof Crash) await restart(d);
        else if (!(e instanceof Offline)) throw new Error(`seed ${seed}`, { cause: e });
      }
    };
    for (const d of all) d.trouble = trouble;
    for (const d of all) await sync(d, a, ka);
    let isMerged = false;
    let copies = new Map<string, number>();
    const count = (d: Device) => {
      const out = new Map<string, number>();
      for (const t of Object.values(d.all())) for (const m of new Set(t.match(/note\d+n\d+/g))) out.set(m, (out.get(m) ?? 0) + 1);
      return out;
    };
    for (let round = 0; round < 60 || !isMerged; round++) {
      quiet = round > 90;
      const d = all[random(4)]!;
      a.time += random(40_000);
      if (random(3) > 0) await act(d);
      else await safely(d, () => sync(d, a, ka));
      if (round > 15 && !isMerged && random(4) === 0) {
        try {
          const r = await merge(trouble);
          [sum.added, sum.different, isMerged] = [sum.added + r.added, sum.different + r.different, true];
          const look = new Device(a, "look");
          const was = quiet;
          quiet = true;
          await look.start(ka);
          await look.engine.sync();
          copies = count(look);
          quiet = was;
        } catch (e) {
          if (!(e instanceof Offline) && !(e instanceof Crash)) throw new Error(`seed ${seed}`, { cause: e });
        }
      }
    }
    quiet = true;
    for (const d of all) if (d.world !== home.get(d)) sum.over++;
    for (const d of all) await restart(d);
    await settle(a, ka, ...all);
    for (const d of all) assert.deepEqual(d.all(), all[0]!.all(), `seed ${seed}: ${d.name} differs`);
    for (const d of all) assert.equal(d.world, a);
    const there = new Set((Object.values(all[0]!.all()).join(" ") + (await history(a, ka)).map((h) => h.text).join(" ")).match(/w\d+x\d+/g));
    for (const w of words) assert.ok(there.has(w), `seed ${seed}: ${w} is lost`);
    for (const [note, now] of count(all[0]!)) assert.ok(now <= Math.max(1, copies.get(note) ?? 1), `seed ${seed}: ${note} is there ${now} times, after the merge it was ${copies.get(note)}`);
    sum.words += words.size;
  }
  console.log(`    ${JSON.stringify(sum)}`);
  for (const [k, v] of Object.entries(sum)) assert.ok(v > 0, `${k} never happened`);
});
