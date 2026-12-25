import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { sharedWith, type ExperienceAudience } from "../../domain/experience-visibility.js";
import { BehaviorContextFactory } from "../memory/behavior-context-factory.js";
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
import type { StageProgressionVerifier } from "./stage-progression-verifier.js";
import { minimumStageEvents } from "../../domain/stage-evidence-contract.js";
import type { StageEvidenceMessage } from "./roleplay/stages/evidence.js";
import { permitsSeatEvidence, stageRules } from "./roleplay/stages/evidence-policy.js";
import type { RoomStagePolicyState } from "../../domain/stage-evidence-scope.js";
import { resolveTurnModel } from "./turn-model.js";
import { performanceCatalog } from "../../domain/segment-performance.js";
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
import { roomOwnSpeech } from "../../domain/room-interaction.js";
import { playerLineForActor } from "./room-address.js";
import { asksAboutOutcome, startsLaterScene } from "./dialogue-continuity.js";
import type { GoalEvidenceContext } from "../../domain/goal-evidence.js";
import { appendTurnBlock } from "./roleplay/context/context-assembler.js";

export const ROOM_STAGE_HISTORY_LIMIT = 80;

// 房间发言只借用当前任务的资源，续行和投递仍由原房间负责。
interface RoomActorDeps extends Pick<ConversationContext,
  | "appStore" | "appRoot" | "roleAccess" | "now" | "timeZone" | "activity" | "memory" | "adminServices" | "outbound"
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
  stagePolicy?: RoomStagePolicyState;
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

function describeTurn(t: RoomTurn, radius: number) {
  const scene = (t.afterLedger ?? t.before?.ledger)?.timeAndScene;
  const content = roomRoleText(t.content, t);
  const visibleRanges = content.length > radius * 2
    ? [[0, radius], [content.length - radius, content.length]] as const : undefined;
  const text = visibleRanges?.map(([start, end]) => content.slice(start, end)).join("［中段省略］") ?? content;
  return { content, visibleRanges, excerpt: {
    sequence: t.seq, speaker: sourceName(t), kind: t.kind, addressedTo: recipientNames(t),
    present: t.witnesses.flatMap(id => speakerName(t, id) ?? []), witnessCount: t.witnesses.length,
    createdAt: t.createdAt, storyTime: scene?.storyTime || undefined, location: scene?.location || undefined,
    text,
  } };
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
  ownAddresses?: string;
  anchor?: RoomReplyAnchor;
  currentRequest?: ModelMessage;
}

function boundedQuote(t: RoomTurn) {
  const chars = Array.from(roomRoleText(t.content, t));
  return chars.length <= 600 ? chars.join("") : chars.slice(0, 296).join("") + "［中段省略］" + chars.slice(-296).join("");
}

export function isRoomSummaryHiddenByWitness(seat: Pick<RoomSeat, "summary" | "summaryWitnessIds">, turn: Pick<RoomTurn, "witnesses">): boolean {
  return Boolean(
    seat.summary &&
    seat.summaryWitnessIds?.length &&
    !sharedWith(seat.summaryWitnessIds, turn.witnesses),
  );
}

/** 先核实见证与版本。已提交正文只依赖发言快照，本棒变化只进入来源标记和尾部。 */
export function projectRoomHistory(input: RoomActorInput, limit: number): RoomHistoryProjection {
  const { seat, turn } = input;
  const target = replyTarget(input);
  // 仅当存在摘要且记录了见证范围、因成员重入场导致当前在场者无权查看该摘要时，才取消 summarizedThrough 截断以回填共同见证的合法原文。
  const cutoff = isRoomSummaryHiddenByWitness(seat, turn) ? 0 : (seat.summarizedThrough ?? 0);
  const visible = witnessedHistory(input).filter(t => t.seq > cutoff);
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
  // 本人的 assistant 正文保持原样。只有多人现场才需在尾部恢复旧话的受话人，接续目标已有单独标记。
  const addressed = turn.witnesses.length > 1 ? recent.filter(t => t !== target && t.speakerRoleId === seat.roleId &&
    t.addressedTo?.length && recipientNames(t).length === t.addressedTo.length).slice(-4).map(t => {
    const speech = t.segments.length ? roomOwnSpeech(t) : roomRoleText(t.content, t);
    return { 棒次: t.seq, 当时说给: recipientNames(t), ...(speech && { 原话节选: boundedDialogueExcerpt(speech, 64) }) };
  }) : [];
  // 连续对同一个人说话时只标出对象，不反复加强旧态度。多人交替时才需用短引文消歧。
  const same = addressed.length && addressed.every(row =>
    JSON.stringify(row.当时说给) === JSON.stringify(addressed[0]!.当时说给));
  const ownAddresses = same
    ? JSON.stringify({ 棒次: addressed.map(row => row.棒次), 当时说给: addressed[0]!.当时说给 })
    : JSON.stringify(addressed);
  const result = { committed, currentRequest, ...(addressed.length && { ownAddresses }) };
  if (!target) return result;
  const inVisibleHistory = recent.includes(target);
  return { ...result, anchor: {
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

export async function enrichRoomActor(input: RoomActorInput, access: ConversationContext["roleAccess"],
    model: (system: string, content: string) => Promise<string>, verifier: Pick<StageProgressionVerifier, "reviewSeatEvidence">) {
  const { seat, turn } = input;
  const history = witnessedHistory(input);
  const actor = speakerName(turn, seat.roleId) ?? seat.name;
  const review = async (system: string, data: object): Promise<{ text: string; contextExceeded: boolean }> => {
    try {
      return { text: await model(system, JSON.stringify(data)), contextExceeded: false };
    } catch (error) {
      input.signal.throwIfAborted();
      const code = error instanceof Error && "code" in error ? String(error.code) : error instanceof Error ? error.name : "MODEL_ERROR";
      // 辅助请求失败时记录清晰诊断并保留原阶段和摘要进度，本棒仍可正常发言。
      console.warn("ROOM_ENRICH_REVIEW_FAILED", seat.roleId, code);
      return { text: "", contextExceeded: code === "ROOM_MODEL_CONTEXT_EXCEEDED" };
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
    const alternatives = stageRules({ roleId: seat.roleId, target: "room", seatRoleId: seat.roleId, roomId: input.roomId,
      currentStageId: stage.stageId, cardRevision: role.definitionRevision,
      stageEntryId: [input.roomId, seat.roleId, seat.enteredAfter ?? 0].join("/"),
      policy: input.stagePolicy?.policy ?? "isolated", policyRevision: input.stagePolicy?.revision ?? 0 }, stage, set.stages);
    const rules = alternatives.filter(rule => targets.has(rule.toStageId));
    if (rules.length) {
      // 累计事件可能被其他人多轮对话隔开。带回近期之前的相关原话，摘要和导演意图均不作证据。
      const earlier = current.slice(0, -12).filter(t => rules.some(rule => isRelevantStageEvidence(t.content, rule) ||
        rule.exclude && isRelevantStageEvidence(t.content, { ...rule, trigger: rule.exclude }))).slice(-Math.max(8, ...rules.map(r => minimumStageEvents(r) * 2)));
      const bySequence = new Map<number, RoomTurn>();
      const messages: StageEvidenceMessage[] = [];
      const evidence = [...earlier, ...recent].map(t => {
        const { content, visibleRanges, excerpt: { text, ...meta } } = describeTurn(t, 800);
        const contextOnly = t.kind !== "user" && (t.kind !== "role" || t.speakerRoleId !== seat.roleId);
        if (!contextOnly) {
          bySequence.set(t.seq, t);
          messages.push({ message_id: t.turnId, sequence: t.seq, content, status: t.status, created_at: t.createdAt,
            sender: t.kind === "user" ? "user" : "assistant", channel: "scene", round_key: t.replyToTurnId ?? t.turnId,
            ...(visibleRanges && { visibleRanges }) });
        }
        return { ...meta, content: text, ...(contextOnly && { contextOnly }) };
      });
      const entered = seat.enteredAfter;
      const stageId = seat.stageId;
      const freshAfterSequence = recent[0]!.seq - 1;
      if (messages.some(m => m.sequence > freshAfterSequence)) {
        const content = JSON.stringify({ actor, currentStage: stage.title, rules, freshAfterSequence, evidence });
        const verdict = await verifier.reviewSeatEvidence(seat.roleId, content, {
          roleName: actor, rules, alternatives, messages, anchorSequence: recent.at(-1)!.seq,
          stageEnteredAfterSequence: entered ?? 0, freshAfterSequence, receipts: [],
          permitsEvidence: (rule, item, span) => permitsSeatEvidence(rule, bySequence.get(item.sequence)!, seat.roleId, span),
        }, input.signal).catch(() => null);
        input.signal.throwIfAborted();
        const rule = verdict?.approved && rules.find(r => r.ruleId === verdict.ruleId);
        if (rule && !seat.stageLocked && seat.stageId === stageId && seat.enteredAfter === entered &&
            access.withStore(seat.roleId, s => s.business.getRole(seat.roleId).definitionRevision) === role.definitionRevision) {
          seat.stageId = rule.toStageId;
          seat.enteredAfter = turn.seq - 1;
        }
      }
    }
  }
  // 与投影层保持一致的可见性口径：摘要因见证范围隐藏时从共同历史起点重算，避免丢弃早期共同记忆。
  const summaryCutoff = isRoomSummaryHiddenByWitness(seat, turn) ? 0 : (seat.summarizedThrough ?? 0);
  const unsummarized = history.filter(t => t.seq > summaryCutoff);
  if (unsummarized.length >= 80) {
    // 遇到小上下文模型触发 ROOM_MODEL_CONTEXT_EXCEEDED 时自适应缩批重试，确保摘要游标可稳步推进。
    const summarySystem = "更新 actor 亲历的简短摘要。保留谁对谁说过什么、时间顺序、自己的意图和改主意的缘由、关系变化和未决事项。分清谁提议、谁实际同意了哪些条件、哪些已兑现或撤回。区分转述与亲见，勿猜测他人心意。";
    const previous = permittedSummary(seat, turn) ?? "";
    const candidate = unsummarized.slice(0, 60);
    for (const [maxBatchChars, excerptRadius] of [[12_000, 240], [5_000, 160], [2_400, 100]] as const) {
      const older: RoomTurn[] = [];
      const olderExcerpts: Array<ReturnType<typeof describeTurn>["excerpt"]> = [];
      let batchChars = 0;
      for (const item of candidate) {
        const ex = describeTurn(item, excerptRadius).excerpt;
        const cost = JSON.stringify(ex).length + 2;
        if (older.length >= 4 && batchChars + cost > maxBatchChars) break;
        older.push(item);
        olderExcerpts.push(ex);
        batchChars += cost;
      }
      if (!older.length) break;
      const outcome = await review(summarySystem, { actor, previous, turns: olderExcerpts });
      if (outcome.text.trim()) {
        seat.summaryWitnessIds = turn.witnesses.filter(id => older.every(t => t.witnesses.includes(id)));
        seat.summary = outcome.text;
        seat.summarizedThrough = older.at(-1)!.seq;
        break;
      }
      if (!outcome.contextExceeded) break;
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
    const userProfile = ctx.roleAccess.userProfile(roleId, role.definitionPayload.userCallName);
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
    catalog = await loadAgentTools({ roleId, taskId, audience: listeners, continuationResourceIds, appStore: ctx.appStore, roleAccess: ctx.roleAccess, memory: ctx.memory,
      appRoot: ctx.appRoot, workspaceDir: storage.paths.workspaceDir, admin: ctx.adminServices, ...(ctx.outbound ? { outbound: ctx.outbound } : {}) });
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
    // 直接接续同伴的提问时也可回看自己的取舍。不把对方的话记成玩家指令或目标回执。
    const peerLine = target?.kind === "role" && target.speakerRoleId && target.speakerRoleId !== roleId &&
      target.addressedTo?.includes(roleId) && turn.addressedTo?.includes(target.speakerRoleId)
      ? playerLineForActor(roomOwnSpeech(target), target.before?.cast ?? [], roleId) : "";
    const decisionReplies = history.filter(t => t.speakerRoleId === roleId &&
      (!t.addressedTo?.length || t.addressedTo.some(id => turn.addressedTo?.includes(id))))
      .slice(-4).map(roomOwnSpeech).filter(Boolean);
    const laterScene = !!roomPlayerLine && (!!exchange && exchange.boundary?.sourceTurnId === exchange.turnId ||
      startsLaterScene([{ content: roomPlayerLine }]));
    // 定向接续可能隔了数棒，召回与世界书同时使用原话和近况。
    const queryTurns = history.slice(-3).filter(t => t !== target);
    if (target) queryTurns.unshift(target);
    const query = queryTurns.map(t => historyLabel(t) + "：" + t.content).join("\n");
    const behavior = new BehaviorContextFactory(db, roleId, listeners,
      { mode: "room", query: peerLine || roomPlayerLine || "" });
    const recall = await ctx.prompt.autoRecall(roleId, executionId, [], [], query, clock?.clockMode === "story", input.signal, ctx.now(), listeners);
    check();
    const books = readWorldbookRuntime(db, roleId);
    const clues = history.slice(-6);
    if (target && !clues.includes(target)) clues.unshift(target);
    // 旧书保留原有近况检索。带轮次策略的条目只从本棒原话和明确接续的目标重新激活；当棒与目标词优先于历史背景。
    const sources = clues.map(t => {
      const historical = t !== history.at(-1) && t !== target;
      return { text: t.content, historical, priority: historical ? 10 : 40 };
    });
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
    const booksForTurn = turnWorldbook(db, roleId, executionId, books, false, {
      scope:{kind:"room",id:roomId},channel:"scene",sources,
    });
    const buildPrompt = (_messages: readonly ModelMessage[], round: number) => {
      holdOutput = lifecycle.holdsOutput(taskId);
      const taskBrief = ctx.prompt.buildTaskBrief(storage, roleId, taskId, executionId);
      const summary = permittedSummary(seat, turn);
      const prompt = ctx.prompt.buildSystemPrompt({
        ...userProfile,
        roleContext: { ...role, state: roleState }, ...behavior.create(recall, now(), round),
        recallWarning: recall.warning, skillBriefs, warnings, tools,
        pendingMessages: [], taskBrief, continuation: input.pendingTask && taskBrief ? taskBrief : null,
        autonomy: null, segmentHalt: null, dialogueMode: "story", replyChannel: "scene", groupChat: true, recentReplies, decisionReplies,
        room: {
          cast: [
            "房间：" + name + "。本棒发言人：" + actor + "。本棒受话人：" + audience + "。",
            place && !scene.timeAndScene.location ? "可见背景：" + [place.location, place.subLocation].filter(Boolean).join("·") + "。" : "",
            others.length ? "另有" + others.join("、") + "在场。即便只对玩家说话，也按设定中有人在场时的分寸，独处限定的称呼和举止不要带到人前。" : "",
          ],
          replyHint: roomReplyHint(projection.anchor),
          stageChanged: seat.enteredAfter === turn.seq - 1,
          ...(peerLine && { peerLine }),
          ...(projection.ownAddresses && { ownAddresses: projection.ownAddresses }),
          ...(projection.anchor?.quotedText && { quotedTurnId: projection.anchor.turnId }),
          ...(turn.beatIntent && { suggestion: turn.beatIntent }),
          ...(summary && { summary }),
        },
        ...(roomPlayerLine ? { roomPlayerLine, laterScene } : {}),
        sceneLedger: { enabled: preset.hasAnySceneFeatureForGuardrails, state: namedRoomScene(scene, cast) },
        dialoguePreset: preset, activeStageId: seat.stageId ?? null, outfitBrief: ctx.prompt.buildOutfitBrief(storage, roleId, roleState),
        inlinePerformance: { sprites, voiceEmotion: true },
      });
      if (receipts.length) appendTurnBlock(prompt, "task.receipts", "原任务的工程回执",
        "原任务的工程回执。核实结果后再交付，不得自动重派结果未知的工程。\n" + JSON.stringify(receipts));
      prompt.worldbook = booksForTurn.automatic;
      prompt.worldbookAccess = booksForTurn.access;
      return prompt;
    };
    const messages = [...projection.committed];
    if (projection.currentRequest) messages.push(projection.currentRequest);
    let background: Promise<void> | null = null;
    const runner = ctx.createTurnEngine({ ...turnHost(store, storage.business, storage.paths), tools, maxToolRounds: ctx.maxToolRounds,
      resolveModel: () => resolveTurnModel(ctx, roleId, binding),
      prepareModelMessages: (messages, options) =>
        attachToolImages(storage, executionId, behavior.visibility.projectMessages(messages, now()), options?.visionSupported !== false),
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
      booksForTurn.commit(now());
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
