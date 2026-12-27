"use strict";

// 仓库根目录运行：Node 24 + 已构建的 renderer；只使用隔离的本地假服务。
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');

const { repoRoot: root, desktopDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');
const results = path.join(testResultsDir, 'relations-v2');
fs.mkdirSync(results, { recursive: true });
const temp = fs.mkdtempSync(path.join(results, 'profile-'));
const now = '2026-11-09T10:00:00.000Z';
const profileFields = { outfitReviewedOn: '2026-11-25', longCustomProfileFieldWithoutSpaces: 'longValue'.repeat(12) };
const requests = [];
const evidenceResponses = [];
let extraEvidenceReads = 0;
let preference = { preferenceId: 'p1', subjectId: 'shared', description: '散步时一起听歌', revision: 1,
  status: 'active', locked: false, effective: true, sources: [1, 2, 3].map(i => ({ evidenceId: 'music-' + i, occurredAt: now, excerpt: '听歌' })) };
let rolesAvailable = false;
let firstRoleStateAvailable = false;
let refreshResponse;
let holdRefresh = false;
const roles = ['role-one', 'role-two'].map((roleId, index) => ({ roleId, displayName: index ? '乙角色' : '甲角色', status: 'ready', defaultWindowId: `w${index}` }));
function json(res, value, status = 200) { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(value)); }
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => raw += chunk);
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    let body; try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    requests.push({ path: p, body });
    const role = roles.find(item => p.includes(`/roles/${item.roleId}`)) ?? roles[0];
    if (p === '/v1/health') return json(res, { status: 'ok', version: 'test' });
    if (p === '/v1/roles') return rolesAvailable ? json(res, { items: roles }) : json(res, { error: { message: '本机角色库正在准备' } }, 503);
    if (p === `/v1/roles/${role.roleId}`) {
      return json(res, { ...role, createdAt: now, definition: { text: `${role.displayName}的介绍`, payload: {} }, definitionRevision: 1 });
    }
    if (p.endsWith('/appearance/outfits')) return json(res, { items: [{ outfitId: 'o', roleId: role.roleId, name: '服饰', home: { assetId: 'portrait', outfitId: 'o', usage: 'home' }, sprites: [] }] });
    if (p.endsWith('/appearance/assets/portrait')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(fs.readFileSync(xiachengPortraitFixture)); }
    if (p.endsWith('/state')) {
      if (role === roles[0] && !firstRoleStateAvailable) return json(res, { error: { message: '首位角色的资料暂时不可读取' } }, 503);
      if (holdRefresh && role.roleId === 'role-two') { refreshResponse = res; holdRefresh = false; return; }
      return json(res, { state: { outfitId: 'o', mood: `${role.displayName}的近况`, ...profileFields }, stateVersion: 1, updatedAt: now });
    }
    if (p.endsWith('/learned-preferences')) return json(res, { items: preference ? [preference] : [] });
    if (p.endsWith('/learned-preferences/p1')) {
      if (body?.expectedRevision !== preference?.revision) return json(res, { error: { message: '偏好版本已变化' } }, 409);
      const revision = preference.revision + 1;
      if (req.method === 'DELETE') {
        preference = null;
        return json(res, { preferenceId: 'p1', revision, status: 'deleted' });
      }
      if (req.method !== 'PATCH' || typeof body.locked !== 'boolean') return json(res, {}, 400);
      preference = { ...preference, revision, locked: body.locked, status: body.locked ? 'locked' : 'active' };
      return json(res, preference);
    }
    if (p.includes('/memory/evidence/music-')) return json(res, { content: '散步时一起听歌的原话', occurredAt: now });
    if (p.endsWith('/memory/search')) {
      const type = body?.types?.[0];
      return json(res, { items: type === 'event' ? [{ type, id: 'event-1', title: `${role.displayName}的经历`, snippet: '一起散步' }] : type === 'daily_summary' ? [{ type, id: 'summary-1', title: '日常概况' }] : [] });
    }
    if (p.endsWith('/memory/summaries/summary-1')) return json(res, {
      summary: '下雨时留在家里', experienceDate: '2026-11-06'
    });
    if (p.endsWith('/memory/events/event-1')) return json(res, {
      title: `${role.displayName}的经历`, summary: '一起散步', subjectiveExperience: '很开心', experienceDate: '2026-11-09',
      sources: [{ evidenceId: 'e1', ...(role.roleId === 'role-two' ? { consultedRoleId: 'role-one' } : {}) }, { evidenceId: 'e2' }], version: 1,
      claims: Array.from({ length: 12 }, (_, index) => ({ claimId: `c${index}`, kind: 'observation', text: `往事线索 ${index}` }))
    });
    if (p.endsWith('/memory/evidence/e2')) {
      extraEvidenceReads++;
      return json(res, { content: '第二份依据', occurredAt: '2026-11-09T18:04:14.000Z' });
    }
    if (p.endsWith('/memory/evidence/e1')) { evidenceResponses.push(res); return; }
    if (p.endsWith('/diaries')) return json(res, { items: [...Array.from({ length: 9 }, (_, index) => ({ diaryId: `d${index + 1}`, experienceDate: `2026-11-${String(9 - index).padStart(2, '0')}` })), { diaryId: 'broken', experienceDate: '2026-10-01' }] });
    if (p.endsWith('/diaries/broken')) return json(res, { error: { message: '日记文件不存在' } }, 404);
    if (/\/diaries\/d[1-9]$/.test(p)) return json(res, { eventIds: p.endsWith('/d1') ? ['event-1'] : [], experienceDate: `2026-11-${String(10 - Number(p.at(-1))).padStart(2, '0')}`, content: `# ${role.displayName}的日记\n\n这一天的记录。` });
    return json(res, { error: { message: `unhandled ${p}` } }, 404);
  });
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, timeout = 18000) { let error; for (const start = Date.now(); Date.now() - start < timeout;) { try { const value = await test(); if (value) return value; } catch (e) { error = e; } await delay(80); } throw Error(`timeout ${error || ''}`); }
let proc, ws, nextId = 0, logs = '';
const waiting = new Map(), errors = [];
function cmd(method, params = {}) { return new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); }
async function ev(expression) { const result = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
async function screenshot(name) { const shot = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(results, name), Buffer.from(shot.data, 'base64')); }
async function verifyEntryRetry() {
  const notice = '.role-entry-note[role=alert]';
  const enter = "[...document.querySelectorAll('.role-entry-actions button')].find(button => button.textContent === '进入桌面')";
  const retry = () => ev(`document.querySelector('${notice} button').click()`);
  await until(() => ev(`document.querySelector('${notice}')?.textContent.includes('本机角色库正在准备')`));
  assert.ok(await ev(`document.querySelector('${notice} p').textContent.startsWith('暂时无法读取角色列表。')`));
  // 角色列表读取失败按专项只给错误与重试：没有可用角色时不渲染进入入口与卡片。
  assert.equal(await ev(`!!${enter}`), false);
  assert.equal(await ev("document.querySelectorAll('.role-entry-card').length"), 0);
  rolesAvailable = true;
  await retry();
  await until(() => ev(`document.querySelector('${notice}')?.textContent.includes('首位角色的资料暂时不可读取')`));
  assert.ok(await ev(`document.querySelector('${notice} p').textContent.startsWith('角色资料暂时无法更新。')`));
  assert.equal(await ev(`${enter}.disabled`), false);
  assert.equal(await ev("document.querySelectorAll('.role-entry-card').length"), roles.length);
  const listRequests = requests.filter(request => request.path === '/v1/roles').length;
  firstRoleStateAvailable = true;
  await retry();
  await until(() => ev(`!document.querySelector('${notice}')`));
  assert.equal(requests.filter(request => request.path === '/v1/roles').length, listRequests);
  await ev(`${enter}.click()`);
}
async function checkCompactCover(mode) {
  for (const [width, height] of [[720, 540], [960, 540], [1024, 640]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await checkStrip(mode);
    const layout = await ev(`(() => {
      const viewport = document.querySelector('.studio-content');
      const bounds = viewport.getBoundingClientRect();
      const tabs = [...document.querySelectorAll('.leaves .paper-tab')];
      const ticket = document.querySelector('.portrait-plate').getBoundingClientRect();
      const titlePage = document.querySelector('.page-home .home-copy');
      const nodes = [...tabs, titlePage, document.querySelector('.ticket-namebutton'), document.querySelector('.plate-baseline')];
      return {
        scroll: viewport.scrollHeight - viewport.clientHeight,
        title: titlePage.querySelector('h1').textContent,
        entries: tabs.map(tab => tab.getAttribute('aria-label')),
        attached: tabs.every(tab => {
          const rect = tab.getBoundingClientRect();
          return rect.left <= ticket.right && rect.right > ticket.right && rect.right < titlePage.getBoundingClientRect().left;
        }),
        clipped: nodes.filter(node => {
          const rect = node.getBoundingClientRect();
          return !rect.height || rect.top < bounds.top || rect.bottom > bounds.bottom
            || rect.left < bounds.left || rect.right > bounds.right;
        }).map(node => node.className),
        covered: tabs.some(tab => {
          const rect = tab.getBoundingClientRect();
          return !tab.contains(document.elementFromPoint(rect.right - 26, rect.top + rect.height / 2));
        }),
      };
    })()`);
    assert.deepEqual(layout, { scroll: 0, title: '关系', entries: ['经历', '日记', '角色介绍'], attached: true,
      clipped: [], covered: false }, mode + ' ' + width + ' 首屏三张题签与人物票相连，右侧扉页独立');
    if (width === 720) await screenshot('compact-cover-' + mode + '.png');
  }
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
}

async function checkStrip(mode) {
  const value = await ev(`(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const strip = document.querySelector('.edition-strip');
    const active = strip.querySelector(${JSON.stringify(mode === 'night' ? '.glass' : '.letter-strip')});
    return {book:rect('.collection'), heading:rect('.plate-heading'), strip:rect('.edition-strip'),
      crumb:rect('.breadcrumb'), ribbon:rect('.ribbon'), folio:!!document.querySelector('.folio'),
      visible:getComputedStyle(strip).display!=='none' && getComputedStyle(active).display!=='none' && Number(getComputedStyle(active).opacity)>.99,
      pointer:getComputedStyle(strip).pointerEvents};
  })()`);
  assert.ok(value.visible && value.pointer === 'none', `装饰条不可见或阻挡操作: ${JSON.stringify(value)}`);
  assert.equal(value.folio, false, '页眉不应保留日期与角色序号');
  assert.ok(value.strip.left - value.crumb.right >= 4 && value.strip.width > 24 && value.strip.top >= value.book.top && value.strip.bottom <= value.book.bottom, `装饰条位置与导航或书页重叠: ${JSON.stringify(value)}`);
  assert.ok(Math.abs(value.strip.right - value.heading.right) < 1, `装饰条未沿页眉右侧对齐: ${JSON.stringify(value)}`);
  if (mode === 'day') assert.ok(value.ribbon.left - value.strip.right >= 4, '来信装饰条应为红书签留出间距');
}
async function openEvidence() {
  await ev("document.querySelector('.moment-actions .evidence-button').focus(); document.querySelector('.moment-actions .evidence-button').click()");
  await until(() => ev("document.querySelector('.evidence[role=region] [role=status]')?.textContent.includes('正在读取原始记录')"));
  await until(() => evidenceResponses.length);
  return evidenceResponses.shift();
}
async function checkEvidenceAnimation(animationName) {
  const placement = await until(() => ev(`(() => {
    const record = document.querySelector('.evidence[data-state=ready]');
    const ink = record?.querySelector('.evidence-location-ink');
    if (!ink || document.activeElement !== record) return false;
    const rect = record.getBoundingClientRect();
    const host = document.querySelector('.reading-sheet').getBoundingClientRect();
    const style = getComputedStyle(ink);
    return { visible: rect.top < host.bottom && rect.bottom > host.top, name: style.animationName,
      duration: style.animationDuration, text: record.textContent.includes('保存的原始记录') };
  })()`));
  assert.ok(placement.visible && placement.text, JSON.stringify(placement));
  assert.equal(placement.name, animationName);
  if (animationName !== 'none') assert.equal(placement.duration, '1.2s');
}
async function verifyEvidence() {
  await cmd('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const first = await openEvidence();
  const record = { content: '保存的原始记录', occurredAt: '2026-11-09T18:04:12.000Z' };
  json(first, record);
  await checkEvidenceAnimation('relation-evidence-locate');
  const time = await ev(`(() => {
    const time = document.querySelector('.evidence time');
    return { dateTime: time.dateTime, label: time.textContent };
  })()`);
  assert.equal(time.dateTime, record.occurredAt);
  assert.match(time.label, /^2026年11月10日\s+02:04$/);
  assert.equal(extraEvidenceReads, 0);
  await ev("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('其他依据')).click()");
  await until(() => ev("document.querySelectorAll('.evidence')[1]?.textContent.includes('第二份依据')"));
  assert.equal(extraEvidenceReads, 1);
  await ev("window.firstEvidenceInk = document.querySelector('.evidence-location-ink'); document.querySelector('.moment-actions .evidence-button').click()");
  assert.equal(await ev("!!document.querySelector('.evidence')"), false);
  const second = await openEvidence();
  json(second, { error: { message: '原始记录暂时无法读取' } }, 503);
  await until(() => ev("document.querySelector('.evidence [role=alert]')?.textContent.includes('原始记录暂时无法读取')"));
  await ev("document.querySelector('.evidence button').click()");
  await until(() => evidenceResponses.length);
  json(evidenceResponses.shift(), { ...record, occurredAt: 'invalid-time' });
  await checkEvidenceAnimation('relation-evidence-locate');
  assert.equal(await ev("document.querySelector('.evidence .evidence-time')?.textContent"), '时间未记');
  assert.equal(await ev("!!document.querySelector('.evidence time')"), false);
  assert.equal(await ev("document.querySelector('.evidence-location-ink') !== window.firstEvidenceInk"), true, '重复回看应重新高亮');
  await ev("document.querySelector('.moment-actions .evidence-button').click()");
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await until(() => ev("document.querySelector('.exlibris')?.dataset.motion === 'reduced'"));
  json(await openEvidence(), record);
  await checkEvidenceAnimation('none');
  await cmd('Emulation.setEmulatedMedia', { features: [] });
}
async function verifyPreferences(mode) {
  const key = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode: code, text: key === 'Enter' && type === 'keyDown' ? '\r' : ''
    });
  };
  const toggle = "document.querySelector('.learned-preferences .ui-disclosure-trigger')";
  const actions = "document.querySelectorAll('.preference-row .moment-actions button')";
  await ev(toggle + '.focus()');
  await key('Enter', 13);
  await until(() => ev("document.querySelector('.preference-row')?.textContent.includes('散步时一起听歌')"));
  await key('Tab', 9);
  assert.ok(await ev('document.activeElement === ' + actions + '[0]'));
  await key('Enter', 13);
  await until(() => ev(actions + "[0].textContent.includes('取消锁定')"));
  await key('Enter', 13);
  await until(() => ev(actions + "[0].textContent === '锁定'"));
  await key('Tab', 9);
  await key('Tab', 9);
  await key('Enter', 13);
  await until(() => ev("document.querySelector('.preference-row .evidence')?.textContent.includes('听歌的原话')"));
  for (const [width, height] of [[1440,840],[1280,800],[720,540]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await ev("document.querySelector('.preference-row').scrollIntoView({block:'center',behavior:'instant'})");
    await delay(100);
    assert.ok(await ev(`[...document.querySelectorAll('.learned-preferences, .preference-row, .preference-line, .preference-row .evidence')]
      .every(node => node.scrollWidth <= node.clientWidth + 1 && node.clientWidth > 0)`), mode + width + ' 偏好或依据溢出');
    if (width !== 1280) await screenshot('preferences-' + mode + '-' + width + '.png');
  }
  await ev(actions + '[1].focus()');
  await key('Enter', 13);
  await until(() => ev("document.querySelector('[role=alertdialog]')?.textContent.includes('不再根据这些经历重新生成')"));
  await key('Escape', 27);
  await until(() => ev('document.activeElement === ' + actions + '[1]'));
  if (mode === 'night') {
    await key('Enter', 13);
    await until(() => ev("document.activeElement.textContent === '取消'"));
    await key('Tab', 9);
    assert.equal(await ev('document.activeElement.textContent'), '删除偏好');
    await key('Enter', 13);
    await until(() => ev("document.querySelector('.learned-preferences')?.textContent.includes('还没有记下相处偏好')"));
    assert.equal(preference, null);
    assert.ok(await ev("document.activeElement === document.querySelector('.learned-preferences [role=status]')"));
  }
  await ev(toggle + '.click()');
  await cmd('Emulation.setDeviceMetricsOverride', { width: mode === 'day' ? 1280 : 720, height: mode === 'day' ? 800 : 540, deviceScaleFactor: 1, mobile: false });
  await ev("document.querySelector('.reading-sheet').scrollTop = 0");
}

async function verifyRefresh() {
  holdRefresh = true;
  await ev("document.querySelector('[aria-label=刷新藏页]').focus(); document.querySelector('[aria-label=刷新藏页]').click()");
  await until(() => refreshResponse && ev("document.querySelector('[aria-label=刷新藏页]')?.getAttribute('aria-busy') === 'true'"));
  assert.ok(await ev("document.querySelector('.evidence[data-state=ready]')?.textContent.includes('保存的原始记录')"));
  json(refreshResponse, { error: { code: 'BACKEND_OFFLINE', message: '本地服务暂时连不上' } }, 503);
  await until(() => ev("document.querySelector('.sheet-footer')?.textContent.includes('仍显示上次的内容')"));
  assert.match(await ev("document.querySelector('.rail-identity').textContent"), /乙角色的近况/);
  refreshResponse = null;
  holdRefresh = true;
  await ev("document.querySelector('.sheet-footer button').click()");
  await until(() => refreshResponse);
  json(refreshResponse, { state: { outfitId: 'o', mood: '已更新的近况', ...profileFields }, stateVersion: 2, updatedAt: now });
  await until(() => ev("document.querySelector('.rail-identity')?.textContent.includes('已更新的近况') && !document.querySelector('[aria-label=刷新藏页]').hasAttribute('aria-busy')"));
  assert.doesNotMatch(await ev("document.querySelector('.sheet-footer').textContent"), /仍显示上次的内容/);
  assert.equal(await ev("document.querySelector('.sheet-footer .footer-hint')"), null, '关系页底栏不再显示打开角色配置');
}
async function verifyCorrectionLayout() {
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await until(() => ev('innerWidth === 720'));
  await checkStrip('day');
  await ev(`(() => {
    const button = [...document.querySelectorAll('.moment-actions button')].find(node => node.textContent === '更正经历');
    button.focus(); button.click();
  })()`);
  await until(() => ev("!!document.querySelector('.memory-correction details')"));
  await until(() => ev(`(() => {
    const dialog = document.querySelector('.memory-correction');
    return [dialog, dialog.closest('.ui-modal-backdrop')].every(layer =>
      getComputedStyle(layer).opacity === '1' && !layer.getAnimations().some(animation =>
        Number.isFinite(animation.effect.getComputedTiming().endTime) && (animation.pending || animation.playState === 'running')));
  })()`));
  await ev("document.querySelector('.memory-correction details').open = true; document.querySelector('.memory-correction-clue input').click()");
  await until(() => ev("document.querySelector('.memory-correction-scope')?.innerText.includes('已选 1 条线索，其中撤下 1 条')"));
  assert.ok(await ev("document.querySelector('.memory-correction-scope strong').textContent.includes(document.querySelector('.memory-correction-fields input').value)"), '底栏保留正在更正的经历');
  const panel = await ev(`(() => {
    const dialog = document.querySelector('.memory-correction');
    const fields = dialog.querySelector('.memory-correction-fields');
    dialog.querySelector('details').open = true;
    const footer = dialog.querySelector('.ui-dialog-actions');
    const before = footer.getBoundingClientRect();
    fields.scrollTop = fields.scrollHeight;
    const after = footer.getBoundingClientRect();
    return { scrollTop: fields.scrollTop, bodyBottom: fields.getBoundingClientRect().bottom, footerTop: after.top,
      footerBottom: after.bottom, stationary: Math.abs(after.top - before.top) < .5, viewport: innerHeight };
  })()`);
  assert.ok(panel.scrollTop > 0 && panel.stationary && panel.bodyBottom <= panel.footerTop + .5 && panel.footerBottom <= panel.viewport, JSON.stringify(panel));
  await screenshot('compact-memory-correction.png');
  await ev("document.querySelector('.memory-correction [aria-label=关闭弹窗]').click()");
  await until(() => ev("!!document.querySelector('[role=alertdialog]')"));
  await ev("[...document.querySelectorAll('[role=alertdialog] button')].find(el=>el.textContent==='继续编辑').click()");
  await until(() => ev("!document.querySelector('[role=alertdialog]') && document.querySelector('.memory-correction-clue input').checked"));
  await ev("document.querySelector('.memory-correction [aria-label=关闭弹窗]').click()");
  await until(() => ev("!!document.querySelector('[role=alertdialog]')"));
  await ev("[...document.querySelectorAll('[role=alertdialog] button')].find(el=>el.textContent==='放弃修改').click()");
  await until(() => ev("!document.querySelector('.memory-correction') && document.activeElement?.textContent === '更正经历'"));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until(() => ev('innerWidth === 1280'));
}
async function verifyProfileFields() {
  assert.ok(await ev(`(() => {
    const list = document.querySelector('.profile-lines');
    return list.textContent.includes('服饰确认日期2026-11-25') && [...list.querySelectorAll('dt')].every(label => {
      const text = document.createRange();
      text.selectNodeContents(label);
      const value = label.nextElementSibling;
      return text.getBoundingClientRect().right < value.getBoundingClientRect().left && value.scrollWidth <= value.clientWidth + 1;
    });
  })()`), '介绍字段与日期应可完整阅读，长字段应在各自列内换行');
  const created = await ev(`(() => {
    const time = document.querySelector('.profile-layout .profile-created time');
    const expected = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long' }).format(new Date(${JSON.stringify(now)}));
    return { date: time?.dateTime, label: time?.parentElement.textContent, expected: '创建于 ' + expected };
  })()`);
  assert.equal(created.date, now, '创建日期使用角色实际时间戳');
  assert.equal(created.label, created.expected, '角色介绍以本机日期显示创建时间');
}
async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, NOWADAYS_BACKEND_URL: `http://127.0.0.1:${server.address().port}`, NOWADAYS_APP_ROOT: path.join(temp, 'data') };
  delete env.NOWADAYS_SKIP_ROLE_PICKER;
  delete env.ELECTRON_RUN_AS_NODE;
  proc = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'chrome')}`, desktopDir], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.on('data', chunk => logs += chunk); proc.stderr.on('data', chunk => logs += chunk);
  const port = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1]);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => { const message = JSON.parse(data); if (message.id) { const job = waiting.get(message.id); waiting.delete(message.id); message.error ? job?.reject(message.error) : job?.resolve(message.result); } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text); };
  await cmd('Runtime.enable');
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await verifyEntryRetry();
  await until(() => ev("document.querySelector('.ui-page-dock') && document.querySelector('.studio-runtime')?.textContent.includes('2 位角色')"));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('关系')).click()");
  await until(() => ev("document.querySelector('.current-state')?.textContent.includes('甲角色的近况')"));
  await delay(1200);
  const width = await ev("document.querySelector('.collection').getBoundingClientRect().width");
  assert.ok(width > 1100, `书页意外收窄: ${width}`);
  const top = await ev("(()=>{const s=document.querySelector('.relationship-stage').getBoundingClientRect(),b=document.querySelector('.collection').getBoundingClientRect();return {stage:s.top,book:b.top,oldHeader:!!document.querySelector('.relationship-topbar')}})()");
  assert.ok(!top.oldHeader && Math.abs(top.book-top.stage) < 1, `书页未填满顶部: ${JSON.stringify(top)}`);
  await checkStrip('day');
  const leftRatio = await ev("document.querySelector('.book-surface .leaf.left').getBoundingClientRect().width / document.querySelector('.book-surface').getBoundingClientRect().width");
  assert.ok(Math.abs(leftRatio - .34) < .01, `左页比例意外改变: ${leftRatio}`);
  await screenshot('desktop-day.png');
  await checkCompactCover('day');
  await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await until(() => ev("getComputedStyle(document.querySelector('.tab-experiences .tab-caption')).opacity === '1'"));
  await ev("document.querySelector('.ticket-namebutton').focus()");
  for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await until(() => ev(`(() => {
    const tab = document.querySelector('.tab-experiences:focus-visible');
    const preview = tab && document.getElementById(tab.getAttribute('aria-describedby'));
    return preview?.textContent.includes('甲角色的经历') && getComputedStyle(preview).opacity === '1' &&
      getComputedStyle(tab.querySelector('.tab-caption')).opacity === '0';
  })()`));
  await ev("document.querySelector('.ticket-namebutton').focus()");
  await ev("document.querySelector('.ticket-namebutton').click()");
  const selector = await ev("(()=>{const p=document.querySelector('.ticket-menu').getBoundingClientRect(),b=document.querySelector('.collection').getBoundingClientRect();return {top:p.top,bottom:p.bottom,bookTop:b.top,bookBottom:b.bottom}})()");
  assert.ok(selector.top >= selector.bookTop && selector.bottom <= selector.bookBottom, `角色选择器被裁切: ${JSON.stringify(selector)}`);
  await ev("[...document.querySelectorAll('.ticket-menu [role=menuitemradio]')].find(x=>x.textContent.includes('乙角色')).click()");
  const portraitReveal = await ev(`(async () => {
    for (let i = 0; i < 5 && !document.querySelector('.portrait-plate.turning'); i += 1) {
      await new Promise(requestAnimationFrame);
    }
    const portrait = document.querySelector('.portrait-content');
    const animation = portrait.getAnimations().find(item => item.animationName === 'portrait-turn-reveal');
    if (!animation) return null;
    animation.pause();
    animation.currentTime = 0;
    const before = getComputedStyle(portrait).visibility;
    animation.currentTime = animation.effect.getTiming().duration * 0.75;
    const after = getComputedStyle(portrait).visibility;
    animation.play();
    return {before, after};
  })()`);
  assert.deepEqual(portraitReveal, { before: 'hidden', after: 'visible' }, '藏书票翻过中点后只揭示一次立绘');
  await until(() => ev("document.querySelector('.current-state')?.textContent.includes('乙角色的近况')"));
  await ev("document.querySelector('.tab-experiences').click()");
  await until(() => ev("document.querySelector('.moment-title')?.textContent.includes('乙角色的经历')"));
  assert.equal(await ev("document.querySelector('.moment-provenance')?.textContent"), '查询所得 · 甲角色');
  assert.equal(await ev("document.querySelector('#inner-eyebrow')?.textContent"), '经历 · 回看');
  assert.equal(await ev("document.querySelector('#inner-title')?.textContent"), '乙角色的经历');
  await checkStrip('day');
  await until(() => ev("!document.querySelector('.enter-experiences')"));
  await verifyPreferences('day');
  await ev("document.querySelector('.moment-open').click()");
  await until(() => ev("!!document.querySelector('.evidence-button')"));
  await until(() => ev("document.querySelectorAll('.experience-day header button').length === 2"));
  assert.deepEqual(await ev("[...document.querySelectorAll('.experience-day time')].map(el => el.textContent)"), ['2026-11-09', '2026-11-06']);
  assert.ok(await ev("document.querySelector('.moment-detail').textContent.includes('很开心') && document.querySelector('.moment-detail').textContent.includes('关联日记')"));
  await verifyEvidence();
  await screenshot('desktop-experience.png');
  await verifyRefresh();
  await verifyCorrectionLayout();
  await ev("document.querySelectorAll('.experience-day header button')[1].focus()");
  assert.ok(await ev("document.activeElement.closest('.experience-day')?.querySelector('time').textContent === '2026-11-06'"));
  for (const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent', {
    type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13, text: type === 'keyDown' ? '\r' : ''
  });
  console.log('回车定位日记', await ev("({date:document.querySelector('.diary-meta')?.textContent, focus:document.activeElement.tagName})"));
  await until(() => ev("document.querySelector('.diary-meta')?.textContent === '2026-11-06'"));
  assert.equal(await ev("document.querySelectorAll('.date-index button')[3].getAttribute('aria-selected')"), 'true');
  await ev("document.querySelector('.date-index button').click()");
  await until(() => ev("document.querySelectorAll('.date-index button').length===9 && document.querySelector('.status-line.error')?.textContent.includes('1 篇日记')"));
  assert.equal(await ev("document.querySelector('#inner-eyebrow')?.textContent"), '日记 · 随笔');
  assert.equal(await ev("document.querySelector('#inner-title')?.textContent"), '乙角色的日记');
  const diaryKey = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  };
  await ev("document.querySelector('.date-index [tabindex=\"0\"]').focus()");
  await diaryKey('End', 35);
  const beforeDiaryKey = await ev(`(() => {
    const tabs = [...document.querySelectorAll('.date-index button')];
    tabs[0].focus();
    return { selected: tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true'),
      focused: tabs.indexOf(document.activeElement), focusTag: document.activeElement.tagName };
  })()`);
  assert.equal(beforeDiaryKey.focused, 0, JSON.stringify(beforeDiaryKey));
  assert.equal(beforeDiaryKey.selected, 8, JSON.stringify(beforeDiaryKey));
  await diaryKey('ArrowDown', 40);
  const afterDiaryKey = await ev(`(() => {
    const tabs = [...document.querySelectorAll('.date-index button')];
    return { focused: tabs.indexOf(document.activeElement), selected: tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true'),
      tabStop: tabs.findIndex(tab => tab.tabIndex === 0) };
  })()`);
  assert.deepEqual(afterDiaryKey, { focused: 1, selected: 1, tabStop: 1 }, JSON.stringify(beforeDiaryKey));
  await ev("[...document.querySelectorAll('.inner-nav button')].find(x=>x.textContent.includes('角色介绍')).click()");
  await until(() => ev("document.querySelector('[data-testid=profile-definition]')?.textContent.includes('乙角色的介绍')"));
  await verifyProfileFields();
  await checkStrip('day');
  await until(() => ev("!document.querySelector('.inner-view.enter-profile')"));
  await screenshot('desktop-profile-creation.png');
  await ev("document.querySelector('.back-button').click()");
  await until(() => ev("!!document.querySelector('.tab-experiences')")); await delay(1000);
  assert.equal(await ev("document.activeElement?.classList.contains('tab-experiences')"), true, '返回时焦点回到最初的藏页');
  await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('晚风电台')).click()");
  await until(() => ev("document.querySelector('.exlibris')?.dataset.theme==='night'")); await delay(1800);
  await checkStrip('night');
  assert.equal(await ev("document.querySelector('.photo-caption') === null"), true, '旧图注仍在');
  assert.equal(await ev("!!document.querySelector('.portrait-mat img') && getComputedStyle(document.querySelector('.portrait-mat img')).filter === 'none'"), true, '夜间立绘缺失或被滤镜处理');
  // 票面按胸像取景：立绘放大到超过画框宽度，只露到胸口。
  assert.equal(await ev("(()=>{const img=document.querySelector('.portrait-mat img'),mat=document.querySelector('.portrait-mat');return !!img && getComputedStyle(img).objectFit === 'cover' && img.getBoundingClientRect().width > mat.getBoundingClientRect().width * 1.4})()"), true, '立绘未按胸像取景放大');
  await screenshot('desktop-night.png');
  await checkCompactCover('night');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await ev("document.querySelector('.tab-experiences').click()");
  await until(() => ev("!!document.querySelector('.experience-day header button') && !document.querySelector('.enter-experiences')"));
  assert.ok(await ev("[...document.querySelectorAll('.experience-day')].every(day => day.scrollWidth <= day.clientWidth + 1)"));
  await screenshot('compact-experiences-night.png');
  await verifyPreferences('night');
  await ev("document.querySelector('.moment-open').click()");
  await until(() => ev("document.querySelector('.moment-detail button')?.textContent.includes('关联日记')"));
  await ev("document.querySelector('.moment-detail button').click()");
  await until(() => ev("document.querySelector('.diary-meta')?.textContent === '2026-11-09' && !document.querySelector('.enter-diary')"));
  assert.ok(await ev("getComputedStyle(document.querySelector('.diary-paper'),'::before').content === 'none'"));
  assert.ok(await ev("document.querySelector('.date-index button span').getClientRects().length === 1"));
  await screenshot('compact-diary-night.png');
  await ev("document.querySelector('.back-button').click()");
  await until(() => ev("!!document.querySelector('.tab-experiences') && !document.querySelector('.home-enter')"));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false }); await delay(400);
  const compact = await ev("(()=>{const s=document.querySelector('.ticket-nameplate').getBoundingClientRect(),f=document.querySelector('.sheet-footer').getBoundingClientRect(),b=document.querySelector('.collection').getBoundingClientRect();return {switchBottom:s.bottom,footerTop:f.top,bookBottom:b.bottom}})()");
  assert.ok(compact.switchBottom <= compact.footerTop && compact.switchBottom <= compact.bookBottom, `紧凑窗口下换人入口遮挡: ${JSON.stringify(compact)}`);
  await screenshot('compact-night.png');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }); await delay(500);
  await checkStrip('night');
  assert.equal(await ev("document.documentElement.scrollWidth <= innerWidth + 1"), true, '窄屏出现横向溢出');
  await screenshot('mobile-night.png');
  const mobileSwitch = await ev("(()=>{const p=document.querySelector('.ticket-nameplate').getBoundingClientRect(),b=document.querySelector('.collection').getBoundingClientRect();return {top:p.top,bottom:p.bottom,bookTop:b.top,bookBottom:b.bottom}})()");
  assert.ok(mobileSwitch.top >= mobileSwitch.bookTop && mobileSwitch.bottom <= mobileSwitch.bookBottom, `窄屏角色切换被裁切: ${JSON.stringify(mobileSwitch)}`);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: false }); await delay(350);
  await checkStrip('night');
  await ev("document.querySelector('.tab-diary').click()");
  await until(() => ev("document.querySelector('.diary-paper')?.textContent.includes('乙角色的日记')"));
  await checkStrip('night');
  await ev("[...document.querySelectorAll('.inner-nav button')].find(x=>x.textContent.includes('角色介绍')).click()");
  await until(() => ev("document.querySelector('[data-testid=profile-definition]')?.textContent.includes('乙角色的介绍')"));
  await verifyProfileFields();
  await checkStrip('night');
  await ev("document.querySelector('.back-button').click()"); await delay(1000);
  assert.equal(await ev("document.activeElement?.classList.contains('tab-diary')"), true, '返回日记藏页时焦点应回到日记标签');
  assert.equal(errors.length, 0, JSON.stringify(errors));
  console.log(JSON.stringify({ bookWidth: width, leftRatio, selector, diaryErrorsIsolated: true, keyboardFocus: true, switchRole: true, evidence: true, refresh: true, correctionLayout: true, preferences: true, desktopNight: true, mobileDiary: true, errors }, null, 2));
}
run().catch(error => { console.error(error, logs.slice(-1500)); process.exitCode = 1; }).finally(async () => {
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 99999, method: 'Browser.close' })); ws.close(); } } catch {}
  await delay(600); if (proc && proc.exitCode === null) proc.kill(); server.close();
  try { if (path.dirname(path.resolve(temp)) === path.resolve(results) && path.basename(temp).startsWith('profile-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
