import assert from 'node:assert/strict';
import test from 'node:test';
import { engineeringAddErrors, isOrdinaryResource, memberInputs, memberStatus, moveMember, type EngineeringMember, type MemberSummary } from '../src/components/config/engineering-settings.ts';
import { mergeBindingDrafts } from '../src/components/model/binding-merge.ts';
import { createServer } from 'vite';
import { after } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { editEngineeringMember, executorSources, probeMessage, removeEngineeringMember, type EngineeringExecutor } from '../src/components/config/engineering-settings.ts';

const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
after(() => vite.close());
const { ShellSetting } = await vite.ssrLoadModule('/src/components/config/ShellSetting.tsx');

const first: MemberSummary = { resourceId: 'a', modelName: 'shared', enabled: true, resourceName: '源 A', state: 'cooldown', retryAfterSeconds: 180 };
const second: MemberSummary = { ...first, resourceId: 'b', enabled: false, state: 'disabled', retryAfterSeconds: null };

test('移除池成员只同步撤销相关授权，保留同名其他来源与全部兼容成员策略', () => {
  const executor: EngineeringExecutor = {
    id: 'pi', displayName: 'Pi', driver: 'sdk', enabled: true, modelProtocols: ['openai-chat'],
    hasCustomPath: false, installed: true, version: null, readiness: 'ready', compatibleCount: 1, retryAfterSeconds: null,
    allowedMembers: executorSources([first, second], [first, second]),
  };
  const patch = removeEngineeringMember({
    revision: 7, mode: 'priority', allowShell: false, enabled: true, readiness: 'ready', members: [first, second],
    executors: [executor, { ...executor, id: 'other', allowedMembers: null }],
  }, first);
  assert.deepEqual(patch, {
    members: [{ resourceId: 'b', modelName: 'shared', enabled: false }],
    executors: [{ id: 'pi', allowedMembers: [{ resourceId: 'b', modelName: 'shared' }] }],
  });
  assert.equal(executor.allowedMembers?.length, 2);
  const settings = {
    revision: 7, mode: 'priority' as const, allowShell: false, enabled: true, readiness: 'ready' as const,
    members: [first, { ...second, contextWindow: 65536, maxTokens: 16384 }],
    executors: [executor, { ...executor, id: 'any', allowedMembers: null }, { ...executor, id: 'none', allowedMembers: [] }],
  };
  const draft = { resourceId: 'new', modelName: 'new-model' };
  assert.deepEqual(editEngineeringMember(settings, second, draft), {
    members: [{ resourceId: 'a', modelName: 'shared', enabled: true }, { ...draft, enabled: false, contextWindow: 65536 }],
    executors: [{ id: 'pi', allowedMembers: [{ resourceId: 'a', modelName: 'shared' }, draft] }],
  });
  assert.equal(editEngineeringMember(settings, draft, draft), null);
});

test('执行器授权按服务和型号匹配，只提交池中仍存在的成员', () => {
  assert.deepEqual(executorSources([first, second], [second]), [{ resourceId: 'b', modelName: 'shared' }]);
  assert.deepEqual(executorSources([first], [second]), []);
  assert.deepEqual(executorSources([first, second], []), []);
  assert.match(probeMessage({ installed: true, version: '1.2.3' }), /1\.2\.3/);
  assert.match(probeMessage({ installed: false, version: null, reason: 'ENGINEERING_CLI_VERSION_UNKNOWN' }), /无法读取版本/);
  assert.match(probeMessage({ installed: false, version: null, reason: 'ENGINEERING_MANIFEST_INVALID' }), /清单无效/);
  assert.match(probeMessage({ installed: false, version: null, reason: 'ENGINEERING_SDK_NOT_FOUND' }), /缺少执行器依赖/);
  assert.match(probeMessage({ installed: false, version: null, reason: 'ENGINEERING_ENTRY_MISSING' }), /安装不完整/);
  assert.match(probeMessage({ installed: false, version: null, reason: 'ENGINEERING_EXECUTABLE_INVALID' }), /指定的程序/);
});

test('工程执行器控件使用服务清单，新产品、停用与旧设置共存', async () => {
  const { EngineeringExecutors } = await vite.ssrLoadModule('/src/components/config/EngineeringExecutors.tsx');
  const { ConfirmProvider } = await vite.ssrLoadModule('/src/ui/confirm.tsx');
  const render = (settings: object) => renderToStaticMarkup(createElement(ConfirmProvider, null, createElement(EngineeringExecutors, {
    settings, blocked: false, save: async () => true, refresh: () => {}, addModel: () => {},
  })));
  assert.equal(render({ members: [] }), '');
  const markup = render({ enabled: false, members: [first, { ...second, resourceName: '源 B' }], defaultExecutorId: 'fixture', executors: [{
    id: 'fixture', displayName: '第四个产品', driver: 'cli', modelProtocols: ['fixture-protocol'], installed: false,
    enabled: true, allowedMembers: [second], hasCustomPath: true, compatibleCount: 1, readiness: 'disabled',
  }] });
  assert.match(markup, /第四个产品/);
  assert.match(markup, /aria-label="启用 第四个产品"/);
  assert.match(markup, /fixture-protocol/);
  assert.match(markup, /工程已关闭/);
  assert.match(markup, /检测版本/);
  assert.match(markup, /恢复自动查找/);
  assert.match(markup, /指定位置已失效/);
  assert.doesNotMatch(markup, /可执行文件的完整路径/);
  assert.match(markup, /已使用自定义位置/);
  assert.match(markup, /源 B · shared/);
  assert.match(markup, /<h4/);
  const renderPool = (compatibleMembers: EngineeringMember[]) => render({ enabled: true, members: [first, { ...second, resourceName: '源 B' }],
    executors: [{ id: 'codex', displayName: 'Codex CLI', driver: 'cli', modelProtocols: ['openai-responses'],
      enabled: true, allowedMembers: [], compatibleMembers, compatibleCount: 0, readiness: 'empty' }] });
  assert.match(renderPool([first]), /源 A · shared/);
  assert.doesNotMatch(renderPool([first]), /源 B · shared/);
  assert.match(renderPool([]), /请检查协议和模型参数上限/);
  assert.doesNotMatch(markup, /DeepSeek 官方 Chat 服务可共用同一工程模型/);
  assert.match(markup, /不适用深度思考与 Token 上限设置/);
});

test('工程排序保留独立服务和启停状态，提交字段只包含有序成员', () => {
  const members = [first, second];
  const moved = moveMember(members, 1, -1);
  assert.deepEqual(moved, [
    { resourceId: 'b', modelName: 'shared', enabled: false },
    { resourceId: 'a', modelName: 'shared', enabled: true },
  ]);
  assert.deepEqual(moveMember(moved, 0, 1), memberInputs(members));
  assert.equal(members[0], first);
});

test('工程成员可选模型参数在排序与提交字段中保留', () => {
  const members: EngineeringMember[] = [
    { resourceId: 'a', modelName: 'shared', enabled: true, maxTokens: 32768, thinkingLevel: 'medium' },
    { resourceId: 'b', modelName: 'shared', enabled: false, contextWindow: 200000 },
  ];
  assert.deepEqual(memberInputs(members), [
    { resourceId: 'a', modelName: 'shared', enabled: true, maxTokens: 32768, thinkingLevel: 'medium' },
    { resourceId: 'b', modelName: 'shared', enabled: false, contextWindow: 200000 },
  ]);
  assert.deepEqual(moveMember(members, 1, -1), [
    { resourceId: 'b', modelName: 'shared', enabled: false, contextWindow: 200000 },
    { resourceId: 'a', modelName: 'shared', enabled: true, maxTokens: 32768, thinkingLevel: 'medium' },
  ]);
  assert.deepEqual(memberInputs([{ resourceId: 'c', modelName: 'plain', enabled: true }]),
    [{ resourceId: 'c', modelName: 'plain', enabled: true }]);
});

test('本地冷却倒计时归零后等待服务报告恢复', () => {
  assert.equal(memberStatus(first, 179), '冷却中 · 1 秒');
  assert.equal(memberStatus(first, 200), '等待刷新');
  assert.equal(memberStatus(second, 0), '已停用');
  assert.equal(memberStatus({ ...first, state: 'maintenance' }, 300), '维护中');
});

test('添加成员按项校验：服务、型号、Token 与重复项分开标记', () => {
  assert.deepEqual(
    engineeringAddErrors({ resourceId: '', modelName: '', maxTokens: '' }, { serviceAvailable: false, duplicate: false }),
    { resourceId: '请选择模型服务', modelName: '请填写模型名' },
  );
  assert.deepEqual(
    engineeringAddErrors({ resourceId: 'a', modelName: '  ', maxTokens: '' }, { serviceAvailable: true, duplicate: false }),
    { modelName: '请填写模型名' },
  );
  assert.deepEqual(
    engineeringAddErrors({ resourceId: 'a', modelName: 'm', maxTokens: '' }, { serviceAvailable: true, duplicate: true }),
    { modelName: '这个服务和型号已在列表中' },
  );
  // Token 留空按协议自动；非整数或越界给出同一条原因。
  assert.deepEqual(
    engineeringAddErrors({ resourceId: 'a', modelName: 'm', maxTokens: '  ' }, { serviceAvailable: true, duplicate: false }),
    {},
  );
  for (const maxTokens of ['1023', '131073', '1.5', 'abc']) {
    assert.deepEqual(
      engineeringAddErrors({ resourceId: 'a', modelName: 'm', maxTokens }, { serviceAvailable: true, duplicate: false }),
      { maxTokens: '最大输出 Token 需为 1024～131072 的整数' },
    );
  }
  assert.deepEqual(
    engineeringAddErrors({ resourceId: 'a', modelName: 'm', maxTokens: '32768' }, { serviceAvailable: true, duplicate: false }),
    {},
  );
  // 缺服务与型号重复各自独立标记，调用方按服务优先聚焦。
  assert.deepEqual(
    engineeringAddErrors({ resourceId: '', modelName: 'm', maxTokens: '' }, { serviceAvailable: false, duplicate: true }),
    { resourceId: '请选择模型服务', modelName: '这个服务和型号已在列表中' },
  );
});

test('普通扩展入口识别两种内置工程标记，保留普通 MCP 和同名外部服务', () => {
  const base = { kind: 'mcp', config: { command: 'node' } };
  assert.equal(isOrdinaryResource(base), true);
  assert.equal(isOrdinaryResource({ ...base, adminSeatOnly: true }), false);
  assert.equal(isOrdinaryResource({ ...base, config: { command: 'nowadays-pi' } }), false);
});

test('普通 MCP 保存发生修订冲突时沿用服务端的隐藏工程绑定，包含显式解绑', () => {
  const pi = { capability: 'mcp', resourceId: 'pi', enabled: true };
  const ordinary = { capability: 'mcp', resourceId: 'ordinary', enabled: true };
  for (const latest of [[pi], [{ ...pi, enabled: false }], []]) {
    const result = mergeBindingDrafts({ scope: 'ext', base: [pi], draft: [pi, ordinary], latest });
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.items, [...latest, ordinary]);
  }
});

test('工程 Shell 默认关闭，说明风险并仅提交修改字段', () => {
  const patches: unknown[] = [];
  const section = ShellSetting({ disabled: false, save: (patch: unknown) => patches.push(patch) });
  const [toggle, caption] = section.props.children;
  assert.equal(toggle.props.checked, false);
  assert.equal(toggle.props.label, '允许内置执行器使用完整本机 Shell（高风险）');
  assert.match(caption.props.children, /外部 CLI 不开放/);
  assert.match(caption.props.children, /访问和修改本机文件并执行系统命令/);
  assert.match(caption.props.children, /仅影响新任务/);
  assert.doesNotMatch(caption.props.children, /draft_test/);
  toggle.props.onCheckedChange(true);
  assert.deepEqual(patches, [{ allowShell: true }]);
  const saved = ShellSetting({ allowShell: true, disabled: false, save: (patch: unknown) => patches.push(patch) });
  const [savedToggle] = saved.props.children;
  assert.equal(savedToggle.props.checked, true);
  savedToggle.props.onCheckedChange(false);
  assert.deepEqual(patches, [{ allowShell: true }, { allowShell: false }]);
});
