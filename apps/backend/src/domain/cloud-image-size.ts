import { AppError } from "./errors.js";

// 兼容服务的自定义型号保留其自身尺寸规则，只约束已知型号与快照。
export function validateCloudImageSize(model: string, width: number, height: number): void {
  const name = model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const size = width + "x" + height;
  const sizes = name === "dall-e-2" ? ["256x256", "512x512", "1024x1024"]
    : name === "dall-e-3" ? ["1024x1024", "1792x1024", "1024x1792"]
    : ["gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5", "chatgpt-image-latest"].includes(name)
      ? ["1024x1024", "1536x1024", "1024x1536"] : null;
  if (sizes && !sizes.includes(size)) {
    throw new AppError(400, "CLOUD_IMAGE_SIZE_INVALID", "该模型支持的图片尺寸为 " + sizes.join("、"));
  }
  if (["gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"].includes(name)) {
    const pixels = width * height;
    if (width % 16 !== 0 || height % 16 !== 0 || Math.max(width, height) > 3840 ||
        Math.max(width, height) > 3 * Math.min(width, height) || pixels < 655360 || pixels > 8294400) {
      throw new AppError(400, "CLOUD_IMAGE_SIZE_INVALID", "该模型不支持此尺寸，请尝试 1024x1024 或 1536x1024。");
    }
  }
}
