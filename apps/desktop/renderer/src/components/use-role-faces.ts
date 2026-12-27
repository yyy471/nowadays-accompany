import { useEffect, useState } from 'react';

import { api } from '../api';
import type { Outfit, RoleStateResponse } from '../types';
import { displayOutfit, roleFaceImage, type RoleFaceImage } from './role-face-image';

/**
 * 读某位角色的主页头像（衣柜里有主页图的那套服饰）。
 * 只用于《换一位》这类列表：当前角色的头像由藏页资料给出，比这里更新。
 */
export async function roleFace(roleId: string, currentOutfit = false, signal?: AbortSignal): Promise<RoleFaceImage | undefined> {
  const path = '/v1/roles/' + encodeURIComponent(roleId);
  const value = await api<{ items: Outfit[] }>(path + '/appearance/outfits', { signal });
  // 入房跟随角色正在使用的套装，不能将衣柜排序当作穿着选择。
  const outfitId = currentOutfit && value.items.length > 1
    ? await api<RoleStateResponse>(path + '/state', { signal }).then(r => r.state.outfitId).catch(() => null) : null;
  const outfit = displayOutfit(value.items, outfitId);
  return roleFaceImage(roleId, outfit?.home ?? (currentOutfit ? outfit?.sprites[0] : null));
}

/**
 * 一次读多位角色的头像。下拉框打开时才发请求，每次打开重新读，
 * 换了服饰再点开不会看到旧头像。
 */
export function useRoleFaces(roleIds: readonly string[], active: boolean, currentOutfit = false): Record<string, RoleFaceImage> {
  const [faces, setFaces] = useState<Record<string, RoleFaceImage>>({});
  const ids = roleIds.join('|');
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void Promise.all(ids ? ids.split('|').map(async roleId => {
      try {
        return [roleId, await roleFace(roleId, currentOutfit, controller.signal)] as const;
      } catch {
        // 读不到头像时该行回落姓名首字，不打断整份列表。
        return [roleId, undefined] as const;
      }
    }) : []).then(entries => {
      if (controller.signal.aborted) return;
      const next: Record<string, RoleFaceImage> = {};
      for (const [roleId, face] of entries) if (face) next[roleId] = face;
      setFaces(next);
    });
    return () => controller.abort();
  }, [active, ids, currentOutfit]);
  return faces;
}
