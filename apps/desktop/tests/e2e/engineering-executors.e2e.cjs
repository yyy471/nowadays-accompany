'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { backendDir } = require('../helpers/paths.cjs');
const { configControls, element, setValue } = require('../helpers/config-page-controls.cjs');
const { withDesktop, until } = require('../helpers/live-desktop.cjs');

async function run() {
  const { tsImport } = createRequire(path.join(backendDir, 'package.json'))('tsx/esm/api');
  const { createFixtureWithModel, ScriptedChatModel } = await tsImport(
    pathToFileURL(path.join(backendDir, 'tests/fixtures/conversation-fixture.ts')).href, __filename);
  const fixture = createFixtureWithModel(new ScriptedChatModel([]), {
    disablePresetAssistant: false, presetAssetsDir: path.join(backendDir, 'tests/fixtures'),
  });
  const { app } = fixture;
  try {
    // 两个同协议、同型号成员，只有官方地址支持三种执行器。只读写本机设置，不发模型请求。
    const pool = app.services.engineeringPool;
    const member = (name, baseUrl) => ({
      resourceId: app.services.resources.create({ kind: 'model', name, config: { protocol: 'openai-chat', baseUrl } }).resourceId,
      modelName: 'deepseek-offline', enabled: true,
    });
    const official = member('官方地址', 'https://api.deepseek.com/v1');
    const other = member('普通对话地址', 'https://offline.invalid/v1');
    pool.update({ enabled: false, members: [official, other] });
    const executor = id => pool.settings().executors.find(item => item.id === id);
    assert.equal(executor('codex').enabled, false);
    assert.equal(pool.settings().defaultExecutorId, 'pi');
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    await withDesktop('http://127.0.0.1:' + app.server.address().port, async ({ cmd, ev, wait }) => {
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      const { tab, click } = configControls(ev, until);
      const key = async (code, windowsVirtualKeyCode) => {
        for (const type of ['keyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', {
          type, code, key: code === 'Space' ? ' ' : code, windowsVirtualKeyCode,
          ...(type === 'keyDown' && code === 'Enter' ? { text: '\r' } : {}),
        });
      };
      const press = async (target, code, virtual) => {
        await wait(`(() => {const el=${target};if(!el || el.disabled || el.closest('[inert]'))return false;
          el.focus(); return document.activeElement===el;})()`, '键盘聚焦 ' + target);
        await key(code, virtual);
      };
      const row = id => element('.engineering-executors .ui-disclosure:has([aria-label="启用 ' + executor(id).displayName + '"])');
      const global = element('.engineering-settings [aria-label="启用工程"]');
      const codex = row('codex');
      const select = element('[aria-label="工程执行器"] select');
      await wait("!!document.querySelector('.ui-studio-brand')", '首页');
      await click(element('.ui-page-dock .ui-menu-trigger'));
      await click("[...document.querySelectorAll('.ui-menu-item')].find(item=>item.textContent.includes('设置'))");
      await tab('工程');
      await wait(`${select}?.value==='pi' && ${global}?.getAttribute('aria-checked')==='false'`, '默认 Pi，工程停用');
      await press(global, 'Space', 32);
      await until(() => pool.settings().enabled, '启用工程');
      await press(codex + '.querySelector("[role=switch]")', 'Space', 32);
      await until(() => executor('codex').enabled, '启用 Codex');
      for (const id of ['claude', 'codex']) {
        const panel = row(id);
        await press(panel + '.querySelector(".ui-disclosure-trigger")', 'Enter', 13);
        await wait(`${panel}.dataset.open==='true'`, '展开 ' + id);
        const sources = await ev(`[...${panel}.querySelectorAll('.engineering-auth-row')].map(node=>node.querySelector('[role=switch]')?.getAttribute('aria-label'))`);
        assert.deepEqual(sources, ['官方地址 · deepseek-offline']);
      }
      const beforeFind = pool.settings().revision;
      const find = `[...${codex}.querySelectorAll('button')].find(button=>/查看本机安装|重新查找/.test(button.textContent))`;
      await press(find, 'Enter', 13);
      await wait(`!!${codex}.querySelector('.engineering-program-location select') || ${codex}.innerText.includes('未在常用目录找到')`, '只读查找返回候选或明确空态');
      assert.equal(pool.settings().revision, beforeFind);
      assert.equal(executor('codex').hasCustomPath, false);
      const authSwitch = codex + '.querySelector(".engineering-auth-row [role=switch]")';
      assert.equal(await ev(authSwitch + '.getAttribute("aria-checked")'), 'false');
      await press(authSwitch, 'Space', 32);
      await until(() => executor('codex').compatibleCount === 1, '授权官方地址');
      assert.deepEqual(executor('codex').allowedMembers, [{ resourceId: official.resourceId, modelName: official.modelName }]);
      assert.deepEqual(executor('claude').allowedMembers, []);
      await wait(`!${select}.disabled && ${authSwitch}.getAttribute("aria-checked")==='true'`, '授权写入完毕');
      await press(select, 'Tab', 9);
      assert.equal(await ev('document.activeElement.classList.contains("ui-disclosure-trigger")'), true);
      await ev(setValue(select, 'codex'));
      await until(() => pool.settings().defaultExecutorId === 'codex', '切换默认执行器');
      assert.equal(await ev(codex + '.querySelector("input[type=text]")===null'), true);
      await press(codex + '.querySelector(".engineering-program-location [aria-expanded]")', 'Enter', 13);
      const input = codex + '.querySelector("input[type=text]")';
      await wait(`${select}.value==='codex' && !${input}.disabled && !${input}.closest('[inert]')`, '默认项保存完毕');
      await ev(input + '.focus()');
      await cmd('Input.insertText', { text: 'pending-path' });
      await wait(input + ".value==='pending-path'", '写入尚未保存的程序位置');
      pool.update({ mode: 'round_robin' });
      await wait("document.querySelector('.engineering-settings select').value==='round_robin'", '轮询读到外部更新');
      assert.equal(await ev(input + '.value'), 'pending-path');
      assert.equal(await ev(authSwitch + '.getAttribute("aria-checked")'), 'true');
      // 旧草稿不能借轮询自动取得新版本的写入权。第一次确认仅更新基准。
      const revision = pool.settings().revision;
      const locationButton = text => `[...${codex}.querySelectorAll("button")].find(button=>button.textContent.includes("${text}"))`;
      await press(locationButton('确认最新配置'), 'Enter', 13);
      await wait(`!!${locationButton('保存位置')}`, '已核对新版本，仍需显式保存位置');
      assert.equal(pool.settings().revision, revision);
      assert.equal(executor('codex').hasCustomPath, false);
      assert.equal(await ev(input + '.value'), 'pending-path');
      for (const [theme, preset] of [['白昼来信', 'daylight'], ['晚风电台', 'nightwave']]) {
        await click(`[...document.querySelectorAll('.ui-theme-switcher button')].find(button=>button.textContent.includes('${theme}'))`);
        await wait(`document.documentElement.dataset.uiPreset==='${preset}' && !document.querySelector('html[data-theme-scene]') &&
          !document.documentElement.hasAttribute('data-switching')`, theme);
        for (const [width, height] of [[1440, 840], [1280, 800], [720, 540]]) {
          await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          await wait(`innerWidth===${width} && ${authSwitch}?.getClientRects().length>0`, theme + width);
          await ev('document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))))');
          const parallel = await ev(`(() => {
            const [pool, executors] = [...document.querySelectorAll('.engineering-column')].map(el => el.getBoundingClientRect());
            return executors.left >= pool.right && Math.abs(pool.top - executors.top) < 1;
          })()`);
          assert.equal(parallel, width >= 1280, '工程池与执行器宽窗并排、窄窗顺排');
          const overflow = await ev(`[...document.querySelectorAll('.config-leaf-body,.engineering-settings,.engineering-executors,.engineering-executor-options')]
            .filter(node=>node.clientWidth>0).map(node=>node.scrollWidth-node.clientWidth)`);
          assert.ok(overflow.length >= 4 && Math.max(...overflow) <= 1, theme + width + ' 横向溢出 ' + overflow);
        }
      }
      const manual = codex + '.querySelector(".engineering-program-location [aria-expanded]")';
      await press(manual, 'Enter', 13);
      await wait(`${input}===null && ${codex}.innerText.includes("有未保存的位置")`, '收起草稿后提示未保存状态');
      await press(locationButton('放弃未保存的位置'), 'Enter', 13);
      await press(manual, 'Enter', 13);
      await wait(`${input}?.value===''`, '放弃草稿后清空路径');
      assert.equal(pool.settings().revision, revision);
      await tab('模型服务');
      await tab('工程');
      await wait(`${select}?.value==='codex' && ${authSwitch}?.getAttribute("aria-checked")==='true'`, '重新打开后读回默认项与授权');
      assert.equal(await ev(input + '===null'), true);
      await press(codex + '.querySelector(".ui-disclosure-trigger")', 'Enter', 13);
      await press(codex + '.querySelector(".engineering-program-location [aria-expanded]")', 'Enter', 13);
      assert.equal(await ev(input + '.value'), '');
      await ev("window.realFetch=window.fetch;window.fetch=(url,init)=>String(url).endsWith('/resources/" + official.resourceId + "/models') ? Promise.resolve(Response.json({models:['deepseek-updated']})) : realFetch(url,init)");
      await press(element('.engineering-pool-list li button[aria-label^=编辑]'), 'Enter', 13);
      await wait("document.querySelector('#engineering-model-name')?.value==='deepseek-offline'", '编辑原成员');
      await click("[...document.querySelectorAll('button')].find(b=>b.textContent==='读取模型列表' && b.getClientRects().length)");
      await wait("document.body.innerText.includes('已读取 1 个候选')", '读取当前服务候选');
      await press(element('#engineering-model-name'), 'ArrowDown', 40);
      await key('Enter', 13);
      await wait("document.querySelector('#engineering-model-name').value==='deepseek-updated'", '键盘选择候选');
      await click("[...document.querySelectorAll('.config-sheet button')].find(b=>b.textContent.trim()==='保存' && b.getClientRects().length)");
      await until(() => pool.settings().members[0].modelName==='deepseek-updated', '原位置保存');
      assert.deepEqual(executor('codex').allowedMembers, [{ resourceId: official.resourceId, modelName: 'deepseek-updated' }]);
      assert.deepEqual(executor('claude').allowedMembers, []);
      assert.equal(pool.settings().members[1].resourceId, other.resourceId);

      // 从工程增补服务时，应返回原分区供确认，不能顺带写入模型池和执行器授权。
      await wait("!document.querySelector('.config-sheet')", '关闭编辑纸笺');
      const beforeAdd = pool.settings().revision;
      await click("[...document.querySelectorAll('.engineering-pool-actions button')].find(button => button.textContent === '添加模型服务')");
      await wait("document.querySelector('.config-sheet h3')?.textContent === '添加工程模型服务'", '打开模型服务');
      await ev(setValue(element('.config-sheet input[aria-label="服务地址"]'), 'https://engineering.invalid/v1'));
      await ev(setValue(element('.config-sheet input[role=combobox]'), 'offline-helper'));
      await wait("document.querySelector('.config-sheet input[aria-label=模型服务名称]')?.value === 'engineering.invalid'", '服务名称取自地址');
      await click(element('.config-sheet .config-save-btn'));
      await wait("document.querySelector('.config-sheet h3')?.textContent === '添加工程模型' && document.querySelector('#engineering-model-name')?.value === 'offline-helper'", '还原工程新增表单和型号');
      assert.equal(await ev("document.querySelector('.config-sheet select option:checked')?.textContent"), 'engineering.invalid');
      assert.equal(pool.settings().revision, beforeAdd);
      await key('Escape', 27);
      await wait("!document.querySelector('.config-sheet')", '取消预填内容无需放弃修改');
      assert.equal(pool.settings().revision, beforeAdd);
    });
  } finally { await fixture.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
