import { randomUUID } from "node:crypto";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import type { RoleTransferHttpServiceDeps } from "./role-transfer-service.js";
import type { WardrobeChoice } from "./role-outfit-discovery.js";
import { sha256 } from "./role-transfer-data.js";

export type BatchItem = { id: string; choice: WardrobeChoice };
type Receipt = BatchItem & { previewId?: string };
type Batch = { id: string; expires: number; items: Receipt[] };
export type BatchRequest = {
  roleId: string; source: string; previous?: string | undefined; items?: BatchItem[] | undefined;
};

const prefix = "material.wardrobe.";
const lifetime = 7 * 24 * 60 * 60_000;
function key(roleId: string, source: string) {
  const file = path.resolve(source);
  return prefix + sha256(JSON.stringify([roleId, process.platform === "win32" ? file.toLowerCase() : file]));
}
function changed(): never {
  throw new AppError(409, "ROLE_OUTFIT_BATCH_CHANGED", "导入批次已变化，请重新选择这个目录核对已导入的服饰");
}

/** 来源只持久化为摘要。恢复以角色库事务内的预检凭据为准，包括进程在提交后、界面收到回包前退出的情况。 */
export class OutfitBatches {
  constructor(private readonly deps: RoleTransferHttpServiceDeps) {}

  static prune(deps: RoleTransferHttpServiceDeps) {
    deps.appStore.db.prepare("DELETE FROM app_meta WHERE key GLOB ? AND json_extract(value,'$.expires') <= ?")
      .run(prefix + "*", Date.now());
  }

  private read(roleId: string, source: string) {
    const raw = this.deps.appStore.getMeta(key(roleId, source));
    if (!raw) return;
    const batch = JSON.parse(raw) as Batch;
    return batch.expires > Date.now() ? batch : undefined;
  }

  resume(roleId: string, source: string) {
    const batch = this.read(roleId, source);
    if (!batch) return;
    const items = this.deps.roleAccess.withStore(roleId, ({ business }) => {
      const committed = business.db.prepare("SELECT 1 FROM material_applications WHERE preview_id=?");
      return batch.items.map(({ id, choice, previewId }) => ({
        id, choice, done: Boolean(previewId && committed.get("modules." + previewId)),
      }));
    });
    return { id: batch.id, items };
  }

  update(input: BatchRequest) {
    const { roleId, source, previous, items } = input;
    const current = this.resume(roleId, source);
    if (current?.id !== previous) changed();
    if (!items) {
      if (!previous) changed();
      this.deps.appStore.db.prepare("DELETE FROM app_meta WHERE key=?").run(key(roleId, source));
      return null;
    }
    const done = new Set(current?.items.filter(row => row.done).map(row => row.id));
    const retained = this.read(roleId, source)?.items.filter(row => done.has(row.id)) ?? [];
    const ids = [...retained, ...items].flatMap(row => [row.id, ...row.choice.mergeIds]);
    if (new Set(ids).size !== ids.length || !items.length) changed();
    const batch: Batch = { id: randomUUID(), expires: Date.now() + lifetime, items: [...retained, ...items] };
    this.deps.appStore.setMeta(key(roleId, source), JSON.stringify(batch));
    return batch.id;
  }

  bind(roleId: string, source: string, batchId: string, id: string, choice: WardrobeChoice, previewId?: string) {
    const batch = this.read(roleId, source);
    if (!batch || batch.id !== batchId) changed();
    const row = batch.items.find(item => item.id === id);
    if (!row || row.choice.name !== choice.name || row.choice.homeKey !== choice.homeKey ||
        JSON.stringify(row.choice.mergeIds) !== JSON.stringify(choice.mergeIds)) changed();
    if (row.previewId && this.deps.roleAccess.withStore(roleId, ({ business }) =>
      business.db.prepare("SELECT 1 FROM material_applications WHERE preview_id=?").get("modules." + row.previewId))) changed();
    if (previewId) {
      row.previewId = previewId;
      this.deps.appStore.setMeta(key(roleId, source), JSON.stringify(batch));
    }
  }
}
