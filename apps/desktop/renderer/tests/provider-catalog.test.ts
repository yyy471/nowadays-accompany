import test from 'node:test';
import assert from 'node:assert/strict';
import { compatibleModels, describeCapabilities, pricingDraft, pricingOf, textCandidates } from '../src/components/model/model-catalog.ts';
import { modelTestNote, defaultModelBaseUrl, MODEL_ADAPTER_OPTIONS } from '../src/components/model/model-picker.ts';
import { createImageForm, validateImageForm, toImagePayload, evaluateImageConnectionTest } from '../src/image-config.ts';
import { voiceServiceCacheKey } from '../src/components/voice/voice-cache.ts';
import { toVoiceServiceConfig, voiceServiceIssues, createVoiceForm, syncVoiceFormServices } from '../src/voice-config.ts';

test('目录按用途筛选，厂商声明、未知与测试结论分开', () => {
  const list = ['chat', 'manual', 'example-embedding', 'declared'];
  const caps = { chat: { vision: true, tools: true }, declared: { embedding: true, text: false } };
  assert.deepEqual(compatibleModels(list, caps, 'text'), ['chat', 'manual']);
  assert.deepEqual(compatibleModels(list, caps, 'embedding'), ['example-embedding', 'declared']);
  assert.deepEqual(textCandidates(list, ['chat', 'online'], caps), ['chat', 'manual', 'online']);
  assert.deepEqual(textCandidates(['local'], undefined), ['local']);
  assert.match(describeCapabilities(caps.chat), /厂商声明.*识图.*工具/);
  assert.equal(describeCapabilities(undefined), '');
  assert.match(modelTestNote({ ok: true, replyComplete: false }), /截断.*未验证/);
  for (const key of ['ark','bailian','siliconflow','hunyuan','ollama']) {
    assert.ok(MODEL_ADAPTER_OPTIONS.some(item => item.value === key));
    assert.match(defaultModelBaseUrl(key), /^https?:\/\//);
  }
});

test('单价按型号保存，零价有效，缺失价格保留为空', () => {
  const draft = pricingDraft(null);
  assert.equal(pricingOf(draft), undefined);
  assert.throws(() => pricingOf({ ...draft, input: '10' }));
  assert.throws(() => pricingOf({ ...draft, model: 'm', input: '-1', output: '1' }));
  assert.deepEqual(pricingOf({ ...draft, model: 'm', input: '0', output: '0.2' }), { model: 'm', currency: 'CNY', input: 0, output: 0.2 });
});

test('新工作流免填模型，解除绑定后回到旧模板，已选择的错误输出不能报测试通过', () => {
  const form = createImageForm(null);
  form.serviceId = 'img';
  form.workflows = { person: { source: 'server', name: 'demo.json', graph: {}, hash: 'a'.repeat(64),
    output: '9', mapping: { prompt: '1.text' }, negativeMode: 'keep' } };
  assert.deepEqual(validateImageForm(form), []);
  assert.deepEqual(toImagePayload(form).workflows, form.workflows);
  form.workflows = null;
  assert.equal(toImagePayload(form).workflows, null);
  const state = evaluateImageConnectionTest({ reachable: true, comfyuiVersion: '0.45.0', missingNodes: [],
    workflowReady: false, issues: ['3.vae_name 缺少选项'], models: [], devices: [] });
  assert.equal(state.role, 'alert');
  assert.match(state.text, /vae_name/);
  const cloud = { cloud: true, reachable: true, comfyuiVersion: null, missingNodes: [], workflowReady: true, models: ['a'], devices: [] };
  assert.equal(evaluateImageConnectionTest(cloud, 'a').role, 'status');
  assert.equal(evaluateImageConnectionTest(cloud, 'b').role, 'alert');
});

test('云端语音草稿仅传模型及密钥变量名', () => {
  const speech = { model: 'gpt-4o-mini-tts', keyEnv: 'VOICE_KEY' };
  const config = { protocol: 'nowadays-tts-v1' as const, baseUrl: 'https://example.invalid/v1', speech };
  assert.equal(voiceServiceIssues({ ...config, name: 'voice', speech: { ...speech, keyEnv: 'sk-invalid' } })[0]?.field, 'keyEnv');
  assert.notEqual(voiceServiceCacheKey({ config }), voiceServiceCacheKey({ config: { ...config, speech: { ...speech, model: 'changed' } } }));
  assert.equal(syncVoiceFormServices(createVoiceForm(null), [{ config, serviceId: 's', name: 'cloud', enabled: true }]).sourceKind, 'preset');
  assert.deepEqual(toVoiceServiceConfig({ protocol: 'nowadays-tts-v1', baseUrl: 'https://example.invalid/v1/', speech }),
    { protocol: 'nowadays-tts-v1', baseUrl: 'https://example.invalid/v1', speech });
});
