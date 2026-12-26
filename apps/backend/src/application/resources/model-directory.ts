import type { CredentialResolver } from "./credential-resolver.js";
import { catalogLimits, readModelCatalog } from "./model-binding-resolver.js";
import { modelConfigSchema } from "../../domain/resource.js";
import { isModelProvider } from "../../domain/model-providers.js";
import { createHash } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { identity, matchesModel, modelOption, type DirectoryEdit, type DirectorySnapshot, type ModelChoice,
  type ModelIdentity, type ModelSource, type ModelUse } from "../../domain/model-directory.js";
import type { AppStore, ResourceRecord } from "../../storage/core/app-store.js";
import { ImageServiceStore } from "../../storage/media/image-service-store.js";
import type { StoryLibrary } from "../../storage/story/story-library.js";

type Entry = Pick<ModelChoice, "modelName" | "resourceId" | "endpoint" | "kind" | "referenceLimit" | "origin">;
type Settings = { entries: Entry[]; director: ModelIdentity | null };
type Source = { service: ModelSource; preset: string; resource?: ResourceRecord };
const key = "model-directory-v1";

function fingerprint(protocol: string, address: string) {
  let url = address.trim();
  try { url = new URL(url).href; } catch { /* 离线导入的旧服务保留原始地址区分。 */ }
  return createHash("sha256").update(protocol + "\n" + url.replace(/\/+$/, "")).digest("hex").slice(0, 32);
}

function unavailable() {
  return new AppError(409, "MODEL_CHOICE_UNAVAILABLE", "型号未保存、服务停用或地址已变更。请到设置中确认型号后重新选择。");
}

function modelSource(r: ResourceRecord): Source {
  const protocol = String(r.config.protocol ?? "");
  return { resource: r, service: { resourceId: r.resourceId, name: r.name, enabled: r.enabled, protocol,
    endpoint: fingerprint(protocol, String(r.config.baseUrl ?? "")),
    ...(isModelProvider(r.config.provider) && { provider: r.config.provider }),
    ...(typeof r.config.maxOutputTokens === "number" && { maxOutputTokens: r.config.maxOutputTokens }),
    ...(typeof r.config.contextWindowTokens === "number" && { contextWindowTokens: r.config.contextWindowTokens }),
    uses: ["openai-chat", "openai-responses"].includes(protocol) ? ["text", "image"] : ["text"] },
    preset: String(r.config.modelName ?? "").trim() };
}

function choices({ service, preset }: Source, entries: Entry[]): ModelChoice[] {
  const { uses, ...fields } = service;
  const saved = entries.filter(row => row.resourceId === fields.resourceId &&
    row.endpoint === fields.endpoint && uses.includes(row.kind));
  const models: ModelChoice[] = [];
  if (preset) {
    const selected = saved.find(row => row.kind === uses[0] && row.modelName === preset);
    models.push({ ...fields, kind: uses[0]!, modelName: preset,
      referenceLimit: selected?.referenceLimit ?? 0, origin: selected?.origin === "legacy" ? "legacy" : "default" });
  }
  for (const row of saved) {
    if (row.kind === uses[0] && row.modelName === preset) continue;
    models.push({ ...fields, ...row });
  }
  return models;
}

/** 仅保存显式型号和能力。默认型号实时读取，旧连接的能力不会落到同名的新连接。 */
export class ModelDirectory {
  constructor(private readonly store: AppStore, private readonly credentials?: CredentialResolver) {}

  private read(): Settings {
    const raw = this.store.getMeta(key);
    return raw ? JSON.parse(raw) : { entries: [], director: null };
  }

  private sources() {
    const rows = this.store.listResources("model").map(modelSource);
    for (const r of new ImageServiceStore(this.store.db).list()) {
      rows.push({ service: { resourceId: r.serviceId, name: r.name, enabled: r.enabled,
        endpoint: fingerprint(r.config.protocol, r.config.baseUrl), uses: ["image"], protocol: r.config.protocol },
        preset: r.config.modelName ?? "" });
    }
    return rows;
  }

  /** 首次升级仅收录原已绑定的准确型号。旧定妆和画风授权不扩展到新世界书。 */
  migrate(library: StoryLibrary, roleSettings?: (roleId: string) => { serviceId: string; modelType: string; modelPath: string } | null) {
    if (this.store.getMeta(key) !== null) return;
    const settings = this.read();
    const sources = this.sources();
    const register = (kind: ModelUse, model?: ModelIdentity | null, legacyWorkflow = false) => {
      if (!model) return;
      const found = sources.find(row => row.service.resourceId === model.resourceId && row.service.uses.includes(kind));
      if (!found || model.endpoint && model.endpoint !== found.service.endpoint ||
          settings.entries.some(row => row.kind === kind && matchesModel(row, model))) return;
      settings.entries.push({ ...identity(model), endpoint: found.service.endpoint, kind, origin: "legacy",
        referenceLimit: legacyWorkflow ? 1 : kind === "image" && /^gpt-image-/i.test(model.modelName) ? 2 : 0 });
    };
    for (const options of library.existingBindings()) {
      register("text", options.writer);
      register("text", options.director);
      register("text", options.visualDirector);
      register("image", options.painter);
    }
    if (roleSettings) {
      for (const { service } of sources) {
        if (service.protocol !== "comfyui") continue;
        for (const roleId of this.store.listRoleIdsByMediaService("image", service.resourceId)) {
          try {
            const bound = roleSettings(roleId);
            if (bound?.serviceId === service.resourceId && bound.modelType === "img2img") {
              register("image", { resourceId: bound.serviceId, modelName: bound.modelPath }, true);
            }
          } catch { /* 损坏的角色保持停用，不推定图片权限。 */ }
        }
      }
    }
    this.store.setMeta(key, JSON.stringify(settings));
  }

  list(includeLimits = true): DirectorySnapshot {
    const { entries, director } = this.read();
    const sources = this.sources();
    const models = sources.flatMap(source => {
      const rows = choices(source, entries);
      if (!includeLimits || !source.resource || !source.service.enabled || !rows.some(row => row.kind === "text")) return rows;
      const parsed = modelConfigSchema.safeParse(source.resource.config);
      if (!parsed.success) return rows;
      const state = this.credentials?.inspect(source.resource.resourceId, parsed.data.credentialRef);
      const catalog = readModelCatalog(this.store, parsed.data, state);
      if (!catalog) return rows;
      return rows.map(row => {
        if (row.kind !== "text") return row;
        const { declaredLevels, maxOutputTokens, contextWindowTokens } = catalogLimits(parsed.data, catalog, row.modelName);
        return { ...row, ...(declaredLevels && { declaredLevels }), ...(maxOutputTokens && { maxOutputTokens }),
          ...(contextWindowTokens && { contextWindowTokens }) };
      });
    });
    return { services: sources.map(row => row.service), models, director };
  }

  /** 复用服务清单已有的连接快照。只附加可用文字型号，不发起探测或读取生图服务。 */
  withTextModels<T extends ResourceRecord>(items: T[]) {
    if (!items.some(item => item.kind === "model" && item.enabled)) return items;
    const { entries } = this.read();
    return items.map(item => {
      if (item.kind !== "model" || !item.enabled) return item;
      const textModels = choices(modelSource(item), entries).filter(m => m.kind === "text").map(m => m.modelName);
      return { ...item, textModels };
    });
  }

  update(input: DirectoryEdit): DirectorySnapshot {
    const settings = this.read();
    const { services, models } = this.list();
    if (input.action === "director") {
      if (input.model && !modelOption(models, "text", input.model)) throw unavailable();
      settings.director = input.model && identity(input.model);
    } else {
      const { model, kind } = input;
      const service = services.find(s => s.resourceId === model.resourceId && s.endpoint === model.endpoint && s.uses.includes(kind));
      if (!service) throw unavailable();
      const row = models.find(m => m.kind === kind && matchesModel(m, model));
      settings.entries = settings.entries.filter(m => m.kind !== kind || !matchesModel(m, model));
      if (input.action === "save") {
        if (!service.enabled || kind === "text" && input.referenceLimit > 0) throw unavailable();
        settings.entries.push({ ...model, kind, referenceLimit: input.referenceLimit, origin: "custom" });
      } else {
        if (!row || row.origin === "default") throw unavailable();
        if (kind === "text" && matchesModel(model, settings.director)) settings.director = null;
      }
    }
    this.store.setMeta(key, JSON.stringify(settings));
    return this.list();
  }

  sameEndpoint(service: ModelSource, address: string) {
    return service.endpoint === fingerprint(service.protocol, address);
  }

  local(resourceId: string) {
    const source = this.store.listResources("model").find(r => r.resourceId === resourceId) ??
      new ImageServiceStore(this.store.db).find(resourceId);
    return localEndpoint(String(source?.config.baseUrl ?? ""));
  }

  director(selection?: ModelIdentity) {
    const { models, director } = this.list(false);
    return modelOption(models, "text", selection ?? director);
  }

  require(kind: ModelUse, selection: ModelIdentity) {
    const model = modelOption(this.list(false).models, kind, selection);
    if (!model) throw unavailable();
    return model;
  }
}

/** 只认主机回环地址。局域网、私有域名和远程 ComfyUI 均需云端授权。 */
export function localEndpoint(address: string) {
  try {
    const host = new URL(address).hostname;
    return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch { return false; }
}
