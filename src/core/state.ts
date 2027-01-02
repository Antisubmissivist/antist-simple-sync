// What this device remembers between syncs. Kept in IndexedDB, outside the notes folder, so no
// other sync tool can copy one device's memory onto another.

/** One state of one note, as both sides know it. */
export interface Version {
  /** Unique name of this version in the cloud. */
  rev: string;
  path: string;
  hash: string;
  size: number;
  /** When a person last changed it, in server time. */
  editedAt: number;
  ctime: number;
  blob: string | null;
  parts: number;
  deleted: boolean;
}

export interface Entry {
  id: string;
  /** Where the note is on this device, or null if it is not here. */
  localPath: string | null;
  /** The last version this device and the cloud agreed on. */
  base: Version | null;
  /** A newer version in the cloud that has not been applied here yet. */
  remote: Version | null;
  /** The file's time and size when its content was last known to equal `base`. */
  stat: { mtime: number; size: number } | null;
  /** Set just before the sync renames the file, in case the app dies between the two steps. */
  movingTo?: string;
  /** The time of the file that is being renamed, to recognize it at either place. */
  movingTime?: number;
  /** When a version of this note last went into the history, so that long sessions leave snapshots. */
  keptAt?: number;
  /** The version in the cloud that a merge has already put into the history. */
  keptRev?: string;
}

/** A commit that is on its way. Kept until its answer is known, however long that takes. */
export interface Sent {
  id: string;
  items: { entry: string; file: { path: string; mtime: number; size: number }; version: Version; text: Uint8Array | null; keptAt: number; deletion?: string }[];
}

/** Written before a note is overwritten, so a write cut off halfway can be finished. */
export interface Unfinished {
  path: string;
  before: string | null;
  after: string;
  content: Uint8Array;
  /** What to remember once the note really has the new content, if `was` is still the agreed version. */
  then?: { entry: Entry; text: Uint8Array | null; was: string | null };
  /** What was found in the file when it could not be completed, to tell later edits from the damage. */
  torn?: Uint8Array;
}

export interface Change {
  put?: Entry[];
  drop?: string[];
  /** Agreed text of mergeable notes, needed to see what each side changed. */
  texts?: [id: string, text: Uint8Array | null][];
  values?: Record<string, unknown>;
  begin?: Unfinished;
  finish?: string;
  /** Forgets everything before, or with "notes" everything but the texts. */
  reset?: boolean | "notes";
}

export interface State {
  entries(): Promise<Entry[]>;
  text(id: string): Promise<Uint8Array | null>;
  value<T>(key: string): Promise<T | undefined>;
  unfinished(): Promise<Unfinished[]>;
  /** All parts of one change are stored together or not at all. */
  save(change: Change): Promise<void>;
}

const STORES = ["entries", "texts", "values", "unfinished"] as const;

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("the sync memory gave no answer"));
});

/** The device's memory cannot be reached, and opening it anew did not help. Restarting the app does. */
export class MemoryLost extends Error {}

export async function openState(name: string, idb: IDBFactory = indexedDB): Promise<State & { close(): void }> {
  let closed = false;
  let connection: Promise<IDBDatabase> | null = null;
  const connect = () => (connection ??= (async () => {
    const opening = idb.open(name, 1);
    opening.onupgradeneeded = () => {
      for (const store of STORES) opening.result.createObjectStore(store);
    };
    const db = await done(opening);
    db.onclose = () => {
      connection = null;
    };
    return db;
  })().catch((e) => {
    connection = null; // so that the next use tries again
    throw new NotOpened(String(e));
  }));

  /**
   * iPhones cut the connection while the app is in the background, and only the next use shows it.
   * Every job here is one transaction, done completely or not at all, so it can simply be repeated.
   */
  const use = async <T>(job: (db: IDBDatabase) => Promise<T>): Promise<T> => {
    if (closed) throw new Error("the sync memory was closed");
    try {
      return await job(await connect());
    } catch (e) {
      if (closed || !isConnectionLost(e)) throw e;
      connection = null;
    }
    try {
      return await job(await connect());
    } catch (e) {
      connection = null;
      throw isConnectionLost(e) ? new MemoryLost(String(e)) : e;
    }
  };
  const read = <T>(store: (typeof STORES)[number], get: (s: IDBObjectStore) => IDBRequest) =>
    use((db) => done(get(db.transaction(store).objectStore(store))) as Promise<T>);

  await use(async () => {});
  return {
    close: () => {
      closed = true;
      void connection?.then((db) => db.close()).catch(() => {});
    },
    entries: () => read("entries", (s) => s.getAll()),
    text: async (id) => (await read<Uint8Array | undefined>("texts", (s) => s.get(id))) ?? null,
    value: (key) => read("values", (s) => s.get(key)),
    unfinished: () => read("unfinished", (s) => s.getAll()),
    save: (change) => use((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([...STORES], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("could not save sync memory"));
      const [entries, texts, values, unfinished] = STORES.map((s) => tx.objectStore(s)) as [IDBObjectStore, IDBObjectStore, IDBObjectStore, IDBObjectStore];
      // Unfinished writes stay: they may hold the only full copy of a note.
      if (change.reset) for (const s of change.reset === "notes" ? [entries, values] : [entries, texts, values]) s.clear();
      for (const e of change.put ?? []) entries.put(e, e.id);
      for (const id of change.drop ?? []) {
        entries.delete(id);
        texts.delete(id);
      }
      for (const [id, text] of change.texts ?? []) text === null ? texts.delete(id) : texts.put(text, id);
      for (const [key, value] of Object.entries(change.values ?? {})) values.put(value, key);
      if (change.begin) unfinished.put(change.begin, change.begin.path);
      if (change.finish !== undefined) unfinished.delete(change.finish);
    })),
  };
}

class NotOpened extends Error {}

const isConnectionLost = (e: unknown) => {
  if (e instanceof NotOpened) return true;
  const { name, message } = e as Error;
  return name === "InvalidStateError" || name === "UnknownError" || /connection.*(lost|closing|closed)/i.test(message);
};
