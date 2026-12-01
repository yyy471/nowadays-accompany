/**
 * DL-210：窗口场景账本的纯逻辑工具。
 *
 * 不依赖 DOM 或 React，供场景状态弹窗、演出设置与单元测试共用。
 * 字段形状严格对应 backend/src/domain/scene-ledger.ts 的 `WindowSceneState`。
 */
import { ApiError } from '../api';
import { errorText } from '../lib/error-text';
import type {
  CharacterProfileEntry,
  DialogueMode,
  SceneClockMode,
  SceneGoalEntry,
  ScenePresentKind,
  SceneProfileStatus,
  WindowSceneState
} from './api-types';

const MAX_WINDOW_RULES = 20;
const MAX_NOTES = 10;

const trim = (value: string): string => value.trim();

/** 按对话模式创建空账本：故事模式默认剧情时钟，普通聊天默认实时时钟。 */
export function createEmptyWindowSceneState(
  dialogueMode: DialogueMode = 'chat'
): WindowSceneState {
  return {
    timeAndScene: {
      clockMode: dialogueMode === 'story' ? 'story' : 'realtime',
      storyTime: '',
      location: '',
      subLocation: '',
      fixedAppearance: '',
      weather: '',
      lightingAndEnv: ''
    },
    present: [],
    spatialRelations: '',
    characterProfiles: [],
    goals: [],
    relationshipAndTone: {
      tone: '',
      relationshipDynamics: ''
    },
    userLocked: {
      windowRules: [],
      protagonistAppearance: ''
    },
    notes: []
  };
}

/** 逐层复制，避免草稿编辑改到已保存的账本对象。 */
export function cloneWindowSceneState(state: WindowSceneState): WindowSceneState {
  return {
    timeAndScene: { ...state.timeAndScene },
    present: state.present.map(entry => ({ ...entry })),
    spatialRelations: state.spatialRelations,
    characterProfiles: state.characterProfiles.map(profile => ({ ...profile })),
    goals: state.goals.map(goal => ({ ...goal })),
    relationshipAndTone: { ...state.relationshipAndTone },
    userLocked: {
      windowRules: [...state.userLocked.windowRules],
      protagonistAppearance: state.userLocked.protagonistAppearance
    },
    notes: [...state.notes]
  };
}

/** 显式开关优先；未设置（null/undefined）时故事模式默认开启、普通聊天默认关闭。 */
export function effectiveSceneLedgerEnabled(
  dialogueMode: DialogueMode,
  explicitEnabled: boolean | null | undefined
): boolean {
  return explicitEnabled === null || explicitEnabled === undefined
    ? dialogueMode === 'story'
    : explicitEnabled;
}

/** 供设置面板与状态弹窗共用的一句话说明。 */
export function sceneLedgerModeSummary(
  dialogueMode: DialogueMode,
  explicitEnabled: boolean | null | undefined
): string {
  if (explicitEnabled === true) return '已手动开启，不随对话模式变化';
  if (explicitEnabled === false) return '已手动关闭，不随对话模式变化';
  return dialogueMode === 'story' ? '故事模式默认开启' : '普通聊天默认关闭';
}

/** 把多行文本按行拆成去空白的列表；超过上限时保留前 `max` 条。 */
export function linesToList(text: string, max?: number): string[] {
  const items = text
    .split(/\r?\n/)
    .map(item => item.trim())
    .filter(item => item.length > 0);
  return max === undefined ? items : items.slice(0, max);
}

/** 把列表写回多行文本；同样去空白并保留前 `max` 条。 */
export function listToLines(items: readonly string[], max?: number): string {
  return linesToList(items.join('\n'), max).join('\n');
}

const clockModeOf = (value: SceneClockMode): SceneClockMode =>
  value === 'story' ? 'story' : 'realtime';

const presentKindOf = (value: ScenePresentKind): ScenePresentKind =>
  value === 'role' || value === 'protagonist' ? value : 'npc';

const profileStatusOf = (value: SceneProfileStatus): SceneProfileStatus =>
  value === 'offscreen' ? 'offscreen' : 'present';

const goalStatusOf = (value: SceneGoalEntry['status']): SceneGoalEntry['status'] =>
  value === 'completed' ? 'completed' : 'active';

/**
 * 保存前归一化：去首尾空白、过滤空名称／空标题的条目，
 * 用户锁定规则去空行并限 20 条，便签去空行并限 10 条。
 * 与 `isSceneStateDirty` 共用以保证“看起来一样”的内容不会误判为已修改。
 */
export function normalizeWindowSceneStateForSave(
  state: WindowSceneState
): WindowSceneState {
  const present = state.present
    .map(entry => ({
      name: trim(entry.name),
      kind: presentKindOf(entry.kind),
      position: trim(entry.position),
      action: trim(entry.action),
      holding: trim(entry.holding),
      appearanceDelta: trim(entry.appearanceDelta),
      mood: trim(entry.mood),
      subtext: trim(entry.subtext)
    }))
    .filter(entry => entry.name.length > 0);
  const characterProfiles: CharacterProfileEntry[] = state.characterProfiles
    .map(profile => ({
      name: trim(profile.name),
      appearance: trim(profile.appearance),
      clothing: trim(profile.clothing),
      status: profileStatusOf(profile.status),
      offscreenLocation: trim(profile.offscreenLocation),
      offscreenActivity: trim(profile.offscreenActivity),
      knowledgeBoundary: trim(profile.knowledgeBoundary)
    }))
    .filter(profile => profile.name.length > 0);
  const goals = state.goals
    .map(goal => ({
      title: trim(goal.title),
      progress: trim(goal.progress),
      status: goalStatusOf(goal.status)
    }))
    .filter(goal => goal.title.length > 0);
  return {
    timeAndScene: {
      clockMode: clockModeOf(state.timeAndScene.clockMode),
      storyTime: trim(state.timeAndScene.storyTime),
      location: trim(state.timeAndScene.location),
      subLocation: trim(state.timeAndScene.subLocation),
      fixedAppearance: trim(state.timeAndScene.fixedAppearance),
      weather: trim(state.timeAndScene.weather),
      lightingAndEnv: trim(state.timeAndScene.lightingAndEnv)
    },
    present,
    spatialRelations: trim(state.spatialRelations),
    characterProfiles,
    goals,
    relationshipAndTone: {
      tone: trim(state.relationshipAndTone.tone),
      relationshipDynamics: trim(state.relationshipAndTone.relationshipDynamics)
    },
    userLocked: {
      windowRules: linesToList(listToLines(state.userLocked.windowRules), MAX_WINDOW_RULES),
      protagonistAppearance: trim(state.userLocked.protagonistAppearance)
    },
    notes: linesToList(listToLines(state.notes), MAX_NOTES)
  };
}

/** 基于归一化结果比较草稿与已保存状态。 */
export function isSceneStateDirty(
  saved: WindowSceneState,
  draft: WindowSceneState
): boolean {
  return JSON.stringify(normalizeWindowSceneStateForSave(saved))
    !== JSON.stringify(normalizeWindowSceneStateForSave(draft));
}

/** 识别场景账本常见业务错误，其余回退到通用错误文案。 */
export function sceneStateErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'WINDOW_GENERATING') {
      return '当前窗口正在生成回复，请等这一轮结束后再修改场景账本。';
    }
    if (error.code === 'SCENE_STATE_VERSION_CONFLICT') {
      return '场景账本已在别处更新，请载入最新状态后再保存。';
    }
  }
  return errorText(error);
}
