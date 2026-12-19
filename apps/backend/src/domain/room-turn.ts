import type { SpriteMotion } from "./appearance.js";
import type { MessageSegmentDraft } from "./message-segments.js";
import type { SceneBackground } from "./scene-background.js";
import type { SceneImageLayerMode } from "./scene-image.js";
import type { WindowSceneState } from "./scene-ledger.js";
type Person = WindowSceneState["present"][number];
export interface RoomLedger {
  timeAndScene: WindowSceneState["timeAndScene"];
  positions: Omit<Person,"subtext">[];
  spatialRelations: string;
  userLocked: WindowSceneState["userLocked"];
}


export interface RoomSeat {
  subtext?: string;
  mood?: string;
  attire?: WindowSceneState["roleAttire"];
  /** 只随本人席位快照保存，避免把个人的打算或观察写进公共场景。 */
  privateScene?: Pick<WindowSceneState, "characterProfiles" | "goals" | "relationshipAndTone" | "notes"> & {
    witnessedNpcNames?: string[];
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
}

export interface RoomScenePreparation {
  ledger?: RoomLedger;
  boundary?: RoomSceneBoundary;
}

export interface RoomSceneState extends RoomScenePreparation {
  cast?: Array<{ roleId: string; name: string }>;
  background: RoomBackground | null;
  present: string[];
}

export interface RoomTurn {
  explicitHandoff?: boolean;
  replyToTurnId?: string | null;
  replyToRevision?: number;
  beatIntent?: string;
  addressedTo?: string[];
  before?: RoomSceneState;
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
export interface RoomState extends RoomScenePreparation {
  /** 图片任务和历史素材独立变化，不能撤销正在等待的导演选择。 */
  mediaVersion?: number;
  /** 按房间冷却。撤回、重演不退还已经受理的自动生成额度。 */
  lastAutomaticImageAt?: string;
  background?: RoomBackground | null;
  seats: RoomSeat[];
  /** 仅在由本条玩家发言发起的自动轮次内沿用点名、依次发言与静默要求。 */
  activePlayerTurnId?: string;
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
  directorResourceId: string | null;
  directorModelName: string | null;
  roomId: string;
  name: string;
  createdAt: string;
}
export type DirectorDecision = {
  kind: "speak";
  roleId: string;
  beatIntent?: string;
  addressedTo?: string[];
  replyToTurnId?: string;
} | {
  kind: "public_cue";
  text: string;
} | {
  kind: "yield";
};
