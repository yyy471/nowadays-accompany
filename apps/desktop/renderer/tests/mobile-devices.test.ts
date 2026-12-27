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
const { HostSettings, MobileAccess, mobileEndpointReady, copyMobileInvitation } =
  await vite.ssrLoadModule('/src/components/config/MobileDevicesGroup.tsx');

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
const actions = { blocked: false, submit: () => assert.fail('展示页面不得提交写入') };
const host = (patch: object) => renderToStaticMarkup(createElement(HostSettings, { ...actions, status: { ...status, ...patch } }));
const access = (patch: object = {}, options: object = {}) => renderToStaticMarkup(createElement(MobileAccess, {
  ...actions, now, status: { ...status, ...patch }, ...options,
}));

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

test('仅允许单选一位角色，首次配对没有预选历史或角色', () => {
  assert.equal(access({ running: false }), '');
  assert.match(access({ roles: [] }), /暂无可授权/);
  const html = access();
  assert.match(html, /小满/);
  assert.match(html, /小雪/);
  assert.match(html, /请选择一位角色/);
  assert.match(html, /可能产生费用。手机不能调用桌面工具/);
  assert.match(access({ device: { ...device, allowMessages: false } }), /仅查看角色/);
  assert.match(access({ device }), /可收发短信/);
  assert.match(html, /仅允许同步配对后的新短信/);
  assert.doesNotMatch(html, /checked=""|multiple=/);
  assert.match(html, /<button[^>]*disabled[^>]*>生成配对二维码/);
});

test('同名角色用短编号区分，选择、配对、审批和已绑定结果保持一致', () => {
  const roles = [{ roleId: 'example-9ad312', name: '小满' }, { roleId: 'example-8434c1', name: '小满' }];
  const roleIds = [roles[1].roleId];
  const select = access({ roles });
  assert.match(select, /小满 · #9ad312/);
  assert.match(select, /小满 · #8434c1/);
  for (const html of [
    access({ roles }, { invitation: { ...invitation, roleIds } }),
    access({ roles, pending: { ...pending, roleIds } }),
    access({ roles, device: { ...device, roleIds } }),
  ]) {
    assert.match(html, /小满 · #8434c1/);
    assert.doesNotMatch(html, /#9ad312/);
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
  const live = { ...invitation, expiresAt: Date.now() + 60_000 };
  assert.equal(await copyMobileInvitation(live), undefined);
  page.hidden = false;
  assert.equal(await copyMobileInvitation({ ...live, expiresAt: Date.now() }), undefined);
  assert.deepEqual(copied, []);
  assert.equal(await copyMobileInvitation(live), 'copied');
  allowed = false;
  assert.equal(await copyMobileInvitation(live), 'failed');
  assert.deepEqual(copied, [live.uri]);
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
  for (const invalid of [{ code: '123' }, { roleIds: ['missing'] }, { roleIds: [] }, { roleIds: ['a', 'b'] }, { includeHistory: undefined }]) {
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
    assert.doesNotMatch(html, /private-device-id|小雪|批准配对|017632|二维码/);
  }
});
