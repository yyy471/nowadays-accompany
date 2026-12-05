import type { ModelImageAttachment } from "../../domain/model.js";

/** 送入对话模型前限制长边与编码体积，原文件仍在受管目录保留原样。 */
export const MODEL_IMAGE_MAX_EDGE = 1568;
export const MODEL_IMAGE_FAST_BYTES = 2 * 1024 * 1024;
export const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

export interface ImageDimensions {
  width?: number | null;
  height?: number | null;
}

/**
 * 将磁盘原图转为适合对话模型读取的多模态载荷：
 * - 小图（宽高已知且 <= 1568px、体积 <= 2 MiB）原样直出，不额外加载 sharp；
 * - 大图按长边 <= 1568px 等比缩放，必要时压成 JPEG 控制在 4 MiB 内。
 */
export async function encodeModelImage(
  data: Buffer,
  mediaType: string,
  dimensions?: ImageDimensions,
): Promise<ModelImageAttachment> {
  const knownWidth = dimensions?.width ?? null;
  const knownHeight = dimensions?.height ?? null;
  const knownWithinEdge =
    knownWidth !== null &&
    knownHeight !== null &&
    knownWidth <= MODEL_IMAGE_MAX_EDGE &&
    knownHeight <= MODEL_IMAGE_MAX_EDGE;
  if (knownWithinEdge && data.length <= MODEL_IMAGE_FAST_BYTES) {
    return {
      mediaType,
      dataBase64: data.toString("base64"),
    };
  }

  const { default: sharp } = await import("sharp");
  const base = sharp(data, { failOn: "error" }).rotate();
  const meta = await base.metadata();
  const width = meta.width ?? knownWidth ?? 0;
  const height = meta.height ?? knownHeight ?? 0;
  if (
    width > 0 &&
    height > 0 &&
    width <= MODEL_IMAGE_MAX_EDGE &&
    height <= MODEL_IMAGE_MAX_EDGE &&
    data.length <= MODEL_IMAGE_FAST_BYTES
  ) {
    return {
      mediaType,
      dataBase64: data.toString("base64"),
    };
  }

  const resized = sharp(data, { failOn: "error" })
    .rotate()
    .resize({
      width: MODEL_IMAGE_MAX_EDGE,
      height: MODEL_IMAGE_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    });

  if (mediaType === "image/png") {
    const png = await resized.clone().png({ compressionLevel: 9 }).toBuffer();
    if (png.length <= MODEL_IMAGE_MAX_BYTES) {
      return { mediaType: "image/png", dataBase64: png.toString("base64") };
    }
  } else if (mediaType === "image/webp") {
    const webp = await resized.clone().webp({ quality: 84 }).toBuffer();
    if (webp.length <= MODEL_IMAGE_MAX_BYTES) {
      return { mediaType: "image/webp", dataBase64: webp.toString("base64") };
    }
  }

  const jpeg = await resized.clone().jpeg({ quality: 85, mozjpeg: true }).toBuffer();
  if (jpeg.length <= MODEL_IMAGE_MAX_BYTES) {
    return { mediaType: "image/jpeg", dataBase64: jpeg.toString("base64") };
  }
  const compact = await sharp(data, { failOn: "error" })
    .rotate()
    .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 75, mozjpeg: true })
    .toBuffer();
  return {
    mediaType: "image/jpeg",
    dataBase64: compact.toString("base64"),
  };
}
