import type http from "node:http";
import {enrichRoomActor} from '../application/conversation/room-actor.js';
import { GroupRooms } from "../application/conversation/group-rooms.js";
import { TaskLifecycle } from "../application/conversation/task-lifecycle.js";
import { RoomSceneGenerator } from "../application/media/room-scenes.js";
import { createRoomModel } from "../application/conversation/room-model.js";
import { localDateFromIso, upsertEvidence } from "../storage/memory/evidence.js";
import { ExtensionHost } from "../application/extensions/extension-host.js";
import { ConversationService } from "../application/conversation/conversation-service.js";
import type { ChatModelPortFactory } from "../application/conversation/turn-model.js";
import { AutonomyService } from "../application/conversation/autonomy-service.js";
import { FeedEventHub } from "../application/conversation/feed-events.js";
import { DailyOutfitCoordinator } from "../application/conversation/daily-outfit-coordinator.js";
import { HttpModelAdapter } from "../model/protocols.js";
import { AppearanceService } from "../application/media/appearance-service.js";
import { GlobalVoiceService } from "../application/media/global-voice-service.js";
import { VoiceService } from "../application/media/voice-service.js";
import { ImageServiceService } from "../application/media/image-service.js";
import { SceneImageSettingsService } from "../application/media/scene-image-settings.js";
import { MemoryQueryService } from "../application/memory/memory-query-service.js";
import { MemoryEmbeddingSettingsService } from "../application/memory/memory-embedding-settings.js";
import type { EmbeddingPort } from "../application/memory/memory-hybrid-search.js";
import {
  MemoryRuntime,
  type MemoryModelFactory,
} from "../application/memory/memory-runtime.js";
import { MessageService } from "../application/conversation/message-service.js";
import { MessageAttachmentService } from "../application/conversation/message-attachment-service.js";
import { PiToolProxy } from "../mcp/tool-proxy.js";
import { ManagedEngineering } from "../mcp/managed-engineering.js";
import { EngineeringPool } from "../mcp/engineering-pool.js";
import { isAdminSeat } from "../domain/admin-seat.js";
import { PiModelProxy, type PiModelProxyOptions } from "../mcp/model-proxy.js";
import { ModelBindingResolver, withVerifiedRoute } from "../application/resources/model-binding-resolver.js";
import { createEngineeringToolHost } from "../application/conversation/engineering-tool-host.js";
import { ModelService } from "../application/resources/model-service.js";
import { CredentialResolver } from "../application/resources/credential-resolver.js";
import { ResourceService } from "../application/resources/resource-service.js";
import { RoleAccess } from "../application/role/role-access.js";
import { RoleService } from "../application/role/role-service.js";
import { RoleCardService } from "../application/role/role-card-service.js";
import { RoleActivityService } from "../application/role/role-activity-service.js";
import { RoleDeletionService } from "../application/role/role-deletion-service.js";
import { RoleExternalRuntimes } from "../application/role/role-external-runtimes.js";
import { sweepToolImages } from "../infra/tool-image-files.js";
import { createRoleDeletionRuntime } from "../application/role/role-deletion-runtime.js";
import { RoleWorkspaceService } from "../application/role/role-workspace-service.js";
import { RoleTransferHttpService } from "../application/transfer/role-transfer-service.js";
import { TokenUsageService } from "../application/resources/token-usage-service.js";
import { NetworkProxySettingsService } from "../application/settings/network-proxy-settings.js";
import {
  OutboundNetwork,
  installOutboundNetwork,
  readWindowsSystemProxy,
} from "../model/outbound-network.js";
import { ensurePresetAssistant } from "../application/role/preset-assistant.js";
import { ensureOfficialSkill } from "../skills/official-skill.js";
import type { AdminToolServices } from "../application/role/admin-services.js";
import { AppError } from "../domain/errors.js";
import {
  SceneImageService,
  type SceneImageServiceOptions,
} from "../application/media/scene-image-service.js";
import { createHttpServer } from "../http/server.js";
import type { ApiServices } from "../http/api-services.js";
import { AppStore } from "../storage/core/app-store.js";
import { SecretStore } from "../storage/core/secret-store.js";
import { SecretCipher } from "../security/secret-cipher.js";
import { FixedSceneImagePlanner } from "../scene/fixed-planner.js";
import { ConfiguredSceneImageGenerator } from "../scene/comfyui-generator.js";
import { ModelSceneImagePlanner } from "../application/media/scene-plan-runner.js";
import type { BackendConfig } from "./config.js";
import { checkAppDatabaseFiles, lockInstallation } from "../storage/core/installation-lock.js";
import { recoverRoleTransfer } from "../application/transfer/role-transfer-publication.js";

export interface BackendAppOptions {
  piLeaseMs?: number;
  coplayWindowMs?: number;
  extensionTimeouts?: { initMs: number; callMs: number };
  batchDelayMs?: number;
  now?: () => Date;
  timeZone?: string;
  typingMs?: number;
  autoRecallLimit?: number;
  maxToolRounds?: number;
  createTurnEngine?: import("../application/conversation/turn-engine.js").TurnEngineFactory;
  toolForegroundWaitMs?: number;
  modelPortFactory?: ChatModelPortFactory;
  memoryModelFactory?: MemoryModelFactory;
  memoryWindowBaseMessages?: number;
  memoryTriggerStepMessages?: number;
  memoryIdleMs?: number;
  disableMemoryRuntime?: boolean;
  /** DL-224 / DL-225：被动自主反思触发周期与晚间回顾配置（测试可调）。 */
  autonomyReflection?: import("../application/conversation/autonomy-reflection.js").AutonomyReflectionOptions;
  disablePresetAssistant?: boolean;
  sceneImagePlanner?: SceneImageServiceOptions["planner"];
  sceneImageGenerator?: SceneImageServiceOptions["generator"];
  sceneImageGenerationTimeoutMs?: number;
  sceneImageInspector?: SceneImageServiceOptions["imageInspector"];
  /** 删除等待在途工作收尾的期限；超时返回可重试失败并保留角色（283 §16）。 */
  roleDeletionWaitMs?: number;
  /** 模型／媒体维护等待依赖角色停止的超时阈值（默认 20 秒，测试可覆写）。 */
  maintenancePauseTimeoutMs?: number;
  /** 离线测试注入的 Embedding 端口；null 或不提供时默认关闭混合检索。 */
  embeddingPort?: EmbeddingPort | null;
  /** 混合检索在线补算与后台回填的可选调优参数（测试与运维用）。 */
  embeddingBatchSize?: number;
  onlineBackfillMaxBatches?: number;
  onlineBackfillBudgetMs?: number;
  embeddingQueryTimeoutMs?: number;
  embeddingBatchTimeoutMs?: number;
  /** 工程模型代理的首包/空闲超时与非流式正文上限（测试可缩短）。 */
  piModelProxyOptions?: PiModelProxyOptions;
  /** 30+n 窗口周期策略与摘要整理器注入（DL-202）。 */
  windowCycle?: import("../application/conversation/window-context-cycle.js").WindowCyclePolicy;
  windowSummaryCompactor?: import("../application/conversation/window-context-cycle.js").WindowSummaryCompactor;
  /** 出站网络设施注入（离线测试用固定策略，避免继承测试机的代理环境）。 */
  outboundNetwork?: OutboundNetwork;
  /** 系统代理探测注入；缺省读 Windows Internet 选项。 */
  readSystemProxy?: () => Promise<string | null>;
}

import { MediaMaintenance } from '../application/media/media-maintenance.js';

export interface BackendApp {
  externalRuntimes: RoleExternalRuntimes;
  config: BackendConfig;
  appStore: AppStore;
  roleAccess: RoleAccess;
  services: ApiServices;
  conversation: ConversationService;
  server: http.Server;
  close(): Promise<void>;
}

export function createBackendApp(
  config: BackendConfig,
  options: BackendAppOptions = {},
): BackendApp {
  const release = lockInstallation(config);
  let appStore: AppStore | undefined;
  let roleAccess: RoleAccess | undefined;
  let stopStartup: (() => Promise<void>) | undefined;
  try {
    checkAppDatabaseFiles(config);
    appStore = new AppStore(config.appDatabasePath);
    recoverRoleTransfer(config, appStore);
    roleAccess = new RoleAccess(appStore, config.dataRoot);
    const app = assembleBackendApp(config, appStore, options, roleAccess, stop => { stopStartup = stop; });
    let closing: Promise<void> | undefined;
    return {
      ...app,
      close() {
        return closing ??= (async () => {
          try { await app.close(); }
          finally {
            try { await roleAccess!.closeAll(); }
            finally { try { appStore!.close(); } finally { release(); } }
          }
        })();
      },
    };
  } catch (error) {
    const finalize = () => { try { appStore?.close(); } finally { release(); } };
    const closePool = () => roleAccess?.closeAll();
    if (stopStartup) {
      void stopStartup().then(closePool, closePool).then(finalize, finalize);
    } else {
      try {
        const draining = closePool();
        if (draining) void draining.then(finalize, finalize);
        else finalize();
      } catch { finalize(); }
    }
    throw error;
  }
}

function assembleBackendApp(
  config: BackendConfig, appStore: AppStore, options: BackendAppOptions, roleAccess: RoleAccess, registerStartupStop: (stop: () => Promise<void>) => void,
): BackendApp {
  const now = options.now ?? (() => new Date());
  // 出站网络：策略持久化在 app_meta，进程内只装配一次；模型请求经它决定直连或代理。
  const outboundNetwork = options.outboundNetwork ?? new OutboundNetwork({
    ...(options.readSystemProxy === undefined
      ? {}
      : { readSystemProxy: options.readSystemProxy }),
  });
  installOutboundNetwork(outboundNetwork);
  const networkProxySettings = new NetworkProxySettingsService({
    appStore,
    network: outboundNetwork,
    ...(options.readSystemProxy === undefined
      ? {}
      : { probeSystemProxy: options.readSystemProxy }),
  });
  const credentials = new CredentialResolver(
    config.appRoot,
    new SecretStore(
      appStore.db,
      new SecretCipher(config.appRoot, {
        ...(config.masterKey === undefined
          ? {}
          : { masterKey: config.masterKey }),
        ...(config.warnFallbackMasterKey === undefined
          ? {}
          : { warnFallback: config.warnFallbackMasterKey }),
      }),
    ),
  );
  const roleService = new RoleService(appStore, config.dataRoot, roleAccess);
  const activity = new RoleActivityService(appStore, { now });
  // 状态流只广播变更主题与角色，前端据此增量重取。
  const feedEvents = new FeedEventHub(now);
  const unsubscribeActivityFeed = activity.subscribe((roleId) =>
    feedEvents.emit("role_activity", roleId),
  );
  const messageService = new MessageService(roleAccess, now);
  const messageAttachments = new MessageAttachmentService(roleAccess, now);
  // 模型解析同时服务运行时、影响报告与维护校验（283 R04）。
  const bindings = new ModelBindingResolver(appStore, roleAccess, credentials);  // 资源服务先于对话服务创建；唤醒回调在对话服务就绪后接入（R02）。
  let wakePendingWork: (roleId?: string) => void = () => undefined;
  // 记忆整理收尾后通知对话层确认停止（283 §4 R01）。
  let externalIdle: (roleId: string) => void = () => undefined;
  let isConversationRunning: (roleId: string) => boolean = () => false;
  // 记忆与对话执行的在途角色；资源服务再补上标注／规划已领取的调用（283 §13 R01）。
  let externalInflightRoleIds: (resourceId: string) => string[] = () => [];
  // 角色删除收尾期间拒绝该角色的新过场图任务（283 §14 R03）。
  let stopRoomRole: (id:string)=>void = () => {};
  let roomWork: (id:string)=>boolean = () => false;
  let roomBusy: (id:string)=>boolean = () => false;
  let isRoleDeleting: (roleId: string) => boolean = () => false;
  const externalRuntimes = new RoleExternalRuntimes(roleId =>
    !isRoleDeleting(roleId) && appStore.getRoleIndex(roleId)?.initStatus === "ready" && activity.gate.canStart(roleId));
  const unsubscribeRuntimes = activity.subscribe(roleId => {
    // stopping 期间已派发的工作仍需收尾，收到停机确认才释放常驻进程。
    if (activity.roleExists(roleId) && activity.view(roleId).state === "stopped") {
      void externalRuntimes.stopRole(roleId).catch(() => console.warn("EXTERNAL_RUNTIME_STOP_FAILED", roleId));
    }
  });
  // 全局 Embedding 选择在资源服务之后装配；资源影响与删除经闭包读取。
  let selectedEmbeddingResourceId: () => string | null = () => null;
  let clearEmbeddingSelection: (resourceId: string) => void = () => undefined;
  const resourceService = new ResourceService(appStore, roleAccess, {
    appRoot: config.appRoot,
    credentialResolver: credentials,
    bindings,
    now,
    // 模型维护按实际依赖暂停角色并等待后端确认停止（278 §2）。
    activityOf: (roleId) => {
      const view = activity.view(roleId);
      return { state: view.state, running: view.running };
    },
    pauseRoles: (roleIds, owner) => activity.pauseRoles(roleIds, options.maintenancePauseTimeoutMs, owner),
    isRoleDeleting: roleId => isRoleDeleting(roleId),
    wakePendingWork: (roleId) => wakePendingWork(roleId),
    externalInflightRoleIds: (resourceId) =>
      externalInflightRoleIds(resourceId),
    selectedEmbeddingResourceId: () => selectedEmbeddingResourceId(),
    clearEmbeddingSelection: (resourceId) =>
      clearEmbeddingSelection(resourceId),
  });
  // 维护期间拒绝先恢复活动再领取调用（283 R01）。
  const mediaMaintenance = new MediaMaintenance(appStore, roleAccess, activity, resourceService.pauseRoles);
  activity.setResumeGuard((roleId) => { resourceService.assertResumeAllowed(roleId); mediaMaintenance.assertResumeAllowed(roleId); });
  const appearanceService = new AppearanceService(roleAccess);
  const voiceServices = new GlobalVoiceService(appStore, { now });
  voiceServices.backfillFromRoles(roleAccess);
  mediaMaintenance.backfillBindings();
  const voiceService = new VoiceService(roleAccess, {
    now,
    voiceServices,
    mediaMaintenance,
  });
  const imageServices = new ImageServiceService(appStore, {
    credentialResolver: credentials,
    now,
  });
  const tokenUsage = new TokenUsageService(appStore, roleAccess, {
    now,
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    listLiveRoles: () =>
      roleService
        .listRoles()
        .filter((item) => item.status === "ready")
        .map((item) => ({
          roleId: item.roleId,
          displayName: item.displayName,
        })),
  });
  const onModelCallFinished = (event: import("../domain/token-usage.js").TokenUsageCallEvent) => {
    tokenUsage.recordCall(event);
  };
  const dailyOutfit = new DailyOutfitCoordinator({
    access: roleAccess, bindings, now, timeZone: options.timeZone,
    model: options.modelPortFactory ?? (binding =>
      new HttpModelAdapter(binding.config, credentials.boundValue(binding.resourceId, binding.config))),
    claim: (roleId, resourceId) => resourceService.claimModelCall(roleId, resourceId),
    candidates: () => appStore.listRoleIndexes().filter(role => role.initStatus === "ready").map(role => role.roleId),
    canStart: roleId => appStore.getRoleIndex(roleId)?.initStatus === "ready" &&
      !isRoleDeleting(roleId) && activity.gate.canStart(roleId),
    isChatRunning: roleId => isConversationRunning(roleId),
    changed: roleId => feedEvents.emit("role_state", roleId),
    idle: roleId => {
      externalIdle(roleId);
      wakePendingWork(roleId);
    },
    onModelCallFinished,
  });
  // Embedding 配置依赖资源维护与账本；放在两者就绪后创建，避免前向引用。
  const memoryEmbeddingSettings = new MemoryEmbeddingSettingsService({
    appStore,
    credentials,
    now,
    ...(options.embeddingPort === undefined
      ? {}
      : { overridePort: options.embeddingPort }),
    claimModelCall: (roleId, resourceId) =>
      resourceService.claimModelCall(roleId, resourceId),
    isUnderMaintenance: (resourceId) =>
      resourceService.isUnderMaintenance(resourceId),
    onModelCallFinished,
  });
  selectedEmbeddingResourceId = () => memoryEmbeddingSettings.activeResourceId();
  clearEmbeddingSelection = (resourceId) => {
    memoryEmbeddingSettings.clearResource(resourceId);
  };
  const sceneImageSettings = new SceneImageSettingsService(
    roleAccess,
    imageServices,
    {
      now,
      bindings,
      mediaMaintenance,
      appearance: appearanceService,
      appRoot: config.appRoot,
      credentialResolver: credentials,
      ...(options.modelPortFactory === undefined
        ? {}
        : { modelFactory: options.modelPortFactory }),
      maintenance: {
        isUnder: (resourceId) => resourceService.isUnderMaintenance(resourceId),
        wait: (resourceId, signal) =>
          resourceService.waitForMaintenanceEnd(resourceId, signal),
      },
      claim: {
        claim: (roleId, resourceId) =>
          resourceService.claimModelCall(roleId, resourceId),
      },
      onModelCallFinished,
    },
  );
  const memoryService = new MemoryQueryService(roleAccess, {
    now,
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    resolveEmbeddingPort: (roleId) => memoryEmbeddingSettings.resolvePort(roleId),
    ...(options.embeddingBatchSize === undefined
      ? {}
      : { embeddingBatchSize: options.embeddingBatchSize }),
    ...(options.onlineBackfillMaxBatches === undefined
      ? {}
      : { onlineBackfillMaxBatches: options.onlineBackfillMaxBatches }),
    ...(options.onlineBackfillBudgetMs === undefined
      ? {}
      : { onlineBackfillBudgetMs: options.onlineBackfillBudgetMs }),
    ...(options.embeddingQueryTimeoutMs === undefined
      ? {}
      : { embeddingQueryTimeoutMs: options.embeddingQueryTimeoutMs }),
    ...(options.embeddingBatchTimeoutMs === undefined
      ? {}
      : { embeddingBatchTimeoutMs: options.embeddingBatchTimeoutMs }),
    // 后台回填只在角色活动且不在删除收尾时运行（R3-11）。
    isRoleActive: (roleId) => activity.gate.canStart(roleId),
    isRoleDeleting: (roleId) => isRoleDeleting(roleId),
    // 取消后的回填真正结算（含停止中清理）再通知对话层确认停止。
    onBackfillIdle: (roleId) => externalIdle(roleId),
  });
  const modelService = new ModelService(appStore, config.appRoot, {
    now,
    credentialResolver: credentials,
    onModelCallFinished,
  });
  const autonomy: AutonomyService = new AutonomyService(roleAccess, {
    now, coplayWindowMs: options.coplayWindowMs,
    coplayActive: id => appStore.getRoleIndex(id)?.initStatus === "ready" && activity.gate.canStart(id),
    onCoplayDue: id => conversation.runDueAutonomy(id),
    onFeedChange: (topic, roleId) => feedEvents.emit(topic, roleId),
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
  });
  const memoryRuntime = options.disableMemoryRuntime
    ? null
    : new MemoryRuntime(
        appStore,
        roleAccess,
        bindings,
        config.appRoot,
        {
          now,
          credentialResolver: credentials,
          ...(options.timeZone === undefined
            ? {}
            : { timeZone: options.timeZone }),
          ...(options.memoryModelFactory === undefined
            ? {}
            : { modelFactory: options.memoryModelFactory }),
          ...(options.memoryWindowBaseMessages === undefined
            ? {}
            : { windowBaseMessages: options.memoryWindowBaseMessages }),
          ...(options.memoryTriggerStepMessages === undefined
            ? {}
            : { triggerStepMessages: options.memoryTriggerStepMessages }),
          ...(options.memoryIdleMs === undefined
            ? {}
            : { idleMs: options.memoryIdleMs }),
          // 维护窗口内暂缓后台记忆调用，结束后重新唤醒（283 R01/R02）。
          maintenance: (resourceId) =>
            resourceService.isUnderMaintenance(resourceId),
          onIdle: (roleId) => externalIdle(roleId),
          // 删除收尾期间不再接收新的记忆整理（283 §16）。
          isRoleDeleting: (roleId) => isRoleDeleting(roleId),
          onModelCallFinished,
          onFeedChange: (roleId) => feedEvents.emit("memory", roleId),
          onDrainCompleted: (event) => {
            conversation.batchDelivery.deliverForOrganizedWindows(
              event.roleId,
              event.organizedWindows,
            );
            // 仅用户对话窗口实际形成新记忆时安排反思（排除互聊独有批次的合成 idle 触发）；
            // 纯 24h 闲置兜底触发的记忆整理可立即反思，热聊整理则等待 10 分钟静默期。
            if (event.organizedWindows.length > 0) {
              const immediate =
                event.triggerKinds.length > 0 &&
                event.triggerKinds.every((kind) => kind === "idle");
              conversation.notifyMemoryFormed(event.roleId, { immediate });
            }
          },
        },
      );
  // 管理工具需要反向引用对话服务（任务查询与记忆触发），构造完成后再补上。
  const extensions = new ExtensionHost(config.appRoot, options.extensionTimeouts, autonomy.coplay);
  const engineeringPool = new EngineeringPool(appStore, resourceService, roleAccess);
  const engineeringTools = createEngineeringToolHost(appStore, roleAccess, autonomy,
    (roleId, taskId) => conversation.releaseTaskResources(roleId, taskId));
  const modelProxy = new PiModelProxy({
    parentOpen: engineeringTools.taskOpen,
    getResource: engineeringTools.getResource,
    claimModelCall: (...args) => resourceService.claimModelCall(...args),
    boundValue: (...args) => credentials.boundValue(...args),
    recordCall: event => tokenUsage.recordCall(event),
    verifiedRoute: (route, id, model) => withVerifiedRoute(appStore, credentials, route, id, model),
  }, (id, model, status, retryAfter) => {
    if (status === undefined || status === 401 || status === 402 || status === 403 || status === 429 || status >= 500) {
      engineeringPool.reportFailure(id, model, status === 429 ? retryAfter : null);
    }
  }, options.piModelProxyOptions);
  const toolProxy = new PiToolProxy(modelProxy, engineeringTools, config.appRoot);
  const managedEngineering = new ManagedEngineering(modelProxy, toolProxy, engineeringPool, extensions.work, () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("PI_HTTP_SERVER_UNAVAILABLE");
    return address.port;
  }, roleId => activity.view(roleId).state === "active",
  roleId => isAdminSeat(roleAccess.requireReady(roleId).builtinKey), roleAccess,
  () => appStore.listRoleIndexes().filter(r => r.initStatus === "ready" && isAdminSeat(r.builtinKey)).map(r => r.roleId),
  roleId => wakePendingWork(roleId), options.piLeaseMs);
  const adminServices: AdminToolServices = {
    proxy: networkProxySettings, engineering: engineeringPool,
    managedEngineering, extensions,
    roles: roleService,
    activity,
    messages: messageService,
    memory: memoryService,
    autonomy,
    resources: resourceService,
    modelServices: modelService,
    voiceServices,
    imageServices,
    voice: voiceService,
    sceneImageSettings,
    now,
  };
  const conversation = new ConversationService(
    appStore,
    roleAccess,
    bindings,
    memoryService,
    config.appRoot,
    {
      now,
      credentialResolver: credentials,
      ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
      ...(options.typingMs === undefined ? {} : { typingMs: options.typingMs }),
      ...(options.batchDelayMs === undefined ? {} : { batchDelayMs: options.batchDelayMs }),
      ...(options.autoRecallLimit === undefined
        ? {}
        : { autoRecallLimit: options.autoRecallLimit }),
      ...(options.createTurnEngine ? { createTurnEngine: options.createTurnEngine } : {}),
      ...(options.maxToolRounds === undefined
        ? {}
        : { maxToolRounds: options.maxToolRounds }),
      ...(options.toolForegroundWaitMs === undefined
        ? {}
        : { toolForegroundWaitMs: options.toolForegroundWaitMs }),
      ...(options.modelPortFactory === undefined
        ? {}
        : { modelPortFactory: options.modelPortFactory }),
      ...(options.windowCycle === undefined
        ? {}
        : { windowCycle: options.windowCycle }),
      ...(options.windowSummaryCompactor === undefined
        ? {}
        : { windowSummaryCompactor: options.windowSummaryCompactor }),
      ...(options.autonomyReflection === undefined
        ? {}
        : { autonomyReflection: options.autonomyReflection }),
      memoryRuntime,
      autonomy,
      activity: activity.gate,
      // 维护中的模型服务暂缓新执行与调用领取（283 R01）。
      isResourceUnderMaintenance: (resourceId) =>
        resourceService.isUnderMaintenance(resourceId),
      // 后台句段标注等待维护结束后重新解析配置（278 §2.1）。
      waitForMaintenanceEnd: (resourceId, signal) =>
        resourceService.waitForMaintenanceEnd(resourceId, signal),
      // 后台记忆整理与 Embedding 回填都在途时，对话节点暂停与收尾都不能先确认停止（283 §5 R01 / R3-11）。
      hasExternalWork: (roleId) =>
        roomWork(roleId) || dailyOutfit.isBusy(roleId) ||
        (memoryRuntime?.isBusy(roleId) ?? false) ||
        memoryService.isBackfilling(roleId),
      isPreparingOutfit: roleId => dailyOutfit.isPreparing(roleId) || roomBusy(roleId),
      // 后台句段标注的调用领取（283 §13 R01）。
      claimModelCall: (roleId, resourceId) =>
        resourceService.claimModelCall(roleId, resourceId),
      // 预置默认助手的内部管理工具直接复用应用服务（DL-159）。
      adminServices,
      onModelCallFinished,
      onFeedChange: (topic, roleId) => feedEvents.emit(topic, roleId),
      resolveVoiceRuntime: (settings) => {
        if (!settings.serviceId) {
          return {
            protocol: settings.protocol,
            enabled: settings.enabled,
            ttsEngine: settings.ttsEngine,
          };
        }
        const linked = voiceServices.findRecord(settings.serviceId);
        if (linked === null || !linked.enabled) {
          return {
            protocol: settings.protocol,
            enabled: false,
            ttsEngine: null,
          };
        }
        return {
          protocol: linked.config.protocol,
          enabled: settings.enabled,
          ttsEngine: settings.ttsEngine ?? linked.config.defaultEngine ?? null,
        };
      },
    },
  );
  adminServices.conversation = {
    listTasks: (roleId) => conversation.listTasks(roleId),
    getTask: (roleId, taskId) => conversation.getTask(roleId, taskId),
    runMemoryPending: (roleId) => conversation.runMemoryPending(roleId),
  };
  // DL-232：执行装配用户消息时按附件标识读取本轮图片。
  conversation.setAttachmentService(messageAttachments);
  // 互聊开始、每轮发言与收尾都广播 exchange 主题（会话服务内部构造，装配后注入）。
  conversation.exchanges.setFeedChangeListener((roleId) =>
    feedEvents.emit("exchange", roleId),
  );
  // 首句合成遇到后台正在进行的句段情绪标注时短暂等待其落库，不抢在无情绪状态下先发合成。
  voiceService.setAnnotationWaiter((messageId, timeoutMs, signal) =>
    conversation.awaitMessageAnnotation(messageId, timeoutMs, signal),
  );
  // 模型恢复或维护结束后重新检查已有待处理窗口与任务续行（283 R02）。
  wakePendingWork = (roleId) => conversation.wakePendingWork(roleId);
  externalInflightRoleIds = (resourceId) =>
    [...new Set([
      ...(memoryRuntime?.inflightRoleIds(resourceId) ?? []),
      ...conversation.inflightRoleIds(resourceId),
      ...memoryService.inflightRoleIds(resourceId),
    ])].sort();
  externalIdle = (roleId) => conversation.notifyExternalIdle(roleId);
  isConversationRunning = roleId => conversation.isRunning(roleId) || roomBusy(roleId);
  activity.attachRuntime({
    // 后台记忆整理与 Embedding 回填也属于角色在途工作：停止确认与维护等待都要计入（283 §4 R01）。
    isRunning: (roleId) =>
      roomWork(roleId) || conversation.isRunning(roleId) ||
      conversation.isStageVerificationBusy(roleId) ||
      dailyOutfit.isBusy(roleId) ||
      (memoryRuntime?.isBusy(roleId) ?? false) ||
      memoryService.isBackfilling(roleId),
    // 恢复后把停止时暂停的原任务链与到期待办接回调度（RA-R02）。
    stopExchanges: (roleId) => {
      stopRoomRole(roleId);
      conversation.cancelRoleStageVerifications(roleId);
      autonomy.coplay.discard(batch => batch.roleId === roleId);
      void managedEngineering.stop(roleId).catch(error => console.warn("PI_STOP_FAILED", roleId, error));
      conversation.exchanges.stop(roleId);
      // 礼貌停止后台回填：这里只中止，停止确认等任务结算后的 onBackfillIdle。
      memoryService.cancelBackgroundBackfill(roleId);
      void dailyOutfit.cancel(roleId);
    },
    resumeWork: (roleId) => {
      dailyOutfit.request(roleId);
      conversation.rescheduleAfterStop(roleId);
    },
  });
  const configuredSceneGenerator = new ConfiguredSceneImageGenerator({
    source: sceneImageSettings.source,
  });
  const sceneImages = new SceneImageService(appStore, roleAccess, config.dataRoot, {
    captureImageService: roleId => {
      const config = configuredSceneGenerator.lock(roleId);
      if (!config?.settings || !sceneImageSettings.source.findServiceRecord(config.settings.serviceId)?.enabled) return null;
      return config;
    },
    now,
    mediaMaintenance,
    planner:
      options.sceneImagePlanner ??
      new ModelSceneImagePlanner(roleAccess, bindings, {
        appRoot: config.appRoot,
        now,
        credentialResolver: credentials,
        ...(options.timeZone === undefined
          ? {}
          : { timeZone: options.timeZone }),
        ...(options.modelPortFactory === undefined
          ? {}
          : { modelFactory: options.modelPortFactory }),
        // 过场图规划等待维护结束并按已保存配置重新解析（278 §2.1）。
        maintenance: {
          isUnder: (resourceId) =>
            resourceService.isUnderMaintenance(resourceId),
          wait: (resourceId, signal) =>
            resourceService.waitForMaintenanceEnd(resourceId, signal),
        },
        // 规划的调用领取与维护检查同步完成（283 §13 R01）。
        claim: {
          claim: (roleId, resourceId) =>
            resourceService.claimModelCall(roleId, resourceId),
        },
        onModelCallFinished,
        fallback: new FixedSceneImagePlanner(),
      }),
    generator: options.sceneImageGenerator ?? configuredSceneGenerator,
    ...(options.sceneImageGenerationTimeoutMs === undefined
      ? {}
      : { generationTimeoutMs: options.sceneImageGenerationTimeoutMs }),
    ...(options.sceneImageInspector === undefined
      ? {}
      : { imageInspector: options.sceneImageInspector }),
    isRoleDeleting: (roleId) => isRoleDeleting(roleId),
  });
  // 参考图热替换时等待过场图任务收尾再清理旧文件；此处接线避免构造期循环依赖。
  sceneImageSettings.setWhenSceneImagesIdle((roleId) => sceneImages.waitForIdle(roleId));
  conversation.setSceneImageService(sceneImages);
  const roleDeletion = new RoleDeletionService(
    appStore,
    roleAccess,
    createRoleDeletionRuntime({ externalRuntimes, managedEngineering, dailyOutfit, sceneImages, conversation, memoryService, memoryRuntime, resourceService }),
    config.dataRoot,
    { now, waitMs: options.roleDeletionWaitMs ?? 15_000 },
  );
  isRoleDeleting = (roleId) => roleDeletion.isDeleting(roleId);
  autonomy.setWakeListener((roleId) => conversation.refreshWakeTimer(roleId));
  autonomy.setProactiveMessageListener(notice => {
    if (notice.channel === "scene") conversation.queueSegmentAnnotation(notice);
  });
  const roleWorkspace = new RoleWorkspaceService({ dataRoot: config.dataRoot, roleAccess });
  const roleTransfer = new RoleTransferHttpService({
    config, appStore, roleAccess, activity, feedEvents,
    cancelRoleStageVerifications: roleId => conversation.cancelRoleStageVerifications(roleId),
  });
  adminServices.roleTransfer = roleTransfer;
  const roleCards = new RoleCardService({
    appStore,
    appRoot: config.appRoot,
    roles: roleService,
    roleTransfer,
    credentials,
    ...(options.modelPortFactory === undefined ? {} : { modelPortFactory: options.modelPortFactory }),
    isUnderMaintenance: (resourceId) => resourceService.isUnderMaintenance(resourceId),
    claimModelCall: (roleId, resourceId) => resourceService.claimModelCall(roleId, resourceId),
    now,
    onModelCallFinished,
    onFeedChange: (topic, roleId) => feedEvents.emit(topic, roleId),
  });
  const roomModel = createRoomModel({ access:roleAccess, bindings, model:options.modelPortFactory ?? (binding =>
    new HttpModelAdapter(binding.config,credentials.boundValue(binding.resourceId, binding.config))),
    claim:(id,resource)=>resourceService.claimModelCall(id,resource), record:event=>tokenUsage.recordCall(event) });
  const rooms = new GroupRooms({
    index:appStore.db, root:config.dataRoot,
    scenes:new RoomSceneGenerator({access:roleAccess,maintenance:mediaMaintenance,generator:options.sceneImageGenerator??configuredSceneGenerator,
      capture:id=>{const snapshot=configuredSceneGenerator.lock(id);return snapshot?.settings&&sceneImageSettings.source.findServiceRecord(snapshot.settings.serviceId)?.enabled?snapshot:null;}}),
    seat(id) {
      const role=roleService.getRole(id);
      const outfitId=roleService.getState(id).state.outfitId;
      const outfits=appearanceService.list(id).items;
      const outfit=outfits.find(item=>item.outfitId===outfitId)??outfits[0];
      const {progression,roleAttire}=conversation.getWindowSceneState(id,role.defaultWindowId).state;
      const stageId=progression?.currentStageId??null;
      return {roleId:id,name:role.displayName,present:true,attire:roleAttire,stageId,homeAssetId:outfit?.home?.assetId??null,stageLocked:progression?.stageLocked??false,outfitId:outfit?.outfitId??null,assetId:outfit?.sprites[0]?.assetId??outfit?.home?.assetId??null};
    },
    exists:id=>appStore.getRoleIndex(id)?.initStatus==="ready"&&!isRoleDeleting(id),
    available:id=>appStore.getRoleIndex(id)?.initStatus==="ready"&&!isRoleDeleting(id)&&activity.gate.canStart(id),
    busy:id=>conversation.isRunning(id)||dailyOutfit.isPreparing(id),
    idle:id=>{externalIdle(id);wakePendingWork(id);},
    taskReady: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).roomReadiness(anchor)),
    taskInvalidated: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).suspendRoomTask(anchor)),
    enrich(input){return enrichRoomActor(input,roleAccess,(system,content)=>roomModel(input.seat.roleId,system,content,512,input.signal));},
    async actor(input){
      const { roleId } = input.seat;
      const player = input.history.at(-1), previous = input.history.at(-2);
      if (!input.pendingTask && player?.kind === "user" && player.turnId === input.turn.replyToTurnId &&
          previous?.speakerRoleId === roleId && player.replyToTurnId === previous.turnId &&
          input.turn.witnesses.every(id => previous.witnesses.includes(id))) {
        const source = roleAccess.withStore(roleId, storage =>
          new TaskLifecycle(storage, roleId).roomSource(input.roomId, previous.turnId, previous.revision));
        if (source?.status === "paused" && (source.waitReason === "AWAITING_USER_INPUT" || source.waitReason === "CIRCUIT_BREAKER")) {
          input.pendingTask = source.anchor;
          input.playerReply = true;
        }
      }
      const binding=(input.pendingTask && bindings.resolveChatForTask(roleId,input.pendingTask.taskId)) ?? bindings.resolveChat(roleId);
      const claim=resourceService.claimModelCall(input.seat.roleId,binding.resourceId);
      if(!claim.admitted)throw new AppError(409,"ROOM_MODEL_BUSY","模型正在维护");
      try{return await conversation.runRoomActor(input);}finally{claim.release();}
    },
    recovered(turn,roomId){
      const id=turn.speakerRoleId;
      if(!id||appStore.getRoleIndex(id)?.initStatus!=="ready")return null;
      return roleAccess.withStore(id,s=>{
        s.business.db.prepare("UPDATE executions SET status='failed',updated_at=? WHERE room_turn_id=? AND room_turn_revision=? AND status IN ('running','paused')")
          .run(now().toISOString(),turn.turnId,turn.revision);
        const source = new TaskLifecycle(s, id).roomSource(roomId, turn.turnId, turn.revision);
        if (source?.status === "active" && source.executionStatus === "failed") {
          return { text: "", directives: [], pendingTask: source.anchor };
        }
        const row=s.business.db.prepare(`SELECT room_result_json AS result FROM executions
          WHERE room_id=? AND room_turn_id=? AND room_turn_revision=? AND status='completed' ORDER BY rowid DESC LIMIT 1`)
          .get(roomId,turn.turnId,turn.revision) as {result:string}|undefined;
        return row?.result?JSON.parse(row.result):null;
      });
    },
    validateDirector:binding=>{bindings.resolveDirector(binding.resourceId,binding.modelName);},
    async direct(director,seats,present,history,remaining,signal){
      const modelOwner=director?seats[0]?.roleId:appStore.listRoleIndexes().find(r=>r.initStatus==="ready"&&!isRoleDeleting(r.roleId)&&bindings.hasChatBinding(r.roleId))?.roleId;
      if(!modelOwner)return {roleId:seats[0]!.roleId};
      const instruction = [
        '你是群聊导演。只返回一个 JSON 对象，从发言、环境旁白和交还玩家中选一项。',
        '发言：{"nextSpeakerRoleId":"候选编号","addressedTo":["受话人编号"],"replyToTurnId":"接续的发言编号","beatIntent":"一句简短意图"}。',
        '发言人从 seats 选。优先让被问到的人接话。受话人从 present 选，可含上一位发言人，玩家用 player，面向全场用 []。',
        '接续 history 中实际回应的那一棒。只描述场控意图，台词与动作留给角色自己决定。',
        '环境旁白：{"publicCue":"简短环境旁白"}。轮到玩家回应或需要留白时：{"yieldToPlayer":true}。',
      ].join("\n");
      const output = await roomModel(modelOwner, instruction, JSON.stringify({
        seats: seats.map(({roleId,name}) => ({roleId,name})),
        present: present.map(({roleId,name}) => ({roleId,name})),
        remaining, scene:history.at(-1)?.afterLedger??history.at(-1)?.before?.ledger,
        history: history.map(t => ({
          turnId: t.turnId, speaker: t.name, speakerRoleId: t.kind === "user" ? "player" : t.speakerRoleId,
          addressedTo: t.addressedTo, replyToTurnId: t.replyToTurnId, content: t.content,
        })),
      }), 256, signal, director ?? undefined);
      const result=JSON.parse(output);
      if(result.yieldToPlayer===true)return {yield:true};
      if(typeof result.publicCue==="string"&&result.publicCue.trim())return {cue:result.publicCue.trim().slice(0,500)};
      const speaker = seats.find(s => s.roleId === result.nextSpeakerRoleId);
      if (!speaker) return {roleId:seats[0]!.roleId};
      return {
        roleId: speaker.roleId,
        ...(typeof result.beatIntent === "string" && {beatIntent: result.beatIntent.slice(0,240)}),
        ...(typeof result.replyToTurnId === "string" && {replyToTurnId: result.replyToTurnId}),
        ...(Array.isArray(result.addressedTo) && {
          addressedTo: result.addressedTo.filter((id:unknown) => typeof id === "string"),
        }),
      };
    },
    remember(id,room,turn){
      roleAccess.withStore(id,storage=>{
        const db=storage.business.db;
        db.transaction(()=>{
          db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(turnId) DO NOTHING")
            .run(turn.turnId,room.roomId,room.name,turn.revision,turn.seq,turn.speakerRoleId,turn.name,turn.content,turn.createdAt);
          upsertEvidence(db,{roleId:id,sourceKind:"group_turn",sourceId:turn.turnId,windowId:null,taskId:null,executionId:null,
            sourceStatus:"completed",occurredAt:turn.createdAt,localDate:localDateFromIso(turn.createdAt,options.timeZone)});
        })();
      });
      memoryRuntime?.kick(id);
    },
  });
  roomWork=id=>rooms.hasWork(id);
  conversation.setRoomTaskScheduler((roleId, canRun) => rooms.resumeTask(roleId, canRun));
  roomBusy=id=>rooms.isRunning(id);
  stopRoomRole=id=>rooms.stopRole(id);
  const services: ApiServices = {
    rooms,
    roles: roleService,
    roleCards,
    messages: messageService,
    resources: resourceService,
    memory: memoryService,
    memoryEmbeddingSettings,
    networkProxySettings,
    modelServices: modelService,
    conversation,
    autonomy,
    appearance: appearanceService,
    attachments: messageAttachments,
    voice: voiceService,
    voiceServices,
    sceneImages,
    imageServices,
    sceneImageSettings,
    activity,
    roleDeletion,
    roleWorkspace,
    roleTransfer,
    mediaMaintenance,
    tokenUsage,
    managedEngineering, pi: managedEngineering, modelProxy, toolProxy, engineeringPool,
    extensions,
    feedEvents,
  };
  const server = createHttpServer({
    version: "0.1.0",
    services,
    hostToken: config.hostToken,
    allowedOrigins: config.allowedOrigins,
  });

  const imageSweep = setInterval(sweepToolImages, 60 * 60 * 1000, config.dataRoot);
  imageSweep.unref();
  let closing: Promise<void> | undefined;
  const closeRuntime = (): Promise<void> => closing ??= (async () => {
    clearInterval(imageSweep);
    unsubscribeRuntimes();
    try {
      // 先收干后台 Embedding 回填，再让上层关闭角色存储（避免写已关闭的库）。
      const resourcesStopped = Promise.allSettled([rooms.close(), externalRuntimes.close()]);
      const memoryStopped = await Promise.allSettled([memoryService.close()]);
      const stopped = await Promise.allSettled([
        managedEngineering.close(),
        conversation.close(),
        dailyOutfit.close(),
        roleCards.close(),
      ]);
      const resources = await resourcesStopped;
      await toolProxy.drain();
      if (server.listening) await closeServer(server);
      for (const result of [...memoryStopped, ...resources, ...stopped]) if (result.status === "rejected") throw result.reason;
    } finally {
      try { unsubscribeActivityFeed(); }
      finally { try { await sceneImages.close(); await sceneImageSettings.close(); }
      finally { try { await extensions.close(); } finally { void outboundNetwork.close(); } } }
    }
  })();
  registerStartupStop(closeRuntime);
  sweepToolImages(config.dataRoot);
  dailyOutfit.start();
  memoryRuntime?.recoverOnStartup();
  conversation.recoverOnStartup();
  rooms.recover();
  // 中断调用收敛后再一次性回填历史 Token 账本，避免重复统计或漏计已结算调用（DL-183）。
  tokenUsage.backfillOnce();
  // 执行记录恢复后再核对持久化的停止请求：已无在途执行或后台工具的
  // stopping 记录自动收敛为 stopped，避免重启后卡在正在停止（RA-R05）。
  activity.reconcileStartup();
  // 完成上一次删除中断留下的角色绑定清理（RP-R05）。
  resourceService.reconcilePendingDeletions();
  sceneImages.recoverOnStartup();
  roleDeletion.reconcilePendingDeletions();
  if (options.disablePresetAssistant !== true) {
    const seat = ensurePresetAssistant({
      appStore,
      roleService,
      appearance: appearanceService,
      presetAssetsDir: config.presetAssetsDir,
      now,
    });
    resourceService.ensureManagedPi(seat.roleId);
    ensureOfficialSkill(appStore, roleAccess, seat.roleId);
  }
  conversation.batchDelivery.recover();
  extensions.restore();
  return { config, appStore, roleAccess, services, conversation, externalRuntimes, server, close: closeRuntime };

}

export function listen(
  server: http.Server,
  port: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        resolve(address.port);
        return;
      }
      reject(new Error("SERVER_ADDRESS_UNAVAILABLE"));
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections?.();
  });
}
