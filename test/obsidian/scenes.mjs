// Acceptance 1-4 and 8 in two real, isolated Obsidian windows. Usage: node scenes.mjs <temp root> <server url> <token>
import assert from "node:assert/strict";
import { code, connect, files, launch, quit, sleep, sync, write } from "./app.mjs";

const [root, url, token] = process.argv.slice(2);
const link = code(url, token);
const PASSWORD = "两台设备同一个密码";
let [pc, phone] = await Promise.all([launch("pc", 9341, root), launch("phone", 9342, root)]);
const both = async () => {
  for (const d of [pc, phone, pc, phone]) {
    const r = await sync(d);
    assert.ok(!r.error && r.errors.length === 0, JSON.stringify(r));
  }
};
const same = async () => {
  const [a, b] = [await files(pc), await files(phone)];
  assert.deepEqual(a, b);
  return a;
};
const history = (d) => d.run(async () => {
  const { engine } = window.app.plugins.plugins["antist-simple-sync"];
  return Promise.all((await engine.history()).items.map(async (o) => ({ path: o.path, reason: o.reason, text: new TextDecoder().decode(await engine.oldContent(o)) })));
});
const step = async (name, work) => {
  await work();
  console.log(`OK  ${name} (${Math.round(performance.now() / 1000)}s)`);
};
// Automatic syncs would make the order of events random.
for (const d of [pc, phone]) await d.run(() => { window.app.saveLocalStorage("antist-simple-sync-auto", "off"); });

try {
  await step("first device chooses the password", async () => assert.equal(await connect(pc, link, PASSWORD), null));
  await step("8. wrong password: clear message, no note touched", async () => {
    await write(phone, "手机原有.md", "手机上本来就有的\n");
    const before = await files(phone);
    assert.match(await connect(phone, link, "错的密码错的密码"), /^密码不对/);
    assert.deepEqual(await files(phone), before);
    assert.equal(await connect(phone, link, PASSWORD), null);
  });
  await step("1. different paragraphs: one note with both edits", async () => {
    await write(pc, "日记.md", "早上跑步。\n\n中午吃面。\n\n晚上看书。\n");
    await both();
    await write(pc, "日记.md", "早上跑步五公里。\n\n中午吃面。\n\n晚上看书。\n");
    await write(phone, "日记.md", "早上跑步。\n\n中午吃面。\n\n晚上看电影。\n");
    await both();
    const all = await same();
    assert.equal(all["日记.md"], "早上跑步五公里。\n\n中午吃面。\n\n晚上看电影。\n");
    assert.deepEqual(Object.keys(all).sort(), ["手机原有.md", "日记.md"].sort());
  });
  await step("2. same sentence: later one stays, earlier one is restored from the history", async () => {
    await write(pc, "日记.md", "早上跑步五公里。\n\n中午吃鱼。\n\n晚上看电影。\n");
    await sleep(50);
    await write(phone, "日记.md", "早上跑步五公里。\n\n中午吃肉。\n\n晚上看电影。\n");
    await both();
    assert.match((await same())["日记.md"], /中午吃肉。/);
    const old = (await history(phone)).find((h) => h.path === "日记.md");
    assert.match(old.text, /中午吃鱼。/);
    await phone.run(async () => {
      const { engine } = window.app.plugins.plugins["antist-simple-sync"];
      await engine.restore((await engine.history()).items.find((h) => h.path === "日记.md"));
    });
    await both();
    assert.match((await same())["日记.md"], /中午吃鱼。/);
    assert.ok((await history(pc)).some((h) => /中午吃肉。/.test(h.text)), "what the restore replaced is kept too");
  });
  await step("3. deleted here, edited there: the edited note stays", async () => {
    await pc.run(async () => { await window.app.vault.delete(window.app.vault.getFileByPath("手机原有.md")); });
    await write(phone, "手机原有.md", "手机上本来就有的\n又加了一句\n");
    await both();
    assert.equal((await same())["手机原有.md"], "手机上本来就有的\n又加了一句\n");
  });
  await step("typing in an open note while the other device changes it", async () => {
    await write(pc, "打开着.md", "第一段\n\n第二段\n");
    await both();
    await phone.run(async () => {
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(window.app.vault.getFileByPath("打开着.md"));
      await leaf.setViewState({ ...leaf.getViewState(), state: { ...leaf.getViewState().state, mode: "source" } });
    });
    await write(pc, "打开着.md", "第一段电脑改\n\n第二段\n");
    await sync(pc);
    // typed but not saved by Obsidian yet
    await phone.run(() => { const e = window.app.workspace.activeEditor.editor; e.replaceRange("手机正在打字", { line: 2, ch: 3 }); });
    const r = await sync(phone);
    assert.ok(r.waiting.length > 0, "a note being typed in is left alone for now");
    assert.match(await phone.run(() => window.app.workspace.activeEditor.editor.getValue()), /手机正在打字/);
    await sleep(3000);
    await both();
    const want = "第一段电脑改\n\n第二段手机正在打字\n";
    assert.equal((await same())["打开着.md"], want);
    assert.equal(await phone.run(() => window.app.workspace.activeEditor.editor.getValue()), want);
  });
  await step("renamed folder here, edited note there", async () => {
    await pc.run(async () => {
      await window.app.vault.createFolder("旧夹");
      await window.app.vault.create("旧夹/a.md", "甲\n");
      await window.app.vault.create("旧夹/b.md", "乙\n");
    });
    await both();
    await pc.run(() => window.app.vault.rename(window.app.vault.getFolderByPath("旧夹"), "新夹"));
    await write(phone, "旧夹/a.md", "甲\n手机加\n");
    await both();
    const all = await same();
    assert.equal(all["新夹/a.md"], "甲\n手机加\n");
    assert.equal(all["旧夹/a.md"], undefined);
    let shown = true;
    for (let i = 0; i < 30 && shown; i++) {
      shown = await phone.run(() => window.app.vault.getFolderByPath("旧夹") !== null);
      if (shown) await sleep(100);
    }
    assert.equal(shown, false, "the empty old folder is gone from the file list");
  });
  await step("a name Windows forbids is changed without a question, and links follow", async () => {
    const r = await pc.run(async () => {
      const { vault, metadataCache } = window.app;
      vault.setConfig("alwaysUpdateLinks", false);
      await vault.create("被链接.md", "内容\n");
      await vault.create("链接它.md", "看 [[被链接]]\n");
      for (let i = 0; i < 50 && !metadataCache.resolvedLinks["链接它.md"]?.["被链接.md"]; i++) await new Promise((ok) => setTimeout(ok, 100));
      const { notes } = window.app.plugins.plugins["antist-simple-sync"];
      const open = new Set(document.querySelectorAll(".modal-container")); // the test vault asks whether it is trusted
      const done = await Promise.race([notes.rename("被链接.md", "被链接？.md", true).then(() => "renamed"), new Promise((ok) => setTimeout(ok, 5000, "still waiting"))]);
      const asked = [...document.querySelectorAll(".modal-container")].filter((m) => !open.has(m)).map((m) => m.innerText.slice(0, 80));
      return { done, asked, text: await vault.read(vault.getFileByPath("链接它.md")), setting: vault.getConfig("alwaysUpdateLinks") };
    });
    assert.deepEqual(r, { done: "renamed", asked: [], text: "看 [[被链接？]]\n", setting: false });
    await both();
    await same();
  });
  await step("4. connection lost halfway, Obsidian closed, opened again", async () => {
    await pc.run(async () => {
      await window.app.vault.createFolder("批量");
      for (let i = 0; i < 600; i++) await window.app.vault.create(`批量/${i}.md`, `第${i}篇\n`.repeat(20));
    });
    const mark = (what) => console.log(`    ${Math.round(performance.now() / 1000)}s ${what}`);
    mark("600 notes written");
    assert.ok(!(await sync(pc)).error);
    mark("sent");
    // The phone loses its connection after a few answers and is closed right in the middle.
    const r = await phone.run(async () => {
      const { engine } = window.app.plugins.plugins["antist-simple-sync"];
      const real = engine.cloud.transport;
      let left = 4;
      engine.cloud.transport = (...a) => (left-- > 0 ? real(...a) : Promise.reject(new Error("no network")));
      try { await engine.sync(); return "finished"; } catch (e) { engine.cloud.transport = real; return e.message; }
    });
    assert.equal(r, "no network");
    const half = Object.keys(await files(phone)).filter((p) => p.startsWith("批量/")).length;
    assert.ok(half > 0 && half < 600, `${half} of 600 arrived`);
    mark(`connection lost after ${half} notes`);
    void sync(phone).catch(() => {});
    await sleep(150);
    await quit(phone);
    phone = await launch("phone", 9342, root);
    mark("closed and opened again");
    const now = await files(phone);
    const partial = Object.entries(now).filter(([p, t]) => p.startsWith("批量/") && t !== `第${p.slice(3, -3)}篇\n`.repeat(20));
    assert.deepEqual(partial, [], "no empty or half-written note");
    await both();
    assert.equal(Object.keys(await same()).filter((p) => p.startsWith("批量/")).length, 600);
  });
} finally {
  await Promise.allSettled([quit(pc), quit(phone)]);
}
