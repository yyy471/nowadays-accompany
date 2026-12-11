'use strict';

// 独立开发入口只运行样例。使用本机临时 Vite 服务、隔离配置目录及无预加载脚本的窗口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { repoRoot, rendererDir } = require('../helpers/paths.cjs');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');

async function verifySamples() {
  const { app, BrowserWindow } = require('electron');
  const timeout = setTimeout(() => {
    console.error('UI_LAB_WINDOW_TIMEOUT');
    app.exit(1);
  }, 30000);
  await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 800, useContentSize: true,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const wc = win.webContents;
  wc.on('render-process-gone', (_event, details) => {
    console.error('UI_LAB_RENDERER_GONE', details);
    app.exit(1);
  });
  const ev = code => wc.executeJavaScript(code);
  async function wait(code, label) {
    const start = Date.now();
    while (!await ev(code)) {
      if (Date.now() - start > 8000) throw new Error('UI_LAB_TIMEOUT ' + label);
      await delay(25);
    }
  }
  const btn = name => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(name)})`;
  const click = name => ev(`{const b=${btn(name)}; b.focus(); b.click()}`);
  const select = (name, value) => ev(`{
    const field=[...document.querySelectorAll('label')].find(l=>l.textContent===${JSON.stringify(name)}).control;
    field.value=${JSON.stringify(value)}; field.dispatchEvent(new Event('change',{bubbles:true}));
  }`);
  const escape = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
  };
  await win.loadURL(process.env.ND_LAB_URL);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const viewport = (width, height) => wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  await viewport(720, 540);
  await wait("!!document.querySelector('.ui-grouped-editor')", '分组编辑');
  await ev('document.fonts.ready.then(() => true)');
  assert.ok(await ev(`(() => {
    const field = document.querySelector('.ui-grouped-editor input').getBoundingClientRect();
    const body = document.querySelector('.ui-layout-scroll').getBoundingClientRect();
    const save = ${btn('保存示例')}.getBoundingClientRect();
    return field.top >= body.top && field.bottom <= body.bottom && save.top >= body.bottom
      && save.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
  })()`), '最小窗口首个输入框和保存按钮应完整可见');
  await click('保存示例');
  await wait("document.activeElement.matches('input[aria-invalid=true]')", '提交后焦点落到首个失效字段');
  assert.ok(await ev("document.activeElement.getAttribute('aria-describedby').split(' ').some(id=>document.getElementById(id)?.matches('.field-error'))"));

  await select('主题', 'nightwave');
  await select('动效', 'reduced');
  await click('操作与反馈');
  await wait("!!document.querySelector('[data-ui-preset=nightwave][data-motion=reduced] .ui-menu-trigger')", '主题和动效');
  assert.ok(await ev(`(() => {
    const row = document.querySelector('.ui-setting-row');
    const label = row.querySelector('label').getBoundingClientRect();
    const control = row.querySelector('select').getBoundingClientRect();
    return label.right <= control.left && label.top >= control.top && label.bottom <= control.bottom;
  })()`), '主题不能把短设置项拆成两行');
  await click('打开详情弹窗');
  await wait("document.activeElement.closest('[role=dialog]') !== null", '弹窗初始焦点');
  assert.ok(await ev("!!document.querySelector('.ui-modal-backdrop[data-ui-preset=nightwave][data-motion=reduced]')"));
  assert.equal(await ev("document.querySelector('[role=dialog]').getAnimations().length"), 0);
  await click('模型操作');
  await wait("document.activeElement.matches('[role=menuitem]')", '菜单初始焦点');
  await escape();
  await wait(`!document.querySelector('[role=menu]') && document.activeElement===${btn('模型操作')}`, 'Escape 先关闭操作菜单并保留弹窗');
  const combo = "document.querySelector('[role=dialog] [role=combobox]')";
  await ev(`${combo}.focus()`);
  await wait(`${combo}.getAttribute('aria-expanded')==='true'`, '候选展开');
  await ev(`{const input=${combo}; input.blur(); input.focus()}`);
  // 跨过先前两份实现使用的延迟关闭窗口，确保旧失焦任务不会收起新列表。
  await delay(180);
  assert.equal(await ev(`document.activeElement===${combo} && ${combo}.getAttribute('aria-expanded')==='true'`), true);
  await escape();
  await wait(`${combo}?.getAttribute('aria-expanded')==='false'`, '第一次 Escape 只收候选');
  await escape();
  await wait(`!document.querySelector('[role=dialog]') && document.activeElement===${btn('打开详情弹窗')}`, '第二次 Escape 关闭弹窗并还焦');

  await viewport(1280, 800);
  await click('清单详情');
  await wait("!!document.querySelector('.ui-list-detail[data-layout=split]')", '宽窗双栏');
  await select('样例宽度', 'compact');
  await wait("!!document.querySelector('.ui-list-detail[data-layout=single]')", '窄容器单栏');
  const entry = btn('索引条目 21');
  const offset = await ev(`{const item=${entry}; item.scrollIntoView({block:'center'}); item.closest('.ui-layout-scroll').scrollTop}`);
  assert.ok(offset > 0);
  await click('索引条目 21');
  await wait("document.activeElement.matches('h2') && document.activeElement.textContent.includes('21')", '窄窗进入详情');
  await click('返回清单');
  await wait(`document.activeElement===${entry}`, '焦点回到原条目');
  assert.equal(await ev(`${entry}.closest('.ui-layout-scroll').scrollTop`), offset);
  assert.equal(await ev('localStorage.length'), 0, '样例不应写入偏好');
  clearTimeout(timeout);
  console.log('UI_LAB_VERIFIED');
  app.exit(0);
}

async function run() {
  const dist = path.join(rendererDir, 'dist');
  assert.ok(!fs.existsSync(path.join(dist, 'ui-lab.html')), '生产构建不包含样例入口');
  assert.doesNotMatch(fs.readFileSync(path.join(dist, 'index.html'), 'utf8'), /ui-lab/);
  const rendererRequire = createRequire(path.join(rendererDir, 'package.json'));
  const { createServer } = await import(pathToFileURL(rendererRequire.resolve('vite')).href);
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'nd-ui-lab-'));
  let server;
  try {
    server = await createServer({
      root: rendererDir, cacheDir: path.join(tmp.path, 'vite'), logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
      optimizeDeps: { entries: ['ui-lab.html'] },
    });
    await server.listen();
    const env = { ...process.env, ND_LAB_URL: new URL('ui-lab.html', server.resolvedUrls.local[0]).href };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronExecutable({ repoRoot }), [
      '--no-sandbox', '--user-data-dir=' + path.join(tmp.path, 'profile'), __filename,
    ], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { process.stderr.write(data); });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, logs.slice(-3000));
    assert.match(logs, /UI_LAB_VERIFIED/);
    console.log('样例隔离、校验、弹窗还焦、快速重新聚焦、宽窄布局与滚动恢复通过。');
  } finally {
    await server?.close();
    tmp.remove();
  }
}

if (process.versions.electron) {
  verifySamples().catch(error => { console.error(error); require('electron').app.exit(1); });
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
