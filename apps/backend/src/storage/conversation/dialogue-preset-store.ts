import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  buildManualDialoguePreset,
  importDialoguePreset,
  readDialoguePreset,
  summarizeDialoguePreset,
  SYSTEM_DIALOGUE_PRESET_ID,
  type DialoguePresetSummary,
  type ImportedDialoguePreset,
  type ManualDialoguePresetInput,
} from "../../domain/dialogue-preset.js";
import { listRecommendedDialoguePresets, loadRecommendedDialoguePreset } from "../../domain/recommended-dialogue-presets.js";
import { AppError } from "../../domain/errors.js";

export function listDialoguePresets(
  db: Database.Database,
): DialoguePresetSummary[] {
  const rows = db
    .prepare(
      "SELECT preset_id, name, definition_json FROM dialogue_presets ORDER BY rowid DESC",
    )
    .all() as Array<{
    preset_id: string;
    name: string;
    definition_json: string;
  }>;
  return [
    ...listRecommendedDialoguePresets().map(summarizeDialoguePreset),
    ...rows.map((row) => summarizeDialoguePreset(readDialoguePreset(row.definition_json))),
  ];
}

export function loadDialoguePreset(
  db: Database.Database,
  id: string,
): ImportedDialoguePreset | null {
  const recommended = loadRecommendedDialoguePreset(id);
  if (recommended) return recommended;
  const row = db
    .prepare("SELECT definition_json FROM dialogue_presets WHERE preset_id = ?")
    .get(id) as { definition_json: string } | undefined;
  return row ? readDialoguePreset(row.definition_json) : null;
}

export function saveImportedDialoguePreset(
  db: Database.Database,
  fileName: string,
  data: unknown,
  now = new Date().toISOString(),
): ImportedDialoguePreset {
  return insertImportedDialoguePreset(db, importDialoguePreset(fileName, data, now));
}

/** 批量导入已完成来源解析和校验，直接写入同一份预设与其标识。 */
export function insertImportedDialoguePreset(
  db: Database.Database,
  preset: ImportedDialoguePreset,
): ImportedDialoguePreset {
  db.prepare(
    "INSERT INTO dialogue_presets (preset_id, name, definition_json) VALUES (?, ?, ?)",
  ).run(preset.id, preset.name, JSON.stringify(preset));
  return preset;
}

export function createDialoguePreset(
  db: Database.Database,
  input: ManualDialoguePresetInput,
  now = new Date().toISOString(),
): ImportedDialoguePreset {
  const preset = buildManualDialoguePreset(input, {
    now,
    sourceKind: "manual",
  });
  db.prepare(
    "INSERT INTO dialogue_presets (preset_id, name, definition_json) VALUES (?, ?, ?)",
  ).run(preset.id, preset.name, JSON.stringify(preset));
  return preset;
}

export function updateDialoguePreset(
  db: Database.Database,
  id: string,
  input: ManualDialoguePresetInput,
  now = new Date().toISOString(),
): ImportedDialoguePreset {
  if (id === SYSTEM_DIALOGUE_PRESET_ID || loadRecommendedDialoguePreset(id) !== null) {
    throw new AppError(
      400,
      "SYSTEM_PRESET_IMMUTABLE",
      "系统内置预设不可直接修改或删除，可先复制成自定义模板。",
    );
  }
  const existing = loadDialoguePreset(db, id);
  if (existing === null) {
    throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "对话预设模板不存在。");
  }
  const updated = buildManualDialoguePreset(input, {
    id: existing.id,
    templateVersion: existing.templateVersion + 1,
    now,
    sourceKind: existing.sourceKind === "system" ? "manual" : existing.sourceKind,
  });
  db.prepare(
    "UPDATE dialogue_presets SET name = ?, definition_json = ? WHERE preset_id = ?",
  ).run(updated.name, JSON.stringify(updated), id);
  return updated;
}

export function duplicateDialoguePreset(
  db: Database.Database,
  id: string,
  now = new Date().toISOString(),
): ImportedDialoguePreset {
  if (id === SYSTEM_DIALOGUE_PRESET_ID) {
    const starter = buildManualDialoguePreset(
      {
        name: "自定义预设模板（系统副本）",
        description: "基于系统原生预设复制的自定义模板，可继续添加提示词与自定义场景字段。",
        items: [
          {
            id: "base_style",
            title: "回复风格约束",
            kind: "prompt",
            text: "保持角色一贯的语气与行动逻辑，细节描写贴合当前场景状态。",
            enabled: true,
            showInDialogue: false,
          },
        ],
      },
      { id: randomUUID(), templateVersion: 1, now, sourceKind: "manual" },
    );
    db.prepare(
      "INSERT INTO dialogue_presets (preset_id, name, definition_json) VALUES (?, ?, ?)",
    ).run(starter.id, starter.name, JSON.stringify(starter));
    return starter;
  }
  const existing = loadDialoguePreset(db, id);
  if (existing === null) {
    throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "要复制的对话预设模板不存在。");
  }
  const copy: ImportedDialoguePreset = {
    ...existing,
    version: 2,
    id: randomUUID(),
    name: `${existing.name}（副本）`.slice(0, 160),
    sourceKind: "manual",
    templateVersion: 1,
    updatedAt: now,
    skipped: [],
    skippedDetails: [],
    warnings: undefined,
  };
  db.prepare(
    "INSERT INTO dialogue_presets (preset_id, name, definition_json) VALUES (?, ?, ?)",
  ).run(copy.id, copy.name, JSON.stringify(copy));
  return copy;
}

export function deleteDialoguePreset(
  db: Database.Database,
  id: string,
): void {
  if (id === SYSTEM_DIALOGUE_PRESET_ID || loadRecommendedDialoguePreset(id) !== null) {
    throw new AppError(
      400,
      "SYSTEM_PRESET_IMMUTABLE",
      "系统内置预设不可删除。",
    );
  }
  const result = db
    .prepare("DELETE FROM dialogue_presets WHERE preset_id = ?")
    .run(id);
  if (result.changes === 0) {
    throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "对话预设模板不存在或已被删除。");
  }
}
