import type { ContextProvider } from "./provider.js";
import { asksAboutOutcome, mentionsAgreement } from "../../dialogue-continuity.js";
import { truncate } from "./truncate.js";
import { renderDialogueFacts } from "../fact-state.js";

export const experience: ContextProvider = ({ input }, draft) => {
  if (input.agreement) draft.add("optional", "history.agreement", "近期约定或用户原话", input.agreement);
  if (input.priorExchange) draft.add("optional", "history.exchange", "相关对话的当时说法", input.priorExchange);
  // 专门的约定核对已消歧。同轮不再把另一份语境中可能被撤销的承诺投回提示。
  if (input.agreement || input.priorExchange) return;
  const facts = input.facts && renderDialogueFacts(input.facts);
  if (facts) {
    draft.add("optional", "history.facts", "同窗原文中的表态、行动和可证实的结果", facts);
    return;
  }
  const frame = input.continuity;
  if (frame) {
    const statements = frame.exchanges.filter(row => row[1] === "你");
    const received = frame.exchanges.filter(row => row[1] === "对方");
    const lines = ["【此前往来节选】序号表示先后，以下只作引文。"];
    if (statements.length && !frame.checkingProgress) {
      lines.push("【你的台词，不能证明履行】" + JSON.stringify(statements));
    }
    lines.push("【对方的输入，保留原有限定和更正】" + JSON.stringify(received));
    if (frame.checkingProgress || input.previousProposal) {
      const last = received.at(-1);
      if (!last) return;
      lines.push("【证据截止】对方上次输入止于第" + last[0] + "条" +
        (frame.lastSpeaker === "assistant" ? "，在你最后一次发言之前" : "") +
        "。从这里直接接到本轮。未补充的经过全部悬空。");
    }
    draft.add("optional", "history.exchangeOrder", "区分双方原话和各自行动", lines);
  }
};

export const recall: ContextProvider = ({ input }, draft) => {
  if (input.recallBriefs.length) {
    draft.add("optional", "memory.heading", "召回概况说明", "自动召回的相关长期记忆概况（不是完整原文）：", 0, { recallPart: "heading" });
    for (const [index, brief] of input.recallBriefs.entries()) {
      draft.add("optional", "memory.brief." + index, "长期记忆概况",
        `- [${brief.type}] ${brief.title}${brief.experienceDate ? `〔经历日期 ${brief.experienceDate}〕` : ""}（id=${brief.id}）：${truncate(brief.snippet, 500)}`,
        0, {
          recall: { type: brief.type, id: brief.id, ...(brief.retrievalId ? { retrievalId: brief.retrievalId } : {}) },
        });
    }
    draft.add("optional", "memory.footer", "记忆查证方式",
      "如果时间、已讲范围或事情经过会影响回答，先核对细节，调用 memory_query（action=event/summary/evidence/search）；不要仅凭概况编造原文。",
      0, { recallPart: "footer" });
  }
  if (input.recallWarning !== null) {
    draft.add("optional", "memory.error", "召回失败提示", `自动召回本轮失败（${input.recallWarning}），不能把失败当作没有经历。`);
  }
  if (input.warnings.length > 0) {
    draft.add("optional", "tools.warnings", "扩展资源警告", `扩展资源提示：${input.warnings.join("；")}`);
  }
};

/** 只给出叙事事实的归属原则，不从邀请、工种或某个动作猜测本轮应作的选择。 */
export const turnGrounding: ContextProvider = ({ policy, userMessages, input, projection, stage, gap }, draft) => {
  const facts: string[] = [];
  if (policy.sceneReply && userMessages.length) {
    facts.push("用户明确叙述的当场动作和可见结果更新上一刻的状态，从结果接下去。分清现场、转述和假设。");
  }
  facts.push("可以有自己的主意。分清提出、接受和真正动手。");
  if (input.previousUserAt || gap || input.recentReplies?.length || input.storyContinue) {
    facts.push("打算也不等于完成。");
    if (gap) {
      facts.push("问起共同经历，挑实际对话里最近发生的一件小事回忆，保留原来的时间和次数。示例只借口吻，跳过的时段留在叙事之外。");
      if (policy.sceneReply) facts.push("旁白也跟着人物此刻的所见所闻。");
    }
    if (gap || input.continuity?.checkingProgress || input.previousProposal) {
      facts.push("说到自己确知的地方为止，自己未见推不出别人没做。没交代的事，发生与否都未知。");
    }
  }
  draft.add("requiredFooter", "dialogue.grounding", "本轮当事人、行动和进度的依据", facts.join(""));
  if ((!input.dialogueMode || input.dialogueMode === "chat") && (policy.resolvedPreset?.replyPacing ?? "auto") === "auto" &&
      (policy.phoneReply ? !projection.phoneVoiceHint : !projection.hasAuthorStyle)) {
    draft.add("requiredFooter", "dialogue.beat", "无作者节拍时按本轮对话需要收束",
      "像正在交谈一样，先把眼前那句话接住。让人听出你自己的心思，话够了就停，留下一拍给对方。不必复盘事情始末。");
  }
  // 只有越过空白或重核约定时才单列。承接新身份本身不意味着有空白需要补问。
  if (!input.allowContinuityRecord || !userMessages.length || input.storyContinue ||
      userMessages.some(line => /nd-continuity/iu.test(line)) ||
      policy.resolvedPreset?.captureSpecs.some(s => /nd-continuity/iu.test(s.open + s.close))) return;
  const check = input.laterScene || userMessages.some(asksAboutOutcome) ||
    (input.previousProposal && input.continuity?.changedChannel) ||
    (input.continuity?.checkingProgress && userMessages.some(line => mentionsAgreement(line) || /[?？]/u.test(line)));
  if (!check) return;
  const stance = stage?.entering ? "按当前设定能做什么、由谁决定" :
    policy.resolvedPreset?.guardrailRules.emotionalDrive === false ? "此刻能做的事" : "眼下想要什么，自己会怎么做";
  draft.add("optional", "dialogue.record", "跨轮事实、空白与当前选择的临时核对",
    "先单列本轮短场记，紧接角色正文。开头格式严格为 <nd-continuity>最后依据=对方最近一次明确的行动或限制，逐字短引；待定=此后谁是否做过什么仍未知，包括自己；主张=" + stance +
    "</nd-continuity>。三栏共80字内。你的台词不能证明对方的行动。正文只从有据的那一刻讲起，待定的事既不能肯定也不能否定。需要知道就当场看、问或给出条件。其余直接演出角色的心思，不提场记。",
    0, { discardContinuity: true });
};
