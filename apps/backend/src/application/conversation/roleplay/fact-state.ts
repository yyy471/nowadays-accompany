import type { ClaimedMessage, ConversationMessageView } from "../../../domain/conversation.js";
import { replayDialogueFacts, type DialogueFact, type DialogueFactState } from "../../../domain/dialogue-facts.js";
import { memoryQueryTokens } from "../../../domain/memory-query-tokens.js";
import { messageOrigin, originName } from "../../../domain/model.js";
import { asksAboutOutcome, mentionsAgreement, possibleRevision } from "../dialogue-continuity.js";
import { adjacentInput } from "./continuity.js";

export interface FactInterest {
  readonly progress: boolean;
  readonly stageEntry: boolean;
  readonly previousProposal: boolean;
  readonly gap: boolean;
}

/** 原文只用于证明来源。不会把上次模型生成的场记、摘要或对方的转述解析成自己的行动。 */
export function dialogueFactState(history: readonly ConversationMessageView[], pending: readonly ClaimedMessage[],
  scope: FactInterest): DialogueFactState | undefined {
  const last = history.at(-1);
  if (!last || !adjacentInput(history, pending)) return;
  const query = pending.map(m => m.content).join(" ").trim();
  if (!query) return;
  // 跨日只能提示存在时间间隔。没有角色答复的早期材料须由话题或明确追问命中。
  const check = scope.stageEntry || mentionsAgreement(query) ||
    (scope.progress && (last.sender === "assistant" || asksAboutOutcome(query)));
  const changed = (pending[0]?.channel ?? "scene") !== (last.channel ?? "scene");
  const follow = last.sender === "assistant" &&
    (scope.previousProposal || possibleRevision(query) || (changed && /[?？]/u.test(query)));
  const terms = memoryQueryTokens(query.slice(-500), "auto").filter(t => t.length >= 2 && t.length <= 24);
  const state = replayDialogueFacts(last.windowId, history, scope.gap);
  // 换卡不重申上一阶段的立场，换渠道也不把现场表演投到短信。依附这些提议的短答同步舍弃。
  const visible = state.records.filter(r => r.source.speaker === "user" ||
    (!scope.stageEntry && r.source.channel === (pending[0]?.channel ?? "scene")));
  // 应答可能又指向被隐藏的修订。把整条依赖链一起检查，不能留下断开的编号。
  const visibleIds = new Set(visible.map(r => r.source.sequence));
  let changedIds: boolean;
  do {
    changedIds = false;
    for (const r of visible) {
      if ([r.proposalSequence, r.responseSequence, r.recheckAt].some(id => id !== undefined && !visibleIds.has(id))) {
        if (visibleIds.delete(r.source.sequence)) changedIds = true;
      }
    }
  } while (changedIds);
  const records = visible.filter(r => visibleIds.has(r.source.sequence));
  const first = [...records].reverse().find(({ source }) => {
    const words = new Set(memoryQueryTokens(source.quote, "auto"));
    const hits = terms.filter(t => words.has(t));
    return hits.some(t => t.length >= 3 || hits.some(s => !s.includes(t) && !t.includes(s)));
  });
  if (!check && !follow && !first) return;
  // 词面只定位，不把同词的承诺和成果关联。保留锚点以后的完整来句，防止跳过未重复关键词的改口。
  const tail = records.filter(r => r.source.sequence > last.sequence - (check ? 10 : 4));
  const start = Math.min(tail[0]?.source.sequence ?? Infinity, first ? first.source.sequence - 1 : Infinity);
  const anchor = records.find(r => r.source.sequence >= start);
  const selected = records.filter(r => r.source.sequence >= (anchor?.proposalSequence ?? start));
  if (!selected.some(r => r.source.speaker === "user") || (!check && !selected.some(r =>
    r.statement !== "statement" || r.action !== "unknown" || r.commitment !== "unknown" || r.result !== "unknown"))) return;
  return { ...state, records: selected };
}

/** 只有能区分事实状态时才占用额外上下文。日常问答、闲聊和台词仍交由原有对话历史承接。 */
export function hasFactUpdate(state: DialogueFactState): boolean {
  return state.records.some(r =>
    r.commitment !== "unknown" || r.action !== "unknown" || r.result !== "unknown" ||
    (r.source.speaker === "user" && (r.statement === "revision" || r.statement === "limit" ||
      r.statement === "hearsay" || r.statement === "relayed")));
}

const kinds = {
  proposal: "提议", intention: "打算", revision: "改口，核对范围", limit: "有限定",
  report: "引述或转述", hypothesis: "设想或表演", hearsay: "传闻，内容未证实", relayed: "转达的答复，按原意承接", question: "问句", statement: "原话",
};
const commitments = { accepted: "发言者应允", limited: "表态有限定", declined: "发言者拒绝", conditional: "有条件，未定", withdrawn: "发言者撤回" };

function project(record: DialogueFact, covered?: (id: string) => boolean) {
  const { source, statement, commitment, action, result } = record;
  const who = source.speaker === "user" ? "对方" : "角色";
  const where = originName(messageOrigin(source));
  const status = [
    record.proposalSequence ? "回应第" + record.proposalSequence + "条" : "",
    record.recheckAt ? "旧表态，须核对第" + record.recheckAt + "条" :
      commitment === "unknown" ? kinds[statement] : commitments[commitment],
    record.responseSequence ? "答复见第" + record.responseSequence + "条" : "",
    action === "started" ? "开始行动" : action === "observed" ? "现场动作" : "",
    result === "confirmed" ? "明确结果" : result === "negative" ? "明确否定" : "",
  ].filter(Boolean).join("，");
  return [source.sequence, who + where, status, ...(covered?.(source.messageId) ? [] : [source.quote])];
}

/** 整块可裁剪，永远不截断最后的限制或把单独的“好”留在问题之外。 */
export function renderDialogueFacts(state: DialogueFactState, covered?: (id: string) => boolean): string | undefined {
  const rows = state.records.map(record => project(record, covered));
  const text = JSON.stringify(rows);
  if (text.length > 720) return;
  return [
    "【事实状态】以下为原话索引，按序号看来源和限定。只在相关时采用，以完整原文和本轮新事实为准。",
    text,
    "只算当事人明确接下的部分，改口只覆盖相关的事。提议没有答复时，承诺未知。只有承诺时，履行未知。只看到过程时，结果未知。",
    ...(state.records.some(r => r.source.speaker === "user" && r.statement === "relayed")
      ? ["可以据实说收到的答复是什么，不自行附加新条件，也不能推演答复里没说的下一步。"] : []),
    ...(state.records.some(r => r.source.speaker === "user" && r.statement === "hearsay")
      ? ["传闻若没有后续直接证据，答话须保留消息来源和不确定性。动身去求证只到动身为止。即使跳时，也不能补出看到了什么。依赖传闻的主意可以有，但要用条件口吻。"] : []),
    ...(state.lastReply ? ["第" + state.lastReply.sequence + "条是你上次的答复，之后对方的第一句话就是本轮输入。你上次开的条件、给的建议或要求，不能当成双方已定或照做。"] : []),
    ...(state.gap ? ["第" + state.gap.after + "条之后直到本轮，执行＝未知，结果＝未知。不能补出这段经过或依赖它的物品状态。只说此前确实发生的部分，剩下的此刻去确认。"] : []),
  ].join("\n");
}
