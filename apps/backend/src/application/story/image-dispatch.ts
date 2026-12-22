import { AppError } from "../../domain/errors.js";
import { sceneImageSettingsSchema } from "../../domain/scene-image-settings.js";
import { generateCloudImage } from "../../model/cloud-media.js";
import type { OutboundNetwork } from "../../model/outbound-network.js";
import { ComfyUiImageGenerator } from "../../scene/comfyui-generator.js";
import type { ImageServiceService } from "../media/image-service.js";
import type { MediaMaintenance } from "../media/media-maintenance.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import type { ModelBindingResolver } from "../resources/model-binding-resolver.js";
import type { ModelDirectory } from "../resources/model-directory.js";
import type { StoryImageGenerator } from "./painter.js";

/** 复用全局服务连接，无需读取任何陪伴角色配置。故事的内置本地模板没有图片输入。 */
export function storyImageGenerator(directory: ModelDirectory, services: ImageServiceService, maintenance: MediaMaintenance,
  bindings: ModelBindingResolver, credentials: CredentialResolver, outbound: OutboundNetwork): StoryImageGenerator {
  const local = new ComfyUiImageGenerator(outbound);
  return async task => {
    const model = directory.require("image", task.model);
    const { resourceId, modelName, protocol } = model;
    if (task.references.length > (protocol === "comfyui" ? 0 : model.referenceLimit)) {
      throw new AppError(409, "STORY_REFERENCE_LIMIT", "参考图设置已变化，请重新绘影。");
    }
    const dedicated = protocol === "openai-images" || protocol === "comfyui";
    const release = dedicated ? maintenance.claim("image", resourceId, "story") : undefined;
    try {
      let baseUrl: string;
      let token: string | undefined;
      let signal = task.signal;
      if (dedicated) {
        const connection = services.resolveConnection(resourceId);
        const { config } = connection.record;
        if (protocol === "comfyui") {
          const settings = sceneImageSettingsSchema.parse({ serviceId: resourceId, modelType: "text2img", modelPath: modelName,
            width: task.width, height: task.height });
          const result = await local.generate({ settings: { ...settings, roleId: "story", updatedAt: connection.record.updatedAt },
            service: connection.record, token: connection.token }, task.prompt, signal);
          return { media: result.mediaType, data: result.data };
        }
        baseUrl = config.baseUrl;
        token = connection.token;
        if (config.timeoutMs) signal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
      } else {
        const { config } = bindings.resolveDirector(resourceId, modelName);
        baseUrl = config.baseUrl;
        token = credentials.boundValue(resourceId, config);
      }
      const image = await generateCloudImage(baseUrl, token, {
        model: modelName, prompt: task.prompt, width: task.width, height: task.height, references: task.references,
        ...(/^gpt-image-/i.test(modelName) ? { quality: task.quality } : {}),
        onUsage: ({ inputTokens, outputTokens, imageTokens }) => {
          // 兼容站或未识别定价的型号只计用量。
          const official = new URL(baseUrl).hostname === "api.openai.com" && /^gpt-image-2\.6-(flare|sunburst)$/.test(modelName);
          const estimate = official && imageTokens !== null ?
            ((inputTokens - imageTokens) * 5 + imageTokens * 8 + outputTokens * 30) / 1_000_000 : undefined;
          task.usage(inputTokens, outputTokens, estimate);
        },
      }, signal, outbound);
      return { media: image.mediaType, data: image.data };
    } finally {
      release?.();
    }
  };
}
