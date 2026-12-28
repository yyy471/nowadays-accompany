'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { button, configControls, element, setValue } = require('../helpers/config-page-controls.cjs');
const { testResultsDir } = require('../helpers/paths.cjs');
const { check } = require('./settings-media-sheet.e2e.cjs');

// 复用临时桌面目录和回环 HTTP 服务。地址、手机和扫码结果都是内存数据，不启动局域网监听。
const address = '192.0.2.20';
const ipv6 = { name: '离线样例', address: '2001:db8:aa11:bb22:cc33:dd44:ee55:ff66' };
const nextIpv6 = { ...ipv6, address: '2001:db8::b' };
const port = 18444;
const hostName = '书房电脑 · aAbBcC';
const requestId = '04053c00-b823-4f3c-8193-5cffd8873072';
const deviceId = 'b55b776c-7832-473b-97c4-c28b3300bcb1';
const rejectedKey = 'fixture-invalid-replacement';
const host = {
  enabled: false, running: false, address: '', port: 18443,
  addresses: [{ address, name: '离线样例' }],
  roles: [{ roleId: 'b', name: '乙角色' }],
  live: { enabled: false, version: 1, limitSeconds: 300, dailySeconds: 900, remainingSeconds: 900, credential: 'missing', noteCount: 0 },
};
const writes = [];
const notes = [];
let noteReads = 0;
let grant;
const roomTitle = id => host.rooms.find(item => item.roomId === id).title;
const grantCount = () => host.device.roleIds.length + host.device.roomGrants.length;

function route(url, req, res) {
  if (url !== '/v1/mobile' && !url.startsWith('/v1/mobile/')) return false;
  const send = (data, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (req.method === 'GET' && url === '/v1/mobile') send(host);
  else if (req.method === 'GET' && url === '/v1/mobile/live-notes') {
    noteReads++;
    const page = Math.min(notes.length, Number(new URL(req.url, 'http://127.0.0.1').searchParams.get('page')));
    send({ notes: notes.slice(page - 1, page), page, pages: notes.length });
  }
  else if (req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      writes.push([url, body]);
      if (url === '/v1/mobile/config') {
        if (host.remote && (!body.enabled || body.address !== host.address || body.port !== host.port)) {
          host.remote = { enabled: false, running: false, addresses: [] };
        }
        Object.assign(host, body, { running: body.enabled, hostName });
      } else if (url === '/v1/mobile/remote' && host.remote && host.device?.deviceId === body.deviceId) {
        const { addresses, address: previousAddress = '' } = host.remote;
        const selected = addresses.find(item => item.address === body.address);
        if (body.enabled && (!host.running || !selected || body.previousAddress !== previousAddress || body.port !== host.port)) {
          return send({ error: { message: '请核对最新的直连地址。' } }, 409);
        }
        host.remote = { addresses, enabled: body.enabled, running: body.enabled, ...(body.enabled && selected) };
      } else if (url === '/v1/mobile/live') {
        const { version, enabled, limitSeconds, dailySeconds, apiKey, clearKey } = body;
        if (apiKey === rejectedKey) return send({ error: { message: '未能保存密钥 ' + apiKey } }, 409);
        if (version !== host.live.version || host.live.current || (clearKey && apiKey)) return send({}, 409);
        Object.assign(host.live, { version: version + 1, enabled, limitSeconds, dailySeconds, remainingSeconds: dailySeconds,
          credential: apiKey ? 'stored' : clearKey ? 'missing' : host.live.credential });
      } else if (url === '/v1/mobile/live-end' && body.callId === host.live.current?.callId) {
        host.live.current.status = 'unconfirmed';
      } else if (url === '/v1/mobile/live-review' && body.confirmed && body.callId === host.live.current?.callId) {
        delete host.live.current;
      } else if (url === '/v1/mobile/live-forget' && notes.some(note => note.callId === body.callId)) {
        notes.splice(notes.findIndex(note => note.callId === body.callId), 1);
        host.live.noteCount = notes.length;
      } else if (url === '/v1/mobile/update-role' || url === '/v1/mobile/update-room') {
        if (!host.device || body.deviceId !== host.device.deviceId || body.expectedScopeVersion !== host.device.scopeVersion) return send({}, 409);
        if (body.roleId) {
          const role = host.device.roleGrants.find(item => item.roleId === body.roleId);
          role.canImage = body.allowImages;
          role.includeHistory = body.includeHistory;
        } else {
          const room = host.device.roomGrants.find(item => item.roomId === body.roomId);
          const { canSend, canNominate, canContinue, includeHistory } = body;
          Object.assign(room, { canSend, canNominate, canContinue, includeHistory });
        }
        host.device.scopeVersion++;
      } else if (url === '/v1/mobile/voice-grant' && host.device?.deviceId === body.deviceId) {
        const role = host.device.roleGrants.find(item => item.roleId === body.roleId && item.allowMessages);
        if (!role || host.device.awaitingFirstSession) return send({}, 409);
        role.canCall = body.allowCalls;
      } else if (url === '/v1/mobile/pair') {
        grant = body;
        host.ticketId = crypto.randomUUID();
        return send({ uri: 'nowadays://pair?v=1&ticket=offline-fixture-' + writes.length,
          expiresAt: Date.now() + 120_000, ticketId: host.ticketId });
      } else if (url === '/v1/mobile/decide' && host.pending?.requestId === body.requestId) {
        delete host.pending;
        delete host.ticketId;
        if (body.approved) host.device = {
          ...grant, deviceId, scopeVersion: 1, pairedAt: new Date().toISOString(), awaitingFirstSession: true, claimExpiresAt: Date.now() + 120_000,
          roleGrants: grant.roleIds.map(roleId => ({ roleId, includeHistory: grant.includeHistory,
            allowMessages: grant.allowMessages, canImage: !!grant.allowImages, canCall: !!grant.allowCalls })),
          roomGrants: (grant.rooms ?? []).map(item => ({ ...item, title: roomTitle(item.roomId), includeHistory: grant.includeHistory })),
        };
      } else if (url === '/v1/mobile/cancel') {
        grant = undefined;
        delete host.pending;
        delete host.ticketId;
      } else if (url === '/v1/mobile/rotate' && host.running && !host.live.current &&
          host.device?.deviceId === body.deviceId && !host.device.awaitingFirstSession) {
        const ticketId = host.rotationTicketId = crypto.randomUUID();
        const query = new URLSearchParams({ v: '1', pin: 'offline-pin', deviceId, ticketId, ticket: 'offline-rotation-fixture' });
        return send({ uri: 'nowadays://rotate?' + query, expiresAt: Date.now() + 120_000, ticketId });
      } else if (url === '/v1/mobile/rotate-cancel' && host.device?.deviceId === body.deviceId &&
          body.ticketId === host.rotationTicketId) {
        delete host.rotationTicketId;
      } else if (url === '/v1/mobile/remove-role' && host.device?.deviceId === body.deviceId
          && !host.device.awaitingFirstSession && grantCount() > 1 && host.device.roleIds.includes(body.roleId)) {
        host.device.roleIds = host.device.roleIds.filter(id => id !== body.roleId);
        host.device.roleGrants = host.device.roleGrants.filter(item => item.roleId !== body.roleId);
      } else if (url === '/v1/mobile/add-role' && host.device?.deviceId === body.deviceId
          && !host.device.awaitingFirstSession && host.device.roleIds.length < 20 && !host.device.roleIds.includes(body.roleId)) {
        host.device.roleIds.push(body.roleId);
        host.device.roleGrants.push({ roleId: body.roleId, includeHistory: body.includeHistory, allowMessages: true,
          canCall: !!body.allowCalls, title: '甲角色（书房）' });
      } else if (url === '/v1/mobile/add-room' && host.device?.deviceId === body.deviceId
          && !host.device.awaitingFirstSession && !host.device.roomGrants.some(item => item.roomId === body.roomId)) {
        const { roomId, canSend, canNominate, canContinue, includeHistory } = body;
        host.device.roomGrants.push({ roomId, title: roomTitle(roomId), canSend, canNominate, canContinue, includeHistory });
      } else if (url === '/v1/mobile/remove-room' && host.device?.deviceId === body.deviceId
          && !host.device.awaitingFirstSession && grantCount() > 1 && host.device.roomGrants.some(item => item.roomId === body.roomId)) {
        host.device.roomGrants = host.device.roomGrants.filter(item => item.roomId !== body.roomId);
      } else if (url === '/v1/mobile/revoke' && host.device?.deviceId === body.deviceId) {
        delete host.device;
        delete host.remote;
      } else return send({ error: { message: '未预期的移动设备操作' } }, 409);
      send(host);
    });
  } else send({}, 405);
  return true;
}

check(async ({ cmd, ev, until, nav, errors }) => {
  const { click, expandDisclosure } = configControls(ev, until);
  const group = '#config-local-mobile';
  const panel = element(group);
  const toggle = element(group + ' [role=switch][aria-label="允许手机通过局域网连接"]');
  const select = element(group + ' select');
  const history = element(group + ' [name=mobile-history]');
  const role = id => element(group + ' [name=mobile-role][value=' + id + ']');
  const search = element(group + ' [aria-label=筛选单聊角色]');
  const generate = button('生成配对二维码', group);
  const qr = element(group + ' svg[role=img][aria-label="Android 手机配对二维码"]');
  const rotate = button('生成换钥二维码', group);
  const rotationQr = element(group + ' svg[role=img][aria-label="手机签名密钥轮换二维码"]');
  const copyRotation = button('复制换钥链接', group);
  const revoke = button('撤销设备', group);
  const dialog = '[role=alertdialog]';
  const calls = element(group + ' [name=mobile-calls]');
  const live = `[...${panel}.querySelectorAll('.ui-disclosure-trigger')].find(el=>el.innerText.includes('GPT Live'))`;
  const enabled = element(group + ' [name=mobile-live-enabled]');
  const key = element(group + ' input[type=password]');
  const limit = element(group + ' [name=mobile-live-limit]');
  const daily = element(group + ' [name=mobile-live-daily]');
  const save = button('保存语音设置', group);
  const output = path.join(testResultsDir, 'mobile-devices');
  fs.mkdirSync(output, { recursive: true });
  const wait = (expression, label) => until(() => ev(expression), label);
  const screen = () => ev(`${panel}.innerText`);
  const expectWrite = (action, body) => assert.deepEqual(writes.splice(0), [['/v1/mobile/' + action, body]]);

  // 检查可点击位置，避免跳过吸顶导航或窄窗口中的遮挡。
  async function press(target, label) {
    const point = await until(() => ev(`(() => {
      const el = ${target};
      if (!el || el.disabled || el.closest('[inert]') || el.matches('[aria-disabled=true]')) return false;
      el.scrollIntoView({block: 'center', behavior: 'instant'});
      const box = el.getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      return el.contains(document.elementFromPoint(x, y)) && {x, y};
    })()`), label);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cmd('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
    }
  }

  async function layout(stage, target = panel) {
    const result = await ev(`(() => {
      const group = ${panel}, focus = ${target};
      focus.scrollIntoView({block: 'center', behavior: 'instant'});
      const box = group.getBoundingClientRect();
      const overflow = [group, group.closest('.config-leaf-body'), document.documentElement]
        .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => [node.tagName, node.clientWidth, node.scrollWidth]);
      const outside = [...group.querySelectorAll('button, input, select, [role=img]')].filter(node => {
        const rect = node.getBoundingClientRect();
        return rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1);
      }).map(node => node.tagName);
      return { overflow, outside, visible: box.width > 0 && box.left >= 0 && box.right <= innerWidth };
    })()`);
    assert.deepEqual(result, { overflow: [], outside: [], visible: true }, stage);
    const { data } = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(output, stage + '.png'), Buffer.from(data, 'base64'));
  }

  await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await click(element('.ui-page-dock .ui-menu-trigger'));
  await click(button('设置', '.ui-menu-panel:not([inert])'));
  await click(button('查找设置', '.config-leaf-head'));
  const findSettings = element('.config-find input[type=search]');
  await wait('!!' + findSettings, '设置标题提供查找');
  await ev(setValue(findSettings, '安卓'));
  await wait("document.querySelectorAll('.config-find-list button').length === 1 && document.querySelector('.config-find-list strong').textContent === '手机连接'", '安卓别名指向手机连接');
  await click(element('.config-find-list button'));
  await wait("!document.querySelector('.config-find') && document.querySelector('.config-book').dataset.section === 'mobile'", '从查找直达手机连接');
  await nav('手机连接');
  await wait(`!!${toggle} && ${select}.getBoundingClientRect().top >= ${panel}.closest('.config-leaf-body').getBoundingClientRect().top
    && ${toggle}.getBoundingClientRect().bottom <= ${panel}.closest('.config-leaf-body').getBoundingClientRect().bottom`, '连接控件首屏可见');
  assert.equal(await ev('document.documentElement.dataset.uiPreset'), 'daylight');
  assert.ok(await ev(`${toggle}.disabled && ${toggle}.getAttribute('aria-checked') === 'false'`));
  await press(live, '局域网关闭时独立配置 GPT Live');
  await wait(`!${enabled}.checked && !${key}.value && ${key}.autocomplete === 'off' && ${save}.disabled`, '语音默认关闭，密钥为空');
  await press(enabled, '准备在本机启用语音');
  await wait(`${save}.disabled && ${key}.matches('[aria-invalid=true]')`, '没有密钥时不能启用');
  await ev(setValue(key, 'invalid key'));
  assert.ok(await ev(`${save}.disabled && ${key}.matches('[aria-invalid=true]')`));
  const fixtureKey = 'fixture-live-value';
  await ev(setValue(key, fixtureKey));
  await ev(setValue(limit, '29'));
  await wait(`${save}.disabled && ${limit}.matches('[aria-invalid=true]')`, '单次最短 30 秒');
  await ev(setValue(limit, '60'));
  await ev(setValue(daily, '59'));
  await wait(`${save}.disabled && ${daily}.matches('[aria-invalid=true]')`, '滚动限额不得低于单次');
  await ev(setValue(daily, '600'));
  await wait(`!${save}.disabled`, '合法且已编辑才可提交');
  assert.deepEqual(writes, []);
  assert.ok(!await ev(`${panel}.innerHTML.includes('${fixtureKey}')`));
  await layout('daylight-live', key);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await layout('daylight-live-narrow', limit);
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await wait('innerWidth === 1280 && innerHeight === 800', '恢复宽窗');
  await layout('daylight-live-restored', save);
  await press(save, '查看启用确认');
  await wait(`${element(dialog)}?.innerText.includes('只有你另行允许')`, '启用语音需核对费用和范围');
  assert.match(await ev(`${element(dialog)}.innerText`), /音频直传 OpenAI.*已授权短信.*静音期间也计费/);
  await press(button('启用并保存', dialog), '只启用通话设置');
  await wait(`!${element(dialog)} && ${save}?.disabled && ${enabled}.checked && !${key}.value && ${panel}.innerText.includes('已保存，留空保留原密钥')`, '保存后不回显密钥');
  expectWrite('live', { version: 1, enabled: true, limitSeconds: 60, dailySeconds: 600, apiKey: fixtureKey });
  assert.ok(await ev(`${toggle}.getAttribute('aria-checked') === 'false'`));
  await press(live, '收起语音设置');
  await ev(setValue(select, address));
  await press(element(group + ' .config-mobile-port summary'), '高级选项查看端口');
  const portInput = element(group + ' .config-mobile-port input[inputmode=numeric]');
  await ev(setValue(portInput, '1023'));
  await wait(`${toggle}.disabled && ${portInput}.matches('[aria-invalid=true]')`, '非法端口不可启用');
  await press(element(group + ' .config-mobile-port summary'), '收起高级选项');
  assert.match(await screen(), /端口无效/);
  await press(element(group + ' .config-mobile-port summary'), '展开并修正端口');
  await ev(setValue(portInput, String(port)));
  await press(toggle, '开启模拟局域网');
  await wait(`!!${generate}`, '显示角色授权选项');
  expectWrite('config', { enabled: true, address, port });
  assert.ok((await screen()).includes(address + ':' + port));
  assert.match(await screen(), /可能产生费用。手机不能调用桌面工具/);
  assert.ok(await ev(`${generate}.disabled && !${history}.checked && !${role('b')}.checked`));

  await press(role('b'), '只有一位候选时也能手动授权');
  const images = element(group + ' [name=mobile-images]');
  assert.ok(await ev(`!${calls}.checked && !${calls}.disabled`));
  assert.ok(await ev(`!${images}.checked && !${images}.disabled`));
  await press(generate, '生成单角色配对码');
  await wait(`!!${qr}?.querySelector('path')`, '本地绘制带无障碍标记的二维码');
  expectWrite('pair', { roleIds: ['b'], includeHistory: false, allowMessages: true });
  const verifyScope = async (multiple = false) => {
    const text = await screen();
    if (multiple) {
      assert.match(text, /可收发短信/);
      assert.match(text, /甲角色/);
      assert.match(text, /乙角色/);
    } else {
      assert.match(text, /可收发短信 · 乙角色/);
      assert.doesNotMatch(text, /可收发短信 · 甲角色/);
    }
    if (text.includes('已绑定一部 Android 手机')) {
      assert.match(text, /仅授权后的新短信/);
      assert.match(text, /按电脑配置调用模型/);
    } else assert.match(text, /仅配对后的新短信，按电脑配置调用模型/);
    assert.doesNotMatch(text, /offline-fixture|nowadays:\/\/pair/);
    assert.ok(!text.includes(deviceId) && !text.includes(requestId));
  };
  await verifyScope();
  assert.ok((await screen()).includes(hostName));
  assert.match(await screen(), /请勿分享，\d+ 秒后失效/);
  assert.ok(await ev(`!!${button('复制一次性链接', group)}`));
  await layout('daylight-qr', qr);

  // 切换页面期间监听重建，重新核对前不能展示旧二维码。
  await nav('本机');
  delete host.ticketId;
  await nav('手机连接');
  await wait(`!${qr} && ${panel}.innerText.includes('原配对码已失效')`, '原配对码不能跨监听继续展示');
  await press(role('b'), '重新选择单聊角色');
  await press(generate, '重新生成单角色配对码');
  await wait(`!!${qr}`, '新二维码就绪');
  expectWrite('pair', { roleIds: ['b'], includeHistory: false, allowMessages: true });

  host.roles.unshift({ roleId: 'a', name: '甲角色' });
  await press(button('取消配对', group), '取消单角色配对');
  await wait(`!!${role('a')} && !${role('b')}.checked && ${generate}.disabled`, '重新配对默认空选');
  expectWrite('cancel', {});
  await press(role('a'), '选择首位角色');
  await press(calls, '仅向已选角色授权语音');
  await ev(setValue(search, '乙'));
  await wait(`!${role('a')} && !!${role('b')}`, '只列出筛选匹配的选项');
  await press(role('b'), '筛选后添加第二位角色');
  await wait(`!${calls}.checked`, '扩大范围需要重新选择通话授权');
  await ev(setValue(search, ''));
  await wait(`${role('a')}?.checked && ${role('b')}?.checked`, '筛选不丢失已选角色');
  await press(images, '只为本次所选角色开启图片');
  await press(calls, '为所选两位单聊授权语音');
  await press(generate, '生成多角色配对码');
  await wait(`!!${qr}`, '显示多角色二维码');
  expectWrite('pair', { roleIds: ['a', 'b'], includeHistory: false, allowMessages: true, allowImages: true, allowCalls: true });
  assert.match(await screen(), /允许上述单聊.*音频直传 OpenAI.*静音期间也计费/);
  assert.match(await screen(), /授权短信中的用户图片/);
  await verifyScope(true);

  await cmd('Emulation.setDeviceMetricsOverride', { width: 720, height: 540, deviceScaleFactor: 1, mobile: false });
  await click(element('.ui-theme-switcher [data-theme-choice=nightwave]'));
  await wait("innerWidth === 720 && document.documentElement.dataset.uiPreset === 'nightwave' && !document.querySelector('html[data-theme-scene],html[data-switching]')", '窄窗夜间主题');
  await layout('nightwave-qr', qr);
  assert.ok(await ev(`(() => {
    const box = ${qr}.getBoundingClientRect();
    return box.width > 0 && box.width === box.height && box.top >= 0 && box.bottom <= innerHeight;
  })()`), '窄窗显示完整方形二维码');

  // 由正常轮询读取扫码和首次连接，避免绕过页面内的状态切换。
  host.pending = { ...grant, requestId, code: '017632', expiresAt: Date.now() + 60_000 };
  const code = element(group + ' [aria-label="0 1 7 6 3 2"]');
  await wait(`${code}?.textContent === '017632'`, '显示带前导零的确认码');
  assert.match(await screen(), /允许上述单聊.*音频直传 OpenAI.*静音期间也计费/);
  await verifyScope(true);
  assert.ok((await screen()).includes(hostName));
  assert.doesNotMatch(await screen(), /复制一次性链接|取消配对/);
  assert.ok(await ev(`!${qr} && !!${button('拒绝', group)}`));
  await layout('nightwave-approval', code);
  await press(button('名称和确认码一致，批准配对', group), '批准扫码请求');
  await wait(`${panel}.innerText.includes('等待手机连接')`, '等待手机首次连接');
  expectWrite('decide', { requestId, approved: true });
  await verifyScope(true);
  assert.match(await screen(), /两分钟内未连接，配对会自动取消/);
  assert.doesNotMatch(await screen(), /已绑定|017632|批准配对|移除授权|更新手机签名密钥|外出直连/);
  delete host.device.awaitingFirstSession;
  delete host.device.claimExpiresAt;
  host.remote = { enabled: false, running: false, addresses: [] };
  await wait(`${panel}.innerText.includes('已绑定一部 Android 手机')`, '手机首次连接成功');
  await expandDisclosure('管理授权', group);
  await verifyScope(true);
  await layout('nightwave-bound');
  assert.match(await screen(), /支持图片/);

  // 公网入口仅切换回环服务中的内存状态，截图、剪贴板都只使用文档示例地址。
  const remotePanel = `[...${panel}.querySelectorAll('.ui-disclosure-trigger')].find(item => item.textContent.includes('外出直连 · IPv6'))`;
  const ipv6Select = element(group + ' [name=mobile-remote-address]');
  const startRemote = button('开启直连', group);
  const stopRemote = button('关闭直连', group);
  const replaceRemote = button('替换地址', group);
  assert.ok(await ev(`${remotePanel}.getAttribute('aria-expanded') === 'false' && !${stopRemote}`));
  await expandDisclosure('外出直连 · IPv6', group);
  assert.match(await screen(), /暂无可用的公网 IPv6 地址/);
  assert.ok(!await ev(`!!${startRemote}`));
  host.remote.addresses = [ipv6];
  await press(button('刷新 IPv6 地址', group), '刷新当前家庭网卡提供的候选');
  await wait(`${ipv6Select}?.value === '' && ${startRemote}?.disabled`, '只有一个 IPv6 也不自动选择');
  await ev(setValue(ipv6Select, ipv6.address));
  await press(startRemote, '查看将要开启的公网入口');
  await wait(`document.activeElement === ${button('取消', dialog)}`, '公网入口确认默认聚焦取消');
  const prompt = await ev(`${element(dialog)}.innerText`);
  assert.ok(prompt.includes('[' + ipv6.address + ']:' + port));
  assert.match(prompt, /公网可见.*配对手机的签名.*不经过中继/);
  await press(button('取消', dialog), '取消开启');
  await wait(`!${element(dialog)} && ${ipv6Select}.value === '${ipv6.address}'`, '取消后保留原选择');
  assert.deepEqual(writes, []);
  await press(startRemote, '再次申请直连');
  host.remote.addresses = [ipv6, nextIpv6];
  await press(button('确认开启', dialog), '明确允许此地址监听');
  await wait(`!${element(dialog)} && !!${stopRemote} && ${replaceRemote}?.disabled`, '开启后不预选替换地址');
  expectWrite('remote', { deviceId, enabled: true, address: ipv6.address, previousAddress: '', port });
  assert.match(await screen(), /电脑已监听.*需用手机验证/);
  assert.ok((await screen()).includes('[' + ipv6.address + ']:' + port));
  await layout('nightwave-remote', button('复制 IPv6 地址', group));
  await ev(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    checks: [], async writeText(text) { this.checks.push(text === '${ipv6.address}'); },
  } }); void 0`);
  try {
    await press(button('复制 IPv6 地址', group), '仅复制数字 IPv6');
    await wait(`${panel}.innerText.includes('已复制地址，端口 ${port} 请单独填写')`, '复制时说明端口单独输入');
    assert.deepEqual(await ev('navigator.clipboard.checks'), [true]);
  } finally {
    await ev('delete navigator.clipboard');
  }
  await ev(setValue(ipv6Select, nextIpv6.address));
  await press(replaceRemote, '核对新旧地址');
  await wait(`${element(dialog)}?.innerText.includes('替换外出直连地址')`, '替换也需要明确确认');
  const replacement = await ev(`${element(dialog)}.innerText`);
  for (const entry of [ipv6, nextIpv6]) assert.ok(replacement.includes('[' + entry.address + ']:' + port));
  assert.deepEqual(writes, []);
  await press(button('确认替换', dialog), '确认替换 IPv6');
  await wait(`!${element(dialog)} && ${panel}.innerText.includes('[${nextIpv6.address}]:${port}') && ${replaceRemote}?.disabled`, '只显示新入口');
  expectWrite('remote', { deviceId, enabled: true, address: nextIpv6.address, previousAddress: ipv6.address, port });
  assert.doesNotMatch(await screen(), /已复制地址/);
  assert.equal(await ev(`${panel}.querySelectorAll('.config-mobile-remote-address').length`), 1, '只有当前地址可供复制');
  await press(remotePanel, '折叠直连设置');
  host.running = false;
  await wait(`${panel}.innerText.includes('局域网已暂停，IPv6 仍在监听') && !!${stopRemote}`, '局域网暂停时仍能管理 IPv6');
  await press(stopRemote, '折叠状态直接关闭 IPv6');
  await wait(`!${element(dialog)} && !${stopRemote} && ${remotePanel}.textContent.includes('已关闭')`, '关闭无需再次确认');
  assert.equal(await ev(`${panel}.querySelectorAll('.config-mobile-remote').length`), 1, '多次刷新后直连设置仅有一份');
  expectWrite('remote', { deviceId, enabled: false });
  await press(button('重新启动', group), '恢复模拟的家庭连接');
  await wait(`${panel}.innerText.includes('局域网已开启') && !${stopRemote}`, '恢复家庭连接不会启用 IPv6');
  expectWrite('config', { enabled: true, address, port });

  // 真实点击与轮询覆盖换钥，二维码只在内存中检查，不写入截图。
  await expandDisclosure('更新手机签名密钥', group);
  assert.match(await screen(), /原手机扫码.*手机丢失或密钥泄露.*撤销设备/);
  assert.deepEqual(writes, []);
  async function issueRotation() {
    await press(rotate, '生成只限原手机使用的换钥码');
    await wait(`!!${rotationQr}?.querySelector('path') && !${qr} && !${rotate}`, '只展示换钥码');
    expectWrite('rotate', { deviceId });
  }
  // 隔离系统剪贴板，只记录是否复制了本次的换钥链接。
  await ev(`(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      checks: [], async writeText(text) {
        this.checks.push(text.startsWith('nowadays://rotate?') && new URL(text).searchParams.get('ticket') === 'offline-rotation-fixture');
      },
    } });
  })()`);
  try {
    await issueRotation();
    assert.deepEqual(await ev('navigator.clipboard.checks'), []);
    await press(copyRotation, '仅主动点击时复制换钥链接');
    await wait(`${panel}.innerText.includes('已复制。请仅粘贴到原手机，用后清除剪贴板。')`, '提示清除剪贴板');
    assert.deepEqual(await ev('navigator.clipboard.checks'), [true]);
  } finally {
    await ev('delete navigator.clipboard');
  }
  assert.match(await screen(), /仅可使用一次，请勿分享。\d+ 秒后失效/);
  assert.ok(await ev(`(() => {
    const image = ${rotationQr};
    image.scrollIntoView({block: 'center', behavior: 'instant'});
    const box = image.getBoundingClientRect();
    return box.width > 0 && box.width === box.height && box.top >= 0 && box.bottom <= innerHeight
      && !${panel}.innerHTML.includes('offline-rotation-fixture') && !${button('复制一次性链接', group)};
  })()`), '窄窗换钥码完整可见且不暴露明文');
  await press(revoke, '换钥期间仍可紧急撤销');
  await press(button('取消', dialog), '继续换钥');
  await wait(`!${element(dialog)} && !!${rotationQr}`, '取消撤销保留换钥码');
  const ticketId = host.rotationTicketId;
  await press(button('取消换钥', group), '作废当前换钥码');
  await wait(`!${rotationQr} && !${copyRotation} && !!${rotate}`, '取消后不再允许复制，可再次生成');
  expectWrite('rotate-cancel', { deviceId, ticketId });
  await issueRotation();
  assert.doesNotMatch(await screen(), /已复制。/);
  delete host.rotationTicketId;
  await wait(`!${rotationQr} && ${panel}.innerText.includes('换钥二维码已失效')`, '轮询发现换钥码失效');
  assert.doesNotMatch(await screen(), /最近更新|更新成功/);
  await issueRotation();
  delete host.rotationTicketId;
  host.device.rotatedAt = new Date().toISOString();
  await wait(`!${rotationQr} && ${panel}.innerText.includes('最近更新')`, '以主机记录的最近换钥时间为准');
  await verifyScope(true);

  host.roles.push({ roleId: 'c', name: '丙角色' });
  const remove = element(group + ' [aria-label=移除甲角色的授权]');
  await press(remove, '移除第一位角色的手机授权');
  await wait(`!!${element(dialog)}`, '移除授权需要确认');
  assert.match(await ev(`${element(dialog)}.innerText`), /其他会话的授权保留/);
  await press(button('移除授权', dialog), '确认移除单项授权');
  await wait(`!${element(dialog)} && !${remove} && !${panel}.innerText.includes('移除授权')`, '最后一项只能撤销整机');
  expectWrite('remove-role', { deviceId, roleId: 'a' });
  await verifyScope();

  const editImages = element(group + ' [name=mobile-edit-images]');
  await press(button('修改授权', group), '唯一授权可以直接修改');
  await wait('!!' + editImages, '显示已保存的图片授权');
  const nextImages = await ev('!' + editImages + '.checked');
  await press(editImages, '调整图片');
  await press(button('保存授权', group), '确认前检查单聊权限');
  await wait(element(dialog) + "?.innerText.includes('通话权限不变')", '确认不改变通话');
  await press(button('取消', dialog), '取消修改不提交');
  await wait('!' + element(dialog), '返回未提交的表单');
  assert.deepEqual(writes, []);
  await press(button('保存授权', group), '再次提交图片授权');
  await press(button('确认修改', dialog), '确认仅调整本次单聊图片权限');
  await wait('!' + element(dialog) + ' && !' + editImages, '保存后收起编辑');
  expectWrite('update-role', { deviceId, expectedScopeVersion: 1, roleId: 'b', includeHistory: false, allowImages: nextImages });

  const deny = element(group + ' [aria-label=取消乙角色的通话授权]');
  const permit = element(group + ' [aria-label=允许乙角色的语音通话]');
  await press(deny, '只剩一位时也可关闭该单聊语音');
  await press(button('取消通话授权', dialog), '确认仅关闭乙角色语音');
  await wait(`!${element(dialog)} && !!${permit}`, '关闭通话保留短信权限');
  expectWrite('voice-grant', { deviceId, roleId: 'b', allowCalls: false });
  await press(permit, '重新允许乙角色语音');
  await wait(`${element(dialog)}?.innerText.includes('已授权短信')`, '已有单聊增加通话也必须确认');
  assert.match(await ev(`${element(dialog)}.innerText`), /乙角色[\s\S]*OpenAI.*计费/);
  await press(button('取消', dialog), '取消授权');
  await wait(`!${element(dialog)} && !!${permit}`, '未写入语音权限');
  assert.deepEqual(writes, []);
  await press(permit, '再次申请乙角色通话');
  await press(button('允许通话', dialog), '确认允许当前单聊');
  await wait(`!${element(dialog)} && !!${deny}`, '授权已生效');
  expectWrite('voice-grant', { deviceId, roleId: 'b', allowCalls: true });

  await expandDisclosure('添加会话', group);
  const addRole = element(group + ' [name=mobile-add-role]');
  const addHistory = element(group + ' [name=mobile-add-history]');
  const addCalls = element(group + ' [name=mobile-add-calls]');
  const add = button('添加角色', group);
  await wait(`!!${addRole} && ${add}.disabled && !${addHistory}.checked`, '新授权默认不选角色及历史');
  await ev(setValue(addRole, 'c'));
  await press(addHistory, '仅对当前候选勾选短信历史');
  await press(addCalls, '仅对当前候选允许语音');
  await wait(`${addHistory}.checked`, '历史勾选生效');
  await ev(setValue(addRole, 'a'));
  await wait(`!${addHistory}.checked && !${addCalls}.checked`, '切换角色会重置历史范围与通话权限');
  await press(add, '打开新增授权确认');
  await wait(`!!${element(dialog)}`, '添加角色需桌面明确确认');
  assert.match(await ev(`${element(dialog)}.innerText`), /甲角色[\s\S]*仅同步本次授权后的新短信[\s\S]*可能产生费用/);
  await press(button('取消', dialog), '取消新增角色授权');
  await wait(`!${element(dialog)}`, '取消后返回编辑');
  assert.deepEqual(writes, []);
  await press(addHistory, '允许同步甲角色可见历史');
  await press(addCalls, '允许新增单聊的语音通话');
  await press(add, '重新核对新增授权');
  await wait(`${element(dialog)}?.innerText.includes('已有的可见短信')`, '确认内容写明已有短信');
  assert.match(await ev(`${element(dialog)}.innerText`), /允许语音通话.*OpenAI.*计费/);
  await press(button('确认添加', dialog), '确认收发与历史范围');
  await wait(`!${element(dialog)} && !!${remove}`, '添加成功后可分别撤销');
  expectWrite('add-role', { deviceId, roleId: 'a', includeHistory: true, allowCalls: true });
  await verifyScope(true);
  assert.match(await screen(), /手机显示为「甲角色（书房）」/);
  assert.match(await screen(), /包括已有的可见短信/);

  const callId = 'cc918bc2-43e6-427c-8822-3876d42cdc82';
  const archivedCallId = '44dfae21-a48f-4fae-b886-f0e1b9c2add6';
  host.live.current = { callId, status: 'connected', registered: Date.now(), usageSeconds: 7, limitSeconds: 60 };
  host.live.remainingSeconds = 540;
  notes.push({ callId: '3b9af690-e90d-402c-8ce9-a883c1d331e9', roleId: 'a', registered: Date.now(), segments: [] });
  notes.push({ callId: archivedCallId, roleId: 'a', registered: Date.now() - 300000,
    segments: [{ id: 'part1', speaker: 'user', text: '只保留这一段' },
      { id: 'part2', speaker: 'role', text: '记住了。' + 'sample'.repeat(100) }] });
  host.live.noteCount = notes.length;
  await wait(`!!${button('结束通话', group)}`, '轮询检测手机通话，折叠时也能结束');
  assert.ok(await ev(`!${rotate} && ${panel}.innerText.includes('请先结束通话')`));
  await press(live, '通话期间查看设置');
  await wait(`${enabled}.disabled && ${key}.disabled && ${limit}.disabled && ${daily}.disabled`, '通话中禁改密钥和时长');
  assert.equal(noteReads, 0);
  await press(button('结束通话', group), '向上游请求挂断');
  const review = button('核实并释放占位', group);
  await wait(`!!${review} && ${enabled}.disabled && ${save}.disabled`, '挂断未确认时继续保留占位');
  assert.ok(await ev(`!${rotate} && ${panel}.innerText.includes('请先核实通话已结束')`));
  expectWrite('live-end', { callId });
  assert.match(await screen(), /可能计费.*OpenAI.*仍按 60 秒.*从本次核实起保留 24 小时/);
  assert.match(await screen(), /收到通话结束确认后，整通用量计入额度 24 小时/);
  await layout('nightwave-live-review', review);
  await press(review, '查看释放风险');
  await wait(`document.activeElement === ${button('取消', dialog)}`, '默认取消');
  assert.match(await ev(`${element(dialog)}.innerText`), /已向 OpenAI 核实[\s\S]*不会挂断.*继续计费.*60 秒.*24 小时/);
  await press(button('取消', dialog), '未核实就保留占位');
  await wait(`!${element(dialog)} && !!${review}`, '取消后仍不能修改语音设置');
  assert.deepEqual(writes, []);
  await press(review, '再次核对');
  await press(button('已核实结束，释放占位', dialog), '确认已在供应商处核实');
  await wait(`!${element(dialog)} && !${review} && !${enabled}.disabled`, '释放后恢复配置');
  expectWrite('live-review', { callId, confirmed: true });
  assert.match(await screen(), /滚动 24 小时剩余 540 \/ 600 秒/);
  assert.equal(noteReads, 0);
  await press(button('查看保留片段（2 通）', group), '主动读取已保留片段');
  await wait(`${panel}.innerText.includes('片段已无法读取')`, '失效片段仍可处理');
  await press(button('下一页', group), '查看较早的片段');
  const forget = button('删除本次片段', group);
  await wait(`!!${forget} && ${panel}.innerText.includes('只保留这一段')`, '按说话人展示片段');
  assert.match(await screen(), /我\s*只保留这一段[\s\S]*甲角色\s*记住了/);
  await layout('nightwave-live-notes', forget);
  assert.equal(noteReads, 2);
  await press(forget, '删除单次通话保留的片段');
  await press(button('删除片段', dialog), '确认删除');
  await wait(`!${element(dialog)} && ${panel}.innerText.includes('片段已无法读取') && !${panel}.innerText.includes('只保留这一段')`, '删除末页后回到有内容的上一页');
  expectWrite('live-forget', { callId: archivedCallId });

  await ev(setValue(limit, '100'));
  host.live.version++;
  host.live.limitSeconds = 120;
  await press(toggle, '关闭模拟局域网');
  await wait(`${toggle}.getAttribute('aria-checked') === 'false'`, '关闭连接保留绑定');
  expectWrite('config', { enabled: false, address, port });
  await wait(`${limit}.value === '100' && ${save}.disabled && ${panel}.innerText.includes('本机设置已更新')`, '保留旧草稿但不能覆盖新版本');
  await press(button('放弃草稿并载入最新设置', group), '主动载入新版本');
  await wait(`${limit}.value === '120' && !${key}.value && !${limit}.disabled`, '已载入最新值，密钥仍不回填');
  await ev(setValue(limit, '180'));
  await press(save, '仅修改时长');
  await wait(`${save}.disabled && ${live}.textContent.includes('单次 180 秒')`, '未更换已存密钥');
  expectWrite('live', { version: 3, enabled: true, limitSeconds: 180, dailySeconds: 600 });
  await layout('nightwave-live', limit);
  const clearKey = element(group + ' [name=mobile-live-clear]');
  await ev(setValue(key, rejectedKey));
  await wait(`${clearKey}.disabled && !${save}.disabled`, '替换与清除互斥');
  await press(save, '模拟密钥保存失败');
  await wait(`${panel}.innerText.includes('未能确认语音设置已保存') && !${save}?.disabled`, '密钥提交失败时可重试');
  assert.ok(!await ev(`${panel}.innerHTML.includes('${rejectedKey}')`), '即使错误信息包含密钥也不显示原文');
  expectWrite('live', { version: 4, enabled: true, limitSeconds: 180, dailySeconds: 600, apiKey: rejectedKey });
  await ev(setValue(key, ''));
  await press(clearKey, '准备清除密钥');
  await wait(`!${enabled}.checked && ${key}.disabled`, '删除密钥同时关闭语音');
  await press(clearKey, '取消清除恢复之前的开关');
  await wait(`${enabled}.checked && !${key}.disabled && ${save}.disabled`, '取消清除不影响已保存的设置');
  await press(clearKey, '重新准备清除密钥');
  await press(save, '清除前需确认');
  await press(button('清除并保存', dialog), '清除独立密钥');
  await wait(`!${element(dialog)} && !${clearKey} && !${enabled}.checked`, '恢复未配置状态');
  expectWrite('live', { version: 4, enabled: false, limitSeconds: 180, dailySeconds: 600, clearKey: true });
  await press(live, '关闭语音配置');
  await verifyScope(true);
  await layout('nightwave-disabled');
  await press(revoke, '打开撤销确认');
  await wait(`document.activeElement === ${button('取消', dialog)}`, '默认聚焦取消');
  assert.match(await ev(`${element(dialog)}.innerText`), /离线手机上已保存的内容可能仍然可见/);
  await press(button('取消', dialog), '取消撤销');
  await wait(`!${element(dialog)} && document.activeElement === ${revoke}`, '取消后恢复焦点');
  assert.deepEqual(writes, []);
  await press(revoke, '再次撤销');
  await press(button('撤销设备', dialog), '确认撤销');
  await wait(`!${element(dialog)} && !${revoke}`, '失去绑定后隐藏授权');
  expectWrite('revoke', { deviceId });
  assert.doesNotMatch(await screen(), /乙角色|已绑定|收发短信/);

  // 纯群与同名混合授权复用同一设备。保持窄窗，覆盖局域网暂停时的管理。
  host.rooms = [
    { roomId: 'book', title: '甲角色', memberCount: 3 },
    { roomId: 'town', title: '小镇', memberCount: 5 },
    { roomId: 'lake', title: '湖边', memberCount: 4 },
  ];
  const room = (id, suffix = '') => element(group + ' [name=mobile-room' + suffix + '][value=' + id + ']');
  const readOnly = { roomId: 'book', canSend: false, canNominate: false, canContinue: false };
  await press(toggle, '再次启动连接');
  await press(button('群聊 · 0', group), '切换到未选的群聊');
  expectWrite('config', { enabled: true, address, port });
  await wait(`${generate}.disabled && !${room('book')}.checked`, '初始群聊空选');
  await press(room('book'), '只授权一个群聊');
  await wait(`!${room('book', '-send')}.checked && !${room('book', '-nominate')}.checked
    && !${room('book', '-continue')}.checked && !${history}.checked`, '每个群默认只读新消息');
  await press(generate, '生成纯群配对码');
  await wait(`!!${qr}`, '纯群配对码就绪');
  expectWrite('pair', { roleIds: [], rooms: [readOnly], includeHistory: false, allowMessages: false });
  assert.match(await screen(), /甲角色 · 只读/);
  assert.doesNotMatch(await screen(), /可收发短信|没有可用的单聊授权/);
  await press(button('取消配对', group), '取消纯群配对');
  await press(role('a'), '选择与群聊同名的角色');
  expectWrite('cancel', {});
  await press(button('群聊 · 0', group), '在单聊之外授权群聊');
  await press(room('book'), '勾选同名群聊');
  await press(room('book', '-send'), '允许在这个群发消息');
  await press(room('book', '-continue'), '允许继续接话');
  await press(button('单聊 · 1', group), '返回查看单聊选项');
  await wait(`${role('a')}?.checked`, '切换后保留同名单聊');
  await press(button('群聊 · 1', group), '返回查看群聊权限');
  await wait(`${room('book', '-send')}?.checked && !${room('book', '-nominate')}.checked
    && ${room('book', '-continue')}.checked`, '权限按群保留');
  await layout('nightwave-room-picker', room('book'));
  await press(generate, '生成混合授权配对码');
  await wait(`!!${qr}`, '混合授权配对码就绪');
  const book = { ...readOnly, canSend: true, canContinue: true };
  expectWrite('pair', { roleIds: ['a'], rooms: [book], includeHistory: false, allowMessages: true });
  host.pending = { ...grant, rooms: [{ ...book, title: '甲角色' }], requestId, code: '017632', expiresAt: Date.now() + 60_000 };
  await wait(`!!${code}`, '核对混合授权六位码');
  assert.match(await screen(), /可收发短信 · 甲角色[\s\S]*甲角色 · 可发消息、继续接话[\s\S]*不包含成员单聊[\s\S]*产生费用/);
  await press(button('名称和确认码一致，批准配对', group), '批准两类会话授权');
  await wait(`${panel}.innerText.includes('等待手机连接')`, '混合授权等待手机领取');
  expectWrite('decide', { requestId, approved: true });
  assert.doesNotMatch(await screen(), /移除授权|新增群聊/);
  delete host.device.awaitingFirstSession;
  delete host.device.claimExpiresAt;
  await wait(`!!${remove}`, '一位角色与一个群也能单独移除');
  await expandDisclosure('管理授权', group);
  await expandDisclosure('添加会话', group);
  await press(toggle, '暂停连接后继续管理授权');
  await wait(`${toggle}.getAttribute('aria-checked') === 'false'`, '连接已暂停');
  expectWrite('config', { enabled: false, address, port });
  await press(button('新增群聊', group), '添加其他群聊');
  const addRoom = element(group + ' [name=mobile-add-room]');
  const roomHistory = element(group + ' [name=mobile-add-room-history]');
  await wait(`!!${addRoom} && !${addRoom}.querySelector('[value=book]')`, '已授权群不在候选中');
  await ev(setValue(addRoom, 'lake'));
  await press(room('lake', '-send'), '给第一候选开放发送');
  await press(roomHistory, '给第一候选开放历史');
  await ev(setValue(addRoom, 'town'));
  await wait(`!${roomHistory}.checked && !${room('town', '-send')}?.checked`, '切换候选不沿用其他群权限');
  await press(room('town', '-nominate'), '独立授权点名');
  await press(roomHistory, '仅同步这个群的可见历史');
  await press(button('添加群聊', group), '核对新增群聊授权');
  await wait(`!!${element(dialog)}`, '群聊新增需桌面确认');
  assert.match(await ev(`${element(dialog)}.innerText`), /小镇[\s\S]*可点名。包括已有的可见群消息[\s\S]*产生费用/);
  await press(button('确认添加', dialog), '确认群聊权限');
  const removeTown = element(group + ' [aria-label="移除群聊「小镇」的授权"]');
  await wait(`!${element(dialog)} && !!${removeTown}`, '新群可以单独移除');
  expectWrite('add-room', { ...readOnly, roomId: 'town', deviceId, includeHistory: true, canNominate: true });
  await layout('nightwave-room-grants', removeTown);
  await press(remove, '移除唯一的同名单聊');
  await press(button('移除授权', dialog), '保留两个群聊');
  await wait(`!${element(dialog)} && !${remove} && !!${removeTown}`, '单聊撤权不影响群聊');
  expectWrite('remove-role', { deviceId, roleId: 'a' });
  await press(removeTown, '打开单群移除确认');
  await wait(`${element(dialog)}?.innerText.includes('小镇')`, '确认移除正确的群');
  await press(button('移除授权', dialog), '移除有可见历史的群聊');
  await wait(`!${element(dialog)} && !${removeTown} && !${panel}.innerText.includes('移除授权')`, '最后一个群只能撤销整机');
  expectWrite('remove-room', { deviceId, roomId: 'town' });
  assert.match(await screen(), /甲角色 · 可发消息、继续接话[\s\S]*仅授权后的新群消息/);
  await press(button('修改授权', group), '直接修改仅剩的群聊');
  await press(element(group + ' .config-grant-editor [name=mobile-edit-history]'), '包含已有群聊历史');
  await press(button('保存授权', group), '核对群聊权限');
  await wait(element(dialog) + "?.innerText.includes('群聊授权不包含成员单聊')", '说明群聊边界');
  await press(button('确认修改', dialog), '确认修改群聊');
  await wait('!' + element(dialog) + ' && !document.querySelector(".config-grant-editor")', '群聊更新已保存');
  expectWrite('update-room', { deviceId, expectedScopeVersion: 1, roomId: 'book', canSend: true,
    canNominate: false, canContinue: true, includeHistory: true });
  await press(revoke, '撤销最后一个群所在的设备');
  await press(button('撤销设备', dialog), '确认整机撤销');
  await wait(`!${element(dialog)} && !${revoke}`, '最后一个群随设备撤销');
  expectWrite('revoke', { deviceId });
  assert.deepEqual(errors, []);
  console.log('MOBILE_DEVICES_VERIFIED');
}, route);
