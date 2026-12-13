import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const protocols = new Map([
  ["openai-completions", "openai-chat"], ["openai-responses", "openai-responses"],
  ["anthropic-messages", "anthropic-messages"], ["google-generative-ai", "google-gemini"], ["google-vertex", "google-gemini"],
]);
const supported = new Set(protocols.values());
const builtin = new Map([["pi", "sdk"], ["codex", "cli"], ["claude", "cli"]]);
const validId = /^[a-z][a-z0-9_-]{0,39}$/;
const fields = new Set(["id", "displayName", "driver", "nativeResume", "modelProtocols", "command", "npmPackage", "windowsBins", "entry"]);

function validBin(value) {
  return typeof value === "string" && value.length < 512 && value.endsWith(".exe") &&
    value.replaceAll("{arch}", "arch").replaceAll("{target}", "target").split("/")
      .every(part => /^[@\w-][\w.-]*$/.test(part));
}

function validManifest(m, id) {
  return m?.id === id && Object.keys(m).every(key => fields.has(key)) && m.entry === "index.mjs" &&
    ["cli", "sdk"].includes(m.driver) && (!builtin.has(id) || builtin.get(id) === m.driver) &&
    typeof m.displayName === "string" && m.displayName.trim().length > 0 && m.displayName.length <= 64 &&
    !/[\x00-\x1f\\/]/.test(m.displayName) && typeof m.nativeResume === "boolean" &&
    Array.isArray(m.modelProtocols) && m.modelProtocols.length > 0 && m.modelProtocols.every(p => supported.has(p)) &&
    new Set(m.modelProtocols).size === m.modelProtocols.length &&
    (m.command === undefined || (typeof m.command === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(m.command))) &&
    (m.npmPackage === undefined || (typeof m.npmPackage === "string" && /^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(m.npmPackage))) &&
    (m.windowsBins === undefined || (Array.isArray(m.windowsBins) && m.windowsBins.length <= 16 && m.windowsBins.every(validBin))) &&
    (id !== "pi" || m.npmPackage === "@earendil-works/pi-coding-agent");
}

function sdkVersion(root, name) {
  try {
    const dir = path.resolve(root, "../../node_modules", name);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const entry = pkg.exports?.["."]?.import ?? pkg.main;
    if (pkg.name === name && typeof pkg.version === "string" && /^\d+\.\d+\.\d+[\w.-]{0,48}$/.test(pkg.version) &&
        typeof entry === "string" && entry.startsWith("./") && !entry.includes("..") && fs.statSync(path.join(dir, entry)).isFile())
      return pkg.version;
  } catch { /* 安装残缺不影响其他适配器。 */ }
  return null;
}

function readAdapter(root, id) {
  const driver = builtin.get(id) ?? "cli";
  const fail = reason => ({ id, driver, reason });
  const base = path.join(root, id);
  let reason = "ENGINEERING_ADAPTER_MISSING";
  try {
    if (!fs.lstatSync(base).isDirectory()) return fail(reason);
    const file = path.join(base, "manifest.json");
    reason = "ENGINEERING_MANIFEST_MISSING";
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return fail(reason);
    reason = "ENGINEERING_MANIFEST_INVALID";
    if (stat.size > 32 * 1024) return fail(reason);
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!validManifest(manifest, id)) return fail(reason);
    reason = "ENGINEERING_ENTRY_MISSING";
    const entry = path.join(base, manifest.entry);
    const entryStat = fs.lstatSync(entry);
    if (!entryStat.isFile() || !entryStat.size) return fail(reason);
    fs.accessSync(entry, fs.constants.R_OK);
    const sdk = manifest.driver === "sdk" && manifest.npmPackage;
    const version = sdk ? sdkVersion(root, sdk) : null;
    if (sdk && !version) return { id, driver: "sdk", reason: "ENGINEERING_SDK_NOT_FOUND" };
    return { id, driver: manifest.driver, manifest, version };
  } catch { return fail(reason); }
}

// 宿主只调用此只读入口。目录来自产品安装路径，导入注册器时不扫描、不加载任何执行器。
export function readAdapterCatalog(root, includeBuiltins = true) {
  const ids = new Set(includeBuiltins ? builtin.keys() : []);
  try {
    if (!fs.lstatSync(root).isDirectory()) throw Error("ENGINEERING_ADAPTER_ROOT_INVALID");
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if ((dir.isDirectory() || dir.isSymbolicLink()) && validId.test(dir.name)) ids.add(dir.name);
    }
  } catch {
    return [...ids].map(id => ({ id, driver: builtin.get(id), reason: "ENGINEERING_ADAPTER_ROOT_INVALID" }));
  }
  return [...ids].map(id => readAdapter(root, id));
}

export function assertBundledAdapters(root) {
  const broken = readAdapterCatalog(root).filter(item => item.reason);
  if (broken.length) throw Error(broken.map(item => item.id + ":" + item.reason).join(", "));
}

export function installedExecutable(file) {
  try {
    if (typeof file !== "string" || !path.isAbsolute(file) || /[\0\r\n"]/.test(file) ||
        (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(file) || !/\.exe$/i.test(file)))) return;
    const real = fs.realpathSync.native(file);
    if (!fs.statSync(real).isFile() || (process.platform === "win32" && !/\.exe$/i.test(real))) return;
    fs.accessSync(real, fs.constants.X_OK);
    return real;
  } catch { return; }
}

export function resolveAdapter(job) {
  const root = path.join(import.meta.dirname, "adapters");
  const id = job.executorId ?? "pi";
  const item = readAdapterCatalog(root).find(candidate => candidate.id === id);
  if (item?.reason) throw Error(item.reason);
  const adapter = item?.manifest;
  if (!adapter?.modelProtocols.includes(protocols.get(job.apiFlavor))) throw Error("PI_PROTOCOL_UNSUPPORTED");
  if (job.sessionId != null && (!adapter.nativeResume || job.purpose !== "revise" ||
    typeof job.sessionId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(job.sessionId)))
    throw Error("ENGINEERING_SESSION_INVALID");
  if (adapter.driver === "cli" && (!installedExecutable(job.executablePath) ||
    !path.isAbsolute(job.sessionDir ?? "") || !path.isAbsolute(job.sessionCwd ?? "") ||
    !/^[^-\s\x00-\x1f][^\x00-\x1f]*$/.test(job.modelName))) throw Error("ENGINEERING_CLI_CONFIG_INVALID");
  return { ...adapter, load: () => import(pathToFileURL(path.join(root, id, "index.mjs"))) };
}
