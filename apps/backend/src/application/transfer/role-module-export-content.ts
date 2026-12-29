import { rolePaths, type BackendConfig } from "../../infra/backend-paths.js";
import { importDialoguePreset, resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { AppError, RoleNotFoundError } from "../../domain/errors.js";
import { conversationWindowIndexFile, type ConversationWindowIndex } from "../../domain/role-module-format.js";
import { nowadaysStageCardSetSchema, readStageCardSetFromPayload, STAGE_CARD_BUNDLE_SPEC } from "../../domain/stage-card.js";
import { worldbooksSchema } from "../../domain/worldbook.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { readWorldbooks } from "../../storage/role/worldbook-store.js";
import { INTERNAL_WINDOW_SOURCE } from "../../storage/memory/evidence.js";
import { inspectAudio } from "../media/audio-inspect.js";
import { validateWorldbookImages } from "../../infra/worldbook-images.js";
import { captureModuleOutfits } from "./role-module-export-outfits.js";
import { canonicalJson, sha256 } from "./role-transfer-data.js";
import { withReadableTransferSource } from "./role-transfer-source.js";
import {
  MIB, emptyModule, exportJson, materialKey, readManagedMaterial,
  type CapturedModule, type ExportModuleContent, type FileContent, type ModuleSource, type ModuleValue,
} from "./role-module-export-source.js";
import type { RoleExportModuleKey } from "./role-module-export-catalog.js";

function jsonModule(file: string, content: unknown, maxBytes?: number): ExportModuleContent {
  return { value: file, files: [[file, exportJson(content, maxBytes)]] };
}

function captureCard({ db, roleId }: ModuleSource): CapturedModule {
  const row = db.prepare(`SELECT display_name AS name, bio_text AS bio,
      definition_text AS profile, definition_payload_json AS payload,
      definition_revision AS revision
    FROM roles WHERE role_id = ?`).get(roleId) as {
    name: string; bio: string; profile: string; payload: string; revision: number;
  };
  const card = readStageCardSetFromPayload(JSON.parse(row.payload));
  // 普通角色定义可无损转为一个阶段；其他 payload 扩展不属于角色卡。
  return {
    version: row.revision,
    finish: () => {
      if (card) {
        const current = nowadaysStageCardSetSchema.safeParse({ ...card, name: row.name, bio: row.bio || undefined });
        return jsonModule("card/card.json", current.success ? current.data : card, 24 * MIB);
      }
      const native = nowadaysStageCardSetSchema.safeParse({
        spec: STAGE_CARD_BUNDLE_SPEC, name: row.name, bio: row.bio || undefined, defaultStageId: "default",
        stages: [{ stageId: "default", order: 1, title: row.name, profile: row.profile }],
      });
      return native.success ? jsonModule("card/card.json", native.data, 24 * MIB) : emptyModule();
    },
  };
}

function captureWorldbooks({ db, roleId }: ModuleSource): CapturedModule {
  const { books, revision } = readWorldbooks(db, roleId);
  return {
    version: revision,
    finish: async () => {
      if (!books.length || !worldbooksSchema.safeParse(books).success) return emptyModule();
      const value = books.map(book => materialKey(book.id, "worldbook"));
      try {
        const files = books.map((book, index): [string, string] => [
          `worldbooks/${value[index]}.json`,
          exportJson({
            format: book.entries.some(entry => entry.place || entry.visuals?.length) ? "nowadays-worldbook-v2" : "nowadays-worldbook-v1",
            book: {
              name: book.name, enabled: book.enabled,
              entries: book.entries.map(({ title, keywords, content, enabled, visibility, channels, activation, place, visuals }) =>
                ({ title, keywords, content, enabled, visibility, channels, activation, place,
                  ...(visuals?.length && { visuals: visuals.map(v => ({ ...v, permission: "display" })) }) })),
            },
          }, 10 * MIB),
        ]);
        await validateWorldbookImages(books);
        return { value, files };
      } catch (error) {
        if (!(error instanceof AppError) ||
            !["WORLDBOOK_IMAGE_DECODE_FAILED", "ROLE_MODULE_EXPORT_FILE_TOO_LARGE"].includes(error.code)) throw error;
        // 世界书是一套启用状态和优先顺序，没有独立的当前绑定。
        return emptyModule();
      }
    },
  };
}

function capturePresets({ db, roleId }: ModuleSource): CapturedModule {
  const config = new RoleDialoguePresetStore(db, roleId).getConfig();
  const snapshot = config.presetSnapshot;
  const effective = resolveEffectiveRolePreset(config);
  return {
    version: [config.presetId, config.templateVersion, config.version],
    finish: () => {
      if (!snapshot || !effective.effectiveItems.length) return emptyModule();
      const key = materialKey(config.presetId, "preset");
      const file = `presets/${key}.json`;
      const preset = {
        version: 2,
        name: effective.presetName,
        description: snapshot.description,
        items: effective.effectiveItems,
        defaultDialogueMode: effective.dialogueMode,
        defaultStoryAutoContinue: effective.storyAutoContinue,
        defaultGuardrailsEnabled: effective.guardrailsEnabled,
        defaultBuiltinGroups: effective.builtinGroups,
        defaultSampling: effective.sampling,
      };
      try {
        // 原生 v2 导入器同时检查覆盖展开后的有效条目与近端提醒预算。
        importDialoguePreset(file, preset);
        return { value: { items: [key], default: key }, files: [[file, exportJson(preset)]] };
      } catch (error) {
        if (!(error instanceof AppError) ||
            !(error.code.startsWith("DIALOGUE_PRESET_") || error.code === "ROLE_MODULE_EXPORT_FILE_TOO_LARGE")) throw error;
        return emptyModule();
      }
    },
  };
}

function captureVoice({ db, roleId, roleDir }: ModuleSource): CapturedModule {
  const binding = db.prepare(`SELECT voice_source AS source, reference_asset_id AS assetId,
      preset_voice_id AS presetVoiceId FROM role_voice_settings WHERE role_id = ?`)
    .get(roleId) as { source: string; assetId: string | null; presetVoiceId: string | null } | undefined;
  const asset = binding?.source === "reference" && binding.assetId
    ? db.prepare(`SELECT relative_path AS relativePath FROM voice_assets WHERE role_id = ? AND asset_id = ?`)
      .get(roleId, binding.assetId) as { relativePath: string } | undefined
    : undefined;
  const data = asset && readManagedMaterial(roleDir, asset.relativePath, "voice", 8 * MIB);
  return {
    version: [binding ?? null, asset ?? null],
    finish: () => {
      const codec = data && inspectAudio(data);
      if (!data || !codec) return emptyModule();
      const file = `voice/reference${codec.extension}`;
      return { value: file, files: [[file, data]] };
    },
  };
}

function recordReader(file: string, sql: string): (source: ModuleSource) => CapturedModule {
  return ({ db, roleId }) => {
    const records = db.prepare(sql).all(roleId);
    return { finish: () => records.length ? jsonModule(file, records, 256 * MIB) : emptyModule() };
  };
}

function captureConversations({ db, roleId }: ModuleSource): CapturedModule {
  // 全量备份保留内部执行数据。可选文字经历只能包含用户能打开的窗口。
  const rows = db.prepare(`SELECT window_id AS windowId, kind, source FROM windows
    WHERE role_id = ? ORDER BY rowid`).all(roleId) as { windowId: string; kind: string; source: string }[];
  const visible = rows.filter(row => row.source.trim() !== INTERNAL_WINDOW_SOURCE);
  const main = visible.find(row => row.kind === "main");
  const messages = db.prepare(`SELECT message_id AS id, window_id AS windowId,
      sequence, channel, sender, created_at AS createdAt, content
    FROM messages WHERE window_id = ? AND deleted_at IS NULL AND status <> 'generating'
    ORDER BY sequence`);
  const records: unknown[] = [];
  const index: ConversationWindowIndex = { version: 1, defaultWindowId: main?.windowId ?? null, windows: [] };
  for (const window of visible) {
    const { windowId, source } = window;
    const start = records.length;
    for (const message of messages.iterate(windowId)) records.push(message);
    if (records.length !== start || window === main) index.windows.push({ windowId, source });
  }
  return { finish: () => {
    if (!records.length) return emptyModule();
    const result = jsonModule("conversations/records.json", records, 256 * MIB);
    result.files.push([conversationWindowIndexFile, exportJson(index)]);
    return result;
  } };
}

const moduleReaders: Record<RoleExportModuleKey, (source: ModuleSource) => CapturedModule> = {
  card: captureCard,
  worldbooks: captureWorldbooks,
  presets: capturePresets,
  outfits: captureModuleOutfits,
  voice: captureVoice,
  memory: recordReader("memory/records.json", `SELECT event_id AS id, title, summary, experience_date AS date,
      subjective_experience AS subjectiveExperience
    FROM memory_events WHERE role_id = ? ORDER BY created_at ASC, event_id ASC`),
  conversations: captureConversations,
  diaries: recordReader("diaries/records.json", `SELECT diary_id AS id, experience_date AS date, content
    FROM diaries WHERE role_id = ? ORDER BY experience_date DESC, occurred_at DESC, diary_id ASC`),
};

export async function captureRoleModuleExport(
  config: BackendConfig, roleId: string, modules: readonly RoleExportModuleKey[],
  diaryMode: "recover" | "inspect" = "recover",
): Promise<{ files: ReadonlyMap<string, FileContent>; emptyModules: RoleExportModuleKey[]; sourceVersion: string; notices: string[] }> {
  try {
    return await captureModules(config, roleId, modules, diaryMode);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Error && error.message === "ROLE_TRANSFER_DIARY_RECOVERY_REQUIRED")
      throw new AppError(409, "ROLE_TRANSFER_DIARY_RECOVERY_REQUIRED", "有未完成的日记写入，请在桌面核对后再预览");
    const code = (error as NodeJS.ErrnoException | null)?.code;
    throw new AppError(500, "ROLE_MODULE_EXPORT_READ_FAILED", "无法读取角色材料，请检查角色数据和磁盘访问权限", { code });
  }
}

async function captureModules(config: BackendConfig, roleId: string, modules: readonly RoleExportModuleKey[],
  diaryMode: "recover" | "inspect") {
  const { roleDir } = rolePaths(config.dataRoot, roleId);
  const captured = withReadableTransferSource(config, roleId, db =>
    db.transaction(() => {
      if (!db.prepare("SELECT 1 FROM roles WHERE role_id = ?").get(roleId)) throw new RoleNotFoundError(roleId);
      return modules.map(module => moduleReaders[module]({ db, roleId, roleDir }));
    })(), modules.includes("diaries") ? diaryMode : "skip");
  // 图片解码只访问已捕获的字节，不延长角色库读事务。
  const manifestModules: Partial<Record<RoleExportModuleKey, ModuleValue>> = {};
  const files = new Map<string, FileContent>();
  const emptyModules: RoleExportModuleKey[] = [];
  const notices: string[] = [];
  for (const [index, key] of modules.entries()) {
    const item = await captured[index]!.finish();
    if (item.notices) notices.push(...item.notices);
    manifestModules[key] = item.value;
    if (item.value === null) emptyModules.push(key);
    for (const [file, data] of item.files) files.set(file, data);
  }
  // 每份不同内容的自动导出都是独立初稿；相同内容重导保持作品键。
  const contentHashes = [...files].map(([file, data]) => [file, sha256(data)]);
  const id = `role-${sha256(canonicalJson([roleId, manifestModules, contentHashes])).slice(0, 32)}`;
  files.set("manifest.json", exportJson({ spec: "nowadays.files/v2", id, revision: 1, modules: manifestModules }));
  const sourceVersion = sha256(canonicalJson(captured.map(item => item.version ?? null)));
  return { files, emptyModules, sourceVersion, notices };
}
