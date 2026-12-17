import type Database from "better-sqlite3";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { rethinkSchema, type MemoryRethinkResult } from "../../domain/memory-rethink.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";
import { MemoryFactStore } from "../../storage/memory/memory-fact-store.js";
import { CharacterThreadService } from "./character-thread-service.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";

/** 反思复用当前自主轮和工具计量。原件按实际听众重新取证，冲突只留待核对，不执行纠错。 */
export function submitRethink(db:Database.Database, roleId:string, result:MemoryRethinkResult,
  audience:ExperienceAudience, now:string) {
  if (audience.actorId !== roleId || audience.scope.kind !== "direct") throw Error("RETHINK_SCOPE_INVALID");
  const {factCandidates,threadCandidates,preferenceCandidates} = rethinkSchema.parse(result);
  db.transaction(() => {
    const facts = new MemoryFactStore(db,roleId);
    const threads = new CharacterThreadService(db,roleId);
    const preferences = new LearnedPreferenceService(db,roleId);
    const candidates = [...factCandidates,...threadCandidates,...preferenceCandidates];
    const refs = interactionSources(db,roleId,candidates.flatMap(c => c.sourceEvidenceIds),audience);
    const valid = new Map(refs.filter(r => r.scopeKey === "direct").map(r => [r.evidenceId,r]));
    for (const p of candidates) {
      const ids = [...new Set(p.sourceEvidenceIds)];
      if (!ids.every(id => valid.has(id))) continue;
      if ("predicate" in p) {
        // 不从角色自己的复述建立玩家事实，也不以一次后台判断取代不同的现行结论。
        if (p.scopeKey !== "direct" || !ids.every(id => valid.get(id)!.actorId === p.subjectId) ||
          !ids.some(id => valid.get(id)!.content.includes(p.value))) continue;
        const previous = facts.history(p.subjectId,p.predicate).filter(f =>
          f.scopeKey === p.scopeKey && f.timeDomain === p.timeDomain && !f.recordedTo);
        if (previous.some(f => f.cardinality === "single" && f.value !== p.value ||
          ids.every(id => f.sourceEvidenceIds.includes(id)))) continue;
        facts.applyProposal({kind:"add",candidate:{...p,sourceEvidenceIds:ids}},now);
      } else if ("kind" in p) {
        threads.propose(p,now);
      } else {
        preferences.propose(p,now,audience);
      }
    }
  }).immediate();
}
