// The settings page and Obsidian's own settings search in a real, isolated window,
// in one of the languages. Usage: node settings.mjs <temp root> <server url> <token> [zh|en|ja]
import assert from "node:assert/strict";
import { wordsFor } from "../../src/plugin/words.ts";
import { code, launch, quit } from "./app.mjs";

const [root, url, token, language = "zh"] = process.argv.slice(2);
const t = wordsFor(language);
const PORT = { zh: 9343, en: 9344, ja: 9345 }[language];
const PASSWORD = "两台设备同一个密码";
let app = await launch(`settings-${language}`, PORT, root, { language });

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

const BEFORE = [t.toCloudflare, t.another];
const AFTER = [t.sync, t.auto, t.history, t.invite, t.password];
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
    for (const [text, name] of [[t.auto, t.auto], [t.historyAliases[0], t.history], ["iPhone", t.invite], ["password", t.password], [t.syncNow, t.sync]]) await finds(text, name);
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
  await step("after a restart the search knows it without the page having been opened", async () => {
    await quit(app);
    app = await launch(`settings-${language}`, PORT, root, { language });
    await finds(t.invite, t.invite);
    await misses(t.toCloudflare, t.toCloudflare);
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
