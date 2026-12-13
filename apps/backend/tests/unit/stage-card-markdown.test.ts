import assert from "node:assert/strict";
import test from "node:test";
import { parseRoleCardFiles } from "../../src/application/role/role-card-importer.js";
import { parseMarkdownUnits } from "../../src/domain/stage-card-markdown.js";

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
