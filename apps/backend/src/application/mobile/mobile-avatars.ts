import fs from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import type { MobileGrant } from "../../domain/mobile.js";
import { detectImageFormat } from "../../infra/media-formats.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { MOBILE_IMAGE_PIXELS } from "../../storage/role/mobile-images.js";
import type { RoleAccess } from "../role/role-access.js";
import { fileVersion, readMobileFile } from "./mobile-images.js";
import type { MobileRooms } from "./mobile-rooms.js";

type Source = { version: string; portrait?: boolean; read(): Buffer | Promise<Buffer> };

function portrait(roles: RoleAccess, roleId: string, assetId?: string): Source | undefined {
  try {
    return roles.withStore(roleId, ({ business, paths }) => {
      // 衣柜视图排除了已删除、仅供历史回放的素材。单聊沿用桌面的主页立绘选择。
      const outfits = new AppearanceStore(business.db, roleId).listOutfits();
      const current = assetId ? undefined : business.getState(roleId).state.outfitId;
      const asset = assetId
        ? outfits.flatMap(o => [o.home, ...o.sprites]).find(item => item?.assetId === assetId)
        : (outfits.find(o => o.outfitId === current) ?? outfits.find(o => o.home))?.home;
      if (!asset || !/^[a-f0-9-]{36}$/.test(asset.assetId)) return;
      const mediaType = asset.mediaType;
      const ext = mediaType === "image/jpeg" ? ".jpg" : mediaType === "image/png" ? ".png" : ".webp";
      const name = asset.assetId + ext;
      const root = fs.realpathSync(paths.appearanceDir);
      if (asset.relativePath !== "appearance/" + name || fs.lstatSync(paths.roleDir).isSymbolicLink() ||
          root !== path.join(fs.realpathSync(paths.roleDir), "appearance")) return;
      const file = path.join(root, name);
      const stat = fs.lstatSync(file, { bigint: true });
      if (stat.nlink !== 1n || stat.size > 32n * 1024n * 1024n) return;
      const version = fileVersion(stat);
      return { version: file + "/" + version, portrait: true, read: () => readMobileFile({ file, version, mediaType }) };
    });
  } catch { return; }
}

/** 沿用桌面 BustPortrait 的头身比例，按透明边界和头部横向中心取景。 */
function headFrame(data: Buffer, width: number, height: number) {
  const rows: { y: number; left: number; right: number }[] = [];
  let x0 = width, x1 = 0;
  for (let y = 0; y < height; y++) {
    let left = width, right = 0;
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! <= 8) continue;
      left = Math.min(left, x);
      right = x + 1;
    }
    if (!right) continue;
    rows.push({ y, left, right });
    x0 = Math.min(x0, left);
    x1 = Math.max(x1, right);
  }
  if (!rows.length) return;
  const y0 = rows[0]!.y;
  const figure = rows.at(-1)!.y + 1 - y0;
  const aspect = figure / (x1 - x0);
  const head = figure * (aspect >= 1.9 ? 0.17 : aspect >= 1.35 ? 0.26 : 0.42);
  const band = rows.filter(r => r.y <= y0 + Math.round(head));
  const center = (Math.min(...band.map(r => r.left)) + Math.max(...band.map(r => r.right))) / 2;
  const edge = Math.max(1, Math.min(x1 - x0, Math.round(head / 0.74)));
  return { width: edge, height: edge,
    left: Math.max(0, Math.min(width - edge, Math.round(center - edge / 2))),
    top: Math.max(0, Math.min(height - edge, Math.round(y0 - edge * 0.08))) };
}

async function thumbnail(source: Source) {
  const data = await source.read();
  const format = detectImageFormat(data);
  if (!format) return;
  const { default: sharp } = await import("sharp");
  let image = sharp(data, { failOn: "warning", limitInputPixels: MOBILE_IMAGE_PIXELS });
  const meta = await image.metadata();
  if (meta.format !== format.format || (meta.pages ?? 1) !== 1) return;
  if (source.portrait) {
    const pixels = await image.rotate().resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const frame = headFrame(pixels.data, pixels.info.width, pixels.info.height);
    if (!frame) return;
    image = sharp(pixels.data, { raw: pixels.info }).extract(frame);
  }
  // 所有头像重新编码，不携带原素材、文件名、EXIF 或其它元数据。
  const bytes = await image.resize(192, 192, { withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 86 }).toBuffer();
  if (bytes.length <= 64 * 1024) return bytes.toString("base64");
}

export async function readMobileAvatar(roles: RoleAccess, rooms: MobileRooms | undefined, grant: MobileGrant,
  memberId: string | undefined, paused: ReadonlySet<string>, verify: () => void) {
  function resolve(): Source | undefined {
    const unavailable = () => new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "会话暂时不可用");
    if (grant.kind === "direct") {
      if (memberId || !grant.canSend || !grant.fromOrdinal)
        throw new AppError(403, "MOBILE_ACCESS_DENIED", "此手机没有会话权限");
      if (paused.has(grant.peer.roleId)) throw unavailable();
      return portrait(roles, grant.peer.roleId);
    }
    if (!rooms || paused.has(grant.chatId)) throw unavailable();
    const source = rooms.avatar(grant, memberId);
    if (!source || source.roleId === undefined) return source;
    if (paused.has(source.roleId)) throw unavailable();
    return portrait(roles, source.roleId, source.assetId);
  }
  const source = resolve();
  if (!source) return {};
  const dataBase64 = await thumbnail(source).catch(() => undefined);
  // 读文件和缩图期间可能撤权、离席、换装或更换群头像。
  verify();
  return dataBase64 && resolve()?.version === source.version ? { dataBase64 } : {};
}
