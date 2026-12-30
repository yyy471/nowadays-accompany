import { ManagedBrowser, type BrowserFixture } from "../application/resources/managed-browser.js";
import type http from "node:http";
import { createRoomHandlers } from "../application/conversation/room-handlers.js";
import { GroupRooms } from "../application/conversation/group-rooms.js";
import { RoomSceneGenerator } from "../application/media/room-scenes.js";
import { createRoomModel } from "../application/conversation/room-model.js";
import { ExtensionHost } from "../application/extensions/extension-host.js";
import { ConversationService } from "../application/conversation/conversation-service.js";
import type { SceneExtractionOptions } from "../application/conversation/scene-extraction-service.js";
import type { ChatModelPortFactory } from "../application/conversation/turn-model.js";
import { AutonomyService } from "../application/conversation/autonomy-service.js";
import { FeedEventHub } from "../application/conversation/feed-events.js";
import { AutonomyQueue } from "../application/conversation/autonomy-queue.js";
import { DailyOutfitCoordinator } from "../application/conversation/daily-outfit-coordinator.js";
import { ConversationStreamWake } from "../application/conversation/conversation-stream-wake.js";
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
  recoverDiariesOnStartup,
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
import { SceneVisualLibrary } from "../application/media/scene-visuals.js";
import { ModelDirectory } from "../application/resources/model-directory.js";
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
} from "../model/outbound-network.js";
import { ensurePresetAssistant } from "../application/role/preset-assistant.js";
import { ensureOfficialSkill } from "../skills/official-skill.js";
import type { AdminToolServices } from "../application/role/admin-services.js";
import { AdminDelegation } from "../application/role/admin-delegation.js";
import { PcPermissions } from "../application/pc/pc-permissions.js";
import { pcToolsForWindow } from "../application/pc/pc-tools.js";
import { createDiagnosticsTool } from "../application/role/admin-diagnostics.js";
import { createMediaTool } from "../application/role/admin-media.js";
import { createRoomsTool } from "../application/role/admin-rooms.js";
import { createStoriesTool } from "../application/role/admin-stories.js";
import { createWorkspaceTool } from "../application/role/admin-workspace.js";
import { hasAdminConfirmation, isDesktopAdminTurn } from "../storage/conversation/admin-confirmation.js";
import {
  SceneImageService,
  type SceneImageServiceOptions,
} from "../application/media/scene-image-service.js";
import { createHttpServer } from "../http/server.js";
import type { ApiServices } from "../http/api-services.js";
import { StoryPainter, type StoryImageGenerator } from "../application/story/painter.js";
import { storyImageGenerator } from "../application/story/image-dispatch.js";
import { StoryModels } from "../application/story/model-runner.js";
import { StorySourceLibrary, type StorySources } from "../application/story/research.js";
import { StoryNarrator } from "../application/story/narrator.js";
import { StoryLibrary } from "../storage/story/story-library.js";
import { StoryCalls } from "../storage/story/story-calls.js";
import { StoryService } from "../application/story/story-service.js";
import { AppStore } from "../storage/core/app-store.js";
import { SecretStore } from "../storage/core/secret-store.js";
import { SecretCipher } from "../security/secret-cipher.js";
import { mobileAccess } from "../application/mobile/mobile-access.js";
import { MobileChats } from "../application/mobile/mobile-chats.js";
import { MobileRooms } from "../application/mobile/mobile-rooms.js";
import { MobileDevices } from "../application/mobile/mobile-devices.js";
import { MobileServer } from "../http/mobile-server.js";
import { MobileStore } from "../storage/core/mobile-store.js";
import { MobileLiveStore } from "../storage/core/mobile-live-store.js";
import { MobileLiveSettings } from "../application/mobile/mobile-live-settings.js";
import { MobileCalls } from "../application/mobile/mobile-calls.js";
import { OpenAiLiveTransport } from "../model/mobile-live-transport.js";
import { FixedSceneImagePlanner } from "../scene/fixed-planner.js";
import { ConfiguredSceneImageGenerator } from "../scene/comfyui-generator.js";
import { ModelSceneImagePlanner } from "../application/media/scene-plan-runner.js";
import type { BackendConfig } from "./config.js";
import { checkAppDatabaseFiles, lockInstallation } from "../storage/core/installation-lock.js";
import { recoverRoleTransfer } from "../application/transfer/role-transfer-publication.js";

export interface BackendAppOptions {
  desktopPc?: boolean;
  desktopAway?: () => boolean | undefined;
  piLeaseMs?: number;
  coplayWindowMs?: number;
  extensionTimeouts?: { initMs: number; callMs: number };
  batchDelayMs?: number;
  now?: () => Date;
  timeZone?: string;
  typingMs?: number;
  outfitWaitClock?: import("../application/conversation/daily-outfit-coordinator.js").OutfitWaitClock;
  autoRecallLimit?: number;
  maxToolRounds?: number;
  createTurnEngine?: import("../application/conversation/turn-engine.js").TurnEngineFactory;
  toolForegroundWaitMs?: number;
  modelPortFactory?: ChatModelPortFactory;
  storyImageGenerator?: StoryImageGenerator;
  storySources?: StorySources;
  /** 仅宿主显式指定模型和授权角色后才启用现场提取试验。 */
  sceneExtraction?: SceneExtractionOptions;
  /** 高门槛或回退流转在宿主通过后可额外核查一次反证，默认开启。 */
  stageCounterCheck?: boolean;
  memoryModelFactory?: MemoryModelFactory;
  memoryWindowBaseMessages?: number;
  memoryTriggerStepMessages?: number;
  memoryIdleMs?: number;
  memoryRoomMergeMs?: number;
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
  browserFixture?: BrowserFixture;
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
    const streamWake = new ConversationStreamWake();
    roleAccess = new RoleAccess(appStore, config.dataRoot, streamWake);
    const app = assembleBackendApp(config, appStore, options, roleAccess, streamWake, stop => { stopStartup = stop; });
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
  config: BackendConfig, appStore: AppStore, options: BackendAppOptions, roleAccess: RoleAccess,
  streamWake: ConversationStreamWake, registerStartupStop: (stop: () => Promise<void>) => void,
): BackendApp {
  const now = options.now ?? (() => new Date());
  // 出站网络：策略持久化在 app_meta，每个应用单独持有分派器；模型请求经它决定直连或代理。
  const outboundNetwork = options.outboundNetwork ?? new OutboundNetwork({
    ...(options.readSystemProxy === undefined
      ? {}
      : { readSystemProxy: options.readSystemProxy }),
  });
  registerStartupStop(() => outboundNetwork.close());
  const networkProxySettings = new NetworkProxySettingsService({
    appStore,
    network: outboundNetwork,
    ...(options.readSystemProxy === undefined
      ? {}
      : { probeSystemProxy: options.readSystemProxy }),
  });
  const cipher = new SecretCipher(config.appRoot, {
    ...(config.masterKey === undefined ? {} : { masterKey: config.masterKey }),
    ...(config.warnFallbackMasterKey === undefined ? {} : { warnFallback: config.warnFallbackMasterKey }),
  });
  const credentials = new CredentialResolver(config.appRoot, new SecretStore(appStore.db, cipher));
  const roleService = new RoleService(appStore, config.dataRoot, roleAccess, now, options.timeZone);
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
  const voiceServices = new GlobalVoiceService(appStore, { now, outbound: outboundNetwork });
  voiceServices.backfillFromRoles(roleAccess);
  mediaMaintenance.backfillBindings();
  const voiceService = new VoiceService(roleAccess, {
    outbound: outboundNetwork,
    now,
    voiceServices,
    mediaMaintenance,
  });
  const modelDirectory = new ModelDirectory(appStore, credentials);
  const imageServices = new ImageServiceService(appStore, {
    outbound: outboundNetwork,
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
  const modelPortFactory: ChatModelPortFactory = options.modelPortFactory ?? (binding =>
    new HttpModelAdapter(binding.config, credentials.boundValue(binding.resourceId, binding.config), {outbound: outboundNetwork}));
  const autonomyQueue = new AutonomyQueue(() => now().getTime());
  const dailyOutfit = new DailyOutfitCoordinator({
    autonomyQueue,
    ...(options.outfitWaitClock && { waitClock: options.outfitWaitClock }),
    access: roleAccess, bindings, now, timeZone: options.timeZone,
    model: modelPortFactory,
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
    outbound: outboundNetwork,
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
  const sceneVisuals = new SceneVisualLibrary(modelDirectory, roleAccess);
  const sceneImageSettings = new SceneImageSettingsService(
    roleAccess,
    imageServices,
    {
      visuals: sceneVisuals,
      now,
      bindings,
      mediaMaintenance,
      appearance: appearanceService,
      outbound: outboundNetwork,
      appRoot: config.appRoot,
      credentialResolver: credentials,
      modelFactory: modelPortFactory,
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
    onInvalidation: roleId => memoryRuntime?.kick(roleId),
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
    outbound: outboundNetwork,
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
          outbound: outboundNetwork,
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
          ...(options.memoryRoomMergeMs === undefined ? {} : { roomMergeMs: options.memoryRoomMergeMs }),
          canOrganizeRooms: roleId => activity.gate.canStart(roleId),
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
            if (event.hasDirectInput) {
              const immediate =
                event.triggerKinds.length > 0 &&
                event.triggerKinds.every((kind) => kind === "idle");
              for (const formation of event.formations) conversation.notifyMemoryFormed(event.roleId, { immediate,...formation });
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
  }, { ...options.piModelProxyOptions, outbound: outboundNetwork });
  const toolProxy = new PiToolProxy(modelProxy, engineeringTools, config.appRoot, outboundNetwork);
  const managedEngineering = new ManagedEngineering(modelProxy, toolProxy, engineeringPool, extensions.work, () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("PI_HTTP_SERVER_UNAVAILABLE");
    return address.port;
  }, roleId => activity.view(roleId).state === "active",
  roleId => isAdminSeat(roleAccess.requireReady(roleId).builtinKey), roleAccess,
  () => appStore.listRoleIndexes().filter(r => r.initStatus === "ready" && isAdminSeat(r.builtinKey)).map(r => r.roleId),
  roleId => wakePendingWork(roleId), options.piLeaseMs);
  const browser = new ManagedBrowser(appStore, roleAccess, externalRuntimes, config.dataRoot, outboundNetwork, options.browserFixture);
  const pc = config.hostToken && options.desktopPc ? new PcPermissions({ appStore, roleAccess, config, now }) : undefined;
  const desktopRequest: NonNullable<AdminToolServices["desktopRequest"]> = request =>
    roleAccess.withStore(request.roleId, ({ business }) => isDesktopAdminTurn(business.db, request));
  const adminServices: AdminToolServices = {
    desktopRequest,
    ...(pc && { pcTools: { forWindow: (roleId, windowId) => pcToolsForWindow(pc, config.appRoot, roleId, windowId) } }),
    proxy: networkProxySettings, engineering: engineeringPool,
    managedEngineering, browser, extensions,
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
      outbound: outboundNetwork,
      ...(options.modelPortFactory === undefined ? {} : { modelPortFactory: options.modelPortFactory }),
      ...(options.stageCounterCheck === undefined ? {} : { stageCounterCheck: options.stageCounterCheck }),
      ...(options.sceneExtraction === undefined ? {} : { sceneExtraction: options.sceneExtraction }),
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
      streamWake,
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
      foregroundGuards: {
        autonomyQueue,
        isRoomBusy: roleId => roomBusy(roleId),
        isRoleDeleting: roleId => isRoleDeleting(roleId),
        outfitPreparation: dailyOutfit,
      },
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
      conversation.closeStreams(roleId);
      conversation.cancelRoleStageVerifications(roleId);
      conversation.cancelRoleSceneExtraction(roleId);
      autonomy.coplay.discard(batch => batch.roleId === roleId);
      void managedEngineering.stop(roleId).catch(error => console.warn("PI_STOP_FAILED", roleId, error));
      conversation.exchanges.stop(roleId);
      // 礼貌停止后台回填：这里只中止，停止确认等任务结算后的 onBackfillIdle。
      memoryService.cancelBackgroundBackfill(roleId);
      void dailyOutfit.cancel(roleId);
    },
    resumeWork: (roleId) => {
      dailyOutfit.request(roleId);
      memoryRuntime?.kick(roleId);
      conversation.rescheduleAfterStop(roleId);
    },
  });
  const configuredSceneGenerator = new ConfiguredSceneImageGenerator({
    visuals: sceneVisuals,
    outbound: outboundNetwork,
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
        visualDirector: () => {
          const model = modelDirectory.director();
          return model && bindings.resolveDirector(model.resourceId, model.modelName);
        },
        appRoot: config.appRoot,
        now,
        credentialResolver: credentials,
        ...(options.timeZone === undefined
          ? {}
          : { timeZone: options.timeZone }),
        modelFactory: modelPortFactory,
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
    { now, waitMs: options.roleDeletionWaitMs ?? 15_000, beforeDiscard: (id, storage) => tokenUsage.handoff(id, storage.business.db) },
  );
  isRoleDeleting = (roleId) => roleDeletion.isDeleting(roleId);
  autonomy.setWakeListener((roleId) => conversation.refreshWakeTimer(roleId));
  autonomy.setProactiveMessageListener(notice => {
    if (notice.channel === "scene") conversation.queueSegmentAnnotation(notice);
  });
  const roleWorkspace = new RoleWorkspaceService({ dataRoot: config.dataRoot, roleAccess });
  const roleTransfer = new RoleTransferHttpService({
    config, appStore, roleAccess, activity, feedEvents,
    beforeDiscard: (id, storage) => tokenUsage.handoff(id, storage.business.db),
    cancelRoleStageVerifications: roleId => conversation.cancelRoleStageVerifications(roleId),
  });
  adminServices.roleTransfer = roleTransfer;
  const roleCards = new RoleCardService({
    appStore,
    appRoot: config.appRoot,
    roles: roleService,
    roleTransfer,
    credentials,
    modelPortFactory,
    isUnderMaintenance: (resourceId) => resourceService.isUnderMaintenance(resourceId),
    claimModelCall: (roleId, resourceId) => resourceService.claimModelCall(roleId, resourceId),
    now,
    onModelCallFinished,
    onFeedChange: (topic, roleId) => feedEvents.emit(topic, roleId),
  });
  const roomModel = createRoomModel({ access:roleAccess, bindings, model: modelPortFactory,
    claim:(id,resource)=>resourceService.claimModelCall(id,resource), record:event=>tokenUsage.recordCall(event) });
  const rooms = new GroupRooms({
    index:appStore.db, root:config.dataRoot,
    scenes:new RoomSceneGenerator({access:roleAccess,maintenance:mediaMaintenance,generator:options.sceneImageGenerator??configuredSceneGenerator,
      capture:id=>{const snapshot=configuredSceneGenerator.lock(id);return snapshot?.settings&&sceneImageSettings.source.findServiceRecord(snapshot.settings.serviceId)?.enabled?snapshot:null;}}),
    observeActivity: listener => activity.subscribe(listener),
    ...createRoomHandlers({
      roleService, appearanceService, conversation, roleAccess, bindings, resourceService, roomModel,
      checkCredential: binding => {
        if (options.modelPortFactory === undefined) credentials.boundValue(binding.resourceId, binding.config);
      },
      exists: id => appStore.getRoleIndex(id)?.initStatus === "ready" && !isRoleDeleting(id),
      canStart: id => activity.gate.canStart(id), outfitPreparation: dailyOutfit,
      kickMemory: id => memoryRuntime?.kick(id), externalIdle, wakePendingWork, now, timeZone: options.timeZone,
    }),
  });
  roomWork=id=>rooms.hasWork(id);
  conversation.setRoomTaskScheduler((roleId, canRun) => rooms.resumeTask(roleId, canRun));
  roomBusy=id=>rooms.isRunning(id);
  stopRoomRole=id=>rooms.stopRole(id);
  const storyLibrary = new StoryLibrary(appStore.db, config.dataRoot);
  modelDirectory.migrate(storyLibrary, id => sceneImageSettings.source.getSettings(id));
  const storyCalls = new StoryCalls(appStore.db);
  const storyModels = new StoryModels(storyCalls, id => resourceService.claimModelCall(null, id), model => {
    modelDirectory.require("text", model);
    const binding = bindings.resolveDirector(model.resourceId, model.modelName);
    const { contextWindowTokens, maxInputTokens, maxInputChars, maxOutputTokens, protocol, provider } = binding.config;
    return {
      adapter: modelPortFactory(binding),
      protocol,
      ...(provider === undefined ? {} : { provider }),
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
      ...(maxInputChars === undefined ? {} : { maxInputChars }),
      maxOutput: maxOutputTokens,
    };
  }, now);
  const sources = options.storySources ?? new StorySourceLibrary(appStore, outboundNetwork,
    id => resourceService.claimModelCall(null, id));
  const storyNarrator = new StoryNarrator(storyLibrary, storyModels, now, sources);
  const storyPainter = new StoryPainter(storyLibrary, storyCalls, storyModels, options.storyImageGenerator ??
    storyImageGenerator(modelDirectory, imageServices, mediaMaintenance, bindings, credentials, outboundNetwork), now, modelDirectory);
  const stories = new StoryService(storyLibrary, storyCalls, storyNarrator, storyPainter,
    () => modelDirectory.list().models.filter(model => model.enabled), now);
  const calls = config.hostToken ? new MobileCalls(
    new MobileLiveSettings(new MobileLiveStore(appStore, cipher), credentials, () => now().getTime()), {
      roles: roleAccess, transport: new OpenAiLiveTransport(outboundNetwork), timeZone: options.timeZone,
      ready: roleId => !isRoleDeleting(roleId) && activity.gate.canStart(roleId),
      afterCall: roleId => { if (!draining) conversation.reviewAfterCall(roleId); },
    }) : undefined;
  const mobile = config.hostToken ? new MobileDevices(
    mobileAccess(appStore, roleAccess, new MobileStore(appStore, cipher), isRoleDeleting), new MobileServer(),
    undefined, undefined, new MobileChats(roleAccess, roleId => activity.gate.canStart(roleId) && conversation.assertMobileModel(roleId),
      (roleId, windowId) => conversation.notifyMobileMessage(roleId, windowId), new MobileRooms(rooms), feedEvents), calls,
    new MobileServer("ipv6"),
  ) : undefined;
  if (mobile) {
    conversation.setMobileCognition(mobile.cognition);
    autonomy.setContactProjection(mobile.cognition, id => calls?.lastCall(id) ?? mobile.cognition.lastCall(id));
    conversation.setMobileAuthorization((roleId, windowId, id) => mobile.mayReply(roleId, windowId, id));
    autonomy.setMobileContactProbe((roleId, windowId) => {
      const presence = mobile.contactPresence(roleId, windowId);
      if (!presence) return undefined;
      const desktopAway = options.desktopAway?.();
      return desktopAway == null ? presence : { ...presence, desktopAway };
    });
  }
  if (calls) {
    conversation.setMobileCallContext(owner => calls.context(owner));
    autonomy.setMobileCallCheck(roleId => calls.talking(roleId));
  }
  // 聊天只能通过这组明确的业务入口办理，不能取得移动端凭据、发布导出或调用任意服务。
  adminServices.delegation = new AdminDelegation([
    createDiagnosticsTool({
      tokenUsage: { getSummary: tokenUsage.getSummary.bind(tokenUsage) },
      memory: { getStatus: memoryService.getStatus.bind(memoryService), listBatches: memoryService.listBatches.bind(memoryService) },
      autonomy: { listFeedActivities: autonomy.listFeedActivities.bind(autonomy) },
      conversation: { listFeedActions: conversation.listFeedActions.bind(conversation) },
      mobileStatus: () => {
        if (!mobile) return null;
        const { running, device, live, remote, pending } = mobile.status();
        return { running, paired: !!device && !device.awaitingFirstSession, roleCount: device?.roleGrants.length ?? 0,
          roomCount: device?.roomGrants.length ?? 0, liveEnabled: live?.enabled ?? false,
          remoteRunning: remote?.running ?? false, awaitingApproval: !!pending };
      },
    }),
    createRoomsTool({
      list: rooms.list.bind(rooms), view: rooms.view.bind(rooms), worldbooks: rooms.worldbooks.bind(rooms),
      create: rooms.create.bind(rooms), rename: rooms.rename.bind(rooms), nominate: rooms.nominate.bind(rooms),
      setWorldbook: rooms.setWorldbook.bind(rooms),
    }, id => roleService.getRole(id).displayName, id => {
      const scene = sceneImageSettings.source.getSettings(id);
      const service = scene && imageServices.findRecord(scene.serviceId);
      const chat = resourceService.listBindings(id).find(binding => binding.capability === "chat_model" && binding.enabled);
      const model = chat && resourceService.get(chat.resourceId);
      const references = scene && service && sceneVisuals.referencePolicy(scene, service);
      return { chat, model: model && { enabled: model.enabled, updatedAt: model.updatedAt,
        protocol: model.config.protocol, baseUrl: model.config.baseUrl }, scene, service,
        references, worldbookRevision: references?.worldbook ? roleService.getWorldbookRuntime(id).revision : null,
        outfits: scene?.autoGenerateEnabled && scene.modelType === "img2img" ? sceneImageSettings.listReferences(id).items : [] };
    }),
    createStoriesTool({
      isProjectBusy: stories.isProjectBusy.bind(stories),
      list: stories.list.bind(stories), detail: stories.detail.bind(stories), project: stories.project.bind(stories),
      turn: stories.turn.bind(stories), proofPreview: stories.proofPreview.bind(stories), proof: stories.proof.bind(stories),
    }, () => modelDirectory.list().director),
    createMediaTool({
      visuals: { referencePolicy: sceneVisuals.referencePolicy.bind(sceneVisuals) },
      roles: { getRole: roleService.getRole.bind(roleService), getWorldbookRuntime: roleService.getWorldbookRuntime.bind(roleService) },
      appearance: { list: appearanceService.list.bind(appearanceService) },
      voice: { getVoice: voiceService.getVoice.bind(voiceService), listReferences: voiceService.listReferences.bind(voiceService),
        preview: voiceService.preview.bind(voiceService) },
      voiceServices: { findRecord: voiceServices.findRecord.bind(voiceServices) },
      sceneImageSettings: { get: sceneImageSettings.get.bind(sceneImageSettings),
        listReferences: sceneImageSettings.listReferences.bind(sceneImageSettings),
        preview: sceneImageSettings.preview.bind(sceneImageSettings), previewState: sceneImageSettings.previewState.bind(sceneImageSettings) },
      imageServices: { findRecord: imageServices.findRecord.bind(imageServices) },
      sceneImages: { getTask: sceneImages.getTask.bind(sceneImages) },
      attachments: { stageDeliveryGroup: messageAttachments.stageDeliveryGroup.bind(messageAttachments) },
    }),
    createWorkspaceTool({
      listNotesWithMetaAsync: roleWorkspace.listNotesWithMetaAsync.bind(roleWorkspace), readNote: roleWorkspace.readNote.bind(roleWorkspace),
    }, { inspectModuleExport: roleTransfer.inspectModuleExport.bind(roleTransfer) }),
  ], {
    now, seat: id => roleAccess.requireReady(id).builtinKey,
    desktop: desktopRequest,
    confirmed: request => roleAccess.withStore(request.roleId, ({ business }) => hasAdminConfirmation(business.db, request)),
  });
  const services: ApiServices = {
    ...(pc && { pc }),
    ...(mobile && { mobile }),
    modelDirectory,
    stories,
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
    browser, managedEngineering, pi: managedEngineering, modelProxy, toolProxy, engineeringPool,
    extensions,
    feedEvents,
  };
  let draining = false;
  const server = createHttpServer({
    isDraining: () => draining,
    version: "0.1.0",
    services,
    hostToken: config.hostToken,
    allowedOrigins: config.allowedOrigins,
  });

  const imageSweep = setInterval(sweepToolImages, 60 * 60 * 1000, config.dataRoot);
  imageSweep.unref();
  let closing: Promise<void> | undefined;
  const closeRuntime = (): Promise<void> => closing ??= (async () => {
    draining = true;
    pc?.close();
    clearInterval(imageSweep);
    unsubscribeRuntimes();
    try {
      // 立即停止各入口接收新请求，避免等待监听器退出时，中断中的单聊被提前结算为成功。
      const resourcesStopped = Promise.allSettled([mobile?.close(), rooms.close(), externalRuntimes.close()]);
      // 先收干后台 Embedding 回填，再让上层关闭角色存储（避免写已关闭的库）。
      const memoryStopped = await Promise.allSettled([memoryService.close()]);
      const stopped = await Promise.allSettled([
        stories.close(),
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
      finally { try { await extensions.close(); } finally { await outboundNetwork.close(); } } }
    }
  })();
  registerStartupStop(closeRuntime);
  sweepToolImages(config.dataRoot);
  recoverDiariesOnStartup(appStore, memoryService);
  dailyOutfit.start();
  memoryRuntime?.recoverOnStartup();
  conversation.recoverOnStartup();
  rooms.recover();
  stories.recover();
  // 中断调用收敛后再一次性回填历史 Token 账本，避免重复统计或漏计已结算调用（DL-183）。
  tokenUsage.backfillOnce();
  tokenUsage.recover();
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
  resourceService.ensureManagedBrowser();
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
