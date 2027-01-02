// Every language says everything. That no text is missing is checked by the types already.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { wordsFor } from "../src/plugin/words.ts";

const LANGUAGES = { zh: wordsFor("zh"), en: wordsFor("en"), ja: wordsFor("ja") };
const HAN = /[\u3400-\u9fff]/;
const KANA = /[\u3040-\u30ff]/;
/** All texts with their place. Functions are called with arguments that can be found again. */
function* texts(o: object, at = ""): Generator<[string, string, unknown[]]> {
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "string") yield [at + k, v, []];
    else if (typeof v === "function") {
      const given: unknown[] = Array.from({ length: v.length }, (_, i) => 41 + i);
      if (k !== "counted") yield [at + k, v(...given), given];
      else {
        const counts = { syncs: 51, idle: 52, sent: 53, received: 54, merged: 55 };
        yield [at + k, v(41, counts), [41, ...Object.values(counts)]];
      }
    } else if (!Array.isArray(v)) yield* texts(v, `${at}${k}.`);
    else for (const [i, text] of v.entries()) yield [`${at}${k}.${i}`, text, []];
  }
}

test("Obsidian's language decides, and everybody else gets English", () => {
  for (const [code, language] of [["zh", "zh"], ["zh-TW", "zh"], ["ja", "ja"], ["en", "en"], ["en-GB", "en"], ["de", "en"], ["", "en"]] as const) {
    assert.equal(wordsFor(code), LANGUAGES[language], code);
  }
});

test("no text is empty, in the wrong language or loses a number", () => {
  const zh = new Map([...texts(LANGUAGES.zh)].map(([at, text]) => [at, text]));
  for (const [language, words] of Object.entries(LANGUAGES)) {
    for (const [at, text, given] of texts(words)) {
      assert.notEqual(text.trim(), "", `${language} ${at}`);
      for (const value of given) assert.ok(text.includes(String(value)), `${language} ${at} must mention ${value}: ${text}`);
      if (language === "en") assert.ok(!HAN.test(text) && !KANA.test(text), `en ${at}: ${text}`);
      if (language === "zh") assert.ok(!KANA.test(text), `zh ${at}: ${text}`);
      // Short words may be written alike in both; a whole sentence without any kana was left in Chinese.
      if (language === "ja" && !at.includes("Aliases") && text.length > 6) assert.ok(KANA.test(text), `ja ${at}: ${text}`);
      if (language === "ja" && HAN.test(text) && text.length > 4) assert.notEqual(text, zh.get(at), `ja ${at}`);
    }
  }
});

test("one is not written like many", () => {
  const { en } = LANGUAGES;
  assert.match(en.deleteTitle(1), /1 note\?/);
  assert.match(en.deleteTitle(2), /2 notes\?/);
  assert.match(en.joinText(1, 2), /There is 1 file in the cloud and 2 files on/);
  assert.match(en.longAgo(1), /for 1 day\./);
});

test("what the texts call a button is what the button says", () => {
  for (const words of Object.values(LANGUAGES)) {
    assert.ok(words.anotherDesc.includes(words.showQr) && words.anotherDesc.includes(words.copyLink));
    assert.ok(words.anotherDesc.includes(words.join));
    assert.ok(words.inviteByHand.includes(words.copyLink) && words.inviteByHand.includes(words.join));
    assert.ok(words.moveText.includes(words.connect));
    assert.ok(words.waitText.includes(words.reopen));
    assert.ok(words.terms.includes(words.makeNew));
    assert.ok(words.keyWrong.includes(words.leave) && words.cloudGone.includes(words.leave));
    assert.ok(words.keyChanged.includes(words.leave));
    assert.ok(words.joinText(1, 1).includes(words.history));
  }
});

test("the ordinary states fit into the status bar", () => {
  const width = (text: string) => text.replace(/[\u1100-\uffff]/g, "  ").length;
  for (const [language, w] of Object.entries(LANGUAGES)) {
    for (const text of [w.notConnected, w.syncing, w.syncedAt("09:30"), w.offline, w.trouble, w.needsAnswer(999), w.waiting(999)]) {
      assert.ok(width(text) <= 48, `${language}: ${text} is ${width(text)} wide`);
    }
  }
});

test("no other file of the plugin speaks a fixed language", () => {
  for (const folder of ["src/plugin", "src/core"]) {
    for (const file of readdirSync(folder)) {
      if (file === "words.ts") continue;
      const line = readFileSync(`${folder}/${file}`, "utf8").split("\n").find((l) => HAN.test(l) || KANA.test(l));
      assert.equal(line, undefined, `${folder}/${file}`);
    }
  }
});

// -------------------------------------------------------------- the longer texts, which are also read on GitHub

const doc = (name: string, language: string) => readFileSync(new URL(`../docs/${name}.${language}.md`, import.meta.url), "utf8").replaceAll("\r", "");
const code = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the longer texts say the same in every language", () => {
  const shape = (text: string) => text.split("\n").map((l) => /^(#+ |- |\d+\. |```\w*|\*\*|  \w)/.exec(l)?.[1] ?? (l === "" ? "" : "text"));
  for (const name of ["how", "terms"]) {
    const en = doc(name, "en");
    assert.match(en, /^# .+\n\n/);
    assert.ok(!HAN.test(en) && !KANA.test(en));
    for (const language of ["zh", "ja"]) {
      const other = doc(name, language);
      assert.deepEqual(shape(other), shape(en), `${name}.${language}`);
      const links = (text: string) => text.match(/https:[^)\s]+/g);
      assert.deepEqual(links(other), links(en));
      assert.equal(KANA.test(other), language === "ja");
    }
  }
});

test("what the explanation promises is what the program and its tests do", () => {
  const number = (path: string, pattern: RegExp) => {
    const found = pattern.exec(code(path))?.[1];
    assert.ok(found, `${path} must match ${pattern}`);
    return found.replace("_", "");
  };
  const rounds = number("test/chaos.test.ts", /ROUNDS \?\? (\d+)/);
  const worlds = number("test/chaos.test.ts", /SEEDS \?\? (\d+)/);
  const stuck = number("src/plugin/main.ts", /const STUCK = (\d+);/);
  const [few, many, part] = /open\.length < (\d+) \|\| \(open\.length < (\d+) && open\.length < total \/ (\d+)\)/.exec(code("src/core/engine.ts"))!.slice(1);
  assert.equal(number("src/plugin/pace.ts", /FIRST = (\d_\d+)/), "2000");
  assert.equal(number("src/plugin/pace.ts", /LONGEST = (\d+_\d+)/), "60000");
  assert.match(code("test/obsidian/button.mjs"), /press\(5000\)[^]*syncs - before <= 2/);
  assert.equal(part, "5");
  for (const language of ["en", "zh", "ja"]) {
    const text = doc("how", language);
    for (const n of [rounds, worlds, stuck, few, many, "60", "5,000"]) assert.match(text, new RegExp(`(?<![\\d,])${n}(?![\\d,]\\d)`), `${language} must mention ${n}`);
  }
});
