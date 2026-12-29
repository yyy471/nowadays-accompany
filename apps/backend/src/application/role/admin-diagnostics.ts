import { z } from "zod";
import { TOKEN_USAGE_CATEGORIES, TOKEN_USAGE_RANGES, type TokenUsageTotalsView } from "../../domain/token-usage.js";
import type { MemoryBatchRecord } from "../../domain/memory.js";
import type { FeedDialogueAction } from "../../storage/conversation/feed-actions.js";
import type { AutonomyService } from "../conversation/autonomy-service.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { TokenUsageService } from "../resources/token-usage-service.js";
import { needsCredentialEntry } from "./admin-credentials.js";
import { delegatedTool } from "./admin-delegation.js";

export interface DiagnosticsDeps {
  tokenUsage: Pick<TokenUsageService, "getSummary">;
  memory: Pick<MemoryQueryService, "getStatus" | "listBatches">;
  autonomy: Pick<AutonomyService, "listFeedActivities">;
  conversation: { listFeedActions(roleId: string, limit: number, offset: number): FeedDialogueAction[] };
  mobileStatus(): {
    running: boolean; paired: boolean; roleCount: number; roomCount: number;
    liveEnabled: boolean; remoteRunning: boolean; awaitingApproval: boolean;
  } | null;
}

const key = z.string().trim().min(1).max(128);
const page = {
  limit: z.int().min(1).max(10).default(5),
  offset: z.int().min(0).max(1_000_000_000).default(0),
};
const schema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("usage"), range: z.enum(TOKEN_USAGE_RANGES).default("7d"),
    group: z.enum(["role", "model", "category", "day"]).default("role"),
    roleKey: key.optional(), modelKey: z.string().trim().min(1).max(1024).optional(),
    category: z.enum(TOKEN_USAGE_CATEGORIES).optional(), ...page,
  }),
  z.strictObject({ action: z.literal("feed"), roleId: key, source: z.enum(["dialogue", "autonomy"]).default("dialogue"), ...page }),
  z.strictObject({ action: z.literal("memory"), roleId: key, ...page }),
  z.strictObject({ action: z.literal("mobile") }),
]);

function code(value: string | null) {
  return !value || /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value) ? value : "UNKNOWN";
}

// 模型筛选键也包含模型名。保留厂商/型号，避免回显本机路径、地址或凭据。
function publicKey(value: string | null) {
  if (!value) return null;
  return value.split("::").some(part =>
    /\\|:\/\/|[a-z]:\/|(?:^|\s)\/|[\r\n]/iu.test(part) || needsCredentialEntry("app_settings", part)) ? null : value;
}

function publicName(value: string) {
  return publicKey(value)?.slice(0, 100) ?? "已隐藏";
}

// 保留账本的十进制字符串与缺报口径。费用按原币种分列，不把缺价当免费。
function totals(row: TokenUsageTotalsView) {
  const { totalTokens, inputTokens, outputTokens, cachedTokens, cacheHitRate, callCount,
    missingUsageCount, failedCallCount, diagnostics } = row;
  return {
    totalTokens, inputTokens, outputTokens, cachedTokens, cacheHitRate, callCount, missingUsageCount, failedCallCount,
    ...(diagnostics && {
      fees: { USD: diagnostics.fees.USD, CNY: diagnostics.fees.CNY },
      pricedCalls: diagnostics.pricedCalls, estimates: diagnostics.estimates,
      elapsedMs: diagnostics.elapsedMs, rateLimited: diagnostics.rateLimited,
      failures: Object.entries(diagnostics.failures).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([name, count]) => ({ code: code(name), count })),
    }),
  };
}

function batchInfo(batch: MemoryBatchRecord) {
  const { batchId, status, startedAt, finishedAt, attemptCount, lastErrorCode } = batch;
  return { batchId, status, startedAt, finishedAt, attemptCount, lastErrorCode: code(lastErrorCode) };
}

export function createDiagnosticsTool(deps: DiagnosticsDeps) {
  return delegatedTool({
    name: "app_diagnostics", schema, confirm: [],
    description: "查询用量、动态、记忆整理和手机连接概况。usage 默认近 7 日按角色，可按模型、用途或日期分组。feed 选对话或自主动态。memory 查队列和批次。用 nextOffset 续页。只读，不联网测试。",
    async prepare(args) {
      if (args.action === "mobile") {
        const status = deps.mobileStatus();
        if (!status) return { available: false };
        const { running, paired, roleCount, roomCount, liveEnabled, remoteRunning, awaitingApproval } = status;
        return { available: true, running, paired, roleCount, roomCount, liveEnabled, remoteRunning, awaitingApproval };
      }
      const { offset, limit } = args;
      const next = (more: boolean) => more ? offset + limit : null;
      if (args.action === "usage") {
        const { range, group, roleKey, category, modelKey } = args;
        const summary = deps.tokenUsage.getSummary({
          range, roleKey: roleKey ?? null, category: category ?? null, modelKey: modelKey ?? null,
        });
        const rows = { role: summary.byRole, category: summary.byCategory, model: summary.byModel, day: summary.daily }[group];
        const items = rows.slice(offset, offset + limit).map(row => {
          const usage = totals(row);
          if ("roleKey" in row) return { ...usage, roleKey: publicKey(row.roleKey), roleName: publicName(row.roleName), deleted: row.deleted };
          if ("modelKey" in row) return { ...usage, modelKey: publicKey(row.modelKey), modelName: publicName(row.modelName),
            resourceName: publicName(row.resourceName), deleted: row.deleted };
          if ("category" in row) return { ...usage, category: row.category };
          return { ...usage, date: row.date };
        });
        const applied = summary.appliedFilters;
        const filters = { roleKey: publicKey(applied.roleKey), modelKey: publicKey(applied.modelKey), category: applied.category };
        return { range, group, startDate: summary.startDate, endDate: summary.endDate, filters,
          totals: totals(summary.totals), items, nextOffset: next(rows.length > offset + limit) };
      }
      const { roleId } = args;
      if (args.action === "memory") {
        const { runningBatchId, pendingEvidence, failedEvidence, deferredEvidence, pendingTriggers, lastBatch } = deps.memory.getStatus(roleId);
        const rows = deps.memory.listBatches(roleId, limit + 1, offset);
        return { roleId, runningBatchId, pendingEvidence, failedEvidence, deferredEvidence, pendingTriggers,
          lastBatch: lastBatch && batchInfo(lastBatch), items: rows.slice(0, limit).map(batchInfo), nextOffset: next(rows.length > limit) };
      }
      // 动态可能带有私下分享、日记或工作空间文本。这里只交付动作类型和状态。
      const rows = args.source === "autonomy" ? deps.autonomy.listFeedActivities(roleId, limit + 1, offset)
        : deps.conversation.listFeedActions(roleId, limit + 1, offset);
      const items = rows.slice(0, limit).map(row => ({
        ...("activityId" in row ? { activityId: row.activityId, taskId: row.taskId, origin: row.origin, shared: !!row.sharedMessageId }
          : { executionId: row.executionId, windowId: row.windowId }),
        status: row.status, startedAt: row.startedAt, finishedAt: row.finishedAt,
        actionCount: row.actions.length,
        actions: row.actions.slice(-5).map(({ kind, status, occurredAt }) => ({ kind, status, occurredAt })),
      }));
      return { roleId, source: args.source, items, nextOffset: next(rows.length > limit) };
    },
  });
}
