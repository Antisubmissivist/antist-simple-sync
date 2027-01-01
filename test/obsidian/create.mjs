// From nothing to a synced second device by pressing the one button, in two real, isolated windows, against a
// stand-in for Cloudflare. Usage: node create.mjs <temp root> <port> [zh|en|ja] [folder for pictures]
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { wordsFor } from "../../src/plugin/words.ts";
import { files, launch, quit, sleep, sync, title, write } from "./app.mjs";
import { fakeCloudflare } from "./fake-cloudflare.mjs";

const [root, port, language = "zh", pictures] = process.argv.slice(2);
const t = wordsFor(language);
const PASSWORD = "一个好记的长密码";
const step = async (name, work) => {
  await work();
  console.log(`OK  ${name} (${Math.round(performance.now() / 1000)}s)`);
};
const fake = await fakeCloudflare(Number(port), root);
const [pc, other] = await Promise.all([1, 2].map((i) => launch(`create-${language}-${i}`, Number(port) + 2000 + i, root, { language, hide: !pictures })));
const shot = async (name) => {
  if (!pictures) return;
  await pc.send("Emulation.setDeviceMetricsOverride", { width: 400, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const { data } = await pc.send("Page.captureScreenshot", { format: "png" });
  await pc.send("Emulation.clearDeviceMetricsOverride");
  writeFileSync(`${pictures}/${language}-${name}.png`, Buffer.from(data, "base64"));
};
/** The topmost window with this title: its text, or null. */
const shown = (app, title) => app.run((title) => [...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1)?.innerText ?? null, title);
const press = (app, title, text, values = []) => app.run((title, text, values) => {
  const m = [...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1);
  values.forEach((v, i) => {
    const input = m.querySelectorAll("input")[i];
    input.value = v;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  [...m.querySelectorAll("button")].find((b) => b.textContent === text).click();
}, title, text, values);
const until = async (what, check, seconds = 60) => {
  for (let i = 0; i < seconds * 5; i++) {
    const r = await check();
    if (r) return r;
    await sleep(200);
  }
  throw new Error(`waited in vain: ${what}`);
};
const settings = () => pc.run(async () => {
  window.app.setting.open();
  window.app.setting.openTabById("antist-simple-sync");
  await new Promise((ok) => setTimeout(ok, 400));
  const names = [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].map((e) => e.textContent);
  return names;
});
const closeSettings = () => pc.run(() => window.app.setting.close());
const prepare = (app) => app.run((port) => {
  const p = window.app.plugins.plugins["antist-simple-sync"];
  p.cloudflare.api = `http://127.0.0.1:${port}`;
  p.cloudflare.address = (subdomain) => `http://127.0.0.1:${subdomain}`;
  window.pages = [];
  const { open } = window; // Obsidian opens its own windows with it, too
  window.open = (url, ...rest) => (/^https?:/.test(url) ? (window.pages.push(url), null) : open.call(window, url, ...rest));
}, port);
const connect = async () => {
  await pc.run(() => window.app.plugins.plugins["antist-simple-sync"].ribbon.el.click());
  await until("the first window", () => shown(pc, t.connectDevice));
  await press(pc, t.connectDevice, t.connect);
  await until("the form", () => shown(pc, t.toCloudflare));
};
try {
  await Promise.all([pc, other].map(prepare));
  await step("one button in the settings, the pages about the plugin, and nowhere a code", async () => {
    assert.deepEqual(await settings(), [t.toCloudflare, t.another, title("how", language), title("terms", language), t.source]);
    await closeSettings();
    for (const n of ["a.md", "b/c.md"]) {
      if (n.includes("/")) await pc.run(async () => { await window.app.vault.createFolder("b"); });
      await write(pc, n, `${n}\n`);
    }
    await connect();
    await shot("1-create");
  });
  await step("the terms of the plugin can be read before agreeing to them", async () => {
    const terms = title("terms", language);
    await pc.run((terms) => [...document.querySelectorAll(".modal a")].find((a) => a.textContent === terms).click(), terms);
    const text = await until("the terms", () => shown(pc, terms));
    await until("their text", async () => (await shown(pc, terms)).includes("MIT"));
    assert.ok(text !== null);
    await pc.run(() => [...document.querySelectorAll(".modal")].at(-1).querySelector(".modal-close-button, .modal-header-button").click());
    await until("the form again", async () => (await shown(pc, terms)) === null && (await shown(pc, t.toCloudflare)) !== null);
  });
  await step("two different passwords: said, and Cloudflare is not asked", async () => {
    await press(pc, t.toCloudflare, t.agree, [PASSWORD, "anders anders"]);
    await until("the message", async () => (await shown(pc, t.toCloudflare)).includes(t.passwordsDiffer));
    assert.deepEqual(fake.asked, []);
  });
  await step("one press: cloud made, connected, page of Cloudflare opened", async () => {
    await press(pc, t.toCloudflare, t.agree, [PASSWORD, PASSWORD]);
    await sleep(300);
    assert.ok((await shown(pc, t.toCloudflare)).includes(t.making));
    await until("the last step", () => shown(pc, t.claimTitle));
    assert.deepEqual(await pc.run(() => window.pages), ["https://dash.cloudflare.com/claim-preview?claimToken=test"]);
    assert.equal(await shown(pc, t.toCloudflare), null, "the form is gone");
    await shot("2-claim");
    await press(pc, t.claimTitle, t.openCloudflare);
    assert.equal(await pc.run(() => window.pages.length), 2);
  });
  await step("as soon as the new address works, the notes go up", async () => {
    await until("the first sync", () => pc.run(async () => {
      const p = window.app.plugins.plugins["antist-simple-sync"];
      await p.sync();
      return p.status;
    }).then((s) => s !== t.cloudWaking && s !== t.syncing && s));
    assert.match(await pc.run(() => window.app.plugins.plugins["antist-simple-sync"].status), new RegExp(t.syncedAt("\\d\\d:\\d\\d")));
  });
  await step("the reminder stays in the settings until it is confirmed", async () => {
    await pc.run(() => document.querySelectorAll(".modal-container .modal:not(.mod-settings) .modal-close-button, .modal:not(.mod-settings) .modal-header-button").forEach((b) => b.click()));
    assert.equal((await settings())[0], t.claimTitle);
    await pc.run((text) => [...window.app.setting.activeTab.containerEl.querySelectorAll("button")].find((b) => b.textContent === text).click(), t.claimed);
    assert.equal((await settings())[0], t.sync);
    await closeSettings();
  });
  await step("the second device opens the link, needs only the password, and has all notes", async () => {
    const link = await pc.run(() => window.app.plugins.plugins["antist-simple-sync"].link);
    await other.run((link) => { window.OBS_ACT({ action: "antist-simple-sync", code: new URL(link).searchParams.get("code") }); }, link);
    await until("the form", () => shown(other, t.connectDevice));
    await press(other, t.connectDevice, t.connect, [PASSWORD]);
    await until("the notes", async () => Object.keys(await files(other)).length === 2);
    assert.deepEqual(await files(other), await files(pc));
    await write(other, "a.md", "a.md\nfrom the other one\n");
    for (const d of [other, pc]) assert.deepEqual((await sync(d)).errors ?? "busy", []);
    assert.deepEqual(await files(other), await files(pc));
  });
  await step("taken away because nobody confirmed: said, and nothing is lost", async () => {
    fake.remove(Number(port) + 1);
    await pc.run(() => {
      const s = window.app.secretStorage;
      const c = JSON.parse(s.getSecret("antist-simple-sync"));
      s.setSecret("antist-simple-sync", JSON.stringify({ ...c, claim: { url: "", by: Date.now() - 1 } }));
      return window.app.plugins.plugins["antist-simple-sync"].sync(true);
    });
    assert.equal(await pc.run(() => window.app.plugins.plugins["antist-simple-sync"].status), t.cloudGone);
  });
  await step("connecting anew makes another cloud, and all notes go there", async () => {
    const before = await files(pc);
    assert.equal(Object.keys(before).length, 2);
    await pc.run(() => window.app.plugins.plugins["antist-simple-sync"].disconnect());
    await connect();
    await press(pc, t.toCloudflare, t.agree, [PASSWORD, PASSWORD]);
    await until("the last step", () => shown(pc, t.claimTitle));
    assert.deepEqual(await files(pc), before);
    await until("the first sync", () => pc.run(async () => {
      const p = window.app.plugins.plugins["antist-simple-sync"];
      await p.sync();
      return p.engine.cloud.call("hello", { marks: [] }).then((r) => r.header.notes > 0, () => false);
    }));
    const there = await pc.run(async () => (await window.app.plugins.plugins["antist-simple-sync"].engine.cloud.call("hello", { marks: [] })).header.notes);
    assert.equal(there, 2);
    assert.equal(fake.accounts.size, 2);
  });
} catch (e) {
  console.log(fake.asked.join("\n"), "\n", await shown(pc, t.toCloudflare).catch(() => ""));
  throw e;
} finally {
  await Promise.all([pc, other].map((a) => quit(a).catch(() => {})));
  fake.close();
}
