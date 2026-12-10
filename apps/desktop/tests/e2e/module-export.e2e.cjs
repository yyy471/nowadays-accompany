'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { repoRoot, backendDir } = require('../helpers/paths.cjs');
const { until } = require('../helpers/live-desktop.cjs');
const { button, configControls } = require('../helpers/config-page-controls.cjs');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');

// 仅替代原生目录选择器的人工选择，窗口、预加载 IPC、后端和文件写入均使用实际实现。
async function desktopSession() {
  const { app, BrowserWindow, dialog } = require('electron');
  const destination = process.env.MODULE_EXPORT_DESTINATION;
  const directoryChoices = [];
  let picks = 0;
  dialog.showOpenDialog = async (_window, options) => {
    if (!options.properties.includes('createDirectory')) {
      const sample = path.join(backendDir, 'examples/role-materials/nowadays-files');
      if (directoryChoices.length) {
        assert.deepEqual(options.properties, ['openDirectory']);
        const selected = await directoryChoices.shift();
        return selected === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [selected] };
      }
      return { canceled: false, filePaths: [options.properties.includes('openDirectory')
        ? sample : path.join(sample, 'presets', 'quiet-scene.json')] };
    }
    assert.ok(options.properties.includes('openDirectory'));
    picks++;
    return picks === 1 ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [destination] };
  };
  require('../../electron/main.cjs');
  await app.whenReady();
  const window = await until(() => BrowserWindow.getAllWindows()[0], '主窗口');
  const ev = expression => window.webContents.executeJavaScript(expression);
  const wait = (expression, label) => until(() => ev(expression), label);
  const { click } = configControls(ev, until);
  try {
    await click("document.querySelector('.ui-menu-trigger:not([aria-expanded=true])')");
    await click(button('设置', '.ui-menu-panel:not([inert])'));
    await click("[...document.querySelectorAll('.config-tabs button')].find(b=>b.querySelector('strong')?.textContent.includes('角色'))");
    const poster = `.config-status-poster[data-role="${process.env.MODULE_EXPORT_ROLE}"]`;
    await click(button('导出', poster));
    const modal = '[role=dialog]';
    const boxes = 'document.querySelectorAll(\'[role=dialog] input[type=checkbox]\')';
    await wait(`${boxes}.length===8`, '导出模块');
    const defaults = await ev(`[...${boxes}].filter(c=>c.checked).map(c=>c.labels[0].textContent.trim())`);
    assert.equal(defaults.length, 4);
    for (const name of ['角色卡', '世界书', '预设', '服']) assert.ok(defaults.some(value => value.includes(name)), name);
    await ev(`[...${boxes}].filter(c=>c.checked).forEach(c=>c.click())`);
    assert.equal(await ev(`${button('导出', modal)}.disabled`), true);
    await click(`[...${boxes}].find(c=>c.labels[0].textContent.includes('记忆'))`);
    await click(button('导出', modal));
    await wait("document.querySelector('[role=dialog]')?.innerText.includes('manifest.json')", '确认前预览');
    assert.equal(picks, 0);
    assert.deepEqual(fs.readdirSync(destination), []);
    await click(button('返回', modal));
    await wait(`[...${boxes}].filter(c=>c.checked).length===1`, '返回保留选择');
    await click(button('导出', modal));
    await click(button('确认导出', modal));
    await until(() => picks === 1, '取消保存');
    assert.deepEqual(fs.readdirSync(destination), []);
    await click(button('确认导出', modal));
    const manifest = path.join(destination, 'nowadays-files', 'manifest.json');
    await until(() => fs.existsSync(manifest), '确认后写出');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')).modules, { memory: null });
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), ['manifest.json']);
    assert.equal(picks, 2);
    await require('../helpers/module-import-checks.cjs').verifyModuleImports(ev, { directoryChoices });
    await require('../helpers/outfit-import-checks.cjs').verifyOutfitImports(window, ev);
    console.log('DL243_ELECTRON_VERIFIED');
  } catch (error) {
    console.error((await ev('document.body.innerText')).slice(-1500));
    throw error;
  }
  app.exit(0);
}

async function run() {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'nd-module-export-'));
  const token = randomBytes(32).toString('hex');
  const data = path.join(temp.path, 'source');
  const empty = path.join(temp.path, 'empty-presets');
  const destination = path.join(temp.path, 'exports');
  fs.mkdirSync(empty);
  fs.mkdirSync(destination);
  const loose = path.join(temp.path, 'materials');
  fs.mkdirSync(loose);
  const sample = path.join(backendDir, 'examples/role-materials/nowadays-files');
  for (const name of ['林舟', '江宁']) {
    const card = JSON.parse(fs.readFileSync(path.join(sample, 'card/card.json'), 'utf8'));
    card.name = name;
    fs.writeFileSync(path.join(loose, name + '.json'), JSON.stringify(card));
  }
  for (const name of ['新书甲', '新书乙']) {
    const book = JSON.parse(fs.readFileSync(path.join(sample, 'worldbooks/district.json'), 'utf8'));
    book.book.name = name;
    fs.writeFileSync(path.join(loose, name + '.json'), JSON.stringify(book));
  }
  for (const name of ['短篇甲', '短篇乙']) {
    const preset = JSON.parse(fs.readFileSync(path.join(sample, 'presets/quiet-scene.json'), 'utf8'));
    preset.name = name;
    fs.writeFileSync(path.join(loose, name + '.json'), JSON.stringify(preset));
  }
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', '--app-root', data, '--port', '0',
    '--preset-assets-dir', empty], { cwd: backendDir, env: { ...process.env, NOWADAYS_HOST_TOKEN: token }, windowsHide: true });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  const closed = once(server, 'close');
  try {
    const port = await until(() => /"event":"listening","host":"[^"]+","port":(\d+)/.exec(log)?.[1], '离线后端');
    const base = 'http://127.0.0.1:' + port;
    const headers = { 'X-Nowadays-Host-Token': token, 'content-type': 'application/json' };
    const created = await fetch(base + '/v1/roles', { method: 'POST', headers, body: JSON.stringify({
      displayName: '模块验收', definition: { text: '整理书架。' }
    }) });
    assert.equal(created.ok, true, created.statusText);
    const { roleId } = await created.json();
    const resumed = await fetch(base + '/v1/roles/' + roleId + '/activity/resume', { method: 'POST', headers });
    assert.equal(resumed.ok, true, resumed.statusText);
    const env = { ...process.env, NOWADAYS_BACKEND_URL: base, NOWADAYS_SKIP_ROLE_PICKER: '1',
      NOWADAYS_HOST_TOKEN: token, NOWADAYS_APP_ROOT: path.join(temp.path, 'desktop'),
      MODULE_EXPORT_ROLE: roleId, MODULE_EXPORT_DESTINATION: destination, MODULE_IMPORT_LOOSE: loose };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronExecutable({ repoRoot }), ['--no-sandbox', '--user-data-dir=' + path.join(temp.path, 'profile'),
      __filename], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdout.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 90000);
    try {
      const [code] = await once(child, 'close');
      assert.equal(code, 0, output.slice(-4500));
      assert.match(output, /DL243_ELECTRON_VERIFIED/);
      console.log('DL243_ELECTRON_VERIFIED');
    } finally { clearTimeout(timer); }
  } finally {
    server.kill();
    await closed;
  }
}

(process.versions.electron ? desktopSession() : run()).catch(error => {
  console.error(error);
  if (process.versions.electron) require('electron').app.exit(1);
  else process.exitCode = 1;
});
