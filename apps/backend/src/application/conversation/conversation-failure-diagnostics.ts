import { AppError } from "../../domain/errors.js";
import { INLINE_PROTOCOL_FAULTS } from "../../domain/inline-think-tags.js";

/**
 * DL-207：模型调用失败的可观察诊断分类。
 *
 * 只依据 sse-reader / protocols 已经产出的白名单字段（`phase`、`status`、
 * `causeCode`、`reason`）和执行侧已产生的正文来分类，不读取凭据、请求正文、
 * 完整 URL 或原始异常文本。分类结果用于持久化到 execution_failed 事件与
 * 自主活动失败摘要，便于事后区分连接、HTTP、读流首事件、部分输出与截断。
 */
export type ModelFailureStage =
  | "fetch"
  | "http"
  | "sse_first_event"
  | "stream_partial"
  | "truncated"
  | "unknown";

export interface ModelFailureDiagnostics {
  stage: ModelFailureStage;
  /** 既有安全原因语义（沿用 runner 原判定，如 STREAM_INTERRUPTED）。 */
  reason: string | undefined;
  /** 已收到响应头时的 HTTP 状态。 */
  httpStatus: number | undefined;
  stopReason: string | undefined;
  timeoutPhase: "headers" | "stream" | undefined;
  /** 白名单内的底层网络 `cause.code`。 */
  causeCode: string | undefined;
  /** 失败前是否已经产生正文。 */
  partialOutput: boolean;
  /** 是否为显式不完整或缺少终态的截断。 */
  truncated: boolean;
  /** DL-209：这条请求当时走的是直连还是代理。 */
  route: OutboundRouteKind | undefined;
  /** DL-209：直连/代理的判定来源（off／bypass／unresolved／manual／environment／system）。 */
  routeSource: string | undefined;
}

export type OutboundRouteKind = "direct" | "proxy";

const SAFE_ROUTE_SOURCES = new Set([
  "off",
  "bypass",
  "unresolved",
  "manual",
  "environment",
  "system",
]);

/** 允许进入可观察字段的原因白名单。新增 INCOMPLETE_RESPONSE 以覆盖显式截断。 */
const SAFE_MODEL_FAILURE_REASONS = new Set([
  ...INLINE_PROTOCOL_FAULTS,
  "STREAM_TRUNCATED",
  "INCOMPLETE_RESPONSE",
  "MESSAGE_ERROR",
  "RESPONSE_FAILED",
  "ABORTED",
  "STREAM_ERROR",
  "content_policy_violation",
  "authentication_error",
  "permission_error",
  "rate_limit_exceeded",
  "invalid_request_error",
  "invalid_json_schema",
  "not_found_error",
  "server_error",
  "timeout",
  "api_error",
  "NETWORK_ERROR",
  "TypeError",
  "Error",
  "AbortError",
  "TimeoutError",
]);

const SAFE_STOP_REASONS = new Set([
  "stop", "end_turn", "stop_sequence", "tool_calls", "tool_use", "function_call",
  "length", "max_tokens", "max_output_tokens", "incomplete", "response.incomplete",
  "completed", "response.completed", "response.failed", "content_filter", "refusal",
  "safety", "recitation", "blocklist", "prohibited_content", "spii", "other",
  "malformed_function_call", "unexpected_tool_call", "model_armor", "continuation",
]);

export function safeModelStopReason(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_STOP_REASONS.has(value.toLowerCase()) ? value : undefined;
}

const STAGE_LABELS: Record<ModelFailureStage, string> = {
  fetch: "响应头前",
  http: "响应头",
  sse_first_event: "读流首事件",
  stream_partial: "读流中",
  truncated: "响应截断",
  unknown: "未知",
};

/** 只接受形如 UND_ERR_SOCKET / ENOTFOUND 的错误码，避免任意文本进入持久事件。 */
function safeCauseCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
    ? value
    : undefined;
}

function httpStatusOf(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

function failureDetails(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof AppError)) {
    return null;
  }
  const details = error.details;
  return details !== null && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : null;
}

export function modelFailureDiagnostics(
  error: unknown,
  partialText: string,
): ModelFailureDiagnostics {
  const details = failureDetails(error);
  const phase =
    details?.phase === "headers"
      ? ("headers" as const)
      : details?.phase === "stream"
        ? ("stream" as const)
        : undefined;
  const httpStatus = httpStatusOf(details?.status);
  const causeCode = safeCauseCode(details?.causeCode);
  const upstreamReason = details?.reason;
  const reason =
    error instanceof Error && error.message === "模型流中断"
      ? "STREAM_INTERRUPTED"
      : typeof upstreamReason === "string" &&
          SAFE_MODEL_FAILURE_REASONS.has(upstreamReason)
        ? upstreamReason
        : undefined;
  const truncated =
    reason === "STREAM_TRUNCATED" ||
    reason === "INCOMPLETE_RESPONSE" ||
    (error instanceof Error && error.message === "模型响应显式不完整");
  const partialOutput = partialText.length > 0;
  const route =
    details?.route === "direct" || details?.route === "proxy"
      ? details.route
      : undefined;
  const routeSource =
    typeof details?.routeSource === "string" &&
    SAFE_ROUTE_SOURCES.has(details.routeSource)
      ? details.routeSource
      : undefined;
  let stage: ModelFailureStage;
  if (truncated) {
    stage = "truncated";
  } else if (phase === "stream") {
    stage = partialOutput ? "stream_partial" : "sse_first_event";
  } else if (httpStatus !== undefined && httpStatus >= 400) {
    stage = "http";
  } else if (phase === "headers") {
    stage = "fetch";
  } else {
    stage = "unknown";
  }
  const timeoutPhase = error instanceof AppError && error.code === "MODEL_REQUEST_TIMEOUT" ? phase : undefined;
  const stopReason = safeModelStopReason(details?.stopReason);
  return { stage, reason, httpStatus, stopReason, timeoutPhase, causeCode, partialOutput, truncated, route, routeSource };
}

/**
 * 生成写入 execution_failed 事件的 `modelErrorReason`。
 *
 * 保留既有原因语义，并把阶段与白名单 cause code 放进同一个可观察值，
 * 例如 `fetch:TypeError:UND_ERR_CONNECT_TIMEOUT`、
 * `stream_partial:STREAM_INTERRUPTED:UND_ERR_SOCKET`、
 * `truncated:STREAM_TRUNCATED`。没有诊断信号时返回 undefined，保持旧行为。
 */
export function formatModelFailureReason(
  diagnostics: ModelFailureDiagnostics,
): string | undefined {
  const { stage, reason, causeCode, httpStatus, stopReason, timeoutPhase, route, routeSource } = diagnostics;
  const base =
    reason ??
    causeCode ??
    (httpStatus === undefined ? undefined : `http_${httpStatus}`);
  if (timeoutPhase !== undefined) return `timeout:${timeoutPhase}`;
  if (stage === "unknown") {
    return base;
  }
  const tokens: string[] = [stage];
  if (base !== undefined) {
    tokens.push(base);
  }
  if (causeCode !== undefined && causeCode !== base) {
    tokens.push(causeCode);
  }
  if (stopReason !== undefined) tokens.push(`stop=${stopReason}`);
  // DL-209：记录当时走的是直连还是代理，事后才能判断到底是链路问题还是配置问题。
  if (route !== undefined) {
    tokens.push(
      routeSource === undefined ? `via=${route}` : `via=${route}:${routeSource}`,
    );
  }
  return tokens.join(":");
}

/** 生成自主活动失败摘要；只含分类标签与白名单字段。 */
export function formatModelFailureSummary(
  diagnostics: ModelFailureDiagnostics,
): string {
  const parts = [`阶段：${STAGE_LABELS[diagnostics.stage]}`];
  if (diagnostics.httpStatus !== undefined) {
    parts.push(`HTTP ${diagnostics.httpStatus}`);
  }
  if (diagnostics.causeCode !== undefined) {
    parts.push(`网络码 ${diagnostics.causeCode}`);
  } else if (diagnostics.reason !== undefined) {
    parts.push(`原因 ${diagnostics.reason}`);
  }
  if (diagnostics.partialOutput) {
    parts.push("已部分输出");
  }
  if (diagnostics.truncated && diagnostics.stage !== "truncated") {
    parts.push("响应截断");
  }
  return `模型请求失败（${parts.join("；")}）`;
}
