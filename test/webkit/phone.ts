// Runs inside Apple's browser engine: the plugin's core with the engine's own encryption and storage.
// The notes live in a second database, so that they survive a reload as files on a phone would.
import { Cloud } from "../../src/core/cloud.ts";
import { openVault, unlock } from "../../src/core/crypto.ts";
import { Engine, type Local } from "../../src/core/engine.ts";
import { sameBytes } from "../../src/core/resolve.ts";
import { openState } from "../../src/core/state.ts";
import type { Setup } from "../../src/core/wire.ts";

interface Note { path: string; data: Uint8Array; mtime: number }
const run = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const opening = indexedDB.open("notes", 1);
opening.onupgradeneeded = () => opening.result.createObjectStore("notes", { keyPath: "path" });
const disk = await run(opening);
const notes = () => disk.transaction("notes", "readwrite").objectStore("notes");
const get = (path: string) => run<Note | undefined>(notes().get(path));

const local: Local = {
  list: async () => (await run<Note[]>(notes().getAll())).map((n) => ({ path: n.path, mtime: n.mtime, size: n.data.length })),
  stat: async (path) => { const n = await get(path); return n ? { path, mtime: n.mtime, size: n.data.length } : null; },
  read: async (path) => { const n = await get(path); if (!n) throw new Error("no such note"); return n.data; },
  write: async (path, data, expect, { mtime }) => {
    const n = await get(path);
    if (expect === null ? n !== undefined : n === undefined || !sameBytes(n.data, expect)) return false;
    await run(notes().put({ path, data, mtime }));
    return true;
  },
  rename: async (from, to) => {
    const n = await get(from);
    if (!n || (await get(to))) throw new Error("destination exists or source missing");
    await run(notes().put({ ...n, path: to }));
    await run(notes().delete(from));
  },
  remove: async (path, expect) => {
    const n = await get(path);
    if (!n || !sameBytes(n.data, expect)) return false;
    await run(notes().delete(path));
    return true;
  },
};

const enc = new TextEncoder();
const dec = new TextDecoder();
let engine: Engine;
Object.assign(window, {
  phone: {
    connect: async (password: string, setup: Setup) => {
      const t = performance.now();
      const vault = await openVault(await unlock(password, setup));
      const cloud = new Cloud(async (op, body) => {
        const r = await fetch(`/v1/${op}`, { method: "POST", body });
        return { status: r.status, body: new Uint8Array(await r.arrayBuffer()), now: Number(r.headers.get("x-now")) || null };
      });
      engine = new Engine(local, cloud, await openState("sync"), vault, setup);
      await engine.recover();
      return Math.round(performance.now() - t);
    },
    sync: () => engine.sync(),
    put: (path: string, text: string) => run(notes().put({ path, data: enc.encode(text), mtime: Date.now() })).then(() => {}),
    del: async (path: string) => { await run(notes().delete(path)); await engine.deleted(path); },
    all: async () => Object.fromEntries((await run<Note[]>(notes().getAll())).filter((n) => n.data.length < 100_000).map((n) => [n.path, dec.decode(n.data)])),
    sum: async (path: string) => { const n = await get(path); return n ? [n.data.length, n.data.reduce((a, b) => (a * 31 + b) >>> 0, 7)] : null; },
    history: async () => (await engine.history()).items.map((h) => [h.path, h.reason]),
  },
});
