import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isNetworkProxyDirty,
  networkProxyEffectiveText,
  networkProxyStatusLabel,
  networkProxySystemHint,
  normalizeProxyInput,
  toNetworkProxyDraft,
  validateNetworkProxyDraft,
  type NetworkProxySettings,
} from '../src/components/config/network-proxy';

function snapshot(overrides: Partial<NetworkProxySettings> = {}): NetworkProxySettings {
  return {
    mode: 'auto',
    proxyUrl: null,
    noProxy: null,
    effective: { kind: 'proxy', source: 'system', proxyUrl: 'http://127.0.0.1:10808' },
    systemProxyUrl: '127.0.0.1:10808',
    ...overrides,
  };
}

test('快照转草稿把 null 统一成空串，便于受控输入', () => {
  assert.deepEqual(toNetworkProxyDraft(snapshot()), { mode: 'auto', proxyUrl: '', noProxy: '' });
});

test('脏检查只在策略、地址或绕过列表真正变化时成立', () => {
  const settings = snapshot();
  assert.equal(isNetworkProxyDirty(toNetworkProxyDraft(settings), settings), false);
  assert.equal(isNetworkProxyDirty({ ...toNetworkProxyDraft(settings), mode: 'off' }, settings), true);
  assert.equal(isNetworkProxyDirty({ ...toNetworkProxyDraft(settings), noProxy: ' a ', proxyUrl: 'bad' }, settings), false);
  const manual = { ...settings, mode: 'manual' as const };
  assert.equal(isNetworkProxyDirty({ ...toNetworkProxyDraft(manual), noProxy: ' a ' }, manual), true);
  assert.equal(isNetworkProxyDirty(toNetworkProxyDraft(settings), null), false);
});

test('代理地址接受 http/https/socks5，缺省补 http:// 并保留认证', () => {
  assert.equal(normalizeProxyInput('127.0.0.1:10808'), 'http://127.0.0.1:10808');
  assert.equal(normalizeProxyInput('http://127.0.0.1:10808/'), 'http://127.0.0.1:10808');
  assert.equal(normalizeProxyInput('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyInput('socks5://user:pass@127.0.0.1:1080'), 'socks5://user:pass@127.0.0.1:1080');
  assert.equal(normalizeProxyInput('ftp://127.0.0.1:21'), null);
  assert.equal(normalizeProxyInput('http://127.0.0.1:10808/proxy'), null);
  assert.equal(normalizeProxyInput('   '), null);
});

test('手动档必须有可用地址，跟随档留空即自动判断', () => {
  const manualMissing = validateNetworkProxyDraft({ mode: 'manual', proxyUrl: '  ', noProxy: '' });
  assert.equal(manualMissing.ok, false);
  assert.equal(manualMissing.ok === false && manualMissing.field, 'proxyUrl');

  const manualOk = validateNetworkProxyDraft({ mode: 'manual', proxyUrl: '127.0.0.1:10808', noProxy: ' internal.local ' });
  assert.deepEqual(manualOk, {
    ok: true,
    payload: { mode: 'manual', proxyUrl: 'http://127.0.0.1:10808', noProxy: 'internal.local' },
  });

  assert.deepEqual(validateNetworkProxyDraft({ mode: 'auto', proxyUrl: '', noProxy: '' }), {
    ok: true,
    payload: { mode: 'auto', proxyUrl: null, noProxy: null },
  });

  for (const mode of ['auto', 'off'] as const) {
    for (const proxyUrl of ['ftp://invalid', 'socks5://127.0.0.1:1080']) {
      assert.deepEqual(validateNetworkProxyDraft({ mode, proxyUrl, noProxy: 'new.local' }, { ...snapshot(), noProxy: 'saved.local' }), {
        ok: true, payload: { mode, proxyUrl: null, noProxy: 'saved.local' },
      });
    }
  }

  // 直连档不校验地址，历史填写的地址按 null 提交。
  assert.deepEqual(validateNetworkProxyDraft({ mode: 'off', proxyUrl: 'ftp://127.0.0.1:21', noProxy: '' }), {
    ok: true,
    payload: { mode: 'off', proxyUrl: null, noProxy: null },
  });
});

test('状态与生效文案区分代理来源和直连原因', () => {
  assert.deepEqual(networkProxyStatusLabel(null), { tone: 'off', label: '正在读取…' });
  assert.deepEqual(networkProxyStatusLabel(snapshot()), {
    tone: 'ok',
    label: '经代理连接（系统代理）',
  });
  assert.equal(
    networkProxyEffectiveText(snapshot()),
    '当前生效：经 http://127.0.0.1:10808 代理（系统代理）',
  );

  const bypass = snapshot({
    effective: { kind: 'direct', source: 'bypass', proxyUrl: null },
  });
  assert.equal(networkProxyStatusLabel(bypass).tone, 'dirty');
  assert.equal(networkProxyEffectiveText(bypass), '当前生效：直连（目标地址在绕过列表中）');

  const off = snapshot({
    mode: 'off',
    effective: { kind: 'direct', source: 'off', proxyUrl: null },
  });
  assert.equal(networkProxyStatusLabel(off).tone, 'off');
  assert.equal(networkProxyEffectiveText(off), '当前生效：直连（已选择直接连接）');
});

test('跟随档未探测到系统代理时给出“直接连接”的安心提示', () => {
  const unresolved = snapshot({
    effective: { kind: 'direct', source: 'unresolved', proxyUrl: null },
    systemProxyUrl: null,
  });
  assert.match(networkProxySystemHint(unresolved) ?? '', /未检测到系统代理/);

  assert.equal(networkProxySystemHint(snapshot()), null);
  assert.equal(networkProxySystemHint({ ...snapshot(), mode: 'manual' }), null);
  assert.match(
    networkProxySystemHint({
      ...snapshot(),
      effective: { kind: 'direct', source: 'bypass', proxyUrl: null },
    }) ?? '',
    /系统代理为 127.0.0.1:10808/,
  );
});

test('只读状态隐藏代理认证信息', () => {
  const systemProxyUrl = 'http://person:pass%40word@proxy.local:8080';
  const settings = snapshot({ systemProxyUrl, effective: { kind: 'proxy', source: 'system', proxyUrl: systemProxyUrl } });
  assert.equal(networkProxyEffectiveText(settings), '当前生效：经 http://proxy.local:8080 代理（系统代理）');
  assert.equal(networkProxySystemHint({ ...settings, effective: { kind: 'direct', source: 'bypass', proxyUrl: null } }), '本机系统代理为 http://proxy.local:8080。');
});
