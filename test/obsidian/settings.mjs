// The settings page and Obsidian's own settings search in a real, isolated window. Usage: node settings.mjs <temp root> <server url> <token>
import assert from "node:assert/strict";
import { code, launch, quit } from "./app.mjs";

const [root, url, token] = process.argv.slice(2);
const PASSWORD = "两台设备同一个密码";
let app = await launch("settings", 9343, root);

const step = async (name, work) => {
  await work();
  console.log(`OK  ${name} (${Math.round(performance.now() / 1000)}s)`);
};
/** Types into the search field of the settings and returns what it lists for this plugin. */
const search = (text) => app.run(async (text) => {
  const s = window.app.setting;
  if (!s.isOpen) s.open();
  const { inputEl } = s.searchComponent;
  inputEl.value = text;
  inputEl.dispatchEvent(new inputEl.ownerDocument.defaultView.Event("input", { bubbles: true }));
  await new Promise((ok) => setTimeout(ok, 700));
  return s.searchResultsEl.innerText;
}, text);
const finds = async (text, name) => assert.ok((await search(text)).includes(name), `searching ${text} must list ${name}, but lists: ${await search(text)}`);
const misses = async (text, name) => assert.ok(!(await search(text)).includes(name), `searching ${text} must not list ${name}`);
/** The rows on the page: name, description and button. */
const rows = () => app.run(async () => {
  window.app.setting.open();
  window.app.setting.openTabById("antist-simple-sync");
  await new Promise((ok) => setTimeout(ok, 300));
  return [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item")].map((r) => ({
    name: r.querySelector(".setting-item-name").textContent, desc: r.querySelector(".setting-item-description").textContent, button: r.querySelector("button")?.textContent ?? "",
  }));
});
/** Fills in the form, in the page or in the window that the QR code opens, and returns what it says afterwards. */
const fill = (where, values) => app.run(async (where, values) => {
  const place = () => (where === "page" ? window.app.setting.activeTab.containerEl : [...document.querySelectorAll(".modal")].at(-1));
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const type = (el, v) => { el.value = v; el.dispatchEvent(new el.ownerDocument.defaultView.Event("input", { bubbles: true })); };
  const form = place();
  [...form.querySelectorAll("input")].forEach((el, i) => type(el, values[i]));
  const button = [...form.querySelectorAll("button")].find((b) => b.textContent === "连接");
  button.click();
  for (let i = 0; i < 100; i++) {
    await wait(100);
    // The first device is asked for its password once more.
    const again = window.activeDocument.querySelectorAll(".modal");
    for (const m of [...again, ...document.querySelectorAll(".modal")]) {
      const ok = [...m.querySelectorAll("button")].find((b) => b.textContent === "确定");
      if (ok) { type(m.querySelector("input"), values.at(-1)); ok.click(); }
    }
    if (window.app.plugins.plugins["antist-simple-sync"].connected || (button.textContent === "连接" && button.isConnected)) break;
  }
  await wait(1500);
  return button.isConnected ? button.closest(".setting-item").querySelector(".setting-item-description").textContent : "";
}, where, values);

const BEFORE = ["连接码", "密码", "连接这台设备"];
const AFTER = ["同步", "自动同步", "找回旧内容", "连接手机或其他电脑", "密码"];
try {
  await step("before connecting, the search finds the rows by name, description and alias", async () => {
    await finds("连接码", "连接码");
    await finds("上锁后才上传", "密码");
    await finds("QR code", "连接码");
    await finds("Antist", "Antist Simple Sync");
    await misses("找回旧内容", "被换掉的句子");
    assert.deepEqual((await rows()).map((r) => r.name), BEFORE);
  });
  await step("a problem is told next to the button, and the form keeps working", async () => {
    await rows();
    assert.match(await fill("page", ["不是连接码", PASSWORD]), /^连接码不完整/);
    assert.equal(await fill("page", [code(url, token), PASSWORD]), "");
  });
  await step("after connecting, page and search change by themselves", async () => {
    const names = await app.run(() => [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].map((e) => e.textContent));
    assert.deepEqual(names, AFTER);
    for (const [text, name] of [["自动同步", "自动同步"], ["历史记录", "找回旧内容"], ["二维码", "连接手机或其他电脑"], ["iPhone", "连接手机或其他电脑"], ["password", "密码"], ["立即同步", "同步"]]) await finds(text, name);
    await misses("粘贴连接码", "连接这台设备");
  });
  await step("the status on the page follows a sync, and the switch works", async () => {
    await rows();
    const r = await app.run(async () => {
      const p = window.app.plugins.plugins["antist-simple-sync"];
      const el = window.app.setting.activeTab.containerEl;
      const desc = () => el.querySelector(".setting-item-description").textContent;
      const seen = new Set();
      const look = setInterval(() => seen.add(desc()), 5);
      [...el.querySelectorAll("button")].find((b) => b.textContent === "立即同步").click();
      await new Promise((ok) => setTimeout(ok, 2000));
      clearInterval(look);
      const was = p.auto;
      el.querySelector(".checkbox-container").click();
      const now = p.auto;
      el.querySelector(".checkbox-container").click();
      return { same: desc() === p.status, status: p.status, was, now, back: p.auto };
    });
    assert.deepEqual({ ...r, status: "" }, { same: true, status: "", was: true, now: false, back: true }, JSON.stringify(r));
  });
  await step("after a restart the search knows it without the page having been opened", async () => {
    await quit(app);
    app = await launch("settings", 9343, root);
    await finds("二维码", "连接手机或其他电脑");
    await misses("粘贴连接码", "连接这台设备");
  });
  await step("choosing a result opens the page at that row", async () => {
    await search("历史记录");
    const at = await app.run(async () => {
      const s = window.app.setting;
      const hit = [...s.searchResultsEl.querySelectorAll("*")].filter((e) => e.childElementCount === 0 && e.textContent.includes("找回旧内容"))[0];
      hit.click();
      await new Promise((ok) => setTimeout(ok, 700));
      return s.activeTab.id;
    });
    assert.equal(at, "antist-simple-sync");
  });
  await step("leaving brings the form back, and the QR code's window connects again", async () => {
    await rows();
    await app.run(async () => {
      [...window.app.setting.activeTab.containerEl.querySelectorAll("button")].find((b) => b.textContent === "退出").click();
      await new Promise((ok) => setTimeout(ok, 800));
    });
    assert.deepEqual((await rows()).map((r) => r.name), BEFORE);
    await misses("二维码", "连接手机或其他电脑");
    await app.run(async (link) => {
      window.app.setting.close();
      window.OBS_ACT({ action: "antist-simple-sync", code: link }); // what opening the link from the QR code does
      await new Promise((ok) => setTimeout(ok, 500));
    }, code(url, token));
    assert.match(await fill("window", ["错的密码错的密码"]), /^密码不对/);
    assert.equal(await fill("window", [PASSWORD]), "");
    assert.deepEqual((await rows()).map((r) => r.name), AFTER);
  });
} finally {
  await quit(app).catch(() => {});
}
