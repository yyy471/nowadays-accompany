"use strict";
// 从仓库根目录运行；桌面运行时与本地 HTTP 替身，不调用真实模型。
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { resolveElectronExecutable } = require('../helpers/electron-executable.cjs');
const { repoRoot: root, desktopDir, testResultsDir } = require('../helpers/paths.cjs'), output = path.join(testResultsDir, 'dialogue-layout');
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dialogue-layout-'));
const date = '2026-11-09T10:00:00.000Z';
const roles = [{ roleId: 'a', displayName: '甲角色', status: 'ready', defaultWindowId: 'w1' }, { roleId: 'b', displayName: '乙角色', status: 'ready', defaultWindowId: 'w1' }];
const streams = new Set(), requests = [];
const phonePosts = [];
const phonePages = [], archivePages = [];
const acceptedPhone = [];
let modelReady = false;
const waitedPosts = [], discarded = [];
let uploadRound = 0, lateUpload, directStream;
const fileInfo = id => ({ attachmentId: id, fileName: id + '.csv', kind: 'document', mediaType: 'text/csv', byteSize: 20 });
let phoneStreamId = 100;
let holdQueuePage = false;
const scenePages = [];
let releaseQueuePage;
const phoneRecord = (id, sender, content, sequence, submissionId = null) => ({
  messageId: id, windowId: 'w1', sender, content, sequence, channel: 'phone', status: 'completed',
  sourcePlatform: 'nowadays', submissionId, createdAt: date, updatedAt: date,
});
const phoneRows = [phoneRecord('phone-history', 'assistant', '已有的短信历史。', 5)];
function phoneEvent(payload) {
  const streamEventId = ++phoneStreamId;
  for (const stream of streams) stream.write(`id: ${streamEventId}
event: execution
data: ${JSON.stringify({ ...payload, streamEventId })}

`);
}
let rolesOffline = true;
let wardrobeWaiters = [];
let pendingWindowList;
let resumeResponse;
let closingState;
let failStatusOnce = false;
const voiceLines = ['这句**可以**播放。', '这句暂时无法播放。'];
const prefetchedSpeechPath = '/v1/roles/b/windows/w1/segments/s2/speech';
let speechResponse;
let prefetchedSpeechResponse;
function silentWav() {
  const sampleRate = 16000;
  const bytes = sampleRate * 2 * 4;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}
function json(res, data, status = 200) { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(data)); }
const dialoguePresets = [
  {
    id: 'tpl_rpg',
    name: '雨夜探案预设',
    description: '适用于推理与即时状态追踪',
    sourceKind: 'manual',
    isBuiltin: false,
    itemCount: 3,
    sceneItemCount: 2,
    templateVersion: 2,
    updatedAt: date,
    skipped: [],
    items: [
      { id: 'p1', title: '叙事基调', kind: 'prompt', text: '保持冷峻细腻的侦探视角。', enabled: true, showInDialogue: false },
      { id: 'c1', title: '体能与随身状态', kind: 'custom_scene', text: '追踪体力与理智数值。', enabled: true, showInDialogue: true, customSchema: { key: 'rpg_status', valueKind: 'kv', description: '实时数值' } },
      { id: 't1', title: '此刻心声', kind: 'tag_capture', text: '使用 <thought>...</thought> 输出内心独白。', enabled: true, showInDialogue: true, captureTags: { open: '<thought>', close: '</thought>' } },
    ],
  },
];
const DEFAULT_BUILTIN_GROUPS = () => ({
  time_and_scene: { enabled: true, showInDialogue: true },
  present_and_spatial: { enabled: true, showInDialogue: true },
  character_profiles: { enabled: true, showInDialogue: true },
  goals: { enabled: true, showInDialogue: true },
  relationship_and_tone: { enabled: true, showInDialogue: true },
  user_locked: { enabled: true, showInDialogue: true },
  notes: { enabled: true, showInDialogue: true },
});
const rolePresetConfigs = new Map([
  ['a', {
    roleId: 'a',
    presetId: 'tpl_rpg',
    presetName: '雨夜探案预设',
    dialogueMode: 'story',
    storyAutoContinue: true,
    guardrailsEnabled: true,
    builtinGroupsFollowMode: false,
    builtinGroups: DEFAULT_BUILTIN_GROUPS(),
    itemOverrides: [],
    presetSnapshot: structuredClone(dialoguePresets[0]),
    version: 2,
    latestTemplateVersion: 2,
    latestTemplateDeleted: false,
    templateUpdateAvailable: false,
    migratedFromMixedWindows: false,
    updatedAt: date,
  }],
  ['b', {
    roleId: 'b',
    presetId: 'system',
    presetName: '系统原生预设',
    dialogueMode: 'chat',
    storyAutoContinue: false,
    guardrailsEnabled: true,
    builtinGroupsFollowMode: true,
    builtinGroups: DEFAULT_BUILTIN_GROUPS(),
    itemOverrides: [],
    presetSnapshot: null,
    version: 1,
    latestTemplateVersion: null,
    latestTemplateDeleted: false,
    templateUpdateAvailable: false,
    migratedFromMixedWindows: false,
    updatedAt: date,
  }],
]);
function buildRolePresetView(cfg) {
  const keys = Object.keys(cfg.builtinGroups);
  return {
    ...cfg,
    effective: {
      presetId: cfg.presetId,
      presetName: cfg.presetName,
      dialogueMode: cfg.dialogueMode,
      storyAutoContinue: cfg.storyAutoContinue,
      guardrailsEnabled: cfg.guardrailsEnabled,
      enabledBuiltinGroups: keys.filter(k => cfg.builtinGroups[k].enabled),
      visibleBuiltinGroups: keys.filter(k => cfg.builtinGroups[k].enabled && cfg.builtinGroups[k].showInDialogue),
      promptItems: [],
      customItems: [],
      captureItems: [],
    },
  };
}
const sceneStates = new Map([
  ['a', {
    version: 1,
    lastMessageId: 'previous-reply',
    updatedAt: date,
    lastScenePatchInvalid: true,
    updatedKeys: ['builtin:present_and_spatial', 'custom:rpg_status'],
    staleKeys: ['capture:t1'],
    state: {
      timeAndScene: { clockMode: 'realtime', storyTime: '', location: '书房', subLocation: '靠窗旧桌', fixedAppearance: '', weather: '细雨', lightingAndEnv: '台灯暖光' },
      present: [{ name: '甲角色', kind: 'role', position: '窗边', action: '站起整理外套', holding: '温热咖啡', appearanceDelta: '', mood: '神色专注', subtext: '' }],
      spatialRelations: '窗边书桌与门廊相隔三步。',
      characterProfiles: [],
      goals: [],
      relationshipAndTone: { tone: '克制试探', relationshipDynamics: '' },
      userLocked: { windowRules: [], protagonistAppearance: '' },
      notes: [],
      custom: { rpg_status: { kind: 'kv', entries: { 体力: '85/100', 理智: '稳定' } } },
      capturedBlocks: { t1: '外面雨声更大了。' },
    },
  }],
]);
function withJsonBody(req, handle) {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => handle(JSON.parse(body)));
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  requests.push(p);
  const role = roles.find(item => p.includes(`/roles/${item.roleId}`)) ?? roles[0];
  if (p === '/v1/roles/a/attachments' && req.method === 'POST') {
    req.resume();
    if (++uploadRound === 1) return json(res, { items: [{ ...fileInfo('shot'), fileName: '截图.png', mediaType: 'image/png', kind: 'image' }] });
    if (uploadRound === 2) return json(res, { items: ['second', 'first'].map(fileInfo) });
    if (uploadRound === 3) return json(res, { items: [fileInfo('staged')] });
    lateUpload = res;
    return;
  }
  if (p.includes('/attachments/') && req.method === 'DELETE') {
    discarded.push(p);
    return json(res, {});
  }
  if (p === '/v1/roles/a/attachments/shot') {
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2fL8AAAAASUVORK5CYII=', 'base64'));
  }
  if (p === '/v1/roles/a/attachments/table/content') {
    const startRow = Number(new URL(req.url, 'http://localhost').searchParams.get('startRow') || 1);
    return json(res, { ...fileInfo('table'), format: 'csv', startRow, endRow: startRow, totalRows: 2,
      label: '第 ' + startRow + ' 行', content: '表格正文 ' + startRow, locator: { type: 'csv_rows', startRow, endRow: startRow } });
  }
  if (p === '/v1/health') return json(res, { status: 'ok' });
  if (p === '/v1/dialogue-presets') {
    if (req.method === 'POST') return withJsonBody(req, body => {
      const data = body.data ?? body;
      const preset = {
        id: 'fixture-dialogue-preset', name: data.name, description: data.description ?? '',
        sourceKind: 'manual', isBuiltin: false, itemCount: data.items.length,
        sceneItemCount: data.items.filter(x => x.kind && x.kind !== 'prompt').length,
        templateVersion: 1, updatedAt: date, skipped: [], items: data.items,
      };
      dialoguePresets.push(preset);
      json(res, preset, 201);
    });
    return json(res, { items: dialoguePresets.map(({ items, skipped, ...summary }) => summary) });
  }
  if (p === `/v1/roles/${role.roleId}/dialogue-preset`) {
    const cfg = rolePresetConfigs.get(role.roleId);
    if (req.method === 'PUT') return withJsonBody(req, body => {
      cfg.dialogueMode = body.dialogueMode ?? cfg.dialogueMode;
      cfg.storyAutoContinue = body.storyAutoContinue ?? cfg.storyAutoContinue;
      cfg.guardrailsEnabled = body.guardrailsEnabled ?? cfg.guardrailsEnabled;
      cfg.version += 1;
      json(res, buildRolePresetView(cfg));
    });
    return json(res, buildRolePresetView(cfg));
  }
  // 握手成功后断开业务连接，让 Electron 的 desk:// 代理实际遇到网络错误。
  if (p === '/v1/roles') return rolesOffline ? res.destroy() : json(res, { items: roles });
  if (p === `/v1/roles/${role.roleId}`) return json(res, { ...role, definition: { text: '', payload: {} }, definitionRevision: 1 });
  if (p.endsWith('/appearance/outfits')) {
    if (wardrobeWaiters) return wardrobeWaiters.push(res);
    return json(res, { items: [] });
  }
  if (p.endsWith('/state')) return json(res, { state: {}, stateVersion: 1, updatedAt: date });
  if (p.endsWith('/scene-assistant') && req.method === 'GET') return json(res, { revision: 0, enabled: false, status: 'off', modelName: null, resourceId: null });
  if (modelReady && p === '/v1/resources') return json(res, { items: [{ resourceId: 'chat', kind: 'model', name: '离线模型', config: {modelName: 'offline-chat'}, enabled: true }] });
  if (modelReady && p === '/v1/roles/a/bindings') return json(res, { items: [{ resourceId: 'chat', capability: 'chat_model', modelName: 'offline-chat', enabled: true }] });
  if (failStatusOnce && p === '/v1/roles/a/activity') {
    failStatusOnce = false;
    return json(res, { error: { message: 'Service unavailable' } }, 503);
  }
  if ((modelReady || closingState) && p === '/v1/roles/a/activity') return json(res, { activity: { state: closingState || 'active' } });
  if (p === '/v1/roles/a/activity/resume') { resumeResponse = res; return; }
  if (p.endsWith('/messages/search') && req.method === 'POST') {
    return withJsonBody(req, body => {
      if (body.channel === 'phone' && body.before === 5 && body.query === '车票') {
        return json(res, { items: [phoneRecord('remote-phone', 'assistant', '上周的车票。', 2)], segments: [], nextBefore: null });
      }
      const items = body.query === '松林' && body.before === 2 && body.channel === 'scene' ? [{
        messageId: 'old-1', windowId: 'w1', sender: 'user', content: '', sequence: 1, status: 'completed',
        createdAt: date, attachments: [{attachmentId:'doc', ordinal:0, kind:'document', fileName:'松林笔记.txt', byteSize:32}],
      }] : [];
      return json(res, { items, segments: [], nextBefore: null });
    });
  }
  if (p.endsWith('/messages') && req.method === 'POST') {
    return withJsonBody(req, body => {
      if (p === '/v1/roles/a/windows/w1/messages' && body.channel === 'phone') {
        if (body.content === '停机时的草稿') return json(res, { error: { code: 'ROLE_ACTIVITY_STOPPED', message: '角色已停止' } }, 409);
        if (body.content === '补好模型后回复') {
          acceptedPhone.push(body);
          const message = phoneRecord('accepted', 'user', body.content, 12, body.submissionId);
          if (acceptedPhone.length === 1) phoneRows.push(message);
          return json(res, { message, duplicate: acceptedPhone.length > 1, decisionScheduled: false,
            waitReason: modelReady ? 'WINDOW_BLOCKED' : 'MODEL_MISSING' });
        }
        if (body.content === '引用并附文件') {
          waitedPosts.push(body);
          const message = phoneRecord('wait', 'user', body.content, 11, body.submissionId);
          if (waitedPosts.length === 1) phoneRows.push(message);
          return json(res, { message, duplicate: waitedPosts.length > 1, decisionScheduled: false, waitReason: 'WINDOW_BLOCKED' });
        }
        const sequence = phoneRows.at(-1).sequence + 1;
        const message = phoneRecord(`phone-user-${sequence}`, 'user', body.content, sequence, body.submissionId);
        phoneRows.push(message);
        phonePosts.push(message);
        json(res, { message, duplicate: false, decisionScheduled: true }, 201);
        phoneEvent({ type: 'execution_started', executionId: `phone-execution-${sequence}`, triggerType: 'user_message', messageIds: [message.messageId] });
        return;
      }
      return json(res, { error: { code: 'ROLE_ACTIVITY_STOPPED', message: '角色活动已停止，请先恢复活动' } }, 409);
    });
  }
  if (p.endsWith('/voice')) return json(res, { voice: null });
  if (p.endsWith('/windows/w1/scene-state')) {
    const cfg = rolePresetConfigs.get(role.roleId);
    let record = sceneStates.get(role.roleId);
    if (!record) {
      record = {
        version: 1, lastMessageId: 'previous-reply', updatedAt: date, lastScenePatchInvalid: false,
        updatedKeys: [], staleKeys: [],
        state: {
          timeAndScene: { clockMode: 'realtime', storyTime: '', location: '书房', subLocation: '', fixedAppearance: '', weather: '', lightingAndEnv: '' },
          present: [], spatialRelations: '', characterProfiles: [], goals: [], relationshipAndTone: { tone: '', relationshipDynamics: '' },
          userLocked: { windowRules: [], protagonistAppearance: '' }, notes: [], custom: {}, capturedBlocks: {},
        },
      };
      sceneStates.set(role.roleId, record);
    }
    if (req.method === 'PUT') return withJsonBody(req, body => {
      record.state = body.state;
      record.version += 1;
      record.updatedKeys = [];
      record.staleKeys = [];
      record.lastScenePatchInvalid = false;
      const view = buildRolePresetView(cfg);
      json(res, {
        roleId: role.roleId, windowId: 'w1', dialogueMode: cfg.dialogueMode, explicitEnabled: null, enabled: true,
        presetId: cfg.presetId, presetName: cfg.presetName, presetVersion: cfg.version, guardrailsEnabled: cfg.guardrailsEnabled,
        visibleBuiltinGroups: view.effective.visibleBuiltinGroups,
        visibleCustomItems: cfg.presetSnapshot ? cfg.presetSnapshot.items.filter(x => x.kind === 'custom_scene' && x.showInDialogue).map(x => ({ id: x.id, title: x.title, key: x.customSchema.key, valueKind: x.customSchema.valueKind, description: x.customSchema.description ?? '' })) : [],
        visibleCaptureItems: cfg.presetSnapshot ? cfg.presetSnapshot.items.filter(x => x.kind === 'tag_capture' && x.showInDialogue).map(x => ({ id: x.id, title: x.title, open: x.captureTags.open, close: x.captureTags.close })) : [],
        updatedKeys: record.updatedKeys, staleKeys: record.staleKeys,
        version: record.version, lastMessageId: record.lastMessageId, updatedAt: date, busy: false, lastScenePatchInvalid: record.lastScenePatchInvalid,
        state: record.state,
      });
    });
    const view = buildRolePresetView(cfg);
    return json(res, {
      roleId: role.roleId, windowId: 'w1', dialogueMode: cfg.dialogueMode, explicitEnabled: null, enabled: true,
      presetId: cfg.presetId, presetName: cfg.presetName, presetVersion: cfg.version, guardrailsEnabled: cfg.guardrailsEnabled,
      visibleBuiltinGroups: view.effective.visibleBuiltinGroups,
      visibleCustomItems: cfg.presetSnapshot ? cfg.presetSnapshot.items.filter(x => x.kind === 'custom_scene' && x.showInDialogue).map(x => ({ id: x.id, title: x.title, key: x.customSchema.key, valueKind: x.customSchema.valueKind, description: x.customSchema.description ?? '' })) : [],
      visibleCaptureItems: cfg.presetSnapshot ? cfg.presetSnapshot.items.filter(x => x.kind === 'tag_capture' && x.showInDialogue).map(x => ({ id: x.id, title: x.title, open: x.captureTags.open, close: x.captureTags.close })) : [],
      updatedKeys: record.updatedKeys, staleKeys: record.staleKeys,
      version: record.version, lastMessageId: record.lastMessageId, updatedAt: date, busy: false, lastScenePatchInvalid: record.lastScenePatchInvalid,
      state: record.state,
    });
  }
  const makeWindow = (windowId, i = windowId === 'w1' ? 0 : 1) => {
    const cfg = rolePresetConfigs.get(role.roleId);
    return {
      windowId, roleId: role.roleId, kind: i ? 'custom' : 'main', source: 'nowadays', createdAt: date, updatedAt: date,
      dialogueMode: cfg.dialogueMode,
      storyAutoContinue: cfg.storyAutoContinue,
      dialoguePreset: null,
    };
  };
  if (p.endsWith('/windows')) {
    const reply = () => json(res, { items: ['w1', 'w2'].map(makeWindow) });
    return pendingWindowList ? pendingWindowList.promise.then(reply) : reply();
  }
  const settings = p.match(/\/windows\/(w[12])\/settings$/);
  if (settings && req.method === 'PATCH') return withJsonBody(req, body => {
    const windowId = settings[1];
    const cfg = rolePresetConfigs.get(role.roleId);
    if (body.dialogueMode) cfg.dialogueMode = body.dialogueMode;
    if (typeof body.storyAutoContinue === 'boolean') cfg.storyAutoContinue = body.storyAutoContinue;
    json(res, makeWindow(windowId));
  });
  if (p === '/v1/roles/a/windows/w1/events') directStream = res;
  if (p.endsWith('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' }); res.write(': connected\n\n'); streams.add(res); res.on('close', () => streams.delete(res)); return; }
  if (p === '/v1/roles/b/windows/w1/segments/s1/speech') { speechResponse = res; return; }
  if (p === prefetchedSpeechPath) { prefetchedSpeechResponse = res; return; }
  if (p === '/v1/roles/b/windows/w1/messages/r1/scene-image-options') return json(res, { layers: [], reason: '生图服务已停用' });
  if (p === '/v1/roles/b/scene-image') return json(res, { service: { serviceId: 'paint', enabled: false, name: '离线绘图' } });
  if (p === '/v1/image-services') return json(res, { items: [{ serviceId: 'paint', enabled: false, name: '离线绘图',
    credential: { status: 'missing' },
    config: { protocol: 'comfyui', baseUrl: 'http://127.0.0.1:1', timeoutMs: 180000 } }] });
  if (p === '/v1/roles/b/windows/w1/messages') {
    return json(res, {
      items: [{ messageId: 'r1', windowId: 'w1', sender: 'assistant', content: voiceLines.join('\n'), sequence: 1, status: 'interrupted', sourcePlatform: 'nowadays', submissionId: null, createdAt: date, updatedAt: date }],
      segments: voiceLines.map((text, ordinal) => ({ messageId: 'r1', segmentId: `s${ordinal + 1}`, ordinal, kind: 'speech', text, createdAt: date })),
      sceneImages: [], nextAfter: null, nextBefore: null, activeReply: null, cursor: 0,
    });
  }
  if (p === '/v1/roles/a/windows/w1/messages') {
    const channel = new URL(req.url, 'http://127.0.0.1').searchParams.get('channel');
    if (channel === 'phone') {
      const before = new URL(req.url, 'http://127.0.0.1').searchParams.get('before');
      phonePages.push(before);
      const items = before ? [phoneRecord('old-phone', 'user', '更早的短信。', 4)] : phoneRows;
      return json(res, { items, segments: [], sceneImages: [], nextAfter: null, nextBefore: before ? null : 5, activeReply: null, cursor: phoneStreamId });
    }
    const replyDate = '2026-11-09T11:01:00.000Z';
    const legacy = '她叉腰笑道：“上午先从书架找来那本**旧书**。”';
    const replyLines = [
      '她把书放到窗边，顺着折角翻到上次停住的地方。想了一会儿，她轻声说：“我们明天从这一页继续读吧。”',
      '“记得「**带书签**」这三个字。”',
    ];
    const items = [
      ['old-1', 'assistant', '前天留下的第一条笔记。', '2026-11-07T09:30:00.000Z'],
      ['earlier', 'assistant', legacy, date],
      ['m1', 'user', '一条历史消息', '2026-11-09T11:00:00.000Z'],
      ['latest', 'assistant', replyLines.join('\n'), replyDate],
    ].map(([messageId, sender, content, createdAt], index) => ({
      messageId, windowId: 'w1', sender, content, sequence: index + 1, status: 'completed',
      sourcePlatform: 'nowadays', submissionId: null, createdAt, updatedAt: createdAt,
    }));
    const segments = replyLines.map((text, ordinal) => ({
      messageId: 'latest', segmentId: `history-${ordinal}`, ordinal, kind: 'speech',
      text: ordinal === 0 ? text : text.slice(1, -1),
      startOffset: ordinal === 0 ? 0 : replyLines[0].length + 2,
      endOffset: ordinal === 0 ? text.length : replyLines.join('\n').length - 1,
      createdAt: replyDate,
    }));
    segments.push({ messageId: 'earlier', segmentId: 'legacy-inline', ordinal: 0, kind: 'speech', dialogueMode: 'story',
      text: legacy, startOffset: 0, endOffset: legacy.length, createdAt: date });
    const sceneImages = [{
      taskId: 'history-scene', messageId: 'latest', windowId: 'w1', status: 'succeeded', trigger: 'manual',
      layerMode: 'full_scene', startSegmentId: 'history-0', endSegmentId: 'history-1',
      result: { assetId: 'saved-scene' }, createdAt: replyDate, updatedAt: replyDate,
    }];
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    const before = params.get('before');
    if (before) {
      scenePages.push([before, params.get('limit')]);
      return json(res, { items: items.slice(0, 1), segments: [], sceneImages: [], nextAfter: null, nextBefore: null, activeReply: null, cursor: 0 });
    }
    const reply = () => json(res, { items: channel === 'scene' ? items.slice(1) : [...items.slice(1), ...phoneRows],
      ...(params.get('includePhoneState') === '1' && { phoneTail: phoneRows.slice(-2) }),
      segments, sceneImages, nextAfter: null, nextBefore: 2, activeReply: null, cursor: 0 });
    if (holdQueuePage) {
      holdQueuePage = false;
      releaseQueuePage = () => json(res, { error: { code: 'UNAVAILABLE', message: '模拟离线' } }, 503);
      return;
    }
    return reply();
  }
  if (p.endsWith('/windows/w2/messages')) {
    const before = new URL(req.url, 'http://127.0.0.1').searchParams.get('before');
    archivePages.push(before);
    const sequence = before ? 1 : 2;
    const content = before ? '上一页原文' : '一条历史消息';
    const row = { messageId: 'archive-' + sequence, windowId: 'w2', sender: 'user', content, sequence, status: 'completed', createdAt: date };
    return json(res, { items: [row], segments: [], sceneImages: [], nextBefore: before ? null : 2, activeReply: null, cursor: 0 });
  }
  if (p.endsWith('/messages')) return json(res, { items: [{ messageId: 'm1', windowId: 'w1', sender: 'user', content: '一条历史消息', sequence: 1, status: 'completed', sourcePlatform: 'nowadays', submissionId: null, createdAt: date, updatedAt: date }], segments: [], sceneImages: [], nextAfter: null, nextBefore: null, activeReply: null, cursor: 0 });
  return json(res, { error: { message: '测试接口未配置' } }, 404);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { let error; for (const start = Date.now(); Date.now() - start < 16000;) { try { const value = await fn(); if (value) return value; } catch (e) { error = e; } await delay(80); } throw Error(`等待超时 ${error || ''}`); }
let proc, ws, id = 0, logs = '';
const waiting = new Map(), errors = [];
function cmd(method, params = {}) { return new Promise((resolve, reject) => { const n = ++id; waiting.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params })); }); }
async function ev(expression, userGesture = false) { const result = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
async function shot(name) { const result = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(output, name), Buffer.from(result.data, 'base64')); }
async function pressKey(key, windowsVirtualKeyCode) {
  const params = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
  await cmd('Input.dispatchKeyEvent', { ...params, type: 'keyDown', text: key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined });
  await cmd('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
}
async function verifySettingsExit(openerLabel, contentSelector) {
  const opener = `document.querySelector('[aria-label="${openerLabel}"]')`;
  const panel = 'document.querySelector(".ui-modal-panel[aria-modal=true]")';
  await ev(`${opener}.focus(); ${opener}.click()`);
  await until(() => ev(`${panel}?.querySelector(${JSON.stringify(contentSelector)}) && ${panel}.getAnimations().length === 0`));
  const final = await ev(`(async () => {
    const panel = ${panel};
    const backdrop = panel.parentElement;
    const content = panel.querySelector(${JSON.stringify(contentSelector)});
    panel.querySelector('[aria-label="关闭弹窗"]').click();
    while (!backdrop.dataset.closing) await new Promise(resolve => requestAnimationFrame(resolve));
    const contentRetained = panel.contains(content);
    const fade = panel.getAnimations().find(animation => animation.effect.getKeyframes().at(-1)?.opacity === '0');
    await fade.finished;
    return {
      contentRetained,
      panelOpacity: panel.isConnected ? Number(getComputedStyle(panel).opacity) : 0,
      backdropOpacity: backdrop.isConnected ? Number(getComputedStyle(backdrop).opacity) : 0,
    };
  })()`);
  assert.equal(final.contentRetained, true, `${openerLabel}应保留内容直到退场结束`);
  assert.ok(final.panelOpacity <= 0.01 && final.backdropOpacity <= 0.01, `${openerLabel}关闭时透明度回跳 ${JSON.stringify(final)}`);
  await until(() => ev(`!${panel} && document.activeElement === ${opener}`));
}
async function verifyOfflineRecovery() {
  const retry = () => ev("[...document.querySelectorAll('.studio-content button')].find(button => button.textContent.trim() === '重试').click()");
  const proxy = await ev("fetch('/v1/roles').then(async response => [response.status, await response.json()])");
  assert.deepEqual(proxy, [503, { error: { code: 'BACKEND_OFFLINE', message: '本地服务暂时连不上' } }]);
  await until(() => ev("!!document.querySelector('.home-copy [role=alert]')"));
  assert.equal(await ev("!!document.querySelector('.home-scene-empty')"), false);

  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const enter = await ev(`(async () => {
    const body = document.querySelector('.studio-home-content');
    [...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('对话')).click();
    await new Promise(resolve => requestAnimationFrame(resolve));
    document.querySelector('[data-menu-value=single]').click();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return [body.className, body.getAnimations().length];
  })()`);
  assert.deepEqual(enter, ['studio-conversation-content', 0], '进入对话在首帧挂载，不等待旧页面退出');
  await until(() => ev("document.querySelector('.dialogue-empty')?.innerText.includes('本地服务暂时连不上')"));
  assert.deepEqual(await ev("[...document.querySelectorAll('.dialogue-empty button')].map(button => button.textContent.trim())"), ['重试']);
  const listReads = requests.filter(p => p === '/v1/roles').length;
  await retry();
  await until(() => requests.filter(p => p === '/v1/roles').length > listReads);
  const fade = await ev(`(async () => {
    const body = document.querySelector('.studio-conversation-content');
    const keyframes = () => body.getAnimations().map(({ effect }) =>
      [effect.getTiming().duration, ...effect.getKeyframes().map(frame => Number(frame.opacity))]);
    [...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('关系')).click();
    const exit = keyframes();
    await body.getAnimations()[0].finished;
    await new Promise(resolve => requestAnimationFrame(resolve));
    return [exit, keyframes()];
  })()`);
  assert.deepEqual(fade, [[[90, 1, 0]], [[360, 0, 1]]], '普通页面依次淡出、淡入');
  await until(() => ev("document.querySelector('[data-testid=plate-name]')?.textContent === '暂时读不到角色'"));
  assert.match(await ev("document.querySelector('.current-state').innerText"), /本地服务暂时连不上|暂时读不到角色/);
  assert.doesNotMatch(await ev("document.querySelector('.exlibris').innerText"), /还没有角色/);
  rolesOffline = false;
  await retry();
  await until(() => ev("document.querySelector('[data-testid=plate-name]')?.textContent === '甲角色'"));
  await ev("document.querySelector('[aria-label=返回桌面]').click()");
  await until(() => wardrobeWaiters.length && ev("!!document.querySelector('.home-scene-background')"));
  assert.equal(await ev("!!document.querySelector('.home-scene-empty')"), false, '服饰请求在途时只显示背景');
  for (const res of wardrobeWaiters) json(res, { items: [] });
  wardrobeWaiters = null;
  await until(() => ev("document.querySelector('.home-scene-empty')?.textContent.includes('暂无主页立绘')"));
  assert.equal(await ev("document.querySelector('.home-scene-empty button')?.textContent.trim()"), '配置外观');
}
async function verifyResumeActivity() {
  const inputLine = (selector, text) => ev('(() => { const elem = document.querySelector(' + JSON.stringify(selector) +
    '); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(elem,' + JSON.stringify(text) +
    '); elem.dispatchEvent(new Event("input",{bubbles:true})); })()');
  const tap = selector => ev('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const original = '（我走了上去问道）你在干嘛';
  const startSize = await ev('[innerWidth,innerHeight]');
  await ev("document.querySelector('#dialogue-draft').focus()");
  await cmd('Input.imeSetComposition', { text: '你在干嘛', selectionStart: 4, selectionEnd: 4 });
  await ev("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true,cancelable:true}))");
  await cmd('Input.insertText', { text: '你在干嘛' });
  await until(() => ev("document.querySelector('#dialogue-draft').value==='你在干嘛' && !document.querySelector('.player-segments')"));
  await inputLine('#dialogue-draft', original);
  await ev("document.querySelector('#dialogue-draft').setSelectionRange(3,5)");
  await ev("document.querySelector('.player-toggle').click()");
  await until(() => ev("document.querySelectorAll('.player-line').length === 2"));
  assert.deepEqual(await ev("[...document.querySelectorAll('.player-line textarea')].map(v=>v.value)"), ['我走了上去问道','你在干嘛']);
  await tap('.player-toggle');
  await until(() => ev("document.activeElement.id==='dialogue-draft' && document.activeElement.selectionStart===3 && document.activeElement.selectionEnd===5"));
  assert.equal(await ev("document.activeElement.value"), original);
  await tap('.player-toggle');
  await tap('.player-add [aria-label=加一段]');
  await tap('.player-options [data-kind=thought]');
  await until(() => ev("!!document.querySelector('.player-line[data-kind=thought]')"));
  await inputLine('.player-line[data-kind=thought] textarea', '只写在心里的暗号');
  await tap('.player-toggle');
  assert.equal(await ev("document.querySelector('#dialogue-draft').value"), original);
  assert.match(await ev("document.querySelector('.player-toggle').innerText"), /心理 1/);
  await tap('.player-toggle');
  await tap('[aria-label=第3段更多]');
  await tap('[aria-label=移除第3段]');
  await tap('.player-options[role=status] button');
  assert.equal(await ev("document.querySelector('.player-line[data-kind=thought] textarea').value"), '只写在心里的暗号');
  await tap('.player-line[data-kind=thought] .player-kind');
  await tap('.player-options [data-kind=speech]');
  await until(() => ev("!!document.querySelector('[role=alertdialog]')"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('[role=alertdialog]')"));
  assert.equal(await ev("document.querySelector('.player-line[data-kind=thought] textarea').value"), '只写在心里的暗号');
  await tap('[aria-label=第2段更多]');
  await tap('[aria-label=上移第2段]');
  await until(() => ev("document.activeElement===document.querySelector('.player-line textarea')"));
  const theme = async (name, preset) => {
    await ev("[...document.querySelectorAll('.ui-theme-switcher button')].find(b=>b.textContent.includes('" + name + "')).click()");
    await until(() => ev("document.querySelector('.studio-shell')?.dataset.uiPreset==='" + preset + "' && !document.querySelector('html[data-theme-scene], html[data-switching]')"));
  };
  for (const [w,h] of [[1440,840],[720,540]]) {
    await layoutAt(w,h);
    await delay(260);
    await shot('segments-' + w + '.png');
    await theme('晚风电台', 'nightwave');
    await shot('segments-night-' + w + '.png');
    await theme('白昼来信', 'daylight');
    assert.ok(await ev("['.player-lines','.dialogue-composer-actions','.dialogue-send'].every(s=>{const el=document.querySelector(s),r=el.getBoundingClientRect();return r.width>0 && r.left>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 && el.scrollWidth<=el.clientWidth+1})"), '分段与发送可用 ' + w);
  }
  await tap('.player-add [aria-label=预览]');
  await until(() => ev("!!document.querySelector('.player-preview')"));
  assert.equal(await ev("document.querySelector('.player-preview p').textContent"), '“你在干嘛”（我走了上去问道）');
  await shot('preview-720.png');
  await ev("document.querySelector('.player-preview button:nth-child(2)').click()");
  await until(() => ev("document.querySelector('.player-preview p').textContent.includes('只写在心里的暗号')"));
  await tap('[aria-label=收起预览]');
  await layoutAt(...startSize);
  await tap('[aria-label=第3段更多]');
  await tap('[aria-label=移除第3段]');
  await ev("document.querySelector('.player-toggle').click()");
  await until(() => ev("document.querySelector('#dialogue-draft')?.value==='“你在干嘛”（我走了上去问道）'"));
  closingState = 'stopping';
  failStatusOnce = true;
  await ev(`(() => {
    const draft = document.querySelector('#dialogue-draft');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(draft, '等你回来。');
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await ev("document.querySelector('.dialogue-send').click()");
  await until(() => !failStatusOnce && ev("document.querySelector('.dialogue-wait-notice')?.textContent.includes('正在确认角色状态')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-wait-notice button')"), false, '状态暂时读不到时不提前恢复');
  await until(() => ev("document.querySelector('.dialogue-wait-notice')?.textContent.includes('角色正在收尾')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-wait-notice button')"), false, '收尾中不允许恢复');
  closingState = 'stopped';
  await until(() => ev("document.querySelector('.dialogue-wait-notice')?.textContent.includes('未发送，草稿已保留') && !!document.querySelector('.dialogue-wait-notice button')"));
  assert.equal(await ev("document.querySelector('.dialogue-reply-error')"), null);
  assert.equal(await ev("document.querySelector('#dialogue-draft').value"), '等你回来。');
  const stopped = await layoutAt(720, 540);
  assert.ok(stopped.messages.height >= 160, `停止态消息区只有 ${stopped.messages.height}px`);
  const resume = "document.querySelector('.dialogue-wait-notice button')";
  await ev(`${resume}.click(); ${resume}.click()`);
  await until(() => resumeResponse && ev(`${resume}.getAttribute('aria-busy') === 'true'`));
  assert.equal(requests.filter(p => p.endsWith('/activity/resume')).length, 1);
  json(resumeResponse, { error: { message: 'Service unavailable' } }, 503);
  resumeResponse = null;
  await until(() => ev("document.querySelector('.dialogue-toast')?.innerText.includes('本地服务出错了，请稍后重试')"));
  const previousReads = requests.filter(p => p === '/v1/roles').length;
  await ev(`${resume}.click()`);
  await until(() => resumeResponse);
  closingState = undefined;
  json(resumeResponse, { activity: { state: 'active' } });
  await until(() => requests.filter(p => p === '/v1/roles').length > previousReads);
  await until(() => ev("!document.querySelector('.dialogue-wait-notice')"));
  assert.equal(await ev("document.querySelector('#dialogue-draft').value"), '等你回来。');
  return stopped.messages.height;
}
async function layoutAt(width, height) {
  await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  return ev(`(async () => {
    await document.fonts.ready;
    const names = ['stage', 'pane', 'page', 'pane-toolbar', 'messages', 'zone'];
    return Object.fromEntries(names.map(name => [name, document.querySelector('.dialogue-' + name).getBoundingClientRect().toJSON()]));
  })()`);
}
async function locateHistoryMessage() {
  await ev("document.querySelector('.dialogue-history-button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-history[data-open] .dialogue-history-list')"));
  await ev(`(() => {
    const input = document.querySelector('#dialogue-history-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '一条历史消息');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("!!document.querySelector('.dialogue-history-hit mark')"));
  await ev("document.querySelector('.dialogue-history-hit').click()");
  await until(() => ev("!document.querySelector('.dialogue-history')"));
  return until(() => ev(`(() => {
    const row = document.querySelector('.dialogue-message[data-message-id="m1"][data-located]');
    const ink = row?.querySelector('.dialogue-location-ink');
    if (!ink || document.activeElement !== row) return false;
    const host = row.closest('.dialogue-messages').getBoundingClientRect(), box = ink.getBoundingClientRect();
    return { sequence: Number(row.dataset.located), animation: getComputedStyle(ink).animationName,
      visible: box.bottom > host.top && box.top < host.bottom };
  })()`));
}
async function verifyHistorySearchFocus() {
  const search = "document.querySelector('#dialogue-history-search')";
  await until(() => ev(`document.activeElement === ${search} && ${search}?.matches(':focus-visible')`));
  for (const forcedColors of [false, true]) {
    if (forcedColors) await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    const ring = await ev(`(() => {
      const input = ${search};
      const field = getComputedStyle(input.parentElement);
      const probe = document.createElement('span');
      probe.style.cssText = 'color: Highlight; forced-color-adjust: none';
      document.body.append(probe);
      const highlight = getComputedStyle(probe).color;
      probe.remove();
      return { outer: field.outlineStyle, width: field.outlineWidth, radius: parseFloat(field.borderTopLeftRadius),
        inner: getComputedStyle(input).outlineStyle, systemColor: field.outlineColor === highlight };
    })()`);
    assert.equal(ring.outer, 'solid', '聚焦搜索时焦点环位于外层');
    assert.equal(ring.width, '2px');
    assert.ok(ring.radius > 0);
    assert.equal(ring.inner, 'none', '搜索输入内部没有第二条焦点环');
    if (forcedColors) assert.equal(ring.systemColor, true, '强制颜色模式下使用系统焦点色');

    await cmd('Input.insertText', { text: '一条历史消息' });
    await until(() => ev("!!document.querySelector('.dialogue-history-hit mark')"));
    await pressKey('Tab', 9);
    assert.equal(await ev(`(() => {
      const clear = document.querySelector('.dialogue-search-clear');
      return document.activeElement === clear && clear.matches(':focus-visible') && getComputedStyle(clear).outlineStyle === 'solid'
        && getComputedStyle(clear.parentElement).outlineStyle === 'none';
    })()`), true, '清除按钮具有独立的键盘焦点环');
    await pressKey('Enter', 13);
    await until(() => ev(`document.activeElement === ${search} && ${search}?.value === '' && !document.querySelector('.dialogue-search-clear')`));
  }
  await cmd('Emulation.setEmulatedMedia', { features: [] });
}
async function verifyHistoryStream() {
  await until(() => ev("document.querySelector('.dialogue-history-stream')?.textContent.includes('明天从这一页')"));
  await ev(`(() => {
    const input = document.querySelector('#dialogue-history-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '松林');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("document.querySelector('.dialogue-history-details mark')?.textContent==='松林'"));
  assert.ok(await ev("document.querySelector('.dialogue-history-hit').innerText.includes('松林笔记.txt') && !document.querySelector('.dialogue-history-hit').innerText.includes('还没来得及写下')"));
  await ev("document.querySelector('.dialogue-search-clear').click()");
  await until(() => ev("document.querySelectorAll('.dialogue-history-entry').length === 3"));
  assert.deepEqual(scenePages, [], '打开历史和跨页检索都不预读连续页');
  assert.equal(await ev("document.querySelectorAll('.dialogue-history-entry').length"), 3);
  await ev("document.querySelector('.dialogue-earlier button').click()");
  await until(() => ev("document.querySelectorAll('.dialogue-history-entry').length === 4"));
  assert.deepEqual(scenePages, [['2', '40']], '仅请求游标前的一页');
  assert.equal(await ev("!!document.querySelector('.dialogue-earlier')"), false, '到达最早一页后不再请求');
  for (const [width, height] of [[720, 540], [1280, 800]]) {
    await layoutAt(width, height);
    const streamInfo = await ev(`(() => {
      const history = document.querySelector('.dialogue-history');
      const stream = history.querySelector('.dialogue-history-stream');
      const sessions = [...history.querySelectorAll('.dialogue-history-session')];
      const entries = [...history.querySelectorAll('.dialogue-history-entry')];
      const bodyStarts = entries.map(entry => entry.querySelector('.dialogue-history-entry-body').getBoundingClientRect().left);
      const speakerStarts = entries.map(entry => entry.querySelector('.dialogue-history-who').getBoundingClientRect().left);
      const text = stream.textContent;
      return {
        inertPane: document.querySelector('.dialogue-pane').inert && document.querySelector('.dialogue-stage').inert,
        fits: Math.abs(history.offsetWidth - document.querySelector(innerWidth < 960 ? '.dialogue-layout' : '.dialogue-pane').offsetWidth) <= 1,
        dates: history.querySelectorAll('.dialogue-timeline .dialogue-tl-day.has').length,
        sessionCount: sessions.length,
        sessionHeads: sessions.map(s => s.querySelector('.dialogue-history-session-head')?.textContent.trim()),
        entryCount: entries.length,
        hasAllMessages: text.includes('上午先从书架') && text.includes('一条历史消息') && text.includes('明天从这一页'),
        visibleSceneLink: !!history.querySelector('.dialogue-history-entry .dialogue-scene-chip, [aria-label^="查看"][aria-label$="场景图"]'),
        sourceSceneLink: !!document.querySelector('.dialogue-message [aria-label="查看人物场景图"]'),
        noCardControls: !history.querySelector('.dialogue-card-controls'),
        aligned: bodyStarts.every(left => Math.abs(left - bodyStarts[0]) < 0.5)
          && speakerStarts.every(left => Math.abs(left - speakerStarts[0]) < 0.5)
          && stream.scrollWidth <= stream.clientWidth + 1,
        speech: [...history.querySelectorAll('.dialogue-story-speech')].map(node => node.textContent),
        legacyAction: [...history.querySelectorAll('.dialogue-history-cue')].some(node => node.textContent.includes('她叉腰笑道：')),
        legacySource: [...document.querySelectorAll('.dialogue-message[data-message-id="earlier"] .cue-text')].some(node => node.textContent === '她叉腰笑道：'),
        legacySpeaker: !!document.querySelector('[data-segment-id="legacy-inline"] .dialogue-speaker'),
        sourceSpeech: document.querySelector('[data-segment-id="history-1"] .dialogue-story-speech')?.textContent,
      };
    })()`);
    assert.ok(streamInfo.fits && streamInfo.inertPane, '历史覆盖阅读区，避免误触底层');
    assert.equal(streamInfo.dates, 0, '收起时不创建逐日节点');
    assert.equal(streamInfo.sessionCount, 3, `两天记录应拆分为 3 个时段 ${width}×${height}`);
    assert.match(streamInfo.sessionHeads[0], /· 1 条$/);
    assert.match(streamInfo.sessionHeads[1], /· 1 条$/);
    assert.match(streamInfo.sessionHeads[2], /· 2 条$/);
    assert.equal(streamInfo.entryCount, 4, `跨日 4 条消息应连续可读 ${width}×${height}`);
    assert.equal(streamInfo.hasAllMessages, true);
    assert.equal(streamInfo.visibleSceneLink, false);
    assert.equal(streamInfo.sourceSceneLink, true);
    assert.equal(streamInfo.noCardControls, true);
    assert.equal(streamInfo.aligned, true, `历史消息流排版对齐 ${width}×${height}`);
    assert.deepEqual(streamInfo.speech, ['上午先从书架找来那本旧书。', '“我们明天从这一页继续读吧。”', '记得「带书签」这三个字。']);
    assert.ok(streamInfo.legacyAction && streamInfo.legacySource && streamInfo.legacySpeaker, JSON.stringify(streamInfo));
    assert.equal(streamInfo.sourceSpeech, '记得「带书签」这三个字。');
  }
  await shot('history-stream.png');

  // 验证时间轴悬停轻提示与「回到最近一天」
  assert.equal(await ev("document.querySelector('.dialogue-timeline').hidden"), true);
  await ev("document.querySelector('.dialogue-date-toggle').focus()");
  await pressKey('Enter', 13);
  await until(() => ev("document.querySelector('.dialogue-timeline').offsetHeight > 0"));
  assert.equal(await ev("document.querySelectorAll('.dialogue-timeline .dialogue-tl-day.has').length"), 2, '展开时间轴后有两个可读日期');
  const olderBox = await ev(`(() => {
    const dot = document.querySelector('.dialogue-timeline .dialogue-tl-day.has');
    const r = dot.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: olderBox.x, y: olderBox.y });
  const tipText = await until(() => ev("document.querySelector('.dialogue-tl-tooltip')?.textContent || ''"));
  assert.ok(tipText.includes('1 条'), `悬停提示应包含条数: ${tipText}`);

  await ev("document.querySelector('.dialogue-timeline .dialogue-tl-day.has').click()");
  await until(() => ev("document.querySelector('.dialogue-history-stream')?.textContent.includes('前天留下的第一条笔记')"));
  assert.equal(await ev("document.querySelectorAll('.dialogue-history-entry').length"), 1, '按日期只看当天');
  assert.equal(await ev("!!document.querySelector('.dialogue-latest-day')"), true, '切到更早日期后应显示回到最近一天');
  await ev("document.querySelector('.dialogue-latest-day').click(); document.querySelector('.dialogue-date-toggle').click()");
  await until(() => ev("document.querySelector('.dialogue-history-stream')?.textContent.includes('明天从这一页')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-latest-day')"), false, '回到最近一天后应隐藏快捷按钮');

  // 搜索命中清单：故事对白高亮与 ↑/↓ 切换命中项
  await ev(`(() => {
    const input = document.querySelector('#dialogue-history-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '说：“我们');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("document.querySelector('.dialogue-history-hit .dialogue-story-speech mark')?.textContent === '“我们'"));
  assert.equal(await ev("!!document.querySelector('.dialogue-card-controls')"), false);

  await ev(`(() => {
    const input = document.querySelector('#dialogue-history-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '记得');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("document.querySelector('.dialogue-history-hit .dialogue-story-speech mark')?.textContent === '记得'"));
  assert.equal(await ev("document.querySelector('.dialogue-history-hit .dialogue-story-speech mark')?.closest('.dialogue-story-speech')?.textContent"), '记得「带书签」这三个字。');

  await ev(`(() => {
    const input = document.querySelector('#dialogue-history-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '条');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("document.querySelector('.dialogue-hit-nav span')?.textContent === '2 / 2'"));
  assert.equal(await ev("document.querySelectorAll('.dialogue-history-hit[data-active-hit]').length"), 1);
  await ev("document.querySelector('.dialogue-hit[aria-label=\"上一处\"]').click()");
  await until(() => ev("document.querySelector('.dialogue-hit-nav span')?.textContent === '1 / 2' && document.querySelector('.dialogue-history-hit[data-active-hit]')?.textContent.includes('前天留下的第一条笔记')"));
  await ev("document.querySelector('.dialogue-search-clear').click()");
  await until(() => ev("document.querySelector('.dialogue-history-stream')?.textContent.includes('前天留下的第一条笔记')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-latest-day')"), false, '清空关键词恢复连续阅读');
  await until(() => ev("document.querySelector('.dialogue-history-stream')?.textContent.includes('明天从这一页')"));
}
async function verifyVoiceFeedback() {
  const speaker = segment => `document.querySelector('[data-segment-id="${segment}"] .dialogue-speaker')`;
  const first = speaker('s1');
  await until(() => ev(`${first}?.getAttribute('aria-disabled') === 'true' && ${first}.title === '尚未配置音色'`));
  assert.equal(requests.some(p => p.endsWith('/speech')), false, '无音色时进入对话不预取');
  assert.equal(await ev("document.querySelectorAll('.dialogue-interrupted').length"), 1);
  await ev(`${first}.focus(); ${first}.click()`, true);
  await until(() => speechResponse && ev(`${first}.dataset.voice === 'synthesizing'`));
  assert.ok(await ev(`${first} === document.activeElement && ${first}.getAttribute('aria-busy') === 'true'`));
  assert.equal(await ev(`${first}.querySelectorAll('.ui-voice-wave > span').length`), 4);
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await until(() => ev("document.querySelector('.dialogue-page')?.dataset.motion === 'reduced'"));
  assert.equal(await ev("document.documentElement.hasAttribute('data-motion')"), false);
  await until(() => ev(`getComputedStyle(${first}.querySelector('.ui-voice-wave > span')).animationName === 'none'`));
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  speechResponse.writeHead(200, { 'content-type': 'audio/wav', 'access-control-allow-origin': '*' });
  speechResponse.end(silentWav());
  await until(() => ev(`${first}.dataset.voice === 'playing' && ${first}.textContent.includes('停止')`));
  await ev(`${first}.click()`, true);
  await until(() => ev(`${first}.getAttribute('aria-label').startsWith('播放这句')`));
  assert.equal(requests.includes(prefetchedSpeechPath), false, '手动播放成功后，关闭自动播放仍不预取下一句');
  await ev("document.querySelector('[aria-label=演出设置]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-play-options [role=switch]')"));
  await ev("document.querySelector('.dialogue-play-options [aria-label=自动播放新台词]').click()");
  await ev("document.querySelector('[role=dialog] [aria-label=关闭弹窗]').click()");
  await until(() => prefetchedSpeechResponse);
  const second = speaker('s2');
  assert.equal(await ev(`${second}.dataset.voice ?? null`), null, '后台预取不显示合成状态');
  await ev(`${second}.click()`, true);
  await until(() => ev(`${second}.dataset.voice === 'synthesizing'`));
  const failure = '语音测试暂不可用。' + '当前语音服务未能合成所选句段，请稍后重试。'.repeat(5);
  json(prefetchedSpeechResponse, { error: { code: 'VOICE_NOT_CONFIGURED', message: failure } }, 400);
  await until(() => ev(`document.querySelector('.dialogue-toast')?.textContent.includes('语音测试暂不可用')`));
  assert.equal(await ev(`${second}.dataset.voice ?? null`), null);
  assert.equal(await ev(`${second}.getAttribute('aria-disabled')`), 'true');
  assert.equal(await ev(`${first}.title`), '尚未配置音色');
  const stageDir = path.join(testResultsDir, 'frontend-refinement-stage2');
  fs.mkdirSync(stageDir, {recursive:true});
  for (const [width,height] of [[1280,800],[720,540]]) {
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor:1, mobile:false });
    const dialogue = await ev(`(() => {
      const rows = [...document.querySelectorAll('.dialogue-message[data-message-id="r1"]')];
      const bubble = rows[0].querySelector('.dialogue-bubble');
      return {
        compact: bubble.clientWidth < rows[0].clientWidth * .8,
        emphasis: bubble.querySelector('.dialogue-inline-emphasis')?.textContent,
        times: rows.map(row => row.querySelectorAll('.dialogue-time').length),
        grouped: rows[1].hasAttribute('data-same-turn'),
      };
    })()`);
    assert.deepEqual(dialogue, { compact: true, emphasis: '可以', times: [0, 1], grouped: true });
    const info = await ev(`(() => {
      const toast = document.querySelector('.dialogue-toast'), pane = toast.closest('.dialogue-pane');
      const box = toast.getBoundingClientRect(), toolbar = pane.querySelector('.dialogue-pane-toolbar').getBoundingClientRect();
      return {gap:box.top-toolbar.bottom,width:box.width,available:pane.clientWidth-32,height:box.height,
        pointer:getComputedStyle(toast).pointerEvents,role:toast.getAttribute('role'),message:toast.textContent};
    })()`);
    assert.ok(Math.abs(info.gap - 8) < .1 && info.height > 0 && info.height <= 64 && info.width <= Math.min(320,info.available), JSON.stringify(info));
    assert.equal(info.pointer, 'auto', '长错误可在反馈位内滚动');
    assert.equal(info.role, 'status');
    assert.ok(info.message.includes(failure), info.message);
    console.log('对话反馈位', width, height, JSON.stringify(info));
    const png = await cmd('Page.captureScreenshot', {format:'png'});
    fs.writeFileSync(path.join(stageDir, 'toast-' + width + 'x' + height + '.png'), Buffer.from(png.data,'base64'));
  }
  assert.equal(requests.filter(p => p === prefetchedSpeechPath).length, 1, '手动点播应合并尚未完成的预取');
  for (const [code, title] of [['VOICE_DISABLED', '语音已停用'], ['VOICE_SERVICE_UNAVAILABLE', '服务暂不可用']]) {
    prefetchedSpeechResponse = null;
    await ev(second + '.click()', true);
    await until(() => prefetchedSpeechResponse);
    json(prefetchedSpeechResponse, { error: { code, message: title } }, 400);
    await until(() => ev(second + ".title === " + JSON.stringify(title)));
  }
}
async function verifyPhoneChannel() {
  const opener = '.dialogue-phone-trigger button';
  const panel = '.dialogue-phone';
  const editor = `${panel} textarea`;
  const write = text => ev(`(() => {
    const input = document.querySelector(${JSON.stringify(editor)});
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const open = () => ev(`document.querySelector('${opener}').click()`);
  const send = () => ev(`document.querySelector('${panel} button[type=submit]').click()`);
  assert.equal(await ev(`document.querySelector('${opener}').getAttribute('aria-label')`), '手机（1 条未读）', '首次进入不能吞掉未读');
  assert.equal(await ev("localStorage.getItem('nowadays-phone-read:a:w1')"), null);
  assert.equal(await ev("document.querySelector('.dialogue-chat').textContent.includes('已有的短信历史')"), false);
  await open();
  await until(() => ev("document.querySelector('.dialogue-phone-log')?.textContent.includes('已有的短信历史')"));
  await until(() => ev("localStorage.getItem('nowadays-phone-read:a:w1') === '5'"));
  await until(() => ev("!!document.querySelector('.dialogue-phone-older:not(:disabled)')"));
  await write('保留的手机草稿');
  await pressKey('Escape', 27);
  await until(() => ev(`!document.querySelector('${panel}')`));
  assert.equal(await ev(`document.activeElement === document.querySelector('${opener}')`), true, '关闭手机应恢复入口焦点');
  await open();
  await until(() => ev(`document.querySelector('${editor}')?.value === '保留的手机草稿'`));
  assert.deepEqual(phonePages, [null], '重开短信不会自动向前读一页');
  await ev("document.querySelector('.dialogue-phone-search input').focus()");
  await cmd('Input.insertText', { text: '车票' });
  await until(() => ev("document.querySelector('.dialogue-phone-log')?.textContent.includes('上周的车票。')"));
  await ev("document.querySelector('[aria-label=\"清除短信搜索\"]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-phone-older:not(:disabled)') && !document.querySelector('#phone-message-remote-phone')"));
  assert.deepEqual(phonePages, [null], '跨页检索不会拉取短信连续页');
  assert.equal(await ev("localStorage.getItem('nowadays-phone-read:a:w1')"), '5', '更早的检索结果不改写已读位置');
  await ev("document.querySelector('.dialogue-phone-older').click()");
  await until(() => ev("document.querySelector('.dialogue-phone-log').textContent.includes('更早的短信。')"));
  assert.deepEqual(phonePages, [null, '5']);
  const portrait = await ev(`(() => {
    const panel = document.querySelector('.dialogue-phone');
    const style = getComputedStyle(panel.parentElement);
    return { width: panel.offsetWidth, height: panel.offsetHeight, blur: style.backdropFilter,
      search: Boolean(panel.querySelector('.ui-input[type=search]')),
      symmetricSearch: (() => {
        const area = panel.getBoundingClientRect();
        const search = panel.querySelector('.dialogue-phone-search').getBoundingClientRect();
        return search.left > area.left && search.right < area.right && Math.abs((search.left - area.left) - (area.right - search.right)) < 2;
      })(), quote: Boolean(panel.querySelector('.btn[aria-label="引用此短信"]')) };
  })()`);
  assert.ok(portrait.width <= 400 && portrait.height > portrait.width, JSON.stringify(portrait));
  assert.match(portrait.blur, /blur\(9px\)/);
  assert.ok(portrait.search && portrait.quote && portrait.symmetricSearch);
  await until(() => ev(`Number(getComputedStyle(document.querySelector('${panel}')).opacity) >= .99`));
  await shot('phone.png');
  assert.ok(await ev("!!document.querySelector('.dialogue-phone-day[datetime]')"), '短信按本地日期分组');
  await ev("document.querySelector('.dialogue-phone-search input').focus()");
  await cmd('Input.insertText', { text: '无匹配内容' });
  await until(() => ev("document.querySelector('.dialogue-phone-note')?.textContent.includes('没有匹配')"));
  await pressKey('Tab', 9);
  assert.equal(await ev("document.activeElement?.getAttribute('aria-label')"), '清除短信搜索');
  await pressKey('Enter', 13);
  await until(() => ev("document.activeElement === document.querySelector('.dialogue-phone-search input') && !!document.querySelector('.dialogue-phone-message')"));
  assert.equal(await ev(`document.querySelector('${editor}').value`), '保留的手机草稿', '短信筛选不改变草稿');
  await cmd('Input.insertText', { text: '无匹配内容' });
  await until(() => ev("document.querySelector('.dialogue-phone-note')?.textContent.includes('没有匹配')"));
  assert.ok(await ev("document.querySelector('.dialogue-phone-scope').textContent.includes('已检索全部短信')"));
  await write('第一条手机消息');
  await ev("document.querySelector('.dialogue-phone textarea').focus()");
  await ev("document.querySelector('.dialogue-phone textarea').dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))");
  await pressKey('Enter',13);
  await ev("document.querySelector('.dialogue-phone textarea').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))");
  assert.equal(phonePosts.length,0);
  await write('第一条手机消息');
  await pressKey('Enter',13);
  await until(() => phonePosts.length === 1);
  await until(() => ev(`document.querySelector('${editor}')?.value === '' && document.querySelector('.dialogue-phone-log').textContent.includes('正在等待短信回复')`));
  assert.equal(await ev("document.querySelector('.dialogue-phone-search input').value"), '');
  await ev("document.querySelector('.dialogue-phone-find > button').click()");
  await until(() => ev("document.querySelector('.dialogue-phone-search input').value === '无匹配内容'"));
  await write('生成中仍可发送的第二条');
  await send();
  await until(() => phonePosts.length === 2);
  assert.equal(phonePosts[1].content, '生成中仍可发送的第二条');
  const first = phonePosts[0], second = phonePosts[1];
  phoneEvent({ type: 'execution_superseded', executionId: `phone-execution-${first.sequence}` });
  await pressKey('Escape', 27);
  await until(() => ev(`!document.querySelector('${panel}')`));
  const reply = phoneRecord('phone-new-reply', 'assistant', '只在手机中的回复。', second.sequence + 1);
  reply.attachments = [fileInfo('table')];
  phoneRows.push(reply);
  phoneEvent({ type: 'message_delta', executionId: `phone-execution-${second.sequence}`, channel: 'phone', delta: reply.content });
  phoneEvent({ type: 'message_completed', executionId: `phone-execution-${second.sequence}`, replyMessageId: reply.messageId, phoneMessage: reply });
  await until(() => ev(`document.querySelector('${opener}').getAttribute('aria-label').includes('1 条未读')`));
  assert.equal(await ev("document.querySelector('.dialogue-chat').textContent.includes('只在手机中的回复')"), false);
  const initialStream = directStream;
  initialStream.write('event: execution\ndata: invalid\n\nretry: 10000\n\n');
  initialStream.end();
  await until(() => ev("!!document.querySelector('[aria-label=重试实时连接]')"));
  await ev("document.querySelector('[aria-label=重试实时连接]').click()");
  await until(() => directStream !== initialStream && ev("document.querySelector('.dialogue-connection')?.dataset.state==='open'"));
  assert.equal(await ev("document.querySelector('#dialogue-draft').value"), '等你回来。', '重连保留现场草稿');
  await open();
  await until(() => ev("document.querySelector('.dialogue-phone-log')?.textContent.includes('只在手机中的回复')"));
  await until(() => ev(`document.querySelector('${opener}').getAttribute('aria-label') === '手机'`));
  await pressKey('Escape', 27);
  await until(() => ev(`!document.querySelector('${panel}')`));
  assert.equal(await ev(`document.querySelector('${opener}').getAttribute('aria-label')`), '手机');
  await open();
  await until(() => ev("!!document.querySelector('.dialogue-phone-log .dialogue-attachment-file-actions button')"));
  await ev("document.querySelector('.dialogue-phone-log .dialogue-attachment-file-actions button').click()");
  const page = n => until(() => ev(`document.querySelector('.dialogue-doc-content')?.textContent === '表格正文 ${n}'`));
  await page(1);
  await ev("document.querySelectorAll('.dialogue-doc-pager button')[1].focus()");
  await pressKey('Enter', 13);
  await page(2);
  await ev("document.querySelector('.dialogue-doc-pager button').click()");
  await page(1);
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-doc-content')"));
  const cursor = "localStorage.getItem('nowadays-phone-read:a:w1')";
  const deliver = (id, text, sequence) => {
    const phoneMessage = phoneRecord(id, 'assistant', text, sequence);
    phoneRows.push(phoneMessage);
    phoneEvent({ type: 'message_completed', replyMessageId: id, phoneMessage });
  };
  await ev("Object.defineProperty(document, 'hidden', { value:true, configurable:true }); document.dispatchEvent(new Event('visibilitychange'))");
  deliver('hidden', '隐藏时收到。'.repeat(130), 9);
  await until(() => ev("!!document.querySelector('#phone-message-hidden')"));
  assert.equal(await ev(cursor), '8', '窗口隐藏时不标记已读');
  await ev("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => ev(cursor + " === '9'"));
  await ev("document.querySelector('.dialogue-phone-log').scrollTop=0");
  await until(() => ev("document.querySelector('.dialogue-phone-log').scrollTop === 0"));
  await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
  deliver('history', '翻阅历史时收到。', 10);
  await until(() => ev("!!document.querySelector('#phone-message-history')"));
  assert.equal(await ev(cursor), '9', '翻阅历史不吞新未读');
  await ev("document.querySelector('.dialogue-phone-log').scrollTop=1e6");
  await until(() => ev(cursor + " === '10'"));
  const upload = names => ev(`(() => {
    const transfer = new DataTransfer();
    for (const name of ${JSON.stringify(names)}) transfer.items.add(new File(['x'], name + '.csv'));
    const input = document.querySelector('.dialogue-phone input[type=file]');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await ev("document.querySelector('#phone-message-phone-new-reply [aria-label=引用此短信]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-phone-quote')"));
  await ev("[...document.querySelectorAll('#phone-message-phone-new-reply .dialogue-attachment-file-actions button')].find(b=>b.textContent==='引用').click()");
  await until(() => ev("document.querySelector('.dialogue-phone-quote')?.textContent.includes('table.csv')"));
  await ev("(()=>{const data=new DataTransfer();data.items.add(new File([new Uint8Array(33554433)],'too-big.png'));document.querySelector('.dialogue-phone-compose').dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true,cancelable:true}));})()");
  await until(() => ev("document.querySelector('.dialogue-phone-compose').textContent.includes('32 MiB')"));
  assert.equal(uploadRound, 0);
  await ev("(()=>{const data=new DataTransfer();data.items.add(new File(['shot'],'shot.png',{type:'image/png'}));document.querySelector('.dialogue-phone textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));})()");
  await until(() => ev("document.querySelector('.dialogue-phone-compose li img')?.naturalWidth===1"));
  await ev("document.querySelector('.dialogue-phone-compose li button').click()");
  await until(() => discarded.includes('/v1/roles/a/attachments/shot'));
  await ev("(()=>{const data=new DataTransfer();for(const name of ['second','first'])data.items.add(new File(['x'],name+'.csv'));document.querySelector('.dialogue-phone-compose').dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true,cancelable:true}));})()");
  await until(() => ev("document.querySelectorAll('.dialogue-phone-compose li').length === 2"));
  await write('引用并附文件');
  await send();
  await until(() => waitedPosts.length === 1 && ev("!!document.querySelector('.dialogue-phone .dialogue-wait-notice button')"));
  holdQueuePage = true;
  await ev("document.querySelector('.dialogue-phone .dialogue-wait-notice button').click()");
  await until(() => waitedPosts.length === 2 && releaseQueuePage);
  assert.deepEqual(waitedPosts[0].attachmentIds, ['second', 'first']);
  assert.equal(waitedPosts[0].references[0].messageId, 'phone-new-reply');
  assert.equal(waitedPosts[0].references[0].targetKind, 'attachment');
  assert.equal(waitedPosts[0].references[0].attachmentId, 'table');
  assert.ok(waitedPosts[0].submissionId);
  assert.deepEqual(waitedPosts[1], waitedPosts[0], '重试完整保留初次提交内容、渠道和编号');
  await until(() => ev("!!document.querySelector('.dialogue-phone input[type=file]')"));
  const recovery = "document.querySelector('.dialogue-phone .dialogue-wait-notice')";
  await write('停机时的草稿');
  const submit = "document.querySelector('.dialogue-phone button[type=submit]')";
  await until(() => ev(submit + "?.disabled"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-phone textarea')"));
  await open();
  await until(() => ev("document.querySelector('.dialogue-phone textarea')?.value === '停机时的草稿'"));
  releaseQueuePage();
  await until(() => ev(recovery + "?.innerText.includes('重试同步')"));
  assert.equal(await ev(submit + "?.disabled"), true, '同步失败时仍然不能提交到错误队列');
  await ev(recovery + ".querySelector('button').click()");
  await until(() => ev(submit + "?.disabled === false"));
  assert.equal(await ev("document.querySelector('.dialogue-phone textarea').value"), '停机时的草稿', '同步队首后保留新草稿');
  await send();
  await until(() => ev(recovery + "?.innerText.includes('未发送，草稿已保留')")).catch(async error => {
    console.error("短信暂停回执", await ev("document.querySelector('.dialogue-phone-compose')?.innerText"), requests.slice(-9));
    throw error;
  });
  assert.equal(await ev("document.querySelector('.dialogue-phone textarea').value"), '停机时的草稿');
  await write('补好模型后回复');
  await send();
  await until(() => acceptedPhone.length === 1 && ev(recovery + "?.innerText.includes('短信已收到')"));
  await write('另一份草稿');
  await ev(recovery + ".querySelector('button').click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='role-config' && !!document.querySelector('.config-return-link')"));
  modelReady = true;
  await ev("[...document.querySelectorAll('.config-return-link')].find(el=>el.innerText.includes('返回对话')).click()");
  await until(() => acceptedPhone.length === 2 && ev("!!document.querySelector('.dialogue-phone textarea')"));
  assert.equal(await ev("document.querySelector('.dialogue-phone textarea').value"), '另一份草稿');
  assert.deepEqual(acceptedPhone[1], acceptedPhone[0], '从配置返回只续接已受理的原提交');
  assert.equal(await ev("document.querySelectorAll('#phone-message-accepted').length"), 1);
  assert.equal(await ev("document.querySelector('#dialogue-draft').value"), '等你回来。');
  await upload(['staged']);
  await until(() => ev("document.querySelector('.dialogue-phone-compose li')?.textContent.includes('staged.csv')"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-phone')"));
  await open();
  await until(() => ev("document.querySelector('.dialogue-phone-compose li')?.textContent.includes('staged.csv')"));
  assert.deepEqual(discarded, ['/v1/roles/a/attachments/shot']);
  await upload(['late']);
  await until(() => !!lateUpload);
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-phone')"));
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, NOWADAYS_BACKEND_URL: `http://127.0.0.1:${server.address().port}`, NOWADAYS_APP_ROOT: path.join(temp, 'data'), NOWADAYS_SKIP_ROLE_PICKER: '1' }; delete env.ELECTRON_RUN_AS_NODE;
  proc = spawn(resolveElectronExecutable({ repoRoot: root }), ['--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, desktopDir], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.on('data', chunk => logs += chunk); proc.stderr.on('data', chunk => logs += chunk);
  const port = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(logs)?.[1]);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.url.startsWith('desk://bundle/')));
  ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => { const msg = JSON.parse(data); if (msg.id) { const job = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? job?.reject(msg.error) : job?.resolve(msg.result); } else if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text); };
  await cmd('Runtime.enable');
  // 并发窗口可能互相遮挡；按用户正查看此页模拟前台焦点，避免 :focus-visible 因窗口失焦而不成立。
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until(() => ev("!!document.querySelector('.ui-page-dock')"));
  assert.equal(await ev("!!document.querySelector('.ui-settings-launcher')"), false);
  await verifyOfflineRecovery();
  const sectionBounds = () => ev(`['.dialogue-stage', '.dialogue-pane'].map(selector => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return [x, y, width, height];
  })`);
  pendingWindowList = Promise.withResolvers();
  let beforeReady;
  try {
    await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('对话')).click()");
    await until(() => ev(`(() => {
      const loading = document.querySelector('.dialogue-pane[aria-busy=true] .dialogue-chat-loading');
      return loading && getComputedStyle(loading).opacity === '1' && !loading.getAnimations().length;
    })()`));
    assert.equal(await ev(`(() => {
      const stage = document.querySelector('.dialogue-stage');
      if (!stage?.inert || document.querySelector('.dialogue-messages-wrap, .conversation-entry')) return false;
      stage.dataset.beforeReady = 'true';
      return true;
    })()`), true, '窗口未就绪时只提供舞台背景和阅读区进度');
    beforeReady = await sectionBounds();
  } finally {
    pendingWindowList.resolve();
    pendingWindowList = undefined;
  }
  await until(() => ev(`(() => {
    const body = document.querySelector('.dialogue-messages-wrap');
    const fade = body?.getAnimations().find(a => a.effect.getKeyframes().some(frame => frame.opacity != null));
    if (!fade) return false;
    const keys = fade.effect.getKeyframes();
    return !document.querySelector('.conversation-entry') && !!document.querySelector('.dialogue-stage')
      && keys.every(key => !key.transform && !key.clipPath) && Number(keys[0].opacity) > 0
      && Number(keys[0].opacity) < 1 && Number(keys.at(-1).opacity) === 1;
  })()`));
  await pressKey('Tab', 9);
  assert.equal(await ev("document.querySelector('.dialogue-messages-wrap').getAnimations().length"), 0, '键盘操作直接结束正文淡入');
  assert.equal(await ev("document.querySelector('.dialogue-stage').dataset.beforeReady"), 'true', '会话就绪后复用原舞台');
  assert.deepEqual(await sectionBounds(), beforeReady, '等待期间和消息就绪后的双栏位置一致');
  await until(() => ev("document.querySelector('.dialogue-connection')?.dataset.state==='open'")); await delay(500);
  const layouts = new Map();
  for (const [width, height] of [[1440, 840], [720, 540], [1280, 800]]) {
    const boxes = await layoutAt(width, height);
    layouts.set(width, boxes);
    const { stage, pane, page, messages, zone } = boxes;
    assert.ok(await ev(`(async () => {
      const image = document.querySelector('.dialogue-background img.active');
      await image.decode();
      const stage = image.closest('.dialogue-stage').getBoundingClientRect();
      const box = image.getBoundingClientRect();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0, 32, 32);
      return box.width === stage.width && box.height === stage.height && getComputedStyle(image).objectFit === 'cover'
        && ctx.getImageData(0, 0, 32, 32).data.every((channel, i) => i % 4 !== 3 || channel === 255);
    })()`), '背景应铺满左侧舞台，素材边缘也应有画面');
    const toolbar = boxes['pane-toolbar'];
    const tolerance = 0.5;
    assert.ok(Math.abs(stage.top - pane.top) < tolerance && stage.top - page.top < 12 && stage.right <= pane.left + tolerance, JSON.stringify(boxes));
    assert.ok(toolbar.right <= pane.right + tolerance && toolbar.top >= pane.top - tolerance &&
      toolbar.bottom <= messages.top + tolerance && messages.bottom <= zone.top + tolerance && zone.bottom <= pane.bottom + tolerance, JSON.stringify(boxes));
    const shellHeights = await ev("[...document.querySelectorAll('.studio-header,.studio-footer,.ui-page-dock')].map(el => el.getBoundingClientRect().height)");
    assert.deepEqual(shellHeights, width === 720 ? [44, 54, 48] : [44, 60, 50]);
    if (width === 720) {
      assert.ok(stage.width < page.width * 0.35 && messages.height > 160, '窄窗舞台应为消息留出阅读空间');
    }
    await shot(width === 1280 ? 'desktop.png' : `desktop-${width}.png`);
  }
  assert.equal(await ev("!!document.querySelector('.dialogue-topbar')"), false);
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await verifySettingsExit('演出设置', '.dialogue-settings-options');
  await verifySettingsExit('场景记录', '.dialogue-scene-state-banner');

  // 2A：对话情景弹窗默认展示简洁只读卡片，支持一键切换编辑并保存。
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await ev("document.querySelector('[aria-label=场景记录]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-scene-cards')"));
  const sceneCardText = await ev("document.querySelector('.dialogue-scene-cards').innerText");
  await until(() => ev("document.querySelector('.scene-assist-link')?.textContent.includes('由对话模型记录')"));
  await delay(210);
  await shot('assistant-link-720.png');
  await ev("document.querySelector('.scene-assist-link').click()");
  await until(() => ev("!!document.querySelector('.scene-assist-modal [role=switch][aria-checked=false]')"));
  await delay(250);
  await shot('assistant-off-720.png');
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.scene-assist-modal') && document.activeElement===document.querySelector('.scene-assist-link')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-scene-state-form')"), false, '场景弹窗默认应为只读卡片视图');
  assert.ok(sceneCardText.includes('在场与空间') && sceneCardText.includes('温热咖啡') && sceneCardText.includes('本轮更新'), sceneCardText);
  assert.ok(sceneCardText.includes('体能与随身状态') && sceneCardText.includes('85/100'), sceneCardText);
  assert.ok(sceneCardText.includes('此刻心声') && sceneCardText.includes('上次记录'), sceneCardText);
  assert.equal(sceneCardText.includes('叙事基调'), false, 'prompt 类条目不应在对话情景卡片中展示');
  const sceneAction = label => `[...document.querySelectorAll('.dialogue-scene-state-actions button')].find(x => x.textContent.trim() === ${JSON.stringify(label)})`;
  const sceneLayout = await ev(`(async () => {
    const panel = document.querySelector('.dialogue-scene-state-modal');
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
    const body = panel.querySelector('.dialogue-scene-state');
    const actions = [...panel.querySelectorAll('.dialogue-scene-state-actions-group button')];
    const boxes = () => actions.map(button => button.getBoundingClientRect().toJSON());
    const starts = boxes();
    body.scrollTop = body.scrollHeight;
    const scrollTop = body.scrollTop;
    const ends = boxes();
    body.scrollTop = 0;
    return {
      text: panel.innerText,
      labels: actions.map(button => button.textContent.trim()),
      starts, ends, scrollTop, windowHeight: innerHeight,
    };
  })()`);
  assert.ok(!sceneLayout.text.includes('雨夜探案预设') && !sceneLayout.text.includes('窗口版本'), '场景弹窗应隐藏预设与窗口版本摘要');
  assert.deepEqual(sceneLayout.labels, ['选择要记录的内容', '清空场景', '编辑']);
  assert.ok(sceneLayout.scrollTop > 0, '窄窗内场景正文应可滚动');
  assert.deepEqual(sceneLayout.ends, sceneLayout.starts, '正文滚动时操作按钮应保持原位');
  assert.ok(sceneLayout.starts.every(box => box.top === sceneLayout.starts[0].top && box.top >= 0 && box.bottom <= sceneLayout.windowHeight), '三个按钮应同排显示在视口内');
  await ev(`${sceneAction('清空场景')}.click()`);
  assert.ok(await ev(`(() => {
    const box = document.querySelector('[aria-label="确认清空场景"]').getBoundingClientRect();
    return box.top >= 0 && box.bottom <= innerHeight;
  })()`), '清空确认应直接显示在视口内');
  await ev("document.querySelector('.dialogue-scene-reset-buttons button').click()");
  await ev(`${sceneAction('编辑')}.click()`);
  await until(() => ev("!!document.querySelector('.dialogue-scene-state-form')"));
  await ev(`${sceneAction('取消编辑')}.click()`);
  await until(() => ev(`document.activeElement === ${sceneAction('编辑')}`));
  await ev(`${sceneAction('编辑')}.click()`);
  await until(() => ev("!!document.querySelector('.dialogue-scene-state-form')"));
  assert.equal(await ev("document.activeElement.closest('.dialogue-scene-groups') !== null"), true, '编辑时焦点进入分组');
  assert.ok(await ev("!document.querySelector('.dialogue-scene-state-form').innerText.includes('未启用')"));
  await ev(`(() => {
    const label = [...document.querySelectorAll('.dialogue-scene-state-form label')].find(l => l.textContent.trim() === '主地点');
    const loc = document.getElementById(label.getAttribute('for'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(loc, '雨夜书房');
    loc.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => ev("![...document.querySelectorAll('.dialogue-scene-state-actions button')].find(x=>x.textContent.trim()==='保存改动').disabled"));
  await ev("[...document.querySelectorAll('.dialogue-scene-state-actions button')].find(x=>x.textContent.trim()==='保存改动').click()");
  await until(() => ev("!!document.querySelector('.dialogue-scene-cards') && document.querySelector('.dialogue-scene-cards').innerText.includes('雨夜书房')"));
  await ev("document.querySelector('[role=dialog] [aria-label=关闭弹窗]').click()");
  await until(() => ev("!document.querySelector('.ui-modal-panel[aria-modal=true]')"));
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  // 4B：演出设置仅展示精简角色预设摘要、去配置跳链与纯滑块故事开关（无冗余「已开启/已关闭」）。
  await ev("document.querySelector('[aria-label=演出设置]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-preset-summary') && document.querySelector('.dialogue-preset-summary').innerText.includes('雨夜探案预设')"));
  assert.ok(await ev("!!document.querySelector('.dialogue-settings-options select[aria-label=切换对话角色]')"), '书页对白从演出设置切换角色');
  const layoutSelect = "document.querySelector('.dialogue-settings-options select[aria-label=现场布局]')";
  const layoutPanel = "document.querySelector('.dialogue-settings-options').closest('[role=dialog]')";
  assert.deepEqual(await ev(`(() => {
    const select = ${layoutSelect};
    return { appearance: getComputedStyle(select).appearance, label: select.labels[0]?.textContent, value: select.value };
  })()`), { appearance: 'base-select', label: '现场布局', value: 'split' });
  await until(() => ev(`${layoutPanel}.getAnimations().length === 0`));
  const layoutSelectPoint = await ev(`(() => {
    const box = ${layoutSelect}.getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  })()`);
  await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...layoutSelectPoint });
  await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...layoutSelectPoint });
  await until(() => ev(`${layoutSelect}?.matches(':open')`));
  await pressKey('Escape', 27);
  await until(() => ev(`${layoutSelect} && !${layoutSelect}.matches(':open')`));
  assert.equal(await ev(`${layoutPanel}.parentElement.hasAttribute('data-closing')`), false, '第一次 Escape 仅收起原生下拉框');
  for (const [mode, preference] of [['avg', '1'], ['split', '0']]) {
    await ev(`(() => {
      const select = ${layoutSelect};
      select.value = '${mode}';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until(() => ev(`${layoutSelect}.selectedOptions[0]?.value === '${mode}'
      && document.querySelector('.dialogue-layout')?.dataset.layout === '${mode}'`));
    assert.equal(await ev("localStorage.getItem('nowadays-dialogue-avg')"), preference, '现场布局切换持久化');
  }
  assert.equal(await ev("!!document.querySelector('.dialogue-preset-picker')"), false, '演出设置不应保留导入文件与预设下拉选择器');
  const summaryText = await ev("document.querySelector('.dialogue-preset-summary').innerText");
  assert.ok(summaryText.includes('去配置预设') && !summaryText.includes('4 条守则') && !summaryText.includes('内置场景'), summaryText);
  const rowsSelector = "document.querySelector('.dialogue-preset-rows')";
  const storySwitch = `${rowsSelector}.querySelector('[role=switch][aria-label="故事模式"]')`;
  assert.equal(await ev(`${storySwitch}.getAttribute('aria-checked')`), 'true');
  assert.equal(await ev(`(() => {
    const t = ${rowsSelector}.innerText;
    return !t.includes('已开启') && !t.includes('已关闭');
  })()`), true, '演出设置开关旁不应重复显示已开启/已关闭文字');
  await ev(`${storySwitch}.click()`);
  await until(() => ev(`${storySwitch}.getAttribute('aria-checked') === 'false'`));
  await until(() => ev(`!${rowsSelector}.innerText.includes('输入为空时可推进故事')`));
  await ev(`${storySwitch}.click()`);
  await until(() => ev(`${storySwitch}.getAttribute('aria-checked') === 'true'`));
  await until(() => ev(`${rowsSelector}.innerText.includes('输入为空时可推进故事')`));
  const dockLabel = "document.querySelector('.dialogue-play-options [role=switch][aria-label=隐藏底部导航栏]')";
  assert.equal(await ev(`${dockLabel}.getAttribute('aria-checked')`), 'false', '底栏开关默认未开启');
  await ev(`${dockLabel}.click()`);
  await until(() => ev("!document.querySelector('.ui-page-dock')"));
  assert.ok(await ev(`document.querySelector('.dialogue-pane').getBoundingClientRect().bottom >= ${layouts.get(1280).pane.bottom} + 60`), '隐藏导航后没有释放对话空间');
  await ev("document.querySelector('[role=dialog] [aria-label=关闭弹窗]').click()"); await delay(300);
  const compactHidden = await layoutAt(720, 540);
  assert.ok(compactHidden.messages.height >= layouts.get(720).messages.height + 54, '窄窗隐藏导航后没有扩展消息区');
  await shot('desktop-720-dock-hidden.png');
  await ev("document.querySelector('.studio-dock-handle').click()");
  await until(() => ev("document.activeElement?.matches('.ui-dock-item[aria-current=page]')"));
  await pressKey('Enter', 13);
  await until(() => ev("document.activeElement?.dataset.menuValue==='single'"));
  await pressKey('ArrowRight', 39);
  await until(() => ev("document.activeElement?.dataset.menuValue==='group'"));
  await pressKey('ArrowLeft', 37);
  await until(() => ev("document.activeElement?.dataset.menuValue==='single'"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.ui-page-dock [role=menu]') && document.activeElement?.matches('.ui-dock-item[aria-current=page]')"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.ui-page-dock') && !!document.querySelector('.studio-dock-handle')"));
  await layoutAt(1280, 800);
  await ev("document.querySelector('.ui-studio-brand').click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='home' && !!document.querySelector('.ui-page-dock')"));
  await cmd('Page.reload');
  // 重新加载会重建文档；补回前台焦点模拟，保证后续 :focus-visible 断言不受窗口遮挡影响。
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until(() => ev("!!document.querySelector('.ui-page-dock')"));
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('对话')).click()");
  await until(() => ev("document.querySelector('.dialogue-connection')?.dataset.state==='open' && !document.querySelector('.ui-page-dock')"));
  await ev("document.querySelector('[aria-label=演出设置]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-play-options [role=switch]')"));
  assert.equal(await ev(`${layoutSelect}.value`), 'split', '重载后应保留切回的书页对白布局');
  assert.equal(await ev(`${dockLabel}.getAttribute('aria-checked')`), 'true', '重启后未保留对话页导航偏好');
  await ev(`${dockLabel}.click()`);
  await until(() => ev("!!document.querySelector('.ui-page-dock')"));
  await ev("document.querySelector('[role=dialog] [aria-label=关闭弹窗]').click()"); await delay(300);
  const resting = await ev("['.dialogue-stage','.dialogue-pane'].map(s=>document.querySelector(s).offsetWidth)");
  await ev("document.querySelector('.dialogue-history-button').focus();document.querySelector('.dialogue-history-button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-history[data-open]')"));
  assert.deepEqual(await ev("['.dialogue-stage','.dialogue-pane'].map(s=>document.querySelector(s).offsetWidth)"), resting,
    '打开历史不应压缩立绘或拉宽会话');
  assert.ok(await ev("!document.querySelector('.dialogue-stage-identity, .dialogue-pane-toolbar select') && document.querySelector('.dialogue-kicker')?.textContent === '单聊'"),
    '单聊顶部只保留模式名称和工具，不展示角色下拉框');
  await verifyHistorySearchFocus();
  await verifyHistoryStream();
  await ev("document.querySelector('.dialogue-history-close').click()");
  await until(() => ev("!document.querySelector('.dialogue-history')"));
  assert.equal(await ev("document.activeElement===document.querySelector('.dialogue-history-button')"), true, '关闭历史后焦点未恢复');
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await ev("document.querySelector('.dialogue-history-button').click()");
  await until(() => ev("document.activeElement?.id === 'dialogue-history-search'"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-history') && document.activeElement===document.querySelector('.dialogue-history-button')"));
  const firstLocation = await locateHistoryMessage();
  assert.equal(firstLocation.animation, 'dialogue-locate');
  assert.equal(firstLocation.visible, true);
  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const repeatLocation = await locateHistoryMessage();
  assert.equal(repeatLocation.animation, 'none');
  assert.equal(repeatLocation.visible, true);
  assert.ok(repeatLocation.sequence > firstLocation.sequence, '再次定位同一条消息应重新反馈');
  await cmd('Emulation.setEmulatedMedia', { features: [] });
  const stoppedMessageHeight = await verifyResumeActivity();
  await verifyPhoneChannel();
  assert.equal(await ev("!!document.querySelector('.dialogue-role-switch,.dialogue-window-switch')"), false);
  await ev("document.querySelector('.ui-studio-brand[aria-label=返回桌面]').click()");
  await until(() => ev("!!document.querySelector('.home-switch-role:not(:disabled)')"));
  await ev("document.querySelector('.home-switch-role').click()");
  await until(() => ev("!!document.querySelector('.role-entry-card[aria-selected=true]')"));
  await ev("document.querySelector('.role-entry-card[aria-selected=true]').focus()");
  await pressKey('ArrowDown', 40);
  await until(() => ev("document.querySelector('.role-entry-card[aria-selected=true]')?.getAttribute('aria-label')?.includes('乙角色')"));
  await pressKey('Enter', 13);
  await until(() => ev("!!document.querySelector('.home-switch-role:not(:disabled)')"));
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(x=>x.textContent.includes('对话')).click()");
  await until(() => ev("document.querySelector('.dialogue-connection')?.dataset.state==='open'"));
  await until(() => discarded.includes('/v1/roles/a/attachments/staged'));
  json(lateUpload, { items: [fileInfo('late')] });
  await until(() => discarded.includes('/v1/roles/a/attachments/late'));
  assert.equal(discarded.length, 3, '收起手机保留附件，切角色仅回收未提交及晚到的附件');
  await ev("document.querySelector('.dialogue-history-button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-history-list')"));
  assert.equal(await ev("!!document.querySelector('.dialogue-history-filters select') || document.querySelector('.dialogue-history').textContent.includes('记录来源')"), false);
  await ev("[...document.querySelectorAll('.dialogue-history-filter button')].find(button => button.innerText==='图片').click()");
  await until(() => ev("document.querySelector('.dialogue-history-empty')?.textContent.includes('现场还没有图片')"));
  await ev("document.querySelector('.dialogue-history-empty button').click()");
  await until(() => ev("!!document.querySelector('.dialogue-history-list')"));
  assert.ok(!requests.some(p => p.includes('/roles/b/windows/w2/messages')), '打开历史不读取其它会话');
  await ev("document.querySelector('.dialogue-history-close').click()");
  await until(() => ev("!document.querySelector('.dialogue-history')"));
  await until(() => ev("document.querySelector('.dialogue-connection')?.dataset.state==='open'"));
  await ev("document.querySelector('[aria-label=演出设置]').click()");
  await until(() => ev("!!document.querySelector('.dialogue-settings-options')"));
  await ev("[...document.querySelectorAll('.dialogue-settings-options button')].find(button=>button.textContent.includes('查看旧记录')).click()");
  await until(() => ev("document.querySelector('.dialogue-archives')?.textContent.includes('一条历史消息')"));
  assert.ok(requests.some(path => path.includes('/roles/b/windows/w2/messages')), '旧记录可单独回看');
  assert.ok(!requests.some(path => path.includes('/roles/b/windows/w2/events')), '旧记录不接管会话');
  await ev(`(async () => {
    const host = document.querySelector('.dialogue-archive-stream');
    host.style.maxHeight = (host.scrollHeight - 12) + 'px';
    host.scrollTop = host.scrollHeight;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
  assert.deepEqual(archivePages, [null], '小幅溢出时向下贴底不触发旧记录翻页');
  await ev("document.querySelector('.dialogue-archive-stream').scrollTop = 0");
  await until(() => ev("document.querySelector('.dialogue-archive-stream')?.textContent.includes('上一页原文')"));
  assert.deepEqual(archivePages, [null, '2'], '向上翻页只读取一次');
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-archives')"));
  await pressKey('Escape', 27);
  await until(() => ev("!document.querySelector('.dialogue-settings-options')"));
  // 退出只读记录后，普通入口仍进入同一角色的主窗。
  await ev("document.querySelector('[aria-label=返回桌面]').click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='home'"));
  const reopened = requests.length;
  await ev("[...document.querySelectorAll('.ui-dock-item')].find(item=>item.textContent.includes('对话')).click()");
  await until(() => ev("document.querySelector('.dialogue-connection')?.dataset.state==='open'"));
  assert.ok(requests.slice(reopened).some(path => path.includes('/roles/b/windows/w1/messages')), '返回主会话');
  assert.ok(!requests.slice(reopened).some(path => path.includes('/roles/b/windows/w2/messages')), '普通入口不切往旧窗口');
  await verifyVoiceFeedback();
  await ev("document.querySelector('.dialogue-message [aria-label=生成过场图]').click()");
  const imageSetup = "[...document.querySelectorAll('.dialogue-message .photo-development button')].find(el => el.innerText === '去生图设置')";
  await until(() => ev("!!" + imageSetup));
  await ev(imageSetup + ".click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings' && (!!document.querySelector('.config-kind-tabs[data-active=image]') || (!!document.querySelector('.config-detail-back') && document.body.innerText.includes('删除生图服务')))"))
    .catch(async error => { console.error('生图服务入口', errors, requests.slice(-10), await ev("document.body.innerText.slice(0,420)")); throw error; });
  await until(() => ev("document.body.innerText.includes('离线绘图')"));
  await ev("[...document.querySelectorAll('.config-return-link')].find(el => el.innerText.includes('返回对话')).click()");
  await until(() => ev("!!document.querySelector('.dialogue-message[data-message-id=r1] .dialogue-location-ink')"));
  assert.equal(requests.some(url => url.endsWith('/r1/scene-images')), false, '配置返回后不自动绘图');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }); await delay(350);
  assert.equal(await ev("document.documentElement.scrollWidth<=innerWidth+1"), true);
  const inside = await ev("(()=>{const p=document.querySelector('.dialogue-pane').getBoundingClientRect();return [...document.querySelectorAll('.dialogue-pane-actions button')].every(b=>{const r=b.getBoundingClientRect();return r.left>=p.left&&r.right<=p.right})})()");
  assert.equal(inside, true, '窄屏工具超出对话框'); await shot('mobile.png');
  await ev("document.querySelector('.ui-page-dock .ui-menu-trigger').click()");
  await until(() => ev("[...document.querySelectorAll('.ui-menu-item')].some(x=>x.textContent.includes('设置'))"));
  await ev("[...document.querySelectorAll('.ui-menu-item')].find(x=>x.textContent.includes('设置')).click()");
  await until(() => ev("document.querySelector('.studio-shell')?.dataset.page==='settings'"));
  assert.deepEqual(errors, []); console.log(JSON.stringify({ stoppedMessageHeight, windowSizes: [...layouts.keys()], dockPreference: true, otherPagesKeepDock: true, historyFocus: true, historyLocation: true, voiceFeedback: true, phoneChannel: true, roleSwitch: true, archiveIsolation: true, mobile: true, settingsMenu: true, errors }, null, 2));
}
run().catch(error => { console.error(error, logs.slice(-1000)); process.exitCode = 1; }).finally(async () => {
  try { if (ws?.readyState === 1) { ws.send(JSON.stringify({ id: 99999, method: 'Browser.close' })); ws.close(); } } catch {}
  await delay(500); if (proc && proc.exitCode === null) proc.kill(); for (const stream of streams) stream.end(); server.close();
  try { if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('dialogue-layout-')) fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});
