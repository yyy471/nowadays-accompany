'use strict';

// 在渲染进程内独立采样。计时期间不读样式、布局、动画进度或截图。帧间隔反映 rAF 回调的到达时间。
async function sampleThemeCadence(to) {
  const root = document.documentElement;
  const button = document.querySelector('.ui-theme-switcher [data-theme-choice="' + to + '"]');
  if (!button || root.dataset.uiPreset === to) throw Error('THEME_SAMPLE_INVALID_TARGET');
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())));
  await frame();
  const start = performance.now();
  button.click();
  if (!root.hasAttribute('data-switching')) throw Error('THEME_SAMPLE_TRANSITION_MISSING');
  const gaps = [];
  let first, firstTarget, last;
  do {
    const now = await frame();
    if (now - start > 2400) throw Error('THEME_SAMPLE_TIMEOUT');
    first ??= now;
    if (root.dataset.uiPreset === to) firstTarget ??= now;
    if (last !== undefined) gaps.push(now - last);
    last = now;
  } while (root.hasAttribute('data-switching'));
  if (firstTarget === undefined || root.dataset.uiPreset !== to || !gaps.length) throw Error('THEME_SAMPLE_INCOMPLETE');
  const sorted = [...gaps].sort((a, b) => a - b);
  const round = ms => Math.round(ms * 100) / 100;
  const slowFrames = gaps.filter(ms => ms > 1000 / 30).length;
  return {
    to, width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
    firstFrameMs: round(first - start), firstTargetFrameMs: round(firstTarget - start),
    p95FrameGapMs: round(sorted[Math.ceil(sorted.length * .95) - 1]), maxFrameGapMs: round(sorted.at(-1)),
    slowFrames, slowFrameRatio: slowFrames / gaps.length, longFrames: gaps.filter(ms => ms > 50).length,
    frameGapsMs: gaps.map(round),
  };
}

// 单聊和群聊都使用实际的昼夜按钮。卡顿计数用于跨场景比较，功能和动画时限由各自的窗口用例核对。
async function measureThemeCadence(ev, to) {
  return ev('(' + sampleThemeCadence.toString() + ')(' + JSON.stringify(to) + ')');
}

module.exports = { measureThemeCadence };
