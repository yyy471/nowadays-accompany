'use strict';
/** 底栏角色切换（3a4ac9a 起改为原生 select）：按显示名选中并派发 change。 */
async function pickRole(name) {
  const ok = await ev(`(()=>{const s=document.querySelector('.config-role-switch');if(!s)return false;const o=[...s.options].find(o=>o.value===${JSON.stringify(name)}||o.textContent.includes(${JSON.stringify(name)}));if(!o)return false;Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,o.value);s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  if (!ok) throw Error('no role option: ' + name);
}

/**
 * 真实后端 + 本地假 OpenAI/TTS/ComfyUI HTTP 服务 + Electron 全链路交互核验：
 * 覆盖模型主链与在用暂停支链、扩展绑定与回收、生图配置与删除异常支链、
 * 语音暂存/试听/原子保存/启停、跨角色草稿切换与真实对话（聊天+朗读+过场图），
 * 关键页面截图存入本次运行的 artifacts/full-chain-review/（不入库）。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { resolveElectronExecutableInfo } = require('../helpers/electron-executable.cjs');
const { button, configControls, editor, element, sheet } = require('../helpers/config-page-controls.cjs');

const { repoRoot: root, desktopDir, backendDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');
const screenshotDir = path.join(testResultsDir, 'full-chain-review');
fs.mkdirSync(screenshotDir, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nowadays-chain-'));
const hostToken = require('node:crypto').randomBytes(32).toString('hex');
const hostHeaders = { 'X-Nowadays-Host-Token': hostToken };
const imagePath = xiachengPortraitFixture;
const pngBytes = fs.readFileSync(imagePath);

function createWavBuffer(durationMs = 120, sampleRate = 16000) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}
const wavBytes = createWavBuffer();
const wavPath = path.join(temp, 'sample.wav');
fs.writeFileSync(wavPath, wavBytes);

function startFakeOpenAi(name, modelIds) {
  const state = {
    name,
    listCalls: 0,
    chatCalls: [],
    baseUrl: '',
    server: null,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/models') {
      state.listCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: modelIds.map(id => ({ id, object: 'model' })) }));
      return;
    }
    if (req.method === 'POST' && url === '/chat/completions') {
      const body = raw ? JSON.parse(raw) : {};
      const userContent = body.messages?.[1]?.content;
      state.chatCalls.push({
        model: body.model,
        auth: req.headers.authorization || null,
        system: body.messages?.[0]?.content || '',
        hasImage: Array.isArray(userContent) && userContent.some(part => part?.type === 'image_url'),
      });
      const sys = String(body.messages?.[0]?.content || '');
      const userText = Array.isArray(userContent)
        ? userContent.filter(part => part?.type === 'text').map(part => part.text || '').join('\n')
        : String(userContent || '');
      let reply = '你好！\n（她轻轻放下茶杯，抬眼看过来）\n今天的风很轻呢。';
      if (sys.includes('pong')) {
        reply = 'pong';
      } else if (sys.includes('角色一致性提示词助手')) {
        assert.equal(
          Array.isArray(userContent) && userContent.some(part => part?.type === 'image_url'),
          true,
          '生成基础锚点提示词时应向对话模型传入角色锚点图片',
        );
        reply = sys.includes('【画风】') ? '黑长直，深棕瞳\n【画风】柔和笔触，透明色层'
          : userText.includes('上一版提示词：')
          ? '黑长直，琥珀瞳，柔和神情，日系厚涂'
          : '黑长直，深棕瞳，日系厚涂质感';
      } else if (sys.includes('服饰一致性提示词助手')) {
        assert.equal(
          Array.isArray(userContent) && userContent.some(part => part?.type === 'image_url'),
          true,
          '生成服饰锚点提示词时应向对话模型传入服饰立绘图片',
        );
        reply = '浅米针织开衫，深蓝百褶裙，白色棉袜';
      } else if (sys.includes('过场图规划器')) {
        const userJson = JSON.parse(String(body.messages?.[1]?.content || '{}'));
        const firstSeg = userJson.segments?.[0]?.segmentId;
        const lastSeg = userJson.segments?.at(-1)?.segmentId;
        const subject = userJson.requestedLayerMode === 'background' ? null : userJson.textAnchors?.roleName;
        reply = JSON.stringify({
          scene: '午后书房窗边，木桌上有一只茶杯。',
          characterActions: subject ? [{ name: subject, position: '坐在窗边桌旁', action: '右手扶住茶杯' }] : [],
          composition: '从桌对面平视取景，窗与茶杯同时入画。',
          lighting: '柔和阳光洒在茶杯上。',
          layerMode: userJson.requestedLayerMode || 'full_scene',
          ...(userJson.textAnchors && userJson.requestedLayerMode !== 'background' ? { cast: [{
            name: userJson.textAnchors.roleName, appearance: userJson.textAnchors.appearance, clothing: userJson.textAnchors.clothing,
          }] } : {}),
          ...(firstSeg ? { startSegmentId: firstSeg } : {}),
          ...(lastSeg ? { endSegmentId: lastSeg } : {}),
        });
      }
      const lastUser = body.messages?.filter(message => message.role === 'user').at(-1)?.content;
      if (lastUser === '请列出两项权限') reply = '权限如下。\n\n---\n\n### 管理权限\n\n- **查看**状态\n- 更新角色';
      if (lastUser === '请返回清单原文') reply = '{\n  "note": "（不要拆开）",\n  "ids": [1, 2]\n}';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 16, completion_tokens: 12 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `unexpected ${req.method} ${req.url}` }));
  });
  state.server = server;
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    state.baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve(state);
  }));
}

function startFakeTts() {
  const state = { baseUrl: '', healthCalls: 0, synthCalls: [], server: null };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && url === '/health') {
      state.healthCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        protocol: 'nowadays-tts-v1',
        service: 'local-fake-tts',
        model: 'mock-tts-v1',
        ready: true,
        capabilities: {
          referenceModes: [
            { id: 'cross_language', label: '跨语种克隆', requiresReferenceText: false },
            { id: 'zero_shot', label: '同语种精确克隆', requiresReferenceText: true },
          ],
          presetVoices: true,
          languages: ['zh', 'en'],
          speed: { min: 0.5, max: 2.0 },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url === '/voices') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ voices: [{ id: 'v-warm', label: '温和女声' }] }));
      return;
    }
    if (req.method === 'POST' && url === '/tts') {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      state.synthCalls.push({
        size: chunks.reduce((sum, c) => sum + c.length, 0),
        hasZeroShot: bodyStr.includes('zero_shot'),
        hasCrossLang: bodyStr.includes('cross_language'),
        hasSampleWav: bodyStr.includes('sample.wav'),
      });
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wavBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  state.server = server;
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    state.baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve(state);
  }));
}

const DEFAULT_WAIT_MS = Number(process.env.NOWADAYS_E2E_WAIT_MS) > 0
  ? Number(process.env.NOWADAYS_E2E_WAIT_MS)
  : 25000;
const releaseAllHolds = new Set();

function createComfyHold(state, slotKey, notifyKey, kind, label = kind, timeoutMs = DEFAULT_WAIT_MS) {
  let releaseGate;
  let settleArrived;
  let timer = null;
  let settled = false;
  let released = false;

  const gate = new Promise(resolve => { releaseGate = resolve; });
  const release = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (released) return;
    released = true;
    releaseAllHolds.delete(release);
    if (state[slotKey] === gate) state[slotKey] = null;
    if (state[notifyKey]) state[notifyKey] = null;
    releaseGate?.();
  };
  releaseAllHolds.add(release);

  const arrived = new Promise((resolve, reject) => {
    settleArrived = (err) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (err) reject(err);
      else resolve();
    };
    state[notifyKey] = () => settleArrived(null);
    timer = setTimeout(() => {
      release();
      settleArrived(new Error(`等待超时(${label}): 模拟 ComfyUI ${timeoutMs}ms 内未收到 ${kind} 请求`));
    }, timeoutMs);
  });

  state[slotKey] = gate;
  return { arrived, release };
}

function startFakeComfy(name, models) {
  const state = {
    name,
    baseUrl: '',
    prompts: [],
    authHeaders: [],
    objectInfoHits: 0,
    server: null,
    gateObjectInfo: null,
    onObjectInfoArrived: null,
    holdNextObjectInfo(label = 'object_info', timeoutMs = DEFAULT_WAIT_MS) {
      return createComfyHold(state, 'gateObjectInfo', 'onObjectInfoArrived', '/object_info', label, timeoutMs);
    },
    gatePrompt: null,
    onPromptArrived: null,
    holdNextPrompt(label = 'prompt', timeoutMs = DEFAULT_WAIT_MS) {
      return createComfyHold(state, 'gatePrompt', 'onPromptArrived', '/prompt', label, timeoutMs);
    },
  };
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = (req.url || '/').replace(/^\/alternate(?=\/)/, '');
    if (req.headers.authorization) state.authHeaders.push(req.headers.authorization);
    if (req.method === 'GET' && url === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { comfyui_version: '0.3.60' }, devices: [{ name: `cuda:0 ${name}` }] }));
      return;
    }
    if (req.method === 'GET' && url === '/object_info') {
      state.objectInfoHits += 1;
      if (state.gateObjectInfo) {
        const notify = state.onObjectInfoArrived;
        state.onObjectInfoArrived = null;
        notify?.();
        await state.gateObjectInfo;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        UNETLoader: { input: { required: { unet_name: [models] } } },
        CLIPLoader: { input: { required: { clip_name: [['qwen3.5_9b_w4a8_gptq.safetensors']], type: [['moss_image']] } } },
        VAELoader: { input: { required: { vae_name: [['flux2-vae_small.safetensors']] } } },
        CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
        EmptyFlux2LatentImage: { input: { required: {} } },
        SpectrumMOSSImageManual: { input: { required: {} } },
        SkipLayerGuidanceDiTSimple: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        MOSSImageHFLoader: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [[models[0]]] } } },
        MOSSImageUNETLoader: { input: { required: { unet_name: [models] } } },
      }));
      return;
    }
    if (req.method === 'POST' && url === '/prompt') {
      if (state.gatePrompt) {
        const notify = state.onPromptArrived;
        state.onPromptArrived = null;
        notify?.();
        await state.gatePrompt;
      }
      const body = raw ? JSON.parse(raw) : {};
      state.prompts.push({ workflow: body.prompt || null, auth: req.headers.authorization || null });
      const promptId = `p-${++seq}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: promptId, number: seq, node_errors: {} }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/history/')) {
      const promptId = decodeURIComponent(url.slice('/history/'.length).split('?')[0]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        [promptId]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: { '11': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/view?')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(pngBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  state.server = server;
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    state.baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve(state);
  }));
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const { createConfigSession } = require('../helpers/config-session.cjs');
const { cmd, ev, until, errors, connect, recordFailure } = createConfigSession({ timeoutMs: DEFAULT_WAIT_MS });

let backend, electron, ws, backendLog = '', electronLog = '', base = '';
const closeServers = [];
async function shot(name) {
  const result = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(screenshotDir, name), Buffer.from(result.data, 'base64'));
}
async function pressKey(key, windowsVirtualKeyCode, modifiers = 0) {
  const code = key === ' ' ? 'Space' : key;
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  const params = { key, code, windowsVirtualKeyCode, modifiers };
  await cmd('Input.dispatchKeyEvent', { ...params, type: 'keyDown', ...(text ? { text } : {}) });
  await cmd('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
}
async function sceneActionStyles() {
  return ev(`(() => {
    const expand = document.querySelector('.dialogue-scene-actions .ui-icon-button');
    // 用同一画布上实际渲染的 1px 细线校准系统缩放带来的设备像素取整。
    const reference = document.createElement('span');
    reference.style.cssText = 'position: absolute; visibility: hidden; border-top: 1px solid var(--nd-semantic-color-line-control)';
    expand.parentElement.append(reference);
    const referenceBorder = getComputedStyle(reference).borderTop;
    reference.remove();
    const style = getComputedStyle(expand);
    const canvas = document.createElement('canvas');
    const paint = canvas.getContext('2d');
    paint.fillStyle = style.backgroundColor;
    paint.fillRect(0, 0, 1, 1);
    const bounds = expand.getBoundingClientRect();
    return { background: style.backgroundColor, opacity: paint.getImageData(0, 0, 1, 1).data[3] / 255,
      border: style.borderTop, referenceBorder, radius: parseFloat(style.borderTopLeftRadius),
      width: bounds.width, height: bounds.height, backdrop: style.backdropFilter };
  })()`);
}
async function request(route, options = {}) {
  const response = await fetch(base + route, { ...options, headers: { ...hostHeaders, ...options.headers } });
  const body = await response.json();
  if (!response.ok) throw Error(`${response.status} ${route}: ${JSON.stringify(body)}`);
  return body;
}
const jsonReq = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function setInput(selectorExpr, value) {
  await ev(`(()=>{const el=${selectorExpr};if(!el)throw Error('missing input');const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
}
async function setSelect(selectorExpr, value) {
  await ev(`(()=>{const el=${selectorExpr};if(!el)throw Error('missing select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}

/**
 * 在同一求值内「找到即点」并返回布尔：找不到就交回 until 重试。
 * 原先的「until 判存在 → 另一次 ev 里 find().click()」在两次求值之间可能被重渲染清掉，
 * 表现为 TypeError: Cannot read properties of undefined (reading 'click')。
 */
async function clickWhen(expression, label = '') {
  await until(() => ev(`(()=>{const el=${expression};if(!el || el.disabled || el.closest('[inert]') || el.getAttribute('aria-disabled')==='true' || !el.getClientRects().length)return false;el.click();return true;})()`), label || expression);
}

/**
 * 等待下拉候选就绪。ImageModelPicker 的 onBlur 会在 120ms 后收起列表，
 * 因此不能只 focus 一次干等：每次探测都在同一次求值内「未展开则唤出」，再数候选。
 */
async function untilModelOptions(scope, count, label = '') {
  const input = `${scope} input[role=combobox]`;
  const options = `${scope} .ui-combobox-options [role=option]`;
  await until(() => ev(`(()=>{
    const input=document.querySelector(${JSON.stringify(input)});
    if(!input) return false;
    if(input.getAttribute('aria-expanded')!=='true'){ input.focus(); input.click(); return false; }
    return document.querySelectorAll(${JSON.stringify(options)}).length === ${count};
  })()`), label);
}

/**
 * 选中下拉候选：同一次求值内「缺则唤出 → 出现即点击」。
 */
async function pickModelOption(scope, text, label = '') {
  const input = `${scope} input[role=combobox]`;
  const option = `${scope} .ui-combobox-options [role=option]`;
  await until(() => ev(`(()=>{
    const input=document.querySelector(${JSON.stringify(input)});
    if(!input) return false;
    const option=[...document.querySelectorAll(${JSON.stringify(option)})].find(x=>x.textContent.trim()===${JSON.stringify(text)});
    if(!option){ input.focus(); input.click(); return false; }
    option.click();
    return true;
  })()`), label);
}

async function run() {
  const llmA = await startFakeOpenAi('llm-a', ['fake-chat-a', 'fake-mem-a']);
  const llmB = await startFakeOpenAi('llm-b', ['fake-chat-b', 'fake-mem-b']);
  const tts = await startFakeTts();
  const comfyA = await startFakeComfy('comfy-a', ['moss-image-base.safetensors', 'sd_xl_base_1.0.safetensors']);
  const comfyB = await startFakeComfy('comfy-b', ['backup-image-model.safetensors']);
  closeServers.push(llmA.server, llmB.server, tts.server, comfyA.server, comfyB.server);

  backend = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', '--app-root', path.join(temp, 'app'), '--port', '0'], {
    cwd: backendDir,
    env: { ...process.env, NOWADAYS_HOST_TOKEN: hostToken },
    windowsHide: true,
  });
  backend.stdout.on('data', d => backendLog += d);
  backend.stderr.on('data', d => backendLog += d);
  const port = await until(() => /"event":"listening","host":"[^"]+","port":(\d+)/.exec(backendLog)?.[1], 'backend-port');
  base = `http://127.0.0.1:${port}`;

  // 初始化两个角色（新建默认处于 stopped 态，允许初始整理服饰与首轮配置）。
  const roleA = await request('/v1/roles', jsonReq({ displayName: '甲角色', definition: { text: '温柔体贴的甲角色' } }));
  const roleB = await request('/v1/roles', jsonReq({ displayName: '乙角色', definition: { text: '冷静理性的乙角色' } }));
  const actBefore = await request('/v1/activities');
  assert.equal(actBefore.items.every(i => i.state === 'stopped'), true, '新建角色默认应处于 stopped 态');
  // 启动即存在内置助手夏澄（保持 stopped），凡「全员 active」断言都改为只看脚本自建的甲、乙。
  const bothActive = async () => {
    const items = (await request('/v1/activities')).items;
    const stateOf = (roleId) => items.find(i => i.roleId === roleId)?.state;
    return stateOf(roleA.roleId) === 'active' && stateOf(roleB.roleId) === 'active';
  };
  const outfitForm = new FormData();
  outfitForm.append('name', '春装');
  outfitForm.append('home', new Blob([pngBytes], { type: 'image/png' }), 'home.png');
  const outfitA = await request(`/v1/roles/${roleA.roleId}/appearance/outfits`, { method: 'POST', body: outfitForm });
  // 甲角色后续要进真实对话：stopped 态下把「春装」选为当前服饰，舞台才会带立绘，
  // 首次生成过场图时后端两层都可用、前端才会弹出「只换背景／人物与背景」选择。
  const stateA = await request(`/v1/roles/${roleA.roleId}/state`);
  await request(`/v1/roles/${roleA.roleId}/state`, {
    ...jsonReq({ state: { ...stateA.state, outfitId: outfitA.outfitId }, expectedVersion: stateA.stateVersion }),
    method: 'PUT',
  });
  assert.equal((await request(`/v1/roles/${roleA.roleId}/state`)).state.outfitId, outfitA.outfitId, '甲角色应已选中春装作为当前服饰');

  const outfitFormB = new FormData();
  outfitFormB.append('name', '冬装');
  outfitFormB.append('home', new Blob([pngBytes], { type: 'image/png' }), 'home.png');
  const outfitB = await request(`/v1/roles/${roleB.roleId}/appearance/outfits`, { method: 'POST', body: outfitFormB });

  // 这些脚本直接验证工作区页面，跳过冷启动选角页；选角页本身由 pack3-entry 单测覆盖。
  const env = { ...process.env, NOWADAYS_BACKEND_URL: base, NOWADAYS_APP_ROOT: path.join(temp, 'desktop'), NOWADAYS_HOST_TOKEN: hostToken, NOWADAYS_SKIP_ROLE_PICKER: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronInfo = resolveElectronExecutableInfo({ repoRoot: root });
  electron = spawn(electronInfo.executable, [
    '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`,
    desktopDir,
  ], { env, windowsHide: true });
  electron.stdout.on('data', d => electronLog += d);
  electron.stderr.on('data', d => electronLog += d);

  const debugPort = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(electronLog)?.[1], 'devtools-port');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(i => i.url.startsWith('desk://bundle/')), 'electron-target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await connect(ws, { watchDialogs: true });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'reduce' }] });

  const { openRoleRow, tab, openSheet, expandDisclosure } = configControls(ev, until);
  const actions = sheet + ' .config-sheet-actions';
  const sheetButton = (label) => button(label, sheet);
  const saveButton = (pause = false) => `[...document.querySelectorAll('${actions} button')].find(button=>new RegExp(${JSON.stringify(pause ? '^暂停并保存(?: *[0-9]+)?$' : '^保存(?: *[0-9]+)?$')}).test(button.textContent.trim()))`;
  const field = selector => element(`${sheet} ${selector}`);
  const selectService = async name => {
    if (await ev("!!document.querySelector('.config-detail-back')")) await clickWhen(element('.config-detail-back'));
    await clickWhen(`[...document.querySelectorAll('.config-service-list-row')].find(item=>item.querySelector('strong')?.textContent===${JSON.stringify(name)})?.querySelector('.config-service-row-main')`);
    await waitService(name);
  };
  const waitService = name => until(() => ev(`!document.querySelector('.config-sheet') && document.querySelector('.config-leaf-body > .config-prose:not([hidden]) h2')?.textContent===${JSON.stringify(name)}`), 'service ' + name);
  const openSettings = async () => {
    await clickWhen(element('.ui-page-dock .ui-menu-trigger'));
    await clickWhen("[...document.querySelectorAll('.ui-menu-item')].find(item=>item.textContent.includes('设置'))");
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings' && !!document.querySelector('.config-workspace:not([hidden]) .config-tabs button')"), 'page-settings');
  };
  const returnRole = async (closeCleanSheet = false) => {
    if (!closeCleanSheet) await until(() => ev("!document.querySelector('.config-sheet,.config-leaf-body[inert]')"), 'current write and sheet exit complete');
    await until(() => ev(`(() => {
      if(document.querySelector('.studio-shell')?.dataset.page==='role-config')return true;
      const link=document.querySelector('.config-return-link');
      if(link && !link.disabled && !document.querySelector('.config-sheet-confirm'))link.click();
      return false;
    })()`), 'return-role');
  };
  const addService = async title => {
    if (await ev("!!document.querySelector('.config-detail-back')")) await clickWhen(element('.config-detail-back'));
    await openSheet(element('.config-catalog-add'), title);
  };
  const navigateModel = () => clickWhen(sheetButton('在设置中查看模型 →'));
  const resumePaused = () => clickWhen(button('继续活动', '.config-leaf-foot'));
  const editService = () => openSheet(element('.config-prose:not([hidden]) .config-service-edit'));
  const poster = name => `[...document.querySelectorAll('.config-status-poster')].find(item=>item.querySelector('.config-status-name')?.textContent===${JSON.stringify(name)})`;
  const addField = index => `document.querySelectorAll('.config-sheet input')[${index}]`;
  const setModel = model => setInput(field('input[role=combobox]'), model);
  const bindModel = async (role, resource, model, pause) => {
    await openRoleRow('model:chat');
    await until(() => ev(`!!${field('select')}`), 'chat service field');
    await setSelect(field('select'), resource);
    await until(() => ev(`!!${field('input[role=combobox]')}`), 'chat name field');
    await setModel(model);
    await clickWhen(saveButton(pause), pause ? '暂停并保存绑定' : '保存绑定');
    await until(async () => (await request(`/v1/roles/${role}/bindings`)).items.some(item => item.capability === 'chat_model' && item.resourceId === resource && item.modelName === model), 'saved chat binding');
    await until(() => ev("!document.querySelector('.config-sheet')"), 'binding sheet closes');
  };

  // === 链路 1：设置导航、两栏收敛、跨页回跳不串 Tab（Bug 1 & Bug 2） ===
  await openSettings();
  assert.deepEqual(await ev("[...document.querySelectorAll('.config-kind-tabs button')].map(x=>x.textContent)"), ['对话与通用', '语音', '生图']);
  await clickWhen(button('生图', '.config-kind-tabs'));
  await until(() => ev("document.querySelector('.config-kind-tabs button[aria-pressed=true]')?.textContent==='生图'"));
  await returnRole();
  await tab('模型');
  await openRoleRow('model:chat');
  assert.equal(await ev("document.querySelector('.config-sheet h3')?.textContent.endsWith('添加模型服务')"), true, '没有模型服务时直达添加');
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"), 'back-to-settings');
  assert.equal(await ev("document.querySelector('.config-kind-tabs button[aria-pressed=true]')?.textContent"), '对话与通用', '查看对话模型应回到模型分类');

  // 角色直接唤起的新建页取消后会回到原编辑器，先完成这次返回，再单独打开设置。
  await until(() => ev("document.querySelector('.config-sheet h3')?.textContent.endsWith('添加模型服务')"), 'new model from role');
  await clickWhen(sheetButton('取消'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config' && document.querySelector('.config-sheet h3')?.textContent==='编辑对话'"), 'restore chat editor');
  await clickWhen(sheetButton('取消'));
  await until(() => ev("!document.querySelector('.config-sheet')"), 'close chat editor');
  await openSettings();
  await tab('MCP');
  assert.equal(await ev("document.querySelector('.config-catalog-page')?.innerText.includes('内置 Pi 工程助手')"), false);
  await addService('添加 MCP');
  await returnRole(true);
  await tab('工具与技能');
  await openRoleRow('ext:mcp');
  assert.equal(await ev("document.querySelector('.config-sheet')?.innerText.includes('内置 Pi 工程助手')"), false);
  assert.equal(await ev(`${field('[role=switch][aria-label="为角色开启角色独立浏览器"]')}.getAttribute('aria-checked')`), 'false');
  await clickWhen(sheetButton('在设置中管理 →'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  assert.equal(await ev("!!document.querySelector('.config-sheet')"), false, '进入扩展管理不得滞留未关闭的添加表单');

  // === 链路 2：创建模型 m1/m2 + 列表与测通 + 绑定激活中角色甲/乙 ===
  await tab('模型服务');
  await addService('添加模型服务');
  await setInput(field('input[aria-label="模型服务名称"]'), '主对话模型');
  await setInput(field('.config-connection input'), llmA.baseUrl);
  await setInput(field('input[type=password]'), 'key-a');
  await clickWhen(sheetButton('获取可用型号'));
  await until(() => llmA.listCalls === 1, 'm1-list');
  await setModel('fake-chat-a');
  await clickWhen(button('测试连接', sheet + ' .config-grp:has(input[role=combobox])'));
  await until(() => ev("document.querySelector('.config-sheet')?.innerText.includes('回复完整')"), 'm1-test');
  assert.equal(llmA.chatCalls.at(-1)?.model, 'fake-chat-a');
  await clickWhen(sheetButton('添加'));
  await waitService('主对话模型');

  await addService('添加模型服务');
  await setInput(field('input[aria-label="模型服务名称"]'), '次模型');
  await setInput(field('.config-connection input'), llmB.baseUrl);
  await setInput(field('input[type=password]'), 'key-b');
  await clickWhen(sheetButton('添加'));
  await waitService('次模型');
  const resourcesInit = await request('/v1/resources');
  const m1 = resourcesInit.items.find(i => i.name === '主对话模型');
  const m2 = resourcesInit.items.find(i => i.name === '次模型');
  const engineering = '/v1/engineering/settings';
  await tab('工程');
  // 工程分区在 document.hidden 时跳过所有读取；读取前先断言测试页确实处于前台可见状态。
  assert.equal(await ev("document.visibilityState === 'visible' && !document.hidden"), true, '工程读取前测试页应处于前台可见状态');
  await until(() => ev("!!document.querySelector('.engineering-empty')"), '工程初始为空池');
  assert.equal(await ev("!!document.querySelector('.engineering-column [value=priority]')"), false, '空池隐藏调度模式');
  assert.equal(await ev("document.querySelector('.config-book').dataset.layout"), 'workbench');
  await openSheet(button('添加工程模型', '.engineering-settings'), '添加工程模型');
  await setSelect(field('select'), m2.resourceId);
  await setInput(field('input'), 'fake-engineering');
  // 让下一次分区轮询带回不同摘要，确认纸笺不会丢失用户已填的型号。
  const priorEngineering = await request(engineering);
  await request(engineering, { ...jsonReq({ mode: 'round_robin', expectedRevision: priorEngineering.revision }), method: 'PUT' });
  await until(() => ev("document.querySelector('.config-sheet')?.innerText.includes('刷新最新配置')"), '纸笺打开期间同步调度变更');
  assert.equal(await ev(`${field('input')}.value`), 'fake-engineering');
  await clickWhen(sheetButton('刷新最新配置'));
  assert.equal((await request(engineering)).members.length, 0, '核对新版本不会自动提交草稿');
  assert.equal(await ev(`${field('input')}.value`), 'fake-engineering');
  await clickWhen(sheetButton('添加'));
  await until(async () => (await request(engineering)).members[0]?.modelName === 'fake-engineering', '工程成员已保存');
  await until(() => ev("!document.querySelector('.config-sheet')"), '工程纸笺关闭');
  assert.equal(await ev("!!document.querySelector('.engineering-column [value=priority]')"), false, '单模型无需调度');
  await openSheet(button('添加工程模型', '.engineering-settings'), '添加工程模型');
  await setSelect(field('select'), m1.resourceId);
  await setInput(field('input'), 'fake-engineering-backup');
  await clickWhen(sheetButton('添加'));
  const schedule = element('.engineering-column select:has(option[value=priority])');
  await until(() => ev(`${schedule}?.value === 'round_robin'`), '两个可用模型展示调度策略');
  await setSelect(schedule, 'priority');
  await until(async () => (await request(engineering)).mode === 'priority', '优先级降级已保存');
  await clickWhen(element('.engineering-settings [aria-label="移除 主对话模型 · fake-engineering-backup"]'));
  await clickWhen(button('移除', '.ui-modal-panel'));
  await until(async () => (await request(engineering)).members.length === 1, '移除备用模型');
  await clickWhen(element('.engineering-settings [aria-label="移除 次模型 · fake-engineering"]'));
  await clickWhen(button('移除', '.ui-modal-panel'));
  await until(async () => (await request(engineering)).members.length === 0, '工程成员移除');

  await returnRole();
  await tab('设定');
  await until(() => ev(`!!${element(`${editor} textarea[aria-label="角色设定"]`)}?.value`));
  await pickRole("甲角色");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), 'select-a-before-bind');
  await tab('模型');
  await bindModel(roleA.roleId, m1.resourceId, 'fake-chat-a', false);

  await openSettings();
  await tab('角色管理');
  // 甲首次绑定对话模型时默认勾选「保存并立即启用角色」，保存后已自动进入 active。
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state === 'active', 'auto-enabled-a-after-bind');
  await until(() => ev(`${poster('甲角色')}?.dataset.state==='active' && ${poster('乙角色')}?.innerText.includes('恢复活动')`), 'status-wall-auto-enabled-a');
  await clickWhen(`${poster('乙角色')}.querySelector('.config-status-actions button')`);
  await until(async () => (await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state === 'active', 'resume-b-wall');
  await clickWhen(element('button[aria-label="乙角色的角色配置"]'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config' && document.querySelector('.config-footer-ident strong')?.textContent==='乙角色'"), 'jump-b-from-wall');
  await tab('模型');
  await bindModel(roleB.roleId, m2.resourceId, 'fake-chat-b', true);
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'stopped');
  await resumePaused();
  await until(async () => (await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state === 'active', 'resume-b-after-bind');

  await pickRole("甲角色");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), 'switch-to-a-for-model');
  await openRoleRow('model:chat');
  await navigateModel();
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"), 'jump-to-m1');
  await waitService('主对话模型');

  // === 链路 3：改名不暂停；改连接只暂停依赖角色甲 ===
  const occupancy = element('.config-prose:not([hidden]) .config-use-row');
  await until(() => ev(`${occupancy}?.innerText.includes('甲角色')`), 'impact-a-only');
  assert.equal(await ev(`${occupancy}?.innerText.includes('乙角色')`), false, '影响范围不应误包含无关角色乙');
  await shot('settings-model-1280.png');
  await editService();
  await setInput(field('input[aria-label="模型服务名称"]'), '主对话模型·改');
  await clickWhen(saveButton(false), 'rename without pause');
  await waitService('主对话模型·改');
  assert.equal(await bothActive(), true, '仅改模型名保持甲乙活动');

  await editService();
  await setInput(field('.config-connection input'), llmB.baseUrl);
  await setInput(field('input[aria-label="模型密钥"]'), 'key-b2');
  await clickWhen(saveButton(true), 'pause-related-btn');
  await until(() => ev("document.querySelector('.config-leaf-foot')?.innerText.includes('已为保存暂停甲角色')"), 'paused-only-a');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'stopped', '关联角色甲应已被暂停');
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'active', '未关联角色乙应保持启用中');
  await resumePaused();
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state === 'active', 'resume-a-from-model-detail');

  // === 链路 4：MCP 创建、角色开启绑定、占用检查、关闭绑定、停用删除 ===
  await tab('MCP');
  await addService('添加 MCP');
  await setInput(field('textarea[aria-label="粘贴 MCP 配置"]'), JSON.stringify({ mcpServers: { 文件工具: { command: 'node' } } }));
  await clickWhen(sheetButton('添加'));
  await waitService('文件工具');
  const extension = (await request('/v1/resources')).items.find(item => item.name === '文件工具');
  await clickWhen(element('.config-return-link'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config'"), 'return to role-config for ext binding');
  await pickRole(roleA.roleId);
  await until(() => ev("document.querySelector('.config-role-switch')?.value===" + JSON.stringify(roleA.roleId)), 'pick roleA');
  await tab('工具与技能');
  await openRoleRow('ext:mcp');
  await until(() => ev(`[...document.querySelectorAll('.config-toggle-row')].some(row => row.innerText.includes('文件工具'))`), '文件工具行可见');
  assert.equal(await ev(`${field('[role=switch][aria-label="为角色开启文件工具"]')}.getAttribute('aria-checked')`), 'false');
  await clickWhen(field('[role=switch][aria-label="为角色开启文件工具"]'));
  await clickWhen(saveButton(true), 'pause for extension binding');
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/bindings`)).items.some(item => item.resourceId === extension.resourceId && item.enabled), 'ext-saved-real');
  await resumePaused();
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state === 'active', 'resume-a-after-ext');

  await pickRole('夏澄');
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='夏澄'"), '编辑主角色');
  const mainId = await ev("document.querySelector('.config-role-switch').value");
  const mainBindings = () => request(`/v1/roles/${mainId}/bindings`);
  const piId = resourcesInit.items.find(item => item.adminSeatOnly).resourceId;
  const hiddenPi = (await mainBindings()).items.find(item => item.resourceId === piId);
  assert.ok(hiddenPi?.enabled);
  for (const enabled of [true, false]) {
    await openRoleRow('ext:mcp');
    assert.equal(await ev("document.querySelector('.config-sheet').innerText.includes('内置 Pi 工程助手')"), false);
    await clickWhen(field('[role=switch][aria-label="为角色开启文件工具"]'));
    await clickWhen(saveButton());
    await until(async () => (await mainBindings()).items.find(item => item.resourceId === extension.resourceId)?.enabled === enabled, '主角色普通 MCP 保存');
    assert.equal((await mainBindings()).items.find(item => item.resourceId === piId)?.enabled, hiddenPi.enabled);
    await until(() => ev("!document.querySelector('.config-sheet')"), '普通 MCP 保存完成');
  }
  await pickRole('甲角色');
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), '切回甲角色');

  await openRoleRow('ext:mcp');
  await clickWhen(sheetButton('在设置中管理 →'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  await selectService('文件工具');
  const extUsage = element('.config-prose:not([hidden]) .config-extension-usage');
  await until(() => ev(`!!${extUsage}`), 'ext-ref-shown');
  const deleteMcp = button('删除 MCP…');
  assert.equal(await ev(`${deleteMcp}?.disabled`), true, '被启用角色绑定的扩展禁止删除');
  await clickWhen(element('.config-prose:not([hidden]) .config-extension-usage .ui-disclosure-trigger'));
  await until(() => ev(`${extUsage}?.innerText.includes('甲角色')`), 'ext-ref-role-visible');
  assert.equal(await ev(`${extUsage}.innerText.includes('关闭全部启用绑定')`), false, '单角色占用时只显示该角色的解绑按钮');
  await clickWhen(button('关闭该角色绑定'));
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/bindings`)).items.some(item => item.resourceId === extension.resourceId && !item.enabled), 'ext-unbound');
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state === 'active', '关闭绑定后甲角色应自动恢复活动');
  await clickWhen(element('[role=switch][aria-label="全局启用文件工具"]'));
  await until(async () => (await request('/v1/resources')).items.some(item => item.resourceId === extension.resourceId && !item.enabled), 'ext-disabled');
  await clickWhen(deleteMcp);
  await clickWhen(sheetButton('删除'));
  await until(async () => !(await request('/v1/resources')).items.some(i => i.name === '文件工具'), 'mcp-deleted');

  // === 链路 5：全局生图、角色图片草稿与服务维护 ===
  const image = sheet + ' .nd-image';
  const voice = sheet + ' .nd-voice';
  const openImage = () => openRoleRow('media:image');
  const openVoice = () => openRoleRow('media:voice');
  const imageSettings = label => clickWhen(button(label, image));
  const imageButton = label => button(label, image);
  const mediaSave = `[...document.querySelectorAll('${actions} button')].find(button=>/^(?:暂停并|重试)?保存(?:并启用语音)?(?: *[0-9]+)?$/.test(button.textContent.trim()))`;
  const clickImageSave = () => clickWhen(mediaSave, 'image save');
  const clickVoiceSave = () => clickWhen(mediaSave, 'voice save');
  const imageNotice = text => until(() => ev(`document.querySelector('.config-sheet')?.innerText.includes(${JSON.stringify(text)})`), text);
  const imageSaved = (roleId, serviceId) => until(async () => (await request(`/v1/roles/${roleId}/scene-image`)).settings?.serviceId === serviceId && await ev("!document.querySelector('.config-sheet')"), 'role image saved');

  await returnRole();
  await tab('模型');
  await openImage();
  assert.equal(await ev(`!!${button('新建服务', image)} || !!${element(image + ' .nd-image-new-service')}`), false, '角色生图纸笺不得有重复的新建入口');
  await imageSettings('添加生图服务');
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings' && document.querySelector('.config-sheet h3')?.textContent.endsWith('添加生图服务')"), 'auto-open-new-image-service');

  await setInput(addField(0), '主生图');
  await setInput(addField(1), comfyA.baseUrl);
  await setInput(field('input[type=password]'), 'img-secret-a');
  await clickWhen(sheetButton('内置 MOSS-Image 模板'), '展开内置模板型号');
  await clickWhen(sheetButton('读取模型列表'));
  await imageNotice('已读取 2 个模型');
  await untilModelOptions(sheet, 2, 'comfy-a-two-options');
  await pickModelOption(sheet, 'moss-image-base.safetensors', 'comfy-a-pick-default');
  await until(() => ev(`${field('input[role=combobox]')}?.value==='moss-image-base.safetensors'`), 'comfy-a-picked-default');
  await clickWhen(sheetButton('测试连接'));
  await imageNotice('moss-image-base.safetensors');
  await clickWhen(sheetButton('添加'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config' && !!document.querySelector('.config-sheet .nd-image-service-row select')?.value"), '回到原生图编辑器');
  await imageSettings('在设置中管理 →');
  await waitService('主生图');

  await addService('添加生图服务');
  await setInput(addField(0), '备用生图');
  await setInput(addField(1), comfyB.baseUrl);
  await clickWhen(sheetButton('添加'));
  await waitService('备用生图');

  // 更换 origin 却留用原密钥时，折叠「连接」组提交会就地标错、展开完整表单并聚焦密钥，不发 PATCH 或暂停。
  await selectService('主生图');
  const imageServiceBefore = (await request('/v1/image-services')).items.find(item => item.name === '主生图');
  await clickWhen(element('.config-prose:not([hidden]) .config-sum[data-service-group="连接"] .config-sum-edit'), 'open-image-connection-compact');
  await until(() => ev("document.querySelector('.config-sheet')?.dataset.shape==='compact'"), 'image-connection-compact');
  const groupInput = name => `[...document.querySelectorAll('.config-sheet .config-grp')].find(group=>group.querySelector('.config-grp-label b')?.textContent===${JSON.stringify(name)})?.querySelector('input')`;
  await setInput(groupInput('连接'), comfyB.baseUrl);
  await imageNotice('换了站点，请重新填写密钥。');
  assert.equal(await ev(`${field('.config-save-btn')}?.disabled`), false, '保留密钥换站点时仍可提交以就地标错');
  await clickWhen(field('.config-save-btn'), 'invalid-image-service-submit');
  await until(() => ev("document.querySelector('.config-sheet')?.dataset.shape==='full'"), 'invalid-submit-expands-image-sheet');
  await until(() => ev(`${field('input[aria-label="生图密钥"]')}?.getAttribute('aria-invalid')==='true'`), 'credential-inline-error');
  await until(() => ev(`document.activeElement === ${field('input[aria-label="生图密钥"]')}`), 'credential-focused-after-invalid-submit');
  assert.equal(await ev("!!document.querySelector('.config-sheet .config-sheet-error')"), false, '字段校验失败不得发起写入');
  const imageServiceAfterInvalid = (await request('/v1/image-services')).items.find(item => item.serviceId === imageServiceBefore.serviceId);
  assert.equal(imageServiceAfterInvalid.name, imageServiceBefore.name, '校验失败不得改名');
  assert.equal(imageServiceAfterInvalid.config.baseUrl, imageServiceBefore.config.baseUrl, '校验失败不得改服务地址');
  assert.equal(await bothActive(), true, '跨站点保留密钥时不得暂停角色');
  await setInput(groupInput('连接'), comfyA.baseUrl);
  await setInput(field('input[aria-label="生图服务名称"]'), '主生图·可用');
  await clickWhen(saveButton(false));
  await waitService('主生图·可用');
  assert.equal(await bothActive(), true, '仅改名称不得暂停角色');

  // 回到甲角色配置生图（探测、选模型芯片、填锚点、展开生成参数与服饰锚点、草稿试生图不落库、再正式保存）
  await clickWhen("document.querySelector('.config-return-link')");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config'"));
  await tab('模型');
  await openImage();
  const svcs = (await request('/v1/image-services')).items;
  const img1 = svcs.find(s => s.name === '主生图·可用');
  const img2 = svcs.find(s => s.name === '备用生图');
  await until(() => ev(`(() => { const s = document.querySelector('.config-sheet .nd-image-service-row select'); return !!s && s.value !== '' && [...s.options].some(o => o.value === '${img1.serviceId}'); })()`), 'auto-select-after-settings');
  await setSelect("document.querySelector('.config-sheet .nd-image-service-row select')", img1.serviceId);
  await until(() => ev("document.querySelector('.config-sheet .nd-image input[role=combobox]')?.value==='moss-image-base.safetensors'"), 'prefill-default-image-model');
  await pickModelOption('.config-sheet .nd-image', 'sd_xl_base_1.0.safetensors', 'shared-image-options');
  await until(() => ev("document.querySelector('.config-sheet .nd-image input[role=combobox]')?.value==='sd_xl_base_1.0.safetensors'"), 'pick-second-image-model');
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image button')].find(x=>x.textContent==='测试连接')");
  await imageNotice('已确认模型「sd_xl_base_1.0.safetensors」');
  await pickModelOption('.config-sheet .nd-image', 'moss-image-base.safetensors', 'reopen-image-options');
  await until(() => ev("document.querySelector('.config-sheet .nd-image input[role=combobox]')?.value==='moss-image-base.safetensors'"), 'pick-first-image-model');
  await expandDisclosure('画面描述', sheet);
  const llmBCallsBeforeAnchor = llmB.chatCalls.length;
  await clickWhen("document.querySelector('.config-sheet .nd-image button[aria-label=\"用对话模型生成基础锚点提示词\"]')");
  await until(() => llmB.chatCalls.length > llmBCallsBeforeAnchor && ev("document.querySelector('.config-sheet .nd-image textarea[aria-label=\"基础锚点提示词\"]')?.value==='黑长直，深棕瞳，日系厚涂质感'"), 'chat-model-base-anchor-1');
  assert.equal(llmB.chatCalls.at(-1).hasImage, true);
  await clickWhen("document.querySelector('.config-sheet .nd-image button[aria-label=\"用对话模型生成基础锚点提示词\"]')");
  await until(() => ev("document.querySelector('.config-sheet .nd-image textarea[aria-label=\"基础锚点提示词\"]')?.value==='黑长直，琥珀瞳，柔和神情，日系厚涂'"), 'chat-model-base-anchor-2');
  await clickWhen("document.querySelector('.config-sheet .nd-image button[aria-label=\"用对话模型生成「春装」服饰提示词\"]')");
  await until(() => ev("document.querySelector('.config-sheet .nd-image-outfits input[placeholder=\"例如：米色风衣，深色长裤\"]')?.value==='浅米针织开衫，深蓝百褶裙，白色棉袜'"), 'chat-model-outfit-anchor');
  const styleChoice = "document.querySelector('.config-sheet [aria-label=角色画风] select')";
  const drawingInfo = "document.querySelector('.config-sheet [aria-label=角色画风] textarea')";
  const face = "document.querySelector('.config-sheet textarea[aria-label=基础锚点提示词]')";
  await setSelect(styleChoice, 'portrait');
  const prior = llmB.chatCalls.length;
  await clickWhen("document.querySelector('.config-sheet button[aria-label=用对话模型生成基础锚点提示词]')");
  await until(() => ev("!!document.querySelector('[role=alertdialog]')"), '看图授权');
  assert.equal(llmB.chatCalls.length, prior, '等待授权时不读图');
  await clickWhen(button('发送并提取', '[role=alertdialog]'));
  await until(() => ev(`${drawingInfo}?.value==='柔和笔触，透明色层' && ${face}?.value==='黑长直，深棕瞳'`), '分别提取画法与外貌');
  assert.equal(llmB.chatCalls.length, prior + 1);
  await setSelect(styleChoice, 'watercolor');
  await setInput(drawingInfo, '冷暖分明，保留纸白');
  await setInput(face, '黑长直，深棕瞳，柔和神情');
  await until(() => ev("!!document.querySelector('.config-sheet .nd-image input[placeholder=\"例如：米色风衣，深色长裤\"]')"));
  await setInput("document.querySelector('.config-sheet .nd-image input[placeholder=\"例如：米色风衣，深色长裤\"]')", '米色风衣');
  await shot('role-image-1280.png');
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image button')].find(x=>x.textContent==='测试生图')");
  await until(() => ev("(() => { const img = document.querySelector('.config-sheet .nd-image-figure img'); return !!(img && img.complete && img.naturalWidth > 0); })()"), 'draft-image-preview');
  assert.equal(comfyA.prompts.some(p => p.auth === 'Bearer img-secret-a'), true, '生图测试应使用已保存凭据访问真实本地 ComfyUI');
  const beforeSceneSave = await request(`/v1/roles/${roleA.roleId}/scene-image`);
  assert.equal(beforeSceneSave.configured, false, '测试生图不得修改已保存角色生图配置');
  const roleNegative = `[...document.querySelectorAll('${image} .field')].find(f=>f.querySelector('label')?.textContent==='负向提示词')?.querySelector('textarea')`;
  assert.equal(await ev(`${roleNegative}?.value`), beforeSceneSave.defaultNegativePrompt);
  await setInput(roleNegative, 'extra fingers, motion blur');
  await clickImageSave();
  await imageSaved(roleA.roleId, img1.serviceId);
  assert.equal((await request(`/v1/roles/${roleA.roleId}/scene-image`)).settings.negativePrompt, 'extra fingers, motion blur');
  await openImage();
  await expandDisclosure('画面描述', sheet);
  assert.equal(await ev(`${styleChoice}.value`), 'watercolor');
  assert.equal(await ev(`${drawingInfo}.value`), '冷暖分明，保留纸白');
  await clickWhen(imageButton('恢复默认负向提示词'));
  await until(() => ev(`${roleNegative}?.value===${JSON.stringify(beforeSceneSave.defaultNegativePrompt)}`), 'negative-default-restored');
  await clickImageSave();
  await imageSaved(roleA.roleId, img1.serviceId);
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active', '保存生图配置不暂停角色');

  // 给乙角色绑定备用生图后去设置删除备用生图，验证 Bug 3 修复（乙角色生图面板必须显式显示「原服务已删除」，不得视觉错显为主生图、也不得误停用角色乙）。
  await pickRole("乙角色");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='乙角色'"));
  await openImage();
  await until(() => ev("!!document.querySelector('.config-sheet .nd-image-service-row select')"));
  await setSelect("document.querySelector('.config-sheet .nd-image-service-row select')", img2.serviceId);
  await setInput("document.querySelector('.config-sheet .nd-image input[placeholder=\"moss_image_sft_int8_convrot.safetensors\"]')", 'backup-image-model.safetensors');
  await clickImageSave();
  await imageSaved(roleB.roleId, img2.serviceId);
  assert.ok(!(await request(`/v1/roles/${roleB.roleId}/scene-image`)).settings.artStyle, '甲的手选画风不能串入乙');
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'active', '保存生图配置不暂停角色乙');

  await openImage();

  // 292-R05 / 292-R06 跨页生图与在途编辑恢复回归验证：
  // 0) 出图期间修改测试画面描述、测试服饰或基础草稿参数：旧响应不得写回样图，同时「测试生图」按钮立即/可用最新草稿重测（283 §28）。
  await expandDisclosure('画面描述', sheet);
  await until(() => ev("document.querySelector('.config-sheet .nd-image-preview')?.textContent.includes('试生图参考服饰')"), '配置服务后显示试生图参考服饰');
  assert.equal(await ev("document.querySelector('.config-sheet .nd-image-preview').textContent.includes('带哪套服饰')"), false);
  const previewButton = element('.config-sheet .nd-image-preview-controls .nd-image-actions > button:first-child');
  const previewPending = `${previewButton}?.matches('[aria-busy=true][aria-disabled=true]:enabled') && ${previewButton}.textContent.includes('正在出图')`;
  const previewReady = `${previewButton}?.matches(':enabled:not([aria-busy=true], [aria-disabled=true])') && ${previewButton}.textContent.trim() === '测试生图'`;
  const inFlightEdit1 = comfyB.holdNextPrompt('r06-inflight-edit-1-prompt');
  await until(() => ev(previewReady), 'r06-preview-focusable-before-start');
  await ev(`${previewButton}.focus({ preventScroll: true })`);
  await ev(`(() => {
    const button = ${previewButton};
    const timing = window.previewBusyTiming = {};
    button.addEventListener('click', () => {timing.start = performance.now()}, {capture:true, once:true});
    const observer = new MutationObserver(() => {
      if (!button.matches('[aria-busy=true][aria-disabled=true]')) return;
      const spinner = !!button.querySelector('.spinner');
      timing.initialSpinner ??= spinner;
      if (spinner) { timing.shown = performance.now() - timing.start; observer.disconnect(); }
    });
    observer.observe(button, {attributes:true,childList:true,subtree:true});
  })()`);
  const promptsBeforeFirstClick = comfyB.prompts.length;
  await clickWhen(previewButton);
  await inFlightEdit1.arrived;
  await until(() => ev(previewPending), 'r06-inflight-busy-1');
  assert.equal(await ev(`document.activeElement === ${previewButton}`), true, '出图等待期间应保留测试按钮的焦点');
  assert.equal(await ev(`${previewButton}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`), false, '等待期间应拦截重复提交');
  await until(() => ev("window.previewBusyTiming.shown > 0"), '持续忙碌显示 spinner');
  const spinnerTiming = await ev('window.previewBusyTiming');
  assert.equal(spinnerTiming.initialSpinner, false);
  assert.ok(spinnerTiming.shown >= 300, JSON.stringify(spinnerTiming));
  console.log('测试生图按钮', JSON.stringify(spinnerTiming));
  await setInput("document.querySelector('.config-sheet .nd-image-preview input')", '雨夜霓虹街景');
  await until(() => ev(previewReady), 'r06-button-restored-after-prompt-edit');
  inFlightEdit1.release();
  await delay(250);
  assert.equal(comfyB.prompts.length, promptsBeforeFirstClick + 1, '解开挂起请求后只应记录首次点击发出的生图请求');
  assert.equal(await ev("!!document.querySelector('.config-sheet .nd-image-figure')"), false, '出图期间改画面描述后，旧响应不得渲染样图');

  const inFlightEdit2 = comfyB.holdNextPrompt('r06-inflight-edit-2-prompt');
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image-preview button')].find(x=>x.textContent==='测试生图')");
  await inFlightEdit2.arrived;
  await until(() => ev(previewPending), 'r06-inflight-busy-2');
  await setSelect("document.querySelector('.config-sheet .nd-image-preview select')", outfitB.outfitId);
  await setInput("document.querySelector('.config-sheet .nd-image textarea')", '银灰挑染，冷静眼神');
  await setInput("document.querySelector('.config-sheet .nd-image-preview input')", '窗边微光特写');
  await until(() => ev(previewReady), 'r06-button-restored-after-draft-edit');
  inFlightEdit2.release();
  await delay(250);
  assert.equal(await ev("!!document.querySelector('.config-sheet .nd-image-figure')"), false, '出图期间改服饰与草稿后，旧响应不得渲染样图');
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image-preview button')].find(x=>x.textContent==='测试生图')");
  await until(() => ev("(() => { const img = document.querySelector('.config-sheet .nd-image-figure img'); const cap = document.querySelector('.config-sheet .nd-image-figure figcaption')?.textContent || ''; return !!(img && img.complete && img.naturalWidth > 0 && cap.includes('银灰挑染，冷静眼神') && cap.includes('窗边微光特写')); })()"), 'r06-repreview-with-latest-draft');

  // 验证已有样图时再次出图并在途中改写画面描述：旧在途响应不得覆盖现有样图，随后仍可用最新草稿重测。
  await setInput("document.querySelector('.config-sheet .nd-image-preview input')", '将被放弃的旧出图描述');
  const inFlightEdit3 = comfyB.holdNextPrompt('r06-inflight-edit-3-prompt');
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image-preview button')].find(x=>x.textContent==='测试生图')");
  await inFlightEdit3.arrived;
  await until(() => ev(previewPending), 'r06-inflight-busy-3');
  await setInput("document.querySelector('.config-sheet .nd-image-preview input')", '最终稳定新描述');
  await until(() => ev(previewReady), 'r06-button-restored-with-existing-preview');
  inFlightEdit3.release();
  await delay(250);
  assert.equal(await ev("document.querySelector('.config-sheet .nd-image-figure figcaption')?.textContent.includes('将被放弃的旧出图描述')"), false, '已有样图时在途编辑，旧响应不得覆盖样图');

  // 1) 在乙角色探测备用生图（得到 backup-image-model.safetensors 候选）并以最新草稿测试生图，验证草稿字段保留。
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image button')].find(x=>x.textContent==='测试连接')");
  await imageNotice('已确认模型「backup-image-model.safetensors」');
  const beforeStep1Prompts = comfyB.prompts.length;
  await clickWhen("[...document.querySelectorAll('.config-sheet .nd-image-preview button')].find(x=>x.textContent==='测试生图')");
  await until(() => comfyB.prompts.length > beforeStep1Prompts && ev(`(() => { const img = document.querySelector('.config-sheet .nd-image-figure img'); const cap = document.querySelector('.config-sheet .nd-image-figure figcaption')?.textContent || ''; return !!(img && img.complete && img.naturalWidth > 0 && cap.includes('最终稳定新描述') && (${previewReady})); })()`), 'r06-preview-before-disable');

  // 2) 先保存角色纸笺中的基础草稿，再走公开设置入口。全局停用只暂停乙，
  // 返回后不能沿用旧探测和试生图结果；已保存的停用绑定仍可随其他字段保存。
  await clickImageSave();
  await imageSaved(roleB.roleId, img2.serviceId);
  assert.equal(await bothActive(), true, '保存生图配置保持甲乙活动');
  await openImage();
  await imageSettings('在设置中管理 →');
  await waitService('备用生图');
  const image2Switch = element('[role=switch][aria-label="全局启用备用生图"]');
  await clickWhen(image2Switch, 'img2-disable-btn');
  await until(async () => (await request('/v1/image-services')).items.find(service => service.serviceId === img2.serviceId)?.enabled === false, 'img2-disabled');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active', '全局停用不能暂停无关角色甲');
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'stopped', '全局停用需暂停依赖角色乙');
  await resumePaused();
  await until(bothActive);
  await returnRole();
  await openImage();
  await imageNotice('所选服务已全局停用');
  assert.equal(await ev(`document.querySelectorAll('${image} .ui-combobox-options [role=option]').length`), 0);
  assert.equal(await ev(`!!${field('.nd-image-figure')}`), false);
  assert.equal(await ev(`${field('textarea[aria-label="基础锚点提示词"]')}?.value`), '银灰挑染，冷静眼神');
  const option = field(`option[value="${img2.serviceId}"]`);
  assert.equal(await ev(`${option}?.disabled`), true, '全局停用的服务不能新选用');
  assert.match(await ev(`${option}?.textContent`), /已全局停用，不能选用/);
  await expandDisclosure('高级 · 尺寸与采样', sheet);
  await setInput(field('.nd-image-grid input[type=number]'), '896');
  await clickImageSave();
  await until(async () => {
    const { settings } = await request(`/v1/roles/${roleB.roleId}/scene-image`);
    return settings?.serviceId === img2.serviceId && settings.width === 896;
  }, 'retained disabled binding is saved with other fields');
  assert.equal(await bothActive(), true, '停用服务绑定的其他字段保存同样不暂停角色');

  // 3) 恢复服务，再发起在途出图并离开纸笺。关闭后的晚到结果和改连接前的候选都不能显示。
  await openImage();
  await imageSettings('去启用「备用生图」');
  await waitService('备用生图');
  await clickWhen(image2Switch, 'img2-enable-btn');
  await until(async () => (await request('/v1/image-services')).items.find(service => service.serviceId === img2.serviceId)?.enabled === true, 'img2-reenabled');
  await until(() => ev(`${image2Switch}?.getAttribute('aria-checked') === 'true' && !${image2Switch}?.disabled`), 'image enable request finished in renderer');
  assert.equal(await bothActive(), true, '重新启用无需暂停');
  await returnRole();
  await openImage();
  await clickWhen(imageButton('读取模型列表'));
  await imageNotice('已读取 1 个模型');
  const slowPreview = comfyB.holdNextPrompt('r06-slow-preview-prompt');
  await clickWhen(imageButton('测试生图'));
  await slowPreview.arrived;
  await imageSettings('在设置中管理 →');
  await waitService('备用生图');
  await editService();
  await setInput(groupInput('连接'), `${comfyB.baseUrl}/alternate`);
  await clickWhen(saveButton(true), 'pause for connection maintenance');
  slowPreview.release();
  await waitService('备用生图');
  await resumePaused();
  await until(bothActive);
  await returnRole();
  await openImage();
  assert.equal(await ev(`document.querySelectorAll('${image} .ui-combobox-options [role=option]').length`), 0);
  assert.equal(await ev(`!!${field('.nd-image-figure')}`), false, '修改连接后，旧试生图不得写回');
  assert.equal(await ev(`${field('textarea[aria-label="基础锚点提示词"]')}?.value`), '银灰挑染，冷静眼神');

  // 4) 服务有活动依赖时禁止删除。先经角色状态停止乙，再删除，返回验证保留失效绑定。
  await clickWhen(imageButton('测试连接'));
  await imageNotice('已确认模型「backup-image-model.safetensors」');
  await clickWhen(imageButton('测试生图'));
  await until(() => ev(`${field('.nd-image-figure img')}?.naturalWidth > 0`), 'r06-preview-before-delete');
  const slowProbe = comfyB.holdNextObjectInfo('r06-slow-probe-object-info');
  await clickWhen(imageButton('读取模型列表'));
  await slowProbe.arrived;
  await imageSettings('在设置中管理 →');
  await waitService('备用生图');
  const deleteImage2 = button('删除生图服务…');
  await until(() => ev(`${deleteImage2}?.disabled`), 'active dependency blocks image deletion');
  await tab('角色管理');
  await clickWhen(`${poster('乙角色')}.querySelector('.config-status-actions button')`);
  await until(async () => (await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state === 'stopped', 'stop dependent role');
  slowProbe.release();
  await tab('模型服务');
  await clickWhen(button('生图', '.config-kind-tabs'));
  await selectService('备用生图');
  await clickWhen(deleteImage2);
  await clickWhen(sheetButton('删除'));
  await until(async () => (await request('/v1/image-services')).items.length === 1, 'img2-deleted');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active');
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'stopped');
  await returnRole();
  await openImage();
  await imageNotice('当前所选生图服务已不存在');
  await expandDisclosure('画面描述', sheet);
  assert.equal(await ev(`document.querySelectorAll('${image} .ui-combobox-options [role=option]').length`), 0);
  assert.equal(await ev(`!!${field('.nd-image-figure')}`), false);
  assert.equal(await ev(`${field('textarea[aria-label="基础锚点提示词"]')}?.value`), '银灰挑染，冷静眼神');
  assert.equal(await ev(`${field('.nd-image-service-row select')}?.value`), img2.serviceId, '保留失效服务标识');
  await setInput(field('textarea[aria-label="基础锚点提示词"]'), '验证失效服务不能保存');
  await clickImageSave();
  await imageNotice('服务已不存在');
  assert.equal((await request(`/v1/roles/${roleB.roleId}/activity`)).activity.state, 'stopped');
  await setSelect(field('.nd-image-service-row select'), img1.serviceId);
  await clickImageSave();
  await imageSaved(roleB.roleId, img1.serviceId);
  await openSettings();
  await tab('角色管理');
  await clickWhen(`${poster('乙角色')}.querySelector('.config-status-actions button')`);
  await until(bothActive, 'resume rebound role B');
  await returnRole();
  await tab('模型');

  // === 链路 6：全局语音添加、角色参考音频暂存、试听、原子保存及启停 ===
  await pickRole("甲角色");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), 'switch-to-a-for-voice');
  await openVoice();
  await clickWhen(button('添加语音服务', voice));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings' && document.querySelector('.config-kind-tabs button[aria-pressed=true]')?.textContent==='语音' && document.querySelector('.config-sheet h3')?.textContent.endsWith('添加语音服务')"), 'open-add-voice-service');
  await setInput(field('input[aria-label="语音服务名称"]'), '主本地语音');
  await setInput(field('input[aria-label="语音服务地址"]'), tts.baseUrl);
  await clickWhen(sheetButton('测试连接'));
  await until(() => ev("document.querySelector('.config-sheet')?.innerText.includes('服务未提供引擎列表')"), 'global-tts-probe');
  await clickWhen(sheetButton('添加'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config' && !!document.querySelector('.config-sheet .nd-voice')"), '回到原语音编辑器');
  const voiceSvc = (await request('/v1/voice-services')).items[0];
  assert.ok(voiceSvc?.serviceId && voiceSvc.name === '主本地语音', '全局语音服务已写入后端');
  await until(() => ev(`${field('select[aria-label="语音服务"]')}?.value===${JSON.stringify(voiceSvc.serviceId)}`), 'role-picked-voice-svc');
  await until(() => ev("document.querySelector('.config-sheet .nd-voice-probe')?.textContent.includes('local-fake-tts')"), 'tts-probe-carried');

  const refMode = `[...document.querySelectorAll('${voice} select')].find(select=>[...select.options].some(option=>option.value==='cross_language'))`;
  await setSelect(refMode, 'cross_language');
  const docVoice = await cmd('DOM.getDocument');
  const voiceInput = await cmd('DOM.querySelector', { nodeId: docVoice.root.nodeId, selector: `${voice} input[type=file]` });
  await cmd('DOM.setFileInputFiles', { nodeId: voiceInput.nodeId, files: [wavPath] });
  await until(() => ev("document.querySelector('.config-sheet .nd-voice')?.innerText.includes('待上传：sample.wav')"), 'voice-staged');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/voice/references`)).items.length, 0, '暂存期不得上传参考音频');

  await clickWhen(button('生成试听', voice));
  await until(() => tts.synthCalls.length === 1 && tts.synthCalls[0].hasCrossLang, 'voice-preview-real');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/voice/references`)).items.length, 0, '试听不得上传参考音频');

  // 需要参考文本的 zero_shot 必须在保存前拦截；错误已移入字段内部。
  await setSelect(refMode, 'zero_shot');
  await clickVoiceSave();
  const refTextField = field('textarea[aria-label="参考文本"]');
  await until(() => ev(`(() => {
    const input = ${refTextField};
    const error = input?.closest('.field')?.querySelector('.field-error');
    return input?.getAttribute('aria-invalid') === 'true'
      && !!error && error.textContent.includes('需要参考文本');
  })()`), 'voice-missing-ref-text');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active');

  await setInput(element(voice + ' textarea'), '你好，今天风很轻。');
  await clickVoiceSave();
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/voice/references`)).items.some(item => item.fileName === 'sample.wav' && item.inUse), 'voice-atomic-saved');
  const refsAfterSave = (await request(`/v1/roles/${roleA.roleId}/voice/references`)).items;
  assert.equal(refsAfterSave.length, 1);
  assert.equal(refsAfterSave[0].inUse, true);
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active', '保存声音配置不暂停角色');
  await openVoice();
  assert.equal(await ev("document.querySelector('.config-sheet .nd-voice-references button')?.disabled"), true, '使用中的参考音频不得删除');

  // 停用再启用角色语音，保留已保存的参考音频及配置。
  await clickWhen(field('.nd-voice-toggle input'));
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/voice`)).voice.enabled === false, 'role voice disabled');
  await clickWhen(field('.nd-voice-toggle input'));
  await until(async () => (await request(`/v1/roles/${roleA.roleId}/voice`)).voice.enabled === true, 'role voice re-enabled');
  await clickWhen(element('.config-sheet-x'));
  await until(() => ev("!document.querySelector('.config-sheet')"));
  assert.equal((await request(`/v1/roles/${roleA.roleId}/activity`)).activity.state, 'active', '启停角色语音不暂停角色');
  const voiceAfterToggle = await request(`/v1/roles/${roleA.roleId}/voice`);
  assert.equal(voiceAfterToggle.voice.voiceSource.referenceAssetId, refsAfterSave[0].assetId, '启停保留参考音频');

  // 小屏 + 夜间主题抽查
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await clickWhen("[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('晚风电台'))");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.uiPreset==='nightwave'"));
  await delay(450);
  await shot('role-voice-night-720.png');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await clickWhen("document.querySelectorAll('.ui-theme-switcher button')[0]");
  await delay(300);

  // === 链路 7：跨角色设定草稿确认（T37）+ 进入真实对话（发送消息验证 llmB -> 点播语音 -> 手动生成过场图并查看） ===
  await clickWhen("[...document.querySelectorAll('.config-tabs button')].find(x=>x.textContent.includes('设定'))");
  await until(() => ev("!!document.querySelector('.config-role-editor:not([hidden]) input[aria-label=\"显示名\"]')"));
  await setInput("document.querySelector('.config-role-editor:not([hidden]) input[aria-label=\"显示名\"]')", '甲角色未保存草稿');
  await until(() => ev("!!document.querySelector('.config-tabs [aria-current=page] .tab-dot')"), 'profile draft visible');
  await pickRole("乙角色");
  // 3a4ac9a 起跨角色脏草稿走 T37 纸笺（原角色墙的三选一提示已移除）。
  await until(() => ev("!!document.querySelector('.config-sheet') && document.querySelector('.config-sheet').textContent.includes('还没保存')"), 'dirty-prompt-visible');
  await clickWhen("[...document.querySelectorAll('.config-sheet button')].find(x=>x.textContent==='放弃并切换')");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='乙角色'"));
  await pickRole("甲角色");
  await until(() => ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), 'switch-to-a-for-chat');
  assert.equal(await ev("document.querySelector('.config-role-editor:not([hidden]) input[aria-label=\"显示名\"]')?.value"), '甲角色', 'T37 放弃后保留已保存的角色名');
  assert.equal(await ev(`(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  })()`), false, 'T37 放弃最后一份用户草稿后无需拦截离开');
  await clickWhen("[...document.querySelectorAll('.ui-dock-item')].find(button=>button.textContent.includes('对话'))");
  assert.deepEqual(errors, [], '离开配置页进入对话时没有本机确认或渲染异常');
  await require('../helpers/open-direct-chat.cjs').openDirectChat(ev, '甲角色');
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='conversation' && document.querySelector('.dialogue-connection')?.dataset.state==='open'"), 'dialogue-open');
  await shot('dialogue-ready.png');

  const llmBCallsBeforeChat = llmB.chatCalls.length;
  const ttsCallsBeforeChat = tts.synthCalls.length;
  const composer = "document.querySelector('.dialogue-composer textarea')";
  assert.equal(await ev(`document.getElementById(${composer}.getAttribute('aria-describedby'))?.textContent`), 'Enter 发送 · Shift + Enter 换行');
  await ev(`${composer}.focus()`);
  await cmd('Input.insertText', { text: '看看窗外，' });
  await pressKey('Enter', 13, 8);
  assert.equal(await ev(`${composer}.value`), '看看窗外，\n', 'Shift + Enter 应在草稿中换行');
  assert.equal(llmB.chatCalls.length, llmBCallsBeforeChat);
  await cmd('Input.insertText', { text: '风怎么样？' });
  await pressKey('Enter', 13);
  await until(() => llmB.chatCalls.length > llmBCallsBeforeChat, 'llmB-called-after-repoint');
  assert.equal(llmB.chatCalls.at(-1).auth, 'Bearer key-b2', '修改模型连接并恢复活动后，对话应使用最新地址与新密钥');

  // 验证 DL-228：点击左侧立绘／舞台、点击下方输入推进区、按空格键均可推进下一句。
  await until(() => ev("document.querySelector('.dialogue-stage')?.dataset.canAdvance==='true'"), 'first-segment-can-advance');
  const stageCountBefore = await ev("document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length");
  await clickWhen("document.querySelector('.dialogue-stage')");
  await until(() => ev(`document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length > ${stageCountBefore}`), 'advance-by-stage-click');
  const zoneCountBefore = await ev("document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length");
  await clickWhen("document.querySelector('.dialogue-advance-bar .dialogue-advance-meta')");
  await until(() => ev(`document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length > ${zoneCountBefore}`), 'advance-by-bottom-zone');
  await until(() => ev("[...document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble')].some(x=>x.textContent.includes('今天的风很轻呢')) && !document.querySelector('.dialogue-waiting') && !!document.querySelector('.dialogue-composer')"), 'assistant-reply-visible');

  // 再发一句验证按空格键（focus 在 body 时不误滚动且可直接推进）。
  await setInput(composer, '晚上风大吗？');
  await clickWhen("document.querySelector('.dialogue-send')");
  await until(() => ev("document.querySelector('.dialogue-stage')?.dataset.canAdvance==='true'"), 'second-reply-can-advance');
  const spaceCountBefore = await ev("document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length");
  await ev("document.activeElement?.blur?.()");
  await pressKey(' ', 32);
  await until(() => ev(`document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble, .dialogue-message.assistant .dialogue-direction').length > ${spaceCountBefore}`), 'advance-by-space');
  await until(async () => {
    const canAdv = await ev("document.querySelector('.dialogue-messages')?.dataset.canAdvance==='true'");
    if (canAdv) await ev("document.querySelector('.dialogue-messages')?.click()");
    return ev("!document.querySelector('.dialogue-waiting') && !!document.querySelector('.dialogue-composer')");
  }, 'second-reply-complete');

  // 触发语音合成按钮 -> 验证真实后端 /speech 调本地假 TTS（兼容预取已触发或点击按需触发）
  await clickWhen("document.querySelector('.dialogue-message.assistant .dialogue-speaker')");
  await until(() => tts.synthCalls.length > ttsCallsBeforeChat, 'dialogue-segment-tts').catch(async e => {
    console.error('DIAG tts calls:', JSON.stringify(tts.synthCalls), 'toast:', await ev("document.querySelector('.dialogue-toast')?.innerText || document.body.innerText.slice(-400)"));
    throw e;
  });

  // 触发手动过场图 -> DL-228 默认直接请求「人物与背景」并分阶段展示进度，点击查看图标支持再次点击收起，左图右上角仅保留展开按钮。
  const comfyPromptsBeforeDialogue = comfyA.prompts.length;
  const initialDraw = comfyA.holdNextPrompt('dialogue-scene-initial');
  try {
    await until(() => ev("!![...document.querySelectorAll('.dialogue-round-tools button[aria-label=\"生成过场图\"]')].at(-1)"), 'draw-scene-btn');
    await clickWhen("[...document.querySelectorAll('.dialogue-round-tools button[aria-label=\"生成过场图\"]')].at(-1)");
    assert.equal(await ev("document.querySelector('.dialogue-scene-options')"), null, '初次点击生成不再弹出图层二选一窗口');
    await initialDraw.arrived;
    await until(() => ev("!!document.querySelector('.dialogue-scene-pending')"), 'scene-pending-stage-label');
  } finally {
    initialDraw.release();
  }
  await until(() => comfyA.prompts.length > comfyPromptsBeforeDialogue, 'dialogue-comfy-called');
  await until(() => ev("!!document.querySelector('.dialogue-round-tools button[aria-label^=\"查看\"]')"), 'scene-view-ready');
  await clickWhen("document.querySelector('.dialogue-round-tools button[aria-label^=\"查看\"]')");
  await until(() => ev("(() => { const full = document.querySelector('.dialogue-scene-full img'); return (full && full.complete && full.naturalWidth > 0) || !!document.querySelector('.dialogue-stage')?.dataset.scene; })()"), 'scene-displayed');
  await until(() => ev("document.querySelector('.dialogue-round-tools button[aria-label^=\"收起\"]')?.getAttribute('aria-pressed') === 'true'"), 'scene-view-pressed');
  await shot('dialogue-scene.png');
  const daylightAction = await sceneActionStyles();
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await clickWhen("[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('晚风电台'))");
  await until(() => ev("document.documentElement.dataset.uiPreset==='nightwave' && !document.documentElement.hasAttribute('data-theme-transition')"), 'scene-nightwave');
  const nightAction = await sceneActionStyles();
  assert.notEqual(daylightAction.background, nightAction.background);
  for (const style of [daylightAction, nightAction]) {
    assert.ok(style.opacity > 0.8, '贴图图标需要可辨认的底色');
    assert.ok(parseFloat(style.border) > 0, '场景操作需保留可见描边');
    assert.equal(style.border, style.referenceBorder, '细实线应与同一画布上的 1px 设计描边一致');
    assert.equal(style.width, style.height, '图标按键应保持圆形');
    assert.ok(style.radius >= style.width / 2, '图标按键应保持圆形');
    assert.equal(style.backdrop, 'none');
  }
  assert.equal(await ev(`(() => {
    const stage = document.querySelector('.dialogue-stage').getBoundingClientRect();
    const buttons = [...document.querySelectorAll('.dialogue-scene-actions .ui-icon-button')];
    return buttons.length === 1
      && buttons[0].getAttribute('aria-label') === '展开画面'
      && buttons.every(element => {
        const button = element.getBoundingClientRect();
        return button.left > stage.left && button.right < stage.right && button.top > stage.top && button.bottom < stage.bottom;
      });
  })()`), true, '左侧场景图右上角应仅保留展开按钮并在窄窗可达');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await clickWhen("document.querySelectorAll('.ui-theme-switcher button')[0]");
  await until(() => ev("document.documentElement.dataset.uiPreset==='daylight' && !document.documentElement.hasAttribute('data-theme-transition')"), 'scene-daylight');
  // 再次点击消息末尾查看/收起图标可关闭左侧场景图，再点击可重新打开。
  await clickWhen("document.querySelector('.dialogue-round-tools button[aria-label^=\"收起\"]')");
  await until(() => ev("!document.querySelector('.dialogue-stage')?.dataset.scene && document.querySelector('.dialogue-round-tools button[aria-label^=\"查看\"]')?.getAttribute('aria-pressed') === 'false'"), 'scene-toggled-closed');
  await clickWhen("document.querySelector('.dialogue-round-tools button[aria-label^=\"查看\"]')");
  await until(() => ev("!!document.querySelector('.dialogue-stage')?.dataset.scene && document.querySelector('.dialogue-round-tools button[aria-label^=\"收起\"]')?.getAttribute('aria-pressed') === 'true'"), 'scene-toggled-open');
  assert.equal(await ev(`(() => {
    const tools = [...document.querySelectorAll('.dialogue-round-tools')].reverse().find(el => el.querySelector('button[aria-label^="收起"]'));
    const row = tools.closest('article');
    const group = [...document.querySelectorAll('article')].filter(el => el.dataset.messageId === row.dataset.messageId);
    return group.length > 1 && group.at(-1) === row
      && !!tools.querySelector('button[aria-label^="收起"]')
      && !!tools.querySelector('button[aria-label="重新生成过场图"]')
      && !tools.querySelector('button[aria-label="生成过场图"]');
  })()`), true);
  const oldImage = await ev("document.querySelector('.dialogue-scene-full img').src");
  const view = "document.querySelector('.dialogue-round-tools button[aria-label^=\"收起\"]')";
  const regenerate = "document.querySelector('.dialogue-round-tools button[aria-label=\"重新生成过场图\"]')";
  await ev(`${view}.focus()`);
  await pressKey('Tab', 9);
  assert.equal(await ev(`${regenerate} === document.activeElement && getComputedStyle(${regenerate}).outlineStyle === 'solid'`), true);
  const promptsBeforeRedraw = comfyA.prompts.length;
  const llmCallsBeforeCustomRedraw = llmB.chatCalls.length;
  // 按 Enter 打开重生成弹窗 -> 预填上次完整提示词，支持手工改词直接出图且不再调用模型规划。
  await pressKey('Enter', 13);
  await until(() => ev("!!document.querySelector('.dialogue-regenerate-modal textarea')"), 'regenerate-modal-open');
  const prefilledPrompt = await ev("document.querySelector('.dialogue-regenerate-modal textarea').value");
  assert.ok(prefilledPrompt.length > 0 && prefilledPrompt.includes('午后书房窗边'), '重生成弹窗应预填上次正向提示词');
  const redrawNegative = "document.querySelectorAll('.dialogue-regenerate-modal textarea')[1]";
  const configuredNegative = (await request(`/v1/roles/${roleA.roleId}/scene-image`)).settings.negativePrompt;
  assert.match(configuredNegative, /^low quality, blurry, low resolution,/);
  assert.equal(await ev(`${redrawNegative}.value`), configuredNegative, '重生成应预填任务的负向提示词');
  const editedPrompt = prefilledPrompt + '\n手改追加：微风拂动窗帘';
  await setInput("document.querySelector('.dialogue-regenerate-modal textarea')", editedPrompt);
  await setInput(redrawNegative, '');
  await shot('dialogue-regenerate-modal.png');
  const redraw = comfyA.holdNextPrompt('dialogue-scene-redrawing');
  try {
    await clickWhen("[...document.querySelectorAll('.dialogue-regenerate-modal button')].find(b=>b.textContent==='使用当前提示词生成')");
    await redraw.arrived;
    await until(() => ev(`${regenerate}?.matches('[aria-busy=true][aria-disabled=true]:focus-visible') && !!document.querySelector('.dialogue-round-tools .dialogue-scene-pending')`), 'scene-redraw-keeps-focus');
    assert.equal(await ev(`getComputedStyle(${regenerate}).cursor`), 'progress', '重画等待时沿用共用按钮的忙碌光标');
    assert.equal(await ev(`${regenerate}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`), false, '重画等待时应拦截重复提交');
    assert.equal(await ev("document.querySelector('.dialogue-scene-full img')?.src"), oldImage, '等待时保留已有成图');
  } finally {
    redraw.release();
  }
  await until(() => ev(`document.querySelector('.dialogue-scene-full img')?.src !== ${JSON.stringify(oldImage)} && document.querySelector('.dialogue-scene-full img')?.naturalWidth > 0`), 'redrawn-image');
  await until(() => ev(`${regenerate}?.matches(':focus-visible:not([aria-disabled=true])')`), 'scene-redraw-finished');
  assert.equal(comfyA.prompts.length, promptsBeforeRedraw + 1);
  assert.equal(llmB.chatCalls.length, llmCallsBeforeCustomRedraw, '使用手工提示词重画不应再调用模型规划');
  assert.equal(comfyA.prompts.at(-1)?.workflow?.['4']?.inputs?.text, editedPrompt, 'ComfyUI 应直接收到手工编辑后的提示词');
  assert.equal(comfyA.prompts.at(-1)?.workflow?.['5']?.inputs?.text, '', '负向提示词清空后需送入空字符串');
  // 再次点开重生成弹窗 -> 选择「重新调用模型生成」验证模型重规划分支。
  await clickWhen(regenerate);
  await until(() => ev("!!document.querySelector('.dialogue-regenerate-modal textarea')"), 'regenerate-modal-open-2');
  assert.equal(await ev("document.querySelector('.dialogue-regenerate-modal textarea').value"), editedPrompt, '再次重生成应预填上一次手改提示词');
  assert.equal(await ev(`${redrawNegative}.value`), '', '重画后应保留该任务的空负向词');
  await setInput(redrawNegative, 'motion blur, excessive grain');
  const llmCallsBeforeReplan = llmB.chatCalls.length;
  await clickWhen("[...document.querySelectorAll('.dialogue-regenerate-modal button')].find(b=>b.textContent==='重新调用模型生成')");
  await until(() => comfyA.prompts.length >= promptsBeforeRedraw + 2, 'replan-comfy-finished');
  assert.ok(llmB.chatCalls.length > llmCallsBeforeReplan, '重新调用模型生成应再次调用规划模型');
  assert.equal(comfyA.prompts.at(-1)?.workflow?.['5']?.inputs?.text, 'motion blur, excessive grain');
  assert.equal((await request(`/v1/roles/${roleA.roleId}/scene-image`)).settings.negativePrompt, configuredNegative);
  await until(() => ev(`!document.querySelector('.dialogue-round-tools .dialogue-scene-pending')`), 'replan-settled');
  // 已有多版人物图的旧回复又生成背景图时，聊天、历史和已经打开的舞台都要切换到同一张。
  const roundId = await ev("[...document.querySelectorAll('.dialogue-round-tools')].reverse().find(el => el.querySelector('button[aria-label^=\"收起\"]') || el.querySelector('button[aria-label^=\"查看\"]')).closest('article').dataset.messageId");
  const mainWindow = (await request(`/v1/roles/${roleA.roleId}/windows`)).items.find(item => item.kind === 'main');
  await request(`/v1/roles/${roleA.roleId}/windows/${mainWindow.windowId}/messages/${roundId}/scene-images`, jsonReq({ idempotencyKey: 'second-layer-for-same-reply', layerMode: 'background' }));
  await until(() => ev(`(() => {
    const rows = [...document.querySelectorAll('article')].filter(row => row.dataset.messageId === ${JSON.stringify(roundId)});
    const tools = rows.at(-1)?.querySelector('.dialogue-round-tools');
    const views = tools?.querySelectorAll('button[aria-label^="收起"], button[aria-label^="查看"]') ?? [];
    const regens = tools?.querySelectorAll('button[aria-label="重新生成过场图"]') ?? [];
    return rows.length > 0 && views.length === 1 && views[0].getAttribute('aria-label') === '收起背景图' && regens.length === 1
      && document.querySelector('.dialogue-stage').dataset.scene === 'background';
  })()`), 'one-scene-per-reply-across-layers');
  // 实际生成的背景图允许淡入，立绘和地点底图必须与句段同步，减少动效时全部直出。
  const stageFade = () => ev(`(() => {
    const stage = document.querySelector('.dialogue-stage');
    const fades = image => {
      const style = getComputedStyle(image);
      const durations = style.transitionDuration.split(',').map(parseFloat);
      return style.transitionProperty.split(',').some((key, i) =>
        ['opacity', 'all'].includes(key.trim()) && durations[i % durations.length] > 0);
    };
    return {
      portrait: fades(stage.querySelector('img[alt="角色立绘"]')),
      location: fades(stage.querySelector('[data-location-background] img')),
      backdrop: fades(stage.querySelector('img[data-scene-art]')),
    };
  })()`);
  await until(() => ev(`['img[alt="角色立绘"]', 'img[data-scene-art]'].every(selector => {
    const image = document.querySelector('.dialogue-stage ' + selector);
    return image?.naturalWidth && image.getClientRects().length &&
      getComputedStyle(image).visibility === 'visible' && Number(getComputedStyle(image).opacity) > 0;
  })`), 'background-scene-ready');
  assert.ok(await ev(`!!document.querySelector('.dialogue-stage img[alt="角色立绘"]').closest('[aria-hidden=true]')`),
    '装饰立绘不重复参与读屏');
  assert.deepEqual(await stageFade(), { portrait: false, location: false, backdrop: false });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'no-preference' }] });
  await until(() => ev("document.querySelector('.dialogue-page')?.dataset.motion === 'full'"), 'stage-full-motion');
  assert.deepEqual(await stageFade(), { portrait: false, location: false, backdrop: true });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'reduce' }] });
  await until(() => ev("document.querySelector('.dialogue-page')?.dataset.motion === 'reduced'"), 'stage-reduced-motion');
  await clickWhen("document.querySelector('.dialogue-history-button')");
  await until(() => ev("!!document.querySelector('.dialogue-history .dialogue-history-entry')"), 'history-entries-open');
  assert.equal(await ev(`document.querySelectorAll('.dialogue-history-entry .dialogue-scene-chip, .dialogue-history [aria-label^="查看"][aria-label$="场景图"]').length`), 0, 'DL-217：历史面板不保留场景图入口');
  await clickWhen("document.querySelector('.dialogue-history-close')");
  for (const [prompt, selector] of [['请列出两项权限', '.dialogue-document h3'], ['请返回清单原文', 'pre.dialogue-document']]) {
    await setInput("document.querySelector('.dialogue-composer textarea')", prompt);
    await clickWhen("document.querySelector('.dialogue-send')");
    await until(() => ev(`!!document.querySelector(${JSON.stringify(selector)})`), prompt);
    assert.equal(await ev(`(() => {
      const row = document.querySelector(${JSON.stringify(selector)}).closest('article');
      return [...document.querySelectorAll('article')].filter(el => el.dataset.messageId === row.dataset.messageId).length === 1
        && !row.querySelector('.dialogue-speaker');
    })()`), true);
  }
  assert.equal(await ev("document.querySelector('.dialogue-document li strong').textContent"), '查看');
  assert.equal(await ev("document.querySelector('pre.dialogue-document').textContent"), '{\n  "note": "（不要拆开）",\n  "ids": [1, 2]\n}');
  await shot('dialogue-formatted.png');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    realBackend: true,
    structuredReplyRendered: true,
    sceneRedrawnFromStage: true,
    navigationBug1Fixed: true,
    navigationBug2Fixed: true,
    modelMainAndSelectivePauseBranch: true,
    modelUpdatedUsedInChat: true,
    extensionBindAndCleanup: true,
    engineeringSettingsAndDraftRefresh: true,
    hiddenPiBindingPreserved: true,
    imageServiceConvergedNoInlineCreate: true,
    imageSiteChangeGuardedBeforePause: true,
    imageDeletedServiceGuardedAndDisplayed: true,
    disabledImageOptionGuardedAndExistingBindingRetained: true,
    imageCrossPageProbeAndPreviewInvalidated: true,
    imageInFlightDraftEditRecoversPreviewButton: true,
    electronExecutableSource: electronInfo.source,
    electronExecutableResolvedFromDesktop:
      electronInfo.source === 'desktop-local' || electronInfo.source === 'desktop-node-resolve',
    voiceStagedZeroWritePreviewAtomicSave: true,
    dialogueChatVoiceSceneE2E: true,
    errors,
  }, null, 2));
}

run().catch(async error => {
  process.exitCode = 1;
  console.error(error, errors, '\n--- BACKEND LOG ---\n', backendLog.slice(-1500), '\n--- ELECTRON LOG ---\n', electronLog.slice(-1000));
  await recordFailure(error);
}).finally(async () => {
  for (const release of [...releaseAllHolds]) { try { release(); } catch {} }
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); ws.close(); } } catch {}
  await delay(300);
  if (electron && electron.exitCode === null) electron.kill();
  if (backend && backend.exitCode === null) backend.kill();
  for (const s of closeServers) { try { s.closeAllConnections?.(); s.close(); } catch {} }
  await delay(500);
  try { if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('nowadays-chain-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
