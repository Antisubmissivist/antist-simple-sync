// Two or three devices with wrong clocks, random edits, deletions and renames, a network that fails at any
// message and an app that is killed at any step. Now and then the trouble stops, both devices sync,
// and everything must be equal with every typed word accounted for. In the runs without moved
// paragraphs no word may be in two notes either.
import assert from "node:assert/strict";
import test from "node:test";
import { count, edit, note, rng, word, words } from "./notes.ts";
import { Crash, Device, fixRandomness, history, Offline, type OldVersion, testKeys, World } from "./world.ts";

const ROUNDS = Number(process.env.ROUNDS ?? 200);
const FIRST = Number(process.env.SEED ?? 1);
/** How many seeds to run, one after another, each in a new world. */
const SEEDS = Number(process.env.SEEDS ?? 6);
/** WATCH=<word> prints every step after which that word is somewhere else. */
const WATCH = process.env.WATCH;

for (let seed = FIRST; seed < FIRST + SEEDS; seed++) test(`chaos (${ROUNDS} rounds, SEED=${seed})`, () => chaos(seed));

/** For every world without moved paragraphs: how often a line came to be in one note twice. */
const strict: number[] = [];
test("lines that both sides rewrote are rarely kept twice", () => {
  // It happens about once in a hundred worlds. More often means that changes are taken for someone else's.
  const total = strict.reduce((a, b) => a + b, 0);
  assert.ok(total <= 1 + strict.length / 15, `${total} in ${strict.length} worlds`);
});

async function chaos(SEED: number): Promise<void> {
  const r = rng(SEED);
  const ids = rng(SEED + 7);
  await testKeys();
  fixRandomness(() => ids.int(256));
  const w = new World();
  const devices = [
    await new Device(w, "pc", (r.int(5) - 2) * 3600_000).start(),
    await new Device(w, "phone", (r.int(5) - 2) * 3600_000).start(),
  ];
  if (SEED % 3 === 0) devices.push(await new Device(w, "tablet", (r.int(5) - 2) * 3600_000).start());
  /** Paragraphs that are both moved and rewritten may stay in both places, which is the safe side. */
  const moves = SEED % 2 === 0;
  /** Many notes made from one template, under few names that are used again and again. */
  const template = SEED % 4 < 2 ? "" : "# 本周\n- [ ] 健身\n- [ ] 读书\n- [ ] 给妈妈打电话\n备注\n";
  const few = SEED % 5 < 2;
  w.trace = [];
  const typed = new Set<string>();
  const removed = new Set<string>();
  /** Words both devices had, in notes that were then deleted as a whole: these must be in the history. */
  const deletedLater = new Set<string>();
  const editedOut = new Set<string>();
  let everywhere = new Set<string>();
  const seenDoubled = new Set<string>();
  const names = new Set<string>();
  const log: string[] = [];
  let lastSeen = "";
  const note_ = log.push.bind(log);
  log.push = (line) => {
    const where = WATCH === undefined ? "" : devices.map((d) => `${d.name}: ${Object.entries(d.all()).filter(([, t]) => t.includes(WATCH)).map(([p]) => p)}`).join("  ");
    if (where !== lastSeen || (WATCH !== undefined && line.includes("!"))) console.log(`${line}  ->  ${where}`);
    lastSeen = where;
    if (!line.startsWith("calm")) w.trace?.push(`   ${line}`);
    return note_(line);
  };
  const known = new Map<number, OldVersion>();
  const stats = { edits: 0, created: 0, deleted: 0, renamed: 0, offline: 0, killed: 0, duringSync: 0, together: 0, writeFailed: 0, checks: 0, doubled: 0 };

  const freshName = () => {
    const name = few ? `周记/${r.int(9)}.md` : r.chance(0.3) ? `日记/${r.int(6)}.md` : `${["", "甲/", "乙/丙/"][r.int(3)]}${word(r)}.${r.chance(0.12) ? "png" : "md"}`;
    names.add(name.toLowerCase());
    return name;
  };
  const free = (d: Device, name: string) => ![...d.files.keys()].some((k) => k.toLowerCase() === name.toLowerCase());

  /** One thing a person does. All of it happens at once, like a real save. */
  const act = (d: Device): Promise<void> | void => {
    const paths = [...d.files.keys()];
    const path = paths[r.int(paths.length)];
    const kind = r.int(20);
    if (path === undefined || kind < 3) {
      const name = freshName();
      if (!free(d, name) || paths.length > 25) return;
      const text = template + (note(r) || word(r));
      for (const x of words(text)) typed.add(x);
      d.put(name, text);
      stats.created++;
      log.push(`${d.name} creates ${name}`);
    } else if (kind < 15) {
      const before = d.text(path)!;
      const after = before.length > 3000 ? before.slice(0, before.indexOf("\n", 1000) + 1) : edit(r, before, moves);
      const left = count(words(after));
      for (const [x, c] of count(words(before))) if ((left.get(x) ?? 0) < c) {
        removed.add(x);
        editedOut.add(x);
      }
      for (const x of left.keys()) typed.add(x);
      d.put(path, after);
      stats.edits++;
      log.push(`${d.name} edits ${path}`);
    } else if (kind < 17) {
      for (const x of words(d.text(path)!)) {
        removed.add(x);
        // A picture replaced by another of the same name is an ordinary edit; only its size is looked at.
        if (everywhere.has(x) && !path.endsWith(".png")) deletedLater.add(x);
      }
      d.del(path);
      stats.deleted++;
      log.push(`${d.name} deletes ${path}`);
    } else {
      const to = freshName().replace(/\.\w+$/, path.slice(path.lastIndexOf(".")));
      names.add(to.toLowerCase());
      if (!free(d, to)) return;
      stats.renamed++;
      log.push(`${d.name} renames ${path} to ${to}`);
      // Renamed and rewritten while the app was closed: nobody can tell that this is the same note.
      return d.move(path, to, !moves || r.chance(0.8)).catch(() => {});
    }
  };

  for (const d of devices) {
    d.onWrite = (path, before, after, agreed) => {
      const left = new Set(words(after));
      const gone = words(before).filter((x) => !left.has(x) && !removed.has(x));
      if (gone.length === 0) return;
      const show = (text: string | null) => text?.split("\n").filter((l) => l.includes(gone[0]!)).join(" / ") ?? "?";
      w.trace?.push(`SUSPECT ${d.name} ${path} loses ${gone[0]}: agreed [${show(agreed)}] here [${show(before)}]`);
    };
  }
  const calm = (d: Device) => {
    d.trouble = () => {};
  };
  const storm = (d: Device) => {
    const [offline, kill, touch] = [r.chance(0.4) ? 0.15 : 0, r.chance(0.4) ? 0.03 : 0, r.chance(0.3) ? 0.05 : 0];
    let failing = r.chance(0.3) ? 1 : 0; // a full disk, for one write
    let busy = false;
    d.trouble = (where) => {
      if (busy) return;
      if ((where === "request" || where === "reply") && r.chance(offline)) throw new Offline(where);
      if (where === "write" && failing > 0 && r.chance(0.3)) {
        failing--;
        stats.writeFailed++;
        if (!moves) busy = true; // nobody opens the half-written note before it is repaired
        throw new Error("ENOSPC: no space left on device");
      }
      if (r.chance(where === "write" ? kill * 5 : kill)) throw new Crash(where);
      // Not during the write itself: Obsidian lines up its own saves and `vault.process` per file.
      if (where !== "write" && r.chance(touch)) {
        busy = true;
        stats.duringSync++;
        void act(d);
        busy = false;
      }
    };
  };

  const stormySync = async (d: Device) => {
    storm(d);
    try {
      await d.engine.sync();
      log.push(`${d.name} syncs`);
    } catch (e) {
      log.push(`${d.name} ${(e as Error).name} at ${(e as Error).message}`);
      if (e instanceof Offline) stats.offline++;
      else if (e instanceof Crash) stats.killed++;
      else throw e;
      calm(d);
      if (e instanceof Crash) {
        await d.start();
        if (!moves || r.chance(0.8)) await d.engine.recover(); // else a person is quicker than the repair
      }
    }
    calm(d);
    w.time += r.int(5000);
  };

  for (let round = 0; round < ROUNDS; round++) {
    const together = r.chance(0.3);
    const syncing: Promise<void>[] = [];
    for (const d of devices) {
      for (let k = r.int(4); k > 0; k--) {
        w.time += r.int(60_000);
        await act(d);
      }
      if (r.chance(0.3)) continue;
      if (together) syncing.push(new Promise<void>((go) => setImmediate(go)).then(() => stormySync(d)));
      else await stormySync(d);
    }
    if (syncing.length > 1) stats.together++;
    await Promise.all(syncing);

    if (!r.chance(0.15) && round !== ROUNDS - 1) continue;
    stats.checks++;
    for (const d of devices) await d.start(); // memory in the app must not matter, only what is stored
    const context = () => `SEED=${SEED} round=${round}\n${w.trace!.slice(-400).join("\n")}`;
    /** The explanation is long, so it is put together only when something is wrong. */
    const check = (good: boolean, explain: () => string) => {
      if (!good) assert.fail(`${explain()}\n${context()}`);
    };
    for (const d of [...devices, ...devices, ...devices]) {
      w.time += 1000;
      let report = await d.engine.sync();
      if (report.held.here.length + report.held.there.length > 0) {
        await d.engine.decide("delete", [...report.held.here, ...report.held.there]);
        report = await d.engine.sync();
      }
      check(report.errors.length === 0, () => `errors: ${JSON.stringify(report.errors)}`);
      log.push(`calm ${d.name} ${JSON.stringify(report)} ${JSON.stringify(Object.fromEntries(Object.entries(d.all()).map(([p, t]) => [p, `${words(t)[0] ?? ""}/${t.length}`])))}`);
    }
    const [a, ...others] = devices.map((d) => d.all()) as [Record<string, string>, ...Record<string, string>[]];
    for (const b of others) {
      for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
        check(a[path] === b[path], () => `devices differ at ${path}:\n${JSON.stringify([a[path], b[path]], null, 1)}`);
      }
    }
    const times = count(Object.values(a).flatMap(words));
    const present = new Set(times.keys());
    const doubled = [...times].filter(([, n]) => n > 1).map(([x]) => x);
    if (doubled.some((x) => !seenDoubled.has(x))) stats.doubled++; // one that nobody tidies up counts once
    for (const x of doubled) seenDoubled.add(x);
    // Inside one note, a line that both sides changed beyond recognition may stay in both versions.
    const inNotes = count(Object.values(a).flatMap((text) => [...new Set(words(text))]));
    const twoNotes = [...inNotes].find(([, n]) => n > 1)?.[0];
    if (!moves && twoNotes !== undefined) {
      const where = Object.entries(a).filter(([, text]) => text.includes(twoNotes));
      assert.fail(`words appear twice: ${doubled.join(" ")} in ${JSON.stringify(where, null, 1)}\n${context()}`);
    }
    const versions = await history(w, undefined, known);
    const old = new Set(versions.flatMap((h) => words(h.text)));
    // Text that no person removed may be only in the history if a newer sentence took its place.
    const replaced = new Set(versions.filter((h) => h.reason === "replaced").flatMap((h) => words(h.text)));
    for (const x of typed) {
      check(present.has(x) || old.has(x) || removed.has(x), () => `${x} is nowhere`);
      if (!moves) check(present.has(x) || replaced.has(x) || removed.has(x), () => `${x} is only in the history, without a reason: ${JSON.stringify(versions.filter((h) => h.text.includes(x)).map((h) => [h.path, h.reason, h.hash.slice(0, 5), h.lost, h.text.split("\n").filter((l) => l.includes(x))]), null, 1)}`);
      if (deletedLater.has(x) && !editedOut.has(x)) check(present.has(x) || old.has(x), () => `${x} was deleted but not kept`);
    }
    for (const path of Object.keys(a)) check(names.has(path.toLowerCase().replace(/(?: \d+)+(?=\.\w+$)/, "")), () => `nobody made ${path}`);
    everywhere = present;
    log.length = 0;
    w.trace.splice(0, w.trace.length - 100);
  }
  if (!moves) strict.push(stats.doubled);
  console.log(JSON.stringify({ moves, ...stats, words: typed.size, oldVersions: known.size, notes: devices[0]!.files.size }));
}
