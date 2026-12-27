import type { WindowView } from './api-types';

export const INTERNAL_WINDOW_SOURCE = 'nowadays-autonomy';
type Entry = Pick<WindowView, 'roleId' | 'windowId' | 'kind' | 'source'>;

/** 来源只用于区分内部活动。历史来源的名称、创建顺序和消息数量都不能决定日常单聊入口。 */
export function directWindows<T extends Entry>(items: T[], roleId: string) {
  return items.filter(item => item.roleId === roleId && item.source !== INTERNAL_WINDOW_SOURCE);
}

/** 显式定位与正在恢复的草稿可以回到原窗口。普通进入只认主窗，不把第一条旧记录当作主会话。 */
export function resolveDirectWindow(items: Entry[], target?: string | null, defaultId?: string | null) {
  const main = items.filter(item => item.kind === 'main');
  return items.find(item => item.windowId === target)?.windowId
    ?? main.find(item => item.windowId === defaultId)?.windowId
    ?? main[0]?.windowId ?? null;
}
