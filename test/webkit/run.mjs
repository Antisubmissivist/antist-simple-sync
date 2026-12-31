// Usage: PLAYWRIGHT=<folder with playwright-core> node test/webkit/run.mjs <server url> <token>
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { newKeys, Device, World } from "../world.ts";

const { webkit, devices } = createRequire(`${process.env.PLAYWRIGHT}/`)("playwright-core");
const [url, token] = process.argv.slice(2);
const { outputFiles } = await build({ entryPoints: ["test/webkit/phone.ts"], bundle: true, format: "esm", target: "es2021", supported: { "top-level-await": true }, write: false });
const forward = (op, body) => fetch(`${url}/v1/${op}`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } });
let slow = 0;
const server = createServer(async (req, res) => {
  if (req.url === "/") return res.setHeader("content-type", "text/html").end('<!doctype html><meta charset="utf-8"><script type="module" src="/phone.js"></script>');
  if (req.url === "/phone.js") return res.setHeader("content-type", "text/javascript").end(outputFiles[0].text);
  const body = Buffer.concat(await req.toArray());
  const r = await forward(req.url.split("/").pop(), body);
  await new Promise((ok) => setTimeout(ok, slow));
  res.writeHead(r.status, { "x-now": r.headers.get("x-now") ?? "" }).end(Buffer.from(await r.arrayBuffer()));
}).listen(0, "127.0.0.1");
await new Promise((ok) => server.once("listening", ok));

const browser = await webkit.launch();
const page = await (await browser.newContext({ ...devices["iPhone 15"] })).newPage();
page.on("pageerror", (e) => console.log("page error:", e.message));
const PASSWORD = "手机和电脑同一个密码";
const keys = await newKeys(PASSWORD);
await forward("setup", (await import("../../src/core/wire.ts")).pack({ setup: keys.setup }));
const open = async () => {
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.phone !== undefined);
  return page.evaluate(([p, s]) => window.phone.connect(p, s), [PASSWORD, keys.setup]);
};
const phone = new Proxy({}, { get: (_, name) => (...args) => page.evaluate(([n, a]) => window.phone[n](...a), [name, args]) });

const w = new World();
Object.defineProperty(w, "time", { get: Date.now, set: () => {} });
const pc = new Device(w, "pc");
pc.transport = async (op, body) => {
  const r = await forward(op, body);
  return { status: r.status, body: new Uint8Array(await r.arrayBuffer()), now: Number(r.headers.get("x-now")) || null };
};
await pc.start(keys);
const both = async () => {
  for (const sync of [() => phone.sync(), () => pc.engine.sync(), () => phone.sync(), () => pc.engine.sync()]) {
    const r = await sync();
    assert.deepEqual([r.errors, r.waiting], [[], []]);
  }
};
const step = async (name, work) => { const t = performance.now(); await work(); console.log(`OK  ${name} (${Math.round(performance.now() - t)} ms)`); };
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  console.log("engine:", (await page.evaluate(() => navigator.userAgent)).slice(0, 120));
  await step("unlock with the password", async () => { console.log("    key ready after", await open(), "ms"); });
  await step("notes in both directions, Chinese and Japanese, a 5 MB file", async () => {
    pc.put("日记/今天.md", "早上跑步。\n\n中午吃面。\n\n晚上看书。\n");
    pc.put("ガイド.md", "日本語のメモ。\n");
    pc.put("big.pdf", new Uint8Array(5_000_000).map((_, i) => (i * 7 + (i >> 9)) & 255));
    await phone.put("手机.md", "手机写的\n");
    await both();
    const { "big.pdf": _, ...text } = pc.all();
    assert.deepEqual(await phone.all(), text);
    assert.deepEqual(await phone.sum("big.pdf"), [5_000_000, pc.files.get("big.pdf").data.reduce((a, b) => (a * 31 + b) >>> 0, 7)]);
  });
  await step("both edit one note: different places merge, same sentence goes to the history", async () => {
    pc.put("日记/今天.md", "早上跑步五公里。\n\n中午吃鱼。\n\n晚上看书。\n");
    await new Promise((ok) => setTimeout(ok, 1500)); // clocks are compared over the network, not to the millisecond
    await phone.put("日记/今天.md", "早上跑步。\n\n中午吃肉。\n\n晚上看电影。\n");
    await both();
    assert.equal((await phone.all())["日记/今天.md"], "早上跑步五公里。\n\n中午吃肉。\n\n晚上看电影。\n");
    assert.equal(pc.text("日记/今天.md"), "早上跑步五公里。\n\n中午吃肉。\n\n晚上看电影。\n");
    assert.ok((await phone.history()).some(([path, reason]) => path === "日记/今天.md" && reason === "replaced"));
  });
  await step("deleted on the phone, edited on the PC: stays", async () => {
    await phone.del("手机.md");
    pc.put("手机.md", "手机写的\n电脑加的\n");
    await both();
    assert.equal((await phone.all())["手机.md"], "手机写的\n电脑加的\n");
  });
  await step("the app is killed in the middle of a sync, ten times", async () => {
    for (let i = 0; i < 300; i++) pc.put(`批量/${i}.md`, `第 ${i} 篇\n`.repeat(30));
    await pc.engine.sync();
    for (let i = 0; i < 10; i++) {
      await phone.put(`手机新/${i}.md`, `手机第 ${i} 篇\n`);
      slow = 40;
      void phone.sync().catch(() => {});
      await new Promise((ok) => setTimeout(ok, 60 + 45 * i));
      await open(); // a reload ends everything that was going on
    }
    slow = 0;
    await both();
    const { "big.pdf": _, ...text } = pc.all();
    const there = await phone.all();
    assert.deepEqual(there, text);
    assert.equal(Object.keys(there).length, 313);
  });
  await step("nothing changed: a quiet sync", async () => { const r = await phone.sync(); assert.equal(r.sent + r.received, 0); });
} finally {
  await browser.close();
  server.close();
}
process.exit(0);
