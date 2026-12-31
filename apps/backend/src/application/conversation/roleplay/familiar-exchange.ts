import type Database from "better-sqlite3";
import type { ClaimedMessage } from "../../../domain/conversation.js";
import { classifyDialogueFact } from "../../../domain/dialogue-fact-classifier.js";
import { PLAYER_ID } from "../../../domain/experience-reference.js";
import type { ExperienceAudience } from "../../../domain/experience-visibility.js";
import { recallTopics } from "../../../domain/memory-query-tokens.js";
import { reminiscenceCue } from "../../../domain/reminiscence.js";
import { publicRoomSceneText, scanPlayerInput } from "../../../domain/player-input.js";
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

function topics(text: string) {
  const { tokens, extra } = recallTopics(text.slice(-500));
  return [...tokens, ...extra].filter(t => t.length >= 2 && t.length <= 16 && /\p{L}/u.test(t));
}

// 现场还可以从公开的动作和场记认出旧话题。只做检索，不把它们改写为台词。
function sceneCue(content: string) {
  if (publicRoomSceneText(content) !== content) return "";
  const parts = scanPlayerInput(content);
  if (parts.some(p => p.kind === "speech") && !reminiscenceCue(content)) return "";
  const cues = [];
  for (const part of parts) {
    const { statement } = classifyDialogueFact({ speaker: "user", channel: "scene", form: "input", quote: part.text }, false);
    if (part.kind === "thought" || statement === "hypothesis" || statement === "hearsay" ||
        statement === "relayed" || statement === "report" || statement === "revision") return "";
    const text = reminiscenceCue(part.text);
    if (!text) return "";
    cues.push(text);
  }
  return cues.join("。");
}

/** 只回看同一频道的两轮完整往来，不落库为偏好、约定或关系判断。 */
export function familiarExchange(db: Database.Database, audience: ExperienceAudience, state: WindowContextStateRecord | null,
    recent: readonly CycleMessage[], pending: readonly ClaimedMessage[], zone?: string): HistoryQuoteProjection | undefined {
  const current = pending[0];
  if (audience.scope.kind !== "direct" || audience.storyTime !== undefined || !state?.summaryText ||
      audience.actorId !== state.roleId || audience.scope.windowId !== state.windowId ||
      !current || pending.length !== 1 || current.windowId !== state.windowId || current.channel !== audience.scope.channel ||
      current.sequence !== state.coveredUntilSequence + recent.length + 1 || !plain(current) ||
      corrected(current) || possibleRevision(current.content) || mentionsAgreement(current.content) || asksAboutOutcome(current.content)) return;
  const scene = current.channel === "scene";
  const cue = scene ? sceneCue(current.content) : reminiscenceCue(current.content);
  if (!cue) return;
  const terms = topics(cue);
  const hits = (m: CycleMessage) => {
    const line = m.content.toLowerCase();
    return terms.filter(t => line.includes(t));
  };
  if (!specific(terms) || recent.some((m, i) => m.sequence !== state.coveredUntilSequence + i + 1 ||
      corrected(m) || specific(hits(m)) || scene && (possibleRevision(m.content) || m.status === "interrupted"))) return;

  const { roleId, windowId, summaryText, coveredUntilSequence } = state;
  const prefix = readCompactablePrefix(db, { roleId, windowId, previousSummary: summaryText,
    previousCoveredUntilSequence: coveredUntilSequence });
  const pairs: CycleMessage[] = [];
  let beforeTime = current.createdAt;
  let common = terms;
  for (let i = prefix.length - 1; i >= 0; i--) {
    const m = prefix[i]!;
    if (corrected(m) || m.references?.length || m.status === "interrupted") return;
    // 倒序会先碰到回复。角色讲自己改了做法时，先看它是否属于要整轮回读的现场。
    // 不相关的后来改口仍会挡住回读，不能只摘改口前的一轮。
    const before = prefix[i - 1];
    let match = hits(m);
    if (scene && !specific(match) && m.sender === "assistant" && before?.sender === "user") match = hits(before);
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
        user.createdAt > reply.createdAt || reply.createdAt >= beforeTime ||
        scene && (possibleRevision(user.content) || !sceneCue(user.content) || publicRoomSceneText(reply.content) !== reply.content)) return;
    const at = localDateFromIso(user.createdAt, zone);
    if ((!scene && at >= localDateFromIso(beforeTime, zone)) || localDateFromIso(reply.createdAt, zone) !== at) return;
    beforeTime = user.createdAt;
    common = common.filter(t => match.includes(t));
    if (!specific(common)) return;
    pairs.unshift(user, reply);
    if (pairs.length === 4) break;
    i = start;
  }
  if (pairs.length !== 4 || pairs.reduce((n, m) => n + m.content.length, 0) > 500) return;
  if (scene) {
    // 可能一直是玩家点出地点，角色只顾手上的事。两次回应还需有共同细节，不因玩家重复一句话就带回旧事。
    const earlier = pairs[1]!.content.toLowerCase(), later = pairs[3]!.content.toLowerCase();
    if (earlier === later || !topics(earlier).some(t => later.includes(t))) return;
  } else if (!["user", "assistant"].every(who => pairs.some(m => m.sender === who && common.every(t => hits(m).includes(t))))) return;

  // 摘要回退时可能已保留某天的一整轮原话。按完整问答去重，不把另一轮的半句话拼上去。
  const excerpt = [pairs.slice(0, 2), pairs.slice(2)].filter(turn =>
    !turn.every(m => summaryText.includes(m.content) || summaryText.includes(JSON.stringify(m.content)))).flat();
  if (!excerpt.length || recent.some(m => m.references?.some(r => pairs.some(p => p.messageId === r.messageId)))) return;
  const sources = directExchangeSources(db, audience, pairs.map(m => m.messageId));
  if (!pairs.every(m => sources.some(s => s.sourceId === m.messageId && s.content === m.content &&
      s.channel === m.channel && s.actorId === (m.sender === "user" ? PLAYER_ID : roleId)))) return;
  const messageIds = excerpt.map(m => m.messageId);
  const label = scene ? "【本窗较早的现场原文，仅作当时的记录】" : "【本窗较早的短信原话，仅作当时的记录】";
  return { messageIds, render: covered => messageIds.some(covered) ? "" :
    label + JSON.stringify(excerpt.map(m => [
      localDateFromIso(m.createdAt, zone), m.sender === "user" ? "对方" : "你", m.content,
    ])) };
}
