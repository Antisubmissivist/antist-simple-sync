import { debounce, Notice, Platform, Plugin, requestUrl } from "obsidian";
import { Cloud, CloudError, Offline, type Transport } from "../core/cloud.ts";
import { createSetup, fromBase64, KeyChanged, newId, openVault, toBase64, unlock, WrongPassword } from "../core/crypto.ts";
import { Engine, type Report } from "../core/engine.ts";
import { MemoryLost, openState, type State } from "../core/state.ts";
import { MESSAGE_SIZE, type Setup } from "../core/wire.ts";
import { isNote, Notes } from "./notes.ts";
import { ConnectModal, DeletionModal, SettingTab } from "./ui.ts";

const SECRET = "antist-simple-sync";
const EVERY = 60_000;
const DAY = 24 * 3600_000;
/** So many times a note that has to wait is tried again after a few seconds, then once a minute. */
const QUICK_RETRIES = 3;
/** Minutes, counted only while the app is awake, after which a sync without any progress is given up. */
const STUCK = 6;
const AFTER_EDIT = 5_000;
/** A dead connection usually fails at once; this is for the rare case that nothing ever comes back. */
const TIMEOUT = 60_000;
/** On top of that, for every message as large as they get: enough for a very slow phone connection. */
const TIMEOUT_LARGE = 240_000;

interface Connection { url: string; token: string; dataKey: string; setup: Setup }
/** Asked while connecting. A "no" stops before anything is changed. */
export interface Questions {
  /** Only on the very first device, where the password is being chosen. */
  sameAgain(): Promise<boolean>;
  /** Only when both sides already have notes: they are about to become one collection. */
  join(cloud: number, here: number): Promise<boolean>;
}

export default class SimpleSync extends Plugin {
  engine: Engine | null = null;
  status = "还没连接";
  onStatus: () => void = () => {};

  private state: (State & { close(): void }) | null = null;
  private notes!: Notes;
  private tab!: SettingTab;
  private bar: HTMLElement | null = null;
  private lastProblem = "";
  private askedAbout = "";
  private readonly soon = debounce(() => void this.syncIfAuto(), AFTER_EDIT, true);

  override onload(): void {
    this.notes = new Notes(this.app);
    this.tab = new SettingTab(this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: "sync", name: "立即同步", callback: () => void this.sync(true) });
    // From the QR code that a connected device shows: obsidian://antist-simple-sync?code=...
    this.registerObsidianProtocolHandler("antist-simple-sync", ({ code }) => {
      if (this.connected) new Notice("这台设备已经连接好了。");
      else new ConnectModal(this, code ?? "").open();
    });
    if (Platform.isDesktop) {
      this.bar = this.addStatusBarItem();
      this.bar.addClass("mod-clickable");
      this.registerDomEvent(this.bar, "click", () => void this.sync(true));
    }
    this.show(this.status);
    // Before this moment Obsidian does not know all files yet, and missing ones would look deleted.
    this.app.workspace.onLayoutReady(() => void this.start());
  }

  override onunload(): void {
    this.turn++;
    this.starting = null; // it may be the very thing that hangs
    this.engine?.stop();
    this.state?.close();
    this.engine = null;
  }

  // -------------------------------------------------------------- connecting

  get connected(): boolean {
    return this.connection() !== null;
  }

  get auto(): boolean {
    return this.app.loadLocalStorage("antist-simple-sync-auto") !== "off";
  }
  set auto(on: boolean) {
    this.app.saveLocalStorage("antist-simple-sync-auto", on ? null : "off");
    if (on) void this.sync();
  }

  /** What another device needs in order to join, besides the password. */
  get code(): string {
    const { url, token } = this.connection()!;
    return toBase64(new TextEncoder().encode(JSON.stringify({ url, token })));
  }

  private connection(): Connection | null {
    const text = this.app.secretStorage.getSecret(SECRET);
    return text ? (JSON.parse(text) as Connection) : null;
  }

  /** Null when connected, otherwise what to tell the person. */
  async connect(code: string, password: string, ask: Questions): Promise<string | null> {
    let url: string;
    let token: string;
    try {
      ({ url, token } = JSON.parse(new TextDecoder().decode(fromBase64(code.trim()))) as Connection);
      if (!/^https?:\/\//.test(url) || !token) throw new Error();
    } catch {
      return "连接码不完整，请重新复制一遍。";
    }
    if (this.notes.inICloud) {
      return "这个笔记库放在 iCloud 里，iPhone 会为了省空间把笔记挪走，看起来就像被删了。请在 Obsidian 里新建一个笔记库，关掉“存储在 iCloud”，再连接。";
    }
    try {
      const cloud = new Cloud(this.transport({ url, token }));
      const { header } = await cloud.call("hello", { marks: [] });
      let { setup } = header;
      if (setup === null) {
        if (password.length < 8) return "密码至少要 8 位。";
        if (!(await ask.sameAgain())) return "两次输入的密码不一样，再试一次。";
        const mine = await createSetup(password);
        setup = (await cloud.call("setup", { setup: mine.setup })).header.setup;
      }
      const dataKey = await unlock(password, setup);
      const here = this.app.vault.getFiles().length;
      if (header.notes > 0 && here > 0 && !(await ask.join(header.notes, here))) return "没有连接，什么都没动。";
      this.app.secretStorage.setSecret(SECRET, JSON.stringify({ url, token, dataKey: toBase64(dataKey), setup } satisfies Connection));
      this.app.saveLocalStorage("antist-simple-sync-connected", "yes");
    } catch (e) {
      if (e instanceof WrongPassword) return "密码不对。笔记没有任何改动，请换个密码再试。";
      return explain(e);
    }
    await this.starting; // one that began before there was a connection
    this.app.saveLocalStorage("antist-simple-sync-last", Date.now()); // from here on, silence would be noticed
    await this.start();
    this.tab.update();
    return null;
  }

  async disconnect(): Promise<void> {
    this.onunload();
    this.app.secretStorage.setSecret(SECRET, "");
    this.app.saveLocalStorage("antist-simple-sync-connected", null);
    this.app.saveLocalStorage("antist-simple-sync-last", null);
    this.show("还没连接");
    this.tab.update();
  }

  /** Several things may ask for a start at the same moment; there must never be two engines. */
  private start(): Promise<void> {
    if (this.starting !== null) return this.starting;
    const mine: Promise<void> = this.open().finally(() => {
      if (this.starting === mine) this.starting = null;
    });
    return this.starting = mine;
  }
  private starting: Promise<void> | null = null;
  /** Goes up when the plugin is unloaded or disconnected, so that a start still under way gives up. */
  private turn = 0;

  private async open(): Promise<void> {
    const { turn } = this;
    this.watch();
    if (this.engine !== null) return;
    const connection = this.connection();
    if (connection === null) {
      if (this.app.loadLocalStorage("antist-simple-sync-connected") === "yes") {
        this.problem("读不到这台设备上保存的密码，同步停着。请到设置里重新连接，笔记不受影响。", true);
      }
      return;
    }
    // The name is kept per device, never inside the notes folder, which another tool may copy.
    let device = this.app.loadLocalStorage("antist-simple-sync-device") as string | null;
    if (device === null) this.app.saveLocalStorage("antist-simple-sync-device", (device = newId()));
    const vault = await openVault(fromBase64(connection.dataKey));
    let state: State & { close(): void };
    try {
      state = await openState(`antist-simple-sync-${device}`);
    } catch (e) {
      // The timer and every return to the app try again.
      if (e instanceof MemoryLost && (await this.reloadOnce())) return;
      this.problem(explain(e), true);
      return;
    }
    if (turn !== this.turn) return state.close();
    this.state = state;
    const engine = new Engine(this.notes, new Cloud(this.transport(connection)), state, vault, connection.setup);
    this.engine = engine;
    // If this fails, for example because a file is locked, every sync tries it again first.
    await engine.recover().catch((e) => console.error("[antist-simple-sync]", e));
    if (engine === this.engine) await this.syncIfAuto();
  }

  private watching = false;
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    const { vault, workspace } = this.app;
    const changed = () => {
      if (!this.engine?.isRunning) this.soon();
    };
    this.registerEvent(vault.on("modify", changed));
    this.registerEvent(vault.on("create", changed));
    this.registerEvent(vault.on("delete", (file) => {
      if (isNote(file)) void this.engine?.deleted(file.path);
      changed();
    }));
    this.registerEvent(vault.on("rename", (file, from) => {
      if (!isNote(file) || this.notes.wasOwnRename(from, file.path)) return;
      void this.engine?.renamed(from, file.path);
      this.soon();
    }));
    this.registerEvent(workspace.on("editor-change", (_editor, info) => {
      if (info.file) this.notes.typedIn(info.file.path);
    }));
    this.registerInterval(window.setInterval(() => void this.tick(), EVERY));
    // Phones pause apps in the background: catch up when coming back, send when leaving.
    this.registerDomEvent(workspace.containerEl.ownerDocument, "visibilitychange", () => {
      if (this.engine === null) void this.start();
      else void this.syncIfAuto();
    });
    this.registerDomEvent(window, "online", () => void this.syncIfAuto());
  }

  // -------------------------------------------------------------- syncing

  private stuckFor = 0;
  private lastActivity = -1;
  private quickRetries = 0;

  /** Once a minute while the app is awake. */
  private async tick(): Promise<void> {
    this.warnIfLongAgo();
    const { engine } = this;
    if (engine?.isRunning || this.starting !== null) {
      const activity = engine?.activity ?? 0;
      this.stuckFor = activity === this.lastActivity ? this.stuckFor + 1 : 0;
      this.lastActivity = activity;
      if (this.stuckFor < STUCK) return;
      // Something never answered. The old engine cannot do harm any more: its memory is closed, and
      // it writes nothing without noting it there first.
      this.stuckFor = 0;
      console.warn("[antist-simple-sync] no progress for minutes, starting over");
      this.onunload();
    }
    if (this.engine === null) await this.start();
    else await this.syncIfAuto();
  }

  /** A device that has not synced for days must say so, even if every single attempt was just offline. */
  private warnIfLongAgo(): void {
    const last = this.app.loadLocalStorage("antist-simple-sync-last") as number | null;
    const warned = (this.app.loadLocalStorage("antist-simple-sync-warned") as number | null) ?? 0;
    if (last === null || !this.connected || Date.now() - last < DAY || Date.now() - warned < DAY) return;
    this.app.saveLocalStorage("antist-simple-sync-warned", Date.now());
    const days = Math.floor((Date.now() - last) / DAY);
    new Notice(`这台设备已经 ${days} 天没有同步成功了，新写的笔记只在这台设备上。${this.auto ? "请检查网络，或到设置的“Antist Simple Sync”里看原因。" : "自动同步现在是关着的。"}`, 0);
  }

  private async syncIfAuto(): Promise<void> {
    if (this.auto) await this.sync();
  }

  async sync(byHand = false): Promise<void> {
    const { engine } = this;
    if (engine === null) {
      if (this.connected) await this.start();
      else if (byHand) new Notice("还没连接。请到设置里的“Antist Simple Sync”填写连接码和密码。");
      return;
    }
    if (engine.isRunning) return;
    this.show("同步中…");
    try {
      const report = await engine.sync();
      if (engine !== this.engine) return;
      this.app.saveLocalStorage("antist-simple-sync-last", Date.now()); // single files may have had a problem
      this.done(report, byHand);
    } catch (e) {
      if (engine !== this.engine) return;
      if (e instanceof MemoryLost && (await this.reloadOnce())) return;
      this.problem(explain(e), byHand || !(e instanceof Offline));
    }
  }

  /**
   * After a long time in the background an iPhone may refuse this app its own storage until the page
   * is loaded anew. Obsidian has a command for that; it is used at most once in ten minutes.
   */
  private async reloadOnce(): Promise<boolean> {
    const last = Number(this.app.loadLocalStorage("antist-simple-sync-reloaded") ?? 0);
    const { commands } = this.app as unknown as { commands?: { executeCommandById(id: string): boolean } };
    if (!Platform.isMobile || commands === undefined || Date.now() - last < 10 * 60_000 || this.notes.isTyping) return false;
    this.app.saveLocalStorage("antist-simple-sync-reloaded", Date.now());
    await this.notes.saveAll();
    return commands.executeCommandById("app:reload");
  }

  private done(report: Report, byHand: boolean): void {
    if (report.waiting.length === 0) this.quickRetries = 0;
    else if (this.quickRetries++ < QUICK_RETRIES) this.soon();
    const { here, there } = report.held;
    if (here.length + there.length > 0) {
      this.lastProblem = "";
      this.show(`等你确认：${here.length + there.length} 篇笔记要不要删`);
      const question = JSON.stringify(report.held);
      if (byHand || question !== this.askedAbout) new DeletionModal(this, here, there).open();
      this.askedAbout = question;
      return;
    }
    if (report.errors.length > 0) {
      const { path, message } = report.errors[0]!;
      console.error("[antist-simple-sync]", report.errors);
      this.problem(`有 ${report.errors.length} 个文件没同步成功，其他的都好了。第一个是“${path}”：${reason(message)}`, true);
      return;
    }
    this.lastProblem = "";
    if (report.waiting.length > 0) {
      this.show(`还有 ${report.waiting.length} 篇要等一下，几秒后再同步`);
      if (byHand) new Notice(this.status);
      return;
    }
    this.show(`已同步 ${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`);
    if (byHand) new Notice("已同步");
  }

  /** The same problem is announced once, not every minute. It stays visible in the settings. */
  private problem(text: string, announce: boolean): void {
    this.show(text);
    if (announce && text !== this.lastProblem) new Notice(text, 10_000);
    this.lastProblem = text;
  }

  private show(text: string): void {
    this.status = text;
    this.bar?.setText(text.length > 24 ? "同步遇到问题" : text);
    this.bar?.setAttribute("aria-label", `${text}（点一下立即同步）`);
    this.onStatus();
  }

  private transport({ url, token }: { url: string; token: string }): Transport {
    return async (op, body) => {
      let timer = 0;
      try {
        const reply = await Promise.race([
          requestUrl({
            url: `${url}/v1/${op}`, method: "POST", body: body.buffer,
            contentType: "application/octet-stream", headers: { Authorization: `Bearer ${token}` }, throw: false,
          }),
          new Promise<never>((_, reject) => {
            const large = op === "get" ? 1 : body.length / MESSAGE_SIZE;
            timer = window.setTimeout(() => reject(new Error("timeout")), TIMEOUT + TIMEOUT_LARGE * large);
          }),
        ]);
        const now = Object.entries(reply.headers).find(([k]) => k.toLowerCase() === "x-now")?.[1];
        return { status: reply.status, body: new Uint8Array(reply.arrayBuffer), now: now === undefined ? null : Number(now) };
      } catch (e) {
        throw new Offline(e instanceof Error ? e.message : String(e));
      } finally {
        window.clearTimeout(timer);
      }
    };
  }
}

/** What the core reports about a single note, in plain words. */
const REASONS: [RegExp, string][] = [
  [/upper and lower case/, "有另一篇只差大小写的同名笔记，请给其中一篇改个名字。"],
  [/second version of this note/, "这篇笔记旁边多了一个临时文件，请打开看看，把需要的内容留下。"],
  [/half-written/, "这篇只写了一半，还补不完整，多半是这台设备的空间满了。完整的内容还在，腾出空间后会自动补好。"],
  [/content is missing in the cloud/, "云端缺了它的内容。另一台设备上再改动一下这篇，就会重新传上去。"],
  [/for a while/, "已经等了十分钟还没同步上。"],
  [/cannot be opened|damaged/, "云端的这一份打不开，这台设备上的没有动。"],
  [/larger than/, "文件超过 100 MB，太大了。"],
  [/edited right now/, "正在编辑，过一会儿再试。"],
];
const reason = (message: string) => REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? message;

export function explain(e: unknown): string {
  if (e instanceof Offline) return "现在连不上网，联网后会自动继续。";
  if (e instanceof MemoryLost) return "Obsidian 在后台待太久，同步停住了。请把 Obsidian 完全关掉再打开，笔记不受影响。";
  if (e instanceof KeyChanged) return "云端换过密码，和这台设备对不上，同步停着。笔记没有改动。请在设置里点“退出”，再用新密码连接。";
  if (e instanceof CloudError) {
    if (e.status === 401) return "连接码不对，或者已经换过了。";
    if (/SQLITE_FULL|disk is full|allowed storage/i.test(e.message)) return "云端的免费空间用完了，新的修改暂时传不上去。笔记都还在这台设备上。";
    if (e.status === 429 || /1027|free tier|exceeded/i.test(e.message)) return "今天的免费额度用完了，明天早上 9 点后会自动恢复。笔记都还在这台设备上。";
    return `云端出了点问题（${e.status}），稍后会自动再试。`;
  }
  console.error("[antist-simple-sync]", e);
  return `同步出错了：${reason(e instanceof Error ? e.message : String(e))}`;
}
