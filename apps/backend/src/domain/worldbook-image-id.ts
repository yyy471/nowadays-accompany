import { createHash } from "node:crypto";
import type { WorldbookImage } from "./worldbook.js";

export function worldbookImageId(image: WorldbookImage): string {
  return createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
}
