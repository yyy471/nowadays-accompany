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

test("编号语体携带适用情境，兼容已有导入结果，旁白和手写口吻不受影响", () => {
  const style = [
    "- **旁白轨约束**：", "  1. *日常*：描写木纹。",
    "- **台词轨约束**：", "  - **混合语言风格**：",
    "    1. *日常主力（约70%现代白话）*：简短利落。",
    "    2. *雅致点睛*：说到古琴时，偶尔用雅语。",
    "    3、*一点调侃*：只在熟人面前开玩笑。",
    "    4. *舞台动作*：抬手致意。",
    "  - **台词净度与称呼**：称对方为先生。",
  ].join("\n");
  const hint = resolveStagePhoneVoiceHint({style});
  assert.match(hint!, /70%现代白话.*说到古琴时.*只在熟人面前开玩笑.*称对方为先生/u);
  assert.doesNotMatch(hint!, /木纹|抬手|舞台/u);
  assert.equal(resolveStagePhoneVoiceHint({style,phoneVoiceHint:"称对方为先生。"}), hint);
  assert.equal(resolveStagePhoneVoiceHint({style,phoneVoiceHint:"自己填的语气。"}), "自己填的语气。");
  assert.equal(resolveStagePhoneVoiceHint({style:style+"\n- **手机口吻**：只写晚安。"}), "只写晚安。");
});

test("口吻父项按作者次序保留自定义主调与例外，旧导入只留下的次调可补全", () => {
  const style = [
    "- **口吻**：",
    "  1. *高频主调（90%）*：三字一顿，仿电码。",
    "  2. *雅致点睛（10%）*：偶尔引用诗句。",
  ].join("\n");
  const prior = "雅致点睛（10%）：偶尔引用诗句。";
  const full = "高频主调（90%）：三字一顿，仿电码。 " + prior;
  assert.equal(resolveStagePhoneVoiceHint({ style }), full);
  assert.equal(resolveStagePhoneVoiceHint({ style, phoneVoiceHint: prior }), full);
  const manual = prior + " 仅发给值班员。";
  assert.equal(resolveStagePhoneVoiceHint({ style, phoneVoiceHint: manual }), manual);
  const explicit = style + "\n- **手机口吻**：只报编号。";
  assert.equal(resolveStagePhoneVoiceHint({ style: explicit }), "只报编号。");
  assert.equal(resolveStagePhoneVoiceHint({ style: explicit, phoneVoiceHint: manual }), manual);
});

test("口吻列表保留自定义条件，排除现场和格式的子树，到同级段落结束", () => {
  const style = [
    "- **口吻**：先报编号。",
    "  - **断联前**：",
    "    1. *橙灯*：把数字重复两遍。",
    "    2. *红灯*：只报个位。",
    "  - **复联后的语气**：从上次的号码接起。",
    "  - 句尾读出校验码。",
    "  3. *现场*：向右挥手。",
    "    - **语气**：先说开场词。",
    "  - **输出格式**：",
    "    - **短信口吻**：添加尖括号。",
    "  - 用星号包住动作。",
    "  4. 加入 [[nd:sprite=故障]]。",
    "- **检修记录**：",
    "  1. *日常*：开机测试。",
    "  - **红灯**：清点库存。",
  ].join("\n");
  assert.equal(resolveStagePhoneVoiceHint({ style }),
    "先报编号。 断联前：橙灯：把数字重复两遍。 断联前：红灯：只报个位。 复联后的语气：从上次的号码接起。 句尾读出校验码。");
  const nested = [
    "- **口吻**：现场要放慢语速。",
    "  - **手机口吻**：",
    "    - **弱信号**：只发尾号。",
    "  - **恢复连接**：从头报数。",
    "- **设备限制**：断电后离线。",
  ].join("\n");
  assert.equal(resolveStagePhoneVoiceHint({ style: nested }), "弱信号：只发尾号。");
});

test("新识别的语言风格和编号子项不把现场表演带到手机，保留否定指令与嵌套口吻", () => {
  const voice = (style: string) => resolveStagePhoneVoiceHint({ style });
  assert.equal(voice("- **语言风格**：说每句台词前写一句星号动作。"), undefined);
  assert.equal(voice("- **手机口吻**：\n  1. *旁白动作*：加入转身动作。\n  2. *称谓*：叫店长。"), "称谓：叫店长。");
  const base = "- **口语边界**：称先生。\n- **手机口吻**：";
  assert.equal(voice(base + "发短信叫小名，不写动作。"), "发短信叫小名，不写动作。");
  assert.equal(voice(base + "不加星号和动作。\n  - **称呼规则**：叫小名。\n  - 用短句。"), "不加星号和动作。 叫小名。 用短句。");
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
