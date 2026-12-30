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
  /** DL-210：场景账本显式覆写；未设置时跟随对话模式（故事默认开、聊天默认关）。 */
  sceneLedgerEnabled?: boolean | null;
  dialoguePreset?: ImportedDialoguePreset | null;
  createdAt: string;
  updatedAt: string;
}

export type MessageAttachmentKind = 'image' | 'document' | 'other';
export type AttachmentHistoryFilter = 'all' | 'image' | 'document' | 'delivery';

export type MessageReferenceLocator =
  | { type: 'page'; page: number; label?: string }
  | { type: 'lines'; startLine: number; endLine: number; label?: string }
  | { type: 'csv_rows'; startRow: number; endRow: number; label?: string };

export interface MessageReferenceInput {
  targetKind: 'message' | 'attachment';
  messageId: string;
  attachmentId?: string;
  locator?: MessageReferenceLocator;
  excerpt?: string;
}

export interface MessageReferenceView {
  referenceId: string;
  ordinal: number;
  targetKind: 'message' | 'attachment';
  messageId: string;
  attachmentId: string | null;
  fileName: string | null;
  kind: MessageAttachmentKind | null;
  locator: MessageReferenceLocator | null;
  excerpt: string | null;
}

/** DL-232：随消息保存的附件摘要；不包含受管路径与文件摘要值。 */
export interface MessageAttachmentView {
  attachmentId: string;
  publication?: { id: string; revision: number };
  ordinal: number;
  kind: MessageAttachmentKind;
  fileName: string;
  mediaType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
}

export type MessageChannel = "scene" | "phone";

export interface MessageView {
  channel?: MessageChannel;
  deliveredReceipt?: string;
  messageId: string;
  windowId: string;
  sender: 'user' | 'assistant';
  content: string;
  sourcePlatform: string;
  status: string;
  sequence: number;
  submissionId: string | null;
  isOpening?: boolean;
  /** DL-232：用户发送或角色交付的附件，按发送顺序排列。 */
  attachments?: MessageAttachmentView[];
  /** DL-232：普通引用（消息、附件与文档页码/行号），与 replyToMessageId 解耦。 */
  references?: MessageReferenceView[];
  createdAt: string;
  updatedAt: string;
}

export interface SegmentBackground {
  category: 'indoor' | 'street' | 'outdoor' | 'cafe' | 'neutral';
  assetId?: string;
}

export interface SegmentView {
  performancePublished?: true;
  segmentId: string;
  messageId: string;
  windowId: string;
  ordinal: number;
  kind: 'speech' | 'narration';
  otherSpeaker?: string;
  dialogueMode?: DialogueMode;
  text: string;
  startOffset: number;
  endOffset: number;
  outfitId: string | null;
  homeAssetId: string | null;
  spriteAssetId: string | null;
  spriteMotion?: import('../types').SpriteMotion | null;
  voiceEmotion?: string | null;
  background?: SegmentBackground;
  annotatedAt: string | null;
  createdAt: string;
}

export type SceneTaskStatus = 'queued' | 'planning' | 'generating' | 'succeeded' | 'skipped' | 'failed';
export type SceneLayerMode = 'background' | 'full_scene';

export interface ScenePlanView {
  description: string;
  finalPrompt?: string;
  negativePrompt?: string;
  negativePromptSource?: 'snapshot' | 'role';
  rawPrompt?: boolean;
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
  activeReply: { messageId: string; executionId: string; outputEpoch?: number; text: string; segments?: SegmentView[] } | null;
  presentationAck?: import('../../../../backend/src/domain/conversation-stream').PresentationAck | null;
  streamCursor?: import('../../../../backend/src/domain/conversation-stream').StreamCursor;
  failedReply?: FailedReplyView | null;
  awaitingReply?: { executionId: string; messageId: string; receiptSummary?: string; stage?: string } | null;
  cursor: number;
  sceneImages?: SceneTaskView[];
  /** DL-204：当前窗口最新轮能力；未接入时不提供。 */
  latestTurn?: LatestTurnCapability | null;
  /** DL-203：整页重载后仍可原位重试的最新失败故事续写；不可重试时为 null。 */
  storyRetry?: StoryContinueIntentView | null;
  /** DL-235：窗口是否已锁定开场白切换（含软删用户消息与故事续写墓碑）。 */
  openingLocked?: boolean;
}

export interface FailedReplyView {
  messageId: string;
  executionId: string;
  errorCode: string;
  receiptSummary?: string;
  modelErrorReason?: string;
  autoRetryPending?: boolean;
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
  /** DL-210：null 清除显式覆写恢复跟随模式；缺省保持原值。 */
  sceneLedgerEnabled?: boolean | null;
  dialoguePresetId?: string;
  dialoguePresetToggle?: { presetId: string; itemId: string; enabled: boolean };
}

export type BuiltinSceneGroupKey =
  | 'time_and_scene'
  | 'present_and_spatial'
  | 'character_profiles'
  | 'goals'
  | 'relationship_and_tone'
  | 'user_locked'
  | 'notes';

export type CustomSceneValueKind = 'text' | 'kv' | 'list';
export type CustomSceneValue =
  | { kind: 'text'; value: string }
  | { kind: 'kv'; entries: Record<string, string> }
  | { kind: 'list'; items: string[] };

export type DialoguePresetItemKind = 'prompt' | 'recency' | 'custom_scene' | 'tag_capture';
export type DialoguePresetSourceKind = 'system' | 'native_json' | 'sillytavern' | 'manual' | 'recommended';

export interface CustomSceneFieldSchema {
  key: string;
  valueKind: CustomSceneValueKind;
  description?: string;
}

export interface CaptureTagPair {
  open: string;
  close: string;
}

export type PresetPromptChannelScope = "scene" | "all" | "phone";
export interface DialoguePresetItem {
  channelScope?: PresetPromptChannelScope;
  id: string;
  title: string;
  kind: DialoguePresetItemKind;
  text: string;
  enabled: boolean;
  showInDialogue: boolean;
  customSchema?: CustomSceneFieldSchema;
  captureTags?: CaptureTagPair;
}

export interface BuiltinSceneGroupSetting {
  enabled: boolean;
  showInDialogue: boolean;
}

export type RoleBuiltinGroupsConfig = Record<BuiltinSceneGroupKey, BuiltinSceneGroupSetting>;

export interface DialoguePresetSummary {
  id: string;
  name: string;
  description?: string;
  sourceKind?: DialoguePresetSourceKind;
  isBuiltin?: boolean;
  itemCount?: number;
  sceneItemCount?: number;
  templateVersion?: number;
  updatedAt?: string;
}

export interface ImportedDialoguePreset extends DialoguePresetSummary {
  version?: number;
  items: DialoguePresetItem[];
  skipped: string[];
  skippedDetails?: Array<{ title: string; reason: string }>;
  warnings?: Array<{ title: string; reason: string }>;
  defaultSampling?: DialogueSampling;
  defaultDialogueMode?: DialogueMode;
  defaultStoryAutoContinue?: boolean;
  defaultGuardrailsEnabled?: boolean;
  defaultBuiltinGroups?: Partial<RoleBuiltinGroupsConfig>;
}

export interface DialoguePresetsListResponse {
  systemPreset?: DialoguePresetSummary;
  items: DialoguePresetSummary[];
}

export interface RolePresetItemOverride {
  presetId: string;
  itemId: string;
  enabled: boolean;
  showInDialogue?: boolean;
}

export interface BuiltinSceneGroupDetail {
  key: BuiltinSceneGroupKey;
  label: string;
  summary: string;
  writable: boolean;
  fields: string[];
  promptSample?: string;
}

export interface SystemDialoguePresetDetails {
  storyMode: {
    title: string;
    summary: string;
    promptText: string;
    autoContinuePromptText: string;
  };
  guardrails: {
    title: string;
    summary: string;
    intro: string;
    rules: string[];
  };
  builtinGroups: Record<BuiltinSceneGroupKey, BuiltinSceneGroupDetail>;
}

export interface DialogueSampling {
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  reasoningEffort?: import('../../../../backend/src/domain/reasoning').SavedEffort;
}
export type GuardrailRules = Record<'spatialContinuity' | 'antiOmniscience' | 'antiRepetition' | 'emotionalDrive' | 'attireAndStageBoundary', boolean>;

export type ReplyPacing = "auto" | "concise" | "balanced" | "rich";

export interface RoleDialoguePresetView {
  writing?: import('../../../../backend/src/domain/writing-style').WritingSelection;
  replyPacing?: ReplyPacing;
  sampling?: DialogueSampling;
  guardrailRules?: GuardrailRules;
  presetId: string;
  presetName: string;
  sourceKind: DialoguePresetSourceKind;
  templateVersion: number;
  version: number;
  dialogueMode: DialogueMode;
  storyAutoContinue: boolean;
  guardrailsEnabled: boolean;
  builtinGroupsFollowMode: boolean;
  builtinGroups: RoleBuiltinGroupsConfig;
  presetSnapshot: ImportedDialoguePreset | null;
  itemOverrides: RolePresetItemOverride[];
  migratedFromMixedWindows?: boolean;
  updatedAt?: string;
  templateUpdateAvailable: boolean;
  latestTemplateVersion: number | null;
  latestTemplateDeleted: boolean;
  systemDetails?: SystemDialoguePresetDetails;
}

export interface SaveRoleDialoguePresetInput {
  writing?: import('../../../../backend/src/domain/writing-style').WritingSelection | null;
  replyPacing?: ReplyPacing;
  presetId?: string;
  applyTemplateDefaults?: boolean;
  sampling?: DialogueSampling | null;
  guardrailRules?: GuardrailRules;
  dialogueMode?: DialogueMode;
  storyAutoContinue?: boolean;
  guardrailsEnabled?: boolean;
  builtinGroups?: RoleBuiltinGroupsConfig;
  itemOverrides?: RolePresetItemOverride[];
  toggleItem?: {
    presetId: string;
    itemId: string;
    enabled: boolean;
    showInDialogue?: boolean;
  };
  expectedVersion?: number;
}

export interface ManualDialoguePresetInput {
  name: string;
  description: string;
  items: DialoguePresetItem[];
  defaultSampling?: DialogueSampling;
  defaultDialogueMode?: DialogueMode;
  defaultStoryAutoContinue?: boolean;
  defaultGuardrailsEnabled?: boolean;
  defaultBuiltinGroups?: Partial<RoleBuiltinGroupsConfig>;
}

export interface VisibleCustomSceneFieldMeta {
  id: string;
  title: string;
  key: string;
  valueKind: CustomSceneValueKind;
  description: string;
}

export interface VisibleCaptureSceneBlockMeta {
  id: string;
  title: string;
  open: string;
  close: string;
}

/** DL-210：窗口级实时场景与故事账本（与 backend/src/domain/scene-ledger.ts 对齐）。 */
export type SceneClockMode = 'realtime' | 'story';
export type ScenePresentKind = 'role' | 'protagonist' | 'npc';
export type SceneProfileStatus = 'present' | 'offscreen';
export type SceneGoalStatus = 'active' | 'completed';

export interface SceneTimeAndScene {
  clockMode: SceneClockMode;
  storyTime: string;
  location: string;
  subLocation: string;
  fixedAppearance: string;
  weather: string;
  lightingAndEnv: string;
}

export interface PresentEntry {
  name: string;
  kind: ScenePresentKind;
  position: string;
  action: string;
  holding: string;
  appearanceDelta: string;
  mood: string;
  subtext: string;
}

export interface CharacterProfileEntry {
  name: string;
  appearance: string;
  clothing: string;
  status: SceneProfileStatus;
  offscreenLocation: string;
  offscreenActivity: string;
  knowledgeBoundary: string;
}

export interface SceneGoalEntry {
  title: string;
  progress: string;
  status: SceneGoalStatus;
}

export interface SceneRelationshipAndTone {
  tone: string;
  relationshipDynamics: string;
}

/** 用户锁定区：模型只读；整体保存与重置接口同样以此为准。 */
export interface SceneUserLocked {
  /** 最多 20 条。 */
  windowRules: string[];
  /** 留空时按主角 POV 呈现，不额外锁定外观。 */
  protagonistAppearance: string;
}

export interface StageProgressSummary {
  stageId: string;
  order: number;
  title: string;
}

export interface SceneProgression {
  currentStageId: string;
  stageLocked?: boolean;
  lastTransitionMessageId: string | null;
}

export interface WindowSceneState {
  progression?: SceneProgression;
  roleAttire?: {
    state: 'intact' | 'modified' | 'custom' | 'nude';
    baseOutfitId: string | null;
    effectiveClothing: string;
    occlusionNote: string;
    hairAndBodyDelta: string;
  };
  timeAndScene: SceneTimeAndScene;
  present: PresentEntry[];
  spatialRelations: string;
  contactPresence?: "face_to_face" | "apart" | "unknown";
  characterProfiles: CharacterProfileEntry[];
  goals: SceneGoalEntry[];
  relationshipAndTone: SceneRelationshipAndTone;
  userLocked: SceneUserLocked;
  /** 最多 10 条；超出时服务端裁掉最旧条目。 */
  notes: string[];
  /** B3 自定义结构化场景字段。 */
  custom?: Record<string, CustomSceneValue>;
  /** B3 自定义起止标签抓取到的最新块内容。 */
  capturedBlocks?: Record<string, string>;
}

/** GET/PUT/DELETE /v1/roles/:roleId/windows/:windowId/scene-state 的响应。 */
export interface WindowSceneStateView {
  roleId: string;
  windowId: string;
  dialogueMode: DialogueMode;
  /** 窗口上的显式覆写；null 表示跟随对话模式。 */
  explicitEnabled: boolean | null;
  /** 是否存在任意已启用的场景账本分组或 B3 扩展场景条目。 */
  enabled: boolean;
  writableEnabled?: boolean;
  supportsSceneAssistant?: boolean;
  presetId?: string;
  presetName?: string;
  presetVersion?: number;
  guardrailsEnabled?: boolean;
  visibleBuiltinGroups?: BuiltinSceneGroupKey[];
  visibleCustomItems?: VisibleCustomSceneFieldMeta[];
  visibleCaptureItems?: VisibleCaptureSceneBlockMeta[];
  updatedKeys?: string[];
  staleKeys?: string[];
  version: number;
  lastMessageId: string | null;
  updatedAt: string | null;
  /** 该窗口当前是否有生成中的执行。 */
  busy: boolean;
  lastScenePatchInvalid?: boolean;
  uncertainFields?: string[];
  stageCard?: {
    defaultStageId: string;
    stages: StageProgressSummary[];
  } | null;
  state: WindowSceneState;
}

export interface UpdateWindowSceneStateInput {
  state: WindowSceneState;
  /** 乐观锁版本；缺省表示不校验。 */
  expectedVersion?: number;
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
export type { ConversationStreamFrame as StreamEventView } from '../../../../backend/src/domain/conversation-stream';
