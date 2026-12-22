import { strict as assert } from "node:assert";
import { test } from "node:test";
import { demoProject } from "../fixtures/story-fixture.js";
import { prepareFirstPlan } from "../../src/domain/story.js";
import { imageBrief } from "../../src/domain/story-art.js";
import { parseBlueprint, assemblePlan } from "../../src/domain/story-blueprint.js";
import { turnPrompt } from "../../src/domain/story-continuity.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { jsonObject, modelFields } from "../../src/domain/story-writing.js";

test("仅修正回包字符串中的控制字符和容器末尾标点，保留正文、转义和结构边界", () => {
  const sentence = '她说 "等一等"。字面量 ,} 、,] 和 \\n 不动。\n第二行\t第三列\r\n';
  const encoded = JSON.stringify(sentence).replace(/\\n第二行\\t/u, "\n第二行\t");
  const malformed = '{"text":' + encoded + ',"items":[1, \n ], "core":"true", "motif":"court", }';
  assert.deepEqual(jsonObject(malformed, modelFields), { text: sentence, items: [1], core: true, motif: "court" });
  assert.deepEqual(jsonObject('{"items":["},",",]",",}"]}'), { items: ["},", ",]", ",}"] });
  const line = { text: "句内保留 }错} 与 ，】" };
  assert.deepEqual(jsonObject('{"opening":[' + JSON.stringify(line) + '错}'), { opening: [line] });
  for (const text of ['{"a":[{}句子}', '{"a":[{}母', '{"a":[{}', '{"title":"未完', '{"a":1}{"b":2}', '{"a":[{"b":1}', '{"a":,}', '{"a":"坏"引号"}']) {
    assert.throws(() => jsonObject(text), /数据不完整/);
  }
});

test("共创长期约定只填充首稿的空白偏好，跨轮沿用，玩家修改和清空优先", () => {
  const { plan: original, options } = demoProject();
  const suggestedStyle = "生活轻快舒展，不添加限时任务。";
  const seed = parseBlueprint(JSON.stringify({ ...original, scope: "small", motif: "court", suggestedStyle,
    topics: [1, 2, 3].map(i => ({ category: "分类" + i, title: "事项" + i, rule: "按约定进行" })),
    cast: [], outline: "沿海旅行" }));
  const result = assemblePlan('{"world":{"place":"庭院"},"present":[],"opening":["光落在树梢。"]}', seed, [], []);
  assert.equal(result.suggestedStyle, suggestedStyle);
  const prepared = prepareFirstPlan(result, options);
  assert.equal(prepared.options.style, suggestedStyle);
  assert.ok(!("suggestedStyle" in prepared.plan));
  const first = (plan = result, style = "") =>
    firstEdition("test", "turn", "", plan, { ...options, style }).edition.manuscript;
  assert.equal(first(result, "轻松的旅行日记。").head.options.style, "轻松的旅行日记。");
  assert.equal(first(prepared.plan).head.options.style, "");
  assert.equal(first().head.page.motif, "court");
  assert.ok(!("suggestedStyle" in first().head.page));
  assert.ok(turnPrompt(first(), [], [], "", "").system.includes(suggestedStyle));
});

test("本地提示词用当前外形区分主角与同伴，不附往事，空镜不含人物", () => {
  const { plan, options } = demoProject();
  const { turn, edition } = firstEdition("story", "turn", "", plan!, options);
  const head = edition.manuscript.head;
  head.page.protagonist = "阿黎\n【外貌】红色旅行夹克\n【往事】在雨夜丢了蓝色行李箱。";
  head.world.facts.push({ subject: "秦青", detail: "左臂使用义肢。" });
  const input = { kind: "cover" as const, name: "", frame: 0, turnId: turn.id, requestId: "test", direction: "", revision: 1 };
  head.world.people[0]!.appearance = "灰色短发，银色领针，腰间三串铜钥匙，红色靴子";
  const prompt = imageBrief(head, turn, input, [], undefined, true);
  assert.match(prompt, /两人同框.*画外/);
  assert.doesNotMatch(imageBrief(head, turn, { ...input, direction: "两人全身剪影" }, [], undefined, true), /裁在衣领/);
  assert.match(prompt, /画面左侧的主角，阿黎，红色旅行夹克/);
  assert.match(prompt, /画面右侧的另一人，秦青/);
  assert.match(prompt, /秦青，左臂使用义肢/);
  assert.match(prompt, /灰色短发，银色领针/);
  assert.doesNotMatch(prompt, /蓝色行李箱|铜钥匙|红色靴子/);
  const environment = imageBrief(head, turn, { ...input, kind: "scene" }, [],
    { display: { kind: "environment" }, composition: "站台上的白色长椅" }, true);
  assert.doesNotMatch(environment, /秦青|阿黎|义肢|红色旅行夹克/);
});
