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
