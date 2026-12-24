'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { backendDir, repoRoot } = require('../helpers/paths.cjs');
const { configControls, element, setValue, waitConfigIdle } = require('../helpers/config-page-controls.cjs');
const { withDesktop, until } = require('../helpers/live-desktop.cjs');

async function run() {
  const { tsImport } = createRequire(path.join(backendDir, 'package.json'))('tsx/esm/api');
  const { createFixture } = await tsImport(
    pathToFileURL(path.join(backendDir, 'tests/fixtures/conversation-fixture.ts')).href, __filename);
  const fixture = createFixture([]);
  const { app, roleId } = fixture;
  try {
    const other = app.services.roles.createRole({ displayName: '另一位', definition: { text: '陆离' } });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    await withDesktop('http://127.0.0.1:' + app.server.address().port, async ({ cmd, ev, wait }) => {
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      const { tab, click, pickRole, openSheet } = configControls(ev, until);
      const key = async (key, windowsVirtualKeyCode) => {
        for (const type of ['keyDown', 'keyUp']) {
          await cmd('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode,
            ...(key === 'Enter' && type === 'keyDown' && { text: '\r' }) });
        }
      };
      const go = async label => {
        await click(element('.ui-page-dock .ui-menu-trigger'));
        await click(`[...document.querySelectorAll('.ui-menu-item')].find(item=>item.textContent.trim()===${JSON.stringify(label)})`);
      };
      const globalEditor = '.config-profile-editor';
      const globalName = element(globalEditor + ' input');
      const globalPersona = element(globalEditor + ' textarea');
      const globalSave = `[...document.querySelectorAll('${globalEditor} .config-profile-actions button')].find(el=>/^保存/.test(el.textContent.trim()))`;
      const globalRefresh = `[...document.querySelectorAll('${globalEditor} .config-profile-actions button')].find(el=>el.textContent.trim()==='刷新最新资料')`;
      const roleEdit = element('[aria-label="编辑我的身份"]');
      const field = selector => element('.config-sheet-body ' + selector);
      const name = field('input'), persona = field('textarea'), source = field('select');
      const knowledge = "document.querySelectorAll('.config-sheet-body select')[1]";
      const save = async () => {
        await click(element('.config-sheet .config-save-btn'));
        await waitConfigIdle(ev, until, false);
      };
      async function theme(name) {
        await click(element('.ui-theme-switcher [data-theme-choice="' + name + '"]'));
        await wait(`document.querySelector('.config-workspace')?.dataset.uiPreset==='${name}' && !document.querySelector('html[data-theme-scene]')`, '主题');
      }
      async function layout() {
        for (const [width, height] of [[1440, 840], [1280, 800], [720, 540]]) {
          await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          await wait('innerWidth===' + width, '切换窗口');
          await ev('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
          const overflow = await ev(`[...document.querySelectorAll('.config-leaf-body,.config-sheet,.config-sheet-body,.config-sheet-foot,.config-tabs button strong')]
            .filter(el=>el.getClientRects().length && (el.scrollWidth > el.clientWidth+1 || el.getBoundingClientRect().bottom>innerHeight+1))
            .map(el=>[el.className || el.textContent, el.clientWidth, el.scrollWidth, el.getBoundingClientRect().bottom])`);
          if (overflow.length || process.env.NOWADAYS_PROFILE_SCREENSHOTS) {
            const tag = await ev("document.querySelector('.config-workspace').dataset.uiPreset+'-'+document.querySelector('.config-book').dataset.layout+(document.querySelector('.config-sheet')?'':'-page')");
            const shot = await cmd('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(path.join(repoRoot, 'test-results', 'user-profile-' + tag + '-' + width + '.png'), Buffer.from(shot.data, 'base64'));
          }
          assert.deepEqual(overflow, [], '检查窗口 ' + width + '×' + height);
        }
      }
      await wait("!!document.querySelector('.ui-studio-brand')", '首页');
      await go('设置');
      await tab('我的资料');
      for (const preset of ['nightwave', 'daylight']) {
        await theme(preset);
        await wait(`!!${globalName} && !!${globalPersona} && !document.querySelector('.config-sheet')`, '全局直接可编辑');
        await layout();
        await ev(globalName + '.focus()');
        await wait('document.activeElement===' + globalName, '称呼获得焦点');
        await key('Tab', 9);
        await wait('document.activeElement===' + globalPersona, '设定获得焦点');
      }
      await ev(setValue(globalName, '林远'));
      await ev(setValue(globalPersona, '在海边生活。\n收藏地图。'));
      await wait(`!${globalSave}?.disabled`, '全局保存按钮可用');
      await click(globalSave);
      await wait(`document.querySelector('${globalEditor} [role="status"]')?.textContent.includes('已保存')`, '全局保存成功');
      assert.deepEqual(app.services.roles.globalUserProfile().profile, { callName: '林远', persona: '在海边生活。\n收藏地图。' });
      await ev(setValue(globalName, '草稿'));
      app.services.roles.globalUserProfile({ expectedRevision: 1, profile: { callName: '新称呼', persona: '' } });
      await click(globalSave);
      await wait(`document.querySelector('${globalEditor} .config-sheet-error')?.innerText.includes('刷新最新资料')`, '全局版本冲突');
      assert.equal(await ev(globalName + '.value'), '草稿');
      await click(globalRefresh);
      await wait(`${globalName}?.value==='新称呼'`, '刷新后读取最新全局资料');
      await go('角色配置');
      await pickRole(roleId);
      await tab('设定');
      await wait('!!' + roleEdit, '角色入口');
      await layout();
      await openSheet(roleEdit, '编辑我的身份');
      assert.equal(await ev(source + '.value'), 'global');
      assert.equal(await ev(knowledge + '.value'), 'natural');
      await ev(setValue(source, 'custom'));
      await ev(setValue(knowledge, 'known'));
      await ev(setValue(name, '沈公子'));
      await ev(setValue(persona, '来自书院。'));
      await layout();
      await key('Escape', 27);
      await wait("!!document.querySelector('.config-sheet-confirm')", '未保存提醒');
      await click(element('.config-sheet-confirm [data-sheet-focus]'));
      assert.equal(await ev(name + '.value'), '沈公子');
      await save();
      assert.deepEqual(app.roleAccess.userProfile(roleId), { userCallName: '沈公子', userPersona: '来自书院。' });
      await wait(`${roleEdit}.closest('.config-sum').innerText.includes('预先知晓')`, '摘要显示知情范围');
      await theme('nightwave');
      await layout();
      await openSheet(roleEdit, '编辑我的身份');
      await layout();
      await key('Escape', 27);
      await waitConfigIdle(ev, until, false);
      await pickRole(other.roleId);
      await openSheet(roleEdit, '编辑我的身份');
      assert.equal(await ev(source + '.value'), 'global');
      assert.equal(await ev(knowledge + '.value'), 'natural');
      await ev(setValue(source, 'off'));
      await wait('!' + knowledge + ' && !' + name, '关闭后隐藏知情范围和资料');
      await save();
      assert.deepEqual(app.roleAccess.userProfile(other.roleId), { userCallName: '你' });
      await pickRole(roleId);
      await openSheet(roleEdit, '编辑我的身份');
      assert.equal(await ev(name + '.value'), '沈公子');
      assert.equal(await ev(knowledge + '.value'), 'known');
      await key('Escape', 27);
      await waitConfigIdle(ev, until, false);
    });
  } finally { await fixture.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
