import { backfillAutonomyHistory } from "../../storage/core/business-v79-backfill.js";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { directAudience } from "../../domain/experience-visibility.js";
import { suppressionKey } from "../../domain/learned-preference.js";
import { interactionSources } from "../../storage/memory/interaction-evidence.js";
import { preferenceFingerprint } from "../../storage/memory/learned-preference-store.js";
import { backfillExperienceReferences } from "../../storage/memory/experience-reference-store.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { restoreAutonomyShareLinks } from "../../storage/conversation/autonomy-store.js";
import { rebuildSceneFieldVersions } from "../../storage/conversation/scene-field-store.js";

export type TransferCell = string | number | null;
export type TransferRow = Record<string, TransferCell>;
export type TransferTables = Record<TransferTable, TransferRow[]>;

// 包 v1 的业务投影固定列名。授权、目标配置快照与派生搜索索引由目标重建。
// V61 的输出代际、草稿、发布单元、窗口游标与客户端确认只属于本机，历史仍通过消息和句段迁移。
// V62 的 diary_write_journal（含已完成回执）仅供源机恢复，包内只携带对账后的日记及事件关联。
// V64 字段版本从合法窗口快照重建。V60 提取任务、待核对字段和跨字段依赖均留在源机。
// V65 跨房候选、来源关联和消费回执依赖本机房间权限，不进入 v1 投影。已生效阶段随窗口账本迁移。
// v1 白名单不带 V68 本机激活上下文 worldbook_activation_states 和可重建投影 story_progress_projections。
// V80 手机授权、通话选留、认知和回复记录不在导出白名单内。
// V79 仅保留历史回执。代际、委托证明、补发、牵挂与整理补偿均属于本机，不能凭旧 wake 重建授权。
// V69 reflection_opportunities 属于本机调度，proactive_share_candidates 是本机待核验队列及投递回执，均不跨机重放。
// V66/V67 两组可选扩展。v1 只能重建直聊原件，群房的权限快照和依赖它的投影留在源机。
export const THREAD_TABLES = ["character_threads","character_thread_sources","character_thread_transitions"] as const;
export const PREFERENCE_TABLES = ["learned_preferences","learned_preference_sources","preference_suppressions"] as const;
export const INTERACTION_TABLES: readonly string[] = [...THREAD_TABLES,...PREFERENCE_TABLES];
const PROJECTION = {
  roles: "role_id display_name definition_text definition_payload_json definition_revision state_json state_version created_at updated_at builtin_key bio_text first_activation_pending",
  windows: "window_id role_id kind source created_at updated_at dialogue_mode story_auto_continue scene_ledger_enabled dialogue_preset_json",
  messages: "message_id window_id sender content source_platform status sequence submission_id submission_hash created_at updated_at execution_id claimed_by_execution_id processed_by_execution_id deleted_at is_opening channel",
  // DL-232：对话附件与普通消息引用。只导出已提交附件，暂存草稿留在源机。
  message_attachments: "attachment_id role_id message_id window_id execution_id ordinal sender kind file_name media_type byte_size sha256 relative_path width height status created_at committed_at",
  message_references: "reference_id role_id source_message_id window_id ordinal target_kind target_message_id target_attachment_id locator_json excerpt created_at",
  tasks: "task_id role_id goal status end_reason created_at updated_at origin initiator_execution_id continuable wait_reason consecutive_failures consecutive_no_progress",
  executions: "execution_id role_id window_id trigger_type trigger_message_id status state_version_loaded state_version_committed created_at updated_at decision_round superseded_by_execution_id task_decision_json dialogue_mode story_intent_id dialogue_preset_version",
  execution_tasks: "execution_id task_id relation created_at",
  // 迁移验收条件与回执索引。复核原稿留在源机，旧评语作为历史事件保留，不能替目标机的新稿验收。
  task_plans: "task_id plan_json created_at",
  task_step_attempts: "task_id step_key attempt execution_id receipt_key kind digest created_at",
  engineering_jobs: "job_id role_id task_id window_id origin ext_id title started_at finished_at status summary model_resource_id model_name executor_id executor_version parent_job_id review_job_id purpose continuation_mode input_digest output_digest verification",
  engineering_wakes: "wake_id job_id execution_id",
  tool_calls: "tool_call_id task_id execution_id step_key tool_name args_json status created_at started_at finished_at effect dialogue_scope_id dialogue_occurrence dialogue_source_json",
  tool_call_mode_events: "event_id tool_call_id mode changed_at",
  tool_results: "tool_call_id status raw_response_json adapted_result_json diagnostic_code error_json saved_at previous_status previous_diagnostic_code previous_raw_response_json previous_adapted_result_json previous_error_json reconciled_at reconciled_by_call_id",
  memory_batches: "batch_id role_id status input_from_sequence input_to_sequence context_budget_chars output_reserve_chars attempt_count last_error_code started_at finished_at created_at",
  memory_triggers: "trigger_id role_id kind window_id task_id consumed_at batch_id created_at",
  // v1 固定白名单只携带原有证据与事件。V63 引用、参与者和反向索引在目标机按可核验原件重建。
  // v1 无群房见证快照与事实版本契约，故不迁移独立事实及其来源，也绝不迁移待重算队列。
  evidence_records: "evidence_id role_id source_kind source_id window_id task_id execution_id source_status occurred_at local_date role_sequence created_at",
  evidence_processing: "evidence_id status last_batch_id attempt_count next_retry_at deferred_after_sequence last_error_code updated_at",
  memory_evidence_segments: "evidence_id segment_index from_char to_char status batch_id updated_at",
  daily_summaries: "summary_id role_id experience_date topic summary version created_at updated_at",
  daily_summary_sources: "summary_source_id summary_id window_id from_sequence to_sequence occurred_from occurred_to",
  memory_events: "event_id role_id title summary subjective_experience occurred_at_start occurred_at_end experience_date lifecycle_status refined_summary_id version last_supplemented_round created_at updated_at",
  memory_event_tags: "event_id dimension value normalized_value",
  memory_event_sources: "event_id evidence_id linked_at",
  diaries: "diary_id role_id relative_path content content_hash occurred_at experience_date created_at updated_at",
  diary_events: "diary_id event_id linked_at",
  memory_revisions: "revision_id role_id target_type target_id revision_number base_revision change_source content_json evidence_ids_json created_at",
  retrieval_queries: "retrieval_id role_id execution_id mode query_json status error_code created_at",
  retrieval_results: "retrieval_id rank record_type record_id delivered",
  memory_recalls: "recall_id role_id execution_id record_type record_id recalled_at",
  execution_stream_events: "stream_event_id role_id window_id execution_id event_type payload_json created_at",
  model_calls: "model_call_id role_id execution_id batch_id purpose resource_id model_name protocol status error_code started_at finished_at usage_json raw_response_json task_id call_kind",
  web_reading_deliveries: "role_id url page_version start_offset end_offset original_text tool_call_id model_call_id window_id task_id execution_id accepted_at",
  role_worldbooks: "role_id revision books_json",
  worldbook_images: "role_id image_id media_type data_base64",
  worldbook_usage: "role_id execution_id model_call_id revision book_id entry_id status matched_message_ids_json",
  call_metering: "metering_id role_id execution_id task_id batch_id call_kind call_id purpose counted created_at",
  autonomy_budget: "role_id local_date used_points daily_limit unlimited updated_at",
  autonomy_wakes: "wake_id role_id kind scheduled_at intent status source_execution_id task_id activity_id claimed_at completed_at last_error_code created_at updated_at",
  autonomy_activities: "activity_id role_id wake_id task_id execution_id window_id status summary shared_message_id started_at finished_at created_at updated_at",
  autonomy_tool_reservations: "tool_call_id role_id local_date counted status created_at updated_at",
  task_notes: "note_id task_id role_id note created_at",
  outfits: "outfit_id role_id name description created_at updated_at deleted_at is_preset preset_key pending_image_prompt",
  outfit_assets: "asset_id outfit_id role_id usage file_name display_name media_type relative_path created_at deleted_at is_preset",
  message_segments: "segment_id message_id window_id ordinal kind text start_offset end_offset outfit_id sprite_asset_id annotated_at created_at home_asset_id voice_emotion background_json",
  voice_assets: "asset_id role_id file_name media_type relative_path created_at",
  role_voice_settings: "role_id reference_asset_id language speed emo_alpha created_at updated_at voice_source reference_mode reference_text preset_voice_id reference_mode_confirmed enabled tts_engine",
  scene_image_tasks: "task_id role_id window_id message_id execution_id trigger_source layer_mode start_segment_id end_segment_id status idempotency_key attempt_no plan_json error_code error_summary created_at updated_at",
  scene_image_assets: "asset_id task_id role_id window_id message_id media_type relative_path width height byte_size created_at",
  role_scene_references: "role_id outfit_id asset_id relative_path media_type updated_at",
  role_scene_image_settings: "role_id model_type base_prompt art_style_json negative_prompt outfit_prompts_json width height steps cfg sampler scheduler seed updated_at auto_generate_enabled auto_cooldown_minutes",
  // DL-203 / DL-208：故事续写轮次身份与待回复任务/消息锚点。整表在旧包中缺失时保持原指纹。
  story_continue_intents: "intent_id role_id window_id submission_id status execution_id error_code dialogue_mode created_at updated_at",
  task_reply_requests: "request_id role_id task_id window_id message_id status reply_message_id created_at updated_at settled_at closed_at",
  // DL-210：窗口级场景账本与消息快照。旧包整表缺失时保持既有时间线指纹。
  window_scene_states: "window_id role_id version state_json last_message_id section_meta_json updated_at",
  message_scene_snapshots: "message_id role_id window_id sequence snapshot_json change_flags_json created_at",
  // 角色级对话预设与执行冻结版本。未自定义或旧包缺失时保持原时间线指纹。
  role_dialogue_presets: "role_id version config_json updated_at",
  role_dialogue_preset_versions: "role_id version config_json created_at",
  character_threads: "thread_id role_id kind scope_key subject_ids_json description status salience occurred_at story_deadline next_eligible_at expires_at half_life_hours last_raised_at ignored_count revision created_at updated_at",
  character_thread_sources: "thread_id evidence_id",
  character_thread_transitions: "transition_id thread_id from_status to_status reason evidence_id revision created_at",
  learned_preferences: "preference_id role_id subject_id canonical_key description scope_key confidence status revision created_at updated_at",
  learned_preference_sources: "preference_id evidence_id",
  preference_suppressions: "suppression_id role_id canonical_key scope_key evidence_fingerprint created_at",
} as const;

export type TransferTable = keyof typeof PROJECTION;
export const TRANSFER_TABLES = Object.keys(PROJECTION) as TransferTable[];
export function transferColumns(table: TransferTable): string[] {
  return PROJECTION[table].split(" ");
}

// V34 新增列。旧 v1 包没有这些列，默认值也按旧投影省略，
// 这样旧包与升级后的默认快照共用同一时间线指纹，仅非默认值与删除标记参与往返。
const TRANSFER_COLUMN_DEFAULTS: Partial<Record<TransferTable, Record<string, TransferCell>>> = {
  // 只携带历史。工作区、派工键、会话、验收原文和模型授权参数留在源机。
  engineering_jobs: { executor_id: "pi", executor_version: null, parent_job_id: null, review_job_id: null,
    purpose: "build", continuation_mode: "fresh", input_digest: null, output_digest: null, verification: "not_run" },
  windows: { dialogue_mode: "chat", story_auto_continue: 0, scene_ledger_enabled: null, dialogue_preset_json: null },
  executions: { dialogue_mode: "chat", story_intent_id: null, dialogue_preset_version: null },
  window_scene_states: { section_meta_json: null },
  messages: { deleted_at: null, is_opening: 0 },
  message_segments: { background_json: null },
  message_attachments: { execution_id: null },
  tool_calls: { effect: "unknown", dialogue_scope_id: null, dialogue_occurrence: 1, dialogue_source_json: null },
  outfits: { pending_image_prompt: null },
  role_scene_image_settings: { art_style_json: null },
};

export function isDefaultTransferColumn(table: TransferTable, column: string, value: TransferCell): boolean {
  const defaults = TRANSFER_COLUMN_DEFAULTS[table];
  return defaults !== undefined && Object.hasOwn(defaults, column) && defaults[column] === value;
}

export function optionalTransferColumns(table: TransferTable): string[] {
  return Object.keys(TRANSFER_COLUMN_DEFAULTS[table] ?? {});
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 手改文件以实际打包的字节为准，不能把已过期的数据库正文随文件一起交付。 */
export function alignTransferDiary(row: TransferRow, data: Buffer): void {
  const hash = sha256(data);
  if (row.content_hash === hash && typeof row.content === "string" && sha256(row.content) === hash) return;
  const content = data.toString("utf8");
  if (sha256(content) !== hash) throw new Error("ROLE_TRANSFER_DIARY_ENCODING_INVALID");
  row.content = content;
  row.content_hash = hash;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sortedRows(rows: TransferRow[]): TransferRow[] {
  return rows.map((row) => ({ row, key: canonicalJson(row) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(({ row }) => row);
}

const INTERRUPTED = "ROLE_TRANSFER_INTERRUPTED";
export const TRANSFER_INTERRUPTED_MESSAGE = "transfer_interrupted";

export function normalizeExecutionFacts(tables: TransferTables): void {
  const unavailable = new Set<TransferCell | undefined>();
  const plans = new Set((tables.task_plans ?? []).map(p => p.task_id));
  const sources = new Map(tables.executions.map(e => [e.execution_id, e.window_id]));
  const initiators = new Map(tables.execution_tasks.filter(e => e.relation === "initiates").map(e => [e.task_id, e.execution_id]));
  for (const row of tables.tasks) {
    const source = initiators.get(row.task_id);
    // 角色包不迁移群聊房间。旧窗口来源和计划发起关系都无法核实时不续行。
    if ((tables.task_plans && source && !sources.get(source)) || (plans.has(row.task_id) &&
        (!source || source !== row.initiator_execution_id))) unavailable.add(row.task_id);
  }
  for (const job of tables.engineering_jobs ?? []) {
    if (job.status === "running") {
      job.status = "interrupted_unknown";
      job.summary = INTERRUPTED;
      unavailable.add(job.task_id);
      // 迁移快照没有观察到实际完成时间。
    }
    if (job.window_id === null) unavailable.add(job.task_id);
  }
  const queued = new Set((tables.engineering_wakes ?? []).filter(w => w.execution_id === null).map(w => w.job_id));
  // 角色包不迁移群聊房间。空窗口工程只带历史回执，目标端不能投递到私聊。
  const deliverable = new Set((tables.engineering_jobs ?? []).filter(j => j.window_id !== null && queued.has(j.job_id)).map(j => j.task_id));
  for (const row of tables.tasks) {
    if (row.status === "active" || (row.status === "paused" && (unavailable.has(row.task_id) || row.end_reason === "ROLE_STOPPED" ||
        (tables.engineering_jobs && row.wait_reason === "AWAITING_ENGINEERING_JOB" && !deliverable.has(row.task_id))))) {
      row.status = "paused";
      row.end_reason = INTERRUPTED;
      row.wait_reason = INTERRUPTED;
      row.continuable = 0;
    }
  }
  for (const request of tables.task_reply_requests ?? []) {
    if (request.status === "pending" && unavailable.has(request.task_id)) request.status = "closed";
  }
  for (const row of tables.executions) {
    if (row.status === "running") row.status = "failed";
  }
  // DL-203：已领取的故事续写轮次随着运行中执行一起终止。保留原 intent_id 与
  // execution_id 锚点，目标端仍可用既有“失败原位重试”接回；不能留 claimed，
  // 否则会指向已失败执行且不再进入待领取调度。pending/paused 仍可安全恢复。
  for (const row of tables.story_continue_intents ?? []) {
    if (row.status === "claimed") {
      row.status = "failed";
      row.error_code = INTERRUPTED;
    }
  }
  for (const row of tables.messages) {
    if (row.sender === "user" && row.processed_by_execution_id === null) {
      row.status = TRANSFER_INTERRUPTED_MESSAGE;
      row.claimed_by_execution_id = null;
    }
    if (row.sender === "assistant" && row.status === "generating") row.status = "interrupted";
  }
  for (const row of tables.tool_calls) {
    if (row.status === "pending" || row.status === "running") row.status = "unknown";
  }
  for (const row of tables.model_calls) {
    if (row.status === "running") {
      row.status = "unknown";
      row.error_code = INTERRUPTED;
    }
  }
  for (const row of tables.autonomy_wakes) {
    if (row.status === "claimed" || (row.status === "pending" && (row.kind === "budget_resume" || unavailable.has(row.task_id)
        || /^(?:user-reminder:|reminder-retry:|reflection:|role-exchange:)/.test(String(row.wake_id))))) {
      row.status = "cancelled";
      row.last_error_code = INTERRUPTED;
    }
    if (row.status === "pending") row.task_id = null;
  }
  for (const row of tables.autonomy_activities) {
    if (row.status === "running") row.status = "paused";
  }
  for (const row of tables.autonomy_tool_reservations) {
    if (row.status === "reserved") row.status = "released";
  }
  for (const row of tables.scene_image_tasks) {
    if (row.status === "queued" || row.status === "planning" || row.status === "generating") {
      row.status = "failed";
      row.error_code = INTERRUPTED;
    }
  }
  // 保留已消费的首次资格和已有唤醒事实。普通安排不用图检查点即可重新进入调度。
  for (const row of tables.memory_batches) {
    if (row.status === "running") {
      row.status = "failed";
      row.last_error_code = INTERRUPTED;
    }
  }
  const localRepairs=new Set(tables.evidence_processing.filter(r=>r.last_error_code==="MEMORY_FORMATION_REPAIR").map(r=>r.evidence_id));
  for (const row of tables.evidence_processing) {
    if (localRepairs.has(row.evidence_id)) {
      row.status="processed";
      row.next_retry_at=null;
      row.last_error_code=null;
    } else if (row.status === "processing") row.status = "pending";
  }
  for (const segment of tables.memory_evidence_segments) {
    if (localRepairs.has(segment.evidence_id)) segment.status="processed";
  }
}

// v1 旧包仍按原文验摘要；安装与时间线比较使用相同的兼容投影。
export function portableTransferTables(tables: TransferTables): TransferTables {
  const missingJob = !tables.engineering_jobs && tables.tasks.some(t => t.status === "paused" && t.wait_reason === "AWAITING_ENGINEERING_JOB");
  const missingRoom = !tables.task_plans && tables.executions.some(e => !e.window_id);
  if (!missingJob && !missingRoom) return tables;
  const upgraded = { ...tables, engineering_jobs: tables.engineering_jobs ?? [], engineering_wakes: tables.engineering_wakes ?? [],
    task_plans: tables.task_plans ?? [], task_step_attempts: tables.task_step_attempts ?? [],
    tasks: tables.tasks.map(row => ({ ...row })), autonomy_wakes: tables.autonomy_wakes.map(row => ({ ...row })),
    task_reply_requests: (tables.task_reply_requests ?? []).map(row => ({ ...row })) };
  normalizeExecutionFacts(upgraded);
  return upgraded;
}

/** 撤销、缺件或混有外部作用域的整条投影都不出机。删除只带抑制凭证，不带被删文案。 */
export function filterInteractionTransfer(db: Database.Database, tables: TransferTables) {
  // 同一份派生文本不能在丢失授权证明后被目标机当作普通桌面历史。
  const shared = new Set(db.prepare("SELECT execution_id FROM mobile_cognition_deliveries").pluck().all());
  if (shared.size) {
    const protectedMessages = new Set<TransferCell | undefined>();
    for (const row of tables.messages) if (row.sender === "assistant" && shared.has(row.execution_id)) {
      protectedMessages.add(row.message_id);
      row.content = "（共享回复仅在原设备可用）";
      row.deleted_at = row.updated_at ?? row.created_at ?? null;
    }
    tables.message_segments = tables.message_segments.filter(s => !protectedMessages.has(s.message_id));
    tables.message_scene_snapshots = tables.message_scene_snapshots.filter(s => !protectedMessages.has(s.message_id));
    tables.message_references = tables.message_references.filter(r =>
      !protectedMessages.has(r.target_message_id) && !protectedMessages.has(r.source_message_id));
    tables.execution_stream_events = tables.execution_stream_events.filter(e => !shared.has(e.execution_id));
    for (const call of tables.model_calls) if (shared.has(call.execution_id)) call.raw_response_json = null;
  }
  const roleId = String(tables.roles[0]!.role_id);
  const sourceIds = [...tables.character_thread_sources, ...tables.learned_preference_sources]
    .map(row => String(row.evidence_id));
  const valid = new Set(interactionSources(db, roleId, sourceIds, directAudience(roleId, "", "scene"))
    .filter(ref => ref.scopeKey === "direct").map(ref => ref.evidenceId));
  const retain = (list: TransferRow[], links: TransferRow[], key: string) => {
    const present = new Set(links.map(link => link[key]));
    const blocked = new Set(links.filter(link => !valid.has(String(link.evidence_id))).map(link => link[key]));
    return list.filter(row => row.scope_key === "direct" && row.status !== "deleted" && row.status !== "revoked" &&
      present.has(row[key]) && !blocked.has(row[key]));
  };
  tables.character_threads = retain(tables.character_threads,tables.character_thread_sources,"thread_id");
  const threads = new Set(tables.character_threads.map(row => row.thread_id));
  tables.character_thread_sources = tables.character_thread_sources.filter(row => threads.has(row.thread_id));
  tables.character_thread_transitions = tables.character_thread_transitions.filter(row => threads.has(row.thread_id));
  tables.learned_preferences = retain(tables.learned_preferences, tables.learned_preference_sources, "preference_id");
  if (tables.preference_suppressions.length)
    tables.learned_preferences = unsuppressedPreferences(tables, tables.preference_suppressions);
  const prefs = new Set(tables.learned_preferences.map(row => row.preference_id));
  tables.learned_preference_sources = tables.learned_preference_sources.filter(row => prefs.has(row.preference_id));
}

/** 用户曾在目标机删除的语义不能随时间线回退而重生。预检和发布使用同一份合并结果。 */
export function preservePreferenceSuppressions(incoming: TransferTables, local?: TransferTables): TransferTables {
  if (!local?.preference_suppressions?.length) return incoming;
  const key = (r: TransferRow) => canonicalJson([r.role_id,r.scope_key,r.canonical_key,r.evidence_fingerprint]);
  const seen = new Set((incoming.preference_suppressions ?? []).map(key));
  const missing = local.preference_suppressions.filter(row => !seen.has(key(row)));
  if (!missing.length) return incoming;
  const suppressions = sortedRows([...(incoming.preference_suppressions ?? []),...missing]);
  const preferences = unsuppressedPreferences(incoming, suppressions);
  const ids = new Set(preferences.map(p => p.preference_id));
  return {
    ...incoming, preference_suppressions: suppressions, learned_preferences: preferences,
    learned_preference_sources: (incoming.learned_preference_sources ?? []).filter(row => ids.has(row.preference_id)),
  };
}

function unsuppressedPreferences(incoming: TransferTables, suppressions: TransferRow[]) {
  const keys = new Set(suppressions.map(s => canonicalJson([s.scope_key, s.canonical_key])));
  const hashes = new Set(suppressions.map(s => canonicalJson([s.scope_key, s.evidence_fingerprint])));
  const byPreference = new Map<string, string[]>();
  for (const link of incoming.learned_preference_sources ?? []) {
    const id = String(link.preference_id);
    const links = byPreference.get(id) ?? [];
    links.push(String(link.evidence_id));
    byPreference.set(id, links);
  }
  return (incoming.learned_preferences ?? []).filter(p => {
    const subject = String(p.subject_id);
    const semantic = suppressionKey(subject, String(p.canonical_key));
    const hash = preferenceFingerprint(subject, byPreference.get(String(p.preference_id)) ?? []);
    return !keys.has(canonicalJson([p.scope_key, semantic])) && !hashes.has(canonicalJson([p.scope_key, hash]));
  });
}

export function rebuildTransferMemorySearch(db: Database.Database): void {
  backfillExperienceReferences(db);
  rebuildSceneFieldVersions(db);
  const memory = new MemoryStore(db);
  memory.rebuildEventSearch();
  memory.rebuildSummarySearch();
  memory.rebuildDiarySearch();
  restoreAutonomyShareLinks(db);
  backfillAutonomyHistory(db);
}
