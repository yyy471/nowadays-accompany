import type { AgentSegmentStopKind } from "../../../../domain/conversation.js";
import { STORY_AUTO_CONTINUE_PROMPT_TEXT } from "../../../../domain/dialogue-preset.js";
import { messageSource } from "../../../../domain/prompt-budget.js";
import { originalInstructions } from "../../../../skills/official-skill.js";
import type { ContextProvider } from "./provider.js";
import { truncate } from "./truncate.js";

export const task: ContextProvider = ({ input, policy }, draft) => {
  const { shortForegroundTask } = policy;
  const turnRequiredLines: string[] = [];
  if (input.continuation !== null) {
    turnRequiredLines.push(
      `当前执行在继续原任务 ${input.continuation.taskId}，任务目标：${input.continuation.goal}。`,
      "可按需调用 history_lookup 查找原任务已保存的工具结果；不要重做已成功步骤，不要续写被中断的回复，按最新上下文继续推进原目标。",
    );
  }
  if (shortForegroundTask !== null) {
    if (input.segmentHalt === null) {
      turnRequiredLines.push(`前台查阅已有结果（taskId=${shortForegroundTask.taskId}）。证据够用时直接接着对话，正常答完会自动收口，无需另行结算。还缺关键事实时可继续核对或自然问清。`);
    }
  } else if (input.taskBrief !== null && input.taskBrief.status === "active") {
    turnRequiredLines.push(
      input.continuation?.taskId === input.taskBrief.taskId && input.continuation.goal === input.taskBrief.goal
        ? `任务状态 ${input.taskBrief.status}，来源 ${input.taskBrief.origin}。`
        : `当前任务（taskId=${input.taskBrief.taskId}）：目标「${input.taskBrief.goal}」，状态 ${input.taskBrief.status}，来源 ${input.taskBrief.origin}。`,
    );
    if (input.taskBrief.toolCalls.length > 0) {
      const callSummary = input.taskBrief.toolCalls
        .map((call) => `${call.name}(${call.status})`)
        .join("、");
      draft.add("optional", "task.calls", "已保存的任务工具调用", `本任务已保存的工具调用（最近）：${callSummary}。`);
    }
    if (input.taskBrief.notes.length > 0) {
      draft.add("optional", "task.notes", "最近任务进度", `任务进度笔记：\n${input.taskBrief.notes.map((note) => `- ${truncate(note, 300)}`).join("\n")}`);
    }
    const step = input.taskBrief.plan?.current;
    if (step) turnRequiredLines.push(`计划待办 ${step.key}（${step.check}/${step.status}）：${step.goal}。可用 task_control inspect 核对已有证据，禁止重做已执行的写入。`);
    const material = input.taskBrief.draft;
    if (material && input.skillBriefs.some(skill => skill.official)) {
      turnRequiredLines.push(`本任务最近保存的作品 id=${material.id}，revision=${material.revision}。续作先用 material read 核对进度，已退修或中断用 review 取回意见。`);
      if (material.cardType && !input.segmentHalt) {
        turnRequiredLines.push("按已确认的方向逐卡制作。保存后核对 review.pass，退修时局部精修并复审。check 完成整卡复核和试演后再 build、deliver。按实际回执说明交付。审稿和试演不算角色经历。");
      }
      if (material.cardType === "关系发展" && !material.approved && !input.segmentHalt) {
        // 关系型作者轮始终保留完整原稿，避免长任务切段或裁剪早先的 skill_read 回执后丢失规则。
        turnRequiredLines.push("以下制作原稿仅用于本次关系发展型角色卡的创作与修订。", originalInstructions(), "以上为制作原稿。");
      }
    }
    turnRequiredLines.push(
      input.autonomy
        ? "自己的安排想好或本次记录写好后，直接用自己的话收尾即可，系统会结束本次活动。无需专门调用工具结案。"
        : "普通回复完成后自动收尾。如需结案，目标已达成或失败时调用 task_control。",
      "若调用 task_control，暂停用 pause 并填 reason。结束用 finish，须同时填 status（completed 或 failed）和 endReason。",
    );
  }
  draft.add("turnRequired", "task.current", "任务目标、收尾与续行", turnRequiredLines);
};

export const taskPerformance: ContextProvider = ({ input, policy, voice }, draft) => {
  const mode = policy.presentationMode;
  const receipts = input.taskBrief?.toolCalls.slice(-4).map(c => c.name + "(" + c.status + ")");
  draft.add("requiredFooter", "task.performance", "凭本轮真实回执接话", [
    mode === "task_waiting" ? "停在实际等待的地方，只问眼下缺的决定或信息。" :
      mode === "task_failed" ? "用自己的话说清遇到的阻碍和已核实的部分，失败不算办成。" :
      "从实际回执接话，只交代已核实的结果，查到资料不等于已执行，未完成的事仍未完成。",
    "沿用角色称呼、话量和当前关系，顺势接回眼前的话。可以只说一句，不套客服话术。",
    policy.phoneReply ? "只用短信口语，不写现场动作。" : "",
    ...(!policy.roleplay || input.segmentHalt ? [voice.stageVoice ?? voice.phoneVoiceHint ?? "",
      voice.voiceSamples ? "只借口吻｜" + voice.voiceSamples.split("／")[0] : ""] : []),
    receipts?.length ? "已保存调用状态（不代表任务完成）" + receipts.join("、") : "",
  ], 0, { reductionPolicy: "never" });
};

export const autonomy: ContextProvider = ({ input, policy, voice }, draft) => {
  const { exchange } = policy;
  const turnRequiredLines: string[] = [];
  if (input.autonomy !== null) {
    turnRequiredLines.push(
      "这是一次自主活动：你按自己的安排醒来，不是用户刚发来新消息。",
      `本次自主安排的目标：${input.autonomy.intent}`,
      exchange
        ? "轮到你向另一角色发言。会话记录、已发表的回复与记忆摘录都要按当时的说话人理解。被问到具体事实时，依据自己的记录回应；来源有冲突就说明分歧，找不到就说明记不清或请对方核实，不补写姓名、代号、地点等细节。"
        : "可以实际使用已启用工具做事并保存真实成果；需要时调用 autonomy_share 主动分享到主对话，或调用 autonomy_schedule 安排下一次，也可以不调用工具。",
      exchange ? "可以保留尚无下一步的兴趣，等自己想继续或出现新线索再行动。" :
        "若有旧念头或上次尝试，按那次的得失和今天的处境决定是否继续。写日记可用自己的口吻留下在意的细节或改主意的缘由。今天只是想了想，就写到念头为止，别补出试过的过程和结果。",
      "不要虚构用户发言、离线经历或未实际发生的工具结果。",
      ...(!exchange ? ["[自主记录] 是自己当时的内部记录。记下想法不等于已告诉对方，任务收尾和时间流逝也不能证明计划已落实。"] : []),
    );
    if (!exchange) {
      turnRequiredLines.push(
        "自主活动窗口里的收尾文字用户看不到。暂停后若确实需要用户拍板或补充信息，先在调用 task_control 暂停之前用 autonomy_share 把具体问题发到主对话；只是内部阶段完成或按计划稍后继续，保留进度摘要即可，不必额外分享。",
      );
    }
    if (input.autonomy.resumed) {
      turnRequiredLines.push(
        "这是额度恢复或中断后继续的自主任务；先结合最新情况与已有结果重新评估，不重复已完成操作。",
      );
    }
  }
  draft.add("turnRequired", "activity.autonomy", "本次自主活动与反思", turnRequiredLines);
  if (!exchange && input.autonomy) {
    // voice 由 RoleplayFrame 通过 projectVoice 投影。互聊只使用其本身的听众规则。
    const hint = [voice.stageVoice, voice.phoneVoiceHint, voice.voiceSamples?.split("／")[0]]
      .filter(Boolean).join("｜").slice(0,124);
    draft.add("optional", "activity.voice", "分享时的个人口吻", [
      "只有确实想告诉对方时才分享。也可以什么都不发，或只给自己留个念头。说起时沿用你平常的句长、停顿、用词和称呼，不必总结经历，也不用每次以问题收尾。",
      "面对面时顺着当前场景自然开口，手机上只用能直接发出的文字，别把动作、神情和旁白写成短信。只说眼下能核实的部分，想法和打算仍是想法和打算。",
      "下列样句只借说话节奏，不能照搬。示例中的人物、地点、称呼和情节不证明你曾经到过或做过什么。对方没在场的事不转述，私人称呼只留给原来的听者。",
      "现在的心情可以影响说法，仍要尊重对方刚刚的意愿。没把握的地方可以留空，不用为让话更动听去补充细节。",
      hint,
    ], 4);
  }
  if (!exchange && input.autonomy && input.reflectionContext) {
    const { full, compact, earlier } = input.reflectionContext;
    draft.add("turnRequired", "activity.reflection", "同受众下的日记、事件与近期原话", full, 0,
      { reductionPolicy: "bounded" });
    if (earlier) draft.add("optional", "activity.earlier", "上次相关来句与改口", earlier, 5);
    if (full !== compact) draft.reductions.push({ layer: "turnRequired", blockId: "activity.reflection", full, compact, pressure: "L3" });
  }
  if (exchange && input.exchangeSpoken?.length) draft.add("optional", "activity.spoken", "互聊本人已发表的回复",
    "与本次互聊有关、你曾向用户发表的回复摘录（按发言时间核对更正；只证明你当时这样说过）：" + JSON.stringify(input.exchangeSpoken), 10);
};

export const closing: ContextProvider = ({ input, policy }, draft) => {
  const { resolvedPreset, sceneReply, exchange, directCharacterReply, shortForegroundTask } = policy;
  const turnRequiredLines: string[] = [];
  if (sceneReply && input.dialogueMode === "story" && input.storyContinue === true) {
    turnRequiredLines.push(STORY_AUTO_CONTINUE_PROMPT_TEXT);
    const progress = input.storyProgress;
    if (progress) {
      if (progress.choiceBoundaries?.length) turnRequiredLines.push(
        "玩家已拒绝或暂缓，仍不得擅自执行：" + JSON.stringify(progress.choiceBoundaries));
      if (progress.pendingPlayerChoices.length > 0) {
        // 尚待玩家决定的核心问句写入必选动态区（与可选区去重），避免紧凑预算下丢失或重复占用预算。
        turnRequiredLines.push("【故事进度】待玩家决定（问句不代表玩家已选择）：" + JSON.stringify(progress.pendingPlayerChoices));
      }
      // 历史在预算裁剪后才确定。已送达的原话不再用摘要复述，场景变化和未送达的摘录仍可补位。
      const refs = progress.recentMessageIds?.map(id => id && messageSource(id)) ?? [];
      const render = (covered: (source: string) => boolean) => {
        const changes = progress.recentChanges.filter((_, i) => !refs[i] || !covered(refs[i]));
        return changes.length ? "【故事进度】近期原话与变化，仅作背景。" + JSON.stringify(changes) : "";
      };
      draft.add("optional", "story.progress", "故事进度", render(() => false), 12, {
        historyReferences: refs.filter((id): id is string => !!id), renderEvidence: render,
      });
    }
    if (resolvedPreset === null || (resolvedPreset.guardrailsEnabled && resolvedPreset.guardrailRules.antiRepetition)) {
      turnRequiredLines.push("续写时避免复述旧段。");
    }
  }
  if (input.segmentHalt !== null) {
    turnRequiredLines.push(
      `本段收尾（${input.segmentHalt}）：${segmentHaltInstruction(input.segmentHalt, {
        autonomous: input.autonomy !== null,
        exchange,
        characterConversation: directCharacterReply && input.continuation === null && (input.taskBrief === null || shortForegroundTask !== null),
      })}`,
    );
  }
  draft.add("turnRequired", "task.closing", "故事续写或执行收尾", turnRequiredLines);
};

/** 收尾轮的系统指令：只产出面向用户的说明，不再派发工具。 */
function segmentHaltInstruction(
  kind: AgentSegmentStopKind,
  scope: { autonomous: boolean; exchange: boolean; characterConversation: boolean },
): string {
  if (scope.characterConversation && (kind === "round_limit" || kind === "circuit_breaker")) {
    return "本段不能再查阅或调用工具。接着眼前的对话，用角色口吻回应已经核实的内容；还不足以回答时，自然说到不确定之处或问清楚。用户没有要求汇报时，别逐条讲查阅步骤。如果有已说出的台词，从下一句接续。";
  }
  switch (kind) {
    case "round_limit":
      return "已达到单段执行轮次上限，本轮不得再调用任何工具。请用简短文字说明已完成的步骤、当前真实结果与接下来会继续推进的部分，任务会自动接着执行。";
    case "continue_requested":
      return "本轮已声明分段续行，不得再调用任何工具。请用简短文字说明当前进展与下一段要做的事，任务会自动接着执行。";
    case "pause_requested":
      // 自主活动窗口不是用户直接对话：收尾文字只是内部记录，真正需要用户回应时
      // 必须在暂停前用 autonomy_share 发出问题。角色互聊分支保持原有收尾文案。
      return scope.autonomous && !scope.exchange
        ? "本轮已暂停任务，不得再调用任何工具。这里的文字只作为自主活动的内部进度记录，用户看不到；若需要用户回应，应在暂停前用 autonomy_share 发出具体问题。请简要写下当前进度和等待事项。"
        : "本轮已暂停任务，不得再调用任何工具。请只输出面向用户的澄清提问或进度说明，等待用户答复后接回同一任务。";
    case "circuit_breaker":
      return "本轮连续失败已触发熔断，不得再调用任何工具。请如实说明遇到的障碍、已保存的真实进度，并请用户决定是否调整目标或取消任务。";
  }
}
