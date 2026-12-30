import { RelationshipEvolutionService } from "../memory/relationship-evolution-service.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { readonlyCognition } from "./roleplay/readonly-cognition.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { CardRuntimeFactory } from "./roleplay/card-runtime.js";
import { MemoryInvalidationService } from "../memory/memory-invalidation-service.js";
import { AppError } from "../../domain/errors.js";
import { publishedForHistory } from "../../domain/room-observation.js";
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
import { actorScene, namedRoomScene, publicRoomLedger, withoutDepartedRoomSeats } from "./room-ledger.js";
import type { createRoomModel } from "./room-model.js";
import { TaskLifecycle } from "./task-lifecycle.js";
import { RoomStageEvidenceService } from "./room-stage-evidence-service.js";
import { invalidateRoomWorldbook, isRoomBackgroundCurrent, isRoomWorldbookCurrent, listRoomWorldbooks, roomEnvironmentBook, validateRoomWorldbook } from "./room-worldbook.js";
import { roomStoryChanges, roomStoryProgress } from "./room-story.js";
import { recentPartners } from "./room-actions.js";
import { excerptWithStance } from "../../domain/story-progress.js";

type RoomHandlers = Omit<ConstructorParameters<typeof GroupRooms>[0], "index" | "root" | "scenes">;

import { normalizeDirectorOutput, publicPosition } from "./room-director-context.js";
import { repeatedBehavior } from "../../domain/room-behavior.js";
export { validateBeatIntent, validatePublicCue, normalizeDirectorOutput } from "./room-director-context.js";

export function createRoomHandlers(deps: {
  roleService: Pick<RoleService, "getRole" | "getState">;
  appearanceService: Pick<AppearanceService, "list">;
  conversation: Pick<ConversationService, "getWindowSceneState" | "runRoomActor" | "isRunning" | "hasPendingUserMessage" | "stageVerifier" | "refreshWakeTimer">;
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
    mobilePrice(roleId) {
      try {
        const { resourceId, modelName, config } = bindings.resolveChat(roleId);
        const { pricing, contextWindowTokens, maxInputTokens, maxOutputTokens } = config;
        if (!pricing || pricing.model !== modelName || !maxOutputTokens || !(contextWindowTokens || maxInputTokens) ||
            resourceService.isUnderMaintenance(resourceId)) return;
        // 价格为每百万 token；按可信容量上界计算微元，缓存用两种单价中更高者。
        const input = contextWindowTokens ?? maxInputTokens!;
        return { currency: pricing.currency, maxInputTokens: input, maxOutputTokens,
          micros: Math.ceil(input * Math.max(pricing.input,pricing.cached ?? 0) + maxOutputTokens * pricing.output),
          identity: JSON.stringify([resourceId,modelName,config.protocol,pricing]) };
      } catch { return; }
    },
    async mobileActor({ roleId, stageId, history, members, signal }, beforeDispatch, meter) {
      const { displayName, definition, builtinKey, isBuiltin } = roleService.getRole(roleId);
      // 管理员卡不走普通人物身份裁剪，不能把管理指令当作公开人物设定。
      const card = isAdminSeat(builtinKey) ? undefined : new CardRuntimeFactory().create({
        displayName, builtinKey, isBuiltin, bioText: "", state: {}, stateVersion: 0,
        definitionText: definition.text, definitionPayload: definition.payload,
      }, stageId).project({ displayName, channel: "phone", userMessages: [], personaOnly: true });
      const portrait = roleAccess.withStore(roleId, ({ business }) => readonlyCognition(business.db, roleId, builtinKey,
        card, "room", history.at(-1)?.text ?? ""));
      const system = [
        `你是「${displayName}」，正在手机群聊里发一条短消息。`,
        portrait.identity, portrait.style, portrait.known,
        "根据群内公开文字接话。self 是你，peer 是其他成员，user 是用户，replyTo 是本组从 1 开始的消息序号。",
        "只发自己的口语正文。不要旁白、动作、心理、代他人发言或添加标签。不能查阅其他会话、调用工具或操作电脑。",
      ].filter(Boolean).join("\n");
      signal.throwIfAborted();
      // roomModel 只接受完整文字，工具调用、截断和取消仍按原模型计量。
      const text = phoneSpeech(await roomModel(roleId, system, JSON.stringify({ members, history }), "review", signal, beforeDispatch, meter));
      if (!text || text.length > 4000 || text.includes("\0"))
        throw new AppError(502, "ROOM_MODEL_INCOMPLETE", "没有生成可发送的群消息");
      return text;
    },
    worldbooks: ids => listRoomWorldbooks(roleAccess, ids),
    resolveWorldbook: (ids, ref) => validateRoomWorldbook(roleAccess, ids, ref),
    worldbookCurrent: ref => deps.exists(ref.roleId) && isRoomWorldbookCurrent(roleAccess, ref),
    environmentBook: ref => deps.exists(ref.roleId) ? roomEnvironmentBook(roleAccess, ref) : undefined,
    backgroundCurrent: source => deps.exists(source.roleId) && isRoomBackgroundCurrent(roleAccess, source),
    stageEvidence: new RoomStageEvidenceService(roleAccess, conversation.stageVerifier, deps.exists, deps.canStart, now),
    authorPosition(id) {
      // 只读取作者主动声明的公开定位，绝不扫描角色卡正文或阶段。
      const payload = roleService.getRole(id).definition.payload as { directorPublicProfile?: unknown } | null;
      return publicPosition(payload?.directorPublicProfile);
    },
    dailyAppearance(id) {
      const date = localDateFromIso(now().toISOString(),deps.timeZone);
      const outfitId = roleAccess.withStore(id, ({business}) => {
        const state = business.getRole(id).state;
        if (state.outfitReviewedOn !== date || typeof state.outfitId !== "string") return;
        const applied = business.db.prepare(`SELECT 1 FROM daily_outfit_reviews
          WHERE role_id=? AND local_date=? AND status='applied' AND outfit_id=?`).get(id,date,state.outfitId);
        return applied ? state.outfitId : undefined;
      });
      if (!outfitId) return;
      const outfit = appearanceService.list(id).items.find(item => item.outfitId === outfitId);
      if (!outfit) return;
      return { outfitId, homeAssetId: outfit.home?.assetId ?? null,
        assetId: outfit.sprites[0]?.assetId ?? outfit.home?.assetId ?? null };
    },
    seat(id) {
      const role = roleService.getRole(id);
      const outfitId = roleService.getState(id).state.outfitId;
      const outfits = appearanceService.list(id).items;
      const outfit = outfits.find(item => item.outfitId === outfitId) ?? outfits.find(item => item.home) ?? outfits[0];
      // 只沿用阶段和衣柜里的套装。单聊的临时衣着、身体变化等描述可能包含仅两人知道的经历。
      const { progression } = conversation.getWindowSceneState(id, role.defaultWindowId).state;
      return {
        roleId: id, name: role.displayName, present: true,
        stageId: progression?.currentStageId ?? null, stageLocked: progression?.stageLocked ?? false,
        inheritedOutfitId: outfit?.outfitId ?? null,
        outfitId: outfit?.outfitId ?? null, homeAssetId: outfit?.home?.assetId ?? null,
        assetId: outfit?.sprites[0]?.assetId ?? outfit?.home?.assetId ?? null,
      };
    },
    exists:id=>deps.exists(id),
    available:id=>deps.exists(id)&&deps.canStart(id),
    canSpeak(id) {
      const resourceId = bindings.chatResourceId(id);
      return !!resourceId && !resourceService.isUnderMaintenance(resourceId);
    },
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
    enrich(input) {
      return enrichRoomActor(input, roleAccess, conversation.stageVerifier);
    },
    summarize: (id,system,content,signal,check) => roomModel(id,system,content,"review",signal,check),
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
      try {
        return await conversation.runRoomActor({
          ...input,
          considerPrivate: (system, content) => roomModel(roleId, system, content, "review",
            AbortSignal.any([input.signal, AbortSignal.timeout(12_000)]), input.checkDisclosure),
        });
      } finally { claim.release(); }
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
        if (!row?.result) return null;
        // 角色本地保存的世界书命中和私人回忆依据不随恢复结果进入房间。
        const { worldbookActivation: _activation, privateMemory: _privateMemory, ...reply } = JSON.parse(row.result);
        return reply;
      });
    },
    validateDirector,
    async direct(director,seats,present,window,remaining,signal,story,beforeDispatch){
      // 发言候选排除了上一位发言人。自动导演按在场可用成员的稳定编号独立选择。
      if (director) validateDirector(director);
      const modelOwner = director ?? present.map(seat => seat.roleId).sort().find(id => {
        try {
          return deps.exists(id) && deps.canStart(id) && directorReady(bindings.resolveChat(id));
        } catch { return false; }
      });
      if (!modelOwner) return null;
      // 导演能生成全场可见的旁白、给演员场控建议。只让它接触当前所有人共同见证的原话。
      const audience = present.map(s => s.roleId);
      const { sharedTail: witnessed, replyable: shared, byTurnId: sharedIds, latestPhysical: physical } = window;
      if (witnessed.some(t => !publishedForHistory(t) || t.audienceSnapshot?.playerWitnessed === false ||
          !sharedWith(t.witnesses, audience))) return null;
      const last = shared.at(-1);
      const phone = story.channel === "phone";
      // 旧版手机棒可能复制了上一幕的账本。用所有人共同见证的现场原件取地点。
      const prior = phone ? undefined : withoutDepartedRoomSeats(physical?.afterLedger ?? physical?.before?.ledger,
        present.map(s => s.roleId).filter(id => !story.departedSinceTurn?.includes(id)));
      const ledger = story.sceneEntry && !story.declaredPlace ? undefined : prior;
      const pending = roomStoryProgress("", witnessed, last?.before?.boundary?.generation ?? 0).pendingPlayerChoices;
      const opening = story.action === "opening" && story.first && !!story.premise;
      const advancing = story.action !== "reply" && story.first;
      const allowCue = !phone && !story.narrated && last?.kind !== "narrator";
      const paired = new Set(shared.flatMap(t => t.speakerRoleId ? [t.speakerRoleId] : [])).size >= 2;
      const earlier = roomStoryChanges(witnessed.slice(0, witnessed.length - shared.length), 2);
      const instruction = [
        '你是群聊导演。只返回一个 JSON 对象。' + (phone
          ? '当前是手机群聊，只能选人发短消息或交还玩家。不能写旁白或假定大家在一起。'
          : allowCue ? '当前是同场对话，从发言、环境旁白和交还玩家中选一项。' : '当前是同场对话，选人接住刚才的变化或交还玩家，暂不续写旁白。'),
        '发言：{"nextSpeakerRoleId":"候选编号","addressedTo":["受话人编号"],"replyToTurnId":"接续的发言编号","beatFunction":"answer","beatIntent":"一句简短意图"}。',
        'beatFunction 只选 answer、challenge、support、counter、mediate、clarify、act、return。交还玩家用 yield 分支。只选有理由接棒的人与功能，不安排情绪、台词或结果。公开定位只作参考，张力不等于亲疏或原谅。连续相同行为优先考虑新依据，不强求异议。',
        !seats.length && '当前没有合规的发言人。只允许交还玩家，或在有明确依据时给出一处环境变化。',
        '发言人从 seats 选，优先让被直接叫到、问到的人接话。受话人从 present 选，可含上一位发言人，排除本人。玩家用 player，面向全场用 []。',
        '从 history 选实际接续的原话。要回先前的问题或邀请，replyToTurnId 就填那条原话的 turnId，别挂到刚才另一人的话上。分清谁在等谁回答，允许同伴彼此接话。只点出未决事项，别预写台词、动作、内心、亲疏关系和答案。',
        'history 只含共同见证的内容。有人新加入时，勿追问其缺席时的事。短信是群里发出的文字，不证明到场。开场设定只交代起点，已发生的变化以原话为准。',
        !phone && story.environment && '本区公共环境以 environment 为准，历史地点不代表当前地点。只补充在本区可见的变化。',
        story.recollections?.length && 'recollections 是共同见证的更早原话。按后来的改口和实际行动接续，优先让当事人回应；只从 history 选接话编号。',
        allowCue && '环境旁白 {"publicCue":"简短环境变化"} 只写所有人可感知且有来由的客观变化，给人物留出反应的机会。不得代替玩家或在场成员说话或决定。回应只用动作或间接叙述，正文不写引号、直接台词、姓名前缀或演出标记。',
        allowCue && '若玩家或同伴直接招呼已在场的临时配角，可简述对方演示的动作、回答的要点或阻碍。不能由成员替对方答应，不替旁人揭晓未交代的往事和重要结果。',
        allowCue && advancing && last?.kind === "role" && '如果正在等眼前的一件事，可以用 publicCue 演到看得见或听得清的一步。只推进确实办过的那几份，别用全体结果补上谁还没做的选择。尊重明确的暂停，不替玩家或成员交接物品、作答或承诺。',
        story.narrated && '这次推进已经有了一处变化。留给人物回应，或停在这里等玩家，不要直接跳到事情结束。',
        !phone && last?.kind === "narrator" && '若刚有配角回答，看看谁一直在等这个答复，能让当事人接着办自己的事就趁现在。',
        '优先接住玩家的情绪和当下意愿。挑一个会受上句话影响的人，接住对方的行动、疑问或分歧。有当事人在，别让第三人替答。除非玩家逐个问，省去轮流答应、报到或安慰。',
        opening && '根据 premise 选择最有理由先动手或先发消息的成员，让起点中的事情真的发生。不要按名单顺序分配。',
        !phone && !story.sceneEntry && recentPartners(shared)
          ? '刚才有两个人在互动。留意位置和手头的事，玩家身边的人可以先回应，另一边若有没做完的事也能接着做。别为了换人说话就拆散正在配合的两人。'
          : paired && seats.some(s => !s.recentSpeakingShare) && '已有两个人说过话。若没有必须由本人回答的问题，优先看看还没开口的同伴能否带来不同眼光、动作或意外的反应。',
        '向同伴说话不一定在等回答。已有人接话且没有追问时，可让有新信息或能动手的人加入，也可在事情有着落时停下。',
        '玩家问起近况或让大家商量时，给同伴彼此回应的机会。若只在征求异议，不必逐人确认，沉默不算同意。',
        story.sceneEntry && 'present 里的成员参与本场对话。站位、能否看清和听清以本幕为准，别沿用上次见面和手机约定，也不用逐人安排入场。',
        !phone && present.length > 1 && '分头行动时按眼前的同行关系接话。不要为了照顾发言次数让已经离开的人隔空插话或递物。',
        story.multipleQuestions && '玩家问了几件事。让能补充信息的人接话，保留玩家原话为回复目标。',
        story.askingEach && '玩家明确在逐个提问，优先让还没回答的人说自己的看法。',
        story.peersTalking && '玩家把话头交给同伴，留给成员直接接话的机会，不用人人表态。',
        story.quiet && '尊重玩家想安静旁听的意愿，不急着向玩家追问。',
        story.changeSubject && '玩家想换话题，先放下之前的事。',
        story.stay && '停留在这一刻，除非玩家主动要求转场。',
        story.action !== "reply" && '玩家主动让故事往前走，没有新发言。先推进一个有变化的片段。能由同伴自行决定的事可以做，玩家未作选择时不要代为承诺，别把试探和沉默当成同意。',
        'seats 按接话依据和节奏排序。topicLink 仅提示近期谈过这个话题（spoke）或曾就此对当前说话人发言（exchanged）。按原话判断是否值得接续，尊重拒绝与改口，不推断亲疏。',
        advancing ? (allowCue ? '玩家刚按下推进，这一棒请选择发言或环境变化。' : '玩家刚按下推进，请选一位成员接话。') +
          '若决定权还在玩家手里，就接着演不依赖那个决定的一小步。' :
          '轮到玩家回应或其他人只能重复、附和时，返回 {"yieldToPlayer":true}。remaining 是上限，不必用完。不要为了轮流说话而打断问答。',
      ].filter(Boolean).join("\n");
      const scene = ledger && publicRoomLedger(namedRoomScene(actorScene(ledger, undefined, present,
        { boundary: last?.boundary ?? last?.before?.boundary }), present));
      const output = await roomModel(modelOwner, instruction, JSON.stringify({
        seats: seats.map(({ roleId, addressed, handoff, openInteractionCount, recentSpeakingShare, activityBand, topicLink }) =>
          shared.length || opening ? { roleId, name: present.find(seat => seat.roleId === roleId)?.name,
            addressed, handoff, openInteractionCount, recentSpeakingShare, activityBand, topicLink } : { roleId }),
        present: present.map(({roleId,name}) => shared.length || opening ? {roleId,name} : {roleId}),
        ...(shared.length || opening || present.some(s => s.profile.publicRole || s.profile.publicInterest || s.profile.visibleStyle)
          ? { profiles: present.map(({ roleId,profile:p }) => ({ roleId, ...publicPosition(p),
            currentStance:p.currentStance,currentStake:p.currentStake,visibleTension:p.visibleTension.slice(0,2) })) } : {}),
        recentBehavior: repeatedBehavior(witnessed),
        ...(!phone && story.environment && { environment: story.environment }),
        remaining, ...(story.premise && { premise: story.premise }), ...(earlier.length && { earlier }),
        ...(story.recollections?.length && { recollections: story.recollections }),
        ...(pending.length && { pendingPlayerChoices: pending }),
        // 只标新时间时，旧地点仍在 previousPlace。不能借此把上次的持物和陈设都当成当前现场。
        ...(story.sceneEntry && !story.declaredPlace && last?.kind === "user" && last.boundary &&
          last.afterLedger?.timeAndScene.storyTime && { storyTime: last.afterLedger.timeAndScene.storyTime }),
        ...(story.sceneEntry && !story.declaredPlace && prior && { previousPlace: {
          location: prior.timeAndScene.location, subLocation: prior.timeAndScene.subLocation,
          fixedAppearance: prior.timeAndScene.fixedAppearance,
        } }),
        scene: scene && { ...scene, positions:scene.positions.map(({mood,...position}) => position) },
        history: shared.map(t => ({
          turnId: t.turnId, kind: t.kind, ...(t.publicationKind && { status: t.publicationKind }),
          ...(t.historicalAgreement && { validity: "历史约定，当前有效性待核实" }), speaker: t.kind === "user" ? "玩家" : t.name,
          speakerRoleId: t.kind === "user" ? "player" : t.speakerRoleId,
          addressedTo: t.addressedTo, replyToTurnId: t.replyToTurnId && sharedIds.has(t.replyToTurnId) ? t.replyToTurnId : null,
          channel: t.channel ?? "scene", content: excerptWithStance(t.content, 1000).text,
        })),
      }), "director", signal, beforeDispatch);
      const decision = normalizeDirectorOutput(output, seats, shared, phone, allowCue, present.map(s => s.name));
      if (decision?.kind === "speak" && !shared.length && !opening) delete decision.beatIntent;
      if (!decision && story.narrated) return { kind: "yield" };
      return decision;
    },
    invalidateMirror(id, roomId, seq, revision) {
      roleAccess.withStore(id, ({ business }) => {
        invalidateRoomWorldbook(business.db, id, roomId, seq, revision);
        const invalidation = new MemoryInvalidationService(business.db,id);
        const at = now().toISOString();
        invalidation.invalidateRoom(roomId,seq,revision,at);
        invalidation.drain(at);
      });
      deps.kickMemory(id);
    },
    remember(id,room,turn){
      if (!turn.sealed || turn.deleted || !turn.witnesses.includes(id) ||
          (turn.status !== "completed" && turn.status !== "interrupted")) return;
      const interrupted = turn.status === "interrupted";
      // 中断棒只回流闭合原话和已发生动作。镜像本身也需受限，避免从回查入口读出猜测或草稿。
      if (!publishedForHistory(turn)) return;
      const content = turn.content;
      if (!content) return;
      roleAccess.withStore(id,storage=>{
        const db=storage.business.db;
        db.transaction(()=>{
          const clock = turn.channel === "phone" ? undefined : (turn.afterLedger ?? turn.before?.ledger)?.timeAndScene;
          const witnesses = { revision: turn.revision, playerWitnessed: turn.audienceSnapshot?.playerWitnessed ?? true, channel: turn.channel ?? "scene",
            witnessIds: turn.witnesses, recipientIds: turn.addressedTo ?? [],
            ...(turn.kind === "user" ? { actorId: "player" } : turn.speakerRoleId ? { actorId: turn.speakerRoleId } : {}),
            ...(clock?.clockMode === "story" && { storyTime: clock.storyTime }) };
          const changed = db.prepare(`INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(turnId) DO UPDATE SET
            revision=excluded.revision,speakerName=excluded.speakerName,speakerRoleId=excluded.speakerRoleId,content=excluded.content
            WHERE excluded.roomId=roomId AND excluded.revision>revision`)
            .run(turn.turnId,room.roomId,room.name,turn.revision,turn.seq,turn.speakerRoleId,
              historyLabel(turn) + (interrupted ? "（发言中断，仅含已发表片段）" : ""),content,turn.createdAt);
          if (changed.changes) {
            replaceRevisedEvidence(db, id, "group_turn", turn.turnId, now().toISOString(), witnesses);
            if (turn.revision>1) new MemoryInvalidationService(db,id).drain(now().toISOString());
          }
          if (!changed.changes && !db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=? AND roomId=? AND revision=?")
            .get(turn.turnId, room.roomId, turn.revision)) return;
          upsertEvidence(db,{roleId:id,room:witnesses,sourceKind:"group_turn",sourceId:turn.turnId,windowId:null,taskId:null,executionId:null,
            sourceStatus:turn.status,occurredAt:turn.createdAt,localDate:localDateFromIso(turn.createdAt,deps.timeZone)}, now().toISOString());
          if (changed.changes && !interrupted && witnesses.playerWitnessed &&
              (witnesses.actorId==="player" || witnesses.actorId===id)) {
            new RelationshipEvolutionService(db,id).captureRoom(room.roomId,turn.turnId,now().toISOString());
          }
        })();
      });
      deps.kickMemory(id);
      // 先前发言者可能已经空闲。收到同伴的封存发言后只重算计时，不强行启动反思或私聊。
      if (!interrupted) conversation.refreshWakeTimer(id);
    },
  };
}
