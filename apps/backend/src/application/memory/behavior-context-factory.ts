import { NostalgiaProjection } from "./nostalgia-projection.js";
import { relationshipGuidance } from "./relationship-projection.js";
import { LifeProjectService } from "./life-project-service.js";
import type Database from "better-sqlite3";
import { threadMatches, type CharacterThread } from "../../domain/character-thread.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { roomExperienceLabel } from "../../domain/experience-reference.js";
import type { ConversationMessageView, RecallBrief } from "../../domain/conversation.js";
import { adjacentTopicAnchors } from "../../domain/memory-query-tokens.js";
import { readEventClaims, searchableClaims } from "../../storage/memory/memory-store-types.js";
import { MemoryEventStore } from "../../storage/memory/memory-event-store.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { outcomeEvidence } from "../../storage/memory/memory-outcome-evidence.js";
import { CharacterThreadService } from "./character-thread-service.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";
import { ExperienceResolver } from "./experience-resolver.js";
import { deferredPrivateMemory } from "./room-private-memory.js";
import { peerContext } from "./peer-memory.js";
import { mentionsPrivateChat, mentionsRoom, recentRoomMemories, roomRapportHint } from "./room-memory.js";

type Focus =
  | { mode: "direct"; query: string; userLine: string }
  | { mode: "room"; query: string; channel: "scene" | "phone"; privateStoryTime?: string | undefined }
  | { mode: "autonomy"; query: string; reflection: boolean }
  | { mode: "passive" };

// 仅接受第一人称/已完成态归来报备或纯开放问候（涵盖时段/周末/节日问候及各类语气助词），排除祈使命令与提问（Codex M10-2）。
const openGreetingClause = /^(?:(?:我|咱)(?:终于|刚|刚刚|今天)?(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|(?:终于|刚|刚刚)(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|(?:回来|回家|回到家|到家|下班|放学|忙完|起床|睡醒)[啦了]+[呀啊哦呐嘛]*|我来了[呀啊哦呐]*|刚醒[啦了]*[呀啊哦呐]*|(?:早|早安|早上好|午安|中午好|下午好|晚上好|晚安|嗨|哈喽|你好|您好|hi|hello|hey)[呀啊哦呐嘛啦]*|(?:周末|假期|新年|春节|元旦|中秋|国庆|圣诞|节日|过年|周一|周二|周三|周四|周五|周六|周日|星期[一二三四五六日天])(?:好|安|愉快|快乐)[呀啊哦呐嘛啦]*|在吗|在不在|在干嘛|干嘛呢|在忙吗|忙不忙|最近怎么样|今天怎么样|今天过得怎么样|过得怎么样|还好吗|好久不见|想你了[呀啊哦]*|我想你了[呀啊哦]*)$/iu;

/** 仅识别纯粹的归来、问候或开放寒暄，不在具体提问/命令/任务指令下硬插无关牵挂。 */
export function isOpenEndedDirectGreeting(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 32) return false;
  const clauses = trimmed.split(/[，,。！？!?~～…\s]+/u).filter(Boolean);
  if (!clauses.length || clauses.length > 3) return false;
  return clauses.every(clause => openGreetingClause.test(clause));
}

/** 一个执行一个实例。卡和阶段由 RP 运行时冻结，这里只重读当前听众能用的经历。 */
export class BehaviorContextFactory {
  readonly visibility: ExperienceResolver;
  private readonly threads: CharacterThreadService;
  private readonly projects: LifeProjectService;
  private readonly preferences: LearnedPreferenceService;
  private projected: CharacterThread[] = [];
  private gentleThreadId: string | undefined;
  private considered?: CharacterThread;
  private reflectionQuery = "";
  private readonly nostalgia?: NostalgiaProjection;
  private readonly recent?: () => readonly ConversationMessageView[];

  constructor(private readonly db: Database.Database, private readonly roleId: string,
      private readonly audience: ExperienceAudience, private readonly focus: Focus,
      turn?: { executionId: string; timeZone: string | undefined;
        recent?: () => readonly (ConversationMessageView & { readonly interactionKey?: string })[] }) {
    this.visibility = new ExperienceResolver(db, roleId, audience);
    if (turn?.recent) this.recent = turn.recent;
    if (turn && focus.mode === "direct") this.nostalgia = new NostalgiaProjection(db,roleId,audience,
      this.visibility,turn.executionId,turn.timeZone,focus.userLine,turn.recent);
    this.threads = new CharacterThreadService(db, roleId);
    this.projects = new LifeProjectService(db, roleId);
    this.preferences = new LearnedPreferenceService(db, roleId);
  }

  /** 宿主的例行回顾说明不是搜索词。用一条本人可见的未决线索或旧兴趣发起原来的那次召回。 */
  recallQuery(fallback: string, now: string) {
    if (this.focus.mode !== "autonomy" || !this.focus.reflection || this.audience.scope.kind !== "direct") return fallback;
    const thread = this.threads.project(this.audience, now, "", true)[0];
    this.reflectionQuery = thread?.description ?? this.interest(now) ?? "";
    return this.reflectionQuery || fallback;
  }

  private interest(now: string) {
    const since = new Date(Date.parse(now) - 24 * 3_600_000).toISOString();
    const events = new MemoryEventStore(this.db).reflectionCandidates(this.roleId, since, now)
      .map(id => ({ type: "event", id }));
    if (!events.length) return;
    const links = new ExperienceReferenceStore(this.db).links(this.roleId, events);
    const allowed = this.visibility.allowed(events, true, false, links);
    for (const { id } of events) {
      const key = "event:" + id;
      if (!allowed.has(key)) continue;
      const claims = readEventClaims(this.db, this.roleId, id);
      if (claims.some(c => c.kind === "released" || c.kind === "correction" || c.kind === "reflection")) continue;
      const own = links.get(key)?.filter(r => r.status === "completed" && r.actorId === this.roleId);
      const found = claims.reverse().find(c => c.kind === "interest" && c.learnedAt && c.learnedAt <= now &&
        c.sourceSender === "assistant" && own?.some(r => r.evidenceId === c.evidenceId));
      if (found) return found.text;
    }
  }

  create(recall: Parameters<ExperienceResolver["prompt"]>[0], now: string, round: number) {
    const visible = this.visibility.prompt(recall, now);
    const focus = this.focus;
    this.projected = [];
    if (focus.mode === "passive" || this.audience.scope.kind === "exchange") return visible;
    const promiseHistory = focus.mode === "direct" && this.threads.recallPromise(focus.userLine, this.audience, now);
    const open = focus.mode === "autonomy" && focus.reflection;
    const query = open ? this.reflectionQuery : focus.query;
    const directGentle = focus.mode === "direct" && this.audience.scope.kind === "direct" &&
      isOpenEndedDirectGreeting(focus.userLine);
    this.gentleThreadId = undefined;
    if (!round && !promiseHistory) {
      // 纯寒暄不把“回来/下班”等通用寒暄词送入话题匹配，避免误判为用户主动提起而绕过 6 小时冷却或误记 engaged（Codex M10-2）。
      const threadQuery = open || directGentle ? "" : query;
      this.projected = this.threads.project(this.audience, now, threadQuery, focus.mode === "autonomy", open, directGentle,
        directGentle ? this.recent?.() : undefined);
      if (directGentle && this.projected.length === 1) {
        this.gentleThreadId = this.projected[0]!.threadId;
      }
    }
    if (!round && focus.mode === "autonomy") this.projects.fromCard(now);
    const project = focus.mode !== "room" && this.audience.storyTime === undefined
      ? this.projects.project(now, focus.mode === "autonomy" ? { intent: query, reflection: open } : query)
      : undefined;
    const guidance=focus.mode==="autonomy" ? [] : relationshipGuidance(this.db,this.roleId,this.audience,query,now);
    const preferences = this.preferences.relevant(this.audience, query);
    const roomRapport = focus.mode === "room" &&
      roomRapportHint(this.db, this.roleId, this.audience, focus.channel, now, focus.privateStoryTime);
    const roomMemories = focus.mode === "direct"
      ? recentRoomMemories(this.db, this.roleId, this.audience, focus.userLine, now) : [];
    const roomNamed = focus.mode === "direct" && mentionsRoom(focus.userLine);
    const privateHandoff = focus.mode === "direct" && focus.userLine.trim() && (roomMemories.length || !roomNamed)
      ? deferredPrivateMemory(this.db, this.roleId, this.audience, now, roomMemories) : undefined;
    const peers = focus.mode === "direct" && !roomNamed && !roomMemories.length && !mentionsPrivateChat(focus.userLine)
      ? peerContext(this.db,this.roleId,this.audience,now,{ userLine: focus.userLine }) : undefined;
    // 短寒暄只控制轻量牵挂。怀旧单独依据完整正文、离别时长及共同习惯判断重逢。
    const nostalgia = !round && !promiseHistory && !roomNamed && !privateHandoff && !roomMemories.length &&
      this.nostalgia?.recall(now,directGentle,visible.recallBriefs.filter(b => b.type === "event").map(b => b.id));
    const label = focus.mode === "room" ? "玩家" : "用户";
    return {
      ...visible,
      ...nostalgia,
      recallBriefs: this.choices(visible.recallBriefs, query, now),
      ...(project && {lifeProject:project}),
      ...(guidance.length && {relationshipGuidance:guidance}),
      ...(roomRapport && { roomRapport }),
      ...(peers && { peerContext: peers }),
      ...(privateHandoff && { privateHandoff }),
      ...(roomMemories.length && { roomMemories }),
      ...(promiseHistory && { promiseHistory }),
      ...(this.projected.length && { characterThreads: this.projected.map(t => this.threads.describe(t)) }),
      ...(preferences.length && { learnedPreferences: preferences.map(p =>
        (p.subjectId === "player" ? label : p.subjectId === "shared" ? label + "与自己" : "自己") +
        " · " + JSON.stringify(p.description)) }),
    };
  }

  /** 被裁掉的材料不能记为用户参与或独处想起。群内听到某事也不等于本人已向用户提出。 */
  accepted(retained: readonly string[], now: string) {
    if (retained.includes("memory.project")) this.projects.accepted();
    if (retained.includes("memory.nostalgia")) this.nostalgia?.retained(now);
    for (const [index, thread] of this.projected.entries()) {
      if (!retained.includes("memory.thread." + index)) continue;
      if (this.focus.mode === "autonomy") {
        const considered = this.threads.considered(thread, now);
        if (considered) this.considered = considered;
      }
      if (this.focus.mode === "direct") {
        if (thread.threadId === this.gentleThreadId) {
          // 轻浮现后登记 6 小时冷却，不误增忽略次数，也不误记为 engaged（Codex M10-2）。
          this.threads.considered(thread, now);
        } else if (threadMatches(thread.description, this.focus.userLine)) {
          this.threads.delivered(thread, now);
        }
      }
    }
  }

  mentioned(messageId: string, content: string, now: string) {
    this.nostalgia?.mentioned(messageId,content,now);
  }

  /** 只关联本次确实交给模型且话题和分享正文都点明的那一件事。编号留在宿主。 */
  shareThread(topic: string | undefined, content: string) {
    const thread = this.considered;
    if (!thread || !topic) return;
    const words = adjacentTopicAnchors(topic);
    const body = content.normalize("NFKC").toLowerCase();
    for (const word of words) {
      if (body.includes(word) && threadMatches(thread.description, word)) return thread.threadId;
    }
  }

  /** 只重排一条已通过可见性与新鲜度检查的事件。不增加召回、记账单位或新的长期结论。 */
  private choices(briefs: RecallBrief[], query: string, now: string) {
    if (!query || !briefs.some(b => b.type === "event")) return briefs;
    const anchors = adjacentTopicAnchors(query.slice(-1000));
    if (!anchors.size) return briefs;
    for (const brief of briefs) {
      if (brief.type !== "event") continue;
      const claims = searchableClaims(readEventClaims(this.db, this.roleId, brief.id));
      // 更正、释怀和后来的反思优先保留检索原貌，避免换成较早的单次做法。
      if (claims.some(c => c.kind === "correction" || c.kind === "released" || c.kind === "reflection")) continue;
      for (const claim of claims.reverse()) {
        if (claim.kind !== "practice" || !claim.practice || !claim.learnedAt || claim.learnedAt > now) continue;
        const { scope, outcome } = claim.practice;
        if (![...adjacentTopicAnchors(scope)].some(term => anchors.has(term))) continue;
        const refs = new ExperienceReferenceStore(this.db).links(this.roleId, [brief]).get("event:" + brief.id);
        const ref = refs?.find(r => r.evidenceId === claim.evidenceId && r.status === "completed");
        if (!ref) continue;
        const evidence = outcomeEvidence(this.db, this.roleId, [claim.evidenceId]);
        if (!evidence.allows(outcome, scope) || !evidence.allows(claim.text, scope)) continue;
        const source = claim.sourceKind === "tool_result" ? "工具回执" :
          ref.scope.kind === "room" ? roomExperienceLabel(ref.scope.channel) + "中的发言" :
          ref.actorId === "player" ? "玩家所述" : ref.actorId === this.roleId ? "本人当时的记录" : "当时记录";
        // 保留同一事件里的动机、兴趣和具体细节。只有节选缺项才补足做法和结果，不能截去限定语。
        const complete = [scope, claim.text, outcome].every(part => brief.snippet.includes(part));
        const detail = complete ? "" : JSON.stringify({ 情境: scope, 当时做法: claim.text, 当时结果: outcome });
        const snippet = "【以往尝试】" + brief.snippet + (detail ? " " + detail : "") +
          "（" + source + "）。权衡眼下条件和上次得失，可沿用、调整或放弃。勿视作规定或本次进展。";
        if (snippet.length > 500) continue;
        return briefs.map(b => b === brief ? { ...b, snippet } : b);
      }
    }
    return briefs;
  }
}
