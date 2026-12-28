import { isFirstActivation } from './wake-label';
import type { RoleActivityView } from '../activity/role-activity';
import type { Activity, DialogueAction, Exchange, FeedActionItem, Wake } from './data';

export type FeedType = 'exchange' | 'share' | 'activity' | 'wake' | 'system';
export type FeedEvent = {
  id: string;
  roleId: string;
  at: string;
  type: FeedType;
  exchange?: Exchange;
  wake?: Wake;
  activity?: Activity;
  dialogueAction?: DialogueAction;
  roleActivity?: RoleActivityView;
};

export type FeedView = 'daily' | 'records';

export function readFeedView(): FeedView {
  try { return localStorage.getItem('nowadays-feed-view') === 'records' ? 'records' : 'daily'; }
  catch { return 'daily'; }
}

const outcomeOrder: FeedActionItem['kind'][] = ['diary', 'outfit', 'state', 'schedule', 'extension', 'engineering', 'workspace'];

// 兼容没有公开文案的历史数据，记录和弹窗也不直接显示状态补丁中的键值。
export function recordActionLabel(item: FeedActionItem) {
  if (item.kind !== 'state' || item.dailyText) return item.label;
  if (item.label === '系统状态正常' || item.label === '系统状态有变化') return item.label;
  return '更新了内部状态';
}

/** 状态字段只接受后端投影的公开文案，不能把工具返回值或计划当作结果。 */
export function publicOutcome(actions: readonly FeedActionItem[]) {
  for (const kind of outcomeOrder) {
    // 后端按发生顺序返回。穿搭和近况取最后一次可读变更，详情仍保留完整过程。
    const latest = kind === 'outfit' || kind === 'state';
    for (let i = 0; i < actions.length; i++) {
      const item = actions[latest ? actions.length - 1 - i : i];
      if (item.kind !== kind || item.status !== 'completed') continue;
      const text = item.dailyText?.trim() || (kind === 'state' ? '' : item.label.trim());
      if (text) return text;
    }
  }
  return null;
}

const wakeKey = (wake: Pick<Wake, 'roleId' | 'wakeId'>) => JSON.stringify([wake.roleId, wake.wakeId]);

export function dailyWake(wake: Wake) {
  return wake.hasError || (wake.kind !== 'budget_resume' && !isFirstActivation(wake));
}

function dailyActivity(event: FeedEvent) {
  if (event.type === 'share' || event.exchange) return true;
  if (event.type === 'system') return false;
  const item = event.activity ?? event.dialogueAction;
  if (!item || item.status === 'superseded') return false;
  const actions = item.actions ?? [];
  if (item.status === 'failed' || item.status === 'paused' ||
      actions.some(action => action.status === 'failed' || action.status === 'unknown')) return true;
  if (publicOutcome(actions)) return true;
  return item.status === 'running' && (!!event.dialogueAction || event.activity?.origin === 'schedule');
}

/** 先过滤维护记录，再按角色归并安排，避免内部状态覆盖同一次活动的可读内容。 */
export function dailyEvents(events: FeedEvent[], upcoming: Wake[]) {
  const visible = events.filter(item => item.wake || dailyActivity(item));
  const results = new Set(visible.flatMap(item => item.activity?.wakeId ? [wakeKey(item.activity)] : []));
  const agenda = new Set(upcoming.map(wakeKey));
  return visible.filter(({ wake }) => {
    if (!wake || wake.hasError) return true;
    if (!dailyWake(wake) || wake.status === 'cancelled') return false;
    if (wake.status === 'pending') return !agenda.has(wakeKey(wake));
    return !!wake.displayIntent?.trim() && !results.has(wakeKey(wake));
  });
}
