import { canonicalModel } from "../../domain/model-providers.js";
import {
  ModelBindingMissingError,
  ResourceKindMismatchError,
} from "../../domain/errors.js";
import { modelConfigSchema } from "../../domain/resource.js";
import { autoVertexConnection } from "../../domain/model-providers.js";
import { catalogKey, fingerprintOf, vertexRouteFingerprint } from "./model-service.js";
import type { ModelCapabilities } from "../../domain/model-capabilities.js";
import type { CredentialResolver, CredentialState } from "./credential-resolver.js";
import type { ModelServiceConfig } from "../../domain/model.js";
import type { RoleAccess } from "../role/role-access.js";
import type { AppStore, ResourceRecord } from "../../storage/core/app-store.js";

export interface ResolvedModelBinding {
  capability: "chat_model" | "memory_model" | "scene_extraction";
  resourceId: string;
  modelName: string;
  config: ModelServiceConfig;
}

export interface SceneExtractionBinding extends ResolvedModelBinding {
  capability: "scene_extraction";
  bindingKey: string;
}

export class ModelBindingResolver {
  constructor(
    private readonly appStore: AppStore,
    private readonly access: RoleAccess,
    private readonly credentials?: CredentialResolver,
  ) {}

  resolveDirector(resourceId:string,modelName:string):ResolvedModelBinding {
    const resource=this.appStore.getResource(resourceId);
    const config=resource.enabled && resource.kind==='model' && parseModelConfig(resource);
    if(!config)throw new ModelBindingMissingError(resourceId,'chat_model');
    return {capability:'chat_model',resourceId,modelName,config:this.withVerifiedRoute(config,resourceId,modelName)};
  }

  resolveChat(roleId: string): ResolvedModelBinding {
    return this.resolve(roleId, "chat_model");
  }

  /** 独立选定的现场提取模型。禁止通过角色的对话或记忆绑定补齐缺项。 */
  resolveSceneExtraction(resourceId: string, modelName: string, deferred = false): SceneExtractionBinding {
    const resource = this.appStore.getResource(resourceId);
    const saved = resource.enabled && resource.kind === "model" && parseModelConfig(resource);
    if (!saved || !modelName.trim() || modelName.length > 200) {
      throw new ModelBindingMissingError(resourceId, "scene_extraction");
    }
    const config = this.withVerifiedRoute(saved, resourceId, modelName);
    // 检查点只带不可逆的目标标识，配置更新或更换服务后不能转交旧执行的私聊。
    const identity = [resourceId, modelName, resource.updatedAt];
    // 持久待办还可能跨进程恢复。引用的环境凭据换值时也不能沿用旧的私聊授权。
    if (deferred) identity.push(this.credentials?.fingerprintSalt(resourceId, config.credentialRef) ?? "none");
    const bindingKey = fingerprintOf(config, JSON.stringify(identity));
    return { capability: "scene_extraction", resourceId, modelName, config, bindingKey };
  }

  /** 只向用户保存时确认的目标派发。关后重开即便选中相同服务，也不得接续旧授权。 */
  roleSceneAssistant(roleId: string): SceneExtractionBinding | null {
    const { enabled, resourceId, modelName, targetKey, revision } = this.appStore.sceneAssistant(roleId);
    if (!enabled || !resourceId || !modelName || !targetKey) return null;
    const binding = this.resolveSceneExtraction(resourceId, modelName, true);
    if (binding.bindingKey !== targetKey) return null;
    this.credentials?.resolve(resourceId, binding.config.credentialRef);
    return { ...binding, bindingKey: fingerprintOf(binding.config, JSON.stringify([roleId, revision, targetKey])) };
  }

  hasChatBinding(roleId: string): boolean {
    try {
      return this.tryResolve(roleId, "chat_model") !== null;
    } catch {
      return false;
    }
  }

  hasChatForTask(roleId: string, taskId: string): boolean {
    try {
      return this.resolveChatForTask(roleId, taskId) !== null;
    } catch {
      return false;
    }
  }

  resolveChatForTask(
    roleId: string,
    taskId: string,
  ): ResolvedModelBinding | null {
    const { bindings, continuationIds } = this.access.withStore(
      roleId,
      (storage) => ({
        bindings: storage.business.listRoleBindings(roleId),
        continuationIds: storage.business
          .listResourceContinuations(roleId, taskId)
          .filter((item) => item.endedAt === null)
          .map((item) => item.resourceId),
      }),
    );
    for (const resourceId of continuationIds) {
      let resource: ResourceRecord;
      try {
        resource = this.appStore.getResource(resourceId);
      } catch {
        continue;
      }
      if (resource.kind !== "model") {
        continue;
      }
      const binding = bindings.find(
        (item) =>
          item.resourceId === resourceId && item.capability === "chat_model",
      );
      const modelName =
        binding?.modelName ??
        this.latestTaskModelName(roleId, taskId, resourceId);
      if (modelName === null) {
        continue;
      }
      const config = parseModelConfig(resource);
      if (config === null) {
        continue;
      }
      return {
        capability: "chat_model",
        resourceId,
        modelName,
        config: this.withVerifiedRoute(config, resourceId, modelName),
      };
    }
    return null;
  }

  resolveMemory(roleId: string): ResolvedModelBinding {
    const memory = this.tryResolve(roleId, "memory_model");
    return memory ?? this.resolve(roleId, "chat_model");
  }

  /**
   * 实际使用目标（278 §2、283 R04）：与运行时解析共用同一份规则。
   * 对话取启用且资源可用的对话绑定；记忆先取可用的独立记忆绑定，
   * 不可用时回退到对话模型。返回 null 表示当前没有可用目标。
   */
  usageTargets(roleId: string): {
    chatResourceId: string | null;
    memoryResourceId: string | null;
  } {
    const chat = this.safeResourceId(roleId, "chat_model");
    const memory = this.safeResourceId(roleId, "memory_model");
    return { chatResourceId: chat, memoryResourceId: memory ?? chat };
  }

  /** 原任务链固定的对话模型目标；旧任务可能早于当前绑定变化（278 §2.1）。 */
  taskChatResourceId(roleId: string, taskId: string): string | null {
    try {
      return this.resolveChatForTask(roleId, taskId)?.resourceId ?? null;
    } catch {
      return null;
    }
  }

  chatResourceId(roleId: string): string | null {
    return this.safeResourceId(roleId, "chat_model");
  }

  private safeResourceId(
    roleId: string,
    capability: "chat_model" | "memory_model",
  ): string | null {
    try {
      return this.tryResolve(roleId, capability)?.resourceId ?? null;
    } catch {
      return null;
    }
  }

  refresh(binding: ResolvedModelBinding, roleId: string): ResolvedModelBinding {
    if (binding.capability === "scene_extraction") {
      return this.resolveSceneExtraction(binding.resourceId, binding.modelName);
    }
    let latest: ResolvedModelBinding | null = null;
    try {
      latest = this.tryResolve(roleId, binding.capability);
    } catch {
      latest = null;
    }
    let resource: ResourceRecord;
    try {
      resource = this.appStore.getResource(binding.resourceId);
    } catch {
      return binding;
    }
    if (resource.kind !== "model") {
      return binding;
    }
    const config = parseModelConfig(resource) ?? binding.config;
    const modelName = latest?.resourceId === binding.resourceId ? latest.modelName : binding.modelName;
    return {
      capability: binding.capability,
      resourceId: binding.resourceId,
      modelName,
      config: this.withVerifiedRoute(config, binding.resourceId, modelName),
    };
  }

  private resolve(
    roleId: string,
    capability: "chat_model" | "memory_model",
  ): ResolvedModelBinding {
    const resolved = this.tryResolve(roleId, capability);
    if (!resolved) {
      throw new ModelBindingMissingError(roleId, capability);
    }
    return resolved;
  }

  /** 只从主决策找原任务型号。同一服务上更晚的标注、提取、过场图调用不能接管对话。 */
  private latestTaskModelName(
    roleId: string,
    taskId: string,
    resourceId: string,
  ): string | null {
    return this.access.withStore(roleId, (storage) => {
      const row = storage.business.db
        .prepare(
          `SELECT mc.model_name FROM model_calls mc
             JOIN executions e ON e.execution_id = mc.execution_id
             JOIN execution_tasks et ON et.execution_id = e.execution_id
            WHERE et.task_id = ? AND e.role_id = ? AND mc.resource_id = ?
              AND mc.call_kind = 'primary_decision'
              AND mc.purpose IN ('user_chat', 'user_task', 'autonomous')
            ORDER BY mc.started_at DESC, mc.rowid DESC
            LIMIT 1`,
        )
        .get(taskId, roleId, resourceId) as
        | { model_name: string }
        | undefined;
      return row?.model_name ?? null;
    });
  }

  private tryResolve(
    roleId: string,
    capability: "chat_model" | "memory_model",
  ): ResolvedModelBinding | null {
    const bindings = this.access.withStore(roleId, (storage) =>
      storage.business.listRoleBindings(roleId),
    );
    const binding = bindings.find(
      (item) => item.capability === capability && item.enabled,
    );
    if (!binding || !binding.modelName) {
      return null;
    }
    let resource: ResourceRecord;
    try {
      resource = this.appStore.getResource(binding.resourceId);
    } catch {
      // 资源已删除但绑定尚未清理完（RP-R05）：按未绑定处理。
      return null;
    }
    if (!resource.enabled) {
      return null;
    }
    if (resource.kind !== "model") {
      throw new ResourceKindMismatchError(capability, "model", resource.kind);
    }
    const config = parseModelConfig(resource);
    if (!config) {
      throw new ModelBindingMissingError(roleId, capability);
    }
    return {
      capability,
      resourceId: resource.resourceId,
      modelName: binding.modelName,
      config: this.withVerifiedRoute(config, resource.resourceId, binding.modelName),
    };
  }

  private withVerifiedRoute(config: ModelServiceConfig, resourceId: string, model: string): ModelServiceConfig {
    return withVerifiedRoute(this.appStore, this.credentials, config, resourceId, model);
  }
}

/** 连接、凭据或型号变化时均不能借用其他目录的能力。 */
export function readModelCatalog(store: AppStore, config: ModelServiceConfig, state?: CredentialState) {
  const value = state?.kind === "stored" || state?.kind === "reference" ? state.value : undefined;
  const raw = state?.kind === "unavailable" || (state?.kind === "reference" && !state.resolvable)
    ? null : store.getMeta("catalog:" + catalogKey(config, value));
  return raw ? JSON.parse(raw) as Record<string, ModelCapabilities> : undefined;
}

export function catalogLimits(config: ModelServiceConfig, entries: Record<string, ModelCapabilities> | undefined, name: string) {
  const model = canonicalModel(config.protocol, name);
  const caps = entries && Object.hasOwn(entries, model) ? entries[model] : undefined;
  const next: ModelServiceConfig = { ...config };
  if (caps?.reasoning === false) next.declaredLevels = [];
  else if (caps?.levels) next.declaredLevels = caps.levels;
  const legacy = (config.maxInputChars || config.maxOutputChars) &&
    !(config.maxInputTokens || config.maxOutputTokens || config.contextWindowTokens);
  if (caps && !legacy) {
    for (const key of ["contextWindowTokens", "maxInputTokens", "maxOutputTokens"] as const) {
      const limit = caps?.[key];
      if (limit) next[key] = Math.min(next[key] ?? Infinity, limit);
    }
  }
  // 无目录或用户手填的窗口小于目录时，也按实际生效的窗口给输入留出空间。
  if (next.contextWindowTokens && next.contextWindowTokens <= 10_000 && !config.maxOutputTokens) {
    next.maxOutputTokens = Math.min(next.maxOutputTokens ?? Infinity, Math.max(1, Math.floor(next.contextWindowTokens / 4)));
  }
  return next;
}

/** 对话、记忆和工程代理共同使用当前凭据对应的已验证 Vertex 入口与识图能力。 */
export function withVerifiedRoute(
  store: AppStore,
  credentials: CredentialResolver | undefined,
  config: ModelServiceConfig,
  resourceId: string,
  model: string,
): ModelServiceConfig {
  model = canonicalModel(config.protocol, model);
  const state = credentials?.inspect(resourceId, config.credentialRef);
  const salt = credentials?.fingerprintSalt(resourceId, config.credentialRef, state) ?? "none";
  let next = catalogLimits(config, readModelCatalog(store, config, state), model);
  if (autoVertexConnection(config)) {
    const baseUrl = store.verifiedVertexBase(resourceId, model, vertexRouteFingerprint(config, salt));
    if (baseUrl) {
      next = { ...next, baseUrl };
    }
  }
  if (next.vision === undefined || next.vision === "unknown") {
    const vision = store.verifiedModelVision(resourceId, model, fingerprintOf(config, salt));
    if (vision !== undefined) {
      next = { ...next, vision };
    }
  }
  if (state) credentials?.bind(next, resourceId, state);
  return next;
}

function parseModelConfig(resource: ResourceRecord): ModelServiceConfig | null {
  const result = modelConfigSchema.safeParse(resource.config);
  if (!result.success) {
    return null;
  }
  return result.data;
}
