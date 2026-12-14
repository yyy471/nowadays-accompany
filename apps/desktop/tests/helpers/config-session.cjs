'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { prepareConfigWindow } = require('./config-page-controls.cjs');
const { testResultsDir } = require('./paths.cjs');

// 保留各场景的轮询间隔与上限。单次异步条件卡住时也要能结束，不再等到调度器杀进程。
function createConfigSession({ timeoutMs = 25000, intervalMs = 100 } = {}) {
  const pending = new Map(), errors = [];
  let ws, nextId = 0, phase = '启动', started = Date.now();

  async function until(fn, label, limit = timeoutMs) {
    phase = label || new Error().stack?.match(/[\w-]+\.e2e\.cjs:\d+/)?.[0] || '页面条件';
    started = Date.now();
    let timer, last;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = Error('E2E_WAIT_TIMEOUT: ' + phase + ' (' + limit + 'ms)', { cause: last });
        reject(Object.assign(error, { code: 'E2E_WAIT_TIMEOUT' }));
      }, limit);
    });
    try {
      while (true) {
        const result = await Promise.race([expired, Promise.resolve().then(fn).catch(error => {
          if (error?.code === 'ERR_ASSERTION' || String(error?.code).startsWith('E2E_')) throw error;
          last = error;
          return false;
        })]);
        if (result) return result;
        await Promise.race([expired, delay(intervalMs)]);
      }
    } finally { clearTimeout(timer); }
  }

  function finish(id, error, result) {
    const job = pending.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    pending.delete(id);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function cmd(method, params = {}, limit = timeoutMs) {
    return new Promise((resolve, reject) => {
      if (ws?.readyState !== 1) return reject(cdpError('E2E_CDP_CLOSED', method));
      const id = ++nextId;
      const timer = setTimeout(() => finish(id, cdpError('E2E_CDP_TIMEOUT', method)), limit);
      pending.set(id, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { finish(id, error); }
    });
  }

  async function ev(expression, userGesture = false) {
    const result = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }

  async function connect(socket, { watchDialogs = false } = {}) {
    ws = socket;
    phase = '连接桌面窗口';
    started = Date.now();
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) finish(msg.id, msg.error && Error(JSON.stringify(msg.error)), msg.result);
      else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      } else if (watchDialogs && msg.method === 'Page.javascriptDialogOpening') {
        errors.push('未预期的本机确认：' + msg.params.type + ' ' + msg.params.message);
        void cmd('Page.handleJavaScriptDialog', { accept: false }).catch(error => errors.push(String(error)));
      }
    };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(cdpError('E2E_CDP_TIMEOUT', 'open')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onclose = ws.onerror = () => {
        clearTimeout(timer);
        const error = cdpError('E2E_CDP_CLOSED', 'socket');
        reject(error);
        for (const id of pending.keys()) finish(id, error);
      };
    });
    if (watchDialogs) await cmd('Page.enable');
    await prepareConfigWindow(cmd, ev, until);
  }

  // 只从离线测试窗口取证。页面已断开或截图无响应时仍保留等待阶段和原失败状态。
  async function recordFailure(error, output = testResultsDir) {
    try {
      const name = process.env.NOWADAYS_E2E_CASE ?? path.basename(process.argv[1] || 'manual');
      if (!/^[\w.-]+(?:#\w+)?$/.test(name) || name.startsWith('.')) throw Error('E2E_CASE_INVALID');
      const dir = path.join(output, 'failures', name);
      fs.mkdirSync(dir, { recursive: true });
      const state = { name, phase, elapsedMs: Date.now() - started, code: error?.code || 'E2E_FAILURE', connected: ws?.readyState === 1 };
      if (state.connected) {
        const [page, png] = await Promise.allSettled([
          cmd('Runtime.evaluate', { expression: '(' + windowState.toString() + ')()', returnByValue: true }, 1500),
          cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 1500),
        ]);
        state.page = page.value?.result?.value ?? null;
        if (png.value?.data) {
          fs.writeFileSync(path.join(dir, 'window.png'), Buffer.from(png.value.data, 'base64'));
          state.screenshot = 'window.png';
        }
      }
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2));
      if (output === testResultsDir) console.error('E2E_FAILURE_CONTEXT', dir);
    } catch (cause) { console.error('E2E_DIAGNOSTIC_FAILED', cause.message); }
  }

  return { connect, cmd, ev, until, errors, recordFailure };
}

function cdpError(code, method) {
  return Object.assign(Error(code + ': ' + method), { code });
}

// 在渲染进程求值，不记录正文、输入框内容或请求参数。
function windowState() {
  const active = document.activeElement;
  return {
    ready: document.readyState, visibility: document.visibilityState, focused: document.hasFocus(),
    page: document.querySelector('.studio-shell')?.dataset.page,
    tab: document.querySelector('.config-tabs [aria-current=page] strong')?.textContent?.trim(),
    sheets: document.querySelectorAll('.config-sheet').length,
    active: active?.tagName, inSheet: !!active?.closest('.config-sheet'),
    animations: document.getAnimations().filter(a => a.pending || a.playState === 'running').slice(0, 12)
      .map(a => a.animationName || a.transitionProperty || a.playState),
  };
}

module.exports = { createConfigSession };
