import type { SpriteMotion } from "../../domain/appearance.js";
import type { SceneBackground } from "../../domain/scene-background.js";
import type { SceneImageLayerMode } from "../../domain/scene-image.js";
import type { WindowSceneState } from "../../domain/scene-ledger.js";
import type { RoomLedger } from "./room-ledger.js";

export interface RoomSeat {
  subtext?: string;
  attire?: WindowSceneState["roleAttire"];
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

export interface RoomSceneState {
  ledger?: RoomLedger;
  cast?: Array<{ roleId: string; name: string }>;
  background: RoomBackground | null;
  present: string[];
}

export interface RoomTurn {
  replyToTurnId?: string | null;
  beatIntent?: string;
  addressedTo?: string[];
  before?: RoomSceneState;
  afterLedger?: RoomLedger;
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
