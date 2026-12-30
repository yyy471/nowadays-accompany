import { sharedWith } from "../../domain/experience-visibility.js";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { inspectImage } from "./image-inspect.js";
import { AppError, SceneImageGenerationTimeoutError } from "../../domain/errors.js";
import type { SceneImageConfigSnapshot, SceneImageGeneratorPort, SceneImageLayerMode } from "../../domain/scene-image.js";
import { availableSceneImageLayers } from "../../scene/comfyui-generator.js";
import { sceneReference, readSceneReference } from "../../storage/media/scene-reference.js";
import type { RoleAccess } from "../role/role-access.js";
import type { MediaMaintenance } from "./media-maintenance.js";
import type { RoomImageAnchor, RoomTurn } from "../../domain/room-turn.js";
import type { RoomEnvironmentAnchor } from "../../domain/room-environment-anchor.js";

export const ROOM_SCENE_PROMPT_VERSION = 2;

export function roomScenePrompt(turn: RoomTurn, layer: SceneImageLayerMode, environment: RoomEnvironmentAnchor) {
  const actions = turn.segments.filter(s => s.kind === "narration" && !s.otherSpeaker)
    .map(s => s.text.trim()).filter(Boolean).join(" ").slice(0, 600);
  const own = turn.afterLedger?.positions.find(p => p.name === "role:" + turn.speakerRoleId);
  const visible = [actions, own?.position, own?.action, own?.holding].filter(Boolean).join("，");
  return [
    layer === "background" ? "绘制无人环境。背景层禁止出现人物、人体、倒影或人影，动作仅供理解环境变化。" :
      "绘制当前现场。允许本棒发言人入画，不添加其他人物。",
    "当前地点：" + (environment.location || "未确认，使用中性环境"),
    "当前区域：" + [environment.zoneLabel, environment.subLocation].filter(Boolean).join(" · "),
    "环境类别：" + environment.backgroundCategory,
    "固定建筑与陈设：" + (environment.fixedAppearance || "未指定"),
    "时间：" + (environment.storyTime || "未指定"),
    "光照与环境：" + (environment.lightingAndEnv || "自然中性光"),
    "天气：" + (environment.weather || "未指定"),
    "可见动作：" + (visible || "无"),
  ].join("\n");
}
interface Deps {
  capture(id: string): SceneImageConfigSnapshot | null;
  access: RoleAccess;
  maintenance: MediaMaintenance;
  generator: SceneImageGeneratorPort;
}
export class RoomSceneGenerator {
  constructor(private readonly deps: Deps) { }
  options(turn: RoomTurn, config = turn.speakerRoleId ? this.deps.capture(turn.speakerRoleId) : null) {
    const id = turn.speakerRoleId, outfit = turn.seatSnapshot?.outfitId;
    if (!id || turn.deleted || turn.status !== "completed" || !config?.settings ||
        !sharedWith(turn.witnesses, turn.before?.present ?? turn.witnesses, [id]))
      return { layers: [], reason: "没有可用的生图服务或已完成的角色发言" };
    const reference = !!outfit && this.deps.access.withStore(id, s => !!sceneReference(s, id, outfit));
    const support = availableSceneImageLayers(config.settings, reference, config.service?.referenceLimit);
    const multiple = turn.witnesses.length > 1;
    const layers = support.layers.filter(l => !multiple || l === "background");
    return { layers, reason: multiple ? "当前工作流只接收一张角色参考图，多人画面保留舞台立绘。" : support.unavailable.map(u => u.reason).join("；") };
  }
  automatic(turn: RoomTurn, last: string | undefined, now: Date) {
    const config = turn.speakerRoleId ? this.deps.capture(turn.speakerRoleId) : null;
    if (!config?.settings?.autoGenerateEnabled || !config.service) return;
    const cooldown = (config.settings.autoCooldownMinutes ?? 30) * 60_000;
    if (last && cooldown > 0 && now.getTime() < Date.parse(last) + cooldown) return;
    const layer = this.options(turn, config).layers[0];
    if (layer) return { config, layer };
  }
  /** 每次捕获时，哈希与实际请求共用提示、工作流和参考字节，不将配置或图片写入任务表。 */
  prepare(roomId: string, turn: RoomTurn, layer: SceneImageLayerMode, environment: RoomEnvironmentAnchor,
    config = turn.speakerRoleId ? this.deps.capture(turn.speakerRoleId) : null) {
    const roleId = turn.speakerRoleId;
    if (!roleId || !config?.settings || !this.options(turn, config).layers.includes(layer))
      throw new AppError(409, "ROOM_SCENE_LAYER_UNAVAILABLE", "此房间当前无法生成所选图层");
    const outfitId = turn.seatSnapshot?.outfitId ?? null;
    const references = layer === "full_scene" && outfitId && config.settings.modelType === "img2img" && config.service?.referenceLimit !== 0
      ? this.deps.access.withStore(roleId, s => sceneReference(s, roleId, outfitId) ? [readSceneReference(s, roleId, outfitId)] : []) : [];
    const prompt = roomScenePrompt(turn, layer, environment);
    const inputHash = createHash("sha256").update(JSON.stringify({
      roomId, roleId, witnesses: turn.witnesses, layer, config, prompt, promptVersion: ROOM_SCENE_PROMPT_VERSION,
      anchorHash: environment.anchorHash, sharedBookRevision: environment.sharedBookRevision,
      outfitId, appearance: turn.assetId, references: references.map(r =>
        [r.assetId, r.mediaType, createHash("sha256").update(r.data).digest("hex")]),
    })).digest("hex");
    const anchor: RoomImageAnchor = { roomId, turnId: turn.turnId, revision: turn.revision, layer, inputHash };
    const serviceId = config.settings.serviceId;
    const timeoutMs = config.service?.timeoutMs ?? 180_000;
    const generate = async (signal: AbortSignal) => {
      const release = this.deps.maintenance.claim("image", serviceId, roleId);
      const timeout = AbortSignal.timeout(timeoutMs);
      const generationSignal = AbortSignal.any([signal, timeout]);
      try {
        const generated = await this.deps.generator.generate({ roleId, layerMode: layer, config, references,
          signal: generationSignal, outfit: { outfitId, name: null, description: null }, prompt });
        generationSignal.throwIfAborted();
        if (generated.data.length > 32 * 1024 * 1024)
          throw new AppError(422, "ROOM_IMAGE_SIZE_INVALID", "图片过大");
        const inspected = await inspectImage(generated.data, "room-scene");
        generationSignal.throwIfAborted();
        return { ...generated, mediaType: inspected.mediaType };
      } catch (error) {
        if (timeout.aborted && !signal.aborted) throw new SceneImageGenerationTimeoutError(timeoutMs);
        throw error;
      } finally {
        release();
      }
    };
    return { anchor, generate };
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
