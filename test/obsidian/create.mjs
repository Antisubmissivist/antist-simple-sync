// From nothing to synced devices by signing in to Cloudflare, and looking after the vaults there, in two real,
// isolated windows, against a stand-in for Cloudflare.
// Usage: node create.mjs <temp root> <port> [zh|en|ja] [folder for pictures]
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { wordsFor } from "../../src/plugin/words.ts";
import { files, launch, quit, sleep, sync, title, write } from "./app.mjs";
import { fakeCloudflare } from "./fake-cloudflare.mjs";

const [root, port, language = "zh", pictures] = process.argv.slice(2);
const t = wordsFor(language);
const PASSWORD = "一个好记的长密码";
const OTHER_PASSWORD = "又一个好记的长密码";
const step = async (name, work) => {
  await work();
  console.log(`OK  ${name} (${Math.round(performance.now() / 1000)}s)`);
};
const fake = await fakeCloudflare(Number(port), root, "Home", "Quiet Otter");
const { account } = fake;
const workers = () => account.owned("Home").workers;
const [pc, other] = await Promise.all([1, 2].map((i) => launch(`create-${language}-${i}`, Number(port) + 2000 + i, root, { language, hide: !pictures })));
const shot = async (name, app = pc) => {
  if (!pictures) return;
  await app.send("Emulation.setDeviceMetricsOverride", { width: 400, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const { data } = await app.send("Page.captureScreenshot", { format: "png" });
  await app.send("Emulation.clearDeviceMetricsOverride");
  writeFileSync(`${pictures}/${language}-${name}.png`, Buffer.from(data, "base64"));
};
/** The topmost window with this title: its text, or null. */
const shown = (app, title) => app.run((title) => [...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1)?.innerText ?? null, title);
const typeIn = (app, title, values) => app.run((title, values) => {
  const m = [...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1);
  values.forEach((v, i) => {
    if (v === null) return;
    const input = m.querySelectorAll("input:not([type=checkbox])")[i];
    input.value = v;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}, title, values);
/** Presses the button with this text, in the row with this name if there are several. */
const press = async (app, title, text, values = [], row = null) => {
  await typeIn(app, title, values);
  await app.run((title, text, row) => {
    const m = [...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1);
    const within = row === null ? m : [...m.querySelectorAll(".setting-item")].find((r) => r.querySelector(".setting-item-name")?.textContent === row);
    [...within.querySelectorAll("button")].find((b) => b.textContent === text).click();
  }, title, text, row);
};
const until = async (what, check, seconds = 60) => {
  for (let i = 0; i < seconds * 5; i++) {
    const r = await check();
    if (r) return r;
    await sleep(200);
  }
  throw new Error(`waited in vain: ${what}`);
};
const settings = (app = pc) => app.run(async () => {
  window.app.setting.open();
  window.app.setting.openTabById("antist-simple-sync");
  await new Promise((ok) => setTimeout(ok, 400));
  return [...window.app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].map((e) => e.textContent);
});
const closeSettings = (app = pc) => app.run(() => window.app.setting.close());
const closeTop = (app) => app.run(() => [...document.querySelectorAll(".modal")].at(-1).querySelector(".modal-close-button, .modal-header-button").click());
const plug = (app, work, ...args) => app.run(`(...a) => (${work})(window.app.plugins.plugins["antist-simple-sync"], ...a)`, ...args);
const prepare = (app) => plug(app, (p, port) => {
  p.cloudflare.api = `http://127.0.0.1:${port}/client/v4`;
  p.cloudflare.dash = `http://127.0.0.1:${port}`;
  p.cloudflare.address = (script, subdomain) => `http://127.0.0.1:${port}/at/${script}.${subdomain}`;
  window.pages = [];
  const { open } = window; // Obsidian opens its own windows with it, too
  window.open = (url, ...rest) => (/^https?:/.test(url) ? (window.pages.push(url), null) : open.call(window, url, ...rest));
}, port);
const start = async (app) => {
  await plug(app, (p) => p.ribbon.el.click());
  await until("the first window", () => shown(app, t.connectDevice));
};
/** What the browser does: the person agrees, and the page opens Obsidian again. */
const agree = async (app) => {
  await until("the page of Cloudflare", () => app.run(() => window.pages.length > 0));
  const answer = account.agree(await app.run(() => window.pages.splice(0).at(-1)));
  await app.run((answer) => { window.OBS_ACT({ action: "antist-simple-sync-login", ...answer }); }, answer);
  await until("the vaults", async () => (await shown(app, t.vaults))?.includes(t.vaultsNote));
  assert.equal(await shown(app, t.waitTitle), null);
};
const signIn = async (app) => {
  await start(app);
  await press(app, t.connectDevice, t.signIn);
  await agree(app);
};
const manage = async (app) => {
  await settings(app);
  await app.run((text) => [...window.app.setting.activeTab.containerEl.querySelectorAll("button")].find((b) => b.textContent === text).click(), t.manage);
  // On a computer the settings have a window of their own, and what is opened there goes with it.
  await until("the waiting window", () => app.run((title) => [...window.app.setting.activeTab.containerEl.ownerDocument.querySelectorAll(".modal-title")].some((e) => e.textContent === title), t.waitTitle));
  await closeSettings(app);
  await agree(app);
};
const names = (app) => app.run((title) => [...[...document.querySelectorAll(".modal")].find((m) => m.querySelector(".modal-title")?.textContent === title).querySelectorAll(".setting-item-name")].map((e) => e.textContent).filter((name) => name !== ""), t.vaults);
const synced = (app) => until("the first sync", () => plug(app, async (p) => {
  await p.sync();
  return p.status;
}).then((s) => new RegExp(`^${t.syncedAt("\\d\\d:\\d\\d")}$`).test(s)));
/** Both devices have the same notes, this many. */
const same = async (n) => {
  for (const d of [other, pc, other]) await sync(d);
  const there = await files(other);
  assert.equal(Object.keys(there).length, n);
  assert.deepEqual(there, await files(pc));
};
const keysOf = (name) => [...workers().values()].find((w) => w.bindings.some((b) => b.name === "VAULT_NAME" && b.text === name)).bindings.filter((b) => b.type === "secret_text").length;
const PAGES = [title("how", language), title("terms", language), t.source];
try {
  await Promise.all([pc, other].map(prepare));
  await step("not connected: signing in, the link instead, and the pages about the plugin", async () => {
    assert.deepEqual(await settings(), [t.signIn, t.another, ...PAGES]);
    await shot("0-settings");
    await closeSettings();
    await pc.run(async () => { await window.app.vault.createFolder("b"); });
    for (const n of ["a.md", "b/c.md"]) await write(pc, n, `${n}\n`);
    await start(pc);
    await shot("1-start");
  });
  await step("signing in: the page opens, and can be opened again", async () => {
    await press(pc, t.connectDevice, t.signIn);
    await until("the page", () => pc.run(() => window.pages.length === 1));
    assert.ok(await shown(pc, t.waitTitle));
    await shot("2-wait");
    await press(pc, t.waitTitle, t.reopen);
    assert.deepEqual(await pc.run(() => window.pages.length === 2 && window.pages[0] === window.pages[1]), true);
    await agree(pc);
    assert.ok((await shown(pc, t.vaults)).includes(t.vaultsNone));
    await shot("3-none");
  });
  await step("the terms can be read before agreeing, and two different passwords make nothing", async () => {
    await press(pc, t.vaults, t.makeNew);
    await until("the form", () => shown(pc, t.newVault));
    await shot("4-new");
    await pc.run((terms) => [...document.querySelectorAll(".modal a")].find((a) => a.textContent === terms).click(), PAGES[1]);
    await until("their text", async () => (await shown(pc, PAGES[1]))?.includes("MIT"));
    await closeTop(pc);
    await press(pc, t.newVault, t.makeNew, ["Notes", PASSWORD, "anders anders"]);
    await until("the message", async () => (await shown(pc, t.newVault)).includes(t.passwordsDiffer));
    await press(pc, t.newVault, t.makeNew, [" ", PASSWORD, PASSWORD]);
    await until("the message", async () => (await shown(pc, t.newVault)).includes(t.vaultNameMissing));
    assert.equal(workers().size, 0);
  });
  await step("a new vault: made, connected, the sign-in given back, and the notes go up", async () => {
    await press(pc, t.newVault, t.makeNew, ["Notes", PASSWORD, PASSWORD]);
    await until("the connection", () => plug(pc, (p) => p.connected));
    await until("everything closed", () => pc.run(() => document.querySelectorAll(".modal-container:not(.mod-settings) .setting-item").length === 0));
    await until("the sign-in given back", () => account.keys.size === 0);
    await synced(pc);
    assert.deepEqual(await settings(), [t.sync, t.auto, t.every, t.history, t.invite, t.vaults, t.password, ...PAGES]);
    await shot("5-connected");
    await closeSettings();
  });
  await step("the second device signs in to the same account and finds that vault", async () => {
    await write(other, "mine.md", "mine\n");
    await signIn(other);
    assert.deepEqual(await names(other), ["Notes", t.newVault]);
    await shot("6-found", other);
    await press(other, t.vaults, t.refresh);
    await until("the list again", async () => (await shown(other, t.vaults)).includes(t.vaultsNote) && (await names(other)).length === 2);
  });
  await step("another one of the same name is not made", async () => {
    await press(other, t.vaults, t.makeNew);
    await until("the form", () => shown(other, t.newVault));
    await press(other, t.newVault, t.makeNew, ["notes", PASSWORD, PASSWORD]);
    await until("the message", async () => (await shown(other, t.newVault)).includes(t.vaultNameTaken("notes")));
    await closeTop(other);
    assert.equal(workers().size, 1);
  });
  await step("choosing it needs only the password: wrong ones change nothing, and all notes of both are there", async () => {
    await press(other, t.vaults, t.use, [], "Notes");
    await until("the form", () => shown(other, "Notes"));
    for (const wrong of ["falsch falsch", "wieder falsch"]) {
      await press(other, "Notes", t.connect, [wrong]);
      await until("the message", async () => (await shown(other, "Notes")).includes(t.passwordWrong));
    }
    assert.equal(await plug(other, (p) => p.connected), false);
    await press(other, "Notes", t.connect, [PASSWORD]);
    await until("whether it is the same vault", () => shown(other, t.joinTitle));
    await press(other, t.joinTitle, t.joinYes);
    await until("the connection", () => plug(other, (p) => p.connected));
    await synced(other);
    await same(3);
    assert.equal(keysOf("Notes"), 2, "one key for each device, however often the password was wrong");
    assert.equal(account.keys.size, 0);
  });
  await step("a second vault beside it, in the other window, and back again", async () => {
    await manage(other);
    assert.ok((await shown(other, t.vaults)).includes(t.vaultHere));
    await press(other, t.vaults, t.makeNew);
    await until("the form", () => shown(other, t.newVault));
    assert.ok((await shown(other, t.newVault)).includes(t.newWhileConnected));
    await press(other, t.newVault, t.makeNew, ["Zwei", PASSWORD, PASSWORD]);
    await until("the second vault", () => workers().size === 2);
    await synced(other);
    await write(other, "only-here.md", "zwei\n");
    await sync(other);
    await manage(other);
    assert.deepEqual(await names(other), [t.mergeMany(2), "Notes", "Zwei", t.newVault]);
    await shot("7-two", other);
    await press(other, t.vaults, t.move, [], "Notes");
    await until("the question", () => shown(other, t.moveTitle));
    await press(other, t.moveTitle, t.connect, [PASSWORD]);
    await until("whether it is the same vault", () => shown(other, t.joinTitle));
    await press(other, t.joinTitle, t.joinYes);
    await until("the window to close", async () => (await shown(other, t.vaults)) === null);
    await synced(other);
    await same(4);
  });
  await step("deleting wants the name typed, says how much is in it, and leaves the others alone", async () => {
    await manage(pc);
    await press(pc, t.vaults, t.remove, [], "Zwei");
    const window_ = t.removeTitle("Zwei");
    await until("the number", async () => (await shown(pc, window_)).includes(t.removeCount(4)));
    const canPress = () => pc.run((title, text) => ![...[...document.querySelectorAll(".modal")].filter((m) => m.querySelector(".modal-title")?.textContent === title).at(-1).querySelectorAll("button")].find((b) => b.textContent === text).disabled, window_, t.removeForGood);
    assert.equal(await canPress(), false);
    await typeIn(pc, window_, ["Notes"]);
    assert.equal(await canPress(), false);
    assert.equal(workers().size, 2);
    await typeIn(pc, window_, ["Zwei"]);
    assert.equal(await canPress(), true);
    await shot("8-delete");
    await press(pc, window_, t.removeForGood);
    await until("the shorter list", async () => (await names(pc)).join() === ["Notes", t.newVault].join());
    assert.equal(workers().size, 1);
    await same(4);
  });
  await step("one more by mistake, with another password: one button on the first device puts both together", async () => {
    await closeTop(pc);
    await manage(other);
    await press(other, t.vaults, t.makeNew);
    await until("the form", () => shown(other, t.newVault));
    await press(other, t.newVault, t.makeNew, ["Drei", OTHER_PASSWORD, OTHER_PASSWORD]);
    await until("the third vault", () => workers().size === 2);
    await synced(other);
    await write(other, "third.md", "drei\n");
    await write(other, "a.md", "a.md\nlater, on the other one\n");
    await sync(other);
    for (const n of ["more.md", "even more.md"]) await write(pc, n, `${n}\n`); // so that the first one holds the most
    await sync(pc);
    assert.equal((await files(pc))["third.md"], undefined);
    await manage(pc);
    assert.deepEqual(await names(pc), [t.mergeMany(2), "Notes", "Drei", t.newVault]);
    await shot("9-many");
    await press(pc, t.vaults, t.merge);
    await until("how much is in them", async () => (await shown(pc, t.merge))?.includes(t.mergeTarget));
    await shot("10-merge");
    await press(pc, t.merge, t.merge, [PASSWORD]);
    await until("the other password is asked for", async () => (await shown(pc, t.merge)).includes(t.mergePasswordOf("Drei · Home")));
    assert.ok((await shown(pc, t.merge)).includes(t.mergePasswordWrong("Drei · Home")));
    await shot("11-password");
    await press(pc, t.merge, t.merge, [PASSWORD, OTHER_PASSWORD]);
    await until("the end", async () => (await shown(pc, t.merge)) === null);
    await until("the notes", async () => (await files(pc))["third.md"] !== undefined);
    const here = await files(pc);
    assert.deepEqual([here["third.md"], here["a.md"], Object.keys(here).length], ["drei\n", "a.md\nlater, on the other one\n", 7]);
    assert.ok(await pc.run((text) => [...document.querySelectorAll(".notice")].some((n) => n.innerText.includes(text)), t.mergeDone(7)));
  });
  await step("the other device comes over by itself, and says so", async () => {
    await plug(other, (p) => p.sync());
    await until("the message", () => other.run((text) => [...document.querySelectorAll(".notice")].some((n) => n.innerText.includes(text)), t.followed("Notes")));
    await synced(other);
    await same(7);
  });
  await step("what was put in is marked, and needs no typing to be deleted", async () => {
    await press(pc, t.vaults, t.refresh);
    await until("the mark", async () => (await shown(pc, t.vaults))?.includes(t.mergedInto("Notes")));
    assert.deepEqual(await names(pc), ["Notes", "Drei", t.newVault]);
    await shot("12-merged");
    await press(pc, t.vaults, t.remove, [], "Drei");
    const window_ = t.removeTitle("Drei");
    assert.ok((await shown(pc, window_)).includes(t.removeMerged("Notes")));
    await press(pc, window_, t.removeForGood);
    await until("the shorter list", async () => (await names(pc)).join() === ["Notes", t.newVault].join());
    assert.equal(workers().size, 1);
    await same(7);
  });
  await step("deleting the one in use: this device stops, the other one is told, and all notes stay", async () => {
    const before = await files(pc);
    await press(pc, t.vaults, t.remove, [], "Notes");
    const window_ = t.removeTitle("Notes");
    assert.ok((await shown(pc, window_)).includes(t.removeHere));
    await until("the number", async () => (await shown(pc, window_)).includes(t.removeCount(7)));
    await press(pc, window_, t.removeForGood, ["Notes"]);
    await until("the empty list", async () => (await shown(pc, t.vaults))?.includes(t.vaultsNone));
    assert.equal(await plug(pc, (p) => p.connected), false);
    await closeTop(pc);
    await plug(other, (p) => p.sync(true));
    assert.equal(await plug(other, (p) => p.status), t.cloudGone);
    for (const d of [pc, other]) assert.deepEqual(await files(d), before);
  });
  await step("a new one in its place, and the other device joins by link", async () => {
    await signIn(pc);
    await press(pc, t.vaults, t.makeNew);
    await until("the form", () => shown(pc, t.newVault));
    assert.equal(await pc.run(() => [...document.querySelectorAll(".modal")].at(-1).querySelector("input").value), "vault", "named like the one on the device");
    await press(pc, t.newVault, t.makeNew, [null, PASSWORD, PASSWORD]);
    await until("the connection", () => plug(pc, (p) => p.connected));
    await synced(pc);
    const link = await plug(pc, (p) => p.link);
    await other.run((link) => { window.OBS_ACT({ action: "antist-simple-sync", code: new URL(link).searchParams.get("code") }); }, link);
    await until("the question", () => shown(other, t.moveTitle));
    await press(other, t.moveTitle, t.connect, [PASSWORD]);
    await until("whether it is the same vault", () => shown(other, t.joinTitle));
    await press(other, t.joinTitle, t.joinYes);
    await until("the move", () => plug(other, (p, link) => p.connected && p.link === link, link));
    await same(7);
    await plug(other, (p) => p.disconnect());
    await start(other);
    await press(other, t.connectDevice, t.join);
    await until("the field for the link", async () => (await shown(other, t.connectDevice))?.includes(t.joinLinkDesc));
    await press(other, t.connectDevice, t.connect, [link, PASSWORD]);
    await until("whether it is the same vault", () => shown(other, t.joinTitle));
    await press(other, t.joinTitle, t.joinYes);
    await until("the connection", () => plug(other, (p) => p.connected));
    await same(7);
  });
} catch (e) {
  console.log(account.asked.slice(-12).join("\n"));
  for (const d of [pc, other]) console.log("--", await d.run(() => [...document.querySelectorAll(".modal, .notice")].map((m) => m.innerText).join("\n==\n")).catch(() => ""));
  throw e;
} finally {
  await Promise.all([pc, other].map((a) => quit(a).catch(() => {})));
  fake.close();
}
