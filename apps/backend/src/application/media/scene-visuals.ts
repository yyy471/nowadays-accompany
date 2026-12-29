import type { ImageServiceRecord } from "../../domain/image-service.js";
import { modelOption } from "../../domain/model-directory.js";
import type { SceneImageSettingsRecord } from "../../domain/scene-image-settings.js";
import { chooseVisuals, referenceInstructions, type VisualCandidate } from "../../domain/visual-library.js";
import { matchWorldbooks } from "../../domain/worldbook.js";
import { readWorldbookImage, readWorldbookRuntime } from "../../storage/role/worldbook-store.js";
import { localEndpoint, type ModelDirectory } from "../resources/model-directory.js";
import type { RoleAccess } from "../role/role-access.js";
import type { SceneVisuals } from "../../scene/comfyui-generator.js";

type Image = { media: string; data: Buffer };

/** 只处理本角色已知、可在现场使用并在当前画面中出现的对象。不会推进会话的激活计数。 */
export class SceneVisualLibrary implements SceneVisuals {
  constructor(private readonly directory: ModelDirectory, private readonly roles: Pick<RoleAccess, "withStore">) {}

  capacity(settings: SceneImageSettingsRecord, service: ImageServiceRecord) {
    return this.referencePolicy(settings, service).limit;
  }

  /** 预览与实际出图共用型号、来源、端点与数量判定。旧版服饰映射不授权使用世界书。 */
  referencePolicy(settings: SceneImageSettingsRecord, service: ImageServiceRecord) {
    const { services, models } = this.directory.list();
    const source = services.find(s => s.resourceId === service.serviceId && s.enabled);
    if (!source || service.config.protocol !== source.protocol || settings.serviceId !== service.serviceId ||
        !this.directory.sameEndpoint(source, service.config.baseUrl)) return { limit: 0, worldbook: false };
    const choice = modelOption(models, "image", { resourceId: service.serviceId, modelName: settings.modelPath });
    const maximum = choice?.referenceLimit ?? 0;
    // 旧版明确绑定了 LoadImage 的服饰工作流仍可运行。现有本地映射至多一张。
    const limit = service.config.protocol === "openai-images" ? maximum
      : settings.modelType === "img2img" ? Math.min(maximum, 1) : 0;
    return { limit, worldbook: limit > 0 && choice?.origin !== "legacy" };
  }

  select({ settings, service }: Parameters<SceneVisuals["select"]>[0], context: Parameters<SceneVisuals["select"]>[1]) {
    const { text, people, background, limit } = context;
    if (!limit) return { references: [], guidance: "" };
    return this.roles.withStore(settings.roleId, storage => {
      const choice = modelOption(this.directory.list().models, "image", {
        resourceId: service.serviceId, modelName: settings.modelPath,
      });
      if (!choice?.referenceLimit || choice.origin === "legacy") return { references: [], guidance: "" };
      const db = storage.business.db;
      const snapshot = readWorldbookRuntime(db, settings.roleId);
      const sources = [text, ...people ?? []].map(value => ({ text: value }));
      const matches = matchWorldbooks(snapshot, sources).filter(entry => !entry.parentKey);
      const allowed = new Set(matches.map(entry => JSON.stringify([entry.bookId, entry.entryId])));
      const candidates: VisualCandidate<Image>[] = [];
      for (const book of snapshot.books) {
        for (const entry of book.entries) {
          const objectId = JSON.stringify([book.id, entry.id]);
          if (!entry.visuals?.length || !allowed.has(objectId)) continue;
          const aliases = [...entry.keywords, ...entry.place?.aliases ?? []];
          for (const info of entry.visuals) {
            candidates.push({ objectId, subject: entry.title, aliases, info, load() {
              const image = readWorldbookImage(db, settings.roleId, info.image.imageId);
              return image && { media: image.mediaType, data: Buffer.from(image.data, "base64") };
            } });
          }
        }
      }
      const selected = chooseVisuals(candidates, { text, limit, background, local: localEndpoint(service.config.baseUrl),
        ...(people && { people: candidates.filter(c => people.some(name => c.subject === name || c.aliases?.includes(name))).map(c => c.subject) }) });
      return { references: selected.map(row => row.image), guidance: referenceInstructions(selected) };
    });
  }
}
