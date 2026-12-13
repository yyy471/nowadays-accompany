import { z } from "zod";
import { ROLE_EXPORT_MODULE_KEYS } from "../application/transfer/role-module-export-catalog.js";
import type { RoleTransferHttpService } from "../application/transfer/role-transfer-service.js";
import type { RoleWorkspaceService } from "../application/role/role-workspace-service.js";
import { readJsonBody } from "./body.js";
import { HttpError, type JsonResponse } from "./errors.js";
import type { Router } from "./router.js";
import { parseBody } from "./validation.js";

export interface RoleTransferWorkspaceServices {
  roleWorkspace: RoleWorkspaceService;
  roleTransfer: RoleTransferHttpService;
}

const legacyExportBodySchema = z.object({
  file: z.string().trim().min(1),
});

const moduleExportBodySchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("preview"),
    modules: z.array(z.enum(ROLE_EXPORT_MODULE_KEYS)).min(1).max(ROLE_EXPORT_MODULE_KEYS.length)
      .refine((modules) => new Set(modules).size === modules.length, "模块不可重复"),
  }),
  z.strictObject({
    action: z.literal("confirm"),
    previewId: z.string().uuid(),
    destination: z.string().min(1),
  }),
]);

const preflightBodySchema = z.object({
  file: z.string().trim().min(1),
  mapping: z.record(z.string(), z.string()).optional(),
});

const applyBodySchema = z.object({
  file: z.string().trim().min(1),
  token: z.string().min(1),
  mapping: z.record(z.string(), z.string()).optional(),
  choice: z.enum(["local", "package"]).optional(),
});

const importSourceFields = {
  source: z.string().trim().min(1).max(32_767),
  entry: z.enum(["create", "status", "worldbooks", "presets", "card", "outfits"]),
  roleId: z.string().uuid().optional(),
};
const inspectModuleImportBodySchema = z.strictObject({ ...importSourceFields, forStageAppend: z.boolean().optional() });
const materialId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const previewModuleCardBodySchema = z.strictObject({ source: importSourceFields.source, id: materialId, forStageAppend: z.boolean().optional() });
const previewModuleItemBodySchema = z.strictObject({
  ...importSourceFields, module: z.enum(["worldbooks", "presets", "outfits", "voice", "memory", "diaries", "conversations"]),
  id: materialId, homeKey: materialId.optional(), mergeIds: z.array(materialId).optional(),
  picture: z.union([z.number().int().nonnegative(), z.literal("reference")]).optional(),
});
const wardrobeChoice = z.strictObject({
  name: z.string().trim().min(1).max(100),
  mergeIds: z.array(materialId),
  homeKey: materialId.optional(),
});
const batchSchema = z.strictObject({
  roleId: z.string().uuid(), source: importSourceFields.source, previous: z.string().uuid().optional(),
  items: z.array(z.strictObject({ id: materialId, choice: wardrobeChoice })).min(1).optional(),
});
const previewModuleImportBodySchema = z.strictObject({
  operationId: z.string().uuid().optional(),
  ...importSourceFields,
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("new") }),
    z.strictObject({ kind: z.literal("existing"), roleId: z.string().uuid() }),
  ]),
  selection: z.array(z.strictObject({ module: z.enum(ROLE_EXPORT_MODULE_KEYS), id: materialId })).min(1),
  draftBookIndex: z.array(z.strictObject({
    id: z.string().min(1).max(96).refine(id => id === id.trim()),
    name: z.string(),
  })).refine(books => new Set(books.map(({ id }) => id)).size === books.length, "世界书 ID 须唯一").optional(),
  options: z.strictObject({
    createDefinition: z.strictObject({
      displayName: z.string().trim().max(200),
      bio: z.string().max(800_000).optional(),
      profile: z.string().max(800_000).optional(),
    }).optional(),
    bookConflicts: z.record(materialId, z.enum(["replace", "rename", "skip"])).optional(),
    presetBindId: materialId.optional(),
    outfitBindId: materialId.optional(),
    wardrobe: wardrobeChoice.optional(),
    batchId: z.string().uuid().optional(),
  }).optional(),
});
const confirmModuleImportBodySchema = z.strictObject({ previewId: z.string().uuid(), operationId: z.string().uuid().optional() });
const importProgressSchema = z.strictObject({ operationId: z.string().uuid(), cancel: z.boolean().optional() });

/**
 * 角色工作空间笔记浏览与单角色迁移接口（409 UX-05）。
 *
 * 迁移的导出／导入会先经服务层 `activity.guardRole` 持有停机租约，
 * 因此这里不把路由登记进 `ROLE_CONFIG_WRITES`，避免守卫重复加锁。
 * 模块导出只读取角色材料，可在角色活动时预览和确认。
 */
export function registerRoleTransferWorkspaceRoutes(
  router: Router,
  services: RoleTransferWorkspaceServices,
): Router {
  router.add(
    "GET",
    "/v1/roles/:roleId/workspace/notes",
    async ({ params }): Promise<JsonResponse> => {
      const { items, truncated } = await services.roleWorkspace.listNotesWithMetaAsync(params.roleId ?? "");
      return { status: 200, body: { items, truncated } };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/workspace/note",
    ({ params, url }): JsonResponse => {
      const relativePath = url.searchParams.get("path");
      if (relativePath === null || relativePath.trim().length === 0) {
        throw new HttpError(400, "INVALID_QUERY", "请指定笔记路径 path");
      }
      return {
        status: 200,
        body: { note: services.roleWorkspace.readNote(params.roleId ?? "", relativePath) },
      };
    },
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/workspace/path",
    ({ params }): JsonResponse => ({
      status: 200,
      body: { path: services.roleWorkspace.getWorkspaceDir(params.roleId ?? "") },
    }),
  );

  router.add(
    "GET",
    "/v1/roles/:roleId/transfer/export",
    ({ params }): JsonResponse => ({
      status: 200,
      body: { modules: services.roleTransfer.exportModuleCatalog(params.roleId ?? "") },
    }),
  );

  router.add(
    "POST",
    "/v1/roles/:roleId/transfer/export",
    async ({ request, params }): Promise<JsonResponse> => {
      const input = await readJsonBody(request);
      const roleId = params.roleId ?? "";
      if (input && typeof input === "object" && "action" in input) {
        const body = parseBody(moduleExportBodySchema, input);
        if (body.action === "preview") {
          return { status: 200, body: { preview: await services.roleTransfer.previewModuleExport(roleId, body.modules) } };
        }
        return {
          status: 200,
          body: { result: await services.roleTransfer.confirmModuleExport(roleId, body.previewId, body.destination) },
        };
      }
      const body = parseBody(legacyExportBodySchema, input);
      return {
        status: 200,
        body: { result: await services.roleTransfer.exportRole(roleId, body.file) },
      };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/inspect",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(inspectModuleImportBodySchema, await readJsonBody(request));
      return { status: 200, body: { source: await services.roleTransfer.inspectModuleImport(body) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/card-preview",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(previewModuleCardBodySchema, await readJsonBody(request));
      return { status: 200, body: { preview: await services.roleTransfer.previewModuleCard(body.source, body.id, body.forStageAppend) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/item-preview",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(previewModuleItemBodySchema, await readJsonBody(request));
      return { status: 200, body: { preview: await services.roleTransfer.previewModuleItem(body) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/outfit-batch",
    async ({ request }): Promise<JsonResponse> => {
      const input = parseBody(batchSchema, await readJsonBody(request));
      return { status: 200, body: { batchId: await services.roleTransfer.updateOutfitBatch(input) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/progress",
    async ({ request }): Promise<JsonResponse> => {
      const { operationId, cancel } = parseBody(importProgressSchema, await readJsonBody(request));
      return { status: 200, body: { progress: services.roleTransfer.importProgress(operationId, cancel) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/preflight",
    async ({ request }): Promise<JsonResponse> => {
      const { operationId, ...body } = parseBody(previewModuleImportBodySchema, await readJsonBody(request));
      return { status: 200, body: { preview: await services.roleTransfer.previewModuleImport(body, operationId) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-module-imports/confirm",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(confirmModuleImportBodySchema, await readJsonBody(request));
      return { status: 200, body: { result: await services.roleTransfer.confirmModuleImport(body.previewId, body.operationId) } };
    },
  );

  router.add(
    "POST",
    "/v1/role-transfers/preflight",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(preflightBodySchema, await readJsonBody(request));
      return {
        status: 200,
        body: { preview: await services.roleTransfer.preflightImport(body.file, body.mapping ?? {}) },
      };
    },
  );

  router.add(
    "POST",
    "/v1/role-transfers/apply",
    async ({ request }): Promise<JsonResponse> => {
      const body = parseBody(applyBodySchema, await readJsonBody(request));
      return {
        status: 200,
        body: {
          result: await services.roleTransfer.applyImport({
            file: body.file,
            token: body.token,
            ...(body.mapping === undefined ? {} : { mapping: body.mapping }),
            ...(body.choice === undefined ? {} : { choice: body.choice }),
          }),
        },
      };
    },
  );

  return router;
}
