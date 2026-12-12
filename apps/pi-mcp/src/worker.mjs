import { resolveAdapter } from "./registry.mjs";
import { createRecorder } from "./runner/steps.mjs";
import { catalog, fingerprint } from "./workspace/catalog.mjs";

export { workspaceTools } from "./workspace/tools.mjs";
export { resolveModelSpec } from "./adapters/pi/index.mjs";

export function scrubber(job) {
  const secrets = [job.lease, job.toolLease, job.nonce, job.bridgeToken, job.sessionId, job.sessionCwd,
    job.sessionDir, job.agentDir, job.cwd, job.executablePath].filter(Boolean);
  return text => {
    for (const secret of secrets) text = text.replaceAll(secret, "[private]");
    return text.replace(/(Bearer\s+|(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?)[^\s"']+/gi, "$1[private]");
  };
}

async function execute(job) {
  const scrub = scrubber(job);
  const recorder = createRecorder(job, scrub);
  try {
    const adapter = resolveAdapter(job);
    const sdk = await import("@earendil-works/pi-coding-agent");
    const { run } = await adapter.load();
    const runtime = { sdk, review: job.purpose === "review", observe: recorder.observe, scrub, ...await catalog(job, sdk, recorder.observe) };
    const before = runtime.review && await fingerprint(job.cwd);
    const { result, sessionId, diagnostics } = await run(job, runtime);
    recorder.diagnose(diagnostics);
    if (runtime.review && before !== await fingerprint(job.cwd)) throw Error("ENGINEERING_REVIEW_CHANGED");
    const summary = sessionId ? result.replaceAll(sessionId, "[session]") : result;
    return { state: "completed", result: scrub(summary).slice(0, 16000), sessionId, diagnostics, verification: recorder.verification };
  } catch (error) {
    const code = /^(?:PI|ENGINEERING)_[A-Z_]{1,80}$/.test(error.message) ? error.message : "ENGINEERING_WORKER_FAILED";
    return { state: "failed", error: code, verification: recorder.verification };
  } finally { await recorder.flush(); }
}

if (import.meta.main) {
  process.on("disconnect", () => {
    if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL");
    process.exit(1);
  });
  process.once("message", async job => {
    const result = await execute(job);
    process.send(result, error => process.exit(error ? 1 : 0));
  });
}
