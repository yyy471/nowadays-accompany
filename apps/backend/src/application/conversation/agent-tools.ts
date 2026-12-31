import { assertAutonomyFinish } from "./autonomy-outcome-classifier.js";
import { diaryToolPage } from "../memory/memory-read-projection.js";
import { shareArguments } from "../../domain/proactive-share.js";
import { rethinkSchema, rethinkToolSchema } from "../../domain/memory-rethink.js";
import { preferenceProposalSchema } from "../../domain/learned-preference.js";
import type { ExperienceAudience } from "../../domain/experience-visibility.js";
import path from "node:path";
import {
  eventCorrectionSchema,
  memorySearchRequestSchema,
  summaryCorrectionSchema,
} from "../../domain/memory.js";
import {
  AppError,
  SkillNotFoundError,
} from "../../domain/errors.js";
import type {
  ConversationTool,
  ConversationToolOutcome,
  SkillBrief,
} from "../../domain/conversation.js";
import { runSkillScriptProcess } from "../../skills/script-runner.js";
import { TOOL_RESULT_LIMIT, failedOutcome, safeMessage, truncateText, truncateValue } from "../../domain/tool-outcome.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { RoleExchangeService } from "./role-exchanges.js";
import type { PeerContext } from "./peer-contact.js";
import type { AutonomyService } from "./autonomy-service.js";
import { AutonomyScheduleService } from "./autonomy-schedule-service.js";
import { managedPiCommand, McpToolClient, type McpDiscoveryContext } from "../../mcp/client.js";
import { isRemoteMcpConfig, managedBrowserCommand, mcpConfigSchema, type McpConfig } from "../../domain/resource.js";
import type { OutboundNetwork } from "../../model/outbound-network.js";
import { discoverMcpTools, legacyMcpName, mcpPrivateValues, maskMcpPrivateText } from "../../mcp/tool-catalog.js";
import { browserMcpTools, externalMcpTool } from "./mcp-tool.js";
import { taskToolResources } from "../resources/task-tool-resources.js";
import { SkillLibrary } from "../../skills/skill-library.js";
import { officialId, validOfficialSource } from "../../skills/official-skill.js";
import { materialTool } from "./material-tool.js";
import { controlPlan } from "./task-plan-control.js";
import { getTaskPlan } from "../../storage/conversation/task-plans.js";
import { matchesFields } from "../../domain/task-plan.js";
import type { AdminToolServices } from "../role/admin-services.js";
import { createAdminTools } from "../role/admin-tools.js";
import type { AgentToolCatalog } from "./tool-catalog-types.js";
import type { RegisterPreparationCleanup } from "./turn-preparation.js";
import { needsCredentialEntry } from "../role/admin-credentials.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import type { RoleAccess } from "../role/role-access.js";
import {
  historyLookupTool,
  type WebToolProjection,
} from "./conversation-history.js";
import type {
  MessageAttachmentService,
  ViewImageReference,
} from "./message-attachment-service.js";
import { DEFAULT_WEB_PAGE_CHARS, webPageUrl, type WebReadingRequest } from "../../domain/web-reading.js";
import { listWebReadingPositions, webSourceLocations } from "../../storage/conversation/web-reading.js";
import { WORLDBOOK_LOOKUP_QUERY_LIMIT, WORLDBOOK_LOOKUP_TOOL } from "../../domain/worldbook.js";

export interface LoadAgentToolsInput {
  /** 角色依据私下往事发言时，只提供本地只读能力，检索词不出站。 */
  localRoomOnly?: boolean;
  signal?: AbortSignal;
  registerCleanup?: RegisterPreparationCleanup;
  taskId?: string | null;
  exchanges?: RoleExchangeService;
  exchangeTurn?: { sessionId: string; after: number } | null;
  peerExchange?: { shown: PeerContext; openingWake: string | null } | undefined;
  audience?: ExperienceAudience;
  roleId: string;
  appStore: AppStore;
  roleAccess: RoleAccess;
  memory: MemoryQueryService;
  autonomy?: AutonomyService | null;
  allowSchedules?: boolean;
  allowAutonomyShare?: boolean;
  concern?:import("../../domain/concern-signal.js").ConcernSignal;
  shareThread?: (topic: string | undefined, content: string) => string | undefined;
  /** 独处活动的写作场景，与是否允许主动分享分别判断。 */
  soloActivity?: boolean;
  desktopRequest?: boolean;
  /** 重启后只接回已有回执，不恢复用户可能已经停止的电脑动作。 */
  freshPcTurn?: boolean;
  reflection?: boolean;
  continuationResourceIds?: readonly string[];
  legacyResourceIds?: readonly string[];
  appRoot: string;
  workspaceDir: string;
  /** DL-232：对话附件、通用看图与成品交付服务。 */
  attachments?: MessageAttachmentService | null;
  /** 预置默认助手（夏澄）专用：内部管理工具依赖的应用服务。 */
  admin?: AdminToolServices | null;
  outbound?: OutboundNetwork;
  readWebToolProjection?: WebToolProjection;
}

export { runSkillScriptProcess } from "../../skills/script-runner.js";

export function worldbookLookupTool(binding: {
  roleId: string;
  executionId: string;
  revision: number;
}): ConversationTool {
  return {
    name: WORLDBOOK_LOOKUP_TOOL,
    source: "memory",
    effect: "read",
    description: "按实体名或别称查角色知道的世界设定。可使用原话和记忆中找到的名称。返回来源与正文；没有结果时按未知处理。",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: { query: { type: "string", minLength: 1, maxLength: WORLDBOOK_LOOKUP_QUERY_LIMIT } },
    },
    execute(args, context) {
      return runTool(async () => {
        context.checkDispatch?.();
        if (context.roleId !== binding.roleId || context.executionId !== binding.executionId ||
            typeof args.query !== "string" || !args.query.trim() || args.query.trim().length > WORLDBOOK_LOOKUP_QUERY_LIMIT) {
          return failedOutcome("INVALID_TOOL_ARGUMENTS", "请提供本轮要查阅的实体名或别称");
        }
        // 图检查点与历史回执只留引用。正文随当前调用按知情范围和真实出站预算投影。
        return { status: "success", adaptedResult: { kind: WORLDBOOK_LOOKUP_TOOL, revision: binding.revision } };
      });
    },
  };
}

export async function loadAgentTools(
  input: LoadAgentToolsInput,
): Promise<AgentToolCatalog> {
  input.signal?.throwIfAborted();
  const pools: McpConnectionPool[] = [];
  try {
    return await buildAgentTools(input, pools);
  } catch (error) {
    await Promise.allSettled(pools.map(pool => pool.close()));
    throw error;
  }
}

type TurnToolBinding = Pick<LoadAgentToolsInput,
  "freshPcTurn" | "allowSchedules" | "roleAccess" | "readWebToolProjection" |
  "roleId" | "memory" | "audience" | "exchangeTurn" | "reflection" | "soloActivity" | "desktopRequest" | "autonomy" | "allowAutonomyShare" | "shareThread" | "concern">;

function canSchedule(input: TurnToolBinding) {
  return input.allowSchedules !== false && input.audience?.storyTime === undefined &&
    input.audience?.scope.kind !== "room" && input.audience?.scope.kind !== "exchange" && !input.exchangeTurn;
}

function directWindow(input: TurnToolBinding) {
  const audience = input.audience;
  return input.desktopRequest && !input.soloActivity && !input.exchangeTurn && audience?.scope.kind === "direct" && audience.actorId === input.roleId
    ? audience.scope.windowId : undefined;
}

function turnMemoryTools(input: TurnToolBinding): ConversationTool[] {
  const { roleId, memory, audience } = input;
  const exchange = input.exchangeTurn || audience?.scope.kind === "exchange";
  if (exchange) return [memoryQueryTool(roleId, memory, ["search", "event", "evidence"], audience)];
  const query = memoryQueryTool(roleId, memory, ALL_MEMORY_QUERY_ACTIONS, audience);
  if (audience?.scope.kind === "room") return [query];
  // 房间、互聊都不能借窗口历史绕过本轮听众。续接任务时也重绑原话读取的剧情时钟。
  return [historyLookupTool(roleId, input.roleAccess, input.readWebToolProjection, audience),
    memoryWriteTool(roleId, memory, audience, input), query];
}

function finishSpec({ quiet, lived }: { quiet: boolean; lived: boolean }) {
  return {
    description: quiet ? "结束本次独处，无事时用 quiet 安静留白，不写正文。" : "结束本次独处。",
    inputSchema: {
      type: "object", required: ["outcome"], additionalProperties: false,
      properties: {
        outcome: {
          type: "string", enum: [...(quiet ? ["quiet"] : []), "noted", "produced", ...(lived ? ["lived"] : [])],
          description: "noted 可附简短笔记 digest，produced 仅用于已有实物凭据的成果。" +
            (lived ? "lived 必填 digest，仅限虚构生活中本人当下的动作和取舍，不能补写过去、替人做主、改动共有场景或代替现实操作。" : ""),
        },
        digest: { type: "string", maxLength: 360 },
      },
    },
  };
}

/** 任务可复用工具目录，收尾资格只属于这次执行。保留目录原有席位和执行时的二次校验。 */
export function bindAutonomyFinish(tools: ConversationTool[], access?: { quiet: boolean; lived: boolean }) {
  return tools.flatMap(tool => tool.name !== "autonomy_finish" ? [tool] :
    access ? [{ ...tool, ...finishSpec(access) }] : []);
}

/** 任务目录保留外部资源。每次执行按当前唤醒身份和听众重建本地工具的定义与执行闭包。 */
export function rebindTaskTools(base: AgentToolCatalog, input: TurnToolBinding): AgentToolCatalog {
  const memory = new Map(turnMemoryTools(input).map(t => [t.name, t]));
  const share = input.allowAutonomyShare && input.autonomy && base.tools.some(t => t.name === "autonomy_share")
    ? autonomyShareTool(input.roleId, input.autonomy, input.shareThread,input.concern) : null;
  return {
    ...base,
    get tools() {
      // 仅替换原目录已有的席位，不能因重新绑定增加授权或丢失动态刷新的工程工具。
      return base.tools.flatMap(tool => {
        if (tool.directOnly && !directWindow(input)) return [];
        if (!input.freshPcTurn && tool.source === "mcp" && tool.name.startsWith("pc_")) return [];
        if (tool.name==="autonomy_finish" && !input.soloActivity) return [];
        if (tool.name.startsWith("autonomy_schedule") && !canSchedule(input)) return [];
        if (tool.name === "autonomy_share") return share ? [share] : [];
        if (tool.source === "memory" && (tool.name === "history_lookup" || tool.name === "memory_query" || tool.name === "memory_write")) {
          const current = memory.get(tool.name);
          return current ? [current] : [];
        }
        return [tool];
      });
    },
    close: () => base.close(),
  };
}

async function buildAgentTools(input: LoadAgentToolsInput, mcpPools: McpConnectionPool[]): Promise<AgentToolCatalog> {
  const warnings: string[] = [];
  const inRoom = input.audience?.scope.kind === "room";
  const peer = input.peerExchange;
  if (peer) {
    const { exchanges, exchangeTurn } = input;
    if (!exchanges || input.audience?.scope.kind !== "exchange" ||
        input.audience.scope.sessionId !== (peer.openingWake ?? exchangeTurn?.sessionId))
      throw new AppError(403, "ROLE_CONTACT_UNAVAILABLE", "仅限本次私聊");
    // 候选和接话都只交付一项绑定好的发言能力。沿用单次投递的计费、回执隔离和收尾逻辑。
    const opening = peer.openingWake !== null;
    const preparing = opening && peer.shown.purpose === "plan";
    const reply: ConversationTool = {
      name: "role_chat_reply", source: "autonomy", delivers: true,
      description: opening ? "如果愿意，与本次指定的熟人开启一次私聊。不想打扰时不调用。" :
        "向这位熟人发送一轮私聊，可以同时结束对话。不想回复时不调用。",
      inputSchema: {
        type: "object", additionalProperties: false, required: opening ? ["topic","content"] : ["content"],
        properties: { content: {type: "string", minLength: 1, maxLength: 2000},
          ...(preparing && {preparation:{type:"string",minLength:1,maxLength:400,
            description:"可选。本人为原约定写好的独立材料，会附在私信后。只写原当事人都能看的成果。"}}),
          ...(opening ? {topic: {type:"string", minLength:1, maxLength:120}} : {endConversation: {type:"boolean"}}) },
      },
      execute: (args, context) => runTool(async () => {
        context.checkDispatch?.();
        if (context.roleId !== input.roleId || context.autonomous !== true)
          return failedOutcome("ROLE_CONTACT_UNAVAILABLE", "仅限本次私聊");
        if (typeof args.content !== "string" || (args.preparation !== undefined && typeof args.preparation !== "string") ||
            Object.keys(args).some(key => key !== "content" && !(preparing && key === "preparation") &&
            key !== (opening ? "topic" : "endConversation")) ||
            (opening ? typeof args.topic !== "string" : args.endConversation !== undefined && typeof args.endConversation !== "boolean"))
          return failedOutcome("INVALID_TOOL_ARGUMENTS", "请按本轮要求发言，不可更换收件人");
        const claim = {executionId: context.executionId, shown: peer.shown};
        if (peer.openingWake)
          exchanges.openContact(input.roleId, peer.openingWake, claim, args.topic as string, args.content, args.preparation);
        else
          exchanges.reply(input.roleId, exchangeTurn!.sessionId, exchangeTurn!.after, args.content, args.endConversation === true, claim);
        return {status: "success", adaptedResult: {delivered: true}};
      }),
    };
    return { tools: [reply], skillBriefs: [], warnings, close: async () => {} };
  }
  if (inRoom && input.localRoomOnly) {
    return {
      tools: [
        memoryQueryTool(input.roleId, input.memory, ALL_MEMORY_QUERY_ACTIONS, input.audience, "local"),
        wardrobeListTool(input.roleId, input.roleAccess),
      ],
      skillBriefs: [], warnings, close: async () => {},
    };
  }
  const memory = turnMemoryTools(input);
  const tools: ConversationTool[] = [
    ...memory,
    stateUpdateTool(input.roleId, input.roleAccess),
    wardrobeListTool(input.roleId, input.roleAccess),
    taskControlTool(input.roleId, input.roleAccess),
    toolReconcileTool(input.roleId, input.roleAccess),
    ...(input.attachments
      ? [
          viewImageTool(input.roleId, input.attachments),
          attachmentInspectTool(input.roleId, input.attachments),
          deliverFileTool(input.roleId, input.workspaceDir, input.attachments),
        ]
      : []),
  ];
  const exchanges = input.exchanges;
  const bound = input.exchangeTurn;
  if (exchanges && bound) {
    const reply: ConversationTool = {
      name: "role_chat_reply", source: "autonomy", description: "向本次角色间会话发送一轮发言，可同时结束对话。",
      delivers: true,
      inputSchema: { type: "object", properties: { content: { type: "string" }, endConversation: { type: "boolean" } }, required: ["content"] },
      execute: (args, context) => runTool(async () => {
        context.checkDispatch?.();
        if (typeof args.content !== "string" || (args.endConversation !== undefined && typeof args.endConversation !== "boolean"))
          return failedOutcome("INVALID_TOOL_ARGUMENTS", "请提供发言和可选的结束标记");
        const result = exchanges.reply(input.roleId, bound.sessionId, bound.after, args.content, args.endConversation === true);
        return { status: "success", adaptedResult: result };
      }),
    };
    return { tools: [reply, ...memory], skillBriefs: [], warnings: [], close: async () => {} };
  }
  let adminSeat = false;
  let managedEngineering: AdminToolServices["managedEngineering"];
  const extensions = input.admin?.extensions;
  if (input.admin !== undefined && input.admin !== null) {
    let builtinKey: string | null = null;
    try {
      const role = input.roleAccess.withStore(input.roleId, (storage) =>
        storage.business.getRole(input.roleId),
      );
      builtinKey = role.builtinKey;
    } catch {
      // 角色档案读不到时不挂载管理工具，交由后续正常错误路径处理。
      builtinKey = null;
    }
    // 主角色仍能在原房间派发和接回托管工程。管理工具会读取作者底稿和其他窗口的原话，只在房间外挂载。
    const builtinAdmin = isAdminSeat(builtinKey);
    if (builtinAdmin) managedEngineering = input.admin.managedEngineering;
    adminSeat = builtinAdmin && !inRoom;
    const windowId = directWindow(input);
    if (windowId && input.freshPcTurn && input.admin.pcTools) tools.push(...input.admin.pcTools.forWindow(input.roleId, windowId));
    if (adminSeat) {
      if (windowId && input.admin.delegation) tools.push(...input.admin.delegation.forWindow(input.roleId, windowId));
      if (exchanges) tools.push({
        name: "app_role_chat_start", source: "admin", description: "就指定话题与另一角色发起一次有界对话。默认最多 6 轮。",
        requiresTask: true, countsAsProgress: true,
        inputSchema: { type: "object", properties: { targetRoleId: { type: "string" }, topic: { type: "string" },
          opening: { type: "string" }, maxTurns: { type: "integer", minimum: 2, maximum: 12 } }, required: ["targetRoleId","topic","opening"] },
        execute: (args, context) => runTool(async () => {
          context.checkDispatch?.();
          if (typeof args.targetRoleId !== "string" || typeof args.topic !== "string" || typeof args.opening !== "string" ||
            (args.maxTurns !== undefined && typeof args.maxTurns !== "number")) return failedOutcome("INVALID_TOOL_ARGUMENTS", "请提供目标角色、话题和开场白");
          const result = exchanges.start(input.roleId,args.targetRoleId,args.topic,args.opening,args.maxTurns,
            context.autonomous ? context.executionId : undefined);
          return { status: "success", adaptedResult: result };
        }),
      });
      tools.push(
        ...createAdminTools({
          ...input.admin,
          builtinRoleId: input.roleId,
        }),
      );
    }
  }
  if (!inRoom && input.audience?.scope.kind!=="exchange" && !input.exchangeTurn && input.autonomy !== null && input.autonomy !== undefined) {
    if (canSchedule(input)) {
      tools.push(autonomyScheduleTool(input.roleId, input.autonomy, input.roleAccess));
      for (const operation of ["list","update","cancel"] as const) tools.push(scheduleManagementTool(input.roleId,input.autonomy,operation));
    }
    if (input.soloActivity) tools.push({
      name:"autonomy_finish",source:"autonomy",...finishSpec({ quiet: false, lived: false }),
      execute:(args,context)=>runTool(async()=>{
        const outcome=args.outcome;
        if (!context.autonomous || context.roleId!==input.roleId ||
            (outcome!=="quiet" && outcome!=="noted" && outcome!=="produced" && outcome!=="lived"))
          return failedOutcome("AUTONOMY_FINISH_PROTECTED","仅限普通自主活动");
        context.checkDispatch?.();
        const noteHash = input.roleAccess.withStore(input.roleId, ({ business }) =>
          assertAutonomyFinish(business.db, input.roleId, context.executionId, outcome, args.digest));
        return { status: "success", adaptedResult: { outcome }, ...(noteHash && { feedMeta: { noteHash } }) };
      }),
    });
    if (input.allowAutonomyShare === true) {
      tools.push(autonomyShareTool(input.roleId, input.autonomy, input.shareThread,input.concern));
    }
  }
  const skillBriefs: SkillBrief[] = [];
  const skillResourceIds: string[] = [];
  const systemId = officialId(input.appStore);
  let engineeringTools: ConversationTool[] = [];
  const readEngineering = async (taskId?: string | null, preparation?: McpDiscoveryContext) => {
    if (!managedEngineering) return;
    try {
      const found = await managedEngineering.tools(input.roleId, taskId, preparation);
      preparation?.signal.throwIfAborted();
      engineeringTools = found;
    } catch (error) {
      preparation?.signal.throwIfAborted();
      engineeringTools = [];
      warnings.push("工程服务不可用，" + safeMessage(error));
    }
  };
  // 首次让出执行权前取定授权，等待期间新绑定的目录不进入这一轮。
  const { paths, resources } = input.roleAccess.withStore(input.roleId, ({ business, paths }) => ({
    paths, resources: taskToolResources(input.appStore, business.listRoleBindings(input.roleId), input.continuationResourceIds ?? []),
  }));
  await readEngineering(input.taskId, input.signal && input.registerCleanup
    ? { signal: input.signal, registerCleanup: input.registerCleanup } : undefined);
  input.signal?.throwIfAborted();
  const mcpTools: ConversationTool[] = [];
  const retained = new Set(input.legacyResourceIds);
  let legacyComplete = !!input.taskId && [...retained].every(id => {
    try { return input.appStore.getResource(id).kind !== "mcp" || resources.some(resource => resource.resourceId === id); }
    catch { return false; }
  });
  for (const resource of resources) {
    input.signal?.throwIfAborted();
    if (resource.kind === "skill") {
      const library = skillLibraryFor(
        input.appStore,
        input.appRoot,
        resource.resourceId,
      );
      if (library === null) {
        warnings.push(resource.resourceId === systemId ? "官方 Skill 文件缺失或版本不符，请修复安装" :
          `Skill 资源 ${resource.name} 缺少 sourcePath`);
        continue;
      }
      const warn = (directory: string) => warnings.push(`Skill 资源 ${resource.name} 的 ${directory} 无法读取`);
      try {
        const metadata = library.list(warn);
        if (metadata.length) skillResourceIds.push(resource.resourceId);
        skillBriefs.push(...metadata.map(m => ({ ...m, resourceId: resource.resourceId,
          ...(resource.resourceId === systemId && { official: true }) })));
      } catch {
        warn("目录");
      }
      continue;
    }
    if (resource.kind === "mcp") {
      const config = readMcpConfig(input.appStore, resource.resourceId);
      if (config === null) {
        if (retained.has(resource.resourceId)) legacyComplete = false;
        warnings.push(`MCP 资源 ${resource.name} 配置不完整`);
        continue;
      }
      if (!isRemoteMcpConfig(config) && config.command === managedPiCommand) {
        continue;
      }
      if (!isRemoteMcpConfig(config) && config.command === managedBrowserCommand) {
        const browser = input.admin?.browser;
        if (browser) mcpTools.push(...browserMcpTools(paths, resource.resourceId, browser));
        continue;
      }
      let release: (() => Promise<void>) | undefined;
      try {
        const client = await McpToolClient.connect(
          withWorkspaceEnv(config, input.workspaceDir),
          {
            cwd: input.workspaceDir,
            ...(input.signal && { signal: input.signal }),
            ...(input.outbound && { outbound: input.outbound }),
          },
        );
        // 初始化只做目录发现。发现期间其他分支失败时也能立即关闭连接。
        const close = () => client.close();
        release = input.registerCleanup?.(close) ?? close;
        input.signal?.throwIfAborted();
        const serverTools = await discoverMcpTools(client, resource.resourceId, resource.name, input.signal ? { signal: input.signal } : undefined);
        input.signal?.throwIfAborted();
        const pool = new McpConnectionPool(
          input.appStore,
          resource.resourceId,
          input.workspaceDir,
          input.outbound,
        );
        mcpPools.push(pool);
        mcpTools.push(
          ...serverTools.map((tool, index) => ({
            ...externalMcpTool(paths, tool, pool),
            ...(retained.has(resource.resourceId) && { legacyMcpName: legacyMcpName(resource.name, index, tool.original) }),
          })),
        );
      } catch (error) {
        input.signal?.throwIfAborted();
        if (retained.has(resource.resourceId)) legacyComplete = false;
        const secretValues = mcpPrivateValues(config);
        warnings.push(
          `MCP 资源 ${resource.name} 不可用：${maskMcpPrivateText(safeMessage(error), secretValues)}`,
        );
      } finally {
        await release?.().catch(() => {});
      }
    }
  }
  const hasExternalMcp = mcpTools.length > 0;
  if (!legacyComplete) for (const tool of mcpTools) delete tool.legacyMcpName;
  // 网页阅读进度覆盖角色的所有窗口，包含私下查过的完整网址和查询词。
  if (!inRoom && (adminSeat || hasExternalMcp)) {
    tools.push(webReadingTool(input.roleId, input.roleAccess));
  }
  tools.push(...mcpTools);
  if (!inRoom && systemId && skillResourceIds.includes(systemId)) {
    tools.push(materialTool(input));
    if (adminSeat && input.admin?.roleTransfer) tools.push(materialTool(input, true));
  }
  if (skillResourceIds.length > 0) {
    tools.push(
      skillReadTool(input.appStore, input.appRoot, skillResourceIds),
      skillRunTool(
        input.appStore,
        input.appRoot,
        skillResourceIds,
        input.workspaceDir,
      ),
    );
  }
  return {
    get tools() {
      if (!extensions) return [...tools, ...engineeringTools];
      const caller = { adminSeat, roleId: input.roleId };
      const registered = extensions.tools(caller).map(({ extId, spec }): ConversationTool => ({
        ...spec, name: `ext_${extId}__${spec.name}`, source: "extension", recorded: true,
        execute: (args, context) => runTool(async () => {
          context.checkDispatch?.();
          const result = extensions.call(extId, spec.name, caller, args, {
            executionId: context.executionId, windowId: context.windowId,
            taskId: context.taskId, autonomous: context.autonomous ?? false,
          }, context.onDispatch);
          return { status: "success", adaptedResult: await result };
        }),
      }));
      return [...tools, ...engineeringTools, ...registered];
    },
    skillBriefs: dedupeSkills(skillBriefs),
    resourceIds: resources.map(resource => resource.resourceId),
    ...(managedEngineering && { refreshEngineering: readEngineering }),
    warnings,
    async close() {
      await Promise.all(mcpPools.map((pool) => pool.close()));
    },
  };
}

function skillLibraryFor(
  appStore: AppStore,
  appRoot: string,
  resourceId: string,
  relative?: string,
): SkillLibrary | null {
  let resource;
  try {
    resource = appStore.getResource(resourceId);
  } catch {
    return null;
  }
  if (resource.kind !== "skill") {
    return null;
  }
  const sourcePath =
    typeof resource.config.sourcePath === "string"
      ? resource.config.sourcePath
      : "";
  if (sourcePath.length === 0 || !validOfficialSource(appStore, resourceId, sourcePath, relative)) {
    return null;
  }
  return new SkillLibrary(
    path.isAbsolute(sourcePath)
      ? sourcePath
      : path.resolve(appRoot, sourcePath),
  );
}

function readMcpConfig(
  appStore: AppStore,
  resourceId: string,
): McpConfig | null {
  let resource;
  try {
    resource = appStore.getResource(resourceId);
  } catch {
    return null;
  }
  if (resource.kind !== "mcp") {
    return null;
  }
  const parsed = mcpConfigSchema.safeParse(resource.config);
  return parsed.success ? parsed.data : null;
}

function withWorkspaceEnv(
  config: McpConfig,
  workspaceDir: string,
): McpConfig {
  if (isRemoteMcpConfig(config)) {
    return config;
  }
  return {
    ...config,
    env: { ...config.env, NOWADAYS_WORKSPACE: workspaceDir },
  };
}

const ALL_MEMORY_QUERY_ACTIONS = [
  "search",
  "event",
  "evidence",
  "summary",
  "summary_evidence",
  "diary",
] as const;

type MemoryQueryAction = (typeof ALL_MEMORY_QUERY_ACTIONS)[number];

// 查询与按 ID 取原文共用一个工具。仅在有检索词时清理其他动作的空占位，非空范围仍按原契约校验。
function memorySearchArgs(args: Record<string, unknown>) {
  const { action: _action, ...rest } = args;
  if (typeof rest.query !== "string" || !rest.query.trim()) return rest;
  for (const key of ["eventId", "summaryId", "diaryId", "evidenceId", "windowId", "dateFrom", "dateTo"]) {
    if (rest[key] === "") delete rest[key];
  }
  for (const key of ["fromSequence", "toSequence", "fromChar"]) {
    if (rest[key] === 0) delete rest[key];
  }
  // maxChars 仅指原文分页长度，不改变搜索页数、过滤条件或查阅范围。
  if (Number.isSafeInteger(rest.maxChars)) delete rest.maxChars;
  return rest;
}

function memoryQueryTool(
  roleId: string,
  memory: MemoryQueryService,
  allowedActions: readonly MemoryQueryAction[] = ALL_MEMORY_QUERY_ACTIONS,
  audience?: ExperienceAudience,
  searchMode: "local" | "hybrid" = "hybrid",
): ConversationTool {
  const allowsAll = allowedActions.length === ALL_MEMORY_QUERY_ACTIONS.length;
  return {
    name: "memory_query",
    checkKinds: ["readback", "result"],
    source: "memory",
    description: allowsAll ? "检索记忆，查阅事件、证据、日摘要和日记。" : "检索并查阅事件与证据。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...allowedActions] },
        query: { type: "string" },
        types: {
          type: "array",
          items: { type: "string", enum: ["event", "daily_summary", "diary"] },
        },
        people: { type: "array", items: { type: "string" } },
        topics: { type: "array", items: { type: "string" } },
        places: { type: "array", items: { type: "string" } },
        emotions: { type: "array", items: { type: "string" } },
        sources: { type: "array", items: { type: "string" } },
        dateFrom: { type: "string" },
        dateTo: { type: "string" },
        limit: { type: "integer" },
        eventId: { type: "string" },
        evidenceId: { type: "string" },
        ...(allowsAll
          ? {
              summaryId: { type: "string" },
              windowId: { type: "string" },
              fromSequence: { type: "integer" },
              toSequence: { type: "integer" },
              diaryId: { type: "string" },
              fromChar: { type: "integer" },
              maxChars: { type: "integer" },
            }
          : {}),
      },
      required: ["action"],
    },
    async execute(args, context) {
      return runTool(async () => {
        const action = stringArg(args, "action") as MemoryQueryAction | null;
        if (!action || !allowedActions.includes(action)) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            `memory_query 不支持的 action：${String(args.action ?? "")}`,
          );
        }
        if (action === "search") {
          const parsed = memorySearchRequestSchema.safeParse(memorySearchArgs(args));
          if (!parsed.success) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_query(search) 参数不符合检索契约",
            );
          }
          try {
            const lookup = { mode: "agent" as const, audience, executionId: context.executionId };
            const result = searchMode === "local"
              ? memory.search(roleId, parsed.data, lookup)
              : await memory.searchHybrid(roleId, parsed.data, lookup);
            // 正文版本只随内部读取凭据保留，不写入原始或模型可见的搜索结果。
            const items = result.items.map(({ diaryHash: _hash, ...item }) => item);
            return {
              status: "success",
              rawResponse: { action: "search", ...result, items },
              memoryReads: result.items.map(({ type, id, diaryHash }) => ({
                type,
                id,
                retrievalId: result.retrievalId,
                ...(diaryHash && { diaryHash }),
              })),
              adaptedResult: {
                action: "search",
                status: !result.items.length && !result.facts?.length ? "no_match" : "succeeded",
                ...(result.facts?.length && {facts: result.facts}),
                retrievalId: result.retrievalId,
                items,
              },
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "event") {
          const eventId = stringArg(args, "eventId");
          if (!eventId) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "memory_query(event) 需要 eventId");
          }
          try {
            const event = memory.getEvent(roleId, eventId, audience);
            return {
              status: "success",
              rawResponse: { action: "event", ...event },
              memoryReads: [{ type: "event", id: eventId }],
              adaptedResult: truncateValue({ action: "event", ...event }, TOOL_RESULT_LIMIT),
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "evidence") {
          const evidenceId = stringArg(args, "evidenceId");
          if (!evidenceId) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "memory_query(evidence) 需要 evidenceId");
          }
          try {
            const evidence = memory.getEvidence(roleId, evidenceId, { visibleMessagesOnly: true, audience });
            return {
              status: "success",
              rawResponse: { action: "evidence", ...evidence },
              adaptedResult: truncateValue({ action: "evidence", ...evidence }, TOOL_RESULT_LIMIT),
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "summary") {
          const summaryId = stringArg(args, "summaryId");
          if (!summaryId) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "memory_query(summary) 需要 summaryId");
          }
          try {
            const summary = memory.getSummary(roleId, summaryId, audience);
            return {
              status: "success",
              rawResponse: { action: "summary", ...summary },
              memoryReads: [{ type: "daily_summary", id: summaryId }],
              adaptedResult: truncateValue({ action: "summary", ...summary }, TOOL_RESULT_LIMIT),
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "summary_evidence") {
          const summaryId = stringArg(args, "summaryId");
          if (!summaryId) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_query(summary_evidence) 需要 summaryId",
            );
          }
          const windowId = stringArg(args, "windowId");
          const fromSequence = integerArg(args, "fromSequence");
          const toSequence = integerArg(args, "toSequence");
          const limit = integerArg(args, "limit");
          try {
            const items = memory.getSummaryEvidence(roleId, summaryId, {
              visibleMessagesOnly: true, audience,
              ...(windowId === null ? {} : { windowId }),
              ...(fromSequence === null ? {} : { fromSequence }),
              ...(toSequence === null ? {} : { toSequence }),
              ...(limit === null ? {} : { limit }),
            });
            return {
              status: "success",
              rawResponse: { action: "summary_evidence", summaryId, items },
              memoryReads: items.length ? [{ type: "daily_summary", id: summaryId }] : [],
              adaptedResult: truncateValue(
                {
                  action: "summary_evidence",
                  summaryId,
                  noMatch: items.length === 0,
                  items,
                },
                TOOL_RESULT_LIMIT,
              ),
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        const diaryId = stringArg(args, "diaryId");
        if (diaryId === null) {
          return failedOutcome("INVALID_TOOL_ARGUMENTS", "memory_query(diary) 需要 diaryId");
        }
        const fromChar = integerArg(args, "fromChar") ?? 0;
        const maxChars = integerArg(args, "maxChars") ?? 4000;
        if (fromChar < 0 || maxChars < 1 || maxChars > 20000) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "fromChar 需不小于 0，maxChars 需在 1 到 20000 之间",
          );
        }
        const { diaryHash, ...segment } = memory.getDiarySegment(roleId, diaryId, { fromChar, maxChars, audience });
        return {
          status: "success",
          rawResponse: { action: "diary", ...segment },
          memoryReads: segment.content ? [{ type: "diary", id: diaryId, diaryHash }] : [],
          adaptedResult: diaryToolPage(segment),
        };
      });
    },
  };
}

function webReadingTool(roleId: string, access: RoleAccess): ConversationTool {
  return {
    name: "web_reading",
    source: "memory",
    description: "查网页已读版本和区间（positions），或按原工具编号和源偏移续读已取得的网页原文（read）。续读可使用结果中的 next；源偏移为 UTF-16。",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["positions", "read"] },
        toolCallId: { type: "string", description: "原始网页工具调用编号；read 必填。" },
        url: { type: "string" },
        pageVersion: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        maxChars: { type: "integer", minimum: 2, maximum: DEFAULT_WEB_PAGE_CHARS },
      },
      additionalProperties: false,
    },
    async execute(args, context) {
      return runTool(async () => {
        const mode = args.mode ?? "positions";
        const offset = args.offset ?? 0;
        const url = webPageUrl(args.url);
        const pageVersion = stringArg(args, "pageVersion") ?? undefined;
        const reference = stringArg(args, "toolCallId");
        const maxChars = args.maxChars ?? DEFAULT_WEB_PAGE_CHARS;
        if ((mode !== "positions" && mode !== "read") ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
          typeof maxChars !== "number" || !Number.isSafeInteger(maxChars) || maxChars < 2 || maxChars > DEFAULT_WEB_PAGE_CHARS ||
          (args.url !== undefined && url === undefined) || (args.pageVersion !== undefined && !pageVersion) ||
          (args.toolCallId !== undefined && !reference) || (mode === "read" && !reference)) {
          return failedOutcome("WEB_READING_ARGUMENTS_INVALID", "网页回查参数不正确，续读需要指定原工具调用编号。");
        }
        return access.withStore(roleId, ({ business }) => {
          const toolCallId = reference === null ? null : business.resolveToolCallReference({
            roleId,
            executionId: context.executionId,
            reference,
          });
          const locations = toolCallId === null ? [] : webSourceLocations(business.db, roleId, toolCallId);
          if (reference !== null && (toolCallId === null || locations.length === 0)) {
            return failedOutcome("WEB_READING_SOURCE_NOT_FOUND", "找不到可续读的网页来源。");
          }
          if (mode === "read" && toolCallId !== null) {
            const result: WebReadingRequest = {
              kind: "web_reading",
              sourceToolCallId: toolCallId,
              request: {
                offset,
                maxChars,
                ...(url !== undefined && { url }),
                ...(pageVersion !== undefined && { pageVersion }),
              },
            };
            return { status: "success", adaptedResult: result };
          }
          return {
            status: "success",
            adaptedResult: {
              ...listWebReadingPositions(business.db, {
                roleId,
                offset,
                limit: 8,
                ...(toolCallId !== null && { toolCallId }),
                ...(url !== undefined && { url }),
                ...(pageVersion !== undefined && { pageVersion }),
              }),
              ...(toolCallId !== null && { sourceLocations: locations }),
            },
          };
        });
      });
    },
  };
}

function memoryWriteTool(
  roleId: string,
  memory: MemoryQueryService,
  audience?: ExperienceAudience,
  { reflection = false, soloActivity = false }: Pick<TurnToolBinding, "reflection" | "soloActivity"> = {},
): ConversationTool {
  return {
    name: "memory_write",
    requiresTask: true, countsAsProgress: true,
    source: "memory",
    description: "写日记，或按 expectedVersion 纠正事件和日摘要。" + (reflection
      ? "可用 propose_preference 提交有原话依据的相处偏好候选，宿主核实三条独立原件后才会采用。也可用 rethink 提交巩固候选，仅引用 memory_query 核实的原件。" : ""),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["diary", "correct_event", "correct_summary", ...(reflection ? ["propose_preference", "rethink"] : [])],
        },
        mode: {
          type: "string",
          enum: ["create", "append", "rewrite"],
        },
        diaryId: { type: "string" },
        // 正文边界只在独处时提示，接回直聊后仍使用普通工具定义。
        content: soloActivity ? {
          type: "string",
          description: "日记正文用自己的口吻，经过依亲历、来信或回执。仅有念头时写到念头为止。",
        } : { type: "string" },
        occurredAt: { type: "string" },
        eventIds: { type: "array", items: { type: "string" } },
        eventId: { type: "string" },
        summaryId: { type: "string" },
        expectedVersion: { type: "integer" },
        patch: { type: "object" },
        addEvidenceIds: { type: "array", items: { type: "string" } },
        supersedeClaimIds: { type: "array", items: { type: "string" } },
        claimReplacements: { type: "object" },
        ...(reflection && { rethink:rethinkToolSchema(), preference: {
          type:"object", description:"只提交相处偏好候选。用 memory_query 核对原话，不得用日记和摘要代替。",
          properties: {
            subjectId:{type:"string",enum:["player","self","shared"]},
            canonicalKey:{type:"string",description:"属性:原话中的对象"}, description:{type:"string"},
            confidence:{type:"number"}, sourceEvidenceIds:{type:"array",items:{type:"string"}},
          },
          required:["subjectId","canonicalKey","description","confidence","sourceEvidenceIds"],
        }}),
        summary: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
    },
    async execute(args, context) {
      return runTool(async () => {
        const action = stringArg(args, "action");
        if (action === "rethink" && reflection && audience?.scope.kind === "direct" && context.autonomous) {
          context.checkDispatch?.();
          const parsed = rethinkSchema.safeParse(args.rethink);
          if (!parsed.success) return failedOutcome("INVALID_TOOL_ARGUMENTS","仅可提交有原件依据的候选与待核冲突");
          memory.proposeRethink(roleId,parsed.data,audience);
          return {status:"success",adaptedResult:{action,submitted:true}};
        }
        if (action === "propose_preference" && reflection && audience?.scope.kind === "direct") {
          context.checkDispatch?.();
          const parsed = preferenceProposalSchema.safeParse(args.preference);
          if (!parsed.success) return failedOutcome("INVALID_TOOL_ARGUMENTS","请提供偏好候选和原话依据");
          memory.proposePreference(roleId,parsed.data,audience);
          // 不向模型泄露锁定、删除或抑制状态，也不回显候选文案。
          return {status:"success",adaptedResult:{action,submitted:true}};
        }
        if (action === "diary") {
          // 调用身份由宿主持有，模型参数不能指定或改写幂等键。
          const step = context.internalStepKey ?? context.toolCallId;
          if (!step) return failedOutcome("DIARY_OPERATION_ID_MISSING", "日记工具缺少调用编号");
          const operationId = `diary:${step}`;
          const content = stringArg(args, "content");
          if (!content) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "memory_write(diary) 需要 content");
          }
          const mode = args.mode === undefined ? "create" : stringArg(args, "mode");
          if (mode !== "create" && mode !== "append" && mode !== "rewrite") {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_write(diary) 的 mode 必须为 create、append 或 rewrite",
            );
          }
          const eventIds = Array.isArray(args.eventIds)
            ? args.eventIds.filter((value): value is string => typeof value === "string")
            : undefined;
          try {
            if (mode === "append" || mode === "rewrite") {
              const diaryId = stringArg(args, "diaryId");
              if (!diaryId) {
                return failedOutcome(
                  "INVALID_TOOL_ARGUMENTS",
                  "memory_write(diary) 在 append 或 rewrite 时需要 diaryId",
                );
              }
              const diary = memory.updateDiary(roleId, diaryId, {
                operationId,
                mode,
                content,
                ...(eventIds === undefined ? {} : { eventIds }),
              }, audience);
              return {
                status: "success",
                rawResponse: {
                  action: "diary",
                  diaryId: diary.diaryId,
                  relativePath: diary.relativePath,
                  mode,
                },
                adaptedResult: {
                  action: "diary",
                  diaryId: diary.diaryId,
                  relativePath: diary.relativePath,
                  experienceDate: diary.experienceDate,
                  mode,
                  updatedAt: diary.updatedAt,
                },
              };
            }
            const diary = memory.createDiary(roleId, {
              operationId,
              content,
              ...(typeof args.occurredAt === "string" ? { occurredAt: args.occurredAt } : {}),
              ...(eventIds === undefined ? {} : { eventIds }),
            }, audience, soloActivity && context.autonomous ? context.executionId : undefined);
            return {
              status: "success",
              rawResponse: {
                action: "diary",
                diaryId: diary.diaryId,
                relativePath: diary.relativePath,
                mode,
              },
              adaptedResult: {
                action: "diary",
                diaryId: diary.diaryId,
                relativePath: diary.relativePath,
                experienceDate: diary.experienceDate,
                mode,
              },
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "correct_event") {
          const eventId = stringArg(args, "eventId");
          if (!eventId) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_write(correct_event) 需要 eventId",
            );
          }
          const parsed = eventCorrectionSchema.safeParse({
            expectedVersion: args.expectedVersion,
            patch: args.patch ?? {},
            ...(Array.isArray(args.addEvidenceIds) ? { addEvidenceIds: args.addEvidenceIds } : {}),
            ...(args.supersedeClaimIds === undefined ? {} : { supersedeClaimIds: args.supersedeClaimIds }),
            ...(args.claimReplacements === undefined ? {} : { claimReplacements: args.claimReplacements }),
            ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          });
          if (!parsed.success) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_write(correct_event) 参数不符合纠错契约",
            );
          }
          try {
            const updated = memory.correctEvent(roleId, eventId, parsed.data, "agent_correction", audience);
            return {
              status: "success",
              rawResponse: { action: "correct_event", ...updated },
              adaptedResult: { action: "correct_event", ...updated },
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        if (action === "correct_summary") {
          const summaryId = stringArg(args, "summaryId");
          if (!summaryId) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_write(correct_summary) 需要 summaryId",
            );
          }
          const parsed = summaryCorrectionSchema.safeParse({
            expectedVersion: args.expectedVersion,
            summary: args.summary,
            ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          });
          if (!parsed.success) {
            return failedOutcome(
              "INVALID_TOOL_ARGUMENTS",
              "memory_write(correct_summary) 参数不符合纠错契约",
            );
          }
          try {
            const updated = memory.correctSummary(roleId, summaryId, parsed.data, "agent_correction", audience);
            return {
              status: "success",
              rawResponse: { action: "correct_summary", ...updated },
              adaptedResult: { action: "correct_summary", ...updated },
            };
          } catch (error) {
            return failedOutcome(errorCode(error), safeMessage(error));
          }
        }
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          `memory_write 不支持的 action：${String(args.action ?? "")}`,
        );
      });
    },
  };
}

function scheduleManagementTool(roleId:string,autonomy:AutonomyService,operation:"list"|"update"|"cancel"):ConversationTool {
  return {
    name:"autonomy_schedule_"+operation,source:"autonomy",requiresTask:operation!=="list",
    description:operation==="list"?"按到期时间查看最近八条私人安排。":"凭日程编号及当前版本"+(operation==="cancel"?"取消":"调整")+"自己的计划。用户委托须有本轮明确授权。",
    inputSchema:{type:"object",additionalProperties:false,properties:operation==="list"?{}:{
      scheduleId:{type:"string"},expectedRevision:{type:"integer",minimum:1},
      ...(operation==="update" && {wakeAt:{type:"string"},intent:{type:"string"}})},
      required:operation==="list"?[]:["scheduleId","expectedRevision"]},
    execute:(args,context)=>runTool(async()=>{
      context.checkDispatch?.();
      if (context.roleId!==roleId || !context.internalStepKey || args.roleId!==undefined || args.source!==undefined) return failedOutcome("AUTONOMY_SCHEDULE_PROTECTED","日程身份无效");
      if (operation!=="list" && (!Number.isSafeInteger(args.expectedRevision) || typeof args.scheduleId!=="string"))
        return failedOutcome("AUTONOMY_SCHEDULE_REVISION_CONFLICT","请先核对日程版本");
      const result=autonomy.scheduleCommand(roleId,{operation,stepKey:context.internalStepKey,executionId:context.executionId,
        ...(typeof args.scheduleId==="string" && {scheduleId:args.scheduleId,expectedRevision:Number(args.expectedRevision)}),
        ...(typeof args.intent==="string" && {intent:args.intent}),...(typeof args.wakeAt==="string" && {wakeAt:args.wakeAt})});
      return {status:"success",adaptedResult:result};
    }),
  };
}

function autonomyScheduleTool(
  roleId: string,
  autonomy: AutonomyService,
  roleAccess: RoleAccess,
): ConversationTool {
  return {
    name: "autonomy_schedule",
    requiresTask: true, countsAsProgress: true,
    source: "autonomy",
    description:
      "安排未来时间自主执行 intent；传 taskId 可续接暂停任务。",
    inputSchema: {
      type: "object",
      properties: {
        wakeAt: { type: "string" },
        intent: { type: "string" },
        taskId: { type: "string" },
      },
      required: ["wakeAt", "intent"],
    },
    async execute(args, context) {
      return runTool(async () => {
        const wakeAt = stringArg(args, "wakeAt");
        const intent = stringArg(args, "intent");
        if (!wakeAt || !intent) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "autonomy_schedule 需要 wakeAt 和 intent",
          );
        }
        if (intent.length > 2000) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "自主安排目标不能超过 2000 字",
          );
        }
        const requestedTaskId = stringArg(args, "taskId");
        if (requestedTaskId !== null) {
          if (context.taskId === null || requestedTaskId !== context.taskId) {
            return failedOutcome(
              "TASK_REFERENCE_MISMATCH",
              "autonomy_schedule 只能携带当前任务的编号",
            );
          }
        }
        try {
          context.checkDispatch?.();
          if (context.roleId!==roleId || !context.internalStepKey || args.source!==undefined || args.roleId!==undefined)
            return failedOutcome("AUTONOMY_SCHEDULE_PROTECTED","日程来源由宿主核验");
          if (!requestedTaskId) {
            const result=autonomy.scheduleCommand(roleId,{operation:"create",executionId:context.executionId,
              stepKey:context.internalStepKey,wakeAt,intent});
            return {status:"success",rawResponse:result,adaptedResult:result};
          }
          // 带任务号的唤醒不经日程命令，旧目录中的工具仍须以当前执行核验。
          roleAccess.withStore(roleId, ({ business }) => new AutonomyScheduleService(business.db, roleId)
            .assertRealClock(context.executionId));
          const wake = autonomy.scheduleWake(roleId, {
            wakeAt,
            intent,
            sourceExecutionId: context.executionId,
            // 只有明确带上任务编号才续原任务。独立计划应在本次活动完成后仍能到点执行。
            taskId: requestedTaskId,
          });
          return {
            status: "success",
            rawResponse: wake,
            adaptedResult: {
              wakeId: wake.wakeId,
              scheduledAt: wake.scheduledAt,
            },
          };
        } catch (error) {
          return failedOutcome(errorCode(error), safeMessage(error));
        }
      });
    },
  };
}

export function autonomyShareTool(
  roleId: string,
  autonomy: AutonomyService,
  shareThread?: LoadAgentToolsInput["shareThread"],
  concern?:LoadAgentToolsInput["concern"],
): ConversationTool {
  const conversationRevision = autonomy.shareRevision(roleId);
  return {
    name: "autonomy_share",
    delivers: true,
    source: "autonomy",
    description:
      "自主活动中向主窗口提出分享。topicKey 写具体话题，短期状态提供到期时间 expiresAt。只有 delivered 表示已送达，scheduled 仅已安排，superseded、expired、cancelled 均未发送，不重复催促。",
    inputSchema: {
      type: "object",
      properties: {
        content:{type:"string"},topicKey:{type:"string"},expiresAt:{type:"string",description:"ISO 8601 到期时间，含时区"},
        threadId:{type:"string"},sourceEvidenceIds:{type:"array",items:{type:"string"}},
      },
      required: ["content"],
    },
    async execute(args, context) {
      return runTool(async () => {
        if (context.autonomous !== true) {
          return failedOutcome(
            "AUTONOMY_SHARE_NOT_AUTONOMOUS",
            "只有自主活动可以主动分享",
          );
        }
        const content = stringArg(args, "content");
        if (!content) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "autonomy_share 需要 content",
          );
        }
        if (content.length > 2000) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "主动分享内容不能超过 2000 字",
          );
        }
        try {
          context.checkDispatch?.();
          const parsed = shareArguments.safeParse(args);
          if (!parsed.success) return failedOutcome("INVALID_TOOL_ARGUMENTS","请核对话题、有效期和原件编号");
          const candidateId = context.internalStepKey ?? context.toolCallId;
          const shared = autonomy.shareMessage(roleId, {
            ...parsed.data,...(concern && {concern}),executionId:context.executionId,conversationRevision,...(candidateId && {candidateId}),
          }, shareThread);
          return {
            status: "success",
            rawResponse: shared,
            adaptedResult: shared,
          };
        } catch (error) {
          return failedOutcome(errorCode(error), safeMessage(error));
        }
      });
    },
  };
}

function wardrobeListTool(roleId: string, roleAccess: RoleAccess): ConversationTool {
  return {
    name: "wardrobe_list",
    checkKinds: ["readback", "result"],
    source: "state",
    description: "查看衣柜与可用差分。",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    async execute(args, context) {
      const query = stringArg(args, "query")?.trim().toLowerCase() ?? "";
      return roleAccess.withStore(roleId, (storage) => {
        const outfits = new AppearanceStore(storage.business.db, roleId).listOutfits();
        const window = storage.business.getWindow(roleId, context.windowId);
        const current = new SceneLedgerStore(storage.business.db, roleId)
          .getWindowState(window.windowId, window.dialogueMode).state.roleAttire?.baseOutfitId
          ?? storage.business.getRole(roleId).state.outfitId;
        const items = outfits.map(outfit => ({
          outfitId: outfit.outfitId,
          name: outfit.name,
          description: outfit.description || outfit.imagePrompt || null,
          hasStandee: outfit.home !== null,
          spriteNames: outfit.sprites.map(sprite => sprite.displayName),
          sprites: outfit.sprites.map(sprite => ({ assetId: sprite.assetId, name: sprite.displayName })),
        })).filter(item => `${item.name}\n${item.description ?? ""}`.toLowerCase().includes(query));
        return {
          status: "success",
          adaptedResult: { currentBaseOutfitId: outfits.some(outfit => outfit.outfitId === current) ? current : null, items },
        };
      });
    },
  };
}

function stateUpdateTool(
  roleId: string,
  roleAccess: RoleAccess,
): ConversationTool {
  return {
    name: "state_update",
    source: "state",
    description:
      "更新角色持久状态局部补丁（patch）。",
    inputSchema: {
      type: "object",
      properties: { patch: { type: "object" } },
      required: ["patch"],
    },
    async execute(args, context) {
      const patch = args.patch;
      if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          "state_update 需要对象形式的 patch",
        );
      }
      const normalized = { ...(patch as Record<string, unknown>) };
      // 日期由后端按本轮开始决策的本地日期统一写入。
      delete normalized.outfitReviewedOn;
      if ("outfitId" in normalized) {
        const outfitId = normalized.outfitId;
        if (typeof outfitId !== "string" || outfitId.trim().length === 0) {
          return failedOutcome(
            "OUTFIT_ID_REQUIRED",
            "outfitId 必须是非空字符串",
          );
        }
        const exists = roleAccess.withStore(roleId, (storage) =>
          new AppearanceStore(
            storage.business.db,
            roleId,
          ).getOutfit(outfitId) !== null,
        );
        if (!exists) {
          return failedOutcome(
            "OUTFIT_NOT_FOUND",
            `衣柜中没有服饰 ${outfitId}，请从当前可用服饰中选择`,
          );
        }
        normalized.outfitId = outfitId;
        normalized.outfitReviewedOn =
          context.localDate ?? new Date().toISOString().slice(0, 10);
      }
      return {
        status: "success",
        rawResponse: { accepted: true },
        adaptedResult: { accepted: true },
        statePatch: normalized,
      };
    },
  };
}

function sourcesForSkill(appStore: AppStore, ids: readonly string[], skill: string, requested: string | null) {
  if (requested) return ids.filter(id => id === requested);
  const id = officialId(appStore);
  return skill === "nowadays" && id && ids.includes(id) ? [id] : ids;
}

function skillReadTool(
  appStore: AppStore,
  appRoot: string,
  resourceIds: readonly string[],
): ConversationTool {
  return {
    name: "skill_read",
    checkKinds: ["readback", "result"],
    source: "skill",
    description:
      "按需读取已启用 Skill 的正文或参考文件。Skill 的简介已在上下文中，只有需要完整说明或脚本时再读取。",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string" },
        resourceId: { type: "string", description: "同名时按简介中的来源编号选择" },
        path: { type: "string" },
      },
      required: ["skill"],
    },
    async execute(args) {
      return runTool(async () => {
        const skill = stringArg(args, "skill");
        if (!skill) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "skill_read 需要 skill 名称",
          );
        }
        const relativePath = stringArg(args, "path");
        let lastError: unknown = null;
        for (const resourceId of sourcesForSkill(appStore, resourceIds, skill, stringArg(args, "resourceId"))) {
          const library = skillLibraryFor(appStore, appRoot, resourceId, relativePath ?? "SKILL.md");
          if (library === null) {
            lastError = new SkillNotFoundError(skill);
            continue;
          }
          try {
            if (relativePath === null || relativePath.length === 0) {
              const document = library.read(skill);
              return {
                status: "success",
                rawResponse: document,
                adaptedResult: truncateText(document.body, TOOL_RESULT_LIMIT),
              };
            }
            const file = library.readFile(skill, relativePath);
            return {
              status: "success",
              rawResponse: file,
              adaptedResult: truncateText(file.content, TOOL_RESULT_LIMIT),
            };
          } catch (error) {
            lastError = error;
          }
        }
        return failedOutcome(
          errorCode(lastError),
          safeMessage(lastError, "Skill 文件不可读"),
        );
      });
    },
  };
}

function skillRunTool(
  appStore: AppStore,
  appRoot: string,
  resourceIds: readonly string[],
  workspaceDir: string,
): ConversationTool {
  return {
    name: "skill_run",
    source: "skill",
    effect: "action",
    recorded: true,
    description:
      "运行已启用 Skill 包内的脚本。脚本以 Skill 目录为工作目录（可用相对路径访问随包资源），NOWADAYS_WORKSPACE 指向角色工作空间；实际输出与失败状态会进入工具调用记录。读取脚本正文请用 skill_read。",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string" },
        resourceId: { type: "string", description: "同名时按简介中的来源编号选择" },
        script: { type: "string", description: "Skill 包内相对路径（.js/.mjs）" },
        args: { type: "array", items: { type: "string" } },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
      },
      required: ["skill", "script"],
    },
    async execute(args, context) {
      const skill = stringArg(args, "skill");
      const script = stringArg(args, "script");
      if (skill === null || script === null) {
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          "skill_run 需要 skill 和 script",
        );
      }
      const scriptArgs = Array.isArray(args.args)
        ? args.args.filter((value): value is string => typeof value === "string")
        : [];
      if (scriptArgs.length > 50) {
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          "脚本参数不能超过 50 个",
        );
      }
      const timeoutMs = integerArg(args, "timeoutMs") ?? 30_000;
      if (timeoutMs < 1000 || timeoutMs > 120_000) {
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          "timeoutMs 需在 1000 到 120000 毫秒之间",
        );
      }
      let resolved: { absolutePath: string; directory: string } | null = null;
      let lastError: unknown = null;
      for (const resourceId of sourcesForSkill(appStore, resourceIds, skill, stringArg(args, "resourceId"))) {
        const library = skillLibraryFor(appStore, appRoot, resourceId, script);
        if (library === null) {
          lastError = new SkillNotFoundError(skill);
          continue;
        }
        try {
          resolved = library.resolveScript(skill, script);
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (resolved === null) {
        return failedOutcome(
          errorCode(lastError),
          safeMessage(lastError, "Skill 脚本不可定位"),
        );
      }
      context.checkDispatch?.();
      context.onDispatch?.();
      return runSkillScriptProcess(
        resolved.absolutePath,
        resolved.directory,
        workspaceDir,
        scriptArgs,
        timeoutMs,
        resolved.directory,
      );
    },
  };
}

function appendOptionalTaskNote(
  roleId: string,
  roleAccess: RoleAccess,
  taskId: string,
  note: string | null,
): void {
  if (note !== null && note.length <= 2000) {
    try {
      roleAccess.withStore(roleId, (storage) =>
        storage.business.appendTaskNote({ roleId, taskId, note }),
      );
    } catch {
      // 笔记保存失败不改变控制意图。
    }
  }
}

/**
 * 统一任务控制工具：progress / pause / continue / finish（DL-154）。
 */
function taskControlTool(
  roleId: string,
  roleAccess: RoleAccess,
): ConversationTool {
  return {
    name: "task_control",
    isolatedRounds: "review",
    requiresTask: args => args.action === "plan",
    source: "task",
    description: "分步执行或独立复核用 plan/review，note 填 JSON。先 inspect 取格式和进度。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["progress", "pause", "continue", "finish", "plan", "inspect", "review"],
        },
        note: { type: "string" },
        reason: { type: "string" },
        status: { type: "string", enum: ["completed", "failed"] },
        endReason: { type: "string" },
      },
      required: ["action"],
    },
    async execute(args, context) {
      return runTool(async () => {
        const action = stringArg(args, "action");
        if (needsCredentialEntry("task_control", args))
          return failedOutcome("CREDENTIALS_VIA_SETTINGS_ONLY", "请在本机设置页填写凭据，计划只记录公开参数");
        if (action === "plan" || action === "inspect" || action === "review")
          return controlPlan(args,context,roleAccess);
        if (
          action !== "progress" &&
          action !== "pause" &&
          action !== "continue" &&
          action !== "finish"
        ) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            `task_control 不支持的 action：${String(args.action ?? "")}`,
          );
        }
        if (action === "progress") {
          const note = stringArg(args, "note");
          if (note === null) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "task_control(progress) 需要 note");
          }
          if (note.length > 2000) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "进度笔记不能超过 2000 字");
          }
          if (context.taskId === null) {
            return failedOutcome("TASK_REQUIRED", "当前没有活动任务，无法保存进度");
          }
          const taskId = context.taskId;
          const saved = roleAccess.withStore(roleId, (storage) =>
            storage.business.appendTaskNote({ roleId, taskId, note }),
          );
          return {
            status: "success",
            rawResponse: { action: "progress", ...saved },
            adaptedResult: { action: "progress", noteId: saved.noteId, taskId: saved.taskId },
          };
        }
        if (action === "pause") {
          const reason = stringArg(args, "reason");
          if (reason === null) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "task_control(pause) 需要 reason");
          }
          if (context.taskId === null) {
            return failedOutcome("TASK_REQUIRED", "当前没有活动任务，无法暂停");
          }
          const taskId = context.taskId;
          appendOptionalTaskNote(roleId, roleAccess, taskId, stringArg(args, "note"));
          return {
            status: "success",
            rawResponse: { action: "pause", taskId, kind: "pause", reason },
            adaptedResult: { action: "pause", taskId, kind: "pause", reason },
          };
        }
        if (action === "continue") {
          if (context.taskId === null) {
            return failedOutcome("TASK_REQUIRED", "当前没有活动任务，无法声明续行");
          }
          const taskId = context.taskId;
          appendOptionalTaskNote(roleId, roleAccess, taskId, stringArg(args, "note"));
          return {
            status: "success",
            rawResponse: { action: "continue", taskId, kind: "continue" },
            adaptedResult: { action: "continue", taskId, kind: "continue" },
          };
        }
        const status =
          args.status === "completed" || args.status === "failed"
            ? args.status
            : null;
        const endReason = stringArg(args, "endReason");
        if (status === null || endReason === null) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "task_control(finish) 需要 status（completed 或 failed）和 endReason",
          );
        }
        if (context.taskId === null) {
          return failedOutcome("TASK_REQUIRED", "当前没有活动任务，无法结束");
        }
        const taskId = context.taskId;
        appendOptionalTaskNote(roleId, roleAccess, taskId, stringArg(args, "note"));
        return {
          status: "success",
          rawResponse: { action: "finish", taskId, kind: "finish", status, endReason },
          adaptedResult: { action: "finish", taskId, kind: "finish", status, endReason },
        };
      });
    },
  };
}

function toolReconcileTool(
  roleId: string,
  roleAccess: RoleAccess,
): ConversationTool {
  return {
    name: "tool_reconcile",
    source: "task",
    description:
      "补录未知操作。toolCallId 填原回执或调用编号，或本任务唯一完整工具名。履约须填同任务后续成功只读核查编号（verifiedByToolCallId）。回执编号见 receipt.toolCallId，observation 写核查事实。",
    inputSchema: {
      type: "object",
      properties: {
        toolCallId: { type: "string" },
        status: { type: "string", enum: ["success", "failed"] },
        observation: { type: "string" },
        verifiedByToolCallId: { type: "string" },
        result: {},
      },
      required: ["toolCallId", "status", "observation"],
    },
    async execute(args, context) {
      return runTool(async () => {
        const target = stringArg(args, "toolCallId");
        const status =
          args.status === "success" || args.status === "failed"
            ? args.status
            : null;
        const observation = stringArg(args, "observation");
        if (target === null || status === null || observation === null) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "tool_reconcile 需要 toolCallId、status 和 observation",
          );
        }
        if (observation.length > 2000) {
          return failedOutcome(
            "INVALID_TOOL_ARGUMENTS",
            "核查说明不能超过 2000 字",
          );
        }
        const verifiedBy = stringArg(args, "verifiedByToolCallId");
        return roleAccess.withStore(roleId, ({ business }) => business.db.transaction(() => {
          const scope = { roleId, executionId: context.executionId, taskId: context.taskId };
          const toolCallId = business.resolveToolReconciliationReference({ ...scope, reference: target, purpose: "target" });
          const original = toolCallId === null ? null : business.getToolReconciliationSource(roleId, toolCallId);
          if (toolCallId === null || original === null) {
            return failedOutcome("TOOL_CALL_NOT_FOUND", "无法唯一定位要核查的原调用，请使用原回执编号。");
          }
          const resolvedVerifiedBy = verifiedBy === null ? null : business.resolveToolReconciliationReference({
            ...scope, reference: verifiedBy, purpose: "verification",
          });
          if (verifiedBy !== null && resolvedVerifiedBy === null) {
            return failedOutcome("VERIFIED_BY_CALL_NOT_FOUND", "无法唯一定位核查调用，请使用核查回执编号。");
          }
          const checker = resolvedVerifiedBy === null ? null : business.getToolReconciliationSource(roleId, resolvedVerifiedBy);
          const verification = checker && resolvedVerifiedBy ? business.getToolResult(roleId, resolvedVerifiedBy) : null;
          // 核查只更新原步骤的未知回执，不能借用另一项任务或将核查操作算作新步骤。
          const plan = getTaskPlan(business.db, original.taskId);
          const step = plan?.current;
          if (plan && (context.taskId !== original.taskId || step?.status !== "unknown" || step.receipt !== toolCallId)) {
            return failedOutcome("TASK_STEP_UNVERIFIED", "只能补录当前步骤尚未核实的原回执");
          }
          if ((resolvedVerifiedBy !== null && (checker === null || checker.taskId !== original.taskId ||
              checker.order <= original.order || verification?.status !== "success")) ||
              ((original.tracked || plan) && (checker?.effect !== "read" || verification?.adaptedResult == null)) ||
              (step && status === "success" && !matchesFields(verification?.adaptedResult, step.expected))) {
            return failedOutcome("VERIFIED_RECEIPT_REQUIRED", "请引用原任务中后续成功取得的只读核查回执，原调用结果仍待确认。");
          }
          const adaptedResult = {
            observation,
            ...(verification === null ? {} : { verifiedByToolCallId: resolvedVerifiedBy,
              verificationReceipt: verification.adaptedResult }),
            ...(args.result === undefined ? {} : { result: args.result }),
          };
          const saved = business.saveToolResult({
            roleId,
            toolCallId,
            status,
            adaptedResult,
            reconciledByCallId: resolvedVerifiedBy,
            requireReconciledFromUnknown: true,
          });
          return {
            status: "success" as const,
            rawResponse: saved,
            adaptedResult: {
              toolCallId,
              status: saved.result.status,
              reconciled: !saved.duplicate,
              reconciledAt: saved.result.reconciledAt,
            },
          };
        })());
      });
    },
  };
}

interface McpConnectionEntry {
  fingerprint: string;
  client: McpToolClient;
  active: number;
  retired: boolean;
  closing: Promise<void> | null;
}

function mcpConfigFingerprint(config: McpConfig): string {
  if (isRemoteMcpConfig(config)) {
    const headers = Object.keys(config.headers)
      .sort()
      .map((key) => [key, config.headers[key]]);
    return JSON.stringify(["streamable-http", config.url, headers]);
  }
  const env = Object.keys(config.env)
    .sort()
    .map((key) => [key, config.env[key]]);
  return JSON.stringify(["stdio", config.command, config.args, env]);
}

class McpConnectionPool {
  private readonly entries: McpConnectionEntry[] = [];
  private connecting: {
    fingerprint: string;
    controller: AbortController;
    waiters: number;
    abortedWaiters: number;
    promise: Promise<McpConnectionEntry>;
  } | null = null;
  private closed = false;

  constructor(
    private readonly appStore: AppStore,
    private readonly resourceId: string,
    private readonly workspaceDir: string,
    private readonly outbound?: OutboundNetwork,
  ) {}

  async acquire(signal?: AbortSignal): Promise<{
    client: McpToolClient;
    privateValues: string[];
    release: () => void;
  }> {
    signal?.throwIfAborted();
    if (this.closed) {
      throw new AppError(409, "MCP_CHAIN_CLOSED", "MCP 连接已随任务链释放");
    }
    const config = readMcpConfig(this.appStore, this.resourceId);
    if (config === null || (!isRemoteMcpConfig(config) &&
      (config.command === managedPiCommand || config.command === managedBrowserCommand))) {
      throw new AppError(502, "MCP_CONFIG_INVALID", "MCP 资源配置已不可用");
    }
    const fingerprint = mcpConfigFingerprint(config);
    let entry =
      this.entries.find((candidate) => !candidate.retired) ?? null;
    if (entry !== null && (entry.fingerprint !== fingerprint || !entry.client.connected)) {
      this.retire(entry);
      entry = null;
    }
    if (entry === null) {
      let slot = this.connecting?.fingerprint === fingerprint ? this.connecting : null;
      if (!slot) {
        const controller = new AbortController();
        const remote = isRemoteMcpConfig(config);
        const created = McpToolClient.connect(
          withWorkspaceEnv(config, this.workspaceDir),
          {
            cwd: this.workspaceDir,
            ...(this.outbound && { outbound: this.outbound }),
            // 仅对远程 HTTP 建连透传取消信号；本地 stdio 沿用原有建连收敛与回收语义，避免 Windows 子进程异步退出占目录句柄。
            ...(remote && { signal: controller.signal }),
          },
        ).then((client): McpConnectionEntry => ({
          fingerprint,
          client,
          active: 0,
          retired: false,
          closing: null,
        }));
        const nextSlot = { fingerprint, controller, waiters: 0, abortedWaiters: 0, promise: created };
        this.connecting = nextSlot;
        nextSlot.promise = created.then(
          async (connected) => {
            if (this.connecting === nextSlot) this.connecting = null;
            if (this.closed) {
              await this.closeEntry(connected);
              throw new AppError(409, "MCP_CHAIN_CLOSED", "MCP 连接已随任务链释放");
            }
            this.entries.push(connected);
            return connected;
          },
          (error) => {
            if (this.connecting === nextSlot) this.connecting = null;
            throw error;
          },
        );
        slot = nextSlot;
      }
      slot.waiters += 1;
      let countedAbort = false;
      const onAbort = () => {
        if (countedAbort) return;
        countedAbort = true;
        slot!.abortedWaiters += 1;
        if (slot!.abortedWaiters >= slot!.waiters) {
          slot!.controller.abort(signal?.reason ?? new Error("ABORTED"));
        }
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        // 始终等待建连结算完成（含失败时的 client.close() 回收子进程/句柄），防止 Windows 临时目录 EPERM。
        entry = await slot.promise;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      signal?.throwIfAborted();
      if (this.closed) {
        this.retire(entry);
        throw new AppError(409, "MCP_CHAIN_CLOSED", "MCP 连接已随任务链释放");
      }
    }
    const acquired = entry;
    acquired.active += 1;
    let released = false;
    return {
      client: acquired.client,
      privateValues: mcpPrivateValues(config),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        acquired.active -= 1;
        if (!acquired.client.connected) {
          this.retire(acquired);
        } else if (acquired.retired && acquired.active === 0) {
          void this.closeEntry(acquired);
        }
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const inflight = this.connecting;
    if (inflight) {
      inflight.controller.abort(new AppError(409, "MCP_CHAIN_CLOSED", "MCP 连接已随任务链释放"));
      await inflight.promise.catch(() => {});
    }
    await Promise.all(
      [...this.entries].map((entry) => {
        entry.retired = true;
        return entry.active === 0
          ? this.closeEntry(entry)
          : Promise.resolve();
      }),
    );
  }

  private retire(entry: McpConnectionEntry): void {
    entry.retired = true;
    if (entry.active === 0) {
      void this.closeEntry(entry);
    }
  }

  private closeEntry(entry: McpConnectionEntry): Promise<void> {
    if (entry.closing === null) {
      entry.closing = entry.client.close().catch(() => {}).finally(() => {
        const index = this.entries.indexOf(entry);
        if (index >= 0) this.entries.splice(index, 1);
      });
    }
    return entry.closing;
  }
}

function runTool(
  action: () => Promise<ConversationToolOutcome>,
): Promise<ConversationToolOutcome> {
  return action().catch((error) =>
    failedOutcome(errorCode(error), safeMessage(error)),
  );
}

function errorCode(error: unknown): string {
  return error instanceof AppError ? error.code : "TOOL_EXECUTION_FAILED";
}

function stringArg(
  args: Record<string, unknown>,
  key: string,
): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function integerArg(
  args: Record<string, unknown>,
  key: string,
): number | null {
  const value = args[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function dedupeSkills(items: SkillBrief[]): SkillBrief[] {
  const seen = new Set<string>();
  const result: SkillBrief[] = [];
  for (const item of items) {
    const key = item.name + "/" + item.resourceId;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (items.some(other => other.name === item.name && other.resourceId !== item.resourceId)) result.push(item);
    else {
      const { resourceId: _source, ...brief } = item;
      result.push(brief);
    }
  }
  return result;
}

function viewImageTool(
  roleId: string,
  attachments: MessageAttachmentService,
): ConversationTool {
  return {
    name: "view_image",
    source: "memory",
    description:
      "按引用查看本窗口图片附件或服饰立绘/差分，下轮注入画面。",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["attachment", "appearance"] },
        attachmentId: { type: "string" },
        fileName: { type: "string" },
        outfitId: { type: "string" },
        assetId: { type: "string" },
        assetKind: { type: "string", enum: ["home", "sprite"] },
      },
      additionalProperties: false,
    },
    execute(args, context) {
      return runTool(async () => {
        if (context.visionSupported === false) {
          return failedOutcome(
            "MODEL_VISION_UNSUPPORTED",
            "当前对话模型不支持视觉识图或本轮已降级为纯文本，无法查看图片。",
          );
        }
        const source =
          args.source === "attachment" || args.source === "appearance"
            ? args.source
            : undefined;
        const attachmentId = stringArg(args, "attachmentId") ?? undefined;
        const fileName = stringArg(args, "fileName") ?? undefined;
        const outfitId = stringArg(args, "outfitId") ?? undefined;
        const assetId = stringArg(args, "assetId") ?? undefined;
        const assetKind =
          args.assetKind === "home" || args.assetKind === "sprite"
            ? args.assetKind
            : undefined;
        const ref: ViewImageReference = await attachments.resolveViewImage(
          roleId,
          context.windowId,
          {
            ...(source === undefined ? {} : { source }),
            ...(attachmentId === undefined ? {} : { attachmentId }),
            ...(fileName === undefined ? {} : { fileName }),
            ...(outfitId === undefined ? {} : { outfitId }),
            ...(assetId === undefined ? {} : { assetId }),
            ...(assetKind === undefined ? {} : { assetKind }),
          },
        );
        return {
          status: "success",
          rawResponse: ref,
          adaptedResult: ref,
        };
      });
    },
  };
}

function attachmentInspectTool(
  roleId: string,
  attachments: MessageAttachmentService,
): ConversationTool {
  return {
    name: "attachment_inspect",
    source: "memory",
    description: "用 query 查附件，按页或行读取。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "read"] },
        attachmentId: { type: "string" },
        fileName: { type: "string" },
        query: { type: "string" },
        page: { type: "integer" },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
        startRow: { type: "integer" },
        endRow: { type: "integer" },
        offset: { type: "integer" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    execute(args, context) {
      return runTool(async () => {
        const action = stringArg(args, "action");
        const attachmentId = stringArg(args, "attachmentId") ?? undefined;
        const fileName = stringArg(args, "fileName") ?? undefined;
        if (action === "search") {
          const query = stringArg(args, "query");
          if (!query) {
            return failedOutcome("INVALID_TOOL_ARGUMENTS", "请提供检索关键词 query");
          }
          const result = attachments.searchWindowAttachment(
            roleId,
            context.windowId,
            {
              ...(attachmentId === undefined ? {} : { attachmentId }),
              ...(fileName === undefined ? {} : { fileName }),
            },
            query,
          );
          return {
            status: "success",
            rawResponse: { action: "search", ...result },
            adaptedResult: { action: "search", ...result },
          };
        }
        if (action === "read") {
          const page = integerArg(args, "page") ?? undefined;
          const startLine = integerArg(args, "startLine") ?? undefined;
          const endLine = integerArg(args, "endLine") ?? undefined;
          const startRow = integerArg(args, "startRow") ?? undefined;
          const endRow = integerArg(args, "endRow") ?? undefined;
          const offset = integerArg(args, "offset") ?? undefined;
          const result = attachments.readWindowAttachment(
            roleId,
            context.windowId,
            {
              ...(attachmentId === undefined ? {} : { attachmentId }),
              ...(fileName === undefined ? {} : { fileName }),
            },
            {
              ...(page === undefined ? {} : { page }),
              ...(startLine === undefined ? {} : { startLine }),
              ...(endLine === undefined ? {} : { endLine }),
              ...(startRow === undefined ? {} : { startRow }),
              ...(offset === undefined ? {} : { offset }),
              ...(endRow === undefined ? {} : { endRow }),
            },
          );
          return {
            status: "success",
            rawResponse: { action: "read", ...result },
            adaptedResult: { action: "read", ...result },
          };
        }
        return failedOutcome(
          "INVALID_TOOL_ARGUMENTS",
          `attachment_inspect 不支持的 action：${String(args.action ?? "")}`,
        );
      });
    },
  };
}

function deliverFileTool(
  roleId: string,
  workspaceDir: string,
  attachments: MessageAttachmentService,
): ConversationTool {
  return {
    name: "deliver_file",
    delivers: true,
    requiresTask: true, countsAsProgress: true,
    source: "memory",
    effect: "action",
    description: "将工作空间已保存文件作为本轮回复附件交付用户。",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        fileName: { type: "string" },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
    execute(args, context) {
      return runTool(async () => {
        const filePath = stringArg(args, "filePath");
        const fileName = stringArg(args, "fileName") ?? undefined;
        if (!filePath) {
          return failedOutcome("DELIVERY_PATH_REQUIRED", "请提供工作空间内的文件路径 filePath");
        }
        const result = await attachments.stageWorkspaceDelivery({
          roleId,
          windowId: context.windowId,
          executionId: context.executionId,
          workspaceDir,
          filePath,
          ...(fileName === undefined ? {} : { fileName }),
        });
        return {
          status: "success",
          rawResponse: result,
          adaptedResult: result.attachment,
          feedMeta: {
            attachmentId: result.attachment.attachmentId,
            fileName: result.attachment.fileName,
          },
        };
      });
    },
  };
}
