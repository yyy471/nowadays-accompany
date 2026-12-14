import { fork } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProcessGroup } from "../process-tree.mjs";
import { resolveAdapter } from "../registry.mjs";

function validate(args, job, legacy) {
  if (!job?.jobId || !job.lease || !path.isAbsolute(job.cwd) || !/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/v1\/internal\/model-proxy)?$/.test(job.baseUrl)
    || !Number.isSafeInteger(job.expiresAt) || typeof args.prompt !== "string" || !args.prompt.trim() || !job.modelName)
    throw Error("PI_HOST_LEASE_REQUIRED");
  if (legacy && (job.executorId ?? "pi") !== "pi") throw Error("ENGINEERING_EXECUTOR_INVALID");
  if (!legacy || job.protocolVersion !== undefined) {
    if (job.protocolVersion !== 1 || !job.nonce || !job.executorId ||
      !["build", "review", "revise"].includes(job.purpose ?? "build") ||
      (job.sharedTools && (!job.toolLease || job.toolLease === job.lease)))
      throw Error("ENGINEERING_PROTOCOL_INVALID");
  }
  return resolveAdapter(job);
}

function environment(agentDir, shell, cli) {
  const keys = ["SystemRoot", "WINDIR"];
  if (shell || cli) keys.push("ComSpec", "PATHEXT", "PATH", "PROGRAMFILES", "ProgramFiles(x86)", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS");
  if (shell) keys.push("TEMP", "TMP", "USERPROFILE", "HOME", "LANG", "LOCALAPPDATA", "APPDATA");
  return {
    ...Object.fromEntries(keys.flatMap(key => process.env[key] ? [[key, process.env[key]]] : [])),
    ...(!shell && { HOME: agentDir, USERPROFILE: agentDir, HOMEDRIVE: "", HOMEPATH: "", APPDATA: agentDir, LOCALAPPDATA: agentDir,
      TEMP: agentDir, TMP: agentDir, TMPDIR: agentDir, ...(!cli && { PATH: "" }) }),
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
  };
}

export async function createRunner(notify) {
  const attach = await createProcessGroup();
  const jobs = new Map();
  const finished = new Set();
  const active = new Map();
  let closing = false;

  function start(args, job, legacy) {
    if (closing) throw Error("PI_CLOSING");
    const adapter = validate(args, job, legacy);
    const { jobId, nonce, protocolVersion } = job;
    const { lease, toolLease, expiresAt, ...business } = job;
    const digest = createHash("sha256").update(JSON.stringify([args, business])).digest("hex");
    const prior = jobs.get(jobId);
    if (prior) {
      if (protocolVersion && prior.digest === digest) return prior.view;
      throw Error("PI_JOB_DUPLICATE");
    }
    if (expiresAt <= Date.now()) throw Error("ENGINEERING_LEASE_EXPIRED");
    const agentDir = mkdtempSync(path.join(tmpdir(), "nowadays-pi-"));
    const cli = adapter.driver === "cli";
    const shell = !cli && job.purpose !== "review" && job.allowShell === true;
    let child;
    try {
      child = fork(new URL("../worker.mjs", import.meta.url), [], { cwd: cli ? agentDir : job.cwd, windowsHide: true,
        detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
        env: environment(agentDir, shell, cli) });
    } catch {
      void rm(agentDir, { recursive: true, force: true }).catch(() => {});
      throw Error("ENGINEERING_WORKER_START_FAILED");
    }
    let stopping = false;
    let result = { state: "failed", error: "PI_WORKER_EXIT" };
    let kill = () => child.kill("SIGKILL");
    const view = { jobId, state: "running" };
    const record = { digest, view, nonce, terminal: undefined };
    jobs.set(jobId, record);
    const { promise: done, resolve } = Promise.withResolvers();
    function stop(state) {
      if (!stopping) {
        stopping = true;
        result = { state, verification: "unknown" };
        kill();
      }
      return done;
    }
    const timer = setTimeout(() => void stop("timed_out"), Math.min(2147483647, Math.max(1, expiresAt - Date.now())));
    active.set(jobId, stop);
    child.once("message", data => { if (!stopping) result = data; });
    child.on("error", () => { if (!stopping) void stop("failed"); });
    child.once("close", async code => {
      clearTimeout(timer);
      kill();
      if (!stopping && code !== 0) result = { state: "failed", error: "PI_WORKER_EXIT", verification: "unknown" };
      stopping = true;
      // 新协议由宿主核对模型回执后撤约。旧宿主仍依靠本服务通知释放。
      if (!protocolVersion) {
        try {
          await fetch(job.baseUrl + "/release", { method: "POST", redirect: "error",
            headers: { Authorization: "Bearer " + lease }, signal: AbortSignal.timeout(3000) });
        } catch { console.error("PI_LEASE_RELEASE_UNAVAILABLE"); }
      }
      try { await rm(agentDir, { recursive: true, force: true, maxRetries: 3 }); }
      catch { console.error("PI_AGENT_DIR_CLEANUP_FAILED"); }
      const { sessionId, checks, ...publicResult } = result;
      Object.assign(view, publicResult);
      // 每轮只有 running(0) → 终态(1)。先保留回执，通知丢失时宿主仍能核验同一份结果。
      record.terminal = {
          ...(protocolVersion && { sequence: 1 }),
          jobId, state: result.state, summary: String(result.result ?? result.failureSummary ?? result.error ?? result.state).slice(0, 1200),
          ...(protocolVersion && { nonce, verification: result.verification ?? "unknown", checks, sessionId, diagnostics: result.diagnostics }),
      };
      try {
        await notify({ method: protocolVersion ? "notifications/nowadays/engineering-terminal" : "notifications/nowadays/pi-terminal",
          params: record.terminal });
      } catch { console.error("PI_TERMINAL_TRANSPORT_CLOSED"); }
      finally {
        active.delete(jobId);
        finished.add(jobId);
        // 长期归档由宿主负责。服务进程只保留近期接单记录，禁止淘汰执行中的工程。
        if (finished.size > 256) {
          const oldest = finished.values().next().value;
          finished.delete(oldest);
          jobs.delete(oldest);
        }
        resolve();
      }
    });
    try {
      kill = attach(child);
      child.send({ ...job, prompt: args.prompt, agentDir, bridgeToken: randomUUID() });
    } catch { void stop("failed"); throw Error("ENGINEERING_PROCESS_GROUP_FAILED"); }
    return view;
  }
  async function lookup(name, id, host) {
    const record = jobs.get(id);
    if (!record || (host !== undefined && (!record.nonce || host?.nonce !== record.nonce))) throw Error("PI_JOB_NOT_FOUND");
    const { view } = record;
    // 取消与取回终态在同一记录上进行，已经结束的轮次不改写停止原因。
    if (name === "engineering_task_cancel" && !record.terminal)
      await active.get(id)?.(host?.stopReason === "timed_out" ? "timed_out" : "cancelled");
    if (host) return record.terminal ?? { jobId: id, nonce: record.nonce, sequence: 0, state: "running" };
    return name === "engineering_task_status" ? { jobId: id, state: view.state } : view;
  }
  return { start, lookup, close() {
    closing = true;
    return Promise.all([...active.values()].map(stop => stop("cancelled")));
  } };
}
