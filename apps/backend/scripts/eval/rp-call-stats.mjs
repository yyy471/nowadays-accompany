const amount = n => Number.isFinite(n) && n >= 0;

// 用量帧是累计值。后帧少报的字段不覆盖已有读数，明确的 0 则应当保留。
export function recordUsage(call, event) {
  for (const key of ["inputTokens", "outputTokens", "cachedTokens", "visibleOutputTokens", "reasoningTokens", "costUsd"]) {
    if (amount(event[key])) call[key === "inputTokens" ? "input" : key === "outputTokens" ? "output" : key] = event[key];
  }
}

export function p95(values) {
  if (!values.length || !values.every(amount)) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}

const timeout = call => call.timeout === true || [call.error, call.errorCode, call.reason, call.status]
  .some(code => typeof code === "string" && /timeout|timed_out/iu.test(code));
export const failedCall = call => !!(call.error || call.errorCode || call.ok === false || timeout(call) ||
  ["failed", "aborted", "unsettled", "cancelled"].includes(call.status) ||
  /^(?:length|max_tokens|max_output_tokens)$/iu.test(call.stop ?? call.stopReason ?? ""));

function count(items) {
  const missing = key => items.filter(c => !amount(c[key])).length;
  const reported = key => items.reduce((n, c) => amount(c[key]) ? (n ?? 0) + c[key] : n, null);
  // 部分回执只能给出已报告合计。缺失时不推算总费用，也不从输出总量倒算思考量。
  const total = key => items.length && !missing(key) ? reported(key) : null;
  return {
    calls: items.length, failed: items.filter(failedCall).length,
    input: reported("input"), output: reported("output"),
    missingUsage: items.filter(c => !amount(c.input) || !amount(c.output)).length,
    reasoningTokens: total("reasoningTokens"), reportedReasoningTokens: reported("reasoningTokens"),
    unknownReasoningCalls: missing("reasoningTokens"), zeroReasoningCalls: items.filter(c => c.reasoningTokens === 0).length,
    costUsd: total("costUsd"), reportedCostUsd: reported("costUsd"), unknownCostCalls: missing("costUsd"),
    totalMs: total("ms"), p95Ms: p95(items.map(c => c.ms)),
  };
}

// 每次尝试在 all 中只计一次。失败、超时与重试可以重叠，分别列出供复核。
export function summarizeCalls(calls) {
  const primary = c => ["scene", "phone", "main", "autonomy", "diary"].includes(c.kind);
  const auxiliary = calls.filter(c => c.kind === "scene_extraction");
  return {
    all: count(calls), primary: count(calls.filter(primary)),
    extraction: { ...count(auxiliary), withCandidate: auxiliary.filter(c => c.hasPatch).length,
      rejected: auxiliary.reduce((n, c) => n + (c.rejectedCount ?? 0), 0) },
    other: count(calls.filter(c => !primary(c) && c.kind !== "scene_extraction")),
    failures: count(calls.filter(failedCall)), timeouts: count(calls.filter(timeout)),
    retries: count(calls.filter(c => c.retry === true || c.attempt > 1)),
  };
}
