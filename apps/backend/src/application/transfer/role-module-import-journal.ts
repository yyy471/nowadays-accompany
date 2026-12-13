import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type Database from "better-sqlite3";
import { rolePaths } from "../../infra/backend-paths.js";
import { checkedInstallEntry } from "../../storage/core/installation-lock.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { sha256 } from "./role-transfer-data.js";
import { recoverOutfitStages } from "./role-outfit-staging.js";
import { OutfitBatches } from "./role-outfit-batch.js";
import { releaseUnreferencedAsset } from "../media/appearance-service.js";
import type { ImportCommit, ImportPlan } from "./import-handlers.js";
import type { RoleTransferHttpServiceDeps } from "./role-transfer-service.js";

const pendingPrefix = "material.pending.";
const receiptPrefix = "material.confirmed.";
const receipt = z.object({ roleId: z.string().uuid(), created: z.boolean(), expires: z.number() });
const operation = z.object({
  id: z.string().uuid(), roleId: z.string().uuid(), created: z.boolean(), memory: z.boolean(),
  kind: z.enum(["modules", "publication", "direct"]), expires: z.number().optional(),
  published: z.boolean().optional(),
  presets: z.array(z.object({ id: z.string().uuid(), digest: z.string() })), replaced: z.string().uuid().optional(),
  files: z.array(z.string().regex(/^(appearance|voice)\/[a-f0-9-]{36}\.(png|jpg|webp|wav|mp3|flac|ogg)$/)),
});
type Operation = z.infer<typeof operation>;

// 旧主角色签审回执只接受原始预检号，手动导入及直接整卡不能冒充已签审作品。
function commitKey(op: Pick<Operation, "kind" | "id">) {
  return op.kind === "publication" ? op.id : op.kind + "." + op.id;
}

/** 缓存和应用库仅定位导入。删除、保留历史或迁移覆盖后，不能把旧回执当作当前角色。 */
export function hasImportCommit(deps: RoleTransferHttpServiceDeps, op: Pick<Operation, "id" | "kind" | "roleId">) {
  if (deps.appStore.isRoleDeletionPending(op.roleId) || deps.appStore.getRoleIndex(op.roleId)?.initStatus !== "ready") return false;
  return deps.roleAccess.withStore(op.roleId, storage => Boolean(
    storage.business.db.prepare("SELECT 1 FROM material_applications WHERE preview_id=?").get(commitKey(op))));
}

export function confirmedImport(deps: RoleTransferHttpServiceDeps, id: string) {
  const raw = deps.appStore.getMeta(receiptPrefix + id);
  if (!raw) return null;
  const result = receipt.parse(JSON.parse(raw));
  return result.expires > Date.now() && hasImportCommit(deps, { roleId: result.roleId, kind: "modules", id })
    ? { roleId: result.roleId, created: result.created } : null;
}

function forget(deps: RoleTransferHttpServiceDeps, op: Operation) {
  deps.appStore.db.prepare("DELETE FROM app_meta WHERE key=?").run(pendingPrefix + op.id);
}

function compensate(deps: RoleTransferHttpServiceDeps, op: Operation, recovering = false) {
  const { appStore, config } = deps;
  const { roleId, created } = op;
  const paths = rolePaths(config.dataRoot, roleId);
  if (created) {
    // 只有本次独占创建且从未发布的目录才可整体回收。
    if (op.published !== false || appStore.getRoleIndex(roleId) || appStore.isRoleDeletionPending(roleId)) return;
    if (checkedInstallEntry(path.dirname(paths.roleDir), "directory") && checkedInstallEntry(paths.roleDir, "directory")) {
      fs.rmSync(paths.roleDir, { recursive: true, force: true });
    }
  } else {
    if (op.files.length) deps.roleAccess.withStore(roleId, storage => {
      const referenced = storage.business.db.prepare(`
        SELECT relative_path FROM outfit_assets WHERE relative_path = ?
        UNION ALL SELECT relative_path FROM voice_assets WHERE relative_path = ?
        UNION ALL SELECT relative_path FROM role_scene_references WHERE relative_path = ?`);
      for (const relative of op.files) {
        if (referenced.get(relative, relative, relative)) continue;
        const file = path.join(paths.roleDir, relative);
        if (checkedInstallEntry(path.dirname(file), "directory") && checkedInstallEntry(file, "file")) fs.unlinkSync(file);
      }
    });
  }
  const inUse = new Set<string>();
  // 重启时如有用户在前一次清理失败后绑定了新模板，或模板已被修改，保留用户的选择。
  if (recovering && op.presets.length) {
    for (const index of appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") continue;
      const id = deps.roleAccess.withStore(index.roleId, ({ business }) =>
        new RoleDialoguePresetStore(business.db, index.roleId).getConfig().presetId);
      inUse.add(id);
    }
  }
  appStore.db.transaction(() => {
    const remove = appStore.db.prepare("DELETE FROM dialogue_presets WHERE preset_id = ?");
    const read = appStore.db.prepare("SELECT definition_json AS definition FROM dialogue_presets WHERE preset_id=?");
    for (const { id, digest } of op.presets) {
      const row = read.get(id) as { definition: string } | undefined;
      if (row && !inUse.has(id) && sha256(row.definition) === digest) remove.run(id);
    }
    forget(deps, op);
  })();
}

function complete(deps: RoleTransferHttpServiceDeps, op: Operation) {
  if (op.replaced) deps.roleAccess.withStore(op.roleId, storage => {
    const store = new AppearanceStore(storage.business.db, op.roleId);
    const old = store.getAsset(op.replaced!);
    if (old?.deletedAt) releaseUnreferencedAsset(storage, store, old);
  });
  const { roleId, created, expires } = op;
  if (expires && expires > Date.now()) {
    deps.appStore.setMeta(receiptPrefix + op.id, JSON.stringify({ roleId, created, expires }));
  }
  deps.feedEvents.emit("role_state", roleId);
  if (op.memory) deps.feedEvents.emit("memory", roleId);
  forget(deps, op);
}

/** 持安装锁启动时调用。角色库凭据和新角色登记决定重发通知还是回收未提交的对象。 */
export function recoverMaterialImports(deps: RoleTransferHttpServiceDeps) {
  recoverOutfitStages(deps.config.dataRoot);
  OutfitBatches.prune(deps);
  const db = deps.appStore.db;
  db.prepare("DELETE FROM app_meta WHERE key GLOB ? AND json_extract(value,'$.expires') <= ?")
    .run(receiptPrefix + "*", Date.now());
  const pending = db.prepare("SELECT key,value FROM app_meta WHERE key GLOB ?")
    .all(pendingPrefix + "*") as { key: string; value: string }[];
  for (const row of pending) {
    const op = operation.parse(JSON.parse(row.value));
    if (row.key !== pendingPrefix + op.id) throw new Error("MATERIAL_IMPORT_JOURNAL_INVALID");
    if (deps.appStore.isRoleDeletionPending(op.roleId)) continue;
    if (hasImportCommit(deps, op)) {
      complete(deps, op);
    } else if (op.created && op.published !== false) {
      // 已登记后被删除（可能保留历史）或被迁移覆盖。旧版记录没有发布标记，也不能据此删除目录。
      forget(deps, op);
    } else if (op.created || deps.appStore.getRoleIndex(op.roleId)?.initStatus === "ready") {
      compensate(deps, op, true);
    }
  }
}

/** 应用库的补偿记录只保存本次生成的标识与受管相对路径，不保存来源文件或正文。 */
export class ImportJournal {
  private readonly op: Operation;
  private started = false;
  constructor(
    private readonly deps: RoleTransferHttpServiceDeps, roleId: string, created: boolean,
    private readonly plan: ImportPlan, private readonly commit: ImportCommit,
  ) {
    this.op = {
      id: commit.kind === "direct" ? randomUUID() : commit.previewId, roleId, created, kind: commit.kind,
      ...(created && { published: false }),
      memory: plan.experience.some(item => item.module !== "conversations"),
      ...(commit.kind === "modules" && { expires: commit.expires }), files: [], presets: [],
    };
  }

  private save() {
    this.deps.appStore.setMeta(pendingPrefix + this.op.id, JSON.stringify(this.op));
  }

  begin() {
    // 先登记本批次所有独占的目标文件，避免每移入一张差分都重写整份日志。
    if (!this.op.created) {
      const root = rolePaths(this.deps.config.dataRoot, this.op.roleId).roleDir;
      for (const outfit of this.plan.outfits) {
        for (const image of [outfit.home, ...outfit.sprites]) {
          if (!image?.staged) continue;
          const relative = "appearance/" + path.basename(image.staged) + image.info.extension;
          if (fs.existsSync(path.join(root, relative))) throw new Error("MATERIAL_IMPORT_DESTINATION_EXISTS");
          this.op.files.push(relative);
        }
      }
    }
    this.started = true;
    this.save();
  }

  markPublished() {
    // 与角色索引 ready 同一应用库事务。若外层 COMMIT 失败，内存仍持有未发布状态供立即补偿。
    this.deps.appStore.setMeta(pendingPrefix + this.op.id, JSON.stringify({ ...this.op, published: true }));
  }

  presetsInserted() {
    // 和新增模板在同一应用库事务中登记，避免进程退出后遗留全局模板。
    this.op.presets = this.plan.presets.map(({ preset }) => ({ id: preset.id, digest: sha256(JSON.stringify(preset)) }));
    this.save();
  }

  track(file: string) {
    if (this.op.created) return;
    const root = rolePaths(this.deps.config.dataRoot, this.op.roleId).roleDir;
    this.op.files.push(path.relative(root, file).split(path.sep).join("/"));
    this.save();
  }

  replacedHome(id: string) {
    this.op.replaced = id;
    this.save();
  }

  recordCommit(db: Database.Database, now: string) {
    db.prepare("INSERT INTO material_applications(preview_id, applied_at) VALUES(?,?)").run(commitKey(this.op), now);
    if (this.op.created && this.commit.kind === "publication") {
      this.deps.appStore.setMeta("material.created." + this.op.id, this.op.roleId);
    }
  }

  rollback() {
    if (!this.started) return;
    try { compensate(this.deps, this.op); } catch { /* 保留失败记录，重启后再次清理。 */ }
  }

  finish() {
    try { complete(this.deps, this.op); } catch { /* 已有提交凭据，重启后补发通知。 */ }
  }
}
