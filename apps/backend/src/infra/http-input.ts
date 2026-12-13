import type { IncomingMessage } from "node:http";
import { AppError } from "../domain/errors.js";

export class HttpError extends AppError {
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(status, code, message, details);
    this.name = "HttpError";
  }
}

/** 公共读取层只处理输入的实际字节和格式。路由守卫在读完后、使用数据前复验。 */
export async function readRequestBytes(
  request: IncomingMessage, maxBytes: number, tooLarge: string, afterRead?: (request: IncomingMessage) => void,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, "PAYLOAD_TOO_LARGE", tooLarge);
    chunks.push(buffer);
  }
  afterRead?.(request);
  return Buffer.concat(chunks, size);
}

export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = 1024 * 1024,
  options: { optional?: boolean; afterRead?: (request: IncomingMessage) => void } = {},
): Promise<unknown> {
  const contentType = request.headers["content-type"];
  const requireJson = () => {
    if (typeof contentType !== "string" || !contentType.toLowerCase().startsWith("application/json"))
      throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "请求必须使用 application/json");
  };
  if (!options.optional) requireJson();
  const bytes = await readRequestBytes(request, maxBytes, `请求体超过 ${maxBytes / (1024 * 1024)} MiB 上限`, options.afterRead);
  if (!bytes.length) {
    if (options.optional) return {};
    throw new HttpError(400, "EMPTY_BODY", "请求体不能为空");
  }
  if (options.optional) requireJson();
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "请求体不是有效 JSON");
  }
}
