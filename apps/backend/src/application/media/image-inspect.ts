import { AppError } from "../../domain/errors.js";
import type { InspectedImage } from "../../domain/appearance.js";

import { detectImageFormat } from "../../infra/media-formats.js";
export { detectImageFormat, type SupportedImageFormat } from "../../infra/media-formats.js";

/**
 * 只校验格式受支持且像素可完整解码，不检查图片内容、透明通道或分辨率是否适合角色。
 */
export async function inspectImage(
  data: Buffer,
  fileName: string,
  limits?: { limitInputPixels: number },
): Promise<InspectedImage> {
  const supported = detectImageFormat(data);
  if (supported === null) {
    throw new AppError(400, "IMAGE_FORMAT_UNSUPPORTED", "图片格式不受支持", {
      fileName,
    });
  }
  try {
    // sharp / libvips 原生库仅在真正解码图片时按需加载，避免拖慢后端冷启动（410 R2-12）。
    const { default: sharp } = await import("sharp");
    // animated 让多帧 WebP 解码全部帧，避免只验证首帧。
    const options = { failOn: limits ? "warning" as const : "error" as const, animated: true, ...limits };
    const image = sharp(data, options);
    const metadata = await image.metadata();
    // 多帧图片的 height 是全部帧的总高度，单帧画布高度在 pageHeight。
    const height = metadata.pageHeight ?? metadata.height;
    if (
      metadata.format !== supported.format ||
      !isValidDimension(metadata.width) ||
      !isValidDimension(height)
    ) {
      throw new Error("IMAGE_METADATA_INVALID");
    }
    // metadata() 只读文件头，再由 libvips 完整解码像素以确认文件确实可读。
    await sharp(data, options).stats();
    return {
      mediaType: supported.mediaType,
      extension: supported.extension,
      width: metadata.width,
      height,
    };
  } catch {
    throw new AppError(400, "IMAGE_DECODE_FAILED", "图片无法解码", {
      fileName,
    });
  }
}

function isValidDimension(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}
