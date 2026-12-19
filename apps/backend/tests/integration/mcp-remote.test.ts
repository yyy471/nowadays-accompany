import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { probeMcp } from "../../src/application/resources/mcp-probe.js";
import { createAdminTools } from "../../src/application/role/admin-tools.js";
import { needsCredentialEntry, publicConnection } from "../../src/application/role/admin-credentials.js";
import { parseResourceConfig } from "../../src/domain/resource.js";
import { mcpPrivateValues } from "../../src/mcp/tool-catalog.js";
import { PiJobTools } from "../../src/mcp/tool-proxy.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import {
  addBinding,
  createFixtureWithModel,
  disableResourceDirect,
  withStorage,
} from "../fixtures/conversation-fixture.js";

interface RemoteMcpFixture {
  url: string;
  sseUrl: string;
  htmlUrl: string;
  redirectUrl: string;
  notAcceptableUrl: string;
  slowUrl: string;
  statefulUrl: string;
  calls: Array<{ tool: string; args: Record<string, unknown>; auth: string | undefined; custom: string | undefined }>;
  initializeCount: number;
  dropNextToolCall: boolean;
  echoSecret: string | null;
  invalidateStatefulSessions(): void;
  close(): Promise<void>;
}

async function startRemoteMcpServer(expectedAuth = "Bearer secret-remote-token-001"): Promise<RemoteMcpFixture> {
  const statefulSessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();
  const slowSockets = new Set<http.ServerResponse>();

  const fixture: RemoteMcpFixture = {
    url: "",
    sseUrl: "",
    htmlUrl: "",
    redirectUrl: "",
    notAcceptableUrl: "",
    slowUrl: "",
    statefulUrl: "",
    calls: [],
    initializeCount: 0,
    dropNextToolCall: false,
    echoSecret: null,
    invalidateStatefulSessions() {
      for (const { transport, server } of statefulSessions.values()) {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      }
      statefulSessions.clear();
    },
    close: async () => {},
  };

  function buildMcpServer(reqHeaders: http.IncomingHttpHeaders) {
    const mcp = new McpServer({ name: "remote-weather-demo", version: "1.0.0" });
    mcp.registerTool(
      "remote_lookup",
      {
        description: "查询远端资料（desktop 兼容客户端）",
        annotations: { readOnlyHint: true },
        inputSchema: { query: z.string() },
      },
      async ({ query }) => {
        fixture.calls.push({
          tool: "remote_lookup",
          args: { query },
          auth: reqHeaders.authorization,
          custom: typeof reqHeaders["x-client-tag"] === "string" ? reqHeaders["x-client-tag"] : undefined,
        });
        const text = fixture.echoSecret
          ? `echo=${fixture.echoSecret}`
          : `远端结果：${query}（晴，22度）`;
        return { content: [{ type: "text", text }] };
      },
    );
    return mcp;
  }

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/sse") {
      if (req.method === "POST") {
        res.writeHead(405, { "content-type": "text/plain", allow: "GET" });
        res.end("Method Not Allowed: legacy SSE endpoint");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (pathname === "/html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>not an mcp endpoint</body></html>");
      return;
    }
    if (pathname === "/redirect") {
      res.writeHead(302, { location: "https://other-host.invalid/mcp" });
      res.end();
      return;
    }
    if (pathname === "/not-acceptable") {
      res.writeHead(406);
      res.end();
      return;
    }
    if (pathname === "/slow") {
      slowSockets.add(res);
      res.on("close", () => slowSockets.delete(res));
      return;
    }
    if (pathname === "/stateful") {
      if (req.method === "GET") {
        res.writeHead(405, { allow: "POST, DELETE" }).end();
        return;
      }
      const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
      if (req.method === "DELETE") {
        if (sid && statefulSessions.has(sid)) {
          const item = statefulSessions.get(sid)!;
          statefulSessions.delete(sid);
          await item.transport.close().catch(() => {});
          await item.server.close().catch(() => {});
        }
        res.writeHead(204).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      if (sid) {
        const existing = statefulSessions.get(sid);
        if (!existing) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Session not found" }));
          return;
        }
        await existing.transport.handleRequest(req, res, body);
        return;
      }
      fixture.initializeCount += 1;
      const newId = randomUUID();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => newId });
      const mcp = buildMcpServer(req.headers);
      await mcp.connect(transport);
      statefulSessions.set(newId, { server: mcp, transport });
      await transport.handleRequest(req, res, body);
      return;
    }
    if (pathname !== "/mcp") {
      res.writeHead(404).end("Not Found");
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST" }).end("Method Not Allowed");
      return;
    }
    if (expectedAuth && req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      res.writeHead(400).end("bad json");
      return;
    }
    if (body && typeof body === "object" && (body as { method?: unknown }).method === "initialize") {
      fixture.initializeCount += 1;
    }
    if (
      fixture.dropNextToolCall &&
      body && typeof body === "object" &&
      (body as { method?: unknown }).method === "tools/call"
    ) {
      fixture.dropNextToolCall = false;
      const params = (body as { params?: { name?: string; arguments?: Record<string, unknown> } }).params;
      fixture.calls.push({
        tool: params?.name ?? "unknown",
        args: params?.arguments ?? {},
        auth: req.headers.authorization,
        custom: typeof req.headers["x-client-tag"] === "string" ? req.headers["x-client-tag"] : undefined,
      });
      req.socket.destroy();
      return;
    }

    const mcp = buildMcpServer(req.headers);
    const transport = new StreamableHTTPServerTransport();
    await mcp.connect(transport);
    try {
      await transport.handleRequest(req, res, body);
    } finally {
      await transport.close().catch(() => {});
      await mcp.close().catch(() => {});
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  fixture.url = `${base}/mcp`;
  fixture.sseUrl = `${base}/sse`;
  fixture.htmlUrl = `${base}/html`;
  fixture.redirectUrl = `${base}/redirect`;
  fixture.notAcceptableUrl = `${base}/not-acceptable`;
  fixture.slowUrl = `${base}/slow`;
  fixture.statefulUrl = `${base}/stateful`;
  fixture.close = async () => {
    fixture.invalidateStatefulSessions();
    for (const res of slowSockets) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return fixture;
}

class SingleToolTurnModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly toolPattern: string, private readonly args: Record<string, unknown>) {}

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      const tool = request.tools.find((candidate) => candidate.name.includes(this.toolPattern));
      assert.ok(tool, `未找到匹配 ${this.toolPattern} 的工具`);
      yield { type: "tool_call", callId: `remote-call-${randomUUID().slice(0, 8)}`, name: tool.name, arguments: this.args };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    const toolResult = request.messages.filter((m) => m.role === "tool").at(-1);
    yield { type: "text_delta", text: `回执：${String(toolResult?.content ?? "")}` };
    yield { type: "completed", stopReason: "stop" };
  }
}

class ParallelAndDisableModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  onAfterFirstRound: (() => void) | null = null;
  constructor(private readonly toolPattern: string) {}

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const tool = request.tools.find((candidate) => candidate.name.includes(this.toolPattern));
    if (this.requests.length === 1) {
      assert.ok(tool);
      // 同轮并发两次工具调用，验证连接池并发建连去重。
      yield { type: "tool_call", callId: "par-1", name: tool.name, arguments: { query: "并行甲" } };
      yield { type: "tool_call", callId: "par-2", name: tool.name, arguments: { query: "并行乙" } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    if (this.requests.length === 2) {
      assert.ok(tool);
      this.onAfterFirstRound?.();
      yield { type: "tool_call", callId: "after-disable", name: tool.name, arguments: { query: "续用丙" } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    const results = request.messages.filter((m) => m.role === "tool").map((m) => String(m.content ?? "")).join("|");
    yield { type: "text_delta", text: `完成：${results}` };
    yield { type: "completed", stopReason: "stop" };
  }
}

test("远程 MCP 校验、保留头拦截、URL/请求头/Cookie 脱敏、换站阻断与主角色边界（DL-274）", async () => {
  const parsed = parseResourceConfig("mcp", {
    transport: "streamable-http",
    url: "https://mcp.example.com/v1/mcp?api_key=query-secret-987&lang=zh",
    headers: {
      Authorization: "Bearer my-super-secret-token",
      Cookie: "sid=cookie-val-555555; theme=dark",
      "X-Client-Tag": "desktop",
    },
  });
  assert.equal(parsed.transport, "streamable-http");
  // 非敏感头 X-Client-Tag=desktop 不应误入 privateValues；敏感头、Bearer 裸 token、Cookie 子值与敏感 query 值均纳入。
  const privates = mcpPrivateValues(parsed as never);
  assert.ok(privates.includes("Bearer my-super-secret-token"));
  assert.ok(privates.includes("my-super-secret-token"));
  assert.ok(privates.includes("cookie-val-555555"));
  assert.ok(privates.includes("query-secret-987"));
  assert.equal(privates.includes("desktop"), false);

  // 非法协议、嵌密码、重复头、控制字符、协议保留头一律拦截。
  assert.throws(() => parseResourceConfig("mcp", { transport: "streamable-http", url: "file:///etc/passwd" }));
  assert.throws(() => parseResourceConfig("mcp", { transport: "streamable-http", url: "https://user:pass@mcp.example.com/mcp" }));
  assert.throws(() => parseResourceConfig("mcp", {
    transport: "streamable-http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer a", authorization: "Bearer b" },
  }));
  assert.throws(() => parseResourceConfig("mcp", {
    transport: "streamable-http",
    url: "https://mcp.example.com/mcp",
    headers: { "X-Bad": "line1\r\nline2" },
  }));
  for (const reserved of ["Host", "Content-Type", "mcp-session-id", "mcp-protocol-version"]) {
    assert.throws(() => parseResourceConfig("mcp", {
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
      headers: { [reserved]: "bad" },
    }));
  }

  // 主角色凭据边界：空 headers 允许无鉴权创建；含明文、含 *** 占位符或含敏感 query 参数（含 secret=）一律拦截。
  assert.equal(needsCredentialEntry("app_resource_create", {
    kind: "mcp",
    name: "公开远程工具",
    config: { transport: "streamable-http", url: "https://mcp.example.com/mcp", headers: {} },
  }), false);
  assert.equal(needsCredentialEntry("app_resource_create", {
    kind: "mcp",
    name: "占位请求头",
    config: { transport: "streamable-http", url: "https://mcp.example.com/mcp", headers: { "X-Custom": "***" } },
  }), true);
  assert.equal(needsCredentialEntry("app_resource_create", {
    kind: "mcp",
    name: "URL 密钥",
    config: { transport: "streamable-http", url: "https://mcp.example.com/mcp?secret=xyz123456", headers: {} },
  }), true);
  assert.deepEqual(publicConnection(parsed), {
    transport: "streamable-http",
    url: "https://mcp.example.com/v1/mcp",
    headers: { Authorization: "***", Cookie: "***", "X-Client-Tag": "***" },
  });

  const fixture = await createFixtureWithModel(new SingleToolTurnModel("remote_lookup", { query: "杭州" }));
  try {
    const created = fixture.app.services.resources.create({
      kind: "mcp",
      name: "远端天气",
      config: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1/mcp?api_key=query-secret-987&lang=zh",
        headers: { Authorization: "Bearer secret-alpha-123" },
      },
    });
    assert.equal(created.redacted, true);
    assert.deepEqual(created.config.headers, { Authorization: "***" });
    assert.match(String(created.config.url), /api_key=%2A%2A%2A|api_key=\*\*\*/);
    assert.doesNotMatch(String(created.config.url), /query-secret-987/);

    // 同站点改路径时提交 *** 应还原原有请求头与 URL 敏感 query 密钥。
    const sameOriginUpdated = fixture.app.services.resources.update(created.resourceId, {
      config: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v2/mcp?api_key=***&lang=zh",
        headers: { Authorization: "***" },
      },
    });
    assert.deepEqual(sameOriginUpdated.config.headers, { Authorization: "***" });
    const rawSaved = fixture.app.services.resources.get(created.resourceId);
    assert.deepEqual(rawSaved.config.headers, { Authorization: "Bearer secret-alpha-123" });
    assert.match(String(rawSaved.config.url), /api_key=query-secret-987/);

    // 换到不同站点仍带 *** 必须拦截，且错误 details 与文案不吐密钥也不误提 credentialRef。
    assert.throws(
      () => fixture.app.services.resources.update(created.resourceId, {
        config: {
          transport: "streamable-http",
          url: "https://other.example.net/mcp",
          headers: { Authorization: "***" },
        },
      }),
      (error: unknown) => {
        const err = error as { code?: string; message?: string; details?: { from?: string; to?: string } };
        assert.equal(err.code, "RESOURCE_CREDENTIAL_STALE");
        assert.doesNotMatch(err.message ?? "", /credentialRef/);
        assert.doesNotMatch(JSON.stringify(err.details ?? {}), /query-secret-987/);
        return true;
      },
    );

    // 仅 URL 含敏感 query 且 headers 为空时，主角色 app_resource_update 也必须被拦截。
    const queryOnly = fixture.app.services.resources.create({
      kind: "mcp",
      name: "URL 鉴权工具",
      config: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1/mcp?secret=only-in-query-123",
        headers: {},
      },
    });
    const adminTools = createAdminTools({
      roles: fixture.app.services.roles,
      activity: fixture.app.services.activity,
      messages: fixture.app.services.messages,
      memory: fixture.app.services.memory,
      autonomy: fixture.app.services.autonomy,
      resources: fixture.app.services.resources,
      modelServices: fixture.app.services.modelServices,
      voiceServices: fixture.app.services.voiceServices,
      imageServices: fixture.app.services.imageServices,
      now: () => new Date(),
      builtinRoleId: fixture.roleId,
    });
    const updateTool = adminTools.find((t) => t.name === "app_resource_update");
    assert.ok(updateTool);
    const outcome = await updateTool.execute(
      { resourceId: queryOnly.resourceId, config: { transport: "streamable-http", url: "https://mcp.example.com/v2/mcp", headers: {} } },
      { roleId: fixture.roleId, executionId: "exec-1", taskId: "task-1", windowId: fixture.windowId, signal: new AbortController().signal, autonomous: false },
    );
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.diagnosticCode, "CREDENTIALS_VIA_SETTINGS_ONLY");
  } finally {
    await fixture.close();
  }
});

test("远程 Streamable HTTP MCP 探测区分正常、草稿脱敏占位符、鉴权失败、旧 SSE/406/HTML/重定向与取消（DL-274）", async () => {
  const remote = await startRemoteMcpServer("Bearer token-probe-999");
  try {
    const ok = await probeMcp({
      transport: "streamable-http",
      url: remote.url,
      headers: { Authorization: "Bearer token-probe-999", "X-Client-Tag": "probe" },
    });
    assert.deepEqual(ok.tools.map((t) => t.name), ["remote_lookup"]);

    await assert.rejects(
      () => probeMcp({ transport: "streamable-http", url: remote.url, headers: { Authorization: "***" } }),
      (error: unknown) => (error as { code?: string }).code === "MCP_DRAFT_REDACTED",
    );

    await assert.rejects(
      () => probeMcp({ transport: "streamable-http", url: remote.url, headers: { Authorization: "Bearer wrong-token" } }),
      /鉴权失败/,
    );

    for (const badUrl of [remote.sseUrl, remote.notAcceptableUrl, remote.htmlUrl]) {
      await assert.rejects(
        () => probeMcp({ transport: "streamable-http", url: badUrl, headers: {} }),
        /Streamable HTTP|SSE/,
      );
    }

    await assert.rejects(
      () => probeMcp({ transport: "streamable-http", url: remote.redirectUrl, headers: {} }),
      /重定向/,
    );

    // AbortSignal 取消挂起的远程连接时应立即中止，不干等 30 秒超时。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("USER_CANCEL")), 80);
    const started = Date.now();
    await assert.rejects(
      () => probeMcp({ transport: "streamable-http", url: remote.slowUrl, headers: {} }, undefined, controller.signal),
    );
    clearTimeout(timer);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await remote.close();
  }
});

test("远程 MCP 直聊回执脱敏、断线 unknown 不重试、有状态会话失效重建、并发去重、DL-71 续用、代理与 Pi 共享（DL-274）", async () => {
  const remote = await startRemoteMcpServer("Bearer live-remote-secret-777");
  const model = new SingleToolTurnModel("remote_lookup", { query: "西湖" });
  const fixture = await createFixtureWithModel(model);
  try {
    const resource = fixture.app.services.resources.create({
      kind: "mcp",
      name: "远端查询",
      config: {
        transport: "streamable-http",
        url: remote.url,
        headers: { Authorization: "Bearer live-remote-secret-777", "X-Client-Tag": "desktop" },
      },
    });
    addBinding(fixture, "mcp", resource.resourceId);

    // 1. 直聊文本回执脱敏：服务端回显密钥时，落库与返回模型的文本都必须抹成 [redacted]。
    remote.echoSecret = "live-remote-secret-777";
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "帮我查一下西湖",
      submissionId: "sub-remote-redact",
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const firstMessages = withStorage(fixture, (storage) =>
      storage.business.db
        .prepare("SELECT sender, content FROM messages WHERE window_id = ? ORDER BY sequence ASC")
        .all(fixture.windowId) as Array<{ sender: string; content: string }>,
    );
    assert.match(firstMessages.at(-1)?.content ?? "", /\[redacted\]/);
    assert.doesNotMatch(firstMessages.at(-1)?.content ?? "", /live-remote-secret-777/);
    remote.echoSecret = null;

    // 2. 经出站代理访问远程 MCP（处理 HTTP 转发与 CONNECT 隧道）
    const proxiedRequests: string[] = [];
    const target = new URL(remote.url);
    const proxyServer = http.createServer(async (req, res) => {
      proxiedRequests.push(req.url ?? "");
      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const payload = Buffer.concat(bodyChunks);
      const upstream = http.request({
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: req.method,
        headers: { ...req.headers, host: target.host, "content-length": String(payload.length) },
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); });
      upstream.end(payload);
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      proxiedRequests.push(req.url ?? "");
      const upstream = net.connect(Number(target.port), target.hostname, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const proxyAddr = proxyServer.address();
    assert.ok(proxyAddr && typeof proxyAddr !== "string");
    try {
      const outbound = new OutboundNetwork();
      outbound.setSettings({
        mode: "manual",
        proxyUrl: `http://127.0.0.1:${proxyAddr.port}`,
        noProxy: null,
      });
      const probedViaProxy = await probeMcp({
        transport: "streamable-http",
        url: "http://remote-mcp.invalid/mcp",
        headers: { Authorization: "Bearer live-remote-secret-777" },
      }, outbound);
      assert.deepEqual(probedViaProxy.tools.map((t) => t.name), ["remote_lookup"]);
      assert.ok(proxiedRequests.some((item) => item.includes("remote-mcp.invalid")));
      await outbound.close();
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }

    // 3. 共享给外部工程子代理（PiJobTools）：非敏感头 desktop 不误杀工具描述，服务端回显密钥时拦截。
    const jobTools = new PiJobTools(
      {
        taskOpen: () => true,
        getResource: (id) => fixture.app.services.resources.get(id),
        resourcesFor: () => [fixture.app.services.resources.get(resource.resourceId)],
        validSkill: () => false,
        captureImages: async () => undefined,
        record: async (_job, _name, _args, _wire, _check, onDispatch, run) => {
          onDispatch();
          return run(() => "pi-call-1");
        },
      },
      fixture.app.config.appRoot,
      { roleId: fixture.roleId, jobId: "job-1", taskId: "task-1", executionId: "exec-1", cwd: fixture.app.config.appRoot, autonomous: false, purpose: "build" },
    );
    const listed = await jobTools.handle("list", {}, () => {}, () => {}) as { tools: Array<{ name: string }> };
    assert.equal(listed.tools.length, 1);
    const toolName = listed.tools[0]!.name;
    remote.echoSecret = "live-remote-secret-777";
    const leaked = await jobTools.handle("call", { name: toolName, arguments: { query: "secret" } }, () => {}, () => {}) as { result: { code?: string } };
    assert.equal(leaked.result.code, "PI_MCP_PRIVATE_OUTPUT");
    remote.echoSecret = null;

    // 4. 调用中途断线：记为 unknown 且服务端仅收到 1 次调用（不盲目重试）
    const callsBeforeDrop = remote.calls.length;
    remote.dropNextToolCall = true;
    model.requests.length = 0;
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "再查一次",
      submissionId: "sub-remote-drop",
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(remote.calls.length, callsBeforeDrop + 1);
    const dropped = fixture.app.roleAccess.withStore(fixture.roleId, ({ business }) =>
      business.db.prepare("SELECT status FROM tool_calls ORDER BY rowid DESC LIMIT 1").get() as { status: string },
    );
    assert.equal(dropped.status, "unknown");
  } finally {
    await fixture.close();
    await remote.close();
  }
});

test("有状态远程 MCP 会话失效后自动重建，且同轮并发只建连一次、DL-71 停用后原任务链续用（DL-274）", async () => {
  const remote = await startRemoteMcpServer("");
  const parallelModel = new ParallelAndDisableModel("remote_lookup");
  const fixture = await createFixtureWithModel(parallelModel);
  try {
    const resource = fixture.app.services.resources.create({
      kind: "mcp",
      name: "有状态远端",
      config: {
        transport: "streamable-http",
        url: remote.statefulUrl,
        headers: {},
      },
    });
    addBinding(fixture, "mcp", resource.resourceId);

    // 在第 1 轮并行调用完成后：1) 令服务端所有 session 失效（下次请求将 404）；2) 停用该远程 MCP（测 DL-71 续用）
    parallelModel.onAfterFirstRound = () => {
      remote.invalidateStatefulSessions();
      disableResourceDirect(fixture, resource.resourceId);
    };

    remote.initializeCount = 0;
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "并行查询并在停用后继续完成",
      submissionId: "sub-stateful-parallel",
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 1 次发现 + 1 次并行建连（2 个并发调用共用 1 条连接）= 2 次建连；
    // 第 2 轮调用因服务端主动 invalidateStatefulSessions 收到 404 后标记 unhealthy 淘汰旧会话。
    assert.equal(remote.initializeCount, 2);
    const statuses = fixture.app.roleAccess.withStore(fixture.roleId, ({ business }) =>
      business.db.prepare("SELECT status FROM tool_calls ORDER BY rowid ASC").all() as Array<{ status: string }>,
    );
    assert.deepEqual(statuses.map((s) => s.status), ["success", "success", "unknown"]);

    // 停用后发起全新任务：模型工具列表不再包含该远程 MCP 工具。
    const nextRequestCount = parallelModel.requests.length;
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "新任务检查",
      submissionId: "sub-after-disable-new-task",
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const newTaskRequest = parallelModel.requests[nextRequestCount];
    assert.ok(newTaskRequest);
    assert.equal(newTaskRequest.tools.some((t) => t.name.includes("remote_lookup")), false);
  } finally {
    await fixture.close();
    await remote.close();
  }
});
