export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class PiAdminSeatRequiredError extends AppError {
  constructor() {
    super(403, "PI_ADMIN_SEAT_REQUIRED", "仅主角色席位可使用内置工程工具");
  }
}

export class InvalidRoleIdError extends AppError {
  constructor() {
    super(400, "INVALID_ROLE_ID", "roleId 格式不正确");
  }
}

export class RoleNotFoundError extends AppError {
  constructor(roleId: string) {
    super(404, "ROLE_NOT_FOUND", "角色不存在", { roleId });
  }
}

export class RoleNotReadyError extends AppError {
  constructor(roleId: string, status: string) {
    super(409, "ROLE_NOT_READY", "角色尚未初始化完成", { roleId, status });
  }
}

export class RevisionConflictError extends AppError {
  constructor(expected: number, actual: number) {
    super(409, "REVISION_CONFLICT", "角色设定修订号已变化", {
      expected,
      actual,
    });
  }
}

export class StateVersionConflictError extends AppError {
  constructor(expected: number, actual: number) {
    super(409, "STATE_VERSION_CONFLICT", "角色状态版本已变化", {
      expected,
      actual,
    });
  }
}

export class WindowNotFoundError extends AppError {
  constructor(windowId: string) {
    super(404, "WINDOW_NOT_FOUND", "对话窗口不存在", { windowId });
  }
}

/**
 * DL-04/DL-05：自主活动等系统保留来源窗口只能由调度器经存储层操作，
 * 外部创建、演出设置与故事推进等直接对话能力一律拒绝。
 */
export class WindowSourceReservedError extends AppError {
  constructor(source: string) {
    super(400, "WINDOW_SOURCE_RESERVED", "对话窗口来源为系统保留值", { source });
  }
}

export class MessageNotFoundError extends AppError {
  constructor(windowId: string, messageId: string) {
    super(404, "MESSAGE_NOT_FOUND", "消息不存在", { windowId, messageId });
  }
}

export class SubmissionConflictError extends AppError {
  constructor(windowId: string, submissionId: string) {
    super(409, "SUBMISSION_CONFLICT", "同一提交编号对应了不同消息内容", {
      windowId,
      submissionId,
    });
  }
}

/** DL-203：故事自动推进只在故事模式可触发；普通对话窗口拒绝空输入续写。 */
export class StoryModeRequiredError extends AppError {
  constructor(windowId: string) {
    super(409, "STORY_MODE_REQUIRED", "仅故事模式支持故事自动推进", {
      windowId,
    });
  }
}

/** DL-203：故事模式未开启自动推进时，空输入续写入口不可用。 */
export class StoryAutoContinueDisabledError extends AppError {
  constructor(windowId: string) {
    super(409, "STORY_AUTO_CONTINUE_DISABLED", "故事自动推进未开启", {
      windowId,
    });
  }
}

export class RoleInitializationError extends AppError {
  constructor(roleId: string, status: string) {
    super(500, "ROLE_INITIALIZATION_FAILED", "角色初始化失败", {
      roleId,
      status,
    });
  }
}

export class StorageError extends AppError {
  constructor(message: string, details?: unknown) {
    super(500, "STORAGE_ERROR", message, details);
  }
}

export class SchemaMigrationError extends AppError {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(500, "SCHEMA_MIGRATION_FAILED", `SCHEMA_MIGRATION_FAILED:${reason}`, {
      reason,
    });
  }
}

export class FtsUnavailableError extends AppError {
  constructor() {
    super(500, "FTS5_UNAVAILABLE", "当前运行环境缺少 FTS5 trigram 支持");
  }
}

export class ModelCredentialUnavailableError extends AppError {
  constructor(reference: string, message = "模型凭据引用无法读取") {
    super(500, "MODEL_CREDENTIAL_UNAVAILABLE", message, {
      reference,
    });
  }
}

/**
 * 出站模型请求的失败阶段：
 * `headers`＝建连与响应头阶段（含已拿到响应头的 HTTP 状态错误），
 * `stream`＝响应头已到、读取流正文阶段。
 */
export type ModelRequestFailurePhase = "headers" | "stream";

/**
 * 出站诊断的安全字段。只允许放白名单内的结构化值：
 * 不包含凭据、请求正文、完整 URL 或原始异常文本。
 */
export interface ModelRequestFailureDetails {
  /** 既有失败原因语义（如 `invalid_api_key`、`http_500`、异常 name）。 */
  reason?: string;
  phase?: ModelRequestFailurePhase;
  /** 已收到响应头时记录 HTTP 状态。 */
  status?: number;
  /** 白名单内的底层网络 `cause.code`，如 `UND_ERR_CONNECT_TIMEOUT`。 */
  causeCode?: string;
}

export class ModelRequestFailedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "MODEL_REQUEST_FAILED", message, details);
  }
}

export class ModelToolArgumentsError extends AppError {
  constructor(toolName: string) {
    super(502, "MODEL_TOOL_ARGUMENTS_INVALID", "模型工具参数无法解析", {
      toolName,
    });
  }
}

export class ModelListIncompatibleError extends AppError {
  constructor(reason: string) {
    super(502, "MODEL_LIST_INCOMPATIBLE", "模型列表响应格式不兼容", {
      reason,
    });
  }
}

export class ModelRequestTimeoutError extends AppError {
  constructor(timeoutMs: number, phase?: ModelRequestFailurePhase) {
    super(504, "MODEL_REQUEST_TIMEOUT", "模型服务请求超时", {
      timeoutMs,
      ...(phase === undefined ? {} : { phase }),
    });
  }
}

export class ModelRedirectBlockedError extends AppError {
  constructor(status: number) {
    super(502, "MODEL_REDIRECT_BLOCKED", "模型服务返回重定向，已拒绝跟随", {
      status,
    });
  }
}

export class ResourceCredentialConflictError extends AppError {
  constructor() {
    super(
      400,
      "RESOURCE_CREDENTIAL_CONFLICT",
      "不能同时保存直填密钥和 credentialRef 引用",
    );
  }
}

/**
 * 服务地址跨站点或协议变更后，已存凭据不能继续沿用：
 * 旧密钥或旧引用会被发送到新服务，必须由用户重新确认。
 */
export class ResourceCredentialStaleError extends AppError {
  constructor(detail: { from: string; to: string }, message?: string) {
    super(
      400,
      "RESOURCE_CREDENTIAL_STALE",
      message ?? "服务地址已更换，请重新确认凭据：填写新密钥，或把 credentialRef 换成新的引用",
      detail,
    );
  }
}

export class SkillNotFoundError extends AppError {
  constructor(name: string) {
    super(404, "SKILL_NOT_FOUND", "Skill 不存在", { name });
  }
}

export class SkillFileInvalidError extends AppError {
  constructor(name: string, relativePath: string) {
    super(400, "SKILL_FILE_INVALID", "Skill 文件路径不合法或不可读", {
      name,
      relativePath,
    });
  }
}

export class ModelBindingMissingError extends AppError {
  constructor(roleId: string, capability: string) {
    super(500, "MODEL_BINDING_MISSING", "角色没有可用的模型绑定", {
      roleId,
      capability,
    });
  }
}

export class ResourceNotFoundError extends AppError {
  constructor(resourceId: string) {
    super(404, "RESOURCE_NOT_FOUND", "资源不存在", { resourceId });
  }
}

export class InvalidResourceConfigError extends AppError {
  constructor(kind: string, issues: unknown) {
    super(400, "INVALID_RESOURCE_CONFIG", "资源配置结构不正确", {
      kind,
      issues,
    });
  }
}

export class ResourceKindMismatchError extends AppError {
  constructor(capability: string, expectedKind: string, actualKind: string) {
    super(400, "RESOURCE_KIND_MISMATCH", "角色能力与资源类型不匹配", {
      capability,
      expectedKind,
      actualKind,
    });
  }
}

/** 资源仍被角色选择或未结束任务链占用，删除／修改／全局关闭被拒绝。 */
export interface ResourceReferenceDetail {
  roleId: string | null;
  roomId?: string;
  roomName?: string;
  capability: string | null;
  bindingEnabled: boolean | null;
  /** role_binding：角色仍选择该资源；task_chain：任务链仍占用；
   * inflight_call：目标服务上仍有在途模型调用（283 §8 R01）。 */
  reason: "ROLE_BINDING" | "TASK_CHAIN" | "INFLIGHT_CALL" | "ROOM_DIRECTOR" | "STORY";
  storyTitle?: string;
  taskId?: string;
  taskStatus?: string;
}

export class ResourceInUseError extends AppError {
  constructor(
    resourceId: string,
    action: "UPDATE" | "DISABLE" | "DELETE",
    references: readonly ResourceReferenceDetail[],
  ) {
    super(409, "RESOURCE_IN_USE", references.some(ref => ref.reason === "STORY")
      ? "互动故事仍在使用这项服务，请先在故事或创作草稿中更换。"
      : references.some(ref => ref.reason === "ROOM_DIRECTOR")
      ? "资源仍被群聊导演使用，请先在群聊中更换导演或切回自动选择" : "资源仍被角色或未结束任务链使用", {
      resourceId,
      action,
      references,
    });
  }
}

/** 资源正在维护：相关绑定变更、恢复活动与新调用领取需要等待维护结束。 */
export class ResourceMaintenanceError extends AppError {
  constructor(resourceId: string, action: string) {
    super(409, "RESOURCE_MAINTENANCE", "资源正在维护，请等待本次操作结束后重试", {
      resourceId,
      action,
    });
  }
}

/** 绑定整表替换时的乐观并发保护：调用方持有的版本已过期。 */
export class BindingRevisionConflictError extends AppError {
  constructor(roleId: string, expected: string, actual: string) {
    super(409, "BINDING_REVISION_CONFLICT", "绑定已被其他编辑更新，请重新读取后再保存", {
      roleId,
      expected,
      actual,
    });
  }
}

export class InvalidBindingError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "INVALID_BINDING", message, details);
  }
}

export class BindingConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, "BINDING_CONFLICT", message, details);
  }
}

export class TaskNotFoundError extends AppError {
  constructor(taskId: string) {
    super(404, "TASK_NOT_FOUND", "任务不存在", { taskId });
  }
}

export class TaskStateConflictError extends AppError {
  constructor(taskId: string, status: string, requested: string) {
    super(409, "TASK_STATE_CONFLICT", "任务已结束，不能再次结束", {
      taskId,
      status,
      requested,
    });
  }
}

export class ExecutionNotFoundError extends AppError {
  constructor(executionId: string) {
    super(404, "EXECUTION_NOT_FOUND", "执行不存在", { executionId });
  }
}

export class InvalidExecutionReferenceError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "INVALID_EXECUTION_REFERENCE", message, details);
  }
}

export class ExecutionAlreadyCommittedError extends AppError {
  constructor(executionId: string, committed: number, requested: number) {
    super(409, "EXECUTION_ALREADY_COMMITTED", "执行已提交过不同状态版本", {
      executionId,
      committed,
      requested,
    });
  }
}

export class ExecutionTaskConflictError extends AppError {
  constructor(executionId: string, taskId: string, current: string) {
    super(409, "EXECUTION_TASK_CONFLICT", "执行与任务已有不同的关联类型", {
      executionId,
      taskId,
      current,
    });
  }
}

export class InvalidToolCallReferenceError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "INVALID_TOOL_CALL_REFERENCE", message, details);
  }
}

export class ToolCallNotFoundError extends AppError {
  constructor(toolCallId: string) {
    super(404, "TOOL_CALL_NOT_FOUND", "工具调用不存在", { toolCallId });
  }
}

export class ToolCallConflictError extends AppError {
  constructor(executionId: string, stepKey: string) {
    super(409, "TOOL_CALL_CONFLICT", "同一执行内的步骤对应了不同的工具调用", {
      executionId,
      stepKey,
    });
  }
}

export class ToolCallStatusConflictError extends AppError {
  constructor(toolCallId: string, status: string, requested: string) {
    super(409, "TOOL_CALL_STATUS_CONFLICT", "工具调用状态不允许该变更", {
      toolCallId,
      status,
      requested,
    });
  }
}

export class ToolResultNotFoundError extends AppError {
  constructor(toolCallId: string) {
    super(404, "TOOL_RESULT_NOT_FOUND", "工具结果尚未保存", { toolCallId });
  }
}

export class ToolResultEvidenceRequiredError extends AppError {
  constructor(toolCallId: string) {
    super(
      400,
      "TOOL_RESULT_EVIDENCE_REQUIRED",
      "补录确定结果必须提供结果记录或核查依据",
      { toolCallId },
    );
  }
}

export class MemoryBatchConflictError extends AppError {
  constructor(roleId: string) {
    super(409, "MEMORY_BATCH_CONFLICT", "该角色已有运行中的记忆整理批次", {
      roleId,
    });
  }
}

export class MemoryEventNotFoundError extends AppError {
  constructor(eventId: string) {
    super(404, "MEMORY_EVENT_NOT_FOUND", "记忆事件不存在", { eventId });
  }
}

export class MemoryVersionConflictError extends AppError {
  constructor(eventId: string, expected: number, actual: number) {
    super(409, "MEMORY_VERSION_CONFLICT", "记忆版本已变化", {
      eventId,
      expected,
      actual,
    });
  }
}

export class MemoryOperationInvalidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(500, "MEMORY_OPERATION_INVALID", message, details);
  }
}

export class InvalidMemoryCorrectionError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "INVALID_MEMORY_CORRECTION", message, details);
  }
}

export class MemorySummaryNotFoundError extends AppError {
  constructor(summaryId: string) {
    super(404, "MEMORY_SUMMARY_NOT_FOUND", "日常摘要不存在", { summaryId });
  }
}

export class MemoryQueryFailedError extends AppError {
  constructor(details?: unknown) {
    super(500, "MEMORY_QUERY_FAILED", "记忆检索执行失败", details);
  }
}

export class DiaryNotFoundError extends AppError {
  constructor(diaryId: string) {
    super(404, "DIARY_NOT_FOUND", "日记不存在", { diaryId });
  }
}

export class DiaryFileMissingError extends AppError {
  constructor(diaryId: string) {
    super(500, "DIARY_FILE_MISSING", "日记文件不存在或不可读", { diaryId });
  }
}

export class ToolResultConflictError extends AppError {
  constructor(toolCallId: string, status: string, requested: string) {
    super(409, "TOOL_RESULT_CONFLICT", "工具结果已按不同状态保存", {
      toolCallId,
      status,
      requested,
    });
  }
}

export class ExecutionNotRunningError extends AppError {
  constructor(executionId: string, status: string) {
    super(409, "EXECUTION_NOT_RUNNING", "执行已不能接受新的决策结果", {
      executionId,
      status,
    });
  }
}

export class TaskEndedError extends AppError {
  constructor(taskId: string, status: string) {
    super(409, "TASK_ENDED", "任务已结束，不能发起新的模型或工具调用", {
      taskId,
      status,
    });
  }
}

export class ExecutionSupersededError extends AppError {
  constructor(executionId: string) {
    super(409, "EXECUTION_SUPERSEDED", "执行已被同一窗口的新消息替代", {
      executionId,
    });
  }
}

export class ToolBackgroundedError extends AppError {
  constructor(
    readonly toolCallId: string,
    readonly taskId: string | null,
    readonly windowId: string | null,
  ) {
    super(
      202,
      "TOOL_BACKGROUNDED",
      "工具调用超过前台等待窗口，已转入后台继续执行",
      { toolCallId, taskId, windowId },
    );
  }
}

export class SseCursorInvalidError extends AppError {
  constructor(after: unknown) {
    super(400, "SSE_CURSOR_INVALID", "补读游标不是本窗口的有效事件编号", {
      after,
    });
  }
}

export class AutonomyBudgetExhaustedError extends AppError {
  constructor(roleId: string, dailyLimit: number, usedPoints: number) {
    super(
      409,
      "AUTONOMY_BUDGET_EXHAUSTED",
      "自主活动额度已用尽",
      { roleId, dailyLimit, usedPoints },
    );
  }
}

export class InputStateInvalidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "INPUT_STATE_INVALID", message, details);
  }
}

export class MessageSegmentNotFoundError extends AppError {
  constructor(windowId: string, segmentId: string) {
    super(404, "MESSAGE_SEGMENT_NOT_FOUND", "消息句段不存在", {
      windowId,
      segmentId,
    });
  }
}

export class TtsServiceUnavailableError extends AppError {
  constructor(baseUrl: string) {
    super(503, "TTS_SERVICE_UNAVAILABLE", "无法连接语音服务", { baseUrl });
  }
}

export class TtsTimeoutError extends AppError {
  constructor() {
    super(504, "TTS_TIMEOUT", "语音合成超时");
  }
}

export class TtsCanceledError extends AppError {
  constructor() {
    super(499, "TTS_CANCELED", "语音合成已取消");
  }
}

export class TtsSynthesisFailedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "TTS_SYNTHESIS_FAILED", message, details);
  }
}

export class TtsProbeFailedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "TTS_PROBE_FAILED", message, details);
  }
}

export class TtsVoiceUnavailableError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, "TTS_VOICE_UNAVAILABLE", message, details);
  }
}

export class VoiceReferenceNotFoundError extends AppError {
  constructor(assetId: string) {
    super(404, "VOICE_REFERENCE_NOT_FOUND", "参考音频不存在", { assetId });
  }
}

export class VoiceReferenceInUseError extends AppError {
  constructor(assetId: string) {
    super(409, "VOICE_REFERENCE_IN_USE", "参考音频正在使用，不能删除", {
      assetId,
    });
  }
}

export class TtsProtocolInvalidError extends AppError {
  constructor(message: string) {
    super(502, "TTS_PROTOCOL_INVALID", message);
  }
}

export class InvalidVoiceServiceConfigError extends AppError {
  constructor(details?: unknown) {
    super(400, "INVALID_VOICE_SERVICE_CONFIG", "语音服务配置结构不正确", {
      details,
    });
  }
}

export class VoiceServiceNotFoundError extends AppError {
  constructor(serviceId: string) {
    super(404, "VOICE_SERVICE_NOT_FOUND", "语音服务不存在", { serviceId });
  }
}

export class VoiceServiceDisabledError extends AppError {
  constructor(serviceId: string) {
    super(409, "VOICE_SERVICE_DISABLED", "语音服务已停用，请先启用或换一个服务", {
      serviceId,
    });
  }
}

export class SceneImageTaskNotFoundError extends AppError {
  constructor(windowId: string, taskId: string) {
    super(404, "SCENE_IMAGE_TASK_NOT_FOUND", "过场图任务不存在", {
      windowId,
      taskId,
    });
  }
}

export class SceneImageAnchorInvalidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, "SCENE_IMAGE_ANCHOR_INVALID", message, details);
  }
}

export class SceneImageSegmentsMissingError extends AppError {
  constructor(messageId: string) {
    super(409, "SCENE_IMAGE_SEGMENTS_MISSING", "目标回复没有可用的句段", {
      messageId,
    });
  }
}

export class SceneImagePlanInvalidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(500, "SCENE_IMAGE_PLAN_INVALID", message, details);
  }
}

export class SceneImageGenerationFailedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "SCENE_IMAGE_GENERATION_FAILED", message, details);
  }
}

export class SceneImageServiceChangedError extends AppError {
  constructor(from: string, to: string) {
    super(
      409,
      "SCENE_IMAGE_SERVICE_CHANGED",
      "生图服务地址已更改，请重新发起过场图任务",
      { from, to },
    );
  }
}

export class SceneImageGenerationTimeoutError extends AppError {
  constructor(timeoutMs: number) {
    super(504, "SCENE_IMAGE_GENERATION_TIMEOUT", "过场图生成超时", {
      timeoutMs,
    });
  }
}

export class SceneImagePlannerUnavailableError extends AppError {
  constructor(message = "没有可用的对话模型，无法规划过场图") {
    super(503, "SCENE_IMAGE_PLANNER_UNAVAILABLE", message);
  }
}

export class SceneImagePlanUnavailableError extends AppError {
  constructor(message = "规划调用未能登记，未发出模型请求") {
    super(503, "SCENE_IMAGE_PLAN_UNAVAILABLE", message);
  }
}

export class SceneImageCanceledError extends AppError {
  constructor() {
    super(499, "SCENE_IMAGE_CANCELED", "过场图生成已取消");
  }
}

export class SceneImageAssetNotFoundError extends AppError {
  constructor(assetId: string) {
    super(404, "SCENE_IMAGE_ASSET_NOT_FOUND", "过场图素材不存在", { assetId });
  }
}

export class SceneImageAssetFileMissingError extends AppError {
  constructor(assetId: string) {
    super(404, "SCENE_IMAGE_ASSET_FILE_MISSING", "过场图素材文件缺失", {
      assetId,
    });
  }
}

export class InvalidImageServiceConfigError extends AppError {
  constructor(issues: unknown) {
    super(400, "INVALID_IMAGE_SERVICE_CONFIG", "生图服务配置结构不正确", {
      issues,
    });
  }
}

export class ImageServiceNotFoundError extends AppError {
  constructor(serviceId: string) {
    super(404, "IMAGE_SERVICE_NOT_FOUND", "生图服务不存在", { serviceId });
  }
}

/** 连不上、被重定向或响应不是 ComfyUI 的形状，都归到这里。 */
export class ImageServiceUnavailableError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "IMAGE_SERVICE_UNAVAILABLE", message, details);
  }
}

export class ImageServiceAuthFailedError extends AppError {
  constructor(status: number) {
    super(401, "IMAGE_SERVICE_AUTH_FAILED", "生图服务拒绝了当前凭据", { status });
  }
}

/** 工作流本身不合法：节点缺失、参数类型不符或提交被拒。 */
export class ImageWorkflowInvalidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "IMAGE_WORKFLOW_INVALID", message, details);
  }
}

export class ImageGenerationTimeoutError extends AppError {
  constructor(timeoutMs: number) {
    super(504, "IMAGE_GENERATION_TIMEOUT", "生图超时，服务没有在等待上限内出图", {
      timeoutMs,
    });
  }
}

export class ImageGenerationFailedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "IMAGE_GENERATION_FAILED", message, details);
  }
}

export class ImageServiceDisabledError extends AppError {
  constructor(serviceId: string) {
    super(409, "IMAGE_SERVICE_DISABLED", "生图服务已停用，请先启用或换一个服务", {
      serviceId,
    });
  }
}

/** 角色还没有可用的生图配置，无法按真实服务出图。 */
export class SceneImageNotConfiguredError extends AppError {
  constructor(message = "角色还没有配置生图服务") {
    super(409, "SCENE_IMAGE_NOT_CONFIGURED", message);
  }
}

/** 角色外观与上传中都没有可用锚点图，无法交由对话模型生成锚点提示词。 */
export class SceneImageAnchorImageRequiredError extends AppError {
  constructor(
    message = "还没有可用的角色锚点图片，请先在外观中导入服饰图片或上传一张参考图",
  ) {
    super(400, "SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED", message);
  }
}

/** 生成锚点提示词需要角色先绑定并启用对话模型。 */
export class SceneImageChatModelRequiredError extends AppError {
  constructor(
    message = "当前角色还没有绑定并启用对话模型，请先在「模型 -> 对话」中配置",
  ) {
    super(409, "SCENE_IMAGE_CHAT_MODEL_REQUIRED", message);
  }
}

/** DL-148：配置写入前必须由后端确认角色活动已停止，拒绝时带出可定位的状态。 */
export class RoleNotStoppedError extends AppError {
  constructor(details: {
    roleId: string;
    state: string;
    reason: "ACTIVE" | "STOPPING";
  }) {
    super(409, "ROLE_NOT_STOPPED", "角色活动未停止，不能修改或删除配置", details);
  }
}

/** 全局模型服务的建改删要求所有角色都已停止。 */
export class RolesNotStoppedError extends AppError {
  constructor(
    roles: Array<{ roleId: string; state: string; running: boolean }>,
    pausedRoleIds: readonly string[] = [],
  ) {
    super(409, "ROLES_NOT_STOPPED", "仍有角色活动未停止，不能修改全局模型服务", {
      roles,
      ...(pausedRoleIds.length === 0 ? {} : { pausedRoleIds }),
    });
  }
}

/** 状态机不接受该跳转，或恢复与正在进行的配置写入冲突。 */
export class RoleActivityConflictError extends AppError {
  constructor(roleId: string, state: string, reason: string) {
    super(409, "ROLE_ACTIVITY_CONFLICT", "角色活动状态不允许该操作", {
      roleId,
      state,
      reason,
    });
  }
}

/** 内部使用：在可保存节点抛出，让执行按暂停收尾而不是失败。 */
export class RoleStopRequestedError extends AppError {
  constructor(roleId: string) {
    super(409, "ROLE_STOP_REQUESTED", "角色活动已请求停止", { roleId });
  }
}

/** 已停止的角色不接受新的对话或自主活动，须先恢复。 */
export class RoleActivityStoppedError extends AppError {
  constructor(roleId: string, state: string) {
    super(409, "ROLE_ACTIVITY_STOPPED", "角色活动已停止，请先恢复活动", {
      roleId,
      state,
    });
  }
}

/** DL-153：系统预置默认助手受保护，不可删除。 */
export class BuiltinRoleProtectedError extends AppError {
  constructor(roleId: string, builtinKey: string) {
    super(409, "BUILTIN_ROLE_PROTECTED", "主角色席位不可删除", {
      roleId,
      builtinKey,
    });
  }
}
