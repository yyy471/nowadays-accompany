import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { putWorldbooksSchema, type WorldbookRuntimeSnapshot } from "../../domain/worldbook.js";
import { mcpConfigSchema, isManagedPiResource } from "../../domain/resource.js";
import { readStageCardSetFromPayload } from "../../domain/stage-card.js";
import { updateRoleDialoguePresetSchema, saveVoiceSchema } from "../../domain/role-settings-input.js";
import { networkProxySettingsUpdateSchema } from "../settings/network-proxy-settings.js";
import { probeMcp } from "../resources/mcp-probe.js";
import { publicUrl } from "./admin-credentials.js";
import { imageCatalog, publicChecks, publicNames } from "./admin-image-settings.js";
import { workflowKinds } from "../../domain/scene-image-settings.js";
import type { AdminToolServices } from "./admin-services.js";

export const settingsInput = z.strictObject({
  action: z.enum(["proxy_get", "proxy_save", "engineering_get", "engineering_save", "preset_list", "preset_get", "preset_save",
    "model_list", "mcp_probe", "skill_discover", "skill_import", "voice_save", "voice_probe", "image_probe", "image_workflows"]),
  roleId: z.string().optional(), resourceId: z.string().optional(), config: z.record(z.string(), z.unknown()).optional(),
});

export async function manageSettings(input: AdminToolServices, args: unknown, signal: AbortSignal) {
  const { action, roleId, resourceId, config } = settingsInput.parse(args);
  function required<T>(value: T | undefined, key: string): T {
    if (!value) throw new AppError(400, "ADMIN_SETTING_REQUIRED", "缺少 " + key);
    return value;
  }
  const role = () => required(roleId, "roleId");
  const resource = () => required(resourceId, "resourceId");
  const proxy = () => required(input.proxy, "网络设置服务");
  const pool = () => required(input.engineering, "工程设置服务");
  const voice = () => required(input.voice, "语音服务");
  switch (action) {
    case "proxy_save":
    case "proxy_get": {
      if (action === "proxy_save") {
        const settings = networkProxySettingsUpdateSchema.parse(config);
        if (settings.mode !== "manual") {
          settings.proxyUrl = null;
          delete settings.noProxy;
        }
        await proxy().update(settings);
      }
      const data = await proxy().get();
      return { mode: data.mode, proxyUrl: publicUrl(data.proxyUrl), noProxy: data.noProxy,
        effective: { kind: data.effective.kind, source: data.effective.source, proxyUrl: publicUrl(data.effective.proxyUrl) } };
    }
    case "engineering_get": return pool().settings();
    case "engineering_save": return pool().updateDelegated(config);
    case "preset_list": return input.roles.listDialoguePresets();
    case "preset_get": return input.roles.getRoleDialoguePreset(role());
    case "preset_save":
      if (role() === input.builtinRoleId) throw new AppError(409, "SELF_MODIFICATION_VIA_SETTINGS_ONLY", "主角色预设请在设置页操作");
      input.roles.saveRoleDialoguePreset(role(), updateRoleDialoguePresetSchema.omit({ writing: true }).required({ expectedVersion: true }).parse(config));
      return input.roles.getRoleDialoguePreset(role());
    case "model_list": {
      const catalog = await input.modelServices.listModelsForResource(resource(), { signal });
      // 部分提供方直接返回本地预置，列出模型不能作为生成请求已连通的证据。
      return { ...catalog, resourceId, modelCount: catalog.models.length, source: catalog.source ?? "remote" };
    }
    case "mcp_probe": {
      const saved = input.resources.get(resource());
      if (saved.kind !== "mcp" || !saved.enabled || isManagedPiResource(saved))
        throw new AppError(409, "MCP_UNAVAILABLE", "请选择启用的普通 MCP");
      const probe = await probeMcp(mcpConfigSchema.parse(saved.config), input.proxy?.outbound, signal);
      return { ok: true, resourceId, toolCount: probe.tools.length, tools: probe.tools.map(t => t.name) };
    }
    case "skill_discover": return input.resources.discoverSkills(z.string().min(1).parse(config?.sourcePath));
    case "skill_import":
      return input.resources.importSkills(z.string().min(1).parse(config?.sourcePath),
        z.array(z.string().min(1)).min(1).max(500).parse(config?.directories)).map(r => ({ resourceId: r.resourceId, name: r.name }));
    case "voice_save": {
      if (role() === input.builtinRoleId) throw new AppError(409, "SELF_MODIFICATION_VIA_SETTINGS_ONLY", "主角色语音仅支持热切换开关");
      const body = saveVoiceSchema.parse(config);
      if (!body.serviceId || body.baseUrl) throw new AppError(400, "VOICE_SERVICE_REQUIRED", "请指定已保存的全局语音服务");
      voice().saveVoice(role(), body);
      return voice().getVoice(role());
    }
    case "voice_probe": {
      const { probe } = await voice().probe(role(), { serviceId: resource() }, signal);
      return {
        resourceId, probe, ready: probe.ready, ok: probe.ready,
        ...(!probe.ready && { error: { code: "VOICE_SERVICE_NOT_READY", message: "语音服务可连接，模型尚未就绪" } }),
      };
    }
    case "image_workflows": return imageCatalog(input.imageServices, resource(), config, signal);
    case "image_probe": {
      const { kind } = z.strictObject({ kind: z.enum(workflowKinds).optional() }).parse(config ?? {});
      const result = await required(input.sceneImageSettings, "生图服务").probe(role(), { serviceId: resource(), ...(kind && { kind }) });
      const { reachable, workflowReady } = result.probe;
      const workflowChecks = publicChecks(result.probe.workflowChecks);
      const ok = reachable && workflowReady;
      return {
        elapsedMs: result.elapsedMs, resourceId, roleId, kind: kind ?? "all", reachable, workflowReady, ok,
        probe: { reachable, workflowReady, workflowChecks, cloud: result.probe.cloud,
          missingNodes: publicNames(result.probe.missingNodes), models: publicNames(result.probe.models) },
        ...(!ok && { error: {
          code: reachable ? "IMAGE_WORKFLOW_NOT_READY" : "IMAGE_SERVICE_UNAVAILABLE",
          message: reachable ? "生图服务可连接，请按用途核对工作流绑定、输出和节点" : "生图服务无法连接",
        } }),
      };
    }
  }
}

export const materialReadInput = z.strictObject({
  roleId: z.string(), kind: z.enum(["card", "worldbooks"]), stageId: z.string().optional(),
  bookId: z.string().optional(), entryId: z.string().optional(), offset: z.number().int().nonnegative().default(0),
  expectedRevision: z.number().int().optional(),
});

export function readRoleMaterial(input: AdminToolServices, args: unknown) {
  const query = materialReadInput.parse(args);
  let revision: number;
  let value: unknown;
  if (query.kind === "card") {
    const role = input.roles.getRole(query.roleId);
    revision = role.definitionRevision;
    const card = readStageCardSetFromPayload(role.definition.payload);
    if (!card) throw new AppError(404, "ROLE_STAGE_CARD_REQUIRED", "当前角色没有阶段卡");
    value = query.stageId ? card.stages.find(stage => stage.stageId === query.stageId) :
      { ...card, stages: card.stages.map(({ stageId, order, title }) => ({ stageId, order, title })) };
  } else {
    const current = input.roles.getWorldbookRuntime(query.roleId);
    revision = current.revision;
    const book = current.books.find(item => item.id === query.bookId);
    value = !query.bookId ? current.books.map(({ id, name, enabled }) => ({ id, name, enabled })) :
      query.entryId ? book?.entries.find(item => item.id === query.entryId) :
      book?.entries.map(({ id, title, visibility, enabled }) => ({ id, title, visibility, enabled }));
  }
  if (!value) throw new AppError(404, "MATERIAL_NOT_FOUND", "所选材料已不存在");
  if ((query.offset || query.expectedRevision !== undefined) && query.expectedRevision !== revision)
    throw new AppError(409, "MATERIAL_REVISION_CONFLICT", "分页版本不符，请从第一页重新读取");
  const text = JSON.stringify(value);
  let end = Math.min(text.length, query.offset + 5000);
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  return { revision, content: text.slice(query.offset, end), nextOffset: end < text.length ? end : null };
}

// 文本工具既不回填运行时图片引用，也不接受清空或替换图片的指令。保存时由存储层按原书和条目 ID 保留。
export const textWorldbooks = putWorldbooksSchema.refine(
  ({ books }) => books.every(book => book.entries.every(entry =>
    entry.place?.image === undefined && entry.visuals === undefined)),
  "地点配图与关联图片由桌面维护，请省略 place.image 和 visuals 字段",
);

export function editableWorldbooks({ revision, books }: WorldbookRuntimeSnapshot) {
  return { revision, books: books.map(book => ({ ...book, entries: book.entries.map(({ place, visuals: _visuals, ...entry }) => {
    if (!place) return entry;
    const { image: _image, ...metadata } = place;
    return { ...entry, place: metadata };
  }) })) };
}

export const worldbookPatch = z.strictObject({
  roleId: z.string(), bookId: z.string(), expectedRevision: z.number().int().nonnegative(),
  action: z.enum(["add", "edit", "book"]), entryId: z.string().optional(), changes: z.record(z.string(), z.unknown()),
});
export function patchWorldbook(input: AdminToolServices, raw: unknown) {
  const { roleId, expectedRevision, bookId, action, changes, entryId } = worldbookPatch.parse(raw);
  const { books, revision } = editableWorldbooks(input.roles.getWorldbookRuntime(roleId));
  if (expectedRevision !== revision) throw new AppError(409, "WORLDBOOK_REVISION_CONFLICT", "请读取最新版本再修改");
  const book = books.find(b => b.id === bookId);
  if (!book) throw new AppError(404, "WORLDBOOK_MISSING", "找不到指定书");
  let id = entryId;
  if (action === "book") {
    const fields = z.strictObject({ name: z.string().optional(), enabled: z.boolean().optional() }).parse(changes);
    Object.assign(book, fields);
  } else {
    if ("id" in changes || !Object.keys(changes).length) throw new AppError(400, "WORLDBOOK_PATCH_INVALID", "请保留条目标识");
    if (action === "add") {
      id = randomUUID();
      book.entries.push({ ...changes, id } as typeof book.entries[number]);
    } else {
      const pos = book.entries.findIndex(e => e.id === id);
      if (pos < 0) throw new AppError(404, "WORLDBOOK_ENTRY_MISSING", "找不到指定条目");
      book.entries[pos] = { ...book.entries[pos]!, ...changes };
    }
  }
  const updated = textWorldbooks.parse({ books, expectedRevision });
  input.roles.putWorldbooks(roleId, expectedRevision, updated.books, { preservePlaces: true });
  const saved = editableWorldbooks(input.roles.getWorldbookRuntime(roleId));
  const after = saved.books.find(b => b.id === bookId)!;
  return { revision: saved.revision, bookId, name: after.name, enabled: after.enabled,
    ...(action !== "book" && { entry: after.entries.find(e => e.id === id) }) };
}
