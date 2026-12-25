import type { ConversationMessageView } from "./conversation.js";
import { performedSpeech } from "./player-input.js";
import { containsReportedSpeech, segmentMessage } from "./message-segments.js";
import { classifyDialogueFact, shortYes, type DialogueFact, type FactSource } from "./dialogue-fact-classifier.js";

export { requiresIndependentEvidence, type DialogueFact, type FactSource } from "./dialogue-fact-classifier.js";

export interface DialogueFactState {
  readonly windowId: string;
  readonly through: number;
  readonly records: readonly DialogueFact[];
  /** 最后一次角色发言与本轮之间没有对方的新输入。原话无法安全摘取时仍能保留这个顺序。 */
  readonly lastReply?: Pick<FactSource, "messageId" | "sequence" | "channel">;
  /** 此后的承诺、执行和结果没有观测值，不能用最后一个状态外推。 */
  readonly gap: { readonly after: number; readonly action: "unknown"; readonly result: "unknown" } | null;
}

function sourceOf(m: ConversationMessageView): FactSource | undefined {
  const { messageId, sequence, sender: speaker, content } = m;
  const channel = m.channel ?? "scene";
  const origin = { messageId, sequence, speaker, channel, ...(m.sourcePlatform && { sourcePlatform: m.sourcePlatform }) };
  if (speaker === "user") {
    const speech = channel === "scene" ? performedSpeech(content)?.filter(p => p.kind === "speech") : undefined;
    return { ...origin, quote: speech?.length === 1 ? speech[0]!.text : content, form: "input" };
  }
  if (content.length > 160 || containsReportedSpeech(content)) return;
  const quote = content.trim();
  if (channel === "phone") return { ...origin, quote, form: "speech" };
  const parts = segmentMessage(content, /[“「『"]/u.test(content) ? "story" : "chat");
  if (!parts.length || parts.some(p => p.otherSpeaker)) return;
  if (parts.length === 1 && parts[0]!.kind === "narration" && quote === "*" + parts[0]!.text + "*") {
    return { ...origin, quote: parts[0]!.text, form: "performance" };
  }
  if (parts.some(p => p.kind !== "speech")) return;
  const first = parts[0]!.startOffset;
  const last = parts.at(-1)!.endOffset;
  // 多句可以保留；多段混写、括号条件及嵌套转述不可摘取其中一段认作承诺。
  if (parts.some((p, i) => i > 0 && content.slice(parts[i - 1]!.endOffset, p.startOffset).trim())) return;
  return { ...origin, quote: content.slice(first, last), form: "speech" };
}

/** 原文是唯一持久来源。重放时只按消息顺序关联一问一答，不按同名物件合并两件事。 */
export function replayDialogueFacts(windowId: string, messages: readonly ConversationMessageView[],
  gap: boolean): DialogueFactState {
  const sources: FactSource[] = [];
  const end = messages.at(-1)?.sequence ?? 0;
  let includeAssistant = true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.windowId !== windowId || m.sequence !== end - (messages.length - 1 - i) || m.references?.length ||
        m.attachments?.length || !m.content.trim() || m.status !== (m.sender === "user" ? "received" : "completed")) break;
    if (m.sender === "user" && m.content.length > 280) break;
    // 不可安全摘录的本人发言可能正是一次撤回，不单独重提之前的本人立场。
    if (!includeAssistant && m.sender === "assistant") continue;
    const source = sourceOf(m);
    if (source) sources.unshift(source);
    else includeAssistant = false;
  }
  const records: DialogueFact[] = [];
  for (const source of sources) {
    const last = records.at(-1);
    const responding = last?.statement === "proposal" && last.source.sequence + 1 === source.sequence &&
      last.source.speaker !== source.speaker && !/还是|或者|以及|另外|顺便|[。！!；;]|\bor\b/iu.test(last.source.quote) &&
      /(?:吗|行不行|好不好)[?？]?$|^(?:can|will|could|would) you\b/iu.test(last.source.quote.trim()) &&
      (last.source.quote.match(/[？?]/gu)?.length ?? 0) <= 1;
    const status = classifyDialogueFact(source, responding);
    if (status.statement === "revision" || status.statement === "limit" || status.commitment === "limited") {
      for (const [i, earlier] of records.entries()) {
        if (source.speaker !== earlier.source.speaker || earlier.recheckAt !== undefined ||
            (earlier.commitment !== "accepted" && earlier.commitment !== "limited")) continue;
        records[i] = { ...earlier, recheckAt: source.sequence };
      }
    }
    if (responding && shortYes.test(source.quote.trim()) && status.commitment === "accepted") {
      records[records.length - 1] = { ...last, responseSequence: source.sequence };
      records.push({ source, ...status, proposalSequence: last.source.sequence });
    } else records.push({ source, ...status });
  }
  const last = messages.at(-1);
  return { windowId, through: end, records,
    ...(last?.windowId === windowId && last.sender === "assistant" && last.status === "completed"
      ? { lastReply: { messageId: last.messageId, sequence: last.sequence, channel: last.channel ?? "scene" } } : {}),
    gap: gap ? { after: end, action: "unknown", result: "unknown" } : null };
}
