'use strict';

// 仓库根目录运行：临时后端数据目录 + Electron；不访问模型或外部服务。
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { button, configControls, editor, element, setValue, sheet } = require('../helpers/config-page-controls.cjs');
const { repoRoot: root, backendDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');

if (process.versions.electron) {
  const choiceFile = process.env.NOWADAYS_TEST_WORLDBOOK_DIRECTORY;
  const { dialog } = require('electron');
  const originalPicker = dialog.showOpenDialog;
  dialog.showOpenDialog = (window, options) => options?.title === '选择导出位置'
    ? Promise.resolve({ canceled: false, filePaths: [path.dirname(choiceFile)] }) : originalPicker(window, options);
  require('../../electron/import-picker.cjs').select = async () => {
    const directory = fs.readFileSync(choiceFile, 'utf8');
    fs.unlinkSync(choiceFile);
    return [directory];
  };
  require('../../electron/main.cjs');
  return;
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nowadays-ui-real-'));
const hostToken = require('node:crypto').randomBytes(32).toString('hex');
const hostHeaders = { 'X-Nowadays-Host-Token': hostToken };
const emptyPresets = path.join(temp, 'presets');
fs.mkdirSync(emptyPresets, { recursive: true });
const node = process.execPath;
const imagePath = xiachengPortraitFixture;
const invalidImagePath = path.join(temp, 'bad.png');
fs.writeFileSync(invalidImagePath, 'invalid image');
const worldbookDirectoryChoice = path.join(temp, 'worldbook-directory-choice.txt');
const worldbookImportPath = path.join(temp, 'island-lore', 'island-lore.json');
const worldbookDraftPath = path.join(temp, 'harbor-lore', 'harbor-lore.json');
fs.mkdirSync(path.dirname(worldbookImportPath));
fs.mkdirSync(path.dirname(worldbookDraftPath));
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
const { createConfigSession } = require('../helpers/config-session.cjs');
const { cmd, ev, until, errors, connect, recordFailure } = createConfigSession();
let backend, electron, ws, backendLog = '', electronLog = '', base = '';
const { click, expandDisclosure, pickRole, tab, openSheet } = configControls(ev, until);
async function request(route, options = {}) { const response = await fetch(base + route, { ...options, headers: { ...hostHeaders, ...options.headers } }); const body = await response.json(); if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(body)}`); return body; }
const json = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// 直接检查 Electron 最终渲染色，覆盖通用按钮样式、主题和行样式的叠加。
async function verifyPresetRows(stage, theme, width) {
  const selector = '.config-preset-page .config-material-row-trigger';
  const move = (x, y) => cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' });
  const rows = () => ev(`(() => {
    const canvas = document.createElement('canvas').getContext('2d');
    const color = value => { canvas.fillStyle = value.trim(); return canvas.fillStyle; };
    return Array.from(document.querySelectorAll('${selector}')).filter(el => el.getClientRects().length).map(el => {
      const style = getComputedStyle(el);
      const mark = getComputedStyle(el, '::before');
      return {
        current: el.getAttribute('aria-current') === 'true',
        marked: mark.content !== 'none' && parseFloat(mark.width) > 0,
        clear: style.backgroundColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(el.parentElement).backgroundColor === 'rgba(0, 0, 0, 0)',
        hovered: el.matches(':hover') && color(style.backgroundColor) === color(style.getPropertyValue('--nd-semantic-color-row-hover')),
        focused: el.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
      };
    });
  })()`);
  await move(1, 1);
  await until(async () => (await rows()).every(row => row.clear), stage + ' 静止时不铺底色');
  const idle = await rows();
  assert.ok(idle.length >= 2);
  assert.equal(idle.filter(row => row.current).length, stage === 'templates' ? 1 : 0);
  assert.ok(idle.every(row => row.current === row.marked), '仅当前使用的模板有侧边标记');
  for (const index of [0, 1]) {
    const point = await ev(`(() => {
      const el = [...document.querySelectorAll('${selector}')].filter(el => el.getClientRects().length)[${index}];
      el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      return [rect.left + rect.width / 2, rect.top + rect.height / 2];
    })()`);
    await move(...point);
    await until(async () => (await rows()).every((row, i) => i === index ? row.hovered : row.clear), stage + ' 只有当前悬停行使用主题浅底色');
    if (index === 0 && width === 1280) {
      const frame = await cmd('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(testResultsDir, 'preset-' + stage + '-' + theme + '.png'), Buffer.from(frame.data, 'base64'));
    }
  }
  await move(1, 1);
  if (stage === 'templates') {
    await ev(`document.querySelector('${selector}').focus()`);
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await until(async () => (await rows()).some(row => row.focused && row.clear), '键盘焦点可见且不铺色');
  }
}

async function verifyMaterialLayout(presetStage) {
  for (const theme of ['nightwave', 'daylight']) {
    await click(element('.ui-theme-switcher [data-theme-choice="' + theme + '"]'));
    await until(() => ev('document.querySelector(".config-workspace")?.dataset.uiPreset===' + JSON.stringify(theme) + ' && !document.querySelector("html[data-theme-scene]")'));
    for (const [width, height] of [[1440, 840], [720, 540], [1280, 800]]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await until(() => ev('innerWidth === ' + width));
      const fits = await ev(`(() => {
        const book = document.querySelector('.config-book').getBoundingClientRect();
        const body = document.querySelector('.config-leaf-body');
        return body.scrollWidth <= body.clientWidth + 1 &&
          [...document.querySelectorAll('.config-tabs button strong')].every(text => {
            const bounds = text.getBoundingClientRect();
            const tab = text.closest('button').getBoundingClientRect();
            return bounds.left >= tab.left - 1 && bounds.right <= tab.right + 1 && tab.bottom <= book.bottom + 1;
          });
      })()`);
      assert.equal(fits, true, `角色材料版面应完整显示：${theme} ${width}×${height}`);
      if (presetStage && width !== 1440) await verifyPresetRows(presetStage, theme, width);
    }
  }
}

async function verifyWorldbooks(roleId, otherRoleId) {
  const route = `/v1/roles/${roleId}/worldbooks`;
  const page = '.config-worldbook-page';
  const openBooks = async () => {
    await tab('世界书');
    await until(() => ev(`!!${button('新建世界书', page)}`));
  };
  const modal = '.ui-modal-panel.config-worldbook-modal';
  const sheetField = label => `[...document.querySelectorAll('.config-worldbook-page .field-label')].find(node=>node.textContent===${JSON.stringify(label)})?.control`;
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
  const bookOption = label => `[...document.querySelectorAll('${page} select[aria-label="世界书"] option, ${page} .config-worldbook-book-tools select option')].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
  const bookSwitch = () => element(`${page} .config-worldbook-book-row [role=switch][aria-label="启用此书"]`);
  const entryTrigger = label => `[...document.querySelectorAll('${page} .config-worldbook-entry-row button.config-material-row-trigger')].find(el=>el.querySelector('strong')?.textContent.trim()===${JSON.stringify(label)})`;
  const save = () => click(element('#config-leaf-actions .config-save-btn'));
  const saved = () => until(() => ev(`!${element('#config-leaf-actions .config-save-btn')}`));
  const editEntry = async label => {
    await click(entryTrigger(label));
    await click(button('编辑条目', page));
  };

  await openBooks();
  assert.deepEqual(await ev("[...document.querySelectorAll('.config-tabs button strong')].map(node=>node.textContent)"),
    ['设定', '外观', '模型', '世界书', '预设', 'MCP', 'Skill', '额度', '配置检查']);
  await click(button('新建世界书', page));
  await fillSheet('书名', '海岸记录');

  // 点击「新增条目」弹出三段式编辑器；校验通过才写入当前草稿。
  await click(button('新增条目', page));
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
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await click(button('继续编辑', '.ui-modal-panel'));
  await until(() => ev(`${modalField('条目标题')}?.value==='海港' && document.querySelector('${modal} img[alt="地点背景图预览"]')?.naturalWidth>0`), 'Esc 后保留条目和图片');
  await click(button('添加条目', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));

  await click(button('新增条目', page));
  await fillModal('条目标题', '返航步道');
  await fillModal('关键词', '步道');
  await fillModal('设定正文', '步道入口在旧码头旁。');
  await click(element(`${modal} .ui-disclosure-trigger`));
  await until(() => ev(`!!document.querySelector('${modal} .visual-editor')`));
  const docWithVisual = await cmd('DOM.getDocument');
  const visualFile = await cmd('DOM.querySelector', { nodeId: docWithVisual.root.nodeId, selector: `${modal} .visual-editor input[type=file]` });
  await cmd('DOM.setFileInputFiles', { nodeId: visualFile.nodeId, files: [backgroundFile] });
  await until(() => ev(`document.querySelector('${modal} .visual-record img')?.naturalWidth > 0`));
  // 大图在本机生成参照副本，小图仍逐字节保存。保持初版为当前，第二版不会擅自获得绘影授权。
  const largeFile = path.join(path.dirname(imagePath), 'character-night.png');
  const largeBytes = fs.statSync(largeFile).size;
  assert.ok(largeBytes > 2 * 1024 * 1024 && largeBytes <= 8 * 1024 * 1024);
  await cmd('DOM.setFileInputFiles', { nodeId: visualFile.nodeId, files: [largeFile] });
  await until(() => ev(`document.querySelectorAll('${modal} .visual-record img')[1]?.naturalWidth > 0`), '大图生成本机副本');
  await click(element(`${modal} [aria-label="设为地点条目"]`));
  await fillModal('通用背景类别', 'outdoor');
  await click(button('添加条目', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));

  // 空标题点击「添加条目」：在弹窗内就地标错并聚焦，不得污染草稿或后端。
  const booksBeforeInvalidSubmit = (await request(route)).books;
  await click(button('新增条目', page));
  await until(() => ev(`!!document.querySelector('${modal}')`));
  await click(button('添加条目', modal));
  await until(() => ev(`document.querySelector('${modal}')?.innerText.includes('请填写条目标题。')`), 'worldbook-inline-error');
  await until(() => ev(`document.activeElement === ${modalField('条目标题')}`), 'worldbook-invalid-focus');
  assert.equal(await ev(`${modalField('条目标题')}?.getAttribute('aria-invalid')`), 'true', '条目标题应就地标错');
  assert.deepEqual((await request(route)).books, booksBeforeInvalidSubmit, '校验失败不得写入世界书');
  await fillModal('条目标题', '暗号');
  await fillModal('关键词', '灯塔');
  await fillModal('设定正文', '作者笔记');
  await fillModal('角色知情范围', 'author_only');
  await click(element(`${modal} [role="switch"]`));
  await click(button('添加条目', modal));
  await until(() => ev(`!document.querySelector('${modal}')`));

  // 列表使用纯滑块，不重复展示「已开启/已关闭」。
  const sheetText = await ev(`${element(page)}.innerText`);
  assert.equal(sheetText.includes('已开启') || sheetText.includes('已关闭'), false, '世界书列表开关不应重复显示已开启/已关闭');
  assert.ok(sheetText.includes('仅作者可见'), '仅作者可见条目应保留区分标记');

  await save();
  await saved();
  const first = await request(route);
  assert.equal(first.books[0].name, '海岸记录');
  const [known, pathEntry, secret] = first.books[0].entries;
  assert.equal(pathEntry.visuals[0].permission, 'display');
  assert.equal(pathEntry.visuals[0].image.data, known.place.image.data);
  assert.equal(pathEntry.visuals[1].permission, 'display');
  assert.equal(pathEntry.visuals[1].current, false);
  assert.equal(pathEntry.visuals[1].image.mediaType, 'image/webp');
  const copySize = Buffer.from(pathEntry.visuals[1].image.data, 'base64').length;
  assert.ok(copySize > 0 && copySize <= 2 * 1024 * 1024);
  assert.deepEqual(known.keywords, ['海港', '灯塔']);
  assert.deepEqual(known.place.aliases, ['旧港']);
  assert.equal(known.place.category, 'outdoor');
  assert.equal(known.place.image.mediaType, 'image/webp');
  assert.ok(Buffer.from(known.place.image.data, 'base64').equals(fs.readFileSync(backgroundFile)), '桌面保存的地点图可逐字节恢复');
  assert.deepEqual([known.visibility, secret.visibility, secret.enabled], ['known', 'author_only', false]);
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, []);
  await click(entryTrigger('海港'));
  await until(() => ev(`document.querySelector('${page} .config-worldbook-thumbnail')?.naturalWidth > 0`));
  await click(element(`${page} button[aria-label="查看海港背景原图"]`));
  await until(() => ev("document.querySelector('.config-worldbook-original')?.naturalWidth > 0"));
  await click(element('.ui-modal-panel [aria-label="关闭弹窗"]'));
  await until(() => ev("!document.querySelector('.config-worldbook-original')"));
  await click(entryTrigger('返航步道'));
  await until(() => ev("document.querySelector('.config-worldbook-detail')?.innerText.includes('使用户外类别背景')"));
  assert.equal(await ev("!!document.querySelector('.config-worldbook-detail .config-worldbook-picture')"), false);
  await until(() => ev("document.querySelector('.config-worldbook-detail .visual-thumbnail')?.naturalWidth > 0"), '关联图可见且不是地点背景');
  await click(entryTrigger('暗号'));
  assert.equal(await ev("!!document.querySelector('.config-worldbook-detail .config-worldbook-figure')"), false);
  await verifyMaterialLayout();

  // 筛选搜索、三段式弹窗几何、整本开关与从弹窗内移除条目。
  await openBooks();
  await click(bookSwitch());
  await ev(setValue(element(`${page} .config-worldbook-toolbar input[type=search]`), '暗号'));
  await until(() => ev(`document.querySelectorAll('${page} .config-worldbook-entry-row').length === 1`));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  assert.equal(await ev(`(() => {
    const book = document.querySelector('.config-book').getBoundingClientRect();
    return [...document.querySelectorAll('.config-tabs button strong')].every(text => {
      const bounds = text.getBoundingClientRect();
      const tab = text.closest('button').getBoundingClientRect();
      return bounds.right <= tab.right + 1 && tab.bottom <= book.bottom + 1;
    });
  })()`), true, '最小窗口下八个标签应完整显示');
  await click(entryTrigger('暗号'));
  await click(button('返回条目', page));
  assert.equal(await ev(`${element(`${page} input[type=search]`)}.value`), '暗号', '窄窗返回应保留搜索');
  await editEntry('暗号');
  await until(() => ev(`(() => {
    const panel = document.querySelector('${modal}');
    return panel?.getClientRects().length && !panel.getAnimations().some(a => a.pending || a.playState === 'running');
  })()`), '窄窗编辑对话框展开');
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
  const confirmRemoveModal = '.ui-modal-panel:not(.config-worldbook-modal)';
  await until(() => ev(`!!document.querySelector('${confirmRemoveModal}')`));
  await click(button('移除条目', confirmRemoveModal));
  await until(() => ev(`!document.querySelector('${modal}')`));
  await save();
  await saved();
  const second = await request(route);
  assert.equal(second.books[0].enabled, false);
  assert.deepEqual(second.books[0].entries, [known, pathEntry]);

  // 版本冲突保留未保存草稿，再读取最新版本；然后移除此书。
  await openBooks();
  await fillSheet('书名', '未保存的书名');
  await request(route, { ...json({ expectedRevision: second.revision, books: [{ ...second.books[0], name: '另一窗口的书名' }] }), method: 'PUT' });
  await save();
  await until(() => ev(`!!${button('读取最新版本', page)}`));
  assert.equal(await ev(`(${sheetField('书名')}).value`), '未保存的书名');
  await click(button('读取最新版本', page));
  await click(button('放弃修改', '.ui-modal-panel'));
  await saved();
  await openBooks();
  await until(() => ev(`(${sheetField('书名')})?.value==='另一窗口的书名'`));
  await click(button('移除这本书', page));
  await until(() => ev("!!document.querySelector('.ui-modal-panel')"));
  await click(button('移除', '.ui-modal-panel'));
  await save();
  await saved();
  assert.deepEqual((await request(route)).books, []);

  // 从原生入口读取含单本世界书的目录，确认前可核对预览。
  await openBooks();
  assert.equal(await ev(`!!${button('载入 JSON 到草稿', page)}`), false);
  assert.equal(await ev(`!!${element(`${page} input[type=file]`)}`), false);
  const importDialog = '.ui-modal-panel[aria-modal="true"]:not([inert])';
  const previewItems = `${importDialog} [aria-label="待导入内容"]`;
  const importPreview = async (file, bookName) => {
    fs.writeFileSync(worldbookDirectoryChoice, path.dirname(file));
    await click(button('导入世界书', page));
    await until(() => !fs.existsSync(worldbookDirectoryChoice));
    await click(button('预览导入', importDialog));
    await until(() => ev(`${element(previewItems)}?.innerText.includes(${JSON.stringify(bookName)})`));
  };
  const importClosed = () => until(() => ev(`!${element(importDialog)}`));
  const discardWorldbookDraft = async () => {
    await click(button('取消', '#config-leaf-actions'));
    await click(button('放弃修改', '.ui-modal-panel'));
    await saved();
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
  await until(() => ev(`(${sheetField('书名')})?.value==='导入海岛录'`));
  assert.deepEqual(await request(route), beforeImport, '干净页面选择加入草稿也不得写入');
  await discardWorldbookDraft();
  assert.deepEqual(await request(route), beforeImport);
  await openBooks();
  assert.equal(await ev(`(${sheetField('书名')})?.value==='导入海岛录'`), false);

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
  await editEntry('灯塔禁区');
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
    await until(() => ev(`!!${bookOption('港口手册')}`));
    assert.ok(await ev(`!!${bookOption('未保存的海岛录')}`), '加入草稿应保留先前编辑');
    assert.deepEqual(await request(route), replaced, '底栏保存前导入只存在于草稿');
  };
  await addToDraft();
  await discardWorldbookDraft();
  assert.deepEqual(await request(route), replaced);

  await openBooks();
  assert.equal(await ev(`!!${bookOption('港口手册')}`), false);
  await fillSheet('书名', '未保存的海岛录');
  await addToDraft();
  await save();
  await saved();
  const savedDraft = await request(route);
  assert.deepEqual(savedDraft.books.map(book => book.name).sort(), ['未保存的海岛录', '港口手册']);
  assert.equal(savedDraft.books.find(book => book.name === '港口手册').entries[0].title, '夜间渡船');
  assert.deepEqual((await request(`/v1/roles/${otherRoleId}/worldbooks`)).books, []);

  // 清理导入测试书以便后续测试不受影响。
  await request(route, { ...json({ expectedRevision: savedDraft.revision, books: [] }), method: 'PUT' });
  assert.deepEqual((await request(route)).books, []);
}
async function verifyDialoguePresets(roleId, otherRoleId) {
  const page = '.config-preset-page';
  const footer = '#config-leaf-actions';
  const details = '.config-sheet:has(.config-preset-detail-content)';
  const route = '/v1/roles/' + roleId + '/dialogue-preset';
  const catalog = '/v1/dialogue-presets';
  const names = () => ev("[...document.querySelectorAll('.config-preset-page .config-material-list strong')].map(node=>node.textContent)");
  const exists = locator => ev('!!(' + locator + ')');
  const enterList = async () => {
    await tab('预设');
    const top = button('新建预设', page);
    const back = button('返回预设列表', page);
    await until(() => exists('(' + top + ') || (' + back + ')'));
    if (await exists(back)) await click(back);
    await until(() => exists(top));
  };
  const findInPage = (selector, predicate) =>
    '[...document.querySelectorAll(' + JSON.stringify(page + ' ' + selector) + ')].find(node=>' + predicate + ')';
  const byText = (selector, name) => findInPage(selector, 'node.textContent.trim()===' + JSON.stringify(name));
  const preset = name => findInPage('.config-material-list button', 'node.querySelector("strong")?.textContent===' + JSON.stringify(name));
  const heading = element(page + ' .config-material-header h3');
  const expandRules = async () => {
    await expandDisclosure('一致性守则', page);
    await expandDisclosure('场景记录', page);
  };
  const applyPreview = () => click(findInPage('button', 'node.textContent.startsWith("用于")'));
  const openPreset = async name => {
    await enterList();
    await click(preset(name));
    await until(() => ev(heading + '?.textContent===' + JSON.stringify(name)));
    await expandRules();
  };
  const field = label => byText('.field-label', label) + '?.control';
  const fill = async (label, value) => {
    const control = field(label);
    await until(() => exists(control));
    await ev(setValue(control, value));
  };
  const switchFor = label => findInPage('[role=switch]', 'node.getAttribute("aria-label")===' + JSON.stringify(label));
  const rowTrigger = label => findInPage('.config-preset-row-trigger', 'node.querySelector("strong")?.textContent===' + JSON.stringify(label));
  const menuItem = label => byText('[role=menuitem]', label);
  const menuAction = async label => {
    await click(button('管理全局模板', page));
    await click(menuItem(label));
  };
  const save = async () => {
    const locator = element(footer + ' .config-save-btn');
    await click(locator);
    await until(async () => !await exists(locator));
  };
  const inspect = async (label, text) => {
    const trigger = rowTrigger(label);
    await click(trigger);
    await until(() => exists(element(details)));
    if (await ev(`!${element(details)}?.innerText.includes(${JSON.stringify(text)}) && [...document.querySelectorAll('${details} .ui-disclosure-trigger')].some(el => el.textContent.includes('查看技术细节'))`)) {
      await expandDisclosure('查看技术细节', details);
    }
    await until(() => ev(element(details) + '?.innerText.includes(' + JSON.stringify(text) + ')'));
    await until(() => ev(`(() => {
      const detail = ${element(details)};
      if (detail.getAnimations().some(animation => animation.playState === 'running')) return false;
      const frame = detail.getBoundingClientRect();
      const leaf = detail.closest('.config-leaf').getBoundingClientRect();
      return Math.abs(frame.top - leaf.top - (leaf.height - frame.height) / 2) <= 1 &&
        frame.right <= leaf.right && leaf.right - frame.right < 16;
    })()`));
    await click(element(details + ' [aria-label="关闭"]'));
    await until(() => ev('!' + element(details) + ' && document.activeElement === (' + trigger + ')'));
  };
  const expandSampling = () => expandDisclosure('高级参数（模型采样）', page);
  const checked = label => ev('(' + switchFor(label) + ')?.getAttribute("aria-checked")');

  await enterList();
  assert.deepEqual(await names(), ['系统原生预设']);
  await click(preset('系统原生预设'));
  await expandRules();
  await until(() => ev("document.querySelectorAll('.config-preset-page .config-preset-row').length === 15"));
  await verifyMaterialLayout('details');
  assert.doesNotMatch(await ev(element(page) + '.innerText'), /已开启|已关闭|瞬移/);
  await click(button('管理全局模板', page));
  await until(() => exists(menuItem('复制模板')));
  assert.equal(await exists('(' + menuItem('编辑模板') + ') || (' + menuItem('删除模板') + ')'), false);
  await click(button('管理全局模板', page));
  await inspect('空间与物理连续性', '不得瞬移或凭空换手');
  await inspect('留空发送时续写', '本轮没有新的用户发言');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await click(rowTrigger('故事模式'));
  await until(() => exists(element(details)));
  assert.equal(await ev(element(details) + '.getAnimations().length'), 0, '减少动效时纸笺直接出现');
  await click(element(details + ' [aria-label="关闭"]'));
  await until(async () => !await exists(element(details)));
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  await inspect('反全知与信息差', '推测保持为推测');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  await enterList();
  await click(button('新建预设', page));
  await until(() => exists(field('模板名称')));
  await click(button('创建预设', footer));
  await until(() => ev(element(page) + '?.innerText.includes("请填写预设模板名称。")'));
  assert.equal(await ev('(' + field('模板名称') + ')?.getAttribute("aria-invalid")'), 'true');

  await fill('模板名称', '地下城测试预设');
  await click(button('返回预设', footer));
  await click(button('继续编辑', '.ui-modal-panel'));
  assert.equal(await ev('(' + field('模板名称') + ')?.value'), '地下城测试预设', '返回后可继续编辑模板');
  await fill('条目标题', '人物等级');
  await fill('条目类型', 'custom_scene');
  await expandDisclosure('高级：自定义字段配置', page);
  await fill('字段英文标识', 'rpg_level');
  await fill('条目指令 / 提示正文', '记录当前角色等级与属性变化。');
  await click(button('创建预设', footer));
  await applyPreview();
  await expandRules();
  await inspect('人物等级', 'rpg_level');

  await click(switchFor('故事模式'));
  await click(switchFor('留空发送时续写'));
  await click(switchFor('启用一致性守则'));
  await tab('世界书');
  await tab('预设');
  assert.equal(await checked('留空发送时续写'), 'true', '页签往返保留预设草稿');
  await save();
  const savedA = await request(route);
  assert.deepEqual([savedA.presetName, savedA.dialogueMode, savedA.storyAutoContinue, savedA.guardrailsEnabled],
    ['地下城测试预设', 'story', true, false]);
  const otherRoute = '/v1/roles/' + otherRoleId + '/dialogue-preset';
  const savedB = await request(otherRoute);
  assert.equal(savedB.presetId, 'system');
  assert.equal(savedB.dialogueMode, 'chat');

  await openPreset('系统原生预设');
  await enterList();
  await verifyMaterialLayout('templates');
  assert.equal(await exists(element(footer + ' .config-save-btn')), false, '仅浏览不更改所选模板');
  await openPreset('地下城测试预设');
  await menuAction('删除模板');
  await click(button('删除模板', '.ui-modal-panel'));
  await until(() => ev(heading + "?.textContent==='系统原生预设'"));
  await save();
  const native = await request(route);
  assert.equal(native.presetId, 'system');
  const templates = (await request(catalog)).items;
  assert.equal(templates.some(item => item.name === '地下城测试预设'), false);
  await enterList();
  assert.deepEqual(await names(), ['系统原生预设']);

  // 旧推荐退出新选择列表，已有角色仍可查看并复制其绑定。
  const recommendedId = templates.find(item => item.name === '冒险与跑团').id;
  await request(route, { ...json({ expectedVersion: native.version, presetId: recommendedId, applyTemplateDefaults: true, sampling: { reasoningEffort: 'high', topP: 0.85 } }), method: 'PUT' });
  await tab('模型');
  await openPreset('冒险与跑团');
  assert.equal(await checked('故事模式'), 'true');
  assert.equal(await checked('留空发送时续写'), 'false');
  await inspect('当前选择', '让眼前可见的机会与风险落到具体事物上');
  await menuAction('复制模板');
  await until(() => ev(heading + '?.textContent.includes("副本")'));
  await menuAction('编辑模板');
  await fill('模板名称', '跑团手机分支与采样');
  await fill('温度', '0.4');
  await fill('模板思考等级', 'max');
  await click(button('移除模板档位', page));
  const recencyField = label => '(() => {' +
    'const item = [...document.querySelectorAll(' + JSON.stringify(page + ' fieldset') + ')].find(node => node.querySelector("legend")?.textContent.includes("临场提醒"));' +
    'return [...item?.querySelectorAll(".field-label") ?? []].find(node => node.textContent === ' + JSON.stringify(label) + ')?.control;' +
  '})()';
  await until(() => exists(recencyField('适用渠道')));
  await ev(setValue(recencyField('适用渠道'), 'phone'));
  await ev(setValue(recencyField('条目指令 / 提示正文'), '等对方回信后，再报下一条线索。'));
  await click(button('保存模板', footer));
  await until(() => ev(heading + "?.textContent==='跑团手机分支与采样'"));
  const editedTemplateId = (await request(catalog)).items.find(item => item.name === '跑团手机分支与采样').id;
  const editedTemplate = await request(catalog + '/' + editedTemplateId);
  assert.deepEqual(editedTemplate.defaultSampling, { temperature: 0.4 });
  assert.ok(editedTemplate.items.some(item =>
    item.kind === 'recency' && item.channelScope === 'phone' && item.text === '等对方回信后，再报下一条线索。'));
  assert.ok((await request(catalog + '/' + recommendedId)).items.some(item => item.kind === 'recency' && item.channelScope === 'scene'));

  await applyPreview();
  await expandRules();
  assert.match(await ev(element(page + ' .config-template-review') + '.innerText'), /温度.*0.4/);
  await ev(element(page + ' .config-template-review') + '.scrollIntoView({ block: "center" })');
  await delay(250);
  const previewShot = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(testResultsDir, 'role-template-preview.png'), Buffer.from(previewShot.data, 'base64'));
  await click(button('应用模板默认值', page));
  await expandSampling();
  await until(() => ev('Number((' + field('温度') + ')?.value)===0.4'));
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
  await fill('回复篇幅', 'rich');
  await fill('温度', '0.7');
  await fill('Top P（核采样）', '0.85');
  await fill('频率惩罚', '0.2');
  await fill('存在惩罚', '-0.1');
  assert.equal(await exists(field('思考等级')), false);
  assert.ok(await ev(element(page + ' .config-preset-effort') + ".innerText.includes('对话思考等级 · 高')"));
  await save();
  const customSaved = await request(route);
  assert.equal(customSaved.presetId, editedTemplateId);
  assert.equal(customSaved.replyPacing, 'rich');
  assert.equal(customSaved.guardrailsEnabled, true);
  assert.deepEqual(customSaved.guardrailRules, {
    spatialContinuity: false, antiOmniscience: true, antiRepetition: false, emotionalDrive: true, attireAndStageBoundary: false,
  });
  assert.deepEqual(customSaved.sampling, { temperature: 0.7, topP: 0.85, frequencyPenalty: 0.2, presencePenalty: -0.1, reasoningEffort: 'high' });
  assert.ok(customSaved.presetSnapshot.items.some(item => item.kind === 'recency' && item.channelScope === 'phone'));
  assert.equal((await request(otherRoute)).presetId, 'system');

  await openPreset('跑团手机分支与采样');
  await expandSampling();
  for (const [label, value] of [['回复篇幅', 'rich'], ['温度', '0.7']]) {
    assert.equal(await ev('(' + field(label) + ')?.value'), value);
  }
  for (const [index, label] of ruleLabels.entries()) {
    assert.equal(await checked(label), String(index === 1 || index === 3), label);
  }
  await menuAction('编辑模板');
  await until(() => ev('(' + recencyField('适用渠道') + ')?.value==="phone"'));
  await fill('模板说明', '保留角色副本，等待明确同步');
  await click(button('保存模板', footer));
  await until(() => exists(button('同步模板更新', page)));
  assert.equal((await request(route)).templateVersion, customSaved.templateVersion);
  await click(button('同步模板更新', page));
  await until(async () => (await request(route)).templateVersion > customSaved.templateVersion);
}
async function verifyOfficialGuide() {
  const guideTrigger = button('官方技能手册');
  const worksTrigger = button('已发行作品');
  const dialog = '.official-skill-dialog';
  const press = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code,
      ...(type === 'keyDown' && key === 'Enter' && { text: '\r', unmodifiedText: '\r' }),
    });
  };
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (const theme of ['nightwave', 'daylight']) {
    await click(element('.ui-theme-switcher [data-theme-choice="' + theme + '"]'));
    await until(() => ev('document.querySelector(".config-workspace")?.dataset.uiPreset===' + JSON.stringify(theme) + ' && !document.querySelector("html[data-theme-scene]")'));
    for (const [width, height] of [[1440, 840], [720, 540], [930, 690], [1280, 800]]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await tab('技能');
      await until(() => ev('innerWidth === ' + width + ' && !!' + guideTrigger));
      console.log('OFFICIAL_SKILL_GUIDE', theme, width);
      await until(() => ev(`(()=>{const el=${guideTrigger};el?.focus();return !!el && document.activeElement===el})()`));
      await press('Enter', 13);
      const search = element(dialog + ' input');
      await until(() => ev('!!' + search));
      await ev(setValue(search, '防粉红大象'));
      const topic = element(dialog + ' .official-skill-topics button');
      await until(() => ev(`document.querySelectorAll('.official-skill-topics button').length === 1`));
      await ev(topic + '.focus()');
      await press('Enter', 13);
      await until(() => ev(`[...document.querySelectorAll('.official-skill-doc')].some(node=>node.getClientRects().length && node.textContent.includes('防粉红大象'))`));
      const fits = await ev(`[...document.querySelectorAll('.official-skill-dialog, .official-skill-dialog .ui-dialog-actions button')].every(el=>{
        const r=el.getBoundingClientRect();return r.top>=-1 && r.bottom<=innerHeight+1 && r.left>=-1 && r.right<=innerWidth+1;
      })`);
      assert.ok(fits, '官方手册应适配 ' + theme + ' ' + width);
      if (await ev('!!' + button('返回清单', dialog))) {
        await click(button('返回清单', dialog));
        await until(() => ev(`document.activeElement===${topic} && ${search}.value==='防粉红大象'`));
      }
      if (width === 1440 && theme === 'nightwave') {
        await click(button('导出完整 Skill', dialog));
        await until(() => ev("document.querySelector('.official-skill-message')?.textContent.includes('已导出')"));
        assert.ok(fs.existsSync(path.join(temp, 'nowadays/scripts/materials.mjs')));
      }
      await press('Escape', 27);
      await until(() => ev(`!document.querySelector('.official-skill-dialog') && document.activeElement===${guideTrigger}`));
      if (width === 1440 || width === 720) {
        await tab('角色管理');
        await until(() => ev('!!' + worksTrigger));
        await until(() => ev(`(()=>{const el=${worksTrigger};el?.focus();return !!el && document.activeElement===el})()`));
        await press('Enter', 13);
        await until(() => ev('!!' + button('林夏 · 第 1 版', dialog)));
        await click(button('林夏 · 第 1 版', dialog));
        const picker = element(dialog + ' .official-skill-work select');
        await until(() => ev('!!' + picker));
        await ev(setValue(picker, 'nowadays-files/card/card.json'));
        await until(() => ev("!!document.querySelector('.official-skill-work .stage-card-preview')"));
        if (await ev('!!' + button('同行', dialog))) await click(button('同行', dialog));
        else await ev(setValue(element(dialog + ' .stage-preview-picker select'), 'trust'));
        await until(() => ev("document.querySelector('.official-skill-work .stage-preview-scroll')?.textContent.includes('共同整理旧档')"));
        for (const [file, text] of [['stages/trust.md', 'stageId: trust'], ['nowadays-files/worldbooks/town.json', '白鹭咖啡馆']]) {
          await ev(setValue(picker, file));
          await until(() => ev("document.querySelector('.official-skill-work .official-skill-source')?.textContent.includes(" + JSON.stringify(text) + ")"));
        }
        if (width === 720 && theme === 'daylight') {
          await click(button('保存整套作品', dialog));
          await until(() => fs.existsSync(path.join(temp, 'bookshop-r1/nowadays-files/card/card.json')));
          await until(() => ev("document.querySelector('.official-skill-message')?.textContent.includes('已导出')"));
        }
        await press('Escape', 27);
        await until(() => ev(`!document.querySelector('.official-skill-dialog') && document.activeElement===${worksTrigger}`));
      }
    }
  }
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  console.log('OFFICIAL_SKILL_GUIDE_VERIFIED');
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
    res.end(JSON.stringify({ data: [{ id: 'mimo-v2.6-flash' }, { id: 'mimo-offline-tts' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const { service: image } = await request('/v1/image-services', json({ name: '测试画室',
      config: { protocol: 'openai-images', baseUrl: 'https://image.invalid/v1', modelName: 'offline-image' } }));
    await click(element('.ui-menu-trigger'));
    await click(button('设置', '.ui-menu-panel:not([inert])'));
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
    await verifyOfficialGuide();
    await tab('模型服务');
    await until(() => ev("!!document.querySelector('.config-catalog-add')"));
    assert.equal(await ev("[...document.querySelectorAll('.config-workspace button')].filter(b => b.getClientRects().length && b.textContent.includes('添加模型服务')).length"), 1, '目录只有一个添加入口');
    await openSheet(element('.config-catalog-add'));
    const select = element(`${sheet} select`);
    const address = element(`${sheet} .config-connection input`);
    const name = element(`${sheet} .config-service-field-one input`);
    const model = element(`${sheet} .nd-model-picker input`);
    const option = expected => `[...document.querySelectorAll('${sheet} [role=listbox] [role=option]')].find(item => item.getClientRects().length && item.textContent.trim() === ${JSON.stringify(expected)})`;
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
      assert.ok(await ev(`${name}.value.trim().length > 0`), '选择服务商会预填服务名 ' + provider);
      assert.ok(await ev(`!!${button('获取可用型号', sheet)}`), provider);
    }
    await ev(setValue(select, 'google-gemini'));
    await until(() => ev(`${model}.placeholder.includes('预置')`));
    assert.equal(await ev(`!!${button('获取可用型号', sheet)}`), false);
    await openCandidates('gemini-3.8-flash');
    await ev(setValue(select, 'google-ai-studio'));
    await until(() => ev(`${address}.value.includes('generativelanguage.googleapis.com') && !!${button('获取可用型号', sheet)}`));
    await ev(setValue(select, 'mimo'));
    await ev(setValue(name, 'MiMo 联调'));
    await ev(setValue(address, `http://127.0.0.1:${upstream.address().port}/v1`));
    await ev(setValue(element(`${sheet} input[aria-label="模型密钥"]`), 'offline-test'));
    assert.equal(reads, 0);
    assert.equal(await ev("document.visibilityState === 'visible' && !document.hidden"), true, '读取模型列表前测试页应处于前台可见状态');
    await click(button('获取可用型号', sheet));
    await until(() => reads === 1);
    await openCandidates('mimo-v2.6-flash');
    await click(option('mimo-v2.6-flash'));
    await click(element(`${sheet} .config-save-btn`));
    const saved = await until(async () => (await request('/v1/resources')).items.find(item => item.name === 'MiMo 联调'));
    assert.deepEqual([saved.config.provider, saved.config.protocol, saved.config.modelName], ['mimo','openai-chat','mimo-v2.6-flash']);
    const source = (await request('/v1/model-directory')).services.find(row => row.resourceId === saved.resourceId);
    await request('/v1/model-directory', json({ action: 'save', kind: 'text', referenceLimit: 0,
      model: { resourceId: saved.resourceId, endpoint: source.endpoint, modelName: 'mimo-pool-choice' } }));
    await until(() => ev(`!${element(sheet)}`));
    await openSheet(element('.config-prose:not([hidden]) [data-service-group="连接"] .config-sum-edit'));
    await until(() => ev(`${select}?.value==='mimo'`));
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await until(() => ev(`!${element(sheet)}`));
    await click(element('.config-detail-back'));
    await click(button('生图', '.config-kind-tabs'));
    await click(element(`.config-service-list-row[data-resource-id="${image.serviceId}"] .config-service-row-main`));
    await openSheet(element('.config-prose:not([hidden]) [data-service-group="默认模型"] .config-sum-edit'));
    await click(button('管理可选型号', sheet));
    const directory = '.model-directory-dialog';
    const reference = element(`${directory} select[aria-label="offline-image 参考图"]`);
    await until(() => ev(`${reference}?.value==='0'`), '新服务默认仅文生图');
    assert.doesNotMatch(await ev(`${element(directory)}.innerText`), /mimo-pool-choice|画面导演/);
    await ev(setValue(reference, '2'));
    await until(async () => (await request('/v1/image-services')).items.find(s => s.serviceId === image.serviceId)?.choices[0]?.referenceLimit === 2);
    await click(button('完成', directory));
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await until(() => ev(`!${element(sheet)}`));
    await click(element('.ui-menu-trigger'));
    await click(button('角色配置', '.ui-menu-panel:not([inert])'));
    await pickRole(roleId);
    await tab('模型');
    const assistantPath = '/v1/roles/' + roleId + '/scene-assistant';
    const assistant = '.scene-assist-modal';
    const assistantEntry = element(editor + ' [aria-label="编辑辅助场记"]:enabled');
    const changeAssistant = element(assistant + ' [role=switch]');
    const readsBefore = reads;
    await click(assistantEntry);
    await click(changeAssistant);
    await ev(setValue(element(assistant + ' select'), saved.resourceId));
    await until(() => ev(element(assistant + ' input') + "?.value==='mimo-v2.6-flash'"), '选择辅助服务预填模型');
    assert.equal((await request(assistantPath)).enabled, false, '编辑开关不会提前启用');
    await delay(240);
    const capture = async name => {
      const frame = await cmd('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(testResultsDir, name + '.png'), Buffer.from(frame.data, 'base64'));
    };
    await capture('scene-assistant-settings');
    await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
    await delay(260);
    await capture('scene-assistant-settings-720');
    assert.ok(await ev(element(assistant + ' .scene-assist-actions') + '.getBoundingClientRect().bottom <= innerHeight'), '窄窗保存无需横向或纵向滚动');
    await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await click(button('保存并开启', assistant));
    await until(() => ev(element(editor + ' [data-edit="scene-assistant"]') + "?.innerText.includes('mimo-v2.6-flash')"), '角色模型显示辅助型号');
    assert.equal((await request(assistantPath)).status, 'enabled');
    await delay(250);
    await capture('scene-assistant-row');
    await click(assistantEntry);
    await click(changeAssistant);
    await click(button('保存并关闭', assistant));
    await until(() => ev('!' + element(assistant)), '关闭后回到角色模型');
    assert.equal((await request(assistantPath)).enabled, false);
    assert.equal(reads, readsBefore, '场记配置复用本地型号，不访问外部服务');
    for (const kind of ['chat', 'memory']) {
      await openSheet(element(`${editor} [data-edit="model:${kind}"] .config-sum-edit`));
      await until(() => ev(`[...${select}.options].some(option=>option.value===${JSON.stringify(saved.resourceId)})`));
      await ev(setValue(select, saved.resourceId));
      const previousReads = reads;
      await openCandidates('mimo-pool-choice');
      await click(option('mimo-pool-choice'));
      assert.equal(reads, previousReads, '角色对话与记忆都能离线选择服务保存的型号');
      await click(button('获取可用型号', sheet));
      await until(() => reads === previousReads + 1);
      await openCandidates('mimo-v2.6-flash');
      await click(option('mimo-v2.6-flash'));
      await click(element(`${sheet} .config-save-btn`));
      await until(async () => (await request(`/v1/roles/${roleId}/bindings`)).items
        .some(item => item.capability === `${kind}_model` && item.resourceId === saved.resourceId && item.modelName === 'mimo-v2.6-flash'));
      await until(() => ev(`!${element(sheet)}`));
    }
    const effort = element(editor + ' .config-role-effort select');
    const presetRoute = '/v1/roles/' + roleId + '/dialogue-preset';
    const bindingRoute = '/v1/roles/' + roleId + '/bindings';
    const previous = await request(bindingRoute);
    await until(() => ev(effort + '?.disabled === false'), '绑定后显示思考档位');
    assert.deepEqual(await ev('Array.from(' + effort + '.options).filter(o=>!o.disabled).map(o=>o.value)'), ['off', 'on']);
    await ev(setValue(effort, 'on'));
    await until(() => ev('!!(' + button('保存档位', editor) + ')'));
    for (const width of [720, 1280]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height: width === 720 ? 540 : 800, deviceScaleFactor: 1, mobile: false });
      await ev(effort + '.scrollIntoView({block:"nearest"})');
      await delay(230);
      assert.ok(await ev('(()=>{const row=' + effort + '.closest(".config-role-effort");return row.scrollWidth<=row.clientWidth+1 && [...row.querySelectorAll("select,button")].every(c=>c.getBoundingClientRect().right<=innerWidth)})()'));
      await capture('role-thinking-' + width);
    }
    await click(button('保存档位', editor));
    await until(async () => (await request(presetRoute)).sampling?.reasoningEffort === 'on', '思考等级单独保存');
    assert.deepEqual(await request(bindingRoute), previous, '单改档位不更新模型绑定');
    await tab('预设');
    await click(element('.config-preset-page .config-material-list button'));
    const pacing = element('.config-preset-page .config-preset-pacing-row select');
    await until(() => ev('!!' + pacing));
    await ev(setValue(pacing, 'rich'));
    await ev(pacing + '.scrollIntoView({ block:"center" })');
    await delay(260);
    await capture('role-preset-thinking');
    await click(button('去模型设置', '.config-preset-page'));
    await until(() => ev(effort + "?.value==='on'"));
    await ev(setValue(effort, 'off'));
    await click(button('还原', '.config-role-effort'));
    assert.equal(await ev(effort + '.value'), 'on');
    await ev(setValue(effort, 'off'));
    await click(button('保存档位', editor));
    await until(async () => (await request(presetRoute)).sampling?.reasoningEffort === 'off');
    assert.notEqual((await request(presetRoute)).replyPacing, 'rich', '单独保存档位不保存预设中的其他草稿');
    await tab('预设');
    await until(() => ev(pacing + "?.value==='rich'"), '切页保留回复篇幅草稿');
    await click(element('#config-leaf-actions .config-save-btn'));
    await until(async () => (await request(presetRoute)).replyPacing === 'rich');
    assert.equal((await request(presetRoute)).sampling.reasoningEffort, 'off');
    await tab('模型');
    await openSheet(element(`${editor} [data-edit="media:image"] .config-sum-edit`));
    await click(element(`${sheet} button[aria-label="使用共用画面导演"]`));
    await click(button('指定共用画面导演', sheet));
    const director = element(`${directory} select`);
    await until(() => ev(`${director}?.options.length > 1`), '角色共用导演读取文字候选');
    const choice = await ev(`[...${director}.options].find(o=>o.text.includes('mimo-pool-choice')).value`);
    await ev(setValue(director, choice));
    await until(async () => (await request('/v1/model-directory')).director?.modelName === 'mimo-pool-choice');
    await click(button('完成', directory));
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await click(button('放弃修改', sheet));
    await until(() => ev(`!${element(sheet)}`));
    assert.equal((await request('/v1/model-directory')).director?.modelName, 'mimo-pool-choice', '放弃角色草稿不撤销已保存的共用选择');
  } finally {
    await new Promise(resolve => upstream.close(resolve));
  }
}
async function verifyDeliveryLinks() {
  await click("[...document.querySelectorAll('.ui-dock-item')].find(item=>item.textContent.includes('对话'))");
  await require('../helpers/open-direct-chat.cjs').openDirectChat(ev, '夏澄');
  for (const channel of ['.dialogue-chat', '.dialogue-phone-log']) {
    if (channel === '.dialogue-phone-log') await click(element('.dialogue-phone-trigger button'));
    await click(button('查看整套作品', channel));
    await until(() => ev("document.querySelector('.official-skill-dialog')?.innerText.includes('林夏 · 第 1 版')"));
    await click(button('关闭', '.official-skill-dialog'));
    await until(() => ev("!document.querySelector('.official-skill-dialog')"));
  }
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => ev("!document.querySelector('.dialogue-phone')"));
  console.log('OFFICIAL_SKILL_DELIVERY_LINKS_VERIFIED');
}
async function run() {
  // 在测试库初始化一份已发行作品，随后由正式后端重新打开，桌面从 HTTP 接口取数。
  execFileSync(node, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createBackendApp } from './src/bootstrap/app.ts';
    import { parseBackendConfig } from './src/bootstrap/config.ts';
    import { XIA_CHENG_BUILTIN_KEY } from './src/application/role/preset-assistant.ts';
    import { MaterialStore } from './src/skills/material-store.ts';
    import { reviewMaterials } from './src/application/conversation/material-review-flow.ts';
    import { MessageAttachmentStore } from './src/storage/conversation/message-attachments.ts';
    import { officialDirectory, originalInstructions } from './src/skills/official-skill.ts';
    const config = parseBackendConfig(['--app-root', process.argv[1], '--port', '0', '--preset-assets-dir', process.argv[2]]);
    const app = createBackendApp(config, { disableMemoryRuntime: true });
    try {
      const { roleId } = app.appStore.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY);
      const windowId = app.services.roles.getRole(roleId).defaultWindowId;
      const use = fn => app.roleAccess.withStore(roleId, ({ business }) => fn(new MaterialStore(business.db, originalInstructions())));
      const ref = use(store => {
        const read = file => fs.readFileSync(path.join(officialDirectory, 'examples/bookshop', file), 'utf8');
        const plan = store.plan(JSON.parse(read('project.json')), 0, 'desktop-test', '林夏从接待来客到共同整理旧档。');
        let revision = plan.revision;
        for (const file of plan.pending) revision = store.write(plan.id, revision, file, read(file), 'desktop-test').revision;
        return { id: plan.id, revision };
      });
      // 测试只替换模型输出，复审流程和成品摘要校验与实际发行共用。
      const review = await reviewMaterials(use, {
        roleId, windowId, executionId: 'desktop-test', taskId: null, signal: new AbortController().signal,
        materialRound: async ({ kind }) => kind === 'scene' ? '我先核对一下旧档。' : JSON.stringify({ pass: true, issues: [] }),
      }, ref.id, ref.revision, 'all');
      if (!review?.pass) throw new Error('DESKTOP_FIXTURE_REVIEW_FAILED');
      const build = await app.roleAccess.withStoreAsync(roleId, ({ business }) =>
        new MaterialStore(business.db, originalInstructions()).publish(ref.id, ref.revision));
      const work = { ref, data: Buffer.from(build.files.get('project.json')) };
      const now = new Date().toISOString();
      for (const channel of ['scene', 'phone']) {
        const executionId = crypto.randomUUID(), messageId = crypto.randomUUID();
        app.roleAccess.withStore(roleId, ({ business }) => {
          business.db.prepare("INSERT INTO executions(execution_id,role_id,window_id,trigger_type,status,created_at,updated_at) VALUES(?,?,?,'user_message','completed',?,?)")
            .run(executionId,roleId,windowId,now,now);
          business.db.prepare("INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,created_at,updated_at,execution_id,channel) VALUES(?,?,'assistant','新作品','nowadays','completed',(SELECT coalesce(max(sequence),0)+1 FROM messages),?,?,?,?)")
            .run(messageId,windowId,now,now,executionId,channel);
        });
        await app.services.attachments.stageDeliveryGroup({ roleId, windowId, executionId }, [{ fileName: 'project.json', data: work.data }], work.ref);
        app.roleAccess.withStore(roleId, ({ business }) =>
          new MessageAttachmentStore(business.db,roleId).commitExecutionDeliveries({ executionId, messageId, windowId, now }));
      }
    } finally { await app.close(); }
  `, path.join(temp, 'app'), emptyPresets], { cwd: backendDir, windowsHide: true });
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
  const env = { ...process.env, NOWADAYS_BACKEND_URL: base, NOWADAYS_APP_ROOT: path.join(temp, 'desktop'), NOWADAYS_HOST_TOKEN: hostToken, NOWADAYS_SKIP_ROLE_PICKER: '1', NOWADAYS_TEST_WORLDBOOK_DIRECTORY: worldbookDirectoryChoice }; delete env.ELECTRON_RUN_AS_NODE;
  electron = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, __filename], { env, windowsHide: true });
  electron.stdout.on('data', data => electronLog += data); electron.stderr.on('data', data => electronLog += data);
  const debugPort = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(electronLog)?.[1]);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await connect(ws);
  await verifyDeliveryLinks();
  await click(element('.ui-page-dock .ui-menu-trigger'));
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))")); await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  // 启动即存在内置助手夏澄，默认编辑对象可能不是联调甲；显式切到联调甲再继续。
  await until(() => ev(`!!${element(`${editor} textarea[aria-label="角色设定"]`)}?.value`));
  await pickRole(a.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.selectedOptions[0]?.textContent.includes('联调甲')"));
  await tab('配置检查');
  await until(() => ev(`!!${button('添加对话服务', '.config-check-list')}`), '空目录直接添加对话服务');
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
  const face = element(`${sheet} .config-face`);
  const toneField = element(`${sheet} input[aria-label="表情语气"]`);
  const motionField = element(`${sheet} select[aria-label="立绘微动作"]`);
  await cmd('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'no-preference' }] });
  await require('../helpers/sprite-motion.cjs').observeSpriteMotion(ev);
  await click(face);
  await until(() => ev(`!!${toneField} && ${motionField}?.value===''`));
  await ev(setValue(toneField, '略带笑意'));
  const motions = ['lean', 'back', 'hop', 'shiver', 'nod'];
  for (const motion of motions) {
    await ev(setValue(motionField, motion));
    await until(() => ev(`${motionField}.value===${JSON.stringify(motion)}`));
    await click(button('预览动作', sheet));
  }
  assert.deepEqual(await ev('spriteRuns'), motions.map(motion => ({motion:'sprite-' + motion,speaker:null,target:'IMG'})));
  await ev(`${motionField}.closest('.config-outfit-hero').scrollIntoView({ block:'center', behavior:'instant' })`);
  const shot = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(testResultsDir, { recursive: true });
  fs.writeFileSync(path.join(testResultsDir, 'sprite-performance-editor.png'), Buffer.from(shot.data, 'base64'));
  await cmd('Emulation.setEmulatedMedia', { features: [{name:'prefers-reduced-motion',value:'reduce'}] });
  await until(() => ev(`${button('已减少动效', sheet)}?.disabled`));
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  // 在真实写入期间暂停 Chromium 动画时间线，关闭纸笺不能依赖窗口恢复绘制。
  await cmd('Animation.enable');
  await cmd('Animation.setPlaybackRate', { playbackRate: 0 });
  await click(element(`${sheet} .config-save-btn`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.some(item => item.name === '春日'));
  await until(() => ev(`!${element(sheet)}`));
  await cmd('Animation.setPlaybackRate', { playbackRate: 1 });
  await cmd('Animation.disable');
  await openSheet(outfitCard('春日'), '编辑服饰');
  const updatedOutfit = (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.find(item => item.name === '春日');
  assert.deepEqual(updatedOutfit.sprites[0].performance, { voice: '略带笑意', motion: 'nod' });
  await click(face);
  await until(() => ev(`${toneField}?.value==='略带笑意' && ${motionField}?.value==='nod'`));
  await click(element(sheet + ' [data-outfit-section="home"]'));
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
  await click(face);
  await click(button('删除表情图', sheet));
  await click(button('删除', `${sheet} .config-sheet-actions`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.find(item => item.name === '春日')?.sprites.length === 0);
  await click(button('删除服饰…', sheet));
  await click(button('删除', `${sheet} .config-sheet-actions`));
  await until(async () => (await request(`/v1/roles/${a.roleId}/appearance/outfits`)).items.length === 1);
  await until(() => ev(`!${element(sheet)}`));
  await tab('设定');
  const rolesBeforeDelete = (await request('/v1/roles')).items.length;
  await expandDisclosure('管理角色卡');
  await openSheet(button('删除角色', editor), '删除角色');
  await click(element(`${sheet} input[name=role-delete]:checked`));
  await click(button('删除', sheet));
  await until(async () => (await request('/v1/roles')).items.length === rolesBeforeDelete - 1);
  // 删除甲后编辑对象可能回退到内置助手夏澄；显式切到联调乙，继续验证「清理数据」删除路径。
  await until(() => ev(`!${element(sheet)}`));
  await pickRole(b.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.selectedOptions[0]?.textContent.includes('联调乙')"));
  assert.ok(fs.existsSync(path.join(temp, 'app', 'data', 'roles', a.roleId)), '保留历史路径应保留角色目录');
  await expandDisclosure('管理角色卡');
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
  process.exitCode = 1;
  console.error(error, backendLog.slice(-1500), electronLog.slice(-1000));
  await recordFailure(error);
}).finally(async () => {
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); ws.close(); } } catch {}
  await delay(300); if (electron && electron.exitCode === null) electron.kill(); if (backend && backend.exitCode === null) backend.kill();
  await delay(500); try { if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('nowadays-ui-real-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
