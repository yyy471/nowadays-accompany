import { saveSceneAssistantSchema } from "../domain/scene-assistant.js";
import { updateResourceConnection } from "../application/resources/update-resource-connection.js";
import type {
  CreateResourceBody,
  CreateWindowBody,
  CreateRoleBody,
  DiaryCreateBody,
  DiaryUpdateBody,
  EditLatestMessageBody,
  EventCorrectionBody,
  InputStateBody,
  MemorySearchBody,
  ModelServiceConfigBody,
  ModelServiceTestBody,
  ResourceModelTestBody,
  PutBindingsBody,
  PutStateBody,
  PutWindowOpeningGreetingBody,
  PutWindowStageBody,
  SubmitMessageBody,
  StoryContinueBody,
  StoryContinueRetryBody,
  SummaryCorrectionBody,
  TaskCancelBody,
  TaskFinishBody,
  AutonomyBudgetBody,
  AutonomyWakeBody,
  CreateOrImportDialoguePresetBody,
  SyncRoleDialoguePresetBody,
  UpdateDefinitionBody,
  UpdateDialoguePresetBody,
  UpdateResourceBody,
  UpdateRoleDialoguePresetBody,
  UpdateWindowSettingsBody,
  UpdateWindowSceneStateBody,
} from "./schemas.js";
import { systemDialoguePresetSummary } from "../domain/dialogue-preset.js";
import { readJsonBody, readMultipartForm, readOptionalJsonBody } from "./body.js";
import { HttpError, type JsonResponse } from "./errors.js";
import type { Router, RouteHandler } from "./router.js";
import type { ResolveRoleName } from "../storage/conversation/feed-actions.js";
import { memoryEmbeddingSettingsUpdateSchema, memoryEmbeddingTestSchema } from "../application/memory/memory-embedding-settings.js";
import { networkProxySettingsUpdateSchema } from "../application/settings/network-proxy-settings.js";
import type { RoleCardCommitInput } from "../application/role/role-card-service.js";
import type { RoleCardUploadFile } from "../application/role/role-card-importer.js";
import { appendRoleStagesSchema } from "../application/role/role-stage-append.js";
import {
  TOKEN_USAGE_CATEGORIES,
  TOKEN_USAGE_RANGES,
  type TokenUsageCategory,
  type TokenUsageRange,
} from "../domain/token-usage.js";
import { registerRoleActivityRoutes } from "./role-activity-routes.js";
import { registerRoleTransferWorkspaceRoutes } from "./role-transfer-workspace-routes.js";
import { registerExtensionImportRoutes } from "./extension-import-routes.js";
import { uiActionPayloadBytes, uiActionSchema } from "../application/extensions/extension-files.js";
import type { CommittedShare } from "../application/conversation/autonomy-service.js";
import { extensionSummary } from "../application/extensions/extension-host.js";
import { z } from "zod";
import { officialGuide } from "../skills/official-skill.js";
import { roleModuleMaterialKey } from "../domain/role-module-format.js";
import { globalWrite, roleWrite } from "./write-guard.js";
import {
  GLOBAL_CONFIG_WRITES,
  RESOURCE_CONFIG_WRITES,
  ROLE_CONFIG_WRITES,
} from "./config-writes.js";
import { InputStateInvalidError, SseCursorInvalidError, AppError } from "../domain/errors.js";
import { isStreamCursor, type StreamCursor } from "../domain/conversation-stream.js";
import { historySearchSchema } from "../domain/history-search.js";
import { attachmentHistoryFilterSchema } from "../domain/message-reference.js";
import { resourceKindSchema } from "../domain/resource.js";
import {
  createOrImportDialoguePresetBodySchema,
  createResourceSchema,
  createRoleSchema,
  createWindowSchema,
  diaryCreateBodySchema,
  diaryUpdateBodySchema,
  editLatestMessageSchema,
  eventCorrectionBodySchema,
  inputStateBodySchema,
  memorySearchBodySchema,
  modelServiceConfigBodySchema,
  modelServiceTestBodySchema,
  putBindingsSchema,
  putStateSchema,
  putWindowOpeningGreetingBodySchema,
  putWindowStageBodySchema,
  resourceModelTestSchema,
  retryReplySchema,
  submitMessageSchema,
  storyContinueSchema,
  storyContinueRetrySchema,
  summaryCorrectionBodySchema,
  syncRoleDialoguePresetSchema,
  taskCancelBodySchema,
  taskFinishBodySchema,
  autonomyBudgetBodySchema,
  autonomyWakeBodySchema,
  updateDefinitionSchema,
  updateDialoguePresetBodySchema,
  updateResourceSchema,
  updateRoleDialoguePresetSchema,
  updateWindowSettingsSchema,
  updateWindowSceneStateSchema,
} from "./schemas.js";
import { parseBody, queryInt } from "./validation.js";
import { registerMobileRoutes } from "./mobile-routes.js";
import { registerPcRoutes } from "./pc-routes.js";
import { saveGlobalProfileSchema, saveRoleProfileSchema } from "../domain/user-profile.js";
import { startSse } from "./sse.js";
import { registerAppearanceRoutes } from "./appearance-routes.js";
import { registerMessageAttachmentRoutes } from "./message-attachment-routes.js";
import { registerSceneImageRoutes } from "./scene-image-routes.js";
import { registerImageServiceRoutes } from "./image-service-routes.js";
import { registerVoiceRoutes } from "./voice-routes.js";
import { registerVoiceServiceRoutes } from "./voice-service-routes.js";
import {
  parseImportedWorldbook,
  parseWorldbookImportBodySchema,
  putWorldbooksSchema,
  worldbookImageIdSchema,
} from "../domain/worldbook.js";
import { validateWorldbookImages } from "../infra/worldbook-images.js";
import { engineeringSettingsUpdate } from "../mcp/engineering-pool.js";
import { probeEngineeringExecutor } from "../mcp/engineering-catalog.js";
import { registerRoomRoutes } from "./room-routes.js";
import { registerStoryRoutes } from "./story-routes.js";
import type { ApiServices } from "./api-services.js";

export function registerApiRoutes(
  router: Router,
  services: ApiServices,
  version: string,
): Router {
  registerMobileRoutes(router, services);
  registerPcRoutes(router, services);
  registerRoomRoutes(router, services);
  registerStoryRoutes(router, services);
  router.add("GET", "/v1/user-profile", () => ({ status: 200, body: services.roles.globalUserProfile() }));
  router.add("PUT", "/v1/user-profile", async ({ request }) => ({
    status: 200, body: services.roles.globalUserProfile(parseBody(saveGlobalProfileSchema, await readJsonBody(request))),
  }));
  router.add("GET", "/v1/roles/:roleId/user-profile", ({ params }) => ({
    status: 200, body: services.roles.roleUserProfile(params.roleId ?? ""),
  }));
  router.add("PUT", "/v1/roles/:roleId/user-profile", async ({ params, request }) => ({
    status: 200, body: services.roles.roleUserProfile(params.roleId ?? "", parseBody(saveRoleProfileSchema, await readJsonBody(request))),
  }));
  for (const route of ["list", "call", "skill/read", "skill/run"]) {
    router.add("POST", "/v1/internal/tool-proxy/" + route, async ({ request }) => ({
      status: 200, body: await services.toolProxy.forward(request, route),
    }));
  }
  for (const [path, flavor] of [
    ["chat/completions", "openai-completions"], ["responses", "openai-responses"],
    ["v1/messages", "anthropic-messages"], ["models/:action", "google-generative-ai"],
    ["publishers/google/models/:action", "google-vertex"],
  ] as const) {
    router.add("POST", "/v1/internal/model-proxy/" + path, async ({ request, response, params }) => {
      await services.modelProxy.forward(request, response, flavor, params.action);
      return undefined;
    });
  }
  router.add("POST", "/v1/internal/model-proxy/release", ({ request, response }) => {
    services.modelProxy.release(request);
    response.writeHead(204).end();
    return undefined;
  });
  router.add("GET", "/v1/engineering/jobs", ({ url }) => {
    if (url.searchParams.get("includeRecent") !== "1") {
      return { status: 200, body: { items: services.managedEngineering.running() } };
    }
    const limit = queryInt(url, "limit", { min: 1, max: 50, defaultValue: 20 });
    return { status: 200, body: { items: services.managedEngineering.running(), recent: services.managedEngineering.recent(limit) } };
  });
  router.add("GET", "/v1/engineering/settings", () => ({ status: 200, body: services.engineeringPool.settings() }));
  router.add("GET", "/v1/engineering/executors/:executorId/programs", ({ params }) => ({
    status: 200, body: services.engineeringPool.programs(params.executorId ?? ""),
  }));
  router.add("POST", "/v1/engineering/executors/:executorId/probe", async ({ params }) => {
    const local = services.engineeringPool.catalog().find(item => item.id === params.executorId);
    if (!local) throw new AppError(404, "ENGINEERING_EXECUTOR_INVALID", "找不到该工程执行器");
    return { status: 200, body: await probeEngineeringExecutor(local) };
  });
  router.add("PUT", "/v1/engineering/settings", async ({ request }) => ({
    status: 200, body: services.engineeringPool.update(parseBody(engineeringSettingsUpdate, await readJsonBody(request))),
  }));
  for (const route of ["/v1/engineering/jobs/:jobId/cancel", "/v1/engineering-jobs/:jobId/cancel"]) router.add("POST", route, async ({ params }) => {
    const result = await services.managedEngineering.cancel(params.jobId ?? "");
    if (result.isError) throw new AppError(409, "PI_CANCEL_FAILED", "工程取消失败");
    return { status: 200, body: result.structuredContent };
  });
  router.add("GET", "/v1/engineering/events", ({ response }) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const sse = startSse(response);
    const send = () => sse.write("event: snapshot\ndata: " + JSON.stringify(services.managedEngineering.running()) + "\n\n");
    sse.disposeWith(services.managedEngineering.subscribe(send));
    send();
    return undefined;
  });
  // 状态流变更推送：只发送主题与序号，客户端按需重取对应角色的数据。
  router.add("GET", "/v1/feed-events", ({ response }) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const sse = startSse(response);
    sse.write(`event: ready\ndata: ${JSON.stringify({ seq: services.feedEvents.currentSeq() })}\n\n`);
    sse.disposeWith(services.feedEvents.subscribe((event) => {
      sse.write(`id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`);
    }));
    return undefined;
  });
  const { activity } = services;
  // 一处注册策略覆盖主路由与拆分的子路由文件，新增配置写入接口不会漏掉保护。
  router.setGuard((method, pattern, handler) => {
    const key = `${method} ${pattern}`;
    if (ROLE_CONFIG_WRITES.has(key)) return roleWrite(activity, handler);
    if (GLOBAL_CONFIG_WRITES.has(key)) return globalWrite(activity, handler);
    if (RESOURCE_CONFIG_WRITES.has(key)) {
      // 资源写入在处理器内按类型处理：模型只暂停实际依赖目标（278 §2），
      // MCP／Skill 由服务层占用检查（DL-148）。
      return handler;
    }
    return handler;
  });
  registerRoleActivityRoutes(router, activity);
  registerRoleTransferWorkspaceRoutes(router, services);
  registerExtensionImportRoutes(router, services);
  router.add("GET", "/v1/builtin-skills/nowadays", () => ({ status: 200, body: officialGuide() }));
  router.add("GET", "/v1/builtin-skills/nowadays/works", () => ({
    status: 200, body: { works: services.roleTransfer.listPublications() },
  }));
  const publication = z.strictObject({
    roleId: z.string().uuid(), revision: z.number().int().positive(),
    id: roleModuleMaterialKey, digest: z.string().regex(/^[0-9a-f]{64}$/),
  });
  router.add("POST", "/v1/builtin-skills/nowadays/works/read", async ({ request }) => {
    const body = parseBody(publication.extend({ file: z.string().min(1).max(260) }), await readJsonBody(request));
    return { status: 200, body: services.roleTransfer.readPublication(body) };
  });
  router.add("POST", "/v1/builtin-skills/nowadays/works/export", async ({ request }) => {
    const body = parseBody(publication.extend({ destination: z.string().trim().min(1) }), await readJsonBody(request));
    return { status: 200, body: services.roleTransfer.exportPublication(body) };
  });
  router.add("POST", "/v1/builtin-skills/nowadays/export", async ({ request }) => {
    const body = parseBody(z.strictObject({ destination: z.string().trim().min(1) }), await readJsonBody(request));
    return { status: 200, body: services.roleTransfer.exportSystemSkill(body.destination) };
  });
  router.add("GET", "/v1/extension-events", ({ response }) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const sse = startSse(response);
    sse.disposeWith(services.extensions.subscribeUi((event, data) => {
      sse.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }));
    return undefined;
  });
  router.add("GET", "/v1/extensions/:extId/ui/*asset", ({ params, url, response }) => {
    const file = "ui/" + params.asset;
    const body = services.extensions.uiAsset(params.extId ?? "", file, url.searchParams.get("v"));
    const types: Record<string, string> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
      css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", txt: "text/plain; charset=utf-8",
      svg: "image/svg+xml", json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      webp: "image/webp", gif: "image/gif" };
    // 直接打开 HTTP 出口时保持无脚本沙箱，桌面协议自行签发独立 CSP。
    response.setHeader("content-security-policy", "sandbox; default-src 'none'");
    response.setHeader("x-content-type-options", "nosniff");
    return { status: 200, contentType: types[file.split(".").pop()!.toLowerCase()] ?? "application/octet-stream", body };
  });
  router.add("GET", "/v1/extensions", () => ({ status: 200, body: { items: services.extensions.list().map(extensionSummary) } }));
  router.add("GET", "/v1/extensions/:extId", ({ params }) => ({ status: 200, body: extensionSummary(services.extensions.get(params.extId ?? "")) }));
  router.add("POST", "/v1/extensions/:extId/ui-action", async ({ request, params }) => {
    const { version, action, payload, ...trigger } = parseBody(uiActionSchema, await readJsonBody(request, uiActionPayloadBytes + 256));
    if (Buffer.byteLength(JSON.stringify(payload)) > uiActionPayloadBytes)
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "界面动作的 JSON 载荷超过 16 KiB");
    const data = await services.extensions.uiAction(params.extId ?? "", version, action, payload, trigger);
    return { status: 200, body: { data } };
  });
  for (const action of ["enable", "disable", "reload"] as const) {
    router.add("POST", `/v1/extensions/:extId/${action}`, async ({ params }) =>
      ({ status: 200, body: await services.extensions.toggle(params.extId ?? "", action) }));
  }
  router.add("DELETE", "/v1/extensions/:extId", async ({ params }) =>
    ({ status: 200, body: await services.extensions.delete(params.extId ?? "") }));
  router.add("GET", "/v1/role-exchanges", ({ url }) => {
    const date = (name: string) => {
      const raw = url.searchParams.get(name);
      if (raw === null) return null;
      if (!Number.isFinite(Date.parse(raw))) throw new HttpError(400, "INVALID_QUERY", "时间格式无效");
      return new Date(raw).toISOString();
    };
    const items = services.conversation.exchanges.list(queryInt(url, "limit", { min: 1, max: 500, defaultValue: 100 }),
      queryInt(url, "offset", { min: 0, max: Number.MAX_SAFE_INTEGER, defaultValue: 0 }), date("from"), date("to"));
    return { status: 200, body: { items } };
  });
  router.add("GET", "/v1/role-exchanges/:sessionId", ({ params }) => ({
    status: 200, body: services.conversation.exchanges.detail(params.sessionId ?? ""),
  }));
  router.add("POST", "/v1/worldbooks/parse", async ({ request }): Promise<JsonResponse> => {
    const body = parseBody(
      parseWorldbookImportBodySchema,
      await readJsonBody(request, 24 * 1024 * 1024),
    );
    const parsed = parseImportedWorldbook(body);
    if (parsed.book) await validateWorldbookImages([parsed.book]);
    return { status: 200, body: parsed };
  });
  router.add("GET", "/v1/roles/:roleId/worldbooks", ({ params }) => ({
    status: 200, body: services.roles.getWorldbooks(params.roleId ?? ""),
  }));
  router.add("PUT", "/v1/roles/:roleId/worldbooks", async ({ params, request }) => {
    // 放开每本条目数限制后继续沿用 24 MiB 请求上限，避免大书保存被截断。
    const { expectedRevision, books } = parseBody(putWorldbooksSchema, await readJsonBody(request, 24 * 1024 * 1024));
    await validateWorldbookImages(books);
    return { status: 200, body: services.roles.putWorldbooks(params.roleId ?? "", expectedRevision, books) };
  });
  router.add("GET", "/v1/roles/:roleId/worldbook-images/:imageId", ({ params, response }) => {
    const id = worldbookImageIdSchema.safeParse(params.imageId);
    if (!id.success) throw new HttpError(404, "WORLDBOOK_IMAGE_NOT_FOUND", "世界书配图不存在");
    const image = services.roles.getWorldbookImage(params.roleId ?? "", id.data);
    response.setHeader("x-content-type-options", "nosniff");
    return { status: 200, contentType: image.mediaType, cacheControl: "private, max-age=31536000, immutable",
      body: Buffer.from(image.data, "base64") };
  });
  router.add("GET", "/v1/roles/:roleId/worldbooks/usage", ({ params, url }) => {
    const executionId = url.searchParams.get("executionId")?.trim();
    if (!executionId) throw new HttpError(400, "INVALID_QUERY", "请指定 executionId");
    const modelCallId = url.searchParams.get("modelCallId")?.trim();
    if (modelCallId === "") throw new HttpError(400, "INVALID_QUERY", "modelCallId 不能为空");
    return { status: 200, body: { items: services.roles.getWorldbookUsage(params.roleId ?? "", executionId, modelCallId) } };
  });
  router.add("GET", "/v1/health", (): JsonResponse => ({
    status: 200,
    body: { status: "ok", version },
  }));

  router.add("POST", "/v1/role-cards/parse", async ({ request, url }): Promise<JsonResponse> => {
    const files = await readRoleCardParseFiles(request);
    return { status: 200, body: await services.roleCards.parseFiles(files, { forStageAppend: url.searchParams.get("append") === "1" }) };
  });

  router.add("POST", "/v1/role-cards/assist-normalize", async ({ request, response }): Promise<JsonResponse> => {
    const body = await readJsonBody(request, 4 * 1024 * 1024);
    const controller = new AbortController();
    const onAbort = (): void => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", onAbort);
    try {
      return {
        status: 200,
        body: await services.roleCards.assistNormalize(body, controller.signal),
      };
    } finally {
      response.off("close", onAbort);
    }
  });

  router.add("POST", "/v1/roles/import-card", async ({ request }): Promise<JsonResponse> => {
    const commitInput = await readRoleCardCommitRequest(request);
    return {
      status: 201,
      body: await services.roleCards.importNewRole(commitInput),
    };
  });

  router.add("POST", "/v1/roles/:roleId/import-card", async ({ request, params }): Promise<JsonResponse> => {
    const commitInput = await readRoleCardCommitRequest(request);
    return {
      status: 200,
      body: await services.roleCards.reimportExistingRole(params.roleId ?? "", commitInput),
    };
  });

  router.add("POST", "/v1/roles/:roleId/stage-card/stages", async ({ request, params }): Promise<JsonResponse> => {
    const body = parseBody(appendRoleStagesSchema, await readJsonBody(request, 4 * 1024 * 1024));
    return { status: 200, body: services.roleCards.appendExistingRoleStages(params.roleId ?? "", body) };
  });

  router.add("GET", "/v1/roles", (): JsonResponse => ({
    status: 200,
    body: { items: services.roles.listRoles() },
  }));

  router.add("POST", "/v1/roles", async ({ request }): Promise<JsonResponse> => {
    const body = parseBody<CreateRoleBody>(
      createRoleSchema,
      await readJsonBody(request, 24 * 1024 * 1024),
    );
    return {
      status: 201,
      body: { ...services.roles.createRole(body), status: "ready" },
    };
  });

  router.add(
    "DELETE",
    "/v1/roles/:roleId",
    async ({ url, params }): Promise<JsonResponse> => {
      const raw = url.searchParams.get("keepHistory");
      if (raw === null) {
        throw new HttpError(
          400,
          "KEEP_HISTORY_REQUIRED",
          "请明确选择是否保留记忆与对话数据：keepHistory=1 保留，0 清理",
        );
      }
      if (raw !== "1" && raw !== "0" && raw !== "true" && raw !== "false") {
        throw new HttpError(
          400,
          "INVALID_QUERY",
          "keepHistory 只接受 0、1、true 或 false",
        );
      }
      const keepHistory = raw === "1" || raw === "true";
      return {
        status: 200,
        body: await services.roleDeletion.remove(
          params.roleId ?? "",
          keepHistory,
        ),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/initialize",
    ({ params }): JsonResponse => ({
      status: 200,
      body: {
        ...services.roles.initializeRole(params.roleId ?? ""),
        status: "ready",
      },
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.roles.getRole(params.roleId ?? ""),
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/definition",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<UpdateDefinitionBody>(
        updateDefinitionSchema,
        await readJsonBody(request, 24 * 1024 * 1024),
      );
      return {
        status: 200,
        body: services.roles.updateDefinition(params.roleId ?? "", body),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/state",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.roles.getState(params.roleId ?? ""),
    }),
  );

  router.add(
    "PUT",
    "/v1/roles/:roleId/state",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<PutStateBody>(
        putStateSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.roles.setState(params.roleId ?? "", body),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<CreateWindowBody>(
        createWindowSchema,
        await readJsonBody(request),
      );
      return {
        status: 201,
        body: services.roles.createWindow(params.roleId ?? "", {
          kind: body.kind ?? "custom",
          source: body.source ?? "nowadays",
        }),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/windows",
    ({ params }): JsonResponse => ({
      status: 200,
      body: { items: services.roles.listWindows(params.roleId ?? "") },
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/windows/:windowId/settings",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<UpdateWindowSettingsBody>(
        updateWindowSettingsSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.roles.updateWindowSettings(
          params.roleId ?? "",
          params.windowId ?? "",
          body,
        ),
      };
    },
  );

  router.add("GET", "/v1/dialogue-presets", (): JsonResponse => ({
    status: 200,
    body: {
      systemPreset: systemDialoguePresetSummary(),
      items: services.roles.listDialoguePresets(),
    },
  }));

  router.add("GET", "/v1/dialogue-presets/:presetId", ({ params }): JsonResponse => ({
    status: 200,
    body: services.roles.getDialoguePreset(params.presetId ?? ""),
  }));

  router.add("POST", "/v1/dialogue-presets", async ({ request }): Promise<JsonResponse> => {
    const body = parseBody<CreateOrImportDialoguePresetBody>(
      createOrImportDialoguePresetBodySchema,
      await readJsonBody(request),
    );
    const created =
      "fileName" in body
        ? services.roles.importDialoguePreset(body.fileName, body.data)
        : services.roles.createDialoguePreset(body);
    return { status: 201, body: created };
  });

  router.add("PATCH", "/v1/dialogue-presets/:presetId", async ({ request, params }): Promise<JsonResponse> => {
    const body = parseBody<UpdateDialoguePresetBody>(
      updateDialoguePresetBodySchema,
      await readJsonBody(request),
    );
    return {
      status: 200,
      body: services.roles.updateDialoguePreset(params.presetId ?? "", body),
    };
  });

  router.add("POST", "/v1/dialogue-presets/:presetId/duplicate", ({ params }): JsonResponse => ({
    status: 201,
    body: services.roles.duplicateDialoguePreset(params.presetId ?? ""),
  }));

  router.add("DELETE", "/v1/dialogue-presets/:presetId", ({ params }): JsonResponse => ({
    status: 200,
    body: services.roles.deleteDialoguePreset(params.presetId ?? ""),
  }));

  router.add("GET", "/v1/roles/:roleId/writing-context", ({ params, url }): JsonResponse => ({
    status: 200,
    body: services.roles.writingContext(params.roleId ?? "", url.searchParams.get("mode") === "short"),
  }));

  // 角色级对话预设与内置能力组合（热生效保存，执行期冻结版本号）。
  router.add("GET", "/v1/roles/:roleId/dialogue-preset", ({ params }): JsonResponse => ({
    status: 200,
    body: services.roles.getRoleDialoguePreset(params.roleId ?? ""),
  }));

  router.add("PUT", "/v1/roles/:roleId/dialogue-preset", async ({ request, params }): Promise<JsonResponse> => {
    const body = parseBody<UpdateRoleDialoguePresetBody>(
      updateRoleDialoguePresetSchema,
      await readJsonBody(request),
    );
    return {
      status: 200,
      body: services.roles.saveRoleDialoguePreset(params.roleId ?? "", body),
    };
  });

  router.add("POST", "/v1/roles/:roleId/dialogue-preset/sync", async ({ request, params }): Promise<JsonResponse> => {
    const raw = await readOptionalJsonBody(request);
    const body =
      raw === undefined
        ? {}
        : parseBody<SyncRoleDialoguePresetBody>(syncRoleDialoguePresetSchema, raw);
    return {
      status: 200,
      body: services.roles.syncRoleDialoguePreset(
        params.roleId ?? "",
        body.expectedVersion,
      ),
    };
  });

  // DL-210：窗口场景账本热生效读写；生成中写入由服务层返回 409 WINDOW_GENERATING。
  router.add(
    "GET",
    "/v1/roles/:roleId/windows/:windowId/scene-state",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.conversation.getWindowSceneState(
        params.roleId ?? "",
        params.windowId ?? "",
      ),
    }),
  );

  router.add(
    "PUT",
    "/v1/roles/:roleId/windows/:windowId/scene-state",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<UpdateWindowSceneStateBody>(
        updateWindowSceneStateSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.updateWindowSceneState(
          params.roleId ?? "",
          params.windowId ?? "",
          {
            state: body.state,
            ...(body.expectedVersion === undefined
              ? {}
              : { expectedVersion: body.expectedVersion }),
          },
        ),
      };
    },
  );

  router.add(
    "DELETE",
    "/v1/roles/:roleId/windows/:windowId/scene-state",
    ({ params, url }): JsonResponse => ({
      status: 200,
      body: services.conversation.resetWindowSceneState(
        params.roleId ?? "",
        params.windowId ?? "",
        {
          // 默认保留用户锁定区；?preserveUserLocked=0 可一并重置。
          preserveUserLocked:
            queryInt(url, "preserveUserLocked", {
              min: 0,
              max: 1,
              defaultValue: 1,
            }) === 1,
        },
      ),
    }),
  );

  const stageCandidates = "/v1/roles/:roleId/stage-candidates";
  router.add("GET", stageCandidates, ({ params }) => ({
    status: 200, body: { items: services.rooms.stageCandidates(params.roleId!) },
  }));
  for (const action of ["approve", "reject"] as const) {
    router.add("POST", stageCandidates + "/:candidateId/" + action, ({ params }) => ({
      status: 200, body: services.rooms.decideStageCandidate(params.roleId!, params.candidateId!, action),
    }));
  }

  router.add(
    "PUT",
    "/v1/roles/:roleId/windows/:windowId/stage",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<PutWindowStageBody>(
        putWindowStageBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.setWindowStage(
          params.roleId ?? "",
          params.windowId ?? "",
          {
            stageId: body.stageId,
            ...(body.stageLocked === undefined ? {} : { stageLocked: body.stageLocked }),
            ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
          },
        ),
      };
    },
  );

  router.add(
    "PUT",
    "/v1/roles/:roleId/windows/:windowId/opening-greeting",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<PutWindowOpeningGreetingBody>(
        putWindowOpeningGreetingBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.putWindowOpeningGreeting(
          params.roleId ?? "",
          params.windowId ?? "",
          {
            ...(body.greetingId === undefined ? {} : { greetingId: body.greetingId }),
            ...(body.content === undefined ? {} : { content: body.content }),
            ...(body.stageId === undefined ? {} : { stageId: body.stageId }),
          },
        ),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/story-continue",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<StoryContinueBody>(
        storyContinueSchema,
        await readJsonBody(request),
      );
      const roleId = params.roleId ?? "";
      const windowId = params.windowId ?? "";
      // 已存在意图的重试可跳过活动停止门槛，与消息提交的去重语义一致。
      const existing = services.conversation.findSubmittedStoryIntent(
        roleId,
        windowId,
        body.submissionId,
      );
      if (existing === null) {
        activity.assertCanStart(roleId);
      }
      const result = services.conversation.submitStoryContinue(roleId, windowId, {
        submissionId: body.submissionId,
      });
      return {
        status: result.duplicate ? 200 : 201,
        body: result,
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/story-continue/retry",
    async ({ request, params }): Promise<JsonResponse> => {
      // DL-203：失败续写按存储里的最新失败意图原位重试，不新建意图或伪造用户消息。
      const body = parseBody<StoryContinueRetryBody>(
        storyContinueRetrySchema,
        await readOptionalJsonBody(request),
      );
      const roleId = params.roleId ?? "";
      const windowId = params.windowId ?? "";
      // 校验直接故事窗口、自动推进开启与角色活动可用；旧轮由存储的新轮守卫拒绝。
      services.conversation.assertCanStoryContinue(roleId, windowId);
      activity.assertCanStart(roleId);
      const result = services.messages.retryFailedStory(
        roleId,
        windowId,
        body.intentId,
      );
      // 只有本次真正把同一意图改回待领取时才唤醒调度；重复点击不会并发启动。
      if (result.requeued) {
        services.conversation.wakePendingWork(roleId);
      }
      return { status: 200, body: result };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/messages",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<SubmitMessageBody>(
        submitMessageSchema,
        await readJsonBody(request),
      );
      const roleId = params.roleId ?? "";
      const windowId = params.windowId ?? "";
      // 先按提交标识找回已接收消息：角色随后停止也仍能确认原提交结果。
      const existing = services.conversation.findSubmittedMessage(
        roleId,
        windowId,
        body.submissionId,
      );
      if (existing === null) {
        activity.assertCanStart(roleId);
      }
      const result = services.conversation.submitMessage(roleId, windowId, {
        content: body.content ?? "",
        submissionId: body.submissionId,
        sourcePlatform: body.source ?? "nowadays",
        ...(body.channel === undefined ? {} : { channel: body.channel }),
        ...(body.attachmentIds === undefined
          ? {}
          : { attachmentIds: body.attachmentIds }),
        ...(body.references === undefined
          ? {}
          : { references: body.references }),
        ...(body.replyToMessageId === undefined
          ? {}
          : { replyToMessageId: body.replyToMessageId }),
      });
      return {
        status: result.duplicate ? 200 : 201,
        body: result,
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/messages/:messageId/retry",
    async ({ request, params }): Promise<JsonResponse> => {
      // DL-204：按消息编号校验当前失败目标并直接重调度；旧客户端的执行编号可选携带。
      const { executionId } = parseBody(
        retryReplySchema,
        await readOptionalJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.retryFailedReply(
          params.roleId ?? "",
          params.windowId ?? "",
          params.messageId ?? "",
          executionId,
        ),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/messages/:messageId/regenerate",
    ({ params }): JsonResponse => ({
      // DL-204：按消息编号校验当前最后一轮并复用已保存用户消息重新生成，
      // 不新增用户气泡，也不接受提交编号或伪造用户消息。
      status: 200,
      body: services.conversation.regenerateLatestReply(
        params.roleId ?? "",
        params.windowId ?? "",
        params.messageId ?? "",
      ),
    }),
  );

  router.add("POST", "/v1/roles/:roleId/windows/:windowId/messages/search", async ({ params, request }) => {
    const input = parseBody(historySearchSchema.extend({
      attachmentFilter: attachmentHistoryFilterSchema.default("all")
    }).strict().refine(value => value.query.length > 0 || value.attachmentFilter !== "all"), await readJsonBody(request));
    return { status: 200, body: services.messages.search(params.roleId!, params.windowId!, input) };
  });

  router.add(
    "GET",
    "/v1/roles/:roleId/windows/:windowId/messages",
    ({ params, url }): JsonResponse => {
      const afterRaw = url.searchParams.get("after");
      const beforeRaw = url.searchParams.get("before");
      if (afterRaw !== null && beforeRaw !== null) {
        throw new HttpError(
          400,
          "INVALID_QUERY",
          "查询参数 after 与 before 不能同时使用",
        );
      }
      const after =
        afterRaw === null
          ? null
          : queryInt(url, "after", {
              min: 0,
              max: 2_147_483_647,
            });
      const before =
        beforeRaw === null
          ? null
          : queryInt(url, "before", {
              min: 1,
              max: 2_147_483_647,
            });
      const limit = queryInt(url, "limit", {
        min: 1,
        max: 200,
        defaultValue: 50,
      });
      const channel = url.searchParams.get("channel");
      if (channel !== null && channel !== "scene" && channel !== "phone") {
        throw new AppError(400, "MESSAGE_CHANNEL_INVALID", "消息渠道无效");
      }
      const filterRaw = url.searchParams.get("attachmentFilter");
      const attachmentFilter =
        filterRaw === null
          ? "all"
          : attachmentHistoryFilterSchema.parse(filterRaw);
      return {
        status: 200,
        body: services.messages.list(
          params.roleId ?? "",
          params.windowId ?? "",
          after,
          limit,
          before,
          attachmentFilter,
          channel ?? undefined,
          streamClientId(url),
          url.searchParams.get("includePhoneState") === "1",
        ),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/windows/:windowId/messages/:messageId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.messages.get(
        params.roleId ?? "",
        params.windowId ?? "",
        params.messageId ?? "",
      ),
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/windows/:windowId/messages/:messageId",
    async ({ request, params }): Promise<JsonResponse> => {
      // DL-204：只允许当前直接窗口最新轮的用户消息按编号改文字，不触发重生成。
      const body = parseBody<EditLatestMessageBody>(
        editLatestMessageSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.editLatestUserMessage(
          params.roleId ?? "",
          params.windowId ?? "",
          params.messageId ?? "",
          body.content,
        ),
      };
    },
  );

  router.add(
    "DELETE",
    "/v1/roles/:roleId/windows/:windowId/messages/:messageId",
    ({ params }): JsonResponse => {
      const roleId = params.roleId ?? "";
      const body = services.conversation.softDeleteLatestMessage(
        roleId,
        params.windowId ?? "",
        params.messageId ?? "",
      );
      if (!body.alreadyDeleted && body.message.sender === "assistant") services.feedEvents.emit("activity", roleId);
      return { status: 200, body };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/presentation-ack",
    async ({ request, params }): Promise<JsonResponse> => {
      const parsed = presentationAckSchema.safeParse(await readJsonBody(request));
      if (!parsed.success) throw new HttpError(400, "PRESENTATION_ACK_INVALID", "演出确认参数无效");
      const { clientId, executionId, outputEpoch, throughOrdinal, lastAudioOrdinal } = parsed.data;
      return {
        status: 200,
        body: services.messages.recordPresentationAck(params.roleId ?? "", params.windowId ?? "", {
          clientId, executionId, outputEpoch, throughOrdinal,
          ...(lastAudioOrdinal === undefined ? {} : { lastAudioOrdinal }),
        }),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/windows/:windowId/input-state",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<InputStateBody>(
        inputStateBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.updateInputState({
          roleId: params.roleId ?? "",
          windowId: params.windowId ?? "",
          clientId: body.clientId ?? "",
          typing: body.typing,
        }),
      };
    },
  );

  router.add(
    "DELETE",
    "/v1/roles/:roleId/windows/:windowId/input-state",
    ({ params, url }): JsonResponse => {
      const clientId = url.searchParams.get("clientId");
      if (clientId === null || clientId.length === 0) {
        throw new InputStateInvalidError("缺少 clientId");
      }
      return {
        status: 200,
        body: services.conversation.clearInputState({
          roleId: params.roleId ?? "",
          windowId: params.windowId ?? "",
          clientId,
        }),
      };
    },
  );

  // 主角色旧入口沿用数字游标。桌面只订阅一条全角色流，重连时按角色分库补读。
  const shareEvents: RouteHandler = ({ request, response, params, url }) => {
    const seat = params.roleId ? services.roles.getRole(params.roleId) : null;
    if (seat && !seat.isBuiltin) throw new HttpError(404, "ADMIN_SEAT_REQUIRED", "此入口仅供主角色席位使用");
    const raw = request.headers["last-event-id"] ?? url.searchParams.get("after");
    let after: Record<string, number> = {};
    if (seat) {
      const cursor = parseSseCursor(request, url);
      if (cursor !== null) after[seat.roleId] = cursor;
    } else if (typeof raw === "string") {
      try { after = z.record(z.string(), z.int().nonnegative()).parse(JSON.parse(raw)); }
      catch { throw new SseCursorInvalidError(raw); }
    }
    const cursors: Record<string, number> = {};
    const replay: CommittedShare[] = [];
    for (const role of seat ? [seat] : services.roles.listRoles()) {
      const { roleId, defaultWindowId: windowId } = role;
      if (!windowId) continue;
      const history = services.autonomy.shareHistory(roleId, windowId, after[roleId] ?? null);
      cursors[roleId] = history.cursor;
      for (const item of history.shares) replay.push({ ...item, roleId, windowId });
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const sse = startSse(response);
    const id = () => seat ? String(cursors[seat.roleId]) : JSON.stringify(cursors);
    const send = (share: CommittedShare) => {
      if (seat && share.roleId !== seat.roleId) return;
      if (share.streamEventId <= (cursors[share.roleId] ?? 0)) return;
      cursors[share.roleId] = share.streamEventId;
      sse.write(`id: ${id()}\nevent: share\ndata: ${JSON.stringify({ source: "autonomy_share", ...share })}\n\n`);
    };
    sse.write(`id: ${id()}\nevent: ready\ndata: {}\n\n`);
    for (const share of replay) send(share);
    sse.disposeWith(services.autonomy.subscribeShares(send));
    return undefined;
  };
  router.add("GET", "/v1/share-events", shareEvents);
  router.add("GET", "/v1/roles/:roleId/share-events", shareEvents);

  router.add(
    "GET",
    "/v1/roles/:roleId/windows/:windowId/events",
    async ({ request, response, params, url }): Promise<undefined> => {
      const cursor = parseWindowStreamCursor(request, url);
      await services.conversation.streamEvents({
        roleId: params.roleId ?? "",
        windowId: params.windowId ?? "",
        ...cursor,
        clientId: cursor.protocol === 2 ? streamClientId(url) ?? null : url.searchParams.get("clientId"),
        request,
        response,
      });
      return undefined;
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/executions/:executionId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.conversation.getExecution(
        params.roleId ?? "",
        params.executionId ?? "",
      ),
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/tasks",
    ({ params, url }): JsonResponse => {
      const tasks = services.conversation.listTasks(params.roleId ?? "");
      const items = url.searchParams.get("view") === "feed"
        ? tasks.map(({ taskId, roleId, waitReason, awaitingReply }) => ({ taskId, roleId, waitReason, awaitingReply }))
        : tasks;
      return { status: 200, body: { items } };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/tasks/:taskId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.conversation.getTask(
        params.roleId ?? "",
        params.taskId ?? "",
      ),
    }),
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/tasks/:taskId/finish",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<TaskFinishBody>(
        taskFinishBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.finishTask({
          roleId: params.roleId ?? "",
          taskId: params.taskId ?? "",
          status: body.status,
          endReason: body.endReason,
        }),
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/tasks/:taskId/cancel",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<TaskCancelBody>(
        taskCancelBodySchema,
        await readOptionalJsonBody(request),
      );
      return {
        status: 200,
        body: services.conversation.cancelTask({
          roleId: params.roleId ?? "",
          taskId: params.taskId ?? "",
          ...(body.reason === undefined ? {} : { reason: body.reason }),
        }),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/autonomy",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.autonomy.getStatus(params.roleId ?? ""),
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/autonomy/budget",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.autonomy.getBudget(params.roleId ?? ""),
    }),
  );

  router.add(
    "PUT",
    "/v1/roles/:roleId/autonomy/budget",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<AutonomyBudgetBody>(
        autonomyBudgetBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.autonomy.setBudget(params.roleId ?? "", {
          unlimited: body.unlimited,
          ...(body.dailyLimit === undefined
            ? {}
            : { dailyLimit: body.dailyLimit }),
        }),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/autonomy/wakes",
    ({ params, url }): JsonResponse => {
      const limit = queryInt(url, "limit", {
        min: 1,
        max: 500,
        defaultValue: 100,
      });
      const offset = queryInt(url, "offset", { min: 0, max: 1_000_000_000, defaultValue: 0 });
      return {
        status: 200,
        body: {
          items: url.searchParams.get("view") === "feed"
            ? services.autonomy.listFeedWakes(params.roleId ?? "", limit, offset)
            : services.autonomy.listWakes(params.roleId ?? "", limit, offset),
        },
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/autonomy/wakes",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<AutonomyWakeBody>(
        autonomyWakeBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 201,
        body: services.autonomy.scheduleWake(params.roleId ?? "", body, "desktop-user"),
      };
    },
  );

  router.add("PATCH", "/v1/roles/:roleId/autonomy/schedules/:scheduleId", async ({ request,params }):Promise<JsonResponse> => {
    const schema=z.object({expectedRevision:z.number().int().positive(),wakeAt:z.iso.datetime({offset:true}),
      intent:z.string().trim().min(1).max(2000)}).strict();
    const change=parseBody<z.infer<typeof schema>>(schema,await readJsonBody(request));
    return {status:200,body:services.autonomy.reviseSchedule(params.roleId ?? "",params.scheduleId ?? "",change)};
  });

  router.add(
    "DELETE",
    "/v1/roles/:roleId/autonomy/wakes/:wakeId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.autonomy.cancelWake(
        params.roleId ?? "",
        params.wakeId ?? "",
      ),
    }),
  );

  const roleNameResolver = (): ResolveRoleName => {
    const cache = new Map<string, string | null>();
    return (targetRoleId) => {
      if (cache.has(targetRoleId)) {
        return cache.get(targetRoleId) ?? null;
      }
      let name: string | null = null;
      try {
        name = services.roles.getRole?.(targetRoleId)?.displayName ?? null;
      } catch {
        name = null;
      }
      cache.set(targetRoleId, name);
      return name;
    };
  };

  router.add(
    "GET",
    "/v1/roles/:roleId/autonomy/activities",
    ({ params, url }): JsonResponse => {
      const limit = queryInt(url, "limit", {
        min: 1,
        max: 500,
        defaultValue: 100,
      });
      const offset = queryInt(url, "offset", { min: 0, max: 1_000_000_000, defaultValue: 0 });
      if (url.searchParams.get("view") === "feed") {
        return {
          status: 200,
          body: {
            items: services.autonomy.listFeedActivities(
              params.roleId ?? "",
              limit,
              offset,
              roleNameResolver(),
            ),
          },
        };
      }
      return {
        status: 200,
        body: {
          items: url.searchParams.get("includeSharedMessage") === "1"
            ? services.autonomy.listActivitiesWithShares(params.roleId ?? "", limit, offset)
            : services.autonomy.listActivities(params.roleId ?? "", limit, offset),
        },
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/feed/actions",
    ({ params, url }): JsonResponse => {
      const limit = queryInt(url, "limit", {
        min: 1,
        max: 500,
        defaultValue: 100,
      });
      const offset = queryInt(url, "offset", { min: 0, max: 1_000_000_000, defaultValue: 0 });
      return {
        status: 200,
        body: {
          items: services.conversation.listFeedActions(
            params.roleId ?? "",
            limit,
            offset,
            roleNameResolver(),
          ),
        },
      };
    },
  );

  router.add(
    "POST",
    "/v1/resources",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody<CreateResourceBody>(
        createResourceSchema,
        await readJsonBody(request),
      );
      return { status: 201, body: services.resources.create(body) };
    },
  );

  router.add("GET", "/v1/resources", ({ url }): JsonResponse => {
    const rawKind = url.searchParams.get("kind");
    let kind;
    if (rawKind !== null) {
      const parsed = resourceKindSchema.safeParse(rawKind);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "INVALID_QUERY",
          "查询参数 kind 必须是 model、mcp 或 skill",
        );
      }
      kind = parsed.data;
    }
    return {
      status: 200,
      body: { items: services.modelDirectory.withTextModels(services.resources.list(kind)) },
    };
  });

  router.add(
    "GET",
    "/v1/resources/:resourceId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.getView(params.resourceId ?? ""),
    }),
  );

  router.add(
    "GET",
    "/v1/resources/:resourceId/references",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.references(params.resourceId ?? ""),
    }),
  );

  router.add(
    "GET",
    "/v1/resources/:resourceId/impact",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.impact(params.resourceId ?? ""),
    }),
  );

  router.add(
    "PATCH",
    "/v1/resources/:resourceId",
    async ({ request, params }): Promise<JsonResponse> => {
      const resourceId = params.resourceId ?? "";
      const body = parseBody<UpdateResourceBody>(
        updateResourceSchema,
        await readJsonBody(request),
      );
      const { view, connectionChanged, pausedRoleIds } = await updateResourceConnection(services.resources, resourceId, body);
      return { status: 200, body: { ...view, maintenance: { connectionChanged, pausedRoleIds } } };
    },
  );

  router.add(
    "DELETE",
    "/v1/resources/:resourceId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.remove(params.resourceId ?? ""),
    }),
  );

  router.add(
    "POST",
    "/v1/resources/:resourceId/models",
    async ({ params }): Promise<JsonResponse> => ({
      status: 200,
      body: await services.modelServices.listModelsForResource(
        params.resourceId ?? "",
      ),
    }),
  );

  router.add(
    "POST",
    "/v1/resources/:resourceId/model-test",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<ResourceModelTestBody>(
        resourceModelTestSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: await services.modelServices.testForResource(
          params.resourceId ?? "",
          body.model,
        ),
      };
    },
  );

  router.add(
    "POST",
    "/v1/resources/:resourceId/secret/reveal",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.revealSecret(params.resourceId ?? ""),
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/bindings",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.resources.bindingsView(params.roleId ?? ""),
    }),
  );

  router.add(
    "PUT",
    "/v1/roles/:roleId/bindings",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<PutBindingsBody>(
        putBindingsSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.resources.replaceBindings(
          params.roleId ?? "",
          body.bindings,
          body.expectedRevision,
        ),
      };
    },
  );

  const sceneAssistant = "/v1/roles/:roleId/scene-assistant";
  router.add("GET", sceneAssistant, ({ params }): JsonResponse => ({
    status: 200, body: services.resources.sceneAssistant(params.roleId ?? ""),
  }));
  router.add("PUT", sceneAssistant, async ({ params, request }): Promise<JsonResponse> => ({
    status: 200, body: services.resources.saveSceneAssistant(params.roleId ?? "",
      parseBody(saveSceneAssistantSchema, await readJsonBody(request))),
  }));

  const preferencesPath = "/v1/roles/:roleId/learned-preferences";
  const revision = z.object({ expectedRevision: z.number().int().positive() }).strict();
  router.add("GET", preferencesPath, ({params}): JsonResponse => ({
    status: 200, body: { items: services.memory.listLearnedPreferences(params.roleId ?? "") },
  }));
  router.add("PATCH", preferencesPath + "/:id", async ({request,params}): Promise<JsonResponse> => {
    const body = parseBody(revision.extend({locked:z.boolean()}), await readJsonBody(request));
    return {status:200, body:services.memory.manageLearnedPreference(params.roleId ?? "",params.id ?? "",
      body.expectedRevision,body.locked ? "lock" : "unlock")};
  });
  router.add("DELETE", preferencesPath + "/:id", async ({request,params}): Promise<JsonResponse> => {
    const body = parseBody(revision, await readJsonBody(request));
    return {status:200, body:services.memory.manageLearnedPreference(params.roleId ?? "",params.id ?? "",
      body.expectedRevision,"delete")};
  });

  router.add(
    "POST",
    "/v1/roles/:roleId/memory/search",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<MemorySearchBody>(
        memorySearchBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: await services.memory.searchHybrid(params.roleId ?? "", body, {
          mode: "manual",
        }),
      };
    },
  );

  // 全局可选 Embedding 配置：未开启时记忆检索完全走纯 FTS5（409 ARCH-03）。
  router.add("GET", "/v1/memory/embedding-settings", (): JsonResponse => ({
    status: 200,
    body: { settings: services.memoryEmbeddingSettings.get() },
  }));

  router.add(
    "PUT",
    "/v1/memory/embedding-settings",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(
        memoryEmbeddingSettingsUpdateSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: { settings: services.memoryEmbeddingSettings.update(body) },
      };
    },
  );

  router.add(
    "POST",
    "/v1/memory/embedding-settings/test",
    async ({ request }): Promise<JsonResponse> => {
      const input = parseBody(
        memoryEmbeddingTestSchema,
        await readJsonBody(request),
      );
      const result = await services.memoryEmbeddingSettings.testConnection(input);
      return { status: 200, body: { result } };
    },
  );

  // DL-209：出站网络策略。返回当前设置、实际生效路由与系统代理探测结果。
  router.add("GET", "/v1/network/proxy-settings", async (): Promise<JsonResponse> => ({
    status: 200,
    body: { settings: await services.networkProxySettings.get() },
  }));

  router.add(
    "PUT",
    "/v1/network/proxy-settings",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(
        networkProxySettingsUpdateSchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: { settings: await services.networkProxySettings.update(body) },
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/memory/events/:eventId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.memory.getEvent(
        params.roleId ?? "",
        params.eventId ?? "",
      ),
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/memory/events/:eventId",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<EventCorrectionBody>(
        eventCorrectionBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.memory.correctEvent(
          params.roleId ?? "",
          params.eventId ?? "",
          body,
          "user_correction",
        ),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/memory/evidence/:evidenceId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.memory.getEvidence(
        params.roleId ?? "",
        params.evidenceId ?? "",
      ),
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/memory/summaries/:summaryId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.memory.getSummary(
        params.roleId ?? "",
        params.summaryId ?? "",
      ),
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/memory/summaries/:summaryId",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<SummaryCorrectionBody>(
        summaryCorrectionBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.memory.correctSummary(
          params.roleId ?? "",
          params.summaryId ?? "",
          body,
          "user_correction",
        ),
      };
    },
  );

  router.add("GET", "/v1/roles/:roleId/diaries", ({ params }): JsonResponse => ({
    status: 200,
    body: { items: services.memory.listDiaries(params.roleId ?? "") },
  }));

  router.add(
    "POST",
    "/v1/roles/:roleId/diaries",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<DiaryCreateBody>(
        diaryCreateBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 201,
        body: services.memory.createDiary(params.roleId ?? "", body),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/diaries/:diaryId",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.memory.getDiary(
        params.roleId ?? "",
        params.diaryId ?? "",
      ),
    }),
  );

  router.add(
    "PATCH",
    "/v1/roles/:roleId/diaries/:diaryId",
    async ({ request, params }): Promise<JsonResponse> => {
      const body = parseBody<DiaryUpdateBody>(
        diaryUpdateBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: services.memory.updateDiary(
          params.roleId ?? "",
          params.diaryId ?? "",
          body,
        ),
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/memory/status",
    ({ params }): JsonResponse => ({
      status: 200,
      body: services.memory.getStatus(params.roleId ?? ""),
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/memory/batches",
    ({ params, url }): JsonResponse => {
      const limit = queryInt(url, "limit", {
        min: 1,
        max: 200,
        defaultValue: 50,
      });
      const offset = queryInt(url, "offset", { min: 0, max: 1_000_000_000, defaultValue: 0 });
      return {
        status: 200,
        body: {
          items: services.memory.listBatches(params.roleId ?? "", limit, offset),
        },
      };
    },
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/memory/batches",
    ({ params }): JsonResponse => {
      const roleId = params.roleId ?? "";
      // 删除收尾期间不再接收新的手动整理；已有任务照常收尾（283 §15 R03）。
      if (services.roleDeletion.isDeleting(roleId)) {
        throw new HttpError(
          409,
          "ROLE_DELETING",
          "角色正在删除，不能再发起记忆整理",
          { roleId },
        );
      }
      const result = services.memory.trigger(roleId);
      void services.conversation.runMemoryPending(roleId);
      return { status: 202, body: result };
    },
  );

  router.add(
    "POST",
    "/v1/model-services/models",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody<ModelServiceConfigBody>(
        modelServiceConfigBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: await services.modelServices.listModels(body),
      };
    },
  );

  router.add(
    "POST",
    "/v1/model-services/test",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody<ModelServiceTestBody>(
        modelServiceTestBodySchema,
        await readJsonBody(request),
      );
      return {
        status: 200,
        body: await services.modelServices.test(body),
      };
    },
  );

  router.add(
    "GET",
    "/v1/usage/tokens",
    ({ url }): JsonResponse => {
      const rangeRaw = url.searchParams.get("range")?.trim() || "7d";
      if (!(TOKEN_USAGE_RANGES as readonly string[]).includes(rangeRaw)) {
        throw new HttpError(400, "INVALID_QUERY", "range 必须为 today、7d、30d 或 all");
      }
      const categoryRaw = url.searchParams.get("category")?.trim() || null;
      if (
        categoryRaw !== null &&
        !(TOKEN_USAGE_CATEGORIES as readonly string[]).includes(categoryRaw)
      ) {
        throw new HttpError(400, "INVALID_QUERY", "不支持的用量用途分类");
      }
      const roleKey = url.searchParams.get("roleKey")?.trim() || null;
      const modelKey = url.searchParams.get("modelKey")?.trim() || null;
      return {
        status: 200,
        body: services.tokenUsage.getSummary({
          range: rangeRaw as TokenUsageRange,
          roleKey,
          category: categoryRaw as TokenUsageCategory | null,
          modelKey,
        }),
      };
    },
  );

  registerAppearanceRoutes(router, services);
  registerMessageAttachmentRoutes(router, services);
  registerVoiceRoutes(router, services);
  registerVoiceServiceRoutes(router, services);
  registerSceneImageRoutes(router, services);
  registerImageServiceRoutes(router, services);

  return router;
}

const clientIdSchema = z.string().trim().min(1).max(128);
const presentationAckSchema = z.strictObject({
  clientId: clientIdSchema,
  executionId: z.string().trim().min(1).max(128),
  outputEpoch: z.int().positive(),
  throughOrdinal: z.int().nonnegative(),
  lastAudioOrdinal: z.int().nonnegative().optional(),
});

function streamClientId(url: URL): string | undefined {
  const values = url.searchParams.getAll("clientId");
  if (!values.length) return undefined;
  const id = clientIdSchema.safeParse(values[0]);
  if (values.length !== 1 || !id.success) throw new HttpError(400, "INVALID_QUERY", "clientId 无效");
  return id.data;
}

function parseWindowStreamCursor(request: import("node:http").IncomingMessage, url: URL) {
  const params = url.searchParams;
  const protocol = params.get("protocol");
  const epoch = params.get("streamEpoch");
  if ((protocol === null || protocol === "1") && epoch === null) {
    return { protocol: 1 as const, after: parseSseCursor(request, url) };
  }
  if ((protocol !== null && protocol !== "2") ||
      ["protocol", "streamEpoch", "after"].some(key => params.getAll(key).length > 1)) {
    throw new SseCursorInvalidError(protocol);
  }
  const cursors: StreamCursor[] = [];
  function add(rawEpoch: string | null, rawId: string | null) {
    const cursor = { streamEpoch: Number(rawEpoch), eventId: Number(rawId) };
    if (!/^\d+$/.test(rawEpoch ?? "") || !/^\d+$/.test(rawId ?? "") || !isStreamCursor(cursor)) {
      throw new SseCursorInvalidError([rawEpoch, rawId]);
    }
    cursors.push(cursor);
  }
  const after = params.get("after");
  if (epoch !== null || after !== null) add(epoch, after);
  const header = request.headers["last-event-id"];
  if (header !== undefined) {
    const parts = typeof header === "string" ? header.split(":") : [];
    if (parts.length !== 2) throw new SseCursorInvalidError(header);
    add(parts[0]!, parts[1]!);
  }
  return { protocol: 2 as const, cursors };
}

function parseSseCursor(
  request: import("node:http").IncomingMessage,
  url: URL,
): number | null {
  const header = request.headers["last-event-id"];
  const candidates = [
    url.searchParams.get("after"),
    typeof header === "string" ? header : null,
  ].filter((raw): raw is string => raw !== null);
  if (candidates.length === 0) {
    return null;
  }
  // EventSource 自动重连会保留原 URL 并补上 Last-Event-ID；
  // 两边同时存在时从较新的游标继续，避免重复重放。
  let cursor = 0;
  for (const raw of candidates) {
    if (!/^\d+$/.test(raw)) {
      throw new SseCursorInvalidError(raw);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SseCursorInvalidError(raw);
    }
    cursor = Math.max(cursor, value);
  }
  return cursor;
}

const MAX_CARD_TEXT_FILE_BYTES = 24 * 1024 * 1024;
const MAX_CARD_PNG_FILE_BYTES = 32 * 1024 * 1024;

function validateRoleCardUploadSizes(files: readonly RoleCardUploadFile[]): void {
  for (const file of files) {
    const isPng =
      file.fileName.toLowerCase().endsWith(".png") ||
      (file.data.length >= 8 &&
        file.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
    const limit = isPng ? MAX_CARD_PNG_FILE_BYTES : MAX_CARD_TEXT_FILE_BYTES;
    if (file.data.length > limit) {
      throw new HttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        `角色卡文件「${file.fileName}」超过体积上限`,
      );
    }
  }
}

async function readRoleCardParseFiles(
  request: import("node:http").IncomingMessage,
): Promise<RoleCardUploadFile[]> {
  const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
  if (contentType.startsWith("multipart/form-data")) {
    const form = await readMultipartForm(request);
    const collected = [
      ...(form.files.get("files") ?? []),
      ...(form.files.get("file") ?? []),
    ];
    const files: RoleCardUploadFile[] = collected.map((f) => ({
      fileName: f.fileName,
      data: f.data,
    }));
    validateRoleCardUploadSizes(files);
    return files;
  }

  const body = await readJsonBody(request, MAX_CARD_TEXT_FILE_BYTES);
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.files)) {
      const files: RoleCardUploadFile[] = [];
      for (const item of obj.files) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { fileName?: unknown }).fileName === "string" &&
          typeof (item as { content?: unknown }).content === "string"
        ) {
          files.push({
            fileName: (item as { fileName: string }).fileName,
            data: Buffer.from((item as { content: string }).content, "utf8"),
          });
        }
      }
      validateRoleCardUploadSizes(files);
      return files;
    }
    if (typeof obj.fileName === "string" && typeof obj.content === "string") {
      const files = [{ fileName: obj.fileName, data: Buffer.from(obj.content, "utf8") }];
      validateRoleCardUploadSizes(files);
      return files;
    }
    return [{ fileName: "card.json", data: Buffer.from(JSON.stringify(obj), "utf8") }];
  }
  throw new HttpError(400, "INVALID_REQUEST_BODY", "请上传角色卡文件或提交合法 JSON");
}

function parseOptionalJsonField(raw: string | undefined, fieldName: string): unknown {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_REQUEST_BODY", `字段 ${fieldName} 不是合法 JSON`);
  }
}

function parseOptionalBoolField(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true" || lowered === "1") return true;
  if (lowered === "false" || lowered === "0") return false;
  return undefined;
}

async function readRoleCardCommitRequest(
  request: import("node:http").IncomingMessage,
): Promise<RoleCardCommitInput> {
  const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
  if (contentType.startsWith("multipart/form-data")) {
    const form = await readMultipartForm(request);
    const collected = [
      ...(form.files.get("files") ?? []),
      ...(form.files.get("file") ?? []),
    ];
    const files: RoleCardUploadFile[] = collected.map((f) => ({
      fileName: f.fileName,
      data: f.data,
    }));
    const portraitParts = form.files.get("portrait") ?? [];
    const portraitFile = portraitParts[0]
      ? { fileName: portraitParts[0].fileName, data: portraitParts[0].data }
      : undefined;
    validateRoleCardUploadSizes(portraitFile ? [...files, portraitFile] : files);

    const rawPayload = parseOptionalJsonField(form.fields.get("payload"), "payload");
    const payloadObj =
      rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : undefined;
    const rawStageCardSet =
      parseOptionalJsonField(form.fields.get("stageCardSet"), "stageCardSet") ??
      (payloadObj && "stageCardSet" in payloadObj ? payloadObj.stageCardSet : payloadObj);
    const rawWorldbooks =
      parseOptionalJsonField(form.fields.get("worldbooks"), "worldbooks") ??
      (payloadObj && "worldbooks" in payloadObj ? payloadObj.worldbooks : undefined);
    const displayNameField =
      form.fields.get("displayName") ??
      (typeof payloadObj?.displayName === "string" ? payloadObj.displayName : undefined);
    const bioField =
      form.fields.get("bio") ??
      (typeof payloadObj?.bio === "string" ? payloadObj.bio : undefined);
    const importWorldbook =
      parseOptionalBoolField(form.fields.get("importWorldbook")) ??
      (typeof payloadObj?.importWorldbook === "boolean" ? payloadObj.importWorldbook : undefined);
    const usePngPortrait =
      parseOptionalBoolField(form.fields.get("usePngPortrait")) ??
      (typeof payloadObj?.usePngPortrait === "boolean" ? payloadObj.usePngPortrait : undefined);
    const revRaw = form.fields.get("expectedRevision");
    const revNum =
      revRaw !== undefined && revRaw.trim() !== ""
        ? Number(revRaw)
        : typeof payloadObj?.expectedRevision === "number"
          ? payloadObj.expectedRevision
          : undefined;
    return {
      ...(files.length > 0 ? { files } : {}),
      ...(portraitFile ? { portrait: portraitFile } : {}),
      ...(rawStageCardSet === undefined ? {} : { stageCardSet: rawStageCardSet }),
      ...(rawWorldbooks === undefined ? {} : { worldbooks: rawWorldbooks }),
      ...(displayNameField !== undefined ? { displayName: displayNameField } : {}),
      ...(bioField !== undefined ? { bio: bioField } : {}),
      ...(importWorldbook !== undefined ? { importWorldbook } : {}),
      ...(usePngPortrait !== undefined ? { usePngPortrait } : {}),
      ...(revNum !== undefined && Number.isInteger(revNum) && revNum >= 1
        ? { expectedRevision: revNum }
        : {}),
    };
  }

  const body = await readJsonBody(request, MAX_CARD_TEXT_FILE_BYTES);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "角色卡导入请求体须为 JSON 对象");
  }
  const obj = body as Record<string, unknown>;
  const files: RoleCardUploadFile[] = [];
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { fileName?: unknown }).fileName === "string" &&
        typeof (item as { content?: unknown }).content === "string"
      ) {
        files.push({
          fileName: (item as { fileName: string }).fileName,
          data: Buffer.from((item as { content: string }).content, "utf8"),
        });
      }
    }
  } else if (typeof obj.fileName === "string" && typeof obj.content === "string") {
    files.push({ fileName: obj.fileName, data: Buffer.from(obj.content, "utf8") });
  } else if (obj.stageCardSet === undefined) {
    files.push({ fileName: "card.json", data: Buffer.from(JSON.stringify(obj), "utf8") });
  }
  validateRoleCardUploadSizes(files);
  return {
    ...(files.length > 0 ? { files } : {}),
    ...(obj.stageCardSet === undefined ? {} : { stageCardSet: obj.stageCardSet }),
    ...(obj.worldbooks === undefined ? {} : { worldbooks: obj.worldbooks }),
    ...(typeof obj.displayName === "string" ? { displayName: obj.displayName } : {}),
    ...(typeof obj.bio === "string" ? { bio: obj.bio } : {}),
    ...(typeof obj.importWorldbook === "boolean" ? { importWorldbook: obj.importWorldbook } : {}),
    ...(typeof obj.usePngPortrait === "boolean" ? { usePngPortrait: obj.usePngPortrait } : {}),
    ...(typeof obj.expectedRevision === "number" && Number.isInteger(obj.expectedRevision)
      ? { expectedRevision: obj.expectedRevision }
      : {}),
  };
}
