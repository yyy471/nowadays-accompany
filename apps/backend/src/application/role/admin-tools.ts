import { AppError } from "../../domain/errors.js";
import { diagnosticOnly, needsCredentialEntry, publicConnection } from "./admin-credentials.js";
import type { ExtensionHost } from "../extensions/extension-host.js";
import { upsertSchema } from "../extensions/extension-files.js";
import { sceneImageSettingsSchema } from "../../domain/scene-image-settings.js";
import { putWorldbooksSchema } from "../../domain/worldbook.js";
import { editableWorldbooks, manageSettings, materialReadInput, patchWorldbook, readRoleMaterial,
  settingsInput, worldbookPatch } from "./admin-settings.js";
import { z } from "zod";
import type {
  ConversationTool,
  ConversationToolContext,
  ConversationToolOutcome,
} from "../../domain/conversation.js";
import type { ResourceKind } from "../../domain/resource.js";
import type { AutonomyService } from "../conversation/autonomy-service.js";
import type { ConversationService } from "../conversation/conversation-service.js";
import type { GlobalVoiceService } from "../media/global-voice-service.js";
import type { ImageServiceService } from "../media/image-service.js";
import type { SceneImageSettingsService } from "../media/scene-image-settings.js";
import type { VoiceService } from "../media/voice-service.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { MessageService } from "../conversation/message-service.js";
import type { ModelService } from "../resources/model-service.js";
import type { ResourceService } from "../resources/resource-service.js";
import type { RoleActivityService } from "./role-activity-service.js";
import type { RoleService } from "./role-service.js";

/**
 * 主角色内部管理工具（DL-159，方案 A）。
 *
 * 只在 `builtin_key = 'xiacheng'` 的预置助手上挂载：直接调用现有应用服务，
 * 不走本地 HTTP 自循环，保留操作来源与任务记录。
 *
 * 读写边界（DL-148 / DL-159 方案 A）：
 * - 只读：可查询全部角色、活动三态、任务／用量、记忆、资源、媒体服务、
 *   世界书、语音设置与过场图设置；
 * - 写：可管理**其他普通角色**的设定、绑定与启停，以及全局模型／MCP／Skill；
 * - 热生效自改：主角色可在对话中直接修改**自己的**自主额度、语音开关、
 *   过场图设置与世界书，这些轻量偏好无需停机；
 * - 红线：自改设定正文／显示名、模型／MCP／Skill 绑定、启停或删除自身、
 *   删除外观／语音参考、修改自身正在使用的模型服务连接与凭据，以及增删改
 *   任何全局语音／生图服务，一律返回 `409 SELF_MODIFICATION_VIA_SETTINGS_ONLY`，
 *   引导用户去「角色配置」或「设置」页。
 */
export interface AdminToolServices {
  proxy?: import("../settings/network-proxy-settings.js").NetworkProxySettingsService;
  engineering?: import("../../mcp/engineering-pool.js").EngineeringPool;
  roleTransfer?: import("../transfer/role-transfer-service.js").RoleTransferHttpService;
  pi?: import("../../mcp/managed-pi.js").ManagedPi;
  extensions?: ExtensionHost;
  /** 当前内置助手角色编号；由 loadAgentTools 按实际角色注入。 */
  builtinRoleId?: string;
  roles: RoleService;
  activity: RoleActivityService;
  messages: MessageService;
  memory: MemoryQueryService;
  autonomy: AutonomyService;
  /** 对话服务；由应用层构造完成后补上（任务查询与手动记忆整理使用）。 */
  conversation?: ConversationService;
  resources: ResourceService;
  modelServices: ModelService;
  voiceServices: GlobalVoiceService;
  imageServices: ImageServiceService;
  /** 角色语音服务：只读查询与热生效开关；未注入时相关工具返回 503。 */
  voice?: VoiceService;
  /** 角色过场图设置：只读查询与热生效写入；未注入时相关工具返回 503。 */
  sceneImageSettings?: SceneImageSettingsService;
  now: () => Date;
}

export const SELF_MODIFICATION_CODE = "SELF_MODIFICATION_VIA_SETTINGS_ONLY";

const bindingsPatch = z.strictObject({
  roleId: z.string(), expectedRevision: z.string().min(1), capability: z.enum(["chat_model", "memory_model", "mcp", "skill"]),
  resourceId: z.string().min(1), enabled: z.boolean(), modelName: z.string().min(1).optional(),
});

const STOP_TIMEOUT_MS = 15_000;
const toolScopeContract = '主角色可先用 app_roles_list 查询普通角色的 roleId，再在工具注册中声明 scope: "selected_roles", roleIds: ["<roleId>"]。名单内普通角色与主角色可用，空名单仅主角色可用，主角色验收使用自己的 roleId。';
const uiActionContract = "api.ui.onAction(name, handler) 登记本扩展的精确动作，handler(payload) 返回 JSON。ui[].coplay 可声明最多 4 个 {action,label}（label 最长 32 字）；用户点击宿主按钮时 handler(null) 可返回 {data,summary?}，子页接收 {type:'ext:coplay-result',action,ok,data?,error?} 刷新画面。只有宿主点击且有非空 summary 才邀请选中的角色回应。微页内 ext:action 和定时器只更新游戏，绝不唤醒角色；注销函数与 ctx.effect 生命周期绑定。沙箱 HTML 向 parent.postMessage({type:'ext:action',id,action,payload},'*') 发一次请求。id 为 1–64 位字母、数字、点、横线或下划线，action 同字符集且以字母开头，payload 为至多 16 KiB 的 UTF-8 JSON，无参数传 null。子页只接收 event.source === parent 的消息。按 id 匹配 {type:'host:action-result',id,ok:true,data} 或 {type:'host:action-result',id,ok:false,error}（error 为英文错误码），有副作用的动作勿自动重试。发送 ext:ready 请求 host:theme，将 tokens 中的 --nd-semantic-* 写入 document.documentElement.style。";

export function createAdminTools(input: AdminToolServices): ConversationTool[] {
  const builtinRoleId = input.builtinRoleId ?? "";
  const {
    roles,
    activity,
    messages,
    memory,
    autonomy,
    resources,
    modelServices,
    voiceServices,
    imageServices,
  } = input;

  /** 对话服务在应用层构造完成后补上；读取任务前确认已就绪。 */
  const conversationService = (): ConversationService => {
    const service = input.conversation;
    if (service === undefined) {
      throw new AppError(503, "CONVERSATION_NOT_READY", "对话服务尚未就绪");
    }
    return service;
  };

  const rejectSettingsOnly = (message: string, details: Record<string, unknown> = {}): never => {
    throw new AppError(409, SELF_MODIFICATION_CODE, message, details);
  };

  const assertNotSelf = (roleId: string, action: string): void => {
    if (roleId === builtinRoleId) {
      rejectSettingsOnly(
        "这是修改我自己的配置；对话里不能自改，请到「角色配置」或「设置」页面操作。",
        { action, roleId },
      );
    }
  };

  const requireRole = (roleId: string): void => {
    roles.getRole(roleId);
  };


  /**
   * 停机后写入失败：把停机／恢复结果并入原错误 details 后重抛。
   * 保留原错误码（模型据此判断冲突类型），同时让回执明确给出角色已被恢复，
   * 避免写入失败把角色静默留在 stopped（包 2 §10.2 R04）。
   */
  const failAfterStop = (
    error: unknown,
    recovery: Record<string, unknown>,
  ): never => {
    if (error instanceof AppError) {
      const original =
        error.details !== null &&
        typeof error.details === "object" &&
        !Array.isArray(error.details)
          ? (error.details as Record<string, unknown>)
          : {};
      throw new AppError(error.status, error.code, error.message, {
        ...original,
        ...recovery,
      });
    }
    throw error;
  };

  /** 资源被主角色自身占用（对话／记忆模型或任务续用）时禁止改写或删除。 */
  const assertResourceNotUsedBySelf = (
    resourceId: string,
    action: string,
  ): void => {
    const impact = resources.impact(resourceId);
    const selfUsage = impact.roles.find((role) => role.roleId === builtinRoleId);
    if (selfUsage !== undefined) {
      rejectSettingsOnly(
        "这个资源正被我使用，我无法在对话里改动它；请到「设置」页面修改。",
        { action, resourceId, usages: selfUsage.usages, taskIds: selfUsage.taskIds },
      );
    }
  };

  const requireResource = (resourceId: string) => resources.getView(resourceId);

  /**
   * 全局语音／生图服务的写入要求全员角色停止（GLOBAL_CONFIG_WRITES），
   * 包含主角色自己，因此对话内一律拒绝并引导去设置页（DL-159 红线 3）。
   */
  const assertNotMediaService = (serviceId: string, action: string): void => {
    const voice = voiceServices.findRecord(serviceId);
    const image =
      voice === null ? imageServices.findRecord(serviceId) : null;
    if (voice !== null || image !== null) {
      rejectSettingsOnly(
        "全局语音／生图服务需要所有角色停止后由你在设置页修改，我在对话里不能改。",
        { action, serviceId, kind: voice !== null ? "voice" : "image_service" },
      );
    }
  };

  const listTools: ConversationTool[] = [
    defineTool(
      "app_roles_list",
      "查询全部角色档案：角色编号、显示名、是否内置、初始化状态、默认窗口与活动三态。只读。",
      { type: "object", properties: {} },
      async () =>
        roles.listRoles().map((role) => {
          const view = activity.view(role.roleId);
          return {
            roleId: role.roleId,
            displayName: role.displayName,
            isBuiltin: role.isBuiltin,
            builtinKey: role.builtinKey,
            initStatus: role.status,
            initError: role.initError,
            defaultWindowId: role.defaultWindowId,
            activity: view.state,
            running: view.running,
          };
        }),
    ),
    defineTool(
      "app_role_get",
      "读取单个角色的详细状态：设定正文摘要、人物介绍、活动态、自主额度、最近任务与绑定数量。只读。",
      {
        type: "object",
        properties: { roleId: { type: "string" } },
        required: ["roleId"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) return badArguments("app_role_get 需要 roleId");
        const role = roles.getRole(roleId);
        const view = activity.view(roleId);
        return {
          roleId: role.roleId,
          displayName: role.displayName,
          isBuiltin: role.isBuiltin,
          bio: role.bio,
          definitionText: truncate(role.definition.text, 2000),
          stateVersion: role.stateVersion,
          defaultWindowId: role.defaultWindowId,
          activity: view.state,
          running: view.running,
          budget: autonomy.getBudget(roleId),
          bindingsRevision: resources.bindingsView(roleId).revision,
          bindings: resources.listBindings(roleId).map((binding) => ({
            capability: binding.capability,
            resourceId: binding.resourceId,
            modelName: binding.modelName,
            enabled: binding.enabled,
          })),
          tasks: conversationService().listTasks(roleId).slice(-5),
        };
      },
    ),
    defineTool(
      "app_activities_list",
      "列出所有角色的活动状态（active／stopping／stopped）与是否有执行在跑。只读。",
      { type: "object", properties: {} },
      async () =>
        activity.list().map((view) => ({
          roleId: view.roleId,
          initStatus: view.initStatus,
          state: view.state,
          running: view.running,
          updatedAt: view.updatedAt,
        })),
    ),
    defineTool(
      "app_role_records_query",
      "按角色查询记录：窗口消息、任务（含 token 用量）、记忆检索结果、日记、自主额度、唤醒队列、世界书、语音设置与过场图设置。只读。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          kind: {
            type: "string",
            enum: [
              "messages",
              "tasks",
              "task",
              "memories",
              "diaries",
              "budget",
              "wakes",
              "worldbooks",
              "voice",
              "scene_image",
            ],
          },
          windowId: { type: "string", description: "可选：默认取角色主窗口" },
          batchId: { type: "string", description: "仅返回该批次实际处理的消息，可用 nextAfter 续页" },
          afterSeq: { type: "integer", minimum: 0, description: "排除的序号下界，配合 batchId 或 upToSeq" },
          upToSeq: { type: "integer", minimum: 1, description: "包含的序号上界" },
          taskId: { type: "string", description: "kind=task 时必填" },
          query: { type: "string", description: "kind=memories 的检索词" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
        required: ["roleId", "kind"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        const kind = stringArg(args, "kind");
        if (roleId === null || kind === null) {
          return badArguments("app_role_records_query 需要 roleId 与 kind");
        }
        requireRole(roleId);
        const limit = integerArg(args, "limit") ?? 20;
        switch (kind) {
          case "messages": {
            const role = roles.getRole(roleId);
            const selectedWindow = stringArg(args, "windowId");
            if (args.windowId !== undefined && !selectedWindow) return badArguments("windowId 需要窗口编号");
            const windowId = selectedWindow ?? role.defaultWindowId;
            const batchId = stringArg(args, "batchId");
            const after = args.afterSeq === undefined ? 0 : args.afterSeq;
            const upper = args.upToSeq;
            if ((args.batchId !== undefined && !batchId) ||
                typeof after !== "number" || !Number.isSafeInteger(after) || after < 0 ||
                (upper !== undefined && (typeof upper !== "number" || !Number.isSafeInteger(upper) || upper <= after)) ||
                (args.afterSeq !== undefined && !batchId && upper === undefined)) {
              return badArguments("查阅批次需要有效的 batchId 或消息序号范围");
            }
            const page = messages.records(roleId, windowId, {
              limit: Math.min(limit, 100), after: batchId || upper !== undefined ? after : null,
              ...(batchId ? {batchId} : {}), ...(typeof upper === "number" ? {upToSeq: upper} : {}),
            });
            return {
              roleId, roleName: role.displayName, windowId, batchId,
              consultedAt: input.now().toISOString(),
              provenance: roleId === builtinRoleId ? "本角色窗口记录" : "查阅其他角色窗口的引述记录",
              items: page.items.map((message) => ({
                messageId: message.messageId,
                sender: message.sender,
                status: message.status,
                content: truncate(message.content, 1000),
                sequence: message.sequence,
                createdAt: message.createdAt,
              })),
              nextBefore: page.nextBefore,
              nextAfter: page.nextAfter,
            };
          }
          case "tasks":
            return conversationService().listTasks(roleId).slice(-limit);
          case "task": {
            const taskId = stringArg(args, "taskId");
            if (taskId === null) return badArguments("kind=task 需要 taskId");
            return conversationService().getTask(roleId, taskId);
          }
          case "memories": {
            const query = stringArg(args, "query") ?? "";
            const result = await memory.searchHybrid(roleId, {
              ...(query.length === 0 ? {} : { query }),
              limit,
            });
            return {
              retrievalId: result.retrievalId,
              items: result.items.map((item) => ({
                type: item.type,
                id: item.id,
                title: item.title,
                snippet: item.snippet,
              })),
            };
          }
          case "diaries":
            return memory.listDiaries(roleId).slice(-limit);
          case "budget":
            return autonomy.getBudget(roleId);
          case "wakes":
            return autonomy.listWakes(roleId, limit);
          case "worldbooks":
            return editableWorldbooks(roles.getWorldbookRuntime(roleId));
          case "voice": {
            const voice = input.voice;
            if (voice === undefined) {
              throw new AppError(
                503,
                "VOICE_SERVICE_NOT_READY",
                "语音服务尚未就绪",
              );
            }
            return voice.getVoice(roleId);
          }
          case "scene_image": {
            const sceneImage = input.sceneImageSettings;
            if (sceneImage === undefined) {
              throw new AppError(
                503,
                "SCENE_IMAGE_SETTINGS_NOT_READY",
                "过场图设置服务尚未就绪",
              );
            }
            return sceneImage.get(roleId);
          }
          default:
            return badArguments(`不支持的查询类型 ${kind}`);
        }
      },
      args => args.kind === "messages" && stringArg(args, "roleId") !== builtinRoleId,
    ),
    defineTool(
      "app_resources_list",
      "列出全局资源（模型／MCP／Skill）：名称、启用态与已脱敏配置。绝不返回密钥明文。只读。",
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["model", "mcp", "skill"] },
        },
      },
      async (args) => {
        const kind = stringArg(args, "kind");
        const items = resources.list(
          kind === "model" || kind === "mcp" || kind === "skill"
            ? (kind as ResourceKind)
            : undefined,
        );
        return items.map((view) => ({
          resourceId: view.resourceId,
          kind: view.kind,
          name: view.name,
          enabled: view.enabled,
          redacted: view.redacted,
          config: publicConnection(view.config),
          credentialStatus: view.credential.status,
        }));
      },
    ),
    defineTool(
      "app_resource_inspect",
      "检查一个全局资源的影响范围与引用（哪些角色在用、是否可改可删），配置已脱敏。只读。",
      {
        type: "object",
        properties: { resourceId: { type: "string" } },
        required: ["resourceId"],
      },
      async (args) => {
        const resourceId = stringArg(args, "resourceId");
        if (resourceId === null) return badArguments("app_resource_inspect 需要 resourceId");
        const view = requireResource(resourceId);
        const impact = resources.impact(resourceId);
        const references = resources.references(resourceId);
        return {
          resource: {
            resourceId: view.resourceId,
            kind: view.kind,
            name: view.name,
            enabled: view.enabled,
            redacted: view.redacted,
            config: publicConnection(view.config),
            credentialStatus: view.credential.status,
          },
          impact: {
            roles: impact.roles.map((role) => ({
              roleId: role.roleId,
              displayName: role.displayName,
              usages: role.usages,
              state: role.state,
              running: role.running,
              taskIds: role.taskIds,
            })),
            blockingTasks: impact.blockingTasks,
          },
          references: {
            canUpdate: references.canUpdate,
            canDisable: references.canDisable,
            canDelete: references.canDelete,
            items: references.references.map((item) => ({
              roleId: item.roleId,
              reason: item.reason,
              capability: item.capability,
              bindingEnabled: item.bindingEnabled,
              ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
              ...(item.taskStatus === undefined
                ? {}
                : { taskStatus: item.taskStatus }),
            })),
          },
          usedBySelf: impact.roles.some((role) => role.roleId === builtinRoleId),
        };
      },
    ),
    defineTool(
      "app_media_services_list",
      "列出全局语音服务与生图服务（名称、启用态、协议与地址等脱敏配置）。只读。",
      { type: "object", properties: {} },
      async () => {
        const voiceConfig = voiceServices.list();
        return {
          voice: voiceConfig.map((service) => ({
            serviceId: service.serviceId,
            name: service.name,
            enabled: service.enabled,
            config: publicConnection(service.config),
          })),
          image: imageServices.list().map((service) => ({
            serviceId: service.serviceId,
            name: service.name,
            enabled: service.enabled,
            redacted: true,
            config: publicConnection(service.config),
          })),
        };
      },
    ),
  ];

  listTools.push(
    defineTool("app_material_read", "按阶段、书或条目读取完整作者材料。先读目录，分页须带返回的 expectedRevision。仅用于明确的编辑委托。",
      z.toJSONSchema(materialReadInput), args => readRoleMaterial(input, args),
      args => args.roleId !== builtinRoleId),
    defineTool("app_bindings_read", "查询当前绑定与修订号，修改时用 app_bindings_patch。",
      z.toJSONSchema(z.strictObject({ roleId: z.string() })), args => resources.bindingsView(z.string().parse(args.roleId))),
  );

  const roleWriteTools: ConversationTool[] = [
    defineTool("app_settings", "查询和配置网络、工程模型池、预设、模型列表、MCP 探测、Skill 发现与导入、角色语音与生图探测。保存用 config，服务编号为 resourceId。密钥只走设置页。",
      z.toJSONSchema(settingsInput), (args, ctx) => manageSettings(input, args, ctx.signal)),
    defineTool("app_worldbook_patch", "按 bookId、entryId 与修订号局部更新书或条目。add 新增条目，edit 修改条目，book 改书名或开关。", z.toJSONSchema(worldbookPatch),
      args => patchWorldbook(input, args)),
    defineTool("app_bindings_patch", "只更新一个普通角色的单项能力。保留其他绑定。模型能力须带 modelName。",
      z.toJSONSchema(bindingsPatch), async args => {
        const { roleId, expectedRevision, ...patch } = bindingsPatch.parse(args);
        assertNotSelf(roleId, "role_bindings_patch");
        const current = resources.bindingsView(roleId);
        if (current.revision !== expectedRevision) throw new AppError(409, "BINDING_REVISION_CONFLICT", "绑定已修改，请重新读取");
        const model = patch.capability === "chat_model" || patch.capability === "memory_model";
        if (model && !patch.modelName) return badArguments("模型绑定需要 modelName");
        const merged = current.items.filter(b => b.capability !== patch.capability || !model && b.resourceId !== patch.resourceId)
          .map(({ capability, resourceId, modelName, enabled }) => ({ capability, resourceId, enabled, modelName: modelName ?? undefined }));
        const { wasActive, finish } = await activity.pauseForWrite(roleId, STOP_TIMEOUT_MS);
        try {
          await activity.guardRole(roleId, () => resources.replaceBindings(roleId, [...merged, patch], expectedRevision));
        } catch (error) {
          const resumed = finish();
          return failAfterStop(error, { stoppedForWrite: wasActive, resumed, activity: activity.view(roleId).state });
        }
        const resumed = finish();
        return { roleId, ...resources.bindingsView(roleId), stoppedForWrite: wasActive, resumed, activity: activity.view(roleId).state };
      }),
    defineTool(
      "app_role_create",
      "创建一个新的普通角色（初始处于停止态）。返回新角色编号。",
      {
        type: "object",
        properties: {
          displayName: { type: "string" },
          definitionText: { type: "string" },
        },
        required: ["displayName", "definitionText"],
      },
      async (args) => {
        const displayName = stringArg(args, "displayName");
        const definitionText = stringArg(args, "definitionText");
        if (displayName === null || definitionText === null) {
          return badArguments("app_role_create 需要 displayName 与 definitionText");
        }
        const role = roles.createRole({
          displayName,
          definition: { text: definitionText },
        });
        return {
          roleId: role.roleId,
          displayName: role.displayName,
          activity: activity.view(role.roleId).state,
        };
      },
    ),
    defineTool(
      "app_role_activity",
      "启动或停止指定普通角色（不能操作主角色自己）。停止会等后端确认停止后再返回。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          action: { type: "string", enum: ["start", "stop"] },
        },
        required: ["roleId", "action"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        const action = stringArg(args, "action");
        if (roleId === null || (action !== "start" && action !== "stop")) {
          return badArguments("app_role_activity 需要 roleId 与 action(start|stop)");
        }
        assertNotSelf(roleId, `activity_${action}`);
        requireRole(roleId);
        if (action === "start") {
          activity.resume(roleId);
          return { roleId, action, activity: activity.view(roleId).state };
        }
        const wasActive = activity.view(roleId).state === "active";
        activity.requestStop(roleId);
        await activity.pauseRoles([roleId], STOP_TIMEOUT_MS);
        return {
          roleId,
          action,
          activity: activity.view(roleId).state,
          stoppedFromActive: wasActive,
        };
      },
    ),
    defineTool(
      "app_role_update",
      "修改其他普通角色的显示名或角色卡正文。运行中的角色会先停止并在成功后按原状态恢复。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          displayName: { type: "string" },
          definitionText: { type: "string" },
          resume: { type: "boolean", description: "默认按写入前状态恢复" },
        },
        required: ["roleId"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) return badArguments("app_role_update 需要 roleId");
        assertNotSelf(roleId, "role_update");
        requireRole(roleId);
        const displayName = stringArg(args, "displayName");
        const definitionText = stringArg(args, "definitionText");
        if (displayName === null && definitionText === null) {
          return badArguments("app_role_update 至少需要 displayName 或 definitionText");
        }
        const before = roles.getRole(roleId);
        if (definitionText !== null && before.definition.payload.stageCardSet)
          throw new AppError(409, "ROLE_STAGE_CARD_REQUIRED", "当前为整卡，请先读取目标阶段并通过材料预览修改");
        const { wasActive, finish } = await activity.pauseForWrite(roleId, STOP_TIMEOUT_MS);
        let updated;
        try {
          updated = await activity.guardRole(roleId, () => roles.updateDefinition(roleId, {
            expectedRevision: before.definitionRevision,
            ...(displayName === null ? {} : { displayName }),
            ...(definitionText === null
              ? {}
              : { definition: { text: definitionText } }),
          }));
        } catch (error) {
          const resumed = finish();
          return failAfterStop(error, {
            roleStopped: wasActive,
            resumed,
            activity: activity.view(roleId).state,
          });
        }
        const resumed = finish(args.resume !== false);
        return {
          roleId,
          definitionRevision: updated.definitionRevision,
          stoppedForWrite: wasActive,
          resumed,
          activity: activity.view(roleId).state,
        };
      },
    ),
    defineTool(
      "app_role_bindings_set",
      "整体替换其他普通角色的能力绑定（对话模型／记忆模型／MCP／Skill）。运行中的角色会先停止。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          bindings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                capability: {
                  type: "string",
                  enum: ["chat_model", "memory_model", "mcp", "skill"],
                },
                resourceId: { type: "string" },
                modelName: { type: "string" },
                enabled: { type: "boolean" },
              },
              required: ["capability", "resourceId"],
            },
          },
          expectedRevision: { type: "string" },
          resume: { type: "boolean" },
        },
        required: ["roleId", "bindings"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) return badArguments("app_role_bindings_set 需要 roleId");
        assertNotSelf(roleId, "role_bindings_set");
        requireRole(roleId);
        const raw = Array.isArray(args.bindings) ? args.bindings : null;
        if (raw === null) return badArguments("bindings 必须是数组");
        const parsed: Array<{
          capability: "chat_model" | "memory_model" | "mcp" | "skill";
          resourceId: string;
          modelName?: string;
          enabled: boolean;
        }> = [];
        for (const entry of raw) {
          const record = asObject(entry);
          if (record === null) return badArguments("bindings 的每一项必须是对象");
          const capability = record.capability;
          const resourceId = record.resourceId;
          if (
            (capability !== "chat_model" &&
              capability !== "memory_model" &&
              capability !== "mcp" &&
              capability !== "skill") ||
            typeof resourceId !== "string"
          ) {
            return badArguments("bindings 需要合法的 capability 与 resourceId");
          }
          parsed.push({
            capability,
            resourceId,
            ...(typeof record.modelName === "string"
              ? { modelName: record.modelName }
              : {}),
            enabled: record.enabled !== false,
          });
        }
        const { wasActive, finish } = await activity.pauseForWrite(roleId, STOP_TIMEOUT_MS);
        const expectedRevision = stringArg(args, "expectedRevision");
        let view;
        try {
          view = await activity.guardRole(roleId, () => resources.replaceBindings(
            roleId,
            parsed,
            expectedRevision ?? undefined,
          ));
        } catch (error) {
          const resumed = finish();
          return failAfterStop(error, {
            roleStopped: wasActive,
            resumed,
            activity: activity.view(roleId).state,
          });
        }
        const resumed = finish(args.resume !== false);
        return {
          roleId,
          revision: view.revision,
          bindings: view.items,
          stoppedForWrite: wasActive,
          resumed,
        };
      },
    ),
    defineTool(
      "app_role_autonomy_set",
      "设置角色（含主角色自己）的自主活动每日额度（或无限），热生效无需停机。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          unlimited: { type: "boolean" },
          dailyLimit: { type: "integer", minimum: 1 },
        },
        required: ["roleId", "unlimited"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null || typeof args.unlimited !== "boolean") {
          return badArguments("app_role_autonomy_set 需要 roleId 与 unlimited");
        }
        requireRole(roleId);
        const dailyLimit = integerArg(args, "dailyLimit");
        return autonomy.setBudget(roleId, {
          unlimited: args.unlimited,
          ...(dailyLimit === null ? {} : { dailyLimit }),
        });
      },
    ),
    defineTool(
      "app_role_voice_toggle",
      "切换角色（含主角色自己）的语音开关，热生效无需停机。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["roleId", "enabled"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null || typeof args.enabled !== "boolean") {
          return badArguments("app_role_voice_toggle 需要 roleId 与 enabled");
        }
        requireRole(roleId);
        const voice = input.voice;
        if (voice === undefined) {
          throw new AppError(
            503,
            "VOICE_SERVICE_NOT_READY",
            "语音服务尚未就绪",
          );
        }
        return voice.setEnabled(roleId, args.enabled);
      },
      undefined,
      (args) => {
        const targetRoleId = stringArg(args, "roleId");
        return targetRoleId === null || typeof args.enabled !== "boolean"
          ? undefined
          : { targetRoleId, enabled: args.enabled };
      },
    ),
    defineTool(
      "app_role_worldbooks_set",
      "整体替换角色（含主角色自己）的世界书列表，需提供 expectedRevision 防止并发覆盖。同一条目的地点配图由桌面维护，提交条目时可省去 image。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          expectedRevision: { type: "string" },
          books: { type: "array", items: { type: "object" } },
        },
        required: ["roleId", "expectedRevision", "books"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) {
          return badArguments("app_role_worldbooks_set 需要 roleId");
        }
        requireRole(roleId);
        // 领域 schema 的 revision 是整数；工具入参声明为字符串，这里把
        // 纯数字字符串归一后再交给领域校验，其余非法值仍由校验拒绝。
        const rawRevision = args.expectedRevision;
        const expectedRevision =
          typeof rawRevision === "string" && rawRevision.trim() !== ""
            ? Number(rawRevision)
            : rawRevision;
        const parsed = putWorldbooksSchema.safeParse({
          expectedRevision,
          books: args.books,
        });
        if (!parsed.success) {
          return badArguments(
            `世界书参数不正确：${parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"} ${issue.message}`)
              .join("；")}`,
          );
        }
        if (parsed.data.books.some(book => book.entries.some(entry => entry.place?.image !== undefined))) {
          return badArguments("地点配图由桌面维护，请省略 image 字段");
        }
        roles.putWorldbooks(
          roleId,
          parsed.data.expectedRevision,
          parsed.data.books,
          { preservePlaces: true },
        );
        return editableWorldbooks(roles.getWorldbookRuntime(roleId));
      },
      undefined,
      (args) => {
        const targetRoleId = stringArg(args, "roleId");
        return targetRoleId === null ? undefined : { targetRoleId };
      },
    ),
    defineTool(
      "app_role_scene_image_set",
      "修改角色（含主角色自己）的过场图设置（含开关、服务、模型与默认参数），热生效无需停机。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          serviceId: { type: "string" },
          modelType: { type: "string", enum: ["text2img", "img2img"] },
          autoGenerateEnabled: { type: "boolean" },
          autoCooldownMinutes: { type: "integer", minimum: 0, maximum: 10080 },
          modelPath: { type: "string" },
          basePrompt: { type: "string" },
          negativePrompt: { type: "string" },
          outfitPrompts: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          width: { type: "integer", minimum: 256, maximum: 2048, multipleOf: 16 },
          height: { type: "integer", minimum: 256, maximum: 2048, multipleOf: 16 },
          steps: { type: "integer", minimum: 1, maximum: 150 },
          cfg: { type: "number", minimum: 0, maximum: 30 },
          sampler: { type: "string" },
          scheduler: { type: "string" },
          seed: { type: ["integer", "null"], minimum: 0, maximum: 2_147_483_647 },
          workflow: { type: ["object", "null"] },
          outputNodeId: { type: ["string", "null"] },
        },
        required: ["roleId", "serviceId", "modelType", "modelPath"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) {
          return badArguments("app_role_scene_image_set 需要 roleId");
        }
        requireRole(roleId);
        const sceneImage = input.sceneImageSettings;
        if (sceneImage === undefined) {
          throw new AppError(
            503,
            "SCENE_IMAGE_SETTINGS_NOT_READY",
            "过场图设置服务尚未就绪",
          );
        }
        const payload = { ...args };
        delete payload.roleId;
        const parsed = sceneImageSettingsSchema.safeParse(payload);
        if (!parsed.success) {
          return badArguments(
            `过场图设置参数不正确：${parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"} ${issue.message}`)
              .join("；")}`,
          );
        }
        return sceneImage.save(roleId, parsed.data);
      },
      undefined,
      (args) => {
        const targetRoleId = stringArg(args, "roleId");
        return targetRoleId === null ? undefined : { targetRoleId };
      },
    ),
  ];

  const resourceWriteTools: ConversationTool[] = [
    defineTool(
      "app_resource_create",
      "新建模型、MCP 或 Skill。需要凭据时请用户在设置页填写。",
      {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["model", "mcp", "skill"],
          },
          name: { type: "string" },
          config: { type: "object" },
          enabled: { type: "boolean" },
        },
        required: ["kind", "name", "config"],
      },
      async (args) => {
        const kind = stringArg(args, "kind");
        const name = stringArg(args, "name");
        const config = asObject(args.config);
        if (kind === null || name === null || config === null) {
          return badArguments("app_resource_create 需要 kind、name 与 config");
        }
        const enabled = args.enabled !== false;
        if (kind === "voice" || kind === "image_service") rejectSettingsOnly("请在设置页创建全局语音或生图服务");
        if (kind !== "model" && kind !== "mcp" && kind !== "skill") {
          return badArguments(`不支持创建的资源类型 ${kind}`);
        }
        const created = resources.create({
          kind,
          name,
          config,
          enabled,
        });
        return {
          kind,
          resourceId: created.resourceId,
          name: created.name,
          enabled: created.enabled,
        };
      },
    ),
    defineTool(
      "app_resource_toggle",
      "启用或停用全局 MCP／Skill（只切换开关，立即对下一个新任务生效）。",
      {
        type: "object",
        properties: {
          resourceId: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["resourceId", "enabled"],
      },
      async (args) => {
        const resourceId = stringArg(args, "resourceId");
        if (resourceId === null || typeof args.enabled !== "boolean") {
          return badArguments("app_resource_toggle 需要 resourceId 与 enabled");
        }
        assertNotMediaService(resourceId, "resource_toggle");
        const resource = requireResource(resourceId);
        if (resource.kind !== "mcp" && resource.kind !== "skill") {
          rejectSettingsOnly(
            "只有 MCP／Skill 支持在对话里直接启停；模型、语音与生图服务请到设置页操作。",
            { resourceId, kind: resource.kind },
          );
        }
        assertResourceNotUsedBySelf(resourceId, "resource_toggle");
        const view = resources.update(resourceId, { enabled: args.enabled });
        return { resourceId, enabled: view.enabled, name: view.name };
      },
    ),
    defineTool(
      "app_resource_update",
      "修改全局模型／MCP／Skill 的名称、启停或连接配置；只依赖普通角色时按维护流程暂停并汇报。",
      {
        type: "object",
        properties: {
          resourceId: { type: "string" },
          name: { type: "string" },
          config: { type: "object" },
          enabled: { type: "boolean" },
          resumeRoles: { type: "boolean", description: "默认不自动恢复被暂停的角色" },
        },
        required: ["resourceId"],
      },
      async (args) => {
        const resourceId = stringArg(args, "resourceId");
        if (resourceId === null) return badArguments("app_resource_update 需要 resourceId");
        assertNotMediaService(resourceId, "resource_update");
        requireResource(resourceId);
        assertResourceNotUsedBySelf(resourceId, "resource_update");
        const patch: Record<string, unknown> = {};
        const name = stringArg(args, "name");
        const config = asObject(args.config);
        if (config) {
          const current = resources.get(resourceId);
          if (current.kind === "mcp" && (Object.keys(asObject(current.config.env) ?? {}).length ||
              needsCredentialEntry("app_resource_update", current.config.args)))
            throw new AppError(409, "CREDENTIALS_VIA_SETTINGS_ONLY", "含环境变量或凭据参数的启动配置请在设置中修改");
          if (current.kind === "model" && current.config.credentialRef)
            throw new AppError(409, "CREDENTIALS_VIA_SETTINGS_ONLY", "含凭据引用的连接请在设置中修改");
        }
        if (name !== null) patch.name = name;
        if (config !== null) patch.config = config;
        if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
        if (Object.keys(patch).length === 0) {
          return badArguments("没有需要更新的字段");
        }
        resources.validateUpdate(resourceId, patch);
        const plan = resources.maintenancePlan(resourceId, patch);
        let maintenance = false;
        let pausedRoleIds: string[] = [];
        let pauseCompleted = false;
        let updatedView: ReturnType<typeof resources.update> | null = null;
        let failure: unknown = null;
        let resumedRoleIds: string[] = [];
        try {
          if (plan.connectionChanged) {
            resources.beginMaintenance(resourceId);
            maintenance = true;
          }
          if (plan.pauseRoleIds.length > 0) {
            const pause = resources.pauseRoles;
            if (pause === null) {
              throw new AppError(
                409,
                "ROLES_NOT_STOPPED",
                "角色维护协调尚未配置，请稍后重试",
                { roleIds: plan.pauseRoleIds },
              );
            }
            pausedRoleIds = (await pause(plan.pauseRoleIds)).pausedRoleIds;
          }
          pauseCompleted = true;
          updatedView = resources.update(resourceId, patch);
        } catch (error) {
          failure = error;
          if (!pauseCompleted && error instanceof AppError && error.details && typeof error.details === "object" && !Array.isArray(error.details)) {
            const partial = (error.details as { pausedRoleIds?: unknown }).pausedRoleIds;
            if (Array.isArray(partial)) pausedRoleIds = partial.filter((id): id is string => typeof id === "string");
          }
        } finally {
          // 必须在维护窗口结束后再恢复角色：维护中 resume 会被 resumeGuard 拒绝（283 R01）。
          if (maintenance) {
            resources.endMaintenance(resourceId);
          }
          // 成功时按 resumeRoles 参数恢复；失败时无条件回滚本次暂停的角色，
          // 避免写入失败把角色静默留在 stopped（包 2 §10.2 R04）。
          const shouldResume = failure !== null || args.resumeRoles === true;
          if (shouldResume) {
            resumedRoleIds = pausedRoleIds.filter((roleId) => {
              try {
                activity.resume(roleId);
                return true;
              } catch {
                return false;
              }
            });
          }
          if (failure !== null) {
            failAfterStop(failure, {
              pausedRoleIds,
              resumedRoleIds,
              rolledBackRoleIds: resumedRoleIds,
              activity: pausedRoleIds.map((roleId) => ({
                roleId,
                state: activity.view(roleId).state,
              })),
            });
          }
        }
        return {
          resourceId,
          name: updatedView!.name,
          enabled: updatedView!.enabled,
          connectionChanged: plan.connectionChanged,
          pausedRoleIds,
          resumedRoleIds,
        };
      },
    ),
    defineTool(
      "app_resource_delete",
      "删除全局模型／MCP／Skill。正在被主角色使用或仍有活跃任务依赖时会被拒绝。",
      {
        type: "object",
        properties: { resourceId: { type: "string" } },
        required: ["resourceId"],
      },
      async (args) => {
        const resourceId = stringArg(args, "resourceId");
        if (resourceId === null) return badArguments("app_resource_delete 需要 resourceId");
        assertNotMediaService(resourceId, "resource_delete");
        assertResourceNotUsedBySelf(resourceId, "resource_delete");
        let name: string | undefined;
        try { name = requireResource(resourceId).name; } catch { name = undefined; }
        const removed = resources.remove(resourceId);
        return name ? { ...removed, __feedName: name } : removed;
      },
      undefined,
      (_args, result) => {
        const rec = asObject(result);
        const name = rec ? stringArg(rec, "__feedName") : null;
        if (rec && "__feedName" in rec) {
          delete rec.__feedName;
        }
        return name === null ? undefined : { name };
      },
    ),
    defineTool(
      "app_model_test",
      "对已保存的模型服务发起一次真实模型测试，返回连通性与耗时。只读探测，不改配置。",
      {
        type: "object",
        properties: {
          resourceId: { type: "string" },
          model: { type: "string" },
        },
        required: ["resourceId", "model"],
      },
      async (args) => {
        const resourceId = stringArg(args, "resourceId");
        const model = stringArg(args, "model");
        if (resourceId === null || model === null) {
          return badArguments("app_model_test 需要 resourceId 与 model");
        }
        const probe = await modelServices.testForResource(resourceId, model);
        return probe.ok ? probe : {
          ok: false, elapsedMs: probe.elapsedMs, testCallId: probe.testCallId,
          error: { code: probe.error?.code ?? "MODEL_REQUEST_FAILED", message: "模型测试失败，请在设置中检查连接和凭据" },
        };
      },
      undefined,
      (args) => {
        const model = stringArg(args, "model");
        return model === null ? undefined : { model };
      },
    ),
    defineTool(
      "app_role_memory_trigger",
      "触发指定角色的手动记忆整理批次（与设置页「立即整理」同语义）。",
      {
        type: "object",
        properties: { roleId: { type: "string" } },
        required: ["roleId"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        if (roleId === null) return badArguments("app_role_memory_trigger 需要 roleId");
        requireRole(roleId);
        const result = memory.trigger(roleId);
        void input.conversation?.runMemoryPending(roleId);
        return { roleId, ...result };
      },
    ),
    defineTool(
      "app_role_wake_manage",
      "管理普通角色的唤醒安排：列出、取消或新增一次唤醒（可携带原任务编号以接回任务链）。",
      {
        type: "object",
        properties: {
          roleId: { type: "string" },
          action: { type: "string", enum: ["list", "cancel", "schedule"] },
          wakeId: { type: "string" },
          wakeAt: { type: "string", description: "ISO 时间" },
          intent: { type: "string" },
          taskId: { type: "string" },
        },
        required: ["roleId", "action"],
      },
      async (args) => {
        const roleId = stringArg(args, "roleId");
        const action = stringArg(args, "action");
        if (roleId === null || action === null) {
          return badArguments("app_role_wake_manage 需要 roleId 与 action");
        }
        requireRole(roleId);
        if (action === "list") {
          return autonomy.listWakes(roleId, 50);
        }
        if (action === "cancel") {
          const wakeId = stringArg(args, "wakeId");
          if (wakeId === null) return badArguments("cancel 需要 wakeId");
          return autonomy.cancelWake(roleId, wakeId);
        }
        if (action === "schedule") {
          const wakeAt = stringArg(args, "wakeAt");
          const intent = stringArg(args, "intent");
          if (wakeAt === null || intent === null) {
            return badArguments("schedule 需要 wakeAt 与 intent");
          }
          const taskId = stringArg(args, "taskId");
          return autonomy.scheduleWake(roleId, {
            wakeAt,
            intent,
            ...(taskId === null ? {} : { taskId }),
          });
        }
        return badArguments(`不支持的唤醒操作 ${action}`);
      },
    ),
  ];

  const host = input.extensions;
  const extId = { type: "string" };
  const byId = { type: "object", properties: { extId }, required: ["extId"] };
  const idOf = (args: Record<string, unknown>) => stringArg(args, "extId") ?? badArguments("请提供扩展编号");
  const feedbackHint = "发布面向其他角色或定向分发的新扩展后，可按自身人设与当下意图决定是否调用 app_role_chat_start，向相关角色介绍扩展并征求使用感受或改进建议。";
  const extensionTools = host ? [
    defineTool("app_extensions_list", "列出热扩展及其版本、工具、UI 声明和最近错误。", { type: "object", properties: {} }, () => host.list()),
    defineTool("app_extension_get", "读取一个扩展的状态和声明。维护已有项目可用 app_extension_source 查阅已安装的源文件。", byId, args => host.get(idOf(args))),
    defineTool("app_extension_source", "按需读取当前安装版本的源码。省略 file 列出文件，传入相对路径读取正文；使用返回的 version 与 nextOffset 可继续翻页。", {
      ...byId, properties: { extId, file: { type: "string" }, version: { type: "string" }, offset: { type: "integer", minimum: 0 } },
    }, args => host.source(args)),
    defineTool("app_extension_publish_work", "发布已测试的 Mod。Pi 草稿传入 jobId，可附 extId 核对目标。手工草稿只需 extId。" + toolScopeContract + uiActionContract + feedbackHint, {
      type: "object", properties: { extId, jobId: { type: "string" } },
    }, (args, context) => {
      if (args.jobId === undefined) return host.publishWork(idOf(args));
      if (!input.pi || typeof args.jobId !== "string") return badArguments("请提供有效工程编号");
      const target = input.pi.publishTarget(context.roleId, args.jobId, args.extId === undefined ? undefined : idOf(args));
      return host.publishWork(target, args.jobId);
    }),
    defineTool("app_extension_upsert", "写入完整新版本并热加载。维护已有项目时先读所需源码，保留未要求修改的文件和旧工具行为（含返回值），升级后可实际调用新旧工具核对。files 为相对路径到源码的映射。入口 export default async (ctx, api) => {}，可相对导入 .mjs。api.tools.register({name,description,inputSchema,scope}, fn) 返回注销函数，scope 可选 admin_only、all_roles 或 selected_roles。api.events.on('dialogue_batch' 或 'role_exchange', fn)，api.kv.get/set，api.notify({message,data?})。工具和事件会在停用时自动注销。额外清理用 api.onDispose(() => clearInterval(timer))。原生 ctx.effect 的初始化函数必须返回清理函数。修复加载失败请用新版本号提交完整文件。ui 数组使用 {slot,file}，page/widget/overlay 指定 ui/ 内 HTML，asset 声明引用的静态文件。" + toolScopeContract + uiActionContract + feedbackHint, z.toJSONSchema(upsertSchema),
      args => host.upsert(args)),
    defineTool("app_extension_toggle", "启用、停用或重载扩展。", { ...byId, properties: { extId, action: { enum: ["enable","disable","reload"] } }, required: ["extId","action"] },
      args => {
        const action = args.action;
        if (action !== "enable" && action !== "disable" && action !== "reload") return badArguments("请指定启停或重载操作");
        return host.toggle(idOf(args), action);
      }),
    defineTool("app_extension_delete", "删除扩展的代码与专属存储。", byId, args => host.delete(idOf(args))),
  ] : [];
  return [...listTools, ...roleWriteTools, ...resourceWriteTools, ...extensionTools];
}

function defineTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handler: (
    args: Record<string, unknown>,
    context: ConversationToolContext,
  ) => Promise<unknown> | unknown,
  recordWhen?: (args: Record<string, unknown>) => boolean,
  describeFeed?: (
    args: Record<string, unknown>,
    result: unknown,
  ) => Record<string, string | number | boolean | null> | undefined,
): ConversationTool {
  return {
    name,
    description,
    inputSchema,
    // 跨角色查阅须进入可回溯的工具证据表，其余管理操作沿用内部步骤回执。
    ...(recordWhen ? { recorded: recordWhen } : {}),
    source: "admin",
    async execute(args, context): Promise<ConversationToolOutcome> {
      if (recordWhen?.(args)) {
        context.checkDispatch?.();
        context.onDispatch?.();
      }
      try {
        if (needsCredentialEntry(name, args))
          throw new AppError(409, "CREDENTIALS_VIA_SETTINGS_ONLY", "请在系统设置中填写凭据，完成后继续办理");
        const result = await handler(args, context);
        const feedMeta = describeFeed?.(args, result);
        return {
          status: "success",
          rawResponse: result,
          adaptedResult: result,
          ...(feedMeta ? { feedMeta } : {}),
        };
      } catch (error) {
        const code =
          error instanceof AppError
            ? error.code
            : error instanceof Error && "code" in error
              ? String((error as { code?: unknown }).code)
              : "ADMIN_TOOL_FAILED";
        const probe = diagnosticOnly(name, args.action);
        const message = probe ? "探测失败，请在设置页检查服务、地址、运行环境及凭据" :
          error instanceof Error ? error.message : "内部管理操作失败";
        const details =
          !probe && error instanceof AppError && code !== "RESOURCE_CREDENTIAL_STALE" ? (error.details ?? null) : null;
        return {
          status: "failed",
          diagnosticCode: code,
          adaptedResult: {
            error: { code, message, ...(details === null ? {} : { details }) },
          },
          error: { code, message },
        };
      }
    },
  };
}

function badArguments(message: string): never {
  throw new AppError(400, "INVALID_TOOL_ARGUMENTS", message);
}

function stringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function integerArg(args: Record<string, unknown>, key: string): number | null {
  const value = args[key];
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit).join("")}…`;
}
