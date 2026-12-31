import type Database from "better-sqlite3";
import {
  changedSceneFields, projectSceneForPrompt, sceneFields, settlesConflict, volatileSceneKeys, type FieldTrust,
  type PendingSceneField, type PendingSceneOverlay, type SceneFieldAnchor, type SceneFieldSignal,
} from "../../domain/scene-field-overlay.js";
import { sceneChangeFlagsSchema, windowSceneStateSchema, type WindowSceneState } from "../../domain/scene-ledger.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/desktop-model-message.js";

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
    const mapped = keys && [...keys,
      ...(keys.some(k => k.startsWith("relationship:")) ? ["relationship"] : []),
      ...(keys.includes("subtext:role") ? ["mood:role"] : [])];
    const rows = this.db.prepare(`SELECT field_key AS key, revision, manual_revision AS manualRevision,
      source_sequence AS sourceSequence, source_message_id AS sourceMessageId, status FROM scene_field_versions
      WHERE window_id=? AND role_id=?${keys ? " AND field_key IN (SELECT value FROM json_each(?))" : ""}`)
      .all(windowId, this.roleId, ...(keys ? [JSON.stringify(mapped)] : [])) as
      (Omit<SceneFieldAnchor, "sourceMessageId"> & { sourceMessageId: string | null })[];
    const legacy = rows.find(a => a.key === "relationship");
    if (legacy) for (const key of ["relationship:tone", "relationship:agreement"]) {
      if ((!keys || keys.includes(key)) && !rows.some(a => a.key === key)) rows.push({ ...legacy, key });
    }
    const mood = rows.find(a => a.key === "mood:role");
    if (mood && !rows.some(a => a.key === "subtext:role")) rows.push({ ...mood, key: "subtext:role" });
    return rows.filter(a => !keys || keys.includes(a.key)).map(({ sourceMessageId, ...anchor }) => sourceMessageId ? { ...anchor, sourceMessageId } : anchor);
  }

  pending(windowId: string, failedTail?: string | null): PendingSceneOverlay[] {
    const rows = this.db.prepare(`SELECT ${fields} FROM pending_scene_fields
      WHERE role_id=? AND window_id=? AND status='pending' AND message_id IN (
        SELECT message_id FROM scene_extraction_jobs WHERE role_id=? AND window_id=? AND status IN ('pending','running')
      ) ORDER BY sequence, field_key`).all(this.roleId, windowId, this.roleId, windowId) as FieldRow[];
    // 最近一轮提取失败时仍需提示其未核实范围。失败不重排队，既有冲突及失效项不能复活。
    if (failedTail) rows.push(...this.db.prepare(`SELECT ${fields} FROM pending_scene_fields
      WHERE role_id=? AND window_id=? AND message_id=? AND status='skipped'
        AND EXISTS (SELECT 1 FROM scene_extraction_jobs WHERE message_id=? AND status='failed')
        AND NOT EXISTS (SELECT 1 FROM message_scene_snapshots s WHERE s.message_id=pending_scene_fields.message_id
          AND json_type(s.change_flags_json, '$.fieldTrustV1') IS NOT NULL)`)
      .all(this.roleId, windowId, failedTail, failedTail) as FieldRow[]);
    const byMessage = new Map<string, Scope & { fields: PendingSceneField[] }>();
    for (const { key, baseRevision, baseManualRevision, operation, status: _status, ...scope } of rows) {
      let overlay = byMessage.get(scope.messageId);
      if (!overlay) byMessage.set(scope.messageId, overlay = { ...scope, fields: [] });
      overlay.fields.push({ key, baseRevision, baseManualRevision, operation });
    }
    return [...byMessage.values()];
  }

  /** 非执行消费者也必须按当前卡、阶段及预设筛掉过期待办。 */
  projectCurrent(windowId: string, record: { state: WindowSceneState; stageEntryId: string; lastMessageId: string | null },
    extra: readonly string[] = [], currentFrame = false) {
    const scope = this.db.prepare("SELECT r.definition_revision AS definitionRevision, COALESCE(p.version, 1) AS presetVersion " +
      "FROM roles r LEFT JOIN role_dialogue_presets p ON p.role_id=r.role_id WHERE r.role_id=?")
      .get(this.roleId) as { definitionRevision: number; presetVersion: number };
    return this.project(record.state, { ...scope, windowId, stageEntryId: record.stageEntryId, lastMessageId: record.lastMessageId },
      extra, currentFrame);
  }

  unverified(windowId: string): string[] {
    return this.db.prepare("SELECT field_key FROM scene_field_versions WHERE role_id=? AND window_id=? AND field_key<>'relationship' AND status IN ('uncertain','pending')")
      .pluck().all(this.roleId, windowId) as string[];
  }

  project(state: WindowSceneState, scope: Omit<Scope, "messageId" | "sequence"> & { lastMessageId: string | null },
    extra: readonly string[] = [], currentFrame = false) {
    const pending = this.pending(scope.windowId, scope.lastMessageId).filter(p => p.stageEntryId === scope.stageEntryId &&
      p.definitionRevision === scope.definitionRevision && p.presetVersion === scope.presetVersion);
    const keys = [...this.unverified(scope.windowId), ...pending.flatMap(p => p.fields.map(f => f.key))];
    const legacy = this.legacyUnverified(scope.windowId, scope.lastMessageId, state);
    return projectSceneForPrompt(state, this.anchors(scope.windowId, keys), pending, [...extra, ...legacy], currentFrame);
  }

  /** 同窗现场和短信共用短时计龄。短信不改现场快照，只在读取时核对有权看到的已发布原话。 */
  emotionalAges(windowId: string, state?: WindowSceneState) {
    const own = state?.present.find(p => p.kind === "role");
    const keys = [
      ...(own?.mood ? ["mood:role"] : []), ...(own?.subtext ? ["subtext:role"] : []),
      ...(state?.present.some(p => p.kind === "protagonist" && p.mood) ? ["mood:protagonist"] : []),
      ...(state?.relationshipAndTone.tone ? ["relationship:tone"] : []),
    ];
    const sources = this.anchors(windowId, keys).filter(a => a.status !== "locked" &&
      !(a.key === "relationship:tone" && a.manualRevision === a.revision));
    if (!sources.length) return { mood: 0, subtext: 0, protagonist: 0, tone: 0 };
    const after = Math.min(...sources.map(a => a.sourceSequence));
    const replies = this.db.prepare(`SELECT m.sequence, m.created_at AS sent,
        CASE WHEN m.channel='phone' THEN m.content END AS phone
      FROM messages m JOIN executions e ON e.execution_id=m.execution_id AND e.role_id=?
      WHERE m.window_id=? AND m.sequence>? AND m.sender='assistant' AND m.status='completed'
        AND e.trigger_type='user_message' AND m.is_opening=0 AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL}
      ORDER BY m.sequence DESC LIMIT 5`).all(this.roleId, windowId, after) as
      { sequence: number; sent: string; phone: string | null }[];
    const release = replies.find(r => r.phone && settlesConflict([r.phone], "phone"));
    const age = (key: string) => {
      const source = sources.find(a => a.key === key);
      if (!source) return 0;
      // 手改只锚在上一条现场回复；夹在现场和手改之间的旧短信不能反过来覆盖手改。
      const edited = source.manualRevision === source.revision && replies.some(r => r.phone)
        ? this.db.prepare("SELECT updated_at FROM scene_field_versions WHERE role_id=? AND window_id=? AND field_key=?")
          .pluck().get(this.roleId, windowId, key) as string | undefined : undefined;
      const subsequent = replies.filter(r => r.sequence > source.sourceSequence && (!edited || !r.phone || r.sent >= edited));
      if (release && key.endsWith(":role") && subsequent.includes(release)) return Infinity;
      return subsequent.length;
    };
    return { mood: age("mood:role"), subtext: age("subtext:role"),
      protagonist: age("mood:protagonist"), tone: age("relationship:tone") };
  }

  /** 老快照只有损坏标志。代入保守基线时，仍以该轮以后实际发生的手改为准。 */
  legacyUnverified(windowId: string, messageId: string | null, state: WindowSceneState) {
    if (!messageId) return [];
    const sequence = this.db.prepare("SELECT sequence FROM message_scene_snapshots WHERE role_id=? AND window_id=? AND message_id=? " +
      "AND CASE WHEN json_valid(change_flags_json) THEN json_extract(change_flags_json,'$.invalidScenePatch')=1 " +
      "AND json_type(change_flags_json,'$.fieldTrustV1') IS NULL ELSE 1 END")
      .pluck().get(this.roleId, windowId, messageId) as number | undefined;
    if (sequence === undefined) return [];
    const keys = new Set(volatileSceneKeys(state));
    for (const anchor of this.anchors(windowId, [...keys])) {
      if (anchor.sourceSequence >= sequence && !anchor.sourceMessageId && anchor.manualRevision === anchor.revision) {
        keys.delete(anchor.key);
      }
    }
    return [...keys];
  }

  snapshotTrust(windowId: string, sequence: number): FieldTrust[] {
    const keys = this.unverified(windowId);
    const anchors = this.anchors(windowId, keys);
    const result: FieldTrust[] = anchors.map(({ key, sourceSequence, status }) =>
      ({ key, sourceSequence, status, reason: "SCENE_UNVERIFIED" }));
    for (const key of this.db.prepare("SELECT field_key FROM scene_field_versions WHERE role_id=? AND window_id=? AND source_sequence=? " +
        "AND status='confirmed' AND source_message_id IS NOT NULL").pluck().all(this.roleId, windowId, sequence) as string[]) {
      result.push({ key, sourceSequence: sequence, status: "confirmed", reason: "SCENE_CONFIRMED" });
    }
    return result;
  }

  /** 迟到的结算只更新该来源及其仍沿用旧值的后继快照，不移动正文锚点。 */
  rewriteTrust(source: FieldSource, changes: readonly FieldTrust[]) {
    if (!changes.length) return;
    const rows = this.db.prepare("SELECT message_id,change_flags_json FROM message_scene_snapshots " +
      "WHERE role_id=? AND window_id=? AND sequence>=? AND json_valid(change_flags_json) " +
      "AND EXISTS (SELECT 1 FROM messages m WHERE m.message_id=message_scene_snapshots.message_id " +
      "AND m.deleted_at IS NULL AND m.channel='scene' AND m.sender='assistant')").all(
      this.roleId, source.windowId, source.sequence) as { message_id: string; change_flags_json: string }[];
    const update = this.db.prepare("UPDATE message_scene_snapshots SET change_flags_json=json_set(change_flags_json,'$.fieldTrustV1',json(?)) " +
      "WHERE role_id=? AND window_id=? AND message_id=?");
    for (const row of rows) {
      const flags = sceneChangeFlagsSchema.safeParse(JSON.parse(row.change_flags_json)).data;
      if (!flags) continue;
      const entries = new Map(flags.fieldTrustV1?.map(item => [item.key, item]));
      for (const change of changes) {
        const old = entries.get(change.key);
        if (!old || old.sourceSequence <= change.sourceSequence) entries.set(change.key, change);
      }
      update.run(JSON.stringify([...entries.values()]), this.roleId, source.windowId, row.message_id);
    }
  }

  failPending(messageId: string, now: string, only?: ReadonlySet<string>) {
    const rows = this.rows(messageId).filter(row => row.status === "pending" && (!only || only.has(row.key)));
    const first = rows[0];
    if (!first) return;
    const { sequence, windowId } = first;
    const version = this.db.prepare("SELECT version FROM window_scene_states WHERE role_id=? AND window_id=?")
      .pluck().get(this.roleId, windowId) as number | undefined;
    if (!version) return;
    const anchors = new Map(this.anchors(windowId, rows.map(r => r.key)).map(a => [a.key, a]));
    const keys = rows.filter(row => {
      const a = anchors.get(row.key);
      return !row.key.endsWith("Candidate") && row.key !== "attire" && row.key !== "userLocked" &&
        (!a || (a.manualRevision === row.baseManualRevision && a.sourceSequence < sequence && a.status !== "locked"));
    }).map(row => row.key);
    const source = { windowId, sequence, messageId, version, now };
    this.record(source, keys, false, "uncertain");
    this.rewriteTrust(source, keys.map(key => ({ key, sourceSequence: sequence, status: "uncertain", reason: "EXTRACTION_FAILED" })));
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

  record(source: FieldSource, keys: Iterable<string>, manual = false, status: "uncertain" | "confirmed" = "confirmed") {
    const save = this.db.prepare(`INSERT INTO scene_field_versions
      (window_id,field_key,role_id,revision,manual_revision,source_sequence,source_message_id,status,updated_at)
      VALUES (@windowId,@key,@roleId,@version,@manual,@sequence,@messageId,@status,@now)
      ON CONFLICT(window_id,field_key) DO UPDATE SET revision=excluded.revision,
        manual_revision=max(manual_revision,excluded.manual_revision), source_sequence=excluded.source_sequence,
        source_message_id=excluded.source_message_id, status=excluded.status, updated_at=excluded.updated_at`);
    const changed = new Set(keys);
    // 历史快照以及旧角色包里，关系仍以单键保存。恢复时沿用同一来源，之后分别演进。
    if (changed.delete("relationship")) {
      changed.add("relationship:tone");
      changed.add("relationship:agreement");
    }
    for (const key of changed) {
      // 仅 userLocked 保持永久 locked；attire 已开放给延迟提取安全更新（仍受 baseOutfitId 保护与 manualRevision/sourceSequence 冲突校验）。
      save.run({ ...source, roleId: this.roleId, key, manual: manual ? source.version : 0,
        status: key === "userLocked" ? "locked" : status });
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
    reset: boolean, protectPlace: boolean, outfit: boolean, accepted: readonly string[] = [], uncertain = new Set<string>()) {
    const changed = new Set(changedSceneFields(before, after));
    for (const key of accepted) changed.add(key);
    if (protectPlace) changed.add("place");
    if (outfit) changed.add("attire");
    const moved = !!before.timeAndScene.location && before.timeAndScene.location !== after.timeAndScene.location;
    if (reset || moved) {
      for (const key of ["mood:role", "subtext:role", "holding:role", "relationship:tone",
        "holding:protagonist", "mood:protagonist", ...volatileSceneKeys(before), ...volatileSceneKeys(after)]) {
        if (reset || /^(?:mood|subtext|holding|relationship):/u.test(key)) changed.add(key);
      }
      // 即使旧值已经为空，也必须阻止迟到的旧时段、动作和站位复活。
      for (const key of ["time", "spatial", "position:role", "position:protagonist", "action:role", "action:protagonist"]) {
        changed.add(key);
      }
      this.db.prepare(`UPDATE pending_scene_fields SET status='invalidated',updated_at=?
        WHERE role_id=? AND window_id=? AND sequence<? AND status='pending'
        AND (field_key IN ('time','spatial','relationship:tone') OR field_key LIKE 'position:%' OR field_key LIKE 'action:%'
          OR field_key LIKE 'holding:%' OR field_key LIKE 'subtext:%' OR field_key LIKE 'mood:%')`)
        .run(source.now, this.roleId, source.windowId, source.sequence);
    }
    for (const key of changed) uncertain.delete(key);
    this.record(source, changed);
    this.record(source, uncertain, false, "uncertain");
  }

  readTrust(windowId: string, messageId: string | null, state: WindowSceneState, sequence: number): FieldTrust[] {
    if (!messageId) return [];
    const raw = this.db.prepare("SELECT change_flags_json FROM message_scene_snapshots WHERE role_id=? AND window_id=? AND message_id=?")
      .pluck().get(this.roleId, windowId, messageId) as string | undefined;
    if (!raw) return [];
    try {
      const flags = JSON.parse(raw);
      const trust = sceneChangeFlagsSchema.safeParse(flags).data?.fieldTrustV1;
      if (trust) return trust.filter(t => t.sourceSequence <= sequence);
      if (!flags.invalidScenePatch && !flags.fieldTrustV1) return [];
    } catch { /* 旧版损坏快照只能保守恢复。 */ }
    return volatileSceneKeys(state).map(key => ({ key, sourceSequence: sequence, status: "uncertain", reason: "SCENE_UNVERIFIED" }));
  }

  rollback(source: FieldSource, before: WindowSceneState, after: WindowSceneState) {
    const reverted = this.db.prepare(`SELECT field_key FROM scene_field_versions
      WHERE window_id=? AND role_id=? AND source_sequence>?`).pluck()
      .all(source.windowId, this.roleId, source.sequence) as string[];
    const restored = this.readTrust(source.windowId, source.messageId, after, source.sequence);
    const keys = new Set([...reverted, ...changedSceneFields(before, after), ...this.unverified(source.windowId)]);
    for (const item of restored) {
      if (item.status === "locked" || item.key === "userLocked") continue;
      keys.delete(item.key);
      const origin = item.sourceSequence === source.sequence ? source.messageId :
        this.db.prepare("SELECT message_id FROM messages WHERE window_id=? AND sequence=? AND deleted_at IS NULL")
          .pluck().get(source.windowId, item.sourceSequence) as string | undefined;
      this.record({ ...source, sequence: item.sourceSequence, messageId: origin ?? null }, [item.key], false,
        item.status === "confirmed" ? "confirmed" : "uncertain");
    }
    this.record(source, keys);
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
    if (!parsed.success) continue;
    const store = new SceneFieldStore(db, roleId);
    store.record(source, sceneFields(parsed.data).keys());
    for (const item of store.readTrust(source.windowId, source.messageId, parsed.data, source.sequence)) {
      if (item.status === "pending" || item.status === "uncertain") store.record(source, [item.key], false, "uncertain");
    }
  }
}
