import type Database from "better-sqlite3";
import { threadMatches, type CharacterThread } from "../../domain/character-thread.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import type { RecallBrief } from "../../domain/conversation.js";
import { adjacentTopicAnchors } from "../../domain/memory-query-tokens.js";
import { readEventClaims, searchableClaims } from "../../storage/memory/memory-store-types.js";
import { MemoryEventStore } from "../../storage/memory/memory-event-store.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { outcomeEvidence } from "../../storage/memory/memory-outcome-evidence.js";
import { CharacterThreadService } from "./character-thread-service.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";
import { ExperienceResolver } from "./experience-resolver.js";

type Focus =
  | { mode: "direct"; query: string; userLine: string }
  | { mode: "room"; query: string }
  | { mode: "autonomy"; query: string; reflection: boolean }
  | { mode: "passive" };

/** 一个执行一个实例。卡和阶段由 RP 运行时冻结，这里只重读当前听众能用的经历。 */
export class BehaviorContextFactory {
  readonly visibility: ExperienceResolver;
  private readonly threads: CharacterThreadService;
  private readonly preferences: LearnedPreferenceService;
  private projected: CharacterThread[] = [];
  private considered?: CharacterThread;
  private reflectionQuery = "";

  constructor(private readonly db: Database.Database, private readonly roleId: string,
      private readonly audience: ExperienceAudience, private readonly focus: Focus) {
    this.visibility = new ExperienceResolver(db, roleId, audience);
    this.threads = new CharacterThreadService(db, roleId);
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
    if (!round && !promiseHistory) {
      this.projected = this.threads.project(this.audience, now, open ? "" : query, focus.mode === "autonomy", open);
    }
    const preferences = this.preferences.relevant(this.audience, query);
    const label = focus.mode === "room" ? "玩家" : "用户";
    return {
      ...visible,
      recallBriefs: this.choices(visible.recallBriefs, query, now),
      ...(promiseHistory && { promiseHistory }),
      ...(this.projected.length && { characterThreads: this.projected.map(t => this.threads.describe(t)) }),
      ...(preferences.length && { learnedPreferences: preferences.map(p =>
        (p.subjectId === "player" ? label : p.subjectId === "shared" ? label + "与自己" : "自己") +
        " · " + JSON.stringify(p.description)) }),
    };
  }

  /** 被裁掉的材料不能记为用户参与或独处想起。群内听到某事也不等于本人已向用户提出。 */
  accepted(retained: readonly string[], now: string) {
    for (const [index, thread] of this.projected.entries()) {
      if (!retained.includes("memory.thread." + index)) continue;
      if (this.focus.mode === "autonomy") {
        const considered = this.threads.considered(thread, now);
        if (considered) this.considered = considered;
      }
      if (this.focus.mode === "direct" && threadMatches(thread.description, this.focus.userLine))
        this.threads.delivered(thread, now, true);
    }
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
        const source = claim.sourceKind === "tool_result" ? "工具回执" : ref.actorId === "player" ? "玩家所述" :
          ref.actorId === this.roleId ? "本人当时的记录" : ref.scope.kind === "room" ? "群聊所闻" : "当时记录";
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
