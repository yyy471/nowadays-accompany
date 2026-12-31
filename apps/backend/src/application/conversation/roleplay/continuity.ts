import { containsReportedSpeech } from "../../../domain/message-segments.js";
import type { ClaimedMessage, ConversationMessageView } from "../../../domain/conversation.js";
import { memoryQueryTokens, recallTopics } from "../../../domain/memory-query-tokens.js";
import { messageOrigin, originName } from "../../../domain/model.js";
import { mentionsAgreement, possibleRevision } from "../dialogue-continuity.js";
import { publicLines } from "../role-decision.js";

type Message = ConversationMessageView;
type Utterance = readonly [number, "对方" | "你", ReturnType<typeof originName>, string | readonly string[]];
export interface DialogueContinuity {
  readonly exchanges: readonly Utterance[];
  readonly lastSpeaker: Message["sender"];
  readonly checkingProgress: boolean;
  readonly changedChannel: boolean;
}

function eligible(message: Message) {
  return message.status === (message.sender === "user" ? "received" : "completed") &&
    !message.references?.length && !message.attachments?.length &&
    !!message.content.trim() && message.content.length <= 2400;
}

/** 删除、漏载的消息可能恰好是一次更正，不能跨过断口声明某条是最后的答复。 */
export function adjacentInput(recent: readonly Message[], pending: readonly ClaimedMessage[]): boolean {
  const last = recent.at(-1);
  return !!last && !!pending.length && pending.every((m, i) =>
    m.windowId === last.windowId && m.sequence === last.sequence + i + 1 &&
    !m.attachments?.length && !m.references?.length);
}

/** 先确认原始序列连续，再提取本人发言。中断或改口可能改变旧立场。 */
export function recentDecisions(recent: readonly Message[], channel: Message["channel"]): string[] {
  const last = recent.at(-1);
  if (!last) return [];
  const replies: string[] = [];
  for (let i = recent.length - 1; i >= Math.max(0, recent.length - 10) && replies.length < 3; i--) {
    const m = recent[i]!;
    if (!eligible(m) || m.windowId !== last.windowId || (m.channel ?? "scene") !== channel ||
        last.sequence - m.sequence !== recent.length - 1 - i) break;
    if (m.sender === "assistant") replies.unshift(m.content);
    else if (possibleRevision(m.content)) break;
  }
  return replies;
}

/** 这里只选取原话，不用词面把请求升级为应允，也不把相邻发言直接配成问答。 */
export function dialogueContinuity(
  recent: readonly Message[], pending: readonly ClaimedMessage[],
  scope: { checkingProgress: boolean; previousProposal: boolean; hasAgreement: boolean },
): DialogueContinuity | undefined {
  const last = recent.at(-1);
  if (!last || !adjacentInput(recent, pending)) return;
  const query = pending.map(m => m.content).join(" ").trim();
  if (!query) return;
  const tail = recent.slice(-10);
  if (tail.some((m, i) => !eligible(m) || m.windowId !== last.windowId ||
    last.sequence - m.sequence !== tail.length - 1 - i)) return;
  if (!tail.some(m => m.sender === "assistant") || !tail.some(m => m.sender === "user")) return;
  const phone = pending[0]?.channel === "phone";
  const changedChannel = (last.channel === "phone") !== phone;
  const checking = scope.checkingProgress || mentionsAgreement(query) || (changedChannel && /[?？]/u.test(query));
  if (!checking && scope.hasAgreement) return;
  // 词面只负责定位。回到同一话题时也保留其后所有对方原话，以免略去条件或改口。
  const keys = checking ? [] : memoryQueryTokens(query.slice(-500), "auto")
    .filter(term => term.length >= (/\p{Script=Han}/u.test(term) ? 2 : 4));
  const rows = tail.map(m => {
    const wasPhone = m.channel === "phone";
    const lines = m.sender === "user" ? [m.content] : wasPhone === phone && !checking
      ? publicLines({ text: m.content, phone }) : [];
    const terms = new Set(keys.length ? memoryQueryTokens(lines.join(" "), "auto") : []);
    const hits = keys.filter(key => terms.has(key));
    const matched = hits.some(k => k.length >= (/\p{Script=Han}/u.test(k) ? 3 : 6)) ||
      hits.some(k => hits.some(t => !t.includes(k) && !k.includes(t)));
    const quote: Utterance = [m.sequence, m.sender === "user" ? "对方" : "你", originName(messageOrigin(m)),
      m.sender === "user" ? m.content : lines];
    return { m, quote, lines, matched };
  });
  // 普通接话只重提当事人的相关表态。来句与另一条来句同题，不足以重放整段用户输入。
  const hit = rows.findIndex(row => row.matched && (row.m.sender === "assistant" || changedChannel ||
    scope.previousProposal || possibleRevision(row.m.content) || possibleRevision(query)));
  if (!checking && hit < 0 && !(scope.previousProposal && changedChannel)) return;

  // 同一份摘录内不裁掉半句话。预算不足时先让出本人台词，再退回完整消息历史。
  // 后来的本人原话如果无法取到，不单列更早的本人立场。
  const start = checking ? 0 : hit >= 0 ? Math.max(0, hit - (rows[hit]!.m.sender === "assistant" ? 1 : 0))
    : Math.max(0, rows.length - 2);
  const selected = rows.slice(start);
  const exchanges: Utterance[] = [];
  let remaining = 520;
  for (const row of selected) {
    if (row.m.sender !== "user") continue;
    remaining -= JSON.stringify(row.quote).length + 1;
    if (remaining < 0) return;
    exchanges.push(row.quote);
  }
  if (!exchanges.length) return;
  for (const row of selected.reverse()) {
    if (row.m.sender !== "assistant") continue;
    remaining -= JSON.stringify(row.quote).length + 1;
    if (remaining < 0 || !row.lines.length) break;
    exchanges.push(row.quote);
  }
  return {
    exchanges: exchanges.sort((a, b) => a[0] - b[0]),
    lastSpeaker: last.sender, checkingProgress: checking, changedChannel,
  };
}

/** 追问时定位用户本人写过的原话。只辨来源，不从动作或答复推断是否履行。 */
export function userReplyEvidence(recent: readonly Message[], pending: readonly ClaimedMessage[]) {
  if (!adjacentInput(recent, pending)) return [];
  const query = pending.map(m => m.content).join("\n").slice(-500);
  const recall = /谁(?:先|刚才|当时)?(?:说|提|答应|决定|拿|收)|记得|记错|记岔|说过|上回|上次|之前|当时|那天|先前|过吗|有[^，。？！\n]{1,12}吗|了没(?:有)?[，。？]|到底.{0,12}(?:没|过)/u.test(query);
  if (!recall && !/[?？]/u.test(query)) return [];
  // 问法相同不代表问的是同一件事。只用本轮的话题定位原话，保留原句里的许可和限定。
  const keys = new Set(recallTopics(query).tokens.filter(t => t.length >= 2 &&
    !/^(?:我?可以|我?能不能|能否|可不可以|行不行|可以吗)$/u.test(t)));
  const terms = new Set(query.replace(/[^\p{Script=Han}]|[我你他她的了还也有是在和那这一吗不就来去过说没什么个想]/gu, ""));
  const rows = [];
  const last = recent.at(-1)!;
  // 不跨窗口和断口追溯，避免漏掉更正。不拿角色的表演、自主消息和助手回复推断用户做了什么。
  for (let i = recent.length - 1; i >= Math.max(0, recent.length - 32); i--) {
    const m = recent[i]!;
    if (m.windowId !== last.windowId || m.sequence !== last.sequence - (recent.length - 1 - i) || !eligible(m)) break;
    if (m.sender !== "user" || containsReportedSpeech(m.content)) continue;
    const phone = m.channel === "phone";
    const text = m.content.trim();
    if (phone) {
      if (!/(?:我可以|我能不能|能否|可不可以|行不行|可以吗)[^。！？!?]*[?？]$/u.test(text) || /[“”「」『』‘’"*]/u.test(text)) continue;
    } else if (!recall || !text.includes("*") ||
        /转述|转发|模仿|复述|朗读|照着念|原话|[说道问喊念写][：:]|(?:他|她|别人|有人|对方)(?:又|在|刚才|小声|突然)?(?:说|问|喊|叫|念|写)/u.test(text)) continue;
    const parts = phone ? [text] : text.split(/\s*\*[^*]+\*\s*/u).filter(Boolean);
    if (!parts.length || (!phone && !parts.every(p => /^“[^“”「」『』‘’"\n]+”$/u.test(p)))) continue;
    const quotes = parts.join("");
    if (quotes.length > 144) continue;
    const hit = memoryQueryTokens(quotes, "auto").some(k => keys.has(k));
    // 换说法追问拒绝时，散字只作定位。不能据此认定是同一件事。
    if (!hit && (phone || !possibleRevision(quotes) || [...new Set(quotes)].filter(ch => terms.has(ch)).length < 2)) continue;
    rows.push({ id: m.messageId, who: phone ? "用户当时的" + originName(messageOrigin(m)) + "问句" : "用户现场输入", quotes });
    if (rows.length === 2) break;
  }
  return rows.reverse();
}

/** 自动换卡只引用本窗仍可见、被复核选中的现场来句。绝不从旧设定或复核理由推演经过。 */
export function stageEntryLines(recent: readonly Message[], approved: readonly string[]): readonly string[] {
  const ids = new Set(approved);
  const sources = recent.filter(m => ids.has(m.messageId) && m.sender === "user" && m.channel === "scene");
  if (!sources.length || sources.length !== ids.size || sources.some(m => !eligible(m))) return [];
  const quotes = sources.map(m => m.content);
  return JSON.stringify(quotes).length <= 300 ? quotes : [];
}

export interface StageHandoff {
  readonly room?: boolean;
  readonly sources: readonly string[];
  readonly lastSceneReply?: string;
  readonly messageIds?: readonly string[];
}

/** 触发事实和实际演到的位置分开。只在紧接完整现场时重引原答，不越过短信、更正或中断。 */
export function sceneHandoff(recent: readonly Message[], pending: readonly ClaimedMessage[],
  approved: readonly string[], anchor: string): StageHandoff | undefined {
  const sources = stageEntryLines(recent, approved);
  if (!sources.length) return;
  const messageIds = recent.filter(m => approved.includes(m.messageId)).map(m => m.messageId);
  const last = recent.at(-1);
  if (last?.messageId !== anchor || last.sender !== "assistant" || last.channel !== "scene" ||
    !eligible(last) || !adjacentInput(recent, pending) || pending[0]?.channel === "phone" ||
    JSON.stringify([sources, last.content]).length > 480) return { sources, messageIds };
  return { sources, messageIds: [...messageIds, last.messageId], lastSceneReply: last.content };
}
