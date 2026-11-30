/**
 * DL-189 首次生图的图层选择。
 *
 * 后端 `GET .../scene-image-options` 只返回可生成的图层标识与可展示的中文原因；
 * 这里把它们收敛成页面动作：直接生成、弹出选择或无可用图层。纯函数，便于单测。
 */
import type { SceneLayerMode } from './performance';

/** `GET .../scene-image-options` 的返回契约（与 backend SceneImageOptionsResult 一致）。 */
export interface SceneImageOptionsView {
  layers: SceneLayerMode[];
  /** 仅在存在不可用图层时提供的中文说明。 */
  reason?: string;
}

export type InitialSceneAction =
  | { kind: 'direct'; mode: SceneLayerMode }
  | { kind: 'choose' }
  | { kind: 'none' };

/** 过滤未知标识与重复项，避免后端新增取值时把界面带到无效分支。 */
export function normalizeSceneLayers(layers: unknown): SceneLayerMode[] {
  if (!Array.isArray(layers)) return [];
  const seen = new Set<SceneLayerMode>();
  const result: SceneLayerMode[] = [];
  for (const layer of layers) {
    if ((layer === 'background' || layer === 'full_scene') && !seen.has(layer)) {
      seen.add(layer);
      result.push(layer);
    }
  }
  return result;
}

/**
 * 首次点击生成图标时决定处理方式（DL-189）：
 * - 无可用图层：`none`，由界面就地提示原因；
 * - 只有一种图层：直接使用该图层；
 * - 两种图层都可用且舞台同时具备立绘与背景：弹出「只换背景／人物与背景」；
 * - 两种图层可用但缺少舞台素材：优先直接生成「人物与背景」，不可用再退回「只换背景」。
 *
 * `stageHasSprite` 为当前舞台是否具备立绘；背景由页面主题常驻，不单独判断。
 */
export function chooseInitialSceneAction(
  layers: unknown,
  stageHasSprite: boolean,
): InitialSceneAction {
  const available = normalizeSceneLayers(layers);
  if (available.length === 0) return { kind: 'none' };
  if (available.length === 1) return { kind: 'direct', mode: available[0] };
  if (stageHasSprite) return { kind: 'choose' };
  const mode: SceneLayerMode = available.includes('full_scene') ? 'full_scene' : available[0];
  return { kind: 'direct', mode };
}
