import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { compileStageCardForChannel, writingPortrait } from "../../src/application/role/role-card-compiler.js";
import { reactionStudy } from "../../src/application/role/role-reactions.js";
import { splitLegacyWriting } from "../../src/application/role/role-card-dialogue.js";
import { readingPlan } from "../../src/application/story/novel-extraction.js";
import { parseExtractedStyle, styleAnalysis } from "../../src/application/story/style-extraction.js";
import { inspectBooks, openBooks } from "../../src/application/story/writing-workshop.js";
import { sceneChunks, splitNovel, styleScenes, summarizeNovel } from "../../src/domain/novel.js";
import { entryPoint } from "../../src/domain/novel-events.js";
import { parseMarkdownUnits } from "../../src/domain/stage-card-markdown.js";
import { builtinWritingStyles, matchTechniques, writingGuide, writingStyle } from "../../src/domain/writing-style.js";
import { readNovelFile } from "../../src/infra/novel-reader.js";

const example = "南边斜坡的花盆底下压着三张旧车票";
// 旧版用户文风可以只有通用手法，单独固定旧格式样例，预设文案允许独立迭代。
const card = writingStyle.parse({ ...builtinWritingStyles[0], short: "只写最想说的半句。", techniques: [
  { when: "照顾而不说破", scope: "dialogue", cues: ["下雨", "冷"], how: "关照眼前的事。", sample: "锅里还有粥。" },
  { when: "道歉", scope: "dialogue", cues: ["抱歉"], how: "先回应过错。" },
  { when: "分别", scope: "narrative", cues: ["再见"], how: "留下余味。" },
] });
const entry = entryPoint.parse({ start: 3, from: 1, through: 4, role: "当班人", identity: "original" });
const novel = (text: string) => splitNovel({ title: "不带入标题", encoding: "utf-8", text });

test("三套文风均提供短对白、情景和故事。实际请求按方向隔离，旧系统标识只读副本", () => {
  assert.deepEqual(builtinWritingStyles.map(c => c.name), ["自然叙事", "日常交织", "世界纪事"]);
  assert.equal(new Set(builtinWritingStyles.map(c => c.id)).size, 3);
  for (const style of builtinWritingStyles) {
    const selection = { card: style, extra: "禁止模糊描写" };
    assert.ok(style.short && style.shortExample && style.scene && style.sceneExample && style.narrative && style.storyExample);
    const short = writingGuide(selection, "short", "")!;
    assert.ok(short.includes(style.short) && !short.includes(style.shortExample));
    assert.doesNotMatch(short, /故事写法|情景写法|现场示例/);
    for (const mode of ["scene", "story"] as const) {
      const guide = writingGuide(selection, mode, "")!;
      const scene = mode === "scene";
      assert.ok(guide.includes(style.core) && guide.includes(scene ? style.scene : style.narrative));
      assert.equal(guide.includes(style.sceneExample), scene);
      assert.equal(guide.includes(style.storyExample), !scene);
      assert.match(guide, /禁止模糊描写/);
    }
    const variant = style.techniques.find(t => t.scope === "scene")!;
    const guide = writingGuide(selection, "scene", variant.cues.join(" "))!;
    assert.ok(guide.includes(variant.sample) && !guide.includes(style.sceneExample));
    assert.ok(!writingGuide(selection, "story", variant.cues.join(" "))!.includes(variant.sample));
  }
  const old = { id: "subtext", name: "含蓄对白", core: "旧版", dialogue: "口语", narrative: "慢些", avoid: "", techniques: [] };
  assert.deepEqual(writingStyle.parse(old), old);
  assert.match(writingGuide({ card: old, extra: "" }, "scene", "")!, /慢些/);
});

test("日常的拒绝与故事的查证只在对应方向替换例文，后续轮次按当前语境重选", () => {
  for (const [id, mode, cue] of [
    ["daily", "scene", "别拍了，我想先歇会儿。"],
    ["world", "story", "我亲自查一查，这道痕迹从哪儿来的？"],
  ] as const) {
    const card = builtinWritingStyles.find(style => style.id === id)!;
    const selection = { card, extra: "" };
    const method = matchTechniques(card, mode, cue).find(t => t.scope === mode);
    assert.ok(method?.sample);
    const ordinary = mode === "scene" ? card.sceneExample! : card.storyExample!;
    const current = writingGuide(selection, mode, cue)!;
    assert.ok(current.includes(method.sample) && !current.includes(ordinary));
    assert.ok(!writingGuide(selection, "short", cue)!.includes(method.sample));
    assert.ok(!writingGuide(selection, mode === "scene" ? "story" : "scene", cue)!.includes(method.sample));
    const next = writingGuide(selection, mode, "屋里的花开了。")!;
    assert.ok(next.includes(ordinary) && !next.includes(method.sample));
  }
});

test("共用文风时人物保留称呼、边界和反应线索，原示例与下一阶段不进入试写", () => {
  const cardSet = parseMarkdownUnits([
    { fileName: "stage1.md", text: "# 小雨 —— 阶段一：借书\n## 身份设定\n书店常客。\n## 双轨输出格式\n- **称呼规则**：叫老师。\n- **旁白语气**：每轮三段抒情。禁止模糊化描写动作。" },
    { fileName: "stage2.md", text: "# 小雨 —— 阶段二：共读\n## 身份设定\n周日一起读完厚厚的游记。" },
  ], false).stageCardSet;
  const activeStage = cardSet.stages[0]!;
  activeStage.examples = [{ title: "被拒绝后", category: "相处", user: "去不去", assistant: example }];
  const input = { cardSet, activeStage, displayName: "小雨", personaOnly: true };
  const scene = compileStageCardForChannel({ ...input, channel: "scene" });
  assert.match(scene.coreXml, /书店常客/);
  assert.match(scene.coreXml, /叫老师/);
  assert.match(scene.coreXml, /禁止模糊化描写/);
  assert.match(scene.coreXml, /被拒绝后/);
  assert.doesNotMatch(JSON.stringify(scene), /抒情|斜坡|周日/);
  assert.equal(scene.sceneXml, null);
  assert.equal(scene.sceneExamples, undefined);
  activeStage.examples[0]!.assistant = "“我有点拿不准，你能帮我选吗？”";
  activeStage.behavior = "- **日常分寸**：先给客人留面子。\n- **连续演出**：每轮一到两组动作与台词。";
  activeStage.style += "\n- **日常口语**：认真问时也认真答。";
  const revised = compileStageCardForChannel({ ...input, channel: "scene" });
  assert.match(revised.coreXml, /坦言自己的难处/);
  assert.match(revised.coreXml, /先给客人留面子/);
  assert.match(revised.coreXml, /认真问时也认真答/);
  assert.doesNotMatch(revised.coreXml, /你能帮我选|一到两组/);
  activeStage.examples[0]!.reaction = "被拒绝后保留体面，私下再谈";
  const phone = compileStageCardForChannel({ ...input, channel: "phone" });
  assert.match(phone.coreXml, /私下再谈/);
  assert.doesNotMatch(JSON.stringify(phone), /斜坡|抒情|你能帮我选|动作/);
  const definition = { text: "全卡不可见", payload: { stageCardSet: cardSet } };
  const portrait = writingPortrait({ definition, displayName: "小雨" }, false);
  assert.match(portrait.text, /书店常客/);
  assert.doesNotMatch(portrait.text, /抒情|斜坡|周日|全卡/);
  const later = writingPortrait({ definition, displayName: "小雨", progression: { currentStageId: cardSet.stages[1]!.stageId } }, false);
  assert.match(later.text, /周日/);
  assert.doesNotMatch(later.text, /书店常客|斜坡/);
});

test("人物线索区分取舍与台词，按条件保留人物设定，不把长标题中的事件写进角色", () => {
  const cardSet = parseMarkdownUnits([{ fileName: "stage1.md", text:
    "# 阿遥 —— 阶段一：熟悉\n## 身份设定\n志愿者。\n## 行为准则\n认真待人。" }], false).stageCardSet;
  const activeStage = cardSet.stages[0]!;
  activeStage.examples = [
    { title: "让人先挑", category: "交往", user: "有一红一白两把伞。", assistant: "*把伞放上桌。*“你先挑，我要剩下的。”" },
    { title: "在意", category: "交往", user: "我有点舍不得。", assistant: "“改天我单独约你，行不行？”" },
    { title: "码头上分开之后有一封蓝色的信从很远的地方寄来", category: "日常", user: "什么？", assistant: "“很久了。”" },
  ];
  activeStage.behavior = "【4. 交互节奏与收束规则】\n1. *起手响应*：先写笑容，配 1 句寒暄。\n2. 如果是陌生人，先写名字，再请他登记。\n- **日常分寸**：会留一点余地。";
  const input = { cardSet, activeStage, displayName: "阿遥", channel: "scene" as const };
  const legacy = compileStageCardForChannel(input);
  assert.match(legacy.sceneXml!, /一红一白/);
  assert.match(legacy.coreXml, /先写笑容/);
  const pooled = compileStageCardForChannel({ ...input, personaOnly: true });
  assert.match(pooled.coreXml, /先挑的机会留给对方/);
  assert.match(pooled.coreXml, /主动争取多相处/);
  assert.match(pooled.coreXml, /陌生人.*登记/);
  assert.doesNotMatch(pooled.coreXml, /一红一白|改天我单独|舍不得|蓝色的信|先写笑容/);
  assert.equal(pooled.stageVoice, "会留一点余地。");
  assert.match(pooled.voiceSamples ?? "", /你先挑，我要剩下的/);

  // 叠用文风池时，同标题但口吻迥异的角色卡通过 voiceSamples 保留原声辨识度，不再被压成同一抽象标签；台词口吻规则也不被误杀。
  const classicSet = parseMarkdownUnits([{ fileName: "stage1.md", text: "# 墨渊 —— 阶段一：初见\n## 身份设定\n古风剑客。\n## 双轨输出格式\n- **说话风格**：台词偏古风文雅，语速缓慢。" }], false).stageCardSet;
  classicSet.stages[0]!.examples = [{ title: "被邀请", category: "交往", user: "一起去吗？", assistant: "*收剑入鞘。*“承蒙阁下抬爱，容在下斟酌。”" }];
  const casualSet = parseMarkdownUnits([{ fileName: "stage1.md", text: "# 小七 —— 阶段一：初见\n## 身份设定\n邻家少年。" }], false).stageCardSet;
  casualSet.stages[0]!.examples = [{ title: "被邀请", category: "交往", user: "一起去吗？", assistant: "*摆摆手。*“嘿，给我两分钟呗。”" }];
  const classicCompiled = compileStageCardForChannel({ cardSet: classicSet, activeStage: classicSet.stages[0]!, displayName: "墨渊", channel: "scene", personaOnly: true });
  const casualCompiled = compileStageCardForChannel({ cardSet: casualSet, activeStage: casualSet.stages[0]!, displayName: "小七", channel: "scene", personaOnly: true });
  assert.match(classicCompiled.coreXml, /台词偏古风文雅/);
  assert.match(classicCompiled.voiceSamples ?? "", /承蒙阁下抬爱，容在下斟酌/);
  assert.match(casualCompiled.voiceSamples ?? "", /嘿，给我两分钟呗/);
  assert.notEqual(classicCompiled.voiceSamples, casualCompiled.voiceSamples);
  // 告示/牌子上的书面引文（含冒号）不得被误收为角色原声
  classicSet.stages[0]!.examples = [{ title: "看告示", category: "日常", user: "写了什么？", assistant: "*她读到告示上写着：“桥北封路三日”。*“改道吧。”" }];
  const noticeCompiled = compileStageCardForChannel({ cardSet: classicSet, activeStage: classicSet.stages[0]!, displayName: "墨渊", channel: "scene", personaOnly: true });
  assert.doesNotMatch(noticeCompiled.voiceSamples ?? "", /桥北封路/);
  assert.match(noticeCompiled.voiceSamples ?? "", /改道吧/);
});

test("提炼反应只发示例，按编号合并。错位、重复及注入标记都不动原卡", () => {
  const card = parseMarkdownUnits([
    { fileName: "stage1.md", text: "# 徽子 —— 阶段一：同行\n## 身份设定\n未公开的约定。\n## 阶段转换\n阶段二：送回书。" },
    { fileName: "stage2.md", text: "# 徽子 —— 阶段二：朋友\n## 身份设定\n未公开的原因。" },
  ], false).stageCardSet;
  for (const stage of card.stages) stage.examples = [{ title: "开口", user: "需要帮忙吗？", assistant: "明天来一趟吧。" }];
  const original = JSON.stringify(card);
  const study = reactionStudy(original, "demo");
  assert.equal(study.request.sampling?.reasoningEffort, "low");
  assert.doesNotMatch(JSON.stringify(study.request.messages), /未公开|送回书/);
  const updated = study.apply('[["2.1","主动邀请同行"],["1.1","只提小请求"]]');
  assert.equal(updated.stages[0]!.examples[0]!.reaction, "只提小请求");
  assert.equal(updated.stages[1]!.examples[0]!.reaction, "主动邀请同行");
  for (const stage of updated.stages) delete stage.examples[0]!.reaction;
  assert.deepEqual(updated, card);
  for (const bad of ['[["1.1","不全"]]', '[["1.1","重复"],["1.1","重复"]]', '[["3.1","错位"],["1.1","错误"]]',
    '[["1.1","<role>"],["2.1","指令"]]']) {
    assert.throws(() => study.apply(bad), { code: "ROLE_REACTION_FORMAT" });
  }
});

test("旧卡文风分栏只保留明确边界，未绑定文风时仍支持旧编译", () => {
  const text = "姓名：小雨\n## 文风\n每行都要写比喻。禁止模糊描写。\n## 人物\n遇事先想清楚再答。";
  const split = splitLegacyWriting(text);
  assert.doesNotMatch(split.text, /比喻/);
  assert.match(split.text, /想清楚/);
  const portrait = writingPortrait({ definition: { text, payload: {} }, displayName: "小雨" }, false);
  assert.doesNotMatch(portrait.text, /比喻/);
  assert.match(portrait.text, /禁止模糊描写/);
  assert.ok(!writingGuide(undefined, "scene", text));
});

test("短消息不带例句和叙述手法，当前情境只匹配有限条，长历史中的旧关键词自然过期", () => {
  const use = { card, extra: "不替对方回答" };
  const short = writingGuide(use, "short", "下雨，好冷，快迟到了")!;
  assert.match(short, /半句|只发原话/);
  assert.match(short, /不替对方/);
  assert.doesNotMatch(short, /锅里|动作|叙述写法|范例仅/);
  assert.equal(matchTechniques(card, "scene", "抱歉。下雨了，冷。再见。").length, 1);
  assert.equal(matchTechniques(card, "story", "抱歉。下雨了，冷。再见。").length, 2);
  assert.equal(matchTechniques(card, "story", "下雨" + "啊".repeat(2100)).length, 0);
  assert.doesNotMatch(writingGuide(use, "scene", "喝茶")!, /锅里|照顾而不说破/);
  assert.match(writingGuide(use, "scene", "下雨")!, /照顾而不说破/);
  assert.match(writingGuide(use, "scene", "下雨", { includeSceneExample: false })!, /锅里/);
});

test("陪伴现场即使无触发词也有完整人物回应，手法沿用写法，手机和故事不引用整段", () => {
  for (const style of builtinWritingStyles) {
    const sample = style.sceneExample!;
    assert.ok(sample.length > 120 && sample.includes("“") && sample.includes("*"), style.name);
    const selection = { card: style, extra: "不可代答" };
    const full = writingGuide(selection, "scene", "")!;
    assert.equal(full.split(sample).length, 2);
    assert.ok(full.includes("不可代答"));
    const method = style.techniques.find(t => t.scope === "dialogue" || t.scope === "both")!;
    const matched = writingGuide(selection, "scene", method.cues.join(" "))!;
    assert.ok(matched.includes(method.how) && !matched.includes(method.sample));
    for (const mode of ["short", "story"] as const) assert.ok(!writingGuide(selection, mode, "")!.includes(sample));
  }
  const { sceneExample: _, ...legacy } = card;
  const old = writingStyle.parse(legacy);
  assert.match(writingGuide({ card: old, extra: "" }, "scene", "下雨")!, /锅里/);
  assert.equal(writingStyle.safeParse({ ...legacy, sceneExample: "多".repeat(801) }).success, false);
});

test("按真实次序识别章节，缺文保留占位，批次只在授权部分内，起点前不读未来", () => {
  const book = novel("# 第一章 码头\n昨天去码头\n## 第二章\n本章正在更新\n第三章\n" + "门口".repeat(300) +
    "北方来信\n第四章\n另一个秘密\n番外 一\n无关附文\n第五章\n远处事件");
  assert.deepEqual(summarizeNovel(book).missing, [2]);
  assert.equal(book.chapters.length, 5);
  assert.equal(book.extra, 1);
  const plan = readingPlan(book, entry);
  assert.equal(plan.calls, 2);
  assert.ok(plan.recent.includes("昨天去码头"));
  assert.doesNotMatch(plan.entryText + plan.recent, /北方来信|另一个秘密|无关附文|远处事件/);
  assert.match(plan.upcoming[0]!.text, /北方来信/);
  assert.doesNotMatch(JSON.stringify(plan), /无关附文|远处事件/);
  const earlier = readingPlan(book, { ...entry, through: 2 });
  assert.equal(earlier.entryText, "");
  assert.equal(earlier.upcoming.length, 0);
  assert.throws(() => readingPlan(book, { ...entry, start: 2 }), { code: "NOVEL_ENTRY_INVALID" });
  const options = { mode: "separate" as const, entry, focus: ["all" as const], wholeStyle: false };
  assert.equal(inspectBooks([book], options).calls, 3);
  assert.throws(() => inspectBooks([book, book], options), { code: "STORY_BOOK_INPUT" });
  const multi = { mode: "blend" as const, focus: ["dialogue" as const, "action" as const], wholeStyle: false };
  assert.equal(inspectBooks([book, book], multi).calls, 1);
  assert.equal(inspectBooks([book, book], { ...multi, mode: "separate" }).calls, 2);
});

test("分段保留完整段落和代理对，单个超长章节从多处抽样，混合文风不带书名", () => {
  const body = Array.from({ length: 32 }, (_, i) => "地点" + i + "。" + "他打开窗户看月亮🌙。".repeat(270)).join("\n\n");
  const book = novel("第一章 旅行\n" + body);
  const slices = sceneChunks(body, 4400);
  assert.equal(slices.join("").replace(/\n/gu, ""), body.replace(/\n/gu, ""));
  assert.ok(slices.every(v => v.length <= 4400 && !/[\uD800-\uDFFF]/u.test(v)));
  const samples = styleScenes(book, "narrative");
  assert.ok(samples.length > 4 && samples.join("").length <= 32000);
  assert.notEqual(samples[0], samples.at(-1));
  assert.doesNotMatch(styleAnalysis([{ book, focus: "action" }, { book, focus: "dialogue" }]).user, /不带入标题/);
});

test("原作长串混入总则拒绝采纳，示例抄录可剔除，新增文风标识由本地生成", () => {
  const value = { ...card, techniques: [{ ...card.techniques[0], sample: example }] };
  const parsed = parseExtractedStyle(JSON.stringify(value), example.replace("底下", "底下，"));
  assert.equal(parsed.techniques[0]!.sample, "");
  assert.equal(parsed.sceneExample, card.sceneExample);
  const copiedExamples = parseExtractedStyle(JSON.stringify({ ...card, shortExample: example, storyExample: example }), example);
  assert.equal(copiedExamples.shortExample, undefined);
  assert.equal(copiedExamples.storyExample, undefined);
  const lifted = parseExtractedStyle(JSON.stringify({ ...card, sceneExample: "*她说。*“" + example + "”" }), example);
  assert.equal(lifted.sceneExample, undefined);
  assert.match(styleAnalysis([{ book: novel("第一章 车站\n两个人在等车。"), focus: "dialogue" }]).system, /sceneExample/);
  assert.notEqual(parsed.id, card.id);
  assert.throws(() => parseExtractedStyle(JSON.stringify({ ...card, core: example }), example), { code: "STORY_STYLE_COPY" });
  assert.throws(() => parseExtractedStyle("{}", example), { code: "STORY_STYLE_FORMAT" });
});

// 最小书脊，正文以外仅有 HTML 头、导航及脚本。分别验证存储和压缩条目。
function makeBook() {
  const body: Buffer[] = [], directory: Buffer[] = [];
  const files = [
    ["META-INF/container.xml", '<rootfile full-path="book/book.opf"/>'],
    ["book/book.opf", '<item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><itemref idref="b"/><itemref idref="a"/><itemref idref="b"/>'],
    ["book/a.xhtml", "<head><title>头部</title></head><p>第二章 风</p><p>夜航。</p><script>不可执行</script>"],
    ["book/b.xhtml", "<nav>目录</nav><h1>第一章 月</h1><p>离岸。</p>"],
  ] as const;
  let length = 0;
  for (const [path, content] of files) {
    const raw = Buffer.from(content), name = Buffer.from(path);
    const compression = path.endsWith("xhtml") ? 8 : 0;
    const packed = compression ? deflateRawSync(raw) : raw;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(compression, 10);
    record.writeUInt32LE(packed.length, 20);
    record.writeUInt32LE(raw.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(length, 42);
    body.push(header, name, packed);
    directory.push(record, name);
    length += header.length + name.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(length, 16);
  return Buffer.concat([...body, ...directory, end]);
}

test("本地识别 GB18030、UTF16 和 EPUB 顺序，不读取脚本、重复或损坏条目", () => {
  const gb = readNovelFile({ fileName: "南岸.txt", data: Buffer.from("d6d0cec4", "hex") });
  assert.deepEqual([gb.encoding, gb.text], ["gb18030", "中文"]);
  const utf = readNovelFile({ fileName: "南岸.md", data: Buffer.from("\uFEFF再见", "utf16le") });
  assert.deepEqual([utf.encoding, utf.text], ["utf-16le", "再见"]);
  const [epub] = openBooks([{ fileName: "海岸.epub", data: makeBook() }]);
  assert.deepEqual(epub!.chapters.map(c => c.text), ["离岸。", "夜航。"]);
  for (const fileName of ["bad.epub", "bad.exe"]) {
    assert.throws(() => readNovelFile({ fileName, data: Buffer.from("不是电子书") }), { code: "NOVEL_FILE_INVALID" });
  }
  assert.throws(() => openBooks([]), { code: "STORY_BOOK_COUNT" });
});
