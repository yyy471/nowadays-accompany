import {
  buildSceneReplyFormatInstruction, buildReplyPacingInstruction, CONSISTENCY_GUARDRAIL_INTRO,
  renderDialoguePresetText, STORY_MODE_PROMPT_TEXT,
} from "../../../../domain/dialogue-preset.js";
import { hasPromptClock } from "../../../../domain/prompt-macros.js";
import { voiceEmotionEngineHint } from "../../segment-annotation-service.js";
import type { ContextProvider } from "./provider.js";
import { buildSceneOutputInstructions, stageProposalExample } from "./scene-output.js";

export const privateSession: ContextProvider = (_, draft) => {
  draft.add("sessionStable", "channel.private", "自主活动与角色互聊", [
    "[自主记录] 和收尾文字只留给自己，想开口才用分享工具。打算不等于做过，写下也不等于说过。",
    "角色卡内的舞台动作、现场描写与演出格式仅用于面对面现场。互聊和主动分享应采用角色自己的自然口语。",
  ]);
};

export const phoneSession: ContextProvider = ({ projection, policy, voice }, draft) => {
  const { activeGuardrailRules, directCharacterReply } = policy;
  const sessionLines: string[] = [];
  sessionLines.push(...activeGuardrailRules);
  sessionLines.push(
    "使用纯口语短消息回应。角色卡内的舞台动作、现场描写与演出格式仅用于面对面现场。手机正文不带动作、场景叙述、心理旁白、星号动作或演出标记。",
  );
  if (voice.phoneVoiceHint) {
    if (projection.clockPhone) draft.add("turnRequired", "card.phoneClock", "本轮的手机口吻", voice.phoneVoiceHint);
    else sessionLines.push(voice.phoneVoiceHint);
  } else if (directCharacterReply && voice.stageVoice) {
    sessionLines.push("沿用本人的说话习惯｜" + voice.stageVoice);
  }
  if (directCharacterReply) sessionLines.push("沿用人物的年代、亲疏和用词习惯。称谓不改变整句语体。只接短信里能知道的事，不遥写对方的表情、姿态或意图。");
  draft.add("sessionStable", "channel.phone", "短信表达与可见范围", sessionLines);
};

export const sceneSession: ContextProvider = ({ input, policy, card, projection, sceneExpression, defaultPacing, stage }, draft) => {
  const examples = projection.sceneExamples;
  const protect = card.kind === "staged" || examples?.requested || projection.clockScene;
  if (examples && !protect) {
    if (examples.full !== examples.first) draft.reductions.push({ blockId: "card.scene", pressure: "L3", variant: "first", full: examples.full, compact: examples.first });
    draft.reductions.push({ blockId: "card.scene", pressure: "L3", variant: "core", full: examples.first, compact: "" });
  }
  if (projection.sceneXml) draft.add(projection.clockScene ? "turnRequired" : "sessionStable",
    "card.scene", "当前卡片的现场文风和示例", projection.sceneXml, 0, {
      sourceKey: "card.scene:" + card.activeStageId,
      ...(examples && protect && { protectedExamples: examples.count }),
      ...(examples?.requested && { reusedSources: ["card.examples:" + card.activeStageId] }),
      reductionPolicy: examples && !protect ? "bounded" : "never",
    });
  const { resolvedPreset, groupChat, activeGuardrailRules, sceneFeatureActive } = policy;
  const { hasAuthorStyle } = projection;
  const sessionLines: string[] = [];
  const mode = input.dialogueMode ?? "chat";
  const pacing = resolvedPreset?.replyPacing ?? "auto";
  const naturalGroupTurn = groupChat && pacing === "auto" && !hasAuthorStyle;
  const directScene = policy.roleplay && policy.directCharacterReply && !sceneExpression?.speechOnly;
  if (mode === "story" && !sceneExpression?.speechOnly) {
    sessionLines.push(
      naturalGroupTurn ? "这是多人轮流说话的故事现场，保留本人的视角。" : STORY_MODE_PROMPT_TEXT,
      "故事中引号外的客观叙述按旁白处理；书名用书名号，旁白中的普通词语无需加引号。",
    );
  }
  // 保持人物的口吻和故事原有的篇幅。眼前可能只有动作，节奏提示不预设对方开了口。
  if (directScene && defaultPacing) {
    draft.add("sessionStable", "dialogue.beat", "面对面时的自然节奏",
      (mode === "story" ? buildReplyPacingInstruction(mode, pacing, hasAuthorStyle) : "长短随当下情境自然收束。") +
      "按人物一贯的说法和脾气接住这一刻。可以只说话，也可以只写现场。", 0,
      { sourceKey: "rule:pacing", ruleAudience: policy.kind, ruleStrength: "guidance" });
  } else if (naturalGroupTurn) {
    sessionLines.push("接话时只推进本人眼前的一步。小事一句话或一个动作就可以交给下一位。别人已经说清的理由不再逐项复述，需要详谈或玩家指定篇幅时再展开。");
  } else {
    sessionLines.push(buildReplyPacingInstruction(mode, pacing, hasAuthorStyle, sceneExpression?.speechOnly));
  }
  if (directScene && !hasAuthorStyle && pacing !== "concise" && (mode === "story" || !defaultPacing)) {
    sessionLines.push("旁白也有这个人的眼光。手边的东西怎么摆弄，周围的动静理不理，都看人物的脾性和处境。话里不必复述眼前的变化。");
  }
  if (directScene && pacing !== "concise" && (mode === "story" || sceneFeatureActive || resolvedPreset?.writing)) {
    sessionLines.push(mode === "story"
      ? "这地方有自己的作息。在场的人各有牵挂，彼此也会搭话、碍事或先走，不必都等玩家接话。写本人会留意的变化，没变的陈设和动作不必反复交代。配角开口时标明说话人，独处或清静时照旧。"
      : "日常往来可以在这一段里有来有回。除玩家扮演的人物外，在场配角可按各自的见闻和意愿当场接话、动手或不理会，写清谁在说。别借配角补造旧事、设定或场外结果。");
  }
  if (hasAuthorStyle && !examples && (!groupChat || card.activeStageId !== null)) {
    sessionLines.push("依作者原文把握用词、称谓、节奏和格式。条件与例外连着读，只采用此刻适用的写法。示例用于体会表达，已发生的事从结果接下去。");
  }
  const presetPov = resolvedPreset?.narrationPov ?? "auto";
  const effectivePov =
    presetPov === "auto"
      ? (projection.pov ?? "auto")
      : presetPov;
  sessionLines.push(
    buildSceneReplyFormatInstruction({
      ...(resolvedPreset?.writing && !hasAuthorStyle && { pooled: true }),
      ...(sceneExpression && { expression: sceneExpression }),
      ...(resolvedPreset === null
        ? { narrationPov: effectivePov }
        : {
            narrationPov: effectivePov,
            interiority: resolvedPreset.interiority,
            replyPacing: resolvedPreset.replyPacing,
          }),
      ...(input.dialogueMode === undefined ? {} : { dialogueMode: input.dialogueMode }),
    }),
  );
  const pooled = !!resolvedPreset?.writing && !policy.adminSeat;
  if ((examples || sceneExpression?.speechOnly || pooled || (stage && policy.directCharacterReply)) && activeGuardrailRules.length) {
    // 写法已有明确来源。逐项保留用户启用的边界，避免重新指定卡内文风。
    const rules = resolvedPreset?.guardrailRules;
    if (sceneFeatureActive && (rules?.spatialContinuity ?? true)) sessionLines.push(sceneExpression?.speechOnly
      ? "说话时记得在场的位置与持物，别把没做过的事说成已经做完。" : "接续在场位置、接触和持物，写清移动与交接。");
    if (rules?.antiOmniscience ?? true) draft.add("sessionStable", "channel.authorCausality", "当前写法下的事实边界",
      pooled ? "即兴只写眼前。旧事、路线、物件来历和" + (mode === "story" ? "旁人说过的话" : "转述的原话") + "要有依据。没听清就留着，提议、答应、做到是三件事。" :
        "即兴限于当下，旧事以本人见闻和确证为准。承诺不等于履行，若有跳时则留白。",
      0, { sourceKey: "rule:causality", ruleAudience: policy.kind, ruleStrength: "boundary" });
    // 分阶段角色已有当轮文风、人物取舍与重复话题提示，不重复指定应该如何表演。
    const staged = pooled && stage && policy.directCharacterReply && !sceneExpression?.speechOnly;
    if (rules?.antiRepetition ?? true) {
      if (staged) sessionLines.push("别照搬上一轮的措辞和动作。");
      else sessionLines.push(sceneExpression?.speechOnly ? "接着对方的新话说，别重复上一回的句尾。" : pooled
        ? "延续已有姿态，变化时再写动作。熟悉的外貌不必重新介绍，写清这回跟平时有什么不同。"
        : "延续已有姿态，变化时再写动作。");
    }
    if (!staged && sceneFeatureActive && (rules?.emotionalDrive ?? true)) sessionLines.push("让眼前得失落在人物的言行里。");
    if (sceneFeatureActive && (rules?.attireAndStageBoundary ?? true)) sessionLines.push("遵守当前身份权限和实际穿着。");
  } else if (activeGuardrailRules.length > 0) {
    if (sceneFeatureActive) sessionLines.push(CONSISTENCY_GUARDRAIL_INTRO);
    sessionLines.push(...activeGuardrailRules);
  }
  draft.add("sessionStable", "channel.scene", "现场视角、节奏和表达规则", sessionLines);
};

export const sceneSchema: ContextProvider = ({ input, policy, macroContext }, draft) => {
  const { resolvedPreset, guardrailsEnabled, adminSeat, writableSceneOutput } = policy;
  const sessionLines: string[] = [];
  const timed = [...(resolvedPreset?.customSceneItems ?? []), ...(resolvedPreset?.tagCaptureItems ?? [])]
    .some(item => hasPromptClock(item.text));
  if (guardrailsEnabled && adminSeat) {
    sessionLines.push(
      "当真实工具调用结果、文件内容或系统管理规则与剧情、场景规则冲突时，始终以真实结果与系统规则为准。",
    );
  }
  if (writableSceneOutput) {
    if (
      resolvedPreset === null ||
      resolvedPreset.enabledBuiltinGroups.has("present_and_spatial")
    ) {
      const subtextInstruction =
        (resolvedPreset?.interiority ?? "subtext_only") === "allow_inline"
          ? "角色未说出口的潜台词可记入场景账本 present[].subtext。"
          : "角色未说出口的真实想法只记入场景账本 present[].subtext。";
      sessionLines.push(
        subtextInstruction,
        "主角色着装变化写入 roleAttire（完整穿着用 intact，局部穿脱用 modified，衣柜外临时装用 custom，全无衣物用 nude；modified 和 custom 的 effectiveClothing 只写此刻在身的最终状态，遮挡写 occlusionNote，持续发型和体表写 hairAndBodyDelta）。",
      );
    }
    const format = buildSceneOutputInstructions(resolvedPreset, input.roleContext.displayName, macroContext, policy.groupChat);
    sessionLines.push(format.full);
    if (!timed) draft.reductions.push({ ...format, blockId: "scene.schema", pressure: "L2", variant: "compact", priority: 1 });
  }
  if (resolvedPreset !== null && resolvedPreset.tagCaptureItems.length > 0) {
    for (const item of resolvedPreset.tagCaptureItems) {
      sessionLines.push(
        `【状态标签 · ${item.title}】请将内容用 ${item.captureTags.open}...${item.captureTags.close} 包住输出（系统会自动抓取并隐藏展示）：${renderDialoguePresetText(
          item.text,
          input.roleContext.displayName,
          macroContext,
        )}`,
      );
    }
  }
  draft.add(timed ? "turnRequired" : "sessionStable", "scene.schema", "已启用的账本字段与输出格式", sessionLines,
    0, { reductionPolicy: timed ? "never" : "bounded" });
};

export const stageInstructions: ContextProvider = ({ stage, policy }, draft) => {
  draft.add("sessionStable", "stage.proposal", "允许提名当前阶段的可达转换",
    policy.lightweight
      ? `新事实符合可达条件且未被排除时，可在末行提名 ${stageProposalExample()}。`
      : stage?.review?.instructions ?? "");
};

export const performance: ContextProvider = ({ policy }, draft) => {
  const { hasOutfitTag, hasSpriteOrVoiceTag, inlinePerf } = policy;
  const sessionLines: string[] = [];
  if (policy.hasPlaceTag) draft.add("turnRequired", "performance.place", "抵达地点的轻量标记",
    "实际抵达或初始地点已知时，在该句前标 [[nd:place=标准地点名;area=细部;category=cafe]]。area 可省，category 取 indoor/street/outdoor/cafe/neutral。仅提及或在途不换场。");
  if (policy.lightweight) {
    if (hasOutfitTag) sessionLines.push("真正换装时在句前标 [[nd:outfit=套装ID或唯一名称]]。");
    if (inlinePerf?.sprites.length) sessionLines.push("表情变化时在句前标 [[nd:sprite=差分名称或id]]，重名用 id。");
    if (inlinePerf?.voiceEmotion) sessionLines.push("语气变化时在台词前标 [[nd:voice=情绪]]，" +
      (inlinePerf.ttsEngine === "indextts" ? "用 2～6 字中文情绪词。" : "用 4～16 字中文语气短语。") +
      (inlinePerf.sprites.length ? "与差分同用时以分号合并。" : ""));
    draft.add("sessionStable", "performance.tags", "当前可用的演出标记", sessionLines);
    return;
  }
  if (hasOutfitTag || hasSpriteOrVoiceTag) {
    sessionLines.push(
      "本轮可在句段正文前输出演出标记；系统会在展示、保存和后续输入前剥离，用户看不到标记，也不要解释标记本身。",
    );
  }
  if (hasOutfitTag) {
    sessionLines.push(
      "换上衣柜套装时，在对应正文前使用 [[nd:outfit=服饰ID或唯一名称]]，可以同标记附加 sprite。",
    );
  }
  if (inlinePerf !== null && (inlinePerf.sprites.length > 0 || inlinePerf.voiceEmotion)) {
    if (inlinePerf.sprites.length > 0) {
      sessionLines.push(
        "差分标记只写在对应句段正文之前：[[nd:sprite=差分名称或id]]（当前服饰内唯一名称可直接写名称，重名时请用 id）。表情延续到下一个标记；不需要切换的句段不要重复标注，没有合适差分或不确定时不要输出 sprite。",
      );
    }
    if (inlinePerf.voiceEmotion) {
      const voiceSample =
        inlinePerf.ttsEngine === "indextts" ? "[[nd:voice=温柔]]" : "[[nd:voice=轻快含笑打趣]]";
      sessionLines.push(
        `本轮已开启角色语音：需要表现语气变化时在对应台词前用 voice=情绪指示 标注（如 ${voiceSample}，值内勿使用分号「;」）；普通延续的台词和旁白可以直接写。`,
        `- 语音情绪指令${voiceEmotionEngineHint(inlinePerf.ttsEngine)}`,
      );
    }
    if (inlinePerf.sprites.length > 0 && inlinePerf.voiceEmotion) {
      sessionLines.push(
        "同一句同时需要差分和语音时合并为一个标记：[[nd:sprite=差分;voice=情绪]]。",
      );
    }
  }
  draft.add("sessionStable", "performance.tags", "当前可用的演出标记", sessionLines);
};

export const directSession: ContextProvider = ({ input, policy }, draft) => {
  const { phoneReply } = policy;
  // 现场若已有适配作者写法的事实边界，沿用这一份，不在预算器里再二选一。
  if (policy.roleplay && policy.antiOmniscience && !draft.blocks.some(block => block.sourceKey === "rule:causality")) {
    draft.add("sessionStable", "dialogue.causality", "发言、行动和时间省略的界限", [
      "即兴范围限于此刻。过去按原文，只有明确演出的行动才算做过。你说出口的要求、承诺、打算，无论多笃定，都只是当时说的话。",
      phoneReply || !policy.sceneFeatureActive ? "遇到跳时，两个画面之间留白。即使顺理成章，也不补拍，不说期间什么也没做。承接上一幕确证的落点，用现在时接着做。可以省略无法确认的细节，别让角色像在查记录。"
        : "隔了一段再见，旧站位不作数。接得上自己上次亲手做的事和仍在意的事，空白时段不补拍，也不认定一切照旧。眼前的变化从此刻的见闻写起。",
    ], 0, { sourceKey: "rule:causality", ruleAudience: policy.kind, ruleStrength: "boundary" });
  }
  const hasTools = input.tools.length > 0;
  const directRules = [
    (policy.roleplay && policy.sceneReply ? "眼前信息已足就接着演。" : "眼前信息已足就直接接话；") +
      "旧约、别称、冲突说法或陌生细节先取证再开口，仍有歧义就问清。",
    ...(hasTools
      ? [
          "本次说定的事到时照约做；对象或时机有疑先问，旧经历不能代替本次约定。只有真实成功的回执才能支持写已做完，失败、未知或只查到资料时照实回应。",
          phoneReply
            ? "查到资料后仍用自己的短信口吻接话，接上已发的话。自然带出事实，省去工具口吻、清单和内部字段。"
            : "查完回到眼前的人和情绪，接上已说的台词，沿用角色的口吻、视角和表达方式。自然带出事实，省去工具口吻、清单和内部字段。",
        ]
      : ["本次说定的事到时照约做；对象或时机有疑先问，旧经历不能代替本次约定。未实际做完的事不要写成已完成。"]),
  ].join("\n");
  draft.add("sessionStable", "channel.direct", hasTools ? "查证和查阅后的对话衔接" : "日常对话衔接", directRules, 0,
    { sourceKey: "rule:lookup", ruleAudience: policy.kind, ruleStrength: "boundary" });
  draft.reductions.push({ blockId: "channel.direct", pressure: "L3", variant: "compact", full: directRules,
    compact: "旧事有疑先核对，仍有歧义就问。按本次约定行事，只有真实成功回执才算办成。用角色口吻接话。" });
};

export const presetItems: ContextProvider = ({ input, policy, macroContext }, draft) => {
  const { promptPresetItems } = policy;
  const sessionLines: string[] = [];
  const dynamicPresetLines: string[] = [];
  for (const item of promptPresetItems) {
    const isDynamic = hasPromptClock(item.text);
    (isDynamic ? dynamicPresetLines : sessionLines).push(
      `【对话预设 · ${item.title}】\n${renderDialoguePresetText(
        item.text,
        input.roleContext.displayName,
        macroContext,
      )}`,
    );
  }
  draft.add("sessionStable", "preset.static", "按渠道启用的预设", sessionLines);
  draft.add("turnRequired", "preset.dynamic", "含时间宏的预设", dynamicPresetLines);
};
