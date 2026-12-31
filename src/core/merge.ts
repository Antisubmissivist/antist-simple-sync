// Three-way merge for Markdown notes. Pure, no Obsidian or Node dependency.
//
// The two sides are named `older` and `newer`, never `local` and `remote`: every device passes the
// same roles, so every device computes the same result. Who is newer is decided by the caller.
//
// Rules: edits in different places are all kept. If both sides rewrote the same sentence, the newer
// one stays and the older one is reported in `lost`. If one side removed what the other edited, the
// edit stays. Text added by both sides at the same spot is kept from both, older first.
import { align, pairChanged } from "./diff.ts";

/** A piece of the older version that is not in the merged text. */
export interface Lost { text: string; keptInstead: string }
export interface MergeResult { text: string; lost: Lost[] }

export function mergeText(base: string, older: string, newer: string): MergeResult {
  if (older === newer || older === base) return { text: newer, lost: [] };
  if (newer === base) return { text: older, lost: [] };

  const lost: Lost[] = [];
  const b = splitFrontmatter(base);
  const o = splitFrontmatter(older);
  const n = splitFrontmatter(newer);
  const eol = /\r?\n/.exec(newer)?.[0] ?? /\r?\n/.exec(older)?.[0] ?? "\n";
  const head = mergeFrontmatter(b.head, o.head, n.head, eol, lost);
  const body = joinLines(mergeLines(b.body, o.body, n.body, lost), eol);
  return { text: head !== "" && body !== "" ? withEol(head, eol) + body : head + body, lost };
}

// ---------------------------------------------------------------- generic token merge

interface Level {
  /** Two tokens with the same key are the same token. */
  key: (raw: string) => string;
  /** Both sides changed this token, to different things. */
  both: (base: string, older: string, newer: string) => string;
}

interface Side {
  raw: string[];
  /** Index in `raw` of the token each base token was kept as or turned into, or -1 if removed. */
  now: Int32Array;
  changed: Uint8Array;
  /** Indexes in `raw` of tokens added before each base token; the last entry is the end. */
  added: number[][];
}

function mergeTokens(base: string[], older: string[], newer: string[], level: Level): string[] {
  const keys = base.map(level.key);
  const o = compare(keys, older, level);
  const n = compare(keys, newer, level);
  followMoves(keys, o, n, level);
  followMoves(keys, n, o, level);
  dropSecondMove(keys, o, n, level);

  const out: string[] = [];
  for (let i = 0; i <= base.length; i++) {
    out.push(...mergeAdded(o.added[i]!.map((x) => o.raw[x]!), n.added[i]!.map((x) => n.raw[x]!), level));
    if (i === base.length) break;
    const oldRaw = o.now[i]! >= 0 ? o.raw[o.now[i]!]! : null;
    const newRaw = n.now[i]! >= 0 ? n.raw[n.now[i]!]! : null;
    if (o.changed[i] && n.changed[i]) {
      out.push(level.key(oldRaw!) === level.key(newRaw!) ? newRaw! : level.both(base[i]!, oldRaw!, newRaw!));
    } else if (o.changed[i]) out.push(oldRaw!);
    else if (n.changed[i]) out.push(newRaw!);
    else if (oldRaw !== null && newRaw !== null) out.push(newRaw !== base[i] ? newRaw : oldRaw);
  }
  return out;
}

function compare(baseKeys: string[], raw: string[], level: Level): Side {
  const keys = raw.map(level.key);
  const now = new Int32Array(baseKeys.length).fill(-1);
  const changed = new Uint8Array(baseKeys.length);

  // Tokens with words are matched first, then paired as "this became that". Blank lines and rules
  // like `---` look alike everywhere, so they only fill in afterwards and never decide the match.
  const from = range(0, baseKeys.length).filter((x) => hasWords(baseKeys[x]!));
  const to = range(0, raw.length).filter((x) => hasWords(keys[x]!));
  const exact = align(from.map((x) => baseKeys[x]!), to.map((x) => keys[x]!));
  forEachGap(exact, to.length, (p, pEnd, q, qEnd) => {
    const removed = from.slice(p, pEnd);
    const appeared = to.slice(q, qEnd);
    for (const [x, y] of pairChanged(removed.map((i) => baseKeys[i]!), appeared.map((j) => keys[j]!))) {
      now[removed[x]!] = appeared[y]!;
      changed[removed[x]!] = 1;
    }
  });
  exact.forEach((q, p) => {
    if (q !== -1) now[from[p]!] = to[q]!;
  });
  forEachGap(now.slice(), raw.length, (i, iEnd, j, jEnd) => {
    align(baseKeys.slice(i, iEnd), keys.slice(j, jEnd)).forEach((y, x) => {
      if (y !== -1) now[i + x] = j + y;
    });
  });

  const added: number[][] = Array.from({ length: baseKeys.length + 1 }, () => []);
  let slot = 0;
  const sourceOf = new Map<number, number>();
  now.forEach((j, i) => {
    if (j !== -1) sourceOf.set(j, i);
  });
  for (let j = 0; j < raw.length; j++) {
    const source = sourceOf.get(j);
    if (source === undefined) added[slot]!.push(j);
    else slot = source + 1;
  }
  return { raw, now, changed, added };
}

/** Visits every stretch between two matched items, on both sides. */
function forEachGap(
  match: Int32Array, length: number, visit: (i: number, iEnd: number, j: number, jEnd: number) => void,
): void {
  let i = 0;
  let j = 0;
  for (let x = 0; x <= match.length; x++) {
    const y = x < match.length ? match[x]! : length;
    if (y === -1) continue;
    if (x > i && y > j) visit(i, x, j, y);
    i = x + 1;
    j = y + 1;
  }
}

/** For each base token this side cut and pasted elsewhere: where the pasted copy is in `raw`. */
function findMoves(baseKeys: string[], side: Side, level: Level): Map<number, number> {
  const count = new Map<string, number>();
  for (const k of baseKeys) count.set(k, (count.get(k) ?? 0) + 1);
  const pasted = new Map<string, number>();
  for (const slot of side.added) for (const x of slot) pasted.set(level.key(side.raw[x]!), x);
  const moves = new Map<number, number>();
  baseKeys.forEach((key, i) => {
    const target = pasted.get(key);
    if (side.now[i] === -1 && target !== undefined && count.get(key) === 1 && hasWords(key)) moves.set(i, target);
  });
  return moves;
}

/** If both sides moved the same token to different places, only the newer place gets it. */
function dropSecondMove(baseKeys: string[], older: Side, newer: Side, level: Level): void {
  const newerMoves = findMoves(baseKeys, newer, level);
  for (const [i, target] of findMoves(baseKeys, older, level)) {
    if (newerMoves.has(i)) older.added = older.added.map((slot) => slot.filter((x) => x !== target));
  }
}

/** If one side moved a token and the other edited it, apply the edit at the new place. */
function followMoves(baseKeys: string[], mover: Side, editor: Side, level: Level): void {
  mover.raw = mover.raw.slice();
  for (const [i, target] of findMoves(baseKeys, mover, level)) {
    if (!editor.changed[i]) continue;
    mover.raw[target] = editor.raw[editor.now[i]!]!;
    editor.changed[i] = 0;
    editor.now[i] = -1;
  }
}

/** Both sides added text at the same spot: keep all of it, but text both added only once. */
function mergeAdded(older: string[], newer: string[], level: Level): string[] {
  if (older.length === 0) return newer;
  if (newer.length === 0) return older;
  const keyed = (side: string) => (raw: string) => {
    const k = level.key(raw);
    return isBlank(k) ? `\0${side}` : k;
  };
  const match = align(older.map(keyed("o")), newer.map(keyed("n")));
  const out: string[] = [];
  let i = 0;
  let j = 0;
  for (let x = 0; x <= older.length; x++) {
    if (x < older.length && match[x] === -1) continue;
    const y = x < older.length ? match[x]! : newer.length;
    const a = older.slice(i, x);
    const b = newer.slice(j, y);
    if (!a.every(isBlank)) out.push(...a);
    if (!b.every(isBlank) || a.every(isBlank)) out.push(...(b.length > 0 ? b : a));
    if (x < older.length) out.push(newer[y]!);
    i = x + 1;
    j = y + 1;
  }
  return out;
}

const range = (lo: number, hi: number) => Array.from({ length: hi - lo }, (_, i) => lo + i);
const isBlank = (s: string) => s.trim() === "";
const hasWords = (s: string) => /[\p{L}\p{N}]/u.test(s);

// ---------------------------------------------------------------- lines and sentences

const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const stripEol = (line: string) => line.replace(/\r?\n$/, "");
const withEol = (line: string, eol: string) => (line.endsWith("\n") ? line : line + eol);
const joinLines = (lines: string[], eol: string) =>
  lines.map((l, i) => (i < lines.length - 1 ? withEol(l, eol) : l)).join("");

function mergeLines(base: string[], older: string[], newer: string[], lost: Lost[]): string[] {
  return mergeTokens(base, older, newer, {
    key: stripEol,
    both: (b, o, n) => mergeLine(stripEol(b), stripEol(o), stripEol(n), lost) + n.slice(stripEol(n).length),
  });
}

/** Indent, quote marks, heading marks, bullet, checkbox: ticking a task must not fight with rewording it. */
const LINE_MARK = /^\s*(?:>\s?)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?)?/;

function mergeLine(base: string, older: string, newer: string, lost: Lost[]): string {
  const [bm, om, nm] = [base, older, newer].map((l) => LINE_MARK.exec(l)![0]) as [string, string, string];
  let mark = nm;
  if (nm === bm) mark = om;
  else if (om !== bm && om !== nm) lost.push({ text: older, keptInstead: newer });
  const sentences = mergeTokens(
    splitSentences(base.slice(bm.length)),
    splitSentences(older.slice(om.length)),
    splitSentences(newer.slice(nm.length)),
    {
      key: (s) => s.trim(),
      both: (_b, o, n) => {
        lost.push({ text: o.trim(), keptInstead: n.trim() });
        return n;
      },
    },
  );
  let out = "";
  for (const s of sentences) {
    const glued = out !== "" && !/^\s/.test(s) && !/\s$/.test(out) && !/[。！？][”’」』）"')\]]*$/.test(out);
    out += (glued ? " " : "") + s;
  }
  return mark + out;
}

/** Cuts after a sentence end. The pieces always join back to exactly the input. */
export function splitSentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of line.matchAll(/[。！？]+[”’」』）"')\]]*|[.!?]+[”’"')\]]*(?=\s)/g)) {
    out.push(line.slice(start, m.index + m[0].length));
    start = m.index + m[0].length;
  }
  const rest = line.slice(start);
  if (rest !== "" && isBlank(rest) && out.length > 0) out[out.length - 1] += rest;
  else if (rest !== "") out.push(rest);
  return out;
}

// ---------------------------------------------------------------- properties (YAML frontmatter)

/** `head` includes both `---` lines. It is empty when the note has no properties. */
function splitFrontmatter(text: string): { head: string; body: string[] } {
  const lines = splitLines(text);
  if (lines.length === 0 || !/^\uFEFF?---\s*$/.test(lines[0]!)) return { head: "", body: lines };
  const end = lines.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
  if (end === -1) return { head: "", body: lines };
  return { head: lines.slice(0, end + 1).join(""), body: lines.slice(end + 1) };
}

/** Property name to its lines, or null when this simple reader cannot be sure of the structure. */
function readProperties(head: string): Map<string, string[]> | null {
  const props = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of splitLines(head).slice(1, -1).map(stripEol)) {
    const key = /^("[^"]*"|'[^']*'|[^\s#"'\-[{][^:]*):(?:\s|$)/.exec(line)?.[1];
    if (key !== undefined) {
      if (props.has(key)) return null;
      current = [line];
      props.set(key, current);
    } else if (current !== null && (/^(?:\s|-\s|#)/.test(line) || line === "")) current.push(line);
    else return null;
  }
  return props;
}

function mergeFrontmatter(base: string, older: string, newer: string, eol: string, lost: Lost[]): string {
  if (older === newer || older === base) return newer;
  if (newer === base) return older;
  const [b, o, n] = [base, older, newer].map(readProperties) as [ReturnType<typeof readProperties>, ReturnType<typeof readProperties>, ReturnType<typeof readProperties>];
  if (b === null || o === null || n === null) {
    lost.push({ text: older, keptInstead: newer });
    return newer;
  }

  const order = [...n.keys()];
  let after = -1;
  for (const key of o.keys()) {
    const at = order.indexOf(key);
    if (at === -1) order.splice(++after, 0, key);
    else after = at;
  }
  const lines: string[] = [];
  for (const key of order) lines.push(...mergeProperty(b.get(key), o.get(key), n.get(key), lost));
  if (lines.length === 0 && (older === "" || newer === "")) return "";
  const shell = newer !== "" ? newer : older;
  const open = splitLines(shell)[0]!;
  const close = splitLines(shell).at(-1)!;
  return open + lines.map((l) => l + eol).join("") + close;
}

function mergeProperty(
  base: string[] | undefined, older: string[] | undefined, newer: string[] | undefined, lost: Lost[],
): string[] {
  const same = (x?: string[], y?: string[]) => x?.join("\n") === y?.join("\n");
  if (same(older, newer) || same(older, base)) return newer ?? [];
  if (same(newer, base)) return older ?? [];
  if (older === undefined) return newer!;
  if (newer === undefined) return older;

  const list = mergeList(base ?? [newer[0]!], older, newer, lost);
  if (list !== null) return list;
  lost.push({ text: older.join("\n"), keptInstead: newer.join("\n") });
  return newer;
}

/** Tags and other one-item-per-line lists: keep what each side added, drop what each side removed. */
function mergeList(base: string[], older: string[], newer: string[], lost: Lost[]): string[] | null {
  const all = [base, older, newer];
  const items = all.flatMap((p) => p.slice(1));
  const indent = /^\s*/.exec(items[0] ?? "")![0];
  const isItem = (l: string) => l.startsWith(`${indent}- `) && !/^- [^"'\s][^"']*:(\s|$)/.test(l.trim());
  if (!all.every((p) => /:\s*$/.test(p[0]!)) || !items.every(isItem)) return null;
  const merged = mergeTokens(base.slice(1), older.slice(1), newer.slice(1), {
    key: (s) => s.trim(),
    both: (_b, o, n) => {
      lost.push({ text: o.trim(), keptInstead: n.trim() });
      return n;
    },
  });
  const seen = new Set<string>();
  return [newer[0]!, ...merged.filter((l) => !seen.has(l.trim()) && seen.add(l.trim()))];
}
