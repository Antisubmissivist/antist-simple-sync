// The one message format used in both directions: a JSON header followed by raw bytes.
// Everything private inside it is already encrypted; the server only ever sees this.

export interface Setup { salt: string; iterations: number; wrappedKey: string }

export interface WireEntry {
  id: string;
  /** Position in the list of all changes. */
  seq: number;
  /** Unique name of this version. Unlike `seq`, never used twice, not even by a restored cloud. */
  rev: string;
  /** Encrypted name, hash and times. */
  meta: string;
  blob: string | null;
  parts: number;
  deleted: boolean;
}

/** Keep the version that this commit replaces, in the same transaction that replaces it. */
export interface WireKeep {
  id: string;
  meta: string;
  /** Just a snapshot from an earlier day: may be thrown away after a few months. */
  temporary: boolean;
}

export interface WireCommit {
  id: string;
  /** The `rev` this change was based on; null means the entry must not exist yet. */
  expect: string | null;
  pathKey: string;
  meta: string;
  /** Null when deleted, or to leave the stored content as it is. */
  blob: string | null;
  parts: number;
  deleted: boolean;
  keep?: WireKeep;
}
export type CommitResult = { ok: true; seq: number } | { ok: false; reason: "rev" | "path" | "blob" | "cancelled" };
/** Both sides can work this out, so a version has a name even before the answer arrives. */
export const revOf = (commit: string, index: number) => `${commit}:${index}`;

/** `blob` may also be content the cloud already has. */
export interface WireHistory extends WireKeep { blob: string; parts: number }
/** `n` counts up with every saved item, so it also serves to page backwards. */
export interface WireHistoryRow { n: number; at: number; id: string; meta: string; blob: string; parts: number }

export interface Requests {
  /** `marks` are commits the device relies on; `known` is false if this cloud never saw one of them. */
  /** `moved`, if its notes were put into another vault, says where; only its own devices can read that. */
  hello: [{ marks: string[] }, { setup: Setup | null; seq: number; vaultId: string; known: boolean; notes: number; moved?: string | null }];
  /** Only if nothing was changed since `seq`. From then on nothing can be, without `stay`. Null takes it back. `blob` is content to be kept with it. */
  move: [{ to: string | null; seq: number | null; blob?: string }, { ok: boolean }];
  /**
   * Another vault is being put into this one, by `by`, for so many milliseconds: meanwhile this one cannot be
   * given up itself. Two vaults that lead to each other would lock everybody out. Zero ends it.
   */
  hold: [{ by: string; for: number }, { ok: boolean }];
  setup: [{ setup: Setup }, { setup: Setup }];
  changes: [{ since: number }, { entries: WireEntry[]; seq: number; mark: string | null; more: boolean }];
  put: [{ part: number }, Record<string, never>];
  /** Sending the same commit again has no effect and gives the same answer. */
  commit: [{ id: string; items: WireCommit[]; stay?: boolean }, { results: CommitResult[] }];
  /** What became of a commit whose answer was lost. Null: it never arrived, and never will count. */
  outcome: [{ id: string }, { results: CommitResult[] | null }];
  history: [{ items: WireHistory[]; stay?: boolean }, { missing: string[] }];
  get: [{ blobs: { id: string; part: number }[] }, { missing: string[] }];
  historyList: [{ before: number }, { rows: WireHistoryRow[] }];
}
export type Op = keyof Requests;

export interface Bytes { id: string; data: Uint8Array }
export interface Message<H> { header: H; blobs: Bytes[] }

/** A blob is cut into parts of this size, because one stored row has a size limit. */
export const PART_SIZE = 1_500_000;
/** Aim for messages no larger than this. */
export const MESSAGE_SIZE = 2_000_000;
export const MESSAGE_ITEMS = 200;
export const HISTORY_PAGE = 200;

export function pack<H>(header: H, blobs: Bytes[] = []): Uint8Array<ArrayBuffer> {
  const head = new TextEncoder().encode(
    JSON.stringify({ header, blobs: blobs.map((b) => ({ id: b.id, size: b.data.length })) }),
  );
  const out = new Uint8Array(4 + head.length + blobs.reduce((n, b) => n + b.data.length, 0));
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  let at = 4 + head.length;
  for (const b of blobs) {
    out.set(b.data, at);
    at += b.data.length;
  }
  return out;
}

/** Throws on a cut-off or garbled message, so half an answer is never taken for a whole one. */
export function unpack<H>(bytes: Uint8Array): Message<H> {
  if (bytes.length < 4) throw new Error("message too short");
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (4 + size > bytes.length) throw new Error("message cut off");
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + size))) as {
    header: H; blobs: { id: string; size: number }[];
  };
  let at = 4 + size;
  const blobs = head.blobs.map(({ id, size: n }) => ({ id, data: bytes.slice(at, (at += n)) }));
  if (at !== bytes.length) throw new Error("message cut off");
  return { header: head.header, blobs };
}
