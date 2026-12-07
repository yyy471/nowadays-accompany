import assert from "node:assert/strict";
import test from "node:test";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import {
  formatModelFailureReason,
  formatModelFailureSummary,
  modelFailureDiagnostics,
} from "../../src/application/conversation/conversation-failure-diagnostics.js";

function failure(details: Record<string, unknown>, message = "模型请求失败") {
  return new ModelRequestFailedError(message, details);
}

test("header-phase network failure keeps cause code and hides raw details", () => {
  const error = failure({
    reason: "TypeError",
    phase: "headers",
    causeCode: "UND_ERR_CONNECT_TIMEOUT",
    raw: "raw exception secret",
    url: "https://internal.example/secret",
  });
  const diagnostics = modelFailureDiagnostics(error, "");

  assert.deepEqual(diagnostics, {
    stage: "fetch",
    reason: "TypeError",
    httpStatus: undefined,
    stopReason: undefined,
    timeoutPhase: undefined,
    causeCode: "UND_ERR_CONNECT_TIMEOUT",
    partialOutput: false,
    truncated: false,
    route: undefined,
    routeSource: undefined,
  });
  assert.equal(
    formatModelFailureReason(diagnostics),
    "fetch:TypeError:UND_ERR_CONNECT_TIMEOUT",
  );
  const summary = formatModelFailureSummary(diagnostics);
  assert.match(summary, /响应头前/);
  assert.match(summary, /UND_ERR_CONNECT_TIMEOUT/);
  assert.equal(summary.includes("raw exception secret"), false);
  assert.equal(summary.includes("internal.example"), false);
});

test("HTTP failure keeps status and safe reason", () => {
  const diagnostics = modelFailureDiagnostics(
    failure({ status: 503, reason: "server_error", phase: "headers" }),
    "",
  );

  assert.equal(diagnostics.stage, "http");
  assert.equal(diagnostics.httpStatus, 503);
  assert.equal(formatModelFailureReason(diagnostics), "http:server_error");
  assert.match(formatModelFailureSummary(diagnostics), /HTTP 503/);
});

test("stream failure before any text is classified as the first-event stage", () => {
  const diagnostics = modelFailureDiagnostics(
    failure(
      {
        reason: "TypeError",
        phase: "stream",
        status: 200,
        causeCode: "UND_ERR_SOCKET",
      },
      "模型流中断",
    ),
    "",
  );

  assert.equal(diagnostics.stage, "sse_first_event");
  assert.equal(diagnostics.reason, "STREAM_INTERRUPTED");
  assert.equal(diagnostics.partialOutput, false);
  assert.equal(
    formatModelFailureReason(diagnostics),
    "sse_first_event:STREAM_INTERRUPTED:UND_ERR_SOCKET",
  );
});

test("stream failure after text distinguishes partial output", () => {
  const diagnostics = modelFailureDiagnostics(
    failure(
      {
        reason: "TypeError",
        phase: "stream",
        status: 200,
        causeCode: "UND_ERR_SOCKET",
      },
      "模型流中断",
    ),
    "半句正文",
  );

  assert.equal(diagnostics.stage, "stream_partial");
  assert.equal(diagnostics.partialOutput, true);
  assert.equal(
    formatModelFailureReason(diagnostics),
    "stream_partial:STREAM_INTERRUPTED:UND_ERR_SOCKET",
  );
  assert.match(formatModelFailureSummary(diagnostics), /已部分输出/);
});

test("missing terminal event is classified as truncation", () => {
  const diagnostics = modelFailureDiagnostics(
    failure({ reason: "STREAM_TRUNCATED" }, "模型流未收到完整终态"),
    "半句正文",
  );

  assert.equal(diagnostics.stage, "truncated");
  assert.equal(diagnostics.truncated, true);
  assert.equal(
    formatModelFailureReason(diagnostics),
    "truncated:STREAM_TRUNCATED",
  );
});

test("explicitly incomplete response is classified as truncation", () => {
  const diagnostics = modelFailureDiagnostics(
    failure({ reason: "INCOMPLETE_RESPONSE", stopReason: "MAX_TOKENS" }),
    "",
  );

  assert.equal(diagnostics.stage, "truncated");
  assert.equal(diagnostics.truncated, true);
  assert.equal(
    formatModelFailureReason(diagnostics),
    "truncated:INCOMPLETE_RESPONSE:stop=MAX_TOKENS",
  );
});

test("non-whitelisted detail values are never surfaced", () => {
  const diagnostics = modelFailureDiagnostics(
    failure({
      reason: "raw exception secret",
      phase: "headers",
      causeCode: "lowercase secret",
      status: "500",
    }),
    "",
  );

  assert.equal(diagnostics.reason, undefined);
  assert.equal(diagnostics.causeCode, undefined);
  assert.equal(diagnostics.httpStatus, undefined);
  const rendered = JSON.stringify({
    reason: formatModelFailureReason(diagnostics),
    summary: formatModelFailureSummary(diagnostics),
  });
  assert.equal(rendered.includes("secret"), false);
});

test("errors without safe details keep the previous empty diagnostic behavior", () => {
  const diagnostics = modelFailureDiagnostics(new Error("boom"), "");
  assert.equal(diagnostics.stage, "unknown");
  assert.equal(formatModelFailureReason(diagnostics), undefined);
});

test("outbound route is recorded so direct and proxied failures stay distinguishable", () => {
  const proxied = modelFailureDiagnostics(
    failure({
      reason: "TypeError",
      phase: "headers",
      causeCode: "UND_ERR_CONNECT_TIMEOUT",
      route: "proxy",
      routeSource: "system",
    }),
    "",
  );
  assert.equal(proxied.route, "proxy");
  assert.equal(proxied.routeSource, "system");
  assert.equal(
    formatModelFailureReason(proxied),
    "fetch:TypeError:UND_ERR_CONNECT_TIMEOUT:via=proxy:system",
  );

  const direct = modelFailureDiagnostics(
    failure({ reason: "TypeError", phase: "headers", causeCode: "ENOTFOUND", route: "direct", routeSource: "off" }),
    "",
  );
  assert.equal(
    formatModelFailureReason(direct),
    "fetch:TypeError:ENOTFOUND:via=direct:off",
  );
});

test("unknown route values are dropped instead of persisted", () => {
  const diagnostics = modelFailureDiagnostics(
    failure({ phase: "headers", route: "carrier-pigeon", routeSource: "http://secret:8080" }),
    "",
  );
  assert.equal(diagnostics.route, undefined);
  assert.equal(diagnostics.routeSource, undefined);
  assert.equal(
    JSON.stringify(formatModelFailureReason(diagnostics)).includes("secret"),
    false,
  );
});
