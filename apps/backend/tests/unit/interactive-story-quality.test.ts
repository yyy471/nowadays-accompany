import { strict as assert } from "node:assert";
import { test } from "node:test";
import { demoProject } from "../fixtures/story-fixture.js";
import { prepareFirstPlan } from "../../src/domain/story.js";
import { alignDraft, reviewPrompt } from "../../src/domain/story-review.js";
import { imageBrief } from "../../src/domain/story-art.js";
import { parseBlueprint, assemblePlan, initialFacts, expansionPrompt, openingPrompt, projectCheckpoint } from "../../src/domain/story-blueprint.js";
import { aidPrompt, turnPrompt } from "../../src/domain/story-continuity.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { jsonObject, modelFields, parsePlan, planPrompt } from "../../src/domain/story-writing.js";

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
  const draft = { ...demoProject(), plan: null };
  const custom = { ...draft, options: { ...options, style: "只写一日小事。" } };
  const writer = turnPrompt(first(), [], [], "", "必须临时赶路");
  // 偏好是可编辑的作品内容，在各次请求中只传一份，靠近这轮选择，不拼接成系统指令。
  for (const prompt of [writer, openingPrompt(draft, seed, [], []), expansionPrompt(draft, seed, "cast", [], false),
    aidPrompt(first(), [], [], "director"), aidPrompt(first(), [], [], "ideas")]) {
    assert.equal(JSON.parse(prompt.user).创作约定, suggestedStyle);
    assert.equal(prompt.user.split(suggestedStyle).length, 2);
    assert.ok(!prompt.system.includes(suggestedStyle));
  }
  assert.ok(writer.user.indexOf("创作约定") > writer.user.indexOf("独立导演建议"));
  assert.match(JSON.parse(writer.user).推进提醒, /回避/);
  for (const prompt of [planPrompt(custom, "局部修订"), openingPrompt(custom, seed, [], []),
    expansionPrompt(custom, seed, "world", [], false)]) {
    assert.equal(JSON.parse(prompt.user).创作约定, custom.options.style);
    assert.ok(!prompt.user.includes(suggestedStyle));
  }
  const empty = turnPrompt(first(prepared.plan), [], [], "", "");
  assert.equal(JSON.parse(empty.user).创作约定, undefined);
  assert.equal(JSON.parse(empty.user).推进提醒, undefined);
  assert.equal(JSON.parse(openingPrompt(demoProject(), seed, [], []).user).创作约定, undefined);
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
  assert.match(prompt, /可辨认的现场景物/);
  assert.doesNotMatch(prompt, /两张面孔填满画幅|背景浅景深虚化/);
  assert.doesNotMatch(imageBrief(head, turn, { ...input, direction: "两人全身剪影" }, [], undefined, true), /裁在衣领|胸像近景/);
  assert.match(prompt, /画面左侧的主角，阿黎，红色旅行夹克/);
  assert.match(prompt, /画面右侧的另一人，秦青/);
  assert.match(prompt, /秦青，左臂使用义肢/);
  assert.match(prompt, /灰色短发，银色领针/);
  assert.doesNotMatch(prompt, /蓝色行李箱|铜钥匙|红色靴子/);
  const environment = imageBrief(head, turn, { ...input, kind: "scene" }, [],
    { display: { kind: "environment" }, composition: "站台上的白色长椅" }, true);
  assert.doesNotMatch(environment, /秦青|阿黎|义肢|红色旅行夹克/);
});

test("三个故事预设都保留场景画法，空镜省略人物笔触，普通分镜按现场统一光色", () => {
  const { plan, options } = demoProject();
  for (const preset of ["luminous", "painterly", "animationCel"] as const) {
    const { turn, edition } = firstEdition("story", "turn", "", plan!, { ...options, artStyle: { preset } });
    const head = edition.manuscript.head;
    const input = { kind: "scene" as const, name: "", frame: 0, turnId: turn.id, requestId: "test", direction: "", revision: 1 };
    for (const compact of [true, false]) {
      const empty = imageBrief(head, turn, input, [],
        { display: { kind: "environment" }, composition: "江面和石桥" }, compact);
      const scene = imageBrief(head, turn, input, [], undefined, compact);
      assert.match(empty, /无人环境空镜[\s\S]*江面和石桥/);
      assert.match(empty, /空气透视|冷暖色块|广告色厚涂/);
      assert.doesNotMatch(empty, /有人物时|眉眼|发束|衣褶|五官|秧秧/);
      assert.ok(scene.startsWith(empty.split("\n")[0]! + "有人物时"));
    }
  }
});

test("永久变化只抄入确认过的专行，存档恢复、审校、改稿、开演与绘影均保留玩家原文", () => {
  const draft = demoProject();
  const fact = { subject: "秦青", detail: "失去左手，左腕使用义钩。" };
  const original = "【既成事实】" + fact.subject + "：" + fact.detail;
  const rumor = { subject: "秦青", detail: "左臂受伤。" };
  const idea = ["将来可能改道。", "【主角】秦青：可能暂留。", "【既成事实】遗漏主体", original, original].join("\n");
  assert.deepEqual(initialFacts(idea), [fact]);
  const block = "【既成事实】\r\n\r\n秦青：失去左手，左腕使用义钩。\n旧港：永久关闭。\n【故事起点】\n云：醒来。";
  assert.deepEqual(initialFacts(block), [fact, { subject: "旧港", detail: "永久关闭。" }]);
  const text = JSON.stringify({ ...draft.plan, scope: "small", initialFacts: [rumor],
    topics: [1, 2, 3].map(i => ({ category: "分类" + i, title: "事项" + i, rule: "沿用" })),
    cast: [], outline: "海滨旅行" });
  assert.equal(parseBlueprint(text).initialFacts, undefined);
  const checkpoint = projectCheckpoint.parse({ version: 1, seed: parseBlueprint(text, idea), lore: [], people: [] });
  const { seed } = checkpoint;
  assert.deepEqual(seed.initialFacts, [fact]);
  assert.ok(expansionPrompt(draft, seed, "cast", ["秦青"], false).user.includes(fact.detail));
  assert.ok(openingPrompt(draft, seed, [], []).user.includes(fact.detail));
  const plan = assemblePlan(JSON.stringify({ world: { place: "海边", facts: [rumor] }, present: [], opening: ["风起。"] }), seed, [], []);
  assert.deepEqual(plan.world.facts, [fact]);
  const changed = { ...draft, plan };
  const reply = JSON.stringify({ ...plan, world: { ...plan.world, facts: [rumor] } });
  assert.deepEqual(parsePlan(reply, changed).world.facts, [fact]);
  const { turn, edition } = firstEdition("test", "turn", "", plan, draft.options);
  const head = edition.manuscript.head;
  assert.ok(turnPrompt(edition.manuscript, [], [], "", "").user.includes(fact.detail));
  const input = { kind: "cover" as const, name: "", frame: 0, turnId: turn.id, requestId: "test", direction: "", revision: 1 };
  assert.ok(imageBrief(head, turn, input).includes(fact.detail));
  changed.plan.world.facts = [];
  assert.deepEqual(parsePlan(reply, changed).world.facts, []);
});

test("开篇审读只允许对齐永久事实所涉人物的唯一原句，禁止改名、越界、改锁定项", () => {
  const { world, ...page } = demoProject().plan!;
  const p = world.people[0]!;
  p.name = "林青";
  p.locked = false;
  p.identity = "原来负责航运。左翼折断。现在负责领航。";
  p.appearance = "白羽，左翼缺失，白羽。";
  world.facts = [{ subject: "林青", detail: "左翼外侧有旧伤。" }];
  world.people.push({ ...p, name: "飞白" });
  assert.match(reviewPrompt(page, world, "", "", true).system, /corrections/);
  assert.doesNotMatch(reviewPrompt(page, world, "", "").system, /corrections/);
  const correction = { name: p.name, field: "identity", before: "左翼折断。", after: "左翼外侧有旧伤。" };
  const response = JSON.stringify({ corrections: [correction, { ...correction, field: "name", before: p.name },
    { ...correction, name: "飞白" }, { ...correction, field: "appearance", before: "白羽" },
    { ...correction, field: "appearance", before: "左翼缺失", after: "左翼有旧伤" }] });
  const corrected = alignDraft(response, world);
  assert.deepEqual(corrected.people[0], { ...p, identity: "原来负责航运。左翼外侧有旧伤。现在负责领航。", appearance: "白羽，左翼有旧伤，白羽。" });
  assert.equal(corrected.people[1], world.people[1]);
  assert.equal(p.identity, "原来负责航运。左翼折断。现在负责领航。");
  p.locked = true;
  assert.deepEqual(alignDraft(response, world), world);
});

test("群像已齐但核心标签漏标时保留目录，按已有联系加深分稿，真正缺角仍重试", () => {
  const draft = demoProject();
  const topics = Array.from({ length: 19 }, (_, i) => ({ category: "领域" + (i % 5), title: "生计" + i, rule: "沿海通行规定" }));
  const cast = [
    { name: "冬青", role: "不愿放弃老师雪枝的研究", core: true },
    { name: "海星", role: "海港的船匠", core: false },
    { name: "雪枝", role: "研究员", core: false },
    { name: "明宇", role: "冬青的同学，与雪枝相识", core: false },
  ];
  const parse = (count: number, size = topics.length) => parseBlueprint(JSON.stringify({ ...draft.plan,
    scope: "serial", outline: "去海边", topics: topics.slice(0, size), cast: cast.slice(0, count) }));
  const result = parse(4);
  assert.deepEqual(result.topics, topics);
  assert.deepEqual(result.cast.map(p => p.name), cast.map(p => p.name));
  assert.deepEqual(result.cast.filter(p => p.core).map(p => p.name), ["冬青", "雪枝"]);
  assert.throws(() => parse(1), { code: "STORY_OUTLINE_INCOMPLETE" });
  assert.throws(() => parse(4, 2), { code: "STORY_OUTLINE_INCOMPLETE" });
});
