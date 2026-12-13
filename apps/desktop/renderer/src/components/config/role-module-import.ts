export type RoleImportDefinition = { displayName: string; profile?: string; bio?: string };

/** 手填草稿始终独立，只有选中角色卡时才使用其默认值及专属编辑。 */
export function roleImportDefinition(
  manual: RoleImportDefinition,
  card?: RoleImportDefinition,
  cardEdits: Partial<RoleImportDefinition> = {},
): RoleImportDefinition {
  if (!card) return manual;
  return {
    displayName: cardEdits.displayName ?? (manual.displayName || card.displayName),
    profile: cardEdits.profile ?? (manual.profile || card.profile),
    bio: card.bio,
  };
}

export type MaterialChoice = {
  id: string; label: string; issue?: string; defaultSelected: boolean; createDefinition?: RoleImportDefinition;
  parentCardId?: string; sprites?: number; bytes?: number;
};
export type MaterialGroup = { key: string; label: string; defaultSelected: boolean; defaultItemId?: string; items: MaterialChoice[] };
export const experiences = new Set(['memory', 'conversations', 'diaries']);
export const itemKey = (module: string, id: string) => JSON.stringify([module, id]);

export function defaultChoices(modules: MaterialGroup[], existing: boolean, locked: boolean) {
  const keys = new Set<string>();
  for (const group of modules) for (const item of group.items) {
    if (item.issue || (existing && (group.key === 'card' || experiences.has(group.key) || item.parentCardId))) continue;
    if (item.defaultSelected || (locked && group.items.length === 1)) keys.add(itemKey(group.key, item.id));
  }
  return keys;
}

// 只清除不属于当前卡的内嵌书，独立书和用户的其他选择保持不变。
export function toggleMaterial(modules: MaterialGroup[], current: Set<string>, module: string, id: string, checked: boolean) {
  const next = new Set(current);
  const key = itemKey(module, id);
  if (module === 'card') {
    for (const group of modules) for (const row of group.items) {
      if (group.key === 'card' || (row.parentCardId && (!checked || row.parentCardId !== id))) {
        next.delete(itemKey(group.key, row.id));
      }
    }
  }
  if (checked) next.add(key);
  else next.delete(key);
  return next;
}
