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

const outcomeOrder: FeedActionItem['kind'][] = ['diary', 'outfit', 'state', 'extension', 'engineering', 'workspace', 'schedule'];

/** 只选已公开且完成的结果，不用计划或工具调用推断结果。 */
export function publicOutcome(actions: readonly FeedActionItem[]) {
  for (const kind of outcomeOrder) {
    const outcome = actions.find(item => item.status === 'completed' && item.kind === kind && item.label.trim());
    if (outcome) return outcome.label;
  }
  return null;
}

const wakeKey = (wake: Pick<Wake, 'roleId' | 'wakeId'>) => JSON.stringify([wake.roleId, wake.wakeId]);

/** 接收已经完成角色、时间与可见性过滤的记录。仅在同一范围内归并，异常保留独立入口。 */
export function dailyEvents(events: FeedEvent[], upcoming: Wake[]) {
  const results = new Set(events.flatMap(item => item.activity?.wakeId ? [wakeKey(item.activity)] : []));
  const agenda = new Set(upcoming.map(wakeKey));
  return events.filter(({ wake }) => {
    if (!wake || wake.hasError) return true;
    if (wake.status === 'pending') return !agenda.has(wakeKey(wake));
    return wake.status !== 'completed' || !results.has(wakeKey(wake));
  });
}

export function isRoutine(event: FeedEvent) {
  return event.type === 'system' && !event.wake?.hasError &&
    (!event.wake || event.wake.status === 'completed');
}
