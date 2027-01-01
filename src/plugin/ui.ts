import { type App, Modal, Notice, PluginSettingTab, Setting, type SettingDefinitionRender } from "obsidian";
import qrcode from "qrcode-generator";
import type { Held, OldVersion } from "../core/engine.ts";
import { isText } from "../core/resolve.ts";
import type SimpleSync from "./main.ts";
import { explain } from "./main.ts";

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
    return this.plugin.connected ? connectedRows(this.plugin) : connectRows(this.plugin, "", () => {});
  }
}

function connectedRows(plugin: SimpleSync): Row[] {
  return [{
    name: "同步", aliases: ["立即同步", "sync"],
    render: (row) => {
      const show = () => {
        row.setDesc(plugin.status);
      };
      show();
      plugin.onStatus = show;
      row.addButton((b) => b.setButtonText("立即同步").setCta().onClick(() => void plugin.sync(true)));
      return () => {
        if (plugin.onStatus === show) plugin.onStatus = () => {};
      };
    },
  }, {
    name: "自动同步", desc: "改完几秒后、打开时，以及每分钟各看一次。", aliases: ["auto sync"],
    render: (row) => {
      row.addToggle((t) => t.setValue(plugin.auto).onChange((v) => (plugin.auto = v)));
    },
  }, {
    name: "找回旧内容", desc: "被换掉的句子、删掉的笔记，都在这里。", aliases: ["历史记录", "恢复", "回收站", "history", "restore"],
    render: (row) => {
      row.addButton((b) => b.setButtonText("打开").onClick(() => new HistoryModal(plugin).open()));
    },
  }, {
    name: "连接手机或其他电脑", desc: "那台设备装好这个插件后，扫一下二维码，再填同一个密码。", aliases: ["连接码", "iPhone", "QR code"],
    render: (row) => {
      row.addButton((b) => b.setButtonText("显示二维码").onClick(() => new InviteModal(plugin).open()));
    },
  }, {
    name: "密码", desc: "已设置。退出后，这台设备上的笔记原样保留，只是不再同步。", aliases: ["断开连接", "password", "disconnect"],
    render: (row) => {
      row.addButton((b) => b.setButtonText("退出").onClick(() => plugin.disconnect()));
    },
  }];
}

/** With a code from a QR code only the password is left to fill in. */
function connectRows(plugin: SimpleSync, given: string, connected: () => void): Row[] {
  let code = given;
  let password = "";
  const rows: Row[] = [{
    name: "密码", desc: "笔记用它上锁后才上传。每台设备都填同一个。忘了密码，云端的笔记谁也打不开，包括你自己，请记在安全的地方。", aliases: ["password"],
    render: (row) => {
      row.addText((t) => {
        t.inputEl.type = "password";
        t.setValue(password).onChange((v) => (password = v));
      });
    },
  }, {
    name: "连接这台设备", aliases: ["同步", "sync", "connect"],
    render: (row) => {
      row.addButton((b) => b.setButtonText("连接").setCta().onClick(async () => {
        b.setDisabled(true).setButtonText("连接中…");
        row.setDesc("");
        const problem = await plugin.connect(code, password, {
          sameAgain: () => askAgain(plugin.app, password),
          join: (cloud, here) => askJoin(plugin.app, cloud, here),
        });
        if (problem === null) return connected();
        row.setDesc(problem);
        row.descEl.addClass("mod-warning");
        b.setDisabled(false).setButtonText("连接");
      }));
    },
  }];
  if (given === "") {
    rows.unshift({
      name: "连接码", desc: "手机上不用填这个：在电脑的设置里点“显示二维码”，用相机扫一下就行。", aliases: ["二维码", "QR code"],
      render: (row) => {
        row.addText((t) => t.setPlaceholder("粘贴连接码").setValue(code).onChange((v) => (code = v)));
      },
    });
  }
  return rows;
}

/** Opened by scanning the QR code. */
export class ConnectModal extends Modal {
  constructor(plugin: SimpleSync, code: string) {
    super(plugin.app);
    this.setTitle("连接这台设备");
    const connected = () => {
      this.close();
      new Notice("连接好了，开始同步。");
    };
    for (const { name, desc, render } of connectRows(plugin, code, connected)) {
      render(new Setting(this.contentEl).setName(name).setDesc(desc ?? ""));
    }
  }
}

class InviteModal extends Modal {
  constructor(plugin: SimpleSync) {
    super(plugin.app);
    this.setTitle("连接手机或其他电脑");
    this.contentEl.createEl("p", { text: "那台设备先装好这个插件，再用它的相机扫这个码，点弹出的提示，填上同一个密码。" });
    const qr = qrcode(0, "M");
    qr.addData(`obsidian://antist-simple-sync?code=${encodeURIComponent(plugin.code)}`);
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
    this.contentEl.createEl("p", { text: "扫不了码，就把连接码复制过去，在那台设备的设置里粘贴。码里没有密码，但请只给自己的设备用。" });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("复制连接码").onClick(async () => {
      await navigator.clipboard.writeText(plugin.code);
      new Notice("已复制");
    }));
  }
}

function askAgain(app: App, password: string): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let second = "";
    let answer = false;
    modal.setTitle("这是第一台设备，请再输一次密码");
    modal.contentEl.createEl("p", { text: "以后其他设备都用这个密码。它找不回来，请先记好。" });
    new Setting(modal.contentEl).setName("密码").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (second = v));
    });
    new Setting(modal.contentEl).addButton((b) => b.setButtonText("确定").setCta().onClick(() => {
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
    modal.setTitle("这是同一个笔记库吗？");
    modal.contentEl.createEl("p", {
      text: `云端已经有 ${cloud} 个文件，这台设备上有 ${here} 个。连接后两边会合在一起，同名的笔记留下后改的，另一份放进“找回旧内容”。`,
    });
    modal.contentEl.createEl("p", { text: "如果这是另一个不相干的笔记库，请不要连接。手机上最稳妥的做法是先新建一个空的笔记库，让笔记全部从云端下载。" });
    new Setting(modal.contentEl)
      .addButton((b) => b.setButtonText("不连接").onClick(() => modal.close()))
      .addButton((b) => b.setButtonText("是同一个，合在一起").setCta().onClick(() => {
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
    this.setTitle(`要删掉 ${all.length} 篇笔记吗？`);
    this.contentEl.createEl("p", {
      text: there.length > 0
        ? "这台设备上一下子少了很多笔记。如果是你删的，就从所有设备上删掉；如果不是，可以全部找回来。"
        : "另一台设备上删掉了很多笔记。这台设备上也要删吗？",
    });
    const list = this.contentEl.createEl("ul");
    for (const { path } of all.slice(0, 8)) list.createEl("li", { text: path });
    if (all.length > 8) list.createEl("li", { text: `还有 ${all.length - 8} 篇` });
    const choose = async (choice: "delete" | "restore") => {
      this.close();
      await plugin.engine?.decide(choice, all);
      await plugin.sync();
    };
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("不删，全部留下").setCta().onClick(() => void choose("restore")))
      .addButton((b) => b.setButtonText("删掉").setDestructive().onClick(() => void choose("delete")));
  }
}

const REASONS = { replaced: "两边都改过，这是被换下来的", merged: "两边都改过，这是合并之前的", earlier: "较早的版本", deleted: "被删除", shrunk: "内容一下子变了大半，这是之前的", outdated: "被更旧的文件盖掉了，这是较新的" } as const;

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
    this.setTitle("找回旧内容");
    this.contentEl.empty();
    let wanted = "";
    const rows: [string, HTMLElement][] = [];
    const filter = () => rows.forEach(([path, el]) => el.toggle(path.toLowerCase().includes(wanted)));
    new Setting(this.contentEl).setName("只看这篇").addText((t) => t.setPlaceholder("笔记名字").onChange((v) => {
      wanted = v.trim().toLowerCase();
      filter();
    }));
    const together = this.contentEl.createDiv();
    const list = this.contentEl.createDiv();
    void this.offerAll(together);
    let before: number | undefined;
    const more = new Setting(this.contentEl).addButton((b) => b.setButtonText("再往前").onClick(() => void load()));
    const load = async () => {
      try {
        const page = await this.plugin.engine!.history(before);
        for (const old of page.items) {
          const row = new Setting(list).setName(old.path).setDesc(`${new Date(old.at).toLocaleString("zh-CN")}，${REASONS[old.reason]}`)
            .addButton((b) => b.setButtonText("看看").onClick(() => void this.showOne(old)));
          rows.push([old.path, row.settingEl]);
        }
        filter();
        before = page.next ?? undefined;
        more.settingEl.toggle(page.next !== null);
        if (rows.length === 0) list.createEl("p", { text: "还没有被换掉或删掉的内容。" });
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
    const when = new Date(batch[0]!.at).toLocaleString("zh-CN");
    const setting = new Setting(el).setName(`${when} 一起删掉了 ${batch.length} 篇`).setDesc("如果删错了，可以一次全部找回来。")
      .addButton((b) => b.setButtonText("全部恢复").onClick(async () => {
        b.setDisabled(true);
        let done = 0;
        try {
          for (const old of batch) {
            await engine.restore(old, true);
            setting.setDesc(`已找回 ${++done} / ${batch.length}`);
          }
          new Notice(`找回了 ${done} 篇。`);
          await this.plugin.sync();
        } catch (e) {
          setting.setDesc(`找回了 ${done} 篇后停下了：${explain(e)}再点一次会接着来。`);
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
      this.contentEl.createEl("p", { text: "被换掉的部分：" });
      for (const { text, keptInstead } of old.lost) {
        const quote = this.contentEl.createEl("blockquote");
        quote.createDiv({ text });
        quote.createEl("small", { text: `现在是：${keptInstead}` });
      }
    }
    const text = isText(old.path) ? new TextDecoder().decode(content) : null;
    if (text !== null) {
      this.contentEl.createEl("p", { text: "当时的全文：" });
      this.contentEl.createEl("pre", { text, attr: { style: "max-height: 40vh; overflow: auto; white-space: pre-wrap;" } });
    }
    const buttons = new Setting(this.contentEl).addButton((b) => b.setButtonText("返回").onClick(() => void this.showList()));
    if (text !== null) {
      buttons.addButton((b) => b.setButtonText("复制").onClick(async () => {
        await navigator.clipboard.writeText(text);
        new Notice("已复制");
      }));
    }
    buttons.addButton((b) => b.setButtonText("恢复成这一版").setCta().onClick(async () => {
      try {
        await this.plugin.engine!.restore(old);
        new Notice("已恢复。恢复前的内容也放进了这里。");
        this.close();
        await this.plugin.sync();
      } catch (e) {
        new Notice(explain(e));
      }
    }));
  }
}
