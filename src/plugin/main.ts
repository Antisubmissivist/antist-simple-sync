import { debounce, getLanguage, Notice, Platform, Plugin, requestUrl, setIcon } from "obsidian";
import { Cloud, CloudError, Offline, type Transport } from "../core/cloud.ts";
import { createSetup, fromBase64, KeyChanged, newId, openVault, toBase64, unlock, WrongPassword } from "../core/crypto.ts";
import { Engine, type Report } from "../core/engine.ts";
import { MemoryLost, openState, type State } from "../core/state.ts";
import { MESSAGE_SIZE, type Setup } from "../core/wire.ts";
import { type Claim, Cloudflare, NotMade, type Place, type Program } from "./cloudflare.ts";
import { isNote, Notes } from "./notes.ts";
import { Pace } from "./pace.ts";
import { ClaimModal, ConnectModal, DeletionModal, SettingTab, StartModal } from "./ui.ts";
import { wordsFor, type Words } from "./words.ts";

/** Obsidian starts anew when its language is changed, and this with it. */
export const t = wordsFor(getLanguage());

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
/** So long before Cloudflare deletes an unconfirmed cloud, the person is reminded. */
const REMIND = 20 * 60_000;

interface Connection extends Place { dataKey: string; setup: Setup }
/** Filled in by the build, so that what runs in the cloud is always the program from the same version. */
declare const PROGRAM: Program;
/** Asked while connecting. A "no" stops before anything is changed. */
export interface Questions {
  /** Only on the very first device, where the password is being chosen. */
  sameAgain(): Promise<boolean>;
  /** Only when both sides already have notes: they are about to become one collection. */
  join(cloud: number, here: number): Promise<boolean>;
}

export default class SimpleSync extends Plugin {
  engine: Engine | null = null;
  status = t.notConnected;
  onStatus: () => void = () => {};

  private state: (State & { close(): void }) | null = null;
  private notes!: Notes;
  private tab!: SettingTab;
  private bar: HTMLElement | null = null;
  private button: HTMLElement | null = null;
  private fine = true;
  private said: Notice | null = null;
  private lastProblem = "";
  private askedAbout = "";
  private asking: DeletionModal | null = null;
  private readonly soon = debounce(() => void this.syncIfAuto(), AFTER_EDIT, true);
  private readonly pace = new Pace(() => void this.sync(true));

  override onload(): void {
    this.notes = new Notes(this.app);
    this.tab = new SettingTab(this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: "sync", name: t.syncNow, callback: () => this.press() });
    this.button = this.addRibbonIcon("refresh-cw", t.syncNow, () => {
      this.spin();
      this.press();
    });
    // From the QR code that a connected device shows: obsidian://antist-simple-sync?code=...
    this.registerObsidianProtocolHandler("antist-simple-sync", ({ code }) => {
      if (this.connected) new Notice(t.alreadyConnected);
      else new ConnectModal(this, code ?? "").open();
    });
    if (Platform.isDesktop) {
      this.bar = this.addStatusBarItem();
      this.bar.addClass("mod-clickable");
      this.registerDomEvent(this.bar, "click", () => this.press());
    }
    this.show(this.status);
    // Before this moment Obsidian does not know all files yet, and missing ones would look deleted.
    this.app.workspace.onLayoutReady(() => void this.start());
  }

  override onunload(): void {
    this.pace.stop();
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

  /** All that another device needs in order to join, besides the password. Shown as a QR code. */
  get link(): string {
    const { url, token } = this.connection()!;
    return `obsidian://antist-simple-sync?code=${encodeURIComponent(toBase64(new TextEncoder().encode(JSON.stringify({ url, token }))))}`;
  }

  /** What is still to be confirmed at Cloudflare, or null. */
  get claim(): Claim | null {
    const claim = this.connection()?.claim;
    return claim?.url ? claim : null;
  }
  /** The person says that it is done. Until the time is over, that is only believed. */
  claimed(): void {
    this.keepClaim({ url: "", by: this.connection()!.claim!.by });
  }
  private keepClaim(claim: Claim | undefined): void {
    this.app.secretStorage.setSecret(SECRET, JSON.stringify({ ...this.connection()!, claim }));
    this.tab.update();
  }
  private get claimIsOver(): boolean {
    return (this.connection()?.claim?.by ?? Infinity) < Date.now();
  }
  private reminded = false;
  private remind(): void {
    const { claim } = this;
    if (claim === null || this.reminded || this.claimIsOver || claim.by - Date.now() > REMIND) return;
    this.reminded = true;
    new ClaimModal(this, claim).open();
  }

  private connection(): Connection | null {
    const text = this.app.secretStorage.getSecret(SECRET);
    return text ? (JSON.parse(text) as Connection) : null;
  }

  readonly cloudflare = new Cloudflare(async (method, url, body, key) => {
    const reply = await inTime(TIMEOUT, requestUrl({
      url, method, throw: false, ...(body && { contentType: body.type, body: body.data.buffer }),
      ...(key !== undefined && { headers: { Authorization: `Bearer ${key}` } }),
    }));
    return { status: reply.status, text: reply.text };
  });

  /**
   * Makes a cloud in an account of the person's own and connects to it. The person has accepted
   * Cloudflare's terms before, and has to confirm at Cloudflare afterwards: see `claim`.
   * Null when connected, otherwise what to tell the person.
   */
  async create(password: string): Promise<string | null> {
    if (this.notes.inICloud) return t.inICloud;
    if (password.length < 8) return t.passwordShort;
    let place: Place;
    try {
      place = await this.cloudflare.make(PROGRAM);
    } catch (e) {
      return e instanceof NotMade ? t.cloudNotMade(e.message) : explain(e);
    }
    // Nothing has to wait until the new address answers: the first sync that gets through also
    // takes the password setup along.
    await this.begin(place, await createSetup(password));
    window.open(place.claim!.url);
    return null;
  }

  /** With what the link of another device contains. Null when connected, otherwise what to tell the person. */
  async connect(code: string, password: string, ask: Questions): Promise<string | null> {
    let place: Place;
    try {
      const { url, token } = JSON.parse(new TextDecoder().decode(fromBase64(code.trim()))) as Place;
      if (!/^https?:\/\//.test(url) || !token) throw new Error();
      place = { url, token };
    } catch {
      return t.linkIncomplete;
    }
    return this.join(place, password, ask);
  }

  private async join(place: Place, password: string, ask: Questions): Promise<string | null> {
    if (this.notes.inICloud) return t.inICloud;
    try {
      const cloud = new Cloud(this.transport(place));
      const { header } = await cloud.call("hello", { marks: [] });
      let { setup } = header;
      if (setup === null) {
        if (password.length < 8) return t.passwordShort;
        if (!(await ask.sameAgain())) return t.passwordsDiffer;
        const mine = await createSetup(password);
        setup = (await cloud.call("setup", { setup: mine.setup })).header.setup;
      }
      const dataKey = await unlock(password, setup);
      const here = this.app.vault.getFiles().length;
      if (header.notes > 0 && here > 0 && !(await ask.join(header.notes, here))) return t.notJoined;
      await this.begin(place, { setup, dataKey });
      return null;
    } catch (e) {
      if (e instanceof WrongPassword) return t.passwordWrong;
      return explain(e);
    }
  }

  private async begin(place: Place, { setup, dataKey }: { setup: Setup; dataKey: Uint8Array }): Promise<void> {
    this.app.secretStorage.setSecret(SECRET, JSON.stringify({ ...place, dataKey: toBase64(dataKey), setup } satisfies Connection));
    this.app.saveLocalStorage("antist-simple-sync-connected", "yes");
    this.reminded = false;
    await this.starting; // one that began before there was a connection
    this.app.saveLocalStorage("antist-simple-sync-last", Date.now()); // from here on, silence would be noticed
    await this.start();
    this.tab.update();
  }

  async disconnect(): Promise<void> {
    this.onunload();
    this.app.secretStorage.setSecret(SECRET, "");
    this.app.saveLocalStorage("antist-simple-sync-connected", null);
    this.app.saveLocalStorage("antist-simple-sync-last", null);
    this.mark(true);
    this.show(t.notConnected);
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
        this.problem(t.passwordUnreadable, true);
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
      if (this.engine?.isRunning) return;
      this.soon();
      this.pace.reset();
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
    this.remind();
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
    new Notice(t.longAgo(days) + (this.auto ? t.longAgoWhy : t.longAgoOff), 0);
  }

  private async syncIfAuto(): Promise<void> {
    if (this.auto) await this.sync();
  }

  /** Everything that a person can press in order to sync ends here. */
  press(): void {
    if (!this.connected) new StartModal(this).open();
    // A phone has no status bar, so a press that has to wait is answered with how things stand.
    else if (!this.pace.press() && Platform.isMobile) this.say(this.status);
  }

  /** One more turn for every press. They add up: the faster the presses, the faster it spins. */
  private spin(): void {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    this.button?.querySelector("svg")?.animate(
      { transform: ["rotate(0deg)", "rotate(360deg)"] }, { duration: 900, easing: "ease-out", composite: "add" });
  }

  async sync(byHand = false): Promise<void> {
    const { engine } = this;
    if (engine === null) {
      if (this.connected) await this.start();
      return;
    }
    if (engine.isRunning) return;
    this.show(t.syncing);
    try {
      const report = await engine.sync();
      if (engine !== this.engine) return;
      this.app.saveLocalStorage("antist-simple-sync-last", Date.now()); // single files may have had a problem
      if (this.claimIsOver) this.keepClaim(undefined); // it still exists, so it was confirmed
      this.done(report, byHand);
    } catch (e) {
      if (engine !== this.engine) return;
      if (e instanceof MemoryLost && (await this.reloadOnce())) return;
      const unreachable = e instanceof Offline || (e instanceof CloudError && (e.status === 404 || e.status >= 500));
      if (unreachable && this.connection()?.claim !== undefined) {
        // A new address takes some minutes to work, and each minute it is tried again.
        if (!this.claimIsOver) return this.show(t.cloudWaking);
        // Cloudflare takes an unconfirmed cloud away together with its address, which looks like being offline.
        if (await this.cloudflare.online()) return this.problem(t.cloudGone, true);
      }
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
      this.mark(true);
      this.show(t.needsAnswer(here.length + there.length));
      const question = JSON.stringify(report.held);
      const isNew = question !== this.askedAbout;
      // Pressing the button again and again must not pile up the same window.
      if (isNew || (byHand && !this.asking?.containerEl.isConnected)) {
        this.asking?.close();
        this.asking = new DeletionModal(this, here, there);
        this.asking.open();
      }
      this.askedAbout = question;
      return;
    }
    if (report.errors.length > 0) {
      const { path, message } = report.errors[0]!;
      console.error("[antist-simple-sync]", report.errors);
      this.problem(t.someFailed(report.errors.length, path, reason(message)), true);
      return;
    }
    this.lastProblem = "";
    this.mark(true);
    if (report.waiting.length > 0) {
      this.show(t.waiting(report.waiting.length));
      if (byHand) this.say(this.status);
      return;
    }
    this.show(t.syncedAt(stamp(Date.now()).slice(-5)));
    if (byHand) this.say(t.synced);
  }

  /** In place of the message before, so that many presses do not pile up messages. */
  private say(text: string): void {
    this.said?.hide();
    this.said = new Notice(text);
  }

  /** The button in the side bar shows a struck-out sign as long as something is wrong. */
  private mark(fine: boolean): void {
    if (fine === this.fine || this.button === null) return;
    this.fine = fine;
    setIcon(this.button, fine ? "refresh-cw" : "refresh-cw-off");
  }

  /** The same problem is announced once, not every minute. It stays visible in the settings. */
  private problem(text: string, announce: boolean): void {
    this.mark(false);
    this.show(text);
    if (announce && text !== this.lastProblem) new Notice(text, 10_000);
    this.lastProblem = text;
  }

  private show(text: string): void {
    this.status = text;
    this.bar?.setText(fitsBar(text) ? text : t.trouble);
    for (const el of [this.bar, this.button]) el?.setAttribute("aria-label", t.clickToSync(text));
    this.onStatus();
  }

  private transport({ url, token }: { url: string; token: string }): Transport {
    return async (op, body) => {
      const large = op === "get" ? 1 : body.length / MESSAGE_SIZE;
      return inTime(TIMEOUT + TIMEOUT_LARGE * large, requestUrl({
        url: `${url}/v1/${op}`, method: "POST", body: body.buffer,
        contentType: "application/octet-stream", headers: { Authorization: `Bearer ${token}` }, throw: false,
      }).then((reply) => {
        const now = Object.entries(reply.headers).find(([k]) => k.toLowerCase() === "x-now")?.[1];
        return { status: reply.status, body: new Uint8Array(reply.arrayBuffer), now: now === undefined ? null : Number(now) };
      }));
    };
  }
}

/** What a request answers. Whatever goes wrong on the way, or takes longer than `ms`, counts as being offline. */
async function inTime<T>(ms: number, request: Promise<T>): Promise<T> {
  let timer = 0;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error("timeout")), ms);
    })]);
  } catch (e) {
    throw new Offline(e instanceof Error ? e.message : String(e));
  } finally {
    window.clearTimeout(timer);
  }
}

/** Room for 48 Latin letters; Chinese and Japanese ones are twice as wide. */
export const fitsBar = (text: string): boolean => text.replace(/[\u1100-\uffff]/g, "  ").length <= 48;

/** 2027-01-01 09:30 in every language. Swedish happens to write it like this. */
export const stamp = (at: number): string => new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });

/** What the core reports about a single note, in plain words. */
const REASONS: [RegExp, keyof Words["note"]][] = [
  [/upper and lower case/, "sameLetters"],
  [/second version of this note/, "leftover"],
  [/half-written/, "halfWritten"],
  [/content is missing in the cloud/, "missing"],
  [/for a while/, "waitedLong"],
  [/cannot be opened|damaged/, "damaged"],
  [/larger than/, "tooLarge"],
  [/edited right now/, "typing"],
];
function reason(message: string): string {
  const known = REASONS.find(([pattern]) => pattern.test(message));
  return known === undefined ? message : t.note[known[1]];
}

export function explain(e: unknown): string {
  if (e instanceof Offline) return t.offline;
  if (e instanceof MemoryLost) return t.memoryLost;
  if (e instanceof KeyChanged) return t.keyChanged;
  if (e instanceof CloudError) {
    if (e.status === 401) return t.keyWrong;
    if (e.status === 404) return t.cloudGone;
    if (/SQLITE_FULL|disk is full|allowed storage/i.test(e.message)) return t.cloudFull;
    // Cloudflare counts anew at midnight UTC.
    if (e.status === 429 || /1027|free tier|exceeded/i.test(e.message)) return t.quotaUsed(stamp(Math.ceil(Date.now() / DAY) * DAY));
    return t.cloudTrouble(e.status);
  }
  console.error("[antist-simple-sync]", e);
  return t.failed(reason(e instanceof Error ? e.message : String(e)));
}
