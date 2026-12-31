import { renderDialoguePresetText, type ResolvedDialoguePreset } from "../../../../domain/dialogue-preset.js";

/** 完整示范与极简尾注共用同一封装。姓名等文本中的协议前缀只能作为 JSON 数据。 */
export function sceneBlock(patch: Record<string, unknown> = {}): string {
  const body = JSON.stringify(patch).replace(/\[\[(?=\/?nd:)/gu, "\\u005b\\u005b");
  return "[[nd:scene]]" + body + "[[/nd:scene]]";
}

export function stageProposalExample() {
  return sceneBlock({ stageProposal: { to: "目标stageId", evidence: "本轮已发生的明确事实" } });
}

/** 根据已启用的可写场景分组与自定义字段动态生成 `[[nd:scene]]` 输出指令。 */
export function buildSceneOutputInstructions(
  resolved: ResolvedDialoguePreset | null,
  roleName: string,
  macroValues?: { localDate?: string; weekday?: string },
  groupChat = false,
): { full: string; compact: string } {
  const allowBuiltin = (key: "time_and_scene" | "present_and_spatial" | "character_profiles" | "goals" | "relationship_and_tone" | "notes"): boolean =>
    resolved === null || resolved.enabledBuiltinGroups.has(key);

  const verifyGoals = allowBuiltin("goals") && (resolved === null || (resolved.guardrailsEnabled && resolved.guardrailRules.antiOmniscience));
  const sample: Record<string, unknown> = {};
  if (allowBuiltin("time_and_scene")) {
    sample.timeAndScene = { storyTime: "傍晚", location: "书房", fixedAppearance: "靠窗有一张桌子" };
  }
  if (allowBuiltin("present_and_spatial")) {
    sample.roleAttire = { state: "modified", effectiveClothing: "仍穿白衬衫", hairAndBodyDelta: "已扎高马尾" };
    sample.upsertPresent = [
      { name: roleName, kind: "role", position: "窗边", holding: "信封", mood: "迟疑", subtext: "想问清寄信缘由" },
      { name: "用户", kind: "protagonist" },
    ];
    sample.spatialRelations = "隔着书桌";
  }
  if (allowBuiltin("character_profiles")) {
    sample.characterProfiles = [
      { name: "配角名", status: "offscreen", offscreenLocation: "走廊" },
    ];
  }
  if (allowBuiltin("goals")) {
    sample.upsertGoals = [{ title: "阅读来信", status: "active", progress: "刚拆开信封",
      ...(verifyGoals ? { step: "started", basis: "拆开信封" } : {}) }];
  }
  if (allowBuiltin("relationship_and_tone")) {
    sample.relationshipAndTone = { tone: "迟疑" };
    if (!groupChat) sample.agreement = { source: "U1", quote: "以后借东西先问我。", reply: "好。" };
  }
  if (allowBuiltin("notes")) {
    sample.appendNotes = ["桌上还有一封未拆的信"];
  }
  const customItems = resolved?.customSceneItems ?? [];
  if (customItems.length > 0) {
    const customSample: Record<string, unknown> = {};
    for (const item of customItems) {
      if (item.customSchema.valueKind === "text") {
        customSample[item.customSchema.key] = "当前值";
      } else if (item.customSchema.valueKind === "list") {
        customSample[item.customSchema.key] = ["条目1"];
      } else {
        customSample[item.customSchema.key] = { 属性: "数值" };
      }
    }
    sample.custom = customSample;
  }

  const lines: string[] = [
    "正文完全结束后，在最后一行按下方示例的标签包住一个 JSON 对象。不要在正文提及该块。空状态首次填入已知信息，后续只输出变化字段，确认无变化才输出空对象 {}。未知字段省略，禁止编造事实或写入 userLocked。",
    `严格按下例的 JSON 类型输出，示例内容不要照抄：${sceneBlock(sample)}`,
  ];

  const rules: string[] = [];
  // 同一地点的固定陈设和会消退的环境变化分开记。紧凑窗口也要能表达后者。
  const timeAndScene = "timeAndScene 对象内 location 记所在地点，storyTime 记已到的剧情时刻，排除约定和预计用时。fixedAppearance 记固定陈设，weather 记天气，lightingAndEnv 记轮末仍在的光线和周围动静，消失时清空";
  // 群里每一席只提交本人这一步。交给同伴不代表对方已接住，更不能替另一席改站位。
  const memberState = "正文里自己有走位、拿放或交接时，在 upsertPresent 写本人最后的 position 和 holding，空手用空串。其他成员由各自更新，玩家只记已经明示的动作。";
  const perspective = groupChat ? "subtext 只写自己的想法" :
    "玩家的 action、mood、holding 只摘本轮玩家写明的动作、神态和持物。递出不代表对方接住。subtext 只写角色自己的想法，包括对玩家用意的猜测";
  if (allowBuiltin("time_and_scene")) {
    rules.push(timeAndScene);
  }
  if (allowBuiltin("present_and_spatial")) {
    rules.push(
      "upsertPresent 必须是对象数组（每项带 name，kind 只用 role、protagonist 或 npc；只修改或新增提及的人并保留其余人，离场用 removePresentNames 移除）",
      "用 upsertPresent 按姓名更新。appearanceDelta 写轮末仍有效的发型及穿着变化，action 写拨发、系扣等这一刻的动作。愿望、假设、遮挡不改变造型。脱下衣物后，如有明确去向，将其写入 holding 或 spatialRelations",
      "action 默认仅本轮有效，持续动作同时写 actionOngoing:true，结束时 action 写空串。" +
        (groupChat ? memberState + "接触写 spatialRelations。" : "站位写 position，接触写 spatialRelations，holding 按各人最后的持物更新，空手写空串。") +
        perspective,
      '主角色的持续造型使用 roleAttire。其他人物未变时省略 appearanceDelta；发生变化时写齐仍有效的差异，全部恢复默认才写空字符串 ""',
    );
  }
  if (allowBuiltin("character_profiles")) {
    rules.push("characterProfiles 必须是对象数组（按 name 增量更新，status 只用 present 或 offscreen）");
  }
  if (allowBuiltin("goals")) {
    rules.push(
      "upsertGoals 必须是对象数组（每项带 title，status 只用 active 或 completed；仅增量更新或新增目标并保留其余目标，移除用 removeGoalTitles）。保留角色自己仍在意的打算。progress 区分谁想做、条件、实际进展。沿用原题名更新，取消则移除，时间过去不算完成",
    );
    if (verifyGoals) rules.push("有进展时附 step 和 basis。step 用 intent 打算、proposal 提议、accepted 明确应允、started 已动手、done 做完、confirmed 结果核实、declined 拒绝或 changed 改口。basis 逐字摘本轮支持这一步的当事人原话或当场动作，保留否定与条件，2 至 96 字。谁开口只算谁的意思，建议和征询只到 proposal。没有依据的旧事不更新，不靠复述补出经过");
  }
  if (allowBuiltin("relationship_and_tone")) {
    rules.push(groupChat ? "relationshipAndTone 对象内 tone 记气氛，relationshipDynamics 记相处条件。单方提议不算约定" :
      "relationshipAndTone.tone 只记气氛。双方说定才另交顶层 agreement，source 为本批最后一条用户消息编号（从 U1 起），quote 和 reply 逐字摘完整用户提议和本人应允台词，不含外层引号。单方边界、拒绝、改口不算约定，不写入便签或目标");
  }
  if (allowBuiltin("notes")) {
    rules.push("appendNotes / removeNotes 为字符串数组（只增量追加或移除笔记，不要全量重写）");
  }
  // 小窗口仍须遵守自定义字段原文、启用分组和增量写入约束。删去示例取值，改为字段类型速查。
  const compact = [`正文后另起一行 ${sceneBlock()}，仅填已知增量，未知省略，确认无变化才用 {}，禁止改 userLocked。`];
  if (allowBuiltin("time_and_scene")) compact.push(timeAndScene);
  if (allowBuiltin("present_and_spatial")) compact.push("upsertPresent 对象数组按 name、kind(role/protagonist/npc)更新，position 站位，holding 持物，action 瞬时动作，持续加 actionOngoing:true，离场用 removePresentNames，spatialRelations 为文本");
  if (groupChat && allowBuiltin("present_and_spatial")) compact.push(memberState);
  if (!groupChat && allowBuiltin("present_and_spatial")) compact.push(perspective);
  if (allowBuiltin("character_profiles")) compact.push("characterProfiles 对象数组含 name、status(present/offscreen)");
  if (allowBuiltin("goals")) compact.push("upsertGoals 对象数组含 title、status(active/completed)、progress，移除用 removeGoalTitles");
  if (verifyGoals) compact.push("进展附 step(intent/proposal/accepted/started/done/confirmed/declined/changed) 和 basis（本轮原话或当场动作短引）。未决旧事无新依据不更新");
  if (allowBuiltin("relationship_and_tone")) compact.push(groupChat ? "relationshipAndTone 对象内 tone 记气氛，relationshipDynamics 记相处条件" :
    "relationshipAndTone.tone 仅气氛，正式约定另交 agreement{source:本批末条用户编号U1起,quote:完整提议原话,reply:本人应允原话}，拒绝或反转不交");
  if (allowBuiltin("notes")) compact.push("appendNotes/removeNotes 字符串数组");
  if (customItems.length > 0) {
    const fieldSpecs = customItems
      .map((item) => {
        const schema = item.customSchema;
        const kindLabel =
          schema.valueKind === "text"
            ? "字符串(text)"
            : schema.valueKind === "list"
              ? "字符串数组(list)"
              : "键值对对象(kv)";
        const desc = schema.description ? `：${schema.description}` : "";
        return `${schema.key}（${item.title}，${kindLabel}${desc}）— ${renderDialoguePresetText(item.text, roleName, macroValues)}`;
      })
      .join("；");
    const customRule = `custom 为扩展场景对象，仅允许写入已启用字段：${fieldSpecs}；需删除某字段整项时用 removeCustomKeys 字符串数组`;
    rules.push(customRule);
    compact.push(customRule);
  }
  rules.push("禁止用字符串、字符串列表或 null 代替对象或对象数组结构。");
  lines.push(rules.join("；"));
  return { full: lines.join("\n"), compact: compact.join("；") };
}
