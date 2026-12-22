import { AppError } from "../domain/errors.js";
import type { Worldbook } from "../domain/worldbook.js";
import { worldbookImageId } from "../domain/worldbook-image-id.js";

const MAX_PIXELS = 16 * 1024 * 1024;

/** 配置入口完整解码用户配图，世界书运行时只读取已经验过的图片身份。 */
export async function validateWorldbookImages(books: Worldbook[]): Promise<void> {
  const checked = new Set<string>();
  for (const book of books) {
    for (const entry of book.entries) {
      const images = [entry.place?.image, ...(entry.visuals ?? []).map(item => item.image)];
      for (const image of images) {
        if (!image) continue;
        const id = worldbookImageId(image);
        if (checked.has(id)) continue;
        try {
          const { default: sharp } = await import("sharp");
          const reader = sharp(Buffer.from(image.data, "base64"), { limitInputPixels: MAX_PIXELS, failOn: "warning" });
          const metadata = await reader.metadata();
          if ((metadata.pages ?? 1) !== 1) throw new Error("WORLDBOOK_ANIMATED_IMAGE");
          await reader.stats();
        } catch {
          throw new AppError(400, "WORLDBOOK_IMAGE_DECODE_FAILED", "世界书配图无法解码或分辨率超限", { title: entry.title });
        }
        checked.add(id);
      }
    }
  }
}
