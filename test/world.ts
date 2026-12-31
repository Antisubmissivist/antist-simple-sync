// A small world to break things in: the real server code on SQLite, the real device memory code on
// an in-memory IndexedDB, and folders whose writes can be cut off halfway.
import { DatabaseSync } from "node:sqlite";
import { IDBFactory } from "fake-indexeddb";
import { Cloud, Offline, type Transport } from "../src/core/cloud.ts";
import { createSetup, openVault, type Vault } from "../src/core/crypto.ts";
import { Engine, type HistoryMeta, type Local, type LocalFile } from "../src/core/engine.ts";
import { sameBytes } from "../src/core/resolve.ts";
import { type Entry, openState, type State } from "../src/core/state.ts";
import { pack, type Requests, type Setup, unpack } from "../src/core/wire.ts";
import { type Sql, Store } from "../server/store.ts";

export function sqlite(): Sql {
  const db = new DatabaseSync(":memory:");
  const prepared = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  return {
    run: (query, ...params) => {
      let q = prepared.get(query);
      if (q === undefined) prepared.set(query, (q = db.prepare(query)));
      return q.all(...params) as never;
    },
    transaction: (work) => {
      db.exec("BEGIN");
      try {
        const out = work();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

/** Makes ids and nonces repeatable, so that a failing run can be replayed exactly. */
export function fixRandomness(byte: () => number): void {
  crypto.getRandomValues = ((array: Uint8Array) => {
    for (let i = 0; i < array.length; i++) array[i] = byte();
    return array;
  }) as typeof crypto.getRandomValues;
}

/** The app was killed at this very moment. */
export class Crash extends Error {
  override name = "Crash";
}

export class World {
  time = 1_800_000_000_000;
  server = new Store(sqlite(), () => this.time);
  /** Every message that reached the server, to check that nothing readable is in it. */
  seen: Uint8Array[] = [];
  recordMessages = false;
  /** What happened, in order, when switched on: file changes by the sync, and every message. */
  trace: string[] | null = null;
}

export interface Keys { vault: Vault; setup: Setup }
let shared: Promise<Keys> | null = null;
/** Making a key from a password is slow on purpose, so tests that are not about it share one. */
export const testKeys = () => (shared ??= newKeys("correct horse"));
export async function newKeys(password: string): Promise<Keys> {
  const { setup, dataKey } = await createSetup(password);
  return { setup, vault: await openVault(dataKey) };
}

export class Device {
  readonly name: string;
  readonly world: World;
  /** How wrong this device's clock is. */
  readonly skew: number;
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  /** Called before every step that can fail; may throw Offline or Crash, or change notes. */
  set trouble(cause: (where: "request" | "reply" | "write" | "other") => void) {
    this.cause = cause;
  }
  get trouble() {
    return (where: "request" | "reply" | "write" | "other") => {
      if (this.dead) throw new Crash("already dead"); // whatever else was going on stops too
      try {
        this.cause(where);
      } catch (e) {
        this.dead = e instanceof Crash;
        throw e;
      }
    };
  }
  private cause: (where: "request" | "reply" | "write" | "other") => void = () => {};
  private dead = false;
  private noted: Promise<void> = Promise.resolve();
  requests = 0;
  /** Sees every change the sync makes to an existing note, with the text it believes was agreed. */
  onWrite: ((path: string, before: string, after: string, agreed: string | null) => void) | null = null;
  /** How much of a note is written when the app dies in the middle of it, 0 to 1. */
  cut = () => Math.abs(Math.sin(this.world.time));
  engine!: Engine;
  private idb = new IDBFactory();
  private state!: State & { close(): void };

  constructor(world: World, name: string, skew = 0) {
    this.world = world;
    this.name = name;
    this.skew = skew;
  }

  now = () => this.world.time + this.skew;

  async start(keys?: Keys): Promise<this> {
    const { vault, setup } = keys ?? (await testKeys());
    // An app killed in the very millisecond of a rename forgets it; then the note is kept twice.
    await this.noted.catch(() => {});
    this.state?.close();
    this.dead = false;
    this.state = await openState("sync", this.idb);
    const state = this.state;
    const watched: State = { ...state, save: async (c) => {
      const quiet = c.values?.renames !== undefined || (c.values?.deletedHere !== undefined && !c.drop && !c.put); // runs beside the sync, so it must not use up random numbers
      if (!quiet) this.trouble("other");
      await state.save(c);
      if (!quiet) this.trouble("other");
    } };
    this.engine = new Engine(this.local, new Cloud(this.transport, this.now), watched, vault, setup, this.now);
    return this;
  }

  transport: Transport = async (op, body) => {
    this.requests++;
    const { trace } = this.world;
    const note = (what: string) => trace?.push(`${this.name} ${op} ${what}`);
    try {
      this.trouble("request");
    } catch (e) {
      note("never arrived");
      throw e;
    }
    if (this.world.recordMessages) this.world.seen.push(body);
    const { header, blobs } = this.world.server.handle(op, unpack(body));
    const reply = pack(header, blobs);
    if (trace !== null && op !== "hello") {
      const { vault } = await testKeys();
      const asked = unpack<{ items?: { id: string; meta: string; expect: string; deleted: boolean }[] }>(body).header;
      const name = async (i: { id: string; meta: string }, kind: string) => (await vault.openJson<{ path: string; hash: string }>(`${kind}:${i.id}`, i.meta));
      if (op === "commit") {
        for (const [n, i] of asked.items!.entries()) {
          const m = await name(i, "meta");
          note(`${i.id.slice(0, 5)} ${i.deleted ? "DELETE " : ""}${m.path} ${m.hash.slice(0, 5)} on ${i.expect?.slice(0, 5)} -> ${JSON.stringify((header as { results: unknown[] }).results[n])}`);
        }
      } else if (op === "changes") {
        for (const i of (header as { entries: { id: string; meta: string; rev: string; deleted: boolean }[] }).entries) {
          const m = await name(i, "meta");
          note(`${i.id.slice(0, 5)} ${i.deleted ? "DELETED " : ""}${m.path} ${m.hash.slice(0, 5)} is ${i.rev.slice(0, 5)}`);
        }
      } else if (op === "outcome") note(JSON.stringify(header));
    }
    try {
      this.trouble("reply");
    } catch (e) {
      note("answer lost");
      throw e;
    }
    return { status: 200, body: reply, now: this.world.time };
  };

  private key = (path: string) => [...this.files.keys()].find((k) => k.toLowerCase() === path.toLowerCase());

  readonly local: Local = {
    list: async () => [...this.files].map(([path, f]): LocalFile => ({ path, mtime: f.mtime, size: f.data.length })),
    stat: async (path) => {
      const f = this.files.get(path);
      return f === undefined ? null : { path, mtime: f.mtime, size: f.data.length };
    },
    read: async (path) => {
      this.trouble("other");
      const f = this.files.get(path);
      if (f === undefined) throw new Error(`no such file: ${path}`);
      return f.data.slice();
    },
    write: async (path, data, expect, { mtime }) => {
      this.trouble("other");
      if (this.onWrite !== null && this.files.has(path)) {
        const f = this.files.get(path)!;
        const entries = (this.engine as unknown as { entries: Map<string, Entry> }).entries;
        const id = [...entries.values()].find((e) => e.localPath === path)?.id;
        const agreed = id === undefined ? null : await this.state.text(id);
        const text = (b: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
        this.onWrite(path, text(f.data), text(data), agreed && text(agreed));
      }
      // From here on in one go, as in Obsidian.
      const f = this.files.get(path);
      if (expect === null ? this.key(path) !== undefined : f === undefined || !sameBytes(f.data, expect)) return false;
      try {
        this.trouble("write");
      } catch (e) {
        // Killed, or an ordinary error such as a full disk: either way only a part got written.
        if ((e as Error).message !== "already dead") this.files.set(path, { data: data.slice(0, Math.floor(data.length * this.cut())), mtime: this.now() });
        throw e;
      }
      this.files.set(path, { data: data.slice(), mtime });
      this.world.trace?.push(`${this.name} writes ${path} ${expect === null ? "(new)" : ""}`);
      this.trouble("other");
      return true;
    },
    rename: async (from, to) => {
      this.trouble("other");
      const f = this.files.get(from);
      const there = this.key(to);
      if (f === undefined || (there !== undefined && there !== from)) throw new Error("destination exists or source missing");
      this.files.delete(from);
      this.files.set(to, f);
      this.world.trace?.push(`${this.name} moves ${from} to ${to}`);
      this.trouble("other");
    },
    remove: async (path, expect) => {
      this.trouble("other");
      const f = this.files.get(path);
      if (f === undefined || !sameBytes(f.data, expect)) return false;
      this.files.delete(path);
      this.world.trace?.push(`${this.name} removes ${path}`);
      this.trouble("other");
      return true;
    },
  };

  // What a person does.
  put(path: string, text: string | Uint8Array): void {
    this.world.time++; // no two saves happen at the same instant
    this.files.set(path, { data: typeof text === "string" ? new TextEncoder().encode(text) : text, mtime: this.now() });
  }
  text(path: string): string | null {
    const f = this.files.get(path);
    return f === undefined ? null : new TextDecoder("utf-8", { ignoreBOM: true }).decode(f.data);
  }
  async move(from: string, to: string, appIsOpen = true): Promise<void> {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
    if (!appIsOpen) return;
    this.noted = this.engine.renamed(from, to);
    await this.noted;
  }
  /** Deletes a note in the open app, which tells the plugin at once. */
  del(path: string): void {
    this.files.delete(path);
    this.noted = this.noted.catch(() => {}).then(() => this.engine.deleted(path));
    void this.noted.catch(() => {});
  }
  all(): Record<string, string> {
    return Object.fromEntries([...this.files.keys()].sort().map((p) => [p, this.text(p)!]));
  }
}

export type OldVersion = HistoryMeta & { text: string };
/** Reads the history as a device would. Pass the same `known` again to read only what is new. */
export async function history(world: World, keys?: Keys, known = new Map<number, OldVersion>()): Promise<OldVersion[]> {
  const v = (keys ?? (await testKeys())).vault;
  let before = Number.MAX_SAFE_INTEGER;
  for (let page = -1; page !== 0;) {
    const { rows } = world.server.handle("historyList", { header: { before }, blobs: [] }).header as Requests["historyList"][1];
    page = rows.length;
    for (const row of rows) {
      before = row.n;
      if (known.has(row.n)) return [...known.values()];
      const meta = await v.openJson<HistoryMeta>(`history:${row.id}`, row.meta);
      const got = world.server.handle("get", { header: { blobs: Array.from({ length: row.parts }, (_, part) => ({ id: row.blob, part })) }, blobs: [] });
      const whole = new Uint8Array(got.blobs.flatMap((b) => [...b.data]));
      known.set(row.n, { ...meta, text: new TextDecoder().decode(await v.open(`blob:${row.blob}`, whole)) });
    }
  }
  return [...known.values()];
}
export { Offline };
