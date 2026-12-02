'use strict';

// 仓库根目录运行：临时后端数据目录 + Electron；不访问模型或外部服务。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { button, configControls, editor, element, setValue, sheet } = require('../helpers/config-page-controls.cjs');
const { repoRoot: root, desktopDir, backendDir, xiachengPortraitFixture } = require('../helpers/paths.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nowadays-ui-real-'));
const hostToken = require('node:crypto').randomBytes(32).toString('hex');
const hostHeaders = { 'X-Nowadays-Host-Token': hostToken };
const emptyPresets = path.join(temp, 'presets');
fs.mkdirSync(emptyPresets, { recursive: true });
const node = process.execPath;
const imagePath = xiachengPortraitFixture;
const invalidImagePath = path.join(temp, 'bad.png');
fs.writeFileSync(invalidImagePath, 'invalid image');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { let last; for (const start = Date.now(); Date.now() - start < 25000;) { try { const value = await fn(); if (value) return value; } catch (error) { last = error; } await delay(100); } throw Error(`等待超时: ${last || ''}`); }
let backend, electron, ws, backendLog = '', electronLog = '', nextId = 0, base = '';
const waiting = new Map(), errors = [];
function cmd(method, params = {}) { return new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); }
async function ev(expression) { const result = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
const { click, pickRole, tab, openSheet } = configControls(ev, until);
async function request(route, options = {}) { const response = await fetch(base + route, { ...options, headers: { ...hostHeaders, ...options.headers } }); const body = await response.json(); if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(body)}`); return body; }
const json = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function verifyWorldbooks(roleId, otherRoleId) {
  const route = `/v1/roles/${roleId}/worldbooks`;
  const openBooks = () => openSheet(element(`${editor} button[aria-label="编辑世界书"]`), '编辑世界书');
  const field = label => `[...document.querySelectorAll('.config-sheet .field-label')].find(node=>node.textContent===${JSON.stringify(label)})?.control`;
  const fill = async (label, value) => {
    const control = field(label);
    await until(() => ev(`!!(${control})`));
    await ev(setValue(control, value));
  };
  const save = () => click(element(`${sheet} .config-save-btn`));
  const closed = () => until(() => ev(`!${element(sheet)}`));
  await tab('扩展');
  await openBooks();
  await click(button('添加世界书', sheet));
  await fill('书名', '海岸记录');
  await click(button('添加条目', sheet));
  await fill('条目标题', '海港');
  await fill('关键词', '海港\n灯塔');
  await fill('设定正文', '潮汐表贴在门边');
  await click(button('添加条目', sheet));
  const booksBeforeInvalidSubmit = (await request(route)).books;
  const saveButton = element(`${sheet} .config-save-btn`);
  assert.equal(await ev(`${saveButton}.disabled`), false, '缺字段时仍可提交以就地标错');
  await click(saveButton);
  await until(() => ev(`${element(sheet)}?.innerText.includes('请填写条目标题。')`), 'worldbook-inline-error');
  await until(() => ev(`document.activeElement === ${field('条目标题')}`), 'worldbook-invalid-focus');
  assert.equal(await ev(`${field('条目标题')}?.getAttribute('aria-invalid')`), 'true', '条目标题应就地标错');
  assert.deepEqual((await request(route)).books, booksBeforeInvalidSubmit, '校验失败不得写入世界书');
  await fill('条目标题', '暗号');
  await fill('关键词', '灯塔');
  await fill('设定正文', '作者笔记');
  await fill('角色知情范围', 'author_only');
  await click(element(`${sheet} [aria-label="启用此条目"]`));
  await save();
  await closed();
  const first = await request(route);
  assert.equal(first.books[0].name, '海岸记录');
  const [known, secret] = first.books[0].entries;
  assert.deepEqual(known.keywords, ['海港', '灯塔']);
  assert.deepEqual([known.visibility, secret.visibility, secret.enabled], ['known', 'author_only', false]);
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, []);
  await openBooks();
  await click(element(`${sheet} [aria-label="启用整本世界书"]`));
  await fill('选择条目', secret.id);
  await click(button('移除条目', sheet));
  await save();
  await closed();
  const second = await request(route);
  assert.equal(second.books[0].enabled, false);
  assert.deepEqual(second.books[0].entries, [known]);
  await openBooks();
  await fill('书名', '未保存的书名');
  await request(route, { ...json({ expectedRevision: second.revision, books: [{ ...second.books[0], name: '另一窗口的书名' }] }), method: 'PUT' });
  await save();
  await until(() => ev(`!!${button('读取最新版本', sheet)}`));
  assert.equal(await ev(`(${field('书名')}).value`), '未保存的书名');
  await click(button('读取最新版本', sheet));
  await click(element('.config-sheet-confirm .danger'));
  await closed();
  await openBooks();
  await until(() => ev(`(${field('书名')})?.value==='另一窗口的书名'`));
  await click(button('移除这本书', sheet));
  await save();
  await closed();
  assert.deepEqual((await request(route)).books, []);
}
async function verifyDialoguePresets(roleId, otherRoleId) {
  const openPreset = () => openSheet(element(`${editor} button[aria-label="编辑对话预设"]`), '配置对话预设');
  const field = label => `[...document.querySelectorAll('.config-sheet .field-label')].find(node=>node.textContent===${JSON.stringify(label)})?.control`;
  const fill = async (label, value) => {
    const control = field(label);
    await until(() => ev(`!!(${control})`));
    await ev(setValue(control, value));
  };
  const switchFor = label => `[...document.querySelectorAll('${sheet} [role=switch]')].find(el=>(el.getAttribute('aria-label')||'').includes(${JSON.stringify(label)}))`;
  const rowTrigger = label => `[...document.querySelectorAll('${sheet} button.config-preset-row-trigger')].find(el=>el.querySelector('strong')?.textContent.trim()===${JSON.stringify(label)})`;
  const save = () => click(element(`${sheet} .config-save-btn`));
  const closed = () => until(() => ev(`!${element(sheet)}`));

  await openPreset();
  // 系统原生预设下隐藏不适用模板操作，列表用单开关且无冗余「已开启/已关闭」文字。
  assert.equal(await ev(`!!${button('编辑模板', sheet)} || !!${button('删除模板', sheet)}`), false, '系统原生预设不应显示编辑/删除模板按钮');
  const initialSheetText = await ev(`${element(sheet)}.innerText`);
  assert.equal(initialSheetText.includes('对话页显示'), false, '内置场景分组不应拆分出对话页显示开关');
  assert.equal(initialSheetText.includes('已开启') || initialSheetText.includes('已关闭'), false, '预设列表开关不应重复显示已开启/已关闭');

  // 点击系统能力行可弹出查看实际内容的小窗。
  await click(rowTrigger('防穿帮与防复读约束'));
  await until(() => ev("document.querySelector('.ui-modal-panel[aria-modal=true]')?.innerText.includes('1. 空间与物理连续性')"));
  await click(element('.ui-modal-panel [aria-label="关闭弹窗"]'));
  await until(() => ev("!document.querySelector('.ui-modal-panel[aria-modal=true]')"));

  await click(button('新建模板', sheet));
  await until(() => ev(`!!(${field('模板名称')})`));
  await click(saveButtonSelector());
  await until(() => ev(`${element(sheet)}?.innerText.includes('请填写预设模板名称。')`));
  assert.equal(await ev(`${field('模板名称')}?.getAttribute('aria-invalid')`), 'true');

  await fill('模板名称', '地下城测试预设');
  await fill('条目标题', '人物等级');
  await fill('条目类型', 'custom_scene');
  await fill('字段键名', 'rpg_level');
  await fill('条目指令 / 提示正文', '记录当前角色等级与属性变化。');
  await click(button('创建模板', sheet));
  await until(() => ev(`!!${button('删除模板', sheet)}`));

  // 点击自定义预设条目也可弹出小窗查看键名与正文。
  await click(rowTrigger('人物等级'));
  await until(() => ev("document.querySelector('.ui-modal-panel[aria-modal=true]')?.innerText.includes('rpg_level') && document.querySelector('.ui-modal-panel[aria-modal=true]')?.innerText.includes('记录当前角色等级与属性变化。')"));
  await click(element('.ui-modal-panel [aria-label="关闭弹窗"]'));
  await until(() => ev("!document.querySelector('.ui-modal-panel[aria-modal=true]')"));

  await click(switchFor('故事模式'));
  await until(() => ev(`!!(${switchFor('输入为空时可推进故事')})`));
  await click(switchFor('输入为空时可推进故事'));
  await click(switchFor('防穿帮与防复读约束'));
  await save();
  await closed();

  const savedA = await request(`/v1/roles/${roleId}/dialogue-preset`);
  assert.equal(savedA.presetName, '地下城测试预设');
  assert.equal(savedA.dialogueMode, 'story');
  assert.equal(savedA.storyAutoContinue, true);
  assert.equal(savedA.guardrailsEnabled, false);
  const savedB = await request(`/v1/roles/${otherRoleId}/dialogue-preset`);
  assert.equal(savedB.presetId, 'system');
  assert.equal(savedB.dialogueMode, 'chat');

  // 删除全局模板后，验证全局列表移除而另一角色依然隔离。
  await openPreset();
  await click(button('删除模板', sheet));
  await click(button('删除模板', '.ui-modal-panel'));
  await until(() => ev(`(${field('当前角色使用预设')})?.value === 'system'`));
  assert.equal((await request('/v1/dialogue-presets')).items.some(item => item.name === '地下城测试预设'), false);
  await save();
  await closed();
  assert.equal((await request(`/v1/roles/${roleId}/dialogue-preset`)).presetId, 'system');

  function saveButtonSelector() {
    return element(`${sheet} .config-save-btn`);
  }
}
async function verifyModelProviders(roleId) {
  let reads = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url !== '/v1/models' || req.headers['api-key'] !== 'offline-test') {
      res.writeHead(403).end();
      return;
    }
    reads++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mimo-offline-chat' }, { id: 'mimo-offline-tts' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    await click(element('.ui-menu-trigger'));
    await click(button('设置', '.ui-menu-panel:not([inert])'));
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
    await tab('模型');
    await until(() => ev("!!document.querySelector('.config-index-new')"));
    assert.equal(await ev("[...document.querySelectorAll('.config-workspace button')].filter(b => b.getClientRects().length && b.textContent.includes('添加模型服务')).length"), 1, '目录只有一个添加入口');
    await openSheet(element('.config-index-new'));
    const select = element(`${sheet} select`);
    const address = element(`${sheet} .config-connection input`);
    const name = element(`${sheet} .config-service-field-one input`);
    const model = element(`${sheet} .nd-model-picker input`);
    const option = expected => button(expected, `${sheet} [role=option]`);
    const openCandidates = expected => until(() => ev(`(() => {
      const field=${model}, item=${option(expected)};
      if (item) return true;
      if (field && !field.disabled && !field.closest('[inert]') && field.getClientRects().length) {
        field.focus(); field.click();
      }
      return false;
    })()`));
    for (const provider of ['opencode-go','deepseek','openrouter','xai','zai','mimo']) {
      await ev(setValue(select, provider));
      await until(() => ev(`${select}.value===${JSON.stringify(provider)} && ${address}.value.startsWith('https://')`));
      assert.ok(await ev(`!!${button('读取列表', sheet)}`), provider);
    }
    await ev(setValue(select, 'google-gemini'));
    await until(() => ev(`${model}.placeholder.includes('预置')`));
    assert.equal(await ev(`!!${button('读取列表', sheet)}`), false);
    await openCandidates('gemini-3.8-flash');
    await ev(setValue(select, 'google-ai-studio'));
    await until(() => ev(`${address}.value.includes('generativelanguage.googleapis.com') && !!${button('读取列表', sheet)}`));
    await ev(setValue(select, 'mimo'));
    await ev(setValue(name, 'MiMo 联调'));
    await ev(setValue(address, `http://127.0.0.1:${upstream.address().port}/v1`));
    await ev(setValue(element(`${sheet} input[aria-label="模型密钥"]`), 'offline-test'));
    assert.equal(reads, 0);
    assert.equal(await ev("document.visibilityState === 'visible' && !document.hidden"), true, '读取模型列表前测试页应处于前台可见状态');
    await click(button('读取列表', sheet));
    await until(() => reads === 1);
    await openCandidates('mimo-offline-chat');
    await ev(`${option('mimo-offline-chat')}.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}))`);
    await click(element(`${sheet} .config-save-btn`));
    const saved = await until(async () => (await request('/v1/resources')).items.find(item => item.name === 'MiMo 联调'));
    assert.deepEqual([saved.config.provider, saved.config.protocol, saved.config.modelName], ['mimo','openai-chat','mimo-offline-chat']);
    await until(() => ev(`!${element(sheet)}`));
    await openSheet(element('.config-prose:not([hidden]) [data-service-group="连接"] .config-sum-edit'));
    await until(() => ev(`${select}?.value==='mimo'`));
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await until(() => ev(`!${element(sheet)}`));
    await click(element('.ui-menu-trigger'));
    await click(button('角色配置', '.ui-menu-panel:not([inert])'));
    await pickRole(roleId);
    await tab('模型');
    for (const kind of ['chat', 'memory']) {
      await openSheet(element(`${editor} [data-edit="model:${kind}"] .config-sum-edit`));
      await until(() => ev(`[...${select}.options].some(option=>option.value===${JSON.stringify(saved.resourceId)})`));
      await ev(setValue(select, saved.resourceId));
      const previousReads = reads;
      await click(button('读取列表', sheet));
      await until(() => reads === previousReads + 1);
      await openCandidates('mimo-offline-chat');
      await ev(`${option('mimo-offline-chat')}.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}))`);
      await click(element(`${sheet} .config-save-btn`));
      await until(async () => (await request(`/v1/roles/${roleId}/bindings`)).items
        .some(item => item.capability === `${kind}_model` && item.resourceId === saved.resourceId && item.modelName === 'mimo-offline-chat'));
      await until(() => ev(`!${element(sheet)}`));
    }
  } finally {
    await new Promise(resolve => upstream.close(resolve));
  }
}
async function run() {
  backend = spawn(node, ['--import', 'tsx', 'src/main.ts', '--app-root', path.join(temp, 'app'), '--port', '0', '--preset-assets-dir', emptyPresets], { cwd: backendDir, env: { ...process.env, NOWADAYS_HOST_TOKEN: hostToken }, windowsHide: true });
  backend.stdout.on('data', data => backendLog += data); backend.stderr.on('data', data => backendLog += data);
  const port = await until(() => { const match = /"event":"listening","host":"[^"]+","port":(\d+)/.exec(backendLog); return match?.[1]; });
  base = `http://127.0.0.1:${port}`;
  const a = await request('/v1/roles', json({ displayName: '联调甲', definition: { text: '联调角色甲' } }));
  const b = await request('/v1/roles', json({ displayName: '联调乙', definition: { text: '联调角色乙' } }));
  const c = await request('/v1/roles', json({ displayName: '联调丙', definition: { text: '联调角色丙' } }));
  await request(`/v1/roles/${a.roleId}/activity/stop`, { method: 'POST' });
  await request(`/v1/roles/${b.roleId}/activity/stop`, { method: 'POST' });
  await request(`/v1/roles/${c.roleId}/activity/stop`, { method: 'POST' });
  await until(async () => (await request('/v1/activities')).items.every(item => item.state === 'stopped'));
  const bytes = fs.readFileSync(imagePath);
  for (const name of ['春装', '秋装']) {
    const form = new FormData(); form.append('name', name); form.append('home', new Blob([bytes], { type: 'image/png' }), 'home.png');
    if (name === '春装') form.append('sprites', new Blob([bytes], { type: 'image/png' }), '微笑.png');
    await request(`/v1/roles/${a.roleId}/appearance/outfits`, { method: 'POST', body: form });
  }
  const env = { ...process.env, NOWADAYS_BACKEND_URL: base, NOWADAYS_APP_ROOT: path.join(temp, 'desktop'), NOWADAYS_HOST_TOKEN: hostToken, NOWADAYS_SKIP_ROLE_PICKER: '1' }; delete env.ELECTRON_RUN_AS_NODE;
  electron = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, desktopDir], { env, windowsHide: true });
  electron.stdout.on('data', data => electronLog += data); electron.stderr.on('data', data => electronLog += data);
  const debugPort = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(electronLog)?.[1]);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => { const message = JSON.parse(data); if (message.id) { const job = waiting.get(message.id); waiting.delete(message.id); message.error ? job?.reject(message.error) : job?.resolve(message.result); } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text); };
  await cmd('Runtime.enable');
  // 并发 Electron 窗口可能互相遮挡致 document.hidden；模拟页面保持前台可见，读取列表的点击与焦点才不会被隐藏页吞掉。
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until(() => ev("!!document.querySelector('.ui-menu-trigger')")); await ev("document.querySelector('.ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))")); await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  // 启动即存在内置助手夏澄，默认编辑对象可能不是联调甲；显式切到联调甲再继续。
  await until(() => ev(`!!${element(`${editor} textarea[aria-label="角色设定"]`)}?.value`));
  await pickRole(a.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.selectedOptions[0]?.textContent.includes('联调甲')"));
  await verifyWorldbooks(a.roleId, b.roleId);
  await verifyDialoguePresets(a.roleId, b.roleId);
  await tab('外观');
  const outfitCard = (name) => element(`${editor} .config-outfit-card[aria-label="编辑服饰：${name}"]`);
  await openSheet(outfitCard('春装'), '编辑服饰');
  const nameInput = element(`${sheet} input[data-sheet-focus]`);
  await until(() => ev(`${nameInput}?.value==='春装'`));
  await ev(setValue(nameInput, '春日'));
  // 在真实写入期间暂停 Chromium 动画时间线，关闭纸笺不能依赖窗口恢复绘制。
  await cmd('Animation.enable');
  await cmd('Animation.setPlaybackRate', { playbackRate: 0 });
  await click(element(`${sheet} .config-save-btn`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.some(item => item.name === '春日'));
  await until(() => ev(`!${element(sheet)}`));
  await cmd('Animation.setPlaybackRate', { playbackRate: 1 });
  await cmd('Animation.disable');
  await openSheet(outfitCard('春日'), '编辑服饰');
  await until(() => ev(`!!${button('替换主页立绘', sheet)} && !${button('替换主页立绘', sheet)}.disabled`));
  await until(() => ev("document.querySelector('.config-sheet .config-outfit-hero-thumb[data-photo-state=developed] img')?.naturalWidth > 0"));
  const previousImage = await ev("document.querySelector('.config-sheet .config-outfit-hero-thumb img')?.getAttribute('src')");
  const doc = await cmd('DOM.getDocument'); const input = await cmd('DOM.querySelector', { nodeId: doc.root.nodeId, selector: `${sheet} input[type=file]:nth-of-type(2)` });
  assert.ok(input.nodeId, '替换立绘所用的本机文件控件');
  await cmd('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [invalidImagePath] });
  await until(() => ev("document.querySelector('.config-outfit-upload [role=alert]')?.textContent.includes('图片格式不受支持')"));
  assert.ok(await ev(`!!${button('重试', `${sheet} .config-outfit-upload`)}`), '上传失败在相纸框内提供重试');
  assert.equal(await ev("document.querySelector('.config-sheet .config-outfit-hero-thumb img')?.getAttribute('src')"), previousImage);
  await cmd('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [imagePath] });
  await until(() => ev("document.querySelector('.config-result-notice')?.innerText.includes('主页立绘已更新')"));
  await until(() => ev(`(() => { const preview = document.querySelector('.config-sheet .config-outfit-hero-thumb[data-photo-state=developed] img');
    return preview?.naturalWidth > 0 && preview.getAttribute('src') !== ${JSON.stringify(previousImage)}; })()`));
  await click(button('删除', `${sheet} .config-sprite-list`));
  await click(button('删除', `${sheet} .config-sheet-actions`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.find(item => item.name === '春日')?.sprites.length === 0);
  await click(button('删除服饰…', sheet));
  await click(button('删除', `${sheet} .config-sheet-actions`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.length === 1);
  await until(() => ev(`!${element(sheet)}`));
  await tab('设定');
  const rolesBeforeDelete = (await request('/v1/roles')).items.length;
  await openSheet(button('删除角色', editor), '删除角色');
  await click(element(`${sheet} input[name=role-delete]:checked`));
  await click(button('删除', sheet));
  await until(async () => (await request('/v1/roles')).items.length === rolesBeforeDelete - 1);
  // 删除甲后编辑对象可能回退到内置助手夏澄；显式切到联调乙，继续验证「清理数据」删除路径。
  await until(() => ev(`!${element(sheet)}`));
  await pickRole(b.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.selectedOptions[0]?.textContent.includes('联调乙')"));
  assert.ok(fs.existsSync(path.join(temp, 'app', 'data', 'roles', a.roleId)), '保留历史路径应保留角色目录');
  await openSheet(button('删除角色', editor), '删除角色');
  await click(`document.querySelectorAll('${sheet} input[name=role-delete]')[1]`);
  await click(button('删除', sheet));
  await until(async () => (await request('/v1/roles')).items.length === rolesBeforeDelete - 2);
  await until(() => ev(`!${element(sheet)}`));
  await pickRole(c.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.selectedOptions[0]?.textContent.includes('联调丙')"));
  assert.equal(fs.existsSync(path.join(temp, 'app', 'data', 'roles', b.roleId)), false, '清理路径应删除角色目录');
  await verifyModelProviders(c.roleId);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ realBackend: true, worldbooks: true, worldbookConflict: true, roleIsolation: true, modelProviders: true, rename: true, replaceHome: true, deleteSprite: true, deleteOutfit: true, deleteRoleKeepHistory: true, deleteRoleAndData: true, companionFallback: true, errors }, null, 2));
}
run().catch(async error => {
  console.error(error, backendLog.slice(-1500), electronLog.slice(-1000));
  if (ws?.readyState === 1) {
    console.error(await ev(`({ page:document.querySelector('.studio-shell')?.dataset.page,
      role:document.querySelector('.config-role-switch')?.value,
      roles:[...document.querySelectorAll('.config-role-switch option')].map(option=>[option.value,option.textContent]),
      sheet:document.querySelector('.config-sheet h3')?.textContent,
      text:document.body.innerText.slice(-1600) })`).catch(() => null));
  }
  process.exitCode = 1;
}).finally(async () => {
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); ws.close(); } } catch {}
  await delay(300); if (electron && electron.exitCode === null) electron.kill(); if (backend && backend.exitCode === null) backend.kill();
  await delay(500); try { if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('nowadays-ui-real-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
