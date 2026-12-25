import assert from "node:assert/strict";
import test from "node:test";
import {
  InlinePerformanceTagParser,
  parseInlinePerformanceTags,
} from "../../src/domain/inline-performance-tags.js";

test("一次性剥离标签并返回带净正文偏移的元数据", () => {
  const result = parseInlinePerformanceTags(
    "[[nd:sprite=smile;voice=温柔]]「你好」",
  );
  assert.equal(result.text, "「你好」");
  assert.deepEqual(result.directives, [
    { offset: 0, sprite: "smile", voice: "温柔" },
  ]);
});

test("连续标签按顺序累积，同偏移后续字段覆盖前者", () => {
  const result = parseInlinePerformanceTags(
    "[[nd:sprite=smile]][[nd:voice=开心]][[nd:sprite=angry]]你好",
  );
  assert.equal(result.text, "你好");
  assert.deepEqual(result.directives, [
    { offset: 0, sprite: "smile" },
    { offset: 0, voice: "开心" },
    { offset: 0, sprite: "angry" },
  ]);
});

test("元数据偏移以净正文累计字符数为准", () => {
  const result = parseInlinePerformanceTags(
    "先说[[nd:sprite=smile]]「你好」[[nd:voice=开心]]再见",
  );
  assert.equal(result.text, "先说「你好」再见");
  assert.deepEqual(result.directives, [
    { offset: 2, sprite: "smile" },
    { offset: 6, voice: "开心" },
  ]);
});

test("任意分片位置（含切开的标签与闭合符）结果一致", () => {
  const input = "先说[[nd:sprite=smile;voice=温柔]]「你好」[[nd:voice=开心]]再见";
  const parser = new InlinePerformanceTagParser();
  let text = "";
  const directives: Array<{ offset: number; sprite?: string; voice?: string }> =
    [];
  for (const char of input) {
    const chunk = parser.push(char);
    text += chunk.text;
    directives.push(...chunk.directives);
  }
  const tail = parser.flush();
  text += tail.text;
  directives.push(...tail.directives);

  assert.equal(text, "先说「你好」再见");
  assert.deepEqual(directives, [
    { offset: 2, sprite: "smile", voice: "温柔" },
    { offset: 6, voice: "开心" },
  ]);
});

test("标签开头被拆到不同分片时不泄漏前缀", () => {
  const parser = new InlinePerformanceTagParser();
  let text = "";
  const directives: Array<{ offset: number; sprite?: string; voice?: string }> =
    [];
  for (const char of "A[[nd:sprite=x]]B") {
    const chunk = parser.push(char);
    text += chunk.text;
    directives.push(...chunk.directives);
  }
  const tail = parser.flush();
  text += tail.text;
  directives.push(...tail.directives);

  assert.equal(text, "AB");
  assert.deepEqual(directives, [{ offset: 1, sprite: "x" }]);
});

test("断流时未闭合的有效标签前缀被丢弃，不泄漏到正文", () => {
  const parser = new InlinePerformanceTagParser();
  const first = parser.push("先说[[nd:sprite=smile;voi");
  assert.equal(first.text, "先说");
  assert.deepEqual(first.directives, []);

  const tail = parser.flush();
  assert.equal(tail.text, "");
  assert.deepEqual(tail.directives, []);
});

test("断流时只到标签开头前缀的普通文字原样保留", () => {
  const result = parseInlinePerformanceTags("abc[[n");
  assert.equal(result.text, "abc[[n");
  assert.deepEqual(result.directives, []);
});

test("单个方括号会在分片间暂存并在后续补全", () => {
  const parser = new InlinePerformanceTagParser();
  assert.deepEqual(parser.push("a["), { text: "a", directives: [] });
  assert.deepEqual(parser.push("b"), { text: "[b", directives: [] });
  assert.deepEqual(parser.flush(), { text: "", directives: [] });
});

test("错误标签整体剥离，不产生元数据", () => {
  for (const tag of [
    "[[nd:foo=bar]]",
    "[[nd:sprite]]",
    "[[nd:]]",
    "[[nd:;]]",
    "[[nd:=]]",
  ]) {
    const result = parseInlinePerformanceTags(`${tag}正文`);
    assert.equal(result.text, "正文", tag);
    assert.deepEqual(result.directives, [], tag);
  }
});

test("键值两端的空白被忽略", () => {
  const result = parseInlinePerformanceTags("[[nd: sprite = smile ; voice = 温柔 ]]好");
  assert.equal(result.text, "好");
  assert.deepEqual(result.directives, [
    { offset: 0, sprite: "smile", voice: "温柔" },
  ]);
});

test("超长且未闭合的标记只剥离开头，保留后续正文", () => {
  const parser = new InlinePerformanceTagParser({ maxTagLength: 4 });
  const chunk = parser.push("[[nd:abcdef");
  assert.equal(chunk.text, "abcdef");
  assert.deepEqual(chunk.directives, []);
  assert.deepEqual(parser.flush(), { text: "", directives: [] });
});

test("白名单外的差分被丢弃，其余字段保留", () => {
  const options = { spriteWhitelist: new Set(["smile"]) };
  const result = parseInlinePerformanceTags(
    "[[nd:sprite=smile;voice=温柔]]一[[nd:sprite=angry;voice=怒]]二",
    options,
  );
  assert.equal(result.text, "一二");
  assert.deepEqual(result.directives, [
    { offset: 0, sprite: "smile", voice: "温柔" },
    { offset: 1, voice: "怒" },
  ]);
});

test("白名单外且无其他字段时不产生元数据", () => {
  const result = parseInlinePerformanceTags("[[nd:sprite=angry]]正文", {
    spriteWhitelist: new Set(["smile"]),
  });
  assert.equal(result.text, "正文");
  assert.deepEqual(result.directives, []);
});

test("结构化正文与 Markdown 中原样保留真实文字", () => {
  const samples = [
    '{"items":[1,2],"note":"[[not-a-tag]]","text":"a]]b"}',
    "[链接](https://example.com/a?b=1)",
    "数组 [1, 2, 3] 与嵌套 [[内层]] 都不是标签",
  ];
  for (const sample of samples) {
    const result = parseInlinePerformanceTags(sample);
    assert.equal(result.text, sample);
    assert.deepEqual(result.directives, []);
  }
});

test("没有标签时净正文与输入完全一致", () => {
  const input = "普通正文，没有标签。\n第二行。";
  const result = parseInlinePerformanceTags(input);
  assert.equal(result.text, input);
  assert.deepEqual(result.directives, []);
});

test("超长演出标签在整块与跨分片输入下产出完全一致的正文", () => {
  const payload = "[[nd:voice=" + "长".repeat(260) + "]]你好";
  const single = parseInlinePerformanceTags(payload);
  const splitParser = new InlinePerformanceTagParser();
  const splitAt = payload.length - 4; // 在 "]]你好" 之前分片
  const splitText = splitParser.push(payload.slice(0, splitAt)).text +
    splitParser.push(payload.slice(splitAt)).text +
    splitParser.flush().text;
  assert.equal(splitText, single.text);
  assert.deepEqual(single.directives, []);

  // P2 边界：恰好 256 字符标签在两个 "]" 之间切分时与整块完全等价
  const exact256 = "[[nd:voice=" + "柔".repeat(256 - "voice=".length) + "]]你好";
  const exactSingle = parseInlinePerformanceTags(exact256);
  const splitBetweenBrackets = new InlinePerformanceTagParser();
  const cut = exact256.indexOf("]]") + 1;
  const part1 = splitBetweenBrackets.push(exact256.slice(0, cut));
  const part2 = splitBetweenBrackets.push(exact256.slice(cut));
  const part3 = splitBetweenBrackets.flush();
  assert.equal(part1.text + part2.text + part3.text, exactSingle.text);
  assert.deepEqual([...part1.directives, ...part2.directives, ...part3.directives], exactSingle.directives);
});
