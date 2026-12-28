import { randomUUID } from "node:crypto";
import { installedExecutable } from "./engineering-registry.mjs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ResourceService } from "../application/resources/resource-service.js";
import type { RoleAccess } from "../application/role/role-access.js";
import { XIA_CHENG_BUILTIN_KEY } from "../domain/admin-seat.js";
import { AppError } from "../domain/errors.js";
import { isManagedPiResource, managedPiCommand, modelConfigSchema } from "../domain/resource.js";
import type { ModelServiceConfig } from "../domain/model.js";
import { normalizeGeminiModelId } from "../model/google-gemini.js";
import { EngineeringJobs } from "../storage/conversation/engineering-jobs.js";
import type { AppStore, ResourceRecord } from "../storage/core/app-store.js";
import { runWithDecisionCommit } from "../storage/core/transaction-group.js";

import { engineeringRoute } from "./engineering-route.js";
import { engineeringCatalog, programChoices, type EngineeringExecutor } from "./engineering-catalog.js";

type Purpose = "build" | "revise" | "review";
type ExecutorConfig = { id: string; enabled: boolean; allowedMembers: Source[] | null };
const modelNameSchema = z.string().trim().min(1).max(200);
const memberSchema = z.object({
  resourceId: z.string().min(1), modelName: modelNameSchema, enabled: z.boolean(),
  maxTokens: z.number().int().min(1024).max(131072).optional(),
  contextWindow: z.number().int().min(8192).max(2_000_000).optional(),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
}).strict();
const modeSchema = z.enum(["priority", "round_robin"]);
const executorUpdate = z.object({
  id: z.string().min(1), enabled: z.boolean().optional(),
  candidateId: z.string().uuid().optional(),
  executablePath: z.string().trim().min(1).max(4096).nullable().optional(),
  allowedMembers: z.array(memberSchema.pick({ resourceId: true, modelName: true })).nullable().optional(),
}).strict();
export const engineeringSettingsUpdate = z.object({
  expectedRevision: z.number().int().nonnegative(),
  defaultExecutorId: z.string().min(1).optional(), executors: z.array(executorUpdate).optional(),
  enabled: z.boolean().optional(), mode: modeSchema.optional(), allowShell: z.boolean().optional(), members: z.array(memberSchema).optional(),
}).strict();
const memberPatch = memberSchema.partial({ enabled: true }).extend({
  maxTokens: memberSchema.shape.maxTokens.nullable(),
  contextWindow: memberSchema.shape.contextWindow.nullable(),
  thinkingLevel: memberSchema.shape.thinkingLevel.nullable(),
}).refine(value => Object.keys(value).some(k => k !== "resourceId" && k !== "modelName"));
const poolUpdate = engineeringSettingsUpdate.partial({ expectedRevision: true });
const delegatedUpdate = poolUpdate.pick({ expectedRevision: true, mode: true, members: true })
  .extend({ memberPatch: memberPatch.optional() })
  .refine(value => value.members ? !value.memberPatch : !!value.memberPatch || value.mode !== undefined);
type SettingsChange = z.infer<typeof poolUpdate> & { memberPatch?: z.infer<typeof memberPatch> | undefined };
type Member = z.infer<typeof memberSchema>;
type Mode = z.infer<typeof modeSchema>;
type Source = Pick<Member, "resourceId" | "modelName">;
type State = "ready" | "invalid" | "disabled" | "maintenance" | "cooldown";
type Candidate = Member & {
  key: string; config: ModelServiceConfig | null; resourceName: string | null; state: State; retryAfterSeconds: number | null;
};
function keyOf({ resourceId, modelName }: Source, models: Map<string, ResourceRecord>) {
  const google = models.get(resourceId)?.config.protocol === "google-gemini";
  return JSON.stringify([resourceId, google ? normalizeGeminiModelId(modelName) : modelName]);
}

/** 只返回成员标识与授权范围，不返回程序路径、服务配置或凭据。 */
function settingImpact(prior: { revision: number; members: Member[]; executors: ExecutorConfig[] },
  input: SettingsChange, models: Map<string, ResourceRecord>) {
  const affected = new Map<string, Source>();
  const source = ({ resourceId, modelName }: Source) => ({ resourceId, modelName });
  const add = (item: Source) => affected.set(keyOf(item, models), source(item));
  if (input.memberPatch) add(input.memberPatch);
  if (input.members) {
    for (const [i, member] of prior.members.entries()) if (!isDeepStrictEqual(member, input.members[i])) add(member);
    for (const [i, member] of input.members.entries()) if (!isDeepStrictEqual(member, prior.members[i])) add(member);
  }
  for (const patch of input.executors ?? []) {
    if (patch.allowedMembers === undefined) continue;
    const executor = prior.executors.find(item => item.id === patch.id);
    if (!executor) continue;
    const before = executor.allowedMembers ?? prior.members;
    const after = patch.allowedMembers ?? input.members ?? prior.members;
    const previousKeys = new Set(before.map(item => keyOf(item, models)));
    const newKeys = new Set(after.map(item => keyOf(item, models)));
    for (const member of before) if (!newKeys.has(keyOf(member, models))) add(member);
    for (const member of after) if (!previousKeys.has(keyOf(member, models))) add(member);
  }
  const affectedExecutors = prior.executors.flatMap(({ id, allowedMembers }) => {
    const requested = input.executors?.some(item => item.id === id);
    const related = allowedMembers === null ? affected.size > 0 : allowedMembers.some(item => affected.has(keyOf(item, models)));
    return requested || related ? [{ id, allowedMembers: allowedMembers?.map(source) ?? null }] : [];
  });
  return { currentRevision: prior.revision, affectedMembers: [...affected.values()], affectedExecutors };
}
const eligible = ({ state }: Candidate) => state === "ready" || state === "maintenance" || state === "cooldown";

function validModelName(name: string, config: ModelServiceConfig) {
  if (!modelNameSchema.safeParse(name).success) return false;
  if (config.protocol !== "google-gemini") return true;
  // SDK 路由固定只接受最后一段型号。兼容 Nowadays 目录已有的两个模型名前缀。
  const id = normalizeGeminiModelId(name);
  return /^[\w.@~-]+$/.test(id) && !id.includes("..") && id !== ".";
}

// 首版 CLI 不承诺 SDK 的上下文和生成上限，含硬限制的成员禁止派发。
function supportsOptions(executor: EngineeringExecutor, member: Member) {
  return executor.driver === "sdk" || (member.maxTokens === undefined && member.contextWindow === undefined);
}

/** 持久化配置由宿主共享；调度游标和源故障冷却只属于本次运行。 */
export class EngineeringPool {
  private readonly discovered = new Map<string, { revision: number; paths: Map<string, string> }>();
  private lastAssigned = new Map<string, string>();
  private cooldowns = new Map<string, number>();

  constructor(private app: AppStore, private resources: ResourceService, private access: RoleAccess,
    private now: () => number = Date.now, private loadCatalog = engineeringCatalog) {}

  catalog(): EngineeringExecutor[] {
    const stored = this.app.db.prepare("SELECT id, executable_path FROM engineering_executors WHERE executable_path IS NOT NULL")
      .all() as { id: string; executable_path: string }[];
    return this.loadCatalog(Object.fromEntries(stored.map(row => [row.id, row.executable_path])));
  }

  programs(id: string) {
    const { revision, executors } = this.read();
    const executor = executors.find(item => item.id === id);
    if (!executor || executor.driver !== "cli") throw new AppError(404, "ENGINEERING_EXECUTOR_INVALID", "找不到该工程执行器");
    // 仅向界面返回来源、版本和临时标识，不暴露本机目录。重复查找使旧选择失效。
    const paths = new Map<string, string>();
    const items = programChoices(id).map(({ source, version, exe }) => {
      const candidateId = randomUUID();
      paths.set(candidateId, exe);
      return { candidateId, source, version, current: executor.executablePath === exe };
    });
    this.discovered.set(id, { revision, paths });
    return { revision, items };
  }

  private read() {
    const row = this.app.db.prepare("SELECT * FROM engineering_settings WHERE id=1")
      .get() as { mode: Mode; members_json: string; allow_shell: number; default_executor_id: string; revision: number };
    const stored = this.app.db.prepare("SELECT * FROM engineering_executors").all() as
      { id: string; enabled: number; executable_path: string | null; allowed_members_json: string | null }[];
    const executors = this.catalog().map(info => {
      const config = stored.find(item => item.id === info.id);
      return { ...info, customPath: config?.executable_path ?? null, enabled: config?.enabled === 1, allowedMembers: config?.allowed_members_json === null
        ? null : JSON.parse(config?.allowed_members_json ?? "[]") as Source[] };
    });
    return { mode: row.mode, members: JSON.parse(row.members_json) as Member[], allowShell: row.allow_shell === 1,
      defaultExecutorId: row.default_executor_id, revision: row.revision, executors };
  }

  private piResource() { return this.app.listResources("mcp").find(isManagedPiResource); }

  private seatBinding(roleId: string, piId: string) {
    return this.access.withStore(roleId, ({ business }) => business.listRoleBindings(roleId)
      .some(binding => binding.capability === "mcp" && binding.resourceId === piId && binding.enabled));
  }

  private candidate(member: Member, models: Map<string, ResourceRecord>, continued = false): Candidate {
    const service = models.get(member.resourceId);
    const parsed = modelConfigSchema.safeParse(service?.config);
    const config = parsed.success ? parsed.data : null;
    const key = keyOf(member, models);
    const until = this.cooldowns.get(key);
    const remaining = until === undefined ? 0 : Math.ceil((until - this.now()) / 1000);
    if (until !== undefined && remaining <= 0) this.cooldowns.delete(key);
    let state: State;
    if (!config || !service || !validModelName(member.modelName, config)) state = "invalid";
    else if (!continued && (!member.enabled || !service.enabled)) state = "disabled";
    else if (this.resources.isUnderMaintenance(member.resourceId)) state = "maintenance";
    else if (remaining > 0) state = "cooldown";
    else state = "ready";
    return { ...member, key, config, resourceName: service?.name ?? null, state, retryAfterSeconds: state === "cooldown" ? remaining : null };
  }

  private models() {
    return new Map(this.app.listResources("model").map(resource => [resource.resourceId, resource]));
  }

  private routed(row: Candidate, executor: EngineeringExecutor) {
    if (!row.config) return null;
    const config = engineeringRoute(row.config, executor.modelProtocols);
    return executor.modelProtocols.includes(config.protocol) ? { ...row, config } : null;
  }

  private authorized(executor: ExecutorConfig & EngineeringExecutor, row: Candidate, models: Map<string, ResourceRecord>) {
    return executor.allowedMembers === null || executor.allowedMembers.some(member => keyOf(member, models) === row.key);
  }

  settings() {
    const { mode, members, allowShell, executors, defaultExecutorId, revision } = this.read();
    const models = this.models();
    const rows = members.map(member => this.candidate(member, models));
    // 授权可能记录了同一 Google 型号的旧别名，界面按当前池中的标识勾选和移除。
    const sources = new Map(rows.map(({ key, resourceId, modelName }) => [key, { resourceId, modelName }]));
    const pi = this.piResource(), seat = this.app.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY);
    const enabled = Boolean(pi?.enabled);
    const bound = pi && seat?.initStatus === "ready" && this.seatBinding(seat.roleId, pi.resourceId);
    const summaries = executors.map(({ executablePath: _private, customPath, ...executor }) => {
      const routed = rows.filter(row => supportsOptions(executor, row) && this.routed(row, executor));
      const compatibleMembers = routed.map(({ resourceId, modelName }) => ({ resourceId, modelName }));
      const compatible = routed.filter(row => this.authorized(executor, row, models));
      const usable = compatible.filter(eligible);
      const readiness = !enabled || !executor.enabled ? "disabled" : !bound ? "unbound" :
        !executor.installed ? "unavailable" : !usable.length ? "empty" :
        usable.some(row => row.state === "ready") ? "ready" : "exhausted";
      const waits = usable.flatMap(row => row.retryAfterSeconds === null ? [] : [row.retryAfterSeconds]);
      const { id, displayName, driver, nativeResume, modelProtocols, installed, version, reason, enabled: active, allowedMembers } = executor;
      return { id, displayName, driver, nativeResume, modelProtocols, installed, version, ...(reason && { reason }),
        enabled: active, allowedMembers: allowedMembers?.map(item => sources.get(keyOf(item, models)) ?? item) ?? null,
        hasCustomPath: !!customPath, compatibleMembers, compatibleCount: compatible.length, readiness,
        retryAfterSeconds: readiness === "exhausted" && waits.length ? Math.min(...waits) : null };
    });
    const readiness = summaries.find(item => item.id === defaultExecutorId)?.readiness ?? "unavailable";
    return { enabled, mode, allowShell, members: rows.map(({ config, key, ...view }) => view), readiness,
      defaultExecutorId, revision, executors: summaries };
  }

  update(input: z.infer<typeof poolUpdate>) {
    return this.save(input, false);
  }

  updateDelegated(config: unknown) {
    return this.save(delegatedUpdate.parse(config), true);
  }

  private save(input: SettingsChange, delegated: boolean) {
    const save = () => {
      const prior = this.read();
      const models = this.models();
      const edit = input.memberPatch;
      const matches = (member: Source) => edit && keyOf(member, models) === keyOf(edit, models);
      const keys = new Set((input.members ?? prior.members).map(item => keyOf(item, models)));
      const impact = () => settingImpact(prior, input, models);
      if (delegated && (edit || input.members) && input.expectedRevision === undefined)
        throw new AppError(400, "ENGINEERING_REVISION_REQUIRED", "修改成员前请先读取工程设置并提供 expectedRevision");
      if (input.expectedRevision !== undefined && input.expectedRevision !== prior.revision)
        throw new AppError(409, "ENGINEERING_REVISION_CONFLICT", "工程设置已更新，请核对最新设置后重新提交", impact());
      if (edit && !prior.members.some(matches))
        throw new AppError(404, "ENGINEERING_MEMBER_NOT_FOUND", "要修改的工程成员不存在");
      const members = input.members ?? (edit ? prior.members.map(member => {
        if (!matches(member)) return member;
        const next = { ...member };
        if (edit.enabled !== undefined) next.enabled = edit.enabled;
        for (const field of ["maxTokens", "contextWindow", "thinkingLevel"] as const) {
          if (edit[field] === null) delete next[field];
          else if (edit[field] !== undefined) Object.assign(next, { [field]: edit[field] });
        }
        return next;
      }) : prior.members);
      if (input.members) {
        const previous = new Set(prior.members.map(member => keyOf(member, models)));
        const seen = new Set<string>();
        for (const member of members) {
          const key = keyOf(member, models);
          if (seen.has(key)) throw new AppError(400, "ENGINEERING_MEMBER_DUPLICATE", "消耗池中的模型重复");
          seen.add(key);
          if (!previous.has(key) && this.candidate(member, models).state === "invalid")
            throw new AppError(400, "ENGINEERING_MEMBER_INVALID", "请选择有效的模型服务和型号");
        }
      }
      const patches = new Map(input.executors?.map(item => [item.id, item]));
      if (patches.size !== (input.executors?.length ?? 0))
        throw new AppError(400, "ENGINEERING_EXECUTOR_DUPLICATE", "执行器重复");
      const known = (id: string) => prior.executors.some(item => item.id === id);
      if ((input.defaultExecutorId && !known(input.defaultExecutorId)) || [...patches.keys()].some(id => !known(id)))
        throw new AppError(400, "ENGINEERING_EXECUTOR_INVALID", "执行器不存在");
      for (const executor of prior.executors) {
        const patch = patches.get(executor.id);
        if ((delegated || input.expectedRevision !== undefined) && patch?.allowedMembers === undefined &&
            executor.allowedMembers?.some(item => !keys.has(keyOf(item, models))))
          throw new AppError(409, "ENGINEERING_AUTHORIZATION_REQUIRED", "移除成员会改变执行器授权，请由用户在工程设置中同步调整", impact());
        if (!patch && (delegated || input.expectedRevision !== undefined)) continue;
        let program = patch?.executablePath === undefined ? executor.customPath : patch.executablePath;
        if (patch?.candidateId !== undefined) {
          const scan = this.discovered.get(executor.id);
          const selected = scan?.paths.get(patch.candidateId);
          if (patch.executablePath !== undefined || !selected || scan?.revision !== prior.revision ||
              !programChoices(executor.id).some(item => item.exe === selected)) {
            throw new AppError(409, "ENGINEERING_PROGRAM_CHANGED", "程序选择已失效，请重新查找");
          }
          program = selected;
        }
        if (patch?.executablePath && (executor.driver !== "cli" || !installedExecutable(patch.executablePath)))
          throw new AppError(400, "ENGINEERING_EXECUTABLE_INVALID", "请选择本机可执行文件的绝对路径");
        const allowed = patch?.allowedMembers !== undefined ? patch.allowedMembers :
          executor.allowedMembers?.filter(item => keys.has(keyOf(item, models))) ?? null;
        if (allowed) {
          const refs = new Set(allowed.map(item => keyOf(item, models)));
          if (refs.size !== allowed.length || [...refs].some(key => !keys.has(key)))
            throw new AppError(400, "ENGINEERING_MEMBER_REFERENCE_INVALID", "执行器授权成员重复或不在池中");
        }
        this.app.db.prepare(`INSERT INTO engineering_executors (id,enabled,allowed_members_json,executable_path) VALUES (?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, allowed_members_json=excluded.allowed_members_json, executable_path=excluded.executable_path`)
          .run(executor.id, Number(patch?.enabled ?? executor.enabled), allowed === null ? null : JSON.stringify(allowed), program);
      }
      this.app.db.prepare(`UPDATE engineering_settings SET mode=?, members_json=?, allow_shell=?,
        default_executor_id=?, revision=revision+1 WHERE id=1`)
        .run(input.mode ?? prior.mode, JSON.stringify(members), Number(input.allowShell ?? prior.allowShell),
          input.defaultExecutorId ?? prior.defaultExecutorId);
      if (input.enabled === undefined) return;
      const pi = this.piResource();
      if (pi) return this.app.updateResource({ resourceId: pi.resourceId, enabled: input.enabled });
      if (input.enabled) return this.resources.create({ kind: "mcp", name: "内置 Pi 工程助手", enabled: true,
        config: { command: managedPiCommand, args: [], env: {} } });
    };
    if (input.enabled === true) {
      const seat = this.app.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY);
      if (seat?.initStatus !== "ready") throw new AppError(409, "PI_ADMIN_SEAT_UNAVAILABLE", "主角色席位尚未就绪");
      this.access.withStore(seat.roleId, ({ business }) => {
        // 全局变更先提交；席位提交失败时明确返回可重试，当前未绑定状态对读取方可见。
        const result = runWithDecisionCommit(this.app.db, [business.db], () => {
          const pi = save()!;
          business.ensureMcpBinding(seat.roleId, pi.resourceId, true);
        });
        if (!result.followersCommitted) throw new AppError(503, "PI_BINDING_SAVE_FAILED", "请重试开启工程助手以保存主角色绑定");
      });
    } else {
      this.app.db.transaction(save).immediate();
    }
    return this.settings();
  }

  private candidates(roleId: string, taskId?: string | null, executorId?: string, purpose: Purpose = "build", snapshot = this.read()) {
    const { mode, members, allowShell, executors, defaultExecutorId } = snapshot;
    const executor = executors.find(item => item.id === (executorId ?? defaultExecutorId));
    const seat = this.app.getRoleIndexByBuiltinKey(XIA_CHENG_BUILTIN_KEY);
    const rows = new Map<string, Candidate & { allowShell: boolean }>();
    const result = (reason: string) => ({ mode, executor, rows: [...rows.values()], reason });
    if (!executor) return result("unknown_executor");
    if (!executor.installed) return result(executor.reason ?? "unavailable");
    if (seat?.roleId !== roleId || seat.initStatus !== "ready") return result("unbound");
    const pi = this.piResource();
    const models = this.models();
    const shell = allowShell && executor.driver === "sdk" && purpose !== "review";
    const enabled = executor.enabled && pi?.enabled && this.seatBinding(roleId, pi.resourceId);
    let reason = !enabled ? "disabled" : members.length ? "incompatible" : "empty";
    if (enabled) {
      for (const member of members) {
        const row = this.routed(this.candidate(member, models), executor);
        if (!row || !this.authorized(executor, row, models)) continue;
        if (!supportsOptions(executor, row)) { reason = "unsupported_options"; continue; }
        rows.set(row.key, { ...row, allowShell: shell });
      }
    }
    if (taskId) {
      const history = this.access.withStore(roleId, ({ business }) => new EngineeringJobs(business.db).chainModels(taskId, executor.id));
      for (const source of history) {
        const current = this.candidate({ ...source, enabled: true }, models, true);
        const row = this.routed(current, executor);
        if (!row || (source.protocol && source.protocol !== row.config.protocol) || !supportsOptions(executor, row)) {
          rows.delete(current.key);
          reason = "source_changed";
          continue;
        }
        rows.set(row.key, { ...row, allowShell: shell && source.allowShell === true });
      }
    }
    return result(reason);
  }

  discover(roleId: string, taskId?: string | null, executorId?: string, purpose?: Purpose) {
    return this.candidates(roleId, taskId, executorId, purpose).rows.some(eligible);
  }

  // 一次工具发现使用同一份本机安装与授权快照，派发时重新核对。
  available(roleId: string, taskId?: string | null) {
    const snapshot = this.read();
    const ids = snapshot.executors.filter(executor =>
      this.candidates(roleId, taskId, executor.id, "build", snapshot).rows.some(eligible)).map(item => item.id);
    return { ids, defaultExecutorId: snapshot.defaultExecutorId };
  }

  allocate(roleId: string, taskId: string, executorId?: string, purpose?: Purpose) {
    const { mode, rows, executor, reason: unavailable } = this.candidates(roleId, taskId, executorId, purpose);
    if (!executor) throw new AppError(409, "ENGINEERING_EXECUTOR_INVALID", "执行器不存在");
    const start = mode === "round_robin" ? rows.findIndex(row => row.key === this.lastAssigned.get(executor.id)) + 1 : 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[(start + i) % rows.length]!;
      if (row.state !== "ready" || !row.config) continue;
      this.lastAssigned.set(executor.id, row.key);
      return { resourceId: row.resourceId, modelName: row.modelName, config: row.config, allowShell: row.allowShell,
        executorId: executor.id, executorVersion: executor.version, driver: executor.driver,
        ...(executor.executablePath && { executablePath: executor.executablePath }),
        ...(row.maxTokens === undefined ? {} : { maxTokens: row.maxTokens }),
        ...(row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow }),
        ...(executor.driver === "sdk" && row.thinkingLevel !== undefined && { thinkingLevel: row.thinkingLevel }) };
    }
    const available = rows.filter(eligible);
    const waits = available.flatMap(row => row.retryAfterSeconds === null ? [] : [row.retryAfterSeconds]);
    const retryAfterSeconds = waits.length ? Math.min(...waits) : null;
    const reasons = available.length ? [...new Set(available.map(row => row.state))] : [unavailable];
    const reason = reasons.length ? reasons.join(", ") : "empty";
    throw new AppError(409, "PI_ENGINEERING_POOL_EXHAUSTED", "工程模型池暂无可用成员（" + reason + "）" +
      (retryAfterSeconds === null ? "" : "，可在 " + retryAfterSeconds + " 秒后重试"), { reasons, retryAfterSeconds });
  }

  reportFailure(resourceId: string, modelName: string, retryAfter?: string | null) {
    const now = this.now();
    const header = retryAfter?.trim() ?? "";
    let until = now + 180_000;
    // HTTP Retry-After 支持非负整数秒或 HTTP 日期；非法值使用默认冷却。
    const requested = /^\d+$/.test(header) ? now + Number(header) * 1000 :
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*[, ]/i.test(header) ? Date.parse(header) : NaN;
    if (Number.isSafeInteger(requested)) until = Math.max(until, requested);
    const key = keyOf({ resourceId, modelName }, this.models());
    this.cooldowns.set(key, Math.max(this.cooldowns.get(key) ?? 0, until));
  }
}
