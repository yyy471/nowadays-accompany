import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { HttpModelAdapter } from "../../src/model/protocols.js";
import { normalizeProxyUrl, socksConnector, connectorTargetPort, OutboundNetwork } from "../../src/model/outbound-network.js";

/** 最小 SOCKS5 服务器：只实现「无认证 + CONNECT」，用于验证隧道与握手。 */
function startSocks5Server(targetPort: number): Promise<{
  port: number;
  connections: Array<{ host: string; port: number }>;
  close: () => Promise<void>;
}> {
  const connections: Array<{ host: string; port: number }> = [];
  const server = net.createServer((socket) => {
    let stage: "greeting" | "request" | "piping" = "greeting";
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        if (buffer.length < 2) return;
        const methods = buffer[1] ?? 0;
        if (buffer.length < 2 + methods) return;
        buffer = buffer.subarray(2 + methods);
        socket.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }
      if (stage === "request") {
        if (buffer.length < 5) return;
        const atyp = buffer[3];
        let host: string;
        let offset: number;
        if (atyp === 0x01) {
          if (buffer.length < 10) return;
          host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          const length = buffer[4] ?? 0;
          if (buffer.length < 5 + length + 2) return;
          host = buffer.subarray(5, 5 + length).toString("utf8");
          offset = 5 + length;
        } else {
          socket.destroy();
          return;
        }
        const port = buffer.readUInt16BE(offset);
        connections.push({ host, port });
        const upstream = net.connect({ host: "127.0.0.1", port: targetPort });
        upstream.once("connect", () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          // 隧道建立后摘掉 data 监听，避免把后续业务字节误当成握手再应答。
          socket.removeAllListeners("data");
          socket.pipe(upstream).pipe(socket);
          stage = "piping";
        });
        upstream.once("error", () => socket.destroy());
        buffer = Buffer.alloc(0);
      }
    });
    socket.on("error", () => undefined);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        connections,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
        }),
      });
    });
  });
}

function startModelsServer(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "socks-model" }] }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
        }),
      });
    });
  });
}

test("socks 别名经 SOCKS5 建隧道后限制 TLS 等待", { timeout: 5000 }, async t => {
  const target = net.createServer(socket => socket.resume());
  await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
  t.after(() => target.close());
  const proxy = await startSocks5Server((target.address() as net.AddressInfo).port);
  t.after(() => proxy.close());
  const connect = socksConnector(normalizeProxyUrl("socks://127.0.0.1:" + proxy.port), 250);
  const error = await new Promise<Error | null>(resolve =>
    connect({ hostname: "model.test", protocol: "https:", port: "" }, (...args) => resolve(args[0])));
  assert.match(error?.message ?? "", /SOCKS_TLS_HANDSHAKE_TIMEOUT/);
  assert.equal(proxy.connections.length, 1);
});

test("SOCKS5 代理：握手、CONNECT 目标与隧道回包都正确", async () => {
  const target = await startModelsServer();
  const socks = await startSocks5Server(target.port);
  const network = new OutboundNetwork({
    settings: { mode: "manual", proxyUrl: `socks5://127.0.0.1:${socks.port}`, noProxy: null },
    env: {},
    readSystemProxy: async () => null,
  });
  try {
    const adapter = new HttpModelAdapter(
      // 非回环主机名才会走代理；假代理把请求转回本地目标服务。
      { protocol: "openai-chat", baseUrl: `http://model.example.invalid:${target.port}/v1` },
      "test-key",
      { outbound: network },
    );
    assert.deepEqual(await adapter.listModels(), ["socks-model"]);
    assert.deepEqual(socks.connections, [{ host: "model.example.invalid", port: target.port }]);
  } finally {
    await network.close();
    await socks.close();
    await target.close();
  }
});

test("默认端口按协议补齐，避免向代理请求 host:0", () => {
  // undici 传的是 WHATWG URL 端口：443/80 会被省成空串。
  assert.equal(connectorTargetPort("https:", ""), 443);
  assert.equal(connectorTargetPort("http:", ""), 80);
  assert.equal(connectorTargetPort("https:", "8443"), 8443);
});
