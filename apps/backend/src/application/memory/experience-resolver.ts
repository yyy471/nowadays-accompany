import { createHash } from "node:crypto";
import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";
import type { MemoryDelivery, ModelMessage } from "../../domain/model.js";
import { savedMemoryReads } from "./memory-read-projection.js";
import type { RecallBrief } from "../../domain/conversation.js";
import type { MemoryFactVersion } from "../../domain/memory-fact.js";
import { MemoryFactStore } from "../../storage/memory/memory-fact-store.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { ExperienceReference } from "../../domain/experience-reference.js";
import { messageSource, roomSource } from "../../domain/prompt-budget.js";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";

type Target = { type: string; id: string };

/** 宿主决定听众。手工管理和私人整理可以核对原件，公开输出必须对每一项依据都有原文披露权。 */
export class ExperienceResolver {
  private readonly refs: ExperienceReferenceStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly audience?: ExperienceAudience) {
    this.refs = new ExperienceReferenceStore(db);
  }

  private permits(ref: ExperienceReference): boolean {
    const rights = experiencePermission(ref, this.audience ?? {
      actorId: this.roleId, scope: ref.scope, presentIds: [], recipientIds: [],
    });
    return this.audience ? rights.disclosure === "verbatim" : rights.mayUsePrivately;
  }

  evidence(id: string): boolean {
    const ref = this.refs.get(this.roleId, id);
    if (ref) return this.permits(ref);
    // v1 可能只有旧工具回执。缺失原件、旧群房或互聊参与信息一律不能授权。
    return !this.audience && !!this.db.prepare(`SELECT 1 FROM evidence_records
      WHERE role_id=? AND evidence_id=? AND source_kind='tool_result'`).get(this.roleId, id);
  }

  allowed(targets: readonly Target[], currentOnly = true, inspect = false, links = this.refs.links(this.roleId, targets)): Set<string> {
    const result = new Set<string>();
    if (!targets.length || this.audience && this.audience.actorId !== this.roleId) return result;
    const shared = this.audience?.scope.kind === "room" || this.audience?.scope.kind === "exchange";
    const keys = JSON.stringify(targets.map(({type, id}) => [type, id]));
    // 检查缺失的原件要从旧关联表出发，不能仅检查成功建锚的那部分。
    const denied = new Set(this.db.prepare(`WITH requested(kind,id) AS (
        SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)
      ), contributors(kind,id,event_id) AS (
        SELECT kind,id,id FROM requested WHERE kind='event'
        UNION ALL SELECT kind,id,event_id FROM requested JOIN memory_events ON refined_summary_id=id WHERE kind='daily_summary'
        UNION ALL SELECT kind,id,event_id FROM requested JOIN diary_events ON diary_id=id WHERE kind='diary'
      )
      SELECT target_kind||':'||target_id FROM memory_derivation_invalidations
        WHERE role_id=? AND ? AND reason='correction_dependency'
      UNION SELECT c.kind||':'||c.id FROM contributors c JOIN memory_event_sources s USING(event_id)
        JOIN evidence_records e USING(evidence_id) LEFT JOIN experience_references r USING(evidence_id)
        WHERE e.role_id=? AND r.evidence_id IS NULL AND (e.source_kind<>'tool_result' OR ?)
      UNION SELECT d.target_kind||':'||d.target_id FROM requested q
        JOIN experience_derivations d ON d.target_kind=q.kind AND d.target_id=q.id
        JOIN memory_fact_sources fs USING(evidence_id) JOIN memory_fact_versions f USING(fact_version_id)
        WHERE f.role_id=? AND ? AND f.status IN ('superseded','revoked')`)
      .pluck().all(keys, this.roleId, inspect && !this.audience ? 0 : 1, this.roleId,
        this.audience ? 1 : 0, this.roleId, currentOnly ? 1 : 0) as string[]);
    for (const {type, id} of targets) {
      const key = type + ":" + id;
      if (denied.has(key) || shared && type === "diary") continue;
      const refs = links.get(key) ?? [];
      if (!refs.length && shared) continue;
      if (refs.every(ref => this.permits(ref))) result.add(key);
    }
    return result;
  }

  canRead(type: string, id: string, currentOnly = true): boolean {
    return this.allowed([{type, id}], currentOnly).has(type + ":" + id);
  }

  require(type: string, id: string): void {
    if (type === "evidence" ? this.evidence(id) :
      this.allowed([{type, id}], !!this.audience, !this.audience).has(type + ":" + id)) return;
    throw new AppError(404, "MEMORY_EVIDENCE_NOT_VISIBLE", "原件已失效或不在本次可见范围");
  }

  /** 历史回执不是授权凭证。查证后等待其他工具时，原件或对应的事实版本仍可能失效。 */
  canReplay(name: string, result: Record<string, unknown> | undefined,
    reads: readonly MemoryDelivery[], now: string): boolean {
    const targets = reads.length ? reads : savedMemoryReads(name, result);
    if (targets.length) {
      const allowed = this.allowed(targets);
      if (targets.some(item => !allowed.has(item.type + ":" + item.id) || !this.fresh(item))) return false;
    }
    if (!result) return true;
    if (typeof result.evidenceId === "string" && !this.evidence(result.evidenceId)) return false;
    if (result.action === "summary_evidence" && Array.isArray(result.items) &&
        result.items.some(item => typeof item?.evidenceId !== "string" || !this.evidence(item.evidenceId))) return false;
    if (result.version !== undefined && (result.action === "event" || result.action === "summary")) {
      const query = result.action === "event" ? "SELECT version FROM memory_events WHERE role_id=? AND event_id=?" :
        "SELECT version FROM daily_summaries WHERE role_id=? AND summary_id=?";
      if (this.db.prepare(query).pluck().get(this.roleId, result.eventId ?? result.summaryId) !== result.version) return false;
    }
    if (Array.isArray(result.facts) && result.facts.length) {
      const story = this.audience?.storyTime;
      if (story !== undefined && !story.trim()) return false;
      const current = new MemoryFactStore(this.db, this.roleId).current(story === undefined ?
        {timeDomain: "real_utc", at: now} : {timeDomain: "story", at: story}, this.audience);
      if (result.facts.some(f => !current.some(item => item.factVersionId === f?.factVersionId &&
          item.value === f.value && item.sourceEvidenceIds.length === f.sourceEvidenceIds?.length))) return false;
    }
    return true;
  }

  private fresh(item: MemoryDelivery) {
    if (!item.retrievalId) return true;
    return !this.db.prepare(`SELECT 1 FROM memory_search_documents d JOIN retrieval_queries q ON q.role_id=d.role_id
      WHERE q.role_id=? AND q.retrieval_id=? AND d.record_type=? AND d.record_id=? AND d.updated_at>q.created_at`)
      .get(this.roleId, item.retrievalId, item.type, item.id);
  }

  projectMessages(messages: readonly ModelMessage[], now: string): ModelMessage[] {
    return messages.map(message => {
      if (message.role !== "tool" || !message.toolName?.startsWith("memory_") && !message.source?.memoryReads?.length)
        return message;
      let result: Record<string, unknown> | undefined;
      try { result = JSON.parse(message.content)?.result; } catch { /* 旧版截断回执只按原始交付编号校验。 */ }
      if (this.canReplay(message.toolName ?? "", result, message.source?.memoryReads ?? [], now)) return message;
      return {...message, source: {...message.source, memoryReads: []},
        content: JSON.stringify({status: "failed", diagnosticCode: "MEMORY_EVIDENCE_NOT_VISIBLE", result: null})};
    });
  }

  /** 并发召回先于场景冻结时，剧情事实须等本轮坐标确定后再取，不能回退到现实日期。 */
  prompt(recall: {briefs: readonly RecallBrief[]; facts?: readonly MemoryFactVersion[]; factSearch?: string}, now: string) {
    const links = this.refs.links(this.roleId, recall.briefs);
    const allowed = this.allowed(recall.briefs, true, false, links);
    const recallBriefs = recall.briefs.flatMap(brief => {
      const key = brief.type + ":" + brief.id;
      if (!allowed.has(key) || !this.fresh(brief)) return [];
      // 引用了同一原件的记忆还可能含有独立的感受或进展。只将原文摘录认作该原件的副本。
      const hash = createHash("sha256").update(brief.snippet).digest("hex");
      const evidenceIds = links.get(key)?.filter(ref => ref.contentHash === hash)
        .map(ref => ref.scope.kind === "direct" ? messageSource(ref.sourceId)
          : ref.scope.kind === "room" ? roomSource(ref.sourceId) : ref.evidenceId);
      return [evidenceIds?.length ? { ...brief, evidenceIds } : brief];
    });
    const ids = new Set(recall.facts?.map(f => f.factVersionId));
    const store = new MemoryFactStore(this.db, this.roleId);
    const story = this.audience?.storyTime;
    const tokens = story && recall.factSearch ? memoryQueryTokens(recall.factSearch, "auto") : [];
    const facts = story !== undefined
      ? (tokens.length ? store.matching({timeDomain:"story", at:story}, tokens, 6, this.audience) : [])
      : ids.size ? store.current({timeDomain: "real_utc", at: now}, this.audience).filter(f => ids.has(f.factVersionId)) : [];
    const memoryFacts = facts.map(f => `[${f.modality}] ${f.subjectId} · ${f.predicate} · ${f.value.slice(0, 400)}`);
    return {recallBriefs, memoryFacts};
  }

  /** 按来源集合去掉同一次摘要的重复副本，不按向量、姓名或相似文本合并不同事件。 */
  select<T extends Target & { title: string; body: string }>(items: readonly T[], limit: number, inspect = false): T[] {
    const links = this.refs.links(this.roleId, items);
    const visible = this.allowed(items, true, inspect, links);
    const seen = new Set<string>();
    const represented = new Set<string>();
    const selected: T[] = [];
    const related: T[] = [];
    for (const item of items) {
      const key = item.type + ":" + item.id;
      if (!visible.has(key)) continue;
      const refs = links.get(key);
      const source = refs ? JSON.stringify(refs.map(ref => ref.evidenceId).sort()) : key;
      const signature = JSON.stringify([source, item.title.trim(), item.body.trim()]);
      if (seen.has(signature)) continue;
      seen.add(signature);
      (represented.has(source) ? related : selected).push(item);
      represented.add(source);
      if (selected.length >= limit) break;
    }
    return selected.concat(related).slice(0, limit);
  }
}
