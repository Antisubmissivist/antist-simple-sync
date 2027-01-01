import { type App, Component, MarkdownRenderer, Modal, Notice, PluginSettingTab, Setting, type SettingDefinitionRender } from "obsidian";
import qrcode from "qrcode-generator";
import type { Held, OldVersion } from "../core/engine.ts";
import { isText } from "../core/resolve.ts";
import { type Claim, PRIVACY, TERMS } from "./cloudflare.ts";
import { type Page, REPOSITORY } from "./docs.ts";
import type SimpleSync from "./main.ts";
import { docs, explain, stamp, t } from "./main.ts";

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
  const { claim } = plugin;
  const unconfirmed: Row[] = claim === null ? [] : [{
    name: t.claimTitle, desc: t.claimText(stamp(claim.by).slice(-5)),
    render: (row) => claimButtons(row, plugin, claim, () => {}),
  }];
  let showEvery = () => {};
  return [...unconfirmed, {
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

/** As long as nothing is connected: one button, and how to join if there is a cloud already. */
function startRows(plugin: SimpleSync, chosen: () => void): Row[] {
  return [{
    name: t.toCloudflare, desc: t.toCloudflareDesc, aliases: t.connectAliases,
    render: (row) => {
      row.addButton((b) => b.setButtonText(t.connect).setCta().onClick(() => {
        chosen();
        new CreateModal(plugin).open();
      }));
    },
  }, { name: t.another, desc: t.anotherDesc, aliases: t.inviteAliases, render: () => {} }];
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

/** The very first device: a password and one button, then one confirmation in the browser. */
class CreateModal extends Modal {
  constructor(plugin: SimpleSync) {
    super(plugin.app);
    this.setTitle(t.toCloudflare);
    let password = "";
    let again = "";
    passwordRow(this.contentEl, t.password, t.passwordNew, (v) => (password = v));
    passwordRow(this.contentEl, t.passwordAgain, "", (v) => (again = v));
    this.contentEl.createEl("p", { text: t.terms });
    const links = this.contentEl.createEl("p");
    rulesLink(links, plugin.app);
    links.appendText(" · ");
    links.createEl("a", { text: t.termsLink, href: TERMS });
    links.appendText(" · ");
    links.createEl("a", { text: t.privacyLink, href: PRIVACY });
    submit(this.contentEl, t.agree, t.making, async () => {
      if (password !== again) return t.passwordsDiffer;
      const problem = await plugin.create(password);
      if (problem === null) {
        this.close();
        if (plugin.claim !== null) new ClaimModal(plugin, plugin.claim).open();
      }
      return problem;
    });
  }
}

function rulesLink(parent: HTMLElement, app: App): void {
  parent.createEl("a", { text: docs.terms.title, href: "#" }).addEventListener("click", (e) => {
    e.preventDefault();
    new PageModal(app, docs.terms).open();
  });
}

/** What is left to do for the person. Comes again shortly before it is too late. */
export class ClaimModal extends Modal {
  constructor(plugin: SimpleSync, claim: Claim) {
    super(plugin.app);
    this.setTitle(t.claimTitle);
    this.contentEl.createEl("p", { text: t.claimText(stamp(claim.by).slice(-5)) });
    claimButtons(new Setting(this.contentEl), plugin, claim, () => this.close());
  }
}

function claimButtons(row: Setting, plugin: SimpleSync, claim: Claim, done: () => void): void {
  row.addButton((b) => b.setButtonText(t.openCloudflare).setCta().onClick(() => window.open(claim.url)));
  row.addButton((b) => b.setButtonText(t.claimed).onClick(() => {
    plugin.claimed();
    done();
  }));
}

/** Opened by the QR code or the link of another device. Only the password is left to fill in. */
export class ConnectModal extends Modal {
  constructor(plugin: SimpleSync, code: string) {
    super(plugin.app);
    this.setTitle(t.connectDevice);
    let password = "";
    passwordRow(this.contentEl, t.password, t.passwordNew, (v) => (password = v));
    const rules = this.contentEl.createEl("p", { text: t.rulesAgreed });
    rulesLink(rules, plugin.app);
    submit(this.contentEl, t.connect, t.connecting, async () => {
      const problem = await plugin.connect(code, password, {
        sameAgain: () => askAgain(plugin.app, password),
        join: (cloud, here) => askJoin(plugin.app, cloud, here),
      });
      if (problem === null) {
        this.close();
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
    new Setting(this.contentEl).addButton((b) => b.setButtonText(t.copyLink).onClick(async () => {
      await navigator.clipboard.writeText(plugin.link);
      new Notice(t.copied);
    }));
  }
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
