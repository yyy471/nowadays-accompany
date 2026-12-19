import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveOnboardingState, hasUsableChatBinding, modelSetup, type OnboardingSnapshot } from '../src/components/home/onboarding-steps.ts';
import { resolveEngineeringPoolHint } from '../src/extensions/engineering-hint.ts';

const snapshot = (overrides: Partial<OnboardingSnapshot> = {}): OnboardingSnapshot => ({
  hasRole: true,
  hasEnabledModelService: false,
  hasChatBinding: false,
  roleActive: false,
  roleStopped: false,
  ...overrides,
});

test('首页仅突出当前可执行的操作，不把历史入口算作配置步骤', () => {
  const next = (props: Partial<OnboardingSnapshot>) => deriveOnboardingState(snapshot(props));
  assert.equal(next({ hasRole: false }).action, 'create');
  assert.equal(next({ roleStopped: true }).label, '设置对话模型');
  assert.equal(next({ hasEnabledModelService: true, roleStopped: true }).label, '选择对话模型');
  const bound = { hasEnabledModelService: true, hasChatBinding: true };
  assert.equal(next(bound).action, 'status');
  assert.equal(next({ ...bound, stopping: true }).action, 'wait');
  assert.equal(next({ ...bound, roleStopped: true }).action, 'resume');
  assert.equal(next({ ...bound, roleActive: true }).action, 'chat');
});

test('已停用服务须直达原服务，不能借用其他服务的可用状态', () => {
  const binding = { capability: 'chat_model', modelName: 'offline', resourceId: 'bound', enabled: true };
  const resources = [
    { kind: 'model', resourceId: 'other', enabled: true },
    { kind: 'model', resourceId: 'bound', enabled: false },
  ];
  const setup = () => modelSetup(resources, [binding]);
  const state = () => deriveOnboardingState(snapshot({ ...setup(), roleActive: true }));
  assert.equal(state().action, 'enable');
  assert.equal(setup().disabledServiceId, 'bound');
  assert.equal(modelSetup([resources[1]], []).disabledServiceId, 'bound');
  resources[1].enabled = true;
  assert.equal(state().label, '开始对话');
  binding.enabled = false;
  assert.equal(state().action, 'configure');
  assert.equal(modelSetup([], [binding]).disabledServiceId, undefined);
});

test('对话绑定可用性：接受 chat_model 与 chat，忽略停用与缺失型号', () => {
  assert.equal(hasUsableChatBinding([{ capability: 'chat_model', resourceId: 'r', modelName: 'm', enabled: true }]), true);
  assert.equal(hasUsableChatBinding([{ capability: 'chat', resourceId: 'r', modelName: 'm' }]), true);
  assert.equal(hasUsableChatBinding([{ capability: 'memory_model', resourceId: 'r', modelName: 'm', enabled: true }]), false);
  assert.equal(hasUsableChatBinding([{ capability: 'chat_model', resourceId: 'r', modelName: 'm', enabled: false }]), false);
  assert.equal(hasUsableChatBinding([{ capability: 'chat_model', resourceId: 'r', modelName: '', enabled: true }]), false);
  assert.equal(hasUsableChatBinding([{ capability: 'chat_model', resourceId: '  ', modelName: 'm', enabled: true }]), false);
  assert.equal(hasUsableChatBinding([]), false);
});

const readyMember = { resourceId: 'r', modelName: 'm', enabled: true, resourceName: '模型', state: 'ready' as const, retryAfterSeconds: null };

test('工程池提示：未配置模型池时给出空池引导', () => {
  const hint = resolveEngineeringPoolHint({ enabled: true, readiness: 'empty', members: [] });
  assert.deepEqual(hint, {
    kind: 'empty',
    title: '尚未添加工程模型',
    detail: '制作扩展需要单独的工程模型。',
    actionLabel: '添加工程模型',
  });
  // 未启用但 enabled 为真却没有任何成员，同样视为空池。
  assert.equal(resolveEngineeringPoolHint({ enabled: true, readiness: 'unbound', members: [] })?.kind, 'empty');
});

test('工程池提示：工程关闭时提示开启', () => {
  assert.deepEqual(resolveEngineeringPoolHint({ enabled: false, readiness: 'disabled', members: [] }), {
    kind: 'disabled',
    title: '扩展制作未开启',
    detail: '开启后可请主角色制作扩展。',
    actionLabel: '设置扩展制作',
  });
});

test('工程池提示：就绪、成员耗尽或尚未读取时不打扰', () => {
  assert.equal(resolveEngineeringPoolHint({ enabled: true, readiness: 'ready', members: [readyMember] }), null);
  assert.equal(resolveEngineeringPoolHint({ enabled: true, readiness: 'exhausted', members: [readyMember] }), null);
  assert.equal(resolveEngineeringPoolHint(null), null);
  assert.equal(resolveEngineeringPoolHint(undefined), null);
});
