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
  require('../../electron/import-picker.cjs').select = async () => {
    const selected = directoryChoices.length ? await directoryChoices.shift() : path.join(backendDir, 'examples/role-materials/nowadays-files');
    return selected === null ? [] : [selected];
  };
  dialog.showOpenDialog = async (_window, options) => {
    assert.ok(options.properties.includes('createDirectory'));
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
    // 导入检查会短暂连接调试器做拖放，直接在测试窗口保持前台动画与计时。
    window.webContents.setBackgroundThrottling(false);
    await wait("document.visibilityState === 'visible' && !document.hidden", '导出窗口前台可见');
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
    assert.equal(await ev(`${button('预览导出内容', modal)}.disabled`), true);
    await click(`[...${boxes}].find(c=>c.labels[0].textContent.includes('记忆'))`);
    await click(button('预览导出内容', modal));
    await wait("document.querySelector('[role=dialog] [aria-label=\"本次导出的模块摘要\"]')?.innerText.includes('记忆')", '模块摘要可见');
    await click(button('查看导出文件明细', modal));
    await wait("document.querySelector('[role=dialog]')?.innerText.includes('manifest.json')", '展开后确认前预览文件明细');
    assert.equal(picks, 0);
    assert.deepEqual(fs.readdirSync(destination), []);
    await click(button('返回', modal));
    await wait(`[...${boxes}].filter(c=>c.checked).length===1`, '返回保留选择');
    await click(button('预览导出内容', modal));
    await click(button('选择位置并导出', modal));
    await until(() => picks === 1, '取消保存');
    assert.deepEqual(fs.readdirSync(destination), []);
    await click(button('选择位置并导出', modal));
    const manifest = path.join(destination, 'nowadays-files', 'manifest.json');
    await until(() => fs.existsSync(manifest), '确认后写出');
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')).modules, { memory: null });
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), ['manifest.json']);
    assert.equal(picks, 2);
    await require('../helpers/module-import-checks.cjs').verifyModuleImports(ev, { directoryChoices, window });
    await require('../helpers/outfit-import-checks.cjs').verifyOutfitImports(window, ev, directoryChoices);
    console.log('DL243_ELECTRON_VERIFIED');
  } catch (error) {
    console.error((await ev('document.body.innerText')).slice(-1500));
    throw error;
  }
  app.exit(0);
}

function writeCompleteSample(sample, complete) {
  fs.cpSync(sample, complete, { recursive: true });
  const declaration = path.join(complete, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(declaration, 'utf8'));
  const records = {
    memory: { id: 'm', title: '码头', summary: '记得那条船', date: '2026-12-01' },
    diaries: { id: 'd', date: '2026-12-01', content: '傍晚的日记' },
    conversations: { id: 'c', windowId: 'scene', sequence: 1, sender: 'user', channel: 'scene',
      createdAt: '2026-12-01T10:01:00+08:00', content: '晚饭见' },
  };
  for (const [key, row] of Object.entries(records)) {
    fs.mkdirSync(path.join(complete, key));
    manifest.modules[key] = key + '/records.json';
    fs.writeFileSync(path.join(complete, key, 'records.json'), JSON.stringify([row]));
  }
  fs.mkdirSync(path.join(complete, 'voice'));
  manifest.modules.voice = 'voice/reference.wav';
  // 两秒静音，核对播放器元数据与播放状态，不需要外部服务或实际语音。
  const wav = Buffer.alloc(44 + 2 * 24000 * 2);
  wav.write('524946460000000057415645666d74201000000001000100c05d000080bb00000200100064617461', 'hex');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  fs.writeFileSync(path.join(complete, manifest.modules.voice), wav);
  fs.writeFileSync(declaration, JSON.stringify(manifest));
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
  writeCompleteSample(sample, path.join(temp.path, '八模块'));
  for (const name of ['林舟', '江宁']) {
    const card = JSON.parse(fs.readFileSync(path.join(sample, 'card/card.json'), 'utf8'));
    card.name = name;
    fs.writeFileSync(path.join(loose, name + '.json'), JSON.stringify(card));
  }
  for (const name of ['新书甲', '新书乙']) {
    const book = JSON.parse(fs.readFileSync(path.join(sample, 'worldbooks/district.json'), 'utf8'));
    book.book.name = name;
    if (name === '新书甲') {
      for (let i = 1; i <= 6; i++) book.book.entries.push({
        title: '街区补录' + i, keywords: ['补录' + i], content: '街区的第' + i + '家店。', enabled: i % 2 === 0, visibility: 'author_only',
      });
    }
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
