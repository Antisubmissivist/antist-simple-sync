// Acceptance 6 and 7: a copy of a whole vault, compared file by file, then 200 syncs with memory
// measured after garbage collection. Usage: node whole.mjs <temp root> <folder to copy> <url> <token>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { code, connect, launch, quit, sync, write } from "./app.mjs";

const [root, source, url, token] = process.argv.slice(2);
const at = () => `${(performance.now() / 1000).toFixed(0)}s`;
const list = (dir) => new Map(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).map((f) => [relative(dir, f).replaceAll("\\", "/"), f])
  .filter(([p]) => !p.split("/").some((part) => part.startsWith("."))));
const digest = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

cpSync(source, join(root, "pc/vault"), { recursive: true });
const pc = await launch("pc", 9361, root);
const phone = await launch("phone", 9362, root);
try {
  for (const d of [pc, phone]) await d.run(() => { window.app.saveLocalStorage("antist-simple-sync-auto", "off"); });
  assert.equal(await connect(pc, code(url, token), "整个笔记库的密码"), null);
  assert.equal(await connect(phone, code(url, token), "整个笔记库的密码"), null);
  console.log(at(), "Obsidian sees", await pc.run(() => window.app.vault.getFiles().length), "files");
  const timed = async (name, d) => {
    const t = performance.now();
    const r = await sync(d);
    console.log(at(), name, `${((performance.now() - t) / 1000).toFixed(2)}s`, JSON.stringify({ ...r, errors: r.errors?.slice(0, 5), errorCount: r.errors?.length }));
    return r;
  };
  await timed("upload everything", pc);
  await timed("download everything", phone);
  await timed("nothing changed, pc", pc);
  await timed("nothing changed, phone", phone);

  const [original, a, b] = [list(source), list(join(root, "pc/vault")), list(join(root, "phone/vault"))];
  let different = 0;
  for (const [path, file] of original) {
    const want = digest(file);
    if (!a.has(path) || !b.has(path) || digest(a.get(path)) !== want || digest(b.get(path)) !== want) {
      different++;
      console.log("DIFFERENT", path);
    }
  }
  console.log(at(), `compared ${original.size} files with the original: ${different} different; pc has ${a.size}, phone has ${b.size}`);
  assert.ok(different === 0 && a.size === original.size && b.size === original.size);

  const memory = async (d) => {
    await d.send("HeapProfiler.enable");
    for (let i = 0; i < 3; i++) await d.send("HeapProfiler.collectGarbage");
    const { usedSize } = await d.send("Runtime.getHeapUsage");
    const rss = await d.run(() => process.memoryUsage().rss);
    return `${(usedSize / 1e6).toFixed(1)} MB used by the app, ${(rss / 1e6).toFixed(0)} MB whole process`;
  };
  console.log(at(), "memory before:", await memory(phone));
  for (let i = 1; i <= 200; i++) {
    if (i % 2 === 0) await write(pc, "内存测试.md", `第 ${i} 次\n`.repeat(50));
    if (i % 2 === 0) await sync(pc);
    // several at once, like the timer and an edit arriving together
    await phone.run(() => { const { engine } = window.app.plugins.plugins["antist-simple-sync"]; void engine.sync(); void engine.sync(); });
    const r = await sync(phone);
    assert.ok(!r.error && r.errors.length === 0, JSON.stringify(r));
    if (i % 50 === 0) console.log(at(), `memory after ${i}:`, await memory(phone));
  }
} finally {
  await Promise.allSettled([quit(pc), quit(phone)]);
}
