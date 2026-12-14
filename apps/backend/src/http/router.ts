import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setBodyReadHook } from "./body.js";
import {
  HttpError,
  isBinaryResponse,
  writeBinary,
  writeError,
  writeJson,
  type RouteResponse,
} from "./errors.js";

export interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  params: Record<string, string>;
}

export type RouteHandler = (
  context: RouteContext,
) => RouteResponse | undefined | Promise<RouteResponse | undefined>;

/** 注册时的统一包装，用于把配置写入挂到同一套状态校验上。 */
export type RouteGuard = (
  method: string,
  pattern: string,
  handler: RouteHandler,
) => RouteHandler;

interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: RouteHandler;
}

export class Router {
  private readonly routes: Route[] = [];
  private readonly allowedOrigins: readonly string[];
  private guard: RouteGuard | null = null;

  constructor(
    private readonly hostToken?: string,
    allowedOrigins: readonly string[] | undefined = undefined,
    private readonly isDraining?: () => boolean,
  ) {
    this.allowedOrigins = (allowedOrigins ?? []).map((origin) =>
      origin.trim().replace(/\/+$/, "").toLowerCase(),
    );
  }

  setGuard(guard: RouteGuard): this {
    this.guard = guard;
    return this;
  }

  add(method: string, pattern: string, rawHandler: RouteHandler): this {
    const keys: string[] = [];
    const source = pattern
      .split("/")
      .map((segment) => {
        if (segment.startsWith("*")) {
          keys.push(segment.slice(1));
          return "(.+)";
        }
        if (segment.startsWith(":")) {
          keys.push(segment.slice(1));
          return "([^/]+)";
        }
        return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    const handler =
      this.guard === null ? rawHandler : this.guard(method, pattern, rawHandler);
    this.routes.push({
      method,
      regex: new RegExp(`^${source}$`),
      keys,
      handler,
    });
    return this;
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      writeError(
        response,
        new HttpError(400, "INVALID_URL", "请求地址格式不正确"),
      );
      return;
    }
    const origin = request.headers.origin;
    response.setHeader("vary", "Origin");
    if (origin !== undefined) {
      // 默认只信任桌面壳；file:// 与未显式配置的 localhost 来源一律拒绝。
      const normalized = origin.trim().replace(/\/+$/, "").toLowerCase();
      const desktopBundle = /^(?:desk|app):\/\/bundle$/.test(normalized);
      if (!desktopBundle && !this.allowedOrigins.includes(normalized)) {
        writeError(response, new HttpError(403, "ORIGIN_DENIED", "请求来源不受支持"));
        return;
      }
      response.setHeader("access-control-allow-origin", origin);
    }
    // 资产请求必须按清单中的原路径匹配，避免 URL 规范化先将其改写为其他路由。
    const rawPath = request.url?.split("?", 1)[0];
    if (rawPath && /^\/v1\/extensions\/[^/]+\/ui\//.test(rawPath) && rawPath !== url.pathname) {
      writeError(response, new HttpError(404, "EXTENSION_ASSET_NOT_FOUND", "此扩展资源不可用"));
      return;
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type, last-event-id, x-nowadays-host-token",
      });
      response.end();
      return;
    }
    if (this.hostToken && url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/v1/internal/")) {
      const actual = Buffer.from(String(request.headers["x-nowadays-host-token"] ?? ""));
      const expected = Buffer.from(this.hostToken);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        writeError(response, new HttpError(401, "HOST_TOKEN_INVALID", "宿主会话凭证无效"));
        return;
      }
    }
    for (const route of this.routes) {
      if (route.method !== request.method) {
        continue;
      }
      const match = route.regex.exec(url.pathname);
      if (!match) {
        continue;
      }
      try {
        // 停机后仅接收已派发模型的租约释放。读取慢请求体的期间也可能开始停机。
        if (this.isDraining && !(route.method === "POST" && url.pathname === "/v1/internal/model-proxy/release")) {
          const check = () => {
            if (this.isDraining?.()) throw new HttpError(503, "BACKEND_SHUTTING_DOWN", "后端正在关闭");
          };
          check();
          if (route.method !== "GET") setBodyReadHook(request, check);
        }
        const params: Record<string, string> = {};
        route.keys.forEach((key, index) => {
          try {
            params[key] = decodeURIComponent(match[index + 1] ?? "");
          } catch {
            throw new HttpError(400, "INVALID_PATH_ENCODING", "路径参数编码无效");
          }
        });
        const result = await route.handler({ request, response, url, params });
        if (result !== undefined) {
          if (isBinaryResponse(result)) {
            writeBinary(response, result);
          } else {
            writeJson(response, result);
          }
        }
      } catch (error) {
        if (response.headersSent) {
          response.end();
          return;
        }
        writeError(response, error);
      }
      return;
    }
    writeError(
      response,
      new HttpError(404, "NOT_FOUND", "未找到请求的接口"),
    );
  }
}
