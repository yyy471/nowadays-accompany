import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { z } from "zod";
import { rolePaths, type BackendConfig, type RolePaths } from "../../infra/backend-paths.js";
import { openBusinessDatabase } from "../../storage/core/schema.js";
import { roleArtStyle } from "../../domain/scene-image-settings.js";
import { sceneBackgroundSchema } from "../../domain/scene-background.js";
import { taskPlanSchema } from "../../domain/task-plan.js";
import { worldbookImageIdSchema, worldbookImageSchema, worldbookRuntimeSchema, worldbooksSchema } from "../../domain/worldbook.js";
import { worldbookImageId } from "../../domain/worldbook-image-id.js";
import { readRoleDialoguePresetConfig, readWindowDialoguePreset } from "../../domain/dialogue-preset.js";
import { RoleStorage } from "../../storage/core/role-storage.js";
import { XIA_CHENG_BUILTIN_KEY } from "../role/preset-assistant.js";
import {
  captureTransferBindings, resolveTransferTargets, targetTransferSettings, transferBindingSchema,
  validateTransferBindings, type RoleTransferBindings,
} from "./role-transfer-bindings.js";
import { installCredentialValues, RoleTransferCredentialFilter } from "./role-transfer-credentials.js";
import {
  filterInteractionTransfer, INTERACTION_TABLES, THREAD_TABLES, PREFERENCE_TABLES, NARRATIVE_TABLES,
  canonicalJson, isDefaultTransferColumn, normalizeExecutionFacts, optionalTransferColumns, portableTransferTables,
  captureMessageRevisions, restoreMessageRevisions, rebuildTransferMemorySearch, sha256, sortedRows, TRANSFER_TABLES,
  transferColumns, type TransferRow, type TransferTables,
} from "./role-transfer-data.js";
import { assertRegularPath, captureTransferFiles, readBoundedFile, stageTransferFiles, validateTransferFiles } from "./role-transfer-files.js";
import { backfillExperienceReferences } from "../../storage/memory/experience-reference-store.js";
import { backfillAutonomyHistory } from "../../storage/core/business-v79-backfill.js";
import { restoreEarlierProjectHistory } from "./role-transfer-autonomy.js";
import { withReadableTransferSource } from "./role-transfer-source.js";

export type { RoleTransferBinding, RoleTransferBindings } from "./role-transfer-bindings.js";

/** 迁移包读写共用的最终 UTF-8 字节预算：256 MiB。 */
export const MAX_ROLE_TRANSFER_PACKAGE_BYTES = 256 * 1024 * 1024;

export interface ReadRoleTransferPackageOptions {
  maxBytes?: number;
}

/** 导出写入与读取共用同一体积预算，便于测试或受限部署调小。 */
export type WriteRoleTransferPackageOptions = ReadRoleTransferPackageOptions;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const transferPackageSchema = z.object({
  version: z.literal(1),
  roleId: z.string().uuid(),
  builtinKey: z.literal(XIA_CHENG_BUILTIN_KEY).nullable(),
  ancestors: z.array(digestSchema).max(128),
  timelineFingerprint: digestSchema,
  digest: digestSchema,
  bindings: z.array(transferBindingSchema),
  tables: z.record(z.string(), z.array(z.record(z.string(), z.union([z.string(), z.number().finite(), z.null()])))),
  files: z.array(z.discriminatedUnion("kind", [
    z.object({ path: z.string(), kind: z.literal("directory") }).strict(),
    z.object({ path: z.string(), kind: z.literal("file"), sha256: digestSchema,
      byteSize: z.number().int().nonnegative(), data: z.string() }).strict(),
  ])),
}).strict();

export type RoleTransferPackage = Omit<z.infer<typeof transferPackageSchema>, "tables"> & { tables: TransferTables };

export function captureRoleTransfer(
  config: BackendConfig,
  roleId: string,
  ancestors: readonly string[] = [],
  options?: ReadRoleTransferPackageOptions & { readOnly?: boolean },
): RoleTransferPackage {
  const paths = rolePaths(config.dataRoot, roleId);
  return withReadableTransferSource(config, roleId, (working) => {
    const app = openAppReadOnly(config);
    try {
      const tables = working.transaction(() => captureTables(working))();
      const role = tables.roles[0];
      const builtinKey = role?.builtin_key;
      validateOwnership(roleId, builtinKey, tables);
      const credentials = new RoleTransferCredentialFilter(app ? installCredentialValues(config, app) : new Set(), tables);
      credentials.sanitizeTables(tables);
      normalizeExecutionFacts(tables);
      const bindings = captureTransferBindings(working, roleId, credentials);
      const files = captureTransferFiles(paths.roleDir, tables, credentials, options?.maxBytes);
      for (const table of TRANSFER_TABLES) tables[table] = sortedRows(tables[table]);
      const body = { version: 1 as const, roleId, builtinKey: builtinKey as RoleTransferPackage["builtinKey"], bindings, tables, files };
      const fingerprint = timelineFingerprint(body);
      return validateRoleTransfer(roleTransferWithAncestors({ ...body, timelineFingerprint: fingerprint }, ancestors));
    } finally {
      app?.close();
    }
  }, options?.readOnly ? "inspect" : "recover");
}

function captureTables(db: Database.Database): TransferTables {
  const tables = Object.fromEntries(TRANSFER_TABLES.map((table) => {
    if (((NARRATIVE_TABLES as readonly string[]).includes(table) || table === "story_player_choices" || table === "web_reading_deliveries") && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
      return [table, []];
    }
    let columns = transferColumns(table);
    if (table === "role_scene_image_settings" && !db.prepare(
      "SELECT 1 FROM pragma_table_info('role_scene_image_settings') WHERE name='auto_generate_enabled'",
    ).get()) columns = columns.filter(column => !column.startsWith("auto_"));
    const optional = optionalTransferColumns(table);
    if (optional.length > 0) {
      const existing = new Set((db.pragma(`table_info("${table}")`) as { name: string }[]).map((column) => column.name));
      columns = columns.filter(column => !optional.includes(column) || existing.has(column));
    }
    let rows = db.prepare(`SELECT ${columns.map(column => `"${column}"`).join(", ")} FROM "${table}"`).all() as TransferRow[];
    // DL-232：暂存草稿不随角色包迁移，只导出已随消息提交的附件。
    if (table === "message_attachments") rows = rows.filter(row => row.status === "committed");
    // 旧包没有 V34 列；默认值不写入投影，保持既有时间线指纹稳定。
    for (const row of rows) {
      for (const column of optional) {
        if (Object.hasOwn(row, column) && isDefaultTransferColumn(table, column, row[column]!)) delete row[column];
      }
    }
    // 默认配置沿用早期 v1 的投影，旧时间线不会仅因升级而分叉。
    if (table === "role_scene_image_settings") for (const row of rows) {
      if (row.auto_generate_enabled === 0 && row.auto_cooldown_minutes === 30) {
        delete row.auto_generate_enabled;
        delete row.auto_cooldown_minutes;
      }
    }
    return [table, rows];
  })) as TransferTables;
  filterInteractionTransfer(db,tables);
  captureMessageRevisions(db, tables);
  return tables;
}

function openAppReadOnly(config: BackendConfig): Database.Database | null {
  if (!fs.existsSync(config.appDatabasePath)) return null;
  const file = assertRegularPath(config.appRoot, "data/app.sqlite", false);
  return new Database(file, { readonly: true, fileMustExist: true });
}

export function writeRoleTransferPackage(
  filePath: string,
  pkg: RoleTransferPackage,
  options?: WriteRoleTransferPackageOptions,
): void {
  validateRoleTransfer(pkg);
  const maxBytes = options?.maxBytes ?? MAX_ROLE_TRANSFER_PACKAGE_BYTES;
  const serialized = canonicalJson(pkg);
  // 以最终 UTF-8 字节（含 Base64、非 ASCII 与 JSON 结构）为准，在创建临时文件前拒绝超限。
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) throw new Error("ROLE_TRANSFER_PACKAGE_TOO_LARGE");
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  const temporary = path.join(parent, `.role-transfer-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, serialized, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    // 独占复制发布完整文件，不覆盖已有包。此前的“临时文件 + 硬链接”在 Windows
    // 杀软/索引器持有句柄时会短时间保持 nlink=2，读入端的硬链接防护因此误判；
    // 迁移包本身由摘要与结构校验兜底，复制发布不降低读取安全性。
    fs.copyFileSync(temporary, resolved, fs.constants.COPYFILE_EXCL);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * 读取迁移包。
 *
 * 读取前先做安全与体积检查：符号链接、非普通文件、缺失文件立即拒绝，
 * 超过 `maxBytes` 的包在读取内容前就返回错误，避免把超大文件读入内存。
 */
export function readRoleTransferPackage(
  filePath: string,
  options?: ReadRoleTransferPackageOptions,
): RoleTransferPackage {
  const resolved = path.resolve(filePath);
  const maxBytes = options?.maxBytes ?? MAX_ROLE_TRANSFER_PACKAGE_BYTES;
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw new Error("ROLE_TRANSFER_UNSAFE_PATH");
  if (stat.size > maxBytes) throw new Error("ROLE_TRANSFER_PACKAGE_TOO_LARGE");
  assertRegularPath(path.dirname(resolved), path.basename(resolved), false);
  let candidate: unknown;
  try {
    candidate = JSON.parse(readBoundedFile(resolved, maxBytes).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("ROLE_TRANSFER_")) throw error;
    throw new Error("ROLE_TRANSFER_PACKAGE_INVALID");
  }
  return validateRoleTransfer(candidate);
}

/** 异步有界读取：与同步版本一致，防止读前替换或增长绕过体积上限。 */
async function readBoundedFileAsync(file: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("ROLE_TRANSFER_UNSAFE_PATH");
    if (stat.size > maxBytes) throw new Error("ROLE_TRANSFER_PACKAGE_TOO_LARGE");
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > stat.size) throw new Error("ROLE_TRANSFER_PACKAGE_TOO_LARGE");
    if (total < stat.size) throw new Error("ROLE_TRANSFER_PACKAGE_INVALID");
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/** 非阻塞版本：运行态 HTTP 服务使用，避免同步读取大包阻塞事件循环。 */
export async function readRoleTransferPackageAsync(
  filePath: string,
  options?: ReadRoleTransferPackageOptions,
): Promise<RoleTransferPackage> {
  const resolved = path.resolve(filePath);
  const maxBytes = options?.maxBytes ?? MAX_ROLE_TRANSFER_PACKAGE_BYTES;
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(resolved);
  } catch {
    throw new Error("ROLE_TRANSFER_UNSAFE_PATH");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("ROLE_TRANSFER_UNSAFE_PATH");
  if (stat.size > maxBytes) throw new Error("ROLE_TRANSFER_PACKAGE_TOO_LARGE");
  assertRegularPath(path.dirname(resolved), path.basename(resolved), false);
  let candidate: unknown;
  try {
    candidate = JSON.parse((await readBoundedFileAsync(resolved, maxBytes)).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("ROLE_TRANSFER_PACKAGE_INVALID");
    throw error;
  }
  return validateRoleTransfer(candidate);
}

export function resolveRoleTransferBindings(
  config: BackendConfig,
  pkg: RoleTransferPackage,
  mapping: Readonly<Record<string, string>> = {},
): RoleTransferBindings {
  const app = openAppReadOnly(config);
  try {
    return resolveTransferTargets(app, pkg.bindings, pkg.digest, mapping);
  } finally {
    app?.close();
  }
}

export function stageRoleTransfer(paths: RolePaths, pkg: RoleTransferPackage, bindings: RoleTransferBindings): void {
  validateRoleTransfer(pkg);
  stageValidatedRoleTransfer(paths, pkg, bindings);
}

/**
 * 窄口径暂存：调用方已持有通过 `validateRoleTransfer` 的快照。
 *
 * 运行态发布使用读取阶段就完成校验的 `incoming`，这里只做暂存路径、
 * 绑定摘要与落库后的最终数据库检查，避免重复校验包摘要、深度序列化
 * 和临时数据库。
 */
export function stageValidatedRoleTransfer(paths: RolePaths, pkg: RoleTransferPackage, bindings: RoleTransferBindings): void {
  if (paths.roleId !== pkg.roleId || bindings.packageDigest !== pkg.digest) throw new Error("ROLE_TRANSFER_STAGE_MISMATCH");
  const expected = rolePaths(path.dirname(path.dirname(paths.roleDir)), pkg.roleId);
  const safe = { ...expected, roleDir: paths.roleDir };
  // 调用方指定隔离目录，所有内部路径仍采用标准角色布局。
  for (const [key, value] of Object.entries(safe)) {
    if (key === "roleId" || key === "roleDir") continue;
    if (paths[key as keyof RolePaths] !== path.join(paths.roleDir, path.basename(value))) throw new Error("ROLE_TRANSFER_STAGE_PATH_INVALID");
  }
  const dir = fs.lstatSync(paths.roleDir, { throwIfNoEntry: false });
  if (dir !== undefined && (!dir.isDirectory() || dir.isSymbolicLink() || fs.readdirSync(paths.roleDir).length > 0)) {
    throw new Error("ROLE_TRANSFER_STAGE_NOT_EMPTY");
  }
  const storage = new RoleStorage(paths);
  try {
    writeBusinessFacts(storage.business.db, pkg, bindings.targets, true);
    stageTransferFiles(paths.roleDir, pkg.files);
    storage.business.db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    storage.close();
  }
}

function validateRoleTransfer(value: unknown): RoleTransferPackage {
  const result = transferPackageSchema.safeParse(value);
  if (!result.success) throw new Error("ROLE_TRANSFER_PACKAGE_INVALID");
  const pkg = result.data as RoleTransferPackage;
  const { digest, ...snapshot } = pkg;
  if (sha256(canonicalJson(snapshot)) !== digest) throw new Error("ROLE_TRANSFER_PACKAGE_DIGEST_MISMATCH");
  if (pkg.ancestors.includes(pkg.timelineFingerprint) || new Set(pkg.ancestors).size !== pkg.ancestors.length) {
    throw new Error("ROLE_TRANSFER_ANCESTORS_INVALID");
  }
  validateOwnership(pkg.roleId, pkg.builtinKey, pkg.tables);
  validateTransferBindings(pkg.bindings, pkg.tables);
  validateTransferFiles(pkg.files, pkg.tables);
  if (timelineFingerprint(pkg) !== pkg.timelineFingerprint) throw new Error("ROLE_TRANSFER_TIMELINE_DIGEST_MISMATCH");
  const originalTables = canonicalJson(pkg.tables);
  normalizeExecutionFacts(pkg.tables);
  const credentials = new RoleTransferCredentialFilter(new Set(), pkg.tables);
  credentials.sanitizeTables(pkg.tables);
  if (canonicalJson(pkg.tables) !== originalTables) throw new Error("ROLE_TRANSFER_HISTORY_NOT_PORTABLE");
  for (const entry of pkg.files) {
    if (entry.kind === "file") credentials.assertSafeData(Buffer.from(entry.data, "base64"), "package");
  }
  const { db } = openBusinessDatabase(":memory:");
  try {
    writeBusinessFacts(db, pkg, new Map(), false);
  } finally {
    db.close();
  }
  return pkg;
}

function validateOwnership(roleId: string, builtinKey: unknown, tables: TransferTables): void {
  // 早期 v1 包尚无世界书；两表成对出现，新表为空时保持既有时间线指纹。
  const hasBooks = Object.hasOwn(tables, "role_worldbooks");
  const hasJobs = Object.hasOwn(tables, "engineering_jobs");
  const hasPlans = Object.hasOwn(tables, "task_plans");
  // DL-203 / DL-208 表在旧 v1 与过渡版包中整体缺失，二者相互独立。
  const hasStoryIntents = Object.hasOwn(tables, "story_continue_intents");
  const hasTaskReplies = Object.hasOwn(tables, "task_reply_requests");
  // DL-210 窗口场景账本与消息快照同样允许旧包整表缺失，各自独立兼容。
  const hasSceneStates = Object.hasOwn(tables, "window_scene_states");
  const hasSceneSnapshots = Object.hasOwn(tables, "message_scene_snapshots");
  // 角色级对话预设与执行快照在旧包或未定制角色中允许缺失。
  const hasRolePresets = Object.hasOwn(tables, "role_dialogue_presets");
  const hasRolePresetVersions = Object.hasOwn(tables, "role_dialogue_preset_versions");
  // DL-232：旧包没有对话附件与普通引用表，各自允许整表缺失。
  const hasAttachments = Object.hasOwn(tables, "message_attachments");
  const hasReferences = Object.hasOwn(tables, "message_references");
  let absent = 0;
  for (const group of [THREAD_TABLES,PREFERENCE_TABLES,NARRATIVE_TABLES]) {
    const count = group.filter(name => Object.hasOwn(tables,name)).length;
    if (count === 0) absent += group.length;
    else if (count !== group.length) throw new Error("ROLE_TRANSFER_TABLE_INVALID");
  }
  const tableCount = TRANSFER_TABLES.length - (Object.hasOwn(tables, "story_player_choices") ? 0 : 1) - absent - (hasJobs ? 0 : 2) - (hasBooks ? 0 : 2) - (hasPlans ? 0 : 2) -
    (Object.hasOwn(tables, "worldbook_images") ? 0 : 1) -
    (Object.hasOwn(tables, "role_scene_references") ? 0 : 1) - (hasStoryIntents ? 0 : 1) - (hasTaskReplies ? 0 : 1) -
    (hasSceneStates ? 0 : 1) - (hasSceneSnapshots ? 0 : 1) - (hasRolePresets ? 0 : 1) - (hasRolePresetVersions ? 0 : 1) -
    (hasAttachments ? 0 : 1) - (hasReferences ? 0 : 1);
  if (Object.keys(tables).length !== tableCount || Object.hasOwn(tables, "engineering_wakes") !== hasJobs || Object.hasOwn(tables, "worldbook_usage") !== hasBooks ||
      Object.hasOwn(tables, "task_step_attempts") !== hasPlans ||
      !TRANSFER_TABLES.every(table => Object.hasOwn(tables, table) || INTERACTION_TABLES.includes(table) || isWorldbookTable(table) || isEngineeringTable(table) || isTaskPlanTable(table) || table === "worldbook_images" ||
        table === "role_scene_references" || table === "story_player_choices" || table === "story_continue_intents" || table === "task_reply_requests" ||
        table === "window_scene_states" || table === "message_scene_snapshots" ||
        table === "role_dialogue_presets" || table === "role_dialogue_preset_versions" ||
        table === "message_attachments" || table === "message_references")) {
    throw new Error("ROLE_TRANSFER_TABLE_INVALID");
  }
  if (tables.roles.length !== 1 || tables.roles[0]?.role_id !== roleId ||
      tables.roles[0].builtin_key !== builtinKey || (builtinKey !== null && builtinKey !== XIA_CHENG_BUILTIN_KEY)) {
    throw new Error("ROLE_TRANSFER_ROLE_OWNERSHIP_MISMATCH");
  }
  for (const table of TRANSFER_TABLES) {
    const optional = optionalTransferColumns(table);
    for (const row of tables[table] ?? []) {
      const legacyJob = table === "engineering_jobs" && !Object.hasOwn(row, "model_resource_id") && !Object.hasOwn(row, "model_name");
      const columns = transferColumns(table).filter(column =>
        !(legacyJob && (column === "model_resource_id" || column === "model_name")) &&
        !(table === "role_scene_image_settings" && !Object.hasOwn(row, "auto_generate_enabled") &&
          !Object.hasOwn(row, "auto_cooldown_minutes") && column.startsWith("auto_")) &&
        !(optional.includes(column) && !Object.hasOwn(row, column)));
      if (Object.keys(row).length !== columns.length || !columns.every((column) => Object.hasOwn(row, column))) {
        throw new Error(`ROLE_TRANSFER_COLUMNS_INVALID:${table}`);
      }
      if (Object.hasOwn(row, "role_id") && row.role_id !== roleId) throw new Error("ROLE_TRANSFER_ROLE_OWNERSHIP_MISMATCH");
      if (table === "role_scene_image_settings" && row.art_style_json != null) {
        roleArtStyle.parse(JSON.parse(String(row.art_style_json)));
      }
      if (table === "task_plans") {
        try { taskPlanSchema.parse(JSON.parse(String(row.plan_json))); }
        catch { throw new Error("ROLE_TRANSFER_TASK_PLAN_INVALID"); }
      }
      if (table === "task_step_attempts" && (!digestSchema.safeParse(row.digest).success ||
          typeof row.attempt !== "number" || row.attempt < 1 || !row.receipt_key)) {
        throw new Error("ROLE_TRANSFER_TASK_PLAN_INVALID");
      }
      if (table === "windows" && typeof row.dialogue_preset_json === "string") {
        try { readWindowDialoguePreset(row.dialogue_preset_json); }
        catch { throw new Error("ROLE_TRANSFER_DIALOGUE_PRESET_INVALID"); }
      }
      if (
        (table === "role_dialogue_presets" || table === "role_dialogue_preset_versions") &&
        typeof row.config_json === "string"
      ) {
        try { readRoleDialoguePresetConfig(row.config_json); }
        catch { throw new Error("ROLE_TRANSFER_DIALOGUE_PRESET_INVALID"); }
      }
    }
  }
  if (tables.story_player_choices?.length) {
    const messages = new Map(tables.messages.map(row => [row.message_id, row]));
    for (const choice of tables.story_player_choices) {
      const source = messages.get(choice.source_message_id);
      const evidence = messages.get(choice.evidence_message_id);
      if (!source || source.window_id !== choice.window_id || source.sequence !== choice.source_sequence ||
          source.sender !== "assistant" || source.status !== "completed" || source.channel !== "scene" ||
          source.deleted_at || typeof choice.question !== "string" || !choice.question ||
          !String(source.content).includes(choice.question) ||
          (choice.evidence_message_id !== null && (!evidence || evidence.window_id !== source.window_id ||
            evidence.channel !== "scene" || evidence.deleted_at || Number(evidence.sequence) <= Number(source.sequence) ||
            (choice.status !== "open" && (evidence.sender !== "user" || typeof choice.evidence !== "string" ||
              !String(evidence.content).includes(choice.evidence)))))) throw new Error("ROLE_TRANSFER_STORY_CHOICE_INVALID");
    }
  }
  validateWorldbookAssets(tables);
  if (builtinKey === null && [...tables.outfits, ...tables.outfit_assets].some((row) => row.is_preset !== 0)) {
    throw new Error("ROLE_TRANSFER_PRESET_OWNERSHIP_MISMATCH");
  }
}

function validateWorldbookAssets(tables: TransferTables): void {
  try {
    const images = new Map<string, z.infer<typeof worldbookImageSchema>>();
    for (const row of tables.worldbook_images ?? []) {
      const image = worldbookImageSchema.parse({ mediaType: row.media_type, data: row.data_base64 });
      const id = worldbookImageIdSchema.parse(row.image_id);
      if (images.has(id) || worldbookImageId(image) !== id) throw new Error("图片指纹错误");
      images.set(id, image);
    }
    for (const row of tables.role_worldbooks ?? []) {
      const books = worldbookRuntimeSchema.parse(JSON.parse(String(row.books_json)));
      worldbooksSchema.parse(books.map(book => ({ ...book, entries: book.entries.map(entry => {
        const find = (reference: { imageId: string; mediaType: string }) => {
          const image = images.get(reference.imageId);
          if (!image || image.mediaType !== reference.mediaType) throw new Error("缺少当前世界书配图");
          return image;
        };
        return { ...entry, ...(entry.place?.image && { place: { ...entry.place, image: find(entry.place.image) } }),
          ...(entry.visuals && { visuals: entry.visuals.map(v => ({ ...v, image: find(v.image) })) }) };
      }) })));
    }
    for (const row of tables.message_segments ?? []) {
      if (row.background_json == null) continue;
      const background = sceneBackgroundSchema.strict().parse(JSON.parse(String(row.background_json)));
      if (background.assetId && !images.has(background.assetId)) throw new Error("缺少历史世界书配图");
    }
  } catch {
    throw new Error("ROLE_TRANSFER_WORLDBOOK_INVALID");
  }
}

function isEngineeringTable(table: string): boolean {
  return table === "engineering_jobs" || table === "engineering_wakes";
}

function isTaskPlanTable(table: string): boolean {
  return table === "task_plans" || table === "task_step_attempts";
}

function isWorldbookTable(table: string): boolean {
  return table === "role_worldbooks" || table === "worldbook_usage";
}

export function roleTransferTimelineFingerprint(pkg: Pick<RoleTransferPackage, "roleId" | "tables" | "files">): string {
  return timelineFingerprint(pkg);
}

export function roleTransferWithAncestors(
  pkg: Omit<RoleTransferPackage, "ancestors" | "digest"> & Partial<Pick<RoleTransferPackage, "ancestors" | "digest">>,
  ancestors: readonly string[],
): RoleTransferPackage {
  const { digest: _digest, ...snapshot } = pkg;
  const body = { ...snapshot, ancestors: [...new Set(ancestors)].filter((ancestor) => ancestor !== pkg.timelineFingerprint).sort() };
  return { ...body, digest: sha256(canonicalJson(body)) };
}

function timelineProjection(pkg: Pick<RoleTransferPackage, "roleId" | "tables" | "files">) {
  const tables = Object.fromEntries(TRANSFER_TABLES.filter((table) => table !== "execution_stream_events" &&
    (!(INTERACTION_TABLES.includes(table) || isEngineeringTable(table) || isTaskPlanTable(table) || isWorldbookTable(table) || table === "role_scene_references" ||
      table === "worldbook_images" ||
      table === "story_player_choices" || table === "story_continue_intents" || table === "task_reply_requests" ||
      table === "window_scene_states" || table === "message_scene_snapshots" ||
      table === "role_dialogue_presets" || table === "role_dialogue_preset_versions" ||
      table === "message_attachments" || table === "message_references") || pkg.tables[table]?.length)).map((table) => {
    const rows = pkg.tables[table].map((row) => Object.fromEntries(Object.entries(row).filter(([column, value]) =>
      !(table === "engineering_jobs" && value === null && (column === "model_resource_id" || column === "model_name")) &&
      column !== "updated_at" && !(table === "model_calls" && column === "resource_id") &&
      !(table === "role_voice_settings" && column === "enabled") &&
      !(isDefaultTransferColumn(table, column, value)))));
    return [table, sortedRows(rows)];
  }));
  const files = pkg.files.map((entry) => entry.kind === "file" ? [entry.path, entry.sha256] : [entry.path]).sort((a, b) =>
    a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0);
  return { roleId: pkg.roleId, tables, files };
}

function timelineFingerprint(pkg: Pick<RoleTransferPackage, "roleId" | "tables" | "files">): string {
  return sha256(canonicalJson(timelineProjection(pkg)));
}

export function roleTransferTimelineFacts(pkg: Pick<RoleTransferPackage, "roleId" | "tables" | "files">): Set<string> {
  const { tables, files } = timelineProjection(pkg);
  return new Set([
    ...Object.entries(tables).flatMap(([table, rows]) => rows.map((row) => sha256(canonicalJson([table, row])))),
    ...files.map((file) => sha256(canonicalJson(["files", file]))),
  ]);
}

function writeBusinessFacts(
  db: Database.Database,
  pkg: RoleTransferPackage,
  targets: RoleTransferBindings["targets"],
  rebuild: boolean,
): void {
  try {
    db.transaction(() => {
      db.pragma("defer_foreign_keys = ON");
      const tables = portableTransferTables(pkg.tables);
      const { general, voice, image } = targetTransferSettings(pkg.tables, pkg.bindings, targets);
      for (const table of TRANSFER_TABLES) {
        if (table === "role_voice_settings" || table === "role_scene_image_settings" || INTERACTION_TABLES.includes(table)) continue;
        const rows = tables[table] ?? [];
        // 源机型号留作历史；空工作目录表示目标机没有派发过这项工程。
        insertRows(db, table, table === "engineering_jobs" ? rows.map(row => ({
          model_resource_id: null, model_name: null, ...row, work_dir: "",
        })) : rows);
      }
      insertRows(db, "role_bindings", general);
      insertRows(db, "role_voice_settings", voice);
      insertRows(db, "role_scene_image_settings", image);
      restoreMessageRevisions(db, pkg.roleId, tables.evidence_records);
      if (INTERACTION_TABLES.some(name => tables[name as keyof TransferTables]?.length)) {
        // 外键和反向派生触发器都需要目标机重建后的原件。验包沙箱与实际安装走同一条路径。
        backfillExperienceReferences(db);
        for (const table of [...THREAD_TABLES,...PREFERENCE_TABLES,...NARRATIVE_TABLES]) insertRows(db,table,tables[table] ?? []);
        // 只恢复白名单内的直接原件关系。验证全部边的类型和冻结修订，绝不导入本机派生队列。
        for (const edge of tables.projection_dependencies ?? []) {
          if (edge.dependency_kind!=="experience" ||
            !["project_step","relationship_episode","preference_version"].includes(String(edge.target_kind)) ||
            !db.prepare(`SELECT 1 FROM experience_references WHERE role_id=? AND evidence_id=?
              AND status='completed' AND source_revision=?`).get(pkg.roleId,edge.dependency_id,edge.dependency_revision))
            throw Error("ROLE_TRANSFER_INTERACTION_SOURCE_INVALID");
          db.prepare("INSERT INTO experience_derivations VALUES(?,?,?)").run(edge.dependency_id,edge.target_kind,edge.target_id);
        }
        if (tables.life_project_steps?.length) {
          // 同一活动的前段先凭各自原话还原，末段与无消息私记再按一般历史回填，随后统一复核。
          restoreEarlierProjectHistory(db, pkg.roleId);
          backfillAutonomyHistory(db);
        }
        const checked = {...tables};
        for (const table of [...THREAD_TABLES,...PREFERENCE_TABLES,...NARRATIVE_TABLES]) checked[table] ??= [];
        filterInteractionTransfer(db,checked);
        if ([...THREAD_TABLES,...PREFERENCE_TABLES,...NARRATIVE_TABLES].some(name => checked[name].length !== (tables[name]?.length ?? 0)))
          throw new Error("ROLE_TRANSFER_INTERACTION_SOURCE_INVALID");
      }
      if ((db.pragma("foreign_key_check") as unknown[]).length !== 0) throw new Error("ROLE_TRANSFER_RELATION_INVALID");
      assertTransferRelations(db);
      if (rebuild) rebuildTransferMemorySearch(db);
    })();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("ROLE_TRANSFER_")) throw error;
    throw new Error("ROLE_TRANSFER_BUSINESS_INVALID");
  }
}

function insertRows(db: Database.Database, table: string, rows: TransferRow[]): void {
  if (rows.length === 0) return;
  const schema = db.pragma(`table_info("${table}")`) as { name: string; type: string }[];
  const types = new Map(schema.map(({ name, type }) => [name, type]));
  const statements = new Map<string, Database.Statement>();
  // 每行按自身列集合插入：旧包缺少的 V34 列与默认值列交给数据库默认值，避免跨行串列。
  for (const row of rows) {
    // 迁移包随原件携带的修订号属于 experience_references，不直接写入 evidence_records。
    let columns = Object.keys(row);
    if (table === "evidence_records" && row.source_revision !== undefined) columns = columns.filter(c => c !== "source_revision");
    const statement = `INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    let insert = statements.get(statement);
    if (insert === undefined) {
      insert = db.prepare(statement);
      statements.set(statement, insert);
    }
    const values = columns.map((column) => {
      const value = row[column];
      const type = types.get(column);
      const valid = value === null || (type === "TEXT" && typeof value === "string") ||
        (type === "INTEGER" && typeof value === "number" && Number.isSafeInteger(value)) ||
        (type === "REAL" && typeof value === "number" && Number.isFinite(value));
      if (!valid) throw new Error(`ROLE_TRANSFER_COLUMN_TYPE_INVALID:${table}:${column}`);
      return value;
    });
    insert.run(...values);
  }
}

function assertTransferRelations(db: Database.Database): void {
  const bad = db.prepare(`
    SELECT 1 FROM worldbook_usage u JOIN model_calls c ON c.model_call_id = u.model_call_id
      WHERE c.execution_id IS NOT u.execution_id OR c.role_id <> u.role_id OR c.call_kind <> 'primary_decision'
    UNION ALL
    SELECT 1 FROM tool_calls tc JOIN executions e ON e.execution_id = tc.execution_id
      JOIN messages origin ON origin.message_id = tc.dialogue_scope_id JOIN windows w ON w.window_id = origin.window_id
      WHERE w.role_id <> e.role_id OR origin.sender <> 'user' OR origin.is_opening <> 0
    UNION ALL
    SELECT 1 FROM worldbook_usage u JOIN executions x ON x.execution_id = u.execution_id,
      json_each(u.matched_message_ids_json) j
      WHERE j.type <> 'text' OR NOT EXISTS
        (SELECT 1 FROM messages m WHERE m.message_id = j.value AND m.window_id = x.window_id AND m.sender = 'user')
    UNION ALL
    SELECT 1 FROM message_segments s JOIN messages m ON m.message_id = s.message_id WHERE s.window_id <> m.window_id
    UNION ALL
    SELECT 1 FROM scene_image_tasks t JOIN messages m ON m.message_id = t.message_id
      JOIN message_segments s1 ON s1.segment_id = t.start_segment_id
      JOIN message_segments s2 ON s2.segment_id = t.end_segment_id
      WHERE t.window_id <> m.window_id OR s1.message_id <> t.message_id OR s2.message_id <> t.message_id
    UNION ALL
    SELECT 1 FROM scene_image_assets a JOIN scene_image_tasks t ON t.task_id = a.task_id
      WHERE a.message_id <> t.message_id OR a.window_id <> t.window_id
    UNION ALL
    SELECT 1 FROM role_scene_references r JOIN outfits o ON o.outfit_id = r.outfit_id
      WHERE r.role_id <> o.role_id OR o.deleted_at IS NOT NULL
    UNION ALL
    SELECT 1 FROM story_continue_intents s
      WHERE s.execution_id IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM executions e WHERE e.execution_id = s.execution_id
          AND e.role_id = s.role_id AND e.story_intent_id = s.intent_id)
    UNION ALL
    SELECT 1 FROM task_reply_requests r JOIN windows w ON w.window_id = r.window_id
      WHERE w.role_id <> r.role_id
    UNION ALL
    SELECT 1 FROM task_reply_requests r JOIN messages m ON m.message_id = r.message_id
      WHERE m.window_id <> r.window_id OR m.sender <> 'assistant'
    UNION ALL
    SELECT 1 FROM task_reply_requests r JOIN messages m ON m.message_id = r.reply_message_id
      WHERE m.window_id <> r.window_id OR m.sender <> 'user'
    UNION ALL
    SELECT 1 FROM task_step_attempts a JOIN task_plans p USING(task_id)
      WHERE NOT EXISTS (SELECT 1 FROM execution_tasks et WHERE et.execution_id=a.execution_id
        AND et.task_id=a.task_id AND et.relation IN ('initiates','continues'))
        OR NOT EXISTS (SELECT 1 FROM json_each(p.plan_json,'$.steps') s
          WHERE json_extract(s.value,'$.key')=a.step_key
            AND (json_extract(s.value,'$.check')='review')=(a.kind='review'))
    LIMIT 1`).get();
  if (bad) throw new Error("ROLE_TRANSFER_RELATION_INVALID");
}
