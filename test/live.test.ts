// The same engine against a running server: URL=http://127.0.0.1:8799 TOKEN=... node --test test/live.test.ts
// Only ever point this at an empty test server.
import assert from "node:assert/strict";
import test from "node:test";
import type { Transport } from "../src/core/cloud.ts";
import { Device, World } from "./world.ts";

const { URL: url, TOKEN: token } = process.env;
const http = (auth: string): Transport => async (op, body) => {
  const reply = await fetch(`${url}/v1/${op}`, { method: "POST", body, headers: { authorization: `Bearer ${auth}` } });
  return { status: reply.status, body: new Uint8Array(await reply.arrayBuffer()), now: Number(reply.headers.get("x-now")) || null };
};
const device = async (w: World, name: string) => {
  const d = new Device(w, name);
  d.transport = http(token!);
  return d.start();
};

test("the real server: merge, delete, large file, history, wrong code", { skip: !url }, async () => {
  const w = new World();
  w.time = Date.now();
  const [a, b] = [await device(w, "pc"), await device(w, "phone")];
  const settle = async () => {
    for (const d of [a, b, a, b]) assert.deepEqual((await d.engine.sync()).errors, []);
  };
  const big = new Uint8Array(6_000_000).map((_, i) => (i * 7 + (i >> 9)) & 255);
  a.put("n.md", "一。\n\n二。\n");
  a.put("big.pdf", big);
  a.put("gone.md", "再见");
  for (let i = 0; i < 1200; i++) a.put(`many/${i}.md`, `第${i}篇`);
  await settle();
  a.put("n.md", "一电脑。\n\n二。\n");
  b.put("n.md", "一。\n\n二手机。\n");
  b.files.delete("gone.md");
  await settle();
  assert.equal(a.text("n.md"), "一电脑。\n\n二手机。\n");
  assert.deepEqual(b.files.get("big.pdf")!.data, big);
  assert.equal(b.files.size, 1202);
  assert.deepEqual(a.all(), b.all());
  const [old] = (await a.engine.history()).items;
  assert.equal(old!.reason, "deleted");
  assert.equal(new TextDecoder().decode(await a.engine.oldContent(old!)), "再见");
  assert.equal((await http("wrong")("hello", new Uint8Array(4))).status, 401);
});
