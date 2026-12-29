/**
 * DL-210：窗口场景账本的纯逻辑工具。
 *
 * 不依赖 DOM 或 React，供场景状态弹窗、演出设置与单元测试共用。
 * 字段形状严格对应 backend/src/domain/scene-ledger.ts 的 `WindowSceneState`。
 */
import { ApiError } from '../api';
import { errorText } from '../lib/error-text';
import type {
  BuiltinSceneGroupKey,
  CharacterProfileEntry,
  CustomSceneValue,
  DialogueMode,
  SceneClockMode,
  SceneGoalEntry,
  ScenePresentKind,
  SceneProfileStatus,
  WindowSceneState,
  WindowSceneStateView
} from './api-types';

export const BUILTIN_SCENE_GROUP_KEYS: readonly BuiltinSceneGroupKey[] = [
  'time_and_scene',
  'present_and_spatial',
  'character_profiles',
  'goals',
  'relationship_and_tone',
  'user_locked',
  'notes'
];

export const BUILTIN_SCENE_GROUP_LABELS: Record<BuiltinSceneGroupKey, string> = {
  time_and_scene: '时空与场景',
  present_and_spatial: '在场与空间',
  character_profiles: '人物档案',
  goals: '目标账本',
  relationship_and_tone: '关系与基调',
  user_locked: '用户锁定区',
  notes: '便签'
};

const MAX_WINDOW_RULES = 20;
const MAX_NOTES = 10;

function normalizeRoleAttire(
  attire: WindowSceneState['roleAttire']
): WindowSceneState['roleAttire'] {
  if (!attire) return undefined;
  const attireState =
    attire.state === 'modified' || attire.state === 'custom' || attire.state === 'nude'
      ? attire.state
      : 'intact';
  const baseOutfitId = attire.baseOutfitId ? trim(attire.baseOutfitId) || null : null;
  const effectiveClothing =
    attireState === 'intact' || attireState === 'nude' ? '' : trim(attire.effectiveClothing ?? '');
  const occlusionNote =
    attireState === 'intact' ? '' : trim(attire.occlusionNote ?? '');
  const hairAndBodyDelta = trim(attire.hairAndBodyDelta ?? '');
  if (
    attireState === 'intact' &&
    baseOutfitId === null &&
    !effectiveClothing &&
    !occlusionNote &&
    !hairAndBodyDelta
  ) {
    return undefined;
  }
  return {
    state: attireState,
    baseOutfitId,
    effectiveClothing,
    occlusionNote,
    hairAndBodyDelta,
  };
}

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
    notes: [],
    custom: {},
    capturedBlocks: {}
  };
}

function cloneCustomMap(
  custom: Readonly<Record<string, CustomSceneValue>> | undefined
): Record<string, CustomSceneValue> {
  if (!custom) return {};
  const next: Record<string, CustomSceneValue> = {};
  for (const [key, value] of Object.entries(custom)) {
    if (value.kind === 'text') next[key] = { kind: 'text', value: value.value };
    else if (value.kind === 'list') next[key] = { kind: 'list', items: [...value.items] };
    else next[key] = { kind: 'kv', entries: { ...value.entries } };
  }
  return next;
}

/** 逐层复制，避免草稿编辑改到已保存的账本对象。 */
export function cloneWindowSceneState(state: WindowSceneState): WindowSceneState {
  const roleAttire = normalizeRoleAttire(state.roleAttire);
  return {
    ...(state.progression ? { progression: { ...state.progression } } : {}),
    ...(roleAttire ? { roleAttire } : {}),
    timeAndScene: { ...state.timeAndScene },
    present: state.present.map(entry => ({ ...entry })),
    spatialRelations: state.spatialRelations,
    ...(state.contactPresence ? { contactPresence: state.contactPresence } : {}),
    characterProfiles: state.characterProfiles.map(profile => ({ ...profile })),
    goals: state.goals.map(goal => ({ ...goal })),
    relationshipAndTone: { ...state.relationshipAndTone },
    userLocked: {
      windowRules: [...state.userLocked.windowRules],
      protagonistAppearance: state.userLocked.protagonistAppearance
    },
    notes: [...state.notes],
    custom: cloneCustomMap(state.custom),
    capturedBlocks: { ...(state.capturedBlocks ?? {}) }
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
  const customEntries: Record<string, CustomSceneValue> = {};
  for (const key of Object.keys(state.custom ?? {}).sort()) {
    const raw = state.custom![key]!;
    if (raw.kind === 'text') {
      const val = trim(raw.value);
      if (val) customEntries[key] = { kind: 'text', value: val };
    } else if (raw.kind === 'list') {
      const items = raw.items.map(trim).filter(Boolean);
      if (items.length > 0) customEntries[key] = { kind: 'list', items };
    } else {
      const kv: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.entries)) {
        const ck = trim(k);
        const cv = trim(v);
        if (ck && cv) kv[ck] = cv;
      }
      if (Object.keys(kv).length > 0) customEntries[key] = { kind: 'kv', entries: kv };
    }
  }
  const capturedBlocks: Record<string, string> = {};
  for (const id of Object.keys(state.capturedBlocks ?? {}).sort()) {
    const val = trim(state.capturedBlocks![id] ?? '');
    if (val) capturedBlocks[id] = val;
  }
  const roleAttire = normalizeRoleAttire(state.roleAttire);
  const progression = state.progression && trim(state.progression.currentStageId)
    ? {
        currentStageId: trim(state.progression.currentStageId),
        ...(state.progression.stageLocked ? { stageLocked: true } : {}),
        lastTransitionMessageId: state.progression.lastTransitionMessageId ?? null,
      }
    : undefined;
  return {
    ...(progression ? { progression } : {}),
    ...(roleAttire ? { roleAttire } : {}),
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
    ...(state.contactPresence ? { contactPresence: state.contactPresence } : {}),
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
    notes: linesToList(listToLines(state.notes), MAX_NOTES),
    custom: customEntries,
    capturedBlocks
  };
}

/** 判断指定系统内置分组当前是否有实际展示内容。 */
export function hasBuiltinGroupContent(
  state: WindowSceneState,
  key: BuiltinSceneGroupKey
): boolean {
  switch (key) {
    case 'time_and_scene': {
      const t = state.timeAndScene;
      return Boolean(trim(t.storyTime) || trim(t.location) || trim(t.subLocation) || trim(t.weather) || trim(t.lightingAndEnv) || trim(t.fixedAppearance));
    }
    case 'present_and_spatial':
      return state.contactPresence === 'apart' || state.contactPresence === 'face_to_face' || Boolean(normalizeRoleAttire(state.roleAttire)) || state.present.length > 0 || Boolean(trim(state.spatialRelations));
    case 'character_profiles':
      return state.characterProfiles.length > 0;
    case 'goals':
      return state.goals.length > 0;
    case 'relationship_and_tone':
      return Boolean(trim(state.relationshipAndTone.tone) || trim(state.relationshipAndTone.relationshipDynamics));
    case 'user_locked':
      return state.userLocked.windowRules.length > 0 || Boolean(trim(state.userLocked.protagonistAppearance));
    case 'notes':
      return state.notes.length > 0;
  }
}

export function hasCustomValueContent(value: CustomSceneValue | undefined): boolean {
  if (!value) return false;
  if (value.kind === 'text') return Boolean(trim(value.value));
  if (value.kind === 'list') return value.items.some(item => Boolean(trim(item)));
  return Object.values(value.entries).some(v => Boolean(trim(v)));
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
    if (error.code === 'ROLE_DIALOGUE_PRESET_VERSION_CONFLICT') {
      return '角色对话预设已在别处更新，请重新载入最新配置。';
    }
    if (error.code === 'OPENING_LOCKED_AFTER_USER_MESSAGE') {
      return '当前窗口已有真实对话或续写记录，无法再切换开场白。';
    }
    if (error.code === 'STAGE_CARD_NOT_CONFIGURED' || error.code === 'INVALID_STAGE_ID') {
      return errorText(error);
    }
  }
  return errorText(error);
}

/** 标签只说明可信度，编辑草稿仍从原始记录克隆。 */
export function sceneTrustNotice(view: Pick<WindowSceneStateView, "uncertainFields" | "lastScenePatchInvalid"> | null) {
  if (view?.uncertainFields?.length) {
    return view.uncertainFields.join("、") + "尚未核实。下方显示上次记录，暂不作为当前事实。其他已确认内容不受影响。";
  }
  return view?.lastScenePatchInvalid ? "上一轮有部分场记未通过核验，已保留可确认的内容。" : "";
}
