// Starts isolated Obsidian windows on throw-away folders and drives them. Never touches the real one.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const EXE = "C:/Program Files/Obsidian/Obsidian.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Connects to a window that is already running, or returns null. */
export async function attach(port) {
  const targets = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => []);
  const page = targets.find((t) => t.type === "page" && t.url.startsWith("app://obsidian.md/index.html"));
  if (!page) return null;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const opened = await new Promise((done) => {
    ws.onopen = () => done(true);
    ws.onerror = () => done(false);
    setTimeout(done, 5000, false);
  });
  if (!opened) return null;
  let id = 0;
  const waiting = new Map();
  /** What to do when the window tells something by itself: name of the event, function. */
  const on = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    on.get(m.method)?.(m.params);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  };
  ws.onclose = () => {
    for (const answer of waiting.values()) answer({ error: { message: "Obsidian was closed" } });
    waiting.clear();
  };
  const send = (method, params = {}, limit = 200_000) => new Promise((ok, no) => {
    const n = ++id;
    const timer = setTimeout(() => no(new Error(`${method} took too long`)), limit);
    waiting.set(n, (m) => { clearTimeout(timer); m.error ? no(new Error(m.error.message)) : ok(m.result); });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  /** Runs a function inside Obsidian and returns its result. */
  const run = async (fn, ...args) => {
    const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, run, on, close: () => ws.close(), port };
}

export async function launch(name, port, root, { hide = true, language = "zh" } = {}) {
  const home = resolve(root, name);
  const vault = join(home, "vault");
  if (!home.includes("scratchpad") || !home.toLowerCase().includes("temp")) throw new Error("only in the temporary folder");
  const plugin = join(vault, ".obsidian/plugins/antist-simple-sync");
  mkdirSync(plugin, { recursive: true });
  cpSync("dist", plugin, { recursive: true });
  mkdirSync(join(home, "data"), { recursive: true });
  const config = join(home, "data/obsidian.json");
  if (!existsSync(config)) writeFileSync(config, JSON.stringify({ vaults: { [name.padEnd(16, "0")]: { path: vault, ts: 1, open: true } }, updateDisabled: true }));
  const child = spawn(EXE, [`--user-data-dir=${join(home, "data")}`, `--remote-debugging-port=${port}`], {
    env: { ...process.env, APPDATA: home }, detached: true, stdio: "ignore",
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const app = await attach(port);
    if (!app) continue;
    if (await app.run(() => Boolean(window.app?.workspace?.layoutReady)).catch(() => false)) {
      if (await app.run(() => window.localStorage.getItem("language")) !== language) {
        await app.run((language) => {
          window.localStorage.setItem("language", language);
          setTimeout(() => window.location.reload(), 50);
        }, language);
        app.close();
        await sleep(1000);
        continue;
      }
      const path = await app.run(() => window.app.vault.adapter.getBasePath());
      if (resolve(path) !== vault) throw new Error(`wrong vault: ${path}`);
      await app.run((hide) => {
        const w = window.electron?.remote?.getCurrentWindow();
        w?.webContents.setBackgroundThrottling(false);
        if (hide) w?.hide();
      }, hide);
      await app.run(async () => {
        const p = window.app.plugins;
        if (!p.isEnabled()) await p.setEnable(true);
        await p.loadManifests();
        if (!p.plugins["antist-simple-sync"]) await p.enablePluginAndSave("antist-simple-sync");
        document.querySelectorAll(".modal-close-button").forEach((b) => b.click());
      });
      app.child = child;
      return app;
    }
    app.close();
  }
  throw new Error("Obsidian did not start");
}

/** A normal exit from the main process, so that no dead icon stays in the task bar. */
export async function quit(app) {
  await app.run(() => { setTimeout(() => window.electron.remote.app.exit(0), 100); }).catch(() => {});
  app.close();
  const { child } = app;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (child ? child.exitCode !== null || child.signalCode !== null
      : !(await fetch(`http://127.0.0.1:${app.port}/json`, { signal: AbortSignal.timeout(1000) }).then(() => true).catch(() => false))) return;
  }
  // Ten seconds are over: end this one process, which this script started itself.
  if (!child) throw new Error("Obsidian did not exit");
  console.log("    (a test window did not exit by itself and was ended)");
  child.kill();
  await sleep(1000);
}

/** The title of one of the longer texts in `docs`, which is also the name of its row in the settings. */
export const title = (name, language) => readFileSync(new URL(`../../docs/${name}.${language}.md`, import.meta.url), "utf8").split(/\r?\n/)[0].slice(2);
export const code = (url, token) => Buffer.from(JSON.stringify({ url, token })).toString("base64");
export const connect = (app, link, password) => app.run(
  (link, password) => window.app.plugins.plugins["antist-simple-sync"].connect(link, password, { sameAgain: async () => true, join: async () => true }), link, password);
/** Syncs and returns the report, or the error text. Long ones are watched, not waited for in one go. */
export async function sync(app) {
  await app.run(() => {
    const p = window.app.plugins.plugins["antist-simple-sync"];
    window.lastSync = undefined;
    const finish = (r) => { window.lastSync = r; };
    window.syncing = p.engine.sync().then(finish, (e) => finish({ error: `${e.constructor.name}: ${e.message}` }));
  });
  for (;;) {
    const r = await app.run(() => Promise.race([window.syncing.then(() => window.lastSync), new Promise((ok) => setTimeout(ok, 5000, null))]));
    if (r !== null) return r;
  }
}
export const files = (app) => app.run(async () => {
  const out = {};
  for (const f of window.app.vault.getFiles()) out[f.path] = await window.app.vault.adapter.read(f.path);
  return out;
});
export const write = (app, path, text) => app.run(async (path, text) => {
  const f = window.app.vault.getFileByPath(path);
  f ? await window.app.vault.modify(f, text) : await window.app.vault.create(path, text);
}, path, text);
export { sleep };
