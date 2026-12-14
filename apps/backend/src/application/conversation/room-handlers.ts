import { AppError } from "../../domain/errors.js";
import type { DirectorBinding } from "../../domain/room-turn.js";
import { localDateFromIso, upsertEvidence } from "../../storage/memory/evidence.js";
import type { AppearanceService } from "../media/appearance-service.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { ResourceService } from "../resources/resource-service.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleService } from "../role/role-service.js";
import type { ConversationService } from "./conversation-service.js";
import type { GroupRooms } from "./group-rooms.js";
import { enrichRoomActor } from "./room-actor.js";
import type { createRoomModel } from "./room-model.js";
import { TaskLifecycle } from "./task-lifecycle.js";

type RoomHandlers = Omit<ConstructorParameters<typeof GroupRooms>[0], "index" | "root" | "scenes">;

/** 玩家与旁白不占角色席位。按在场顺序从最近一位在场发言人之后继续。 */
export function nextLocalSpeaker(
  present: readonly string[], candidates: readonly string[], history: readonly {speakerRoleId: string | null}[],
): string {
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
  conversation: Pick<ConversationService, "getWindowSceneState" | "runRoomActor" | "isRunning">;
  roleAccess: RoleAccess;
  bindings: ModelBindingResolver;
  checkCredential(binding: ResolvedModelBinding): void;
  resourceService: Pick<ResourceService, "claimModelCall" | "isUnderMaintenance">;
  roomModel: ReturnType<typeof createRoomModel>;
  exists(id: string): boolean;
  canStart(id: string): boolean;
  preparing(id: string): boolean;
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
    busy:id=>conversation.isRunning(id)||deps.preparing(id),
    idle:id=>{externalIdle(id);wakePendingWork(id);},
    taskReady: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).roomReadiness(anchor)),
    taskInvalidated: anchor => roleAccess.withStore(anchor.roleId, storage =>
      new TaskLifecycle(storage, anchor.roleId).suspendRoomTask(anchor)),
    enrich(input){return enrichRoomActor(input,roleAccess,(system,content)=>roomModel(input.seat.roleId,system,content,512,input.signal));},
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
        s.business.db.prepare("UPDATE executions SET status='failed',updated_at=? WHERE room_turn_id=? AND room_turn_revision=? AND status IN ('running','paused')")
          .run(now().toISOString(),turn.turnId,turn.revision);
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
      if (!modelOwner) return {
        roleId: nextLocalSpeaker(present.map(s => s.roleId), seats.map(s => s.roleId), history),
      };
      const instruction = [
        '你是群聊导演。只返回一个 JSON 对象，从发言、环境旁白和交还玩家中选一项。',
        '发言：{"nextSpeakerRoleId":"候选编号","addressedTo":["受话人编号"],"replyToTurnId":"接续的发言编号","beatIntent":"一句简短意图"}。',
        '发言人从 seats 选。优先让被问到的人接话。受话人从 present 选，可含上一位发言人，玩家用 player，面向全场用 []。',
        '接续 history 中实际回应的那一棒。只描述场控意图，台词与动作留给角色自己决定。',
        '环境旁白：{"publicCue":"简短环境旁白"}。轮到玩家回应或需要留白时：{"yieldToPlayer":true}。',
      ].join("\n");
      const output = await roomModel(modelOwner, instruction, JSON.stringify({
        seats: seats.map(({roleId,name}) => ({roleId,name})),
        present: present.map(({roleId,name}) => ({roleId,name})),
        remaining, scene:history.at(-1)?.afterLedger??history.at(-1)?.before?.ledger,
        history: history.map(t => ({
          turnId: t.turnId, speaker: t.name, speakerRoleId: t.kind === "user" ? "player" : t.speakerRoleId,
          addressedTo: t.addressedTo, replyToTurnId: t.replyToTurnId, content: t.content,
        })),
      }), 256, signal);
      const result=JSON.parse(output);
      if(result.yieldToPlayer===true)return {yield:true};
      if(typeof result.publicCue==="string"&&result.publicCue.trim())return {cue:result.publicCue.trim().slice(0,500)};
      const speaker = seats.find(s => s.roleId === result.nextSpeakerRoleId);
      if (!speaker) return {roleId:seats[0]!.roleId};
      return {
        roleId: speaker.roleId,
        ...(typeof result.beatIntent === "string" && {beatIntent: result.beatIntent.slice(0,240)}),
        ...(typeof result.replyToTurnId === "string" && {replyToTurnId: result.replyToTurnId}),
        ...(Array.isArray(result.addressedTo) && {
          addressedTo: result.addressedTo.filter((id:unknown) => typeof id === "string"),
        }),
      };
    },
    remember(id,room,turn){
      roleAccess.withStore(id,storage=>{
        const db=storage.business.db;
        db.transaction(()=>{
          db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(turnId) DO NOTHING")
            .run(turn.turnId,room.roomId,room.name,turn.revision,turn.seq,turn.speakerRoleId,turn.name,turn.content,turn.createdAt);
          upsertEvidence(db,{roleId:id,sourceKind:"group_turn",sourceId:turn.turnId,windowId:null,taskId:null,executionId:null,
            sourceStatus:"completed",occurredAt:turn.createdAt,localDate:localDateFromIso(turn.createdAt,deps.timeZone)});
        })();
      });
      deps.kickMemory(id);
    },
  };
}
