import assert from "node:assert/strict";
import test from "node:test";
import {
  InlineSceneTagParser,
  parseInlineSceneTags,
} from "../../src/domain/inline-scene-tags.js";

const BLOCK = '[[nd:scene]]{"timeAndScene":{"location":"庭院"}}[[/nd:scene]]';

test("一次性剥离场景块并返回补丁", () => {
  const result = parseInlineSceneTags(`先说话。${BLOCK}后说话。`);
  assert.equal(result.text, "先说话。后说话。");
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0]?.timeAndScene?.location, "庭院");
  assert.equal(result.invalidCount, 0);
});

test("逐字符分片与整段输入结果一致", () => {
  const input = `先说话。${BLOCK}后说话。`;
  const parser = new InlineSceneTagParser();
  let text = "";
  const patches = [];
  for (const char of input) {
    const chunk = parser.push(char);
    text += chunk.text;
    patches.push(...chunk.patches);
  }
  const tail = parser.flush();
  text += tail.text;
  patches.push(...tail.patches);

  assert.equal(text, "先说话。后说话。");
  assert.equal(patches.length, 1);
  assert.equal(patches[0]?.timeAndScene?.location, "庭院");
  assert.equal(parser.invalidCount, 0);
});

test("与 [[nd:sprite=...]] 演出标签共存时只剥离场景块", () => {
  const result = parseInlineSceneTags(
    `A[[nd:sprite=smile;voice=温柔]]B${BLOCK}C`,
  );
  // 演出标签原样交给下游 InlinePerformanceTagParser，不能被场景解析器吞掉。
  assert.equal(result.text, "A[[nd:sprite=smile;voice=温柔]]BC");
  assert.equal(result.patches.length, 1);
});

test("[[nd: 前缀在确认不是场景标签后立即释放", () => {
  const parser = new InlineSceneTagParser();
  const first = parser.push("A[[nd:");
  assert.equal(first.text, "A");
  const second = parser.push("sprite=x]]B");
  assert.equal(second.text, "[[nd:sprite=x]]B");
  assert.deepEqual(parser.flush(), { text: "", patches: [], invalidCount: 0 });
});

test("逐字符传入演出标签时不被误吞", () => {
  const parser = new InlineSceneTagParser();
  let text = "";
  for (const char of "A[[nd:sprite=smile]]B") {
    text += parser.push(char).text;
  }
  text += parser.flush().text;
  assert.equal(text, "A[[nd:sprite=smile]]B");
});

test("```json 代码围栏容错", () => {
  const fenced = '[[nd:scene]]```json\n{"timeAndScene":{"location":"书房"}}\n```[[/nd:scene]]';
  const result = parseInlineSceneTags(`前${fenced}后`);
  assert.equal(result.text, "前后");
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0]?.timeAndScene?.location, "书房");
});

test("非法 JSON 静默丢弃且不抛错、不泄漏", () => {
  const result = parseInlineSceneTags(
    "正文[[nd:scene]]这不是 JSON[[/nd:scene]]结尾",
  );
  assert.equal(result.text, "正文结尾");
  assert.deepEqual(result.patches, []);
  assert.equal(result.invalidCount, 1);
});

test("Zod 校验失败同样静默丢弃", () => {
  const result = parseInlineSceneTags(
    '正文[[nd:scene]]{"timeAndScene":{"location":123}}[[/nd:scene]]结尾',
  );
  assert.equal(result.text, "正文结尾");
  assert.deepEqual(result.patches, []);
  assert.equal(result.invalidCount, 1);
});

test("断流时未闭合场景块不泄漏，普通前缀原样输出", () => {
  const parser = new InlineSceneTagParser();
  assert.equal(parser.push("正文[[nd:scene]]{\"timeAndScene\"").text, "正文");
  const tail = parser.flush();
  assert.equal(tail.text, "");
  assert.deepEqual(tail.patches, []);
  assert.equal(tail.invalidCount, 1);

  assert.equal(parseInlineSceneTags("abc[[n").text, "abc[[n");
});

test("超长未闭合块安全丢弃并恢复后续正文", () => {
  const parser = new InlineSceneTagParser({ maxBlockLength: 16 });
  const first = parser.push(`前[[nd:scene]]${"x".repeat(17)}`);
  assert.equal(first.text, "前");
  assert.deepEqual(first.patches, []);
  assert.equal(parser.invalidCount, 1);

  // 恢复后继续输出正文；迟到的闭合符也必须从正文剥离。
  const second = parser.push("后[[/nd:scene]]尾");
  assert.equal(second.text, "后尾");
});

test("闭合符被分片切开时仍能正确收尾", () => {
  const parser = new InlineSceneTagParser();
  let text = "";
  const patches = [];
  const input = '前[[nd:scene]]{"spatialRelations":"并肩"}[[/nd:scene]]后';
  for (const char of input) {
    const chunk = parser.push(char);
    text += chunk.text;
    patches.push(...chunk.patches);
  }
  const tail = parser.flush();
  assert.equal(text + tail.text, "前后");
  assert.equal(patches.length, 1);
  assert.equal(patches[0]?.spatialRelations, "并肩");
});
