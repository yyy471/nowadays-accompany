import { z } from "zod";
import path from "node:path";
import { isRemoteMcpConfig, managedBrowserCommand, managedPiCommand, type McpConfig } from "../domain/resource.js";
import { outboundFetch } from "../model/outbound-fetch.js";
import type { OutboundNetwork } from "../model/outbound-network.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

export { managedPiCommand };

export function resolvePiEntry(root = process.env.NOWADAYS_PI_MCP_ROOT): string {
  return path.resolve(root || path.resolve(import.meta.dirname, "../../../pi-mcp"), "src", "server.mjs");
}

export type McpServerConfig = McpConfig;

/** 目录发现只借用本轮的取消信号，新建的临时连接须及时登记回收。 */
export interface McpDiscoveryContext {
  signal: AbortSignal;
  registerCleanup(close: () => Promise<void>): void;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
  readOnlyHint?: boolean;
}

export interface McpToolCallResult {
  isError: boolean;
  content: unknown;
  structuredContent?: unknown;
}

const piTerminal = z.object({
  method: z.literal("notifications/nowadays/pi-terminal"),
  params: z.object({ jobId: z.uuid(), state: z.enum(["completed","failed","cancelled","timed_out"]), summary: z.string().max(1200) }),
});
export type PiReceipt = z.infer<typeof piTerminal>["params"];
const engineeringTerminal = z.object({
  method: z.literal("notifications/nowadays/engineering-terminal"),
  params: piTerminal.shape.params.extend({
    sequence: z.literal(1).optional(),
    nonce: z.uuid(), verification: z.enum(["not_run", "passed", "failed", "unknown"]).optional(),
    checks: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), state: z.enum(["passed", "failed", "unknown"]),
      environment: z.string().min(1).max(128) })).max(256).optional(),
    sessionId: z.uuid().optional(),
  }),
});
export type EngineeringReceipt = z.infer<typeof engineeringTerminal>["params"];
export const engineeringSnapshot = z.union([
  z.object({ jobId: z.uuid(), nonce: z.uuid(), sequence: z.literal(0), state: z.literal("running") }),
  engineeringTerminal.shape.params.extend({ sequence: z.literal(1) }),
]);

export class McpToolClient {
  private closed = false;
  private unhealthy = false;

  private constructor(
    private readonly client: Client,
    private readonly remote: {
      terminateSession?: () => Promise<void>;
      sessionId?: () => string | undefined;
    } | null = null,
  ) {}

  static async connect(
    config: McpServerConfig,
    options: { isolatedEnv?: boolean; cwd?: string; timeoutMs?: number; signal?: AbortSignal; outbound?: OutboundNetwork; onClose?: () => void; onPiTerminal?: (receipt: PiReceipt) => void;
      onEngineeringTerminal?: (receipt: EngineeringReceipt) => void } = {},
  ): Promise<McpToolClient> {
    options.signal?.throwIfAborted();
    if (!isRemoteMcpConfig(config) && config.command.trim().toLowerCase() === managedBrowserCommand) {
      throw new Error("BROWSER_MANAGED_ONLY");
    }
    const client = new (await import("@modelcontextprotocol/sdk/client/index.js")).Client(
      { name: "nowadays-backend", version: "0.1.0" },
      { capabilities: {} },
    );
    let transport;
    let remoteHandle: { terminateSession: () => Promise<void>; sessionId: () => string | undefined } | null = null;
    if (isRemoteMcpConfig(config)) {
      const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      options.signal?.throwIfAborted();
      const customFetch: FetchLike = (input, init) =>
        outboundFetch(typeof input === "string" ? input : input.toString(), init, options.outbound);
      const httpTransport = new StreamableHTTPClientTransport(new URL(config.url), {
        fetch: customFetch,
        ...(Object.keys(config.headers).length ? { requestInit: { headers: { ...config.headers } } } : {}),
        // 按 DL-274 采用按需短连接，不静默重试长连重放。
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1,
        },
      });
      transport = httpTransport;
      remoteHandle = {
        terminateSession: () => httpTransport.terminateSession(),
        sessionId: () => httpTransport.sessionId,
      };
    } else {
      // MCP SDK 模块仅在真正连接工具服务时按需加载，避免拖慢后端冷启动（410 R2-12）。
      const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
      const pi = config.command === managedPiCommand;
      options.signal?.throwIfAborted();
      const stdio = new StdioClientTransport({
        command: pi ? process.execPath : config.command,
        args: pi ? [resolvePiEntry()] : config.args,
        cwd: options.cwd ?? process.cwd(),
        env: pi ? { PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
          ...(process.platform === "win32" && { PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }),
        } : config.env,
        stderr: "pipe",
      });
      stdio.stderr?.on("data", () => {});
      if (pi && (options.onPiTerminal || options.onEngineeringTerminal)) {
        if (options.onPiTerminal) client.setNotificationHandler(piTerminal, event => options.onPiTerminal!(event.params));
        if (options.onEngineeringTerminal) client.setNotificationHandler(engineeringTerminal, event => options.onEngineeringTerminal!(event.params));
        client.onerror = error => console.error("PI_STDIO_PROTOCOL_ERROR", error.message);
      }
      transport = stdio;
    }
    const wrapper = new McpToolClient(client, remoteHandle);
    if (remoteHandle) {
      const prevError = client.onerror;
      client.onerror = (error) => {
        wrapper.unhealthy = true;
        prevError?.(error);
      };
    }
    if (options.onClose) client.onclose = options.onClose;
    const connectControl = createTimedSignal(options.timeoutMs ?? 15_000, options.signal, "MCP_CONNECT_TIMEOUT");
    try {
      await client.connect(transport, { signal: connectControl.signal });
      options.signal?.throwIfAborted();
    } catch (error) {
      await client.close().catch(() => {});
      throw connectControl.translateError(error);
    } finally {
      connectControl.cleanup();
    }
    return wrapper;
  }

  get serverName() { return this.client.getServerVersion()?.name; }
  get serverVersion() { return this.client.getServerVersion()?.version; }

  get connected(): boolean {
    return !this.closed && !this.unhealthy && this.client.transport !== undefined;
  }

  async listTools(options: { signal?: AbortSignal } = {}): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    const deadline = Date.now() + 30_000;
    do {
      const remaining = Math.max(1, deadline - Date.now());
      const control = createTimedSignal(remaining, options.signal, "MCP_LIST_TIMEOUT");
      let result;
      try {
        result = await this.client.listTools(cursor ? { cursor } : {}, {
          timeout: remaining,
          signal: control.signal,
        });
      } catch (error) {
        if (this.remote) this.unhealthy = true;
        throw control.translateError(error);
      } finally {
        control.cleanup();
      }
      tools.push(...result.tools.map(tool => ({
        name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema,
        ...(tool.annotations?.readOnlyHint === undefined ? {} : { readOnlyHint: tool.annotations.readOnlyHint }),
      })));
      cursor = result.nextCursor;
      if (cursor) {
        if (cursors.has(cursor) || Date.now() >= deadline) throw new Error("MCP_LIST_INCOMPLETE");
        cursors.add(cursor);
      }
    } while (cursor);
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; meta?: Record<string, unknown>; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const control = createTimedSignal(timeoutMs, options.signal, "MCP_TOOL_TIMEOUT");
    try {
      const result = await this.client.callTool(
        { name, arguments: args, ...(options.meta && { _meta: options.meta }) },
        undefined,
        { timeout: timeoutMs, signal: control.signal },
      );
      return {
        isError: result.isError === true,
        content: result.content,
        ...(result.structuredContent === undefined
          ? {}
          : { structuredContent: result.structuredContent }),
      };
    } catch (error) {
      // 远程 HTTP 传输报错（断线、超时或服务端 session 丢失）后立即标记失活，促使连接池重建会话。
      if (this.remote) this.unhealthy = true;
      throw control.translateError(error);
    } finally {
      control.cleanup();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.remote && !this.unhealthy && this.remote.sessionId?.()) {
      await withTimeout(this.remote.terminateSession?.() ?? Promise.resolve(), 1_500, "MCP_SESSION_CLOSE_TIMEOUT").catch(() => {});
    }
    await this.client.close();
  }
}

function createTimedSignal(timeoutMs: number, external: AbortSignal | undefined, timeoutCode: string) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(timeoutCode));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
    translateError(error: unknown): unknown {
      if (timedOut) return new Error(timeoutCode);
      if (error instanceof Error && /request timed out/i.test(error.message)) {
        return new Error(timeoutCode);
      }
      return error;
    },
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  code: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(code));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
