import type { BackgroundToolSettlement, ConversationTool, ConversationToolOutcome, ToolCheckKind } from "../../domain/conversation.js";
import { ToolResultNotFoundError } from "../../domain/errors.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import type { RoleStore } from "../../storage/role/role-store.js";

type Args = Record<string, unknown>;
type Flag = ConversationTool["requiresTask"];

export function legacyMcpTool(tools: Iterable<ConversationTool>, name: string): ConversationTool | undefined {
  const matches = [...tools].filter(tool => tool.source === "mcp" && tool.legacyMcpName === name);
  return matches.length === 1 ? matches[0] : undefined;
}

function enabled(flag: Flag, args: Args): boolean {
  return typeof flag === "function" ? flag(args) : flag === true;
}

/** 同一入口可按动作读写。外部调用始终关联任务并保存独立回执。 */
export function toolDispatchPolicy(tool: ConversationTool, args: Args) {
  const recorded = tool.source === "mcp" || enabled(tool.recorded, args);
  const modifies = enabled(tool.requiresTask, args);
  const effect = tool.effectFor?.(args) ?? tool.effect;
  const kinds = toolCheckKinds(tool, args, effect);
  return {
    effect,
    kinds,
    recorded,
    delivers: enabled(tool.delivers, args),
    requiresTask: recorded || modifies,
    readOnly: effect === "read" || (!modifies && (kinds.includes("readback") ||
      (tool.source === "admin" && kinds.includes("probe")))),
    countsAsProgress: recorded || enabled(tool.countsAsProgress, args),
  };
}

/** 只说明回执可用于哪类核验。具体目标、版本、状态仍由任务验收逻辑比对。 */
function toolCheckKinds(tool: ConversationTool, args: Args, effect: ConversationTool["effect"]): readonly ToolCheckKind[] {
  if (typeof tool.checkKinds === "function") return tool.checkKinds(args);
  if (tool.checkKinds) return tool.checkKinds;
  if (tool.source === "task" || tool.source === "state") return [];
  if (effect === "read") return ["readback", "result"];
  if (tool.source === "extension") return ["probe", "result"];
  return ["result"];
}

/** 重试只读原始回执。已登记但无结果的调用由调用方决定等待或核查，不能当作未执行。 */
export function readToolOutcome(business: RoleStore, roleId: string, toolCallId: string): ConversationToolOutcome | null {
  try {
    const saved = business.getToolResult(roleId, toolCallId);
    return {
      status: saved.status, rawResponse: saved.rawResponse, adaptedResult: saved.adaptedResult,
      ...(saved.diagnosticCode === null ? {} : { diagnosticCode: saved.diagnosticCode }),
      ...(saved.error === null ? {} : { error: saved.error }),
    };
  } catch (error) {
    if (error instanceof ToolResultNotFoundError) return null;
    throw error;
  }
}

/** 回执、计量和流事件原子提交。后台与工程代理传入各自借用的同一角色连接。 */
export function settleToolCall(
  business: RoleStore, store: ConversationStore,
  input: Omit<BackgroundToolSettlement, "toolName">,
  now: string, background = false,
): boolean {
  const { roleId, taskId, executionId, toolCallId, windowId, purpose, counted, committed, outcome } = input;
  return business.db.transaction(() => {
    const { duplicate } = business.saveToolResult({
      roleId, toolCallId, status: outcome.status, now,
      ...(outcome.rawResponse === undefined ? {} : { rawResponse: outcome.rawResponse }),
      ...(outcome.adaptedResult === undefined ? {} : { adaptedResult: outcome.adaptedResult }),
      ...(outcome.diagnosticCode === undefined ? {} : { diagnosticCode: outcome.diagnosticCode }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
    if (committed) store.recordToolMetering({ executionId, taskId, toolCallId, purpose, counted, now });
    if (!duplicate && windowId !== null) store.appendStreamEvent({
      windowId, executionId, type: "tool_result_saved",
      payload: { executionId, toolCallId, status: outcome.status, ...(background && { background: true }) }, now,
    });
    return !duplicate;
  })();
}
