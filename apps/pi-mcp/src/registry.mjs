import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// 只读取安装包内置的执行器目录，执行文件名固定，用户工作区不参与发现。
const adapters = new Map();
const root = new URL("./adapters/", import.meta.url);
const protocols = new Map([
  ["openai-completions", "openai-chat"], ["openai-responses", "openai-responses"],
  ["anthropic-messages", "anthropic-messages"], ["google-generative-ai", "google-gemini"], ["google-vertex", "google-gemini"],
]);
for (const dir of readdirSync(root, { withFileTypes: true })) {
  if (!dir.isDirectory() || !/^[a-z][a-z0-9_-]{0,39}$/.test(dir.name)) continue;
  const base = new URL(dir.name + "/", root);
  const m = JSON.parse(readFileSync(new URL("manifest.json", base), "utf8"));
  if (m.id !== dir.name || adapters.has(m.id) || m.entry !== "index.mjs" || !["cli", "sdk"].includes(m.driver)
    || !m.modelProtocols.every(protocol => [...protocols.values()].includes(protocol))) throw Error("ENGINEERING_MANIFEST_INVALID");
  adapters.set(m.id, { ...m, load: () => import(new URL(m.entry, base)) });
}

export function resolveAdapter(job) {
  const adapter = adapters.get(job.executorId ?? "pi");
  if (!adapter?.modelProtocols.includes(protocols.get(job.apiFlavor))) throw Error("PI_PROTOCOL_UNSUPPORTED");
  if (job.sessionId != null && (!adapter.nativeResume || job.purpose !== "revise" ||
    typeof job.sessionId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(job.sessionId)))
    throw Error("ENGINEERING_SESSION_INVALID");
  if (adapter.driver === "cli" && (!path.isAbsolute(job.executablePath ?? "") ||
    (process.platform === "win32" && !/\.exe$/i.test(job.executablePath)) ||
    !path.isAbsolute(job.sessionDir ?? "") || !path.isAbsolute(job.sessionCwd ?? "") ||
    !/^[^-\s\x00-\x1f][^\x00-\x1f]*$/.test(job.modelName))) throw Error("ENGINEERING_CLI_CONFIG_INVALID");
  return adapter;
}
