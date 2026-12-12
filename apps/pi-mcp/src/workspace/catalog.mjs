import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { workspaceTools } from "./tools.mjs";
import { sharedToolCatalog } from "../extensions/shared-tools.mjs";

// 测试只能修改一次性副本。拒绝链接、特殊文件和过大的输入，避免复制时离开工程根。
async function isolatedTest(job, sdk, params) {
  const copy = await fs.mkdtemp(path.join(job.agentDir, "test-"));
  try {
    let bytes = 0, count = 0;
    await fs.cp(job.cwd, copy, { recursive: true, filter: async file => {
      const stat = await fs.lstat(file);
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw Error("PI_WORKSPACE_PATH_DENIED");
      if (++count > 10000 || (bytes += stat.size) > 128 * 1024 * 1024) throw Error("ENGINEERING_DRAFT_LIMIT");
      return true;
    } });
    const tools = await workspaceTools(copy, sdk);
    return await tools.find(t => t.name === "draft_test").execute(...params);
  } finally { await fs.rm(copy, { force: true, recursive: true, maxRetries: 3 }); }
}

// 调用标识绑定参数，失败或断线也保留原 Promise，绝不重新派发。串行化避免写入与测试副本交叉。
function guard(tools, observe) {
  const calls = new Map();
  let queue = Promise.resolve();
  for (const tool of tools) {
    const execute = tool.execute;
    tool.execute = async (id, args, ...rest) => {
      if (!id) throw Error("ENGINEERING_CALL_ID_REQUIRED");
      const hash = createHash("sha256").update(JSON.stringify([tool.name, args])).digest("hex");
      const prior = calls.get(id);
      if (prior) {
        if (prior.hash !== hash) throw Error("ENGINEERING_CALL_CONFLICT");
        return prior.pending;
      }
      if (calls.size >= 256) throw Error("ENGINEERING_CALL_LIMIT");
      const pending = queue.then(async () => {
        rest[0]?.throwIfAborted();
        const start = performance.now();
        const event = { toolCallId: id, toolName: tool.name };
        observe({ ...event, type: "tool_execution_start", args });
        let result;
        try {
          result = await execute(id, args, ...rest);
          return result;
        } finally {
          observe({ ...event, type: "tool_execution_end", result, isError: !result || result.isError,
            durationMs: performance.now() - start });
        }
      });
      calls.set(id, { hash, pending });
      queue = pending.then(() => undefined, () => undefined);
      return pending;
    };
  }
  return { tools, drain: () => queue };
}

export async function catalog(job, sdk, observe = () => {}) {
  const tools = await workspaceTools(job.cwd, sdk);
  if (job.purpose === "review") return { ...guard([tools[0]], observe), instructions: "" };
  tools.find(t => t.name === "draft_test").execute = (...params) => isolatedTest(job, sdk, params);
  const { tools: shared, instructions } = await sharedToolCatalog(job);
  for (const tool of shared) {
    if (tools.some(t => t.name === tool.name) || /^(?:pi_task_|engineering_task_|app_|admin_|ext_|extension_|desktop_|bash$|powershell$)/i.test(tool.name))
      throw Error("ENGINEERING_TOOL_DENIED");
    tools.push(tool);
  }
  return { ...guard(tools, observe), instructions };
}

// 只读审查不承接任何可写工具，同时核对工程内容以捕捉并发变动。
export async function fingerprint(root) {
  const hash = createHash("sha256");
  let bytes = 0, count = 0;
  async function visit(directory) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name);
      const stat = await fs.lstat(file);
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw Error("PI_WORKSPACE_PATH_DENIED");
      if (++count > 10000 || (bytes += stat.size) > 128 * 1024 * 1024) throw Error("ENGINEERING_DRAFT_LIMIT");
      hash.update(JSON.stringify([path.relative(root, file), stat.isDirectory() ? null : stat.size]));
      if (stat.isDirectory()) await visit(file);
      else hash.update(await fs.readFile(file));
    }
  }
  await visit(root);
  return hash.digest("hex");
}
