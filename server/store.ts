// What the cloud does: keep encrypted pieces, number every change, and refuse any change that was
// based on an outdated version. It cannot read notes, names or the password.
import {
  type Bytes, type CommitResult, HISTORY_PAGE, MESSAGE_SIZE, type Message, type Op, type Requests, type WireCommit,
  type WireEntry, type WireHistoryRow, type WireKeep, revOf,
  type Setup,
} from "../src/core/wire.ts";

type Value = string | number | null | Uint8Array;
export interface Sql {
  run<T = Record<string, never>>(query: string, ...params: Value[]): T[];
  /** All or nothing. */
  transaction<T>(work: () => T): T;
}

const PAGE = 1000;
const DAY = 24 * 3600_000;
const STAGED_FOR = DAY;
const SNAPSHOT_FOR = 90 * DAY;

type Handler<K extends Op> = (header: Requests[K][0], blobs: Bytes[]) => Requests[K][1] | Message<Requests[K][1]>;
interface EntryRow { id: string; seq: number; rev: string; pathKey: string; meta: string; blob: string | null; parts: number; deleted: number }

/** Answered with the status 409. */
export class Moved extends Error {}

export class Store {
  private readonly sql: Sql;
  private readonly now: () => number;

  constructor(sql: Sql, now: () => number = Date.now) {
    this.sql = sql;
    this.now = now;
    sql.run("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.run(`CREATE TABLE IF NOT EXISTS entry (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, rev TEXT NOT NULL, pathKey TEXT NOT NULL,
      meta TEXT NOT NULL, blob TEXT, parts INTEGER NOT NULL, deleted INTEGER NOT NULL)`);
    sql.run("CREATE INDEX IF NOT EXISTS entrySeq ON entry (seq)");
    sql.run("CREATE INDEX IF NOT EXISTS entryPath ON entry (pathKey)");
    // To see at once whether a replaced content is still in use, however many notes there are.
    sql.run("CREATE INDEX IF NOT EXISTS entryBlob ON entry (blob)");
    sql.run("CREATE TABLE IF NOT EXISTS blob (id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part))");
    sql.run("CREATE TABLE IF NOT EXISTS staged (blob TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.run(`CREATE TABLE IF NOT EXISTS history (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      at INTEGER NOT NULL, meta TEXT NOT NULL, blob TEXT NOT NULL, parts INTEGER NOT NULL, until INTEGER)`);
    sql.run("CREATE INDEX IF NOT EXISTS historyUntil ON history (until) WHERE until IS NOT NULL");
    // Every commit with its answer. `seq` is the last change it made, or null if it made none.
    sql.run("CREATE TABLE IF NOT EXISTS done (id TEXT PRIMARY KEY, seq INTEGER, results TEXT NOT NULL)");
    sql.run("CREATE INDEX IF NOT EXISTS doneSeq ON done (seq)");
    sql.run("CREATE INDEX IF NOT EXISTS historyBlob ON history (blob)");
    sql.run("INSERT OR IGNORE INTO kv VALUES ('vaultId', ?)", crypto.randomUUID());
    sql.run("INSERT OR IGNORE INTO kv VALUES ('seq', '0')");
  }

  handle(op: string, message: Message<unknown>): Message<unknown> {
    const handler = Object.hasOwn(this.handlers, op) ? this.handlers[op as Op] : undefined;
    if (handler === undefined) throw new Error("unknown operation");
    // Without the key that belongs to them, notes stored now could never be opened by a new device.
    if (op !== "hello" && op !== "setup" && this.get("setup") === null) throw new Error("no password was set up yet");
    const result = this.sql.transaction(() => (handler as Handler<Op>)(message.header as never, message.blobs));
    return "blobs" in result ? (result as Message<unknown>) : { header: result, blobs: [] };
  }

  private readonly handlers: { [K in Op]: Handler<K> } = {
    hello: ({ marks }) => {
      const setup = this.get("setup");
      const known = marks.every((id) => this.sql.run("SELECT 1 FROM done WHERE id = ? AND seq IS NOT NULL", id).length > 0);
      return { setup: setup === null ? null : (JSON.parse(setup) as Setup), seq: this.seq(), vaultId: this.get("vaultId")!, known, notes: Number(this.get("notes") ?? 0), moved: this.get("moved") };
    },

    move: ({ to, seq, blob }, blobs) => {
      if ((seq !== null && seq !== this.seq()) || (to !== null && this.holder() !== null)) return { ok: false };
      this.saveBlobs(blobs);
      if (blob !== undefined) this.sql.run("DELETE FROM staged WHERE blob = ?", blob);
      if (to === null) this.sql.run("DELETE FROM kv WHERE key = 'moved'");
      else this.sql.run("INSERT OR REPLACE INTO kv VALUES ('moved', ?)", to);
      return { ok: true };
    },

    hold: ({ by, for: time }) => {
      const holder = this.holder();
      if (this.get("moved") !== null || (holder !== null && holder !== by)) return { ok: false };
      this.sql.run("INSERT OR REPLACE INTO kv VALUES ('held', ?)", JSON.stringify({ by, until: this.now() + time }));
      return { ok: true };
    },

    // The first device wins. A second one gets the existing setup back and must unlock that.
    setup: ({ setup }) => {
      this.sql.run("INSERT OR IGNORE INTO kv VALUES ('setup', ?)", JSON.stringify(setup));
      return { setup: JSON.parse(this.get("setup")!) as Setup };
    },

    changes: ({ since }) => {
      const rows = this.sql.run<EntryRow>("SELECT * FROM entry WHERE seq > ? ORDER BY seq LIMIT ?", since, PAGE);
      const entries: WireEntry[] = rows.map(({ id, seq, rev, meta, blob, parts, deleted }) => ({ id, seq, rev, meta, blob, parts, deleted: deleted === 1 }));
      const seq = this.seq();
      const mark = this.sql.run<{ id: string }>("SELECT id FROM done WHERE seq = ?", seq)[0]?.id ?? null;
      return { entries, seq, mark, more: rows.length === PAGE };
    },

    put: ({ part }, blobs) => {
      this.sql.run("INSERT OR IGNORE INTO staged VALUES (?, ?)", blobs[0]!.id, this.now());
      this.saveBlobs(blobs, part);
      for (const { blob } of this.sql.run<{ blob: string }>("SELECT blob FROM staged WHERE at < ?", this.now() - STAGED_FOR)) {
        this.sql.run("DELETE FROM staged WHERE blob = ?", blob);
        this.dropUnused(blob);
      }
      return {};
    },

    commit: ({ id, items, stay }, blobs) => {
      const before = this.outcome(id);
      if (before !== null) return { results: before.length > 0 ? before : items.map(() => ({ ok: false, reason: "cancelled" })) };
      this.refuseIfMoved(stay);
      this.saveBlobs(blobs);
      const results = this.commit(id, items);
      const last = results.reduce<number | null>((n, r) => (r.ok ? r.seq : n), null);
      this.sql.run("INSERT INTO done VALUES (?, ?, ?)", id, last, JSON.stringify(results));
      // Content that arrived with a refused change is of no use to anyone.
      items.forEach((item, i) => {
        if (!results[i]!.ok && item.blob !== null) this.dropUnused(item.blob);
      });
      for (const old of this.sql.run<{ n: number; blob: string }>("SELECT n, blob FROM history WHERE until IS NOT NULL AND until < ? LIMIT 20", this.now())) {
        this.sql.run("DELETE FROM history WHERE n = ?", old.n);
        this.dropUnused(old.blob);
      }
      return { results };
    },

    outcome: ({ id }) => {
      const results = this.outcome(id);
      // Should it still be on its way, it must not take effect after the device was told it did not.
      if (results === null) this.sql.run("INSERT INTO done VALUES (?, NULL, '[]')", id);
      return { results: results !== null && results.length > 0 ? results : null };
    },

    history: ({ items, stay }, blobs) => {
      this.refuseIfMoved(stay);
      this.saveBlobs(blobs);
      const missing: string[] = [];
      for (const item of items) {
        if (!this.complete(item.blob, item.parts)) {
          missing.push(item.id);
          continue;
        }
        this.keep(item, item.blob, item.parts);
        this.sql.run("DELETE FROM staged WHERE blob = ?", item.blob);
        this.dropUnused(item.blob); // when this very version was already saved before
      }
      return { missing };
    },

    get: ({ blobs }) => {
      const out: Bytes[] = [];
      const missing: string[] = [];
      let size = 0;
      for (const { id, part } of blobs) {
        const row = this.sql.run<{ data: Uint8Array }>("SELECT data FROM blob WHERE id = ? AND part = ?", id, part)[0];
        if (row === undefined) {
          missing.push(id);
          continue;
        }
        if (out.length > 0 && size + row.data.length > MESSAGE_SIZE) break;
        size += row.data.length;
        out.push({ id, data: row.data });
      }
      return { header: { missing }, blobs: out };
    },

    historyList: ({ before }) => ({
      rows: this.sql.run<WireHistoryRow>("SELECT n, id, at, meta, blob, parts FROM history WHERE n < ? ORDER BY n DESC LIMIT ?", before, HISTORY_PAGE),
    }),
  };

  private holder(): string | null {
    const held = JSON.parse(this.get("held") ?? "null") as { by: string; until: number } | null;
    return held !== null && held.until > this.now() ? held.by : null;
  }

  /** A device that does not know better must not go on here alone, while all others are in the other vault. */
  private refuseIfMoved(stay = false): void {
    if (!stay && this.get("moved") !== null) throw new Moved("these notes are in another vault now");
  }

  private outcome(id: string): CommitResult[] | null {
    const row = this.sql.run<{ results: string }>("SELECT results FROM done WHERE id = ?", id)[0];
    return row === undefined ? null : (JSON.parse(row.results) as CommitResult[]);
  }

  /**
   * The same version on the same day is stored once and moves to the top when it comes up again.
   * Once it is there to stay, it does not become temporary again.
   */
  private keep({ id, meta, temporary }: WireKeep, blob: string, parts: number): void {
    this.sql.run(`INSERT INTO history (id, at, meta, blob, parts, until) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET n = (SELECT MAX(n) + 1 FROM history), at = excluded.at,
        meta = CASE WHEN history.until IS NULL AND excluded.until IS NOT NULL THEN history.meta ELSE excluded.meta END,
        until = CASE WHEN history.until IS NULL OR excluded.until IS NULL THEN NULL ELSE excluded.until END`,
    id, this.now(), meta, blob, parts, temporary ? this.now() + SNAPSHOT_FOR : null);
  }

  private commit(commit: string, items: WireCommit[]): CommitResult[] {
    const results: (CommitResult | null)[] = items.map((item) => {
      const current = this.entry(item.id);
      if ((current?.rev ?? null) !== item.expect) return { ok: false, reason: "rev" };
      const hasContent = item.blob === null ? item.deleted || current?.blob != null : this.complete(item.blob, item.parts);
      return hasContent ? null : { ok: false, reason: "blob" };
    });

    // Two live notes may not share a path. Changes in one message count together, so names can be swapped.
    const accepted = () => items.filter((_, i) => results[i] === null);
    for (let settled = false; !settled;) {
      settled = true;
      const going = new Map(accepted().map((item) => [item.id, item]));
      items.forEach((item, i) => {
        if (results[i] !== null || item.deleted) return;
        const stored = this.sql.run<{ id: string }>("SELECT id FROM entry WHERE pathKey = ? AND deleted = 0", item.pathKey);
        const taken = stored.some(({ id }) => id !== item.id && !going.has(id))
          || [...going.values()].some((other) => other.id !== item.id && !other.deleted && other.pathKey === item.pathKey);
        if (!taken) return;
        results[i] = { ok: false, reason: "path" };
        going.delete(item.id);
        settled = false;
      });
    }

    let seq = this.seq();
    let notes = Number(this.get("notes") ?? 0);
    items.forEach((item, i) => {
      if (results[i] !== null) return;
      const current = this.entry(item.id);
      const oldBlob = current?.blob ?? null;
      if (item.keep !== undefined && oldBlob !== null) this.keep(item.keep, oldBlob, current!.parts);
      const blob = item.deleted ? null : item.blob ?? oldBlob;
      const parts = item.deleted ? 0 : item.blob === null ? current!.parts : item.parts;
      notes += (item.deleted ? 0 : 1) - (current !== undefined && current.deleted === 0 ? 1 : 0);
      this.sql.run("INSERT OR REPLACE INTO entry VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        item.id, ++seq, revOf(commit, i), item.pathKey, item.meta, blob, parts, item.deleted ? 1 : 0);
      if (item.blob !== null) this.sql.run("DELETE FROM staged WHERE blob = ?", item.blob);
      if (oldBlob !== null && oldBlob !== blob) this.dropUnused(oldBlob);
      results[i] = { ok: true, seq };
    });
    this.sql.run("UPDATE kv SET value = ? WHERE key = 'seq'", String(seq));
    this.sql.run("INSERT OR REPLACE INTO kv VALUES ('notes', ?)", String(notes));
    return results as CommitResult[];
  }

  private saveBlobs(blobs: Bytes[], part = 0): void {
    for (const { id, data } of blobs) this.sql.run("INSERT OR REPLACE INTO blob VALUES (?, ?, ?)", id, part, data);
  }

  private complete(blob: string, parts: number): boolean {
    const [row] = this.sql.run<{ n: number }>("SELECT COUNT(*) AS n FROM blob WHERE id = ?", blob);
    return parts > 0 && row!.n === parts;
  }

  /** Deletes content only when no note, no history item and no upload in progress refers to it. */
  private dropUnused(blob: string): void {
    this.sql.run(`DELETE FROM blob WHERE id = ?1
      AND NOT EXISTS (SELECT 1 FROM history WHERE blob = ?1)
      AND NOT EXISTS (SELECT 1 FROM staged WHERE blob = ?1)
      AND NOT EXISTS (SELECT 1 FROM entry WHERE blob = ?1)`, blob);
  }

  private entry(id: string): EntryRow | undefined {
    return this.sql.run<EntryRow>("SELECT * FROM entry WHERE id = ?", id)[0];
  }
  private get(key: string): string | null {
    return this.sql.run<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)[0]?.value ?? null;
  }
  private seq(): number {
    return Number(this.get("seq"));
  }
}
