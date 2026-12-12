import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { openBridge } from "../bridge/index.mjs";
import { modInstructions } from "../extensions/nowadays-mod.mjs";

export function jsonLines(handle) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", count = 0, bytes = 0;
  return function consume(chunk) {
    bytes += chunk?.length ?? 0;
    if (bytes > 32 * 1024 * 1024) throw Error("ENGINEERING_CLI_OUTPUT_LIMIT");
    let data;
    try { data = pending + decoder.decode(chunk, { stream: !!chunk }); }
    catch { throw Error("ENGINEERING_CLI_JSON_INVALID"); }
    const lines = data.split("\n");
    pending = chunk ? lines.pop() : "";
    for (const line of lines) {
      if (!line.trim()) continue;
      if (++count > 8192 || line.length > 2_097_152) throw Error("ENGINEERING_CLI_OUTPUT_LIMIT");
      let event;
      try { event = JSON.parse(line); }
      catch { throw Error("ENGINEERING_CLI_JSON_INVALID"); }
      if (typeof event?.type !== "string") throw Error("ENGINEERING_CLI_JSON_INVALID");
      handle(event);
    }
    if (pending.length > 2_097_152) throw Error("ENGINEERING_CLI_OUTPUT_LIMIT");
  };
}

export function runCommand({ command, args, cwd, env, prompt, parser }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const feed = jsonLines(parser.receive);
    let failure, stderrSize = 0;
    function fail(error) {
      if (failure) return;
      failure = error;
      child.kill("SIGKILL");
    }
    const idle = setTimeout(() => fail(Error("ENGINEERING_CLI_IDLE_TIMEOUT")), 180000);
    child.stdout.on("data", chunk => {
      if (failure) return;
      idle.refresh();
      try { feed(chunk); } catch (error) { fail(error); }
    });
    child.stderr.on("data", chunk => {
      if ((stderrSize += chunk.length) > 1024 * 1024) fail(Error("ENGINEERING_CLI_STDERR_LIMIT"));
    });
    child.once("error", () => fail(Error("ENGINEERING_CLI_SPAWN_FAILED")));
    child.stdin.on("error", () => fail(Error("ENGINEERING_CLI_INPUT_FAILED")));
    child.once("close", code => {
      clearTimeout(idle);
      if (failure) return reject(failure);
      if (code !== 0) return reject(Error("ENGINEERING_CLI_EXIT_FAILED"));
      try { feed(); resolve(parser.finish()); } catch (error) { reject(error); }
    });
    child.stdin.end(prompt + "\n");
  });
}

export async function runCli(job, runtime, configure) {
  const { agentDir, sessionDir, sessionCwd, executablePath, bridgeToken, prompt } = job;
  const draft = await fs.realpath(job.cwd);
  function contains(parent, file) {
    const relative = path.relative(parent, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  }
  for (const root of [sessionDir, sessionCwd]) {
    if (path.relative(root, await fs.realpath(root)) || contains(draft, root) || contains(root, draft))
      throw Error("ENGINEERING_SESSION_INVALID");
  }
  if ((await fs.readdir(sessionCwd)).length) throw Error("ENGINEERING_SESSION_INVALID");
  const bridge = await openBridge(job, runtime);
  try {
    const { env, args, parser } = await configure(job, bridge);
    const keys = ["SystemRoot", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)",
      "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"];
    return await runCommand({
      command: executablePath, args, parser, cwd: sessionCwd,
      env: {
        ...Object.fromEntries(keys.flatMap(key => process.env[key] ? [[key, process.env[key]]] : [])),
        HOME: agentDir, USERPROFILE: agentDir, APPDATA: agentDir, LOCALAPPDATA: agentDir, TMP: agentDir, TEMP: agentDir, TMPDIR: agentDir,
        XDG_CONFIG_HOME: agentDir, GIT_CEILING_DIRECTORIES: path.dirname(sessionCwd), GIT_CONFIG_NOSYSTEM: "1",
        NOWADAYS_ENGINEERING_TOOL: bridgeToken, HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1,localhost", CI: "1", NO_COLOR: "1", ...env,
      },
      prompt: [runtime.review ? "只读审查，不修改文件、不执行测试。" : modInstructions,
        "工作目录是空目录。草稿只能通过 nowadays MCP 使用相对路径访问。不要使用内置工具。",
        runtime.instructions, prompt].join("\n"),
    });
  } finally { bridge.close(); await runtime.drain(); }
}

export function requireSession(value, expected) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ||
    (expected && value !== expected)) throw Error("ENGINEERING_SESSION_INVALID");
  return value;
}
