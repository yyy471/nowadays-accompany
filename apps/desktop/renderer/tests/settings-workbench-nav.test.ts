import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MISSING_SERVICE_MESSAGE,
  applyWorkspaceNavigationIntent,
  clearPendingRestore,
  computeActiveLocalAnchor,
  createInitialWorkbenchCatalogState,
  enterSectionList,
  filterServiceEntries,
  getListSnapshot,
  openServiceDetail,
  pickRestoredRowId,
  removeServiceFromWorkbench,
  resolvePendingServiceTarget,
  returnToList,
  switchServiceInDetail,
  switchServiceKind,
  updateListSearch,
} from '../src/components/config/settings-workbench-nav.ts';

test('普通进入分区一律落到清单视图（即使 0 或 1 项）', () => {
  const initial = createInitialWorkbenchCatalogState();
  assert.equal(initial.mode, 'list');
  assert.equal(initial.selectedId, '');

  const entered = enterSectionList(openServiceDetail(initial, 'model', 'm1', 120), 'model');
  assert.equal(entered.mode, 'list');
  assert.equal(entered.selectedId, '');
  assert.equal(entered.pendingTarget, null);
});

test('新建意图优先于 resourceId：落到清单并取消旧定位', () => {
  let state = createInitialWorkbenchCatalogState();
  state = applyWorkspaceNavigationIntent(state, { key: 1, kind: 'model', resourceId: 'm1' });
  assert.deepEqual(state.pendingTarget, { key: 1, kind: 'model', id: 'm1' });

  state = applyWorkspaceNavigationIntent(state, { key: 2, kind: 'model', resourceId: 'm1', isCreate: true });
  assert.equal(state.mode, 'list');
  assert.equal(state.selectedId, '');
  assert.equal(state.pendingTarget, null);
  assert.equal(state.missingNotice, null);
});

test('深链等待目录就绪后直达详情；缺失则回到清单并提示「该服务已不存在」', () => {
  let state = createInitialWorkbenchCatalogState();
  state = applyWorkspaceNavigationIntent(state, { key: 10, kind: 'model', resourceId: 'm2' });

  // 未就绪且尚不在列表中：保持等待，不误报也不抢屏
  const waiting = resolvePendingServiceTarget(state, 'model', ['m1'], false);
  assert.equal(waiting.resolvedId, null);
  assert.equal(waiting.missing, false);
  assert.equal(waiting.state.mode, 'list');
  assert.deepEqual(waiting.state.pendingTarget, { key: 10, kind: 'model', id: 'm2' });

  // 目录就绪后命中：直达详情
  const found = resolvePendingServiceTarget(waiting.state, 'model', ['m1', 'm2'], true);
  assert.equal(found.resolvedId, 'm2');
  assert.equal(found.missing, false);
  assert.equal(found.state.mode, 'detail');
  assert.equal(found.state.selectedId, 'm2');
  assert.equal(found.state.pendingTarget, null);

  // 目标不存在：留在清单并提示，绝不静默打开 m1
  const missingIntent = applyWorkspaceNavigationIntent(state, { key: 11, kind: 'model', resourceId: 'gone' });
  const missing = resolvePendingServiceTarget(missingIntent, 'model', ['m1'], true);
  assert.equal(missing.resolvedId, null);
  assert.equal(missing.missing, true);
  assert.equal(missing.state.mode, 'list');
  assert.equal(missing.state.selectedId, '');
  assert.equal(missing.state.missingNotice?.message, MISSING_SERVICE_MESSAGE);
});

test('主动切换分类或回清单会取消旧的待处理定位，防止迟到响应抢屏', () => {
  let state = createInitialWorkbenchCatalogState();
  state = applyWorkspaceNavigationIntent(state, { key: 20, kind: 'model', resourceId: 'm1' });

  state = switchServiceKind(state, 'voice');
  assert.equal(state.pendingTarget, null);
  const late = resolvePendingServiceTarget(state, 'model', ['m1'], true);
  assert.equal(late.resolvedId, null);
  assert.equal(late.state.mode, 'list');
  assert.equal(late.state.selectedId, '');

  state = applyWorkspaceNavigationIntent(state, { key: 21, kind: 'mcp', resourceId: 'x1' });
  state = enterSectionList(state, 'skill');
  assert.equal(state.pendingTarget, null);
  const lateMcp = resolvePendingServiceTarget(state, 'mcp', ['x1'], true);
  assert.equal(lateMcp.resolvedId, null);
  assert.equal(lateMcp.state.mode, 'list');
});

test('进入详情与返回清单时恢复原搜索词、滚动位置与触发行焦点', () => {
  let state = createInitialWorkbenchCatalogState();
  state = updateListSearch(state, 'model', 'deepseek');
  state = openServiceDetail(state, 'model', 'm2', 240);
  assert.equal(state.mode, 'detail');
  assert.equal(state.selectedId, 'm2');

  // 详情内切换到同分类另一项后返回
  state = switchServiceInDetail(state, 'model', 'm3');
  assert.equal(state.selectedId, 'm3');

  state = returnToList(state, 'model');
  assert.equal(state.mode, 'list');
  assert.equal(state.selectedId, '');
  assert.equal(getListSnapshot(state, 'model').search, 'deepseek');
  assert.deepEqual(state.pendingRestore, {
    kind: 'model',
    focusId: 'm3',
    scrollTop: 240,
    fallbackToAdd: false,
  });

  state = clearPendingRestore(state);
  assert.equal(state.pendingRestore, null);
});

test('详情中删除服务后聚焦相邻行；清空后回退到添加按钮', () => {
  let state = openServiceDetail(createInitialWorkbenchCatalogState(), 'mcp', 'x2', 80);
  const removedMid = removeServiceFromWorkbench(state, 'mcp', ['x1', 'x2', 'x3'], 'x2');
  assert.equal(removedMid.nextFocusId, 'x3');
  assert.equal(removedMid.state.pendingRestore?.focusId, 'x3');
  assert.equal(removedMid.state.pendingRestore?.fallbackToAdd, false);

  const removedLast = removeServiceFromWorkbench(state, 'mcp', ['x1', 'x2'], 'x2');
  assert.equal(removedLast.nextFocusId, 'x1');
  assert.equal(removedLast.state.pendingRestore?.focusId, 'x1');

  const removedOnly = removeServiceFromWorkbench(state, 'mcp', ['x2'], 'x2');
  assert.equal(removedOnly.nextFocusId, '');
  assert.equal(removedOnly.state.pendingRestore?.fallbackToAdd, true);
  assert.equal(pickRestoredRowId([], removedOnly.nextFocusId), '');
});

test('重名服务均按稳定 ID 保留且支持按名称、协议、主机与默认模型名搜索', () => {
  const entries = [
    { id: 'm1', name: '常用服务', subtitle: 'gpt-4o · api.openai.com', searchText: 'openai-chat' },
    { id: 'm2', name: '常用服务', subtitle: 'deepseek-chat · api.deepseek.com', searchText: 'openai-chat' },
    { id: 'm3', name: '本地模型', subtitle: 'qwen2.5 · 127.0.0.1:11434', searchText: 'ollama' },
  ];

  assert.deepEqual(filterServiceEntries(entries, '常用服务').map(item => item.id), ['m1', 'm2']);
  assert.deepEqual(filterServiceEntries(entries, 'deepseek').map(item => item.id), ['m2']);
  assert.deepEqual(filterServiceEntries(entries, '127.0.0.1').map(item => item.id), ['m3']);
  assert.deepEqual(filterServiceEntries(entries, 'ollama').map(item => item.id), ['m3']);
  assert.equal(filterServiceEntries(entries, '   ').length, 3);
});

test('本机设置吸顶锚点高亮与末组到底同步', () => {
  const groups = [
    { id: 'appearance', top: 0 },
    { id: 'notifications', top: 180 },
    { id: 'browser', top: 360 },
    { id: 'network', top: 580 },
    { id: 'memory-embedding', top: 820 },
    { id: 'connection', top: 1050 },
  ];

  assert.equal(computeActiveLocalAnchor(groups, 60, { top: 0, clientHeight: 500, scrollHeight: 1200 }), 'appearance');
  assert.equal(computeActiveLocalAnchor(groups, 420, { top: 360, clientHeight: 500, scrollHeight: 1200 }), 'browser');
  assert.equal(computeActiveLocalAnchor(groups, 720, { top: 700, clientHeight: 500, scrollHeight: 1200 }), 'connection');
});
