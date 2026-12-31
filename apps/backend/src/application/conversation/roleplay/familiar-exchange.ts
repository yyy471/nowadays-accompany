import type Database from "better-sqlite3";
import type { ClaimedMessage } from "../../../domain/conversation.js";
import { PLAYER_ID } from "../../../domain/experience-reference.js";
import type { ExperienceAudience } from "../../../domain/experience-visibility.js";
import { recallTopics } from "../../../domain/memory-query-tokens.js";
import { reminiscenceCue } from "../../../domain/reminiscence.js";
import { scanPlayerInput } from "../../../domain/player-input.js";
import { withdrawsPreviousSpeech } from "../../../domain/relationship-episode.js";
import { localDateFromIso } from "../../../storage/memory/evidence.js";
import { directExchangeSources } from "../../../storage/memory/interaction-evidence.js";
import { asksAboutOutcome, mentionsAgreement, possibleRevision, type HistoryQuoteProjection } from "../dialogue-continuity.js";
import { correctionSignal } from "../recall-history-retrieval.js";
import { readCompactablePrefix, type CycleMessage, type WindowContextStateRecord } from "../window-context-cycle.js";

// 两个词不能相互包含，且需在同一条原文里，不能从双方各取半句拼出命中。
function specific(terms: string[]) {
  return terms.some(a => terms.some(b => !a.includes(b) && !b.includes(a)));
}

function corrected(m: ClaimedMessage) {
  return correctionSignal(m.content) || withdrawsPreviousSpeech(m.content, m.channel);
}

function plain(m: ClaimedMessage) {
  return m.sourcePlatform === "nowadays" && !m.attachments?.length && !m.references?.length &&
    !!m.content.trim() && !scanPlayerInput(m.content).some(p => p.kind === "thought");
}

/** 只为短信回看双方跨日接过的同一话题。现场动作和叙述留在原场，不落库为偏好、约定或关系判断。 */
export function familiarExchange(db: Database.Database, audience: ExperienceAudience, state: WindowContextStateRecord | null,
    recent: readonly CycleMessage[], pending: readonly ClaimedMessage[], zone?: string): HistoryQuoteProjection | undefined {
  const current = pending[0];
  if (audience.scope.kind !== "direct" || audience.scope.channel !== "phone" || audience.storyTime !== undefined || !state?.summaryText ||
      audience.actorId !== state.roleId || audience.scope.windowId !== state.windowId ||
      !current || pending.length !== 1 || current.windowId !== state.windowId || current.channel !== audience.scope.channel ||
      current.sequence !== state.coveredUntilSequence + recent.length + 1 || !plain(current) ||
      corrected(current) || possibleRevision(current.content) || mentionsAgreement(current.content) || asksAboutOutcome(current.content)) return;
  const cue = reminiscenceCue(current.content);
  if (!cue) return;
  const { tokens, extra } = recallTopics(cue.slice(-500));
  const terms = [...tokens, ...extra].filter(t => t.length >= 2 && t.length <= 16 && /\p{L}/u.test(t));
  const hits = (m: CycleMessage) => {
    const line = m.content.toLowerCase();
    return terms.filter(t => line.includes(t));
  };
  if (!specific(terms) || recent.some((m, i) => m.sequence !== state.coveredUntilSequence + i + 1 ||
      corrected(m) || specific(hits(m)))) return;

  const { roleId, windowId, summaryText, coveredUntilSequence } = state;
  const prefix = readCompactablePrefix(db, { roleId, windowId, previousSummary: summaryText,
    previousCoveredUntilSequence: coveredUntilSequence });
  const pairs: CycleMessage[] = [];
  let date = localDateFromIso(current.createdAt, zone);
  let common = terms;
  for (let i = prefix.length - 1; i >= 0; i--) {
    const m = prefix[i]!;
    if (corrected(m) || m.references?.length || m.status === "interrupted") return;
    const match = hits(m);
    if (!specific(match)) {
      if (possibleRevision(m.content)) return;
      continue;
    }
    const start = m.sender === "user" ? i : i - 1;
    const user = prefix[start], reply = prefix[start + 1];
    // 遇到缺半边、改口或无法确定归属的较新往来，不再退回更早的版本。
    if (!user || !reply || user.sender !== "user" || reply.sender !== "assistant" ||
        !user.interactionKey || user.interactionKey !== reply.interactionKey ||
        user.status !== "received" || reply.status !== "completed" || !plain(user) || !plain(reply) ||
        user.channel !== current.channel || reply.channel !== current.channel || corrected(user) || corrected(reply) ||
        user.createdAt > reply.createdAt || reply.createdAt >= current.createdAt) return;
    const at = localDateFromIso(user.createdAt, zone);
    if (at >= date || localDateFromIso(reply.createdAt, zone) !== at) return;
    date = at;
    common = common.filter(t => match.includes(t));
    if (!specific(common)) return;
    pairs.unshift(user, reply);
    if (pairs.length === 4) break;
    i = start;
  }
  if (pairs.length !== 4 || pairs.reduce((n, m) => n + m.content.length, 0) > 500 ||
      !["user", "assistant"].every(who => pairs.some(m => m.sender === who && common.every(t => hits(m).includes(t))))) return;

  // 摘要回退时可能已保留某天的一整轮原话。按完整问答去重，不把另一轮的半句话拼上去。
  const excerpt = [pairs.slice(0, 2), pairs.slice(2)].filter(turn =>
    !turn.every(m => summaryText.includes(m.content) || summaryText.includes(JSON.stringify(m.content)))).flat();
  if (!excerpt.length || recent.some(m => m.references?.some(r => pairs.some(p => p.messageId === r.messageId)))) return;
  const sources = directExchangeSources(db, audience, pairs.map(m => m.messageId));
  if (!pairs.every(m => sources.some(s => s.sourceId === m.messageId && s.content === m.content &&
      s.channel === m.channel && s.actorId === (m.sender === "user" ? PLAYER_ID : roleId)))) return;
  const messageIds = excerpt.map(m => m.messageId);
  return { messageIds, render: covered => messageIds.some(covered) ? "" :
    "【本窗较早的短信原话，仅作当时的记录】" + JSON.stringify(excerpt.map(m => [
      localDateFromIso(m.createdAt, zone), m.sender === "user" ? "对方" : "你", m.content,
    ])) };
}
