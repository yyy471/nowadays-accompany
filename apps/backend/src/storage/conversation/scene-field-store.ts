import type Database from "better-sqlite3";
import {
  changedSceneFields, projectSceneForPrompt, sceneFields,
  type PendingSceneField, type PendingSceneOverlay, type SceneFieldAnchor, type SceneFieldSignal,
} from "../../domain/scene-field-overlay.js";
import { windowSceneStateSchema, type WindowSceneState } from "../../domain/scene-ledger.js";

type Scope = Omit<PendingSceneOverlay, "fields">;
type PendingStatus = "pending" | "applied" | "skipped" | "conflict" | "invalidated";
type FieldRow = PendingSceneField & Scope & { status: PendingStatus };
export type FieldSource = { windowId: string; version: number; messageId: string | null; sequence: number; now: string };
const fields = `message_id AS messageId, window_id AS windowId, sequence, stage_entry_id AS stageEntryId,
  definition_revision AS definitionRevision, preset_version AS presetVersion, field_key AS key,
  base_revision AS baseRevision, base_manual_revision AS baseManualRevision, operation, status`;

/** 与消息、快照、V60 队列共用角色库连接和调用者的写事务。字段修订号取发生变化时的窗口版本。 */
export class SceneFieldStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  anchors(windowId: string, keys?: readonly string[]): SceneFieldAnchor[] {
    // 常规取材只读涉及的键。历史上已删除的便签、目标也有防止迟到复活的版本，不逐轮全读。
    if (keys?.length === 0) return [];
    const rows = this.db.prepare(`SELECT field_key AS key, revision, manual_revision AS manualRevision,
      source_sequence AS sourceSequence, source_message_id AS sourceMessageId, status FROM scene_field_versions
      WHERE window_id=? AND role_id=?${keys ? " AND field_key IN (SELECT value FROM json_each(?))" : ""}`)
      .all(windowId, this.roleId, ...(keys ? [JSON.stringify(keys)] : [])) as
      (Omit<SceneFieldAnchor, "sourceMessageId"> & { sourceMessageId: string | null })[];
    return rows.map(({ sourceMessageId, ...anchor }) => sourceMessageId ? { ...anchor, sourceMessageId } : anchor);
  }

  pending(windowId: string, failedTail?: string | null): PendingSceneOverlay[] {
    const rows = this.db.prepare(`SELECT ${fields} FROM pending_scene_fields
      WHERE role_id=? AND window_id=? AND status='pending' AND message_id IN (
        SELECT message_id FROM scene_extraction_jobs WHERE role_id=? AND window_id=? AND status IN ('pending','running')
      ) ORDER BY sequence, field_key`).all(this.roleId, windowId, this.roleId, windowId) as FieldRow[];
    // 最近一轮提取失败时仍需提示其未核实范围。失败不重排队，既有冲突及失效项不能复活。
    if (failedTail) rows.push(...this.db.prepare(`SELECT ${fields} FROM pending_scene_fields
      WHERE role_id=? AND window_id=? AND message_id=? AND status='skipped'
        AND EXISTS (SELECT 1 FROM scene_extraction_jobs WHERE message_id=? AND status='failed')`)
      .all(this.roleId, windowId, failedTail, failedTail) as FieldRow[]);
    const byMessage = new Map<string, Scope & { fields: PendingSceneField[] }>();
    for (const { key, baseRevision, baseManualRevision, operation, status: _status, ...scope } of rows) {
      let overlay = byMessage.get(scope.messageId);
      if (!overlay) byMessage.set(scope.messageId, overlay = { ...scope, fields: [] });
      overlay.fields.push({ key, baseRevision, baseManualRevision, operation });
    }
    return [...byMessage.values()];
  }

  project(state: WindowSceneState, scope: Omit<Scope, "messageId" | "sequence"> & { lastMessageId: string | null }) {
    const pending = this.pending(scope.windowId, scope.lastMessageId).filter(p => p.stageEntryId === scope.stageEntryId &&
      p.definitionRevision === scope.definitionRevision && p.presetVersion === scope.presetVersion);
    const keys = pending.flatMap(p => p.fields.map(f => f.key));
    return projectSceneForPrompt(state, this.anchors(scope.windowId, keys), pending);
  }

  rows(messageId: string): FieldRow[] {
    return this.db.prepare(`SELECT ${fields} FROM pending_scene_fields WHERE role_id=? AND message_id=?`)
      .all(this.roleId, messageId) as FieldRow[];
  }

  dependencies(messageId: string) {
    return this.db.prepare(`SELECT d.field_key AS key, d.depends_on_key AS dependency FROM scene_field_dependencies d
      JOIN pending_scene_fields p USING(message_id,field_key) WHERE p.role_id=? AND d.message_id=?`)
      .all(this.roleId, messageId) as { key: string; dependency: string }[];
  }

  register(scope: Scope & { version: number }, signals: readonly SceneFieldSignal[], now: string) {
    if (!signals.length) return;
    const insert = this.db.prepare(`INSERT INTO pending_scene_fields
      (message_id,field_key,role_id,window_id,sequence,stage_entry_id,definition_revision,preset_version,
       base_revision,base_manual_revision,operation,created_at,updated_at)
      SELECT @messageId,@key,@roleId,@windowId,@sequence,@stageEntryId,@definitionRevision,@presetVersion,
        CASE WHEN a.revision<=j.version THEN a.revision WHEN a.manual_revision<=j.version THEN a.manual_revision ELSE 0 END,
        CASE WHEN a.manual_revision<=j.version THEN a.manual_revision ELSE 0 END,@operation,j.created_at,@now
      FROM scene_extraction_jobs j LEFT JOIN scene_field_versions a
        ON a.role_id=j.role_id AND a.window_id=j.window_id AND a.field_key=@key
      WHERE j.role_id=@roleId AND j.message_id=@messageId AND j.window_id=@windowId AND j.sequence=@sequence
        AND j.stage_entry_id=@stageEntryId AND j.definition_revision=@definitionRevision AND j.preset_version=@presetVersion
        AND j.version=@version AND j.status IN ('pending','running')
      ON CONFLICT(message_id,field_key) DO NOTHING`);
    const depend = this.db.prepare(`INSERT OR IGNORE INTO scene_field_dependencies
      (message_id,field_key,depends_on_key) VALUES (?,?,?)`);
    for (const { key, operation, dependsOn } of signals) {
      insert.run({ ...scope, key, operation, roleId: this.roleId, now });
      for (const dependency of dependsOn ?? []) {
        if (key !== dependency) depend.run(scope.messageId, key, dependency);
      }
    }
  }

  mark(messageId: string, status: Exclude<PendingStatus, "pending">, now: string, key?: string) {
    this.db.prepare(`UPDATE pending_scene_fields SET status=?, updated_at=?
      WHERE role_id=? AND message_id=? AND status='pending' AND (? IS NULL OR field_key=?)`)
      .run(status, now, this.roleId, messageId, key ?? null, key ?? null);
  }

  invalidate(now: string, windowId?: string, executionId?: string) {
    this.db.prepare(`UPDATE pending_scene_fields SET status='invalidated',updated_at=?
      WHERE role_id=? AND status='pending' AND (? IS NULL OR window_id=?)
        AND (? IS NULL OR message_id IN (SELECT message_id FROM scene_extraction_jobs WHERE execution_id=?))`)
      .run(now, this.roleId, windowId ?? null, windowId ?? null, executionId ?? null, executionId ?? null);
  }

  record(source: FieldSource, keys: Iterable<string>, manual = false) {
    const save = this.db.prepare(`INSERT INTO scene_field_versions
      (window_id,field_key,role_id,revision,manual_revision,source_sequence,source_message_id,status,updated_at)
      VALUES (@windowId,@key,@roleId,@version,@manual,@sequence,@messageId,@status,@now)
      ON CONFLICT(window_id,field_key) DO UPDATE SET revision=excluded.revision,
        manual_revision=max(manual_revision,excluded.manual_revision), source_sequence=excluded.source_sequence,
        source_message_id=excluded.source_message_id, status=excluded.status, updated_at=excluded.updated_at`);
    const changed = new Set(keys);
    for (const key of changed) {
      // 仅 userLocked 保持永久 locked；attire 已开放给延迟提取安全更新（仍受 baseOutfitId 保护与 manualRevision/sourceSequence 冲突校验）。
      save.run({ ...source, roleId: this.roleId, key, manual: manual ? source.version : 0,
        status: key === "userLocked" ? "locked" : "confirmed" });
    }
    if (!manual || !changed.size) return;
    // 用户锁定区决定整份证据的使用边界。普通更正只终结本字段和依赖它的待办。
    if (changed.has("userLocked")) return this.invalidate(source.now, source.windowId);
    for (const overlay of this.pending(source.windowId)) {
      const blocked = dependentFields(changed, this.dependencies(overlay.messageId));
      for (const field of overlay.fields) {
        if (blocked.has(field.key)) this.mark(overlay.messageId, "conflict", source.now, field.key);
      }
    }
  }

  advance(source: FieldSource, before: WindowSceneState, after: WindowSceneState,
    reset: boolean, protectPlace: boolean, outfit: boolean) {
    const changed = new Set(changedSceneFields(before, after));
    if (protectPlace) changed.add("place");
    if (outfit) changed.add("attire");
    if (reset) {
      // 即使旧值已经为空，也必须阻止迟到的旧时段、动作和站位复活。
      for (const key of ["time", "spatial", "position:role", "position:protagonist", "action:role", "action:protagonist"]) {
        changed.add(key);
      }
      this.db.prepare(`UPDATE pending_scene_fields SET status='invalidated',updated_at=?
        WHERE role_id=? AND window_id=? AND sequence<? AND status='pending'
        AND (field_key IN ('time','spatial') OR field_key LIKE 'position:%' OR field_key LIKE 'action:%')`)
        .run(source.now, this.roleId, source.windowId, source.sequence);
    }
    this.record(source, changed);
  }

  rollback(source: FieldSource, before: WindowSceneState, after: WindowSceneState) {
    const reverted = this.db.prepare(`SELECT field_key FROM scene_field_versions
      WHERE window_id=? AND role_id=? AND source_sequence>?`).pluck()
      .all(source.windowId, this.roleId, source.sequence) as string[];
    this.record(source, [...reverted, ...changedSceneFields(before, after)]);
    this.db.prepare(`UPDATE pending_scene_fields SET status='invalidated',updated_at=?
      WHERE role_id=? AND window_id=? AND sequence>? AND status='pending'`)
      .run(source.now, this.roleId, source.windowId, source.sequence);
  }
}

/** 依赖边表示同一个原子提交单元。依赖锚本身未被提取时也要检查，但不连带其他只读该锚的字段。 */
export function dependentFields(blocked: ReadonlySet<string>, edges: readonly { key: string; dependency: string }[],
  targets?: ReadonlySet<string>): Set<string> {
  const result = new Set(blocked);
  let changed = true;
  while (changed) {
    const size = result.size;
    for (const { key, dependency } of edges) {
      if (result.has(dependency)) result.add(key);
      if (result.has(key) && targets?.has(key) && targets.has(dependency)) result.add(dependency);
    }
    changed = result.size > size;
  }
  return result;
}

/** v1 角色包不携带任务。以合法窗口快照建立本机基线，不恢复任何模型调用。 */
export function rebuildSceneFieldVersions(db: Database.Database) {
  const rows = db.prepare(`SELECT w.role_id AS roleId,w.window_id AS windowId,w.version,w.state_json AS state,
    w.updated_at AS now,m.message_id AS messageId,coalesce(m.sequence,0) AS sequence
    FROM window_scene_states w JOIN windows x ON x.window_id=w.window_id AND x.role_id=w.role_id
    LEFT JOIN messages m ON m.message_id=w.last_message_id AND m.window_id=w.window_id AND m.deleted_at IS NULL
      AND m.channel='scene' AND m.sender='assistant' AND m.status IN ('completed','interrupted')
    WHERE w.last_message_id IS NULL OR m.message_id IS NOT NULL`).all() as (FieldSource & { roleId: string; state: string })[];
  for (const { roleId, state, ...source } of rows) {
    const parsed = windowSceneStateSchema.safeParse(JSON.parse(state));
    if (parsed.success) new SceneFieldStore(db, roleId).record(source, sceneFields(parsed.data).keys());
  }
}
