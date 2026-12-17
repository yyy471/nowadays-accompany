import { sharedWith, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { ExperienceResolver } from "../memory/experience-resolver.js";
import type { SpritePerformance } from "../../domain/appearance.js";
import { ToolBackgroundedError } from "../../domain/errors.js";
import { randomUUID } from "node:crypto";
import type { ConversationContext } from "./conversation-internal-types.js";
import { TaskLifecycle, type RoomTaskAnchor, type TaskResourceGrants } from "./task-lifecycle.js";
import { EngineeringJobs, engineeringWait } from "../../storage/conversation/engineering-jobs.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { turnCheckpoints, turnHost } from "./turn-host.js";
import { readWebHistoryProjection } from "../../storage/conversation/web-reading.js";
import { findAgentEvidence } from "./conversation-history.js";
import { MemoryStore } from "../../storage/memory/memory-store.js";
import { resolveSceneBackground } from "../../domain/scene-background.js";
import { prepareScenePatchesForTurn, type SceneLedgerPatch } from "../../domain/scene-ledger.js";
import { readStageCardSetFromPayload, resolveActiveStage } from "../../domain/stage-card.js";
import { isRelevantStageEvidence } from "./stage-verification-evidence.js";
import { parseVerifierDecision, stageVerifierSystem } from "./stage-progression-verifier.js";
import { resolveTurnModel } from "./turn-model.js";
import { performanceCatalog } from "../../domain/segment-performance.js";
import { matchWorldbooks } from "../../domain/worldbook.js";
import { turnWorldbook } from "./turn-worldbook.js";
import { readWorldbookRuntime } from "../../storage/role/worldbook-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { loadAgentTools } from "./agent-tools.js";
import { attachToolImages } from "./tool-image-projection.js";
import type { RoomPublicationPort, RoomPublishedSegment, RoomTurn, RoomSeat } from "../../domain/room-turn.js";
import { RoomSegmentStream, type RoomDirective } from "./room-publication.js";
import type { ModelMessage } from "../../domain/model.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { actorScene, castName, namedRoomScene, updateRoomLedger, publicRoomLedger, type RoomLedger } from "./room-ledger.js";
import { playerLineForActor } from "./room-address.js";
import { asksAboutOutcome, startsLaterScene } from "./dialogue-continuity.js";
import type { GoalEvidenceContext } from "../../domain/goal-evidence.js";

export const ROOM_STAGE_HISTORY_LIMIT = 80;

// 房间发言只借用当前任务的资源，续行和投递仍由原房间负责。
interface RoomActorDeps extends Pick<ConversationContext,
  | "appStore" | "appRoot" | "roleAccess" | "now" | "timeZone" | "activity" | "memory" | "adminServices"
  | "bindings" | "modelFactory" | "createTurnEngine" | "maxToolRounds" | "toolForegroundWaitMs" | "onModelCallFinished"> {
  readonly state: Pick<ConversationContext["state"], "inflightResources">;
  readonly scheduler: TaskResourceGrants;
  readonly runner: Pick<ConversationContext["runner"], "handleBackgroundToolSettled" | "afterTaskFinished">;
  readonly prompt: Pick<ConversationContext["prompt"], "autoRecall" | "buildTaskBrief" | "buildSystemPrompt" | "buildOutfitBrief">;
}

export interface RoomActorResult {
  tail?: RoomPublishedSegment[];
  pendingTask?: RoomTaskAnchor;
  ledger?: RoomLedger;
  text: string;
  directives: RoomDirective[];
  spritePerformances?: Record<string, SpritePerformance>;
  seat?: RoomSeat;
}
export interface RoomActorInput {
  publication: RoomPublicationPort;
  pendingTask?: RoomTaskAnchor;
  activePlayerTurnId?: string;
  playerReply?: boolean;
  roomId: string;
  name: string;
  turn: RoomTurn;
  seat: RoomSeat;
  history: RoomTurn[];
  replySource?: RoomTurn;
  signal: AbortSignal;
  releaseSlot(): void;
  reclaimSlot(): Promise<void>;
}
function witnessed(input: RoomActorInput, t: RoomTurn) {
  return t.seq < input.turn.seq && t.status === "completed" && !t.deleted &&
    t.witnesses.includes(input.seat.roleId) && sharedWith(t.witnesses, input.turn.witnesses) &&
    (t.turnId !== input.turn.replyToTurnId || t.revision === (input.turn.replyToRevision ?? 1));
}

function permittedSummary(seat: RoomSeat, turn: RoomTurn) {
  return seat.summary && sharedWith(seat.summaryWitnessIds ?? [], turn.witnesses) ? seat.summary : undefined;
}

function witnessedHistory(input: RoomActorInput) {
  return input.history.filter(t => witnessed(input, t));
}

function replyTarget(input: RoomActorInput) {
  const id = input.turn.replyToTurnId;
  if (!id) return;
  const target = input.history.find(t => t.turnId === id) ?? input.replySource;
  return target?.turnId === id && witnessed(input, target) ? target : undefined;
}

function speakerName(turn: RoomTurn, roleId: string) {
  return castName(turn.before?.cast ?? [], roleId);
}

function recipientNames(turn: RoomTurn): string[] {
  return (turn.addressedTo ?? []).flatMap(id => speakerName(turn, id) ?? []);
}

function sourceName(t: RoomTurn) {
  return t.speakerRoleId ? speakerName(t, t.speakerRoleId) ?? t.name : t.kind === "user" ? "玩家" : "旁白";
}

function describeTurn(t: RoomTurn, maxChars: number) {
  const scene = (t.afterLedger ?? t.before?.ledger)?.timeAndScene;
  const text = roomRoleText(t.content, t);
  return {
    sequence: t.seq, speaker: sourceName(t), kind: t.kind, addressedTo: recipientNames(t),
    present: t.witnesses.flatMap(id => speakerName(t, id) ?? []), witnessCount: t.witnesses.length,
    createdAt: t.createdAt, storyTime: scene?.storyTime || undefined, location: scene?.location || undefined,
    text: text.length > maxChars ? text.slice(0, maxChars / 2) + "［中段省略］" + text.slice(-maxChars / 2) : text,
  };
}

export function historyLabel(t: RoomTurn) {
  const names = recipientNames(t);
  return sourceName(t) + (names.length ? " 对 " + names.join("、") : "");
}

/** 只剥离开头回显的本棒身份标记，正文中的方括号、引文和其他文字保留。 */
function roomRoleText(text: string, turn: RoomTurn) {
  if (!turn.speakerRoleId) return text;
  const prefix = /^\s*(?:\[第\d+棒\][ \t]*)?\[(?:接续原话·)?([^\]\r\n]+)\]\s*/u.exec(text);
  if (!prefix) return text;
  const audience = recipientNames(turn).join("、") || "在场众人";
  const matches = [sourceName(turn), turn.name].some(name => prefix[1] === name || prefix[1] === name + " 对 " + audience);
  return matches ? text.slice(prefix[0].length) : text;
}

export interface RoomReplyAnchor {
  turnId: string;
  revision: number;
  sequence: number;
  speaker: string;
  recipients: readonly string[];
  inVisibleHistory: boolean;
  quotedText?: string;
}

export interface RoomHistoryProjection {
  committed: ModelMessage[];
  anchor?: RoomReplyAnchor;
  currentRequest?: ModelMessage;
}

function boundedQuote(t: RoomTurn) {
  const chars = Array.from(roomRoleText(t.content, t));
  return chars.length <= 600 ? chars.join("") : chars.slice(0, 296).join("") + "［中段省略］" + chars.slice(-296).join("");
}

/** 先核实见证与版本。已提交正文只依赖发言快照，本棒变化只进入来源标记和尾部。 */
export function projectRoomHistory(input: RoomActorInput, limit: number): RoomHistoryProjection {
  const { seat, turn } = input;
  const target = replyTarget(input);
  const visible = witnessedHistory(input).filter(t => t.seq > (seat.summarizedThrough ?? 0));
  const recent = visible.slice(Math.max(0, visible.length - Math.max(0, limit)));
  const latest = recent.at(-1);
  // 最新玩家请求的归属独立于导演选中的目标，改接早先发言时也不移动协议断点。
  const current = latest?.kind === "user" && (latest.seq === turn.seq - 1 || latest.turnId === input.activePlayerTurnId)
    ? latest : undefined;
  const committed: ModelMessage[] = [];
  let currentRequest: ModelMessage | undefined;
  for (const t of recent) {
    const own = t.speakerRoleId === seat.roleId;
    const message: ModelMessage = {
      role: own ? "assistant" : "user",
      content: (own ? "" : "[第" + t.seq + "棒] [" + historyLabel(t) + "] ") + roomRoleText(t.content, t),
      source: { roomTurnId: t.turnId, sentAt: t.createdAt, ...(t === target && { replyTarget: true }),
        ...(t === current && { currentUserRequest: true }) },
    };
    if (t === current) currentRequest = message;
    else committed.push(message);
  }
  if (!currentRequest) {
    const actor = speakerName(turn, seat.roleId) ?? seat.name;
    const audience = recipientNames(turn).join("、") || "在场众人";
    currentRequest = { role: "user", content: "【群聊调度】轮到" + actor + "对" + audience + "回应。",
      source: { currentAppRequest: true } };
  }
  if (!target) return { committed, currentRequest };
  const inVisibleHistory = recent.includes(target);
  return { committed, currentRequest, anchor: {
    turnId: target.turnId, revision: target.revision, sequence: target.seq, speaker: sourceName(target),
    recipients: recipientNames(target), inVisibleHistory,
    ...(!inVisibleHistory && { quotedText: boundedQuote(target) }),
  } };
}

export function roomReplyHint(anchor: RoomReplyAnchor | undefined): string {
  if (!anchor) return "";
  const audience = anchor.recipients.length ? " 对 " + anchor.recipients.join("、") : "";
  const quote = anchor.quotedText === undefined ? "" : "本席当时听到的原话：" + JSON.stringify(anchor.quotedText) + "。";
  return "接续第" + anchor.sequence + "棒 [" + anchor.speaker + audience + "]。" + quote +
    "结合其后的变化，把话说给本棒受话人。";
}

const roomRoleInstructions = [
  "【群聊现场】方括号内是每条原话的说话人和受话人。玩家才是角色设定里的用户，其他人各有身份，旁白只提供场景。不要在正文抄写方括号标签或席位编号。",
  "只演自己。沿用本人惯用的措辞、叙述视角和节奏，按与受话人的关系选择称呼、距离和行动。别借用上个人的口吻，也别替玩家或同伴说话、决定、行动或补写反应。",
  "只凭亲历、已知设定与当下可见可闻的线索回应。转述和心声不能当作亲见或公认事实。私下经历可以改变你的选择，勿擅自公开私聊内容或默认旁人知情。",
  "接住眼前还悬着的事。被直接问到时，用自己的话回应，让对方听到你的意思。若设定或处境要求沉默，可只用动作。已经有人回答的部分不必复述，需要对方作决定时留给对方。",
].join("\n");

export async function enrichRoomActor(input: RoomActorInput, access: ConversationContext["roleAccess"], model: (system: string, content: string) => Promise<string>) {
  const { seat, turn } = input;
  const history = witnessedHistory(input);
  const actor = speakerName(turn, seat.roleId) ?? seat.name;
  const review = async (system: string, data: object) => {
    try {
      return await model(system, JSON.stringify(data));
    } catch {
      input.signal.throwIfAborted();
      // 辅助请求失败时保留原阶段和摘要进度，本棒仍可正常发言。
      return "";
    }
  };
  const role = access.withStore(seat.roleId, s => s.business.getRole(seat.roleId));
  const set = readStageCardSetFromPayload(role.definition.payload);
  const stage = set && resolveActiveStage(set, { currentStageId: seat.stageId ?? null });
  if (stage?.transitions.length && !seat.stageLocked && set) {
    const current = history.filter(t => t.seq > (seat.enteredAfter ?? 0)).slice(-ROOM_STAGE_HISTORY_LIMIT);
    const recent = current.slice(-12);
    const targets = new Set(stage.transitions.filter(rule => recent.some(t => isRelevantStageEvidence(t.content, rule)))
      .map(rule => rule.toStageId));
    const rules = stage.transitions.map((rule, i) => ({ ...rule, ruleId: "rule-" + (i + 1),
      targetTitle: set.stages.find(s => s.stageId === rule.toStageId)?.title ?? rule.toStageId }))
      .filter(rule => targets.has(rule.toStageId));
    if (rules.length) {
      // 累计事件可能被其他人多轮对话隔开。带回近期之前的相关原话，摘要和导演意图均不作证据。
      const earlier = current.slice(0, -12).filter(t => rules.some(rule => isRelevantStageEvidence(t.content, rule) ||
        rule.exclude && isRelevantStageEvidence(t.content, { ...rule, trigger: rule.exclude }))).slice(-8);
      const evidence = [...earlier, ...recent];
      const system = [
        stageVerifierSystem,
        "只复核 actor 本人的群聊阶段。按 JSON 的 sequence、speaker、addressedTo、present 核对当事人、受话人与在场者。",
        "玩家仅指 kind=user。分清谁对谁做了什么，旁人受到的照顾、表白、承诺等不能算给本人。已有身份不能代替新发生的经历。独处条件须核对当时的在场名单。",
      ].join("\n");
      const raw = await review(system, {
        actor, currentStage: stage.title, rules, evidence: evidence.map(t => describeTurn(t, 1600)),
      });
      const verdict = parseVerifierDecision(raw, rules, new Map(evidence.map(t => [t.seq, t.turnId])), seat.enteredAfter);
      if (verdict?.approved) {
        const rule = rules.find(r => r.ruleId === verdict.ruleId)!;
        const cited = evidence.filter(t => verdict.evidenceMessageIds.includes(t.turnId));
        const needsPlayer = /玩家|用户|主角|\b(?:user|player)\b/iu.test(rule.trigger);
        if ((!needsPlayer || cited.some(t => t.kind === "user")) &&
            cited.some(t => recent.includes(t)) &&
            access.withStore(seat.roleId, s => s.business.getRole(seat.roleId).definitionRevision) === role.definitionRevision) {
          seat.stageId = rule.toStageId;
          seat.enteredAfter = turn.seq - 1;
        }
      }
    }
  }
  const unsummarized = history.filter(t => t.seq > (seat.summarizedThrough ?? 0));
  if (unsummarized.length >= 80) {
    const older = unsummarized.slice(0, 60);
    const summary = await review(
      "更新 actor 亲历的简短摘要。保留谁对谁说过什么、时间顺序、自己的意图和改主意的缘由、关系变化和未决事项。分清谁提议、谁实际同意了哪些条件、哪些已兑现或撤回。区分转述与亲见，勿猜测他人心意。",
      { actor, previous: permittedSummary(seat, turn) ?? "", turns: older.map(t => describeTurn(t, 600)) },
    );
    if (summary.trim()) {
      seat.summaryWitnessIds = turn.witnesses.filter(id => older.every(t => t.witnesses.includes(id)));
      seat.summary = summary;
      seat.summarizedThrough = older.at(-1)!.seq;
    }
  }
}
// 图节点的来源标识用于工具上下文，角色库中的窗口外键始终为空。
class RoomActorStore extends ConversationStore {
  override appendStreamEvent(input: Parameters<ConversationStore['appendStreamEvent']>[0]) {
    return super.appendStreamEvent({ ...input, windowId: null });
  }
}
export async function runRoomActor(ctx: RoomActorDeps, input: RoomActorInput): Promise<RoomActorResult> {
  const { roomId, name, turn, seat, signal } = input;
  const history = witnessedHistory(input);
  const roleId = seat.roleId, executionId = randomUUID();
  const lease = ctx.roleAccess.borrow(roleId), storage = lease.storage, db = storage.business.db;
  let catalog: Awaited<ReturnType<typeof loadAgentTools>> | undefined;
  const lifecycle = new TaskLifecycle(storage, roleId);
  let taskId: string | null = input.pendingTask?.taskId ?? null, success = false;
  let started = false;
  const now = () => ctx.now().toISOString();
  function check() {
    signal.throwIfAborted();
    if (ctx.activity && !ctx.activity.canStart(roleId))
      throw Error("ROOM_ROLE_STOPPED");
  }
  try {
    check();
    const binding = (taskId && ctx.bindings.resolveChatForTask(roleId, taskId)) || ctx.bindings.resolveChat(roleId);
    const store = new RoomActorStore(db, roleId, ctx.timeZone);
    const role = store.getRoleContext();
    db.transaction(() => {
      db.prepare(`INSERT INTO executions(execution_id,role_id,window_id,trigger_type,status,state_version_loaded,created_at,updated_at,
        room_id,room_turn_id,room_turn_revision) VALUES(?,?,NULL,?,'running',?,?,?,?,?,?)`)
        .run(executionId, roleId, taskId && !input.playerReply ? "tool_result" : "user_message",
          role.stateVersion, now(), now(), roomId, turn.turnId, turn.revision);
      if (input.pendingTask) lifecycle.attachRoomTask(input.pendingTask, executionId, input.playerReply === true);
    })();
    started = true;
    ctx.state.inflightResources.set(executionId, { roleId, resourceId: binding.resourceId });
    const continuationResourceIds = taskId ? ctx.scheduler.grantTaskResources(storage, roleId, taskId) : [];
    const receipts = taskId ? new EngineeringJobs(db).receipts(taskId, executionId) : [];
    const clock = turn.before?.ledger?.timeAndScene;
    const listeners: ExperienceAudience = { actorId: roleId, scope: {kind: "room", roomId, revision: turn.revision},
      ...(clock?.clockMode === "story" && {storyTime: clock.storyTime}),
      presentIds: [...turn.witnesses, "player"], recipientIds: turn.addressedTo ?? [] };
    const visibility = new ExperienceResolver(db, roleId, listeners);
    catalog = await loadAgentTools({ roleId, taskId, audience: listeners, continuationResourceIds, appStore: ctx.appStore, roleAccess: ctx.roleAccess, memory: ctx.memory,
      appRoot: ctx.appRoot, workspaceDir: storage.paths.workspaceDir, admin: ctx.adminServices });
    // 群聊只提交房间账本和席位私有记录，不向演员承诺会提交全局状态补丁。
    const { skillBriefs, warnings } = catalog;
    const tools = catalog.tools.filter(tool => tool.name !== "state_update");
    check();
    const target = replyTarget(input);
    const projection = projectRoomHistory(input, ROOM_STAGE_HISTORY_LIMIT);
    const recipients = recipientNames(turn);
    const audience = recipients.join("、") || "在场众人";
    const actor = speakerName(turn, roleId) ?? seat.name;
    const others = turn.witnesses.filter(id => id !== roleId).flatMap(id => speakerName(turn, id) ?? []);
    const recentReplies = history.filter(t => t.speakerRoleId === roleId).slice(-4).map(t => roomRoleText(t.content, t));
    // 只考虑自己在场、尚未回应的玩家发言。其他席位转述的要求不当成对自己说的话。
    const exchange = input.activePlayerTurnId &&
      history.slice().reverse().find(t => t.kind === "user" || t.speakerRoleId === roleId);
    const roomPlayerLine = exchange && exchange.kind === "user" && exchange.turnId === input.activePlayerTurnId
      ? playerLineForActor(exchange.content, exchange.before?.cast ?? [], roleId) : undefined;
    const laterScene = !!roomPlayerLine && (!!exchange && exchange.boundary?.sourceTurnId === exchange.turnId ||
      startsLaterScene([{ content: roomPlayerLine }]));
    // 定向接续可能隔了数棒，召回与世界书同时使用原话和近况。
    const queryTurns = history.slice(-3).filter(t => t !== target);
    if (target) queryTurns.unshift(target);
    const query = queryTurns.map(t => historyLabel(t) + "：" + t.content).join("\n");
    const recall = await ctx.prompt.autoRecall(roleId, executionId, [], [], query, clock?.clockMode === "story", input.signal, ctx.now(), listeners);
    check();
    const books = readWorldbookRuntime(db, roleId);
    const clues = history.slice(-6);
    if (target && !clues.includes(target)) clues.unshift(target);
    const worldbook = matchWorldbooks(books, clues.map(t => ({ text: t.content })));
    const preset = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getVersionConfig(null));
    // 私聊中形成的自由文本状态不能随换场进入公开发言模型。
    const roleState = { outfitId: seat.outfitId ?? null };
    const outfits = new AppearanceStore(db, roleId).listOutfits();
    const outfit = outfits.find(o => o.outfitId === seat.outfitId);
    const sprites = outfit?.sprites ?? [];
    const directives: RoomDirective[] = [];
    const bindings: Record<string, SpritePerformance> = {};
    for (const item of outfits) for (const sprite of item.sprites)
      if (sprite.performance) bindings[sprite.assetId] = sprite.performance;
    const stream = new RoomSegmentStream(roomId, turn, directives, bindings, text => roomRoleText(text, turn), input.publication);
    let holdOutput = false;
    const patches: SceneLedgerPatch[] = [];
    const locationTracking = preset.enabledBuiltinGroups.has("time_and_scene");
    const cast = turn.before?.cast ?? [seat];
    let scene = actorScene(turn.before?.ledger, seat, cast, { boundary: turn.before?.boundary });
    const place = turn.before?.background;
    const booksForTurn = turnWorldbook(db, roleId, executionId, books);
    const buildPrompt = () => {
      holdOutput = lifecycle.holdsOutput(taskId);
      const taskBrief = ctx.prompt.buildTaskBrief(storage, roleId, taskId, executionId);
      const prompt = ctx.prompt.buildSystemPrompt({
        roleContext: { ...role, state: roleState }, ...visibility.prompt(recall, now()),
        recallWarning: recall.warning, skillBriefs, warnings, tools,
        pendingMessages: [], taskBrief, continuation: input.pendingTask && taskBrief ? taskBrief : null,
        autonomy: null, segmentHalt: null, dialogueMode: "story", replyChannel: "scene", groupChat: true, recentReplies,
        ...(roomPlayerLine ? { roomPlayerLine, laterScene } : {}),
        sceneLedger: { enabled: preset.hasAnySceneFeatureForGuardrails, state: namedRoomScene(scene, cast) },
        dialoguePreset: preset, activeStageId: seat.stageId ?? null, outfitBrief: ctx.prompt.buildOutfitBrief(storage, roleId, roleState),
        inlinePerformance: { sprites, voiceEmotion: true },
      });
      prompt.sessionStable = (prompt.sessionStable ?? "") + "\n" + roomRoleInstructions;
      if (!taskBrief && !input.pendingTask) {
        // 调度和阶段复核仍需稳定的席位标识，正文里不应拿标识称呼在场的人。
        prompt.requiredFooter = (prompt.requiredFooter ?? "") +
          "方括号里的“玩家”“用户”是发言标识，别当人名写进台词或旁白。用在场人知道的称呼，没交代就用“你”或略去。别凭空安个职务。";
      }
      if (preset.hasAnyWritableSceneOutput) {
        prompt.sessionStable += "\n群聊场景只共享公开的时空、位置和外在表现。别改写其他席位。自己的情绪、潜台词、目标、人物档案、关系和便签只供自己下次接续。";
      }
      if (locationTracking) {
        prompt.sessionStable += "\n实际抵达时，在该句前标 [[nd:place=标准地点名;area=细部;category=cafe]]。area 可省，category 取 indoor/street/outdoor/cafe/neutral。提及或在途不换场。";
      }
      const context = [
        "房间：" + name + "。本棒发言人：" + actor + "。本棒受话人：" + audience + "。",
        place && !scene.timeAndScene.location ? "可见背景：" + [place.location, place.subLocation].filter(Boolean).join("·") + "。" : "",
        others.length ? "另有" + others.join("、") + "在场。即便只对玩家说话，也按设定中有人在场时的分寸，独处限定的称呼和举止不要带到人前。" : "",
        roomReplyHint(projection.anchor),
        turn.beatIntent ? "场控建议（只供参考，人物设定和亲历事实优先）：" + turn.beatIntent : "",
      ];
      prompt.turnRequired = [prompt.turnRequired, ...context].filter(Boolean).join("\n");
      if (receipts.length) prompt.turnRequired += "\n原任务的工程回执。核实结果后再交付，不得自动重派结果未知的工程。\n" + JSON.stringify(receipts);
      const summary = permittedSummary(seat, turn);
      if (summary) prompt.cycleStable = "【本人在此房间的早前亲历摘要】\n" + summary;
      prompt.worldbook = worldbook;
      prompt.worldbookAccess = booksForTurn.access;
      return prompt;
    };
    const messages = [...projection.committed];
    if (projection.currentRequest) messages.push(projection.currentRequest);
    let background: Promise<void> | null = null;
    const runner = ctx.createTurnEngine({ ...turnHost(store, storage.business, storage.paths), tools, maxToolRounds: ctx.maxToolRounds,
      resolveModel: () => resolveTurnModel(ctx, roleId, binding),
      prepareModelMessages: (messages, options) =>
        attachToolImages(storage, executionId, visibility.projectMessages(messages, now()), options?.visionSupported !== false),
      // 仅恢复同一群聊委托已保存的工具回执，不能把任何私聊正文带到房间。
      selectEvidence: context => input.pendingTask && context.initialRound ? findAgentEvidence(
        db, { roleId, windowId: roomId, taskId: input.pendingTask.taskId, scope: "window" },
        "", context.messages, true, readWebHistoryProjection,
      ).filter(message => message.role === "tool" && message.source?.scope === "task") : [],
      ...(preset.sampling ? { sampling: preset.sampling } : {}),
      inlineSceneTags: { onPatches: items => { if (preset.hasAnyWritableSceneOutput) patches.push(...items); } },
      systemPrompt: buildPrompt, inlinePerformanceTags: {
        ...performanceCatalog(sprites, outfits), scenePlaces: locationTracking, initialOutfitId: seat.outfitId ?? null,
        onDirectives: (items, offset) => directives.push(...items.map(item => ({ ...item, offset: item.offset + offset,
          ...(item.outfit ? { homeAssetId: outfits.find(o => o.outfitId === item.outfit)?.home?.assetId ?? '' } : {}),
          ...(item.place ? { background: { ...resolveSceneBackground(books.books, item.place), roleId, bookRevision: books.revision } } : {}) }))) },
      toolForegroundWaitMs: ctx.toolForegroundWaitMs, onToolBackgrounded: () => {
        db.prepare("UPDATE executions SET status='paused',updated_at=? WHERE execution_id=? AND status='running'").run(now(),executionId);
        input.releaseSlot();
      },
      onBackgroundToolSettled:settlement=>ctx.runner.handleBackgroundToolSettled({...settlement,windowId:null}),
      registerBackgroundTool: promise => { background = promise; },
      signal, checkRunning: check, checkDispatch: check, checkStopBoundary: check, now: ctx.now,
      emitDelta: chunk => { if (!holdOutput) stream.append(chunk); },
      onTrailingControlBlock: () => { if (!holdOutput) stream.settleBeforeControlBlock(); },
      ensureTask: () => {
        if (taskId)
          return taskId;
        taskId = lifecycle.initiate(ctx.scheduler, executionId, ("群聊：" + name + "\n" + (target?.content ?? "")).slice(0, 500));
        return taskId;
      },
      onModelAccepted: a => new MemoryStore(db).recordDeliveries(roleId, executionId, a.memoryReads, now()),
      onWorldbookConsumed: booksForTurn.accept,
      ...(ctx.onModelCallFinished ? { onModelCallFinished: ctx.onModelCallFinished } : {}),
    }, turnCheckpoints(storage.checkpoint));
    let resume = false, result;
    for (;;) {
      try {
        result = await runner.run({ roleId, executionId, windowId: roomId, messages, taskId, resume });
        break;
      }
      catch (e) {
        await stream.drain();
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
    await stream.drain();
    check();
    const resolution = lifecycle.resolve(result, !!input.pendingTask && !input.playerReply);
    const decision = resolution?.decision ?? null;
    let text = resolution?.notice ?? roomRoleText(result.text, turn);
    const deferred = decision?.action.kind === "continue" ||
      (decision?.action.kind === "pause" && decision.action.waitReason === engineeringWait);
    if (!text.trim()) throw Error("ROOM_EMPTY_REPLY");
    const final = deferred ? undefined : stream.finish(text, !!resolution?.notice);
    if (final) text = final.text;
    check();
    if (resolution?.notice) {
      directives.length = 0;
    } else {
      const prefixLength = result.text.length - roomRoleText(result.text, turn).length;
      if (prefixLength) {
        for (const directive of directives) directive.offset = Math.max(0, directive.offset - prefixLength);
      }
      // 只有后面确实跟着可见句段的地点才会切换背景。先合并该棒所有增量，防止晚到的地点抹掉新站位。
      const endOffset = text.trimEnd().length;
      const arrival = directives.slice().reverse().find(item => item.background && item.offset < endOffset)?.background;
      if (arrival) patches.push({ timeAndScene: {
        location: arrival.location, subLocation: arrival.subLocation, backgroundCategory: arrival.fallbackCategory ?? "neutral",
      } });
      let goalEvidence: GoalEvidenceContext | undefined;
      if (preset.guardrailsEnabled && preset.guardrailRules.antiOmniscience &&
          preset.enabledBuiltinGroups.has("goals") && !input.pendingTask && !taskId) {
        // 只取本席刚听到的发言。对其他席说的话、导演安排和私聊均不能代替玩家应允。
        goalEvidence = {
          checkProgress: laterScene || asksAboutOutcome(roomPlayerLine ?? ""),
          lines: [
            ...(roomPlayerLine && exchange ? [{ source: "user" as const, sequence: exchange.seq, text: roomPlayerLine }] : []),
            ...history.slice(-12).filter(t => t.speakerRoleId && t.speakerRoleId !== roleId &&
                t.seq > (exchange ? exchange.seq : turn.seq))
              .map(t => ({ source: "peer" as const, sequence: t.seq, text: roomRoleText(t.content, t) })),
            { source: "self", sequence: turn.seq, text },
          ],
        };
      }
      for (const { patch, goalTurn } of prepareScenePatchesForTurn(scene, patches)) {
        scene = updateRoomLedger(scene, patch, seat, cast, { allowedBuiltinGroups: preset.enabledBuiltinGroups, goalTurn, ...(goalEvidence ? { goalEvidence } : {}) });
      }
    }
    // 只快照本棒用到的绑定，后台工具恢复或重启补交时仍使用同一份演出。
    const usedSprites = new Set(directives.map(d => d.sprite));
    if (seat.assetId) usedSprites.add(seat.assetId);
    const spritePerformances: Record<string, SpritePerformance> = {};
    for (const [assetId, performance] of Object.entries(bindings))
      if (usedSprites.has(assetId)) spritePerformances[assetId] = performance;
    const reply: RoomActorResult = { text, directives, seat, spritePerformances, ledger:publicRoomLedger(scene),
      ...(final && { tail: final.tail }) };
    if (deferred && decision) {
      reply.pendingTask = { taskId: decision.taskId, executionId, roleId, roomId, turnId: turn.turnId, revision: turn.revision };
    }
    const finished = db.transaction(() => {
      if (!db.prepare(`UPDATE executions SET status='completed',updated_at=?,room_result_json=?,task_decision_json=?
          WHERE execution_id=? AND status='running'`)
          .run(now(), JSON.stringify(reply), decision ? JSON.stringify(decision) : null, executionId).changes) {
        throw new Error("ROOM_EXECUTION_SUPERSEDED");
      }
      if (decision) return lifecycle.apply(decision, executionId, now());
    })();
    success = true;
    if (finished) ctx.runner.afterTaskFinished(roleId, finished);
    return reply;
  }
  finally {
    try {
      if (!success && started) {
        db.prepare("UPDATE executions SET status='failed',updated_at=? WHERE execution_id=? AND status IN ('running','paused')").run(now(), executionId);
        if (taskId) {
          const finished = lifecycle.apply({ taskId, action: { kind: "finish", status: "failed", endReason: "ROOM_ACTOR_FAILED" } }, executionId, now());
          if (finished) ctx.runner.afterTaskFinished(roleId, finished);
        }
      }
    }
    finally {
      ctx.state.inflightResources.delete(executionId);
      try {
        await catalog?.close();
      }
      finally {
        lease.release();
      }
    }
  }
}
