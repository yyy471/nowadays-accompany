import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { AppError } from "../../domain/errors.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { roleModuleRecordSchemas, type ConversationWindowIndex } from "../../domain/role-module-format.js";
import { sha256, TRANSFER_INTERRUPTED_MESSAGE } from "./role-transfer-data.js";
import type { ImportFileTracker } from "./material-import-host.js";
import type { RoleModuleImportMaterial } from "./import-material.js";

export type ExperienceModule = keyof typeof roleModuleRecordSchemas;
type ExperienceOf<Module extends ExperienceModule> = {
  module: Module;
  records: z.infer<typeof roleModuleRecordSchemas[Module]>;
};

export type PreparedExperience = ExperienceOf<"memory"> | ExperienceOf<"diaries"> |
  (ExperienceOf<"conversations"> & { index: ConversationWindowIndex });

function validateRows<Module extends ExperienceModule>(
  material: RoleModuleImportMaterial, module: Module,
): ExperienceOf<Module> {
  const parsed = roleModuleRecordSchemas[module].safeParse(material.data);
  if (!parsed.success) throw new AppError(400, "ROLE_MODULE_IMPORT_RECORDS_INVALID", "经历记录的格式无效或标识重复", {
    module, path: parsed.error.issues[0]?.path,
  });
  return { module, records: parsed.data as ExperienceOf<Module>["records"] };
}

export function prepareExperience(material: RoleModuleImportMaterial, module: ExperienceModule): PreparedExperience {
  switch (module) {
    case "memory": return validateRows(material, module);
    case "conversations": {
      if (!material.conversationWindows) throw new AppError(400, "ROLE_MODULE_IMPORT_RECORDS_INVALID", "缺少对话窗口信息");
      return { ...validateRows(material, module), index: material.conversationWindows };
    }
    case "diaries": return validateRows(material, module);
  }
}

/** 复制 v2 文件声明的文字经历，新角色保有独立身份和本地引用。 */
export function writeExperience(
  storage: RoleStorage, roleId: string, defaultWindowId: string, experience: PreparedExperience,
  journal: ImportFileTracker, now: string,
): void {
  const db = storage.business.db;
  switch (experience.module) {
    case "memory": {
      const store = new MemoryStore(db);
      for (const row of experience.records) {
        const at = row.date + "T00:00:00.000Z";
        store.createEvent({
          roleId, title: row.title, summary: row.summary, subjectiveExperience: row.subjectiveExperience ?? "",
          occurredAtStart: at, occurredAtEnd: null, experienceDate: row.date,
          tags: {}, evidenceIds: [], currentRound: 0, now,
        });
      }
      break;
    }
    case "conversations": {
      const windows = new Map<string, string>();
      // 消息顺序不决定归属。各窗口重新分配本地标识，空主窗也不接收次窗消息。
      for (const { windowId, source } of experience.index.windows) {
        windows.set(windowId, windowId === experience.index.defaultWindowId
          ? defaultWindowId
          : storage.business.createWindow({ roleId, kind: "custom", source }).windowId);
      }
      const insert = db.prepare(`INSERT INTO messages (
        message_id, window_id, sender, content, source_platform, channel, status, sequence, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'nowadays', ?, ?, ?, ?, ?)`);
      for (const row of experience.records) {
        const windowId = windows.get(row.windowId)!;
        const at = new Date(row.createdAt).toISOString();
        // 只有文字记录，使用现行迁移状态让历史用户消息保持可读且不进入待处理队列。
        const status = row.sender === "user" ? TRANSFER_INTERRUPTED_MESSAGE : "completed";
        insert.run(randomUUID(), windowId, row.sender, row.content, row.channel, status, row.sequence, at, at);
      }
      break;
    }
    case "diaries": {
      const store = new MemoryStore(db);
      for (const row of experience.records) {
        const diaryId = randomUUID();
        const relativePath = `diaries/${row.date}/${diaryId}.md`;
        const file = path.join(storage.paths.workspaceDir, relativePath);
        const at = row.date + "T00:00:00.000Z";
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fd = fs.openSync(file, "wx");
        try { journal.track(file); fs.writeFileSync(fd, row.content); } finally { fs.closeSync(fd); }
        store.createDiary({
          diaryId, roleId, relativePath, content: row.content, contentHash: sha256(row.content),
          occurredAt: at, experienceDate: row.date, eventIds: [], now,
        });
      }
      break;
    }
  }
}
