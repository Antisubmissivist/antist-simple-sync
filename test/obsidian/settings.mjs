// The settings page and Obsidian's own settings search in a real, isolated window,
// in one of the languages. Usage: node settings.mjs <temp root> <server url> <token> [zh|en|ja]
import assert from "node:assert/strict";
import { wordsFor } from "../../src/plugin/words.ts";
import { code, launch, quit, title } from "./app.mjs";

const [root, url, token, language = "zh"] = process.argv.slice(2);
const t = wordsFor(language);
const PORT = { zh: 9343, en: 9344, ja: 9345 }[language];
const PASSWORD = "两台设备同一个密码";
let app = await launch(`settings-${language}`, PORT, root, { language });

const step = async (name, work) => {
  const note = await work();
  console.log(`OK  ${name}${note ? `: ${note}` : ""} (${Math.round(performance.now() / 1000)}s)`);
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
/** What opening the link from the QR code does. */
const scan = (link) => app.run(async (link) => {
  window.app.setting.close();
  window.OBS_ACT({ action: "antist-simple-sync", code: link });
  await new Promise((ok) => setTimeout(ok, 500));
}, link);
const closeTop = () => app.run(() => { [...document.querySelectorAll(".modal")].at(-1).querySelector(".modal-close-button, .modal-header-button").click(); });
/** Fills in the form in the topmost window and returns what it says afterwards. */
const fill = (values) => app.run(async (values, t) => {
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const type = (el, v) => { el.value = v; el.dispatchEvent(new el.ownerDocument.defaultView.Event("input", { bubbles: true })); };
  const form = [...document.querySelectorAll(".modal")].at(-1);
  [...form.querySelectorAll("input")].forEach((el, i) => type(el, values[i]));
  const button = [...form.querySelectorAll("button")].find((b) => b.textContent === t.connect);
  button.click();
  for (let i = 0; i < 100; i++) {
    await wait(100);
    // The first device is asked for its password once more.
    const again = window.activeDocument.querySelectorAll(".modal");
    for (const m of [...again, ...document.querySelectorAll(".modal")]) {
      const ok = [...m.querySelectorAll("button")].find((b) => b.textContent === t.ok);
      if (ok) { type(m.querySelector("input"), values.at(-1)); ok.click(); }
    }
    if (window.app.plugins.plugins["antist-simple-sync"].connected || (button.textContent === t.connect && button.isConnected)) break;
  }
  await wait(1500);
  return button.isConnected ? button.closest(".setting-item").querySelector(".setting-item-description").textContent : "";
}, values, { connect: t.connect, ok: t.ok });

const ABOUT = [title("how", language), title("terms", language), t.source];
const BEFORE = [t.toCloudflare, t.another, ...ABOUT];
const AFTER = [t.sync, t.auto, t.every, t.history, t.invite, t.password, ...ABOUT];
try {
  await step("before connecting, the search finds the rows by name, description and alias", async () => {
    await finds(t.toCloudflare, t.toCloudflare);
    await finds(t.anotherDesc.slice(4, 16).trim(), t.another);
    await finds("QR code", t.another);
    await finds("Antist", "Antist Simple Sync");
    await misses(t.history, t.history);
    assert.deepEqual((await rows()).map((r) => r.name), BEFORE);
  });
  await step("a problem is told next to the button, and the form keeps working", async () => {
    await scan("broken");
    assert.match(await fill([PASSWORD]), new RegExp(t.linkIncomplete));
    await closeTop();
    await scan(code(url, token));
    assert.match(await fill(["short"]), /8/);
    assert.equal(await fill([PASSWORD]), "");
    await rows();
  });
  await step("after connecting, page and search change by themselves", async () => {
    const names = await app.run(() => [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].map((e) => e.textContent));
    assert.deepEqual(names, AFTER);
    for (const [text, name] of [[t.auto, t.auto], [t.historyAliases[0], t.history], ["iPhone", t.invite], ["password", t.password], [t.syncNow, t.sync], ["interval", t.every], ["minutes", t.every], ["privacy", ABOUT[1]], ["how it works", ABOUT[0]], ["source code", t.source]]) await finds(text, name);
    await misses(t.toCloudflare, t.toCloudflare);
  });
  await step("the status on the page follows a sync, and the switch works", async () => {
    await rows();
    const r = await app.run(async (syncNow) => {
      const p = window.app.plugins.plugins["antist-simple-sync"];
      const el = window.app.setting.activeTab.containerEl;
      const desc = () => el.querySelector(".setting-item-description").textContent;
      const seen = new Set();
      const look = setInterval(() => seen.add(desc()), 5);
      [...el.querySelectorAll("button")].find((b) => b.textContent === syncNow).click();
      await new Promise((ok) => setTimeout(ok, 2000));
      clearInterval(look);
      const [shown, status] = [desc(), p.status]; // before the switch, which starts a sync of its own
      const was = p.auto;
      el.querySelector(".checkbox-container").click();
      const now = p.auto;
      el.querySelector(".checkbox-container").click();
      return { same: shown === status, status, was, now, back: p.auto };
    }, t.syncNow);
    assert.match(r.status, new RegExp(`^${t.syncedAt("\\d\\d:\\d\\d")}$`));
    assert.deepEqual({ ...r, status: "" }, { same: true, status: "", was: true, now: false, back: true }, JSON.stringify(r));
  });
  await step("the minutes between syncs: good ones are taken at once, bad ones never", async () => {
    const found = await rows();
    assert.equal(found.find((r) => r.name === t.every).desc, t.everyDesc(1));
    const typed = (text, leaves = false) => app.run(async (name, text, leaves) => {
      const el = window.app.setting.activeTab.containerEl;
      const row = [...el.querySelectorAll(".setting-item")].find((r) => r.querySelector(".setting-item-name").textContent === name);
      const input = row.querySelector("input");
      const { Event } = input.ownerDocument.defaultView;
      if (text !== null) { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); }
      if (leaves) input.dispatchEvent(new Event("blur"));
      const desc = row.querySelector(".setting-item-description");
      return { shown: input.value, desc: desc.textContent, warns: desc.classList.contains("mod-warning"), every: window.app.plugins.plugins["antist-simple-sync"].every, keys: input.inputMode };
    }, t.every, text, leaves);
    assert.deepEqual(await typed("15"), { shown: "15", desc: t.everyDesc(15), warns: false, every: 15, keys: "numeric" });
    for (const bad of ["", "0", "-3", "2.5", "abc", "1441"]) {
      const r = await typed(bad);
      assert.deepEqual({ ...r, keys: "" }, { shown: bad, desc: t.everyWrong(15), warns: true, every: 15, keys: "" }, bad);
    }
    assert.deepEqual(await typed(null, true), { shown: "15", desc: t.everyDesc(15), warns: false, every: 15, keys: "numeric" });
    const off = await app.run(async (name) => {
      const el = window.app.setting.activeTab.containerEl;
      const desc = () => [...el.querySelectorAll(".setting-item")].find((r) => r.querySelector(".setting-item-name").textContent === name).querySelector(".setting-item-description").textContent;
      el.querySelector(".checkbox-container").click();
      const while_ = desc();
      el.querySelector(".checkbox-container").click();
      return [while_, desc()];
    }, t.every);
    assert.deepEqual(off, [t.everyOff, t.everyDesc(15)]);
    assert.equal((await rows()).find((r) => r.name === t.every).desc, t.everyDesc(15), "still there when the page is opened again");
  });
  await step("the two pages about the plugin open, with their drawings, and the button in there counts", async () => {
    await rows();
    const open = (name) => app.run(async (name, word) => {
      const row = [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item")].find((r) => r.querySelector(".setting-item-name").textContent === name);
      [...row.querySelectorAll("button")].find((b) => b.textContent === word).click();
      const modal = [...row.ownerDocument.querySelectorAll(".modal")].at(-1); // the settings may have a window of their own
      for (let i = 0; i < 100 && modal.querySelectorAll("code.language-mermaid").length > 0; i++) await new Promise((ok) => setTimeout(ok, 100));
      await new Promise((ok) => setTimeout(ok, 1500));
      return { title: modal.querySelector(".modal-title").textContent, text: modal.querySelector(".markdown-rendered").innerText, drawings: modal.querySelectorAll(".mermaid > svg").length, list: modal.querySelectorAll("li").length, wide: modal.querySelector(".markdown-rendered").scrollWidth - modal.querySelector(".markdown-rendered").clientWidth };
    }, name, t.open);
    const closePage = () => app.run(() => { [...window.app.setting.activeTab.containerEl.ownerDocument.querySelectorAll(".modal")].at(-1).querySelector(".modal-close-button, .modal-header-button").click(); });
    assert.match((await rows()).at(-1).desc, /^https:\/\/github\.com\/Antisubmissivist\/antist-simple-sync$/);
    const terms = await open(ABOUT[1]);
    assert.equal(terms.title, ABOUT[1]);
    assert.equal(terms.list, 12);
    await closePage();
    const how = await open(ABOUT[0]);
    assert.deepEqual([how.title, how.drawings, how.list, how.wide], [ABOUT[0], 2, 15, 0]);
    const descs = () => app.run(() => [...[...window.app.setting.activeTab.containerEl.ownerDocument.querySelectorAll(".modal")].at(-1).querySelectorAll(".setting-item-description")].map((e) => e.textContent));
    assert.match((await descs())[0], new RegExp(`^${t.tried(0, 0, 0).slice(0, 8)}`));
    await app.run(async (word) => {
      const button = [...[...window.app.setting.activeTab.containerEl.ownerDocument.querySelectorAll(".modal")].at(-1).querySelectorAll("button")].find((b) => b.textContent === word);
      for (let i = 0; i < 40; i++) { button.click(); await new Promise((ok) => setTimeout(ok, 50)); }
      await new Promise((ok) => setTimeout(ok, 1200));
    }, t.syncNow);
    const [tried, soFar] = await descs();
    assert.ok([0, 1, 2, 3].some((syncs) => [2, 4, 8].some((pause) => tried === t.tried(40, syncs, pause))), tried);
    assert.match(soFar, /\d{4}-\d\d-\d\d/);
    await closePage();
    return tried;
  });
  await step("after a restart the search knows it without the page having been opened", async () => {
    await quit(app);
    app = await launch(`settings-${language}`, PORT, root, { language });
    await finds(t.invite, t.invite);
    await misses(t.toCloudflare, t.toCloudflare);
    assert.equal(await app.run(() => window.app.plugins.plugins["antist-simple-sync"].every), 15);
  });
  await step("choosing a result opens the page at that row", async () => {
    await search(t.historyAliases[0]);
    const at = await app.run(async (name) => {
      const s = window.app.setting;
      const hit = [...s.searchResultsEl.querySelectorAll("*")].filter((e) => e.childElementCount === 0 && e.textContent.includes(name))[0];
      hit.click();
      await new Promise((ok) => setTimeout(ok, 700));
      return s.activeTab.id;
    }, t.history);
    assert.equal(at, "antist-simple-sync");
  });
  await step("leaving brings the form back, and the QR code's window connects again", async () => {
    await rows();
    await app.run(async (leave) => {
      [...window.app.setting.activeTab.containerEl.querySelectorAll("button")].find((b) => b.textContent === leave).click();
      await new Promise((ok) => setTimeout(ok, 800));
    }, t.leave);
    assert.deepEqual((await rows()).map((r) => r.name), BEFORE);
    await misses(t.invite, t.invite);
    await scan(code(url, token));
    assert.match(await fill(["错的密码错的密码"]), new RegExp(t.passwordWrong));
    assert.equal(await fill([PASSWORD]), "");
    assert.deepEqual((await rows()).map((r) => r.name), AFTER);
  });
} finally {
  await quit(app).catch(() => {});
}
