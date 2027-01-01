// The button and the state on a phone, in an isolated window of that size in Obsidian's own phone mode. On iPhones and
// Android phones Obsidian hands its buttons to the system: here the test takes the place of the system and gets
// exactly the messages that such a phone would get. Then the same where Obsidian draws the buttons itself, as it does
// on tablets, and on phones with that setting.
// Usage: node phone.mjs <temp root> <server url> <token> iphone|android [folder for pictures]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { wordsFor } from "../../src/plugin/words.ts";
import { code, connect, launch, quit, sleep, write } from "./app.mjs";

const [root, url, token, kind, pictures] = process.argv.slice(2);
const android = kind === "android";
assert.ok(android || kind === "iphone");
const t = wordsFor("zh");
const step = async (name, work) => {
  const note = await work();
  console.log(`OK  ${name}${note ? `: ${note}` : ""} (${Math.round(performance.now() / 1000)}s)`);
};
const save = (name, data) => pictures && writeFileSync(`${pictures}/${kind}-${name}.png`, Buffer.from(data, "base64"));
// A hidden window gets no touches.
const app = await launch(kind, android ? 9354 : 9353, root, { hide: false });
const shot = async (name) => pictures && save(name, (await app.send("Page.captureScreenshot", { format: "png" }, 15_000)).data);

/** The one thing that is changed in Obsidian, in memory only: it asks for the system's buttons outside of an iPhone too. */
async function actAsSystem() {
  const only = /if\(!(\w+)\.isIosApp&&!\w+\.isAndroidApp\)return null;(let \w+=\w+\("nativeChrome"\))/;
  const found = new Promise((done) => app.on.set("Fetch.requestPaused", async ({ requestId, responseHeaders }) => {
    const { body, base64Encoded } = await app.send("Fetch.getResponseBody", { requestId });
    const text = Buffer.from(body, base64Encoded ? "base64" : "utf8").toString("utf8");
    await app.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders, body: Buffer.from(text.replace(only, "window.platform=$1;$2")).toString("base64") });
    done(only.test(text));
  }));
  await app.send("Fetch.enable", { patterns: [{ urlPattern: "*/app.js*", requestStage: "Response" }] });
  await app.send("Page.enable");
  await app.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.got = [];
    window.webkit = { messageHandlers: { nativeChrome: { postMessage: (m) => window.got.push({ at: performance.now(), m: JSON.parse(JSON.stringify(m)) }) } } };
  ` });
  return found;
}
/** Our button as the system was told of it: every change in order, newest last. */
const told = () => app.run(() => {
  const list = [];
  for (const { at, m } of window.got) {
    const all = m.groups?.find((g) => g.id === "view-actions" && !g.hidden)?.buttons ?? (m.bars?.hidden ? null : m.bars?.header?.actions);
    if (!all) continue;
    // The others are Obsidian's own: "more" and the one for the side bar on the right.
    const mine = all.filter((b) => /^view-actions:\d+$/.test(b.id));
    const now = { at, count: mine.length, id: mine[0]?.id, title: mine[0]?.title, image: mine[0]?.image ?? null, symbol: mine[0]?.symbol ?? null, all: all.length };
    const last = list.at(-1);
    if (!last || ["count", "title", "image", "symbol", "all"].some((k) => last[k] !== now[k])) list.push(now);
  }
  return list;
});
const now = async () => (await told()).at(-1);
const nameOf = (image) => (image ? createHash("sha256").update(image).digest("hex").slice(0, 6) : "nothing");

const plug = (work, ...args) => app.run(`(...a) => (${work})(window.app.plugins.plugins["antist-simple-sync"], ...a)`, ...args);
const offline = (on) => plug(async (p, on) => {
  const { cloud } = p.engine;
  window.transport ??= cloud.transport;
  cloud.transport = on ? async () => { throw new TypeError("no connection"); } : window.transport;
  await p.sync(true);
}, on);
const startWindow = () => app.run((title) => {
  const seen = [...document.querySelectorAll(".modal-title")].some((e) => e.textContent === title);
  document.querySelectorAll(".modal-close-button, .modal-header-button").forEach((b) => b.click());
  return seen;
}, t.connectDevice);
const open = (path) => app.run(async (path) => {
  const { workspace, vault } = window.app;
  await workspace.getLeaf().openFile(vault.getFileByPath(path));
  workspace.leftSplit.collapse();
  await new Promise((ok) => setTimeout(ok, 500));
}, path);
const count = () => plug((p) => {
  const { sync } = p.engine;
  window.syncs = 0;
  p.engine.sync = function (...a) { window.syncs++; return sync.apply(this, a); };
});

try {
  const changed = actAsSystem();
  await sleep(300);
  await app.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844 });
  await app.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await app.run(() => window.app.emulateMobile(true)).catch(() => {}); // loads the page anew
  assert.ok(await Promise.race([changed, sleep(15_000)]), "Obsidian's program looks different now");
  for (let i = 0; i < 40 && !(await app.run(() => Boolean(window.app?.workspace?.layoutReady && window.app.plugins)).catch(() => false)); i++) await sleep(500);
  await sleep(1000);
  await app.run(async () => {
    const p = window.app.plugins;
    await p.loadManifests();
    if (!p.plugins["antist-simple-sync"]) await p.enablePluginAndSave("antist-simple-sync");
    document.querySelectorAll(".modal-close-button, .modal-header-button").forEach((b) => b.click());
  });
  assert.ok(await app.run(() => document.body.classList.contains("is-phone") && document.body.classList.contains("has-native-chrome")));
  // From here on it is such a phone. They tell when their start picture has gone; only then are buttons sent.
  // An iPhone also tells how large its bars are.
  await app.run((android) => {
    const { nativeChrome } = window.app;
    window.platform[android ? "isAndroidApp" : "isIosApp"] = true;
    nativeChrome.splashHidden = true;
    if (android) nativeChrome.requestPost();
    else nativeChrome.setBarMetrics({ header: { left: 16, ...nativeChrome.getHeaderMetrics() }, toolbar: nativeChrome.getToolbarMetrics() });
  }, android);

  const images = {};
  const press = (id) => app.run((id) => window.app.nativeChrome.press(id), id);
  await step("the system gets one button with a picture; pressed before connecting, it opens the connect window", async () => {
    await write(app, "日记.md", "今天的日记。\n");
    await write(app, "计划.md", "明天的计划。\n");
    await open("日记.md");
    await sleep(500);
    const b = await now();
    assert.equal(b?.count, 1, b ? undefined : await app.run(() => JSON.stringify(window.got.slice(-2)).slice(0, 1500)));
    assert.ok(b.image, "a picture");
    images.plain = b.image;
    await press(b.id);
    await sleep(400);
    assert.ok(await startWindow());
    return `${b.all} buttons at the top right`;
  });
  await step("another picture after the first good sync", async () => {
    assert.equal(await connect(app, code(url, token), "两台设备同一个密码"), null);
    await sleep(2000);
    const b = await now();
    assert.match(b.title, /\d\d:\d\d/);
    assert.ok(b.image && b.image !== images.plain);
    images.ok = b.image;
    return b.title;
  });
  await step("a press turns the arrows, picture after picture", async () => {
    const before = (await told()).length;
    await press((await now()).id);
    await sleep(1500);
    const list = (await told()).slice(before);
    const shown = list.map((b) => nameOf(b.image));
    const gaps = list.filter((b) => !b.image && !b.symbol).length;
    assert.ok(new Set(shown).size >= 6, shown.join(" "));
    assert.equal((await now()).image, images.ok);
    assert.equal(gaps, 0, "the pictures were prepared, so the button is never empty");
    return `${list.length} pictures`;
  });
  await step("without a connection yet another picture, and back again", async () => {
    await offline(true);
    await sleep(600);
    const bad = await now();
    assert.ok(bad.image && ![images.plain, images.ok].includes(bad.image));
    images.bad = bad.image;
    await offline(false);
    await sleep(600);
    assert.equal((await now()).image, images.ok);
    for (const [name, image] of Object.entries(images)) save(name, image);
  });
  await step("one button in another note and in a new, empty tab", async () => {
    await open("计划.md");
    await sleep(300);
    const note = await now();
    await app.run(async () => { await window.app.workspace.getLeaf("tab").setViewState({ type: "empty", active: true }); });
    await sleep(700);
    const empty = await now();
    assert.deepEqual([note.count, note.image, empty.count, empty.image], [1, images.ok, 1, images.ok]);
    await open("日记.md");
  });
  await step("100 presses: hardly any reaches the cloud, and no message lies over the button before the last one", async () => {
    await sleep(3000);
    await count();
    const began = Date.now();
    const messages = () => app.run((from) => window.got.slice(from).map(({ m }) => m.notice?.text).filter(Boolean), from);
    const from = await app.run(() => window.got.length);
    const { id } = await now();
    for (let i = 0; i < 100; i++) {
      await press(id);
      await sleep(40);
    }
    const syncs = await app.run(() => window.syncs);
    assert.ok(syncs >= 1 && syncs <= 5, `${syncs} syncs`);
    assert.deepEqual(await messages(), []);
    const took = Math.round((Date.now() - began) / 1000);
    await sleep(2500);
    const said = await messages();
    assert.match(said.join(), /^已同步 \d\d:\d\d$/);
    return `${took} s, ${syncs} syncs, then the message "${said}"`;
  });

  await step("pulling a note down syncs, without the list of commands", async () => {
    await sleep(500);
    await count();
    const from = await app.run(() => window.got.length);
    const finger = (type, y) => app.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 195, y }] });
    const pull = async () => {
      await finger("touchStart", 300);
      for (let y = 310; y <= 560; y += 10) {
        await finger("touchMove", y);
        await sleep(12);
      }
      await finger("touchEnd");
      await sleep(400);
      return app.run(() => document.querySelectorAll(".prompt").length);
    };
    assert.equal(await app.run(() => window.app.vault.getConfig("mobilePullAction")), "antist-simple-sync:sync");
    assert.equal(await pull(), 0, "no list");
    await sleep(2500);
    const seen = await app.run((from) => window.got.slice(from).map(({ m }) => m), from);
    const sign = seen.find((m) => m.pullDown?.symbol)?.pullDown.symbol;
    assert.equal(sign, android ? "refresh" : "arrow.clockwise");
    assert.match(seen.map((m) => m.notice?.text).filter(Boolean).join(), /^已同步 \d\d:\d\d$/);
    // The same pull with Obsidian's own setting, to be sure that this is the gesture that opens the list.
    await app.run(() => window.app.vault.setConfig("mobilePullAction", "command-palette:open"));
    assert.equal(await pull(), 1, "the list");
    await app.run(() => {
      document.querySelector(".modal-container .modal-bg")?.click();
      window.app.vault.setConfig("mobilePullAction", "antist-simple-sync:sync");
    });
    await sleep(500);
    return `shows "${sign}" while pulling`;
  });

  // ------------------------------------------------------------ drawn by Obsidian itself
  const look = () => app.run(() => {
    const all = [...document.querySelectorAll(".view-actions .view-action")].filter((b) => b.getBoundingClientRect().width > 0);
    const mine = all.filter((b) => b.querySelector("svg[class*=antist-simple-sync]"));
    const [b] = mine;
    const r = b?.getBoundingClientRect();
    const at = r && [r.x + r.width / 2, r.y + r.height / 2];
    return {
      count: mine.length, icon: b?.querySelector("svg").getAttribute("class").split("antist-simple-sync-")[1], color: b && getComputedStyle(b).color, plain: getComputedStyle(all.at(-1)).color,
      at, seen: Boolean(b) && r.left >= 0 && r.right <= window.innerWidth && b.contains(document.elementFromPoint(...at)), notices: [...document.querySelectorAll(".notice")].map((n) => n.textContent),
    };
  });
  await step("drawn by Obsidian: 50 touches turn the arrows, then it says how things stand", async () => {
    await app.run(() => {
      document.querySelectorAll(".notice").forEach((n) => n.click());
      window.app.vault.setConfig("mobileNativeInterface", false);
    });
    await sleep(1500);
    assert.ok(!(await app.run(() => document.body.classList.contains("has-native-chrome"))));
    const { count, icon, at: [x, y], seen } = await look();
    assert.deepEqual([count, icon, seen], [1, "ok", true]);
    await shot("page-ok");
    for (let i = 0; i < 50; i++) {
      await app.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await app.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(40);
      const r = await look();
      assert.match(r.icon, /^\d$/);
      assert.ok(r.seen && r.notices.length === 0, "nothing lies over the button");
    }
    await shot("page-turning");
    await sleep(3500);
    const r = await look();
    assert.equal(r.icon, "ok");
    assert.match(r.notices.join(), /^已同步 \d\d:\d\d$/);
    return r.notices.join();
  });
  await step("drawn by Obsidian: struck out and in the colour of warnings without a connection", async () => {
    await offline(true);
    await sleep(300);
    const bad = await look();
    assert.equal(bad.icon, "bad");
    assert.notEqual(bad.color, bad.plain);
    await shot("page-bad");
    await offline(false);
    const good = await look();
    assert.deepEqual([good.icon, good.color], ["ok", good.plain]);
  });
  await step("gone when the plugin is switched off", async () => {
    await app.run(() => window.app.plugins.disablePlugin("antist-simple-sync"));
    assert.equal((await look()).count, 0);
    assert.equal(await app.run(() => window.app.vault.getConfig("mobilePullAction")), "command-palette:open");
  });
} finally {
  await quit(app);
}
