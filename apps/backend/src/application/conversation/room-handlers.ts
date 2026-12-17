import { sharedWith } from "../../domain/experience-visibility.js";
import { MemoryInvalidationService } from "../memory/memory-invalidation-service.js";
import { AppError } from "../../domain/errors.js";
import { interruptedObservations } from "../../domain/execution-output.js";
import type { DirectorBinding } from "../../domain/room-turn.js";
import { localDateFromIso, replaceRevisedEvidence, upsertEvidence } from "../../storage/memory/evidence.js";
import type { AppearanceService } from "../media/appearance-service.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { ResourceService } from "../resources/resource-service.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleService } from "../role/role-service.js";
import type { ConversationService } from "./conversation-service.js";
import type { OutfitPreparationPort } from "./conversation-internal-types.js";
import type { GroupRooms } from "./group-rooms.js";
import { enrichRoomActor, historyLabel } from "./room-actor.js";
import { actorScene, namedRoomScene, publicRoomLedger } from "./room-ledger.js";
import type { createRoomModel } from "./room-model.js";
import { TaskLifecycle } from "./task-lifecycle.js";
import { RoomStageEvidenceService } from "./room-stage-evidence-service.js";

type RoomHandlers = Omit<ConstructorParameters<typeof GroupRooms>[0], "index" | "root" | "scenes">;

function directionText(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  // 导演只有纯文本权限。避免伪造说话人、改写演员账本或向公开历史插入演出协议。
  if (/\[\[\/?nd:|【群聊调度】|^\s*\[[^\]\r\n]+\]/imu.test(value)) return "";
  return value.trim().slice(0, limit);
}

/** 玩家与旁白不占角色席位。按在场顺序从最近一位在场发言人之后继续。 */
export function nextLocalSpeaker(
  present: readonly string[], candidates: readonly string[],
  history: readonly {speakerRoleId: string | null; addressedTo?: string[]; witnesses?: string[]}[],
): string {
  const last = history.at(-1);
  const called = last?.addressedTo?.find(id => candidates.includes(id) && present.includes(id) &&
    (!last.witnesses || last.witnesses.includes(id)));
  if (called) return called;
  let previous = -1;
  for (let i = history.length - 1; i >= 0 && previous < 0; i--) {
    const id = history[i]!.speakerRoleId;
    if (id !== null) previous = present.indexOf(id);
  }
  for (let step = 1; step <= present.length; step++) {
    const id = present[(previous + step) % present.length]!;
    if (candidates.includes(id)) return id;
  }
  throw new AppError(409, "ROOM_NO_SPEAKER", "没有可发言的在场成员");
}

export function createRoomHandlers(deps: {
  roleService: Pick<RoleService, "getRole" | "getState">;
  appearanceService: Pick<AppearanceService, "list">;
  conversation: Pick<ConversationService, "getWindowSceneState" | "runRoomActor" | "isRunning" | "hasPendingUserMessage" | "stageVerifier">;
  roleAccess: RoleAccess;
  bindings: ModelBindingResolver;
  checkCredential(binding: ResolvedModelBinding): void;
  resourceService: Pick<ResourceService, "claimModelCall" | "isUnderMaintenance">;
  roomModel: ReturnType<typeof createRoomModel>;
  exists(id: string): boolean;
  canStart(id: string): boolean;
  outfitPreparation: Pick<OutfitPreparationPort, "state" | "yieldToForeground">;
  kickMemory(id: string): void;
  externalIdle(id: string): void;
  wakePendingWork(id: string): void;
  now(): Date;
  timeZone?: string | undefined;
}): RoomHandlers {
  const { roleService, appearanceService, conversation, roleAccess, bindings, resourceService,
    roomModel, externalIdle, wakePendingWork, now } = deps;
  function directorReady(binding: ResolvedModelBinding): boolean {
    if (resourceService.isUnderMaintenance(binding.resourceId)) return false;
    deps.checkCredential(binding);
    return true;
  }

  function validateDirector(binding: DirectorBinding) {
    try {
      if (directorReady(bindings.resolveDirector(binding.resourceId, binding.modelName))) return;
    } catch { /* 显式配置不可用时保持原绑定，等待用户处理。 */ }
    throw new AppError(409, "ROOM_DIRECTOR_UNAVAILABLE", "指定的导演服务不可用，请检查服务状态或更换导演");
  }
  return {
    now,
    stageEvidence: new RoomStageEvidenceService(roleAccess, conversation.stageVerifier, deps.exists, deps.canStart, now),
    seat(id) {
      const role=roleService.getRole(id);
      const outfitId=roleService.getState(id).state.outfitId;
      const outfits=appearanceService.list(id).items;
      const outfit=outfits.find(item=>item.outfitId===outfitId)??outfits[0];
      const {progression,roleAttire}=conversation.getWindowSceneState(id,role.defaultWindowId).state;
      const stageId=progression?.currentStageId??null;
      return {roleId:id,name:role.displayName,present:true,attire:roleAttire,stageId,homeAssetId:outfit?.home?.assetId??null,stageLocked:progression?.stageLocked??false,outfitId:outfit?.outfitId??null,assetId:outfit?.sprites[0]?.assetId??outfit?.home?.assetId??null};
    },
    exists:id=>deps.exists(id),
    available:id=>deps.exists(id)&&deps.canStart(id),
    prepareForeground: id => deps.outfitPreparation.yieldToForeground(id),
    busy(id, foreground) {
      if (conversation.isRunning(id) || conversation.hasPendingUserMessage(id)) return true;
      const state = deps.outfitPreparation.state(id);
      return state !== "idle" && !(foreground && state === "yielding");
    },
    idle:id=>{externalIdle(id);wakePendingWork(id);},
    taskReady: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).roomReadiness(anchor)),
    taskInvalidated: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).suspendRoomTask(anchor)),
    enrich(input){return enrichRoomActor(input,roleAccess,(system,content)=>roomModel(input.seat.roleId,system,content,"review",input.signal));},
    async actor(input){
      const { roleId } = input.seat;
      const player = input.history.at(-1), previous = input.history.at(-2);
      if (!input.pendingTask && player?.kind === "user" && player.turnId === input.turn.replyToTurnId &&
          previous?.speakerRoleId === roleId && player.replyToTurnId === previous.turnId &&
          input.turn.witnesses.every(id => previous.witnesses.includes(id))) {
        const source = roleAccess.withStore(roleId, storage =>
          new TaskLifecycle(storage, roleId).roomSource(input.roomId, previous.turnId, previous.revision));
        if (source?.status === "paused" && (source.waitReason === "AWAITING_USER_INPUT" || source.waitReason === "CIRCUIT_BREAKER")) {
          input.pendingTask = source.anchor;
          input.playerReply = true;
        }
      }
      const binding=(input.pendingTask && bindings.resolveChatForTask(roleId,input.pendingTask.taskId)) ?? bindings.resolveChat(roleId);
      const claim=resourceService.claimModelCall(input.seat.roleId,binding.resourceId);
      if(!claim.admitted)throw new AppError(409,"ROOM_MODEL_BUSY","模型正在维护");
      try{return await conversation.runRoomActor(input);}finally{claim.release();}
    },
    recovered(turn,roomId){
      const id=turn.speakerRoleId;
      if(!id||!deps.exists(id))return null;
      return roleAccess.withStore(id,s=>{
        s.business.db.prepare("UPDATE executions SET status='failed',updated_at=? WHERE room_id=? AND room_turn_id=? AND room_turn_revision=? AND status IN ('running','paused')")
          .run(now().toISOString(),roomId,turn.turnId,turn.revision);
        const source = new TaskLifecycle(s, id).roomSource(roomId, turn.turnId, turn.revision);
        if (source?.status === "active" && source.executionStatus === "failed") {
          return { text: "", directives: [], pendingTask: source.anchor };
        }
        const row=s.business.db.prepare(`SELECT room_result_json AS result FROM executions
          WHERE room_id=? AND room_turn_id=? AND room_turn_revision=? AND status='completed' ORDER BY rowid DESC LIMIT 1`)
          .get(roomId,turn.turnId,turn.revision) as {result:string}|undefined;
        return row?.result?JSON.parse(row.result):null;
      });
    },
    validateDirector,
    async direct(director,seats,present,history,remaining,signal){
      // 发言候选排除了上一位发言人。自动导演按在场可用成员的稳定编号独立选择。
      if (director) validateDirector(director);
      const modelOwner = director ?? present.map(seat => seat.roleId).sort().find(id => {
        try {
          return deps.exists(id) && deps.canStart(id) && directorReady(bindings.resolveChat(id));
        } catch { return false; }
      });
      const local = () => ({ roleId: nextLocalSpeaker(present.map(s => s.roleId), seats.map(s => s.roleId), history) });
      if (!modelOwner) return local();
      // 导演能生成全场可见的旁白、给演员场控建议。只让它接触当前所有人共同见证的原话。
      const shared = history.filter(t => !t.deleted && t.status === "completed" &&
        sharedWith(t.witnesses, present.map(s => s.roleId)));
      const sharedIds = new Set(shared.map(t => t.turnId));
      const last = history.at(-1);
      const ledger = last?.afterLedger ?? last?.before?.ledger;
      const instruction = [
        '你是群聊导演。只返回一个 JSON 对象，从发言、环境旁白和交还玩家中选一项。',
        '发言：{"nextSpeakerRoleId":"候选编号","addressedTo":["受话人编号"],"replyToTurnId":"接续的发言编号","beatIntent":"一句简短意图"}。',
        '发言人从 seats 选，优先让被直接叫到、问到的人接话。受话人从 present 选，可含上一位发言人，排除本人。玩家用 player，面向全场用 []。',
        '从 history 选实际接续的原话，分清谁在问谁、谁等谁回答。可以接续早先的玩家问题，也可让同伴彼此回应。只点出未决事项，别预写台词、动作、内心、亲疏关系和答案。',
        'history 只含共同见证的内容。有人新加入时，勿追问其缺席时的事。环境旁白 {"publicCue":"简短环境变化"} 只写所有人可感知的客观变化。',
        '轮到玩家回应或其他人只能重复、附和时，返回 {"yieldToPlayer":true}。remaining 是上限，不必用完。不要为了轮流说话而打断问答。',
      ].join("\n");
      const output = await roomModel(modelOwner, instruction, JSON.stringify({
        seats: seats.map(({roleId,name}) => ({roleId,name})),
        present: present.map(({roleId,name}) => ({roleId,name})),
        remaining, scene: ledger && publicRoomLedger(namedRoomScene(actorScene(ledger, undefined, present,
          { boundary: last?.boundary ?? last?.before?.boundary }), present)),
        history: shared.map(t => ({
          turnId: t.turnId, kind: t.kind, speaker: t.kind === "user" ? "玩家" : t.name,
          speakerRoleId: t.kind === "user" ? "player" : t.speakerRoleId,
          addressedTo: t.addressedTo, replyToTurnId: t.replyToTurnId && sharedIds.has(t.replyToTurnId) ? t.replyToTurnId : null,
          content: t.content,
        })),
      }), "director", signal);
      const result=JSON.parse(output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1"));
      if (result.yieldToPlayer === true) return { yield: true };
      const cue = directionText(result.publicCue, 500);
      if (cue) return { cue };
      const speaker = seats.find(s => s.roleId === result.nextSpeakerRoleId);
      if (!speaker) return local();
      const validTarget = result.replyToTurnId === undefined || sharedIds.has(result.replyToTurnId);
      const beatIntent = validTarget && directionText(result.beatIntent, 240);
      return {
        roleId: speaker.roleId,
        ...(beatIntent && { beatIntent }),
        ...(validTarget && typeof result.replyToTurnId === "string" && {replyToTurnId: result.replyToTurnId}),
        ...(Array.isArray(result.addressedTo) && {
          addressedTo: result.addressedTo.filter((id:unknown) => typeof id === "string"),
        }),
      };
    },
    invalidateMirror(id, roomId, seq, revision) {
      roleAccess.withStore(id, storage => new MemoryInvalidationService(storage.business.db, id)
        .invalidateRoom(roomId, seq, revision, now().toISOString()));
      deps.kickMemory(id);
    },
    remember(id,room,turn){
      if (!turn.sealed || turn.deleted || !turn.witnesses.includes(id) ||
          (turn.status !== "completed" && turn.status !== "interrupted")) return;
      const interrupted = turn.status === "interrupted";
      // 中断棒只回流闭合原话和已发生动作。镜像本身也需受限，避免从回查入口读出猜测或草稿。
      const content = interrupted ? interruptedObservations({
        publishedText: turn.content,
        units: turn.segments.flatMap(s => s.kind && s.startOffset !== undefined && s.endOffset !== undefined
          ? [{ kind: s.kind, startOffset: s.startOffset, endOffset: s.endOffset, performance: s }] : []),
      }, turn.turnId).map(item => item.kind === "utterance" ? item.text : "（" + item.text + "）").join("\n") : turn.content;
      if (!content) return;
      roleAccess.withStore(id,storage=>{
        const db=storage.business.db;
        db.transaction(()=>{
          const clock = (turn.afterLedger ?? turn.before?.ledger)?.timeAndScene;
          const witnesses = { revision: turn.revision, witnessIds: turn.witnesses, recipientIds: turn.addressedTo ?? [],
            ...(turn.kind === "user" ? { actorId: "player" } : turn.speakerRoleId ? { actorId: turn.speakerRoleId } : {}),
            ...(clock?.clockMode === "story" && { storyTime: clock.storyTime }) };
          const changed = db.prepare(`INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(turnId) DO UPDATE SET
            revision=excluded.revision,speakerName=excluded.speakerName,speakerRoleId=excluded.speakerRoleId,content=excluded.content
            WHERE excluded.roomId=roomId AND excluded.revision>revision`)
            .run(turn.turnId,room.roomId,room.name,turn.revision,turn.seq,turn.speakerRoleId,
              historyLabel(turn) + (interrupted ? "（发言中断，仅含已发表片段）" : ""),content,turn.createdAt);
          if (changed.changes) replaceRevisedEvidence(db, id, "group_turn", turn.turnId, now().toISOString(), witnesses);
          if (!changed.changes && !db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=? AND roomId=? AND revision=?")
            .get(turn.turnId, room.roomId, turn.revision)) return;
          upsertEvidence(db,{roleId:id,room:witnesses,sourceKind:"group_turn",sourceId:turn.turnId,windowId:null,taskId:null,executionId:null,
            sourceStatus:turn.status,occurredAt:turn.createdAt,localDate:localDateFromIso(turn.createdAt,deps.timeZone)}, now().toISOString());
        })();
      });
      deps.kickMemory(id);
    },
  };
}
