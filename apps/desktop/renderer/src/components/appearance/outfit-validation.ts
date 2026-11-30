/** 服饰草稿的提交前校验（DL-205）：按字段拆分原因，供 Field 就地提示与首错定位。 */

/** 与后端 `renameOutfitBodySchema` 一致：名称与素材显示名裁剪后都不能为空。 */
export type OutfitNameIssue = { field: 'name'; message: string };
export type OutfitAssetNameIssue = { field: 'assetName'; assetId: string; message: string };
export type OutfitIssue = OutfitNameIssue | OutfitAssetNameIssue;

/**
 * 列出草稿中会被提交且不满足约束的字段。
 * `assetNames` 只应传入发生改动的素材显示名（assetId → 未裁剪值）；
 * 顺序沿用素材顺序，首项即应聚焦的位置。
 */
export function outfitIssues(
  name: string,
  assetNames: Readonly<Record<string, string>>,
): OutfitIssue[] {
  const issues: OutfitIssue[] = [];
  if (!name.trim()) issues.push({ field: 'name', message: '请填写服饰名称。' });
  for (const [assetId, value] of Object.entries(assetNames)) {
    if (!value.trim()) issues.push({ field: 'assetName', assetId, message: '素材显示名不能为空。' });
  }
  return issues;
}
