// Random notes in which every word is unique, so that each word can be followed.

export function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}
export type Rng = ReturnType<typeof rng>;

let wordId = 0;
export const likeness = { alike: false };
/** Alike words (`词123号`, `词124号`) make every line resemble every other, the hardest case for matching. */
export function word(r: Rng): string {
  const id = wordId++;
  if (likeness.alike) return r.chance(0.5) ? `词${id}号` : `w${id}q`;
  const mixed = (id * 7_368_787 + 12_345) % 16_777_213; // prime modulus: distinct ids give distinct words
  if (r.chance(0.5)) return `词${String.fromCharCode(0x5400 + (mixed >> 12), 0x6400 + (mixed & 4095))}号`;
  return `w${mixed.toString(16).padStart(6, "0")}q`;
}
export const words = (s: string) => s.match(/词(?:\d+|[\u5400-\u63ff][\u6400-\u73ff])号|w[0-9a-f]+q/g) ?? [];
const sentence = (r: Rng) =>
  Array.from({ length: 1 + r.int(5) }, () => word(r)).join(" ") + ["。", ". ", "", "！"][r.int(4)]!;
function line(r: Rng): string {
  if (r.chance(0.25)) return "";
  const mark = ["", "", "", "- ", "- [ ] ", "\t- ", "## ", "> ", "1. "][r.int(9)]!;
  return mark + Array.from({ length: 1 + r.int(4) }, () => sentence(r)).join("");
}
export function note(r: Rng): string {
  const eol = r.chance(0.2) ? "\r\n" : "\n";
  const body = Array.from({ length: r.int(14) }, () => line(r)).join(eol) + (r.chance(0.6) ? eol : "");
  if (!r.chance(0.3)) return body;
  const tags = Array.from({ length: r.int(4) }, () => `  - ${word(r)}${eol}`).join("");
  return `---${eol}k${word(r)}: ${word(r)}${eol}tags:${eol}${tags}---${eol}${body}`;
}

export function edit(r: Rng, text: string, moves = true): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  for (let k = 1 + r.int(5); k > 0; k--) {
    const at = r.int(lines.length + 1);
    const inHead = lines[0] === "---" && at <= lines.indexOf("---", 1);
    const kind = r.int(moves ? 6 : 5);
    if (inHead) {
      if (at > 0 && kind < 3) lines[at] = lines[at]!.replace(/(: |- )(?:词[^号]+号|w[0-9a-f]+q)/, (_, p) => p + word(r));
      else if (at > 0 && lines[at - 1] === "tags:") lines.splice(at, 0, `  - ${word(r)}`);
    } else if (kind === 0) lines.splice(at, 0, ...Array.from({ length: 1 + r.int(3) }, () => line(r)));
    else if (kind === 1) lines.splice(at, 1 + r.int(2));
    else if (at < lines.length && kind === 2) lines[at] += sentence(r);
    else if (at < lines.length && (kind === 3 || kind === 4)) {
      const found = words(lines[at]!);
      if (found.length > 0) lines[at] = lines[at]!.replace(found[r.int(found.length)]!, r.chance(0.3) ? "" : word(r));
    } else if (at < lines.length && kind === 5) {
      const [moved] = lines.splice(at, 1);
      const bodyStart = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
      lines.splice(bodyStart + r.int(lines.length - bodyStart + 1), 0, moved!);
    }
  }
  return lines.join(eol);
}

export const count = (list: string[]) => {
  const m = new Map<string, number>();
  for (const w of list) m.set(w, (m.get(w) ?? 0) + 1);
  return m;
};
