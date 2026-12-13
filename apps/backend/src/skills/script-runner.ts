import fs from "node:fs";
import path from "node:path";
import type { ConversationToolOutcome } from "../domain/conversation.js";
import { failedOutcome, safeMessage, TOOL_RESULT_LIMIT, truncateValue } from "../domain/tool-outcome.js";
import { runScopedProcess } from "../infra/process-tree.js";

/** 普通角色和工程租约在各自入口完成授权，共用同一脚本进程与结算结果格式。 */
export function runSkillScriptProcess(
  scriptPath: string,
  cwd: string,
  workspaceDir: string,
  scriptArgs: readonly string[],
  timeoutMs: number,
  skillDir: string,
): Promise<ConversationToolOutcome> {
  let skillReal: string;
  let workspaceReal: string;
  try {
    skillReal = fs.realpathSync(skillDir);
    workspaceReal = fs.realpathSync(workspaceDir);
  } catch (error) {
    return Promise.resolve(failedOutcome("SKILL_SCRIPT_SPAWN_FAILED", safeMessage(error, "Skill script startup failed")));
  }
  const within = (parent: string, child: string): boolean => {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  };
  if (within(skillReal, workspaceReal) || within(workspaceReal, skillReal)) {
    return Promise.resolve(failedOutcome("SKILL_WORKSPACE_PATH_CONFLICT", "Skill 目录与工作空间不能重叠"));
  }
  return new Promise<ConversationToolOutcome>((resolve) => {
    const chunks = { out: [] as Buffer[], err: [] as Buffer[] };
    const bytes = { out: 0, err: 0 };
    let truncated = false;
    const append = (target: "out" | "err", chunk: Buffer): void => {
      const count = Math.min(chunk.length, 1_000_000 - bytes[target]);
      if (count < chunk.length) truncated = true;
      if (count) chunks[target].push(chunk.subarray(0, count));
      bytes[target] += count;
    };
    const flags = ["--permission", "--allow-fs-read=" + skillDir,
      "--allow-fs-read=" + workspaceDir, "--allow-fs-write=" + workspaceDir];
    // 已派发脚本按实际退出或自身超时结算，插话不终止脚本，结果归原调用。
    runScopedProcess({
      command: process.execPath,
      args: [...flags, scriptPath, ...scriptArgs],
      cwd,
      env: {
        ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        NOWADAYS_WORKSPACE: workspaceDir,
        NOWADAYS_SKILL_DIR: skillDir,
      },
      timeoutMs,
      timeoutSignal: "SIGKILL",
      unrefTimer: true,
      onOutput: (stream, chunk) => append(stream === "stdout" ? "out" : "err", chunk),
      onError: (error) => resolve(failedOutcome(
        "SKILL_SCRIPT_SPAWN_FAILED",
        safeMessage(error, "Skill 脚本启动失败"),
      )),
      onClose: ({ code, signal, timedOut }) => {
        const output = {
          exitCode: code,
          signal,
          timedOut,
          stdout: Buffer.concat(chunks.out, bytes.out).toString("utf8"),
          stderr: Buffer.concat(chunks.err, bytes.err).toString("utf8"),
          truncated,
        };
        if (timedOut) {
          resolve({
            status: "failed",
            rawResponse: output,
            adaptedResult: truncateValue(output, TOOL_RESULT_LIMIT),
            diagnosticCode: "SKILL_SCRIPT_TIMEOUT",
            error: { message: "Skill 脚本执行超时" },
          });
          return;
        }
        if (code === 0) {
          resolve({
            status: "success",
            rawResponse: output,
            adaptedResult: truncateValue(output, TOOL_RESULT_LIMIT),
          });
          return;
        }
        resolve({
          status: "failed",
          rawResponse: output,
          adaptedResult: truncateValue(output, TOOL_RESULT_LIMIT),
          diagnosticCode: "SKILL_SCRIPT_EXIT",
          error: { message: `Skill 脚本以退出码 ${code} 结束`, exitCode: code },
        });
      },
    });
  });
}
