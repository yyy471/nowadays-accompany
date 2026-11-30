import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";

/**
 * DL-209：设置页读写接口与生效路由。
 * 系统代理用固定值注入，避免测试机真实的 Internet 选项影响断言。
 */
function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-network-http-"));
}

test("网络代理设置可读写，保存后生效路由立即改变", async () => {
  const root = tempRoot();
  const network = new OutboundNetwork({
    env: {},
    readSystemProxy: async () => "127.0.0.1:10808",
  });
  const app = createBackendApp(
    parseBackendConfig(["--app-root", root, "--port", "0"]),
    { outboundNetwork: network, readSystemProxy: async () => "127.0.0.1:10808" },
  );
  try {
    await listen(app.server, 0, app.config.host);
    const address = app.server.address();
    assert.ok(typeof address === "object" && address !== null);
    const base = `http://127.0.0.1:${address.port}`;
    const headers = app.config.hostToken === undefined
      ? {}
      : { "x-nowadays-host-token": app.config.hostToken };

    const read = await fetch(`${base}/v1/network/proxy-settings`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(read.status, 200);
    const initial = (await read.json()) as {
      settings: {
        mode: string;
        proxyUrl: string | null;
        systemProxyUrl: string | null;
        effective: { kind: string; source: string; proxyUrl: string | null };
      };
    };
    assert.equal(initial.settings.mode, "auto");
    assert.deepEqual(initial.settings.effective, {
      kind: "proxy",
      source: "system",
      proxyUrl: "http://127.0.0.1:10808",
    });

    const write = await fetch(`${base}/v1/network/proxy-settings`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ mode: "manual", proxyUrl: "127.0.0.1:7890", noProxy: " internal.local " }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(write.status, 200);
    const saved = (await write.json()) as { settings: { mode: string; proxyUrl: string | null; noProxy: string | null; effective: { proxyUrl: string | null } } };
    assert.equal(saved.settings.mode, "manual");
    assert.equal(saved.settings.proxyUrl, "http://127.0.0.1:7890");
    assert.equal(saved.settings.noProxy, "internal.local");
    assert.equal(saved.settings.effective.proxyUrl, "http://127.0.0.1:7890");

    // 非法协议与带路径的地址都被拒绝，设置保持原样；SOCKS 属合法协议。
    for (const proxyUrl of ["ftp://127.0.0.1:21", "http://127.0.0.1:7890/path"]) {
      const rejected = await fetch(`${base}/v1/network/proxy-settings`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ mode: "manual", proxyUrl }),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(rejected.status, 400);
      const body = (await rejected.json()) as { error?: { code?: string } };
      assert.equal(body.error?.code, "NETWORK_SETTINGS_INVALID");
    }

    const off = await fetch(`${base}/v1/network/proxy-settings`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ mode: "off" }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(off.status, 200);
    const offBody = (await off.json()) as { settings: { mode: string; proxyUrl: string | null; effective: { kind: string; source: string } } };
    assert.equal(offBody.settings.mode, "off");
    assert.equal(offBody.settings.proxyUrl, "http://127.0.0.1:7890", "切到直连档时保留已填地址");
    assert.deepEqual(offBody.settings.effective, { kind: "direct", source: "off", proxyUrl: null });
  } finally {
    await app.close();
  }
});
