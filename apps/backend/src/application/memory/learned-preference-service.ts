import { adjacentTopicAnchors } from "../../domain/memory-query-tokens.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { directAudience, type ExperienceAudience } from "../../domain/experience-visibility.js";
import {
  preferenceSentence, preferenceStatements, preferenceValue, type PreferenceAuthorityProjection, expressesPreference, independentSources,
  lastingPreferenceChange, preferenceConflicts, preferenceKey, preferenceProposalSchema, preferenceSubject, preferenceTopic,
  type InteractionSource, type LearnedPreference, type PreferenceProposal,
} from "../../domain/learned-preference.js";
import { LearnedPreferenceStore } from "../../storage/memory/learned-preference-store.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";

function supported(p: LearnedPreference, sources: InteractionSource[], card: PreferenceAuthorityProjection) {
  const topic = preferenceTopic(p.canonicalKey);
  if (sources.length !== p.sourceEvidenceIds.length || !preferenceKey(p.description).includes(topic) ||
      card.veto(p) || sources.some(s => s.scopeKey !== p.scopeKey)) return false;
  if (p.subjectId !== "shared") return independentSources(sources) && sources.every(source =>
    source.actorId === p.subjectId && expressesPreference(source.content, topic) &&
    !preferenceConflicts(p.description, topic, source.content));
  // 旧版本可能还附有只谈到对方或共同经历的原件。重算本人表态，不改锁和原始依据。
  const direction = preferenceValue(p.description);
  if (direction === "waning") return false;
  const support: InteractionSource[] = [];
  for (const s of sources) {
    if (s.actorId !== p.roleId && s.actorId !== "player") return false;
    const lines = [...preferenceStatements(s.content, topic, true)];
    if (!lines.length) continue;
    if (lines.some(line => preferenceValue(line) !== direction)) return false;
    support.push(s);
  }
  return independentSources(support) && [p.roleId, "player"].every(id => support.some(s => s.actorId === id));
}

export class LearnedPreferenceService {
  private readonly store: LearnedPreferenceStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.store = new LearnedPreferenceStore(db, roleId);
  }

  /** 巩固与反思只提交候选。作用域、独立事件和原件归属全部由宿主从库内重取。 */
  propose(input: PreferenceProposal, now: string, audience?: ExperienceAudience) {
    const proposal = preferenceProposalSchema.parse(input);
    const subjectId = preferenceSubject(proposal.subjectId, this.roleId);
    const topic = preferenceTopic(proposal.canonicalKey);
    const attribute = preferenceKey(proposal.canonicalKey.split(/[:：/]/u).slice(0, -1).join(""));
    const canonicalKey = attribute ? attribute + ":" + topic : topic;
    if (!subjectId || !topic || !preferenceKey(proposal.description).includes(topic)) return;
    return this.db.transaction(() => {
      const ids = [...new Set(proposal.sourceEvidenceIds)];
      const originals = interactionSources(this.db, this.roleId, ids, audience);
      const shared = subjectId === "shared";
      if (!originals.length || originals.length !== ids.length || originals.some(item =>
        item.scopeKey !== originals[0]!.scopeKey || (shared ?
          item.actorId !== "player" && item.actorId !== this.roleId : item.actorId !== subjectId))) return;
      const statements = originals.flatMap(s => {
        const line = preferenceSentence(s.content, topic, shared);
        return line ? [{ ...s, line }] : [];
      });
      if (!statements.length || !shared && statements.length !== originals.length) return;
      const key = { subjectId, canonicalKey, scopeKey: originals[0]!.scopeKey };
      const current = this.store.find(key);
      if (current?.status === "locked") return current;
      // 已关闭版本的旧原话不能再次触发改口。以原件时间而非整理任务到达顺序判定新方向。
      const fresh=statements.filter(s=>!current || !current.sourceEvidenceIds.includes(s.evidenceId) &&
        !this.store.alreadyRetired(current.preferenceId,s.evidenceId)).sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt));
      const latest=fresh.at(-1);
      if (!latest) return current;
      const direction = preferenceValue(latest.line);
      let lastCounter=-1;
      fresh.forEach((s,i)=>{ if (preferenceValue(s.line)!==direction) lastCounter=i; });
      // 一方改口后，另一方仍喜欢也不能把先前的共同依据拼回来。
      const changed = current && preferenceValue(current.description) !== direction;
      const reversal = changed ? latest : shared ? fresh[lastCounter] : undefined;
      const reset = !!current && !!reversal;
      if (reset && interactionSources(this.db, this.roleId, current.sourceEvidenceIds)
        .some(s => (!shared || s.actorId === reversal.actorId) && s.occurredAt > reversal.occurredAt)) return current;
      const support=fresh.slice(lastCounter+1).map(s=>s.evidenceId);
      const combined=[...new Set([...(reset?[]:current?.sourceEvidenceIds ?? []),...support])];
      if (this.store.suppressed(key,combined) || this.store.suppressed(key,ids)) return;
      const suggested = preferenceSentence(proposal.description, topic, shared) ?? proposal.description;
      const description = preferenceValue(suggested) === direction ? suggested :
        direction==="sugar_free" ? topic+"改为无糖" : latest.line.slice(0,240);
      const record: LearnedPreference = {
        ...key, preferenceId:current?.preferenceId ?? randomUUID(), roleId:this.roleId, status:"candidate",
        revision:current?.revision ?? 1, updatedAt:now, sourceEvidenceIds:support,
        description:!reset && current ? current.description : description,
        confidence:!reset && current ? current.confidence : proposal.confidence,
      };
      this.store.saveCandidate(record, now,reset);
      const saved = this.store.get(record.preferenceId)!;
      const sources = interactionSources(this.db, this.roleId, saved.sourceEvidenceIds, audience);
      if (!supported(saved, sources, this.store.authority())) return saved;
      if (this.store.suppressed(saved, saved.sourceEvidenceIds)) return;
      return this.store.setStatus(saved, "active", now);
    }).immediate();
  }

  /** 已知主题的改口按本轮原话立即重学，不等待下一次后台整理。新主题仍由整理流程提出。 */
  capture(windowId:string,executionId:string,now:string) {
    const items=this.store.relearnable();
    if (!items.length) return;
    const ids=this.db.prepare(`SELECT r.evidence_id FROM messages m JOIN experience_references r ON r.source_id=m.message_id
      WHERE r.role_id=? AND r.scope_kind='direct' AND r.scope_id=? AND r.story_time IS NULL
        AND ((r.actor_id='player' AND m.sender='user' AND m.processed_by_execution_id=?)
          OR (r.actor_id=? AND m.sender='assistant' AND m.execution_id=?)) ORDER BY m.sequence`)
      .pluck().all(this.roleId,windowId,executionId,this.roleId,executionId) as string[];
    const audience=directAudience(this.roleId,windowId,"scene");
    for (const source of interactionSources(this.db,this.roleId,ids,audience)) {
      for (const p of items) {
        const shared = p.subjectId === "shared";
        if (!shared && p.subjectId !== source.actorId) continue;
        const topic=preferenceTopic(p.canonicalKey);
        const line=preferenceSentence(source.content, topic, shared);
        if (!line || line.length>240 || line.length<2 || /[“”「」]|他说|她说|你说|别人|朋友|他们|她们|替你/u.test(line)) continue;
        if (preferenceValue(p.description) !== preferenceValue(line) && !lastingPreferenceChange(line, shared)) continue;
        this.propose({subjectId:p.subjectId,canonicalKey:p.canonicalKey,description:line,confidence:p.confidence,
          sourceEvidenceIds:[source.evidenceId]},now,audience);
      }
    }
  }

  invalidate(id: string, now: string) {
    const p = this.store.get(id);
    if (p?.status === "active") this.store.setStatus(p, "candidate", now);
  }

  /** 管理视图保留锁定项；原件撤回或作者改卡时不改锁，模型视图仍要重新过门禁。 */
  list(audience?: ExperienceAudience) {
    const scope = audience?.scope.kind === "room" ? "room:" + audience.scope.roomId : "direct";
    const items = this.store.list(audience ? scope : undefined);
    if (!items.length) return [];
    const allowed = audience ?? directAudience(this.roleId, "", "scene");
    const all = interactionSources(this.db, this.roleId, items.flatMap(p => p.sourceEvidenceIds), allowed);
    const byId = new Map(all.map(source => [source.evidenceId, source]));
    const card = this.store.authority();
    return items.flatMap(p => {
      const refs = p.sourceEvidenceIds.flatMap(id => byId.get(id) ?? []);
      const effective = supported(p, refs, card) && !this.store.suppressed(p, p.sourceEvidenceIds);
      if (!effective && (audience || p.status !== "locked")) return [];
      // 锁定只保护用户的选择。来源撤销后，即使是管理接口也不能从键名和文案读回旧内容。
      const redact = refs.length !== p.sourceEvidenceIds.length;
      const sources = refs.map(({ evidenceId, occurredAt, actorId, content }) => ({
        evidenceId, occurredAt, actorId, excerpt: content.slice(0, 160),
      }));
      return [{
        ...p, ...(redact && { canonicalKey: "", description: "原始依据已变化的相处偏好" }),
        sourceEvidenceIds: sources.map(s => s.evidenceId), sources, effective, locked: p.status === "locked",
      }];
    });
  }

  /** 先核对权限和原件，再按原话中的对象选取。锁定保护记录，不能让无关话题常驻。 */
  relevant(audience: ExperienceAudience, query: string) {
    const text = preferenceKey(query);
    if (!text) return [];
    const anchors = adjacentTopicAnchors(query);
    return this.list(audience).filter(pref => {
      const key=preferenceTopic(pref.canonicalKey);
      if (pref.subjectId==="player" && expressesPreference(query,key) &&
          preferenceConflicts(pref.description,key,query)) return false;
      if (pref.subjectId === "shared" && [...preferenceStatements(query, key, true)]
        .some(line => preferenceValue(line) !== preferenceValue(pref.description))) return false;
      if (audience.scope.kind !== "room" || pref.subjectId !== "shared") return true;
      // 群聊中“双方”不能把旁人的口味说成玩家与本席的共同偏好。
      const authors = new Set(pref.sources.map(source => source.actorId));
      return authors.size === 2 && authors.has("player") && authors.has(this.roleId);
    }).map(pref => {
      const topic = preferenceTopic(pref.canonicalKey);
      const attribute = pref.canonicalKey.split(":").slice(0, -1).join("");
      // 同等命中保留库中锁定、置信度和修订顺序。
      const score = topic.length >= 2 && text.includes(topic) ? 3 :
        [...anchors].some(word => topic.includes(word)) ? 2 :
        attribute.length >= 2 && anchors.has(attribute) ? 1 : 0;
      return { pref, score };
    }).filter(item => item.score).sort((a, b) => b.score - a.score)
      .slice(0, 2).map(item => item.pref);
  }

  manage(id: string, expectedRevision: number, action: "lock" | "unlock" | "delete", now: string) {
    return this.db.transaction(() => {
      const p = this.store.get(id);
      if (!p) throw new AppError(404, "PREFERENCE_NOT_FOUND", "找不到这条相处偏好");
      if (p.revision !== expectedRevision || p.status === "deleted")
        throw new AppError(409, "PREFERENCE_REVISION_CONFLICT", "相处偏好已更新，请刷新后重试", { actualRevision: p.revision });
      if (action === "delete") {
        const deleted = this.store.setStatus(p, "deleted", now);
        this.store.suppress(p, now);
        return { preferenceId: id, revision: deleted.revision, status: deleted.status };
      }
      if (p.status !== (action === "lock" ? "active" : "locked"))
        throw new AppError(409, "PREFERENCE_STATE_CONFLICT", "当前状态无法执行此操作");
      const valid = supported(p, interactionSources(this.db, this.roleId, p.sourceEvidenceIds), this.store.authority());
      if (action === "lock" && !valid) throw new AppError(409, "PREFERENCE_SOURCE_CHANGED", "偏好依据已变化，请刷新后重试");
      const updated = this.store.setStatus(p, action === "lock" ? "locked" : valid ? "active" : "candidate", now);
      return { preferenceId: id, revision: updated.revision, status: updated.status };
    }).immediate();
  }
}
