import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { experiencePermission, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { compareFactTime, factTime, isFactValidAt, memoryDecisionSchema, type FactAuthority, type FactCandidate, type FactQuery,
  type MemoryDecision, type MemoryFactVersion } from "../../domain/memory-fact.js";
import type { NextSegment } from "./memory-store-types.js";
import { outcomeEvidence } from "./memory-outcome-evidence.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";

const selection = `SELECT f.fact_version_id factVersionId, f.role_id roleId, f.subject_id subjectId, f.predicate,
  f.object_id objectId, f.value, f.scope_key scopeKey, f.cardinality, f.time_domain timeDomain, f.modality,
  f.valid_from validFrom, f.valid_to validTo, f.recorded_from recordedFrom, f.recorded_to recordedTo,
  f.confidence, f.status, f.locked, f.authority,
  (SELECT json_group_array(evidence_id) FROM memory_fact_sources WHERE fact_version_id=f.fact_version_id) sources
  FROM memory_fact_versions f WHERE f.role_id=?`;

type FactRow = Omit<MemoryFactVersion, "objectId" | "validTo" | "recordedTo" | "locked" | "sourceEvidenceIds"> &
  { objectId: string | null; validTo: string | null; recordedTo: string | null; locked: number; sources: string };

function version({ sources, locked, objectId, validTo, recordedTo, ...row }: FactRow): MemoryFactVersion {
  return { ...row, locked: !!locked, ...(objectId && {objectId}), ...(validTo && {validTo}), ...(recordedTo && {recordedTo}),
    sourceEvidenceIds: JSON.parse(sources) };
}

function overlap(a: FactCandidate, b: FactCandidate): boolean {
  const aEndsAfterB = !a.validTo || (() => {
    const cmp = compareFactTime(a.timeDomain, b.validFrom, a.validTo);
    return cmp === null || cmp < 0;
  })();
  const bEndsAfterA = !b.validTo || (() => {
    const cmp = compareFactTime(a.timeDomain, a.validFrom, b.validTo);
    return cmp === null || cmp < 0;
  })();
  return aEndsAfterB && bEndsAfterA;
}

export class MemoryFactStore {
  private readonly refs: ExperienceReferenceStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string) {
    this.refs = new ExperienceReferenceStore(db);
  }

  get(id: string): MemoryFactVersion | undefined {
    const row = this.db.prepare(selection + " AND fact_version_id=?").get(this.roleId, id) as FactRow | undefined;
    return row && version(row);
  }

  /** 仅供历史审计。对模型投影必须用 current，同时校验原件与实际听众。 */
  history(subjectId: string, predicate: string): MemoryFactVersion[] {
    return (this.db.prepare(selection + " AND subject_id=? AND predicate=? ORDER BY recorded_from,f.rowid")
      .all(this.roleId, subjectId, predicate) as FactRow[]).map(version);
  }

  /** 模型不能把昵称当作身份映射。没有原件参与者编号时按本次证据集建立独立的待消歧身份。 */
  applyProposal(decision: MemoryDecision, now: string, segments?: readonly NextSegment[]): MemoryFactVersion | undefined {
    if (!("candidate" in decision)) return this.apply(decision, now);
    const c = decision.candidate;
    const sources = [...c.sourceEvidenceIds].sort();
    // 听闻不等于亲历，互聊参与者的复述不能证明玩家说过这句话。
    const originals = this.refs.many(this.roleId,sources);
    for (const ref of originals.values()) {
      if (ref.scope.kind==="exchange" && (c.modality!=="reported" || c.subjectId==="player")) return;
      if (c.subjectId==="player" && c.modality==="fact" && ref.actorId!==c.subjectId) return;
    }
    const basis = outcomeEvidence(this.db, this.roleId, sources, [], segments);
    // 角色的问题或复述不能单独证明玩家有此安排、当时处于某种状态。保留推测原有的模态。
    if (c.subjectId === "player" && ["fact", "plan", "transient"].includes(c.modality) && !basis.supportsPlayer(c.value)) return;
    // 必须在替换旧版本之前拒绝无据的完成断言。计划与转述保留其原有模态。
    if ((c.modality === "fact" || c.modality === "transient") &&
        (!basis.allows(c.value, c.predicate) || !basis.supportsPosition(c.value, c.subjectId))) return;
    const stable = this.db.prepare(`SELECT 1 FROM experience_participants p JOIN experience_references r USING(evidence_id)
      WHERE r.role_id=? AND p.participant_id=? AND p.evidence_id IN (SELECT value FROM json_each(?))`);
    const identify = (value: string) => stable.get(this.roleId, value, JSON.stringify(sources)) ? value :
      "unresolved:" + createHash("sha256").update(JSON.stringify([value,sources])).digest("hex");
    return this.apply({...decision, candidate: {...c, subjectId: identify(c.subjectId),
      ...(c.objectId && {objectId: identify(c.objectId)})}}, now);
  }

  matching(query: FactQuery, tokens: readonly string[], limit: number, audience?: ExperienceAudience) {
    return this.current(query, audience).filter(f =>
      !tokens.length || tokens.some(token => [f.subjectId, f.predicate, f.value, f.objectId].some(field =>
        field?.toLowerCase().includes(token.toLowerCase())))).slice(0, Math.min(limit, 6));
  }

  current(query: FactQuery, audience?: ExperienceAudience): MemoryFactVersion[] {
    const at = factTime(query.timeDomain, query.at);
    const recorded = query.recordedAt && factTime("real_utc", query.recordedAt);
    const isStory = query.timeDomain === "story";
    const params: string[] = [this.roleId, query.timeDomain];
    let where = " AND time_domain=?";
    if (!isStory) {
      where += " AND valid_from<=?";
      params.push(at);
    }
    if (recorded) {
      // 已关闭的认知在当时还不知道未来的改口。删除、来源撤回不走历史回放。
      where += " AND status IN ('active','superseded') AND recorded_from<=? AND (recorded_to IS NULL OR ?<recorded_to)";
      params.push(recorded, recorded);
    } else where += " AND status='active' AND recorded_to IS NULL";
    // 纠错会截断 valid_to。按当时的认知回查应使用原先记录的截止时间。
    const end = recorded ? "original_valid_to" : "valid_to";
    if (!isStory) {
      where += ` AND (${end} IS NULL OR ?<${end})`;
      params.push(at);
    }
    for (const [field, value] of [["scope_key",query.scopeKey],["subject_id",query.subjectId],["predicate",query.predicate]] as const) {
      if (value !== undefined) { where += " AND " + field + "=?"; params.push(value); }
    }
    const projection = recorded ? selection.replace("f.valid_to validTo", "f.original_valid_to validTo") : selection;
    const rawFacts = (this.db.prepare(projection + where + " ORDER BY locked DESC, recorded_from DESC, f.rowid DESC")
      .all(...params) as FactRow[]).map(version);
    const facts = isStory ? rawFacts.filter(f => isFactValidAt("story", f.validFrom, f.validTo, at)) : rawFacts;
    const links = this.refs.links(this.roleId, facts.map(f => ({ type: "fact", id: f.factVersionId })));
    return facts.flatMap(f => {
      const live = (links.get("fact:" + f.factVersionId) ?? []).filter(ref => ref.status !== "revoked");
      const available = live.filter(ref => {
        const rights = experiencePermission(ref, audience ?? { actorId: this.roleId, scope: ref.scope, presentIds: [], recipientIds: [] });
        return audience ? rights.disclosure === "verbatim" : rights.mayUsePrivately;
      });
      if (!available.length || live.length !== available.length) return [];
      return [{ ...f, sourceEvidenceIds: available.map(r => r.evidenceId) }];
    });
  }

  apply(input: MemoryDecision, now: string, authority: FactAuthority = "background"): MemoryFactVersion | undefined {
    const decision = memoryDecisionSchema.parse(input);
    const recorded = factTime("real_utc", now);
    return this.db.transaction(() => {
      if (decision.kind === "noop") return decision.matchedId ? this.get(decision.matchedId) : undefined;
      const previous = decision.kind === "add" ? undefined : this.get(decision.previousId);
      if (decision.kind !== "add" && !previous) throw Error("MEMORY_FACT_NOT_FOUND");
      const protect = (f: MemoryFactVersion) => {
        if (authority !== "user" && (f.locked || f.authority === "user")) throw Error("MEMORY_FACT_PROTECTED");
        if (f.recordedFrom > recorded || f.recordedTo || f.status === "revoked") throw Error("MEMORY_FACT_STALE");
      };
      if (previous) protect(previous);
      if (decision.kind === "delete") {
        this.db.prepare(`UPDATE memory_fact_versions SET status='revoked',recorded_to=?,reason=?,authority=? WHERE fact_version_id=?`)
          .run(recorded, decision.reason, authority, decision.previousId);
        return this.get(decision.previousId);
      }
      const c = decision.candidate;
      if (c.locked && authority !== "user") throw Error("MEMORY_FACT_LOCK_FORBIDDEN");
      c.validFrom = factTime(c.timeDomain, c.validFrom);
      if (c.validTo) c.validTo = factTime(c.timeDomain, c.validTo);
      const intervalCmp = c.validTo ? compareFactTime(c.timeDomain, c.validTo, c.validFrom) : null;
      if ((c.validTo && intervalCmp !== null && intervalCmp <= 0) || (c.modality === "transient" && !c.validTo)) {
        throw Error("MEMORY_FACT_INTERVAL_INVALID");
      }
      const sources = new Set(c.sourceEvidenceIds);
      if (sources.size !== c.sourceEvidenceIds.length) throw Error("MEMORY_FACT_DUPLICATE_SOURCE");
      for (const id of sources) {
        const ref = this.refs.get(this.roleId, id);
        if (!ref || !experiencePermission(ref, { actorId: this.roleId, scope: ref.scope, presentIds: [], recipientIds: [] }).mayKnow)
          throw Error("MEMORY_FACT_SOURCE_INVALID");
      }
      const sameKey = (f: MemoryFactVersion) => f.subjectId === c.subjectId && f.predicate === c.predicate &&
        f.scopeKey === c.scopeKey && f.timeDomain === c.timeDomain && f.modality === c.modality;
      if (previous && (!sameKey(previous) || previous.cardinality !== c.cardinality)) throw Error("MEMORY_FACT_IDENTITY_MISMATCH");
      const versions = this.history(c.subjectId, c.predicate);
      // 日期推移、同一段计划或转述都不能单独变成“已发生”的依据。
      if (authority === "background" && c.modality === "fact") {
        const tentative = new Set(versions.filter(f => f.timeDomain === c.timeDomain && f.scopeKey === c.scopeKey &&
          ["plan","speculation","reported","denial"].includes(f.modality)).flatMap(f => f.sourceEvidenceIds));
        if ([...sources].every(id => tentative.has(id))) throw Error("MEMORY_FACT_CONFIRMATION_REQUIRED");
      }
      const history = versions.filter(sameKey);
      const confirmed = ["fact","plan","transient"].includes(c.modality);
      for (const item of history) {
        const sameValue = item.value === c.value && item.objectId === c.objectId;
        if (item.status === "revoked" && sameValue && authority !== "user") throw Error("MEMORY_FACT_REVOKED");
        if (item.recordedTo || item.status === "revoked") continue;
        if (item.cardinality !== c.cardinality) throw Error("MEMORY_FACT_CARDINALITY_MISMATCH");
        const explicit = previous?.factVersionId === item.factVersionId;
        if (!explicit && (!overlap(c, item) || c.cardinality === "multiple" && !sameValue)) continue;
        const newIds = [...sources].filter(id => !item.sourceEvidenceIds.includes(id));
        if (sameValue && !newIds.length && authority !== "user") return item;
        protect(item);
        if (authority !== "user" && !newIds.length) throw Error("MEMORY_FACT_SOURCE_REUSED");
        const validFromCmp = compareFactTime(c.timeDomain, c.validFrom, item.validFrom);
        if (validFromCmp !== null && validFromCmp < 0 && authority !== "user") throw Error("MEMORY_FACT_STALE");
        if (sameValue && !explicit && authority !== "user") {
          // 支持同一结论的第二条独立证据只增加依据，不把模型自报的分数叠加。
          this.addSources(item.factVersionId, newIds);
          return this.get(item.factVersionId);
        }
        // 模型可把旧原件误标为改口时刻。现实单值冲突按本人新增原件核对先后，不能只看 validFrom。
        if (!sameValue && authority === "background" && confirmed && c.subjectId === "player" &&
            c.timeDomain === "real_utc" && c.cardinality === "single") {
          const latest = this.db.prepare(`SELECT e.evidence_id FROM evidence_records e JOIN experience_references r USING(evidence_id)
            WHERE e.role_id=? AND r.actor_id=? AND r.status<>'revoked'
            AND e.evidence_id IN (SELECT value FROM json_each(?))
            ORDER BY e.occurred_at DESC,e.role_sequence DESC LIMIT 1`)
            .pluck().get(this.roleId, c.subjectId, JSON.stringify([...item.sourceEvidenceIds, ...newIds])) as string | undefined;
          if (latest && item.sourceEvidenceIds.includes(latest)) throw Error("MEMORY_FACT_STALE");
        }
        const itemFrom = c.timeDomain === "story" ? factTime("story", item.validFrom) : item.validFrom;
        const itemTo = item.validTo && c.timeDomain === "story" ? factTime("story", item.validTo) : item.validTo;
        const endBeforeNew = itemTo !== undefined && (() => {
          const cmp = compareFactTime(c.timeDomain, itemTo, c.validFrom);
          return cmp !== null && cmp < 0;
        })();
        const newBeforeOld = (() => {
          const cmp = compareFactTime(c.timeDomain, c.validFrom, itemFrom);
          return cmp !== null && cmp < 0;
        })();
        const end = endBeforeNew ? itemTo! : newBeforeOld ? itemFrom : c.validFrom;
        // 同步规范化旧剧情行的 valid_from，避免旧库未补零记录与新规范化 valid_to 在 CHECK 约束下冲突或错误截断。
        this.db.prepare(`UPDATE memory_fact_versions SET valid_from=?,valid_to=?,recorded_to=?,status='superseded' WHERE fact_version_id=?`)
          .run(itemFrom, end, recorded, item.factVersionId);
      }
      const id = randomUUID();
      this.db.prepare(`INSERT INTO memory_fact_versions
        (fact_version_id,role_id,subject_id,predicate,object_id,value,scope_key,cardinality,modality,time_domain,
         valid_from,valid_to,original_valid_to,recorded_from,confidence,status,locked,authority)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, this.roleId, c.subjectId, c.predicate, c.objectId ?? null, c.value, c.scopeKey, c.cardinality, c.modality,
          c.timeDomain, c.validFrom, c.validTo ?? null, c.validTo ?? null, recorded, c.confidence, confirmed ? "active" :
            c.modality === "denial" ? "disputed" : "candidate", c.locked ? 1 : 0, authority);
      this.addSources(id, [...sources]);
      return this.get(id);
    }).immediate();
  }

  private addSources(id: string, evidenceIds: readonly string[]): void {
    const insert = this.db.prepare("INSERT INTO memory_fact_sources VALUES(?,?)");
    for (const source of evidenceIds) insert.run(id, source);
  }
}
