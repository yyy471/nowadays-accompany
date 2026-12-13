import path from "node:path";
import { createHash } from "node:crypto";
import { createStepWriter } from "../worker-helpers.mjs";

const MAX_STEPS = 50;
const MAX_TAIL = 240;
function stepTarget(tool, args) {
  const input = args && typeof args === "object" ? args : {};
  const value = tool === "write" || tool === "edit" || tool === "read" ? input.path
    : tool === "draft_test" ? input.file
    : tool === "powershell" || tool === "bash" ? input.command : undefined;
  return typeof value === "string" ? value : "";
}

function stepTail(content, scrub) {
  const text = Array.isArray(content)
    ? content.map(part => typeof part?.text === "string" ? part.text : "").join("")
    : typeof content === "string" ? content : "";
  const scrubbed = scrub(text);
  return scrubbed.length > MAX_TAIL ? scrubbed.slice(-MAX_TAIL) : scrubbed;
}

export function createRecorder({ cwd, jobId }, scrub) {
  const checks = new Map();
  const steps = [];
  let diagnostics = [];
  const startedSteps = new Map();
  // 步骤日志放在草稿目录上一级，避免进入扩展发布文件；仅在目录确属本工程时落盘。
  const stepLogPath = jobId && path.basename(path.dirname(cwd)) === jobId
    ? path.join(path.dirname(cwd), "steps.json") : null;
  const stepWriter = createStepWriter(stepLogPath,
    () => JSON.stringify({ jobId, updatedAt: new Date().toISOString(), steps: [...steps], diagnostics }));
  function observe(event) {
    if (event.type === "tool_execution_start") {
      const target = stepTarget(event.toolName, event.args);
      // 工程目录每轮不同，检查项只按规范化的草稿相对路径标识，回执不携带原路径。
      const key = path.relative(cwd, path.resolve(cwd, target)).split(path.sep).join("/");
      startedSteps.set(event.toolCallId, { tool: event.toolName, target: scrub(target).slice(0, 160),
        key: process.platform === "win32" ? key.toLowerCase() : key });
      return;
    }
    if (event.type !== "tool_execution_end") return;
    const start = startedSteps.get(event.toolCallId);
    startedSteps.delete(event.toolCallId);
    const tail = stepTail(event.result?.content, scrub);
    if (event.toolName === "draft_test") {
      checks.set(start?.key ?? event.toolCallId, event.isError || event.result?.details?.exitCode !== 0 ? "failed" : "passed");
    } else if (event.toolName !== "read" && event.toolName !== "skill_read") {
      for (const [key, state] of checks) if (state === "passed") checks.set(key, "unknown");
    }
    steps.push({
      at: new Date().toISOString(),
      tool: typeof event.toolName === "string" ? event.toolName : start?.tool,
      ...(start?.target ? { target: start.target } : {}),
      isError: Boolean(event.isError || (event.toolName === "draft_test" && event.result?.details?.exitCode !== 0)),
      ...(typeof event.durationMs === "number" ? { durationMs: Math.round(event.durationMs) } : {}),
      ...(typeof event.result?.details?.exitCode === "number" ? { exitCode: event.result.details.exitCode } : {}),
      ...(tail ? { tail } : {}),
    });
    if (steps.length > MAX_STEPS) steps.splice(0, steps.length - MAX_STEPS);
    stepWriter.schedule();
  }
  function diagnose(codes) {
    if (Array.isArray(codes)) diagnostics = codes.filter(code => typeof code === "string" && /^ENGINEERING_[A-Z_]{1,80}$/.test(code)).slice(0, 12);
  }
  return { observe, diagnose, flush: stepWriter.flush, get checks() {
    return Array.from(checks, ([file, state]) => ({
      key: createHash("sha256").update(file).digest("hex"), state,
      environment: `draft-test-v1/${process.version}/${process.platform}/${process.arch}`,
    }));
  }, get verification() {
    const states = new Set(checks.values());
    return ["failed", "unknown", "passed"].find(state => states.has(state)) ?? "not_run";
  } };
}
