import fs from "node:fs";
import { exportFiles } from "./export-files.js";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AppError } from "../domain/errors.js";
import type { AppStore } from "../storage/core/app-store.js";
import type { RoleAccess } from "../application/role/role-access.js";
import { SkillLibrary } from "./skill-library.js";
import { originalDigest, originalPath } from "./authoring.js";

const seedKey = "builtin_skill.nowadays";
export const officialDirectory = fileURLToPath(new URL(
  import.meta.url.endsWith(".ts") ? "../../dist/skills/nowadays" : "./nowadays", import.meta.url,
));
type Seed = { resourceId: string; pending: boolean };
function seed(store: AppStore): Seed | null {
  const saved = store.getMeta(seedKey);
  return saved ? JSON.parse(saved) as Seed : null;
}
export function officialId(store: AppStore) { return seed(store)?.resourceId; }

function missing(): never {
  throw new AppError(503, "SYSTEM_SKILL_UNAVAILABLE", "官方 Skill 文件缺失或版本不符，请修复安装。开发环境可运行 npm run build:skill");
}

function packageFiles() {
  const files = new Map<string, Buffer>();
  try {
    const { hashes } = JSON.parse(fs.readFileSync(officialDirectory + ".json", "utf8")) as { hashes: Record<string, string> };
    if (!hashes["SKILL.md"] || !hashes["scripts/materials.mjs"] || hashes[originalPath] !== originalDigest) missing();
    const root = fs.realpathSync(officialDirectory);
    for (const [name, expected] of Object.entries(hashes)) {
      if (!name.split("/").every(part => /^[a-z0-9][a-z0-9.-]*$/i.test(part))) missing();
      const file = path.join(root, name);
      if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) missing();
      const data = fs.readFileSync(file);
      if (createHash("sha256").update(data).digest("hex") !== expected) missing();
      files.set(name, data);
    }
  } catch { missing(); }
  return files;
}

export function officialGuide() {
  const topics = [];
  for (const [file, data] of packageFiles()) {
    if (!file.endsWith(".md") && !file.endsWith(".json")) continue;
    const source = data.toString("utf8");
    const content = file === "SKILL.md" ? source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim() : source;
    const title = content.match(/^# (.+)$/m)?.[1] ?? path.basename(file);
    topics.push({ file, title: file.startsWith("examples/") ? "样例 · " + title : title, content });
  }
  return { topics };
}

/** 启用状态由任务快照判定。登记为内置的资源只能使用本次安装目录内列入清单的内容。 */
export function validOfficialSource(store: AppStore, resourceId: string, directory: string, relative?: string) {
  if (resourceId !== officialId(store)) return true;
  if (path.resolve(directory) !== officialDirectory) return false;
  try {
    const files = packageFiles();
    return !relative || files.has(relative.replaceAll("\\", "/"));
  } catch { return false; }
}

export function originalInstructions() {
  const data = fs.readFileSync(path.join(officialDirectory, originalPath));
  if (createHash("sha256").update(data).digest("hex") !== originalDigest) missing();
  return data.toString("utf8");
}

export function exportOfficialSkill(directory: string, check: (target: string) => void) {
  return exportFiles(directory, "nowadays", packageFiles(), check);
}

/** 与 Pi 相同，首次登记与跨库补绑分两步，旧用户的解绑或停用优先。 */
export function ensureOfficialSkill(store: AppStore, access: RoleAccess, roleId: string) {
  let description: string;
  try {
    packageFiles();
    description = new SkillLibrary(officialDirectory).read("nowadays").description;
  } catch {
    console.warn("SYSTEM_SKILL_UNAVAILABLE");
    return;
  }
  const state = store.db.transaction(() => {
    const saved = seed(store);
    const config = { sourcePath: officialDirectory, description };
    if (saved) {
      const existing = store.listResources("skill").find(item => item.resourceId === saved.resourceId);
      if (!existing) return null;
      if (existing.config.sourcePath !== officialDirectory || existing.config.description !== description)
        store.updateResource({ resourceId: saved.resourceId, config });
      return saved;
    }
    const item = { resourceId: randomUUID(), pending: true };
    store.createResource({ resourceId: item.resourceId, kind: "skill", name: "Nowadays 官方系统 Skill", config, enabled: true });
    store.setMeta(seedKey, JSON.stringify(item));
    return item;
  }).immediate();
  if (!state?.pending) return;
  access.withStore(roleId, ({ business }) => {
    const now = new Date().toISOString();
    business.db.prepare(`INSERT INTO role_bindings(role_id,capability,resource_id,enabled,created_at,updated_at)
      VALUES (?,'skill',?,1,?,?) ON CONFLICT(role_id,capability,resource_id) DO NOTHING`)
      .run(roleId, state.resourceId, now, now);
  });
  store.setMeta(seedKey, JSON.stringify({ ...state, pending: false }));
}
