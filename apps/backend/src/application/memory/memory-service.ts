import { formationClues,coversClue } from "./memory-formation-coverage.js";
import { parseFormationResponse,type FormationIssue } from "./memory-formation-parser.js";
import { MemoryFormationUnitStore } from "../../storage/memory/memory-formation-unit-store.js";
import { reconcileCognitionInvalidations } from "../../storage/role/mobile-cognition-store.js";
import { CharacterThreadService } from "./character-thread-service.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";
import { peerRanges, settlePeers } from "./peer-review.js";
import { peerHistory } from "./peer-memory.js";
import type { FactAuthority, MemoryDecision } from "../../domain/memory-fact.js";
import { outcomeEvidence } from "../../storage/memory/memory-outcome-evidence.js";
import { MemoryFactStore } from "../../storage/memory/memory-fact-store.js";
import { ExperienceResolver } from "./experience-resolver.js";
import { markLocalUsage } from "../../storage/core/pending-usage.js";
import { randomUUID } from "node:crypto";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { readEvidenceMessageContext } from "../../storage/memory/memory-store-types.js";
import { groundMessageClaim, groundPeerCommitment, groundRelease } from "./memory-claim-evidence.js";
import { PeerMemoryStore } from "../../storage/memory/peer-memory-store.js";
import {
  DEFAULT_MEMORY_BUDGET_CHARS,
  DEFAULT_MEMORY_RETRY_DELAYS_MS,
  DEFAULT_OUTPUT_RESERVE_CHARS,
  type DailySummaryBrief,
  type MemoryBatchRecord,
  type MemoryClaim,
  type MemoryClaimRecord,
  type MemoryFormationInput,
  type MemoryFormationResponse,
  type MemoryModelCapacity,
  type MemoryModelInfo,
  type MemoryModelPort,
  type MemoryOperation,
  type MemoryTriggerKind,
  type RefineCandidateBrief,
  type RelatedEventBrief,
} from "../../domain/memory.js";
import {
  AppError,
  MemoryOperationInvalidError,
  MemoryVersionConflictError,
} from "../../domain/errors.js";
import type {
  MemoryStore,
  NextSegment,
  RoomEvidenceDrainScope,
  StartedBatch,
} from "../../storage/memory/memory-store.js";
import type { ModelUsage } from "../../domain/model.js";
import type { TokenUsageCallEvent } from "../../domain/token-usage.js";

export const DEFAULT_WINDOW_BASE_MESSAGES = 60;
export const DEFAULT_TRIGGER_STEP_MESSAGES = 20;
export const DEFAULT_MEMORY_IDLE_MS = 86_400_000;
export const DEFAULT_COLD_START_MESSAGES = 16;
export const DEFAULT_COLD_START_FAST_TRACK_MESSAGES = 8;
export const DEFAULT_COLD_START_RETAIN_MESSAGES = 4;

export interface OrganizedWindowProgress {
  windowId: string;
  maxMessageSeq: number;
}

export interface OrganizedRoomProgress {
  roomId: string;
  maxEvidenceSequence: number;
}

export interface MemoryServiceOptions {
  modelInfo?: MemoryModelInfo;
  budgetChars?: number;
  outputReserveChars?: number;
  /** 按绑定模型声明容量时启用完整预算核算（GAP-04）；缺省保持既有保守行为。 */
  capacity?: MemoryModelCapacity;
  /** 请求组装的固定开销估算（系统提示与 JSON 骨架）。 */
  requestOverheadChars?: number;
  /** 同伴往来的额外说明只计入群聊、角色互聊的批次。 */
  peerOverheadChars?: number;
  retryDelaysMs?: readonly number[];
  windowBaseMessages?: number;
  triggerStepMessages?: number;
  retainWindowBaseMessages?: number;
  /** 阶段三 #12：新角色尚未完成首次记忆整理前的冷启动阈值（0 表示关闭，保持既有稳态阈值）。 */
  coldStartMessages?: number;
  /** 冷启动期内出现承诺/偏好/过敏等高价值线索时的更早快速通道阈值。 */
  coldStartFastTrackMessages?: number;
  /** 冷启动首轮整理时保留在滑窗中的最新消息数，避免被 60 条稳态留存窗挡住首轮沉淀。 */
  coldStartRetainMessages?: number;
  idleMs?: number;
  timeZone?: string;
  now?: () => Date;
  onModelCallFinished?: (event: TokenUsageCallEvent) => void;
}

/** 整理请求中除证据片段以外的固定与上下文内容。 */
interface BatchContext {
  openThreads: MemoryFormationInput["openThreads"];
  peerHistory?: MemoryFormationInput["peerHistory"];
  roleName: string;
  currentRound: number;
  refineCandidates: RefineCandidateBrief[];
  summaryCandidates: DailySummaryBrief[];
  relatedEvents: RelatedEventBrief[];
}

export interface MemoryBatchRunResult {
  batchId: string | null;
  status: "completed" | "failed" | "partial" | "none";
  operations: number;
  evidenceProcessed: number;
  errorCode: string | null;
  maintenance: boolean;
  processedWindows?: OrganizedWindowProgress[];
  hasDirectInput?: boolean;
  sourceIds?:string[];
  issues?:FormationIssue[];
  processedRoom?: OrganizedRoomProgress;
}

export interface MemoryDrainResult {
  status: "completed" | "failed" | "partial" | "none";
  batches: MemoryBatchRunResult[];
  operations: number;
  evidenceProcessed: number;
  triggerKinds: MemoryTriggerKind[];
  organizedWindows: OrganizedWindowProgress[];
  organizedRooms: OrganizedRoomProgress[];
}

export class MemoryService {
  private readonly store: MemoryStore;
  private readonly model: MemoryModelPort;
  private readonly modelInfo: MemoryModelInfo;
  private readonly budgetChars: number;
  private readonly outputReserveChars: number;
  private readonly capacity: MemoryModelCapacity | null;
  private readonly requestOverheadChars: number;
  private readonly peerOverheadChars: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly windowBaseMessages: number;
  private readonly triggerStepMessages: number;
  private readonly retainWindowBaseMessages: number;
  private readonly coldStartMessages: number;
  private readonly coldStartFastTrackMessages: number;
  private readonly coldStartRetainMessages: number;
  private readonly idleMs: number;
  private readonly timeZone: string | undefined;
  private readonly now: () => Date;
  private readonly onModelCallFinished: ((event: TokenUsageCallEvent) => void) | undefined;

  constructor(
    store: MemoryStore,
    model: MemoryModelPort,
    options: MemoryServiceOptions = {},
  ) {
    this.store = store;
    this.model = model;
    this.modelInfo = options.modelInfo ?? {
      modelName: "offline-memory",
      protocol: "openai-chat",
    };
    this.capacity = options.capacity ?? null;
    this.budgetChars = options.budgetChars ?? DEFAULT_MEMORY_BUDGET_CHARS;
    this.outputReserveChars =
      options.capacity?.maxOutputChars ??
      options.outputReserveChars ??
      DEFAULT_OUTPUT_RESERVE_CHARS;
    this.requestOverheadChars = Math.max(0, options.requestOverheadChars ?? 2_000);
    this.peerOverheadChars = Math.max(0, options.peerOverheadChars ?? 0);
    this.retryDelaysMs =
      options.retryDelaysMs ?? DEFAULT_MEMORY_RETRY_DELAYS_MS;
    this.windowBaseMessages = Math.max(
      0,
      options.windowBaseMessages ?? DEFAULT_WINDOW_BASE_MESSAGES,
    );
    this.triggerStepMessages = Math.max(
      1,
      options.triggerStepMessages ?? DEFAULT_TRIGGER_STEP_MESSAGES,
    );
    this.retainWindowBaseMessages = Math.max(
      0,
      options.retainWindowBaseMessages ?? 0,
    );
    this.coldStartMessages = Math.max(0, options.coldStartMessages ?? 0);
    this.coldStartFastTrackMessages =
      this.coldStartMessages > 0
        ? Math.max(
            0,
            Math.min(
              this.coldStartMessages,
              options.coldStartFastTrackMessages ?? DEFAULT_COLD_START_FAST_TRACK_MESSAGES,
            ),
          )
        : 0;
    this.coldStartRetainMessages =
      this.coldStartMessages > 0
        ? Math.max(
            0,
            Math.min(
              this.coldStartMessages - 1,
              options.coldStartRetainMessages ?? DEFAULT_COLD_START_RETAIN_MESSAGES,
            ),
          )
        : 0;
    this.idleMs = options.idleMs ?? DEFAULT_MEMORY_IDLE_MS;
    this.timeZone = options.timeZone;
    this.now = options.now ?? (() => new Date());
    this.onModelCallFinished = options.onModelCallFinished;
  }

  /**
   * 证据片段可用的字符预算：声明容量时按
   * maxInputChars − 输出预留 − 固定开销 − 请求骨架核算；
   * 请求骨架按序列化后的实际长度计算（含转义与证据元数据），
   * 未声明容量时保持既有保守预算（仅约束证据装载）。
   */
  private effectiveEvidenceBudget(baseChars: number): number {
    if (this.capacity === null) {
      return this.budgetChars;
    }
    const budget =
      this.capacity.maxInputChars -
      this.outputReserveChars -
      this.requestOverheadChars -
      baseChars;
    if (budget <= 0) {
      throw new AppError(
        502,
        "MEMORY_CAPACITY_EXCEEDED",
        "整理请求的上下文与输出预留超出模型可用容量",
        {
          maxInputChars: this.capacity.maxInputChars,
          outputReserveChars: this.outputReserveChars,
          baseChars,
          requestOverheadChars: this.requestOverheadChars,
        },
      );
    }
    return budget;
  }

  /** 不含证据片段的整理请求序列化长度；证据条目按逗号分隔追加。 */
  private requestBaseChars(
    roleId: string,
    batchId: string,
    context: BatchContext,
  ): number {
    return Array.from(
      JSON.stringify({
        roleId,
        roleName: context.roleName,
        batchId,
        currentRound: context.currentRound,
        evidence: [],
        ...(context.openThreads?.length && {openThreads:context.openThreads}),
        ...(context.peerHistory?.length && {peerHistory:context.peerHistory}),
        relatedEvents: context.relatedEvents,
        refineCandidates: context.refineCandidates,
        summaryCandidates: context.summaryCandidates,
      }),
    ).length;
  }

  private assertRequestCapacity(input: MemoryFormationInput): void {
    if (this.capacity === null) {
      return;
    }
    const serializedChars = Array.from(JSON.stringify(input)).length;
    const requestOverheadChars = this.requestOverheadChars + (input.evidence.some(e =>
      e.sourceKind === "group_turn" || e.sourceKind === "role_exchange") ? this.peerOverheadChars : 0);
    const totalChars = serializedChars + requestOverheadChars + this.outputReserveChars;
    if (totalChars > this.capacity.maxInputChars) {
      throw new AppError(
        502,
        "MEMORY_CAPACITY_EXCEEDED",
        "整理请求超过模型声明容量",
        {
          maxInputChars: this.capacity.maxInputChars,
          serializedChars,
          requestOverheadChars,
          outputReserveChars: this.outputReserveChars,
          totalChars,
        },
      );
    }
  }

  applyDecision(roleId: string, decision: MemoryDecision, authority: FactAuthority = "background") {
    return new MemoryFactStore(this.store.getDatabase(), roleId).apply(decision, this.now().toISOString(), authority);
  }

  onEvidenceRegistered(roleId: string): void {
    const now = this.now();
    const steadyThreshold = this.windowBaseMessages + this.triggerStepMessages;
    const inColdStart =
      this.coldStartMessages > 0 && !this.store.hasMaterializedDirectMemory(roleId);
    const coldRetain = Math.min(this.retainWindowBaseMessages, this.coldStartRetainMessages);
    for (const stats of this.store.pendingMessageStats(roleId)) {
      const fastTrackReady =
        inColdStart &&
        this.coldStartFastTrackMessages > 0 &&
        stats.count >= this.coldStartFastTrackMessages &&
        stats.count < this.coldStartMessages &&
        this.store.hasHighValuePendingMessage(roleId, stats.windowId, coldRetain);
      const threshold = inColdStart
        ? (fastTrackReady ? this.coldStartFastTrackMessages : this.coldStartMessages)
        : steadyThreshold;
      if (stats.count >= threshold) {
        this.store.enqueueTrigger({
          roleId,
          kind: "message_threshold",
          windowId: stats.windowId,
          coldStart: inColdStart,
          now: now.toISOString(),
        });
      }
    }
    this.checkIdle(roleId, now);
  }

  checkIdle(roleId: string, now = this.now()): void {
    const cutoff = new Date(now.getTime() - this.idleMs).toISOString();
    for (const stats of this.store.pendingMessageStats(roleId)) {
      const lastActivityAt = stats.lastWindowActivityAt ?? stats.lastOccurredAt;
      if (stats.count >= 1 && lastActivityAt <= cutoff) {
        this.store.enqueueTrigger({
          roleId,
          kind: "idle",
          windowId: stats.windowId,
          now: now.toISOString(),
        });
      }
    }
  }

  onTaskFinished(roleId: string, taskId: string): void {
    if (this.store.pendingTaskEvidenceCount(roleId, taskId) > 0) {
      this.store.enqueueTrigger({
        roleId,
        kind: "task_end",
        taskId,
        now: this.now().toISOString(),
      });
    }
  }

  enqueueManual(roleId: string): { triggerId: string; duplicate: boolean } {
    return this.store.enqueueTrigger({
      roleId,
      kind: "manual",
      now: this.now().toISOString(),
    });
  }

  async runBatch(
    roleId: string,
    options: {
      scope?: RoomEvidenceDrainScope;
      excludeRooms?: boolean;
      includeDeferred?: boolean;
      includeRefinement?: boolean;
      maintenanceOnly?: boolean;
      priorityOnly?: boolean;
      includeAllPending?: boolean;
      includeAllWindowIds?: ReadonlyArray<string | null>;
      preferredWindowIds?: ReadonlyArray<string | null>;
      /** 同一冷启动 drain 拆分为多预算批时保持冷启动留存，且仅作用于已触发目标窗口（Codex M12-1）。 */
      coldStartWindowIds?: ReadonlyArray<string | null>;
      /** 标记来自 runPending() 调度，无冷启动窗口触发（如仅 task_end）时不擅自放低无关窗口留存（Codex M12-1）。 */
      fromRunPending?: boolean;
    } = {},
  ): Promise<MemoryBatchRunResult> {
    reconcileCognitionInvalidations(this.store.getDatabase());
    const startedAt = this.now().toISOString();
    let initialBudget: number;
    try {
      const initialContext = this.prepareBatchContext(roleId);
      initialBudget = this.effectiveEvidenceBudget(
        this.requestBaseChars(roleId, "0".repeat(36), initialContext),
      );
    } catch (error) {
      if (isCapacityExceeded(error)) {
        return {
          batchId: null,
          status: "failed",
          operations: 0,
          evidenceProcessed: 0,
          errorCode: error.code,
          maintenance: false,
        };
      }
      throw error;
    }
    const units=new MemoryFormationUnitStore(this.store.getDatabase(),roleId);
    if (!options.scope && !options.maintenanceOnly && !options.fromRunPending) units.prepareRepair(startedAt);
    const coldWindowIds =
      this.coldStartMessages > 0 && options.coldStartWindowIds?.length
        ? options.coldStartWindowIds
        : undefined;
    const directColdStart =
      this.coldStartMessages > 0 &&
      !coldWindowIds &&
      options.fromRunPending !== true &&
      !this.store.hasMaterializedDirectMemory(roleId);
    const effectiveRetain = directColdStart
      ? Math.min(this.retainWindowBaseMessages, this.coldStartRetainMessages)
      : this.retainWindowBaseMessages;
    let batch: StartedBatch | null;
    try {
      batch = this.store.startBatch({
        roleId,
        ...(!options.scope && !options.maintenanceOnly && (options.priorityOnly ?? this.store.hasPriorityEvidence(roleId,startedAt)) && {priorityOnly:true}),
        ...(options.scope && { scope: options.scope }),
        ...(options.excludeRooms && { excludeRooms: true }),
        budgetChars: initialBudget,
        outputReserveChars: this.outputReserveChars,
        ...(effectiveRetain > 0
          ? { retainWindowBaseMessages: effectiveRetain }
          : {}),
        ...(coldWindowIds
          ? {
              coldStartWindowIds: coldWindowIds,
              coldStartRetainMessages: this.coldStartRetainMessages,
            }
          : {}),
        ...(options.preferredWindowIds?.length
          ? { preferredWindowIds: options.preferredWindowIds }
          : {}),
        ...(options.includeDeferred !== undefined
          ? { includeDeferred: options.includeDeferred }
          : {}),
        ...(options.includeRefinement !== undefined
          ? { includeRefinement: options.includeRefinement }
          : {}),
        ...(options.maintenanceOnly !== undefined
          ? { maintenanceOnly: options.maintenanceOnly }
          : {}),
        ...(options.includeAllPending !== undefined
          ? { includeAllPending: options.includeAllPending }
          : {}),
        ...(options.includeAllWindowIds !== undefined
          ? { includeAllWindowIds: options.includeAllWindowIds }
          : {}),
        now: startedAt,
      });
    } catch (error) {
      if (isBatchConflict(error)) {
        return {
          batchId: null,
          status: "none",
          operations: 0,
          evidenceProcessed: 0,
          errorCode: "MEMORY_BATCH_CONFLICT",
          maintenance: false,
        };
      }
      if (isCapacityExceeded(error)) {
        return {
          batchId: null,
          status: "failed",
          operations: 0,
          evidenceProcessed: 0,
          errorCode: error.code,
          maintenance: false,
        };
      }
      throw error;
    }
    if (!batch) {
      return {
        batchId: null,
        status: "none",
        operations: 0,
        evidenceProcessed: 0,
        errorCode: null,
        maintenance: false,
      };
    }
    let operations = 0;
    const issues:FormationIssue[]=[];
    let uncovered=false;
    let maintenanceCall = batch.maintenance;
    try {
      while (true) {
        // 候选与关联事件会随操作变化，逐轮按最新内容重测预算。
        const context = this.prepareBatchContext(roleId, batch.evidence.map(item => item.content.slice(0, 2000)).join("\n").slice(0, 16000).toLowerCase(),
          batch.roomId, batch.evidence.map(item => item.evidence.evidenceId));
        const social = batch.evidence.filter(({evidence:e}) => e.sourceKind === "group_turn" || e.sourceKind === "role_exchange");
        if (social.length) context.peerHistory = peerHistory(this.store.getDatabase(),roleId,this.now().toISOString(),
          social.map(item => item.evidence.evidenceId));
        let next: NextSegment[] = [];
        if (!batch.maintenance) {
          const budget = this.effectiveEvidenceBudget(
            this.requestBaseChars(roleId, batch.batch.batchId, context) + (social.length ? this.peerOverheadChars : 0),
          );
          next = this.store.getNextSegments(
            roleId,
            batch.batch.batchId,
            budget,
            { serialized: this.capacity !== null },
          );
        }
        maintenanceCall = false;
        if (next.length === 0 && !batch.maintenance) {
          break;
        }
        const callId = this.startModelCall(
          roleId,
          batch.batch,
          this.now().toISOString(),
        );
        let response: MemoryFormationResponse | null = null;
        let callUsage: ModelUsage | null = null;
        let callMeta: MemoryModelInfo = this.modelInfo;
        let modelInvoked = false;
        let failureCode: string | null = null;
        try {
          const modelInput = this.buildModelInput(
            roleId,
            batch.batch,
            next,
            context,
          );
          const repairClues=units.register(next,batch.batch.batchId,this.now().toISOString(),formationClues);
          if (repairClues.length) modelInput.repairClues=repairClues;
          this.assertRequestCapacity(modelInput);
          modelInvoked = true;
          const ranges = peerRanges(this.store.getDatabase(),roleId,this.now().toISOString(),next);
          const raw = await this.model.form(modelInput, {
            onUsage: (usage) => {
              callUsage = usage;
            },
            onModelInfo: (info) => {
              callMeta = info;
            },
          });
          const parsed=parseFormationResponse(raw,this.capacity?.maxOutputChars);
          const result=this.applyResponse(roleId,batch,next,parsed,context,ranges);
          response=result.applied;
          uncovered ||= result.uncovered;
          issues.push(...parsed.issues);
          if (parsed.issues.length) this.store.getDatabase().prepare("UPDATE model_calls SET raw_response_json=? WHERE model_call_id=?")
            .run(JSON.stringify({formationIssues:parsed.issues.slice(0,100)}),callId);
        } catch (error) {
          failureCode =
            error instanceof MemoryOperationInvalidError ||
            error instanceof MemoryVersionConflictError ||
            isCapacityExceeded(error)
              ? error.code
              : "MEMORY_MODEL_FAILED";
        }
        if (failureCode !== null) {
          this.finishModelCall(roleId, callId, "failed", failureCode, callUsage, callMeta, modelInvoked);
          this.store.finishBatch({
            roleId,
            batchId: batch.batch.batchId,
            status: "failed",
            errorCode: failureCode,
            nextRetryAt: new Date(
              this.now().getTime() + this.retryDelayForBatch(batch),
            ).toISOString(),
            now: this.now().toISOString(),
          });
          units.failedRepair(batch.batch.batchId,this.now().toISOString());
          return {
            batchId: batch.batch.batchId,
            status: "failed",
            operations,
            evidenceProcessed: 0,
            errorCode: failureCode,
            maintenance: batch.maintenance,
          };
        }
        this.finishModelCall(roleId, callId, "succeeded", null, callUsage, callMeta, modelInvoked);
        operations += response?.operations.length ?? 0;
        if (batch.maintenance) {
          break;
        }
      }
      const errorCode=uncovered?"MEMORY_HIGH_VALUE_UNCOVERED":issues.length?"MEMORY_FORMATION_PARTIAL":null;
      this.store.finishBatch({
        roleId,
        batchId: batch.batch.batchId,
        status: errorCode?"partial":"completed",errorCode,
        now: this.now().toISOString(),
      });
      const batchEvidence = new Set(
        batch.evidence.map((item) => item.evidence.evidenceId),
      );
      const processedEvidences = this.store
        .listEvidence(roleId)
        .filter(
          (item) =>
            batchEvidence.has(item.evidenceId) &&
            item.processingStatus === "processed",
        );
      const processedWindows = batch.maintenance
        ? []
        : this.summarizeProcessedWindows(processedEvidences);
      return {
        batchId: batch.batch.batchId,
        status:errorCode?"partial":"completed",
        operations,
        evidenceProcessed: processedEvidences.length,
        errorCode,...(issues.length && {issues}),
        maintenance: batch.maintenance,
        processedWindows,
        sourceIds:processedEvidences.map(item=>item.evidenceId),
        // 观察进度仍同步所有已整理消息。只由用户原话或正式故事轮续接反思，分享、互聊和反思本身不自激。
        hasDirectInput: processedWindows.length>0 && !!this.store.getDatabase().prepare(`SELECT 1 FROM messages m
          JOIN windows w USING(window_id) LEFT JOIN executions x ON x.execution_id=m.execution_id
          WHERE w.role_id=? AND w.source<>'nowadays-autonomy' AND m.deleted_at IS NULL
          AND (m.sender='user' OR x.story_intent_id IS NOT NULL)
          AND m.message_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(roleId,
            JSON.stringify(processedEvidences.filter(e => e.sourceKind==="message").map(e => e.sourceId))),
        ...(batch.roomId && processedEvidences.length > 0 && {
          processedRoom: { roomId: batch.roomId, maxEvidenceSequence: processedEvidences.at(-1)!.roleSequence },
        }),
      };
    } catch (error) {
      const code =
        error instanceof MemoryOperationInvalidError ||
        error instanceof MemoryVersionConflictError ||
        isCapacityExceeded(error)
          ? error.code
          : "MEMORY_BATCH_FAILED";
      this.store.finishBatch({
        roleId,
        batchId: batch.batch.batchId,
        status: "failed",
        errorCode: code,
        nextRetryAt: new Date(
          this.now().getTime() + this.retryDelayForBatch(batch),
        ).toISOString(),
        now: this.now().toISOString(),
      });
      return {
        batchId: batch.batch.batchId,
        status: "failed",
        operations,
        evidenceProcessed: 0,
        errorCode: code,
        maintenance: batch.maintenance,
      };
    }
  }

  async runPending(
    roleId: string,
    options: {
      priorityOnly?:boolean;
      includeDeferred?: boolean;
      includeRefinement?: boolean;
      scope?: RoomEvidenceDrainScope;
      excludeRooms?: boolean;
    } = {},
  ): Promise<MemoryDrainResult> {
    reconcileCognitionInvalidations(this.store.getDatabase());
    if (!options.scope) new MemoryFormationUnitStore(this.store.getDatabase(),roleId).prepareRepair(this.now().toISOString());
    const batches: MemoryBatchRunResult[] = [];
    const seenTriggerKinds = new Set<MemoryTriggerKind>();
    let includeAllPending = false;
    const exemptIdleWindows = new Set<string | null>();
    const preferredWindows = new Set<string | null>();
    const organizedByWindow = new Map<string, number>();
    const organizedByRoom = new Map<string, number>();
    let includeDeferred = options.includeDeferred === true;
    const includeRefinement = options.includeRefinement === true;
    // 从持久化触发记录直接恢复冷启动目标窗口（trigger.coldStart），不依赖消息数量阈值推断，彻底兼容多窗口并发冷启动及 60 条临界剩余（Codex M12-1）。
    const roleNeverCompletedBatch =
      !options.scope &&
      this.coldStartMessages > 0 &&
      !this.store.hasMaterializedDirectMemory(roleId);
    const coldStartWindows = new Set<string | null>();
    while (true) {
      for (const trigger of options.scope ? [] : this.store.listPendingTriggers(roleId)) {
        seenTriggerKinds.add(trigger.kind);
        if (trigger.kind === "manual") {
          includeAllPending = true;
        } else if (trigger.kind === "idle") {
          exemptIdleWindows.add(trigger.windowId);
          preferredWindows.add(trigger.windowId);
        } else if (trigger.kind === "message_threshold") {
          preferredWindows.add(trigger.windowId);
          if (this.coldStartMessages > 0 && (roleNeverCompletedBatch || trigger.coldStart)) {
            coldStartWindows.add(trigger.windowId);
          }
        }
      }
      const priority=!options.scope && this.store.hasPriorityEvidence(roleId,this.now().toISOString());
      if (options.priorityOnly && !priority) break;
      const result = await this.runBatch(roleId, {
        priorityOnly:priority,
        ...(options.scope && { scope: options.scope }),
        ...(options.excludeRooms && { excludeRooms: true }),
        includeDeferred,
        includeRefinement,
        includeAllPending,
        includeAllWindowIds: [...exemptIdleWindows],
        ...(preferredWindows.size ? { preferredWindowIds: [...preferredWindows] } : {}),
        ...(coldStartWindows.size ? { coldStartWindowIds: [...coldStartWindows] } : {}),
        fromRunPending: true,
      });
      if (!priority) includeDeferred = false;
      if (result.status === "none") {
        break;
      }
      batches.push(result);
      if (result.processedRoom) {
        const { roomId, maxEvidenceSequence } = result.processedRoom;
        organizedByRoom.set(roomId, Math.max(organizedByRoom.get(roomId) ?? 0, maxEvidenceSequence));
      }
      for (const item of result.processedWindows ?? []) {
        const prev = organizedByWindow.get(item.windowId);
        if (prev === undefined || item.maxMessageSeq > prev) {
          organizedByWindow.set(item.windowId, item.maxMessageSeq);
        }
      }
      // 房间每次只领一个预算批，交还调度器重查余量、其他房间及新触发。
      if (options.scope || result.maintenance || result.batchId === null) {
        break;
      }
    }
    const failed = batches.filter((item) => item.status === "failed").length;
    return {
      status:
        batches.length === 0
          ? "none"
          : failed === 0
            ? batches.some(b=>b.status==="partial")?"partial":"completed"
            : failed === batches.length
              ? "failed"
              : "partial",
      batches,
      operations: batches.reduce((sum, item) => sum + item.operations, 0),
      evidenceProcessed: batches.reduce(
        (sum, item) => sum + item.evidenceProcessed,
        0,
      ),
      triggerKinds: [...seenTriggerKinds],
      organizedRooms: [...organizedByRoom].map(([roomId, maxEvidenceSequence]) => ({ roomId, maxEvidenceSequence })),
      organizedWindows: [...organizedByWindow.entries()].map(
        ([windowId, maxMessageSeq]) => ({ windowId, maxMessageSeq }),
      ),
    };
  }

  private summarizeProcessedWindows(
    processedEvidences: ReadonlyArray<{
      sourceKind: string;
      sourceId: string;
      windowId: string | null;
    }>,
  ): OrganizedWindowProgress[] {
    const messageIds = processedEvidences
      .filter((item) => item.sourceKind === "message")
      .map((item) => item.sourceId);
    if (messageIds.length === 0) {
      return [];
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.store
      .getDatabase()
      .prepare(
        `WITH span AS MATERIALIZED (
          SELECT m.window_id,m.sequence,ep.status,
            CASE WHEN ep.status IN ('pending','failed','processing') OR EXISTS (
              SELECT 1 FROM memory_formation_units u WHERE u.evidence_id=er.evidence_id
                AND u.status IN ('pending','repair_pending','repairing','needs_review')
            ) THEN m.sequence END AS gap
          FROM messages m JOIN windows w USING(window_id)
          JOIN evidence_records er ON er.role_id=w.role_id AND er.source_kind='message' AND er.source_id=m.message_id
          JOIN evidence_processing ep USING(evidence_id) JOIN experience_references x USING(evidence_id)
          WHERE m.window_id IN (SELECT window_id FROM messages WHERE message_id IN (${placeholders}))
            AND m.deleted_at IS NULL AND x.status<>'revoked' AND w.source<>'nowadays-autonomy'
            AND NOT EXISTS(SELECT 1 FROM autonomy_evidence_policy ap WHERE ap.evidence_id=er.evidence_id
              AND ap.disposition NOT IN ('normal','priority'))
        ), bounds AS (SELECT window_id,min(gap) AS stop FROM span GROUP BY window_id)
        SELECT window_id,MAX(sequence) AS max_seq FROM span JOIN bounds USING(window_id)
          WHERE status='processed' AND (stop IS NULL OR sequence<stop) GROUP BY window_id`,
      )
      .all(...messageIds) as Array<{ window_id: string; max_seq: number }>;
    return rows.map((row) => ({
      windowId: row.window_id,
      maxMessageSeq: row.max_seq,
    }));
  }

  private retryDelayForBatch(batch: StartedBatch): number {
    const attempt =
      batch.evidence.reduce(
        (max, item) => Math.max(max, item.attemptCount),
        0,
      ) + 1;
    const delays =
      this.retryDelaysMs.length > 0
        ? this.retryDelaysMs
        : DEFAULT_MEMORY_RETRY_DELAYS_MS;
    const index = Math.min(Math.max(attempt - 1, 0), delays.length - 1);
    return delays[index] ?? 3_600_000;
  }

  private prepareBatchContext(roleId: string, evidenceText = "", roomId?: string | null, evidenceIds?: readonly string[]): BatchContext {
    const currentRound = this.store.getCurrentRound(roleId);
    const refineCandidates = this.store.listRefineCandidates(
      roleId,
      currentRound,
    );
    const summaryCandidates = this.store.listSummaryCandidates(
      roleId,
      refineCandidates.map((candidate) => candidate.experienceDate),
    );
    const resolver = new ExperienceResolver(this.store.getDatabase(), roleId);
    const relatedEvents = this.store.listRecentEvents(roleId, 20, evidenceText);
    const allowed = resolver.allowed([
      ...[...refineCandidates, ...relatedEvents].map(e => ({type: "event", id: e.eventId})),
      ...summaryCandidates.map(s => ({type: "daily_summary", id: s.summaryId})),
    ]);
    return {
      roleName: this.store.roleName(roleId),
      openThreads: evidenceText ? new CharacterThreadService(this.store.getDatabase(), roleId)
        .review(evidenceText, this.now().toISOString(), roomId, evidenceIds) : [],
      currentRound,
      refineCandidates: refineCandidates.filter(e => allowed.has("event:" + e.eventId)),
      summaryCandidates: summaryCandidates.filter(s => allowed.has("daily_summary:" + s.summaryId)),
      relatedEvents: relatedEvents.filter(e => allowed.has("event:" + e.eventId)),
    };
  }

  private buildModelInput(
    roleId: string,
    batch: MemoryBatchRecord,
    next: NextSegment[],
    context: BatchContext,
  ): MemoryFormationInput {
    return {
      roleId,
      roleName: context.roleName,
      batchId: batch.batchId,
      currentRound: context.currentRound,
      ...(context.openThreads?.length && {openThreads:context.openThreads}),
      ...(context.peerHistory?.length && {peerHistory:context.peerHistory}),
      evidence: next.map((item) => {
        const chars = Array.from(item.content);
        return {
          evidenceId: item.evidence.evidenceId,
          sourceKind: item.evidence.sourceKind,
          ...this.store.evidenceMessageContext(item.evidence.sourceKind, item.evidence.sourceId),
          sourceStatus: item.evidence.sourceStatus,
          windowId: item.evidence.windowId,
          occurredAt: item.evidence.occurredAt,
          localDate: item.evidence.localDate,
          content: chars
            .slice(item.segment.fromChar, item.segment.toChar)
            .join(""),
          segmentIndex: item.segment.segmentIndex,
          segmentCount: item.segmentCount,
        };
      }),
      relatedEvents: context.relatedEvents,
      refineCandidates: context.refineCandidates,
      summaryCandidates: context.summaryCandidates,
    };
  }

  private resolveClaims(
    claims: MemoryClaim[] | undefined,
    evidenceIds: readonly string[],
    segments: NextSegment[],
    context: BatchContext,
  ): MemoryClaimRecord[] {
    const sources = new Map<string, ReturnType<typeof readEvidenceMessageContext>>();
    let peers: ReturnType<PeerMemoryStore["sources"]> | undefined;
    const quotes = new Set<string>();
    const records: MemoryClaimRecord[] = [];
    for (const claim of claims ?? []) {
      if (claim.relatedEventId && !context.relatedEvents.some(event => event.eventId === claim.relatedEventId)) {
        throw new MemoryOperationInvalidError("关联的成长经历不在本次整理上下文", { eventId: claim.relatedEventId });
      }
      const items = segments.filter(item => item.evidence.evidenceId === claim.evidenceId);
      const evidence = items[0]?.evidence;
      if (!evidence || !evidenceIds.includes(claim.evidenceId) ||
          (evidence.sourceKind !== "message" && (claim.kind === "user_quote" || claim.kind === "shared_detail"))) {
        throw new MemoryOperationInvalidError("说法必须与当前片段的来源、原话和事件证据匹配", { kind: claim.kind, evidenceId: claim.evidenceId });
      }
      let source = sources.get(evidence.evidenceId);
      if (!source) {
        source = readEvidenceMessageContext(this.store.getDatabase(), evidence.sourceKind, evidence.sourceId, evidence.roleId);
        // 等待模型期间原消息可能已变更。不能用新正文的同一偏移核验旧请求。
        const submitted = items[0]!.content;
        if (source.body !== undefined && source.body.length && submitted !== source.body &&
            !submitted.startsWith(source.body + "\n")) {
          throw new MemoryOperationInvalidError("证据正文已变化", { evidenceId: evidence.evidenceId });
        }
        sources.set(evidence.evidenceId, source);
      }
      let grounded: ReturnType<typeof groundMessageClaim> = claim;
      if (claim.kind === "released") {
        if (evidence.sourceStatus !== "completed") continue;
        if (evidence.sourceKind !== "message") {
          peers ??= new PeerMemoryStore(this.store.getDatabase(), evidence.roleId, this.now().toISOString()).sources([...evidenceIds]);
        }
        const release = groundRelease(claim, source, items, context.roleName, peers?.get(claim.evidenceId));
        if (!release) continue;
        grounded = release;
      } else if (evidence.sourceKind === "message") {
        grounded = groundMessageClaim(claim, source, items.map(item => item.segment), context.roleName);
      } else if (claim.kind === "commitment") {
        // 只认本人实际发出的群聊或互聊台词。工具回执、旁听和模型转述都不能替角色承诺。
        peers ??= new PeerMemoryStore(this.store.getDatabase(), evidence.roleId, this.now().toISOString()).sources([...evidenceIds]);
        const promise = groundPeerCommitment(claim, peers.get(claim.evidenceId), items, context.roleName);
        if (!promise) continue;
        grounded = promise;
      }
      // 做法和实际结果也会直接出现在检索正文。先按该说法自己的出处核验，不能借同一事件的其他回执。
      if (grounded.kind === "observation" || grounded.practice) {
        const basis = outcomeEvidence(this.store.getDatabase(), evidence.roleId, [evidence.evidenceId], [], items);
        const practice = grounded.practice;
        if (!basis.allowsSummary(grounded.text, practice?.scope) ||
            practice && (!basis.allowsSummary(practice.scope) || !basis.allowsSummary(practice.outcome, practice.scope))) continue;
      }
      // 多条不可靠的转述可能退回同一句原话，不能靠重复增加它的分量。
      if (grounded.kind === "user_quote" || grounded.kind === "shared_detail") {
        const key = JSON.stringify([grounded.evidenceId, grounded.kind, grounded.text, grounded.relatedEventId]);
        if (quotes.has(key)) continue;
        quotes.add(key);
      }
      const sourceAt = evidence.occurredAt;
      // 知悉依据与后台整理各有时间；延迟运行整理不能改写角色历史。
      records.push({
        ...grounded,
        sourceKind: evidence.sourceKind,
        sourceSender: source.sender,
        sourceAt,
        learnedAt: grounded.kind === "unknown" ? null : sourceAt,
        recordedAt: this.now().toISOString(),
      });
    }
    return records;
  }

  private applyResponse(roleId:string,batch:StartedBatch,next:NextSegment[],parsed:ReturnType<typeof parseFormationResponse>,context:BatchContext,ranges:ReturnType<typeof peerRanges>) {
    const db=this.store.getDatabase();
    const applied:MemoryFormationResponse={operations:[]};
    return db.transaction(()=>{
      const resolver=new ExperienceResolver(db,roleId);
      for (const item of next) if (!resolver.evidence(item.evidence.evidenceId))
        throw new MemoryOperationInvalidError("本批原件已失效",{evidenceId:item.evidence.evidenceId});
      const peerGroups: NonNullable<MemoryFormationResponse["peerUpdates"]>[] = [];
      const localKeys=new Set<string>();
      let committed=0;
      for (const {path,value} of parsed.groups) {
        db.exec("SAVEPOINT formation_group");
        try {
          const op=value.operations[0];
          if (op?.op==="create_event" && localKeys.has(op.localKey)) throw new MemoryOperationInvalidError("整理结果包含重复的 localKey");
          this.applyGroup(roleId,batch,next,value,context);
          db.exec("RELEASE formation_group");
          if (op?.op==="create_event") localKeys.add(op.localKey);
          if (value.peerUpdates) peerGroups.push(value.peerUpdates);
          applied.operations.push(...value.operations);
          committed++;
        } catch (error) {
          db.exec("ROLLBACK TO formation_group; RELEASE formation_group");
          const code=error instanceof AppError?error.code:error instanceof Error && /^[A-Z_]+$/u.test(error.message)?
            error.message:"MEMORY_OPERATION_INVALID";
          if (!(error instanceof AppError) && !(error instanceof Error && /^(MEMORY_|PREFERENCE_|THREAD_|CHARACTER_|SQLITE_CONSTRAINT)/u.test(
            String((error as {code?:string}).code ?? error.message)))) throw error;
          parsed.issues.push({path,code});
        }
      }
      if (!committed && (parsed.groups.length || parsed.issues.some(i=>i.path.startsWith("operations"))))
        throw new MemoryOperationInvalidError("没有可提交的有效整理条目",parsed.issues);
      const deferredEvidence=new Set(applied.operations.flatMap(o=>o.op==="defer"?o.evidenceIds:[]));
      const now=this.now().toISOString();
      const uncovered=new MemoryFormationUnitStore(db,roleId).settle(next,batch.batch.batchId,now,coversClue);
      for (const item of next) if (!deferredEvidence.has(item.evidence.evidenceId))
        this.store.markSegmentProcessed(item.evidence.evidenceId,item.segment.segmentIndex,now);
      settlePeers(db,roleId,now,batch.batch.batchId,next,ranges,peerGroups,deferredEvidence,context.peerHistory);
      return {applied,uncovered};
    }).immediate();
  }

  private applyGroup(
    roleId: string,
    batch: StartedBatch,
    next: NextSegment[],
    response: MemoryFormationResponse,
    context: BatchContext,
  ): void {
    const allowedCandidates = new Set(
      context.refineCandidates.map((candidate) => candidate.eventId),
    );
    const allowedSummaries = new Set(
      context.summaryCandidates.map((candidate) => candidate.summaryId),
    );
    const allowedEvidence = new Set(
      next.map((item) => item.evidence.evidenceId),
    );
    const db = this.store.getDatabase();
    // 当前片段已在外层 IMMEDIATE 事务核验。以下写入共享本依赖组的 SAVEPOINT。
    {
      const resolver = new ExperienceResolver(db, roleId);
      const submitted = allowedEvidence;
      const now = this.now().toISOString();
      const threads = new CharacterThreadService(db,roleId);
      const preferences = new LearnedPreferenceService(db,roleId);
      for (const proposal of [...response.characterThreads ?? [], ...response.learnedPreferences ?? []]) {
        if (proposal.sourceEvidenceIds.some(id => !submitted.has(id)))
          throw new MemoryOperationInvalidError("关注线或偏好的依据超出本次可见片段");
        if ("kind" in proposal) threads.propose(proposal,now,next);
        else preferences.propose(proposal,now);
      }
      for (const change of response.threadChanges ?? []) {
        if (!submitted.has(change.evidenceId) || !context.openThreads?.some(t =>
          t.threadId === change.threadId && t.revision === change.expectedRevision))
          throw new MemoryOperationInvalidError("关注线变更超出本次核对范围");
        threads.change(change,now,next);
      }
      for (const decision of response.decisions ?? []) {
        // 模型不能指定用户权限，也不能通过猜测其他版本编号删除本批之外的事实。
        if (decision.kind === "delete") {
          const fact = new MemoryFactStore(db, roleId).get(decision.previousId);
          if (!fact?.sourceEvidenceIds.some(id => submitted.has(id))) throw new MemoryOperationInvalidError("撤销范围越界");
        }
        if ("candidate" in decision && decision.candidate.sourceEvidenceIds.some(id => !submitted.has(id)))
          throw new MemoryOperationInvalidError("事实依据超出本次可见片段");
        new MemoryFactStore(db, roleId).applyProposal(decision, this.now().toISOString(), next);
      }
      const localKeys = new Set<string>();
      for (const operation of response.operations) {
        const evidenceIds = operationEvidenceIds(operation);
        for (const evidenceId of evidenceIds) {
          if (!allowedEvidence.has(evidenceId) || !resolver.evidence(evidenceId)) {
            throw new MemoryOperationInvalidError(
              "整理结果引用了本批次之外的证据",
              { evidenceId, batchId: batch.batch.batchId },
            );
          }
        }
        if (operation.op === "create_event") {
          if (localKeys.has(operation.localKey)) {
            throw new MemoryOperationInvalidError(
              "整理结果包含重复的 localKey",
              { localKey: operation.localKey },
            );
          }
          localKeys.add(operation.localKey);
          const expectedDate = localDateFromIso(
            operation.occurredAtStart,
            this.timeZone,
          );
          if (expectedDate !== operation.experienceDate) {
            throw new MemoryOperationInvalidError(
              "事件日期与发生时间不一致",
              {
                expectedDate,
                experienceDate: operation.experienceDate,
              },
            );
          }
        }
        if (operation.op === "update_event") {
          resolver.require("event", operation.eventId);
          const event = this.store.getEvent(roleId, operation.eventId);
          if (event.version !== operation.expectedVersion) {
            throw new MemoryOperationInvalidError(
              "整理目标版本已变化",
              {
                eventId: operation.eventId,
                expected: operation.expectedVersion,
                actual: event.version,
              },
            );
          }
          if (
            Object.keys(operation.patch).length === 0 &&
            !operation.claims?.length &&
            (operation.addEvidenceIds?.length ?? 0) === 0
          ) {
            throw new MemoryOperationInvalidError(
              "事件更新没有提供任何变化",
              { eventId: operation.eventId },
            );
          }
        }
        if (operation.op === "refine_event") {
          const seenEvents = new Set<string>();
          for (const target of operation.events) {
            if (seenEvents.has(target.eventId)) {
              throw new MemoryOperationInvalidError(
                "精炼目标事件重复",
                { eventId: target.eventId },
              );
            }
            seenEvents.add(target.eventId);
            if (!allowedCandidates.has(target.eventId)) {
              throw new MemoryOperationInvalidError(
                "精炼目标不在本批候选内",
                { eventId: target.eventId },
              );
            }
            resolver.require("event", target.eventId);
            const event = this.store.getEvent(roleId, target.eventId);
            if (event.version !== target.expectedVersion) {
              throw new MemoryOperationInvalidError(
                "精炼目标版本已变化",
                {
                  eventId: target.eventId,
                  expected: target.expectedVersion,
                  actual: event.version,
                },
              );
            }
          }
          if (
            operation.targetSummaryId !== undefined &&
            !allowedSummaries.has(operation.targetSummaryId)
          ) {
            throw new MemoryOperationInvalidError(
              "摘要聚合目标不在本批候选内",
              { summaryId: operation.targetSummaryId },
            );
          }
        }
      }
      for (const operation of response.operations) {
        if (operation.op === "create_event") {
          const fields = outcomeEvidence(db, roleId, operation.evidenceIds, [], next).fields(operation);
          // 相同来源及正文重放不增加事件。不同片段或有新事实的修订仍按原有版本协议处理。
          const duplicate=db.prepare(`SELECT e.event_id FROM memory_events e JOIN memory_event_sources s USING(event_id)
            WHERE e.role_id=? AND e.title=? AND e.summary=? AND s.evidence_id IN (SELECT value FROM json_each(?))
            GROUP BY e.event_id HAVING count(*)=? AND count(*)=(SELECT count(*) FROM memory_event_sources x WHERE x.event_id=e.event_id)`)
            .get(roleId,fields.title ?? "待核实的进展",fields.summary ?? "",JSON.stringify(operation.evidenceIds),operation.evidenceIds.length);
          if (duplicate && !operation.claims?.length) continue;
          this.store.createEvent({
            roleId,
            claims: this.resolveClaims(operation.claims, operation.evidenceIds, next, context),
            title: fields.title ?? "待核实的进展",
            summary: fields.summary ?? "已提及此事，现有依据不足以确认完成。",
            subjectiveExperience: fields.subjectiveExperience ?? "",
            occurredAtStart: operation.occurredAtStart,
            occurredAtEnd: operation.occurredAtEnd ?? null,
            experienceDate: operation.experienceDate,
            tags: fields.tags ?? {},
            evidenceIds: operation.evidenceIds,
            currentRound: this.store.getCurrentRound(roleId),
            now: this.now().toISOString(),
          });
          continue;
        }
        if (operation.op === "update_event") {
          this.store.updateEvent({
            roleId,
            eventId: operation.eventId,
            expectedVersion: operation.expectedVersion,
            claims: this.resolveClaims(operation.claims, operation.addEvidenceIds ?? [], next, context),
            patch: outcomeEvidence(db, roleId, operation.addEvidenceIds ?? [], [operation.eventId], next).fields(operation.patch),
            addEvidenceIds: operation.addEvidenceIds ?? [],
            currentRound: this.store.getCurrentRound(roleId),
            now: this.now().toISOString(),
            ...(operation.patch.occurredAtStart
              ? {
                  experienceDate: localDateFromIso(
                    operation.patch.occurredAtStart,
                    this.timeZone,
                  ),
                }
              : {}),
          });
          continue;
        }
        if (operation.op === "refine_event") {
          const proof = outcomeEvidence(db, roleId, [], operation.events.map(event => event.eventId));
          // 不用无据的浓缩结论替换仍可检索的原经历。
          if ((operation.topic && !proof.allowsSummary(operation.topic)) ||
              !proof.allowsSummary(operation.summary, operation.topic)) continue;
          this.store.refineEvent({
            roleId,
            events: operation.events,
            summary: operation.summary,
            ...(operation.targetSummaryId === undefined
              ? {}
              : { targetSummaryId: operation.targetSummaryId }),
            ...(operation.expectedSummaryVersion === undefined
              ? {}
              : { expectedSummaryVersion: operation.expectedSummaryVersion }),
            ...(operation.topic === undefined
              ? {}
              : { topic: operation.topic }),
            ...(operation.reason === undefined
              ? {}
              : { reason: operation.reason }),
            now: this.now().toISOString(),
          });
          continue;
        }
        for (const evidenceId of operation.evidenceIds) {
          this.store.markEvidenceDeferred({
            roleId,
            batchId: batch.batch.batchId,
            evidenceId,
            afterSequence: batch.latestEvidenceSequence,
            now: this.now().toISOString(),
          });
        }
      }
    }
  }

  private startModelCall(
    roleId: string,
    batch: MemoryBatchRecord,
    now: string,
  ): string {
    const callId = randomUUID();
    const db = this.store.getDatabase();
    db.prepare(
      `INSERT INTO model_calls
       (model_call_id, role_id, execution_id, batch_id, task_id, call_kind,
        purpose, resource_id, model_name, protocol, status, error_code,
        started_at, finished_at, usage_json, raw_response_json)
       VALUES (?, ?, NULL, ?, NULL, 'memory_maintenance', 'memory_maintenance', ?, ?, ?, 'running', NULL, ?, NULL, NULL, NULL)`,
    ).run(
      callId,
      roleId,
      batch.batchId,
      this.modelInfo.resourceId ?? null,
      this.modelInfo.modelName,
      this.modelInfo.protocol,
      now,
    );
    db.prepare(
      `INSERT INTO call_metering
       (metering_id, role_id, execution_id, task_id, batch_id, call_kind, call_id,
        purpose, counted, created_at)
       VALUES (?, ?, NULL, NULL, ?, 'model', ?, 'memory_maintenance', 0, ?)`,
    ).run(randomUUID(), roleId, batch.batchId, callId, now);
    return callId;
  }

  private finishModelCall(
    roleId: string,
    callId: string,
    status: "succeeded" | "failed",
    errorCode: string | null,
    usage: ModelUsage | null,
    meta: MemoryModelInfo,
    recordGlobalUsage = true,
  ): void {
    const finishedAt = this.now().toISOString();
    const resourceId = meta.resourceId ?? this.modelInfo.resourceId ?? null;
    try {
      const db = this.store.getDatabase();
      db.transaction(() => {
        const result = db.prepare(
          `UPDATE model_calls
              SET status = ?, error_code = ?, finished_at = ?, usage_json = ?,
                  resource_id = ?, model_name = ?, protocol = ?
           WHERE model_call_id = ?`,
        ).run(
          status,
          errorCode,
          finishedAt,
          usage === null ? null : JSON.stringify(usage),
          resourceId,
          meta.modelName,
          meta.protocol,
          callId,
        );
        if (recordGlobalUsage && result.changes) markLocalUsage(db, callId);
      })();
    } finally {
      // 未真正向模型发起调用（如本地容量预检拦截）不计入全局调用；已调用则隔离角色库写失败。
      if (recordGlobalUsage) {
        this.onModelCallFinished?.({
          sourceCallId: `role:${roleId}:${callId}`,
          roleId,
          resourceId,
          modelName: meta.modelName,
          protocol: meta.protocol,
          category: "memory",
          status,
          occurredAt: finishedAt,
          usage,
        });
      }
    }
  }
}

function operationEvidenceIds(operation: MemoryOperation): readonly string[] {
  if (operation.op === "create_event") {
    return operation.evidenceIds;
  }
  if (operation.op === "update_event") {
    return operation.addEvidenceIds ?? [];
  }
  if (operation.op === "defer") {
    return operation.evidenceIds;
  }
  return [];
}

function isBatchConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: string }).code === "MEMORY_BATCH_CONFLICT"
  );
}

function isCapacityExceeded(error: unknown): error is AppError {
  return (
    error instanceof AppError && error.code === "MEMORY_CAPACITY_EXCEEDED"
  );
}
