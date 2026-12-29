import { createHash } from "node:crypto";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { reviewShare, shareChannel, type ProactiveShareCandidate, type ProactiveShareInput,
  type ShareContactState, type ShareReceipt } from "../../domain/proactive-share.js";
import { ProactiveShareStore } from "../../storage/conversation/proactive-share-store.js";
import { directAudience } from "../../domain/experience-visibility.js";
import { ExperienceResolver } from "../memory/experience-resolver.js";
import { CharacterThreadService } from "../memory/character-thread-service.js";
import { CoplayBatches } from "../extensions/coplay-batches.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError, AutonomyBudgetExhaustedError } from "../../domain/errors.js";
import {
  AutonomyStore,
  isUserReminderWake,
  USER_REMINDER_PREFIX,
  type AutonomyActivityRecord,
  type AutonomyBudgetRecord,
  type AutonomyWakeRecord,
  type BegunAutonomyWake,
} from "../../storage/conversation/autonomy-store.js";
import type { ResolveRoleName } from "../../storage/conversation/feed-actions.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import type { RoleAccess } from "../role/role-access.js";

export interface AutonomyServiceOptions {
  now?: () => Date;
  timeZone?: string;
  coplayWindowMs?: number | undefined;
  coplayActive?: (roleId: string) => boolean;
  onCoplayDue?: (roleId: string) => void;
  /** 自主安排或活动状态变化后广播，前端据此重取对应角色的状态流。 */
  onFeedChange?: (topic: "wake" | "activity", roleId: string) => void;
}

export interface AutonomyStatus {
  budget: AutonomyBudgetRecord;
  nextWake: AutonomyWakeRecord | null;
  activities: AutonomyActivityRecord[];
  paused: boolean;
}

export interface ProactiveMessageNotice {
  channel: "scene" | "phone";
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
}

export type CommittedShare = ReturnType<ConversationStore["sharesAfter"]>[number] & {
  roleId: string;
  windowId: string;
};

function shareReceipt(c:ProactiveShareCandidate,windowId:string):ShareReceipt {
  const candidateId = c.candidateId;
  if (c.status==="delivered" && c.deliveredMessageId)
    return {candidateId,windowId,status:"delivered",messageId:c.deliveredMessageId};
  if (c.status==="delivered" || c.status==="pending") throw Error("SHARE_INVALID_RECEIPT");
  return {candidateId,windowId,status:c.status,messageId:null,reason:c.resolvedReason ?? c.status};
}

const AUTONOMY_WINDOW_SOURCE = "nowadays-autonomy";

export class AutonomyService {
  readonly coplay: CoplayBatches;
  private readonly now: () => Date;
  private readonly timeZone: string | undefined;
  private readonly onFeedChange:
    | ((topic: "wake" | "activity", roleId: string) => void)
    | undefined;
  private isTyping: (roleId:string) => boolean = () => false;
  private talking: (roleId: string) => boolean = () => false;
  private mobileContact?: (roleId: string, windowId: string) => ShareContactState | undefined;
  private wakeListener: ((roleId: string) => void) | null = null;
  private readonly shareListeners = new Set<(notice: CommittedShare) => void>();
  private proactiveMessageListener:
    | ((notice: ProactiveMessageNotice) => void)
    | null = null;

  constructor(
    private readonly access: RoleAccess,
    options: AutonomyServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone;
    this.onFeedChange = options.onFeedChange;
    this.coplay = new CoplayBatches(roleId => {
      if (!options.coplayActive?.(roleId)) return false;
      const budget = this.getBudget(roleId);
      return budget.unlimited || budget.usedPoints < budget.dailyLimit;
    }, roleId => options.onCoplayDue?.(roleId), options.coplayWindowMs);
  }

  setWakeListener(listener: ((roleId: string) => void) | null): void {
    this.wakeListener = listener;
  }

  setMobileCallCheck(check: (roleId: string) => boolean) { this.talking = check; }

  setMobileContactProbe(probe: (roleId: string, windowId: string) => ShareContactState | undefined) {
    this.mobileContact = probe;
  }

  setProactiveMessageListener(
    listener: ((notice: ProactiveMessageNotice) => void) | null,
  ): void {
    this.proactiveMessageListener = listener;
  }

  private notifyFeed(topic: "wake" | "activity", roleId: string): void {
    try {
      this.onFeedChange?.(topic, roleId);
    } catch {
      // 广播失败不得影响自主安排的持久化结果。
    }
  }

  getStatus(roleId: string, activityLimit = 20): AutonomyStatus {
    return this.access.withStore(roleId, (storage) => {
      const store = this.store(storage.business.db, roleId);
      const activities = store.listActivities(activityLimit);
      return {
        budget: store.getBudget(this.now().toISOString()),
        nextWake: store.nextPendingWake(),
        activities,
        paused: store.hasPausedActivity(),
      };
    });
  }

  getBudget(roleId: string): AutonomyBudgetRecord {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).getBudget(
        this.now().toISOString(),
      ),
    );
  }

  setBudget(
    roleId: string,
    input: { dailyLimit?: number; unlimited: boolean },
  ): AutonomyBudgetRecord {
    const budget = this.access.withStore(roleId, (storage) => {
      const now = this.now().toISOString();
      const store = this.store(storage.business.db, roleId);
      return store.setBudget({
        dailyLimit: input.dailyLimit ?? store.getBudget(now).dailyLimit,
        unlimited: input.unlimited,
        now,
      });
    });
    this.coplay.budgetChanged(roleId);
    // 额度恢复后，已持久化但因额度不足未挂钟的反思也要重新参与调度。
    this.wakeListener?.(roleId);
    return budget;
  }

  scheduleWake(
    roleId: string,
    input: {
      wakeAt: string;
      intent: string;
      sourceExecutionId?: string | null;
      taskId?: string | null;
      kind?: "scheduled" | "budget_resume";
    },
    source?: "desktop-user",
  ): AutonomyWakeRecord {
    const wakeAt = Date.parse(input.wakeAt);
    if (Number.isNaN(wakeAt)) {
      throw new AppError(
        400,
        "AUTONOMY_WAKE_TIME_INVALID",
        "自主安排时间格式无效",
      );
    }
    if (input.kind !== "budget_resume" && wakeAt <= this.now().getTime()) {
      throw new AppError(
        400,
        "AUTONOMY_WAKE_TIME_PAST",
        "自主安排时间必须晚于当前时间",
      );
    }
    const wake = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).createWake({
        ...(source === "desktop-user" && { wakeId: USER_REMINDER_PREFIX + randomUUID() }),
        kind: input.kind ?? "scheduled",
        scheduledAt: input.wakeAt,
        intent: input.intent,
        sourceExecutionId: input.sourceExecutionId ?? null,
        taskId: input.taskId ?? null,
        now: this.now().toISOString(),
      }),
    );
    this.wakeListener?.(roleId);
    this.notifyFeed("wake", roleId);
    return wake;
  }

  listWakes(roleId: string, limit = 100, offset = 0): AutonomyWakeRecord[] {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).listWakes(limit, offset),
    );
  }

  listFeedWakes(roleId: string, limit: number, offset: number) {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).listFeedWakes(limit, offset),
    );
  }

  cancelWake(roleId: string, wakeId: string): AutonomyWakeRecord {
    const wake = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).cancelWake(
        wakeId,
        this.now().toISOString(),
      ),
    );
    this.wakeListener?.(roleId);
    this.notifyFeed("wake", roleId);
    return wake;
  }

  cancelPendingBudgetResumes(
    roleId: string,
    taskId: string,
    reason: string,
  ): number {
    const cancelled = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).cancelPendingBudgetResumes(
        taskId,
        reason,
        this.now().toISOString(),
      ),
    );
    if (cancelled > 0) this.notifyFeed("wake", roleId);
    return cancelled;
  }

  listActivities(roleId: string, limit = 100, offset = 0): AutonomyActivityRecord[] {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).listActivities(limit, offset),
    );
  }

  listActivitiesWithShares(roleId: string, limit = 100, offset = 0) {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).listActivitiesWithShares(limit, offset),
    );
  }

  listFeedActivities(
    roleId: string,
    limit: number,
    offset: number,
    resolveRoleName?: ResolveRoleName,
  ) {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).listFeedActivities(limit, offset, resolveRoleName),
    );
  }

  hasPendingFirstActivation(roleId: string): boolean {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).hasPendingFirstActivation(),
    );
  }

  enqueueFirstActivation(roleId: string): void {
    this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).enqueueFirstActivation(this.now().toISOString()),
    );
    this.notifyFeed("activity", roleId);
  }

  deferFirstActivation(roleId: string, cooldownMs: number): void {
    if (cooldownMs <= 0) return;
    const until = new Date(this.now().getTime() + cooldownMs).toISOString();
    this.access.withStore(roleId, storage => this.store(storage.business.db, roleId).deferFirstActivation(until));
  }

  nextPendingWake(roleId: string): AutonomyWakeRecord | null {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).nextPendingWake(),
    );
  }

  dueWake(roleId: string): AutonomyWakeRecord | null {
    return this.access.withStore(roleId, (storage) => {
      const due = this.store(storage.business.db, roleId).listDueWakes(
        this.now().toISOString(),
      );
      return due[0] ?? null;
    });
  }

  beginDueWake(roleId: string, windowId: string, coplay?: { wakeId: string; intent: string }): BegunAutonomyWake | null {
    const begun = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).beginDueWake({
        windowId, coplay,
        now: this.now().toISOString(),
      }),
    );
    if (begun !== null) this.notifyFeed("wake", roleId);
    return begun;
  }

  completeWake(
    roleId: string,
    wakeId: string,
    errorCode: string | null = null,
  ): AutonomyWakeRecord {
    const wake = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).completeWake({
        wakeId,
        errorCode,
        now: this.now().toISOString(),
      }),
    );
    this.notifyFeed("wake", roleId);
    return wake;
  }

  updateActivity(
    roleId: string,
    input: {
      activityId: string;
      status: "running" | "completed" | "failed" | "paused";
      executionId?: string;
      summary?: string | null;
      sharedMessageId?: string | null;
    },
  ): AutonomyActivityRecord {
    const activity = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).updateActivity({
        ...input,
        now: this.now().toISOString(),
      }),
    );
    this.notifyFeed("activity", roleId);
    return activity;
  }

  getLatestActivityByTask(
    roleId: string,
    taskId: string,
  ): AutonomyActivityRecord | null {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).getLatestActivityByTask(taskId),
    );
  }

  ensureAutonomyWindow(roleId: string): string {
    return this.access.withStore(roleId, (storage) =>
      storage.business.getOrCreateWindow({
        roleId,
        kind: "custom",
        source: AUTONOMY_WINDOW_SOURCE,
      }).windowId,
    );
  }

  subscribeShares(listener: (notice: CommittedShare) => void) {
    this.shareListeners.add(listener);
    return () => this.shareListeners.delete(listener);
  }

  shareHistory(roleId: string, windowId: string, after: number | null) {
    return this.access.withStore(roleId, storage => {
      const store = new ConversationStore(storage.business.db, roleId);
      if (after !== null) store.validateCursor(windowId, after);
      const cursor = after ?? store.latestEventId(windowId);
      return { cursor, shares: after === null ? [] : store.sharesAfter(windowId, cursor) };
    });
  }

  setShareTypingProbe(probe:(roleId:string) => boolean) {
    this.isTyping = probe;
  }

  shareRevision(roleId:string) {
    return this.access.withStore(roleId,({business}) =>
      new ProactiveShareStore(business.db,roleId).revision(business.getDefaultWindow(roleId).windowId));
  }

  hasPendingShares(roleId:string) {
    return this.access.withStore(roleId,({business}) => new ProactiveShareStore(business.db,roleId).pending().length>0);
  }

  flushShares(roleId:string) {
    const ids = this.access.withStore(roleId,({business}) => new ProactiveShareStore(business.db,roleId).pending());
    for (const id of ids) this.settleShare(roleId,id);
  }

  shareMessage(roleId: string, input: ProactiveShareInput,
      shareThread?: (topic: string | undefined, content: string) => string | undefined): ShareReceipt {
    const content = input.content.trim();
    if (!content) throw new AppError(400,"AUTONOMY_SHARE_EMPTY","主动分享内容不能为空");
    const id = input.candidateId ?? createHash("sha256").update(JSON.stringify([input.executionId,content])).digest("hex");
    const expiresAt = input.expiresAt && new Date(input.expiresAt).toISOString();
    const ids = [...new Set(input.sourceEvidenceIds ?? [])].sort();
    const topicKey = input.topicKey?.trim() || content.slice(0,100);
    this.access.withStore(roleId,({business}) => business.db.transaction(() => {
      const candidates = new ProactiveShareStore(business.db,roleId);
      const existing = candidates.get(id);
      if (existing) {
        if (existing.executionId!==input.executionId || existing.content!==content || existing.topicKey!==topicKey ||
          ((!shareThread || input.threadId) && existing.threadId!==input.threadId) || existing.expiresAt!==expiresAt || JSON.stringify(ids)!==JSON.stringify(existing.sourceEvidenceIds))
          throw new AppError(409,"SHARE_CANDIDATE_CONFLICT","该分享编号已用于不同内容");
        return;
      }
      const window = business.getDefaultWindow(roleId);
      const presence = new SceneLedgerStore(business.db,roleId).getWindowState(window.windowId,window.dialogueMode).state.contactPresence;
      // 只在首次建候选时绑定。重放沿用原来的来源，不能因新一次唤醒改变归属。
      const threadId = input.threadId ?? shareThread?.(input.topicKey, content);
      candidates.insert({
        candidateId:id,roleId,content,topicKey,executionId:input.executionId,sourceEvidenceIds:ids,
        ...(threadId && {threadId}),preferredChannel:presence==="face_to_face"?"scene":"phone",
        conversationRevision:input.conversationRevision ?? candidates.revision(window.windowId),
        createdAt:this.now().toISOString(),...(expiresAt && {expiresAt}),status:"pending",
      });
    }).immediate());
    return this.settleShare(roleId,id);
  }

  private settleShare(roleId:string,candidateId:string):ShareReceipt {
    // 输入或连接检查可能触发到期清理，在进入写事务之前读取。真正插入前再核验主窗、原件和当前渠道。
    const typing = this.isTyping(roleId);
    return this.access.withStore(roleId,({business}) => {
      const {db} = business;
      const window = business.getDefaultWindow(roleId);
      const windowId = window.windowId;
      let device: ShareContactState | undefined;
      try { device = this.mobileContact?.(roleId, windowId); }
      catch { /* 设备状态暂不可用时沿用原渠道，不阻塞来信。 */ }
      const store = new ConversationStore(db,roleId,this.timeZone);
      const candidates = new ProactiveShareStore(db,roleId);
      const now = this.now().toISOString();
      const before = this.shareListeners.size ? store.latestEventId(windowId) : null;
      const result = db.transaction(() => {
        const c = candidates.get(candidateId);
        if (!c) throw Error("SHARE_CANDIDATE_NOT_FOUND");
        if (c.status!=="pending") return {receipt:shareReceipt(c,windowId)};
        const autonomy = this.store(db,roleId);
        const activity = autonomy.getActivityByExecution(c.executionId);
        const presence = new SceneLedgerStore(db,roleId).getWindowState(windowId,window.dialogueMode).state.contactPresence;
        const context = candidates.context(c,windowId,now,typing);
        const channel = shareChannel(presence, c.preferredChannel, context, device);
        const audience = directAudience(roleId,windowId,channel);
        const resolver = new ExperienceResolver(db,roleId,audience);
        const thread = c.threadId ? new CharacterThreadService(db,roleId).history(c.threadId,audience)?.thread : undefined;
        const denied = activity?.wakeId.startsWith("role-exchange:") ||
          c.sourceEvidenceIds.some(id => !resolver.evidence(id)) || (c.threadId && !thread);
        let decision = reviewShare(c,context);
        if (thread?.expiresAt && thread.expiresAt <= now)
          decision = {status:"expired",reason:"THREAD_EXPIRED"};
        else if (denied || thread && thread.status !== "active" && thread.status !== "resolved")
          decision = {status:"cancelled",reason:"SOURCE_UNAVAILABLE"};
        else if (thread?.status === "resolved")
          decision = {status:"superseded",reason:"THREAD_RESOLVED"};
        else if (!decision && channel === "phone" && !phoneSpeech(c.content))
          decision = {status:"cancelled",reason:"PROACTIVE_EMPTY_SPEECH"};
        // 只延后普通主动闲聊，显式的桌面提醒保持原投递规则。挂断后重新复核候选。
        else if (!decision && this.talking(roleId) && !isUserReminderWake(activity?.wakeId))
          decision = {status:"scheduled",reason:"MOBILE_CALL_ACTIVE"};
        if (decision) {
          if (decision.status!=="scheduled") candidates.resolve(candidateId,decision.status,decision.reason,now);
          return {receipt:{candidateId,windowId,messageId:null,...decision} satisfies ShareReceipt};
        }
        const message = store.appendProactiveMessage({
          source:"autonomy_share",coplay:activity?.wakeId.startsWith("coplay/")===true,channel,
          windowId,content:c.content,executionId:c.executionId,now,
        });
        if (activity) autonomy.linkShare(activity.activityId, message.messageId, now);
        candidates.resolve(candidateId,"delivered","DELIVERED",now,message.messageId);
        if (thread) new CharacterThreadService(db,roleId).shared(thread,now);
        return {receipt:{candidateId,windowId,messageId:message.messageId,status:"delivered"} satisfies ShareReceipt,
          message,executionId:c.executionId};
      }).immediate();
      // 只有首次正式提交才通知。重放回执不再产生消息、活动、标注或推送。
      if (result.message) {
        const {message,executionId} = result;
        if (before!==null) {
          try {
            const share = store.sharesAfter(windowId,before).find(item => item.messageId===message.messageId);
            if (share) for (const listener of this.shareListeners) {
              try { listener({...share,roleId,windowId}); } catch { /* 单个订阅断开不影响其他订阅。 */ }
            }
          } catch { console.warn("SHARE_NOTICE_READ_FAILED"); }
        }
        try { this.proactiveMessageListener?.({channel:message.channel,roleId,windowId,messageId:message.messageId,executionId}); }
        catch { console.warn("SHARE_ANNOTATION_FAILED"); }
        this.notifyFeed("activity",roleId);
      }
      return result.receipt;
    });
  }

  consumePoint(roleId: string): {
    counted: boolean;
    exhausted: boolean;
    budget: AutonomyBudgetRecord;
  } {
    const result = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).consumePoint({
        now: this.now().toISOString(),
      }),
    );
    this.coplay.budgetChanged(roleId);
    return result;
  }

  reserveToolPoint(
    roleId: string,
    toolCallId: string,
  ): { counted: boolean; localDate: string } {
    return this.access.withStore(roleId, (storage) => {
      const result = this.store(
        storage.business.db,
        roleId,
      ).reserveToolPoint({
        toolCallId,
        now: this.now().toISOString(),
      });
      this.coplay.budgetChanged(roleId);
      if (result.exhausted) {
        throw new AutonomyBudgetExhaustedError(
          roleId,
          result.budget.dailyLimit,
          result.budget.usedPoints,
        );
      }
      return {
        counted: result.counted,
        localDate: result.localDate,
      };
    });
  }

  commitToolReservation(
    roleId: string,
    toolCallId: string,
  ): { counted: boolean; found: boolean } {
    const result = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).commitToolReservation({
        toolCallId,
        now: this.now().toISOString(),
      }),
    );
    this.coplay.budgetChanged(roleId);
    return result;
  }

  releaseToolReservation(roleId: string, toolCallId: string): void {
    this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).releaseToolReservation({
        toolCallId,
        now: this.now().toISOString(),
      }),
    );
  }

  getActivityByExecution(
    roleId: string,
    executionId: string,
  ): AutonomyActivityRecord | null {
    return this.access.withStore(roleId, (storage) =>
      this.store(
        storage.business.db,
        roleId,
      ).getActivityByExecution(executionId),
    );
  }

  pauseForBudget(
    roleId: string,
    input: {
      taskId: string;
      activityId: string | null;
      wakeId: string | null;
    },
  ): AutonomyWakeRecord {
    const now = this.now().toISOString();
    const wake = this.access.withStore(roleId, (storage) => {
      const store = this.store(storage.business.db, roleId);
      const task = storage.business.getTask(roleId, input.taskId);
      if (task.status === "active") {
        storage.business.pauseTask({
          roleId,
          taskId: input.taskId,
          endReason: "AUTONOMY_BUDGET_EXHAUSTED",
        });
      }
      if (input.activityId !== null) {
        const activity = store.getActivity(input.activityId);
        if (activity.status === "running") {
          store.updateActivity({
            activityId: input.activityId,
            status: "paused",
            now,
          });
        }
      }
      if (input.wakeId !== null) {
        const wake = store.getWake(input.wakeId);
        if (wake.status === "claimed") {
          store.completeWake({
            wakeId: input.wakeId,
            errorCode: "AUTONOMY_BUDGET_EXHAUSTED",
            now,
          });
        }
      }
      const existing = store.findPendingBudgetResume(input.taskId);
      if (existing !== null) {
        return existing;
      }
      return store.createWake({
        kind: "budget_resume",
        scheduledAt: nextLocalMidnightIso(this.now(), this.timeZone),
        intent: `额度已恢复，重新评估暂停的活动：${task.goal}`,
        taskId: input.taskId,
        now,
      });
    });
    this.notifyFeed("activity", roleId);
    this.notifyFeed("wake", roleId);
    return wake;
  }

  private store(db: Database.Database, roleId: string): AutonomyStore {
    return new AutonomyStore(db, roleId, this.timeZone);
  }
}

export function nextLocalMidnightIso(now: Date, timeZone?: string): string {
  const iso = now.toISOString();
  if (timeZone === undefined) {
    const local = new Date(now);
    return new Date(
      local.getFullYear(),
      local.getMonth(),
      local.getDate() + 1,
      0,
      0,
      0,
      0,
    ).toISOString();
  }
  const date = localDateFromIso(iso, timeZone);
  const [year, month, day] = date.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    throw new Error(`INVALID_LOCAL_DATE:${date}`);
  }
  const targetLocalMs = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
  let instant = targetLocalMs;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const offset = localTimeAsUtcMs(instant, timeZone) - instant;
    instant = targetLocalMs - offset;
  }
  return new Date(instant).toISOString();
}

function localTimeAsUtcMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instantMs));
  const value = (type: Intl.DateTimeFormatPartTypes): number => {
    const text = parts.find((part) => part.type === type)?.value ?? "0";
    return Number(text);
  };
  return Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour"),
    value("minute"),
    value("second"),
  );
}
