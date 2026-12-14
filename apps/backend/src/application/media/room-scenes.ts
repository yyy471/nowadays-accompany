import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { inspectImage } from "./image-inspect.js";
import { AppError, SceneImageGenerationTimeoutError } from "../../domain/errors.js";
import type { SceneImageConfigSnapshot, SceneImageGeneratorPort, SceneImageLayerMode } from "../../domain/scene-image.js";
import { availableSceneImageLayers } from "../../scene/comfyui-generator.js";
import { sceneReference, readSceneReference } from "../../storage/media/scene-reference.js";
import type { RoleAccess } from "../role/role-access.js";
import type { MediaMaintenance } from "./media-maintenance.js";
import type { RoomTurn } from "../conversation/room-turn.js";
interface Deps {
  capture(id: string): SceneImageConfigSnapshot | null;
  access: RoleAccess;
  maintenance: MediaMaintenance;
  generator: SceneImageGeneratorPort;
}
export class RoomSceneGenerator {
  constructor(private readonly deps: Deps) { }
  options(turn: RoomTurn) {
    const id = turn.speakerRoleId, outfit = turn.seatSnapshot?.outfitId;
    const config = id ? this.deps.capture(id) : null;
    if (!id || turn.deleted || turn.status !== "completed" || !config?.settings)
      return { layers: [], reason: "没有可用的生图服务或已完成的角色发言" };
    const reference = !!outfit && this.deps.access.withStore(id, s => !!sceneReference(s, id, outfit));
    const support = availableSceneImageLayers(config.settings, reference);
    const multiple = turn.witnesses.length > 1;
    const layers = support.layers.filter(l => !multiple || l === "background");
    return { layers, reason: multiple ? "当前工作流只接收一张角色参考图，多人画面保留舞台立绘。" : support.unavailable.map(u => u.reason).join("；") };
  }
  async generate(turn: RoomTurn, layer: SceneImageLayerMode, signal: AbortSignal) {
    const roleId = turn.speakerRoleId, config = roleId ? this.deps.capture(roleId) : null;
    if (!roleId || !config?.settings || !this.options(turn).layers.some(v => v === layer))
      throw new AppError(409, "ROOM_SCENE_LAYER_UNAVAILABLE", "此房间当前无法生成所选图层");
    const release = this.deps.maintenance.claim("image", config.settings.serviceId, roleId);
    const timeoutMs = config.service?.timeoutMs ?? 180_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const generationSignal = AbortSignal.any([signal, timeout]);
    try {
      const outfitId = turn.seatSnapshot?.outfitId ?? null;
      const references = layer === "full_scene" && outfitId && config.settings.modelType === "img2img"
        ? this.deps.access.withStore(roleId, s => [readSceneReference(s, roleId, outfitId)]) : [];
      const generated = await this.deps.generator.generate({ roleId, layerMode: layer, config, references, signal: generationSignal,
        outfit: { outfitId, name: null, description: null }, prompt: (layer === "background" ? "绘制无人环境：" : "绘制当前现场：") + turn.content });
      generationSignal.throwIfAborted();
      if (generated.data.length > 32 * 1024 * 1024)
        throw new AppError(422, 'ROOM_IMAGE_SIZE_INVALID', '图片过大');
      const inspected = await inspectImage(generated.data, 'room-scene');
      return { ...generated, mediaType: inspected.mediaType };
    }
    catch (error) {
      if (timeout.aborted && !signal.aborted) throw new SceneImageGenerationTimeoutError(timeoutMs);
      throw error;
    } finally {
      release();
    }
  }
}
export function storeRoomScene(db: Database.Database, turn: RoomTurn, layer: SceneImageLayerMode, data: Buffer, mediaType: string) {
  if (!data.length || data.length > 32 * 1024 * 1024)
    throw new AppError(422, "ROOM_IMAGE_SIZE_INVALID", "过场图大小无效");
  const assetId = randomUUID();
  db.prepare("INSERT INTO room_scene_images(assetId,turnId,revision,layer,data,mediaType) VALUES(?,?,?,?,?,?)")
    .run(assetId, turn.turnId, turn.revision, layer, data, mediaType);
  return { assetId, layer };
}
