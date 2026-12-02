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
} from '../../../conversation/api-types';
import { BUILTIN_SCENE_GROUP_KEYS } from '../../../conversation/scene-state';

export const SYSTEM_DIALOGUE_PRESET_ID = 'system';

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
  const nextShow = item.kind === 'prompt' ? false : (patch.showInDialogue ?? current.showInDialogue);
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
  groups[key] = { ...groups[key], ...patch };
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
      showInDialogue: item.kind === 'prompt' ? false : item.showInDialogue,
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
