import type Database from "better-sqlite3";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { recallTopics } from "../../domain/memory-query-tokens.js";
import { disputesRepair, patterns, withdrawsPreviousSpeech } from "../../domain/relationship-episode.js";
import { RelationshipEpisodeStore } from "../../storage/memory/relationship-episode-store.js";
import { episodeBasis, episodeScope, factualSentences } from "./relationship-evolution-service.js";

export function relationshipGuidance(db: Database.Database, roleId: string, a: ExperienceAudience, query: string, now: string) {
  const store = new RelationshipEpisodeStore(db, roleId);
  const { scope, timeline } = episodeScope(a);
  const text = query.trim();
  const channel = a.scope.kind === "direct" || a.scope.kind === "room" ? a.scope.channel : undefined;
  if (!text) return [];
  const history = /^(?:以前|曾经|过去)[？?。]*$|我们之间|我们的关系|默契|我们.{0,6}相处/u.test(text);
  const mentionsRitual = patterns.shared_ritual.match.test(text);
  let anchors: string[] | undefined;
  function related(line: string) {
    if (!anchors) {
      const { tokens, extra } = recallTopics(text.normalize("NFKC").slice(-600));
      anchors = [...tokens, ...extra].filter(t => t.length > 1 && !patterns.repair.match.test(t) && !patterns.misunderstanding.match.test(t));
    }
    const body = line.normalize("NFKC").toLowerCase();
    const hits = anchors.filter(t => body.includes(t));
    return hits.some(t => t.length >= 4) || hits.filter(t => !hits.some(other => other !== t && other.includes(t))).length >= 2;
  }
  const result: string[] = [];
  for (const e of store.list(scope, timeline)) {
    if (e.status !== "active" || e.validFrom > now) continue;
    if (e.kind === "repair" && (disputesRepair(text, channel) || withdrawsPreviousSpeech(text, channel))) continue;
    if (e.kind === "shared_ritual" && !history && !mentionsRitual) continue;
    const ids = store.sources(e.id);
    const byTopic = !history && e.kind !== "shared_ritual" && (e.kind === "repair" || !patterns[e.kind].match.test(text));
    const basis = episodeBasis(db, roleId, a, e.kind, ids, { now, ...(byTopic && { related }) });
    if (!basis?.active || basis.scope !== e.scope || basis.timeline !== e.timeline) continue;
    const ritual = basis.ritual;
    // 同一时刻出现过几次，不能推断今天还想照做。只在当下提起或回顾时给出核验过的旧话。
    if (ritual && mentionsRitual && !factualSentences(text, e.kind, channel).some(line => line.includes(ritual))) continue;
    const hint = ritual ? `你和玩家曾在几次对话中都提过“${ritual}”。` : basis.observation + "。" + patterns[e.kind].guidance;
    if (!result.includes(hint)) result.push(hint);
    if (result.length === (history ? 2 : 1)) break;
  }
  return result;
}
