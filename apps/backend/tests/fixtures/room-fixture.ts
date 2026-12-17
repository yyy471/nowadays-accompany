import { createFixtureWithModel } from "./conversation-fixture.js";
import { createLegacyRole } from "./legacy-role-fixture.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import type { ModelPort } from "../../src/domain/model.js";
import type { SceneImageGeneratorPort } from "../../src/domain/scene-image.js";
export function createRoomFixture(model?: ModelPort, withScenes = false, sceneImageGenerator: SceneImageGeneratorPort = new FakeSceneImageGenerator()) {
  const fixture = createFixtureWithModel(model ?? { async *stream(req) {
      yield { type: "text_delta", text: req.system.includes("你是群聊导演") ? "{}" : "听见了。\n我们在这里等下一班车。" };
      yield { type: "completed", stopReason: "stop" };
    } }, { sceneImageGenerator });
  const { app, roleId } = fixture;
  const second = createLegacyRole(app, { displayName: "晓枫", definition: { text: "你是晓枫。" } });
  const binding = app.services.resources.listBindings(roleId)[0]!;
  app.services.resources.replaceBindings(second.roleId, [{ resourceId: binding.resourceId, modelName: "offline-chat", enabled: true, capability: "chat_model" }]);
  app.services.activity.resume(second.roleId);
  if (withScenes) {
    const service = app.services.imageServices.create({ name: "离线房间画面", config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:1", timeoutMs: 240_000 } });
    for (const id of [roleId, second.roleId])
      app.services.sceneImageSettings.save(id, sceneImageSettingsSchema.parse({
        serviceId: service.serviceId, modelType: "text2img", modelPath: "offline.safetensors", autoGenerateEnabled: false,
      }));
  }
  return { ...fixture, secondId: second.roleId };
}
