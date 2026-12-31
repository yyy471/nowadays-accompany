import type { RpOutputMode, AgentSegmentStopKind, ClaimedMessage, ConversationTool, RecallBrief, SkillBrief } from "../../../domain/conversation.js";
import type { ResolvedDialoguePreset } from "../../../domain/dialogue-preset.js";
import type { RoomPrivateCue } from "../../../domain/room-turn.js";
import type { WindowSceneState } from "../../../domain/scene-ledger.js";
import type { RoleContext } from "./runtime-types.js";
import type { getTaskPlan } from "../../../storage/conversation/task-plans.js";
import type { materialTaskDraft } from "../../../skills/material-store.js";
import type { WindowContextStateRecord } from "../window-context-cycle.js";
import type { CardRuntime } from "./card-runtime.js";
import type { StageHandoff } from "./continuity.js";
import type { ExperienceContext } from "./experience.js";
import type { HistoryQuoteProjection } from "../dialogue-continuity.js";

export interface TaskPromptBrief {
  taskId: string;
  goal: string;
  status: string;
  origin: string;
  toolCalls: Array<{ name: string; status: string }>;
  notes: string[];
  settledForegroundRead?: boolean;
  draft?: ReturnType<typeof materialTaskDraft>;
  plan?: ReturnType<typeof getTaskPlan>;
}

export interface OutfitBrief {
  current: {
    outfitId: string;
    name: string;
    description: string | null;
    /** DL-206：当前服饰可用差分，用于主对话内联演出提示。 */
    sprites: Array<{ assetId: string; displayName: string }>;
  } | null;
  items: Array<{
    outfitId: string;
    name: string;
    sprites: Array<{ assetId: string; displayName: string }>;
  }>;
}

export type { RoleContext } from "./runtime-types.js";

export interface RoleplayPromptInput extends ExperienceContext {
  roleContext: RoleContext;
  /** 执行器在首轮冻结卡片和阶段。独立预览、群聊等调用方可以按本次输入构造。 */
  cardRuntime?: CardRuntime;
  /** 当前渠道尚未用本次生效的设定正式作答。与经过几轮、是否发生跳时无关。 */
  stageJustChanged?: boolean;
  stageHandoff?: StageHandoff;
  exchangeSpoken?: readonly { at: string; excerpt: string }[];
  recallBriefs: readonly RecallBrief[];
  memoryFacts?: readonly string[];
  roomRapport?: string;
  peerContext?: string;
  privateHandoff?: string;
  roomMemories?: readonly { turnId: string; complete: boolean; text: string }[];
  characterThreads?: readonly string[];
  concernBackground?: { messageId: string | undefined; note: string };
  learnedPreferences?: readonly string[];
  lifeProject?: string;
  personalScenes?: readonly { at: string; text: string }[];
  relationshipGuidance?: readonly string[];
  nostalgia?: string;
  nostalgiaExcerpt?: { messageId: string; note: string };
  familiarExchange?: HistoryQuoteProjection | undefined;
  promiseHistory?: string;
  recallWarning: string | null;
  skillBriefs: readonly SkillBrief[];
  warnings: readonly string[];
  tools: readonly ConversationTool[];
  /** 本次执行已经发生的操作，不能由工具目录推断。 */
  hasActualToolCalls?: boolean;
  hasToolReceipts?: boolean;
  hasUnsettledAction?: boolean;
  hasWorldbookQuestion?: boolean;
  toolOutcome?: "success" | "failed" | "pending";
  pendingMessages: readonly ClaimedMessage[];
  dialogueRecallEnabled?: boolean;
  taskBrief: TaskPromptBrief | null;
  continuation: { taskId: string; goal: string } | null;
  autonomy: { intent: string; resumed: boolean; canLive?: boolean } | null;
  outfitBrief: OutfitBrief | null;
  /** 本段已决定收尾时的原因；非空时追加收尾指令并禁止再调用工具。 */
  segmentHalt: AgentSegmentStopKind | null;
  /** 当前窗口周期滚动摘要状态（DL-202 Layer 2 周期稳定材料）。 */
  windowContextState?: WindowContextStateRecord | null;
  /** 本执行开始时固化的对话模式快照（DL-203）。 */
  dialogueMode?: "chat" | "story";
  /** 当前直聊回复渠道。DL-233 接入时由渠道路由显式传入。 */
  replyChannel?: "scene" | "phone";
  /** 群聊的阶段复核和私有字段由席位管理，演员不能替直接窗口提名。 */
  groupChat?: boolean;
  /** 已按当前席位、见证人与发言修订筛选。接续原话只在未进入公开历史时附上。 */
  room?: {
    cast: readonly string[];
    replyHint: string;
    premise?: string;
    story?: string;
    declaredPlace?: boolean;
    privateCue?: RoomPrivateCue;
    /** 席位由房间复核后首次发言，与直聊主线的交接各自独立。 */
    stageChanged?: boolean;
    ownAddresses?: string;
    /** 只用于接续同伴交来的选择，不可当作玩家输入。 */
    peerLine?: string;
    /** 本轮同幕、同渠道且共同见证的近期同伴正文。只判别表达是否趋同，不重复投递。 */
    continuity?: string;
    behavior?: string;
    recentPeerReplies?: readonly string[];
    quotedTurnId?: string;
    suggestion?: string;
    summary?: string;
    /** 按当前见证范围与修订筛选的早前群聊引文。 */
    earlier?: readonly { turnId: string; text: string }[];
  };
  /** 仅用于识别当下的交互线索，不构造直聊的待答消息。 */
  roomPlayerLine?: string;
  /** 只含同一演员、同一渠道最近提交的正文。 */
  recentReplies?: readonly string[];
  /** 只含同渠道、同一角色已经公开的正文，供取舍时回看自己说过的话。 */
  decisionReplies?: readonly string[];
  repeatedTopic?: boolean;
  priorExchange?: string;
  /** 近期用户明确更改过安排或提出过限制，避免把指代含混的追问当作撤销。 */
  recentBoundary?: boolean;
  previousUserAt?: string;
  playerTime?: string;
  laterScene?: boolean;
  /** 实时窗口上一次现场早于本轮来句，可能已经在今天发过短信。 */
  realtimeSceneGap?: boolean;
  emotionalResidue?: string;
  /** 切回现场时，手机聊天前的最后一幕仅作上次记录，不据此重置存档。 */
  returningFromPhone?: boolean;
  dialoguePreset?: ResolvedDialoguePreset | null;
  /** 正式执行只接受 planSceneOutput 冻结的模式。纯正文只供显式对照评测使用。 */
  sceneOutputMode?: RpOutputMode;
  comparisonEvaluation?: boolean;
  /** 本次是否由无用户消息的故事自动推进触发（DL-203）。 */
  storyContinue?: boolean;
  storyProgress?: import("../../../domain/story-progress.js").StoryProgressProjection;
  /**
   * DL-206 主对话内联演出：只列当前服饰可用差分；语音开启时才要求附带
   * 简短语音情绪。为 null 时（自主活动等）不注入演出标记要求。
   */
  inlinePerformance?: {
    sprites: readonly { assetId: string; displayName: string }[];
    voiceEmotion: boolean;
    /** 当前生效语音引擎；与后台标注共用措辞，未识别时按默认 CosyVoice3 处理。 */
    ttsEngine?: string | null;
  } | null;
  /**
   * DL-210 窗口场景账本：启用时在 Layer 4 注入一致性护栏、最新一份账本快照
   * 与内联补丁输出指令；未启用时只给轻量去复读护栏。绝不进入 Layer 1/2。
   */
  sceneLedger?: {
    enabled: boolean;
    state: WindowSceneState;
    /** 最近的有效消息尚未全部核实，临时以对话原文为准。 */
    incomplete?: boolean;
    uncertainKeys?: readonly string[];
  } | null;
  /** DL-225：自主反思与晚间回顾专用的 Layer 4 今日回顾材料（绝不进入直聊与 Layer 1/2）。 */
  reflectionContext?: { full: string; compact: string; earlier?: string } | null;
  /** 本执行冻结的当前时间戳 ISO；传入后跨工具轮/跨零点仍保持日期一致（B-08）。 */
  nowIso?: string;
  userCallName?: string;
  /** 仅包含预先知晓时允许随角色卡投递的正文。 */
  userPersona?: string;
  /** DL-235/236：显式指定的阶段标识（自主窗口/角色互聊从主直接窗口同步传参；缺省读 sceneLedger）。 */
  activeStageId?: string | null;
}

export interface RuntimeSettings {
  readonly now: () => Date;
  readonly timeZone: string | undefined;
  readonly maxToolRounds: number;
}
