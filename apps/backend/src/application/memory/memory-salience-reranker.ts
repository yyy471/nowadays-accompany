import type Database from "better-sqlite3";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { adjacentTopicAnchors } from "../../domain/memory-query-tokens.js";

type Item = { type: string; id: string; title: string; body: string; rrfScore?: number; tokenMatches?: number };
export function salienceAdjustment(text: string) {
  if (/改口|更正|撤回|不再|别再|说错|界限|边界/u.test(text)) return 0.20;
  if (/答应|承诺|约好|约定|说好|交给我/u.test(text)) return 0.16;
  if (/关心|担心|牵挂|面试|复诊|身体不适/u.test(text)) return 0.12;
  if (/喜欢|偏爱|习惯|兴趣|在意/u.test(text)) return 0.08;
  return 0;
}

/** 只在已通过权限与检索门槛的自动候选内重排。没有词面依据的向量命中保持基础分。 */
export function rerankMemories<T extends Item>(db: Database.Database, roleId: string, items: T[], query: string, limit: number) {
  const anchors = [...adjacentTopicAnchors(query)];
  const refs = new ExperienceReferenceStore(db).links(roleId, items);
  const sources = new Set<string>();
  let weak = false;
  return items.map((item, index) => {
    const text = item.title + "\n" + item.body;
    const matches = anchors.filter(k => text.includes(k)).length;
    const adjustment = matches ? salienceAdjustment(text) : 0;
    const score = (item.rrfScore ?? 1 / (10 + index)) * (1 + adjustment);
    return { item, score, weak: matches === 1 && anchors.length > 2 && adjustment === 0.12 };
  }).sort((a, b) => b.score - a.score).filter(row => {
    const ids = refs.get(row.item.type + ":" + row.item.id)?.map(r => r.evidenceId) ?? [];
    if (ids.some(id => sources.has(id)) || row.weak && weak) return false;
    if (row.weak) weak = true;
    for (const id of ids) sources.add(id);
    return true;
  }).slice(0, limit).map(r => r.item);
}
