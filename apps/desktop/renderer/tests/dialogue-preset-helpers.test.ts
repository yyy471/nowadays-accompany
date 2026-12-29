import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { builtinWritingStyles } from '../../../backend/src/domain/writing-style.ts';
import type { RoleBuiltinGroupsConfig, RoleDialoguePresetView } from '../src/conversation/api-types.ts';
import { BUILTIN_SCENE_GROUP_KEYS } from '../src/conversation/scene-state.ts';
import {
  buildSaveRolePresetPayload,
  countRolePresetChanges,
  createEmptyTemplateItem,
  createRolePresetDraft,
  restoreRoleVoice,
  createTemplateEditorDraft,
  effectivePresetItemFlags,
  resolveSystemPresetDetails,
  setPresetItemFlags,
  templateDraftToInput,
  updateBuiltinGroupSetting,
  validateTemplateEditorDraft,
} from '../src/components/config/role/dialogue-preset-helpers.ts';

function defaultGroups(): RoleBuiltinGroupsConfig {
  return {
    time_and_scene: { enabled: true, showInDialogue: true },
    present_and_spatial: { enabled: true, showInDialogue: true },
    character_profiles: { enabled: false, showInDialogue: true },
    goals: { enabled: true, showInDialogue: true },
    relationship_and_tone: { enabled: true, showInDialogue: true },
    user_locked: { enabled: true, showInDialogue: true },
    notes: { enabled: true, showInDialogue: true },
  };
}

function makeSavedRolePreset(): RoleDialoguePresetView {
  const builtinGroups = defaultGroups();
  return {
    roleId: 'role_1',
    presetId: 'tpl_rpg',
    presetName: 'RPG 冒险预设',
    dialogueMode: 'story',
    storyAutoContinue: true,
    guardrailsEnabled: true,
    builtinGroupsFollowMode: false,
    builtinGroups,
    itemOverrides: [],
    presetSnapshot: {
      id: 'tpl_rpg',
      name: 'RPG 冒险预设',
      description: '奇幻地下城',
      sourceKind: 'manual',
      isBuiltin: false,
      itemCount: 3,
      sceneItemCount: 2,
      templateVersion: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
      skipped: [],
      items: [
        {
          id: 'p1',
          title: '叙事基调',
          kind: 'prompt',
          text: '保持第二人称沉浸描写',
          enabled: true,
          showInDialogue: false,
        },
        {
          id: 'c1',
          title: '角色装备',
          kind: 'custom_scene',
          text: '记录当前装备变化',
          enabled: true,
          showInDialogue: true,
          customSchema: { key: 'equipment', valueKind: 'list', description: '随身装备清单' },
        },
        {
          id: 't1',
          title: '心声',
          kind: 'tag_capture',
          text: '用标签包裹内心想法',
          enabled: true,
          showInDialogue: false,
          captureTags: { open: '<thought>', close: '</thought>' },
        },
      ],
    },
    version: 4,
    latestTemplateVersion: 1,
    latestTemplateDeleted: false,
    templateUpdateAvailable: false,
    migratedFromMixedWindows: false,
    updatedAt: '2026-12-01T00:00:00.000Z',
    effective: {
      presetId: 'tpl_rpg',
      presetName: 'RPG 冒险预设',
      dialogueMode: 'story',
      storyAutoContinue: true,
      guardrailsEnabled: true,
      enabledBuiltinGroups: BUILTIN_SCENE_GROUP_KEYS.filter(key => builtinGroups[key].enabled),
      visibleBuiltinGroups: BUILTIN_SCENE_GROUP_KEYS.filter(
        key => builtinGroups[key].enabled && builtinGroups[key].showInDialogue,
      ),
      promptItems: [],
      customItems: [],
      captureItems: [],
    },
  };
}

describe('dialogue-preset-helpers', () => {
  it('同一份角色文风按改动保存，取消时显式清空，旧配置不引入额外字段', () => {
    const saved = makeSavedRolePreset();
    const draft = createRolePresetDraft(saved);
    const writing = { card: builtinWritingStyles[1]!, extra: '禁止模糊描写' };
    assert.ok(!Object.hasOwn(buildSaveRolePresetPayload(saved, draft), 'writing'));
    assert.equal(countRolePresetChanges(saved, { ...draft, writing }), 1);
    assert.deepEqual(buildSaveRolePresetPayload(saved, { ...draft, writing }).writing, writing);
    assert.deepEqual(createRolePresetDraft({ ...saved, writing }).writing, writing);
    assert.equal(buildSaveRolePresetPayload({ ...saved, writing }, draft).writing, null);
  });

  it('computes dirty counts, item overrides, and normalized save payloads', () => {
    const saved = makeSavedRolePreset();
    let draft = createRolePresetDraft(saved);
    assert.equal(countRolePresetChanges(saved, draft), 0);

    // Single toggle syncs builtin group and non-prompt item visibility
    draft = updateBuiltinGroupSetting(draft, 'character_profiles', { enabled: true });
    assert.deepEqual(draft.builtinGroups.character_profiles, { enabled: true, showInDialogue: true });
    const promptItem = saved.presetSnapshot!.items[0]!;
    draft = setPresetItemFlags(draft, promptItem, { showInDialogue: true, enabled: false });
    const customItem = saved.presetSnapshot!.items[1]!;
    draft = setPresetItemFlags(draft, customItem, { enabled: false });

    // prompt items must never set showInDialogue=true; scene items follow enabled
    assert.deepEqual(effectivePresetItemFlags(draft, promptItem), {
      enabled: false,
      showInDialogue: false,
    });
    assert.deepEqual(effectivePresetItemFlags(draft, customItem), {
      enabled: false,
      showInDialogue: false,
    });

    const details = resolveSystemPresetDetails();
    assert.equal(details.guardrails.title, '防穿帮与防复读约束');
    assert.equal(details.guardrails.rules.length, 5);
    assert.equal(details.builtinGroups.user_locked.writable, false);

    // Switching to chat clears storyAutoContinue in save payload
    draft = { ...draft, dialogueMode: 'chat', guardrailsEnabled: false };
    assert.equal(countRolePresetChanges(saved, draft), 5);

    const payload = buildSaveRolePresetPayload(saved, draft);
    assert.equal(payload.dialogueMode, 'chat');
    assert.equal(payload.storyAutoContinue, false);
    assert.equal(payload.guardrailsEnabled, false);
    assert.equal(payload.expectedVersion, 4);
    assert.equal(payload.builtinGroups?.character_profiles.enabled, true);
    assert.equal(payload.itemOverrides?.length, 2);
  });

  it('validates custom keys, duplicate tags, and reserved names in template editor', () => {
    const draft = createTemplateEditorDraft(null);
    const invalidCustom = createEmptyTemplateItem('custom_scene');
    invalidCustom.title = '属性';
    invalidCustom.text = '追踪基础属性';
    invalidCustom.customKey = 'timeAndScene'; // reserved key

    const invalidCapture1 = createEmptyTemplateItem('tag_capture');
    invalidCapture1.title = '系统标签';
    invalidCapture1.text = '禁止 nd 前缀';
    invalidCapture1.captureOpen = '[[nd:secret]]';
    invalidCapture1.captureClose = '[[/nd:secret]]';

    const invalidCapture2 = createEmptyTemplateItem('tag_capture');
    invalidCapture2.title = '相同标签';
    invalidCapture2.text = '起止相同';
    invalidCapture2.captureOpen = '<mood>';
    invalidCapture2.captureClose = '<mood>';

    draft.name = '  ';
    draft.items = [invalidCustom, invalidCapture1, invalidCapture2];
    const issues = validateTemplateEditorDraft(draft);
    const fields = new Set(issues.map(issue => issue.field));

    assert.ok(fields.has('name'));
    assert.ok(fields.has(`item:${invalidCustom.id}:customKey`));
    assert.ok(fields.has(`item:${invalidCapture1.id}:captureOpen`));
    assert.ok(fields.has(`item:${invalidCapture2.id}:captureClose`));
  });

  it('serializes valid mixed B3 template cleanly', () => {
    const draft = createTemplateEditorDraft(null);
    draft.name = '探案状态模板';
    draft.description = '适用于推理剧本';

    const prompt = createEmptyTemplateItem('prompt');
    prompt.title = '推理原则';
    prompt.text = '只依据已出现的线索推理';

    const kvItem = createEmptyTemplateItem('custom_scene');
    kvItem.title = '角色状态';
    kvItem.text = '追踪体力与理智值';
    kvItem.customKey = 'rpg_stats';
    kvItem.customValueKind = 'kv';
    kvItem.customDescription = '数值键值表';

    const captureItem = createEmptyTemplateItem('tag_capture');
    captureItem.title = '内心独白';
    captureItem.text = '用 <inner>...</inner> 输出';
    captureItem.captureOpen = '<inner>';
    captureItem.captureClose = '</inner>';

    draft.items = [prompt, kvItem, captureItem];
    assert.deepEqual(validateTemplateEditorDraft(draft), []);

    const payload = templateDraftToInput(draft);
    assert.equal(payload.name, '探案状态模板');
    assert.equal(payload.items[0]?.showInDialogue, false);
    assert.deepEqual(payload.items[1]?.customSchema, {
      key: 'rpg_stats',
      valueKind: 'kv',
      description: '数值键值表',
    });
    assert.deepEqual(payload.items[2]?.captureTags, {
      open: '<inner>',
      close: '</inner>',
    });
  });
});

it('恢复角色原声只清除额外文风，保留其他草稿和原版本', () => {
  const saved = { ...makeSavedRolePreset(), writing: { card: builtinWritingStyles[0]!, extra: '旧要求' } };
  const draft = createRolePresetDraft(saved);
  const restored = restoreRoleVoice(draft);
  assert.equal(countRolePresetChanges(saved, restored), 1);
  assert.equal(buildSaveRolePresetPayload(saved, restored).writing, null);
  assert.deepEqual(restored.builtinGroups, saved.builtinGroups);
  assert.equal(draft.writing?.extra, '旧要求');
  assert.deepEqual(restoreRoleVoice(restored), restored);
});
