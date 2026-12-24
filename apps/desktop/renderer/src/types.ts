import type { WorldbookBook } from './components/config/role/worldbook-validation';
import type { SpritePerformance } from '../../../backend/src/domain/sprite-performance';
import type { StageTransitionRule } from '../../../backend/src/domain/stage-card';

export interface AccountsResponse {
  accounts: Array<{ accountId: string; nickname: string; signature?: string; avatarDataUrl?: string; avatarSource?: 'local' | 'remote' }>;
}
export interface RoleListItem {
  roleId: string;
  displayName: string;
  status: string;
  initError: string | null;
  defaultWindowId?: string | null;
  definitionRevision?: number | null;
  /** 后端标记的主角色席位；普通角色为 false。 */
  isBuiltin?: boolean;
  builtinKey?: string | null;
  /** 人物介绍；与可编辑的角色卡正文分开保存。 */
  bio?: string;
}
export interface RoleDetail {
  roleId: string;
  displayName: string;
  definitionRevision: number;
  defaultWindowId?: string;
  definition: { text: string; payload: Record<string, unknown> };
  isBuiltin?: boolean;
  builtinKey?: string | null;
  bio?: string;
}
export interface RoleStateResponse { state: Record<string, unknown>; stateVersion: number; updatedAt: string }

export type StageNarrationPov = 'auto' | 'first_person' | 'third_person';

export type { StageTransitionRule };

export interface StageExampleItem {
  reaction?: string;
  turns?: Array<{ speaker: 'user' | 'assistant'; content: string }>;
  title?: string;
  category?: string;
  user: string;
  assistant: string;
}

export interface StageExtraSection {
  title: string;
  content: string;
}

export interface StageCardItem {
  stageId: string;
  order: number;
  title: string;
  pov?: StageNarrationPov;
  profile: string;
  appearance?: string;
  behavior?: string;
  boundary?: string;
  extraSections?: StageExtraSection[];
  style?: string;
  phoneVoiceHint?: string;
  examples: StageExampleItem[];
  transitions: StageTransitionRule[];
  terminalNote?: string;
  authorNotes?: string;
}

export interface StageCardGreeting {
  id: string;
  title: string;
  content: string;
  stageId?: string;
}

export interface NowadaysStageCardSet {
  spec: 'nowadays.stage-card-bundle/v1';
  name: string;
  englishName?: string;
  bio?: string;
  defaultStageId: string;
  defaultPov?: StageNarrationPov;
  stages: StageCardItem[];
  greetings: StageCardGreeting[];
}

export interface RoleCardPortraitPreview {
  fileName: string;
  mediaType: string;
  width: number;
  height: number;
  dataBase64: string;
}

export interface RoleCardParsePreview {
  detectedFormat: 'nowadays_json' | 'structured_markdown' | 'sillytavern_v2_v3' | 'sillytavern_png' | 'plain_markdown';
  stageCardSet: NowadaysStageCardSet;
  summaryText: string;
  worldbooks: WorldbookBook[];
  worldbookPreview: { worldbook: { name: string; entries: Array<Record<string, unknown>> }; importedEntries: number } | null;
  portrait: RoleCardPortraitPreview | null;
  warnings: string[];
}

export interface RoleCardCommitResult {
  role: RoleDetail;
  warnings: string[];
  importedWorldbookCount: number;
  portraitOutfitId: string | null;
  addedStageIds?: string[];
  stagesWithoutIncoming?: string[];
}
export type { SpriteMotion, SpritePerformance } from '../../../backend/src/domain/sprite-performance';
export interface OutfitAsset { performance?: SpritePerformance; assetId: string; outfitId: string; usage: 'home' | 'sprite'; fileName: string; displayName: string; mediaType: string; relativePath: string; createdAt: string; isPreset?: boolean }
export interface Outfit { outfitId: string; roleId: string; name: string; description: string | null; imagePrompt?: string | null; home: OutfitAsset | null; sprites: OutfitAsset[]; createdAt: string; updatedAt: string; isPreset?: boolean; presetKey?: string | null }
export function appearanceAssetUrl(roleId: string, assetId: string): string {
  return `/v1/roles/${encodeURIComponent(roleId)}/appearance/assets/${encodeURIComponent(assetId)}`;
}
export type InstanceState = 'provisioning' | 'starting' | 'awaiting_login' | 'online' | 'degraded' | 'awaiting_profile' | 'stopping' | 'stopped' | 'failed';
