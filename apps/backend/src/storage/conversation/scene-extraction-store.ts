import type Database from "better-sqlite3";
import type { ClaimedMessage } from "../../domain/conversation.js";
import type { MessageRecord } from "../../domain/conversation-records.js";
import type { DialogueMode } from "../../domain/scene-ledger.js";
import { SceneFieldStore } from "./scene-field-store.js";

interface SceneExtractionAnchor {
  strategy?: "deferred" | "assisted_once";
  executionId: string;
  messageId: string;
  windowId: string;
  sequence: number;
  dialogueMode: DialogueMode;
  bindingKey: string;
  sourceKey: string;
  replyKey: string;
  stageEntryId: string;
  definitionRevision: number;
  presetVersion: number;
  version: number;
  resetScene: boolean;
  protectPlace: boolean;
}

type Settlement = "applied" | "empty" | "failed" | "stale";

export interface SceneExtractionJob extends SceneExtractionAnchor {
  roleId: string;
  strategy: "deferred" | "assisted_once";
  status: "pending" | "running" | Settlement;
  expectedVersion: number;
  appliedVersion: number | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
}

interface JobRow extends Omit<SceneExtractionJob, "resetScene" | "protectPlace"> {
  resetScene: number;
  protectPlace: number;
}

const COLUMNS = `strategy, message_id AS messageId, execution_id AS executionId, role_id AS roleId, window_id AS windowId,
  sequence, dialogue_mode AS dialogueMode, binding_key AS bindingKey, source_key AS sourceKey, reply_key AS replyKey,
  stage_entry_id AS stageEntryId, definition_revision AS definitionRevision, preset_version AS presetVersion,
  version, expected_version AS expectedVersion, applied_version AS appliedVersion, reset_scene AS resetScene,
  protect_place AS protectPlace, status, attempt, created_at AS createdAt, updated_at AS updatedAt`;
const OPEN = "status IN ('pending', 'running')";
const ANCHOR = `FROM messages m
  JOIN windows w ON w.window_id = m.window_id AND w.role_id = @roleId
  JOIN executions e ON e.execution_id = m.execution_id AND e.window_id = w.window_id AND e.role_id = w.role_id
  WHERE m.message_id = @messageId AND m.window_id = @windowId AND m.sequence = @sequence
    AND m.sender = 'assistant' AND m.channel = 'scene' AND m.status = 'completed'
    AND m.deleted_at IS NULL AND m.is_opening = 0 AND e.execution_id = @executionId
    AND e.status = 'completed' AND e.trigger_type = 'user_message'`;

function toJob(row: JobRow): SceneExtractionJob {
  return { ...row, resetScene: row.resetScene === 1, protectPlace: row.protectPlace === 1 };
}

export class SceneExtractionStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  /** 与前台回复共用事务。只允许相邻的前台版本延续旧任务，不能跨过手改、删改或换段。 */
  enqueue(input: SceneExtractionAnchor & { now: string }): boolean {
    return this.db.transaction(() => {
      const params = {
        ...input, strategy: input.strategy ?? "deferred", roleId: this.roleId, resetScene: Number(input.resetScene), protectPlace: Number(input.protectPlace),
      };
      const inserted = this.db.prepare(`INSERT INTO scene_extraction_jobs
        (strategy, message_id, execution_id, role_id, window_id, sequence, dialogue_mode, binding_key, source_key, reply_key,
         stage_entry_id, definition_revision, preset_version, version, expected_version, reset_scene, protect_place,
         created_at, updated_at)
        SELECT @strategy, @messageId, @executionId, @roleId, @windowId, @sequence, @dialogueMode, @bindingKey, @sourceKey, @replyKey,
          @stageEntryId, @definitionRevision, @presetVersion, @version, @version, @resetScene, @protectPlace, @now, @now
        ${ANCHOR} ON CONFLICT DO NOTHING`).run(params);
      if (!inserted.changes) return false;
      this.db.prepare(`UPDATE scene_extraction_jobs SET expected_version = @version, updated_at = @now
        WHERE role_id = @roleId AND window_id = @windowId AND sequence < @sequence AND ${OPEN}
          AND strategy='deferred' AND @strategy='deferred' AND expected_version = @version - 1`).run(params);
      return true;
    })();
  }

  get(messageId: string): SceneExtractionJob | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM scene_extraction_jobs WHERE role_id = ? AND message_id = ?`)
      .get(this.roleId, messageId) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  listOpen(windowId: string): SceneExtractionJob[] {
    const rows = this.db.prepare(`SELECT ${COLUMNS} FROM scene_extraction_jobs
      WHERE role_id = ? AND window_id = ? AND ${OPEN} ORDER BY sequence`).all(this.roleId, windowId) as JobRow[];
    return rows.map(toJob);
  }

  hasOpen(windowId?: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM scene_extraction_jobs WHERE role_id = ? AND ${OPEN}
      ${windowId === undefined ? "" : "AND window_id = ?"} LIMIT 1`)
      .get(...(windowId === undefined ? [this.roleId] : [this.roleId, windowId]));
  }

  /** 调度器仍按角色串行。独立领取者仅可越过已经持有字段锚点的运行中任务。 */
  claim(now: string, allowOverlapping = false): SceneExtractionJob | null {
    // 先明确开放状态集合再限定 pending，让 SQLite 命中局部索引，不遍历历史终态。
    const row = this.db.prepare(`UPDATE scene_extraction_jobs SET status = 'running', attempt = attempt + 1, updated_at = ?
      WHERE message_id = (
        SELECT j.message_id FROM scene_extraction_jobs j WHERE j.role_id = ? AND j.${OPEN} AND j.status = 'pending' AND (j.strategy='deferred' OR j.attempt=0)
          AND NOT EXISTS (SELECT 1 FROM scene_extraction_jobs p WHERE p.role_id = j.role_id AND p.window_id = j.window_id
            AND p.${OPEN} AND p.sequence < j.sequence
            AND (p.status='pending' OR ?=0 OR NOT EXISTS (
              SELECT 1 FROM pending_scene_fields f WHERE f.message_id=p.message_id)))
        ORDER BY j.created_at, j.rowid LIMIT 1
      ) RETURNING ${COLUMNS}`).get(now, this.roleId, Number(allowOverlapping)) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  /** 单次作业丢失当轮写权后，不再领取。返回受影响窗口以唤醒等待结算的消费者。 */
  expireOnce(now: string, windowId?: string): string[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`UPDATE scene_extraction_jobs SET status='failed', updated_at=?
        WHERE role_id=? AND strategy='assisted_once' AND ${OPEN} AND (? IS NULL OR window_id=?)
        RETURNING message_id, window_id`).all(now, this.roleId, windowId ?? null, windowId ?? null) as Array<{message_id: string; window_id: string}>;
      const fields = new SceneFieldStore(this.db, this.roleId);
      for (const { message_id: id } of rows) {
        fields.failPending(id, now);
        fields.mark(id, "invalidated", now);
      }
      return [...new Set(rows.map(row => row.window_id))];
    })();
  }

  recover(now: string): string[] {
    const expired = this.expireOnce(now);
    this.db.prepare(`UPDATE scene_extraction_jobs SET status = 'pending', updated_at = ?
      WHERE role_id = ? AND ${OPEN} AND strategy='deferred' AND status = 'running'`).run(now, this.roleId);
    return expired;
  }

  discardOpen(now: string): string[] {
    return this.db.transaction(() => {
      const expired = this.expireOnce(now);
      new SceneFieldStore(this.db, this.roleId).invalidate(now);
      const rows = this.db.prepare(`UPDATE scene_extraction_jobs SET status = 'stale', updated_at = ?
        WHERE role_id = ? AND ${OPEN} RETURNING window_id`).pluck().all(now, this.roleId) as string[];
      return [...new Set([...expired, ...rows])];
    })();
  }

  /** 已结算的后继快照同样参加沿途继承。不能把后继消息正文带进本次提取。 */
  amendmentChain(job: SceneExtractionJob) {
    const rows = this.db.prepare(`SELECT s.message_id AS messageId,s.sequence,j.reset_scene,j.protect_place
      FROM message_scene_snapshots s JOIN messages m ON m.message_id=s.message_id
      LEFT JOIN scene_extraction_jobs j ON j.message_id=s.message_id
      WHERE s.role_id=? AND s.window_id=? AND s.sequence>=? AND m.deleted_at IS NULL AND m.status='completed'
        AND m.channel='scene' AND m.sender='assistant'
        AND (j.message_id IS NULL OR (j.window_id=s.window_id AND j.role_id=s.role_id AND j.sequence=s.sequence
          AND j.stage_entry_id=? AND j.preset_version=? AND j.definition_revision=? AND j.dialogue_mode=?))
      ORDER BY s.sequence`).all(this.roleId, job.windowId, job.sequence, job.stageEntryId, job.presetVersion,
        job.definitionRevision, job.dialogueMode) as
      { messageId: string; sequence: number; reset_scene: number | null; protect_place: number | null }[];
    return rows.map(row => ({ messageId: row.messageId, sequence: row.sequence,
      resetScene: !!row.reset_scene, protectPlace: !!row.protect_place }));
  }

  /** 必须在补写事务内按原领取次数和窗口当前版本比较更新，不能为旧领取放宽结算等式。 */
  relocate(job: SceneExtractionJob, version: number, now: string): boolean {
    if (!this.db.inTransaction || version < job.expectedVersion || (job.strategy === "assisted_once" && version !== job.version)) return false;
    return this.db.prepare(`UPDATE scene_extraction_jobs SET expected_version=?, updated_at=?
      WHERE role_id=? AND window_id=? AND message_id=? AND execution_id=? AND status='running'
        AND attempt=? AND expected_version=? AND ?=(SELECT version FROM window_scene_states WHERE window_id=? AND role_id=?)`)
      .run(version, now, this.roleId, job.windowId, job.messageId, job.executionId, job.attempt, job.expectedVersion,
        version, job.windowId, this.roleId).changes === 1;
  }

  /** undefined 表示无发布协议的旧执行，null 表示有发布记录但已换代或不再对应本消息。 */
  outputEpoch(job: SceneExtractionJob, reply: string): number | null | undefined {
    const row = this.db.prepare(`SELECT output_epoch, message_id, state, channel, window_id, published_text FROM execution_outputs
      WHERE role_id=? AND execution_id=? ORDER BY output_epoch DESC LIMIT 1`).get(this.roleId, job.executionId) as
      { output_epoch: number; message_id: string | null; state: string; channel: string; window_id: string; published_text: string } | undefined;
    if (!row) return undefined;
    return row.message_id === job.messageId && row.window_id === job.windowId && row.channel === "scene" &&
      row.state === "completed" && reply.startsWith(row.published_text) && !reply.slice(row.published_text.length).trim()
      ? row.output_epoch : null;
  }

  /** 补写账本和结算任务须在同一事务。只有本次新增的版本可以推进同窗后序任务。 */
  finish(messageId: string, status: Settlement, now: string, appliedVersion?: number, attempt?: number,
    rejected?: ReadonlySet<string>): boolean {
    if ((status === "applied") !== (appliedVersion !== undefined)) return false;
    return this.db.transaction(() => {
      const row = this.db.prepare(`UPDATE scene_extraction_jobs
        SET status = @status, updated_at = @now, applied_version = @appliedVersion
        WHERE role_id = @roleId AND message_id = @messageId AND status = 'running'
          AND (@attempt IS NULL OR attempt = @attempt)
          AND (@appliedVersion IS NULL OR expected_version + 1 = @appliedVersion)
        RETURNING window_id, sequence, strategy`).get({
          roleId: this.roleId, messageId, status, now, attempt: attempt ?? null, appliedVersion: appliedVersion ?? null,
        }) as { window_id: string; sequence: number; strategy: string } | undefined;
      if (!row) return false;
      const fields = new SceneFieldStore(this.db, this.roleId);
      if ((row.strategy === "assisted_once" && status === "stale") || status === "failed" || (status !== "stale" && rejected?.size)) fields.failPending(messageId, now, rejected);
      fields.mark(messageId, status === "stale" ? "invalidated" : "skipped", now);
      if (appliedVersion !== undefined) {
        this.db.prepare(`UPDATE scene_extraction_jobs SET expected_version = ?, updated_at = ?
          WHERE role_id = ? AND window_id = ? AND sequence > ? AND strategy='deferred' AND ${OPEN} AND expected_version = ?`)
          .run(appliedVersion, now, this.roleId, row.window_id, row.sequence, appliedVersion - 1);
      }
      return true;
    })();
  }

  /** 补写版本在窗口内唯一，区间计数完整才能排除其他来源的改动。 */
  isOnlyAmendments(windowId: string, fromVersion: number, toVersion: number): boolean {
    if (!Number.isSafeInteger(fromVersion) || !Number.isSafeInteger(toVersion) ||
        fromVersion < 0 || toVersion < fromVersion) return false;
    return this.db.prepare(`SELECT count(*) FROM scene_extraction_jobs
      WHERE role_id = ? AND window_id = ? AND applied_version > ? AND applied_version <= ?`)
      .pluck().get(this.roleId, windowId, fromVersion, toVersion) === toVersion - fromVersion;
  }

  /** 只读正式原文。重答按最终处理执行归属，任一来信被删或重新领取时拒绝整组，内容摘要由调用方复核。 */
  sources(job: SceneExtractionJob): { userLines: ClaimedMessage[]; reply: MessageRecord } | null {
    if (job.roleId !== this.roleId) return null;
    const anchor = this.db.prepare(`SELECT m.message_id AS messageId, m.window_id AS windowId, m.sender, m.content,
      m.source_platform AS sourcePlatform, m.channel, m.status, m.sequence, m.submission_id AS submissionId,
      m.created_at AS createdAt, m.updated_at AS updatedAt, e.story_intent_id AS storyIntent
      ${ANCHOR} AND EXISTS (SELECT 1 FROM scene_extraction_jobs j
        WHERE j.message_id = m.message_id AND j.role_id = @roleId AND j.window_id = @windowId
          AND j.execution_id = @executionId AND j.sequence = @sequence AND j.attempt = @attempt
          AND j.binding_key = @bindingKey AND j.source_key = @sourceKey AND j.reply_key = @replyKey
          AND j.status = @status AND j.${OPEN})`)
      .get(job) as (MessageRecord & { storyIntent: string | null }) | undefined;
    if (!anchor) return null;
    const { storyIntent, ...reply } = anchor;
    const rows = this.db.prepare(`SELECT message_id AS messageId, window_id AS windowId, channel, content, sequence,
      created_at AS createdAt, (deleted_at IS NULL AND is_opening = 0 AND claimed_by_execution_id IS NULL
        AND status = 'received') AS active
      FROM messages WHERE sender = 'user' AND processed_by_execution_id = ? ORDER BY sequence`)
      .all(job.executionId) as (ClaimedMessage & { active: number })[];
    if ((!rows.length && !storyIntent) ||
        rows.some(m => !m.active || m.windowId !== job.windowId || m.sequence >= job.sequence)) return null;
    return { userLines: rows.map(({ active: _active, ...line }) => line), reply };
  }
}
