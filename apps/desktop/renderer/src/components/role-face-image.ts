import { appearanceAssetUrl, type Outfit, type OutfitAsset } from '../types';

export interface RoleFaceImage { roleId: string; url: string; preset: boolean }

/** 尚未决定穿着时，先展示衣柜中有主页立绘的服饰。 */
export function displayOutfit(outfits: Outfit[], outfitId: unknown): Outfit | null {
  const current = outfits.find(outfit => outfit.outfitId === outfitId);
  return current ?? outfits.find(outfit => outfit.home !== null) ?? outfits[0] ?? null;
}

export function roleFaceImage(roleId: string, home: Pick<OutfitAsset, 'assetId' | 'isPreset'> | null | undefined): RoleFaceImage | undefined {
  if (!home?.assetId) return undefined;
  return { roleId, url: appearanceAssetUrl(roleId, home.assetId), preset: home.isPreset === true };
}
