import { api } from '../api';
import type { Outfit, RoleListItem, RoleStateResponse } from '../types';
import { roleFaceImage, type RoleFaceImage } from '../components/role-face-image';

export interface Wake {
  wakeId: string;
  roleId: string;
  kind: 'scheduled' | 'budget_resume';
  scheduledAt: string;
  intent: string;
  status: 'pending' | 'claimed' | 'completed' | 'cancelled';
  taskId: string | null;
  lastErrorCode: string | null;
  createdAt: string;
}
export interface Activity {
  activityId: string;
  roleId: string;
  wakeId: string;
  taskId: string;
  windowId: string;
  status: 'running' | 'completed' | 'failed' | 'paused';
  summary: string | null;
  sharedMessageId: string | null;
  startedAt: string;
  finishedAt: string | null;
  sharedMessage: SharedMessage | null;
}
export interface SharedMessage { messageId: string; windowId: string; content: string; createdAt: string }
export interface AwaitingReply { windowId: string; messageId: string }
export interface Task {
  taskId: string;
  roleId: string;
  goal: string;
  waitReason: string | null;
  endReason: string | null;
  /** 后端只投影当前未答且已发到直接会话的提问消息；缺失时按通常状态展示。 */
  awaitingReply?: AwaitingReply | null;
}
export interface MemoryBatch {
  batchId: string;
  roleId: string;
  status: 'running' | 'completed' | 'failed' | 'partial';
  inputFromSequence: number;
  inputToSequence: number;
  attemptCount: number;
  lastErrorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface Exchange {
  sessionId: string; initiatorRoleId: string; targetRoleId: string; initiatorName: string; targetName: string;
  topic: string; startedAt: string; turnCount: number; status: 'active' | 'completed' | 'failed' | 'cancelled'; reason: string | null;
}
export interface ExchangeTurn {
  exchangeId: string; turnIndex: number; speakerName: string; createdAt: string; content: string;
}
export function loadTranscript(sessionId: string, signal: AbortSignal) {
  return api<Exchange & {turns: ExchangeTurn[]}>(`/v1/role-exchanges/${encodeURIComponent(sessionId)}`, { signal });
}
export interface FeedData {
  exchanges: Exchange[];
  wakes: Wake[];
  activities: Activity[];
  tasks: Task[];
  batches: MemoryBatch[];
  messages: Record<string, SharedMessage>;
  portraits: Record<string, RoleFaceImage | undefined>;
}
export function upcomingForRole(wakes: readonly Wake[], roleId: string): Wake[] {
  return wakes.filter(wake => wake.status === 'pending' && (roleId === 'all' || wake.roleId === roleId))
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
}

export function orderedExchangeTurns(turns: readonly ExchangeTurn[]): ExchangeTurn[] {
  return [...turns].sort((a, b) => a.turnIndex - b.turnIndex);
}

export interface UpcomingData { wakes: Wake[] }

async function allPages<T>(path: string, limit: number, signal: AbortSignal, idOf: (item: T) => string): Promise<T[]> {
  const items: T[] = [];
  for (;;) {
    const page = await api<{ items: T[] }>(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}&offset=${items.length}`, { signal });
    items.push(...page.items);
    if (page.items.length < limit) return [...new Map(items.map(item => [idOf(item), item])).values()];
  }
}

const rolePath = (id: string) => `/v1/roles/${encodeURIComponent(id)}`;
const readyRoles = (roles: RoleListItem[]) => roles.filter(role => role.status === 'ready');
export const messageKey = (roleId: string, messageId: string) => JSON.stringify([roleId, messageId]);

/** 后端投影的待回复消息是真实等待的唯一依据；无投影或字段不完整时按普通状态处理。 */
export function awaitingReplyOf(task?: Task | null): AwaitingReply | null {
  const reply = task?.awaitingReply;
  if (!reply || typeof reply.windowId !== 'string' || !reply.windowId
    || typeof reply.messageId !== 'string' || !reply.messageId) return null;
  return reply;
}

/**
 * 只有暂停中的活动确实发布了任务投影里的那条待回复分享，才显示「等你回复」和原位回复。
 * 同一任务较早的暂停活动、普通消息或无分享的暂停都不得复用该投影。
 */
export function awaitingReplyFor(activity: Activity | null | undefined, task?: Task | null): AwaitingReply | null {
  if (!activity || activity.status !== 'paused') return null;
  const reply = awaitingReplyOf(task);
  if (!reply) return null;
  // 活动必须实际把这条提问分享出去；旧活动或无分享的暂停不能凭同一任务补造等待。
  if (!activity.sharedMessageId || activity.sharedMessageId !== reply.messageId) return null;
  // 任务投影与活动必须属于同一角色，避免跨角色误认。
  if (task?.roleId && activity.roleId && task.roleId !== activity.roleId) return null;
  // 已投影的分享消息必须与提问所在窗口一致，防止旧窗口/跨窗口的分享冒充。
  if (activity.sharedMessage && activity.sharedMessage.windowId !== reply.windowId) return null;
  return reply;
}


async function portrait(role: RoleListItem, signal: AbortSignal): Promise<RoleFaceImage | undefined> {
  const path = rolePath(role.roleId);
  const [wardrobe, state] = await Promise.all([
    api<{ items: Outfit[] }>(`${path}/appearance/outfits`, { signal }),
    api<RoleStateResponse>(`${path}/state`, { signal }),
  ]);
  const available = wardrobe.items.filter(item => item.home);
  const chosen = available.find(item => item.outfitId === state.state.outfitId) ?? available[0];
  return roleFaceImage(role.roleId, chosen?.home);
}

/** 角色活动状态由 App 层的 RoleActivityProvider 统一提供，这里只读取安排。 */
export async function loadUpcoming(roles: RoleListItem[], signal: AbortSignal): Promise<UpcomingData> {
  const wakes = await Promise.all(readyRoles(roles).map(role => allPages<Wake>(`${rolePath(role.roleId)}/autonomy/wakes`, 500, signal, item => item.wakeId)));
  return { wakes: wakes.flat().filter(w => !w.wakeId.startsWith('role-exchange:')) };
}

export async function loadFeed(roles: RoleListItem[], signal: AbortSignal): Promise<FeedData> {
  const [exchanges, snapshots] = await Promise.all([
    allPages<Exchange>('/v1/role-exchanges', 500, signal, s => s.sessionId),
    Promise.all(readyRoles(roles).map(async role => {
      const path = rolePath(role.roleId);
      const [wakes, activities, tasks, batches, image] = await Promise.all([
        allPages<Wake>(`${path}/autonomy/wakes`, 500, signal, item => item.wakeId),
        allPages<Activity>(`${path}/autonomy/activities?includeSharedMessage=1`, 500, signal, item => item.activityId),
        api<{ items: Task[] }>(`${path}/tasks`, { signal }),
        allPages<MemoryBatch>(`${path}/memory/batches`, 200, signal, item => item.batchId),
        portrait(role, signal).catch(error => {
          if (signal.aborted) throw error;
          return undefined;
        }),
      ]);
      const messages = activities.flatMap(activity => activity.sharedMessage ? [activity.sharedMessage] : []);
      return { role, wakes, activities, tasks: tasks.items, batches, image, messages };
    })),
  ]);
  return {
    exchanges,
    wakes: snapshots.flatMap(item => item.wakes).filter(w => !w.wakeId.startsWith('role-exchange:')),
    activities: snapshots.flatMap(item => item.activities).filter(a => !a.wakeId?.startsWith('role-exchange:')),
    tasks: snapshots.flatMap(item => item.tasks),
    batches: snapshots.flatMap(item => item.batches),
    messages: Object.fromEntries(snapshots.flatMap(item => item.messages.map(message => [messageKey(item.role.roleId, message.messageId), message]))),
    portraits: Object.fromEntries(snapshots.map(item => [item.role.roleId, item.image])),
  };
}
