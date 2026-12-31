import { atOrBeforeStory } from "../../domain/experience-clock.js";
import { createHash } from "node:crypto";
import { memoryQueryTokens } from "../../domain/memory-query-tokens.js";
import type { MemoryDelivery, ModelMessage } from "../../domain/model.js";
import { diaryOrigin, savedMemoryReads } from "./memory-read-projection.js";
import { diaryFileMatches } from "./diary-write-recovery.js";
import type { RecallBrief } from "../../domain/conversation.js";
import type { MemoryFactVersion } from "../../domain/memory-fact.js";
import { MemoryFactStore } from "../../storage/memory/memory-fact-store.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { PLAYER_ID, roomExperienceLabel, type ExperienceReference } from "../../domain/experience-reference.js";
import { messageSource, roomSource } from "../../domain/prompt-budget.js";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";

type Target = { type: string; id: string };

function eventOrigin(refs: readonly ExperienceReference[], platforms: ReadonlyMap<string, string>,
  hash: string): RecallBrief["origin"] {
  const labels = new Set<string>();
  for (const ref of refs) {
    if (ref.scope.kind === "room") labels.add(roomExperienceLabel(ref.scope.channel));
    else if (ref.scope.kind === "exchange") labels.add("角色间私聊");
    else if (ref.scope.kind === "autonomy") labels.add("独处经历");
    else {
      const platform = platforms.get(ref.sourceId);
      if (!platform || !ref.actorId) return;
      const channel = platform === "qq" ? "QQ私信" : ref.scope.channel === "phone" ? "手机消息" : "现场";
      labels.add((ref.actorId === PLAYER_ID ? "用户" : "角色") + "·" + channel);
    }
  }
  if (!labels.size) return;
  const label = [...labels].join("、");
  // 只给单一且逐字相同的直聊原件标发言人。转述、拼接或整理后的摘要保留渠道，不推断叙述人。
  const [only] = refs;
  if (refs.length === 1 && only?.scope.kind === "direct" && only.contentHash === hash) {
    return { label, speaker: only.actorId === PLAYER_ID ? "user" : "assistant" };
  }
  return { label };
}

// 摘要和事实可能汇总多种渠道。只有全部来源都是群聊时才给整条结论标记群聊出处。
function roomOrigin(refs: readonly ExperienceReference[]): RecallBrief["origin"] {
  if (!refs.length || refs.some(ref => ref.scope.kind !== "room")) return;
  const labels = refs.flatMap(ref => ref.scope.kind === "room" ? roomExperienceLabel(ref.scope.channel) : []);
  return { label: [...new Set(labels)].join("、") };
}

/** 宿主决定听众。手工管理和私人整理可以核对原件，公开输出必须对每一项依据都有原文披露权。 */
export class ExperienceResolver {
  private readonly refs: ExperienceReferenceStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string, private readonly audience?: ExperienceAudience,
    private readonly workspaceDir?: string) {
    this.refs = new ExperienceReferenceStore(db);
  }

  private permits(ref: ExperienceReference): boolean {
    if (this.db.prepare("SELECT 1 FROM autonomy_evidence_policy WHERE role_id=? AND evidence_id=? AND disposition='excluded'")
      .get(this.roleId,ref.evidenceId)) return false;
    if (!atOrBeforeStory(ref.storyTime,this.audience?.storyTime)) return false;
    const rights = experiencePermission(ref, this.audience ?? {
      actorId: this.roleId, scope: ref.scope, presentIds: [], recipientIds: [],
    });
    return this.audience ? rights.disclosure === "verbatim" : rights.mayUsePrivately;
  }

  evidence(id: string): boolean {
    const ref = this.refs.get(this.roleId, id);
    if (!ref && this.db.prepare("SELECT 1 FROM autonomy_evidence_policy WHERE role_id=? AND evidence_id=? AND disposition='excluded'")
      .get(this.roleId,id)) return false;
    if (ref) return this.permits(ref);
    // v1 可能只有旧工具回执。缺失原件、旧群房或互聊参与信息一律不能授权。
    return !this.audience && !!this.db.prepare(`SELECT 1 FROM evidence_records
      WHERE role_id=? AND evidence_id=? AND source_kind='tool_result'`).get(this.roleId, id);
  }

  allowed(targets: readonly Target[], currentOnly = true, inspect = false, links = this.refs.links(this.roleId, targets)): Set<string> {
    const result = new Set<string>();
    if (!targets.length || this.audience && this.audience.actorId !== this.roleId) return result;
    const shared = this.audience?.scope.kind === "room" || this.audience?.scope.kind === "exchange";
    // 日记常常没有事件依据。即使引用的是大家听过的事，写下的感受也仍是私人的。
    const privateDiary = !this.audience || !shared && [...this.audience.presentIds, ...this.audience.recipientIds]
      .every(id => id === this.roleId || id === PLAYER_ID);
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
      if (denied.has(key) || !privateDiary && type === "diary") continue;
      const refs = links.get(key) ?? [];
      if (!refs.length && shared) continue;
      if (refs.every(ref => this.permits(ref))) result.add(key);
    }
    return result;
  }

  canRead(type: string, id: string, currentOnly = true): boolean {
    return this.allowed([{type, id}], currentOnly).has(type + ":" + id) &&
      (type !== "diary" || this.matchesDiaryVersion(id));
  }

  /** 搜索索引和旧工具回执只能定位日记。交付前核对当下版本，文件手改不一定已同步到库。 */
  matchesDiaryVersion(id: string, hash?: string) {
    const row = this.db.prepare(`SELECT relative_path path, content_hash hash, length(CAST(content AS BLOB)) bytes
      FROM diaries WHERE role_id=? AND diary_id=?`).get(this.roleId, id) as
      { path: string; hash: string; bytes: number } | undefined;
    if (!row || hash !== undefined && row.hash !== hash) return false;
    return this.workspaceDir === undefined || diaryFileMatches(this.workspaceDir, row.path, row.hash, row.bytes);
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
    // 旧搜索回执没有正文哈希。检索与编辑同毫秒时无法依赖时间顺序，只接受能逐字确认的完整短篇。
    const legacy = targets.filter(read => read.type === "diary" && read.retrievalId && !read.diaryHash);
    if (legacy.length && (name === "memory_query" || name === "memory_search")) {
      const current = this.db.prepare(`SELECT d.title, d.body, d.updated_at=q.created_at ambiguous
        FROM memory_search_documents d JOIN retrieval_queries q ON q.role_id=d.role_id
        WHERE d.role_id=? AND d.record_type='diary' AND d.record_id=? AND q.retrieval_id=?`);
      for (const read of legacy) {
        const row = current.get(this.roleId, read.id, read.retrievalId) as { title: string; body: string; ambiguous: number } | undefined;
        if (!row) return false;
        if (!row.ambiguous) continue;
        const item = Array.isArray(result?.items) && result.items.find(i => i?.type === "diary" && i.id === read.id);
        if (!item || item.title !== row.title || item.snippet !== row.body.replace(/\s+/gu, " ").trim()) return false;
      }
    }
    // 旧直读回执可能没有版本。完整可定位的摘录按码点核对，缺标识的截断副本不可重播。
    if ((name === "memory_query" || name === "memory_diary") && targets.some(read =>
        read.type === "diary" && !read.retrievalId && !read.diaryHash)) {
      const start = result?.fromChar;
      if (!result || typeof result.content !== "string" || typeof start !== "number" ||
          !Number.isSafeInteger(start) || start < 0 || targets.length !== 1 || result.diaryId !== targets[0]?.id) return false;
      const body = this.db.prepare("SELECT content FROM diaries WHERE role_id=? AND diary_id=?")
        .pluck().get(this.roleId, result.diaryId) as string | undefined;
      const chars = Array.from(body ?? "");
      if (!body || chars.length !== result.totalChars || chars.slice(start, start + Array.from(result.content).length).join("") !== result.content)
        return false;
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
          item.value === f.value && Array.isArray(f.sourceEvidenceIds) && item.sourceEvidenceIds.length === f.sourceEvidenceIds.length &&
          item.sourceEvidenceIds.every(id => f.sourceEvidenceIds.includes(id))))) return false;
    }
    return true;
  }

  private fresh(item: MemoryDelivery) {
    if (item.type === "diary" && !this.matchesDiaryVersion(item.id, item.diaryHash)) return false;
    if (!item.retrievalId) return true;
    return !this.db.prepare(`SELECT 1 FROM memory_search_documents d JOIN retrieval_queries q ON q.role_id=d.role_id
      WHERE q.role_id=? AND q.retrieval_id=? AND d.record_type=? AND d.record_id=? AND d.updated_at>q.created_at`)
      .get(this.roleId, item.retrievalId, item.type, item.id);
  }

  private platforms(links: Map<string, ExperienceReference[]>, allowed?: ReadonlySet<string>) {
    const sources = [...links].flatMap(([key, refs]) => key.startsWith("event:") && (!allowed || allowed.has(key))
      ? refs.filter(ref => ref.scope.kind === "direct").map(ref => ref.sourceId) : []);
    return this.refs.messagePlatforms(this.roleId, sources);
  }

  private factOrigins(facts: readonly MemoryFactVersion[]) {
    const labels = new Map<string, string>();
    if (!facts.length) return labels;
    const sources = this.refs.many(this.roleId, facts.flatMap(f => f.sourceEvidenceIds));
    for (const fact of facts) {
      const refs = fact.sourceEvidenceIds.flatMap(id => sources.get(id) ?? []);
      if (refs.length !== fact.sourceEvidenceIds.length) continue;
      const origin = roomOrigin(refs);
      if (origin) labels.set(fact.factVersionId, origin.label);
    }
    return labels;
  }

  /** 深查后同条概况会被去重，工具回执也须保留来源。只改本次投递的副本，原始回执及正文不变。 */
  private labelSources(result: Record<string, unknown>, reads: readonly MemoryDelivery[]) {
    let changed = false;
    if (Array.isArray(result.facts)) {
      const labels = this.factOrigins(result.facts);
      for (const fact of result.facts) {
        const label = labels.get(fact.factVersionId);
        if (!label) continue;
        fact.origin = label;
        changed = true;
      }
    }
    const search = result.action === "search" && Array.isArray(result.items);
    if (reads.some(read => read.type === "diary")) {
      if ((typeof result.diaryId === "string" || result.truncated === true) && typeof result.content === "string") {
        result.origin = diaryOrigin;
        changed = true;
      }
      if (Array.isArray(result.items)) for (const item of result.items) {
        if (item?.type !== "diary") continue;
        item.origin = diaryOrigin;
        changed = true;
      }
    }
    if (!search && result.action !== "event" && result.action !== "summary") return changed;
    const events = reads.filter(r => r.type === "event" || r.type === "daily_summary");
    if (!events.length) return changed;
    const links = this.refs.links(this.roleId, events);
    const platforms = this.platforms(links);
    for (const item of search ? result.items as Record<string, unknown>[] : [result]) {
      if (!item) continue;
      const type = search ? item.type : result.action === "summary" ? "daily_summary" : "event";
      if (type !== "daily_summary" && type !== "event") continue;
      const id = search ? item.id : type === "event" ? item.eventId : item.summaryId;
      const text = search ? item.snippet : item.summary;
      if (typeof id !== "string" || typeof text !== "string") continue;
      const refs = links.get(type + ":" + id);
      if (!refs) continue;
      const origin: RecallBrief["origin"] = type === "event"
        ? eventOrigin(refs, platforms, createHash("sha256").update(text).digest("hex")) : roomOrigin(refs);
      if (!origin) continue;
      item.origin = origin.label + (origin.speaker === "user" ? "。对方当时告诉你的原话，“我”指对方，内层引语按各自说话人。"
        : origin.speaker === "assistant" ? "。你当时说的原话。" : "。仅为依据来源。");
      changed = true;
    }
    return changed;
  }

  projectMessages(messages: readonly ModelMessage[], now: string): ModelMessage[] {
    return messages.map(message => {
      if (message.role !== "tool" || !message.toolName?.startsWith("memory_") && !message.source?.memoryReads?.length)
        return message;
      let payload: { result?: Record<string, unknown> } | undefined;
      try { payload = JSON.parse(message.content); } catch { /* 旧版截断回执只按原始交付编号校验。 */ }
      const result = payload?.result;
      const name = message.toolName ?? "";
      const reads = message.source?.memoryReads?.length ? message.source.memoryReads : savedMemoryReads(name, result);
      if (this.canReplay(name, result, reads, now)) {
        const changed = result && this.labelSources(result, reads);
        const stripHash = message.source?.memoryReads?.some(read => read.diaryHash);
        if (!changed && !stripHash) return message;
        return { ...message, ...(changed && { content: JSON.stringify(payload) }),
          ...(stripHash && { source: { ...message.source, memoryReads: reads.map(({ diaryHash: _hash, ...read }) => read) } }) };
      }
      return {...message, source: {...message.source, memoryReads: []},
        content: JSON.stringify({status: "failed", diagnosticCode: "MEMORY_EVIDENCE_NOT_VISIBLE", result: null})};
    });
  }

  /** 并发召回先于场景冻结时，剧情事实须等本轮坐标确定后再取，不能回退到现实日期。 */
  prompt(recall: {briefs: readonly RecallBrief[]; facts?: readonly MemoryFactVersion[]; factSearch?: string}, now: string) {
    const links = this.refs.links(this.roleId, recall.briefs);
    const allowed = this.allowed(recall.briefs, true, false, links);
    const platforms = this.platforms(links, allowed);
    const recallBriefs = recall.briefs.flatMap(({ origin: _origin, evidenceIds: _evidenceIds, ...brief }) => {
      const key = brief.type + ":" + brief.id;
      if (!allowed.has(key) || !this.fresh(brief)) return [];
      // 引用了同一原件的记忆还可能含有独立的感受或进展。只将原文摘录认作该原件的副本。
      const hash = createHash("sha256").update(brief.snippet).digest("hex");
      const evidenceIds = links.get(key)?.filter(ref => ref.contentHash === hash)
        .map(ref => ref.scope.kind === "direct" ? messageSource(ref.sourceId)
          : ref.scope.kind === "room" ? roomSource(ref.sourceId) : ref.evidenceId);
      const origin = brief.type === "event" ? eventOrigin(links.get(key) ?? [], platforms, hash)
        : brief.type === "daily_summary" ? roomOrigin(links.get(key) ?? []) : undefined;
      return [{ ...brief, ...(origin && { origin }), ...(evidenceIds?.length && { evidenceIds }) }];
    });
    const ids = new Set(recall.facts?.map(f => f.factVersionId));
    const store = new MemoryFactStore(this.db, this.roleId);
    const story = this.audience?.storyTime;
    const tokens = story && recall.factSearch ? memoryQueryTokens(recall.factSearch, "auto") : [];
    const facts = story !== undefined
      ? (tokens.length ? store.matching({timeDomain:"story", at:story}, tokens, 6, this.audience) : [])
      : ids.size ? store.current({timeDomain: "real_utc", at: now}, this.audience).filter(f => ids.has(f.factVersionId)) : [];
    const labels = this.factOrigins(facts);
    const memoryFacts = facts.map(f => {
      const label = labels.get(f.factVersionId);
      return `[${f.modality}]${label ? "〔来源 " + label + "〕" : ""} ${f.subjectId} · ${f.predicate} · ${f.value.slice(0, 400)}`;
    });
    return {recallBriefs, memoryFacts};
  }

  /** 按来源集合去掉同一次摘要的重复副本，不按向量、姓名或相似文本合并不同事件。 */
  select<T extends Target & { title: string; body: string }>(
    items: readonly T[], limit: number, inspect = false, accept?: (item: T) => boolean,
  ): T[] {
    const links = this.refs.links(this.roleId, items);
    const visible = this.allowed(items, true, inspect, links);
    const seen = new Set<string>();
    const represented = new Set<string>();
    const selected: T[] = [];
    const related: T[] = [];
    // 先排位与验权，再核对少量候选。坏档可以让位给后项，整批丢失时也不扫描全部日记文件。
    let diaryChecks = limit * 2;
    for (const item of items) {
      const key = item.type + ":" + item.id;
      if (!visible.has(key)) continue;
      if (item.type === "diary" && (diaryChecks-- <= 0 ||
          !this.matchesDiaryVersion(item.id, createHash("sha256").update(item.body).digest("hex")))) continue;
      const refs = links.get(key);
      const source = refs ? JSON.stringify(refs.map(ref => ref.evidenceId).sort()) : key;
      const signature = JSON.stringify([source, item.title.trim(), item.body.trim()]);
      // 先核验听众、撤回和重复项。不可见材料不占任何检索名额。
      if (seen.has(signature) || (accept && !accept(item))) continue;
      seen.add(signature);
      (represented.has(source) ? related : selected).push(item);
      represented.add(source);
      if (selected.length >= limit) break;
    }
    return selected.concat(related).slice(0, limit);
  }
}
