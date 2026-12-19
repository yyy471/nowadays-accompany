import assert from "node:assert/strict";
import test from "node:test";
import { parseRoleCardFiles } from "../../src/application/role/role-card-importer.js";
import { parseMarkdownUnits, parseSimpleFrontmatter } from "../../src/domain/stage-card-markdown.js";

test("Markdown 流转按列表分条，键顺序、空行和引号不影响规则归属与旧卡缺省", async () => {
  const text = [
    "---",
    "stageId: start",
    "transitions:",
    "  - actorScope: 'mutual'",
    "    trigger: 双方共同签收。",
    "    minimumDistinctEvents: 3",
    "    exclude: 只收到转述。",
    "    evidenceMode: \"progressive\"",
    "    toStageId: done",
    "",
    "  - minimumDistinctEvents: 16",
    "    toStageId: done",
    "    actorScope: role",
    "    trigger: 完成所有核对。",
    "  - trigger: \"用户确认: 归档\"",
    "    toStageId: done",
    "    evidenceMode: event",
    "    actorScope: user",
    "    minimumDistinctEvents: 1",
    "  - toStageId: done",
    "    trigger: 旧版条件。",
    "order: 1",
    "---",
    "# 接件",
    "等待签收。",
  ].join("\n");
  const expected = [
    { toStageId: "done", trigger: "双方共同签收。", exclude: "只收到转述。", evidenceMode: "progressive", actorScope: "mutual", minimumDistinctEvents: 3 },
    { toStageId: "done", trigger: "完成所有核对。", actorScope: "role", minimumDistinctEvents: 16 },
    { toStageId: "done", trigger: "用户确认: 归档", evidenceMode: "event", actorScope: "user", minimumDistinctEvents: 1 },
    { toStageId: "done", trigger: "旧版条件。" },
  ];
  assert.deepEqual(parseSimpleFrontmatter(text).transitions, expected);
  const preview = await parseRoleCardFiles([
    { fileName: "start.md", data: Buffer.from(text) },
    { fileName: "done.md", data: Buffer.from("---\nstageId: done\norder: 2\ntransitions: []\n---\n# 归档") },
  ]);
  assert.deepEqual(preview.stageCardSet.stages.map(stage => stage.transitions), [expected, []]);
});

test("Markdown 明示非法证据字段时，文件头和追加预览均报告出错字段，禁止回落为普通规则", async () => {
  for (const [key, values] of [
    ["minimumDistinctEvents", ["0", "17", "-1", "1.5", "1e1", "abc", ""]],
    ["actorScope", ["all", "''"]],
    ["evidenceMode", ["automatic", ""]],
  ] as const) {
    for (const value of values) {
      const text = [
        "---", "stageId: sign", "transitions:", "  - toStageId: done",
        "    trigger: 已经签收。", `    ${key}: ${value}`, "---", "# 签收",
      ].join("\n");
      const error = { code: "STAGE_CARD_INVALID", message: new RegExp(key) };
      assert.throws(() => parseSimpleFrontmatter(text), error, `${key}=${value}`);
      await assert.rejects(parseRoleCardFiles([{ fileName: "sign.md", data: Buffer.from(text) }], { forStageAppend: true }), error);
    }
  }
});

test("文件头注释不会分割阶段，旧卡空排除项及未写次数的渐进规则保持缺省", () => {
  const text = [
    "---", "# 作者备注", "stageId: start", "transitions:",
    "  - exclude:", "    toStageId: done", "    trigger: 多次核对。",
    "  # 次数按卡片原文判断", "    evidenceMode: progressive",
    "---", "# 复查", "检查交接材料。",
  ].join("\r\n");
  const { stages } = parseMarkdownUnits([{ fileName: "start.md", text }], true).stageCardSet;
  assert.deepEqual(stages.map(stage => stage.stageId), ["start"]);
  assert.deepEqual(stages[0]?.transitions, [{ toStageId: "done", trigger: "多次核对。", evidenceMode: "progressive" }]);
});

test("同一条 Markdown 规则内的重复字段不能覆盖前值", () => {
  const text = [
    "---", "transitions:", "  - actorScope: all", "    actorScope: user",
    "    toStageId: done", "    trigger: 已签收。", "---", "# 签收",
  ].join("\n");
  assert.throws(() => parseSimpleFrontmatter(text), { code: "STAGE_CARD_INVALID", message: /actorScope 重复/ });
});

test("文件头仅接受本层字段，嵌套对象、子列表和文本块不参与流转", () => {
  const text = [
    "---", "stageId: start", "transitions:",
    "  - toStageId: done", "    extra:", "      actorScope: role", "      evidenceMode: progressive",
    "      minimumDistinctEvents: 17", "    trigger: 旧规则。",
    "    details: |", "      actorScope: role", "      minimumDistinctEvents: 9",
    "    otherRules:", "      - toStageId: nested", "        trigger: 内层。",
    "  - extra:", "      actorScope: all", "    toStageId: done", "    trigger: 新规则。", "    actorScope: user",
    "settings:", "  stageId: nested", "  transitions:", "    - toStageId: nested", "      trigger: 其他。",
    "order: 2", "---", "# 测试",
  ].join("\n");
  assert.deepEqual(parseSimpleFrontmatter(text), {
    stageId: "start", order: 2, body: "# 测试",
    transitions: [{ toStageId: "done", trigger: "旧规则。" }, { toStageId: "done", trigger: "新规则。", actorScope: "user" }],
  });
});

test("列表和标量尾注不丢规则、不绕过校验，重复顶层流转不能覆盖前值", () => {
  const text = [
    "---", "transitions: # 协议", "- # 第一条", "  toStageId: done",
    "  trigger: '签收 #3' # 编号 '原文'", '  actorScope: "role" # "本人"', "  minimumDistinctEvents: '2' # 次数 '两次'",
    "---", "# 入口",
  ].join("\n");
  assert.deepEqual(parseSimpleFrontmatter(text).transitions,
    [{ toStageId: "done", trigger: "签收 #3", actorScope: "role", minimumDistinctEvents: 2 }]);
  assert.throws(() => parseSimpleFrontmatter(text.replace("'2'", "'17'")),
    { code: "STAGE_CARD_INVALID", message: /minimumDistinctEvents/ });
  assert.throws(() => parseSimpleFrontmatter(text.replace("---\n#", "transitions: []\n---\n#")),
    { code: "STAGE_CARD_INVALID", message: /transitions 重复/ });
  assert.deepEqual(parseSimpleFrontmatter("---\ntransitions: [] # 手动\n---\n# 入口").transitions, []);
});

test("整卡与追加共用 Markdown 解析，逆序上传不改变原稿、开场白标识与流转归属", async () => {
  const profile = "# 小雨 —— 阶段一：相识\n\n没有把钱交给你。";
  const trigger = "你当面签收，代签不算。";
  const units = [
    { fileName: "stage2.md", text: "# 小雨 —— 阶段二：熟识\n\n还在等你的回信。" },
    { fileName: "stage1.md", text: profile + "\n\n## 阶段转换\n\n" + trigger + "\n\n## 开场白\n\n你好。" },
  ];
  const files = units.map(({ fileName, text }) => ({ fileName, data: Buffer.from(text) }));
  for (const forStageAppend of [false, true]) {
    const preview = parseMarkdownUnits(units, forStageAppend);
    assert.deepEqual(await parseRoleCardFiles(files, { forStageAppend }), preview);
    const { stages, greetings } = preview.stageCardSet;
    assert.deepEqual(stages.map(stage => stage.stageId), ["stage_1", "stage_2"]);
    assert.equal(stages[0]?.profile, profile);
    assert.deepEqual(stages[0]?.transitions, forStageAppend ? [] : [{ toStageId: "stage_2", trigger }]);
    assert.deepEqual(stages[0]?.extraSections, forStageAppend ? [{ title: "流转原文", content: trigger }] : undefined);
    assert.deepEqual(greetings, [{
      id: forStageAppend ? "md_7d111776d81b5e777c7dad303f8cbb74_g1" : "greet_1_1",
      title: "开场白 1", content: "你好。", stageId: "stage_1",
    }]);
    assert.deepEqual(preview.warnings, []);
  }
});
