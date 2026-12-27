'use strict';

// DL-235 第二阶段桌面端全链路 E2E 核验：
// 多文件阶段卡导入预览 + AI 辅助整理 + 新建落库 -> 角色设定页阶段编辑与保存 ->
// 对话前切换开场白（发送后隐藏锁定）-> 场景弹窗阶段切换与锁定。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { button, configControls, editor, element, setValue } = require('../helpers/config-page-controls.cjs');
const { repoRoot: root, backendDir } = require('../helpers/paths.cjs');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nowadays-staged-e2e-'));
const choiceFile = path.join(temp, 'import-choice.json');
const emptyPresets = path.join(temp, 'presets');
fs.mkdirSync(emptyPresets, { recursive: true });
const stage1Path = path.join(temp, 'stage1.md');
const stage2Path = path.join(temp, 'stage2.md');
const stage2AlternatePath = path.join(temp, 'stage2_fix.md');

fs.writeFileSync(stage1Path, [
  '# 阶段一：初见（林栖）',
  '',
  '## 核心人物定位',
  '- **性格核心**：克制、机警的旧书店管理员。',
  '',
  '## 互动风格与阶段门控',
  '- **现场表现**：说话温和，视线常落在书页折痕上。',
  '- **【阶段升级触发器】**：当用户主动归还那本失踪的蓝皮手抄本后进入阶段二。',
  '',
  '## 第一人称对话示例',
  '### 书店试探',
  '- **用户**：这本书借我看看。',
  '- **林栖**：她把书脊轻轻压回柜台里：“非卖品，不过你可以在店里翻完。”',
  '',
  '## 第一阶段开场白',
  '书店的风铃轻轻响了一声，{{char}}从木梯上探下身来：“请问要找什么书？”',
].join('\n'));

fs.writeFileSync(stage2Path, [
  '# 阶段二：信任共谋（林栖）',
  '',
  '## 核心人物定位',
  '- **性格核心**：确认伙伴关系，不再隐瞒手抄本秘密。',
  '',
  '## 互动风格与阶段门控',
  '- **终局说明**：已达最终阶段。',
  '',
  '## 第二阶段开场白',
  '门锁咔哒一声落定，{{char}}把蓝皮手抄本摊开在台灯下：“既然到了这里，我就不瞒你了。”',
].join('\n'));
fs.copyFileSync(stage2Path, stage2AlternatePath);

function createPngWithCcv3(payload) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.from([0, 32, 96, 160]));
  const base64Json = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const tExt = makeChunk('tEXt', Buffer.concat([Buffer.from('ccv3', 'latin1'), Buffer.from([0]), Buffer.from(base64Json, 'utf8')]));
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), tExt, makeChunk('IEND', Buffer.alloc(0))]);
}

const detectivePngPath = path.join(temp, 'detective.png');
fs.writeFileSync(detectivePngPath, createPngWithCcv3({
  spec: 'chara_card_v3',
  data: {
    name: '绯月侦探',
    description: '雨夜调查失踪案的独行侦探。',
    personality: '冷静、毒舌但守信。',
    scenario: '1920 年代雾都侦探事务所。',
    first_mes: '门铃响起，{{char}}抬眼看向{{user}}。',
    character_book: {
      name: '雾都档案',
      entries: [
        { keys: ['钟楼'], content: '雾都钟楼每逢午夜鸣响三声。', enabled: true },
        { keys: ['手杖'], content: '侦探的黑檀木手杖内藏信号弹。', enabled: true },
      ],
    },
  },
}));

const hostToken = require('node:crypto').randomBytes(32).toString('hex');
const hostHeaders = { 'X-Nowadays-Host-Token': hostToken };
const node = process.execPath;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label = '') {
  let last;
  for (const start = Date.now(); Date.now() - start < 30000;) {
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await delay(100);
  }
  throw Error(`等待超时${label ? `(${label})` : ''}: ${last || ''}`);
}

let backend, electron, ws, openaiServer, backendLog = '', electronLog = '', nextId = 0, base = '';
const waiting = new Map(), errors = [];

function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function ev(expression) {
  const result = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
const { click, expandDisclosure, pickRole, tab } = configControls(ev, until);
async function request(route, options = {}) {
  const response = await fetch(base + route, { ...options, headers: { ...hostHeaders, ...options.headers } });
  const body = await response.json();
  if (!response.ok) throw Error(`${response.status} ${route}: ${JSON.stringify(body)}`);
  return body;
}
const jsonReq = (body, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const assistedRule = {
  toStageId: 'stage_2', trigger: '归还蓝皮手抄本', exclude: '复述不算。',
  evidenceMode: 'progressive', actorScope: 'mutual', minimumDistinctEvents: 3,
};

function startFakeOpenAi() {
  return new Promise(resolve => {
    openaiServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const url = (req.url || '/').split('?')[0];
      if (req.method === 'GET' && url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-chat-v1', object: 'model' }] }));
        return;
      }
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const sys = String(body.messages?.[0]?.content || '');
        let reply = '好的，书在这里。';
        if (sys.includes('pong')) reply = 'pong';
        else if (sys.includes('你是人物编辑')) {
          const samples = JSON.parse(body.messages.at(-1).content);
          reply = JSON.stringify(samples.map(item => [item.id, '不愿借出珍本，委婉说明自己的选择']));
        }
        else if (sys.includes('角色卡结构化归类器')) {
          reply = JSON.stringify({
            spec: 'nowadays.stage-card-bundle/v1',
            name: '林栖',
            defaultStageId: 'stage_1',
            stages: [
              {
                stageId: 'stage_1', order: 1, title: '初见（AI整理）',
                profile: '克制、机警的旧书店管理员。',
                style: '说话温和。',
                examples: [{ title: '书店试探', user: '这本书借我看看。', assistant: '她把书脊轻轻压回柜台里：“非卖品。”' }],
                transitions: [assistedRule],
              },
              {
                stageId: 'stage_2', order: 2, title: '信任共谋',
                profile: '确认伙伴关系，不再隐瞒手抄本秘密。',
                examples: [], transitions: [],
              },
            ],
            greetings: [
              { id: 'greet_stage_1', title: '阶段一开场：书店风铃', content: '书店的风铃轻轻响了一声，{{char}}从木梯上探下身来：“请问要找什么书？”', stageId: 'stage_1' },
              { id: 'greet_stage_2', title: '阶段二开场：台灯手抄本', content: '门锁咔哒一声落定，{{char}}把蓝皮手抄本摊开在台灯下：“既然到了这里，我就不瞒你了。”', stageId: 'stage_2' },
            ],
          });
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404); res.end();
    });
    openaiServer.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${openaiServer.address().port}/v1`);
    });
  });
}

async function run() {
  const openaiUrl = await startFakeOpenAi();
  backend = spawn(node, ['--import', 'tsx', 'src/main.ts', '--app-root', path.join(temp, 'app'), '--port', '0', '--preset-assets-dir', emptyPresets], { cwd: backendDir, env: { ...process.env, NOWADAYS_HOST_TOKEN: hostToken }, windowsHide: true });
  backend.stdout.on('data', d => backendLog += d);
  backend.stderr.on('data', d => backendLog += d);
  const port = await until(() => /"event":"listening","host":"[^"]+","port":(\d+)/.exec(backendLog)?.[1], 'backend-listen');
  base = `http://127.0.0.1:${port}`;

  // 预先创建一个已启用的模型资源，供 AI 辅助整理和对话绑定直接使用
  const modelRes = await request('/v1/resources', jsonReq({
    kind: 'model',
    name: 'E2E 离线模型',
    enabled: true,
    config: { protocol: 'openai-chat', baseUrl: openaiUrl, modelName: 'mock-chat-v1' },
  }));
  const resourceId = modelRes.resourceId;

  const env = { ...process.env, NOWADAYS_TEST_IMPORT_CHOICE: choiceFile, NOWADAYS_BACKEND_URL: base, NOWADAYS_APP_ROOT: path.join(temp, 'desktop'), NOWADAYS_HOST_TOKEN: hostToken, NOWADAYS_SKIP_ROLE_PICKER: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  electron = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, path.join(__dirname, '../helpers/import-picker-main.cjs')], { env, windowsHide: true });
  electron.stdout.on('data', d => electronLog += d);
  electron.stderr.on('data', d => electronLog += d);
  const debugPort = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(electronLog)?.[1], 'cdp-port');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')), 'cdp-target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const job = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? job?.reject(message.error) : job?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  };
  await cmd('Runtime.enable');
  await cmd('Page.enable');
  const chooseFiles = async (trigger, files) => {
    await until(() => ev(`!!${trigger} && !(${trigger}).disabled`), '可选择角色来源');
    assert.equal(await ev("!!document.querySelector('.role-card-import-modal, .role-module-import')"), false);
    fs.writeFileSync(choiceFile, JSON.stringify(files));
    await cmd('Runtime.evaluate', { expression: `(${trigger}).focus(); (${trigger}).click()`, userGesture: true });
    await until(() => !fs.existsSync(choiceFile), '打开原生材料选择器');
  };
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  // 1. 进入设置 -> 角色 -> 点击「导入角色」上传两份阶段卡 Markdown + AI 整理前后对比与撤销
  await until(() => ev("!!document.querySelector('.ui-menu-trigger')"), 'menu-trigger');
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('设置'))"), 'menu-settings');
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('设置')).click()");
  await tab('角色管理');
  const importButton = button('导入角色', '.config-status-page');
  const dismissImport = async () => {
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(() => ev(`!document.querySelector('.role-transfer-import') && document.activeElement === ${importButton}`), '退出导入后焦点回到唯一入口');
  };
  const before = await request('/v1/roles');
  await chooseFiles(importButton, []);
  assert.equal(await ev("!!document.querySelector('.role-transfer-import')"), false);
  const invalidFile = path.join(temp, 'invalid.json');
  fs.writeFileSync(invalidFile, '{invalid');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await chooseFiles(importButton, [invalidFile]);
  await until(() => ev("document.querySelector('.role-import-feedback [role=alert]')?.innerText.includes('JSON')"), 'JSON 错误由导入窗口提示');
  await until(() => ev("document.querySelector('.role-transfer-import')?.contains(document.activeElement)"), '焦点在导入窗口中');
  assert.equal(await ev("!!document.querySelector('.role-transfer-import input:not([type=file])')"), false);
  await dismissImport();

  const broken = path.join(temp, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'manifest.json'), '{broken');
  fs.copyFileSync(stage1Path, path.join(broken, 'stage1.md'));
  await chooseFiles(importButton, [path.join(broken, 'manifest.json')]);
  await until(() => ev("document.querySelector('.role-import-feedback [role=alert]')?.innerText.includes('manifest.json')"), '坏清单标出出错文件');
  assert.equal(await ev("!!document.querySelector('.role-module-import fieldset')"), false, '坏清单不降级扫描散件');
  await dismissImport();

  const sample = path.join(backendDir, 'examples/role-materials/nowadays-files');
  await chooseFiles(importButton, [path.join(sample, 'manifest.json')]);
  await until(() => ev("document.querySelectorAll('.role-module-import fieldset').length >= 4"), '根清单按整包自动读取');
  assert.equal(await ev("document.querySelector('.role-module-import .ui-dialog-actions').getBoundingClientRect().bottom <= innerHeight"), true);
  await dismissImport();
  await chooseFiles(importButton, [path.join(sample, 'card/card.json')]);
  await until(() => ev("document.querySelector('.role-card-import-modal')?.innerText.includes('Nowadays 多阶段 JSON')"), '单张 JSON 自动进入角色卡预览');
  await dismissImport();
  assert.deepEqual(await request('/v1/roles'), before, '选择、识别和取消没有写入角色');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await chooseFiles(importButton, [stage1Path, stage2Path, stage2AlternatePath]);
  await until(() => ev("document.querySelector('.role-card-import-modal [role=alert]')?.innerText.includes('stage2_fix.md')"), 'duplicate-stage-id-error');
  await click("document.querySelector('.role-card-import-modal button[aria-label=\"移除 stage2_fix.md\"]')");
  await until(() => ev("document.querySelector('.role-card-import-modal')?.innerText.includes('共 2 个阶段')"), 'preview-2-stages');
  const previewPane = '.role-card-import-modal .stage-card-preview';
  await click(`[...document.querySelectorAll('${previewPane} summary')].find(node => node.textContent.includes('示范对白'))`);
  assert.match(await ev(`${element(previewPane)}.innerText`), /这本书借我看看/);
  await click(`document.querySelectorAll('${previewPane} [aria-label="查看阶段"] button')[1]`);
  await until(() => ev(`document.querySelectorAll('${previewPane} [aria-label="查看阶段"] button')[1].getAttribute('aria-pressed') === 'true'`), '切换预览阶段');
  await click(`[...document.querySelectorAll('${previewPane} summary')].find(node => node.textContent.includes('开场白'))`);
  assert.match(await ev(`${element(previewPane)}.innerText`), /门锁咔哒一声落定/);
  assert.doesNotMatch(await ev(`${element(previewPane)}.innerText`), /这本书借我看看/);

  await click(button('只提炼人物反应', '.role-card-import-modal'));
  await click(button('确认发送并提炼'));
  await until(() => ev("document.querySelector('.role-card-assist-diff')?.textContent.includes('人物反应 0→1 条')"), 'reaction-preview');
  await click(`document.querySelectorAll('${previewPane} [aria-label="查看阶段"] button')[0]`);
  await until(() => ev(`${element(previewPane)}.textContent.includes('这本书借我看看') && ${element(previewPane)}.textContent.includes('不愿借出珍本')`), 'original-and-reaction');
  await expandDisclosure('核对本阶段的人物反应', '.role-card-assist-diff');
  await until(() => ev("document.querySelector('.role-card-assist-diff')?.textContent.includes('不愿借出珍本')"), 'reaction-diff-expanded');
  await click(button('不采用这条', '.role-card-assist-diff'));
  await until(() => ev(`!${element(previewPane)}.textContent.includes('不愿借出珍本') && ${element(previewPane)}.textContent.includes('这本书借我看看')`), 'omit-reaction-not-example');
  await click(button('撤销 AI 整理', '.role-card-import-modal'));
  await until(() => ev("!document.querySelector('.role-card-assist-diff') && !document.querySelector('.role-card-import-modal')?.textContent.includes('不愿借出珍本')"), 'reaction-undone');

  // 点击 AI 辅助结构化整理 -> 验证整理前后对比与「初见（AI整理）」-> 撤销 AI 整理 -> 再次整理后创建角色
  await click(button('使用 AI 辅助结构化整理', '.role-card-import-modal'));
  await click(button('确认发送并整理'));
  await until(() => ev("!!document.querySelector('.role-card-assist-diff') && document.querySelector('.role-card-import-modal')?.innerText.includes('初见（AI整理）')"), 'assist-normalized');
  await click(button('撤销 AI 整理', '.role-card-import-modal'));
  await until(() => ev("!document.querySelector('.role-card-assist-diff') && !document.querySelector('.role-card-import-modal')?.innerText.includes('初见（AI整理）')"), 'assist-reverted');
  await click(button('使用 AI 辅助结构化整理', '.role-card-import-modal'));
  await click(button('确认发送并整理'));
  await until(() => ev("!!document.querySelector('.role-card-assist-diff') && document.querySelector('.role-card-import-modal')?.innerText.includes('初见（AI整理）')"), 'assist-reapplied');

  await click(button('确认创建角色', '.role-card-import-modal'));
  await until(() => ev("!document.querySelector('.role-card-import-modal')"), 'modal-closed');
  const createdRole = await until(async () => (await request('/v1/roles')).items.find(r => r.displayName === '林栖'), 'role-created');

  const transfer = path.join(temp, 'transfer.json');
  await request('/v1/roles/' + createdRole.roleId + '/transfer/export', jsonReq({ file: transfer }));
  await chooseFiles(importButton, [transfer]);
  await until(() => ev("document.querySelector('.role-transfer-import')?.innerText.includes('检查结果')"), '迁移 JSON 自动预检');
  assert.equal(await ev("!!document.querySelector('.role-transfer-import input[type=text]')"), false);
  await dismissImport();

  // 1b. 同页导入 PNG 角色卡（含立绘与内嵌世界书）：验证缩略图、世界书勾选与落库结果
  await chooseFiles(importButton, [detectivePngPath]);
  await until(() => ev("!!document.querySelector('.role-card-portrait-thumb') && document.querySelector('.role-card-import-modal')?.innerText.includes('共 2 条条目')"), 'png-preview-ready');
  await click(button('查看「雾都档案」', '.role-card-import-modal'));
  await until(() => ev("document.querySelector('.role-card-import-modal .role-material-preview')?.innerText.includes('雾都钟楼每逢午夜鸣响三声')"), '单张卡也可阅读内嵌书');
  await click(button('确认创建角色', '.role-card-import-modal'));
  await until(() => ev("!document.querySelector('.role-card-import-modal')"), 'png-modal-closed');
  const detectiveRole = await until(async () => (await request('/v1/roles')).items.find(r => r.displayName === '绯月侦探'), 'detective-role-created');
  const detectiveOutfits = await request(`/v1/roles/${detectiveRole.roleId}/appearance/outfits`);
  assert.ok((detectiveOutfits.items?.length ?? 0) >= 1 && detectiveOutfits.items[0].home?.assetId, 'PNG 立绘须导入为默认外观主页立绘');
  const detectiveBooks = await request(`/v1/roles/${detectiveRole.roleId}/worldbooks`);
  assert.equal(detectiveBooks.books.reduce((n, b) => n + b.entries.length, 0), 2, 'PNG 内嵌世界书 2 条条目须同步落库');

  // 2. 切到角色配置 -> 验证 StageCardEditorSection、流转 trigger/exclude 编辑、保存与统一导出
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))"), 'menu-role-config');
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  await until(() => ev(`!!document.querySelector('.config-role-switch')`), 'role-config-loaded');
  await pickRole(createdRole.roleId);
  await until(() => ev(`document.querySelector('${editor} .config-stage-card-box')?.innerText.includes('2 阶段 · 2 开场白')`), 'stage-editor-visible');
  const roleRoute = '/v1/roles/' + createdRole.roleId;
  const saveProfile = async () => {
    await click(element('.config-profile-actions button:last-child'));
    await until(() => ev("!document.querySelector('.config-profile-actions')"), 'profile-saved');
  };
  const beforeRename = await request(roleRoute);
  assert.deepEqual(beforeRename.definition.payload.stageCardSet.stages[0].transitions, [assistedRule]);
  await ev(setValue(element(`${editor} input[aria-label="显示名"]`), '林栖（旧书店）'));
  await saveProfile();
  const renamed = await request(roleRoute);
  assert.equal(renamed.displayName, '林栖（旧书店）');
  assert.equal(renamed.definitionRevision, beforeRename.definitionRevision + 1);
  assert.deepEqual(renamed.definition.payload.stageCardSet, {
    ...beforeRename.definition.payload.stageCardSet, name: renamed.displayName,
  }, '仅改显示名后，角色卡中未编辑的流转证据字段应原样保留');

  const summaryInput = element(`${editor} textarea[aria-label="角色设定"]`);
  await ev(setValue(summaryInput, '独立手写摘要 XYZ'));
  await ev(setValue(element(`${editor} .config-stage-fields input`), '初见（已修订）'));
  assert.equal(await ev(`${summaryInput}.value`), '独立手写摘要 XYZ');
  await click(button('按阶段更新摘要', editor));
  await until(() => ev("document.querySelector('.role-summary-preview')?.innerText.includes('初见（已修订）')"), '替换前预览摘要');
  await click(button('保留原文', '.ui-modal-panel'));
  await ev(setValue(element(`${editor} .config-stage-subitem textarea`), '在雨夜归还失踪的蓝皮手抄本并说出暗语'));
  await ev(setValue(element(`${editor} .config-stage-subitem input`), '仅嘴上提及手抄本或拒不出示实物'));

  assert.equal(await ev(`!!${button('导出 Nowadays JSON', editor)}`), false);

  await saveProfile();

  assert.equal((await request(roleRoute)).definition.text, '独立手写摘要 XYZ', '保存后手写摘要保持不变');
  const exportRoute = `/v1/roles/${createdRole.roleId}/transfer/export`;
  const { preview: cardPreview } = await request(exportRoute, jsonReq({ action: 'preview', modules: ['card'] }));
  const { result: cardExport } = await request(exportRoute, jsonReq({ action: 'confirm', previewId: cardPreview.previewId, destination: temp }));
  const exportedCard = JSON.parse(fs.readFileSync(path.join(cardExport.directory, 'card', 'card.json'), 'utf8'));
  assert.deepEqual(exportedCard.stages[0].transitions, [{
    ...assistedRule, trigger: '在雨夜归还失踪的蓝皮手抄本并说出暗语', exclude: '仅嘴上提及手抄本或拒不出示实物',
  }]);

  // 为林栖绑定模型并恢复活动；同时准备无预设开场白的故事模式角色「雪夜守林人」（version === 0）
  await request(`/v1/roles/${createdRole.roleId}/bindings`, jsonReq({
    bindings: [{ capability: 'chat_model', resourceId, modelName: 'mock-chat-v1', enabled: true }],
  }, 'PUT'));
  await request(`/v1/roles/${createdRole.roleId}/activity/resume`, { method: 'POST' });

  const storyRole = await request('/v1/roles', jsonReq({
    displayName: '雪夜守林人',
    definition: {
      text: '守林人静听风雪。',
      payload: {
        stageCardSet: {
          spec: 'nowadays.stage-card-bundle/v1',
          name: '雪夜守林人',
          defaultStageId: 's1',
          stages: [
            { stageId: 's1', order: 1, title: '林屋初夜', profile: '守林人静听风雪。', examples: [], transitions: [{ toStageId: 's2', trigger: '壁炉重新点亮' }] },
            { stageId: 's2', order: 2, title: '围炉深谈', profile: '分享林区旧事。', examples: [], transitions: [] },
          ],
          greetings: [],
        },
      },
    },
  }));
  await request(`/v1/roles/${storyRole.roleId}/bindings`, jsonReq({
    bindings: [{ capability: 'chat_model', resourceId, modelName: 'mock-chat-v1', enabled: true }],
  }, 'PUT'));
  await request(`/v1/roles/${storyRole.roleId}/activity/resume`, { method: 'POST' });
  await request(`/v1/roles/${storyRole.roleId}/windows/${storyRole.defaultWindowId}/settings`, jsonReq({
    dialogueMode: 'story',
    storyAutoContinue: true,
  }, 'PATCH'));

  // 3. 通过 Dock 进入对话页 -> 切到林栖 -> 验证开场白切换栏位于首条开场白下方 + 切换开场白
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('对话')).click()");
  await require('../helpers/open-direct-chat.cjs').chooseSingle(ev);
  await until(() => ev("!!document.querySelector('.dialogue-pane')"), 'dialogue-pane-mounted');
  if (!(await ev("document.querySelector('.dialogue-pane')?.getAttribute('aria-label')?.includes('林栖')"))) {
    await require('../helpers/open-direct-chat.cjs').openDirectChat(ev, '林栖（旧书店）');
  }
  await until(() => ev("document.querySelector('.dialogue-opening-switcher') !== null"), 'opening-switcher');
  const switcherBelowOpening = await ev(`(() => {
    const msg = document.querySelector('.dialogue-messages .dialogue-message');
    const switcher = document.querySelector('.dialogue-opening-switcher');
    return !!(msg && switcher && (msg.compareDocumentPosition(switcher) & Node.DOCUMENT_POSITION_FOLLOWING));
  })()`);
  assert.equal(switcherBelowOpening, true, '开场白切换栏必须位于开场白消息下方');
  await expandDisclosure('设置开场白', '.dialogue-opening-switcher');
  const selectGreeting = "document.querySelector('.dialogue-opening-switcher select')";
  await ev(setValue(selectGreeting, 'greet_stage_2'));
  await click(button('应用开场白', '.dialogue-opening-switcher'));
  await until(() => ev("document.body.innerText.includes('把蓝皮手抄本摊开在台灯下') && document.querySelector('.dialogue-opening-switcher select')?.value === 'greet_stage_2'"), 'opening-switched');

  // 4. 打开场景状态弹窗 -> 手动切阶段 + 锁定 -> 发首条消息锁定开场白
  await click(element('button[aria-label="场景记录"]'));
  await until(() => ev("document.querySelector('.dialogue-scene-state-modal')?.innerText.includes('角色卡阶段进度')"), 'stage-card-in-modal');
  await ev(setValue("document.querySelector('.dialogue-stage-controls select')", 'stage_1'));
  await until(() => ev("document.querySelector('.dialogue-stage-controls select')?.value === 'stage_1'"), 'manual-stage-switched');
  await until(() => ev("document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]') && !document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]').disabled"), 'stage-lock-enabled');
  await ev("document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]').click()");
  await until(() => ev("document.querySelector('.dialogue-scene-state-modal')?.innerText.includes('已锁定')"), 'stage-locked');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await click(button('选择要记录的内容', '.dialogue-scene-state-modal'));
  await until(() => ev(`(() => {
    const trigger = document.activeElement;
    const box = trigger.getBoundingClientRect();
    return trigger.closest('.config-preset-items') && trigger.textContent.trim() === '场景记录'
      && trigger.getAttribute('aria-expanded') === 'true' && box.top >= 0 && box.bottom <= innerHeight;
  })()`), '窄窗直达展开的场景记录');
  await click(button('返回对话'));
  await until(() => ev("!!document.querySelector('.dialogue-composer textarea')"), '回到原对话');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  await ev(setValue("document.querySelector('.dialogue-composer textarea')", '我来找那本蓝皮手抄本。'));
  await until(() => ev("!document.querySelector('.dialogue-send').disabled"), 'send-enabled');
  await ev("document.querySelector('.dialogue-send').click()");
  await until(() => ev("!document.querySelector('.dialogue-opening-switcher') && document.body.innerText.includes('好的，书在这里。')"), 'opening-locked-after-user');

  // 5. 切到无预设开场白的故事模式新角色「雪夜守林人」：验证 version=0 切阶段/锁定、自定义开场白与「推进故事」锁定
  await require('../helpers/open-direct-chat.cjs').openDirectChat(ev, '雪夜守林人');
  await until(() => ev("!!document.querySelector('.dialogue-opening-switcher .ui-disclosure-trigger')"), '可选开场白');
  await ev("document.querySelector('.dialogue-opening-switcher .ui-disclosure-trigger[aria-expanded=false]')?.click()");
  await until(() => ev("!!document.querySelector('.dialogue-opening-switcher .dialogue-opening-custom textarea')"), 'custom-opening-open-when-no-greetings');

  // 初始 version === 0 时直接手动切阶段并锁定，不得出现 400 expectedVersion 错误
  await click(element('button[aria-label="场景记录"]'));
  await until(() => ev("document.querySelector('.dialogue-scene-state-modal')?.innerText.includes('角色卡阶段进度')"), 'story-stage-modal');
  await ev(setValue("document.querySelector('.dialogue-stage-controls select')", 's2'));
  await until(() => ev("document.querySelector('.dialogue-stage-controls select')?.value === 's2'"), 'version0-stage-switched');
  await until(() => ev("!!document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]') && !document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]').disabled"), 'version0-lock-enabled');
  await ev("document.querySelector('.dialogue-stage-controls input[type=\"checkbox\"]').click()");
  await until(() => ev("document.querySelector('.dialogue-scene-state-modal')?.innerText.includes('已锁定')"), 'version0-stage-locked');
  await click(element('.dialogue-scene-state-modal [aria-label="关闭弹窗"]'));

  // 写入自定义开场白 -> 再点击「推进故事」验证开场白切换栏消失锁定
  await ev(setValue("document.querySelector('.dialogue-opening-switcher select[aria-label=\"开场阶段\"]')", 's1'));
  await ev(setValue("document.querySelector('.dialogue-opening-switcher .dialogue-opening-custom textarea')", '木屋外的风雪正紧，{{char}}往壁炉里添了块松木。'));
  await ev("document.querySelector('.dialogue-story-continue').click()");
  await until(() => ev("document.body.innerText.includes('开场白还没写入')"), 'unwritten-opening-confirm');
  await click(button('返回编辑'));
  await until(() => ev("document.activeElement?.matches('textarea.dialogue-opening-text') && document.activeElement.value.includes('往壁炉里添了块松木')"), 'opening-retained-and-focused');
  await click(button('写入自定义开场白', '.dialogue-opening-switcher'));
  await until(() => ev("document.body.innerText.includes('往壁炉里添了块松木')"), 'custom-opening-written');
  await until(() => ev("!!document.querySelector('.dialogue-story-continue')"), 'story-continue-visible');
  await ev("document.querySelector('.dialogue-story-continue').click()");
  await until(() => ev("!document.querySelector('.dialogue-opening-switcher') && document.body.innerText.includes('好的，书在这里。')"), 'opening-locked-after-story-continue');

  // 6. 回到角色配置对 active 角色林栖执行「导入替换角色卡」：验证 DL-148 自动停机并替换卡片
  await until(() => ev("!!document.querySelector('.ui-page-dock .ui-dock-more')"), 'dock-menu-trigger-2');
  await ev("document.querySelector('.ui-page-dock .ui-dock-more').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))"), 'menu-role-config-2');
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  await until(() => ev("!!document.querySelector('.config-role-switch')"), 'role-config-loaded-2');
  await pickRole(createdRole.roleId);
  await expandDisclosure('管理角色卡');
  await chooseFiles(button('导入替换角色卡', editor), [stage1Path]);
  await until(() => ev("document.querySelector('.role-card-import-modal')?.innerText.includes('共 1 个阶段')"), 'reimport-preview-ready');
  await click(button('确认替换角色卡', '.role-card-import-modal'));
  await click(button('确认替换'));
  await until(() => ev("!document.querySelector('.role-card-import-modal')"), 'reimport-modal-closed');
  await until(async () => {
    const res = await request(`/v1/roles/${createdRole.roleId}/activity`);
    return res.activity?.state === 'stopped';
  }, 'dl148-paused-after-reimport');
  await until(() => ev(`document.querySelector('${editor} .config-stage-card-box')?.innerText.includes('1 阶段')`), 'reimport-1-stage-reflected');

  // 给含 stage_1 的已有角色添一张酒馆 PNG，仅取阶段内容。
  const beforeAppend = await request(roleRoute);
  const priorCard = beforeAppend.definition.payload.stageCardSet;
  const beforeBooks = await request(roleRoute + '/worldbooks');
  const beforeOutfits = await request(roleRoute + '/appearance/outfits');
  const appendModal = '.role-card-import-modal';
  const chooseDetective = async () => {
    await chooseFiles(button('从文件导入阶段', editor), [detectivePngPath]);
    await until(() => ev(`!!document.querySelector('${appendModal} fieldset input[type=checkbox]')`), '单张酒馆卡的阶段候选');
  };
  await chooseDetective();
  await click(button('取消', appendModal));
  assert.equal((await request(roleRoute)).definitionRevision, beforeAppend.definitionRevision);
  await chooseDetective();
  const stageChoice = `document.querySelector('${appendModal} fieldset input[type=checkbox]')`;
  if (!await ev(`(${stageChoice}).checked`)) await click(stageChoice);
  await click(button('确认添加阶段', appendModal));
  await until(() => ev(`!document.querySelector('${appendModal}')`), '确认追加');
  const afterAppend = await request(roleRoute);
  const appended = afterAppend.definition.payload.stageCardSet;
  assert.equal(afterAppend.displayName, beforeAppend.displayName);
  assert.equal(appended.defaultStageId, priorCard.defaultStageId);
  assert.deepEqual(appended.stages.slice(0, -1), priorCard.stages);
  assert.match(appended.stages.at(-1).profile, /失踪案/);
  assert.deepEqual(appended.greetings, priorCard.greetings);
  assert.deepEqual(await request(roleRoute + '/worldbooks'), beforeBooks);
  assert.deepEqual(await request(roleRoute + '/appearance/outfits'), beforeOutfits);
  await chooseDetective();
  assert.equal(await ev(`(${stageChoice}).disabled`), true);
  assert.equal(await ev(`(${button('确认添加阶段', appendModal)}).disabled`), true);
  await click(button('取消', appendModal));

  assert.deepEqual(errors, [], `不应有前端未捕获异常: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ e2eStagedCardFlow: true, roleId: createdRole.roleId }, null, 2));
}

run().catch(error => {
  console.error(error, '\n[backendLog]', backendLog.slice(-1500), '\n[electronLog]', electronLog.slice(-1000));
  process.exitCode = 1;
}).finally(async () => {
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); ws.close(); } } catch {}
  try { openaiServer?.close(); } catch {}
  await delay(300);
  if (electron && electron.exitCode === null) electron.kill();
  if (backend && backend.exitCode === null) backend.kill();
  await delay(500);
  try { if (path.basename(temp).startsWith('nowadays-staged-e2e-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
