import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ModelImageAttachment } from "../../domain/model.js";
import { AppError } from "../../domain/errors.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES,
  MAX_TURN_IMAGE_ATTACHMENTS,
  MAX_TURN_IMAGE_BYTES,
  attachmentExtension,
  classifyAttachment,
  sanitizeAttachmentFileName,
  toAttachmentView,
  type MessageAttachmentRecord,
  type MessageAttachmentView,
  type UploadedAttachment,
} from "../../domain/message-attachment.js";
import { inspectImage, detectImageFormat } from "../media/image-inspect.js";
import { encodeModelImage } from "../media/image-prepare.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import type { RoleAccess } from "../role/role-access.js";
import { MessageAttachmentStore } from "../../storage/conversation/message-attachments.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import {
  readAttachmentSlice,
  searchAttachmentDocument,
  type DocumentReadQuery,
  type DocumentSearchResult,
  type DocumentSliceResult,
} from "./attachment-reader.js";

export interface ViewImageReference {
  kind: "view_image_ref";
  source: "attachment" | "appearance";
  attachmentId?: string;
  outfitId?: string;
  outfitName?: string;
  assetId?: string;
  displayName?: string;
  usage?: "home" | "sprite";
  fileName: string;
  mediaType: string;
  width: number | null;
  height: number | null;
}

/** 暂存附件保留期；超时后连同文件清理，避免草稿取消后长期占用磁盘。 */
const STAGED_RETENTION_MS = 24 * 60 * 60 * 1000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export interface StoredAttachmentFile {
  data: Buffer;
  mediaType: string;
  fileName: string;
}

/**
 * 对话附件服务（DL-232）。
 *
 * - 上传只写受管目录并保存 `staged` 行；正式发送时由消息存储提交。
 * - 读取按角色校验归属，拒绝越过 `attachments/` 根的相对路径。
 * - 图片附件在当轮模型请求里转成 `ModelImageAttachment`；文本类留待读取工具。
 */
export class MessageAttachmentService {
  constructor(
    private readonly access: RoleAccess,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async upload(
    roleId: string,
    files: readonly UploadedAttachment[],
  ): Promise<MessageAttachmentView[]> {
    if (files.length === 0) {
      throw new AppError(400, "ATTACHMENTS_REQUIRED", "至少提供一份附件");
    }
    if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new AppError(
        400,
        "ATTACHMENTS_TOO_MANY",
        `单次最多上传 ${MAX_ATTACHMENTS_PER_MESSAGE} 份附件`,
      );
    }
    // 图片解码是异步的原生调用，先在事务外完成校验，失败时不落库、不写文件。
    const prepared = await Promise.all(files.map((file) => this.prepare(file)));
    const totalBytes = prepared.reduce((sum, entry) => sum + entry.byteSize, 0);
    if (totalBytes > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES) {
      throw new AppError(413, "ATTACHMENTS_TOTAL_TOO_LARGE", "本次附件合计超过 96 MiB 上限");
    }
    return this.access.withStore(roleId, (storage) => {
      fs.mkdirSync(storage.paths.attachmentsDir, { recursive: true });
      this.purgeExpired(storage);
      const store = new MessageAttachmentStore(storage.business.db, roleId);
      const now = this.now().toISOString();
      const written: string[] = [];
      try {
        return storage.business.db.transaction(() => {
          const views: MessageAttachmentView[] = [];
          for (const entry of prepared) {
            const attachmentId = randomUUID();
            const relativePath = `attachments/${attachmentId}${entry.extension}`;
            const absolutePath = path.join(storage.paths.roleDir, relativePath);
            fs.writeFileSync(absolutePath, entry.data, { flag: "wx" });
            written.push(absolutePath);
            const record = store.insertStaged({
              attachmentId,
              roleId,
              kind: entry.kind,
              fileName: entry.fileName,
              mediaType: entry.mediaType,
              byteSize: entry.byteSize,
              sha256: entry.sha256,
              relativePath,
              width: entry.width,
              height: entry.height,
              createdAt: now,
            });
            views.push(toAttachmentView(record));
          }
          return views;
        })();
      } catch (error) {
        for (const file of written) {
          fs.rmSync(file, { force: true });
        }
        throw error;
      }
    });
  }

  remove(roleId: string, attachmentId: string): { attachmentId: string; deleted: true } {
    return this.access.withStore(roleId, (storage) => {
      const store = new MessageAttachmentStore(storage.business.db, roleId);
      const record = store.get(roleId, attachmentId);
      if (record === null) {
        throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在或已被移除", { attachmentId });
      }
      if (record.status !== "staged") {
        throw new AppError(409, "ATTACHMENT_ALREADY_SENT", "已发送的附件不能从消息中移除", {
          attachmentId,
        });
      }
      store.deleteStaged(roleId, attachmentId, this.now().toISOString());
      removeAttachmentFile(storage, record);
      return { attachmentId, deleted: true as const };
    });
  }

  read(roleId: string, attachmentId: string): StoredAttachmentFile {
    return this.access.withStore(roleId, (storage) => {
      const record = new MessageAttachmentStore(storage.business.db, roleId).get(roleId, attachmentId);
      if (record === null) {
        throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在或已被移除", { attachmentId });
      }
      try {
        return {
          data: fs.readFileSync(resolveAttachmentPath(storage, record)),
          mediaType: record.mediaType,
          fileName: record.fileName,
        };
      } catch {
        throw new AppError(404, "ATTACHMENT_FILE_MISSING", "附件文件已丢失", { attachmentId });
      }
    });
  }

  /** 前端文档查看 / 引文定位端点：按角色校验附件归属并返回分页或检索结果。 */
  readDocumentContent(
    roleId: string,
    attachmentId: string,
    query: DocumentReadQuery & { query?: string },
  ): DocumentSliceResult | DocumentSearchResult {
    return this.access.withStore(roleId, (storage) => {
      const record = new MessageAttachmentStore(storage.business.db, roleId).get(roleId, attachmentId);
      if (record === null) {
        throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在或已被移除", { attachmentId });
      }
      const data = readStoredAttachmentBytes(storage, record);
      if (query.query !== undefined && query.query.trim().length > 0) {
        return searchAttachmentDocument(data, record, query.query);
      }
      return readAttachmentSlice(data, record, query);
    });
  }

  /** 工具侧检索：严格限定只能读取当前对话窗口已提交的附件。 */
  searchWindowAttachment(
    roleId: string,
    windowId: string,
    target: { attachmentId?: string; fileName?: string },
    query: string,
  ): DocumentSearchResult & { attachmentId: string } {
    return this.access.withStore(roleId, (storage) => {
      const record = resolveCommittedWindowAttachment(storage, roleId, windowId, target);
      const data = readStoredAttachmentBytes(storage, record);
      return {
        attachmentId: record.attachmentId,
        ...searchAttachmentDocument(data, record, query),
      };
    });
  }

  /** 工具侧读取：严格限定当前窗口，按页、行号或 CSV 行范围返回有界片段。 */
  readWindowAttachment(
    roleId: string,
    windowId: string,
    target: { attachmentId?: string; fileName?: string },
    sliceQuery: DocumentReadQuery,
  ): DocumentSliceResult {
    return this.access.withStore(roleId, (storage) => {
      const record = resolveCommittedWindowAttachment(storage, roleId, windowId, target);
      const data = readStoredAttachmentBytes(storage, record);
      return readAttachmentSlice(data, record, sliceQuery);
    });
  }

  /**
   * 通用看图工具前置解析：校验目标并仅返回可写入检查点的轻量引用（不含 Base64）。
   * 支持重看当前窗口历史图片附件，以及查看角色自身立绘/差分图。
   */
  async resolveViewImage(
    roleId: string,
    windowId: string,
    input: {
      source?: "attachment" | "appearance";
      attachmentId?: string;
      fileName?: string;
      outfitId?: string;
      assetId?: string;
      assetKind?: "home" | "sprite";
    },
  ): Promise<ViewImageReference> {
    const mode =
      input.source ??
      (input.outfitId !== undefined || input.assetId !== undefined || input.assetKind !== undefined
        ? "appearance"
        : input.attachmentId !== undefined || input.fileName !== undefined
          ? "attachment"
          : "appearance");

    const loaded = this.access.withStore(roleId, (storage) => {
      if (mode === "attachment") {
        const record = resolveCommittedWindowAttachment(storage, roleId, windowId, {
          ...(input.attachmentId === undefined ? {} : { attachmentId: input.attachmentId }),
          ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        });
        if (record.kind !== "image") {
          throw new AppError(400, "ATTACHMENT_NOT_IMAGE", "该附件不是图片文件，请改用文档读取工具", {
            attachmentId: record.attachmentId,
            fileName: record.fileName,
          });
        }
        const data = readStoredAttachmentBytes(storage, record);
        return {
          data,
          ref: {
            kind: "view_image_ref" as const,
            source: "attachment" as const,
            attachmentId: record.attachmentId,
            fileName: record.fileName,
            mediaType: record.mediaType,
            width: record.width,
            height: record.height,
          },
        };
      }

      const appearance = new AppearanceStore(storage.business.db, roleId);
      const role = storage.business.getRole(roleId);
      const activeOutfitId =
        typeof role.state.outfitId === "string" && role.state.outfitId.length > 0
          ? role.state.outfitId
          : null;
      let outfit = input.outfitId
        ? appearance.getOutfit(input.outfitId)
        : activeOutfitId
          ? appearance.getOutfit(activeOutfitId)
          : null;
      if (outfit === null && !input.outfitId) {
        outfit = appearance.listOutfits()[0] ?? null;
      }
      if (outfit === null && !input.assetId) {
        throw new AppError(404, "OUTFIT_NOT_FOUND", "当前没有可查看的角色服饰立绘");
      }
      const asset = input.assetId
        ? appearance.getAsset(input.assetId)
        : input.assetKind === "sprite"
          ? outfit?.sprites[0] ?? outfit?.home ?? null
          : outfit?.home ?? outfit?.sprites[0] ?? null;
      if (asset === null) {
        throw new AppError(404, "APPEARANCE_ASSET_NOT_FOUND", "找不到指定的立绘或差分图片", {
          ...(input.assetId ? { assetId: input.assetId } : {}),
        });
      }
      const filePath = resolveRoleManagedPath(storage.paths.roleDir, storage.paths.appearanceDir, asset.relativePath);
      let data: Buffer;
      try {
        data = fs.readFileSync(filePath);
      } catch {
        throw new AppError(404, "APPEARANCE_FILE_MISSING", "立绘原文件已丢失", {
          assetId: asset.assetId,
        });
      }
      return {
        data,
        ref: {
          kind: "view_image_ref" as const,
          source: "appearance" as const,
          outfitId: outfit?.outfitId ?? asset.outfitId,
          ...(outfit?.name ? { outfitName: outfit.name } : {}),
          assetId: asset.assetId,
          displayName: asset.displayName,
          usage: asset.usage,
          fileName: asset.fileName,
          mediaType: asset.mediaType,
          width: null as number | null,
          height: null as number | null,
        },
      };
    });

    const inspected = await inspectImage(loaded.data, loaded.ref.fileName);
    return {
      ...loaded.ref,
      mediaType: inspected.mediaType,
      width: inspected.width,
      height: inspected.height,
    };
  }

  /** 在当轮模型请求前将 `view_image` 引用读取并压缩为多模态载荷；检查点永远不含 Base64。 */
  async encodeViewImageRefs(
    storage: RoleStorage,
    roleId: string,
    refs: readonly ViewImageReference[],
  ): Promise<ModelImageAttachment[]> {
    const encoded: ModelImageAttachment[] = [];
    for (const ref of refs) {
      try {
        let data: Buffer;
        if (ref.source === "attachment" && ref.attachmentId) {
          const record = new MessageAttachmentStore(storage.business.db, roleId).get(roleId, ref.attachmentId);
          if (!desktopModelAttachment(storage, record)) continue;
          data = fs.readFileSync(resolveAttachmentPath(storage, record));
        } else if (ref.source === "appearance" && ref.assetId) {
          const asset = new AppearanceStore(storage.business.db, roleId).getAsset(ref.assetId);
          if (asset === null) continue;
          const filePath = resolveRoleManagedPath(storage.paths.roleDir, storage.paths.appearanceDir, asset.relativePath);
          data = fs.readFileSync(filePath);
        } else {
          continue;
        }
        encoded.push(
          await encodeModelImage(data, ref.mediaType, {
            width: ref.width,
            height: ref.height,
          }),
        );
      } catch {
        continue;
      }
    }
    return encoded;
  }

  /**
   * 角色交付工具：把角色工作区内的成品文件按内容摘要固化复制到 `attachments/`，
   * 随本轮执行暂存（`sender = 'assistant'`），回复保存时才正式挂到助手消息上。
   */
  async stageWorkspaceDelivery(input: {
    roleId: string;
    windowId: string;
    executionId: string;
    workspaceDir: string;
    filePath: string;
    fileName?: string;
  }): Promise<{ attachment: MessageAttachmentView; deduplicated: boolean }> {
    const rawPath = input.filePath.trim();
    if (rawPath.length === 0) {
      throw new AppError(400, "DELIVERY_PATH_REQUIRED", "请提供工作空间内的文件路径");
    }
    let workspaceReal: string;
    let targetReal: string;
    try {
      workspaceReal = fs.realpathSync(input.workspaceDir);
      const resolved = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(workspaceReal, rawPath);
      targetReal = fs.realpathSync(resolved);
    } catch {
      throw new AppError(404, "DELIVERY_FILE_NOT_FOUND", "工作空间中找不到要交付的文件", {
        filePath: rawPath,
      });
    }
    const rel = path.relative(workspaceReal, targetReal);
    if (rel === "" || rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) {
      throw new AppError(403, "DELIVERY_PATH_FORBIDDEN", "只能交付角色工作空间目录内的文件");
    }
    const stat = fs.statSync(targetReal);
    if (!stat.isFile()) {
      throw new AppError(400, "DELIVERY_NOT_FILE", "只能交付普通文件");
    }
    const data = fs.readFileSync(targetReal);
    const desiredName = input.fileName?.trim() || path.basename(targetReal);
    const [staged] = await this.stageDeliveryGroup(input, [{ fileName: desiredName, data }]);
    return staged!;
  }

  /** 同一稿次在一个事务中落附件记录，任何一份失败都不会留下部分交付。 */
  async stageDeliveryGroup(input: { roleId: string; windowId: string; executionId: string }, files: UploadedAttachment[],
    publication?: { id: string; revision: number }) {
    if (files.length > MAX_ATTACHMENTS_PER_MESSAGE || files.reduce((n, f) => n + f.data.length, 0) > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES)
      throw new AppError(413, "DELIVERY_GROUP_TOO_LARGE", "请分批交付或保存整套目录");
    const prepared = await Promise.all(files.map(file => this.prepare(file)));
    return this.access.withStore(input.roleId, (storage) => {
      fs.mkdirSync(storage.paths.attachmentsDir, { recursive: true });
      const store = new MessageAttachmentStore(storage.business.db, input.roleId);
      const now = this.now().toISOString();
      const written: string[] = [];
      try {
        const stage = (entry: typeof prepared[number]) => {
          const attachmentId = randomUUID();
          const relativePath = `attachments/${attachmentId}${entry.extension}`;
          const staged = store.stageDelivered({
            attachmentId, roleId: input.roleId, windowId: input.windowId, executionId: input.executionId,
            kind: entry.kind, fileName: entry.fileName, mediaType: entry.mediaType, byteSize: entry.byteSize,
            sha256: entry.sha256, relativePath, width: entry.width, height: entry.height, now,
          });
          // 只有系统组装的制作计划能定位发行稿。用户上传同名附件仍按普通文档处理。
          if (publication && entry.fileName === "project.json") {
            storage.business.db.prepare(`INSERT INTO material_deliveries(attachment_id,project_id,revision)
              VALUES(?,?,?) ON CONFLICT(attachment_id) DO NOTHING`)
              .run(staged.record.attachmentId, publication.id, publication.revision);
          }
          if (!staged.deduplicated) {
            const file = path.join(storage.paths.roleDir, relativePath);
            fs.writeFileSync(file, entry.data, { flag: "wx" });
            written.push(file);
          }
          return { attachment: toAttachmentView(staged.record), deduplicated: staged.deduplicated };
        };
        return storage.business.db.transaction(() => {
          const staged = prepared.map(stage);
          const total = storage.business.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(byte_size),0) AS bytes
            FROM message_attachments WHERE role_id=? AND execution_id=? AND sender='assistant' AND status='staged'`)
            .get(input.roleId, input.executionId) as { count: number; bytes: number };
          if (total.count > MAX_ATTACHMENTS_PER_MESSAGE || total.bytes > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES)
            throw new AppError(413, "DELIVERY_GROUP_TOO_LARGE", "本轮已暂存其他附件，请分轮交付或保存整套目录");
          return staged;
        })();
      } catch (error) {
        for (const file of written) fs.rmSync(file, { force: true });
        throw error;
      }
    });
  }

  /**
   * 把本轮待处理消息里的图片附件转成模型图片载荷，按消息分组。
   *
   * 原图只在这一轮请求内存里编码，不进入消息正文、工具回执或检查点。
   * 超过上限和必要文件失效均明确报告，不能让模型误以为已看过全部图片。
   */
  async turnImagesForMessages(
    storage: RoleStorage,
    roleId: string,
    messageIds: readonly string[],
    signal?: AbortSignal,
    windowId?: string,
  ): Promise<Map<string, ModelImageAttachment[]>> {
    signal?.throwIfAborted();
    const grouped = new Map<string, ModelImageAttachment[]>();
    const records = new MessageAttachmentStore(storage.business.db, roleId)
      .listRecordsForMessages(messageIds);
    let count = 0;
    let totalBytes = 0;
    for (const record of records) {
      if (record.messageId === null || record.kind !== "image" || !desktopModelAttachment(storage, record)) continue;
      signal?.throwIfAborted();
      if (record.sender !== "user" || (windowId !== undefined && record.windowId !== windowId)) {
        throw new AppError(403, "ATTACHMENT_WINDOW_FORBIDDEN", "只能读取当前对话中用户发送的图片");
      }
      if (count >= MAX_TURN_IMAGE_ATTACHMENTS) {
        throw new AppError(413, "TURN_IMAGES_TOO_LARGE", "本轮图片过多，请分批发送");
      }
      let data: Buffer;
      try {
        data = await readFile(resolveAttachmentPath(storage, record), { signal });
      } catch {
        signal?.throwIfAborted();
        throw new AppError(404, "ATTACHMENT_FILE_MISSING", "本轮图片无法读取，请重新发送");
      }
      signal?.throwIfAborted();
      if (data.length !== record.byteSize || createHash("sha256").update(data).digest("hex") !== record.sha256) {
        throw new AppError(409, "ATTACHMENT_FILE_CHANGED", "本轮图片内容已变更，请重新发送");
      }
      let encoded: ModelImageAttachment;
      try {
        encoded = await encodeModelImage(data, record.mediaType, {
          width: record.width,
          height: record.height,
        });
      } catch {
        signal?.throwIfAborted();
        throw new AppError(422, "ATTACHMENT_IMAGE_INVALID", "本轮图片无法解码，请重新发送");
      }
      signal?.throwIfAborted();
      totalBytes += Buffer.byteLength(encoded.dataBase64, "base64");
      if (totalBytes > MAX_TURN_IMAGE_BYTES) throw new AppError(413, "TURN_IMAGES_TOO_LARGE", "本轮图片过大，请分批发送");
      count += 1;
      const list = grouped.get(record.messageId) ?? [];
      list.push(encoded);
      grouped.set(record.messageId, list);
    }
    return grouped;
  }

  listForMessages(
    storage: RoleStorage,
    roleId: string,
    messageIds: readonly string[],
  ): Map<string, MessageAttachmentView[]> {
    return new MessageAttachmentStore(storage.business.db, roleId).listViewsForMessages(messageIds);
  }

  private async prepare(file: UploadedAttachment): Promise<{
    fileName: string;
    data: Buffer;
    byteSize: number;
    sha256: string;
    kind: "image" | "document" | "other";
    mediaType: string;
    extension: string;
    width: number | null;
    height: number | null;
  }> {
    if (file.data.length === 0) {
      throw new AppError(400, "ATTACHMENT_EMPTY", "附件内容为空", { fileName: file.fileName });
    }
    if (file.data.length > MAX_MESSAGE_ATTACHMENT_BYTES) {
      throw new AppError(
        413,
        "ATTACHMENT_TOO_LARGE",
        "单份附件超过 32 MiB 上限",
        { fileName: file.fileName },
      );
    }
    const detected = detectImageFormat(file.data);
    const extensionHint = attachmentExtension(file.fileName);
    if (detected === null && IMAGE_EXTENSIONS.has(extensionHint)) {
      throw new AppError(400, "IMAGE_FORMAT_UNSUPPORTED", "图片格式不受支持", {
        fileName: file.fileName,
      });
    }
    let kind: "image" | "document" | "other";
    let mediaType: string;
    let extension: string;
    let width: number | null = null;
    let height: number | null = null;
    if (detected !== null) {
      const inspected = await inspectImage(file.data, file.fileName);
      kind = "image";
      mediaType = inspected.mediaType;
      extension = inspected.extension;
      width = inspected.width;
      height = inspected.height;
    } else {
      ({ kind, mediaType, extension } = classifyAttachment(file.fileName, file.data));
    }
    return {
      fileName: sanitizeAttachmentFileName(file.fileName, extension),
      data: file.data,
      byteSize: file.data.length,
      sha256: createHash("sha256").update(file.data).digest("hex"),
      kind,
      mediaType,
      extension,
      width,
      height,
    };
  }

  private purgeExpired(storage: RoleStorage): void {
    const cutoff = new Date(this.now().getTime() - STAGED_RETENTION_MS).toISOString();
    const store = new MessageAttachmentStore(storage.business.db, storage.paths.roleId);
    for (const record of store.listStagedBefore(cutoff)) {
      store.deleteStaged(storage.paths.roleId, record.attachmentId, this.now().toISOString());
      removeAttachmentFile(storage, record);
    }
  }
}

function resolveAttachmentPath(storage: RoleStorage, record: MessageAttachmentRecord): string {
  return resolveRoleManagedPath(storage.paths.roleDir, storage.paths.attachmentsDir, record.relativePath, record.attachmentId);
}

function resolveRoleManagedPath(
  roleDir: string,
  allowedRoot: string,
  relativePath: string,
  attachmentId?: string,
): string {
  const root = path.resolve(allowedRoot);
  const target = path.resolve(roleDir, relativePath);
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在或已被移除", {
      ...(attachmentId === undefined ? {} : { attachmentId }),
    });
  }
  return target;
}

function readStoredAttachmentBytes(storage: RoleStorage, record: MessageAttachmentRecord): Buffer {
  try {
    return fs.readFileSync(resolveAttachmentPath(storage, record));
  } catch {
    throw new AppError(404, "ATTACHMENT_FILE_MISSING", "附件文件已丢失", {
      attachmentId: record.attachmentId,
    });
  }
}

/** 桌面用户仍可读正式消息。工具按编号、文件名或恢复的看图引用访问时使用与模型历史相同的边界。 */
function desktopModelAttachment(storage: RoleStorage, record: MessageAttachmentRecord | null): record is MessageAttachmentRecord {
  return record?.status === "committed" && !!record.messageId &&
    !!storage.business.db.prepare(`SELECT 1 FROM messages m WHERE m.message_id=? AND ${DESKTOP_MODEL_MESSAGE_SQL}`)
      .get(record.messageId);
}

function resolveCommittedWindowAttachment(
  storage: RoleStorage,
  roleId: string,
  windowId: string,
  target: { attachmentId?: string; fileName?: string },
): MessageAttachmentRecord {
  const store = new MessageAttachmentStore(storage.business.db, roleId);
  if (target.attachmentId) {
    const record = store.get(roleId, target.attachmentId);
    if (!desktopModelAttachment(storage, record)) {
      throw new AppError(404, "ATTACHMENT_NOT_FOUND", "附件不存在、尚未发送或已被移除", {
        attachmentId: target.attachmentId,
      });
    }
    if (record.windowId !== windowId) {
      throw new AppError(403, "ATTACHMENT_WINDOW_FORBIDDEN", "只能访问当前对话窗口内已发送的附件", {
        attachmentId: record.attachmentId,
      });
    }
    return record;
  }
  if (target.fileName && target.fileName.trim().length > 0) {
    const name = target.fileName.trim();
    const row = storage.business.db
      .prepare(
        `SELECT a.attachment_id FROM message_attachments a JOIN messages m ON m.message_id=a.message_id
          WHERE a.role_id = ? AND a.window_id = ? AND a.status = 'committed' AND a.file_name = ?
            AND ${DESKTOP_MODEL_MESSAGE_SQL}
          ORDER BY a.committed_at DESC, a.rowid DESC LIMIT 1`,
      )
      .get(roleId, windowId, name) as { attachment_id: string } | undefined;
    if (row !== undefined) {
      const record = store.get(roleId, row.attachment_id);
      if (record !== null) return record;
    }
  }
  throw new AppError(404, "ATTACHMENT_NOT_FOUND", "当前窗口中找不到指定的已发送附件");
}

function removeAttachmentFile(storage: RoleStorage, record: MessageAttachmentRecord): void {
  try {
    const target = resolveAttachmentPath(storage, record);
    fs.rmSync(target, { force: true });
  } catch {
    // 行已标记删除；文件缺失或路径异常不影响业务状态。
  }
}
