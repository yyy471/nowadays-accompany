import { rerankMemories } from "./memory-salience-reranker.js";
import { submitRethink } from "./memory-rethink.js";
import type { MemoryRethinkResult } from "../../domain/memory-rethink.js";
import { LearnedPreferenceService } from "./learned-preference-service.js";
import type { PreferenceProposal } from "../../domain/learned-preference.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import type { FactQuery } from "../../domain/memory-fact.js";
import { MemoryFactStore } from "../../storage/memory/memory-fact-store.js";
import { ExperienceResolver } from "./experience-resolver.js";
import { ExperienceReferenceStore } from "../../storage/memory/experience-reference-store.js";
import { MemoryInvalidationService } from "./memory-invalidation-service.js";
import { randomUUID } from "node:crypto";
import { memoryQueryTokens, recallSearchTerms } from "../../domain/memory-query-tokens.js";
import { specificTopicAnchors } from "../../domain/character-thread.js";
import { classifyDialogueFact } from "../../domain/dialogue-fact-classifier.js";
import { personalSpeechLines, isOpenEndedDirectGreeting, personalOpening } from "../../domain/direct-greeting.js";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { linkedDiary } from "../../storage/memory/linked-diary-store.js";
import type Database from "better-sqlite3";
import {
  AppError,
  DiaryFileMissingError,
  DiaryNotFoundError,
  InvalidMemoryCorrectionError,
  MemoryQueryFailedError,
} from "../../domain/errors.js";
import type {
  DailySummaryRecord,
  DailySummarySourceRecord,
  DiaryCreateInput,
  DiaryDetail,
  DiaryRecord,
  DiarySegmentView,
  DiaryUpdateInput,
  EventCorrection,
  MemoryBatchRecord,
  MemoryClaimRecord,
  MemoryCorrectionSource,
  MemoryEventRecord,
  MemoryEventSourceRecord,
  MemoryEvidenceDetail,
  MemoryRecordType,
  MemorySearchItem,
  MemorySearchOutcome,
  MemorySearchRequest,
  MemoryTagValues,
  SummaryCorrection,
  SummaryEvidenceItem,
} from "../../domain/memory.js";
import {
  AUTO_BRIEF_CHARS,
  DEFAULT_DIARY_SEGMENT_CHARS,
  MAX_DIARY_SEGMENT_CHARS,
} from "../../domain/memory.js";
import { createLocalClockFormatter, localDateFromIso, sha256 } from "../../storage/memory/evidence.js";
import { MemoryStore, type MemoryStatus } from "../../storage/memory/memory-store.js";
import { DiaryWriteRecovery, readDiaryFile, safeWorkspacePath } from "./diary-write-recovery.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { claimSearchText, searchableClaims } from "../../storage/memory/memory-store-types.js";
import type { RoleAccess } from "../role/role-access.js";
import { eventWorldbookReferences, type EventWorldbookReference } from "../../storage/role/worldbook-store.js";
import {
  cosineSimilarity,
  cosineSimilarityWithBlob,
  encodeVectorBlob,
  fuseRrfRankings,
  normalizeVector,
  type EmbeddingPort,
  type VectorRankedDocument,
} from "./memory-hybrid-search.js";

export interface MemoryQueryServiceOptions {
  onInvalidation?: (roleId: string) => void;
  timeZone?: string;
  now?: () => Date;
  /** 可选 Embedding 端口解析器；返回 null 时混合检索零开销退回纯 FTS5。 */
  resolveEmbeddingPort?: (roleId: string) => EmbeddingPort | null;
  /** 单批向量化的文档数（在线补算与后台回填共用），默认 32。 */
  embeddingBatchSize?: number;
  /** 实时检索路径最多同步补算的批次数，默认 2。 */
  onlineBackfillMaxBatches?: number;
  /** 实时检索路径同步补算的总预算（毫秒），默认 3000。 */
  onlineBackfillBudgetMs?: number;
  /** 查询向量化超时，默认 3000。 */
  embeddingQueryTimeoutMs?: number;
  /** 单批文档向量化超时，默认 3000。 */
  embeddingBatchTimeoutMs?: number;
  /** 角色是否允许后台回填（活动状态）；未提供时默认允许。 */
  isRoleActive?: (roleId: string) => boolean;
  /** 角色是否正在删除收尾；删除期间不再开启或继续后台回填。 */
  isRoleDeleting?: (roleId: string) => boolean;
  /** 后台回填任务真正结算（含取消收尾）后通知，用于让停止确认收敛；关闭路径不回调。 */
  onBackfillIdle?: (roleId: string) => void;
}

export interface SearchContext {
  /** 宿主提供的本轮直聊原话，不属于可由工具或检索请求指定的参数。 */
  directText?: string;
  audience?: ExperienceAudience | undefined;
  factQuery?: FactQuery;
  mode: "auto" | "agent" | "manual";
  signal?: AbortSignal;
  executionId?: string | null;
}

export interface EventDetail extends MemoryEventRecord {
  worldbookEntries: EventWorldbookReference[];
  tags: MemoryTagValues;
  sources: MemoryEventSourceRecord[];
  claims: MemoryClaimRecord[];
  relatedGrowthEventIds: string[];
}

export interface SummaryDetail extends DailySummaryRecord {
  sources: DailySummarySourceRecord[];
}

interface DocumentRow {
  document_id: number;
  record_type: MemoryRecordType;
  record_id: string;
  title: string;
  body: string;
  updated_at: string;
}

interface MatchInfo {
  ftsScore: number | null;
  like: boolean;
}

interface HybridCandidate {
  document: DocumentRow;
  experienceDate: string;
}

interface RankedMemory {
  type: MemoryRecordType;
  id: string;
  title: string;
  body: string;
  experienceDate: string;
}

interface CachedEmbeddingRow {
  document_id: number;
  content_hash: string;
  dimensions: number;
  vector_blob: Buffer;
}

interface PendingEmbedding {
  documentId: number;
  contentHash: string;
}

interface BackfillTask {
  promise: Promise<void>;
  controller: AbortController;
  /** 该向量空间实际使用的全局模型资源，用于维护与删除的在途依赖。 */
  resourceId: string | undefined;
}

const HYBRID_MIN_SIMILARITY = 0.25;

export class MemoryQueryService {
  private readonly timeZone: string | undefined;
  private readonly now: () => Date;
  private readonly resolveEmbeddingPort:
    | ((roleId: string) => EmbeddingPort | null)
    | undefined;
  private readonly embeddingBatchSize: number;
  private readonly onlineBackfillMaxBatches: number;
  private readonly onlineBackfillBudgetMs: number;
  private readonly embeddingQueryTimeoutMs: number;
  private readonly embeddingBatchTimeoutMs: number;
  private readonly isRoleActive: ((roleId: string) => boolean) | undefined;
  private readonly isRoleDeleting: ((roleId: string) => boolean) | undefined;
  private readonly onInvalidation: ((roleId: string) => void) | undefined;
  private readonly onBackfillIdle: ((roleId: string) => void) | undefined;
  /** 每个角色最多一个后台回填任务，实例级状态，避免模块级单例串角色。 */
  private readonly backfillTasks = new Map<string, BackfillTask>();
  private closed = false;

  constructor(
    private readonly access: RoleAccess,
    options: MemoryQueryServiceOptions = {},
  ) {
    this.timeZone = options.timeZone;
    this.now = options.now ?? (() => new Date());
    this.resolveEmbeddingPort = options.resolveEmbeddingPort;
    this.embeddingBatchSize = boundedInt(options.embeddingBatchSize, 32, 1);
    this.onlineBackfillMaxBatches = boundedInt(
      options.onlineBackfillMaxBatches,
      2,
      0,
    );
    this.onlineBackfillBudgetMs = boundedInt(
      options.onlineBackfillBudgetMs,
      3000,
      0,
    );
    this.embeddingQueryTimeoutMs = boundedInt(
      options.embeddingQueryTimeoutMs,
      3000,
      1,
    );
    this.embeddingBatchTimeoutMs = boundedInt(
      options.embeddingBatchTimeoutMs,
      3000,
      1,
    );
    this.isRoleActive = options.isRoleActive;
    this.isRoleDeleting = options.isRoleDeleting;
    this.onInvalidation = options.onInvalidation;
    this.onBackfillIdle = options.onBackfillIdle;
  }

  /**
   * 立即中止全部后台回填并等待收尾。即使注入端口忽略 signal，
   * 检索层的取消竞速也会让 close 及时返回，随后上层才关闭角色存储。
   */
  async close(): Promise<void> {
    this.closed = true;
    const tasks = [...this.backfillTasks.values()];
    for (const task of tasks) {
      task.controller.abort();
    }
    await Promise.allSettled(tasks.map((task) => task.promise));
  }

  /** 该角色是否有后台回填在途；用于角色运行态与维护等待。 */
  isBackfilling(roleId: string): boolean {
    return this.backfillTasks.has(roleId);
  }

  /** 目标资源上正在回填的角色；与记忆／对话在途合并成外部依赖。 */
  inflightRoleIds(resourceId: string): string[] {
    const roles: string[] = [];
    for (const [roleId, task] of this.backfillTasks) {
      if (task.resourceId === resourceId) {
        roles.push(roleId);
      }
    }
    return roles.sort();
  }

  /**
   * 停止请求触发的礼貌取消：只中止在途批次，任务条目保留到真正结算。
   * 这样停止确认、资源维护与删除在清理期间仍能看到 isBackfilling 与在途依赖；
   * 结算后由后台任务自行移除条目并回调 onBackfillIdle 收敛停止。
   */
  cancelBackgroundBackfill(roleId: string): void {
    this.backfillTasks.get(roleId)?.controller.abort();
  }

  /**
   * 删除收尾：中止该角色回填并等待任务真正结算。
   * 必须在角色存储驱逐之前调用，避免收尾期间继续写库；不提前移除条目，
   * 让删除期间的在途登记保持可见，由后台任务结算时自行清理。
   */
  async disposeRole(roleId: string): Promise<void> {
    const task = this.backfillTasks.get(roleId);
    if (task === undefined) {
      return;
    }
    task.controller.abort();
    await task.promise.catch(() => undefined);
  }

  private factMatches(db: Database.Database, roleId: string, request: MemorySearchRequest, context: SearchContext) {
    if (request.dateFrom || request.dateTo || tagFiltersOf(request).length || request.types?.length && !request.types.includes("event"))
      return {};
    const tokens = memoryQueryTokens(request.query ?? "", context.mode);
    if (!tokens.length && !context.factQuery) return {};
    const story = context.audience?.storyTime;
    if (!context.factQuery && story !== undefined && !story.trim()) return {};
    const query = context.factQuery ?? (story !== undefined ? { timeDomain: "story", at: story } :
      { timeDomain: "real_utc", at: this.now().toISOString() });
    const facts = new MemoryFactStore(db, roleId).matching(query, tokens, request.limit ?? 6, context.audience);
    return facts.length ? { facts } : {};
  }

  /** 借用本人本地索引定位旧事，不以群聊执行登记私聊检索或投递。返回值只含有待核验的主窗口原件编号。 */
  privateDialogueSources(roleId: string, audience: ExperienceAudience, query: string) {
    const scope = audience.scope;
    if (audience.actorId !== roleId || scope.kind !== "direct" || !query.trim()) return [];
    return this.access.withStore(roleId, ({ business: { db } }) => {
      const request: MemorySearchRequest = { types: ["event"], query, limit: 4 };
      const context: SearchContext = { mode: "auto", audience };
      const events = this.runSearch(new MemoryStore(db), roleId, request, context);
      const facts = this.factMatches(db, roleId, request, context).facts ?? [];
      const links = new ExperienceReferenceStore(db).links(roleId, [
        ...events, ...facts.map(f => ({ type: "fact", id: f.factVersionId })),
      ]);
      return [...links.values()].flatMap(refs =>
        refs.every(r => r.scope.kind === "direct" && r.scope.windowId === scope.windowId && r.status === "completed")
          ? refs.map(r => r.evidenceId) : []);
    });
  }

  search(
    roleId: string,
    request: MemorySearchRequest,
    context: SearchContext = { mode: "manual" },
  ): MemorySearchOutcome {
    context.signal?.throwIfAborted();
    return this.access.withStore(roleId, (storage) => {
      if (!request.types?.length || request.types.includes("diary")) this.diaryWrites(roleId, storage).recoverPending();
      const store = new MemoryStore(storage.business.db);
      const retrievalId = randomUUID();
      const now = this.now().toISOString();
      try {
        const limited = this.runSearch(store, roleId, request, context, storage.paths?.workspaceDir);
        this.includePersonalDiary(storage, roleId, request, context, limited, now);
        context.signal?.throwIfAborted();
        store.saveRetrieval({
          retrievalId,
          roleId,
          executionId: context.executionId ?? null,
          mode: context.mode,
          queryJson: JSON.stringify(request),
          status: "succeeded",
          errorCode: null,
          now,
          items: limited.map((item) => ({
            type: item.type,
            id: item.id,
            rank: item.rank,
            delivered: false,
          })),
        });
        return { retrievalId, items: limited, ...this.factMatches(store.getDatabase(), roleId, request, context) };
      } catch (error) {
        context.signal?.throwIfAborted();
        const code = error instanceof AppError ? error.code : "MEMORY_QUERY_FAILED";
        store.saveRetrieval({
          retrievalId,
          roleId,
          executionId: context.executionId ?? null,
          mode: context.mode,
          queryJson: JSON.stringify(request),
          status: "failed",
          errorCode: code,
          now,
          items: [],
        });
        if (error instanceof AppError) {
          throw error;
        }
        throw new MemoryQueryFailedError();
      }
    });
  }

  /**
   * 可选混合检索：FTS5 与 Embedding 向量余弦相似度经 RRF 融合。
   *
   * 实时路径只同步补算有限批次（默认 2 批 / 3 秒），每批算完立即增量落盘，
   * 后续批次失败不会丢前序结果；剩余未向量化文档交给实例级后台回填。
   * 未配置端口、查询为空或任何外部调用失败时静默退回同步 search。
   */
  async searchHybrid(
    roleId: string,
    request: MemorySearchRequest,
    context: SearchContext = { mode: "manual" },
  ): Promise<MemorySearchOutcome> {
    const { signal } = context;
    signal?.throwIfAborted();
    const port = this.resolveEmbeddingPort?.(roleId) ?? null;
    const query = request.query?.trim() ?? "";
    if (port === null || query.length === 0) {
      return this.search(roleId, request, context);
    }
    const terms = recallSearchTerms(query, context.mode);
    const { tokens } = terms;
    // 先仅收集经结构化条件过滤的候选与 FTS 排序，推迟向量 BLOB 读取至查询向量成功返回后，
    // 避免查询超时/失败时浪费缓存读取与解码，并支持按候选集合缩小 SQL 读取范围（411 R3-09）。
    signal?.throwIfAborted();
    const prepared = this.access.withStore(roleId, (storage) => {
      if (!request.types?.length || request.types.includes("diary")) this.diaryWrites(roleId, storage).recoverPending();
      const db = storage.business.db;
      const rows = this.collectCandidates(db, roleId, request);
      const relevant = directDiaryFilter(context);
      const allowed = new ExperienceResolver(db, roleId, context.audience).allowed(rows.map(({document: d}) =>
        ({type: d.record_type, id: d.record_id})));
      const candidates = rows.filter(({document: d}) => allowed.has(d.record_type + ":" + d.record_id) && relevant(d, true));
      const matches = this.matchDocuments(db, roleId, terms);
      const ftsMatchedIds = this.rankFtsMatches(
        candidates.filter(({document}) => relevant(document)),
        tokens,
        matches,
      );
      return { candidates, ftsMatchedIds };
    });

    let queryVector: Float32Array;
    try {
      const queryEmbedding = await embedWithTimeout(
        port,
        [query],
        this.embeddingQueryTimeoutMs,
        signal,
      );
      signal?.throwIfAborted();
      const rawQuery = asEmbeddingVector(queryEmbedding[0]);
      if (rawQuery === null) {
        throw new Error("EMBEDDING_QUERY_VECTOR_INVALID");
      }
      queryVector = rawQuery;
    } catch {
      // 仅服务自身超时或向量错误降级。前台执行已失效时连 FTS 召回记录也不能写入。
      signal?.throwIfAborted();
      return this.search(roleId, request, context);
    }

    // 仅加载当前候选集对应的向量缓存，并在单次扫描中直接完成哈希校验、维度比对与余弦打分，
    // 不在内存中保留整份 Float32Array 映射，减少大角色库检索时的峰值内存与无效解码。
    const vectorRanked: VectorRankedDocument[] = [];
    const pending: PendingEmbedding[] = [];
    let availableVectorCount = 0;
    this.access.withStore(roleId, (storage) => {
      const cached = this.loadCachedVectors(
        storage.business.db,
        roleId,
        port.modelKey,
        prepared.candidates.map((candidate) => candidate.document.document_id),
      );
      const reeligible: PendingEmbedding[] = [];
      const uncached: PendingEmbedding[] = [];
      for (const candidate of prepared.candidates) {
        const document = candidate.document;
        const text = `${document.title}\n${document.body}`;
        const contentHash = sha256(text);
        const row = cached.get(document.document_id);
        if (row !== undefined && row.content_hash === contentHash && row.dimensions > 0) {
          if (row.dimensions === queryVector.length) {
            const similarity = cosineSimilarityWithBlob(
              queryVector,
              row.vector_blob,
              row.dimensions,
            );
            if (similarity !== null) {
              availableVectorCount += 1;
              if (similarity >= HYBRID_MIN_SIMILARITY) {
                vectorRanked.push({
                  documentId: document.document_id,
                  similarity,
                });
              }
              continue;
            }
          } else if (row.vector_blob.byteLength === row.dimensions * 4) {
            // 同键旧向量维度漂移：优先排入重算队列，避免持续命中旧缓存。
            reeligible.push({ documentId: document.document_id, contentHash });
            continue;
          }
        }
        uncached.push({ documentId: document.document_id, contentHash });
      }
      pending.push(...reeligible, ...uncached);
    });

    // 在线增量补算：最多 N 批且受总预算约束，每批成功立即落盘。
    const deadline = Date.now() + this.onlineBackfillBudgetMs;
    let nextOffset = 0;
    for (
      let batchIndex = 0;
      batchIndex < this.onlineBackfillMaxBatches;
      batchIndex += 1
    ) {
      signal?.throwIfAborted();
      if (nextOffset >= pending.length || this.closed) {
        break;
      }
      if (Date.now() >= deadline) {
        break;
      }
      const batch = pending.slice(
        nextOffset,
        nextOffset + this.embeddingBatchSize,
      );
      const remainingMs = Math.max(50, deadline - Date.now());
      try {
        const batchVectors = await this.embedBatch(
          roleId,
          port,
          batch,
          Math.min(this.embeddingBatchTimeoutMs, remainingMs),
          signal,
          queryVector.length,
        );
        signal?.throwIfAborted();
        // 落盘前复核：关机或删除收尾开始后不得再写角色库。
        if (this.closed || this.isRoleDeleting?.(roleId) === true) {
          break;
        }
        // 先落盘再继续下一批：后续超时/失败也不会丢失已经算完的向量。
        this.access.withStore(roleId, (storage) =>
          this.persistVectors(
            storage.business.db,
            roleId,
            port.modelKey,
            batch,
            batchVectors,
            this.now().toISOString(),
          ),
        );
        for (const [documentId, vector] of batchVectors) {
          availableVectorCount += 1;
          const similarity = cosineSimilarity(queryVector, vector);
          if (similarity >= HYBRID_MIN_SIMILARITY) {
            vectorRanked.push({ documentId, similarity });
          }
        }
        nextOffset += batch.length;
      } catch {
        signal?.throwIfAborted();
        // 保留已落盘的前序批次，停止本轮在线补算并交给后台回填。
        break;
      }
    }

    signal?.throwIfAborted();
    if (nextOffset < pending.length && !this.closed) {
      this.scheduleBackgroundBackfill(
        roleId,
        port.modelKey,
        port.resourceId,
        pending.slice(nextOffset),
        queryVector.length,
      );
    }

    // 没有任何可用向量时退回纯 FTS5，避免空融合改变既有检索语义。
    if (availableVectorCount === 0) {
      return this.search(roleId, request, context);
    }

    return this.access.withStore(roleId, (storage) => {
      const db = storage.business.db;
      const store = new MemoryStore(db);
      const now = this.now().toISOString();
      vectorRanked.sort(
        (left, right) =>
          right.similarity - left.similarity || left.documentId - right.documentId,
      );
      const fused = fuseRrfRankings(prepared.ftsMatchedIds, vectorRanked, {
        minSimilarity: HYBRID_MIN_SIMILARITY,
      });
      const byId = new Map<number, HybridCandidate>(
        prepared.candidates.map((candidate): [number, HybridCandidate] => [
          candidate.document.document_id,
          candidate,
        ]),
      );
      const ranked = [...fused.entries()]
        .filter(([, score]) => score > 0)
        .flatMap(([documentId, score]) => {
          const candidate = byId.get(documentId);
          if (candidate === undefined) {
            return [];
          }
          const document = candidate.document;
          return [{
            type: document.record_type,
            id: document.record_id,
            title: document.title,
            body: document.body,
            experienceDate: candidate.experienceDate,
            updatedAt: document.updated_at,
            rrfScore: score,
          }];
        })
        .sort(compareHybridItems);
      const limit=request.limit ?? 20;
      const reorder=context.mode==="auto" && !request.dateFrom && !request.dateTo && !!request.query?.trim() &&
         !/查找|查一下|搜索|检索|原话|原文|哪天|几号|什么时候/u.test(request.query);
      const legal = new ExperienceResolver(db, roleId, context.audience, storage.paths?.workspaceDir).select(
        ranked, reorder ? limit*3 : limit, context.mode === "manual", limitCompoundHits(terms));
      const visible=reorder ? rerankMemories(db,roleId,legal,request.query!,limit) : legal;
      const items = searchResults(store, roleId, visible, tokens, context, this.timeZone, true);
      this.includePersonalDiary(storage, roleId, request, context, items, now);
      const retrievalId = randomUUID();
      signal?.throwIfAborted();
      store.saveRetrieval({
        retrievalId,
        roleId,
        executionId: context.executionId ?? null,
        mode: context.mode,
        queryJson: JSON.stringify(request),
        status: "succeeded",
        errorCode: null,
        now,
        items: items.map((item) => ({
          type: item.type,
          id: item.id,
          rank: item.rank,
          delivered: false,
        })),
      });
      return { retrievalId, items, ...this.factMatches(db, roleId, request, context) };
    });
  }

  /** 把一批文档向量化并校验形状；端口返回值异常视为本批失败。 */
  private async embedBatch(
    roleId: string,
    port: EmbeddingPort,
    pending: readonly PendingEmbedding[],
    timeoutMs: number,
    signal?: AbortSignal,
    expectedDimensions?: number,
  ): Promise<Map<number, Float32Array>> {
    // 等待查询或上批向量时可能已更正、精炼或撤回。队列不保留旧正文，每批发送前按原哈希复核。
    // CROSS JOIN 让 SQLite 从批内编号逐个查主键，避免每批扫描该角色的全部文档。
    const batch = this.access.withStore(roleId, ({ business, paths }) => {
      const rows = business.db.prepare(
        `SELECT ids.key AS position, d.title, d.body, d.record_type AS type, d.record_id AS id
         FROM json_each(?) ids CROSS JOIN memory_search_documents d
         WHERE d.document_id = ids.value AND d.role_id = ?`,
      ).all(JSON.stringify(pending.map(item => item.documentId)), roleId) as Array<{
        position: number; title: string; body: string; type: string; id: string;
      }>;
      const resolver = new ExperienceResolver(business.db, roleId, undefined, paths?.workspaceDir);
      const allowed = resolver.allowed(rows);
      return rows.flatMap(row => {
        if (!allowed.has(row.type + ":" + row.id)) return [];
        if (row.type === "diary" && !resolver.matchesDiaryVersion(row.id, sha256(row.body))) return [];
        const item = pending[row.position]!;
        const text = `${row.title}\n${row.body}`;
        return sha256(text) === item.contentHash ? [{ documentId: item.documentId, text }] : [];
      });
    });
    if (batch.length === 0) {
      return new Map();
    }
    const embedded = await embedWithTimeout(
      port,
      batch.map((item) => item.text),
      timeoutMs,
      signal,
    );
    if (embedded.length !== batch.length) {
      throw new Error("EMBEDDING_DOCUMENT_LENGTH_MISMATCH");
    }
    const vectors = new Map<number, Float32Array>();
    for (const [index, raw] of embedded.entries()) {
      const target = batch[index];
      if (target === undefined) {
        continue;
      }
      const vector = asEmbeddingVector(raw);
      if (vector === null) {
        throw new Error("EMBEDDING_DOCUMENT_VECTOR_INVALID");
      }
      // 缓存键未变但维度漂移时，新返回的向量同样不能当作可用缓存。
      // 在线补算与后台回填都按本次查询向量的维度校验，失配整批放弃。
      if (
        expectedDimensions !== undefined &&
        vector.length !== expectedDimensions
      ) {
        throw new Error("EMBEDDING_DOCUMENT_DIMENSION_MISMATCH");
      }
      vectors.set(target.documentId, vector);
    }
    return vectors;
  }

  /**
   * 为单个角色登记后台回填任务。同一角色只保留一个任务，
   * 通过 setTimeout(0) 让出当前请求，避免拖慢实时检索。
   * 角色已停止、正在删除或服务关闭时不再开启新任务。
   */
  private scheduleBackgroundBackfill(
    roleId: string,
    modelKey: string,
    resourceId: string | undefined,
    pending: readonly PendingEmbedding[],
    expectedDimensions: number,
  ): void {
    if (pending.length === 0 || this.closed) {
      return;
    }
    if (!this.canRunBackground(roleId)) {
      return;
    }
    if (this.backfillTasks.has(roleId)) {
      return;
    }
    const controller = new AbortController();
    const task: Promise<void> = new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 0);
      timer.unref?.();
    })
      .then(() =>
        this.runBackgroundBackfill(
          roleId,
          modelKey,
          pending,
          expectedDimensions,
          controller.signal,
        ))
      .catch(() => {})
      .finally(() => {
        if (this.backfillTasks.get(roleId)?.controller === controller) {
          this.backfillTasks.delete(roleId);
          // 条目移除后再通知，isBackfilling／在途依赖此时已经收敛。
          // 关闭期间不回调：对话与调度可能已在收尾，避免重复收敛或恢复调度。
          if (!this.closed) {
            try {
              this.onBackfillIdle?.(roleId);
            } catch {
              // 停止通知失败不得产生未处理的拒绝。
            }
          }
        }
      });
    this.backfillTasks.set(roleId, {
      promise: task,
      controller,
      resourceId,
    });
  }

  /**
   * 后台逐批补齐未向量化文档：
   * - 每批前重新解析端口，禁用、模型切换、维护中或活动停止都干净结束；
   * - 取消、删除收尾与关机后不再开始下一批或写库；
   * - 每批等嵌入返回后再次核对当前向量键，旧空间回调不会写入新键；
   * - 角色存储不可写时静默退出。
   */
  private async runBackgroundBackfill(
    roleId: string,
    modelKey: string,
    pending: readonly PendingEmbedding[],
    expectedDimensions: number,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for (
        let offset = 0;
        offset < pending.length;
        offset += this.embeddingBatchSize
      ) {
        if (signal.aborted || !this.canRunBackground(roleId)) {
          return;
        }
        const port = this.resolveEmbeddingPort?.(roleId) ?? null;
        if (port === null || port.modelKey !== modelKey) {
          return;
        }
        const batch = pending.slice(offset, offset + this.embeddingBatchSize);
        let batchVectors: Map<number, Float32Array>;
        try {
          batchVectors = await this.embedBatch(
            roleId,
            port,
            batch,
            this.embeddingBatchTimeoutMs,
            signal,
            expectedDimensions,
          );
        } catch {
          return;
        }
        // 等嵌入返回后重新核对：中止、删除、活动停止或配置切换都不得再写。
        if (signal.aborted || !this.canRunBackground(roleId)) {
          return;
        }
        const current = this.resolveEmbeddingPort?.(roleId) ?? null;
        if (current === null || current.modelKey !== modelKey) {
          return;
        }
        try {
          this.access.withStore(roleId, (storage) =>
            this.persistVectors(
              storage.business.db,
              roleId,
              modelKey,
              batch,
              batchVectors,
              this.now().toISOString(),
            ),
          );
        } catch {
          // 角色已删除或存储暂不可写：后台回填静默结束。
          return;
        }
      }
    } catch {
      // 后台任务不向调用方抛出，失败即结束本轮回填。
    }
  }

  /** 后台回填只在角色可活动且不在删除收尾时运行。 */
  private canRunBackground(roleId: string): boolean {
    if (this.closed) {
      return false;
    }
    if (this.isRoleDeleting?.(roleId) === true) {
      return false;
    }
    if (this.isRoleActive !== undefined && !this.isRoleActive(roleId)) {
      return false;
    }
    return true;
  }

  getEvent(roleId: string, eventId: string, audience?: ExperienceAudience): EventDetail {
    return this.access.withStore(roleId, (storage) => {
      new ExperienceResolver(storage.business.db, roleId, audience).require("event", eventId);
      const store = new MemoryStore(storage.business.db);
      return {
        ...store.getEvent(roleId, eventId),
        worldbookEntries: eventWorldbookReferences(storage.business.db, roleId, eventId),
        tags: store.getTags(eventId),
        sources: store.listEventSources(roleId, eventId),
        claims: store.listEventClaims(roleId, eventId),
        relatedGrowthEventIds: store.listRelatedGrowthEvents(roleId, eventId),
      };
    });
  }

  getSummaryEvidence(
    roleId: string,
    summaryId: string,
    options: {
      windowId?: string;
      fromSequence?: number;
      toSequence?: number;
      limit?: number;
      visibleMessagesOnly?: boolean;
      audience?: ExperienceAudience | undefined;
    } = {},
  ): SummaryEvidenceItem[] {
    return this.access.withStore(roleId, (storage) => {
      const resolver = new ExperienceResolver(storage.business.db, roleId, options.audience);
      resolver.require("daily_summary", summaryId);
      return new MemoryStore(storage.business.db).listSummaryEvidence({roleId, summaryId, ...options})
        .filter(item => resolver.evidence(item.evidenceId));
    });
  }

  listLearnedPreferences(roleId: string) {
    return this.access.withStore(roleId, ({business}) => new LearnedPreferenceService(business.db,roleId).list());
  }

  manageLearnedPreference(roleId: string, id: string, expectedRevision: number, action: "lock" | "unlock" | "delete") {
    return this.access.withStore(roleId, ({business}) => new LearnedPreferenceService(business.db,roleId)
      .manage(id,expectedRevision,action,this.now().toISOString()));
  }

  proposeRethink(roleId: string, result: MemoryRethinkResult, audience: ExperienceAudience) {
    this.access.withStore(roleId, ({business}) =>
      submitRethink(business.db,roleId,result,audience,this.now().toISOString()));
  }

  proposePreference(roleId: string, proposal: PreferenceProposal, audience: ExperienceAudience) {
    return this.access.withStore(roleId, ({business}) => {
      new LearnedPreferenceService(business.db,roleId).propose(proposal,this.now().toISOString(),audience);
    });
  }

  getEvidence(roleId: string, evidenceId: string, options?: { visibleMessagesOnly: boolean; audience?: ExperienceAudience | undefined }): MemoryEvidenceDetail {
    return this.access.withStore(roleId, (storage) => {
      new ExperienceResolver(storage.business.db, roleId, options?.audience).require("evidence", evidenceId);
      return new MemoryStore(storage.business.db).getEvidenceDetail(roleId, evidenceId, options?.visibleMessagesOnly,
        options?.audience?.storyTime);
    });
  }

  getSummary(roleId: string, summaryId: string, audience?: ExperienceAudience): SummaryDetail {
    return this.access.withStore(roleId, (storage) => {
      new ExperienceResolver(storage.business.db, roleId, audience).require("daily_summary", summaryId);
      const store = new MemoryStore(storage.business.db);
      return {
        ...store.getSummary(roleId, summaryId),
        sources: store.listSummarySources(summaryId),
      };
    });
  }

  correctEvent(
    roleId: string,
    eventId: string,
    input: EventCorrection,
    actor: MemoryCorrectionSource = "agent_correction",
    audience?: ExperienceAudience,
  ): { eventId: string; version: number; updatedAt: string } {
    return this.access.withStore(roleId, (storage) => {
      const store = new MemoryStore(storage.business.db);
      const updated = storage.business.db.transaction(() => {
        const current = store.getEvent(roleId, eventId);
        if (
          Object.keys(input.patch).length === 0 &&
          (input.addEvidenceIds?.length ?? 0) === 0 &&
          (input.supersedeClaimIds?.length ?? 0) === 0
        ) {
          throw new InvalidMemoryCorrectionError(
            "事件纠错没有提供任何变化",
            { eventId },
          );
        }
        const occurredAtStart =
          input.patch.occurredAtStart ?? current.occurredAtStart;
        const occurredAtEnd =
          input.patch.occurredAtEnd === undefined
            ? current.occurredAtEnd
            : input.patch.occurredAtEnd;
        if (occurredAtEnd !== null && occurredAtEnd < occurredAtStart) {
          throw new InvalidMemoryCorrectionError(
            "事件结束时间早于开始时间",
            { eventId },
          );
        }
        const experienceDate = input.patch.occurredAtStart
          ? localDateFromIso(input.patch.occurredAtStart, this.timeZone)
          : current.experienceDate;
        const resolver = new ExperienceResolver(storage.business.db, roleId, audience);
        resolver.require("event", eventId);
        for (const id of input.addEvidenceIds ?? []) resolver.require("evidence", id);
        const invalidations = new MemoryInvalidationService(storage.business.db, roleId);
        invalidations.corrected("event", eventId, this.now().toISOString());
        return store.updateEvent({
          roleId,
          eventId,
          expectedVersion: input.expectedVersion,
          patch: input.patch,
          addEvidenceIds: input.addEvidenceIds ?? [],
          currentRound: store.getCurrentRound(roleId),
          now: this.now().toISOString(),
          experienceDate,
          changeSource: actor,
          ...(input.supersedeClaimIds ? { supersedeClaimIds: input.supersedeClaimIds } : {}),
          ...(input.claimReplacements ? { claimReplacements: input.claimReplacements } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        });
      }).immediate();
      this.onInvalidation?.(roleId);
      return {
        eventId: updated.eventId,
        version: updated.version,
        updatedAt: updated.updatedAt,
      };
    });
  }

  correctSummary(
    roleId: string,
    summaryId: string,
    input: SummaryCorrection,
    actor: MemoryCorrectionSource = "agent_correction",
    audience?: ExperienceAudience,
  ): { summaryId: string; version: number; updatedAt: string } {
    return this.access.withStore(roleId, (storage) => {
      const store = new MemoryStore(storage.business.db);
      const updated = storage.business.db.transaction(() => {
        new MemoryInvalidationService(storage.business.db, roleId).corrected("daily_summary", summaryId, this.now().toISOString());
        new ExperienceResolver(storage.business.db, roleId, audience).require("daily_summary", summaryId);
        return store.correctSummary({
          roleId,
          summaryId,
          expectedVersion: input.expectedVersion,
          summary: input.summary,
          changeSource: actor,
          ...(input.reason ? { reason: input.reason } : {}),
          now: this.now().toISOString(),
        });
      }).immediate();
      this.onInvalidation?.(roleId);
      return {
        summaryId: updated.summaryId,
        version: updated.version,
        updatedAt: updated.updatedAt,
      };
    });
  }

  private diaryWrites(roleId: string, storage: RoleStorage): DiaryWriteRecovery {
    return new DiaryWriteRecovery(storage.business.db, roleId, () => storage.paths.workspaceDir, this.now);
  }

  recoverPendingDiaries(roleId: string) {
    return this.access.withStore(roleId, storage => {
      new MemoryInvalidationService(storage.business.db, roleId).drain(this.now().toISOString());
      return this.diaryWrites(roleId, storage).recoverPending();
    });
  }

  listDiaries(roleId: string): DiaryRecord[] {
    return this.access.withStore(roleId, storage => {
      this.diaryWrites(roleId, storage).recoverPending();
      return new MemoryStore(storage.business.db).listDiaries(roleId);
    });
  }

  createDiary(roleId: string, input: DiaryCreateInput, audience?: ExperienceAudience, soloExecutionId?: string): DiaryDetail {
    return this.access.withStore(roleId, storage => {
      const writes = this.diaryWrites(roleId, storage);
      const eventIds = [...new Set(input.eventIds ?? [])];
      const resolver = new ExperienceResolver(storage.business.db, roleId, audience);
      for (const eventId of eventIds) resolver.require("event", eventId);
      const requestHash = sha256(JSON.stringify(["create", input.content, input.occurredAt, eventIds]));
      return writes.write(input.operationId ?? randomUUID(), requestHash, () => {
        writes.recoverPending();
        const diaryId = randomUUID();
        const createdAt = this.now().toISOString();
        const occurredAt = input.occurredAt ?? createdAt;
        const experienceDate = localDateFromIso(occurredAt, this.timeZone);
        const soloEntry = soloExecutionId && eventIds.length <= 1
          ? { executionId: soloExecutionId, ...(eventIds.length && { eventId: eventIds[0]! }) } : undefined;
        return {
          diaryId, operationKind: "create", relativePath: `diaries/${experienceDate}/${diaryId}.md`,
          previousHash: null, targetHash: sha256(input.content), targetContent: input.content,
          eventIds, metadata: { occurredAt, experienceDate, ...(soloEntry && { soloEntry }) }, createdAt,
        };
      });
    });
  }

  /** DL-225：以工作空间原文为追加底稿，只在首次准备时拼接一次。 */
  updateDiary(roleId: string, diaryId: string, input: DiaryUpdateInput, audience?: ExperienceAudience): DiaryDetail {
    return this.access.withStore(roleId, storage => {
      const writes = this.diaryWrites(roleId, storage);
      const eventIds = [...new Set(input.eventIds ?? [])];
      const resolver = new ExperienceResolver(storage.business.db, roleId, audience);
      for (const eventId of eventIds) resolver.require("event", eventId);
      const requestHash = sha256(JSON.stringify([input.mode, diaryId, input.content, eventIds]));
      return writes.write(input.operationId ?? randomUUID(), requestHash, () => {
        writes.recoverPending(diaryId);
        if (input.mode === "append" || audience) resolver.require("diary", diaryId);
        const snapshot = new MemoryStore(storage.business.db).findDiarySnapshot(roleId, diaryId);
        if (!snapshot) throw new DiaryNotFoundError(diaryId);
        const { relativePath, occurredAt, experienceDate } = snapshot.detail;
        const file = readDiaryFile(safeWorkspacePath(storage.paths.workspaceDir, relativePath));
        let targetContent = input.content;
        if (input.mode === "append") {
          if (!file) throw new DiaryFileMissingError(diaryId);
          targetContent = mergeDiaryAppendContent(file.content, input.content);
        }
        return {
          diaryId, operationKind: input.mode, relativePath, previousHash: file?.hash ?? null,
          targetHash: sha256(targetContent), targetContent, eventIds,
          metadata: { occurredAt, experienceDate, snapshotHash: snapshot.contentHash }, createdAt: this.now().toISOString(),
        };
      });
    });
  }

  getDiary(roleId: string, diaryId: string): DiaryDetail {
    return this.access.withStore(roleId, (storage) => {
      this.diaryWrites(roleId, storage).recoverPending(diaryId);
      const store = new MemoryStore(storage.business.db);
      new ExperienceResolver(storage.business.db, roleId).require("diary", diaryId);
      const snapshot = store.findDiarySnapshot(roleId, diaryId);
      if (!snapshot) throw new DiaryNotFoundError(diaryId);
      const filePath = safeWorkspacePath(storage.paths.workspaceDir, snapshot.detail.relativePath);
      let file;
      try {
        file = readDiaryFile(filePath);
      } catch {
        throw new DiaryFileMissingError(diaryId);
      }
      if (!file) throw new DiaryFileMissingError(diaryId);
      const { content, hash: contentHash } = file;
      if (contentHash === snapshot.contentHash && content === snapshot.detail.content) return snapshot.detail;
      const updated = storage.business.db.transaction(() => store.updateDiarySnapshot({
        roleId, diaryId, content, contentHash, now: this.now().toISOString(),
      }))();
      return { ...updated, content, eventIds: snapshot.detail.eventIds };
    });
  }

  /**
   * 按日记编号分段读取正文（GAP-06）：复用 getDiary 的管道
   * （角色隔离、路径防逃逸、文件缺失错误、快照哈希回写），
   * 按码点切片，保留 Markdown 正文与工作空间文件的对应关系。
   */
  getDiarySegment(
    roleId: string,
    diaryId: string,
    options: { fromChar?: number; maxChars?: number; audience?: ExperienceAudience | undefined } = {},
  ): DiarySegmentView & { diaryHash: string } {
    this.access.withStore(roleId, storage => new ExperienceResolver(storage.business.db, roleId, options.audience).require("diary", diaryId));
    const fromChar = Math.max(
      0,
      Math.floor(options.fromChar ?? 0),
    );
    const maxChars = Math.min(
      MAX_DIARY_SEGMENT_CHARS,
      Math.max(1, Math.floor(options.maxChars ?? DEFAULT_DIARY_SEGMENT_CHARS)),
    );
    const diary = this.getDiary(roleId, diaryId);
    const chars = Array.from(diary.content);
    const totalChars = chars.length;
    const start = Math.min(fromChar, totalChars);
    const end = Math.min(start + maxChars, totalChars);
    return {
      diaryHash: sha256(diary.content),
      diaryId: diary.diaryId,
      relativePath: diary.relativePath,
      occurredAt: diary.occurredAt,
      experienceDate: diary.experienceDate,
      content: chars.slice(start, end).join(""),
      totalChars,
      fromChar: start,
      toChar: end,
      hasMore: end < totalChars,
      eventIds: diary.eventIds,
    };
  }

  getStatus(roleId: string): MemoryStatus {
    return this.access.withStore(roleId, (storage) =>
      new MemoryStore(storage.business.db).getMemoryStatus(roleId),
    );
  }

  listBatches(roleId: string, limit: number, offset = 0): MemoryBatchRecord[] {
    return this.access.withStore(roleId, (storage) =>
      new MemoryStore(storage.business.db).listBatches(roleId, limit, offset),
    );
  }

  trigger(roleId: string): { triggerId: string; duplicate: boolean } {
    return this.access.withStore(roleId, (storage) =>
      new MemoryStore(storage.business.db).enqueueTrigger({
        roleId,
        kind: "manual",
        now: this.now().toISOString(),
      }),
    );
  }

  recordRecall(
    roleId: string,
    input: {
      executionId: string;
      type: MemoryRecordType;
      id: string;
    },
  ): boolean {
    return this.access.withStore(roleId, (storage) => {
      const store = new MemoryStore(storage.business.db);
      if (input.type === "event") {
        store.getEvent(roleId, input.id);
      } else if (input.type === "daily_summary") {
        store.getSummary(roleId, input.id);
      } else {
        store.getDiary(roleId, input.id);
      }
      return store.recordRecall({
        roleId,
        executionId: input.executionId,
        recordType: input.type,
        recordId: input.id,
        now: this.now().toISOString(),
      });
    });
  }

  /** 只使用检索后剩余的一个位置。沿本人明确关联的事件，补上当时的感受，保持普通日记的投递与撤回路径。 */
  private includePersonalDiary(storage: RoleStorage, roleId: string, request: MemorySearchRequest, context: SearchContext,
      items: MemorySearchItem[], now: string) {
    const { directText, audience } = context;
    if (context.mode !== "auto" || !directText || !context.executionId || audience?.actorId !== roleId ||
        audience.scope.kind !== "direct" || audience.storyTime !== undefined ||
        [...audience.presentIds, ...audience.recipientIds].some(id => id !== roleId && id !== PLAYER_ID) ||
        !request.types?.includes("diary") || tagFiltersOf(request).length || items.length >= (request.limit ?? 20) ||
        items.some(i => i.type === "diary")) return;
    const { topics } = directDiaryTopics(directText);
    const contains = (text: string, topic: string) => text.normalize("NFKC").toLowerCase().includes(topic);
    const event = items.find(i => i.type === "event" && topics.some(term => contains(i.title, term)));
    if (!event) return;
    const db = storage.business.db;
    const diary = linkedDiary(db, roleId, audience.scope.windowId, event.id, now);
    if (!diary || request.dateFrom && diary.experienceDate < request.dateFrom ||
        request.dateTo && diary.experienceDate > request.dateTo ||
        diary.lastRecall && localDateFromIso(diary.lastRecall, this.timeZone) === localDateFromIso(now, this.timeZone) ||
        !topics.some(t => contains(event.title, t) && diary.originals.some(line => contains(line, t)))) return;
    const snippet = diary.body.replace(/\s+/gu, " ").trim();
    // 找不到正文命中位置时不截半句，尤其不要丢掉后面的否定或改口。
    if (!snippet || snippet.length > AUTO_BRIEF_CHARS ||
        !new ExperienceResolver(db, roleId, audience, storage.paths.workspaceDir).canRead("diary", diary.id)) return;
    items.push({ type: "diary", id: diary.id, title: diary.title, snippet, diaryHash: diary.hash, experienceDate: diary.experienceDate,
      rank: items.length + 1 });
  }

  private runSearch(
    store: MemoryStore,
    roleId: string,
    request: MemorySearchRequest,
    context: SearchContext,
    workspaceDir?: string,
  ): MemorySearchItem[] {
    const {mode} = context;
    const db = store.getDatabase();
    const terms = recallSearchTerms(request.query ?? "", mode);
    const { tokens } = terms;
    if (request.query?.trim() && tokens.length === 0 && !request.dateFrom && !request.dateTo) return [];
    const matches = this.matchDocuments(db, roleId, terms);
    if (tokens.length && !matches.size) return [];
    const filterByMatch = tokens.length > 0;
    const documents = db
      .prepare(
        `SELECT document_id, record_type, record_id, title, body, updated_at
         FROM memory_search_documents WHERE role_id = ?
         ${filterByMatch ? "AND document_id IN (SELECT value FROM json_each(?))" : ""}`,
      )
      .all(...(filterByMatch ? [roleId, JSON.stringify([...matches.keys()])] : [roleId])) as DocumentRow[];
    const wantedTypes = new Set(request.types ?? []);
    const relevant = directDiaryFilter(context);
    const tagFilters = tagFiltersOf(request);
    const eventTags = tagFilters.length ? this.loadEventTags(db, roleId) : undefined;
    const items: Array<RankedMemory & {
      tokenMatches: number;
      ftsScore: number | null;
      like: boolean;
      updatedAt: string;
    }> = [];
    for (const document of documents) {
      const match = matches.get(document.document_id);
      if ((wantedTypes.size > 0 && !wantedTypes.has(document.record_type)) || !relevant(document)) {
        continue;
      }
      const experienceDate = this.experienceDateOf(
        db,
        roleId,
        document.record_type,
        document.record_id,
      );
      if (experienceDate === null) {
        continue;
      }
      if (request.dateFrom && experienceDate < request.dateFrom) {
        continue;
      }
      if (request.dateTo && experienceDate > request.dateTo) {
        continue;
      }
      if (tagFilters.length > 0) {
        if (document.record_type !== "event") {
          continue;
        }
        const tags = eventTags?.get(document.record_id);
        const matchesAll = tagFilters.every((filter) => {
          const values = tags?.get(filter.dimension);
          return filter.values.some((value) =>
            values?.has(normalizeTag(value)) ?? false,
          );
        });
        if (!matchesAll) {
          continue;
        }
      }
      const haystack = `${document.title}\n${document.body}`.toLowerCase();
      const tokenMatches = tokens.filter((token) =>
        haystack.includes(token.toLowerCase()),
      ).length;
      items.push({
        type: document.record_type,
        id: document.record_id,
        title: document.title,
        body: document.body,
        tokenMatches,
        ftsScore: match?.ftsScore ?? null,
        like: match?.like ?? false,
        experienceDate,
        updatedAt: document.updated_at,
      });
    }
    items.sort(compareSearchItems);
    const limit=request.limit ?? 20;
    const reorder=context.mode==="auto" && !request.dateFrom && !request.dateTo && !!request.query?.trim() &&
       !/查找|查一下|搜索|检索|原话|原文|哪天|几号|什么时候/u.test(request.query);
    const legal = new ExperienceResolver(db, roleId, context.audience, workspaceDir).select(
      items, reorder ? limit*3 : limit, context.mode === "manual", limitCompoundHits(terms));
    const visible=reorder ? rerankMemories(db,roleId,legal,request.query!,limit) : legal;
    return searchResults(store, roleId, visible, tokens, context, this.timeZone);
  }

  /**
   * 混合检索的候选集：单条 SQL 联表取回有效经历日期并下推类型与日期过滤，
   * 避免逐条 N+1 查询，且不要求字面命中以保留同义改写召回能力（411 R3-09）。
   */
  private collectCandidates(
    db: Database.Database,
    roleId: string,
    request: MemorySearchRequest,
  ): HybridCandidate[] {
    const clauses: string[] = [
      "d.role_id = ?",
      "COALESCE(e.experience_date, s.experience_date, di.experience_date) IS NOT NULL",
    ];
    const params: unknown[] = [roleId];
    const wantedTypes = request.types?.length ? [...new Set(request.types)] : [];
    if (wantedTypes.length > 0) {
      clauses.push(`d.record_type IN (${wantedTypes.map(() => "?").join(", ")})`);
      params.push(...wantedTypes);
    }
    if (request.dateFrom) {
      clauses.push("COALESCE(e.experience_date, s.experience_date, di.experience_date) >= ?");
      params.push(request.dateFrom);
    }
    if (request.dateTo) {
      clauses.push("COALESCE(e.experience_date, s.experience_date, di.experience_date) <= ?");
      params.push(request.dateTo);
    }
    const rows = db
      .prepare(
        `SELECT d.document_id, d.record_type, d.record_id, d.title, d.body, d.updated_at,
                COALESCE(e.experience_date, s.experience_date, di.experience_date) AS experience_date
         FROM memory_search_documents d
         LEFT JOIN memory_events e
           ON d.record_type = 'event' AND e.event_id = d.record_id AND e.role_id = d.role_id
         LEFT JOIN daily_summaries s
           ON d.record_type = 'daily_summary' AND s.summary_id = d.record_id AND s.role_id = d.role_id
         LEFT JOIN diaries di
           ON d.record_type = 'diary' AND di.diary_id = d.record_id AND di.role_id = d.role_id
         WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as Array<DocumentRow & { experience_date: string }>;
    const tagFilters = tagFiltersOf(request);
    const eventTags = tagFilters.length ? this.loadEventTags(db, roleId) : undefined;
    const candidates: HybridCandidate[] = [];
    for (const row of rows) {
      if (tagFilters.length > 0) {
        if (row.record_type !== "event") {
          continue;
        }
        const tags = eventTags?.get(row.record_id);
        const matchesAll = tagFilters.every((filter) => {
          const values = tags?.get(filter.dimension);
          return filter.values.some((value) =>
            values?.has(normalizeTag(value)) ?? false,
          );
        });
        if (!matchesAll) {
          continue;
        }
      }
      candidates.push({
        document: {
          document_id: row.document_id,
          record_type: row.record_type,
          record_id: row.record_id,
          title: row.title,
          body: row.body,
          updated_at: row.updated_at,
        },
        experienceDate: row.experience_date,
      });
    }
    return candidates;
  }

  /** 用既有 compareSearchItems 语义给字面命中排序，保持与纯 FTS5 一致。 */
  private rankFtsMatches(
    candidates: readonly HybridCandidate[],
    tokens: readonly string[],
    matches: ReadonlyMap<number, MatchInfo>,
  ): number[] {
    if (matches.size === 0) {
      return [];
    }
    const byId = new Map<number, HybridCandidate>(
      candidates.map((candidate): [number, HybridCandidate] => [
        candidate.document.document_id,
        candidate,
      ]),
    );
    const ranked = [...matches.entries()].flatMap(([documentId, match]) => {
      const candidate = byId.get(documentId);
      if (candidate === undefined) {
        return [];
      }
      const document = candidate.document;
      const haystack = `${document.title}\n${document.body}`.toLowerCase();
      const tokenMatches = tokens.filter((token) =>
        haystack.includes(token.toLowerCase()),
      ).length;
      return [{
        documentId,
        tokenMatches,
        ftsScore: match.ftsScore,
        like: match.like,
        experienceDate: candidate.experienceDate,
        updatedAt: document.updated_at,
        type: document.record_type,
        id: document.record_id,
      }];
    });
    ranked.sort(compareSearchItems);
    return ranked.map((item) => item.documentId);
  }

  /** 仅加载当次候选文档对应的向量缓存；按 500 条分片避免触及 SQLite 参数上限。 */
  private loadCachedVectors(
    db: Database.Database,
    roleId: string,
    modelKey: string,
    candidateIds: readonly number[],
  ): Map<number, CachedEmbeddingRow> {
    const map = new Map<number, CachedEmbeddingRow>();
    if (candidateIds.length === 0) {
      return map;
    }
    const chunkSize = 500;
    for (let offset = 0; offset < candidateIds.length; offset += chunkSize) {
      const slice = candidateIds.slice(offset, offset + chunkSize);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT document_id, content_hash, dimensions, vector_blob
           FROM memory_search_embeddings
           WHERE role_id = ? AND model_key = ? AND document_id IN (${placeholders})`,
        )
        .all(roleId, modelKey, ...slice) as CachedEmbeddingRow[];
      for (const row of rows) {
        map.set(row.document_id, row);
      }
    }
    return map;
  }

  /** 向量缓存是派生数据，写失败不应影响本次检索结果。 */
  private persistVectors(
    db: Database.Database,
    roleId: string,
    modelKey: string,
    pending: readonly PendingEmbedding[],
    computed: ReadonlyMap<number, Float32Array>,
    now: string,
  ): void {
    if (computed.size === 0) {
      return;
    }
    const insert = db.prepare(
      `INSERT OR REPLACE INTO memory_search_embeddings
       (document_id, role_id, model_key, content_hash, dimensions, vector_blob, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    try {
      db.transaction(() => {
        for (const item of pending) {
          const vector = computed.get(item.documentId);
          if (vector === undefined) {
            continue;
          }
          insert.run(
            item.documentId,
            roleId,
            modelKey,
            item.contentHash,
            vector.length,
            encodeVectorBlob(vector),
            now,
          );
        }
      })();
    } catch {
      // 缓存写入失败只丢失本次复用机会，不改变检索语义。
    }
  }

  private matchDocuments(
    db: Database.Database,
    roleId: string,
    { tokens, nearby, verb }: ReturnType<typeof recallSearchTerms>,
  ): Map<number, MatchInfo> {
    const matches = new Map<number, MatchInfo>();
    if (tokens.length === 0) {
      return matches;
    }
    const longTokens = tokens.filter((token) => Array.from(token).length >= 3);
    const shortTokens = tokens.filter((token) => Array.from(token).length > 0 && Array.from(token).length < 3);
    if (longTokens.length > 0) {
      const expression = longTokens
        .map((token) => `"${token.replace(/"/g, '""')}"`)
        .join(" OR ");
      const rows = db
        .prepare(
          `SELECT d.document_id, bm25(memory_search_fts) AS score
           FROM memory_search_fts
           JOIN memory_search_documents d ON d.document_id = memory_search_fts.rowid
           WHERE memory_search_fts MATCH ? AND d.role_id = ?`,
        )
        .all(expression, roleId) as Array<{
        document_id: number;
        score: number;
      }>;
      for (const row of rows) {
        matches.set(row.document_id, {
          ftsScore: row.score,
          like: false,
        });
      }
    }
    for (const token of shortTokens) {
      const pattern = `%${token.replace(/[%_\\]/g, "\\$&")}%`;
      const rows = db
        .prepare(
          `SELECT document_id FROM memory_search_documents
           WHERE role_id = ? AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')`,
        )
        .all(roleId, pattern, pattern) as Array<{
        document_id: number;
      }>;
      for (const row of rows) {
        const existing = matches.get(row.document_id);
        if (existing) {
          existing.like = true;
        } else {
          matches.set(row.document_id, { ftsScore: null, like: true });
        }
      }
    }
    if (nearby && verb) {
      // 补查明确问到的动作。仍由同一排序、日期、类型和听众权限过滤，原有命中优先。
      const candidates = db.prepare(
        "SELECT document_id, body FROM memory_search_documents WHERE role_id = ? AND record_type = 'event' " +
        "AND (instr(body, ?) OR instr(body, ?))",
      ).iterate(roleId, "不" + verb, "没" + verb) as Iterable<{ document_id: number; body: string }>;
      for (const row of candidates) {
        if (!matches.has(row.document_id) && nearby.test(row.body)) {
          matches.set(row.document_id, { ftsScore: null, like: true });
        }
      }
    }
    return matches;
  }

  private experienceDateOf(
    db: Database.Database,
    roleId: string,
    type: MemoryRecordType,
    id: string,
  ): string | null {
    if (type === "event") {
      const row = db
        .prepare(
          "SELECT experience_date, lifecycle_status FROM memory_events WHERE event_id = ? AND role_id = ?",
        )
        .get(id, roleId) as
        | { experience_date: string; lifecycle_status: string }
        | undefined;
      // 调用方已取得索引正文。已精炼事件只有仍保留具体线索时才有事件索引。
      if (!row) {
        return null;
      }
      return row.experience_date;
    }
    if (type === "daily_summary") {
      const row = db
        .prepare(
          "SELECT experience_date FROM daily_summaries WHERE summary_id = ? AND role_id = ?",
        )
        .get(id, roleId) as { experience_date: string } | undefined;
      return row?.experience_date ?? null;
    }
    const row = db
      .prepare(
        "SELECT experience_date FROM diaries WHERE diary_id = ? AND role_id = ?",
      )
      .get(id, roleId) as { experience_date: string } | undefined;
    return row?.experience_date ?? null;
  }

  private loadEventTags(
    db: Database.Database,
    roleId: string,
  ): Map<string, Map<string, Set<string>>> {
    const result = new Map<string, Map<string, Set<string>>>();
    const rows = db
      .prepare(
        `SELECT t.event_id, t.dimension, t.normalized_value
         FROM memory_event_tags t
         JOIN memory_events e ON e.event_id = t.event_id
         WHERE e.role_id = ?`,
      )
      .all(roleId) as Array<{
      event_id: string;
      dimension: string;
      normalized_value: string;
    }>;
    for (const row of rows) {
      let dimensions = result.get(row.event_id);
      if (!dimensions) {
        dimensions = new Map();
        result.set(row.event_id, dimensions);
      }
      let values = dimensions.get(row.dimension);
      if (!values) {
        values = new Set();
        dimensions.set(row.dimension, values);
      }
      values.add(row.normalized_value);
    }
    return result;
  }
}


function normalizeTag(value: string): string {
  return value.trim().toLowerCase();
}

/** 取整并限制下界；非法值回退到安全默认，避免异常配置放大后台开销。 */
function boundedInt(value: number | undefined, fallback: number, min: number): number {
  return value !== undefined && Number.isFinite(value) && value >= min
    ? Math.floor(value)
    : fallback;
}

function tagFiltersOf(
  request: MemorySearchRequest,
): Array<{ dimension: string; values: string[] }> {
  const filters: Array<{ dimension: string; values: string[] }> = [];
  if (request.people) {
    filters.push({ dimension: "person", values: request.people });
  }
  if (request.topics) {
    filters.push({ dimension: "topic", values: request.topics });
  }
  if (request.places) {
    filters.push({ dimension: "place", values: request.places });
  }
  if (request.emotions) {
    filters.push({ dimension: "emotion", values: request.emotions });
  }
  if (request.sources) {
    filters.push({ dimension: "source", values: request.sources });
  }
  return filters;
}

function compareSearchItems(
  left: {
    tokenMatches: number;
    ftsScore: number | null;
    like: boolean;
    experienceDate: string;
    updatedAt: string;
    type: MemoryRecordType;
    id: string;
  },
  right: {
    tokenMatches: number;
    ftsScore: number | null;
    like: boolean;
    experienceDate: string;
    updatedAt: string;
    type: MemoryRecordType;
    id: string;
  },
): number {
  if (left.tokenMatches !== right.tokenMatches) {
    return right.tokenMatches - left.tokenMatches;
  }
  const leftScore = left.ftsScore ?? Number.POSITIVE_INFINITY;
  const rightScore = right.ftsScore ?? Number.POSITIVE_INFINITY;
  if (leftScore !== rightScore) {
    return leftScore - rightScore;
  }
  if (left.experienceDate !== right.experienceDate) {
    return right.experienceDate.localeCompare(left.experienceDate);
  }
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt.localeCompare(left.updatedAt);
  }
  if (left.type !== right.type) {
    return left.type.localeCompare(right.type);
  }
  return left.id.localeCompare(right.id);
}

function compareHybridItems(
  left: {
    rrfScore: number;
    experienceDate: string;
    updatedAt: string;
    type: MemoryRecordType;
    id: string;
  },
  right: {
    rrfScore: number;
    experienceDate: string;
    updatedAt: string;
    type: MemoryRecordType;
    id: string;
  },
): number {
  if (left.rrfScore !== right.rrfScore) {
    return right.rrfScore - left.rrfScore;
  }
  if (left.experienceDate !== right.experienceDate) {
    return right.experienceDate.localeCompare(left.experienceDate);
  }
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt.localeCompare(left.updatedAt);
  }
  if (left.type !== right.type) {
    return left.type.localeCompare(right.type);
  }
  return left.id.localeCompare(right.id);
}

/**
 * 校验端口返回值并统一归一化；允许 Float32Array 与普通数字数组，
 * 其他形状或非有限值一律视为外部返回异常。
 */
function asEmbeddingVector(value: unknown): Float32Array | null {
  if (value instanceof Float32Array) {
    return value.length === 0 ? null : normalizeVector(value);
  }
  if (Array.isArray(value) && value.length > 0) {
    if (!value.every((item) =>
      typeof item === "number" && Number.isFinite(item))) {
      return null;
    }
    return normalizeVector(value as number[]);
  }
  return null;
}

/**
 * 以固定上限等待外部 Embedding，超时或外部取消都主动 abort；
 * 端口即使忽略 signal，取消竞速也会保证检索层及时结束。
 */
async function embedWithTimeout(
  port: EmbeddingPort,
  texts: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const combined = signal === undefined
    ? controller.signal
    : AbortSignal.any([signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("EMBEDDING_TIMEOUT");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  const cancelled = signal === undefined
    ? null
    : new Promise<never>((_, reject) => {
        onAbort = () => {
          const error = new Error("EMBEDDING_ABORTED");
          controller.abort(error);
          reject(error);
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
  // 竞速可能先由端口成功结算；避免随后的取消 rejection 成为未处理异常。
  cancelled?.catch(() => undefined);
  try {
    return await Promise.race([
      port.embed(texts, combined),
      timeout,
      ...(cancelled === null ? [] : [cancelled]),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function directDiaryTopics(input: string) {
  const lines = personalSpeechLines(input, "topic")
    .filter(line => !isOpenEndedDirectGreeting(line) && !personalOpening(line));
  const text = lines.join(" ");
  const terms = new Set(recallSearchTerms(text, "auto").tokens);
  return { lines, topics: specificTopicAnchors(text).filter(t => terms.has(t)) };
}

/** 自动带回私人原文时，寒暄、时段和上一轮借来的词不能单独占位。角色仍可主动按日期或语义深查。 */
function directDiaryFilter(context: SearchContext) {
  const scope = context.audience?.scope;
  if (context.mode !== "auto" || !context.directText || scope?.kind !== "direct") return () => true;
  const { lines, topics } = directDiaryTopics(context.directText);
  // 明确问起一件事时允许不同措辞的语义命中。全文检索仍只凭本轮话题，不能借时段词入选。
  const question = topics.length > 0 && lines.some(quote =>
    classifyDialogueFact({ quote, channel: scope.channel, speaker: "user", form: "input" }, false).statement === "question");
  return (doc: DocumentRow, semantic = false) => {
    if (doc.record_type !== "diary" || semantic && question) return true;
    const text = doc.body.normalize("NFKC").toLowerCase();
    return topics.some(term => text.includes(term));
  };
}

/** 只靠补词入选的记录共享两个名额。原词、语义、显式查询仍走原有排序和上限。 */
function limitCompoundHits({ tokens, extra }: ReturnType<typeof recallSearchTerms>) {
  if (!extra?.size) return;
  const original = tokens.filter(token => !extra.has(token));
  let remaining = 2;
  return ({ title, body }: RankedMemory) => {
    const text = (title + "\n" + body).toLowerCase();
    if (original.some(t => text.includes(t))) return true;
    for (const term of extra) if (text.includes(term)) return remaining-- > 0;
    return true;
  };
}

/** 先排名再取概况，只有自动入选的事件才需要读取线索结构。 */
function searchResults(
  store: MemoryStore, roleId: string, selected: readonly RankedMemory[],
  tokens: readonly string[], { mode, audience }: SearchContext, timeZone: string | undefined, recheck = false,
): MemorySearchItem[] {
  // 剧情时钟可为空串。继续自动选取来源证词，但不向剧情投影现实本地时间。
  const localClock = mode === "auto" && audience?.storyTime === undefined ? createLocalClockFormatter(timeZone) : undefined;
  const items: MemorySearchItem[] = [];
  for (const { type, id, title, body, experienceDate } of selected) {
    let snippet: string;
    if (recheck || mode === "auto" && type === "event") {
      // 等待向量服务时可能已经撤下或更正，过期候选不投递，也不记作本次命中。
      const current = store.getSearchDocument(roleId, type, id);
      if (!current || current.title !== title || current.body !== body) continue;
    }
    if (mode === "auto" && type === "event") {
      snippet = eventSnippet(store, roleId, id, body, tokens, localClock);
    } else if (mode === "auto" && type === "diary") {
      // 日记标题来自首行。短篇若只截命中行，可能重复标题并漏掉下一段的行动、改口或尚未尝试的说明。
      const compact = body.replace(/\s+/gu, " ").trim();
      snippet = compact.length <= AUTO_BRIEF_CHARS ? compact : makeSnippet(body, tokens);
    } else {
      snippet = makeSnippet(body, tokens);
    }
    items.push({ type, id, title, snippet, experienceDate, rank: items.length + 1,
      ...(mode !== "manual" && type === "diary" && { diaryHash: sha256(body) }) });
  }
  return items;
}

function snippetWindow(body: string, tokens: readonly string[]) {
  const width = 120;
  let offset = 0;
  let bestStart = 0;
  let bestEnd = Math.min(body.length, width);
  let bestScore = 0;
  // 每条说法单独占一行。让同一段里同时出现的多个线索优先，并尽量留下段首的来源说明。
  for (const line of body.split("\n")) {
    for (let start = 0; start < line.length; start += width / 2) {
      const slice = line.slice(start, start + width).toLowerCase();
      const score = tokens.reduce((total, term) =>
        total + (slice.includes(term) ? Math.min(term.length, 12) : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        bestStart = offset + start;
        bestEnd = bestStart + slice.length;
      }
      if (start + width >= line.length) break;
    }
    offset += line.length + 1;
  }
  return { bestStart, bestEnd };
}

function makeSnippet(body: string, tokens: readonly string[]): string {
  const { bestStart, bestEnd } = snippetWindow(body, tokens);
  const snippet = body.slice(bestStart, bestEnd).replace(/\s+/g, " ").trim();
  return `${bestStart > 0 ? "…" : ""}${snippet}${bestEnd < body.length ? "…" : ""}`;
}

interface EventPart {
  kind: MemoryClaimRecord["kind"] | "summary" | "feeling";
  start: number;
  source: string;
  textStart: number;
  text: string;
}

function eventSnippet(store: MemoryStore, roleId: string, id: string, body: string, tokens: readonly string[],
  localClock?: ReturnType<typeof createLocalClockFormatter>): string {
  const compact = body.replace(/\s+/gu, " ").trim();
  const fits = compact.length <= AUTO_BRIEF_CHARS;
  if (fits && !body.includes("\n") && !body.includes("） ")) return compact;

  // 仅按索引的实际顺序对齐结构。精炼后不再取档案里的原摘要，也不从用户文字猜测线索类别。
  const event = store.getEvent(roleId, id);
  const parts: EventPart[] = [];
  let offset = 0;
  const add = (kind: EventPart["kind"], value: string, source = "", at?: string) => {
    if (!value || !body.startsWith(value, offset)) return;
    const end = offset + value.length;
    if (end !== body.length && body[end] !== "\n") return;
    // 只替换已按原文及偏移核准的来源头。索引、命中坐标、检索排序及引文本身仍用原始材料。
    let display = source;
    if (localClock && at && source.includes("（" + at) && /T.*(?:Z|[+-]\d{2}:?\d{2})$/iu.test(at) && Number.isFinite(Date.parse(at))) {
      const clock = localClock(at);
      display = source.replace("（" + at, `（本地 ${clock.localDate} ${clock.localTime}`);
    }
    parts.push({ kind, start: offset, textStart: offset + source.length, source: display, text: value.slice(source.length) });
    offset = end + 1;
  };
  if (event.lifecycleStatus === "active") {
    add("summary", event.summary);
    add("feeling", event.subjectiveExperience);
  }
  for (const claim of searchableClaims(store.listEventClaims(roleId, id))) {
    const line = claimSearchText(claim);
    add(claim.kind, line, line.slice(0, line.indexOf("） ") + 2), claim.correctionSource ? claim.recordedAt : claim.sourceAt);
  }
  // 旧格式无法精确对齐时仍只从可检索正文摘录。
  if (!parts.length || offset <= body.length) return fits ? compact : makeSnippet(body, tokens);

  const { bestStart, bestEnd } = snippetWindow(body, tokens);
  const window = body.slice(bestStart, bestEnd).toLowerCase();
  const term = tokens.filter(t => window.includes(t)).sort((a, b) => b.length - a.length)[0];
  const hit = bestStart + (term ? window.indexOf(term) : 0);
  const recent = parts.slice().reverse();
  const relevant = recent.find(part => part.start <= hit)!;
  const summary = parts.find(p => p.kind === "summary");
  if (fits) {
    // 本地时刻的来源头可能比短格式时间戳更长。超出预算时按命中项重新选择，不能保留全部来源再硬截正文。
    const omitSummary = summary && parts.some(p => p.source && p.text === summary.text);
    const rendered = parts.filter(p => !(omitSummary && p === summary))
      .map(p => p.source + p.text).join(" ").replace(/\s+/gu, " ").trim();
    if (rendered.length <= AUTO_BRIEF_CHARS) return rendered;
  }
  const chosen = new Set([relevant]);
  for (const extra of [
    summary,
    // 仍有效的更正单独保留，后来的感想不能覆盖对约定、地点等事实的修订。
    recent.find(p => p.kind === "correction"),
    recent.find(p => p.kind === "released" || p.kind === "reflection" || p.kind === "practice"),
    recent.find(p => p.kind === "commitment"),
  ]) if (extra) chosen.add(extra);
  if (summary && [...chosen].some(p => p.source && p.text === summary.text)) chosen.delete(summary);

  // 短句先完整保留，余量留给长段；呈现时仍按原始顺序，避免将后来的反转写成起因。
  let remaining = AUTO_BRIEF_CHARS - (chosen.size - 1);
  const ordered = [...chosen].sort((a, b) => a.text.length + a.source.length - b.text.length - b.source.length);
  return ordered.map((part, index) => {
    const budget = Math.floor(remaining / (ordered.length - index));
    const anchor = part === relevant ? Math.max(0, hit - part.textStart) : 0;
    const value = part.source + eventExcerpt(part.text, anchor, budget - part.source.length);
    remaining -= value.length;
    return { start: part.start, value };
  }).sort((a, b) => a.start - b.start).map(p => p.value).join(" ");
}

function eventExcerpt(text: string, anchor: number, limit: number): string {
  if (text.length <= limit) return text.replace(/\s+/gu, " ").trim();
  const width = limit - 2;
  let start = Math.max(0, Math.min(text.length - width, anchor - Math.floor(width / 3)));
  if (start > 0) {
    const boundary = text.slice(start, anchor).search(/[。！？!?\n]/u);
    if (boundary >= 0) start += boundary + 1;
  }
  // 条件变化常在段尾。被截去的结句足够短时保留整句，同时为命中处留下足够的上下文。
  const ending = text.match(/[。！？!?\n]([^。！？!?\n]{1,90}[。！？!?]?[”」』]?)\s*$/u)?.[1] ?? "";
  const suffix = start + width < text.length && ending.length <= width / 3 ? ending : "";
  let end = start + width - suffix.length;
  if (end < text.length) {
    const ends = [...text.slice(anchor, end).matchAll(/[。！？!?\n]/gu)];
    if (ends.length) end = anchor + ends.at(-1)!.index + 1;
  }
  const value = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "").replace(/\s+/gu, " ").trim();
  return (start ? "…" : "") + value + (end < text.length ? "…" : "") + suffix;
}

function mergeDiaryAppendContent(existing: string, appended: string): string {
  const base = existing.replace(/\s+$/u, "");
  const addition = appended.replace(/^\s+/u, "");
  if (base.length === 0) {
    return appended;
  }
  if (addition.length === 0) {
    return existing;
  }
  return `${base}\n\n${addition}`;
}
