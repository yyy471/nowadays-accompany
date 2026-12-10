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
const worldbookImportPath = path.join(temp, 'island-lore.json');
const worldbookDraftPath = path.join(temp, 'harbor-lore.json');
fs.writeFileSync(worldbookImportPath, JSON.stringify({
  name: '导入海岛录',
  entries: {
    '0': { key: ['潮汐', '礁石'], comment: '潮汐时刻', content: '每逢初一十五涨大潮。', constant: false, disable: false },
    '1': { key: ['禁区'], comment: '灯塔禁区', content: '常驻条件规则。', constant: true, disable: false },
    '2': { key: [], comment: '无词常驻', content: '没有关键词。', constant: true, disable: false },
    '3': { key: ['超长'], comment: '超长设定', content: '长'.repeat(1805), disable: false },
  },
}));
fs.writeFileSync(worldbookDraftPath, JSON.stringify({
  name: '港口手册',
  entries: [{ keys: ['码头'], name: '夜间渡船', content: '最后一班渡船在午夜出发。' }],
}));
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
  const modal = '.ui-modal-panel.config-worldbook-modal';
  const sheetField = label => `[...document.querySelectorAll('.config-sheet .field-label')].find(node=>node.textContent===${JSON.stringify(label)})?.control`;
  const modalField = label => `[...document.querySelectorAll('${modal} .field-label')].find(node=>node.textContent===${JSON.stringify(label)})?.control`;
  const fillSheet = async (label, value) => {
    const control = sheetField(label);
    await until(() => ev(`!!(${control})`));
    await ev(setValue(control, value));
  };
  const fillModal = async (label, value) => {
    const control = modalField(label);
    await until(() => ev(`!!(${control})`));
    await ev(setValue(control, value));
  };
  const bookSwitch = label => `[...document.querySelectorAll('${sheet} .config-worldbook-book-row [role=switch]')].find(el=>(el.getAttribute('aria-label')||'').includes(${JSON.stringify(label)}))`;
  const entryTrigger = label => `[...document.querySelectorAll('${sheet} .config-worldbook-entry-row button.config-preset-row-trigger')].find(el=>el.querySelector('strong')?.textContent.trim()===${JSON.stringify(label)})`;
  const save = () => click(element(`${sheet} .config-save-btn`));
  const closed = () => until(() => ev(`!${element(sheet)}`));

  await tab('扩展');
  await openBooks();
  await click(button('新建世界书', sheet));
  await fillSheet('书名', '海岸记录');

  // 点击「新增条目」弹出三段式编辑器；校验通过才写入当前草稿。
  await click(button('新增条目', sheet));
  await until(() => ev(`!!document.querySelector('${modal}')`));
  await fillModal('条目标题', '海港');
  await fillModal('关键词', '海港\n灯塔');
  await fillModal('设定正文', '潮汐表贴在门边');
  await click(element(`${modal} [aria-label="设为地点条目"]`));
  await fillModal('地点别名', '旧港');
  await fillModal('通用背景类别', 'outdoor');
  const backgroundFile = path.resolve(__dirname, '../../renderer/src/assets/scene-backgrounds/outdoor.webp');
  const placeDoc = await cmd('DOM.getDocument');
  const imageInput = await cmd('DOM.querySelector', { nodeId: placeDoc.root.nodeId, selector: `${modal} input[type=file]` });
  await cmd('DOM.setFileInputFiles', { nodeId: imageInput.nodeId, files: [backgroundFile] });
  await until(() => ev(`document.querySelector('${modal} img[alt="地点背景图预览"]')?.naturalWidth > 0`));
  await click(button('确定', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));

  // 第二条空标题点击「确定」：在弹窗内就地标错并聚焦，不得污染草稿或后端。
  const booksBeforeInvalidSubmit = (await request(route)).books;
  await click(button('新增条目', sheet));
  await until(() => ev(`!!document.querySelector('${modal}')`));
  await click(button('确定', modal));
  await until(() => ev(`document.querySelector('${modal}')?.innerText.includes('请填写条目标题。')`), 'worldbook-inline-error');
  await until(() => ev(`document.activeElement === ${modalField('条目标题')}`), 'worldbook-invalid-focus');
  assert.equal(await ev(`${modalField('条目标题')}?.getAttribute('aria-invalid')`), 'true', '条目标题应就地标错');
  assert.deepEqual((await request(route)).books, booksBeforeInvalidSubmit, '校验失败不得写入世界书');
  await fillModal('条目标题', '暗号');
  await fillModal('关键词', '灯塔');
  await fillModal('设定正文', '作者笔记');
  await fillModal('角色知情范围', 'author_only');
  await click(element(`${modal} [role="switch"]`));
  await click(button('确定', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));

  // 列表使用纯滑块，不重复展示「已开启/已关闭」。
  const sheetText = await ev(`${element(sheet)}.innerText`);
  assert.equal(sheetText.includes('已开启') || sheetText.includes('已关闭'), false, '世界书列表开关不应重复显示已开启/已关闭');
  assert.ok(sheetText.includes('仅作者可见'), '仅作者可见条目应保留区分标记');

  await save();
  await closed();
  const first = await request(route);
  assert.equal(first.books[0].name, '海岸记录');
  const [known, secret] = first.books[0].entries;
  assert.deepEqual(known.keywords, ['海港', '灯塔']);
  assert.deepEqual(known.place.aliases, ['旧港']);
  assert.equal(known.place.category, 'outdoor');
  assert.equal(known.place.image.mediaType, 'image/webp');
  assert.ok(Buffer.from(known.place.image.data, 'base64').equals(fs.readFileSync(backgroundFile)), '桌面保存的地点图可逐字节恢复');
  assert.deepEqual([known.visibility, secret.visibility, secret.enabled], ['known', 'author_only', false]);
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, []);

  // 筛选搜索、三段式弹窗几何、整本开关与从弹窗内移除条目。
  await openBooks();
  await click(bookSwitch('海岸记录'));
  await ev(setValue(element(`${sheet} .config-worldbook-toolbar input[type=search]`), '暗号'));
  await until(() => ev(`document.querySelectorAll('${sheet} .config-worldbook-entry-row').length === 1`));
  await click(entryTrigger('暗号'));
  await until(() => ev(`!!document.querySelector('${modal}')`));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await delay(120);
  const compactModalBox = await ev(`(() => {
    const panel = document.querySelector('${modal}');
    const header = panel.querySelector('.ui-modal-header').getBoundingClientRect();
    const content = getComputedStyle(panel.querySelector('.ui-modal-content'));
    const footer = panel.querySelector('.ui-dialog-actions').getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    return { padLeft: parseFloat(content.paddingLeft), padRight: parseFloat(content.paddingRight), headerBottom: header.bottom, footerBottom: footer.bottom, panelBottom: p.bottom };
  })()`);
  assert.ok(compactModalBox.padLeft >= 20 && compactModalBox.padRight >= 20, JSON.stringify(compactModalBox));
  assert.ok(compactModalBox.headerBottom < compactModalBox.footerBottom && compactModalBox.footerBottom <= compactModalBox.panelBottom + 1, JSON.stringify(compactModalBox));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await click(button('移除条目', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));
  await save();
  await closed();
  const second = await request(route);
  assert.equal(second.books[0].enabled, false);
  assert.deepEqual(second.books[0].entries, [known]);

  // 版本冲突保留未保存草稿，再读取最新版本；然后移除此书。
  await openBooks();
  await fillSheet('书名', '未保存的书名');
  await request(route, { ...json({ expectedRevision: second.revision, books: [{ ...second.books[0], name: '另一窗口的书名' }] }), method: 'PUT' });
  await save();
  await until(() => ev(`!!${button('读取最新版本', sheet)}`));
  assert.equal(await ev(`(${sheetField('书名')}).value`), '未保存的书名');
  await click(button('读取最新版本', sheet));
  await click(element('.config-sheet-confirm .danger'));
  await closed();
  await openBooks();
  await until(() => ev(`(${sheetField('书名')})?.value==='另一窗口的书名'`));
  await click(button('移除这本书', sheet));
  await save();
  await closed();
  assert.deepEqual((await request(route)).books, []);

  // 同一个导入入口读取独立文件；预览展示解析明细，确认后直接写入当前角色。
  await openBooks();
  assert.equal(await ev(`!!${button('载入 JSON 到草稿', sheet)}`), false);
  assert.equal(await ev(`!!${element(`${sheet} input[type=file]`)}`), false);
  const importDialog = '.ui-modal-panel[aria-modal="true"]:not([inert])';
  const previewItems = `${importDialog} [aria-label="待导入内容"]`;
  const importPreview = async (file, bookName) => {
    await click(button('导入世界书', sheet));
    const source = element(`${importDialog} input:not([type=checkbox])`);
    await until(() => ev(`!!${source}`));
    await ev(setValue(source, file));
    await click(button('读取来源', importDialog));
    await click(button('预览导入', importDialog));
    await until(() => ev(`${element(previewItems)}?.innerText.includes(${JSON.stringify(bookName)})`));
  };
  const importClosed = () => until(() => ev(`!${element(importDialog)}`));
  const discardWorldbookDraft = async () => {
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await click(element('.config-sheet-confirm .danger'));
    await closed();
  };
  const beforeImport = await request(route);
  await importPreview(worldbookImportPath, '导入海岛录');
  await click(element(`${previewItems} summary`));
  const importText = await ev(`${element(previewItems)}.innerText`);
  assert.match(importText, /停用「灯塔禁区」.*常驻/);
  assert.match(importText, /跳过「无词常驻」/);
  assert.match(importText, /跳过「超长设定」.*超过 1800 字上限/);
  assert.deepEqual(await request(route), beforeImport, '预览不得写入角色世界书');
  assert.ok(await ev(`!!${button('确认导入', importDialog)}`));
  await click(button('加入草稿', importDialog));
  await importClosed();
  await until(() => ev(`!!${bookSwitch('导入海岛录')}`));
  assert.deepEqual(await request(route), beforeImport, '干净页面选择加入草稿也不得写入');
  await discardWorldbookDraft();
  assert.deepEqual(await request(route), beforeImport);
  await openBooks();
  assert.equal(await ev(`!!${bookSwitch('导入海岛录')}`), false);

  await importPreview(worldbookImportPath, '导入海岛录');
  await click(button('确认导入', importDialog));
  await importClosed();
  const importedSaved = await until(async () => {
    const current = await request(route);
    return current.books.length === 1 && current;
  });
  assert.equal(importedSaved.books.length, 1);
  assert.equal(importedSaved.books[0].name, '导入海岛录');
  assert.deepEqual(
    importedSaved.books[0].entries.map(item => ({ title: item.title, visibility: item.visibility, enabled: item.enabled })),
    [
      { title: '潮汐时刻', visibility: 'known', enabled: true },
      { title: '灯塔禁区', visibility: 'known', enabled: false },
    ],
  );
  await until(() => ev(`(${entryTrigger('灯塔禁区')})?.innerText.includes('规则默认停用')`));
  await click(entryTrigger('灯塔禁区'));
  await until(() => ev(`/原条目含 常驻.*已默认停用/.test(${element(modal)}?.innerText)`));
  await click(button('取消', modal));
  await until(() => ev(`!${element(modal)}`));
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, [], '导入世界书必须按角色严格隔离');

  const exportRoute = `/v1/roles/${roleId}/transfer/export`;
  const { preview } = await request(exportRoute, json({ action: 'preview', modules: ['worldbooks'] }));
  const { result } = await request(exportRoute, json({ action: 'confirm', previewId: preview.previewId, destination: temp }));
  const manifest = JSON.parse(fs.readFileSync(path.join(result.directory, 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.modules), ['worldbooks']);
  const fileName = manifest.modules.worldbooks[0] + '.json';
  const data = JSON.parse(fs.readFileSync(path.join(result.directory, 'worldbooks', fileName), 'utf8'));
  const parsed = await request('/v1/worldbooks/parse', json({ fileName, data }));
  assert.equal(parsed.book.name, '导入海岛录');
  assert.deepEqual(parsed.book.entries.map(item => item.title), ['潮汐时刻', '灯塔禁区']);

  // 同名书必须在预览明确处理；替换应保留原书标识且不追加副本。
  const revisedSource = JSON.parse(fs.readFileSync(worldbookImportPath, 'utf8'));
  revisedSource.entries['0'].content = '更新后的潮汐记录。';
  fs.writeFileSync(worldbookImportPath, JSON.stringify(revisedSource));
  await importPreview(worldbookImportPath, '导入海岛录');
  const conflictChoice = element(`${importDialog} select`);
  await until(() => ev(`!!${conflictChoice}`));
  assert.equal(await ev(`!!${button('确认导入', importDialog)}`), false);
  await ev(setValue(conflictChoice, 'replace'));
  await click(button('更新预览', importDialog));
  await until(() => ev(`${element(previewItems)}?.innerText.includes('替换同名世界书')`));
  await click(button('确认导入', importDialog));
  await importClosed();
  const replaced = await until(async () => {
    const current = await request(route);
    return current.revision !== importedSaved.revision && current;
  });
  assert.deepEqual(replaced.books.map(book => book.id), [importedSaved.books[0].id]);
  assert.equal(replaced.books[0].entries[0].content, '更新后的潮汐记录。');

  // 有未保存编辑时取消预览保留编辑，加入草稿不写入，放弃纸笺后两项改动一起撤回。
  await fillSheet('书名', '未保存的海岛录');
  await importPreview(worldbookDraftPath, '港口手册');
  assert.equal(await ev(`!!${button('确认导入', importDialog)}`), false);
  await click(button('取消', importDialog));
  await importClosed();
  assert.equal(await ev(`(${sheetField('书名')}).value`), '未保存的海岛录');
  assert.deepEqual(await request(route), replaced);

  const addToDraft = async () => {
    await importPreview(worldbookDraftPath, '港口手册');
    assert.equal(await ev(`!!${button('确认导入', importDialog)}`), false);
    await click(button('加入草稿', importDialog));
    await importClosed();
    await until(() => ev(`!!${bookSwitch('港口手册')}`));
    assert.ok(await ev(`!!${bookSwitch('未保存的海岛录')}`), '加入草稿应保留先前编辑');
    assert.deepEqual(await request(route), replaced, '底栏保存前导入只存在于草稿');
  };
  await addToDraft();
  await discardWorldbookDraft();
  assert.deepEqual(await request(route), replaced);

  await openBooks();
  assert.equal(await ev(`!!${bookSwitch('港口手册')}`), false);
  await fillSheet('书名', '未保存的海岛录');
  await addToDraft();
  await save();
  await closed();
  const savedDraft = await request(route);
  assert.deepEqual(savedDraft.books.map(book => book.name).sort(), ['未保存的海岛录', '港口手册']);
  assert.equal(savedDraft.books.find(book => book.name === '港口手册').entries[0].title, '夜间渡船');
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, []);

  // 清理导入测试书以便后续测试不受影响。
  await request(route, { ...json({ expectedRevision: savedDraft.revision, books: [] }), method: 'PUT' });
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

  // 点击系统能力行可弹出查看实际内容的小窗（含对齐留白、头部/底部边界与无重复序号）。
  await click(rowTrigger('防穿帮与防复读约束'));
  await until(() => ev("document.querySelector('.ui-modal-panel.config-preset-detail-modal')?.innerText.includes('1. 空间与物理连续性')"));
  const readModalBox = () => ev(`(() => {
    const panel = document.querySelector('.ui-modal-panel.config-preset-detail-modal');
    const header = panel.querySelector('.ui-modal-header').getBoundingClientRect();
    const content = panel.querySelector('.ui-modal-content');
    const contentStyle = getComputedStyle(content);
    const footer = panel.querySelector('.ui-dialog-actions').getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    return {
      text: panel.innerText,
      padLeft: parseFloat(contentStyle.paddingLeft),
      padRight: parseFloat(contentStyle.paddingRight),
      headerBottom: header.bottom,
      footerBottom: footer.bottom,
      panelBottom: p.bottom,
    };
  })()`);
  const modalBox = await readModalBox();
  assert.ok(modalBox.padLeft >= 20 && modalBox.padRight >= 20, JSON.stringify(modalBox));
  assert.ok(modalBox.headerBottom < modalBox.footerBottom && modalBox.footerBottom <= modalBox.panelBottom + 1, JSON.stringify(modalBox));
  assert.equal(modalBox.text.includes('1. 1.'), false, modalBox.text);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await delay(120);
  const compactModalBox = await readModalBox();
  assert.ok(compactModalBox.headerBottom < compactModalBox.footerBottom && compactModalBox.footerBottom <= compactModalBox.panelBottom + 1, JSON.stringify(compactModalBox));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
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

  // DL-240：从三个官方推荐出发，验证应用、复制、自定义和再次打开同一角色的实际写入。
  const rolePresetRoute = `/v1/roles/${roleId}/dialogue-preset`;
  const picker = field('当前角色使用预设');
  const recommendationNames = ['日常陪伴', '沉浸故事', '冒险与跑团'];
  const selectRecommendation = async (name) => {
    const id = await ev(`[...(${picker}).options].find(option => option.textContent.trim() === ${JSON.stringify(`${name}（推荐）`)})?.value`);
    assert.ok(id, `缺少推荐「${name}」`);
    await ev(setValue(picker, id));
    await until(() => ev(`(${picker})?.value === ${JSON.stringify(id)} && !(${picker})?.disabled`));
    return id;
  };
  const applyDefaults = () => click(button('应用模板默认值', sheet));
  const checked = label => ev(`(${switchFor(label)})?.getAttribute('aria-checked')`);
  await openPreset();
  await until(() => ev(`(${picker})?.options.length >= 4`));
  assert.deepEqual(
    (await ev(`[...(${picker}).options].map(option => option.textContent.trim()).filter(label => label.endsWith('（推荐）'))`)).sort(),
    recommendationNames.map(name => `${name}（推荐）`).sort(),
  );
  await selectRecommendation('沉浸故事');
  await applyDefaults();
  assert.equal(await checked('故事模式'), 'true');
  assert.equal(await checked('输入为空时可推进故事'), 'true');
  await selectRecommendation('日常陪伴');
  await applyDefaults();
  assert.equal(await checked('故事模式'), 'false');
  const recommendedId = await selectRecommendation('冒险与跑团');
  await applyDefaults();
  assert.equal(await checked('故事模式'), 'true');
  assert.equal(await checked('输入为空时可推进故事'), 'false');
  assert.equal(await checked('防穿帮与防复读约束'), 'true');
  assert.equal(await ev(`!!${button('编辑模板', sheet)} || !!${button('删除模板', sheet)}`), false);
  await save();
  await closed();
  assert.equal((await request(rolePresetRoute)).presetId, recommendedId);

  await openPreset();
  await until(() => ev(`(${picker})?.value === ${JSON.stringify(recommendedId)}`));
  await click(button('复制模板', sheet));
  await until(() => ev(`!!${button('编辑模板', sheet)} && (${picker})?.value !== ${JSON.stringify(recommendedId)}`));
  const copyId = await ev(`(${picker}).value`);
  await click(button('编辑模板', sheet));
  await fill('模板名称', '跑团手机分支与采样');
  await fill('温度', '0.4');
  const recencyField = (label) => `(() => {
    const item = [...document.querySelectorAll('${sheet} fieldset')]
      .find(node => node.querySelector('legend')?.textContent.includes('临场提醒'));
    return [...item?.querySelectorAll('.field-label') ?? []]
      .find(node => node.textContent === ${JSON.stringify(label)})?.control;
  })()`;
  await until(() => ev(`!!(${recencyField('适用渠道')})`));
  await ev(setValue(recencyField('适用渠道'), 'phone'));
  await ev(setValue(recencyField('条目指令 / 提示正文'), '等对方回信后，再报下一条线索。'));
  await click(button('保存模板', sheet));
  await until(() => ev(`!!${button('编辑模板', sheet)}`));
  const editedTemplate = await request(`/v1/dialogue-presets/${copyId}`);
  assert.deepEqual(editedTemplate.defaultSampling, { temperature: 0.4 });
  assert.ok(editedTemplate.items.some(item =>
    item.kind === 'recency' && item.channelScope === 'phone' && item.text === '等对方回信后，再报下一条线索。'));
  assert.ok((await request(`/v1/dialogue-presets/${recommendedId}`)).items.some(item => item.kind === 'recency' && item.channelScope === 'scene'));

  await applyDefaults();
  await until(() => ev(`Number((${field('温度')})?.value) === 0.4`));
  const ruleLabels = [
    '空间与物理连续性', '反全知与信息差', '鲜活表达与口吻保持', '情绪内驱与推进感', '着装与阶段边界连续性',
  ];
  for (const label of ruleLabels) {
    assert.equal(await checked(label), 'true', label);
    await click(switchFor(label));
    assert.equal(await checked(label), 'false', label);
  }
  await click(switchFor(ruleLabels[1]));
  await click(switchFor(ruleLabels[3]));
  await fill('回复节奏', 'rich');
  await fill('温度', '0.7');
  await fill('Top P', '0.85');
  await fill('频率惩罚', '0.2');
  await fill('存在惩罚', '-0.1');
  await fill('推理深度', 'high');
  await save();
  await closed();
  const customSaved = await request(rolePresetRoute);
  assert.equal(customSaved.presetId, copyId);
  assert.equal(customSaved.replyPacing, 'rich');
  assert.equal(customSaved.guardrailsEnabled, true);
  assert.deepEqual(customSaved.guardrailRules, {
    spatialContinuity: false, antiOmniscience: true, antiRepetition: false, emotionalDrive: true, attireAndStageBoundary: false,
  });
  assert.deepEqual(customSaved.sampling, { temperature: 0.7, topP: 0.85, frequencyPenalty: 0.2, presencePenalty: -0.1, reasoningEffort: 'high' });
  assert.ok(customSaved.presetSnapshot.items.some(item => item.kind === 'recency' && item.channelScope === 'phone'));
  assert.equal((await request(`/v1/roles/${otherRoleId}/dialogue-preset`)).presetId, 'system');

  await openPreset();
  await until(() => ev(`(${picker})?.value === ${JSON.stringify(copyId)}`));
  assert.equal(await ev(`(${field('回复节奏')})?.value`), 'rich');
  assert.equal(await ev(`(${field('温度')})?.value`), '0.7');
  assert.equal(await ev(`(${field('推理深度')})?.value`), 'high');
  for (const [index, label] of ruleLabels.entries()) {
    assert.equal(await checked(label), String(index === 1 || index === 3), label);
  }
  await click(button('编辑模板', sheet));
  await until(() => ev(`(${recencyField('适用渠道')})?.value === 'phone'`));
  await click(button('返回角色配置', sheet));
  await click(element(`${sheet} button[aria-label="关闭"]`));
  await closed();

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
  if (process.argv.includes('--worldbooks-only')) {
    assert.deepEqual(errors, []);
    console.log('WORLDBOOK_FILE_ROUNDTRIP_VERIFIED');
    return;
  }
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
