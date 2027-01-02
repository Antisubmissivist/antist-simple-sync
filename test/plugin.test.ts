// The Obsidian side with a stand-in for Obsidian: starting, retrying, noticing silence.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { CloudError, Offline } from "../src/core/cloud.ts";
import { createSetup, openVault, toBase64, unlock } from "../src/core/crypto.ts";
import type { Session } from "../src/plugin/cloudflare.ts";
import { pack, unpack } from "../src/core/wire.ts";
import { Moved } from "../server/store.ts";
import { type Binding, StandIn } from "./account.ts";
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
    addSettingTab() {} addCommand() {} addRibbonIcon(icon, title, press) { return globalThis.ribbon = globalThis.piece(icon, press); } registerEvent() {} registerDomEvent() {} registerObsidianProtocolHandler(name, open) { (globalThis.links ??= {})[name] = open; }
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

// -------------------------------------------------------------- the vaults in one's own account

const HOUR = 3600_000;
const PASSWORD = "一样的密码123";
g.PROGRAM = { code: "the program", compatibility_date: "2026-12-01", migrations: { steps: [{ new_sqlite_classes: ["VaultObject"] }] }, bindings: [{ type: "plain_text", name: "VERSION", text: "2" }] };
const yes = { sameAgain: () => assert.fail("has a password already"), join: async () => true };

/** Nothing connected yet, and a Cloudflare login with one account. `clouds` are those with an address of another kind. */
async function unconnected(cf = new StandIn("Home"), stores = new WeakMap<object, World>()) {
  const made = await plugin();
  const { p } = made;
  const secrets = new Map<string, string>();
  p.app.secretStorage = { getSecret: (k: string) => secrets.get(k) ?? "", setSecret: (k: string, v: string) => secrets.set(k, v) };
  p.app.vault.getFiles = () => [...made.device.files.keys()];
  p.app.vault.getName = () => "My notes";
  p.tab = { update() {} };
  const pages: string[] = [];
  g.open = (url: string) => pages.push(url);
  const clouds = new Map<string, World>();
  let internet = true;
  let connects = true;
  let refusals = 0;
  const store = (host: string, token: string | undefined): World | number => {
    const other = clouds.get(host);
    if (other) return other;
    const found = cf.at(host);
    if (!found) return 404;
    if (refusals > 0) return refusals-- && 401;
    if (!found.keys.includes(token ?? "")) return 401;
    if (!stores.has(found.worker.classes)) stores.set(found.worker.classes, new World());
    return stores.get(found.worker.classes)!;
  };
  g.serve = async (o: { method: "POST"; url: string; body?: ArrayBuffer; contentType?: string; headers?: { Authorization?: string } }) => {
    const { host } = new URL(o.url);
    const key = o.headers?.Authorization?.slice("Bearer ".length);
    if (!internet) throw new Error("net::ERR_NAME_NOT_RESOLVED");
    if (host.endsWith(".cloudflare.com")) return cf.ask(o.method, o.url, o.body && { type: o.contentType!, data: new Uint8Array(o.body) }, key);
    if (!connects) throw new Error("net::ERR_NAME_NOT_RESOLVED");
    const cloud = store(host, key);
    if (typeof cloud === "number") return { status: cloud, arrayBuffer: new ArrayBuffer(0), headers: {} };
    try {
      const { header, blobs } = cloud.server.handle(o.url.split("/").pop()!, unpack(new Uint8Array(o.body!)));
      return { status: 200, arrayBuffer: pack(header, blobs).buffer, headers: {} };
    } catch (e) {
      if (e instanceof Moved) return { status: 409, arrayBuffer: new TextEncoder().encode(e.message).buffer, headers: {} }; // as worker.ts
      throw e;
    }
  };
  const signIn = async (): Promise<Session> => {
    const login = await p.cloudflare.begin();
    return p.cloudflare.finish(login, cf.agree(login.url).code);
  };
  const create = async (name = "My notes") => {
    const session = await signIn();
    return p.create(session, (await session.list()).accounts[0], name, PASSWORD);
  };
  return { ...made, cf, stores, pages, clouds, secrets, signIn, create, secret: () => JSON.parse(secrets.get("antist-simple-sync") || "null"),
    set: (v: object) => secrets.set("antist-simple-sync", JSON.stringify(v)),
    internet: (on: boolean) => (internet = on), reach: (on: boolean) => (connects = on), refuse: (n: number) => (refusals = n) };
}
const notesIn = (cloud: World) => (cloud.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { notes: number }).notes;

test("signing in: the page opens, the answer is taken once, and only if it was asked for here", async () => {
  const { p, pages, cf, secrets } = await unconnected();
  const back = g.links["antist-simple-sync-login"] as (o: object) => void;
  const settled = () => new Promise((go) => setTimeout(go, 50));
  back({ code: "x", state: "y" });
  await settled();
  assert.match(notices.splice(0).join(), /^这次登录已经失效/);
  await p.signIn();
  assert.equal(pages.length, 1);
  const answer = cf.agree(pages[0]!);
  back({ ...answer, state: "of somebody else" });
  await settled();
  assert.match(notices.splice(0).join(), /^这次登录已经失效/);
  assert.equal(cf.keys.size, 0);
  // A phone may have closed the app meanwhile: what is needed was kept, and is forgotten now.
  assert.ok(JSON.parse(secrets.get("antist-simple-sync-login")!).verifier);
  g.opened = 0;
  back(answer);
  await settled();
  assert.deepEqual([notices, g.opened, cf.keys.size, secrets.get("antist-simple-sync-login")], [[], 1, 1, ""]);
  back(answer);
  await settled();
  assert.match(notices.splice(0).join(), /^这次登录已经失效/);
  await p.signIn();
  back({ error: "access_denied", state: new URL(pages[1]!).searchParams.get("state") });
  await settled();
  assert.deepEqual(notices, ["没有授权，什么都没有改动。"]);
});

test("the second device signs in to the same account, finds the vault of the first one and syncs with it", async () => {
  const first = await unconnected();
  first.device.put("first.md", "第一台");
  assert.match(await first.p.create(await first.signIn(), { id: "x", name: "" }, "a", "短"), /8/);
  assert.equal(first.cf.owned("Home").workers.size, 0);
  assert.equal(await first.create(), null);
  assert.match(first.p.status, /^已同步 /);
  const { url } = first.secret();

  const second = await unconnected(first.cf, first.stores);
  second.device.put("second.md", "第二台");
  const session = await second.signIn();
  const { vaults } = await session.list();
  assert.deepEqual(vaults.map((v) => [v.name, v.url]), [["My notes", url]]);
  second.refuse(2); // a new key may take a second or two
  assert.equal(await second.p.join(() => second.p.key(session, vaults[0]!), PASSWORD, yes, 5), null);
  assert.match(second.p.status, /^已同步 /);
  assert.equal(second.device.text("first.md"), "第一台");
  assert.notEqual(second.secret().token, first.secret().token, "a key of its own");
  assert.equal(second.p.isHere(vaults[0]), true);
  const third = await unconnected(first.cf, first.stores);
  const again = await third.signIn();
  assert.match(await third.p.join(() => third.p.key(again, vaults[0]!), "错的密码错的密码", yes, 5), /^密码不对/);
  assert.equal(third.p.connected, false);
  assert.equal(await third.p.join(() => third.p.key(again, vaults[0]!), PASSWORD, yes, 5), null);
  assert.deepEqual([third.device.text("first.md"), third.device.text("second.md")], ["第一台", "第二台"]);
});

test("a cloud from before there was signing in: found, joined, and its first device goes on", async () => {
  const cf = new StandIn("Home", "Quiet Otter");
  const bindings: Binding[] = [{ type: "secret_text", name: "ACCESS_TOKEN", text: "old key" }];
  cf.owned("Quiet Otter").workers.set("antist-simple-sync", { created: 1, code: "old", bindings, classes: ["VaultObject"] });
  const old = await unconnected(cf);
  const link = Buffer.from(JSON.stringify({ url: "https://antist-simple-sync.quiet-otter.workers.dev", token: "old key" })).toString("base64");
  assert.equal(await old.p.connect(link, PASSWORD, { ...yes, sameAgain: async () => true }), null);
  old.device.put("old.md", "早就有的");
  await old.p.sync();

  const { p, device, signIn } = await unconnected(cf, old.stores);
  const session = await signIn();
  const { vaults } = await session.list();
  assert.deepEqual(vaults.map((v) => [v.name, v.account.name]), [[null, "Quiet Otter"]]);
  assert.equal((await p.peek(session, vaults[0])).notes, 1);
  assert.equal(await p.join(() => p.key(session, vaults[0]!), PASSWORD, yes, 5), null);
  assert.equal(device.text("old.md"), "早就有的");
  assert.equal((await session.list()).vaults[0]!.name, "My notes");
  const hello = await p.hello({ call: async () => ({ header: 1 }) }, 0);
  assert.equal(hello, 1);
  const { status } = await g.serve({ method: "POST", url: "https://antist-simple-sync.quiet-otter.workers.dev/v1/hello", headers: { Authorization: "Bearer old key" }, body: pack({ marks: [] }).buffer });
  assert.equal(status, 200, "the key of the first device still works");
});

test("a new vault while connected: this device moves there, and the old one stays", async () => {
  const { p, cf, create, secret, device } = await unconnected();
  device.put("n.md", "一");
  await create("a");
  const { url } = secret();
  assert.equal(await create("b"), null);
  assert.notEqual(secret().url, url);
  assert.match(p.status, /^已同步 /);
  assert.equal(cf.owned("Home").workers.size, 2);
});

test("deleting: the notes stay on the devices, this one stops, and another one is told", async () => {
  const { p, cf, create, secret, device, signIn } = await unconnected();
  device.put("n.md", "一");
  await create("a");
  const gone = secret();
  const session = await signIn();
  const [a] = (await session.list()).vaults;
  assert.equal((await p.peek(session, a)).notes, 1);
  await p.remove(session, a);
  assert.deepEqual([p.connected, device.text("n.md"), cf.owned("Home").workers.size], [false, "一", 0]);
  // On another device that used it.
  await create("b");
  const [b] = (await session.list()).vaults;
  const other = secret();
  assert.equal(p.isHere(b), true);
  await session.remove(b!);
  notices.length = 0;
  await p.sync();
  assert.match(p.status, /^找不到云端的笔记库了/);
  assert.equal(notices.length, 1);
  assert.equal(device.text("n.md"), "一");
  assert.notEqual(other.url, gone.url);
  // Deleting one that is not used here changes nothing here.
  await p.disconnect();
  await create("c");
  await session.add((await session.list()).accounts[0]!, "d", g.PROGRAM);
  const d = (await session.list()).vaults.find((v) => v.name === "d")!;
  await p.remove(session, d);
  assert.equal(p.connected, true);
  assert.equal(secret().url, (await session.list()).vaults[0]!.url);
});

test("Cloudflare refuses while making a vault: said, and nothing changes here", async () => {
  const { p, cf, signIn, create, secret, device } = await unconnected();
  device.put("n.md", "一");
  await create("a");
  const before = secret();
  const session = await signIn();
  const [account] = (await session.list()).accounts;
  cf.instead.set(`GET /accounts/${account!.id}/workers/subdomain`, { status: 403, text: '{"success":false,"errors":[{"code":1,"message":"not here"}]}' });
  assert.equal(await p.create(session, account, "b", PASSWORD), "Cloudflare 没有接受这次操作（403 1 not here）。");
  cf.instead.clear();
  await session.end();
  assert.match(await p.create(session, account, "b", PASSWORD), /^这次登录已经失效/);
  assert.deepEqual(secret(), before);
});

test("the new address does not work for some minutes: nothing waits for it, and the sync starts by itself", async () => {
  const { p, cf, stores, create, reach, secret, device } = await unconnected();
  device.put("n.md", "一");
  reach(false);
  assert.equal(await create(), null);
  assert.match(p.status, /还没生效/);
  assert.deepEqual(notices, [], "nothing is wrong");
  await p.tick();
  assert.match(p.status, /还没生效/);
  reach(true);
  await p.tick();
  assert.match(p.status, /^已同步 /);
  assert.equal(secret().claim, undefined, "from now on, not being reached means something");
  // Another device gets in with the password, although the cloud was still empty when it was chosen.
  const world = stores.get(cf.at(new URL(secret().url).host)!.worker.classes)!;
  const stored = world.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { setup: typeof setup };
  assert.equal(notesIn(world), 1);
  await unlock(PASSWORD, stored.setup);
  await assert.rejects(unlock("别的密码4567", stored.setup));
});

test("a cloud of an earlier version that was never confirmed and taken away is told apart from being offline", async () => {
  const { p, clouds, create, secret, set, device, internet } = await unconnected();
  device.put("n.md", "一");
  await create();
  const { url: _, ...rest } = secret();
  set({ ...rest, url: "https://taken.example", claim: { url: "", by: Date.now() - 1 } });
  clouds.set("taken.example", new World());
  await p.onunload();
  const { serve } = g;
  g.serve = async (o: { url: string }) => { if (o.url.includes("taken.example")) throw new Error("net::ERR_NAME_NOT_RESOLVED"); return serve(o); };
  internet(false);
  await p.start();
  assert.equal(p.status, explain(new Offline()));
  internet(true);
  await p.sync();
  assert.match(p.status, /^找不到云端的笔记库了/);
  assert.equal(device.text("n.md"), "一");
});

test("one of an earlier version that still works after its time was confirmed", async () => {
  const { p, create, secret, set } = await unconnected();
  await create();
  set({ ...secret(), claim: { url: "https://dash.cloudflare.com/claim-preview?claimToken=x", by: Date.now() + HOUR } });
  await p.sync();
  assert.ok(secret().claim, "not known yet");
  set({ ...secret(), claim: { url: "", by: Date.now() - 1 } });
  await p.sync();
  assert.equal(secret().claim, undefined);
  assert.match(p.status, /^已同步 /);
});

/** Brings a device back to life after another one was made. */
async function wake(d: { p: any; idb: unknown }): Promise<void> {
  before?.onunload();
  before = d.p;
  g.indexedDB = d.idb;
  await d.p.start();
  await d.p.sync();
}
const device = async (cf?: StandIn, stores?: WeakMap<object, World>) => ({ ...(await unconnected(cf, stores)), idb: g.indexedDB as unknown });
/** What the window does: looks into all, opens them with the passwords, and puts all into the one with the most. */
async function mergeAll(d: Awaited<ReturnType<typeof device>>, ...passwords: string[]): Promise<{ problem: string | null; said: string[] }> {
  const session = await d.signIn();
  const all = await Promise.all((await session.list()).vaults.filter((v) => v.into === null).map((v) => d.p.peek(session, v)));
  all.sort((a, b) => b.notes - a.notes || a.kept.created - b.kept.created);
  const opened = [];
  for (const one of all) {
    let key = null;
    for (const password of passwords) key ??= await d.p.unlocked(one, password);
    assert.ok(key, "no password fits");
    opened.push({ ...one, key });
  }
  const said: string[] = [];
  const problem = await d.p.merge(session, opened, (text: string) => said.push(text));
  await session.end();
  return { problem, said };
}

/** One computer with four notes, another one that made a cloud of its own by mistake, and a phone with an old cloud and another password. */
async function threeVaults() {
  const cf = new StandIn("Home", "Quiet Otter");
  const pc = await device(cf);
  for (const [path, text] of [["same.md", "一样的"], ["pc.md", "电脑"], ["both.md", "电脑早写的"], ["pc 2.md", "电脑二"]]) pc.device.put(path!, text!);
  await pc.create("Notes");
  await pc.p.sync();
  const laptop = await device(cf, pc.stores);
  for (const [path, text] of [["same.md", "一样的"], ["laptop.md", "笔记本"], ["both.md", "笔记本后写的"]]) laptop.device.put(path!, text!);
  laptop.device.world.time = pc.device.world.time + 60_000;
  laptop.device.put("both.md", "笔记本后写的");
  await laptop.create("Notes again");
  await laptop.p.sync();
  const bindings: Binding[] = [{ type: "secret_text", name: "ACCESS_TOKEN", text: "old key" }];
  cf.owned("Quiet Otter").workers.set("antist-simple-sync", { created: 1, code: "old", bindings, classes: ["VaultObject"] });
  const phone = await device(cf, pc.stores);
  phone.device.put("phone.md", "手机");
  const link = Buffer.from(JSON.stringify({ url: "https://antist-simple-sync.quiet-otter.workers.dev", token: "old key" })).toString("base64");
  assert.equal(await phone.p.connect(link, "手机自己的另一个密码", { ...yes, sameAgain: async () => true }), null);
  await phone.p.sync();
  return { cf, pc, laptop, phone };
}
const TOGETHER = { "both.md": "笔记本后写的", "laptop.md": "笔记本", "pc 2.md": "电脑二", "pc.md": "电脑", "phone.md": "手机", "same.md": "一样的" };

test("one press on any device puts three vaults into one, and the other devices come over by themselves", async () => {
  const { cf, pc, laptop, phone } = await threeVaults();
  const urls = [pc, laptop, phone].map((d) => d.secret().url);
  assert.equal(new Set(urls).size, 3);
  await wake(laptop);
  const { problem, said } = await mergeAll(laptop, PASSWORD, "手机自己的另一个密码");
  assert.equal(problem, null);
  assert.ok(said.some((s) => /3 \/ 3|1 \/ 1/.test(s)), said.join());
  assert.equal(laptop.secret().url, urls[0], "this device moved to where the most notes are");
  assert.deepEqual(laptop.device.all(), TOGETHER);
  // The replaced one can be found again, in the one vault.
  const old = (await laptop.p.engine.history()).items.map((h: { path: string }) => h.path);
  assert.deepEqual(old, ["both.md"]);

  for (const d of [phone, pc]) {
    await wake(d);
    notices.length = 0;
    await d.p.sync();
    assert.equal(d.secret().url, urls[0]);
    assert.match(d.p.status, /^已同步 /);
    assert.deepEqual(d.device.all(), TOGETHER);
  }
  const session = await laptop.signIn();
  const { vaults } = await session.list();
  assert.equal(vaults.length, 3, "nothing is deleted by itself");
  assert.deepEqual(vaults.filter((v) => v.into !== null).map((v) => v.into), [urls[0], urls[0]]);
  // Without the two others everything goes on.
  for (const v of vaults.filter((v) => v.into !== null)) await laptop.p.remove(session, v);
  phone.device.put("phone.md", "手机又写了");
  await wake(phone);
  await wake(pc);
  assert.equal(pc.device.text("phone.md"), "手机又写了");
  assert.equal(cf.owned("Quiet Otter").workers.size, 0);
});

test("the phone is told when it comes over, and stays where it is if the one vault is gone", async () => {
  const { pc, laptop, phone } = await threeVaults();
  await wake(laptop);
  assert.equal((await mergeAll(laptop, PASSWORD, "手机自己的另一个密码")).problem, null);
  const session = await laptop.signIn();
  const target = (await session.list()).vaults.find((v) => v.url === laptop.secret().url)!;
  const { url } = phone.secret();
  await session.remove(target);
  const real = g.setTimeout;
  g.setTimeout = (work: () => void, ms: number) => real(work, ms === 1000 ? 1 : ms); // it asks for a while before it believes it
  notices.length = 0;
  await wake(phone);
  g.setTimeout = real;
  assert.ok(notices.some((n) => n.startsWith("合并后的那个笔记库找不到了")), notices.join());
  phone.device.put("phone.md", "手机接着写");
  await phone.p.sync();
  assert.equal(phone.secret().url, url);
  assert.match(phone.p.status, /^已同步 /);
  assert.equal((await phone.p.peek(session, (await session.list()).vaults.find((v) => v.url === url)!)).notes, 1, "and it still can write there");
  // The list offers it again as a vault like any other, and it can be put together anew.
  await wake(pc);
  assert.match(pc.p.status, /^找不到云端的笔记库了/);
});

test("cut off in the middle: said, nothing is lost, nobody is sent away, and the second press finishes it", async () => {
  const { pc, laptop, phone } = await threeVaults();
  const urls = [pc, laptop, phone].map((d) => d.secret().url);
  for (const after of [1, 3, 6, 9]) {
    await wake(laptop);
    const { serve } = g;
    let n = 0;
    let begun = false;
    g.serve = async (o: { url: string }) => {
      if (o.url.includes("quiet-otter") && o.url.endsWith("/changes")) begun = true;
      if (begun && ++n > after) throw new Error("net::ERR_INTERNET_DISCONNECTED");
      return serve(o);
    };
    const { problem } = await mergeAll(laptop, PASSWORD, "手机自己的另一个密码").catch(() => ({ problem: "no sign-in any more" }));
    g.serve = serve;
    if (problem === null) continue;
    await wake(phone);
    assert.ok(phone.secret().url === urls[2] || "pc.md" in phone.device.all(), "goes over only when all is there");
    await wake(laptop);
  }
  await wake(laptop);
  const again = await mergeAll(laptop, PASSWORD, "手机自己的另一个密码");
  assert.equal(again.problem, null);
  assert.deepEqual(laptop.device.all(), TOGETHER);
  for (const d of [phone, pc]) {
    await wake(d);
    await d.p.sync();
    assert.deepEqual(d.device.all(), TOGETHER);
    assert.equal(d.secret().url, urls[0]);
  }
});

test("something new comes into the other vault meanwhile: it is read again before its devices are sent over", async () => {
  const { laptop } = await threeVaults();
  await wake(laptop);
  const { serve } = g;
  let refused = 0;
  let read = 0;
  g.serve = async (o: { url: string }) => {
    if (o.url.includes("quiet-otter") && o.url.endsWith("/changes")) read++;
    if (o.url.includes("quiet-otter") && o.url.endsWith("/move") && refused++ === 0) return { status: 200, arrayBuffer: pack({ ok: false }).buffer, headers: {} };
    return serve(o);
  };
  assert.equal((await mergeAll(laptop, PASSWORD, "手机自己的另一个密码")).problem, null);
  assert.deepEqual([refused, read], [2, 2]);
  assert.equal(laptop.device.all()["phone.md"], "手机");
});

test("a new key that is refused again after it worked: nobody hears of it, in a merge and in the first syncs", async () => {
  const { laptop, phone } = await threeVaults();
  await wake(laptop);
  const real = g.setTimeout;
  g.setTimeout = (work: () => void, ms: number) => real(work, ms === 1000 ? 1 : ms);
  const { serve } = g;
  let n = 0;
  let refused = 0;
  g.serve = async (o: { url: string }) => {
    if (/workers\.dev/.test(o.url) && ++n % 4 === 0) {
      refused++;
      return { status: 401, arrayBuffer: new ArrayBuffer(0), headers: {} };
    }
    if (o.url.endsWith("/move") && n % 5 === 0) return { status: 500, arrayBuffer: new TextEncoder().encode("unknown operation").buffer, headers: {} };
    return serve(o);
  };
  const { problem } = await mergeAll(laptop, PASSWORD, "手机自己的另一个密码");
  assert.equal(problem, null);
  assert.ok(refused > 3);
  g.serve = serve;
  await wake(phone);
  g.setTimeout = real;
  assert.deepEqual(phone.device.all(), TOGETHER);
});

test("a wrong password opens nothing, and the vault in use needs none", async () => {
  const { laptop } = await threeVaults();
  await wake(laptop);
  const session = await laptop.signIn();
  for (const v of (await session.list()).vaults) {
    const key = await laptop.p.unlocked(await laptop.p.peek(session, v), "falsches Passwort");
    assert.equal(key !== null, laptop.p.isHere(v));
  }
});

// found by reviews

const key2 = (path: string, stores: WeakMap<object, World>, cf: StandIn, u: string) => stores.get(cf.at(new URL(u).host)!.worker.classes)!;
/** pc on vault A (more notes), laptop on vault B. */
async function pair(pcFiles: [string, string][], laptopFiles: [string, string][]) {
  const cf = new StandIn("Home");
  const pc = await device(cf);
  for (const [p, t] of pcFiles) pc.device.put(p, t);
  await pc.create("A");
  await pc.p.sync();
  const laptop = await device(cf, pc.stores);
  laptop.device.world.time = pc.device.world.time + 60_000;
  for (const [p, t] of laptopFiles) laptop.device.put(p, t);
  await laptop.create("B");
  await laptop.p.sync();
  const [ua, ub] = [pc.secret().url, laptop.secret().url];
  return { cf, pc, laptop, ua, ub, A: key2("", pc.stores, cf, ua), B: key2("", pc.stores, cf, ub) };
}
const fill = (n: number, tag: string): [string, string][] => Array.from({ length: n }, (_, i) => [`${tag}${i}.md`, `${tag} text ${i}`]);


const copyTo = (from: any, to: any, a: string, b: string) => to.device.files.set(b, { ...from.device.files.get(a)! });
const names = (d: any) => Object.keys(d.device.all());
/** big on A, pc and phone on B */
async function three(files: [string, string][]) {
  const cf = new StandIn("Home");
  const pc = await device(cf);
  for (const [p, t] of files) pc.device.put(p, t);
  await pc.create("B"); await pc.p.sync();
  const big = await device(cf, pc.stores);
  for (const [p, t] of fill(5, "big")) big.device.put(p, t);
  await big.create("A"); await big.p.sync();
  const phone = await device(cf, pc.stores);
  const s = await phone.signIn();
  const b = (await s.list()).vaults.find((v) => v.url === pc.secret().url)!;
  assert.equal(await phone.p.join(() => phone.p.key(s, b), PASSWORD, yes), null);
  await phone.p.sync();
  return { cf, pc, big, phone, ua: big.secret().url, ub: pc.secret().url, A: key2("", pc.stores, cf, big.secret().url), B: key2("", pc.stores, cf, pc.secret().url) };
}

for (const who of ["laptop", "pc"]) test(`moved in one vault, merge pressed on ${who}`, async () => {
  const { cf, pc, laptop, } = await (async () => {
    const r = await pair([["Projects/plan.md", "the plan, a long text"], ...fill(4, "a")], [["x.md", "x"]]);
    copyTo(r.pc, r.laptop, "Projects/plan.md", "plan.md");
    await wake(r.laptop); return r;
  })(); void cf;
  const by = who === "pc" ? pc : laptop;
  await wake(by);
  assert.equal((await mergeAll(by, PASSWORD)).problem, null);
  await wake(laptop); await wake(pc); await wake(laptop);
  assert.equal(names(pc).filter((n) => n.includes("plan")).length, 1);
});
test("same vault, phone behind: rename, and edits in two places", async () => {
  const start = "# Title\n\nfirst\n\nsecond\n";
  const { pc, phone } = await three([["draft.md", "long text of the draft"], ["n.md", start]]);
  await wake(pc);
  await pc.device.move("draft.md", "Articles/final.md", false);
  pc.device.put("n.md", start + "\nTHREE PAGES\n");
  await pc.p.sync();
  assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
  phone.device.put("n.md", start.replace("first", "first, phone"));
  await wake(phone); await wake(pc);
  assert.match(pc.device.text("n.md")!, /phone[^]*THREE PAGES/);
  assert.deepEqual(names(pc).filter((n) => !n.startsWith("big")), ["Articles/final.md", "n.md"]);
});
test("template", async () => {
  const template = "---\nstatus: open\n---\n- [ ] \n";
  const { pc } = await pair([["Call Anna.md", template], ...fill(6, "a")], [["Call Bob.md", template], ["Call Carla.md", template], ["Call Dan.md", template]]);
  await wake(pc);
  const r = await mergeAll(pc, PASSWORD);
  await pc.p.sync();
  assert.deepEqual([r.problem, names(pc).filter((p) => p.startsWith("Call")).length], [null, 4]);
});
test("held deletions on the merging device", async () => {
  const many = fill(20, "x");
  const { cf, pc, ua, A } = await pair([...many, ["keep.md", "k"]], [["x3.md", "x3, written later on the laptop"]]);
  const other = await device(cf, pc.stores);
  const s = await other.signIn();
  await other.p.join(async () => other.p.key(s, (await s.list()).vaults.find((v) => v.url === ua)!), PASSWORD, yes);
  await other.p.sync();
  for (const [p] of many) other.device.del(p);
  await other.p.sync();
  await other.p.engine.decide("delete", (await other.p.engine.sync()).held.there);
  await other.p.sync();
  await wake(pc);
  assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
  const conn = pc.secret();
  const fresh = await new Device(A, "fresh").start({ setup: conn.setup, vault: await openVault(new Uint8Array(Buffer.from(conn.dataKey, "base64"))) });
  await fresh.engine.sync();
  assert.equal(fresh.text("x3.md"), "x3, written later on the laptop");
});
test("cut off before the signpost: devices of one vault still sync with each other", async () => {
  const { pc, phone, ub } = await three([["n.md", "one"]]);
  await wake(pc);
  const { serve } = g;
  g.serve = async (o: { url: string }) => { if (o.url.endsWith("/move")) throw new Error("killed"); return serve(o); };
  const r = await mergeAll(pc, PASSWORD);
  g.serve = serve;
  await wake(pc);
  pc.device.put("n.md", "one, more");
  await pc.p.sync(); await wake(phone);
  assert.equal(phone.device.text("n.md"), "one, more");
});
test("one 404 while coming over, and N8b 404 for longer than it waits, then it is there again", async () => {
  for (const long of [false, true]) {
    const { pc, laptop, ua, A, B } = await pair(fill(6, "a"), fill(2, "b"));
    void B;
    await wake(pc);
    assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
    await pause(100);
    const { serve } = g;
    const real = g.setTimeout;
    g.setTimeout = (work: () => void, ms: number) => real(work, ms === 1000 ? 1 : ms);
    let left = long ? 1e9 : 1;
    g.serve = async (o: { url: string }) => (o.url.includes(new URL(ua).host) && left-- > 0 ? { status: 404, arrayBuffer: new ArrayBuffer(0), headers: {} } : serve(o));
    notices.length = 0;
    await wake(laptop);
    if (!long) { assert.equal(laptop.secret().url, ua); g.serve = serve; g.setTimeout = real; continue; }
    laptop.device.world.time = Date.now() + 1000;
    laptop.device.put("b0.md", "b text 0\nA DAY OF WORK");
    await laptop.p.sync();
    const said = laptop.p.status;
    g.serve = serve; g.setTimeout = real;
    await wake(laptop); // opened again
    const conn = laptop.secret();
    const old = [];
    for (const h of (await laptop.p.engine.history()).items) old.push(new TextDecoder().decode(await laptop.p.engine.oldContent(h)));
    void A;
    assert.ok((laptop.device.text("b0.md") + old.join()).includes("A DAY OF WORK"));
  }
});
test("opposite directions, both vaults with the same number of notes when the first one looks", async () => {
  const { cf, pc, laptop, ua, ub } = await pair(fill(2, "a"), fill(2, "b"));
  const look = async (d: any) => {
    const session = await d.signIn();
    const all: any[] = await Promise.all((await session.list()).vaults.map((v: any) => d.p.peek(session, v)));
    all.sort((a, b) => b.notes - a.notes || a.kept.created - b.kept.created);
    return { session, opened: await Promise.all(all.map(async (one) => ({ ...one, key: await d.p.unlocked(one, PASSWORD) }))) };
  };
  await wake(pc);
  const one = await look(pc);
  await wake(laptop);
  laptop.device.put("one more.md", "m"); await laptop.p.sync();
  const two = await look(laptop);
  assert.notEqual(one.opened[0].kept.url, two.opened[0].kept.url);
  const { serve } = g;
  g.serve = async (o: { url: string }) => { await pause(2); return serve(o); };
  let follows = 0;
  for (const d of [pc, laptop]) { const f = d.p.follow.bind(d.p); d.p.follow = (...a: unknown[]) => { if (++follows > 12) throw new Error("STOPPED BY THE TEST"); return f(...a); }; }
  const said = await Promise.all([pc.p.merge(one.session, one.opened, () => {}), laptop.p.merge(two.session, two.opened, () => {})]);
  await pause(300);
  g.serve = serve;
  const { vaults } = await one.session.list();
  const into = (k: any) => vaults.find(({ url }: { url: string }) => url === k.into) ?? null;
  console.log("   P1: said", said, "| A into B:", vaults.find((v: any) => v.url === ua)!.into === ub, "B into A:", vaults.find((v: any) => v.url === ub)!.into === ua, "| offered for merging or use:", vaults.filter((k: any) => into(k) === null).length,
    "| can be deleted:", vaults.filter((k: any) => !(into(k) !== null && vaults.some((v: any) => v.into === k.url))).length, "| went over", follows, "times", "status", pc.p.status);
  void cf;
  assert.ok(follows <= 12);
});
test("pressed again while it goes over: one engine, all well", async () => {
  const { pc, laptop, ua } = await pair(fill(6, "a"), fill(3, "b"));
  await wake(pc);
  assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
  await pause(100);
  laptop.device.put("b1.md", "b text 1\nunsent\n");
  void laptop.device.move("b2.md", "moved b2.md", false);
  before?.onunload(); before = laptop.p; g.indexedDB = laptop.idb;
  const { serve } = g;
  g.serve = async (o: { url: string }) => { await pause(3); return serve(o); };
  const all = [laptop.p.start()];
  for (let i = 0; i < 40; i++) { await pause(4); all.push(laptop.p.sync(true), laptop.p.tick()); }
  await Promise.all(all); g.serve = serve;
  await laptop.p.sync(); await wake(pc);
  assert.deepEqual(names(pc).filter((n) => n.includes("b")), ["b0.md", "b1.md", "moved b2.md"]);
  assert.equal(pc.device.text("b1.md"), "b text 1\nunsent\n");
});
test("given up between hello and commit: 409, and it goes over in the same press", async () => {
  const { pc, laptop, ua } = await pair(fill(6, "a"), fill(3, "b"));
  await wake(laptop);
  laptop.device.put("b1.md", "b text 1\nunsent\n");
  const { serve } = g;
  let did = false;
  const codes: number[] = [];
  g.serve = async (o: { url: string }) => {
    if (!did && o.url.endsWith("/commit") && o.url.startsWith(laptop.secret().url)) { did = true; assert.equal((await mergeAll(pc, PASSWORD)).problem, null); }
    const r = await serve(o); codes.push(r.status); return r;
  };
  await laptop.p.sync();
  g.serve = serve;
  assert.equal(laptop.secret().url, ua);
});
test("two presses at once in the same direction on one device", async () => {
  const { pc, laptop } = await pair(fill(6, "a"), fill(5, "b"));
  await wake(pc);
  const said = await Promise.all([mergeAll(pc, PASSWORD), pause(10).then(() => mergeAll(pc, PASSWORD))]);
  await pc.p.sync(); await wake(laptop); await wake(pc);
  assert.equal(names(pc).length, 11);
});

test("three copies, one press in the window: the newest version has to stay", async () => {
  const { cf, pc, laptop } = await pair(fill(5, "a"), fill(2, "b"));
  const old = await device(cf, pc.stores);
  await old.create("C");
  const now = Date.now();
  for (const [d, text, age] of [[pc, "January", 120_000], [laptop, "January February March, the newest", 30_000], [old, "January February", 60_000]] as const) {
    await wake(d);
    d.device.files.set("n.md", { data: new TextEncoder().encode(text), mtime: now - age });
    await d.p.sync();
  }
  await wake(laptop);
  assert.equal((await mergeAll(laptop, PASSWORD)).problem, null);
  for (const d of [laptop, old, pc]) {
    await wake(d);
    assert.equal(d.device.text("n.md"), "January February March, the newest");
  }
  const texts = (await pc.p.engine.history()).items.map((h: { path: string }) => h.path);
  assert.deepEqual(texts, ["n.md", "n.md"], "the two others can be brought back");
});

test("the target refuses the key for good: how long, and how often is it said", async () => {
  const { pc, laptop, ua, ub } = await pair(fill(6, "a"), fill(2, "b"));
  await wake(pc);
  assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
  await pause(100);
  const { serve } = g; const real = g.setTimeout; const now = Date.now; let extra = 0; let asked = 0;
  Date.now = () => now() + extra;
  g.setTimeout = (work: () => void, ms: number) => (ms === 1000 ? real(() => { extra += 1000; work(); }, 1) : real(work, ms));
  g.serve = async (o: { url: string }) => { if (o.url.includes(new URL(ua).host)) { asked++; return { status: 401, arrayBuffer: new ArrayBuffer(0), headers: {} }; } return serve(o); };
  before?.onunload(); before = laptop.p; g.indexedDB = laptop.idb; notices.length = 0;
  const all = [laptop.p.start()];
  for (let i = 0; i < 5; i++) { await pause(8); all.push(laptop.p.sync(true)); }
  const began = now();
  await Promise.all(all);
  laptop.device.put("b0.md", "goes on"); await laptop.p.sync();
  Date.now = now; g.setTimeout = real; g.serve = serve;
});
test("the clock is put back an hour while a key is refused", async () => {
  const { pc, laptop, ua } = await pair(fill(6, "a"), fill(2, "b"));
  await wake(pc);
  assert.equal((await mergeAll(pc, PASSWORD)).problem, null);
  await pause(100);
  const { serve } = g; const real = g.setTimeout; const now = Date.now; let extra = 0; let seconds = 0;
  Date.now = () => now() + extra;
  g.setTimeout = (work: () => void, ms: number) => (ms === 1000 ? real(() => { extra += 1000; if (++seconds === 5) extra -= 3600_000; work(); }, 0) : real(work, ms));
  g.serve = async (o: { url: string }) => (o.url.includes(new URL(ua).host) ? { status: 401, arrayBuffer: new ArrayBuffer(0), headers: {} } : serve(o));
  await wake(laptop);
  Date.now = now; g.setTimeout = real; g.serve = serve;
});

test("two vaults that lead to each other, should that ever happen: both are offered, and one press puts it right", async () => {
  const { pc, laptop, ua, ub, cf } = await pair(fill(3, "a"), fill(2, "b"));
  await wake(laptop);
  assert.equal((await mergeAll(laptop, PASSWORD)).problem, null);
  // By hand, because it is not supposed to happen.
  const session = await laptop.signIn();
  const [a, b] = ["A", "B"].map((n) => (v: { name: string | null }) => v.name === n);
  const list = (await session.list()).vaults;
  const post = (stores: World) => stores.server.handle("hello", { header: { marks: [] }, blobs: [] }).header as { moved: string };
  assert.ok(post(key2("", pc.stores, cf, ub)).moved);
  const { vault } = { vault: await openVault(await unlock(PASSWORD, pc.secret().setup)) };
  const way = { ...JSON.parse(JSON.stringify(laptop.secret())), url: ub, name: "B" };
  key2("", pc.stores, cf, ua).server.handle("move", { header: { to: await vault.sealJson("moved", { into: "x", map: { blob: "x", parts: 1 }, seq: 0, to: way }), seq: null }, blobs: [] });
  await session.label(list.find(a!)!, { into: ub }, g.PROGRAM);
  await session.end();
  const again = await laptop.signIn();
  const now = (await again.list()).vaults;
  assert.deepEqual([now.find(a!)!.into, now.find(b!)!.into], [ub, ua]);
  const opened = [];
  for (const v of now) { const one = await laptop.p.peek(again, v); opened.push({ ...one, key: await laptop.p.unlocked(one, PASSWORD) ?? assert.fail() }); }
  opened.sort((x, y) => y.notes - x.notes);
  assert.equal(await laptop.p.merge(again, opened, () => {}), null);
  for (const d of [pc, laptop]) {
    await wake(d);
    assert.equal(d.secret().url, ua);
    assert.match(d.p.status, /^已同步 /);
    assert.equal(Object.keys(d.device.all()).length, 5);
  }
});

/** A cloud that another device has been using, with one note in it, and the link that this device shows. */
async function elsewhere(clouds: Map<string, World>) {
  const w = new World();
  w.time = Date.now();
  w.server.handle("setup", { header: { setup }, blobs: [] });
  clouds.set("first.example", w);
  const pc = await new Device(w, "pc").start({ setup, vault: await openVault(dataKey) });
  pc.put("there.md", "那台写的");
  await pc.engine.sync();
  const code = Buffer.from(JSON.stringify({ url: "https://first.example", token: "key" })).toString("base64");
  return { pc, code, link: `obsidian://antist-simple-sync?code=${encodeURIComponent(code)}` };
}

test("the second device made a cloud of its own by mistake: the link of the first one moves it over", async () => {
  const { p, clouds, device, secret, create, cf, stores } = await unconnected();
  device.put("here.md", "这台写的");
  await create();
  const mine = secret().url;
  const { pc, link } = await elsewhere(clouds);
  p.app.vault.getFiles = () => [{}];
  const asked: number[][] = [];
  const ask = (answer: boolean) => ({ sameAgain: () => assert.fail("has a password already"), join: async (...n: number[]) => { asked.push(n); return answer; } });
  const { engine } = p;
  for (const [password, answer, says] of [["错的密码错的密码", true, /^密码不对/], ["一样的密码123", false, /^没有连接/]] as const) {
    assert.match(await p.connect(link, password, ask(answer)), says);
    assert.equal(secret().url, mine, "stays where it was");
    assert.equal(p.engine, engine);
  }
  assert.equal(await p.connect(link, "一样的密码123", ask(true)), null);
  assert.deepEqual(asked, [[1, 1], [1, 1]]);
  assert.equal(secret().url, "https://first.example");
  assert.notEqual(p.engine, engine);
  assert.match(p.status, /^已同步 /);
  await pc.engine.sync();
  for (const d of [device, pc]) assert.deepEqual([d.text("here.md"), d.text("there.md")], ["这台写的", "那台写的"]);
  assert.equal(notesIn(stores.get(cf.at(new URL(mine).host)!.worker.classes)!), 1, "the other cloud is left as it was");
});

test("a link opened on a connected device: nothing to do for its own cloud, a question for another one", async () => {
  const { p, clouds, create } = await unconnected();
  await create();
  const { code } = await elsewhere(clouds);
  g.opened = 0;
  g.links["antist-simple-sync"]({ code: new URL(p.link).searchParams.get("code") });
  assert.deepEqual([notices.splice(0), g.opened], [["这台设备已经连接好了。"], 0]);
  g.links["antist-simple-sync"]({ code });
  assert.deepEqual([notices, g.opened], [[], 1]);
});

test("a pasted link works as a whole, with spaces around it, or only the part that matters", async () => {
  const { p, clouds } = await unconnected();
  const { code, link } = await elsewhere(clouds);
  const ask = { ...yes, join: () => assert.fail("was not reached") };
  for (const text of ["", "hello", link.slice(0, -9), "obsidian://antist-simple-sync?code=%", "https://example.com/?code=abc"]) {
    assert.match(await p.connect(text, "一样的密码123", ask), /^这个链接不完整/, text);
    assert.equal(p.connected, false);
  }
  for (const text of [link, `  ${link}\n`, code]) {
    assert.equal(await p.connect(text, "一样的密码123", yes), null, text);
    await p.disconnect();
  }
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
