"use strict";

// Electron 换光验收：在真实渲染进程内观测点击、羽化、折页与图层清理。
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { measureThemeCadence } = require('../helpers/theme-cadence.cjs');

const { repoRoot: root, desktopDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');
const results = path.join(testResultsDir, 'frontend-refinement-stage2');
fs.mkdirSync(results, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-transition-'));
const now = '2026-11-09T10:00:00.000Z';
const roles = [
  { roleId: 'role-one', displayName: '甲角色', status: 'ready', defaultWindowId: 'w0' },
  { roleId: 'role-two', displayName: '乙角色', status: 'ready', defaultWindowId: 'w0' }
];
const messages = [
  ['m1', 'user', '今天想听你说说窗外的事。'],
  ['m2', 'assistant', '窗外的梧桐开始落叶了，风把叶子推到石阶边上。'],
  ['m3', 'user', '那你把窗开一条缝吧。'],
  ['m4', 'assistant', '开了一条缝。风进来的时候带着一点凉，桌上的纸被吹起一角。'],
  ['m5', 'user', '听起来很安静。'],
  ['m6', 'assistant', '嗯，安静得能听见楼下有人在收摊。']
].map(([messageId, sender, content], index) => ({
  messageId, windowId: 'w0', sender, content, sequence: index + 1,
  sourcePlatform: 'nowadays', status: 'completed', submissionId: null, createdAt: now, updatedAt: now
}));

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(value));
}

let healthy = true, microPageLoads = 0;
const wardrobeLoads = new Map();
const portraitLoads = new Map();
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const role = roles.find(item => p.includes(`/roles/${item.roleId}`)) ?? roles[0];
    if (p === '/v1/health') return json(res, { status: healthy ? 'ok' : 'unavailable', version: 'test' }, healthy ? 200 : 503);
    if (p === '/v1/extension-events') {
      res.writeHead(200, { 'content-type':'text/event-stream', 'access-control-allow-origin':'*' });
      res.write('event: snapshot\ndata: ' + JSON.stringify([{extId:'theme-sample',status:'enabled',version:'v1',ui:[{slot:'page',file:'ui/index.html'}]}]) + '\n\n');
      return;
    }
    if (p === '/v1/extensions/theme-sample/ui/index.html') {
      microPageLoads++;
      res.writeHead(200, {'content-type':'text/html; charset=utf-8'});
      return res.end('<!doctype html><title>书签</title><p>今日书签</p>');
    }
    if (p === '/v1/roles') return json(res, { items: roles });
    if (p === `/v1/roles/${role.roleId}`) return json(res, { ...role, definition: { text: `${role.displayName}的介绍`, payload: {} }, definitionRevision: 1 });
    if (p.endsWith('/appearance/outfits')) {
      wardrobeLoads.set(role.roleId, (wardrobeLoads.get(role.roleId) ?? 0) + 1);
      return json(res, { items: [{ outfitId: 'o', roleId: role.roleId, name: '服饰', home: { assetId: 'portrait', outfitId: 'o', usage: 'home' }, sprites: [] }] });
    }
    if (p.endsWith('/appearance/assets/portrait')) {
      portraitLoads.set(role.roleId, (portraitLoads.get(role.roleId) ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(fs.readFileSync(xiachengPortraitFixture));
    }
    if (p.endsWith('/state')) return json(res, { state: { outfitId: 'o', mood: `${role.displayName}的近况` }, stateVersion: 1, updatedAt: now });
    if (p.endsWith('/voice')) return json(res, { voice: null });
    if (p.endsWith('/windows')) return json(res, { items: [{ windowId: 'w0', roleId: role.roleId, kind: 'main', source: 'nowadays', createdAt: now, updatedAt: now }] });
    if (p.endsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*', connection: 'keep-alive' });
      res.write(': ready\n\n');
      return;
    }
    if (/\/windows\/[^/]+\/messages$/.test(p)) {
      return json(res, { items: messages, nextAfter: null, nextBefore: null, segments: [], activeReply: null, cursor: messages.length });
    }
    if (p.endsWith('/memory/search')) return json(res, { items: [{ type: 'event', id: 'event-1', title: `${role.displayName}的经历`, snippet: '一起散步' }] });
    if (p.endsWith('/memory/events/event-1')) return json(res, { title: `${role.displayName}的经历`, summary: '一起散步', subjectiveExperience: '很开心', experienceDate: '2026-11-09', sources: [{ evidenceId: 'e1' }] });
    if (p.endsWith('/memory/evidence/e1')) return json(res, { content: '保存的原始记录', occurredAt: now });
    if (p.endsWith('/diaries')) return json(res, { items: [{ diaryId: 'd1', experienceDate: '2026-11-09' }, { diaryId: 'd2', experienceDate: '2026-11-08' }] });
    if (/\/diaries\/d\d$/.test(p)) return json(res, { experienceDate: '2026-11-09', content: '# 日记\n\n这一天的记录。\n\n还有一段。' });
    return json(res, { error: { message: `unhandled ${p}` } }, 404);
  });
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, timeout = 20000) {
  let error;
  for (const start = Date.now(); Date.now() - start < timeout;) {
    try { const value = await test(); if (value) return value; } catch (e) { error = e; }
    await delay(80);
  }
  throw Error(`timeout ${error || ''}`);
}

let proc, ws, nextId = 0, logs = '';
const waiting = new Map();
const errors = [];
const timeline = [];
function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function ev(expression) {
  const result = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function shot(name) {
  const png = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(results, name), Buffer.from(png.data, 'base64'));
}
const themeButton = label => `[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('${label}'))`;

// 同一张立绘应从全身连续推近，快速反向时也不能短暂卸图、清空或挤动相邻席位。
async function observeEntrySwitch() {
  const cards = [...document.querySelectorAll('.role-entry-card[role=option]')];
  const images = cards.map(card => card.querySelector('img[alt="角色立绘"]'));
  const slots = cards.map(card => card.parentElement.offsetLeft);
  const problem = new Set();
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const sample = () => {
    for (const [i, image] of images.entries()) {
      const style = getComputedStyle(image);
      if (cards[i].querySelector('img') !== image || !image.naturalWidth || style.visibility !== 'visible' ||
          Number(style.opacity) < .99 || !image.getClientRects().length) problem.add('立绘闪断');
      if (cards[i].parentElement.offsetLeft !== slots[i]) problem.add('相邻席位位移');
    }
  };
  const key = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const settle = async () => {
    await frame();
    sample();
    const deadline = performance.now() + 1800;
    while (cards.some(card => card.getAnimations({ subtree: true }).some(a => a.playState === 'running'))) {
      if (performance.now() >= deadline) throw Error('ENTRY_SWITCH_TIMEOUT');
      await frame();
      sample();
    }
  };
  const framed = image => new DOMMatrixReadOnly(getComputedStyle(image).transform).a > 1;
  if (!framed(images[0]) || framed(images[1])) problem.add('默认取景');
  key('ArrowRight');
  await settle();
  if (document.activeElement !== cards[1] || framed(images[0]) || !framed(images[1])) problem.add('切换取景');
  for (const direction of ['ArrowLeft', 'ArrowRight', 'Home']) {
    key(direction);
    await frame();
    sample();
  }
  await settle();
  if (document.activeElement !== cards[0] || !framed(images[0]) || framed(images[1])) problem.add('快速反向');
  return [...problem];
}

// 以下探针在渲染进程内运行。点击、提交和节点移除共用 performance.now()。
function observeSwitch(to, fold) {
  const root = document.documentElement;
  const history = document.querySelector('.dialogue-history[data-open]');
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const initialDark = scheme.matches;
  const frames = new Set(document.querySelectorAll('iframe'));
  const selector = fold ? '.fold-morph i' : 'html[data-theme-scene]';
  const present = () => !!document.querySelector(selector);
  const result = { to, dpr: devicePixelRatio, visibility: document.visibilityState, frames: [], ripple: false };
  // 点击前记录当前可见 shell 的画布色；羽化快照必须从这块旧画布起飞。
  const shell = document.querySelector('.studio-shell');
  const scene = shell?.querySelector('.home-scene-background');
  const oldScene = scene?.currentSrc;
  result.shellCanvas = shell ? getComputedStyle(shell).backgroundColor : null;
  return new Promise((resolve, reject) => {
    let start, raf;
    const timeout = setTimeout(() => { cleanup(); reject(Error('THEME_CLEANUP_TIMEOUT')); }, 2400);
    const observer = new MutationObserver(() => {
      if (!present()) {
        result.elapsed = performance.now() - start;
        result.final = root.dataset.uiPreset;
        result.clean = !document.querySelector('html[data-theme-scene],.fold-morph i,.exlibris-ripple,.collection.illuminating')
          && !root.hasAttribute('data-switching') && !root.hasAttribute('data-theme-transition');
        result.history = !history || history === document.querySelector('.dialogue-history[data-open]');
        result.monotone = result.frames.every((edge, index) => index === 0 || edge >= result.frames[index - 1]);
        cleanup();
        resolve(result);
      }
    });
    function cleanup() { clearTimeout(timeout); cancelAnimationFrame(raf); observer.disconnect(); }
    function sample() {
      if (!present()) return;
      result.earlyFrameChange ||= scheme.matches !== initialDark;
      result.firstFrameMs ??= performance.now() - start;
      result.ripple ||= !!document.querySelector('.exlibris-ripple');
      if (fold) {
        const bars = [...document.querySelectorAll(selector)];
        const strip = document.querySelector('.edition-strip');
        const day = getComputedStyle(strip.querySelector('.letter-strip'));
        const night = getComputedStyle(strip.querySelector('.glass'));
        if (!result.bars) {
          const ticks = [...strip.querySelectorAll('.scale-ticks i')].map(i => i.getBoundingClientRect()).filter(r => r.width);
          const rect = strip.getBoundingClientRect(), parent = strip.parentElement;
          result.stripVisible = rect.height > 0 && rect.width > 0 && parent.querySelector('.breadcrumb').getBoundingClientRect().right <= rect.left && Math.abs(rect.right - parent.getBoundingClientRect().right) < 1;
          result.bars = bars.length;
          result.aligned = bars.length === ticks.length && bars.every((bar, i) => Math.abs(parseFloat(bar.style.getPropertyValue('--tick-x')) - ticks[i].left) < 1);
          result.lastTick = bars.at(-1).getAnimations()[0]?.effect.getComputedTiming().endTime;
          result.fade = [parseFloat(day.transitionDuration), parseFloat(night.transitionDuration)];
        }
        result.crossfade ||= Number(day.opacity) > .01 && Number(day.opacity) < .99 && Number(night.opacity) > .01 && Number(night.opacity) < .99;
        if (!result.commit && root.dataset.uiPreset === to) result.commit = performance.now() - start;
      } else {
        const style = getComputedStyle(root, '::view-transition-group(root)');
        const layers = document.getAnimations().filter(a => a.effect?.pseudoElement);
        const glide = layers.find(a => a.effect.pseudoElement === '::view-transition-group(root)');
        const paper = layers.find(a => a.effect.pseudoElement === '::view-transition-old(root)');
        const edge = (glide?.effect.getComputedTiming().progress ?? 0) * 100;
        if (edge > 0 && edge < 100) {
          result.frames.push(edge);
          result.sweep = root.dataset.themeSweep;
          result.scene = root.dataset.themeScene;
          const offset = id => new DOMMatrixReadOnly(getComputedStyle(root, id).transform).m42;
          result.drift = Math.max(result.drift || 0, Math.abs(offset('::view-transition-group(root)') + offset('::view-transition-old(root)')));
          result.staticMask ??= style.maskImage;
          result.redraw ||= !paper || result.staticMask !== style.maskImage ||
            ![glide, paper].every(a => a.effect.getKeyframes().every(frame => !!frame.transform));
          result.origin = style.getPropertyValue('--theme-origin').trim();
          result.mask = style.maskImage;
          result.historyDuring = !history || (history.isConnected && history === document.querySelector('.dialogue-history[data-open]'));
          result.iframes = [...document.querySelectorAll('iframe')].filter(frame => !frames.has(frame)).length;
          result.singleShell = document.querySelectorAll('.studio-shell').length === 1 && root.matches(':active-view-transition');
          const weather = document.querySelector('.theme-weather');
          const leaves = [...document.querySelectorAll('.theme-weather .theme-leaf')];
          const dawn = weather?.querySelector('.theme-dawn');
          result.leaves = leaves.length;
          result.visibleLeaves = Math.max(result.visibleLeaves || 0, leaves.filter(leaf => Number(getComputedStyle(leaf).opacity) >= .65).length);
          result.dawn ||= !!dawn && Number(getComputedStyle(dawn).opacity) >= .4;
          if (scene && weather) {
            const frame = weather.getBoundingClientRect();
            const copy = shell.querySelector('.home-copy').getBoundingClientRect();
            result.weatherInsideScene = frame.left >= scene.getBoundingClientRect().left - 1 && frame.right <= copy.left;
            result.sceneDuring ||= scene.currentSrc !== oldScene && style.animationName === 'none' && style.mixBlendMode === 'normal';
          }
        }
      }
      raf = requestAnimationFrame(sample);
    }
    const button = document.querySelector('.ui-theme-switcher [data-theme-choice="' + to + '"]');
    button.addEventListener('click', () => { start = performance.now(); }, { once: true, capture: true });
    observer.observe(root, { subtree: true, childList: true, attributes: true });
    button.click();
    result.clickMs = performance.now() - start;
    if (!present()) { cleanup(); reject(Error('THEME_LAYER_MISSING ' + JSON.stringify(result))); return; }
    if (!fold) {
      // 同一点击任务内、任何新绘制前核对快照起始画布色。
      result.startCanvas = getComputedStyle(shell).backgroundColor;
      result.canvasMatch = !!result.startCanvas && result.startCanvas === result.shellCanvas;
    }
    raf = requestAnimationFrame(sample);
  });
}

async function measure(page, to, count) {
  const v = await ev('(' + observeSwitch.toString() + ')(' + JSON.stringify(to) + ',' + Boolean(count) + ')');
  timeline.push(page + ' ' + JSON.stringify(v));
  assert.equal(v.final, to);
  assert.equal(v.earlyFrameChange, false, '过渡结束前系统边框应保留起始配色');
  await until(() => ev("matchMedia('(prefers-color-scheme: dark)').matches === " + (to === 'nightwave')), 1500);
  assert.ok(v.clean && v.history && !v.ripple, JSON.stringify(v));
  if (count) {
    assert.ok(v.elapsed >= 800 && v.elapsed <= 900, JSON.stringify(v));
    assert.equal(v.bars, count);
    assert.ok(v.stripVisible && v.aligned && v.crossfade && v.fade.every(n => n > 0), JSON.stringify(v));
    assert.ok(v.commit > 0 && v.commit < v.lastTick && v.lastTick >= 800 && v.lastTick <= v.elapsed, JSON.stringify(v));
  } else {
    assert.ok(v.elapsed <= 550 && v.frames.length > 1 && v.frames.at(-1) > v.frames[0], JSON.stringify(v));
    assert.equal(v.sweep, to === 'daylight' ? 'dawn' : 'dusk');
    const home = page.startsWith('桌面') || page === 'Windows 原生窗口';
    assert.equal(v.scene, home ? 'home' : page.startsWith('对话') ? 'conversation' : 'paper');
    if (home) assert.equal(v.origin, to === 'daylight' ? '-35vw 229vh' : '135vw -65vh');
    assert.ok(!v.redraw && v.drift < .1, '柔边固定图案，文字位移相互抵消 ' + JSON.stringify(v));
    if (v.scene === 'conversation') assert.match(v.mask, / at (?:50% 0%|center top|top),/, '书页和历史视图使用群聊同款居中柔边');
    assert.match(v.mask, v.scene === 'paper' ? /linear-gradient/ : /radial-gradient/);
    assert.ok(v.canvasMatch && v.singleShell && v.historyDuring && v.iframes === 0, JSON.stringify(v));
    if (page.startsWith('桌面') || page === 'Windows 原生窗口') {
      assert.ok(v.sceneDuring && v.weatherInsideScene, JSON.stringify(v));
      assert.equal(v.leaves, to === 'daylight' ? 0 : 3);
      if (to === 'daylight') assert.ok(v.dawn, JSON.stringify(v));
      else assert.ok(v.visibleLeaves === 3, JSON.stringify(v));
    } else {
      assert.equal(v.leaves, 0);
      assert.equal(v.dawn, false);
    }
  }
}

// G6：动态页羽化必须从切换前可见画布起飞，遮罩边缘单调推进，且不重截像素。
async function measureFeed(page, to) {
  const v = await ev('(' + observeSwitch.toString() + ')(' + JSON.stringify(to) + ',false)');
  timeline.push(page + ' ' + JSON.stringify(v));
  assert.equal(v.final, to);
  assert.ok(v.clean && v.history && !v.ripple, JSON.stringify(v));
  assert.ok(v.shellCanvas && v.canvasMatch, '羽毛起始画布应等于旧 shell 画布 ' + JSON.stringify(v));
  assert.ok(v.elapsed <= 550 && v.frames.length > 1, JSON.stringify(v));
  assert.ok(!v.redraw && v.drift < .1, '动态页内容保持原位');
  assert.ok(v.monotone, '羽毛遮罩边缘应单调推进 ' + JSON.stringify(v));
  assert.equal(v.sweep, to === 'daylight' ? 'dawn' : 'dusk');
  assert.equal(v.scene, 'paper');
  assert.match(v.mask, /linear-gradient/);
  assert.equal(v.iframes, 0, JSON.stringify(v));
}

// 与逐帧样式校验分开，避免观测开销被计为切换卡顿。来回切换后保留原主题。
async function measureDialogueCadence(page) {
  const initial = await ev('document.documentElement.dataset.uiPreset');
  for (const target of [initial === 'daylight' ? 'nightwave' : 'daylight', initial]) {
    const timing = await measureThemeCadence(ev, target);
    timeline.push(page + ' 帧间隔 ' + JSON.stringify(timing));
    await until(() => ev("matchMedia('(prefers-color-scheme: dark)').matches === " + (target === 'nightwave')), 1500);
  }
}

// 截图单独走一次切换，截图编码和 CDP 往返均不进入时限断言。
async function pictureSwitch(to, name, edge = 28) {
  await ev("document.querySelector('[data-theme-choice=" + to + "]').click()");
  await ev(`new Promise(resolve=>{const tick=()=>{const el=document.querySelector('html[data-theme-scene]');if(!el || (document.getAnimations().find(a=>a.effect?.pseudoElement==='::view-transition-group(root)')?.effect.getComputedTiming().progress ?? 0)*100>${edge})resolve();else requestAnimationFrame(tick)};tick()})`);
  await shot(name);
  await until(() => ev("!document.querySelector('html[data-theme-scene]')"));
}

// 在同一次视图过渡中先返回、再前进。两层必须同时反向，不能回到起点重放。
async function verifyReversal(page) {
  const result = await ev(`(async () => {
    const click = value => document.querySelector('[data-theme-choice=' + value + ']').click();
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const layers = () => document.getAnimations().filter(a => a.effect?.pseudoElement?.endsWith('(root)'));
    click('nightwave');
    const start = performance.now();
    let pair;
    while (performance.now() - start < 500) {
      pair = layers();
      if (pair.length === 2 && pair[0].currentTime > 165) break;
      await frame();
    }
    if (pair.length !== 2) return { missing: true };
    const direction = async (choice, sign) => {
      click(choice);
      await Promise.all(pair.map(a => a.ready));
      await frame();
      const time = pair[0].currentTime;
      await frame();
      await frame();
      return pair.every(a => layers().includes(a) && sign * a.playbackRate > 0) &&
        (pair[0].currentTime - time) * sign > 0 && Math.abs(pair[1].currentTime - pair[0].currentTime) < 1;
    };
    const reverse = await direction('daylight', -1);
    const resume = await direction('nightwave', 1);
    click('daylight');
    while (document.documentElement.hasAttribute('data-switching') && performance.now() - start < 1100) await frame();
    return { reverse, resume, final: document.documentElement.dataset.uiPreset,
      clean: !document.querySelector('html[data-theme-scene], html[data-theme-ready], .theme-weather') && layers().length === 0 };
  })()`);
  timeline.push(page + ' 连续反向 ' + JSON.stringify(result));
  assert.deepEqual(result, { reverse: true, resume: true, final: 'daylight', clean: true });
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    NOWADAYS_BACKEND_URL: `http://127.0.0.1:${server.address().port}`,
    NOWADAYS_APP_ROOT: path.join(temp, 'data')
  };
  delete env.NOWADAYS_SKIP_ROLE_PICKER;
  delete env.ELECTRON_RUN_AS_NODE;
  proc = spawn(resolveElectronExecutable({ repoRoot: root }), [
    '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'chrome')}`,
    desktopDir
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.on('data', chunk => { logs += chunk; });
  proc.stderr.on('data', chunk => { logs += chunk; });
  const port = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1]);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const job = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? job?.reject(message.error) : job?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
  };
  await cmd('Runtime.enable');
  // 并发 Electron 窗口可能互相遮挡，持续按用户正查看此页的状态测量可见帧。
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until(() => ev("[...document.querySelectorAll('.role-entry-card .config-portrait img[alt=\"角色立绘\"]')].filter(img => img.naturalWidth > 0).length === 2"));
  assert.deepEqual(roles.map(role => wardrobeLoads.get(role.roleId)), [1, 1], '选角页每个角色的衣柜只读取一次');
  await until(() => ev(`!document.querySelector('.boot-gate') && [...document.querySelectorAll('.role-entry-card img')].every(img => Number(getComputedStyle(img).opacity) === 1)`));
  assert.equal(await ev(`document.fonts.ready.then(() => [...document.fonts].some(font => font.family === 'WJ Title' && font.status === 'loaded'))`),
    true, '选角标题应实际载入内置书名体');
  assert.deepEqual(await ev('(' + observeEntrySwitch.toString() + ')()'), [], '切换立绘应连续，席位固定');
  assert.deepEqual(roles.map(role => portraitLoads.get(role.roleId)), [1, 1], '选角与取景共用已解码的图片');
  for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.ok(await ev("document.activeElement.matches('.role-entry-actions button')"), '从选中票按 Tab 到进入书房');
  for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await until(() => ev("!!document.querySelector('.ui-page-dock') && !!document.querySelector('.ui-theme-switcher')"));
  // CDP 回执先于页面的 resize 事件时，刚启动的羽化会按设计被取消。点击计时前等目标视口连绘两帧。
  async function resize(width, height, deviceScaleFactor = 1) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    const ready = await ev('(' + waitForViewport.toString() + ')(' + [width, height, deviceScaleFactor].join(',') + ')');
    assert.equal(ready, true, '视口未稳定 ' + [width, height, deviceScaleFactor].join('/') + ' 实际 ' + ready);
  }
  function waitForViewport(width, height, dpr) {
    return new Promise(resolve => {
      let stable = 0, frame;
      const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve([innerWidth, innerHeight, devicePixelRatio]); }, 3000);
      function sample() {
        // 原生 150% 缩放下，模拟 100% 和 125% 会带有单精度换算尾差。
        stable = innerWidth === width && innerHeight === height && Math.fround(devicePixelRatio) === dpr ? stable + 1 : 0;
        if (stable < 2) frame = requestAnimationFrame(sample);
        else { clearTimeout(timer); resolve(true); }
      }
      frame = requestAnimationFrame(sample);
    });
  }
  const direct = label => ev("[...document.querySelectorAll('.ui-dock-item')].find(b=>b.textContent.includes(" + JSON.stringify(label) + ")).click()");
  await cmd('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await until(() => ev("document.querySelector('.studio-connection')?.dataset.state==='online' && document.fonts.status==='loaded'"));
  // 原生窗口的首个样本从首页立绘就绪并绘制后开始，与后续页面使用同一点击计时口径。
  await until(() => ev("document.querySelector('.home-scene-character')?.naturalWidth > 0"));
  await ev('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const nativeWindow = await ev("({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})");
  timeline.push('Windows 原生窗口 ' + JSON.stringify(nativeWindow));
  await measure('Windows 原生窗口', 'nightwave');
  await pictureSwitch('daylight', 'native-dpi-dawn.png');
  await resize(1280, 800);
  await cmd('Emulation.setEmulatedMedia', {features: [{name:'prefers-reduced-motion', value:'no-preference'}]});
  await until(() => ev("document.querySelector('.studio-connection')?.dataset.state === 'online'"));
  healthy = false;
  await ev("window.dispatchEvent(new Event('focus'))");
  await until(() => ev("document.querySelector('.studio-connection')?.dataset.state === 'offline' && document.querySelector('.studio-runtime').textContent.includes('2 位角色')"));
  healthy = true;
  await ev("window.dispatchEvent(new Event('focus'))");
  await until(() => ev("document.querySelector('.studio-connection')?.dataset.state === 'online'"));
  await shot('home-1280x800-daylight.png');
  await measure('桌面', 'nightwave');
  await shot('home-1280x800-nightwave.png');
  await measure('桌面', 'daylight');
  await verifyReversal('桌面');
  await pictureSwitch('nightwave', 'home-1280x800-leaves.png', 57);
  await pictureSwitch('daylight', 'home-1280x800-dawn.png', 57);
  await ev(`${themeButton('晚风电台')}.click();${themeButton('白昼来信')}.click()`);
  await until(() => ev("document.documentElement.dataset.uiPreset==='daylight' && !document.querySelector('html[data-theme-scene],.theme-weather')"));
  await resize(720, 540);
  await measure('桌面窄窗', 'nightwave');
  await measure('桌面窄窗', 'daylight');
  await resize(1280, 800);

  await ev("document.querySelector('.ui-menu-trigger').click()");
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(b=>b.textContent==='角色配置').click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page === 'role-config' && !!document.querySelector('.config-book')"));
  await delay(600);
  await measure('设置壳', 'nightwave');
  await measure('设置壳', 'daylight');
  await verifyReversal('设置壳');

  await ev("document.querySelector('.ui-menu-trigger').click()");
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(b=>b.textContent==='扩展').click()");
  await until(() => microPageLoads === 1 && ev("!!document.querySelector('iframe[data-extension-slot=page]')"));
  await measure('扩展微页', 'nightwave');
  await measure('扩展微页', 'daylight');
  assert.equal(microPageLoads, 1, '两次切屏只加载一次活动微页');
  await direct('关系');
  await until(() => ev("document.querySelector('.exlibris .collection')?.getBoundingClientRect().width > 1100"));
  await delay(900);
  await measure('关系宽屏', 'nightwave', 41);
  await shot('relations-1280x800-nightwave.png');
  await resize(720, 540);
  await measure('关系窄屏', 'daylight', 25);
  await shot('relations-720x540-daylight.png');
  await ev(`${themeButton('晚风电台')}.click()`);
  await delay(400);
  await shot('relations-720x540-fold.png');
  await until(() => ev("!document.querySelector('.fold-morph i')"));

  // ---------- G6 动态页：日→夜→日羽化从切换前画布起飞 ----------
  await ev(`${themeButton('白昼来信')}.click()`);
  await until(() => ev("document.documentElement.dataset.uiPreset==='daylight' && !document.querySelector('.fold-morph i') && !document.documentElement.hasAttribute('data-theme-transition')"));
  await ev("document.querySelector('.ui-page-dock .ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(b=>b.textContent.includes('动态'))"));
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(b=>b.textContent.includes('动态')).click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='feed' && !!document.querySelector('.feed-book') && !document.querySelector('html[data-theme-scene]')"));
  await delay(450);
  await measureFeed('动态 日→夜', 'nightwave');
  await measureFeed('动态 夜→日', 'daylight');

  // 减少动效下动态页只提交主题，不留快照、羽化或遮罩层。
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await until(() => ev("document.querySelector('.feed-scope')?.dataset.motion==='reduced'"));
  await ev(`${themeButton('晚风电台')}.click()`);
  const feedReduced = await ev("({page:document.querySelector('.studio-shell')?.dataset.page,preset:document.documentElement.dataset.uiPreset,motion:document.querySelector('.feed-scope')?.dataset.motion,layers:document.querySelectorAll('html[data-theme-scene],.theme-feather,.config-theme-veil,.fold-morph i,.exlibris-ripple').length})");
  timeline.push('动态系统减少动效 ' + JSON.stringify(feedReduced));
  assert.deepEqual(feedReduced, {page:'feed',preset:'nightwave',motion:'reduced',layers:0});
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await until(() => ev("document.querySelector('.feed-scope')?.dataset.motion==='full'"));

  await direct('对话');
  await until(() => ev("!!document.querySelector('[data-menu-value=single]')"));
  await ev("document.querySelector('[data-menu-value=single]').click()");
  await until(() => ev("document.querySelectorAll('.dialogue-message').length >= 4"));
  await delay(500);
  await measure('对话窄屏', 'daylight');
  await measureDialogueCadence('对话窄屏');
  await shot('dialogue-720x540-daylight.png');
  await pictureSwitch('nightwave', 'dialogue-720x540-dusk.png');
  await shot('dialogue-720x540-nightwave.png');
  await resize(1280, 800);
  await pictureSwitch('daylight', 'dialogue-1280x800-dawn.png');
  await measure('对话宽屏', 'nightwave');
  await measureDialogueCadence('对话宽屏');
  await ev("document.querySelector('.dialogue-history-button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-history[data-open]')"));
  await delay(400);
  await measure('对话历史', 'daylight');
  await verifyReversal('对话历史');
  await resize(1280, 800, 1.25);
  await measure('对话历史 125% DPI', 'nightwave');
  await measureDialogueCadence('对话历史 125% DPI');
  await pictureSwitch('daylight', 'history-125pct-dawn.png');
  await ev("document.querySelector('.dialogue-history-button').click()");
  await ev(`${themeButton('晚风电台')}.click();document.documentElement.dataset.motion='reduced'`);
  await until(() => ev("!document.querySelector('html[data-theme-scene]') && document.documentElement.dataset.uiPreset==='nightwave'"));
  await ev(`${themeButton('白昼来信')}.click();delete document.documentElement.dataset.motion`);
  await resize(1280, 800);

  // ---------- 减少动效 ----------
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await delay(120);
  await ev(`${themeButton('晚风电台')}.click()`);
  const reducedState = await ev("({theme:document.querySelector('.dialogue-page').dataset.theme, layers:document.querySelectorAll('html[data-theme-scene],.config-theme-veil,.fold-morph i,.exlibris-ripple').length})");
  timeline.push('对话系统减少动效 ' + JSON.stringify(reducedState));
  assert.deepEqual(reducedState, {theme:'night',layers:0});
  await shot('dialogue-reduced-night.png');

  // 显式开启完整动效时允许折页，恢复系统减少动效则立即收束在最新主题。
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('关系')).click()");
  await until(() => ev("document.querySelector('.exlibris')?.dataset.motion === 'reduced'"));
  await ev("document.documentElement.dataset.motion = 'full'");
  await until(() => ev("document.querySelector('.exlibris')?.dataset.motion === 'full'"));
  await ev(`${themeButton('白昼来信')}.click()`);
  await until(() => ev("document.querySelector('.fold-morph i')?.getAnimations().length"));
  await ev("delete document.documentElement.dataset.motion");
  await until(() => ev("document.querySelector('.exlibris')?.dataset.theme === 'day' && !document.querySelector('.fold-morph i') && !document.documentElement.dataset.themeTransition"));

  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('对话')).click()");
  await until(() => ev("!!document.querySelector('.dialogue-host')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-messages-wrap')?.getAnimations().length"), false, '减少动效时直接进入对话');
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await delay(120);
  await direct('桌面');
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page === 'home'"));
  await delay(420);
  await ev(`${themeButton('晚风电台')}.click()`);
  await until(() => ev("document.documentElement.dataset.themeScene === 'home'"));
  await direct('对话');
  await until(() => ev("!!document.querySelector('.dialogue-host')"));
  await until(() => ev("!!document.querySelector('.dialogue-messages-wrap')"));
  assert.equal(await ev("document.querySelector('.dialogue-messages-wrap').getAnimations().length"), 0, '已记住对话窗口时直接返回阅读位置');
  assert.equal(await ev("document.documentElement.hasAttribute('data-switching') || !!document.querySelector('.theme-weather')"), false,
    '从桌面进入对话时立即清理同一策略下的窗景快照');
  assert.equal(await ev("document.documentElement.dataset.uiPreset"), 'nightwave');
  fs.writeFileSync(path.join(results, 'timeline.txt'), `${timeline.join('\n')}\n`);
  assert.deepEqual(errors, [], `页面异常: ${errors.join(' | ')}`);
  console.log(timeline.join('\n'));
  console.log(`截图目录: ${path.relative(root, results)}`);
}

run().catch(error => {
  if (timeline.length) console.error('最后一次测量', timeline.at(-1));
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try { ws?.close(); } catch { /* 忽略 */ }
  try { proc?.kill(); } catch { /* 忽略 */ }
  server.close();
  await delay(400);
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
});
