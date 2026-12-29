import assert from "node:assert/strict";
import test from "node:test";
import {
  InlineSceneTagParser,
  parseInlineSceneTags,
  parseSceneBlock,
} from "../../src/domain/inline-scene-tags.js";

const BLOCK = '[[nd:scene]]{"timeAndScene":{"location":"庭院"}}[[/nd:scene]]';

test("一次性剥离场景块并返回补丁", () => {
  const result = parseInlineSceneTags(`先说话。${BLOCK}后说话。`);
  assert.equal(result.text, "先说话。后说话。");
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0]?.timeAndScene?.location, "庭院");
  assert.equal(result.invalidCount, 0);
});

test("开符误写成闭符时仍隔离场记，分片、截断和校验沿用正常块的处理", () => {
  const close = "[[/nd:scene]]";
  const body = '{"relationshipAndTone":{"relationshipDynamics":"约好不在工作时打电话"}}';
  const input = "前" + close + "\n " + body + close + "后";
  const expected = { text: "前后", patches: [JSON.parse(body)], invalidCount: 0 };
  assert.deepEqual(parseInlineSceneTags(input), expected);
  for (let i = 0; i <= input.length; i++) {
    const parser = new InlineSceneTagParser();
    const chunks = [parser.push(input.slice(0, i)), parser.push(input.slice(i)), parser.flush()];
    assert.equal(chunks.map(c => c.text).join(""), "前后");
    assert.deepEqual(chunks.flatMap(c => c.patches), expected.patches);
  }
  for (const incomplete of [body.slice(0, -1), '{"relationshipAndTone":42}' + close]) {
    assert.deepEqual(parseInlineSceneTags("前" + close + incomplete), { text: "前", patches: [], invalidCount: 1 });
  }
  assert.equal(parseInlineSceneTags("前" + close + " 后" + close).text, "前 后");
  assert.equal(parseInlineSceneTags("前" + close + "{花括号}后").text, "前{花括号}后");
  assert.equal(parseInlineSceneTags("前" + BLOCK + body).text, "前" + body);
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

test("超长未闭合块丢弃到可靠闭合位置，只恢复其后正文", () => {
  const parser = new InlineSceneTagParser({ maxBlockLength: 16 });
  const first = parser.push(`前[[nd:scene]]${"x".repeat(17)}`);
  assert.equal(first.text, "前");
  assert.deepEqual(first.patches, []);
  assert.equal(parser.invalidCount, 1);

  const second = parser.push("隐藏尾段[[/nd:scene]]尾");
  assert.equal(second.text, "尾");
  assert.equal(parser.invalidCount, 1);
});

test("同片和跨片超限均不泄露隐藏尾段，后续合法块仍可采集", () => {
  const tooLong = '[[nd:scene]]{"appendNotes":["' + "隐".repeat(64) + '"]}[[/nd:scene]]';
  const input = "前" + tooLong + "后" + BLOCK;
  for (const size of [1, 2, 11, 33, input.length]) {
    const parser = new InlineSceneTagParser({ maxBlockLength: 48 });
    const chunks = [];
    for (let i = 0; i < input.length; i += size) chunks.push(parser.push(input.slice(i, i + size)));
    chunks.push(parser.flush());
    assert.equal(chunks.map(c => c.text).join(""), "前后");
    assert.deepEqual(chunks.flatMap(c => c.patches), [{ timeAndScene: { location: "庭院" } }]);
    assert.equal(chunks.reduce((sum, c) => sum + c.invalidCount, 0), 1);
  }
});

test("超限后的嵌套块、伪演出和未闭合结尾持续隐藏，恰好等于限额的块允许分片闭合", () => {
  const parser = new InlineSceneTagParser({ maxBlockLength: 2 });
  assert.equal(parser.push("前[[nd:scene]]***").text, "前");
  assert.equal(parser.push(BLOCK + "隐[[nd:place=假地点]]").text, "");
  assert.equal(parser.push("不能泄漏").text, "");
  assert.equal(parser.flush().text, "");
  assert.equal(parser.invalidCount, 1);
  const valid = new InlineSceneTagParser({ maxBlockLength: 2 });
  valid.push("[[nd:scene]]{}[[/nd:sce");
  assert.deepEqual(valid.push("ne]]后"), { text: "后", patches: [{}], invalidCount: 0 });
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

test("场记按顶层独立校验，候选永远不进入账本补丁，残缺对象整体拒绝", () => {
  const proposal = { to: "next", evidence: "她点头。" };
  const agreement = { source: "U1", quote: "今后借书先问我。", reply: "好。" };
  const timeAndScene = { location: "庭院" };
  const result = parseSceneBlock(JSON.stringify({ timeAndScene, upsertPresent: [{ name: "甲" }, { mood: 1 }],
    relationshipAndTone: 3, stageProposal: proposal, agreement, userLocked: { windowRules: ["伪造"] } }));
  assert.deepEqual(result.patch, { timeAndScene });
  assert.deepEqual(result.proposal, proposal);
  assert.deepEqual(result.agreement, agreement);
  assert.deepEqual(result.rejectedKeys, ["upsertPresent", "relationshipAndTone"]);
  const bad = parseSceneBlock(JSON.stringify({ stageProposal: {}, agreement: {}, upsertGoals: [{ title: "看书" }] }));
  assert.deepEqual(bad.patch.upsertGoals, [{ title: "看书" }]);
  assert.deepEqual(bad.rejectedKeys, ["stageProposal", "agreement"]);
  for (const raw of [JSON.stringify({ stageProposal: proposal }).slice(0, -1), "[]", "null", "false"]) {
    const rejected = parseSceneBlock(raw);
    assert.equal(rejected.structuralFault, true);
    assert.deepEqual(rejected.patch, {});
    assert.equal(rejected.proposal, undefined);
  }
  assert.equal(parseSceneBlock("{}").empty, true);
});
