import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_OUTBOUND_PROXY_SETTINGS,
  OUTBOUND_CONNECT_TIMEOUT_MS,
  OutboundNetwork,
  normalizeProxyUrl,
  outboundDispatcherTimeouts,
  parseWindowsProxyOutput,
  proxyBypassed,
  resolveOutboundRoute,
  type OutboundProxySettings,
} from "../../src/model/outbound-network.js";
import {
  NetworkProxySettingsService,
} from "../../src/application/settings/network-proxy-settings.js";
import { AppStore } from "../../src/storage/core/app-store.js";

function route(
  settings: Partial<OutboundProxySettings>,
  target: string,
  env: NodeJS.ProcessEnv = {},
  systemProxy: string | null = null,
) {
  return resolveOutboundRoute({
    settings: { ...DEFAULT_OUTBOUND_PROXY_SETTINGS, ...settings },
    url: new URL(target),
    env,
    systemProxy,
  });
}

test("关闭策略时一律直连，忽略环境变量与系统代理", () => {
  const result = route(
    { mode: "off" },
    "https://aiplatform.googleapis.com/v1/publishers/google/models",
    { HTTPS_PROXY: "http://127.0.0.1:10808" },
    "127.0.0.1:10808",
  );
  assert.deepEqual(result, { kind: "direct", reason: "off" });
});

test("跟随策略优先使用环境变量，其次系统代理，都没有则直连", () => {
  const target = "https://aiplatform.googleapis.com/v1/publishers/google/models";
  assert.deepEqual(
    route({ mode: "auto" }, target, { HTTPS_PROXY: "http://10.0.0.2:3128" }, "127.0.0.1:10808"),
    { kind: "proxy", url: "http://10.0.0.2:3128", source: "environment" },
  );
  assert.deepEqual(
    route({ mode: "auto" }, target, {}, "127.0.0.1:10808"),
    { kind: "proxy", url: "http://127.0.0.1:10808", source: "system" },
  );
  assert.deepEqual(route({ mode: "auto" }, target, {}, null), {
    kind: "direct",
    reason: "unresolved",
  });
});

test("手动策略只认填写的地址，未填写时直连", () => {
  const target = "https://api.deepseek.com/v1/chat/completions";
  assert.deepEqual(
    route({ mode: "manual", proxyUrl: "127.0.0.1:7890" }, target, { HTTPS_PROXY: "http://10.0.0.2:3128" }),
    { kind: "proxy", url: "http://127.0.0.1:7890", source: "manual" },
  );
  assert.deepEqual(route({ mode: "manual", proxyUrl: null }, target, {}, "127.0.0.1:10808"), {
    kind: "direct",
    reason: "unresolved",
  });
  // SOCKS 与 HTTP 代理同等对待（酒馆的 `--requestProxyUrl` 也支持 SOCKS）。
  assert.deepEqual(
    route({ mode: "manual", proxyUrl: "socks5://127.0.0.1:1080" }, target),
    { kind: "proxy", url: "socks5://127.0.0.1:1080", source: "manual" },
  );
  // 协议不受支持时才退回直连，不把请求交给看不懂的代理。
  assert.deepEqual(route({ mode: "manual", proxyUrl: "ftp://127.0.0.1:21" }, target), {
    kind: "direct",
    reason: "unresolved",
  });
});

test("环境变量里的 SOCKS 代理同样生效", () => {
  assert.deepEqual(
    route({ mode: "auto" }, "https://api.deepseek.com/v1/models", {
      ALL_PROXY: "socks5://127.0.0.1:1080",
    }),
    { kind: "proxy", url: "socks5://127.0.0.1:1080", source: "environment" },
  );
});

test("回环地址与显式代理不等待系统探测，自动模式未决时才读系统代理", async t => {
  const readSystemProxy = t.mock.fn(async () => "127.0.0.1:10808");
  const network = new OutboundNetwork({ env: {}, readSystemProxy });
  t.after(() => network.close());
  assert.deepEqual(await network.routeFor("http://127.0.0.1:12345"), { kind: "direct", reason: "bypass" });
  network.setSettings({ mode: "manual", proxyUrl: "http://127.0.0.1:3128", noProxy: null });
  const target = "https://example.invalid/v1/models";
  assert.deepEqual(await network.routeFor(target), { kind: "proxy", source: "manual", url: "http://127.0.0.1:3128" });
  assert.equal(readSystemProxy.mock.callCount(), 0);
  network.setSettings({ mode: "auto", proxyUrl: null, noProxy: null });
  assert.deepEqual(await network.routeFor(target), { kind: "proxy", source: "system", url: "http://127.0.0.1:10808" });
  assert.equal(readSystemProxy.mock.callCount(), 1);
});

test("回环地址与 NO_PROXY 列表永远绕过代理", () => {
  assert.equal(proxyBypassed("127.0.0.1", null, 80), true);
  assert.equal(proxyBypassed("localhost", null, 80), true);
  assert.equal(proxyBypassed("::1", null, 443), true);
  assert.equal(proxyBypassed("api.example.com", "example.com", 443), true);
  assert.equal(proxyBypassed("a.b.example.com", ".example.com", 443), true);
  assert.equal(proxyBypassed("example.com.evil.net", "example.com", 443), false);
  assert.equal(proxyBypassed("api.example.com", "*", 443), true);
  assert.equal(proxyBypassed("api.example.com", "api.example.com:8443", 8443), true);
  assert.equal(proxyBypassed("api.example.com", "api.example.com:8443", 443), false);
  // 用户列表和环境变量 NO_PROXY 合并生效。
  assert.deepEqual(
    route({ mode: "auto" }, "http://127.0.0.1:8123/health", { HTTPS_PROXY: "http://10.0.0.2:3128" }),
    { kind: "direct", reason: "bypass" },
  );
  assert.deepEqual(
    route(
      { mode: "auto", noProxy: "internal.nowadays.local" },
      "https://internal.nowadays.local/v1/models",
      { HTTPS_PROXY: "http://10.0.0.2:3128" },
    ),
    { kind: "direct", reason: "bypass" },
  );
});

test("代理地址规范化接受 http/https/socks 并保留认证，拒绝路径与查询串", () => {
  assert.equal(normalizeProxyUrl("127.0.0.1:10808"), "http://127.0.0.1:10808");
  assert.equal(normalizeProxyUrl(" http://127.0.0.1:10808/ "), "http://127.0.0.1:10808");
  assert.equal(normalizeProxyUrl("socks5://127.0.0.1:1080"), "socks5://127.0.0.1:1080");
  assert.equal(normalizeProxyUrl("socks5h://127.0.0.1:1080"), "socks5h://127.0.0.1:1080");
  // 认证信息必须保留：url.origin 会悄悄丢掉它。
  assert.equal(
    normalizeProxyUrl("socks5://user:pass@127.0.0.1:1080"),
    "socks5://user:pass@127.0.0.1:1080",
  );
  assert.equal(
    normalizeProxyUrl("http://user:pass@127.0.0.1:8080"),
    "http://user:pass@127.0.0.1:8080",
  );
  assert.throws(() => normalizeProxyUrl("ftp://127.0.0.1:21"), /PROXY_URL_UNSUPPORTED_SCHEME/);
  assert.throws(() => normalizeProxyUrl("http://127.0.0.1:10808/proxy"), /PROXY_URL_INVALID/);
  assert.throws(() => normalizeProxyUrl("   "), /PROXY_URL_EMPTY/);
});

test("连接上限为 30 秒，且设置变更后立刻换用新分派器", async () => {
  assert.equal(OUTBOUND_CONNECT_TIMEOUT_MS, 30_000);
  // 代理链路的 TLS 握手超时来自 requestTls，漏掉它仍会在 10 秒处失败。
  assert.deepEqual(outboundDispatcherTimeouts(30_000), {
    connect: { timeout: 30_000 },
    requestTls: { timeout: 30_000 },
    proxyTls: { timeout: 30_000 },
  });
  const network = new OutboundNetwork({
    settings: { mode: "auto", proxyUrl: null, noProxy: null },
    env: {},
    readSystemProxy: async () => null,
  });
  const direct = await network.resolve("https://api.deepseek.com/v1/models");
  assert.equal(direct.route.kind, "direct");
  const reuse = await network.resolve("https://api.deepseek.com/v1/models");
  assert.equal(reuse.dispatcher, direct.dispatcher, "同一路由复用同一分派器");

  network.setSettings({ mode: "manual", proxyUrl: "http://127.0.0.1:10808", noProxy: null });
  const proxied = await network.resolve("https://api.deepseek.com/v1/models");
  assert.deepEqual(proxied.route, {
    kind: "proxy",
    url: "http://127.0.0.1:10808",
    source: "manual",
  });
  assert.notEqual(proxied.dispatcher, direct.dispatcher);
  await network.close();
});

test("Windows 系统代理按注册表输出解析：启用位、分协议写法与关闭状态", () => {
  const enabled = [
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:10808",
    "",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(enabled), "127.0.0.1:10808");

  const perScheme = [
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    http=127.0.0.1:10809;https=127.0.0.1:10808;socks=127.0.0.1:10807",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(perScheme), "127.0.0.1:10808");

  const disabled = [
    "    ProxyEnable    REG_DWORD    0x0",
    "    ProxyServer    REG_SZ    127.0.0.1:10808",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(disabled), null);

  // 只有 PAC 时返回 null：PAC 需要脚本解释器，交给手动档处理。
  assert.equal(
    parseWindowsProxyOutput("    ProxyEnable    REG_DWORD    0x0\r\n    AutoConfigURL    REG_SZ    http://pac.local/proxy.pac"),
    null,
  );
});

test("设置服务保存三档策略并立即反映到生效路由", async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-network-"));
  const appStore = new AppStore(path.join(dataRoot, "app.sqlite"));
  const network = new OutboundNetwork({
    env: {},
    readSystemProxy: async () => "127.0.0.1:10808",
  });
  const service = new NetworkProxySettingsService({ appStore, network });

  const initial = await service.get();
  assert.equal(initial.mode, "auto");
  assert.deepEqual(initial.effective, {
    kind: "proxy",
    source: "system",
    proxyUrl: "http://127.0.0.1:10808",
  });

  const manual = await service.update({ mode: "manual", proxyUrl: "127.0.0.1:7890" });
  assert.deepEqual(manual.effective, {
    kind: "proxy",
    source: "manual",
    proxyUrl: "http://127.0.0.1:7890",
  });
  await assert.rejects(
    () => service.update({ mode: "manual", proxyUrl: "  " }),
    /手动代理需要填写代理地址/,
  );
  await assert.rejects(
    () => service.update({ mode: "manual", proxyUrl: "ftp://127.0.0.1:21" }),
    /只支持 http:\/\/、https:\/\/、socks:\/\/ 与 socks5:\/\//,
  );
  // SOCKS 现在可以直接填写，不再要求用户另开 HTTP 端口。
  const socks = await service.update({ mode: "manual", proxyUrl: "socks5://127.0.0.1:1080" });
  assert.deepEqual(socks.effective, {
    kind: "proxy",
    source: "manual",
    proxyUrl: "socks5://127.0.0.1:1080",
  });

  const alias = await service.update({ mode: "manual", proxyUrl: "socks://127.0.0.1:1080" });
  assert.deepEqual(alias.effective, {
    kind: "proxy",
    source: "manual",
    proxyUrl: "socks://127.0.0.1:1080",
  });

  const off = await service.update({ mode: "off", proxyUrl: null });
  assert.deepEqual(off.effective, { kind: "direct", source: "off", proxyUrl: null });

  // 重新装配后仍读回同一条持久化设置。
  const reopenedStore = new AppStore(path.join(dataRoot, "app.sqlite"));
  const reopened = new NetworkProxySettingsService({ appStore: reopenedStore, network });
  assert.equal((await reopened.get()).mode, "off");
  await network.close();
  reopenedStore.close();
  appStore.close();
});
