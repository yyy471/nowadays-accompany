import type { SpritePerformance } from "../../domain/appearance.js";
import { ToolBackgroundedError } from "../../domain/errors.js";
import { randomUUID } from "node:crypto";
import { AgentGraphRunner } from "./agent-graph.js";
import type { ConversationContext } from "./conversation-internal-types.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { resolveSceneBackground, type SceneBackground } from "../../domain/scene-background.js";
import { readStageCardSetFromPayload, resolveActiveStage } from "../../domain/stage-card.js";
import { isRelevantStageEvidence } from "./stage-verification-evidence.js";
import { parseVerifierDecision } from "./stage-progression-verifier.js";
import { matchWorldbooks } from "../../domain/worldbook.js";
import { readWorldbookRuntime, recordWorldbookUsage } from "../../storage/role/worldbook-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { loadAgentTools } from "./agent-tools.js";
import type { RoomTurn, RoomSeat } from "./group-rooms.js";
import type { ModelMessage } from "../../domain/model.js";
import type { InlinePerformanceDirective } from "../../domain/inline-performance-tags.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import {actorScene,updateRoomLedger,publicRoomLedger,type RoomLedger} from "./room-ledger.js";
type RoomDirective = InlinePerformanceDirective & {
  homeAssetId?: string;
  background?: SceneBackground & {
    roleId: string;
    bookRevision: number;
  };
};
export interface RoomActorResult {
  ledger?: RoomLedger;
  text: string;
  directives: RoomDirective[];
  spritePerformances?: Record<string, SpritePerformance>;
  seat?: RoomSeat;
}
export interface RoomActorInput {
  roomId: string;
  name: string;
  turn: RoomTurn;
  seat: RoomSeat;
  history: RoomTurn[];
  signal: AbortSignal;
  releaseSlot(): void;
  reclaimSlot(): Promise<void>;
}
export async function enrichRoomActor(input: RoomActorInput, access: ConversationContext["roleAccess"], model: (system: string, content: string) => Promise<string>) {
  const { seat, history } = input;
  const role = access.withStore(seat.roleId, s => s.business.getRole(seat.roleId));
  const set = readStageCardSetFromPayload(role.definition.payload);
  const stage = set && resolveActiveStage(set, { currentStageId: seat.stageId ?? null });
  if (stage && !seat.stageLocked && set) {
    const evidence = history.filter(t => t.seq > (seat.enteredAfter ?? 0) && t.witnesses.includes(seat.roleId)).slice(-12);
    const rules = stage.transitions.map((rule, i) => ({ ...rule, ruleId: "rule-" + (i + 1),
      targetTitle: set.stages.find(s => s.stageId === rule.toStageId)?.title ?? rule.toStageId }))
      .filter(rule => evidence.some(t => t.kind === "user" && isRelevantStageEvidence(t.content, rule)));
    if (rules.length) {
      const raw = await model('核对角色已见证的事实与阶段规则。排除未发生和仅被建议的事。返回 {"approved":false} 或 {"approved":true,"ruleId":"rule-1","evidenceSequences":[序号]}', JSON.stringify({ rules, evidence: evidence.map(t => ({ sequence: t.seq, speaker: t.name, text: t.content })) }));
      const verdict = parseVerifierDecision(raw, rules, new Map(evidence.map(t => [t.seq, t.turnId])));
      if (verdict?.approved && access.withStore(seat.roleId, s => s.business.getRole(seat.roleId).definitionRevision) === role.definitionRevision) {
        seat.stageId = rules.find(r => r.ruleId === verdict.ruleId)!.toStageId;
        seat.enteredAfter = input.turn.seq - 1;
      }
    }
  }
  const unsummarized = history.filter(t => t.seq > (seat.summarizedThrough ?? 0));
  if (unsummarized.length >= 80) {
    const older = unsummarized.slice(0, -20);
    seat.summary = await model("更新角色亲历的简短摘要，保留人名、时间、事实与未决事项。", JSON.stringify({ previous: seat.summary ?? "", turns: older.map(t => ({ speaker: t.name, text: t.content })) }));
    seat.summarizedThrough = older.at(-1)!.seq;
  }
}
// 图节点的来源标识用于工具上下文，角色库中的窗口外键始终为空。
class RoomActorStore extends ConversationStore {
  override appendStreamEvent(input: Parameters<ConversationStore['appendStreamEvent']>[0]) {
    return super.appendStreamEvent({ ...input, windowId: null });
  }
}
function speakerName(turn: RoomTurn, roleId: string): string | undefined {
  if (roleId === "player") return "玩家";
  const cast = turn.before?.cast ?? [];
  const member = cast.find(s => s.roleId === roleId);
  if (!member) return undefined;
  const ambiguous = cast.some(s => s.roleId !== roleId && s.name === member.name);
  return ambiguous ? member.name + "（席位 " + roleId + "）" : member.name;
}

function recipientNames(turn: RoomTurn): string[] {
  return (turn.addressedTo ?? []).flatMap(id => speakerName(turn, id) ?? []);
}

export async function runRoomActor(ctx: ConversationContext, input: RoomActorInput): Promise<RoomActorResult> {
  const { roomId, name, turn, history, seat, signal } = input;
  const roleId = seat.roleId, executionId = randomUUID();
  const lease = ctx.roleAccess.borrow(roleId), storage = lease.storage, db = storage.business.db;
  let catalog: Awaited<ReturnType<typeof loadAgentTools>> | undefined;
  let taskId: string | null = null, success = false;
  const now = () => ctx.now().toISOString();
  function check() {
    signal.throwIfAborted();
    if (ctx.activity && !ctx.activity.canStart(roleId))
      throw Error("ROOM_ROLE_STOPPED");
  }
  try {
    check();
    const binding = ctx.bindings.resolveChat(roleId);
    const store = new RoomActorStore(db, roleId, ctx.timeZone);
    const role = store.getRoleContext();
    db.prepare(`INSERT INTO executions(execution_id,role_id,window_id,trigger_type,status,state_version_loaded,created_at,updated_at,
   room_id,room_turn_id,room_turn_revision) VALUES(?,?,NULL,'user_message','running',?,?,?,?,?,?)`)
      .run(executionId, roleId, role.stateVersion, now(), now(), roomId, turn.turnId, turn.revision);
    ctx.state.inflightResources.set(executionId, { roleId, resourceId: binding.resourceId });
    catalog = await loadAgentTools({ roleId, appStore: ctx.appStore, roleAccess: ctx.roleAccess, memory: ctx.memory,
      appRoot: ctx.appRoot, workspaceDir: storage.paths.workspaceDir, admin: ctx.adminServices });
    check();
    const query = history.slice(-3).map(t => t.content).join("\n");
    const recall = await ctx.prompt.autoRecall(roleId, executionId, [], [], query);
    const books = readWorldbookRuntime(db, roleId);
    const worldbook = matchWorldbooks(books, history.slice(-6).map(t => ({ text: t.content })));
    const preset = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getVersionConfig(null));
    const roleState = { ...role.state, outfitId: seat.outfitId ?? null };
    const outfits = new AppearanceStore(db, roleId).listOutfits();
    const outfit = outfits.find(o => o.outfitId === seat.outfitId);
    const sprites = outfit?.sprites ?? [];
    const directives: RoomDirective[] = [];
    const cast=turn.before?.cast??[seat];
    let scene=actorScene(turn.before?.ledger,seat,cast);
    const prompt = ctx.prompt.buildSystemPrompt({ roleContext: { ...role, state: roleState }, recallBriefs: recall.briefs,
      recallWarning: recall.warning, skillBriefs: catalog.skillBriefs, warnings: catalog.warnings, tools: catalog.tools,
      pendingMessages: [], taskBrief: null, continuation: null, autonomy: null, segmentHalt: null, dialogueMode: "story", replyChannel: "scene",
      sceneLedger:{enabled:preset.hasAnySceneFeatureForGuardrails,state:scene},
      dialoguePreset: preset, activeStageId: seat.stageId ?? null, outfitBrief: ctx.prompt.buildOutfitBrief(storage, roleId, roleState),
      inlinePerformance: { sprites, voiceEmotion: true } });
    prompt.sessionStable = (prompt.sessionStable ?? "") + "\n群聊现场。只写自己的动作与发言，不代替其他角色或玩家。";
    prompt.turnRequired = (prompt.turnRequired ?? "") + "\n房间：" + name + "。当前在场席位：" + turn.witnesses.join("、") + "。公开场景：" + JSON.stringify(turn.before ?? {}) + "。本棒意图：" + (turn.beatIntent ?? "");
    const target = history.find(t => t.turnId === turn.replyToTurnId);
    const recipients = recipientNames(turn);
    prompt.turnRequired += "\n本棒发言人：" + (speakerName(turn, roleId) ?? seat.name) + "。本棒受话人：" + (recipients.join("、") || "在场众人") + "。";
    if (target) prompt.turnRequired += "接续下方标为「接续原话」的发言，结合后续变化自然回应。";
    if(seat.subtext)prompt.turnRequired+="\n你自己的潜台词："+seat.subtext;
    if (seat.summary)
      prompt.cycleStable = seat.summary;
    prompt.worldbook = worldbook;
    const visible = history.filter(t => t.seq > (seat.summarizedThrough ?? 0)).slice(-80);
    // 引用保留在原说话人的消息里，已进入摘要时也只补入这一条见证过的原话。
    if (target && !visible.includes(target)) visible.unshift(target);
    const messages: ModelMessage[] = visible.map(t => {
      const names = recipientNames(t);
      const source = t.speakerRoleId ? speakerName(t, t.speakerRoleId) ?? t.name : t.kind === "user" ? "玩家" : t.name;
      const label = (t === target ? "接续原话·" : "") + source + (names.length ? " 对 " + names.join("、") : "");
      return {
        role: t.speakerRoleId === roleId ? "assistant" : "user",
        content: "[" + label + "] " + t.content,
      };
    });
    if (history.at(-1)?.kind === "user" && messages.length)
      messages[messages.length - 1]!.source = { currentUserRequest: true };
    else
      messages.push({ role: "user", content: "轮到你在房间里发言。", source: { currentAppRequest: true } });
    let background: Promise<void> | null = null;
    const runner = new AgentGraphRunner({ store, roleStore: storage.business, tools: catalog.tools,
      resolveModel: () => ({ protocol: binding.config.protocol, baseUrl: binding.config.baseUrl,
        ...(binding.config.provider === undefined ? {} : { provider: binding.config.provider }),
        ...(binding.config.vision === undefined ? {} : { vision: binding.config.vision }),
        ...(binding.config.vertexSafety === undefined ? {} : { vertexSafety: binding.config.vertexSafety }),
        ...(binding.config.maxInputTokens === undefined ? {} : { maxInputTokens: binding.config.maxInputTokens }),
        ...(binding.config.contextWindowTokens === undefined ? {} : { contextWindowTokens: binding.config.contextWindowTokens }),
        ...(binding.config.maxOutputTokens === undefined ? {} : { maxOutputTokens: binding.config.maxOutputTokens }),
        ...(binding.config.maxInputChars === undefined ? {} : { maxInputChars: binding.config.maxInputChars }),
        ...(binding.config.maxOutputChars === undefined ? {} : { maxOutputChars: binding.config.maxOutputChars }), model: ctx.modelFactory(binding), resourceId: binding.resourceId, modelName: binding.modelName }),
      inlineSceneTags:{onPatches:patches=>{
        if(preset.hasAnyWritableSceneOutput)for(const patch of patches)scene=updateRoomLedger(scene,patch,seat,cast,{allowedBuiltinGroups:preset.enabledBuiltinGroups});
      }},
      systemPrompt: () => prompt, inlinePerformanceTags: { spriteWhitelist: new Set(sprites.map(s => s.assetId)),
        spriteAliases: new Map(sprites.map(s => [s.displayName, s.assetId])), scenePlaces: true,
        wardrobeOutfits: new Map(outfits.map(o => [o.outfitId, { sprites: new Set(o.sprites.map(s => s.assetId)), spriteAliases: new Map(o.sprites.map(s => [s.displayName, s.assetId])) }])),
        outfitAliases: new Map(outfits.map(o => [o.name, o.outfitId])), initialOutfitId: seat.outfitId ?? null,
        onDirectives: (items, offset) => directives.push(...items.map(item => ({ ...item, offset: item.offset + offset,
          ...(item.outfit ? { homeAssetId: outfits.find(o => o.outfitId === item.outfit)?.home?.assetId ?? '' } : {}),
          ...(item.place ? { background: { ...resolveSceneBackground(books.books, item.place), roleId, bookRevision: books.revision } } : {}) }))) },
      toolForegroundWaitMs: ctx.toolForegroundWaitMs, onToolBackgrounded: () => {
        db.prepare("UPDATE executions SET status='paused',updated_at=? WHERE execution_id=? AND status='running'").run(now(),executionId);
        input.releaseSlot();
      },
      onBackgroundToolSettled:settlement=>ctx.runner.handleBackgroundToolSettled({...settlement,windowId:null}),
      registerBackgroundTool: promise => { background = promise; },
      signal, checkRunning: check, checkDispatch: check, checkStopBoundary: check, emitDelta: () => { }, now: ctx.now,
      ensureTask: () => {
        if (taskId)
          return taskId;
        const task = storage.business.createTask({ roleId, goal: "群聊：" + name, origin: "user", initiatorExecutionId: executionId });
        taskId = task.taskId;
        storage.business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
        ctx.scheduler.grantTaskResources(storage, roleId, taskId);
        return taskId;
      },
      onModelAccepted: a => new MemoryStore(db).recordDeliveries(roleId, executionId, a.memoryReads, now()),
      onWorldbookConsumed: a => recordWorldbookUsage(db, a),
      ...(ctx.onModelCallFinished ? { onModelCallFinished: ctx.onModelCallFinished } : {}),
    }, storage.checkpoint);
    let resume = false, result;
    for (;;) {
      try {
        result = await runner.run({ roleId, executionId, windowId: roomId, messages, taskId, resume });
        break;
      }
      catch (e) {
        if (!(e instanceof ToolBackgroundedError) || !background)
          throw e;
        await background;
        check();
        await input.reclaimSlot();
        check();
        db.prepare("UPDATE executions SET status='running',updated_at=? WHERE execution_id=? AND status='paused'").run(now(),executionId);
        resume = true;
      }
    }
    check();
    if (!result.text.trim())
      throw Error("ROOM_EMPTY_REPLY");
    // 只快照本棒用到的绑定，后台工具恢复或重启补交时仍使用同一份演出。
    const usedSprites = new Set(directives.map(d => d.sprite));
    if (seat.assetId) usedSprites.add(seat.assetId);
    const spritePerformances: Record<string, SpritePerformance> = {};
    for (const item of outfits) {
      for (const sprite of item.sprites) {
        if (sprite.performance && usedSprites.has(sprite.assetId)) spritePerformances[sprite.assetId] = sprite.performance;
      }
    }
    const reply = { text: result.text, directives, seat, spritePerformances, ledger:publicRoomLedger(scene) };
    db.prepare("UPDATE executions SET status='completed',updated_at=?,room_result_json=? WHERE execution_id=?").run(now(), JSON.stringify(reply), executionId);
    success = true;
    return reply;
  }
  finally {
    try {
      if (!success)
        db.prepare("UPDATE executions SET status='failed',updated_at=? WHERE execution_id=? AND status IN ('running','paused')").run(now(), executionId);
      if (taskId)
        storage.business.finishTask({ roleId, taskId, status: success ? "completed" : "failed", endReason: success ? "completed" : "ROOM_ACTOR_FAILED" });
    }
    finally {
      ctx.state.inflightResources.delete(executionId);
      if (taskId)
        ctx.runner.releaseTaskResources(roleId, taskId);
      try {
        await catalog?.close();
      }
      finally {
        lease.release();
      }
    }
  }
}
