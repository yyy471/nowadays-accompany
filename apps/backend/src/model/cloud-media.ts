import type { OutboundNetwork } from "./outbound-network.js";
import { detectImageFormat } from "../infra/media-formats.js";
import { validateCloudImageSize } from "../domain/cloud-image-size.js";
import { AppError } from "../domain/errors.js";
import { outboundFetch } from "./outbound-fetch.js";
import { boundedBody } from "./response-body.js";

export async function cloudMediaRequest(baseUrl: string, token: string | undefined, path: string, signal: AbortSignal, input?: object, outbound?: OutboundNetwork) {
  const response = await outboundFetch(baseUrl.replace(/\/+$/, "") + path, {
    method: input ? "POST" : "GET", signal, redirect: "manual",
    headers: { ...(token && { authorization: "Bearer " + token }), ...(input && !(input instanceof FormData) && { "content-type": "application/json" }) },
    ...(input && { body: input instanceof FormData ? input : JSON.stringify(input) }),
  }, outbound);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new AppError(502, "CLOUD_MEDIA_FAILED", "云端媒体接口返回 HTTP " + response.status, { status: response.status });
  }
  return response;
}

async function json(response: Response, signal: AbortSignal, maxBytes: number) {
  const bytes = await boundedBody(response, maxBytes, signal, 20_000);
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw new AppError(502, "CLOUD_MEDIA_INVALID", "云端媒体接口未返回有效 JSON"); }
}

export async function cloudModels(baseUrl: string, token: string | undefined, signal: AbortSignal, outbound?: OutboundNetwork) {
  const body = await json(await cloudMediaRequest(baseUrl, token, "/models", signal, undefined, outbound), signal, 8 * 1024 * 1024);
  if (!Array.isArray(body?.data)) throw new AppError(502, "CLOUD_MODELS_INVALID", "无法读取型号清单，可手填型号后试用");
  return body.data.map((v: { id?: string }) => v?.id).filter((id: unknown) => typeof id === "string" && id.length <= 300) as string[];
}

/** 只接收内联图片，避免携带服务令牌跟随第三方下载地址。 */
export async function generateCloudImage(baseUrl: string, token: string | undefined, input: {
  model: string; prompt: string; width: number; height: number;
  quality?: "medium" | "high";
  references?: Array<{ media: string; data: Buffer }>;
  onUsage?: (usage: { inputTokens: number; outputTokens: number; imageTokens: number | null }) => void;
}, signal: AbortSignal, outbound?: OutboundNetwork) {
  validateCloudImageSize(input.model, input.width, input.height);
  const options = {
    model: input.model, prompt: input.prompt, size: input.width + "x" + input.height, n: 1,
    ...(input.quality && { quality: input.quality }),
    ...(!/^(gpt-image-|chatgpt-image-latest$)/i.test(input.model) && { response_format: "b64_json" }),
  };
  let form: FormData | undefined;
  if (input.references?.length) {
    form = new FormData();
    for (const [key, value] of Object.entries(options)) form.append(key, String(value));
    for (const [i, ref] of input.references.entries()) {
      form.append("image[]", new Blob([new Uint8Array(ref.data)], { type: ref.media }), "ref-" + i + "." + ref.media.split("/")[1]);
    }
  }
  const response = await cloudMediaRequest(baseUrl, token, form ? "/images/edits" : "/images/generations",
    signal, form ?? options, outbound).catch(error => {
    if (form && error instanceof AppError && error.code === "CLOUD_MEDIA_FAILED" &&
        [400, 404, 405, 413, 415, 422].includes(Number((error.details as { status?: number })?.status))) {
      throw new AppError(422, "IMAGE_REFERENCE_REJECTED", "服务拒绝了带图请求。请核对型号、参考图上限和图片编辑接口。本次没有自动重试。");
    }
    throw error;
  });
  const result = await json(response, signal, 46 * 1024 * 1024);
  const usage = result?.usage;
  if (input.onUsage && Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0 &&
    Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0) {
    const images = usage.input_tokens_details?.image_tokens;
    input.onUsage({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
      imageTokens: !form ? 0 : Number.isSafeInteger(images) && images >= 0 && images <= usage.input_tokens ? images : null });
  }
  const encoded = result?.data?.[0]?.b64_json;
  if (typeof encoded !== "string" || !encoded.length) throw new AppError(502, "IMAGE_GENERATION_FAILED", "云端生图需返回 b64_json 图片");
  const data = Buffer.from(encoded, "base64");
  if (!data.length || data.length > 32 * 1024 * 1024) throw new AppError(502, "IMAGE_GENERATION_FAILED", "图片为空或超过 32 MiB");
  const format = detectImageFormat(data);
  if (!format) throw new AppError(502, "IMAGE_GENERATION_FAILED", "云端返回了不支持的图片格式");
  try {
    const { default: sharp } = await import("sharp");
    const image = sharp(data, { limitInputPixels: 8294400, failOn: "warning" });
    const meta = await image.metadata();
    if (meta.format !== format.format || !meta.width || !meta.height || (meta.pages ?? 1) > 1) throw Error("INVALID_IMAGE");
    // 容器头不能证明完整性。解码为小图验证截断或伪造的图片。
    await image.resize(1, 1).raw().toBuffer();
    return { data, mediaType: format.mediaType, width: meta.width, height: meta.height };
  } catch {
    throw new AppError(502, "IMAGE_GENERATION_FAILED", "云端返回的图片无法解码或超出尺寸限制");
  }
}
