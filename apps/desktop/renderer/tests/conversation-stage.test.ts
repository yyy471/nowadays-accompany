// DL-206 舞台角色层预解码直出与回退测试。运行：在 apps/desktop/renderer 下执行 npm test。
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { after } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom' });
after(() => vite.close());
const { ConversationStage, characterFallbackChain, firstUsableCharacter } =
  await vite.ssrLoadModule('/src/conversation/ConversationStage.tsx');
const { stageFrameTargets, StageFrameGate, loadStageFrame, resolveStageFrame } =
  await vite.ssrLoadModule('/src/conversation/stage-frame.ts');
const { createStageRevealBridge } = await vite.ssrLoadModule('/src/conversation/stage-reveal.ts');
const { backgroundForRow, selectStageBackground, stageBackgroundTargets } =
  await vite.ssrLoadModule('/src/conversation/stage-background.ts');

const snapshot = {
  messages: [],
  activeId: null,
  canAdvance: false,
  current: null,
  error: '',
  scenes: [],
  availableRounds: new Set<string>(),
};

function render(props: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(ConversationStage, {
    snapshot,
    current: null,
    sources: { backgroundUrl: '/theme-bg.png' },
    visibleScene: null,
    live: true,
    cue: false,
    onDismiss() {},
    regenerating: false,
    ...props,
  }));
}

test('现场分栏标明当前角色，剧场保留原有发言席签', () => {
  const roleName = '夏澄';
  assert.match(render({ roleName }), />夏澄<.*>现场</u);
  assert.doesNotMatch(render({ roleName, theater: true }), />夏澄<|>现场</u);
  assert.doesNotMatch(render(), />现场</u);
});

test('舞台外观缺项可直接配置，换装中和全景图上不展示入口', () => {
  const props = { notice: '暂无主页立绘', onConfigureAppearance() {} };
  for (const theater of [false, true]) {
    const html = render({ ...props, theater });
    assert.match(html, /data-no-advance=""[^>]*><span role="status">暂无主页立绘<\/span><button[^>]*type="button"[^>]*>配置外观/);
  }
  assert.doesNotMatch(render({ ...props, waitingOutfit: true }), /配置外观/);
  assert.doesNotMatch(render({ ...props, visibleScene: { mode: 'full_scene', assetUrl: '/scene.png' } }), /配置外观/);
  assert.doesNotMatch(render({ onConfigureAppearance() {} }), /配置外观/);
});

test('预解码帧直接显示对应角色图并保留原背景', () => {
  const html = render({
    sources: { backgroundUrl: '/theme-bg.png', segmentHomeUrl: '/segment.png', outfitUrl: '/outfit.png' },
    characterFrame: { url: '/pose.png', key: 'segment-1' },
  });
  assert.match(html, /<img\b(?=[^>]*src="\/pose\.png")(?=[^>]*decoding="sync")/);
  assert.match(html, /<img\b[^>]*src="\/theme-bg\.png"/);
  assert.doesNotMatch(html, /\/segment\.png/, '直出帧就绪时不再渲染句段回退图');
  assert.doesNotMatch(html, /\/outfit\.png/, '直出帧就绪时不再渲染当前服饰图');
});

test('不传预解码帧时按句段主页立绘、当前服饰与空画面回退', () => {
  const withSegment = render({
    sources: { backgroundUrl: '/theme-bg.png', segmentHomeUrl: '/segment.png', outfitUrl: '/outfit.png' },
  });
  assert.match(withSegment, /src="\/segment\.png"/);
  assert.doesNotMatch(withSegment, /\/outfit\.png/);

  const withOutfit = render({ sources: { backgroundUrl: '/theme-bg.png', outfitUrl: '/outfit.png' } });
  assert.match(withOutfit, /src="\/outfit\.png"/);

  const empty = render({ sources: { backgroundUrl: '/theme-bg.png' }, waitingOutfit: true });
  assert.doesNotMatch(empty, /角色立绘/);
  assert.match(empty, /正在换装/);
});

test('直出帧读取失败后按句段、当前服饰、空画面继续回退', () => {
  const chain = characterFallbackChain('/pose.png', {
    poseUrl: '/pose.png',
    segmentHomeUrl: '/segment.png',
    outfitUrl: '/outfit.png',
    themeUrl: null,
  });
  assert.deepEqual(chain, ['/pose.png', '/segment.png', '/outfit.png'], '重复地址只保留首个');
  assert.equal(firstUsableCharacter(chain, new Set(['/pose.png'])), '/segment.png');
  assert.equal(firstUsableCharacter(chain, new Set(['/pose.png', '/segment.png'])), '/outfit.png');
  assert.equal(firstUsableCharacter(chain, new Set(['/pose.png', '/segment.png', '/outfit.png'])), null);
});

function row(overrides: Record<string, unknown>) {
  return {
    id: 1, messageId: 'm1', segmentId: 's1', ordinal: 0, role: 'assistant',
    text: '台词', action: '', actionVisible: false, sprite: null,
    status: 'completed', createdAt: 0, ...overrides
  };
}

test('当前句与后续可见句段一起进入预解码计划', () => {
  const rows = [
    row({ id: 1, segmentId: 's1', ordinal: 0, sprite: 'a' }),
    row({ id: 2, segmentId: 's2', ordinal: 1, sprite: 'b' })
  ];
  const upcoming = [
    row({ id: 3, segmentId: 's3', ordinal: 2, sprite: 'c' }),
    row({ id: 4, segmentId: 's4', ordinal: 3, sprite: 'd' })
  ];
  const targets = stageFrameTargets(rows, rows[1], upcoming, (assetId: string) => `/sprite/${assetId}.png`);
  assert.deepEqual(targets.map((target: { url: string }) => target.url),
    ['/sprite/b.png', '/sprite/c.png', '/sprite/d.png'],
    '下一句差分已提前解码，推进时不需要再等一段');
  assert.deepEqual(targets.map((target: { key: string }) => target.key), ['m1:1:b', 'm1:2:c', 'm1:3:d']);
  assert.deepEqual(targets.map((target: { current: boolean }) => target.current), [true, false, false],
    '当前句标记直出，其余句段只预热');
});

test('当前句无差分时后续句段只预热，不冒充当前帧', () => {
  const rows = [
    row({ id: 1, segmentId: 's1', ordinal: 0, sprite: null, text: '无差分句' })
  ];
  const upcoming = [
    row({ id: 2, segmentId: 's2', ordinal: 1, sprite: 'b' }),
    row({ id: 3, segmentId: 's3', ordinal: 2, sprite: 'c' })
  ];
  const targets = stageFrameTargets(rows, rows[0], upcoming, (assetId: string) => `/sprite/${assetId}.png`);
  assert.deepEqual(targets.map((target: { url: string }) => target.url), ['/sprite/b.png', '/sprite/c.png']);
  assert.equal(targets.some((target: { current: boolean }) => target.current), false,
    '没有 current 目标，舞台应走默认回退链而不是提前切到后续差分');
});

test('动作句沿用同轮前句差分，重复图片只保留首个', () => {
  const rows = [
    row({ id: 1, segmentId: 's1', ordinal: 0, sprite: 'a' }),
    row({ id: 2, segmentId: 's2', ordinal: 1, sprite: null, action: '抬眸', actionVisible: true, text: '' })
  ];
  const targets = stageFrameTargets(rows, rows[1], [], () => '/sprite/a.png');
  assert.deepEqual(targets.map((target: { url: string }) => target.url), ['/sprite/a.png']);
  assert.equal(targets[0].key, 'm1:1:a');
});

test('切窗或换服后旧 Promise 无权提交解码结果', () => {
  const gate = new StageFrameGate();
  const oldEpoch = gate.reset();
  const currentEpoch = gate.reset();
  assert.equal(gate.settle(oldEpoch, '/old.png', true), false);
  assert.equal(gate.isReady('/old.png'), false);
  assert.equal(gate.settle(currentEpoch, '/new.png', true), true);
  assert.equal(gate.isReady('/new.png'), true);
  gate.reset();
  assert.equal(gate.isReady('/new.png'), false);
});

test('解码账本阻止重复启动，失败或超时后本纪元不再重试', () => {
  const gate = new StageFrameGate('role:window:outfit');
  assert.equal(gate.matchesScope('role:window:outfit'), true);
  assert.equal(gate.begin('/a.png'), true);
  assert.equal(gate.begin('/a.png'), false, '在途不重复解码');
  const epoch = gate.currentEpoch();
  assert.equal(gate.settle(epoch, '/a.png', false), true);
  assert.equal(gate.hasFailed('/a.png'), true);
  assert.equal(gate.isReady('/a.png'), false);
  assert.equal(gate.begin('/a.png'), false, '失败后不迟到重试');
  gate.reset('role:window:other');
  assert.equal(gate.begin('/a.png'), true, '作用域纠正后允许重新解码');
});

test('判失败后的迟到成功不重新就绪，避免揭示后补播切换', () => {
  const gate = new StageFrameGate('scope');
  const epoch = gate.currentEpoch();
  assert.equal(gate.begin('/late.png'), true);
  assert.equal(gate.settle(epoch, '/late.png', false), true);
  assert.equal(gate.hasFailed('/late.png'), true);
  assert.equal(gate.settle(epoch, '/late.png', true), true);
  assert.equal(gate.isReady('/late.png'), false, '已回退的帧不接受迟到点亮');
  assert.equal(gate.hasFailed('/late.png'), true);
});

test('短窗口门在就绪、失败、超时与作用域变化时结束', async () => {
  const gate = new StageFrameGate('scope');
  const ready = gate.waitFor(['/a.png'], 1000);
  gate.begin('/a.png');
  gate.settle(gate.currentEpoch(), '/a.png', true);
  assert.equal(await ready, true, '就绪后立即放行');

  const failed = gate.waitFor(['/b.png'], 1000);
  gate.begin('/b.png');
  gate.settle(gate.currentEpoch(), '/b.png', false);
  assert.equal(await failed, false, '失败后结束窗口并回退');

  const timedOut = gate.waitFor(['/c.png'], 10);
  gate.begin('/c.png');
  assert.equal(await timedOut, false, '超时结束窗口');

  const cancelled = gate.waitFor(['/d.png'], 1000);
  gate.reset('other');
  assert.equal(await cancelled, false, '作用域纠正立即取消等待');
});

test('缺少图片能力时组合解码判失败并进入回退，不重复尝试', async () => {
  const gate = new StageFrameGate('scope');
  assert.equal(await loadStageFrame(gate, '/e.png', 10), false);
  assert.equal(gate.hasFailed('/e.png'), true);
  assert.equal(await loadStageFrame(gate, '/e.png', 10), false, '已失败直接返回，不再解码');
});

test('展示决策区分首次未就绪、后续就绪、无差分、失效与超时', () => {
  const current = { key: 'm1:1:a', url: '/a.png', current: true };
  const other = { key: 'm1:2:b', url: '/b.png', current: true };
  const ready = new Set(['/a.png', '/b.png']);
  const isReady = (url: string) => ready.has(url);

  // 首次：当前帧尚未解码，走回退链。
  assert.equal(resolveStageFrame({
    live: true, scoped: true, scope: 's', current, isReady: () => false, frozen: null,
  }), null);
  // 本轮后续：当前帧已预热就绪，直接同步展示。
  assert.deepEqual(resolveStageFrame({
    live: true, scoped: true, scope: 's', current, isReady, frozen: null,
  }), { url: '/a.png', key: 'm1:1:a' });
  // 无差分当前：current 为 null，即使预热帧就绪也不能冒充当前帧。
  assert.equal(resolveStageFrame({
    live: true, scoped: true, scope: 's', current: null, isReady, frozen: null,
  }), null);
  assert.deepEqual(resolveStageFrame({
    live: true, scoped: true, scope: 's', current: other, isReady, frozen: null,
  }), { url: '/b.png', key: 'm1:2:b' });
  // 打断/失效：作用域纠正未生效前不展示旧结果。
  assert.equal(resolveStageFrame({
    live: true, scoped: false, scope: 's2', current, isReady, frozen: null,
  }), null);
  // 超时/失败：未就绪即回退，不迟到补播。
  ready.delete('/a.png');
  assert.equal(resolveStageFrame({
    live: true, scoped: true, scope: 's', current, isReady, frozen: null,
  }), null);

  // 非实时：只认离开实时时冻结的帧，且作用域/句段标识必须一致。
  const frozen = { scope: 's', key: 'm1:1:a', url: '/a.png' };
  assert.deepEqual(resolveStageFrame({
    live: false, scoped: true, scope: 's', current, isReady, frozen,
  }), { url: '/a.png', key: 'm1:1:a' });
  assert.equal(resolveStageFrame({
    live: false, scoped: true, scope: 's2', current, isReady, frozen,
  }), null, '作用域变化的冻结帧无权展示');
  assert.equal(resolveStageFrame({
    live: false, scoped: true, scope: 's', current: other, isReady, frozen,
  }), null, '冻结帧不属于当前句时不展示');
});

test('实时演出中当前差分未就绪时走回退链，不迟到切到差分图', () => {
  const currentRow = row({ id: 1, messageId: 'm1', segmentId: 's1', ordinal: 0, sprite: 'a' });
  const liveSnapshot = { ...snapshot, messages: [currentRow], current: currentRow };
  const sources = {
    backgroundUrl: '/theme-bg.png',
    segmentHomeUrl: '/segment.png',
    outfitUrl: '/outfit.png',
    resolveSprite: () => '/pose.png',
  };
  const pending = render({
    snapshot: liveSnapshot,
    current: currentRow,
    sources,
    live: true,
    characterFrame: null,
  });
  assert.doesNotMatch(pending, /\/pose\.png/, '父层同步帧未就绪时不把差分交给旧渐变迟到切换');
  assert.match(pending, /src="\/segment\.png"/, '回退到句段主页快照');
  assert.match(pending, /<img\b[^>]*src="\/theme-bg\.png"/, '背景层保持原样');

  const review = render({
    snapshot: liveSnapshot,
    current: currentRow,
    sources,
    live: false,
    characterFrame: null,
  });
  assert.match(review, /src="\/pose\.png"/, '非实时回看仍允许差分回退');

  const unmanaged = render({
    snapshot: liveSnapshot,
    current: currentRow,
    sources,
    live: true,
  });
  assert.match(unmanaged, /src="\/pose\.png"/, '未接入同步帧管理时保留差分回退');
});

function deferred() {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>(done => { resolve = done; });
  return { promise, resolve };
}

const revealRow = (sprite: string | null, ordinal = 0) =>
  row({ id: ordinal + 1, messageId: 'm1', ordinal, sprite });

test('揭示闸：目标帧已就绪或无差分时同步提交，不额外推迟一帧', () => {
  const gate = new StageFrameGate('role:window:outfit');
  const bridge = createStageRevealBridge({ gate, resolveSprite: (assetId: string) => `/sprite/${assetId}.png` });
  gate.settle(gate.currentEpoch(), '/sprite/a.png', true);

  let readyCommit = 0;
  const ready = revealRow('a');
  bridge.request({ key: 'first:1', row: ready, rows: [ready], run: () => { readyCommit += 1; } });
  assert.equal(readyCommit, 1, '缓存命中时同步提交，文字与差分同帧落定');

  let fallbackCommit = 0;
  const plain = revealRow(null);
  bridge.request({ key: 'first:2', row: plain, rows: [plain], run: () => { fallbackCommit += 1; } });
  assert.equal(fallbackCommit, 1, '无差分立即放行默认回退链');
});

test('揭示闸：冷缓存有界解码完成才提交，就绪后同帧揭示', async () => {
  const gate = new StageFrameGate('scope');
  const current = revealRow('a');
  const decoded = deferred();
  const bridge = createStageRevealBridge({
    gate,
    resolveSprite: (assetId: string) => `/sprite/${assetId}.png`,
    decode: () => decoded.promise
  });

  let committed = false;
  bridge.request({ key: 'first:1', row: current, rows: [current], run: () => { committed = true; } });
  assert.equal(committed, false, '解码未完成前不提前揭示文字');

  gate.settle(gate.currentEpoch(), '/sprite/a.png', true);
  decoded.resolve(true);
  await setImmediate();
  assert.equal(committed, true, '差分解码就绪后与文字同帧提交');
});

test('揭示闸：坏图/超时也提交并标记失败，之后不再补播晚到切换', async () => {
  const gate = new StageFrameGate('scope');
  const current = revealRow('a');
  const decoded = deferred();
  const bridge = createStageRevealBridge({
    gate,
    resolveSprite: (assetId: string) => `/sprite/${assetId}.png`,
    decode: () => decoded.promise
  });

  let committed = 0;
  bridge.request({ key: 'first:1', row: current, rows: [current], run: () => { committed += 1; } });
  gate.settle(gate.currentEpoch(), '/sprite/a.png', false);
  decoded.resolve(false);
  await setImmediate();
  assert.equal(committed, 1, '失败仍提交文字，舞台走默认立绘');
  assert.equal(gate.hasFailed('/sprite/a.png'), true, '解码账本记住失败');

  let again = 0;
  bridge.request({ key: 'first:1b', row: current, rows: [current], run: () => { again += 1; } });
  assert.equal(again, 1, '已失败直接放行，本纪元不再等待补播');
  assert.equal(committed, 1, '没有第二次迟到切换');
});

test('揭示闸：同一目标在途不重启，新目标覆盖旧目标，旧 Promise 迟到不提交', async () => {
  const gate = new StageFrameGate('scope');
  const firstRow = revealRow('a', 0);
  const secondRow = revealRow('b', 1);
  const firstDecode = deferred();
  const secondDecode = deferred();
  const decisions = [firstDecode, secondDecode];
  let starts = 0;
  const bridge = createStageRevealBridge({
    gate,
    resolveSprite: (assetId: string) => `/sprite/${assetId}.png`,
    decode: () => decisions[starts++].promise
  });

  const commits: string[] = [];
  bridge.request({ key: 'target:1', row: firstRow, rows: [firstRow], run: () => commits.push('a') });
  bridge.request({ key: 'target:1', row: firstRow, rows: [firstRow], run: () => commits.push('a') });
  assert.equal(starts, 1, '同一目标在途不重复启动解码');

  bridge.request({ key: 'target:2', row: secondRow, rows: [firstRow, secondRow], run: () => commits.push('b') });
  assert.equal(starts, 2, '新目标启动新的等待');

  firstDecode.resolve(true);
  await setImmediate();
  assert.deepEqual(commits, [], '旧目标迟到不再提交');

  secondDecode.resolve(true);
  await setImmediate();
  assert.deepEqual(commits, ['b'], '只提交最新目标');
});

test('揭示闸：作用域纠正后旧 Promise 无权提交', async () => {
  const gate = new StageFrameGate('scope');
  const current = revealRow('a');
  const decoded = deferred();
  const bridge = createStageRevealBridge({
    gate,
    resolveSprite: (assetId: string) => `/sprite/${assetId}.png`,
    decode: () => decoded.promise
  });

  let committed = 0;
  bridge.request({ key: 'target', row: current, rows: [current], run: () => { committed += 1; } });
  bridge.cancel();
  decoded.resolve(true);
  await setImmediate();
  assert.equal(committed, 0, '切角色/窗口/换装后旧揭示被丢弃');
});

const street = { category: 'street' };
const cafe = { category: 'cafe', assetId: 'place-cafe' };
const backgroundUrls = (background: { category: string; assetId?: string }) =>
  [...(background.assetId ? [`/places/${background.assetId}.webp`] : []), `/generic/${background.category}.webp`];

test('现场底图随当前句落定，用户发言继承，旧助手消息使用默认舞台', () => {
  const scene = row({ id: 1, channel: 'scene', background: street });
  const phone = row({ id: 2, channel: 'phone', background: cafe });
  const user = row({ id: 3, role: 'user', channel: 'scene' });
  const legacy = row({ id: 4 });
  const rows = [scene, phone, user, legacy];
  assert.deepEqual(backgroundForRow(rows, user), street);
  assert.equal(backgroundForRow(rows, legacy), undefined);
  assert.equal(backgroundForRow(rows, phone), undefined);
  assert.match(render(), /src="\/theme-bg\.png"/);
});

test('回看与手机保留当前窗口底图，切换窗口即丢弃冻结底图', () => {
  const liveRow = row({ background: cafe });
  const frozen = { scope: 'role:window-a', value: street };
  assert.deepEqual(selectStageBackground('role:window-a', true, [liveRow], liveRow, frozen), cafe);
  assert.deepEqual(selectStageBackground('role:window-a', false, [liveRow], liveRow, frozen), street);
  assert.equal(selectStageBackground('role:window-b', false, [liveRow], liveRow, frozen), undefined);
  assert.deepEqual(selectStageBackground('role:window-b', true, [liveRow], liveRow, frozen), cafe);
});

test('下一地点仅预解码，手机背景不加入舞台缓存', () => {
  const [preview, fallback] = backgroundUrls(cafe);
  const targets = stageBackgroundTargets(street, [
    row({ background: cafe }),
    row({ channel: 'phone', background: { category: 'outdoor' } }),
  ], backgroundUrls);
  assert.deepEqual(targets.map(({ url, current }: { url: string; current: boolean }) => [url, current]),
    [['/generic/street.webp', true], [preview, false], [fallback, false]]);
});

test('地点专属图解码延迟时保持上一句，失败后同帧使用通用图', async () => {
  const gate = new StageFrameGate('role:window-a');
  const [custom, generic] = backgroundUrls(cafe);
  const customDecode = deferred();
  const genericDecode = deferred();
  const decisions = new Map([[custom, customDecode], [generic, genericDecode]]);
  const bridge = createStageRevealBridge({
    gate, resolveSprite: () => '', resolveBackground: backgroundUrls,
    decode: (_gate: unknown, url: string) => decisions.get(url)!.promise,
  });
  const current = row({ background: cafe });
  let commits = 0;
  bridge.request({ key: 'cafe', row: current, rows: [current], run: () => { commits += 1; } });
  gate.settle(gate.currentEpoch(), generic, true);
  genericDecode.resolve(true);
  await setImmediate();
  assert.equal(commits, 0, '专属图仍在解码时不揭示新句');

  customDecode.resolve(false);
  await setImmediate();
  assert.equal(commits, 1, '专属图失败时放行新句');
  assert.equal(gate.hasFailed(custom), true);
  gate.settle(gate.currentEpoch(), custom, true);
  assert.equal(gate.isReady(custom), false, '超时或失败的专属图不能迟到切换');
  const html = render({ locationBackground: { category: cafe.category, genericUrl: generic } });
  assert.ok(html.includes(`src="${generic}"`));
  assert.ok(!html.includes(custom));
});
