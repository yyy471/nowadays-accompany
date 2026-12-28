import { api } from '../api';
import type { Outfit, RoleListItem, RoleStateResponse } from '../types';
import { roleFaceImage, type RoleFaceImage } from '../components/role-face-image';

export interface Wake {
  wakeId: string;
  roleId: string;
  kind: 'scheduled' | 'budget_resume';
  scheduledAt: string;
  displayIntent: string | null;
  canCancel: boolean;
  status: 'pending' | 'claimed' | 'completed' | 'cancelled';
  hasError: boolean;
  createdAt: string;
}
export type FeedActionKind =
  | 'diary'
  | 'outfit'
  | 'state'
  | 'schedule'
  | 'workspace'
  | 'tool'
  | 'skill'
  | 'extension'
  | 'engineering'
  | 'memory'
  | 'admin'
  | 'web';

export type FeedActionStatus = 'running' | 'completed' | 'failed' | 'unknown';

export interface FeedActionItem {
  /** 已筛选的日常文案。内部状态只提供记录标签。 */
  dailyText?: string;
  outfitDescription?: string;
  kind: FeedActionKind;
  label: string;
  status: FeedActionStatus;
  occurredAt: string;
}

export type FeedActivityOrigin =
  | 'schedule'
  | 'first_activation'
  | 'budget_resume'
  | 'reflection_idle'
  | 'reflection_memory'
  | 'reflection_evening'
  | 'coplay'
  | 'dialogue_observation'
  | 'autonomy';

export interface DialogueAction {
  executionId: string;
  roleId: string;
  windowId: string;
  replyMessageId: string | null;
  status: 'running' | 'completed' | 'failed' | 'paused' | 'superseded';
  startedAt: string;
  finishedAt: string | null;
  actions: FeedActionItem[];
}

export interface Activity {
  activityId: string;
  roleId: string;
  wakeId: string;
  taskId: string;
  status: 'running' | 'completed' | 'failed' | 'paused';
  sharedMessageId: string | null;
  startedAt: string;
  finishedAt: string | null;
  sharedMessage: SharedMessage | null;
  origin?: FeedActivityOrigin;
  actions?: FeedActionItem[];
}
export interface SharedMessage { channel?: 'scene' | 'phone'; messageId: string; windowId: string; content: string; createdAt: string }
export interface AwaitingReply { windowId: string; messageId: string }
export interface Task {
  taskId: string;
  roleId: string;
  waitReason: string | null;
  /** 后端只投影当前未答且已发到直接会话的提问消息；缺失时按通常状态展示。 */
  awaitingReply?: AwaitingReply | null;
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
  activities: Activity[];
  dialogueActions: DialogueAction[];
  tasks: Task[];
  portraits: Record<string, RoleFaceImage | undefined>;
}

/** 补读失败时仍可展示旧快照，但已移除角色的个人记录必须撤下。往来是独立保存的双方历史。 */
export function createFeedVisibilityFilter(roles: readonly Pick<RoleListItem, 'roleId'>[]) {
  const roleIds = new Set(roles.map(role => role.roleId));
  return (item: { roleId: string; exchange?: Exchange }) => !!item.exchange || roleIds.has(item.roleId);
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
  if (!activity || activity.status !== 'paused' || !activity.sharedMessage || activity.sharedMessage.channel === 'phone' || !task) return null;
  const reply = awaitingReplyOf(task);
  if (!reply) return null;
  return activity.taskId === task.taskId && activity.roleId === task.roleId
    && activity.sharedMessageId === reply.messageId && activity.sharedMessage.messageId === reply.messageId
    && activity.sharedMessage.windowId === reply.windowId ? reply : null;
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

function loadWakes(roleId: string, signal: AbortSignal) {
  return allPages<Wake>(`${rolePath(roleId)}/autonomy/wakes?view=feed`, 500, signal, item => item.wakeId);
}

/** 时间线和待办共用这份安排，读取失败不影响往来与活动。 */
export async function loadUpcoming(roles: RoleListItem[], signal: AbortSignal): Promise<UpcomingData> {
  const wakes = await Promise.all(readyRoles(roles).map(role => loadWakes(role.roleId, signal)));
  return { wakes: wakes.flat() };
}

export async function loadFeed(roles: RoleListItem[], signal: AbortSignal): Promise<FeedData> {
  const [exchanges, snapshots] = await Promise.all([
    allPages<Exchange>('/v1/role-exchanges', 500, signal, s => s.sessionId),
    Promise.all(readyRoles(roles).map(async role => {
      const path = rolePath(role.roleId);
      const [activities, dialogueActions, tasks, image] = await Promise.all([
        allPages<Activity>(`${path}/autonomy/activities?view=feed`, 500, signal, item => item.activityId),
        allPages<DialogueAction>(`${path}/feed/actions`, 500, signal, item => item.executionId),
        api<{ items: Task[] }>(`${path}/tasks?view=feed`, { signal }),
        portrait(role, signal).catch(error => {
          if (signal.aborted) throw error;
          return undefined;
        }),
      ]);
      return { role, activities, dialogueActions, tasks: tasks.items, image };
    })),
  ]);
  return {
    exchanges,
    activities: snapshots.flatMap(item => item.activities),
    dialogueActions: snapshots.flatMap(item => item.dialogueActions),
    tasks: snapshots.flatMap(item => item.tasks),
    portraits: Object.fromEntries(snapshots.map(item => [item.role.roleId, item.image])),
  };
}
