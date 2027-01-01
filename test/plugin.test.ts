// The Obsidian side with a stand-in for Obsidian: starting, retrying, noticing silence.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { CloudError, Offline } from "../src/core/cloud.ts";
import { createSetup, openVault, toBase64, unlock } from "../src/core/crypto.ts";
import { pack, unpack } from "../src/core/wire.ts";
import { Device, World } from "./world.ts";

const STANDIN = `
  export const notices = [];
  export class Notice { constructor(text) { notices.push(text); } hide() {} }
  export const setIcon = (el, name) => { el.icon = name; };
  export const Platform = { isDesktop: false, isMobile: true };
  export class Plugin {
    constructor(app) { this.app = app; this.every = []; }
    addSettingTab() {} addCommand() {} addRibbonIcon(icon, title, press) { return globalThis.ribbon = { icon, press, setAttribute(k, v) { this[k] = v; }, querySelector: () => null }; } registerEvent() {} registerDomEvent() {} registerObsidianProtocolHandler() {}
    registerInterval(id) { clearInterval(id); }
  }
  export class PluginSettingTab { update() {} } export class Setting { constructor() { return globalThis.part; } } export class Modal { containerEl = { isConnected: false }; contentEl = new Proxy({}, { get: () => () => globalThis.part }); setTitle() {} open() { globalThis.opened = (globalThis.opened ?? 0) + 1; this.containerEl.isConnected = true; } close() { this.containerEl.isConnected = false; } }
  export class TextFileView {} export class MarkdownView extends TextFileView {} export class TFile {} export class TFolder {}
  export const normalizePath = (path) => path;
  export const getLanguage = () => "zh";
  export const debounce = () => () => { globalThis.soon = (globalThis.soon ?? 0) + 1; };
  export const requestUrl = (request) => globalThis.serve(request);
`;
const url = `data:text/javascript,${encodeURIComponent(STANDIN)}`;
registerHooks({ resolve: (name, context, next) => (name === "obsidian" ? { url, shortCircuit: true } : next(name, context)) });
const g = globalThis as any;
g.window = globalThis;
g.document = {};
/** Any piece of a window: whatever is called on it answers with itself. */
g.part = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : () => g.part) });
g.matchMedia = () => ({ matches: false });
const { default: SimpleSync, explain } = (await import("../src/plugin/main.ts")) as any;
const { notices } = (await import(url)) as { notices: string[] };

const DAY = 24 * 3600_000;
const { setup, dataKey } = await createSetup("一样的密码123");

async function plugin() {
  const w = new World();
  w.time = Date.now();
  w.server.handle("setup", { header: { setup }, blobs: [] });
  g.indexedDB = new IDBFactory();
  g.soon = 0;
  notices.length = 0;
  g.serve = async (o: { url: string; body: ArrayBuffer }) => {
    const { header, blobs } = w.server.handle(o.url.split("/").pop()!, unpack(new Uint8Array(o.body)));
    return { status: 200, arrayBuffer: pack(header, blobs).buffer, headers: { "X-Now": String(Date.now()) } };
  };
  const device = new Device(w, "phone");
  const stored = new Map<string, unknown>([["antist-simple-sync-connected", "yes"], ["antist-simple-sync-last", Date.now()]]);
  const p = new SimpleSync({
    vault: { on: () => 0 }, workspace: { on: () => 0, onLayoutReady: () => {}, containerEl: { ownerDocument: {} } },
    secretStorage: { getSecret: () => JSON.stringify({ url: "http://x", token: "t", dataKey: toBase64(dataKey), setup }) },
    loadLocalStorage: (k: string) => stored.get(k) ?? null, saveLocalStorage: (k: string, v: unknown) => stored.set(k, v),
  });
  p.onload();
  p.notes = device.local;
  return { p, w, device, stored };
}

test("starts, syncs and says when", async () => {
  const { p, device, stored } = await plugin();
  device.put("n.md", "一");
  stored.set("antist-simple-sync-last", 5);
  await p.start();
  assert.match(p.status, /^已同步 /);
  assert.ok((stored.get("antist-simple-sync-last") as number) > 5);
});

test("several starts at the same moment make one engine", async () => {
  const { p } = await plugin();
  const made = new Set();
  let engine: unknown = null;
  Object.defineProperty(p, "engine", { get: () => engine, set: (e) => { if (e) made.add(e); engine = e; } });
  await Promise.all([p.start(), p.start(), p.tick(), p.sync()]);
  assert.equal(made.size, 1);
});

test("offline for days: said once a day, and not when all is well", async () => {
  const { p, stored } = await plugin();
  g.serve = async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); };
  await p.start();
  for (let i = 0; i < 30; i++) await p.tick();
  assert.deepEqual(notices, []);
  stored.set("antist-simple-sync-last", Date.now() - 3 * DAY);
  for (let i = 0; i < 30; i++) await p.tick();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /3 天没有同步成功/);
});

test("something never answers: after some minutes it starts over by itself", async () => {
  const { p, device } = await plugin();
  await p.start();
  const { serve } = g;
  device.put("n.md", "一");
  g.serve = () => new Promise(() => {});
  void p.sync();
  await new Promise((go) => setTimeout(go, 20));
  const stuck = p.engine;
  g.serve = serve;
  for (let i = 0; i < 5; i++) await p.tick();
  assert.equal(p.engine, stuck, "not too soon: a slow connection is not a dead one");
  for (let i = 0; i < 4; i++) await p.tick();
  assert.notEqual(p.engine, stuck);
  assert.match(p.status, /^已同步 /);
});

test("the memory cannot be opened at first: said, and tried again", async () => {
  const { p } = await plugin();
  const good = g.indexedDB;
  g.indexedDB = { open: () => { throw new DOMException("Connection to Indexed Database server lost", "UnknownError"); } };
  await p.start();
  assert.equal(p.engine, null);
  assert.match(notices.join(), /完全关掉再打开/);
  g.indexedDB = good;
  await p.tick();
  assert.match(p.status, /^已同步 /);
});

test("opening the memory never answers: after some minutes it starts over", async () => {
  const { p } = await plugin();
  const good = g.indexedDB;
  g.indexedDB = { open: () => ({}) };
  void p.start();
  await new Promise((go) => setTimeout(go, 20));
  g.indexedDB = good;
  for (let i = 0; i < 9; i++) void p.tick();
  for (let i = 0; i < 400 && !p.status.startsWith("已同步 "); i++) await new Promise((go) => setTimeout(go, 25));
  assert.match(p.status, /^已同步 /);
});

test("a replaced engine that wakes up writes nothing any more", async () => {
  const { p, w, device } = await plugin();
  const pc = await new Device(w, "pc").start({ setup, vault: await openVault(dataKey) });
  pc.put("草稿.md", "草稿\n");
  await pc.engine.sync();
  // The old engine hangs right after noting what it is about to write.
  let wake = () => {};
  await p.start();
  const old = p.engine;
  device.files.clear();
  const save = old.state.save;
  old.state = { ...old.state, save: async (c: { begin?: unknown }) => { await save(c); if (c.begin) await new Promise<void>((go) => { wake = go; }); } };
  pc.put("第二篇.md", "二\n");
  await pc.engine.sync();
  void old.sync().catch(() => {});
  await new Promise((go) => setTimeout(go, 50));
  p.onunload();
  wake();
  await new Promise((go) => setTimeout(go, 50));
  assert.equal(device.text("第二篇.md"), null);
});

test("one file with a problem does not count as days of silence", async () => {
  const { p, stored } = await plugin();
  await p.start();
  p.engine.sync = async () => ({ sent: 0, received: 0, merged: 0, errors: [{ path: "video.mp4", message: "larger than 100 MB" }], held: { here: [], there: [] }, waiting: [] });
  stored.set("antist-simple-sync-last", Date.now() - 3 * DAY);
  await p.sync();
  notices.length = 0;
  await p.tick();
  assert.doesNotMatch(notices.join(), /没有同步成功/);
});

test("a note that has to wait is not retried every few seconds for ever", async () => {
  const { p, device } = await plugin();
  await p.start();
  p.engine.sync = async () => ({ sent: 0, received: 0, merged: 0, errors: [], held: { here: [], there: [] }, waiting: ["n.md"] });
  g.soon = 0;
  for (let i = 0; i < 20; i++) await p.sync();
  assert.equal(g.soon, 3);
  assert.doesNotMatch(p.status, /^已同步/);
  void device;
});

test("a full cloud is not announced as something that goes away by itself", () => {
  assert.doesNotMatch(explain(new CloudError(500, "database or disk is full: SQLITE_FULL")), /自动恢复/);
  assert.match(explain(new CloudError(500, "Exceeded allowed rows written in Durable Objects free tier.")), /自动恢复/);
});

test("the side bar button: pressed wildly, it asks the cloud only a few times", async () => {
  const { p } = await plugin();
  await p.start();
  const { serve } = g;
  let asked = 0;
  g.serve = (o: unknown) => { asked++; return serve(o); };
  notices.length = 0;
  for (let i = 0; i < 500; i++) g.ribbon.press();
  await new Promise((go) => setTimeout(go, 200));
  assert.ok(asked >= 1 && asked <= 2, `${asked} questions`);
  p.onunload();
});

test("the side bar button shows that something is wrong, and when it is over", async () => {
  const { p } = await plugin();
  await p.start();
  assert.equal(g.ribbon.icon, "refresh-cw");
  const { serve } = g;
  g.serve = async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); };
  await p.sync();
  assert.equal(g.ribbon.icon, "refresh-cw-off");
  assert.match(g.ribbon["aria-label"], /连不上网/);
  g.serve = serve;
  await p.sync();
  assert.equal(g.ribbon.icon, "refresh-cw");
  assert.match(g.ribbon["aria-label"], /^已同步/);
});

test("a question about many deletions is open only once, however often the button is pressed", async () => {
  const { p } = await plugin();
  await p.start();
  const held = { here: [], there: [{ path: "a.md" }, { path: "b.md" }] };
  const report = { waiting: [], errors: [], held };
  g.opened = 0;
  for (let i = 0; i < 5; i++) p.done(report, true);
  assert.equal(g.opened, 1);
  p.asking.close();
  p.done(report, false);
  assert.equal(g.opened, 1, "not again by itself");
  p.done(report, true);
  assert.equal(g.opened, 2, "but again when asked for");
});

// -------------------------------------------------------------- a cloud of one's own

const HOUR = 3600_000;
const PAGE = "https://dash.cloudflare.com/claim-preview?claimToken=x";
g.PROGRAM = { code: "the program" };

/** Nothing connected yet, and an empty cloud wherever `make` is asked for one. */
async function unconnected() {
  const made = await plugin();
  const { p } = made;
  let secret = "";
  p.app.secretStorage = { getSecret: () => secret, setSecret: (_: string, v: string) => (secret = v) };
  p.app.vault.getFiles = () => [];
  p.tab = { update() {} };
  const pages: string[] = [];
  g.open = (url: string) => pages.push(url);
  const clouds = new Map<string, World>();
  let internet = true;
  let connects = true;
  g.serve = async (o: { url: string; body: ArrayBuffer }) => {
    if (!internet || (!connects && !o.url.endsWith("/ips"))) throw new Error("net::ERR_NAME_NOT_RESOLVED");
    if (o.url.endsWith("/ips")) return { status: 200, text: "{}" };
    const cloud = clouds.get(new URL(o.url).host);
    if (!cloud) throw new Error("net::ERR_NAME_NOT_RESOLVED");
    const { header, blobs } = cloud.server.handle(o.url.split("/").pop()!, unpack(new Uint8Array(o.body)));
    return { status: 200, arrayBuffer: pack(header, blobs).buffer, headers: {} };
  };
  p.cloudflare.make = async (program: unknown) => {
    assert.equal(program, g.PROGRAM);
    const host = `cloud${clouds.size + 1}.example`;
    clouds.set(host, new World());
    return { url: `https://${host}`, token: "key", claim: { url: PAGE, by: Date.now() + HOUR } };
  };
  return { ...made, pages, clouds, secret: () => JSON.parse(secret || "null"), set: (v: object) => (secret = JSON.stringify(v)),
    internet: (on: boolean) => (internet = on), reach: (on: boolean) => (connects = on) };
}

test("one button makes a cloud, connects to it and opens Cloudflare's page", async () => {
  const { p, pages, device, clouds, secret } = await unconnected();
  device.put("n.md", "一");
  assert.match(await p.create("短"), /8/);
  assert.equal(clouds.size, 0);
  assert.equal(await p.create("一样的密码123"), null);
  assert.deepEqual(pages, [PAGE]);
  assert.match(p.status, /^已同步 /);
  assert.equal(p.claim.url, PAGE);
  assert.equal(secret().url, "https://cloud1.example");
  const link = new URL(p.link);
  assert.deepEqual(JSON.parse(Buffer.from(link.searchParams.get("code")!, "base64").toString()), { url: "https://cloud1.example", token: "key" }, "the other devices get nothing about the claim");
});

test("the new address does not work for some minutes: nothing waits for it, and the sync starts by itself", async () => {
  const { p, clouds, reach, pages, device } = await unconnected();
  device.put("n.md", "一");
  reach(false);
  assert.equal(await p.create("一样的密码123"), null);
  assert.deepEqual(pages, [PAGE], "confirming does not have to wait");
  assert.match(p.status, /还没生效/);
  assert.deepEqual(notices, [], "nothing is wrong");
  await p.tick();
  assert.match(p.status, /还没生效/);
  reach(true);
  await p.tick();
  assert.match(p.status, /^已同步 /);
  assert.equal(clouds.size, 1);
  // Another device gets in with the password, although the cloud was still empty when it was chosen.
  const stored = clouds.get("cloud1.example")!.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { setup: typeof setup; notes: number };
  assert.equal(stored.notes, 1);
  await unlock("一样的密码123", stored.setup);
  await assert.rejects(unlock("别的密码4567", stored.setup));
});

test("an unconfirmed cloud that Cloudflare took away is told apart from being offline, and a new one gets all notes", async () => {
  const { p, clouds, secret, set, device, internet } = await unconnected();
  device.put("n.md", "一");
  await p.create("一样的密码123");
  p.claimed();
  assert.equal(p.claim, null);
  assert.equal(secret().claim.url, "", "the address is as good as a key, so it is not kept");
  set({ ...secret(), claim: { url: "", by: Date.now() - 1 } });
  clouds.delete("cloud1.example");
  internet(false);
  await p.sync();
  assert.equal(p.status, explain(new Offline()));
  internet(true);
  await p.sync();
  assert.match(p.status, /^找不到云端了/);
  await p.disconnect();
  clouds.set("taken", new World());
  assert.equal(await p.create("一样的密码123"), null);
  assert.equal(device.text("n.md"), "一");
  const last = [...clouds.values()].at(-1)!.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { notes: number };
  assert.equal(last.notes, 1);
});

test("still there after the time is over: it was confirmed, and nothing is left to do", async () => {
  const { p, secret, set } = await unconnected();
  await p.create("一样的密码123");
  await p.sync();
  assert.ok(secret().claim, "not before");
  set({ ...secret(), claim: { url: PAGE, by: Date.now() - 1 } });
  await p.sync();
  assert.equal(secret().claim, undefined);
  assert.match(p.status, /^已同步 /);
});

test("reminds once, shortly before it is too late", async () => {
  const { p, secret, set } = await unconnected();
  await p.create("一样的密码123");
  g.opened = 0;
  await p.tick();
  assert.equal(g.opened, 0);
  set({ ...secret(), claim: { url: PAGE, by: Date.now() + 15 * 60_000 } });
  for (let i = 0; i < 3; i++) await p.tick();
  assert.equal(g.opened, 1);
});
