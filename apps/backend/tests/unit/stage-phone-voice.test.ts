import assert from "node:assert/strict";
import test from "node:test";
import { compileStageCardForChannel, resolveActiveRoleCardProjection } from "../../src/application/role/role-card-compiler.js";
import { parseMarkdownUnits, resolveStagePhoneVoiceHint } from "../../src/domain/stage-card-markdown.js";

test("结构化 Markdown 的自定义口吻标题随阶段替换，短信不混入拆拍和现场特供条目", () => {
  const cardSet = parseMarkdownUnits([
    {
      fileName: "stage1.md",
      text: [
        "# 小雨 —— 阶段一：借书", "## 身份设定", "书店常客。", "## 双轨输出格式",
        "- **旁白轨约束**：", "  - **旁白语气**：怀旧的独白。",
        "- **台词轨约束**：", "  - **单句拆拍**：停顿时描写窗外。",
        "  - **含蓄的口语边界**：说话简净，不用客套话。", "  - **称呼规则**：叫{{user}}。",
      ].join("\n"),
    },
    {
      fileName: "stage2.md",
      text: [
        "# 小雨 —— 阶段二：共读", "## 身份设定", "一同读书。", "## 双轨输出格式",
        "- **台词轨约束**：", "  - **放松后的语感**：", "    - 日常说话半开玩笑。",
        "    - 表演时面向台下招手。", "  - **称呼规则**：叫小名。",
      ].join("\n"),
    },
  ], false).stageCardSet;
  const [early, late] = cardSet.stages;
  assert.ok(early && late);
  assert.equal(early.phoneVoiceHint, "说话简净，不用客套话。 叫{{user}}。");
  assert.equal(late.phoneVoiceHint, "日常说话半开玩笑。 叫小名。");
  assert.ok(early.style?.includes("停顿时描写窗外。"));
  const stored = { ...early, phoneVoiceHint: "叫{{user}}。" };
  const input = { cardSet, activeStage: stored, displayName: "小雨", userCallName: "阿林" };
  const phone = compileStageCardForChannel({ ...input, channel: "phone" });
  assert.equal(phone.sceneXml, null);
  assert.equal(phone.phoneVoiceHint, "当前阶段手机口吻边界：说话简净，不用客套话。 叫阿林。");
  const scene = compileStageCardForChannel({ ...input, channel: "scene" });
  assert.equal(scene.phoneVoiceHint, null);
  assert.ok(scene.sceneXml?.includes("停顿时描写窗外。"));
  const projection = resolveActiveRoleCardProjection({
    ...input, definition: { text: "", payload: { stageCardSet: { ...cardSet, stages: [stored, late] } } },
  });
  assert.equal(projection.voiceHint, "说话简净，不用客套话。 叫阿林。");
  assert.equal(stored.phoneVoiceHint, "叫{{user}}。");
});

test("独立指定的手机口吻优先于现场口语提示，手工保存值不被重新推导", () => {
  const style = "- **口语边界**：正式寒暄。\n- **短信口吻**：用短句，省去寒暄。";
  assert.equal(resolveStagePhoneVoiceHint({ style }), "用短句，省去寒暄。");
  assert.equal(resolveStagePhoneVoiceHint({ style, phoneVoiceHint: "只称名字。" }), "只称名字。");
  assert.equal(resolveStagePhoneVoiceHint({ style: "- **拆拍规则**：两句一停。" }), undefined);
  assert.equal(resolveStagePhoneVoiceHint({ style: "- **旁白轨约束**\n  - **语气**：独白。\n- **口语边界**：平实。" }), "平实。");
  assert.equal(resolveStagePhoneVoiceHint({ style: "- **口语边界**：正式。\n- **短信口吻**：\n  - **称呼规则**：叫小名。\n  - 用短句。" }), "叫小名。 用短句。");
  assert.equal(resolveStagePhoneVoiceHint({ boundary: "- **关系护栏**：\n  - **称呼规则**：称呼全名。" }), "称呼全名。");
});
