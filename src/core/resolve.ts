// Decides what one file should become when both sides may have touched it. Pure.
import { type Lost, mergeText } from "./merge.ts";

export interface Versions {
  path: string;
  /** Content at the last successful sync, or null if this file was never synced. */
  base: Uint8Array | null;
  /** Current content on each side, or null if the file is not there. */
  older: Uint8Array | null;
  newer: Uint8Array | null;
}

export interface Resolution {
  /** What both sides should hold, or null if the file should be gone. */
  content: Uint8Array | null;
  /** Full versions that must be safely in the history before anything is overwritten or deleted. */
  toHistory: Uint8Array[];
  /** The exact pieces that were replaced, for showing to the user. */
  lost: Lost[];
}

export function resolveFile({ path, base, older, newer }: Versions): Resolution {
  const keep = (content: Uint8Array | null, ...toHistory: Uint8Array[]): Resolution => ({ content, toHistory, lost: [] });

  if (older === null || newer === null) {
    const left = older ?? newer;
    if (left === null) return keep(null);
    // Gone on one side. Only a file nobody touched since the last sync may be deleted.
    return base !== null && sameBytes(left, base) ? keep(null, left) : keep(left);
  }
  if (sameBytes(older, newer)) return keep(newer);
  if (base === null) return keep(newer, older);
  if (sameBytes(older, base)) return keep(newer);
  if (sameBytes(newer, base)) return keep(older);

  const texts = isText(path) ? [base, older, newer].map(decode) : [null];
  if (texts.includes(null) || texts.some((t) => isDrawing(t!))) return keep(newer, older);
  const [b, o, n] = texts as [string, string, string];
  const { text, lost } = mergeText(b, o, n);
  return { content: new TextEncoder().encode(text), toHistory: lost.length > 0 ? [older] : [], lost };
}

/** Files that can be merged line by line. Everything else is kept whole. */
export const isText = (path: string) => /\.(?:md|txt)$/i.test(path) && !/\.excalidraw\.md$/i.test(path);

/** Drawings stored inside a note: a mix of two of them would be neither, and not even open. */
const isDrawing = (text: string) => /^---\r?\n[\s\S]*?^excalidraw-plugin:/m.test(text) || /^```compressed-json/m.test(text);

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Null when the bytes are not valid UTF-8 text: such a file must never be merged as text. */
function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
