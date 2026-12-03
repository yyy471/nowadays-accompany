import type {
  BuiltinSceneGroupKey,
  CustomSceneValueKind,
  DialoguePresetItem,
  DialoguePresetItemKind,
  ImportedDialoguePreset,
  ManualDialoguePresetInput,
  RoleBuiltinGroupsConfig,
  RoleDialoguePresetView,
  RolePresetItemOverride,
  SaveRoleDialoguePresetInput,
  SystemDialoguePresetDetails,
} from '../../../conversation/api-types';
import { BUILTIN_SCENE_GROUP_KEYS, BUILTIN_SCENE_GROUP_LABELS } from '../../../conversation/scene-state';

export const SYSTEM_DIALOGUE_PRESET_ID = 'system';

export const FALLBACK_SYSTEM_PRESET_DETAILS: SystemDialoguePresetDetails = {
  storyMode: {
    title: '故事模式',
    summary: '以小说式自然段落推进剧情，自动区隔旁白与引号对白，且与任意预设自由叠加；「空输入推进」可在不发送新台词时直接续写下一段。',
    promptText:
      '当前是故事模式：请以小说式叙述承接上下文推进情节，默认写成几段自然分段、彼此连贯且内容充实的叙述，兼顾旁白、对白、动作与环境，并推进与当前情节相关的进展；本轮没有硬性字数要求，用户明确要求放慢节奏或只写短片时按其节奏处理。不要替用户决定言行，也不要输出用户侧发言。',
    autoContinuePromptText:
      '当前是故事模式的自动推进：本轮没有新的用户发言。请承接已有情节，以小说式叙述续写下一段：默认写成几段自然分段、彼此连贯且内容充实的叙述，兼顾旁白、对白、动作与环境，并推进与当前情节相关的进展；本轮没有硬性字数要求，用户明确要求放慢节奏或只写短片时按其节奏处理。不要复述旧段，不要替用户决定言行，也不要输出用户侧发言。',
  },
  guardrails: {
    title: '防穿帮与防复读约束',
    summary: '当至少开启 1 项场景分组或扩展场景条目时注入，约束位置连贯、反全知、去复读与行动推进。',
    intro: '本轮已启用场景一致性约束。以下 4 条内置一致性守则只约束描写与推进，不改变角色设定或当前情节：',
    rules: [
      '1. 空间与物理连续性：承接上一轮的位置、接触、手持物、冷暖与风雨；人物移动、拿放物品都要有过程，不得瞬移或凭空换手。',
      '2. 反全知与信息差：只写角色在场且被明确告知的信息；不在场、未听闻的事不可知情，不读心，也不靠无依据的直觉猜透他人秘密。',
      '3. 去复读与去 AI 说教腔：近几轮已出现的感官描写、招牌动作与话尾不要换词重演；杜绝说教、总结与强行圆场，保留角色卡的性格棱角与独特口吻。',
      '4. 情绪内驱与推进感：用语气、用词和实际动作表达情绪，避免原地反复犹豫；让本轮有真实可感的推进，而不是空转。',
    ],
  },
  builtinGroups: {
    time_and_scene: {
      key: 'time_and_scene',
      label: BUILTIN_SCENE_GROUP_LABELS.time_and_scene,
      summary: '记录剧情/现实时间、地点与环境氛围，同时联动世界书与过场图构图。',
      writable: true,
      fields: ['clockMode（现实/剧情时钟）', 'storyTime（剧情时间）', 'location / subLocation（地点与分区）', 'fixedAppearance（固定环境陈设）', 'weather（天气）', 'lightingAndEnv（光线氛围）'],
      promptSample: '{"timeAndScene":{"storyTime":"傍晚","location":"书房","fixedAppearance":"靠窗有一张桌子"}}',
    },
    present_and_spatial: {
      key: 'present_and_spatial',
      label: BUILTIN_SCENE_GROUP_LABELS.present_and_spatial,
      summary: '按人物记录站位、动作、手持物和持续的造型变化，供后续对话与过场图沿用。',
      writable: true,
      fields: ['present / upsertPresent（姓名、身份、位置、动作、手持物品、情绪神态、潜台词）', 'appearanceDelta（仍有效的外貌与穿着变化，省略沿用，空串恢复默认）', 'removePresentNames（移除离场人）', 'spatialRelations（人与物体的空间相对位置）'],
      promptSample: '{"upsertPresent":[{"name":"角色名","kind":"role","position":"窗边","holding":"咖啡杯","appearanceDelta":"头发已扎成高马尾，已脱下开衫"}],"spatialRelations":"隔着书桌"}',
    },
    character_profiles: {
      key: 'character_profiles',
      label: BUILTIN_SCENE_GROUP_LABELS.character_profiles,
      summary: '记录主要/在场与离场角色的长期外貌、当前穿着、离场去向与信息未知边界，联动世界书与过场图。',
      writable: true,
      fields: ['name（姓名）', 'status（在场 present / 离场 offscreen）', 'appearance（长期外貌）', 'clothing（当下衣着）', 'offscreenLocation / offscreenActivity（离场去向）', 'knowledgeBoundary（信息未知边界）'],
      promptSample: '{"characterProfiles":[{"name":"配角名","status":"offscreen","offscreenLocation":"走廊"}]}',
    },
    goals: {
      key: 'goals',
      label: BUILTIN_SCENE_GROUP_LABELS.goals,
      summary: '追踪当前剧情目标、未解悬念与推进状态，支持按标题增量更新或标记完成。',
      writable: true,
      fields: ['goals / upsertGoals（标题、进展摘要、状态 active/completed）', 'removeGoalTitles（移除目标）'],
      promptSample: '{"upsertGoals":[{"title":"阅读来信","status":"active","progress":"刚拆开信封"}]}',
    },
    relationship_and_tone: {
      key: 'relationship_and_tone',
      label: BUILTIN_SCENE_GROUP_LABELS.relationship_and_tone,
      summary: '维护当下对话氛围基调与双方互动张力变化。',
      writable: true,
      fields: ['tone（氛围基调）', 'relationshipDynamics（关系与互动动态）'],
      promptSample: '{"relationshipAndTone":{"tone":"平静"}}',
    },
    user_locked: {
      key: 'user_locked',
      label: BUILTIN_SCENE_GROUP_LABELS.user_locked,
      summary: '用户在「对话情景 → 编辑」中锁定的永久规则与主角外观；模型绝对只读，不可改写。',
      writable: false,
      fields: ['windowRules（本窗永久规则，最多 20 条）', 'protagonistAppearance（主角固定外观，可触发双人镜头锚定）'],
    },
    notes: {
      key: 'notes',
      label: BUILTIN_SCENE_GROUP_LABELS.notes,
      summary: '记录不宜归入其他栏目的短期细节或物品备忘（最多保留最新 10 条）。',
      writable: true,
      fields: ['notes / appendNotes / removeNotes（便签列表，最多 10 条）'],
      promptSample: '{"appendNotes":["桌上还有一封未拆的信"]}',
    },
  },
};

export function resolveSystemPresetDetails(
  details?: SystemDialoguePresetDetails,
): SystemDialoguePresetDetails {
  return details ?? FALLBACK_SYSTEM_PRESET_DETAILS;
}

const RESERVED_CUSTOM_KEYS = new Set([
  'timeAndScene', 'present', 'upsertPresent', 'spatialRelations', 'characterProfiles',
  'goals', 'upsertGoals', 'relationshipAndTone', 'notes', 'userLocked',
  'custom', 'removeCustomKeys', 'removePresentNames', 'removeGoalTitles',
  'appendNotes', 'removeNotes', 'changeFlags', 'capturedBlocks',
]);

const CUSTOM_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/u;

export interface RolePresetDraft {
  presetId: string;
  presetName: string;
  dialogueMode: 'chat' | 'story';
  storyAutoContinue: boolean;
  guardrailsEnabled: boolean;
  builtinGroupsFollowMode: boolean;
  builtinGroups: RoleBuiltinGroupsConfig;
  presetSnapshot: ImportedDialoguePreset | null;
  itemOverrides: RolePresetItemOverride[];
}

export function cloneBuiltinGroups(groups: RoleBuiltinGroupsConfig): RoleBuiltinGroupsConfig {
  return {
    time_and_scene: { ...groups.time_and_scene },
    present_and_spatial: { ...groups.present_and_spatial },
    character_profiles: { ...groups.character_profiles },
    goals: { ...groups.goals },
    relationship_and_tone: { ...groups.relationship_and_tone },
    user_locked: { ...groups.user_locked },
    notes: { ...groups.notes },
  };
}

export function createRolePresetDraft(saved: RoleDialoguePresetView): RolePresetDraft {
  return {
    presetId: saved.presetId,
    presetName: saved.presetName,
    dialogueMode: saved.dialogueMode,
    storyAutoContinue: saved.storyAutoContinue,
    guardrailsEnabled: saved.guardrailsEnabled,
    builtinGroupsFollowMode: saved.builtinGroupsFollowMode,
    builtinGroups: cloneBuiltinGroups(saved.builtinGroups),
    presetSnapshot: saved.presetSnapshot
      ? { ...saved.presetSnapshot, items: saved.presetSnapshot.items.map(item => ({ ...item })) }
      : null,
    itemOverrides: saved.itemOverrides.map(ov => ({ ...ov })),
  };
}

export function countRolePresetChanges(saved: RoleDialoguePresetView | null, draft: RolePresetDraft | null): number {
  if (!saved || !draft) return 0;
  let changes = 0;
  if (saved.presetId !== draft.presetId) changes += 1;
  if (saved.dialogueMode !== draft.dialogueMode) changes += 1;
  if (saved.storyAutoContinue !== draft.storyAutoContinue) changes += 1;
  if (saved.guardrailsEnabled !== draft.guardrailsEnabled) changes += 1;
  for (const key of BUILTIN_SCENE_GROUP_KEYS) {
    if (
      saved.builtinGroups[key].enabled !== draft.builtinGroups[key].enabled ||
      saved.builtinGroups[key].showInDialogue !== draft.builtinGroups[key].showInDialogue
    ) {
      changes += 1;
    }
  }
  if (draft.presetId !== SYSTEM_DIALOGUE_PRESET_ID && draft.presetSnapshot) {
    const savedOv = new Map(
      saved.itemOverrides
        .filter(ov => ov.presetId === draft.presetId)
        .map(ov => [ov.itemId, `${ov.enabled}:${ov.showInDialogue ?? ''}`]),
    );
    const draftOv = new Map(
      draft.itemOverrides
        .filter(ov => ov.presetId === draft.presetId)
        .map(ov => [ov.itemId, `${ov.enabled}:${ov.showInDialogue ?? ''}`]),
    );
    const allIds = new Set([...savedOv.keys(), ...draftOv.keys()]);
    for (const id of allIds) {
      if (savedOv.get(id) !== draftOv.get(id)) changes += 1;
    }
  }
  return changes;
}

export function buildSaveRolePresetPayload(
  saved: RoleDialoguePresetView,
  draft: RolePresetDraft,
): SaveRoleDialoguePresetInput {
  const payload: SaveRoleDialoguePresetInput = {
    presetId: draft.presetId,
    dialogueMode: draft.dialogueMode,
    storyAutoContinue: draft.dialogueMode === 'story' ? draft.storyAutoContinue : false,
    guardrailsEnabled: draft.guardrailsEnabled,
    expectedVersion: saved.version,
  };
  let groupsDirty = false;
  for (const key of BUILTIN_SCENE_GROUP_KEYS) {
    if (
      saved.builtinGroups[key].enabled !== draft.builtinGroups[key].enabled ||
      saved.builtinGroups[key].showInDialogue !== draft.builtinGroups[key].showInDialogue
    ) {
      groupsDirty = true;
      break;
    }
  }
  if (groupsDirty || !saved.builtinGroupsFollowMode) {
    payload.builtinGroups = cloneBuiltinGroups(draft.builtinGroups);
  }
  payload.itemOverrides = draft.itemOverrides.map(ov => ({ ...ov }));
  return payload;
}

export function effectivePresetItemFlags(
  draft: RolePresetDraft,
  item: DialoguePresetItem,
): { enabled: boolean; showInDialogue: boolean } {
  const ov = draft.itemOverrides.find(
    entry => entry.presetId === draft.presetId && entry.itemId === item.id,
  );
  return {
    enabled: ov?.enabled ?? item.enabled,
    showInDialogue: item.kind === 'prompt' ? false : (ov?.showInDialogue ?? item.showInDialogue),
  };
}

export function setPresetItemFlags(
  draft: RolePresetDraft,
  item: DialoguePresetItem,
  patch: Partial<{ enabled: boolean; showInDialogue: boolean }>,
): RolePresetDraft {
  const current = effectivePresetItemFlags(draft, item);
  const nextEnabled = patch.enabled ?? current.enabled;
  // 场景型条目遵循单开关约定：启用即在对话情景展示，停用即隐藏。
  const nextShow =
    item.kind === 'prompt'
      ? false
      : (patch.showInDialogue ?? (patch.enabled !== undefined ? nextEnabled : current.showInDialogue));
  const filtered = draft.itemOverrides.filter(
    entry => !(entry.presetId === draft.presetId && entry.itemId === item.id),
  );
  if (nextEnabled !== item.enabled || nextShow !== item.showInDialogue) {
    filtered.push({
      presetId: draft.presetId,
      itemId: item.id,
      enabled: nextEnabled,
      showInDialogue: nextShow,
    });
  }
  return { ...draft, itemOverrides: filtered };
}

export function updateBuiltinGroupSetting(
  draft: RolePresetDraft,
  key: BuiltinSceneGroupKey,
  patch: Partial<{ enabled: boolean; showInDialogue: boolean }>,
): RolePresetDraft {
  const groups = cloneBuiltinGroups(draft.builtinGroups);
  const nextEnabled = patch.enabled ?? groups[key].enabled;
  const nextShow = patch.showInDialogue ?? (patch.enabled !== undefined ? nextEnabled : groups[key].showInDialogue);
  groups[key] = { enabled: nextEnabled, showInDialogue: nextShow };
  return { ...draft, builtinGroupsFollowMode: false, builtinGroups: groups };
}

export interface TemplateItemDraft {
  id: string;
  title: string;
  kind: DialoguePresetItemKind;
  text: string;
  enabled: boolean;
  showInDialogue: boolean;
  customKey: string;
  customValueKind: CustomSceneValueKind;
  customDescription: string;
  captureOpen: string;
  captureClose: string;
}

export interface TemplateEditorDraft {
  editingId: string | null;
  name: string;
  description: string;
  items: TemplateItemDraft[];
}

export interface TemplateEditorIssue {
  field: 'name' | `item:${string}:title` | `item:${string}:text` | `item:${string}:customKey` | `item:${string}:captureOpen` | `item:${string}:captureClose`;
  message: string;
}

export function createEmptyTemplateItem(kind: DialoguePresetItemKind = 'prompt'): TemplateItemDraft {
  return {
    id: `item_${crypto.randomUUID().slice(0, 8)}`,
    title: '',
    kind,
    text: '',
    enabled: true,
    showInDialogue: kind !== 'prompt',
    customKey: '',
    customValueKind: 'text',
    customDescription: '',
    captureOpen: '<status>',
    captureClose: '</status>',
  };
}

export function createTemplateEditorDraft(source?: ImportedDialoguePreset | null): TemplateEditorDraft {
  if (!source) {
    return {
      editingId: null,
      name: '',
      description: '',
      items: [createEmptyTemplateItem('prompt')],
    };
  }
  return {
    editingId: source.id,
    name: source.name,
    description: source.description ?? '',
    items: source.items.map(item => ({
      id: item.id,
      title: item.title,
      kind: item.kind,
      text: item.text,
      enabled: item.enabled,
      showInDialogue: item.showInDialogue,
      customKey: item.customSchema?.key ?? '',
      customValueKind: item.customSchema?.valueKind ?? 'text',
      customDescription: item.customSchema?.description ?? '',
      captureOpen: item.captureTags?.open ?? '<status>',
      captureClose: item.captureTags?.close ?? '</status>',
    })),
  };
}

export function validateTemplateEditorDraft(draft: TemplateEditorDraft): TemplateEditorIssue[] {
  const issues: TemplateEditorIssue[] = [];
  if (!draft.name.trim()) {
    issues.push({ field: 'name', message: '请填写预设模板名称。' });
  }
  const seenKeys = new Set<string>();
  const seenOpenTags = new Set<string>();
  for (const item of draft.items) {
    if (!item.title.trim()) {
      issues.push({ field: `item:${item.id}:title`, message: '请填写条目标题。' });
    }
    if (!item.text.trim()) {
      issues.push({ field: `item:${item.id}:text`, message: '请填写提示词或说明正文。' });
    }
    if (item.kind === 'custom_scene') {
      const key = item.customKey.trim();
      if (!CUSTOM_KEY_RE.test(key) || RESERVED_CUSTOM_KEYS.has(key)) {
        issues.push({
          field: `item:${item.id}:customKey`,
          message: '键名须以字母开头（1~80 位字母/数字/_.-），且不能与内置字段冲突。',
        });
      } else if (seenKeys.has(key)) {
        issues.push({
          field: `item:${item.id}:customKey`,
          message: `自定义字段键名重复：${key}`,
        });
      } else {
        seenKeys.add(key);
      }
    }
    if (item.kind === 'tag_capture') {
      const open = item.captureOpen.trim();
      const close = item.captureClose.trim();
      const lowerOpen = open.toLowerCase();
      const lowerClose = close.toLowerCase();
      if (open.length < 2 || open.length > 64 || lowerOpen.startsWith('[[nd:') || lowerOpen.startsWith('[[/nd:')) {
        issues.push({
          field: `item:${item.id}:captureOpen`,
          message: '起始标签须为 2~64 位非 [[nd: 前缀文本。',
        });
      } else if (seenOpenTags.has(open)) {
        issues.push({
          field: `item:${item.id}:captureOpen`,
          message: `起始标签重复：${open}`,
        });
      } else {
        seenOpenTags.add(open);
      }
      if (close.length < 2 || close.length > 64 || close === open || lowerClose.startsWith('[[nd:') || lowerClose.startsWith('[[/nd:')) {
        issues.push({
          field: `item:${item.id}:captureClose`,
          message: '结束标签须与起始标签不同，且不能使用 [[nd: 前缀。',
        });
      }
    }
  }
  return issues;
}

export function templateDraftToInput(draft: TemplateEditorDraft): ManualDialoguePresetInput {
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    items: draft.items.map(item => ({
      id: item.id,
      title: item.title.trim(),
      kind: item.kind,
      text: item.text.trim(),
      enabled: item.enabled,
      showInDialogue: item.kind !== 'prompt',
      ...(item.kind === 'custom_scene'
        ? {
            customSchema: {
              key: item.customKey.trim(),
              valueKind: item.customValueKind,
              ...(item.customDescription.trim() ? { description: item.customDescription.trim() } : {}),
            },
          }
        : {}),
      ...(item.kind === 'tag_capture'
        ? {
            captureTags: {
              open: item.captureOpen.trim(),
              close: item.captureClose.trim(),
            },
          }
        : {}),
    })),
  };
}
