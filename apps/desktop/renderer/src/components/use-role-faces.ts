import { useEffect, useState } from 'react';

import { api } from '../api';
import type { Outfit } from '../types';
import { displayOutfit, roleFaceImage, type RoleFaceImage } from './role-face-image';

/**
 * 读某位角色的主页头像（衣柜里有主页图的那套服饰）。
 * 只用于《换一位》这类列表：当前角色的头像由藏页资料给出，比这里更新。
 */
export async function roleFace(roleId: string): Promise<RoleFaceImage | undefined> {
  const value = await api<{ items: Outfit[] }>(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`);
  return roleFaceImage(roleId, displayOutfit(value.items, null)?.home);
}

/**
 * 一次读多位角色的头像。下拉框打开时才发请求，每次打开重新读，
 * 换了服饰再点开不会看到旧头像。
 */
export function useRoleFaces(roleIds: readonly string[], active: boolean): Record<string, RoleFaceImage> {
  const [faces, setFaces] = useState<Record<string, RoleFaceImage>>({});
  const ids = roleIds.join('|');
  useEffect(() => {
    if (!active) return;
    let live = true;
    void Promise.all(ids ? ids.split('|').map(async roleId => {
      try {
        return [roleId, await roleFace(roleId)] as const;
      } catch {
        // 读不到头像时该行回落姓名首字，不打断整份列表。
        return [roleId, undefined] as const;
      }
    }) : []).then(entries => {
      if (!live) return;
      const next: Record<string, RoleFaceImage> = {};
      for (const [roleId, face] of entries) if (face) next[roleId] = face;
      setFaces(next);
    });
    return () => { live = false; };
  }, [active, ids]);
  return faces;
}

const warmed = new Set<string>();

/**
 * 预取头像：把图和地址提前放进浏览器缓存，切角色时不必等解码。
 * 只预热一次，失败下次还能重试。
 */
export async function preloadRoleFace(roleId: string): Promise<void> {
  if (warmed.has(roleId)) return;
  warmed.add(roleId);
  try {
    const face = await roleFace(roleId);
    if (!face) { warmed.delete(roleId); return; }
    await new Promise<void>(resolve => {
      const image = new Image();
      image.onload = () => resolve();
      image.onerror = () => resolve();
      image.src = face.url;
    });
  } catch {
    warmed.delete(roleId);
  }
}
