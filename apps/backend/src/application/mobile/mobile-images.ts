import { imageTopic } from "../../storage/role/mobile-images.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, type MobileBinding, type MobileReference } from "../../domain/mobile.js";
import { detectImageFormat } from "../../infra/media-formats.js";
import { MessageAttachmentStore } from "../../storage/conversation/message-attachments.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type { DirectGrant } from "../../storage/role/mobile-history.js";
import { transientAttachments, MOBILE_IMAGE_PIXELS, mobileImageInfo, type MobileImageInfo } from "../../storage/role/mobile-images.js";
import { visibleIndex } from "../../storage/role/mobile-sync.js";
import { MODEL_IMAGE_MAX_EDGE } from "../media/image-prepare.js";
import type { RoleAccess } from "../role/role-access.js";

const uploadLimit = 620 * 1024;
const invalid = () => new AppError(400, "MOBILE_IMAGE_INVALID", "请发送一张有效的 JPEG 图片");
const tooLarge = () => new AppError(413, "MOBILE_IMAGE_TOO_LARGE", "请缩小图片后重试");
const unavailable = () => new AppError(404, "MOBILE_IMAGE_UNAVAILABLE", "图片不可用，请刷新会话");
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export interface PreparedMobileImage {
  data: Buffer;
  width: number;
  height: number;
  sourceHash: string;
}

// 解码器遇到 EOI 会忽略后面的数据。按段长跳过 EXIF 内嵌缩略图，只接受一个完整的外层 JPEG。
function singleJpeg(bytes: Buffer) {
  if (detectImageFormat(bytes)?.format !== "jpeg") return false;
  let offset = 2;
  while (offset < bytes.length) {
    offset = bytes.indexOf(0xff, offset);
    if (offset < 0) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return offset === bytes.length;
    if (marker === undefined || marker === 0xd8) return false;
    // 扫描数据的转义字节、TEM 与重启标记没有长度字段。
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2) return false;
    offset += length;
  }
  return false;
}

/** 始终重新编码。先按拍摄方向旋转，再输出无 EXIF、定位和原始文件名的单帧 JPEG。 */
async function render(data: Buffer, edge: number, limit: number, expected?: MobileImageInfo) {
  const { default: sharp } = await import("sharp");
  const source = sharp(data, { limitInputPixels: MOBILE_IMAGE_PIXELS, failOn: "warning" });
  const meta = await source.metadata();
  if (meta.format !== detectImageFormat(data)?.format || (meta.pages ?? 1) !== 1 ||
      (expected && (meta.width !== expected.width || meta.height !== expected.height))) throw invalid();
  const encode = (width: number, quality: number) => source.clone().rotate().flatten({ background: "#ffffff" })
    .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality }).toBuffer({ resolveWithObject: true });
  let result = await encode(edge, 86);
  if (result.data.length > limit) result = await encode(Math.min(edge, 1200), 74);
  if (result.data.length > limit) result = await encode(Math.min(edge, 800), 65);
  if (result.data.length > limit) throw tooLarge();
  return { data: result.data, width: result.info.width, height: result.info.height };
}

export async function prepareMobileImage(dataBase64: string): Promise<PreparedMobileImage> {
  if (dataBase64.length > 4 * Math.ceil(uploadLimit / 3)) throw tooLarge();
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length > uploadLimit) throw tooLarge();
  if (bytes.toString("base64") !== dataBase64 || !singleJpeg(bytes)) throw invalid();
  try {
    return { ...await render(bytes, MODEL_IMAGE_MAX_EDGE, uploadLimit), sourceHash: digest(bytes) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalid();
  }
}

function attachmentRoot(storage: RoleStorage) {
  const root = fs.realpathSync(storage.paths.attachmentsDir);
  if (root !== path.join(fs.realpathSync(storage.paths.roleDir), "attachments")) throw unavailable();
  return root;
}

/** commit 包含整笔同步事务。只有确认不是重放才调用 stage，回滚时一并清理本次创建的文件。 */
export function withMobileImage<T>(storage: RoleStorage, image: PreparedMobileImage | undefined,
  commit: (stage: () => string) => T): T {
  let written: string | undefined;
  try {
    return commit(() => {
      if (!image || written || !storage.business.db.inTransaction) throw invalid();
      const attachmentId = randomUUID();
      const roleId = storage.paths.roleId;
      const name = attachmentId + ".jpg";
      fs.mkdirSync(storage.paths.attachmentsDir, { recursive: true });
      const file = path.join(attachmentRoot(storage), name);
      const fd = fs.openSync(file, "wx");
      written = file;
      try { fs.writeFileSync(fd, image.data); } finally { fs.closeSync(fd); }
      new MessageAttachmentStore(storage.business.db, roleId).insertStaged({
        roleId, attachmentId, kind: "image", mediaType: "image/jpeg", fileName: "图片.jpg",
        relativePath: "attachments/" + name, width: image.width, height: image.height,
        byteSize: image.data.length, sha256: digest(image.data), createdAt: new Date().toISOString(),
      });
      return attachmentId;
    });
  } catch (error) {
    if (written) fs.rmSync(written, { force: true });
    throw error;
  }
}

export function fileVersion(stat: fs.BigIntStats) {
  if (!stat.isFile()) throw unavailable();
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

function checkedFile(storage: RoleStorage, info: MobileImageInfo) {
  const roleId = storage.paths.roleId;
  const record = new MessageAttachmentStore(storage.business.db, roleId).get(roleId, info.attachmentId);
  if (!record || record.sha256 !== info.sha256 || !/^[a-f0-9-]{36}$/.test(record.attachmentId)) throw unavailable();
  const ext = record.mediaType === "image/jpeg" ? ".jpg" : record.mediaType === "image/png" ? ".png" : ".webp";
  const name = record.attachmentId + ext;
  if (record.relativePath !== "attachments/" + name) throw unavailable();
  try {
    const file = path.join(attachmentRoot(storage), name);
    const stat = fs.lstatSync(file, { bigint: true });
    if (Number(stat.size) !== record.byteSize) throw unavailable();
    return { file, mediaType: record.mediaType, version: fileVersion(stat) };
  } catch { throw unavailable(); }
}

/** 打开前后核对同一文件，避免异步读取期间目标被替换。 */
export async function readMobileFile(source: { file: string; version: string; mediaType: string }, signal?: AbortSignal) {
  try {
    const file = await open(source.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (fileVersion(await file.stat({ bigint: true })) !== source.version) throw unavailable();
      const data = await file.readFile({ signal });
      if (detectImageFormat(data)?.mediaType !== source.mediaType) throw unavailable();
      return data;
    } finally { await file.close(); }
  } catch {
    signal?.throwIfAborted();
    throw unavailable();
  }
}

async function readCheckedImage(storage: RoleStorage, info: MobileImageInfo, signal?: AbortSignal) {
  const source = checkedFile(storage, info);
  const data = await readMobileFile(source, signal);
  if (digest(data) !== info.sha256) throw unavailable();
  return { data, version: source.version };
}

/** 模型只使用本轮已去掉元数据的手机附件。图片数据只存在于出站请求内存中。 */
export async function mobileModelImage(storage: RoleStorage, info: MobileImageInfo, signal: AbortSignal) {
  const { data, version } = await readCheckedImage(storage, info, signal);
  if (checkedFile(storage, info).version !== version || data.length > uploadLimit ||
      detectImageFormat(data)?.format !== "jpeg") throw unavailable();
  return { mediaType: "image/jpeg", dataBase64: data.toString("base64") };
}

export async function readMobileImage(roles: RoleAccess, grant: DirectGrant, ref: MobileReference,
  size: "thumb" | "full", reauthorize: () => MobileBinding) {
  const initial = reauthorize();
  const { hostId, deviceId, scopeVersion } = initial;
  const request = { hostId, deviceId, scopeVersion, chatId: grant.chatId, protocolVersion: 1 };
  return roles.withStoreAsync(grant.peer.roleId, async storage => {
    const db = storage.business.db;
    function verify(binding: MobileBinding) {
      const current = authorizeChat(binding, request);
      if (current.kind !== "direct" || current.canImage !== true || !current.canSend || !current.fromOrdinal ||
          current.peer.roleId !== grant.peer.roleId || current.windowId !== grant.windowId) throw unavailable();
      const { entries } = visibleIndex(db, binding, current);
      if (!entries.some(m => m.messageId === ref.messageId && m.revision === ref.revision && m.image)) throw unavailable();
      const info = mobileImageInfo(db, current.peer.roleId, current.windowId, ref.messageId);
      if (!info) throw unavailable();
      return info;
    }
    const image = verify(initial);
    const { data, version } = await readCheckedImage(storage, image);
    const result = await render(data, size === "thumb" ? 320 : MODEL_IMAGE_MAX_EDGE, 650 * 1024, image)
      .catch(() => { throw unavailable(); });
    // 读取与编解码都可能跨越撤权、被编辑或文件被替换的时刻。
    const latest = verify(reauthorize());
    if (latest.attachmentId !== image.attachmentId || latest.sha256 !== image.sha256 ||
        checkedFile(storage, latest).version !== version) throw unavailable();
    return { messageId: ref.messageId, revision: ref.revision, mediaType: "image/jpeg",
      dataBase64: result.data.toString("base64"), width: result.width, height: result.height };
  });
}

/** 短期附件仅由本机生成的 UUID 定位。只为这次清理导致的修订推进同一执行输入，不能修复任何旧的失配。 */
export function cleanupMobileImages(storage: RoleStorage, executionId?: string, now = Date.now()) {
  const db = storage.business.db;
  for (const row of transientAttachments(db, executionId, now)) {
    if (!/^[a-f0-9-]{36}$/.test(row.id) || row.path !== "attachments/" + row.id + ".jpg") continue;
    try {
      fs.rmSync(path.join(attachmentRoot(storage), row.id + ".jpg"), { force: true });
    } catch { continue; }
    db.transaction(() => {
      db.prepare("UPDATE message_attachments SET status='deleted' WHERE attachment_id=? AND message_id=? AND status='committed'")
        .run(row.id, row.messageId);
      db.prepare("UPDATE mobile_submissions SET attachment_id=NULL WHERE message_id=? AND attachment_id=?").run(row.messageId, row.id);
      db.prepare("UPDATE mobile_execution_inputs SET revision=revision+1 WHERE execution_id=? AND message_id=? AND revision=?")
        .run(executionId ?? null, row.messageId, row.revision);
      db.prepare("UPDATE mobile_reply_batch_inputs SET revision=revision+1 WHERE message_id=? AND revision=?")
        .run(row.messageId, row.revision);
      // 只从用户自己的配文摘取主题；绝不写入模型识图结果或 OCR。
      if (row.retention === "rememberTopic" && row.state === "replied" && row.content !== "[图片]") {
        const role = db.prepare(`SELECT w.role_id, r.builtin_key FROM messages m JOIN windows w USING(window_id)
          JOIN roles r ON w.role_id=r.role_id WHERE m.message_id=? AND m.deleted_at IS NULL`).get(row.messageId) as
          { role_id: string; builtin_key: string | null } | undefined;
        if (role && isAdminSeat(role.builtin_key)) imageTopic(db,role.role_id,row.chatId,row.messageId,row.revision + 1,
          Array.from(row.content).slice(0,80).join(""),now);
      }
    })();
  }
}
