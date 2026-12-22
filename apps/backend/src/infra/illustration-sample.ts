import { AppError } from "../domain/errors.js";

/** 仅接收本机用户选取的静态图片。完整解码并去掉元数据后，才允许存储或按授权外发。 */
export async function decodeIllustrationSample(value: string) {
  try {
    const encoded = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/u.exec(value)?.[1];
    if (!encoded || encoded.length > 11_184_812) throw Error("INVALID_SAMPLE");
    const input = Buffer.from(encoded, "base64");
    if (input.length > 8 * 1024 * 1024) throw Error("SAMPLE_TOO_LARGE");
    const { default: sharp } = await import("sharp");
    const image = sharp(input, { limitInputPixels: 16 * 1024 * 1024, failOn: "warning" });
    const info = await image.metadata();
    if (!["png", "jpeg", "webp"].includes(info.format) || (info.pages ?? 1) !== 1) throw Error("INVALID_SAMPLE");
    const data = await image.rotate().resize(1536, 1536, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 93 }).toBuffer();
    return { media: "image/webp", data };
  } catch {
    throw new AppError(400, "STORY_SAMPLE_INVALID", "请选择 8 MB、1600 万像素以内的 PNG、JPEG 或 WebP 静态图片。");
  }
}
