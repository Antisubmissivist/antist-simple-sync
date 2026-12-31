// Sequence alignment on string keys. Pure, no Obsidian or Node dependency.

/** Largest gap (rows * columns) aligned exactly; bigger gaps without unique anchors are left unmatched. */
const MAX_LCS_CELLS = 4_000_000;

/** For every index of `a`, the index in `b` it is matched to, or -1. Matches never cross. */
export function align(a: readonly string[], b: readonly string[]): Int32Array {
  const match = new Int32Array(a.length).fill(-1);
  const stack: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (stack.length > 0) {
    let [aLo, aHi, bLo, bHi] = stack.pop()!;
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) match[aLo++] = bLo++;
    while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) match[--aHi] = --bHi;
    if (aLo === aHi || bLo === bHi) continue;

    const anchors = uniqueAnchors(a, aLo, aHi, b, bLo, bHi);
    if (anchors.length === 0) {
      lcs(a, aLo, aHi, b, bLo, bHi, match);
      continue;
    }
    let prevA = aLo;
    let prevB = bLo;
    for (const [i, j] of anchors) {
      match[i] = j;
      stack.push([prevA, i, prevB, j]);
      prevA = i + 1;
      prevB = j + 1;
    }
    stack.push([prevA, aHi, prevB, bHi]);
  }
  return match;
}

/** Keys that occur exactly once on both sides, reduced to the longest run that keeps its order. */
function uniqueAnchors(
  a: readonly string[], aLo: number, aHi: number,
  b: readonly string[], bLo: number, bHi: number,
): [number, number][] {
  const inA = uniquePositions(a, aLo, aHi);
  const inB = uniquePositions(b, bLo, bHi);
  const pairs: [number, number][] = [];
  for (const [key, i] of inA) {
    const j = inB.get(key);
    if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]);
  }
  // Map iteration follows first occurrence, so `pairs` is already ascending in i.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < pairs[p]![1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[p] = tails[lo - 1]!;
    tails[lo] = p;
  }
  const out: [number, number][] = [];
  for (let p = tails.length > 0 ? tails[tails.length - 1]! : -1; p >= 0; p = prev[p]!) out.push(pairs[p]!);
  return out.reverse();
}

function uniquePositions(s: readonly string[], lo: number, hi: number): Map<string, number> {
  const seen = new Map<string, number>();
  for (let i = lo; i < hi; i++) seen.set(s[i]!, seen.has(s[i]!) ? -1 : i);
  return seen;
}

function lcs(
  a: readonly string[], aLo: number, aHi: number,
  b: readonly string[], bLo: number, bHi: number,
  match: Int32Array,
): void {
  const n = aHi - aLo;
  const m = bHi - bLo;
  if (n * m > MAX_LCS_CELLS) return;
  const width = m + 1;
  const len = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * width + j] = a[aLo + i] === b[bLo + j]
        ? len[(i + 1) * width + j + 1]! + 1
        : Math.max(len[(i + 1) * width + j]!, len[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[aLo + i] === b[bLo + j]) match[aLo + i++] = bLo + j++;
    else if (len[(i + 1) * width + j]! >= len[i * width + j + 1]!) i++;
    else j++;
  }
}

/** Largest gap for which changed items are paired by how alike they are; beyond it they pair in order. */
const MAX_PAIR_CELLS = 10_000;

/**
 * Pairs removed items with added items inside one changed gap, so "this line became that line"
 * can be told apart from "this line went away and an unrelated one appeared".
 */
export function pairChanged(removed: readonly string[], added: readonly string[]): [number, number][] {
  const n = removed.length;
  const m = added.length;
  if (n === 0 || m === 0) return [];
  if (n * m === 1 || n * m > MAX_PAIR_CELLS) {
    return Array.from({ length: Math.min(n, m) }, (_, i) => [i, i]);
  }
  const ga = removed.map(bigrams);
  const gb = added.map(bigrams);
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  const score = new Float64Array(n * m);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      // Cubed so that one clear match outweighs several vague ones. The small constant makes
      // pairing two unlike items better than pairing neither.
      const s = 0.01 + (continues(removed[i]!, added[j]!) ? 0.95 : similarity(ga[i]!, gb[j]!)) ** 3;
      score[i * m + j] = s;
      best[i * width + j] = Math.max(
        best[(i + 1) * width + j]!, best[i * width + j + 1]!, best[(i + 1) * width + j + 1]! + s,
      );
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const here = best[i * width + j]!;
    if (here === best[(i + 1) * width + j + 1]! + score[i * m + j]!) pairs.push([i++, j++]);
    else if (here === best[(i + 1) * width + j]!) i++;
    else j++;
  }
  return pairs;
}

/** How many of the different words in `before` are still somewhere in `after`, from 0 to 1. */
export function kept(before: string, after: string): number {
  const [a, b] = [vocabulary(before), vocabulary(after)];
  if (a.size === 0) return 1;
  let still = 0;
  for (const word of a) if (b.has(word)) still++;
  return still / a.size;
}

/** Words, and for Chinese and Japanese, which have no spaces, pairs of neighbouring characters. */
function vocabulary(text: string): Set<string> {
  const out = new Set<string>();
  for (const [run] of text.matchAll(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+|[\p{L}\p{N}]+/gu)) {
    if (!/^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]{2}/u.test(run)) out.add(run);
    else for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

/** Someone went on writing at the end of the line, however short it was before. */
function continues(before: string, after: string): boolean {
  const start = before.trimEnd();
  return start.trim().length >= 2 && after.length > before.length && after.startsWith(start);
}

interface Grams { counts: Map<string, number>; total: number }

function bigrams(text: string): Grams {
  const counts = new Map<string, number>();
  const s = text.trim();
  if (s.length === 1) counts.set(s, 1);
  for (let i = 0; i + 1 < s.length; i++) {
    const g = s.slice(i, i + 2);
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  return { counts, total: Math.max(s.length - 1, s.length === 1 ? 1 : 0) };
}

function similarity(a: Grams, b: Grams): number {
  if (a.total === 0 || b.total === 0) return a.total === b.total ? 1 : 0;
  const [small, large] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let shared = 0;
  for (const [g, count] of small.counts) shared += Math.min(count, large.counts.get(g) ?? 0);
  const alike = (2 * shared) / (a.total + b.total);
  // Writing more onto a line leaves the old text whole inside the new one: that is the same line.
  const least = Math.min(a.total, b.total);
  return least >= 8 ? Math.max(alike, 0.9 * (shared / least)) : alike;
}
