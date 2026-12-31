import { ThreadFeedbackService } from "../memory/thread-feedback-service.js";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";
import { experienceClock } from "../../domain/experience-clock.js";
import { mobileConcernCheck, mobileContactProjection } from "./mobile-contact-projection.js";
import type { MobileCognitionAuthority } from "../mobile/mobile-cognition-authority.js";
import { ConcernSignalStore } from "../../storage/memory/concern-signal-store.js";
import { addressesConcern, conveysConcern, isConcernQuestion, type ConcernSignal } from "../../domain/concern-signal.js";
import { transientThreadExpiry } from "../../domain/character-thread.js";
import { AutonomyScheduleService, schedulePermitsContact, type ScheduleCommand } from "./autonomy-schedule-service.js";
import { ReminderDeliveryService } from "./reminder-delivery-service.js";
import { AutonomyScheduleStore } from "../../storage/conversation/autonomy-schedule-store.js";
import { AutonomyArbitrationStore } from "../../storage/conversation/autonomy-arbitration-store.js";
import { createHash } from "node:crypto";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { conveysReminder } from "../../domain/reminder-speech.js";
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

// 同一件事后来重新发生时，只核对最近一次的原话，避免拿以前的答复挡住新的关怀。
function matchingQuestions(signals: readonly ConcernSignal[], speech: string) {
  const latest = new Map<string, ConcernSignal>();
  for (const signal of signals) {
    const previous = latest.get(signal.topicKey);
    if (!previous || previous.observedAt < signal.observedAt ||
        previous.observedAt === signal.observedAt && previous.status === "delivered") {
      latest.set(signal.topicKey, signal);
    }
  }
  return [...latest.values()].filter(s => isConcernQuestion(s.topicKey, speech));
}

export class AutonomyService {
  readonly coplay: CoplayBatches;
  private readonly now: () => Date;
  private readonly timeZone: string | undefined;
  private readonly onFeedChange:
    | ((topic: "wake" | "activity", roleId: string) => void)
    | undefined;
  private isTyping: (roleId:string) => boolean = () => false;
  private cognition?: MobileCognitionAuthority;
  private lastCall?: (roleId: string) => number | undefined;
  setContactProjection(authority: MobileCognitionAuthority, lastCall: (id: string) => number | undefined) {
    this.cognition = authority;
    this.lastCall = lastCall;
  }

  answeredConcerns(roleId: string, signals: readonly ConcernSignal[]): Set<string> {
    const answered = new Set<string>();
    if (!this.cognition || !signals.length) return answered;
    this.access.withStore(roleId, ({ business }) => {
      const { windowId } = business.getDefaultWindow(roleId);
      const local = signals.filter(s => s.scopeKey === "direct:" + windowId && s.timeDomain === "real_utc");
      if (!local.length) return;
      const check = mobileConcernCheck(business.db, roleId, windowId, business.getRole(roleId).builtinKey,
        this.now().getTime(), this.cognition);
      for (const s of local) if (check(s.topicKey, s.observedAt)) answered.add(s.signalId);
    });
    return answered;
  }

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

  scheduleCommand(roleId:string,command:ScheduleCommand) {
    const result=this.access.withStore(roleId,({business})=>new AutonomyScheduleService(business.db,roleId,this.timeZone)
      .command(command,this.now().toISOString()));
    if (command.operation!=="list") {
      this.wakeListener?.(roleId);
      this.notifyFeed("wake",roleId);
    }
    return result;
  }

  reconcileReminders(roleId:string,stopped=false,typing=false) {
    return this.access.withStore(roleId,({business:{db}})=>{
      const now=this.now().toISOString();
      const budget=this.store(db,roleId).getBudget(now);
      const reason=stopped?"ROLE_STOPPED":!budget.unlimited && budget.usedPoints>=budget.dailyLimit?"AUTONOMY_BUDGET_EXHAUSTED":undefined;
      new ReminderDeliveryService(db,roleId).reconcile(now,reason,typing);
      return reason;
    });
  }

  /** 桌面入口持有明确的用户操作，编辑后生成新版本与新物理唤醒。 */
  reviseSchedule(roleId:string,id:string,change:{expectedRevision:number;wakeAt:string;intent:string}) {
    const now=this.now().toISOString();
    if (!/(?:Z|[+-]\d\d:\d\d)$/u.test(change.wakeAt) || !(Date.parse(change.wakeAt)>Date.parse(now)))
      throw new AppError(400,"AUTONOMY_SCHEDULE_TIME_AMBIGUOUS","请指定明确的未来时间和时区");
    const result=this.access.withStore(roleId,({business:{db}})=>db.transaction(()=>{
      const schedules=new AutonomyScheduleStore(db,roleId,this.timeZone);
      const previous=schedules.mutable(id,change.expectedRevision);
      return schedules.create({id,origin:"desktop_user",intent:change.intent.trim(),dueAt:new Date(change.wakeAt).toISOString(),
        executionId:null,now,previous});
    }).immediate());
    this.wakeListener?.(roleId);
    this.notifyFeed("wake",roleId);
    return result;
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
    const wake = this.access.withStore(roleId, ({business:{db}}) => db.transaction(()=>{
      const store=this.store(db,roleId);
      const now=this.now().toISOString();
      if (input.taskId || input.kind==="budget_resume") return store.createWake({
        kind:input.kind ?? "scheduled",scheduledAt:input.wakeAt,intent:input.intent,
        sourceExecutionId:input.sourceExecutionId ?? null,taskId:input.taskId ?? null,now,
      });
      if (!input.intent.trim()) throw new AppError(400,"AUTONOMY_WAKE_INTENT_INVALID","自主安排目标不能为空");
      const id=randomUUID();
      const result=new AutonomyScheduleStore(db,roleId,this.timeZone).create({
        id,origin:source==="desktop-user"?"desktop_user":"independent",intent:input.intent.trim(),
        dueAt:new Date(wakeAt).toISOString(),executionId:input.sourceExecutionId ?? null,now,
        wakeId:source==="desktop-user"?USER_REMINDER_PREFIX+id:id,
      });
      return store.getWake(result.wakeId);
    }).immediate());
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

  enqueueFirstActivation(roleId: string, delayMs: number): void {
    this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).enqueueFirstActivation(this.now().toISOString(), delayMs),
    );
    this.notifyFeed("activity", roleId);
  }

  deferFirstActivation(roleId: string, cooldownMs: number): void {
    if (cooldownMs <= 0) return;
    const until = new Date(this.now().getTime() + cooldownMs).toISOString();
    this.access.withStore(roleId, storage => this.store(storage.business.db, roleId).deferFirstActivation(until));
  }

  peerBlocked(roleId:string,excludeWakeId?:string) {
    return this.access.withStore(roleId,({business}) => !!new AutonomyArbitrationStore(business.db)
      .findBlockingWake(roleId,this.now().toISOString(),"peer",excludeWakeId));
  }

  nextReminderCheck(roleId:string) {
    const now=this.now();
    return this.access.withStore(roleId,({business:{db}})=>{
      const row=db.prepare(`SELECT min(CASE WHEN status='candidate_pending' OR terminal_reason='USER_TYPING' THEN next_retry_at
        WHEN status='paused' THEN min(?,coalesce((SELECT expires_at FROM autonomy_schedules s WHERE s.schedule_id=d.schedule_id),?))
        ELSE NULL END) AS at FROM reminder_deliveries d WHERE role_id=? AND status IN ('pending','paused','candidate_pending')`)
        .pluck().get(nextLocalMidnightIso(now,this.timeZone),nextLocalMidnightIso(now,this.timeZone),roleId) as string|null;
      const deferred=db.prepare(`SELECT min(defer_until) FROM proactive_share_candidates
        WHERE role_id=? AND status='pending' AND defer_until IS NOT NULL`).pluck().get(roleId) as string|null;
      return Math.min(row ? Date.parse(row):Infinity,deferred ? Date.parse(deferred):Infinity);
    });
  }

  pendingWakes(roleId:string) {
    const policy=new AutonomyQuietPolicy(this.timeZone);
    return this.access.withStore(roleId,({business}) => this.store(business.db,roleId).pendingWakes().map(w=>{
      const at=Math.max(this.now().getTime(),Date.parse(w.scheduledAt));
      if (!Number.isFinite(at) || !policy.quiet(at) ||
        !w.wakeId.startsWith("role-exchange:contact:") && !w.scheduleId && !w.wakeId.startsWith("reflection:")) return w;
      const s=w.scheduleId ? new AutonomyScheduleStore(business.db,roleId).get(w.scheduleId) : undefined;
      if (s && this.quietAllowed(business.db,new Date(at).toISOString(),s)) return w;
      return {...w,scheduledAt:new Date(policy.next(at)).toISOString()};
    }));
  }

  nextPendingWake(roleId: string): AutonomyWakeRecord | null {
    return this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).nextPendingWake(),
    );
  }

  dueWake(roleId: string): AutonomyWakeRecord | null {
    return this.pendingWakes(roleId).find(w=>Date.parse(w.scheduledAt)<=this.now().getTime()) ?? null;
  }

  beginDueWake(roleId: string, windowId: string, coplay?: { wakeId: string; intent: string }, selectedWakeId?:string): BegunAutonomyWake | null {
    const begun = this.access.withStore(roleId, (storage) =>
      this.store(storage.business.db, roleId).beginDueWake({
        windowId, coplay,selectedWakeId,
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
    // 到期的关怀只是这轮可选的材料。只有实际说到它，才附带其来源及专属的静默、复核与结算。
    const speech = phoneSpeech(content);
    const concern = input.concern && addressesConcern(input.concern.topicKey, speech)
      ? input.concern : undefined;
    const ids = [...new Set([...(input.sourceEvidenceIds ?? []),...(concern?[concern.evidenceId]:[])])].sort();
    const topicKey = input.topicKey?.trim() || content.slice(0,100);
    const blocked = this.access.withStore(roleId,({business}) => business.db.transaction(() => {
      const candidates = new ProactiveShareStore(business.db,roleId);
      const existing = candidates.get(id);
      if (existing) {
        // 自动补上的来源不属于调用参数。重放只核对调用人当时提交的部分。
        const inferred = new Set(readShareClock(existing.clockFingerprint)?.questions?.map(row => row[2]));
        if (existing.executionId!==input.executionId || existing.content!==content || (!existing.scheduleId && existing.topicKey!==topicKey) ||
          ((!shareThread || input.threadId) && existing.threadId!==input.threadId) || (!existing.scheduleId && existing.expiresAt!==expiresAt) ||
          JSON.stringify(ids)!==JSON.stringify(existing.sourceEvidenceIds.filter(source => !inferred.has(source))))
          throw new AppError(409,"SHARE_CANDIDATE_CONFLICT","该分享编号已用于不同内容");
        return;
      }
      const reminders=new ReminderDeliveryService(business.db,roleId);
      const assignment=reminders.forExecution(input.executionId);
      // 同一轮可以另聊别的。只有说出委托事项的台词才能占用这次提醒及其静默例外。
      const reminder=assignment && conveysReminder(assignment.intent,speech) ? assignment : undefined;
      const window = business.getDefaultWindow(roleId);
      const scene=new SceneLedgerStore(business.db,roleId).getWindowState(window.windowId,window.dialogueMode).state;
      const presence=scene.contactPresence;
      const now=this.now().toISOString();
      const clock=experienceClock(now,scene.timeAndScene.clockMode==="story" ? scene.timeAndScene.storyTime : undefined,window.windowId);
      const quiet=!this.quietAllowed(business.db,now,reminder);
      if (quiet || !reminder && (clock.timeDomain==="story" || window.dialogueMode==="story")) {
        return {candidateId:id,windowId:window.windowId,messageId:null,status:"cancelled",
          reason:quiet?"AUTONOMY_QUIET_HOURS":"STORY_CLOCK_ACTIVE"} satisfies ShareReceipt;
      }
      // 只在首次建候选时绑定。重放沿用原来的来源，不能因新一次唤醒改变归属。
      const threadId = input.threadId ?? shareThread?.(input.topicKey, content);
      // 普通独处也能自行问到某件事。把确实问及的原件一并冻结，过期、撤改后不能退回普通分享。
      const questions = reminder ? [] : matchingQuestions(
        new ConcernSignalStore(business.db, roleId).liveConcerns(now, window.windowId), speech)
        .filter(s => s.status !== "delivered" && s.signalId !== concern?.signalId);
      const sources = [...new Set([...ids, ...questions.map(s => s.evidenceId)])].sort();
      candidates.insert({
        candidateId:id,roleId,content,topicKey:reminder?.topicKey ?? topicKey,executionId:input.executionId,sourceEvidenceIds:sources,
        clockFingerprint:JSON.stringify({clock:clock.fingerprint,
          ...(questions.length && {questions:questions.map(s => [s.signalId, s.revision, ids.includes(s.evidenceId) ? null : s.evidenceId])}),
          ...(concern && {signal:[concern.signalId,concern.revision]})}),
        ...(reminder && {scheduleId:reminder.scheduleId,scheduleRevision:reminder.revision}),
        ...(threadId && {threadId}),preferredChannel:presence==="face_to_face"?"scene":"phone",
        conversationRevision:input.conversationRevision ?? candidates.revision(window.windowId),
        createdAt:this.now().toISOString(),...(expiresAt && {expiresAt}),status:"pending",
      });
      if (reminder) reminders.attach(reminder,id,this.now().toISOString());
    }).immediate());
    return blocked ?? this.settleShare(roleId,id);
  }

  private quietAllowed(db:Database.Database,now:string,s?:import("../../storage/conversation/autonomy-schedule-store.js").Schedule) {
    return schedulePermitsContact(db, now, this.timeZone, s);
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
        const scene = new SceneLedgerStore(db,roleId).getWindowState(windowId,window.dialogueMode).state;
        const presence=scene.contactPresence;
        const actualClock=experienceClock(now,scene.timeAndScene.clockMode==="story" ? scene.timeAndScene.storyTime : undefined,windowId);
        const context = candidates.context(c,windowId,now,typing,this.timeZone);
        const channel = shareChannel(presence, c.preferredChannel, context, device);
        const speech = phoneSpeech(c.content);
        const visible = channel==="phone" ? speech : c.content;
        const audience = directAudience(roleId,windowId,channel);
        const resolver = new ExperienceResolver(db,roleId,audience);
        const thread = c.threadId ? new CharacterThreadService(db,roleId).history(c.threadId,audience)?.thread : undefined;
        const reminders=new ReminderDeliveryService(db,roleId);
        const schedule=c.scheduleId ? new AutonomyScheduleStore(db,roleId).get(c.scheduleId) : undefined;
        const current=schedule?.revision===c.scheduleRevision && schedule?.status==="candidate_pending" ? schedule : undefined;
        const signals=new ConcernSignalStore(db,roleId);
        const proof=readShareClock(c.clockFingerprint);
        const anchor=proof?.signal;
        // 旧版在途候选可能带有无关的关怀。原有来源权限仍要核验，交付只结算实际台词。
        const live = current && !anchor ? [] : signals.liveConcerns(now, windowId);
        const bound = anchor && live.find(s => s.signalId === anchor[0] && s.revision === anchor[1] && s.status !== "delivered");
        const questions = current ? [] : matchingQuestions(live, speech);
        const missing = proof?.questions?.some(([id, revision]) => !questions.some(s =>
          s.signalId === id && s.revision === revision && s.status !== "delivered"));
        const explicit = bound && addressesConcern(bound.topicKey, speech) ? bound : undefined;
        // 已送达的原件只用来核对后来获准看见的手机答复，不重复结算。
        const mentionedConcerns = questions.filter(s => s.signalId !== explicit?.signalId);
        const active = mentionedConcerns.filter(s => s.status !== "delivered");
        if (explicit) active.unshift(explicit);
        const signal = active[0];
        const eligible = Math.max(...active.map(s => Date.parse(s.eligibleAt)));
        const changed=!proof || proof.clock!==undefined && proof.clock!==actualClock.fingerprint;
        const denied = missing || !!anchor && !bound || !!c.scheduleId && (!current || !reminders.valid(current,now)) || activity?.wakeId.startsWith("role-exchange:") ||
          c.sourceEvidenceIds.some(id => !resolver.evidence(id)) || (c.threadId && !thread);
        const builtinKey = business.getRole(roleId).builtinKey;
        const contact = mobileContactProjection(db, roleId, windowId, builtinKey,
          Date.parse(now), this.talking(roleId), explicit?.topicKey ?? "", this.cognition, this.lastCall?.(roleId),
          explicit?.observedAt, mentionedConcerns);
        // 有效牵挂的原话及更早的答复不能用来核销它自己。独立的联系限制仍按完整原件复核。
        const reviewContext = signal && !current
          ? { ...context, recent: context.recent.filter(line => !line.createdAt || line.createdAt > signal.observedAt) }
          : context;
        let decision = reviewShare(c,reviewContext,visible);
        if (current?.expiresAt && current.expiresAt<=now) decision={status:"expired",reason:"REMINDER_EXPIRED"};
        else if (thread?.expiresAt && thread.expiresAt <= now)
          decision = {status:"expired",reason:"THREAD_EXPIRED"};
        else if (denied || thread && thread.status !== "active" && thread.status !== "resolved")
          decision = {status:"cancelled",reason:"SOURCE_UNAVAILABLE"};
        else if (contact.answered) decision={status:"superseded",reason:"MOBILE_CONCERN_ANSWERED"};
        else if (mentionedConcerns.some(s => s.status === "delivered"))
          decision={status:"superseded",reason:"CONCERN_ALREADY_DELIVERED"};
        else if (!current && !signal && contact.recent && /^(?:你好|嗨|哈喽|在吗|早安|晚安|最近怎么样|忙吗)[呀啊呢嘛吗？?！!。～~ ]*$/u.test(c.content))
          decision={status:"superseded",reason:"MOBILE_RECENT_CONTACT"};
        else if (changed || !current && (actualClock.timeDomain==="story" || window.dialogueMode==="story"))
          decision={status:"cancelled",reason:"SHARE_CLOCK_CHANGED"};
        else if (channel!==c.preferredChannel && channel==="phone" &&
          (speech!==c.content.trim() || /(?:递给你|拉住你|看着你|摸摸你|走到你|塞进你|握住你|凑到你|在你耳边|当面|伸手|轻拍|抬手|俯身|拥住)/u.test(c.content)))
          decision={status:"cancelled",reason:"SHARE_CHANNEL_CHANGED"};
        else if (thread?.status === "resolved")
          decision = {status:"superseded",reason:"THREAD_RESOLVED"};
        // 终态不能被临时静默改成稍后再发。旧候选、换频道和重启后的候选也在发布事务内复核。
        if (!decision || decision.status==="scheduled") {
          if (!visible || current && !speech) decision={status:"cancelled",reason:"PROACTIVE_EMPTY_SPEECH"};
          else if (current && !conveysReminder(current.intent,speech))
            decision={status:"cancelled",reason:"REMINDER_SUBJECT_MISMATCH"};
          else if (signal && new AutonomyQuietPolicy(this.timeZone).concernQuiet(now))
            decision={status:"scheduled",reason:"CONCERN_QUIET_HOURS"};
          else if (eligible > Date.parse(now)) decision={status:"scheduled",reason:"CONCERN_NOT_DUE"};
          else if (!this.quietAllowed(db,now,current)) decision={status:"scheduled",reason:"AUTONOMY_QUIET_HOURS"};
          else if (!decision && contact.talking && !current)
            decision = {status:"scheduled",reason:"MOBILE_CALL_ACTIVE"};
        }
        if (decision) {
          const deferred = decision.status==="scheduled" && ["CONCERN_QUIET_HOURS","AUTONOMY_QUIET_HOURS","CONCERN_NOT_DUE"].includes(decision.reason);
          const resume = deferred ? new Date(new AutonomyQuietPolicy(this.timeZone)
            .next(Math.max(Date.parse(now), eligible), !!signal)).toISOString() : null;
          db.prepare("UPDATE proactive_share_candidates SET defer_until=? WHERE role_id=? AND candidate_id=?")
            .run(resume,roleId,candidateId);
          if (current) reminders.settle(current,now,decision.status,decision.reason,undefined,resume ?? undefined);
          if (decision.status!=="scheduled") candidates.resolve(candidateId,decision.status,decision.reason,now);
          return {receipt:{candidateId,windowId,messageId:null,...decision} satisfies ShareReceipt};
        }
        const message = store.appendProactiveMessage({
          source:"autonomy_share",coplay:activity?.wakeId.startsWith("coplay/")===true,channel,
          windowId,content:c.content,executionId:c.executionId,now,
        });
        if (activity) autonomy.linkShare(activity.activityId, message.messageId, now);
        candidates.resolve(candidateId,"delivered","DELIVERED",now,message.messageId);
        db.prepare("UPDATE proactive_share_candidates SET delivery_channel=?,defer_until=NULL WHERE role_id=? AND candidate_id=?")
          .run(channel,roleId,candidateId);
        for (const item of active) signals.mark(item.signalId,"delivered");
        if (current) reminders.settle(current,now,"delivered","DELIVERED",message.messageId);
        const threads=new CharacterThreadService(db,roleId);
        // 事件可能安排在数日后，仍可按有效信号关心，但不能倒填一条已经过期的短期牵挂。
        const mentioned=thread?.kind === "concern" && !conveysConcern(thread.description,speech) ? undefined : thread;
        const deliveredThread=mentioned ?? (signal && !current && transientThreadExpiry(signal.observedAt)>now ? threads.propose({
          kind:"concern",subjectIds:["player"],description:signal.topicKey,sourceEvidenceIds:[signal.evidenceId],salience:0.7,
        },now) : undefined);
        if (deliveredThread?.status==="active" && (!deliveredThread.expiresAt || deliveredThread.expiresAt>now)) {
          const raised=threads.shared(deliveredThread,now);
          if (!current) new ThreadFeedbackService(db,roleId).delivered(raised,message.messageId,windowId,now);
        }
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
    const wake = this.access.withStore(roleId, (storage) => storage.business.db.transaction(()=>{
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
      // 反思的有效期、退避与消耗次数只归原机会管理。普通任务才创建独立的午夜唤醒。
      const original = input.wakeId ? store.getWake(input.wakeId) : undefined;
      if (original && (original.reflectionOpportunityId || original.wakeId.startsWith("reflection:"))) {
        store.cancelPendingBudgetResumes(input.taskId, "REFLECTION_RETRY_ONLY", now);
        return original;
      }
      const existing = store.findPendingBudgetResume(input.taskId);
      const resume=existing ?? store.createWake({
        kind: "budget_resume",
        scheduledAt: nextLocalMidnightIso(this.now(), this.timeZone),
        intent: `额度已恢复，重新评估暂停的活动：${task.goal}`,
        taskId: input.taskId,
        now,
      });
      if (input.wakeId) new ReminderDeliveryService(storage.business.db,roleId).bindBudgetResume(input.wakeId,resume.wakeId,now);
      return store.getWake(resume.wakeId);
    }).immediate());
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

/** V81 普通分享没有指纹，关怀只带原件编号和修订。损坏的指纹不能绕开复核。 */
type QuestionProof = [string, number, string | null];
function readShareClock(raw?:string|null):{clock?:string;signal?:[string,number];questions?:QuestionProof[]}|undefined {
  if (raw==null) return {};
  try {
    const proof:unknown=JSON.parse(raw);
    const legacy=Array.isArray(proof);
    if (!legacy && (!proof || typeof proof!=="object" || !("clock" in proof) || typeof proof.clock!=="string")) return;
    const signal=legacy ? proof : proof && typeof proof==="object" && "signal" in proof ? proof.signal : undefined;
    if (signal!==undefined && (!Array.isArray(signal) || signal.length!==2 || !signal[0] ||
        typeof signal[0]!=="string" || !Number.isSafeInteger(signal[1]) || signal[1]<1)) return;
    const questions = !legacy && proof && typeof proof === "object" && "questions" in proof ? proof.questions : undefined;
    if (questions !== undefined && (!Array.isArray(questions) || questions.some(q =>
      !Array.isArray(q) || q.length !== 3 || typeof q[0] !== "string" || !q[0] || !Number.isSafeInteger(q[1]) || q[1] < 1 ||
      q[2] !== null && typeof q[2] !== "string"))) return;
    return { ...(!legacy && {clock:(proof as {clock:string}).clock}), ...(signal && {signal:signal as [string,number]}),
      ...(questions && {questions: questions as QuestionProof[]}) };
  } catch { return; }
}
