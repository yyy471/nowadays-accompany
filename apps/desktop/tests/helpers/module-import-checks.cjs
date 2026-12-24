'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { until } = require('./live-desktop.cjs');
const { button, element, editor, sheet, setValue, configControls } = require('./config-page-controls.cjs');
const { backendDir } = require('./paths.cjs');

// 在同一安装中打开同一份样包，检查各入口传递的角色与模块范围。
async function verifyModuleImports(ev, { directoryChoices, window }) {
  const { click, pickRole, tab, expandDisclosure } = configControls(ev, until);
  const dialog = '.ui-modal-panel[aria-modal="true"]:not([inert])';
  const roleId = process.env.MODULE_EXPORT_ROLE;
  const read = async route => {
    const response = await fetch(process.env.NOWADAYS_BACKEND_URL + route, {
      headers: { 'X-Nowadays-Host-Token': process.env.NOWADAYS_HOST_TOKEN },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const choose = async (label, scope) => {
    await click(button(label, scope));
    await until(() => !directoryChoices.length, '同一按钮选文件或文件夹');
    await until(() => ev(`!!${button('预览导入', dialog)}`), '识别导入来源');
    assert.equal(await ev(`!!${button('读取来源', dialog)} || !!document.querySelector('${dialog} input[aria-label="来源路径"]')`), false);
  };
  const preview = async () => {
    await click(button('预览导入', dialog));
    return until(() => ev(`document.querySelector('${dialog} [aria-label="待导入内容"]')?.innerText`), '导入预览');
  };
  const closeSheet = async () => {
    await click(element(`${sheet} button[aria-label="关闭"]`));
    await until(() => ev(`!${element(sheet)}`), '纸笺已关闭');
  };
  const readLooseDirectory = async (open, keepLabel, otherLabel) => {
    await open();
    const choices = dialog + ' fieldset .role-import-item';
    await until(() => ev(`document.querySelectorAll('${choices}').length === 2`), '按入口筛选散件');
    assert.deepEqual(await ev(`[...document.querySelectorAll('${choices}')].map(n=>n.textContent.trim().includes('${keepLabel}')?'保留':n.textContent.trim().includes('${otherLabel}')?'跳过':'未知').sort()`), ['保留', '跳过']);
    const option = label => `[...document.querySelectorAll('${choices}')].find(n=>n.textContent.includes('${label}')).querySelector('input')`;
    if (!await ev(`(${option(keepLabel)}).checked`)) await click(option(keepLabel));
    if (await ev(`(${option(otherLabel)}).checked`)) await click(option(otherLabel));
    const listed = await preview();
    assert.ok(listed.includes(keepLabel));
    assert.ok(!listed.includes(otherLabel));
    await click(button('确认导入', dialog));
    await until(() => ev(`!${button('确认导入', dialog)}`), '所选散件已导入');
  };
  const verifyImportButtonLayout = async (page, importLabel, createLabel) => {
    const importButton = button(importLabel, page);
    const createButton = button(createLabel, page);
    const appearance = () => ev(`(() => {
      const controls = [${importButton}, ${createButton}];
      if (controls.some(control => !control)) return null;
      if (document.querySelector('.config-leaf-body')?.getAnimations().some(animation => animation.playState === 'running')) return null;
      return controls.map(control => {
        const style = getComputedStyle(control);
        const rect = control.getBoundingClientRect();
        return {
          disabled: control.disabled, busy: control.getAttribute('aria-busy'), color: style.color, background: style.backgroundColor,
          border: style.borderColor, opacity: style.opacity, x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        };
      });
    })()`);
    const normal = await until(appearance, '导入和新建按钮已就绪');
    const pendingDirectory = Promise.withResolvers();
    directoryChoices.push(pendingDirectory.promise);
    try {
      await click(importButton);
      await until(() => !directoryChoices.length, '直接请求系统选择器');
      // 共享按钮的等待动画在 300ms 后才出现，必须覆盖用户停留在选择器中的情况。
      await delay(450);
      assert.deepEqual(await appearance(), normal, `${importLabel}打开选择器时，两个按钮的样式和位置应保持稳定`);
      directoryChoices.push(null);
      await ev(`(${importButton}).click()`);
      await delay(100);
      assert.equal(directoryChoices.shift(), null, '选择器打开时重复点击不能打开第二次');
    } finally {
      pendingDirectory.resolve(null);
    }
    await delay(60);
    assert.equal(await ev(`!!${element(dialog)}`), false, '取消选目录不打开导入弹窗');
    assert.deepEqual(await appearance(), normal, '取消选择后按钮应保持原样');
  };

  const rolesBefore = await read('/v1/roles');
  const templatesBefore = await read('/v1/dialogue-presets');
  assert.equal(await ev(`!!${button('导入角色包', '.config-status-page')} || !!${button('导入角色卡', '.config-status-page')}`), false);
  await verifyImportButtonLayout('.config-status-page', '导入角色', '新建角色');
  assert.equal(await ev(`!!${button('文件夹', '.config-status-page')}`), false);
  const drop = async (selector, file) => {
    const point = await ev(`(() => {
      const rect = document.querySelector('${selector}').getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    window.webContents.debugger.attach('1.3');
    try {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await window.webContents.debugger.sendCommand('Input.dispatchDragEvent', {
          type, ...point, data: { items: [], files: [file], dragOperationsMask: 1 },
        });
      }
    } finally { window.webContents.debugger.detach(); }
  };
  const loose = process.env.MODULE_IMPORT_LOOSE;
  await drop('.config-status-page', loose);
  await until(() => ev(`document.querySelectorAll('${dialog} .role-import-item').length === 6`), '拖入混合文件夹同时识别角色、世界书和预设');
  const browse = async (name, excerpt) => {
    await click(button(name, dialog + ' .role-import-item'));
    await until(() => ev(`document.querySelector('${dialog} .role-import-reader')?.innerText.includes('${excerpt}')`), '阅读' + name);
    assert.equal(await ev(`document.querySelectorAll('${dialog} fieldset input:checked').length`), 0, '浏览不改动勾选');
  };
  await browse('林舟 · 林舟.json', '借书室');
  await browse('新书甲', '白鹭咖啡馆');
  const filter = element(dialog + ' input[aria-label="筛选预览内容"]');
  await ev(setValue(filter, '补录3'));
  await until(() => ev(`document.querySelectorAll('${dialog} .role-material-preview article section').length === 1`), '世界书按关键词筛选预览条目');
  assert.match(await ev(`document.querySelector('${dialog} .role-material-preview').innerText`), /仅作者可见 · 已停用/);
  await browse('短篇乙', '书桌的位置');
  assert.match(await ev(`document.querySelector('${dialog} .role-import-feedback').innerText`), /仅预览「短篇乙」/);
  assert.equal(await ev(`!!${filter}`), false, '切换材料不保留其他书的筛选');
  const unsupported = path.join(path.dirname(process.env.MODULE_EXPORT_DESTINATION), '不支持.zip');
  fs.writeFileSync(unsupported, '');
  await until(() => ev(`!document.querySelector('${dialog}').getAnimations().some(item => item.playState === 'running')`), '等待导入窗口入场完成');
  const footerTop = () => ev(`Math.round(document.querySelector('${dialog} .ui-dialog-actions').getBoundingClientRect().top)`);
  const top = await footerTop();
  await drop(dialog + ' .role-transfer-body', unsupported);
  await until(() => ev(`document.querySelector('${dialog} .role-import-feedback [role=alert]')?.innerText.includes('不支持')`), '拖错格式在原预览内提示');
  assert.equal(await footerTop(), top, '导入反馈不挤动按钮');
  assert.equal(await ev(`document.querySelector('${dialog} .role-material-preview h3')?.innerText`), '短篇乙');
  await drop(dialog + ' .role-transfer-body', path.join(loose, '新书乙.json'));
  await until(() => ev(`document.querySelector('${dialog} .role-material-preview h3')?.textContent === '新书乙'`), '在预览窗拖入单文件');
  assert.equal(await ev(`document.querySelectorAll('${dialog} fieldset').length`), 1);
  await click(button('取消', dialog));
  await until(() => ev(`!${element(dialog)}`), '取消混合导入');
  const sampleRoot = path.dirname(process.env.MODULE_EXPORT_DESTINATION);
  directoryChoices.push(path.join(sampleRoot, '八模块'));
  await choose('导入角色', '.config-status-page');
  await until(() => ev(`document.querySelectorAll('${dialog} fieldset').length===8`), '八个模块按组预览');
  const countChecked = () => ev(`document.querySelectorAll('${dialog} fieldset input:checked').length`);
  assert.equal(await countChecked(), 4);
  for (const [label, excerpt] of [['记忆', '记得那条船'], ['日记', '傍晚的日记'], ['对话记录', '晚饭见'], ['reference.wav', '参考音频']]) {
    await click(button(label, dialog + ' .role-import-item'));
    await until(() => ev(`document.querySelector('${dialog} .role-import-reader')?.innerText.includes('${excerpt}')`), '阅读' + label);
    if (label !== 'reference.wav') {
      assert.ok(await ev(`document.querySelector('${dialog} .role-import-reader').innerText.includes('2026-12-01')`));
    } else {
      await until(() => ev(`document.querySelector('${dialog} .role-import-reader').innerText.includes('WAV 2.0 秒')`), '语音格式和时长');
      await click(button('试听参考音频', dialog));
      await click(button('暂停试听', dialog));
      await until(() => ev(`!!${button('试听参考音频', dialog)}`), '暂停后可继续试听');
    }
    assert.equal(await countChecked(), 4);
  }
  await click(element(dialog + ' input[aria-label="导入记忆"]'));
  await click(element(dialog + ' input[aria-label="导入reference.wav"]'));
  const changeTarget = element(dialog + ' .role-import-choices select');
  await ev(setValue(changeTarget, roleId));
  await until(async () => (await countChecked()) === 3, '切换到已有角色清除整卡、语音与经历');
  assert.equal(await ev(`document.querySelector('${dialog} input[aria-label="导入书房主人"]').checked`), false);
  for (const label of ['日记', '记忆', '对话记录']) {
    assert.ok(await ev(`document.querySelector('${dialog} input[aria-label="导入${label}"]').matches(':disabled')`));
  }
  window.webContents.debugger.attach('1.3');
  try {
    const cmd = (method, params) => window.webContents.debugger.sendCommand(method, params);
    const press = async (key, code, windowsVirtualKeyCode) => {
      for (const type of ['keyDown', 'keyUp']) {
        await cmd('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode,
          ...(type === 'keyDown' && key === 'Enter' && { text: '\r' }),
        });
      }
    };
    await ev(`(${changeTarget}).focus()`);
    await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
    await until(() => ev(`document.querySelector('${dialog} .ui-list-detail')?.dataset.layout === 'single'`), '材料窄窗');
    await ev(`document.querySelector('${dialog} input[aria-label="导入日常常服"]').focus()`);
    await press(' ', 'Space', 32);
    await until(async () => (await countChecked()) === 2, '空格改变勾选');
    await press('Tab', 'Tab', 9);
    await until(() => ev("document.activeElement.title === '预览日常常服'"), 'Tab 移到名称');
    await press('Enter', 'Enter', 13);
    await until(() => ev(`document.querySelector('${dialog} .role-import-reader img')?.getBoundingClientRect().height > 0`), '回车阅读立绘');
    assert.equal(await countChecked(), 2);
    await preview();
    await until(() => ev(`document.querySelector('${dialog} [aria-label="待导入内容"]')?.getBoundingClientRect().height > 0`), '窄窗进入核对时显示改动清单');
    await press('Escape', 'Escape', 27);
    await until(() => ev(`!${element(dialog)}`), '取消八模块预览');
    await cmd('Emulation.clearDeviceMetricsOverride', {});
  } finally { window.webContents.debugger.detach(); }
  const stages = path.join(sampleRoot, '多阶段材料');
  fs.mkdirSync(stages);
  for (let stage = 1; stage <= 5; stage++) {
    fs.writeFileSync(path.join(stages, `stage${stage}.md`),
      `# 角色指令集：林夏 —— 阶段${stage}：第${stage}幕\n\n## ${stage === 4 ? '行为决策树' : stage === 2 ? '行为规则' : '设定'}\n第${stage}幕的独立设定。\n`);
  }
  directoryChoices.push(stages);
  await choose('导入角色', '.config-status-page');
  const stageContent = `${dialog} .stage-card-preview`;
  const stageText = () => ev(`document.querySelector('${stageContent} .stage-preview-body')?.innerText`);
  const summary = element(`${dialog} textarea`);
  const readStage = async index => {
    const list = `${stageContent} .stage-preview-stages button`;
    const picker = element(`${stageContent} .stage-preview-picker select`);
    if (await ev(`!!(${picker})?.getClientRects().length`)) {
      await ev(setValue(picker, await ev(`(${picker}).options[${index - 1}].value`)));
    } else {
      await click(`document.querySelectorAll('${list}')[${index - 1}]`);
    }
    await until(async () => (await stageText())?.includes(`第${index}幕的独立设定`), '切换阶段正文 ' + index);
  };
  assert.match(await stageText(), /第1幕的独立设定/);
  assert.equal(await ev(`(${summary}).getClientRects().length`), 0, '自动生成的摘要默认收起');
  await readStage(2);
  assert.match(await stageText(), /## 行为规则/);
  await readStage(4);
  assert.equal(await ev(`!!document.querySelector('${stageContent} details[open]')`), true, '没有核心设定时直接显示其他分节');
  await readStage(5);
  assert.doesNotMatch(await stageText(), /第1幕的独立设定/);
  await click(button('编辑设定摘要', dialog));
  await ev(setValue(summary, '手填的摘要'));
  await readStage(3);
  assert.equal(await ev(`(${summary}).value`), '手填的摘要');
  await preview();
  assert.match(await stageText(), /第3幕的独立设定/);
  assert.match(await ev(`document.querySelector('${stageContent} .stage-preview-title').innerText`), /第1幕/);
  await click(button('返回', dialog));
  await until(() => ev(`!!${button('预览导入', dialog)}`), '返回材料选择');
  assert.match(await stageText(), /第3幕的独立设定/);
  assert.equal(await ev(`(${summary}).value`), '手填的摘要');
  await click(button('取消', dialog));
  await until(() => ev(`!${element(dialog)}`), '取消多阶段导入');

  const broken = path.join(sampleRoot, '清单错误');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'manifest.json'), '{broken');
  fs.copyFileSync(path.join(backendDir, 'examples/role-materials/nowadays-files/card/card.json'), path.join(broken, 'card.json'));
  directoryChoices.push(broken);
  await click(button('导入角色', '.config-status-page'));
  await until(() => ev(`document.querySelector('${dialog} .role-import-feedback [role=alert]')?.innerText.includes('manifest.json')`), '文件夹的坏清单在固定反馈区报错');
  assert.equal(await ev(`!!document.querySelector('${dialog} fieldset')`), false, '清单损坏时不扫描散件');
  await choose('更换来源', dialog);
  const cardBox = `[...document.querySelectorAll('${dialog} fieldset')].find(f => f.querySelector('legend')?.textContent.includes('角色卡')).querySelector('input')`;
  await click(cardBox);
  assert.equal(await ev(`document.querySelector('${dialog} textarea').value`), '');
  assert.equal(await ev(`!!${element(stageContent)}`), false, '取消选卡后移除阶段内容');
  assert.equal(await ev(`!!(${summary}).getClientRects().length`), true, '未选卡时直接提供手填设定');
  assert.equal(await ev(`(${button('预览导入', dialog)}).disabled`), true);
  await click(cardBox);
  assert.match(await preview(), /街区手册/);
  await click(`[...document.querySelectorAll('${stageContent} summary')].find(node => node.textContent.includes('示范对白'))`);
  assert.match(await ev(`document.querySelector('${stageContent}').innerText`), /推理，还是散文/);
  await click(`[...document.querySelectorAll('${stageContent} summary')].find(node => node.textContent.includes('开场白'))`);
  assert.match(await ev(`document.querySelector('${stageContent}').innerText`), /今天想找什么书/);
  await click(button('取消', dialog));
  assert.deepEqual(await read('/v1/roles'), rolesBefore);
  assert.deepEqual(await read('/v1/dialogue-presets'), templatesBefore);

  await click(button('新建角色', '.config-status-page'));
  directoryChoices.push(process.env.MODULE_IMPORT_LOOSE);
  await choose('从角色卡或文件夹导入', sheet);
  const cards = `[...document.querySelectorAll('${dialog} fieldset')].find(group=>group.querySelector('legend')?.textContent.includes('角色卡'))`;
  await until(() => ev(`(${cards})?.querySelectorAll('input').length===2`), '分别列出两张角色卡');
  assert.equal(await ev(`(${cards}).querySelectorAll('input:checked').length`), 0);
  for (const name of ['林舟', '江宁']) {
    await click(`[...(${cards}).querySelectorAll('.role-import-item')].find(label=>label.textContent.includes('${name}')).querySelector('input')`);
    assert.equal(await ev(`(${cards}).querySelectorAll('input:checked').length`), 1);
    assert.equal(await ev(`document.querySelector('${dialog} input[maxlength="200"]').value`), name);
  }
  await until(() => ev(`document.querySelector('${stageContent} h3')?.textContent === '江宁'`), '快速换卡只显示最后选中的阶段卡');
  assert.match(await stageText(), /借书室/);
  directoryChoices.push(path.join(backendDir, 'examples/role-materials/nowadays-files'));
  await choose('更换来源', dialog);
  await until(() => ev(`(${cards})?.querySelectorAll('input:checked').length === 1 && document.querySelector('${dialog} input[maxlength="200"]')?.value === '书房主人'`), '更换文件夹后重新识别角色');
  await click(button('取消', dialog));
  await closeSheet();
  assert.deepEqual(await read('/v1/roles'), rolesBefore);

  await click(button('新建角色', '.config-status-page'));
  await choose('从角色卡或文件夹导入', sheet);
  assert.match(await preview(), /书房对话/);
  await click(button('确认创建', dialog));
  const created = await until(async () => (await read('/v1/roles')).items.find(r => r.displayName === '书房主人'), '按包创建角色');
  assert.equal((await read('/v1/roles/' + created.roleId + '/worldbooks')).books[0].name, '街区手册');

  await until(() => ev(`!!document.querySelector('.config-status-poster[data-role="${created.roleId}"]')`), '状态列表已刷新');
  await click(button('角色配置', `.config-status-poster[data-role="${created.roleId}"]`));
  await pickRole(created.roleId);
  await tab('设定');
  for (const action of ['从文件导入阶段', '导入替换角色卡']) {
    if (action === '导入替换角色卡') await expandDisclosure('管理角色卡');
    await click(button(action, editor));
    await until(() => ev(`!!${element('.role-card-import-modal .stage-card-preview')}`), action + '从文件夹预览阶段');
    await click(button('取消', dialog));
    await until(() => ev(`!${element(dialog)}`), '取消阶段导入');
  }
  await pickRole(roleId);
  await tab('世界书');
  const openWorldbookImport = () => click(button('导入世界书', '.config-worldbook-page'));
  await verifyImportButtonLayout('.config-worldbook-page', '导入世界书', '新建世界书');
  await openWorldbookImport();
  await until(() => ev(`!!${button('预览导入', dialog)}`), '选中目录后自动读取世界书');
  assert.equal(await ev(`!!${button('选择文件', dialog)} || !!${button('读取来源', dialog)}`), false);
  const onlyBook = await preview();
  assert.equal(await ev(`document.querySelector('${stageContent}') === null`), true);
  assert.match(onlyBook, /街区手册/);
  assert.doesNotMatch(onlyBook, /书房对话|书房主人/);
  await click(button('确认导入', dialog));
  await until(async () => (await read('/v1/roles/' + roleId + '/worldbooks')).books.length === 1, '当前角色获得一本书');
  directoryChoices.push(process.env.MODULE_IMPORT_LOOSE);
  await readLooseDirectory(openWorldbookImport, '新书乙', '新书甲');
  assert.deepEqual((await read('/v1/roles/' + roleId + '/worldbooks')).books.map(book => book.name).sort(), ['新书乙', '街区手册']);

  const previous = await read('/v1/roles/' + roleId + '/dialogue-preset');
  await tab('预设');
  const presetImport = button('导入预设', '.config-preset-page');
  const openPresetImport = () => click(presetImport);
  await verifyImportButtonLayout('.config-preset-page', '导入预设', '新建预设');

  directoryChoices.push(path.join(backendDir, 'examples/role-materials/nowadays-files/presets'));
  await openPresetImport();
  await until(() => ev(`!!${button('预览导入', dialog)}`), '自动读取选中的单文件目录');
  assert.equal(await ev(`!!${button('选择文件', dialog)} || !!${button('读取来源', dialog)}`), false);
  assert.ok(await ev(`!!${button('更换来源', dialog)}`));
  directoryChoices.push(path.join(backendDir, 'examples/role-materials/nowadays-files/presets/quiet-scene.json'));
  await choose('更换来源', dialog);
  await until(() => ev(`document.querySelector('${dialog} .role-import-source')?.textContent.includes('quiet-scene.json') && document.querySelector('${dialog} .role-material-preview')?.innerText.includes('书桌的位置')`), '预设页直接改选单文件');
  const onlyPreset = await preview();
  assert.match(onlyPreset, /书房对话/);
  assert.doesNotMatch(onlyPreset, /街区手册/);
  await click(button('确认导入', dialog));
  await until(() => ev(`!${button('确认导入', dialog)}`), '预设已入库');
  directoryChoices.push(process.env.MODULE_IMPORT_LOOSE);
  await readLooseDirectory(openPresetImport, '短篇乙', '短篇甲');
  const library = await read('/v1/dialogue-presets');
  assert.match(JSON.stringify(library), /短篇乙/);
  assert.doesNotMatch(JSON.stringify(library), /短篇甲/);
  assert.deepEqual(await read('/v1/roles/' + roleId + '/dialogue-preset'), previous);
}

module.exports = { verifyModuleImports };
