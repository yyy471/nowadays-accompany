import path from "node:path";
import { z } from "zod";
import { AppError, AutonomyBudgetExhaustedError, ExecutionSupersededError, RoleStopRequestedError, TaskEndedError } from "../../domain/errors.js";
import { editLines, editsSchema } from "../../skills/material-review.js";
import { reviewMaterials, type WithMaterials } from "./material-review-flow.js";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES } from "../../domain/message-attachment.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { parseNowadaysStageCardSet, readStageCardSetFromPayload } from "../../domain/stage-card.js";
import { appendRoleStages } from "../role/role-stage-append.js";
import type { ConversationTool, ConversationToolContext } from "../../domain/conversation.js";
import { MaterialStore } from "../../skills/material-store.js";
import { projectPaths } from "../../skills/authoring.js";
import { originalInstructions } from "../../skills/official-skill.js";
import { roleModuleMaterialKey } from "../../domain/role-module-format.js";
import type { RoleModuleImportMaterial, RoleModuleSource } from "../transfer/import-material.js";
import type { AdminToolServices } from "../role/admin-services.js";
import type { RoleAccess } from "../role/role-access.js";
import type { MessageAttachmentService } from "./message-attachment-service.js";

interface MaterialToolInput {
  roleId: string;
  roleAccess: Pick<RoleAccess, "withStore" | "withStoreAsync" | "requireReady">;
  attachments?: Pick<MessageAttachmentService, "stageDeliveryGroup"> | null;
  admin?: {
    roles: Pick<AdminToolServices["roles"], "getRole" | "getWorldbookRuntime">;
    activity: Pick<AdminToolServices["activity"], "view">;
    roleTransfer?: Pick<NonNullable<AdminToolServices["roleTransfer"]>,
      "committedPublication" | "previewModuleImport" | "confirmPublication">;
  } | null;
}

// Responses 不支持正则前瞻。只改工具声明，执行时仍由原校验器拦截设备保留名。
const toolMaterialId = roleModuleMaterialKey.meta({
  pattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$",
  description: "作品 ID 不可使用 con、prn、aux、nul、com1 至 com9、lpt1 至 lpt9。",
});
const fields = {
  id: toolMaterialId.optional(), revision: z.number().int().nonnegative().optional(),
  file: z.string().min(1).max(200).optional(), content: z.string().max(400000).optional(),
  find: z.string().min(1).max(400000).optional(), offset: z.number().int().nonnegative().optional(),
};
const edit = z.strictObject({ ...fields,
  action: z.enum(["list", "plan", "read", "write", "replace", "revise", "review", "check", "build", "deliver"]),
  brief: z.string().trim().min(1).max(16000).optional(), edits: editsSchema.optional(),
});
const apply = z.strictObject({ id: toolMaterialId, revision: z.number().int().positive(),
  action: z.enum(["preview", "confirm", "status"]), targetRoleId: z.string().uuid().optional(), previewId: z.string().uuid().optional(),
  scope: z.enum(["all", "books", "card", "append", "revise"]).optional(),
  stageIds: z.array(z.string().min(1)).min(1).max(20).optional(), expectedRevision: z.number().int().nonnegative().optional(),
  bookConflicts: z.record(z.string(), z.enum(["rename", "skip", "replace"])).optional() });

type Work = ReturnType<MaterialStore["compile"]>;
function publication(work: Work, args: z.infer<typeof apply>, input: MaterialToolInput): Extract<RoleModuleSource, { kind: "modules" }> {
  const materials: RoleModuleImportMaterial[] = [];
  const scope = args.scope ?? "all";
  const partial = scope === "append" || scope === "revise";
  if (!partial && args.stageIds) throw new AppError(400, "MATERIAL_SCOPE", "选择阶段时请指定追加或修订");
  let card = scope === "books" ? undefined : work.card;
  const warnings: string[] = [];
  if (partial) {
    const role = input.admin!.roles.getRole(required(args.targetRoleId, "targetRoleId"));
    if (role.definitionRevision !== required(args.expectedRevision, "expectedRevision"))
      throw new AppError(409, "MATERIAL_REVISION_CONFLICT", "设定已更新，请重读原角色卡");
    const old = readStageCardSetFromPayload(role.definition.payload);
    if (!old || !card) throw new AppError(409, "ROLE_STAGE_CARD_REQUIRED", "需要原角色卡和已发行的阶段卡");
    const ids = required(args.stageIds, "stageIds");
    if (scope === "append") {
      const merged = appendRoleStages(old, card, ids);
      if (!merged.addedStageIds.length) throw new AppError(409, "MATERIAL_UNCHANGED", "已含全部所选阶段");
      if (merged.stagesWithoutIncoming.length) warnings.push("无入边 " + merged.stagesWithoutIncoming.join("、"));
      if (merged.skippedStageIds.length) warnings.push("跳过相同阶段 " + merged.skippedStageIds.join("、"));
      card = merged.stageCardSet;
    } else {
      const incoming = new Map(card.stages.map(s => [s.stageId, s]));
      if (ids.some(id => !incoming.has(id) || !old.stages.some(s => s.stageId === id)))
        throw new AppError(409, "MATERIAL_TARGET_MISSING", "只能按已有的相同阶段标识修订");
      card = parseNowadaysStageCardSet({ ...old, stages: old.stages.map(s =>
        ids.includes(s.stageId) ? { ...incoming.get(s.stageId)!, order: s.order } : s) });
    }
  }
  if (card) materials.push({ module: "card", id: "card", label: card.name, data: card, files: new Map(), warnings });
  if (scope === "all" || scope === "books") for (const id of work.project.worldbooks) {
    const data = JSON.parse(work.files.get("nowadays-files/worldbooks/" + id + ".json")!);
    materials.push({ module: "worldbooks", id, label: data.book.name, data, files: new Map() });
  }
  if (!materials.length) throw new AppError(400, "MATERIAL_SCOPE", "本稿没有所选材料");
  return { kind: "modules", digest: work.digest, defaults: {}, materials, ...(card && { stageCardSet: card }) };
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new AppError(400, "MATERIAL_ARGUMENT_REQUIRED", "缺少 " + name);
  return value;
}

async function runEdit(input: MaterialToolInput, args: z.infer<typeof edit>, ctx: ConversationToolContext) {
  const original = originalInstructions();
  const use: WithMaterials = fn => input.roleAccess.withStore(input.roleId, storage =>
    fn(new MaterialStore(storage.business.db, original)));
  if (args.action === "list") return { projects: use(store => store.list()) };
  const inspect = async (id: string, revision: number, scope: "outline" | "stages" | "all") => {
    try {
      return await reviewMaterials(use, ctx, id, revision, scope);
    } catch (error) {
      ctx.checkDispatch?.();
      if (error instanceof AutonomyBudgetExhaustedError || error instanceof TaskEndedError ||
          error instanceof ExecutionSupersededError || error instanceof RoleStopRequestedError) throw error;
      if (error instanceof AppError && error.code === "MATERIAL_REVISION_CONFLICT") throw error;
      const code = error instanceof AppError ? error.code : "MATERIAL_REVIEW_INTERRUPTED";
      throw new AppError(409, code, error instanceof AppError ? error.message : "独立审稿或试演中断，已保存草稿和进度",
        { ...(error instanceof AppError && typeof error.details === "object" && error.details), id, revision,
          next: "先 read 核对最新稿次，补齐缺项或修正错误后用 review 续审，不要重复写入。" });
    }
  };
  if (args.action === "plan") {
    const plan = JSON.parse(required(args.content, "content"));
    if (args.id && args.id !== plan?.id) throw new AppError(400, "MATERIAL_ID_MISMATCH", "作品编号不符");
    const saved = use(store => store.plan(plan, required(args.revision, "revision"), ctx.executionId, args.brief));
    const review = await inspect(saved.id, saved.revision, "outline");
    return { ...saved, ...(review ? { review } : {}) };
  }
  const id = required(args.id, "id");
  if (args.action === "read") return use(store => {
    const draft = store.read(id, args.revision);
    if (!args.file) {
      const { review, ...info } = draft;
      return { ...info, brief: review.brief, review: { outline: review.outline?.pass,
        stages: Object.fromEntries(Object.entries(review.stages ?? {}).map(([file, r]) => [file, r.pass])),
        collection: review.collection?.pass, trials: review.trials?.length,
        transitionCases: review.transitions?.reduce((n, stage) => n + stage.decisions.length, 0), verdict: review.verdict?.pass } };
    }
    const source = store.text(draft, args.file);
    const start = args.offset ?? 0;
    let end = Math.min(start + 5000, source.length);
    if (/[\uD800-\uDBFF]/u.test(source.charAt(end - 1))) end--;
    return { revision: draft.revision, file: args.file, content: source.slice(start, end),
      firstLine: source.slice(0, start).split("\n").length, nextOffset: end < source.length ? end : null };
  });
  const revision = required(args.revision, "revision");
  if (args.action === "write" || args.action === "replace" || args.action === "revise") {
    const file = required(args.file, "file");
    const saved = use(store => {
      const content = args.action === "revise"
        ? editLines(store.text(store.read(id, revision), file), required(args.edits, "edits"))
        : required(args.content, "content");
      return store.write(id, revision, file, content, ctx.executionId,
        args.action === "replace" ? required(args.find, "find") : undefined);
    });
    const review = await inspect(id, saved.revision, "stages");
    return { ...saved, ...(review ? { review } : {}) };
  }
  if (args.action === "review") {
    const draft = use(store => store.read(id, revision));
    const incomplete = projectPaths(draft.project).some(file => !draft.index[file]);
    return { id, revision, review: await inspect(id, revision, incomplete ? "stages" : "all") };
  }
  if (args.action !== "deliver") {
    const review = await inspect(id, revision, "all");
    if (review && !review.pass) throw new AppError(409, "MATERIAL_REVIEW_REQUIRED",
      "审稿未通过，请按意见局部精修，重新检查后才能发行", { id, revision, review });
    const mode = args.action === "build" ? "build" : "check";
    const work = mode === "build"
      ? await input.roleAccess.withStoreAsync(input.roleId, storage =>
        new MaterialStore(storage.business.db, original).publish(id, revision, () => ctx.checkDispatch?.()))
      : use(store => store.compile(id, revision, "check"));
    return { id, revision, manifest: work.manifest, published: mode === "build", review,
      files: [...work.files.keys()], warnings: work.warnings.slice(0, 12) };
  }
  const value = { work: use(store => store.compile(id, revision, "published")), revision };
  if (!input.attachments) throw new AppError(409, "MATERIAL_DELIVERY_UNAVAILABLE", "当前会话无法交付附件");
  const entries = [...value.work.files].filter(([name]) => !args.file || args.file === name);
  if (!entries.length) throw new AppError(404, "MATERIAL_FILE_NOT_FOUND", "请从成品清单选择文件");
  const large = !args.file && (entries.length > MAX_ATTACHMENTS_PER_MESSAGE ||
    entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0) > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES);
  const files = entries.filter(([name]) => !large || name === "project.json").map(([name, text]) => {
    const base = path.basename(name);
    const collision = name.includes("/worldbooks/") && ["card.json", "project.json", "manifest.json"].includes(base);
    return { fileName: collision ? "worldbook." + base : base, data: Buffer.from(text) };
  });
  const staged = await input.attachments.stageDeliveryGroup(ctx, files,
    { id: value.work.project.id, revision: value.revision });
  return { staged: staged.map(item => item.attachment.fileName), revision: value.revision,
    ...(large && { fullSetViaReader: true, instruction: "超出消息附件上限，只随信发送制作计划。请用户点查看整套作品，保存全部原稿和导入文件。" }) };
}

interface Pending {
  preview_id: string;
  summary: string;
  execution_id: string;
  target_role_id: string | null;
  result_json: string | null;
}

async function runImport(input: MaterialToolInput, args: z.infer<typeof apply>, ctx: ConversationToolContext) {
  const service = input.admin?.roleTransfer;
  if (!service || !isAdminSeat(input.roleAccess.requireReady(ctx.roleId).builtinKey))
    throw new AppError(403, "MATERIAL_ADMIN_REQUIRED", "请在主角色对话中办理");
  if (ctx.autonomous) throw new AppError(403, "MATERIAL_USER_REQUIRED", "请在用户直接委托的对话中办理");
  const { id, revision } = args;
  if (args.action === "status") {
    return input.roleAccess.withStore(ctx.roleId, ({ business }) => {
      const rows = business.db.prepare(`SELECT * FROM material_previews WHERE window_id=? AND project_id=? AND revision=?
        ORDER BY rowid DESC LIMIT 20`).all(ctx.windowId, id, revision) as Pending[];
      return { previews: rows.filter(row => !args.previewId || row.preview_id === args.previewId).map(row => ({
        previewId: row.preview_id, summary: row.summary, result: row.result_json ? JSON.parse(row.result_json) :
          service.committedPublication(row.preview_id, row.target_role_id),
      })) };
    });
  }
  const read = () => input.roleAccess.withStore(ctx.roleId, ({ business }) => {
    const store = new MaterialStore(business.db, originalInstructions());
    if (store.read(id).revision !== revision) throw new AppError(409, "MATERIAL_PREVIEW_STALE", "已有新稿，请重新预检");
    return publication(store.compile(id, revision, "published"), args, input);
  });
  if (args.action === "preview") {
    const source = read();
    const selection = source.materials.map(({ module, id }) => ({ module, id }));
    const partial = args.scope === "append" || args.scope === "revise";
    const result = await service.previewModuleImport({
      source: id, entry: "status", publication: read, preserveProfile: partial,
      target: args.targetRoleId ? { kind: "existing", roleId: args.targetRoleId } : { kind: "new" },
      selection, options: { bookConflicts: args.bookConflicts },
    });
    if (!result.previewId) return { conflicts: result.bookConflicts, requiresDefinition: result.requiresDefinition };
    const previewId = result.previewId;
    const card = result.stageCardSet;
    const title = card ? "《" + card.name + "》" + card.stages.length + " 阶段，默认 " + card.defaultStageId +
      "（" + card.stages.find(stage => stage.stageId === card.defaultStageId)!.title + "）" : "";
    const books = result.bookActions.map(b => b.name + "（" + ({ rename: "改名追加", skip: "跳过", replace: "替换", append: "追加" })[b.action] + "）");
    const change = partial ? (args.scope === "append" ? "追加阶段 " : "修订阶段 ") + args.stageIds!.join("、") :
      card ? "替换整卡、名称与简介" : "更新世界书";
    const label = args.targetRoleId ? result.targetDisplayName + "（" + args.targetRoleId.slice(0, 8) + "）" + change : "创建角色";
    const stop = result.targetActivityState === "active" ? "短暂停止，完成后恢复" : "";
    const greeting = !args.targetRoleId && card?.greetings.length ? "开场白 " + card.greetings.length + " 条" : "";
    const summary = [label, title, greeting, ...books, ...result.items.flatMap(item => item.warnings ?? []), stop,
      "确认导入 " + previewId.slice(0, 8)].filter(Boolean).join(" · ");
    input.roleAccess.withStore(ctx.roleId, ({ business }) => business.db.prepare(
      `INSERT INTO material_previews(preview_id,project_id,revision,window_id,execution_id,target_role_id,summary) VALUES(?,?,?,?,?,?,?)`)
      .run(previewId, id, revision, ctx.windowId, ctx.executionId, args.targetRoleId ?? null, summary));
    return { previewId, summary, requiresStopped: result.requiresStopped,
      stages: card?.stages.map(({ stageId, title }) => ({ stageId, title })),
      instruction: "原样展示 summary，请用户明确回复确认导入。不可自行确认。" };
  }
  if (args.targetRoleId || args.scope || args.stageIds || args.bookConflicts || args.expectedRevision !== undefined)
    throw new AppError(400, "MATERIAL_CONFIRM_OPTIONS", "确认只传 id、revision 及 previewId。改选后须重新预览");
  // 后续轮次的模型未必能看见上轮的内部回执。只在上条已送达消息能唯一定位预览时补回编号。
  const key = args.previewId ?? input.roleAccess.withStore(ctx.roleId, ({ business }) => {
    const rows = business.db.prepare(`SELECT p.preview_id FROM material_previews p
      JOIN (SELECT execution_id,content FROM messages WHERE window_id=? AND sender='assistant'
        AND status='completed' AND deleted_at IS NULL ORDER BY sequence DESC LIMIT 1) m ON m.execution_id=p.execution_id
      WHERE p.project_id=? AND p.revision=? AND p.window_id=? AND instr(m.content,substr(p.preview_id,1,8))>0`)
      .all(ctx.windowId, id, revision, ctx.windowId) as { preview_id: string }[];
    if (rows.length !== 1) throw new AppError(409, "MATERIAL_CONFIRMATION_REQUIRED", "请提供唯一的本次预检编号");
    return rows[0]!.preview_id;
  });
  const { cached, target } = input.roleAccess.withStore(ctx.roleId, ({ business }) => {
    const db = business.db;
    const saved = db.prepare(`SELECT * FROM material_previews WHERE preview_id=? AND project_id=? AND revision=? AND window_id=?`)
      .get(key, id, revision, ctx.windowId) as Pending | undefined;
    if (!saved) throw new AppError(404, "MATERIAL_PREVIEW_MISSING", "未找到对应预检");
    const target = saved.target_role_id;
    const cached = saved.result_json ? JSON.parse(saved.result_json) as { roleId: string; created: boolean } :
      service.committedPublication(key, target);
    if (cached) return { cached, target };
    // 只接受已送达的预览后紧接的真实用户回复，不能靠模型参数或被导入的文本伪造确认。
    const previous = db.prepare(`SELECT content,execution_id,sequence FROM messages WHERE window_id=? AND sender='assistant'
      AND status='completed' AND deleted_at IS NULL ORDER BY sequence DESC LIMIT 1`).get(ctx.windowId) as { content: string; execution_id: string; sequence: number } | undefined;
    const replies = db.prepare(`SELECT content,claimed_by_execution_id FROM messages WHERE window_id=? AND sender='user'
      AND deleted_at IS NULL AND sequence>?`).all(ctx.windowId, previous?.sequence ?? 0) as { content: string; claimed_by_execution_id: string }[];
    const normalize = (s: string) => s.replace(/\s+/gu, "");
    const answer = normalize(replies[0]?.content ?? "").replace(/[。！!]$/u, "");
    const exact = answer === "确认导入" + key.slice(0, 8);
    const unique = (previous?.content.match(/确认导入\s*[0-9a-f]{8}/gu) ?? []).length === 1;
    if (!previous || previous.execution_id !== saved.execution_id || !normalize(previous.content).includes(normalize(saved.summary)) ||
        replies.length !== 1 || replies[0]?.claimed_by_execution_id !== ctx.executionId || ctx.executionId === saved.execution_id ||
        !(exact || unique && ["确认导入", "确认", "确定导入"].includes(answer)))
      throw new AppError(409, "MATERIAL_CONFIRMATION_REQUIRED", "需要展示本次完整预览后，由用户明确回复确认导入");
    return { cached: null, target };
  });
  ctx.checkDispatch?.();
  const result = cached ?? await service.confirmPublication(key, target, () => ctx.checkDispatch?.());
  try {
    input.roleAccess.withStore(ctx.roleId, ({ business }) => business.db.prepare(
      "UPDATE material_previews SET result_json=? WHERE preview_id=?").run(JSON.stringify(result), key));
    const role = input.admin!.roles.getRole(result.roleId);
    return { ...result, name: role.displayName, definitionRevision: role.definitionRevision,
      worldbooks: input.admin!.roles.getWorldbookRuntime(result.roleId).books.map(b => b.name),
      activity: input.admin!.activity.view(result.roleId).state };
  } catch {
    throw new AppError(503, "MATERIAL_VERIFY_PENDING", "已提交，状态暂无法回读，请用 status 核查，不要重复建角",
      { previewId: key, ...result });
  }
}

// 仅使用本地审稿流程的实际结论。read 中的进度摘要不能作为通过凭据。
function verification(value: unknown) {
  const result = value as { id?: unknown; review?: { step?: string; pass?: boolean } } | undefined;
  const report = result?.review;
  if (typeof result?.id !== "string" || typeof report?.pass !== "boolean") return {};
  const level = report.step === "outline" ? 1 : report.step === "stage" ? 2 : 3;
  return { verification: { subject: "作品 " + result.id, level, passed: report.pass } };
}

export function materialTool(input: MaterialToolInput, admin = false): ConversationTool {
  return {
    name: admin ? "app_material" : "material", source: admin ? "admin" : "skill",
    ...(!admin && { isolatedRounds: "authoring" as const }),
    delivers: args => !admin && args.action === "deliver",
    requiresTask: args => admin ? args.action === "confirm" || args.action === "preview"
      : ["plan", "write", "replace", "revise", "review", "check", "build", "deliver"].includes(String(args.action)),
    // 反复读取同一份审稿回执不应绕过无进展暂停。
    countsAsProgress: args => admin ? args.action === "confirm"
      : ["plan", "write", "replace", "revise", "deliver"].includes(String(args.action)),
    checkKinds: args => ["list", "read", "status"].includes(String(args.action)) ? ["readback", "result"] :
      ["review", "check"].includes(String(args.action)) ? ["probe", "result"] : ["result"],
    description: admin ? "按作品 id 和稿次 revision 预检已发行材料。默认新建，targetRoleId 指定已有目标。scope 可选 books、card、append 或 revise，后两者按 stageIds 和原设定 expectedRevision 处理。用户确认预览后用同一 previewId 确认。结果不明先用 status 核查。" :
      "按官方 Skill 制作。list 列作品，plan 传 project.json 字符串 content、已确认方向 brief（新作 revision=0）。read 读计划或 file 原文，write 写一个单元，replace 按唯一 find 替换，revise 对一个 file 的多段原文提交 edits（first、last 为从1开始的行号，content 为整行新文）。卡片保存后自动独立审稿。review.pass=false 时根据意见精修，不要跳过。review 续审，check 复核整卡并试演，build 通过后发行，deliver 暂存附件。写入和交付须用最新 revision。",
    inputSchema: z.toJSONSchema(admin ? apply : edit),
    async execute(args, ctx) {
      try {
        if (ctx.roleId !== input.roleId) throw new AppError(403, "MATERIAL_SCOPE", "作品归属不符");
        ctx.checkDispatch?.();
        const result = admin ? await runImport(input, apply.parse(args), ctx) : await runEdit(input, edit.parse(args), ctx);
        return { status: "success", adaptedResult: result, ...(!admin && verification(result)) };
      } catch (err) {
        if (err instanceof AutonomyBudgetExhaustedError || err instanceof TaskEndedError ||
            err instanceof ExecutionSupersededError || err instanceof RoleStopRequestedError || ctx.signal.aborted) throw err;
        const code = err instanceof AppError ? err.code : "MATERIAL_INVALID";
        return { ...(!admin && err instanceof AppError && code === "MATERIAL_REVIEW_REQUIRED" && verification(err.details)),
          status: code === "MATERIAL_VERIFY_PENDING" ? "unknown" : "failed", diagnosticCode: code, adaptedResult: {
          code, message: err instanceof Error ? err.message : "未能处理作品", ...(err instanceof AppError && { details: err.details }) } };
      }
    },
  };
}
