import { deferred } from "../fixtures/conversation-fixture.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";
import { HttpModelAdapter } from "../../src/model/protocols.js";

test("两个应用的模型请求各用各的网络，关闭完成等待本实例释放且不影响另一实例", async t => {
  const server = http.createServer((_req,res) => {
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({data:[{id:"offline"}]}));
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const config = {protocol:"openai-chat" as const, baseUrl:`http://127.0.0.1:${address.port}/v1`};
  const create = () => {
    const root = tempRoot();
    const network = new OutboundNetwork({env:{}, readSystemProxy:async () => null});
    const spy = t.mock.method(network,"resolve");
    const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]),
      {outboundNetwork:network, disableMemoryRuntime:true, disablePresetAssistant:true});
    const resource = app.services.resources.create({kind:"model", name:"离线目录", config});
    return {root, network, spy, app, list:() => app.services.modelServices.listModelsForResource(resource.resourceId)};
  };
  const a = create(), b = create();
  const started = deferred<void>(), release = deferred<void>();
  t.after(async () => {
    release.resolve();
    await Promise.all([a.app.close(),b.app.close()]);
    server.closeAllConnections();
    server.close();
    for (const item of [a,b]) fs.rmSync(item.root,{recursive:true,force:true});
  });
  await Promise.all([a.list(),b.list()]);
  await a.list();
  await new HttpModelAdapter(config,undefined).listModels();
  assert.equal(a.spy.mock.callCount(),2);
  assert.equal(b.spy.mock.callCount(),1);
  const close = b.network.close.bind(b.network);
  t.mock.method(b.network, "close", async () => {
    started.resolve();
    await release.promise;
    await close();
  });
  let closed = false;
  const draining = b.app.close().then(() => { closed = true; });
  await started.promise;
  await a.list();
  assert.equal(closed,false);
  release.resolve();
  await draining;
  assert.deepEqual((await a.list()).models,["offline"]);
  assert.equal(a.spy.mock.callCount(),4);
  assert.equal(b.spy.mock.callCount(),1);
});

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
