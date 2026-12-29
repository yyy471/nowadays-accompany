import type Database from "better-sqlite3";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { RelationshipEpisodeStore } from "../../storage/memory/relationship-episode-store.js";
import { episodeBasis, episodeScope } from "./relationship-evolution-service.js";

export function relationshipGuidance(db: Database.Database, roleId: string, a: ExperienceAudience, query: string, now: string) {
  const store = new RelationshipEpisodeStore(db, roleId);
  const { scope, timeline } = episodeScope(a);
  const history = /以前|曾经|过去|我们之间|我们的关系|默契|还记得/u.test(query);
  const result: string[] = [];
  for (const e of store.list(scope, timeline)) {
    if (e.status !== "active" || e.validFrom > now) continue;
    const ids = store.sources(e.id);
    const basis = episodeBasis(db, roleId, a, e.kind, ids);
    if (!basis?.active || basis.scope !== e.scope || basis.timeline !== e.timeline) continue;
    result.push(e.change + "。" + e.guidance);
    if (result.length === (history ? 2 : 1)) break;
  }
  return result;
}
