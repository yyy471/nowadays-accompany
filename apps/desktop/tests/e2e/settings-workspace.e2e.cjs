'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { beginPortraitComparison, waitPortraitSettled } = require('../helpers/portrait-comparison.cjs');
const { button, configControls, editor, element, setValue, sheet } = require('../helpers/config-page-controls.cjs');
const { repoRoot: root, backendDir, electronDir, xiachengPortraitFixture, testResultsDir } = require('../helpers/paths.cjs');
const { PNG } = require(require.resolve('pngjs', { paths: [electronDir, root, backendDir] }));
if (process.versions.electron) {
  require('../../electron/import-picker.cjs').select = async (_window, kind) =>
    [path.join(process.env.NOWADAYS_APP_ROOT, '..', kind === 'skill' ? 'skill' : '角色')];
  require('../../electron/main.cjs');
  return;
}
const out = path.join(testResultsDir, 'settings-workspace');
fs.mkdirSync(out, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-workspace-'));
fs.mkdirSync(path.join(temp, 'skill'));
const sampleWavPath = path.join(temp, 'sample.wav');
const wavHeader = Buffer.alloc(44 + 32000 * 4);
wavHeader.write('RIFF', 0); wavHeader.writeUInt32LE(wavHeader.length - 8, 4); wavHeader.write('WAVEfmt ', 8);
wavHeader.writeUInt32LE(16, 16); wavHeader.writeUInt16LE(1, 20); wavHeader.writeUInt16LE(1, 22);
wavHeader.writeUInt32LE(16000, 24); wavHeader.writeUInt32LE(32000, 28); wavHeader.writeUInt16LE(2, 32);
wavHeader.writeUInt16LE(16, 34); wavHeader.write('data', 36); wavHeader.writeUInt32LE(wavHeader.length - 44, 40);
fs.writeFileSync(sampleWavPath, wavHeader);
const roles = ['甲', '乙'].map((name, i) => ({ roleId: i ? 'b' : 'a', displayName: `${name}角色`, status: 'ready' }));
const browserStatus = { resourceId: 'x90', detectedPath: 'C:/Program Files/Chrome/chrome.exe', customPath: null,
  effectivePath: 'C:/Program Files/Chrome/chrome.exe', roles: [{ roleId: 'b', name: '乙角色', enabled: true, login: 'closed' }] };
const resources = [{ resourceId: 'm1', kind: 'model', name: '测试模型', enabled: true, config: { protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1234', modelName:'local-model' }, credential: { status: 'missing' }, lastTest: null }, { resourceId: 'x1', kind: 'mcp', name: '文件工具', enabled: true, config: { command: 'node', args: [], env: {} } }];
const roleStates = { a: 'active', b: 'active', c: 'active' };
const definitions = {};
resources.push({ resourceId:'x90', kind:'mcp', name:'角色独立浏览器', enabled:true, config:{ command:'nowadays-browser', args:[], env:{} } });
const bindings = { a: [], b: [{ capability: 'mcp', resourceId: 'x1', enabled: true, modelName: null }, { capability: 'mcp', resourceId: 'x90', enabled: false, modelName: null }] };
const revisions = { a: 1, b: 1 };
const budgets = { a: { localDate: '2026-11-11', usedPoints: 7, dailyLimit: 200, unlimited: false }, b: { localDate: '2026-11-11', usedPoints: 7, dailyLimit: 200, unlimited: false } };
const wardrobes = Object.fromEntries(['a','b','c'].map(id => [id, [
  { outfitId: 'outfit-1', roleId: id, name: '测试立绘', description: null, home: { assetId: 'home-1', usage: 'home', displayName: '主页' }, sprites: [{ assetId: 'sprite-1', usage: 'sprite', displayName: '微笑' }] },
  { outfitId: 'outfit-2', roleId: id, name: '另一套', description: null, home: { assetId: 'home-2', usage: 'home', displayName: '主页' }, sprites: [] },
]]));
const imageServices = [];
let nextImageServiceId = 1;
const voiceServices = [];
let nextVoiceServiceId = 1;
let pendingVoiceCreate = null;
const voiceServiceProbes = [];
const sceneImages = {};
const imageServiceProbes = [];
const imagePreviews = [];
const anchorPromptCalls = [];
const voices = {};
const voiceReferences = { a: [], b: [], c: [] };
let voiceUploadCalled = false;
const voicePreviewRequests = [];
let holdMediaPreview = '';
let releaseMediaPreview;
const voicePutRequests = [];
const roleDeletes = [];
let savedModelBody;
let nextModelId = 2;
let nextExtId = 2;
let skillFailure = '';
let scanLibrary = false;
const library = [{ directory:'skill', name:'临时方法', description:'整理聊天笔记' },
  { directory:'other', name:'摘录方法', description:'整理摘录' }];
const modelPatches = [];
const savedSecrets = {};
const requests = [];
const noteSummaries = ['a', 'b', 'c'].map(name => ({ relativePath: `notes/${name}.md`, name: `${name}.md`, sizeBytes: 512, updatedAt: '2026-11-27T08:00:00.000Z' }));
const noteBodies = Object.fromEntries(noteSummaries.map(item => [item.relativePath, `笔记 ${item.name.slice(0, 1).toUpperCase()} 正文`]));
let noteList = { items: noteSummaries, truncated: false };
let holdNotePath = '';
let heldNoteReleases = [];
let failNotePath = '';
const readRaw = (req, fn) => { const chunks = []; req.on('data', chunk => chunks.push(chunk)); req.on('end', () => fn(Buffer.concat(chunks))); };
const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
let proxySettings = { mode: 'auto', proxyUrl: 'http://127.0.0.1:10808', noProxy: 'saved.local', systemProxyUrl: null,
  effective: { kind: 'proxy', source: 'manual', proxyUrl: 'http://127.0.0.1:10808' } };
let memoryRetries = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p.endsWith('/memory/status')) return json(res, {
    pendingEvidence: 3, failedEvidence: memoryRetries ? 0 : 1, deferredEvidence: 0, runningBatchId: null,
    lastBatch: { status: memoryRetries ? 'completed' : 'failed', finishedAt: new Date().toISOString() },
  });
  if (p.endsWith('/memory/batches') && req.method === 'POST') {
    memoryRetries++;
    return json(res, { triggerId: 'manual', duplicate: false }, 202);
  }
  requests.push(`${req.method} ${p}`);
  const role = roles.find(item => p.includes(`/roles/${item.roleId}`));
  if (p === '/v1/role-module-imports/inspect') return readRaw(req, body => {
    const request = JSON.parse(body.toString());
    assert.equal(request.source, path.join(temp, '角色'));
    assert.equal(request.entry, 'outfits');
    const { require: loadTs } = require(require.resolve('tsx/cjs/api', { paths: [backendDir] }));
    const { RoleModuleImporter } = loadTs(path.join(backendDir, 'src/application/transfer/role-module-import.ts'), __filename);
    const importer = new RoleModuleImporter({
      config: { appRoot: backendDir, dataRoot: backendDir }, roleAccess: { requireReady() {} },
      appStore: { getMeta() { return null; } },
    });
    void importer.inspect(request).then(source => json(res, { source }));
  });
  if (p === '/v1/role-module-imports/item-preview') return json(res, { preview: { name: '测试立绘', sections: [], image: '', hasHome: true } });
  if (p === '/v1/memory/embedding-settings') {
    assert.equal(req.method, 'GET', '跨分区只保留草稿，不应自动写入');
    return json(res, { settings: { enabled: false, resourceId: null, modelName: null, ready: false } });
  }
  if (p === '/v1/network/proxy-settings') {
    if (req.method === 'PUT') return readRaw(req, body => {
      proxySettings = { ...proxySettings, ...JSON.parse(body.toString()), effective: { kind: 'direct', source: 'unresolved', proxyUrl: null } };
      json(res, { settings: proxySettings });
    });
    return json(res, { settings: proxySettings });
  }
  if (p === '/v1/health') return json(res, { status: 'ok' });
  if (p === '/v1/roles' && req.method === 'POST') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { const data = JSON.parse(body); const created = { roleId: 'c', displayName: data.displayName, status: 'ready' }; roles.push(created); json(res, { ...created, definition: { text: data.definition.text, payload: {} }, definitionRevision: 1 }, 201); }); }
  if (p === '/v1/roles') return json(res, { items: roles });
  if (role && p === `/v1/roles/${role.roleId}` && req.method === 'DELETE') { if (roleStates[role.roleId] !== 'stopped' || roles.length < 2) return json(res, { error: { message: '无法删除' } }, 409); const choice = url.searchParams.get('keepHistory'); if (choice !== '0' && choice !== '1') return json(res, { error: { message: '请明确选择历史处理方式' } }, 400); roleDeletes.push({ roleId: role.roleId, choice }); roles.splice(roles.indexOf(role), 1); return json(res, { roleId: role.roleId, keepHistory: choice === '1', filesRemoved: false }); }
  if (role && p === `/v1/roles/${role.roleId}`) return setTimeout(() => json(res, { ...role, definition: { text: definitions[role.roleId] || `${role.displayName}设定`, payload: {} }, definitionRevision: definitions[role.roleId] ? 2 : 1 }), role.roleId === 'b' ? 300 : 0);
  if (role && p.endsWith('/definition') && req.method === 'PATCH') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { const data = JSON.parse(body); if (roleStates[role.roleId] !== 'stopped') return json(res, { error: { message: '角色尚未停止' } }, 409); definitions[role.roleId] = data.definition.text; json(res, { definitionRevision: 2, updatedAt: '2026-11-11T00:00:00Z' }); }); }
  if (role && (p.endsWith('/activity/stop') || p.endsWith('/activity/resume'))) { roleStates[role.roleId] = p.endsWith('/stop') ? 'stopped' : 'active'; return json(res, { activity: { roleId: role.roleId, state: roleStates[role.roleId], running: false, initStatus: 'ready' } }); }
  if (role && p.endsWith('/activity')) return json(res, { activity: { roleId: role.roleId, state: roleStates[role.roleId], running: false, initStatus: 'ready' } });
  if (p.endsWith('/state')) return json(res, { state: {}, stateVersion: 1, updatedAt: '2026-11-11T00:00:00Z' });
  if (/^\/v1\/roles\/[^/]+\/workspace\/notes$/.test(p)) return json(res, noteList);
  if (/^\/v1\/roles\/[^/]+\/workspace\/note$/.test(p)) {
    const relativePath = url.searchParams.get('path') || '';
    const summary = noteSummaries.find(item => item.relativePath === relativePath);
    const respond = () => json(res, { note: { ...summary, content: noteBodies[relativePath] } });
    if (!summary) return json(res, { error: { message: '笔记不存在' } }, 404);
    if (failNotePath === relativePath) return json(res, { error: { message: '读取笔记失败' } }, 500);
    if (holdNotePath === relativePath) { heldNoteReleases.push(respond); return; }
    return respond();
  }
  if (p.endsWith('/appearance/outfits')) return json(res, { items: wardrobes[role?.roleId] || [] });
  const outfitMatch = /\/appearance\/outfits\/([^/]+)(?:\/(home|sprites|image-prompt)(?:\/([^/]+))?)?$/.exec(p);
  if (outfitMatch && role) {
    const list = wardrobes[role.roleId], outfit = list.find(item => item.outfitId === outfitMatch[1]);
    if (!outfit) return json(res, { error: { message: '服饰不存在' } }, 404);
    if (req.method === 'DELETE' && roleStates[role.roleId] !== 'stopped') return json(res, { error: { code: 'ROLE_NOT_STOPPED', message: '角色尚未停止' } }, 409);
    if (!outfitMatch[2] && req.method === 'PATCH') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { outfit.name = JSON.parse(body).name; json(res, outfit); }); }
    if (!outfitMatch[2] && req.method === 'DELETE') { if (list.length === 1) return json(res, { error: { code: 'LAST_OUTFIT_REQUIRED', message: '至少保留一套服饰' } }, 409); list.splice(list.indexOf(outfit), 1); return json(res, { outfitId: outfit.outfitId, removedAssets: 0, retainedAssets: 1 }); }
    if (outfitMatch[2] === 'home' && req.method === 'POST') { req.resume(); outfit.home = { assetId: 'home-new', usage: 'home', displayName: '新立绘' }; return json(res, outfit.home, 201); }
    if (outfitMatch[2] === 'image-prompt' && req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => body += chunk);
      return req.on('end', () => {
        const { prompt, expectedPrompt } = JSON.parse(body);
        if (expectedPrompt !== (outfit.imagePrompt ?? null)) return json(res, { error: { code: 'OUTFIT_PROMPT_CHANGED' } }, 409);
        outfit.imagePrompt = prompt;
        json(res, outfit);
      });
    }
    if (outfitMatch[2] === 'sprites' && outfitMatch[3] && req.method === 'DELETE') { outfit.sprites = outfit.sprites.filter(item => item.assetId !== outfitMatch[3]); return json(res, { assetId: outfitMatch[3], retained: true }); }
  }
  if (p.includes('/appearance/assets/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(fs.readFileSync(xiachengPortraitFixture)); }
  if (p.endsWith('/bindings') && req.method === 'PUT') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { const data = JSON.parse(body), id = role.roleId; if (roleStates[id] !== 'stopped') return json(res, { error: { message: '角色尚未停止' } }, 409); if (data.expectedRevision !== String(revisions[id])) return json(res, { error: { message: '绑定版本已变化' } }, 409); bindings[id] = data.bindings.map(item => ({ ...item, modelName: item.modelName || null })); revisions[id]++; json(res, { items: bindings[id], revision: String(revisions[id]) }); }); }
  if (p.endsWith('/bindings')) return json(res, { items: bindings[role?.roleId] || [], revision: String(revisions[role?.roleId] || 1) });
  if (p.endsWith('/autonomy/budget') && req.method === 'PUT') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { budgets[role.roleId] = { ...budgets[role.roleId], ...JSON.parse(body) }; json(res, budgets[role.roleId]); }); }
  if (p.endsWith('/autonomy/budget')) return json(res, budgets[role?.roleId] || budgets.a);
  if (p.endsWith('/voice/references') && req.method === 'POST') { req.resume(); voiceUploadCalled = true; return json(res, { assetId: 'unexpected-upload' }, 201); }
  if (p.endsWith('/voice/references')) return json(res, { items: voiceReferences[role?.roleId] || [] });
  if (p.endsWith('/voice/probe') && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body || '{}');
      json(res, { probe: { protocol: 'nowadays-tts-v1', service: 'mock-tts', model: 'v2', ready: true, capabilities: { referenceModes: [{ id: 'zero_shot', label: '零样本', requiresReferenceText: true }, { id: 'cross_language', label: '跨语种', requiresReferenceText: false }], presetVoices: false, languages: ['zh', 'en'], speed: { min: 0.5, max: 2 } }, voices: null, baseUrl: data.baseUrl } });
    });
  }
  if (p.endsWith('/voice/preview') && req.method === 'POST') {
    return readRaw(req, raw => {
      const text = raw.toString('utf8');
      voicePreviewRequests.push({ contentType: req.headers['content-type'] || '', hasPayload: text.includes('name="payload"'), hasFile: text.includes('filename="sample.wav"'), rawText: text });
      const respond = () => { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wavHeader); };
      if (holdMediaPreview === 'voice') { holdMediaPreview = ''; releaseMediaPreview = respond; }
      else respond();
    });
  }
  if (p === '/v1/voice-services/probe' && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body || '{}'); voiceServiceProbes.push(data);
      json(res, { probe: { protocol: 'nowadays-tts-v1', service: 'mock-tts', model: 'v2', ready: true, engines: { cosyvoice: { ready: true, active: true, onDemand: true }, indextts: { ready: false, active: false, onDemand: true } }, defaultEngine: 'cosyvoice', capabilities: { referenceModes: [{ id: 'zero_shot', label: '零样本', requiresReferenceText: true }, { id: 'cross_language', label: '跨语种', requiresReferenceText: false }], presetVoices: false, languages: ['zh', 'en'], speed: { min: 0.5, max: 2 } }, voices: null }, elapsedMs: 5 });
    });
  }
  const voiceProbeMatch = /^\/v1\/voice-services\/([^/]+)\/probe$/.exec(p);
  if (voiceProbeMatch && req.method === 'POST') {
    const svc = voiceServices.find(item => item.serviceId === voiceProbeMatch[1]);
    if (!svc) return json(res, { error: { code: 'VOICE_SERVICE_NOT_FOUND', message: '语音服务不存在' } }, 404);
    voiceServiceProbes.push({ serviceId: svc.serviceId });
    return json(res, { probe: { protocol: 'nowadays-tts-v1', service: 'mock-tts', model: 'v2', ready: true, engines: { cosyvoice: { ready: true, active: true, onDemand: true }, indextts: { ready: false, active: false, onDemand: true } }, defaultEngine: 'cosyvoice', capabilities: { referenceModes: [{ id: 'zero_shot', label: '零样本', requiresReferenceText: true }, { id: 'cross_language', label: '跨语种', requiresReferenceText: false }], presetVoices: false, languages: ['zh', 'en'], speed: { min: 0.5, max: 2 } }, voices: null }, elapsedMs: 6 });
  }
  const voiceServiceMatch = /^\/v1\/voice-services\/([^/]+)$/.exec(p);
  if (voiceServiceMatch) {
    const svc = voiceServices.find(item => item.serviceId === voiceServiceMatch[1]);
    if (!svc) return json(res, { error: { code: 'VOICE_SERVICE_NOT_FOUND', message: '语音服务不存在' } }, 404);
    if (roles.some(item => roleStates[item.roleId] !== 'stopped')) return json(res, { error: { code: 'ROLES_NOT_STOPPED', message: '角色尚未全部停止' } }, 409);
    if (req.method === 'PATCH') {
      let body = ''; req.on('data', c => body += c);
      return req.on('end', () => {
        const data = JSON.parse(body);
        if (typeof data.name === 'string') svc.name = data.name;
        if (typeof data.enabled === 'boolean') svc.enabled = data.enabled;
        if (data.config) svc.config = { ...data.config };
        json(res, { service: svc });
      });
    }
    if (req.method === 'DELETE') { voiceServices.splice(voiceServices.indexOf(svc), 1); return json(res, { deleted: true, serviceId: svc.serviceId }); }
  }
  if (p === '/v1/voice-services' && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body);
      const created = { serviceId: `voice-${nextVoiceServiceId++}`, name: data.name, enabled: data.enabled ?? true, config: { ...data.config }, createdAt: '2026-11-16T00:00:00Z', updatedAt: '2026-11-16T00:00:00Z' };
      const reply = () => { voiceServices.push(created); json(res, { service: created }, 201); };
      if (pendingVoiceCreate && !pendingVoiceCreate.release) {
        pendingVoiceCreate.release = reply;
        pendingVoiceCreate.arrived();
        return;
      }
      reply();
    });
  }
  if (p === '/v1/voice-services') return json(res, { items: voiceServices });
  if (p.endsWith('/voice') && req.method === 'PUT' && role) {
    return readRaw(req, raw => {
      const text = raw.toString('utf8');
      const ct = req.headers['content-type'] || '';
      const m = /name="payload"\r\n\r\n([\s\S]*?)\r\n--/.exec(text);
      const data = m ? JSON.parse(m[1]) : JSON.parse(text);
      const svc = data.serviceId ? voiceServices.find(item => item.serviceId === data.serviceId) || null : null;
      const hasFile = text.includes('filename="sample.wav"');
      voicePutRequests.push({ contentType: ct, hasFile, data });
      let ref = null;
      if (hasFile) {
        ref = { assetId: `ref-${voiceReferences[role.roleId].length + 1}`, fileName: 'sample.wav', mediaType: 'audio/wav', createdAt: '2026-11-14T00:00:00Z' };
        voiceReferences[role.roleId] = [{ ...ref, inUse: true }];
      }
      voices[role.roleId] = {
        serviceId: svc ? svc.serviceId : null,
        service: svc ? { serviceId: svc.serviceId, name: svc.name, enabled: svc.enabled, protocol: svc.config.protocol, baseUrl: svc.config.baseUrl, defaultEngine: svc.config.defaultEngine } : null,
        engine: svc ? svc.config.protocol : (data.protocol || 'nowadays-tts-v1'),
        protocol: svc ? svc.config.protocol : (data.protocol || 'nowadays-tts-v1'),
        ttsEngine: data.ttsEngine || null,
        defaultEngine: svc?.config.defaultEngine || null,
        baseUrl: svc ? svc.config.baseUrl : data.baseUrl,
        voiceSource: { kind: 'reference', referenceAssetId: ref ? ref.assetId : (data.referenceAssetId || null), referenceMode: data.referenceMode || 'cross_language', referenceText: data.referenceText || null },
        reference: ref, capabilities: { referenceModes: [{ id: 'zero_shot', label: '零样本', requiresReferenceText: true }, { id: 'cross_language', label: '跨语种', requiresReferenceText: false }], presetVoices: false, languages: ['zh', 'en'], speed: { min: 0.5, max: 2 } },
        enabled: true, language: data.language || 'zh', speed: data.speed || 1, emoAlpha: data.emoAlpha || 1, createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z',
      };
      json(res, { voice: voices[role.roleId] });
    });
  }
  if (p.endsWith('/voice')) return json(res, { voice: voices[role?.roleId] || null });
  if (p.endsWith('/scene-image/probe') && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => json(res, { probe: { reachable: true, comfyuiVersion: '0.3.60', workflowReady: true, models: ['moss-v1.safetensors', 'moss-v2.safetensors'], missingNodes: [] }, elapsedMs: 4 }));
  }
  if (p.endsWith('/scene-image/anchor-prompts') && req.method === 'POST' && role) {
    return readRaw(req, raw => {
      const ct = req.headers['content-type'] || '';
      const text = raw.toString('utf8');
      let data;
      let hasUpload = false;
      if (ct.includes('multipart/form-data')) {
        const m = /name="payload"\r\n\r\n([\s\S]*?)\r\n--/.exec(text);
        data = m ? JSON.parse(m[1]) : {};
        hasUpload = text.includes('name="image"');
      } else {
        data = JSON.parse(text || '{}');
      }
      anchorPromptCalls.push({ roleId: role.roleId, target: data.target, outfitId: data.outfitId || null, previousPrompt: data.previousPrompt || null, hasUpload });
      if (data.target === 'base') {
        const prompt = hasUpload
          ? '参考图提炼：黑发杏眼，柔和眉眼'
          : data.previousPrompt
            ? '精修基础特征，银发琥珀瞳'
            : '初版基础特征，银发碧眼';
        return json(res, {
          target: 'base',
          outfitId: null,
          prompt,
          source: hasUpload
            ? { kind: 'uploaded', fileName: 'character.png', outfitId: null, outfitName: null }
            : { kind: 'outfit_asset', fileName: 'home.png', outfitId: data.outfitId || wardrobes[role.roleId]?.[0]?.outfitId || null, outfitName: wardrobes[role.roleId]?.[0]?.name || '另一套' },
        });
      }
      const matchedOutfit = (wardrobes[role.roleId] || []).find(item => item.outfitId === data.outfitId) || null;
      return json(res, {
        target: 'outfit',
        outfitId: data.outfitId || null,
        prompt: data.previousPrompt ? '精修服饰：米色长款风衣，黑色短靴' : '米色风衣，深色长裤',
        source: hasUpload
          ? { kind: 'uploaded', fileName: 'character.png', outfitId: matchedOutfit?.outfitId || null, outfitName: matchedOutfit?.name || null }
          : { kind: 'outfit_asset', fileName: 'home.png', outfitId: matchedOutfit?.outfitId || null, outfitName: matchedOutfit?.name || null },
      });
    });
  }
  if (p.endsWith('/scene-image/preview') && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body); imagePreviews.push(data);
      const pngBytes = fs.readFileSync(xiachengPortraitFixture);
      if (holdMediaPreview === 'image') {
        holdMediaPreview = '';
        releaseMediaPreview = () => json(res, { width: 1, height: 1, prompt: data.prompt, mediaType: 'image/png', dataBase64: 'YQ==' });
        return;
      }
      json(res, { width: 512, height: 512, prompt: data.prompt || data.settings.basePrompt, mediaType: 'image/png', dataBase64: pngBytes.toString('base64') });
    });
  }
  if (p.endsWith('/scene-image') && req.method === 'PUT' && role) {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body);
      const svc = imageServices.find(item => item.serviceId === data.serviceId) || null;
      sceneImages[role.roleId] = { settings: { ...data, roleId: role.roleId }, service: svc, configured: true };
      json(res, sceneImages[role.roleId]);
    });
  }
  if (p.endsWith('/scene-image')) return json(res, sceneImages[role?.roleId] || { settings: null, service: null, configured: false });
  if (p === '/v1/image-services/probe' && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body || '{}'); imageServiceProbes.push(data);
      json(res, { probe: { reachable: true, comfyuiVersion: '0.3.60', workflowReady: true, models: ['moss-v1.safetensors', 'moss-v2.safetensors'], missingNodes: [] }, elapsedMs: 5 });
    });
  }
  const imgProbeMatch = /^\/v1\/image-services\/([^/]+)\/probe$/.exec(p);
  if (imgProbeMatch && req.method === 'POST') {
    const svc = imageServices.find(item => item.serviceId === imgProbeMatch[1]);
    if (!svc) return json(res, { error: { message: '生图服务不存在' } }, 404);
    imageServiceProbes.push({ serviceId: svc.serviceId });
    return json(res, { probe: { reachable: true, comfyuiVersion: '0.3.60', workflowReady: true, models: ['moss-v1.safetensors', 'moss-v2.safetensors'], missingNodes: [] }, elapsedMs: 6 });
  }
  const imgServiceMatch = /^\/v1\/image-services\/([^/]+)$/.exec(p);
  if (imgServiceMatch) {
    const svc = imageServices.find(item => item.serviceId === imgServiceMatch[1]);
    if (!svc) return json(res, { error: { message: '生图服务不存在' } }, 404);
    if (roles.some(item => roleStates[item.roleId] !== 'stopped')) return json(res, { error: { code: 'ROLES_NOT_STOPPED', message: '角色尚未全部停止' } }, 409);
    if (req.method === 'PATCH') {
      let body = ''; req.on('data', c => body += c);
      return req.on('end', () => {
        const data = JSON.parse(body);
        if (typeof data.name === 'string') svc.name = data.name;
        if (typeof data.enabled === 'boolean') svc.enabled = data.enabled;
        if (data.config) svc.config = { ...data.config };
        if (data.secret === null) svc.credential = { status: 'missing' };
        else if (typeof data.secret === 'string') { svc.config.credentialRef = 'cred-img'; svc.credential = { status: 'stored' }; }
        json(res, { service: svc });
      });
    }
    if (req.method === 'DELETE') { imageServices.splice(imageServices.indexOf(svc), 1); return json(res, { deleted: true, serviceId: svc.serviceId }); }
  }
  if (p === '/v1/image-services' && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    return req.on('end', () => {
      const data = JSON.parse(body);
      const created = { serviceId: `img-${nextImageServiceId++}`, name: data.name, enabled: data.enabled ?? true, config: { protocol: 'comfyui', baseUrl: data.config.baseUrl, timeoutMs: 15000, ...(data.config.modelName ? { modelName: data.config.modelName } : {}), ...(data.secret ? { credentialRef: 'cred-img' } : {}) }, credential: { status: data.secret ? 'stored' : 'missing' } };
      imageServices.push(created); json(res, { service: created }, 201);
    });
  }
  if (p === '/v1/image-services') return json(res, { items: imageServices });
  const resourceMatch = /^\/v1\/resources\/([xm]\d+)(\/references)?$/.exec(p);
  if (resourceMatch) {
    const resource = resources.find(item => item.resourceId === resourceMatch[1]);
    if (!resource) return json(res, { error: { message: '资源不存在' } }, 404);
    if (resourceMatch[2]) { const entries = Object.entries(bindings).flatMap(([roleId, list]) => list.filter(item => item.resourceId === resource.resourceId).map(item => ({ roleId, reason: 'ROLE_BINDING', bindingEnabled: item.enabled }))); const available = !entries.some(item => item.bindingEnabled); return json(res, { references: entries, canUpdate: available, canDisable: available, canDelete: available }); }
    if (req.method === 'PATCH' && resource.kind !== 'model') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { const data = JSON.parse(body); Object.assign(resource, data); json(res, resource); }); }
    if (req.method === 'DELETE') { resources.splice(resources.indexOf(resource), 1); for (const id of Object.keys(bindings)) { const before = bindings[id].length; bindings[id] = bindings[id].filter(item => item.resourceId !== resource.resourceId); if (bindings[id].length !== before) revisions[id]++; } return json(res, { deleted: true }); }
  }
  if (p === '/v1/resources/m1' && req.method === 'PATCH') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { savedModelBody = JSON.parse(body); modelPatches.push(savedModelBody); if (roles.some(item => roleStates[item.roleId] !== 'stopped')) return json(res, { error: { message: '角色尚未全部停止' } }, 409); if (resources[0].credential.status === 'stored' && new URL(savedModelBody.config.baseUrl).origin !== new URL(resources[0].config.baseUrl).origin && savedModelBody.secret === undefined) return json(res, { error: { message: '服务地址已更换，请重新确认密钥', code: 'RESOURCE_CREDENTIAL_STALE' } }, 409); if (typeof savedModelBody.secret === 'string') savedSecrets.m1 = savedModelBody.secret; else if (savedModelBody.secret === null) delete savedSecrets.m1; Object.assign(resources[0], { name: savedModelBody.name, config: savedModelBody.config, credential: { status: typeof savedModelBody.secret === 'string' ? 'stored' : savedModelBody.secret === null ? 'missing' : resources[0].credential.status } }); json(res, resources[0]); }); }
  const revealMatch = /^\/v1\/resources\/([^/]+)\/secret\/reveal$/.exec(p);
  if (revealMatch && req.method === 'POST') { const target = resources.find(item => item.resourceId === revealMatch[1]); if (!target) return json(res, { error: { message: '资源不存在' } }, 404); const secret = savedSecrets[target.resourceId]; return json(res, secret ? { status: 'stored', secret } : { status: 'missing' }); }
  if (p === '/v1/resources' && req.method === 'POST') { let body = ''; req.on('data', chunk => body += chunk); return req.on('end', () => { const data = JSON.parse(body); const resourceId = data.kind === 'model' ? `m${nextModelId++}` : `x${nextExtId++}`; if (typeof data.secret === 'string') savedSecrets[resourceId] = data.secret; const created = { resourceId, kind: data.kind, name: data.name, enabled: true, config: data.config, credential: { status: data.secret ? 'stored' : 'missing' }, lastTest: null }; resources.push(created); json(res, created, 201); }); }
  if (p === '/v1/resources/skills/discover' && ['EMPTY', 'UNREADABLE'].includes(skillFailure))
    return json(res, { error: { code: 'SKILL_DIRECTORY_' + skillFailure } }, 400);
  if (p === '/v1/resources/mcp/browser/login') {
    return readRaw(req, raw => {
      assert.equal(JSON.parse(raw).roleId, 'b');
      browserStatus.roles[0].login = 'open';
      json(res, browserStatus);
    });
  }
  if (p === '/v1/resources/mcp/browser') {
    if (req.method === 'GET') return json(res, browserStatus);
    return readRaw(req, raw => {
      browserStatus.customPath = JSON.parse(raw).customPath;
      browserStatus.effectivePath = browserStatus.customPath || browserStatus.detectedPath;
      json(res, browserStatus);
    });
  }
  if (p === '/v1/resources/mcp/probe') return json(res, { tools: [] });
  if (p === '/v1/resources/skills/discover') return json(res, { items: scanLibrary ? library : library.slice(0,1) });
  if (p === '/v1/resources/skills/import') {
    if (skillFailure === 'CHANGED') return json(res, {error:{code:'SKILL_DIRECTORY_CHANGED'}}, 409);
    return readRaw(req, raw => {
      const { directories } = JSON.parse(raw.toString());
      const items = library.filter(skill => directories.includes(skill.directory)).map(skill => ({
        resourceId: 'x' + nextExtId++, kind: 'skill', name: skill.name, enabled: true,
        config: { sourcePath: path.join(temp, skill.directory), description:skill.description }
      }));
      resources.push(...items);
      json(res, {items}, 201);
    });
  }
  if (p === '/v1/resources') return json(res, { items: resources });
  if (p === '/v1/activities') return json(res, { items: roles.map(role => ({ roleId: role.roleId, state: roleStates[role.roleId], running: false, initStatus: 'ready' })) });
  if (p.endsWith('/models')) return json(res, { models: ['local-model'] });
  if (p.endsWith('/model-test') || p === '/v1/model-services/test') return json(res, { ok: true, elapsedMs: 1, fingerprint: 'fixture' });
  return json(res, { error: { message: '测试接口未配置' } }, 404);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const { createConfigSession } = require('../helpers/config-session.cjs');
const { cmd, ev, until, errors, connect, recordFailure } = createConfigSession({ timeoutMs: 16000, intervalMs: 80 });
let proc, ws, logs = '';
function mouse(type, { x, y }) {
  return cmd('Input.dispatchMouseEvent', { type, x, y, buttons: type === 'mousePressed' ? 1 : 0,
    ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
}
async function pointClick(point) {
  await mouse('mouseMoved', point);
  await mouse('mousePressed', point);
  await mouse('mouseReleased', point);
}
async function tabGeometry(label) {
  return ev(`(() => {
    const tab = ${element(`.config-tabs button[aria-label="${label}"]`)};
    const { left, top, width, height } = tab.getBoundingClientRect();
    const style = getComputedStyle(tab);
    return { left, top, width, layoutWidth: tab.offsetWidth, margin: style.marginLeft, transform: style.transform,
      current: tab.getAttribute('aria-current'), hovered: tab.matches(':hover'), x: left + width / 2, y: top + height / 2 };
  })()`);
}
async function noticeGeometry(selectors, label) {
  const layout = await ev(`(() => {
    const rect = node => node.getBoundingClientRect().toJSON();
    const notice = rect(document.querySelector('.config-result-notice'));
    const controls = ${JSON.stringify(selectors)}.map(selector => {
      const node = document.querySelector(selector);
      const bounds = rect(node);
      const x = bounds.left + bounds.width / 2;
      const y = bounds.top + bounds.height / 2;
      return { selector, bounds, x, y, hit: node.contains(document.elementFromPoint(x, y)) };
    });
    return { notice, controls, width: innerWidth };
  })()`);
  const { notice, controls, width } = layout;
  assert.ok(notice.height <= 80 && notice.width <= 420, JSON.stringify(notice));
  assert.ok(Math.abs(notice.left + notice.width / 2 - width / 2) <= 0.5, `${label} 纸签水平居中`);
  assert.ok(notice.left >= 0 && notice.right <= width && notice.height > 46, `${label} 长纸签换行且不越界`);
  for (const { selector, bounds, hit } of controls) {
    const overlaps = bounds.left < notice.right && bounds.right > notice.left && bounds.top < notice.bottom && bounds.bottom > notice.top;
    const contained = bounds.left >= 0 && bounds.right <= width;
    assert.ok(contained && !overlaps && hit, `${label} 纸签避开 ${selector} 且控件可命中：${JSON.stringify({ notice, bounds, hit })}`);
  }
  return layout;
}
async function shot(name) { const data = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(data.data, 'base64')); }
async function pixels() { const data = await cmd('Page.captureScreenshot', { format: 'png' }); return PNG.sync.read(Buffer.from(data.data, 'base64')); }
function compareRect(a, b, rect) { let changed = 0, checked = 0; for (let y = Math.ceil(rect.top) + 2; y < Math.floor(rect.bottom) - 2; y += 4) for (let x = Math.ceil(rect.left) + 2; x < Math.floor(rect.right) - 2; x += 4) { const i = (y * a.width + x) * 4; checked++; if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) changed++; } return { changed, checked }; }
const { click, clickLocalAnchor, expandDisclosure, pickRole, tab, openRoleRow, openSheet } = configControls(ev, until);
async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, NOWADAYS_BACKEND_URL: `http://127.0.0.1:${server.address().port}`, NOWADAYS_APP_ROOT: path.join(temp, 'data'), NOWADAYS_SKIP_ROLE_PICKER: '1' }; delete env.ELECTRON_RUN_AS_NODE;
  proc = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, __filename], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.on('data', x => logs += x); proc.stderr.on('data', x => logs += x);
  let port; await until(() => port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1]);
  let target; await until(async () => target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await connect(ws);
  await until(() => ev("!!document.querySelector('.ui-menu-trigger')"));
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))"));
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  await until(() => ev("!!document.querySelector('.config-role-editor:not([hidden]) textarea')"));
  await until(() => ev(`(() => {
    const img = document.querySelector('.config-stage img[alt="角色立绘"]');
    return img?.complete && img.naturalWidth > 0 && img.getClientRects().length > 0;
  })()`), '角色立绘已加载');
  assert.ok(await ev("document.querySelector('.config-footer-ident strong')?.textContent==='甲角色'"), '当前编辑角色应为甲角色（包 3 起右页脚为切换按钮，不再显示陪伴名）');
  const rolePortrait = "document.querySelector('.config-stage img[alt=\"角色立绘\"]')?.getAttribute('src')";
  const profilePortrait = await ev(rolePortrait);
  assert.match(profilePortrait, /\/roles\/a\/appearance\/assets\/home-[12]$/, '预览属于当前编辑角色');
  await ev("document.querySelector('.config-tabs button[aria-label=\"模型\"]').click()");
  await until(() => ev(`!!(${rolePortrait}) && (${rolePortrait}) !== ${JSON.stringify(profilePortrait)}`));
  const modelPortrait = await ev(rolePortrait);
  await ev("document.querySelector('.config-tabs button[aria-label=\"模型\"]').click()");
  assert.equal(await ev(rolePortrait), modelPortrait, '重复点击同一标签不重新抽图');
  await ev("document.querySelector('.config-tabs button[aria-label=\"设定\"]').click()");
  await until(() => ev(`(${rolePortrait}) === ${JSON.stringify(profilePortrait)}`));
  const visibleBounds = await ev("(()=>{const book=document.querySelector('.config-book').getBoundingClientRect(),last=document.querySelector('.config-tabs button:last-child').getBoundingClientRect(),button=document.querySelector('.config-role-switch').getBoundingClientRect();return {bookBottom:book.bottom,lastBottom:last.bottom,switchBottom:button.bottom,innerHeight}})()");
  assert.ok(visibleBounds.lastBottom <= visibleBounds.bookBottom && visibleBounds.switchBottom <= visibleBounds.innerHeight, JSON.stringify(visibleBounds));
  // 返回设定后新图的 src 已就绪，旧图可能还在淡出。只比较换主题产生的像素差。
  await until(() => ev(`(() => {
    const portrait = document.querySelector('.config-stage .config-portrait');
    const current = portrait?.querySelector('img[alt="角色立绘"]');
    return current?.complete && current.naturalWidth > 0 && current.getAttribute('src') === ${JSON.stringify(profilePortrait)}
      && !portrait.querySelector('.config-portrait-old, .config-portrait-pending');
  })()`), '主题切换前立绘交接结束');
  await waitPortraitSettled(ev, until);
  const { rect: portraitRect, finish: finishPortrait } = await beginPortraitComparison(ev);
  const beforeTheme = await pixels();
  await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('晚风电台')).click()");
  await until(() => ev("document.querySelector('.studio-shell').dataset.uiPreset==='nightwave'"));
  await delay(350); const duringTheme = await pixels();
  await until(() => ev("!document.querySelector('html[data-theme-scene], html[data-switching]')"), '夜幕收束');
  await waitPortraitSettled(ev, until);
  const afterTheme = await pixels();
  await finishPortrait();
  const midDiff = compareRect(beforeTheme, duringTheme, portraitRect), endDiff = compareRect(beforeTheme, afterTheme, portraitRect);
  assert.ok(midDiff.checked > 3000 && endDiff.checked > 3000, '像素比较覆盖有效的立绘区域');
  await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(x=>x.textContent.includes('白昼来信')).click()");
  await until(() => ev("document.querySelector('.studio-shell').dataset.uiPreset==='daylight' && !document.querySelector('html[data-theme-scene], html[data-switching]')"), '白昼主题切换结束');
  const idleTab = await tabGeometry('外观');
  const neighbor = await tabGeometry('模型');
  await mouse('mouseMoved', idleTab);
  await until(async () => (await tabGeometry('外观')).left < idleTab.left - 3);
  const hoveredTab = await tabGeometry('外观');
  assert.equal(hoveredTab.layoutWidth, idleTab.layoutWidth, '悬停页签保留布局宽度');
  assert.equal(hoveredTab.margin, idleTab.margin, '悬停页签不改变边距');
  assert.deepEqual(await tabGeometry('模型'), neighbor, '悬停不移动相邻页签');
  await mouse('mousePressed', hoveredTab);
  await until(async () => (await tabGeometry('外观')).top > idleTab.top + 0.5);
  await mouse('mouseReleased', hoveredTab);
  let retryTabClickAfter = Date.now() + 500;
  await until(async () => {
    const selected = await tabGeometry('外观');
    if (selected.current !== 'page' && Date.now() >= retryTabClickAfter) {
      // 原生点击后若仍停在旧分区，等书页过渡落定并核实命中点，再按实时几何重试。
      const ready = await ev(`(() => {
        const tab = document.querySelector('.config-tabs button[aria-label="外观"]');
        const { left, top, width, height } = tab.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        const body = document.querySelector('.config-leaf-body');
        return tab.contains(hit) && !body.getAnimations().some(a => a.pending || a.playState === 'running');
      })()`);
      if (ready) {
        retryTabClickAfter = Date.now() + 500;
        await pointClick(selected);
      }
    }
    return selected.current === 'page' && selected.hovered && selected.transform === 'none';
  });
  await cmd('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'reduce' }] });
  const scanOutfitPrompt = async text => {
    for (const [relativePath, content] of [
      ['角色/standees/source-outfit/home.png', 'fixture'],
      ['角色/outfits/source-outfit/import.json', '{"name":"测试立绘"}'],
      ['角色/outfits/source-outfit/prompt.txt', text],
      ['角色/standees/excluded/home.png', 'fixture'],
      ['角色/outfits/excluded/import.json', '{"import":false}'],
    ]) {
      const target = path.join(temp, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    await until(() => ev(`document.querySelector('${editor} .config-outfit-new')?.disabled === false`), '服饰导入可以再次操作');
    await ev(`document.querySelector('${editor} .config-outfit-new').click()`, true);
  };
  const confirmPrompt = "document.querySelector('.nd-import .nd-appearance-actions button:last-child')";
  await scanOutfitPrompt('白色针织衫');
  await until(() => ev("document.querySelector('.nd-import-prompt')?.textContent.includes('白色针织衫')"));
  assert.equal(await ev("document.querySelectorAll('.nd-import-item').length"), 1);
  await ev(`${confirmPrompt}.click()`);
  await until(() => ev("!document.querySelector('.nd-import')"));
  assert.equal(wardrobes.a[0].imagePrompt, '白色针织衫');
  await scanOutfitPrompt('橙色夹克');
  await until(() => ev("!!document.querySelector('.nd-import-prompt-replace input')"));
  assert.equal(await ev(`${confirmPrompt}.disabled`), true);
  await ev("document.querySelector('.nd-import-prompt-replace input').click()");
  await ev(`${confirmPrompt}.click()`);
  await until(() => ev("!document.querySelector('.nd-import')"));
  assert.equal(wardrobes.a[0].imagePrompt, '橙色夹克');
  assert.equal(wardrobes.a[0].home.assetId, 'home-1');
  await mouse('mouseMoved', await tabGeometry('设定'));
  const reducedBefore = await tabGeometry('模型');
  await mouse('mouseMoved', reducedBefore);
  await until(async () => (await tabGeometry('模型')).hovered);
  const reducedAfter = await tabGeometry('模型');
  assert.equal(reducedAfter.left, reducedBefore.left, '减少动效时悬停页签原位显示');
  assert.equal(reducedAfter.layoutWidth, reducedBefore.layoutWidth, '减少动效时保留页签宽度');
  await mouse('mouseMoved', { x: 5, y: 5 });
  await tab('设定');
  await pickRole("b");
  await until(() => ev("document.querySelector('.config-role-editor:not([hidden]) textarea')?.value==='乙角色设定'"));
  assert.ok(await ev("document.querySelector('.config-footer-ident strong')?.textContent==='乙角色'"), '切换角色后编辑对象应为乙角色（DL-147：编辑对象独立于当前角色）');
  // DL-147：切换编辑对象不得改变「当前角色」。主页英雄区展示当前角色名，用它做可见断言。
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('桌面')).click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='home'"), 'home-after-edit-switch');
  assert.ok(await ev("document.querySelector('.home-account h2')?.textContent?.trim()==='甲角色'"), '编辑对象切到乙角色后，当前角色（主页英雄区）仍应为甲角色');
  // 回到角色配置继续后续草稿流程；编辑对象应仍是乙。
  await ev("document.querySelector('.ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('角色配置'))"));
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('角色配置')).click()");
  await until(() => ev("document.querySelector('.config-role-editor:not([hidden]) textarea')?.value==='乙角色设定'"), 'back-to-edit-b');
  const field = selector => element(`${sheet} ${selector}`);
  const body = '.config-leaf-body > .config-prose:not([hidden])';
  const actions = sheet + ' .config-sheet-actions';
  const sheetButton = label => button(label, sheet);
  const value = (selector, next) => ev(setValue(field(selector), next));
  const setProfile = text => ev(setValue(element(`${editor} textarea[aria-label="角色设定"]`), text));
  const modelName = 'input[role=combobox]';
  const heading = text => until(() => ev(`${element(body + ' h2')}?.textContent===${JSON.stringify(text)}`));
  const sheetTitle = text => until(() => ev(`${field('h3')}?.textContent===${JSON.stringify(text)}`));
  const sheetText = text => until(() => ev(`${element(sheet)}?.innerText.includes(${JSON.stringify(text)})`));
  const closed = () => until(() => ev(`!${element(`${sheet},.config-book-scrim,.config-leaf-body[inert]`)}`));
  const save = async (scope = actions) => click(`[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(button=>/^(?:暂停并|重试)?保存(?:资料|并启用语音)?(?: *[0-9]+)?$/.test(button.textContent.trim()))`);
  const close = async () => { await click(field('.config-sheet-x')); await closed(); };
  const discard = () => click(button('放弃修改', sheet + ' .config-sheet-confirm'));
  const select = id => click(`document.querySelector('.config-service-list-row[data-resource-id="${id}"] .config-service-row-main')`);
  const edit = () => openSheet(element(`${body} .config-service-edit`));
  const assertSingleProbe = async () => assert.equal(await ev("[...document.querySelectorAll('.config-sheet button')].filter(b => b.getClientRects().length && ['测试连接','探测服务'].includes(b.textContent.trim())).length"), 1, '每个可见表单只有一个连接测试入口');
  async function checkCompactProbe(groupName) {
    await openSheet(element(`${body} [data-service-group="${groupName}"] .config-sum-edit`));
    await assertSingleProbe();
    await close();
  }
  const add = title => openSheet(element('.config-catalog-add'), title);
  const kind = async text => {
    if (await ev("!!document.querySelector('.config-detail-back')")) await click(element('.config-detail-back'));
    await click(button(text, '.config-kind-tabs'));
    await until(() => ev(`document.querySelector('.config-kind-tabs button[aria-pressed=true]')?.textContent===${JSON.stringify(text)}`));
  };
  const returnRole = async () => {
    await closed();
    await until(() => ev(`(() => {
      if(document.querySelector('.studio-shell')?.dataset.page==='role-config')return true;
      const link=document.querySelector('.config-return-link');
      if(link && !link.disabled)link.click();
      return false;
    })()`));
  };
  const poster = name => `[...document.querySelectorAll('.config-status-poster')].find(item=>item.querySelector('.config-status-name')?.textContent===${JSON.stringify(name)})`;
  const openModelSettings = async () => {
    await tab('模型');
    await openRoleRow('model:chat');
    await click(sheetButton('在设置中查看模型 →'));
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  };
  const isPicked = name => until(() => ev(`document.querySelector('.config-footer-ident strong')?.textContent===${JSON.stringify(name)}`));
  const setFields = async entries => {
    for (const [selector, next] of entries) await value(selector, next);
  };
  async function openModelOptions(count) {
    await ev(`${field(modelName)}.focus();${field(modelName)}.click()`);
    await until(() => ev(`document.querySelectorAll('${sheet} .ui-combobox-options [role=option]').length===${count}`));
  }
  async function chooseModel(model, count) {
    await openModelOptions(count);
    await ev(`[...document.querySelectorAll('${sheet} .ui-combobox-options [role=option]')].find(option=>option.textContent===${JSON.stringify(model)}).click()`);
    await until(() => ev(`${field(modelName)}?.value===${JSON.stringify(model)}`));
  }
  const image = sheet + ' .nd-image';
  const voice = sheet + ' .nd-voice';
  const startPath = xiachengPortraitFixture;
  await setProfile('乙的未保存草稿');
  await until(() => ev("!!document.querySelector('.config-tabs [aria-current=page] .tab-dot')"));
  await pickRole('a');
  await sheetTitle('切换角色');
  await click(sheetButton('取消'));
  await closed();
  await isPicked('乙角色');
  assert.equal(await ev(`${element(editor + ' textarea')}.value`), '乙的未保存草稿', '取消切换保留设定草稿');
  await pickRole('a');
  await sheetTitle('切换角色');
  await click(sheetButton('放弃并切换'));
  await isPicked('甲角色');
  await pickRole('b');
  await until(() => ev(`${element(editor + ' textarea')}?.value==='乙角色设定'`));
  await setProfile('乙已修改的设定');
  await click(element('.ui-menu-trigger:not([aria-expanded=true])'));
  await click(button('设置', '.ui-menu-panel:not([inert])'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  await tab('角色管理');
  await click(`${poster('乙角色')}.querySelector('.config-status-actions button')`);
  await until(() => roleStates.b === 'stopped');
  await until(() => ev(`${poster('乙角色')}?.dataset.state==='stopped'`));
  await returnRole();
  await tab('设定');
  assert.equal(await ev(`${element(editor + ' textarea')}?.value`), '乙已修改的设定', '访问设置并停止活动后，未离开整个工作区的设定草稿仍在');
  await save('.config-leaf-foot');
  await until(() => definitions.b === '乙已修改的设定' && roleStates.b === 'stopped');
  await shot('role-1280.png');

  // 外观：改名、预览差分、替换立绘、删除表情图和服饰、最后一套守卫。
  await tab('外观');
  const outfit = name => element(`${editor} button[aria-label="编辑服饰：${name}"]`);
  await openSheet(outfit('测试立绘'), '编辑服饰');
  await value('input[data-sheet-focus]', '改名服饰');
  await expandDisclosure('用于对话过场图', sheet);
  await click(sheetButton('编辑改名服饰的画面描述'));
  await sheetTitle('改名服饰 · 对话过场图');
  await click(sheetButton('添加生图服务'));
  await until(() => ev(`${field('h3')}?.textContent.endsWith('添加生图服务')`), '从衣柜补服务');
  await click(sheetButton('取消'));
  await sheetTitle('改名服饰 · 对话过场图');
  await click(sheetButton('取消'));
  await sheetTitle('编辑服饰');
  await until(() => ev(`${field('input[data-sheet-focus]')}?.value === '改名服饰'`), '取消新增服务后返回原服饰资料草稿');
  assert.equal(imagePreviews.length, 0, '衣柜跳转不试画');
  await save();
  await until(() => wardrobes.b[0].name === '改名服饰');
  await closed();
  await openSheet(outfit('改名服饰'), '编辑服饰');
  await click(field('.config-face'));
  await until(() => ev("document.querySelector('.config-stage .config-portrait img')?.getAttribute('src')?.includes('sprite-1')"));
  await click(field('[data-outfit-section="home"]'));
  const doc = await cmd('DOM.getDocument');
  const homeInput = await cmd('DOM.querySelector', { nodeId: doc.root.nodeId, selector: `${sheet} input[type=file]:nth-of-type(2)` });
  await cmd('DOM.setFileInputFiles', { nodeId: homeInput.nodeId, files: [startPath] });
  await until(() => wardrobes.b[0].home.assetId === 'home-new');
  await until(() => ev("document.querySelector('.config-stage .config-portrait img[alt=角色立绘]')?.getAttribute('src')?.includes('home-new')"));
  await click(field('.config-face'));
  await click(sheetButton('删除表情图'));
  await click(button('删除', actions));
  await until(() => wardrobes.b[0].sprites.length === 0);
  await click(sheetButton('删除服饰…'));
  await click(button('删除', actions));
  await until(() => wardrobes.b.length === 1);
  await closed();
  await openSheet(outfit('另一套'), '编辑服饰');
  await until(() => ev(`${sheetButton('删除服饰…')}?.disabled`));
  assert.match(await ev(`${element(sheet)}.innerText`), /至少保留一套服饰/);
  await close();
  await tab('设定');
  await pickRole('a');
  await until(() => ev(`${element(editor + ' textarea')}?.value==='甲角色设定'`));
  await pickRole('b');
  await until(() => ev(`${element(editor + ' textarea')}?.value==='乙已修改的设定'`));

  await tab('模型');
  await openRoleRow('model:chat');
  await value('select', 'm1');
  await value(modelName, 'local-model');
  await save();
  await until(() => bindings.b.some(item => item.capability === 'chat_model' && item.modelName === 'local-model'));
  await closed();
  await tab('MCP');
  const addResource = () => click(element('.config-role-resources header button'));
  const removeResource = name => click(element('.config-role-resource button[aria-label="移除' + name + '"]'));
  const applyResources = async () => { await click(field('.config-save-btn')); await closed(); };
  await removeResource('文件工具');
  await close();
  assert.ok(bindings.b.some(item => item.resourceId === 'x1' && item.enabled));
  await removeResource('文件工具');
  await applyResources();
  assert.ok(!bindings.b.some(item => item.resourceId === 'x1'));
  await addResource();
  await click(field('input[aria-label="角色独立浏览器"]'));
  assert.equal(await ev("!!document.querySelector('.config-role-browser button')"), false, '草稿未保存不能打开浏览器');
  await applyResources();
  assert.deepEqual(bindings.b.filter(item => item.resourceId === 'x90').map(item => item.enabled), [true]);
  assert.ok(bindings.b.some(item => item.capability === 'chat_model'));
  await until(() => ev("document.querySelector('.config-role-browser')?.textContent.includes('恢复活动')"), '停机角色不允许打开专用窗口');
  const changeBrowserRoleState = async state => {
    await click(element('.ui-page-dock .ui-menu-trigger'));
    await click(button('设置', '.ui-menu-panel:not([inert])'));
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
    await tab('角色管理');
    await click(`${poster('乙角色')}.querySelector('.config-status-actions button')`);
    await until(() => ev(`${poster('乙角色')}?.dataset.state==='${state}'`));
  };
  await changeBrowserRoleState('active');
  const findBrowserFor = async label => {
    await click(button('查找设置', '.config-leaf-head'));
    await until(() => ev("!!document.querySelector('.config-find input[type=search]')"));
    await ev(setValue(element('.config-find input[type=search]'), '浏览器'));
    await click("[...document.querySelectorAll('.config-find-list button')].find(item=>item.innerText.includes('为角色打开浏览器'))");
    await click(button(label, '.config-find-list'));
  };
  await findBrowserFor('乙角色');
  const loginButton = element('.config-role-browser button');
  await until(() => ev(`${loginButton}?.innerText.includes('网站登录与验证') && !${loginButton}.disabled`), '登录跟随编辑中的角色');
  await shot('role-mcp.png');
  await click(loginButton);
  await click(button('打开专用窗口', '[role=alertdialog]'));
  await until(() => ev(`${loginButton}.disabled && ${loginButton}.textContent.includes('专用窗口已打开')`));
  browserStatus.roles[0].login = 'closed';
  await until(() => ev(`!${loginButton}.disabled`));
  await changeBrowserRoleState('stopped');
  await returnRole();
  await tab('额度');
  const quota = editor + ' [data-edit=quota]';
  const quotaInput = element(quota + ' input[type=number]');
  const quotaSave = element('#config-leaf-actions .config-save-btn');
  await until(() => ev(`!!${quotaInput}`));
  const budgetBefore = { dailyLimit: budgets.b.dailyLimit, unlimited: budgets.b.unlimited };
  for (const invalid of ['0', '1.5', '', '1000001']) {
    await ev(setValue(quotaInput, invalid));
    assert.equal(await ev(`${quotaSave}?.disabled`), false, '非法额度仍可提交以就地标错');
    await click(quotaSave);
    await until(() => ev(`${element(quota)}?.innerText.includes('请输入 1–1000000 的整数')`));
    assert.equal(await ev(`${quotaInput}?.getAttribute('aria-invalid')`), 'true', '非法额度应就地标错');
    assert.equal(await ev(`document.activeElement === ${quotaInput}`), true, '非法额度提交后应聚焦输入');
    assert.deepEqual({ dailyLimit: budgets.b.dailyLimit, unlimited: budgets.b.unlimited }, budgetBefore, '非法额度不得写入');
  }
  await click(element(quota + ' input[type=checkbox]'));
  await until(() => ev(`!${element(quota)}?.innerText.includes('请输入 1–1000000 的整数')`));
  assert.equal(await ev(`!!${element('#config-leaf-actions .config-save-btn:not(:disabled)')}`), true, '不限制时无需校验每日限额');
  assert.equal(await ev(`${quotaInput}?.disabled`), true, '不限制时禁用每日额度');
  await click(element(quota + ' input[type=checkbox]'));
  await until(() => ev(`${quotaInput}?.value === '1000001'`), '切回限额后保留本次草稿');
  await ev(setValue(quotaInput, '350'));
  await click(quotaSave);
  await until(() => budgets.b.dailyLimit === 350);
  await closed();

  // 模型列表与测试日志、跨页 T9、只在明确点击时显示密钥、保留密钥不提交。
  await openModelSettings();
  await heading('测试模型');
  await checkCompactProbe('连接');
  await checkCompactProbe('模型');
  await edit();
  await click(sheetButton('获取可用型号'));
  await sheetText('已读取 1 个模型');
  await value(modelName, 'local-model');
  await assertSingleProbe();
  await click(sheetButton('测试连接'));
  await sheetText('测试通过');
  assert.ok(!(await ev(`${element(sheet)}.innerText`)).includes('已读取 1 个模型'), '测试日志应覆盖列表日志');
  assert.equal(await ev(`${element(`${actions} .config-save-btn`)}?.disabled`), true, '获取可用型号与测试不点亮保存');
  await close();
  await shot('settings-1280.png');
  await tab('角色管理');
  await click(`${poster('甲角色')}.querySelector('.config-status-actions button')`);
  await until(() => roleStates.a === 'stopped');
  await until(() => ev(`${poster('甲角色')}?.dataset.state==='stopped'`));
  await tab('模型服务');
  await select('m1');
  await edit();
  assert.ok(!(await ev(`${element(sheet)}.innerText`)).includes('测试通过 ·'), '重开纸笺不保留旧测试点击日志');
  const name = 'input[aria-label="模型服务名称"]';
  const secret = 'input[aria-label="模型密钥"]';
  await value(name, '模型待保存');
  await sheetText('1 处改动未保存');
  await click(element('.config-return-link'));
  await until(() => ev("!!document.querySelector('.config-sheet-confirm')"));
  await discard();
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config'"));
  await openModelSettings();
  await heading('测试模型');
  await edit();
  assert.equal(await ev(`${field(name)}.value`), '测试模型', '放弃设置纸笺恢复保存值');
  await setFields([[name, '模型待保存'], [secret, 'secret-value']]);
  await save();
  await until(() => modelPatches.length === 1 && resources[0].name === '模型待保存');
  assert.equal(savedModelBody.secret, 'secret-value');
  await closed();
  await edit();
  await until(() => ev(`${field(secret)}?.type==='password' && ${field(secret)}?.value==='************'`));
  await click(sheetButton('显示'));
  await until(() => ev(`${field(secret)}?.type==='text' && ${field(secret)}?.value==='secret-value'`));
  await click(sheetButton('隐藏'));
  await until(() => ev(`${field(secret)}?.type==='password' && ${field(secret)}?.value==='************'`));
  await value(name, '模型保留密钥');
  await save();
  await until(() => modelPatches.length === 2);
  assert.equal(Object.hasOwn(savedModelBody, 'secret'), false);
  await closed();
  await click(element('.config-detail-back'));
  await add('添加模型服务');
  await setFields([['input[aria-label="模型服务名称"]', '新模型'], ['.config-connection input', 'http://127.0.0.1:9000'], ['input[type=password]', 'secret'], [modelName, 'gemini-2.5-flash']]);
  await click(sheetButton('添加'));
  await heading('新模型');
  await until(() => ev(`${element(`${body} [data-service-group=模型]`)}?.innerText.includes('gemini-2.5-flash')`));
  assert.ok(!(await ev('document.body.innerText')).includes('secret'), '密钥不应显示在正文');
  await click(button('删除模型服务…'));
  await click(sheetButton('删除'));
  await until(() => !resources.some(item => item.resourceId === 'm2'));

  // MCP/Skill 创建、编辑、引用守卫、全局停用与删除，关联模型应保留。
  const secondRoleBinding = { capability: 'mcp', resourceId: 'x1', enabled: true, modelName: null };
  bindings.a.push(secondRoleBinding);
  bindings.b.push({ ...secondRoleBinding });
  await tab('MCP');
  await select('x1');
  await heading('文件工具');
  await until(() => ev(`${button('删除 MCP…')}?.disabled`));
  assert.equal(await ev(`!!document.querySelector('.config-extension-target')`), false, 'MCP 详情不再平铺角色跳转区');
  await expandDisclosure('使用情况', body);
  await until(() => ev("[...document.querySelectorAll('.ui-disclosure[data-open=\"true\"] button')].filter(b => b.textContent === '从该角色移除').length === 2"));
  assert.ok(await ev("[...document.querySelectorAll('.ui-disclosure[data-open=\"true\"]')].some(el => el.innerText.includes('从所有角色移除'))"), '多角色占用保留批量解绑');
  await click(button('从所有角色移除', '.ui-disclosure[data-open="true"]'));
  await until(() => ev(`${element('.ui-modal-panel')}?.innerText.includes('2 位角色')`));
  await click(button('取消', '.ui-modal-panel'));
  await until(() => ev(`!${element('.ui-modal-panel')}`));
  await edit();
  await value('input', '有引用时不可写入');
  await sheetText('请先解除正在使用的绑定或任务。');
  assert.match(await ev(`${field('.config-save-btn')}?.textContent`), /保存\s*1/);
  await until(() => ev(`${field('.config-save-btn')}?.disabled`));
  await click(field('.config-sheet-x'));
  await discard();
  await closed();
  bindings.a = bindings.a.filter(item => item !== secondRoleBinding);
  bindings.b = bindings.b.filter(item => item.resourceId !== 'x1');
  await tab('模型服务');
  await tab('MCP');
  const group = (label, selector) => `[...document.querySelectorAll('${sheet} .config-grp')].find(group=>group.querySelector('.config-grp-label b')?.textContent===${JSON.stringify(label)})?.querySelector(${JSON.stringify(selector)})`;
  const temporaryTool = '临时工具用于检查长回执换行时各个按钮的可达性'.repeat(6);
  await add('添加 MCP');
  assert.doesNotMatch(await ev(`${element(sheet)}.innerText`), /高级配置|启动命令|启动参数/);
  await value('textarea[aria-label="粘贴 MCP 配置"]', JSON.stringify({ name: temporaryTool, command: 'node', args: ['a b', ''] }));
  await click(sheetButton('测试连接'));
  await sheetText('连接成功，发现 0 个工具');
  assert.equal(await ev("document.querySelectorAll('.config-sheet .config-probe-feedback[role=status]').length"), 1);
  await click(sheetButton('添加'));
  await heading(temporaryTool);
  await edit();
  // 编辑模式直接展示启动命令与启动参数提示，环境变量使用键值对编辑器。
  assert.match(await ev(`${element(sheet)}.innerText`), /启动命令/);
  assert.match(await ev(`${element(sheet)}.innerText`), /启动参数：a b/);
  await click(`[...document.querySelectorAll('${sheet} .config-grp')].find(g=>g.querySelector('.config-grp-label b')?.textContent==='环境变量')?.querySelector('.config-kv-actions button')`);
  await ev(setValue(group('环境变量', 'input[aria-label="环境变量键名 1"]'), 'LANG'));
  await ev(setValue(group('环境变量', 'input[aria-label="环境变量值 1"]'), 'zh'));
  await save();
  await until(() => resources.find(item => item.resourceId === 'x2')?.config.env.LANG === 'zh');
  assert.deepEqual(resources.find(item => item.resourceId === 'x2').config.args, ['a b', '']);
  assert.equal(resources.find(item => item.resourceId === 'x2').config.command, 'node');
  await closed();
  const toolSwitch = element(`[role=switch][aria-label="全局启用${temporaryTool}"]`);
  const themeControl = preset => `.studio-shell .studio-header .ui-theme-switcher [data-theme-choice="${preset}"]`;
  const themeControls = ['daylight', 'nightwave'].map(themeControl);
  const noticeSelector = '.config-result-notice';
  const activeSheet = '.studio-shell .config-sheet:not([hidden],[data-exiting],[aria-hidden="true"])';
  for (const preset of ['nightwave', 'daylight']) {
    await click(element(themeControl(preset)));
    await until(() => ev(`document.documentElement.dataset.uiPreset === '${preset}'`));
    for (const [width, height] of [[1440,840], [720,540]]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const enabled = !resources.find(item => item.resourceId === 'x2').enabled;
      await click(toolSwitch);
      await until(() => ev(`${element(noticeSelector)}?.textContent.includes(${JSON.stringify(`${temporaryTool} ${enabled ? '已全局启用' : '已全局停用'}`)})`));
      const label = `${preset} ${width}×${height}`;
      const { notice: initialNotice } = await noticeGeometry([...themeControls, '.config-return-link'], `${label} 设置列表`);
      // 用真实悬停保留这条限时回执，避免测量和纸笺过渡耗尽 2.6 秒。点击关闭按钮前指针会移开。
      await mouse('mouseMoved', { x: initialNotice.left + initialNotice.width / 2, y: initialNotice.top + initialNotice.height / 2 });
      await until(() => ev(`${element(noticeSelector)}?.matches(':hover')`));
      await edit();
      await until(() => ev(`(() => {
        const panel = ${element(activeSheet)};
        return !!panel?.getClientRects().length && !panel.getAnimations().some(animation => animation.pending || animation.playState === 'running');
      })()`));
      const { controls: [closeControl] } = await noticeGeometry([`${activeSheet} .config-sheet-x`, ...themeControls], `${label} 编辑纸笺`);
      await pointClick(closeControl);
      await closed();
      // 关闭后退场动画可能仍在收尾；等可见回执与纸笺都稳定落定，再量几何避免偶发超时。
      await until(() => ev(`(() => {
        const notice = document.querySelector('.config-result-notice');
        return !!notice && notice.getClientRects().length > 0 && !${element(activeSheet)};
      })()`));
      const { notice } = await noticeGeometry([...themeControls, '.config-return-link'], `${label} 关闭后`);
      const noticePoint = { x: notice.left + notice.width / 2, y: notice.top + notice.height / 2 };
      if (preset === 'nightwave' && width === 720) {
        await mouse('mouseMoved', noticePoint);
        await until(() => ev(`${element(noticeSelector)}?.matches(':hover')`));
        await delay(2750);
        assert.ok(await ev(`!!${element(noticeSelector)}`), '悬停暂停回执的自动关闭');
      }
      await click(element('.config-result-notice-close'));
      await until(() => ev(`!${element(noticeSelector)}`));
    }
  }
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await click(button('删除 MCP…'));
  await click(sheetButton('删除'));
  await until(() => !resources.some(item => item.resourceId === 'x2'));
  await select('x90');
  await heading('角色独立浏览器');
  const browserGroup = body;
  const pathEdit = element(`${browserGroup} [aria-label="编辑浏览器路径"]`);
  await until(() => ev(`!!${pathEdit}`));
  const sharedBrowser = await ev(`document.querySelector('${browserGroup}').innerText`);
  assert.match(sharedBrowser, /角色配置 → MCP/);
  assert.doesNotMatch(sharedBrowser, /打开.+的浏览器|打开专用窗口/);
  for (const preset of ['nightwave','daylight']) {
    await click(element(themeControl(preset)));
    await until(() => ev(`document.documentElement.dataset.uiPreset === '${preset}'`));
    for (const [width, height] of [[1440,840],[720,540],[1280,800]]) {
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await until(() => ev(`[${pathEdit}].every(node => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
      })`), '浏览器操作在正文宽度内');
    }
  }
  await ev(`${pathEdit}.focus()`);
  for (const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent', { type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13, text:type === 'keyDown' ? '\r' : '' });
  await sheetTitle('浏览器路径');
  await value('input', 'C:/Custom/msedge.exe');
  await save();
  await closed();
  assert.equal(browserStatus.customPath, 'C:/Custom/msedge.exe');
  await click(pathEdit);
  await click(sheetButton('清空路径'));
  await save();
  await closed();
  assert.equal(browserStatus.customPath, null);
  await tab('MCP');
  await select('x1');
  await click(button('删除 MCP…'));
  await click(sheetButton('删除'));
  await until(() => !resources.some(item => item.resourceId === 'x1'));
  assert.ok(!bindings.b.some(item => item.resourceId === 'x1') && bindings.b.some(item => item.capability === 'chat_model'), '关闭的扩展删除后保留模型绑定');
  await tab('本机');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  // 完整动效下导航按钮已高亮时，正文仍可能停在原处。检查首尾分组实际滚入吸顶栏下方。
  const localGroupVisible = id => ev(`(() => {
    const group = ${element('#config-local-' + id)};
    const body = group.closest('.config-leaf-body');
    const bottom = body.getBoundingClientRect().bottom;
    const nav = ${element('[aria-label=本机设置分类]')}.getBoundingClientRect();
    const anchor = ${element('[data-local-anchor="' + id + '"]')}.getBoundingClientRect();
    // 吸顶栏边缘可以盖住分组留白，标题和控件必须完整可见。
    return (group.id !== 'config-local-appearance' || body.scrollTop === 0)
      && anchor.left >= nav.left - 1 && anchor.right <= nav.right + 1
      && [...group.children].every(child => {
        const box = child.getBoundingClientRect();
        return box.height > 0 && box.top >= nav.bottom && box.bottom <= bottom;
      });
  })()`);
  const motionPreference = element('#config-local-appearance select');
  await clickLocalAnchor('外观与动效');
  await ev(setValue(motionPreference, 'full'));
  await clickLocalAnchor('版本与连接');
  await until(() => localGroupVisible('connection'), '完整动效下跳至版本与连接');
  await clickLocalAnchor('外观与动效');
  await until(() => localGroupVisible('appearance'), '完整动效下返回外观与动效');
  await ev(setValue(motionPreference, 'system'));
  assert.equal(await localGroupVisible('connection'), false, '页首看不到末组');
  await clickLocalAnchor('版本与连接');
  assert.ok(await localGroupVisible('connection'), '跟随系统减少动效时立即定位屏外的版本与连接');
  await clickLocalAnchor('来信通知');
  assert.ok(await localGroupVisible('notifications'), '跟随系统减少动效时立即定位来信通知');
  const notifications = '#config-local-notifications [role=switch]';
  assert.equal(await ev(`document.querySelector('${notifications}').getAttribute('aria-checked')`), 'false');
  await ev(`document.querySelector('${notifications}').focus()`);
  for (const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent', { type, key:' ', code:'Space', windowsVirtualKeyCode:32 });
  await until(() => ev("localStorage.getItem('nowadays-share-notifications') === '1'"), '键盘开启系统通知');
  await click(element(notifications));
  await until(() => ev("localStorage.getItem('nowadays-share-notifications') === '0'"), '关闭系统通知');
  await clickLocalAnchor('网络代理');
  const proxy = '#config-local-network';
  const policy = element(proxy + ' select');
  const address = element(proxy + ' input');
  const fields = () => ev(`document.querySelectorAll('${proxy} input').length`);
  const checkProxyWidth = async () => {
    const overflow = await ev(`(() => {
      const leaf = ${element(proxy)}.closest('.config-leaf-body');
      return leaf.scrollWidth - leaf.clientWidth;
    })()`);
    assert.ok(overflow <= 1, '窄窗代理设置不能横向滚动，超出 ' + overflow + 'px');
  };
  const setPolicy = async (mode, expected) => {
    await ev(setValue(policy, mode));
    await until(async () => (await fields()) === expected, '代理策略显示关联字段');
    await checkProxyWidth();
  };
  await until(() => ev(`${policy}?.value === 'auto' && !${policy}.disabled`));
  assert.equal(await fields(), 0);
  await checkProxyWidth();
  assert.equal(await ev(`${element(proxy)}.textContent.includes('旧设置指定了代理地址')`), true);
  await click(button('保存', proxy));
  await until(() => proxySettings.proxyUrl === null && ev(`!${policy}.disabled && !${element(proxy)}.textContent.includes('旧设置指定了代理地址')`));
  assert.equal(proxySettings.noProxy, 'saved.local');
  await setPolicy('manual', 2);
  await ev(setValue(address, 'ftp://invalid'));
  await tab('用量');
  await tab('本机');
  await until(() => ev(`${policy}?.value === 'manual' && !${policy}.disabled && ${address}?.value === 'ftp://invalid'`), '重新进入本机保留未保存的策略和地址');
  assert.equal(await ev("document.querySelector('.config-local-anchor[aria-current]')?.getAttribute('aria-label')?.includes('网络代理')"), true);
  assert.equal(await ev("document.querySelector('.config-local-anchor[aria-current]')?.innerText.trim()"), '代理', '窄窗使用单行短标签');
  assert.equal(await ev("[...document.querySelectorAll('.config-local-anchor')].some(el => el.getAttribute('aria-label')?.includes('记忆搜索'))"), false);
  const proxyLayout = () => ev(`[${element(proxy)}.offsetHeight, (${button('保存', proxy)}).offsetTop]`);
  const beforeError = await proxyLayout();
  await click(button('保存', proxy));
  await until(() => ev(`${address}.getAttribute('aria-invalid') === 'true'`));
  assert.deepEqual(await proxyLayout(), beforeError, '无效地址不改变分组高度与保存按钮位置');
  await setPolicy('auto', 0);
  assert.equal(await ev(`!!${button('保存', proxy)}`), false, '自动策略忽略隐藏的手动草稿');
  await setPolicy('manual', 2);
  assert.equal(await ev(`${address}.value`), 'ftp://invalid');
  await setPolicy('off', 0);
  await click(button('保存', proxy));
  await until(() => proxySettings.mode === 'off');
  assert.equal(proxySettings.proxyUrl, null);
  assert.equal(proxySettings.noProxy, 'saved.local');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const embedding = '#config-local-memory-embedding';
  const recallSwitch = element(embedding + ' input[type="checkbox"]');
  const recallName = element(embedding + ' input[role=combobox]');
  await tab('模型服务');
  await click(button('记忆搜索', '.config-service-kinds'));
  await until(() => ev(`!!${recallSwitch} && !${recallSwitch}.disabled`));
  await click(recallSwitch);
  await until(() => ev(`!!${recallName}`));
  await ev(setValue(recallName, 'bge-m3'));
  await tab('模型服务');
  await click(button('记忆搜索', '.config-service-kinds'));
  await until(() => ev(`${recallName}?.value === 'bge-m3' && !${recallSwitch}?.disabled && ${recallSwitch}.checked === true`), '从模型服务返回仍保留记忆搜索开关和型号');
  assert.ok(await ev(`${element(embedding)}.textContent.includes('未保存') && !!${button('保存', embedding)}`));
  await ev(setValue(recallName, ''));
  await click(recallSwitch);
  await until(() => ev(`!${button('保存', embedding)}`));
  await tab('技能');
  skillFailure = 'EMPTY';
  await add('添加技能');
  await sheetText('这个目录里还没有 Skill');
  assert.equal(await ev(`!!${field('input[aria-label="技能目录"]')}`), false);
  skillFailure = 'UNREADABLE';
  await click(sheetButton('更换来源')); await sheetText('目录无法读取');
  skillFailure = 'CHANGED';
  await click(sheetButton('更换来源'));
  await until(() => ev(`!!document.querySelector('${sheet} input[type=checkbox]')?.checked`));
  await click(sheetButton('添加')); await sheetText('目录内容已变更');
  assert.equal(await ev(`document.querySelectorAll('${sheet} input[type=checkbox]').length`), 0);
  skillFailure = ''; scanLibrary = true;
  await click(sheetButton('更换来源'));
  await until(() => ev(`document.querySelectorAll('${sheet} input[type=checkbox]').length===2`));
  await ev(`document.querySelectorAll('${sheet} input[type=checkbox]').forEach(el=>el.click())`);
  await click(sheetButton('添加'));
  await heading('临时方法');
  assert.equal(resources.find(item => item.resourceId === 'x3').config.sourcePath, path.join(temp, 'skill'));
  await click(element('.config-detail-back'));
  await select('x4');
  await heading('摘录方法');
  assert.equal(await ev(`!!document.querySelector('.config-extension-target')`), false, '技能详情不再平铺角色跳转区');
  await click(element('.config-detail-back'));
  assert.equal(await ev(`document.querySelector('.config-service-list-row[data-resource-id="x4"] .config-service-row-sub')?.textContent`), '本地技能 · other', '技能清单副标题仅体现资源属性');
  await select('x4');
  await heading('摘录方法');
  assert.match(await ev(`${element(body)}?.innerText`), /整理摘录/, '技能详情展示简介');
  assert.doesNotMatch(await ev(`${element(body)}?.innerText`), /角色会在任务需要时查阅已开启的技能/, '移除空洞废话');
  await returnRole();
  await pickRole('b');
  await tab('Skill');
  await addResource();
  assert.equal(await ev("document.querySelectorAll('.config-resource-choice input').length"), 2);
  for (const name of ['摘录方法', '临时方法']) await click(field('input[aria-label="' + name + '"]'));
  await until(() => ev("document.querySelector('.config-sheet .config-save-btn')?.innerText.includes('添加 2 项')"));
  assert.ok(await ev(`(() => {
    const link = document.querySelector('.config-sheet .config-resource-manage');
    const last = [...document.querySelectorAll('.config-resource-choice')].at(-1);
    return getComputedStyle(link).borderTopWidth === '0px' && link.getBoundingClientRect().top > last.getBoundingClientRect().bottom;
  })()`), '目录管理链接与候选项分开');
  await shot('role-skill-picker.png');
  await applyResources();
  assert.equal(bindings.b.filter(item => item.capability === 'skill' && item.enabled).length, 2);
  assert.match(await ev("document.querySelector('.config-role-resources').innerText"), /已全部添加/);
  await shot('role-skill.png');
  assert.equal(await ev("!!document.querySelector('.config-role-resources [role=switch]')"), false);
  await removeResource('临时方法');
  await applyResources();
  assert.ok(!bindings.b.some(item => item.resourceId === 'x3'));
  assert.ok(bindings.b.some(item => item.resourceId === 'x4' && item.enabled));
  assert.ok(bindings.b.some(item => item.resourceId === 'x90' && item.enabled));
  await addResource();
  assert.equal(await ev("document.querySelectorAll('.config-resource-choice input').length"), 1);
  await click(sheetButton('在设置中管理 →'));
  await until(() => ev("document.querySelector('.studio-shell').dataset.page==='settings'"));

  // 挂起创建语音服务响应，验证返回按钮在途挡住导航，完成后可返回并带入探测缓存。
  await tab('模型服务');
  assert.deepEqual(await ev("[...document.querySelectorAll('.config-kind-tabs button')].map(x=>x.textContent)"), ['对话与通用', '语音', '生图']);
  await kind('语音');
  await add('添加语音服务');
  await setFields([['input[aria-label="语音服务名称"]', '本机测试语音'], ['input[aria-label="语音服务地址"]', 'http://127.0.0.1:8880']]);
  await assertSingleProbe();
  await click(sheetButton('测试连接'));
  await until(() => voiceServiceProbes.length === 1);
  await sheetText('个引擎');
  await value('select[aria-label="默认语音引擎"]', 'cosyvoice');
  const voiceCreateArrived = new Promise(resolve => { pendingVoiceCreate = { arrived: resolve, release: null }; });
  await click(sheetButton('添加'));
  await until(() => pendingVoiceCreate?.release);
  await voiceCreateArrived;
  const releaseVoiceCreate = pendingVoiceCreate.release;
  pendingVoiceCreate = null;
  try {
    await ev(`${element('.config-return-link')}.click()`);
    assert.equal(await ev("document.querySelector('.studio-shell')?.dataset.page"), 'settings', '写入期间返回不能卸载纸笺');
    assert.equal(await ev(`${field('h3')}?.textContent`), '添加语音服务');
  } finally { releaseVoiceCreate(); }
  await heading('本机测试语音');
  assert.equal(voiceServices[0].config.defaultEngine, 'cosyvoice');
  await checkCompactProbe('连接');
  await checkCompactProbe('引擎');
  await returnRole();
  await tab('模型');
  await openRoleRow('media:voice');
  await until(() => ev(`${field('select[aria-label="语音服务"]')}?.value==='voice-1'`));
  await sheetText('mock-tts');
  assert.equal(await ev(`!!${field('.nd-voice-toggle')}`), false, '尚未创建角色语音时不显示启停');
  await click(button('在设置中管理 →', voice));
  await heading('本机测试语音');
  await kind('对话与通用');
  await kind('语音');
  assert.equal(await ev(`!!${element(sheet)}`), false, '切分类不回显旧探测纸笺');

  await kind('生图');
  await add('添加生图服务');
  await ev(setValue(group('名称', 'input'), '本机测试生图'));
  await ev(setValue(group('连接', 'input'), 'http://127.0.0.1:8188'));
  await value('input[aria-label="生图密钥"]', 'secret-img');
  await assertSingleProbe();
  await click(sheetButton('内置 MOSS-Image 模板'));
  await click(sheetButton('读取模型列表'));
  await sheetText('已读取 2 个模型');
  await openModelOptions(2);
  const modelKey = (key, options = {}) => ev(`${field(modelName)}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true, ...options })}))`);
  const activeModel = () => ev(`document.getElementById(${field(modelName)}.getAttribute('aria-activedescendant'))?.textContent ?? null`);
  await modelKey('ArrowDown', { isComposing: true });
  assert.equal(await activeModel(), null, '中文输入法方向键优先用于输入法候选');
  await modelKey('Escape', { isComposing: true });
  assert.equal(await ev(`${field(modelName)}.getAttribute('aria-expanded')`), 'true', '输入法 Escape 保留模型候选');
  await modelKey('ArrowDown');
  const firstModel = await activeModel();
  assert.ok(firstModel);
  await modelKey('ArrowDown');
  const secondModel = await activeModel();
  assert.ok(secondModel && secondModel !== firstModel);
  await modelKey('ArrowUp');
  assert.equal(await activeModel(), firstModel);
  await modelKey('Enter');
  assert.equal(await ev(`${field(modelName)}.value`), firstModel);
  assert.equal(await ev(`document.activeElement === ${field(modelName)}`), true, '选中候选后焦点保留在输入框');
  await openModelOptions(2);
  await modelKey('Escape');
  assert.equal(await ev(`${field(modelName)}.getAttribute('aria-expanded')`), 'false');
  assert.equal(await ev("!!document.querySelector('.config-sheet-confirm')"), false, 'Escape 优先关闭候选列表');
  await openModelOptions(2);
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  assert.equal(await ev(`document.activeElement !== ${field(modelName)} && ${field(modelName)}.getAttribute('aria-expanded') === 'false'`), true, 'Tab 移动焦点并关闭候选列表');
  await openModelOptions(2);
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9 });
  assert.equal(await ev(`document.activeElement !== ${field(modelName)} && ${field(modelName)}.getAttribute('aria-expanded') === 'false'`), true, 'Shift+Tab 反向移动焦点并关闭候选列表');
  await chooseModel('moss-v1.safetensors', 2);
  await assertSingleProbe();
  await click(sheetButton('测试连接'));
  await until(() => imageServiceProbes.length === 2);
  await sheetText('已确认模型「moss-v1.safetensors」');
  assert.ok(!(await ev(`${element(sheet)}.innerText`)).includes('已读取 2 个模型'), '单次探测后只显示最新日志');
  await click(sheetButton('添加'));
  await heading('本机测试生图');
  assert.equal(imageServices[0].config.timeoutMs, 15000);
  assert.equal(imageServices[0].config.modelName, 'moss-v1.safetensors');
  await checkCompactProbe('连接');
  await checkCompactProbe('默认模型');
  await edit();
  await value('input[aria-label="生图服务名称"]', '默认 ComfyUI');
  await value('input[aria-label="生图密钥"]', 'img-secret-2');
  await click(sheetButton('读取模型列表'));
  await until(() => imageServiceProbes.length === 3);
  await save();
  await heading('默认 ComfyUI');
  assert.equal(imageServices[0].config.timeoutMs, 15000, '保存新界面字段时保留既有生图等待上限');
  await edit();
  await assertSingleProbe();
  await click(sheetButton('测试连接'));
  await until(() => imageServiceProbes.length === 4);
  await sheetText('已确认模型「moss-v1.safetensors」');
  await close();
  await kind('对话与通用');
  await kind('生图');
  await select('img-1');
  await heading('默认 ComfyUI');
  const imageSwitch = element('[role=switch][aria-label="全局启用默认 ComfyUI"]');
  await ev(`(() => {
    const original = window.fetch;
    window.fetch = function(input, options) {
      if (String(input)==='/v1/image-services/img-1' && options?.method==='PATCH') {
        window.fetch = original;
        return new Promise(resolve => {
          window.rejectFixtureToggle = () => resolve(new Response(JSON.stringify({ error: { message: '测试替身写入失败' } }), { status: 503, headers: {'content-type':'application/json'} }));
        });
      }
      return original.call(this,input,options);
    };
  })()`);
  await click(imageSwitch);
  await until(() => ev("typeof window.rejectFixtureToggle==='function'"));
  assert.equal(await ev(`${imageSwitch}?.getAttribute('aria-disabled')`), 'true', '写入期间管理开关禁用');
  assert.equal(await ev(`${imageSwitch}?.getAttribute('aria-busy')`), 'true', '写入期间管理开关显示忙碌');
  await ev('window.rejectFixtureToggle()');
  await until(() => ev(`${imageSwitch}?.getAttribute('aria-checked') === 'true' && ${imageSwitch}?.getAttribute('aria-disabled') !== 'true' && !${imageSwitch}?.disabled && document.body.innerText.includes('已恢复原状')`));
  assert.equal(imageServices[0].enabled, true, '点击失败不能写入新启停状态');
  await click(imageSwitch);
  await until(() => imageServices[0].enabled === false);
  await edit();
  await ev(`${field(modelName)}.focus()`);
  assert.equal(await ev(`document.querySelectorAll('${sheet} .ui-combobox-options [role=option]').length`), 0, '停用生图服务要清空候选');
  await close();
  await click(imageSwitch);
  await until(() => imageServices[0].enabled === true);
  await edit();
  await click(sheetButton('读取模型列表'));
  await until(() => imageServiceProbes.length === 5);
  await sheetText('已读取 2 个模型');
  await close();
  for (const [width,height] of [[1440,840],[720,540]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await ev('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await ev('document.documentElement.scrollWidth<=innerWidth+1'), true, `${width} 横向溢出`);
    const bounds = await ev("(()=>{const a=document.querySelector('.config-book').getBoundingClientRect(),b=document.querySelector('.config-leaf-foot').getBoundingClientRect(),c=document.querySelector('.ui-page-dock').getBoundingClientRect();return {bookBottom:a.bottom,footBottom:b.bottom,dockBottom:c.bottom,height:innerHeight}})()");
    assert.ok(bounds.footBottom<=bounds.bookBottom+1 && bounds.dockBottom<=bounds.height+1, JSON.stringify({width,bounds}));
    await shot(`settings-${width}.png`);
  }
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  await returnRole();
  await until(() => ev(`!!${field('select[aria-label="语音服务"]')}`), '返回管理入口所在的语音编辑器');
  await close();
  await tab('模型');
  assert.equal(bindings.b.find(item => item.capability === 'chat_model').resourceId, 'm1');
  await openRoleRow('model:memory');
  await sheetText('重新整理');
  await ev("[...document.querySelectorAll('.config-sheet button')].find(b=>b.textContent==='重新整理').click()");
  await sheetText('还有 3 条待整理');
  assert.equal(memoryRetries, 1);
  assert.equal(await ev("document.querySelector('.config-sheet').innerText.includes('重新整理')"), false);
  await close();
  await openRoleRow('media:image');
  await until(() => ev(`${field('.nd-image-service-row select')}?.value==='img-1' && ${field(modelName)}?.value==='moss-v1.safetensors'`));
  assert.equal(await ev(`!!${field('.config-save-btn:not(:disabled)[aria-label="使用这些默认值"]')}`), true, '有效的首次预填无需修改参数即可保存');
  // 首次预填保留已读取的候选，显式保存后面板会清空探测缓存。
  await openModelOptions(2);
  await ev(`${field('.nd-image-service-row select')}.focus()`);
  await click(sheetButton('使用这些默认值'));
  await closed();
  assert.equal(sceneImages.b?.settings.modelPath, 'moss-v1.safetensors');
  assert.equal(sceneImages.b.settings.autoGenerateEnabled, false, '默认设置不打开自动生图');
  const savedDefaults = structuredClone(sceneImages.b);
  await tab('外观');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await openSheet(outfit('另一套'), '编辑服饰');
  await click(field('[data-outfit-section="outfit"]'));
  await expandDisclosure('用于对话过场图', sheet);
  await click(sheetButton('编辑另一套的画面描述'));
  await sheetTitle('另一套 · 对话过场图');
  await until(() => ev("document.activeElement?.getAttribute('aria-label')==='另一套提示词' && !document.activeElement.closest('[inert]')"), '直达当前服饰的提示词');
  await shot('outfit-prompt-720.png');
  await click(field('.config-sheet-x'));
  await sheetTitle('编辑服饰');
  await until(() => ev(`!!${sheetButton('编辑另一套的画面描述')}`), '回到窄窗服饰详情');
  await close();
  assert.equal(imagePreviews.length, 0);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await tab('模型');
  await openRoleRow('media:image');
  await expandDisclosure('画面描述', sheet);
  const outfitPrompt = 'input[placeholder="例如：米色风衣，深色长裤"]';
  const basePrompt = 'textarea[aria-label="基础锚点提示词"]';
  assert.ok(await ev(`!!${field(outfitPrompt)}`));
  await ev(`${field(basePrompt)}.focus()`);
  await setFields([[modelName, 'draft-model'], [outfitPrompt, '风衣草稿']]);
  await sheetText('处改动未保存');
  await click(button('在设置中管理 →', image));
  await heading('默认 ComfyUI');
  await click(element('.config-detail-back'));
  await add('添加生图服务');
  await ev(setValue(group('名称', 'input'), '备用生图'));
  await ev(setValue(group('连接', 'input'), 'http://127.0.0.1:8189'));
  await click(sheetButton('添加'));
  await heading('备用生图');
  await click(button('删除生图服务…'));
  await click(sheetButton('删除'));
  await until(() => imageServices.length === 1);
  await returnRole();
  await until(() => ev(`${field(modelName)}?.value==='draft-model'`), '跨页返回原生图编辑器且保留待选模型');
  await expandDisclosure('画面描述', sheet);
  assert.equal(await ev(`${field(outfitPrompt)}.value`), '风衣草稿', '跨页保留服装提示草稿');
  await click(button('读取模型列表', image));
  await sheetText('已读取 2 个模型');
  await chooseModel('moss-v2.safetensors', 2);
  await click(button('测试连接', image));
  await sheetText('已确认模型「moss-v2.safetensors」');
  const generateBase = field('button[aria-label="用对话模型生成基础锚点提示词"]');
  await click(generateBase);
  await until(() => ev(`${field(basePrompt)}?.value==='初版基础特征，银发碧眼'`));
  await click(generateBase);
  await until(() => ev(`${field(basePrompt)}?.value==='精修基础特征，银发琥珀瞳'`));
  assert.equal(anchorPromptCalls.at(-1).previousPrompt, '初版基础特征，银发碧眼');
  await click(field('button[aria-label="用对话模型生成「另一套」服饰提示词"]'));
  await until(() => ev(`${field(outfitPrompt)}?.value==='精修服饰：米色长款风衣，黑色短靴'`));
  assert.equal(anchorPromptCalls.at(-1).previousPrompt, '风衣草稿');
  await ev(`${field('.nd-image input[type=file]')}.click=()=>{}`);
  await click(field('button[aria-label="上传参考图生成基础锚点提示词"]'));
  const docImg = await cmd('DOM.getDocument');
  const anchorUpload = await cmd('DOM.querySelector', { nodeId: docImg.root.nodeId, selector: `${image} input[type=file]` });
  await cmd('DOM.setFileInputFiles', { nodeId: anchorUpload.nodeId, files: [startPath] });
  await until(() => ev(`${field(basePrompt)}?.value==='参考图提炼：黑发杏眼，柔和眉眼'`));
  await ev(`delete ${field('.nd-image input[type=file]')}.click`);
  assert.equal(anchorPromptCalls.at(-1).hasUpload, true);
  assert.equal(await ev(`${field(modelName)}.value`), 'moss-v2.safetensors');
  holdMediaPreview = 'image';
  await click(button('测试生图', image));
  await until(() => releaseMediaPreview && ev(`!!${field('.nd-image-figure .photo-development[data-state=pending]')}`));
  releaseMediaPreview(); releaseMediaPreview = undefined;
  await until(() => ev(`${field('.nd-image-figure [role=alert]')}?.textContent.includes('样图无法解码')`));
  assert.equal(await ev(`!!${field('.nd-image-figure img')}`), false, '无法解码的结果不会被展示');
  await click(button('重试', `${image} .nd-image-figure`));
  await until(() => imagePreviews.length === 2 && ev(`${field('.nd-image-figure img')}?.naturalWidth>0 && !!${field('.nd-image-figure .photo-development-reveal')}`));
  assert.equal(imagePreviews.at(-1).settings.modelPath, 'moss-v2.safetensors');
  assert.deepEqual(sceneImages.b, savedDefaults, '草稿试生图不落库');
  for (const [width,height] of [[1280,800],[1440,840],[720,540]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await ev('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await ev('document.documentElement.scrollWidth<=innerWidth+1'), true, `role-image ${width} 横向溢出`);
    await shot(`image-${width}.png`);
  }
  // 统一基于 base-select 的下拉设计语言校验：白昼与晚风均应呈现自定义外观而非系统白框。
  assert.equal(await ev(`getComputedStyle(document.querySelector('${image} select')).appearance`), 'base-select');
  assert.equal(await ev(`getComputedStyle(document.querySelector('.config-role-switch')).appearance`), 'base-select');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const selectBox = await ev(`(() => { const el = document.querySelector('${image} .nd-image-service-row select'); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...selectBox });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...selectBox });
  await until(() => ev(`document.querySelector('${image} .nd-image-service-row select').matches(':open')`), 'daylight-select-open');
  await shot('select-open-daylight.png');
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => ev(`!document.querySelector('${image} .nd-image-service-row select').matches(':open')`), 'daylight-select-closed-by-escape');
  assert.equal(await ev(`!!document.querySelector('${sheet}') && !document.querySelector('.config-sheet-confirm')`), true, 'Esc 关闭下拉菜单时不得误触关闭或丢弃确认框');
  await click("[...document.querySelectorAll('.ui-theme-switcher button')].find(item=>item.textContent.includes('晚风电台'))");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.uiPreset==='nightwave' && !document.documentElement.hasAttribute('data-theme-transition')"));
  const selectBoxNight = await ev(`(() => { const el = document.querySelector('${image} .nd-image-service-row select'); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...selectBoxNight });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...selectBoxNight });
  await until(() => ev(`document.querySelector('${image} .nd-image-service-row select').matches(':open')`), 'nightwave-select-open');
  await shot('select-open-nightwave.png');
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => ev(`!document.querySelector('${image} .nd-image-service-row select').matches(':open')`), 'nightwave-select-closed');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await shot('image-night-720.png');
  await ev(`${field(modelName)}.scrollIntoView({ block: 'end' })`);
  await openModelOptions(2);
  const candidatePoint = await ev(`(() => {
    const option = document.querySelector('${sheet} .ui-combobox-options [aria-selected=true]');
    const box = option.getBoundingClientRect();
    const x = Math.round((box.left + box.right) / 2);
    const y = Math.round((box.top + box.bottom) / 2);
    return { x, y, visible: option.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert.equal(candidatePoint.visible, true, '窄窗纸笺内已选项可见且能命中');
  const { x, y } = candidatePoint;
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x, y });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x, y });
  assert.equal(await ev(`document.activeElement === ${field(modelName)} && ${field(modelName)}.getAttribute('aria-expanded') === 'false'`), true, '指针选中后保留输入焦点并收起列表');
  await save();
  await until(() => sceneImages.b?.settings.modelPath === imagePreviews.at(-1)?.settings.modelPath);
  await closed();
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await openRoleRow('media:voice');
  await until(() => ev(`${field('select[aria-label="语音服务"]')}?.value==='voice-1'`));
  await sheetText('mock-tts');
  const emotionMode = field('select[aria-label="预设试听情绪"]');
  const emotionInput = field('input[aria-label="试听情绪指令"]');
  assert.equal(await ev(`!!${emotionInput}`), false);
  await ev(setValue(emotionMode, 'custom'));
  await until(() => ev(`!!${emotionInput}`));
  await ev(setValue(emotionInput, '稍慢'));
  await ev(setValue(emotionMode, '开心'));
  await until(() => ev(`!${emotionInput}`));
  await ev(setValue(emotionMode, 'custom'));
  await until(() => ev(`${emotionInput}?.value==='稍慢'`));
  await ev(setValue(emotionMode, ''));
  await until(() => ev(`!${emotionInput}`));
  const referenceMode = `[...document.querySelectorAll('${voice} select')].find(select=>[...select.options].some(option=>option.value==='cross_language'))`;
  await ev(setValue(referenceMode, 'cross_language'));
  const docVoice = await cmd('DOM.getDocument');
  const voiceFileInput = await cmd('DOM.querySelector', { nodeId: docVoice.root.nodeId, selector: `${voice} input[type=file]` });
  await cmd('DOM.setFileInputFiles', { nodeId: voiceFileInput.nodeId, files: [sampleWavPath] });
  await sheetText('待上传：sample.wav');
  assert.equal(voiceUploadCalled, false);
  await ev(`${button('播放参考录音', voice)}.click()`, true);
  await until(() => ev(`!!${button('停止参考录音', voice)} && !!${field('.nd-voice-reference-playback .ui-voice-wave[data-state=playing]')}`));
  await click(button('停止参考录音', voice));
  await until(() => ev(`!!${button('播放参考录音', voice)}`));
  assert.equal(voicePreviewRequests.length, 0, '本地参考录音播放不发起合成');
  holdMediaPreview = 'voice';
  await ev(`${button('生成试听', voice)}.click()`, true);
  await until(() => releaseMediaPreview && ev(`!!${field('.nd-voice-preview-actions [aria-busy=true] .ui-voice-wave[data-state=synthesizing]')}`));
  releaseMediaPreview(); releaseMediaPreview = undefined;
  await until(() => voicePreviewRequests.length === 1);
  await until(() => ev(`!!${field('.nd-voice-preview-actions .ui-voice-wave[data-state=playing]')}`));
  await click(button('停止播放', voice));
  await until(() => ev(`!${field('.nd-voice-preview-actions .ui-voice-wave[data-state=playing]')}`));
  assert.ok(voicePreviewRequests[0].contentType.includes('multipart/form-data') && voicePreviewRequests[0].hasPayload && voicePreviewRequests[0].hasFile);
  assert.equal(voiceUploadCalled, false);
  await save();
  await until(() => voicePutRequests.length === 1);
  assert.ok(voicePutRequests[0].contentType.includes('multipart/form-data') && voicePutRequests[0].hasFile);
  assert.equal(voiceUploadCalled, false);
  await closed();
  await openRoleRow('media:voice');
  await sheetText('sample.wav');
  await close();

  await tab('MCP');
  assert.equal(await ev(`[...document.querySelectorAll(${JSON.stringify(`${editor} .ui-disclosure-trigger`)})].some(trigger=>trigger.getClientRects().length && trigger.textContent.includes('角色笔记'))`), false, '工具与技能不再重复挂载角色笔记');

  await pickRole('__new');
  await sheetTitle('新建角色');
  // 同名角色必须能在查找设置中选对，删除其中一位后不再显示编号。
  await setFields([['input', '乙角色'], ['textarea', '丙的设定']]);
  await click(sheetButton('创建角色'));
  await isPicked('乙角色 · #c');
  await closed();
  await until(() => ev("document.querySelectorAll('.config-scrim,.config-book-scrim').length===0"));
  await click(element('.ui-page-dock .ui-menu-trigger'));
  await click(button('设置', '.ui-menu-panel:not([inert])'));
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  await findBrowserFor('乙角色 · #b');
  await isPicked('乙角色 · #b');
  await until(() => ev("document.querySelector('.config-role-browser')?.textContent.includes('恢复活动')"));
  await tab('设定');
  await expandDisclosure('管理角色卡');
  await openSheet(button('删除角色', editor), '删除角色');
  await click(field('input[name=role-delete]:checked'));
  await click(sheetButton('删除'));
  await until(() => roleDeletes.some(item => item.roleId === 'b' && item.choice === '1'));
  await closed();
  await pickRole('a');
  await isPicked('甲角色');
  await expandDisclosure('管理角色卡');
  await openSheet(button('删除角色', editor), '删除角色');
  await click(`document.querySelectorAll('${sheet} input[name=role-delete]')[1]`);
  await click(sheetButton('删除'));
  await until(() => roleDeletes.some(item => item.roleId === 'a' && item.choice === '0'));
  await isPicked('乙角色');
  await until(() => ev("document.querySelector('.config-result-notice')?.textContent.includes('尚待清理')"));
  await expandDisclosure('管理角色卡');
  await until(() => ev(`${button('删除角色', editor)}?.disabled`));
  assert.deepEqual(errors, []);
  assert.ok(requests.includes('DELETE /v1/resources/x2'));
  assert.ok(midDiff.changed < midDiff.checked * .01 && endDiff.changed < endDiff.checked * .01, `立绘随主题变化：${JSON.stringify({midDiff,endDiff})}`);
  console.log(JSON.stringify({ editIsolation:true, profileDiscard:true, activityStop:true, profileSave:true, outfitManagement:true, roleDeleteBothPaths:true, bindingPreservation:true, quotaSave:true, settingsThreeTabs:true, voiceServiceCreateAndProbe:true, imageServiceCrudAndProbe:true, roleImageDraftProbeAndPreview:true, voiceStagingPreviewAndSave:true, roleCreation:true, modelCreation:true, modelList:true, modelTest:true, extensionManagement:true, night:true, visibleBounds, widths:[1280,1440,720], errors }, null, 2));
}
run().catch(async error => {
  process.exitCode = 1;
  console.error(error, errors, logs.slice(-1200));
  await recordFailure(error);
}).finally(async () => { try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 99999, method: 'Browser.close' })); ws.close(); } } catch {} await delay(500); if (proc && proc.exitCode === null) proc.kill(); server.close(); try { if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('settings-workspace-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {} });
