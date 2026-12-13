import { AppError } from "../domain/errors.js";
import { outboundFetch } from "./outbound-fetch.js";
import { boundedBody } from "./response-body.js";

export async function cloudMediaRequest(baseUrl: string, token: string | undefined, path: string, signal: AbortSignal, input?: object) {
  const response = await outboundFetch(baseUrl.replace(/\/+$/, "") + path, {
    method: input ? "POST" : "GET", signal, redirect: "manual",
    headers: { ...(token && { authorization: "Bearer " + token }), ...(input && { "content-type": "application/json" }) },
    ...(input && { body: JSON.stringify(input) }),
  });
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

export async function cloudModels(baseUrl: string, token: string | undefined, signal: AbortSignal) {
  const body = await json(await cloudMediaRequest(baseUrl, token, "/models", signal), signal, 8 * 1024 * 1024);
  if (!Array.isArray(body?.data)) throw new AppError(502, "CLOUD_MODELS_INVALID", "无法读取型号清单，可手填型号后试用");
  return body.data.map((v: { id?: string }) => v?.id).filter((id: unknown) => typeof id === "string" && id.length <= 300) as string[];
}

/** 只接收内联图片，避免携带服务令牌跟随第三方下载地址。 */
export async function generateCloudImage(baseUrl: string, token: string | undefined, input: {
  model: string; prompt: string; width: number; height: number;
}, signal: AbortSignal) {
  const response = await cloudMediaRequest(baseUrl, token, "/images/generations", signal, {
    model: input.model, prompt: input.prompt, size: input.width + "x" + input.height, n: 1,
    ...(!/^gpt-image-/i.test(input.model) && { response_format: "b64_json" }),
  });
  const result = await json(response, signal, 46 * 1024 * 1024);
  const encoded = result?.data?.[0]?.b64_json;
  if (typeof encoded !== "string" || !encoded.length) throw new AppError(502, "IMAGE_GENERATION_FAILED", "云端生图需返回 b64_json 图片");
  const data = Buffer.from(encoded, "base64");
  if (!data.length || data.length > 32 * 1024 * 1024) throw new AppError(502, "IMAGE_GENERATION_FAILED", "图片为空或超过 32 MiB");
  const mediaType = data[0] === 255 ? "image/jpeg" : data.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : "image/png";
  return { data, mediaType, width: input.width, height: input.height };
}
