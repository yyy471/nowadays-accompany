import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WindowSceneState } from '../src/conversation/api-types.ts';
import {
  BUILTIN_SCENE_GROUP_KEYS,
  cloneWindowSceneState,
  hasBuiltinGroupContent,
  hasCustomValueContent,
  normalizeWindowSceneStateForSave,
} from '../src/conversation/scene-state.ts';

function emptySceneState(): WindowSceneState {
  return {
    timeAndScene: {
      clockMode: 'realtime',
      storyTime: '',
      location: '',
      subLocation: '',
      fixedAppearance: '',
      weather: '',
      lightingAndEnv: '',
    },
    present: [],
    spatialRelations: '',
    characterProfiles: [],
    goals: [],
    relationshipAndTone: { tone: '', relationshipDynamics: '' },
    userLocked: { windowRules: [], protagonistAppearance: '' },
    notes: [],
    custom: {},
    capturedBlocks: {},
  };
}

describe('scene-state B3 helpers', () => {
  it('exposes the 7 unified builtin scene group keys', () => {
    assert.deepEqual(BUILTIN_SCENE_GROUP_KEYS, [
      'time_and_scene',
      'present_and_spatial',
      'character_profiles',
      'goals',
      'relationship_and_tone',
      'user_locked',
      'notes',
    ]);
  });

  it('detects empty vs populated content across unified builtin groups and custom values', () => {
    const state = emptySceneState();
    for (const key of BUILTIN_SCENE_GROUP_KEYS) {
      assert.equal(hasBuiltinGroupContent(state, key), false);
    }

    state.spatialRelations = '窗边桌子距离大门三步';
    assert.equal(hasBuiltinGroupContent(state, 'present_and_spatial'), true);

    state.spatialRelations = '';
    state.present.push({
      name: '林夏',
      kind: 'role',
      position: '窗边',
      action: '端着咖啡',
      holding: '手机',
      appearanceDelta: '',
      mood: '高兴',
      subtext: '',
    });
    assert.equal(hasBuiltinGroupContent(state, 'present_and_spatial'), true);

    assert.equal(hasCustomValueContent(undefined), false);
    assert.equal(hasCustomValueContent({ kind: 'text', value: '   ' }), false);
    assert.equal(hasCustomValueContent({ kind: 'text', value: 'Lv.12' }), true);
    assert.equal(hasCustomValueContent({ kind: 'list', items: ['', '  '] }), false);
    assert.equal(hasCustomValueContent({ kind: 'list', items: ['铁剑'] }), true);
    assert.equal(hasCustomValueContent({ kind: 'kv', entries: { HP: '  ' } }), false);
    assert.equal(hasCustomValueContent({ kind: 'kv', entries: { HP: '80/100' } }), true);
  });

  it('deep-clones and normalizes custom text/kv/list fields and capturedBlocks on save', () => {
    const state = emptySceneState();
    state.custom = {
      stats: { kind: 'kv', entries: { ' HP ': ' 90 ', Empty: '   ' } },
      bag: { kind: 'list', items: [' 钥匙 ', '', '笔记本 '] },
      rank: { kind: 'text', value: '  黄金级  ' },
      blankText: { kind: 'text', value: '   ' },
    };
    state.capturedBlocks = {
      thought: '  真奇怪…  ',
      ignored: '   ',
    };

    const cloned = cloneWindowSceneState(state);
    if (cloned.custom?.stats?.kind === 'kv') {
      cloned.custom.stats.entries[' HP '] = '10';
    }
    assert.equal((state.custom.stats as { kind: 'kv'; entries: Record<string, string> }).entries[' HP '], ' 90 ');

    const normalized = normalizeWindowSceneStateForSave(state);
    assert.deepEqual(normalized.custom, {
      bag: { kind: 'list', items: ['钥匙', '笔记本'] },
      rank: { kind: 'text', value: '黄金级' },
      stats: { kind: 'kv', entries: { HP: '90' } },
    });
    assert.deepEqual(normalized.capturedBlocks, {
      thought: '真奇怪…',
    });
  });
});
