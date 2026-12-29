import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  confirmsPromiseChange, nextThreadReview, threadChangeSchema, threadIdentity, threadLifetime, threadMatches, threadProposalSchema, threadWeight,
  type CharacterThread, type ThreadChange, type ThreadProposal,
} from "../../domain/character-thread.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { CharacterThreadStore } from "../../storage/memory/character-thread-store.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { interactionSources, threadTimeline } from "../../storage/memory/interaction-evidence.js";

export class CharacterThreadService {
  private readonly store: CharacterThreadStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new CharacterThreadStore(db, roleId);
  }

  private person(id: string) {
    return id === "player" ? "用户" : id === this.roleId ? "本人" : "其他参与者";
  }

  /** 涉及对象来自记忆候选，不代表这些人都发过言、作过承诺或已经履行。 */
  describe(thread: CharacterThread) {
    return JSON.stringify({ 类别: thread.kind, 涉及: [...new Set(thread.subjectIds.map(id => this.person(id)))],
      内容: thread.description, 剧情期限: thread.storyDeadline });
  }

  propose(input: ThreadProposal, now: string) {
    const p = threadProposalSchema.parse(input);
    return this.db.transaction(() => {
      const ids = [...new Set(p.sourceEvidenceIds)];
      const refs = interactionSources(this.db, this.roleId, ids);
      if (refs.length !== ids.length || refs.some(ref => ref.scopeKey !== refs[0]!.scopeKey)) return;
      if (!refs.some(ref => threadMatches(p.description, ref.content) || threadMatches(ref.content, p.description))) return;
      const timelineKey = refs[0]!.timelineKey;
      if (refs.some(ref => ref.timelineKey !== timelineKey)) return;
      const existing = this.store.related(p.kind, ids);
      if (existing && existing.timelineKey !== timelineKey) return;
      if (existing && ids.every(id => existing.sourceEvidenceIds.includes(id))) return existing;
      const identity = threadIdentity(p);
      const same = this.store.list(refs[0]!.scopeKey, now, false, true).find(t => t.timelineKey===timelineKey && threadIdentity(t) === identity);
      if (same) return this.store.addSources(same, ids, now);
      if (existing) return existing;
      const occurredAt = refs.map(ref => ref.occurredAt).sort().at(-1)!;
      const thread: CharacterThread = {
        threadId: randomUUID(), roleId: this.roleId, kind: p.kind, scopeKey: refs[0]!.scopeKey,
        description: p.description, subjectIds: [...new Set(p.subjectIds)], sourceEvidenceIds: ids,
        topicKey:p.description, timelineKey,timeDomain:timelineKey==="real" ? "real_utc" : "story",
        eventAt:refs.at(-1)?.storyTime ?? occurredAt,lastConfirmedAt:occurredAt,
        salience: p.salience, status: "candidate", occurredAt, ignoredCount: 0, revision: 1,
        ...(p.storyDeadline && { storyDeadline: p.storyDeadline }), ...threadLifetime(p, occurredAt, refs.map(ref => ref.content)),
      };
      this.store.insert(thread, now);
      return this.store.get(thread.threadId);
    }).immediate();
  }

  change(input: ThreadChange, now: string) {
    const change = threadChangeSchema.parse(input);
    return this.db.transaction(() => {
      const t = this.store.get(change.threadId);
      if (!t || change.expectedRevision !== t.revision || !["active", "cooled_off"].includes(t.status)) return;
      const [basis] = interactionSources(this.db, this.roleId, [change.evidenceId]);
      if (!basis || basis.timelineKey !== t.timelineKey || basis.scopeKey !== t.scopeKey || basis.occurredAt < t.occurredAt ||
        t.sourceEvidenceIds.includes(change.evidenceId)) return;
      const originals = interactionSources(this.db, this.roleId, t.sourceEvidenceIds);
      if (!originals.length || originals.length !== t.sourceEvidenceIds.length ||
        originals.some(s => s.scopeKey !== t.scopeKey || s.timelineKey !== t.timelineKey)) return;
      if (basis.scopeKey.startsWith("room:")) {
        // 默认只有共同见证权。变更要能回到同一组实际发言人和受话人，不能由同场旁人代为销账。
        const refs = new ExperienceReferenceStore(this.db).many(this.roleId, [...t.sourceEvidenceIds, change.evidenceId]);
        const next = refs.get(change.evidenceId);
        const parties = new Set<string>();
        for (const id of t.sourceEvidenceIds) {
          const ref = refs.get(id);
          if (!ref?.actorId || ref.status !== "completed") return;
          parties.add(ref.actorId);
          for (const to of ref.recipientIds) parties.add(to);
        }
        if (!next || !parties.has(basis.actorId) || next.recipientIds.length && !next.recipientIds.some(to => parties.has(to))) return;
      }
      // 对他人的承诺不能用“淡忘”静默销账，须有新的、明确改变承诺的原话。
      if (t.kind === "promise" && !confirmsPromiseChange(t.description, basis.content, change.status)) return;
      return this.store.transition(t, change.status, change.reason, now, change.evidenceId);
    }).immediate();
  }

  invalidate(id: string, now: string) {
    const t = this.store.get(id);
    if (t && t.status !== "revoked" && !interactionSources(this.db, this.roleId, t.sourceEvidenceIds).length)
      this.store.transition(t, "revoked", "source_revoked", now);
  }

  history(id: string, audience: ExperienceAudience) {
    const t = this.store.get(id);
    const scope = audience.scope.kind === "room" ? "room:" + audience.scope.roomId : "direct";
    if (!t || t.status === "revoked" || t.scopeKey !== scope || t.timelineKey !== threadTimeline(audience)) return;
    const sources = interactionSources(this.db, this.roleId, t.sourceEvidenceIds, audience);
    if (!sources.length || sources.length !== t.sourceEvidenceIds.length ||
      sources.some(s => s.scopeKey !== t.scopeKey || s.timelineKey !== t.timelineKey)) return;
    return { thread: t, sources, transitions: this.store.history(id) };
  }

  review(query: string, now: string, roomId?: string | null, evidenceIds?: readonly string[]) {
    const scope = roomId ? "room:" + roomId : "direct";
    // 复核批次只能使用同一时间线。缺少原件或混合剧情和现实的批次不提供可核销对象。
    const timelines = evidenceIds ? new Set(interactionSources(this.db, this.roleId, evidenceIds)
      .filter(s => s.scopeKey === scope).map(s => s.timelineKey)) : new Set([roomId ? "story:" + roomId : "real"]);
    if (timelines.size !== 1) return [];
    const matches = this.store.list(scope, now, false, true)
      .filter(t => t.timelineKey !== undefined && timelines.has(t.timelineKey) && threadMatches(t.description, query));
    const refs = interactionSources(this.db, this.roleId, matches.flatMap(t => t.sourceEvidenceIds));
    const valid = new Set(refs.filter(ref => ref.scopeKey === scope && timelines.has(ref.timelineKey)).map(ref => ref.evidenceId));
    return matches.filter(t => t.sourceEvidenceIds.length && t.sourceEvidenceIds.every(id => valid.has(id)))
      .slice(0, 6).map(({ threadId, revision, description, kind }) => ({ threadId, revision, description, kind }));
  }

  /** 先算相关性与寿命，再批量核验实际听众。主动分享与直聊轻浮现均按用户在场裁选。 */
  project(
    audience: ExperienceAudience,
    now: string,
    query: string,
    autonomous: boolean,
    openEnded = autonomous,
    directGentle = false,
  ) {
    const scope = audience.scope.kind === "room" ? "room:" + audience.scope.roomId : "direct";
    const sixHoursAgo = new Date(Date.parse(now) - 6 * 3_600_000).toISOString();
    // 一次独处只轮换随后几小时的自主材料。用户亲自提到时仍可立即查回。
    const consideredSince = autonomous ? sixHoursAgo : undefined;
    const timeline = threadTimeline(audience);
    const candidates = this.store.list(scope, now, false, false, consideredSince)
      .filter(t => t.timelineKey === timeline && (t.status!=="cooled_off" || !autonomous && threadMatches(t.description,query)))
      .map(t => ({ t, score: threadWeight(t, now), match: threadMatches(t.description, query) }))
      .filter(row => row.score > 0 && (row.match || openEnded && row.score >= 0.12))
      .sort((a, b) => Number(b.match) - Number(a.match) || b.score - a.score);
    const filterVisible = (list: readonly CharacterThread[]) => {
      if (!list.length) return [];
      const sources = interactionSources(this.db, this.roleId, list.flatMap(t => t.sourceEvidenceIds), audience);
      const visible = new Set(sources.filter(ref => ref.scopeKey === scope && ref.timelineKey === timeline).map(ref => ref.evidenceId));
      return list.filter(t => t.sourceEvidenceIds.length && t.sourceEvidenceIds.every(id => visible.has(id)));
    };
    const primary = filterVisible(candidates.map(row => row.t)).slice(0, autonomous ? 1 : 2);
    if (primary.length || !directGentle || autonomous || scope !== "direct") return primary;

    // 阶段三 #10：直聊开放问候/归来时，按 6 小时冷却轻浮现最多 1 条高显著或临期未忽略牵挂，严格遵守受众与可见性。
    const nowMs = Date.parse(now);
    const gentleCandidates = this.store.list(scope, now, false, false, sixHoursAgo)
      .map(t => ({ t, score: threadWeight(t, now) }))
      .filter(({ t, score }) =>
        t.timelineKey === timeline && t.status === "active" &&
        t.ignoredCount === 0 &&
        (!t.lastRaisedAt || nowMs - Date.parse(t.lastRaisedAt) >= 6 * 3_600_000) &&
        (score >= 0.55 || (!!t.storyDeadline && score >= 0.35)),
      )
      .sort((a, b) => Number(Boolean(b.t.storyDeadline)) - Number(Boolean(a.t.storyDeadline)) || b.score - a.score);
    return filterVisible(gentleCandidates.map(row => row.t)).slice(0, 1);
  }

  /** 模型看见、私下思考、真的告知用户分别记账。旧版次的重复回调不延长轮换。 */
  considered(thread: CharacterThread, now: string) {
    return this.db.transaction(() => {
      const current = this.store.get(thread.threadId);
      if (current?.revision === thread.revision && threadWeight(current, now))
        return this.store.transition(current, current.status, "considered", now);
    }).immediate();
  }

  /** 由主动分享的交付事务调用。发出不能证明用户忽略了它，更不能算已履约。 */
  shared(thread: CharacterThread, now: string) {
    return this.store.transition(thread, thread.status, "shared", now, undefined,
      { next: nextThreadReview(now, thread.ignoredCount), ignored: thread.ignoredCount });
  }

  /** 用户实际参与的互动才使用回应计数。 */
  delivered(thread: CharacterThread, now: string) {
    this.db.transaction(() => {
      const current = this.store.get(thread.threadId);
      if (!current || current.revision !== thread.revision || !threadWeight(current, now)) return;
      this.store.transition(current, "active", "engaged", now,
        undefined, { next: nextThreadReview(now, 0), ignored: 0 });
    }).immediate();
  }

  /** 明确查问旧约定时只回顾可复核的原话与变更，不把已结束的历史投作当前催促。 */
  recallPromise(query: string, audience: ExperienceAudience, now: string) {
    if (!/承诺|答应|说好|约定|约好|兑现/u.test(query) || audience.scope.kind !== "direct") return;
    const promises = this.store.list("direct", now, true).filter(t => t.timelineKey === threadTimeline(audience));
    const matches = promises.filter(t => threadMatches(t.description, query));
    const general = /什么|哪[些个]|以前.*(?:承诺|约定)(?:呢|了吗)?[?？]?$/u.test(query);
    for (const t of matches.length || !general ? matches : promises) {
      const record = this.history(t.threadId, audience);
      if (!record) continue;
      const latest = record.transitions.filter(step => step.evidenceId &&
        (step.toStatus === "abandoned" || step.toStatus === "resolved")).at(-1);
      const first = record.transitions[0]?.evidenceId;
      const quote = (id?: string | null) => {
        const ref = record.sources.find(item => item.evidenceId === id);
        if (!ref) return;
        const time = ref.storyTime ? "剧情时间 " + ref.storyTime : ref.occurredAt;
        return time + " " + this.person(ref.actorId) + "原话 " + JSON.stringify(boundedDialogueExcerpt(ref.content, 160));
      };
      return [quote(first), latest?.evidenceId !== first && latest && latest.createdAt + " " + latest.reason + " " + quote(latest.evidenceId)]
        .filter(Boolean).join(" → ");
    }
  }
}
