import type { ConversationToolOutcome } from "../../domain/conversation.js";
import { TOOL_RESULT_LIMIT, truncateText } from "../../domain/tool-outcome.js";
import type { RolePaths } from "../../infra/backend-paths.js";
import { MAX_TOOL_IMAGE_BYTES, saveToolImage } from "../../infra/tool-image-files.js";
import { detectImageFormat, inspectImage } from "../media/image-inspect.js";

export const MAX_TOOL_IMAGES = 4;
export const MAX_TOOL_IMAGES_BYTES = 16 * 1024 * 1024;
const limitInputPixels = 16 * 1024 * 1024;

type Block = { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
export interface ToolImageReference {
  id: string;
  sha256: string;
  byteSize: number;
  mediaType: string;
  width: number;
  height: number;
}

export interface ToolImageReceipt {
  kind: "tool_images";
  summary: string;
  images: ToolImageReference[];
}

function imageContent(value: unknown): Block[] | undefined {
  const blocks = Array.isArray(value) ? value : (value as { content?: unknown } | null)?.content;
  return Array.isArray(blocks) && blocks.some(block => block?.type === "image") ? blocks : undefined;
}

// 图片回执只采纳有限的文字块。结构化镜像、二进制块、元数据和工具自报的文件路径都不展开。
function summary(blocks: Block[], privateValues: readonly string[]): string {
  let text = "";
  for (const block of blocks) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    let part = block.text.slice(0, TOOL_RESULT_LIMIT * 2 + 128);
    for (const secret of privateValues) part = part.replaceAll(secret, "[已脱敏]");
    part = part
      .replace(/data:image\/[^,\s]+,\S*|(?:iVBORw0KGgo|\/9j\/|UklGR)[a-z0-9+/=]+|[a-z0-9+/]{64,}={0,2}/gi, "[已移除图片数据]")
      .replace(/(?:authorization|bearer|cookie|password|api[_-]?key|token|secret)["']?\s*[:= ]\s*[^\r\n]*/gi, "[已脱敏]");
    text += (text ? "\n" : "") + part;
    if (text.length > TOOL_RESULT_LIMIT * 2) break;
  }
  return truncateText(text, TOOL_RESULT_LIMIT);
}

/** MCP、受管工具及工程工具共享此入口。非图片回执完全沿用原适配器。 */
export async function captureToolImages(
  paths: RolePaths, response: unknown, success = true, privateValues: readonly string[] = [],
): Promise<ToolImageReceipt | undefined> {
  const blocks = imageContent(response);
  if (!blocks) return undefined;
  const images: ToolImageReference[] = [];
  let seen = 0;
  let bytes = 0;
  for (const block of blocks) {
    if (block?.type !== "image") continue;
    if (++seen > MAX_TOOL_IMAGES || !success) continue;
    const { data, mimeType } = block;
    if (typeof data !== "string" || !data || typeof mimeType !== "string" ||
        data.length > 4 * Math.ceil(MAX_TOOL_IMAGE_BYTES / 3) || data.length % 4 !== 0) continue;
    const size = Buffer.byteLength(data, "base64");
    if (size > MAX_TOOL_IMAGE_BYTES || bytes + size > MAX_TOOL_IMAGES_BYTES) continue;
    bytes += size;
    try {
      const buffer = Buffer.from(data, "base64");
      if (buffer.length !== size || buffer.toString("base64") !== data ||
          detectImageFormat(buffer)?.mediaType !== mimeType.toLowerCase()) continue;
      const { mediaType, width, height } = await inspectImage(buffer, "tool-image", { limitInputPixels });
      images.push({ ...saveToolImage(paths, buffer), mediaType, width, height });
    } catch { /* 坏图、链接、磁盘错误都不改变已知工具状态，也不泄漏本机错误。 */ }
  }
  const skipped = seen - images.length;
  const notice = skipped ? `[有 ${skipped} 张工具图片因调用失败、格式无效、超限或保存失败而未提供，请勿猜测画面]` : "";
  return { kind: "tool_images", summary: [summary(blocks, privateValues), notice].filter(Boolean).join("\n"), images };
}

/** 在前后台分流结算前统一收口，受管工具可直接交回标准 content 或内容块数组。 */
export async function prepareToolOutcome(paths: RolePaths, outcome: ConversationToolOutcome): Promise<ConversationToolOutcome> {
  const { status, diagnosticCode } = outcome;
  const receipt = await captureToolImages(paths, outcome.rawResponse, status === "success")
    ?? await captureToolImages(paths, outcome.adaptedResult, status === "success");
  return receipt ? { status, adaptedResult: receipt, ...(diagnosticCode && { diagnosticCode }) } : outcome;
}
