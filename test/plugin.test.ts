// The Obsidian side with a stand-in for Obsidian: starting, retrying, noticing silence.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { CloudError, Offline } from "../src/core/cloud.ts";
import { createSetup, openVault, toBase64, unlock } from "../src/core/crypto.ts";
import { pack, unpack } from "../src/core/wire.ts";
import { Device, World } from "./world.ts";

const STANDIN = `
  export const notices = [], lasting = [];
  export class Notice { constructor(text, ms) { notices.push(text); if (ms === 0) lasting.push(text); } hide() {} }
  export const setIcon = (el, name) => { el.icon = name; el.seen.push(name); };
  export const addIcon = (name, lines) => { globalThis.pictures[name] = lines; };
  export const getIcon = (name) => ({ innerHTML: "<" + name + ">" });
  export const Platform = { isDesktop: false, isMobile: true };
  export class Plugin {
    manifest = { id: "antist-simple-sync" }; constructor(app) { this.app = app; }
    addSettingTab() {} addCommand() {} addRibbonIcon(icon, title, press) { return globalThis.ribbon = globalThis.piece(icon, press); } registerEvent() {} registerDomEvent() {} registerObsidianProtocolHandler() {}
    registerInterval(id) { clearInterval(id); } register(undo) { (this.undo ??= []).push(undo); }
  }
  export class Component {} export class MarkdownRenderer {} export class PluginSettingTab { update() {} } export class Setting { constructor() { return globalThis.part; } } export class Modal { containerEl = { isConnected: false }; contentEl = new Proxy({}, { get: () => () => globalThis.part }); setTitle() {} open() { globalThis.opened = (globalThis.opened ?? 0) + 1; this.containerEl.isConnected = true; } close() { this.containerEl.isConnected = false; } }
  export class ItemView { buttons = []; addAction(icon, title, press) { const el = globalThis.piece(icon, press); this.buttons.push(el); el.remove = () => this.buttons.splice(this.buttons.indexOf(el), 1); return el; } }
  export class TextFileView extends ItemView {} export class MarkdownView extends TextFileView {} export class TFile {} export class TFolder {}
  export const normalizePath = (path) => path;
  export const getLanguage = () => "zh";
  export const debounce = () => () => { globalThis.soon = (globalThis.soon ?? 0) + 1; };
  export const requestUrl = (request) => globalThis.serve(request);
`;
const url = `data:text/javascript,${encodeURIComponent(STANDIN)}`;
registerHooks({
  resolve: (name, context, next) => (name === "obsidian" ? { url, shortCircuit: true } : next(name, context)),
  // What the build does with the longer texts.
  load: (at, context, next) => (at.endsWith(".md") ? { format: "module", source: `export default ${JSON.stringify(readFileSync(new URL(at), "utf8"))}`, shortCircuit: true } : next(at, context)),
});
const g = globalThis as any;
g.window = globalThis;
g.document = {};
/** Any piece of a window: whatever is called on it answers with itself. */
g.part = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : () => g.part) });
g.pictures = {};
/** What a button needs to be able to do. `turns` counts the animations, `seen` are its icons one after the other. */
g.piece = (icon: string, press: () => void) => ({
  icon, press, isConnected: true, turns: 0, seen: [] as string[],
  setAttribute(k: string, v: string) { (this as any)[k] = v; },
  toggleClass(name: string, on: boolean) { (this as any)[name] = on; },
  querySelector() { return { animate: () => this.turns++ }; },
});
g.matchMedia = () => ({ matches: false });
g.activeDocument = { hasFocus: () => true };
const { default: SimpleSync, explain } = (await import("../src/plugin/main.ts")) as any;
const { wordsFor } = await import("../src/plugin/words.ts");
const { limitOf, nextDay } = await import("../src/plugin/limits.ts");
const { notices, lasting, ItemView } = (await import(url)) as { notices: string[]; lasting: string[]; ItemView: new () => { buttons: any[] } };

const DAY = 24 * 3600_000;
const { setup, dataKey } = await createSetup("一样的密码123");

let before: { onunload(): void } | undefined;
async function plugin() {
  before?.onunload(); // nothing of the last test may still be under way
  const w = new World();
  w.time = Date.now();
  w.server.handle("setup", { header: { setup }, blobs: [] });
  g.indexedDB = new IDBFactory();
  g.soon = 0;
  notices.length = lasting.length = 0;
  g.serve = async (o: { url: string; body: ArrayBuffer }) => {
    const { header, blobs } = w.server.handle(o.url.split("/").pop()!, unpack(new Uint8Array(o.body)));
    return { status: 200, arrayBuffer: pack(header, blobs).buffer, headers: { "X-Now": String(Date.now()) } };
  };
  const device = new Device(w, "phone");
  const stored = new Map<string, unknown>([["antist-simple-sync-connected", "yes"], ["antist-simple-sync-last", Date.now()]]);
  const tabs: unknown[] = [];
  const config: Record<string, string> = { mobilePullAction: "command-palette:open" };
  const p = new SimpleSync({
    vault: { on: () => 0, getConfig: (k: string) => config[k], setConfig: (k: string, v: string) => (config[k] = v) }, workspace: { on: () => 0, onLayoutReady: () => {}, containerEl: { ownerDocument: {} }, iterateRootLeaves: (see: (leaf: object) => void) => tabs.forEach((view) => see({ view })) },
    secretStorage: { getSecret: () => JSON.stringify({ url: "http://x", token: "t", dataKey: toBase64(dataKey), setup }) },
    loadLocalStorage: (k: string) => stored.get(k) ?? null, saveLocalStorage: (k: string, v: unknown) => stored.set(k, v),
  });
  p.onload();
  before = p;
  p.notes = device.local;
  return { p, w, device, stored, tabs, config };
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

const PIC = "antist-simple-sync-";
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** Waits until the arrows of a button stand still. */
async function still({ seen }: { seen: string[] }): Promise<void> {
  for (let before = -1; before !== seen.length; await pause(200)) before = seen.length;
}

test("on a phone every tab has one button, whose picture alone tells whether all is well", async () => {
  const { p, tabs } = await plugin();
  const first = new ItemView();
  tabs.push(first, {});
  p.addToTabs();
  p.addToTabs();
  assert.equal(first.buttons.length, 1, "only one, however often the layout changes");
  assert.equal(first.buttons[0].icon, `${PIC}0`, "not synced yet");
  await p.start();
  assert.match(first.buttons[0].icon, /\d$/, "turns once by itself");
  await still(first.buttons[0]);
  assert.equal(first.buttons[0].icon, `${PIC}ok`);
  assert.match(first.buttons[0]["aria-label"], /^已同步 \d\d:\d\d/);
  const second = new ItemView();
  tabs.push(second);
  p.addToTabs();
  assert.equal(second.buttons[0].icon, `${PIC}ok`, "a new tab knows it at once");

  const { serve } = g;
  g.serve = async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); };
  await p.sync();
  for (const { buttons: [b] } of [first, second]) assert.deepEqual([b.icon, b["mod-warning"]], [`${PIC}bad`, true]);
  g.serve = serve;
  await p.sync();
  for (const { buttons: [b] } of [first, second]) assert.deepEqual([b.icon, b["mod-warning"]], [`${PIC}ok`, false]);
  const drawn = ["0", "1", "2", "3", "4", "5", "ok", "bad"].map((name) => g.pictures[PIC + name]);
  assert.ok(drawn.every(Boolean));
  assert.equal(new Set(drawn).size, 8, "eight different pictures");

  p.undo.forEach((undo: () => void) => undo());
  assert.equal(first.buttons.length + second.buttons.length, 0, "gone with the plugin");
});

test("on a phone a press turns the arrows once around, and many presses turn them longer but not forever", async () => {
  const { p, tabs } = await plugin();
  const tab = new ItemView();
  tabs.push(tab);
  p.addToTabs();
  await p.start();
  const [b] = tab.buttons;
  await still(b);
  b.seen.length = 0;
  b.press();
  assert.equal(b.icon, `${PIC}1`, "at once");
  for (let i = 0; i < 100 && b.icon !== `${PIC}ok`; i++) await pause(50);
  assert.deepEqual(b.seen, [..."123450123450"].map((i) => PIC + i).concat(`${PIC}ok`));
  b.seen.length = 0;
  notices.length = 0;
  for (let i = 0; i < 100; i++) b.press();
  await pause(3500);
  assert.match(notices.join(), /^已同步 \d\d:\d\d$/, "one message when nobody presses any more");
  assert.ok(b.seen.length > 20 && b.seen.length < 40, String(b.seen.length));
  assert.equal(b.icon, `${PIC}ok`);

  g.matchMedia = () => ({ matches: true });
  b.seen.length = 0;
  b.press();
  await pause(120);
  g.matchMedia = () => ({ matches: false });
g.activeDocument = { hasFocus: () => true };
  assert.deepEqual(b.seen.filter((name: string) => name !== `${PIC}ok`), [], "still for people who want no motion");
});

test("pulling a note down syncs on a phone, unless the person decided otherwise", async () => {
  const OURS = "antist-simple-sync:sync";
  const LIST = "command-palette:open";
  const { p, config } = await plugin();
  assert.equal(config.mobilePullAction, LIST, "not before it is connected");
  await p.start();
  assert.deepEqual([config.mobilePullAction, p.pulls], [OURS, true]);
  p.onunload();
  assert.equal(config.mobilePullAction, LIST, "as before when the plugin is switched off");
  await p.start();
  assert.equal(config.mobilePullAction, OURS);
  config.mobilePullAction = LIST; // by hand, in Obsidian's settings
  p.onunload();
  await p.start();
  assert.deepEqual([config.mobilePullAction, p.pulls], [LIST, false], "what the person chose stays");
  p.onunload();

  const other = await plugin();
  other.config.mobilePullAction = "daily-notes";
  await other.p.start();
  other.p.onunload();
  assert.equal(other.config.mobilePullAction, "daily-notes");

  const without = await plugin();
  without.p.app.vault.getConfig = without.p.app.vault.setConfig = undefined;
  await without.p.start();
  assert.ok(without.p.engine, "works without that setting");
});

test("a long sync is seen on the phone: the arrows keep turning, and after a press the end is told", async () => {
  const { p, tabs, device } = await plugin();
  await p.start();
  const tab = new ItemView();
  tabs.push(tab);
  p.addToTabs();
  const { serve } = g;
  let go = () => {};
  const wait = new Promise<void>((ok) => (go = ok));
  g.serve = async (o: object) => { await wait; return serve(o); };
  device.put("n.md", "一");
  const [button] = tab.buttons;
  button.seen.length = 0;
  const syncing = p.sync();
  await pause(800);
  assert.deepEqual(new Set(button.seen), new Set([`${PIC}ok`]), "not for a short one");
  await pause(1700);
  assert.ok(button.seen.length > 15, String(button.seen.length));
  notices.length = 0;
  const closed = new ItemView();
  tabs.push(closed);
  p.addToTabs();
  await pause(1200);
  const { buttons: [lost] } = closed;
  assert.ok(lost.seen.length > 1, "a new tab turns as well");
  tabs.pop();
  lost.isConnected = false;
  await pause(150);
  const last = lost.seen.length;
  await pause(300);
  assert.equal(lost.seen.length, last, "a tab that was closed does not turn forever");
  for (let i = 0; i < 20; i++) {
    button.press();
    await pause(50);
  }
  await pause(1300);
  assert.deepEqual(notices, [], "a message would lie over the button, and the turning arrows tell enough");
  go();
  await syncing;
  assert.match(notices.join(), /^已同步 \d\d:\d\d$/);
  await pause(1500);
  assert.equal(button.icon, `${PIC}ok`);
  const { length } = button.seen;
  await pause(200);
  assert.equal(button.seen.length, length, "and then they stand still");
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

// -------------------------------------------------------------- the pause between syncs, and the free quota

const MINUTE = 60_000;
/** Lets time pass for the plugin. Back to the real time after the test. */
async function atTime(work: (pass: (ms: number) => void) => Promise<void>): Promise<void> {
  const real = Date.now;
  // At noon, so that a few hours more are still the same day.
  let now = nextDay(real()) + DAY / 2;
  Date.now = () => now;
  try {
    await work((ms) => (now += ms));
  } finally {
    Date.now = real;
  }
}
/** Counts the syncs, which are one question each as long as there is nothing to do. */
function counting(): { n: number } {
  const count = { n: 0 };
  const { serve } = g;
  g.serve = (o: unknown) => { count.n++; return serve(o); };
  return count;
}
/** The cloud refuses with these words. */
const refuse = (status: number, text: string) => async () => ({ status, arrayBuffer: new TextEncoder().encode(text).buffer, headers: {} });
const WRITTEN = "Exceeded allowed rows written in Durable Objects free tier.";

test("once a minute by default, and every so many minutes if the person says so", () => atTime(async (pass) => {
  for (const [every, expected] of [[null, 120], [1, 120], [5, 24], [30, 4], [60, 2], [1440, 0]] as const) {
    const { p } = await plugin();
    if (every !== null) assert.ok(p.setEvery(String(every)));
    await p.start();
    const count = counting();
    for (let i = 0; i < 120; i++) {
      pass(MINUTE);
      await p.tick();
    }
    assert.equal(count.n, expected, `every ${every}`);
    p.onunload();
  }
}));

test("with timers that come a little early or late, no turn is lost", () => atTime(async (pass) => {
  const { p } = await plugin();
  p.setEvery("10");
  await p.start();
  const count = counting();
  for (let i = 0; i < 100; i++) {
    pass(MINUTE + (i % 2 ? 900 : -900));
    await p.tick();
  }
  assert.equal(count.n, 10);
}));

test("only whole minutes from 1 to 1440 are taken, anything else changes nothing", async () => {
  const { p, stored } = await plugin();
  assert.equal(p.every, 1);
  for (const good of ["15", " 15 ", "15", "0015"]) {
    p.setEvery("7");
    assert.equal(p.setEvery(good), true, good);
    assert.equal(p.every, 15, good);
  }
  for (const bad of ["", " ", "0", "00", "-5", "0.5", "1.5", "1e3", "abc", "5分", "1441", "99999", "NaN", "Infinity", "٣"]) {
    assert.equal(p.setEvery(bad), false, bad);
    assert.equal(p.every, 15, bad);
  }
  for (const broken of [0, -1, 0.5, NaN, Infinity, 1441, "5", "", {}, null, undefined, true]) {
    stored.set("antist-simple-sync-every", broken);
    assert.equal(p.every, 1, String(broken));
  }
});

test("with a longer pause, edits wait for it, and everything else still syncs at once", () => atTime(async (pass) => {
  const { p, device } = await plugin();
  await p.start();
  g.soon = 0;
  p.edited();
  assert.equal(g.soon, 1, "by default a few seconds after an edit");
  p.setEvery("30");
  p.edited();
  assert.equal(g.soon, 1);
  device.put("n.md", "一");
  const count = counting();
  pass(MINUTE);
  await p.tick();
  assert.equal(count.n, 0);
  await p.syncIfAuto(); // what coming back, leaving and being online again call
  assert.ok(count.n > 0);
  const before = count.n;
  p.press();
  await new Promise((go) => setTimeout(go, 50));
  assert.ok(count.n > before);
}));

test("switched off, no pause makes it sync", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  p.auto = false;
  const count = counting();
  for (let i = 0; i < 50; i++) { pass(MINUTE); await p.tick(); }
  assert.equal(count.n, 0);
}));

test("offline with a long pause: tried every minute, and there again at once", () => atTime(async (pass) => {
  const { p } = await plugin();
  p.setEvery("600");
  await p.start();
  const { serve } = g;
  let tried = 0;
  g.serve = async () => { tried++; throw new Error("net::ERR_INTERNET_DISCONNECTED"); };
  await p.sync();
  for (let i = 0; i < 5; i++) { pass(MINUTE); await p.tick(); }
  assert.equal(tried, 6);
  g.serve = serve;
  pass(MINUTE);
  await p.tick();
  assert.match(p.status, /^已同步 /);
}));

test("a note that has to wait is tried again soon, but does not do away with the pause", () => atTime(async (pass) => {
  for (const rest of [{ waiting: ["n.md"], unfinished: false }, { waiting: [], unfinished: true }]) {
    const { p } = await plugin();
    p.setEvery("60");
    await p.start();
    let syncs = 0;
    p.engine.sync = async () => { syncs++; return { sent: 0, received: 0, merged: 0, errors: [], held: { here: [], there: [] }, ...rest }; };
    g.soon = 0;
    await p.sync();
    for (let i = 0; i < 180; i++) { pass(MINUTE); await p.tick(); }
    assert.equal(g.soon, 3);
    assert.ok(syncs >= 12 && syncs <= 15, `${syncs} syncs in three hours`);
  }
}));

test("a pause of a day is not called days of silence", () => atTime(async (pass) => {
  const { p } = await plugin();
  p.setEvery("1440");
  await p.start();
  notices.length = 0;
  for (let i = 0; i < 2 * 1440; i++) { pass(MINUTE); await p.tick(); }
  assert.deepEqual(notices, []);
}));

test("what Cloudflare says is understood, and nothing else is taken for the quota", () => {
  const kind = (status: number, message: string) => limitOf(new CloudError(status, message));
  for (const text of [WRITTEN, "Exceeded allowed rows read in Durable Objects free tier.", "Exceeded allowed rows read or written in Durable Objects free tier", "Exceeded allowed duration in Durable Objects free tier."]) assert.equal(kind(503, text), "day", text);
  assert.equal(kind(429, "error code: 1027"), "day");
  assert.equal(kind(500, "database or disk is full: SQLITE_FULL"), "space");
  assert.equal(kind(500, "error code: 1101"), "maybe");
  for (const [status, text] of [[500, "failed"], [500, "unknown operation"], [502, "error code: 502"], [522, "error code: 522"], [503, "error code: 1102"], [429, "error code: 1015"],
    [503, "Durable Object is overloaded. Too many requests queued."], [500, "internal error; reference = 11010273"], [401, "not allowed"], [404, "error code: 1042"]] as const) assert.equal(kind(status, text), null, text);
  assert.equal(limitOf(new Offline("x")), null);
  assert.equal(limitOf(new Error("Exceeded allowed rows written in Durable Objects free tier")), null);
});

test("the quota is used up: said once, until it is clicked away, and again after the next time", () => atTime(async (pass) => {
  const { p, stored, device } = await plugin();
  await p.start();
  const { serve } = g;
  notices.length = 0;
  g.serve = refuse(500, WRITTEN);
  await p.tick();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /免费额度用完了.*后会自动恢复/);
  assert.equal(lasting.length, 1, "stays");
  assert.match(p.status, /免费额度用完了/);
  for (let i = 0; i < 60; i++) { pass(MINUTE); await p.tick(); }
  assert.equal(notices.length, 1, "not every minute");
  // With nothing to write the cloud may still answer. That does not make the next refusal a new one.
  g.serve = serve;
  pass(MINUTE);
  await p.tick();
  assert.match(p.status, /^已同步 /);
  g.serve = refuse(500, WRITTEN);
  pass(MINUTE);
  await p.tick();
  assert.equal(notices.length, 1);
  // A restart of Obsidian on the same day.
  p.onunload();
  p.engine = null;
  await p.start();
  assert.equal(notices.length, 1);
  // Cloudflare counts anew, a little late.
  while (Date.now() < nextDay(stored.get("antist-simple-sync-last") as number) + 10 * MINUTE) pass(MINUTE);
  await p.tick();
  assert.equal(notices.length, 1, "still the old day's trouble");
  g.serve = serve;
  device.put("n.md", "一");
  pass(MINUTE);
  await p.tick();
  assert.match(p.status, /^已同步 /);
  assert.equal(stored.get("antist-simple-sync-limit"), null);
  g.serve = refuse(500, WRITTEN);
  pass(5 * 60 * MINUTE);
  await p.tick();
  assert.equal(notices.length, 2, "the next time it is used up");
}));

test("used up again on a later day, without a good sync in between: said again, with the new time", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  notices.length = 0;
  g.serve = refuse(500, WRITTEN);
  await p.tick();
  pass(DAY);
  await p.tick();
  const about = notices.filter((n) => n.includes("额度用完了"));
  assert.equal(about.length, 2);
  assert.notEqual(about[0], about[1]);
}));

test("a cloud of the old kind that only fails: said as a possibility, after some minutes", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  const { serve } = g;
  notices.length = 0;
  g.serve = refuse(500, "error code: 1101");
  await p.tick();
  assert.doesNotMatch(notices.join(), /额度/);
  for (let i = 0; i < 30; i++) { pass(MINUTE); await p.tick(); }
  const about = notices.filter((n) => n.includes("额度"));
  assert.equal(about.length, 1);
  assert.match(about[0]!, /可能是今天的/);
  // And a fault that passes by itself says nothing about a quota.
  g.serve = serve;
  pass(MINUTE);
  await p.tick();
  notices.length = 0;
  g.serve = refuse(500, "error code: 1101");
  await p.tick();
  pass(MINUTE);
  await p.tick();
  g.serve = serve;
  pass(MINUTE);
  await p.tick();
  assert.doesNotMatch(notices.join(), /额度/);
}));

test("a cloud of the old kind tells it once and then only fails: still the same quota", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  notices.length = 0;
  g.serve = refuse(500, WRITTEN);
  await p.tick();
  g.serve = refuse(500, "error code: 1101");
  for (let i = 0; i < 10; i++) { pass(MINUTE); await p.tick(); }
  assert.equal(notices.length, 1);
  assert.match(p.status, /免费额度用完了/);
}));

test("the storage is full: said once, and not as something that goes away by itself", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  notices.length = 0;
  g.serve = refuse(500, "database or disk is full: SQLITE_FULL");
  for (let i = 0; i < 3 * 1440; i += 30) { await p.tick(); pass(30 * MINUTE); }
  const about = notices.filter((n) => n.includes("存储空间满了"));
  assert.equal(about.length, 1);
  assert.match(about[0]!, /不会自己恢复/);
  assert.doesNotMatch(notices.join(), /免费额度用完了/);
}));

test("an ordinary fault of the cloud says nothing about a quota", () => atTime(async (pass) => {
  const { p } = await plugin();
  await p.start();
  notices.length = 0;
  g.serve = refuse(500, "failed");
  for (let i = 0; i < 30; i++) { pass(MINUTE); await p.tick(); }
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices.join(), /额度/);
  assert.equal(lasting.length, 0);
}));

test("Obsidian is not in front: the system says it too, and where that is impossible nothing breaks", () => atTime(async () => {
  const told: string[] = [];
  const system = (permission: string, broken = false) => Object.assign(class { constructor(title: string, { body }: { body: string }) { if (broken) throw new TypeError("Illegal constructor"); told.push(`${title}: ${body}`); } }, { permission });
  const good = g.Notification;
  const cases = [[system("granted"), false, 1], [system("granted"), true, 0], [system("denied"), false, 0], [system("granted", true), false, 0], [undefined, false, 0]] as const;
  for (const [api, isInFront, expected] of cases) {
    const { p } = await plugin();
    await p.start();
    notices.length = told.length = 0;
    g.Notification = api;
    g.activeDocument = { hasFocus: () => isInFront };
    g.serve = refuse(500, WRITTEN);
    await p.tick();
    await p.tick();
    assert.equal(told.length, expected);
    assert.equal(notices.length, 1, "inside Obsidian in any case");
  }
  g.Notification = good;
  g.activeDocument = { hasFocus: () => true };
}));

test("a sync that takes much longer than the pause: it runs once, and nothing is sent twice", async () => {
  /** "minutes" go by during the sync: none, as many as one message may take at most, or too many for it. */
  const upload = async (minutes: "none" | "slow" | "stuck") => {
    const { p, w, device } = await plugin();
    await p.start();
    for (let i = 0; i < 600; i++) device.put(`${i}.md`, `note ${i} ${"x".repeat(40_000)}`);
    const { serve } = g;
    const asked: string[] = [];
    let [now, most] = [0, 0];
    g.serve = async (o: { url: string }) => {
      asked.push(o.url.split("/").pop()!);
      most = Math.max(most, ++now);
      await new Promise((go) => setTimeout(go, 15));
      now--;
      return serve(o);
    };
    const engines = new Set([p.engine]);
    void p.sync();
    let [activity, ticks] = [-1, 0];
    for (let i = 0; p.engine === null || p.engine.isRunning || p.starting !== null; i++) {
      assert.ok(i < 5000, "ends some time");
      if (p.engine?.activity !== activity) [activity, ticks] = [p.engine?.activity ?? 0, 0];
      // A message fails after five minutes at the latest, and the sixth without any progress means stuck.
      if (minutes === "slow" && ticks++ < 5) {
        await Promise.all([p.tick(), p.syncIfAuto(), p.sync(true)]);
        p.edited();
      } else if (minutes === "stuck" && i % 40 === 39 && engines.size < 4) {
        for (let n = 0; n < 7; n++) void p.tick();
      }
      if (p.engine) engines.add(p.engine);
      await new Promise((go) => setTimeout(go, 2));
    }
    assert.match(p.status, /^已同步 /);
    const pc = await new Device(w, "pc").start({ setup, vault: await openVault(dataKey) });
    await pc.engine.sync();
    assert.equal(pc.files.size, 600, "each note once");
    assert.deepEqual(pc.all(), device.all());
    assert.equal(device.files.size, 600);
    return { asked, most, engines: engines.size };
  };
  const calm = await upload("none");
  assert.ok(calm.asked.length > 10, `takes many messages: ${calm.asked.length}`);
  assert.deepEqual(await upload("slow"), calm);
  const stuck = await upload("stuck");
  assert.ok(stuck.engines > 1, "was started over");
});

test("the plugin counts what it did, for the page that explains it, and forgets it when it is disconnected", async () => {
  const { p, w, device } = await plugin();
  await p.start();
  device.put("n.md", "一。\n\n二。\n");
  await p.sync();
  await p.sync();
  const pc = await new Device(w, "pc").start({ setup, vault: await openVault(dataKey) });
  await pc.engine.sync();
  pc.put("n.md", "一电脑。\n\n二。\n");
  device.put("n.md", "一。\n\n二手机。\n");
  await pc.engine.sync();
  await p.sync();
  const { since, ...count } = p.count;
  assert.ok(Math.abs(since - Date.now()) < MINUTE);
  assert.deepEqual(count, { syncs: 4, idle: 2, sent: 2, received: 0, merged: 1 });
  p.counted({ sent: 0, received: 0, merged: 0, waiting: ["n.md"], errors: [] });
  assert.deepEqual([p.count.syncs, p.count.idle], [5, 2], "something was left to do");
  p.app.secretStorage.setSecret = () => {};
  await p.disconnect();
  assert.equal(p.count.syncs, 0);
});

test("the settings say how often it really syncs, in every language", () => {
  for (const language of ["zh", "en", "ja"]) {
    const t = wordsFor(language);
    assert.match(t.everyDesc(1), /每分钟|once a minute|1 分ごと/);
    assert.match(t.everyDesc(30), /30/);
    assert.match(t.everyWrong(30), /1440.*30/);
    assert.doesNotMatch(t.autoDesc, /每分钟|minute|分ごと/, "only the row that knows the number says it");
  }
});
