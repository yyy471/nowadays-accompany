import { isAdminSeat } from "../../domain/admin-seat.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  effectiveDialoguePreset,
  readWindowDialoguePreset,
  resolveEffectiveRolePreset,
  SYSTEM_DIALOGUE_PRESET_ID,
  type ImportedDialoguePreset,
} from "../../domain/dialogue-preset.js";
import { RoleDialoguePresetStore } from "./role-dialogue-preset-store.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  type MessageAttachmentView,
} from "../../domain/message-attachment.js";
import {
  MAX_REFERENCES_PER_MESSAGE,
  type AttachmentHistoryFilter,
  type MessageReferenceInput,
  type MessageReferenceView,
} from "../../domain/message-reference.js";
import { MessageAttachmentStore } from "../conversation/message-attachments.js";
import { MessageReferenceStore } from "../conversation/message-references.js";
import {
  AppError,
  BindingConflictError,
  ExecutionAlreadyCommittedError,
  ExecutionNotFoundError,
  ExecutionTaskConflictError,
  InvalidExecutionReferenceError,
  InvalidToolCallReferenceError,
  RevisionConflictError,
  RoleNotFoundError,
  StateVersionConflictError,
  SubmissionConflictError,
  TaskNotFoundError,
  TaskStateConflictError,
  ToolCallConflictError,
  ToolCallNotFoundError,
  ToolCallStatusConflictError,
  ToolResultConflictError,
  ToolResultEvidenceRequiredError,
  ToolResultNotFoundError,
  WindowNotFoundError,
} from "../../domain/errors.js";
import type { ModelUsage } from "../../domain/model.js";
import { registerToolResultEvidence } from "../memory/evidence.js";
import { openBusinessDatabase } from "../core/schema.js";

export type ModelCallKind =
  | "primary_decision"
  | "segment_annotation"
  | "scene_plan"
  | "memory_maintenance"
  | "other";

export interface RoleDefinition {
  text: string;
  payload: Record<string, unknown>;
}

export interface RoleRecord {
  roleId: string;
  builtinKey: string | null;
  isBuiltin: boolean;
  displayName: string;
  bioText: string;
  definition: RoleDefinition;
  definitionRevision: number;
  state: Record<string, unknown>;
  stateVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type DialogueMode = "chat" | "story";

export interface WindowRecord {
  windowId: string;
  roleId: string;
  kind: "main" | "custom";
  source: string;
  dialogueMode: DialogueMode;
  storyAutoContinue: boolean;
  /** DL-210：场景账本显式覆写；null 表示跟随对话模式（故事默认开、聊天默认关）。 */
  sceneLedgerEnabled: boolean | null;
  dialoguePreset: ImportedDialoguePreset | null;
  createdAt: string;
  updatedAt: string;
}

export interface WindowSettingsInput {
  dialogueMode?: DialogueMode | undefined;
  storyAutoContinue?: boolean | undefined;
  /** undefined 保持原值；null 清除覆写恢复跟随模式；true/false 写入显式开关。 */
  sceneLedgerEnabled?: boolean | null | undefined;
  dialoguePresetId?: string | undefined;
  dialoguePresetToggle?: { presetId: string; itemId: string; enabled: boolean } | undefined;
}

export type MessageChannel = "scene" | "phone";

export interface MessageRecord {
  channel: MessageChannel;
  deliveredReceipt?: string;
  messageId: string;
  windowId: string;
  sender: "user" | "assistant";
  content: string;
  sourcePlatform: string;
  status: string;
  sequence: number;
  submissionId: string | null;
  /** V45：是否为角色卡首聊开场白种子消息。 */
  isOpening?: boolean;
  /** DL-232：随消息保存的附件摘要；由消息服务在读取时补充。 */
  attachments?: MessageAttachmentView[];
  /** DL-232：普通引用（消息、附件与文档定位），与 replyToMessageId 解耦。 */
  references?: MessageReferenceView[];
  createdAt: string;
  updatedAt: string;
}

export interface SubmitMessageInput {
  channel?: MessageChannel;
  content: string;
  submissionId: string;
  sourcePlatform: string;
  /** DL-232：上传暂存接口返回的附件标识，按提交顺序写入消息。 */
  attachmentIds?: readonly string[];
  /** DL-232：随消息附带的普通引用，按提交顺序入库。 */
  references?: readonly MessageReferenceInput[];
  /** DL-208：答复动态「等你回复」时携带提问消息编号，在同一次提交内结算等待。 */
  replyToMessageId?: string;
}

export interface SubmitMessageResult {
  message: MessageRecord;
  duplicate: boolean;
}

export interface ListMessagesResult {
  items: MessageRecord[];
  nextAfter: number | null;
  nextBefore: number | null;
}

export interface MessagePageQuery {
  channel?: MessageChannel;
  upToSeq?: number;
  batchId?: string;
  after?: number | null;
  before?: number | null;
  limit: number;
  attachmentFilter?: AttachmentHistoryFilter;
}

export type BindingCapability = "chat_model" | "memory_model" | "mcp" | "skill";

export interface RoleBindingRecord {
  roleId: string;
  capability: BindingCapability;
  resourceId: string;
  modelName: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RoleBindingInput {
  capability: BindingCapability;
  resourceId: string;
  modelName: string | null;
  enabled: boolean;
}

export type TaskStatus = "active" | "paused" | "completed" | "failed";

export type TaskOrigin = "user" | "autonomous" | "memory";

export interface TaskUsageSummary {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  callCount: number;
  missingUsageCalls: number;
}

export interface TaskRecord {
  taskId: string;
  roleId: string;
  goal: string;
  status: TaskStatus;
  endReason: string | null;
  origin: TaskOrigin;
  initiatorExecutionId: string | null;
  continuable: boolean;
  waitReason: string | null;
  consecutiveFailures: number;
  consecutiveNoProgress: number;
  usage: TaskUsageSummary;
  createdAt: string;
  updatedAt: string;
  /** DL-208：仅由真实待回复记录投影，旧暂停数据不推断。 */
  awaitingReply?: { windowId: string; messageId: string } | null;
}

export type ExecutionTriggerType =
  | "user_message"
  | "autonomous"
  | "tool_result"
  | "recovery";

export type ExecutionStatus =
  | "running"
  | "paused"
  | "completed"
  | "superseded"
  | "failed";

export interface ExecutionRecord {
  executionId: string;
  roleId: string;
  windowId: string | null;
  triggerType: ExecutionTriggerType;
  triggerMessageId: string | null;
  status: ExecutionStatus;
  stateVersionLoaded: number | null;
  stateVersionCommitted: number | null;
  decisionRound: number | null;
  dialoguePresetVersion?: number | null;
  createdAt: string;
  updatedAt: string;
}

export type ExecutionTaskRelation = "initiates" | "continues" | "references";

export interface ExecutionTaskRecord {
  executionId: string;
  taskId: string;
  relation: ExecutionTaskRelation;
  createdAt: string;
}

export type ToolCallStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "unknown";

export type ToolCallMode = "foreground" | "background";

export interface ToolCallRecord {
  toolCallId: string;
  taskId: string;
  executionId: string;
  stepKey: string;
  toolName: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  mode: ToolCallMode;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ToolCallModeEventRecord {
  eventId: string;
  toolCallId: string;
  mode: ToolCallMode;
  changedAt: string;
}

export type ToolResultStatus = "success" | "failed" | "unknown";

export interface ToolResultRecord {
  toolCallId: string;
  status: ToolResultStatus;
  rawResponse: unknown;
  adaptedResult: unknown;
  diagnosticCode: string | null;
  error: unknown;
  savedAt: string;
  previousStatus: ToolResultStatus | null;
  previousDiagnosticCode: string | null;
  previousRawResponse: unknown;
  previousAdaptedResult: unknown;
  previousError: unknown;
  reconciledAt: string | null;
  /** 核查补录时提供证据关联的原调用编号。 */
  reconciledByCallId: string | null;
}

export interface ToolResultInput {
  roleId: string;
  toolCallId: string;
  status: ToolResultStatus;
  rawResponse?: unknown;
  adaptedResult?: unknown;
  diagnosticCode?: string | null;
  error?: unknown;
  /** 核查补录时提供证据关联的原调用编号（GAP-03）。 */
  reconciledByCallId?: string | null;
  /** 仅允许把结果未知的原调用补录为明确结果，在保存事务内核对。 */
  requireReconciledFromUnknown?: boolean;
  now?: string;
}

export interface TaskResourceContinuationRecord {
  taskId: string;
  resourceId: string;
  grantedAt: string;
  endedAt: string | null;
}

export interface TaskNoteRecord {
  noteId: string;
  taskId: string;
  roleId: string;
  note: string;
  createdAt: string;
}

interface RoleRow {
  role_id: string;
  builtin_key: string | null;
  display_name: string;
  bio_text: string;
  definition_text: string;
  definition_payload_json: string;
  definition_revision: number;
  state_json: string;
  state_version: number;
  created_at: string;
  updated_at: string;
}

interface WindowRow {
  window_id: string;
  role_id: string;
  kind: "main" | "custom";
  source: string;
  dialogue_mode: DialogueMode;
  story_auto_continue: number;
  scene_ledger_enabled: number | null;
  dialogue_preset_json: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  delivered_receipt?: string;
  message_id: string;
  window_id: string;
  sender: "user" | "assistant";
  content: string;
  source_platform: string;
  channel: MessageChannel;
  status: string;
  sequence: number;
  submission_id: string | null;
  submission_hash: string | null;
  is_opening?: number;
  created_at: string;
  updated_at: string;
}

interface RoleBindingRow {
  role_id: string;
  capability: BindingCapability;
  resource_id: string;
  model_name: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
  task_id: string;
  role_id: string;
  goal: string;
  status: TaskStatus;
  end_reason: string | null;
  origin: TaskOrigin;
  initiator_execution_id: string | null;
  continuable: number;
  wait_reason: string | null;
  consecutive_failures: number;
  consecutive_no_progress: number;
  created_at: string;
  updated_at: string;
}

interface ExecutionRow {
  execution_id: string;
  role_id: string;
  window_id: string | null;
  trigger_type: ExecutionTriggerType;
  trigger_message_id: string | null;
  status: ExecutionStatus;
  state_version_loaded: number | null;
  state_version_committed: number | null;
  decision_round: number | null;
  created_at: string;
  updated_at: string;
}

interface ExecutionTaskRow {
  execution_id: string;
  task_id: string;
  relation: ExecutionTaskRelation;
  created_at: string;
}

interface ToolCallRow {
  tool_call_id: string;
  task_id: string;
  execution_id: string;
  step_key: string;
  tool_name: string;
  args_json: string;
  status: ToolCallStatus;
  mode: ToolCallMode;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface ToolCallModeEventRow {
  event_id: string;
  tool_call_id: string;
  mode: ToolCallMode;
  changed_at: string;
}

interface ToolResultRow {
  tool_call_id: string;
  status: ToolResultStatus;
  raw_response_json: string | null;
  adapted_result_json: string | null;
  diagnostic_code: string | null;
  error_json: string | null;
  saved_at: string;
  previous_status: ToolResultStatus | null;
  previous_diagnostic_code: string | null;
  previous_raw_response_json: string | null;
  previous_adapted_result_json: string | null;
  previous_error_json: string | null;
  reconciled_at: string | null;
  reconciled_by_call_id: string | null;
}

interface TaskResourceContinuationRow {
  task_id: string;
  resource_id: string;
  granted_at: string;
  ended_at: string | null;
}

// 系统回执独立于发言正文，两种读取入口都从原执行的终态事件恢复。
export const deliveredReceiptColumn = `CASE WHEN m.status='receipt_delivered' THEN
  (SELECT json_extract(s.payload_json,'$.deliveredReceipt') FROM execution_stream_events s
   WHERE s.window_id=m.window_id AND s.event_type='execution_failed'
     AND json_extract(s.payload_json,'$.failedMessageId')=m.message_id
     AND json_type(s.payload_json,'$.deliveredReceipt')='text'
   ORDER BY s.stream_event_id DESC LIMIT 1) END AS delivered_receipt`;

export class RoleStore {
  readonly db: Database.Database;
  readonly path: string;
  readonly schemaVersion: number;
  private readonly timeZone: string | undefined;

  constructor(
    dbPath: string,
    options: { create?: boolean; timeZone?: string } = {},
  ) {
    this.timeZone = options.timeZone;
    const opened = openBusinessDatabase(dbPath, options);
    this.db = opened.db;
    this.path = opened.path;
    this.schemaVersion = opened.schemaVersion;
  }

  hasRole(roleId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM roles WHERE role_id = ?")
      .get(roleId) as { found: number } | undefined;
    return row !== undefined;
  }

  createRoleRecord(input: {
    roleId: string;
    builtinKey?: string | null;
    displayName: string;
    bioText?: string;
    definitionText: string;
    definitionPayload: Record<string, unknown>;
    initialState: Record<string, unknown>;
  }): { role: RoleRecord; window: WindowRecord } {
    return this.db.transaction(() => {
      if (this.hasRole(input.roleId)) {
        throw new Error(`ROLE_ALREADY_EXISTS:${input.roleId}`);
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO roles (role_id, builtin_key, display_name, bio_text, definition_text, definition_payload_json, definition_revision, state_json, state_version, created_at, updated_at, first_activation_pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
        )
        .run(
          input.roleId,
          input.builtinKey ?? null,
          input.displayName,
          input.bioText ?? "",
          input.definitionText,
          JSON.stringify(input.definitionPayload),
          "1",
          JSON.stringify(input.initialState),
          "1",
          now,
          now,
        );
      const windowId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(windowId, input.roleId, "main", "nowadays", now, now);
      return {
        role: this.getRole(input.roleId),
        window: this.getWindow(input.roleId, windowId),
      };
    })();
  }

  getRole(roleId: string): RoleRecord {
    const row = this.db
      .prepare(
        "SELECT role_id, builtin_key, display_name, bio_text, definition_text, definition_payload_json, definition_revision, state_json, state_version, created_at, updated_at FROM roles WHERE role_id = ?",
      )
      .get(roleId) as RoleRow | undefined;
    if (!row) {
      throw new RoleNotFoundError(roleId);
    }
    return mapRole(row);
  }

  /** 仅在主角色首次初始化或恢复半初始化时补齐席位与默认介绍。 */
  syncBuiltinRoleIdentity(input: {
    roleId: string;
    builtinKey: string;
    bioText: string;
  }): RoleRecord {
    const current = this.getRole(input.roleId);
    if (
      current.builtinKey === input.builtinKey &&
      current.bioText === input.bioText
    ) {
      return current;
    }
    this.db
      .prepare(
        "UPDATE roles SET builtin_key = ?, bio_text = ?, updated_at = ? WHERE role_id = ?",
      )
      .run(
        input.builtinKey,
        input.bioText,
        new Date().toISOString(),
        input.roleId,
      );
    return this.getRole(input.roleId);
  }

  private effectiveDialoguePresetForRole(roleId: string): ImportedDialoguePreset | null {
    const config = new RoleDialoguePresetStore(this.db, roleId).getConfig();
    if (config.presetId === SYSTEM_DIALOGUE_PRESET_ID || config.presetSnapshot === null) {
      return null;
    }
    const resolved = resolveEffectiveRolePreset(config);
    return {
      ...config.presetSnapshot,
      items: resolved.effectiveItems.map((item) => ({ ...item })),
    };
  }

  getDefaultWindow(roleId: string): WindowRecord {
    const row = this.db
      .prepare(
        "SELECT window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at FROM windows WHERE role_id = ? AND kind = 'main' ORDER BY rowid ASC LIMIT 1",
      )
      .get(roleId) as WindowRow | undefined;
    if (!row) {
      throw new WindowNotFoundError("main");
    }
    return mapWindow(row, this.effectiveDialoguePresetForRole(roleId));
  }

  updateDefinition(input: {
    roleId: string;
    displayName?: string;
    bioText?: string;
    definitionText?: string;
    definitionPayload?: Record<string, unknown>;
    expectedRevision?: number;
  }): RoleRecord {
    return this.db.transaction(() => {
      const current = this.getRole(input.roleId);
      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !== current.definitionRevision
      ) {
        throw new RevisionConflictError(
          input.expectedRevision,
          current.definitionRevision,
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE roles SET display_name = ?, bio_text = ?, definition_text = ?, definition_payload_json = ?, definition_revision = ?, updated_at = ? WHERE role_id = ?",
        )
        .run(
          input.displayName ?? current.displayName,
          input.bioText ?? current.bioText,
          input.definitionText ?? current.definition.text,
          JSON.stringify(
            input.definitionPayload ?? current.definition.payload,
          ),
          current.definitionRevision + 1,
          now,
          input.roleId,
        );
      return this.getRole(input.roleId);
    })();
  }

  getState(roleId: string): {
    state: Record<string, unknown>;
    stateVersion: number;
    updatedAt: string;
  } {
    const role = this.getRole(roleId);
    return {
      state: role.state,
      stateVersion: role.stateVersion,
      updatedAt: role.updatedAt,
    };
  }

  setState(input: {
    roleId: string;
    state: Record<string, unknown>;
    expectedVersion?: number;
  }): { stateVersion: number; updatedAt: string } {
    return this.db.transaction(() => {
      const current = this.getRole(input.roleId);
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== current.stateVersion
      ) {
        throw new StateVersionConflictError(
          input.expectedVersion,
          current.stateVersion,
        );
      }
      const nextVersion = current.stateVersion + 1;
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE roles SET state_json = ?, state_version = ?, updated_at = ? WHERE role_id = ?",
        )
        .run(JSON.stringify(input.state), nextVersion, now, input.roleId);
      return { stateVersion: nextVersion, updatedAt: now };
    })();
  }

  createWindow(input: {
    roleId: string;
    kind: "main" | "custom";
    source: string;
  }): WindowRecord {
    return this.db.transaction(() => {
      if (!this.hasRole(input.roleId)) {
        throw new RoleNotFoundError(input.roleId);
      }
      const windowId = randomUUID();
      const now = new Date().toISOString();
    const config = new RoleDialoguePresetStore(this.db, input.roleId).getConfig();
    const resolved = resolveEffectiveRolePreset(config);
    const dialogueMode = config.dialogueMode;
    const storyAutoContinue = config.storyAutoContinue;
    const sceneLedgerEnabled = config.builtinGroupsFollowMode
      ? null
      : resolved.hasAnyEnabledBuiltinGroup;
    this.db
      .prepare(
        `INSERT INTO windows
           (window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        windowId,
        input.roleId,
        input.kind,
        input.source,
        dialogueMode,
        storyAutoContinue ? 1 : 0,
        sceneLedgerEnabled === null ? null : sceneLedgerEnabled ? 1 : 0,
        now,
        now,
      );
    return this.getWindow(input.roleId, windowId);
  })();
  }

  getOrCreateWindow(input: {
    roleId: string;
    kind: "main" | "custom";
    source: string;
  }): WindowRecord {
    return this.db.transaction(() => {
      if (!this.hasRole(input.roleId)) {
        throw new RoleNotFoundError(input.roleId);
      }
      const row = this.db
        .prepare(
          `SELECT window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at
             FROM windows
            WHERE role_id = ? AND kind = ? AND source = ?
            ORDER BY rowid ASC LIMIT 1`,
        )
        .get(input.roleId, input.kind, input.source) as WindowRow | undefined;
      if (row) {
        return mapWindow(row, this.effectiveDialoguePresetForRole(input.roleId));
      }
      return this.createWindow(input);
    })();
  }

  listWindows(roleId: string): WindowRecord[] {
    const rows = this.db
      .prepare(
        "SELECT window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at FROM windows WHERE role_id = ? ORDER BY rowid ASC",
      )
      .all(roleId) as WindowRow[];
    const preset = this.effectiveDialoguePresetForRole(roleId);
    return rows.map((row) => mapWindow(row, preset));
  }

  getWindow(roleId: string, windowId: string): WindowRecord {
    return mapWindow(
      this.requireWindowRow(roleId, windowId),
      this.effectiveDialoguePresetForRole(roleId),
    );
  }

  private requireWindowRow(roleId: string, windowId: string): WindowRow {
    const row = this.db
      .prepare(
        "SELECT window_id, role_id, kind, source, dialogue_mode, story_auto_continue, scene_ledger_enabled, dialogue_preset_json, created_at, updated_at FROM windows WHERE window_id = ? AND role_id = ?",
      )
      .get(windowId, roleId) as WindowRow | undefined;
    if (!row) {
      throw new WindowNotFoundError(windowId);
    }
    return row;
  }

  /**
   * 窗口演出设置兼容接口（DL-203 / DL-210 / 角色级预设）。
   *
   * 已统一收口至角色级预设与模式状态；允许预设与故事模式、内置场景账本自由叠加，
   * 不再在切换预设时关闭故事模式或场景账本，并同步镜像到该角色全部直聊窗口。
   */
  updateWindowSettings(input: {
    roleId: string;
    windowId: string;
    preset?: ImportedDialoguePreset | null | undefined;
  } & Omit<WindowSettingsInput, "dialoguePresetId">): WindowRecord {
    return this.db.transaction(() => {
      this.requireWindowRow(input.roleId, input.windowId);
      const presetStore = new RoleDialoguePresetStore(this.db, input.roleId);
      presetStore.saveConfig(
        {
          ...(input.preset === undefined
            ? {}
            : { presetSnapshotOverride: input.preset }),
          ...(input.dialogueMode === undefined
            ? {}
            : { dialogueMode: input.dialogueMode }),
          ...(input.storyAutoContinue === undefined
            ? {}
            : { storyAutoContinue: input.storyAutoContinue }),
          ...(input.sceneLedgerEnabled === undefined
            ? {}
            : { legacySceneLedgerEnabled: input.sceneLedgerEnabled }),
          ...(input.dialoguePresetToggle === undefined
            ? {}
            : { toggleItem: input.dialoguePresetToggle }),
        },
        null,
        new Date().toISOString(),
      );
      return this.getWindow(input.roleId, input.windowId);
    })();
  }

  submitMessage(
    roleId: string,
    windowId: string,
    input: SubmitMessageInput,
    now = new Date().toISOString(),
  ): SubmitMessageResult {
    return this.db.transaction(() => {
      this.getWindow(roleId, windowId);
      const channel = input.channel ?? "scene";
      const attachmentIds = input.attachmentIds ?? [];
      const referenceInputs = input.references ?? [];
      if (input.content.trim().length === 0 && attachmentIds.length === 0) {
        throw new AppError(400, "CONTENT_REQUIRED", "消息正文或附件至少需要一项");
      }
      if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        throw new AppError(
          400,
          "ATTACHMENTS_TOO_MANY",
          `单条消息最多携带 ${MAX_ATTACHMENTS_PER_MESSAGE} 份附件`,
        );
      }
      if (referenceInputs.length > MAX_REFERENCES_PER_MESSAGE) {
        throw new AppError(
          400,
          "REFERENCES_TOO_MANY",
          `单条消息最多引用 ${MAX_REFERENCES_PER_MESSAGE} 项内容`,
        );
      }
      // 无附件无引用时保持既有正文摘要，升级前保存的提交标识仍能按原哈希去重；
      // 有附件或引用时把顺序与内容一并计入，避免换附件/换引用被当成重复提交。
      const hashBase = attachmentIds.length === 0
        ? input.content
        : `${input.content}\u0000${attachmentIds.join("\u0000")}`;
      const hashInput = referenceInputs.length === 0
        ? hashBase
        : `${hashBase}\u0001${JSON.stringify(referenceInputs)}`;
      const submissionHash = createHash("sha256")
        .update(hashInput, "utf8")
        .digest("hex");
      const existing = this.db
        .prepare(
          "SELECT message_id, window_id, sender, content, source_platform, channel, status, sequence, submission_id, submission_hash, created_at, updated_at FROM messages WHERE window_id = ? AND submission_id = ?",
        )
        .get(windowId, input.submissionId) as MessageRow | undefined;
      if (existing) {
        if (existing.submission_hash !== submissionHash || existing.channel !== channel) {
          throw new SubmissionConflictError(windowId, input.submissionId);
        }
        const existingAttachments = new MessageAttachmentStore(this.db, roleId).listViewsForMessages([
          existing.message_id,
        ]).get(existing.message_id);
        const existingReferences = new MessageReferenceStore(this.db, roleId).listViewsForMessages([
          existing.message_id,
        ]).get(existing.message_id);
        return {
          message: {
            ...mapMessage(existing),
            ...(existingAttachments === undefined || existingAttachments.length === 0
              ? {}
              : { attachments: existingAttachments }),
            ...(existingReferences === undefined || existingReferences.length === 0
              ? {}
              : { references: existingReferences }),
          },
          duplicate: true,
        };
      }
      const sequence = (
        this.db
          .prepare(
            "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM messages WHERE window_id = ?",
          )
          .get(windowId) as { next_sequence: number }
      ).next_sequence;
      const messageId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO messages (message_id, window_id, sender, content, source_platform, channel, status, sequence, submission_id, submission_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          messageId,
          windowId,
          "user",
          input.content,
          input.sourcePlatform,
          channel,
          "received",
          sequence,
          input.submissionId,
          submissionHash,
          now,
          now,
        );
      const attachments = new MessageAttachmentStore(this.db, roleId).commitStaged({
        roleId,
        messageId,
        windowId,
        sender: "user",
        attachmentIds,
        now,
      });
      const references = new MessageReferenceStore(this.db, roleId).commitReferences({
        roleId,
        sourceMessageId: messageId,
        windowId,
        references: referenceInputs,
        now,
      });
      const inserted = this.db
        .prepare(
          "SELECT message_id, window_id, sender, content, source_platform, channel, status, sequence, submission_id, submission_hash, created_at, updated_at FROM messages WHERE message_id = ?",
        )
        .get(messageId) as MessageRow;
      return {
        message: {
          ...mapMessage(inserted),
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(references.length === 0 ? {} : { references }),
        },
        duplicate: false,
      };
    })();
  }

  /** 只读查询：按提交标识找回已接收的消息，不要求角色仍在活动。 */
  findMessageBySubmission(
    windowId: string,
    submissionId: string,
  ): MessageRecord | null {
    const row = this.db
      .prepare(
        "SELECT message_id, window_id, sender, content, source_platform, channel, status, sequence, submission_id, submission_hash, created_at, updated_at FROM messages WHERE window_id = ? AND submission_id = ?",
      )
      .get(windowId, submissionId) as MessageRow | undefined;
    if (row === undefined) {
      return null;
    }
    const message = mapMessage(row);
    const windowRow = this.db
      .prepare("SELECT role_id FROM windows WHERE window_id = ?")
      .get(windowId) as { role_id: string } | undefined;
    if (windowRow === undefined) {
      return message;
    }
    const attachments = new MessageAttachmentStore(this.db, windowRow.role_id)
      .listViewsForMessages([message.messageId])
      .get(message.messageId);
    const references = new MessageReferenceStore(this.db, windowRow.role_id)
      .listViewsForMessages([message.messageId])
      .get(message.messageId);
    return {
      ...message,
      ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
      ...(references === undefined || references.length === 0 ? {} : { references }),
    };
  }

  listMessages(
    roleId: string,
    windowId: string,
    after: number,
    limit: number,
  ): ListMessagesResult {
    return this.listMessagePage(roleId, windowId, { after, limit });
  }

  /**
   * 无游标时返回最近一页；after 向前翻页，before 向历史翻页。
   * 返回按 sequence 升序。软删除墓碑保留行号但不出现在页内，游标仍按可见行单调推进。
   */
  listMessagePage(
    roleId: string,
    windowId: string,
    query: MessagePageQuery,
  ): ListMessagesResult {
    this.getWindow(roleId, windowId);
    const limit = query.limit;
    const columns =
      "m.*, " + deliveredReceiptColumn;
    const filterSql = attachmentFilterClause(query.attachmentFilter);
    const channelSql = query.channel === undefined ? "" : "AND m.channel = ?";
    const channelParams = query.channel === undefined ? [] : [query.channel];
    const hydrate = (rows: MessageRow[]): MessageRecord[] => {
      const items = rows.map(mapMessage);
      const ids = items.map((item) => item.messageId);
      const attachments = new MessageAttachmentStore(this.db, roleId).listViewsForMessages(ids);
      const references = new MessageReferenceStore(this.db, roleId).listViewsForMessages(ids);
      return items.map((item) => {
        const msgAttachments = attachments.get(item.messageId);
        const msgReferences = references.get(item.messageId);
        return {
          ...item,
          ...(msgAttachments && msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
          ...(msgReferences && msgReferences.length > 0 ? { references: msgReferences } : {}),
        };
      });
    };
    if (query.after !== undefined && query.after !== null) {
      const rows = this.db
        .prepare(
          `SELECT ${columns} FROM messages m
            WHERE window_id = ? AND sequence > ? AND sequence <= ?
              AND m.deleted_at IS NULL
           ${filterSql}
           ${channelSql}
           ${query.batchId === undefined ? "" : "AND message_id IN (SELECT message_id FROM observed_dialogue_members WHERE batch_id = ?)"}
           ORDER BY sequence ASC LIMIT ?`,
        )
        .all(windowId, query.after, query.upToSeq ?? Number.MAX_SAFE_INTEGER,
          ...channelParams, ...(query.batchId === undefined ? [] : [query.batchId]), limit + 1) as MessageRow[];
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      return {
        items: hydrate(page),
        nextAfter: hasMore ? (page.at(-1)?.sequence ?? null) : null,
        nextBefore: null,
      };
    }
    const before =
      query.before !== undefined && query.before !== null
        ? query.before
        : Number.MAX_SAFE_INTEGER;
    const rows = this.db
      .prepare(
        `SELECT ${columns} FROM messages m
          WHERE window_id = ? AND sequence < ? AND m.deleted_at IS NULL
          ${filterSql}
          ${channelSql}
          ORDER BY sequence DESC LIMIT ?`,
      )
      .all(windowId, before, ...channelParams, limit + 1) as MessageRow[];
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
    return {
      items: hydrate(page),
      nextAfter: null,
      nextBefore: hasMore ? (page[0]?.sequence ?? null) : null,
    };
  }

  listRoleBindings(roleId: string): RoleBindingRecord[] {
    this.assertRole(roleId);
    const rows = this.db
      .prepare(
        "SELECT role_id, capability, resource_id, model_name, enabled, created_at, updated_at FROM role_bindings WHERE role_id = ? ORDER BY capability ASC, resource_id ASC",
      )
      .all(roleId) as RoleBindingRow[];
    return rows.map(mapRoleBinding);
  }

  ensureMcpBinding(roleId: string, resourceId: string, enableExisting = false): void {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO role_bindings (role_id, capability, resource_id, enabled, created_at, updated_at)
      VALUES (?, 'mcp', ?, 1, ?, ?) ON CONFLICT(role_id, capability, resource_id)
      DO UPDATE SET enabled=1, updated_at=excluded.updated_at WHERE ? AND role_bindings.enabled=0`)
      .run(roleId, resourceId, now, now, Number(enableExisting));
  }

  replaceRoleBindings(
    roleId: string,
    bindings: readonly RoleBindingInput[],
  ): RoleBindingRecord[] {
    return this.db.transaction(() => {
      this.assertRole(roleId);
      this.db
        .prepare("DELETE FROM role_bindings WHERE role_id = ?")
        .run(roleId);
      const now = new Date().toISOString();
      const seen = new Set<string>();
      let chatModels = 0;
      let memoryModels = 0;
      const insert = this.db.prepare(
        "INSERT INTO role_bindings (role_id, capability, resource_id, model_name, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const binding of bindings) {
        const pair = `${binding.capability}:${binding.resourceId}`;
        if (seen.has(pair)) {
          throw new BindingConflictError("同一能力重复绑定了同一资源", {
            capability: binding.capability,
            resourceId: binding.resourceId,
          });
        }
        seen.add(pair);
        if (binding.capability === "chat_model") {
          chatModels += 1;
          if (chatModels > 1) {
            throw new BindingConflictError("每个角色最多绑定一个对话模型");
          }
        }
        if (binding.capability === "memory_model") {
          memoryModels += 1;
          if (memoryModels > 1) {
            throw new BindingConflictError("每个角色最多绑定一个记忆模型");
          }
        }
        insert.run(
          roleId,
          binding.capability,
          binding.resourceId,
          binding.modelName,
          binding.enabled ? 1 : 0,
          now,
          now,
        );
      }
      return this.listRoleBindings(roleId);
    })();
  }

  /**
   * 删除指向某个全局资源的绑定行。全局资源被删除时调用：
   * 236 §8 规定关闭的绑定不再拦截删除，删掉资源后这些行必须一起清理，
   * 否则角色会留下指向不存在资源的绑定。
   */
  deleteBindingsForResource(resourceId: string): number {
    const result = this.db
      .prepare("DELETE FROM role_bindings WHERE resource_id = ?")
      .run(resourceId);
    return result.changes;
  }

  createTask(input: {
    roleId: string;
    goal: string;
    origin?: TaskOrigin;
    initiatorExecutionId?: string | null;
  }): TaskRecord {
    return this.db.transaction(() => {
      this.assertRole(input.roleId);
      const taskId = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO tasks
             (task_id, role_id, goal, status, end_reason, origin,
              initiator_execution_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          input.roleId,
          input.goal,
          "active",
          null,
          input.origin ?? "user",
          input.initiatorExecutionId ?? null,
          now,
          now,
        );
      return this.getTask(input.roleId, taskId);
    })();
  }

  getTask(roleId: string, taskId: string): TaskRecord {
    const row = this.db
      .prepare(
        `SELECT task_id, role_id, goal, status, end_reason, origin, initiator_execution_id,
                continuable, wait_reason, consecutive_failures, consecutive_no_progress,
                created_at, updated_at
           FROM tasks
          WHERE task_id = ? AND role_id = ?`,
      )
      .get(taskId, roleId) as TaskRow | undefined;
    if (!row) {
      throw new TaskNotFoundError(taskId);
    }
    const usageByTask = this.readTaskUsageMap(roleId, taskId);
    return mapTask(row, usageByTask.get(taskId) ?? emptyTaskUsage());
  }

  listTasks(roleId: string): TaskRecord[] {
    this.assertRole(roleId);
    const rows = this.db
      .prepare(
        `SELECT task_id, role_id, goal, status, end_reason, origin, initiator_execution_id,
                continuable, wait_reason, consecutive_failures, consecutive_no_progress,
                created_at, updated_at
           FROM tasks
          WHERE role_id = ?
          ORDER BY created_at ASC, task_id ASC`,
      )
      .all(roleId) as TaskRow[];
    const usageByTask = this.readTaskUsageMap(roleId);
    return rows.map((row) =>
      mapTask(row, usageByTask.get(row.task_id) ?? emptyTaskUsage()),
    );
  }

  /** 查询任务最近一次关联窗口的执行上下文，供显式取消暂停任务时写入流事件。 */
  findLatestTaskExecutionWindow(
    roleId: string,
    taskId: string,
  ): { executionId: string; windowId: string } | null {
    const row = this.db
      .prepare(
        `SELECT e.execution_id, e.window_id
           FROM execution_tasks et
           JOIN executions e ON e.execution_id = et.execution_id
          WHERE et.task_id = ? AND e.role_id = ? AND e.window_id IS NOT NULL
          ORDER BY e.created_at DESC, e.rowid DESC
          LIMIT 1`,
      )
      .get(taskId, roleId) as
      | { execution_id: string; window_id: string }
      | undefined;
    if (!row) {
      return null;
    }
    return { executionId: row.execution_id, windowId: row.window_id };
  }

  private readTaskUsageMap(
    roleId: string,
    taskId?: string,
  ): Map<string, TaskUsageSummary> {
    const rows = (
      taskId === undefined
        ? this.db
            .prepare(
              `SELECT task_id, usage_json
                 FROM model_calls
                WHERE role_id = ?
                  AND task_id IS NOT NULL
                  AND call_kind = 'primary_decision'
                  AND purpose != 'memory_maintenance'
                  AND status != 'running'`,
            )
            .all(roleId)
        : this.db
            .prepare(
              `SELECT task_id, usage_json
                 FROM model_calls
                WHERE role_id = ?
                  AND task_id = ?
                  AND call_kind = 'primary_decision'
                  AND purpose != 'memory_maintenance'
                  AND status != 'running'`,
            )
            .all(roleId, taskId)
    ) as Array<{ task_id: string; usage_json: string | null }>;
    const map = new Map<string, TaskUsageSummary>();
    for (const row of rows) {
      let summary = map.get(row.task_id);
      if (summary === undefined) {
        summary = emptyTaskUsage();
        map.set(row.task_id, summary);
      }
      accumulateTaskUsage(summary, row.usage_json);
    }
    for (const summary of map.values()) {
      summary.totalTokens = summary.inputTokens + summary.outputTokens;
    }
    return map;
  }

  finishTask(input: {
    roleId: string;
    taskId: string;
    status: "completed" | "failed";
    endReason: string;
  }): TaskRecord {
    return this.db.transaction(() => {
      const current = this.getTask(input.roleId, input.taskId);
      if (current.status === "completed" || current.status === "failed") {
        if (
          current.status === input.status &&
          current.endReason === input.endReason
        ) {
          return current;
        }
        throw new TaskStateConflictError(
          current.taskId,
          current.status,
          input.status,
        );
      }
      this.db
        .prepare(
          "UPDATE tasks SET status = ?, end_reason = ?, continuable = 0, wait_reason = NULL, updated_at = ? WHERE task_id = ?",
        )
        .run(
          input.status,
          input.endReason,
          new Date().toISOString(),
          input.taskId,
        );
      return this.getTask(input.roleId, input.taskId);
    })();
  }

  /**
   * 暂停任务（DL-154 / DL-158）。
   *
   * `waitReason` 说明这次暂停在等什么，并标记任务可由续行或用户答复接回；
   * 角色停止与自主额度暂停沿用既有 end_reason 判定，同时写入等待原因。
   */
  pauseTask(input: {
    roleId: string;
    taskId: string;
    endReason: string;
    waitReason?: string | null;
  }): TaskRecord {
    return this.db.transaction(() => {
      const current = this.getTask(input.roleId, input.taskId);
      if (current.status === "paused") {
        if (
          input.waitReason !== undefined &&
          current.waitReason !== input.waitReason
        ) {
          this.db
            .prepare(
              "UPDATE tasks SET wait_reason = ?, continuable = ?, updated_at = ? WHERE task_id = ?",
            )
            .run(
              input.waitReason,
              input.waitReason === null ? 0 : 1,
              new Date().toISOString(),
              input.taskId,
            );
          return this.getTask(input.roleId, input.taskId);
        }
        return current;
      }
      if (current.status !== "active") {
        throw new TaskStateConflictError(
          current.taskId,
          current.status,
          "paused",
        );
      }
      this.db
        .prepare(
          `UPDATE tasks
              SET status = 'paused', end_reason = ?,
                  wait_reason = ?, continuable = ?, updated_at = ?
            WHERE task_id = ?`,
        )
        .run(
          input.endReason,
          input.waitReason ?? null,
          input.waitReason === undefined || input.waitReason === null ? 0 : 1,
          new Date().toISOString(),
          input.taskId,
        );
      return this.getTask(input.roleId, input.taskId);
    })();
  }

  resumeTask(input: { roleId: string; taskId: string }): TaskRecord {
    return this.db.transaction(() => {
      const current = this.getTask(input.roleId, input.taskId);
      if (current.status === "active") {
        return current;
      }
      if (current.status !== "paused") {
        throw new TaskStateConflictError(
          current.taskId,
          current.status,
          "active",
        );
      }
      this.db
        .prepare(
          `UPDATE tasks
              SET status = 'active', end_reason = NULL,
                  wait_reason = NULL, continuable = 0, updated_at = ?
            WHERE task_id = ?`,
        )
        .run(new Date().toISOString(), input.taskId);
      return this.getTask(input.roleId, input.taskId);
    })();
  }

  /**
   * 写入熔断计数（连续失败／连续无进展），只更新仍在进行的任务。
   * 计数由调用方根据真实工具结果与续行进展计算，存储层不做业务推断。
   */
  setTaskCircuitCounters(input: {
    roleId: string;
    taskId: string;
    consecutiveFailures?: number;
    consecutiveNoProgress?: number;
  }): TaskRecord {
    return this.db.transaction(() => {
      const current = this.getTask(input.roleId, input.taskId);
      // 暂停中的任务仍保留熔断计数（暂停可能正是熔断结果）；终态不再改写。
      if (current.status === "completed" || current.status === "failed") {
        return current;
      }
      this.db
        .prepare(
          `UPDATE tasks
              SET consecutive_failures = ?, consecutive_no_progress = ?, updated_at = ?
            WHERE task_id = ?`,
        )
        .run(
          input.consecutiveFailures ?? current.consecutiveFailures,
          input.consecutiveNoProgress ?? current.consecutiveNoProgress,
          new Date().toISOString(),
          input.taskId,
        );
      return this.getTask(input.roleId, input.taskId);
    })();
  }

  /**
   * 任务内最近一次「同一工具、同一错误码」的连续失败次数。
   *
   * 只统计已结算的真实工具结果（tool_results），按结束顺序从新到旧比较；
   * 成功或换错误码即中断连续计数；结果未知与明确失败同样计入。
   * 用于连续失败熔断（DL-154）。
   */
  taskToolFailureStreak(
    roleId: string,
    taskId: string,
    sampleLimit = 6,
  ): { count: number; toolName: string; code: string } | null {
    const rows = this.db
      .prepare(
        `SELECT tc.tool_name AS tool_name, tr.status AS status,
                COALESCE(tr.diagnostic_code, '') AS code
           FROM tool_results tr
           JOIN tool_calls tc ON tc.tool_call_id = tr.tool_call_id
          WHERE tc.task_id = ?
          ORDER BY tr.saved_at DESC, tr.rowid DESC
          LIMIT ?`,
      )
      .all(taskId, sampleLimit) as Array<{
      tool_name: string;
      status: string;
      code: string;
    }>;
    const newest = rows[0];
    // 失败与结果未知都算「没有取得成功」：同一工具同一错误码连续出现即计入熔断，
    // 但不把未知当成已执行完成（DL-103）。
    if (newest === undefined || newest.status === "success") {
      return null;
    }
    let count = 0;
    for (const row of rows) {
      if (
        row.status === "success" ||
        row.tool_name !== newest.tool_name ||
        row.code !== newest.code
      ) {
        break;
      }
      count += 1;
    }
    return {
      count,
      toolName: newest.tool_name,
      code: newest.code.length === 0 ? "UNKNOWN" : newest.code,
    };
  }

  appendTaskNote(input: {
    roleId: string;
    taskId: string;
    note: string;
    now?: string;
  }): TaskNoteRecord {
    const trimmed = input.note.trim();
    if (trimmed.length === 0) {
      throw new AppError(400, "TASK_NOTE_EMPTY", "任务进度笔记不能为空");
    }
    return this.db.transaction(() => {
      this.getTask(input.roleId, input.taskId);
      const noteId = randomUUID();
      const now = input.now ?? new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO task_notes (note_id, task_id, role_id, note, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(noteId, input.taskId, input.roleId, trimmed, now);
      return {
        noteId,
        taskId: input.taskId,
        roleId: input.roleId,
        note: trimmed,
        createdAt: now,
      };
    })();
  }

  listTaskNotes(roleId: string, taskId: string): TaskNoteRecord[] {
    this.getTask(roleId, taskId);
    const rows = this.db
      .prepare(
        "SELECT note_id, task_id, role_id, note, created_at FROM task_notes WHERE task_id = ? AND role_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(taskId, roleId) as Array<{
      note_id: string;
      task_id: string;
      role_id: string;
      note: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      noteId: row.note_id,
      taskId: row.task_id,
      roleId: row.role_id,
      note: row.note,
      createdAt: row.created_at,
    }));
  }

  createExecution(input: {
    roleId: string;
    windowId?: string | null;
    triggerType: ExecutionTriggerType;
    triggerMessageId?: string | null;
    stateVersionLoaded?: number | null;
  }): ExecutionRecord {
    return this.db.transaction(() => {
      this.assertRole(input.roleId);
      let windowId = input.windowId ?? null;
      if (windowId !== null) {
        this.getWindow(input.roleId, windowId);
      }
      if (input.triggerMessageId !== undefined && input.triggerMessageId !== null) {
        const message = this.db
          .prepare(
            "SELECT m.window_id FROM messages m JOIN windows w ON w.window_id = m.window_id WHERE m.message_id = ? AND w.role_id = ?",
          )
          .get(input.triggerMessageId, input.roleId) as
          | { window_id: string }
          | undefined;
        if (!message) {
          throw new InvalidExecutionReferenceError(
            "触发消息不属于该角色",
            { messageId: input.triggerMessageId },
          );
        }
        if (windowId !== null && windowId !== message.window_id) {
          throw new InvalidExecutionReferenceError(
            "触发消息与执行窗口不一致",
            { messageId: input.triggerMessageId, windowId },
          );
        }
        windowId = message.window_id;
      }
      const executionId = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO executions (execution_id, role_id, window_id, trigger_type, trigger_message_id, status, state_version_loaded, state_version_committed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          executionId,
          input.roleId,
          windowId,
          input.triggerType,
          input.triggerMessageId ?? null,
          "running",
          input.stateVersionLoaded ?? null,
          null,
          now,
          now,
        );
      return this.getExecution(input.roleId, executionId);
    })();
  }

  getExecution(roleId: string, executionId: string): ExecutionRecord {
    const row = this.db
      .prepare(
        "SELECT execution_id, role_id, window_id, trigger_type, trigger_message_id, status, state_version_loaded, state_version_committed, created_at, updated_at FROM executions WHERE execution_id = ? AND role_id = ?",
      )
      .get(executionId, roleId) as ExecutionRow | undefined;
    if (!row) {
      throw new ExecutionNotFoundError(executionId);
    }
    return mapExecution(row);
  }

  commitExecution(input: {
    roleId: string;
    executionId: string;
    stateVersionCommitted: number;
    status?: "completed" | "superseded" | "failed";
  }): ExecutionRecord {
    return this.db.transaction(() => {
      const current = this.getExecution(input.roleId, input.executionId);
      if (current.stateVersionCommitted !== null) {
        if (current.stateVersionCommitted === input.stateVersionCommitted) {
          return current;
        }
        throw new ExecutionAlreadyCommittedError(
          current.executionId,
          current.stateVersionCommitted,
          input.stateVersionCommitted,
        );
      }
      this.db
        .prepare(
          "UPDATE executions SET status = ?, state_version_committed = ?, updated_at = ? WHERE execution_id = ?",
        )
        .run(
          input.status ?? "completed",
          input.stateVersionCommitted,
          new Date().toISOString(),
          input.executionId,
        );
      return this.getExecution(input.roleId, input.executionId);
    })();
  }

  linkExecutionTask(input: {
    roleId: string;
    executionId: string;
    taskId: string;
    relation: ExecutionTaskRelation;
  }): ExecutionTaskRecord {
    return this.db.transaction(() => {
      this.getExecution(input.roleId, input.executionId);
      this.getTask(input.roleId, input.taskId);
      const existing = this.db
        .prepare(
          "SELECT execution_id, task_id, relation, created_at FROM execution_tasks WHERE execution_id = ? AND task_id = ?",
        )
        .get(input.executionId, input.taskId) as ExecutionTaskRow | undefined;
      if (existing) {
        if (existing.relation !== input.relation) {
          throw new ExecutionTaskConflictError(
            input.executionId,
            input.taskId,
            existing.relation,
          );
        }
        return mapExecutionTask(existing);
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO execution_tasks (execution_id, task_id, relation, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(input.executionId, input.taskId, input.relation, now);
      // 首轮模型调用发生在首个工具创建任务之前，关联建立时把该次执行主决策模型调用一并归属到原任务。
      if (input.relation === "initiates" || input.relation === "continues") {
        this.db
          .prepare(
            `UPDATE model_calls
                SET task_id = ?
              WHERE role_id = ?
                AND execution_id = ?
                AND task_id IS NULL
                AND call_kind = 'primary_decision'`,
          )
          .run(input.taskId, input.roleId, input.executionId);
      }
      return {
        executionId: input.executionId,
        taskId: input.taskId,
        relation: input.relation,
        createdAt: now,
      };
    })();
  }

  listExecutionTasks(
    roleId: string,
    executionId: string,
  ): ExecutionTaskRecord[] {
    this.getExecution(roleId, executionId);
    const rows = this.db
      .prepare(
        "SELECT et.execution_id, et.task_id, et.relation, et.created_at FROM execution_tasks et JOIN tasks t ON t.task_id = et.task_id WHERE et.execution_id = ? AND t.role_id = ? ORDER BY et.created_at ASC",
      )
      .all(executionId, roleId) as ExecutionTaskRow[];
    return rows.map(mapExecutionTask);
  }

  beginToolCall(input: {
    roleId: string;
    taskId: string;
    executionId: string;
    stepKey: string;
    toolName: string;
    args: Record<string, unknown>;
    effect?: "read" | "action";
    dialogueAction?: { occurrence: number; agreementSequences: readonly number[] };
  }): { toolCall: ToolCallRecord; duplicate: boolean } {
    return this.db.transaction(() => {
      const execution = this.getExecution(input.roleId, input.executionId);
      this.getTask(input.roleId, input.taskId);
      const linked = this.db
        .prepare(
          "SELECT 1 AS found FROM execution_tasks WHERE execution_id = ? AND task_id = ?",
        )
        .get(input.executionId, input.taskId) as
        | { found: number }
        | undefined;
      if (!linked) {
        throw new InvalidToolCallReferenceError(
          "执行与任务尚未建立关联",
          { executionId: input.executionId, taskId: input.taskId },
        );
      }
      const argsJson = canonicalJson(input.args);
      const existing = this.db
        .prepare(
          `SELECT t.tool_call_id, t.task_id, t.execution_id, t.step_key, t.tool_name, t.args_json, t.status, t.created_at, t.started_at, t.finished_at,
                  COALESCE((SELECT e.mode FROM tool_call_mode_events e WHERE e.tool_call_id = t.tool_call_id ORDER BY e.rowid DESC LIMIT 1), 'foreground') AS mode
             FROM tool_calls t WHERE t.execution_id = ? AND t.step_key = ?`,
        )
        .get(input.executionId, input.stepKey) as ToolCallRow | undefined;
      if (existing) {
        if (
          existing.task_id !== input.taskId ||
          existing.tool_name !== input.toolName ||
          existing.args_json !== argsJson
        ) {
          throw new ToolCallConflictError(input.executionId, input.stepKey);
        }
        return { toolCall: mapToolCall(existing), duplicate: true };
      }
      const trigger = input.dialogueAction && execution.windowId
        ? this.findDialogueActionTrigger(execution, input.taskId) : null;
      const occurrence = input.dialogueAction?.occurrence ?? 1;
      if (trigger !== null) {
        const original = this.db.prepare(`SELECT tool_call_id FROM tool_calls
          WHERE dialogue_scope_id = ? AND tool_name = ? AND dialogue_occurrence = ? AND args_json = ?`
        ).get(trigger.messageId, input.toolName, occurrence, argsJson) as { tool_call_id: string } | undefined;
        if (original) {
          return { toolCall: this.getToolCall(input.roleId, original.tool_call_id), duplicate: true };
        }
      }
      const toolCallId = randomUUID();
      const now = new Date().toISOString();
      const dialogueSource = trigger !== null
        ? this.dialogueActionSource(trigger.windowId, trigger.sequence, input.dialogueAction!.agreementSequences)
        : null;
      this.db
        .prepare(
          `INSERT INTO tool_calls (tool_call_id, task_id, execution_id, step_key, tool_name, args_json,
             status, created_at, effect, dialogue_scope_id, dialogue_occurrence, dialogue_source_json)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        )
        .run(
          toolCallId,
          input.taskId,
          input.executionId,
          input.stepKey,
          input.toolName,
          argsJson,
          now,
          input.effect ?? "unknown",
          trigger?.messageId ?? null,
          occurrence,
          dialogueSource,
        );
      this.db
        .prepare(
          "INSERT INTO tool_call_mode_events (event_id, tool_call_id, mode, changed_at) VALUES (?, ?, ?, ?)",
        )
        .run(randomUUID(), toolCallId, "foreground", now);
      return {
        toolCall: this.getToolCall(input.roleId, toolCallId),
        duplicate: false,
      };
    })();
  }

  private findDialogueActionTrigger(execution: ExecutionRecord, taskId: string): { messageId: string; sequence: number; windowId: string } | null {
    type Trigger = { messageId: string; sequence: number; windowId: string };
    const activeTurn = this.db.prepare(`SELECT message_id AS messageId, sequence, window_id AS windowId FROM messages
      WHERE window_id = ? AND sender = 'user' AND is_opening = 0
        AND (claimed_by_execution_id = ? OR message_id = ?) ORDER BY sequence DESC LIMIT 1`
    ).get(execution.windowId, execution.executionId, execution.triggerMessageId) as Trigger | undefined;
    if (activeTurn) return activeTurn;
    // 慢工具续行没有新消息，沿用原任务最近实际领到的用户原话。
    return (this.db.prepare(`SELECT m.message_id AS messageId, m.sequence, m.window_id AS windowId
      FROM execution_tasks et JOIN executions e ON e.execution_id = et.execution_id
      JOIN messages m ON m.window_id = e.window_id AND m.sender = 'user'
        AND (m.message_id = e.trigger_message_id OR m.claimed_by_execution_id = e.execution_id
          OR m.processed_by_execution_id = e.execution_id)
      WHERE et.task_id = ? AND e.role_id = ? ORDER BY e.created_at DESC, e.rowid DESC, m.sequence DESC LIMIT 1`
    ).get(taskId, execution.roleId) as Trigger | undefined) ?? null;
  }

  private dialogueActionSource(windowId: string, throughSequence: number, agreementSequences: readonly number[]): string {
    // 续行选择动作前已有的新消息已进入决策上下文，只拦住登记后又到达的来句。
    const { latestUserSequence } = this.db.prepare(`SELECT COALESCE(MAX(sequence), 0) AS latestUserSequence
      FROM messages WHERE window_id = ? AND sender = 'user' AND deleted_at IS NULL`).get(windowId) as { latestUserSequence: number };
    const rows = this.db.prepare(`SELECT message_id AS messageId, sequence, sender, channel, created_at AS occurredAt,
      CASE WHEN sequence = @throughSequence THEN content ELSE substr(content, 1, 1500) END AS content
      FROM messages WHERE window_id = @windowId AND deleted_at IS NULL
        AND sequence <= @throughSequence AND is_opening = 0 AND (sender = 'user' OR status IN ('completed', 'interrupted'))
        AND (sequence >= @recentFrom OR sequence IN (SELECT value FROM json_each(@agreement)))
      ORDER BY sequence DESC LIMIT 12`
    ).all({ windowId, throughSequence, recentFrom: throughSequence - 6, agreement: JSON.stringify(agreementSequences) }) as
      Array<{ sequence: number; content: string }>;
    return JSON.stringify(rows.reverse().map((row) => row.sequence === throughSequence ? {
      ...row, content: row.content.slice(0, 1500), contentHash: createHash("sha256").update(row.content).digest("hex"),
      guardAfterSequence: latestUserSequence,
    } : row));
  }

  /** 派发前核对对话仍停在本轮原话，避免连接准备期间有更正到达。 */
  isDialogueActionCurrent(roleId: string, toolCallId: string): boolean {
    const row = this.db.prepare(`SELECT CASE WHEN tc.dialogue_scope_id IS NULL THEN 1
      WHEN origin.message_id IS NULL OR origin.deleted_at IS NOT NULL THEN 0
      ELSE NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.window_id = origin.window_id
        AND newer.sender = 'user' AND newer.deleted_at IS NULL
        AND newer.sequence > COALESCE(json_extract(originRecord.value, '$.guardAfterSequence'), origin.sequence))
      END AS current, origin.content, json_extract(originRecord.value, '$.contentHash') AS contentHash
      FROM tool_calls tc JOIN executions e ON e.execution_id = tc.execution_id
      LEFT JOIN messages origin ON origin.message_id = tc.dialogue_scope_id
      LEFT JOIN json_each(tc.dialogue_source_json) originRecord ON json_extract(originRecord.value, '$.messageId') = origin.message_id
      WHERE e.role_id = ? AND tc.tool_call_id = ?`).get(roleId, toolCallId) as
      { current: number; content: string | null; contentHash: string | null } | undefined;
    return row?.current === 1 && (row.contentHash === null || (row.content !== null &&
      createHash("sha256").update(row.content).digest("hex") === row.contentHash));
  }

  getToolCall(roleId: string, toolCallId: string): ToolCallRecord {
    const row = this.db
      .prepare(
        `SELECT t.tool_call_id, t.task_id, t.execution_id, t.step_key, t.tool_name, t.args_json, t.status, t.created_at, t.started_at, t.finished_at,
                COALESCE((SELECT e.mode FROM tool_call_mode_events e WHERE e.tool_call_id = t.tool_call_id ORDER BY e.rowid DESC LIMIT 1), 'foreground') AS mode
           FROM tool_calls t JOIN executions x ON x.execution_id = t.execution_id
          WHERE t.tool_call_id = ? AND x.role_id = ?`,
      )
      .get(toolCallId, roleId) as ToolCallRow | undefined;
    if (!row) {
      throw new ToolCallNotFoundError(toolCallId);
    }
    return mapToolCall(row);
  }

  /**
   * 将模型侧调用编号解析为业务工具调用编号。
   * 模型看到的外部工具编号是提供方返回的 wire id，核查工具需要业务编号；
   * 同一执行内的映射随模型调用保存，未知引用返回 null。
   */
  resolveToolCallReference(input: {
    roleId: string;
    executionId: string;
    reference: string;
  }): string | null {
    const direct = this.db
      .prepare(
        `SELECT 1 FROM tool_calls t JOIN executions e ON e.execution_id = t.execution_id
          WHERE t.tool_call_id = ? AND e.role_id = ?`,
      )
      .get(input.reference, input.roleId);
    if (direct !== undefined) {
      return input.reference;
    }
    const rows = this.db
      .prepare(
        "SELECT raw_response_json FROM model_calls WHERE role_id = ? AND execution_id = ?",
      )
      .all(input.roleId, input.executionId) as Array<{
      raw_response_json: string | null;
    }>;
    for (const row of rows) {
      if (row.raw_response_json === null) {
        continue;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(row.raw_response_json);
      } catch {
        continue;
      }
      if (payload === null || typeof payload !== "object") {
        continue;
      }
      const mapping = (payload as { wireCallIds?: unknown }).wireCallIds;
      if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping)) {
        continue;
      }
      const mapped = (mapping as Record<string, unknown>)[input.reference];
      if (typeof mapped !== "string") {
        continue;
      }
      const exists = this.db
        .prepare(
          `SELECT 1 FROM tool_calls t JOIN executions e ON e.execution_id = t.execution_id
            WHERE t.tool_call_id = ? AND e.role_id = ?`,
        )
        .get(mapped, input.roleId);
      if (exists !== undefined) {
        return mapped;
      }
    }
    return null;
  }

  /** 核查时接受业务编号，或本次执行／同一原任务内能唯一定位的调用引用。 */
  resolveToolReconciliationReference(input: {
    roleId: string;
    executionId: string;
    taskId: string | null;
    reference: string;
    purpose: "target" | "verification";
  }): string | null {
    const { roleId, executionId, taskId, reference, purpose } = input;
    const params = { roleId, executionId, taskId, reference, purpose };
    const direct = this.db.prepare(`SELECT t.tool_call_id AS id FROM tool_calls t
      JOIN executions owner ON owner.execution_id = t.execution_id
      JOIN executions current ON current.execution_id = @executionId AND current.role_id = @roleId
      WHERE t.tool_call_id = @reference AND owner.role_id = @roleId
        AND (owner.window_id IS current.window_id OR t.task_id = @taskId)`
    ).get(params) as { id: string } | undefined;
    if (direct !== undefined) return direct.id;

    const aliases = this.db.prepare(`SELECT DISTINCT t.tool_call_id AS id FROM model_calls c
      JOIN json_each(CASE WHEN json_valid(c.raw_response_json) THEN json_extract(c.raw_response_json, '$.wireCallIds') END) wire
      JOIN tool_calls t ON t.tool_call_id = wire.value JOIN executions e ON e.execution_id = t.execution_id
      WHERE c.role_id = @roleId AND e.role_id = @roleId AND wire.key = @reference
        AND (c.execution_id = @executionId OR EXISTS (SELECT 1 FROM execution_tasks et
          WHERE et.execution_id = c.execution_id AND et.task_id = @taskId))
        AND (t.execution_id = @executionId OR t.task_id = @taskId)
      LIMIT 2`).all(params) as { id: string }[];
    if (aliases.length > 0) return aliases.length === 1 ? aliases[0]!.id : null;

    const named = this.db.prepare(`SELECT t.tool_call_id AS id FROM tool_calls t
      JOIN executions e ON e.execution_id = t.execution_id
      LEFT JOIN tool_results r ON r.tool_call_id = t.tool_call_id
      WHERE e.role_id = @roleId AND t.tool_name = @reference AND (t.execution_id = @executionId OR t.task_id = @taskId)
        AND ((@purpose = 'target' AND (t.status = 'unknown' OR r.previous_status = 'unknown'))
          OR (@purpose = 'verification' AND t.effect = 'read' AND t.status = 'success' AND r.status = 'success'))
      LIMIT 2`).all(params) as { id: string }[];
    return named.length === 1 ? named[0]!.id : null;
  }

  getToolReconciliationSource(roleId: string, toolCallId: string): {
    taskId: string;
    order: number;
    effect: "read" | "unknown" | "action";
    tracked: boolean;
  } | null {
    const row = this.db.prepare(`SELECT t.task_id AS taskId, t.rowid AS "order", t.effect,
      (t.effect = 'action' OR t.dialogue_scope_id IS NOT NULL) AS tracked
      FROM tool_calls t JOIN executions e ON e.execution_id = t.execution_id
      WHERE e.role_id = ? AND t.tool_call_id = ?`).get(roleId, toolCallId) as
      { taskId: string; order: number; effect: "read" | "unknown" | "action"; tracked: 0 | 1 } | undefined;
    return row ? { ...row, tracked: row.tracked === 1 } : null;
  }

  hasUnsettledDialogueAction(roleId: string, taskId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM tool_calls t JOIN executions e ON e.execution_id = t.execution_id
      WHERE e.role_id = ? AND t.task_id = ? AND t.status = 'unknown'
      AND (t.effect = 'action' OR t.dialogue_scope_id IS NOT NULL) LIMIT 1`).get(roleId, taskId) !== undefined;
  }

  listToolCalls(roleId: string, executionId: string): ToolCallRecord[] {    this.getExecution(roleId, executionId);
    const rows = this.db
      .prepare(
        `SELECT t.tool_call_id, t.task_id, t.execution_id, t.step_key, t.tool_name, t.args_json, t.status, t.created_at, t.started_at, t.finished_at,
                COALESCE((SELECT e.mode FROM tool_call_mode_events e WHERE e.tool_call_id = t.tool_call_id ORDER BY e.rowid DESC LIMIT 1), 'foreground') AS mode
           FROM tool_calls t WHERE t.execution_id = ? ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(executionId) as ToolCallRow[];
    return rows.map(mapToolCall);
  }

  listTaskToolCalls(roleId: string, taskId: string): ToolCallRecord[] {
    this.getTask(roleId, taskId);
    const rows = this.db
      .prepare(
        `SELECT t.tool_call_id, t.task_id, t.execution_id, t.step_key, t.tool_name, t.args_json, t.status, t.created_at, t.started_at, t.finished_at,
                COALESCE((SELECT e.mode FROM tool_call_mode_events e WHERE e.tool_call_id = t.tool_call_id ORDER BY e.rowid DESC LIMIT 1), 'foreground') AS mode
           FROM tool_calls t WHERE t.task_id = ? ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(taskId) as ToolCallRow[];
    return rows.map(mapToolCall);
  }

  markToolCallRunning(roleId: string, toolCallId: string): ToolCallRecord {
    return this.db.transaction(() => {
      const current = this.getToolCall(roleId, toolCallId);
      if (current.status === "running") {
        return current;
      }
      if (current.status !== "pending") {
        throw new ToolCallStatusConflictError(
          toolCallId,
          current.status,
          "running",
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE tool_calls SET status = ?, started_at = COALESCE(started_at, ?) WHERE tool_call_id = ?",
        )
        .run("running", now, toolCallId);
      return this.getToolCall(roleId, toolCallId);
    })();
  }

  finishToolCall(
    roleId: string,
    toolCallId: string,
    status: ToolResultStatus,
  ): ToolCallRecord {
    return this.db.transaction(() => {
      const current = this.getToolCall(roleId, toolCallId);
      if (current.status === status) {
        return current;
      }
      if (
        current.status === "success" ||
        current.status === "failed" ||
        current.status === "unknown"
      ) {
        throw new ToolCallStatusConflictError(
          toolCallId,
          current.status,
          status,
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE tool_calls SET status = ?, started_at = COALESCE(started_at, ?), finished_at = ? WHERE tool_call_id = ?",
        )
        .run(status, now, now, toolCallId);
      return this.getToolCall(roleId, toolCallId);
    })();
  }

  recoverInterruptedToolCalls(
    roleId: string,
    now = new Date().toISOString(),
    includedExecutionIds: readonly string[] = [],
  ): number {
    const included = includedExecutionIds.filter(
      (executionId) => executionId.length > 0,
    );
    const placeholders = included.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT tc.tool_call_id, tc.status
           FROM tool_calls tc JOIN executions e ON e.execution_id = tc.execution_id
          WHERE e.role_id = ? AND tc.status IN ('pending', 'running')
            AND (
              e.status NOT IN ('running', 'paused')
              ${included.length === 0 ? "" : `OR e.execution_id IN (${placeholders})`}
            )
            AND NOT EXISTS (
              SELECT 1 FROM tool_results tr WHERE tr.tool_call_id = tc.tool_call_id
            )
          ORDER BY tc.created_at ASC, tc.rowid ASC`,
      )
      .all(roleId, ...included) as Array<{
      tool_call_id: string;
      status: "pending" | "running";
    }>;
    let recovered = 0;
    for (const row of rows) {
      const dispatched = row.status === "running";
      const message = dispatched
        ? "进程中断，无法确认该调用是否已经执行及其结果"
        : "进程中断时该调用尚未派发";
      try {
        this.saveToolResult({
          roleId,
          toolCallId: row.tool_call_id,
          status: dispatched ? "unknown" : "failed",
          adaptedResult: { error: { code: "PROCESS_INTERRUPTED", message } },
          diagnosticCode: "PROCESS_INTERRUPTED",
          error: { code: "PROCESS_INTERRUPTED", message },
          now,
        });
        recovered += 1;
      } catch {
        // 单个调用的历史状态异常不应阻塞其他调用的恢复与任务续行。
      }
    }
    return recovered;
  }

  switchToolCallMode(input: {
    roleId: string;
    toolCallId: string;
    mode: ToolCallMode;
  }): ToolCallModeEventRecord {
    return this.db.transaction(() => {
      const current = this.getToolCall(input.roleId, input.toolCallId);
      if (current.mode === input.mode) {
        const existing = this.db
          .prepare(
            "SELECT event_id, tool_call_id, mode, changed_at FROM tool_call_mode_events WHERE tool_call_id = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(input.toolCallId) as ToolCallModeEventRow | undefined;
        if (existing) {
          return mapToolCallModeEvent(existing);
        }
      }
      const eventId = randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO tool_call_mode_events (event_id, tool_call_id, mode, changed_at) VALUES (?, ?, ?, ?)",
        )
        .run(eventId, input.toolCallId, input.mode, now);
      return {
        eventId,
        toolCallId: input.toolCallId,
        mode: input.mode,
        changedAt: now,
      };
    })();
  }

  listToolCallModeEvents(
    roleId: string,
    toolCallId: string,
  ): ToolCallModeEventRecord[] {
    this.getToolCall(roleId, toolCallId);
    const rows = this.db
      .prepare(
        "SELECT event_id, tool_call_id, mode, changed_at FROM tool_call_mode_events WHERE tool_call_id = ? ORDER BY rowid ASC",
      )
      .all(toolCallId) as ToolCallModeEventRow[];
    return rows.map(mapToolCallModeEvent);
  }

  saveToolResult(input: ToolResultInput): {
    result: ToolResultRecord;
    duplicate: boolean;
  } {
    return this.db.transaction(() => {
      const call = this.getToolCall(input.roleId, input.toolCallId);
      const reconcileOnly = input.requireReconciledFromUnknown === true;
      if (
        (input.status === "success" || input.status === "failed") &&
        !hasResultEvidence(input)
      ) {
        throw new ToolResultEvidenceRequiredError(input.toolCallId);
      }
      const existing = this.db
        .prepare(
          "SELECT tool_call_id, status, raw_response_json, adapted_result_json, diagnostic_code, error_json, saved_at, previous_status, previous_diagnostic_code, previous_raw_response_json, previous_adapted_result_json, previous_error_json, reconciled_at, reconciled_by_call_id FROM tool_results WHERE tool_call_id = ?",
        )
        .get(input.toolCallId) as ToolResultRow | undefined;
      if (reconcileOnly) {
        if (existing !== undefined && existing.status === input.status) {
          // 同一补录结论重复提交时保持幂等，不重写原记录。
          return { result: mapToolResult(existing), duplicate: true };
        }
        if (call.status !== "unknown") {
          if (existing !== undefined && existing.status !== "unknown") {
            throw new ToolResultConflictError(
              input.toolCallId,
              existing.status,
              input.status,
            );
          }
          throw new ToolCallStatusConflictError(
            input.toolCallId,
            call.status,
            input.status,
          );
        }
        if (existing !== undefined && existing.status !== "unknown") {
          throw new ToolResultConflictError(
            input.toolCallId,
            existing.status,
            input.status,
          );
        }
      }
      const now = input.now ?? new Date().toISOString();
      if (existing) {
        if (existing.status === input.status) {
          return { result: mapToolResult(existing), duplicate: true };
        }
        if (existing.status === "unknown" && input.status !== "unknown") {
          if (
            (call.status === "success" || call.status === "failed") &&
            call.status !== input.status
          ) {
            throw new ToolCallStatusConflictError(
              input.toolCallId,
              call.status,
              input.status,
            );
          }
          this.db
            .prepare(
              "UPDATE tool_results SET status = ?, raw_response_json = ?, adapted_result_json = ?, diagnostic_code = ?, error_json = ?, previous_status = 'unknown', previous_diagnostic_code = ?, previous_raw_response_json = ?, previous_adapted_result_json = ?, previous_error_json = ?, reconciled_at = ?, reconciled_by_call_id = ? WHERE tool_call_id = ?",
            )
            .run(
              input.status,
              stringifyOptional(input.rawResponse),
              stringifyOptional(input.adaptedResult),
              input.diagnosticCode ?? null,
              stringifyOptional(input.error),
              existing.diagnostic_code,
              existing.raw_response_json,
              existing.adapted_result_json,
              existing.error_json,
              now,
              input.reconciledByCallId ?? null,
              input.toolCallId,
            );
          this.db
            .prepare(
              "UPDATE tool_calls SET status = ?, started_at = COALESCE(started_at, ?), finished_at = COALESCE(finished_at, ?) WHERE tool_call_id = ?",
            )
            .run(input.status, now, now, input.toolCallId);
          registerToolResultEvidence(this.db, {
            roleId: input.roleId,
            toolCallId: input.toolCallId,
            ...(this.timeZone ? { timeZone: this.timeZone } : {}),
            now,
          });
          return {
            result: this.getToolResult(input.roleId, input.toolCallId),
            duplicate: false,
          };
        }
        throw new ToolResultConflictError(
          input.toolCallId,
          existing.status,
          input.status,
        );
      }
      const reconciledFromCall =
        call.status === "unknown" && input.status !== "unknown";
      if (
        !reconciledFromCall &&
        (call.status === "success" ||
          call.status === "failed" ||
          call.status === "unknown") &&
        call.status !== input.status
      ) {
        throw new ToolCallStatusConflictError(
          input.toolCallId,
          call.status,
          input.status,
        );
      }
      this.db
        .prepare(
          "INSERT INTO tool_results (tool_call_id, status, raw_response_json, adapted_result_json, diagnostic_code, error_json, saved_at, previous_status, reconciled_at, reconciled_by_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.toolCallId,
          input.status,
          stringifyOptional(input.rawResponse),
          stringifyOptional(input.adaptedResult),
          input.diagnosticCode ?? null,
          stringifyOptional(input.error),
          now,
          reconciledFromCall ? "unknown" : null,
          reconciledFromCall ? now : null,
          reconciledFromCall ? (input.reconciledByCallId ?? null) : null,
        );
      this.db
        .prepare(
          "UPDATE tool_calls SET status = ?, started_at = COALESCE(started_at, ?), finished_at = COALESCE(finished_at, ?) WHERE tool_call_id = ?",
        )
        .run(input.status, now, now, input.toolCallId);
      registerToolResultEvidence(this.db, {
        roleId: input.roleId,
        toolCallId: input.toolCallId,
        ...(this.timeZone ? { timeZone: this.timeZone } : {}),
        now,
      });
      return {
        result: this.getToolResult(input.roleId, input.toolCallId),
        duplicate: false,
      };
    })();
  }

  getToolResult(roleId: string, toolCallId: string): ToolResultRecord {
    this.getToolCall(roleId, toolCallId);
    const row = this.db
      .prepare(
        "SELECT tool_call_id, status, raw_response_json, adapted_result_json, diagnostic_code, error_json, saved_at, previous_status, previous_diagnostic_code, previous_raw_response_json, previous_adapted_result_json, previous_error_json, reconciled_at, reconciled_by_call_id FROM tool_results WHERE tool_call_id = ?",
      )
      .get(toolCallId) as ToolResultRow | undefined;
    if (!row) {
      throw new ToolResultNotFoundError(toolCallId);
    }
    return mapToolResult(row);
  }

  grantResourceContinuation(input: {
    roleId: string;
    taskId: string;
    resourceId: string;
  }): TaskResourceContinuationRecord {
    return this.db.transaction(() => {
      this.getTask(input.roleId, input.taskId);
      const existing = this.db
        .prepare(
          "SELECT task_id, resource_id, granted_at, ended_at FROM task_resource_continuations WHERE task_id = ? AND resource_id = ?",
        )
        .get(input.taskId, input.resourceId) as
        | TaskResourceContinuationRow
        | undefined;
      const now = new Date().toISOString();
      if (existing) {
        if (existing.ended_at === null) {
          return mapTaskResourceContinuation(existing);
        }
        this.db
          .prepare(
            "UPDATE task_resource_continuations SET granted_at = ?, ended_at = NULL WHERE task_id = ? AND resource_id = ?",
          )
          .run(now, input.taskId, input.resourceId);
        return {
          taskId: input.taskId,
          resourceId: input.resourceId,
          grantedAt: now,
          endedAt: null,
        };
      }
      this.db
        .prepare(
          "INSERT INTO task_resource_continuations (task_id, resource_id, granted_at, ended_at) VALUES (?, ?, ?, ?)",
        )
        .run(input.taskId, input.resourceId, now, null);
      return {
        taskId: input.taskId,
        resourceId: input.resourceId,
        grantedAt: now,
        endedAt: null,
      };
    })();
  }

  endResourceContinuation(input: {
    roleId: string;
    taskId: string;
    resourceId: string;
  }): boolean {
    return this.db.transaction(() => {
      this.getTask(input.roleId, input.taskId);
      const result = this.db
        .prepare(
          "UPDATE task_resource_continuations SET ended_at = ? WHERE task_id = ? AND resource_id = ? AND ended_at IS NULL",
        )
        .run(new Date().toISOString(), input.taskId, input.resourceId);
      return result.changes > 0;
    })();
  }

  endOpenResourceContinuationsForTerminalTasks(
    roleId: string,
    now = new Date().toISOString(),
  ): number {
    return this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE task_resource_continuations
              SET ended_at = ?
            WHERE ended_at IS NULL
              AND EXISTS (
                SELECT 1 FROM tasks t
                 WHERE t.task_id = task_resource_continuations.task_id
                   AND t.role_id = ? AND t.status IN ('completed', 'failed')
                   AND task_resource_continuations.granted_at < t.updated_at
              )`,
        )
        .run(now, roleId);
      return result.changes;
    })();
  }

  /**
   * 仍未结束的任务链对该资源的占用（DL-71／DL-73、283 R03）。
   *
   * active／paused 任务算占用；已终结任务若仍留着开启的续用记录，并且确实
   * 发出过工具调用（结果可能晚到或连接仍在收尾），也继续算占用，直到结算
   * 与收尾完成关闭记录。没有工具调用的终态残留记录不拦修改，由启动恢复或
   * 终结流程清理。
   */
  listOpenResourceContinuations(
    resourceId: string,
  ): Array<{ taskId: string; taskStatus: TaskStatus }> {
    const rows = this.db
      .prepare(
        `SELECT c.task_id AS task_id, t.status AS task_status
           FROM task_resource_continuations c
           JOIN tasks t ON t.task_id = c.task_id
          WHERE c.resource_id = ? AND c.ended_at IS NULL
            AND (
              t.status IN ('active', 'paused')
              OR EXISTS (
                SELECT 1 FROM tool_calls tc WHERE tc.task_id = c.task_id
              )
            )
          ORDER BY c.granted_at ASC, c.task_id ASC`,
      )
      .all(resourceId) as Array<{ task_id: string; task_status: TaskStatus }>;
    return rows.map((row) => ({
      taskId: row.task_id,
      taskStatus: row.task_status,
    }));
  }

  /** 任务是否还有已发出但未结算的工具调用；终结后要等它们结算再释放资源。 */
  hasUnsettledToolCalls(roleId: string, taskId: string): boolean {
    this.getTask(roleId, taskId);
    const row = this.db
      .prepare(
        `SELECT 1 AS found
           FROM tool_calls tc
          WHERE tc.task_id = ? AND tc.status IN ('pending', 'running')
            AND NOT EXISTS (
              SELECT 1 FROM tool_results tr
               WHERE tr.tool_call_id = tc.tool_call_id
            )
          LIMIT 1`,
      )
      .get(taskId) as { found: number } | undefined;
    return row !== undefined;
  }

  listResourceContinuations(
    roleId: string,
    taskId: string,
  ): TaskResourceContinuationRecord[] {
    this.getTask(roleId, taskId);
    const rows = this.db
      .prepare(
        "SELECT task_id, resource_id, granted_at, ended_at FROM task_resource_continuations WHERE task_id = ? ORDER BY granted_at ASC, resource_id ASC",
      )
      .all(taskId) as TaskResourceContinuationRow[];
    return rows.map(mapTaskResourceContinuation);
  }

  private assertRole(roleId: string): void {
    if (!this.hasRole(roleId)) {
      throw new RoleNotFoundError(roleId);
    }
  }

  close(): void {
    this.db.close();
  }
}

function mapRole(row: RoleRow): RoleRecord {
  return {
    roleId: row.role_id,
    builtinKey: row.builtin_key,
    isBuiltin: isAdminSeat(row.builtin_key),
    displayName: row.display_name,
    bioText: row.bio_text,
    definition: {
      text: row.definition_text,
      payload: JSON.parse(row.definition_payload_json) as Record<
        string,
        unknown
      >,
    },
    definitionRevision: row.definition_revision,
    state: JSON.parse(row.state_json) as Record<string, unknown>,
    stateVersion: row.state_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWindow(
  row: WindowRow,
  rolePreset?: ImportedDialoguePreset | null,
): WindowRecord {
  return {
    windowId: row.window_id,
    roleId: row.role_id,
    kind: row.kind,
    source: row.source,
    dialogueMode: row.dialogue_mode,
    storyAutoContinue: row.story_auto_continue === 1,
    sceneLedgerEnabled:
      row.scene_ledger_enabled === null
        ? null
        : row.scene_ledger_enabled === 1,
    dialoguePreset:
      rolePreset !== undefined
        ? rolePreset
        : effectiveDialoguePreset(readWindowDialoguePreset(row.dialogue_preset_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    ...(row.delivered_receipt ? { deliveredReceipt: row.delivered_receipt } : {}),
    messageId: row.message_id,
    windowId: row.window_id,
    sender: row.sender,
    content: row.content,
    sourcePlatform: row.source_platform,
    channel: row.channel,
    status: row.status,
    sequence: row.sequence,
    submissionId: row.submission_id,
    ...(row.is_opening === 1 ? { isOpening: true } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRoleBinding(row: RoleBindingRow): RoleBindingRecord {
  return {
    roleId: row.role_id,
    capability: row.capability,
    resourceId: row.resource_id,
    modelName: row.model_name,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function emptyTaskUsage(): TaskUsageSummary {
  return {
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    callCount: 0,
    missingUsageCalls: 0,
  };
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function accumulateTaskUsage(
  target: TaskUsageSummary,
  usageJson: string | null,
): void {
  target.callCount += 1;
  if (usageJson === null) {
    target.missingUsageCalls += 1;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(usageJson) as unknown;
  } catch {
    target.missingUsageCalls += 1;
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    target.missingUsageCalls += 1;
    return;
  }
  const usage = parsed as ModelUsage;
  const hasInput = isFiniteNonNegativeNumber(usage.inputTokens);
  const hasOutput = isFiniteNonNegativeNumber(usage.outputTokens);
  if (!hasInput && !hasOutput) {
    target.missingUsageCalls += 1;
    return;
  }
  const inputTokens = hasInput ? usage.inputTokens! : 0;
  const outputTokens = hasOutput ? usage.outputTokens! : 0;
  const rawCached = isFiniteNonNegativeNumber(usage.cachedTokens)
    ? usage.cachedTokens!
    : 0;
  const cachedTokens = hasInput ? Math.min(rawCached, inputTokens) : rawCached;
  target.inputTokens += inputTokens;
  target.cachedTokens += cachedTokens;
  target.outputTokens += outputTokens;
}

function mapTask(row: TaskRow, usage = emptyTaskUsage()): TaskRecord {
  return {
    taskId: row.task_id,
    roleId: row.role_id,
    goal: row.goal,
    status: row.status,
    endReason: row.end_reason,
    origin: row.origin,
    initiatorExecutionId: row.initiator_execution_id,
    continuable: row.continuable === 1,
    waitReason: row.wait_reason,
    consecutiveFailures: row.consecutive_failures,
    consecutiveNoProgress: row.consecutive_no_progress,
    usage,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapExecution(row: ExecutionRow): ExecutionRecord {
  return {
    executionId: row.execution_id,
    roleId: row.role_id,
    windowId: row.window_id,
    triggerType: row.trigger_type,
    triggerMessageId: row.trigger_message_id,
    status: row.status,
    stateVersionLoaded: row.state_version_loaded,
    stateVersionCommitted: row.state_version_committed,
    decisionRound: row.decision_round,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapExecutionTask(row: ExecutionTaskRow): ExecutionTaskRecord {
  return {
    executionId: row.execution_id,
    taskId: row.task_id,
    relation: row.relation,
    createdAt: row.created_at,
  };
}

function mapToolCall(row: ToolCallRow): ToolCallRecord {
  return {
    toolCallId: row.tool_call_id,
    taskId: row.task_id,
    executionId: row.execution_id,
    stepKey: row.step_key,
    toolName: row.tool_name,
    args: JSON.parse(row.args_json) as Record<string, unknown>,
    status: row.status,
    mode: row.mode,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapToolCallModeEvent(
  row: ToolCallModeEventRow,
): ToolCallModeEventRecord {
  return {
    eventId: row.event_id,
    toolCallId: row.tool_call_id,
    mode: row.mode,
    changedAt: row.changed_at,
  };
}

function mapToolResult(row: ToolResultRow): ToolResultRecord {
  return {
    toolCallId: row.tool_call_id,
    status: row.status,
    rawResponse:
      row.raw_response_json === null
        ? null
        : (JSON.parse(row.raw_response_json) as unknown),
    adaptedResult:
      row.adapted_result_json === null
        ? null
        : (JSON.parse(row.adapted_result_json) as unknown),
    diagnosticCode: row.diagnostic_code,
    error:
      row.error_json === null ? null : (JSON.parse(row.error_json) as unknown),
    savedAt: row.saved_at,
    previousStatus: row.previous_status,
    previousDiagnosticCode: row.previous_diagnostic_code,
    previousRawResponse:
      row.previous_raw_response_json === null
        ? null
        : (JSON.parse(row.previous_raw_response_json) as unknown),
    previousAdaptedResult:
      row.previous_adapted_result_json === null
        ? null
        : (JSON.parse(row.previous_adapted_result_json) as unknown),
    previousError:
      row.previous_error_json === null
        ? null
        : (JSON.parse(row.previous_error_json) as unknown),
    reconciledAt: row.reconciled_at,
    reconciledByCallId: row.reconciled_by_call_id,
  };
}

function mapTaskResourceContinuation(
  row: TaskResourceContinuationRow,
): TaskResourceContinuationRecord {
  return {
    taskId: row.task_id,
    resourceId: row.resource_id,
    grantedAt: row.granted_at,
    endedAt: row.ended_at,
  };
}

function hasResultEvidence(input: ToolResultInput): boolean {
  return (
    input.rawResponse !== undefined ||
    input.adaptedResult !== undefined ||
    input.error !== undefined
  );
}

function stringifyOptional(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value) ?? null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function attachmentFilterClause(filter: AttachmentHistoryFilter | undefined): string {
  if (filter === undefined || filter === "all") {
    return "";
  }
  const condition =
    filter === "image"
      ? "ma.kind = 'image'"
      : filter === "document"
        ? "ma.kind IN ('document', 'other')"
        : "ma.sender = 'assistant'";
  return `AND EXISTS (
    SELECT 1 FROM message_attachments ma
    WHERE ma.message_id = m.message_id AND ma.status = 'committed' AND ${condition}
  )`;
}
