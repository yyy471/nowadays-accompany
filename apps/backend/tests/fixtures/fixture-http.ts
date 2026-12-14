import assert from "node:assert/strict";
import { listen } from "../../src/bootstrap/app.js";
import type { Fixture } from "./conversation-fixture.js";

export interface ApiResult {
  status: number;
  raw: string;
  body: Record<string, unknown>;
}

// 只启动真实的本机 HTTP 服务。夹具的关闭和重启顺序由各用例负责。
export async function start(fixture: Fixture): Promise<string> {
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

// 保留原始响应供脱敏断言，不替测试执行停机、恢复或重试。
export async function api(base: string, method: string, route: string, body?: unknown): Promise<ApiResult> {
  const response = await fetch(`${base}${route}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return { status: response.status, raw, body: raw.length === 0 ? {} : JSON.parse(raw) };
}

export function errorOf(result: ApiResult) {
  const error = result.body.error as { code: string; details?: Record<string, unknown> } | undefined;
  assert.ok(error, `响应不是结构化错误：${result.raw}`);
  return { code: error.code, details: error.details };
}

export function errorCode(result: ApiResult): string {
  return (result.body.error as { code?: string } | undefined)?.code ?? "";
}
