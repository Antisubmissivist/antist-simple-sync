// The sync button in the side bar of a real, isolated window, pressed by restless fingers.
// Usage: node button.mjs <temp root> <server url> <token>
import assert from "node:assert/strict";
import { wordsFor } from "../../src/plugin/words.ts";
import { code, connect, launch, quit, sleep, write } from "./app.mjs";

const [root, url, token] = process.argv.slice(2);
const t = wordsFor("zh");
const step = async (name, work) => {
  const note = await work();
  console.log(`OK  ${name}${note ? `: ${note}` : ""} (${Math.round(performance.now() / 1000)}s)`);
};
const app = await launch("button", 9351, root);
const press = (times, pause) => app.run(async (times, pause) => {
  const button = window.app.plugins.plugins["antist-simple-sync"].ribbon.el;
  for (let i = 0; i < times; i++) {
    button.click();
    if (pause) await new Promise((ok) => setTimeout(ok, pause));
  }
}, times, pause);
const look = () => app.run(() => {
  const p = window.app.plugins.plugins["antist-simple-sync"];
  const button = p.ribbon.el;
  return {
    inBar: button.closest(".workspace-ribbon") !== null, seen: button.getBoundingClientRect().width > 0,
    label: button.getAttribute("aria-label"), icon: button.querySelector("svg")?.getAttribute("class"),
    turning: button.querySelector("svg")?.getAnimations().length, asked: window.asked, syncs: window.syncs,
    dialogs: [...document.querySelectorAll(".modal-container")].filter((m) => m.innerText.includes(window.title)).length, notices: document.querySelectorAll(".notice").length,
  };
});
try {
  await step("it is in the left bar, and opens the connect window as long as nothing is connected", async () => {
    await app.run((title) => { window.title = title; }, t.connectDevice); // a new folder also makes Obsidian ask whether to trust it
    await press(1);
    await sleep(300);
    const { inBar, seen, dialogs, label } = await look();
    assert.deepEqual({ inBar, seen, dialogs }, { inBar: true, seen: true, dialogs: 1 });
    assert.equal(label, t.clickToSync(t.notConnected));
    await app.run(() => document.querySelectorAll(".modal-close-button, .modal-header-button").forEach((b) => b.click()));
  });
  await step("300 presses in 15 seconds", async () => {
    await write(app, "one.md", "one\n");
    assert.equal(await connect(app, code(url, token), "两台设备同一个密码"), null);
    await sleep(6000); // whatever the connecting itself started
    await app.run(() => {
      const { engine } = window.app.plugins.plugins["antist-simple-sync"];
      window.asked = window.syncs = 0;
      const { call } = engine.cloud;
      engine.cloud.call = function (...a) { window.asked++; return call.apply(this, a); };
      const { sync } = engine;
      engine.sync = function (...a) { window.syncs++; return sync.apply(this, a); };
    });
    await press(300, 45);
    const r = await look();
    assert.ok(r.turning > 1, "the turns add up");
    assert.ok(r.syncs >= 3 && r.syncs <= 5, `${r.syncs} syncs`);
    assert.ok(r.asked <= r.syncs * 2, `${r.asked} requests`);
    assert.ok(r.notices <= 2, `${r.notices} messages on the screen`);
    assert.match(r.icon, /refresh-cw/);
    return `${r.syncs} syncs, ${r.asked} requests`;
  });
  await step("something new goes up at once, in the middle of the pressing", async () => {
    await write(app, "two.md", "two\n");
    await press(1);
    await sleep(1500);
    const there = await app.run(async () => {
      const { engine } = window.app.plugins.plugins["antist-simple-sync"];
      return (await engine.cloud.call("hello", { marks: [] })).header.notes;
    });
    assert.equal(there, 2);
  });
  await step("5,000 presses at once do no harm", async () => {
    const before = (await look()).syncs;
    const began = Date.now();
    await press(5000);
    const took = Date.now() - began;
    await sleep(3000);
    let r = await look();
    for (let i = 0; i < 20 && r.label === t.clickToSync(t.syncing); i++) {
      await sleep(500);
      r = await look();
    }
    const calm = Date.now() - began;
    assert.ok(r.syncs - before <= 2, `${r.syncs - before} syncs`);
    assert.match(r.label, new RegExp(t.clickToSync(t.syncedAt("\\d\\d:\\d\\d"))));
    return `pressed in ${took} ms, all done within ${calm} ms`;
  });
  await step("the struck-out sign exists", async () => {
    await app.run(() => { const p = window.app.plugins.plugins["antist-simple-sync"]; p.look = "bad"; p.show(p.status); });
    assert.match((await look()).icon, /refresh-cw-off/);
    await app.run(() => { const p = window.app.plugins.plugins["antist-simple-sync"]; p.look = "ok"; p.show(p.status); });
  });
} finally {
  await quit(app);
}
