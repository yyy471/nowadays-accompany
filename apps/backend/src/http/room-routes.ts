import { z } from "zod";
import { AppError } from "../domain/errors.js";
import { STAGE_EVIDENCE_POLICIES } from "../domain/stage-evidence-scope.js";
import { roomWorldbookRefSchema } from "../domain/room-worldbook.js";
import type { ApiServices } from "./api-services.js";
import type { Router } from "./router.js";
import { parseBody } from "./validation.js";
import { readJsonBody } from "./body.js";
import { startSse } from "./sse.js";
import { abortSignalFor } from "./request-signal.js";
import { roomHistorySearchSchema } from "../domain/history-search.js";
import { prepareRoomAvatar } from "../application/media/room-avatar.js";
import { requireSpeechText } from "../application/media/voice-service.js";
const id = z.string().min(1).max(160);
const roomName = z.string().trim().min(1).max(100);
const roomAvatar = z.string().min(1).max(900_000);
const channel = z.enum(["scene", "phone"]).optional();
const members = z.array(id).min(1).max(32);
const director = z.object({ resourceId: id, modelName: id.trim().min(1) });
const stageEvidencePolicy = z.enum(STAGE_EVIDENCE_POLICIES);
const key = z.object({ idempotencyKey: id });
export function registerRoomRoutes(router: Router, { rooms, voice }: Pick<ApiServices, "rooms" | "voice">) {
  const path = "/v1/rooms/:roomId";
  router.add("GET", "/v1/rooms", () => ({ status: 200, body: { items: rooms.summaries() } }));
  router.add("POST", "/v1/rooms/worldbooks", async ({ request }) => {
    const { roleIds } = parseBody(z.object({ roleIds: members }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.worldbooks(roleIds) };
  });
  router.add("POST", "/v1/rooms", async ({ request }) => {
    const body = parseBody(z.object({ name: roomName, roleIds: members, channel, dialogueMode: z.enum(["chat","story"]).optional(), avatar: roomAvatar.optional(),
      premise: z.string().trim().max(2000).optional(), sharedWorldbook: roomWorldbookRefSchema.nullable().optional(),
      directorModelBinding: director.optional(), stageEvidencePolicy: stageEvidencePolicy.optional() }), await readJsonBody(request));
    const avatar = body.avatar ? await prepareRoomAvatar(body.avatar) : undefined;
    return { status: 201, body: rooms.create(body.name, body.roleIds, body.directorModelBinding ?? null, body.stageEvidencePolicy,
      { channel: body.channel, dialogueMode: body.dialogueMode, premise: body.premise, sharedWorldbook: body.sharedWorldbook, avatar }) };
  });
  router.add("PUT", path + "/worldbook", async ({ params, request }) => {
    const body = parseBody(z.object({ sharedWorldbook: roomWorldbookRefSchema.nullable(),
      expectedVersion: z.number().int().nonnegative().safe() }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.setWorldbook(params.roomId!, body.sharedWorldbook, body.expectedVersion) };
  });
  router.add("GET", path + "/stage-evidence", ({ params }) => ({ status: 200, body: rooms.stageSettings(params.roomId!) }));
  router.add("PUT", path + "/stage-evidence", async ({ params, request }) => {
    const body = parseBody(z.object({ stageEvidencePolicy, expectedRevision: z.number().int().positive().safe() }).strict(),
      await readJsonBody(request));
    return { status: 200, body: rooms.setStagePolicy(params.roomId!, body.stageEvidencePolicy, body.expectedRevision) };
  });
  router.add("GET", path, ({ params }) => ({ status: 200, body: rooms.view(params.roomId!) }));
  router.add("POST", path + "/retry", ({ params }) => ({ status: 200, body: rooms.retry(params.roomId!) }));
  router.add("GET", path + "/avatar/:avatarId", ({ params }) => ({
    status: 200, contentType: "image/webp", body: rooms.avatar(params.roomId!, params.avatarId!),
  }));
  router.add("PUT", path + "/avatar", async ({ params, request }) => {
    const body = parseBody(z.object({ avatar: roomAvatar.nullable(), metadataRevision: z.number().int().nonnegative().safe() })
      .strict(), await readJsonBody(request));
    const avatar = body.avatar === null ? null : await prepareRoomAvatar(body.avatar);
    return { status: 200, body: rooms.setAvatar(params.roomId!, avatar, body.metadataRevision) };
  });
  router.add("POST", path + "/rename", async ({ params, request }) => {
    const { name } = parseBody(z.object({ name: roomName }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.rename(params.roomId!, name) };
  });
  router.add("POST", path + "/director", async ({ params, request }) => {
    const body = parseBody(z.object({ directorModelBinding: director.nullable(), metadataRevision: z.number().int().nonnegative().safe() }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.setDirector(params.roomId!, body.directorModelBinding, body.metadataRevision) };
  });
  router.add("POST", path + "/history/search", async ({ params, request }) => {
    const input = parseBody(roomHistorySearchSchema, await readJsonBody(request));
    return { status: 200, body: rooms.history(params.roomId!, input.before, input.limit, input) };
  });
  router.add("GET", path + "/history", ({ params, url }) => {
    const { before, limit } = parseBody(z.object({
      before: z.coerce.number().int().positive().safe(), limit: z.coerce.number().int().positive().max(80).optional(),
    }), Object.fromEntries(url.searchParams));
    return { status: 200, body: rooms.history(params.roomId!, before, limit) };
  });
  router.add("GET", path + "/events", ({ params, response }) => {
    const roomId = params.roomId!;
    const initial = rooms.view(roomId);
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const sse = startSse(response);
    let version = initial.version;
    let mediaVersion = initial.mediaVersion;
    const send = () => sse.snapshot(() => {
      const { event, data } = rooms.streamUpdate(roomId, version, mediaVersion);
      if ("version" in data) version = data.version;
      if ("mediaVersion" in data) mediaVersion = data.mediaVersion;
      return `id: ${version}/${data.metadataRevision}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    });
    sse.disposeWith(rooms.subscribe(roomId, send));
    sse.write(`id: ${version}/${initial.metadataRevision}\nevent: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
    return undefined;
  });
  router.add("POST", path + "/messages", async ({ params, request }) => {
    const body = parseBody(z.object({ submissionId: id, text: z.string().trim().min(1).max(32000), channel,
      expectedAudienceEpoch: z.number().int().nonnegative().safe().optional(), expectedAudienceKey: id.optional(),
      zoneId: id.optional() }), await readJsonBody(request));
    return { status: 200, body: rooms.submit(params.roomId!, body.submissionId, body.text, body.channel, body) };
  });
  router.add("POST", path + "/nominate", async ({ params, request }) => {
    const b = parseBody(key.extend({ roleId: id, basedOnTurnId: id.nullable(), basedOnRevision: z.number().int().positive().nullable(), channel }), await readJsonBody(request));
    return { status: 200, body: rooms.nominate(params.roomId!, b.idempotencyKey, b.roleId, b.basedOnTurnId, b.basedOnRevision, b.channel) };
  });
  router.add("POST", path + "/presented", async ({ params, request }) => {
    const turn = z.object({ turnId: id, revision: z.number().int().positive() });
    const b = parseBody(z.union([
      turn.extend({ clientId: id, throughOrdinal: z.number().int().nonnegative().safe(), finalSegmentId: id.optional(),
        expectedVersion: z.number().int().nonnegative().safe() }).strict(),
      turn.extend({ segmentId: id }).strict(),
    ]), await readJsonBody(request));
    if ("throughOrdinal" in b) return { status: 200, body: rooms.progress(params.roomId!, b.clientId, {
      turnId: b.turnId, revision: b.revision, throughOrdinal: b.throughOrdinal,
      ...(b.finalSegmentId && { finalSegmentId: b.finalSegmentId }),
    }, b.expectedVersion) };
    return { status: 200, body: rooms.presented(params.roomId!, b.turnId, b.revision, b.segmentId) };
  });
  router.add("POST", path + "/end", async ({ params, request }) => {
    // 旧请求只有幂等键。携带发言标识时必须同时提交版本，不允许降级为无条件封存。
    const b = parseBody(z.union([
      key.extend({ turnId: id, revision: z.number().int().positive() }).strict(),
      key.strict(),
    ]), await readJsonBody(request));
    return { status: 200, body: rooms.end(params.roomId!, b.idempotencyKey, "turnId" in b ? b : undefined) };
  });
  router.add("POST", path + "/continue", async ({ params, request }) => {
    const b = parseBody(key.extend({ channel }), await readJsonBody(request));
    return { status: 200, body: rooms.resume(params.roomId!, b.idempotencyKey, b.channel) };
  });
  for (const op of ["retract", "regenerate"] as const)
    router.add("POST", path + "/" + op, async ({ params, request }) => {
      const b = parseBody(key.extend({ turnId: id, revision: z.number().int().positive() }), await readJsonBody(request));
      return { status: 200, body: rooms.revise(params.roomId!, b.idempotencyKey, b.turnId, b.revision, op) };
    });
  router.add("POST", path + "/move", async ({ params, request }) => {
    const body = parseBody(key.extend({
      expectedVersion: z.number().int().nonnegative().safe(), members: z.array(id).min(1).max(33),
      destination: z.union([z.object({ zoneId: id }).strict(), z.object({ name: z.string().trim().min(1).max(80) }).strict()]),
      links: z.array(z.object({ from: id, to: id, perception: z.enum(["audible", "visible", "both"]) }).strict()).max(64).optional(),
    }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.move(params.roomId!, body.idempotencyKey, body.expectedVersion,
      { members: body.members, destination: body.destination, ...(body.links && { links: body.links }) }) };
  });
  router.add("POST", path + "/public-position", async ({ params, request }) => {
    const field = (max: number) => z.string().trim().refine(text => Array.from(text).length <= max &&
      !/[\p{Cc}\[\]{}<>]/u.test(text)).default("");
    const b = parseBody(key.extend({ roleId: id, expectedVersion: z.int().nonnegative(),
      publicRole: field(48), publicInterest: field(36), visibleStyle: field(36) }).strict(), await readJsonBody(request));
    return { status: 200, body: rooms.setPublicPosition(params.roomId!, b.idempotencyKey, b.roleId, b.expectedVersion, b) };
  });
  router.add("POST", path + "/presence", async ({ params, request }) => {
    const b = parseBody(key.extend({ roleId: id, present: z.boolean(), channel }), await readJsonBody(request));
    return { status: 200, body: rooms.presence(params.roomId!, b.idempotencyKey, b.roleId, b.present, b.channel) };
  });
  router.add("POST", path + "/input-state", async ({ params, request }) => {
    const b = parseBody(z.object({ clientId: id, active: z.boolean() }), await readJsonBody(request));
    rooms.input(params.roomId!, b.clientId, b.active);
    return { status: 200, body: { ok: true } };
  });
  router.add("GET", path + "/turns/:turnId/scene-options", ({ params, url }) => ({ status: 200, body: rooms.sceneOptions(params.roomId!, params.turnId!, Number(url.searchParams.get("revision"))) }));
  router.add("POST", path + "/scene", async ({ params, request }) => {
    const b = parseBody(z.object({ turnId: id, revision: z.number().int().positive(), layer: z.enum(["full_scene", "background"]) }), await readJsonBody(request));
    return { status: 202, body: rooms.requestScene(params.roomId!, b.turnId, b.revision, b.layer) };
  });
  router.add("GET", path + "/images/:assetId", ({ params }) => {
    const asset = rooms.sceneAsset(params.roomId!, params.assetId!);
    return { status: 200, contentType: asset.mediaType, body: asset.data };
  });
  router.add("POST", path + "/speech", async ({ params, request, response }) => {
    const b = parseBody(z.object({ turnId: id, revision: z.number().int().positive(), segmentId: id }), await readJsonBody(request));
    const current = () => rooms.speechTurn(params.roomId!, b.turnId, b.revision);
    const turn = current();
    const segment = turn?.segments.find(s => s.segmentId === b.segmentId);
    if (!turn?.speakerRoleId || !segment || segment.kind === 'narration' || segment.otherSpeaker)
      throw new AppError(404, "ROOM_SPEECH_NOT_FOUND", "未找到这段台词");
    if (!voice.getVoice(turn.speakerRoleId).voice?.enabled)
      throw new AppError(409, "VOICE_DISABLED", "角色语音未启用");
    const audio = await voice.preview(turn.speakerRoleId, {
      text: requireSpeechText(segment.text,segment.segmentId),
      ...(segment.voice ? { emotion: segment.voice } : {}),
    },abortSignalFor(request,response));
    if (!current()) throw new AppError(404, "ROOM_SPEECH_NOT_FOUND", "发言已变更");
    return { status: 200, contentType: audio.mediaType, body: audio.data, cacheControl: "no-store" };
  });
}
