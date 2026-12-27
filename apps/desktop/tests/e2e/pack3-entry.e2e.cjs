'use strict';
/**
 * 包 3 · 冷启动选角页真实桌面核验（DL-147）：
 * 1. 冷启动先停在选角页，不直接进入工作区；
 * 2. 列表展示已建角色，主角色显示席位标识和当前人物介绍；
 * 3. 选定后进入共享工作区（主页），页面不残留「陪伴」概念。
 * 运行：node tests/e2e/pack3-entry.e2e.cjs（在 apps/desktop 下）
 * 夜间截图：$env:PAGE_LAYOUT_THEME="nightwave"; node tests/e2e/pack3-entry.e2e.cjs
 */
const { button, configControls, editor, element, setValue, sheet } = require('../helpers/config-page-controls.cjs');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveElectronExecutableInfo } = require('../helpers/electron-executable.cjs');

const { repoRoot: root, desktopDir, backendDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nowadays-p3-entry-'));
const hostToken = require('node:crypto').randomBytes(32).toString('hex');
const hostHeaders = { 'X-Nowadays-Host-Token': hostToken };

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label = 'condition', timeoutMs = 30000) {
  let last;
  for (const start = Date.now(); Date.now() - start < timeoutMs;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  throw Error(`等待超时(${label}): ${last || ''}`);
}

let backend, electron, ws, backendLog = '', electronLog = '', nextId = 0, base = '';
const waiting = new Map(), errors = [];

function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function ev(expression) {
  const result = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

const layoutTheme = process.env.PAGE_LAYOUT_THEME || 'daylight';
assert.ok(['daylight', 'nightwave'].includes(layoutTheme), 'PAGE_LAYOUT_THEME 应为 daylight 或 nightwave');
const layoutIssues = [];
async function checkLayout(page) {
  const out = path.join(testResultsDir, 'page-layout');
  fs.mkdirSync(out, { recursive: true });
  for (const [width, height] of [[720, 540], [920, 600], [1024, 640], [1280, 800], [1440, 840]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    // 只等待可见元素上的有限动画，循环动画不能阻塞截图或常规验收。
    await ev(`(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const animations = document.getAnimations().filter(animation => {
        const target = animation.effect?.target;
        return target instanceof Element && target.getClientRects().length &&
          Number.isFinite(animation.effect.getComputedTiming().endTime);
      });
      await Promise.race([Promise.allSettled(animations.map(animation => animation.finished)),
        new Promise(resolve => setTimeout(resolve, 1500))]);
    })()`);
    const issues = await ev(`(() => {
      const issues = [];
      for (const el of document.querySelectorAll('main, .studio-content, .role-entry-stage, .role-entry-card, .ui-page-dock, .config-outfit-layout, .config-outfit-layout .ui-layout-scroll, .config-outfit-hero')) {
        if (!el.clientWidth || !el.getClientRects().length) continue;
        if (el.scrollWidth > el.clientWidth + 2) issues.push(el.className + ' overflows by ' + (el.scrollWidth-el.clientWidth));
      }
      for (const el of document.querySelectorAll('.role-entry-name em,.role-entry-figure,.role-entry-meta')) {
        // 矮窗会收起席位装饰字；未渲染元素没有可比较的几何，不能算作溢出。
        if (!el.getClientRects().length) continue;
        const r = el.getBoundingClientRect(), card = el.closest('button').getBoundingClientRect();
        if (r.right > card.right+1 || r.left < card.left-1 || r.bottom > card.bottom+1) issues.push(el.className || el.tagName);
      }
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
      const theme = rect('.studio-header .ui-theme-switcher');
      if (document.querySelector('.studio-header button[aria-label="减少动效"]')) issues.push('顶栏不应展示减少动效入口');
      if (theme) {
        const heights = ['.studio-header', '.studio-footer', '.ui-page-dock'].map(selector => rect(selector)?.height);
        const expected = innerWidth <= 959 ? [44, 54, 48] : [44, 60, 50];
        if (heights.some((height, i) => height !== expected[i])) issues.push('壳层高度 ' + heights.join('/'));
      }
      const brand = rect('.studio-header .ui-studio-brand');
      if (innerWidth === 720 && brand && theme && (brand.bottom <= theme.top || theme.bottom <= brand.top || brand.right > theme.left + 1)) {
        issues.push('窄窗品牌与主题切换未在同一行分开排列');
      }
      for (const selector of ['.ui-page-dock', '.config-sheet', '.config-sheet-actions', '.dialogue-history[data-open]']) {
        const r = rect(selector);
        if (r?.width && (r.left < -2 || r.top < -2 || r.bottom > innerHeight + 2 || r.right > innerWidth + 2)) issues.push(selector + ' outside window');
      }
      const enter = rect('.home-primary-actions button'), content = rect('.studio-content');
      if (enter && content && enter.bottom > content.bottom + 1) issues.push('主页按钮被裁切');
      const art = rect('.home-scene-art'), caption = rect('.home-scene-caption');
      if (art && art.height === 0) issues.push('主页绘图区高度为零');
      if (caption) issues.push('主页不应保留左下角服饰图注');
      const plate = rect('.portrait-mat');
      if (plate && content && innerWidth === 720 && innerHeight === 540) {
        const visible = Math.min(plate.bottom, content.bottom) - Math.max(plate.top, content.top);
        if (visible < plate.height / 2) issues.push('首屏露出的藏书票人像不足一半');
      }
      return issues;
    })()`);
    if (page === 'entry') assert.ok(await ev("document.querySelector('.role-entry-card').getBoundingClientRect().bottom <= document.querySelector('.role-entry-actions').getBoundingClientRect().top + 1"), '单个角色的完整卡片在页脚上方');
    layoutIssues.push(...issues.map(issue => page + ' ' + width + ' ' + issue));
    if ((width === 720 && height === 540) || (width === 1280 && height === 800) || (width === 1440 && height === 840)) {
      const screenshot = Buffer.from((await cmd('Page.captureScreenshot', { format: 'png' })).data, 'base64');
      const sizeDir = path.join(out, layoutTheme, width + 'x' + height);
      fs.mkdirSync(sizeDir, { recursive: true });
      fs.writeFileSync(path.join(sizeDir, page + '.png'), screenshot);
      if (width === 720 && layoutTheme === 'daylight') fs.writeFileSync(path.join(out, page + '.png'), screenshot);
    }
  }
}

async function run() {
  backend = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', '--app-root', path.join(temp, 'app'), '--port', '0'], {
    cwd: backendDir,
    env: { ...process.env, NOWADAYS_HOST_TOKEN: hostToken },
    windowsHide: true,
  });
  backend.stdout.on('data', data => backendLog += data);
  backend.stderr.on('data', data => backendLog += data);
  const port = await until(() => /"event":"listening","host":"[^"]+","port":(\d+)/.exec(backendLog)?.[1], 'backend-listen');
  base = `http://127.0.0.1:${port}`;

  // 冷启动：不设置 NOWADAYS_SKIP_ROLE_PICKER，验证入口页真实出现。
  const env = { ...process.env, NOWADAYS_BACKEND_URL: base, NOWADAYS_APP_ROOT: path.join(temp, 'desktop'), NOWADAYS_HOST_TOKEN: hostToken };
  delete env.NOWADAYS_SKIP_ROLE_PICKER;
  delete env.ELECTRON_RUN_AS_NODE;
  const electronInfo = resolveElectronExecutableInfo({ repoRoot: root });
  electron = spawn(electronInfo.executable, [
    '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`,
    desktopDir,
  ], { env, windowsHide: true });
  electron.stdout.on('data', data => electronLog += data);
  electron.stderr.on('data', data => electronLog += data);

  const debugPort = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(electronLog)?.[1], 'devtools');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(i => i.url.startsWith('desk://bundle/')), 'target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const job = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? job?.reject(message.error) : job?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.text);
    }
  };
  await cmd('Runtime.enable');
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  // 1. 冷启动停在选角页，未进入工作区。
  await until(() => ev("!!document.querySelector('.role-entry')"), 'role-entry-visible');
  assert.equal(await ev("!!document.querySelector('.studio-shell')"), false, '选角页出现前不应渲染工作区外壳');

  // 2. 角色卡片：主角色带标识与初始介绍。
  await until(() => ev("document.querySelectorAll('[role=option].role-entry-card:not(.role-entry-new)').length >= 1"), 'role-cards');
  const cards = await ev(`[...document.querySelectorAll('.role-entry-card:not(.role-entry-new)')].map(card => ({
    name: card.querySelector('.role-entry-name')?.childNodes[0]?.textContent?.trim() || '',
    builtin: card.hasAttribute('data-builtin'),
    badge: card.querySelector('.role-entry-name em')?.textContent || '',
    bio: card.querySelector('.role-entry-bio')?.textContent || '',
  }))`);
  assert.ok(cards.length >= 1, '至少展示一位角色');
  const builtin = cards.find(card => card.builtin);
  assert.ok(builtin, '内置夏澄应带内置标识');
  assert.equal(builtin.badge, '常驻主角色 · 默认保留');
  assert.ok(builtin.bio.trim().length > 10, '入口页应显示首次播种的人物介绍');
  assert.ok(builtin.bio.includes('既能在日常对话里随时聊聊') && !builtin.bio.includes('陪伴'));
  if (layoutTheme === 'nightwave') {
    // 通过实际主题控件保存偏好，再冷启动选角页，覆盖入口本身的夜间样式。
    await ev("[...document.querySelectorAll('.role-entry-actions button')].find(b => b.textContent === '进入桌面')?.click()");
    await until(() => ev("!!document.querySelector('.studio-shell[data-page=\"home\"]')"), 'theme-workspace-home');
    await until(() => ev("!!document.querySelector('.ui-theme-switcher [data-theme-choice=\"nightwave\"]')"), 'night-theme-control');
    await ev("document.querySelector('.ui-theme-switcher [data-theme-choice=\"nightwave\"]').click()");
    await until(() => ev("document.querySelector('.ui-theme-switcher [data-theme-choice=\"nightwave\"]')?.getAttribute('aria-pressed') === 'true'"), 'night-theme-selected');
    await until(() => ev("localStorage.getItem('nowadays.theme-preset.v1') === 'nightwave'"), 'night-theme-saved');
    await until(() => ev("!document.documentElement.hasAttribute('data-theme-transition')"), 'night-theme-settled');
    await cmd('Page.reload');
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(() => ev("!!document.querySelector('.role-entry-card[data-builtin]')"), 'night-role-entry');
  }
  await until(() => ev("document.activeElement?.matches('.role-entry-card[data-autofocus]')"), '首卡获得自动焦点');
  await checkLayout('entry');
  await cmd('Input.dispatchKeyEvent', {type:'keyDown', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39});
  await cmd('Input.dispatchKeyEvent', {type:'keyUp', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39});
  assert.equal(await ev("document.activeElement?.matches('.role-entry-card:focus-visible:not([data-autofocus])')"), true, '首次按键恢复标准焦点环');

  // 3. 进入工作区，主页显示当前角色。
  await ev("[...document.querySelectorAll('.role-entry-actions button')].find(b => b.textContent === '进入桌面')?.click()");
  await until(() => ev("!!document.querySelector('.studio-shell[data-page=\"home\"]')"), 'workspace-home');
  assert.equal(await ev("!!document.querySelector('.role-entry')"), false, '进入后不再显示选角页');
  assert.equal(await ev("document.body.innerText.includes('陪伴')"), false, '全站不应残留「陪伴」文案');

  const { click, tab, openSheet } = configControls(ev, until);
  await checkLayout('home');
  assert.equal(await ev("!!document.querySelector('.home-scene-caption')"), false, '主页不应展示服饰名称卡片');
  await until(() => ev("document.querySelector('.home-letter-primary')?.textContent?.trim()==='设置对话模型'"), '首次配置直达');
  assert.equal(await ev("document.querySelector('.home-history')?.textContent.trim()"), '查看历史');
  assert.equal(await ev("document.querySelector('.home-rooms')?.getAttribute('aria-label')"), '群聊');
  assert.deepEqual(
    await ev("[...document.querySelectorAll('.home-link-row button')].map(b => b.textContent.trim())"),
    ['查看关系', cards.length > 1 ? '切换角色' : '选择角色'],
    '主页次级入口应为查看关系与切换角色'
  );
  assert.equal(await ev("!!document.querySelector('.home-watermark-glyph, .home-headpiece, .home-colophon, .home-seal')"), false, '折角信笺首页去掉独立装饰');
  assert.match(await ev("getComputedStyle(document.querySelector('.home-account h2')).fontFamily"), /WJ Title/, '角色名沿用首页书名体');
  assert.match(await ev("getComputedStyle(document.querySelector('.home-letter-primary'), '::before').clipPath"), /^polygon/, '主页主入口呈现折角');
  assert.equal(await ev("!!document.querySelector('.home-account-signature')"), false, '主页不应展示近况或签名文案');
  assert.equal(await ev("getComputedStyle(document.querySelector('.home-letter')).backgroundColor"), 'rgba(0, 0, 0, 0)', '主页右侧文字区不应有背景框');
  assert.equal(await ev("!!document.querySelector('.home-switch-role')"), true, '主页应提供切换角色入口');
  const onboarding = element('.home-rooms');
  // 视口变化和真实按键释放都会触发过渡。只按控件是否静止决定何时采样，不按坐标是否相等重试。
  const anchors = async () => {
    await ev('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))');
    return until(() => ev(`(() => {
      const letter = document.querySelector('.home-letter');
      if (letter.getAnimations({subtree:true}).some(a => (a.pending || a.playState === 'running') &&
          Number.isFinite(a.effect?.getComputedTiming().endTime))) return null;
      return [document.querySelector('.home-letter-primary'), ${onboarding}].map(el => {
        const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
      });
    })()`), '首页主操作和引导控件过渡结束');
  };
  for (const [width, height] of [[720, 540], [1440, 840], [1280, 800]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const before = await anchors();
    const [[left, y, w, h], [x, top, size, height2]] = before;
    assert.ok(left + w <= x && x + size <= width && top + height2 <= height && y + h <= height, '群聊和主操作不重叠');
    await ev("document.querySelector('.home-rooms').focus()");
    assert.deepEqual(await anchors(), before);
  }

  // 切换角色往返选角页：保持当前角色高亮，返回桌面后不残留半透明样式。
  const brand = () => ev(`[...document.querySelectorAll('.ui-studio-brand > *')].map(el => {
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    return [r.x, r.y, r.width, r.height, style.fontFamily, style.fontWeight];
  })`);
  const homeBrand = await brand();
  await click(element('.home-switch-role'));
  await until(() => ev("!!document.querySelector('.role-entry[data-return=\"true\"]')"), 'return-role-entry');
  assert.deepEqual(await brand(), homeBrand, '品牌图文在切换角色时保持原位');
  assert.equal(await ev("document.querySelector('.role-entry-col.on .role-entry-name')?.childNodes[0]?.textContent?.trim()"), '夏澄');
  assert.equal(await ev("document.querySelector('.role-entry-back')?.textContent?.trim()"), '返回桌面');
  await click(element('.role-entry-back'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page === 'home' && !document.querySelector('.role-entry')"), 'return-to-home');
  assert.ok(await ev("document.activeElement.matches('.home-switch-role')"), '取消选角后恢复到切换角色');
  await until(() => ev(`(() => {
    const targets = ['.studio-home-content', '.studio-footer-scope', '.studio-header .ui-theme-switcher']
      .map(s => document.querySelector(s)).filter(Boolean);
    return targets.every(el => el.getAnimations().length === 0 && Number(getComputedStyle(el).opacity) > 0.99);
  })()`), 'home-return-settled');

  // 减少动效下往返切换应瞬时完成且无残影。
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await click(element('.home-switch-role'));
  await until(() => ev("!!document.querySelector('.role-entry[data-return=\"true\"][data-motion=\"reduced\"]')"), 'reduced-return-role-entry');
  await ev("[...document.querySelectorAll('.role-entry-actions button')].find(b => b.textContent === '进入桌面')?.click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page === 'home' && !document.querySelector('.role-entry')"), 'reduced-reenter-home');
  assert.ok(await ev("document.activeElement.matches('.home-letter-primary')"), '确认进入后聚焦主操作');
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const [page, label, menu] of [['roles','关系'], ['conversation','对话'], ['feed','动态',true], ['extensions','扩展',true], ['settings','设置',true], ['role-config','角色配置',true]]) {
    if (menu) await click(element('.ui-page-dock .ui-menu-trigger'));
    await click(button(label, menu ? '.ui-menu-panel:not([inert])' : '.ui-page-dock'));
    if (page === 'conversation') await require('../helpers/open-direct-chat.cjs').chooseSingle(ev);
    await until(() => ev(`document.querySelector('.studio-shell').dataset.page === ${JSON.stringify(page)}`), page);
    await delay(350);
    if (page === 'feed') {
      await until(() => ev("!document.querySelector('.feed-agenda')"), '无安排时收起日程');
      assert.equal(await ev("!!document.querySelector('.feed-bookmark .ui-disclosure-trigger, .feed-next-list')"), false);
    }
    if (page === 'settings') assert.equal(await ev("document.querySelector('.studio-footer-info')?.innerText.trim()"), cards.length + ' 位角色');
    await checkLayout(page);
    if (page === 'settings' || page === 'conversation') {
      const settings = page === 'settings';
      await click(element(settings ? '.config-catalog-add' : '.dialogue-history-button'));
      await until(() => ev(settings ? "!!document.querySelector('.config-sheet')" : "!!document.querySelector('.dialogue-history[data-open]')"));
      await delay(350);
      if (!settings) {
        await until(() => ev("!!document.querySelector('.dialogue-history-empty > svg')"), '无历史时直接显示时钟');
        assert.equal(await ev("!!document.querySelector('.dialogue-timeline, .dialogue-history-day, .dialogue-clear-filters, .dialogue-empty-reset, .dialogue-card-controls')"), false);
        assert.equal(await ev("document.querySelector('.dialogue-history-empty > svg').getBoundingClientRect().height"), 30);
      }
      await checkLayout(settings ? 'model-editor' : 'history');
      await click(element(settings ? '.config-sheet-x' : '.dialogue-history-close'));
      await until(() => ev(settings ? "!document.querySelector('.config-sheet')" : "!document.querySelector('.dialogue-history')"));
      if (settings) {
        await tab('本机');
        const motionPreference = element('#config-local-appearance select');
        await until(() => ev(`!!${motionPreference}`), 'settings-motion-preference');
        assert.deepEqual(await ev(`[...${motionPreference}.options].map(option => option.value)`), ['system', 'reduced', 'full']);
        await ev(setValue(motionPreference, 'reduced'));
        await until(() => ev("document.documentElement.dataset.motion === 'reduced'"), 'settings-reduced-motion-applied');
        await ev(setValue(motionPreference, 'system'));
        await until(() => ev(`${motionPreference}.value === 'system'`), 'settings-motion-preference-restored');
      }
    }
  }
  assert.deepEqual(layoutIssues, [], '各页面的内容应适应窗口宽度');
  await tab('设定');
  const nameField = element(`${editor} input[aria-label="显示名"]`);
  const bioField = element(`${editor} textarea[aria-label="人物介绍"]`);
  await until(() => ev(`${nameField}?.value === '夏澄' && !!${bioField}?.value`), 'profile-loaded');
  assert.equal(await ev(`!!${element(editor + ' .config-role-delete-button')}`), false, '内置角色没有删除入口');
  assert.ok(await ev(`${element(editor)}.textContent.includes('常驻主角色')`));
  const save = element('.config-profile-actions button:last-child');
  await ev(setValue(nameField, '岚'));
  await ev(setValue(bioField, '一名档案管理员'));
  await click(save);
  await until(() => ev(`!${save}`), 'profile-saved');
  await ev(setValue(bioField, ''));
  await click(save);
  await until(() => ev(`!${save}`), 'bio-cleared');
  const stageFrame = () => ev(`(() => {
    const stage = document.querySelector('.config-stage');
    const portrait = stage.querySelector('.config-portrait.is-bust');
    const {x,y,width,height} = portrait.getBoundingClientRect();
    return {x,y,width,height, background:getComputedStyle(portrait).backgroundImage, name:stage.querySelector('.config-byline strong').textContent};
  })()`);
  const profileFrame = await stageFrame();
  await tab('外观');
  assert.equal(profileFrame.background, 'none');
  assert.deepEqual(await stageFrame(), profileFrame, '切换外观保留无背景的胸像取景和姓名');
  // 加载占位和真实服饰共用卡片样式，等到可编辑卡片出现再检查穿着状态。
  const outfitCard = element(editor + ' .config-outfit-card[data-edit]');
  await until(() => ev(`!!${outfitCard}`), 'outfit-list-loaded');
  assert.match(await ev(`${outfitCard}.textContent`), /当前穿着/);
  await openSheet(outfitCard, '编辑服饰');
  await checkLayout('outfit-editor');
  assert.deepEqual(layoutIssues, []);
  for (const target of [element(sheet + ' [data-sheet-focus]'), button('添加表情图', sheet)]) {
    assert.equal(await ev(`${target}?.disabled`), false);
  }
  const deleteOutfit = element(sheet + ' [data-delete-trigger="outfit"]');
  assert.equal(await ev(`${deleteOutfit}?.disabled`), true, '仅剩一套服饰时仍可编辑素材，但不可删除整套');
  assert.equal(await ev(`${deleteOutfit}?.getAttribute('aria-describedby')`), 'outfit-last');

  const assetName = element(sheet + ' input[aria-label="素材显示名"]');
  const saveOutfit = element(sheet + ' .config-save-btn');
  const homeChoice = element(sheet + ' [data-outfit-section="home"]');
  const faces = sheet + ' .config-face';
  const search = element(sheet + ' input[type=search]');
  const spriteName = await ev(`${element(faces)}.title`);
  await ev(`${search}.focus()`);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
  await until(() => ev("!!document.querySelector('.config-outfit-layout[data-layout=single]')"), '窄栏显示清单');
  const byEnter = async target => {
    await ev(`${target}.focus()`);
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', {
      type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }),
    });
  };
  await ev(setValue(search, spriteName));
  assert.equal(await ev(`document.querySelectorAll('${faces}').length`), 1);
  await byEnter(element(faces));
  const backToList = button('返回清单', sheet);
  await until(() => ev(`!!${backToList} && ${assetName}?.value === ${JSON.stringify(spriteName)}`), '回车进入单栏详情');
  assert.equal(await ev(`${button('删除表情图', sheet)}?.disabled`), false);
  assert.equal(await ev(`!!${button('替换主页立绘', sheet)}`), false, '差分编辑中不出现主页图操作');
  await ev(setValue(assetName, ' '));
  await byEnter(backToList);
  await until(() => ev(`document.activeElement === ${element(faces)}`), '返回清单恢复焦点');
  await click(homeChoice);
  assert.equal(await ev(`${button('替换主页立绘', sheet)}?.disabled`), false);
  await ev(setValue(assetName, '雨后立绘'));
  await click(backToList);
  await ev(setValue(search, '无此差分'));
  await click(saveOutfit);
  await until(() => ev(`document.activeElement === ${assetName} && ${assetName}?.getAttribute('aria-invalid') === 'true'`), '定位被过滤的首个错误');
  await ev(setValue(assetName, spriteName));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until(() => ev("!!document.querySelector('.config-outfit-layout[data-layout=split]')"), '加宽后显示清单与详情');
  await click(homeChoice);
  assert.equal(await ev(`${assetName}.value`), '雨后立绘', '切换时保留其他素材的草稿');
  await click(saveOutfit);
  await until(() => ev(`!${element(sheet)}`), 'outfit-saved');
  await openSheet(outfitCard, '编辑服饰');
  await click(homeChoice);
  await until(() => ev(`${assetName}?.value === '雨后立绘'`), 'asset-name-persisted');
  const roleId = (await (await fetch(`${base}/v1/roles`, { headers: hostHeaders })).json()).items.find(role => role.builtinKey === 'xiacheng').roleId;
  const outfits = async () => (await (await fetch(`${base}/v1/roles/${roleId}/appearance/outfits`, { headers: hostHeaders })).json()).items;
  const outfit = (await outfits()).find(item => item.home?.displayName === '雨后立绘');
  assert.ok(outfit?.sprites.length);
  assert.equal(await ev(`document.querySelectorAll('${faces}').length`), outfit.sprites.length, '所有差分均有唯一、可操作的入口');
  const readOutfit = async () => (await outfits()).find(item => item.outfitId === outfit.outfitId);
  await click(button('删除主页立绘', sheet));
  await click(button('删除', sheet + ' .config-sheet-actions'));
  await until(async () => (await readOutfit()).home === null, 'home-removed');

  const sprite = outfit.sprites[0];
  const activeSprite = element(faces + '[aria-current=true]');
  await until(() => ev(`${activeSprite}?.dataset.assetId === ${JSON.stringify(sprite.assetId)}`), 'sprite-selected');
  await ev(setValue(assetName, '雨后差分'));
  await cmd('Page.setInterceptFileChooserDialog', { enabled: true });
  await click(button('替换表情图', sheet));
  const { root: documentRoot } = await cmd('DOM.getDocument');
  const { nodeId } = await cmd('DOM.querySelector', { nodeId: documentRoot.nodeId, selector: sheet + ' input[type=file]' });
  await cmd('DOM.setFileInputFiles', { nodeId, files: [xiachengPortraitFixture] });
  await cmd('Page.setInterceptFileChooserDialog', { enabled: false });
  await until(async () => {
    const current = await readOutfit();
    return current.sprites.length === outfit.sprites.length && !current.sprites.some(item => item.assetId === sprite.assetId);
  }, 'sprite-replaced');
  await until(() => ev(`${activeSprite}?.dataset.assetId && ${activeSprite}.dataset.assetId !== ${JSON.stringify(sprite.assetId)} && ${assetName}.value === '雨后差分'`), '替换差分时保留尚未保存的名称');
  await click(saveOutfit);
  await until(async () => (await readOutfit()).sprites.some(item => item.displayName === '雨后差分'), '新图可保存草稿');
  const stateUrl = `${base}/v1/roles/${roleId}/state`;
  const roleState = async () => (await fetch(stateUrl, { headers: hostHeaders })).json();
  const wearing = await roleState();
  assert.equal(wearing.state.outfitId, outfit.outfitId);
  const form = new FormData();
  form.append('name', '明日备用衫');
  form.append('home', new Blob([fs.readFileSync(xiachengPortraitFixture)], { type: 'image/png' }), 'home.png');
  const backupResponse = await fetch(`${base}/v1/roles/${roleId}/appearance/outfits`, { method: 'POST', body: form, headers: hostHeaders });
  assert.equal(backupResponse.status, 201);
  const backup = await backupResponse.json();
  await cmd('Page.reload');
  await until(() => ev("document.querySelector('.role-entry-card[data-builtin] .role-entry-name')?.firstChild?.textContent === '岚'"), 'entry-renamed');
  assert.equal(await ev("document.querySelector('.role-entry-card[data-builtin] .role-entry-bio').textContent"), '暂未写下介绍');
  await click(button('进入桌面', '.role-entry-actions'));
  await click(element('.ui-page-dock .ui-menu-trigger'));
  await click(button('角色配置', '.ui-menu-panel:not([inert])'));
  await tab('外观');
  const spareCard = `[...document.querySelectorAll('${editor} .config-outfit-card')].find(card => card.textContent.includes('明日备用衫'))`;
  const expectedCover = (await readOutfit()).sprites[0].assetId;
  await until(() => ev(`document.querySelector('.config-stage img[alt="角色立绘"]')?.getAttribute('src')?.endsWith(${JSON.stringify('/' + encodeURIComponent(expectedCover))})`), '已穿服饰缺少主页图，左页预览同套差分');
  assert.equal(await ev(`document.querySelector('${editor} .config-outfit-card[data-wearing] img').getAttribute('src') === document.querySelector('.config-stage img[alt="角色立绘"]').getAttribute('src')`), true, '右页当前穿着与左页预览相同');
  await openSheet(spareCard, '编辑服饰');
  assert.equal(await ev(`${deleteOutfit}?.disabled`), false, '备用服饰可删除');
  await click(button('删除服饰…', sheet));
  await click(button('删除', sheet + ' .config-sheet-actions'));
  await until(async () => !(await outfits()).some(item => item.outfitId === backup.outfitId), 'backup-outfit-removed');
  await until(() => ev(`!${element(sheet)}`), 'backup-outfit-editor-closed');
  assert.ok(await readOutfit(), '删除备用套装后保留当前服饰及其编辑后的素材');
  assert.equal((await roleState()).state.outfitId, wearing.state.outfitId);

  // 关系页也读取用户保存的名字。
  await click(button('关系', '.ui-page-dock'));
  await until(() => ev("!!document.querySelector('.exlibris') && !!document.querySelector('[data-testid=\"plate-name\"]')"), 'relations-loaded');
  const plateName = await ev("document.querySelector('[data-testid=\"plate-name\"]').textContent.trim()");
  assert.equal(plateName, '岚', '关系页应停在选角页选定的角色上');

  const longName = '长名' + '白昼来信与晚风电台'.repeat(22);
  for (let i = 0; i < 12; i++) {
    const response = await fetch(base + '/v1/roles', { method: 'POST', headers: { ...hostHeaders, 'Content-Type':'application/json'},
      body: JSON.stringify({ displayName: i === 0 ? longName : 'ArchiveKeeperWithAnUnbrokenName' + i, definition: {text:'选角布局测试'} }) });
    assert.ok(response.ok, '创建长名称测试角色');
  }
  await cmd('Page.reload', { ignoreCache: true });
  await until(async () => {
    const entry = await ev(`({ cards: document.querySelectorAll('.role-entry-card').length,
      page: document.querySelector('.studio-shell')?.dataset.page,
      title: document.querySelector('.role-entry h1')?.textContent })`);
    assert.ok(entry.cards >= 13, JSON.stringify(entry));
    return true;
  }, 'single-row-entry');
  await checkLayout('entry-many');
  assert.deepEqual(layoutIssues, []);
  // 藏书票陈列是单行横向书架：13 位角色靠架内横滚到达首尾，页面本身不出现纵向滚动区。
  assert.ok(await ev(`(() => {
    const track = document.querySelector('.role-entry-track');
    const stage = document.querySelector('.role-entry-stage');
    const cards = document.querySelectorAll('.role-entry-card');
    if (!track || !cards.length) return false;
    if (track.scrollWidth <= track.clientWidth + 1) return false;
    track.scrollLeft = 0;
    const first = cards[0].getBoundingClientRect().left >= stage.getBoundingClientRect().left - 1;
    track.scrollLeft = track.scrollWidth;
    const last = cards[cards.length - 1].getBoundingClientRect().right <= stage.getBoundingClientRect().right + 1;
    return first && last && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`), '单行书架可横滚到首尾且不产生页面级横向溢出');

  // 极长名在原位查看，失焦后恢复开头；未配置立绘的入口应编辑选中的角色。
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await click(element('.role-entry-card[aria-label^="长名"]'));
  await click(element('.role-entry-col.on .role-entry-tag-btn'));
  await until(() => ev("!!document.querySelector('.home-scene-empty button')"), 'missing-portrait');
  const heading = element('.home-account h2');
  await until(() => ev(`${heading}?.tabIndex === 0`), 'long-name-focusable');
  assert.equal(await ev(`${heading}.textContent`), longName);
  const top = () => ev("document.querySelector('.home-letter-primary').getBoundingClientRect().top");
  const beforeFocus = await top();
  await ev("document.querySelector('.home-letter-primary').focus()");
  const pressTab = async modifiers => {
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers });
  };
  await pressTab(8);
  if (await ev("document.activeElement.matches('.home-history')")) await pressTab(8);
  assert.ok(await ev(`document.activeElement === ${heading} && getComputedStyle(${heading}).overflowY === 'auto'`), '键盘可查看完整角色名');
  await ev(`${heading}.scrollTop = ${heading}.scrollHeight`);
  assert.ok(await ev(`${heading}.scrollTop > 0`));
  await pressTab(0);
  assert.equal(await ev(`${heading}.scrollTop`), 0);
  assert.equal(await top(), beforeFocus);
  await click(element('.home-scene-empty button'));
  const wardrobeVisible = `document.querySelector('.config-tabs [aria-current=page]')?.getAttribute('aria-label') === '外观'
    && [...document.querySelectorAll('.config-wardrobe-head h2')].some(node => node.offsetWidth && node.textContent === '衣柜')`;
  await until(() => ev(wardrobeVisible), 'configure-home-portrait');
  assert.equal(await ev("document.querySelector('.config-byline strong').textContent"), longName);
  assert.equal(await ev("document.querySelector('.config-edit-name').textContent"), longName);
  await tab('设定');
  await until(() => ev("document.querySelector('.config-portrait-link')?.offsetWidth > 0"), '空立绘提供配置外观入口');
  assert.ok(await ev(`(() => {
    const book = document.querySelector('.config-book');
    const nav = book.querySelector('.config-tabs');
    const name = book.querySelector('.config-edit-name');
    return book.scrollWidth <= book.clientWidth + 1 && name.offsetWidth > 0 && name.scrollWidth > name.clientWidth
      && nav.getBoundingClientRect().left <= book.getBoundingClientRect().left + 2
      && [...nav.querySelectorAll('strong')].every(label => label.offsetWidth && label.scrollWidth <= label.clientWidth + 1);
  })()`), '窄窗空立绘不占列，长名省略且分区名称完整可见');
  await click(element('.config-portrait-link'));
  await until(() => ev(`(${wardrobeVisible}) && document.activeElement?.matches('.config-wardrobe-head h2')`), '快捷入口打开衣柜并聚焦标题');

  console.log(JSON.stringify({ entryVisible: true, builtinBadge: builtin.badge, plateName, errors }, null, 2));
  assert.deepEqual(errors, []);
}

run().catch(error => {
  console.error(error, '\n--- backend ---\n', backendLog.slice(-1500), '\n--- electron ---\n', electronLog.slice(-1500));
  process.exitCode = 1;
}).finally(async () => {
  try { ws?.close(); } catch { /* ignore */ }
  for (const child of [electron, backend]) {
    if (child) child.kill('SIGKILL');
  }
  for (let i = 0; i < 6; i += 1) {
    try { fs.rmSync(temp, { recursive: true, force: true }); break; } catch { await delay(250); }
  }
});
