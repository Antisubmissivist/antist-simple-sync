// The notes folder, through Obsidian's own functions only, so it works the same on phones.
import { type App, MarkdownView, normalizePath, TextFileView, TFile, TFolder } from "obsidian";
import type { Local, LocalFile } from "../core/engine.ts";
import { sameBytes } from "../core/resolve.ts";

/** A note that was typed in this recently is not touched; the next sync takes care of it. */
const TYPING = 2500;

export class Notes implements Local {
  private readonly app: App;
  private readonly typed = new Map<string, number>();
  private readonly ownRenames = new Set<string>();

  constructor(app: App) {
    this.app = app;
  }

  typedIn(path: string): void {
    this.typed.set(path, Date.now());
  }

  get isTyping(): boolean {
    return [...this.typed.values()].some((at) => Date.now() - at < 2 * TYPING);
  }

  async saveAll(): Promise<void> {
    const views: TextFileView[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof TextFileView && view.file !== null) views.push(view);
    });
    for (const view of views) await view.save();
  }

  /** True once for every rename that the sync itself made. */
  wasOwnRename(from: string, to: string): boolean {
    return this.ownRenames.delete(`${from}\n${to}`);
  }

  async list(): Promise<LocalFile[]> {
    return this.app.vault.getFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
  }

  async stat(path: string): Promise<LocalFile | null> {
    const s = await this.app.vault.adapter.stat(path);
    return s === null || s.type !== "file" ? null : { path, mtime: s.mtime, size: s.size };
  }

  async read(path: string): Promise<Uint8Array> {
    await this.saveEditors(path);
    return new Uint8Array(await this.app.vault.adapter.readBinary(path));
  }

  async write(path: string, data: Uint8Array, expect: Uint8Array | null, times: { mtime: number; ctime: number }): Promise<boolean> {
    const { vault } = this.app;
    if (expect === null) {
      if (await vault.adapter.exists(path)) return false;
      await this.makeFolder(path);
      await vault.createBinary(path, buffer(data), times);
      return true;
    }
    if (this.isBusy(path)) return false;
    await this.saveEditors(path);
    const file = vault.getFileByPath(path);
    if (file === null) return false;

    const [before, after] = [asText(expect), asText(data)];
    if (before === null || after === null) {
      if (!sameBytes(await this.read(path), expect)) return false;
      await vault.modifyBinary(file, buffer(data), times);
      return true;
    }
    // Reads, compares and writes in one go, lined up with Obsidian's own saving of the same note.
    let same = false;
    await vault.process(file, (now) => {
      same = now === before;
      return same ? after : now;
    }, times);
    return same;
  }

  async rename(from: string, to: string, links = false): Promise<void> {
    const file = this.app.vault.getFileByPath(from);
    if (file === null) throw new Error("the note is not there any more");
    if (this.isBusy(from)) throw new Error("the note is being edited right now");
    await this.saveEditors(from);
    await this.makeFolder(to);
    const folder = file.parent;
    this.ownRenames.add(`${from}\n${to}`);
    try {
      if (links) await this.renameWithLinks(file, normalizePath(to));
      else await this.app.vault.rename(file, normalizePath(to));
    } catch (e) {
      this.ownRenames.delete(`${from}\n${to}`);
      throw e;
    }
    await this.removeEmpty(folder);
  }

  /** Obsidian asks a person whether to update links, unless its own setting says always. Here nobody may be there. */
  private async renameWithLinks(file: TFile, to: string): Promise<void> {
    const vault = this.app.vault as unknown as { getConfig?(key: string): unknown; setConfig?(key: string, value: unknown): void };
    if (vault.getConfig === undefined || vault.setConfig === undefined) return this.app.vault.rename(file, to);
    const before = vault.getConfig("alwaysUpdateLinks");
    vault.setConfig("alwaysUpdateLinks", true);
    try {
      await this.app.fileManager.renameFile(file, to);
    } finally {
      vault.setConfig("alwaysUpdateLinks", before);
    }
  }

  /** Whether iOS keeps this vault in iCloud, where it may take files off the device to save space. */
  get inICloud(): boolean {
    const adapter = this.app.vault.adapter as unknown as { getFullPath?(path: string): string };
    return /Mobile(?: |%20)Documents|iCloud~md~obsidian/i.test(adapter.getFullPath?.("") ?? "");
  }

  async remove(path: string, expect: Uint8Array): Promise<boolean> {
    if (this.isBusy(path)) return false;
    const file = this.app.vault.getFileByPath(path);
    if (file === null || !sameBytes(await this.read(path), expect)) return false;
    const folder = file.parent;
    await this.app.fileManager.trashFile(file); // to the bin, as set in Obsidian
    await this.removeEmpty(folder);
    return true;
  }

  /** Notes, but also canvases and other files that Obsidian saves a moment after the change. */
  private views(path: string): TextFileView[] {
    const views: TextFileView[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof TextFileView && view.file?.path === path) views.push(view);
    });
    return views;
  }

  private isBusy(path: string): boolean {
    if (Date.now() - (this.typed.get(path) ?? 0) < TYPING) return true;
    // Half-typed Chinese or Japanese input must not be interrupted, however long it takes.
    return this.views(path).some((view) =>
      view instanceof MarkdownView && (view.editor as unknown as { cm?: { composing?: boolean } }).cm?.composing === true);
  }

  /** Obsidian saves about two seconds after typing. Sync must not work on the text from before that. */
  private async saveEditors(path: string): Promise<void> {
    for (const view of this.views(path)) await view.save();
  }

  private async makeFolder(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      if (await this.app.vault.adapter.exists(folder)) continue;
      await this.app.vault.createFolder(folder).catch(async (e) => {
        if (!(await this.app.vault.adapter.exists(folder))) throw e; // else another note just made it
      });
    }
  }

  /** After the last note left a folder because of a sync, the empty folder goes too. */
  private async removeEmpty(folder: TFolder | null): Promise<void> {
    const { adapter } = this.app.vault;
    for (let f = folder; f !== null && !f.isRoot();) {
      const { parent } = f;
      try {
        const { files, folders } = await adapter.list(f.path);
        if (files.length + folders.length > 0) return;
        // Obsidian 1.16 cannot delete a folder "only if empty" on computers, so it goes to the bin,
        // from where it could be taken back should something have appeared in it just now.
        await this.app.fileManager.trashFile(f);
      } catch (e) {
        console.warn("[antist-simple-sync] an empty folder stayed", f.path, e); // harmless: the note itself is done
        return;
      }
      f = parent;
    }
  }
}

const buffer = (data: Uint8Array): ArrayBuffer => data.slice().buffer;

/** Null when Obsidian could not read and write this content as text without changing it. */
function asText(data: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return text.startsWith("\uFEFF") ? null : text;
  } catch {
    return null;
  }
}

export const isNote = (file: unknown): file is TFile => file instanceof TFile;
