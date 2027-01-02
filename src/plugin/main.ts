import { debounce, getLanguage, ItemView, Notice, Platform, Plugin, requestUrl, type View } from "obsidian";
import { Cloud, CloudError, Offline, type Transport } from "../core/cloud.ts";
import { createSetup, fromBase64, KeyChanged, newId, openVault, toBase64, unlock, WrongPassword } from "../core/crypto.ts";
import { Engine, MovedAway, type Report } from "../core/engine.ts";
import { MemoryLost, openState, type State } from "../core/state.ts";
import { Damaged, putInto, Restless, type Signpost } from "../core/unite.ts";
import { MESSAGE_SIZE, type Requests, type Setup } from "../core/wire.ts";
import { addPictures, SideButton, type State as Look, TabButton } from "./button.ts";
import { type Account, Cloudflare, type Kept, type Place, type Program, Refused, type Session, type SigningIn } from "./cloudflare.ts";
import { docsFor } from "./docs.ts";
import { limitOf, Limits, nextDay, type Told } from "./limits.ts";
import { isNote, Notes } from "./notes.ts";
import { Pace } from "./pace.ts";
import { ConnectModal, DeletionModal, SettingTab, StartModal, VaultsModal, WaitModal } from "./ui.ts";
import { type Counted, wordsFor, type Words } from "./words.ts";

/** Obsidian starts anew when its language is changed, and this with it. */
export const t = wordsFor(getLanguage());
export const docs = docsFor(getLanguage());

/** What pulling a note down on a phone does: a setting of Obsidian's, and its value as long as nobody chose another. */
const PULL = "mobilePullAction";
const PULL_DEFAULT = "command-palette:open";
const SECRET = "antist-simple-sync";
/** The sign-in under way. */
const LOGIN = "antist-simple-sync-login";
const EVERY = 60_000;
const DAY = 24 * 3600_000;
/** The longest pause between two automatic syncs, in minutes: a day. */
const LONGEST = 24 * 60;
/** So long after the last press, in milliseconds, nobody is playing with the button any more. */
const RESTED = 1200;
/** So many times a note that has to wait is tried again after a few seconds, then once a minute. */
const QUICK_RETRIES = 3;
/** After so many tries it only gets its turn together with everything else, however long the pause is. */
const RETRIES = 10;
/** Minutes, counted only while the app is awake, after which a sync without any progress is given up. */
const STUCK = 6;
const AFTER_EDIT = 5_000;
/** A dead connection usually fails at once; this is for the rare case that nothing ever comes back. */
const TIMEOUT = 60_000;
/** On top of that, for every message as large as they get: enough for a very slow phone connection. */
const TIMEOUT_LARGE = 240_000;
/** So long a new address may take until it works. Usually it is a few minutes. */
const WAKING = 60 * 60_000;
/** So many seconds a vault may take until it answers to a new key. Usually it does at once. */
export const NEW_KEY = 20;
/** For so long, in milliseconds, one of Cloudflare's servers may still refuse a new key that another one has accepted. */
const SETTLING = 90_000;

interface Connection extends Place {
  dataKey: string;
  setup: Setup;
  /**
   * Of a new cloud: until `by` it may not answer yet. Up to 1.5.0 this was the time by which the person had to
   * confirm it at the page `url`, or else Cloudflare took it away.
   */
  claim?: { url?: string; by: number };
}
/** Left in a vault whose notes were put into another one, so that its devices find the way. */
interface Way { url: string; token: string; dataKey: string; setup: Setup; name: string }
/** A vault that was looked into. `setup` is null if nothing was ever stored in it. */
export interface Opened { kept: Kept; place: Place; setup: Setup | null; notes: number; moved: string | null }
type Unlocked = Opened & { key: Uint8Array };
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
  private ribbon: SideButton | null = null;
  private readonly inTabs = new WeakMap<View, TabButton>();
  /** Seen on the buttons with the next `show`. */
  private look: Look = "off";
  private turned = false;
  private said: Notice | null = null;
  /** Runs until a press on a phone is answered. */
  private saying = 0;
  /** The answer comes at the end of the sync that is under way. */
  private owed = false;
  private lastProblem = "";
  private askedAbout = "";
  private asking: DeletionModal | null = null;
  private readonly soon = debounce(() => void this.syncIfAuto(), AFTER_EDIT, true);
  readonly pace = new Pace(() => void this.sync(true));
  private readonly limits = new Limits(
    () => this.app.loadLocalStorage("antist-simple-sync-limit") as Told | null,
    (told) => this.app.saveLocalStorage("antist-simple-sync-limit", told));

  override onload(): void {
    this.notes = new Notes(this.app);
    this.tab = new SettingTab(this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: "sync", name: t.syncNow, icon: "refresh-cw", callback: () => this.press() });
    this.ribbon = new SideButton(this.addRibbonIcon("refresh-cw", t.syncNow, () => this.press()));
    // From the QR code that a connected device shows: obsidian://antist-simple-sync?code=...
    this.registerObsidianProtocolHandler("antist-simple-sync", ({ code }) => {
      const now = this.connection();
      const place = placeIn(code ?? "");
      if (now !== null && now.url === place?.url && now.token === place.token) new Notice(t.alreadyConnected);
      else new ConnectModal(this, code ?? "").open();
    });
    // From the page to which Cloudflare returns after signing in.
    this.registerObsidianProtocolHandler("antist-simple-sync-login", ({ code, state, error }) => void this.signedIn({ code, state, error }));
    if (Platform.isDesktop) {
      this.bar = this.addStatusBarItem();
      this.bar.addClass("mod-clickable");
      this.registerDomEvent(this.bar, "click", () => this.press());
    }
    if (Platform.isMobile) {
      // Phones have no status bar and do not show the side bar's buttons.
      addPictures();
      const add = () => this.addToTabs();
      this.registerEvent(this.app.workspace.on("layout-change", add));
      this.registerEvent(this.app.workspace.on("active-leaf-change", add));
      this.app.workspace.onLayoutReady(add);
      this.register(() => this.tabButtons().forEach((b) => b.remove()));
    }
    this.show(this.status);
    // Before this moment Obsidian does not know all files yet, and missing ones would look deleted.
    this.app.workspace.onLayoutReady(() => void this.start());
  }

  override onunload(): void {
    this.pull(false);
    this.hush();
    this.owed = false;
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

  /** Minutes from one automatic sync to the next, on this device. */
  get every(): number {
    const n = this.app.loadLocalStorage("antist-simple-sync-every") as unknown;
    return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= LONGEST ? n : 1;
  }
  /** False, and nothing changes, unless it is a whole number of minutes up to a day. */
  setEvery(text: string): boolean {
    const typed = text.normalize("NFKC").trim(); // also the wide digits of Chinese and Japanese keyboards
    const n = /^\d{1,4}$/.test(typed) ? Number(typed) : 0;
    if (n < 1 || n > LONGEST) return false;
    this.app.saveLocalStorage("antist-simple-sync-every", n);
    return true;
  }

  /** What was done on this device so far. Shown in the settings, and never sent anywhere. */
  get count(): Count {
    return (this.app.loadLocalStorage("antist-simple-sync-count") as Count | null) ?? { since: Date.now(), syncs: 0, idle: 0, sent: 0, received: 0, merged: 0 };
  }
  private counted({ sent, received, merged, waiting, errors }: Report): void {
    const { count } = this;
    const isIdle = sent + received + merged + waiting.length + errors.length === 0;
    this.app.saveLocalStorage("antist-simple-sync-count", {
      since: count.since, syncs: count.syncs + 1, idle: count.idle + (isIdle ? 1 : 0),
      sent: count.sent + sent, received: count.received + received, merged: count.merged + merged,
    } satisfies Count);
  }

  /** All that another device needs in order to join, besides the password. Shown as a QR code. */
  get link(): string {
    const { url, token } = this.connection()!;
    return `obsidian://antist-simple-sync?code=${encodeURIComponent(toBase64(new TextEncoder().encode(JSON.stringify({ url, token }))))}`;
  }

  private keepClaim(claim: Connection["claim"]): void {
    this.app.secretStorage.setSecret(SECRET, JSON.stringify({ ...this.connection()!, claim }));
  }
  private get claimIsOver(): boolean {
    return (this.connection()?.claim?.by ?? Infinity) < Date.now();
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

  // ------------------------------------------------------------ signing in

  private waiting: WaitModal | null = null;

  /** Opens Cloudflare's page. It goes on in `signedIn`, maybe after the app was closed meanwhile. */
  async signIn(): Promise<void> {
    const login = await this.cloudflare.begin();
    this.app.secretStorage.setSecret(LOGIN, JSON.stringify(login));
    this.waiting?.close();
    this.waiting = new WaitModal(this, login.url);
    this.waiting.open();
    window.open(login.url);
  }

  private async signedIn({ code, state, error }: { code?: string; state?: string; error?: string }): Promise<void> {
    const text = this.app.secretStorage.getSecret(LOGIN);
    const login = text ? (JSON.parse(text) as SigningIn) : null;
    // Only the answer to the question that was asked here, and only once.
    if (login === null || state !== login.state) return void new Notice(t.signInOld);
    this.app.secretStorage.setSecret(LOGIN, "");
    this.waiting?.close();
    this.waiting = null;
    if (error !== undefined || code === undefined) return void new Notice(error === "access_denied" ? t.signInDeclined : t.cloudRefused(error ?? "?"));
    if (login.until < Date.now()) return void new Notice(t.signInOld);
    try {
      new VaultsModal(this, await this.cloudflare.finish(login, code)).open();
    } catch (e) {
      new Notice(explain(e));
    }
  }

  /** Whether this device syncs with that vault. */
  isHere({ url }: Kept): boolean {
    return this.connection()?.url === url;
  }

  /** Makes a new vault out of the notes on this device. Null when connected, otherwise what to tell the person. */
  async create(session: Session, account: Account, name: string, password: string): Promise<string | null> {
    if (this.notes.inICloud) return t.inICloud;
    if (password.length < 8) return t.passwordShort;
    let place: Place;
    try {
      place = await session.add(account, name, PROGRAM);
    } catch (e) {
      return explain(e);
    }
    if (this.connected) await this.disconnect();
    // Nothing has to wait until the new address answers: the first sync that gets through also
    // takes the password setup along.
    await this.begin(place, await createSetup(password), { by: Date.now() + WAKING });
    return null;
  }

  /** A key for that vault, with the name of this one in case it has none. */
  key(session: Session, kept: Kept): Promise<Place> {
    return this.enter(session, kept, this.app.vault.getName());
  }
  private async enter(session: Session, kept: Kept, name: string | null): Promise<Place> {
    const place = await session.enter(kept, PROGRAM, name);
    if (!this.newKeys.has(place.token)) this.newKeys.set(place.token, Date.now());
    return place;
  }

  // ------------------------------------------------------------ one vault out of several

  /** With a key of its own, because that of another device cannot be read. */
  async peek(session: Session, kept: Kept): Promise<Opened> {
    const place = await this.enter(session, kept, null);
    const { setup, notes, moved } = await this.hello(new Cloud(this.transport(place)), NEW_KEY);
    return { kept, place, setup, notes, moved: moved ?? null };
  }

  /** The key to what is in there. Null if the password is not the right one. */
  async unlocked({ kept, setup }: Opened, password: string): Promise<Uint8Array | null> {
    const own = this.connection();
    if (own !== null && this.isHere(kept) && own.setup.wrappedKey === setup!.wrappedKey) return fromBase64(own.dataKey);
    return unlock(password, setup!).catch((e: unknown) => {
      if (e instanceof WrongPassword) return null;
      throw e;
    });
  }

  /**
   * Puts the notes of all these vaults into the first one, from cloud to cloud. Nothing is deleted. The others
   * are left with a signpost, and their devices, maybe this one too, go over with their next sync. Null when
   * all is done, otherwise what to tell the person; then it can simply be started again.
   */
  async merge(session: Session, all: Unlocked[], say: (text: string) => void): Promise<string | null> {
    if (this.notes.inICloud) return t.inICloud;
    let current = "";
    try {
      const ways = new Map<string, string>();
      for (const { kept, key, moved } of all) {
        const way = moved === null ? null : await openVault(key).then((vault) => vault.openJson<Signpost>("moved", moved)).then((post) => post.to as Way, () => null);
        if (way !== null && way.url !== kept.url && all.some((o) => o.kept.url === way.url)) ways.set(kept.url, way.url);
      }
      const open: Unlocked[] = [];
      for (const one of all) {
        // Should they lead round in a circle, the first one of it is where it ends from now on.
        if (isRound(one.kept.url, ways)) ways.delete(one.kept.url);
        const into = ways.get(one.kept.url);
        if (into === undefined) open.push(one);
        // Done before, only that the list was not told any more: its devices are on their way already.
        else await session.label(one.kept, { into }, PROGRAM);
      }
      const [target, ...others] = open as [Unlocked, ...Unlocked[]];
      const name = target.kept.name ?? this.app.vault.getName();
      const into = { cloud: new Cloud(this.transport(target.place)), vault: await openVault(target.key) };
      const way: Way = { ...target.place, dataKey: toBase64(target.key), setup: target.setup!, name };
      // What it led to must be gone, or it would not be offered here.
      if (target.moved !== null) await into.cloud.call("move", { to: null, seq: null });
      for (const other of others) {
        current = other.kept.name ?? t.unnamed(other.kept.script);
        const from = { cloud: new Cloud(this.transport(other.place)), vault: await openVault(other.key) };
        await putInto(into, from, this.device, way, Date.now, (done, of) => say(t.mergeStep(current, done, of)));
        await session.label(other.kept, { into: target.kept.url }, PROGRAM);
      }
      if (target.kept.name === null || target.kept.into !== null) await session.label(target.kept, { name, into: null }, PROGRAM);
      say(t.mergeSending);
      if (!this.connected) await this.begin(target.place, { setup: target.setup!, dataKey: target.key });
      await this.sync();
      return null;
    } catch (e) {
      if (e instanceof Damaged) return t.mergeTrouble(current, `${e.path}: ${reason(e.message)}`);
      if (e instanceof Offline) return t.mergeOffline;
      return e instanceof Restless ? t.mergeTrouble(current, t.mergeBusy) : explain(e);
    }
  }

  /** The vault of this device was put into another one, by this or another device: go there, with all notes. */
  private async follow(engine: Engine, { url, token, dataKey, setup, name }: Way): Promise<void> {
    if (this.isAsking) return; // the button was pressed again meanwhile
    this.isAsking = true;
    if (!this.newKeys.has(token)) this.newKeys.set(token, Date.now()); // another device may have made it just now
    let vaultId: string | null = null;
    try {
      ({ vaultId } = await this.hello(new Cloud(this.transport({ url, token })), NEW_KEY));
    } catch (e) {
      if (!(e instanceof CloudError) || (e.status !== 404 && e.status !== 401)) throw e;
    } finally {
      this.isAsking = false;
    }
    if (engine !== this.engine) return;
    if (vaultId === null) {
      // That one was deleted since. This one still has its notes, so this device goes on here.
      engine.stays = true;
      new Notice(t.stays, 0);
      return this.sync();
    }
    await engine.bequeath(vaultId);
    await this.disconnect();
    await this.begin({ url, token }, { setup, dataKey: fromBase64(dataKey) });
    new Notice(t.followed(name), 0);
    if (!this.auto) await this.sync(); // otherwise it has begun already
  }
  private isAsking = false;

  async remove(session: Session, kept: Kept): Promise<void> {
    await session.remove(kept);
    if (this.isHere(kept)) await this.disconnect();
  }

  // ------------------------------------------------------------ joining

  /**
   * With the link of another device. A device that is connected already moves over to that cloud, but only
   * once the password fits. Null when connected, otherwise what to tell the person.
   */
  async connect(link: string, password: string, ask: Questions): Promise<string | null> {
    const place = placeIn(link);
    return place === null ? t.linkIncomplete : this.join(async () => place, password, ask);
  }

  /** With the key from `open`, which may be a new one: see `key`. */
  async join(open: () => Promise<Place>, password: string, ask: Questions, patience = 0): Promise<string | null> {
    if (this.notes.inICloud) return t.inICloud;
    try {
      const place = await open();
      const cloud = new Cloud(this.transport(place));
      const header = await this.hello(cloud, patience);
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
      if (this.connected) await this.disconnect();
      await this.begin(place, { setup, dataKey });
      return null;
    } catch (e) {
      if (e instanceof WrongPassword) return t.passwordWrong;
      return explain(e);
    }
  }

  /** For `patience` seconds, being refused may only mean that the key is too new. */
  private async hello(cloud: Cloud, patience: number): Promise<Requests["hello"][1]> {
    for (let left = patience; ; left--) {
      try {
        return (await cloud.call("hello", { marks: [] })).header;
      } catch (e) {
        if (!(e instanceof CloudError) || left <= 0) throw e;
        await new Promise((go) => window.setTimeout(go, 1000));
      }
    }
  }

  private async begin(place: Place, { setup, dataKey }: { setup: Setup; dataKey: Uint8Array }, claim?: Connection["claim"]): Promise<void> {
    this.app.secretStorage.setSecret(SECRET, JSON.stringify({ ...place, dataKey: toBase64(dataKey), setup, claim } satisfies Connection));
    this.app.saveLocalStorage("antist-simple-sync-connected", "yes");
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
    this.app.saveLocalStorage("antist-simple-sync-limit", null);
    this.app.saveLocalStorage("antist-simple-sync-count", null);
    this.look = "off";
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
    const { device } = this;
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
    this.pull(true);
    // If this fails, for example because a file is locked, every sync tries it again first.
    await engine.recover().catch((e) => console.error("[antist-simple-sync]", e));
    if (engine === this.engine) await this.syncIfAuto();
  }

  /** A name that is kept per device, never inside the notes folder, which another tool may copy. */
  private get device(): string {
    let device = this.app.loadLocalStorage("antist-simple-sync-device") as string | null;
    if (device === null) this.app.saveLocalStorage("antist-simple-sync-device", (device = newId()));
    return device;
  }

  private watching = false;
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    const { vault, workspace } = this.app;
    const changed = () => {
      if (this.engine?.isRunning) return;
      this.edited();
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
      this.edited();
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
  private isLate = false;
  private lastActivity = -1;
  private retries = 0;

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
    else if (this.isDue) await this.syncIfAuto();
  }

  /** The next pause starts here. Zero if something has to be tried again sooner. */
  private syncedAt = 0;
  /**
   * For the minute's turn. Opening Obsidian, coming back, leaving, being online again and pressing the
   * button sync at once, whatever pause was chosen. What failed or has to wait is tried every minute.
   */
  private get isDue(): boolean {
    const passed = Date.now() - this.syncedAt;
    return this.every === 1 || passed < 0 || passed > (this.every - 0.5) * EVERY;
  }
  /** With a longer pause, changes are collected until it is over. */
  private edited(): void {
    if (this.every === 1) this.soon();
  }

  /** A device that has not synced for days must say so, even if every single attempt was just offline. */
  private warnIfLongAgo(): void {
    const last = this.app.loadLocalStorage("antist-simple-sync-last") as number | null;
    const warned = (this.app.loadLocalStorage("antist-simple-sync-warned") as number | null) ?? 0;
    if (last === null || !this.connected || Date.now() - last < DAY + (this.every - 1) * EVERY || Date.now() - warned < DAY) return;
    this.app.saveLocalStorage("antist-simple-sync-warned", Date.now());
    const days = Math.floor((Date.now() - last) / DAY);
    new Notice(t.longAgo(days) + (this.auto ? t.longAgoWhy : t.longAgoOff), 0);
  }

  private async syncIfAuto(): Promise<void> {
    if (this.auto) await this.sync();
  }

  /** Everything that a person can press in order to sync ends here. */
  press(): void {
    if (!this.connected) return new StartModal(this).open();
    for (const b of [this.ribbon, ...this.tabButtons()]) b?.spin();
    this.pace.press();
    if (!Platform.isMobile) return;
    // Every press is answered with how things stand, as there is no status bar. But messages lie over
    // the button, so the answer waits until nobody presses it any more.
    window.clearTimeout(this.saying);
    this.saying = window.setTimeout(() => {
      this.saying = 0;
      if (this.engine?.isRunning === true) this.owed = true;
      else this.say();
    }, RESTED);
  }

  /** Whether pulling a note down syncs. */
  get pulls(): boolean {
    return Platform.isMobile && this.config.getConfig?.(PULL) === this.command;
  }
  /**
   * On phones pulling a note down opens the list of commands, unless another command was chosen in
   * Obsidian's settings. It is changed to syncing only once, so whoever changes it back is left alone.
   */
  private pull(on: boolean): void {
    if (on && Platform.isMobile && this.config.getConfig?.(PULL) === PULL_DEFAULT && this.app.loadLocalStorage("antist-simple-sync-pull") === null) {
      this.config.setConfig?.(PULL, this.command);
      this.app.saveLocalStorage("antist-simple-sync-pull", "yes");
    } else if (!on && this.pulls) {
      this.config.setConfig?.(PULL, PULL_DEFAULT);
      this.app.saveLocalStorage("antist-simple-sync-pull", null);
    }
  }
  private get command(): string {
    return `${this.manifest.id}:sync`;
  }
  /** Not among the things that Obsidian promises to plugins, so it may be missing one day. */
  private get config(): { getConfig?(key: string): unknown; setConfig?(key: string, value: string): void } {
    return this.app.vault as object;
  }

  /** At the top of every tab, next to Obsidian's own buttons. */
  private addToTabs(): void {
    this.app.workspace.iterateRootLeaves(({ view }) => {
      if (!(view instanceof ItemView) || this.inTabs.has(view)) return;
      const button = new TabButton(view.addAction("refresh-cw", t.syncNow, () => this.press()));
      this.inTabs.set(view, button);
      button.show(this.look, t.clickToSync(this.status));
      button.syncing(this.engine?.isRunning === true);
    });
  }
  private tabButtons(): TabButton[] {
    const found: TabButton[] = [];
    this.app.workspace.iterateRootLeaves(({ view }) => {
      const button = this.inTabs.get(view);
      if (button) found.push(button);
    });
    return found;
  }

  async sync(byHand = false): Promise<void> {
    const { engine } = this;
    if (engine === null) {
      if (this.connected) await this.start();
      return;
    }
    if (engine.isRunning) return;
    this.show(t.syncing);
    for (const b of this.tabButtons()) b.syncing(true);
    try {
      const report = await engine.sync();
      if (engine !== this.engine) return;
      this.app.saveLocalStorage("antist-simple-sync-last", Date.now()); // single files may have had a problem
      const claim = this.connection()?.claim;
      if (claim && (claim.url === undefined || this.claimIsOver)) this.keepClaim(undefined); // it works, and it is there to stay
      this.limits.well(Date.now());
      this.counted(report);
      this.done(report, byHand);
    } catch (e) {
      if (engine !== this.engine) return;
      this.syncedAt = 0;
      if (e instanceof MemoryLost && (await this.reloadOnce())) return;
      if (e instanceof MovedAway) {
        const problem = await this.follow(engine, e.to as Way).then(() => null, (error: unknown) => error);
        return problem === null || engine !== this.engine ? undefined : this.problem(explain(problem), byHand);
      }
      // Given up at this very moment: the next sync reads where to go.
      if (e instanceof CloudError && e.status === 409 && !this.isLate) {
        this.isLate = true;
        return await this.sync(byHand).finally(() => (this.isLate = false));
      }
      const isOld = this.connection()?.claim === undefined;
      const hit = isOld || limitOf(e) !== "maybe" ? this.limits.hit(e, Date.now()) : null;
      if (hit !== null) return this.limited(limitText(hit), hit.isNew, byHand);
      const unreachable = e instanceof Offline || (e instanceof CloudError && (e.status === 404 || e.status >= 500));
      if (unreachable && !isOld) {
        // A new address takes some minutes to work, and each minute it is tried again.
        if (!this.claimIsOver) return this.show(t.cloudWaking);
        // One that was never confirmed is taken away together with its address, which looks like being offline.
        if (await this.cloudflare.online()) return this.problem(t.cloudGone, true);
      }
      this.problem(explain(e), byHand || !(e instanceof Offline));
    } finally {
      for (const b of this.tabButtons()) b.syncing(false);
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
    this.retries = report.waiting.length === 0 && !report.unfinished ? 0 : this.retries + 1;
    this.syncedAt = this.retries === 0 || this.retries > RETRIES ? Date.now() : 0;
    if (this.retries > 0 && this.retries <= QUICK_RETRIES) this.soon();
    const { here, there } = report.held;
    if (here.length + there.length > 0) {
      this.lastProblem = "";
      this.look = "off";
      this.show(t.needsAnswer(here.length + there.length));
      this.hush(); // the window says it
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
    this.look = "off";
    if (report.waiting.length > 0) {
      this.show(t.waiting(report.waiting.length));
      this.finished(byHand);
      return;
    }
    this.look = "ok";
    this.show(t.syncedAt(stamp(Date.now()).slice(-5)));
    // On a phone Obsidian draws each picture when it is needed for the first time, and until then the button
    // is empty. So the arrows turn once by themselves before anybody plays with them.
    if (!this.turned) for (const b of this.tabButtons()) b.spin();
    this.turned = true;
    this.finished(byHand);
  }

  private finished(byHand: boolean): void {
    if (this.owed || (byHand && !Platform.isMobile)) this.say();
  }

  /** In place of the message before, so that many presses do not pile up messages. */
  private say(): void {
    this.hush();
    this.owed = false;
    this.said?.hide();
    this.said = new Notice(this.status, this.look === "bad" ? 10_000 : 4_000);
  }

  private hush(): void {
    window.clearTimeout(this.saying);
    this.saying = 0;
  }

  /** The same problem is announced once, not every minute. It stays visible in the settings. */
  private problem(text: string, announce: boolean): void {
    this.look = "bad";
    this.show(text);
    if (this.owed || (announce && text !== this.lastProblem && this.saying === 0)) this.say();
    this.lastProblem = text;
  }

  /** The free quota is used up. Trying more often than usual would not help. */
  private limited(text: string, isNew: boolean, byHand: boolean): void {
    this.syncedAt = Date.now();
    if (isNew) {
      this.hush();
      this.owed = false;
      new Notice(text, 0); // stays until it is clicked
      tellOutside(text);
    }
    this.problem(text, byHand && !isNew);
  }

  private show(text: string): void {
    this.status = text;
    this.bar?.setText(fitsBar(text) ? text : t.trouble);
    const label = t.clickToSync(text);
    this.bar?.setAttribute("aria-label", label);
    for (const b of [this.ribbon, ...this.tabButtons()]) b?.show(this.look, label);
    this.onStatus();
  }

  /** Keys that were made, or heard of, a moment ago. */
  private readonly newKeys = new Map<string, number>();
  private isNew({ token }: Place): boolean {
    return Math.abs(Date.now() - (this.newKeys.get(token) ?? -Infinity)) < SETTLING; // the clock may be put back
  }

  private transport(place: Place): Transport {
    const ask = this.ask(place);
    return async (op, body) => {
      for (;;) {
        const reply = await ask(op, body);
        // Or the program that came with the key has not arrived everywhere, and an older one does not know what is asked.
        const isEarly = reply.status === 401 || (reply.status === 500 && /^unknown operation/.test(new TextDecoder().decode(reply.body)));
        if (!isEarly || !this.isNew(place)) return reply;
        await new Promise((go) => window.setTimeout(go, 1000));
      }
    };
  }

  private ask({ url, token }: Place): Transport {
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

/** Whether the way from one vault to the next leads back to where it began. */
export function isRound(url: string, ways: ReadonlyMap<string, string>): boolean {
  let at = ways.get(url);
  for (let i = 0; at !== undefined && at !== url && i <= ways.size; i++) at = ways.get(at);
  return at === url;
}

/** What a link says, whether all of it was pasted or only what comes after `code=`. Null if it is incomplete. */
function placeIn(link: string): Place | null {
  try {
    const code = /[?&]code=([^&\s]+)/.exec(link)?.[1];
    const { url, token } = JSON.parse(new TextDecoder().decode(fromBase64(code === undefined ? link.trim() : decodeURIComponent(code)))) as Place;
    return /^https?:\/\//.test(url) && token ? { url, token } : null;
  } catch {
    return null;
  }
}

/** Since when, in milliseconds. */
export interface Count extends Counted { since: number }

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

function limitText({ limit, until }: Told): string {
  if (limit === "space") return t.cloudFull;
  return limit === "day" ? t.quotaUsed(stamp(until)) : t.quotaMaybe(stamp(until));
}

/** As a message of the system, if Obsidian is not in front. Phones do not offer this to plugins. */
function tellOutside(text: string): void {
  if (activeDocument.hasFocus() || typeof Notification !== "function" || Notification.permission !== "granted") return;
  try {
    new Notification("Antist Simple Sync", { body: text });
  } catch (e) {
    console.warn("[antist-simple-sync]", e); // the message inside Obsidian is there in any case
  }
}

export function explain(e: unknown): string {
  if (e instanceof Offline) return t.offline;
  if (e instanceof MemoryLost) return t.memoryLost;
  if (e instanceof KeyChanged) return t.keyChanged;
  if (e instanceof Refused) return e.isSignedOut ? t.signInOld : t.cloudRefused(e.message);
  if (e instanceof CloudError) {
    if (e.status === 401) return t.keyWrong;
    if (e.status === 404) return t.cloudGone;
    const limit = limitOf(e);
    return limit === null || limit === "maybe" ? t.cloudTrouble(e.status) : limitText({ limit, until: nextDay(Date.now()) });
  }
  console.error("[antist-simple-sync]", e);
  return t.failed(reason(e instanceof Error ? e.message : String(e)));
}
