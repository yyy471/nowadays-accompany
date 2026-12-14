export interface ShareNotice {
  source: 'autonomy_share';
  roleId: string;
  windowId: string;
  messageId: string;
  summary: string;
  channel?: 'scene' | 'phone';
  homeAssetId?: string | null;
}

export function receiveShare(value: Partial<ShareNotice> | null, roles: readonly { roleId: string; defaultWindowId?: string | null }[],
  seen: Set<string>): ShareNotice | null {
  if (value?.source !== 'autonomy_share' || typeof value.roleId !== 'string' || !value.roleId ||
      typeof value.windowId !== 'string' || !value.windowId || typeof value.messageId !== 'string' || !value.messageId ||
      (value.channel !== undefined && value.channel !== 'phone' && value.channel !== 'scene') ||
      seen.has(value.messageId)) return null;
  const role = roles.find(item => item.roleId === value.roleId);
  if (roles.length && role?.defaultWindowId !== value.windowId) return null;
  const { source, roleId, windowId, messageId } = value;
  if (value.channel === 'phone') {
    seen.add(messageId);
    return { source, roleId, windowId, messageId, channel: 'phone', summary: '收到新短信' };
  }
  if (typeof value.summary !== 'string') return null;
  seen.add(messageId);
  return { source, roleId, windowId, messageId, channel: 'scene', summary: value.summary, ...(value.homeAssetId && { homeAssetId: value.homeAssetId }) };
}

const notificationsKey = 'nowadays-share-notifications';
export function readShareNotifications(): boolean {
  try { return localStorage.getItem(notificationsKey) === '1'; } catch { return false; }
}

export function saveShareNotifications(enabled: boolean): void {
  try { localStorage.setItem(notificationsKey, enabled ? '1' : '0'); } catch { /* 当前会话仍然生效。 */ }
  window.nowadaysDesk?.setShareNotifications(enabled);
}
