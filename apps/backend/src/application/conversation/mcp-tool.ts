import type { ConversationTool, ConversationToolOutcome } from "../../domain/conversation.js";
import { AppError, AutonomyBudgetExhaustedError } from "../../domain/errors.js";
import { failedOutcome, safeMessage, TOOL_RESULT_LIMIT, truncateText } from "../../domain/tool-outcome.js";
import { DEFAULT_WEB_PAGE_CHARS, extractMcpWebFragments, type WebReadingRequest } from "../../domain/web-reading.js";
import type { RolePaths } from "../../infra/backend-paths.js";
import { browserTools } from "../../mcp/browser/tools.js";
import type { McpToolCallResult, McpToolClient, McpToolInfo } from "../../mcp/client.js";
import { invokeMcpTool, maskMcpPrivateText, maskMcpPrivateValue, mcpToolName } from "../../mcp/tool-catalog.js";
import type { ManagedBrowser } from "../resources/managed-browser.js";
import { captureToolImages } from "./tool-image-receipt.js";

type Args = Record<string, unknown>;
type Start = () => string | undefined;

interface McpInvocation {
  call(args: Args, start: Start, checkDispatch?: () => void): Promise<McpToolCallResult>;
  privateValues?: string[];
  release?(): void;
  webReading?(result: McpToolCallResult, args: Args): WebReadingRequest;
  failure?(error: AppError, dispatched: boolean): ConversationToolOutcome | undefined;
}

interface ConnectionPool {
  acquire(signal: AbortSignal): Promise<{ client: McpToolClient; privateValues: string[]; release(): void }>;
}

export function externalMcpTool(paths: RolePaths, info: McpToolInfo & { original: string }, pool: ConnectionPool) {
  return mcpTool(paths, info, async signal => {
    const { client, privateValues, release } = await pool.acquire(signal);
    return { privateValues, release, call: (args, start) => invokeMcpTool(client, info.original, args, start) };
  });
}

function browserReading(result: McpToolCallResult, args: Args): WebReadingRequest {
  const { title, elements } = result.structuredContent as { title: string; elements: string[] };
  return {
    kind: "web_reading", snapshot: { title, elements },
    request: { offset: Number(args.offset ?? 0), maxChars: Number(args.maxChars ?? DEFAULT_WEB_PAGE_CHARS) },
  };
}

export function browserMcpTools(paths: RolePaths, resourceId: string, browser: Pick<ManagedBrowser, "call">): ConversationTool[] {
  return browserTools.map(spec => {
    const info = { ...spec, name: mcpToolName(resourceId, spec.name) };
    const tool = mcpTool(paths, info, () => ({
      call: (args, start, check) => browser.call(paths.roleId, spec.name, args, start, check),
      ...(spec.name === "browser_read" && { webReading: browserReading }),
      failure(error, dispatched) {
        if (!error.code.startsWith("BROWSER_")) return;
        const outcome = failedOutcome(error.code, error.message);
        return dispatched && error.code === "BROWSER_ACTION_UNCONFIRMED" ? { ...outcome, status: "unknown" } : outcome;
      },
    }));
    if (spec.name === "browser_tabs") {
      // 标签列表是文本回执，不能承诺可按对象顶层字段回读。
      tool.checkKinds = ["result"];
      tool.effectFor = args => args.action === undefined || args.action === "list" ? "read" : "action";
    }
    return tool;
  });
}

/** 在目录注册时绑定具体调用方式。派发、计量、图像与回执处理对所有 MCP 工具一致。 */
function mcpTool(
  paths: RolePaths,
  info: McpToolInfo,
  bind: (signal: AbortSignal) => McpInvocation | Promise<McpInvocation>,
): ConversationTool {
  return {
    name: info.name,
    source: "mcp",
    ...(info.readOnlyHint === undefined ? {} : { effect: info.readOnlyHint ? "read" as const : "action" as const }),
    description: info.description,
    inputSchema:
      info.inputSchema !== null &&
      typeof info.inputSchema === "object" &&
      !Array.isArray(info.inputSchema)
        ? (info.inputSchema as Record<string, unknown>)
        : { type: "object" },
    async execute(args, context) {
      if (context.roleId !== paths.roleId) return failedOutcome("TURN_CATALOG_ROLE_MISMATCH", "任务工具目录不属于当前角色");
      if (context.signal.aborted) {
        return failedOutcome("EXECUTION_SUPERSEDED", "执行已被替代");
      }
      let invocation: McpInvocation | undefined;
      let privateValues: string[] = [];
      let dispatched = false;
      try {
        invocation = await bind(context.signal);
        privateValues = invocation.privateValues ?? [];
        const start = () => {
          context.checkDispatch?.();
          context.onDispatch?.();
          dispatched = true;
          return context.toolCallId;
        };
        const result = await invocation.call(args, start, context.checkDispatch);
        const receipt = await captureToolImages(paths, result, !result.isError, privateValues);
        if (receipt) return {
          status: result.isError ? "failed" : "success",
          adaptedResult: receipt,
          ...(result.isError && { diagnosticCode: "MCP_TOOL_ERROR", error: { message: "MCP 工具返回错误" } }),
        };
        const safeResult = privateValues.length ? maskMcpPrivateValue(result, privateValues) : result;
        const web = extractMcpWebFragments(safeResult);
        if (safeResult.isError) {
          return {
            status: "failed",
            rawResponse: safeResult,
            adaptedResult: truncateText(adaptMcpContent(safeResult.content, safeResult.structuredContent), TOOL_RESULT_LIMIT),
            diagnosticCode: "MCP_TOOL_ERROR",
            error: { message: "MCP 工具返回错误" },
          };
        }
        return {
          status: "success",
          rawResponse: safeResult,
          adaptedResult: web.length > 0
            ? invocation.webReading?.(safeResult, args) ?? { kind: "web_reading", request: { offset: 0 } } satisfies WebReadingRequest
            : truncateText(adaptMcpContent(safeResult.content, safeResult.structuredContent), TOOL_RESULT_LIMIT),
        };
      } catch (error) {
        if (
          error instanceof AutonomyBudgetExhaustedError ||
          (error instanceof AppError &&
            (error.code === "TASK_ENDED" ||
              error.code === "EXECUTION_SUPERSEDED"))
        ) {
          throw error;
        }
        if (error instanceof AppError) {
          const failure = invocation?.failure?.(error, dispatched);
          if (failure) return failure;
          if (error.code === "MCP_CHAIN_CLOSED") context.checkDispatch?.();
          if (error.code === "MCP_CHAIN_CLOSED" || error.code === "MCP_CONFIG_INVALID") {
            return failedOutcome(error.code, error.message);
          }
        }
        if (!dispatched) {
          if (context.signal.aborted) return failedOutcome("EXECUTION_SUPERSEDED", "执行已被替代");
          return failedOutcome("MCP_CONNECTION_FAILED", "MCP 工具尚未派发，请检查连接");
        }
        const code =
          error instanceof Error && (error.message.includes("TIMEOUT") || /request timed out/i.test(error.message))
            ? "MCP_TOOL_TIMEOUT"
            : "MCP_TOOL_OUTCOME_UNKNOWN";
        return {
          status: "unknown",
          adaptedResult: {
            error: code,
            message: "MCP 调用未能确认结果，不能当作成功或未执行",
          },
          diagnosticCode: code,
          error: { message: maskMcpPrivateText(safeMessage(error, "MCP 调用失败"), privateValues), roleId: paths.roleId },
        };
      } finally {
        invocation?.release?.();
      }
    },
  };
}

function adaptMcpContent(content: unknown, structured: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  }
  if (structured !== undefined) {
    parts.push(JSON.stringify(structured));
  }
  return parts.join("\n");
}
