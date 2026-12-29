import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConversationToolContext } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import type { MessageAttachmentService } from "../conversation/message-attachment-service.js";
import type { AppearanceService } from "../media/appearance-service.js";
import type { GlobalVoiceService } from "../media/global-voice-service.js";
import type { ImageServiceService } from "../media/image-service.js";
import type { SceneImageService } from "../media/scene-image-service.js";
import type { SceneImageSettingsService } from "../media/scene-image-settings.js";
import type { SceneVisualLibrary } from "../media/scene-visuals.js";
import type { VoiceService } from "../media/voice-service.js";
import { needsCredentialEntry } from "./admin-credentials.js";
import { approval, delegatedTool } from "./admin-delegation.js";
import type { RoleService } from "./role-service.js";

export interface MediaDeps {
  visuals: Pick<SceneVisualLibrary, "referencePolicy">;
  roles: Pick<RoleService, "getRole" | "getWorldbookRuntime">;
  appearance: Pick<AppearanceService, "list">;
  voice: Pick<VoiceService, "getVoice" | "listReferences" | "preview">;
  voiceServices: Pick<GlobalVoiceService, "findRecord">;
  sceneImageSettings: Pick<SceneImageSettingsService, "get" | "listReferences" | "preview" | "previewState">;
  imageServices: Pick<ImageServiceService, "findRecord">;
  sceneImages: Pick<SceneImageService, "getTask">;
  attachments: Pick<MessageAttachmentService, "stageDeliveryGroup">;
}

const id = z.string().trim().min(1).max(128);
const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("catalog"), roleId: id, limit: z.int().min(1).max(10).default(5),
    offset: z.int().min(0).max(1_000_000_000).default(0) }),
  z.strictObject({ action: z.literal("scene_task"), roleId: id, taskId: id, windowId: id.optional() }),
  z.strictObject({ action: z.literal("voice_preview"), roleId: id, text: z.string().trim().min(1).max(1000) }),
  z.strictObject({ action: z.literal("image_preview"), roleId: id, prompt: z.string().trim().min(1).max(2000),
    layer: z.enum(["full_scene", "background"]).default("full_scene"), outfitId: id.optional() }),
]);
const reference = z.object({ outfitId: id, assetId: id });

function label(value: string) {
  if (/[\\/]/.test(value) || needsCredentialEntry("app_settings", value)) return "已隐藏";
  return value.replace(/\s+/gu, " ").slice(0, 100);
}

function refs(deps: MediaDeps, roleId: string) {
  return new Map(deps.sceneImageSettings.listReferences(roleId).items.map(item => {
    const row = reference.parse(item);
    return [row.outfitId, row.assetId];
  }));
}

function check(ctx: ConversationToolContext) {
  ctx.signal.throwIfAborted();
  ctx.checkDispatch?.();
}

/** 媒体只暂存到确认轮的原窗口，工具回执不带二进制、工作流、参考素材或实际路径。 */
async function stage(deps: MediaDeps, ctx: ConversationToolContext, roleId: string, fileName: string, data: Buffer) {
  check(ctx);
  const [saved] = await deps.attachments.stageDeliveryGroup(ctx, [{ fileName, data }]);
  if (!saved) throw new AppError(409, "MEDIA_ATTACHMENT_NOT_STAGED", "已生成，但未能暂存附件，请勿重复试用。");
  const { attachmentId, byteSize, mediaType } = saved.attachment;
  return { roleId, staged: true, attachmentId, fileName: saved.attachment.fileName, byteSize, mediaType };
}

export function createMediaTool(deps: MediaDeps) {
  return delegatedTool({
    name: "app_media", schema,
    description: "按角色查看服饰和语音参考目录、查询过场图任务，或申请用已保存的服务试听短句、试画提示词。试用可能外发并计费，需用户确认，结果暂存为确认轮回复附件。背景试画不指定服饰。",
    confirm: ["voice_preview", "image_preview"], delivers: ["voice_preview", "image_preview"],
    prepare(args) {
      const { roleId } = args;
      const role = deps.roles.getRole(roleId);
      if (args.action === "catalog") {
        const { offset, limit } = args;
        const outfits = deps.appearance.list(roleId).items;
        const voices = deps.voice.listReferences(roleId).items;
        const images = refs(deps, roleId);
        return {
          roleId, outfitCount: outfits.length, voiceCount: voices.length,
          outfits: outfits.slice(offset, offset + limit).map(({ outfitId, name, home, sprites }) => ({
            outfitId, name: label(name), homeAssetId: home?.assetId ?? null, spriteCount: sprites.length,
            referenceAssetId: images.get(outfitId) ?? null,
          })),
          voices: voices.slice(offset, offset + limit).map(({ assetId, fileName, mediaType, inUse }) =>
            ({ assetId, fileName: label(fileName), mediaType, inUse })),
          nextOffset: Math.max(outfits.length, voices.length) > offset + limit ? offset + limit : null,
        };
      }
      if (args.action === "scene_task") {
        const windowId = args.windowId ?? role.defaultWindowId;
        const { taskId, messageId, status, trigger, layerMode, attempt, errorCode, createdAt, updatedAt, result } =
          deps.sceneImages.getTask(roleId, windowId, args.taskId);
        return { roleId, windowId, taskId, messageId, status, trigger, layerMode, attempt, createdAt, updatedAt,
          errorCode: errorCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode) ? errorCode : null,
          result: result && { assetId: result.assetId, width: result.width, height: result.height, byteSize: result.byteSize } };
      }
      const content = args.action === "voice_preview" ? args.text : args.prompt;
      if (needsCredentialEntry("app_settings", content)) {
        throw new AppError(400, "MEDIA_PREVIEW_PRIVATE", "请移除试用内容中的凭据后再申请。");
      }
      const target = `${JSON.stringify(label(role.displayName))}〔${label(roleId)}〕`;
      const quoted = JSON.stringify(content).replace(/[\u2028\u2029]/gu, " ");
      if (args.action === "voice_preview") {
        const { voice } = deps.voice.getVoice(roleId);
        const service = voice?.serviceId && deps.voiceServices.findRecord(voice.serviceId);
        if (!voice || !service || !service.enabled) {
          throw new AppError(409, "VOICE_SERVICE_REQUIRED", "请在角色配置 → 模型 → 语音中选择已启用的服务。");
        }
        if (voice.voiceSource.kind === "reference" && !voice.reference) {
          throw new AppError(409, "VOICE_REFERENCE_REQUIRED", "请先在角色语音配置中选择参考音频。");
        }
        const source = voice.voiceSource.kind === "preset" ? "预置音色"
          : service.config.protocol === "indextts" ? "已保存的参考音频位置" : "已保存的参考音频与关联文本";
        return approval(`为${target}试听，将 ${quoted} 和${source}交给语音服务 ${JSON.stringify(label(service.name))}，可能外发并计费，结果附在本对话。`,
          { args, voice, service }, async current => {
            check(current);
            const audio = await deps.voice.preview(roleId, { text: args.text }, current.signal);
            return stage(deps, current, roleId, "试听.wav", audio.data);
          });
      }
      const { settings } = deps.sceneImageSettings.get(roleId);
      const service = settings && deps.imageServices.findRecord(settings.serviceId);
      if (!settings || !service?.enabled) {
        throw new AppError(409, "IMAGE_SERVICE_REQUIRED", "请在角色配置 → 模型 → 生图中选择已启用的服务。");
      }
      if (args.layer === "background" && args.outfitId) {
        throw new AppError(400, "IMAGE_BACKGROUND_OUTFIT", "背景试画不能指定服饰。");
      }
      const outfit = args.outfitId && deps.appearance.list(roleId).items.find(item => item.outfitId === args.outfitId);
      if (args.outfitId && !outfit) throw new AppError(404, "OUTFIT_NOT_FOUND", "服饰已不存在，请重新查阅目录。");
      const policy = deps.visuals.referencePolicy(settings, service);
      const assetId = outfit && settings.modelType === "img2img" && policy.limit > 0 ? refs(deps, roleId).get(outfit.outfitId) : null;
      if (outfit && !assetId && (settings.modelType === "img2img" || !settings.outfitPrompts[outfit.outfitId]?.trim()))
        throw new AppError(409, "IMAGE_OUTFIT_UNAVAILABLE", "所选服饰缺少可用的提示词或参考图。");
      const layer = args.layer === "background" ? "背景" : "人物与背景";
      const clothing = outfit ? `，使用服饰 ${JSON.stringify(label(outfit.name))} 的${assetId ? "参考图" : "提示词"}` : "";
      const includeBook = !assetId && policy.worldbook && (service.config.protocol === "openai-images" || args.layer === "full_scene");
      const reference = includeBook ? `及最多 ${policy.limit} 张匹配的已授权世界书参考图` : "";
      // 绑定既有服务、工作流与参考版本，确认时重新比对。选择世界书图片仍由原生成器按本机/云端授权判断。
      const worldbookRevision = includeBook ? deps.roles.getWorldbookRuntime(roleId).revision : null;
      return approval(`为${target}试画${layer}${clothing}，将 ${quoted}、角色绘影设置${reference}交给生图服务 ${JSON.stringify(label(service.name))}，可能外发并计费，结果附在本对话。`,
        { args, settings, service, assetId, policy, worldbookRevision }, async current => {
          check(current);
          const previewId = randomUUID();
          const cancel = () => deps.sceneImageSettings.previewState(roleId, previewId, true);
          current.signal.addEventListener("abort", cancel, { once: true });
          try {
            const image = await deps.sceneImageSettings.preview(roleId,
              { previewId, prompt: args.prompt, layer: args.layer, outfitId: args.outfitId });
            const ext = image.mediaType === "image/jpeg" ? "jpg" : image.mediaType === "image/webp" ? "webp" : "png";
            return await stage(deps, current, roleId, "试画." + ext, Buffer.from(image.dataBase64, "base64"));
          } finally {
            current.signal.removeEventListener("abort", cancel);
          }
        });
    },
  });
}
