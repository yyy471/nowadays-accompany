'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { until } = require('./live-desktop.cjs');
const { button, element, setValue, sheet, configControls } = require('./config-page-controls.cjs');
const { backendDir } = require('./paths.cjs');

// 在同一安装中打开同一份样包，检查各入口传递的角色与模块范围。
async function verifyModuleImports(ev, { directoryChoices }) {
  const { click, pickRole, tab } = configControls(ev, until);
  const dialog = '.ui-modal-panel[aria-modal="true"]:not([inert])';
  const roleId = process.env.MODULE_EXPORT_ROLE;
  const read = async route => {
    const response = await fetch(process.env.NOWADAYS_BACKEND_URL + route, {
      headers: { 'X-Nowadays-Host-Token': process.env.NOWADAYS_HOST_TOKEN },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const choose = async (label = '选择目录') => {
    await click(button(label, dialog));
    await until(() => ev(`!!${button('预览导入', dialog)}`), '识别导入来源');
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
    const choices = dialog + ' fieldset label';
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
  const verifyDirectoryButtonLayout = async (page, importLabel, createLabel) => {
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
      await until(() => !directoryChoices.length, '直接请求原生目录选择器');
      // 共享按钮的等待动画在 300ms 后才出现，必须覆盖用户停留在选择器中的情况。
      await delay(450);
      assert.deepEqual(await appearance(), normal, `${importLabel}打开目录选择时，两个按钮的样式和位置应保持稳定`);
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
  await click(button('导入角色包', '.config-status-page'));
  await choose();
  const cardBox = `[...document.querySelectorAll('${dialog} fieldset')].find(f => f.querySelector('legend')?.textContent.includes('角色卡')).querySelector('input')`;
  await click(cardBox);
  assert.equal(await ev(`document.querySelector('${dialog} textarea').value`), '');
  assert.equal(await ev(`(${button('预览导入', dialog)}).disabled`), true);
  await click(cardBox);
  assert.match(await preview(), /街区手册/);
  const stageContent = `${dialog} .stage-card-preview`;
  await click(`[...document.querySelectorAll('${stageContent} summary')].find(node => node.textContent.includes('示范对白'))`);
  assert.match(await ev(`document.querySelector('${stageContent}').innerText`), /推理，还是散文/);
  await click(`[...document.querySelectorAll('${stageContent} summary')].find(node => node.textContent.includes('开场白'))`);
  assert.match(await ev(`document.querySelector('${stageContent}').innerText`), /今天想找什么书/);
  await click(button('取消', dialog));
  assert.deepEqual(await read('/v1/roles'), rolesBefore);
  assert.deepEqual(await read('/v1/dialogue-presets'), templatesBefore);

  await click(button('新建角色', '.config-status-page'));
  await click(button('从文件或目录导入', sheet));
  await ev(setValue(element(dialog + ' input'), process.env.MODULE_IMPORT_LOOSE));
  await click(button('读取来源', dialog));
  const cards = `[...document.querySelectorAll('${dialog} fieldset')].find(group=>group.querySelector('legend')?.textContent.includes('角色卡'))`;
  await until(() => ev(`(${cards})?.querySelectorAll('input').length===2`), '分别列出两张角色卡');
  assert.equal(await ev(`(${cards}).querySelectorAll('input:checked').length`), 0);
  for (const name of ['林舟', '江宁']) {
    await click(`[...(${cards}).querySelectorAll('label')].find(label=>label.textContent.includes('${name}')).querySelector('input')`);
    assert.equal(await ev(`(${cards}).querySelectorAll('input:checked').length`), 1);
    assert.equal(await ev(`document.querySelector('${dialog} input[maxlength="200"]').value`), name);
  }
  await click(button('取消', dialog));
  await closeSheet();
  assert.deepEqual(await read('/v1/roles'), rolesBefore);

  await click(button('新建角色', '.config-status-page'));
  await click(button('从文件或目录导入', sheet));
  await choose();
  assert.match(await preview(), /书房对话/);
  await click(button('确认创建', dialog));
  const created = await until(async () => (await read('/v1/roles')).items.find(r => r.displayName === '书房主人'), '按包创建角色');
  assert.equal((await read('/v1/roles/' + created.roleId + '/worldbooks')).books[0].name, '街区手册');

  await until(() => ev(`!!document.querySelector('.config-status-poster[data-role="${created.roleId}"]')`), '状态列表已刷新');
  await click(button('角色配置', `.config-status-poster[data-role="${roleId}"]`));
  await pickRole(roleId);
  await tab('世界书');
  const openWorldbookImport = () => click(button('导入世界书', '.config-worldbook-page'));
  await verifyDirectoryButtonLayout('.config-worldbook-page', '导入世界书', '新建世界书');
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
  await verifyDirectoryButtonLayout('.config-preset-page', '导入预设', '新建预设');

  directoryChoices.push(path.join(backendDir, 'examples/role-materials/nowadays-files/presets'));
  await openPresetImport();
  await until(() => ev(`!!${button('预览导入', dialog)}`), '自动读取选中的单文件目录');
  assert.equal(await ev(`!!${button('选择文件', dialog)} || !!${button('读取来源', dialog)}`), false);
  assert.ok(await ev(`!!${button('更换目录', dialog)}`));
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
