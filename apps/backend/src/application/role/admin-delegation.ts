import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { ConversationTool, ConversationToolContext, ConversationToolOutcome } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import { failedOutcome, TOOL_RESULT_LIMIT, truncateValue } from "../../domain/tool-outcome.js";
import { needsCredentialEntry } from "./admin-credentials.js";

type Context = ConversationToolContext;
type Args = Record<string, unknown>;
type Run = (ctx: Context) => unknown;

/** 预检和提交共用业务代码。只保留待核对状态的摘要，不跨轮保存连接、原图或执行闭包。 */
export class PendingAction {
  constructor(readonly summary: string, readonly version: string, readonly run: Run) {}
}

export function approval(summary: string, snapshot: unknown, run: Run) {
  return new PendingAction(summary, createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), run);
}

interface DelegatedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  confirm: readonly string[];
  delivers: readonly string[];
  prepare(args: Args, ctx: Context): unknown;
}

// 部分模型只接受顶层 object。把动作和各自必填项放进声明，执行时仍按原判别联合严格校验。
function modelSchema(schema: z.ZodType): Args {
  const json = z.toJSONSchema(schema, { io: "input" });
  if (!Array.isArray(json.oneOf)) return json;
  const properties: Args = {};
  const actions: string[] = [];
  const usage: string[] = [];
  for (const branch of json.oneOf) {
    const { action, ...fields } = branch.properties ?? {};
    if (!action || typeof action !== "object" || typeof action.const !== "string")
      throw new Error("ADMIN_TOOL_ACTION_SCHEMA_INVALID");
    actions.push(action.const);
    const required = (branch.required as string[]).filter(key => key !== "action");
    const optional = Object.keys(fields).filter(key => !required.includes(key));
    usage.push(action.const + (required.length ? " 需 " + required.join(",") : "") +
      (optional.length ? " 可选 " + optional.join(",") : ""));
    Object.assign(properties, fields);
  }
  properties.action = { type: "string", enum: actions, description: usage.join("。") };
  return { type: "object", required: ["action"], additionalProperties: false, properties };
}

export function delegatedTool<T extends z.ZodType>(spec: {
  name: string; description: string; schema: T; confirm: readonly string[]; delivers?: readonly string[];
  prepare(args: z.output<T>, ctx: Context): unknown;
}): DelegatedTool {
  return {
    name: spec.name, description: spec.description, inputSchema: modelSchema(spec.schema),
    confirm: spec.confirm, delivers: spec.delivers ?? [],
    prepare: (args, ctx) => spec.prepare(spec.schema.parse(args), ctx),
  };
}

type Offer = {
  roleId: string; windowId: string; previewExecution: string; summary: string; version: string;
  tool: DelegatedTool; args: Args; deadline: number;
};
const confirmation = z.strictObject({ code: z.string().regex(/^[0-9a-fA-F]{8}$/).toLowerCase() });
const expired = () => new AppError(409, "ADMIN_PREVIEW_EXPIRED", "预览已过期、已使用或不属于此窗口，请先核对上次结果。");
const requireReply = () => new AppError(409, "ADMIN_CONFIRMATION_REQUIRED", "请原样展示完整预览，等待原窗口下一条用户回复确认办理及识别码。");

/** 一个应用实例持有一份短时预览。宿主从当前执行和真实消息验证授权，模型只负责转交编号。 */
export class AdminDelegation {
  private readonly offers = new Map<string, Offer>();

  constructor(private readonly tools: readonly DelegatedTool[], private readonly host: {
    now(): Date;
    seat(roleId: string): string | null;
    desktop(request: Pick<Context, "roleId" | "windowId" | "executionId">): boolean;
    confirmed(request: {roleId: string; windowId: string; executionId: string; previewExecution: string; summary: string; code: string}): boolean;
  }) {}

  allowed(request: Pick<Context, "roleId" | "windowId" | "executionId">) {
    return isAdminSeat(this.host.seat(request.roleId)) && this.host.desktop(request);
  }

  forWindow(roleId: string, windowId: string): ConversationTool[] {
    const check = (ctx: Context) => {
      ctx.signal.throwIfAborted();
      ctx.checkDispatch?.();
      if (ctx.autonomous || ctx.roleId !== roleId || ctx.windowId !== windowId || !this.allowed(ctx))
        throw new AppError(403, "ADMIN_DIRECT_REQUIRED", "请在桌面主角色的原对话中办理。");
    };
    const execute = (tool?: DelegatedTool): ConversationTool["execute"] => async (args, ctx) => {
      let dispatched = false;
      try {
        check(ctx);
        if (needsCredentialEntry(tool?.name ?? "app_confirm_action", args))
          return failedOutcome("CREDENTIALS_VIA_SETTINGS_ONLY", "请在系统设置中填写凭据，完成后继续办理");
        let result: unknown;
        if (tool) {
          ctx.onDispatch?.();
          const value = await tool.prepare(args, ctx);
          check(ctx);
          if (tool.confirm.includes(String(args.action)) !== (value instanceof PendingAction))
            throw new AppError(500, "ADMIN_PREVIEW_INVALID", "操作的确认要求不匹配，已停止办理。");
          result = value instanceof PendingAction ? this.preview(tool, args, ctx, value) : value;
        } else {
          const { code } = confirmation.parse(args);
          const offer = this.offers.get(code);
          if (!offer || offer.deadline <= this.host.now().getTime() || offer.roleId !== roleId || offer.windowId !== windowId)
            throw expired();
          if (!this.host.confirmed({ roleId, windowId, executionId: ctx.executionId,
            previewExecution: offer.previewExecution, summary: offer.summary, code })) throw requireReply();
          // 最终复核只允许同步读取当前配置，禁止在确认的服务与实际调用之间切换绑定。
          const latest = offer.tool.prepare(offer.args, ctx);
          check(ctx);
          if (offer !== this.offers.get(code) || offer.deadline <= this.host.now().getTime()) throw expired();
          // 复核期间可能换稿、撤权或重复提交。消费和派发之间不能再让出执行权。
          this.offers.delete(code);
          if (!(latest instanceof PendingAction) || latest.version !== offer.version || summaryFor(latest, code) !== offer.summary)
            throw new AppError(409, "ADMIN_PREVIEW_CHANGED", "目标、版本或服务已变化，请重新预览后确认。");
          ctx.onDispatch?.();
          dispatched = true;
          result = await latest.run(ctx);
        }
        return { status: "success", rawResponse: result, adaptedResult: truncateValue(result, TOOL_RESULT_LIMIT) };
      } catch (error) {
        if (error instanceof z.ZodError && !dispatched)
          return failedOutcome("INVALID_TOOL_ARGUMENTS", "请核对动作与所需字段，不要附带无关参数。");
        // 服务异常可能包含原始地址、路径、提示词或第三方回显，只转交公开错误码。
        const code = error instanceof AppError && /^[A-Z][A-Z0-9_]{1,79}$/.test(error.code) ? error.code : "ADMIN_ACTION_FAILED";
        const failure = failedOutcome(code, code.startsWith("ADMIN_") && error instanceof AppError ? error.message :
          dispatched ? "已尝试办理，请先核对目标状态与原回执，不要重复提交。" : "请核对目标、版本、服务状态和操作范围。");
        return dispatched && (!(error instanceof AppError) || error.status >= 500)
          ? { ...failure, status: "unknown" } satisfies ConversationToolOutcome : failure;
      }
    };
    return [
      ...this.tools.map((tool): ConversationTool => ({
        name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        source: "admin", directOnly: true, effect: "read", recorded: true, execute: execute(tool),
      })),
      {
        name: "app_confirm_action", source: "admin", directOnly: true, recorded: true, effect: "action",
        description: "只在原窗口完整展示 summary 后，用户下一条明确回复「确认办理 XXXXXXXX」时提交对应 code。不能替用户确认，修改内容须重新预览，回执不明先查结果。",
        inputSchema: z.toJSONSchema(confirmation, { io: "input" }),
        delivers: args => {
          const entry = this.offers.get(String(args.code).toLowerCase());
          return !!entry && entry.tool.delivers.includes(String(entry.args.action));
        },
        execute: execute(),
      },
    ];
  }

  private preview(tool: DelegatedTool, args: Args, ctx: Context, pending: PendingAction) {
    const now = this.host.now().getTime();
    for (const [key, offer] of this.offers) if (offer.deadline <= now) this.offers.delete(key);
    if (this.offers.size >= 128) throw new AppError(409, "ADMIN_PREVIEW_LIMIT", "待确认预览过多，请稍后再试。");
    let code: string;
    do { code = randomBytes(4).toString("hex"); } while (this.offers.has(code));
    const summary = summaryFor(pending, code);
    const deadline = now + 10 * 60_000;
    const receipt = { requiresConfirmation: true, summary, code, expiresAt: new Date(deadline).toISOString(),
      instruction: "尚未执行。请原样展示整行 summary，等用户在本窗口下一条消息确认后调用 app_confirm_action。" };
    if (Array.from(JSON.stringify(receipt)).length > TOOL_RESULT_LIMIT)
      throw new AppError(400, "ADMIN_PREVIEW_TOO_LONG", "预览过长，无法完整展示。请缩短内容或在桌面对应页面办理。");
    this.offers.set(code, { roleId: ctx.roleId, windowId: ctx.windowId, previewExecution: ctx.executionId,
      version: pending.version, summary, deadline, tool, args: structuredClone(args) });
    return receipt;
  }
}

function summaryFor(value: PendingAction, code: string) {
  // 短信会移除动作、台词和演出标记。把标记中的特殊字符按 JSON 转义展示，避免改变原意或藏起费用。
  const text = value.summary.replace(/[<>\[\]*\x60“”「」『』【】()（）\r\n\u2028\u2029]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  return text + " · 确认办理 " + code;
}
