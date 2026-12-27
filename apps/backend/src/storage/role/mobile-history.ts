import type { RoleStore } from "./role-store.js";

/** 授权时以主窗口的全局序号划界，已存在的消息稍后改渠道也不能越过边界。 */
export function nextMobileSequence(store: RoleStore, windowId: string): number {
  return Number(store.db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 FROM messages WHERE window_id = ?")
    .pluck().get(windowId));
}
