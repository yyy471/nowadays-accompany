import type { SpriteMotion } from "./appearance.js";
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
}

export type RoomBackground = SceneBackground & {
  roleId: string;
  bookRevision: number;
};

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
  } | null;
  preSeat?: RoomSeat;
  deleted?: boolean;
  seatSnapshot?: RoomSeat;
  sealed: boolean;
  deliveryPending: boolean;
  createdAt: string;
}
export interface RoomState extends RoomScenePreparation {
  background?: RoomBackground | null;
  seats: RoomSeat[];
  /** 仅在由本条玩家发言发起的自动轮次内沿用点名、依次发言与静默要求。 */
  activePlayerTurnId?: string;
  used: number;
  pending: string | null;
  // 与点名分开，忙碌等待不改变导演意图、回复目标和自动轮次计数。
  planned?: { key: string; direction: Direction };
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
export type Direction = {
  roleId: string;
  beatIntent?: string;
  addressedTo?: string[];
  replyToTurnId?: string;
} | {
  cue: string;
} | {
  yield: true;
};
