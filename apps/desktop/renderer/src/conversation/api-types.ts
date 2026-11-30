/** 桌面对话页使用的后端读取契约（与 backend/src/domain、storage 的返回形状一致）。 */

export type DialogueMode = 'chat' | 'story';

export interface WindowView {
  windowId: string;
  roleId: string;
  kind: 'main' | 'custom';
  source: string;
  /** DL-203：窗口对话模式，设置面板与空输入续写共用。 */
  dialogueMode: DialogueMode;
  /** 仅故事模式有效；关闭时输入区不提供故事续写。 */
  storyAutoContinue: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MessageView {
  deliveredReceipt?: string;
  messageId: string;
  windowId: string;
  sender: 'user' | 'assistant';
  content: string;
  sourcePlatform: string;
  status: string;
  sequence: number;
  submissionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SegmentView {
  segmentId: string;
  messageId: string;
  windowId: string;
  ordinal: number;
  kind: 'speech' | 'narration';
  text: string;
  startOffset: number;
  endOffset: number;
  outfitId: string | null;
  homeAssetId: string | null;
  spriteAssetId: string | null;
  voiceEmotion?: string | null;
  annotatedAt: string | null;
  createdAt: string;
}

export type SceneTaskStatus = 'queued' | 'planning' | 'generating' | 'succeeded' | 'skipped' | 'failed';
export type SceneLayerMode = 'background' | 'full_scene';

export interface ScenePlanView {
  description: string;
  layerMode: SceneLayerMode;
  startSegmentId: string;
  endSegmentId: string;
}

export interface SceneResultView {
  assetId: string;
  mediaType: string;
  width: number;
  height: number;
  byteSize: number;
  createdAt: string;
}

export interface SceneTaskView {
  taskId: string;
  roleId: string;
  windowId: string;
  messageId: string;
  executionId: string;
  trigger: 'manual' | 'auto';
  layerMode: SceneLayerMode;
  startSegmentId: string;
  endSegmentId: string;
  status: SceneTaskStatus;
  attempt: number;
  plan: ScenePlanView | null;
  errorCode: string | null;
  errorSummary: string | null;
  result: SceneResultView | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * DL-204：服务端最新轮消息操作能力。
 *
 * 旧服务端没有该字段，前端会按本页消息做保守推导；接入后由服务端给出
 * 轮次边界、软删除墓碑与逐条操作资格，尤其是工具续行和主动分享的
 * 「不可重新生成」保护只能由服务端判定。
 */
export type LatestTurnWriteState = 'writable' | 'earlier' | 'in_progress';

export interface LatestTurnMessageCapability {
  messageId: string;
  sender: 'user' | 'assistant';
  canEdit: boolean;
  canDelete: boolean;
  canRegenerate: boolean;
}

export interface LatestTurnCapability {
  windowId: string;
  executionId: string | null;
  /** 窗口内最新消息（含软删除墓碑）的编号。 */
  latestMessageId: string;
  state: LatestTurnWriteState;
  /** 本轮未删除消息编号，按 sequence 升序。 */
  messageIds: string[];
  /** 本轮被软删除的消息编号，用于「删空末轮」时不回退授权上一轮。 */
  deletedMessageIds: string[];
  messages: LatestTurnMessageCapability[];
}

/** 编辑/删除后返回的紧凑轮次快照；不含正文历史。 */
export interface LatestRoundSnapshotView {
  roleId: string;
  windowId: string;
  executionId: string | null;
  latestMessageId: string;
  state: LatestTurnWriteState;
  messageIds: string[];
  deletedMessageIds: string[];
}

export interface EditLatestMessageView {
  message: MessageView;
  previousContent: string;
  round: LatestRoundSnapshotView;
}

export interface DeleteLatestMessageView {
  message: MessageView;
  alreadyDeleted: boolean;
  round: LatestRoundSnapshotView;
}

/** 重新生成端点响应；服务端复用本轮已保存用户消息重新排队。 */
export interface RegenerateMessageView {
  round: LatestRoundSnapshotView;
  regenerating: boolean;
  decisionScheduled: boolean;
  waitReason: ConversationWaitReason | null;
}

export interface MessagePageView {
  items: MessageView[];
  nextAfter: number | null;
  nextBefore: number | null;
  segments: SegmentView[];
  activeReply: { messageId: string; executionId: string; text: string } | null;
  failedReply?: FailedReplyView | null;
  awaitingReply?: { executionId: string; messageId: string; receiptSummary?: string } | null;
  cursor: number;
  sceneImages?: SceneTaskView[];
  /** DL-204：当前窗口最新轮能力；未接入时不提供。 */
  latestTurn?: LatestTurnCapability | null;
  /** DL-203：整页重载后仍可原位重试的最新失败故事续写；不可重试时为 null。 */
  storyRetry?: StoryContinueIntentView | null;
}

export interface FailedReplyView {
  messageId: string;
  executionId: string;
  errorCode: string;
  receiptSummary?: string;
}

export interface MessageDetailView {
  message: MessageView;
  segments: SegmentView[];
  sceneImages?: SceneTaskView[];
}

export type ConversationWaitReason =
  | 'ROLE_STOPPED'
  | 'MODEL_MISSING'
  | 'BUSY'
  | 'WINDOW_BLOCKED'
  | 'QUEUE_PENDING';

export interface SubmitMessageView {
  message: MessageView;
  duplicate: boolean;
  decisionScheduled: boolean;
  waitReason: ConversationWaitReason | null;
}

/** DL-203：无用户消息的故事续写意图。 */
export type StoryContinueStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'superseded' | 'paused';

export interface StoryContinueIntentView {
  intentId: string;
  roleId: string;
  windowId: string;
  submissionId: string;
  status: StoryContinueStatus;
  executionId: string | null;
  errorCode: string | null;
  dialogueMode: DialogueMode;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitStoryContinueView {
  intent: StoryContinueIntentView;
  duplicate: boolean;
  decisionScheduled: boolean;
  waitReason: ConversationWaitReason | null;
}

/** DL-203：失败故事续写原位重试；复用同一条失败意图，不新建意图或用户消息。 */
export interface RetryStoryContinueView {
  intent: StoryContinueIntentView;
  /** 意图已在排队／执行，重复点击未再次调度。 */
  duplicate: boolean;
  /** 本次真正把失败意图改回待领取。 */
  requeued: boolean;
}

export interface WindowSettingsInput {
  dialogueMode?: DialogueMode;
  storyAutoContinue?: boolean;
}

export interface WindowsResponse { items: WindowView[]; }

export interface VoiceConfigView {
  enabled?: boolean;
  engine: string;
  protocol: string;
  ttsEngine?: string | null;
  engines?: Record<string, { ready: boolean; active: boolean; onDemand?: boolean }>;
  defaultEngine?: string;
  baseUrl: string;
  voiceSource: Record<string, unknown>;
  reference: Record<string, unknown> | null;
  capabilities: Record<string, unknown> | null;
  language: string;
  speed: number;
  emoAlpha: number;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceResponse { voice: VoiceConfigView | null; }

/** SSE 事件：payload 字段平铺在顶层。 */
export interface StreamEventView {
  streamEventId: number;
  type: string;
  [key: string]: unknown;
}
