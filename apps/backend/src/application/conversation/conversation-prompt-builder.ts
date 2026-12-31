import { experienceClock } from "../../domain/experience-clock.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import { messageOrigin } from "../../domain/model.js";
import type { MemoryFactVersion } from "../../domain/memory-fact.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { materialTaskDraft } from "../../skills/material-store.js";
import { getTaskPlan } from "../../storage/conversation/task-plans.js";
import {
  AppError,
} from "../../domain/errors.js";
import type {
  AgentSegmentStopKind,
  ClaimedMessage,
  ConversationMessageView,
  RecallBrief,
} from "../../domain/conversation.js";
import type { CycleMessage } from "./window-context-cycle.js";
import type { ModelMessage, ModelToolCall } from "../../domain/model.js";
import { sequenceSource } from "../../domain/prompt-budget.js";
import { formatMessageWithAttachments } from "../../domain/message-attachment.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import type { AgentSystemPrompt } from "./agent-context.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import { buildReflectionProjection } from "./autonomy-reflection.js";
import { recentPersonalEntry } from "./recent-personal-entry.js";
import { mentionsAgreement, recallContextQuery } from "./dialogue-continuity.js";
import { RoleplayRuntimeFactory } from "./roleplay/roleplay-runtime.js";
import type { CardExtensionSlot } from "./roleplay/card-runtime.js";
import type { OutfitBrief, RoleplayPromptInput, TaskPromptBrief } from "./roleplay/prompt-input.js";
export { truncate } from "./roleplay/context/truncate.js";

/** DL-203：故事自动推进没有用户发言时补足协议输入的门控文案，不写入消息或记忆证据。 */
export const STORY_CONTINUE_INPUT =
  "〔应用触发：故事自动推进〕没有新的用户发言。请承接既有故事，自然续写下一段。";

interface PromptBuilderDeps {
  readonly now: () => Date;
  readonly timeZone: string | undefined;
  readonly memory: Pick<MemoryQueryService, "searchHybrid">;
  readonly autoRecallLimit: number;
  readonly maxToolRounds: number;
  readonly cardExtension?: CardExtensionSlot | undefined;
}

/**
 * 会话提示词与上下文组装：纯构造逻辑，只依赖注入的查询/时间配置，
 * 不保存任何跨轮可变业务状态。
 */
export class ConversationPromptBuilder {
  readonly runtime: RoleplayRuntimeFactory;

  constructor(private readonly ctx: PromptBuilderDeps) {
    this.runtime = new RoleplayRuntimeFactory(ctx, ctx.cardExtension);
  }

  /** 只补一次空位。工具续轮和普通检索已有的日记不叠加。 */
  withPersonalEntry<T extends { briefs: readonly RecallBrief[]; warning: string | null }>(
    recall: T, storage: RoleStorage, roleId: string, pending: readonly ClaimedMessage[], now: string,
  ) {
    if (recall.warning || recall.briefs.length >= this.ctx.autoRecallLimit || recall.briefs.some(b => b.type === "diary")) return recall;
    const entry = recentPersonalEntry(storage, roleId, pending, now, this.ctx.timeZone);
    return entry ? { ...recall, briefs: [...recall.briefs, entry] } : recall;
  }

  /**
   * DL-225：组装自主反思 / 晚间回顾专用的 Layer 4 今日回顾材料，仅在非互聊自主唤醒中使用。
   */
  buildReflectionBrief(
    storage: RoleStorage,
    roleId: string,
    roleName: string,
    nowIso: string,
  ) {
    return buildReflectionProjection(storage.business.db, {
      roleId,
      roleName,
      workspaceDir: storage.paths.workspaceDir,
      timeZone: this.ctx.timeZone,
      nowIso,
    });
  }

  async autoRecall(
    roleId: string,
    executionId: string,
    pendingMessages: readonly ClaimedMessage[],
    recent: readonly ConversationMessageView[],
    extraQuery = "",
    storyClock = false,
    signal?: AbortSignal,
    now = this.ctx.now(),
    audience?: ExperienceAudience,
  ): Promise<{ briefs: RecallBrief[]; warning: string | null; factSearch?: string; facts?: MemoryFactVersion[] }> {
    signal?.throwIfAborted();
    const query = recallContextQuery(pendingMessages, recent, extraQuery);
    if (!query) return { briefs: [], warning: null };
    // 借来的上一轮台词、故事上下文和文件名不能给本次回忆强加日期。
    const clock = experienceClock(now.toISOString(),audience?.storyTime ?? (storyClock ? "" : undefined));
    const dates = extractDateRange(pendingMessages, now, this.ctx.timeZone, clock.timeDomain === "story");
    // 只有本轮玩家亲自提到的话题才能沿事件找私人日记，不能从引用、文件名或上轮借词触发。
    const scope = audience?.scope;
    const directText = !storyClock && !extraQuery && scope?.kind === "direct" &&
      pendingMessages.every(m => m.sourcePlatform === "nowadays" && m.windowId === scope.windowId)
      ? pendingMessages.map(m => m.content).join("\n").slice(-500) : "";
    try {
      const result = await this.ctx.memory.searchHybrid(
        roleId,
        {
          ...(query.length === 0 ? {} : { query }),
          types: ["event", "daily_summary", "diary"],
          ...dates,
          limit: this.ctx.autoRecallLimit,
        },
        { mode: "auto", executionId, audience, ...(signal && { signal }), ...(directText && { directText }) },
      );
      signal?.throwIfAborted();
      return {
        ...(!dates?.dateFrom && !dates?.dateTo && {factSearch: query}),
        ...(result.facts?.length && {facts: result.facts}),
        briefs: result.items.map((item) => ({
          retrievalId: result.retrievalId,
          type: item.type,
          id: item.id,
          title: item.title,
          snippet: item.snippet,
          ...(item.diaryHash && { diaryHash: item.diaryHash }),
          ...(item.experienceDate ? { experienceDate: item.experienceDate } : {}),
        })),
        warning: null,
      };
    } catch (error) {
      signal?.throwIfAborted();
      return {
        briefs: [],
        warning:
          error instanceof AppError
            ? error.code
            : "MEMORY_QUERY_FAILED",
      };
    }
  }

  buildMessages(
    recent: readonly CycleMessage[],
    pendingMessages: readonly ClaimedMessage[],
  ): ModelMessage[] {
    // 重试可能同时领取旧问题和新请求。按窗口序号合并，保留旧问题与中断回复的因果顺序。
    const pendingIds = new Set(pendingMessages.map((message) => message.messageId));
    const source = (message: ClaimedMessage) => ({
      messageId: message.messageId, messageChannel: messageOrigin(message), sentAt: message.createdAt,
      windowSequenceKey: sequenceSource(message.windowId, message.sequence),
    });
    const history = recent.flatMap((message): Array<{ sequence: number; model: ModelMessage }> => {
      if (message.status === "generating" || pendingIds.has(message.messageId)) return [];
      const text = formatMessageWithAttachments(
        message.content,
        message.attachments,
        message.status === "interrupted" ? "[以上回复中断，未完成]" : null,
        message.references,
      );
      return [{
        sequence: message.sequence,
        model: {
          role: message.sender,
          content: text,
          source: message.autonomous ? { ...source(message), messageChannel: "autonomy" } : {
            ...source(message),
            ...(message.interactionKey && { interactionKey: message.interactionKey }),
            ...(message.status === "interrupted" && { interrupted: true }),
          },
        },
      }];
    });
    for (const message of pendingMessages) {
      history.push({
        sequence: message.sequence,
        model: {
          role: "user",
          content: formatMessageWithAttachments(
            message.content,
            message.attachments,
            null,
            message.references,
          ),
          source: { ...source(message), currentUserRequest: true },
        },
      });
    }
    return history.sort((a, b) => a.sequence - b.sequence).map(({ model }) => model);
  }

  /** 汇总当前任务的目标、状态、已保存调用与进度笔记，供角色决策任务收尾。 */
  buildTaskBrief(
    storage: RoleStorage,
    roleId: string,
    taskId: string | null,
    currentExecutionId: string | null = null,
  ): TaskPromptBrief | null {
    if (taskId === null) {
      return null;
    }
    try {
      const task = storage.business.getTask(roleId, taskId);
      const calls = storage.business.listTaskToolCalls(roleId, taskId);
      const notes = storage.business
        .listTaskNotes(roleId, taskId)
        .slice(-5)
        .map((note) => note.note);
      // 外部工具需要任务行记录回执；只读查证在正式回复提交时沿用默认收口。
      const plan = getTaskPlan(storage.business.db,taskId);
      const settledForegroundRead = !plan && currentExecutionId !== null && task.initiatorExecutionId === currentExecutionId &&
        task.origin === "user" && task.status === "active" && task.waitReason === null && !task.continuable &&
        notes.length === 0 && calls.length > 0 && calls.every((call) => call.executionId === currentExecutionId &&
          call.mode === "foreground" && call.finishedAt !== null && (call.status === "success" || call.status === "failed")) &&
        !storage.business.db.prepare(`
          SELECT 1 FROM tool_calls c WHERE c.task_id = @taskId AND (
            c.effect <> 'read' OR EXISTS (SELECT 1 FROM tool_call_mode_events mode
              WHERE mode.tool_call_id = c.tool_call_id AND mode.mode = 'background')
          )
          UNION ALL SELECT 1 FROM engineering_jobs WHERE task_id = @taskId
          UNION ALL SELECT 1 FROM autonomy_wakes WHERE task_id = @taskId
          UNION ALL SELECT 1 FROM execution_stream_events s
            WHERE s.execution_id = @executionId AND s.event_type = 'tool_result_saved'
              AND json_type(s.payload_json, '$.internalStepKey') = 'text'
              AND COALESCE(json_extract(s.payload_json, '$.toolName'), '') NOT IN (
                'history_lookup', 'memory_query', 'worldbook_lookup', 'skill_read', 'attachment_inspect', 'view_image', 'wardrobe_list', 'web_reading'
              )
          LIMIT 1
        `).get({ taskId, executionId: currentExecutionId });
      return {
        taskId: task.taskId,
        goal: task.goal,
        status: task.status,
        origin: task.origin,
        toolCalls: calls.slice(-10).map((call) => ({ name: call.toolName, status: call.status })),
        draft: materialTaskDraft(storage.business.db, taskId),
        plan,
        notes,
        ...(settledForegroundRead ? { settledForegroundRead: true } : {}),
      };
    } catch {
      return null;
    }
  }

  /** 读取当前衣柜与本轮穿搭状态；衣柜为空时不向模型增加提示。 */
  buildOutfitBrief(
    storage: RoleStorage,
    roleId: string,
    state: Record<string, unknown>,
  ): OutfitBrief | null {
    const outfits = new AppearanceStore(
      storage.business.db,
      roleId,
    ).listOutfits();
    if (outfits.length === 0) {
      return null;
    }
    const rawOutfitId =
      typeof state.outfitId === "string" ? state.outfitId : null;
    const current =
      rawOutfitId === null
        ? null
        : (outfits.find((outfit) => outfit.outfitId === rawOutfitId) ?? null);
    return {
      current:
        current === null
          ? null
          : {
              outfitId: current.outfitId,
              name: current.name,
              description: current.description || current.imagePrompt || null,
              sprites: current.sprites.map((sprite) => ({
                assetId: sprite.assetId,
                displayName: sprite.displayName,
              })),
            },
      items: outfits.map((outfit) => ({
        outfitId: outfit.outfitId,
        name: outfit.name,
        sprites: outfit.sprites,
      })),
    };
  }

  /** 提交前复核状态补丁引用的服饰仍属于该角色衣柜。 */
  validateOutfitStatePatch(
    storage: RoleStorage,
    roleId: string,
    statePatch: Record<string, unknown>,
  ): Record<string, unknown> {
    const outfitId = statePatch.outfitId;
    if (outfitId === undefined) {
      return statePatch;
    }
    const exists =
      typeof outfitId === "string" &&
      new AppearanceStore(storage.business.db, roleId).getOutfit(outfitId) !==
        null;
    if (!exists) {
      throw new AppError(
        400,
        "OUTFIT_NOT_FOUND",
        "角色状态引用的服饰不在衣柜中",
        { outfitId },
      );
    }
    return statePatch;
  }

  buildSystemPrompt(input: RoleplayPromptInput): AgentSystemPrompt {
    return this.runtime.create(input);
  }
}

export function windowKey(roleId: string, windowId: string): string {
  return `${roleId}\u0000${windowId}`;
}

export function errorCodeOf(error: unknown): string {
  if (error instanceof AppError) {
    return error.code;
  }
  if (error instanceof Error && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "EXECUTION_FAILED";
}

/** 只使用模型自己声明的短步骤或检索主题；不读取工具回执、正文、路径和凭据。 */
export const memoryDetailTools = new Set(["memory_event", "memory_evidence", "memory_summary", "memory_summary_evidence", "memory_diary"]);

export function isMemoryDetailCall(call: ModelToolCall): boolean {
  if (memoryDetailTools.has(call.name)) {
    return true;
  }
  if (call.name !== "memory_query" || !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
    return false;
  }
  const action = (call.arguments as { action?: unknown }).action;
  return action === "event" || action === "evidence" || action === "summary" || action === "summary_evidence" || action === "diary";
}

export function recallStepTopic(calls: readonly ModelToolCall[]): string {
  const topics = new Set<string>();
  for (const call of calls) {
    if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) continue;
    const args = call.arguments as Record<string, unknown>;
    // 显式记忆检索已有工具结果，避免再次记作自动召回。
    if (call.name.startsWith("memory_") || call.name === "history_lookup") continue;
    const isTaskNote =
      call.name === "task_progress" ||
      (call.name === "task_control" && args.action === "progress");
    const candidate = isTaskNote ? args.note : args.topic ?? args.query;
    if (typeof candidate === "string" && /^[\p{L}\p{N} ·、，。！？：；,.!?-]{2,120}$/u.test(candidate)) {
      topics.add(candidate);
    }
  }
  return [...topics].join(" ").slice(0, 240);
}

/** 区分查过去发生的事与征求当下的意见。 */
function recallsDay(text: string): boolean {
  // 取最后的提问，避免把铺垫中的已完成动作当成这次请求的检索条件。
  const trimmed = text.replace(/[”」』"’'\s]+$/u, "");
  const focus = trimmed.split(/[，,。！？!?；;\n]+/u).map(s => s.trim()).filter(Boolean).at(-1) ?? "";
  if (/回忆|回顾|复盘|总结|记不记得|还记得/u.test(focus)) return true;
  const question = /[？?]$/u.test(trimmed) || /吗|呢|什么|哪|谁|怎么|几[点次]|多少|有没有/u.test(focus);
  if (!question) return false;
  if (/记得|发生|已经|刚才|刚刚/u.test(focus)) return true;
  // “愿意了吗”在征求意见，“说过愿意吗”则在核对说过的话。
  const choice = focus.search(/愿意|可以|可否|能否|能不能|要不要/u);
  const past = focus.search(/(?<!为)了|过(?!来|去|程)|(?:谁|怎么|哪|什么|几|多少|是).{0,24}的(?:吗|呢|来着)?$/u);
  return past >= 0 && (choice < 0 || past < choice);
}

const relativeDay = /今天|明天|昨天|大?前天/u;

export function extractDateRange(
  source: string | readonly Pick<ClaimedMessage, "content" | "createdAt">[],
  now: Date,
  timeZone: string | undefined,
  storyClock = false,
): { dateFrom?: string; dateTo?: string } {
  const text = typeof source === "string" ? source : source.map(m => m.content).join(" ");
  // 同时提及不同日子、从当下追溯旧事时，保留全文检索，不能硬裁到最近一天。
  const days = new Set(text.match(new RegExp(String.raw`\d{4}-\d{2}-\d{2}|${relativeDay.source}`, "gu")));
  if (days.size !== 1 || /去年|前年|上(?:周|个?月|星期|次|回)|当年|那(?:天|次|年|时候)|以前|之前|过去|当初|[一二三四五六七八九十几两\d]+(?:年|个?月|周|天)前/u.test(text)) return {};
  const explicit = /(\d{4}-\d{2}-\d{2})/.exec(text);
  if (explicit?.[1] !== undefined) {
    return { dateFrom: explicit[1], dateTo: explicit[1] };
  }
  // 剧情里的“昨天”可能只在现实中经过了几分钟，不能按设备日期过滤掉它。
  if (storyClock || text.includes("大大前天")) return {};
  // 排队或合并领取可能跨午夜。相对日期只按说出它的那条消息解释，多天同词不强裁到其中一天。
  const sentDays = new Set(typeof source === "string" ? [] : source
    .filter(m => relativeDay.test(m.content) && Number.isFinite(Date.parse(m.createdAt)))
    .map(m => localDateFromIso(m.createdAt, timeZone)));
  if (sentDays.size > 1) return {};
  const today = sentDays.values().next().value ?? localDateFromIso(now.toISOString(), timeZone);
  if (text.includes("今天")) {
    return recallsDay(text) ? { dateFrom: today, dateTo: today } : {};
  }
  if (text.includes("明天")) {
    // 邀约的发生日并不是过往经验的发生日。核对已有约定或日程时仍按指定日期查。
    if (!recallsDay(text) && !mentionsAgreement(text) && !/日程|安排|预约|计划|备忘|提醒/u.test(text)) return {};
    const date = shiftDate(today, 1);
    return { dateFrom: date, dateTo: date };
  }
  if (text.includes("昨天")) {
    const date = shiftDate(today, -1);
    return { dateFrom: date, dateTo: date };
  }
  if (text.includes("前天")) {
    const date = shiftDate(today, text.includes("大前天") ? -3 : -2);
    return { dateFrom: date, dateTo: date };
  }
  return {};
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** 切段／暂停／熔断时模型没有正文的兜底说明（只描述已发生的状态）。 */
export function segmentNotice(kind: AgentSegmentStopKind): string {
  switch (kind) {
    case "round_limit":
    case "continue_requested":
      return "本段执行已到达阶段上限，进度与工具结果都已保存，我接着往下推进。";
    case "pause_requested":
      return "这一步先停在这里，等你确认后我再接着做。";
    case "circuit_breaker":
      return "连续多次执行没有取得进展，我先暂停这个任务，请你确认下一步怎么处理。";
  }
}
