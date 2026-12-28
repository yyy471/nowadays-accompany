import type Database from "better-sqlite3";

export type FeedActionKind =
  | "diary"
  | "outfit"
  | "state"
  | "schedule"
  | "workspace"
  | "tool"
  | "skill"
  | "extension"
  | "engineering"
  | "memory"
  | "admin"
  | "web";

export type FeedActionStatus = "running" | "completed" | "failed" | "unknown";

export interface FeedActionItem {
  /** 已筛选的日常文案。内部状态只提供记录标签。 */
  dailyText?: string;
  outfitDescription?: string;
  kind: FeedActionKind;
  label: string;
  status: FeedActionStatus;
  occurredAt: string;
}

export interface FeedDialogueAction {
  executionId: string;
  roleId: string;
  windowId: string;
  replyMessageId: string | null;
  status: "running" | "completed" | "failed" | "paused" | "superseded";
  startedAt: string;
  finishedAt: string | null;
  actions: FeedActionItem[];
}

export type ResolveRoleName = (roleId: string) => string | null;

const IGNORED_RECORDED_TOOLS = ["pi_task_status", "pi_task_result", "engineering_task_status", "engineering_task_result", "wardrobe_list"] as const;

const VISIBLE_INTERNAL_NON_SCHEDULE_TOOLS = [
  "diary_write",
  "state_update",
  "memory_correct_event",
  "memory_correct_summary",
  "memory_write",
  "skill_read",
  "web_reading",
  "app_role_create",
  "app_role_activity",
  "app_role_update",
  "app_role_bindings_set",
  "app_role_autonomy_set",
  "app_role_voice_toggle",
  "app_role_worldbooks_set",
  "app_role_scene_image_set",
  "app_role_memory_trigger",
  "app_role_wake_manage",
  "app_resource_create",
  "app_resource_toggle",
  "app_resource_update",
  "app_resource_delete",
  "app_model_test",
  "app_extension_publish_work",
  "app_extension_upsert",
  "app_extension_toggle",
  "app_extension_delete",
] as const;

const VISIBLE_INTERNAL_NON_SCHEDULE_SQL = VISIBLE_INTERNAL_NON_SCHEDULE_TOOLS.map(
  (name) => `'${name}'`,
).join(", ");

const VISIBLE_INTERNAL_WITHOUT_STATE_SQL = VISIBLE_INTERNAL_NON_SCHEDULE_TOOLS.filter(
  (name) => name !== "state_update",
)
  .map((name) => `'${name}'`)
  .join(", ");

const IGNORED_RECORDED_SQL = IGNORED_RECORDED_TOOLS.map(
  (name) => `'${name}'`,
).join(", ");

const STATE_KEY_LABELS: Record<string, string> = {
  mood: "近况",
  moodSummary: "近况",
  note: "近况",
  心境: "心境",
  关注: "关注",
  关注事项: "关注",
  关系感受: "关系感受",
  目标: "目标",
};

/**
 * 判断单个执行记录别名 `execAlias` 是否包含至少一条对用户有意义且非纯日程排程的行为。
 * `includeStateUpdate` 为 false 时过滤 `state_update`（对话期间状态变更不入动态，仅自由生活保留）。
 */
export function visibleActionExistsSql(
  execAlias: string,
  options: { includeStateUpdate?: boolean } = {},
): string {
  const includeStateUpdate = options.includeStateUpdate ?? true;
  const internalToolsSql = includeStateUpdate
    ? VISIBLE_INTERNAL_NON_SCHEDULE_SQL
    : VISIBLE_INTERNAL_WITHOUT_STATE_SQL;
  const stateUpdateClause = includeStateUpdate
    ? `
         AND (
           json_extract(s.payload_json, '$.toolName') <> 'state_update'
           OR (
             ${execAlias}.status = 'completed'
             AND json_type(s.payload_json, '$.outcome.statePatch') = 'object'
             AND EXISTS (
               SELECT 1 FROM json_each(s.payload_json, '$.outcome.statePatch') je
                WHERE je.key <> 'outfitReviewedOn'
             )
           )
         )`
    : "";
  return `(
    EXISTS (
      SELECT 1 FROM tool_calls tc
       LEFT JOIN tool_results tr ON tr.tool_call_id = tc.tool_call_id
       WHERE tc.execution_id = ${execAlias}.execution_id
         AND tc.tool_name NOT IN (${IGNORED_RECORDED_SQL})
         AND COALESCE(tr.diagnostic_code, '') NOT LIKE 'TOOL_SKIPPED_AFTER_%'
    )
    OR EXISTS (
      SELECT 1 FROM execution_stream_events s
       WHERE s.role_id = ${execAlias}.role_id
         AND s.execution_id = ${execAlias}.execution_id
         AND s.event_type = 'tool_result_saved'
         AND json_extract(s.payload_json, '$.internalStepKey') IS NOT NULL
         AND json_extract(s.payload_json, '$.status') = 'success'
         AND json_extract(s.payload_json, '$.toolName') IN (${internalToolsSql})
         AND NOT EXISTS (
           SELECT 1 FROM execution_stream_events newer
            WHERE newer.role_id = s.role_id
              AND newer.execution_id = s.execution_id
              AND newer.event_type IN ('tool_started', 'tool_result_saved')
              AND newer.stream_event_id > s.stream_event_id
              AND json_extract(newer.payload_json, '$.internalStepKey') = json_extract(s.payload_json, '$.internalStepKey')
         )${stateUpdateClause}
         AND (
           json_extract(s.payload_json, '$.toolName') <> 'web_reading'
           OR json_extract(s.payload_json, '$.outcome.adaptedResult.kind') = 'web_reading'
         )
         AND (
           json_extract(s.payload_json, '$.toolName') <> 'app_role_wake_manage'
           OR json_type(s.payload_json, '$.outcome.adaptedResult') = 'object'
         )
    )
  )`;
}

/**
 * 判断单次执行记录 `executionId` 是否包含至少一条对用户有意义且非纯日程排程的行为。
 * 未显式指定 `includeStateUpdate` 时，仅自主执行（自由生活）计入 `state_update`，直接对话执行排除 `state_update`。
 */
export function hasExecutionVisibleAction(
  db: Database.Database,
  roleId: string,
  executionId: string,
  options: { includeStateUpdate?: boolean } = {},
): boolean {
  if (options.includeStateUpdate !== undefined) {
    const row = db
      .prepare(
        `SELECT 1 AS hit
           FROM executions x
          WHERE x.role_id = ? AND x.execution_id = ?
            AND (${visibleActionExistsSql("x", { includeStateUpdate: options.includeStateUpdate })})
          LIMIT 1`,
      )
      .get(roleId, executionId) as { hit: number } | undefined;
    return row !== undefined;
  }
  const row = db
    .prepare(
      `SELECT 1 AS hit
         FROM executions x
         LEFT JOIN windows w ON w.window_id = x.window_id AND w.role_id = x.role_id
        WHERE x.role_id = ? AND x.execution_id = ?
          AND (
            (
              (
                x.trigger_type = 'autonomous'
                OR COALESCE(w.source, '') = 'nowadays-autonomy'
                OR EXISTS (
                  SELECT 1 FROM autonomy_activities a
                   WHERE a.execution_id = x.execution_id AND a.role_id = x.role_id
                )
              )
              AND (${visibleActionExistsSql("x", { includeStateUpdate: true })})
            )
            OR (
              x.trigger_type <> 'autonomous'
              AND COALESCE(w.source, '') <> 'nowadays-autonomy'
              AND NOT EXISTS (
                SELECT 1 FROM autonomy_activities a
                 WHERE a.execution_id = x.execution_id AND a.role_id = x.role_id
              )
              AND (${visibleActionExistsSql("x", { includeStateUpdate: false })})
            )
          )
        LIMIT 1`,
    )
    .get(roleId, executionId) as { hit: number } | undefined;
  return row !== undefined;
}

export interface LoadActionsOptions {
  resolveRoleName?: ResolveRoleName;
  includeStateUpdate?: boolean;
}

/**
 * 批量读取并投影多个执行编号对应的结构化角色行为，供自主活动与直接对话行动共用。
 */
export function loadActionsByExecutionIds(
  db: Database.Database,
  roleId: string,
  executionIds: readonly string[],
  resolveRoleNameOrOptions?: ResolveRoleName | LoadActionsOptions,
): Map<string, FeedActionItem[]> {
  const resolveRoleName =
    typeof resolveRoleNameOrOptions === "function"
      ? resolveRoleNameOrOptions
      : resolveRoleNameOrOptions?.resolveRoleName;
  const includeStateUpdate =
    typeof resolveRoleNameOrOptions === "function" || resolveRoleNameOrOptions === undefined
      ? true
      : (resolveRoleNameOrOptions.includeStateUpdate ?? true);
  const result = new Map<string, FeedActionItem[]>();
  const uniqueIds = [...new Set(executionIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) {
    return result;
  }

  const placeholders = uniqueIds.map(() => "?").join(", ");

  const toolCallRows = db
    .prepare(
      `SELECT tc.tool_call_id, tc.execution_id, tc.tool_name, tc.args_json,
              tc.status, tc.created_at, tc.started_at, tc.finished_at,
              (SELECT wrd.url FROM web_reading_deliveries wrd
                WHERE wrd.tool_call_id = tc.tool_call_id
                ORDER BY wrd.rowid ASC LIMIT 1) AS web_url
         FROM tool_calls tc
         LEFT JOIN tool_results tr ON tr.tool_call_id = tc.tool_call_id
        WHERE tc.execution_id IN (${placeholders})
          AND tc.tool_name NOT IN (${IGNORED_RECORDED_SQL})
          AND COALESCE(tr.diagnostic_code, '') NOT LIKE 'TOOL_SKIPPED_AFTER_%'
        ORDER BY tc.created_at ASC, tc.rowid ASC`,
    )
    .all(...uniqueIds) as Array<{
    tool_call_id: string;
    execution_id: string;
    tool_name: string;
    args_json: string;
    status: "pending" | "running" | "success" | "failed" | "unknown";
    created_at: string;
    started_at: string | null;
    finished_at: string | null;
    web_url: string | null;
  }>;

  const streamRows = db
    .prepare(
      `SELECT s.stream_event_id, s.execution_id, s.payload_json, s.created_at,
              e.status AS execution_status
         FROM execution_stream_events s
         JOIN executions e ON e.execution_id = s.execution_id AND e.role_id = s.role_id
        WHERE s.role_id = ?
          AND s.execution_id IN (${placeholders})
          AND s.event_type IN ('tool_started', 'tool_result_saved')
          AND json_extract(s.payload_json, '$.internalStepKey') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM execution_stream_events newer
             WHERE newer.role_id = s.role_id
               AND newer.execution_id = s.execution_id
               AND newer.event_type IN ('tool_started', 'tool_result_saved')
               AND newer.stream_event_id > s.stream_event_id
               AND json_extract(newer.payload_json, '$.internalStepKey') = json_extract(s.payload_json, '$.internalStepKey')
          )
        ORDER BY s.stream_event_id ASC`,
    )
    .all(roleId, ...uniqueIds) as Array<{
    stream_event_id: number;
    execution_id: string;
    payload_json: string;
    created_at: string;
    execution_status: string;
  }>;

  const parsedStreams = streamRows.map((row) => ({
    ...row,
    payload: safeJsonObject(row.payload_json),
  }));

  // 预收集需要跨表读取标题/名称的编号，一次批量查清，避免 N+1。
  const diaryIds = new Set<string>();
  const outfitIds = new Set<string>();
  const eventIds = new Set<string>();
  const summaryIds = new Set<string>();
  const wakeIds = new Set<string>();
  const sourceToolCallIds = new Set<string>();

  for (const row of parsedStreams) {
    const payload = row.payload;
    if (!payload) continue;
    const toolName = stringVal(payload.toolName);
    const outcome = asObject(payload.outcome);
    if (!outcome || outcome.status !== "success") continue;
    const adapted = asObject(outcome.adaptedResult);
    const raw = asObject(outcome.rawResponse);
    if (toolName === "diary_write") {
      const id = stringVal(adapted?.diaryId);
      if (id) diaryIds.add(id);
    } else if (toolName === "memory_write") {
      const action = stringVal(adapted?.action) ?? stringVal(raw?.action);
      if (action === "diary" || (!action && typeof adapted?.diaryId === "string")) {
        const id = stringVal(adapted?.diaryId);
        if (id) diaryIds.add(id);
      } else if (action === "correct_event" || (!action && typeof adapted?.eventId === "string")) {
        const id = stringVal(adapted?.eventId);
        if (id) eventIds.add(id);
      } else if (action === "correct_summary" || (!action && typeof adapted?.summaryId === "string")) {
        const id = stringVal(adapted?.summaryId);
        if (id) summaryIds.add(id);
      }
    } else if (includeStateUpdate && toolName === "state_update" && row.execution_status === "completed") {
      const patch = asObject(outcome.statePatch);
      const outfitId = stringVal(patch?.outfitId);
      if (outfitId) outfitIds.add(outfitId);
    } else if (toolName === "memory_correct_event") {
      const id = stringVal(adapted?.eventId);
      if (id) eventIds.add(id);
    } else if (toolName === "memory_correct_summary") {
      const id = stringVal(adapted?.summaryId);
      if (id) summaryIds.add(id);
    } else if (toolName === "autonomy_schedule") {
      const id = stringVal(adapted?.wakeId) ?? stringVal(raw?.wakeId);
      if (id) wakeIds.add(id);
    } else if (toolName === "web_reading" && adapted?.kind === "web_reading") {
      const sourceId = stringVal(adapted.sourceToolCallId);
      if (sourceId) sourceToolCallIds.add(sourceId);
    }
  }

  const diaryMap = loadDiaryTitles(db, roleId, diaryIds);
  const outfitMap = loadOutfitNames(db, roleId, outfitIds);
  const eventMap = loadMemoryEventTitles(db, roleId, eventIds);
  const summaryMap = loadSummaryLabels(db, roleId, summaryIds);
  const wakeMap = loadWakeIntents(db, roleId, wakeIds);
  const webSourceMap = loadWebDeliveryUrls(db, roleId, sourceToolCallIds);

  const buckets = new Map<string, Array<{ seq: number; item: FeedActionItem }>>();
  const pushItem = (executionId: string, seq: number, item: FeedActionItem) => {
    let list = buckets.get(executionId);
    if (!list) {
      list = [];
      buckets.set(executionId, list);
    }
    list.push({ seq, item });
  };

  let seq = 0;
  for (const row of toolCallRows) {
    const item = projectToolCallRow(row, roleId, resolveRoleName);
    if (item) {
      pushItem(row.execution_id, seq++, item);
    }
  }

  // 按执行编号累积已完成轮次的 state_update 补丁，仅展示最终生效的状态变化。
  const stateUpdatesByExec = new Map<
    string,
    { patch: Record<string, unknown>; occurredAt: string; seq: number }
  >();

  for (const row of parsedStreams) {
    const payload = row.payload;
    if (!payload) continue;
    const toolName = stringVal(payload.toolName);
    if (!toolName) continue;
    const outcome = asObject(payload.outcome);
    if (!outcome || outcome.status !== "success") continue;
    const occurredAt =
      stringVal(payload.dispatchedAt) ?? row.created_at;

    if (toolName === "state_update") {
      if (!includeStateUpdate || row.execution_status !== "completed") continue;
      const patch = asObject(outcome.statePatch);
      if (!patch) continue;
      const existing = stateUpdatesByExec.get(row.execution_id);
      stateUpdatesByExec.set(row.execution_id, {
        patch: existing ? { ...existing.patch, ...patch } : { ...patch },
        occurredAt,
        seq: existing?.seq ?? seq++,
      });
      continue;
    }

    const item = projectInternalToolEvent({
      toolName,
      outcome,
      occurredAt,
      roleId,
      diaryMap,
      eventMap,
      summaryMap,
      wakeMap,
      webSourceMap,
      ...(resolveRoleName ? { resolveRoleName } : {}),
    });
    if (item) {
      pushItem(row.execution_id, seq++, item);
    }
  }

  for (const [executionId, stateEntry] of stateUpdatesByExec) {
    for (const item of projectStatePatchActions(
      stateEntry.patch,
      stateEntry.occurredAt,
      outfitMap,
    )) {
      pushItem(executionId, stateEntry.seq, item);
    }
  }

  for (const [executionId, entries] of buckets) {
    entries.sort(
      (a, b) =>
        a.item.occurredAt.localeCompare(b.item.occurredAt) || a.seq - b.seq,
    );
    result.set(
      executionId,
      entries.map((entry) => entry.item),
    );
  }
  return result;
}

/**
 * 分页查询直接对话窗口内产生实际角色行动的执行记录（非自主执行、非仅排日程）。
 */
export function listFeedDialogueActions(
  db: Database.Database,
  roleId: string,
  options: { limit?: number; offset?: number; resolveRoleName?: ResolveRoleName } = {},
): FeedDialogueAction[] {
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  const rows = db
    .prepare(
      `SELECT e.execution_id, e.role_id, e.window_id, e.status, e.created_at, e.updated_at,
              (SELECT m.message_id FROM messages m
                WHERE m.execution_id = e.execution_id
                  AND m.window_id = e.window_id
                  AND m.sender = 'assistant'
                  AND m.deleted_at IS NULL
                  AND m.status IN ('completed', 'interrupted')
                ORDER BY m.sequence DESC LIMIT 1) AS reply_message_id
         FROM executions e
         JOIN windows w ON w.window_id = e.window_id AND w.role_id = e.role_id
        WHERE e.role_id = @roleId
          AND e.trigger_type <> 'autonomous'
          AND w.source <> 'nowadays-autonomy'
          AND NOT EXISTS (
            SELECT 1 FROM autonomy_activities a
             WHERE a.execution_id = e.execution_id AND a.role_id = e.role_id
          )
          AND ${visibleActionExistsSql("e", { includeStateUpdate: false })}
        ORDER BY e.created_at DESC, e.rowid DESC
        LIMIT @limit OFFSET @offset`,
    )
    .all({ roleId, limit, offset }) as Array<{
    execution_id: string;
    role_id: string;
    window_id: string;
    status: "running" | "paused" | "completed" | "superseded" | "failed";
    created_at: string;
    updated_at: string;
    reply_message_id: string | null;
  }>;

  if (rows.length === 0) {
    return [];
  }

  const actionsByExec = loadActionsByExecutionIds(
    db,
    roleId,
    rows.map((row) => row.execution_id),
    {
      ...(options.resolveRoleName ? { resolveRoleName: options.resolveRoleName } : {}),
      includeStateUpdate: false,
    },
  );

  return rows.flatMap((row) => {
    const actions = actionsByExec.get(row.execution_id) ?? [];
    if (!actions.some((action) => action.kind !== "schedule")) {
      return [];
    }
    const status = resolveDialogueActionStatus(row.status, actions);
    const finishedAt =
      status === "completed" || status === "failed"
        ? latestActionFinish(actions, row.updated_at)
        : null;
    return [
      {
        executionId: row.execution_id,
        roleId: row.role_id,
        windowId: row.window_id,
        replyMessageId: row.reply_message_id,
        status,
        startedAt: row.created_at,
        finishedAt,
        actions,
      },
    ];
  });
}

function resolveDialogueActionStatus(
  execStatus: FeedDialogueAction["status"],
  actions: readonly FeedActionItem[],
): FeedDialogueAction["status"] {
  if (actions.some((item) => item.status === "running") || execStatus === "running") {
    return "running";
  }
  if (execStatus === "paused") {
    return "paused";
  }
  if (actions.length > 0 && actions.every((item) => item.status === "failed")) {
    return "failed";
  }
  if (execStatus === "failed") {
    return "failed";
  }
  return "completed";
}

function latestActionFinish(
  actions: readonly FeedActionItem[],
  fallback: string,
): string {
  let latest = fallback;
  for (const item of actions) {
    if (item.occurredAt > latest) {
      latest = item.occurredAt;
    }
  }
  return latest;
}

function projectToolCallRow(
  row: {
    tool_name: string;
    args_json: string;
    status: "pending" | "running" | "success" | "failed" | "unknown";
    created_at: string;
    started_at: string | null;
    finished_at: string | null;
    web_url: string | null;
  },
  roleId: string,
  resolveRoleName?: ResolveRoleName,
): FeedActionItem | null {
  const status: FeedActionStatus =
    row.status === "pending" || row.status === "running"
      ? "running"
      : row.status === "success"
        ? "completed"
        : row.status;
  const occurredAt = row.finished_at ?? row.started_at ?? row.created_at;
  const args = safeJsonObject(row.args_json);
  const name = row.tool_name;

  if (name === "skill_run") {
    const skill = stringVal(args?.skill) ?? "技能";
    return {
      kind: "skill",
      status,
      occurredAt,
      label: formatActionLabel(status, `运行了技能「${skill}」`, {
        running: `正在运行技能「${skill}」`,
        failed: `运行技能「${skill}」未成功`,
      }),
    };
  }

  if (name.startsWith("ext_")) {
    const raw = name.slice(4);
    const sep = raw.indexOf("__");
    const extId = sep > 0 ? raw.slice(0, sep) : raw;
    const fn = sep > 0 ? raw.slice(sep + 2) : "";
    const detail = fn ? `（${fn}）` : "";
    return {
      kind: "extension",
      status,
      occurredAt,
      label: formatActionLabel(status, `使用了扩展「${extId}」${detail}`, {
        running: `正在使用扩展「${extId}」${detail}`,
        failed: `使用扩展「${extId}」${detail}未成功`,
      }),
    };
  }

  if (name === "pi_task_start" || name === "engineering_task_start" || name === "engineering_task_continue") {
    const extId = stringVal(args?.extId) ?? "扩展";
    return {
      kind: "engineering",
      status,
      occurredAt,
      label: formatActionLabel(status, `发起了扩展工程「${extId}」`, {
        running: `正在发起扩展工程「${extId}」`,
        failed: `发起扩展工程「${extId}」未成功`,
      }),
    };
  }

  if (name === "pi_task_cancel" || name === "engineering_task_cancel") {
    return {
      kind: "engineering",
      status,
      occurredAt,
      label: formatActionLabel(status, "取消了扩展工程", {
        running: "正在取消扩展工程",
        failed: "取消扩展工程未成功",
      }),
    };
  }

  if (name === "app_role_records_query") {
    const targetId = stringVal(args?.roleId);
    const targetName = resolveTargetRoleLabel(targetId, roleId, resolveRoleName);
    return {
      kind: "admin",
      status,
      occurredAt,
      label: formatActionLabel(status, `查阅了「${targetName}」的对话记录`, {
        running: `正在查阅「${targetName}」的对话记录`,
        failed: `查阅「${targetName}」的对话记录未成功`,
      }),
    };
  }

  if (name.startsWith("mcp_")) {
    const localMatch =
      /^mcp_.+?_\d+_(workspace_write|workspace_read|workspace_search|command_run)$/.exec(
        name,
      );
    if (localMatch) {
      const localKind = localMatch[1]!;
      if (localKind === "workspace_write") {
        const file = shortFileLabel(stringVal(args?.path));
        const verb = args?.append === true ? "补充了" : "写入了";
        const target = file ? `「${file}」` : "";
        return {
          kind: "workspace",
          status,
          occurredAt,
          label: formatActionLabel(status, `${verb}工作空间文件${target}`, {
            running: `正在写入工作空间文件${target}`,
            failed: `写入工作空间文件${target}未成功`,
          }),
        };
      }
      if (localKind === "workspace_read") {
        const file = shortFileLabel(stringVal(args?.path));
        const target = file ? `「${file}」` : "";
        return {
          kind: "workspace",
          status,
          occurredAt,
          label: formatActionLabel(status, `查阅了工作空间文件${target}`, {
            running: `正在查阅工作空间文件${target}`,
            failed: `查阅工作空间文件${target}未成功`,
          }),
        };
      }
      if (localKind === "workspace_search") {
        const query = shortText(stringVal(args?.query), 24);
        const target = query ? `「${query}」` : "文件";
        return {
          kind: "workspace",
          status,
          occurredAt,
          label: formatActionLabel(status, `在工作空间检索了${target}`, {
            running: `正在检索工作空间${query ? `「${query}」` : ""}`,
            failed: `检索工作空间${query ? `「${query}」` : ""}未成功`,
          }),
        };
      }
      const cmd = shortCommandLabel(stringVal(args?.command));
      const target = cmd ? `「${cmd}」` : "命令";
      return {
        kind: "workspace",
        status,
        occurredAt,
        label: formatActionLabel(status, `在工作空间运行了${target}`, {
          running: `正在工作空间运行${target}`,
          failed: `在工作空间运行${target}未成功`,
        }),
      };
    }

    const mcpMatch = /^mcp_(.+?)_\d+_(.+)$/.exec(name);
    const toolLabel = mcpMatch ? mcpMatch[2]! : name.slice(4);
    const host = safeHostname(row.web_url ?? stringVal(args?.url));
    if (host) {
      return {
        kind: "web",
        status,
        occurredAt,
        label: formatActionLabel(status, `访问了网页（${host}）`, {
          running: `正在访问网页（${host}）`,
          failed: `访问网页（${host}）未成功`,
        }),
      };
    }
    const query = shortText(stringVal(args?.query), 24);
    if (query) {
      return {
        kind: "tool",
        status,
        occurredAt,
        label: formatActionLabel(status, `使用「${toolLabel}」搜索了「${query}」`, {
          running: `正在使用「${toolLabel}」搜索「${query}」`,
          failed: `使用「${toolLabel}」搜索「${query}」未成功`,
        }),
      };
    }
    return {
      kind: "tool",
      status,
      occurredAt,
      label: formatActionLabel(status, `使用了工具「${toolLabel}」`, {
        running: `正在使用工具「${toolLabel}」`,
        failed: `使用工具「${toolLabel}」未成功`,
      }),
    };
  }

  return null;
}

function projectInternalToolEvent(input: {
  toolName: string;
  outcome: Record<string, unknown>;
  occurredAt: string;
  roleId: string;
  diaryMap: Map<string, string>;
  eventMap: Map<string, string>;
  summaryMap: Map<string, string>;
  wakeMap: Map<string, { intent: string; scheduledAt: string }>;
  webSourceMap: Map<string, string>;
  resolveRoleName?: ResolveRoleName;
}): FeedActionItem | null {
  const { toolName, outcome, occurredAt, roleId, resolveRoleName } = input;
  const adapted = asObject(outcome.adaptedResult);
  const raw = asObject(outcome.rawResponse);
  const feedMeta = asObject(outcome.feedMeta);

  switch (toolName) {
    case "diary_write": {
      const diaryId = stringVal(adapted?.diaryId);
      const mode = stringVal(adapted?.mode) ?? "create";
      const title = diaryId ? input.diaryMap.get(diaryId) : undefined;
      const quoted = title ? `《${title}》` : "";
      const verb =
        mode === "append" ? "补充了日记" : mode === "rewrite" ? "重写了日记" : "写了日记";
      return { kind: "diary", status: "completed", occurredAt, label: `${verb}${quoted}` };
    }
    case "memory_write": {
      const action = stringVal(adapted?.action) ?? stringVal(raw?.action);
      if (action === "diary" || (!action && typeof adapted?.diaryId === "string")) {
        const diaryId = stringVal(adapted?.diaryId);
        const mode = stringVal(adapted?.mode) ?? "create";
        const title = diaryId ? input.diaryMap.get(diaryId) : undefined;
        const quoted = title ? `《${title}》` : "";
        const verb =
          mode === "append" ? "补充了日记" : mode === "rewrite" ? "重写了日记" : "写了日记";
        return { kind: "diary", status: "completed", occurredAt, label: `${verb}${quoted}` };
      }
      if (action === "correct_event" || (!action && typeof adapted?.eventId === "string")) {
        const eventId = stringVal(adapted?.eventId);
        const title = eventId ? input.eventMap.get(eventId) : undefined;
        return {
          kind: "memory",
          status: "completed",
          occurredAt,
          label: title ? `修正了记忆事件「${shortText(title, 28)}」` : "修正了一条记忆事件",
        };
      }
      if (action === "correct_summary" || (!action && typeof adapted?.summaryId === "string")) {
        const summaryId = stringVal(adapted?.summaryId);
        const label = summaryId ? input.summaryMap.get(summaryId) : undefined;
        return {
          kind: "memory",
          status: "completed",
          occurredAt,
          label: label ? `修正了 ${label} 的日常摘要` : "修正了一篇日常摘要",
        };
      }
      return null;
    }
    case "autonomy_schedule": {
      const wakeId = stringVal(adapted?.wakeId) ?? stringVal(raw?.wakeId);
      const wakeInfo = wakeId ? input.wakeMap.get(wakeId) : undefined;
      const intent = wakeInfo?.intent ?? stringVal(raw?.intent);
      const short = shortText(intent, 36);
      return {
        kind: "schedule",
        status: "completed",
        occurredAt,
        label: short ? `安排了稍后：「${short}」` : "安排了后续日程",
      };
    }
    case "memory_correct_event": {
      const eventId = stringVal(adapted?.eventId);
      const title = eventId ? input.eventMap.get(eventId) : undefined;
      return {
        kind: "memory",
        status: "completed",
        occurredAt,
        label: title ? `修正了记忆事件「${shortText(title, 28)}」` : "修正了一条记忆事件",
      };
    }
    case "memory_correct_summary": {
      const summaryId = stringVal(adapted?.summaryId);
      const label = summaryId ? input.summaryMap.get(summaryId) : undefined;
      return {
        kind: "memory",
        status: "completed",
        occurredAt,
        label: label ? `修正了 ${label} 的日常摘要` : "修正了一篇日常摘要",
      };
    }
    case "skill_read": {
      const skillName = stringVal(raw?.name);
      return {
        kind: "skill",
        status: "completed",
        occurredAt,
        label: skillName ? `查阅了技能「${skillName}」` : "查阅了技能资料",
      };
    }
    case "deliver_file": {
      const fileName = stringVal(feedMeta?.fileName) ?? stringVal(adapted?.fileName);
      return {
        kind: "workspace",
        status: "completed",
        occurredAt,
        label: fileName ? `交付了文件「${shortText(fileName, 32)}」` : "随回复交付了文件",
      };
    }
    case "web_reading": {
      if (adapted?.kind !== "web_reading") return null;
      const request = asObject(adapted.request);
      const sourceId = stringVal(adapted.sourceToolCallId);
      const url = stringVal(request?.url) ?? (sourceId ? input.webSourceMap.get(sourceId) ?? null : null);
      const host = safeHostname(url);
      return {
        kind: "web",
        status: "completed",
        occurredAt,
        label: host ? `续读了网页（${host}）` : "续读了网页资料",
      };
    }
    case "app_role_create": {
      const name = stringVal(adapted?.displayName);
      return {
        kind: "admin",
        status: "completed",
        occurredAt,
        label: `创建了角色「${name ?? "新角色"}」`,
      };
    }
    case "app_role_activity": {
      const action = stringVal(adapted?.action);
      const target = resolveTargetRoleLabel(stringVal(adapted?.roleId), roleId, resolveRoleName);
      return {
        kind: "admin",
        status: "completed",
        occurredAt,
        label: `${action === "start" ? "启动" : "停止"}了角色「${target}」`,
      };
    }
    case "app_role_update": {
      const target = resolveTargetRoleLabel(stringVal(adapted?.roleId), roleId, resolveRoleName);
      return { kind: "admin", status: "completed", occurredAt, label: `更新了角色「${target}」的设定` };
    }
    case "app_role_bindings_set": {
      const target = resolveTargetRoleLabel(stringVal(adapted?.roleId), roleId, resolveRoleName);
      return { kind: "admin", status: "completed", occurredAt, label: `调整了角色「${target}」的能力绑定` };
    }
    case "app_role_autonomy_set": {
      const targetId = stringVal(adapted?.roleId);
      const who =
        targetId === roleId
          ? "自己"
          : `「${resolveTargetRoleLabel(targetId, roleId, resolveRoleName)}」`;
      return { kind: "admin", status: "completed", occurredAt, label: `调整了${who}的自主活动额度` };
    }
    case "app_role_voice_toggle": {
      const targetId = stringVal(feedMeta?.targetRoleId);
      const voice = asObject(adapted?.voice);
      const enabled =
        typeof feedMeta?.enabled === "boolean"
          ? feedMeta.enabled
          : typeof voice?.enabled === "boolean"
            ? voice.enabled
            : true;
      const who = !targetId
        ? ""
        : targetId === roleId
          ? "自己的"
          : `「${resolveTargetRoleLabel(targetId, roleId, resolveRoleName)}」的`;
      return {
        kind: "admin",
        status: "completed",
        occurredAt,
        label: `${enabled ? "开启" : "关闭"}了${who}语音功能`,
      };
    }
    case "app_role_worldbooks_set": {
      const targetId = stringVal(feedMeta?.targetRoleId);
      const who = !targetId
        ? ""
        : targetId === roleId
          ? "自己的"
          : `「${resolveTargetRoleLabel(targetId, roleId, resolveRoleName)}」的`;
      return { kind: "admin", status: "completed", occurredAt, label: `更新了${who}世界书` };
    }
    case "app_role_scene_image_set": {
      const targetId = stringVal(feedMeta?.targetRoleId);
      const who = !targetId
        ? ""
        : targetId === roleId
          ? "自己的"
          : `「${resolveTargetRoleLabel(targetId, roleId, resolveRoleName)}」的`;
      return { kind: "admin", status: "completed", occurredAt, label: `调整了${who}过场图设置` };
    }
    case "app_role_memory_trigger": {
      const target = resolveTargetRoleLabel(stringVal(adapted?.roleId), roleId, resolveRoleName);
      return { kind: "admin", status: "completed", occurredAt, label: `触发了「${target}」的记忆整理` };
    }
    case "app_role_wake_manage": {
      if (!adapted) return null;
      const target = resolveTargetRoleLabel(stringVal(adapted.roleId), roleId, resolveRoleName);
      const status = stringVal(adapted.status);
      if (status === "cancelled") {
        return { kind: "admin", status: "completed", occurredAt, label: `取消了「${target}」的一项安排` };
      }
      const intent = shortText(stringVal(adapted.intent), 28);
      return {
        kind: "admin",
        status: "completed",
        occurredAt,
        label: intent ? `为「${target}」安排了日程：「${intent}」` : `为「${target}」新增了日程安排`,
      };
    }
    case "app_resource_create": {
      const name = stringVal(adapted?.name);
      return { kind: "admin", status: "completed", occurredAt, label: name ? `创建了资源「${name}」` : "创建了全局资源" };
    }
    case "app_resource_toggle": {
      const name = stringVal(adapted?.name);
      const verb = adapted?.enabled === false ? "停用了" : "启用了";
      return { kind: "admin", status: "completed", occurredAt, label: name ? `${verb}资源「${name}」` : `${verb}全局资源` };
    }
    case "app_resource_update": {
      const name = stringVal(adapted?.name);
      return { kind: "admin", status: "completed", occurredAt, label: name ? `更新了资源「${name}」` : "更新了全局资源" };
    }
    case "app_resource_delete": {
      const name = stringVal(feedMeta?.name);
      return { kind: "admin", status: "completed", occurredAt, label: name ? `删除了资源「${name}」` : "删除了全局资源" };
    }
    case "app_model_test": {
      const model = stringVal(feedMeta?.model);
      return { kind: "admin", status: "completed", occurredAt, label: model ? `测试了模型连接（${model}）` : "测试了模型连接" };
    }
    case "app_extension_publish_work": {
      const extId = stringVal(adapted?.extId);
      return { kind: "extension", status: "completed", occurredAt, label: extId ? `发布了扩展「${extId}」` : "发布了扩展" };
    }
    case "app_extension_upsert": {
      const extId = stringVal(adapted?.extId);
      return { kind: "extension", status: "completed", occurredAt, label: extId ? `更新了扩展「${extId}」` : "更新了扩展" };
    }
    case "app_extension_toggle": {
      const extId = stringVal(adapted?.extId);
      const status = stringVal(adapted?.status);
      const verb = status === "disabled" ? "停用了" : "启用或重载了";
      return { kind: "extension", status: "completed", occurredAt, label: extId ? `${verb}扩展「${extId}」` : `${verb}扩展` };
    }
    case "app_extension_delete": {
      const extId = stringVal(adapted?.extId);
      return { kind: "extension", status: "completed", occurredAt, label: extId ? `删除了扩展「${extId}」` : "删除了扩展" };
    }
    default:
      return null;
  }
}

// 历史补丁允许自由命名。公开内容只取已知的自然语言字段，其他字段不回传键名和值。
function stateText(value: unknown): string | null {
  const text = stringVal(value)?.replace(/\s+/g, " ");
  if (!text || text.startsWith("{") || text.startsWith("[") || /^[\w.:-]+$/.test(text)) return null;
  return text;
}

function outfitRecord(value: unknown, occurredAt: string, outfitName?: string): FeedActionItem | null {
  const text = stateText(value);
  if (!text) return null;
  // 只解开旧版预置常服的固定包装，保留否定、计划和其他限定语。
  const preset = /^(穿着|穿了|身穿)?(?:系统预置|系统默认)(?:日常常服|日常服饰|常服)[（(](.+)[）)]。?$/.exec(text);
  const description = (preset?.[2] ?? text).trim();
  if (!stateText(description)) return null;
  const sentence = preset?.[1] ? preset[1] + description.replace(/([^，、。])搭配/, "$1，搭配") : description;
  const daily = /^(?:穿着|穿了|穿上|身穿|换上|今天|我)/.test(sentence) ? sentence : "穿搭记录 · " + sentence;
  return {
    kind: "outfit", status: "completed", occurredAt,
    label: outfitName ? `换上了「${outfitName}」` : "记录了日常穿搭",
    dailyText: shortText(/[。！？…!?]$/.test(daily) ? daily : daily + "。", 96) ?? daily,
    outfitDescription: description,
  };
}

function projectStatePatchActions(
  patch: Record<string, unknown>,
  occurredAt: string,
  outfitMap: Map<string, string>,
): FeedActionItem[] {
  const items: FeedActionItem[] = [];
  const outfitId = stringVal(patch.outfitId);
  const outfitName = outfitId ? outfitMap.get(outfitId) : undefined;
  const outfit = outfitRecord(patch.outfitDecision, occurredAt, outfitName);
  if (outfit) items.push(outfit);
  else if (outfitId) {
    items.push({
      kind: "outfit", status: "completed", occurredAt,
      label: outfitName ? `换上了「${outfitName}」` : "更换了服饰",
    });
  }
  let internal = false;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "outfitId" || key === "outfitReviewedOn" || (key === "outfitDecision" && (outfit || outfitId))) continue;
    const action = { kind: "state", status: "completed", occurredAt } as const;
    if (key === "systemStatus") {
      items.push({ ...action, label: value === "normal" ? "系统状态正常" : "系统状态有变化" });
      continue;
    }
    const text = Object.hasOwn(STATE_KEY_LABELS, key) && shortText(stateText(value), 96);
    if (!text) {
      internal = true;
      continue;
    }
    const field = STATE_KEY_LABELS[key];
    const label = field + " · " + text;
    items.push({ ...action, label, dailyText: field === "近况" ? text : label });
  }
  if (internal) items.push({ kind: "state", status: "completed", occurredAt, label: "更新了内部状态" });
  return items;
}

function loadDiaryTitles(
  db: Database.Database,
  roleId: string,
  ids: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.size === 0) return map;
  const list = [...ids];
  const rows = db
    .prepare(
      `SELECT diary_id, content, experience_date
         FROM diaries
        WHERE role_id = ? AND diary_id IN (${list.map(() => "?").join(", ")})`,
    )
    .all(roleId, ...list) as Array<{
    diary_id: string;
    content: string;
    experience_date: string;
  }>;
  for (const row of rows) {
    map.set(row.diary_id, extractDiaryTitle(row.content, row.experience_date));
  }
  return map;
}

function loadOutfitNames(
  db: Database.Database,
  roleId: string,
  ids: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.size === 0) return map;
  const list = [...ids];
  const rows = db
    .prepare(
      `SELECT outfit_id, name
         FROM outfits
        WHERE role_id = ? AND outfit_id IN (${list.map(() => "?").join(", ")})`,
    )
    .all(roleId, ...list) as Array<{ outfit_id: string; name: string }>;
  for (const row of rows) {
    map.set(row.outfit_id, row.name);
  }
  return map;
}

function loadMemoryEventTitles(
  db: Database.Database,
  roleId: string,
  ids: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.size === 0) return map;
  const list = [...ids];
  const rows = db
    .prepare(
      `SELECT event_id, title
         FROM memory_events
        WHERE role_id = ? AND event_id IN (${list.map(() => "?").join(", ")})`,
    )
    .all(roleId, ...list) as Array<{ event_id: string; title: string }>;
  for (const row of rows) {
    map.set(row.event_id, row.title);
  }
  return map;
}

function loadSummaryLabels(
  db: Database.Database,
  roleId: string,
  ids: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.size === 0) return map;
  const list = [...ids];
  const rows = db
    .prepare(
      `SELECT summary_id, experience_date, topic
         FROM daily_summaries
        WHERE role_id = ? AND summary_id IN (${list.map(() => "?").join(", ")})`,
    )
    .all(roleId, ...list) as Array<{
    summary_id: string;
    experience_date: string;
    topic: string;
  }>;
  for (const row of rows) {
    map.set(
      row.summary_id,
      row.topic ? `${row.experience_date}（${row.topic}）` : row.experience_date,
    );
  }
  return map;
}

function loadWakeIntents(
  db: Database.Database,
  roleId: string,
  ids: ReadonlySet<string>,
): Map<string, { intent: string; scheduledAt: string }> {
  const map = new Map<string, { intent: string; scheduledAt: string }>();
  if (ids.size === 0) return map;
  const list = [...ids];
  const rows = db
    .prepare(
      `SELECT wake_id, intent, scheduled_at
         FROM autonomy_wakes
        WHERE role_id = ? AND wake_id IN (${list.map(() => "?").join(", ")})`,
    )
    .all(roleId, ...list) as Array<{
    wake_id: string;
    intent: string;
    scheduled_at: string;
  }>;
  for (const row of rows) {
    map.set(row.wake_id, { intent: row.intent, scheduledAt: row.scheduled_at });
  }
  return map;
}

function loadWebDeliveryUrls(
  db: Database.Database,
  roleId: string,
  toolCallIds: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (toolCallIds.size === 0) return map;
  const list = [...toolCallIds];
  const rows = db
    .prepare(
      `SELECT tool_call_id, url
         FROM web_reading_deliveries
        WHERE role_id = ? AND tool_call_id IN (${list.map(() => "?").join(", ")})
        ORDER BY rowid ASC`,
    )
    .all(roleId, ...list) as Array<{ tool_call_id: string; url: string }>;
  for (const row of rows) {
    if (!map.has(row.tool_call_id)) {
      map.set(row.tool_call_id, row.url);
    }
  }
  return map;
}

function extractDiaryTitle(content: string, experienceDate: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const heading = lines.find((line) => line.startsWith("#"));
  const source = heading
    ? heading.replace(/^#+\s*/, "")
    : lines.find((line) => !line.startsWith("#"));
  const title = (source || experienceDate || "日记").replace(/^#+\s*/, "").trim();
  return shortText(title, 36) ?? experienceDate;
}

function resolveTargetRoleLabel(
  targetId: string | null,
  selfRoleId: string,
  resolveRoleName?: ResolveRoleName,
): string {
  if (!targetId) return "其他角色";
  if (targetId === selfRoleId) return "自己";
  return resolveRoleName?.(targetId) ?? "其他角色";
}

function formatActionLabel(
  status: FeedActionStatus,
  completedLabel: string,
  variants: { running: string; failed: string },
): string {
  if (status === "running") return variants.running;
  if (status === "failed") return variants.failed;
  if (status === "unknown") return `${completedLabel}（结果待确认）`;
  return completedLabel;
}

function safeJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringVal(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function shortText(value: string | null, limit: number): string | null {
  if (!value) return null;
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (!singleLine) return null;
  const chars = Array.from(singleLine);
  return chars.length <= limit
    ? singleLine
    : `${chars.slice(0, limit).join("")}…`;
}

function shortFileLabel(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  return shortText(normalized, 36);
}

function shortCommandLabel(value: string | null): string | null {
  if (!value) return null;
  const base = value.split(/[\\/]/).pop() ?? value;
  return shortText(base, 24);
}

function safeHostname(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}
