import { api } from '../../api';
import { mergeOutfitEntries, type AppearanceImportEntry } from '../../appearance-import';
import type { OutfitBatch } from '../config/RoleModuleImportModal';

type Choice = OutfitBatch['items'][number]['choice'];

export async function updateBatch(roleId: string, source: string, previous?: string, items?: { id: string; choice: Choice }[]) {
  const result = await api<{ batchId: string | null }>('/v1/role-module-imports/outfit-batch', {
    method: 'POST', body: { roleId, source, previous, items },
  });
  return result.batchId ?? undefined;
}

/** 已提交的键连同归并项一起保留；余下的项重新预检。缺失的资源不擅自改用别的候选。 */
export function restoreBatch(entries: AppearanceImportEntry[], batch: OutfitBatch) {
  const byId = new Map(batch.items.map(item => [item.id, item]));
  const merges: Record<string, string> = {};
  const renames: Record<string, string> = {};
  const imported: Record<string, true> = {};
  const homePicks: Record<string, number> = {};
  const excluded = new Set(entries.filter(row => !byId.has(row.id)).map(row => row.id));
  const present = new Set(entries.map(row => row.id));
  let missing = 0;
  for (const { id, choice, done } of batch.items) {
    if (done) imported[id] = true;
    if (!present.has(id)) { if (!done) missing++; continue; }
    renames[id] = choice.name;
    for (const from of choice.mergeIds) {
      if (!present.has(from)) {
        if (!done) { missing++; excluded.add(id); }
      } else merges[from] = id;
    }
  }
  for (const row of mergeOutfitEntries(entries, merges)) {
    const key = byId.get(row.id)?.choice.homeKey;
    if (!key) continue;
    const index = row.homeCandidates.findIndex(file => file.key === key);
    if (index >= 0) homePicks[row.id] = index;
    else if (!imported[row.id]) { missing++; excluded.add(row.id); }
  }
  return { merges, renames, homePicks, imported, excluded, missing };
}
