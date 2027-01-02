import { type App, Component, MarkdownRenderer, Modal, Notice, PluginSettingTab, Setting, type SettingDefinitionRender } from "obsidian";
import qrcode from "qrcode-generator";
import type { Held, OldVersion } from "../core/engine.ts";
import { isText } from "../core/resolve.ts";
import type { Account, Found, Kept, Place, Session } from "./cloudflare.ts";
import { type Page, REPOSITORY } from "./docs.ts";
import type SimpleSync from "./main.ts";
import { docs, explain, isRound, NEW_KEY, type Opened, type Questions, stamp, t } from "./main.ts";

/** One row of the settings. Obsidian's settings search finds it by name, description and aliases. */
interface Row extends SettingDefinitionRender { render: (row: Setting) => void | (() => void) }

export class SettingTab extends PluginSettingTab {
  private readonly plugin: SimpleSync;

  constructor(plugin: SimpleSync) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  /** Asked again on `update()`, which the plugin calls when it was connected or disconnected. */
  override getSettingDefinitions(): Row[] {
    return this.plugin.connected ? connectedRows(this.plugin) : [...startRows(this.plugin, () => {}), ...aboutRows(this.plugin)];
  }
}

function connectedRows(plugin: SimpleSync): Row[] {
  let showEvery = () => {};
  return [{
    name: t.sync, aliases: t.syncAliases,
    render: (row) => {
      const show = () => {
        row.setDesc(plugin.status);
      };
      show();
      plugin.onStatus = show;
      row.addButton((b) => b.setButtonText(t.syncNow).setCta().onClick(() => plugin.press()));
      return () => {
        if (plugin.onStatus === show) plugin.onStatus = () => {};
      };
    },
  }, {
    name: t.auto, desc: t.autoDesc + (plugin.pulls ? t.pullDesc : ""), aliases: t.autoAliases,
    render: (row) => {
      row.addToggle((toggle) => toggle.setValue(plugin.auto).onChange((v) => {
        plugin.auto = v;
        showEvery();
      }));
    },
  }, {
    name: t.every, desc: everyDesc(plugin), aliases: t.everyAliases,
    render: (row) => {
      row.addText((input) => {
        const { inputEl } = input.setValue(String(plugin.every));
        inputEl.inputMode = "numeric";
        showEvery = () => {
          row.setDesc(everyDesc(plugin));
          row.descEl.removeClass("mod-warning");
        };
        input.onChange((typed) => {
          const isGood = plugin.setEvery(typed);
          showEvery();
          if (isGood) return;
          row.setDesc(t.everyWrong(plugin.every));
          row.descEl.addClass("mod-warning");
        });
        // Whatever was typed, in the end the field shows what really holds.
        inputEl.addEventListener("blur", () => {
          input.setValue(String(plugin.every));
          showEvery();
        });
      });
    },
  }, {
    name: t.history, desc: t.historyDesc, aliases: t.historyAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.open).onClick(() => new HistoryModal(plugin).open()));
    },
  }, {
    name: t.invite, desc: t.inviteDesc, aliases: t.inviteAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.showQr).onClick(() => new InviteModal(plugin).open()));
      row.addButton((b) => b.setButtonText(t.copyLink).onClick(() => copyLink(plugin)));
    },
  }, {
    name: t.vaults, desc: t.vaultsDesc, aliases: t.vaultsAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.manage).onClick(() => plugin.signIn()));
    },
  }, {
    name: t.password, desc: t.passwordSet, aliases: t.passwordSetAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.leave).onClick(() => plugin.disconnect()));
    },
  }, ...aboutRows(plugin)];
}

function aboutRows(plugin: SimpleSync): Row[] {
  return [{
    name: docs.how.title, desc: t.howDesc, aliases: t.howAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.open).onClick(() => new HowModal(plugin).open()));
    },
  }, {
    name: docs.terms.title, desc: t.rulesDesc, aliases: t.rulesAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.open).onClick(() => new PageModal(plugin.app, docs.terms).open()));
    },
  }, {
    name: t.source, desc: REPOSITORY, aliases: t.sourceAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.open).onClick(() => window.open(REPOSITORY)));
    },
  }];
}

const everyDesc = ({ auto, every }: SimpleSync) => (auto ? t.everyDesc(every) : t.everyOff);

/** As long as nothing is connected: sign in and choose a vault, or use the link of another device. */
function startRows(plugin: SimpleSync, chosen: () => void): Row[] {
  return [{
    name: t.signIn, desc: t.signInDesc, aliases: t.connectAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.signIn).setCta().onClick(() => {
        chosen();
        void plugin.signIn();
      }));
    },
  }, {
    name: t.another, desc: t.anotherDesc, aliases: t.inviteAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.join).onClick(() => {
        chosen();
        new ConnectModal(plugin, "").open();
      }));
    },
  }];
}

/** Opened by the buttons for syncing while nothing is connected. */
export class StartModal extends Modal {
  constructor(plugin: SimpleSync) {
    super(plugin.app);
    this.setTitle(t.connectDevice);
    for (const { name, desc, render } of startRows(plugin, () => this.close())) render(new Setting(this.contentEl).setName(name).setDesc(desc ?? ""));
  }
}

/** One of the longer texts. */
class PageModal extends Modal {
  protected readonly parts = new Component();
  private readonly page: Page;

  constructor(app: App, page: Page) {
    super(app);
    this.page = page;
    this.setTitle(page.title);
  }
  override onOpen(): void {
    this.parts.load();
    void MarkdownRenderer.render(this.app, this.page.text, this.contentEl.createDiv({ cls: "markdown-rendered" }), "", this.parts);
  }
  override onClose(): void {
    this.parts.unload();
  }
}

/** What happens behind the button, with the button itself to try it out. */
class HowModal extends PageModal {
  constructor(plugin: SimpleSync) {
    super(plugin.app, docs.how);
    if (!plugin.connected) return;
    let presses = 0;
    const before = plugin.count.syncs;
    const tried = new Setting(this.contentEl).setName(t.tryIt);
    const soFar = new Setting(this.contentEl).setName(t.soFar);
    const show = () => {
      const { count, pace } = plugin;
      tried.setDesc(t.tried(presses, Math.max(0, count.syncs - before), pace.seconds));
      soFar.setDesc(t.counted(stamp(count.since).slice(0, 10), count));
    };
    tried.addButton((b) => b.setButtonText(t.syncNow).setCta().onClick(() => {
      presses++;
      plugin.press();
      show();
    }));
    show();
    this.parts.registerInterval(window.setInterval(show, 250));
  }
}

/** The button at the end of a form: runs `work` and shows what it has to say. Null means that all went well. */
function submit(parent: HTMLElement, text: string, busy: string, work: () => Promise<string | null>): void {
  const row = new Setting(parent);
  row.addButton((b) => b.setButtonText(text).setCta().onClick(async () => {
    b.setDisabled(true).setButtonText(busy);
    row.setDesc("");
    const problem = await work();
    if (problem === null) return;
    row.setDesc(problem);
    row.descEl.addClass("mod-warning");
    b.setDisabled(false).setButtonText(text);
  }));
}

function passwordRow(parent: HTMLElement, name: string, desc: string, changed: (text: string) => void): void {
  new Setting(parent).setName(name).setDesc(desc).addText((input) => {
    input.inputEl.type = "password";
    input.onChange(changed);
  });
}

/** While the person is in the browser. Closed by the plugin when the answer comes. */
export class WaitModal extends Modal {
  constructor(plugin: SimpleSync, url: string) {
    super(plugin.app);
    this.setTitle(t.waitTitle);
    this.contentEl.createEl("p", { text: t.waitText });
    this.contentEl.createEl("p", { text: t.waitRights });
    new Setting(this.contentEl).addButton((b) => b.setButtonText(t.reopen).onClick(() => window.open(url)));
  }
}

const nameOf = ({ name, script }: Kept) => name ?? t.unnamed(script);

/** All vaults in the account. What is opened from here lies on top of it, and the sign-in ends when it is closed. */
export class VaultsModal extends Modal {
  private readonly plugin: SimpleSync;
  private readonly session: Session;
  /** For some seconds the list goes on showing one that was deleted. */
  private readonly gone = new Set<string>();

  constructor(plugin: SimpleSync, session: Session) {
    super(plugin.app);
    this.plugin = plugin;
    this.session = session;
    this.setTitle(t.vaults);
  }
  override onOpen(): void {
    void this.show();
  }
  /** A merge that is under way needs the sign-in to the end, even if the window is closed meanwhile. */
  private busy: Promise<unknown> = Promise.resolve();
  override onClose(): void {
    void this.busy.then(() => this.session.end());
  }

  private async show(): Promise<void> {
    const { contentEl, plugin } = this;
    contentEl.empty();
    contentEl.createEl("p", { text: t.reading });
    let found: Found;
    try {
      found = await this.session.list();
    } catch (e) {
      contentEl.empty();
      contentEl.createEl("p", { text: explain(e), cls: "mod-warning" });
      new Setting(contentEl).addButton((b) => b.setButtonText(t.signIn).setCta().onClick(() => {
        this.close();
        void plugin.signIn();
      }));
      return;
    }
    contentEl.empty();
    const { accounts, unread } = found;
    const vaults = found.vaults.filter(({ url }) => !this.gone.has(url));
    if (unread.length > 0) contentEl.createEl("p", { text: t.vaultsUnread(unread.map(({ name }) => name).join(", ")), cls: "mod-warning" });
    if (vaults.length === 0) contentEl.createEl("p", { text: t.vaultsNone });
    // What was put into a vault that is not there any more is a vault like any other.
    const ways = new Map(vaults.flatMap(({ url, into }) => (into !== null && vaults.some((v) => v.url === into) ? [[url, into] as const] : [])));
    const into = (kept: Kept) => (isRound(kept.url, ways) ? null : vaults.find(({ url }) => url === ways.get(kept.url)) ?? null);
    const open = vaults.filter((kept) => into(kept) === null);
    if (open.length > 1) {
      new Setting(contentEl).setName(t.mergeMany(open.length)).setDesc(t.mergeManyDesc).addButton((b) => b.setButtonText(t.merge).setCta().onClick(() => {
        new MergeModal(plugin, this.session, open, accounts.length > 1, (work) => {
          this.busy = work;
        }, () => void this.show()).open();
      }));
    }
    for (const kept of vaults) {
      const isHere = plugin.isHere(kept);
      const target = into(kept);
      const facts = [...(target === null ? [] : [t.mergedInto(nameOf(target))]), ...(isHere ? [t.vaultHere] : []), t.vaultMade(stamp(kept.created).slice(0, 10)), ...(accounts.length > 1 ? [kept.account.name] : [])];
      const row = new Setting(contentEl).setName(nameOf(kept)).setDesc(facts.join(" · "));
      if (!isHere && target === null) {
        row.addButton((b) => {
          b.setButtonText(plugin.connected ? t.move : t.use).onClick(() => this.choose(kept));
          if (open.length === 1) b.setCta();
        });
      }
      row.addButton((b) => b.setButtonText(t.remove).setDestructive().onClick(() => new RemoveModal(plugin, this.session, kept, target, vaults.filter((v) => v.into === kept.url), () => {
        this.gone.add(kept.url);
        void this.show();
      }).open()));
    }
    if (accounts.length > 0) {
      new Setting(contentEl).setName(t.newVault).setDesc(t.newVaultDesc).addButton((b) => {
        b.setButtonText(t.makeNew).onClick(() => new NewModal(plugin, this.session, { ...found, vaults }, () => this.close()).open());
        if (vaults.length === 0) b.setCta();
      });
    }
    new Setting(contentEl).setDesc(t.vaultsNote).addButton((b) => b.setButtonText(t.refresh).onClick(() => void this.show()));
  }

  private choose(kept: Kept): void {
    let key: Promise<Place> | undefined;
    // One key is enough, however often the password is mistyped.
    const open = () => key ??= this.plugin.key(this.session, kept).catch((e: unknown) => {
      key = undefined;
      throw e;
    });
    new ConnectModal(this.plugin, { name: nameOf(kept), open }, () => this.close()).open();
  }
}

/** Makes a vault out of the notes on this device. */
class NewModal extends Modal {
  constructor(plugin: SimpleSync, session: Session, { accounts, vaults }: Found, done: () => void) {
    super(plugin.app);
    this.setTitle(t.newVault);
    if (plugin.connected) this.contentEl.createEl("p", { text: t.newWhileConnected });
    let name = plugin.app.vault.getName();
    let account: Account = accounts[0]!;
    let password = "";
    let again = "";
    new Setting(this.contentEl).setName(t.vaultName).setDesc(t.vaultNameDesc).addText((input) => {
      input.inputEl.maxLength = 100;
      input.setValue(name).onChange((v) => (name = v));
    });
    if (accounts.length > 1) {
      new Setting(this.contentEl).setName(t.vaultAccount).addDropdown((choice) => {
        for (const { id, name: called } of accounts) choice.addOption(id, called);
        choice.onChange((id) => (account = accounts.find((a) => a.id === id)!));
      });
    }
    passwordRow(this.contentEl, t.password, t.passwordNew, (v) => (password = v));
    passwordRow(this.contentEl, t.passwordAgain, "", (v) => (again = v));
    rulesLink(this.contentEl.createEl("p", { text: t.terms }), plugin.app);
    submit(this.contentEl, t.makeNew, t.making, async () => {
      const called = name.trim();
      if (called === "") return t.vaultNameMissing;
      // Two of the same name are how two devices end up syncing with nobody.
      if (vaults.some((v) => v.name?.toLowerCase() === called.toLowerCase())) return t.vaultNameTaken(called);
      if (password !== again) return t.passwordsDiffer;
      const problem = await plugin.create(session, account, called, password);
      if (problem === null) {
        this.close();
        done();
        new Notice(t.connected);
      }
      return problem;
    });
  }
}

/** All vaults into one: a password and one button. */
class MergeModal extends Modal {
  constructor(plugin: SimpleSync, session: Session, vaults: Kept[], withAccount: boolean, busy: (work: Promise<unknown>) => void, done: () => void) {
    super(plugin.app);
    const { contentEl } = this;
    this.setTitle(t.merge);
    const looking = contentEl.createEl("p", { text: t.mergeLooking });
    void Promise.all(vaults.map((kept) => plugin.peek(session, kept))).then((all) => {
      looking.remove();
      this.ask(plugin, session, all, withAccount, busy, done);
    }, (e: unknown) => {
      looking.setText(explain(e));
      looking.addClass("mod-warning");
    });
  }

  private ask(plugin: SimpleSync, session: Session, all: Opened[], withAccount: boolean, busy: (work: Promise<unknown>) => void, done: () => void): void {
    const { contentEl } = this;
    // The most notes stay where they are. Every device that looks comes to the same answer.
    all.sort((a, b) => b.notes - a.notes || a.kept.created - b.kept.created);
    contentEl.createEl("p", { text: t.mergeText });
    contentEl.createEl("p", { text: t.mergeApart });
    const here = plugin.app.vault.getFiles().length;
    if (!plugin.connected && here > 0) contentEl.createEl("p", { text: t.mergeHere(here) });
    const label = ({ kept }: Opened) => (withAccount ? `${nameOf(kept)} · ${kept.account.name}` : nameOf(kept));
    const chosen = new Set(all.filter(({ setup }) => setup !== null));
    const describe: (() => void)[] = [];
    for (const one of all) {
      const row = new Setting(contentEl).setName(label(one));
      if (one.setup === null) {
        row.setDesc(t.mergeEmpty);
        continue;
      }
      describe.push(() => row.setDesc([t.mergeFiles(one.notes), ...([...all].find((o) => chosen.has(o)) === one ? [t.mergeTarget] : [])].join(" · ")));
      row.addToggle((toggle) => toggle.setValue(true).onChange((on) => {
        if (on) chosen.add(one);
        else chosen.delete(one);
        describe.forEach((show) => show());
      }));
    }
    describe.forEach((show) => show());
    let password = "";
    const own = new Map<Opened, string>();
    passwordRow(contentEl, t.mergePassword, t.mergePasswordDesc, (v) => (password = v));
    const more = contentEl.createDiv();
    const progress = contentEl.createEl("p");
    submit(contentEl, t.merge, t.merging, async () => {
      const list = all.filter((one) => chosen.has(one));
      if (list.length < 2) return t.mergeTooFew;
      const opened: (Opened & { key: Uint8Array })[] = [];
      const shut: Opened[] = [];
      for (const one of list) {
        const key = await plugin.unlocked(one, own.get(one) || password);
        if (key === null) shut.push(one);
        else opened.push({ ...one, key });
      }
      if (shut.length > 0) {
        for (const one of shut) {
          if (own.has(one)) continue;
          own.set(one, "");
          passwordRow(more, t.mergePasswordOf(label(one)), "", (v) => own.set(one, v));
        }
        return t.mergePasswordWrong(shut.map(label).join(", "));
      }
      const work = plugin.merge(session, opened, (text) => progress.setText(text));
      busy(work);
      const problem = await work;
      progress.setText("");
      if (problem === null) {
        this.close();
        new Notice(t.mergeDone(plugin.app.vault.getFiles().length), 0);
      }
      done();
      return problem;
    });
  }
}

/** The one thing here that cannot be undone: it says how much is at stake, and wants the name typed. */
class RemoveModal extends Modal {
  /** `before` were put into this one, and lead through it to where it was put itself. */
  constructor(plugin: SimpleSync, session: Session, kept: Kept, into: Kept | null, before: Kept[], done: () => void) {
    super(plugin.app);
    const name = kept.name ?? kept.script;
    this.setTitle(t.removeTitle(name));
    if (into !== null && before.length > 0) {
      this.contentEl.createEl("p", { text: t.removeFirst(before.map(nameOf).join(", ")), cls: "mod-warning" });
      return;
    }
    let typed = "";
    let isSame = () => {};
    if (into !== null) {
      // Its notes are safe in the other one, so there is nothing to type.
      this.contentEl.createEl("p", { text: t.removeMerged(nameOf(into)) });
      typed = name;
    } else {
      const count = this.contentEl.createEl("p", { text: t.removeCounting });
      void plugin.peek(session, kept).then(({ notes }) => count.setText(t.removeCount(notes)), () => count.setText(t.removeUncounted));
      this.contentEl.createEl("p", { text: t.removeText });
    }
    if (plugin.isHere(kept)) this.contentEl.createEl("p", { text: t.removeHere, cls: "mod-warning" });
    if (into === null) {
      new Setting(this.contentEl).setName(t.removeType).setDesc(name).addText((input) => input.onChange((v) => {
        typed = v;
        isSame();
      }));
    }
    const row = new Setting(this.contentEl);
    row.addButton((b) => {
      isSame = () => {
        b.setDisabled(typed.trim() !== name.trim());
      };
      isSame();
      b.setButtonText(t.removeForGood).setDestructive().onClick(async () => {
        if (typed.trim() !== name.trim()) return;
        b.setDisabled(true).setButtonText(t.removing);
        try {
          await plugin.remove(session, kept);
          this.close();
          new Notice(t.removed(name));
          done();
        } catch (e) {
          row.setDesc(explain(e));
          b.setDisabled(false).setButtonText(t.removeForGood);
        }
      });
    });
  }
}

function rulesLink(parent: HTMLElement, app: App): void {
  parent.createEl("a", { text: docs.terms.title, href: "#" }).addEventListener("click", (e) => {
    e.preventDefault();
    new PageModal(app, docs.terms).open();
  });
}

/** For a vault from the list, or with the link of another device: opened, scanned, or to be pasted here. Then only the password is left. */
export class ConnectModal extends Modal {
  constructor(plugin: SimpleSync, from: string | { name: string; open: () => Promise<Place> }, done = () => {}) {
    super(plugin.app);
    this.setTitle(plugin.connected ? t.moveTitle : typeof from === "string" ? t.connectDevice : from.name);
    if (plugin.connected) this.contentEl.createEl("p", { text: t.moveText });
    let link = typeof from === "string" ? from : "";
    let password = "";
    if (from === "") new Setting(this.contentEl).setName(t.joinLink).setDesc(t.joinLinkDesc).addText((input) => input.onChange((v) => (link = v)));
    passwordRow(this.contentEl, t.password, t.passwordNew, (v) => (password = v));
    const rules = this.contentEl.createEl("p", { text: t.rulesAgreed });
    rulesLink(rules, plugin.app);
    submit(this.contentEl, t.connect, t.connecting, async () => {
      const ask: Questions = {
        sameAgain: () => askAgain(plugin.app, password),
        join: (cloud, here) => askJoin(plugin.app, cloud, here),
      };
      const problem = typeof from === "string" ? await plugin.connect(link, password, ask) : await plugin.join(from.open, password, ask, NEW_KEY);
      if (problem === null) {
        this.close();
        done();
        new Notice(t.connected);
      }
      return problem;
    });
  }
}

class InviteModal extends Modal {
  constructor(plugin: SimpleSync) {
    super(plugin.app);
    this.setTitle(t.invite);
    this.contentEl.createEl("p", { text: t.inviteHow });
    const qr = qrcode(0, "M");
    qr.addData(plugin.link);
    qr.make();
    const size = qr.getModuleCount();
    const box = this.contentEl.createEl("canvas", { attr: { style: "display: block; margin: 0 auto; width: 260px; max-width: 100%; image-rendering: pixelated;" } });
    const margin = 4;
    box.width = box.height = size + 2 * margin;
    const pen = box.getContext("2d")!;
    pen.fillStyle = "#fff";
    pen.fillRect(0, 0, box.width, box.height);
    pen.fillStyle = "#000";
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (qr.isDark(y, x)) pen.fillRect(x + margin, y + margin, 1, 1);
    this.contentEl.createEl("p", { text: t.inviteByHand });
    new Setting(this.contentEl).addButton((b) => b.setButtonText(t.copyLink).onClick(() => copyLink(plugin)));
  }
}

async function copyLink(plugin: SimpleSync): Promise<void> {
  await navigator.clipboard.writeText(plugin.link);
  new Notice(t.copied);
}

function askAgain(app: App, password: string): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let second = "";
    let answer = false;
    modal.setTitle(t.againTitle);
    modal.contentEl.createEl("p", { text: t.againText });
    new Setting(modal.contentEl).setName(t.password).addText((input) => {
      input.inputEl.type = "password";
      input.onChange((v) => (second = v));
    });
    new Setting(modal.contentEl).addButton((b) => b.setButtonText(t.ok).setCta().onClick(() => {
      answer = second === password;
      modal.close();
    }));
    modal.onClose = () => resolve(answer);
    modal.open();
  });
}

function askJoin(app: App, cloud: number, here: number): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let answer = false;
    modal.setTitle(t.joinTitle);
    modal.contentEl.createEl("p", { text: t.joinText(cloud, here) });
    modal.contentEl.createEl("p", { text: t.joinWarning });
    new Setting(modal.contentEl)
      .addButton((b) => b.setButtonText(t.joinNo).onClick(() => modal.close()))
      .addButton((b) => b.setButtonText(t.joinYes).setCta().onClick(() => {
        answer = true;
        modal.close();
      }));
    modal.onClose = () => resolve(answer);
    modal.open();
  });
}

export class DeletionModal extends Modal {
  constructor(plugin: SimpleSync, here: Held[], there: Held[]) {
    super(plugin.app);
    const all = [...here, ...there];
    this.setTitle(t.deleteTitle(all.length));
    this.contentEl.createEl("p", { text: there.length > 0 ? t.goneHere : t.goneElsewhere });
    const list = this.contentEl.createEl("ul");
    for (const { path } of all.slice(0, 8)) list.createEl("li", { text: path });
    if (all.length > 8) list.createEl("li", { text: t.andMore(all.length - 8) });
    const choose = async (choice: "delete" | "restore") => {
      this.close();
      await plugin.engine?.decide(choice, all);
      await plugin.sync();
    };
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t.keepAll).setCta().onClick(() => void choose("restore")))
      .addButton((b) => b.setButtonText(t.deleteAll).setDestructive().onClick(() => void choose("delete")));
  }
}

class HistoryModal extends Modal {
  private readonly plugin: SimpleSync;

  constructor(plugin: SimpleSync) {
    super(plugin.app);
    this.plugin = plugin;
  }

  override onOpen(): void {
    void this.showList();
  }

  private async showList(): Promise<void> {
    this.setTitle(t.history);
    this.contentEl.empty();
    let wanted = "";
    const rows: [string, HTMLElement][] = [];
    const filter = () => rows.forEach(([path, el]) => el.toggle(path.toLowerCase().includes(wanted)));
    new Setting(this.contentEl).setName(t.onlyNote).addText((input) => input.setPlaceholder(t.noteName).onChange((v) => {
      wanted = v.trim().toLowerCase();
      filter();
    }));
    const together = this.contentEl.createDiv();
    const list = this.contentEl.createDiv();
    void this.offerAll(together);
    let before: number | undefined;
    const more = new Setting(this.contentEl).addButton((b) => b.setButtonText(t.older).onClick(() => void load()));
    const load = async () => {
      try {
        const page = await this.plugin.engine!.history(before);
        for (const old of page.items) {
          const row = new Setting(list).setName(old.path).setDesc(`${stamp(old.at)} · ${t.reasons[old.reason]}`)
            .addButton((b) => b.setButtonText(t.look).onClick(() => void this.showOne(old)));
          rows.push([old.path, row.settingEl]);
        }
        filter();
        before = page.next ?? undefined;
        more.settingEl.toggle(page.next !== null);
        if (rows.length === 0) list.createEl("p", { text: t.nothingOld });
      } catch (e) {
        list.createEl("p", { text: explain(e) });
      }
    };
    await load();
  }

  /** After a big mistake nobody wants to bring notes back one by one. */
  private async offerAll(el: HTMLElement): Promise<void> {
    const engine = this.plugin.engine!;
    const batch = await engine.lastDeleted().catch(() => []);
    if (batch.length < 2) return;
    const setting = new Setting(el).setName(t.deletedTogether(stamp(batch[0]!.at), batch.length)).setDesc(t.deletedTogetherDesc)
      .addButton((b) => b.setButtonText(t.restoreAll).onClick(async () => {
        b.setDisabled(true);
        let done = 0;
        try {
          for (const old of batch) {
            await engine.restore(old, true);
            setting.setDesc(t.restoredSoFar(++done, batch.length));
          }
          new Notice(t.restoredMany(done));
          await this.plugin.sync();
        } catch (e) {
          setting.setDesc(t.restoreStopped(done, explain(e)));
          b.setDisabled(false);
        }
      }));
  }

  private async showOne(old: OldVersion): Promise<void> {
    this.setTitle(old.path);
    this.contentEl.empty();
    let content: Uint8Array;
    try {
      content = await this.plugin.engine!.oldContent(old);
    } catch (e) {
      this.contentEl.createEl("p", { text: explain(e) });
      return;
    }
    if (old.lost.length > 0) {
      this.contentEl.createEl("p", { text: t.lostParts });
      for (const { text, keptInstead } of old.lost) {
        const quote = this.contentEl.createEl("blockquote");
        quote.createDiv({ text });
        quote.createEl("small", { text: t.nowReads(keptInstead) });
      }
    }
    const text = isText(old.path) ? new TextDecoder().decode(content) : null;
    if (text !== null) {
      this.contentEl.createEl("p", { text: t.fullText });
      this.contentEl.createEl("pre", { text, attr: { style: "max-height: 40vh; overflow: auto; white-space: pre-wrap;" } });
    }
    const buttons = new Setting(this.contentEl).addButton((b) => b.setButtonText(t.back).onClick(() => void this.showList()));
    if (text !== null) {
      buttons.addButton((b) => b.setButtonText(t.copy).onClick(async () => {
        await navigator.clipboard.writeText(text);
        new Notice(t.copied);
      }));
    }
    buttons.addButton((b) => b.setButtonText(t.restoreThis).setCta().onClick(async () => {
      try {
        await this.plugin.engine!.restore(old);
        new Notice(t.restoredThis);
        this.close();
        await this.plugin.sync();
      } catch (e) {
        new Notice(explain(e));
      }
    }));
  }
}
