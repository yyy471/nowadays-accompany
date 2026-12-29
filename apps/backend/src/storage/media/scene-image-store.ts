import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { sceneCastSchema } from "../../domain/scene-image.js";
import type {
  SceneImageAssetRecord,
  SceneImageConfigSnapshot,
  SceneImageLayerMode,
  SceneImagePlanRecord,
  SceneImageResultRecord,
  SceneImageStatus,
  SceneImageTaskRecord,
  SceneImageTrigger,
} from "../../domain/scene-image.js";
import { appendStreamEvent } from "../conversation/stream-event.js";

interface TaskRow {
  task_id: string;
  role_id: string;
  window_id: string;
  message_id: string;
  execution_id: string;
  trigger_source: SceneImageTrigger;
  layer_mode: SceneImageLayerMode;
  start_segment_id: string;
  end_segment_id: string;
  status: SceneImageStatus;
  idempotency_key: string | null;
  attempt_no: number;
  plan_json: string | null;
  snapshot_negative_prompt: string | null;
  role_negative_prompt: string | null;
  error_code: string | null;
  error_summary: string | null;
  created_at: string;
  updated_at: string;
  result_asset_id: string | null;
  result_media_type: string | null;
  result_width: number | null;
  result_height: number | null;
  result_byte_size: number | null;
  result_created_at: string | null;
}

interface AnchorRow {
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  status: string;
  content: string;
  sequence: number;
  execution_id: string | null;
}

interface AssetRow {
  asset_id: string;
  task_id: string;
  role_id: string;
  window_id: string;
  message_id: string;
  media_type: string;
  relative_path: string;
  width: number;
  height: number;
  byte_size: number;
  created_at: string;
}

export interface SceneImageAnchor {
  messageId: string;
  windowId: string;
  sender: "user" | "assistant";
  status: string;
  content: string;
  sequence: number;
  executionId: string | null;
}

/** 目标回复使用的服饰；描述用于提示词，参考图另行按需读取。 */
export interface SceneImageOutfitContext {
  outfitId: string;
  name: string;
  description: string | null;
}

/** 服饰参考图的受管引用，路径只在后端使用。 */
export interface SceneImageCharacterReference {
  assetId: string;
  relativePath: string;
  mediaType: string;
}

export interface NewSceneImageTaskInput {
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
  trigger: SceneImageTrigger;
  layerMode: SceneImageLayerMode;
  startSegmentId: string;
  endSegmentId: string;
  idempotencyKey: string | null;
  attempt?: number;
  /** 任务接收时固定的生图配置；没有真实配置时为空。 */
  config?: SceneImageConfigSnapshot | null;
  now: string;
}

export interface NewSceneImageAssetInput {
  assetId?: string;
  mediaType: string;
  relativePath: string;
  width: number;
  height: number;
  byteSize: number;
  createdAt: string;
}

/** 按消息撤销过场图时返回的清理计划；素材文件由服务层在事务后删除。 */
export interface SceneImageMessageCancellationPlan {
  /** 本次被置为终态墓碑的任务编号。 */
  canceledTaskIds: string[];
  /** 已从记录中删除、仍需清理磁盘文件的受管素材。 */
  assets: Array<{ assetId: string; relativePath: string }>;
}

const TASK_SELECT = `
  SELECT t.*, a.asset_id AS result_asset_id, a.media_type AS result_media_type,
         a.width AS result_width, a.height AS result_height,
         a.byte_size AS result_byte_size, a.created_at AS result_created_at,
         json_extract(CASE WHEN json_valid(t.config_json) THEN t.config_json END, '$.settings.negativePrompt') AS snapshot_negative_prompt,
         settings.negative_prompt AS role_negative_prompt
    FROM scene_image_tasks t
    LEFT JOIN scene_image_assets a ON a.task_id = t.task_id
    LEFT JOIN role_scene_image_settings settings ON settings.role_id = t.role_id`;

export class SceneImageStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  getAnchor(windowId: string, messageId: string): SceneImageAnchor | null {
    const row = this.db
      .prepare(
        `SELECT m.message_id, m.window_id, m.sender, m.status, m.content, m.sequence, m.execution_id
           FROM messages m JOIN windows w ON w.window_id = m.window_id
          WHERE m.message_id = ? AND m.window_id = ? AND w.role_id = ? AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}`,
      )
      .get(messageId, windowId, this.roleId) as AnchorRow | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      messageId: row.message_id,
      windowId: row.window_id,
      sender: row.sender,
      status: row.status,
      content: row.content,
      sequence: row.sequence,
      executionId: row.execution_id,
    };
  }

  /**
   * 目标轮实际保存的服饰。只认句段记录的 outfitId，不回退角色当前服饰，
   * 避免后来换装被回填进旧场景；没有记录时按未知服饰处理。
   */
  outfitForMessage(
    windowId: string,
    messageId: string,
    segmentId: string | null = null,
  ): SceneImageOutfitContext | null {
    const row = this.db
      .prepare(
        `SELECT o.outfit_id, o.name, o.description FROM message_segments s
           JOIN outfits o ON o.outfit_id = s.outfit_id
          WHERE s.message_id = ? AND s.window_id = ? AND s.outfit_id IS NOT NULL
            AND (? IS NULL OR s.segment_id = ?)
          ORDER BY s.ordinal DESC LIMIT 1`,
      )
      .get(messageId, windowId, segmentId, segmentId) as
      | { outfit_id: string; name: string; description: string | null }
      | undefined;
    return row === undefined
      ? null
      : {
          outfitId: row.outfit_id,
          name: row.name,
          description: row.description,
        };
  }

  /** 服饰的主参考图（home）；没有登记时返回 null，由调用方降级为无参考图。 */
  characterReferenceForOutfit(
    outfitId: string,
  ): SceneImageCharacterReference | null {
    const row = this.db
      .prepare(
        `SELECT asset_id, relative_path, media_type FROM outfit_assets
          WHERE outfit_id = ? AND role_id = ? AND usage = 'home'
          ORDER BY created_at ASC LIMIT 1`,
      )
      .get(outfitId, this.roleId) as
      | { asset_id: string; relative_path: string; media_type: string }
      | undefined;
    return row === undefined
      ? null
      : {
          assetId: row.asset_id,
          relativePath: row.relative_path,
          mediaType: row.media_type,
        };
  }

  /** 目标轮之前的若干条消息，按时间升序返回，用于规划时的上下文。 */
  listContextMessages(
    windowId: string,
    sequence: number,
    limit: number,
  ): Array<{ sender: "user" | "assistant"; content: string; sequence: number }> {
    if (limit <= 0) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT sender, content, sequence FROM messages m
          WHERE window_id = ? AND sequence < ? AND status <> 'generating' AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
          ORDER BY sequence DESC LIMIT ?`,
      )
      .all(windowId, sequence, limit) as Array<{
      sender: "user" | "assistant";
      content: string;
      sequence: number;
    }>;
    return rows.reverse();
  }

  /** 按故事发生顺序找最近的人物镜头；重画旧回复时不会读到之后的换装。 */
  previousCharacterScene(windowId: string, beforeSequence: number) {
    const row = this.db.prepare(
      `SELECT t.message_id, t.plan_json, m.sequence FROM scene_image_tasks t
       JOIN messages m ON m.message_id = t.message_id AND m.window_id = t.window_id
       WHERE t.role_id = ? AND t.window_id = ? AND m.sequence < ?
         AND ${LIVE_MESSAGE_SQL} AND t.status = 'succeeded' AND t.layer_mode = 'full_scene'
         AND json_array_length(t.plan_json, '$.cast') > 0
       ORDER BY m.sequence DESC, t.created_at DESC, t.rowid DESC LIMIT 1`,
    ).get(this.roleId, windowId, beforeSequence) as
      { message_id: string; plan_json: string; sequence: number } | undefined;
    if (!row) return null;
    const cast = parsePlan(row.plan_json)?.cast;
    return cast ? {
      cast,
      sequence: row.sequence,
      outfitId: this.outfitForMessage(windowId, row.message_id)?.outfitId ?? null,
    } : null;
  }

  /** 手动幂等请求在领取新服务调用前查询；真正写入仍由唯一索引兜底。 */
  findManualTask(windowId: string, messageId: string, idempotencyKey: string): SceneImageTaskRecord | null {
    const row = this.db.prepare(`${TASK_SELECT}
      WHERE t.role_id = ? AND t.window_id = ? AND t.message_id = ?
        AND t.trigger_source = 'manual' AND t.idempotency_key = ?`)
      .get(this.roleId, windowId, messageId, idempotencyKey) as TaskRow | undefined;
    return row === undefined ? null : mapTask(row);
  }

  createTask(input: NewSceneImageTaskInput): {
    task: SceneImageTaskRecord;
    duplicate: boolean;
  } {
    const taskId = randomUUID();
    try {
      return this.db.transaction(() => {
        const existing = this.findDuplicate(input, input.attempt ?? 1);
        if (existing !== null) {
          return { task: existing, duplicate: true };
        }
        const attempt =
          input.attempt ?? this.nextAttempt(input.messageId, input.trigger);
        this.db
          .prepare(
            `INSERT INTO scene_image_tasks
               (task_id, role_id, window_id, message_id, execution_id,
                trigger_source, layer_mode, start_segment_id, end_segment_id,
                status, idempotency_key, attempt_no, plan_json, config_json,
                error_code, error_summary, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, NULL, ?,
                     NULL, NULL, ?, ?)`,
          )
          .run(
            taskId,
            this.roleId,
            input.windowId,
            input.messageId,
            input.executionId,
            input.trigger,
            input.layerMode,
            input.startSegmentId,
            input.endSegmentId,
            input.idempotencyKey,
            attempt,
            input.config === undefined || input.config === null
              ? null
              : JSON.stringify(input.config),
            input.now,
            input.now,
          );
        const task = this.requireTask(input.windowId, taskId);
        this.emit(task, input.now);
        return { task, duplicate: false };
      })();
    } catch (error) {
      if (!isUniqueConstraint(error)) {
        throw error;
      }
      // 多进程并发时由唯一索引兜底：命中同一逻辑请求就复用已建任务。
      const existing = this.findDuplicate(input, input.attempt ?? 1);
      if (existing === null) {
        throw error;
      }
      return { task: existing, duplicate: true };
    }
  }

  /** 显式重试按同消息同来源递增，失败与重试可区分。 */
  private nextAttempt(messageId: string, trigger: SceneImageTrigger): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next FROM scene_image_tasks
          WHERE message_id = ? AND trigger_source = ?`,
      )
      .get(messageId, trigger) as { next: number };
    return row.next;
  }

  getTask(windowId: string, taskId: string): SceneImageTaskRecord | null {
    const row = this.db
      .prepare(
        `${TASK_SELECT}
          WHERE t.task_id = ? AND t.window_id = ? AND t.role_id = ?`,
      )
      .get(taskId, windowId, this.roleId) as TaskRow | undefined;
    return row === undefined ? null : mapTask(row);
  }

  /** 任务接收时固定的生成配置；旧任务没有快照时返回 null。 */
  getTaskConfig(taskId: string): SceneImageConfigSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT config_json FROM scene_image_tasks
          WHERE task_id = ? AND role_id = ?`,
      )
      .get(taskId, this.roleId) as { config_json: string | null } | undefined;
    if (row === undefined || row.config_json === null) {
      return null;
    }
    try {
      const parsed = JSON.parse(row.config_json) as SceneImageConfigSnapshot;
      return parsed.version === 1 ? parsed : null;
    } catch {
      return null;
    }
  }

  getAsset(assetId: string): SceneImageAssetRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM scene_image_assets WHERE asset_id = ? AND role_id = ?",
      )
      .get(assetId, this.roleId) as AssetRow | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      assetId: row.asset_id,
      taskId: row.task_id,
      roleId: row.role_id,
      windowId: row.window_id,
      messageId: row.message_id,
      mediaType: row.media_type,
      relativePath: row.relative_path,
      width: row.width,
      height: row.height,
      byteSize: row.byte_size,
      createdAt: row.created_at,
    };
  }

  listForMessages(
    windowId: string,
    messageIds: readonly string[],
  ): SceneImageTaskRecord[] {
    if (messageIds.length === 0) {
      return [];
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `${TASK_SELECT}
          WHERE t.window_id = ? AND t.role_id = ?
            AND t.message_id IN (${placeholders})
          ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(windowId, this.roleId, ...messageIds) as TaskRow[];
    return rows.map(mapTask);
  }

  listUnfinished(): SceneImageTaskRecord[] {
    const rows = this.db
      .prepare(
        `${TASK_SELECT}
          WHERE t.role_id = ?
            AND t.status IN ('queued', 'planning', 'generating')
          ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(this.roleId) as TaskRow[];
    return rows.map(mapTask);
  }

  nextAutomatic(windowId: string): SceneImageTaskRecord | null {
    const row = this.db.prepare(`${TASK_SELECT} WHERE t.role_id=? AND t.window_id=? AND t.trigger_source='auto'
      AND t.status='queued' ORDER BY t.created_at,t.rowid LIMIT 1`).get(this.roleId,windowId) as TaskRow | undefined;
    return row ? mapTask(row) : null;
  }

  /** 只比较同窗口里仍然有效的自动轮次。手动画面、未发出的草稿、撤回的回复都不能挤掉当前任务。 */
  hasNewerAutomatic(windowId: string, messageId: string): boolean {
    const hit = this.db.prepare(`SELECT 1 FROM scene_image_tasks t
      JOIN messages m ON m.message_id=t.message_id AND m.window_id=t.window_id
      JOIN messages original ON original.message_id=? AND original.window_id=t.window_id
      WHERE t.role_id=? AND t.window_id=? AND t.trigger_source='auto'
        AND m.sequence>original.sequence AND ${LIVE_MESSAGE_SQL} LIMIT 1`)
      .get(messageId, this.roleId, windowId);
    return !!hit;
  }

  previousAutomaticGeneration(windowId: string): string | null {
    const row = this.db.prepare(`SELECT max(updated_at) AS last FROM scene_image_tasks
      WHERE role_id=? AND window_id=? AND trigger_source='auto' AND plan_json IS NOT NULL
        AND status IN ('generating','succeeded','failed')`).get(this.roleId,windowId) as {last: string | null};
    return row.last;
  }

  markPlanning(taskId: string, now: string): SceneImageTaskRecord | null {
    return this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE scene_image_tasks
              SET status = 'planning', updated_at = ?
            WHERE task_id = ? AND role_id = ? AND status = 'queued'`,
        )
        .run(now, taskId, this.roleId);
      if (result.changes === 0) {
        return null;
      }
      const task = this.requireTaskByTaskId(taskId);
      this.emit(task, now);
      return task;
    })();
  }

  markGenerating(
    taskId: string,
    plan: SceneImagePlanRecord,
    now: string,
  ): SceneImageTaskRecord | null {
    return this.db.transaction(() => {
      const allowedStatus = plan.rawPrompt
        ? "('queued', 'planning')"
        : "('planning')";
      const result = this.db
        .prepare(
          `UPDATE scene_image_tasks
              SET status = 'generating', plan_json = ?, layer_mode = ?, start_segment_id = ?,
                  end_segment_id = ?, updated_at = ?
            WHERE task_id = ? AND role_id = ? AND status IN ${allowedStatus}`,
        )
        .run(
          JSON.stringify(plan),
          plan.layerMode,
          plan.startSegmentId,
          plan.endSegmentId,
          now,
          taskId,
          this.roleId,
        );
      if (result.changes === 0) {
        return null;
      }
      const task = this.requireTaskByTaskId(taskId);
      this.emit(task, now);
      return task;
    })();
  }

  completeTask(
    taskId: string,
    asset: NewSceneImageAssetInput,
    now: string,
  ): SceneImageTaskRecord {
    return this.db.transaction(() => {
      const task = this.requireTaskByTaskId(taskId);
      if (task.status !== "generating") {
        throw new Error(`SCENE_IMAGE_TASK_STATE_INVALID:${task.status}`);
      }
      this.db
        .prepare(
          `INSERT INTO scene_image_assets
             (asset_id, task_id, role_id, window_id, message_id, media_type,
              relative_path, width, height, byte_size, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          asset.assetId ?? randomUUID(),
          taskId,
          this.roleId,
          task.windowId,
          task.messageId,
          asset.mediaType,
          asset.relativePath,
          asset.width,
          asset.height,
          asset.byteSize,
          asset.createdAt,
        );
      this.db
        .prepare(
          `UPDATE scene_image_tasks
              SET status = 'succeeded', error_code = NULL, error_summary = NULL,
                  updated_at = ?
            WHERE task_id = ? AND role_id = ?`,
        )
        .run(now, taskId, this.roleId);
      const saved = this.requireTaskByTaskId(taskId);
      this.emit(saved, now);
      return saved;
    })();
  }

  failTask(
    taskId: string,
    errorCode: string,
    errorSummary: string,
    now: string,
    status: "failed" | "skipped" = "failed",
  ): SceneImageTaskRecord | null {
    return this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE scene_image_tasks
              SET status = ?, error_code = ?, error_summary = ?,
                  updated_at = ?
            WHERE task_id = ? AND role_id = ?
              AND status IN ('queued', 'planning', 'generating')`,
        )
        .run(status, errorCode, errorSummary, now, taskId, this.roleId);
      if (result.changes === 0) {
        return null;
      }
      const task = this.requireTaskByTaskId(taskId);
      this.emit(task, now);
      return task;
    })();
  }

  /**
   * DL-204：按消息撤销过场图，供轮次删改/重生成前统一清理。
   *
   * - 只处理本角色、本窗口、本消息的任务，不触碰其他消息或角色；
   * - 在途与已成功的任务都转为 `skipped` 终态墓碑，写入窗口流事件，
   *   保留任务行以维持外键与 SSE 游标，且 `previousCharacterScene` 不再
   *   把已撤回轮次当作后续画面上下文；
   * - 删除该消息全部受管素材记录，并把相对路径交给服务层删除文件；
   * - 清空幂等键，避免消息恢复后旧座位挡住新的手动请求。
   *
   * 调用后任何晚到的 `completeTask` 都会因状态不再是 `generating` 而被拒绝。
   */
  cancelForMessage(
    windowId: string,
    messageId: string,
    now: string,
    errorCode: string,
    errorSummary: string,
  ): SceneImageMessageCancellationPlan {
    return this.db.transaction(() => {
      const tasks = this.db
        .prepare(
          `${TASK_SELECT}
            WHERE t.role_id = ? AND t.window_id = ? AND t.message_id = ?`,
        )
        .all(this.roleId, windowId, messageId) as TaskRow[];
      const assets = this.db
        .prepare(
          `SELECT a.asset_id AS assetId, a.relative_path AS relativePath
             FROM scene_image_assets a
             JOIN scene_image_tasks t ON t.task_id = a.task_id
            WHERE t.role_id = ? AND t.window_id = ? AND t.message_id = ?`,
        )
        .all(this.roleId, windowId, messageId) as Array<{
        assetId: string;
        relativePath: string;
      }>;
      if (assets.length > 0) {
        const placeholders = assets.map(() => "?").join(", ");
        this.db
          .prepare(
            `DELETE FROM scene_image_assets WHERE asset_id IN (${placeholders})`,
          )
          .run(...assets.map((asset) => asset.assetId));
      }
      const canceledTaskIds: string[] = [];
      for (const task of tasks) {
        if (
          task.status !== "queued" &&
          task.status !== "planning" &&
          task.status !== "generating" &&
          task.status !== "succeeded"
        ) {
          continue;
        }
        const updated = this.db
          .prepare(
            `UPDATE scene_image_tasks
                SET status = 'skipped', idempotency_key = NULL,
                    error_code = ?, error_summary = ?, updated_at = ?
              WHERE task_id = ? AND role_id = ?
                AND status IN ('queued', 'planning', 'generating', 'succeeded')`,
          )
          .run(errorCode, errorSummary, now, task.task_id, this.roleId);
        if (updated.changes === 0) {
          continue;
        }
        canceledTaskIds.push(task.task_id);
        this.emit(this.requireTaskByTaskId(task.task_id), now);
      }
      return { canceledTaskIds, assets };
    })();
  }

  /** 任务状态更新写入窗口流事件，重连按游标补齐。 */
  private emit(task: SceneImageTaskRecord, now: string): void {
    appendStreamEvent(this.db, this.roleId, {
      windowId: task.windowId,
      executionId: task.executionId,
      type: "scene_image_task",
      payload: {
        taskId: task.taskId,
        messageId: task.messageId,
        trigger: task.trigger,
        layerMode: task.layerMode,
        status: task.status,
        startSegmentId: task.startSegmentId,
        endSegmentId: task.endSegmentId,
        attempt: task.attempt,
        plan: task.plan,
        result: task.result,
        errorCode: task.errorCode,
        errorSummary: task.errorSummary,
      },
      now,
    });
  }

  private findDuplicate(
    input: NewSceneImageTaskInput,
    attempt: number,
  ): SceneImageTaskRecord | null {
    const row =
      input.trigger === "manual"
        ? (this.db
            .prepare(
              `${TASK_SELECT}
                WHERE t.role_id = ? AND t.window_id = ? AND t.message_id = ?
                  AND t.trigger_source = 'manual' AND t.idempotency_key = ?`,
            )
            .get(
              this.roleId,
              input.windowId,
              input.messageId,
              input.idempotencyKey,
            ) as TaskRow | undefined)
        : (this.db
            .prepare(
              `${TASK_SELECT}
                WHERE t.role_id = ? AND t.message_id = ?
                  AND t.trigger_source = 'auto' AND t.attempt_no = ?`,
            )
            .get(this.roleId, input.messageId, attempt) as TaskRow | undefined);
    return row === undefined ? null : mapTask(row);
  }

  private requireTask(windowId: string, taskId: string): SceneImageTaskRecord {
    const task = this.getTask(windowId, taskId);
    if (task === null) {
      throw new Error(`SCENE_IMAGE_TASK_MISSING:${taskId}`);
    }
    return task;
  }

  private requireTaskByTaskId(taskId: string): SceneImageTaskRecord {
    const row = this.db
      .prepare(`${TASK_SELECT} WHERE t.task_id = ? AND t.role_id = ?`)
      .get(taskId, this.roleId) as TaskRow | undefined;
    if (row === undefined) {
      throw new Error(`SCENE_IMAGE_TASK_MISSING:${taskId}`);
    }
    return mapTask(row);
  }
}

function mapTask(row: TaskRow): SceneImageTaskRecord {
  const plan = parsePlan(row.plan_json);
  if (plan && typeof row.snapshot_negative_prompt === "string") {
    plan.negativePrompt = row.snapshot_negative_prompt;
    plan.negativePromptSource = "snapshot";
  } else if (plan && typeof row.role_negative_prompt === "string") {
    plan.negativePrompt = row.role_negative_prompt;
    plan.negativePromptSource = "role";
  }
  return {
    taskId: row.task_id,
    roleId: row.role_id,
    windowId: row.window_id,
    messageId: row.message_id,
    executionId: row.execution_id,
    trigger: row.trigger_source,
    layerMode: row.layer_mode,
    startSegmentId: row.start_segment_id,
    endSegmentId: row.end_segment_id,
    status: row.status,
    attempt: row.attempt_no,
    plan,
    errorCode: row.error_code,
    errorSummary: row.error_summary,
    result: mapResult(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapResult(row: TaskRow): SceneImageResultRecord | null {
  if (
    row.result_asset_id === null ||
    row.result_media_type === null ||
    row.result_width === null ||
    row.result_height === null ||
    row.result_byte_size === null ||
    row.result_created_at === null
  ) {
    return null;
  }
  return {
    assetId: row.result_asset_id,
    mediaType: row.result_media_type,
    width: row.result_width,
    height: row.result_height,
    byteSize: row.result_byte_size,
    createdAt: row.result_created_at,
  };
}

function parsePlan(raw: string | null): SceneImagePlanRecord | null {
  if (raw === null) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof value.description === "string" &&
      (value.layerMode === "background" || value.layerMode === "full_scene") &&
      typeof value.startSegmentId === "string" &&
      typeof value.endSegmentId === "string"
    ) {
      const cast = sceneCastSchema.safeParse(value.cast);
      return {
        description: value.description,
        ...(typeof value.finalPrompt === "string"
          ? { finalPrompt: value.finalPrompt }
          : {}),
        ...(value.rawPrompt === true ? { rawPrompt: true } : {}),
        ...(cast.success ? { cast: cast.data } : {}),
        layerMode: value.layerMode,
        startSegmentId: value.startSegmentId,
        endSegmentId: value.endSegmentId,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function isUniqueConstraint(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return message.includes("UNIQUE constraint failed");
}
