import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { HttpModelAdapter } from "../../src/model/protocols.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";

function startModelsServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("模型请求走到注入的出站策略：回环地址永远直连", async () => {
  const server = await startModelsServer();
  const routes: string[] = [];
  const network = new OutboundNetwork({
    settings: { mode: "manual", proxyUrl: "http://127.0.0.1:9", noProxy: null },
    env: {},
    readSystemProxy: async () => null,
  });
  const originalResolve = network.resolve.bind(network);
  network.resolve = async (target: string) => {
    routes.push(target);
    return originalResolve(target);
  };
  try {
    const adapter = new HttpModelAdapter(
      { protocol: "openai-chat", baseUrl: server.baseUrl },
      "test-key",
      { outbound: network },
    );
    assert.deepEqual(await adapter.listModels(), ["mock-model"]);
    assert.equal(routes.length, 1);
    assert.equal(routes[0], `${server.baseUrl}/models`);
  } finally {
    await network.close();
    await server.close();
  }
});

test("远端目标按策略走代理：分派器真的被使用（否则会是 DNS 失败）", async () => {
  // 保留域名不可解析，若请求没走代理会得到 ENOTFOUND；走代理则是代理端口拒绝。
  const network = new OutboundNetwork({
    settings: { mode: "manual", proxyUrl: "http://127.0.0.1:9", noProxy: null },
    env: {},
    readSystemProxy: async () => null,
  });
  try {
    const adapter = new HttpModelAdapter(
      { protocol: "openai-chat", baseUrl: "http://model-upstream.invalid/v1" },
      "test-key",
      { outbound: network },
    );
    await assert.rejects(
      () => adapter.listModels(),
      (error: unknown) => {
        const failure = error as { code?: string; details?: { causeCode?: string; route?: string } };
        assert.equal(failure.code, "MODEL_REQUEST_FAILED");
        assert.equal(failure.details?.route, "proxy");
        assert.equal(failure.details?.causeCode, "ECONNREFUSED");
        return true;
      },
    );
  } finally {
    await network.close();
  }
});
