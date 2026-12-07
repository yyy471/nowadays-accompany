/**
 * H2：前台刷新降频与可见性调度。
 *
 * 前台状态（/state 与外观）改由已有的 `/v1/feed-events` 与对话写入回调驱动，
 * 轮询只保留 30s 兜底；失焦原本就是 30s，保持不动。
 * 健康检查只跟随 `document.visibilityState`，隐藏时停表，回到前台立即检查一次。
 */
export const STATE_REFRESH_FALLBACK_MS = 30_000;
export const HEALTH_POLL_INTERVAL_MS = 5_000;
export const FEED_EVENT_DEBOUNCE_MS = 250;
export const FEED_EVENT_RECONNECT_MS = 1_000;

/** 可见时的状态兜底轮询间隔；隐藏时调用方不应安排定时器。 */
export function stateRefreshInterval(): number {
  return STATE_REFRESH_FALLBACK_MS;
}

/** 可见时按 5s 检查健康；隐藏时返回 null，表示停止轮询。 */
export function healthPollInterval(visible: boolean): number | null {
  return visible ? HEALTH_POLL_INTERVAL_MS : null;
}

/** 只有这些主题会影响当前角色的 /state 与外观快照，才值得立即补读。 */
const STATE_REFRESH_TOPICS = new Set(['activity', 'wake', 'exchange', 'memory', 'role_activity', 'role_state']);

export function isStateRefreshTopic(topic: string): boolean {
  return STATE_REFRESH_TOPICS.has(topic);
}

/** 只有全局事件（未带 roleId）或 roleId 与当前角色一致时才值得补读当前快照。 */
export function appliesToCurrentRole(roleId: string | undefined, currentRoleId: string): boolean {
  return roleId === undefined || roleId === currentRoleId;
}
