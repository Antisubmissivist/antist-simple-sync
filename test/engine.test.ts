import assert from "node:assert/strict";
import test from "node:test";
import { createSetup, openVault, unlock, WrongPassword } from "../src/core/crypto.ts";
import { Store } from "../server/store.ts";
import { Crash, Device, history, Offline, sqlite, World } from "./world.ts";

async function pair(skew = 0): Promise<[World, Device, Device]> {
  const w = new World();
  return [w, await new Device(w, "pc").start(), await new Device(w, "phone", skew).start()];
}
/** Time passes, then each device syncs in turn until both have seen everything. */
async function settle(w: World, ...devices: Device[]): Promise<void> {
  for (const d of [...devices, ...devices]) {
    w.time += 1000;
    const r = await d.engine.sync();
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.waiting, []);
  }
}

test("a new note reaches the other device, a quiet sync asks one question", async () => {
  const [w, a, b] = await pair();
  a.put("日记/今天.md", "你好\n");
  await settle(w, a, b);
  assert.deepEqual(b.all(), { "日记/今天.md": "你好\n" });
  a.requests = b.requests = 0;
  await a.engine.sync();
  await b.engine.sync();
  assert.deepEqual([a.requests, b.requests], [1, 1]);
});

test("different paragraphs edited on both sides: one note with both edits, even with a wrong clock", async () => {
  const [w, a, b] = await pair(-3 * 3600_000);
  a.put("n.md", "一\n\n二\n\n三\n");
  await settle(w, a, b);
  a.put("n.md", "一电脑\n\n二\n\n三\n");
  b.put("n.md", "一\n\n二\n\n三手机\n");
  await settle(w, a, b);
  assert.deepEqual(a.all(), { "n.md": "一电脑\n\n二\n\n三手机\n" });
  assert.deepEqual(b.all(), a.all());
});

test("same sentence: the later edit stays although its clock is hours behind, the other is in the history", async () => {
  for (const first of ["a", "b"]) {
    const [w, a, b] = await pair(-5 * 3600_000);
    a.put("n.md", "晚上吃面。\n");
    await settle(w, a, b);
    a.put("n.md", "晚上吃鱼。\n");
    w.time += 60_000;
    b.put("n.md", "晚上吃肉。\n");
    await (first === "a" ? settle(w, a, b) : settle(w, b, a));
    assert.deepEqual([a.all(), b.all()], [{ "n.md": "晚上吃肉。\n" }, { "n.md": "晚上吃肉。\n" }]);
    assert.deepEqual((await history(w)).map((h) => [h.path, h.text, h.reason]), [["n.md", "晚上吃鱼。\n", "replaced"]]);
  }
});

test("deleted here, edited there: the edited note stays, whoever syncs first", async () => {
  for (const first of ["a", "b"]) {
    const [w, a, b] = await pair();
    a.put("n.md", "一\n");
    await settle(w, a, b);
    a.files.delete("n.md");
    b.put("n.md", "一\n二\n");
    await (first === "a" ? settle(w, a, b) : settle(w, b, a));
    assert.deepEqual([a.all(), b.all()], [{ "n.md": "一\n二\n" }, { "n.md": "一\n二\n" }]);
  }
});

test("a deleted note is gone on both sides and in the history", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "内容\n");
  await settle(w, a, b);
  b.files.delete("n.md");
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{}, {}]);
  assert.deepEqual((await history(w)).map((h) => [h.text, h.reason]), [["内容\n", "deleted"]]);
});

test("first sync of two filled folders: same path keeps the later one, the other is in the history", async () => {
  const [w, a, b] = await pair();
  a.put("只在电脑.md", "甲");
  a.put("都有.md", "旧的");
  a.put("一样.md", "同");
  w.time += 5000;
  b.put("只在手机.md", "乙");
  b.put("都有.md", "新的");
  b.put("一样.md", "同");
  await settle(w, a, b);
  assert.deepEqual(a.all(), { "一样.md": "同", "只在手机.md": "乙", "只在电脑.md": "甲", "都有.md": "新的" });
  assert.deepEqual(b.all(), a.all());
  assert.deepEqual((await history(w)).map((h) => h.text), ["旧的"]);
});

test("the same daily note created on both devices later on: one note with both texts", async () => {
  const [w, a, b] = await pair();
  await settle(w, a, b);
  a.put("今天.md", "# 今天\n电脑写的\n");
  b.put("今天.md", "# 今天\n手机写的\n");
  await settle(w, a, b);
  assert.deepEqual(a.all(), { "今天.md": "# 今天\n电脑写的\n手机写的\n" });
  assert.deepEqual(b.all(), a.all());
});

test("renamed here, edited there: one note, new name, new text", async () => {
  for (const open of [true, false]) {
    const [w, a, b] = await pair();
    a.put("旧名.md", "一\n");
    await settle(w, a, b);
    await a.move("旧名.md", "夹/新名.md", open);
    b.put("旧名.md", "一\n二\n");
    await settle(w, a, b);
    assert.deepEqual([a.all(), b.all()], [{ "夹/新名.md": "一\n二\n" }, { "夹/新名.md": "一\n二\n" }]);
  }
});

test("renamed on both sides: one name wins, still one note", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "一\n");
  await settle(w, a, b);
  await a.move("n.md", "甲.md");
  await b.move("n.md", "乙.md");
  await settle(w, a, b);
  assert.equal(Object.keys(a.all()).length, 1);
  assert.deepEqual(b.all(), a.all());
});

test("two notes swap names, three rotate, one only changes case", async () => {
  const [w, a, b] = await pair();
  for (const n of ["1", "2", "3", "4", "5", "Case"]) a.put(`${n}.md`, `内容${n}`);
  await settle(w, a, b);
  await a.move("1.md", "t.md"); await a.move("2.md", "1.md"); await a.move("t.md", "2.md");
  await a.move("3.md", "t.md"); await a.move("4.md", "3.md"); await a.move("5.md", "4.md"); await a.move("t.md", "5.md");
  await a.move("Case.md", "case.md");
  const want = a.all();
  await settle(w, a, b);
  assert.deepEqual(a.all(), want);
  assert.deepEqual(b.all(), want);
});

test("different notes given the same name on two devices: both stay, one gets its old name back", async () => {
  const [w, a, b] = await pair();
  a.put("甲.md", "苹果\n");
  a.put("乙.md", "香蕉\n");
  await settle(w, a, b);
  await a.move("甲.md", "同名.md");
  await b.move("乙.md", "同名.md");
  await settle(w, a, b);
  assert.deepEqual(a.all(), { "同名.md": "苹果\n", "乙.md": "香蕉\n" });
  assert.deepEqual(b.all(), a.all());
});

test("pictures changed on both sides: later one stays, earlier one is in the history", async () => {
  const [w, a, b] = await pair();
  a.put("p.png", "0");
  await settle(w, a, b);
  a.put("p.png", "先");
  w.time += 1000;
  b.put("p.png", "后");
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [{ "p.png": "后" }, { "p.png": "后" }]);
  assert.deepEqual((await history(w)).map((h) => h.text), ["先"]);
});

test("a large file travels in parts", async () => {
  const [w, a, b] = await pair();
  const big = new Uint8Array(10_000_000).map((_, i) => (i * 31 + (i >> 8)) & 255);
  a.put("big.pdf", big);
  a.put("small.md", "小");
  await settle(w, a, b);
  assert.deepEqual(b.files.get("big.pdf")!.data, big);
});

test("a mass deletion waits; confirming carries it out, refusing brings everything back", async () => {
  for (const [choice, asked] of [["delete", "a"], ["restore", "a"], ["delete", "b"], ["restore", "b"]] as const) {
    const [w, a, b] = await pair();
    for (let i = 0; i < 30; i++) a.put(`${i}.md`, `内容${i}`);
    await settle(w, a, b);
    const full = a.all();
    a.files.clear();
    a.put("新.md", "新");
    let r = await a.engine.sync();
    assert.equal(r.held.there.length, 30);
    await b.engine.sync();
    assert.deepEqual(b.all(), { ...full, "新.md": "新" }, "other notes still sync, nothing is deleted");
    if (asked === "a") {
      await a.engine.decide(choice, r.held.there);
    } else {
      // confirmed where it happened, but the other device asks again before deleting its files
      await a.engine.decide("delete", r.held.there);
      await a.engine.sync();
      r = await b.engine.sync();
      assert.equal(r.held.here.length, 30);
      assert.equal(b.files.size, 31);
      await b.engine.decide(choice, r.held.here);
    }
    for (const d of [a, b, a]) r = await d.engine.sync();
    if (asked === "a" && choice === "delete") {
      await b.engine.decide("delete", (await b.engine.sync()).held.here);
      await b.engine.sync();
    }
    const want = choice === "delete" ? { "新.md": "新" } : { ...full, "新.md": "新" };
    assert.deepEqual([a.all(), b.all()], [want, want], `${choice} on ${asked}`);
  }
});

test("a note emptied by accident is still in the history", async () => {
  const [w, a, b] = await pair();
  const long = "很长的内容。".repeat(50);
  a.put("n.md", long);
  await settle(w, a, b);
  b.put("n.md", "");
  await settle(w, b, a);
  assert.equal(a.text("n.md"), "");
  assert.deepEqual((await history(w)).map((h) => [h.text, h.reason]), [[long, "shrunk"]]);
});

test("an old backup put back over a newer note: the newer text is in the history", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "旧的一行。\n");
  const backup = a.files.get("n.md")!;
  await settle(w, a, b);
  w.time += 3600_000;
  a.put("n.md", "旧的一行。\n新的一行。\n");
  await settle(w, a, b);
  a.files.set("n.md", backup);
  await settle(w, a, b);
  assert.deepEqual(b.all(), { "n.md": "旧的一行。\n" });
  assert.deepEqual((await history(w)).map((h) => [h.text, h.reason]), [
    ["旧的一行。\n新的一行。\n", "outdated"],
    ["旧的一行。\n", "earlier"], // an hour passed before the second line was written
  ]);
});

test("restoring an old version puts it back everywhere and keeps what it replaced", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "删掉我\n");
  await settle(w, a, b);
  a.files.delete("n.md");
  await settle(w, a, b);
  await b.engine.restore((await b.engine.history()).items[0]!);
  await settle(w, b, a);
  assert.deepEqual([a.all(), b.all()], [{ "n.md": "删掉我\n" }, { "n.md": "删掉我\n" }]);
  a.put("n.md", "后来写的\n");
  await settle(w, a, b);
  await b.engine.restore((await b.engine.history()).items.at(-1)!);
  await settle(w, b, a);
  assert.deepEqual(a.all(), { "n.md": "删掉我\n" });
  assert.ok((await history(w)).some((h) => h.text === "后来写的\n"));
});

test("deleted, then a new note under the same name: the old text is in the history", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "苹果很甜\n");
  await settle(w, a, b);
  a.files.delete("n.md");
  a.put("n.md", "今天天气不错，出门走走\n");
  await settle(w, a, b);
  assert.deepEqual(b.all(), { "n.md": "今天天气不错，出门走走\n" });
  assert.deepEqual((await history(w)).map((h) => h.text), ["苹果很甜\n"]);
  for (const more of ["，", "晒太阳", "，买菜"]) {
    a.put("n.md", `${a.text("n.md")!.trimEnd()}${more}\n`);
    await settle(w, a, b);
  }
  assert.equal((await history(w)).length, 1, "ordinary typing adds nothing to the history");
});

test("a cloud that was emptied or rolled back never deletes notes", async () => {
  const [w, a, b] = await pair();
  for (let i = 0; i < 5; i++) a.put(`${i}.md`, `${i}`);
  await settle(w, a, b);
  const full = a.all();
  const fresh = new World();
  w.server = fresh.server;
  await settle(w, a, b);
  assert.deepEqual([a.all(), b.all()], [full, full]);
});

test("a write cut off at any point is repaired at the next start, without a network", async () => {
  for (const cut of [0, 0.3, 0.9]) {
    const [w, a, b] = await pair();
    const old = "很长的旧内容。\n".repeat(30);
    b.put("n.md", old);
    await settle(w, b, a);
    a.put("n.md", `${old}新的一行。\n`);
    await a.engine.sync();
    b.cut = () => cut;
    b.trouble = (where) => {
      if (where === "write") throw new Crash();
    };
    await assert.rejects(b.engine.sync(), Crash);
    assert.notEqual(b.text("n.md"), a.text("n.md"));
    b.trouble = (where) => {
      if (where === "request") throw new Offline("no network");
    };
    await b.start();
    await b.engine.recover();
    assert.equal(b.text("n.md"), `${old}新的一行。\n`);
    b.trouble = () => {};
    await settle(w, b, a);
    assert.deepEqual(a.all(), { "n.md": `${old}新的一行。\n` });
    assert.deepEqual(await history(w), []);
  }
});

test("a second sync started during the first one joins it", async () => {
  const [, a] = await pair();
  a.put("n.md", "一");
  const [x, y] = [a.engine.sync(), a.engine.sync()];
  assert.equal(x, y);
  await x;
});

test("offline: a clear error, nothing touched, works again later", async () => {
  const [w, a, b] = await pair();
  a.put("n.md", "一");
  a.trouble = (where) => {
    if (where === "request") throw new Offline("no network");
  };
  await assert.rejects(a.engine.sync(), Offline);
  assert.deepEqual(a.all(), { "n.md": "一" });
  a.trouble = () => {};
  await settle(w, a, b);
  assert.deepEqual(b.all(), { "n.md": "一" });
});

test("wrong password is refused, right password opens, nothing readable reaches the server", async () => {
  const { setup, dataKey } = await createSetup("我的密码 1234");
  await assert.rejects(unlock("我的密码 1235", setup), WrongPassword);
  assert.deepEqual(await unlock("我的密码 1234", setup), dataKey);

  const w = new World();
  w.recordMessages = true;
  const a = await new Device(w, "pc").start({ setup, vault: await openVault(dataKey) });
  a.put("SecretFolder/SecretName.md", "SecretContent ".repeat(50));
  a.put("秘密名字.md", "秘密内容");
  await a.engine.sync();
  a.files.clear();
  await a.engine.sync();
  const sent = w.seen.map((m) => Buffer.from(m).toString("latin1")).join("\n");
  assert.ok(w.seen.length > 2);
  for (const s of ["Secret", "secret", "秘密名字", "秘密内容", "我的密码"]) {
    assert.ok(!sent.includes(Buffer.from(s).toString("latin1")), s);
    assert.ok(!sent.includes(Buffer.from(s).toString("base64").slice(0, 7)), s);
  }
});

// The free plan counts every row the cloud looks at. A search without an index looks at all notes, so
// each edit would cost more the more notes there are, until a busy day of writing uses up the quota.
test("no request makes the cloud look through all notes, versions or contents", async () => {
  const w = new World();
  const sql = sqlite();
  const asked = new Map<string, Parameters<typeof sql.run>[1][]>();
  const ops = new Set<string>();
  w.server = new Store({
    run: (query, ...params) => {
      asked.set(query, params);
      return sql.run(query, ...params);
    },
    transaction: (work) => sql.transaction(work),
  }, () => w.time);
  const handle = w.server.handle.bind(w.server);
  w.server.handle = (op, message) => {
    ops.add(op);
    return handle(op, message);
  };
  const [a, b] = [await new Device(w, "pc").start(), await new Device(w, "phone").start()];
  for (let i = 0; i < 5; i++) a.put(`${i}.md`, `内容${i}\n`);
  a.put("big.pdf", new Uint8Array(4_000_000).map((_, i) => (i * 7 + (i >> 9)) & 255));
  await settle(w, a, b);
  for (const text of ["第一次改", "第二次改", "第三次改"]) {
    a.put("1.md", `${text}\n`);
    await settle(w, a, b);
  }
  await a.move("2.md", "改名.md");
  a.del("3.md");
  await settle(w, a, b);
  a.put("1.md", "电脑改的\n");
  b.put("1.md", "手机改的\n");
  await settle(w, a, b);
  // The answer to an upload gets lost, so the next sync has to ask what became of it.
  a.put("4.md", "又改了\n");
  a.trouble = (where) => {
    if (where === "reply" && ops.has("commit")) throw new Offline("lost");
  };
  ops.delete("commit");
  await assert.rejects(a.engine.sync(), Offline);
  a.trouble = () => {};
  w.time += 100 * 24 * 3600_000; // old versions run out
  await settle(w, a, b);
  await a.engine.history();
  w.server.handle("move", { header: { to: "x", seq: 0 }, blobs: [] });
  w.server.handle("move", { header: { to: null, seq: null }, blobs: [] });
  w.server.handle("hold", { header: { by: "x", for: 0 }, blobs: [] });

  assert.deepEqual([...ops].sort(), ["changes", "commit", "get", "hello", "history", "historyList", "hold", "move", "outcome", "put", "setup"]);
  for (const [query, params] of asked) {
    if (query.startsWith("CREATE")) continue;
    for (const { detail } of sql.run<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)) {
      assert.doesNotMatch(detail, /^SCAN (entry|history|blob|done)\b/, query);
    }
  }
});
