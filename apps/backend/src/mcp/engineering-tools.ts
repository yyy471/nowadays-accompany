import { z } from "zod";
import type { ConversationTool } from "../domain/conversation.js";
import { extIdSchema } from "../application/extensions/extension-files.js";
import { AppError } from "../domain/errors.js";

const request = {
  executorId: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).optional(),
  prompt: z.string().trim().min(1).max(64000),
};
const jobId = z.string().min(1).max(128);
const start = z.strictObject({ extId: extIdSchema, ...request,
  acceptance: z.array(z.string().trim().min(1).max(500)).max(24).optional() });
const resume = z.strictObject({ jobId, ...request, purpose: z.enum(["review", "revise"]).optional(), reviewJobId: jobId.optional() });
const lookup = z.strictObject({ jobId });
export type EngineeringRequest = z.output<typeof start> | z.output<typeof resume>;

export function parseEngineeringRequest(action: "start" | "continue", args: unknown): EngineeringRequest {
  const result = (action === "start" ? start : resume).safeParse(args);
  if (!result.success) throw new AppError(400, "ENGINEERING_ARGUMENTS_INVALID", "请核对工程目标、验收项、执行器与来源轮次");
  return result.data;
}

export function engineeringToolSpecs(executors: string[], defaultExecutorId: string, canStart: boolean) {
  const available = "可用执行器 " + executors.join("、") + "。默认执行器 " + defaultExecutorId + "。";
  const spec = (action: string, description: string, schema: z.ZodObject, read = false) => {
    const { $schema, ...inputSchema } = z.toJSONSchema(schema);
    return { name: "engineering_task_" + action, description, inputSchema, source: "mcp" as const,
      effect: read ? "read" as const : "action" as const };
  };
  return [
    ...(canStart ? [
      spec("start", "委派一轮扩展开发，传 extId、需求、可选验收项和执行器。先返回 jobId，等待工程回执后再验收和决定是否发布。" + available, start),
      spec("continue", "指定原编写轮 jobId 继续。review 独立只读审查，revise 修订，可附同版 reviewJobId。默认沿用原执行器。每次建立新工程。" + available, resume),
    ] : []),
    spec("status", "查询指定工程的进度，终态会主动回传，无需轮询。", lookup, true),
    spec("result", "核对指定工程的执行结果、测试状态与草稿版本。", lookup, true),
    spec("cancel", "取消单个后台工程并停止其进程。", lookup),
  ];
}

// 恢复旧请求时只映射内置名称。旧派工始终指定 Pi，不随新的默认项改派。
export function legacyEngineeringTool(tools: Map<string, ConversationTool>, name: string): ConversationTool | undefined {
  if (!/^pi_task_(start|status|result|cancel)$/.test(name)) return;
  const target = tools.get(name.replace(/^pi_/, "engineering_"));
  if (!target || target.source !== "mcp") return;
  if (name !== "pi_task_start") return target;
  return { ...target, execute: (args, context) => target.execute({ ...args, executorId: "pi" }, context) };
}
