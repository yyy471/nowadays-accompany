import type { PerfRow } from './history';
import type { SegmentBackground } from './api-types';
import { STAGE_FRAME_LOOKAHEAD, type StageFrameTarget } from './stage-frame';

/** 用户发言不换场。助手句段没有地点记录时使用当前主题的默认画面。 */
export function backgroundForRow(rows: readonly PerfRow[], row: PerfRow | null): SegmentBackground | undefined {
  if (!row || row.channel === 'phone') return;
  if (row.role === 'assistant') return row.background;
  const index = rows.findIndex(item => item.id === row.id);
  for (let i = index - 1; i >= 0; i--) {
    const prior = rows[i];
    if (prior.role === 'assistant' && prior.channel !== 'phone') return prior.background;
  }
}

export interface FrozenStageBackground {
  scope: string;
  value: SegmentBackground | undefined;
}

/** 回看和手机保持进入前的底图，切窗时旧窗口的冻结图不再参与。 */
export function selectStageBackground(
  scope: string,
  live: boolean,
  rows: readonly PerfRow[],
  current: PerfRow | null,
  frozen: FrozenStageBackground | null,
): SegmentBackground | undefined {
  return live ? backgroundForRow(rows, current) : frozen?.scope === scope ? frozen.value : undefined;
}

export function stageBackgroundTargets(
  current: SegmentBackground | undefined,
  upcoming: readonly PerfRow[],
  resolve: (background: SegmentBackground) => string[],
): StageFrameTarget[] {
  const active = current ? resolve(current) : [];
  const targets = active.map((url, index) => ({ key: url, url, current: index === 0 }));
  const seen = new Set(active);
  for (const row of upcoming.slice(0, STAGE_FRAME_LOOKAHEAD - 1)) {
    if (!row.background || row.channel === 'phone') continue;
    for (const url of resolve(row.background)) {
      if (seen.has(url)) continue;
      seen.add(url);
      targets.push({ key: url, url, current: false });
    }
  }
  return targets;
}
