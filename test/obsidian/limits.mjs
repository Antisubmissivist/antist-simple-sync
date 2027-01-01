// The pause between syncs and the free quota in a real, isolated window, with real minutes.
// Between the window and the cloud stands a gate that counts, slows down and refuses.
// Usage: node limits.mjs <temp root> <server url> <token> slow|pause|quota
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { wordsFor } from "../../src/plugin/words.ts";
import { code, connect, launch, quit, sleep, write } from "./app.mjs";

const [root, url, token, what] = process.argv.slice(2);
const t = wordsFor("zh");
const step = async (name, work) => {
  const note = await work();
  console.log(`OK  ${name}${note ? `: ${note}` : ""} (${Math.round(performance.now() / 1000)}s)`);
};

const gate = { asked: [], delay: 0, refuse: null, now: 0, most: 0 };
const server = createServer(async (request, response) => {
  const body = [];
  for await (const part of request) body.push(part);
  gate.asked.push(request.url.split("/").pop());
  gate.most = Math.max(gate.most, ++gate.now);
  await sleep(gate.delay);
  gate.now--;
  if (gate.refuse) {
    response.writeHead(gate.refuse[0], { "content-type": "text/plain" });
    return response.end(gate.refuse[1]);
  }
  const reply = await fetch(url + request.url, { method: "POST", body: Buffer.concat(body), headers: { authorization: request.headers.authorization } });
  response.writeHead(reply.status, { "x-now": reply.headers.get("x-now") ?? "" });
  response.end(Buffer.from(await reply.arrayBuffer()));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));

const app = await launch(`limits-${what}`, { slow: 9361, pause: 9362, quota: 9363 }[what], root);
/** Calls something of the plugin. */
const call = (name, ...args) => app.run(async (name, args) => {
  await window.app.plugins.plugins["antist-simple-sync"][name](...args);
}, name, args);
const look = () => app.run(() => {
  const p = window.app.plugins.plugins["antist-simple-sync"];
  return { status: p.status, isRunning: p.engine.isRunning, notices: [...document.querySelectorAll(".notice")].map((n) => n.innerText.trim()), told: window.told, ticks: window.ticks };
});
const notesInCloud = () => app.run(async () => (await window.app.plugins.plugins["antist-simple-sync"].engine.cloud.call("hello", { marks: [] })).header.notes);
const isDone = async () => {
  for (let i = 0; i < 400; i++) {
    const r = await look();
    if (!r.isRunning) return r;
    await sleep(500);
  }
  throw new Error("does not end");
};

const tests = {
  async slow() {
    await step("once a minute, and a sync that takes longer: it runs once, and nothing is there twice", async () => {
      await app.run(async () => {
        const p = window.app.plugins.plugins["antist-simple-sync"];
        window.ticks = window.runs = 0;
        const { tick } = p;
        p.tick = function () { if (p.engine.isRunning) window.ticks++; return tick.call(this); };
        const { run } = p.engine;
        p.engine.run = function () { window.runs++; return run.call(this); };
        window.first = p.engine;
        // Random letters, so that nothing gets smaller on the way.
        const text = () => Array.from(crypto.getRandomValues(new Uint8Array(30_000)), (b) => (b % 36).toString(36)).join("");
        for (let i = 0; i < 400; i++) await window.app.vault.create(`note ${i}.md`, text());
      });
      await isDone();
      gate.delay = 9000;
      gate.asked.length = gate.most = 0;
      const began = Date.now();
      await app.run(() => { window.runs = window.ticks = 0; void window.app.plugins.plugins["antist-simple-sync"].sync(); });
      // Somebody who goes on working, and presses the button as well.
      for (let i = 0; (await look()).isRunning; i++) {
        await call("press");
        await app.run(() => document.dispatchEvent(new Event("visibilitychange")));
        if (i === 3) await write(app, "in between.md", "new\n");
        await sleep(2000);
        assert.ok(i < 90, "ends");
      }
      const took = Math.round((Date.now() - began) / 1000);
      const { runs, same } = await app.run(() => ({ runs: window.runs, same: window.first === window.app.plugins.plugins["antist-simple-sync"].engine }));
      const { ticks } = await look();
      gate.delay = 0;
      const commits = gate.asked.filter((a) => a === "commit").length;
      assert.ok(took > 60 && ticks >= 1, `${took} s, ${ticks} turns`);
      assert.equal(same, true, "was not started over");
      assert.equal(runs, 1);
      assert.equal(gate.most, 1, "one message at a time");
      await call("sync");
      const { status } = await isDone();
      assert.match(status, new RegExp(t.syncedAt("\\d\\d:\\d\\d")));
      assert.equal(await notesInCloud(), 401);
      assert.equal(await app.run(() => window.app.vault.getFiles().length), 401);
      return `${took} s, ${commits} messages with notes, the minute's turn came ${ticks} times in the meantime and skipped it, 401 notes here and in the cloud`;
    });
  },

  async pause() {
    await step("every 30 minutes: in more than a minute not one question, in spite of an edit", async () => {
      assert.equal(await app.run(() => window.app.plugins.plugins["antist-simple-sync"].setEvery("30")), true);
      await sleep(6000);
      gate.asked.length = 0;
      await write(app, "later.md", "later\n");
      await sleep(66_000);
      assert.deepEqual(gate.asked, []);
    });
    await step("a press, and leaving or coming back, sync at once", async () => {
      await call("press");
      await sleep(1500);
      assert.equal(await notesInCloud(), 1);
      await write(app, "second.md", "second\n");
      await app.run(() => document.dispatchEvent(new Event("visibilitychange")));
      await sleep(1500);
      assert.equal(await notesInCloud(), 2);
    });
    await step("when the half hour is over it syncs by itself", async () => {
      await write(app, "third.md", "third\n");
      await call("tick");
      assert.equal(await notesInCloud(), 2);
      await app.run(() => { const real = Date.now; Date.now = () => real() + 30 * 60_000; });
      await call("tick");
      assert.equal(await notesInCloud(), 3);
    });
  },

  async quota() {
    const DAY = [503, "Exceeded allowed rows written in Durable Objects free tier."];
    const about = (r, text) => r.notices.filter((n) => n.includes(text));
    await app.run(() => {
      // In place of the real messages of Windows, which would startle whoever sits at this computer.
      window.told = [];
      window.Notification = class { static permission = window.Notification.permission; constructor(title, { body }) { window.told.push([title, body]); } };
    });
    await step("used up: a message that stays, one of the system as well, and both only once", async () => {
      gate.refuse = DAY;
      await call("tick");
      let r = await look();
      assert.equal(about(r, "免费额度用完了").length, 1);
      await sleep(12_000);
      await call("tick");
      await call("tick");
      r = await look();
      assert.equal(about(r, "免费额度用完了").length, 1, "stays, and does not come again");
      assert.match(r.status, /免费额度用完了.*09:00 后会自动恢复/);
      assert.equal(r.told.length, 1);
      assert.equal(r.told[0][0], "Antist Simple Sync");
      return about(r, "免费额度用完了")[0];
    });
    await step("clicked away it stays away, also after a restart of the plugin", async () => {
      await app.run(() => document.querySelectorAll(".notice").forEach((n) => n.click()));
      await sleep(500);
      await app.run(async () => {
        await window.app.plugins.disablePlugin("antist-simple-sync");
        await window.app.plugins.enablePlugin("antist-simple-sync");
      });
      await sleep(1500);
      await call("tick");
      const r = await look();
      assert.deepEqual(r.notices, []);
      assert.match(r.status, /免费额度用完了/);
    });
    await step("it works again and is used up again: said again", async () => {
      gate.refuse = null;
      await write(app, "n.md", "n\n");
      await app.run(() => { const real = Date.now; Date.now = () => real() + 24 * 3600_000; });
      await call("tick");
      await isDone();
      assert.match((await look()).status, new RegExp(t.syncedAt("\\d\\d:\\d\\d")));
      gate.refuse = DAY;
      await call("tick");
      const r = await look();
      assert.equal(about(r, "免费额度用完了").length, 1);
      assert.equal(r.told.length, 2);
    });
    await step("the storage is full: another message", async () => {
      gate.refuse = [500, "database or disk is full: SQLITE_FULL"];
      await call("tick");
      const r = await look();
      assert.equal(about(r, "存储空间满了").length, 1);
      assert.match(r.told.at(-1)[1], /不会自己恢复/);
    });
    await step("an ordinary fault is not called a quota", async () => {
      await app.run(() => { document.querySelectorAll(".notice").forEach((n) => n.click()); window.app.saveLocalStorage("antist-simple-sync-limit", null); window.told = []; });
      await sleep(1000); // they fade away
      gate.refuse = [500, "failed"];
      for (let i = 0; i < 6; i++) await call("tick");
      const r = await look();
      assert.deepEqual(r.told, []);
      assert.doesNotMatch(r.notices.join() + r.status, /额度|空间/);
      return r.status;
    });
  },
};
try {
  assert.equal(await connect(app, code(`http://127.0.0.1:${server.address().port}`, token), "两台设备同一个密码"), null);
  await tests[what]();
} finally {
  await quit(app);
  server.closeAllConnections();
  server.close();
}
