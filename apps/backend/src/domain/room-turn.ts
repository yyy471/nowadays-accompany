
import type { SpriteMotion } from "./appearance.js";
import type { MessageSegmentDraft } from "./message-segments.js";
import type { SceneBackground } from "./scene-background.js";
import type { SceneImageLayerMode } from "./scene-image.js";
import type { WindowSceneState } from "./scene-ledger.js";
import type { MessageChannel } from "./conversation-records.js";
import type { RoomWorldbookOption } from "./room-worldbook.js";
import type { WorldbookActivationState } from "./worldbook.js";

/** 只在现场角色棒完成时结算。重演按序号排除原棒，查阅和生图不消费冷却。 */
export interface RoomEnvironmentUsage {
  scope: string;
  turn: number;
  states: [string, WorldbookActivationState][];
  /** 冻结本棒共享地点的最终激活条目（null 表示未激活），供同棒生图直接复用。 */
  activatedEntryId?: string | null;
  /** 本棒（含共享地点与本席个人世界书）是否已消费语义联想额度。 */
  associationUsed?: boolean;
}

type Person = WindowSceneState["present"][number];
export interface RoomLedger {
  timeAndScene: WindowSceneState["timeAndScene"];
  positions: Omit<Person,"subtext">[];
  spatialRelations: string;
  userLocked: WindowSceneState["userLocked"];
}

/** 只给本次发言人的提示，不能作为房间发言、场记或席位状态保存。 */
export type RoomPrivateCue = { mode: "mention" | "act"; cue: string };

/** 导演入口只有公开身份和本次可见的行为，不接受席位快照。 */
export interface RoomPublicPosition {
  publicRole?: string;
  publicInterest?: string;
  visibleStyle?: string;
}
export interface DirectorPublicProfile extends RoomPublicPosition {
  roleId: string;
  currentStance?: string;
  currentStake?: string;
  visibleTension: string[];
  /** 仅供宿主查验，不能随人物小传发给模型。 */
  sourceRefs: FactSource[];
}
export interface DirectorPublicSeat {
  roleId: string;
  name: string;
  profile: DirectorPublicProfile;
}
export const beatFunctions = ["answer", "challenge", "support", "counter", "mediate", "clarify", "act", "return", "yield"] as const;
export type BeatFunction = typeof beatFunctions[number];

export interface ExchangeBudget {
  exchangeId: string;
  actorUsed: number;
  actorLimit: number;
  cueUsed: number;
  returnUsed: number;
  orderedCursor: number;
  firstSatisfied: boolean;
  lastSpeakerId: string | null;
  speakers: string[];
  endedBy?: "limit" | "player" | "yield" | "interrupted" | "takeover";
}

export interface RelationPulse {
  fromRoleId: string;
  toRoleId: string;
  kind: "支持" | "反驳" | "维护" | "质疑" | "道歉" | "拒绝" | "缓和";
  topicKey: string;
  sourceRefs: FactSource[];
  witnessIds: string[];
  createdSequence: number;
  expiresAtInteraction: number;
  visibility: "witnesses";
}

export interface RoomSeat {
  /** 群内显式换装后不再跟随日常穿搭。仅房间内部保存。 */
  outfitLocked?: boolean;
  inheritedOutfitId?: string | null;
  subtext?: string;
  mood?: string;
  attire?: WindowSceneState["roleAttire"];
  /** 只随本人席位快照保存，避免把个人的打算或观察写进公共场景。 */
  privateScene?: Pick<WindowSceneState, "characterProfiles" | "goals" | "relationshipAndTone" | "notes"> & {
    witnessedNpcNames?: string[];
    source?: FactSource;
    witnessIds?: string[];
    audienceEpoch?: number;
  };
  roleId: string;
  name: string;
  assetId: string | null;
  present: boolean;
  outfitId?: string | null;
  homeAssetId?: string | null;
  stageId?: string | null;
  stageLocked?: boolean;
  enteredAfter?: number;
  summary?: string;
  summarizedThrough?: number;
  /** 滚动摘要各棒共同见证者的交集。旧摘要无名单时不得投到公开轮。 */
  summaryWitnessIds?: string[];
  summaryEpoch?: number;
}

export type RoomBackground = SceneBackground & {
  roleId: string;
  bookRevision: number;
};

/** ordinal 从零开始。sourceText 保留当前单元随附的引号、动作定界符及段间空白。 */
export interface RoomPublishedSegment extends MessageSegmentDraft {
  roomId: string;
  turnId: string;
  revision: number;
  segmentId: string;
  sourceText: string;
  speakerRoleId: string | null;
  assetId?: string;
  homeAssetId?: string;
  outfitId?: string;
  voiceEmotion?: string;
  spriteMotion?: SpriteMotion;
  background?: RoomBackground;
}

export interface RoomPublicationPort {
  publish(segment: RoomPublishedSegment): Promise<"accepted" | "stale">;
}

export interface RoomPresentationProgress {
  turnId: string;
  revision: number;
  throughOrdinal: number;
  finalSegmentId?: string;
}

export interface SceneImageAnchor {
  roomId?: string;
  windowId?: string;
  turnId?: string;
  messageId?: string;
  revision: number;
  segmentId?: string;
  inputHash: string;
  layer: SceneImageLayerMode;
}

export type RoomImageAnchor = SceneImageAnchor & { roomId: string; turnId: string };
export type RoomImageStatus = "queued" | "generating" | "succeeded" | "failed" | "discarded";

export interface RoomSceneBoundary {
  sourceTurnId: string;
  sourceRevision: number;
  generation: number;
  reason: "explicit_later_scene";
  /** 玩家在场记里同时写明了时间与地点，账本已经属于新的一幕。 */
  declaredPlace?: true;
}

export interface RoomScenePreparation {
  ledger?: RoomLedger;
  boundary?: RoomSceneBoundary;
  /** 现场对新到场者可见。转入手机后，上一幕只属于亲历那一幕的人。 */
  sceneScope?: { witnesses: string[]; paused: boolean };
}

export interface RoomSceneState extends RoomScenePreparation {
  zoneId?: string;
  spatialRevision?: number;
  cast?: Array<{ roleId: string; name: string }>;
  background: RoomBackground | null;
  present: string[];
}

/** 自由推进的起点独立于发言人。中断、交棒或重演均不能把应用操作变成玩家说过的话。 */
export interface RoomAdvance {
  kind: "opening" | "continue";
  afterSequence: number;
}

/** 仅在房间内部保存。调度每次派发都要用此归属向当前绑定重新核对权限。 */
export interface MobileRoomScope {
  /** 触发时的群成员版本，拒绝名单变化后恢复旧的付费请求。 */
  audienceVersion?: string;
  hostId: string;
  deviceId: string;
  chatId: string;
  roomId: string;
  scopeVersion: number;
  fromSequence: number;
  action: "send" | "nominate" | "continue";
}

export interface FactSource {
  turnId: string;
  revision: number;
  ordinal: number;
  sourceHash: string;
}

export interface DisclosureProof {
  roomId: string;
  actorId: string;
  turnId: string;
  revision: number;
  audienceEpoch: number;
  scopeKey: string;
  evidenceRevision: string;
  sourceHash: string;
  policyVersion: 1;
}

export interface RoomSpatialState {
  generation: number;
  revision: number;
  zones: { zoneId: string; name: string }[];
  assignments: Record<string, string>;
  focusZoneId: string;
  links: { from: string; to: string; perception: "audible" | "visible" | "both" }[];
}

export interface AudienceSnapshot {
  audienceEpoch: number;
  scopeKey: string;
  playerWitnessed: boolean;
  witnessIds: string[];
  zoneId?: string;
  spatialRevision?: number;
}

/** 桌面只显示来源种类，移动端的设备、授权和见证凭据始终留在宿主。 */
export interface AudienceView {
  channel: MessageChannel;
  zoneId?: string;
  zoneLabel: string;
  listenerIds: string[];
  addressedIds: string[];
  speakableIds: string[];
  audienceEpoch: number;
  audienceKey?: string;
  originKind: "desktop" | "restricted_mobile";
  isHistorical: boolean;
}

export interface RoomReentryState {
  departureEpoch: number;
  departedAtSequence: number;
  sourceTurnId?: string;
  returnEpoch?: number;
  subLocation?: string;
  lastZoneId: string;
  lastCarryRefs: string[];
  lastOutfitId: string | null;
  sourceRevision: number;
  confidence: "confirmed" | "last_known";
  sceneGeneration: number;
  location: string;
  storyTime: string;
  departedAt: string;
}

export interface RoomTurn {
  environmentUsage?: RoomEnvironmentUsage;
  /** 只冻结无法从历史见证名单还原的字段。 */
  audienceDetails?: Pick<AudienceView, "zoneLabel" | "speakableIds" | "audienceEpoch">;
  departureEpochs?: Record<string, number>;
  audienceSnapshot?: AudienceSnapshot;
  disclosureProof?: DisclosureProof;
  priorSpace?: RoomSpatialState;
  /** 仅由受控读取投影设置，不能用存档标记代替原件校验。 */
  publicationKind?: "interrupted";
  historicalAgreement?: boolean;
  /** 早期房间只有现场发言，缺失时按 scene 读取。 */
  channel?: MessageChannel;
  mobile?: MobileRoomScope;
  /** 手机授权只覆盖本群文字。普通 witnesses 会被工具、摘要和角色记忆读取，因此单独记录。 */
  mobileWitnesses?: string[];
  advance?: RoomAdvance;
  explicitHandoff?: boolean;
  replyToTurnId?: string | null;
  replyToRevision?: number;
  beatFunction?: BeatFunction;
  beatIntent?: string;
  addressedTo?: string[];
  /** true 表示系统按前一棒推断，不能当作演员明确转向。 */
  inferredAudience?: boolean;
  /** 演员的话明确转向另一位时，重演仍从原先的受话人开始。 */
  proposedAudience?: string[];
  budgetEvent?: { before: ExchangeBudget; used: number; type: "actor" | "cue" | "return" | "manual"; ordered: boolean; direct: boolean };
  before?: RoomSceneState;
  /** 换场时未共同见证的旧账本仅用于撤回和重演补偿，不属于可引用的现场。 */
  previousScene?: { ledger?: RoomLedger; background: RoomBackground | null };
  afterLedger?: RoomLedger;
  /** 仅标记触发换场的玩家棒，后继棒通过 before 继承。 */
  boundary?: RoomSceneBoundary;
  turnId: string;
  revision: number;
  seq: number;
  speakerRoleId: string | null;
  name: string;
  kind: "user" | "role" | "narrator";
  trigger: "user" | "director" | "nomination";
  content: string;
  segments: {
    segmentId: string;
    text: string;
    kind?: "speech" | "narration";
    otherSpeaker?: string;
    startOffset?: number;
    endOffset?: number;
    outfitId?: string;
    homeAssetId?: string;
    assetId?: string;
    voice?: string;
    spriteMotion?: SpriteMotion;
    background?: RoomBackground;
  }[];
  assetId: string | null;
  status: "generating" | "completed" | "interrupted" | "failed";
  witnesses: string[];
  scene?: {
    assetId: string;
    layer: SceneImageLayerMode;
    inputHash?: string;
  } | null;
  preSeat?: RoomSeat;
  deleted?: boolean;
  seatSnapshot?: RoomSeat;
  sealed: boolean;
  deliveryPending: boolean;
  createdAt: string;
}

/** 长线回看只取已发表的正文和来源。席位快照、私人账本和输入底稿不进入候选集。 */
export type RoomRecallSource = Pick<RoomTurn,
  "seq" | "turnId" | "revision" | "channel" | "kind" | "name" | "content" | "replyToTurnId" | "replyToRevision"> &
  { publicationKind?: "interrupted"; historicalAgreement?: boolean; includesOtherSpeaker?: 0 | 1; startsScene?: 0 | 1 };

export interface RoomState extends RoomScenePreparation {
  audienceEpochs?: Record<MessageChannel, number>;
  reentry?: Record<string, RoomReentryState>;
  audienceEpoch?: number;
  spatialState?: RoomSpatialState;
  channel?: MessageChannel;
  /** 等待角色、读完交棒、重演时保持派发来源。 */
  mobile?: MobileRoomScope;
  /** 仅用于阻止旧棒恢复派发，永不从磁盘恢复许可。 */
  mobileRun?: { runId: string; turnId?: string; revision?: number; state: string };
  pendingChannel?: MessageChannel;
  /** 缺省与旧房间一样两个渠道都参与。另存于调度状态，避免重演恢复旧席位快照时覆盖成员选择。 */
  channelOnly?: Record<string, MessageChannel>;
  /** 末棒开始后曾经退场的人。即使本人已经返回，旧棒的结算、撤回和重演也不能恢复其旧站位。 */
  departedSinceTurn?: string[];
  premise?: string;
  sharedWorldbook?: RoomWorldbookOption | null;
  advance?: RoomAdvance;
  /** 图片任务和历史素材独立变化，不能撤销正在等待的导演选择。 */
  mediaVersion?: number;
  /** 按房间冷却。撤回、重演不退还已经受理的自动生成额度。 */
  lastAutomaticImageAt?: string;
  background?: RoomBackground | null;
  seats: RoomSeat[];
  /** 仅在由本条玩家发言发起的自动轮次内沿用点名、依次发言与静默要求。 */
  activePlayerTurnId?: string;
  activePlayerRevision?: number;
  exchange?: ExchangeBudget;
  used: number;
  pending: string | null;
  // 与点名分开，忙碌等待不改变导演意图、回复目标和自动轮次计数。
  planned?: { version: number; key: string; direction: DirectorDecision };
  presented: string | null;
  redo?: string | null;
  ready: boolean;
  version: number;
  waitReason: string | null;
}
export interface DirectorBinding {
  resourceId: string;
  modelName: string;
}
export interface RoomIndex {
  metadataRevision: number;
  avatarId?: string | null;
  directorResourceId: string | null;
  directorModelName: string | null;
  roomId: string;
  name: string;
  createdAt: string;
}
export type DirectorDecision = {
  kind: "speak";
  roleId: string;
  beatFunction?: BeatFunction;
  beatIntent?: string;
  addressedTo?: string[];
  replyToTurnId?: string;
  replyToRevision?: number;
} | {
  kind: "public_cue";
  text: string;
} | {
  kind: "yield";
};
