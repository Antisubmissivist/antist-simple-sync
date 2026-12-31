// Every way to lose or double text that an independent review found, kept so that none comes back.
import assert from "node:assert/strict";
import test from "node:test";
import { KeyChanged } from "../src/core/crypto.ts";
import type { Op } from "../src/core/wire.ts";
import { Store } from "../server/store.ts";
import { Crash, Device, history, newKeys, Offline, sqlite, World } from "./world.ts";

async function pair(): Promise<[World, Device, Device]> {
  const w = new World();
  return [w, await new Device(w, "pc").start(), await new Device(w, "phone").start()];
}
async function settle(w: World, ...devices: Device[]): Promise<void> {
  for (const d of [...devices, ...devices]) {
    w.time += 1000;
    const r = await d.engine.sync();
    assert.deepEqual([r.errors, r.waiting], [[], []]);
  }
}
const everything = async (w: World, ...devices: Device[]) => JSON.stringify([devices.map((d) => d.all()), await history(w)]);
/** The server does what it was asked, but the answer to `op` never arrives. */
async function loseAnswer(d: Device, op: Op): Promise<void> {
  const real = d.transport;
  let losing = true;
  d.transport = async (o, body) => {
    const reply = await real(o, body);
    if (o === op && losing) throw new Offline("lost");
    return reply;
  };
  await d.start();
  await assert.rejects(d.engine.sync(), Offline);
  losing = false;
}
const week = (note: string) => `# 本周\n- [ ] 健身\n- [ ] 读书\n- [ ] 给妈妈打电话\n- [ ] 写周报\n备注：${note}\n`;

test("names shifted here, one of the notes deleted there: no note takes the place of another", async () => {
  for (const [x, y] of [["钥匙在邻居那里", "下周三牙医"], [week("钥匙在邻居那里"), week("下周三牙医")]] as const) {
    const [w, a, b] = await pair();
    a.put("上周.md", x);
    a.put("本周.md", y);
    await settle(w, a, b);
    await a.move("上周.md", "归档.md");
    await a.move("本周.md", "上周.md");
    b.files.delete("上周.md");
    await settle(w, a, b);
    assert.deepEqual([a.all(), b.all()], [{ "上周.md": y, "归档.md": x }, { "上周.md": y, "归档.md": x }]);
  }
});

test("the answer to an upload is lost: nothing doubles, nothing comes back", async () => {
  type Next = [name: string, act: (d: Device) => unknown, want: Record<string, string>];
  const cases: Next[] = [
    ["goes on typing", (d) => d.put("n.md", "标题\n今天去公园散步"), { "n.md": "标题\n今天去公园散步" }],
    ["deletes the new line", (d) => d.put("n.md", "标题\n"), { "n.md": "标题\n" }],
    ["deletes the note", (d) => d.files.delete("n.md"), {}],
    ["renames the note", (d) => d.move("n.md", "会议.md"), { "会议.md": "标题\n今天去" }],
    ["does nothing", () => {}, { "n.md": "标题\n今天去" }],
  ];
  for (const isNew of [false, true]) {
    for (const restart of [false, true]) {
      for (const [name, act, want] of cases) {
        const [w, a, b] = await pair();
        if (!isNew) a.put("n.md", "标题\n");
        await settle(w, a, b);
        a.put("n.md", "标题\n今天去");
        await loseAnswer(a, "commit");
        if (restart) {
          await a.start();
          await a.engine.recover();
        }
        await act(a);
        await settle(w, a, b);
        assert.deepEqual([a.all(), b.all()], [want, want], `${name}, new=${isNew}, restart=${restart}`);
      }
    }
  }
});

test("the answer is lost and the other device continues the line", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "标题\n");
  await settle(w, a, b);
  a.put("n.md", "标题\n今天去");
  await loseAnswer(a, "commit");
  await b.engine.sync();
  b.put("n.md", "标题\n今天去公园");
  await b.engine.sync();
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [{ "n.md": "标题\n今天去公园" }, { "n.md": "标题\n今天去公园" }]);
});

test("a commit that arrives after the device was told it never did has no effect", async () => {
  const [w, a, b] = await pair();
  const real = a.transport;
  let late: (() => Promise<unknown>) | null = null;
  a.transport = async (op, body) => {
    if (op !== "commit" || late !== null) return real(op, body);
    late = () => real(op, body);
    throw new Offline("still on its way");
  };
  await a.start();
  a.put("n.md", "第一版");
  await assert.rejects(a.engine.sync(), Offline);
  a.put("n.md", "第二版");
  await settle(w, a, b);
  await late!();
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [{ "n.md": "第二版" }, { "n.md": "第二版" }]);
});

test("renamed twice before a sync, edited on both sides: still one note", async () => {
  const [w, a, b] = await pair();
  a.put("旧.md", "一\n");
  await settle(w, a, b);
  await a.move("旧.md", "中.md");
  await a.move("中.md", "新.md");
  a.put("新.md", "一\n电脑\n");
  b.put("旧.md", "一\n手机\n");
  await settle(w, b, a);
  assert.deepEqual(Object.keys(a.all()), ["新.md"]);
  assert.match(a.text("新.md")!, /电脑/);
  assert.match(a.text("新.md")!, /手机/);
});

function rewindable(w: World) {
  let sql = sqlite();
  w.server = new Store(sql, () => w.time);
  const tables = ["kv", "entry", "blob", "staged", "history", "done"];
  type Rows = Record<string, never>[];
  return {
    save: () => tables.map((t): [string, Rows] => [t, sql.run(`SELECT * FROM ${t}`)]),
    restore: (saved: [string, Rows][]) => {
      sql = sqlite();
      w.server = new Store(sql, () => w.time);
      for (const [t, rows] of saved) {
        sql.run(`DELETE FROM ${t}`);
        for (const row of rows) sql.run(`INSERT INTO ${t} VALUES (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
      }
    },
  };
}

test("the cloud is put back to an earlier day: no text is lost and both devices agree again", async () => {
  const w = new World();
  const cloud = rewindable(w);
  const [a, b] = [await new Device(w, "pc").start(), await new Device(w, "phone").start()];
  a.put("n.md", "第一段。\n\n第二段。\n");
  a.put("x.md", "x");
  await settle(w, a, b);
  const earlier = cloud.save();
  a.put("n.md", "第一段，电脑改。\n\n第二段。\n");
  await settle(w, a, b);
  cloud.restore(earlier);
  b.put("n.md", "第一段，电脑改。\n\n第二段。\n\n手机写的重要内容。\n");
  for (let i = 0; i < 4; i++) b.put(`p${i}.md`, `${i}`);
  await b.engine.sync();
  a.put("n.md", "第一段，电脑改。\n\n第二段，电脑又改。\n");
  await settle(w, a, b);
  assert.deepEqual(a.all(), b.all());
  const all = await everything(w, a, b);
  assert.ok(all.includes("手机写的重要内容") && all.includes("电脑又改"));
});

test("an emptied cloud gets the same key back; a cloud with another key is refused", async () => {
  const w = new World();
  const mine = await newKeys("一样的密码123");
  const a = await new Device(w, "pc").start(mine);
  a.put("n.md", "多年笔记");
  await a.engine.sync();
  w.server = new World().server;
  await a.engine.sync();
  const b = await new Device(w, "phone").start(mine);
  await b.engine.sync();
  assert.deepEqual(b.all(), { "n.md": "多年笔记" });

  const other = await newKeys("一样的密码123");
  w.server = new World().server;
  w.server.handle("setup", { header: { setup: other.setup }, blobs: [] });
  await assert.rejects(a.engine.sync(), KeyChanged);
  assert.deepEqual(a.all(), { "n.md": "多年笔记" });
});

test("the app dies while two notes swap names: edits are not stranded", async () => {
  for (const [one, two, extra] of [["甲", "乙", "，手机也写了"], ["甲", "乙", ""], ["内容", "", ""]] as const) {
    for (const when of ["before", "after"]) {
      const [w, a, b] = await pair();
      a.put("1.md", one);
      a.put("2.md", two);
      await settle(w, a, b);
      await a.move("1.md", "t.md");
      await a.move("2.md", "1.md");
      await a.move("t.md", "2.md");
      await a.engine.sync();
      if (extra !== "") b.put("2.md", two + extra);
      const { rename } = b.local;
      b.local.rename = async (from, to) => {
        if (when === "after") await rename(from, to);
        b.trouble = () => { throw new Crash("killed"); };
        b.trouble("other");
      };
      await assert.rejects(b.engine.sync(), Crash);
      b.local.rename = rename;
      b.trouble = () => {};
      await b.start();
      await b.engine.recover();
      await settle(w, b, a);
      const want = { "1.md": two + extra, "2.md": one };
      assert.deepEqual([a.all(), b.all()], [want, want], `${when} ${extra}`);
    }
  }
});

test("the app dies right after the sync renamed a note, then a person renames it: still one note", async () => {
  const [w, a, b] = await pair();
  a.put("甲.md", "一\n");
  await settle(w, a, b);
  await a.move("甲.md", "乙.md");
  await a.engine.sync();
  const { rename } = b.local;
  b.local.rename = async (from, to) => {
    await rename(from, to);
    b.trouble = () => { throw new Crash("killed"); };
    b.trouble("other");
  };
  await assert.rejects(b.engine.sync(), Crash);
  b.local.rename = rename;
  b.trouble = () => {};
  await b.start();
  await b.engine.recover();
  await b.move("乙.md", "丙.md");
  b.put("丙.md", "一\n二\n");
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{ "丙.md": "一\n二\n" }, { "丙.md": "一\n二\n" }]);
});

test("the app dies while a note is parked and a new note takes its old name: both are kept apart", async () => {
  const [w, a, b] = await pair();
  a.put("1.md", "甲\n");
  a.put("2.md", "乙\n");
  await settle(w, a, b);
  await a.move("1.md", "t.md");
  await a.move("2.md", "1.md");
  await a.move("t.md", "2.md");
  await a.engine.sync();
  const { rename } = b.local;
  let parked = "";
  b.local.rename = async (from, to) => {
    await rename(from, to);
    parked = from;
    b.trouble = () => { throw new Crash("killed"); };
    b.trouble("other");
  };
  await assert.rejects(b.engine.sync(), Crash);
  b.local.rename = rename;
  b.trouble = () => {};
  await b.start();
  b.put(parked, "刚刚新建的\n");
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  assert.deepEqual(Object.values(a.all()).sort(), ["刚刚新建的\n", "乙\n", "甲\n"].sort());
  assert.ok(Object.keys(a.all()).every((p) => !p.includes("moving")));
});

test("a note that just arrived is renamed at once and the app dies: still one note", async () => {
  const [w, a, b] = await pair();
  a.put("甲.md", "一\n");
  await a.engine.sync();
  const { write } = b.local;
  b.local.write = async (path, data, expect, times) => {
    await write(path, data, expect, times);
    await b.move(path, "乙.md");
    b.trouble = () => { throw new Crash("killed"); };
    b.trouble("other");
    return true;
  };
  await assert.rejects(b.engine.sync(), Crash);
  b.local.write = write;
  b.trouble = () => {};
  await b.start();
  await b.engine.recover();
  b.put("乙.md", "一\n二\n");
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{ "乙.md": "一\n二\n" }, { "乙.md": "一\n二\n" }]);
});

test("a note makes way while its upload is waiting, and the other one is deleted at that moment", async () => {
  const [w, a, b] = await pair();
  b.put("2.md", "手机的\n");
  await settle(w, b, a);
  a.put("8.md", "电脑的\n");
  await a.engine.sync();
  await b.move("2.md", "8.md");
  b.put("8.md", "手机的\n改了\n");
  const real = b.transport;
  let once = true;
  b.transport = async (op, body) => {
    if (op === "commit" && once) {
      once = false;
      a.del("8.md");
      await a.engine.sync();
    }
    return real(op, body);
  };
  await b.start();
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  assert.deepEqual(Object.values(b.all()), ["手机的\n改了\n"]);
});

test("several renames and a deletion in a row, before any sync", async () => {
  const [w, a, b] = await pair();
  a.put("2.md", "二二二\n");
  a.put("6.md", "六六六\n");
  await settle(w, a, b);
  await a.move("2.md", "0.md");
  a.del("0.md");
  await a.move("6.md", "3.md");
  await a.move("3.md", "0.md");
  a.put("0.md", "六六六\n改了\n");
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [{ "0.md": "六六六\n改了\n" }, { "0.md": "六六六\n改了\n" }]);
  assert.deepEqual((await history(w)).filter((h) => h.reason === "deleted").map((h) => h.text), ["二二二\n"]);
});

test("a note renamed here to the name of a new note elsewhere, and deleted there: both stay themselves", async () => {
  const [w, a, b] = await pair();
  a.put("甲.md", "甲甲甲\n");
  await settle(w, a, b);
  await b.move("甲.md", "日记.md");
  a.put("日记.md", "新的日记\n");
  a.del("甲.md");
  await settle(w, a, b);
  assert.deepEqual(a.all(), b.all());
  assert.deepEqual(Object.values(a.all()).sort(), ["新的日记\n", "甲甲甲\n"].sort());
});

test("the same name spelled the Apple way is the same name", async () => {
  const [w, a, b] = await pair();
  const [composed, split] = ["ガイド.md".normalize("NFC"), "ガイド.md".normalize("NFD")];
  assert.notEqual(composed, split);
  a.put(composed, "一\n");
  await a.engine.sync();
  const { write, list } = b.local;
  b.local.write = (path, ...rest) => write(path.normalize("NFD"), ...rest); // stored in the other spelling
  await b.engine.sync();
  b.local.write = write;
  assert.deepEqual((await list()).map((f) => f.path), [split]);
  b.put(split, "一\n手机\n");
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{ [composed]: "一\n手机\n" }, { [split]: "一\n手机\n" }]);
});

test("a device whose memory of the cloud is wrong finds out and puts it right by itself", async () => {
  const [w, a, b] = await pair();
  a.put("新名.md", "一\n");
  a.put("别的.md", "二\n");
  await settle(w, a, b);
  // As if an update had been forgotten: the phone believes in an older state of the note.
  const entries = (b.engine as unknown as { entries: Map<string, { base: { path: string; rev: string } }> }).entries;
  const e = [...entries.values()].find((x) => x.base.path === "新名.md")!;
  e.base = { ...e.base, path: "旧名.md", rev: "never:0" };
  b.put("新名.md", "一\n手机\n");
  for (const d of [b, a, b]) await d.engine.sync();
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [{ "别的.md": "二\n", "新名.md": "一\n手机\n" }, { "别的.md": "二\n", "新名.md": "一\n手机\n" }]);
});

test("a merge keeps both originals, and drawings are never mixed", async () => {
  const [w, a, b] = await pair();
  const drawing = (x: string, y: string) => `---\nexcalidraw-plugin: parsed\n---\n\`\`\`compressed-json\n${x}\n中间\n${y}\n\`\`\`\n`;
  a.put("n.md", "一\n二\n三\n");
  a.put("画.md", drawing("A", "B"));
  await settle(w, a, b);
  a.put("n.md", "一电脑\n二\n三\n");
  a.put("画.md", drawing("A电脑", "B"));
  b.put("n.md", "一\n二\n三手机\n");
  b.put("画.md", drawing("A", "B手机"));
  await settle(w, a, b);
  assert.equal(a.text("n.md"), "一电脑\n二\n三手机\n");
  assert.equal(a.text("画.md"), drawing("A", "B手机"));
  assert.deepEqual((await history(w)).map((h) => h.text).sort(), ["一电脑\n二\n三\n", "一\n二\n三手机\n", drawing("A电脑", "B")].sort());
});

test("a huge replaced piece does not block the sync", async () => {
  const [w, a, b] = await pair();
  const picture = (c: string) => `![](data:image/png;base64,${c.repeat(900_000)})\n`;
  a.put("n.md", picture("A"));
  await settle(w, a, b);
  a.put("n.md", picture("B"));
  b.put("n.md", picture("C"));
  await settle(w, a, b);
  const { rows } = w.server.handle("historyList", { header: { before: 1e9 }, blobs: [] }).header as { rows: { meta: string }[] };
  for (const { meta } of rows) assert.ok(meta.length < 100_000, `${meta.length}`);
});

test("one damaged and one missing piece in the cloud: the rest syncs, both are reported", async () => {
  const w = new World();
  const sql = sqlite();
  w.server = new Store(sql, () => w.time);
  const [a, b] = [await new Device(w, "pc").start(), await new Device(w, "phone").start()];
  for (const n of ["坏", "缺", "好"]) a.put(`${n}.md`, n);
  await a.engine.sync();
  const rows = sql.run<{ blob: string }>("SELECT blob FROM entry ORDER BY seq");
  sql.run("UPDATE blob SET data = ? WHERE id = ?", new Uint8Array(40), rows[0]!.blob);
  sql.run("DELETE FROM blob WHERE id = ?", rows[1]!.blob);
  b.put("手机.md", "手机");
  const r = await b.engine.sync();
  assert.deepEqual([r.errors.map((e) => e.path).sort(), r.waiting], [["坏.md", "缺.md"].sort(), []]);
  await a.engine.sync();
  assert.equal(b.text("好.md"), "好");
  assert.equal(a.text("手机.md"), "手机");
});

test("names that differ only in upper and lower case", async () => {
  const [w, a, b] = await pair();
  b.put("Plan.md", "原来的计划\n");
  await settle(w, b, a);
  b.put("plan.md", "另一篇\n"); // possible on some phones
  for (const d of [b, a, b]) {
    const r = await d.engine.sync();
    if (d === b) assert.deepEqual(r.errors.map((e) => e.path), ["plan.md"]);
  }
  assert.deepEqual(a.all(), { "Plan.md": "原来的计划\n" });

  const [w2, c, d] = await pair();
  c.put("Plan.md", "一\n");
  c.put("Work/a.md", "甲\n");
  await settle(w2, c, d);
  const { rename } = d.local;
  d.local.rename = async (from, to) => {
    if (from.toLowerCase() === to.toLowerCase()) throw new Error("Destination file already exists!");
    return rename(from, to);
  };
  await c.move("Plan.md", "plan.md");
  await c.move("Work/a.md", "work/a.md");
  c.put("plan.md", "一\n电脑\n");
  c.put("work/a.md", "甲\n电脑\n");
  await settle(w2, c, d);
  assert.deepEqual(d.all(), { "plan.md": "一\n电脑\n", "Work/a.md": "甲\n电脑\n" }, "folders keep their own spelling");
  assert.deepEqual(c.all(), { "plan.md": "一\n电脑\n", "work/a.md": "甲\n电脑\n" });
});

test("deleted and written anew here while the other device adds a lot: the old text is kept", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "钥匙在邻居那里。\n");
  await settle(w, a, b);
  a.files.delete("n.md");
  a.put("n.md", "完全不同的新内容。\n");
  b.put("n.md", `钥匙在邻居那里。\n${"手机写了很多很多。\n".repeat(20)}`);
  await settle(w, a, b);
  assert.ok((await everything(w, a, b)).includes("钥匙在邻居那里"));
});

test("a large part cut out at once is kept, and a second deletion is listed under its own day", async () => {
  const [w, a, b] = await pair();
  const parts = ["苹果香蕉", "桌子椅子", "天空大海", "火车飞机", "春天冬天", "左边右边", "快乐悲伤", "铅笔橡皮", "米饭面条", "北京东京"].map((x) => `${x}。\n`);
  a.put("n.md", parts.join(""));
  await settle(w, a, b);
  b.put("n.md", parts.slice(0, 6).join(""));
  await settle(w, b, a);
  assert.deepEqual((await history(w)).map((h) => h.text), [parts.join("")]);

  for (let i = 0; i < 2; i++) {
    a.put("m.md", "同样的内容");
    await settle(w, a, b);
    a.files.delete("m.md");
    await settle(w, a, b);
    w.time += 5 * 24 * 3600_000;
  }
  assert.equal((await history(w)).filter((h) => h.path === "m.md").length, 2);
});

test("snapshots from earlier editing go away after months, everything else stays", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "第一天写的内容。\n");
  await settle(w, a, b);
  w.time += 24 * 3600_000;
  a.put("n.md", "第一天写的内容。\n第二天。\n");
  await settle(w, a, b);
  a.put("d.md", "删掉的");
  await settle(w, a, b);
  a.files.delete("d.md");
  await settle(w, a, b);
  assert.deepEqual((await history(w)).map((h) => h.reason).sort(), ["deleted", "earlier"]);
  w.time += 91 * 24 * 3600_000;
  a.put("other.md", "x");
  await settle(w, a, b);
  assert.deepEqual((await history(w)).map((h) => [h.reason, h.text]), [["deleted", "删掉的"]]);
});

test("confirming a deletion covers only the notes that were shown", async () => {
  const [w, a, b] = await pair();
  for (let i = 0; i < 40; i++) a.put(`${i}.md`, `内容${i}`);
  await settle(w, a, b);
  for (let i = 0; i < 12; i++) a.files.delete(`${i}.md`);
  const { there } = (await a.engine.sync()).held;
  assert.equal(there.length, 12);
  for (let i = 12; i < 40; i++) a.files.delete(`${i}.md`);
  await a.engine.decide("delete", there);
  assert.equal((await a.engine.sync()).held.there.length, 28);
});

test("a note that could not be read during the first sync is not mixed with the other version later", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "标题\n第一行 旧\n第二行 旧\n");
  await a.engine.sync();
  b.put("n.md", "标题\n第一行 新\n第二行 新\n");
  const { read } = b.local;
  b.local.read = async () => { throw new Error("EBUSY: resource busy or locked"); };
  assert.equal((await b.engine.sync()).errors.length, 1);
  b.local.read = read;
  await settle(w, b, a);
  assert.deepEqual(a.all(), { "n.md": "标题\n第一行 新\n第二行 新\n" });
  assert.deepEqual((await history(w)).map((h) => h.text), ["标题\n第一行 旧\n第二行 旧\n"]);
});

// ---------------------------------------------------------------- second review

const long = Array.from({ length: 40 }, (_, i) => `第 ${i} 行，写了一些内容。\n`).join("");
/** One write stops in the middle with an ordinary error, as on a full disk. */
function failWrites(d: Device, times: number, cut = 0.5): void {
  d.cut = () => cut;
  d.trouble = (where) => {
    if (where === "write" && times-- > 0) throw new Error("ENOSPC: no space left on device");
  };
}

test("a write fails halfway once: the note is whole again in the same sync, on every device", async () => {
  for (const cut of [0, 0.5]) {
    const [w, a, b] = await pair();
    a.put("n.md", long);
    await a.engine.sync();
    failWrites(b, 1, cut);
    assert.deepEqual((await b.engine.sync()).errors, []);
    assert.equal(b.text("n.md"), long);
    a.put("n.md", `${long}新的一行\n`);
    await a.engine.sync();
    failWrites(b, 1, cut);
    await b.engine.sync();
    await settle(w, a, b);
    assert.deepEqual([a.all(), b.all()], [{ "n.md": `${long}新的一行\n` }, { "n.md": `${long}新的一行\n` }]);
  }
});

test("the disk stays full: an error, the half note goes nowhere, the others sync, later all is well", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", long);
  await settle(w, a, b);
  a.put("n.md", `${long}新的一行\n`);
  b.put("手机.md", "手机\n");
  await a.engine.sync();
  failWrites(b, 99);
  const r = await b.engine.sync();
  assert.deepEqual(r.errors.map((e) => e.path), ["n.md"]);
  await b.start(); // and the app is restarted meanwhile
  await b.engine.sync();
  await a.engine.sync();
  assert.equal(a.text("n.md"), `${long}新的一行\n`);
  assert.equal(a.text("手机.md"), "手机\n");
  b.trouble = () => {};
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  assert.equal(b.text("n.md"), `${long}新的一行\n`);
});

test("a write is completed only after the cloud got something newer: the newer version still arrives", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", long);
  await settle(w, a, b);
  a.put("n.md", `${long}第二版\n`);
  await a.engine.sync();
  failWrites(b, 99);
  assert.equal((await b.engine.sync()).errors.length, 1);
  a.put("n.md", `${long}第二版\n第三版\n`);
  await a.engine.sync();
  assert.equal((await b.engine.sync()).errors.length, 1); // hears of the third while still stuck with the second
  b.trouble = () => {};
  await b.start();
  await b.engine.recover();
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{ "n.md": `${long}第二版\n第三版\n` }, { "n.md": `${long}第二版\n第三版\n` }]);
});

test("the cloud is put back to a moment between two uploads: nothing vanishes", async () => {
  const w = new World();
  const cloud = rewindable(w);
  const [a, b] = [await new Device(w, "pc").start(), await new Device(w, "phone").start()];
  a.put("n.md", "第一行\n");
  a.put("x.md", "x\n");
  await settle(w, a, b);
  a.put("n.md", "第一行\n电脑写的重要一行\n");
  b.put("x.md", "x\n手机\n");
  // The phone's change arrives while the PC is syncing, just before the PC's own.
  const real = a.transport;
  let between: ReturnType<typeof cloud.save> | null = null;
  a.transport = async (op, body) => {
    if (op === "commit" && between === null) {
      await b.engine.sync();
      between = cloud.save();
    }
    return real(op, body);
  };
  await a.start();
  await a.engine.sync();
  a.transport = real;
  await a.start();
  cloud.restore(between!);
  await a.engine.sync();
  b.put("n.md", "第一行\n手机后来写的\n");
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  assert.ok((await everything(w, a, b)).includes("电脑写的重要一行"));
});

test("a folder is deleted, confirmed and copied in again: the other device just keeps its notes", async () => {
  for (const edited of [false, true]) {
    const [w, a, b] = await pair();
    for (let i = 0; i < 12; i++) a.put(`夹/${i}.md`, `内容${i}\n`);
    await settle(w, a, b);
    const copy = new Map(a.files);
    for (const p of copy.keys()) a.del(p);
    await a.engine.decide("delete", (await a.engine.sync()).held.there);
    await a.engine.sync();
    for (const [p, f] of copy) a.files.set(p, f);
    await a.engine.sync();
    if (edited) b.put("夹/3.md", "内容3\n手机加\n");
    await settle(w, b, a);
    assert.equal(Object.keys(b.all()).length, 12);
    assert.equal(b.text("夹/3.md"), edited ? "内容3\n手机加\n" : "内容3\n");
    assert.deepEqual(a.all(), b.all());
  }
});

test("a note that was waiting to swap names is deleted elsewhere: its edits come back under a proper name", async () => {
  const [w, a, b] = await pair();
  a.put("1.md", "甲\n");
  a.put("2.md", "乙\n");
  await settle(w, a, b);
  await a.move("1.md", "t.md");
  await a.move("2.md", "1.md");
  await a.move("t.md", "2.md");
  await a.engine.sync();
  for (const n of ["1", "2"]) b.put(`${n}.md`, `${b.text(`${n}.md`)}手机加${n}\n`);
  let parked = false;
  const { rename } = b.local;
  b.local.rename = async (from, to) => {
    await rename(from, to);
    parked ||= to.includes(".moving-");
  };
  b.trouble = (where) => {
    if (where === "request" && parked) throw new Offline("tunnel");
  };
  await assert.rejects(b.engine.sync(), Offline);
  b.trouble = () => {};
  b.local.rename = rename;
  a.del("1.md");
  a.del("2.md");
  await a.engine.sync();
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  const all = Object.values(b.all()).join("");
  assert.ok(all.includes("手机加1") && all.includes("手机加2"));
  assert.ok(Object.keys(b.all()).every((p) => !p.includes("moving")), Object.keys(b.all()).join());
});

test("deleted and written anew from the same template: the old text is kept as deleted", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", week("保险箱密码在书里"));
  await settle(w, a, b);
  a.del("n.md");
  a.put("n.md", week("今天没事"));
  await settle(w, a, b);
  assert.deepEqual((await history(w)).map((h) => [h.reason, h.text]), [["deleted", week("保险箱密码在书里")]]);
});

test("with the app closed one note is deleted and another takes its name: rename plus deletion", async () => {
  const [w, a, b] = await pair();
  a.put("上周.md", week("钥匙在邻居那里"));
  a.put("本周.md", week("下周三牙医"));
  await settle(w, a, b);
  a.files.delete("上周.md");
  await a.move("本周.md", "上周.md", false);
  b.put("本周.md", `${week("下周三牙医")}手机加\n`);
  await settle(w, a, b);
  assert.deepEqual(a.all(), { "上周.md": `${week("下周三牙医")}手机加\n` });
  assert.deepEqual(b.all(), a.all());
  assert.ok((await history(w)).some((h) => h.reason === "deleted" && h.text.includes("钥匙在邻居那里")));
});

test("waiting too long is noticed even if the app is restarted all the time", async () => {
  const w = new World();
  const [a, b] = [await new Device(w, "pc").start(), await new Device(w, "phone").start()];
  a.put("n.md", "一\n");
  await settle(w, a, b);
  a.put("n.md", "一\n二\n");
  await a.engine.sync();
  b.local.write = async () => false; // as if someone were typing in it without end
  let errors = 0;
  for (let i = 0; i < 4; i++) {
    errors = (await b.engine.sync()).errors.length;
    w.time += 5 * 60_000;
    await b.start();
  }
  assert.equal(errors, 1);
});

test("a long session without breaks still leaves a snapshot every hour", async () => {
  const [w, a] = await pair();
  a.put("n.md", "0\n");
  await a.engine.sync();
  for (let i = 1; i <= 40; i++) {
    w.time += 5 * 60_000;
    a.put("n.md", `${a.text("n.md")}${i} 又写了一行\n`);
    await a.engine.sync();
  }
  const kept = (await history(w)).filter((h) => h.reason === "earlier").length;
  assert.ok(kept >= 2 && kept <= 4, `${kept}`);
});

// ---------------------------------------------------------------- third review

test("deleted and made anew while the last edit is on its way: the old text is kept", async () => {
  for (const lost of [false, true]) {
    const [w, a, b] = await pair();
    a.put("会议.md", week("开头"));
    await settle(w, a, b);
    a.put("会议.md", week("保险箱密码在书里"));
    const real = a.transport;
    let once = true;
    a.transport = async (op, body) => {
      const reply = await real(op, body);
      if (op === "commit" && once) {
        once = false;
        a.del("会议.md");
        a.put("会议.md", week("下次在大阪见面"));
        await new Promise((go) => setTimeout(go, 20));
        if (lost) throw new Offline("lost");
      }
      return reply;
    };
    await a.start();
    await a.engine.sync().catch(() => {});
    await settle(w, a, b);
    assert.ok((await everything(w, a, b)).includes("保险箱密码在书里"), `lost=${lost}`);
    assert.match(b.text("会议.md")!, /大阪/);
  }
});

test("both devices begin the same note, one renames its own and begins another: no note is refused for ever", async () => {
  const [w, a, b] = await pair();
  await settle(w, a, b);
  a.put("甲.md", "电脑的甲\n");
  b.put("甲.md", "手机的甲\n");
  await b.engine.sync();
  let offline = true;
  const real = a.transport;
  a.transport = async (op, body) => {
    if (op === "get" && offline) throw new Offline("tunnel");
    return real(op, body);
  };
  await a.start();
  await assert.rejects(a.engine.sync(), Offline);
  await b.move("甲.md", "乙.md");
  b.put("甲.md", "手机的新甲\n");
  await b.engine.sync();
  await assert.rejects(a.engine.sync(), Offline);
  a.put("乙.md", "电脑的乙\n");
  offline = false;
  await settle(w, a, b);
  assert.deepEqual(a.all(), b.all());
  const all = Object.values(a.all()).join("");
  for (const text of ["电脑的甲", "手机的甲", "手机的新甲", "电脑的乙"]) assert.ok(all.includes(text), text);
  a.requests = 0;
  await a.engine.sync();
  assert.equal(a.requests, 1);
});

test("a name that Windows cannot store gets its wide twin, on every device", async () => {
  const [w, a, b] = await pair();
  b.put("计划.md", "一\n");
  await settle(w, b, a);
  const { rename } = a.local;
  a.local.rename = async (from, to) => {
    if (/[*?"<>|:]/.test(to)) throw new Error("File name cannot contain any of the following characters");
    return rename(from, to);
  };
  await b.move("计划.md", "计划?.md");
  b.put("计划?.md", "一\n二\n");
  b.put("问:答/con.md", "三\n");
  await settle(w, b, a);
  const want = { "计划？.md": "一\n二\n", "问：答/con_.md": "三\n" };
  assert.deepEqual([a.all(), b.all()], [want, want]);
});

test("everything that was deleted together can be found together", async () => {
  const [w, a, b] = await pair();
  for (let i = 0; i < 8; i++) a.put(`${i}.md`, `内容${i}\n`);
  await settle(w, a, b);
  a.del("0.md");
  await settle(w, a, b);
  w.time += 3600_000;
  for (let i = 1; i < 6; i++) a.del(`${i}.md`);
  await settle(w, a, b);
  const batch = await b.engine.lastDeleted();
  assert.deepEqual(batch.map((o) => o.path).sort(), ["1.md", "2.md", "3.md", "4.md", "5.md"]);
  for (const old of batch) await b.engine.restore(old);
  await settle(w, b, a);
  assert.deepEqual(Object.keys(a.all()).sort(), ["1.md", "2.md", "3.md", "4.md", "5.md", "6.md", "7.md"]);
});

// ---------------------------------------------------------------- focused check

test("renamed and a new note begun under the old name while the sync is reading it", async () => {
  const [w, a, b] = await pair();
  a.put("8.md", "原来的\n");
  await settle(w, a, b);
  a.put("8.md", "原来的\n电脑加\n");
  await a.engine.sync();
  b.put("8.md", "原来的\n手机加\n");
  const { read } = b.local;
  let once = true;
  b.local.read = async (path) => {
    if (path === "8.md" && once) {
      once = false;
      await b.move("8.md", "3.md");
      b.put("8.md", "全新的一篇\n");
    }
    return read(path);
  };
  await b.engine.sync();
  b.local.read = read;
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  assert.equal(a.text("8.md"), "全新的一篇\n");
  assert.equal(a.text("3.md"), "原来的\n电脑加\n手机加\n");
});

test("a rename that failed is forgotten and does not claim another note's file later", async () => {
  const [w, a, b] = await pair();
  a.put("甲.md", "甲甲甲\n");
  a.put("丙.md", "丙丙丙\n");
  await settle(w, a, b);
  await a.move("甲.md", "乙.md");
  await a.engine.sync();
  const { rename } = b.local;
  b.local.rename = async () => { throw new Error("the note is being edited right now"); };
  await b.engine.sync();
  b.local.rename = rename;
  b.del("甲.md");
  await b.move("丙.md", "乙.md");
  for (let i = 0; i < 3; i++) for (const d of [b, a]) await d.engine.sync();
  await settle(w, a, b);
  assert.deepEqual(a.all(), b.all());
  const texts = Object.values(a.all());
  assert.equal(texts.filter((t) => t.includes("丙丙丙")).length, 1);
  assert.ok((await everything(w, a, b)).includes("甲甲甲"));
});

test("someone writes on in a note that was cut off while the disk was full: nothing of either is missing", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", long);
  await settle(w, a, b);
  a.put("n.md", `${long}电脑的新行\n`);
  await a.engine.sync();
  failWrites(b, 99);
  assert.equal((await b.engine.sync()).errors.length, 1);
  assert.ok(b.text("n.md")!.length < long.length);
  b.put("n.md", `${b.text("n.md")!.trimEnd()}\n手机接着写\n`);
  b.trouble = () => {};
  await b.start();
  await settle(w, b, a);
  assert.deepEqual(a.all(), b.all());
  for (const line of [...long.trim().split("\n"), "电脑的新行", "手机接着写"]) assert.ok(a.text("n.md")!.includes(line), line);
});

test("bringing a group back twice does not touch what was written since", async () => {
  const [w, a, b] = await pair();
  for (let i = 0; i < 3; i++) a.put(`${i}.md`, `内容${i}\n`);
  await settle(w, a, b);
  for (let i = 0; i < 3; i++) a.del(`${i}.md`);
  await settle(w, a, b);
  const batch = await a.engine.lastDeleted();
  for (const old of batch) await a.engine.restore(old, true);
  a.put("1.md", "内容1\n后来写的\n");
  for (const old of batch) await a.engine.restore(old, true);
  await settle(w, a, b);
  assert.equal(b.text("1.md"), "内容1\n后来写的\n");
  // Deleted once more on the same day: it is the newest entry again, not the old one.
  w.time += 3600_000;
  for (let i = 0; i < 3; i++) a.del(`${i}.md`);
  await settle(w, a, b);
  assert.deepEqual((await b.engine.lastDeleted()).map((o) => o.path).sort(), ["0.md", "1.md", "2.md"]);
});
