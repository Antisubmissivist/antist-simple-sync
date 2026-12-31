// Every word in these notes is unique, so any word that vanishes or doubles can be traced.
// Reproduce a failure with SEED=<n>; change the amount of work with ROUNDS=<n>.
import assert from "node:assert/strict";
import test from "node:test";
import { type Lost, mergeText } from "../src/core/merge.ts";
import { count, edit, likeness, note, rng, word, words } from "./notes.ts";
import { resolveFile } from "../src/core/resolve.ts";

const ROUNDS = Number(process.env.ROUNDS ?? 5000);
const FIRST_SEED = Number(process.env.SEED ?? 1);

function check(base: string, older: string, newer: string, merged: { text: string; lost: Lost[] }, moves: boolean): void {
  const [b, o, n, out] = [base, older, newer, merged.text].map((s) => count(words(s))) as [Map<string, number>, Map<string, number>, Map<string, number>, Map<string, number>];
  const saved = new Set(merged.lost.flatMap((l) => words(l.text)));
  for (const w of o.keys()) {
    assert.ok(out.has(w) || saved.has(w) || (b.has(w) && !n.has(w)), `older word ${w} vanished`);
  }
  for (const w of n.keys()) {
    assert.ok(out.has(w) || saved.has(w) || (b.has(w) && !o.has(w)), `newer word ${w} vanished`);
    if (!b.has(w)) assert.ok(out.has(w), `word ${w}, just typed on the newer side, was replaced`);
  }
  for (const [w, c] of out) {
    assert.ok(o.has(w) || n.has(w), `word ${w} came from nowhere`);
    // With look-alike lines, which line became which can be a coin toss; a kept double is the safe side.
    if (!moves && !likeness.alike) assert.equal(c, 1, `word ${w} doubled`);
  }
}

test(`any edits: no word is lost or invented (${ROUNDS} rounds)`, () => {
  const doubled = { normal: 0, alike: 0 };
  let conflicts = 0;
  for (let seed = FIRST_SEED; seed < FIRST_SEED + ROUNDS; seed++) {
    const r = rng(seed);
    const moves = seed % 2 === 0;
    likeness.alike = seed % 4 < 2;
    let base = r.chance(0.05) ? "" : note(r);
    // Notes with a past: glued words, lost full stops, double blanks.
    for (let k = r.int(6); k > 0; k--) base = edit(r, base, false);
    const older = edit(r, base, moves);
    const newer = edit(r, base, moves);
    const merged = mergeText(base, older, newer);
    try {
      check(base, older, newer, merged, moves);
      assert.deepEqual(mergeText(base, older, newer), merged);
      assert.equal(mergeText(base, base, newer).text, newer);
      assert.equal(mergeText(base, older, base).text, older);
      assert.equal(mergeText(base, older, older).text, older);
    } catch (e) {
      console.error(`SEED=${seed}`, JSON.stringify({ base, older, newer, merged }, null, 1));
      throw e;
    }
    if (merged.lost.length > 0) conflicts++;
    if ([...count(words(merged.text)).values()].some((c) => c > 1)) doubled[likeness.alike ? "alike" : "normal"]++;
  }
  console.log(`rounds=${ROUNDS} withReplacedText=${conflicts} withDoubledWord=${JSON.stringify(doubled)}`);
  if (ROUNDS >= 1000) assert.ok(conflicts > ROUNDS / 100, "the generator must actually produce conflicts");
});

test(`edits in different lines: exactly both edits, nothing replaced (${ROUNDS} rounds)`, () => {
  for (let seed = FIRST_SEED; seed < FIRST_SEED + ROUNDS; seed++) {
    const r = rng(seed);
    const base = Array.from({ length: 2 + r.int(20) }, () => `${word(r)} ${word(r)}。${word(r)}`);
    const o = base.slice();
    const n = base.slice();
    const want = base.slice();
    for (let i = 0; i < base.length; i++) {
      const who = [null, null, o, n][r.int(4)]!;
      if (who === null) continue;
      who[i] = want[i] = r.chance(0.5) ? base[i]!.replace(/^\S+/, word(r)) : `${base[i]}\n${word(r)}`;
    }
    const got = mergeText(base.join("\n"), o.join("\n"), n.join("\n"));
    assert.deepEqual(got, { text: want.join("\n"), lost: [] }, `SEED=${seed}`);
  }
});

test(`two devices and a shared copy, edits and deletes: they end up equal and every word is accounted for (${ROUNDS} rounds)`, () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const dec = (b: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
  const r = rng(FIRST_SEED);
  likeness.alike = false;
  type Device = { now: Uint8Array | null; base: Uint8Array | null };
  let shared: Uint8Array | null = enc(note(r));
  const devices: Device[] = [{ now: shared, base: shared }, { now: shared, base: shared }];
  const history = new Set<string>();
  const removedByUser = new Set<string>();
  const typed = new Set<string>(words(dec(shared)));
  let replaced = 0;

  const sync = (d: Device) => {
    const before = { base: d.base && dec(d.base), older: shared && dec(shared), newer: d.now && dec(d.now) };
    const got = resolveFile({ path: "n.md", base: d.base, older: shared, newer: d.now });
    for (const v of got.toHistory) for (const w of words(dec(v))) history.add(w);
    replaced += got.lost.length;
    d.now = d.base = shared = got.content;
    // Checked at every sync, so a failure shows the exact merge that caused it. A word that was in
    // the note more than once is only allowed to go if the two users together removed every copy.
    const [b, o, n, out] = [before.base, before.older, before.newer, shared && dec(shared)]
      .map((s) => count(words(s ?? ""))) as [Map<string, number>, Map<string, number>, Map<string, number>, Map<string, number>];
    for (const w of new Set([...o.keys(), ...n.keys()])) {
      if (out.has(w) || history.has(w)) continue;
      const had = b.get(w) ?? 0;
      const removed = Math.max(0, had - (o.get(w) ?? 0)) + Math.max(0, had - (n.get(w) ?? 0));
      if (had === 0 || removed < had) {
        assert.fail(`${w} dropped by ${JSON.stringify({ ...before, after: shared && dec(shared), lost: got.lost }, null, 1)}`);
      }
    }
  };
  for (let round = 0; round < ROUNDS; round++) {
    for (const d of devices) {
      if (r.chance(0.3)) continue;
      const before = d.now === null ? "" : dec(d.now);
      const after = r.chance(0.04) ? null : before.length > 4000 ? note(r) : edit(r, before || note(r));
      const left = count(words(after ?? ""));
      for (const [w, c] of count(words(before))) if ((left.get(w) ?? 0) < c) removedByUser.add(w);
      for (const w of left.keys()) typed.add(w);
      d.now = after === null ? null : enc(after);
    }
    for (const d of devices) if (r.chance(0.6)) sync(d);
    if (r.chance(0.2)) {
      sync(devices[0]!);
      sync(devices[1]!);
      sync(devices[0]!);
      assert.deepEqual(devices[0]!.now, devices[1]!.now, `round ${round}: devices differ`);
      assert.deepEqual(devices[0]!.now, shared);
      const present: Set<string> = new Set(shared === null ? [] : words(dec(shared)));
      for (const w of typed) {
        assert.ok(present.has(w) || history.has(w) || removedByUser.has(w), `round ${round}: word ${w} is nowhere`);
      }
    }
  }
  console.log(`typed=${typed.size} replacedPieces=${replaced} inHistory=${history.size}`);
  assert.ok(ROUNDS < 1000 || replaced > 0, "the simulation must actually produce conflicts");
});
