import { AppError } from "../../domain/errors.js";
import { detectImageFormat } from "../../infra/media-formats.js";

/** 客户端只提交方形裁剪稿。重新解码并转为静态缩略图，不保留原图元数据。 */
export async function prepareRoomAvatar(source: string): Promise<Buffer> {
  const prefix = "data:image/png;base64,";
  const invalid = () => new AppError(400, "INVALID_ROOM_AVATAR", "群头像无法读取，请重新选择图片");
  if (!source.startsWith(prefix)) throw invalid();
  const data = Buffer.from(source.slice(prefix.length), "base64");
  if (detectImageFormat(data)?.format !== "png") throw invalid();
  const { default: sharp } = await import("sharp");
  try {
    const image = sharp(data, { limitInputPixels: 512 * 512, failOn: "warning" });
    const { width, height } = await image.metadata();
    if (!width || width !== height) throw invalid();
    return await image.webp({ quality: 92 }).toBuffer();
  } catch {
    throw invalid();
  }
}
