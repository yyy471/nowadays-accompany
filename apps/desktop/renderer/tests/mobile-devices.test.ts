import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
  appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { HostSettings, MobileAccess, MobileRolePicker, MobileRoomPicker, mobileConfirmation, mobileEndpointReady, copyMobileInvitation } =
  await vite.ssrLoadModule('/src/components/config/MobileDevicesGroup.tsx');
const { MobileLiveSettings, liveConfirmation } = await vite.ssrLoadModule('/src/components/config/MobileLiveSettings.tsx');

const now = 1_700_000_000_000;
const addresses = [{ name: '以太网', address: '192.168.1.20' }];
const status = {
  enabled: true, running: true, hostName: '家中电脑 · aAbBcC', address: addresses[0].address, port: 18443, addresses,
  roles: [{ name: '小满', roleId: 'a' }, { name: '小雪', roleId: 'b' }],
};
const grant = { roleIds: ['a'], includeHistory: false, allowMessages: true };
const invitation = { ...grant, hostName: status.hostName, uri: 'nowadays://pair/one-time-secret', expiresAt: now + 20_000 };
const pending = { roleIds: ['b'], includeHistory: true, allowMessages: true, requestId: 'request-id', expiresAt: now + 50_000, code: '017632' };
const device = { ...grant, deviceId: 'private-device-id', pairedAt: new Date(now).toISOString() };
const ipv6 = { name: '家庭网卡', address: '2001:db8::a' };
const nextIpv6 = { ...ipv6, address: '2001:db8::b' };
const remote = { enabled: false, running: false, addresses: [ipv6] };
const rotation = { deviceId: device.deviceId, code: {
  ticketId: 'rotation-id', expiresAt: now + 120_000,
  uri: 'nowadays://rotate?v=1&pin=test&deviceId=private-device-id&ticketId=rotation-id&ticket=rotation-secret',
} };
const rooms = [
  { roomId: 'book', title: '小满', memberCount: 3, memberNames: ['阿澄', '晓枫', '小雨'] },
  { roomId: 'town', title: '小镇', memberCount: 5 },
];
const readOnly = { roomId: 'book', canSend: false, canNominate: false, canContinue: false };
const book = { ...readOnly, title: '小满' };
const town = { ...readOnly, roomId: 'town', title: '小镇', canNominate: true, canContinue: true };
const roomDevice = { ...device, roleIds: [], roomGrants: [{ ...book, includeHistory: true }] };
const actions = { blocked: false, submit: () => assert.fail('展示页面不得提交写入') };
const live = {
  enabled: false, version: 1, limitSeconds: 300, dailySeconds: 900, remainingSeconds: 580, credential: 'missing', noteCount: 2,
};
const renderLive = (patch: object = {}) => renderToStaticMarkup(createElement(MobileLiveSettings, {
  ...actions, roles: status.roles, visible: true, live: { ...live, ...patch },
}));
const host = (patch: object) => renderToStaticMarkup(createElement(HostSettings, { ...actions, status: { ...status, ...patch } }));
const access = (patch: object = {}, options: object = {}) => renderToStaticMarkup(createElement(MobileAccess, {
  ...actions, now, status: { ...status, ...patch }, ...options,
}));

test('已启用时说明托盘、睡眠和退出影响，最近验证时间仅对已签收设备展示', () => {
  assert.match(host({}), /收进托盘后手机仍可连接.*唤醒.*完全退出/);
  assert.doesNotMatch(host({ running: false, enabled: false }), /收进托盘/);
  const current = { ...device, lastContactAt: now + 12_000 };
  const html = access({ device: current });
  assert.match(html, /手机最近一次通过验证/);
  assert.ok(html.includes(new Date(current.lastContactAt).toISOString()));
  assert.doesNotMatch(access({ device: { ...current, awaitingFirstSession: true } }), /最近一次通过验证/);
  assert.doesNotMatch(access({ device }), /最近一次通过验证/);
});

test('桌面移动入口默认关闭，需显式选择本机已有地址和有效端口', () => {
  const html = host({ running: false, enabled: false, address: '', port: undefined });
  assert.match(html, /请选择局域网地址/);
  assert.match(html, /value="18443"/);
  assert.match(html, /role="switch"[^>]*aria-checked="false"[^>]*disabled/);
  assert.match(host({ running: false, enabled: true, addresses: [] }), /没有可用地址/);
  assert.match(host({ running: false, enabled: true }), /重新启动/);
  assert.match(host({}), /192\.168\.1\.20:18443/);
  for (const port of ['1024', '18443', '65535']) assert.ok(mobileEndpointReady(addresses, status.address, port));
  for (const port of ['', '1023', '65536', '1e4', '1048.5', '2000 ']) assert.ok(!mobileEndpointReady(addresses, status.address, port));
  for (const address of ['', '0.0.0.0', '192.168.1.21']) assert.ok(!mobileEndpointReady(addresses, address, '18443'));
});

test('外出直连只属于已领取的手机，默认收起且唯一候选也不预选', () => {
  for (const patch of [{ device }, { remote }, { remote, device: { ...device, awaitingFirstSession: true } }]) {
    assert.doesNotMatch(access(patch), /外出直连|2001:db8/);
  }
  const page = access({ remote, device });
  assert.match(page, /aria-expanded="false"[^>]*><span>外出直连 · IPv6<small>已关闭/);
  assert.match(page, /<option value="" selected="">请选择家庭网卡上的地址/);
  assert.match(page, /2001:db8::a · 家庭网卡/);
  assert.match(page, /<button[^>]*disabled[^>]*>开启直连/);
  assert.match(page, /家庭路由器和系统防火墙.*18443.*无需关闭防火墙/);
  assert.match(page, /同一 Wi-Fi.*同步地址.*手机流量测试/);
  assert.match(page, /手机设置.*数字 IPv6 地址和端口/);
  assert.doesNotMatch(page, /关闭直连|复制 IPv6 地址|private-device-id/);
  const unavailable = access({ remote: { ...remote, addresses: [] }, device });
  assert.match(unavailable, /暂无可用的公网 IPv6 地址.*刷新 IPv6 地址/);
  assert.doesNotMatch(unavailable, /开启直连|mobile-remote-address/);
});

test('启用、替换与重试均核对设备、监听状态、原地址、候选和端口，关闭不依赖局域网', () => {
  const current = { ...status, remote, device };
  const enable = (patch: object = {}) => ({ action: 'remote', body: {
    deviceId: device.deviceId, enabled: true, address: ipv6.address, previousAddress: '', port: status.port, ...patch,
  } });
  const prompt = mobileConfirmation(current, enable());
  assert.match(prompt.description, /\[2001:db8::a\]:18443.*\n.*公网可见.*配对手机的签名.*不经过中继/);
  for (const patch of [{ remote: undefined }, { device: undefined }, { device: { ...device, awaitingFirstSession: true } },
    { running: false }, { enabled: false }, { port: 18444 }]) {
    assert.equal(mobileConfirmation({ ...current, ...patch }, enable()), null);
  }
  for (const patch of [{ deviceId: 'other' }, { address: '' }, { address: nextIpv6.address }, { previousAddress: ipv6.address }]) {
    assert.equal(mobileConfirmation(current, enable(patch)), null);
  }
  const active = { ...remote, ...ipv6, enabled: true, running: true, addresses: [ipv6, nextIpv6], lastContactAt: now };
  const change = enable({ previousAddress: ipv6.address, address: nextIpv6.address });
  const replace = mobileConfirmation({ ...current, remote: active }, change);
  assert.match(replace.description, /\[2001:db8::a\]:18443.*\n.*\[2001:db8::b\]:18443/);
  const retry = enable({ previousAddress: ipv6.address });
  assert.equal(mobileConfirmation({ ...current, remote: active }, retry), null);
  const stopped = { ...active, running: false, error: '监听暂停，请重新选择地址。' };
  assert.ok(mobileConfirmation({ ...current, remote: stopped }, retry));
  assert.match(access({ device, remote: stopped }), /电脑未监听.*监听暂停，请重新选择地址。.*mobile-remote-address/);
  const paused = { ...current, running: false, remote: active };
  assert.equal(mobileConfirmation(paused, change), null);
  assert.equal(mobileConfirmation(paused, { action: 'remote', body: { deviceId: device.deviceId, enabled: false } }), undefined);
  assert.match(host(paused), /局域网已暂停，IPv6 仍在监听.*修改端口会同时关闭外出直连/);
  const page = access(paused);
  assert.match(page, /电脑已监听.*手机验证.*<button(?![^>]*disabled)[^>]*>关闭直连/);
  assert.match(page, /手机最近一次通过此入口验证/);
  assert.ok(page.includes(new Date(now).toISOString()));
  assert.doesNotMatch(page, /name="mobile-remote-address"|外网已通|公网可用|外网已连/);
});

test('可授权一至二十位角色，首次配对没有预选历史或角色', () => {
  assert.equal(access({ running: false }), '');
  assert.match(access({ roles: [] }), /暂无可授权/);
  const html = access();
  assert.match(html, /小满/);
  assert.match(html, /小雪/);
  assert.match(html, /请选择 1 至 20 位角色/);
  assert.match(html, /已选 0 \/ 20 位/);
  assert.match(access({ roles: [status.roles[0]] }), /name="mobile-role"/);
  assert.match(html, /可能产生费用。手机不能调用桌面工具/);
  assert.match(html, /授权短信中的用户图片.*新图片会交给电脑配置的模型/);
  assert.match(access({ device: { ...device, allowMessages: false } }), /仅查看角色/);
  assert.match(access({ device }), /可收发短信/);
  assert.match(html, /仅允许同步配对后的新短信/);
  assert.doesNotMatch(html, /checked=""|multiple=/);
  assert.match(html, /<button[^>]*disabled[^>]*>生成配对二维码/);
});

test('筛选仅改变候选列表，已选满二十位仍可取消已有选择', () => {
  const roles = Array.from({ length: 21 }, (_, index) => ({ roleId: 'role-' + index, name: '角色' + index }));
  const selection = roles.slice(0, 20).map(role => role.roleId);
  const render = (query: string) => renderToStaticMarkup(createElement(MobileRolePicker, {
    roles, selection, query, blocked: false, onQuery: () => {}, onSelect: () => {},
  }));
  const filtered = render('角色20');
  assert.match(filtered, /已选 20 \/ 20 位/);
  assert.match(filtered, /已选角色 · 角色0、角色1/);
  assert.doesNotMatch(filtered, /value="role-0"/);
  assert.match(filtered, /<input(?=[^>]*value="role-20")(?=[^>]*disabled)[^>]*>/);
  assert.match(render(''), /<input(?=[^>]*value="role-0")(?=[^>]*checked)(?![^>]*disabled)[^>]*>/);
  assert.match(render('没有此人'), /没有匹配的角色/);
});

test('多位角色审批逐一核对全部授权，超限、重复或不再可用时只允许拒绝', () => {
  const roles = Array.from({ length: 21 }, (_, i) => ({ roleId: 'r' + i, name: '名单' + i }));
  const ids = roles.map(role => role.roleId);
  const pendingScope = (roleIds: string[]) => access({ roles, pending: { ...pending, roleIds } });
  const html = pendingScope(ids.slice(0, 20));
  assert.match(html, /批准配对/);
  assert.ok(html.includes(roles.slice(0, 20).map(role => role.name).join('、')));
  assert.doesNotMatch(html, /名单20/);
  for (const invalid of [ids, ['r1', 'r1'], ['r1', 'missing']]) {
    assert.match(pendingScope(invalid), /拒绝/);
    assert.doesNotMatch(pendingScope(invalid), /批准配对/);
  }
});

test('可只授权群聊，默认空选、只读且不带历史，独立的三种操作都需明确勾选', () => {
  const html = access({ rooms, roles: [] });
  assert.match(html, /小满 · 3 人/);
  assert.match(html, /手机群成员 · 阿澄、晓枫、小雨/);
  assert.match(html, /每个群默认只读。群聊授权不包含成员单聊。.*产生费用/);
  assert.doesNotMatch(html, /checked=""|mobile-role|mobile-room-send/);
  assert.match(html, /<button[^>]*disabled[^>]*>生成配对二维码/);
  const both = access({ rooms });
  assert.match(both, /单聊 · 0/);
  assert.match(both, /群聊 · 0/);
  const picked = renderToStaticMarkup(createElement(MobileRoomPicker, {
    rooms, selection: [readOnly, town], blocked: false, onSelect: () => {},
  }));
  assert.match(picked, /已选 2 \/ 20 个/);
  for (const key of ['send', 'nominate', 'continue']) {
    const input = (id: string) => picked.match(new RegExp('<input(?=[^>]*name="mobile-room-' + key
      + '")(?=[^>]*value="' + id + '")[^>]*>'))?.[0];
    assert.ok(input('book') && !input('book')?.includes('checked'));
    assert.equal(input('town')?.includes('checked'), key !== 'send');
  }
});

test('单聊和群聊各限二十项，同名群保留短编号，满额后只能取消已选项', () => {
  const list = Array.from({ length: 21 }, (_, i) => ({ ...rooms[0], roomId: 'g' + i }));
  const selection = list.map(({ roomId, title }) => ({ ...readOnly, roomId, title }));
  const roles = Array.from({ length: 20 }, (_, i) => ({ roleId: 'r' + i, name: '单聊' + i }));
  const html = renderToStaticMarkup(createElement(MobileRoomPicker, {
    rooms: list, selection: selection.slice(0, 20), blocked: false, onSelect: () => {},
  }));
  assert.match(html, /小满 · #g0/);
  assert.match(html, /小满 · #g1/);
  assert.match(html, /<input(?=[^>]*name="mobile-room")(?=[^>]*value="g20")(?=[^>]*disabled)[^>]*>/);
  assert.match(html, /<input(?=[^>]*name="mobile-room")(?=[^>]*value="g0")(?=[^>]*checked)(?![^>]*disabled)[^>]*>/);
  const approval = (count: number) => access({ rooms: list, roles, pending: {
    ...pending, roleIds: roles.map(item => item.roleId), rooms: selection.slice(0, count),
  } });
  assert.match(approval(20), /单聊19.*小满 · #g19.*批准配对/);
  assert.doesNotMatch(approval(21), /批准配对/);
});

test('配对和批准逐群列出权限、历史及费用，同名角色单独授权，纯群不隐含任何单聊', () => {
  const scope = { ...grant, rooms: [book, town] };
  for (const html of [
    access({ rooms }, { invitation: { ...invitation, ...scope } }),
    access({ rooms, pending: { ...pending, ...scope } }),
  ]) {
    assert.match(html, /可收发短信 · 小满/);
    assert.match(html, /小满 · 只读.*仅授权后的新群消息/);
    assert.match(html, /小镇 · 可点名、继续接话.*仅授权后的新群消息/);
    assert.match(html, /群聊授权不包含成员单聊。.*产生费用/);
  }
  const pure = { ...pending, roleIds: [], rooms: [book], allowMessages: false };
  const html = access({ rooms, pending: pure });
  assert.match(html, /小满 · 只读.*包括已有的可见群消息.*批准配对/);
  assert.doesNotMatch(html, /可收发短信|仅查看角色|没有可用的单聊授权|小雪|小镇/);
  for (const invalid of [null, [], [null], [book, book], [{ ...book, roomId: 'lost' }], [{ ...book, title: '改名' }],
    [{ ...book, canSend: undefined }], [{ ...book, canContinue: 1 }], [{ ...book, canNominate: 'false' }]]) {
    const page = access({ rooms, pending: { ...pure, rooms: invalid } });
    assert.match(page, /拒绝/);
    assert.doesNotMatch(page, /批准配对|017632/);
  }
});

test('暂停后仍可给已绑定手机添加群聊，仅可选未授权群，确认范围和计费随权限变化', () => {
  const current = { ...status, enabled: false, running: false, rooms, roles: [], device: roomDevice };
  const html = access(current);
  assert.match(html, /添加群聊/);
  assert.match(html, /<option value="town">小镇 · 5 人/);
  assert.doesNotMatch(html, /<option value="book"|checked=""|移除授权/);
  const add = (patch: object = {}) => ({ action: 'add-room', body: {
    ...readOnly, roomId: 'town', deviceId: device.deviceId, includeHistory: false, ...patch,
  } });
  const simple = mobileConfirmation(current, add());
  assert.match(simple.title, /群聊「小镇」/);
  assert.match(simple.description, /只读.*仅同步本次授权后的新群消息.*不包含成员单聊/);
  assert.doesNotMatch(simple.description, /产生费用/);
  const active = mobileConfirmation(current, add({ canSend: true, canContinue: true, includeHistory: true }));
  assert.match(active.description, /可发消息、继续接话。包括已有的可见群消息.*产生费用/);
  for (const change of [add({ roomId: 'book' }), add({ roomId: 'unknown' }), add({ deviceId: 'other' }), add({ canSend: 1 })]) {
    assert.equal(mobileConfirmation(current, change), null);
  }
  const full = Array.from({ length: 20 }, (_, i) => ({ ...book, roomId: 'g' + i, includeHistory: false }));
  assert.equal(mobileConfirmation({ ...current, device: { ...device, roomGrants: full } }, add()), null);
});

test('修改授权显示同名群短编号及撤回后果，过期版本和旧版只读单聊不能提交', () => {
  const shared = { deviceId: device.deviceId, expectedScopeVersion: 3, includeHistory: true };
  const context = { ...status, rooms: [...rooms, { ...rooms[0], roomId: 'other' }], device: {
    ...roomDevice, scopeVersion: 3, roomGrants: [{ ...book, includeHistory: true, canSend: true, canNominate: true }],
  } };
  const change = { action: 'update-room', body: { ...shared, ...readOnly } };
  const confirmation = mobileConfirmation(context, change);
  assert.match(confirmation.title, /小满 · #book/);
  assert.match(confirmation.description, /发消息、点名 → 只读.*历史消息范围不变.*草稿.*待确认/);
  assert.equal(mobileConfirmation(context, { ...change, body: { ...change.body, expectedScopeVersion: 2 } }), null);
  const edit = { action: 'update-role', body: { ...shared, roleId: 'a', allowImages: false } };
  const direct = { ...device, scopeVersion: 3, roleGrants: [{ roleId: 'a', canImage: true, includeHistory: true, allowMessages: true }] };
  assert.match(mobileConfirmation({ ...status, device: direct }, edit).description, /待确认的图片.*通话权限不变/);
  assert.equal(mobileConfirmation({ ...status, device: direct, rotationTicketId: 'busy' }, edit), null);
  direct.roleGrants[0].allowMessages = false;
  assert.equal(mobileConfirmation({ ...status, device: direct }, edit), null);
  assert.match(access({ device: direct }), /旧授权需撤销后重新配对/);
});

test('单聊和群聊合计只剩一项时禁止单独移除，待领取期间禁止增删任何授权', () => {
  const current = { ...status, rooms, device: { ...roomDevice, roleIds: ['a'] } };
  const removeRoom = { action: 'remove-room', body: { deviceId: device.deviceId, roomId: 'book' } };
  const removeRole = { action: 'remove-role', body: { deviceId: device.deviceId, roleId: 'a' } };
  assert.match(access(current), /移除小满的授权.*移除群聊「小满」的授权/);
  assert.match(mobileConfirmation(current, removeRoom).title, /移除群聊「小满」/);
  assert.match(mobileConfirmation(current, removeRole).title, /移除「小满」/);
  assert.equal(mobileConfirmation({ ...current, device: roomDevice }, removeRoom), null);
  assert.equal(mobileConfirmation({ ...current, device }, removeRole), null);
  const waiting = { ...current, device: { ...current.device, awaitingFirstSession: true } };
  for (const change of [removeRole, removeRoom, { action: 'add-room', body: { ...town, deviceId: device.deviceId, includeHistory: false } }]) {
    assert.equal(mobileConfirmation(waiting, change), null);
  }
  assert.doesNotMatch(access(waiting), /添加单聊|添加群聊|移除授权/);
  const two = { ...roomDevice, roomGrants: [...roomDevice.roomGrants, { ...town, includeHistory: false }] };
  assert.match(access({ rooms, device: two }), /小满 · 只读.*包括已有的可见群消息.*小镇 · 可点名、继续接话.*仅授权后的新群消息/);
});

test('仅正式绑定多位时提供单独移除操作，剩余最后一位可撤销整机', () => {
  const multiple = { ...device, roleIds: ['a', 'b'] };
  const html = access({ device: multiple });
  assert.match(html, /移除小满的授权/);
  assert.match(html, /移除小雪的授权/);
  for (const value of [device, { ...multiple, awaitingFirstSession: true }]) {
    const other = access({ device: value });
    assert.match(other, /撤销设备/);
    assert.doesNotMatch(other, /移除授权/);
  }
});

test('新增授权只列出未授权角色，收发、历史和模型费用均在确认前明确', () => {
  const html = access({ device, enabled: false, running: false });
  assert.match(html, /添加单聊角色/);
  assert.match(html, /<option value="b">小雪<\/option>/);
  assert.doesNotMatch(html, /<option value="a"|checked=""/);
  assert.match(html, /<button[^>]*disabled[^>]*>添加角色/);
  const change = (roleId: string, includeHistory: boolean) => ({
    action: 'add-role', body: { deviceId: device.deviceId, roleId, includeHistory },
  });
  const prompt = (includeHistory: boolean) => mobileConfirmation({ ...status, device }, change('b', includeHistory));
  assert.match(prompt(false).title, /小雪.*收发短信/);
  assert.match(prompt(false).description, /仅同步本次授权后的新短信.*可能产生费用/);
  assert.match(prompt(true).description, /已有的可见短信.*可能产生费用/);
  assert.equal(mobileConfirmation({ ...status, device }, change('a', true)), null);
  assert.equal(mobileConfirmation({ ...status, device }, change('missing', false)), null);
  for (const unavailable of [
    { ...device, awaitingFirstSession: true },
    { ...device, roleIds: Array.from({ length: 20 }, (_, i) => 'r' + i) },
  ]) {
    assert.equal(mobileConfirmation({ ...status, device: unavailable }, change('b', true)), null);
    assert.doesNotMatch(access({ device: unavailable }), /添加单聊角色/);
  }
});

test('已绑定手机逐项保留原只读授权和各自历史范围，手机标题有差异时可核对', () => {
  const roles = [...status.roles, { roleId: 'c', name: '小雪' }];
  const roleGrants = [
    { roleId: 'a', title: '小满', includeHistory: true, allowMessages: false },
    { roleId: 'b', title: '小雪（书房）', includeHistory: false, allowMessages: true },
    { roleId: 'c', title: '小雪（客厅）', includeHistory: true, allowMessages: true },
  ];
  const multiple = { ...device, roleIds: ['a', 'b', 'c'], roleGrants };
  const html = access({ roles, device: multiple });
  assert.match(html, /仅查看角色 · 小满/);
  assert.doesNotMatch(html, /可收发短信 · 小满|手机显示为「小满」/);
  assert.match(html, /可收发短信 · 小雪 · #b.*?手机显示为「小雪（书房）」.*?仅授权后的新短信/);
  assert.match(html, /仅文字.*如需开启图片/);
  assert.match(html, /可收发短信 · 小雪 · #c.*?手机显示为「小雪（客厅）」.*?包括已有的可见短信/);
  const single = access({ roles, device: { ...device, roleIds: ['b'], roleGrants: [roleGrants[1]] } });
  assert.match(single, /手机显示为「小雪（书房）」/);
});

test('同名角色用短编号区分，选择、配对、审批和已绑定结果保持一致', () => {
  const roles = [{ roleId: 'example-9ad312', name: '小满' }, { roleId: 'example-8434c1', name: '小满' }];
  const roleIds = [roles[1].roleId];
  const select = access({ roles });
  assert.match(select, /小满 · #9ad312/);
  assert.match(select, /小满 · #8434c1/);
  const matchingSuffix = access({ roles: [roles[0], { roleId: 'other-9ad312', name: '小满' }] });
  assert.match(matchingSuffix, /小满 · #example-9ad312/);
  assert.match(matchingSuffix, /小满 · #other-9ad312/);
  for (const html of [
    access({ roles }, { invitation: { ...invitation, roleIds } }),
    access({ roles, pending: { ...pending, roleIds } }),
    access({ roles, device: { ...device, roleIds } }),
  ]) {
    assert.match(html, /小满 · #8434c1/);
    assert.doesNotMatch(html, /(?:可收发短信|仅查看角色) · 小满 · #9ad312/);
  }
});

test('二维码只在可配对的时段以本地 SVG 显示，页面不含凭据明文或外部图片', () => {
  const html = access({}, { invitation });
  assert.match(html, /<svg[^>]*aria-label="Android 手机配对二维码"/);
  assert.match(html, /家中电脑 · aAbBcC/);
  assert.match(html, /复制一次性链接/);
  assert.match(html, /请勿分享/);
  assert.match(html, /20 秒后失效/);
  assert.match(html, /取消配对/);
  assert.doesNotMatch(html, /one-time-secret|<image|<img|href=/);
  for (const html of [
    access({ running: false }, { invitation }), access({}, { invitation, now: invitation.expiresAt }),
    access({ hostName: '另一台电脑' }, { invitation }),
  ]) {
    assert.doesNotMatch(html, /Android 手机配对二维码|取消配对|one-time-secret|复制一次性链接/);
  }
});

test('仅响应有效的主动复制，隐藏或过期均不写剪贴板，写入失败可以辨认', async t => {
  const page = { hidden: true };
  const copied: string[] = [];
  let allowed = true;
  const clipboard = { writeText: async (value: string) => {
    if (!allowed) throw new Error('denied');
    copied.push(value);
  } };
  for (const [key, value] of Object.entries({ document: page, navigator: { clipboard } })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  for (const link of [invitation, rotation.code]) {
    const live = { ...link, expiresAt: Date.now() + 60_000 };
    page.hidden = true;
    allowed = true;
    assert.equal(await copyMobileInvitation(live), undefined);
    page.hidden = false;
    assert.equal(await copyMobileInvitation({ ...live, expiresAt: Date.now() }), undefined);
    assert.deepEqual(copied, []);
    assert.equal(await copyMobileInvitation(live), 'copied');
    allowed = false;
    assert.equal(await copyMobileInvitation(live), 'failed');
    assert.deepEqual(copied.splice(0), [live.uri]);
  }
});

test('扫码后核对本次请求冻结的角色与历史，过期、确认码错误或角色不可用时不允许批准', () => {
  const html = access({ pending }, { invitation: { ...invitation, hostName: '之前的电脑' } });
  assert.match(html, /017632/);
  assert.match(html, /家中电脑 · aAbBcC/);
  assert.match(html, /小雪/);
  assert.match(html, /包括已有的可见短信/);
  assert.match(html, /批准配对/);
  assert.match(html, /拒绝/);
  assert.doesNotMatch(html, /小满|Android 手机配对二维码|one-time-secret|request-id|之前的电脑|复制一次性链接/);
  assert.doesNotMatch(access({ hostName: undefined, pending }), /批准配对|017632/);
  const expired = access({ pending }, { invitation, now: pending.expiresAt });
  assert.doesNotMatch(expired, /批准配对|017632|拒绝|Android 手机配对二维码/);
  for (const invalid of [{ code: '123' }, { roleIds: ['missing'] }, { roleIds: [] }, { includeHistory: undefined }]) {
    const html = access({ pending: { ...pending, ...invalid } });
    assert.match(html, /拒绝/);
    assert.doesNotMatch(html, /批准配对/);
  }
});

test('批准后等待手机首次连接，显示自动取消时间和撤销入口，不提前显示已绑定', () => {
  const waiting = { ...device, awaitingFirstSession: true, claimExpiresAt: now + 92_000 };
  const html = access({ device: waiting, pending }, { invitation });
  assert.match(html, /等待手机连接/);
  assert.match(html, /两分钟内未连接，配对会自动取消/);
  assert.match(html, /92 秒/);
  assert.match(html, /撤销设备/);
  assert.doesNotMatch(html, /已绑定|批准配对|二维码|复制一次性链接|017632/);
  assert.match(access({ device: waiting }, { now: waiting.claimExpiresAt }), /正在核对连接结果/);
});

test('已有绑定时隐藏配对流程，关闭服务后仍可查看授权并撤销', () => {
  for (const running of [true, false]) {
    const html = access({ device, pending, running, enabled: running }, { invitation });
    assert.match(html, /小满/);
    assert.match(html, /仅配对后的新短信/);
    assert.match(html, /撤销设备/);
    assert.doesNotMatch(html, /private-device-id|可收发短信 · 小雪|批准配对|017632|二维码/);
    assert.match(html, /<option value="b">小雪<\/option>/);
  }
});

test('签名密钥入口仅向已完成领取的手机展示，默认收起，换钥与新机配对分开', () => {
  for (const patch of [{}, { device: { ...device, awaitingFirstSession: true } }, { device: { ...device, deviceId: '' } }]) {
    assert.doesNotMatch(access(patch), /更新手机签名密钥|生成换钥二维码/);
  }
  const closed = access({ device });
  assert.match(closed, /aria-expanded="false"[^>]*><span>更新手机签名密钥/);
  assert.doesNotMatch(closed, /生成换钥二维码|轮换二维码|扫描换钥/);
  const html = access({ device, rotationTicketId: rotation.code.ticketId }, { rotation, invitation });
  assert.match(html, /<svg[^>]*aria-label="手机签名密钥轮换二维码"/);
  assert.match(html, /仅限原手机扫码.*聊天记录和权限保持不变.*手机丢失或密钥泄露.*撤销设备/);
  assert.match(html, /扫描换钥二维码.*仅可使用一次.*请勿分享.*120 秒后失效/);
  assert.match(html, /复制换钥链接.*取消换钥/);
  assert.match(html, /<button(?![^>]*disabled)[^>]*>撤销设备/);
  assert.doesNotMatch(html, /nowadays:|private-device-id|rotation-secret|rotation-id|复制一次性链接|配对二维码|<image|<img|href=/);
});

test('监听停止、通话待核实或进行中时不能换钥，始终可以撤销手机', () => {
  const bound = { device, rotationTicketId: rotation.code.ticketId };
  for (const patch of [{ running: false }, { enabled: false }, ...[
    'dialing', 'ready', 'connected', 'reconnecting', 'closing', 'unconfirmed',
  ].map(status => ({ live: { ...live, current: { status } } }))]) {
    const html = access({ ...bound, ...patch }, { rotation });
    assert.doesNotMatch(html, /轮换二维码|生成换钥二维码|复制换钥链接/);
    assert.match(html, /请先开启局域网连接|请先结束通话|请先核实通话已结束/);
    assert.match(html, /<button(?![^>]*disabled)[^>]*>撤销设备/);
  }
});

test('票据更换、设备变化和过期均清除旧码，只有主机记录的时间能表示更新', () => {
  const bound = { device, rotationTicketId: rotation.code.ticketId };
  const expired = access(bound, { rotation, now: rotation.code.expiresAt });
  assert.match(expired, /换钥二维码已过期/);
  const ended = access({ device }, { rotation });
  assert.match(ended, /换钥二维码已失效.*原手机上确认更新结果/);
  for (const html of [expired, ended, access({ ...bound, rotationTicketId: 'next' }, { rotation }),
    access({ ...bound, device: { ...device, deviceId: 'other' } }, { rotation })]) {
    assert.doesNotMatch(html, /轮换二维码|复制换钥链接|最近更新|更新成功|已更新/);
  }
  const rotatedAt = new Date(now + 10_000).toISOString();
  const updated = access({ device: { ...device, rotatedAt } }, { rotation });
  assert.match(updated, /最近更新/);
  assert.ok(updated.includes(new Date(rotatedAt).toLocaleString()));
  assert.doesNotMatch(updated, /轮换二维码|已失效|已过期/);
});

test('语音与局域网分开启用，设置只展示密钥状态，未展开不显示通话内容', () => {
  const html = renderLive();
  assert.match(html, /GPT Live 1.2 语音通话.*已关闭.*单次 300 秒.*滚动 24 小时剩余 580 \/ 900 秒/);
  assert.match(html, /<input(?=[^>]*name="mobile-live-enabled")(?![^>]*checked)[^>]*>/);
  assert.match(html, /音频直传 OpenAI.*近期已授权短信.*静音期间也计费.*15 秒.*地区和项目权限/);
  assert.doesNotMatch(html, /mobile-live-clear|查看保留片段|核实并释放占位|>结束通话</);
  for (const credential of ['stored', 'missing', 'unavailable']) {
    const page = renderLive({ credential, apiKey: 'private-fixture' });
    assert.match(page, /<input(?=[^>]*type="password")(?=[^>]*autocomplete="off")(?![^>]*value=)[^>]*>/i);
    assert.doesNotMatch(page, /private-fixture/);
    if (credential === 'unavailable') assert.match(page, /密钥不可用/);
  }
  const change = { action: 'live', body: { version: live.version, enabled: true, apiKey: 'private-fixture' } };
  const prompt = liveConfirmation(live, change);
  assert.match(prompt.description, /另行允许.*OpenAI.*保留.*计费/);
  assert.doesNotMatch(JSON.stringify(prompt), /private-fixture/);
  assert.equal(liveConfirmation({ ...live, version: 2 }, change), null);
});

test('通话中锁定配置，只允许处理同一通话，待核实必须明确确认且按较高用量保留额度', () => {
  const call = { registered: now, usageSeconds: 65, limitSeconds: 90, callId: 'private-call', status: 'connected' };
  const end = { action: 'live-end', body: { callId: call.callId } };
  const review = { action: 'live-review', body: { callId: call.callId, confirmed: true } };
  for (const phase of ['dialing', 'ready', 'connected', 'reconnecting', 'closing', 'unconfirmed']) {
    const current = { ...call, status: phase };
    const active = { ...live, current };
    const page = renderLive(active);
    assert.doesNotMatch(page, /private-call/);
    assert.match(page, /<input(?=[^>]*type="password")(?=[^>]*disabled)[^>]*>/);
    assert.equal(liveConfirmation(active, { action: 'live', body: { version: live.version } }), null);
    if (phase === 'unconfirmed') {
      assert.match(page, /核实.*90 秒.*从本次核实起保留 24 小时.*核实并释放占位/);
      assert.doesNotMatch(page, />结束通话</);
      assert.equal(liveConfirmation(active, end), null);
      assert.equal(liveConfirmation(active, { ...review, body: { callId: call.callId } }), null);
      assert.equal(liveConfirmation(active, { ...review, body: { callId: 'previous', confirmed: true } }), null);
      assert.match(liveConfirmation(active, review).description, /不会挂断.*继续计费.*90 秒.*24 小时/);
      assert.match(renderLive({ current: { ...current, usageSeconds: 129 } }), /仍按 129 秒/);
    } else {
      assert.match(page, />结束通话</);
      assert.equal(liveConfirmation(active, review), null);
      assert.equal(liveConfirmation(active, end), phase === 'closing' ? null : undefined);
      assert.equal(liveConfirmation(active, { ...end, body: { callId: 'previous' } }), null);
    }
  }
});

test('语音默认关闭，只对已选择的可收发短信单聊授权，预览与批准均说明隐私和费用', () => {
  assert.doesNotMatch(access(), /mobile-calls/);
  assert.doesNotMatch(access({ live, rooms, roles: [] }), /mobile-calls/);
  assert.match(access({ live }), /<input(?=[^>]*name="mobile-calls")(?=[^>]*disabled)(?![^>]*checked)[^>]*>/);
  assert.match(access({ live, device }), /<input(?=[^>]*name="mobile-add-calls")(?![^>]*checked)[^>]*>/);
  for (const html of [
    access({ live }, { invitation: { ...invitation, allowCalls: true } }),
    access({ live, pending: { ...pending, allowCalls: true } }),
  ]) assert.match(html, /允许上述单聊.*OpenAI.*角色设定.*已授权短信.*片段.*计费/);
  for (const patch of [{ allowCalls: 'false' }, { allowMessages: false }, { roleIds: [], rooms: [book] }]) {
    const html = access({ live, rooms, pending: { ...pending, allowCalls: true, ...patch } });
    assert.match(html, /拒绝/);
    assert.doesNotMatch(html, /批准配对|017632/);
  }
  const role = { roleId: 'a', allowMessages: true, canCall: false, includeHistory: false };
  const current = { ...status, live, device: { ...device, roleGrants: [role] } };
  assert.match(access(current), /允许小满的语音通话/);
  const change = { action: 'voice-grant', body: { deviceId: device.deviceId, roleId: 'a', allowCalls: true } };
  assert.match(mobileConfirmation(current, change).description, /OpenAI.*静音期间也计费/);
  for (const patch of [{ awaitingFirstSession: true }, { roleGrants: [{ ...role, allowMessages: false }] },
    { roleGrants: [] }, { roleGrants: [{ ...role, canCall: true }] }]) {
    const invalid = { ...current, device: { ...current.device, ...patch } };
    assert.equal(mobileConfirmation(invalid, change), null);
    assert.doesNotMatch(access(invalid), /允许小满的语音通话/);
  }
});

test('群聊片段只在已授权手机群聊且允许回流的主角色下按需加载', () => {
  const render = (crossDeviceAllowed: boolean, enabled: boolean, roomApproval: boolean, withRoom = true) =>
    access({ device: { ...device, scopeVersion: 2, roomGrants: withRoom ? roomDevice.roomGrants : [],
      roleGrants: [{ roleId: 'a', chatId: 'direct', title: '小满', allowMessages: true,
        rp: { crossDeviceAllowed, enabled, roomApproval, policyVersion: 1 } }] } });
  assert.match(render(true, true, true), /批准群聊片段回流/);
  assert.doesNotMatch(render(false, true, true), /批准群聊片段回流/);
  assert.doesNotMatch(render(true, false, true), /批准群聊片段回流/);
  assert.doesNotMatch(render(true, true, false), /批准群聊片段回流/);
  assert.doesNotMatch(render(true, true, true, false), /批准群聊片段回流/);
});
