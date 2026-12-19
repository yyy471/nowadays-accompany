'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { backendDir } = require('./paths.cjs');
const { until } = require('./live-desktop.cjs');
const { button, element, sheet, configControls } = require('./config-page-controls.cjs');

async function verifyOutfitImports(window, ev, directoryChoices) {
  const { click, tab } = configControls(ev, until);
  const dialog = '.ui-modal-panel[aria-modal="true"]:not([inert])';
  const roleId = process.env.MODULE_EXPORT_ROLE;
  const sample = path.join(backendDir, 'examples/role-materials/nowadays-files');
  const image = path.join(sample, 'outfits/everyday/home.webp');
  const fixtureRoot = path.dirname(process.env.MODULE_EXPORT_DESTINATION);
  const independent = path.join(fixtureRoot, 'independent');
  const legacy = path.join(fixtureRoot, 'legacy');
  fs.mkdirSync(independent);
  fs.copyFileSync(image, path.join(independent, 'home.webp'));
  fs.writeFileSync(path.join(independent, 'outfit.json'), JSON.stringify({
    name: '独立服饰', home: 'home.webp', sprites: [],
  }));
  fs.mkdirSync(path.join(legacy, 'standees', '旧素材服饰'), { recursive: true });
  fs.copyFileSync(image, path.join(legacy, 'standees', '旧素材服饰', 'home.webp'));
  fs.mkdirSync(path.join(legacy, 'standees', '不导入的服饰'), { recursive: true });
  fs.copyFileSync(image, path.join(legacy, 'standees', '不导入的服饰', 'home.webp'));
  for (let index = 0; index < 24; index++) {
    const folder = path.join(legacy, 'standees', String(index).padStart(2, '0'));
    fs.mkdirSync(folder);
    fs.copyFileSync(image, path.join(folder, 'home.webp'));
  }

  async function read() {
    const response = await fetch(process.env.NOWADAYS_BACKEND_URL + '/v1/roles/' + roleId + '/appearance/outfits', {
      headers: { 'X-Nowadays-Host-Token': process.env.NOWADAYS_HOST_TOKEN },
    });
    assert.equal(response.status, 200);
    return (await response.json()).items;
  }

  window.webContents.debugger.attach('1.3');
  try {
    const cmd = (method, params) => window.webContents.debugger.sendCommand(method, params);
    const setFiles = async (selector, files) => {
      const { root } = await cmd('DOM.getDocument');
      const { nodeId } = await cmd('DOM.querySelector', { nodeId: root.nodeId, selector });
      assert.ok(nodeId, selector);
      await cmd('DOM.setFileInputFiles', { nodeId, files });
    };
    await cmd('Page.setInterceptFileChooserDialog', { enabled: true });
    const add = async directory => {
      directoryChoices.push(directory);
      await click(element('.nd-appearance .config-outfit-new'));
      await until(() => !directoryChoices.length, '外观使用统一选择器');
    };

    await tab('外观');
    for (const [directory, name] of [[sample, '日常常服'], [path.join(independent, 'outfit.json'), '独立服饰']]) {
      await add(directory);
      await until(() => ev(`document.querySelector('${dialog} .role-material-preview img')?.naturalWidth > 0`), '服饰缩略图');
      await click(button('预览导入', dialog));
      const preview = await until(() => ev(`document.querySelector('${dialog} [aria-label="待导入内容"]')?.innerText`), '服饰导入预览');
      assert.ok(preview.includes(name));
      assert.doesNotMatch(preview, /街区手册|书房对话|书房主人/);
      assert.ok(!(await read()).some(outfit => outfit.name === name));
      await click(button('确认导入', dialog));
      await until(() => ev(`!document.querySelector('${dialog}')`), '服饰导入已确认');
      assert.ok((await read()).find(outfit => outfit.name === name)?.home);
    }

    await add(legacy);
    await until(() => ev("document.querySelectorAll('.nd-import .nd-import-item').length === 24"), '大目录只挂载当前页');
    await until(() => ev("document.querySelector('.nd-import-thumb img')?.naturalWidth > 0"), '旧目录缩略图按需加载');
    await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
    await until(() => ev("document.querySelector('.nd-import .ui-list-detail')?.dataset.layout === 'single'"), '窄窗分屏浏览');
    await click(element('.nd-import-item .role-import-item button'));
    await until(() => ev("document.querySelector('.nd-import .role-import-reader img')?.naturalWidth > 0"), '浏览立绘');
    await click(button('返回清单', '.nd-import'));
    await until(() => ev("document.activeElement.title.includes('查看立绘')"), '回到原来浏览的套装');
    assert.equal(await ev("document.querySelectorAll('.nd-import-item input[type=checkbox]:checked').length"), 24);
    await cmd('Emulation.clearDeviceMetricsOverride', {});
    await click(element('.nd-import-summary input[type=checkbox]'));
    await click(button('下一页', '.nd-import-pages'));
    await click(element('.nd-import input[aria-label="导入旧素材服饰"]'));
    await click(button('上一页', '.nd-import-pages'));
    assert.equal(await ev("document.querySelectorAll('.nd-import-item input[type=checkbox]:checked').length"), 0);
    await click(button('下一页', '.nd-import-pages'));
    assert.equal(await ev("document.querySelector('.nd-import input[aria-label=导入旧素材服饰]').checked"), true);
    await click(button('确认导入 1 套', '.nd-import'));
    const imported = await until(async () => (await read()).find(outfit => outfit.name === '旧素材服饰'), '旧目录服饰已写入');
    assert.deepEqual((await read()).map(item => item.name).sort(), ['独立服饰', '日常常服', '旧素材服饰'].sort(), '未勾选的套装不能入库');
    await click(element(`.nd-appearance button[data-edit="${imported.outfitId}"]`));
    await click(button('添加表情图（可选）', sheet));
    await setFiles(sheet + ' input[type=file]:first-of-type', [image]);
    const withSprite = await until(async () => (await read()).find(outfit => outfit.outfitId === imported.outfitId && outfit.sprites.length === 1), '单张差分归入当前服饰');
    assert.equal(withSprite.home.assetId, imported.home.assetId);
  } finally {
    window.webContents.debugger.detach();
  }
}

module.exports = { verifyOutfitImports };
