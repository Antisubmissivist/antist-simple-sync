import assert from "node:assert/strict";
import test from "node:test";
import { kept } from "../src/core/diff.ts";
import { mergeText, splitSentences } from "../src/core/merge.ts";
import { resolveFile } from "../src/core/resolve.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array | null) => (b === null ? null : new TextDecoder("utf-8", { ignoreBOM: true }).decode(b));
const clean = (base: string, older: string, newer: string, want: string) => {
  assert.deepEqual(mergeText(base, older, newer), { text: want, lost: [] });
};

test("different paragraphs: both edits stay", () => {
  clean("一\n\n二\n\n三\n", "一改\n\n二\n\n三\n", "一\n\n二\n\n三改\n", "一改\n\n二\n\n三改\n");
});
test("neighbouring lines: both edits stay", () => clean("一\n二\n", "一改\n二\n", "一\n二改\n", "一改\n二改\n"));
test("different sentences of one paragraph: both edits stay", () => {
  clean("今天很热。晚上吃面。", "今天很冷。晚上吃面。", "今天很热。晚上吃鱼。", "今天很冷。晚上吃鱼。");
  clean("It is hot. We eat noodles.", "It is cold. We eat noodles.", "It is hot. We eat fish.", "It is cold. We eat fish.");
});
test("same sentence: newer stays, older is reported", () => {
  assert.deepEqual(mergeText("晚上吃面。\n", "晚上吃鱼。\n", "晚上吃肉。\n"), {
    text: "晚上吃肉。\n", lost: [{ text: "晚上吃鱼。", keptInstead: "晚上吃肉。" }],
  });
});
test("both append at the end, with and without a final newline", () => {
  clean("一", "一\n手机", "一\n电脑", "一\n手机\n电脑");
  clean("一\n", "一\n手机\n", "一\n电脑\n", "一\n手机\n电脑\n");
  clean("一\n", "一\n\n手机\n", "一\n\n电脑\n", "一\n\n手机\n\n电脑\n");
  clean("", "手机", "电脑", "手机\n电脑");
  clean("一。", "一。手机。", "一。电脑。", "一。手机。电脑。");
  clean("One.", "One. Phone.", "One. Desk.", "One. Phone. Desk.");
});
test("two notes typed on the same blank line are not glued together", () => {
  clean("一\n\n二\n", "一\n手机\n二\n", "一\n电脑\n二\n", "一\n手机\n电脑\n二\n");
});
test("the same addition on both sides appears once", () => {
  clean("一\n", "一\n共同\n", "一\n新\n共同\n", "一\n新\n共同\n");
});
test("removed on one side, edited on the other: the edit stays", () => {
  clean("一\n二二二\n三\n", "一\n三\n", "一\n二二改\n三\n", "一\n二二改\n三\n");
  clean("一\n二二二\n三\n", "一\n二二改\n三\n", "一\n三\n", "一\n二二改\n三\n");
});
test("a very short line continued on both sides, with other changes around it, stays one line", () => {
  const { text } = mergeText("甲乙\n丙。丁戊\n", "甲乙。手机写了很长很长的一句\n新的一行\n", "电脑的新行\n甲乙。电脑也写了不少的内容\n");
  assert.equal(text.match(/甲乙/g)!.length, 1);
});
test("moved on one side, edited on the other: one edited copy at the new place", () => {
  const base = "苹果很甜\n香蕉很软\n樱桃很贵\n葡萄很酸\n";
  const moved = "香蕉很软\n樱桃很贵\n葡萄很酸\n苹果很甜\n";
  const edited = "苹果很甜很脆\n香蕉很软\n樱桃很贵\n葡萄很酸\n";
  const want = "香蕉很软\n樱桃很贵\n葡萄很酸\n苹果很甜很脆\n";
  clean(base, moved, edited, want);
  clean(base, edited, moved, want);
});
test("moved on both sides: still only one copy, at the newer place", () => {
  clean("甲甲\n乙乙\n丙丙\n丁丁\n戊戊\n", "乙乙\n丙丙\n甲甲\n丁丁\n戊戊\n", "乙乙\n丙丙\n丁丁\n戊戊\n甲甲\n", "乙乙\n丙丙\n丁丁\n戊戊\n甲甲\n");
});
test("ticking a task, indenting and rewording do not fight", () => {
  clean("- [ ] 买菜\n", "- [x] 买菜\n", "- [ ] 买鱼\n", "- [x] 买鱼\n");
  clean("- 买菜\n", "\t- 买菜\n", "- 买鱼\n", "\t- 买鱼\n");
});
test("windows and unix line ends mix without a false conflict", () => {
  clean("一\r\n二\r\n三\r\n", "一\n二改\n三\n", "一\r\n二\r\n三改\r\n", "一\n二改\n三改\r\n");
});
test("properties merge by name and never produce a duplicate name", () => {
  clean("---\na: 1\n---\n正文\n", "---\na: 1\nb: 2\n---\n正文\n", "---\na: 1\nc: 3\n---\n正文\n", "---\na: 1\nb: 2\nc: 3\n---\n正文\n");
  clean("正文\n", "---\nb: 2\n---\n正文\n", "正文改\n", "---\nb: 2\n---\n正文改\n");
  const r = mergeText("正文\n", "---\ns: 旧\n---\n正文\n", "---\ns: 新\n---\n正文\n");
  assert.equal(r.text, "---\ns: 新\n---\n正文\n");
  assert.deepEqual(r.lost, [{ text: "s: 旧", keptInstead: "s: 新" }]);
});
test("tags added on both sides are all kept", () => {
  clean("---\ntags:\n  - 甲\n---\n", "---\ntags:\n  - 甲\n  - 乙\n---\n", "---\ntags:\n  - 甲\n  - 丙\n---\n", "---\ntags:\n  - 甲\n  - 乙\n  - 丙\n---\n");
});
test("sentence pieces always join back to the input", () => {
  for (const s of ["", " ", "a. b.  ", "他说：“走吧。”然后走了！？好", "v1.2 is out. ok", "...", "。。。"]) {
    assert.equal(splitSentences(s).join(""), s);
  }
});

test("file level: delete, edit, first sync, binary", () => {
  const f = (path: string, base: string | null, older: string | null, newer: string | null) => {
    const b = (s: string | null) => (s === null ? null : bytes(s));
    const r = resolveFile({ path, base: b(base), older: b(older), newer: b(newer) });
    return [text(r.content), r.toHistory.map(text)];
  };
  assert.deepEqual(f("a.md", "一", null, "一改"), ["一改", []]);
  assert.deepEqual(f("a.md", "一", "一改", null), ["一改", []]);
  assert.deepEqual(f("a.md", "一", "一", null), [null, ["一"]]);
  assert.deepEqual(f("a.md", null, "只有一边", null), ["只有一边", []]);
  assert.deepEqual(f("a.md", null, "旧", "新"), ["新", ["旧"]]);
  assert.deepEqual(f("a.png", "0", "旧", "新"), ["新", ["旧"]]);
  assert.deepEqual(f("a.md", "晚上吃面。", "晚上吃鱼。", "晚上吃肉。"), ["晚上吃肉。", ["晚上吃鱼。"]]);
  const bad = new Uint8Array([0xff, 0xfe, 0x41]);
  const r = resolveFile({ path: "a.md", base: bytes("一"), older: bad, newer: bytes("二") });
  assert.deepEqual([text(r.content), r.toHistory], ["二", [bad]]);
});

test("telling an edited note from a different one", () => {
  const a = "The meeting moved to Friday because the client was late. We should prepare the slides and send them on Thursday.";
  const b = "Tomato soup: fry onions in butter, add stock and tomatoes, simmer for half an hour, blend and season with pepper.";
  assert.ok(kept(a, b) < 0.5);
  assert.ok(kept(a, `${a} Bring coffee.`) === 1);
  assert.ok(kept(a, a.replace("Friday", "Monday")) > 0.9);
  assert.ok(kept("今天和朋友去看了电影，很开心。", "买菜清单：西红柿、鸡蛋、牛奶。") < 0.5);
  assert.ok(kept("今天和朋友去看了电影，很开心。", "今天和朋友去看了电影，很开心。晚上吃火锅。") === 1);
});
