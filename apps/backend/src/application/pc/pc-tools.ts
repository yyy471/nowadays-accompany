import type { ConversationTool, ConversationToolOutcome } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import { failedOutcome, TOOL_RESULT_LIMIT, truncateValue } from "../../domain/tool-outcome.js";
import { invokePc, pcCatalog, pcEffect, preparePcCall } from "../../mcp/pc/server.js";
import type { PcPermissions } from "./pc-permissions.js";

function adapt(content: unknown[]): ConversationToolOutcome {
  const first = content[0] as { type?: string; text?: string } | undefined;
  if (first?.type !== "text" || typeof first.text !== "string") throw new Error("PC_RECEIPT_INVALID");
  // 标准图片块交给统一图片回执处理，避免把原图或其 base64 写入普通工具记录。
  if (content.length > 1) return { status: "success", rawResponse: { content } };
  return { status: "success", adaptedResult: truncateValue(JSON.parse(first.text), TOOL_RESULT_LIMIT) };
}

export function pcToolsForWindow(
  permissions: Pick<PcPermissions, "enabled" | "run">, appRoot: string, roleId: string, windowId: string,
): ConversationTool[] {
  if (!permissions.enabled(roleId)) return [];
  return pcCatalog.map(({ name, description, inputSchema, readOnlyHint }) => ({
    name, description, inputSchema, source: "mcp", directOnly: true,
    effect: readOnlyHint ? "read" : "action", effectFor: args => pcEffect(name, args),
    async execute(args, context) {
      if (context.roleId !== roleId || context.windowId !== windowId || context.autonomous)
        return failedOutcome("PC_DESKTOP_ONLY", "请在原桌面直聊中办理。");
      let dispatched = false;
      try {
        const call = preparePcCall(name, args);
        return await permissions.run({
          ...context, name, action: call.action, ...(call.command && { command: call.command }),
        }, async ({ workspaceDir, signal, check, inputClock }) => {
          const result = await invokePc(call, {
            appRoot, workspaceDir, signal, inputClock, visionSupported: context.visionSupported === true,
            checkDispatch: check,
            onDispatch: () => {
              check();
              context.onDispatch?.();
              dispatched = true;
            },
          });
          return adapt(result.content);
        });
      } catch (error) {
        const known = error instanceof AppError && error.code.startsWith("PC_");
        const result = known ? failedOutcome(error.code, error.message)
          : failedOutcome("PC_OPERATION_FAILED", "电脑操作未完成，请检查路径、权限和目标当前状态。");
        if (known && error.code === "PC_COMMAND_FAILED") {
          result.adaptedResult = truncateValue({ ...result.adaptedResult as object, output: error.details }, TOOL_RESULT_LIMIT);
        } else if (dispatched && pcEffect(name, args) === "action" && !(known && error.code === "PC_MOVE_FAILED")) {
          result.status = "unknown";
        }
        return result;
      }
    },
  }));
}
