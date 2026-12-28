import { resolveDialogueBudget } from "../conversation/context-budget.js";
import type { ReasoningModel } from "../../domain/reasoning.js";
import { canonicalModel } from "../../domain/model-providers.js";
import { saveSceneAssistantSchema, type SaveSceneAssistant, type SceneAssistantView } from "../../domain/scene-assistant.js";
import { isSensitiveMcpParamName } from "../../mcp/tool-catalog.js";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SkillLibrary } from "../../skills/skill-library.js";
import { officialDirectory, officialId } from "../../skills/official-skill.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import {
  AppError,
  BindingConflictError,
  BindingRevisionConflictError,
  InvalidBindingError,
  InvalidResourceConfigError,
  ModelCredentialUnavailableError,
  PiAdminSeatRequiredError,
  ResourceCredentialConflictError,
  ResourceCredentialStaleError,
  ResourceInUseError,
  ResourceKindMismatchError,
  ResourceMaintenanceError,
  type ResourceReferenceDetail,
} from "../../domain/errors.js";
import {
  modelConfigSchema,
  isManagedPiResource,
  managedPiCommand, managedBrowserCommand, isManagedBrowserResource, browserPathKey,
  parseResourceConfig,
  type ResourceKind,
} from "../../domain/resource.js";
import type {
  AppStore,
  ResourceRecord,
} from "../../storage/core/app-store.js";
import type {
  BindingCapability,
  RoleBindingInput,
  RoleBindingRecord,
} from "../../storage/role/role-store.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { EngineeringJobs } from "../../storage/conversation/engineering-jobs.js";
import { runWithDecisionCommit } from "../../storage/core/transaction-group.js";
import type { CredentialSummary, CredentialResolver } from "./credential-resolver.js";
import type { ModelBindingResolver } from "./model-binding-resolver.js";
import type { ModelServiceConfig } from "../../domain/model.js";
import {
  fingerprintOf,
  vertexRouteFingerprint,
  modelServiceIdentity,
  probeSalt,
  summarizeModelTest,
  type ModelTestSummary,
} from "./model-service.js";
import type { RoleAccess } from "../role/role-access.js";
import { autoVertexConnection } from "../../domain/model-providers.js";

export interface CreateResourceInput {
  kind: ResourceKind;
  name: string;
  enabled?: boolean | undefined;
  config: unknown;
  /** 只写的模型服务密钥；创建时与资源同一事务落库。 */
  secret?: string | undefined;
  draftTestCallId?: string | undefined;
  draftRouteTestIds?: string[] | undefined;
}

export interface UpdateResourceInput {
  name?: string | undefined;
  enabled?: boolean | undefined;
  config?: unknown;
  /** undefined 保留、null 清除、字符串替换。 */
  secret?: string | null | undefined;
  draftTestCallId?: string | undefined;
  draftRouteTestIds?: string[] | undefined;
}

export interface BindingInput {
  capability: BindingCapability;
  resourceId: string;
  modelName?: string | undefined;
  enabled?: boolean | undefined;
}

/** 资源读视图：只暴露凭据状态和最近测试，不含任何密钥明文。 */
export interface ResourceView extends ResourceRecord {
  adminSeatOnly?: true;
  officialSkill?: true;
  credential: CredentialSummary;
  lastTest: ModelTestSummary | null;
  /** MCP 环境变量值已脱敏；配置里的其他字段保持原样。 */
  redacted: boolean;
}

/** 资源引用报告：删除／修改／全局关闭前的可定位拦截依据。 */
export interface ResourceReferenceReport {
  resourceId: string;
  kind: ResourceKind;
  references: ResourceReferenceDetail[];
  canUpdate: boolean;
  canDisable: boolean;
  canDelete: boolean;
}

/** 绑定整表读取：附一个内容摘要作为乐观并发版本。 */
export interface RoleBindingsView {
  chatReasoning?: ReasoningModel;
  items: RoleBindingRecord[];
  revision: string;
}

const REDACTED_VALUE = "***";

export interface ResourceImpactRole {
  roleId: string;
  displayName: string;
  usages: Array<"chat" | "memory" | "task" | "scene_extraction">;
  taskIds: string[];
  state: string;
  running: boolean;
}

export interface ResourceImpactView {
  resourceId: string;
  kind: ResourceKind;
  roles: ResourceImpactRole[];
  directorRooms?: Array<{ roomId: string; name: string }>;
  /** 删除前会阻塞的角色／任务数量（与引用报告同一规则）。 */
  blockingTasks: number;
  /** 该资源是当前全局启用的记忆 Embedding 选择。 */
  globalEmbedding?: true;
}

export interface ResourceServiceOptions {
  appRoot?: string;
  credentialResolver: CredentialResolver;
  /** 与运行时共用同一份模型解析规则（283 R04）。 */
  bindings: ModelBindingResolver;
  now?: () => Date;
  /** 读取角色活动状态；用于影响范围与维护前暂停。 */
  activityOf?: (roleId: string) => { state: string; running: boolean };
  isRoleDeleting?: (roleId: string) => boolean;
  /** 暂停实际依赖目标的角色并等待后端确认停止（278 §2）。 */
  pauseRoles?: (roleIds: readonly string[], owner?: symbol) => Promise<{ pausedRoleIds: string[] }>;
  /** 维护结束或绑定变化后唤醒原待处理工作（R02）。 */
  wakePendingWork?: (roleId?: string) => void;
  /** 目标服务上仍在途的后台调用角色；维护等待要覆盖已停止角色（283 §6 R01）。 */
  externalInflightRoleIds?: (resourceId: string) => string[];
  /** 当前全局启用的记忆 Embedding 资源；未启用时返回 null。 */
  selectedEmbeddingResourceId?: () => string | null;
  /** 资源删除的决策事务内清理指向它的 Embedding 配置。 */
  clearEmbeddingSelection?: (resourceId: string) => void;
}

const capabilityKind: Record<BindingCapability, ResourceKind> = {
  chat_model: "model",
  memory_model: "model",
  mcp: "mcp",
  skill: "skill",
};

export class ResourceService {
  private readonly appRoot: string;
  private readonly credentials: CredentialResolver;
  private readonly bindings: ModelBindingResolver;
  private readonly now: () => Date;
  private readonly activityOf: (roleId: string) => { state: string; running: boolean };
  private readonly isRoleDeleting: (roleId: string) => boolean;
  readonly pauseRoles: ((roleIds: readonly string[], owner?: symbol) => Promise<{ pausedRoleIds: string[] }>) | null;
  /** 正在维护的资源：相关绑定变更、恢复活动与调用领取需要等待。 */
  private readonly maintenanceResources = new Set<string>();
  /** 等待维护结束的后台调用（标注、过场图规划）；结束后统一唤醒（278 §2.1）。 */
  private readonly maintenanceWaiters = new Set<{
    resourceId: string;
    resolve: () => void;
  }>();
  private readonly wakePendingWork: (roleId?: string) => void;
  private readonly externalInflightRoleIds: (resourceId: string) => string[];
  private readonly selectedEmbeddingResourceId: () => string | null;
  private readonly clearEmbeddingSelection: (resourceId: string) => void;
  /** 已领取的模型调用（标注、规划），按实际服务登记（283 §13 R01）。 */
  private readonly inflightClaims = new Map<
    number,
    { roleId: string | null; resourceId: string }
  >();
  private inflightClaimSeq = 0;

  constructor(
    private readonly appStore: AppStore,
    private readonly access: RoleAccess,
    options: ResourceServiceOptions,
  ) {
    this.credentials = options.credentialResolver;
    this.appRoot = options.appRoot ?? process.cwd();
    this.bindings = options.bindings;
    this.now = options.now ?? (() => new Date());
    this.activityOf = options.activityOf ?? (() => ({ state: "stopped", running: false }));
    this.isRoleDeleting = options.isRoleDeleting ?? (() => false);
    this.pauseRoles = options.pauseRoles ?? null;
    this.wakePendingWork = options.wakePendingWork ?? (() => undefined);
    this.externalInflightRoleIds = options.externalInflightRoleIds ?? (() => []);
    this.selectedEmbeddingResourceId =
      options.selectedEmbeddingResourceId ?? (() => null);
    this.clearEmbeddingSelection = options.clearEmbeddingSelection ?? (() => undefined);
  }

  ensureManagedBrowser(): void {
    this.ensureBuiltinMcp(managedBrowserCommand, "角色独立浏览器");
  }

  private ensureBuiltinMcp(command: string, name: string) {
    const db = this.appStore.db;
    return db.transaction(() => {
      const seed = db.prepare("SELECT pending_resource_id FROM builtin_resource_seeds WHERE command = ?")
        .get(command) as { pending_resource_id: string | null } | undefined;
      const [existing, ...duplicates] = this.appStore.listResources("mcp").filter(r => r.config.command === command);
      if (existing) for (const duplicate of duplicates) {
        for (const role of this.appStore.listRoleIndexes().filter(r => r.initStatus === "ready")) {
          this.access.withStore(role.roleId, ({ business }) => business.db.transaction(() => {
            const ids = [existing.resourceId, duplicate.resourceId];
            business.db.prepare(`INSERT INTO role_bindings (role_id, capability, resource_id, model_name, enabled, created_at, updated_at)
              SELECT role_id, capability, ?, model_name, enabled, created_at, updated_at FROM role_bindings WHERE resource_id=?
              ON CONFLICT(role_id,capability,resource_id) DO UPDATE SET enabled=min(enabled, excluded.enabled)`).run(...ids);
            business.db.prepare(`INSERT INTO task_resource_continuations (task_id,resource_id,granted_at,ended_at)
              SELECT task_id,?,granted_at,ended_at FROM task_resource_continuations WHERE resource_id=?
              ON CONFLICT(task_id,resource_id) DO UPDATE SET ended_at=max(ended_at, excluded.ended_at)`).run(...ids);
            business.db.prepare("DELETE FROM role_bindings WHERE resource_id=?").run(duplicate.resourceId);
            business.db.prepare("DELETE FROM task_resource_continuations WHERE resource_id=?").run(duplicate.resourceId);
          })());
        }
        if (!duplicate.enabled) this.appStore.updateResource({ resourceId: existing.resourceId, enabled: false });
        if (seed?.pending_resource_id === duplicate.resourceId) {
          seed.pending_resource_id = existing.resourceId;
          db.prepare("UPDATE builtin_resource_seeds SET pending_resource_id=? WHERE command=?").run(existing.resourceId, command);
        }
        this.appStore.deleteResource(duplicate.resourceId);
      }
      // 已有资源可能刚被解绑。只有首次引入 Pi 时才为席位写默认绑定。
      const resource = existing ?? this.appStore.createResource({
        resourceId: randomUUID(), kind: "mcp", name, enabled: seed === undefined,
        config: { command, args: [], env: {} },
      });
      if (existing && command === managedBrowserCommand &&
          (JSON.stringify(existing.config.args) !== "[]" || JSON.stringify(existing.config.env) !== "{}")) {
        this.appStore.updateResource({ resourceId: existing.resourceId, config: { command, args: [], env: {} } });
      }
      if (seed) return seed.pending_resource_id;
      const pendingId = existing || command !== managedPiCommand ? null : resource.resourceId;
      db.prepare("INSERT INTO builtin_resource_seeds (command, pending_resource_id) VALUES (?, ?)")
        .run(command, pendingId);
      return pendingId;
    }).immediate();
  }

  ensureManagedPi(adminRoleId: string): void {
    if (!isAdminSeat(this.access.requireReady(adminRoleId).builtinKey)) throw new PiAdminSeatRequiredError();
    const db = this.appStore.db;
    const pending = this.ensureBuiltinMcp(managedPiCommand, "内置 Pi 工程助手");
    if (pending === null) return;
    // 两库间中断可重试；角色库只插入缺失行，成功后永久消费默认绑定。
    const target = this.appStore.listResources("mcp").find(resource => resource.resourceId === pending);
    if (target?.enabled && isManagedPiResource(target)) {
      this.access.withStore(adminRoleId, storage => storage.business.ensureMcpBinding(adminRoleId, pending));
    }
    db.prepare("UPDATE builtin_resource_seeds SET pending_resource_id = NULL WHERE command = ?").run(managedPiCommand);
  }

  discoverSkills(sourcePath: string) {
    let skills;
    try {
      skills = new SkillLibrary(path.resolve(this.appRoot, sourcePath)).discover();
    } catch {
      throw new AppError(400, "SKILL_DIRECTORY_UNREADABLE", "无法读取所选目录，请检查路径和读取权限");
    }
    if (!skills.length) throw new AppError(400, "SKILL_DIRECTORY_EMPTY", "此目录及其一级子目录中没有找到 SKILL.md");
    return skills;
  }

  importSkills(sourcePath: string, directories: string[]) {
    const available = this.discoverSkills(sourcePath);
    return this.appStore.db.transaction(() => [...new Set(directories)].map(directory => {
      const skill = available.find(item => item.directory === directory);
      if (!skill) throw new AppError(409, "SKILL_DIRECTORY_CHANGED", "技能目录已变更，请重新识别");
      return this.create({ kind: "skill", name: skill.name, config: {
        sourcePath: skill.sourcePath, description: skill.description.slice(0, 2000),
      } });
    }))();
  }

  create(input: CreateResourceInput): ResourceView {
    const config = parseResourceConfig(input.kind, input.config);
    if (isManagedBrowserResource({ kind: input.kind, config })) {
      const existing = this.appStore.listResources("mcp").find(isManagedBrowserResource);
      if (existing) return this.view(existing.resourceId);
    }
    if (isManagedPiResource({ kind: input.kind, config })) {
      const existing = this.appStore.listResources("mcp").find(isManagedPiResource);
      if (existing) return this.view(existing.resourceId);
    }
    if (input.secret !== undefined) {
      this.assertSecretAllowed(input.kind, config);
    }
    const resourceId = randomUUID();
    const now = this.now().toISOString();
    this.appStore.db.transaction(() => {
      this.appStore.createResource({
        resourceId,
        kind: input.kind,
        name: input.name,
        enabled: input.enabled ?? true,
        config,
      });
      if (input.secret !== undefined) {
        this.credentials.setSecret(resourceId, input.secret, now);
      }
      if (input.kind === "model" && (input.draftTestCallId || input.draftRouteTestIds?.length)) {
        this.attachDraftTestCall({
          resourceId,
          testCallId: input.draftTestCallId, routeIds: input.draftRouteTestIds,
          config,
          expectedSalts: [
            probeSalt({
              ...(config as ModelServiceConfig),
              ...(input.secret === undefined ? {} : { secret: input.secret }),
            }),
          ],
        });
      }
    })();
    return this.view(resourceId);
  }

  get(resourceId: string): ResourceRecord {
    return this.appStore.getResource(resourceId);
  }

  getView(resourceId: string): ResourceView {
    return this.view(resourceId);
  }

  list(kind?: ResourceKind): ResourceView[] {
    return this.appStore
      .listResources(kind)
      .map((record) => this.toView(record));
  }

  /**
   * 仅在用户主动点击「显示」时读取当前模型服务的凭据原文或引用内容；
   * 常规资源列表与详情接口仍保持只写不回显。
   */
  revealSecret(resourceId: string): {
    status: "stored" | "reference" | "missing";
    secret?: string;
    reference?: string;
  } {
    const record = this.appStore.getResource(resourceId);
    if (record.kind !== "model") {
      throw new ResourceKindMismatchError(resourceId, "model", record.kind);
    }
    const parsed = modelConfigSchema.safeParse(record.config);
    const reference = parsed.success ? parsed.data.credentialRef : undefined;
    const state = this.credentials.inspect(resourceId, reference);
    if (state.kind === "stored") {
      return { status: "stored", secret: state.value };
    }
    if (state.kind === "unavailable") {
      throw new ModelCredentialUnavailableError(
        `stored:${resourceId}`,
        "已保存的密钥在当前环境无法解密，请重新输入新密钥覆盖",
      );
    }
    if (state.kind === "reference") {
      return {
        status: "reference",
        reference: state.reference,
        ...(state.value !== undefined ? { secret: state.value } : {}),
      };
    }
    return { status: "missing" };
  }

  /**
   * 修改前的本地校验（283 R05）：所有可预判的错误都在暂停角色之前报出，
   * 避免「角色已经停止、保存却被拒绝」的半成品状态。update() 会用同一份
   * 规则再校验一次，防止校验与写入之间状态变化。
   */
  validateUpdate(resourceId: string, input: UpdateResourceInput): void {
    this.prepareUpdate(resourceId, input);
  }

  update(resourceId: string, input: UpdateResourceInput): ResourceView {
    const { current, config, replacingSecret, nextConfig } =
      this.prepareUpdate(resourceId, input);
    const now = this.now().toISOString();
    const priorSavedSalt =
      current.kind === "model" &&
      (input.draftTestCallId || input.draftRouteTestIds?.length) &&
      replacingSecret === undefined &&
      input.secret !== null
        ? (() => {
            const parsedPrev = modelConfigSchema.safeParse(current.config);
            return parsedPrev.success
              ? this.credentials.fingerprintSalt(
                  resourceId,
                  parsedPrev.data.credentialRef,
                )
              : null;
          })()
        : null;
    this.appStore.db.transaction(() => {
      this.appStore.updateResource({
        resourceId,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(config === undefined ? {} : { config }),
      });
      if (replacingSecret !== undefined) {
        this.credentials.setSecret(resourceId, replacingSecret, now);
      } else if (input.secret === null) {
        this.credentials.clearSecret(resourceId);
      }
      if (
        current.kind === "model" &&
        (nextConfig.provider !== current.config.provider || nextConfig.protocol !== current.config.protocol ||
          nextConfig.baseUrl !== current.config.baseUrl)
      ) {
        // 地址或协议变了，旧测试结果不再对应当前服务。
        this.appStore.deleteModelTestCalls(resourceId);
      }
      if (current.kind === "model" && (input.draftTestCallId || input.draftRouteTestIds?.length)) {
        const parsedNext = modelConfigSchema.safeParse(nextConfig);
        if (parsedNext.success) {
          const expectedSalts: string[] = [];
          if (replacingSecret !== undefined) {
            expectedSalts.push(
              probeSalt({
                ...parsedNext.data,
                secret: replacingSecret,
              }),
            );
          } else {
            expectedSalts.push(probeSalt(parsedNext.data));
            if (priorSavedSalt !== null) {
              expectedSalts.push(priorSavedSalt);
            }
          }
          this.attachDraftTestCall({
            resourceId,
            testCallId: input.draftTestCallId, routeIds: input.draftRouteTestIds,
            config: parsedNext.data,
            expectedSalts,
          });
        }
      }
    })();
    // 模型服务的启用、连接或凭据变化都可能让原先等待的消息重新可调度（R02）。
    if (current.kind === "model") {
      this.wakePendingWork();
    }
    return this.view(resourceId);
  }

  /** update() 与 validateUpdate() 共用的校验与归一化，不写存储。 */
  private prepareUpdate(
    resourceId: string,
    input: UpdateResourceInput,
  ): {
    current: ResourceRecord;
    config: Record<string, unknown> | undefined;
    replacingSecret: string | undefined;
    nextConfig: Record<string, unknown>;
  } {
    const current = this.appStore.getResource(resourceId);
    if (current.kind === "skill" && resourceId === officialId(this.appStore) && input.config !== undefined &&
      (input.config as { sourcePath?: unknown } | null)?.sourcePath !== officialDirectory) {
      throw new AppError(409, "SYSTEM_SKILL_MANAGED", "官方 Skill 内容随应用更新，其他目录请作为独立 Skill 导入");
    }
    const config =
      input.config === undefined
        ? undefined
        : parseResourceConfig(
            current.kind,
            current.kind === "mcp"
              ? mergeRedactedMcpSecrets(current.config, input.config)
              : input.config,
          );
    if (config && isManagedBrowserResource(current) !== isManagedBrowserResource({ kind: current.kind, config })) {
      throw new AppError(409, "BROWSER_MANAGED_ONLY", "内置角色浏览器与普通命令不能相互转换");
    }
    if (config && isManagedPiResource({ kind: current.kind, config }) &&
        this.appStore.listResources("mcp").some(r => r.resourceId !== resourceId && isManagedPiResource(r)))
      throw new AppError(409, "MANAGED_PI_ALREADY_EXISTS", "内置 Pi 工程助手已存在");
    // MCP／Skill：单独切换启用状态立即生效（新任务不再选择，旧任务继续，278 §3）；
    // 同时修改运行配置或名称时按占用检查整笔处理。
    if (current.kind !== "model") {
      const nameChanged = input.name !== undefined && input.name !== current.name;
      const configChanged =
        config !== undefined &&
        JSON.stringify(config) !== JSON.stringify(current.config);
      const onlyToggle =
        input.enabled !== undefined &&
        input.secret === undefined &&
        !nameChanged &&
        !configChanged;
      if (!onlyToggle) {
        this.assertNotInUse(resourceId, "UPDATE");
      }
    }
    if (current.kind === "model" && (config || input.secret !== undefined) && this.directorInFlight(resourceId)) {
      throw new ResourceMaintenanceError(resourceId, "UPDATE");
    }
    const replacingSecret =
      typeof input.secret === "string" ? input.secret : undefined;
    if (replacingSecret !== undefined) {
      this.assertSecretAllowed(current.kind, config ?? current.config);
    }
    const nextConfig = config ?? current.config;
    if (current.kind === "model" && input.secret === null && this.credentials.hasStoredSecret(resourceId)) {
      const refs = this.appStore.listRoleIndexes().filter(role => role.initStatus === "ready").flatMap(role =>
        this.access.withStore(role.roleId, ({ business }) => new EngineeringJobs(business.db).modelReferences(resourceId))
          .map(task => ({ ...task, roleId: role.roleId, reason: "TASK_CHAIN" as const, capability: null, bindingEnabled: null })));
      if (refs.length) throw new ResourceInUseError(resourceId, "UPDATE", refs);
    }
    const keepsStoredSecret =
      input.secret === undefined &&
      this.credentials.hasStoredSecret(resourceId);
    if (
      current.kind === "model" &&
      (replacingSecret !== undefined || keepsStoredSecret) &&
      nextConfig.credentialRef !== undefined
    ) {
      // 直填密钥与引用二选一；先清除密钥再改用引用，避免两套凭据并存。
      throw new ResourceCredentialConflictError();
    }
    if (current.kind === "model") {
      const from = modelServiceIdentity(current.config);
      const to = modelServiceIdentity(nextConfig);
      if (from !== to) {
        // 换站点后，旧凭据会被发到未确认的新地址。
        // 直填密钥与 env:/file: 引用都要重新确认，不能只拦其中一种。
        const referenceUnchanged =
          nextConfig.credentialRef !== undefined &&
          nextConfig.credentialRef === current.config.credentialRef;
        const keepsReference =
          replacingSecret === undefined && referenceUnchanged;
        if (keepsStoredSecret || keepsReference) {
          throw new ResourceCredentialStaleError({ from, to });
        }
      }
    }
    return { current, config, replacingSecret, nextConfig };
  }

  listBindings(roleId: string): RoleBindingRecord[] {
    // 已删除但尚未清理完的角色绑定按删除状态过滤（RP-R05）。
    const pending = new Set(this.appStore.listResourceDeletions());
    const bindings = this.access.withStore(roleId, storage => storage.business.listRoleBindings(roleId));
    if (bindings.some(binding => binding.capability === "mcp") && !isAdminSeat(this.access.getIndex(roleId).builtinKey)) {
      for (const resource of this.appStore.listResources("mcp")) {
        if (isManagedPiResource(resource)) pending.add(resource.resourceId);
      }
    }
    return bindings.filter(binding => !pending.has(binding.resourceId));
  }

  /** 派生能力不参与绑定版本，也不向前端提供地址或凭据。 */
  private bindingSnapshot(items: RoleBindingRecord[]): RoleBindingsView {
    const result: RoleBindingsView = { items, revision: revisionOf(items) };
    const chat = items.find(row => row.capability === "chat_model" && row.enabled);
    if (chat?.modelName) {
      try {
        const { config, modelName } = this.bindings.resolveDirector(chat.resourceId, chat.modelName);
        result.chatReasoning = { modelName, protocol: config.protocol, provider: config.provider,
          maxOutputTokens: resolveDialogueBudget(config).wireMaxOutputTokens, declaredLevels: config.declaredLevels };
      } catch {
        // 停用或失效的绑定仍需可以读取、替换。
      }
    }
    return result;
  }

  bindingsView(roleId: string): RoleBindingsView {
    const items = this.listBindings(roleId);
    return this.bindingSnapshot(items);
  }

  /**
   * 进入目标服务的维护窗口（283 R01）。
   *
   * 维护期间：新增启用绑定、恢复仍依赖该服务的角色、以及新执行领取调用
   * 都会被拒绝或暂缓，避免它们抢在写入前加入。同一服务不允许并发维护。
   */
  beginMaintenance(resourceId: string): void {
    if (this.maintenanceResources.has(resourceId)) {
      throw new ResourceMaintenanceError(resourceId, "UPDATE");
    }
    this.maintenanceResources.add(resourceId);
  }

  /** 操作结束（成功、失败或取消）后释放维护窗口并唤醒可运行的工作。 */
  endMaintenance(resourceId: string): void {
    if (!this.maintenanceResources.delete(resourceId)) {
      return;
    }
    for (const waiter of [...this.maintenanceWaiters]) {
      if (waiter.resourceId === resourceId) waiter.resolve();
    }
    this.wakePendingWork();
  }

  isUnderMaintenance(resourceId: string): boolean {
    return this.maintenanceResources.has(resourceId);
  }

  /**
   * 领取一次模型调用：维护检查与在途登记在同一个同步步骤完成，
   * 避免检查之后、登记之前被新的维护窗口插入（283 §13 R01）。
   * 未被接纳时调用方应等待维护结束再重试。
   */
  claimModelCall(
    roleId: string | null,
    resourceId: string,
  ): { admitted: boolean; release: () => void } {
    // 删除没有服务维护结束事件，不能让调用方按维护拒绝立即循环重试。
    if (roleId !== null && this.isRoleDeleting(roleId)) {
      throw new AppError(409, "ROLE_BUSY", "角色正在删除，无法发起模型调用", { roleId });
    }
    if (this.maintenanceResources.has(resourceId)) {
      return { admitted: false, release: () => undefined };
    }
    const token = ++this.inflightClaimSeq;
    this.inflightClaims.set(token, { roleId, resourceId });
    return {
      admitted: true,
      release: () => {
        this.inflightClaims.delete(token);
      },
    };
  }

  /** 目标服务的在途角色：外部（记忆、对话执行）与已领取的后台调用合并。 */
  inflightRoleIds(resourceId: string): string[] {
    const roles = new Set(this.externalInflightRoleIds(resourceId));
    for (const entry of this.inflightClaims.values()) {
      if (entry.roleId !== null && entry.resourceId === resourceId) roles.add(entry.roleId);
    }
    return [...roles].sort();
  }

  /**
   * 等待该角色已领取的后台调用真正结算（283 §15 R03）。
   * 取消只结束外层等待；这里等到领取释放，删除才能在模型收尾后移除角色。
   * 超时返回 false，由删除流程返回可重试的失败并保留角色。
   */
  async waitForRoleInflightIdle(
    roleId: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.hasClaimForRole(roleId)) {
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  private hasClaimForRole(roleId: string): boolean {
    for (const entry of this.inflightClaims.values()) {
      if (entry.roleId === roleId) return true;
    }
    return false;
  }

  /**
   * 后台调用在维护窗口内的领取协调（278 §2.1）：
   * 目标服务维护中时等待结束；调用方醒来后要重新解析绑定，使用已保存配置。
   * 中止信号只会让等待提前返回，真正的请求仍由调用方的信号处理。
   */
  waitForMaintenanceEnd(
    resourceId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.maintenanceResources.has(resourceId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiter = { resourceId, resolve: () => undefined as void };
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.maintenanceWaiters.delete(waiter);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      waiter.resolve = finish;
      this.maintenanceWaiters.add(waiter);
      if (signal !== undefined) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener("abort", finish, { once: true });
      }
    });
  }

  /**
   * 恢复活动前的维护检查：按运行时实际解析的对话与记忆目标判断
   * （283 §13 R04）。失效或停用的独立记忆绑定会回退到对话模型，
   * 不应因为它指向维护中的服务而阻止恢复。
   * 旧任务链的续行按任务在调度入口暂缓，也不阻止恢复。
   */
  assertResumeAllowed(roleId: string): void {
    if (this.maintenanceResources.size === 0) {
      return;
    }
    const targets = this.bindings.usageTargets(roleId);
    for (const resourceId of [
      targets.chatResourceId,
      targets.memoryResourceId,
    ]) {
      if (resourceId !== null && this.maintenanceResources.has(resourceId)) {
        throw new ResourceMaintenanceError(resourceId, "RESUME");
      }
    }
  }

  /** 角色的实验场记单独授权，普通模型绑定与角色导入不参与读写。 */
  sceneAssistant(roleId: string): SceneAssistantView {
    this.access.requireReady(roleId);
    const { targetKey: _key, ...record } = this.appStore.sceneAssistant(roleId);
    if (!record.enabled) return { ...record, status: "off" };
    try {
      if (record.resourceId && !this.maintenanceResources.has(record.resourceId) &&
          this.bindings.roleSceneAssistant(roleId)) return { ...record, status: "enabled" };
    } catch { /* 停用、变更及凭据不可用均需用户重新确认，不能回传服务细节。 */ }
    return { ...record, status: "unavailable" };
  }

  saveSceneAssistant(roleId: string, request: SaveSceneAssistant): SceneAssistantView {
    const input = saveSceneAssistantSchema.parse(request);
    return this.appStore.db.transaction(() => {
      const index = this.access.requireReady(roleId);
      if (this.isRoleDeleting(roleId) || isAdminSeat(index.builtinKey)) {
        throw new AppError(409, "SCENE_ASSISTANT_UNAVAILABLE", "当前角色不支持辅助场记。");
      }
      const current = this.appStore.sceneAssistant(roleId);
      if (input.expectedRevision !== current.revision) {
        throw new AppError(409, "SCENE_ASSISTANT_CONFLICT", "辅助场记设置已更新，请重新读取后核对。");
      }
      const next = { ...current, enabled: input.enabled, revision: current.revision + 1 };
      if (input.enabled) {
        if (this.maintenanceResources.has(input.resourceId)) throw new ResourceMaintenanceError(input.resourceId, "BINDINGS");
        const binding = this.bindings.resolveSceneExtraction(input.resourceId, input.modelName, true);
        this.credentials.resolve(binding.resourceId, binding.config.credentialRef);
        next.resourceId = binding.resourceId;
        next.modelName = binding.modelName;
        next.targetKey = binding.bindingKey;
      } else next.targetKey = null;
      this.appStore.setSceneAssistant(roleId, next);
      return this.sceneAssistant(roleId);
    })();
  }

  /** 整表替换绑定。传入 expectedRevision 可避免并行编辑覆盖其他能力。 */
  replaceBindings(
    roleId: string,
    bindings: readonly BindingInput[],
    expectedRevision?: string,
  ): RoleBindingsView {
    const index = this.access.requireReady(roleId);
    const current = this.listBindings(roleId);
    const actual = revisionOf(current);
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new BindingRevisionConflictError(roleId, expectedRevision, actual);
    }
    const alreadyEnabled = new Set(current.filter(item => item.enabled).map(item => item.resourceId));
    const normalized = this.validateBindings(bindings, isAdminSeat(index.builtinKey), alreadyEnabled);
    // 维护中的服务不接受新增的启用绑定：先保存绑定再恢复角色会抢在
    // 模型写入之前加入新依赖（283 R01）。
    if (this.maintenanceResources.size > 0) {
      for (const binding of normalized) {
        if (
          binding.enabled &&
          !alreadyEnabled.has(binding.resourceId) &&
          this.maintenanceResources.has(binding.resourceId)
        ) {
          throw new ResourceMaintenanceError(binding.resourceId, "BINDINGS");
        }
      }
    }
    const items = this.access.withStore(roleId, (storage) =>
      storage.business.replaceRoleBindings(roleId, normalized),
    );
    this.wakePendingWork(roleId);
    return this.bindingSnapshot(items);
  }

  /**
   * 影响范围（278 §2、283 R04）：与运行时使用同一份模型解析规则。
   * 全局停用且无续用的资源不再被列为依赖；独立记忆模型不可用时按回退
   * 到对话模型计入实际目标；只有旧任务依赖时只记任务用途。
   */
  impact(resourceId: string): ResourceImpactView {
    const resource = this.appStore.getResource(resourceId);
    // 全局 Embedding 选择对所有角色记忆检索生效：即使没有聊天／记忆
    // 绑定，也要在影响与维护计划中标记实际依赖，才能协调暂停。
    const globalEmbedding =
      resource.kind === "model" &&
      this.selectedEmbeddingResourceId() === resourceId;
    const roles: ResourceImpactRole[] = [];
    let blockingTasks = 0;
    for (const index of this.appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") continue;
      if (isManagedPiResource(resource) && !isAdminSeat(index.builtinKey)) continue;
      const targets = this.bindings.usageTargets(index.roleId);
      const { displayName, taskIds } = this.access.withStore(
        index.roleId,
        (storage) => ({
          displayName: storage.business.getRole(index.roleId).displayName,
          taskIds: this.openTaskReferences(storage, resource)
            .map((task) => task.taskId),
        }),
      );
      const usages = new Set<ResourceImpactRole["usages"][number]>();
      if (resource.kind === "model") {
        const assistant = this.appStore.sceneAssistant(index.roleId);
        if (assistant.enabled && assistant.resourceId === resourceId) usages.add("scene_extraction");
      }
      if (targets.chatResourceId === resourceId) usages.add("chat");
      if (targets.memoryResourceId === resourceId || globalEmbedding) {
        usages.add("memory");
      }
      if (taskIds.length > 0) usages.add("task");
      if (usages.size === 0) continue;
      if (usages.has("task")) blockingTasks += taskIds.length;
      const activity = this.activityOf(index.roleId);
      roles.push({
        roleId: index.roleId,
        displayName,
        usages: [...usages],
        taskIds,
        state: activity.state,
        running: activity.running,
      });
    }
    return {
      resourceId,
      kind: resource.kind,
      roles,
      blockingTasks,
      ...(resource.kind === "model" && {directorRooms: this.appStore.directorRooms(resourceId)}),
      ...(globalEmbedding ? { globalEmbedding: true as const } : {}),
    };
  }

  /**
   * 维护计划：模型连接参数或密钥变化时，返回需要暂停的依赖角色。
   * 只暂停对话／记忆实际解析到该服务的角色；只有旧任务依赖时不暂停角色，
   * 由调度在任务领取与续行入口按任务暂缓（283 R04）。只改名或只切换
   * 启用状态不需要暂停。
   */
  maintenancePlan(
    resourceId: string,
    input: UpdateResourceInput,
  ): {
    connectionChanged: boolean;
    pauseRoleIds: string[];
    /** 已停止但仍在目标服务上有在途后台调用：只等待，不加入恢复名单。 */
    waitRoleIds: string[];
  } {
    const current = this.appStore.getResource(resourceId);
    if (current.kind !== "model") {
      return { connectionChanged: false, pauseRoleIds: [], waitRoleIds: [] };
    }
    const nextConfig =
      input.config === undefined
        ? current.config
        : parseResourceConfig("model", input.config);
    const connectionChanged =
      nextConfig.provider !== current.config.provider ||
      String(nextConfig.protocol) !== String(current.config.protocol) ||
      String(nextConfig.baseUrl) !== String(current.config.baseUrl) ||
      nextConfig.vertexRouting !== current.config.vertexRouting ||
      nextConfig.credentialRef !== current.config.credentialRef ||
      input.secret !== undefined;
    if (!connectionChanged) {
      return { connectionChanged: false, pauseRoleIds: [], waitRoleIds: [] };
    }
    const roles = this.impact(resourceId).roles;
    const pauseRoleIds = roles
      .filter(
        (role) =>
          role.state !== "stopped" &&
          (role.usages.includes("chat") || role.usages.includes("memory")),
      )
      .map((role) => role.roleId);
    // 等待直接依据目标服务的在途调用，不跟当前影响范围取交集：
    // 服务停用或角色改绑后旧调用仍属于该服务（283 §7 R01）。
    // 已停止角色只等待，不进入恢复名单。
    const waitRoleIds = [...new Set(this.inflightRoleIds(resourceId))].sort();
    return { connectionChanged: true, pauseRoleIds, waitRoleIds };
  }

  /**
   * 等待已停止角色在目标服务上的在途后台调用结算（283 §6 R01）。
   * 返回超时后仍在途的角色；这些角色不加入本次维护的恢复名单。
   */
  async waitForInflightIdle(
    resourceId: string,
    roleIds: readonly string[],
    timeoutMs: number,
  ): Promise<string[]> {
    if (roleIds.length === 0) {
      return [];
    }
    const deadline = Date.now() + timeoutMs;
    let busy = this.inflightRoleIds(resourceId).filter((roleId) =>
      roleIds.includes(roleId),
    );
    while (busy.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      busy = this.inflightRoleIds(resourceId).filter((roleId) =>
        roleIds.includes(roleId),
      );
    }
    return busy;
  }

  /**
   * 资源引用报告：角色选择（任意绑定）与未结束任务链的占用。
   * 供页面在删除、修改、全局关闭前定位到具体角色与任务。
   *
   * 任一角色库不可读时直接报出存储错误（RP-R02）：把读不到的库当作「没有
   * 引用」会让后续写入依据不完整的报告放行，必须让调用方明确失败。
   */
  references(resourceId: string): ResourceReferenceReport {
    const resource = this.appStore.getResource(resourceId);
    const references: ResourceReferenceDetail[] = [];
    for (const index of this.appStore.listRoleIndexes()) {
      if (index.initStatus !== "ready") continue;
      if (isManagedPiResource(resource) && !isAdminSeat(index.builtinKey)) continue;
      if (resource.kind === "model") {
        const assistant = this.appStore.sceneAssistant(index.roleId);
        if (assistant.enabled && assistant.resourceId === resourceId) {
          references.push({ roleId: index.roleId, capability: "scene_extraction", bindingEnabled: true, reason: "ROLE_BINDING" });
        }
      }
      this.access.withStore(index.roleId, (storage) => {
        for (const binding of storage.business.listRoleBindings(index.roleId)) {
          if (binding.resourceId !== resourceId) continue;
          references.push({
            roleId: index.roleId,
            capability: binding.capability,
            bindingEnabled: binding.enabled,
            reason: "ROLE_BINDING",
          });
        }
        for (const task of this.openTaskReferences(storage, resource)) {
          references.push({
            roleId: index.roleId,
            capability: null,
            bindingEnabled: null,
            reason: "TASK_CHAIN",
            taskId: task.taskId,
            taskStatus: task.taskStatus,
          });
        }
      });
    }
    // 目标服务上仍有在途模型调用：即使绑定已改走或任务已终结，删除也要等结算
    // （283 §8 R01）。等待名单直接按目标服务判断，不受当前影响范围影响。
    for (const roleId of this.inflightRoleIds(resourceId)) {
      references.push({
        roleId,
        capability: null,
        bindingEnabled: null,
        reason: "INFLIGHT_CALL",
      });
    }
    const stories = this.appStore.storyBindings(resourceId);
    for (const story of stories) {
      references.push({ reason: "STORY", roleId: null, capability: story.slot, storyTitle: story.title, bindingEnabled: true });
    }
    const rooms = this.appStore.directorRooms(resourceId);
    for (const room of rooms) {
      references.push({reason: "ROOM_DIRECTOR", roleId: null, capability: "director", bindingEnabled: true,
        roomId: room.roomId, roomName: room.name});
    }
    if (this.directorInFlight(resourceId)) {
      references.push({reason: "INFLIGHT_CALL", roleId: null, capability: "director", bindingEnabled: null});
    }
    const bindings = references.filter(
      (item) => item.reason === "ROLE_BINDING",
    );
    const chains = references.filter((item) => item.reason === "TASK_CHAIN");
    const inflight = references.filter(
      (item) => item.reason === "INFLIGHT_CALL",
    );
    const scoped = resource.kind === "mcp" || resource.kind === "skill";
    const enabledBinding = bindings.some(
      (item) => item.bindingEnabled === true,
    );
    // MCP／Skill：启用中的角色开关或未结束任务链都拦修改与全局关闭；
    // 模型服务的修改由维护协调负责。
    const canUpdate = scoped ? !enabledBinding && chains.length === 0 : true;
    return {
      resourceId,
      kind: resource.kind,
      references,
      canUpdate,
      // 全局停用立即阻止新任务，原任务按 DL-71／73 继续（278 §3）。
      canDisable: true,
      // 删除：启用中的角色开关、未结束任务链与在途调用都拦删除（236 §8、283 §8）。
      canDelete:
        stories.length === 0 && rooms.length === 0 && !enabledBinding && chains.length === 0 && inflight.length === 0,
    };
  }

  private directorInFlight(resourceId: string): boolean {
    return [...this.inflightClaims.values()].some(claim => claim.resourceId === resourceId && claim.roleId === null);
  }

  private openTaskReferences(storage: RoleStorage, resource: ResourceRecord) {
    const tasks = storage.business.listOpenResourceContinuations(resource.resourceId);
    if (resource.kind !== "model") return tasks;
    const byId = new Map(tasks.map(task => [task.taskId, task]));
    for (const task of new EngineeringJobs(storage.business.db).modelReferences(resource.resourceId)) byId.set(task.taskId, task);
    return [...byId.values()];
  }

  /**
   * 删除全局资源（RP-R03～RP-R07）。
   *
   * 引用检查与角色库预检在改动数据之前完成。真正的删除决策放在 app 库的
   * 一次事务里：资源删除与待清理记录同时提交。角色库的绑定清理只是可重做
   * 的部分：
   * - 任一绑定删除或决策库提交失败：全部回滚，资源与原有绑定完整保留；
   * - 决策库提交后角色库提交失败：删除已被接受，待清理记录保留，读侧过滤
   *   残留绑定，启动恢复或重试继续清理。
   * - 删除已被接受、只是清理未完成时，重试同一 DELETE 会继续清理并幂等成功。
   */
  remove(resourceId: string): { resourceId: string } {
    // 决策已提交但清理未完成的资源：重试同一 DELETE 继续清理（RP-R07）。
    if (this.appStore.isResourceDeletionPending(resourceId)) {
      this.cleanupPendingDeletion(resourceId);
      return { resourceId };
    }
    const report = this.references(resourceId);
    if (!report.canDelete) {
      throw new ResourceInUseError(resourceId, "DELETE", report.references);
    }
    const roleIds = this.appStore
      .listRoleIndexes()
      .filter((index) => index.initStatus === "ready")
      .map((index) => index.roleId);
    this.access.withReadyStores(roleIds, (stores) => {
      const at = this.now().toISOString();
      const { followersCommitted } = runWithDecisionCommit(
        this.appStore.db,
        stores.map((storage) => storage.business.db),
        () => {
          for (const storage of stores) {
            storage.business.deleteBindingsForResource(resourceId);
          }
          // 决策库：资源删除与待清理记录在同一事务里提交。
          this.appStore.recordResourceDeletion(resourceId, at);
          // 全局 Embedding 选择挂在同一决策事务内；回滚时原配置保留。
          this.clearEmbeddingSelection(resourceId);
          this.credentials.clearSecret(resourceId);
          this.appStore.db.prepare("DELETE FROM app_meta WHERE key=?").run(browserPathKey(resourceId));
          this.appStore.deleteResource(resourceId);
        },
      );
      if (followersCommitted) {
        try {
          this.appStore.clearResourceDeletion(resourceId);
        } catch {
          // 决策已提交：记录留待启动恢复或下次删除重试，删除仍算成功（RP-R06）。
        }
      }
    });
    return { resourceId };
  }

  /**
   * 继续清理已删除资源的残留绑定（RP-R05）。启动恢复时调用，也用于删除
   * 重试（RP-R07）。返回本次清理完成的资源数量。
   *
   * 单条记录的打开、清理或标记删除失败都只保留该记录，不让异常中断启动
   * （RP-R06）；角色库暂不可读时同样保留，等下一次启动或重试继续。
   */
  reconcilePendingDeletions(): number {
    let pending: string[];
    try {
      pending = this.appStore.listResourceDeletions();
    } catch {
      return 0;
    }
    let cleared = 0;
    for (const resourceId of pending) {
      try {
        if (this.cleanupPendingDeletion(resourceId)) {
          cleared += 1;
        }
      } catch {
        // 单条清理失败：保留待清理记录，继续处理其余记录并允许后端启动。
      }
    }
    return cleared;
  }

  /** 清理单个已删除资源的残留绑定；全部角色库清理成功后才移除待清理记录。 */
  private cleanupPendingDeletion(resourceId: string): boolean {
    const roleIds = this.appStore
      .listRoleIndexes()
      .filter((index) => index.initStatus === "ready")
      .map((index) => index.roleId);
    try {
      return this.access.withReadyStores(roleIds, (stores) => {
        let cleaned = true;
        for (const storage of stores) {
          try { storage.business.deleteBindingsForResource(resourceId); }
          catch { cleaned = false; }
        }
        if (!cleaned) return false;
        try { this.appStore.clearResourceDeletion(resourceId); return true; }
        catch { return false; }
      });
    } catch { return false; }
  }

  /** 当草稿测试指纹与实际保存的配置及密钥一致时，把测试记录绑定到该资源。 */
  private attachDraftTestCall(input: {
    resourceId: string;
    testCallId: string | undefined;
    routeIds: string[] | undefined;
    config: Record<string, unknown>;
    expectedSalts: readonly string[];
  }): void {
    const parsed = modelConfigSchema.safeParse(input.config);
    if (!parsed.success) return;
    const auto = autoVertexConnection(parsed.data);
    const ids = new Set(auto ? input.routeIds : []);
    if (input.testCallId) ids.add(input.testCallId);
    const salt = this.credentials.fingerprintSalt(input.resourceId, parsed.data.credentialRef);
    const expected = [...input.expectedSalts.filter(item => !item.startsWith("reference:") || item === salt), salt]
      .map(item => fingerprintOf(parsed.data, item));
    for (const testCallId of ids) {
      const record = this.appStore.getModelTestCall(testCallId);
      if (!record || record.resourceId !== null || !record.configFingerprint || !expected.includes(record.configFingerprint)) continue;
      const otherModel = parsed.data.modelName && canonicalModel(parsed.data.protocol, parsed.data.modelName) !== canonicalModel(parsed.data.protocol, record.modelName);
      if (otherModel && !(auto && input.routeIds?.includes(testCallId) && record.status === "succeeded")) continue;
      this.appStore.attachModelTestCall({
        testCallId, resourceId: input.resourceId, nextFingerprint: fingerprintOf(parsed.data, salt),
        routeFingerprint: vertexRouteFingerprint(parsed.data, salt),
      });
    }
  }

  private assertNotInUse(
    resourceId: string,
    action: "UPDATE" | "DISABLE",
  ): void {
    const report = this.references(resourceId);
    const allowed = action === "DISABLE" ? report.canDisable : report.canUpdate;
    if (allowed) return;
    throw new ResourceInUseError(resourceId, action, report.references);
  }

  private view(resourceId: string): ResourceView {
    return this.toView(this.appStore.getResource(resourceId));
  }

  private toView(record: ResourceRecord): ResourceView {
    const parsed =
      record.kind === "model"
        ? modelConfigSchema.safeParse(record.config)
        : null;
    const config = parsed?.success === true ? parsed.data : null;
    const reference = config?.credentialRef;
    const credential = this.credentials.summary(record.resourceId, reference);
    const testCall =
      config === null
        ? null
        : this.appStore.latestModelTestCall(record.resourceId, config.modelName && canonicalModel(config.protocol, config.modelName));
    const lastTest =
      config === null || testCall === null
        ? null
        : summarizeModelTest(
            testCall,
            config,
            this.credentials.fingerprintSalt(record.resourceId, reference),
          );
    const redacted =
      record.kind === "mcp"
        ? redactMcpSecrets(record.config)
        : { config: record.config, redacted: false };
    return {
      ...record,
      ...(isManagedPiResource(record) && { adminSeatOnly: true as const }),
      ...(record.kind === "skill" && officialId(this.appStore) === record.resourceId && { officialSkill: true as const }),
      config: redacted.config,
      credential,
      lastTest,
      redacted: redacted.redacted,
    };
  }

  private assertSecretAllowed(
    kind: ResourceKind,
    config: Record<string, unknown>,
  ): void {
    if (kind !== "model") {
      throw new InvalidResourceConfigError(kind, [
        { path: "secret", message: "只有模型资源支持直填密钥" },
      ]);
    }
    if (config.credentialRef !== undefined) {
      throw new ResourceCredentialConflictError();
    }
  }

  private validateBindings(
    bindings: readonly BindingInput[],
    adminSeat: boolean,
    alreadyEnabled: ReadonlySet<string>,
  ): RoleBindingInput[] {
    const seen = new Set<string>();
    let chatModels = 0;
    let memoryModels = 0;
    let disabledId: string | undefined;
    const normalized = bindings.map((binding) => {
      const pairKey = `${binding.capability}:${binding.resourceId}`;
      if (seen.has(pairKey)) {
        throw new BindingConflictError("同一能力重复绑定了同一资源", {
          capability: binding.capability,
          resourceId: binding.resourceId,
        });
      }
      seen.add(pairKey);

      const resource = this.appStore.getResource(binding.resourceId);
      if (!adminSeat && isManagedPiResource(resource)) throw new PiAdminSeatRequiredError();
      const expectedKind = capabilityKind[binding.capability];
      if (resource.kind !== expectedKind) {
        throw new ResourceKindMismatchError(
          binding.capability,
          expectedKind,
          resource.kind,
        );
      }

      const isModel =
        binding.capability === "chat_model" ||
        binding.capability === "memory_model";
      const modelName = binding.modelName?.trim() ?? null;
      if (isModel) {
        if (!modelName) {
          throw new InvalidBindingError("模型能力必须提供 modelName", {
            capability: binding.capability,
          });
        }
        if (binding.capability === "chat_model") {
          chatModels += 1;
          if (chatModels > 1) {
            throw new BindingConflictError("每个角色最多绑定一个对话模型");
          }
        } else {
          memoryModels += 1;
          if (memoryModels > 1) {
            throw new BindingConflictError("每个角色最多绑定一个记忆模型");
          }
        }
      } else if (modelName !== null) {
        throw new InvalidBindingError("非模型能力不能提供 modelName", {
          capability: binding.capability,
        });
      } else if (binding.enabled !== false && !resource.enabled &&
                 !alreadyEnabled.has(binding.resourceId) && !isManagedPiResource(resource)) {
        // 全局停用不改变角色绑定版本。保留已有授权，拦截旧目录中的新增和重新授权。
        disabledId ??= binding.resourceId;
      }

      return {
        capability: binding.capability,
        resourceId: binding.resourceId,
        modelName: isModel ? modelName : null,
        enabled: binding.enabled ?? true,
      };
    });
    // 先完成整批输入校验，避免资源状态掩盖参数或类型错误。
    if (disabledId) {
      throw new AppError(409, "RESOURCE_DISABLED", "所选资源已在设置中停用，请重新选择。", { resourceId: disabledId });
    }
    return normalized;
  }
}


/** 去除查询串与片段，避免错误详情泄漏 URL 中的敏感查询参数。 */
function publicOriginPath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = new URL(raw);
    parsed.username = parsed.password = parsed.search = parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function redactRemoteUrlQuery(raw: unknown): { url: string | undefined; redacted: boolean } {
  if (typeof raw !== "string") return { url: undefined, redacted: false };
  try {
    const parsed = new URL(raw);
    let redacted = false;
    const params = new URLSearchParams();
    for (const [key, value] of parsed.searchParams.entries()) {
      if (isSensitiveMcpParamName(key) && value !== "") {
        params.append(key, REDACTED_VALUE);
        redacted = true;
      } else {
        params.append(key, value);
      }
    }
    if (!redacted) return { url: raw, redacted: false };
    parsed.search = params.toString();
    return { url: parsed.toString(), redacted: true };
  } catch {
    return { url: raw, redacted: false };
  }
}

function mergeRedactedRemoteUrlQuery(currentUrl: unknown, nextUrl: unknown, sameOrigin: boolean): unknown {
  if (typeof currentUrl !== "string" || typeof nextUrl !== "string") return nextUrl;
  try {
    const prev = new URL(currentUrl);
    const next = new URL(nextUrl);
    const prevByLower = new Map<string, string>();
    for (const [key, value] of prev.searchParams.entries()) {
      if (isSensitiveMcpParamName(key) && !prevByLower.has(key.toLowerCase())) {
        prevByLower.set(key.toLowerCase(), value);
      }
    }
    let changed = false;
    const merged = new URLSearchParams();
    for (const [key, value] of next.searchParams.entries()) {
      if (isSensitiveMcpParamName(key) && value === REDACTED_VALUE) {
        if (!sameOrigin) {
          throw new ResourceCredentialStaleError(
            { from: publicOriginPath(currentUrl), to: publicOriginPath(nextUrl) },
            "远程服务地址已更换，请重新填写请求头或地址中的密钥",
          );
        }
        const restored = prevByLower.get(key.toLowerCase());
        merged.append(key, restored ?? value);
        if (restored !== undefined) changed = true;
      } else {
        merged.append(key, value);
      }
    }
    if (!changed) return nextUrl;
    next.search = merged.toString();
    return next.toString();
  } catch (error) {
    if (error instanceof ResourceCredentialStaleError) throw error;
    return nextUrl;
  }
}

/** MCP 环境变量、远程请求头及远程 URL 敏感查询参数的值不进入列表与选择器，只保留键名。 */
function redactMcpSecrets(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  redacted: boolean;
} {
  const isRemote = config.transport === "streamable-http";
  const field = isRemote ? "headers" : "env";
  const record = config[field];
  let redacted = false;
  let nextConfig = config;
  if (record !== null && typeof record === "object" && !Array.isArray(record)) {
    const masked: Record<string, string> = {};
    for (const key of Object.keys(record as Record<string, unknown>)) {
      masked[key] = REDACTED_VALUE;
    }
    if (Object.keys(masked).length > 0) {
      redacted = true;
      nextConfig = { ...nextConfig, [field]: masked };
    }
  }
  if (isRemote) {
    const maskedUrl = redactRemoteUrlQuery(nextConfig.url);
    if (maskedUrl.redacted && maskedUrl.url !== undefined) {
      redacted = true;
      nextConfig = { ...nextConfig, url: maskedUrl.url };
    }
  }
  return { config: nextConfig, redacted };
}

function sameOriginUrl(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * 页面把脱敏后的配置原样提交时，`***` 代表「保持原值」，
 * 避免一次未编辑的保存把 MCP 环境变量、远程请求头或 URL 敏感参数覆盖成占位符。
 * 远程 MCP 更换不同站点（origin 变化）时禁止沿用旧请求头或 URL 密钥占位符。
 */
function mergeRedactedMcpSecrets(
  current: Record<string, unknown>,
  next: unknown,
): unknown {
  if (next === null || typeof next !== "object" || Array.isArray(next)) {
    return next;
  }
  const nextRecord = next as Record<string, unknown>;
  if (current.transport === "streamable-http" && nextRecord.transport === "streamable-http") {
    const sameOrigin = sameOriginUrl(current.url, nextRecord.url);
    const mergedUrl = mergeRedactedRemoteUrlQuery(current.url, nextRecord.url, sameOrigin);
    const currentHeaders = current.headers;
    const nextHeaders = nextRecord.headers;
    if (
      currentHeaders === null ||
      typeof currentHeaders !== "object" ||
      Array.isArray(currentHeaders) ||
      nextHeaders === null ||
      typeof nextHeaders !== "object" ||
      Array.isArray(nextHeaders)
    ) {
      return { ...nextRecord, url: mergedUrl };
    }
    const previousByLower = new Map<string, string>();
    for (const [key, value] of Object.entries(currentHeaders as Record<string, unknown>)) {
      if (typeof value === "string") previousByLower.set(key.trim().toLowerCase(), value);
    }
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(nextHeaders as Record<string, unknown>)) {
      if (value === REDACTED_VALUE) {
        if (!sameOrigin) {
          throw new ResourceCredentialStaleError(
            { from: publicOriginPath(current.url), to: publicOriginPath(nextRecord.url) },
            "远程服务地址已更换，请重新填写请求头或地址中的密钥",
          );
        }
        const previous = previousByLower.get(key.trim().toLowerCase());
        merged[key] = previous ?? value;
      } else {
        merged[key] = value;
      }
    }
    return { ...nextRecord, url: mergedUrl, headers: merged };
  }
  const currentEnv = current.env;
  const nextEnv = nextRecord.env;
  if (
    currentEnv === null ||
    typeof currentEnv !== "object" ||
    Array.isArray(currentEnv) ||
    nextEnv === null ||
    typeof nextEnv !== "object" ||
    Array.isArray(nextEnv)
  ) {
    return next;
  }
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    nextEnv as Record<string, unknown>,
  )) {
    const previous = (currentEnv as Record<string, unknown>)[key];
    merged[key] =
      value === REDACTED_VALUE && typeof previous === "string"
        ? previous
        : value;
  }
  return { ...nextRecord, env: merged };
}

function revisionOf(bindings: readonly RoleBindingRecord[]): string {
  const canonical = bindings
    .map((binding) =>
      [
        binding.capability,
        binding.resourceId,
        binding.modelName ?? "",
        binding.enabled ? "1" : "0",
      ].join("\u0000"),
    )
    .sort()
    .join("\u0001");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}
