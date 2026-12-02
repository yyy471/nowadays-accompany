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
 * 首次点击生成图标时决定处理方式（DL-228 修订 DL-189）：
 * - 无可用图层：`none`，由界面就地提示原因；
 * - 其余情况直接默认请求「人物与背景」（`full_scene`），仅当其不可用时回退「只换背景」（`background`）。
 */
export function chooseInitialSceneAction(
  layers: unknown,
  _stageHasSprite?: boolean,
): InitialSceneAction {
  const available = normalizeSceneLayers(layers);
  if (available.length === 0) return { kind: 'none' };
  const mode: SceneLayerMode = available.includes('full_scene') ? 'full_scene' : available[0];
  return { kind: 'direct', mode };
}
