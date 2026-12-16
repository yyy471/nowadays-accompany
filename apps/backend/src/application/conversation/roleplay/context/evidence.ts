import type { ContextProvider } from "./provider.js";
import { truncate } from "./truncate.js";

export const experience: ContextProvider = ({ input }, draft) => {
  if (input.agreement) draft.add("optional", "history.agreement", "近期约定或用户原话", input.agreement);
  if (input.priorExchange) draft.add("optional", "history.exchange", "相关对话的当时说法", input.priorExchange);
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
export const turnGrounding: ContextProvider = ({ policy, userMessages, input }, draft) => {
  const facts: string[] = [];
  if (policy.sceneReply && userMessages.length) {
    facts.push("用户明确叙述的当场动作和可见结果更新上一刻的状态，从结果接下去。分清现场、转述和假设。");
  }
  facts.push("先辨清谁提出、谁行动、事情落在谁身上。可以当场做自己能做的事，需要别人回应的部分留给本人。");
  if (input.previousUserAt || input.laterScene || input.recentReplies?.length || input.storyContinue) {
    facts.push("提过要求不等于对方照做，打算也不等于完成。跨轮没交代的经过仍未知，别在对白或旁白里补成已办妥或一直没办。");
  }
  draft.add("requiredFooter", "dialogue.grounding", "本轮当事人、行动和进度的依据", facts.join(""));
};
