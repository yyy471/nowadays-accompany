import { isIncompleteCompletion, type ModelPort, type ModelRequest, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage } from "../../domain/token-usage.js";
import type { ModelCallClaim } from "./model-maintenance.js";

/** 领取后才创建模型。释放覆盖工厂、读流、结果校验和用量结算中任一环节的异常。 */
export async function withModelClaim<T>(
  claim: ModelCallClaim,
  denied: () => Error,
  run: () => Promise<T>,
): Promise<T> {
  if (!claim.admitted) throw denied();
  try {
    return await run();
  } finally {
    claim.release();
  }
}

/** 隔离的纯文本请求不接受工具或半份正文。保留失败前已经收到的累计用量。 */
export async function collectModelText(
  port: ModelPort,
  request: ModelRequest,
  options: {
    incomplete: (stopReason?: string) => Error;
    unexpectedTool?: () => Error;
    cancelled?: () => Error;
    onUsage: (usage: ModelUsage) => void;
  },
): Promise<string> {
  let text = "";
  let complete = false;
  let usage: ModelUsage | null = null;
  const check = () => {
    if (request.signal?.aborted) throw options.cancelled?.() ?? request.signal.reason;
  };
  check();
  for await (const event of port.stream(request)) {
    if (event.type === "usage") {
      usage = mergeModelUsage(usage, event);
      options.onUsage(usage);
    }
    check();
    if (event.type === "usage") continue;
    if (event.type === "tool_call") throw options.unexpectedTool?.() ?? options.incomplete();
    if (complete) throw options.incomplete();
    if (event.type === "text_delta") text += event.text;
    if (event.type === "completed") {
      if (isIncompleteCompletion(event) || !["stop", "completed", "end_turn", "stop_sequence"].includes(event.stopReason.toLowerCase())) {
        throw options.incomplete(event.stopReason);
      }
      complete = true;
    }
  }
  check();
  if (!complete || !text.trim()) throw options.incomplete();
  return text.trim();
}
